import { InternalServerErrorException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ShipmentsService } from './shipments.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { MapsProviderService } from '../integrations/maps-provider.service';

// A vehicle only counts as assignment-ready once all 3 required document types are
// verified and unexpired (see ShipmentsService.isVehicleAssignmentReady) - these mocks
// give reassignment-eligible test vehicles that ready state so they aren't filtered out.
const verifiedDocuments = [
  { type: 'REGISTRATION', state: 'VERIFIED', expires: null },
  { type: 'INSURANCE', state: 'VERIFIED', expires: null },
  { type: 'ROADWORTHINESS', state: 'VERIFIED', expires: null },
];

// releaseEscrow() used to swallow ANY failure of the actual money-moving UPDATE into a
// fabricated "released" response - the caller (a human admin, or the automated
// dispute-window auto-release job added alongside these tests) would believe escrow had
// been released when the database was never actually touched.
describe('ShipmentsService.releaseEscrow never fakes success on failure', () => {
  const escrowRow = {
    // Delivered with proof and confirmed by the customer, so release is allowed.
    id: 'escrow-1', shipmentId: 'shp-1', amount: 10_000_000, currency: 'NGN', status: 'FUNDED',
    arrivalConfirmed: true, proofOfDeliveryUploaded: true, customerDeliveryConfirmed: true,
    disputeWindowClear: false, platformApproved: false,
  };

  function buildService(queryRawUnsafe: jest.Mock) {
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      shipment: { update: jest.fn().mockResolvedValue(undefined) },
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const mapsProvider = {} as unknown as MapsProviderService;
    return new ShipmentsService(prisma, notifications, mapsProvider);
  }

  it('throws a real error instead of a fake "released" record when the update fails', async () => {
    const queryRawUnsafe = jest.fn()
      .mockResolvedValueOnce([escrowRow]) // findEscrowOrThrow
      .mockRejectedValueOnce(new Error('connection reset')); // the release UPDATE itself
    const service = buildService(queryRawUnsafe);

    await expect(service.releaseEscrow('shp-1', 'ADMIN')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('still returns a real released record on genuine success', async () => {
    const releasedRow = { ...escrowRow, status: 'RELEASED', arrivalConfirmed: true, proofOfDeliveryUploaded: true, customerDeliveryConfirmed: true, disputeWindowClear: true, platformApproved: true };
    const queryRawUnsafe = jest.fn()
      .mockResolvedValueOnce([escrowRow])
      .mockResolvedValueOnce([releasedRow])
      .mockResolvedValueOnce([]); // notifySettlementOfEscrowRelease's own lookup
    const service = buildService(queryRawUnsafe);

    const result = await service.releaseEscrow('shp-1', 'ADMIN');

    expect(result.status).toBe('RELEASED');
  });
});

// The "Escrow release window" platform setting used to be pure copy - nothing ever
// checked elapsed time and auto-released anything, so a driver could go unpaid
// indefinitely on an otherwise-fine delivery if the customer never confirmed and never
// disputed. autoReleaseEligibleEscrows() is the real implementation, called on a schedule.
describe('ShipmentsService.autoReleaseEligibleEscrows', () => {
  function buildService(candidates: { shipmentId: string; deliveredAt: Date }[], releaseImpl?: () => Promise<unknown>) {
    const queryRawUnsafe = jest.fn()
      .mockResolvedValueOnce(candidates) // the candidate query inside autoReleaseEligibleEscrows
      .mockResolvedValue([]); // any further calls made by releaseEscrow internals
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ key: 'escrow', value: '3' }) },
      shipment: { update: jest.fn().mockResolvedValue(undefined) },
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const mapsProvider = {} as unknown as MapsProviderService;
    const service = new ShipmentsService(prisma, notifications, mapsProvider);
    if (releaseImpl) service.releaseEscrow = jest.fn(releaseImpl) as never;
    return { service, queryRawUnsafe };
  }

  it('releases every eligible candidate and reports a clean summary when there is nothing to do', async () => {
    const { service } = buildService([]);

    const result = await service.autoReleaseEligibleEscrows();

    expect(result).toMatchObject({ windowDays: 3, candidateCount: 0, releasedCount: 0, results: [] });
  });

  it('calls the real releaseEscrow (as ADMIN, with an auto-release note) for each eligible candidate', async () => {
    const releaseEscrow = jest.fn().mockResolvedValue({ status: 'RELEASED' });
    const { service } = buildService([{ shipmentId: 'shp-1', deliveredAt: new Date('2026-08-01') }]);
    service.releaseEscrow = releaseEscrow as never;

    const result = await service.autoReleaseEligibleEscrows();

    expect(releaseEscrow).toHaveBeenCalledWith('shp-1', 'ADMIN', expect.stringContaining('auto-released'));
    expect(result).toMatchObject({ candidateCount: 1, releasedCount: 1 });
    expect(result.results[0]).toMatchObject({ shipmentId: 'shp-1', released: true });
  });

  it('one candidate failing to release does not stop the rest of the batch from being attempted', async () => {
    const releaseEscrow = jest.fn()
      .mockRejectedValueOnce(new Error('escrow already disputed'))
      .mockResolvedValueOnce({ status: 'RELEASED' });
    const { service } = buildService([
      { shipmentId: 'shp-1', deliveredAt: new Date('2026-08-01') },
      { shipmentId: 'shp-2', deliveredAt: new Date('2026-08-02') },
    ]);
    service.releaseEscrow = releaseEscrow as never;

    const result = await service.autoReleaseEligibleEscrows();

    expect(releaseEscrow).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ candidateCount: 2, releasedCount: 1 });
    expect(result.results).toEqual([
      { shipmentId: 'shp-1', released: false, error: 'escrow already disputed' },
      { shipmentId: 'shp-2', released: true },
    ]);
  });
});

// "Maintenance mode" used to be pure copy on the admin platform settings screen despite
// its own description explicitly promising it would block new shipment creation.
describe('ShipmentsService.create is actually gated by the maintenanceMode platform setting', () => {
  function buildService(maintenanceValue: string | null) {
    const findUnique = jest.fn().mockResolvedValue(maintenanceValue === null ? null : { key: 'maintenanceMode', value: maintenanceValue });
    const shipmentCreate = jest.fn();
    const queryRawUnsafe = jest.fn();
    const prisma = {
      platformSetting: { findUnique },
      $queryRawUnsafe: queryRawUnsafe,
      shipment: { create: shipmentCreate },
    } as unknown as PrismaService;
    const notifications = {} as unknown as NotificationsService;
    const mapsProvider = { assertCountedLoad: jest.fn(), routeEstimate: jest.fn() } as unknown as MapsProviderService;
    const service = new ShipmentsService(prisma, notifications, mapsProvider);
    return { service, findUnique, shipmentCreate, queryRawUnsafe };
  }

  it('refuses to create a shipment while in maintenance mode, before even checking the customer account', async () => {
    const { service, shipmentCreate, queryRawUnsafe } = buildService('true');

    await expect(service.create('cust-1', {} as never)).rejects.toThrow('maintenance mode');

    expect(shipmentCreate).not.toHaveBeenCalled();
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });

  it('is not gated when the setting is off, unset, or unreadable (fails open on a read error)', async () => {
    for (const maintenanceValue of ['false', null]) {
      const { service } = buildService(maintenanceValue);
      await expect(service.create('cust-1', {} as never)).rejects.not.toThrow('maintenance mode');
    }

    const throwingFindUnique = jest.fn().mockRejectedValue(new Error('connection reset'));
    const prisma = {
      platformSetting: { findUnique: throwingFindUnique },
      $queryRawUnsafe: jest.fn(),
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.create('cust-1', {} as never)).rejects.not.toThrow('maintenance mode');
  });
});

