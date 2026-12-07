import { NotificationsService } from './notifications.service';
import type { PrismaService } from '../prisma/prisma.service';

// registerPushToken() always stored real device tokens, but nothing ever actually sent to
// them - a closed app never got notified of anything until the user happened to reopen it.
// These tests confirm create() now actually calls Expo's push API with the right
// recipients, and that a push-delivery failure never breaks notification creation itself.
describe('NotificationsService push delivery', () => {
  let queryRawUnsafe: jest.Mock;
  let service: NotificationsService;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  const notificationRow = {
    id: 'notif-1', userId: 'user-1', role: null, title: 'Hi', body: 'Body', tone: 'INFO',
    entity: null, entityId: null, actionUrl: null, readAt: null, createdAt: new Date(),
  };

  afterEach(() => { global.fetch = originalFetch; });

  beforeEach(() => {
    queryRawUnsafe = jest.fn();
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    service = new NotificationsService(prisma);
    fetchMock = jest.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
  });

  it('sends a real push to every token registered for a specific userId', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([notificationRow]) // the insert
      .mockResolvedValueOnce([{ token: 'ExponentPushToken[aaa]' }, { token: 'ExponentPushToken[bbb]' }]); // resolvePushTokens

    await service.create({ userId: 'user-1', title: 'Hi', body: 'Body' });

    expect(fetchMock).toHaveBeenCalledWith('https://exp.host/--/api/v2/push/send', expect.objectContaining({ method: 'POST' }));
    expect(queryRawUnsafe.mock.calls[1][0]).toContain('"NotificationPreference"');
    expect(queryRawUnsafe.mock.calls[1][0]).toContain('np."key" = \'push\'');
    const sentBody = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(sentBody).toHaveLength(2);
    expect(sentBody[0]).toMatchObject({ to: 'ExponentPushToken[aaa]', title: 'Hi', body: 'Body' });
  });

  it('files pushes on the heads-up trip channel at high priority, so a closed app still shows them', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([notificationRow])
      .mockResolvedValueOnce([{ token: 'ExponentPushToken[aaa]' }]);

    await service.create({ userId: 'user-1', title: 'Driver assigned', body: 'Musa is on the way' });

    const [sent] = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(sent).toMatchObject({ channelId: 'default', priority: 'high', sound: 'default' });
  });

  it('pushOnly sends on the requested channel without writing an in-app notification', async () => {
    queryRawUnsafe.mockResolvedValueOnce([{ token: 'ExponentPushToken[aaa]' }]); // resolvePushTokens only

    await service.pushOnly({ userId: 'user-1', title: 'Ada', body: 'hello', channelId: 'messages', actionUrl: '/driver/messages/c1' });

    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(queryRawUnsafe.mock.calls[0][0]).not.toContain('insert into "Notification"');
    const [sent] = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body);
    expect(sent).toMatchObject({ channelId: 'messages', data: { route: '/driver/messages/c1' } });
  });

  it('pushOnly never throws when Expo is unreachable', async () => {
    queryRawUnsafe.mockResolvedValueOnce([{ token: 'ExponentPushToken[aaa]' }]);
    fetchMock.mockRejectedValue(new Error('network down'));

    await expect(service.pushOnly({ userId: 'user-1', title: 'Ada', body: 'hello' })).resolves.toBeUndefined();
  });

  it('sends to every token belonging to a role when broadcasting by role instead of userId', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([{ ...notificationRow, userId: null, role: 'DISPATCHER' }])
      .mockResolvedValueOnce([{ token: 'ExponentPushToken[ccc]' }]);

    await service.create({ role: 'DISPATCHER', title: 'Alert', body: 'New dispute' });

    expect(queryRawUnsafe).toHaveBeenLastCalledWith(expect.stringContaining('join "User"'), 'DISPATCHER', null);
    expect(queryRawUnsafe).toHaveBeenLastCalledWith(expect.stringContaining('"NotificationPreference"'), 'DISPATCHER', null);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('passes the event category into recipient preference filtering', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([notificationRow])
      .mockResolvedValueOnce([{ token: 'ExpoPushToken[customer]' }]);

    await service.create({
      userId: 'user-1',
      title: 'Escrow funded',
      body: 'Payment secured.',
      preferenceKey: 'escrowPayments',
    });

    expect(queryRawUnsafe).toHaveBeenLastCalledWith(
      expect.stringContaining('np."key" = $2'),
      'user-1',
      'escrowPayments',
    );
  });

  it('does not call the push API at all when there are no registered tokens', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([notificationRow])
      .mockResolvedValueOnce([]);

    await service.create({ userId: 'user-1', title: 'Hi', body: 'Body' });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still returns the created notification even if push delivery throws', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([notificationRow])
      .mockRejectedValueOnce(new Error('db unavailable for token lookup'));

    const result = await service.create({ userId: 'user-1', title: 'Hi', body: 'Body' });

    expect(result).not.toBeNull();
    expect(result?.id).toBe('notif-1');
  });

  it('removes a token when Expo reports that the app is no longer installed', async () => {
    queryRawUnsafe
      .mockResolvedValueOnce([notificationRow])
      .mockResolvedValueOnce([{ token: 'ExpoPushToken[stale]' }])
      .mockResolvedValueOnce([]);
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] }),
    });

    await service.create({ userId: 'user-1', title: 'Hi', body: 'Body' });

    expect(queryRawUnsafe).toHaveBeenLastCalledWith(
      expect.stringContaining('delete from "PushToken"'),
      'ExpoPushToken[stale]',
    );
  });
});

