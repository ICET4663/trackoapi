import type { PrismaService } from '../prisma/prisma.service';

// Deleting an account anonymises it at once and signs it out everywhere. Before this
// check, nothing stopped that while the person still had a customer's load on board, a
// paid shipment of their own on the road, or a payout in flight: the load was left with
// a driver nobody could reach, or the money with an account nobody could sign in to.
// Deletion now waits until these are finished; the reasons are shown to the person (and
// to the admin reviewing a request) so they know what to finish first.

type Row = { reference: string; status: string };

const STATUS_WORDS: Record<string, string> = {
  PENDING_PAYMENT: 'waiting for payment',
  ESCROW_FUNDED: 'paid, waiting for a driver',
  DRIVER_ASSIGNED: 'has a driver',
  DRIVER_EN_ROUTE: 'driver on the way',
  ARRIVED_PICKUP: 'driver at pickup',
  PICKED_UP: 'picked up',
  IN_TRANSIT: 'in transit',
  ARRIVED_DESTINATION: 'at the destination',
  DELIVERED: 'delivered, payment not yet released',
  DISPUTED: 'in dispute',
};

const words = (status: string) => STATUS_WORDS[status] ?? status.toLowerCase().replace(/_/g, ' ');
const naira = (kobo: number) => `₦${Math.round(kobo / 100).toLocaleString('en-NG')}`;

/** What must finish before this account can be deleted; empty when nothing does. */
export async function accountDeletionBlockers(prisma: PrismaService, userId: string): Promise<string[]> {
  const [ownShipments, driving, ownedTrucks, payouts, disputes] = await Promise.all([
    // The customer's own bookings that are paid for, or being paid for, and not finished.
    // DRAFT and QUOTED bookings hold no money; they are cancelled with the account.
    prisma.$queryRawUnsafe<Row[]>(
      `select s."reference", s."status"::text as "status" from "Shipment" s
       where s."customerId" = $1 and s."status"::text not in ('DRAFT', 'QUOTED', 'COMPLETED', 'CANCELLED')
       order by s."createdAt" limit 5`,
      userId,
    ),
    // Loads this driver has accepted that are not finished (a delivered load still owes
    // them their pay until it is released).
    prisma.$queryRawUnsafe<Row[]>(
      `select s."reference", s."status"::text as "status" from "DriverAssignment" a
       join "Shipment" s on s."id" = a."shipmentId"
       where a."driverId" = $1 and a."status" = 'ACCEPTED'
         and s."status"::text not in ('COMPLETED', 'CANCELLED')
       order by s."createdAt" limit 5`,
      userId,
    ),
    // Loads running on this owner's trucks.
    prisma.$queryRawUnsafe<(Row & { plateNumber: string })[]>(
      `select s."reference", s."status"::text as "status", v."plateNumber" from "DriverAssignment" a
       join "Shipment" s on s."id" = a."shipmentId"
       join "Vehicle" v on v."id" = a."vehicleId"
       where v."ownerId" = $1 and a."status" = 'ACCEPTED' and a."driverId" <> $1
         and s."status"::text not in ('COMPLETED', 'CANCELLED')
       order by s."createdAt" limit 5`,
      userId,
    ),
    prisma.$queryRawUnsafe<{ amountKobo: number; status: string }[]>(
      `select "amountKobo", "status"::text as "status" from "Payout"
       where "driverId" = $1 and "status"::text in ('PENDING', 'APPROVED')
       order by "createdAt" limit 5`,
      userId,
    ),
    prisma.$queryRawUnsafe<{ count: number }[]>(
      `select count(*)::int as "count" from "Dispute"
       where "userId" = $1 and "status"::text in ('OPEN', 'IN_REVIEW')`,
      userId,
    ),
  ]);

  return [
    ...ownShipments.map((row) => `Shipment ${row.reference} is ${words(row.status)}.`),
    ...driving.map((row) => `Driver on ${row.reference} (${words(row.status)}).`),
    ...ownedTrucks.map((row) => `${row.plateNumber} is on ${row.reference} (${words(row.status)}).`),
    ...payouts.map((row) => `A withdrawal of ${naira(row.amountKobo)} is ${row.status === 'PENDING' ? 'waiting for approval' : 'approved and not yet paid'}.`),
    ...(disputes[0]?.count ? [`${disputes[0].count === 1 ? 'A dispute is' : `${disputes[0].count} disputes are`} still open.`] : []),
  ];
}

/**
 * Loose ends that hold no money, closed when the account is deleted: unpaid bookings,
 * load offers and job-board requests not yet answered, the truck the driver was on, and
 * open truck invites. Each step is best effort; the account itself is already deleted.
 */
export async function closeLooseEndsOfDeletedAccount(prisma: PrismaService, userId: string, at: Date): Promise<void> {
  const steps: Promise<unknown>[] = [
    prisma.shipment.updateMany({ where: { customerId: userId, status: { in: ['DRAFT', 'QUOTED'] } }, data: { status: 'CANCELLED' } }),
    prisma.driverAssignment.updateMany({ where: { driverId: userId, status: 'OFFERED' }, data: { status: 'REJECTED', rejectedAt: at } }),
    prisma.vehicle.updateMany({ where: { assignedDriverId: userId }, data: { assignedDriverId: null } }),
    prisma.$executeRawUnsafe(
      `update "JobRequest" set "status" = 'WITHDRAWN', "decidedAt" = current_timestamp where "driverId" = $1 and "status" = 'PENDING'`,
      userId,
    ),
    prisma.$executeRawUnsafe(
      `update "FleetInvite" set "status" = 'CANCELLED' where ("driverId" = $1 or "ownerId" = $1) and "status" = 'PENDING'`,
      userId,
    ),
  ];
  await Promise.all(steps.map((step) => Promise.resolve(step).catch(() => null)));
}
