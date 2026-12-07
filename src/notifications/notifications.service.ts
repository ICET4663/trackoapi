import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { internalError, optionalText } from '../common/input-rules';
import { UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { interpolateTemplate, notificationTemplateDefault } from './notification-templates';

type NotificationTone = 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER';
type NotificationPreferenceKey = 'shipmentStatusUpdates' | 'liveTrackingAlerts' | 'driverOffers' | 'escrowPayments';

type NotificationInput = {
  userId?: string;
  role?: UserRole;
  title: string;
  body: string;
  tone?: NotificationTone;
  entity?: string;
  entityId?: string;
  actionUrl?: string;
  // When set, the body is taken from the admin-editable template for this key
  // (see notification-templates.ts) with `{placeholder}` tokens filled from
  // `vars`. `body` above stays as the last-resort fallback.
  templateKey?: string;
  vars?: Record<string, string | number>;
  preferenceKey?: NotificationPreferenceKey;
  // Send at most once per recipient, entity, entityId and title. For events that can be
  // reported repeatedly (a customer re-checking a failed payment, a webhook replayed).
  onceOnly?: boolean;
  // Android channel the push is filed under. The app creates 'default' (trip and payment
  // updates) and 'messages', both heads-up. Without one, a push that arrives while the
  // app is closed lands in Android's low-importance "Miscellaneous" channel.
  channelId?: 'default' | 'messages';
};

type NotificationRow = {
  id: string;
  userId: string | null;
  role: string | null;
  title: string;
  body: string;
  tone: string;
  entity: string | null;
  entityId: string | null;
  actionUrl: string | null;
  readAt: Date | null;
  createdAt: Date;
};

// When the current user read a notification: the row's own mark if it was sent to them,
// otherwise their per-person mark for a role-wide one (falling back to an older shared mark).
// Needs "Notification" aliased n, left-joined to "NotificationRead" r for this user as $1.
const READ_AT_FOR_USER = `(case when n."userId" = $1 then n."readAt" else coalesce(r."readAt", n."readAt") end)`;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  // Templates change rarely and create() runs on hot paths, so cache overrides
  // briefly rather than hitting PlatformSetting on every notification.
  private readonly templateCacheTtlMs = 60_000;
  private readonly templateCache = new Map<string, { body: string; at: number }>();

  constructor(private readonly prisma: PrismaService) {}

  private async resolveBody(input: NotificationInput): Promise<string> {
    if (!input.templateKey) return input.body;
    let cached = this.templateCache.get(input.templateKey);
    if (!cached || Date.now() - cached.at > this.templateCacheTtlMs) {
      const row = await this.prisma.platformSetting
        .findUnique({ where: { key: input.templateKey } })
        .catch(() => null);
      cached = { body: row?.value?.trim() ?? '', at: Date.now() };
      this.templateCache.set(input.templateKey, cached);
    }
    // Admin override wins; otherwise keep the literal body the call site passed
    // (always a complete, current sentence). The shipped default is only a last
    // resort for a call site that passes no body of its own.
    const template = cached.body || input.body || notificationTemplateDefault(input.templateKey) || '';
    return interpolateTemplate(template, input.vars ?? {});
  }

  // This used to fall back to a fabricated, never-persisted notification on any insert
  // failure - every caller across the codebase (30+ call sites, most `await`ed with no
  // .catch()) believed the recipient had been notified when nothing was actually saved,
  // and it silently never appeared in their real in-app list. create() is deliberately
  // kept non-throwing here (several callers - see settings.service.ts's emergency-alert
  // Promise.all - explicitly depend on that contract to avoid a side-effect notification
  // failure taking down the primary action), but a failure now returns null instead of
  // fake data. Log the failure so it's actually visible instead of invisible either way.
  async create(input: NotificationInput) {
    if (input.onceOnly && await this.alreadySent(input)) return null;
    const body = await this.resolveBody(input).catch(() => input.body);
    let rows: NotificationRow[];
    try {
      rows = await this.prisma.$queryRawUnsafe<NotificationRow[]>(
        `insert into "Notification" ("id", "userId", "role", "title", "body", "tone", "entity", "entityId", "actionUrl")
         values ($1, $2, cast($3 as "UserRole"), $4, $5, cast($6 as "NotificationTone"), $7, $8, $9)
         returning "id", "userId", "role"::text as "role", "title", "body", "tone"::text as "tone", "entity", "entityId", "actionUrl", "readAt", "createdAt"`,
        // "id" has no database-level default (Prisma's @default(cuid()) is client-side
        // only) - every raw insert into this table must generate its own.
        `notif_${randomUUID().replace(/-/g, '')}`,
        input.userId && !input.userId.startsWith('preview-') ? input.userId : null,
        input.role ?? null,
        input.title,
        body,
        input.tone ?? 'INFO',
        input.entity ?? null,
        input.entityId ?? null,
        input.actionUrl ?? null,
      );
    } catch (error) {
      this.logger.error(`Could not create notification "${input.title}": ${this.errorMessage(error)}`);
      return null;
    }
    if (!rows[0]) {
      this.logger.error(`Could not create notification "${input.title}": insert returned no row.`);
      return null;
    }

    const record = this.toRecord(rows[0]);
    // Push delivery failing must never fail notification creation itself - the
    // notification is already real and in the recipient's in-app list either way.
    await this.sendPushNotifications({ ...input, body }).catch((error) => {
      this.logger.error(`Push delivery failed for notification ${record.id}: ${this.errorMessage(error)}`);
    });
    return record;
  }

  // Push without an in-app notification row, for events that already have their own
  // inbox (chat messages). Never throws: a failed push must not fail the caller.
  async pushOnly(input: NotificationInput) {
    await this.sendPushNotifications(input).catch((error) => {
      this.logger.error(`Push delivery failed for "${input.title}": ${this.errorMessage(error)}`);
    });
  }

  private async alreadySent(input: NotificationInput) {
    try {
      const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `select "id" from "Notification"
         where "userId" is not distinct from $1
           and "role" is not distinct from cast($2 as "UserRole")
           and "entity" is not distinct from $3
           and "entityId" is not distinct from $4
           and "title" = $5
         limit 1`,
        input.userId && !input.userId.startsWith('preview-') ? input.userId : null,
        input.role ?? null,
        input.entity ?? null,
        input.entityId ?? null,
        input.title,
      );
      return rows.length > 0;
    } catch (error) {
      // Better a possible repeat than a lost alert.
      this.logger.warn(`Could not check for an earlier "${input.title}" notification: ${this.errorMessage(error)}`);
      return false;
    }
  }

  // Expo's push service needs no API key - just the recipient's Expo push token(s), sent
  // in batches of up to 100 per request.
  private async sendPushNotifications(input: NotificationInput) {
    const tokens = await this.resolvePushTokens(input);
    if (!tokens.length) return;

    const messages = tokens.map((token) => ({
      to: token,
      title: input.title,
      body: input.body,
      channelId: input.channelId ?? 'default',
      // Normal priority can be held back for minutes by Android battery saving.
      priority: 'high',
      sound: 'default',
      data: { entity: input.entity, entityId: input.entityId, actionUrl: input.actionUrl, route: input.actionUrl },
    }));

    for (let i = 0; i < messages.length; i += 100) {
      const batch = messages.slice(i, i + 100);
      const response = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(batch),
      });
      if (!response.ok) {
        this.logger.warn(`Expo push send returned ${response.status} for a batch of ${batch.length} tokens`);
        continue;
      }
      const payload = await response.json().catch(() => null) as {
        data?: { status?: string; details?: { error?: string } }[];
      } | null;
      const invalidTokens = (payload?.data ?? [])
        .map((ticket, index) => ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered'
          ? batch[index]?.to
          : undefined)
        .filter((token): token is string => Boolean(token));
      for (const token of invalidTokens) {
        await this.prisma.$queryRawUnsafe('delete from "PushToken" where "token" = $1', token);
      }
    }
  }

  private async resolvePushTokens(input: NotificationInput): Promise<string[]> {
    if (input.userId && !input.userId.startsWith('preview-')) {
      const rows = await this.prisma.$queryRawUnsafe<{ token: string }[]>(
        `select pt."token"
         from "PushToken" pt
         join "User" u on u."id" = pt."userId"
         where pt."userId" = $1
           and not exists (
             select 1 from "NotificationPreference" np
             where np."userId" = pt."userId"
               and np."role" = u."role"
               and np."key" = 'push'
               and np."value" = false
           )
           and (
             $2::text is null
             or not exists (
               select 1 from "NotificationPreference" np
               where np."userId" = pt."userId"
                 and np."role" = u."role"
                 and np."key" = $2
                 and np."value" = false
             )
           )`,
        input.userId,
        input.preferenceKey ?? null,
      );
      return rows.map((row) => row.token);
    }
    if (input.role) {
      const rows = await this.prisma.$queryRawUnsafe<{ token: string }[]>(
        `select pt."token"
         from "PushToken" pt
         join "User" u on u."id" = pt."userId"
         where u."role" = cast($1 as "UserRole")
           and not exists (
             select 1 from "NotificationPreference" np
             where np."userId" = pt."userId"
               and np."role" = u."role"
               and np."key" = 'push'
               and np."value" = false
           )
           and (
             $2::text is null
             or not exists (
               select 1 from "NotificationPreference" np
               where np."userId" = pt."userId"
                 and np."role" = u."role"
                 and np."key" = $2
                 and np."value" = false
             )
           )`,
        input.role,
        input.preferenceKey ?? null,
      );
      return rows.map((row) => row.token);
    }
    return [];
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  // This used to fall back to a single fabricated "Trako preview is ready" notification
  // whenever the read failed OR the user genuinely had zero real notifications - the
  // latter being the normal state for a brand-new account, so most new users saw a fake
  // notification that never happened. A read failure now surfaces as a real error (the
  // frontend already wraps this call in try/catch); a genuinely empty list stays empty.
  private readTableReady?: Promise<void>;

  // A notification sent to a whole role (every dispatcher, every admin) is one row, so its
  // own "readAt" could only say that someone in the role had opened it: the first dispatcher
  // to look marked it read for all the others. Role-wide rows are now marked per person in
  // "NotificationRead"; "readAt" on the row is used only for notifications sent to one
  // user, and on older role-wide rows (set before this table) it still counts as read.
  // Created on first use, like the other newer tables (see CLAUDE.md).
  private async ensureReadTable() {
    this.readTableReady ??= (async () => {
      await this.prisma.$executeRawUnsafe(
        `create table if not exists "NotificationRead" (
           "notificationId" text not null references "Notification"("id") on delete cascade,
           "userId" text not null references "User"("id") on delete cascade,
           "readAt" timestamp(3) not null default current_timestamp,
           primary key ("notificationId", "userId")
         )`,
      );
      // The API role bypasses RLS; with no policies, Supabase's public roles get nothing.
      await this.prisma.$executeRawUnsafe('alter table "NotificationRead" enable row level security');
      await this.prisma.$executeRawUnsafe('create index if not exists "NotificationRead_userId_idx" on "NotificationRead"("userId")');
    })().catch((error: unknown) => {
      this.readTableReady = undefined;
      throw error;
    });
    await this.readTableReady;
  }

  // This used to fall back to a single fabricated "Trako preview is ready" notification
  // whenever the read failed OR the user genuinely had zero real notifications - the
  // latter being the normal state for a brand-new account, so most new users saw a fake
  // notification that never happened. A read failure now surfaces as a real error (the
  // frontend already wraps this call in try/catch); a genuinely empty list stays empty.
  async list(userId: string, role: UserRole) {
    try {
      await this.ensureReadTable();
      const rows = await this.prisma.$queryRawUnsafe<NotificationRow[]>(
        `select n."id", n."userId", n."role"::text as "role", n."title", n."body", n."tone"::text as "tone",
                n."entity", n."entityId", n."actionUrl", ${READ_AT_FOR_USER} as "readAt", n."createdAt"
         from "Notification" n
         left join "NotificationRead" r on r."notificationId" = n."id" and r."userId" = $1
         where (n."userId" = $1 or n."role" = cast($2 as "UserRole"))
         order by n."createdAt" desc
         limit 100`,
        userId,
        role,
      );
      return rows.map((row) => this.toRecord(row));
    } catch (error) {
      throw internalError(`Could not load notifications.`, error);
    }
  }

  // Kept non-throwing (this is a frequently-polled badge count, not a mutation) but the
  // old fallback claimed a permanent phantom "1 unread" on any read error - a badge the
  // user could never actually clear since it didn't correspond to a real notification.
  // An honest 0 is a better failure mode: worst case the badge briefly under-reports.
  async unreadCount(userId: string, role: UserRole) {
    try {
      await this.ensureReadTable();
      const rows = await this.prisma.$queryRawUnsafe<{ count: bigint }[]>(
        `select count(*)::bigint as "count"
         from "Notification" n
         left join "NotificationRead" r on r."notificationId" = n."id" and r."userId" = $1
         where (n."userId" = $1 or n."role" = cast($2 as "UserRole")) and ${READ_AT_FOR_USER} is null`,
        userId,
        role,
      );
      return { unreadCount: Number(rows[0]?.count ?? 0) };
    } catch (error) {
      this.logger.error(`unreadCount() failed, reporting 0 rather than a fake count: ${this.errorMessage(error)}`);
      return { unreadCount: 0 };
    }
  }

  async markRead(id: string, userId: string, role: UserRole) {
    let rows: NotificationRow[];
    try {
      await this.ensureReadTable();
      // Sent to this user: mark the row itself.
      rows = await this.prisma.$queryRawUnsafe<NotificationRow[]>(
        `update "Notification"
         set "readAt" = current_timestamp
         where "id" = $1 and "userId" = $2
         returning "id", "userId", "role"::text as "role", "title", "body", "tone"::text as "tone", "entity", "entityId", "actionUrl", "readAt", "createdAt"`,
        id,
        userId,
      );
      // Sent to the user's role: mark it for this user only.
      if (!rows[0]) {
        rows = await this.prisma.$queryRawUnsafe<NotificationRow[]>(
          `with target as (
             select * from "Notification" where "id" = $1 and "role" = cast($3 as "UserRole")
           ), marked as (
             insert into "NotificationRead" ("notificationId", "userId", "readAt")
             select "id", $2, current_timestamp from target
             on conflict ("notificationId", "userId") do update set "readAt" = "NotificationRead"."readAt"
             returning "readAt"
           )
           select t."id", t."userId", t."role"::text as "role", t."title", t."body", t."tone"::text as "tone",
                  t."entity", t."entityId", t."actionUrl", coalesce((select "readAt" from marked), t."readAt") as "readAt", t."createdAt"
           from target t`,
          id,
          userId,
          role,
        );
      }
    } catch (error) {
      throw internalError(`Could not mark this notification as read.`, error);
    }
    if (!rows[0]) throw new NotFoundException('Notification not found.');
    return this.toRecord(rows[0]);
  }

  async markAllRead(userId: string, role: UserRole) {
    try {
      await this.ensureReadTable();
      await this.prisma.$queryRawUnsafe(
        `update "Notification"
         set "readAt" = current_timestamp
         where "userId" = $1 and "readAt" is null`,
        userId,
      );
      await this.prisma.$queryRawUnsafe(
        `insert into "NotificationRead" ("notificationId", "userId", "readAt")
         select n."id", $1, current_timestamp
         from "Notification" n
         where n."role" = cast($2 as "UserRole") and n."userId" is distinct from $1 and n."readAt" is null
         on conflict ("notificationId", "userId") do nothing`,
        userId,
        role,
      );
    } catch (error) {
      throw internalError(`Could not mark notifications as read.`, error);
    }

    return { markedRead: true, updatedAt: new Date().toISOString() };
  }

  async registerPushToken(userId: string, token: unknown, platform?: unknown, deviceId?: unknown) {
    if (typeof token !== 'string' || token.length > 200 || !/^(Expo|Exponent)PushToken\[[^\]]+\]$/.test(token)) {
      throw new BadRequestException('A valid Expo push token is required.');
    }
    const savedPlatform = optionalText(platform, { label: 'Platform', max: 20 });
    const savedDeviceId = optionalText(deviceId, { label: 'Device id', max: 200 });
    try {
      await this.prisma.$queryRawUnsafe(
        `with reassigned as (
           delete from "PushToken" where "token" = $3 and "userId" <> $2
         )
         insert into "PushToken" ("id", "userId", "token", "platform", "deviceId", "updatedAt")
         values ($1, $2, $3, $4, $5, current_timestamp)
         on conflict ("userId", "token")
         do update set "platform" = excluded."platform", "deviceId" = excluded."deviceId", "updatedAt" = current_timestamp`,
        // "id" has no database-level default (Prisma's @default(cuid()) is client-side
        // only) - this was still missing after the earlier updatedAt-only fix, which is
        // why registerPushToken() kept silently failing even after that pass.
        `push_${randomUUID().replace(/-/g, '')}`,
        userId.startsWith('preview-') ? 'preview-customer' : userId,
        token,
        savedPlatform,
        savedDeviceId,
      );
    } catch (error) {
      // A push token that silently failed to save meant this device would never receive
      // push notifications - the caller (registerPushToken screens) needs to know that
      // instead of being told "registered: true" for a token that isn't actually saved.
      throw internalError(`Could not register this device for push notifications.`, error);
    }

    return {
      registered: true,
      userId,
      tokenPreview: `${token.slice(0, 8)}...`,
      platform,
      deviceId,
    };
  }

  async unregisterPushToken(userId: string, token: unknown) {
    if (typeof token !== 'string' || !token || token.length > 200) return { unregistered: false };
    try {
      await this.prisma.$queryRawUnsafe(
        'delete from "PushToken" where "userId" = $1 and "token" = $2',
        userId.startsWith('preview-') ? 'preview-customer' : userId,
        token,
      );
    } catch (error) {
      throw internalError(`Could not unregister this device from push notifications.`, error);
    }
    return { unregistered: true };
  }

  private toRecord(row: NotificationRow) {
    return {
      id: row.id,
      userId: row.userId ?? undefined,
      role: row.role ?? undefined,
      title: row.title,
      body: row.body,
      tone: row.tone,
      entity: row.entity ?? undefined,
      entityId: row.entityId ?? undefined,
      actionUrl: row.actionUrl ?? undefined,
      readAt: row.readAt?.toISOString(),
      createdAt: row.createdAt.toISOString(),
    };
  }

}
