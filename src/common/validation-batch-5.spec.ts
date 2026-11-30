// Validation batch 5 (30 Nov 2026): the request bodies the earlier batches did not cover.
import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from '../auth/auth.service';
import type { RateLimitService } from '../auth/rate-limit.service';
import { TranscribeVoiceDto } from '../communication/dto/transcribe-voice.dto';
import { NotificationsService } from '../notifications/notifications.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SettingsService } from '../settings/settings.service';
import type { UsersService } from '../users/users.service';

const TOKEN = 'ExponentPushToken[abc123]';

function settingsWith(prisma: Record<string, unknown>, config: Record<string, string> = {}) {
  return new SettingsService(
    { auditLog: { create: jest.fn().mockResolvedValue(undefined) }, ...prisma } as unknown as PrismaService,
    { create: jest.fn() } as unknown as NotificationsService,
    { get: (key: string) => config[key] } as unknown as ConfigService,
    {} as unknown as AuthService,
  );
}

describe('push token', () => {
  let queryRawUnsafe: jest.Mock;
  let service: NotificationsService;
  beforeEach(() => {
    queryRawUnsafe = jest.fn().mockResolvedValue([]);
    service = new NotificationsService({ $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService);
  });

  it('saves a normal token with its platform and device', async () => {
    await service.registerPushToken('user-1', TOKEN, 'ios', 'device-1');
    expect(queryRawUnsafe.mock.calls[0].slice(3)).toEqual([TOKEN, 'ios', 'device-1']);
  });

  it('refuses a token that is not text or is too long', async () => {
    await expect(service.registerPushToken('user-1', { token: TOKEN })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.registerPushToken('user-1', `ExponentPushToken[${'a'.repeat(300)}]`)).rejects.toBeInstanceOf(BadRequestException);
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('refuses an overlong platform or device id instead of storing it', async () => {
    await expect(service.registerPushToken('user-1', TOKEN, 'x'.repeat(21))).rejects.toThrow('Platform must be 20 characters or fewer.');
    await expect(service.registerPushToken('user-1', TOKEN, 'ios', 'd'.repeat(201))).rejects.toThrow('Device id must be 200 characters or fewer.');
    await expect(service.registerPushToken('user-1', TOKEN, { os: 'ios' })).rejects.toThrow('Platform must be text.');
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('ignores an unregister with no usable token', async () => {
    await expect(service.unregisterPushToken('user-1', 42)).resolves.toEqual({ unregistered: false });
    await expect(service.unregisterPushToken('user-1', 'x'.repeat(201))).resolves.toEqual({ unregistered: false });
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('notification preferences', () => {
  it('only saves the known keys, as true or false', async () => {
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const service = settingsWith({ $executeRawUnsafe: executeRawUnsafe, $queryRawUnsafe: jest.fn().mockResolvedValue([]) });
    await expect(service.updateNotificationPreference('user-1', 'CUSTOMER', { key: 'x'.repeat(5000), value: true })).rejects.toThrow('Preference must be one of');
    await expect(service.updateNotificationPreference('user-1', 'CUSTOMER', { key: 'push', value: 'false' })).rejects.toThrow('on (true) or off (false)');
    expect(executeRawUnsafe).not.toHaveBeenCalled();
    await service.updateNotificationPreference('user-1', 'CUSTOMER', { key: 'push', value: false }).catch(() => undefined);
    expect(executeRawUnsafe.mock.calls[0].slice(2)).toEqual(['user-1', 'CUSTOMER', 'push', false]);
  });
});

describe('platform settings', () => {
  let upsert: jest.Mock;
  let service: SettingsService;
  beforeEach(() => {
    upsert = jest.fn().mockResolvedValue(undefined);
    service = settingsWith({ platformSetting: { upsert } });
  });

  it('accepts a number or true/false sent as JSON instead of failing with a 500', async () => {
    await service.updatePlatformSetting('trackingRetentionDays', 30, 'admin-1');
    await service.updatePlatformSetting('maintenanceMode', false, 'admin-1');
    expect(upsert.mock.calls.map((call) => call[0].update.value)).toEqual(['30', 'false']);
    await expect(service.updatePlatformSetting('maintenanceMode', { on: true }, 'admin-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('keeps the payout schedule to its four values', async () => {
    await service.updatePlatformSetting('payout', ' Monthly ', 'admin-1');
    expect(upsert.mock.calls[0][0].update.value).toBe('monthly');
    await expect(service.updatePlatformSetting('payout', 'whenever', 'admin-1')).rejects.toThrow('Payout schedule must be one of');
  });

  it('limits free-text settings', async () => {
    await expect(service.updatePlatformSetting('supportHours', 'x'.repeat(201), 'admin-1')).rejects.toThrow('200 characters or fewer');
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe('driver safety settings', () => {
  let executeRawUnsafe: jest.Mock;
  let service: SettingsService;
  beforeEach(() => {
    executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const queryRawUnsafe = jest.fn().mockResolvedValue([
      { availableForAssignments: true, shareLiveTripLocation: true, nightDrivingCheckIns: false, emergencyContact: null },
    ]);
    service = settingsWith({ $executeRawUnsafe: executeRawUnsafe, $queryRawUnsafe: queryRawUnsafe });
  });

  it('turns a setting off when "false" is sent as text', async () => {
    const saved = await service.updateSafetySetting({ key: 'shareLiveTripLocation', value: 'false' }, 'driver-1');
    expect(saved.shareLiveTripLocation).toBe(false);
    expect(executeRawUnsafe.mock.calls[0][4]).toBe(false);
  });

  it('refuses a value that is not on or off, and an overlong emergency contact', async () => {
    await expect(service.updateSafetySetting({ key: 'nightDrivingCheckIns', value: 'maybe' }, 'driver-1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.updateSafetySetting({ key: 'emergencyContact', value: '0'.repeat(121) }, 'driver-1')).rejects.toThrow('120 characters or fewer');
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('support ticket resolution and payout account', () => {
  it('refuses an overlong resolution note before touching the ticket', async () => {
    const queryRawUnsafe = jest.fn();
    const service = settingsWith({ $queryRawUnsafe: queryRawUnsafe });
    await expect(service.resolveSupportTicket('SUP-1', 'admin-1', { resolution: 'x'.repeat(2001) })).rejects.toThrow('2,000 characters or fewer');
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('only sends a 10-digit account number and a plain bank code to the bank check', async () => {
    const fetchMock = jest.fn();
    (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
    const service = settingsWith({}, { PAYSTACK_SECRET_KEY: 'sk_test_x' });
    for (const input of [
      { bankCode: '058', accountNumber: '01234567890123' },
      { bankCode: '058', accountNumber: '01234ABCDE' },
      { bankCode: '058&x=1', accountNumber: '0123456789' },
    ]) {
      await expect(service.setPayoutAccount('driver-1', input)).rejects.toThrow('10-digit account number');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('admin-created accounts', () => {
  it('refuses text that is not text or too long, before creating anything', async () => {
    const users = { create: jest.fn() } as unknown as UsersService;
    const service = new AuthService({ get: jest.fn() } as unknown as ConfigService, {} as JwtService, {} as PrismaService, {} as RateLimitService, users);
    const base = { fullName: 'Ada Obi', email: 'ada@example.com', phone: '08031234567', role: 'DISPATCHER' };
    await expect(service.createUserByAdmin('admin-1', { ...base, fullName: 'x'.repeat(121) })).rejects.toThrow('Full name must be 120 characters or fewer.');
    await expect(service.createUserByAdmin('admin-1', { ...base, phone: ['0803'] as unknown as string })).rejects.toThrow('Phone number must be text.');
    await expect(service.createUserByAdmin('admin-1', { ...base, email: { a: 1 } as unknown as string })).rejects.toThrow('Email must be text.');
    expect(users.create).not.toHaveBeenCalled();
  });
});

describe('voice transcription body', () => {
  const errors = async (body: object) => (await validate(plainToInstance(TranscribeVoiceDto, body))).map((error) => error.property);

  it('accepts what the app sends', async () => {
    expect(await errors({ durationSeconds: 12, base64: 'AAAA', mimeType: 'audio/webm;codecs=opus', languageHint: 'yo' })).toEqual([]);
  });

  it('refuses a negative or huge duration, a non-audio type and a long language hint', async () => {
    expect(await errors({ durationSeconds: -1 })).toEqual(['durationSeconds']);
    expect(await errors({ durationSeconds: 99999 })).toEqual(['durationSeconds']);
    expect(await errors({ durationSeconds: 5, mimeType: 'text/html' })).toEqual(['mimeType']);
    expect(await errors({ durationSeconds: 5, languageHint: 'x'.repeat(11) })).toEqual(['languageHint']);
  });
});
