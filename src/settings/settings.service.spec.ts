import { BadRequestException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { SettingsService } from './settings.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { ConfigService } from '@nestjs/config';
import type { AuthService } from '../auth/auth.service';

const noopAuthService = {} as unknown as AuthService;

describe('SettingsService driver availability', () => {
  it('persists whether a driver accepts new shipment offers', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{
      availableForAssignments: true,
      shareLiveTripLocation: true,
      nightDrivingCheckIns: true,
      emergencyContact: null,
    }]);
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const prisma = { $queryRawUnsafe: queryRawUnsafe, $executeRawUnsafe: executeRawUnsafe } as unknown as PrismaService;
    const service = new SettingsService(
      prisma,
      {} as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );

    const result = await service.updateSafetySetting(
      { key: 'availableForAssignments', value: false },
      'driver-1',
    );

    expect(result.availableForAssignments).toBe(false);
    expect(executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('"availableForAssignments"'),
      expect.any(String),
      'driver-1',
      false,
      true,
      true,
      null,
    );
  });

  it('validates and stores a driver foreground location', async () => {
    const locationUpdatedAt = new Date();
    const queryRawUnsafe = jest.fn().mockResolvedValue([{
      availableForAssignments: true,
      lastKnownLatitude: 6.5244,
      lastKnownLongitude: 3.3792,
      locationUpdatedAt,
    }]);
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    const service = new SettingsService(
      prisma,
      {} as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );

    const result = await service.updateDriverAvailabilityLocation('driver-1', {
      latitude: 6.5244,
      longitude: 3.3792,
    });

    expect(result).toMatchObject({ lastKnownLatitude: 6.5244, lastKnownLongitude: 3.3792 });
    expect(queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('"locationUpdatedAt"'),
      expect.any(String),
      'driver-1',
      6.5244,
      3.3792,
    );
  });

  it('rejects invalid driver coordinates before writing', async () => {
    const queryRawUnsafe = jest.fn();
    const service = new SettingsService(
      { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService,
      {} as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );

    await expect(service.updateDriverAvailabilityLocation('driver-1', {
      latitude: 200,
      longitude: 3.3792,
    })).rejects.toThrow('valid latitude');
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });
});

// sendEmergencyAlert()/reportSafetyIncident() both go through createSafetyTicket(), whose
// catch block used to swallow ANY failure - a broken DB connection, a failed insert,
// anything - into a fake { sent: true, reported: true } response. A driver or customer
// hitting the panic button believed operations had been alerted when nothing was ever
// persisted or sent. These tests pin down that a real failure now surfaces as a real
// failure, and that a genuine success still returns the honest confirmation.
describe('SettingsService safety alerts never fake success on failure', () => {
  let executeRawUnsafe: jest.Mock;
  let auditLogCreate: jest.Mock;
  let notificationsCreate: jest.Mock;
  let service: SettingsService;

  beforeEach(() => {
    executeRawUnsafe = jest.fn().mockResolvedValue(1);
    auditLogCreate = jest.fn().mockResolvedValue(undefined);
    notificationsCreate = jest.fn().mockResolvedValue({ id: 'notif-1' });
    const prisma = {
      $executeRawUnsafe: executeRawUnsafe,
      auditLog: { create: auditLogCreate },
    } as unknown as PrismaService;
    const notifications = { create: notificationsCreate } as unknown as NotificationsService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    service = new SettingsService(prisma, notifications, config, noopAuthService);
  });

  it('throws a real error instead of a fake success when the SupportTicket insert fails', async () => {
    executeRawUnsafe.mockRejectedValue(new Error('connection reset'));

    await expect(service.sendEmergencyAlert('driver-1', 'DRIVER', {})).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    // Nothing downstream should have been attempted once the ticket itself failed to persist.
    expect(notificationsCreate).not.toHaveBeenCalled();
  });

  it('returns an honest sent/reported confirmation when the ticket is actually persisted', async () => {
    const result = await service.reportSafetyIncident('driver-1', { message: 'Truck broke down' });

    expect(result).toMatchObject({ sent: true, reported: true, status: 'OPEN', priority: 'HIGH' });
    expect(executeRawUnsafe).toHaveBeenCalledTimes(1);
    // Admin, dispatcher, and the reporting user themselves are all notified.
    expect(notificationsCreate).toHaveBeenCalledTimes(3);
  });

  it('the ticket itself is already safely persisted even if a notification promise somehow rejects afterwards', async () => {
    notificationsCreate.mockRejectedValueOnce(new Error('push provider down'));

    await expect(service.sendEmergencyAlert('cust-1', 'CUSTOMER', {})).rejects.toThrow('push provider down');
    // In practice NotificationsService.create() catches its own errors and never rejects -
    // this only simulates the hypothetical case. Either way, staff can still find the
    // ticket in the support queue because the insert already committed before this ran.
    expect(executeRawUnsafe).toHaveBeenCalledTimes(1);
  });
});

// driverEarnings() falls back to a fixed preview balance (₦512,400) if its real balance
// computation fails, for the read-only earnings screen. requestDriverWithdrawal() must
// never validate a real withdrawal amount against that fake number - previously it did,
// via the same driverEarnings() call, meaning a DB hiccup could let a withdrawal request
// through that had nothing to do with the driver's actual released escrow.
describe('SettingsService.requestDriverWithdrawal never validates against the fake preview balance', () => {
  let queryRawUnsafe: jest.Mock;
  let payoutFindMany: jest.Mock;
  let payoutCreate: jest.Mock;
  let service: SettingsService;

  beforeEach(() => {
    queryRawUnsafe = jest.fn();
    payoutFindMany = jest.fn().mockResolvedValue([]);
    payoutCreate = jest.fn().mockResolvedValue({ id: 'payout-1', status: 'PENDING' });
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      payout: { findMany: payoutFindMany, create: payoutCreate },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) } as unknown as NotificationsService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    service = new SettingsService(prisma, notifications, config, noopAuthService);
  });

  it('throws instead of silently falling back to the fake balance when the real computation fails', async () => {
    queryRawUnsafe.mockRejectedValue(new Error('connection reset'));

    await expect(
      service.requestDriverWithdrawal('driver-1', { amountKobo: 10_000_000 }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
    expect(payoutCreate).not.toHaveBeenCalled();
  });

  it('still allows a real withdrawal within the real (non-fake) available balance', async () => {
    queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql.includes('"BankAccount"')) {
        return Promise.resolve([{ id: 'bank-1', bankName: 'GTBank', maskedNumber: '**** 1234', holderName: 'A Driver', verified: true, payoutSchedule: 'Weekly', pendingPayout: 'N0' }]);
      }
      if (sql.includes('"User"')) {
        return Promise.resolve([{ verificationStatus: 'VERIFIED' }]);
      }
      if (sql.includes(`e."status" = 'RELEASED'`)) {
        return Promise.resolve([{ shipmentId: 'shp-1', reference: 'TRK-1', route: 'Lagos to Abuja', amount: 20_000_000, currency: 'NGN', status: 'RELEASED', updatedAt: new Date() }]);
      }
      return Promise.resolve([]);
    });

    const result = await service.requestDriverWithdrawal('driver-1', { amountKobo: 10_000_000 });

    expect(payoutCreate).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('PENDING');
  });
});

