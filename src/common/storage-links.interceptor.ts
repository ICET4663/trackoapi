import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { from, Observable, switchMap } from "rxjs";

/**
 * Files (ID cards, licences, truck documents, delivery photos, chat media) are
 * stored with their permanent public address. Anyone holding that address could
 * open the file forever, so replies never hand it out: every reply swaps each
 * address for a signed link that expires (SIGNED_LINK_SECONDS). Signed links
 * the app sends back are turned into the stored address again, so the database
 * keeps one stable form. With this in place the bucket can be made private
 * without changing stored data.
 */
export const SIGNED_LINK_SECONDS = 2 * 60 * 60;
/** Reuse a signature while it still has at least this long to run. */
const REUSE_MIN_REMAINING_MS = 60 * 60 * 1000;
const MAX_CACHE = 5000;
const SIGN_TIMEOUT_MS = 5000;

type StorageConfig = { url: string; serviceRoleKey: string; bucket: string };

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Applies fn to every string inside arrays and plain objects; other values are kept as they are. */
export function mapStrings(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const mapped = mapStrings(item, fn);
      if (mapped !== item) changed = true;
      return mapped;
    });
    return changed ? next : value;
  }
  if (isPlainObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const mapped = mapStrings(item, fn);
      if (mapped !== item) changed = true;
      next[key] = mapped;
    }
    return changed ? next : value;
  }
  return value;
}

@Injectable()
export class StorageLinksInterceptor implements NestInterceptor {
  private readonly logger = new Logger(StorageLinksInterceptor.name);
  private readonly cache = new Map<string, { url: string; expiresAt: number }>();

  constructor(private readonly config: ConfigService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const storage = this.storageConfig();
    if (!storage || context.getType() !== "http") return next.handle();

    const request = context.switchToHttp().getRequest<{ body?: unknown }>();
    if (request.body !== undefined) {
      request.body = this.toStoredForm(request.body, storage);
    }
    return next.handle().pipe(switchMap((data) => from(this.signReply(data, storage))));
  }

  /** Signed links sent back by the app become the stored public address again. */
  toStoredForm(value: unknown, storage: StorageConfig): unknown {
    const signed = new RegExp(
      `${escapeRegExp(storage.url)}/storage/v1/object/sign/${escapeRegExp(storage.bucket)}/([^?\\s"'<>]+)\\?token=[^&\\s"'<>]+(?:&[^\\s"'<>]*)?`,
      "g",
    );
    const publicPrefix = `${storage.url}/storage/v1/object/public/${storage.bucket}/`;
    return mapStrings(value, (text) =>
      text.includes("/storage/v1/object/sign/")
        ? text.replace(signed, (_match, key: string) => `${publicPrefix}${key}`)
        : text,
    );
  }

  async signReply(data: unknown, storage: StorageConfig): Promise<unknown> {
    if (data === undefined || data === null) return data;
    const pattern = new RegExp(
      `${escapeRegExp(storage.url)}/storage/v1/object/public/${escapeRegExp(storage.bucket)}/([^?#\\s"'<>)]+)`,
      "g",
    );
    const keys = new Set<string>();
    mapStrings(data, (text) => {
      if (text.includes("/storage/v1/object/public/")) {
        for (const match of text.matchAll(pattern)) keys.add(match[1]);
      }
      return text;
    });
    if (keys.size === 0) return data;

    let links: Map<string, string>;
    try {
      links = await this.signedLinks([...keys], storage);
    } catch (error) {
      // Never fail a reply because signing failed: the stored address still
      // works while the bucket is public.
      this.logger.warn(
        `Could not sign file links: ${error instanceof Error ? error.message : String(error)}`,
      );
      return data;
    }
    if (links.size === 0) return data;
    return mapStrings(data, (text) =>
      text.includes("/storage/v1/object/public/")
        ? text.replace(pattern, (match, key: string) => links.get(key) ?? match)
        : text,
    );
  }

  private async signedLinks(keys: string[], storage: StorageConfig) {
    const now = Date.now();
    const links = new Map<string, string>();
    const missing: string[] = [];
    for (const key of keys) {
      const cached = this.cache.get(key);
      if (cached && cached.expiresAt - now > REUSE_MIN_REMAINING_MS) links.set(key, cached.url);
      else missing.push(key);
    }
    if (missing.length === 0) return links;

    const response = await fetch(
      `${storage.url}/storage/v1/object/sign/${encodeURIComponent(storage.bucket)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${storage.serviceRoleKey}`,
          apikey: storage.serviceRoleKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          expiresIn: SIGNED_LINK_SECONDS,
          paths: missing.map((key) => safeDecode(key)),
        }),
        signal: AbortSignal.timeout(SIGN_TIMEOUT_MS),
      },
    );
    if (!response.ok) throw new Error(`Supabase Storage returned ${response.status}`);
    const payload = (await response.json()) as Array<{
      path?: string | null;
      signedURL?: string | null;
      error?: string | null;
    }>;
    if (!Array.isArray(payload)) throw new Error("Unexpected signing reply");

    if (this.cache.size > MAX_CACHE) this.cache.clear();
    const expiresAt = now + SIGNED_LINK_SECONDS * 1000;
    missing.forEach((key, index) => {
      const item = payload[index];
      if (!item || item.error || !item.signedURL) return;
      const url = item.signedURL.startsWith("http")
        ? item.signedURL
        : `${storage.url}/storage/v1${item.signedURL.startsWith("/") ? "" : "/"}${item.signedURL}`;
      links.set(key, url);
      this.cache.set(key, { url, expiresAt });
    });
    return links;
  }

  private storageConfig(): StorageConfig | null {
    const url =
      this.config.get<string>("SUPABASE_URL") ??
      this.config.get<string>("EXPO_PUBLIC_SUPABASE_URL") ??
      this.config.get<string>("NEXT_PUBLIC_SUPABASE_URL");
    const serviceRoleKey = this.config.get<string>("SUPABASE_SERVICE_ROLE_KEY");
    const bucket = this.config.get<string>("SUPABASE_STORAGE_BUCKET") ?? "tracko-media";
    if (!url || !serviceRoleKey) return null;
    return { url: url.replace(/\/$/, ""), serviceRoleKey, bucket };
  }
}

function safeDecode(key: string) {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}
