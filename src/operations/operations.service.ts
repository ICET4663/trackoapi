import { BadRequestException, ConflictException, ForbiddenException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, ShipmentStatus, UserRole } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { ensurePlatformFeeColumn } from '../integrations/platform-commission';
import { PrismaService } from '../prisma/prisma.service';
import { ShipmentsService } from '../shipments/shipments.service';
import { isReturnLoad, returnLoadBonus, returnLoadDistanceKm } from '../shipments/return-load';
import { customerStatusAlert, isForwardTripStep } from '../shipments/trip-status-rules';
import { optionalText, oneOf } from '../common/input-rules';
import {
  accessibleShipmentId,
  shipmentRef,
  supportChannel,
  supportMessage,
  supportTopic,
  ticketId,
  type ShipmentLookup,
} from '../common/support-input';

type OperationActor = {
  sub: string;
  role: UserRole;
  email?: string;
};

const FINAL_SHIPMENT_STATUSES = ['COMPLETED', 'CANCELLED'] as const;

type AssignmentQueueShipmentRow = {
  id: string;
  reference: string;
  pickupLabel: string;
  destinationLabel: string;
  cargoDescription: string;
  quantity: string | null;
  cargoWeightKg: number | null;
  cargoVolumeM3: number | null;
  pickupLatitude: number | null;
  pickupLongitude: number | null;
  status: string;
  quotedPriceKobo: number | null;
  escrowId: string | null;
  escrowStatus: string | null;
  escrowAmount: number | null;
  escrowCurrency: string | null;
  assignmentId: string | null;
  assignedDriverId: string | null;
  assignedVehicleId: string | null;
  assignmentStatus: string | null;
  assignmentOfferedAt: Date | string | null;
  proposedPriceKobo: number | null;
  proposedNote: string | null;
  proposedAt: Date | string | null;
  rejectedDriverIds: string[] | null;
  createdAt: Date | string;
};

type DriverMatchInput = {
  id: string;
  verificationStatus: string;
  driverVehicles: Array<{
    id: string; plateNumber: string; type: string; capacityKg: number | null; capacityM3: number | null;
    documents: Array<{ type: string; state: string; expires: Date | string | null }>;
  }>;
  driverAssignments: Array<{
    status: string;
    shipment: {
      id: string; reference: string; status: string;
      destinationLabel?: string | null; destinationLatitude?: number | null; destinationLongitude?: number | null;
    };
  }>;
  driverReviews: Array<{ rating: number }>;
  lastKnownLatitude?: number | null;
  lastKnownLongitude?: number | null;
  locationUpdatedAt?: Date | string | null;
};

type DriverAvailabilityRow = {
  userId: string;
  availableForAssignments: boolean;
  lastKnownLatitude: number | null;
  lastKnownLongitude: number | null;
  locationUpdatedAt: Date | string | null;
};

type EscrowLedgerRow = {
  id: string;
  shipmentId: string;
  reference: string;
  route: string;
  cargo: string;
  amount: number;
  currency: string;
  status: string;
  arrivalConfirmed: boolean;
  proofOfDeliveryUploaded: boolean;
  customerDeliveryConfirmed: boolean;
  disputeWindowClear: boolean;
  platformApproved: boolean;
  updatedAt: Date | string;
};

type OperationDisputeRow = {
  id: string;
  status: string;
  priority: string;
  reason: string;
  createdAt: Date | string;
};

@Injectable()
export class OperationsService {
  private readonly logger = new Logger(OperationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly shipments: ShipmentsService,
  ) {}

