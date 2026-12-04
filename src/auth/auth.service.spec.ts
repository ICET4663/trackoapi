import { AuthService } from './auth.service';
import { NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import type { PrismaService } from '../prisma/prisma.service';
import type { RateLimitService } from './rate-limit.service';
import type { UsersService } from '../users/users.service';

// requestRegistrationCode/requestPasswordReset used to hash the same static string
// every time (MOCK_OTP_CODE, or the literal '123456' if unset) - since verifyOtp() only
// checks the submitted code against that hash with no other proof of ownership, this was
// a full password-reset account-takeover path for any account whose email is known,
// including admin@tracko.ng. These tests pin down that a real code is generated instead.
describe('AuthService.generateOtpCode (private, exercised via cast)', () => {
  function buildService(configValues: Record<string, string | undefined>) {
    const config = { get: (key: string) => configValues[key] } as unknown as ConfigService;
    return new AuthService(
      config,
      {} as JwtService,
      {} as PrismaService,
      {} as RateLimitService,
      {} as UsersService,
    ) as unknown as { generateOtpCode(): string };
  }

  it('never returns the historical hardcoded default in production-like config (no override flags set)', () => {
    const service = buildService({});
    const codes = new Set(Array.from({ length: 20 }, () => service.generateOtpCode()));

    for (const code of codes) {
      expect(code).not.toBe('123456');
      expect(code).toMatch(/^\d{6}$/);
    }
  });

  it('generates a different code on (almost) every call - not a single shared static value', () => {
    const service = buildService({});
    const codes = new Set(Array.from({ length: 30 }, () => service.generateOtpCode()));

    // With 900,000 possible 6-digit codes, 30 draws landing on fewer than ~25 unique
    // values would indicate something is not actually random.
    expect(codes.size).toBeGreaterThan(25);
  });

  it('ignores MOCK_OTP_CODE unless EXPOSE_DEV_OTP is explicitly the string "true"', () => {
    const service = buildService({ MOCK_OTP_CODE: '111111' });
    const codes = Array.from({ length: 10 }, () => service.generateOtpCode());
    expect(codes.every((code) => code === '111111')).toBe(false);
  });

  it('only honours MOCK_OTP_CODE when EXPOSE_DEV_OTP is explicitly "true" (local/dev convenience)', () => {
    const service = buildService({ EXPOSE_DEV_OTP: 'true', MOCK_OTP_CODE: '111111' });
    expect(service.generateOtpCode()).toBe('111111');
  });
});

// Making the code random closes the "known static code" attack, but a genuinely random
// 6-digit code (900,000 possibilities) is still guessable within its expiry window if the
// verification step allows unlimited attempts. These tests confirm that gap is closed too,
// and that a rejected rate limit stops the flow before the real code is ever compared.
describe('AuthService OTP verification is rate-limited on the guess side, not just the request side', () => {
  function buildService(rateLimit: { assertAllowed: jest.Mock }, prismaOverrides: Record<string, unknown> = {}) {
    const config = { get: () => undefined } as unknown as ConfigService;
    const prisma = {
      otpCode: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
      ...prismaOverrides,
    } as unknown as PrismaService;
    const users = { findByEmailOrPhone: jest.fn().mockResolvedValue(null) } as unknown as UsersService;
    return { service: new AuthService(config, {} as JwtService, prisma, rateLimit as unknown as RateLimitService, users), prisma };
  }

  it('register() is blocked by the rate limiter before any OTP row is looked up', async () => {
    const assertAllowed = jest.fn().mockRejectedValue(new Error('rate limited'));
    const { service, prisma } = buildService({ assertAllowed });

    await expect(service.register({
      email: 'driver@tracko.ng', phone: '+2348030000000', fullName: 'Test', password: 'password123', code: '123456', role: 'DRIVER' as never,
    } as never)).rejects.toThrow('rate limited');

    expect(assertAllowed).toHaveBeenCalledWith(expect.stringContaining('otp-verify:REGISTER:'), expect.anything());
    expect((prisma.otpCode.findFirst as jest.Mock)).not.toHaveBeenCalled();
  });

  it('register() refuses an address over 500 characters before the code is checked or used (27 Nov)', async () => {
    const assertAllowed = jest.fn().mockResolvedValue(undefined);
    const { service, prisma } = buildService({ assertAllowed });

    await expect(service.register({
      email: 'owner@tracko.ng', phone: '+2348030000000', fullName: 'Test Owner', password: 'password123', code: '123456', role: 'TRUCK_OWNER' as never,
      profile: { address: 'x'.repeat(501) },
    } as never)).rejects.toThrow('Address must be 500 characters or fewer.');

    expect(assertAllowed).not.toHaveBeenCalled();
    expect((prisma.otpCode.findFirst as jest.Mock)).not.toHaveBeenCalled();
  });

  it('confirmPasswordReset() refuses a new password over 128 characters before the code is checked (27 Nov)', async () => {
    const assertAllowed = jest.fn().mockResolvedValue(undefined);
    const { service, prisma } = buildService({ assertAllowed });

    await expect(service.confirmPasswordReset({
      identifier: 'admin@tracko.ng', code: '123456', password: 'p'.repeat(129),
    })).rejects.toThrow('Use a password of 128 characters or fewer.');

    expect(assertAllowed).not.toHaveBeenCalled();
    expect((prisma.otpCode.findFirst as jest.Mock)).not.toHaveBeenCalled();
  });

  it('confirmPasswordReset() is blocked by the rate limiter before the account is even looked up', async () => {
    const assertAllowed = jest.fn().mockRejectedValue(new Error('rate limited'));
    const { service, prisma } = buildService({ assertAllowed });

    await expect(service.confirmPasswordReset({
      identifier: 'admin@tracko.ng', code: '123456', password: 'newpassword123',
    })).rejects.toThrow('rate limited');

    expect(assertAllowed).toHaveBeenCalledWith('otp-verify:password-reset:admin@tracko.ng', expect.anything());
    expect((prisma.otpCode.findFirst as jest.Mock)).not.toHaveBeenCalled();
  });
});

// "Pause new registrations" used to be pure copy on the platform settings screen -
// flipping it during an incident (fraud wave, abuse spike) didn't actually stop anyone
// from signing up.
describe('AuthService registration is actually gated by the pauseRegistrations platform setting', () => {
  function buildService(pauseValue: string | null, rateLimit: { assertAllowed: jest.Mock } = { assertAllowed: jest.fn().mockResolvedValue(undefined) }) {
    const config = { get: () => undefined } as unknown as ConfigService;
    const findUnique = jest.fn().mockResolvedValue(pauseValue === null ? null : { key: 'pauseRegistrations', value: pauseValue });
    const otpCreate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      platformSetting: { findUnique },
      otpCode: { create: otpCreate, findFirst: jest.fn().mockResolvedValue(null) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    const users = { findByEmailOrPhone: jest.fn().mockResolvedValue(null) } as unknown as UsersService;
    return { service: new AuthService(config, {} as JwtService, prisma, rateLimit as unknown as RateLimitService, users), findUnique, otpCreate, rateLimit };
  }

  it('requestRegistrationCode() refuses outright when paused, before hitting the rate limiter or creating an OTP', async () => {
    const { service, otpCreate, rateLimit } = buildService('true');

    await expect(service.requestRegistrationCode({
      email: 'new@tracko.ng', phone: '+2348030000001', role: 'CUSTOMER' as never,
    } as never)).rejects.toThrow('temporarily paused');

    expect(rateLimit.assertAllowed).not.toHaveBeenCalled();
    expect(otpCreate).not.toHaveBeenCalled();
  });

  it('register() refuses outright when paused, even with an otherwise-valid OTP code', async () => {
    const { service } = buildService('true');

    await expect(service.register({
      email: 'new@tracko.ng', phone: '+2348030000001', fullName: 'New User', password: 'password123', code: '123456', role: 'CUSTOMER' as never,
    } as never)).rejects.toThrow('temporarily paused');
  });

  it('refuses the reserved sandbox addresses before sending a code or creating an account', async () => {
    const { service, otpCreate, rateLimit } = buildService('false');

    await expect(service.requestRegistrationCode({
      email: ' tester01.customer@trako.com.ng ', phone: '+2348030000001', role: 'CUSTOMER' as never,
    } as never)).rejects.toThrow('reserved');
    await expect(service.register({
      email: 'apple.review.driver@trako.com.ng', phone: '+2348030000001', fullName: 'New User', password: 'password123', code: '123456', role: 'DRIVER' as never,
    } as never)).rejects.toThrow('reserved');

    expect(rateLimit.assertAllowed).not.toHaveBeenCalled();
    expect(otpCreate).not.toHaveBeenCalled();
  });

  it('is not gated when the setting is off, unset, or unreadable (fails open on a read error)', async () => {
    for (const pauseValue of ['false', null]) {
      const { service, findUnique } = buildService(pauseValue);
      await expect(service.register({
        email: 'new@tracko.ng', phone: '+2348030000001', fullName: 'New User', password: 'password123', code: '123456', role: 'CUSTOMER' as never,
      } as never)).rejects.not.toThrow('temporarily paused');
      expect(findUnique).toHaveBeenCalledWith({ where: { key: 'pauseRegistrations' } });
    }

    const throwingFindUnique = jest.fn().mockRejectedValue(new Error('connection reset'));
    const config = { get: () => undefined } as unknown as ConfigService;
    const prisma = {
      platformSetting: { findUnique: throwingFindUnique },
      otpCode: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const users = { findByEmailOrPhone: jest.fn().mockResolvedValue(null) } as unknown as UsersService;
    const service = new AuthService(config, {} as JwtService, prisma, { assertAllowed: jest.fn().mockResolvedValue(undefined) } as unknown as RateLimitService, users);

    await expect(service.register({
      email: 'new@tracko.ng', phone: '+2348030000001', fullName: 'New User', password: 'password123', code: '123456', role: 'CUSTOMER' as never,
    } as never)).rejects.not.toThrow('temporarily paused');
  });
});

describe('AuthService.createUserByAdmin', () => {
  function buildService(createResult: unknown, emailProvider?: string) {
    const config = { get: (key: string) => (key === 'EMAIL_PROVIDER' ? emailProvider : undefined) } as unknown as ConfigService;
    const usersCreate = jest.fn().mockResolvedValue(createResult);
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      otpCode: { create: jest.fn().mockResolvedValue(undefined) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    const users = {
      create: usersCreate,
      findByEmailOrPhone: jest.fn().mockResolvedValue({ id: 'u-new', email: 'new@trako.com.ng', phone: '+2348030000009' }),
    } as unknown as UsersService;
    const rateLimit = { assertAllowed: jest.fn().mockResolvedValue(undefined) } as unknown as RateLimitService;
    return { service: new AuthService(config, {} as JwtService, prisma, rateLimit, users), usersCreate };
  }

  it('creates a staff account VERIFIED and never returns a password', async () => {
    const { service, usersCreate } = buildService({ id: 'u-new', verificationStatus: 'VERIFIED' });
    const result = await service.createUserByAdmin('admin-1', {
      fullName: 'New Dispatcher', email: 'New@Trako.com.ng', phone: '+234 803 000 0009', role: 'dispatcher',
    });

    expect(usersCreate).toHaveBeenCalledWith(expect.objectContaining({ role: 'DISPATCHER', verificationStatus: 'VERIFIED', email: 'new@trako.com.ng' }));
    expect(result).not.toHaveProperty('password');
    expect(result).not.toHaveProperty('passwordHash');
    expect(result.passwordSetup).toBeDefined();
  });

  it('leaves CUSTOMER/DRIVER at the schema default (undefined verificationStatus -> PENDING)', async () => {
    const { service, usersCreate } = buildService({ id: 'u-new', verificationStatus: 'PENDING' });
    await service.createUserByAdmin('admin-1', { fullName: 'New Driver', email: 'd@tracko.ng', phone: '+2348030000009', role: 'DRIVER' });
    expect(usersCreate).toHaveBeenCalledWith(expect.objectContaining({ role: 'DRIVER', verificationStatus: undefined }));
  });

  it('rejects an unknown or self-service-only bad role', async () => {
    const { service } = buildService({ id: 'x' });
    await expect(service.createUserByAdmin('admin-1', { fullName: 'X Y', email: 'x@y.ng', phone: '+2348030000009', role: 'SUPERUSER' }))
      .rejects.toThrow('Role must be one of');
  });

  it('rejects a malformed email before creating anything', async () => {
    const { service, usersCreate } = buildService({ id: 'x' });
    await expect(service.createUserByAdmin('admin-1', { fullName: 'X Y', email: 'not-an-email', phone: '+2348030000009', role: 'ADMIN' }))
      .rejects.toThrow('valid email');
    expect(usersCreate).not.toHaveBeenCalled();
  });
});

describe('AuthService.deleteUserByAdmin', () => {
  const { Prisma } = jest.requireActual('@prisma/client');

  function buildService(opts: {
    target?: { id: string; email: string; role: string; isActive: boolean } | null;
    deleteError?: unknown;
    adminCount?: number;
    /** Rows for the five blocker queries, in order (see account-deletion-guards). */
    blockerRows?: unknown[][];
  }) {
    const queryRaw = jest.fn();
    for (let index = 0; index < 5; index += 1) queryRaw.mockResolvedValueOnce(opts.blockerRows?.[index] ?? (index === 4 ? [{ count: 0 }] : []));
    const userDelete = jest.fn();
    if (opts.deleteError) userDelete.mockRejectedValue(opts.deleteError);
    else userDelete.mockResolvedValue(undefined);
    const userUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(opts.target === undefined ? { id: 'u-2', email: 'x@y.ng', role: 'DISPATCHER', isActive: true } : opts.target),
        count: jest.fn().mockResolvedValue(opts.adminCount ?? 3),
        delete: userDelete,
        update: userUpdate,
      },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      shipment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      driverAssignment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      vehicle: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $queryRawUnsafe: queryRaw,
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
    } as unknown as PrismaService;
    const config = { get: () => undefined } as unknown as ConfigService;
    const service = new AuthService(config, {} as JwtService, prisma, { assertAllowed: jest.fn() } as unknown as RateLimitService, {} as unknown as UsersService);
    return { service, userDelete, userUpdate, prisma };
  }

  it('hard-deletes an account with no history', async () => {
    const { service, userDelete } = buildService({ target: { id: 'u-2', email: 'x@y.ng', role: 'DISPATCHER', isActive: true } });
    const result = await service.deleteUserByAdmin('admin-1', 'u-2');
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'u-2' } });
    expect(result.outcome).toBe('DELETED');
  });

  it('deactivates instead of deleting when the account has FK-protected history (P2003)', async () => {
    const p2003 = new Prisma.PrismaClientKnownRequestError('FK', { code: 'P2003', clientVersion: 'x' });
    const { service, userUpdate } = buildService({
      target: { id: 'u-2', email: 'c@y.ng', role: 'CUSTOMER', isActive: true },
      deleteError: p2003,
    });
    const result = await service.deleteUserByAdmin('admin-1', 'u-2');
    expect(userUpdate).toHaveBeenCalledWith({ where: { id: 'u-2' }, data: { isActive: false, verificationStatus: 'SUSPENDED' } });
    expect(result.outcome).toBe('DEACTIVATED');
  });

  // Removing used to go ahead mid-load, leaving a customer's cargo with a driver nobody
  // could reach, the same gap account deletion had.
  it('refuses while the driver is carrying a load, and changes nothing', async () => {
    const { service, userDelete, userUpdate } = buildService({
      target: { id: 'u-2', email: 'd@y.ng', role: 'DRIVER', isActive: true },
      blockerRows: [[], [{ reference: 'TRK-7', status: 'IN_TRANSIT' }]],
    });
    await expect(service.deleteUserByAdmin('admin-1', 'u-2')).rejects.toThrow("can't be removed yet. Finish these first: Driver on TRK-7 (in transit).");
    expect(userDelete).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it('closes unpaid bookings, unanswered offers and the truck seat when it deactivates', async () => {
    const p2003 = new Prisma.PrismaClientKnownRequestError('FK', { code: 'P2003', clientVersion: 'x' });
    const { service, prisma } = buildService({ target: { id: 'u-2', email: 'd@y.ng', role: 'DRIVER', isActive: true }, deleteError: p2003 });
    await service.deleteUserByAdmin('admin-1', 'u-2');
    expect(prisma.shipment.updateMany).toHaveBeenCalledWith({ where: { customerId: 'u-2', status: { in: ['DRAFT', 'QUOTED'] } }, data: { status: 'CANCELLED' } });
    expect(prisma.driverAssignment.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { driverId: 'u-2', status: 'OFFERED' } }));
    expect(prisma.vehicle.updateMany).toHaveBeenCalledWith({ where: { assignedDriverId: 'u-2' }, data: { assignedDriverId: null } });
  });

  it('refuses to delete your own account', async () => {
    const { service } = buildService({ target: { id: 'admin-1', email: 'a@y.ng', role: 'ADMIN', isActive: true } });
    await expect(service.deleteUserByAdmin('admin-1', 'admin-1')).rejects.toThrow('your own account');
  });

  it('refuses to remove the last active administrator', async () => {
    const { service } = buildService({ target: { id: 'u-2', email: 'a2@y.ng', role: 'ADMIN', isActive: true }, adminCount: 1 });
    await expect(service.deleteUserByAdmin('admin-1', 'u-2')).rejects.toThrow('last active administrator');
  });

  it('404s for an unknown user', async () => {
    const { service } = buildService({ target: null });
    await expect(service.deleteUserByAdmin('admin-1', 'nope')).rejects.toThrow('not found');
  });
});