// create() used to fall back to a fabricated, never-persisted notification on any insert
// failure - every caller across the codebase believed the recipient had been notified
// when nothing was actually saved. It's deliberately kept non-throwing (several callers
// rely on that), but a failure must return null (never fake data) so it's at least honest.
describe('NotificationsService.create never fakes a persisted notification on failure', () => {
  it('returns null, not a fake notification, when the insert fails', async () => {
    const queryRawUnsafe = jest.fn().mockRejectedValue(new Error('connection reset'));
    const service = new NotificationsService({ $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService);

    const result = await service.create({ userId: 'user-1', title: 'Hi', body: 'Body' });

    expect(result).toBeNull();
  });
});

// create() can take a `templateKey` + `vars`: the stored admin override for that key wins,
// then the shipped default, then the literal `body`. `{placeholder}` tokens are filled from
// `vars`. A missing/broken template must never drop the notification.
describe('NotificationsService.create notification templates', () => {
  function build(overrideValue: string | null) {
    const queryRawUnsafe = jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('resolvePushTokens') || sql.includes('PushToken')) return Promise.resolve([]);
      return Promise.resolve([{
        id: 'notif-1', userId: 'user-1', role: null, title: 'T', body: 'stored-later', tone: 'INFO',
        entity: null, entityId: null, actionUrl: null, readAt: null, createdAt: new Date(),
      }]);
    });
    const findUnique = jest.fn().mockResolvedValue(overrideValue === null ? null : { key: 'notifyTpl.customerEscrowFunded', value: overrideValue });
    const prisma = { $queryRawUnsafe: queryRawUnsafe, platformSetting: { findUnique } } as unknown as PrismaService;
    return { service: new NotificationsService(prisma), queryRawUnsafe };
  }

  it('keeps the literal call-site body when there is no admin override', async () => {
    const { service, queryRawUnsafe } = build(null);
    await service.create({
      userId: 'user-1', title: 'Escrow funded', body: 'N466,232 has been secured for shipment TRK-9. Admin review is now ready.',
      templateKey: 'notifyTpl.customerEscrowFunded', vars: { amount: 'N466,232', reference: 'TRK-9' },
    });
    expect(queryRawUnsafe.mock.calls[0][5]).toBe('N466,232 has been secured for shipment TRK-9. Admin review is now ready.');
  });

  it('falls back to the shipped default when a call site passes no body of its own', async () => {
    const { service, queryRawUnsafe } = build(null);
    await service.create({
      userId: 'user-1', title: 'Escrow funded', body: '',
      templateKey: 'notifyTpl.customerEscrowFunded', vars: { amount: 'N100', reference: 'TRK-1' },
    });
    expect(queryRawUnsafe.mock.calls[0][5]).toBe('N100 has been secured for shipment TRK-1. Admin review is now ready.');
  });

  it('uses the admin override when one is stored, filling the same placeholders', async () => {
    const { service, queryRawUnsafe } = build('Payment received: {amount} for {reference}.');
    await service.create({
      userId: 'user-1', title: 'Escrow funded', body: 'fallback',
      templateKey: 'notifyTpl.customerEscrowFunded', vars: { amount: 'N100', reference: 'TRK-1' },
    });
    expect(queryRawUnsafe.mock.calls[0][5]).toBe('Payment received: N100 for TRK-1.');
  });

  it('falls back to the literal body when the template lookup throws', async () => {
    const { service, queryRawUnsafe } = build(null);
    (service as unknown as { prisma: { platformSetting: { findUnique: jest.Mock } } }).prisma.platformSetting.findUnique
      .mockRejectedValue(new Error('db down'));
    await service.create({
      userId: 'user-1', title: 'X', body: 'literal fallback body',
      templateKey: 'notifyTpl.customerEscrowFunded', vars: {},
    });
    expect(queryRawUnsafe.mock.calls[0][5]).toBe('literal fallback body');
  });
});