describe('ShipmentsService driver assignment offer expiry', () => {
  function buildService() {
    const staleOffer = {
      id: 'assignment-1',
      shipmentId: 'shipment-1',
      driverId: 'driver-1',
      status: 'OFFERED',
      offeredAt: new Date(Date.now() - 20 * 60_000),
      shipment: { id: 'shipment-1', customerId: 'customer-1' },
    };
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ key: 'driverOfferValidityMinutes', value: '15' }) },
      driverAssignment: {
        findMany: jest.fn()
          .mockResolvedValueOnce([staleOffer])
          .mockResolvedValueOnce([{ driverId: 'driver-1' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      shipment: {
        update: jest.fn().mockResolvedValue(undefined),
        findUnique: jest.fn().mockResolvedValue({ cargoWeightKg: 8000 }),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'driver-2',
            driverVehicles: [{ id: 'vehicle-2', capacityKg: 10000, isActive: true, documents: verifiedDocuments }],
            driverAssignments: [],
          },
        ]),
      },
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const service = new ShipmentsService(prisma, notifications, {} as MapsProviderService);
    service.offerAssignment = jest.fn().mockResolvedValue({ id: 'assignment-2', status: 'OFFERED' }) as never;
    return { service, prisma, notifications };
  }

  it('expires stale offers and returns the shipment to dispatch', async () => {
    const { service, prisma, notifications } = buildService();

    const result = await service.expireStaleAssignmentOffers('shipment-1');

    expect(result).toEqual({ expiredCount: 1, validityMinutes: 15 });
    expect(prisma.driverAssignment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'assignment-1', status: 'OFFERED' },
      data: expect.objectContaining({ status: 'EXPIRED' }),
    }));
    expect(prisma.shipment.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'shipment-1' },
      data: expect.objectContaining({ status: 'QUOTED' }),
    }));
    expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'customer-1' }));
    expect(service.offerAssignment).toHaveBeenCalledWith(
      'shipment-1',
      { driverId: 'driver-2', vehicleId: 'vehicle-2' },
      'DISPATCHER',
    );
    expect(prisma.driverAssignment.findMany).toHaveBeenNthCalledWith(2, {
      where: { shipmentId: 'shipment-1', status: { in: ['REJECTED', 'EXPIRED'] } },
      select: { driverId: true },
    });
  });

  it('automatically reassigns to the nearest recently located eligible driver', async () => {
    const now = new Date();
    const staleOffer = {
      id: 'assignment-1', shipmentId: 'shipment-1', driverId: 'driver-old', status: 'OFFERED',
      offeredAt: new Date(Date.now() - 20 * 60_000), shipment: { id: 'shipment-1', customerId: 'customer-1' },
    };
    const driver = (id: string) => ({
      id,
      driverVehicles: [{ id: `vehicle-${id}`, capacityKg: 10000, isActive: true, documents: verifiedDocuments }],
      driverAssignments: [],
    });
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: '15' }) },
      driverAssignment: {
        findMany: jest.fn().mockResolvedValueOnce([staleOffer]).mockResolvedValueOnce([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      shipment: {
        update: jest.fn().mockResolvedValue(undefined),
        findUnique: jest.fn().mockResolvedValue({
          cargoWeightKg: 8000,
          pickupLatitude: 6.5244,
          pickupLongitude: 3.3792,
        }),
      },
      user: { findMany: jest.fn().mockResolvedValue([driver('driver-far'), driver('driver-near')]) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([
        { userId: 'driver-far', availableForAssignments: true, lastKnownLatitude: 9.0765, lastKnownLongitude: 7.3986, locationUpdatedAt: now },
        { userId: 'driver-near', availableForAssignments: true, lastKnownLatitude: 6.53, lastKnownLongitude: 3.38, locationUpdatedAt: now },
      ]),
    } as unknown as PrismaService;
    const service = new ShipmentsService(
      prisma,
      { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
      {} as MapsProviderService,
    );
    service.offerAssignment = jest.fn().mockResolvedValue({ id: 'assignment-2' }) as never;

    await service.expireStaleAssignmentOffers('shipment-1');

    expect(service.offerAssignment).toHaveBeenCalledWith(
      'shipment-1',
      { driverId: 'driver-near', vehicleId: 'vehicle-driver-near' },
      'DISPATCHER',
    );
  });

  describe('return loads', () => {
    // New load picks up in Abuja. Lagos is about 530 km away.
    const ABUJA = { latitude: 9.0765, longitude: 7.3986 };
    const LAGOS = { latitude: 6.5244, longitude: 3.3792 };

    function buildDispatch(drivers: Array<{ id: string; tripEndsAt?: { latitude: number; longitude: number }; gps: { latitude: number; longitude: number } }>) {
      const now = new Date();
      const prisma = {
        platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: '15' }) },
        driverAssignment: { findMany: jest.fn().mockResolvedValue([]) },
        shipment: {
          findUnique: jest.fn().mockResolvedValue({
            cargoWeightKg: 8000, pickupLatitude: ABUJA.latitude, pickupLongitude: ABUJA.longitude,
          }),
        },
        user: {
          findMany: jest.fn().mockResolvedValue(drivers.map((driver) => ({
            id: driver.id,
            driverVehicles: [{ id: `vehicle-${driver.id}`, capacityKg: 10000, isActive: true, documents: verifiedDocuments }],
            driverAssignments: driver.tripEndsAt
              ? [{
                  status: 'ACCEPTED',
                  shipment: { status: 'IN_TRANSIT', destinationLatitude: driver.tripEndsAt.latitude, destinationLongitude: driver.tripEndsAt.longitude },
                }]
              : [],
          }))),
        },
        $queryRawUnsafe: jest.fn().mockResolvedValue(drivers.map((driver) => ({
          userId: driver.id, availableForAssignments: true,
          lastKnownLatitude: driver.gps.latitude, lastKnownLongitude: driver.gps.longitude, locationUpdatedAt: now,
        }))),
      } as unknown as PrismaService;
      const service = new ShipmentsService(
        prisma,
        { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
        {} as MapsProviderService,
      );
      service.offerAssignment = jest.fn().mockResolvedValue({ id: 'assignment-new' }) as never;
      return service;
    }

    it('offers a busy driver the load that starts where their trip ends, not the one near them now', async () => {
      const service = buildDispatch([
        // Near the Abuja pickup right now, but heading to Lagos.
        { id: 'driver-leaving', gps: { latitude: 9.05, longitude: 7.42 }, tripEndsAt: LAGOS },
        // In Lagos right now, but delivering 3 km from the Abuja pickup.
        { id: 'driver-returning', gps: LAGOS, tripEndsAt: { latitude: 9.1, longitude: 7.41 } },
      ]);

      await service.autoDispatch('shipment-1');

      expect(service.offerAssignment).toHaveBeenCalledWith(
        'shipment-1',
        { driverId: 'driver-returning', vehicleId: 'vehicle-driver-returning' },
        'DISPATCHER',
      );
    });

    it('still offers a free driver first, ahead of a return load', async () => {
      const service = buildDispatch([
        { id: 'driver-returning', gps: LAGOS, tripEndsAt: { latitude: 9.1, longitude: 7.41 } },
        { id: 'driver-free', gps: LAGOS },
      ]);

      await service.autoDispatch('shipment-1');

      expect(service.offerAssignment).toHaveBeenCalledWith(
        'shipment-1',
        { driverId: 'driver-free', vehicleId: 'vehicle-driver-free' },
        'DISPATCHER',
      );
    });

    it('falls back to the driver\'s live position when the current trip has no map position', async () => {
      const service = buildDispatch([
        // Trip ends in Lagos: far from the Abuja pickup.
        { id: 'driver-to-lagos', gps: LAGOS, tripEndsAt: LAGOS },
        // Trip end unknown (no coordinates), so their live position near Abuja counts.
        { id: 'driver-unknown-end', gps: { latitude: 9.05, longitude: 7.42 }, tripEndsAt: { latitude: Number.NaN, longitude: Number.NaN } },
      ]);

      await service.autoDispatch('shipment-1');

      expect(service.offerAssignment).toHaveBeenCalledWith(
        'shipment-1',
        { driverId: 'driver-unknown-end', vehicleId: 'vehicle-driver-unknown-end' },
        'DISPATCHER',
      );
    });
  });

  it('keeps a queued offer open while the driver is completing another trip', async () => {
    const { service, prisma } = buildService();
    (prisma.driverAssignment.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'active-assignment' });

    const result = await service.expireStaleAssignmentOffers('shipment-1');

    expect(result).toEqual({ expiredCount: 0, validityMinutes: 15 });
    expect(prisma.driverAssignment.updateMany).not.toHaveBeenCalled();
    expect(service.offerAssignment).not.toHaveBeenCalled();
  });
});