// refresh() previously never revoked the token it was given - every call just minted a
// new session, so a stolen refresh token stayed valid for its full 30-day lifetime no
// matter how many times the real user also refreshed. These tests pin down rotation
// (the presented token becomes unusable) and reuse detection (presenting an already-
// rotated token nukes every other active session, since that only happens if it leaked).
describe('AuthService.refresh rotates tokens and detects reuse', () => {
  function buildService(
    otpRow: { id: string; userId: string; revokedAt: Date | null; expiresAt: Date } | null,
    account: Record<string, unknown> | null = { id: 'user-1', email: 'a@b.com', role: 'CUSTOMER', isActive: true, verificationStatus: 'VERIFIED' },
  ) {
    const config = { get: () => undefined } as unknown as ConfigService;
    const jwt = { signAsync: jest.fn().mockResolvedValue('access-token') } as unknown as JwtService;
    const prisma = {
      refreshToken: {
        findFirst: jest.fn().mockResolvedValue(otpRow),
        update: jest.fn().mockResolvedValue(undefined),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        create: jest.fn().mockResolvedValue(undefined),
      },
      user: { findUnique: jest.fn() },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    const users = {
      findById: account ? jest.fn().mockResolvedValue(account) : jest.fn().mockRejectedValue(new NotFoundException('User not found.')),
    } as unknown as UsersService;
    const rateLimit = { assertAllowed: jest.fn().mockResolvedValue(undefined) } as unknown as RateLimitService;
    return { service: new AuthService(config, jwt, prisma, rateLimit, users), prisma, jwt };
  }

  const liveRow = () => ({ id: 'rt-1', userId: 'user-1', revokedAt: null, expiresAt: new Date(Date.now() + 1000 * 60 * 60) });

  it.each([
    ['deactivated', { id: 'user-1', email: 'a@b.com', role: 'DRIVER', isActive: false, verificationStatus: 'SUSPENDED' }],
    ['suspended', { id: 'user-1', email: 'a@b.com', role: 'DRIVER', isActive: true, verificationStatus: 'SUSPENDED' }],
    ['deleted', null],
  ])('refuses a %s account and ends all of its sessions', async (_label, account) => {
    const { service, prisma, jwt } = buildService(liveRow(), account);

    await expect(service.refresh('some-refresh-token')).rejects.toThrow('This account is no longer active.');

    expect((prisma.refreshToken.updateMany as jest.Mock)).toHaveBeenCalledWith({
      where: { userId: 'user-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect((prisma.refreshToken.create as jest.Mock)).not.toHaveBeenCalled();
    expect(jwt.signAsync as jest.Mock).not.toHaveBeenCalled();
  });

  it('a database error while checking the account does not end any session', async () => {
    const { service, prisma } = buildService(liveRow());
    (service as unknown as { users: { findById: jest.Mock } }).users.findById = jest.fn().mockRejectedValue(new Error('connection reset'));

    await expect(service.refresh('some-refresh-token')).rejects.toThrow('connection reset');
    expect((prisma.refreshToken.updateMany as jest.Mock)).not.toHaveBeenCalled();
    expect((prisma.refreshToken.update as jest.Mock)).not.toHaveBeenCalled();
  });

  it('keeps the portal the person signed in to when the account has that role', async () => {
    const account = { id: 'user-1', email: 'a@b.com', role: 'TRUCK_OWNER', availableRoles: ['TRUCK_OWNER', 'DRIVER'], isActive: true, verificationStatus: 'VERIFIED' };
    const { service, jwt } = buildService(liveRow(), account);

    const session = await service.refresh('some-refresh-token', 'DRIVER');

    expect(jwt.signAsync as jest.Mock).toHaveBeenCalledWith(expect.objectContaining({ role: 'DRIVER' }));
    expect(session.user.role).toBe('DRIVER');
  });

  it('falls back to the account role when the requested role is not one it has, or none is sent', async () => {
    const account = { id: 'user-1', email: 'a@b.com', role: 'CUSTOMER', isActive: true, verificationStatus: 'VERIFIED' };
    const asked = buildService(liveRow(), account);
    expect((await asked.service.refresh('some-refresh-token', 'ADMIN')).user.role).toBe('CUSTOMER');
    expect(asked.jwt.signAsync as jest.Mock).toHaveBeenCalledWith(expect.objectContaining({ role: 'CUSTOMER' }));

    const plain = buildService(liveRow(), account);
    expect((await plain.service.refresh('some-refresh-token')).user.role).toBe('CUSTOMER');
  });

  it('revokes the presented token as part of issuing a new session (rotation)', async () => {
    const row = { id: 'rt-1', userId: 'user-1', revokedAt: null, expiresAt: new Date(Date.now() + 1000 * 60 * 60) };
    const { service, prisma } = buildService(row);

    await service.refresh('some-refresh-token');

    expect((prisma.refreshToken.update as jest.Mock)).toHaveBeenCalledWith({ where: { id: 'rt-1' }, data: { revokedAt: expect.any(Date) } });
  });

  it('rejects an already-rotated (revoked) token and revokes every other active session for that user', async () => {
    const row = { id: 'rt-1', userId: 'user-1', revokedAt: new Date(), expiresAt: new Date(Date.now() + 1000 * 60 * 60) };
    const { service, prisma } = buildService(row);

    await expect(service.refresh('stolen-refresh-token')).rejects.toThrow();

    expect((prisma.refreshToken.updateMany as jest.Mock)).toHaveBeenCalledWith({
      where: { userId: 'user-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    // A reuse attempt must never itself rotate/mint a new session.
    expect((prisma.refreshToken.update as jest.Mock)).not.toHaveBeenCalled();
  });

  it('rejects an expired token without treating it as a reuse/theft signal', async () => {
    const row = { id: 'rt-1', userId: 'user-1', revokedAt: null, expiresAt: new Date(Date.now() - 1000) };
    const { service, prisma } = buildService(row);

    await expect(service.refresh('expired-refresh-token')).rejects.toThrow();
    expect((prisma.refreshToken.updateMany as jest.Mock)).not.toHaveBeenCalled();
  });

  // createSession() used to swallow a failed refresh-token insert and still return the
  // refreshToken value to the client as if it were durable - the caller's very next
  // refresh attempt would reject it as "invalid or expired" with no warning at the time
  // the session was created. Reachable here specifically: refresh() revokes the
  // presented token BEFORE minting the new one, so a failure at this exact point could
  // leave the caller with no valid refresh token at all.
  it('throws instead of returning a session with a refresh token that failed to save', async () => {
    const row = { id: 'rt-1', userId: 'user-1', revokedAt: null, expiresAt: new Date(Date.now() + 1000 * 60 * 60) };
    const { service, prisma } = buildService(row);
    (prisma.refreshToken.create as jest.Mock).mockRejectedValue(new Error('connection reset'));

    await expect(service.refresh('some-refresh-token')).rejects.toThrow();
    // The old token was still revoked (correct - it was legitimately redeemed), but the
    // caller must never receive a "successful" session that isn't actually durable.
    expect((prisma.refreshToken.update as jest.Mock)).toHaveBeenCalledWith({ where: { id: 'rt-1' }, data: { revokedAt: expect.any(Date) } });
  });
});

// SettingsService.requestAccountDeletion() (the in-app "Request account deletion" flow)
// only ever wrote an audit-log entry and notified staff - nothing anywhere called this
// method, so every reviewed deletion request went into a black hole no admin action could
// resolve. These tests pin down that an admin decision actually executes the deletion.
describe('AuthService.adminExecuteAccountDeletion', () => {
  // `blockerRows` answers the five blocker queries in order: own shipments, loads driven,
  // loads on owned trucks, payouts in flight, open disputes.
  function buildService(user: { id: string; isActive: boolean } | null, blockerRows: unknown[][] = []) {
    const config = { get: () => undefined } as unknown as ConfigService;
    const jwt = {} as unknown as JwtService;
    const transaction = jest.fn().mockResolvedValue(undefined);
    const queryRaw = jest.fn();
    for (let index = 0; index < 5; index += 1) queryRaw.mockResolvedValueOnce(blockerRows[index] ?? (index === 4 ? [{ count: 0 }] : []));
    const prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn().mockResolvedValue(undefined) },
      refreshToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      otpCode: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      profile: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      shipment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      driverAssignment: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      vehicle: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $queryRawUnsafe: queryRaw,
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $transaction: transaction,
    } as unknown as PrismaService;
    const users = {} as unknown as UsersService;
    const rateLimit = {} as unknown as RateLimitService;
    return { service: new AuthService(config, jwt, prisma, rateLimit, users), prisma, transaction };
  }

  it('actually anonymizes the account via a real transaction, not just an audit-log note', async () => {
    const { service, transaction } = buildService({ id: 'user-1', isActive: true });

    const result = await service.adminExecuteAccountDeletion('user-1', 'admin-1', 'Confirmed by phone');

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(result.deleted).toBe(true);
  });

  it('rejects executing deletion for an account that was already deleted', async () => {
    const { service, transaction } = buildService({ id: 'user-1', isActive: false });

    await expect(service.adminExecuteAccountDeletion('user-1', 'admin-1')).rejects.toThrow('already been deleted');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects executing deletion for an account that does not exist', async () => {
    const { service, transaction } = buildService(null);

    await expect(service.adminExecuteAccountDeletion('ghost-user', 'admin-1')).rejects.toThrow('not found');
    expect(transaction).not.toHaveBeenCalled();
  });

  // Deleting used to go ahead mid-load: a customer's cargo was left with a driver nobody
  // could reach, or a paid shipment or payout with an account nobody could sign in to.
  it('refuses while the driver is carrying a load, and deletes nothing', async () => {
    const { service, transaction } = buildService({ id: 'user-1', isActive: true }, [[], [{ reference: 'TRK-1', status: 'IN_TRANSIT' }]]);

    await expect(service.adminExecuteAccountDeletion('user-1', 'admin-1')).rejects.toThrow('Driver on TRK-1 (in transit)');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('refuses while the customer has a paid shipment, a payout is in flight or a dispute is open', async () => {
    const { service, transaction } = buildService({ id: 'user-1', isActive: true }, [
      [{ reference: 'TRK-2', status: 'DELIVERED' }],
      [],
      [{ reference: 'TRK-3', status: 'PICKED_UP', plateNumber: 'LAG-1' }],
      [{ amountKobo: 1500000, status: 'APPROVED' }],
      [{ count: 1 }],
    ]);

    const error = await service.adminExecuteAccountDeletion('user-1', 'admin-1').catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('Shipment TRK-2 is delivered, payment not yet released.');
    expect(message).toContain('LAG-1 is on TRK-3 (picked up).');
    expect(message).toContain('approved and not yet paid');
    expect(message).toContain('A dispute is still open.');
    expect(transaction).not.toHaveBeenCalled();
  });

  it('closes unpaid bookings, unanswered offers and the truck seat once deleted', async () => {
    const { service, prisma } = buildService({ id: 'user-1', isActive: true });

    await service.adminExecuteAccountDeletion('user-1', 'admin-1');

    expect(prisma.shipment.updateMany).toHaveBeenCalledWith({ where: { customerId: 'user-1', status: { in: ['DRAFT', 'QUOTED'] } }, data: { status: 'CANCELLED' } });
    expect(prisma.driverAssignment.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { driverId: 'user-1', status: 'OFFERED' } }));
    expect(prisma.vehicle.updateMany).toHaveBeenCalledWith({ where: { assignedDriverId: 'user-1' }, data: { assignedDriverId: null } });
    expect(prisma.$executeRawUnsafe).toHaveBeenCalledTimes(2);
  });
});

// This used to swallow a genuine OTP-row insert failure with only a "preview mode"
// comment - a leftover from before the OTP system was real - then proceed to claim
// `sent: true` and email a code out anyway. A real DB failure left new users with no
// valid OTP row to ever verify against: stuck unable to register, told it worked.
describe('AuthService.requestRegistrationCode never claims success when the OTP was not saved', () => {
  function buildService(otpCreate: jest.Mock) {
    const config = { get: jest.fn() } as unknown as ConfigService;
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      otpCode: { create: otpCreate },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    const rateLimit = { assertAllowed: jest.fn().mockResolvedValue(undefined) } as unknown as RateLimitService;
    const service = new AuthService(config, {} as JwtService, prisma, rateLimit, {} as UsersService);
    return { service };
  }

  it('throws instead of a fake "sent: true" when the OTP insert fails', async () => {
    const { service } = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.requestRegistrationCode({
      email: 'new@tracko.ng', phone: '+2348030000001', role: 'CUSTOMER' as never,
    } as never)).rejects.toThrow('Could not start registration');
  });

  it('still returns sent: true on genuine success', async () => {
    const { service } = buildService(jest.fn().mockResolvedValue(undefined));

    const result = await service.requestRegistrationCode({
      email: 'new@tracko.ng', phone: '+2348030000001', role: 'CUSTOMER' as never,
    } as never);

    expect(result.sent).toBe(true);
  });
});

// The sign-up code used to be returned in the response whenever the email failed to
// send. A failure can be provoked (e.g. by exhausting the email provider's rate limit),
// which let anyone register an address they do not own (found 14 October). The code is
// now returned only with EXPOSE_DEV_OTP=true (local development).
describe('AuthService.requestRegistrationCode never leaks the code outside development', () => {
  function buildService(configValues: Record<string, string | undefined>) {
    const config = { get: (key: string) => configValues[key] } as unknown as ConfigService;
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      otpCode: { create: jest.fn().mockResolvedValue(undefined) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    const rateLimit = { assertAllowed: jest.fn().mockResolvedValue(undefined) } as unknown as RateLimitService;
    return new AuthService(config, {} as JwtService, prisma, rateLimit, {} as UsersService);
  }

  const request = { email: 'new@tracko.ng', phone: '+2348030000001', role: 'CUSTOMER' as never } as never;

  it('does not return the code when no email provider is configured', async () => {
    const result = await buildService({}).requestRegistrationCode(request);
    expect(result).not.toHaveProperty('devCode');
    expect(result.delivery.sent).toBe(false);
  });

  it('returns the code only with EXPOSE_DEV_OTP=true (local development)', async () => {
    const result = await buildService({ EXPOSE_DEV_OTP: 'true' }).requestRegistrationCode(request);
    expect(result.devCode).toMatch(/^\d{6}$/);
  });

  it('does not return the code when Resend is configured but the send fails', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: false,
      json: async () => ({ message: 'You can only send testing emails to your own email address.' }),
    } as Response);
    try {
      const result = await buildService({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'test_key' }).requestRegistrationCode(request);
      expect(result).not.toHaveProperty('devCode');
      expect(result.delivery.sent).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('does NOT return devCode once the email actually sends', async () => {
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ id: 'email_123' }),
    } as Response);
    try {
      const result = await buildService({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 'test_key' }).requestRegistrationCode(request);
      expect(result.devCode).toBeUndefined();
      expect(result.delivery.sent).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