// list()/unreadCount()/markRead()/markAllRead()/registerPushToken() used to fall back to
// fake data (a canned "preview" notification, a phantom "1 unread", a fake "read"
// confirmation, "registered: true" for a token that was never saved) on any DB failure.
describe('NotificationsService other methods never fake success on failure', () => {
  function buildService(queryRawUnsafe: jest.Mock) {
    return new NotificationsService({
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
    } as unknown as PrismaService);
  }

  it('list() throws a real error instead of a fake preview notification when the read fails', async () => {
    const service = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.list('user-1', 'CUSTOMER')).rejects.toThrow();
  });

  it('list() returns a genuinely empty list, not a fake notification, when there are none', async () => {
    const service = buildService(jest.fn().mockResolvedValue([]));

    expect(await service.list('user-1', 'CUSTOMER')).toEqual([]);
  });

  it('unreadCount() returns an honest 0, not the old fake "1", on a read failure', async () => {
    const service = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    expect(await service.unreadCount('user-1', 'CUSTOMER')).toEqual({ unreadCount: 0 });
  });

  it('markRead() throws instead of a fake "read" confirmation when the update fails', async () => {
    const service = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.markRead('notif-1', 'user-1', 'CUSTOMER')).rejects.toThrow();
  });

  it('markRead() throws NotFoundException instead of fake success for a notification that is not theirs', async () => {
    const service = buildService(jest.fn().mockResolvedValue([]));

    await expect(service.markRead('notif-1', 'user-1', 'CUSTOMER')).rejects.toThrow('not found');
  });

  it('markAllRead() throws instead of silently claiming success when the update fails', async () => {
    const service = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.markAllRead('user-1', 'CUSTOMER')).rejects.toThrow();
  });

  it('registerPushToken() throws instead of claiming "registered: true" when the insert fails', async () => {
    const service = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.registerPushToken('user-1', 'ExponentPushToken[aaa]')).rejects.toThrow();
  });

  it('rejects malformed push tokens before writing to the database', async () => {
    const query = jest.fn();
    const service = buildService(query);

    await expect(service.registerPushToken('user-1', 'not-a-push-token')).rejects.toThrow('valid Expo push token');
    expect(query).not.toHaveBeenCalled();
  });

  it('atomically reassigns a device token to the latest signed-in user', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = buildService(query);

    await service.registerPushToken('user-2', 'ExpoPushToken[device-one]', 'android');

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('delete from "PushToken" where "token" = $3 and "userId" <> $2'),
      expect.any(String),
      'user-2',
      'ExpoPushToken[device-one]',
      'android',
      null,
    );
  });

  it('unregisters only the current user device token', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = buildService(query);

    await expect(service.unregisterPushToken('user-1', 'ExpoPushToken[device-one]'))
      .resolves.toEqual({ unregistered: true });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('where "userId" = $1 and "token" = $2'),
      'user-1',
      'ExpoPushToken[device-one]',
    );
  });
});