describe('ShipmentsService.listAssignments access control', () => {
  it('does not expose assignment history to an unrelated authenticated user', async () => {
    const prisma = {
      shipment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'shipment-1',
          customerId: 'customer-owner',
          assignments: [{ driverId: 'driver-1', vehicle: { ownerId: 'truck-owner-1' } }],
        }),
      },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.listAssignments('shipment-1', 'unrelated-user', 'CUSTOMER')).rejects.toThrow(
      'do not have access',
    );
  });
});

describe('ShipmentsService.offerAssignment conflict protection', () => {
  function buildService(activeShipmentAssignment: unknown, activeDriverAssignment: unknown, availableForAssignments = true) {
    const driverAssignment = {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn()
        .mockResolvedValueOnce(activeShipmentAssignment)
        .mockResolvedValueOnce(activeDriverAssignment),
      create: jest.fn(),
    };
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: '15' }) },
      shipment: {
        findUnique: jest.fn().mockResolvedValue({ id: 'shipment-1', adminApproved: true, cargoWeightKg: 8000 }),
      },
      user: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'driver-1', role: 'DRIVER', isActive: true, verificationStatus: 'VERIFIED',
          profile: { fullName: 'Driver One' },
          driverVehicles: [{ id: 'vehicle-1', capacityKg: 10000, isActive: true }],
        }),
      },
      driverAssignment,
      $queryRawUnsafe: jest.fn().mockImplementation((sql: string) =>
        Promise.resolve(sql.includes('"SafetySettings"') ? [{ availableForAssignments }] : [{ status: 'FUNDED' }]),
      ),
    } as unknown as PrismaService;
    return {
      service: new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService),
      driverAssignment,
    };
  }

  it('refuses to create a second live offer for the same shipment', async () => {
    const { service, driverAssignment } = buildService(
      { id: 'assignment-existing', driverId: 'driver-2', status: 'OFFERED' },
      null,
    );

    await expect(service.offerAssignment('shipment-1', { driverId: 'driver-1' }, 'DISPATCHER')).rejects.toThrow(
      'already has a driver offer',
    );
    expect(driverAssignment.create).not.toHaveBeenCalled();
  });

  it('refuses to create a second pending offer for the same driver', async () => {
    const { service, driverAssignment } = buildService(
      null,
      { id: 'assignment-pending', shipmentId: 'shipment-2', status: 'OFFERED' },
    );

    await expect(service.offerAssignment('shipment-1', { driverId: 'driver-1' }, 'DISPATCHER')).rejects.toThrow(
      'another shipment offer awaiting response',
    );
    expect(driverAssignment.create).not.toHaveBeenCalled();
  });

  it('refuses to offer a shipment to a driver who is offline', async () => {
    const { service, driverAssignment } = buildService(null, null, false);

    await expect(service.offerAssignment('shipment-1', { driverId: 'driver-1' }, 'DISPATCHER')).rejects.toThrow(
      'driver is offline',
    );
    expect(driverAssignment.create).not.toHaveBeenCalled();
  });

  it('reports a clear conflict when another matching run offered the shipment at the same moment', async () => {
    const { service, driverAssignment } = buildService(null, null);
    (service as unknown as { prisma: { user: { findUnique: jest.Mock } } }).prisma.user.findUnique.mockResolvedValue({
      id: 'driver-1', role: 'DRIVER', isActive: true, verificationStatus: 'VERIFIED', profile: { fullName: 'Driver One' },
      driverVehicles: [{ id: 'vehicle-1', capacityKg: 10000, isActive: true, documents: verifiedDocuments }],
    });
    driverAssignment.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
      'Unique constraint failed on the fields: (`shipmentId`)',
      { code: 'P2002', clientVersion: 'test' },
    ));

    await expect(service.offerAssignment('shipment-1', { driverId: 'driver-1' }, 'DISPATCHER')).rejects.toThrow(
      'This shipment already has a driver offer awaiting response.',
    );
  });
});

describe('ShipmentsService.cancelAssignment', () => {
  it('withdraws a pending offer, records the action, and starts reassignment', async () => {
    const assignment = {
      id: 'assignment-1', shipmentId: 'shipment-1', driverId: 'driver-1', vehicleId: 'vehicle-1',
      status: 'OFFERED', offeredAt: new Date(), acceptedAt: null, rejectedAt: null,
      driver: { id: 'driver-1', email: 'driver@tracko.ng', phone: '+2341', profile: { fullName: 'Driver One' } },
      vehicle: { id: 'vehicle-1', plateNumber: 'TRK-1', type: 'Flatbed', capacityKg: 10000 },
      shipment: { id: 'shipment-1', customerId: 'customer-1', timeline: [] },
    };
    const updated = { ...assignment, status: 'CANCELLED', rejectedAt: new Date() };
    const auditCreate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      driverAssignment: {
        findUnique: jest.fn().mockResolvedValueOnce(assignment).mockResolvedValueOnce(updated),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      shipment: { findUnique: jest.fn().mockResolvedValue({ cargoWeightKg: 8000 }), update: jest.fn().mockResolvedValue(undefined) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: '15' }) },
      auditLog: { create: auditCreate },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const service = new ShipmentsService(prisma, notifications, {} as MapsProviderService);

    const result = await service.cancelAssignment('assignment-1', 'dispatcher-1', 'DISPATCHER');

    expect(result).toMatchObject({ id: 'assignment-1', status: 'CANCELLED', nextAssignment: null });
    expect(prisma.driverAssignment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'assignment-1', status: 'OFFERED' },
      data: expect.objectContaining({ status: 'CANCELLED' }),
    }));
    expect(auditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ actorId: 'dispatcher-1', action: 'DRIVER_ASSIGNMENT_CANCELLED' }),
    }));
  });

  it('does not overwrite a driver response that won the race first', async () => {
    const assignment = {
      id: 'assignment-1', shipmentId: 'shipment-1', driverId: 'driver-1', status: 'OFFERED',
      offeredAt: new Date(), shipment: { id: 'shipment-1', customerId: 'customer-1' },
    };
    const shipmentUpdate = jest.fn();
    const prisma = {
      driverAssignment: {
        findUnique: jest.fn().mockResolvedValue(assignment),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      shipment: { update: shipmentUpdate },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.cancelAssignment('assignment-1', 'dispatcher-1', 'DISPATCHER')).rejects.toThrow(
      'already handled by another action',
    );
    expect(shipmentUpdate).not.toHaveBeenCalled();
  });
});

describe('ShipmentsService queued assignment acceptance', () => {
  it('keeps the queued load visible but blocks acceptance until the active trip is complete', async () => {
    const prisma = {
      driverAssignment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'queued-1',
          driverId: 'driver-1',
          shipmentId: 'shipment-next',
          status: 'OFFERED',
          offeredAt: new Date(),
          shipment: { customerId: 'customer-2' },
        }),
        findFirst: jest.fn().mockResolvedValue({ shipment: { reference: 'TRK-ACTIVE-1' } }),
      },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.respondToAssignment('queued-1', 'driver-1', 'ACCEPT')).rejects.toThrow(
      'Complete TRK-ACTIVE-1 before accepting this queued load.',
    );
  });
});

// getEscrow() used to fall back to a fabricated "amount 240000, status HELD" record
// whenever no Escrow row existed yet (i.e. every fresh shipment, before the customer had
// paid anything) or the query failed. The escrow payment screen reads status HELD as
// already-funded and disables the "Pay & hold in escrow" button - so a customer who had
// never paid a naira would see "Escrow funded" and be unable to start payment.
describe('ShipmentsService.getEscrow never fakes an already-funded escrow', () => {
  function buildService(queryRawUnsafe: jest.Mock) {
    const prisma = { $queryRawUnsafe: queryRawUnsafe } as unknown as PrismaService;
    return new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
  }

  it('throws NotFoundException instead of a fake HELD/240000 record when no escrow exists yet', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const service = buildService(queryRawUnsafe);

    await expect(service.getEscrow('shp-fresh')).rejects.toThrow('Escrow record not found');
  });

  it('throws instead of a fake record when the query fails', async () => {
    const queryRawUnsafe = jest.fn().mockRejectedValue(new Error('connection reset'));
    const service = buildService(queryRawUnsafe);

    await expect(service.getEscrow('shp-1')).rejects.toThrow();
  });

  it('returns the real record when one exists', async () => {
    const escrowRow = {
      id: 'escrow-1', shipmentId: 'shp-1', amount: 500000, currency: 'NGN', status: 'PENDING',
      arrivalConfirmed: false, proofOfDeliveryUploaded: false, customerDeliveryConfirmed: false,
      disputeWindowClear: false, platformApproved: false,
    };
    const queryRawUnsafe = jest.fn().mockResolvedValue([escrowRow]);
    const service = buildService(queryRawUnsafe);

    const result = await service.getEscrow('shp-1');

    expect(result.status).toBe('PENDING');
    expect(result.amount).toBe(500000);
  });
});