  async dashboard() {
    try {
      const [shipments, assignments, users] = await Promise.all([
        this.prisma.shipment.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
        this.prisma.driverAssignment.findMany({ orderBy: { offeredAt: 'desc' }, take: 100 }),
        this.prisma.user.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
      ]);

      return {
        metrics: {
          activeShipments: shipments.filter((shipment) => !FINAL_SHIPMENT_STATUSES.includes(shipment.status as never)).length,
          openOffers: assignments.filter((assignment) => assignment.status === 'OFFERED').length,
          activeDrivers: users.filter((user) => user.role === 'DRIVER' && user.isActive).length,
          pendingVerifications: users.filter((user) => ['PENDING', 'IN_REVIEW', 'ACTION_NEEDED'].includes(user.verificationStatus)).length,
        },
        recentShipments: shipments.slice(0, 10).map((shipment) => ({
          id: shipment.id,
          reference: shipment.reference,
          origin: shipment.pickupLabel,
          destination: shipment.destinationLabel,
          status: shipment.status,
          cargo: shipment.cargoDescription,
          createdAt: shipment.createdAt.toISOString(),
        })),
        assignmentQueue: assignments.slice(0, 10).map((assignment) => ({
          id: assignment.id,
          shipmentId: assignment.shipmentId,
          driverId: assignment.driverId,
          vehicleId: assignment.vehicleId,
          status: assignment.status,
          offeredAt: assignment.offeredAt.toISOString(),
        })),
      };
    } catch (error) {
      // Used to fall back to fabricated metrics/recent-shipments/assignment-queue data on
      // any read failure - an admin/dispatcher checking the operations dashboard during a
      // DB hiccup would see made-up platform activity instead of an error.
      this.logger.error(`dashboard() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load the operations dashboard. Please try again.');
    }
  }

  async assignmentQueue(actor: OperationActor) {
    this.assertCanOperate(actor.role);
    const offerWindow = await this.shipments.expireStaleAssignmentOffers();

    try {
      const [shipments, drivers, driverAvailability] = await Promise.all([
        this.prisma.$queryRawUnsafe<AssignmentQueueShipmentRow[]>(
          `select
            s."id", s."reference", s."pickupLabel", s."destinationLabel", s."cargoDescription", s."quantity",
            s."cargoWeightKg", s."cargoVolumeM3", s."pickupLatitude", s."pickupLongitude",
            s."status"::text as "status", s."quotedPriceKobo", s."createdAt",
            e."id" as "escrowId", e."status"::text as "escrowStatus", e."amount" as "escrowAmount",
            e."currency" as "escrowCurrency",
            da."id" as "assignmentId", da."driverId" as "assignedDriverId",
            da."vehicleId" as "assignedVehicleId", da."status"::text as "assignmentStatus",
            da."offeredAt" as "assignmentOfferedAt",
            da."proposedPriceKobo", da."proposedNote", da."proposedAt",
            coalesce((
              select json_agg(distinct history."driverId")
              from "DriverAssignment" history
              where history."shipmentId" = s."id"
                and history."status" = 'REJECTED'::"AssignmentStatus"
            ), '[]'::json) as "rejectedDriverIds"
          from "Shipment" s
          join "Escrow" e on e."shipmentId" = s."id"
          left join lateral (
            select "id", "driverId", "vehicleId", "status", "offeredAt", "proposedPriceKobo", "proposedNote", "proposedAt"
            from "DriverAssignment"
            where "shipmentId" = s."id"
            order by "offeredAt" desc
            limit 1
          ) da on true
          where e."status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus")
            and s."status" in ('ESCROW_FUNDED'::"ShipmentStatus", 'QUOTED'::"ShipmentStatus", 'PENDING_PAYMENT'::"ShipmentStatus", 'DRIVER_ASSIGNED'::"ShipmentStatus")
            and s."adminApproved" = true
          order by s."createdAt" desc
          limit 50`,
        ),
        this.prisma.user.findMany({
          where: {
            role: 'DRIVER',
            isActive: true,
            verificationStatus: 'VERIFIED',
          },
          include: {
            profile: true,
            driverVehicles: {
              where: { isActive: true },
              include: { documents: { select: { type: true, state: true, expires: true } } },
            },
            driverAssignments: {
              select: {
                status: true,
                shipment: {
                  select: {
                    id: true, reference: true, status: true,
                    destinationLabel: true, destinationLatitude: true, destinationLongitude: true,
                  },
                },
              },
              orderBy: { offeredAt: 'desc' },
              take: 100,
            },
            driverReviews: { select: { rating: true }, take: 100 },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
        this.prisma.$queryRawUnsafe<DriverAvailabilityRow[]>(
          `select "userId", "availableForAssignments", "lastKnownLatitude", "lastKnownLongitude", "locationUpdatedAt"
           from "SafetySettings"`,
        ).catch(() => []),
      ]);

      const availabilityByDriver = new Map(driverAvailability.map((entry) => [entry.userId, entry]));
      const availableDrivers = drivers
        .filter((driver) => availabilityByDriver.get(driver.id)?.availableForAssignments !== false)
        .map((driver) => ({ ...driver, ...availabilityByDriver.get(driver.id) }));

      return {
        shipments: shipments.map((shipment) => ({
          id: shipment.id,
          reference: shipment.reference,
          origin: shipment.pickupLabel,
          destination: shipment.destinationLabel,
          cargo: shipment.cargoDescription,
          quantity: shipment.quantity,
          cargoWeightKg: shipment.cargoWeightKg,
          cargoVolumeM3: shipment.cargoVolumeM3,
          status: shipment.status,
          quotedPriceKobo: shipment.quotedPriceKobo,
          escrow: shipment.escrowId
            ? {
                id: shipment.escrowId,
                status: shipment.escrowStatus,
                amount: shipment.escrowAmount,
                currency: shipment.escrowCurrency,
              }
            : null,
          latestAssignment: shipment.assignmentId
            ? {
                id: shipment.assignmentId,
                driverId: shipment.assignedDriverId,
                vehicleId: shipment.assignedVehicleId,
                status: shipment.assignmentStatus,
                offeredAt: this.isoDate(shipment.assignmentOfferedAt),
                expiresAt: shipment.assignmentOfferedAt
                  ? new Date(new Date(shipment.assignmentOfferedAt).getTime() + offerWindow.validityMinutes * 60_000).toISOString()
                  : null,
                proposedPriceKobo: shipment.proposedPriceKobo,
                proposedNote: shipment.proposedNote,
                proposedAt: this.isoDate(shipment.proposedAt),
              }
            : null,
          createdAt: this.isoDate(shipment.createdAt),
        })),
        drivers: availableDrivers.map((driver) => {
          const activeAssignment = driver.driverAssignments.find((assignment) =>
            assignment.status === 'ACCEPTED'
            && !FINAL_SHIPMENT_STATUSES.includes(assignment.shipment.status as never),
          ) ?? driver.driverAssignments.find((assignment) =>
            ['OFFERED', 'ACCEPTED'].includes(assignment.status)
            && !FINAL_SHIPMENT_STATUSES.includes(assignment.shipment.status as never),
          );
          return {
            id: driver.id,
            fullName: driver.profile?.fullName ?? driver.email,
            email: driver.email,
            phone: driver.phone,
            verificationStatus: driver.verificationStatus,
            activeAssignments: driver.driverAssignments.filter((assignment) =>
              ['OFFERED', 'ACCEPTED'].includes(assignment.status)
              && !FINAL_SHIPMENT_STATUSES.includes(assignment.shipment.status as never),
            ).length,
            activeShipment: activeAssignment
              ? {
                  id: activeAssignment.shipment.id,
                  reference: activeAssignment.shipment.reference,
                  status: activeAssignment.shipment.status,
                  assignmentStatus: activeAssignment.status,
                }
              : null,
            completedTrips: driver.driverAssignments.filter((assignment) => assignment.shipment.status === 'COMPLETED').length,
            averageRating: driver.driverReviews.length
              ? Number((driver.driverReviews.reduce((total, review) => total + review.rating, 0) / driver.driverReviews.length).toFixed(1))
              : null,
            vehicles: driver.driverVehicles.map((vehicle) => ({
              id: vehicle.id,
              plateNumber: vehicle.plateNumber,
              type: vehicle.type,
              capacityKg: vehicle.capacityKg,
              capacityM3: vehicle.capacityM3,
              readiness: this.vehicleReadiness(vehicle),
            })),
            matches: Object.fromEntries(shipments.map((shipment) => [shipment.id, this.matchDriver(driver, shipment)])),
          };
        }),
      };
    } catch (error) {
      // Used to fall back to a single fabricated funded shipment and a fake "92% match"
      // driver on any read failure - a dispatcher assigning drivers during a DB hiccup
      // could act on entirely made-up match data instead of seeing an error.
      this.logger.error(`assignmentQueue() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load the assignment queue. Please try again.');
    }
  }