describe('SettingsService driver and truck-owner settlement split', () => {
  function buildSettlementService(share = '70') {
    const queryRawUnsafe = jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('"BankAccount"')) return Promise.resolve([]);
      if (sql.includes(`e."status" = 'RELEASED'`)) {
        return Promise.resolve([{ shipmentId: 'shp-1', reference: 'TRK-1', route: 'Lagos to Abuja', amount: 3_000_000, currency: 'NGN', status: 'RELEASED', updatedAt: new Date('2026-09-24') }]);
      }
      return Promise.resolve([]);
    });
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ key: 'driverOwnerSharePercent', value: share }) },
      payout: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    return {
      queryRawUnsafe,
      service: new SettingsService(
        prisma,
        { create: jest.fn() } as unknown as NotificationsService,
        { get: jest.fn() } as unknown as ConfigService,
        noopAuthService,
      ),
    };
  }

  it('calculates owner earnings only from accepted assignments using a separately owned truck', async () => {
    const { service, queryRawUnsafe } = buildSettlementService();

    const result = await service.ownerEarnings('owner-1', { strict: true });

    expect(result).toMatchObject({ beneficiary: 'TRUCK_OWNER', sharePercent: 30, releasedTotal: 3_000_000 });
    const releasedSql = queryRawUnsafe.mock.calls.find(([sql]) => String(sql).includes(`e."status" = 'RELEASED'`))?.[0];
    expect(releasedSql).toContain('v."ownerId" = $1');
    expect(releasedSql).toContain('v."ownerId" <> da."driverId"');
    expect(queryRawUnsafe.mock.calls.some((call) => call[1] === 'owner-1' && call[2] === 70)).toBe(true);
  });

  it('keeps self-owned truck income at 100% for the driver', async () => {
    const { service, queryRawUnsafe } = buildSettlementService('65');

    const result = await service.driverEarnings('driver-1', { strict: true });

    expect(result).toMatchObject({ beneficiary: 'DRIVER', sharePercent: 65 });
    const releasedSql = queryRawUnsafe.mock.calls.find(([sql]) => String(sql).includes(`e."status" = 'RELEASED'`))?.[0];
    expect(releasedSql).toContain('else (e."amount" - coalesce(e."platformFeeKobo", 0)) end');
    expect(releasedSql).toContain('v."ownerId" <> da."driverId"');
  });

  // Trako's commission stays with Trako: drivers and owners share only the carrier amount.
  it('splits only the carrier amount, after Trako\'s commission, for drivers and owners', async () => {
    const owner = buildSettlementService();
    await owner.service.ownerEarnings('owner-1', { strict: true });
    const ownerSql = String(owner.queryRawUnsafe.mock.calls.find(([sql]) => String(sql).includes(`e."status" = 'RELEASED'`))?.[0]);
    expect(ownerSql).toContain('round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * (100 - $2::numeric) / 100)');
    expect(ownerSql).not.toMatch(/round\(e\."amount"/);

    const driver = buildSettlementService();
    await driver.service.driverEarnings('driver-1', { strict: true });
    const driverSql = String(driver.queryRawUnsafe.mock.calls.find(([sql]) => String(sql).includes(`e."status" = 'RELEASED'`))?.[0]);
    expect(driverSql).toContain('round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * $2::numeric / 100)');
  });

  // A hired driver gets the pay recorded at booking; the truck owner, who fuels the truck,
  // gets the rest. Escrows without recorded pay keep the percentage split.
  it('pays a hired driver the recorded driver pay and the truck owner the rest', async () => {
    const owner = buildSettlementService();
    await owner.service.ownerEarnings('owner-1', { strict: true });
    const ownerSql = String(owner.queryRawUnsafe.mock.calls.find(([sql]) => String(sql).includes(`e."status" = 'RELEASED'`))?.[0]);
    expect(ownerSql).toContain('when e."driverPayKobo" is not null then (e."amount" - coalesce(e."platformFeeKobo", 0)) - e."driverPayKobo"');

    const driver = buildSettlementService();
    await driver.service.driverEarnings('driver-1', { strict: true });
    const driverSql = String(driver.queryRawUnsafe.mock.calls.find(([sql]) => String(sql).includes(`e."status" = 'RELEASED'`))?.[0]);
    expect(driverSql).toContain('then (coalesce(e."driverPayKobo", round(');
  });
});

describe('SettingsService truck-owner fleet reporting', () => {
  function buildOwnerService(overrides: Record<string, unknown> = {}) {
    const prisma = {
      vehicle: { findFirst: jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'TRK-OWN-01' }) },
      shipment: { findFirst: jest.fn().mockResolvedValue(null) },
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: '70' }) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      ...overrides,
    } as unknown as PrismaService;
    return {
      prisma,
      service: new SettingsService(
        prisma,
        { create: jest.fn() } as unknown as NotificationsService,
        { get: jest.fn() } as unknown as ConfigService,
        noopAuthService,
      ),
    };
  }

  it('records a maintenance expense only after confirming the truck belongs to the owner', async () => {
    const query = jest.fn().mockResolvedValue([{ id: 'expense-1', category: 'SERVICE', amountKobo: 250_000, serviceDate: new Date('2026-09-24') }]);
    const { service, prisma } = buildOwnerService({ $queryRawUnsafe: query });

    const result = await service.createVehicleExpense('vehicle-1', 'owner-1', { category: 'service', amountKobo: 250_000, odometerKm: 12000 });

    expect((prisma.vehicle.findFirst as jest.Mock)).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'vehicle-1', ownerId: 'owner-1' } }));
    expect(query).toHaveBeenCalledWith(expect.stringContaining('insert into "VehicleExpense"'), expect.any(String), 'vehicle-1', 'owner-1', 'SERVICE', 250_000, null, expect.any(Date), 12000, null, null);
    expect(result).toMatchObject({ id: 'expense-1', plateNumber: 'TRK-OWN-01', amountLabel: 'N2,500' });
  });

  it('rejects unsupported expense categories before writing a ledger row', async () => {
    const { service, prisma } = buildOwnerService();

    await expect(service.createVehicleExpense('vehicle-1', 'owner-1', { category: 'holiday', amountKobo: 10_000 }))
      .rejects.toThrow('Use one of');
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('refuses a receipt that is not a web link or image before writing a ledger row (27 Nov)', async () => {
    const { service, prisma } = buildOwnerService();

    await expect(service.createVehicleExpense('vehicle-1', 'owner-1', { category: 'fuel', amountKobo: 10_000, receiptUrl: 'javascript:alert(1)' }))
      .rejects.toThrow('Receipt is not a valid link.');
    await expect(service.createVehicleExpense('vehicle-1', 'owner-1', { category: 'fuel', amountKobo: 10_000, receiptUrl: { url: 'x' } as never }))
      .rejects.toThrow('Receipt must be a link.');
    expect(prisma.$queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('does not expose a load that is outside the owner fleet', async () => {
    const { service } = buildOwnerService();
    await expect(service.ownerLoadDetail('owner-1', 'shipment-elsewhere')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('calculates monthly profitability, utilization and maintenance reminders per truck', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-09-25T12:00:00Z').getTime());
    const query = jest.fn().mockResolvedValue([{
      vehicleId: 'vehicle-1', plateNumber: 'TRK-OWN-01', type: 'Flatbed', isActive: true,
      releasedIncome: 3_000_000, expenses: 500_000, completedLoads: 3, activeLoads: 1,
      distanceKm: 1200, operationalMinutes: 3600, nextServiceDate: new Date(Date.now() + 7 * 86_400_000),
      latestOdometerKm: 24500,
    }]);
    const { service } = buildOwnerService({ $queryRawUnsafe: query });

    const result = await service.ownerFleetAnalytics('owner-1', '2026-09');

    expect(result.month).toBe('2026-09');
    expect(result.summary).toMatchObject({ vehicleCount: 1, totalIncome: 3_000_000, totalExpenses: 500_000, netIncome: 2_500_000, completedLoads: 3, maintenanceDue: 1 });
    expect(result.vehicles[0]).toMatchObject({ plateNumber: 'TRK-OWN-01', netIncome: 2_500_000, profitMarginPercent: 83.3, maintenanceStatus: 'DUE_SOON', profitabilityRank: 1 });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('operationalMinutes'), 'owner-1', 70, expect.any(Date), expect.any(Date));
    clock.mockRestore();
  });

  it('rejects an invalid fleet statement month', async () => {
    const { service } = buildOwnerService();
    await expect(service.ownerFleetAnalytics('owner-1', 'September')).rejects.toBeInstanceOf(BadRequestException);
  });
});

// updatePlatformSetting() used to just echo `{ ...defaults, value: body.value }` straight
// back to the caller with no database write at all - toggling e.g. maintenance mode in the
// admin UI looked like it saved, but reverted to the hardcoded default on the next load.
describe('SettingsService platform settings are actually persisted', () => {
  let findMany: jest.Mock;
  let findUnique: jest.Mock;
  let upsert: jest.Mock;
  let auditLogCreate: jest.Mock;
  let service: SettingsService;

  beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([]);
    findUnique = jest.fn().mockResolvedValue(null);
    upsert = jest.fn().mockResolvedValue({ key: 'maintenanceMode', value: 'true' });
    auditLogCreate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      platformSetting: { findMany, findUnique, upsert },
      auditLog: { create: auditLogCreate },
    } as unknown as PrismaService;
    const notifications = {} as unknown as NotificationsService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    service = new SettingsService(prisma, notifications, config, noopAuthService);
  });

  it('falls back to catalog defaults for settings that have never been changed', async () => {
    const settings = await service.platformSettings();

    const maintenance = settings.find((entry) => entry.key === 'maintenanceMode');
    expect(maintenance).toMatchObject({ value: 'false', displayValue: 'Off' });
  });

  it('reflects a real stored override instead of the default', async () => {
    findMany.mockResolvedValue([{ key: 'maintenanceMode', value: 'true' }]);

    const settings = await service.platformSettings();

    const maintenance = settings.find((entry) => entry.key === 'maintenanceMode');
    expect(maintenance).toMatchObject({ value: 'true', displayValue: 'On' });
  });

  it('actually upserts a real row and audit-logs the change, keyed to the acting admin', async () => {
    const result = await service.updatePlatformSetting('maintenanceMode', 'true', 'admin-1');

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: 'maintenanceMode' },
      update: { value: 'true', updatedById: 'admin-1' },
      create: { key: 'maintenanceMode', value: 'true', updatedById: 'admin-1' },
    }));
    expect(auditLogCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actorId: 'admin-1', action: 'PLATFORM_SETTING_UPDATED' }),
    }));
    expect(result).toMatchObject({ key: 'maintenanceMode', value: 'true', displayValue: 'On' });
  });

  it('rejects an unknown setting key rather than silently creating one', async () => {
    await expect(service.updatePlatformSetting('notARealSetting', 'x', 'admin-1')).rejects.toThrow(
      'Unknown platform setting',
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects a non-boolean value for a boolean setting', async () => {
    await expect(service.updatePlatformSetting('maintenanceMode', 'yes', 'admin-1')).rejects.toThrow(
      'must be true or false',
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('rejects a pricing adjustment outside its safe range', async () => {
    await expect(service.updatePlatformSetting('pricingDemandSurgePercent', '75', 'admin-1')).rejects.toThrow(
      'must not exceed 50',
    );
    expect(upsert).not.toHaveBeenCalled();
  });

  it('persists a valid pricing adjustment', async () => {
    const result = await service.updatePlatformSetting('pricingDieselPriceNgn', '1750', 'admin-1');

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: 'pricingDieselPriceNgn' },
      update: { value: '1750', updatedById: 'admin-1' },
    }));
    expect(result).toMatchObject({ key: 'pricingDieselPriceNgn', value: '1750' });
  });

  it('lists the fuel prices and commission with the defaults new quotes really use', async () => {
    const settings = await service.platformSettings();
    const value = (key: string) => settings.find((entry) => entry.key === key)?.value;

    expect(value('pricingPetrolPriceNgn')).toBe('1355');
    expect(value('pricingDieselPriceNgn')).toBe('1800');
    expect(value('fee')).toBe('10');
    expect(value('pricingDriverTripAllowanceNgn')).toBe('15000');
    expect(value('pricingDriverPayPerKmNgn')).toBe('100');
    expect(value('pricingFlatbedBaseFareNgn')).toBe('50000');
    // Settings the formula no longer reads are not offered to admins.
    expect(settings.some((entry) => ['pricingServiceFeePercent', 'pricingFuelSurchargePercent', 'pricingFlatbedPerKmRateNgn'].includes(entry.key))).toBe(false);
  });

  it('refuses a commission above 30%', async () => {
    await expect(service.updatePlatformSetting('fee', '45', 'admin-1')).rejects.toThrow('must not exceed 30');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('lets an admin set the job board time, shown in minutes and Off at 0', async () => {
    const defaults = await service.platformSettings();
    expect(defaults.find((entry) => entry.key === 'jobBoardMinutes')).toMatchObject({ value: '10', displayValue: '10 minutes', type: 'number' });

    await expect(service.updatePlatformSetting('jobBoardMinutes', '30', 'admin-1')).resolves.toMatchObject({ value: '30', displayValue: '30 minutes' });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { key: 'jobBoardMinutes' }, update: { value: '30', updatedById: 'admin-1' } }));
    await expect(service.updatePlatformSetting('jobBoardMinutes', '0', 'admin-1')).resolves.toMatchObject({ value: '0', displayValue: 'Off' });
  });

  it('lets an admin set the driver price offer range, shown in % and Off at 0', async () => {
    const defaults = await service.platformSettings();
    expect(defaults.find((entry) => entry.key === 'jobBoardPriceRangePercent')).toMatchObject({ value: '30', displayValue: '30%', type: 'number' });
    await expect(service.updatePlatformSetting('jobBoardPriceRangePercent', '0', 'admin-1')).resolves.toMatchObject({ displayValue: 'Off' });
    await expect(service.updatePlatformSetting('jobBoardPriceRangePercent', '101', 'admin-1')).rejects.toThrow('must not exceed 100');
  });

  it('refuses a job board time outside 0-120 minutes', async () => {
    await expect(service.updatePlatformSetting('jobBoardMinutes', '121', 'admin-1')).rejects.toThrow('must not exceed 120');
    await expect(service.updatePlatformSetting('jobBoardMinutes', '-5', 'admin-1')).rejects.toThrow('must be at least 0');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('throws a real error instead of a fake success when the write fails', async () => {
    upsert.mockRejectedValue(new Error('connection reset'));

    await expect(service.updatePlatformSetting('maintenanceMode', 'true', 'admin-1')).rejects.toThrow(
      'Could not save',
    );
  });
});