// confirmEscrowCheck() used to fall back to a fabricated "RELEASE_READY, every check
// true" record whenever the UPDATE failed or matched no row - so the release checklist
// could show every box ticked, and the shipment marked ready for payout, even though
// nothing was actually confirmed in the database.
describe('ShipmentsService.confirmEscrowCheck never fakes a confirmation that did not happen', () => {
  function buildService(queryRawUnsafe: jest.Mock) {
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      shipment: { findUnique: jest.fn().mockResolvedValue({ customerId: 'cust-1', assignments: [{ driverId: 'driver-1', status: 'ACCEPTED' }] }) },
    } as unknown as PrismaService;
    return new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
  }

  it('throws a real error instead of a fake RELEASE_READY record when the update fails', async () => {
    const queryRawUnsafe = jest.fn().mockRejectedValue(new Error('connection reset'));
    const service = buildService(queryRawUnsafe);

    await expect(service.confirmEscrowCheck('shp-1', 'arrivalConfirmed', 'DRIVER', 'driver-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('throws NotFoundException instead of fabricating success when there is no Escrow row for this shipment', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([]);
    const service = buildService(queryRawUnsafe);

    await expect(service.confirmEscrowCheck('shp-1', 'arrivalConfirmed', 'DRIVER', 'driver-1')).rejects.toThrow('Escrow record not found');
  });

  it('returns the real updated record on genuine success', async () => {
    const escrowRow = {
      id: 'escrow-1', shipmentId: 'shp-1', amount: 500000, currency: 'NGN', status: 'FUNDED',
      arrivalConfirmed: true, proofOfDeliveryUploaded: false, customerDeliveryConfirmed: false,
      disputeWindowClear: false, platformApproved: false,
    };
    const queryRawUnsafe = jest.fn().mockResolvedValue([escrowRow]);
    const service = buildService(queryRawUnsafe);

    const result = await service.confirmEscrowCheck('shp-1', 'arrivalConfirmed', 'DRIVER', 'driver-1');

    expect(result.releaseChecks.arrivalConfirmed).toBe(true);
  });

  it('still enforces the role gate before ever touching the database', async () => {
    const queryRawUnsafe = jest.fn();
    const service = buildService(queryRawUnsafe);

    await expect(service.confirmEscrowCheck('shp-1', 'platformApproved', 'CUSTOMER', 'cust-1')).rejects.toThrow(
      'cannot complete that escrow release check',
    );
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });
});

// addTimelineEvent() is the actual mechanism a shipment progresses through its whole trip
// lifecycle (pickup, in transit, arrived, delivered). It used to fall back to a
// fabricated timeline entry claiming the shipment had advanced on ANY failure of either
// the timeline insert or the shipment status update - the UI could show "delivered" while
// the real shipment row silently stayed at its old status.
describe('ShipmentsService.addTimelineEvent never fakes a status change on failure', () => {
  const shipmentRow = { id: 'shp-1', customerId: 'customer-1', status: 'ARRIVED_DESTINATION',
    assignments: [{ driverId: 'driver-1', status: 'ACCEPTED' }] };

  function buildService(queryRawUnsafe: jest.Mock, executeRawUnsafe: jest.Mock) {
    const prisma = {
      shipment: { findUnique: jest.fn().mockResolvedValue(shipmentRow) },
      $queryRawUnsafe: queryRawUnsafe,
      $executeRawUnsafe: executeRawUnsafe,
    } as unknown as PrismaService;
    return new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
  }

  it('throws a real error instead of a fake timeline entry when the insert fails', async () => {
    const service = buildService(jest.fn().mockRejectedValue(new Error('connection reset')), jest.fn());

    await expect(service.addTimelineEvent('shp-1', 'driver-1', 'DRIVER', { status: 'DELIVERED' }))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('throws a real error instead of a fake timeline entry when the shipment status update fails', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'tl-1', status: 'DELIVERED', note: null, createdAt: new Date() }]);
    const executeRawUnsafe = jest.fn().mockRejectedValue(new Error('connection reset'));
    const service = buildService(queryRawUnsafe, executeRawUnsafe);

    await expect(service.addTimelineEvent('shp-1', 'driver-1', 'DRIVER', { status: 'DELIVERED' }))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('returns the real timeline entry on genuine success', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'tl-1', status: 'DELIVERED', note: 'Delivered to recipient', createdAt: new Date() }]);
    const executeRawUnsafe = jest.fn().mockResolvedValue(undefined);
    const service = buildService(queryRawUnsafe, executeRawUnsafe);

    const result = await service.addTimelineEvent('shp-1', 'driver-1', 'DRIVER', { status: 'DELIVERED', note: 'Delivered to recipient' });

    expect(result.status).toBe('DELIVERED');
  });

  it('still enforces access control before touching the database', async () => {
    const queryRawUnsafe = jest.fn();
    const service = buildService(queryRawUnsafe, jest.fn());

    await expect(service.addTimelineEvent('shp-1', 'someone-else', 'CUSTOMER', { status: 'DELIVERED' }))
      .rejects.toThrow('do not have access');
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });
});