  private matchDriver(driver: DriverMatchInput, shipment: AssignmentQueueShipmentRow) {
    const cargoWeightKg = Math.max(0, Number(shipment.cargoWeightKg ?? 0));
    const cargoVolumeM3 = Math.max(0, Number(shipment.cargoVolumeM3 ?? 0));
    const fitsLoad = (candidate: DriverMatchInput['driverVehicles'][number]) =>
      (!cargoWeightKg || (candidate.capacityKg ?? 0) >= cargoWeightKg)
      && (!cargoVolumeM3 || (candidate.capacityM3 ?? 0) >= cargoVolumeM3);
    const vehicles = [...driver.driverVehicles].sort((left, right) => (left.capacityKg ?? 0) - (right.capacityKg ?? 0));
    const readyVehicles = vehicles.filter((candidate) => this.vehicleReadiness(candidate).ready);
    const vehicle = cargoWeightKg > 0 || cargoVolumeM3 > 0
      ? readyVehicles.find(fitsLoad)
      : readyVehicles[readyVehicles.length - 1];
    if (!vehicle) {
      const capacityVehicle = cargoWeightKg > 0 || cargoVolumeM3 > 0
        ? vehicles.find(fitsLoad)
        : vehicles[vehicles.length - 1];
      if (capacityVehicle) return { score: 0, eligible: false, vehicleId: capacityVehicle.id, reason: 'Truck documents are incomplete, pending review, rejected, or expired.' };
      return { score: 0, eligible: false, vehicleId: null, reason: 'No active truck fits both the cargo weight and physical volume.' };
    }

    if ((shipment.rejectedDriverIds ?? []).includes(driver.id)) {
      return { score: 0, eligible: false, vehicleId: vehicle.id, reason: 'Driver declined this shipment offer. Select another driver.' };
    }

    const activeAssignmentRows = driver.driverAssignments.filter((assignment) =>
      ['OFFERED', 'ACCEPTED'].includes(assignment.status)
      && !FINAL_SHIPMENT_STATUSES.includes(assignment.shipment.status as never),
    );
    const activeAssignments = activeAssignmentRows.length;
    if (activeAssignments > 0) {
      const pendingOffer = activeAssignmentRows.find((assignment) => assignment.status === 'OFFERED');
      const acceptedTrip = activeAssignmentRows.find((assignment) => assignment.status === 'ACCEPTED');
      if (pendingOffer) {
        return {
          score: 0,
          eligible: false,
          vehicleId: vehicle.id,
          reason: `Driver already has an offer awaiting response for ${pendingOffer.shipment.reference}.`,
        };
      }
      const activeReference = acceptedTrip?.shipment.reference;
      const returnDistanceKm = returnLoadDistanceKm(acceptedTrip?.shipment, shipment);
      if (activeReference && isReturnLoad(returnDistanceKm)) {
        const endsAt = acceptedTrip?.shipment.destinationLabel ? ` (${acceptedTrip.shipment.destinationLabel})` : '';
        return {
          score: 20 + returnLoadBonus(returnDistanceKm),
          eligible: true,
          queued: true,
          returnLoad: true,
          returnLoadDistanceKm: Math.round(returnDistanceKm! * 10) / 10,
          vehicleId: vehicle.id,
          reason: `Return load: pickup is ${returnDistanceKm!.toFixed(1)} km from where ${activeReference} ends${endsAt}. Queue it after that trip so the truck does not drive back empty; the driver can message or negotiate now.`,
        };
      }
      return {
        score: 20,
        eligible: true,
        queued: true,
        vehicleId: vehicle.id,
        reason: activeReference
          ? `Queue this load after ${activeReference}. The driver can message or negotiate now, then accept after completing the active trip.`
          : 'Queue this load for the driver to accept after the active trip is completed.',
      };
    }
    const completedTrips = driver.driverAssignments.filter((assignment) => assignment.shipment.status === 'COMPLETED').length;
    const averageRating = driver.driverReviews.length
      ? driver.driverReviews.reduce((total, review) => total + review.rating, 0) / driver.driverReviews.length
      : null;
    const capacityKg = vehicle.capacityKg ?? cargoWeightKg;
    const capacityM3 = vehicle.capacityM3 ?? cargoVolumeM3;
    const weightUtilization = capacityKg > 0 ? cargoWeightKg / capacityKg : 0;
    const volumeUtilization = capacityM3 > 0 ? cargoVolumeM3 / capacityM3 : 0;
    const spareRatio = Math.max(0, 1 - Math.max(weightUtilization, volumeUtilization));
    const capacityScore = Math.round(35 - Math.min(spareRatio * 12, 12));
    const availabilityScore = Math.max(0, 20 - activeAssignments * 10);
    const ratingScore = averageRating === null ? 9 : Math.round((Math.min(5, averageRating) / 5) * 15);
    const experienceScore = Math.min(10, completedTrips * 2);
    const verificationScore = driver.verificationStatus === 'VERIFIED' ? 5 : 0;
    const pickupDistanceKm = this.driverPickupDistanceKm(driver, shipment);
    const proximityScore = pickupDistanceKm === null
      ? 5
      : pickupDistanceKm <= 10
        ? 15
        : pickupDistanceKm <= 25
          ? 12
          : pickupDistanceKm <= 50
            ? 9
            : pickupDistanceKm <= 100
              ? 5
              : 1;
    const score = Math.max(0, Math.min(100, capacityScore + availabilityScore + ratingScore + experienceScore + verificationScore + proximityScore));
    const capacityTons = Math.round(capacityKg / 100) / 10;
    const cargoTons = Math.round(cargoWeightKg / 100) / 10;
    const availability = activeAssignments === 0 ? 'Available now' : `${activeAssignments} active offer${activeAssignments === 1 ? '' : 's'}`;
    const rating = averageRating === null ? 'New driver' : `${averageRating.toFixed(1)} rating`;
    const proximity = pickupDistanceKm === null ? 'Location unavailable' : `${pickupDistanceKm.toFixed(1)} km from pickup`;
    return {
      score,
      eligible: true,
      vehicleId: vehicle.id,
      pickupDistanceKm,
      reason: `${capacityTons}t / ${capacityM3 || '?'}m³ ${vehicle.type} fits ${cargoTons}t${cargoVolumeM3 ? ` / ${cargoVolumeM3}m³` : ''} cargo · ${proximity} · ${availability} · ${rating}`,
    };
  }

  private driverPickupDistanceKm(driver: DriverMatchInput, shipment: AssignmentQueueShipmentRow) {
    const values = [
      driver.lastKnownLatitude,
      driver.lastKnownLongitude,
      shipment.pickupLatitude,
      shipment.pickupLongitude,
    ];
    if (!values.every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
    const updatedAt = driver.locationUpdatedAt ? new Date(driver.locationUpdatedAt).getTime() : 0;
    if (!updatedAt || Date.now() - updatedAt > 2 * 60 * 60 * 1000) return null;

    const radians = (degrees: number) => (degrees * Math.PI) / 180;
    const latitudeDelta = radians(shipment.pickupLatitude! - driver.lastKnownLatitude!);
    const longitudeDelta = radians(shipment.pickupLongitude! - driver.lastKnownLongitude!);
    const originLatitude = radians(driver.lastKnownLatitude!);
    const destinationLatitude = radians(shipment.pickupLatitude!);
    const haversine = Math.sin(latitudeDelta / 2) ** 2
      + Math.cos(originLatitude) * Math.cos(destinationLatitude) * Math.sin(longitudeDelta / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine));
  }

  private vehicleReadiness(vehicle: { documents?: Array<{ type: string; state: string; expires: Date | string | null }> }) {
    const required = ['REGISTRATION', 'INSURANCE', 'ROADWORTHINESS'];
    const now = Date.now();
    const documents = vehicle.documents ?? [];
    const verified = required.filter((type) => documents.some((document) =>
      document.type === type
      && document.state === 'VERIFIED'
      && (!document.expires || new Date(document.expires).getTime() > now),
    ));
    const nextExpiry = documents
      .filter((document) => document.expires && document.state === 'VERIFIED')
      .map((document) => new Date(document.expires!).getTime())
      .filter((value) => Number.isFinite(value) && value > now)
      .sort((left, right) => left - right)[0];
    return {
      ready: verified.length === required.length,
      verifiedRequired: verified.length,
      totalRequired: required.length,
      nextExpiry: nextExpiry ? new Date(nextExpiry).toISOString() : null,
      label: verified.length === required.length ? 'Verified for assignment' : `${verified.length}/${required.length} documents verified`,
    };
  }