describe('SettingsService pricing report uses accepted quote audit records', () => {
  it('summarizes quote value, weighted route rate, and live-route usage', async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'audit-quote-1',
        entityId: 'shipment-1',
        createdAt: new Date('2026-08-20T10:00:00.000Z'),
        actor: { email: 'customer@tracko.ng', profile: { fullName: 'Trako Customer' } },
        metadata: {
          quotedPriceKobo: 30_000_000,
          distanceKm: 300,
          provider: 'google',
          pricingMode: 'live_road_route',
          pricingVersion: '2026.08',
          pricingBreakdown: { truckType: 'Flatbed' },
        },
      },
      {
        id: 'audit-quote-2',
        entityId: 'shipment-2',
        createdAt: new Date('2026-08-19T10:00:00.000Z'),
        actor: { email: 'second@tracko.ng', profile: null },
        metadata: {
          quotedPriceKobo: 10_000_000,
          distanceKm: 100,
          provider: 'coordinate',
          pricingMode: 'coordinate_estimate',
          pricingVersion: '2026.08',
          pricingBreakdown: { truckType: 'Box truck' },
        },
      },
    ]);
    const prisma = { auditLog: { findMany } } as unknown as PrismaService;
    const service = new SettingsService(
      prisma,
      {} as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );

    const report = await service.pricingReport();

    expect(report).toMatchObject({
      acceptedQuoteCount: 2,
      totalQuoteValueKobo: 40_000_000,
      averageQuoteKobo: 20_000_000,
      averageRatePerKmKobo: 100_000,
      liveRoutePercent: 50,
    });
    expect(report.latestQuotes[0]).toMatchObject({
      shipmentId: 'shipment-1',
      customer: 'Trako Customer',
      truckType: 'Flatbed',
    });
  });
});

// Driver documents (license, insurance, etc.) previously landed on a hardcoded state
// regardless of upload, and nothing anywhere ever set one to VERIFIED - there was no real
// review workflow at all, unlike KYC which already had one. These pin down the real
// upload-then-review lifecycle: uploadDriverDocument() throws instead of faking success on
// a write failure, and reviewDriverDocument() actually transitions PENDING_REVIEW ->
// VERIFIED/REJECTED with a real, race-safe conditional update.
describe('SettingsService driver document review is a real workflow, not a fake state', () => {
  function buildService(queryRawUnsafe: jest.Mock) {
    const auditLogCreate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      auditLog: { create: auditLogCreate },
    } as unknown as PrismaService;
    const notificationsCreate = jest.fn().mockResolvedValue({ id: 'notif-1' });
    const notifications = { create: notificationsCreate } as unknown as NotificationsService;
    const config = { get: jest.fn() } as unknown as ConfigService;
    const service = new SettingsService(prisma, notifications, config, noopAuthService);
    return { service, auditLogCreate, notificationsCreate };
  }

  it('uploadDriverDocument throws a real error instead of a fake success when the write fails', async () => {
    const queryRawUnsafe = jest.fn().mockRejectedValue(new Error('connection reset'));
    const { service } = buildService(queryRawUnsafe);

    await expect(
      service.uploadDriverDocument('driver-1', 'license', { fileUrl: 'data:image/jpeg;base64,license' }),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('a genuinely successful upload lands the document on PENDING_REVIEW, not a fake verified/expiring state', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([
      { id: 'license', title: 'License', meta: 'Uploaded - pending review', state: 'pending_review', fileUrl: 'data:image/jpeg;base64,license' },
    ]);
    const { service } = buildService(queryRawUnsafe);

    const result = await service.uploadDriverDocument('driver-1', 'license', { fileUrl: 'data:image/jpeg;base64,license' });

    expect(result.document.state).toBe('pending_review');
  });

  it('reviewDriverDocument approves a pending document to VERIFIED and notifies the driver', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([
      { id: 'doc-1', userId: 'driver-1', title: 'License', state: 'verified' },
    ]);
    const { service, auditLogCreate, notificationsCreate } = buildService(queryRawUnsafe);

    const result = await service.reviewDriverDocument('doc-1', 'admin-1', { decision: 'APPROVE' });

    expect(result).toMatchObject({ id: 'doc-1', state: 'verified', decision: 'APPROVE' });
    expect(auditLogCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actorId: 'admin-1', action: 'DRIVER_DOCUMENT_APPROVED' }),
    }));
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-1', tone: 'SUCCESS' }));
  });

  it('reviewDriverDocument rejects a pending document with a note and notifies the driver why', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([
      { id: 'doc-1', userId: 'driver-1', title: 'License', state: 'rejected' },
    ]);
    const { service, notificationsCreate } = buildService(queryRawUnsafe);

    await service.reviewDriverDocument('doc-1', 'admin-1', { decision: 'REJECT', note: 'Photo is blurry' });

    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'driver-1',
      tone: 'DANGER',
      body: expect.stringContaining('Photo is blurry'),
    }));
  });

  it('rejects reviewing a document that is not actually pending (already reviewed, or race-lost)', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const { service } = buildService(queryRawUnsafe);

    await expect(service.reviewDriverDocument('doc-1', 'admin-1', { decision: 'APPROVE' })).rejects.toThrow(
      'already been reviewed',
    );
  });

  it('rejects an invalid decision value', async () => {
    const { service } = buildService(jest.fn());

    await expect(service.reviewDriverDocument('doc-1', 'admin-1', { decision: 'MAYBE' })).rejects.toThrow(
      'APPROVE or REJECT',
    );
  });

  it('refuses a reviewer note over 500 characters before writing anything (27 Nov)', async () => {
    const queryRawUnsafe = jest.fn();
    const { service } = buildService(queryRawUnsafe);

    await expect(service.reviewDriverDocument('doc-1', 'admin-1', { decision: 'REJECT', note: 'x'.repeat(501) })).rejects.toThrow(
      'Reviewer note must be 500 characters or fewer.',
    );
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('SettingsService vehicle document review', () => {
  function buildService(options?: { vehicle?: { id: string; plateNumber: string } | null; rows?: unknown[] }) {
    const queryRawUnsafe = jest.fn().mockResolvedValue(options?.rows ?? []);
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      vehicle: { findFirst: jest.fn().mockResolvedValue(options && 'vehicle' in options ? options.vehicle : { id: 'vehicle-1', plateNumber: 'LAG-123-AA' }) },
    } as unknown as PrismaService;
    const notificationsCreate = jest.fn().mockResolvedValue({ id: 'notice-1' });
    const service = new SettingsService(
      prisma,
      { create: notificationsCreate } as unknown as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );
    return { service, queryRawUnsafe, notificationsCreate };
  }

  it('does not let one owner inspect another owner\'s truck documents', async () => {
    const { service } = buildService({ vehicle: null });

    await expect(service.vehicleDocuments('vehicle-1', 'owner-2')).rejects.toThrow('Truck not found');
  });

  it('uploads a supported document into pending review and alerts operations', async () => {
    const { service, queryRawUnsafe, notificationsCreate } = buildService({ rows: [{ id: 'doc-1', state: 'pending_review' }] });

    const result = await service.uploadVehicleDocument('vehicle-1', 'owner-1', 'insurance', { fileUrl: 'data:image/jpeg;base64,insurance' });

    expect(result).toMatchObject({ uploaded: true, document: { state: 'pending_review' } });
    expect(queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('PENDING_REVIEW'), expect.any(String), 'vehicle-1', 'INSURANCE', expect.any(String), null, null, 'data:image/jpeg;base64,insurance');
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ role: 'ADMIN', entity: 'VehicleDocument' }));
  });

  it('requires an actionable reviewer note when rejecting a vehicle document', async () => {
    const { service } = buildService();

    await expect(service.reviewVehicleDocument('doc-1', 'admin-1', { decision: 'REJECT' })).rejects.toThrow('reviewer note');
    await expect(service.reviewVehicleDocument('doc-1', 'admin-1', { decision: 'REJECT', note: '   ' })).rejects.toThrow('reviewer note');
  });

  it('refuses a vehicle reviewer note over 500 characters before writing anything (27 Nov)', async () => {
    const { service, queryRawUnsafe } = buildService();

    await expect(service.reviewVehicleDocument('doc-1', 'admin-1', { decision: 'REJECT', note: 'x'.repeat(501) })).rejects.toThrow(
      'Reviewer note must be 500 characters or fewer.',
    );
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('approves only a pending document and notifies its owner', async () => {
    const { service, notificationsCreate } = buildService({ rows: [{ id: 'doc-1', vehicleId: 'vehicle-1', title: 'Insurance certificate', ownerId: 'owner-1', plateNumber: 'LAG-123-AA', state: 'verified' }] });

    const result = await service.reviewVehicleDocument('doc-1', 'admin-1', { decision: 'APPROVE' });

    expect(result).toMatchObject({ id: 'doc-1', state: 'verified', decision: 'APPROVE' });
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1', tone: 'SUCCESS' }));
  });
});