// create()/list()/get()/updateStatus() used to catch ANY failure and return a fully
// fabricated shipment (a fake TRK-<timestamp> id, a fake escrow id, a fake timeline) -
// never written to the database, indistinguishable in shape from a real one. This is the
// single most consequential flow in the app: a customer could believe they'd booked a
// real shipment when nothing was saved, and a driver marking a delivery DELIVERED during
// a DB hiccup would see confirmation while the real row never moved.
describe('ShipmentsService core shipment CRUD never fakes success on failure', () => {
  function buildService(prismaOverrides: Record<string, unknown>) {
    const prisma = { ...prismaOverrides } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const mapsProvider = {
      assertCountedLoad: jest.fn(), routeEstimate: jest.fn().mockResolvedValue({
        quotedPriceKobo: 24_000_000, distanceKm: 750, durationMinutes: 600,
        pricingVersion: 'v1', quoteValidMinutes: 30, pricingBreakdown: {},
      }),
    } as unknown as MapsProviderService;
    return new ShipmentsService(prisma, notifications, mapsProvider);
  }

  it('create() throws instead of a fake shipment when the insert fails', async () => {
    const service = buildService({
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ verificationStatus: 'VERIFIED', role: 'CUSTOMER', isActive: true }]),
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      shipment: { create: jest.fn().mockRejectedValue(new Error('connection reset')) },
    });

    await expect(service.create('cust-1', { origin: 'Lagos', destination: 'Abuja' }))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('list() throws instead of a fake shipment list when the read fails', async () => {
    const service = buildService({
      shipment: { findMany: jest.fn().mockRejectedValue(new Error('connection reset')) },
    });

    await expect(service.list('cust-1', 'CUSTOMER')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('get() throws instead of a fake shipment when the read fails', async () => {
    const service = buildService({
      shipment: { findUnique: jest.fn().mockRejectedValue(new Error('connection reset')) },
    });

    await expect(service.get('shp-1', 'cust-1', 'CUSTOMER')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('updateStatus() throws instead of a fake "updated" shipment when the write fails', async () => {
    const service = buildService({
      shipment: {
        findUnique: jest.fn().mockResolvedValue({ id: 'shp-1', customerId: 'cust-1', status: 'ARRIVED_DESTINATION', assignments: [] }),
        update: jest.fn().mockRejectedValue(new Error('connection reset')),
      },
    });

    // ADMIN is operations staff, allowed to drive any valid transition regardless of
    // owner/assigned-driver relationship - isolates the test to the write-failure path.
    await expect(service.updateStatus('shp-1', 'admin-1', 'ADMIN', { status: 'DELIVERED' } as never))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

// availableDrivers()/listAssignments()/offerAssignment() used to fall back to a single
// fabricated "Trako Preview Driver" / "OFFERED" assignment (fake truck, fake plate
// number) on any read failure - dispatch could try to assign a shipment to a driver who
// doesn't exist, or see "Assignment offered!" when nothing was queried or written.
describe('ShipmentsService driver/assignment lookups never fake data on failure', () => {
  it('availableDrivers() throws instead of a fake preview driver when the read fails', async () => {
    const prisma = { $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')) } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.availableDrivers()).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('listAssignments() throws instead of a fake OFFERED assignment when the read fails', async () => {
    const prisma = {
      driverAssignment: {
        findMany: jest.fn().mockRejectedValue(new Error('connection reset')),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.listAssignments('shp-1')).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('offerAssignment() requires a driverId instead of silently defaulting to a fake preview driver', async () => {
    const service = new ShipmentsService({} as PrismaService, {} as NotificationsService, {} as MapsProviderService);
    service.expireStaleAssignmentOffers = jest.fn().mockResolvedValue(undefined) as never;

    await expect(service.offerAssignment('shp-1', {}, 'DISPATCHER')).rejects.toThrow('A driver must be selected');
  });

  it('offerAssignment() throws instead of a fake "OFFERED" assignment when eligibility reads fail', async () => {
    const prisma = {
      shipment: { findUnique: jest.fn().mockRejectedValue(new Error('connection reset')) },
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
      user: { findUnique: jest.fn().mockRejectedValue(new Error('connection reset')) },
      $queryRawUnsafe: jest.fn().mockRejectedValue(new Error('connection reset')),
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    service.expireStaleAssignmentOffers = jest.fn().mockResolvedValue(undefined) as never;

    await expect(service.offerAssignment('shp-1', { driverId: 'driver-1' }, 'DISPATCHER'))
      .rejects.toBeInstanceOf(InternalServerErrorException);
  });
});

describe('ShipmentsService funded shipment approval', () => {
  it('keeps payment approval separate from dispatcher assignment', async () => {
    const service = new ShipmentsService({} as PrismaService, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.approveShipment('shipment-1', 'dispatcher-1', 'DISPATCHER')).rejects.toThrow(
      'Only an admin can approve a funded shipment for dispatch.',
    );
  });

  it('rejects approval until a provider-verified escrow is funded', async () => {
    const prisma = {
      shipment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'shipment-1', customerId: 'customer-1', reference: 'TRK-1', status: 'PENDING_PAYMENT',
          pickupLabel: 'Lagos', destinationLabel: 'Abuja', cargoDescription: 'Food',
          adminApproved: false, escrow: { id: 'escrow-1', amount: 500000, currency: 'NGN', status: 'PENDING' }, timeline: [],
        }),
        update: jest.fn(),
      },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.approveShipment('shipment-1', 'admin-1', 'ADMIN')).rejects.toThrow(
      'Paystack payment must be verified and escrow funded before approval.',
    );
    expect(prisma.shipment.update).not.toHaveBeenCalled();
  });

  it('repairs a funded shipment left in PENDING_PAYMENT while approving it', async () => {
    const update = jest.fn().mockResolvedValue({
      id: 'shipment-1', customerId: 'customer-1', reference: 'TRK-1', status: 'ESCROW_FUNDED',
      adminApproved: true, timeline: [],
    });
    const prisma = {
      shipment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'shipment-1', customerId: 'customer-1', reference: 'TRK-1', status: 'PENDING_PAYMENT',
          pickupLabel: 'Lagos', destinationLabel: 'Abuja', cargoDescription: 'Food',
          adminApproved: false, escrow: { id: 'escrow-1', amount: 500000, currency: 'NGN', status: 'FUNDED' }, timeline: [],
        }),
        update,
      },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue({ id: 'notification-1' }) } as unknown as NotificationsService;
    const service = new ShipmentsService(prisma, notifications, {} as MapsProviderService);

    await service.approveShipment('shipment-1', 'admin-1', 'ADMIN');

    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'shipment-1' },
      data: expect.objectContaining({ status: 'ESCROW_FUNDED', adminApproved: true }),
    }));
  });
});

describe('ShipmentsService automatic best-match assignment', () => {
  it('allows platform operations to offer the shipment to the best eligible driver', async () => {
    const service = new ShipmentsService({} as PrismaService, {} as NotificationsService, {} as MapsProviderService);
    service.expireStaleAssignmentOffers = jest.fn().mockResolvedValue({ expiredCount: 0, validityMinutes: 15 }) as never;
    const assignment = { id: 'assignment-1', driverId: 'driver-best', status: 'OFFERED' };
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue(assignment as never);

    await expect(service.offerBestEligibleDriver('shipment-1', 'DISPATCHER')).resolves.toEqual(assignment);
    expect(service.expireStaleAssignmentOffers).toHaveBeenCalledWith('shipment-1');
  });

  it('returns a clear blocker when no eligible driver and verified truck are available', async () => {
    const prisma = {
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    service.expireStaleAssignmentOffers = jest.fn().mockResolvedValue({ expiredCount: 0, validityMinutes: 15 }) as never;
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue(null as never);

    await expect(service.offerBestEligibleDriver('shipment-1', 'ADMIN')).rejects.toThrow(
      'No eligible driver and verified truck are currently available.',
    );
  });

  it('returns an offer that was persisted when a later automatic-matching step failed', async () => {
    const offeredAt = new Date('2026-09-23T14:41:52.341Z');
    const persisted = {
      id: 'assignment-1', shipmentId: 'shipment-1', driverId: 'driver-1', vehicleId: 'vehicle-1',
      status: 'OFFERED', offeredAt,
      driver: { id: 'driver-1', email: 'driver@tracko.ng', phone: '+2341', profile: { fullName: 'Trako Driver' } },
      vehicle: { id: 'vehicle-1', plateNumber: 'TRK-DRV-01', type: 'Box truck', capacityKg: 30000, capacityM3: 45 },
      shipment: { id: 'shipment-1', customerId: 'customer-1', reference: 'TRK-1', timeline: [] },
    };
    const prisma = {
      driverAssignment: { findFirst: jest.fn().mockResolvedValue(persisted) },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    service.expireStaleAssignmentOffers = jest.fn().mockResolvedValue({ expiredCount: 0, validityMinutes: 15 }) as never;
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue(null as never);

    await expect(service.offerBestEligibleDriver('shipment-1', 'DISPATCHER')).resolves.toMatchObject({
      id: 'assignment-1',
      status: 'OFFERED',
      driver: { email: 'driver@tracko.ng' },
      vehicle: { plateNumber: 'TRK-DRV-01' },
    });
  });

  it('does not let customers start automatic matching', async () => {
    const service = new ShipmentsService({} as PrismaService, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.offerBestEligibleDriver('shipment-1', 'CUSTOMER')).rejects.toThrow(
      'Only dispatchers and admins can start automatic driver matching.',
    );
  });
});

describe('ShipmentsService driver counteroffers', () => {
  function buildService(overrides: {
    assignment?: Record<string, unknown> | null;
    updatedAssignment?: Record<string, unknown>;
  } = {}) {
    const baseAssignment = {
      id: 'assignment-1',
      driverId: 'driver-1',
      shipmentId: 'shipment-1',
      status: 'OFFERED',
      offeredAt: new Date(),
      proposedPriceKobo: null,
      shipment: { id: 'shipment-1', status: 'ESCROW_FUNDED', customerId: 'customer-1', escrow: { amount: 5_000_000 } },
    };
    const assignment = overrides.assignment === undefined ? baseAssignment : overrides.assignment;
    const updatedAssignment = overrides.updatedAssignment ?? { ...baseAssignment, driver: undefined, vehicle: undefined };

    const prisma = {
      driverAssignment: {
        findUnique: jest.fn().mockResolvedValue(assignment),
        update: jest.fn().mockResolvedValue(updatedAssignment),
      },
      shipment: { update: jest.fn().mockResolvedValue(undefined) },
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const notifications = { create: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService;
    const service = new ShipmentsService(prisma, notifications, {} as MapsProviderService);
    return { service, prisma, notifications };
  }

  describe('proposeCounterOffer', () => {
    it('rejects a non-positive amount before touching the database', async () => {
      const { service, prisma } = buildService();
      await expect(service.proposeCounterOffer('assignment-1', 'driver-1', 0, 'too low')).rejects.toThrow(
        'Enter a valid proposed amount.',
      );
      expect((prisma.driverAssignment.findUnique as jest.Mock)).not.toHaveBeenCalled();
    });

    it('refuses a driver proposing on an assignment that belongs to someone else', async () => {
      const { service } = buildService({ assignment: { id: 'a1', driverId: 'someone-else', status: 'OFFERED', shipment: {} } });
      await expect(service.proposeCounterOffer('assignment-1', 'driver-1', 400_000, undefined)).rejects.toThrow(
        'This assignment belongs to another driver.',
      );
    });

    it('refuses a counteroffer once the offer is no longer open', async () => {
      const { service } = buildService({ assignment: { id: 'a1', driverId: 'driver-1', status: 'ACCEPTED', shipment: {} } });
      await expect(service.proposeCounterOffer('assignment-1', 'driver-1', 400_000, undefined)).rejects.toThrow(
        'This load offer is no longer open.',
      );
    });

    it('records the proposal and notifies the customer', async () => {
      const { service, prisma, notifications } = buildService();

      await service.proposeCounterOffer('assignment-1', 'driver-1', 480_000, 'Backhaul discount');

      expect(prisma.driverAssignment.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'assignment-1' },
        data: { proposedPriceKobo: 480_000, proposedNote: 'Backhaul discount', proposedAt: expect.any(Date) },
      }));
      expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'customer-1', title: 'Driver proposed a different price' }));
    });
  });

  describe('respondToCounterOffer', () => {
    const pendingAssignment = {
      id: 'assignment-1',
      driverId: 'driver-1',
      shipmentId: 'shipment-1',
      offeredAt: new Date(),
      proposedPriceKobo: 480_000,
      shipment: { id: 'shipment-1', status: 'ESCROW_FUNDED', escrow: { amount: 5_000_000 } },
    };

    it('blocks anyone but dispatch or an admin', async () => {
      const { service } = buildService();
      await expect(service.respondToCounterOffer('assignment-1', 'CUSTOMER', 'ACCEPT')).rejects.toThrow(
        'Only dispatch or an admin can respond to a driver counteroffer.',
      );
    });

    it('refuses to respond when there is no pending counteroffer', async () => {
      const { service } = buildService({ assignment: { ...pendingAssignment, proposedPriceKobo: null } });
      await expect(service.respondToCounterOffer('assignment-1', 'ADMIN', 'ACCEPT')).rejects.toThrow(
        'This assignment has no pending counteroffer.',
      );
    });

    it('never accepts a counteroffer above the amount already funded in escrow', async () => {
      const { service, prisma } = buildService({
        assignment: { ...pendingAssignment, proposedPriceKobo: 6_000_000, shipment: { ...pendingAssignment.shipment, escrow: { amount: 5_000_000 } } },
      });
      await expect(service.respondToCounterOffer('assignment-1', 'ADMIN', 'ACCEPT')).rejects.toThrow(
        /cannot be accepted without additional customer payment/,
      );
      expect(prisma.shipment.update).not.toHaveBeenCalled();
    });

    it('accepting a counteroffer at or below the funded amount updates the quote and clears the proposal', async () => {
      const { service, prisma, notifications } = buildService({ assignment: pendingAssignment });

      await service.respondToCounterOffer('assignment-1', 'ADMIN', 'ACCEPT');

      expect(prisma.shipment.update).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: 'shipment-1' },
        data: expect.objectContaining({ quotedPriceKobo: 480_000 }),
      }));
      expect(prisma.driverAssignment.update).toHaveBeenCalledWith(expect.objectContaining({
        data: { proposedPriceKobo: null, proposedNote: null, proposedAt: null },
      }));
      expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-1', title: 'Your proposed price was accepted' }));
    });

    it('rejecting a counteroffer leaves the quote untouched but clears the proposal', async () => {
      const { service, prisma, notifications } = buildService({ assignment: pendingAssignment });

      await service.respondToCounterOffer('assignment-1', 'DISPATCHER', 'REJECT');

      expect(prisma.shipment.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ quotedPriceKobo: expect.anything() }) }));
      expect(prisma.driverAssignment.update).toHaveBeenCalledWith(expect.objectContaining({
        data: { proposedPriceKobo: null, proposedNote: null, proposedAt: null },
      }));
      expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'driver-1', title: 'Your proposed price was declined' }));
    });
  });
});

