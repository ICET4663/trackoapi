import { BadRequestException, ForbiddenException, InternalServerErrorException } from '@nestjs/common';
import { DataService, type DataCollection } from './data.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ShipmentsService } from '../shipments/shipments.service';

// platform-users, operation-drivers, operation-shipments, dispatcher-shipments,
// dispatcher-disputes, and chat-threads previously had no role check at any layer -
// any authenticated customer or driver account could pull every user's name/email/
// phone/location and every shipment on the platform. These tests pin the fix: the gate
// must reject before a query ever runs, not just filter the response afterward.
describe('DataService authorization gates', () => {
  let prisma: {
    user: { findMany: jest.Mock };
    shipment: { findMany: jest.Mock };
    driverAssignment: { findMany: jest.Mock };
    conversation: { findMany: jest.Mock };
  };
  let service: DataService;

  const OPS_ONLY: DataCollection[] = [
    'platform-users',
    'operation-drivers',
    'operation-shipments',
    'dispatcher-shipments',
    'dispatcher-disputes',
    'chat-threads',
  ];

  beforeEach(() => {
    prisma = {
      user: { findMany: jest.fn().mockResolvedValue([]) },
      shipment: { findMany: jest.fn().mockResolvedValue([]) },
      driverAssignment: { findMany: jest.fn().mockResolvedValue([]) },
      conversation: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service = new DataService(prisma as unknown as PrismaService);
  });

  describe.each(OPS_ONLY)('%s', (collection) => {
    it('rejects a CUSTOMER before running any query', async () => {
      await expect(service.list(collection, 'cust-1', 'CUSTOMER')).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
      expect(prisma.shipment.findMany).not.toHaveBeenCalled();
      expect(prisma.conversation.findMany).not.toHaveBeenCalled();
    });

    it('rejects a DRIVER before running any query', async () => {
      await expect(service.list(collection, 'driver-1', 'DRIVER')).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });

    it('rejects a TRUCK_OWNER too - this data is ops-only, not owner-visible', async () => {
      await expect(service.list(collection, 'owner-1', 'TRUCK_OWNER')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('allows ADMIN through the platform-users gate', async () => {
    await expect(service.list('platform-users', 'admin-1', 'ADMIN')).resolves.toBeDefined();
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
  });

  it('labels each role in platform-users, truck owners included', async () => {
    const user = (id: string, role: string) => ({
      id, role, email: `${id}@tracko.ng`, phone: null, isActive: true, verificationStatus: 'VERIFIED',
      createdAt: new Date('2026-10-01T00:00:00Z'), profile: { fullName: id },
    });
    prisma.user.findMany.mockResolvedValue([
      user('c', 'CUSTOMER'), user('d', 'DRIVER'), user('o', 'TRUCK_OWNER'), user('x', 'DISPATCHER'), user('a', 'ADMIN'),
    ]);
    const rows = (await service.list('platform-users', 'admin-1', 'ADMIN')) as { id: string; role: string }[];
    expect(rows.map((row) => row.role)).toEqual(['Customer', 'Driver', 'Truck owner', 'Dispatcher', 'Administrator']);
  });

  it('allows DISPATCHER through the platform-users gate', async () => {
    await expect(service.list('platform-users', 'dispatch-1', 'DISPATCHER')).resolves.toBeDefined();
    expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
  });

  describe('seeking-drivers (owner-or-ops, not ops-only)', () => {
    it('rejects a bare CUSTOMER', async () => {
      await expect(service.list('seeking-drivers', 'cust-1', 'CUSTOMER')).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });

    it('rejects a bare DRIVER', async () => {
      await expect(service.list('seeking-drivers', 'driver-1', 'DRIVER')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('allows a TRUCK_OWNER - this is the legitimate use case', async () => {
      await expect(service.list('seeking-drivers', 'owner-1', 'TRUCK_OWNER')).resolves.toBeDefined();
      expect(prisma.user.findMany).toHaveBeenCalledTimes(1);
    });

    it('allows ADMIN/DISPATCHER too', async () => {
      await expect(service.list('seeking-drivers', 'admin-1', 'ADMIN')).resolves.toBeDefined();
    });

    it('returns the complete driver-pool contract expected by the owner screen', async () => {
      prisma.user.findMany.mockResolvedValueOnce([{
        id: 'driver-1',
        email: 'driver@tracko.ng',
        phone: '+2348000000000',
        verificationStatus: 'VERIFIED',
        updatedAt: new Date(),
        profile: { fullName: 'Trako Driver', city: 'Ikeja', state: 'Lagos' },
        driverVehicles: [{ type: 'Box truck', plateNumber: 'TRK-DRV-01', isActive: true }],
        driverAssignments: [],
        driverReviews: [],
      }]);

      const result = await service.list('seeking-drivers', 'owner-1', 'TRUCK_OWNER');

      expect(result[0]).toMatchObject({
        name: 'Trako Driver',
        state: 'Lagos',
        neededTruck: 'Box truck',
        completedTrips: 0,
        verified: true,
        preferredRoutes: ['Lagos'],
      });
    });
  });

  it('does not gate a self-scoped collection like customer-shipments for a CUSTOMER', async () => {
    // Sanity check that the ops-only gate is additive, not a blanket lockdown - every
    // role must still reach its own legitimately-scoped data.
    await expect(service.list('customer-shipments', 'cust-1', 'CUSTOMER')).resolves.toBeDefined();
    expect(prisma.shipment.findMany).toHaveBeenCalledTimes(1);
  });
});

// list()/create() used to swallow ANY failure (a DB outage, a bad query, a unique
// constraint violation) into a single fabricated "preview" row that was structurally
// identical to real data - every portal screen behind /v1/data/:collection (shipments,
// trucks, wallet, dispatcher queues, platform users...) would silently render fake
// content instead of surfacing the outage, and owner-trucks' create() would tell an
// owner their truck was saved when the Vehicle row was never written.
describe('DataService dispatcher-shipments status', () => {
  it('counts only paid or offered shipments as Posted (unassigned)', async () => {
    const statuses = ['DRAFT', 'QUOTED', 'PENDING_PAYMENT', 'ESCROW_FUNDED', 'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'DISPUTED'];
    const prisma = {
      shipment: { findMany: jest.fn().mockResolvedValue(statuses.map((status, index) => ({ id: `s${index}`, reference: status, customerId: 'cust-1', status, pickupLabel: 'Ikeja', destinationLabel: 'Kano' }))) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      driverAssignment: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const service = new DataService(prisma as unknown as PrismaService);
    const rows = (await service.list('dispatcher-shipments', 'disp-1', 'DISPATCHER')) as { id: string; status: string }[];
    expect(Object.fromEntries(rows.map((row) => [row.id, row.status]))).toEqual({
      DRAFT: 'Awaiting payment', QUOTED: 'Awaiting payment', PENDING_PAYMENT: 'Awaiting payment',
      ESCROW_FUNDED: 'Posted', DRIVER_ASSIGNED: 'Posted',
      DRIVER_EN_ROUTE: 'In transit', IN_TRANSIT: 'In transit',
      DELIVERED: 'Delivered', COMPLETED: 'Delivered', CANCELLED: 'Cancelled', DISPUTED: 'Delayed',
    });
  });
});

describe('DataService staff shipment rows', () => {
  const shipment = { id: 'cuid-1', reference: 'TRK-1', customerId: 'cust-1', status: 'COMPLETED', pickupLabel: 'Ikeja', destinationLabel: 'Kano', pickupAddress: 'Ikeja', destinationAddress: 'Kano', cargoDescription: 'Rice', quotedPriceKobo: 100, adminApproved: true, updatedAt: new Date('2026-10-27T10:00:00Z') };
  const driver = (name: string) => ({ email: `${name}@x`, profile: { fullName: name } });
  // Newest first, as the query orders them: the driver who did the job accepted the
  // third offer; the two before it expired or were declined.
  const assignments = [
    { shipmentId: 'cuid-1', driverId: 'd-3', status: 'ACCEPTED', driver: driver('Driver Three') },
    { shipmentId: 'cuid-1', driverId: 'd-2', status: 'REJECTED', driver: driver('Driver Two') },
    { shipmentId: 'cuid-1', driverId: 'd-1', status: 'EXPIRED', driver: driver('Reviewer') },
  ];
  const shipmentFindMany = jest.fn();
  const makeService = (rows = assignments) => {
    // Answers like the database: a lookup by reference or id finds only a matching shipment.
    shipmentFindMany.mockReset().mockImplementation(({ where }: { where?: { OR: { reference?: string; id?: string }[] } } = {}) =>
      Promise.resolve(!where || where.OR.some((match) => match.reference === shipment.reference || match.id === shipment.id) ? [shipment] : []));
    return new DataService({
      shipment: { findMany: shipmentFindMany },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      driverAssignment: { findMany: jest.fn().mockResolvedValue(rows) },
    } as unknown as PrismaService);
  };

  it('opens a dispatcher or admin row by the Shipment.id that notifications link to', async () => {
    const service = makeService();
    await expect(service.item('dispatcher-shipments', 'cuid-1', 'disp-1', 'DISPATCHER')).resolves.toMatchObject({ id: 'TRK-1', state: 'COMPLETED' });
    await expect(service.item('operation-shipments', 'cuid-1', 'admin-1', 'ADMIN')).resolves.toMatchObject({ id: 'TRK-1', customerId: 'cust-1' });
    await expect(service.item('dispatcher-shipments', 'TRK-1', 'disp-1', 'DISPATCHER')).resolves.toMatchObject({ id: 'TRK-1' });
    await expect(service.item('dispatcher-shipments', 'TRK-missing', 'disp-1', 'DISPATCHER')).resolves.toEqual({ id: 'TRK-missing' });
  });

  it('looks the one shipment up instead of searching the 100 most recent', async () => {
    const service = makeService();
    await service.item('dispatcher-shipments', 'cuid-1', 'disp-1', 'DISPATCHER');
    expect(shipmentFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { OR: [{ reference: 'cuid-1' }, { id: 'cuid-1' }] } }));
  });

  it('still keeps a shipment row from anyone outside operations', async () => {
    const service = makeService();
    await expect(service.item('dispatcher-shipments', 'cuid-1', 'cust-1', 'CUSTOMER')).rejects.toThrow('Only platform operations');
    expect(shipmentFindMany).not.toHaveBeenCalled();
  });

  it('names the driver who accepted, not the first driver offered', async () => {
    const service = makeService();
    const [row] = (await service.list('dispatcher-shipments', 'disp-1', 'DISPATCHER')) as { driver?: string }[];
    expect(row.driver).toBe('Driver Three');
    const [operation] = (await service.list('operation-shipments', 'admin-1', 'ADMIN')) as { driverId: string }[];
    expect(operation.driverId).toBe('d-3');
  });

  it('names nobody when every offer was declined or expired', async () => {
    const service = makeService(assignments.slice(1));
    const [row] = (await service.list('dispatcher-shipments', 'disp-1', 'DISPATCHER')) as { driver?: string }[];
    expect(row.driver).toBeUndefined();
  });
});

describe('DataService never fakes success on a real failure', () => {
  it('list() throws instead of returning a fabricated preview row when the read fails', async () => {
    const prisma = {
      shipment: { findMany: jest.fn().mockRejectedValue(new Error('connection reset')) },
    } as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(service.list('customer-shipments', 'cust-1', 'CUSTOMER')).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });

  it('list() still lets a real ForbiddenException through untouched, not wrapped as a 500', async () => {
    const prisma = {} as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(service.list('platform-users', 'cust-1', 'CUSTOMER')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('create() throws instead of a fake "saved" echo when the Vehicle write fails', async () => {
    const prisma = {
      vehicle: { create: jest.fn().mockRejectedValue(new Error('duplicate plate number')) },
    } as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(
      service.create('owner-trucks', { reg: 'LAG-204-TK', type: 'Flatbed', capacity: '30 tons', volumeCapacity: '55' }, 'owner-1'),
    ).rejects.toBeInstanceOf(InternalServerErrorException);
  });

  it('create() tells the owner a plate is already registered instead of a 500', async () => {
    const prisma = {
      vehicle: { create: jest.fn().mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002', meta: { target: ['plateNumber'] } })) },
    } as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(
      service.create('owner-trucks', { reg: 'LAG-204-TK', type: 'Flatbed', capacity: '30 tons', volumeCapacity: '55' }, 'owner-1'),
    ).rejects.toThrow('A truck with this plate number is already registered.');
  });

  it('create() refuses odd or over-long plate numbers before any write', async () => {
    const create = jest.fn();
    const service = new DataService({ vehicle: { create } } as unknown as PrismaService);
    const truck = { type: 'Flatbed', capacity: '30 tons', volumeCapacity: '55' };

    await expect(service.create('owner-trucks', { ...truck, reg: 'LAG<script>' }, 'owner-1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create('owner-trucks', { ...truck, reg: 'A'.repeat(21) }, 'owner-1')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create('owner-trucks', { ...truck, reg: 'LAG-204-TK', type: 'x'.repeat(61) }, 'owner-1')).rejects.toBeInstanceOf(BadRequestException);
    expect(create).not.toHaveBeenCalled();
  });

  it('create() no longer saves an unpriced customer shipment (bookings go through POST /v1/shipments)', async () => {
    const create = jest.fn();
    const service = new DataService({ shipment: { create } } as unknown as PrismaService);

    await expect(service.create('customer-shipments', { origin: 'Lagos', destination: 'Ibadan' }, 'cust-1', 'CUSTOMER'))
      .rejects.toThrow('Book shipments through the booking form.');
    expect(create).not.toHaveBeenCalled();
  });

  it('create() still rejects a missing plate number as a real BadRequestException', async () => {
    const prisma = {} as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(service.create('owner-trucks', {}, 'owner-1')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a weight capacity with no plausible unit instead of silently unmatchable truck', async () => {
    const prisma = { vehicle: { create: jest.fn() } } as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(
      service.create('owner-trucks', { reg: 'LAG-204-TK', capacity: '18000', volumeCapacity: '55' }, 'owner-1'),
    ).rejects.toThrow('valid weight capacity');
    expect(prisma.vehicle.create).not.toHaveBeenCalled();
  });

  it('accepts an explicit kg capacity without misreading it as tons', async () => {
    const create = jest.fn().mockResolvedValue({ id: 'vehicle-1', plateNumber: 'LAG-204-TK', type: 'Flatbed' });
    const executeRawUnsafe = jest.fn().mockResolvedValue(1);
    const prisma = { vehicle: { create }, $executeRawUnsafe: executeRawUnsafe } as unknown as PrismaService;
    const service = new DataService(prisma);

    await service.create('owner-trucks', { reg: 'LAG-204-TK', capacity: '18000 kg', volumeCapacity: '55' }, 'owner-1');

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ capacityKg: 18000 }) }));
  });

  it('prevents a non-owner account from registering a truck', async () => {
    const prisma = { vehicle: { create: jest.fn() } } as unknown as PrismaService;
    const service = new DataService(prisma);

    await expect(
      service.create('owner-trucks', { reg: 'TRK-001' }, 'customer-1', 'CUSTOMER'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('DataService driver workflow collections', () => {
  it('marks a new offer as queued while the driver has another accepted trip', async () => {
    const now = new Date('2026-09-23T10:00:00.000Z');
    const prisma = {
      driverAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          shipmentId: 'active-shipment',
          shipment: { reference: 'TRK-ACTIVE-1' },
        }),
        findMany: jest.fn().mockResolvedValue([{
          id: 'offer-1', shipmentId: 'next-shipment', status: 'OFFERED', offeredAt: now,
          proposedPriceKobo: null, proposedNote: null, proposedAt: null,
          shipment: {
            id: 'next-shipment', reference: 'TRK-NEXT-1', pickupLabel: 'Lagos', destinationLabel: 'Abuja',
            cargoDescription: 'Rice', quotedPriceKobo: 100_000, distanceKm: 500, durationMinutes: 600,
            quantity: '400 bags (50 kg)', cargoVolumeM3: 28,
            status: 'DRIVER_ASSIGNED',
          },
          vehicle: { plateNumber: 'TRK-DRV-01' },
        }]),
      },
    } as unknown as PrismaService;
    const shipments = {
      expireStaleAssignmentOffers: jest.fn().mockResolvedValue({ expiredCount: 0, validityMinutes: 15 }),
    } as unknown as ShipmentsService;
    const service = new DataService(prisma, shipments);

    const result = await service.list('driver-jobs', 'driver-1', 'DRIVER') as Array<Record<string, unknown>>;

    expect(result[0]).toMatchObject({
      id: 'offer-1',
      queued: true,
      queuedBehindShipment: 'TRK-ACTIVE-1',
      // What to count at pickup; no weight was given.
      quantity: '400 bags (50 kg)',
      cargoVolumeM3: 28,
      cargoWeightKg: null,
    });
    expect(result[0].expiresAt).toBeUndefined();
  });

  it('tells the driver a queued load starts near where the current trip ends', async () => {
    const prisma = {
      driverAssignment: {
        findFirst: jest.fn().mockResolvedValue({
          shipmentId: 'active-shipment',
          shipment: { reference: 'TRK-ACTIVE-1', destinationLabel: 'Garki, Abuja', destinationLatitude: 9.0333, destinationLongitude: 7.4891 },
        }),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'offer-near', shipmentId: 'near-shipment', status: 'OFFERED', offeredAt: new Date(),
            shipment: {
              id: 'near-shipment', reference: 'TRK-NEAR', pickupLabel: 'Wuse, Abuja', destinationLabel: 'Kano',
              pickupLatitude: 9.0765, pickupLongitude: 7.3986, status: 'DRIVER_ASSIGNED',
            },
            vehicle: null,
          },
          {
            id: 'offer-far', shipmentId: 'far-shipment', status: 'OFFERED', offeredAt: new Date(),
            shipment: {
              id: 'far-shipment', reference: 'TRK-FAR', pickupLabel: 'Ikeja, Lagos', destinationLabel: 'Ibadan',
              pickupLatitude: 6.6018, pickupLongitude: 3.3515, status: 'DRIVER_ASSIGNED',
            },
            vehicle: null,
          },
        ]),
      },
    } as unknown as PrismaService;
    const shipments = {
      expireStaleAssignmentOffers: jest.fn().mockResolvedValue({ expiredCount: 0, validityMinutes: 15 }),
    } as unknown as ShipmentsService;
    const service = new DataService(prisma, shipments);

    const [near, far] = await service.list('driver-jobs', 'driver-1', 'DRIVER') as Array<Record<string, unknown>>;

    expect(near).toMatchObject({ queued: true, returnLoadEndsAt: 'Garki, Abuja' });
    expect(near.returnLoadKm).toBeGreaterThan(9);
    expect(near.returnLoadKm).toBeLessThan(12);
    expect(far).toMatchObject({ queued: true });
    expect(far.returnLoadKm).toBeUndefined();
    expect(far.returnLoadEndsAt).toBeUndefined();
  });

  it('excludes final shipments from accepted active trips', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { driverAssignment: { findMany } } as unknown as PrismaService;
    const service = new DataService(prisma);

    await service.list('active-trips', 'driver-1', 'DRIVER');

    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        driverId: 'driver-1',
        status: 'ACCEPTED',
        shipment: { status: { notIn: ['DELIVERED', 'COMPLETED', 'CANCELLED'] } },
      }),
    }));
  });

  it('reports each operations checkpoint instead of labelling every shipment in transit', async () => {
    const now = new Date('2026-09-23T10:00:00.000Z');
    const shipment = (id: string, status: string, adminApproved = false) => ({
      id,
      reference: `TRK-${id}`,
      customerId: 'customer-1',
      status,
      adminApproved,
      pickupAddress: 'Lagos',
      destinationAddress: 'Abuja',
      cargoDescription: 'Food',
      quotedPriceKobo: 100_000,
      updatedAt: now,
    });
    const prisma = {
      shipment: { findMany: jest.fn().mockResolvedValue([
        shipment('draft', 'DRAFT'),
        shipment('payment', 'PENDING_PAYMENT'),
        shipment('review', 'ESCROW_FUNDED'),
        shipment('ready', 'ESCROW_FUNDED', true),
        shipment('trip', 'PICKED_UP', true),
      ]) },
      driverAssignment: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const service = new DataService(prisma);

    const result = await service.list('operation-shipments', 'admin-1', 'ADMIN');

    expect((result as Array<{ status: string }>).map((item) => item.status)).toEqual([
      'Draft',
      'Payment required',
      'Awaiting review',
      'Ready for assignment',
      'In transit',
    ]);
  });
});

describe('DataService route ends for trip maps', () => {
  const shipment = {
    id: 'ship-1', reference: 'TRK-1', status: 'IN_TRANSIT', createdAt: new Date('2026-10-13T10:00:00Z'),
    pickupLabel: 'Ikeja City Mall', pickupAddress: 'Obafemi Awolowo Wy, Alausa, Lagos',
    destinationLabel: 'Bodija Market', destinationAddress: 'Bodija Market, Ibadan, Oyo',
    pickupLatitude: 6.6144, pickupLongitude: 3.3581, destinationLatitude: null, destinationLongitude: null,
    cargoDescription: 'Rice', quantity: null, cargoWeightKg: null, cargoVolumeM3: null, truckType: null,
    distanceKm: null, durationMinutes: null, quotedPriceKobo: null, mediaAssets: [],
  };

  it('gives the customer the full addresses and the map point of each end that has one', async () => {
    const prisma = { shipment: { findMany: jest.fn().mockResolvedValue([shipment]) } } as unknown as PrismaService;
    const [result] = await new DataService(prisma).list('customer-shipments', 'cust-1', 'CUSTOMER') as Array<Record<string, unknown>>;

    expect(result).toMatchObject({
      originAddress: 'Obafemi Awolowo Wy, Alausa, Lagos',
      destinationAddress: 'Bodija Market, Ibadan, Oyo',
      originCoordinates: { latitude: 6.6144, longitude: 3.3581 },
      destinationCoordinates: null,
    });
  });

  it('tells the customer whether each shipment was paid, refunded or never paid', async () => {
    const prisma = { shipment: { findMany: jest.fn().mockResolvedValue([
      { ...shipment, id: 'paid', escrow: { status: 'FUNDED' } },
      { ...shipment, id: 'refunded', status: 'CANCELLED', escrow: { status: 'REFUNDED' } },
      { ...shipment, id: 'unpaid', status: 'CANCELLED', escrow: null },
    ]) } } as unknown as PrismaService;
    const result = await new DataService(prisma).list('customer-shipments', 'cust-1', 'CUSTOMER') as Array<Record<string, unknown>>;

    expect(result.map((item) => item.paymentStatus)).toEqual(['FUNDED', 'REFUNDED', null]);
    expect((prisma.shipment.findMany as jest.Mock).mock.calls[0][0].include.escrow).toEqual({ select: { status: true } });
  });

  it('gives the driver the map point of each end of an active trip', async () => {
    const assignment = { id: 'assign-1', status: 'ACCEPTED', offeredAt: new Date(), shipment, vehicle: null, proposedPriceKobo: null, proposedNote: null, proposedAt: null };
    const prisma = { driverAssignment: { findMany: jest.fn().mockResolvedValue([assignment]) } } as unknown as PrismaService;
    const [result] = await new DataService(prisma).list('active-trips', 'driver-1', 'DRIVER') as Array<Record<string, unknown>>;

    expect(result).toMatchObject({ originCoordinates: { latitude: 6.6144, longitude: 3.3581 }, destinationCoordinates: null });
  });
});