describe('SettingsService fleet assignments', () => {
  const readyDocuments = [
    { type: 'REGISTRATION', state: 'VERIFIED', expires: null },
    { type: 'INSURANCE', state: 'VERIFIED', expires: null },
    { type: 'ROADWORTHINESS', state: 'VERIFIED', expires: null },
  ];
  const verifiedDriver = { id: 'driver-1', role: 'DRIVER', isActive: true, verificationStatus: 'VERIFIED' };

  function buildService(prismaOverrides: Record<string, unknown> = {}) {
    const notificationsCreate = jest.fn().mockResolvedValue({ id: 'notice-1' });
    const prisma = {
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
      ...prismaOverrides,
    } as unknown as PrismaService;
    const service = new SettingsService(
      prisma,
      { create: notificationsCreate } as unknown as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );
    return { service, notificationsCreate };
  }

  it('flags a truck as not ready when a required document is missing or expired', async () => {
    const vehicleFindMany = jest.fn().mockResolvedValue([{
      id: 'vehicle-1', plateNumber: 'LAG-1', type: 'Flatbed', capacityKg: 5000, capacityM3: 20,
      ownerId: 'owner-1', owner: { profile: { fullName: 'Owner One' }, email: 'owner@tracko.ng' },
      assignedDriverId: null, assignedDriver: null,
      documents: [{ type: 'REGISTRATION', state: 'VERIFIED', expires: null }],
    }]);
    const userFindMany = jest.fn().mockResolvedValue([]);
    const { service } = buildService({ vehicle: { findMany: vehicleFindMany }, user: { findMany: userFindMany } });

    const result = await service.fleetAssignments();

    expect(result.vehicles[0]).toMatchObject({ id: 'vehicle-1', documentsReady: false });
  });

  it('rejects assigning a driver to a truck whose documents are not fully verified', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({
      id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1',
      documents: [{ type: 'REGISTRATION', state: 'PENDING_REVIEW', expires: null }],
    });
    const { service } = buildService({ vehicle: { findUnique: vehicleFindUnique } });

    await expect(service.assignDriverToVehicle('vehicle-1', 'driver-1')).rejects.toThrow('documents are verified');
  });

  it('rejects assigning a driver who is not an active, KYC-verified DRIVER', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', documents: readyDocuments });
    const userFindUnique = jest.fn().mockResolvedValue({ id: 'driver-1', role: 'DRIVER', isActive: true, verificationStatus: 'PENDING' });
    const { service } = buildService({ vehicle: { findUnique: vehicleFindUnique }, user: { findUnique: userFindUnique } });

    await expect(service.assignDriverToVehicle('vehicle-1', 'driver-1')).rejects.toThrow('KYC-verified');
  });

  it('assigns a verified driver to a ready truck, clears their other trucks, and notifies both parties', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', documents: readyDocuments });
    const userFindUnique = jest.fn().mockResolvedValue(verifiedDriver);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' });
    const findMany = jest.fn().mockResolvedValue([{ id: 'vehicle-9', plateNumber: 'OLD-9', ownerId: 'owner-9' }]);
    const transaction = jest.fn(async (_ops: unknown[]) => [await updateMany(), await update()]);
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: vehicleFindUnique, updateMany, update, findMany },
      user: { findUnique: userFindUnique },
      $transaction: transaction,
    });

    const result = await service.assignDriverToVehicle('vehicle-1', 'driver-1');

    expect(result).toMatchObject({ id: 'vehicle-1', assignedDriverId: 'driver-1' });
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { assignedDriverId: 'driver-1', id: { not: 'vehicle-1' } },
      data: { assignedDriverId: null },
    }));
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-1', tone: 'SUCCESS' }));
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1' }));
    // The owner of the truck the driver left is told, not left to find out.
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-9', title: 'Driver moved to another truck' }));
  });

  it('a driver put back on their own truck gets "Truck assigned" only, no owner notices about themselves', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'driver-1', documents: readyDocuments });
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const update = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' });
    // They leave someone else's truck (owner-9 is told) and one of their own (nobody to tell).
    const findMany = jest.fn().mockResolvedValue([
      { id: 'vehicle-9', plateNumber: 'OLD-9', ownerId: 'owner-9' },
      { id: 'vehicle-8', plateNumber: 'OWN-8', ownerId: 'driver-1' },
    ]);
    const transaction = jest.fn(async (_ops: unknown[]) => [await updateMany(), await update()]);
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: vehicleFindUnique, updateMany, update, findMany },
      user: { findUnique: jest.fn().mockResolvedValue(verifiedDriver) },
      $transaction: transaction,
    });

    await service.assignDriverToVehicle('vehicle-1', 'driver-1');

    const calls = (notificationsCreate as jest.Mock).mock.calls.map(([input]) => input as { userId: string; title: string });
    expect(calls.filter((call) => call.userId === 'driver-1').map((call) => call.title)).toEqual(['Truck assigned']);
    expect(calls).toContainEqual(expect.objectContaining({ userId: 'owner-9', title: 'Driver moved to another truck' }));
  });

  it('does not move a driver away from the truck attached to a live shipment', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-2', plateNumber: 'ABJ-2', ownerId: 'owner-1', documents: readyDocuments });
    const userFindUnique = jest.fn().mockResolvedValue(verifiedDriver);
    const transaction = jest.fn();
    const { service } = buildService({
      vehicle: { findUnique: vehicleFindUnique },
      user: { findUnique: userFindUnique },
      driverAssignment: { findFirst: jest.fn().mockResolvedValue({ vehicleId: 'vehicle-1', shipment: { reference: 'TRK-ACTIVE-1' } }) },
      $transaction: transaction,
    });

    await expect(service.assignDriverToVehicle('vehicle-2', 'driver-1')).rejects.toThrow(
      'committed to TRK-ACTIVE-1',
    );
    expect(transaction).not.toHaveBeenCalled();
  });

  it('an owner invites a driver instead of assigning them; the truck is unchanged until the driver accepts', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', type: 'Flatbed', ownerId: 'owner-1', isActive: true, assignedDriverId: null, documents: readyDocuments });
    const update = jest.fn();
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: vehicleFindUnique, update, findFirst: jest.fn().mockResolvedValue({ plateNumber: 'OTHER-2' }) },
      user: { findUnique: jest.fn().mockResolvedValue({ ...verifiedDriver, email: 'owner@tracko.ng', profile: { fullName: 'Owner One' } }) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $executeRawUnsafe: executeRawUnsafe,
      $queryRawUnsafe: queryRawUnsafe,
    });

    const result = await service.assignDriverToOwnedVehicle('vehicle-1', 'driver-1', 'owner-1');

    expect(result).toMatchObject({ status: 'PENDING', plateNumber: 'LAG-1', alreadyInvited: false });
    expect(update).not.toHaveBeenCalled();
    expect(executeRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('insert into "FleetInvite"'), expect.any(String), 'vehicle-1', 'owner-1', 'driver-1');
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'driver-1', title: 'Truck invite', actionUrl: '/driver/trucks',
      body: expect.stringContaining('Accepting moves you off OTHER-2'),
    }));
  });

  it('sends one invite per truck and driver: a repeat tap returns the open invite', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: null, documents: readyDocuments });
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'invite-open' }]);
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: vehicleFindUnique },
      user: { findUnique: jest.fn().mockResolvedValue(verifiedDriver) },
      $executeRawUnsafe: executeRawUnsafe,
      $queryRawUnsafe: queryRawUnsafe,
    });

    await expect(service.inviteDriverToOwnedVehicle('vehicle-1', 'driver-1', 'owner-1'))
      .resolves.toMatchObject({ id: 'invite-open', alreadyInvited: true });
    expect(executeRawUnsafe).not.toHaveBeenCalledWith(expect.stringContaining('insert into "FleetInvite"'), expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(notificationsCreate).not.toHaveBeenCalled();
  });

  it('refuses to invite a driver to a truck that is out of service', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: false, documents: readyDocuments });
    const { service } = buildService({ vehicle: { findUnique: vehicleFindUnique } });

    await expect(service.inviteDriverToOwnedVehicle('vehicle-1', 'driver-1', 'owner-1')).rejects.toThrow('out of service');
  });

  it('assigns the truck when the driver accepts, and tells the owner', async () => {
    const queryRawUnsafe = jest.fn(async (sql: string) => (
      sql.includes('select "id", "vehicleId", "ownerId" from "FleetInvite"') ? [{ id: 'invite-1', vehicleId: 'vehicle-1', ownerId: 'owner-1' }] : []
    ));
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const vehicleFindUnique = jest.fn(async (args: { select?: unknown }) => (
      args.select
        ? { plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true }
        : { id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, documents: readyDocuments }
    ));
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' });
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: vehicleFindUnique, findMany: jest.fn().mockResolvedValue([]), updateMany, update },
      user: { findUnique: jest.fn().mockResolvedValue({ ...verifiedDriver, email: 'd@tracko.ng', profile: { fullName: 'Ada Driver' } }) },
      $transaction: jest.fn(async () => [await updateMany(), await update()]),
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: executeRawUnsafe,
    });

    const result = await service.respondToFleetInvite('invite-1', 'driver-1', 'accept');

    expect(result).toMatchObject({ status: 'ACCEPTED', vehicle: { assignedDriverId: 'driver-1' } });
    expect(executeRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('update "FleetInvite" set "status" = $2'), 'invite-1', 'ACCEPTED');
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'owner-1', title: 'Truck invite accepted', body: 'Ada Driver accepted your invite and now drives LAG-1.',
      // The Trucks tab shows who drives each truck (truck documents do not).
      actionUrl: '/owner/trucks',
    }));
  });

  it('declining an invite leaves the truck alone and tells the owner', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'invite-1', vehicleId: 'vehicle-1', ownerId: 'owner-1' }]);
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const update = jest.fn();
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: jest.fn().mockResolvedValue({ plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true }), update },
      user: { findUnique: jest.fn().mockResolvedValue({ email: 'd@tracko.ng', profile: { fullName: 'Ada Driver' } }) },
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: executeRawUnsafe,
    });

    await expect(service.respondToFleetInvite('invite-1', 'driver-1', 'DECLINE')).resolves.toMatchObject({ status: 'DECLINED' });
    expect(update).not.toHaveBeenCalled();
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1', title: 'Truck invite declined' }));
  });

  it('a driver cannot answer an invite that is not theirs or no longer open', async () => {
    const { service } = buildService({
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    });

    await expect(service.respondToFleetInvite('invite-1', 'driver-2', 'ACCEPT')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.respondToFleetInvite('invite-1', 'driver-2', 'MAYBE')).rejects.toBeInstanceOf(BadRequestException);
  });

  // 3 Dec: a truck's current driver was replaced silently, even mid-load, when another accepted.
  it('refuses to invite a driver to a truck that already has one', async () => {
    const executeRawUnsafe = jest.fn();
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: 'driver-old', documents: readyDocuments }) },
      user: { findUnique: jest.fn().mockResolvedValue(verifiedDriver) },
      $executeRawUnsafe: executeRawUnsafe,
    });

    await expect(service.inviteDriverToOwnedVehicle('vehicle-1', 'driver-1', 'owner-1')).rejects.toThrow('LAG-1 already has a driver');
    expect(executeRawUnsafe).not.toHaveBeenCalled();
    expect(notificationsCreate).not.toHaveBeenCalled();
  });

  it('closes an invite instead of accepting it when the truck has gained another driver', async () => {
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const transaction = jest.fn();
    const { service } = buildService({
      vehicle: { findUnique: jest.fn().mockResolvedValue({ plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: 'driver-old' }) },
      user: { findUnique: jest.fn().mockResolvedValue({ email: 'd@tracko.ng', profile: { fullName: 'Ada Driver' } }) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: 'invite-1', vehicleId: 'vehicle-1', ownerId: 'owner-1' }]),
      $executeRawUnsafe: executeRawUnsafe,
      $transaction: transaction,
    });

    await expect(service.respondToFleetInvite('invite-1', 'driver-1', 'accept')).rejects.toThrow('LAG-1 has another driver now');
    expect(executeRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('update "FleetInvite" set "status" = $2'), 'invite-1', 'CANCELLED');
    expect(transaction).not.toHaveBeenCalled();
  });

  it("operations cannot replace a truck's driver while that driver is on a load with it", async () => {
    const transaction = jest.fn();
    // First lookup: the new driver's own live loads (none). Second: loads on this truck or its current driver.
    const findFirst = jest.fn(async (args: { where: { OR?: unknown } }) => (args.where.OR ? { status: 'ACCEPTED', shipment: { reference: 'TRK-LIVE-7' } } : null));
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: 'driver-old', documents: readyDocuments }) },
      user: { findUnique: jest.fn().mockResolvedValue(verifiedDriver) },
      driverAssignment: { findFirst },
      $transaction: transaction,
    });

    await expect(service.assignDriverToVehicle('vehicle-1', 'driver-1')).rejects.toThrow('LAG-1 and its current driver are on TRK-LIVE-7');
    expect(transaction).not.toHaveBeenCalled();
    expect(notificationsCreate).not.toHaveBeenCalled();
  });

  it("operations replace a truck's driver between loads: the replaced driver is told and open invites close", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' });
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'invite-9', driverId: 'driver-9' }]);
    const { service, notificationsCreate } = buildService({
      vehicle: {
        findUnique: jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: 'driver-old', documents: readyDocuments }),
        findMany: jest.fn().mockResolvedValue([]), updateMany, update,
      },
      user: { findUnique: jest.fn().mockResolvedValue(verifiedDriver) },
      $transaction: jest.fn(async () => [await updateMany(), await update()]),
      $queryRawUnsafe: queryRawUnsafe,
    });

    await expect(service.assignDriverToVehicle('vehicle-1', 'driver-1')).resolves.toMatchObject({ assignedDriverId: 'driver-1' });
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'driver-old', title: 'Truck unassigned', body: 'You no longer drive LAG-1: Trako operations gave it to another driver.',
    }));
    expect(queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('update "FleetInvite"'), 'vehicle-1', '');
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-9', title: 'Truck invite closed' }));
  });

  it('accepting an invite closes the truck\'s other invites but not the accepted one', async () => {
    const queryRawUnsafe = jest.fn(async (sql: string) => (
      sql.includes('select "id", "vehicleId", "ownerId" from "FleetInvite"') ? [{ id: 'invite-1', vehicleId: 'vehicle-1', ownerId: 'owner-1' }] : []
    ));
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const update = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' });
    const { service } = buildService({
      vehicle: {
        findUnique: jest.fn(async (args: { select?: unknown }) => (
          args.select ? { plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: null }
            : { id: 'vehicle-1', plateNumber: 'LAG-1', ownerId: 'owner-1', isActive: true, assignedDriverId: null, documents: readyDocuments }
        )),
        findMany: jest.fn().mockResolvedValue([]), updateMany, update,
      },
      user: { findUnique: jest.fn().mockResolvedValue({ ...verifiedDriver, email: 'd@tracko.ng', profile: { fullName: 'Ada Driver' } }) },
      $transaction: jest.fn(async () => [await updateMany(), await update()]),
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
    });

    await expect(service.respondToFleetInvite('invite-1', 'driver-1', 'accept')).resolves.toMatchObject({ status: 'ACCEPTED' });
    expect(queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('"id" <> $2'), 'vehicle-1', 'invite-1');
  });

  it('prevents an owner from assigning a truck outside their fleet', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ ownerId: 'different-owner' });
    const { service } = buildService({ vehicle: { findUnique: vehicleFindUnique } });

    await expect(service.assignDriverToOwnedVehicle('vehicle-1', 'driver-1', 'owner-1'))
      .rejects.toThrow('belong to your fleet');
  });

  it('unassigning a truck with no driver is a no-op', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: null });
    const { service, notificationsCreate } = buildService({ vehicle: { findUnique: vehicleFindUnique } });

    const result = await service.unassignDriverFromVehicle('vehicle-1');

    expect(result).toMatchObject({ id: 'vehicle-1', assignedDriverId: null });
    expect(notificationsCreate).not.toHaveBeenCalled();
  });

  it('unassigns a driver from a truck and notifies them', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' });
    const update = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-1', assignedDriverId: null });
    const { service, notificationsCreate } = buildService({ vehicle: { findUnique: vehicleFindUnique, update } });

    const result = await service.unassignDriverFromVehicle('vehicle-1');

    expect(result).toMatchObject({ id: 'vehicle-1', assignedDriverId: null });
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-1', tone: 'WARNING' }));
  });

  it('prevents an owner from unassigning a truck outside their fleet', async () => {
    const vehicleFindUnique = jest.fn().mockResolvedValue({ ownerId: 'different-owner' });
    const { service } = buildService({ vehicle: { findUnique: vehicleFindUnique } });

    await expect(service.unassignDriverFromOwnedVehicle('vehicle-1', 'owner-1'))
      .rejects.toThrow('belong to your fleet');
  });

  const liveTrip = { status: 'ACCEPTED', shipment: { reference: 'TRK-LIVE-1' } };

  it('an owner cannot take the driver off a truck that is carrying a customer\'s load', async () => {
    const update = jest.fn();
    const { service } = buildService({
      vehicle: { findUnique: jest.fn().mockResolvedValue({ ownerId: 'owner-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' }), update },
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(liveTrip) },
    });

    await expect(service.unassignDriverFromOwnedVehicle('vehicle-1', 'owner-1')).rejects.toThrow('on TRK-LIVE-1');
    expect(update).not.toHaveBeenCalled();
  });

  it('a driver can leave a truck between trips (the owner is told) but not during one', async () => {
    const update = jest.fn().mockResolvedValue({});
    const findFirst = jest.fn().mockResolvedValueOnce(liveTrip).mockResolvedValueOnce(null);
    const { service, notificationsCreate } = buildService({
      vehicle: { findUnique: jest.fn().mockResolvedValue({ id: 'vehicle-1', ownerId: 'owner-1', plateNumber: 'LAG-1', assignedDriverId: 'driver-1' }), update },
      user: { findUnique: jest.fn().mockResolvedValue({ email: 'd@tracko.ng', profile: { fullName: 'Ada Driver' } }) },
      driverAssignment: { findFirst },
    });

    await expect(service.leaveTruck('vehicle-1', 'driver-1')).rejects.toThrow('after delivery');
    expect(update).not.toHaveBeenCalled();
    await expect(service.leaveTruck('vehicle-1', 'driver-1')).resolves.toMatchObject({ assignedDriverId: null });
    expect(update).toHaveBeenCalledWith({ where: { id: 'vehicle-1' }, data: { assignedDriverId: null } });
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1', title: 'Driver left your truck' }));
    await expect(service.leaveTruck('vehicle-1', 'driver-2')).rejects.toBeInstanceOf(NotFoundException);
  });

  function truckService(overrides: { trip?: unknown; everUsed?: number; vehicle?: Record<string, unknown> } = {}) {
    const vehicleRow = { id: 'vehicle-1', ownerId: 'owner-1', plateNumber: 'ZZ-CHECK-4', type: 'Flatbed', capacityKg: 5000, capacityM3: 20, registrationState: null, isActive: true, assignedDriverId: null, ...overrides.vehicle };
    const update = jest.fn(async ({ data }: { data: Record<string, unknown> }) => ({ ...vehicleRow, ...data }));
    const del = jest.fn().mockResolvedValue(vehicleRow);
    const transaction = jest.fn().mockResolvedValue([]);
    const built = buildService({
      vehicle: { findFirst: jest.fn().mockResolvedValue(vehicleRow), update, delete: del },
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(overrides.trip ?? null), count: jest.fn().mockResolvedValue(overrides.everUsed ?? 0) },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      $transaction: transaction,
    });
    return { ...built, update, del, transaction };
  }

  it('deletes a truck that never carried a load, with its papers', async () => {
    const { service, update, transaction } = truckService();

    await expect(service.removeOwnedVehicle('vehicle-1', 'owner-1')).resolves.toMatchObject({ result: 'DELETED' });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('takes a truck with past loads out of service instead of deleting it, and tells its driver', async () => {
    const { service, update, transaction, notificationsCreate } = truckService({ everUsed: 3, vehicle: { assignedDriverId: 'driver-1' } });

    await expect(service.removeOwnedVehicle('vehicle-1', 'owner-1')).resolves.toMatchObject({ result: 'OUT_OF_SERVICE' });
    expect(update).toHaveBeenCalledWith({ where: { id: 'vehicle-1' }, data: { isActive: false, assignedDriverId: null } });
    expect(transaction).not.toHaveBeenCalled();
    expect(notificationsCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-1', title: 'Truck unassigned' }));
  });

  it('refuses to remove a truck while a load depends on it', async () => {
    const { service, update, transaction } = truckService({ trip: liveTrip });

    await expect(service.removeOwnedVehicle('vehicle-1', 'owner-1')).rejects.toThrow('on TRK-LIVE-1');
    expect(update).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('edits a truck, refusing a negative size and a size change during a trip', async () => {
    const idle = truckService();
    await expect(idle.service.updateOwnedVehicle('vehicle-1', 'owner-1', { capacity: '-5 tons' })).rejects.toThrow('valid weight capacity');
    await expect(idle.service.updateOwnedVehicle('vehicle-1', 'owner-1', { capacity: '12 tons', base: 'Kano' }))
      .resolves.toMatchObject({ capacityKg: 12000, base: 'Kano' });

    const busy = truckService({ trip: liveTrip });
    await expect(busy.service.updateOwnedVehicle('vehicle-1', 'owner-1', { capacity: '12 tons' })).rejects.toThrow('after delivery');
    // The base is not part of matching, so it can change mid-trip.
    await expect(busy.service.updateOwnedVehicle('vehicle-1', 'owner-1', { base: 'Kano' })).resolves.toMatchObject({ base: 'Kano' });
  });

  it('keeps the plate once the truck has loads on record', async () => {
    const { service, update } = truckService({ everUsed: 1 });

    await expect(service.updateOwnedVehicle('vehicle-1', 'owner-1', { reg: 'NEW-PLATE-1' })).rejects.toThrow('cannot be changed');
    expect(update).not.toHaveBeenCalled();
  });
});

describe('SettingsService.billingHistory is real per-account/per-card data, not fabricated invoices', () => {
  function buildService(queryRawUnsafe: jest.Mock) {
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    const service = new SettingsService(
      prisma,
      {} as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );
    return { service };
  }

  it('returns an honest empty list - not the old hardcoded fake invoices - when the user genuinely has no charges', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const { service } = buildService(queryRawUnsafe);

    const result = await service.billingHistory('customer-1');

    expect(result).toEqual([]);
  });

  it('returns an honest empty list, not fake invoices, when the query itself fails', async () => {
    const queryRawUnsafe = jest.fn().mockRejectedValue(new Error('connection reset'));
    const { service } = buildService(queryRawUnsafe);

    const result = await service.billingHistory('customer-1');

    expect(result).toEqual([]);
  });

  it('filters by paymentMethodId when viewing one card\'s billing history, instead of returning every card\'s charges', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'bill-1', ref: 'TRK-1', date: 'Jan 1, 2026', amount: 'N1,000' }]);
    const { service } = buildService(queryRawUnsafe);

    await service.billingHistory('customer-1', 'card-1');

    expect(queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('"paymentMethodId" = $2'),
      'customer-1',
      'card-1',
    );
  });

  it('does not filter by paymentMethodId when none is given', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const { service } = buildService(queryRawUnsafe);

    await service.billingHistory('customer-1');

    expect(queryRawUnsafe).toHaveBeenCalledWith(
      expect.not.stringContaining('paymentMethodId'),
      'customer-1',
    );
  });
});