// The driver's trip steps used to change the shipment silently: the customer heard
// nothing between "driver accepted" and "proof of delivery submitted", including the
// moment their cargo was picked up or the delivery was waiting for their confirmation.
describe('ShipmentsService.updateStatus tells the customer about trip progress', () => {
  function buildService(currentStatus: string) {
    const notificationCreate = jest.fn().mockResolvedValue({ id: 'notification-1' });
    const prisma = {
      shipment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'shp-1',
          reference: 'TRK-42',
          customerId: 'cust-1',
          status: currentStatus,
          assignments: [{ driverId: 'driver-1', status: 'ACCEPTED' }],
        }),
        update: jest.fn().mockImplementation(({ data }: { data: { status: string } }) => Promise.resolve({
          id: 'shp-1', reference: 'TRK-42', customerId: 'cust-1', status: data.status, timeline: [],
        })),
      },
      // Cancelling releases any offers queued behind this trip.
      driverAssignment: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    } as unknown as PrismaService;
    const notifications = { create: notificationCreate } as unknown as NotificationsService;
    const service = new ShipmentsService(prisma, notifications, {} as MapsProviderService);
    return { service, notificationCreate };
  }

  it('alerts the customer when the driver picks up the cargo, linking to their shipment page', async () => {
    const { service, notificationCreate } = buildService('ARRIVED_PICKUP');

    await service.updateStatus('shp-1', 'driver-1', 'DRIVER', { status: 'PICKED_UP' } as never);

    expect(notificationCreate).toHaveBeenCalledTimes(1);
    expect(notificationCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'cust-1',
      title: 'Cargo picked up',
      body: 'Your cargo for TRK-42 has been loaded.',
      actionUrl: '/customer/shipment/shp-1',
      preferenceKey: 'shipmentStatusUpdates',
    }));
  });

  it('asks the customer to confirm receipt once the shipment is marked delivered', async () => {
    const { service, notificationCreate } = buildService('ARRIVED_DESTINATION');

    await service.updateStatus('shp-1', 'driver-1', 'DRIVER', { status: 'DELIVERED' } as never);

    expect(notificationCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'cust-1', title: 'Delivery awaiting your confirmation',
    }));
  });

  it('does not alert again when a retried update repeats the current status', async () => {
    const { service, notificationCreate } = buildService('PICKED_UP');

    await service.updateStatus('shp-1', 'driver-1', 'DRIVER', { status: 'PICKED_UP' } as never);

    expect(notificationCreate).not.toHaveBeenCalled();
  });

  it('does not alert the customer about a change they made themselves', async () => {
    const { service, notificationCreate } = buildService('QUOTED');

    await service.updateStatus('shp-1', 'cust-1', 'CUSTOMER', { status: 'CANCELLED' } as never);

    expect(notificationCreate).not.toHaveBeenCalled();
  });

  it('alerts the customer when operations cancel their shipment', async () => {
    const { service, notificationCreate } = buildService('ESCROW_FUNDED');

    await service.updateStatus('shp-1', 'dispatcher-1', 'DISPATCHER', { status: 'CANCELLED' } as never);

    expect(notificationCreate).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'cust-1', title: 'Shipment cancelled', tone: 'WARNING',
    }));
  });

  it('a failed alert never fails the status update itself', async () => {
    const { service, notificationCreate } = buildService('ARRIVED_PICKUP');
    notificationCreate.mockRejectedValue(new Error('push service down'));

    await expect(service.updateStatus('shp-1', 'driver-1', 'DRIVER', { status: 'PICKED_UP' } as never))
      .resolves.toEqual(expect.objectContaining({ status: 'PICKED_UP' }));
  });
});

