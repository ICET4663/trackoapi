import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException, Optional } from '@nestjs/common';
import { internalError, isUniqueClash, koboAmount, optionalText } from '../common/input-rules';
import { AssignmentStatus, Prisma, Shipment, ShipmentStatus, UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { MapsProviderService } from '../integrations/maps-provider.service';
import { PaymentProviderService } from '../integrations/payment-provider.service';
import { isStoreReviewerAccount } from '../common/store-reviewer';
import { NotificationsService } from '../notifications/notifications.service';
import { ensurePlatformFeeColumn, splitCarrierAmount } from '../integrations/platform-commission';
import { PrismaService } from '../prisma/prisma.service';
import { jobBoardMinutes, shipmentsAwaitingCustomerChoice } from './job-board-store';
import { returnLoadDistanceKm } from './return-load';
import { customerStatusAlert, DRIVER_TRIP_STEPS } from './trip-status-rules';
import { CreateShipmentDto } from './dto/create-shipment.dto';
import { UpdateShipmentStatusDto } from './dto/update-shipment-status.dto';

type ShipmentRecordInput = {
  id: string;
  customerId: string;
  status?: string;
  pickupLabel?: string | null;
  pickupAddress?: string | null;
  pickupLatitude?: number | null;
  pickupLongitude?: number | null;
  destinationLabel?: string | null;
  destinationAddress?: string | null;
  destinationLatitude?: number | null;
  destinationLongitude?: number | null;
  cargoDescription?: string | null;
  quantity?: string | null;
  truckType?: string | null;
  cargoWeightKg?: number | null;
  cargoVolumeM3?: number | null;
  quotedPriceKobo?: number | null;
  distanceKm?: number | null;
  durationMinutes?: number | null;
  pickupContactPhone?: string | null;
  adminApproved?: boolean;
  timeline?: TimelineRecordInput[];
};

type TimelineRecordInput = {
  id: string;
  status: string;
  note?: string | null;
  createdAt: Date | string;
};

type MediaRecord = {
  id: string;
  kind: string;
  url: string;
  label?: string | null;
};

type EscrowRow = {
  id: string;
  shipmentId: string;
  amount: number;
  currency: string;
  status: string;
  arrivalConfirmed: boolean;
  proofOfDeliveryUploaded: boolean;
  customerDeliveryConfirmed: boolean;
  disputeWindowClear: boolean;
  platformApproved: boolean;
};

type AssignmentRecordInput = {
  id: string;
  shipmentId: string;
  driverId: string;
  vehicleId?: string | null;
  status: AssignmentStatus | string;
  offeredAt: Date | string;
  acceptedAt?: Date | string | null;
  rejectedAt?: Date | string | null;
  proposedPriceKobo?: number | null;
  proposedNote?: string | null;
  proposedAt?: Date | string | null;
  shipment?: ShipmentRecordInput;
  driver?: {
    id: string;
    email: string;
    phone: string;
    profile?: { fullName: string | null } | null;
  };
  vehicle?: {
    id: string;
    plateNumber: string;
    type: string;
    capacityKg?: number | null;
    capacityM3?: number | null;
  } | null;
};

type ShipmentPartyAlert = {
  title: string;
  body: string;
  tone: 'INFO' | 'SUCCESS' | 'WARNING' | 'DANGER';
  entity: string;
  preferenceKey: 'shipmentStatusUpdates' | 'liveTrackingAlerts' | 'driverOffers' | 'escrowPayments';
};

// Trip steps before the cargo is on the truck: an accepted driver can still be replaced.
const RELEASABLE_BEFORE_PICKUP: ShipmentStatus[] = ['DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED_PICKUP'];
// Trip steps with the cargo on the truck. An admin can hand the cargo over to another
// driver (owner rule, 14 October); offering, accepting, declining or expiring that
// handover never rewinds the trip's status.
const CARGO_ON_BOARD: ShipmentStatus[] = ['PICKED_UP', 'IN_TRANSIT', 'ARRIVED_DESTINATION'];
// Drivers with a fresh position this close to the pickup are offered a load before anyone further away.
const NEARBY_PICKUP_KM = 50;
// Assignments that still give a driver, or the owner of their truck, a view of the load.
const LIVE_ASSIGNMENT_STATUSES: AssignmentStatus[] = ['OFFERED', 'ACCEPTED'];

@Injectable()
export class ShipmentsService {
  private readonly logger = new Logger(ShipmentsService.name);
  private readonly defaultAssignmentOfferMinutes = 15;
  private lastWaitingSweepAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly mapsProvider: MapsProviderService,
    // Optional so specs and scripts that build the service by hand keep working.
    @Optional() private readonly paymentProvider?: PaymentProviderService,
  ) {}

  /** Set by JobBoardService: tells eligible free drivers that a load was posted to the job board. */
  onLoadPosted?: (shipmentId: string) => Promise<unknown>;
  /**
   * Set by JobBoardService: on approval, gives the load to the driver whose price the customer
   * accepted before paying. True when it did, so the board and automatic offers are skipped.
   */
  assignReservedDriver?: (shipmentId: string) => Promise<boolean>;

  /**
   * TRK references are the booking time in milliseconds and must be unique, so two bookings in
   * the same millisecond used to fail the second one with a 500. Retry with the next number.
   */
  private async createWithFreshReference<T>(create: (reference: string) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await create(`TRK-${Date.now() + attempt}`);
      } catch (error) {
        if (attempt < 3 && isUniqueClash(error, 'reference')) continue;
        throw error;
      }
    }
  }

  private async freeBookingKey(customerId: string, clientRequestId: string) {
    await this.prisma.$executeRawUnsafe(
      'delete from "ShipmentBookingKey" where "customerId" = $1 and "clientRequestId" = $2 and "shipmentId" is null',
      customerId,
      clientRequestId,
    ).catch(() => undefined);
  }

  async create(customerId: string, dto: CreateShipmentDto) {
    await this.assertNotInMaintenanceMode();
    await this.assertCustomerCanCreateShipment(customerId);

    const hasText = (...values: Array<string | undefined>) => values.some((value) => typeof value === 'string' && value.trim().length > 0);
    if (!hasText(dto.pickupAddress, dto.pickupLabel, dto.origin) || !hasText(dto.destinationAddress, dto.destinationLabel, dto.destination)) {
      throw new BadRequestException('A pickup and a destination address are required.');
    }

    const normalized = this.normalizeShipmentDto(dto);
    // Price, distance, and duration are always recomputed server-side from the
    // same formula the client previewed with — a client can never dictate what
    // it gets charged by sending a different quotedPriceKobo in the request body.
    const quoteInput = {
      originLatitude: normalized.pickupLatitude ?? undefined,
      originLongitude: normalized.pickupLongitude ?? undefined,
      destinationLatitude: normalized.destinationLatitude ?? undefined,
      destinationLongitude: normalized.destinationLongitude ?? undefined,
      truckType: normalized.truckType,
      weightTons: normalized.weightTons,
      volumeM3: normalized.cargoVolumeM3,
    };
    // Checked before the retry key is claimed, so a refused count leaves the customer free to
    // fix it and book again at once.
    this.mapsProvider.assertCountedLoad(normalized.quantity, quoteInput);

    const clientRequestId = dto.clientRequestId?.trim() || undefined;
    if (clientRequestId) {
      const claim = await this.claimBookingKey(customerId, clientRequestId).catch(() => {
        throw new InternalServerErrorException('Could not create this shipment. Please try again.');
      });
      if (!claim.claimed) {
        if (claim.shipmentId) return this.get(claim.shipmentId, customerId, 'CUSTOMER');
        throw new ConflictException('This booking is still being created. Check your shipments in a moment before trying again.');
      }
    }

    // A refused quote (expired, changed, same place) frees the booking key: the app sends the
    // same key when the customer refreshes the quote and books again, which used to be told
    // "still being created" for two minutes.
    let quote: Awaited<ReturnType<MapsProviderService['routeEstimate']>>;
    try {
      quote = dto.quoteToken
        ? this.mapsProvider.verifyQuoteToken(dto.quoteToken, quoteInput)
        : await this.mapsProvider.routeEstimate(quoteInput);
    } catch (error) {
      if (clientRequestId) await this.freeBookingKey(customerId, clientRequestId);
      throw error;
    }

    // This used to catch ANY failure of the real insert/escrow/media creation below -
    // including a genuine DB outage or a bug in one of those steps - and return a
    // fabricated shipment (a fake TRK-<timestamp> id, a fake escrow, a full fake
    // timeline) that was never written to the database. A customer would believe they'd
    // booked a real shipment and could try to fund escrow against an id that resolves
    // to nothing; dispatch would never see it because it doesn't exist. This is the
    // single most consequential flow in the app - a real failure must throw.
    try {
      const shipment = await this.createWithFreshReference((reference) => this.prisma.shipment.create({
        data: {
          reference,
          customerId,
          pickupLabel: normalized.pickupLabel,
          pickupAddress: normalized.pickupAddress,
          pickupLatitude: normalized.pickupLatitude,
          pickupLongitude: normalized.pickupLongitude,
          destinationLabel: normalized.destinationLabel,
          destinationAddress: normalized.destinationAddress,
          destinationLatitude: normalized.destinationLatitude,
          destinationLongitude: normalized.destinationLongitude,
          cargoDescription: normalized.cargoDescription,
          quantity: normalized.quantity,
          truckType: normalized.truckType,
          cargoWeightKg: normalized.cargoWeightKg,
          cargoVolumeM3: normalized.cargoVolumeM3,
          cargoValueKobo: dto.cargoValueKobo,
          quotedPriceKobo: quote.quotedPriceKobo,
          distanceKm: quote.distanceKm,
          durationMinutes: quote.durationMinutes,
          pickupContactPhone: normalized.pickupContactPhone,
          timeline: {
            create: { status: 'DRAFT', note: 'Shipment created.' },
          },
        },
        include: { timeline: true },
      }));

      if (clientRequestId) {
        await this.prisma.$executeRawUnsafe(
          'update "ShipmentBookingKey" set "shipmentId" = $3 where "customerId" = $1 and "clientRequestId" = $2',
          customerId,
          clientRequestId,
          shipment.id,
        ).catch((error) => this.logger.warn(`Could not link booking key to ${shipment.id}: ${this.errorMessage(error)}`));
      }

      await this.recordQuoteSnapshot(customerId, shipment.id, quote);

      const escrow = await this.createEscrowRecord(
        shipment.id,
        quote.quotedPriceKobo,
      );
      await this.recordPlatformCommission(shipment.id, quote);
      const media = dto.cargoPhotoUri
        ? await this.createMediaRecord(customerId, shipment.id, dto.cargoPhotoUri)
        : undefined;

      await this.notifications.create({
        userId: customerId,
        title: 'Shipment created',
        body: `${normalized.pickupLabel} to ${normalized.destinationLabel} is ready for dispatch.`,
        tone: 'SUCCESS',
        entity: 'Shipment',
        entityId: shipment.id,
        actionUrl: `/customer/shipment/${shipment.id}`,
        preferenceKey: 'shipmentStatusUpdates',
      });

      return this.toShipmentRecord(shipment, {
        escrowId: escrow?.id,
        media: media ? [media] : [],
        quantity: normalized.quantity,
        truckType: normalized.truckType,
        weightTons: normalized.weightTons,
        volumeM3: normalized.cargoVolumeM3,
        pricingVersion: quote.pricingVersion,
        quoteValidMinutes: quote.quoteValidMinutes,
        pricingBreakdown: quote.pricingBreakdown,
      });
    } catch (error) {
      // Free the booking key so the customer's retry can book again.
      if (clientRequestId) await this.freeBookingKey(customerId, clientRequestId);
      this.logger.error(`create() failed to save shipment for customer ${customerId}: ${this.errorMessage(error)}`);
      throw internalError(`Could not create this shipment.`, error);
    }
  }

  private bookingKeysReady?: Promise<void>;

  // Booking retry keys live in their own small table (created lazily, like the other
  // additive tracking columns) so the unique key can be claimed before the shipment exists.
  private ensureBookingKeys() {
    this.bookingKeysReady ??= this.prisma.$executeRawUnsafe(
      `create table if not exists "ShipmentBookingKey" (
         "customerId" text not null,
         "clientRequestId" text not null,
         "shipmentId" text,
         "createdAt" timestamp(3) not null default current_timestamp,
         primary key ("customerId", "clientRequestId")
       )`,
    )
      // The API role owns the table and bypasses RLS; with no policies, Supabase's public roles get nothing.
      .then(() => this.prisma.$executeRawUnsafe('alter table "ShipmentBookingKey" enable row level security'))
      .then(() => undefined)
      .catch((error) => {
        this.bookingKeysReady = undefined;
        throw error;
      });
    return this.bookingKeysReady;
  }

  // Claims a booking attempt's key. A key already linked to a shipment gives that shipment
  // back; a key still being booked is reported as in progress, unless its attempt died more
  // than two minutes ago without a shipment, in which case it is claimed again.
  private async claimBookingKey(customerId: string, clientRequestId: string): Promise<{ claimed: true } | { claimed: false; shipmentId: string | null }> {
    await this.ensureBookingKeys();
    const claimed = await this.prisma.$queryRawUnsafe<Array<{ customerId: string }>>(
      `insert into "ShipmentBookingKey" ("customerId", "clientRequestId") values ($1, $2)
       on conflict ("customerId", "clientRequestId") do update set "createdAt" = current_timestamp
         where "ShipmentBookingKey"."shipmentId" is null
           and "ShipmentBookingKey"."createdAt" < current_timestamp - interval '2 minutes'
       returning "customerId"`,
      customerId,
      clientRequestId,
    );
    if (claimed.length) return { claimed: true };
    const [existing] = await this.prisma.$queryRawUnsafe<Array<{ shipmentId: string | null }>>(
      'select "shipmentId" from "ShipmentBookingKey" where "customerId" = $1 and "clientRequestId" = $2',
      customerId,
      clientRequestId,
    );
    return { claimed: false, shipmentId: existing?.shipmentId ?? null };
  }

  private async assertCustomerCanCreateShipment(customerId: string) {
    let rows: Array<{ verificationStatus: string; role: string; isActive: boolean }>;
    try {
      rows = await this.prisma.$queryRawUnsafe<Array<{ verificationStatus: string; role: string; isActive: boolean }>>(
        'select "verificationStatus"::text as "verificationStatus", "role"::text as "role", "isActive" from "User" where "id" = $1 limit 1',
        customerId,
      );
    } catch {
      throw new InternalServerErrorException('Could not verify this customer account. Please try again.');
    }

    const customer = rows[0];
    if (!customer || customer.role !== 'CUSTOMER' || !customer.isActive) {
      throw new ForbiddenException('Only an active customer account can create shipments.');
    }
    if (customer.verificationStatus !== 'VERIFIED') {
      throw new BadRequestException('Complete KYC approval before creating a shipment.');
    }
  }

  // "Maintenance mode" was pure copy on the admin platform settings screen - its own
  // description promised it would "block new shipment creation network-wide", but nothing
  // ever checked the flag. Fails open (not in maintenance) on a read error, same as the
  // other platform-setting gates added this session - an unrelated DB hiccup must never
  // block every shipment.
  private async assertNotInMaintenanceMode() {
    let setting: { value: string } | null = null;
    try {
      setting = await this.prisma.platformSetting.findUnique({ where: { key: 'maintenanceMode' } });
    } catch {
      // Read failure - fail open, see above.
    }
    if (setting?.value === 'true') {
      throw new BadRequestException('Trako is temporarily in maintenance mode. New shipments cannot be created right now - please try again shortly.');
    }
  }

  async list(userId: string, role: UserRole) {
    try {
      if (role === 'CUSTOMER') {
        const shipments = await this.prisma.shipment.findMany({
          where: { customerId: userId },
          include: { timeline: { orderBy: { createdAt: 'asc' } } },
          orderBy: { createdAt: 'desc' },
        });
        return shipments.map((shipment) => this.toShipmentRecord(shipment));
      }

      if (role === 'DRIVER') {
        const assignments = await this.prisma.driverAssignment.findMany({
          where: { driverId: userId, status: { in: LIVE_ASSIGNMENT_STATUSES } },
          include: { shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } } },
          orderBy: { offeredAt: 'desc' },
        });
        return assignments.map((assignment) => this.toShipmentRecord(assignment.shipment));
      }

      if (role === 'TRUCK_OWNER') {
        // 4 Dec: owners fell through to the operations list below and saw the 100 newest
        // shipments of every customer. Now only loads offered to or carried by their trucks.
        const shipments = await this.prisma.shipment.findMany({
          where: { assignments: { some: { status: { in: LIVE_ASSIGNMENT_STATUSES }, vehicle: { ownerId: userId } } } },
          include: { timeline: { orderBy: { createdAt: 'asc' } } },
          orderBy: { createdAt: 'desc' },
          take: 100,
        });
        return shipments.map((shipment) => this.toShipmentRecord(shipment));
      }

      const shipments = await this.prisma.shipment.findMany({
        include: { timeline: { orderBy: { createdAt: 'asc' } } },
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return shipments.map((shipment) => this.toShipmentRecord(shipment));
    } catch (error) {
      // Used to fall back to a single fabricated shipment on any read failure - a
      // customer/driver/admin's shipment list would silently show fake content
      // instead of surfacing the outage.
      this.logger.error(`list(${userId}, ${role}) failed: ${this.errorMessage(error)}`);
      throw internalError(`Could not load shipments.`, error);
    }
  }

  async get(id: string, userId: string, role: UserRole) {
    let shipment;
    try {
      shipment = await this.prisma.shipment.findUnique({
        where: { id },
        include: {
          assignments: { include: { vehicle: { select: { ownerId: true } } } },
          timeline: { orderBy: { createdAt: 'asc' } },
        },
      });
    } catch (error) {
      // Used to fall back to a fabricated shipment (with a fake escrow id and a fake
      // "in progress" timeline) for ANY id on a real infrastructure failure - viewing
      // shipment details during a DB hiccup would show made-up data instead of an error.
      this.logger.error(`get(${id}) failed: ${this.errorMessage(error)}`);
      throw internalError(`Could not load this shipment.`, error);
    }

    if (!shipment) throw new NotFoundException('Shipment not found.');

    // Authorization failures must propagate as real errors, not be swallowed into a
    // successful-looking preview response - that would silently defeat this check.
    // 4 Dec: drivers and truck owners only while the load is offered to them or theirs.
    // Any past assignment used to count, so a driver who declined, let the offer expire
    // or was taken off kept the pickup contact phone and addresses for good.
    const live = shipment.assignments.filter((assignment) => LIVE_ASSIGNMENT_STATUSES.includes(assignment.status));
    const canView =
      role === 'ADMIN' ||
      role === 'DISPATCHER' ||
      shipment.customerId === userId ||
      live.some((assignment) => assignment.driverId === userId) ||
      (role === 'TRUCK_OWNER' && live.some((assignment) => assignment.vehicle?.ownerId === userId));

    if (!canView) throw new ForbiddenException('You do not have access to this shipment.');
    return this.toShipmentRecord(shipment);
  }

  async updateStatus(id: string, userId: string, role: UserRole, dto: UpdateShipmentStatusDto) {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id },
      include: { assignments: true },
    }).catch(() => null);
    if (!shipment) throw new NotFoundException('Shipment not found.');

    const isOwner = shipment.customerId === userId;
    const isAssignedDriver = shipment.assignments.some((assignment) => assignment.driverId === userId && assignment.status === 'ACCEPTED');
    const isOperations = role === 'ADMIN' || role === 'DISPATCHER';
    if (!isOwner && !isAssignedDriver && !isOperations) {
      throw new ForbiddenException('You do not have access to this shipment.');
    }

    this.assertValidTransition(shipment.status, dto.status, role, { isOwner, isAssignedDriver, isOperations });

    try {
      const updated = await this.prisma.shipment.update({
        where: { id },
        data: {
          status: dto.status,
          timeline: {
            create: {
              status: dto.status,
              note: dto.note,
            },
          },
        },
        include: { timeline: { orderBy: { createdAt: 'asc' } } },
      });
      if (['COMPLETED', 'CANCELLED'].includes(dto.status)) {
        await this.activateQueuedOffers(
          shipment.assignments.filter((assignment) => assignment.status === 'ACCEPTED').map((assignment) => assignment.driverId),
          shipment.id,
        );
      }
      // Only a real change is announced: a retried or double-tapped update re-sends the
      // current status, which is accepted as a no-op. And a customer who made the change
      // themselves needs no alert about it.
      if (shipment.status !== dto.status && (!isOwner || isOperations)) {
        await this.notifyCustomerOfStatus(shipment.customerId, shipment.id, shipment.reference, dto.status).catch(() => null);
      }
      // Owner rule (14 October): a paid shipment cancelled before pickup is refunded in
      // full, with no fee. The refund also tells the driver, so it replaces the alert below.
      const refundOnCancel = shipment.status !== dto.status && dto.status === 'CANCELLED'
        && (shipment.status === 'ESCROW_FUNDED' || RELEASABLE_BEFORE_PICKUP.includes(shipment.status));
      if (refundOnCancel) {
        const escrow = await this.findEscrowOrThrow(shipment.id).catch(() => null);
        if (escrow && ['FUNDED', 'HELD', 'RELEASE_READY'].includes(escrow.status)) {
          await this.refundEscrow(
            shipment.id,
            'ADMIN',
            isOwner ? 'Customer cancelled before pickup: full refund, no fee.' : 'Cancelled by Trako operations before pickup: full refund.',
          ).catch((error) => this.logger.error(`Cancelled ${shipment.id} but could not refund it: ${this.errorMessage(error)}`));
          return this.toShipmentRecord(updated);
        }
      }
      // A driver whose trip is cancelled under them would otherwise keep driving.
      if (shipment.status !== dto.status && dto.status === 'CANCELLED') {
        await this.notifyShipmentParties(shipment.id, {
          driver: {
            title: 'Shipment cancelled',
            body: '{reference} was cancelled. You no longer need to deliver it.',
            tone: 'WARNING',
            entity: 'Shipment',
            preferenceKey: 'driverOffers',
          },
        }, { skipUserId: userId });
      }
      return this.toShipmentRecord(updated);
    } catch (error) {
      // Used to fall back to a fake "updated" shipment reflecting the REQUESTED status
      // as if it had actually been applied - e.g. a driver marking a delivery DELIVERED
      // during a DB hiccup would see confirmation the status changed while the real row
      // never moved, silently desyncing every party's view of the shipment's true state
      // (and, for DELIVERED specifically, never actually starting the escrow release
      // checklist). A real update failure must throw, not fabricate the new state.
      this.logger.error(`updateStatus(${id} -> ${dto.status}) failed: ${this.errorMessage(error)}`);
      throw internalError(`Could not update this shipment's status.`, error);
    }
  }

  private async notifyCustomerOfStatus(customerId: string, shipmentId: string, reference: string, status: ShipmentStatus) {
    const alert = customerStatusAlert(status, reference);
    if (!alert) return;
    await this.notifications.create({
      userId: customerId,
      title: alert.title,
      body: alert.body,
      tone: alert.tone,
      entity: 'Shipment',
      entityId: shipmentId,
      actionUrl: `/customer/shipment/${shipmentId}`,
      preferenceKey: 'shipmentStatusUpdates',
    });
  }

  // Which statuses a shipment may move to next, and which relationship to the shipment
  // is allowed to make that specific move. Operations staff (ADMIN/DISPATCHER) can also
  // force CANCELLED or DISPUTED from most states to handle exceptions.
  private readonly statusTransitions: Partial<Record<ShipmentStatus, ShipmentStatus[]>> = {
    DRAFT: ['QUOTED', 'CANCELLED'],
    QUOTED: ['PENDING_PAYMENT', 'CANCELLED'],
    PENDING_PAYMENT: ['ESCROW_FUNDED', 'CANCELLED'],
    ESCROW_FUNDED: ['DRIVER_ASSIGNED', 'CANCELLED', 'DISPUTED'],
    DRIVER_ASSIGNED: ['DRIVER_EN_ROUTE', 'CANCELLED'],
    DRIVER_EN_ROUTE: ['ARRIVED_PICKUP', 'CANCELLED'],
    ARRIVED_PICKUP: ['PICKED_UP', 'CANCELLED'],
    PICKED_UP: ['IN_TRANSIT'],
    IN_TRANSIT: ['ARRIVED_DESTINATION', 'DISPUTED'],
    ARRIVED_DESTINATION: ['DELIVERED'],
    DELIVERED: ['COMPLETED', 'DISPUTED'],
    DISPUTED: ['ESCROW_FUNDED', 'IN_TRANSIT', 'COMPLETED', 'CANCELLED'],
    COMPLETED: [],
    CANCELLED: [],
  };

  // Whether the general status rules allow this move (ignoring who is making it).
  isAllowedTransition(current: ShipmentStatus, next: ShipmentStatus) {
    return (this.statusTransitions[current] ?? []).includes(next);
  }

  private assertValidTransition(
    current: ShipmentStatus,
    next: ShipmentStatus,
    role: UserRole,
    relationship: { isOwner: boolean; isAssignedDriver: boolean; isOperations: boolean },
  ) {
    if (current === next) return;

    const allowed = this.statusTransitions[current] ?? [];
    if (!allowed.includes(next)) {
      throw new BadRequestException(`Shipment cannot move from ${current} to ${next}.`);
    }

    // Operations staff can drive any allowed transition. Otherwise, only the specific
    // participant whose job that step actually is can trigger it.
    if (relationship.isOperations) return;

    if (DRIVER_TRIP_STEPS.includes(next) && next !== 'DRIVER_ASSIGNED') {
      if (!relationship.isAssignedDriver) throw new ForbiddenException('Only the assigned driver can make this update.');
      return;
    }

    if (next === 'CANCELLED') {
      // Cancelling refunds the customer, so it is the customer's (or operations') call.
      // A driver who cannot do the job asks operations to take them off it.
      if (!relationship.isOwner) throw new ForbiddenException('Only the customer or Trako operations can cancel this shipment. Contact operations to be taken off the job.');
      return;
    }

    // Anything else (QUOTED, PENDING_PAYMENT, ESCROW_FUNDED, COMPLETED, DISPUTED
    // transitions) is operations/system-driven, not something a customer or driver
    // triggers directly through this endpoint.
    throw new ForbiddenException('This status change must be made by platform operations.');
  }

  async availableDrivers() {
    try {
      const drivers = await this.prisma.$queryRawUnsafe<Array<{
        id: string;
        email: string;
        phone: string | null;
        verificationStatus: string;
        fullName: string | null;
        vehicles: Array<{ id: string; plateNumber: string; type: string; capacityKg: number | null }>;
      }>>(
        `select
          u."id", u."email", u."phone", u."verificationStatus"::text as "verificationStatus",
          p."fullName",
          coalesce(
            json_agg(
              json_build_object(
                'id', v."id",
                'plateNumber', v."plateNumber",
                'type', v."type",
                'capacityKg', v."capacityKg"
              )
            ) filter (where v."id" is not null),
            '[]'::json
          ) as "vehicles"
        from "User" u
        left join "Profile" p on p."userId" = u."id"
        left join "Vehicle" v on v."assignedDriverId" = u."id"
        where u."role" = 'DRIVER'::"UserRole"
          and u."isActive" = true
          and u."verificationStatus" = 'VERIFIED'::"VerificationStatus"
        group by u."id", p."fullName"
        order by u."createdAt" desc
        limit 50`,
      );

      return drivers.map((driver) => ({
        id: driver.id,
        fullName: driver.fullName ?? driver.email,
        email: driver.email,
        phone: driver.phone,
        verificationStatus: driver.verificationStatus,
        vehicles: driver.vehicles.map((vehicle) => ({
          id: vehicle.id,
          plateNumber: vehicle.plateNumber,
          type: vehicle.type,
          capacityKg: vehicle.capacityKg,
        })),
      }));
    } catch (error) {
      // Used to fall back to a single fabricated "Trako Preview Driver" on any read
      // failure - a dispatcher assigning a shipment during a DB hiccup could try to
      // offer it to a driver who doesn't exist.
      this.logger.error(`availableDrivers() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load available drivers. Please try again.');
    }
  }

  async listAssignments(shipmentId: string, userId?: string, role?: UserRole) {
    if (userId && role) {
      // Operations screens identify shipments by reference (TRK-...); accept either.
      const shipment = await this.prisma.shipment.findFirst({
        where: { OR: [{ id: shipmentId }, { reference: shipmentId }] },
        select: {
          id: true,
          customerId: true,
          assignments: { select: { driverId: true, vehicle: { select: { ownerId: true } } } },
        },
      });
      if (!shipment) throw new NotFoundException('Shipment not found.');
      const canView = ['ADMIN', 'DISPATCHER'].includes(role)
        || shipment.customerId === userId
        || shipment.assignments.some((assignment) => assignment.driverId === userId || assignment.vehicle?.ownerId === userId);
      if (!canView) throw new ForbiddenException('You do not have access to this shipment assignment history.');
      shipmentId = shipment.id;
    }
    // 4 Dec: the full history (every driver offered, with email and phone) is for
    // operations. It used to go to anyone linked to the load, so a driver who declined
    // it, or the owner of a truck once offered it, read every other driver's contacts.
    // Now the customer sees the driver who took the load, a driver their own offers,
    // and an owner the offers made to their trucks.
    const scope: Prisma.DriverAssignmentWhereInput =
      !userId || !role || role === 'ADMIN' || role === 'DISPATCHER' ? {}
        : role === 'DRIVER' ? { driverId: userId }
          : role === 'TRUCK_OWNER' ? { vehicle: { ownerId: userId } }
            : { status: 'ACCEPTED' };
    await this.expireStaleAssignmentOffers(shipmentId);
    try {
      const validityMinutes = await this.assignmentOfferValidityMinutes();
      const assignments = await this.prisma.driverAssignment.findMany({
        where: { shipmentId, ...scope },
        include: {
          driver: { include: { profile: true } },
          vehicle: true,
          shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
        },
        orderBy: { offeredAt: 'desc' },
      });
      return assignments.map((assignment) => this.toAssignmentRecord(assignment, validityMinutes));
    } catch (error) {
      // Used to fall back to a single fabricated OFFERED assignment (a fake driver, a
      // fake truck) on any read failure - a shipment's assignment history/offer status
      // would show made-up data instead of an error.
      this.logger.error(`listAssignments(${shipmentId}) failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load driver assignments for this shipment. Please try again.');
    }
  }

  async offerAssignment(
    shipmentId: string,
    body: { driverId?: string; vehicleId?: string },
    actorRole: UserRole,
  ) {
    if (actorRole !== 'DISPATCHER' && actorRole !== 'ADMIN' && actorRole !== 'TRUCK_OWNER') {
      throw new ForbiddenException('Only dispatchers, admins, and truck owners can assign drivers.');
    }

    await this.expireStaleAssignmentOffers(shipmentId);
    const driverId = body.driverId;
    if (!driverId) throw new BadRequestException('A driver must be selected for this assignment.');
    const { shipment, vehicle } = await this.checkAssignmentEligibility(shipmentId, driverId, body.vehicleId);
    return this.createAssignmentOffer(shipment, driverId, vehicle.id);
  }

  /**
   * Every rule a driver and truck must meet before they can be given a shipment: admin approval,
   * funded escrow, a verified active driver who is online, no other open offer on either side,
   * and a truck with current documents and room for the cargo. Dispatch offers and the job
   * board (a customer choosing a driver) both go through here, so the two can never disagree.
   * `beforePayment` is only for a driver ASKING for a load on the job board: it skips the
   * approval and escrow rules (the customer must still pay before choosing), never the driver ones.
   */
  async checkAssignmentEligibility(
    shipmentId: string,
    driverId: string,
    vehicleId?: string,
    options: { beforePayment?: boolean } = {},
  ) {
    let shipment, escrowRows, driver, activeShipmentAssignment, activeDriverAssignment, availabilityRows;
    try {
      [shipment, escrowRows, driver, activeShipmentAssignment, activeDriverAssignment, availabilityRows] = await Promise.all([
        this.prisma.shipment.findUnique({ where: { id: shipmentId } }),
        this.prisma.$queryRawUnsafe<Array<{ status: string }>>(
          'select "status"::text as "status" from "Escrow" where "shipmentId" = $1 limit 1',
          shipmentId,
        ),
        this.prisma.user.findUnique({
          where: { id: driverId },
          include: {
            profile: true,
            driverVehicles: {
              where: { isActive: true },
              include: { documents: { select: { type: true, state: true, expires: true } } },
            },
          },
        }),
        this.prisma.driverAssignment.findFirst({
          where: { shipmentId, status: { in: ['OFFERED', 'ACCEPTED'] } },
          select: { id: true, driverId: true, status: true },
        }),
        this.prisma.driverAssignment.findFirst({
          where: {
            driverId,
            status: 'OFFERED',
            shipmentId: { not: shipmentId },
            shipment: { status: { notIn: ['COMPLETED', 'CANCELLED'] } },
          },
          select: { id: true, shipmentId: true, status: true },
        }),
        this.prisma.$queryRawUnsafe<Array<{ availableForAssignments: boolean }>>(
          'select "availableForAssignments" from "SafetySettings" where "userId" = $1 limit 1',
          driverId,
        ).catch(() => []),
      ]);
    } catch (error) {
      // Used to fall back to a fabricated "OFFERED" assignment on ANY failure of these
      // reads - before even checking whether the driver/vehicle were eligible, dispatch
      // could see "Assignment offered!" when nothing was queried or written at all.
      this.logger.error(`checkAssignmentEligibility(${shipmentId}, driver ${driverId}) failed to load eligibility data: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not check assignment eligibility. Please try again.');
    }

    // Business-rule failures below must propagate as real errors. Swallowing them into a
    // fake "assignment created" response (as this used to do) would tell dispatch an
    // assignment succeeded when nothing was actually written to the database.
    if (!shipment) throw new NotFoundException('Shipment not found.');
    if (!options.beforePayment) {
      if (!shipment.adminApproved) {
        throw new BadRequestException('This shipment has not been approved by an admin yet.');
      }
      const escrow = escrowRows[0];
      if (!escrow || !['FUNDED', 'HELD', 'RELEASE_READY'].includes(escrow.status)) {
        throw new BadRequestException('Escrow must be funded before assigning a driver.');
      }
    }
    if (!driver || driver.role !== 'DRIVER' || !driver.isActive || driver.verificationStatus !== 'VERIFIED') {
      throw new BadRequestException('Only KYC-approved active drivers can receive shipment assignments.');
    }
    if (availabilityRows[0]?.availableForAssignments === false) {
      throw new BadRequestException('This driver is offline and is not accepting new shipment offers.');
    }
    if (activeShipmentAssignment) {
      throw new BadRequestException(
        activeShipmentAssignment.status === 'ACCEPTED'
          ? 'This shipment already has an accepted driver.'
          : 'This shipment already has a driver offer awaiting response.',
      );
    }
    if (activeDriverAssignment) {
      throw new BadRequestException('This driver already has another shipment offer awaiting response.');
    }
    const cargoWeightKg = Math.max(0, Number(shipment.cargoWeightKg ?? 0));
    const cargoVolumeM3 = Math.max(0, Number(shipment.cargoVolumeM3 ?? 0));
    const eligibleVehicles = [...driver.driverVehicles]
      .filter((vehicle) => !cargoWeightKg || (vehicle.capacityKg ?? 0) >= cargoWeightKg)
      .filter((vehicle) => !cargoVolumeM3 || (vehicle.capacityM3 ?? 0) >= cargoVolumeM3)
      .sort((left, right) => (left.capacityKg ?? 0) - (right.capacityKg ?? 0));
    const selectedVehicle = vehicleId
      ? driver.driverVehicles.find((vehicle) => vehicle.id === vehicleId)
      : eligibleVehicles[0];
    if (!selectedVehicle) {
      throw new BadRequestException('This driver has no active truck available for the shipment.');
    }
    if (cargoWeightKg && (selectedVehicle.capacityKg ?? 0) < cargoWeightKg) {
      throw new BadRequestException('The selected truck does not have enough capacity for this cargo.');
    }
    if (cargoVolumeM3 && (selectedVehicle.capacityM3 ?? 0) < cargoVolumeM3) {
      throw new BadRequestException('The selected truck does not have enough physical space for this cargo.');
    }
    if (!this.isVehicleAssignmentReady(selectedVehicle)) {
      throw new BadRequestException('The selected truck cannot receive loads until registration, insurance, and roadworthiness documents are verified and current.');
    }
    return { shipment, vehicle: selectedVehicle };
  }

  private async createAssignmentOffer(shipment: Shipment, driverId: string, vehicleId: string) {
    const shipmentId = shipment.id;
    const assignment = await this.prisma.driverAssignment.create({
      data: {
        shipmentId,
        driverId,
        vehicleId,
        status: 'OFFERED',
      },
      include: {
        driver: { include: { profile: true } },
        vehicle: true,
        shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
      },
    }).catch((error: unknown) => {
      // Another matching run offered this shipment first (one-open-offer index,
      // prisma/manual-sql/20261026_one_open_offer_per_shipment.sql).
      if (this.isUniqueViolation(error)) {
        throw new BadRequestException('This shipment already has a driver offer awaiting response.');
      }
      throw error;
    });

    const handover = CARGO_ON_BOARD.includes(shipment.status);
    const offeredStatus: ShipmentStatus = handover ? shipment.status : 'DRIVER_ASSIGNED';
    await this.prisma.shipment.update({
      where: { id: shipmentId },
      data: {
        status: offeredStatus,
        timeline: {
          create: {
            status: offeredStatus,
            note: handover ? 'Handover offer sent to a new driver.' : 'Driver assignment offer sent.',
          },
        },
      },
    });

    await this.notifications.create({
      userId: driverId,
      role: 'DRIVER',
      title: 'New shipment offer',
      body: 'A dispatcher sent you a shipment assignment offer.',
      templateKey: 'notifyTpl.driverNewOffer',
      vars: { reference: shipment.reference },
      tone: 'INFO',
      entity: 'DriverAssignment',
      entityId: assignment.id,
      actionUrl: `/driver/load-offer?assignmentId=${assignment.id}`,
      preferenceKey: 'driverOffers',
    });

    return this.toAssignmentRecord(assignment, await this.assignmentOfferValidityMinutes());
  }

  async offerBestEligibleDriver(shipmentId: string, actorRole: UserRole) {
    if (actorRole !== 'DISPATCHER' && actorRole !== 'ADMIN') {
      throw new ForbiddenException('Only dispatchers and admins can start automatic driver matching.');
    }

    await this.expireStaleAssignmentOffers(shipmentId);
    const assignment = await this.offerNextEligibleDriver(shipmentId);
    if (!assignment) {
      const persistedOffer = await this.prisma.driverAssignment.findFirst({
        where: { shipmentId, status: 'OFFERED' },
        include: {
          driver: { include: { profile: true } },
          vehicle: true,
          shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
        },
        orderBy: { offeredAt: 'desc' },
      }).catch(() => null);
      if (persistedOffer) return this.toAssignmentRecord(persistedOffer);
    }
    if (!assignment) {
      throw new BadRequestException(
        'No eligible driver and verified truck are currently available. Check KYC, vehicle documents, capacity, availability, and active offers.',
      );
    }
    return assignment;
  }

  async respondToAssignment(assignmentId: string, driverId: string, action: 'ACCEPT' | 'REJECT') {
    const status: AssignmentStatus = action === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED';
    let shipmentStatus: ShipmentStatus = 'DRIVER_EN_ROUTE';

    try {
      const assignment = await this.prisma.driverAssignment.findUnique({
        where: { id: assignmentId },
        include: { shipment: true },
      });
      if (!assignment) throw new NotFoundException('Assignment not found.');
      if (assignment.driverId !== driverId) throw new ForbiddenException('This assignment belongs to another driver.');
      if (assignment.status !== 'OFFERED') throw new BadRequestException('This assignment has already been handled.');
      if (action === 'REJECT') shipmentStatus = await this.awaitingDriverStatus(assignment.shipmentId);
      // A handover of cargo already on board keeps the trip where it is.
      const handover = CARGO_ON_BOARD.includes(assignment.shipment.status);
      if (handover) shipmentStatus = assignment.shipment.status;

      if (action === 'ACCEPT') {
        const activeTrip = await this.prisma.driverAssignment.findFirst({
          where: {
            driverId,
            status: 'ACCEPTED',
            shipmentId: { not: assignment.shipmentId },
            shipment: { status: { notIn: ['DELIVERED', 'COMPLETED', 'CANCELLED'] } },
          },
          select: { shipment: { select: { reference: true } } },
        });
        if (activeTrip) {
          throw new BadRequestException(
            `Complete ${activeTrip.shipment.reference} before accepting this queued load. You can still message the customer or negotiate the price.`,
          );
        }
      }

      const validityMinutes = await this.assignmentOfferValidityMinutes();
      const expiresAt = this.assignmentExpiresAt(assignment.offeredAt, validityMinutes);
      if (expiresAt.getTime() <= Date.now()) {
        await this.expireAssignment(assignment.id, assignment.shipmentId, assignment.shipment.customerId, assignment.driverId);
        throw new BadRequestException('This load offer has expired. Dispatch will send the shipment to another eligible driver.');
      }

      const claimed = await this.prisma.driverAssignment.updateMany({
        where: { id: assignmentId, driverId, status: 'OFFERED' },
        data: {
          status,
          acceptedAt: action === 'ACCEPT' ? new Date() : undefined,
          rejectedAt: action === 'REJECT' ? new Date() : undefined,
        },
      });
      if (!claimed.count) throw new BadRequestException('This assignment was already handled by another action.');

      await this.prisma.shipment.update({
        where: { id: assignment.shipmentId },
        data: {
          status: shipmentStatus,
          timeline: {
            create: {
              status: shipmentStatus,
              note: handover
                ? (action === 'ACCEPT' ? 'New driver accepted the cargo handover.' : 'Driver declined the cargo handover.')
                : action === 'ACCEPT' ? 'Driver accepted the shipment.' : 'Driver rejected the shipment.',
            },
          },
        },
      });
      const updated = await this.prisma.driverAssignment.findUnique({
        where: { id: assignmentId },
        include: {
          driver: { include: { profile: true } },
          vehicle: true,
          shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
        },
      });
      if (!updated) throw new InternalServerErrorException('The assignment changed but could not be reloaded.');

      await this.notifications.create({
        userId: updated.shipment.customerId,
        title: action === 'ACCEPT' ? 'Driver accepted shipment' : 'Driver rejected shipment',
        body:
          action === 'ACCEPT'
            ? 'Your driver accepted the shipment and is heading to pickup.'
            : 'The driver rejected the shipment. Dispatch will assign another driver.',
        templateKey: action === 'ACCEPT' ? 'notifyTpl.customerDriverAccepted' : undefined,
        vars: { reference: updated.shipment.reference },
        tone: action === 'ACCEPT' ? 'SUCCESS' : 'WARNING',
        entity: 'Shipment',
        entityId: updated.shipmentId,
        actionUrl: `/customer/shipment/${updated.shipmentId}`,
        preferenceKey: 'driverOffers',
      });

      const nextAssignment = action === 'REJECT'
        ? await this.offerNextEligibleDriver(updated.shipmentId, [updated.driverId])
        : null;
      if (action === 'REJECT' && !nextAssignment) await this.notifyNoDriverAvailable(updated.shipmentId);
      return {
        ...this.toAssignmentRecord(updated, validityMinutes),
        nextAssignment,
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`respondToAssignment(${assignmentId}) failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new InternalServerErrorException('Could not update this driver assignment. Please try again.');
    }
  }

  // A driver's counteroffer on an open load. This never moves money by itself - escrow
  // is already funded (at the original quote) by the time a driver ever sees an OFFERED
  // assignment, so "accepting" a counteroffer below the funded amount only updates the
  // quote the driver will be paid against; any refund of the difference to the customer
  // remains a separate, explicit admin action via the existing escrow refund tool. A
  // counteroffer above the funded amount can never be accepted here - that needs a fresh
  // quote and a new customer payment, not a silent price bump on an already-paid escrow.
  async proposeCounterOffer(assignmentId: string, driverId: string, proposedKobo: unknown, proposedNote: unknown) {
    // Whole kobo within the Int column, and a bounded note (27 Nov).
    const amountKobo = koboAmount(proposedKobo, 'proposed amount');
    const note = optionalText(proposedNote, { label: 'Note', max: 500 }) ?? undefined;
    try {
      const assignment = await this.prisma.driverAssignment.findUnique({
        where: { id: assignmentId },
        include: { shipment: true },
      });
      if (!assignment) throw new NotFoundException('Assignment not found.');
      if (assignment.driverId !== driverId) throw new ForbiddenException('This assignment belongs to another driver.');
      if (assignment.status !== 'OFFERED') throw new BadRequestException('This load offer is no longer open.');

      const updated = await this.prisma.driverAssignment.update({
        where: { id: assignmentId },
        data: { proposedPriceKobo: Math.round(amountKobo), proposedNote: note?.trim() || null, proposedAt: new Date() },
        include: {
          driver: { include: { profile: true } },
          vehicle: true,
          shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
        },
      });

      await this.updateShipmentTimeline(
        assignment.shipmentId,
        assignment.shipment.status,
        `Driver proposed ${this.formatMoney(amountKobo)}${note?.trim() ? `: ${note.trim()}` : '.'}`,
      );
      await this.notifications.create({
        userId: assignment.shipment.customerId,
        title: 'Driver proposed a different price',
        body: `Your matched driver proposed ${this.formatMoney(amountKobo)} for this shipment. Dispatch will review it.`,
        tone: 'INFO',
        entity: 'Shipment',
        entityId: assignment.shipmentId,
        actionUrl: `/customer/shipment/${assignment.shipmentId}`,
        preferenceKey: 'driverOffers',
      }).catch(() => null);

      const validityMinutes = await this.assignmentOfferValidityMinutes();
      return this.toAssignmentRecord(updated, validityMinutes);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`proposeCounterOffer(${assignmentId}) failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new InternalServerErrorException('Could not submit this counteroffer. Please try again.');
    }
  }

  async respondToCounterOffer(assignmentId: string, actorRole: UserRole, decision: 'ACCEPT' | 'REJECT') {
    if (actorRole !== 'ADMIN' && actorRole !== 'DISPATCHER') {
      throw new ForbiddenException('Only dispatch or an admin can respond to a driver counteroffer.');
    }
    try {
      const assignment = await this.prisma.driverAssignment.findUnique({
        where: { id: assignmentId },
        include: { shipment: { include: { escrow: true } } },
      });
      if (!assignment) throw new NotFoundException('Assignment not found.');
      if (assignment.proposedPriceKobo == null) throw new BadRequestException('This assignment has no pending counteroffer.');

      const proposedKobo = assignment.proposedPriceKobo;
      if (decision === 'ACCEPT') {
        const fundedKobo = assignment.shipment.escrow?.amount ?? 0;
        if (proposedKobo > fundedKobo) {
          throw new BadRequestException(
            `Escrow is funded for ${this.formatMoney(fundedKobo)}. A higher price cannot be accepted without additional customer payment - decline this counteroffer or cancel and re-quote the shipment.`,
          );
        }
        await this.prisma.shipment.update({
          where: { id: assignment.shipmentId },
          data: {
            quotedPriceKobo: proposedKobo,
            timeline: { create: { status: assignment.shipment.status, note: `Dispatch accepted the driver's proposed ${this.formatMoney(proposedKobo)}.` } },
          },
        });
      } else {
        await this.updateShipmentTimeline(
          assignment.shipmentId,
          assignment.shipment.status,
          'Dispatch declined the driver’s proposed price. The original quote stands.',
        );
      }

      const updated = await this.prisma.driverAssignment.update({
        where: { id: assignmentId },
        data: { proposedPriceKobo: null, proposedNote: null, proposedAt: null },
        include: {
          driver: { include: { profile: true } },
          vehicle: true,
          shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
        },
      });

      await this.notifications.create({
        userId: assignment.driverId,
        title: decision === 'ACCEPT' ? 'Your proposed price was accepted' : 'Your proposed price was declined',
        body:
          decision === 'ACCEPT'
            ? `Dispatch accepted ${this.formatMoney(proposedKobo)} for this load.`
            : 'Dispatch kept the original quote for this load.',
        tone: decision === 'ACCEPT' ? 'SUCCESS' : 'WARNING',
        entity: 'Shipment',
        entityId: assignment.shipmentId,
        actionUrl: `/driver/load-offer?assignmentId=${assignment.id}`,
        preferenceKey: 'driverOffers',
      }).catch(() => null);

      const validityMinutes = await this.assignmentOfferValidityMinutes();
      return this.toAssignmentRecord(updated, validityMinutes);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`respondToCounterOffer(${assignmentId}) failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new InternalServerErrorException('Could not respond to this counteroffer. Please try again.');
    }
  }

  async cancelAssignment(assignmentId: string, actorId: string, actorRole: UserRole, note?: string) {
    if (!['ADMIN', 'DISPATCHER'].includes(actorRole)) {
      throw new ForbiddenException('Only platform operations can cancel a driver offer.');
    }

    const assignment = await this.prisma.driverAssignment.findUnique({
      where: { id: assignmentId },
      include: { shipment: true, driver: { include: { profile: true } }, vehicle: true },
    });
    if (!assignment) throw new NotFoundException('Assignment not found.');
    // Operations can withdraw a pending offer, or take an accepted driver off the job
    // until the cargo is picked up (breakdown, driver unreachable). After pickup the cargo
    // is on that truck, so a handover is an operational decision outside this action.
    const releasingAcceptedJob = assignment.status === 'ACCEPTED';
    const handover = releasingAcceptedJob && CARGO_ON_BOARD.includes(assignment.shipment.status);
    const reason = optionalText(note, { label: 'Reason', max: 1000 }) ?? '';
    if (releasingAcceptedJob && !RELEASABLE_BEFORE_PICKUP.includes(assignment.shipment.status) && !handover) {
      throw new BadRequestException('This trip has already been delivered, so the driver cannot be replaced.');
    }
    if (handover) {
      if (actorRole !== 'ADMIN') {
        throw new ForbiddenException('The cargo is already on the truck. Only an admin can hand it over to another driver.');
      }
      if (reason.length < 10) {
        throw new BadRequestException('Write the reason for handing the cargo over to another driver.');
      }
    }
    if (assignment.status !== 'OFFERED' && !releasingAcceptedJob) {
      throw new BadRequestException('Only a pending offer, or a job whose cargo has not been picked up, can be withdrawn.');
    }

    const claimed = await this.prisma.driverAssignment.updateMany({
      where: { id: assignmentId, status: assignment.status },
      data: {
        status: 'CANCELLED',
        rejectedAt: new Date(),
      },
    });
    if (!claimed.count) throw new BadRequestException('This assignment was already handled by another action.');

    const awaitingDriver = handover ? assignment.shipment.status : await this.awaitingDriverStatus(assignment.shipmentId);
    await this.prisma.shipment.update({
      where: { id: assignment.shipmentId },
      data: {
        status: awaitingDriver,
        timeline: {
          create: {
            status: awaitingDriver,
            note: handover
              ? `Cargo handover started by admin: ${reason}`
              : releasingAcceptedJob
              ? `Driver taken off the job before pickup by ${actorRole.toLowerCase()} operations. Reassignment started.`
              : `Driver offer withdrawn by ${actorRole.toLowerCase()} operations. Reassignment started.`,
          },
        },
      },
    });
    const updated = await this.prisma.driverAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        driver: { include: { profile: true } },
        vehicle: true,
        shipment: { include: { timeline: { orderBy: { createdAt: 'asc' } } } },
      },
    });
    if (!updated) throw new InternalServerErrorException('The assignment changed but could not be reloaded.');

    await Promise.all([
      this.notifications.create({
        userId: updated.driverId,
        role: 'DRIVER',
        title: releasingAcceptedJob ? 'Removed from shipment' : 'Shipment offer withdrawn',
        body: handover
          ? `Trako operations is handing this cargo over to another driver: ${reason}. Operations will contact you about the handover. Location sharing for this shipment has stopped.`
          : releasingAcceptedJob
          ? 'Trako operations reassigned this shipment before pickup. You no longer need to collect it, and location sharing for it has stopped.'
          : 'Trako operations withdrew this offer. It is no longer available to accept.',
        tone: 'WARNING',
        entity: 'DriverAssignment',
        entityId: updated.id,
        actionUrl: '/driver/jobs',
        preferenceKey: 'driverOffers',
      }).catch(() => null),
      this.notifications.create({
        userId: updated.shipment.customerId,
        title: handover ? 'Your cargo is moving to a new driver' : 'Driver reassignment started',
        body: handover
          ? `Operations is handing your cargo over to another driver: ${reason}. Your payment stays held, and you can follow the new truck once the handover is done.`
          : releasingAcceptedJob
          ? 'Operations is assigning a new driver to your shipment. Your payment stays held.'
          : 'Operations withdrew the previous offer and is selecting another eligible driver.',
        tone: 'INFO',
        entity: 'Shipment',
        entityId: updated.shipmentId,
        actionUrl: `/customer/shipment/${updated.shipmentId}`,
        preferenceKey: 'driverOffers',
      }).catch(() => null),
      this.prisma.auditLog.create({
        data: {
          actorId,
          action: 'DRIVER_ASSIGNMENT_CANCELLED',
          entity: 'DriverAssignment',
          entityId: updated.id,
          metadata: { shipmentId: updated.shipmentId, driverId: updated.driverId, handover, reason: reason || null },
        },
      }).catch(() => null),
    ]);

    const nextAssignment = await this.offerNextEligibleDriver(updated.shipmentId, [updated.driverId]);
    return {
      ...this.toAssignmentRecord(updated, await this.assignmentOfferValidityMinutes()),
      nextAssignment,
    };
  }

  async expireStaleAssignmentOffers(shipmentId?: string) {
    const validityMinutes = await this.assignmentOfferValidityMinutes();
    const cutoff = new Date(Date.now() - validityMinutes * 60_000);

    try {
      const stale = await this.prisma.driverAssignment.findMany({
        where: {
          status: 'OFFERED',
          offeredAt: { lte: cutoff },
          ...(shipmentId ? { shipmentId } : {}),
        },
        include: { shipment: true },
        orderBy: { offeredAt: 'asc' },
        take: 100,
      });

      let expiredCount = 0;
      for (const assignment of stale) {
        const activeTrip = await this.prisma.driverAssignment.findFirst({
          where: {
            driverId: assignment.driverId,
            status: 'ACCEPTED',
            shipmentId: { not: assignment.shipmentId },
            shipment: { status: { notIn: ['DELIVERED', 'COMPLETED', 'CANCELLED'] } },
          },
          select: { id: true },
        });
        if (activeTrip) continue;
        if (await this.expireAssignment(assignment.id, assignment.shipmentId, assignment.shipment.customerId, assignment.driverId)) {
          expiredCount += 1;
        }
      }

      return { expiredCount, validityMinutes };
    } catch (error) {
      this.logger.error(`expireStaleAssignmentOffers() failed: ${error instanceof Error ? error.message : String(error)}`);
      return { expiredCount: 0, validityMinutes };
    }
  }

  private async expireAssignment(assignmentId: string, shipmentId: string, customerId: string, driverId: string) {
    const updated = await this.prisma.driverAssignment.updateMany({
      where: { id: assignmentId, status: 'OFFERED' },
      data: { status: 'EXPIRED', rejectedAt: new Date() },
    });
    if (!updated.count) return false;

    const activeAssignment = await this.prisma.driverAssignment.findFirst({
      where: { shipmentId, status: { in: ['OFFERED', 'ACCEPTED'] } },
      select: { id: true },
    });
    const current = await this.prisma.shipment.findUnique({ where: { id: shipmentId }, select: { status: true } }).catch(() => null);
    if (!activeAssignment && current && CARGO_ON_BOARD.includes(current.status)) {
      await this.prisma.shipment.update({
        where: { id: shipmentId },
        data: { timeline: { create: { status: current.status, note: 'Handover offer expired. Operations must choose another driver.' } } },
      });
    } else if (!activeAssignment) {
      const awaitingDriver = await this.awaitingDriverStatus(shipmentId);
      await this.prisma.shipment.update({
        where: { id: shipmentId },
        data: {
          status: awaitingDriver,
          timeline: {
            create: {
              status: awaitingDriver,
              note: 'Driver offer expired. Shipment returned to dispatch for the next eligible driver.',
            },
          },
        },
      });
    }

    await this.notifications.create({
      userId: customerId,
      title: 'Driver offer expired',
      body: 'Dispatch is selecting the next eligible driver for your shipment.',
      tone: 'WARNING',
      entity: 'Shipment',
      entityId: shipmentId,
      actionUrl: `/customer/shipment/${shipmentId}`,
      preferenceKey: 'driverOffers',
    }).catch(() => null);
    const next = await this.offerNextEligibleDriver(shipmentId, [driverId]);
    if (!next && !activeAssignment) await this.notifyNoDriverAvailable(shipmentId);
    return true;
  }

  private async offerNextEligibleDriver(shipmentId: string, excludedDriverIds: string[] = []) {
    try {
      const [shipment, previousAssignments, candidates, unavailableDrivers] = await Promise.all([
        this.prisma.shipment.findUnique({
          where: { id: shipmentId },
          select: {
            cargoWeightKg: true, cargoVolumeM3: true, pickupLatitude: true, pickupLongitude: true,
            customer: { select: { email: true } },
          },
        }),
        // A driver who declined or let the offer lapse is not asked again for this load,
        // so the offer works through the list and reaches operations instead of looping.
        this.prisma.driverAssignment.findMany({
          where: { shipmentId, status: { in: ['REJECTED', 'EXPIRED'] } },
          select: { driverId: true },
        }),
        this.prisma.user.findMany({
          where: { role: 'DRIVER', isActive: true, verificationStatus: 'VERIFIED' },
          include: {
            driverVehicles: {
              where: { isActive: true },
              include: { documents: { select: { type: true, state: true, expires: true } } },
            },
            driverAssignments: {
              select: {
                status: true,
                shipment: { select: { status: true, destinationLatitude: true, destinationLongitude: true } },
              },
              orderBy: { offeredAt: 'desc' },
              take: 100,
            },
            driverReviews: { select: { rating: true }, take: 100 },
          },
          take: 100,
        }),
        this.prisma.$queryRawUnsafe<Array<{
          userId: string;
          availableForAssignments: boolean;
          lastKnownLatitude: number | null;
          lastKnownLongitude: number | null;
          locationUpdatedAt: Date | string | null;
        }>>(
          `select "userId", "availableForAssignments", "lastKnownLatitude", "lastKnownLongitude", "locationUpdatedAt"
           from "SafetySettings"`,
        ).catch(() => []),
      ]);
      if (!shipment) return null;

      const excluded = new Set([
        ...previousAssignments.map((assignment) => assignment.driverId),
        ...excludedDriverIds,
      ]);
      const availabilityByDriver = new Map(unavailableDrivers.map((driver) => [driver.userId, driver]));
      const reviewerLoad = isStoreReviewerAccount(shipment.customer?.email);
      const cargoWeightKg = Math.max(0, Number(shipment.cargoWeightKg ?? 0));
      const cargoVolumeM3 = Math.max(0, Number(shipment.cargoVolumeM3 ?? 0));
      const ranked = candidates
        .filter((driver) => !excluded.has(driver.id) && availabilityByDriver.get(driver.id)?.availableForAssignments !== false)
        // Sandbox (store review and closed-test) loads stay among sandbox drivers both ways: a real
        // customer's load never waits on a test account, and a real driver is never offered a
        // load paid with Paystack test money.
        .filter((driver) => isStoreReviewerAccount(driver.email) === reviewerLoad)
        .map((driver) => {
          const vehicle = [...driver.driverVehicles]
            .filter((candidate) => this.isVehicleAssignmentReady(candidate))
            .filter((candidate) => !cargoWeightKg || (candidate.capacityKg ?? 0) >= cargoWeightKg)
            .filter((candidate) => !cargoVolumeM3 || (candidate.capacityM3 ?? 0) >= cargoVolumeM3)
            .sort((left, right) => (left.capacityKg ?? 0) - (right.capacityKg ?? 0))[0];
          const availability = availabilityByDriver.get(driver.id);
          const pickupDistanceKm = this.pickupDistanceKm(
            availability?.lastKnownLatitude,
            availability?.lastKnownLongitude,
            availability?.locationUpdatedAt,
            shipment.pickupLatitude,
            shipment.pickupLongitude,
          );
          const pendingOffers = driver.driverAssignments.filter((assignment) =>
            assignment.status === 'OFFERED'
            && !['COMPLETED', 'CANCELLED'].includes(assignment.shipment.status),
          ).length;
          const acceptedTripRows = driver.driverAssignments.filter((assignment) =>
            assignment.status === 'ACCEPTED'
            && !['DELIVERED', 'COMPLETED', 'CANCELLED'].includes(assignment.shipment.status),
          );
          const acceptedTrips = acceptedTripRows.length;
          // A driver on a trip starts this load from where that trip ends, not from where they
          // are now: measure from the trip's destination (a return load when it is close). Their
          // live position is only the fallback when the trip has no map position.
          const returnDistanceKm = returnLoadDistanceKm(acceptedTripRows[0]?.shipment, shipment);
          const startDistanceKm = acceptedTrips > 0 && returnDistanceKm !== null ? returnDistanceKm : pickupDistanceKm;
          const completedTrips = driver.driverAssignments.filter((assignment) => assignment.shipment.status === 'COMPLETED').length;
          const reviews = driver.driverReviews ?? [];
          const averageRating = reviews.length
            ? reviews.reduce((total, review) => total + review.rating, 0) / reviews.length
            : null;
          const capacityKg = vehicle?.capacityKg ?? cargoWeightKg;
          const capacityM3 = vehicle?.capacityM3 ?? cargoVolumeM3;
          const weightUtilization = capacityKg > 0 ? cargoWeightKg / capacityKg : 0;
          const volumeUtilization = capacityM3 > 0 ? cargoVolumeM3 / capacityM3 : 0;
          const spareRatio = Math.max(0, 1 - Math.max(weightUtilization, volumeUtilization));
          const capacityScore = Math.round(35 - Math.min(spareRatio * 12, 12));
          const ratingScore = averageRating === null ? 9 : Math.round((Math.min(5, averageRating) / 5) * 15);
          const experienceScore = Math.min(10, completedTrips * 2);
          const proximityScore = startDistanceKm === null
            ? 5
            : startDistanceKm <= 10
              ? 15
              : startDistanceKm <= 25
                ? 12
                : startDistanceKm <= 50
                  ? 9
                  : startDistanceKm <= 100
                    ? 5
                    : 1;
          const score = capacityScore + Math.max(5, 20 - acceptedTrips * 15) + ratingScore + experienceScore + 5 + proximityScore;
          return { driver, vehicle, pendingOffers, acceptedTrips, pickupDistanceKm: startDistanceKm, score };
        })
        .filter((candidate) => Boolean(candidate.vehicle) && candidate.pendingOffers === 0)
        .sort((left, right) => {
          if (left.acceptedTrips !== right.acceptedTrips) return left.acceptedTrips - right.acceptedTrips;
          // Like ride-hailing: a free driver near the pickup goes first, however strong a
          // distant driver's rating or experience; the score orders drivers within each group.
          const leftNearby = left.pickupDistanceKm !== null && left.pickupDistanceKm <= NEARBY_PICKUP_KM;
          const rightNearby = right.pickupDistanceKm !== null && right.pickupDistanceKm <= NEARBY_PICKUP_KM;
          if (leftNearby !== rightNearby) return leftNearby ? -1 : 1;
          if (left.score !== right.score) return right.score - left.score;
          const leftDistance = left.pickupDistanceKm ?? Number.POSITIVE_INFINITY;
          const rightDistance = right.pickupDistanceKm ?? Number.POSITIVE_INFINITY;
          return leftDistance - rightDistance;
        });
      const next = ranked[0];
      if (!next?.vehicle) return null;

      return await this.offerAssignment(
        shipmentId,
        { driverId: next.driver.id, vehicleId: next.vehicle.id },
        'DISPATCHER',
      );
    } catch (error) {
      this.logger.error(`offerNextEligibleDriver(${shipmentId}) failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private pickupDistanceKm(
    driverLatitude: number | null | undefined,
    driverLongitude: number | null | undefined,
    locationUpdatedAt: Date | string | null | undefined,
    pickupLatitude: number | null,
    pickupLongitude: number | null,
  ) {
    const values = [driverLatitude, driverLongitude, pickupLatitude, pickupLongitude];
    if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
    const updatedAt = locationUpdatedAt ? new Date(locationUpdatedAt).getTime() : 0;
    if (!updatedAt || Date.now() - updatedAt > 2 * 60 * 60 * 1000) return null;

    const radians = (degrees: number) => (degrees * Math.PI) / 180;
    const latitudeDelta = radians(pickupLatitude! - driverLatitude!);
    const longitudeDelta = radians(pickupLongitude! - driverLongitude!);
    const originLatitude = radians(driverLatitude!);
    const destinationLatitude = radians(pickupLatitude!);
    const haversine = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(originLatitude) * Math.cos(destinationLatitude) * Math.sin(longitudeDelta / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  }

  isVehicleAssignmentReady(vehicle: { documents?: Array<{ type: string; state: string; expires: Date | string | null }> }) {
    const required = ['REGISTRATION', 'INSURANCE', 'ROADWORTHINESS'];
    const now = Date.now();
    const documents = vehicle.documents ?? [];
    return required.every((type) => documents.some((document) =>
      document.type === type
      && document.state === 'VERIFIED'
      && (!document.expires || new Date(document.expires).getTime() > now),
    ));
  }

  private async assignmentOfferValidityMinutes() {
    const setting = await this.prisma.platformSetting.findUnique({ where: { key: 'driverOfferValidityMinutes' } }).catch(() => null);
    const value = Number(setting?.value ?? this.defaultAssignmentOfferMinutes);
    return Number.isFinite(value) && value >= 5 && value <= 120 ? Math.round(value) : this.defaultAssignmentOfferMinutes;
  }

  private assignmentExpiresAt(offeredAt: Date | string, validityMinutes: number) {
    return new Date(new Date(offeredAt).getTime() + validityMinutes * 60_000);
  }

  private async activateQueuedOffers(driverIds: string[], completedShipmentId: string) {
    const uniqueDriverIds = [...new Set(driverIds)];
    if (!uniqueDriverIds.length) return;
    await this.prisma.driverAssignment.updateMany({
      where: {
        driverId: { in: uniqueDriverIds },
        shipmentId: { not: completedShipmentId },
        status: 'OFFERED',
      },
      data: { offeredAt: new Date() },
    });
  }

  async addTimelineEvent(shipmentId: string, userId: string, role: UserRole, event: Record<string, unknown>) {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { assignments: true },
    }).catch(() => null);
    if (!shipment) throw new NotFoundException('Shipment not found.');

    const isOwner = shipment.customerId === userId;
    const isAssignedDriver = shipment.assignments.some((assignment) => assignment.driverId === userId && assignment.status === 'ACCEPTED');
    const isOperations = role === 'ADMIN' || role === 'DISPATCHER';
    if (!isOwner && !isAssignedDriver && !isOperations) {
      throw new ForbiddenException('You do not have access to this shipment.');
    }

    // This used to fall back to a fabricated timeline entry - claiming the shipment had
    // advanced to nextStatus - on ANY failure of either the timeline insert or the
    // shipment status update. This is the actual mechanism shipments progress through
    // their whole trip lifecycle (pickup, in transit, arrived, delivered): the UI could
    // show "delivered" while the real shipment row silently stayed at its old status,
    // desyncing everything downstream that reads the real status (escrow release checks,
    // dispatcher views, notifications) from what the customer/driver were shown.
    const nextStatus = String(event.status ?? shipment.status ?? 'IN_TRANSIT');
    this.assertValidTransition(shipment.status, nextStatus as ShipmentStatus, role, {
      isOwner, isAssignedDriver, isOperations,
    });
    let rows: { id: string; status: string; note: string | null; createdAt: Date }[];
    try {
      rows = await this.prisma.$queryRawUnsafe(
        `insert into "ShipmentTimeline" ("id", "shipmentId", "status", "note")
         values ($1, $2, cast($3 as "ShipmentStatus"), $4)
         returning "id", "status"::text as "status", "note", "createdAt"`,
        // "id" has no database-level default (Prisma's @default(cuid()) is client-side
        // only) - this raw insert must generate its own, or a manually-added timeline
        // note silently never gets saved even though the shipment's status still flips.
        `tl_${randomUUID().replace(/-/g, '')}`,
        shipmentId,
        nextStatus,
        optionalText(event.note, { label: 'Note', max: 1000 }) ?? optionalText(event.label, { label: 'Label', max: 200 }) ?? 'Shipment updated',
      );

      await this.prisma.$executeRawUnsafe(
        `update "Shipment"
         set "status" = cast($2 as "ShipmentStatus"),
             "updatedAt" = current_timestamp
         where "id" = $1`,
        shipmentId,
        nextStatus,
      );
      if (['COMPLETED', 'CANCELLED'].includes(nextStatus)) {
        await this.activateQueuedOffers(
          shipment.assignments.filter((assignment) => assignment.status === 'ACCEPTED').map((assignment) => assignment.driverId),
          shipment.id,
        );
      }
    } catch (error) {
      throw internalError(`Could not update this shipment's status.`, error);
    }

    if (!rows[0]) throw new InternalServerErrorException('Could not update this shipment\'s status. Please try again.');
    return this.toTimelineRecord(rows[0]);
  }

  // This used to fall back to a fabricated escrow record - amount 240000, status
  // 'HELD' - whenever no Escrow row existed yet (i.e. on every fresh shipment, before
  // the customer had paid anything) OR the query genuinely failed. The escrow payment
  // screen reads that fake "HELD" status as already-funded: it disables the "Pay & hold
  // in escrow" button and shows "Escrow funded" to a customer who had not paid a thing.
  // Real absence (or a real infra failure) must surface as a real 404/500, which the
  // frontend already handles correctly by treating the escrow as not-yet-created.
  async getEscrow(shipmentId: string) {
    const row = await this.findEscrowOrThrow(shipmentId);
    return this.toEscrowRecord(row);
  }

  // Funded shipments awaiting admin sign-off before dispatch can assign a driver.
  async pendingReview() {
    const shipments = await this.prisma.shipment.findMany({
      where: {
        adminApproved: false,
        escrow: { is: { status: { in: ['FUNDED', 'HELD', 'RELEASE_READY'] } } },
        status: { notIn: ['CANCELLED', 'COMPLETED'] },
      },
      include: { escrow: true, timeline: { orderBy: { createdAt: 'asc' } } },
      orderBy: { updatedAt: 'desc' },
      take: 100,
    });
    return shipments.map((shipment) => this.toShipmentRecord(shipment, { escrow: shipment.escrow }));
  }

  async approveShipment(shipmentId: string, reviewerId: string, actorRole: UserRole) {
    if (actorRole !== 'ADMIN') {
      throw new ForbiddenException('Only an admin can approve a funded shipment for dispatch.');
    }

    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { escrow: true, timeline: { orderBy: { createdAt: 'asc' } } },
    }).catch(() => null);
    if (!shipment) throw new NotFoundException('Shipment not found.');
    if (!shipment.escrow || !['FUNDED', 'HELD', 'RELEASE_READY'].includes(shipment.escrow.status)) {
      throw new BadRequestException('Paystack payment must be verified and escrow funded before approval.');
    }
    if (shipment.adminApproved) return this.toShipmentRecord(shipment, { escrow: shipment.escrow });

    const reconciledStatus = ['DRAFT', 'QUOTED', 'PENDING_PAYMENT'].includes(shipment.status)
      ? 'ESCROW_FUNDED'
      : shipment.status;
    const updated = await this.prisma.shipment.update({
      where: { id: shipmentId },
      data: {
        status: reconciledStatus,
        adminApproved: true,
        adminApprovedAt: new Date(),
        adminApprovedById: reviewerId,
        timeline: {
          create: { status: reconciledStatus, note: 'Approved by platform operations - ready for driver matching.' },
        },
      },
      include: { timeline: { orderBy: { createdAt: 'asc' } } },
    });

    await this.notifications.create({
      role: 'DISPATCHER',
      title: 'Shipment approved',
      body: `${shipment.reference} was approved and is ready for driver assignment.`,
      templateKey: 'notifyTpl.dispatcherShipmentApproved',
      vars: { reference: shipment.reference },
      tone: 'SUCCESS',
      entity: 'Shipment',
      entityId: shipmentId,
      actionUrl: '/dispatcher/assignment',
      preferenceKey: 'driverOffers',
    });

    // Job board first: free drivers are told and can ask for the load; the dispatch sweep offers
    // it to the nearest driver once the board time has passed. With the board set to 0 minutes,
    // matching starts the moment the shipment is cleared. Approval never fails because of either.
    const assignedHeldDriver = await Promise.resolve(this.assignReservedDriver?.(shipmentId)).catch((error: unknown) => {
      this.logger.error(`Assigning the held driver for ${shipmentId} failed: ${this.errorMessage(error)}`);
      return false;
    });
    if (assignedHeldDriver) {
      // The customer agreed a price with a driver before paying; that driver now has the load.
    } else if (await jobBoardMinutes(this.prisma) > 0) {
      await Promise.resolve(this.onLoadPosted?.(shipmentId)).catch((error: unknown) => {
        this.logger.error(`Announcing ${shipmentId} on the job board failed: ${this.errorMessage(error)}`);
      });
    } else {
      await this.autoDispatch(shipmentId).catch((error: unknown) => {
        this.logger.error(`autoDispatch(${shipmentId}) after approval failed: ${this.errorMessage(error)}`);
      });
    }

    return this.toShipmentRecord(updated, { escrow: shipment.escrow });
  }

  // Offers an approved, paid shipment to the best eligible driver without waiting for a
  // dispatcher. Declines and expiries carry on down the list (respondToAssignment,
  // expireAssignment); operations are told only when nobody is left to offer it to.
  async autoDispatch(shipmentId: string) {
    const assignment = await this.offerNextEligibleDriver(shipmentId);
    if (!assignment) await this.notifyNoDriverAvailable(shipmentId);
    return assignment;
  }

  // Approved, paid shipments that have no live offer, e.g. because no driver was free at
  // approval time. Called by the dispatch sweep and when a driver comes online.
  async matchWaitingShipments(limit = 20) {
    const waiting = await this.prisma.shipment.findMany({
      where: {
        adminApproved: true,
        status: 'ESCROW_FUNDED',
        escrow: { is: { status: { in: ['FUNDED', 'HELD', 'RELEASE_READY'] } } },
        assignments: { none: { status: { in: ['OFFERED', 'ACCEPTED'] } } },
      },
      select: { id: true, adminApprovedAt: true },
      orderBy: { adminApprovedAt: 'asc' },
      take: limit,
    }).catch((error: unknown) => {
      this.logger.error(`matchWaitingShipments() failed: ${this.errorMessage(error)}`);
      return [];
    });

    // Job board first (job-board-store.ts): a newly approved load waits on the board for
    // its head start, and a load a driver has asked for waits for the customer's choice.
    const boardCutoff = Date.now() - (await jobBoardMinutes(this.prisma)) * 60_000;
    const pastBoard = waiting.filter((shipment) => !shipment.adminApprovedAt || shipment.adminApprovedAt.getTime() <= boardCutoff);
    const awaitingCustomer = await shipmentsAwaitingCustomerChoice(this.prisma, pastBoard.map((shipment) => shipment.id))
      .catch((error: unknown) => {
        this.logger.warn(`Could not read job board requests: ${this.errorMessage(error)}`);
        return new Set<string>();
      });
    const due = pastBoard.filter((shipment) => !awaitingCustomer.has(shipment.id));

    // One at a time: a driver with an open offer is skipped, so each driver gets one load.
    let offered = 0;
    for (const shipment of due) {
      if (await this.offerNextEligibleDriver(shipment.id)) offered += 1;
      // Nobody on the board and no free driver: dispatch hears once (onceOnly), as at approval.
      else if (shipment.adminApprovedAt) await this.notifyNoDriverAvailable(shipment.id);
    }
    return { waiting: waiting.length, onJobBoard: waiting.length - due.length, offered };
  }

  // Driver availability pings arrive often; one sweep per instance every 30 seconds is enough.
  async matchWaitingShipmentsSoon() {
    if (Date.now() - this.lastWaitingSweepAt < 30_000) return null;
    this.lastWaitingSweepAt = Date.now();
    return this.matchWaitingShipments();
  }

  private isUniqueViolation(error: unknown) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
    const meta = error.meta as { code?: string } | undefined;
    return error.code === 'P2002' || (error.code === 'P2010' && meta?.code === '23505');
  }

  // Never throws: a driver's decline or an admin's approval must not fail because of this alert.
  private async notifyNoDriverAvailable(shipmentId: string) {
    try {
      const shipment = await this.prisma.shipment.findUnique({
        where: { id: shipmentId },
        select: { reference: true },
      });
      if (!shipment) return;
      await this.notifications.create({
        role: 'DISPATCHER',
        title: 'No driver available',
        body: `${shipment.reference} could not be matched automatically: no online driver with a verified truck is free. Assign a driver manually; Trako keeps retrying as drivers come online.`,
        tone: 'WARNING',
        entity: 'Shipment',
        entityId: shipmentId,
        actionUrl: '/dispatcher/assignment',
        preferenceKey: 'driverOffers',
        onceOnly: true,
      });
    } catch (error) {
      this.logger.warn(`notifyNoDriverAvailable(${shipmentId}) failed: ${this.errorMessage(error)}`);
    }
  }

  async releaseEscrow(shipmentId: string, actorRole: UserRole, note?: string) {
    if (actorRole !== 'ADMIN' && actorRole !== 'DISPATCHER') {
      throw new ForbiddenException('Only platform operations can release escrow.');
    }
    const releaseNote = optionalText(note, { label: 'Reason', max: 1000 }) ?? undefined;

    const escrow = await this.findEscrowOrThrow(shipmentId);
    if (escrow.status === 'DISPUTED') throw new BadRequestException('Escrow is disputed and cannot be released.');
    if (escrow.status === 'REFUNDED') throw new BadRequestException('Escrow has already been refunded.');
    if (escrow.status === 'RELEASED') return this.toEscrowRecord(escrow);

    // Owner rules (14 October): payment is never released before proof of delivery. Without
    // the customer's confirmation (or a resolved dispute), only an admin may release, with a
    // written reason - the 3-day auto-release job releases as admin with its own reason.
    if (!escrow.proofOfDeliveryUploaded) {
      throw new BadRequestException('Proof of delivery has not been uploaded yet, so this payment cannot be released.');
    }
    if (!escrow.customerDeliveryConfirmed) {
      const resolvedDisputes = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `select "id" from "Dispute" where "shipmentId" = $1 and "status" = 'RESOLVED'::"DisputeStatus" limit 1`,
        shipmentId,
      ).catch(() => []);
      if (!resolvedDisputes?.length) {
        if (actorRole !== 'ADMIN') {
          throw new ForbiddenException('The customer has not confirmed delivery yet. Only an admin can release this payment now, with a reason.');
        }
        if ((releaseNote ?? '').length < 10) {
          throw new BadRequestException('Write the reason for releasing this payment before the customer has confirmed delivery.');
        }
      }
    }

    // The status update is the actual point of this call - money moving from held to
    // released. This used to swallow ANY failure here (a real DB error, a connection
    // drop) into a fabricated "released" response that was never actually persisted -
    // the caller (a human admin, or the automated dispute-window auto-release job) has
    // to see a real error, not a false confirmation that money moved when it didn't.
    let releasedEscrow: ReturnType<ShipmentsService['toEscrowRecord']>;
    try {
      const rows = await this.prisma.$queryRawUnsafe<EscrowRow[]>(
        `update "Escrow"
         set "status" = 'RELEASED'::"EscrowStatus",
             "arrivalConfirmed" = true,
             "proofOfDeliveryUploaded" = true,
             "customerDeliveryConfirmed" = true,
             "disputeWindowClear" = true,
             "platformApproved" = true,
             "updatedAt" = current_timestamp
         where "shipmentId" = $1
         returning "id", "shipmentId", "amount", "currency", "status"::text as "status",
                   "arrivalConfirmed", "proofOfDeliveryUploaded", "customerDeliveryConfirmed", "disputeWindowClear", "platformApproved"`,
        shipmentId,
      );
      releasedEscrow = this.toEscrowRecord(rows[0] ?? { ...escrow, status: 'RELEASED' });
    } catch (error) {
      throw new InternalServerErrorException(
        `Could not release escrow. Please try again: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // Timeline note and driver notification are both already best-effort/non-throwing
    // internally - supplementary to the release itself, which already succeeded above.
    await this.updateShipmentTimeline(shipmentId, 'COMPLETED', releaseNote ?? 'Escrow released by platform operations.');
    await this.notifySettlementOfEscrowRelease(shipmentId, releasedEscrow.amount, releasedEscrow.currency);
    await this.notifyShipmentParties(shipmentId, {
      customer: {
        title: 'Shipment completed',
        body: 'Payment for {reference} has been released to your driver. Thank you for shipping with Trako.',
        tone: 'SUCCESS',
        entity: 'Escrow',
        preferenceKey: 'escrowPayments',
      },
    });
    return releasedEscrow;
  }

  // The admin "Escrow release window" platform setting used to be pure copy - nothing
  // ever checked elapsed time and auto-released anything, so a driver could go unpaid on
  // an otherwise-fine delivery indefinitely if the customer never confirmed delivery and
  // never disputed it. Called on a schedule (see CronController) rather than exposed to
  // any client directly.
  async autoReleaseEligibleEscrows() {
    const windowDaysRaw = await this.prisma.platformSetting.findUnique({ where: { key: 'escrow' } }).catch(() => null);
    const windowDays = Math.max(1, Number(windowDaysRaw?.value ?? 3) || 3);

    let candidates: { shipmentId: string; deliveredAt: Date }[];
    try {
      candidates = await this.prisma.$queryRawUnsafe<{ shipmentId: string; deliveredAt: Date }[]>(
        `select s."id" as "shipmentId", dt."deliveredAt"
         from "Shipment" s
         join "Escrow" e on e."shipmentId" = s."id"
         join lateral (
           select max(t."createdAt") as "deliveredAt"
           from "ShipmentTimeline" t
           where t."shipmentId" = s."id" and t."status" = 'DELIVERED'::"ShipmentStatus"
         ) dt on dt."deliveredAt" is not null
         where s."status" = 'DELIVERED'::"ShipmentStatus"
           and e."status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus")
           and dt."deliveredAt" <= now() - ($1 || ' days')::interval
           and not exists (
             select 1 from "Dispute" d
             where d."shipmentId" = s."id" and d."status" in ('OPEN'::"DisputeStatus", 'IN_REVIEW'::"DisputeStatus")
           )
         order by dt."deliveredAt" asc
         limit 100`,
        String(windowDays),
      );
    } catch (error) {
      this.logger.error(`autoReleaseEligibleEscrows() failed to query candidates: ${error instanceof Error ? error.message : String(error)}`);
      throw new InternalServerErrorException('Could not run the escrow auto-release check.');
    }

    const results: { shipmentId: string; released: boolean; error?: string }[] = [];
    for (const candidate of candidates) {
      try {
        await this.releaseEscrow(
          candidate.shipmentId,
          'ADMIN',
          `Escrow auto-released - delivered ${windowDays}+ days ago with no dispute filed.`,
        );
        results.push({ shipmentId: candidate.shipmentId, released: true });
      } catch (error) {
        // One shipment failing to release (e.g. a race with a dispute filed moments ago)
        // must never stop the rest of the batch from being checked.
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`autoReleaseEligibleEscrows() failed to release escrow for shipment ${candidate.shipmentId}: ${message}`);
        results.push({ shipmentId: candidate.shipmentId, released: false, error: message });
      }
    }

    return {
      windowDays,
      checkedAt: new Date().toISOString(),
      candidateCount: candidates.length,
      releasedCount: results.filter((result) => result.released).length,
      results,
    };
  }

  async submitReview(shipmentId: string, customerId: string, input: { rating?: number; comment?: string }) {
    const rating = Number(input.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new BadRequestException('Rating must be a whole number from 1 to 5.');
    }
    const comment = optionalText(input.comment, { label: 'Comment', max: 1000 });

    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { assignments: { where: { status: 'ACCEPTED' }, take: 1 } },
    }).catch(() => null);
    if (!shipment) throw new NotFoundException('Shipment not found.');
    if (shipment.customerId !== customerId) {
      throw new ForbiddenException('Only the customer on this shipment can leave a review.');
    }
    if (!['DELIVERED', 'COMPLETED'].includes(shipment.status)) {
      throw new BadRequestException('You can only review a shipment after delivery.');
    }

    const existing = await this.prisma.review.findUnique({ where: { shipmentId } }).catch(() => null);
    if (existing) throw new BadRequestException('This shipment has already been reviewed.');

    const driverId = shipment.assignments[0]?.driverId;
    const review = await this.prisma.review.create({
      data: {
        shipmentId,
        customerId,
        driverId,
        rating,
        comment,
      },
    });

    if (driverId) {
      await this.notifications.create({
        userId: driverId,
        title: 'New rating received',
        body: `A customer rated a completed trip ${rating}/5.`,
        tone: rating >= 4 ? 'SUCCESS' : 'INFO',
        entity: 'Review',
        entityId: review.id,
        actionUrl: '/driver/earnings',
      });
    }

    return review;
  }

  async getReview(shipmentId: string) {
    const review = await this.prisma.review.findUnique({ where: { shipmentId } }).catch(() => null);
    return review;
  }

  async disputeEscrow(shipmentId: string, actorRole: UserRole, actorId: string, note?: string) {
    if (!['CUSTOMER', 'DISPATCHER', 'ADMIN'].includes(actorRole)) {
      throw new ForbiddenException('This role cannot dispute escrow.');
    }
    await this.assertShipmentParty(shipmentId, actorId, actorRole);

    // Settled money cannot be frozen again: a dispute on released or refunded escrow
    // used to rewrite it to DISPUTED, contradicting what had already been paid out.
    const rows = await this.prisma.$queryRawUnsafe<EscrowRow[]>(
      `update "Escrow"
       set "status" = 'DISPUTED'::"EscrowStatus",
           "updatedAt" = current_timestamp
       where "shipmentId" = $1
         and "status" not in ('RELEASED'::"EscrowStatus", 'REFUNDED'::"EscrowStatus")
       returning "id", "shipmentId", "amount", "currency", "status"::text as "status",
                 "arrivalConfirmed", "proofOfDeliveryUploaded", "customerDeliveryConfirmed", "disputeWindowClear", "platformApproved"`,
      shipmentId,
    );

    if (!rows[0]) {
      const escrow = await this.findEscrowOrThrow(shipmentId);
      throw new BadRequestException(`Escrow is already ${escrow.status.toLowerCase()} and cannot be disputed.`);
    }
    await this.updateShipmentTimeline(shipmentId, 'DISPUTED', note ?? 'Escrow dispute opened.');
    return this.toEscrowRecord(rows[0]);
  }

  async refundEscrow(shipmentId: string, actorRole: UserRole, note?: string) {
    if (actorRole !== 'ADMIN' && actorRole !== 'DISPATCHER') {
      throw new ForbiddenException('Only platform operations can refund escrow.');
    }

    // A refund used to overwrite any escrow state, including one already released to
    // the driver, leaving the records saying both parties had the same money. Released
    // money cannot be refunded from here, and refunding twice is a no-op.
    const escrow = await this.findEscrowOrThrow(shipmentId);
    if (escrow.status === 'RELEASED') {
      throw new BadRequestException('Escrow was already released to the driver and cannot be refunded here.');
    }
    if (escrow.status === 'REFUNDED') return this.toEscrowRecord(escrow);

    const rows = await this.prisma.$queryRawUnsafe<EscrowRow[]>(
      `update "Escrow"
       set "status" = 'REFUNDED'::"EscrowStatus",
           "updatedAt" = current_timestamp
       where "shipmentId" = $1
         and "status" not in ('RELEASED'::"EscrowStatus", 'REFUNDED'::"EscrowStatus")
       returning "id", "shipmentId", "amount", "currency", "status"::text as "status",
                 "arrivalConfirmed", "proofOfDeliveryUploaded", "customerDeliveryConfirmed", "disputeWindowClear", "platformApproved"`,
      shipmentId,
    );
    // Released or refunded by someone else in the meantime.
    if (!rows[0]) return this.getEscrow(shipmentId);

    // Return the money through Paystack. A failure here does not undo the ledger refund:
    // it is written into the timeline so finance can finish it in the Paystack dashboard.
    const providerRefund = this.paymentProvider
      ? await this.paymentProvider.refundShipmentPayment(shipmentId)
      : { status: 'not_applicable' as const, detail: 'Refund recorded in Trako only.' };
    const refundNote = `${note ?? 'Escrow refunded by platform operations.'} Paystack: ${providerRefund.detail}`;
    await this.updateShipmentTimeline(shipmentId, 'CANCELLED', refundNote);
    if (providerRefund.status === 'failed') {
      this.logger.error(`refundEscrow(${shipmentId}): ledger refunded but Paystack refund failed: ${providerRefund.detail}`);
    }
    const amount = this.formatMoney(rows[0].amount, rows[0].currency);
    await this.notifyShipmentParties(shipmentId, {
      customer: {
        title: 'Refund approved',
        body: ['refunded', 'pending'].includes(providerRefund.status)
          ? `Your refund of ${amount} for {reference} has been sent back to your card or bank. Banks can take up to 10 working days to show it.`
          : `Trako approved a refund of ${amount} for {reference}. Our finance team is completing it; contact support with this reference if it has not reached you within 10 working days.`,
        tone: 'INFO',
        entity: 'Escrow',
        preferenceKey: 'escrowPayments',
      },
      driver: {
        title: 'Shipment cancelled',
        body: '{reference} was cancelled and the customer refunded. You no longer need to deliver it.',
        tone: 'WARNING',
        entity: 'Shipment',
        preferenceKey: 'driverOffers',
      },
    });
    return { ...this.toEscrowRecord(rows[0]), providerRefund };
  }

  async confirmEscrowCheck(shipmentId: string, check: string, actorRole: UserRole, actorId: string) {
    const allowedChecks = new Set([
      'arrivalConfirmed',
      'proofOfDeliveryUploaded',
      'customerDeliveryConfirmed',
      'disputeWindowClear',
      'platformApproved',
    ]);

    this.assertEscrowCheckRole(check, actorRole);
    // assertEscrowCheckRole already throws BadRequestException for any check outside
    // this set, so reaching here means check is one of the 5 known columns.
    if (!allowedChecks.has(check)) throw new BadRequestException('Unknown escrow release check.');
    await this.assertShipmentParty(shipmentId, actorId, actorRole);

    // This used to fall back to a fabricated "RELEASE_READY, every check true" record
    // whenever the UPDATE failed (a real DB error) or the shipment had no Escrow row -
    // so the release checklist on the shipment screen could show every box ticked, and
    // the shipment marked ready for payout, even though nothing was actually confirmed
    // in the database. A confirmation that didn't really happen must surface as a real
    // error, the same way releaseEscrow() itself already does.
    let rows: Array<EscrowRow & { previousStatus: string | null; wasConfirmed: boolean | null }>;
    try {
      // The CTE reads the row as it was before this update, so the alerts below fire
      // only for a confirmation or a ready-to-release state that is actually new.
      rows = await this.prisma.$queryRawUnsafe<Array<EscrowRow & { previousStatus: string | null; wasConfirmed: boolean | null }>>(
        `with previous as (
           select "status"::text as "previousStatus", "${check}" as "wasConfirmed"
           from "Escrow" where "shipmentId" = $1
         )
         update "Escrow"
         set "${check}" = true,
             "status" = case
               when "status" = 'DISPUTED'::"EscrowStatus" then "status"
               when "status" = 'REFUNDED'::"EscrowStatus" then "status"
               when "status" = 'RELEASED'::"EscrowStatus" then "status"
               when ("arrivalConfirmed" = true or $2 = 'arrivalConfirmed')
                and ("proofOfDeliveryUploaded" = true or $2 = 'proofOfDeliveryUploaded')
                and ("customerDeliveryConfirmed" = true or $2 = 'customerDeliveryConfirmed')
                and ("disputeWindowClear" = true or $2 = 'disputeWindowClear')
                and ("platformApproved" = true or $2 = 'platformApproved')
               then 'RELEASE_READY'::"EscrowStatus"
               else "status"
             end,
             "updatedAt" = current_timestamp
         where "shipmentId" = $1
         returning "id", "shipmentId", "amount", "currency", "status"::text as "status",
                   "arrivalConfirmed", "proofOfDeliveryUploaded", "customerDeliveryConfirmed", "disputeWindowClear", "platformApproved",
                   (select "previousStatus" from previous) as "previousStatus",
                   (select "wasConfirmed" from previous) as "wasConfirmed"`,
        shipmentId,
        check,
      );
    } catch (error) {
      throw internalError(`Could not record this confirmation.`, error);
    }

    if (!rows[0]) throw new NotFoundException('Escrow record not found for this shipment.');
    const row = rows[0];

    if (check === 'customerDeliveryConfirmed' && !row.wasConfirmed) {
      await this.notifyShipmentParties(shipmentId, {
        driver: {
          title: 'Customer confirmed delivery',
          body: 'The customer confirmed they received {reference}. Payment is released once the remaining checks clear.',
          tone: 'SUCCESS',
          entity: 'Shipment',
          preferenceKey: 'shipmentStatusUpdates',
        },
        dispatcher: {
          title: 'Customer confirmed delivery',
          body: 'The customer confirmed receipt of {reference}.',
          tone: 'INFO',
          entity: 'Shipment',
          preferenceKey: 'shipmentStatusUpdates',
        },
      });
    }
    if (row.status === 'RELEASE_READY' && row.previousStatus !== 'RELEASE_READY') {
      const readyAlert: ShipmentPartyAlert = {
        title: 'Escrow ready to release',
        body: 'Every release check for {reference} is complete. Release the payment to the driver.',
        tone: 'SUCCESS',
        entity: 'Escrow',
        preferenceKey: 'escrowPayments',
      };
      await this.notifyShipmentParties(shipmentId, { dispatcher: readyAlert, admin: readyAlert });
    }
    return this.toEscrowRecord(row);
  }

  // Role checks alone let any customer confirm delivery of (or dispute) any shipment and
  // any driver tick release checks on trips that were not theirs, moving someone else's
  // escrow towards release. Customers and drivers may act only on their own shipments;
  // operations staff on any.
  private async assertShipmentParty(shipmentId: string, actorId: string, actorRole: UserRole) {
    if (actorRole === 'ADMIN' || actorRole === 'DISPATCHER') return;
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { customerId: true, assignments: { select: { driverId: true, status: true } } },
    });
    if (!shipment) throw new NotFoundException('Shipment not found.');
    if (actorRole === 'CUSTOMER' && shipment.customerId === actorId) return;
    if (actorRole === 'DRIVER' && shipment.assignments.some((assignment) => assignment.driverId === actorId && assignment.status === 'ACCEPTED')) return;
    throw new ForbiddenException('You do not have access to this shipment.');
  }

  private assertEscrowCheckRole(check: string, actorRole: UserRole) {
    const roleMap: Record<string, UserRole[]> = {
      arrivalConfirmed: ['CUSTOMER', 'DRIVER', 'DISPATCHER', 'ADMIN'],
      proofOfDeliveryUploaded: ['DRIVER', 'DISPATCHER', 'ADMIN'],
      customerDeliveryConfirmed: ['CUSTOMER', 'DISPATCHER', 'ADMIN'],
      disputeWindowClear: ['CUSTOMER', 'DISPATCHER', 'ADMIN'],
      platformApproved: ['DISPATCHER', 'ADMIN'],
    };

    const roles = roleMap[check];
    if (!roles) throw new BadRequestException('Unknown escrow release check.');
    if (!roles.includes(actorRole)) {
      throw new ForbiddenException('This account cannot complete that escrow release check.');
    }
  }

  private toEscrowRecord(row: {
    id: string;
    shipmentId: string;
    amount: number;
    currency: string;
    status: string;
    arrivalConfirmed: boolean;
    proofOfDeliveryUploaded: boolean;
    customerDeliveryConfirmed: boolean;
    disputeWindowClear: boolean;
    platformApproved: boolean;
  }) {
    return {
      id: row.id,
      shipmentId: row.shipmentId,
      amount: row.amount,
      currency: row.currency,
      status: row.status,
      releaseChecks: {
        arrivalConfirmed: row.arrivalConfirmed,
        proofOfDeliveryUploaded: row.proofOfDeliveryUploaded,
        customerDeliveryConfirmed: row.customerDeliveryConfirmed,
        disputeWindowClear: row.disputeWindowClear,
        platformApproved: row.platformApproved,
      },
    };
  }

  // Where a shipment goes when its driver drops off (declined, offer withdrawn or
  // expired, taken off the job): a paid shipment is "payment held, awaiting a driver",
  // never back to the pre-payment QUOTED state it used to show.
  private async awaitingDriverStatus(shipmentId: string): Promise<ShipmentStatus> {
    try {
      const rows = await this.prisma.$queryRawUnsafe<Array<{ status: string }>>(
        'select "status"::text as "status" from "Escrow" where "shipmentId" = $1 limit 1',
        shipmentId,
      );
      return ['FUNDED', 'HELD', 'RELEASE_READY'].includes(rows?.[0]?.status ?? '') ? 'ESCROW_FUNDED' : 'QUOTED';
    } catch {
      return 'QUOTED';
    }
  }

  private async findEscrowOrThrow(shipmentId: string) {
    const rows = await this.prisma.$queryRawUnsafe<EscrowRow[]>(
      `select "id", "shipmentId", "amount", "currency", "status"::text as "status",
              "arrivalConfirmed", "proofOfDeliveryUploaded", "customerDeliveryConfirmed", "disputeWindowClear", "platformApproved"
       from "Escrow"
       where "shipmentId" = $1
       limit 1`,
      shipmentId,
    );
    if (!rows[0]) throw new NotFoundException('Escrow record not found.');
    return rows[0];
  }

  // One alert per party of a shipment, each linking to that party's own screen for it.
  // `{reference}` in a body becomes the shipment reference. Never throws: the action
  // that triggered the alerts has already succeeded.
  private async notifyShipmentParties(
    shipmentId: string,
    alerts: Partial<Record<'customer' | 'driver' | 'dispatcher' | 'admin', ShipmentPartyAlert>>,
    options: { skipUserId?: string } = {},
  ) {
    try {
      const rows = await this.prisma.$queryRawUnsafe<Array<{ customerId: string; reference: string; driverId: string | null }>>(
        `select s."customerId", s."reference",
                (select da."driverId" from "DriverAssignment" da
                 where da."shipmentId" = s."id" and da."status" = 'ACCEPTED'
                 order by da."acceptedAt" desc nulls last, da."offeredAt" desc
                 limit 1) as "driverId"
         from "Shipment" s where s."id" = $1`,
        shipmentId,
      );
      const shipment = rows[0];
      if (!shipment) return;
      const send = (alert: ShipmentPartyAlert, target: { userId?: string; role?: UserRole }, actionUrl: string) =>
        this.notifications.create({
          ...target,
          title: alert.title,
          body: alert.body.replace('{reference}', shipment.reference),
          tone: alert.tone,
          entity: alert.entity,
          entityId: shipmentId,
          actionUrl,
          preferenceKey: alert.preferenceKey,
        }).catch(() => null);

      const sends: Promise<unknown>[] = [];
      if (alerts.customer && shipment.customerId !== options.skipUserId) {
        sends.push(send(alerts.customer, { userId: shipment.customerId }, `/customer/shipment/${shipmentId}`));
      }
      if (alerts.driver && shipment.driverId && shipment.driverId !== options.skipUserId) {
        sends.push(send(alerts.driver, { userId: shipment.driverId, role: 'DRIVER' }, '/driver/jobs'));
      }
      if (alerts.dispatcher) sends.push(send(alerts.dispatcher, { role: 'DISPATCHER' }, `/dispatcher/shipment/${shipmentId}`));
      if (alerts.admin) sends.push(send(alerts.admin, { role: 'ADMIN' }, `/admin/shipment/${shipmentId}`));
      await Promise.all(sends);
    } catch (error) {
      this.logger.warn(`Could not notify the parties of shipment ${shipmentId}: ${this.errorMessage(error)}`);
    }
  }

  // Tells the people paid from a released escrow what they actually earned. When the truck
  // belongs to someone other than the driver, the money is split exactly as the earnings
  // ledger splits it (SettingsService.settlementEarnings): the driver gets the
  // `driverOwnerSharePercent` setting (default 70) and the truck owner the rest. The
  // driver's notice used to quote the whole payment, and the owner was never told.
  private async notifySettlementOfEscrowRelease(shipmentId: string, amount?: number | null, currency = 'NGN') {
    try {
      await ensurePlatformFeeColumn(this.prisma);
      const rows = await this.prisma.$queryRawUnsafe<Array<{ driverId: string; reference: string | null; ownerId: string | null; platformFeeKobo: number | null; driverPayKobo: number | null }>>(
        `select da."driverId", s."reference", v."ownerId", e."platformFeeKobo", e."driverPayKobo"
         from "DriverAssignment" da
         join "Shipment" s on s."id" = da."shipmentId"
         left join "Escrow" e on e."shipmentId" = s."id"
         left join "Vehicle" v on v."id" = da."vehicleId"
         where da."shipmentId" = $1 and da."status" = 'ACCEPTED'
         order by da."acceptedAt" desc nulls last, da."offeredAt" desc
         limit 1`,
        shipmentId,
      );
      const assignment = rows[0];
      if (!assignment?.driverId) return;

      const reference = assignment.reference ?? shipmentId;
      // The carrier amount is the payment minus Trako's commission, as in the earnings ledger.
      const total = Math.max(0, Number(amount ?? 0) - Number(assignment.platformFeeKobo ?? 0));
      const separateOwner = Boolean(assignment.ownerId) && assignment.ownerId !== assignment.driverId;
      const driverSharePercent = separateOwner ? await this.driverSettlementSharePercent() : 100;
      const { driverKobo: driverAmount, ownerKobo: ownerAmount } = splitCarrierAmount(total, separateOwner, driverSharePercent, assignment.driverPayKobo);

      const sends: Promise<unknown>[] = [
        this.notifications.create({
          userId: assignment.driverId,
          title: 'Escrow released',
          body: `${this.formatMoney(driverAmount, currency)} for ${reference} is now available for withdrawal.`,
          templateKey: 'notifyTpl.driverEscrowReleased',
          vars: { amount: this.formatMoney(driverAmount, currency), reference },
          tone: 'SUCCESS',
          entity: 'Escrow',
          entityId: shipmentId,
          actionUrl: '/driver/earnings',
          preferenceKey: 'escrowPayments',
        }),
      ];
      if (separateOwner && assignment.ownerId && ownerAmount > 0) {
        sends.push(this.notifications.create({
          userId: assignment.ownerId,
          role: 'TRUCK_OWNER',
          title: 'Payment released',
          body: `Your share of ${this.formatMoney(ownerAmount, currency)} for ${reference} is now available for withdrawal.`,
          templateKey: 'notifyTpl.ownerEscrowReleased',
          vars: { amount: this.formatMoney(ownerAmount, currency), reference },
          tone: 'SUCCESS',
          entity: 'Escrow',
          entityId: shipmentId,
          actionUrl: `/owner/settlement/${shipmentId}`,
          preferenceKey: 'escrowPayments',
        }));
      }
      await Promise.all(sends);
    } catch {
      // Escrow release should not fail because notification delivery failed.
    }
  }

  // Trako's commission and the hired-driver pay from the signed quote, fixed on the escrow at
  // booking so later setting changes never alter a booked job. Quotes signed before these
  // existed carry neither, and those shipments settle the way they always did.
  private async recordPlatformCommission(shipmentId: string, quote: { quotedPriceKobo: number; pricingBreakdown?: Record<string, string | number> }) {
    const commissionKobo = Number(quote.pricingBreakdown?.commissionKobo);
    if (!Number.isFinite(commissionKobo) || commissionKobo <= 0 || commissionKobo >= quote.quotedPriceKobo) return;
    const carrierKobo = quote.quotedPriceKobo - Math.round(commissionKobo);
    const driverPayKobo = Number(quote.pricingBreakdown?.hiredDriverPayKobo);
    const validDriverPay = Number.isFinite(driverPayKobo) && driverPayKobo > 0 && driverPayKobo <= carrierKobo ? Math.round(driverPayKobo) : null;
    await ensurePlatformFeeColumn(this.prisma);
    await this.prisma.$executeRawUnsafe(
      'update "Escrow" set "platformFeeKobo" = $2, "driverPayKobo" = $3 where "shipmentId" = $1',
      shipmentId,
      Math.round(commissionKobo),
      validDriverPay,
    );
  }

  // Mirrors SettingsService.driverSettlementSharePercent so notices quote ledger amounts.
  private async driverSettlementSharePercent() {
    const store = this.prisma.platformSetting;
    const setting = store?.findUnique
      ? await store.findUnique({ where: { key: 'driverOwnerSharePercent' } }).catch(() => null)
      : null;
    const configured = Number(setting?.value ?? 70);
    return Number.isFinite(configured) ? Math.min(100, Math.max(0, configured)) : 70;
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  private formatMoney(amountKobo?: number | null, currency = 'NGN') {
    if (!amountKobo) return currency === 'NGN' ? 'N0' : `${currency} 0`;
    const amount = Math.round(Number(amountKobo) / 100).toLocaleString('en-US');
    return currency === 'NGN' ? `N${amount}` : `${currency} ${amount}`;
  }

  private async updateShipmentTimeline(shipmentId: string, status: ShipmentStatus, note: string) {
    try {
      await this.prisma.shipment.update({
        where: { id: shipmentId },
        data: {
          status,
          timeline: {
            create: {
              status,
              note,
            },
          },
        },
      });
    } catch {
      // Keep escrow action responses usable in preview.
    }
  }

  private releaseChecks() {
    return {
      arrivalConfirmed: true,
      proofOfDeliveryUploaded: false,
      customerDeliveryConfirmed: false,
      disputeWindowClear: false,
      platformApproved: false,
    };
  }

  private normalizeShipmentDto(dto: CreateShipmentDto) {
    const pickupLabel = dto.pickupLabel ?? dto.origin ?? 'Pickup';
    const pickupAddress = dto.pickupAddress ?? dto.origin ?? pickupLabel;
    const destinationLabel = dto.destinationLabel ?? dto.destination ?? 'Destination';
    const destinationAddress = dto.destinationAddress ?? dto.destination ?? destinationLabel;
    const cargoWeightKg =
      dto.cargoWeightKg ?? (typeof dto.weightTons === 'number' ? Math.round(dto.weightTons * 1000) : undefined);

    return {
      pickupLabel,
      pickupAddress,
      pickupLatitude: dto.pickupLatitude ?? dto.originCoordinates?.latitude,
      pickupLongitude: dto.pickupLongitude ?? dto.originCoordinates?.longitude,
      destinationLabel,
      destinationAddress,
      destinationLatitude: dto.destinationLatitude ?? dto.destinationCoordinates?.latitude,
      destinationLongitude: dto.destinationLongitude ?? dto.destinationCoordinates?.longitude,
      cargoDescription: dto.cargoDescription ?? dto.cargoType ?? 'Cargo',
      cargoWeightKg,
      quantity: dto.quantity ?? (cargoWeightKg ? `${cargoWeightKg} kg` : '1 truckload'),
      weightTons: dto.weightTons ?? (cargoWeightKg ? cargoWeightKg / 1000 : 0),
      cargoVolumeM3: typeof dto.volumeM3 === 'number' && dto.volumeM3 > 0 ? dto.volumeM3 : 0,
      truckType: dto.truckType ?? 'Truck',
      pickupContactPhone: dto.pickupContactPhone ?? '+234 800 000 0000',
    };
  }

  private async createEscrowRecord(shipmentId: string, amount: number) {
    try {
      const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        `insert into "Escrow" ("id", "shipmentId", "amount", "currency", "status", "updatedAt")
         values ($1, $2, $3, 'NGN', 'PENDING'::"EscrowStatus", current_timestamp)
         on conflict ("shipmentId") do update set
           "amount" = excluded."amount",
           "currency" = excluded."currency",
           "updatedAt" = current_timestamp
         returning "id"`,
        `escrow-${shipmentId}`,
        shipmentId,
        amount,
      );
      return rows[0] ?? null;
    } catch {
      return null;
    }
  }

  private async createMediaRecord(customerId: string, shipmentId: string, url: string): Promise<MediaRecord | null> {
    try {
      const rows = await this.prisma.$queryRawUnsafe<MediaRecord[]>(
        `insert into "MediaAsset" ("id", "userId", "shipmentId", "kind", "url", "label")
         values ($1, $2, $3, 'CARGO_PHOTO'::"MediaKind", $4, 'Cargo photo')
         returning "id", "kind"::text as "kind", "url", "label"`,
        // "id" has no database-level default (Prisma's @default(cuid()) is client-side
        // only) - this raw insert must generate its own.
        `media_${randomUUID().replace(/-/g, '')}`,
        customerId,
        shipmentId,
        url,
      );
      return rows[0] ?? null;
    } catch (error) {
      // A cargo photo is supplementary evidence, not core to the shipment's existence -
      // a glitch here must not block the shipment being created (create()'s own catch
      // already fails loudly for the parts that ARE core). But it used to return a fake
      // MediaAsset with the same shape as a real one, never persisted anywhere - an
      // honest null (create() already handles `media: media ? [media] : []`) instead.
      this.logger.error(`createMediaRecord(shipment ${shipmentId}) failed: ${this.errorMessage(error)}`);
      return null;
    }
  }

  private toShipmentRecord(
    shipment: ShipmentRecordInput,
    options: {
      escrowId?: string;
      media?: MediaRecord[];
      quantity?: string;
      truckType?: string;
      weightTons?: number;
      volumeM3?: number;
      pricingVersion?: string;
      quoteValidMinutes?: number;
      pricingBreakdown?: Awaited<ReturnType<MapsProviderService['routeEstimate']>>['pricingBreakdown'];
      escrow?: { id: string; amount: number; currency: string; status: string; updatedAt?: Date | string } | null;
    } = {},
  ) {
    return {
      id: shipment.id,
      customerId: shipment.customerId,
      origin: shipment.pickupLabel ?? shipment.pickupAddress ?? 'Pickup',
      destination: shipment.destinationLabel ?? shipment.destinationAddress ?? 'Destination',
      originCoordinates:
        shipment.pickupLatitude && shipment.pickupLongitude
          ? { latitude: shipment.pickupLatitude, longitude: shipment.pickupLongitude }
          : undefined,
      destinationCoordinates:
        shipment.destinationLatitude && shipment.destinationLongitude
          ? { latitude: shipment.destinationLatitude, longitude: shipment.destinationLongitude }
          : undefined,
      cargoType: shipment.cargoDescription ?? 'Cargo',
      quantity: options.quantity ?? shipment.quantity ?? (shipment.cargoWeightKg ? `${shipment.cargoWeightKg} kg` : '1 truckload'),
      weightTons: options.weightTons ?? (shipment.cargoWeightKg ? shipment.cargoWeightKg / 1000 : 0),
      volumeM3: options.volumeM3 ?? shipment.cargoVolumeM3 ?? 0,
      truckType: options.truckType ?? shipment.truckType ?? 'Truck',
      pickupContactPhone: shipment.pickupContactPhone ?? '+234 800 000 0000',
      quotedPriceKobo: shipment.quotedPriceKobo ?? undefined,
      distanceKm: shipment.distanceKm ?? undefined,
      durationMinutes: shipment.durationMinutes ?? undefined,
      pricingVersion: options.pricingVersion,
      quoteValidMinutes: options.quoteValidMinutes,
      pricingBreakdown: options.pricingBreakdown,
      status: shipment.status ?? 'DRAFT',
      adminApproved: shipment.adminApproved ?? false,
      escrowId: options.escrowId ?? `escrow-${shipment.id}`,
      escrow: options.escrow
        ? {
            id: options.escrow.id,
            amount: options.escrow.amount,
            currency: options.escrow.currency,
            status: options.escrow.status,
            updatedAt: options.escrow.updatedAt instanceof Date ? options.escrow.updatedAt.toISOString() : options.escrow.updatedAt,
          }
        : undefined,
      media: options.media ?? [],
      timeline: (shipment.timeline ?? []).map((event) => this.toTimelineRecord(event)),
    };
  }

  private async recordQuoteSnapshot(
    customerId: string,
    shipmentId: string,
    quote: Awaited<ReturnType<MapsProviderService['routeEstimate']>>,
  ) {
    await this.prisma.auditLog.create({
      data: {
        actorId: customerId,
        action: 'SHIPMENT_QUOTE_ACCEPTED',
        entity: 'Shipment',
        entityId: shipmentId,
        metadata: JSON.parse(JSON.stringify({
          pricingVersion: quote.pricingVersion,
          acceptedAt: new Date().toISOString(),
          quoteValidMinutes: quote.quoteValidMinutes,
          provider: quote.provider,
          pricingMode: quote.pricingMode,
          currency: quote.currency,
          quotedPriceKobo: quote.quotedPriceKobo,
          distanceKm: quote.distanceKm,
          durationMinutes: quote.durationMinutes,
          pricingBreakdown: quote.pricingBreakdown,
        })),
      },
    });
  }

  private toTimelineRecord(event: TimelineRecordInput) {
    return {
      id: event.id,
      status: event.status,
      label: event.note ?? 'Shipment updated',
      actorRole: 'SYSTEM',
      note: event.note ?? undefined,
      createdAt: event.createdAt instanceof Date ? event.createdAt.toISOString() : event.createdAt,
    };
  }

  private toAssignmentRecord(assignment: AssignmentRecordInput, validityMinutes = this.defaultAssignmentOfferMinutes) {
    const offeredAt = assignment.offeredAt instanceof Date ? assignment.offeredAt.toISOString() : assignment.offeredAt;
    return {
      id: assignment.id,
      shipmentId: assignment.shipmentId,
      driverId: assignment.driverId,
      vehicleId: assignment.vehicleId ?? undefined,
      status: assignment.status,
      offeredAt,
      expiresAt: this.assignmentExpiresAt(offeredAt, validityMinutes).toISOString(),
      acceptedAt:
        assignment.acceptedAt instanceof Date ? assignment.acceptedAt.toISOString() : assignment.acceptedAt ?? undefined,
      rejectedAt:
        assignment.rejectedAt instanceof Date ? assignment.rejectedAt.toISOString() : assignment.rejectedAt ?? undefined,
      proposedPriceKobo: assignment.proposedPriceKobo ?? undefined,
      proposedNote: assignment.proposedNote ?? undefined,
      proposedAt:
        assignment.proposedAt instanceof Date ? assignment.proposedAt.toISOString() : assignment.proposedAt ?? undefined,
      driver: assignment.driver
        ? {
            id: assignment.driver.id,
            fullName: assignment.driver.profile?.fullName ?? assignment.driver.email,
            email: assignment.driver.email,
            phone: assignment.driver.phone,
          }
        : undefined,
      vehicle: assignment.vehicle
        ? {
            id: assignment.vehicle.id,
            plateNumber: assignment.vehicle.plateNumber,
            type: assignment.vehicle.type,
            capacityKg: assignment.vehicle.capacityKg,
            capacityM3: assignment.vehicle.capacityM3,
          }
        : undefined,
      shipment: assignment.shipment ? this.toShipmentRecord(assignment.shipment) : undefined,
    };
  }

}