describe('SettingsService.updatePreferredLanguage', () => {
  function buildService(userUpdate: jest.Mock) {
    const prisma = { user: { update: userUpdate } } as unknown as PrismaService;
    const service = new SettingsService(prisma, {} as NotificationsService, { get: jest.fn() } as unknown as ConfigService, noopAuthService);
    return { service };
  }

  it('rejects an unsupported language code', async () => {
    const { service } = buildService(jest.fn());

    await expect(service.updatePreferredLanguage('user-1', 'fr')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a missing language', async () => {
    const { service } = buildService(jest.fn());

    await expect(service.updatePreferredLanguage('user-1', undefined)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws a real error instead of a silent no-op when the write fails', async () => {
    const { service } = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.updatePreferredLanguage('user-1', 'yo')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('saves a supported language on success', async () => {
    const userUpdate = jest.fn().mockResolvedValue(undefined);
    const { service } = buildService(userUpdate);

    const result = await service.updatePreferredLanguage('user-1', 'yo');

    expect(userUpdate).toHaveBeenCalledWith({ where: { id: 'user-1' }, data: { preferredLanguage: 'yo' } });
    expect(result).toEqual({ preferredLanguage: 'yo' });
  });
});

// profile()/updateProfile() used to fall back to a fake identity - hardcoded name
// "Trako Preview User", email customer@tracko.ng, phone +234 800 000 0000, and a fake
// "VERIFIED" status belonging to nobody - on any DB read failure or a genuinely-missing
// user row. A real authenticated user could see someone else's fake identity on their
// own Personal Details screen.
describe('SettingsService.profile never fakes a user\'s own identity', () => {
  function buildService(userFindUnique: jest.Mock) {
    const prisma = { user: { findUnique: userFindUnique } } as unknown as PrismaService;
    const service = new SettingsService(prisma, {} as NotificationsService, { get: jest.fn() } as unknown as ConfigService, noopAuthService);
    return { service };
  }

  it('throws a real error instead of a fake identity when the read fails', async () => {
    const { service } = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.profile('user-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('throws NotFoundException instead of a fake identity when the user row is missing', async () => {
    const { service } = buildService(jest.fn().mockResolvedValue(null));

    await expect(service.profile('user-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns the real profile on success', async () => {
    const { service } = buildService(jest.fn().mockResolvedValue({
      id: 'user-1', email: 'real@user.com', phone: '+2348000000001', role: 'CUSTOMER', verificationStatus: 'PENDING',
      profile: { fullName: 'Real Name', address: null, city: null, state: null, avatarUrl: null },
    }));

    const result = await service.profile('user-1');

    expect(result).toMatchObject({ fullName: 'Real Name', email: 'real@user.com', verificationStatus: 'PENDING' });
  });
});

// This was a genuinely serious bug, not just fake preview data: the DriverDocument
// primary key used to be the bare type slug ("license"/"insurance") with no per-user
// scoping, so two different drivers uploading the same document type collided on the
// same row via `on conflict ("id")` - the second upload silently overwrote the first
// driver's file/review state while the row stayed attributed to the FIRST driver.
describe('SettingsService driver document uploads are correctly scoped per driver', () => {
  it('computes a per-user database id, never the bare type slug, for the upload', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue(undefined);
    const prisma = { $queryRawUnsafe: queryRawUnsafe, auditLog: { create: jest.fn().mockResolvedValue(undefined) } } as unknown as PrismaService;
    const service = new SettingsService(
      prisma,
      { create: jest.fn().mockResolvedValue({ id: 'n1' }) } as unknown as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );

    await service.uploadDriverDocument('driver-A', 'license', { fileUrl: 'data:image/jpeg;base64,a' });
    await service.uploadDriverDocument('driver-B', 'license', { fileUrl: 'data:image/jpeg;base64,b' });

    const idsUsed = queryRawUnsafe.mock.calls.map((call) => call[1]);
    expect(idsUsed).toEqual(['driver-A_license', 'driver-B_license']);
    expect(idsUsed[0]).not.toBe(idsUsed[1]);
  });

  it('driverDocuments() returns an honest "missing" row per required type, not fake verified data, before any upload', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    const service = new SettingsService(prisma, {} as NotificationsService, { get: jest.fn() } as unknown as ConfigService, noopAuthService);

    const result = await service.driverDocuments('driver-A');

    expect(result).toEqual([
      { id: 'license', title: 'Driver license', meta: 'Upload required', state: 'missing' },
      { id: 'insurance', title: 'Insurance certificate', meta: 'Upload required', state: 'missing' },
    ]);
  });

  it('driverDocuments() maps a real row back to its bare type slug, scoped to the correct driver only', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([
      { id: 'driver-A_license', title: 'License', meta: 'Uploaded - pending review', state: 'pending_review', fileUrl: 'data:image/jpeg;base64,a' },
    ]);
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    const service = new SettingsService(prisma, {} as NotificationsService, { get: jest.fn() } as unknown as ConfigService, noopAuthService);

    const result = await service.driverDocuments('driver-A');

    expect(result[0]).toMatchObject({ id: 'license', state: 'pending_review', fileUrl: 'data:image/jpeg;base64,a' });
    expect(result[1]).toMatchObject({ id: 'insurance', state: 'missing' });
  });
});

describe('SettingsService saved addresses never fake success', () => {
  function buildService(queryRawUnsafe: jest.Mock) {
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    const service = new SettingsService(prisma, {} as NotificationsService, { get: jest.fn() } as unknown as ConfigService, noopAuthService);
    return { service };
  }

  it('savedAddresses() throws instead of 2 fake hardcoded addresses on a read failure', async () => {
    const { service } = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.savedAddresses('customer-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('saveAddress() throws instead of echoing back the submitted input as "saved" when the insert fails', async () => {
    const { service } = buildService(jest.fn().mockRejectedValue(new Error('connection reset')));

    await expect(service.saveAddress({ label: 'Home', line: 'Lekki', city: 'Lagos' }, undefined, 'customer-1'))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('saveAddress() refuses an address with no street line or an over-long field before touching the database', async () => {
    const query = jest.fn();
    const { service } = buildService(query);

    await expect(service.saveAddress({ label: 'Home', city: 'Lagos' }, undefined, 'customer-1'))
      .rejects.toThrow('Address is required.');
    await expect(service.saveAddress({ label: 'x'.repeat(61), line: 'Lekki', city: 'Lagos' }, undefined, 'customer-1'))
      .rejects.toThrow('Label must be 60 characters or fewer.');
    expect(query).not.toHaveBeenCalled();
  });

  it('saveAddress() returns the real saved row on success', async () => {
    const { service } = buildService(jest.fn().mockResolvedValue([
      { id: 'addr-1', label: 'Home', line: 'Lekki', city: 'Lagos', address: null, icon: null, isDefaultPickup: false },
    ]));

    const result = await service.saveAddress({ label: 'Home', line: 'Lekki', city: 'Lagos' }, undefined, 'customer-1');

    expect(result).toMatchObject({ id: 'addr-1', label: 'Home' });
  });
});

// adminPayoutRequests()/reviewPayoutRequest() used to fall back to a single fabricated
// "Trako Driver, N120,000, Preview Bank **** 0012" pending withdrawal on any read
// failure, and reviewPayoutRequest() had a matching special case that let an admin
// "approve"/"mark paid" that fake id without ever touching the real Payout table - an
// admin could believe they'd paid a driver N120,000 when nothing happened on either side.
describe('SettingsService payout review never fakes a withdrawal request', () => {
  function buildPayoutService(prismaOverrides: Record<string, unknown>, configOverrides: Record<string, string | undefined> = {}) {
    const prisma = {
      notification: { create: jest.fn() },
      $executeRawUnsafe: jest.fn().mockResolvedValue(undefined),
      ...prismaOverrides,
    } as unknown as PrismaService;
    return new SettingsService(
      prisma,
      { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
      { get: jest.fn((key: string) => configOverrides[key]) } as unknown as ConfigService,
      noopAuthService,
    );
  }

  it('adminPayoutRequests() throws instead of a fake pending withdrawal when the read fails', async () => {
    const service = buildPayoutService({
      payout: { findMany: jest.fn().mockRejectedValue(new Error('connection reset')) },
    });

    await expect(service.adminPayoutRequests()).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('adminPayoutRequests() returns the real (possibly empty) list on success', async () => {
    const service = buildPayoutService({
      payout: { findMany: jest.fn().mockResolvedValue([]) },
    });

    await expect(service.adminPayoutRequests()).resolves.toEqual([]);
  });

  it('reviewPayoutRequest() throws NotFoundException for a fake "payout-preview-" id instead of faking a decision', async () => {
    const service = buildPayoutService({
      payout: { findUnique: jest.fn().mockResolvedValue(null) },
    });

    await expect(service.reviewPayoutRequest('payout-preview-1', 'admin-1', { decision: 'PAID' }))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  describe('PAID decisions send a real Paystack transfer', () => {
    const originalFetch = global.fetch;
    afterEach(() => { global.fetch = originalFetch; });

    it('sends a real transfer, and only then persists PAID, when a payout account is on file', async () => {
      const update = jest.fn().mockResolvedValue({
        id: 'payout-1', driverId: 'driver-1', amountKobo: 5_000_00, status: 'PAID',
      });
      const queryRawUnsafe = jest.fn().mockResolvedValue([{ recipientCode: 'RCP_abc123', verified: true }]);
      const executeRawUnsafe = jest.fn().mockResolvedValue(undefined);
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ status: true, message: 'Transfer has been queued', data: { status: 'success', transfer_code: 'TRF_xyz789' } }),
      });
      (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;

      const service = buildPayoutService(
        {
          payout: {
            findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 5_000_00, status: 'APPROVED' }),
            update,
          },
          auditLog: { create: jest.fn().mockResolvedValue(undefined) },
          $queryRawUnsafe: queryRawUnsafe,
          $executeRawUnsafe: executeRawUnsafe,
        },
        { PAYSTACK_SECRET_KEY: 'sk_test_123' },
      );

      const result = await service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' });

      expect(fetchMock).toHaveBeenCalledWith('https://api.paystack.co/transfer', expect.objectContaining({
        body: expect.stringContaining('"recipient":"RCP_abc123"'),
      }));
      expect(executeRawUnsafe).toHaveBeenCalledWith(
        expect.stringContaining('set "transferCode" = $1'),
        'TRF_xyz789', expect.any(String), 'success', 'payout-1',
      );
      expect(result.id).toBe('payout-1');
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'payout-1' } }));
    });

    it('refuses to mark PAID when the recipient has no verified payout account', async () => {
      const update = jest.fn();
      const service = buildPayoutService(
        {
          payout: {
            findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 5_000_00, status: 'APPROVED' }),
            update,
          },
          $queryRawUnsafe: jest.fn().mockResolvedValue([{ recipientCode: null, verified: false }]),
        },
        { PAYSTACK_SECRET_KEY: 'sk_test_123' },
      );

      await expect(service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' }))
        .rejects.toThrow("hasn't set up a verified payout bank account");
      expect(update).not.toHaveBeenCalled();
    });

    // setPayoutAccount() still tokenizes a recipient_code even when the resolved account
    // name doesn't match the recipient's own profile (the fraud-prevention "verified"
    // flag) - a recipientCode existing is not the same as it being safe to pay.
    it('refuses to mark PAID when the bank account resolved to a name that did not match the recipient', async () => {
      const update = jest.fn();
      const service = buildPayoutService(
        {
          payout: {
            findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 5_000_00, status: 'APPROVED' }),
            update,
          },
          $queryRawUnsafe: jest.fn().mockResolvedValue([{ recipientCode: 'RCP_abc123', verified: false }]),
        },
        { PAYSTACK_SECRET_KEY: 'sk_test_123' },
      );

      await expect(service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' }))
        .rejects.toThrow("hasn't set up a verified payout bank account");
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses to mark PAID when Paystack requires an OTP - never silently drops to a fake success', async () => {
      const update = jest.fn();
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ status: true, message: 'Transfer requires OTP to continue', data: { status: 'otp' } }),
      });
      (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;

      const service = buildPayoutService(
        {
          payout: {
            findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 5_000_00, status: 'APPROVED' }),
            update,
          },
          $queryRawUnsafe: jest.fn().mockResolvedValue([{ recipientCode: 'RCP_abc123', verified: true }]),
        },
        { PAYSTACK_SECRET_KEY: 'sk_test_123' },
      );

      await expect(service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' }))
        .rejects.toThrow('requires an OTP');
      expect(update).not.toHaveBeenCalled();
    });

    it('refuses to mark PAID when Paystack itself is not configured', async () => {
      const update = jest.fn();
      const service = buildPayoutService({
        payout: {
          findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 5_000_00, status: 'APPROVED' }),
          update,
        },
      });

      await expect(service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' }))
        .rejects.toThrow('Paystack is not configured');
      expect(update).not.toHaveBeenCalled();
    });
  });

  it('requires approval before a pending payout can be marked paid', async () => {
    const update = jest.fn();
    const service = buildPayoutService({
      payout: {
        findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 500_000, status: 'PENDING' }),
        update,
      },
    });

    await expect(service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' }))
      .rejects.toThrow('Approve this payout before marking it paid');
    expect(update).not.toHaveBeenCalled();
  });

  it('treats a repeated payout decision as idempotent', async () => {
    const update = jest.fn();
    const auditCreate = jest.fn();
    const service = buildPayoutService({
      payout: {
        findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 500_000, status: 'PAID' }),
        update,
      },
      auditLog: { create: auditCreate },
    });

    const result = await service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'PAID' });

    expect(result).toMatchObject({ status: 'PAID', message: 'Payout request is already marked as paid.' });
    expect(update).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
  });

  it('does not reopen a rejected payout', async () => {
    const update = jest.fn();
    const service = buildPayoutService({
      payout: {
        findUnique: jest.fn().mockResolvedValue({ id: 'payout-1', driverId: 'driver-1', amountKobo: 500_000, status: 'REJECTED' }),
        update,
      },
    });

    await expect(service.reviewPayoutRequest('payout-1', 'admin-1', { decision: 'APPROVED' }))
      .rejects.toThrow('A rejected payout cannot be changed to approved');
    expect(update).not.toHaveBeenCalled();
  });
});