// Escrow checks and disputes used to verify only the caller's role: any customer could
// confirm delivery of (or freeze) another customer's shipment and any driver could tick
// release checks on trips that were not theirs, moving someone else's money.
describe('ShipmentsService escrow actions are limited to the shipment\'s own parties', () => {
  const escrowRow = {
    id: 'escrow-1', shipmentId: 'shp-1', amount: 500000, currency: 'NGN', status: 'FUNDED',
    arrivalConfirmed: false, proofOfDeliveryUploaded: false, customerDeliveryConfirmed: false,
    disputeWindowClear: false, platformApproved: false,
  };

  function buildService(escrowStatus = 'FUNDED') {
    const queryRawUnsafe = jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('update "Escrow"') && sql.includes("'DISPUTED'")) {
        return Promise.resolve(['RELEASED', 'REFUNDED'].includes(escrowStatus) ? [] : [{ ...escrowRow, status: 'DISPUTED' }]);
      }
      if (sql.includes('update "Escrow"')) return Promise.resolve([{ ...escrowRow, customerDeliveryConfirmed: true, wasConfirmed: true }]);
      if (sql.includes('from "Escrow"')) return Promise.resolve([{ ...escrowRow, status: escrowStatus }]);
      return Promise.resolve([]);
    });
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      shipment: {
        findUnique: jest.fn().mockResolvedValue({ customerId: 'cust-1', assignments: [{ driverId: 'driver-1', status: 'ACCEPTED' }, { driverId: 'driver-old', status: 'REJECTED' }] }),
        update: jest.fn().mockResolvedValue({}),
      },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, { create: jest.fn().mockResolvedValue(null) } as unknown as NotificationsService, {} as MapsProviderService);
    return { service, queryRawUnsafe };
  }

  const escrowWrites = (mock: jest.Mock) => mock.mock.calls.filter(([sql]) => String(sql).includes('update "Escrow"'));

  it('another customer cannot confirm delivery of this shipment', async () => {
    const { service, queryRawUnsafe } = buildService();

    await expect(service.confirmEscrowCheck('shp-1', 'customerDeliveryConfirmed', 'CUSTOMER', 'cust-other'))
      .rejects.toThrow('You do not have access to this shipment.');
    expect(escrowWrites(queryRawUnsafe)).toHaveLength(0);
  });

  it('a driver who is not the accepted driver cannot tick release checks', async () => {
    const { service, queryRawUnsafe } = buildService();

    await expect(service.confirmEscrowCheck('shp-1', 'arrivalConfirmed', 'DRIVER', 'driver-old'))
      .rejects.toThrow('You do not have access to this shipment.');
    expect(escrowWrites(queryRawUnsafe)).toHaveLength(0);
  });

  it('the shipment\'s own customer and operations staff can', async () => {
    const { service } = buildService();

    await expect(service.confirmEscrowCheck('shp-1', 'customerDeliveryConfirmed', 'CUSTOMER', 'cust-1')).resolves.toBeDefined();
    await expect(service.confirmEscrowCheck('shp-1', 'platformApproved', 'ADMIN', 'any-admin')).resolves.toBeDefined();
  });

  it('another customer cannot dispute (freeze) this shipment\'s escrow', async () => {
    const { service, queryRawUnsafe } = buildService();

    await expect(service.disputeEscrow('shp-1', 'CUSTOMER', 'cust-other')).rejects.toThrow('You do not have access to this shipment.');
    expect(escrowWrites(queryRawUnsafe)).toHaveLength(0);
  });

  it('settled escrow cannot be disputed', async () => {
    const { service } = buildService('RELEASED');

    await expect(service.disputeEscrow('shp-1', 'CUSTOMER', 'cust-1')).rejects.toThrow('Escrow is already released and cannot be disputed.');
  });
});

