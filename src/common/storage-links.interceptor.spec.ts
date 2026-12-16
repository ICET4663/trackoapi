import type { CallHandler, ExecutionContext } from "@nestjs/common";
import type { ConfigService } from "@nestjs/config";
import { lastValueFrom, of } from "rxjs";
import { SIGNED_LINK_SECONDS, StorageLinksInterceptor } from "./storage-links.interceptor";

const BASE = "https://proj.supabase.co";
const PUBLIC = `${BASE}/storage/v1/object/public/tracko-media`;
const SIGN = `${BASE}/storage/v1/object/sign/tracko-media`;

function configWith(values: Record<string, string | undefined>) {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

const configured = configWith({
  SUPABASE_URL: `${BASE}/`,
  SUPABASE_SERVICE_ROLE_KEY: "service-key",
});

function context(body?: unknown) {
  const request = { body };
  return {
    request,
    ctx: {
      getType: () => "http",
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext,
  };
}

function handler(data: unknown): CallHandler {
  return { handle: () => of(data) };
}

function signReply(paths: string[]) {
  return paths.map((path) => ({
    path,
    error: null,
    signedURL: `/object/sign/tracko-media/${path}?token=t-${path.length}`,
  }));
}

describe("StorageLinksInterceptor", () => {
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn(async (_url: string, init: { body: string }) => {
      const { paths } = JSON.parse(init.body) as { paths: string[] };
      return { ok: true, json: async () => signReply(paths) };
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it("swaps stored file addresses in replies for expiring signed links, in one request", async () => {
    const interceptor = new StorageLinksInterceptor(configured);
    const { ctx } = context();
    const reply = {
      documents: [
        { id: "d1", fileUrl: `${PUBLIC}/document/u1/a.png`, createdAt: new Date(0) },
        { id: "d2", fileUrl: `${PUBLIC}/document/u1/b.pdf` },
      ],
      note: `See ${PUBLIC}/document/u1/a.png`,
      count: 2,
    };

    const result = (await lastValueFrom(interceptor.intercept(ctx, handler(reply)))) as typeof reply;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${BASE}/storage/v1/object/sign/tracko-media`);
    expect(init.headers.Authorization).toBe("Bearer service-key");
    expect(JSON.parse(init.body)).toEqual({
      expiresIn: SIGNED_LINK_SECONDS,
      paths: ["document/u1/a.png", "document/u1/b.pdf"],
    });
    expect(result.documents[0].fileUrl).toBe(`${SIGN}/document/u1/a.png?token=t-17`);
    expect(result.documents[1].fileUrl).toBe(`${SIGN}/document/u1/b.pdf?token=t-17`);
    expect(result.note).toBe(`See ${SIGN}/document/u1/a.png?token=t-17`);
    expect(result.documents[0].createdAt).toBeInstanceOf(Date);
    expect(result.count).toBe(2);
    // The original reply object is not changed.
    expect(reply.documents[0].fileUrl).toBe(`${PUBLIC}/document/u1/a.png`);
  });

  it("reuses signatures instead of signing the same file on every reply", async () => {
    const interceptor = new StorageLinksInterceptor(configured);
    const reply = { url: `${PUBLIC}/chat/x.jpg` };
    await lastValueFrom(interceptor.intercept(context().ctx, handler(reply)));
    const second = (await lastValueFrom(interceptor.intercept(context().ctx, handler(reply)))) as typeof reply;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.url).toContain("/object/sign/");
  });

  it("turns signed links sent back by the app into the stored address", async () => {
    const interceptor = new StorageLinksInterceptor(configured);
    const { ctx, request } = context({
      fileUrl: `${SIGN}/document/u1/a.png?token=abc.def-ghi`,
      photos: [`${SIGN}/proof/p%201.jpg?token=x&download=`],
      other: "https://example.com/object/sign/x?token=1",
    });
    await lastValueFrom(interceptor.intercept(ctx, handler({ ok: true })));
    expect(request.body).toEqual({
      fileUrl: `${PUBLIC}/document/u1/a.png`,
      photos: [`${PUBLIC}/proof/p%201.jpg`],
      other: "https://example.com/object/sign/x?token=1",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("decodes stored keys before signing them", async () => {
    const interceptor = new StorageLinksInterceptor(configured);
    await lastValueFrom(interceptor.intercept(context().ctx, handler({ u: `${PUBLIC}/proof/p%201.jpg` })));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).paths).toEqual(["proof/p 1.jpg"]);
  });

  it("keeps the reply unchanged when signing fails", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    const interceptor = new StorageLinksInterceptor(configured);
    const reply = { url: `${PUBLIC}/chat/x.jpg` };
    const result = await lastValueFrom(interceptor.intercept(context().ctx, handler(reply)));
    expect(result).toEqual(reply);
  });

  it("leaves a file it could not sign as it is", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ path: "gone.png", error: "Object not found", signedURL: null }],
    });
    const interceptor = new StorageLinksInterceptor(configured);
    const reply = { url: `${PUBLIC}/gone.png` };
    expect(await lastValueFrom(interceptor.intercept(context().ctx, handler(reply)))).toEqual(reply);
  });

  it("does nothing when storage is not configured or the reply has no file links", async () => {
    const off = new StorageLinksInterceptor(configWith({}));
    const reply = { url: `${PUBLIC}/chat/x.jpg` };
    expect(await lastValueFrom(off.intercept(context().ctx, handler(reply)))).toBe(reply);

    const on = new StorageLinksInterceptor(configured);
    const plain = { id: "s1", items: [1, 2] };
    expect(await lastValueFrom(on.intercept(context().ctx, handler(plain)))).toBe(plain);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