// A notification sent to a whole role is one row; reading it must not mark it read for
// everyone else in that role.
describe('NotificationsService read marks are per person for role-wide notifications', () => {
  const sql = (call: unknown[]) => String(call[0]).replace(/\s+/g, ' ');

  function build(queryRawUnsafe: jest.Mock, executeRawUnsafe = jest.fn().mockResolvedValue(0)) {
    const service = new NotificationsService({
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: executeRawUnsafe,
    } as unknown as PrismaService);
    return { service, executeRawUnsafe };
  }

  const roleRow = {
    id: 'notif-role', userId: null, role: 'DISPATCHER', title: 'Load needs a driver', body: 'b', tone: 'INFO',
    entity: null, entityId: null, actionUrl: null, readAt: new Date('2026-12-07T10:00:00Z'), createdAt: new Date('2026-12-07T09:00:00Z'),
  };

  it('creates the per-person table once, with row-level security on', async () => {
    const { service, executeRawUnsafe } = build(jest.fn().mockResolvedValue([]));

    await service.list('disp-1', 'DISPATCHER');
    await service.unreadCount('disp-1', 'DISPATCHER');

    const statements = executeRawUnsafe.mock.calls.map(sql);
    expect(statements.filter((s) => s.includes('create table if not exists "NotificationRead"'))).toHaveLength(1);
    expect(statements).toContain('alter table "NotificationRead" enable row level security');
  });

  it('retries creating the table after a failure instead of failing for ever', async () => {
    const executeRawUnsafe = jest.fn().mockRejectedValueOnce(new Error('connection reset')).mockResolvedValue(0);
    const { service } = build(jest.fn().mockResolvedValue([]), executeRawUnsafe);

    await expect(service.list('disp-1', 'DISPATCHER')).rejects.toThrow();
    await expect(service.list('disp-1', 'DISPATCHER')).resolves.toEqual([]);
  });

  it("list() and unreadCount() take a role-wide row as read only from this user's own mark", async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: BigInt(2) }]);
    const { service } = build(queryRawUnsafe);

    await service.list('disp-1', 'DISPATCHER');
    expect(await service.unreadCount('disp-1', 'DISPATCHER')).toEqual({ unreadCount: 2 });

    for (const call of queryRawUnsafe.mock.calls) {
      expect(sql(call)).toContain('left join "NotificationRead" r on r."notificationId" = n."id" and r."userId" = $1');
      expect(sql(call)).toContain('case when n."userId" = $1 then n."readAt" else coalesce(r."readAt", n."readAt") end');
      expect(call.slice(1)).toEqual(['disp-1', 'DISPATCHER']);
    }
  });

  it('markRead() on a role-wide notification records a mark for this user and leaves the row unchanged', async () => {
    const queryRawUnsafe = jest.fn()
      .mockResolvedValueOnce([]) // not sent to this user personally
      .mockResolvedValueOnce([roleRow]);
    const { service } = build(queryRawUnsafe);

    const record = await service.markRead('notif-role', 'disp-1', 'DISPATCHER');

    expect(record).toMatchObject({ id: 'notif-role', role: 'DISPATCHER', readAt: '2026-12-07T10:00:00.000Z' });
    const [personal, shared] = queryRawUnsafe.mock.calls.map(sql);
    expect(personal).toContain('update "Notification" set "readAt" = current_timestamp where "id" = $1 and "userId" = $2');
    expect(personal).not.toContain('as "UserRole"');
    expect(shared).toContain('insert into "NotificationRead"');
    expect(shared).not.toContain('update "Notification"');
    expect(queryRawUnsafe.mock.calls[1].slice(1)).toEqual(['notif-role', 'disp-1', 'DISPATCHER']);
  });

  it('markRead() on a notification sent to this user marks the row itself', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValueOnce([{ ...roleRow, id: 'notif-me', userId: 'disp-1', role: null }]);
    const { service } = build(queryRawUnsafe);

    await expect(service.markRead('notif-me', 'disp-1', 'DISPATCHER')).resolves.toMatchObject({ id: 'notif-me' });
    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it("markAllRead() marks this user's own rows and adds per-person marks for role-wide ones", async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const { service } = build(queryRawUnsafe);

    await service.markAllRead('disp-1', 'DISPATCHER');

    const [personal, shared] = queryRawUnsafe.mock.calls.map(sql);
    expect(personal).toContain('update "Notification" set "readAt" = current_timestamp where "userId" = $1 and "readAt" is null');
    expect(personal).not.toContain('as "UserRole"');
    expect(shared).toContain('insert into "NotificationRead"');
    expect(shared).toContain('n."role" = cast($2 as "UserRole") and n."userId" is distinct from $1');
    expect(shared).toContain('on conflict ("notificationId", "userId") do nothing');
  });
});