describe('ShipmentsService automatic dispatch', () => {
  const approvable = {
    id: 'shipment-1', customerId: 'customer-1', reference: 'TRK-1', status: 'ESCROW_FUNDED',
    pickupLabel: 'Lagos', destinationLabel: 'Abuja', cargoDescription: 'Food',
    adminApproved: false, escrow: { id: 'escrow-1', amount: 500000, currency: 'NGN', status: 'FUNDED' }, timeline: [],
  };

  function approvalService(boardMinutes = '0') {
    const prisma = {
      shipment: {
        findUnique: jest.fn().mockResolvedValue(approvable),
        update: jest.fn().mockResolvedValue({ ...approvable, adminApproved: true }),
      },
      // Job board turned off (0 minutes): approval offers the load at once, as before the board.
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: boardMinutes }) },
    } as unknown as PrismaService;
    const create = jest.fn().mockResolvedValue({ id: 'notification-1' });
    const service = new ShipmentsService(prisma, { create } as unknown as NotificationsService, {} as MapsProviderService);
    return { service, create };
  }

  it('posts the load to the job board instead of offering it when the board is on', async () => {
    const { service } = approvalService('10');
    const offer = jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue(null as never);
    service.onLoadPosted = jest.fn().mockResolvedValue({ notified: 3 });

    await expect(service.approveShipment('shipment-1', 'admin-1', 'ADMIN')).resolves.toMatchObject({ id: 'shipment-1' });

    expect(service.onLoadPosted).toHaveBeenCalledWith('shipment-1');
    expect(offer).not.toHaveBeenCalled();
  });

  it('offers the shipment to the best driver as soon as an admin approves it', async () => {
    const { service } = approvalService();
    const offer = jest.spyOn(service as never, 'offerNextEligibleDriver' as never)
      .mockResolvedValue({ id: 'assignment-1', status: 'OFFERED' } as never);

    await expect(service.approveShipment('shipment-1', 'admin-1', 'ADMIN')).resolves.toMatchObject({ id: 'shipment-1' });

    expect(offer).toHaveBeenCalledWith('shipment-1');
  });

  it('still approves when no driver is free, and tells dispatch once', async () => {
    const { service, create } = approvalService();
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue(null as never);

    await expect(service.approveShipment('shipment-1', 'admin-1', 'ADMIN')).resolves.toMatchObject({ id: 'shipment-1' });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      role: 'DISPATCHER', title: 'No driver available', entityId: 'shipment-1', onceOnly: true,
      actionUrl: '/dispatcher/assignment',
    }));
  });

  it('still approves when matching throws', async () => {
    const { service } = approvalService();
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockRejectedValue(new Error('db busy') as never);

    await expect(service.approveShipment('shipment-1', 'admin-1', 'ADMIN')).resolves.toMatchObject({ id: 'shipment-1' });
  });

  it('does not tell dispatch when a driver was offered the load', async () => {
    const { service, create } = approvalService();
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue({ id: 'assignment-1' } as never);

    await service.autoDispatch('shipment-1');

    expect(create).not.toHaveBeenCalled();
  });

  it('tells dispatch when the last eligible driver declines', async () => {
    const assignment = {
      id: 'assignment-1', driverId: 'driver-1', shipmentId: 'shipment-1', status: 'OFFERED', offeredAt: new Date(),
      shipment: { id: 'shipment-1', customerId: 'customer-1', status: 'DRIVER_ASSIGNED' },
    };
    const prisma = {
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      driverAssignment: {
        findUnique: jest.fn()
          .mockResolvedValueOnce(assignment)
          .mockResolvedValueOnce({
            ...assignment, status: 'REJECTED', driver: { profile: null }, vehicle: null,
            shipment: { ...assignment.shipment, reference: 'TRK-1', timeline: [] },
          }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      shipment: {
        update: jest.fn().mockResolvedValue(undefined),
        findUnique: jest.fn().mockResolvedValue({ reference: 'TRK-1' }),
      },
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ status: 'FUNDED' }]),
    } as unknown as PrismaService;
    const create = jest.fn().mockResolvedValue(undefined);
    const service = new ShipmentsService(prisma, { create } as unknown as NotificationsService, {} as MapsProviderService);
    jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue(null as never);

    await expect(service.respondToAssignment('assignment-1', 'driver-1', 'REJECT')).resolves.toMatchObject({ nextAssignment: null });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: 'No driver available', entityId: 'shipment-1' }));
  });

  it('offers each waiting approved shipment in turn', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'shipment-a' }, { id: 'shipment-b' }]);
    const service = new ShipmentsService({ shipment: { findMany } } as unknown as PrismaService, {} as NotificationsService, {} as MapsProviderService);
    const offer = jest.spyOn(service as never, 'offerNextEligibleDriver' as never)
      .mockResolvedValueOnce({ id: 'assignment-a' } as never)
      .mockResolvedValueOnce(null as never);

    await expect(service.matchWaitingShipments()).resolves.toEqual({ waiting: 2, onJobBoard: 0, offered: 1 });

    expect(offer.mock.calls).toEqual([['shipment-a'], ['shipment-b']]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        adminApproved: true,
        status: 'ESCROW_FUNDED',
        assignments: { none: { status: { in: ['OFFERED', 'ACCEPTED'] } } },
      }),
    }));
  });

  it('reports nothing waiting rather than failing when the lookup fails', async () => {
    const findMany = jest.fn().mockRejectedValue(new Error('db busy'));
    const service = new ShipmentsService({ shipment: { findMany } } as unknown as PrismaService, {} as NotificationsService, {} as MapsProviderService);

    await expect(service.matchWaitingShipments()).resolves.toEqual({ waiting: 0, onJobBoard: 0, offered: 0 });
  });

  it('leaves a newly approved load on the job board for its head start', async () => {
    const now = Date.now();
    const findMany = jest.fn().mockResolvedValue([
      { id: 'old', adminApprovedAt: new Date(now - 30 * 60_000) },
      { id: 'new', adminApprovedAt: new Date(now - 2 * 60_000) },
    ]);
    const prisma = {
      shipment: { findMany },
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    const offer = jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue({ id: 'a' } as never);

    await expect(service.matchWaitingShipments()).resolves.toEqual({ waiting: 2, onJobBoard: 1, offered: 1 });
    expect(offer.mock.calls).toEqual([['old']]);
  });

  it('holds automatic dispatch while a driver request waits for the customer', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { id: 'asked', adminApprovedAt: new Date(Date.now() - 30 * 60_000) },
      { id: 'quiet', adminApprovedAt: new Date(Date.now() - 30 * 60_000) },
    ]);
    const prisma = {
      shipment: { findMany },
      platformSetting: { findUnique: jest.fn().mockResolvedValue({ value: '10' }) },
      $executeRawUnsafe: jest.fn().mockResolvedValue(0),
      $queryRawUnsafe: jest.fn().mockResolvedValue([{ shipmentId: 'asked' }]),
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    const offer = jest.spyOn(service as never, 'offerNextEligibleDriver' as never).mockResolvedValue({ id: 'a' } as never);

    await expect(service.matchWaitingShipments()).resolves.toEqual({ waiting: 2, onJobBoard: 1, offered: 1 });
    expect(offer.mock.calls).toEqual([['quiet']]);
  });

  it('runs the driver-online sweep at most once every 30 seconds', async () => {
    const service = new ShipmentsService({} as PrismaService, {} as NotificationsService, {} as MapsProviderService);
    const sweep = jest.spyOn(service, 'matchWaitingShipments').mockResolvedValue({ waiting: 0, onJobBoard: 0, offered: 0 });

    await service.matchWaitingShipmentsSoon();
    await service.matchWaitingShipmentsSoon();

    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('offers the load to a free driver near the pickup before a better-rated driver far away', async () => {
    const now = new Date();
    const driver = (id: string, completedTrips: number, rating: number) => ({
      id,
      driverVehicles: [{ id: `vehicle-${id}`, capacityKg: 10000, isActive: true, documents: verifiedDocuments }],
      driverAssignments: Array.from({ length: completedTrips }, () => ({ status: 'ACCEPTED', shipment: { status: 'COMPLETED' } })),
      driverReviews: [{ rating }],
    });
    const prisma = {
      shipment: { findUnique: jest.fn().mockResolvedValue({ cargoWeightKg: 8000, pickupLatitude: 6.5244, pickupLongitude: 3.3792 }) },
      driverAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([driver('driver-veteran-far', 10, 5), driver('driver-new-near', 0, 3)]) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([
        // Abuja (about 520 km from the pickup) and Ikeja (about 9 km).
        { userId: 'driver-veteran-far', availableForAssignments: true, lastKnownLatitude: 9.0765, lastKnownLongitude: 7.3986, locationUpdatedAt: now },
        { userId: 'driver-new-near', availableForAssignments: true, lastKnownLatitude: 6.6018, lastKnownLongitude: 3.3515, locationUpdatedAt: now },
      ]),
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    service.offerAssignment = jest.fn().mockResolvedValue({ id: 'assignment-1' }) as never;

    await service.autoDispatch('shipment-1');

    expect(service.offerAssignment).toHaveBeenCalledWith(
      'shipment-1',
      { driverId: 'driver-new-near', vehicleId: 'vehicle-driver-new-near' },
      'DISPATCHER',
    );
  });
});

describe('ShipmentsService keeps store reviewer drivers off real loads', () => {
  function buildService(customerEmail: string) {
    const now = new Date();
    const driver = (id: string, email: string) => ({
      id, email,
      driverVehicles: [{ id: `vehicle-${id}`, capacityKg: 10000, isActive: true, documents: verifiedDocuments }],
      driverAssignments: [],
      driverReviews: [],
    });
    const prisma = {
      shipment: { findUnique: jest.fn().mockResolvedValue({
        cargoWeightKg: 500, pickupLatitude: 6.4541, pickupLongitude: 3.3947, customer: { email: customerEmail },
      }) },
      driverAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([
        driver('reviewer-near', 'apple.review.driver@trako.com.ng'),
        driver('driver-far', 'driver@tracko.ng'),
      ]) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([
        { userId: 'reviewer-near', availableForAssignments: true, lastKnownLatitude: 6.455, lastKnownLongitude: 3.395, locationUpdatedAt: now },
        { userId: 'driver-far', availableForAssignments: true, lastKnownLatitude: 6.6, lastKnownLongitude: 3.35, locationUpdatedAt: now },
      ]),
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    service.offerAssignment = jest.fn().mockResolvedValue({ id: 'assignment-1' }) as never;
    return service;
  }

  it('skips a reviewer driver for a real customer, even when the reviewer is nearest', async () => {
    const service = buildService('customer@tracko.ng');

    await service.autoDispatch('shipment-1');

    expect(service.offerAssignment).toHaveBeenCalledWith('shipment-1', { driverId: 'driver-far', vehicleId: 'vehicle-driver-far' }, 'DISPATCHER');
  });

  it('still offers a reviewer customer\'s load to the reviewer driver', async () => {
    const service = buildService('apple.review.customer@trako.com.ng');

    await service.autoDispatch('shipment-1');

    expect(service.offerAssignment).toHaveBeenCalledWith('shipment-1', { driverId: 'reviewer-near', vehicleId: 'vehicle-reviewer-near' }, 'DISPATCHER');
  });

  it('never offers a closed tester\'s test-money load to a real driver, even when no sandbox driver is free', async () => {
    const service = buildService('tester03.customer@trako.com.ng');
    const prisma = (service as unknown as { prisma: { $queryRawUnsafe: jest.Mock } }).prisma;
    prisma.$queryRawUnsafe.mockResolvedValue([
      { userId: 'reviewer-near', availableForAssignments: false, lastKnownLatitude: 6.455, lastKnownLongitude: 3.395, locationUpdatedAt: new Date() },
      { userId: 'driver-far', availableForAssignments: true, lastKnownLatitude: 6.6, lastKnownLongitude: 3.35, locationUpdatedAt: new Date() },
    ]);

    await service.autoDispatch('shipment-1');

    expect(service.offerAssignment).not.toHaveBeenCalledWith('shipment-1', expect.objectContaining({ driverId: 'driver-far' }), expect.anything());
  });

  it('offers a closed tester\'s load to a sandbox driver', async () => {
    const service = buildService('tester03.customer@trako.com.ng');

    await service.autoDispatch('shipment-1');

    expect(service.offerAssignment).toHaveBeenCalledWith('shipment-1', { driverId: 'reviewer-near', vehicleId: 'vehicle-reviewer-near' }, 'DISPATCHER');
  });
});