  // Real operational alerts computed from actual trip data - deliberately narrower than
  // a typical "alerts" screen: only flags what can honestly be derived from data that
  // exists (GPS ping recency, elapsed time vs. quoted duration). TrackingService
  // separately emits conservative movement-away notifications from recent pings;
  // neither path claims full route-polyline geofencing. Document-expiry tracking is
  // omitted because Vehicle has no expiry column, rather than presenting fake data.
  async alerts(actor: OperationActor) {
    this.assertCanOperate(actor.role);
    const ACTIVE_STATUSES: ShipmentStatus[] = [
      'DRIVER_ASSIGNED',
      'DRIVER_EN_ROUTE',
      'ARRIVED_PICKUP',
      'PICKED_UP',
      'IN_TRANSIT',
      'ARRIVED_DESTINATION',
    ];
    const STALE_GPS_MINUTES = 20;
    const DELAY_BUFFER = 1.25;

    try {
      const [shipments, expiringDocuments] = await Promise.all([this.prisma.shipment.findMany({
        where: { status: { in: ACTIVE_STATUSES } },
        include: {
          timeline: { orderBy: { createdAt: 'asc' } },
          locationPings: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: { updatedAt: 'desc' },
        take: 100,
      }), this.prisma.$queryRawUnsafe<Array<{
        id: string; vehicleId: string; title: string; expires: Date; plateNumber: string;
      }>>(
        `select d."id", d."vehicleId", d."title", d."expires", v."plateNumber"
         from "VehicleDocument" d join "Vehicle" v on v."id" = d."vehicleId"
         where d."state" in ('VERIFIED'::"DriverDocumentState", 'EXPIRING'::"DriverDocumentState")
           and d."expires" is not null and d."expires" <= current_timestamp + interval '30 days'
         order by d."expires" asc limit 100`,
      ).catch(() => [])]);

      const now = Date.now();
      const alerts: Array<{ id: string; type: 'delayed' | 'stale_gps' | 'document_expiry'; icon: string; title: string; detail: string; shipmentId?: string; vehicleId?: string; targetUrl?: string; createdAt: string }> = [];

      for (const document of expiringDocuments) {
        const days = Math.ceil((new Date(document.expires).getTime() - now) / 86_400_000);
        alerts.push({
          id: `vehicle-doc-${document.id}`,
          type: 'document_expiry',
          icon: days < 0 ? 'error-outline' : 'event-busy',
          title: days < 0 ? 'Vehicle document expired' : 'Vehicle document expiring',
          detail: `${document.plateNumber} · ${document.title} · ${days < 0 ? `${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} overdue` : `${days} day${days === 1 ? '' : 's'} remaining`}`,
          vehicleId: document.vehicleId,
          targetUrl: '/dispatcher/vehicle-documents',
          createdAt: new Date(document.expires).toISOString(),
        });
      }

      for (const shipment of shipments) {
        const latestPing = shipment.locationPings[0];
        const pingAgeMinutes = latestPing ? (now - latestPing.createdAt.getTime()) / 60000 : null;
        if (pingAgeMinutes === null || pingAgeMinutes > STALE_GPS_MINUTES) {
          alerts.push({
            id: `stale-${shipment.id}`,
            type: 'stale_gps',
            icon: 'location-off',
            title: 'GPS signal stale',
            detail: latestPing
              ? `${shipment.reference} · Last update ${Math.round(pingAgeMinutes!)} min ago`
              : `${shipment.reference} · No location received yet`,
            shipmentId: shipment.id,
            createdAt: (latestPing?.createdAt ?? shipment.updatedAt).toISOString(),
          });
        }

        const movingSince = shipment.timeline.find((event) => event.status === 'IN_TRANSIT' || event.status === 'DRIVER_EN_ROUTE');
        if (movingSince && shipment.durationMinutes) {
          const elapsedMinutes = (now - movingSince.createdAt.getTime()) / 60000;
          if (elapsedMinutes > shipment.durationMinutes * DELAY_BUFFER) {
            alerts.push({
              id: `delayed-${shipment.id}`,
              type: 'delayed',
              icon: 'schedule',
              title: 'Shipment delayed',
              detail: `${shipment.reference} · ${Math.round(elapsedMinutes - shipment.durationMinutes)} min over estimate`,
              shipmentId: shipment.id,
              createdAt: movingSince.createdAt.toISOString(),
            });
          }
        }
      }

      return alerts.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    } catch (error) {
      this.logger.error(`alerts() failed: ${this.errorMessage(error)}`);
      return [];
    }
  }

  async workflowReadiness(actor: OperationActor) {
    this.assertCanOperate(actor.role);

    try {
      const [
        pendingKyc,
        verifiedDrivers,
        fundedUnassignedEscrows,
        offeredAssignments,
        acceptedAssignments,
        releaseReadyEscrows,
        openDisputes,
        openSupportTickets,
      ] = await Promise.all([
        this.prisma.user.count({
          where: { verificationStatus: { in: ['PENDING', 'IN_REVIEW', 'ACTION_NEEDED'] } },
        }),
        this.prisma.user.count({
          where: { role: 'DRIVER', isActive: true, verificationStatus: 'VERIFIED' },
        }),
        this.countRaw(
          `select count(*)::int as count
           from "Escrow" e
           join "Shipment" s on s."id" = e."shipmentId"
           where e."status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus")
             and s."adminApproved" = true
             and not exists (
               select 1 from "DriverAssignment" da
               where da."shipmentId" = e."shipmentId"
                 and da."status" in ('OFFERED'::"AssignmentStatus", 'ACCEPTED'::"AssignmentStatus")
             )`,
        ),
        this.prisma.driverAssignment.count({ where: { status: 'OFFERED' } }),
        this.prisma.driverAssignment.count({ where: { status: 'ACCEPTED' } }),
        this.countRaw(`select count(*)::int as count from "Escrow" where "status" = 'RELEASE_READY'::"EscrowStatus"`),
        this.countRaw(
          `select count(*)::int as count
           from "Dispute"
           where "status" in ('OPEN'::"DisputeStatus", 'IN_REVIEW'::"DisputeStatus")`,
        ),
        this.countRaw(
          `select count(*)::int as count
           from "SupportTicket"
           where "status" in ('OPEN'::"SupportTicketStatus", 'IN_PROGRESS'::"SupportTicketStatus")`,
        ),
      ]);

      const admin = actor.role === 'ADMIN';
      const nextActions = [
        {
          key: 'kyc-review',
          label: 'Review pending KYC',
          count: pendingKyc,
          priority: pendingKyc > 0 ? 'HIGH' : 'LOW',
          route: admin ? '/admin/verifications' : '/dispatcher/verifications',
        },
        {
          key: 'assign-funded-shipments',
          label: 'Assign funded shipments',
          count: fundedUnassignedEscrows,
          priority: fundedUnassignedEscrows > 0 ? 'HIGH' : 'LOW',
          route: admin ? '/admin/assignment' : '/dispatcher/assignment',
        },
        {
          key: 'driver-offers',
          label: 'Follow up driver offers',
          count: offeredAssignments,
          priority: offeredAssignments > 0 ? 'MEDIUM' : 'LOW',
          route: admin ? '/admin/assignment' : '/dispatcher/shipments',
        },
        {
          key: 'release-escrow',
          label: 'Release ready escrow',
          count: releaseReadyEscrows,
          priority: releaseReadyEscrows > 0 ? 'HIGH' : 'LOW',
          route: admin ? '/admin/finance' : '/dispatcher/assignment',
        },
        {
          key: 'disputes',
          label: 'Resolve open disputes',
          count: openDisputes,
          priority: openDisputes > 0 ? 'HIGH' : 'LOW',
          route: admin ? '/admin/operations' : '/dispatcher/disputes',
        },
        {
          key: 'support',
          label: 'Handle support tickets',
          count: openSupportTickets,
          priority: openSupportTickets > 0 ? 'MEDIUM' : 'LOW',
          route: admin ? '/admin/support' : '/dispatcher/support',
        },
      ];

      return {
        ok: true,
        generatedAt: new Date().toISOString(),
        metrics: {
          pendingKyc,
          verifiedDrivers,
          fundedUnassignedShipments: fundedUnassignedEscrows,
          offeredAssignments,
          acceptedAssignments,
          releaseReadyEscrows,
          openDisputes,
          openSupportTickets,
        },
        blockers: [
          ...(verifiedDrivers === 0 ? ['No verified drivers are available for assignment.'] : []),
          ...(pendingKyc > 0 ? ['Some users still need KYC review before full workflow access.'] : []),
        ],
        nextActions,
      };
    } catch (error) {
      // Used to fall back to fabricated metrics/next-actions on any read failure - an
      // admin/dispatcher checking platform readiness during a DB hiccup would see
      // made-up counts instead of an error.
      this.logger.error(`workflowReadiness() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load workflow readiness. Please try again.');
    }
  }

  async escrowLedger(actor: OperationActor) {
    this.assertCanOperate(actor.role);

    try {
      const rows = await this.prisma.$queryRawUnsafe<EscrowLedgerRow[]>(
        `select
          e."id", e."shipmentId", s."reference",
          concat(s."pickupLabel", ' to ', s."destinationLabel") as "route",
          s."cargoDescription" as "cargo",
          e."amount", e."currency", e."status"::text as "status",
          e."arrivalConfirmed", e."proofOfDeliveryUploaded", e."customerDeliveryConfirmed",
          e."disputeWindowClear", e."platformApproved", e."updatedAt"
        from "Escrow" e
        join "Shipment" s on s."id" = e."shipmentId"
        order by e."updatedAt" desc
        limit 100`,
      );

      return {
        totalHeld: rows
          .filter((row) => ['FUNDED', 'HELD', 'RELEASE_READY', 'DISPUTED'].includes(row.status))
          .reduce((sum, row) => sum + Number(row.amount ?? 0), 0),
        items: rows.map((row) => ({
          id: row.shipmentId,
          escrowId: row.id,
          reference: row.reference,
          route: row.route,
          cargo: row.cargo,
          amount: row.amount,
          currency: row.currency,
          status: row.status,
          updatedAt: this.isoDate(row.updatedAt),
          releaseChecks: {
            arrivalConfirmed: row.arrivalConfirmed,
            proofOfDeliveryUploaded: row.proofOfDeliveryUploaded,
            customerDeliveryConfirmed: row.customerDeliveryConfirmed,
            disputeWindowClear: row.disputeWindowClear,
            platformApproved: row.platformApproved,
          },
        })),
      };
    } catch (error) {
      // Used to fall back to a fabricated N350,500 "total held" figure and a fake escrow
      // line item on any read failure - this is a financial reporting screen; an admin
      // reconciling the platform's actual escrow liability during a DB hiccup would see
      // a made-up total instead of an error, with nothing distinguishing it from real
      // money genuinely held.
      this.logger.error(`escrowLedger() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load the escrow ledger. Please try again.');
    }
  }

  // Money-flow reconciliation for the admin finance screen: what came in, what is
  // still held, what left the platform, and whether escrow balances against
  // driver payouts. All figures are in the smallest currency unit (kobo).
  async financeSummary(actor: OperationActor) {
    this.assertCanOperate(actor.role);
    await ensurePlatformFeeColumn(this.prisma).catch(() => null);

    try {
      const [escrowRows, payoutRows, countRows, settlementRows] = await Promise.all([
        this.retryDatabaseRead(() => this.prisma.$queryRawUnsafe<Array<{
          commissionHeld: bigint | null;
          collected: bigint | null;
          held: bigint | null;
          disputed: bigint | null;
          released: bigint | null;
          refunded: bigint | null;
        }>>(
          `select
             coalesce(sum(coalesce("platformFeeKobo", 0)) filter (where "status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus", 'DISPUTED'::"EscrowStatus")), 0) as "commissionHeld",
             coalesce(sum("amount") filter (where "status" <> 'PENDING'::"EscrowStatus"), 0) as "collected",
             coalesce(sum("amount") filter (where "status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus")), 0) as "held",
             coalesce(sum("amount") filter (where "status" = 'DISPUTED'::"EscrowStatus"), 0) as "disputed",
             coalesce(sum("amount") filter (where "status" = 'RELEASED'::"EscrowStatus"), 0) as "released",
             coalesce(sum("amount") filter (where "status" = 'REFUNDED'::"EscrowStatus"), 0) as "refunded"
           from "Escrow"`,
        )),
        this.retryDatabaseRead(() => this.prisma.$queryRawUnsafe<Array<{
          paid: bigint | null;
          approved: bigint | null;
          pending: bigint | null;
          rejected: bigint | null;
          driverPaid: bigint | null;
          driverApproved: bigint | null;
          ownerPaid: bigint | null;
          ownerApproved: bigint | null;
        }>>(
          `select
             coalesce(sum(p."amountKobo") filter (where p."status" = 'PAID'::"PayoutStatus"), 0) as "paid",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'APPROVED'::"PayoutStatus"), 0) as "approved",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'PENDING'::"PayoutStatus"), 0) as "pending",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'REJECTED'::"PayoutStatus"), 0) as "rejected",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'PAID'::"PayoutStatus" and u."role" = 'DRIVER'::"UserRole"), 0) as "driverPaid",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'APPROVED'::"PayoutStatus" and u."role" = 'DRIVER'::"UserRole"), 0) as "driverApproved",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'PAID'::"PayoutStatus" and u."role" = 'TRUCK_OWNER'::"UserRole"), 0) as "ownerPaid",
             coalesce(sum(p."amountKobo") filter (where p."status" = 'APPROVED'::"PayoutStatus" and u."role" = 'TRUCK_OWNER'::"UserRole"), 0) as "ownerApproved"
           from "Payout" p
           join "User" u on u."id" = p."driverId"`,
        )),
        this.retryDatabaseRead(() => this.prisma.$queryRawUnsafe<Array<{
          fundedShipments: bigint | null;
          openDisputes: bigint | null;
          pendingPayouts: bigint | null;
        }>>(
          `select
             (select count(*) from "Escrow" where "status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus")) as "fundedShipments",
             (select count(*) from "Dispute" where "status" in ('OPEN'::"DisputeStatus", 'IN_REVIEW'::"DisputeStatus")) as "openDisputes",
             (select count(*) from "Payout" where "status" in ('PENDING'::"PayoutStatus", 'APPROVED'::"PayoutStatus")) as "pendingPayouts"`,
        )),
        this.retryDatabaseRead(() => this.prisma.$queryRawUnsafe<Array<{
          driverEntitlement: bigint | null;
          ownerEntitlement: bigint | null;
          commissionEarned: bigint | null;
        }>>(
          `with split as (
             select coalesce((select "value"::numeric from "PlatformSetting" where "key" = 'driverOwnerSharePercent'), 70) as "driverPercent"
           )
           select
             coalesce(sum(case
               when v."ownerId" is not null and v."ownerId" <> da."driverId"
                 then coalesce(e."driverPayKobo", round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * split."driverPercent"::numeric / 100))
               else (e."amount" - coalesce(e."platformFeeKobo", 0))
             end), 0) as "driverEntitlement",
             coalesce(sum(case
               when v."ownerId" is not null and v."ownerId" <> da."driverId"
                 then (e."amount" - coalesce(e."platformFeeKobo", 0)) - coalesce(e."driverPayKobo", round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * split."driverPercent"::numeric / 100))
               else 0
             end), 0) as "ownerEntitlement",
             coalesce(sum(coalesce(e."platformFeeKobo", 0)), 0) as "commissionEarned"
           from "Escrow" e
           join "Shipment" s on s."id" = e."shipmentId"
           join "DriverAssignment" da on da."shipmentId" = s."id" and da."status" = 'ACCEPTED'::"AssignmentStatus"
           left join "Vehicle" v on v."id" = da."vehicleId"
           cross join split
           where e."status" = 'RELEASED'::"EscrowStatus"`,
        )),
      ]);

      const n = (value: bigint | null | undefined) => Number(value ?? 0);
      const escrow = escrowRows[0] ?? {};
      const payout = payoutRows[0] ?? {};
      const counts = countRows[0] ?? {};
      const settlements = settlementRows[0] ?? {};

      const collected = n(escrow.collected);
      const held = n(escrow.held);
      const disputed = n(escrow.disputed);
      const released = n(escrow.released);
      const refunded = n(escrow.refunded);
      const paid = n(payout.paid);
      const approved = n(payout.approved);
      const driverLiability = Math.max(0, n(settlements.driverEntitlement) - n(payout.driverPaid) - n(payout.driverApproved));
      const ownerLiability = Math.max(0, n(settlements.ownerEntitlement) - n(payout.ownerPaid) - n(payout.ownerApproved));

      return {
        currency: 'NGN',
        escrow: {
          collectedKobo: collected,
          heldKobo: held,
          disputedKobo: disputed,
          releasedKobo: released,
          refundedKobo: refunded,
          // Every non-pending escrow should sit in exactly one of the buckets
          // below; a non-zero delta means an Escrow row is in an unexpected state.
          reconciliationDeltaKobo: collected - (held + disputed + released + refunded),
        },
        payouts: {
          paidKobo: paid,
          approvedAwaitingDisbursementKobo: approved,
          pendingReviewKobo: n(payout.pending),
          rejectedKobo: n(payout.rejected),
        },
        // Trako's commission: kept from released payments, and still inside payments held.
        commission: {
          earnedKobo: n(settlements.commissionEarned),
          heldKobo: n(escrow.commissionHeld),
        },
        driverSettlementLiabilityKobo: driverLiability,
        ownerSettlementLiabilityKobo: ownerLiability,
        totalSettlementLiabilityKobo: driverLiability + ownerLiability,
        counts: {
          fundedShipments: n(counts.fundedShipments),
          openDisputes: n(counts.openDisputes),
          pendingPayouts: n(counts.pendingPayouts),
        },
        generatedAt: new Date().toISOString(),
      };
    } catch (error) {
      this.logger.error(`financeSummary() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load the finance summary. Please try again.');
    }
  }

  // Read-only fraud signals computed from existing data (no dedicated table). Each
  // load recomputes; "resolving" a signal means fixing the underlying record
  // (merging accounts, re-verifying a payout account, resolving disputes).
  async fraudSignals(actor: OperationActor) {
    this.assertCanOperate(actor.role);

    try {
      const [sharedIds, sharedBvns, unverifiedPayouts, repeatDisputers] = await Promise.all([
        this.prisma.$queryRawUnsafe<Array<{ idType: string; idNumber: string; accounts: bigint; emails: string[] }>>(
          `select ks."idType", ks."idNumber",
                  count(distinct ks."userId") as "accounts",
                  array_agg(distinct u."email") as "emails"
           from "KycSubmission" ks
           join "User" u on u."id" = ks."userId"
           where length(trim(ks."idNumber")) >= 5
           group by ks."idType", ks."idNumber"
           having count(distinct ks."userId") > 1
           order by count(distinct ks."userId") desc
           limit 25`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ bvn: string; accounts: bigint; emails: string[] }>>(
          `select ks."bvn",
                  count(distinct ks."userId") as "accounts",
                  array_agg(distinct u."email") as "emails"
           from "KycSubmission" ks
           join "User" u on u."id" = ks."userId"
           where ks."bvn" is not null and length(trim(ks."bvn")) >= 5
           group by ks."bvn"
           having count(distinct ks."userId") > 1
           limit 25`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ userId: string; email: string; bankName: string; holderName: string }>>(
          `select b."userId", u."email", b."bankName", b."holderName"
           from "BankAccount" b
           join "User" u on u."id" = b."userId"
           where b."verified" = false
           order by b."updatedAt" desc
           limit 25`,
        ),
        this.prisma.$queryRawUnsafe<Array<{ customerId: string; email: string; disputes: bigint }>>(
          `select s."customerId", u."email", count(*) as "disputes"
           from "Dispute" d
           join "Shipment" s on s."id" = d."shipmentId"
           join "User" u on u."id" = s."customerId"
           group by s."customerId", u."email"
           having count(*) >= 3
           order by count(*) desc
           limit 25`,
        ),
      ]);

      type Signal = {
        id: string;
        severity: 'HIGH' | 'MEDIUM' | 'LOW';
        category: string;
        title: string;
        detail: string;
        affectedUserIds?: string[];
        affectedUserEmails?: string[];
      };
      const signals: Signal[] = [];

      for (const row of sharedIds) {
        signals.push({
          id: `dup-id:${row.idType}:${row.idNumber}`,
          severity: 'HIGH',
          category: 'Identity',
          title: `Same ${row.idType.replace(/_/g, ' ').toLowerCase()} on ${Number(row.accounts)} accounts`,
          detail: `ID number ending ${row.idNumber.slice(-4)} was submitted for KYC by ${Number(row.accounts)} different accounts.`,
          affectedUserEmails: row.emails,
        });
      }
      for (const row of sharedBvns) {
        signals.push({
          id: `dup-bvn:${row.bvn}`,
          severity: 'HIGH',
          category: 'Identity',
          title: `Same BVN on ${Number(row.accounts)} accounts`,
          detail: `BVN ending ${row.bvn.slice(-4)} is shared across ${Number(row.accounts)} accounts.`,
          affectedUserEmails: row.emails,
        });
      }
      for (const row of unverifiedPayouts) {
        signals.push({
          id: `payout-mismatch:${row.userId}`,
          severity: 'MEDIUM',
          category: 'Payout',
          title: 'Payout account name mismatch',
          detail: `${row.email} set a ${row.bankName} account ("${row.holderName}") that did not match their verified identity.`,
          affectedUserIds: [row.userId],
          affectedUserEmails: [row.email],
        });
      }
      for (const row of repeatDisputers) {
        signals.push({
          id: `repeat-disputer:${row.customerId}`,
          severity: 'MEDIUM',
          category: 'Disputes',
          title: `${Number(row.disputes)} disputes filed by one customer`,
          detail: `${row.email} has filed ${Number(row.disputes)} delivery disputes - review for refund abuse.`,
          affectedUserIds: [row.customerId],
          affectedUserEmails: [row.email],
        });
      }

      const counts = {
        high: signals.filter((s) => s.severity === 'HIGH').length,
        medium: signals.filter((s) => s.severity === 'MEDIUM').length,
        low: signals.filter((s) => s.severity === 'LOW').length,
        total: signals.length,
      };

      return { generatedAt: new Date().toISOString(), counts, signals };
    } catch (error) {
      this.logger.error(`fraudSignals() failed: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not load fraud signals. Please try again.');
    }
  }

  async progressTrip(
    shipmentId: string,
    body: { status?: ShipmentStatus; note?: string; location?: string },
    actor: OperationActor,
  ) {
    this.assertCanProgressTrip(actor.role);
    // assertCanProgressTrip only checks role - a DRIVER account still needs an actual
    // ACCEPTED assignment on this shipment, otherwise any driver could advance (and even
    // mark DELIVERED/COMPLETED, which feeds escrow release) a trip they were never given.
    if (actor.role === 'DRIVER') {
      const assignment = await this.prisma.driverAssignment.findFirst({
        where: { shipmentId, driverId: actor.sub, status: 'ACCEPTED' },
        select: { id: true },
      }).catch(() => null);
      if (!assignment) throw new ForbiddenException('You are not the assigned driver for this shipment.');
    }
    const status = body.status ?? 'IN_TRANSIT';
    const note = optionalText(body.note, { label: 'Note', max: 1000 });
    const location = optionalText(body.location, { label: 'Location', max: 200 });

    // This route used to write whatever status it was sent, so an assigned driver could
    // rewind a trip or jump it straight to COMPLETED or a payment state. Drivers may only
    // move forward along their own trip steps; operations staff also get the general
    // status rules (cancellation, disputes, completion).
    const current = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { id: true, reference: true, status: true, updatedAt: true },
    });
    if (!current) throw new NotFoundException('Shipment not found.');
    // A retried or double-tapped step changes nothing and tells no one again.
    if (current.status === status) {
      return { id: current.id, reference: current.reference, status: current.status, updatedAt: current.updatedAt.toISOString() };
    }
    const allowed = isForwardTripStep(current.status, status)
      || (actor.role !== 'DRIVER' && this.shipments.isAllowedTransition(current.status, status));
    if (!allowed) throw new BadRequestException(`Shipment cannot move from ${current.status} to ${status}.`);

    // The status update is the actual point of this call: if it fails, the caller must
    // see a real error rather than a fabricated "success" that was never persisted.
    // Matching on the status just read means a concurrent update cannot be overwritten.
    let shipment;
    try {
      shipment = await this.prisma.shipment.update({
        where: { id: shipmentId, status: current.status },
        data: {
          status,
          timeline: {
            create: {
              status,
              note: note ?? this.statusNote(status),
            },
          },
        },
        include: { timeline: { orderBy: { createdAt: 'asc' } } },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new ConflictException('This shipment was just updated. Refresh it and try again.');
      }
      this.logger.error(`progressTrip(${shipmentId}) failed to persist status ${status}: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not update shipment progress. Please try again.');
    }

    // Audit logging and the customer notification are supplementary: log and continue
    // rather than telling the caller the whole update failed when the status did save.
    try {
      await this.audit(actor, 'SHIPMENT_PROGRESS_UPDATED', 'Shipment', shipmentId, {
        status,
        note,
        location,
      });

      const alert = customerStatusAlert(status, shipment.reference);
      await this.notifications.create({
        userId: shipment.customerId,
        title: alert?.title ?? 'Shipment status updated',
        body: alert?.body ?? note ?? this.statusNote(status),
        tone: alert?.tone ?? (status === 'COMPLETED' ? 'SUCCESS' : 'INFO'),
        entity: 'Shipment',
        entityId: shipmentId,
        actionUrl: `/customer/shipment/${shipmentId}`,
        preferenceKey: 'shipmentStatusUpdates',
      });
    } catch (error) {
      this.logger.error(`progressTrip(${shipmentId}) status saved but audit/notification failed: ${this.errorMessage(error)}`);
    }

    return {
      id: shipment.id,
      reference: shipment.reference,
      status: shipment.status,
      updatedAt: shipment.updatedAt.toISOString(),
      timeline: shipment.timeline.map((event) => ({
        id: event.id,
        status: event.status,
        note: event.note,
        createdAt: event.createdAt.toISOString(),
      })),
    };
  }

  // A dispute freezes the payment, so the customer and the assigned driver both need to
  // know - except whichever of them opened it.
  private async notifyDisputeParties(shipmentId: string, reference: string, disputeId: string, openedBy: string) {
    const [parties] = await this.prisma.$queryRawUnsafe<Array<{ customerId: string; driverId: string | null }>>(
      `select s."customerId",
              (select da."driverId" from "DriverAssignment" da
               where da."shipmentId" = s."id" and da."status" = 'ACCEPTED'
               order by da."acceptedAt" desc nulls last limit 1) as "driverId"
       from "Shipment" s where s."id" = $1`,
      shipmentId,
    );
    if (!parties) return;
    const sends: Promise<unknown>[] = [];
    if (parties.customerId !== openedBy) {
      sends.push(this.notifications.create({
        userId: parties.customerId,
        title: 'Dispute opened on your shipment',
        body: `A dispute was opened on ${reference}. The payment stays in escrow until Trako reviews it.`,
        tone: 'WARNING',
        entity: 'Dispute',
        entityId: disputeId,
        actionUrl: `/customer/shipment/${shipmentId}`,
        preferenceKey: 'escrowPayments',
      }));
    }
    if (parties.driverId && parties.driverId !== openedBy) {
      sends.push(this.notifications.create({
        userId: parties.driverId,
        role: 'DRIVER',
        title: 'Dispute opened on your delivery',
        body: `A dispute was opened on ${reference}. Payment for it is on hold until Trako reviews it.`,
        tone: 'WARNING',
        entity: 'Dispute',
        entityId: disputeId,
        actionUrl: '/driver/earnings',
        preferenceKey: 'escrowPayments',
      }));
    }
    await Promise.all(sends);
  }

  async createDispute(body: Record<string, unknown>, actor: OperationActor) {
    const id = ticketId('DSP');
    const reason = optionalText(body.reason, { label: 'Reason', max: 200 }) ?? 'Shipment support dispute';
    const description = optionalText(body.description, { label: 'Description', max: 4000 });
    const priority = oneOf(body.priority, ['LOW', 'MEDIUM', 'HIGH'] as const, 'MEDIUM', 'Priority');
    const shipmentIdentifier = shipmentRef(body.shipmentId) ?? undefined;
    const shipment = shipmentIdentifier
      ? await this.prisma.shipment.findFirst({
          where: { OR: [{ id: shipmentIdentifier }, { reference: shipmentIdentifier }] },
          select: { id: true, reference: true, customerId: true, assignments: { select: { driverId: true, status: true } } },
        })
      : null;
    if (shipmentIdentifier && !shipment) throw new BadRequestException('Shipment was not found.');
    // Opening a dispute freezes the shipment's escrow, so only the shipment's own
    // customer, its accepted driver or operations staff may do it. Any signed-in
    // account used to be able to freeze anyone's payment.
    if (shipment && actor.role !== 'ADMIN' && actor.role !== 'DISPATCHER') {
      const isCustomer = shipment.customerId === actor.sub;
      const isDriver = shipment.assignments.some((assignment) => assignment.driverId === actor.sub && assignment.status === 'ACCEPTED');
      if (!isCustomer && !isDriver) throw new ForbiddenException('You do not have access to this shipment.');
    }
    const shipmentId = shipment?.id;

    if (shipmentId) {
      const [existing] = await this.prisma.$queryRawUnsafe<OperationDisputeRow[]>(
        `select "id", "status"::text as "status", "priority", "reason", "createdAt"
         from "Dispute"
         where "shipmentId" = $1 and "status" in ('OPEN'::"DisputeStatus", 'IN_REVIEW'::"DisputeStatus")
         order by "createdAt" desc
         limit 1`,
        shipmentId,
      );
      if (existing) {
        return {
          id: existing.id,
          shipmentId: shipment.reference,
          status: existing.status,
          priority: existing.priority,
          reason: existing.reason,
          createdAt: new Date(existing.createdAt).toISOString(),
        };
      }
    }

    // The insert is the actual dispute record: if it fails, the caller must see a real
    // error rather than a fabricated "OPEN" dispute that was never saved.
    try {
      await this.prisma.$queryRawUnsafe(
        `insert into "Dispute" ("id", "shipmentId", "userId", "reason", "description", "priority", "status", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, 'OPEN'::"DisputeStatus", current_timestamp)`,
        id,
        shipmentId ?? null,
        actor.sub.startsWith('preview-') ? null : actor.sub,
        reason,
        description,
        priority,
      );
    } catch (error) {
      this.logger.error(`createDispute() failed to persist dispute: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not open the dispute. Please try again.');
    }

    // Audit log, shipment status flip, and the dispatcher notification are supplementary:
    // log and continue rather than telling the caller the dispute itself failed to save.
    try {
      await this.audit(actor, 'DISPUTE_CREATED', 'Dispute', id, {
        shipmentId,
        reason,
        priority,
        description,
      });

      if (shipmentId) {
        await Promise.all([
          this.prisma.shipment.update({
            where: { id: shipmentId },
            data: {
              status: 'DISPUTED',
              timeline: {
                create: {
                  status: 'DISPUTED',
                  note: description ?? reason,
                },
              },
            },
          }),
          this.prisma.$executeRawUnsafe(
            `update "Escrow" set "status" = 'DISPUTED'::"EscrowStatus", "updatedAt" = current_timestamp
             where "shipmentId" = $1 and "status" not in ('RELEASED'::"EscrowStatus", 'REFUNDED'::"EscrowStatus")`,
            shipmentId,
          ),
        ]);
      }

      await this.notifications.create({
        role: 'DISPATCHER',
        title: 'New dispute opened',
        body: reason,
        tone: 'WARNING',
        entity: 'Dispute',
        entityId: id,
        actionUrl: `/dispatcher/disputes`,
        preferenceKey: 'escrowPayments',
      });
      if (shipment) await this.notifyDisputeParties(shipment.id, shipment.reference, id, actor.sub);
    } catch (error) {
      this.logger.error(`createDispute(${id}) saved but follow-up steps failed: ${this.errorMessage(error)}`);
    }

    return {
      id,
      shipmentId: shipment?.reference,
      status: 'OPEN',
      priority,
      reason,
      createdAt: new Date().toISOString(),
    };
  }

  async resolveDispute(id: string, body: Record<string, unknown>, actor: OperationActor) {
    this.assertCanOperate(actor.role);
    const decision = String(body.decision ?? '').toUpperCase();
    const resolution = optionalText(body.resolution, { label: 'Resolution', max: 1000 }) ?? 'Resolved by operations.';
    const shipmentIdentifier = body.shipmentId ? String(body.shipmentId) : undefined;
    const shipment = shipmentIdentifier
      ? await this.prisma.shipment.findFirst({
          where: { OR: [{ id: shipmentIdentifier }, { reference: shipmentIdentifier }] },
          select: { id: true, reference: true, customerId: true },
        })
      : null;
    if (shipmentIdentifier && !shipment) throw new BadRequestException('Shipment was not found.');
    const shipmentStatus: ShipmentStatus = decision === 'REFUND'
      ? 'CANCELLED'
      : decision === 'RELEASE'
        ? 'COMPLETED'
        : 'IN_TRANSIT';

    // A REFUND/RELEASE decision is a real financial action, not just a status label - it
    // must actually move the Escrow record, not only the Shipment's displayed status. This
    // previously set shipmentStatus to COMPLETED/CANCELLED and told the customer "resolved"
    // without ever touching Escrow, so the money's own tracked state silently never changed
    // to match. Run before the dispute is marked resolved, so a failure here means the
    // dispute stays open rather than showing "resolved" over a financial action that never
    // happened.
    if (shipment && (decision === 'RELEASE' || decision === 'REFUND')) {
      if (decision === 'RELEASE') await this.shipments.releaseEscrow(shipment.id, actor.role, resolution);
      else await this.shipments.refundEscrow(shipment.id, actor.role, resolution);
    }

    try {
      const updated = await this.prisma.$executeRawUnsafe(
        `update "Dispute"
         set "status" = 'RESOLVED'::"DisputeStatus",
             "resolution" = $1,
             "resolvedAt" = current_timestamp,
             "updatedAt" = current_timestamp
         where "id" = $2`,
        resolution,
        id,
      );
      if (updated === 0) {
        if (!shipment) throw new BadRequestException('Dispute was not found.');
        await this.prisma.$executeRawUnsafe(
          `insert into "Dispute"
             ("id", "shipmentId", "userId", "reason", "description", "priority", "status", "resolution", "resolvedAt", "updatedAt")
           values
             ($1, $2, $3, 'Legacy delivery dispute', 'Imported from a shipment that was already marked as disputed.',
              'MEDIUM', 'RESOLVED'::"DisputeStatus", $4, current_timestamp, current_timestamp)`,
          id,
          shipment.id,
          shipment.customerId,
          resolution,
        );
      }
    } catch (error) {
      this.logger.error(`resolveDispute(${id}) failed to persist resolution: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not resolve the dispute. Please try again.');
    }

    try {
      await this.audit(actor, 'DISPUTE_RESOLVED', 'Dispute', id, {
        decision: decision || 'RESUME',
        resolution,
        shipmentId: shipment?.id,
      });

      // RELEASE/REFUND already updated the shipment's status and timeline as part of the
      // real escrow mutation above - only a RESUME decision (no financial action) needs
      // this shipment update done here.
      if (shipment && decision !== 'RELEASE' && decision !== 'REFUND') {
        await this.prisma.shipment.update({
          where: { id: shipment.id },
          data: {
            status: shipmentStatus,
            timeline: {
              create: {
                status: shipmentStatus,
                note: resolution,
              },
            },
          },
        });
      }

      let recipientUserId = shipment?.customerId;
      if (!recipientUserId) {
        const [recipient] = await this.prisma.$queryRawUnsafe<{ userId: string | null; customerId: string | null }[]>(
          `select d."userId", s."customerId"
           from "Dispute" d
           left join "Shipment" s on s."id" = d."shipmentId"
           where d."id" = $1
           limit 1`,
          id,
        );
        recipientUserId = recipient?.userId ?? recipient?.customerId ?? undefined;
      }
      if (recipientUserId) {
        await this.notifications.create({
          userId: recipientUserId,
          title: 'Dispute resolved',
          body: resolution,
          tone: 'SUCCESS',
          entity: 'Dispute',
          entityId: id,
          preferenceKey: 'escrowPayments',
        });
      }
    } catch (error) {
      this.logger.error(`resolveDispute(${id}) resolved but follow-up steps failed: ${this.errorMessage(error)}`);
    }

    return {
      id,
      status: 'RESOLVED',
      resolution,
      decision: decision || 'RESUME',
      shipmentStatus,
      shipmentId: shipment?.reference,
      resolvedAt: new Date().toISOString(),
    };
  }

  async createSupportTicket(body: Record<string, unknown>, actor: OperationActor) {
    // Same rules as /v1/support/contact (25 Nov): known channel, bounded message, and a linked
    // shipment must be one this user can see (an unknown id used to fail the insert).
    const channel = supportChannel(body.channel);
    const topic = supportTopic(body.topic, 'General support');
    const message = supportMessage(body.message);
    const ref = shipmentRef(body.shipmentId);
    const shipmentId = await accessibleShipmentId(this.prisma as unknown as ShipmentLookup, actor.sub, actor.role, ref);
    if (ref && !shipmentId) throw new BadRequestException('That shipment was not found on your account.');
    const id = ticketId('SUP');

    // The insert is the actual ticket: if it fails, the caller must see a real error
    // rather than a fabricated "OPEN" ticket that was never saved.
    try {
      await this.prisma.$queryRawUnsafe(
        `insert into "SupportTicket" ("id", "shipmentId", "userId", "topic", "channel", "message", "status", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, 'OPEN'::"SupportTicketStatus", current_timestamp)`,
        id,
        shipmentId,
        actor.sub.startsWith('preview-') ? null : actor.sub,
        topic,
        channel,
        message,
      );
    } catch (error) {
      this.logger.error(`createSupportTicket() failed to persist ticket: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not create the support ticket. Please try again.');
    }

    try {
      await this.audit(actor, 'SUPPORT_TICKET_CREATED', 'SupportTicket', id, {
        topic,
        channel,
        message,
        shipmentId,
      });

      await this.notifications.create({
        role: 'DISPATCHER',
        title: 'New support ticket',
        body: topic,
        tone: 'INFO',
        entity: 'SupportTicket',
        entityId: id,
        actionUrl: `/dispatcher/support`,
      });
    } catch (error) {
      this.logger.error(`createSupportTicket(${id}) saved but follow-up steps failed: ${this.errorMessage(error)}`);
    }

    return {
      id,
      status: 'OPEN',
      topic,
      channel,
      createdAt: new Date().toISOString(),
    };
  }

  private assertCanOperate(role: UserRole) {
    if (role !== 'ADMIN' && role !== 'DISPATCHER') {
      throw new ForbiddenException('Only operations users can perform this action.');
    }
  }

  private assertCanProgressTrip(role: UserRole) {
    if (role !== 'ADMIN' && role !== 'DISPATCHER' && role !== 'DRIVER') {
      throw new ForbiddenException('Only operations users and assigned drivers can update trip progress.');
    }
  }

  private statusNote(status: ShipmentStatus) {
    if (status === 'ARRIVED_PICKUP') return 'Driver arrived at pickup.';
    if (status === 'PICKED_UP') return 'Cargo picked up.';
    if (status === 'ARRIVED_DESTINATION') return 'Driver arrived at destination.';
    if (status === 'DELIVERED') return 'Delivery completed, awaiting confirmation.';
    if (status === 'COMPLETED') return 'Shipment completed.';
    return 'Shipment status updated.';
  }

  private isoDate(value: Date | string | null) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return new Date().toISOString();
    return date.toISOString();
  }

  private async audit(actor: OperationActor, action: string, entity: string, entityId: string, metadata: unknown) {
    await this.prisma.auditLog.create({
      data: {
        actorId: actor.sub.startsWith('preview-') ? undefined : actor.sub,
        action,
        entity,
        entityId,
        metadata: this.toJson(metadata),
      },
    });
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  private async retryDatabaseRead<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 75));
      return read();
    }
  }

  private async countRaw(query: string) {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ count: number | bigint | string }>>(query);
    return Number(rows[0]?.count ?? 0);
  }

  private toJson(value: unknown): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
  }

}

