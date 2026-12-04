import { ForbiddenException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { ShipmentsController } from './shipments.controller';
import { ShipmentsService } from './shipments.service';
import type { RequestUserService } from '../common/request-user.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { MapsProviderService } from '../integrations/maps-provider.service';

describe('shipment-linked read authorization', () => {
  for (const endpoint of ['getEscrow', 'getReview'] as const) {
    it(`${endpoint} authorizes before reading linked data`, async () => {
      const get = jest.fn().mockResolvedValue({ id: 'shipment-1' });
      const linked = jest.fn().mockResolvedValue({ id: 'linked' });
      const service = { get, [endpoint]: linked } as unknown as ShipmentsService;
      const users = { fromAuthorizationHeader: jest.fn().mockResolvedValue({ sub: 'user-1', role: 'CUSTOMER' }) } as unknown as RequestUserService;
      await new ShipmentsController(service, users)[endpoint]('shipment-1', 'Bearer token');
      expect(get).toHaveBeenCalledWith('shipment-1', 'user-1', 'CUSTOMER');
      expect(get.mock.invocationCallOrder[0]).toBeLessThan(linked.mock.invocationCallOrder[0]);
    });
    for (const failure of [new ForbiddenException(), new NotFoundException(), new InternalServerErrorException()]) {
      it(`${endpoint} blocks disclosure after ${failure.constructor.name}`, async () => {
        const linked = jest.fn();
        const service = { get: jest.fn().mockRejectedValue(failure), [endpoint]: linked } as unknown as ShipmentsService;
        const users = { fromAuthorizationHeader: jest.fn().mockResolvedValue({ sub: 'outsider', role: 'CUSTOMER' }) } as unknown as RequestUserService;
        await expect(new ShipmentsController(service, users)[endpoint]('shipment-1')).rejects.toBe(failure);
        expect(linked).not.toHaveBeenCalled();
      });
    }
  }
  const row = { id: 'shipment-1', customerId: 'customer-1', assignments: [{ driverId: 'driver-1', status: 'ACCEPTED', vehicle: { ownerId: 'owner-1' } }], timeline: [] };
  function setup(value: unknown = row) {
    const prisma = { shipment: { findUnique: jest.fn().mockResolvedValue(value) } } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    jest.spyOn(service as unknown as { toShipmentRecord: (value: unknown) => unknown }, 'toShipmentRecord').mockReturnValue({ id: 'shipment-1' });
    return service;
  }
  it.each([
    ['customer-1', 'CUSTOMER'], ['driver-1', 'DRIVER'], ['owner-1', 'TRUCK_OWNER'],
    ['operations-1', 'ADMIN'], ['dispatch-1', 'DISPATCHER'],
  ] as const)('allows linked actor %s (%s)', async (id, role) => {
    await expect(setup().get('shipment-1', id, role)).resolves.toEqual({ id: 'shipment-1' });
  });
  it.each(['CUSTOMER', 'DRIVER', 'TRUCK_OWNER'] as const)('rejects unrelated %s', async role => {
    await expect(setup().get('shipment-1', 'outsider', role)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('does not grant owner access when vehicle is missing', async () => {
    const service = setup({ ...row, assignments: [{ driverId: 'driver-1', status: 'ACCEPTED', vehicle: null }] });
    await expect(service.get('shipment-1', 'owner-1', 'TRUCK_OWNER')).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('allows a driver and owner while the load is offered to them', async () => {
    const service = setup({ ...row, assignments: [{ driverId: 'driver-1', status: 'OFFERED', vehicle: { ownerId: 'owner-1' } }] });
    await expect(service.get('shipment-1', 'driver-1', 'DRIVER')).resolves.toEqual({ id: 'shipment-1' });
    await expect(service.get('shipment-1', 'owner-1', 'TRUCK_OWNER')).resolves.toEqual({ id: 'shipment-1' });
  });
  it.each(['REJECTED', 'EXPIRED', 'CANCELLED'])('refuses a driver and owner once their assignment is %s', async status => {
    const service = setup({ ...row, assignments: [{ driverId: 'driver-1', status, vehicle: { ownerId: 'owner-1' } }] });
    await expect(service.get('shipment-1', 'driver-1', 'DRIVER')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.get('shipment-1', 'owner-1', 'TRUCK_OWNER')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('shipment lists by role', () => {
  function setup() {
    const shipmentFind = jest.fn().mockResolvedValue([]);
    const assignmentFind = jest.fn().mockResolvedValue([]);
    const prisma = { shipment: { findMany: shipmentFind }, driverAssignment: { findMany: assignmentFind } } as unknown as PrismaService;
    return { service: new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService), shipmentFind, assignmentFind };
  }
  it('lists only offered or accepted trips for a driver', async () => {
    const { service, assignmentFind } = setup();
    await service.list('driver-1', 'DRIVER');
    expect(assignmentFind.mock.calls[0][0].where).toEqual({ driverId: 'driver-1', status: { in: ['OFFERED', 'ACCEPTED'] } });
  });
  it('lists only loads on the owner\'s own trucks, not every shipment', async () => {
    const { service, shipmentFind } = setup();
    await service.list('owner-1', 'TRUCK_OWNER');
    expect(shipmentFind.mock.calls[0][0].where).toEqual({
      assignments: { some: { status: { in: ['OFFERED', 'ACCEPTED'] }, vehicle: { ownerId: 'owner-1' } } },
    });
  });
  it.each(['ADMIN', 'DISPATCHER'] as const)('lists every recent shipment for %s', async role => {
    const { service, shipmentFind } = setup();
    await service.list('staff-1', role);
    expect(shipmentFind.mock.calls[0][0].where).toBeUndefined();
  });
});

describe('assignment history by role', () => {
  function setup() {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      shipment: {
        findFirst: jest.fn().mockResolvedValue({
          id: 'shipment-1',
          customerId: 'customer-1',
          assignments: [
            { driverId: 'driver-1', vehicle: { ownerId: 'owner-1' } },
            { driverId: 'driver-2', vehicle: { ownerId: 'owner-2' } },
          ],
        }),
      },
      driverAssignment: { findMany },
      platformSetting: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const service = new ShipmentsService(prisma, {} as NotificationsService, {} as MapsProviderService);
    service.expireStaleAssignmentOffers = jest.fn().mockResolvedValue(undefined) as never;
    return { service, findMany };
  }
  it.each([
    ['customer-1', 'CUSTOMER', { status: 'ACCEPTED' }],
    ['driver-2', 'DRIVER', { driverId: 'driver-2' }],
    ['owner-2', 'TRUCK_OWNER', { vehicle: { ownerId: 'owner-2' } }],
    ['admin-1', 'ADMIN', {}],
    ['dispatch-1', 'DISPATCHER', {}],
  ] as const)('%s (%s) sees only their part of the history', async (id, role, scope) => {
    const { service, findMany } = setup();
    await service.listAssignments('shipment-1', id, role);
    expect(findMany.mock.calls[0][0].where).toEqual({ shipmentId: 'shipment-1', ...scope });
  });
});