// accountOverview() is the very first screen every user sees after logging in - it used
// to catch ANY read failure and return hardcoded fake stats per role ("12 trips, 5.0
// rating", "3 trucks", "8 open, 1 alert, 24 resolved" for admin) instead of an error.
// notificationPreferences()/updateNotificationPreference()/paymentMethod()/
// supportTickets()/resolveSupportTicket()/auditLogs()/auditLog() had the same pattern
// across reads (silent defaults or fabricated records) and writes (echoing back the
// requested value, or a fake "resolved"/"saved" confirmation, as if it had persisted).
describe('SettingsService admin/dashboard/preference reads and writes never fake data', () => {
  function buildService(prismaOverrides: Record<string, unknown>) {
    const prisma = { ...prismaOverrides } as unknown as PrismaService;
    return new SettingsService(
      prisma,
      { unreadCount: jest.fn().mockResolvedValue({ unreadCount: 0 }), create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
      { get: jest.fn() } as unknown as ConfigService,
      noopAuthService,
    );
  }

  it('accountOverview() throws instead of fake dashboard stats when the read fails', async () => {
    const service = buildService({
      shipment: { count: jest.fn().mockRejectedValue(new Error('connection reset')) },
      $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')),
    });

    await expect(service.accountOverview('CUSTOMER', 'cust-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('notificationPreferences() throws instead of silent defaults when the read fails', async () => {
    const service = buildService({ $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')) });

    await expect(service.notificationPreferences('user-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('updateNotificationPreference() throws instead of echoing back the requested value when the write fails', async () => {
    const service = buildService({ $executeRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')) });

    await expect(service.updateNotificationPreference('user-1', 'CUSTOMER', { key: 'sms', value: false }))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('paymentMethod() throws NotFoundException instead of silently returning a different card under the wrong id', async () => {
    const service = buildService({
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ id: 'pm-real', brand: 'Visa', maskedNumber: '**** 1111' }]),
    });

    await expect(service.paymentMethod('pm-does-not-exist', 'user-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('supportTickets() throws instead of a fake pending ticket when the read fails', async () => {
    const service = buildService({ $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')) });

    await expect(service.supportTickets()).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('resolveSupportTicket() throws instead of a fake "resolved" confirmation when the update fails', async () => {
    const service = buildService({ $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')) });

    await expect(service.resolveSupportTicket('ticket-1', 'admin-1', {})).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('auditLogs() throws instead of fabricated audit history when the read fails', async () => {
    const service = buildService({ auditLog: { findMany: jest.fn().mockRejectedValue(new Error('connection reset')) } });

    await expect(service.auditLogs()).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('auditLog(id) throws NotFoundException for a real missing id instead of a fabricated entry under a different id', async () => {
    const service = buildService({ auditLog: { findUnique: jest.fn().mockResolvedValue(null) } });

    await expect(service.auditLog('audit-does-not-exist')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('auditLog(id) throws a real error instead of fabricated audit data on an actual read failure', async () => {
    const service = buildService({ auditLog: { findUnique: jest.fn().mockRejectedValue(new Error('connection reset')) } });

    await expect(service.auditLog('audit-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

// Driver and vehicle document files used to accept any URL a client sent, so a document
// under review could point at an outside site (security audit 13 October, open risk).
describe('SettingsService document files must be Trako uploads', () => {
  const storage: Record<string, string> = { SUPABASE_URL: 'https://proj.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'service-role', SUPABASE_STORAGE_BUCKET: 'tracko-media' };

  function buildService(env: Record<string, string> = storage) {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'license' }]);
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: jest.fn().mockResolvedValue(1),
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      vehicle: { findFirst: jest.fn().mockResolvedValue({ id: 'vehicle-1', ownerId: 'owner-1' }) },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue({ id: 'notif-1' }) } as unknown as NotificationsService;
    const config = { get: jest.fn((key: string) => env[key]) } as unknown as ConfigService;
    return { service: new SettingsService(prisma, notifications, config, noopAuthService), queryRawUnsafe };
  }

  it.each([
    'https://example.com/license.jpg',
    'https://proj.supabase.co/storage/v1/object/public/other-bucket/license.jpg',
    'https://proj.supabase.co/storage/v1/object/public/tracko-media/../secret.jpg',
    'data:image/jpeg;base64,AAAA',
  ])('refuses a driver document file that is not a Trako upload: %s', async (fileUrl) => {
    const { service, queryRawUnsafe } = buildService();

    await expect(service.uploadDriverDocument('driver-1', 'license', { fileUrl })).rejects.toBeInstanceOf(BadRequestException);
    expect(queryRawUnsafe).not.toHaveBeenCalledWith(expect.stringContaining('insert into "DriverDocument"'), expect.anything());
  });

  it('accepts a file stored by Trako', async () => {
    const { service } = buildService();

    await expect(service.uploadDriverDocument('driver-1', 'license', {
      fileUrl: 'https://proj.supabase.co/storage/v1/object/public/tracko-media/documents/driver-1/license.jpg',
    })).resolves.toBeDefined();
  });

  it('refuses an outside link for a vehicle document', async () => {
    const { service } = buildService();

    await expect(service.uploadVehicleDocument('vehicle-1', 'owner-1', 'insurance', { fileUrl: 'https://example.com/insurance.jpg' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });
});
