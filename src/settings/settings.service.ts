import { BadRequestException, ForbiddenException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { internalError, isUniqueClash, koboAmount, mediaLink, optionalText, requiredText } from '../common/input-rules';
import { parseCapacityKg, parseCapacityM3 } from '../common/truck-capacity';
import { ConfigService } from '@nestjs/config';
import { Prisma, PayoutStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuthService } from '../auth/auth.service';
import { findLegalDocument, LEGAL_DOCUMENTS } from '../legal/legal-content';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TEMPLATES } from '../notifications/notification-templates';
import { PrismaService } from '../prisma/prisma.service';
import { ensurePaymentModeColumns, paystackMode } from '../integrations/paystack-mode';
import { ensurePlatformFeeColumn } from '../integrations/platform-commission';
import { PRICING_SETTING_DEFAULTS, PRICING_SETTING_DEFINITIONS } from '../integrations/pricing-settings';
import { DEFAULT_JOB_BOARD_MINUTES, JOB_BOARD_MINUTES_KEY } from '../shipments/job-board-store';
import {
  accessibleShipmentId,
  MAX_INT_KOBO,
  safetyLocation,
  safetyMessage,
  shipmentRef,
  supportChannel,
  supportMessage,
  supportTopic,
  ticketId,
  type ShipmentLookup,
} from '../common/support-input';
import { DEFAULT_JOB_BOARD_PRICE_RANGE_PERCENT, JOB_BOARD_PRICE_RANGE_KEY, MAX_JOB_BOARD_PRICE_RANGE_PERCENT } from '../shipments/job-board-price';
import { accountDeletionBlockers } from '../auth/account-deletion-guards';

type Role = 'CUSTOMER' | 'DRIVER' | 'TRUCK_OWNER' | 'DISPATCHER' | 'ADMIN';
const PREFERENCE_KEYS = [
  'shipmentStatusUpdates',
  'liveTrackingAlerts',
  'driverOffers',
  'escrowPayments',
  'receipts',
  'push',
  'sms',
  'email',
] as const;
type PreferenceKey = (typeof PREFERENCE_KEYS)[number];
const PAYOUT_SCHEDULES = ['daily', 'weekly', 'biweekly', 'monthly'];

type SavedAddressRecord = {
  id: string;
  label: string;
  line: string;
  city: string;
  address?: string;
  icon?: string;
  isDefaultPickup?: boolean;
};

type PaymentMethodRecord = {
  id: string;
  brand: string;
  maskedNumber: string;
  detail?: string;
  type: string;
  isDefault?: boolean;
  expiry?: string;
  holderName?: string;
};

type DriverEscrowEarningRow = {
  shipmentId: string;
  reference: string;
  route: string;
  amount: number;
  currency: string;
  status: string;
  updatedAt: Date;
};

type SettlementBeneficiary = 'DRIVER' | 'TRUCK_OWNER';

type VehicleExpenseInput = {
  category?: string;
  amountKobo?: number;
  amount?: number;
  description?: string;
  serviceDate?: string;
  odometerKm?: number;
  receiptUrl?: string;
  nextServiceDate?: string;
};

type SupportTicketRow = {
  id: string;
  shipmentId: string | null;
  userId: string | null;
  topic: string;
  channel: string;
  message: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
  userName: string | null;
  userEmail: string | null;
  shipmentReference?: string | null;
};

type SafetyAlertInput = {
  message?: string;
  shipmentId?: string;
  latitude?: number;
  longitude?: number;
};

const notificationPreferences: Record<PreferenceKey, boolean> = {
  shipmentStatusUpdates: true,
  liveTrackingAlerts: true,
  driverOffers: true,
  escrowPayments: true,
  receipts: false,
  push: true,
  sms: false,
  email: true,
};

@Injectable()
export class SettingsService {
  // Driver and vehicle document files must be Trako's own uploads (the media upload
  // endpoint), not any link a client sends: an outside URL could show reviewers a
  // lookalike page or tell a third party who opened it. Mirrors the storage location
  // used by CommunicationService when it stores an upload.
  private assertTrakoUpload(fileUrl: string) {
    const storageUrl = (
      this.config.get<string>('SUPABASE_URL') ??
      this.config.get<string>('EXPO_PUBLIC_SUPABASE_URL') ??
      this.config.get<string>('NEXT_PUBLIC_SUPABASE_URL') ??
      ''
    ).replace(/\/$/, '');
    const bucket = this.config.get<string>('SUPABASE_STORAGE_BUCKET') ?? 'tracko-media';
    const trakoUpload = storageUrl && this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY')
      ? fileUrl.startsWith(`${storageUrl}/storage/v1/object/public/${bucket}/`) && !fileUrl.includes('..')
      // Without object storage, uploads are stored inline as data URIs.
      : fileUrl.startsWith('data:');
    if (!trakoUpload) throw new BadRequestException('Upload the document file in Trako, then submit it.');
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  // This used to catch ANY read failure and fall back to hardcoded fake stats per role
  // ("12 trips, 5.0 rating", "3 trucks", "8 open, 1 alert, 24 resolved" for admin) - the
  // very first screen every user sees after logging in would silently show made-up
  // numbers instead of an error during a real DB hiccup.
  async accountOverview(role: Role, userId: string, authRole?: Role) {
    try {
      const activeRole = authRole ?? role;
      const unread = await this.notifications.unreadCount(userId, activeRole);
      const notificationBadge = unread.unreadCount ? String(unread.unreadCount) : undefined;

      if (role === 'CUSTOMER') {
        const [totalShipments, activeShipments, walletRows] = await Promise.all([
          this.prisma.shipment.count({ where: { customerId: userId } }),
          this.prisma.shipment.count({
            where: {
              customerId: userId,
              status: { in: ['ESCROW_FUNDED', 'DRIVER_ASSIGNED', 'DRIVER_EN_ROUTE', 'ARRIVED_PICKUP', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED_DESTINATION', 'DELIVERED'] },
            },
          }),
          this.prisma.$queryRawUnsafe<{ total: bigint | number | null }[]>(
            `select coalesce(sum(e."amount"), 0)::bigint as "total"
             from "Escrow" e
             join "Shipment" s on s."id" = e."shipmentId"
             where s."customerId" = $1 and e."status" in ('FUNDED', 'HELD', 'RELEASE_READY')`,
            userId,
          ),
        ]);
        return {
          stats: [
            { label: 'Shipments', value: String(totalShipments) },
            { label: 'Active', value: String(activeShipments) },
            { label: 'Wallet', value: this.formatMoney(Number(walletRows[0]?.total ?? 0)) },
          ],
          badges: { notifications: notificationBadge },
          values: {},
        };
      }

      if (role === 'DRIVER') {
        const [trips, acceptedTrips, missingDocumentRows] = await Promise.all([
          this.prisma.driverAssignment.count({ where: { driverId: userId, status: 'ACCEPTED' } }),
          this.prisma.driverAssignment.count({ where: { driverId: userId, status: 'ACCEPTED', shipment: { status: { in: ['PICKED_UP', 'IN_TRANSIT', 'ARRIVED_DESTINATION', 'DELIVERED'] } } } }),
          this.prisma.$queryRawUnsafe<{ count: bigint | number }[]>(
            `select count(*)::bigint as "count"
             from "DriverDocument"
             where "userId" = $1 and "state" in ('MISSING', 'EXPIRING')`,
            userId,
          ),
        ]);
        const missingDocuments = Number(missingDocumentRows[0]?.count ?? 0);
        return {
          stats: [
            { label: 'Trips', value: String(trips) },
            { label: 'Active', value: String(acceptedTrips) },
            { label: 'Docs', value: missingDocuments ? `${missingDocuments} due` : 'OK' },
          ],
          badges: { notifications: notificationBadge, driverDocuments: missingDocuments ? String(missingDocuments) : undefined },
          values: { regionShift: 'Lagos', driverDocuments: missingDocuments ? `${missingDocuments} due` : 'OK' },
        };
      }

      if (role === 'TRUCK_OWNER') {
        const [trucks, assigned, dueDocs] = await Promise.all([
          this.prisma.vehicle.count({ where: { ownerId: userId } }),
          this.prisma.vehicle.count({ where: { ownerId: userId, assignedDriverId: { not: null } } }),
          this.prisma.vehicle.count({ where: { ownerId: userId, isActive: false } }),
        ]);
        return {
          stats: [
            { label: 'Trucks', value: String(trucks) },
            { label: 'Assigned', value: String(assigned) },
            { label: 'Docs', value: dueDocs ? `${dueDocs} due` : 'OK' },
          ],
          badges: { notifications: notificationBadge, truckDocuments: dueDocs ? String(dueDocs) : undefined },
          values: { truckDocuments: dueDocs ? `${dueDocs} due` : 'OK' },
        };
      }

      if (role === 'ADMIN' || role === 'DISPATCHER') {
        const [openShipments, alertRows, resolvedRows] = await Promise.all([
          this.prisma.shipment.count({ where: { status: { notIn: ['COMPLETED', 'CANCELLED'] } } }),
          this.prisma.$queryRawUnsafe<{ count: bigint | number }[]>(
            `select count(*)::bigint as "count" from "Dispute" where "status" in ('OPEN', 'IN_REVIEW')`,
          ),
          this.prisma.$queryRawUnsafe<{ count: bigint | number }[]>(
            `select count(*)::bigint as "count" from "Dispute" where "status" = 'RESOLVED'`,
          ),
        ]);
        const alerts = Number(alertRows[0]?.count ?? 0);
        const resolved = Number(resolvedRows[0]?.count ?? 0);
        return {
          stats: [
            { label: 'Open', value: String(openShipments) },
            { label: 'Alerts', value: String(alerts) },
            { label: 'Resolved', value: String(resolved) },
          ],
          badges: { notifications: notificationBadge, alerts: alerts ? String(alerts) : undefined, fraudAlerts: '0' },
          values: {},
        };
      }
    } catch (error) {
      throw internalError(`Could not load your dashboard.`, error);
    }
    // Every branch above returns; an unrecognized role falls through to here.
    throw new BadRequestException('Unsupported account role.');
  }

  // This used to fall back to a fake identity - a hardcoded name/email/phone/verification
  // status ("Trako Preview User", VERIFIED) belonging to nobody - on any DB read failure
  // or a genuinely-missing user row. A real authenticated user could see someone else's
  // (fake) name and a fake "VERIFIED" status on their own Personal Details screen.
  async profile(userId: string) {
    let user;
    try {
      user = await this.prisma.user.findUnique({
        where: { id: userId },
        include: { profile: true },
      });
    } catch (error) {
      throw internalError(`Could not load your profile.`, error);
    }
    if (!user) throw new NotFoundException('Account not found.');
    return this.toProfileRecord(user);
  }

  // Same bug as profile() above, plus this is a WRITE: on any failure after the update
  // was attempted, this used to echo the submitted input straight back as if it had been
  // saved - the user saw their new name/address/avatar "succeed" even when nothing was
  // actually persisted, and the real (unchanged) data would reappear on next real fetch.
  async updateProfile(userId: string, input: Record<string, unknown>) {
    const current = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { profile: true },
    }).catch((error) => {
      throw internalError(`Could not load your profile.`, error);
    });
    if (!current) throw new NotFoundException('Account not found.');

    // 27 Nov: a blank or very long name, an endless address and a photo "link" that is not
    // a link (javascript:, plain text) used to be saved as sent.
    const fullName = input.fullName === undefined
      ? String(current.profile?.fullName ?? current.email).trim()
      : requiredText(input.fullName, { label: 'Full name', min: 2, max: 120 });
    const address = input.address === undefined ? current.profile?.address : optionalText(input.address, { label: 'Address', max: 500 });
    const avatarUrl = input.avatarUrl === undefined ? current.profile?.avatarUrl : mediaLink(input.avatarUrl, 'Profile photo');

    try {
      await this.prisma.profile.upsert({
        where: { userId },
        create: {
          userId,
          fullName,
          address,
          avatarUrl,
        },
        update: {
          fullName,
          address,
          avatarUrl,
        },
      });
    } catch (error) {
      throw internalError(`Could not save your profile.`, error);
    }

    await this.prisma.auditLog.create({
      data: {
        actorId: userId,
        action: 'ACCOUNT_PROFILE_UPDATED',
        entity: 'User',
        entityId: userId,
        metadata: { fields: Object.keys(input).filter((key) => key !== 'avatarUrl') },
      },
    }).catch(() => null);

    return this.profile(userId);
  }

  async requestAccountDeletion(userId: string, input: { reason?: string }) {
    const id = `account-deletion-${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const reason = optionalText(input.reason, { label: 'Reason', max: 1000 }) ?? 'User requested account deletion from app.';

    // The audit log entry IS the request - it's what pendingAccountDeletionRequests()
    // below reads to build the admin review queue. If this insert fails, the request was
    // never actually recorded and no admin will ever see it, so this must surface as a
    // real failure rather than the honest-sounding "received" message it used to fake.
    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: userId,
          action: 'ACCOUNT_DELETION_REQUESTED',
          entity: 'User',
          entityId: userId,
          metadata: {
            requestId: id,
            reason,
            status: 'PENDING_REVIEW',
            retentionNotice: 'Operational records may be retained for legal, safety, dispute, tax, or fraud-prevention reasons.',
          },
        },
      });
    } catch (error) {
      throw internalError(`Could not submit your deletion request.`, error);
    }

    await this.notifications.create({
      role: 'ADMIN',
      title: 'Account deletion request',
      body: 'A user requested account deletion from inside the app.',
      tone: 'WARNING',
      entity: 'User',
      entityId: userId,
      actionUrl: '/admin/deletion-requests',
    });

    const area = await this.roleArea(userId);
    const blockers = await accountDeletionBlockers(this.prisma, userId).catch(() => [] as string[]);
    await this.notifications.create({
      userId,
      title: 'Deletion request received',
      body: 'Trako will review your account deletion request and follow up according to our retention policy.'
        + (blockers.length ? ` It can be completed once these are finished: ${blockers.join(' ')}` : ''),
      tone: 'INFO',
      entity: 'User',
      entityId: userId,
      actionUrl: `${area}/legal-document?id=account-deletion`,
    });

    return {
      id,
      status: 'PENDING_REVIEW',
      message: blockers.length
        ? `Account deletion request received. It can be completed once these are finished: ${blockers.join(' ')}`
        : 'Account deletion request received. Trako will review and follow up.',
      blockers,
    };
  }

  // The admin-facing counterpart to requestAccountDeletion() above - previously nothing
  // ever read these requests back out, so every one went into a black hole no admin action
  // could resolve. A request is "pending" while the target account is still active and no
  // later APPROVED/REJECTED entry exists for it yet.
  async pendingAccountDeletionRequests() {
    const rows = await this.prisma.$queryRawUnsafe<
      { id: string; userId: string; requestedAt: Date; reason: string | null; email: string; phone: string; fullName: string | null; role: string }[]
    >(
      `select al."id", al."entityId" as "userId", al."createdAt" as "requestedAt",
              al.metadata->>'reason' as "reason", u."email", u."phone", p."fullName", u."role"::text as "role"
       from "AuditLog" al
       join "User" u on u."id" = al."entityId"
       left join "Profile" p on p."userId" = u."id"
       where al.action = 'ACCOUNT_DELETION_REQUESTED'
         and u."isActive" = true
         and not exists (
           select 1 from "AuditLog" al2
           where al2."entityId" = al."entityId"
             and al2.action in ('ACCOUNT_DELETION_APPROVED', 'ACCOUNT_DELETION_REJECTED')
             and al2."createdAt" > al."createdAt"
         )
       order by al."createdAt" desc
       limit 100`,
    );
    // A person who asked twice has two entries; the queue shows their latest request once.
    const latest = rows.filter((row, index) => rows.findIndex((other) => other.userId === row.userId) === index);
    return Promise.all(latest.map(async (row) => ({
      id: row.id,
      userId: row.userId,
      requestedAt: row.requestedAt.toISOString(),
      reason: row.reason,
      email: row.email,
      phone: row.phone,
      fullName: row.fullName ?? row.email,
      role: row.role,
      // What must finish before approving can work; approving refuses until it is empty.
      blockers: await accountDeletionBlockers(this.prisma, row.userId).catch(() => [] as string[]),
    })));
  }

  /** The signed-in area (`/customer`, `/driver`, ...) for links in a person's own notices. */
  private async roleArea(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } }).catch(() => null);
    const areas: Record<string, string> = { CUSTOMER: '/customer', DRIVER: '/driver', TRUCK_OWNER: '/owner', DISPATCHER: '/dispatcher', ADMIN: '/admin' };
    return areas[user?.role ?? 'CUSTOMER'] ?? '/customer';
  }

  async reviewAccountDeletionRequest(userId: string, reviewerId: string, input: { decision?: string; note?: string }) {
    const decision = String(input.decision ?? '').toUpperCase();
    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      throw new BadRequestException('Use APPROVE or REJECT as the deletion decision.');
    }
    const note = optionalText(input.note, { label: 'Note', max: 1000 });

    if (decision === 'APPROVE') {
      const result = await this.auth.adminExecuteAccountDeletion(userId, reviewerId, note ?? undefined);
      return { userId, decision: 'APPROVED', ...result };
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: reviewerId,
          action: 'ACCOUNT_DELETION_REJECTED',
          entity: 'User',
          entityId: userId,
          metadata: { note },
        },
      });
    } catch (error) {
      throw internalError(`Could not record this decision.`, error);
    }

    const area = await this.roleArea(userId);
    await this.notifications.create({
      userId,
      title: 'Deletion request update',
      body: note
        ? `Trako reviewed your account deletion request: ${note}`
        : 'Trako reviewed your account deletion request and your account was not deleted. Contact support for details.',
      tone: 'INFO',
      entity: 'User',
      entityId: userId,
      actionUrl: `${area}/support`,
    });

    return { userId, decision: 'REJECTED' };
  }

  private toProfileRecord(user: {
    id: string;
    email: string;
    phone: string;
    role: string;
    verificationStatus: string;
    profile?: { fullName: string; address: string | null; city: string | null; state: string | null; avatarUrl: string | null } | null;
  }) {
    return {
      id: user.id,
      fullName: user.profile?.fullName ?? user.email,
      email: user.email,
      phone: user.phone,
      role: user.role,
      verificationStatus: user.verificationStatus,
      address: user.profile?.address ?? undefined,
      city: user.profile?.city ?? undefined,
      state: user.profile?.state ?? undefined,
      avatarUrl: user.profile?.avatarUrl ?? undefined,
    };
  }

  async notificationPreferences(userId: string, role: Role = 'CUSTOMER') {
    try {
      const rows = await this.prisma.$queryRawUnsafe<{ key: PreferenceKey; value: boolean }[]>(
        `select "key", "value"
         from "NotificationPreference"
         where "userId" = $1 and "role" = cast($2 as "UserRole")`,
        userId,
        role,
      );
      return rows.reduce(
        (preferences, row) => ({ ...preferences, [row.key]: row.value }),
        { ...notificationPreferences },
      );
    } catch (error) {
      // Used to silently return the default preference set on any read failure - a user
      // who had actually customized their preferences would see them apparently reset,
      // with no indication the real values just failed to load.
      throw internalError(`Could not load your notification preferences.`, error);
    }
  }

  async updateNotificationPreference(userId: string, role: Role, input: { key?: unknown; value?: unknown }) {
    if (!input.key) throw new BadRequestException('A preference key is required.');
    // Any text used to be saved as a key, one row per key, with no limit.
    if (typeof input.key !== 'string' || !(PREFERENCE_KEYS as readonly string[]).includes(input.key)) {
      throw new BadRequestException(`Preference must be one of: ${PREFERENCE_KEYS.join(', ')}.`);
    }
    if (typeof input.value !== 'boolean') throw new BadRequestException('A preference is on (true) or off (false).');
    try {
      await this.prisma.$executeRawUnsafe(
        `insert into "NotificationPreference" ("id", "userId", "role", "key", "value", "updatedAt")
         values ($1, $2, cast($3 as "UserRole"), $4, $5, current_timestamp)
         on conflict ("userId", "role", "key")
         do update set "value" = excluded."value", "updatedAt" = current_timestamp`,
        // "id" has no database-level default (Prisma's @default(cuid()) is client-side
        // only) - this was still missing after the earlier updatedAt-only fix.
        `notifpref_${randomUUID().replace(/-/g, '')}`,
        userId,
        role,
        input.key,
        Boolean(input.value),
      );

      await this.prisma.auditLog.create({
        data: {
          actorId: userId,
          action: 'NOTIFICATION_PREFERENCE_UPDATED',
          entity: 'NotificationPreference',
          entityId: `${role}:${input.key}`,
          metadata: { role, key: input.key, value: Boolean(input.value) },
        },
      }).catch(() => null);

      return this.notificationPreferences(userId, role);
    } catch (error) {
      // Used to echo back the requested value as if it had been saved on ANY failure of
      // the actual insert - the toggle would appear to flip in the UI while nothing was
      // written to the database, silently reverting on next real load.
      throw internalError(`Could not save this preference.`, error);
    }
  }

  private static readonly SUPPORTED_LANGUAGES = ['en', 'ha', 'yo', 'ig'];

  // Drives CommunicationService.translateForRecipient - the app UI's own language switch
  // is purely on-device (see the frontend's src/i18n/locale-context.tsx); this is the only
  // copy of "what language does this user read" the backend has, so translation quietly
  // does nothing useful until the frontend actually calls this on every language change.
  async updatePreferredLanguage(userId: string, language?: string) {
    if (!language || !SettingsService.SUPPORTED_LANGUAGES.includes(language)) {
      throw new BadRequestException(`Language must be one of: ${SettingsService.SUPPORTED_LANGUAGES.join(', ')}.`);
    }
    try {
      await this.prisma.user.update({ where: { id: userId }, data: { preferredLanguage: language } });
    } catch (error) {
      throw internalError(`Could not save this language preference.`, error);
    }
    return { preferredLanguage: language };
  }

  supportIndex() {
    return {
      topics: [
        { id: 'shipments', label: 'Shipments' },
        { id: 'payments', label: 'Payments and escrow' },
        { id: 'account', label: 'Account and verification' },
      ],
      contacts: [
        { id: 'chat', label: 'Chat support', helper: 'Start a support conversation', channel: 'CHAT' },
        { id: 'email', label: 'Email support', helper: 'Send details for follow-up', channel: 'EMAIL' },
        { id: 'phone', label: 'Emergency phone line', helper: 'Use only for urgent shipment issues', channel: 'PHONE' },
      ],
    };
  }

  supportArticle(id: string) {
    return {
      id,
      title: id === 'payments' ? 'Payments and escrow' : 'Getting help with Trako',
      intro: 'This preview article explains the workflow while the live support knowledge base is being connected.',
      sections: [
        {
          heading: 'Current stage',
          body: 'The frontend is connected to the local backend, with preview data returned for stakeholder walkthroughs.',
        },
        {
          heading: 'Production next step',
          body: 'Each support topic will be backed by Supabase content and admin-managed help articles.',
        },
      ],
      related: ['shipments', 'account'],
    };
  }

  async createSupportContact(
    userId: string,
    input: { channel?: string; role?: string; topic?: string; message?: string; shipmentId?: string },
    role?: Role,
  ) {
    const channel = supportChannel(input.channel);
    const roleLabel = typeof input.role === 'string' ? input.role.slice(0, 20) : 'user';
    const topic = supportTopic(input.topic ?? input.role, 'General support');
    const message = supportMessage(input.message) ?? `${channel} support request from ${roleLabel}.`;
    // Only a shipment this user can see may be linked; an unknown one used to fail the insert.
    const ref = shipmentRef(input.shipmentId);
    const shipmentId = await accessibleShipmentId(this.prisma as unknown as ShipmentLookup, userId, role, ref);
    if (ref && !shipmentId) throw new BadRequestException('That shipment was not found on your account.');
    const id = ticketId('support');

    // Same reasoning as createSafetyTicket() below: the catch here used to swallow a failed
    // insert into a fake "request received" response, so a user's support request could be
    // silently lost while the UI told them it had gone through. It also carried the same
    // "updatedAt" bug - that column uses Prisma's client-side-only @updatedAt, which has no
    // database default, so every raw-SQL insert that omits it violates a NOT NULL constraint.
    try {
      await this.prisma.$executeRawUnsafe(
        `insert into "SupportTicket" ("id", "shipmentId", "userId", "topic", "channel", "message", "status", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, 'OPEN'::"SupportTicketStatus", current_timestamp)`,
        id,
        shipmentId,
        userId,
        topic,
        channel,
        message,
      );
    } catch (error) {
      // The database's own error text stays in the server log, never in the user's message.
      console.error(`createSupportContact() failed to save ticket ${id}: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException('Could not submit your support request. Please try again.');
    }

    // A request about a shipment names it, and dispatch hears too, with a link to the shipment:
    // drivers report trip problems this way (the route price is fixed, so admin handles them).
    const reference = shipmentId
      ? (await this.prisma.shipment.findFirst({ where: { id: shipmentId }, select: { reference: true } }).catch(() => null))?.reference ?? null
      : null;
    const about = reference ? ` on ${reference}` : '';
    await this.notifications.create({
      role: 'ADMIN',
      title: 'New support request',
      body: `${topic}${about}: request opened through ${channel.toLowerCase()} support.`,
      tone: 'WARNING',
      entity: 'SupportTicket',
      entityId: id,
      actionUrl: '/admin/support',
    });
    if (shipmentId) {
      await this.notifications.create({
        role: 'DISPATCHER',
        title: 'Support request on a shipment',
        body: `${topic}${about}. ${message}`.slice(0, 500),
        tone: 'WARNING',
        entity: 'SupportTicket',
        entityId: id,
        actionUrl: `/dispatcher/shipment/${shipmentId}`,
      }).catch(() => null);
    }

    await this.prisma.auditLog.create({
      data: {
        actorId: userId,
        action: 'SUPPORT_TICKET_CREATED',
        entity: 'SupportTicket',
        entityId: id,
        metadata: { channel, topic, role: role ?? roleLabel },
      },
    }).catch(() => null);

    return {
      message: 'Support request received. Trako support will follow up.',
      conversationId: id,
      ticketId: id,
      status: 'OPEN',
    };
  }

  async sendEmergencyAlert(userId: string, role: Role, input: SafetyAlertInput = {}) {
    return this.createSafetyTicket(userId, role, {
      ...input,
      topic: 'Safety emergency',
      action: 'SAFETY_EMERGENCY_REPORTED',
      userMessage: 'Emergency alert received. Trako operations has been notified.',
    });
  }

  async reportSafetyIncident(userId: string, input: SafetyAlertInput = {}) {
    return this.createSafetyTicket(userId, 'DRIVER', {
      ...input,
      topic: 'Driver safety incident',
      action: 'DRIVER_SAFETY_INCIDENT_REPORTED',
      userMessage: 'Safety incident received. Trako operations has been notified.',
    });
  }

  private async createSafetyTicket(
    userId: string,
    role: Role,
    input: SafetyAlertInput & { topic: string; action: string; userMessage: string },
  ) {
    const id = ticketId('safety');
    const point = safetyLocation(input.latitude, input.longitude);
    const location = point ? ` Location: ${point.latitude}, ${point.longitude}.` : '';
    const message = `${safetyMessage(input.message, `${input.topic} reported from the ${role.toLowerCase()} app.`)}${location}`;
    // An alert is never refused over its shipment link: one that is unknown or not this user's
    // is dropped (it used to fail the insert, so the alert never reached operations).
    const shipmentId = await accessibleShipmentId(this.prisma as unknown as ShipmentLookup, userId, role, shipmentRef(input.shipmentId));

    // This is the single most safety-critical write path in the app - a driver or
    // customer using this believes operations has been alerted. The catch below used to
    // swallow ANY failure here (DB unreachable, bad connection, anything) into a fake
    // { sent: true, reported: true } response, meaning an emergency could silently go
    // completely unreported while the app told the person help was on the way. A real
    // failure must surface as a real failure so the caller knows to try another channel
    // (call emergency services / dispatch directly) instead of trusting a false positive.
    try {
      await this.prisma.$executeRawUnsafe(
        `insert into "SupportTicket" ("id", "shipmentId", "userId", "topic", "channel", "message", "status", "updatedAt")
         values ($1, $2, $3, $4, 'EMERGENCY', $5, 'OPEN'::"SupportTicketStatus", current_timestamp)`,
        id,
        shipmentId,
        userId,
        input.topic,
        message,
      );
    } catch (error) {
      console.error(`createSafetyTicket() failed to save ticket ${id}: ${this.errorMessage(error)}`);
      throw new InternalServerErrorException(
        `Could not report this ${input.topic.toLowerCase()}. Please try again immediately, or contact emergency services directly if you cannot wait.`,
      );
    }

    // Notifying staff is the actual point of an emergency alert, not a nice-to-have - but
    // NotificationsService.create() already never throws (it falls back to an in-memory
    // preview record on its own DB errors), so this can't silently mask a real failure the
    // way the removed outer catch did. The ticket itself (the source of truth staff can
    // find in the support queue) is already safely persisted above regardless.
    await Promise.all([
      this.notifications.create({
        role: 'ADMIN',
        title: input.topic,
        body: message,
        tone: 'DANGER',
        entity: 'SupportTicket',
        entityId: id,
        actionUrl: '/admin/support',
      }),
      this.notifications.create({
        role: 'DISPATCHER',
        title: input.topic,
        body: message,
        tone: 'DANGER',
        entity: 'SupportTicket',
        entityId: id,
        actionUrl: '/dispatcher/support',
      }),
      this.notifications.create({
        userId,
        title: 'Safety alert received',
        body: input.userMessage,
        tone: 'WARNING',
        entity: 'SupportTicket',
        entityId: id,
        // The driver's Safety screen is /driver/safety (/driver/safety-settings is only its API route).
        actionUrl: role === 'DRIVER' ? '/driver/safety' : '/customer/support',
      }),
    ]);

    await this.prisma.auditLog.create({
      data: {
        actorId: userId,
        action: input.action,
        entity: 'SupportTicket',
        entityId: id,
        metadata: {
          role,
          shipmentId: input.shipmentId ?? null,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          priority: 'HIGH',
        },
      },
    }).catch(() => null);

    return {
      sent: true,
      reported: true,
      ticketId: id,
      status: 'OPEN',
      priority: 'HIGH',
      message: input.userMessage,
    };
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }

  async supportTickets() {
    try {
      const rows = await this.prisma.$queryRawUnsafe<SupportTicketRow[]>(
        `select st."id", st."shipmentId", st."userId", st."topic", st."channel", st."message",
           st."status"::text as "status", st."createdAt", st."updatedAt", st."resolvedAt",
           coalesce(p."fullName", u."email") as "userName", u."email" as "userEmail",
           s."reference" as "shipmentReference"
         from "SupportTicket" st
         left join "User" u on u."id" = st."userId"
         left join "Profile" p on p."userId" = u."id"
         left join "Shipment" s on s."id" = st."shipmentId"
         order by st."createdAt" desc
         limit 100`,
      );

      return rows.map((row) => ({
        id: row.id,
        shipmentId: row.shipmentId,
        shipmentReference: row.shipmentReference ?? null,
        userId: row.userId,
        userName: row.userName ?? 'Trako user',
        userEmail: row.userEmail ?? undefined,
        topic: row.topic,
        channel: row.channel,
        message: row.message,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        createdAtLabel: row.createdAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        updatedAt: row.updatedAt.toISOString(),
        resolvedAt: row.resolvedAt?.toISOString(),
      }));
    } catch (error) {
      // Used to fall back to a single fabricated "Trako Customer" support ticket on any
      // read failure - an admin/dispatcher's support queue would show a made-up ticket
      // instead of an error.
      throw internalError(`Could not load support tickets.`, error);
    }
  }

  async resolveSupportTicket(id: string, actorId: string, input: { resolution?: string }) {
    const resolution = optionalText(input.resolution, { label: 'Resolution', max: 2000 }) ?? 'Resolved by Trako support.';
    try {
      const rows = await this.prisma.$queryRawUnsafe<SupportTicketRow[]>(
        `update "SupportTicket"
         set "status" = 'RESOLVED'::"SupportTicketStatus",
             "resolvedAt" = current_timestamp,
             "updatedAt" = current_timestamp
         where "id" = $1
         returning "id", "shipmentId", "userId", "topic", "channel", "message",
           "status"::text as "status", "createdAt", "updatedAt", "resolvedAt",
           null::text as "userName", null::text as "userEmail"`,
        id,
      );
      if (!rows[0]) throw new NotFoundException('Support ticket not found.');

      await this.prisma.auditLog.create({
        data: {
          actorId,
          action: 'SUPPORT_TICKET_RESOLVED',
          entity: 'SupportTicket',
          entityId: id,
          metadata: { resolution },
        },
      }).catch(() => null);

      if (rows[0].userId) {
        await this.notifications.create({
          userId: rows[0].userId,
          title: 'Support ticket resolved',
          body: resolution,
          tone: 'SUCCESS',
          entity: 'SupportTicket',
          entityId: id,
          actionUrl: '/customer/support',
        });
      }

      return {
        id,
        status: 'RESOLVED',
        message: 'Support ticket resolved.',
      };
    } catch (error) {
      // Used to fall back to a fake "resolved" confirmation on any failure other than a
      // genuinely-missing ticket - an admin resolving a real support ticket during a DB
      // hiccup would see success while nothing was actually updated.
      if (error instanceof NotFoundException) throw error;
      throw internalError(`Could not resolve this support ticket.`, error);
    }
  }

  legalDocumentSummaries() {
    return LEGAL_DOCUMENTS.map(({ id, title }) => ({ id, title }));
  }

  legalDocument(id: string) {
    const document = findLegalDocument(id);
    if (!document) throw new NotFoundException('Legal document not found.');
    return {
      id: document.id,
      title: document.title,
      updated: document.updated,
      // The in-app viewer renders `clauses` as { heading, body }.
      clauses: document.sections,
    };
  }

  // This used to fall back to 2 fake hardcoded addresses ("Home" - Lekki Phase 1, "Office"
  // - Victoria Island) whenever the read failed OR the customer genuinely had zero saved
  // addresses yet - the normal state before ever adding one. A customer could pick one of
  // these fake addresses for a real shipment pickup/destination.
  async savedAddresses(userId: string) {
    try {
      return await this.prisma.$queryRawUnsafe<SavedAddressRecord[]>(
        'select "id", "label", "line", "city", "address", "icon", "isDefaultPickup" from "SavedAddress" where "userId" = $1 order by "isDefaultPickup" desc, "createdAt" desc limit 50',
        userId,
      );
    } catch (error) {
      throw internalError(`Could not load saved addresses.`, error);
    }
  }

  async savedAddress(id: string, userId: string) {
    let rows: SavedAddressRecord[];
    try {
      rows = await this.prisma.$queryRawUnsafe<SavedAddressRecord[]>(
        'select "id", "label", "line", "city", "address", "icon", "isDefaultPickup" from "SavedAddress" where "id" = $1 and "userId" = $2 limit 1',
        id,
        userId,
      );
    } catch (error) {
      throw internalError(`Could not load this address.`, error);
    }
    if (!rows[0]) throw new NotFoundException('Saved address not found.');
    return rows[0];
  }

  // Was faking success on any insert/update failure by echoing the submitted input
  // straight back - the customer saw their new address "saved" when it never was, and it
  // would silently vanish (revert to whatever was really in the DB) on the next real fetch.
  // An edit used to upsert by address id alone, so a customer who sent another
  // customer's address id overwrote that customer's saved address. The conflict update
  // now only applies to the caller's own row; anything else is "not found".
  async saveAddress(input: Record<string, unknown>, id: string | undefined, userId: string) {
    const addressId = id ?? `addr_${randomUUID().replace(/-/g, '')}`;
    // 27 Nov: an address with no street line, or fields of any length, used to be saved as sent.
    const label = optionalText(input.label, { label: 'Label', max: 60 }) ?? 'Saved address';
    const line = requiredText(input.line ?? input.address, { label: 'Address', max: 300 });
    const city = optionalText(input.city, { label: 'City', max: 100 }) ?? '';
    const fullAddress = optionalText(input.address, { label: 'Address', max: 500 });
    const icon = optionalText(input.icon, { label: 'Icon', max: 40 });
    let rows: SavedAddressRecord[];
    try {
      rows = await this.prisma.$queryRawUnsafe<SavedAddressRecord[]>(
        `insert into "SavedAddress" ("id", "userId", "label", "line", "city", "address", "icon", "isDefaultPickup", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, current_timestamp)
         on conflict ("id") do update set
           "label" = excluded."label",
           "line" = excluded."line",
           "city" = excluded."city",
           "address" = excluded."address",
           "icon" = excluded."icon",
           "isDefaultPickup" = excluded."isDefaultPickup",
           "updatedAt" = current_timestamp
         where "SavedAddress"."userId" = excluded."userId"
         returning "id", "label", "line", "city", "address", "icon", "isDefaultPickup"`,
        addressId,
        userId,
        label,
        line,
        city,
        fullAddress,
        icon,
        input.isDefaultPickup === true || input.isDefaultPickup === 'true',
      );
    } catch (error) {
      throw internalError(`Could not save this address.`, error);
    }
    if (!rows[0]) throw new NotFoundException('Saved address not found.');
    return rows[0];
  }

  // The delete endpoint used to answer { deleted: true } without deleting anything, so
  // a removed address came straight back on the next load.
  async deleteAddress(id: string, userId: string) {
    let rows: { id: string }[];
    try {
      rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
        'delete from "SavedAddress" where "id" = $1 and "userId" = $2 returning "id"',
        id,
        userId,
      );
    } catch (error) {
      throw internalError(`Could not delete this address.`, error);
    }
    if (!rows[0]) throw new NotFoundException('Saved address not found.');
    return { deleted: true };
  }

  // Was faking a "Visa **** 4242, Preview card" payment method whenever the read failed
  // OR the customer had zero saved cards yet (the normal state before their first real
  // Paystack charge, since a card is only saved after a successful charge - see
  // savePaymentMethodFromAuthorization in payment-provider.service.ts).
  async paymentMethods(userId: string) {
    try {
      return await this.prisma.$queryRawUnsafe<PaymentMethodRecord[]>(
        'select "id", "brand", "maskedNumber", "detail", "type", "isDefault", "expiry", "holderName" from "PaymentMethod" where "userId" = $1 order by "isDefault" desc, "createdAt" desc',
        userId,
      );
    } catch (error) {
      throw internalError(`Could not load payment methods.`, error);
    }
  }

  async paymentMethod(id: string, userId: string) {
    const methods = await this.paymentMethods(userId);
    const method = methods.find((method: { id: string }) => method.id === id);
    // Used to silently fall back to the customer's FIRST payment method (re-labeled with
    // the requested id) when the id didn't match any of theirs - a request for a
    // nonexistent/deleted card's details would silently show a real, different card's
    // brand/masked number under the wrong id instead of a proper "not found".
    if (!method) throw new NotFoundException('Payment method not found.');
    return method;
  }

  // Previously always returned { ...method, isDefault: true } without writing anything -
  // the change never actually persisted, so it silently reverted the next time the list
  // was fetched.
  async setDefaultPaymentMethod(id: string, userId: string) {
    const owned = await this.prisma.paymentMethod.findFirst({ where: { id, userId } });
    if (!owned) throw new NotFoundException('Payment method not found.');
    await this.prisma.paymentMethod.updateMany({ where: { userId }, data: { isDefault: false } });
    return this.prisma.paymentMethod.update({ where: { id }, data: { isDefault: true } });
  }

  // Previously had no auth check and no real query at all - just always returned
  // { deleted: true }, whether or not a method with that id (or a valid session) existed.
  async removePaymentMethod(id: string, userId: string) {
    const result = await this.prisma.paymentMethod.deleteMany({ where: { id, userId } });
    if (result.count === 0) throw new NotFoundException('Payment method not found.');
    return { deleted: true };
  }

  // paymentMethodId was accepted by the frontend and dropped on the floor here - every card's
  // "Billing history" screen actually showed every card's charges. And on a query failure OR a
  // genuinely empty history, this used to fall back to 2 hardcoded fake invoices ("TRK-1024",
  // "TRK-1008"), so a real customer/driver with zero charges saw invoices that never happened.
  async billingHistory(userId: string, paymentMethodId?: string) {
    try {
      return paymentMethodId
        ? await this.prisma.$queryRawUnsafe<unknown[]>(
            'select "id", "ref", "dateLabel" as "date", "amount" from "BillingCharge" where "userId" = $1 and "paymentMethodId" = $2 order by "createdAt" desc',
            userId,
            paymentMethodId,
          )
        : await this.prisma.$queryRawUnsafe<unknown[]>(
            'select "id", "ref", "dateLabel" as "date", "amount" from "BillingCharge" where "userId" = $1 order by "createdAt" desc',
            userId,
          );
    } catch {
      // Real infra failure: an honest empty list, never fabricated charges.
      return [];
    }
  }

  async bankAccount(userId: string) {
    try {
      // Once live, an account saved in test mode has a test-only Paystack recipient, so it
      // reads as unverified and the app asks the driver or owner to add it again.
      const verified = (await this.paystackLive()) ? `("verified" and "recipientMode" = 'live') as "verified"` : '"verified"';
      const rows = await this.prisma.$queryRawUnsafe<unknown[]>(
        `select "id", "bankName", "maskedNumber", "holderName", ${verified}, "payoutSchedule", "pendingPayout" from "BankAccount" where "userId" = $1 limit 1`,
        userId,
      );
      if (rows[0]) return rows[0];
    } catch {
      // A real infra failure (DB unreachable) falls through to the placeholder below too -
      // but that placeholder must never claim `verified: true`. It previously did, which
      // meant a driver who had never actually set up a payout account still saw a fully
      // "Verified" fake "Preview Bank" and could pass the withdraw screen's bankReady gate
      // with nothing real for finance to actually pay out to.
    }

    return {
      id: null,
      bankName: null,
      maskedNumber: null,
      holderName: null,
      verified: false,
      payoutSchedule: 'Weekly',
      pendingPayout: 'N0',
    };
  }

  // Paystack's real-time account-name resolution, not a fake "verification URL" flow -
  // the previous "Change bank account" button opened nothing and called a stub that
  // always said "disabled in preview."
  async payoutBanks() {
    const secretKey = this.config.get<string>('PAYSTACK_SECRET_KEY');
    if (!secretKey) throw new BadRequestException('Bank verification is not configured yet.');

    const response = await fetch('https://api.paystack.co/bank?currency=NGN', {
      headers: { Authorization: `Bearer ${secretKey}` },
    });
    const payload = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      data?: { name: string; code: string; slug: string }[];
    };
    if (!response.ok || !payload.status) throw new BadRequestException('Could not load the bank list. Please try again.');

    return (payload.data ?? []).map((bank) => ({ name: bank.name, code: bank.code, slug: bank.slug }));
  }

  async setPayoutAccount(userId: string, input: { bankCode?: string; bankName?: string; accountNumber?: string }) {
    const secretKey = this.config.get<string>('PAYSTACK_SECRET_KEY');
    if (!secretKey) throw new BadRequestException('Bank verification is not configured yet.');

    const bankCode = String(input.bankCode ?? '').trim();
    const accountNumber = String(input.accountNumber ?? '').trim();
    if (!/^[0-9A-Za-z-]{2,20}$/.test(bankCode) || !/^\d{10}$/.test(accountNumber)) {
      throw new BadRequestException('A valid bank and 10-digit account number are required.');
    }

    const response = await fetch(
      `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      { headers: { Authorization: `Bearer ${secretKey}` } },
    );
    const payload = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { account_number?: string; account_name?: string };
    };
    if (!response.ok || !payload.status || !payload.data?.account_name) {
      throw new BadRequestException(payload.message || 'Could not verify this account number with the bank. Please check the details and try again.');
    }

    const resolvedName = payload.data.account_name;
    const driverName = (await this.prisma.$queryRawUnsafe<{ fullName: string | null }[]>(
      'select p."fullName" from "Profile" p where p."userId" = $1 limit 1',
      userId,
    ).catch(() => [])) [0]?.fullName;

    // The account name Paystack resolves must reasonably match the driver's own verified
    // identity - otherwise this is exactly the kind of "payout to someone else's account"
    // fraud pattern the (pre-existing) UI copy already warns about, now actually enforced.
    const nameMatches = driverName ? this.namesRoughlyMatch(resolvedName, driverName) : false;

    // Tokenize the account into a Paystack transfer recipient now, while we have the raw
    // account number - only the recipient_code is persisted below, never the account
    // number itself, the same "never store the raw payment instrument" pattern already
    // used for saved cards (authorization_code instead of the PAN). Without this,
    // reviewPayoutRequest() has no way to actually move money for a "PAID" decision - it
    // used to just flip a status flag with nothing real behind it.
    const recipientCode = await this.createPaystackTransferRecipient(resolvedName, accountNumber, bankCode, secretKey);

    const maskedNumber = `**** ${accountNumber.slice(-4)}`;
    await this.ensurePayoutTransferColumns();
    await this.prisma.$queryRawUnsafe(
      `insert into "BankAccount" ("id", "userId", "bankName", "maskedNumber", "holderName", "verified", "payoutSchedule", "recipientCode", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, 'Weekly', $7, current_timestamp)
       on conflict ("userId") do update set
         "bankName" = excluded."bankName",
         "maskedNumber" = excluded."maskedNumber",
         "holderName" = excluded."holderName",
         "verified" = excluded."verified",
         "recipientCode" = excluded."recipientCode",
         "updatedAt" = current_timestamp`,
      `bank-${userId}`,
      userId,
      input.bankName ?? bankCode,
      maskedNumber,
      resolvedName,
      nameMatches,
      recipientCode,
    );
    if (await this.paystackLive()) {
      await this.prisma.$executeRawUnsafe(`update "BankAccount" set "recipientMode" = 'live' where "userId" = $1`, userId);
    }

    return this.bankAccount(userId);
  }

  private async createPaystackTransferRecipient(name: string, accountNumber: string, bankCode: string, secretKey: string): Promise<string | null> {
    try {
      const response = await fetch('https://api.paystack.co/transferrecipient', {
        method: 'POST',
        headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'nuban', name, account_number: accountNumber, bank_code: bankCode, currency: 'NGN' }),
      });
      const payload = (await response.json().catch(() => ({}))) as { status?: boolean; data?: { recipient_code?: string } };
      if (!response.ok || !payload.status || !payload.data?.recipient_code) return null;
      return payload.data.recipient_code;
    } catch {
      // A bank account can still be saved for display without a recipient - it just
      // won't be payable automatically until this is retried (reviewPayoutRequest()
      // refuses to mark a payout PAID without a recipientCode, so nothing is faked).
      return null;
    }
  }

  // Only returns a recipient code for an account that passed the name-match fraud check
  // in setPayoutAccount() - a recipientCode existing at all does not mean it's safe to
  // pay. Without this, a resolved account name that didn't match the recipient's own
  // profile (exactly the "payout to someone else's account" pattern the verified flag
  // exists to catch) would still receive a real transfer.
  private async payoutRecipientCode(userId: string): Promise<string | null> {
    const liveOnly = (await this.paystackLive()) ? ` and "recipientMode" = 'live'` : '';
    const rows = await this.prisma.$queryRawUnsafe<Array<{ recipientCode: string | null; verified: boolean }>>(
      `select "recipientCode", "verified" from "BankAccount" where "userId" = $1${liveOnly} limit 1`,
      userId,
    );
    const account = rows[0];
    if (!account?.verified) return null;
    return account.recipientCode ?? null;
  }

  // Actually sends money via Paystack's Transfer API - "PAID" only ever gets persisted
  // once this returns successfully. Never silently marks a transfer PAID: an OTP
  // requirement, a rejected request, or a missing transfer_code all throw instead.
  private async initiatePaystackTransfer(
    recipientCode: string,
    amountKobo: number,
    reference: string,
    reason: string,
    secretKey: string,
  ): Promise<{ transferCode: string; transferReference: string; transferStatus: string }> {
    const response = await fetch('https://api.paystack.co/transfer', {
      method: 'POST',
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'balance', amount: amountKobo, recipient: recipientCode, reference, reason }),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { status?: string; transfer_code?: string };
    };

    if (!response.ok || !payload.status) {
      throw new BadRequestException(payload.message || 'Paystack could not process this transfer.');
    }
    const transferStatus = payload.data?.status ?? 'unknown';
    if (transferStatus === 'otp') {
      throw new BadRequestException(
        "Paystack requires an OTP to approve this transfer. Disable \"Approve transfers with OTP\" in your Paystack dashboard (Settings > Preferences) for automated payouts, or finalize this transfer manually in the Paystack dashboard using the transfer reference " +
          `${reference}.`,
      );
    }
    if (!payload.data?.transfer_code) {
      throw new BadRequestException('Paystack accepted the transfer request but did not return a transfer code.');
    }
    return { transferCode: payload.data.transfer_code, transferReference: reference, transferStatus };
  }

  private namesRoughlyMatch(a: string, b: string) {
    const words = (value: string) => new Set(value.toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/).filter((word) => word.length > 1));
    const wordsA = words(a);
    const wordsB = words(b);
    for (const word of wordsA) {
      if (wordsB.has(word)) return true;
    }
    return false;
  }

  async driverRatingSummary(driverId: string) {
    const [aggregate, recent] = await Promise.all([
      this.prisma.review.aggregate({
        where: { driverId },
        _avg: { rating: true },
        _count: { rating: true },
      }).catch(() => null),
      this.prisma.review.findMany({
        where: { driverId },
        orderBy: { createdAt: 'desc' },
        take: 10,
        select: { id: true, rating: true, comment: true, createdAt: true },
      }).catch(() => []),
    ]);

    return {
      averageRating: aggregate?._avg.rating ? Number(aggregate._avg.rating.toFixed(2)) : null,
      totalReviews: aggregate?._count.rating ?? 0,
      recentReviews: recent,
    };
  }

  private async driverSettlementSharePercent() {
    const store = this.prisma.platformSetting;
    const setting = store?.findUnique
      ? await store.findUnique({ where: { key: 'driverOwnerSharePercent' } }).catch(() => null)
      : null;
    const configured = Number(setting?.value ?? 70);
    return Number.isFinite(configured) ? Math.min(100, Math.max(0, configured)) : 70;
  }

  private async settlementEarnings(userId: string, beneficiary: SettlementBeneficiary, options: { strict?: boolean } = {}) {
    try {
      await ensurePlatformFeeColumn(this.prisma);
      const driverSharePercent = await this.driverSettlementSharePercent();
      const amountExpression = beneficiary === 'DRIVER'
        ? `case when v."ownerId" is not null and v."ownerId" <> da."driverId"
             then (coalesce(e."driverPayKobo", round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * $2::numeric / 100)))::int
             else (e."amount" - coalesce(e."platformFeeKobo", 0)) end`
        : `((case when e."driverPayKobo" is not null then (e."amount" - coalesce(e."platformFeeKobo", 0)) - e."driverPayKobo" else round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * (100 - $2::numeric) / 100) end))::int`;
      const beneficiaryFilter = beneficiary === 'DRIVER'
        ? `da."driverId" = $1`
        : `v."ownerId" = $1 and v."ownerId" <> da."driverId"`;
      const live = await this.paystackLive();
      const liveEscrow = live ? `and e."paymentMode" = 'live'` : '';

      const [releasedRows, pendingRows, bankAccount, withdrawalLogs] = await Promise.all([
        this.prisma.$queryRawUnsafe<DriverEscrowEarningRow[]>(
          `select s."id" as "shipmentId", s."reference",
             concat(s."pickupLabel", ' to ', s."destinationLabel") as "route",
             ${amountExpression} as "amount", e."currency", e."status"::text as "status", e."updatedAt"
           from "DriverAssignment" da
           join "Shipment" s on s."id" = da."shipmentId"
           join "Escrow" e on e."shipmentId" = s."id"
           left join "Vehicle" v on v."id" = da."vehicleId"
           where ${beneficiaryFilter}
             and da."status" = 'ACCEPTED'
             and e."status" = 'RELEASED'
             ${liveEscrow}
           order by e."updatedAt" desc
           limit 100`,
          userId,
          driverSharePercent,
        ),
        this.prisma.$queryRawUnsafe<DriverEscrowEarningRow[]>(
          `select s."id" as "shipmentId", s."reference",
             concat(s."pickupLabel", ' to ', s."destinationLabel") as "route",
             ${amountExpression} as "amount", e."currency", e."status"::text as "status", e."updatedAt"
           from "DriverAssignment" da
           join "Shipment" s on s."id" = da."shipmentId"
           join "Escrow" e on e."shipmentId" = s."id"
           left join "Vehicle" v on v."id" = da."vehicleId"
           where ${beneficiaryFilter}
             and da."status" = 'ACCEPTED'
             and e."status" in ('FUNDED', 'HELD', 'RELEASE_READY')
             ${liveEscrow}
           order by e."updatedAt" desc
           limit 100`,
          userId,
          driverSharePercent,
        ),
        this.bankAccount(userId),
        this.prisma.payout.findMany({
          where: { driverId: userId },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
      ]);

      const livePayoutIds = live
        ? new Set((await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
            `select "id" from "Payout" where "driverId" = $1 and "paymentMode" = 'live'`,
            userId,
          )).map((row) => row.id))
        : null;
      const withdrawals = withdrawalLogs.filter((payout) => !livePayoutIds || livePayoutIds.has(payout.id)).map((payout) => ({
        id: payout.id,
        title: 'Withdrawal request',
        amount: -payout.amountKobo,
        amountLabel: `-${this.formatMoney(payout.amountKobo)}`,
        status: payout.status,
        date: payout.createdAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        method: payout.bankLabel ?? 'Payout account',
      }));

      const releasedTotal = releasedRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
      const pendingTotal = pendingRows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0);
      // A rejected withdrawal never actually left the driver's balance, so it must not
      // count against what's available — only requests still pending or already paid out do.
      const withdrawalTotal = withdrawals
        .filter((row) => row.status !== 'REJECTED')
        .reduce((sum, row) => sum + Math.abs(row.amount), 0);
      const availableBalance = Math.max(0, releasedTotal - withdrawalTotal);

      return {
        beneficiary,
        sharePercent: beneficiary === 'DRIVER' ? driverSharePercent : 100 - driverSharePercent,
        shareLabel: beneficiary === 'DRIVER'
          ? `${driverSharePercent}% driver share (100% when using a self-owned truck)`
          : `${100 - driverSharePercent}% truck-owner share`,
        availableBalance,
        availableBalanceLabel: this.formatMoney(availableBalance),
        pendingEscrow: pendingTotal,
        pendingEscrowLabel: this.formatMoney(pendingTotal),
        releasedTotal,
        releasedTotalLabel: this.formatMoney(releasedTotal),
        bankAccount,
        transactions: [
          ...releasedRows.map((row) => ({
            id: `earning-${row.reference}`,
            title: row.route,
            amount: Number(row.amount ?? 0),
            amountLabel: `+${this.formatMoney(row.amount)}`,
            status: 'RELEASED',
            date: row.updatedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            shipmentId: row.shipmentId,
            reference: row.reference,
          })),
          ...pendingRows.map((row) => ({
            id: `pending-${row.reference}`,
            title: row.route,
            amount: Number(row.amount ?? 0),
            amountLabel: `+${this.formatMoney(row.amount)}`,
            status: 'PENDING_ESCROW',
            date: row.updatedAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            shipmentId: row.shipmentId,
            reference: row.reference,
          })),
          ...withdrawals,
        ],
      };
    } catch (error) {
      // requestDriverWithdrawal() validates the requested amount against this balance -
      // if the real computation fails, it must never fall through to this fixed preview
      // balance (₦512,400) and let a withdrawal request be validated against a number
      // that has nothing to do with the driver's real released escrow. Reserve the
      // friendly fallback for the read-only earnings screen.
      if (options.strict) throw error;
      if (beneficiary === 'TRUCK_OWNER') {
        return {
          beneficiary,
          sharePercent: 30,
          shareLabel: '30% truck-owner share',
          availableBalance: 0,
          availableBalanceLabel: 'N0',
          pendingEscrow: 0,
          pendingEscrowLabel: 'N0',
          releasedTotal: 0,
          releasedTotalLabel: 'N0',
          bankAccount: await this.bankAccount(userId),
          transactions: [],
        };
      }
      return {
        beneficiary,
        sharePercent: 70,
        shareLabel: '70% driver share (100% when using a self-owned truck)',
        availableBalance: 51240000,
        availableBalanceLabel: 'N512,400',
        pendingEscrow: 33000000,
        pendingEscrowLabel: 'N330,000',
        releasedTotal: 63240000,
        releasedTotalLabel: 'N632,400',
        bankAccount: await this.bankAccount(userId),
        transactions: [
          { id: 'earning-preview-1', title: 'Kano to Abuja', amount: 33000000, amountLabel: '+N330,000', status: 'PENDING_ESCROW', date: 'Jun 22', shipmentId: 'TRK-1024' },
          { id: 'earning-preview-2', title: 'Lagos to Ibadan', amount: 18500000, amountLabel: '+N185,000', status: 'RELEASED', date: 'Jun 18', shipmentId: 'TRK-1008' },
          { id: 'withdrawal-preview-1', title: 'Withdrawal request', amount: -12000000, amountLabel: '-N120,000', status: 'PENDING', date: 'Jun 15', method: 'Preview Bank' },
        ],
      };
    }
  }

  async driverEarnings(userId: string, options: { strict?: boolean } = {}) {
    return this.settlementEarnings(userId, 'DRIVER', options);
  }

  async ownerEarnings(userId: string, options: { strict?: boolean } = {}) {
    return this.settlementEarnings(userId, 'TRUCK_OWNER', options);
  }

  async ownerSettlementReceipt(ownerId: string, shipmentId: string) {
    await ensurePlatformFeeColumn(this.prisma);
    const driverSharePercent = await this.driverSettlementSharePercent();
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      shipmentId: string; reference: string; pickupLabel: string; destinationLabel: string;
      cargoDescription: string; amount: number; currency: string; status: string; releasedAt: Date;
      plateNumber: string; vehicleType: string; driverName: string; ownerName: string;
      ownerAmount: number; driverAmount: number;
    }>>(
      `select s."id" as "shipmentId", s."reference", s."pickupLabel", s."destinationLabel",
              s."cargoDescription", (e."amount" - coalesce(e."platformFeeKobo", 0)) as "amount", e."currency", e."status"::text as "status",
              e."updatedAt" as "releasedAt", v."plateNumber", v."type" as "vehicleType",
              coalesce(dp."fullName", du."email") as "driverName",
              coalesce(op."fullName", ou."email") as "ownerName",
              ((case when e."driverPayKobo" is not null then (e."amount" - coalesce(e."platformFeeKobo", 0)) - e."driverPayKobo" else round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * (100 - $3::numeric) / 100) end))::int as "ownerAmount",
              (coalesce(e."driverPayKobo", round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * $3::numeric / 100)))::int as "driverAmount"
       from "DriverAssignment" da
       join "Shipment" s on s."id" = da."shipmentId"
       join "Escrow" e on e."shipmentId" = s."id"
       join "Vehicle" v on v."id" = da."vehicleId"
       join "User" du on du."id" = da."driverId"
       join "User" ou on ou."id" = v."ownerId"
       left join "Profile" dp on dp."userId" = du."id"
       left join "Profile" op on op."userId" = ou."id"
       where s."id" = $1 and v."ownerId" = $2 and v."ownerId" <> da."driverId"
         and da."status" = 'ACCEPTED'::"AssignmentStatus"
         and e."status" = 'RELEASED'::"EscrowStatus"
       limit 1`,
      shipmentId, ownerId, driverSharePercent,
    );
    const receipt = rows[0];
    if (!receipt) throw new NotFoundException('No released owner settlement was found for this shipment.');
    return {
      ...receipt,
      receiptNumber: `TRK-SET-${receipt.reference.replace(/^TRK-/, '')}`,
      releasedAt: receipt.releasedAt.toISOString(),
      amountLabel: this.formatMoney(receipt.amount),
      ownerAmountLabel: this.formatMoney(receipt.ownerAmount),
      driverAmountLabel: this.formatMoney(receipt.driverAmount),
      ownerSharePercent: 100 - driverSharePercent,
      driverSharePercent,
    };
  }

  async ownerLoadDetail(ownerId: string, shipmentId: string) {
    const shipment = await this.prisma.shipment.findFirst({
      where: { id: shipmentId, assignments: { some: { vehicle: { ownerId } } } },
      include: {
        customer: { include: { profile: true } },
        escrow: true,
        timeline: { orderBy: { createdAt: 'asc' } },
        mediaAssets: { where: { kind: 'CARGO_PHOTO' }, orderBy: { createdAt: 'asc' } },
        deliveryProofs: { orderBy: { submittedAt: 'desc' } },
        assignments: {
          where: { vehicle: { ownerId } },
          include: { vehicle: true, driver: { include: { profile: true } } },
          orderBy: { offeredAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!shipment) throw new NotFoundException('Load not found for this owner account.');
    const assignment = shipment.assignments[0];
    return {
      id: shipment.id,
      reference: shipment.reference,
      status: shipment.status,
      route: { pickup: shipment.pickupLabel, destination: shipment.destinationLabel, distanceKm: shipment.distanceKm },
      cargo: { description: shipment.cargoDescription, quantity: shipment.quantity, weightKg: shipment.cargoWeightKg, volumeM3: shipment.cargoVolumeM3 },
      customer: shipment.customer.profile?.fullName ?? shipment.customer.email,
      driver: assignment ? { id: assignment.driverId, name: assignment.driver.profile?.fullName ?? assignment.driver.email } : null,
      vehicle: assignment?.vehicle ? { id: assignment.vehicle.id, plateNumber: assignment.vehicle.plateNumber, type: assignment.vehicle.type } : null,
      escrow: shipment.escrow ? { status: shipment.escrow.status, amount: shipment.escrow.amount, amountLabel: this.formatMoney(shipment.escrow.amount) } : null,
      pickupEvidence: shipment.mediaAssets.filter((asset) => asset.label.startsWith('Pickup cargo condition')).map((asset) => ({ id: asset.id, url: asset.url, label: asset.label, createdAt: asset.createdAt.toISOString() })),
      deliveryProofs: shipment.deliveryProofs.map((proof) => ({ ...proof, submittedAt: proof.submittedAt.toISOString(), reviewedAt: proof.reviewedAt?.toISOString() ?? null })),
      timeline: shipment.timeline.map((event) => ({ id: event.id, status: event.status, note: event.note, createdAt: event.createdAt.toISOString() })),
    };
  }

  async requestDriverWithdrawal(userId: string, input: { amountKobo?: number; amount?: number; note?: string }) {
    return this.requestSettlementWithdrawal(userId, 'DRIVER', input);
  }

  async requestOwnerWithdrawal(userId: string, input: { amountKobo?: number; amount?: number; note?: string }) {
    return this.requestSettlementWithdrawal(userId, 'TRUCK_OWNER', input);
  }

  private async requestSettlementWithdrawal(userId: string, beneficiary: SettlementBeneficiary, input: { amountKobo?: number; amount?: number; note?: string }) {
    // Whole kobo only and within the Int column: 1.5 kobo or a huge amount used to fail the insert.
    const amountKobo = koboAmount(input.amountKobo ?? input.amount, 'withdrawal amount');
    const note = optionalText(input.note, { label: 'Note', max: 500 });

    let earnings: Awaited<ReturnType<typeof this.settlementEarnings>>;
    try {
      earnings = await this.settlementEarnings(userId, beneficiary, { strict: true });
    } catch (error) {
      throw internalError(`Could not verify your available balance.`, error);
    }
    if (amountKobo > earnings.availableBalance) {
      throw new BadRequestException('Withdrawal amount is higher than available balance.');
    }

    const bank = earnings.bankAccount as { bankName?: string; maskedNumber?: string };
    if (!(earnings.bankAccount as { verified?: boolean }).verified) {
      throw new BadRequestException('Verify your payout account before requesting withdrawal.');
    }

    const [recipient] = await this.prisma.$queryRawUnsafe<Array<{ verificationStatus: string }>>(
      'select "verificationStatus"::text as "verificationStatus" from "User" where "id" = $1 limit 1',
      userId,
    );
    // Fails closed: `driver` coming back empty (no matching User row) must be treated the
    // same as "not verified", not silently skipped. The original `driver && ...` check let
    // an unverified/unresolvable driver bypass the KYC gate entirely if this query ever
    // returned zero rows for a valid session.
    if (!recipient || recipient.verificationStatus !== 'VERIFIED') {
      throw new BadRequestException(`Complete KYC approval before requesting ${beneficiary === 'DRIVER' ? 'driver' : 'truck-owner'} payout.`);
    }

    const payout = await this.prisma.payout.create({
      data: {
        driverId: userId,
        amountKobo,
        note,
        bankLabel: [bank?.bankName, bank?.maskedNumber].filter(Boolean).join(' '),
      },
    });
    if (await this.paystackLive()) {
      // An unstamped request would count as test money: unpayable and missing from the balance.
      try {
        await this.prisma.$executeRawUnsafe(`update "Payout" set "paymentMode" = 'live' where "id" = $1`, payout.id);
      } catch (error) {
        await this.prisma.payout.delete({ where: { id: payout.id } }).catch(() => null);
        throw internalError(`Could not record your withdrawal request.`, error);
      }
    }

    await this.prisma.auditLog.create({
      data: {
        actorId: userId,
        action: beneficiary === 'DRIVER' ? 'PAYOUT_WITHDRAWAL_REQUESTED' : 'OWNER_PAYOUT_WITHDRAWAL_REQUESTED',
        entity: 'Payout',
        entityId: payout.id,
        metadata: this.toJson({ amountKobo, beneficiary }),
      },
    }).catch(() => null);

    await this.notifications.create({
      userId,
      title: 'Withdrawal request submitted',
      body: `${this.formatMoney(amountKobo)} is pending Trako finance review.`,
      tone: 'INFO',
      entity: 'Payout',
      entityId: payout.id,
      actionUrl: beneficiary === 'DRIVER' ? '/driver/earnings' : '/owner/earnings',
      preferenceKey: 'escrowPayments',
    });

    return {
      id: payout.id,
      status: payout.status,
      amount: amountKobo,
      amountLabel: this.formatMoney(amountKobo),
      message: 'Withdrawal request submitted for finance review.',
    };
  }

  // This used to catch ANY read failure (a DB outage, a bad query) and return a single
  // fabricated pending withdrawal request - "Trako Driver", "Preview Bank **** 0012",
  // N120,000 - indistinguishable from a real one on the admin finance queue. Worse,
  // reviewPayoutRequest() had a matching special case that let an admin "approve" or
  // "mark paid" that fake id without ever touching the real Payout table - an admin
  // could believe they'd paid a driver N120,000 when nothing happened on either side.
  // A real infra failure here must surface as a real error, never a phantom request.
  async adminPayoutRequests() {
    try {
      const payouts = await this.prisma.payout.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: { driver: { include: { profile: true } } },
      });
      // Transfer columns are added lazily on the first payout, so an older database may not
      // have them yet: then every payout simply has no transfer details.
      const transfers = payouts.length
        ? await this.prisma.$queryRawUnsafe<Array<{ id: string; transferStatus: string | null; transferReference: string | null }>>(
            'select "id", "transferStatus", "transferReference" from "Payout" where "id" = any($1::text[])',
            payouts.map((payout) => payout.id),
          ).catch(() => [])
        : [];
      const transferById = new Map(transfers.map((row) => [row.id, row]));

      return payouts.map((payout) => {
        const transfer = transferById.get(payout.id);
        const manual = transfer?.transferStatus === 'manual';
        return {
          id: payout.id,
          driverId: payout.driverId,
          recipientId: payout.driverId,
          recipientRole: payout.driver.role,
          recipientName: payout.driver.profile?.fullName ?? payout.driver.email,
          driverName: payout.driver.profile?.fullName ?? payout.driver.email,
          driverEmail: payout.driver.email,
          amount: payout.amountKobo,
          amountLabel: this.formatMoney(payout.amountKobo),
          status: payout.status,
          bankLabel: payout.bankLabel || 'Payout account pending',
          note: payout.note,
          reviewNote: payout.reviewNote,
          requestedAt: payout.createdAt.toISOString(),
          requestedAtLabel: payout.createdAt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
          paidBy: payout.status !== 'PAID' ? null : manual ? 'BANK_TRANSFER' : 'PAYSTACK',
          transferStatus: transfer?.transferStatus ?? null,
          transferReference: manual ? transfer?.transferReference?.replace(/^manual:/, '') ?? null : transfer?.transferReference ?? null,
          // Marked paid, but Paystack later reported the transfer failed or reversed: the
          // recipient has not been paid and finance must follow up.
          transferFailed: payout.status === 'PAID' && ['failed', 'reversed'].includes(transfer?.transferStatus ?? ''),
        };
      });
    } catch (error) {
      throw internalError(`Could not load payout requests.`, error);
    }
  }

  async reviewPayoutRequest(
    id: string,
    reviewerId: string,
    input: { decision?: string; note?: string; method?: string; reference?: string },
  ) {
    const decision = String(input.decision ?? '').toUpperCase();
    if (!['APPROVED', 'REJECTED', 'PAID'].includes(decision)) {
      throw new BadRequestException('Use APPROVED, REJECTED, or PAID as the payout decision.');
    }
    const method = String(input.method ?? 'PAYSTACK').toUpperCase();
    if (!['PAYSTACK', 'BANK_TRANSFER'].includes(method)) {
      throw new BadRequestException('Use PAYSTACK or BANK_TRANSFER as the payout method.');
    }
    if (method === 'BANK_TRANSFER') {
      if (decision !== 'PAID') throw new BadRequestException('A bank transfer can only be recorded when marking a payout paid.');
      return this.recordBankTransferPayout(id, reviewerId, input.reference, input.note);
    }
    const note = optionalText(input.note, { label: 'Note', max: 500 });

    const existing = await this.prisma.payout.findUnique({
      where: { id },
      include: { driver: { select: { role: true } } },
    });
    if (!existing) {
      throw new NotFoundException('Payout request not found.');
    }

    if (existing.status === decision) {
      return {
        id: existing.id,
        status: existing.status,
        amount: existing.amountKobo,
        amountLabel: this.formatMoney(existing.amountKobo),
        message: `Payout request is already marked as ${decision.toLowerCase()}.`,
      };
    }

    const allowedTransitions: Record<PayoutStatus, PayoutStatus[]> = {
      PENDING: ['APPROVED', 'REJECTED'],
      APPROVED: ['PAID'],
      REJECTED: [],
      PAID: [],
    };
    if (!allowedTransitions[existing.status].includes(decision as PayoutStatus)) {
      throw new BadRequestException(
        existing.status === 'PENDING' && decision === 'PAID'
          ? 'Approve this payout before marking it paid.'
          : `A ${existing.status.toLowerCase()} payout cannot be changed to ${decision.toLowerCase()}.`,
      );
    }

    // "PAID" used to just flip this status flag - nothing actually moved. Send a real
    // Paystack transfer first and only persist PAID if Paystack actually accepted it, so
    // this can never claim money was sent when it wasn't.
    let transfer: { transferCode: string; transferReference: string; transferStatus: string } | null = null;
    if (decision === 'PAID') {
      const secretKey = this.config.get<string>('PAYSTACK_SECRET_KEY');
      if (!secretKey) throw new BadRequestException('Paystack is not configured yet - cannot send a real payout.');
      await this.ensurePayoutTransferColumns();
      if (await this.paystackLive()) {
        const [row] = await this.prisma.$queryRawUnsafe<Array<{ paymentMode: string | null }>>(
          'select "paymentMode" from "Payout" where "id" = $1 limit 1',
          existing.id,
        );
        if (row?.paymentMode !== 'live') {
          throw new BadRequestException('This request was made against test-mode earnings before Trako went live, so no real transfer can be sent. Reject it instead.');
        }
      }
      const recipientCode = await this.payoutRecipientCode(existing.driverId);
      if (!recipientCode) {
        throw new BadRequestException("This recipient hasn't set up a verified payout bank account yet, so no transfer can be sent.");
      }
      transfer = await this.initiatePaystackTransfer(
        recipientCode,
        existing.amountKobo,
        `payout-${existing.id}-${Date.now()}`,
        `Trako payout ${existing.id}`,
        secretKey,
      );
    }

    const updated = await this.prisma.payout.update({
      where: { id },
      data: {
        status: decision as PayoutStatus,
        reviewedAt: new Date(),
        reviewedById: reviewerId,
        reviewNote: note,
      },
    });

    if (transfer) {
      await this.prisma.$executeRawUnsafe(
        `update "Payout" set "transferCode" = $1, "transferReference" = $2, "transferStatus" = $3 where "id" = $4`,
        transfer.transferCode,
        transfer.transferReference,
        transfer.transferStatus,
        updated.id,
      );
    }

    // The payout row is the mutable business record; this is the immutable trail of who
    // reviewed it and when, kept separate rather than overwriting the audit log itself.
    await this.prisma.auditLog.create({
      data: {
        actorId: reviewerId,
        action: 'PAYOUT_WITHDRAWAL_REVIEWED',
        entity: 'Payout',
        entityId: updated.id,
        metadata: this.toJson({ decision, note, amountKobo: updated.amountKobo, transfer }),
      },
    }).catch(() => null);

    await this.notifications.create({
      userId: updated.driverId,
      title: decision === 'PAID' ? 'Withdrawal paid' : decision === 'APPROVED' ? 'Withdrawal approved' : 'Withdrawal rejected',
      body: `${this.formatMoney(updated.amountKobo)} payout request was marked ${decision.toLowerCase()}.`,
      templateKey: decision === 'PAID' ? 'notifyTpl.driverWithdrawalPaid' : decision === 'APPROVED' ? 'notifyTpl.driverWithdrawalApproved' : undefined,
      vars: { amount: this.formatMoney(updated.amountKobo) },
      tone: decision === 'REJECTED' ? 'DANGER' : 'SUCCESS',
      entity: 'Payout',
      entityId: updated.id,
      actionUrl: existing.driver?.role === 'TRUCK_OWNER' ? '/owner/earnings' : '/driver/earnings',
      preferenceKey: 'escrowPayments',
    });

    return {
      id: updated.id,
      status: updated.status,
      amount: updated.amountKobo,
      amountLabel: this.formatMoney(updated.amountKobo),
      message: `Payout request marked as ${decision.toLowerCase()}.`,
    };
  }

  // Paystack refuses transfers on a Starter business, so finance may pay a withdrawal by bank
  // transfer outside Trako and record it here with the bank's reference. Allowed for an approved
  // payout, or for one marked paid whose Paystack transfer later failed or was reversed (the
  // recipient was never paid). Nothing is sent from here: this only records money already sent.
  private async recordBankTransferPayout(id: string, reviewerId: string, rawReference?: string, rawNote?: string) {
    const reference = String(rawReference ?? '').trim().replace(/\s+/g, ' ');
    if (reference.length < 6 || reference.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9 ./_-]*$/.test(reference)) {
      throw new BadRequestException('Enter the bank transfer reference (6-64 letters, numbers, spaces, dots, dashes or slashes).');
    }
    const note = rawNote?.trim() || null;
    if (note && note.length > 500) throw new BadRequestException('Keep the note under 500 characters.');

    const existing = await this.prisma.payout.findUnique({
      where: { id },
      include: { driver: { select: { role: true } } },
    });
    if (!existing) throw new NotFoundException('Payout request not found.');

    await this.ensurePayoutTransferColumns();
    const [current] = await this.prisma.$queryRawUnsafe<Array<{ transferStatus: string | null; transferReference: string | null }>>(
      'select "transferStatus", "transferReference" from "Payout" where "id" = $1 limit 1',
      id,
    );
    const storedReference = `manual:${reference}`;
    if (existing.status === 'PAID' && current?.transferStatus === 'manual') {
      if (current.transferReference === storedReference) {
        return {
          id: existing.id,
          status: existing.status,
          amount: existing.amountKobo,
          amountLabel: this.formatMoney(existing.amountKobo),
          message: 'This bank transfer is already recorded.',
        };
      }
      throw new BadRequestException('This payout is already recorded as paid by bank transfer.');
    }
    const failedTransfer = existing.status === 'PAID' && ['failed', 'reversed'].includes(current?.transferStatus ?? '');
    if (existing.status !== 'APPROVED' && !failedTransfer) {
      throw new BadRequestException(
        existing.status === 'PENDING'
          ? 'Approve this payout before recording a bank transfer.'
          : existing.status === 'PAID'
            ? 'This payout is already paid through Paystack. Record a bank transfer only if Paystack reports that transfer failed or reversed.'
            : `A ${existing.status.toLowerCase()} payout cannot be marked paid.`,
      );
    }
    if (await this.paystackLive()) {
      const [row] = await this.prisma.$queryRawUnsafe<Array<{ paymentMode: string | null }>>(
        'select "paymentMode" from "Payout" where "id" = $1 limit 1',
        id,
      );
      if (row?.paymentMode !== 'live') {
        throw new BadRequestException('This request was made against test-mode earnings before Trako went live, so it must not be paid with real money. Reject it instead.');
      }
    }

    // One statement, conditional on the state just checked, so two admins recording at the same
    // time (or a Paystack webhook landing in between) cannot both win.
    let updated: Array<{ id: string; driverId: string; amountKobo: number; status: PayoutStatus }>;
    try {
      updated = await this.prisma.$queryRawUnsafe(
        `update "Payout" set "status" = 'PAID'::"PayoutStatus", "reviewedAt" = current_timestamp, "reviewedById" = $2,
           "reviewNote" = $3, "transferCode" = null, "transferReference" = $4, "transferStatus" = 'manual',
           "updatedAt" = current_timestamp
         where "id" = $1
           and ("status" = 'APPROVED'::"PayoutStatus"
             or ("status" = 'PAID'::"PayoutStatus" and "transferStatus" in ('failed', 'reversed')))
         returning "id", "driverId", "amountKobo", "status"::text as "status"`,
        id,
        reviewerId,
        note ?? `Paid by bank transfer, reference ${reference}.`,
        storedReference,
      );
    } catch (error) {
      if (/Payout_transferReference_key|unique/i.test(this.errorMessage(error))) {
        throw new BadRequestException('That bank transfer reference is already recorded against another payout.');
      }
      throw error;
    }
    const payout = updated[0];
    if (!payout) throw new BadRequestException('This payout changed while you were recording it. Refresh and check it again.');

    await this.prisma.auditLog.create({
      data: {
        actorId: reviewerId,
        action: 'PAYOUT_PAID_BY_BANK_TRANSFER',
        entity: 'Payout',
        entityId: payout.id,
        metadata: this.toJson({
          reference,
          note,
          amountKobo: payout.amountKobo,
          previousStatus: existing.status,
          previousTransfer: failedTransfer ? { reference: current?.transferReference, status: current?.transferStatus } : null,
        }),
      },
    }).catch(() => null);

    await this.notifications.create({
      userId: payout.driverId,
      title: 'Withdrawal paid',
      body: `${this.formatMoney(payout.amountKobo)} was sent to your bank account by bank transfer (reference ${reference}).`,
      templateKey: 'notifyTpl.driverWithdrawalPaid',
      vars: { amount: this.formatMoney(payout.amountKobo) },
      tone: 'SUCCESS',
      entity: 'Payout',
      entityId: payout.id,
      actionUrl: existing.driver?.role === 'TRUCK_OWNER' ? '/owner/earnings' : '/driver/earnings',
      preferenceKey: 'escrowPayments',
    });

    return {
      id: payout.id,
      status: 'PAID',
      amount: payout.amountKobo,
      amountLabel: this.formatMoney(payout.amountKobo),
      message: `Recorded as paid by bank transfer (reference ${reference}).`,
    };
  }

  private formatMoney(amountKobo?: number | null) {
    if (!amountKobo) return 'N0';
    return `N${Math.round(Number(amountKobo) / 100).toLocaleString('en-US')}`;
  }

  private toJson(value: unknown): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
  }

  private readonly requiredDriverDocuments = [
    { type: 'license', title: 'Driver license' },
    { type: 'insurance', title: 'Insurance certificate' },
  ] as const;

  // driverDbId() used to be the type slug ("license"/"insurance") ITSELF, used directly
  // as DriverDocument's primary key - which is global across every driver, not scoped to
  // one. Two different drivers uploading a "license" collided on the same row via
  // `on conflict ("id")`: the second upload silently overwrote the first driver's file
  // and review state while the row's userId stayed the FIRST driver's - so driver A's
  // document list could show driver B's actual uploaded photo/ID under driver A's name,
  // and driver B's own upload would appear to have vanished (their own query, scoped by
  // their own userId, would never find the row). Scoping the key per user fixes this.
  private driverDocumentDbId(userId: string, type: string) {
    return `${userId}_${type}`;
  }

  // This used to fall back to 2 fake documents - "Driver license: Verified, valid until
  // Dec 2027" and "Vehicle insurance: missing" - whenever the read failed OR (the normal
  // state for every driver before their first upload, since nothing is pre-seeded) there
  // were genuinely zero real rows yet. A driver could believe their license was already
  // verified when they had never uploaded anything. Mirrors vehicleDocuments()'s honest
  // per-type default below instead: a real "missing" row for anything not yet uploaded,
  // never a fabricated "verified".
  async driverDocuments(userId: string) {
    const rows = await this.prisma.$queryRawUnsafe<
      { id: string; title: string; meta: string; state: string; issued?: Date; expires?: Date; number?: string; fileUrl?: string; reviewNote?: string | null }[]
    >(
      'select "id", "title", "meta", lower("state"::text) as "state", "issued", "expires", "number", "fileUrl", "reviewNote" from "DriverDocument" where "userId" = $1 order by "createdAt" desc',
      userId,
    ).catch((error) => {
      throw internalError(`Could not load driver documents.`, error);
    });

    const byDbId = new Map(rows.map((row) => [row.id, row]));
    return this.requiredDriverDocuments.map(({ type, title }) => {
      const row = byDbId.get(this.driverDocumentDbId(userId, type));
      if (!row) return { id: type, title, meta: 'Upload required', state: 'missing' as const };
      return {
        id: type,
        title: row.title,
        meta: row.meta,
        state: row.state,
        issued: row.issued?.toISOString?.(),
        expires: row.expires?.toISOString?.(),
        number: row.number,
        fileUrl: row.fileUrl,
        reviewNote: row.reviewNote,
      };
    });
  }

  async driverDocument(id: string, userId: string) {
    const documents = await this.driverDocuments(userId);
    const document = documents.find((doc) => doc.id === id);
    if (!document) throw new NotFoundException('Document not found.');
    return document;
  }

  async uploadDriverDocument(
    userId: string,
    id: string,
    input: { fileUrl?: string; url?: string; number?: string; expires?: string; meta?: string },
  ) {
    const fileUrl = String(input.fileUrl ?? input.url ?? '').trim();
    if (!fileUrl) throw new BadRequestException('Document file URL is required.');
    this.assertTrakoUpload(fileUrl);
    const documentNumber = optionalText(input.number, { label: 'Document number', max: 60 });
    const meta = optionalText(input.meta, { label: 'Document note', max: 200 }) ?? 'Uploaded - pending review';

    const expires = input.expires ? new Date(input.expires) : null;
    const expiresValue = expires && !Number.isNaN(expires.getTime()) ? expires : null;
    const title = id
      .split(/[-_]/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ') || 'Driver document';

    try {
      await this.prisma.$queryRawUnsafe(
        `insert into "DriverDocument" ("id", "userId", "title", "meta", "state", "expires", "number", "fileUrl", "updatedAt")
         values ($1, $2, $3, $4, 'PENDING_REVIEW'::"DriverDocumentState", $5, $6, $7, current_timestamp)
         on conflict ("id") do update
         set "meta" = excluded."meta",
             "state" = 'PENDING_REVIEW'::"DriverDocumentState",
             "expires" = excluded."expires",
             "number" = excluded."number",
             "fileUrl" = excluded."fileUrl",
             "reviewNote" = null,
             "reviewedAt" = null,
             "reviewedById" = null,
             "updatedAt" = current_timestamp`,
        this.driverDocumentDbId(userId, id),
        userId,
        title,
        meta,
        expiresValue,
        documentNumber,
        fileUrl,
      );

      await this.prisma.auditLog.create({
        data: {
          actorId: userId,
          action: 'DRIVER_DOCUMENT_UPLOADED',
          entity: 'DriverDocument',
          entityId: this.driverDocumentDbId(userId, id),
          metadata: { fileUrl, number: documentNumber, expires: input.expires ?? null },
        },
      }).catch(() => null);

      await this.notifications.create({
        role: 'ADMIN',
        title: 'Driver document uploaded',
        body: `${title} was uploaded and needs review.`,
        tone: 'WARNING',
        entity: 'DriverDocument',
        entityId: this.driverDocumentDbId(userId, id),
        actionUrl: '/admin/driver-documents',
      });

      return {
        uploaded: true,
        message: 'Driver document uploaded for review.',
        document: { id, title, meta, state: 'pending_review', fileUrl },
      };
    } catch (error) {
      // The insert IS the upload - a driver who believes their license photo was saved
      // when it never persisted has no real document on file, silently. Same
      // fake-success-on-failure pattern this session has repeatedly fixed elsewhere.
      throw internalError(`Could not save this document.`, error);
    }
  }

  // The admin-facing counterpart to uploadDriverDocument() above - previously nothing
  // anywhere ever read PENDING_REVIEW documents back out or set a document to VERIFIED,
  // so a driver's uploaded license/insurance could never actually pass review; the "state"
  // shown was always the wrong hardcoded value regardless of what an admin did (nothing,
  // since there was no admin action to take).
  async pendingDriverDocuments() {
    try {
      const rows = await this.prisma.$queryRawUnsafe<
        { id: string; userId: string; title: string; meta: string; number: string | null; expires: Date | null; fileUrl: string | null; createdAt: Date; email: string; phone: string; fullName: string | null }[]
      >(
        `select d."id", d."userId", d."title", d."meta", d."number", d."expires", d."fileUrl", d."createdAt",
                u."email", u."phone", p."fullName"
         from "DriverDocument" d
         join "User" u on u."id" = d."userId"
         left join "Profile" p on p."userId" = u."id"
         where d."state" = 'PENDING_REVIEW'::"DriverDocumentState"
         order by d."createdAt" asc
         limit 100`,
      );
      return rows.map((row) => ({
        id: row.id,
        userId: row.userId,
        title: row.title,
        meta: row.meta,
        number: row.number,
        expires: row.expires?.toISOString() ?? null,
        fileUrl: row.fileUrl,
        submittedAt: row.createdAt.toISOString(),
        email: row.email,
        phone: row.phone,
        fullName: row.fullName ?? row.email,
      }));
    } catch (error) {
      // This used to have no error handling at all - a real failure surfaced only as
      // NestJS's generic, detail-free "Internal server error".
      throw internalError(`Could not load pending driver documents.`, error);
    }
  }

  async reviewDriverDocument(documentId: string, reviewerId: string, input: { decision?: string; note?: string }) {
    const note = optionalText(input.note, { label: 'Reviewer note', max: 500 });
    const decision = String(input.decision ?? '').toUpperCase();
    if (decision !== 'APPROVE' && decision !== 'REJECT') {
      throw new BadRequestException('Use APPROVE or REJECT as the document decision.');
    }
    const nextState = decision === 'APPROVE' ? 'VERIFIED' : 'REJECTED';

    let updated;
    try {
      const rows = await this.prisma.$queryRawUnsafe<
        { id: string; userId: string; title: string; state: string }[]
      >(
        `update "DriverDocument"
         set "state" = $1::"DriverDocumentState",
             "issued" = case when $1 = 'VERIFIED' then current_timestamp else "issued" end,
             "reviewNote" = $2,
             "reviewedAt" = current_timestamp,
             "reviewedById" = $3,
             "updatedAt" = current_timestamp
         where "id" = $4 and "state" = 'PENDING_REVIEW'::"DriverDocumentState"
         returning "id", "userId", "title", lower("state"::text) as "state"`,
        nextState,
        note,
        reviewerId,
        documentId,
      );
      updated = rows[0];
    } catch (error) {
      throw internalError(`Could not record this decision.`, error);
    }
    if (!updated) throw new NotFoundException('No pending document found for this decision - it may have already been reviewed.');

    await this.prisma.auditLog.create({
      data: {
        actorId: reviewerId,
        action: decision === 'APPROVE' ? 'DRIVER_DOCUMENT_APPROVED' : 'DRIVER_DOCUMENT_REJECTED',
        entity: 'DriverDocument',
        entityId: documentId,
        metadata: { note },
      },
    }).catch(() => null);

    await this.notifications.create({
      userId: updated.userId,
      title: decision === 'APPROVE' ? `${updated.title} verified` : `${updated.title} needs attention`,
      body: decision === 'APPROVE'
        ? `Your ${updated.title.toLowerCase()} has been verified.`
        : note
          ? `Your ${updated.title.toLowerCase()} was not approved: ${note}`
          : `Your ${updated.title.toLowerCase()} was not approved. Please upload a clearer copy.`,
      tone: decision === 'APPROVE' ? 'SUCCESS' : 'DANGER',
      entity: 'DriverDocument',
      entityId: documentId,
      actionUrl: '/driver/documents',
    });

    return { id: updated.id, state: updated.state, decision };
  }

  private readonly requiredVehicleDocuments = [
    { type: 'REGISTRATION', title: 'Vehicle registration' },
    { type: 'INSURANCE', title: 'Insurance certificate' },
    { type: 'ROADWORTHINESS', title: 'Roadworthiness certificate' },
  ] as const;

  async vehicleDocuments(vehicleId: string, ownerId: string) {
    await this.assertVehicleOwner(vehicleId, ownerId);
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      id: string; type: string; title: string; state: string; number: string | null;
      expires: Date | null; fileUrl: string | null; reviewNote: string | null;
    }>>(
      `select "id", "type", "title", lower("state"::text) as "state", "number", "expires", "fileUrl", "reviewNote"
       from "VehicleDocument" where "vehicleId" = $1 order by "createdAt" asc`,
      vehicleId,
    ).catch(() => []);
    const byType = new Map(rows.map((row) => [row.type, row]));
    return this.requiredVehicleDocuments.map((required) => {
      const row = byType.get(required.type);
      return row ? { ...row, expires: row.expires?.toISOString() ?? null } : {
        id: `${vehicleId}-${required.type.toLowerCase()}`,
        vehicleId,
        type: required.type,
        title: required.title,
        state: 'missing',
        number: null,
        expires: null,
        fileUrl: null,
        reviewNote: null,
      };
    });
  }

  async uploadVehicleDocument(
    vehicleId: string,
    ownerId: string,
    typeInput: string,
    input: { fileUrl?: string; url?: string; number?: string; expires?: string },
  ) {
    const vehicle = await this.assertVehicleOwner(vehicleId, ownerId);
    const type = typeInput.trim().toUpperCase();
    const required = this.requiredVehicleDocuments.find((item) => item.type === type);
    if (!required) throw new BadRequestException('Unsupported vehicle document type.');
    const fileUrl = String(input.fileUrl ?? input.url ?? '').trim();
    if (!fileUrl) throw new BadRequestException('Document file URL is required.');
    this.assertTrakoUpload(fileUrl);
    const documentNumber = optionalText(input.number, { label: 'Document number', max: 60 });
    const expires = input.expires ? new Date(input.expires) : null;
    const expiresValue = expires && !Number.isNaN(expires.getTime()) ? expires : null;
    const id = `${vehicleId}-${type.toLowerCase()}`;

    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; state: string }>>(
      `insert into "VehicleDocument" ("id", "vehicleId", "type", "title", "state", "number", "expires", "fileUrl", "updatedAt")
       values ($1, $2, $3, $4, 'PENDING_REVIEW'::"DriverDocumentState", $5, $6, $7, current_timestamp)
       on conflict ("vehicleId", "type") do update set
         "state" = 'PENDING_REVIEW'::"DriverDocumentState", "number" = excluded."number",
         "expires" = excluded."expires", "fileUrl" = excluded."fileUrl", "reviewNote" = null,
         "reviewedAt" = null, "reviewedById" = null, "updatedAt" = current_timestamp
       returning "id", lower("state"::text) as "state"`,
      id, vehicleId, type, required.title, documentNumber, expiresValue, fileUrl,
    ).catch((error) => {
      throw internalError(`Could not save this vehicle document.`, error);
    });

    await this.notifications.create({
      role: 'ADMIN', title: 'Vehicle document uploaded',
      body: `${required.title} for ${vehicle.plateNumber} needs review.`, tone: 'WARNING',
      entity: 'VehicleDocument', entityId: rows[0]?.id ?? id, actionUrl: '/admin/vehicle-documents',
    }).catch(() => null);
    return { uploaded: true, message: 'Vehicle document uploaded for review.', document: rows[0] };
  }

  async pendingVehicleDocuments() {
    try {
      const rows = await this.prisma.$queryRawUnsafe<Array<{
        id: string; vehicleId: string; type: string; title: string; number: string | null;
        expires: Date | null; fileUrl: string | null; createdAt: Date; plateNumber: string;
        ownerId: string; ownerEmail: string; ownerName: string | null;
      }>>(
        `select d."id", d."vehicleId", d."type", d."title", d."number", d."expires", d."fileUrl", d."createdAt",
                v."plateNumber", v."ownerId", u."email" as "ownerEmail", p."fullName" as "ownerName"
         from "VehicleDocument" d join "Vehicle" v on v."id" = d."vehicleId"
         join "User" u on u."id" = v."ownerId" left join "Profile" p on p."userId" = u."id"
         where d."state" = 'PENDING_REVIEW'::"DriverDocumentState"
         order by d."createdAt" asc limit 100`,
      );
      return rows.map((row) => ({
        ...row,
        ownerName: row.ownerName ?? row.ownerEmail,
        expires: row.expires?.toISOString() ?? null,
        submittedAt: row.createdAt.toISOString(),
      }));
    } catch (error) {
      // This used to have no error handling at all - a real failure (e.g. the
      // "PENDING_REVIEW" enum value or a review column missing on production, both real
      // schema-drift bugs found live) surfaced only as NestJS's generic, detail-free
      // "Internal server error", giving no clue what actually broke.
      throw internalError(`Could not load pending vehicle documents.`, error);
    }
  }

  async reviewVehicleDocument(documentId: string, reviewerId: string, input: { decision?: string; note?: string }) {
    const note = optionalText(input.note, { label: 'Reviewer note', max: 500 });
    const decision = String(input.decision ?? '').toUpperCase();
    if (!['APPROVE', 'REJECT'].includes(decision)) throw new BadRequestException('Use APPROVE or REJECT as the document decision.');
    if (decision === 'REJECT' && !note) throw new BadRequestException('A reviewer note is required when rejecting a document.');
    const state = decision === 'APPROVE' ? 'VERIFIED' : 'REJECTED';
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; vehicleId: string; title: string; ownerId: string; plateNumber: string; state: string }>>(
      `update "VehicleDocument" d set "state" = $1::"DriverDocumentState", "reviewNote" = $2,
         "reviewedAt" = current_timestamp, "reviewedById" = $3, "updatedAt" = current_timestamp
       from "Vehicle" v where d."id" = $4 and d."vehicleId" = v."id"
         and d."state" = 'PENDING_REVIEW'::"DriverDocumentState"
       returning d."id", d."vehicleId", d."title", v."ownerId", v."plateNumber", lower(d."state"::text) as "state"`,
      state, note, reviewerId, documentId,
    ).catch((error) => {
      throw internalError(`Could not record this vehicle document decision.`, error);
    });
    const updated = rows[0];
    if (!updated) throw new NotFoundException('No pending vehicle document found; it may already have been reviewed.');
    await this.notifications.create({
      userId: updated.ownerId,
      title: decision === 'APPROVE' ? `${updated.title} verified` : `${updated.title} needs attention`,
      body: decision === 'APPROVE'
        ? `${updated.title} for ${updated.plateNumber} is verified.`
        : `${updated.title} for ${updated.plateNumber} was rejected: ${note}`,
      tone: decision === 'APPROVE' ? 'SUCCESS' : 'DANGER',
      entity: 'VehicleDocument', entityId: updated.id, actionUrl: `/owner/vehicle-documents/${updated.vehicleId}`,
    }).catch(() => null);
    return { id: updated.id, vehicleId: updated.vehicleId, state: updated.state, decision };
  }

  private async assertVehicleOwner(vehicleId: string, ownerId: string) {
    const vehicle = await this.prisma.vehicle.findFirst({ where: { id: vehicleId, ownerId }, select: { id: true, plateNumber: true } });
    if (!vehicle) throw new NotFoundException('Truck not found for this owner account.');
    return vehicle;
  }

  // True once a live Paystack key is configured; see paystack-mode.ts for why rows are stamped.
  private async paystackLive() {
    if (paystackMode(this.config.get<string>('PAYSTACK_SECRET_KEY')) !== 'live') return false;
    await ensurePaymentModeColumns(this.prisma);
    return true;
  }

  private async ensurePayoutTransferColumns() {
    await this.prisma.$executeRawUnsafe(`alter table "BankAccount" add column if not exists "recipientCode" text`);
    await this.prisma.$executeRawUnsafe(`alter table "Payout" add column if not exists "transferCode" text`);
    await this.prisma.$executeRawUnsafe(`alter table "Payout" add column if not exists "transferReference" text`);
    await this.prisma.$executeRawUnsafe(`alter table "Payout" add column if not exists "transferStatus" text`);
    await this.prisma.$executeRawUnsafe(`create unique index if not exists "Payout_transferReference_key" on "Payout"("transferReference")`);
  }

  private async ensureVehicleExpenseLedger() {
    await this.prisma.$executeRawUnsafe(
      `create table if not exists "VehicleExpense" (
         "id" text primary key,
         "vehicleId" text not null references "Vehicle"("id") on delete cascade,
         "ownerId" text not null references "User"("id") on delete cascade,
         "category" text not null,
         "amountKobo" integer not null,
         "description" text,
         "serviceDate" timestamp(3) not null,
         "odometerKm" integer,
         "receiptUrl" text,
         "nextServiceDate" timestamp(3),
         "createdAt" timestamp(3) not null default current_timestamp,
         "updatedAt" timestamp(3) not null default current_timestamp
       )`,
    );
    // The API role owns the table and bypasses RLS; with no policies, Supabase's public roles get nothing.
    await this.prisma.$executeRawUnsafe('alter table "VehicleExpense" enable row level security');
    await this.prisma.$executeRawUnsafe('create index if not exists "VehicleExpense_vehicleId_serviceDate_idx" on "VehicleExpense"("vehicleId", "serviceDate")');
    await this.prisma.$executeRawUnsafe('create index if not exists "VehicleExpense_ownerId_idx" on "VehicleExpense"("ownerId")');
  }

  async ownerVehicleIncome(ownerId: string) {
    await this.ensureVehicleExpenseLedger();
    await ensurePlatformFeeColumn(this.prisma);
    const driverSharePercent = await this.driverSettlementSharePercent();
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      vehicleId: string; plateNumber: string; type: string; releasedIncome: bigint | number;
      pendingIncome: bigint | number; completedLoads: bigint | number; totalExpenses: bigint | number;
      nextServiceDate: Date | null;
    }>>(
      `select v."id" as "vehicleId", v."plateNumber", v."type",
         coalesce((select sum((case when e."driverPayKobo" is not null then (e."amount" - coalesce(e."platformFeeKobo", 0)) - e."driverPayKobo" else round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * (100 - $2::numeric) / 100) end))
           from "DriverAssignment" da join "Escrow" e on e."shipmentId" = da."shipmentId"
           where da."vehicleId" = v."id" and da."status" = 'ACCEPTED'::"AssignmentStatus"
             and da."driverId" <> v."ownerId" and e."status" = 'RELEASED'::"EscrowStatus"), 0) as "releasedIncome",
         coalesce((select sum((case when e."driverPayKobo" is not null then (e."amount" - coalesce(e."platformFeeKobo", 0)) - e."driverPayKobo" else round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * (100 - $2::numeric) / 100) end))
           from "DriverAssignment" da join "Escrow" e on e."shipmentId" = da."shipmentId"
           where da."vehicleId" = v."id" and da."status" = 'ACCEPTED'::"AssignmentStatus"
             and da."driverId" <> v."ownerId" and e."status" in ('FUNDED'::"EscrowStatus", 'HELD'::"EscrowStatus", 'RELEASE_READY'::"EscrowStatus")), 0) as "pendingIncome",
         (select count(*) from "DriverAssignment" da join "Shipment" s on s."id" = da."shipmentId"
           where da."vehicleId" = v."id" and da."status" = 'ACCEPTED'::"AssignmentStatus" and s."status" = 'COMPLETED'::"ShipmentStatus") as "completedLoads",
         coalesce((select sum(x."amountKobo") from "VehicleExpense" x where x."vehicleId" = v."id"), 0) as "totalExpenses",
         (select min(x."nextServiceDate") from "VehicleExpense" x where x."vehicleId" = v."id" and x."nextServiceDate" >= current_timestamp) as "nextServiceDate"
       from "Vehicle" v where v."ownerId" = $1 order by v."createdAt" desc`,
      ownerId, driverSharePercent,
    );
    return rows.map((row) => {
      const releasedIncome = Number(row.releasedIncome ?? 0);
      const totalExpenses = Number(row.totalExpenses ?? 0);
      return {
        vehicleId: row.vehicleId,
        plateNumber: row.plateNumber,
        type: row.type,
        releasedIncome,
        releasedIncomeLabel: this.formatMoney(releasedIncome),
        pendingIncome: Number(row.pendingIncome ?? 0),
        pendingIncomeLabel: this.formatMoney(Number(row.pendingIncome ?? 0)),
        totalExpenses,
        totalExpensesLabel: this.formatMoney(totalExpenses),
        netIncome: releasedIncome - totalExpenses,
        netIncomeLabel: this.formatMoney(releasedIncome - totalExpenses),
        completedLoads: Number(row.completedLoads ?? 0),
        nextServiceDate: row.nextServiceDate?.toISOString() ?? null,
      };
    });
  }

  private ownerReportingPeriod(month?: string) {
    const normalized = String(month ?? '').trim();
    if (normalized && !/^\d{4}-(0[1-9]|1[0-2])$/.test(normalized)) {
      throw new BadRequestException('Use month format YYYY-MM.');
    }
    const now = new Date();
    const [year, monthNumber] = normalized
      ? normalized.split('-').map(Number)
      : [now.getUTCFullYear(), now.getUTCMonth() + 1];
    const start = new Date(Date.UTC(year, monthNumber - 1, 1));
    const end = new Date(Date.UTC(year, monthNumber, 1));
    const effectiveEnd = new Date(Math.min(end.getTime(), now.getTime()));
    const elapsedDays = Math.max(1, Math.ceil((effectiveEnd.getTime() - start.getTime()) / 86_400_000));
    return {
      key: `${year}-${String(monthNumber).padStart(2, '0')}`,
      label: start.toLocaleDateString('en-NG', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
      start,
      end,
      elapsedDays,
    };
  }

  async ownerFleetAnalytics(ownerId: string, month?: string) {
    await this.ensureVehicleExpenseLedger();
    const period = this.ownerReportingPeriod(month);
    await ensurePlatformFeeColumn(this.prisma);
    const driverSharePercent = await this.driverSettlementSharePercent();
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      vehicleId: string; plateNumber: string; type: string; isActive: boolean;
      releasedIncome: bigint | number; expenses: bigint | number; completedLoads: bigint | number;
      activeLoads: bigint | number; distanceKm: bigint | number; operationalMinutes: bigint | number;
      nextServiceDate: Date | null; latestOdometerKm: bigint | number | null;
    }>>(
      `select v."id" as "vehicleId", v."plateNumber", v."type", v."isActive",
         coalesce(sum(case when e."status" = 'RELEASED'::"EscrowStatus"
           and e."updatedAt" >= $3 and e."updatedAt" < $4 and da."driverId" <> v."ownerId"
           then (case when e."driverPayKobo" is not null then (e."amount" - coalesce(e."platformFeeKobo", 0)) - e."driverPayKobo" else round((e."amount" - coalesce(e."platformFeeKobo", 0))::numeric * (100 - $2::numeric) / 100) end) else 0 end), 0) as "releasedIncome",
         coalesce((select sum(x."amountKobo") from "VehicleExpense" x
           where x."vehicleId" = v."id" and x."serviceDate" >= $3 and x."serviceDate" < $4), 0) as "expenses",
         count(distinct case when s."status" = 'COMPLETED'::"ShipmentStatus"
           and s."updatedAt" >= $3 and s."updatedAt" < $4 then s."id" end) as "completedLoads",
         count(distinct case when s."status" not in ('COMPLETED'::"ShipmentStatus", 'CANCELLED'::"ShipmentStatus", 'DISPUTED'::"ShipmentStatus")
           then s."id" end) as "activeLoads",
         coalesce(sum(case when s."status" = 'COMPLETED'::"ShipmentStatus"
           and s."updatedAt" >= $3 and s."updatedAt" < $4 then coalesce(s."distanceKm", 0) else 0 end), 0) as "distanceKm",
         coalesce(sum(case when s."updatedAt" >= $3 and s."updatedAt" < $4
           then coalesce(s."durationMinutes", 480) else 0 end), 0) as "operationalMinutes",
         (select x."nextServiceDate" from "VehicleExpense" x where x."vehicleId" = v."id" and x."nextServiceDate" is not null
           order by x."createdAt" desc limit 1) as "nextServiceDate",
         (select max(x."odometerKm") from "VehicleExpense" x where x."vehicleId" = v."id") as "latestOdometerKm"
       from "Vehicle" v
       left join "DriverAssignment" da on da."vehicleId" = v."id" and da."status" = 'ACCEPTED'::"AssignmentStatus"
       left join "Shipment" s on s."id" = da."shipmentId"
       left join "Escrow" e on e."shipmentId" = s."id"
       where v."ownerId" = $1
       group by v."id", v."plateNumber", v."type", v."isActive", v."createdAt"
       order by v."createdAt" desc`,
      ownerId, driverSharePercent, period.start, period.end,
    );
    const now = Date.now();
    const capacityMinutes = period.elapsedDays * 10 * 60;
    const vehicles = rows.map((row) => {
      const releasedIncome = Number(row.releasedIncome ?? 0);
      const expenses = Number(row.expenses ?? 0);
      const netIncome = releasedIncome - expenses;
      const operationalMinutes = Number(row.operationalMinutes ?? 0);
      const nextServiceDate = row.nextServiceDate?.toISOString() ?? null;
      const daysUntilService = nextServiceDate
        ? Math.ceil((new Date(nextServiceDate).getTime() - now) / 86_400_000)
        : null;
      const maintenanceStatus = daysUntilService === null
        ? 'UNSCHEDULED'
        : daysUntilService < 0 ? 'OVERDUE' : daysUntilService <= 14 ? 'DUE_SOON' : 'SCHEDULED';
      return {
        vehicleId: row.vehicleId,
        plateNumber: row.plateNumber,
        type: row.type,
        isActive: row.isActive,
        releasedIncome,
        releasedIncomeLabel: this.formatMoney(releasedIncome),
        expenses,
        expensesLabel: this.formatMoney(expenses),
        netIncome,
        netIncomeLabel: this.formatMoney(netIncome),
        profitMarginPercent: releasedIncome > 0 ? Math.round((netIncome / releasedIncome) * 1000) / 10 : 0,
        completedLoads: Number(row.completedLoads ?? 0),
        activeLoads: Number(row.activeLoads ?? 0),
        distanceKm: Math.round(Number(row.distanceKm ?? 0) * 10) / 10,
        utilizationPercent: Math.min(100, Math.round((operationalMinutes / capacityMinutes) * 1000) / 10),
        revenuePerKm: Number(row.distanceKm ?? 0) > 0 ? Math.round(releasedIncome / Number(row.distanceKm)) : 0,
        revenuePerKmLabel: this.formatMoney(Number(row.distanceKm ?? 0) > 0 ? Math.round(releasedIncome / Number(row.distanceKm)) : 0),
        nextServiceDate,
        daysUntilService,
        maintenanceStatus,
        latestOdometerKm: row.latestOdometerKm === null ? null : Number(row.latestOdometerKm),
      };
    });
    const ranked = [...vehicles].sort((a, b) => b.netIncome - a.netIncome);
    const profitabilityRanks = new Map(ranked.map((vehicle, index) => [vehicle.vehicleId, index + 1]));
    const totalIncome = vehicles.reduce((sum, vehicle) => sum + vehicle.releasedIncome, 0);
    const totalExpenses = vehicles.reduce((sum, vehicle) => sum + vehicle.expenses, 0);
    const totalOperationalMinutes = rows.reduce((sum, row) => sum + Number(row.operationalMinutes ?? 0), 0);
    const maintenanceDue = vehicles.filter((vehicle) => ['OVERDUE', 'DUE_SOON'].includes(vehicle.maintenanceStatus)).length;
    return {
      month: period.key,
      monthLabel: period.label,
      generatedAt: new Date().toISOString(),
      summary: {
        vehicleCount: vehicles.length,
        totalIncome,
        totalIncomeLabel: this.formatMoney(totalIncome),
        totalExpenses,
        totalExpensesLabel: this.formatMoney(totalExpenses),
        netIncome: totalIncome - totalExpenses,
        netIncomeLabel: this.formatMoney(totalIncome - totalExpenses),
        completedLoads: vehicles.reduce((sum, vehicle) => sum + vehicle.completedLoads, 0),
        distanceKm: Math.round(vehicles.reduce((sum, vehicle) => sum + vehicle.distanceKm, 0) * 10) / 10,
        utilizationPercent: vehicles.length
          ? Math.min(100, Math.round((totalOperationalMinutes / (capacityMinutes * vehicles.length)) * 1000) / 10)
          : 0,
        maintenanceDue,
      },
      vehicles: vehicles.map((vehicle) => ({ ...vehicle, profitabilityRank: profitabilityRanks.get(vehicle.vehicleId) ?? 0 })),
    };
  }

  async vehicleExpenses(vehicleId: string, ownerId: string) {
    await this.assertVehicleOwner(vehicleId, ownerId);
    await this.ensureVehicleExpenseLedger();
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      id: string; vehicleId: string; category: string; amountKobo: number; description: string | null;
      serviceDate: Date; odometerKm: number | null; receiptUrl: string | null; nextServiceDate: Date | null; createdAt: Date;
    }>>(
      `select "id", "vehicleId", "category", "amountKobo", "description", "serviceDate", "odometerKm", "receiptUrl", "nextServiceDate", "createdAt"
       from "VehicleExpense" where "vehicleId" = $1 and "ownerId" = $2 order by "serviceDate" desc, "createdAt" desc`,
      vehicleId, ownerId,
    );
    return rows.map((row) => ({
      ...row,
      amountLabel: this.formatMoney(row.amountKobo),
      serviceDate: row.serviceDate.toISOString(),
      nextServiceDate: row.nextServiceDate?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async createVehicleExpense(vehicleId: string, ownerId: string, input: VehicleExpenseInput) {
    const vehicle = await this.assertVehicleOwner(vehicleId, ownerId);
    await this.ensureVehicleExpenseLedger();
    const category = String(input.category ?? '').trim().toUpperCase();
    const allowedCategories = ['FUEL', 'SERVICE', 'REPAIR', 'TYRES', 'INSURANCE', 'TOLL', 'OTHER'];
    if (!allowedCategories.includes(category)) throw new BadRequestException(`Use one of: ${allowedCategories.join(', ')}.`);
    const amountKobo = Number(input.amountKobo ?? input.amount ?? 0);
    if (!Number.isFinite(amountKobo) || amountKobo <= 0) throw new BadRequestException('Enter a valid expense amount.');
    // The column is a Postgres integer; a larger amount used to fail the insert with a 500.
    if (Math.round(amountKobo) > MAX_INT_KOBO) throw new BadRequestException('That expense amount is too large. Record it in smaller parts.');
    const description = optionalText(input.description, { label: 'Description', max: 500 });
    const serviceDate = input.serviceDate ? new Date(input.serviceDate) : new Date();
    if (Number.isNaN(serviceDate.getTime())) throw new BadRequestException('Enter a valid expense date.');
    const nextServiceDate = input.nextServiceDate ? new Date(input.nextServiceDate) : null;
    if (nextServiceDate && Number.isNaN(nextServiceDate.getTime())) throw new BadRequestException('Enter a valid next service date.');
    const odometerKm = input.odometerKm === undefined || input.odometerKm === null ? null : Math.max(0, Math.round(Number(input.odometerKm)));
    if (odometerKm !== null && odometerKm > 10_000_000) throw new BadRequestException('Enter a valid odometer reading.');
    const receiptUrl = mediaLink(input.receiptUrl, 'Receipt');
    const id = `expense_${randomUUID().replace(/-/g, '')}`;
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; category: string; amountKobo: number; serviceDate: Date }>>(
      `insert into "VehicleExpense" ("id", "vehicleId", "ownerId", "category", "amountKobo", "description", "serviceDate", "odometerKm", "receiptUrl", "nextServiceDate")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       returning "id", "category", "amountKobo", "serviceDate"`,
      id, vehicleId, ownerId, category, Math.round(amountKobo), description, serviceDate,
      Number.isFinite(odometerKm) ? odometerKm : null, receiptUrl, nextServiceDate,
    );
    await this.prisma.auditLog.create({
      data: { actorId: ownerId, action: 'VEHICLE_EXPENSE_RECORDED', entity: 'Vehicle', entityId: vehicleId, metadata: this.toJson({ expenseId: id, category, amountKobo: Math.round(amountKobo) }) },
    }).catch(() => null);
    return { ...rows[0], plateNumber: vehicle.plateNumber, amountLabel: this.formatMoney(amountKobo), serviceDate: rows[0]?.serviceDate.toISOString() };
  }

  async deleteVehicleExpense(vehicleId: string, expenseId: string, ownerId: string) {
    await this.assertVehicleOwner(vehicleId, ownerId);
    await this.ensureVehicleExpenseLedger();
    const deleted = await this.prisma.$executeRawUnsafe(
      'delete from "VehicleExpense" where "id" = $1 and "vehicleId" = $2 and "ownerId" = $3',
      expenseId, vehicleId, ownerId,
    );
    if (!deleted) throw new NotFoundException('Expense record not found.');
    return { id: expenseId, deleted: true };
  }

  private isVehicleDocumentsReady(documents: Array<{ type: string; state: string; expires: Date | string | null }>) {
    const now = Date.now();
    return this.requiredVehicleDocuments.every((required) => documents.some((document) =>
      document.type === required.type
      && document.state === 'VERIFIED'
      && (!document.expires || new Date(document.expires).getTime() > now),
    ));
  }

  // Without this, no real (non-seed) driver could ever be matched to a shipment: both
  // manual dispatch (shipments.service.ts's offerAssignment()) and automatic best-match
  // only ever consider a driver's `driverVehicles` relation, and nothing else in the app
  // ever wrote Vehicle.assignedDriverId - a registered truck and a verified driver could
  // exist side by side forever with no way to link them.
  async fleetAssignments() {
    try {
      const [vehicles, drivers] = await Promise.all([
        this.prisma.vehicle.findMany({
          where: { isActive: true },
          include: {
            owner: { include: { profile: true } },
            assignedDriver: { include: { profile: true } },
            documents: { select: { type: true, state: true, expires: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 200,
        }),
        this.prisma.user.findMany({
          where: { role: 'DRIVER', isActive: true, verificationStatus: 'VERIFIED' },
          include: {
            profile: true,
            driverVehicles: { where: { isActive: true }, select: { id: true, plateNumber: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 200,
        }),
      ]);
      return {
        vehicles: vehicles.map((vehicle) => ({
          id: vehicle.id,
          plateNumber: vehicle.plateNumber,
          type: vehicle.type,
          capacityKg: vehicle.capacityKg,
          capacityM3: vehicle.capacityM3,
          ownerId: vehicle.ownerId,
          ownerName: vehicle.owner.profile?.fullName ?? vehicle.owner.email,
          documentsReady: this.isVehicleDocumentsReady(vehicle.documents),
          assignedDriverId: vehicle.assignedDriverId,
          assignedDriverName: vehicle.assignedDriver
            ? (vehicle.assignedDriver.profile?.fullName ?? vehicle.assignedDriver.email)
            : null,
        })),
        drivers: drivers.map((driver) => ({
          id: driver.id,
          fullName: driver.profile?.fullName ?? driver.email,
          email: driver.email,
          phone: driver.phone,
          assignedVehicleId: driver.driverVehicles[0]?.id ?? null,
          assignedVehiclePlate: driver.driverVehicles[0]?.plateNumber ?? null,
        })),
      };
    } catch (error) {
      throw internalError(`Could not load fleet assignments.`, error);
    }
  }

  // 3 Dec: an owner used to assign any verified driver straight onto their truck - including a
  // driver already driving another owner's truck, who was moved off it without being asked and
  // without that owner being told. An owner now sends an invite; the driver accepts or declines
  // it in the app (/driver/trucks), and only an accepted invite assigns the truck. Operations
  // (admin/dispatcher) still assign directly through assignDriverToVehicle().
  async assignDriverToOwnedVehicle(vehicleId: string, driverId: string, ownerId: string) {
    return this.inviteDriverToOwnedVehicle(vehicleId, driverId, ownerId);
  }

  async inviteDriverToOwnedVehicle(vehicleId: string, driverId: string, ownerId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: vehicleId },
      include: { documents: { select: { type: true, state: true, expires: true } } },
    });
    if (!vehicle) throw new NotFoundException('Truck not found.');
    if (vehicle.ownerId !== ownerId) throw new ForbiddenException('You can only assign drivers to trucks that belong to your fleet.');
    if (!vehicle.isActive) throw new BadRequestException(`${vehicle.plateNumber} is out of service. Put it back in service before inviting a driver.`);
    if (!this.isVehicleDocumentsReady(vehicle.documents)) {
      throw new BadRequestException('This truck cannot be assigned until registration, insurance, and roadworthiness documents are verified and current.');
    }
    const driver = await this.prisma.user.findUnique({ where: { id: driverId } });
    if (!driver || driver.role !== 'DRIVER' || !driver.isActive || driver.verificationStatus !== 'VERIFIED') {
      throw new BadRequestException('Only KYC-verified active drivers can be assigned to a truck.');
    }
    if (vehicle.assignedDriverId === driverId) throw new BadRequestException(`This driver already drives ${vehicle.plateNumber}.`);
    // 3 Dec: accepting an invite to a truck with a driver replaced them without a word, even
    // mid-load. The owner takes the current driver off first (refused during a load), then invites.
    if (vehicle.assignedDriverId) {
      throw new BadRequestException(`${vehicle.plateNumber} already has a driver. Remove them from the truck first, then invite another driver.`);
    }

    await this.ensureFleetInvites();
    const open = await this.openFleetInvite(vehicleId, driverId);
    if (open) return this.fleetInviteResult(open.id, vehicle.plateNumber, driverId, true);

    const id = `invite_${randomUUID().replace(/-/g, '')}`;
    try {
      await this.prisma.$executeRawUnsafe(
        `insert into "FleetInvite" ("id", "vehicleId", "ownerId", "driverId") values ($1, $2, $3, $4)`,
        id, vehicleId, ownerId, driverId,
      );
    } catch (error) {
      // Two taps at once: the one-open-invite index refused the second; answer with the first.
      const raced = await this.openFleetInvite(vehicleId, driverId);
      if (raced) return this.fleetInviteResult(raced.id, vehicle.plateNumber, driverId, true);
      throw internalError(`Could not send this invite.`, error);
    }

    const [ownerName, currentTruck] = await Promise.all([
      this.displayName(ownerId),
      this.prisma.vehicle.findFirst({ where: { assignedDriverId: driverId }, select: { plateNumber: true } }),
    ]);
    await this.notifications.create({
      userId: driverId, role: 'DRIVER', title: 'Truck invite',
      body: `${ownerName} invites you to drive ${vehicle.plateNumber} (${vehicle.type}).`
        + (currentTruck ? ` Accepting moves you off ${currentTruck.plateNumber}.` : '')
        + ' Accept or decline in My trucks.',
      tone: 'INFO', entity: 'FleetInvite', entityId: id, actionUrl: '/driver/trucks',
    }).catch(() => null);
    await this.prisma.auditLog.create({
      data: { actorId: ownerId, action: 'FLEET_INVITE_SENT', entity: 'Vehicle', entityId: vehicleId, metadata: this.toJson({ inviteId: id, driverId }) },
    }).catch(() => null);
    return this.fleetInviteResult(id, vehicle.plateNumber, driverId, false);
  }

  private fleetInviteResult(id: string, plateNumber: string, driverId: string, alreadyInvited: boolean) {
    return {
      id,
      status: 'PENDING' as const,
      plateNumber,
      driverId,
      alreadyInvited,
      message: alreadyInvited
        ? 'This driver already has an open invite for this truck.'
        : 'Invite sent. The driver is assigned once they accept.',
    };
  }

  async ownerFleetInvites(ownerId: string) {
    await this.ensureFleetInvites();
    return this.fleetInviteRows(`i."ownerId" = $1 and (i."status" = 'PENDING' or i."createdAt" > current_timestamp - interval '30 days')`, ownerId);
  }

  async cancelFleetInvite(inviteId: string, ownerId: string) {
    await this.ensureFleetInvites();
    const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; driverId: string; vehicleId: string }>>(
      `update "FleetInvite" set "status" = 'CANCELLED', "respondedAt" = current_timestamp
       where "id" = $1 and "ownerId" = $2 and "status" = 'PENDING' returning "id", "driverId", "vehicleId"`,
      inviteId, ownerId,
    );
    const invite = rows[0];
    if (!invite) throw new NotFoundException('No open invite found.');
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: invite.vehicleId }, select: { plateNumber: true } });
    await this.notifications.create({
      userId: invite.driverId, role: 'DRIVER', title: 'Truck invite withdrawn',
      body: `The owner withdrew the invite to drive ${vehicle?.plateNumber ?? 'their truck'}.`,
      tone: 'INFO', entity: 'FleetInvite', entityId: invite.id, actionUrl: '/driver/trucks',
    }).catch(() => null);
    return { id: invite.id, status: 'CANCELLED' };
  }

  async driverFleetInvites(driverId: string) {
    await this.ensureFleetInvites();
    return this.fleetInviteRows(`i."driverId" = $1 and i."status" = 'PENDING'`, driverId);
  }

  async respondToFleetInvite(inviteId: string, driverId: string, decisionInput: string) {
    const decision = String(decisionInput ?? '').toUpperCase();
    if (decision !== 'ACCEPT' && decision !== 'DECLINE') throw new BadRequestException('Accept or decline the invite.');
    await this.ensureFleetInvites();
    const [invite] = await this.prisma.$queryRawUnsafe<Array<{ id: string; vehicleId: string; ownerId: string }>>(
      `select "id", "vehicleId", "ownerId" from "FleetInvite" where "id" = $1 and "driverId" = $2 and "status" = 'PENDING' limit 1`,
      inviteId, driverId,
    );
    if (!invite) throw new NotFoundException('This invite is no longer open.');
    const [vehicle, driverName] = await Promise.all([
      this.prisma.vehicle.findUnique({ where: { id: invite.vehicleId }, select: { plateNumber: true, ownerId: true, isActive: true, assignedDriverId: true } }),
      this.displayName(driverId),
    ]);
    const plate = vehicle?.plateNumber ?? 'the truck';

    if (decision === 'DECLINE') {
      await this.closeFleetInvite(invite.id, 'DECLINED');
      await this.notifications.create({
        userId: invite.ownerId, title: 'Truck invite declined',
        body: `${driverName} declined to drive ${plate}.`,
        tone: 'INFO', entity: 'FleetInvite', entityId: invite.id, actionUrl: '/owner/drivers',
      }).catch(() => null);
      return { id: invite.id, status: 'DECLINED' };
    }

    // The truck may have changed hands or left service since the invite was sent.
    if (!vehicle || vehicle.ownerId !== invite.ownerId || !vehicle.isActive) {
      await this.closeFleetInvite(invite.id, 'CANCELLED');
      throw new BadRequestException(`${plate} is no longer available to drive.`);
    }
    // The truck got a driver after the invite was sent (operations assigned one): accepting
    // would replace them, so the invite closes instead.
    if (vehicle.assignedDriverId && vehicle.assignedDriverId !== driverId) {
      await this.closeFleetInvite(invite.id, 'CANCELLED');
      throw new BadRequestException(`${plate} has another driver now, so this invite has closed.`);
    }
    // Re-checks the truck papers, the driver's verification and any live trip of theirs, and
    // closes the truck's other open invites.
    const assigned = await this.assignDriverToVehicleInternal(invite.vehicleId, driverId, 'The truck owner', {
      title: 'Truck invite accepted',
      body: `${driverName} accepted your invite and now drives ${plate}.`,
    }, invite.id);
    await this.closeFleetInvite(invite.id, 'ACCEPTED');
    return { id: invite.id, status: 'ACCEPTED', vehicle: assigned };
  }

  private async closeFleetInvite(inviteId: string, status: 'ACCEPTED' | 'DECLINED' | 'CANCELLED') {
    await this.prisma.$executeRawUnsafe(
      `update "FleetInvite" set "status" = $2, "respondedAt" = current_timestamp where "id" = $1 and "status" = 'PENDING'`,
      inviteId, status,
    );
  }

  private async openFleetInvite(vehicleId: string, driverId: string) {
    const [row] = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `select "id" from "FleetInvite" where "vehicleId" = $1 and "driverId" = $2 and "status" = 'PENDING' limit 1`,
      vehicleId, driverId,
    );
    return row ?? null;
  }

  private async fleetInviteRows(where: string, userId: string) {
    const rows = await this.prisma.$queryRawUnsafe<Array<{
      id: string; status: string; createdAt: Date; respondedAt: Date | null;
      vehicleId: string; plateNumber: string; type: string; capacityKg: number | null; capacityM3: number | null;
      driverId: string; driverName: string | null; driverEmail: string;
      ownerId: string; ownerName: string | null; ownerEmail: string;
    }>>(
      `select i."id", i."status", i."createdAt", i."respondedAt",
              v."id" as "vehicleId", v."plateNumber", v."type", v."capacityKg", v."capacityM3",
              d."id" as "driverId", dp."fullName" as "driverName", d."email" as "driverEmail",
              o."id" as "ownerId", op."fullName" as "ownerName", o."email" as "ownerEmail"
       from "FleetInvite" i
       join "Vehicle" v on v."id" = i."vehicleId"
       join "User" d on d."id" = i."driverId" left join "Profile" dp on dp."userId" = d."id"
       join "User" o on o."id" = i."ownerId" left join "Profile" op on op."userId" = o."id"
       where ${where}
       order by i."createdAt" desc limit 100`,
      userId,
    );
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      respondedAt: row.respondedAt?.toISOString() ?? null,
      vehicleId: row.vehicleId,
      plateNumber: row.plateNumber,
      type: row.type,
      capacity: row.capacityKg ? `${(row.capacityKg / 1000).toFixed(1)}t` : null,
      volumeCapacity: row.capacityM3 ? `${Number(row.capacityM3).toFixed(1)}m³` : null,
      driverId: row.driverId,
      driverName: row.driverName ?? row.driverEmail,
      ownerId: row.ownerId,
      ownerName: row.ownerName ?? row.ownerEmail,
    }));
  }

  private fleetInvitesReady?: Promise<void>;

  // Created on first use, like the other newer tables (see CLAUDE.md). Pending invites older
  // than 14 days are closed so a forgotten invite cannot assign a truck months later.
  private async ensureFleetInvites() {
    this.fleetInvitesReady ??= (async () => {
      await this.prisma.$executeRawUnsafe(
        `create table if not exists "FleetInvite" (
           "id" text primary key,
           "vehicleId" text not null references "Vehicle"("id") on delete cascade,
           "ownerId" text not null references "User"("id") on delete cascade,
           "driverId" text not null references "User"("id") on delete cascade,
           "status" text not null default 'PENDING',
           "createdAt" timestamp(3) not null default current_timestamp,
           "respondedAt" timestamp(3)
         )`,
      );
      // The API role bypasses RLS; with no policies, Supabase's public roles get nothing.
      await this.prisma.$executeRawUnsafe('alter table "FleetInvite" enable row level security');
      await this.prisma.$executeRawUnsafe(
        `create unique index if not exists "FleetInvite_one_open_idx" on "FleetInvite"("vehicleId", "driverId") where "status" = 'PENDING'`,
      );
      await this.prisma.$executeRawUnsafe('create index if not exists "FleetInvite_driverId_status_idx" on "FleetInvite"("driverId", "status")');
      await this.prisma.$executeRawUnsafe('create index if not exists "FleetInvite_ownerId_idx" on "FleetInvite"("ownerId")');
    })().catch((error) => {
      this.fleetInvitesReady = undefined;
      throw internalError(`Could not open truck invites.`, error);
    });
    await this.fleetInvitesReady;
    await this.prisma.$executeRawUnsafe(
      `update "FleetInvite" set "status" = 'EXPIRED', "respondedAt" = current_timestamp
       where "status" = 'PENDING' and "createdAt" < current_timestamp - interval '14 days'`,
    ).catch(() => null);
  }

  private async displayName(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: { profile: true } }).catch(() => null);
    return user?.profile?.fullName ?? user?.email ?? 'A Trako user';
  }

  /**
   * The open trip a truck is carrying, if any: an offered or accepted load on this truck, or on
   * its current driver, that is not yet delivered. While one exists the customer's load depends on
   * this truck and driver, so the owner cannot take the driver off, resize or remove the truck.
   */
  private async liveTruckTrip(vehicleId: string, driverId?: string | null) {
    return this.prisma.driverAssignment.findFirst({
      where: {
        OR: [{ vehicleId }, ...(driverId ? [{ driverId }] : [])],
        status: { in: ['OFFERED', 'ACCEPTED'] },
        shipment: { status: { notIn: ['DELIVERED', 'COMPLETED', 'CANCELLED'] } },
      },
      select: { status: true, shipment: { select: { reference: true } } },
      orderBy: { offeredAt: 'desc' },
    });
  }

  async assignDriverToVehicle(vehicleId: string, driverId: string) {
    return this.assignDriverToVehicleInternal(vehicleId, driverId, 'Trako operations');
  }

  private async assignDriverToVehicleInternal(
    vehicleId: string,
    driverId: string,
    assignedBy: string,
    ownerNotice?: { title: string; body: string },
    acceptedInviteId?: string,
  ) {
    const vehicle = await this.prisma.vehicle.findUnique({
      where: { id: vehicleId },
      include: { documents: { select: { type: true, state: true, expires: true } } },
    });
    if (!vehicle) throw new NotFoundException('Truck not found.');
    if (vehicle.isActive === false) throw new BadRequestException(`${vehicle.plateNumber} is out of service.`);
    if (!this.isVehicleDocumentsReady(vehicle.documents)) {
      throw new BadRequestException('This truck cannot be assigned until registration, insurance, and roadworthiness documents are verified and current.');
    }
    const driver = await this.prisma.user.findUnique({ where: { id: driverId } });
    if (!driver || driver.role !== 'DRIVER' || !driver.isActive || driver.verificationStatus !== 'VERIFIED') {
      throw new BadRequestException('Only KYC-verified active drivers can be assigned to a truck.');
    }

    const liveAssignment = await this.prisma.driverAssignment.findFirst({
      where: {
        driverId,
        status: { in: ['OFFERED', 'ACCEPTED'] },
        shipment: { status: { notIn: ['DELIVERED', 'COMPLETED', 'CANCELLED'] } },
      },
      select: { vehicleId: true, shipment: { select: { reference: true } } },
      orderBy: { offeredAt: 'desc' },
    });
    if (liveAssignment && liveAssignment.vehicleId !== vehicleId) {
      throw new BadRequestException(
        `This driver is committed to ${liveAssignment.shipment.reference}. Complete or withdraw that load before changing trucks.`,
      );
    }

    // 3 Dec: the truck's current driver is replaced only between loads, and is told. Before,
    // they were overwritten silently, even while carrying a customer's load on this truck.
    const replacedDriverId = vehicle.assignedDriverId && vehicle.assignedDriverId !== driverId ? vehicle.assignedDriverId : null;
    if (replacedDriverId) {
      const trip = await this.liveTruckTrip(vehicleId, replacedDriverId);
      if (trip) {
        throw new BadRequestException(`${vehicle.plateNumber} and its current driver are on ${trip.shipment.reference}. Change the driver after delivery.`);
      }
    }

    // The trucks this driver leaves, so their owners can be told (they used to find out only
    // when the truck stopped getting loads).
    const leaving = await this.prisma.vehicle.findMany({
      where: { assignedDriverId: driverId, id: { not: vehicleId } },
      select: { id: true, plateNumber: true, ownerId: true },
    });

    // A driver drives one truck at a time - clear any other vehicle they were on before
    // linking the new one, so matching logic never has to reason about a driver "having"
    // more than one active assignment source.
    const [, updated] = await this.prisma.$transaction([
      this.prisma.vehicle.updateMany({
        where: { assignedDriverId: driverId, id: { not: vehicleId } },
        data: { assignedDriverId: null },
      }),
      this.prisma.vehicle.update({ where: { id: vehicleId }, data: { assignedDriverId: driverId } }),
    ]).catch((error) => {
      throw internalError(`Could not assign this driver.`, error);
    });

    const driverName = leaving.length ? await this.displayName(driverId) : '';
    await Promise.all([
      this.notifications.create({
        userId: driverId, role: 'DRIVER', title: 'Truck assigned',
        body: `You've been assigned to drive ${updated.plateNumber}. You can now receive shipment offers.`,
        tone: 'SUCCESS', entity: 'Vehicle', entityId: updated.id, actionUrl: '/driver/jobs',
      }),
      // A driver on their own truck already got "Truck assigned"; no owner notice about themselves.
      vehicle.ownerId === driverId ? Promise.resolve(null) : this.notifications.create({
        userId: vehicle.ownerId,
        title: ownerNotice?.title ?? 'Driver assigned to your truck',
        body: ownerNotice?.body ?? `${assignedBy} assigned a driver to ${updated.plateNumber}.`,
        tone: 'INFO', entity: 'Vehicle', entityId: updated.id, actionUrl: '/owner/trucks',
      }),
      ...leaving.filter((previous) => previous.ownerId !== driverId).map((previous) => this.notifications.create({
        userId: previous.ownerId, title: 'Driver moved to another truck',
        body: `${driverName} now drives another truck, so ${previous.plateNumber} has no driver.`,
        tone: 'WARNING', entity: 'Vehicle', entityId: previous.id, actionUrl: '/owner/drivers',
      }).catch(() => null)),
      ...(replacedDriverId ? [this.notifications.create({
        userId: replacedDriverId, role: 'DRIVER', title: 'Truck unassigned',
        body: `You no longer drive ${updated.plateNumber}: ${assignedBy} gave it to another driver.`,
        tone: 'WARNING', entity: 'Vehicle', entityId: updated.id, actionUrl: '/driver/trucks',
      }).catch(() => null)] : []),
    ]);
    // The truck has its driver: other open invites for it close, however it was assigned.
    await this.closeOtherFleetInvites(vehicleId, updated.plateNumber, acceptedInviteId);

    return { id: updated.id, plateNumber: updated.plateNumber, assignedDriverId: updated.assignedDriverId };
  }

  private async closeOtherFleetInvites(vehicleId: string, plate: string, keepInviteId?: string) {
    let others: Array<{ id: string; driverId: string }>;
    try {
      others = await this.prisma.$queryRawUnsafe<Array<{ id: string; driverId: string }>>(
        `update "FleetInvite" set "status" = 'CANCELLED', "respondedAt" = current_timestamp
         where "vehicleId" = $1 and "status" = 'PENDING' and "id" <> $2 returning "id", "driverId"`,
        vehicleId, keepInviteId ?? '',
      );
    } catch {
      return; // No invites table yet: nothing to close.
    }
    await Promise.all((others ?? []).map((other) => this.notifications.create({
      userId: other.driverId, role: 'DRIVER', title: 'Truck invite closed',
      body: `${plate} now has a driver, so this invite has closed.`,
      tone: 'INFO', entity: 'FleetInvite', entityId: other.id, actionUrl: '/driver/trucks',
    }).catch(() => null)));
  }

  async unassignDriverFromVehicle(vehicleId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId } });
    if (!vehicle) throw new NotFoundException('Truck not found.');
    if (!vehicle.assignedDriverId) return { id: vehicle.id, plateNumber: vehicle.plateNumber, assignedDriverId: null };

    const previousDriverId = vehicle.assignedDriverId;
    const updated = await this.prisma.vehicle.update({ where: { id: vehicleId }, data: { assignedDriverId: null } }).catch((error) => {
      throw internalError(`Could not unassign this driver.`, error);
    });

    await this.notifications.create({
      userId: previousDriverId, role: 'DRIVER', title: 'Truck unassigned',
      body: `You are no longer assigned to ${updated.plateNumber}.`,
      tone: 'WARNING', entity: 'Vehicle', entityId: updated.id,
    });

    return { id: updated.id, plateNumber: updated.plateNumber, assignedDriverId: null };
  }

  async unassignDriverFromOwnedVehicle(vehicleId: string, ownerId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { ownerId: true, plateNumber: true, assignedDriverId: true } });
    if (!vehicle) throw new NotFoundException('Truck not found.');
    if (vehicle.ownerId !== ownerId) throw new ForbiddenException('You can only unassign drivers from trucks that belong to your fleet.');
    if (vehicle.assignedDriverId) {
      // 3 Dec: an owner could take the driver off mid-trip, leaving the customer's load without its truck.
      const trip = await this.liveTruckTrip(vehicleId, vehicle.assignedDriverId);
      if (trip) throw new BadRequestException(`${vehicle.plateNumber} and its driver are on ${trip.shipment.reference}. You can change the driver after delivery.`);
    }
    return this.unassignDriverFromVehicle(vehicleId);
  }

  /** A driver stops driving a truck they were assigned to (not during a trip). */
  async leaveTruck(vehicleId: string, driverId: string) {
    const vehicle = await this.prisma.vehicle.findUnique({ where: { id: vehicleId }, select: { id: true, ownerId: true, plateNumber: true, assignedDriverId: true } });
    if (!vehicle || vehicle.assignedDriverId !== driverId) throw new NotFoundException('You are not assigned to this truck.');
    const trip = await this.liveTruckTrip(vehicleId, driverId);
    if (trip) throw new BadRequestException(`You are on ${trip.shipment.reference} with ${vehicle.plateNumber}. You can leave the truck after delivery.`);
    await this.prisma.vehicle.update({ where: { id: vehicleId }, data: { assignedDriverId: null } }).catch((error) => {
      throw internalError(`Could not leave this truck.`, error);
    });
    await this.notifications.create({
      userId: vehicle.ownerId, title: 'Driver left your truck',
      body: `${await this.displayName(driverId)} stopped driving ${vehicle.plateNumber}. Invite another driver from Drivers.`,
      tone: 'WARNING', entity: 'Vehicle', entityId: vehicle.id, actionUrl: '/owner/drivers',
    }).catch(() => null);
    return { id: vehicle.id, plateNumber: vehicle.plateNumber, assignedDriverId: null };
  }

  /** Owner corrects a truck's details. Size cannot change while a load is matched to it. */
  async updateOwnedVehicle(
    vehicleId: string,
    ownerId: string,
    input: { reg?: unknown; plateNumber?: unknown; type?: unknown; capacity?: unknown; volumeCapacity?: unknown; capacityM3?: unknown; base?: unknown },
  ) {
    const vehicle = await this.prisma.vehicle.findFirst({ where: { id: vehicleId, ownerId } });
    if (!vehicle) throw new NotFoundException('Truck not found for this owner account.');
    const data: Prisma.VehicleUpdateInput = {};

    const plateInput = input.reg ?? input.plateNumber;
    if (plateInput !== undefined) {
      const plateNumber = requiredText(plateInput, { label: 'Plate number', max: 20 }).toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9 -]*$/.test(plateNumber)) throw new BadRequestException('A plate number uses letters, numbers, spaces and dashes only.');
      if (plateNumber !== vehicle.plateNumber) {
        // Customers' receipts and the registration papers name the plate; it can only be
        // corrected on a truck that has never been offered a load and whose papers are not in review.
        const [used, papers] = await Promise.all([
          this.prisma.driverAssignment.count({ where: { vehicleId } }),
          this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
            `select "id" from "VehicleDocument" where "vehicleId" = $1 and "type" = 'REGISTRATION'
               and "state" in ('VERIFIED'::"DriverDocumentState", 'PENDING_REVIEW'::"DriverDocumentState") limit 1`,
            vehicleId,
          ),
        ]);
        if (used || papers.length) throw new BadRequestException('The plate is on this truck\'s loads or registration papers, so it cannot be changed. Contact support if it is wrong.');
        data.plateNumber = plateNumber;
      }
    }
    if (input.type !== undefined) {
      const type = requiredText(input.type, { label: 'Truck type', max: 60 });
      if (type !== vehicle.type) data.type = type;
    }
    if (input.capacity !== undefined) {
      const capacityKg = parseCapacityKg(input.capacity);
      if (!capacityKg) throw new BadRequestException('Enter a valid weight capacity, e.g. "30 tons" or "30000 kg".');
      if (capacityKg !== vehicle.capacityKg) data.capacityKg = capacityKg;
    }
    const volumeInput = input.volumeCapacity ?? input.capacityM3;
    if (volumeInput !== undefined) {
      const capacityM3 = parseCapacityM3(volumeInput);
      if (!capacityM3) throw new BadRequestException('Enter a valid body volume in cubic meters, e.g. "55" (up to 200).');
      if (capacityM3 !== vehicle.capacityM3) data.capacityM3 = capacityM3;
    }
    if (input.base !== undefined) data.registrationState = optionalText(input.base, { label: 'Base', max: 100 });

    if (data.type !== undefined || data.capacityKg !== undefined || data.capacityM3 !== undefined) {
      const trip = await this.liveTruckTrip(vehicleId);
      if (trip) throw new BadRequestException(`${vehicle.plateNumber} is matched to ${trip.shipment.reference}. Change its type or size after delivery.`);
    }

    const updated = Object.keys(data).length
      ? await this.prisma.vehicle.update({ where: { id: vehicleId }, data }).catch((error) => {
          if (isUniqueClash(error, 'plateNumber')) throw new BadRequestException('A truck with this plate number is already registered.');
          throw internalError(`Could not save this truck.`, error);
        })
      : vehicle;
    return {
      id: updated.id,
      reg: updated.plateNumber,
      type: updated.type,
      capacityKg: updated.capacityKg,
      capacityM3: updated.capacityM3,
      base: updated.registrationState,
      isActive: updated.isActive,
      message: 'Truck details saved.',
    };
  }

  /**
   * Owner removes a truck. One that never carried or was offered a load is deleted with its
   * papers and expenses; one with loads is taken out of service instead, so customers' shipment
   * records and the owner's settlements keep their truck. Refused while a load depends on it.
   */
  async removeOwnedVehicle(vehicleId: string, ownerId: string) {
    const vehicle = await this.prisma.vehicle.findFirst({ where: { id: vehicleId, ownerId } });
    if (!vehicle) throw new NotFoundException('Truck not found for this owner account.');
    const trip = await this.liveTruckTrip(vehicleId, vehicle.assignedDriverId);
    if (trip) throw new BadRequestException(`${vehicle.plateNumber} is on ${trip.shipment.reference}. You can remove it after delivery.`);

    await this.ensureFleetInvites();
    const invites = await this.prisma.$queryRawUnsafe<Array<{ id: string; driverId: string }>>(
      `update "FleetInvite" set "status" = 'CANCELLED', "respondedAt" = current_timestamp
       where "vehicleId" = $1 and "status" = 'PENDING' returning "id", "driverId"`,
      vehicleId,
    );
    const everUsed = await this.prisma.driverAssignment.count({ where: { vehicleId } });
    if (everUsed) {
      await this.prisma.vehicle.update({ where: { id: vehicleId }, data: { isActive: false, assignedDriverId: null } }).catch((error) => {
        throw internalError(`Could not take this truck out of service.`, error);
      });
    } else {
      // Its papers, expenses and invites go with it. Deleted explicitly rather than trusting
      // every live foreign key to cascade (some of these tables were created at runtime).
      await this.ensureVehicleExpenseLedger();
      await this.prisma.$transaction([
        this.prisma.$executeRawUnsafe('delete from "VehicleDocument" where "vehicleId" = $1', vehicleId),
        this.prisma.$executeRawUnsafe('delete from "VehicleExpense" where "vehicleId" = $1', vehicleId),
        this.prisma.$executeRawUnsafe('delete from "FleetInvite" where "vehicleId" = $1', vehicleId),
        this.prisma.vehicle.delete({ where: { id: vehicleId } }),
      ]).catch((error) => {
        throw internalError(`Could not remove this truck.`, error);
      });
    }

    const removed = everUsed ? 'was taken out of service by its owner' : 'was removed by its owner';
    await Promise.all([
      vehicle.assignedDriverId
        ? this.notifications.create({
            userId: vehicle.assignedDriverId, role: 'DRIVER', title: 'Truck unassigned',
            body: `${vehicle.plateNumber} ${removed}, so you no longer drive it.`,
            tone: 'WARNING', entity: 'Vehicle', entityId: vehicle.id, actionUrl: '/driver/trucks',
          }).catch(() => null)
        : null,
      ...invites.map((invite) => this.notifications.create({
        userId: invite.driverId, role: 'DRIVER', title: 'Truck invite closed',
        body: `${vehicle.plateNumber} ${removed}, so this invite has closed.`,
        tone: 'INFO', entity: 'FleetInvite', entityId: invite.id, actionUrl: '/driver/trucks',
      }).catch(() => null)),
      this.prisma.auditLog.create({
        data: { actorId: ownerId, action: everUsed ? 'VEHICLE_DEACTIVATED' : 'VEHICLE_DELETED', entity: 'Vehicle', entityId: vehicleId, metadata: this.toJson({ plateNumber: vehicle.plateNumber }) },
      }).catch(() => null),
    ]);
    return {
      id: vehicleId,
      plateNumber: vehicle.plateNumber,
      result: everUsed ? 'OUT_OF_SERVICE' : 'DELETED',
      message: everUsed
        ? `${vehicle.plateNumber} is out of service. Its past loads stay on record; you can put it back in service later.`
        : `${vehicle.plateNumber} was removed from your fleet.`,
    };
  }

  async reactivateOwnedVehicle(vehicleId: string, ownerId: string) {
    const vehicle = await this.prisma.vehicle.findFirst({ where: { id: vehicleId, ownerId }, select: { id: true, plateNumber: true } });
    if (!vehicle) throw new NotFoundException('Truck not found for this owner account.');
    await this.prisma.vehicle.update({ where: { id: vehicleId }, data: { isActive: true } }).catch((error) => {
      throw internalError(`Could not put this truck back in service.`, error);
    });
    return { id: vehicle.id, plateNumber: vehicle.plateNumber, isActive: true, message: `${vehicle.plateNumber} is back in service. Invite a driver to start taking loads.` };
  }

  // A real read failure used to be indistinguishable from "no row yet" (the normal state
  // before a driver has ever touched a safety toggle) - both fell back to the same fake
  // defaults, including a fabricated emergencyContact phone number that was never
  // actually theirs. A read failure now throws; "no row yet" still returns real column
  // defaults for the booleans (matches SafetySettings' actual schema defaults - this
  // isn't faking data, it's what a fresh row would genuinely contain), but an honest
  // `null` for emergencyContact instead of inventing one.
  async safetySettings(userId: string) {
    try {
      const rows = await this.prisma.$queryRawUnsafe<
        { availableForAssignments: boolean; shareLiveTripLocation: boolean; nightDrivingCheckIns: boolean; emergencyContact: string | null }[]
      >(
        'select "availableForAssignments", "shareLiveTripLocation", "nightDrivingCheckIns", "emergencyContact" from "SafetySettings" where "userId" = $1 limit 1',
        userId,
      );
      if (rows[0]) return rows[0];
    } catch (error) {
      throw internalError(`Could not load safety settings.`, error);
    }

    return {
      availableForAssignments: true,
      shareLiveTripLocation: true,
      nightDrivingCheckIns: true,
      emergencyContact: null,
    };
  }

  async updateSafetySetting(input: { key?: string; value?: boolean | string }, userId: string) {
    // This never actually wrote to the database - it just echoed back
    // { ...currentSettings, [key]: value } as if it had saved, so a driver's safety
    // toggles (live location sharing, night-driving check-ins, emergency contact) reset
    // the moment they reloaded the app, no matter how many times they changed them.
    const key = String(input.key ?? 'shareLiveTripLocation');
    const validKeys = ['availableForAssignments', 'shareLiveTripLocation', 'nightDrivingCheckIns', 'emergencyContact'];
    if (!validKeys.includes(key)) {
      throw new BadRequestException(`Unknown safety setting: ${key}`);
    }

    const current = (await this.safetySettings(userId)) as {
      availableForAssignments: boolean;
      shareLiveTripLocation: boolean;
      nightDrivingCheckIns: boolean;
      emergencyContact: string | null;
    };
    // Boolean("false") is true, so a toggle sent as text used to turn the setting on.
    let value: boolean | string | null;
    if (key === 'emergencyContact') {
      value = optionalText(input.value, { label: 'Emergency contact', max: 120 });
    } else if (input.value === true || input.value === 'true') {
      value = true;
    } else if (input.value === false || input.value === 'false') {
      value = false;
    } else {
      throw new BadRequestException('A safety setting is on (true) or off (false).');
    }
    const next = { ...current, [key]: value };

    try {
      await this.prisma.$executeRawUnsafe(
        `insert into "SafetySettings" ("id", "userId", "availableForAssignments", "shareLiveTripLocation", "nightDrivingCheckIns", "emergencyContact", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, current_timestamp)
         on conflict ("userId") do update set
           "availableForAssignments" = excluded."availableForAssignments",
           "shareLiveTripLocation" = excluded."shareLiveTripLocation",
           "nightDrivingCheckIns" = excluded."nightDrivingCheckIns",
           "emergencyContact" = excluded."emergencyContact",
           "updatedAt" = current_timestamp`,
        `safety_${randomUUID().replace(/-/g, '')}`,
        userId,
        Boolean(next.availableForAssignments),
        Boolean(next.shareLiveTripLocation),
        Boolean(next.nightDrivingCheckIns),
        next.emergencyContact ? String(next.emergencyContact) : null,
      );
    } catch (error) {
      throw internalError(`Could not save this safety setting.`, error);
    }

    return next;
  }

  async updateDriverAvailabilityLocation(
    userId: string,
    input: { latitude?: number; longitude?: number },
  ) {
    const latitude = Number(input.latitude);
    const longitude = Number(input.longitude);
    if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
      throw new BadRequestException('A valid latitude is required.');
    }
    if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      throw new BadRequestException('A valid longitude is required.');
    }

    try {
      const rows = await this.prisma.$queryRawUnsafe<Array<{
        availableForAssignments: boolean;
        lastKnownLatitude: number;
        lastKnownLongitude: number;
        locationUpdatedAt: Date;
      }>>(
        `insert into "SafetySettings" ("id", "userId", "lastKnownLatitude", "lastKnownLongitude", "locationUpdatedAt", "updatedAt")
         values ($1, $2, $3, $4, current_timestamp, current_timestamp)
         on conflict ("userId") do update set
           "lastKnownLatitude" = excluded."lastKnownLatitude",
           "lastKnownLongitude" = excluded."lastKnownLongitude",
           "locationUpdatedAt" = current_timestamp,
           "updatedAt" = current_timestamp
         returning "availableForAssignments", "lastKnownLatitude", "lastKnownLongitude", "locationUpdatedAt"`,
        `safety_${randomUUID().replace(/-/g, '')}`,
        userId,
        latitude,
        longitude,
      );
      return rows[0];
    } catch (error) {
      throw internalError(`Could not update driver location.`, error);
    }
  }

  // updatePlatformSetting() used to just echo `{ ...defaults, value: body.value }` straight
  // back to the caller with no database write at all - an admin toggling e.g. maintenance
  // mode saw it "save", but the very next load reverted to this hardcoded default. These
  // are now real, persisted, audit-logged rows. Note: persisting the value is the whole of
  // this fix - actually enforcing what each flag means (blocking signups, showing a
  // maintenance banner, requiring staff 2FA, skipping manual KYC review) is separate,
  // larger work nothing in the codebase currently reads these flags to act on.
  private readonly platformSettingCatalog: {
    key: string;
    title: string;
    description: string;
    label: string;
    defaultValue: string;
    helper: string;
    type: 'number' | 'text' | 'boolean';
    min?: number;
    max?: number;
    multiline?: boolean;
  }[] = [
    // Pricing entries come from the quote formula's own defaults (pricing-settings.ts).
    ...PRICING_SETTING_DEFINITIONS.map((definition) => ({ ...definition, defaultValue: String(PRICING_SETTING_DEFAULTS[definition.key]), type: 'number' as const })),
    { key: 'payout', title: 'Payout schedule', description: 'How often driver payout requests are reviewed for release.', label: 'Schedule', defaultValue: 'weekly', helper: 'Accepted values: daily, weekly, biweekly, monthly.', type: 'text' },
    { key: 'driverOwnerSharePercent', title: 'Driver settlement share', description: 'Percentage of released transport income paid to the driver when a separate truck owner supplies the vehicle.', label: 'Driver share (%)', defaultValue: '70', helper: 'Allowed range: 0-100%. The truck owner receives the remainder. Drivers using their own truck receive 100%.', type: 'number', min: 0, max: 100 },
    { key: 'trackingRetentionDays', title: 'Location history retention', description: 'How long the GPS trail of a completed or cancelled shipment is kept before it is deleted automatically.', label: 'Days', defaultValue: '30', helper: 'Allowed range: 7-365 days. Trails of shipments with an open or in-review dispute are kept until it is resolved. Runs with the daily scheduled job.', type: 'number', min: 7, max: 365 },
    { key: JOB_BOARD_MINUTES_KEY, title: 'Job board time', description: 'How long an approved load stays on the job board, for drivers to ask for it and the customer to choose, before Trako offers it to the nearest driver automatically.', label: 'Minutes', defaultValue: String(DEFAULT_JOB_BOARD_MINUTES), helper: 'Allowed range: 0-120 minutes. 0 turns the board off and offers every approved load to the nearest driver at once. Automatic offers also wait up to 60 minutes while a driver\'s request awaits the customer.', type: 'number', min: 0, max: 120 },
    { key: JOB_BOARD_PRICE_RANGE_KEY, title: 'Driver price offers', description: "How far a driver's own price on the job board may move from the quoted trip pay. Only for loads not paid yet; the customer pays the driver's price plus Trako's commission.", label: 'Range (%)', defaultValue: String(DEFAULT_JOB_BOARD_PRICE_RANGE_PERCENT), helper: `Allowed range: 0-${MAX_JOB_BOARD_PRICE_RANGE_PERCENT}%. 0 turns price offers off. An offer is never below the trip's running cost (base fare, fuel, operating cost and tolls).`, type: 'number', min: 0, max: MAX_JOB_BOARD_PRICE_RANGE_PERCENT },
    { key: 'escrow', title: 'Escrow release window', description: 'Days after delivery before an undisputed payment is released automatically.', label: 'Days', defaultValue: '3', helper: 'A daily job releases the payment this many days after delivery when proof of delivery is uploaded and no dispute is open. A customer confirming delivery releases it sooner; before that, only an admin can release, with a reason.', type: 'number' },
    { key: 'manualDriverVerification', title: 'Manual driver verification', description: 'Require an admin to manually review every driver KYC submission.', label: 'Manual driver verification', defaultValue: 'true', helper: 'Recorded for reference - KYC review is currently always manual regardless of this flag.', type: 'boolean' },
    { key: 'staff2fa', title: 'Require staff 2FA', description: 'Require two-factor authentication for admin and dispatcher accounts.', label: 'Require staff 2FA', defaultValue: 'false', helper: 'Recorded for reference - login does not yet enforce 2FA regardless of this flag.', type: 'boolean' },
    { key: 'pauseRegistrations', title: 'Pause new registrations', description: 'Temporarily stop new customer, driver, and truck owner sign-ups.', label: 'Pause new registrations', defaultValue: 'false', helper: 'Blocks both the OTP request and account creation steps for new sign-ups while on. Existing accounts can still log in.', type: 'boolean' },
    { key: 'maintenanceMode', title: 'Maintenance mode', description: 'Block new shipment creation network-wide while on.', label: 'Maintenance mode', defaultValue: 'false', helper: 'Blocks new shipment creation with a clear message while on. Existing shipments, tracking, messaging, and login are unaffected - this does not take the whole app down.', type: 'boolean' },
    { key: 'supportHours', title: 'Support hours', description: 'Displayed to customers on the Help & support screen.', label: 'Hours', defaultValue: '24/7', helper: 'Free text, e.g. "Mon-Sat, 8am-8pm WAT".', type: 'text' },
    ...NOTIFICATION_TEMPLATES.map((template) => ({
      key: template.key,
      title: template.title,
      description: template.description,
      label: 'Message',
      defaultValue: template.defaultBody,
      helper: template.placeholders.length
        ? `Placeholders you can use: ${template.placeholders.map((name) => `{${name}}`).join(', ')}. Leave blank to use the default message.`
        : 'Plain text. Leave blank to use the default message.',
      type: 'text' as const,
      multiline: true,
    })),
  ];

  // Admin-created accounts (staff or otherwise). Delegates to AuthService, which
  // owns password hashing and the set-your-password email.
  createUserByAdmin(actorId: string, input: { fullName?: string; email?: string; phone?: string; role?: string }) {
    return this.auth.createUserByAdmin(actorId, input);
  }

  deleteUserByAdmin(actorId: string, userId: string) {
    return this.auth.deleteUserByAdmin(actorId, userId);
  }

  async platformSettings() {
    const rows = await this.prisma.platformSetting.findMany().catch(() => []);
    const overridesByKey = new Map(rows.map((row) => [row.key, row.value]));
    return this.platformSettingCatalog.map((definition) => this.toPlatformSetting(definition, overridesByKey.get(definition.key)));
  }

  async platformSetting(key: string) {
    const definition = this.platformSettingCatalog.find((entry) => entry.key === key) ?? this.platformSettingCatalog[0];
    const row = await this.prisma.platformSetting.findUnique({ where: { key: definition.key } }).catch(() => null);
    return this.toPlatformSetting(definition, row?.value);
  }

  async updatePlatformSetting(key: string, rawValue: unknown, actorId: string) {
    const definition = this.platformSettingCatalog.find((entry) => entry.key === key);
    if (!definition) throw new BadRequestException(`Unknown platform setting: ${key}`);
    // A number or true/false sent as JSON used to fail on value.trim() with a 500.
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') {
      throw new BadRequestException(`Enter a value for ${definition.title.toLowerCase()}.`);
    }
    let value = String(rawValue);
    if (definition.type === 'text') {
      const max = 'multiline' in definition && definition.multiline ? 2000 : 200;
      if (value.length > max) throw new BadRequestException(`${definition.title} must be ${max.toLocaleString('en-US')} characters or fewer.`);
    }
    if (definition.key === 'payout') {
      value = value.trim().toLowerCase();
      if (!PAYOUT_SCHEDULES.includes(value)) throw new BadRequestException(`Payout schedule must be one of: ${PAYOUT_SCHEDULES.join(', ')}.`);
    }
    if (definition.type === 'boolean' && value !== 'true' && value !== 'false') {
      throw new BadRequestException(`${definition.title} must be true or false.`);
    }
    if (definition.type === 'number' && (!value.trim() || Number.isNaN(Number(value)))) {
      throw new BadRequestException(`${definition.title} must be a number.`);
    }
    if (definition.type === 'number' && definition.min !== undefined && Number(value) < definition.min) {
      throw new BadRequestException(`${definition.title} must be at least ${definition.min}.`);
    }
    if (definition.type === 'number' && definition.max !== undefined && Number(value) > definition.max) {
      throw new BadRequestException(`${definition.title} must not exceed ${definition.max}.`);
    }

    try {
      await this.prisma.platformSetting.upsert({
        where: { key: definition.key },
        update: { value, updatedById: actorId },
        create: { key: definition.key, value, updatedById: actorId },
      });
    } catch (error) {
      throw internalError(`Could not save ${definition.title.toLowerCase()}.`, error);
    }

    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: 'PLATFORM_SETTING_UPDATED',
        entity: 'PlatformSetting',
        entityId: definition.key,
        metadata: { key: definition.key, value },
      },
    }).catch(() => null);

    return this.toPlatformSetting(definition, value);
  }

  private toPlatformSetting(definition: (typeof this.platformSettingCatalog)[number], storedValue?: string) {
    const value = storedValue ?? definition.defaultValue;
    const displayValue = definition.type === 'boolean' ? (value === 'true' ? 'On' : 'Off')
      : (definition.key === JOB_BOARD_MINUTES_KEY || definition.key === JOB_BOARD_PRICE_RANGE_KEY) && Number(value) === 0 ? 'Off'
      : definition.type === 'number' && (definition.key === 'fee' || definition.key.endsWith('Percent')) ? `${value}%`
      : definition.type === 'number' && definition.key.endsWith('Ngn') ? `NGN ${Number(value).toLocaleString('en-US')}`
      : definition.key === 'pricingQuoteValidityMinutes' || definition.key === JOB_BOARD_MINUTES_KEY ? `${value} minutes`
      : definition.key === 'payout' ? value.charAt(0).toUpperCase() + value.slice(1)
      : definition.multiline ? (value.length > 42 ? `${value.slice(0, 42).trimEnd()}…` : value)
      : value;
    return {
      key: definition.key,
      title: definition.title,
      description: definition.description,
      label: definition.label,
      value,
      displayValue,
      helper: definition.helper,
      type: definition.type,
      multiline: definition.multiline ?? false,
    };
  }

  async auditLogs(category?: string) {
    try {
      const logs = await this.prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      const actorIds = [...new Set(logs.map((log) => log.actorId).filter(Boolean) as string[])];
      const actors = await this.prisma.user.findMany({
        where: { id: { in: actorIds } },
        include: { profile: true },
      });
      const actorsById = new Map(actors.map((actor) => [actor.id, actor]));
      const records = logs.map((log) => {
        const actor = log.actorId ? actorsById.get(log.actorId) : null;
        const recordCategory = this.auditCategory(log.action, log.entity);
        return {
          id: log.id,
          actor: actor?.profile?.fullName ?? actor?.email ?? 'System',
          action: this.auditActionLabel(log.action),
          time: this.auditTime(log.createdAt),
          icon: this.auditIcon(log.action, log.entity),
          tone: this.auditTone(log.action),
          category: recordCategory,
        };
      });

      if (category && category !== 'All') return records.filter((record) => record.category === category);
      return records;
    } catch (error) {
      // Used to fall back to 3 hardcoded fake audit entries ("Preview backend started",
      // "Reviewed demo workflow"...) on any read failure - an admin investigating an
      // incident during a DB hiccup would see fabricated audit history with nothing
      // distinguishing it from the real trail, which defeats the entire point of an
      // audit log.
      throw internalError(`Could not load audit logs.`, error);
    }
  }

  async pricingReport() {
    const periodEnd = new Date();
    const periodStart = new Date(periodEnd.getTime() - 30 * 24 * 60 * 60 * 1000);
    let logs;
    try {
      logs = await this.prisma.auditLog.findMany({
        where: {
          action: 'SHIPMENT_QUOTE_ACCEPTED',
          createdAt: { gte: periodStart },
        },
        include: { actor: { include: { profile: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
    } catch {
      throw new InternalServerErrorException('Could not load the pricing report. Please try again.');
    }

    const quotes = logs.map((log) => {
      const metadata = (log.metadata ?? {}) as Record<string, unknown>;
      const breakdown = metadata.pricingBreakdown && typeof metadata.pricingBreakdown === 'object'
        ? metadata.pricingBreakdown as Record<string, unknown>
        : {};
      const amountKobo = this.reportNumber(metadata.quotedPriceKobo);
      const distanceKm = this.reportNumber(metadata.distanceKm);
      return {
        id: log.id,
        shipmentId: log.entityId ?? undefined,
        customer: log.actor?.profile?.fullName ?? log.actor?.email ?? 'Customer',
        acceptedAt: log.createdAt.toISOString(),
        amountKobo,
        distanceKm,
        ratePerKmKobo: distanceKm > 0 ? Math.round(amountKobo / distanceKm) : 0,
        truckType: String(breakdown.truckType ?? 'Truck'),
        provider: String(metadata.provider ?? 'coordinate'),
        pricingMode: String(metadata.pricingMode ?? 'coordinate_estimate'),
        pricingVersion: String(metadata.pricingVersion ?? 'unknown'),
      };
    });
    const totalQuoteValueKobo = quotes.reduce((total, quote) => total + quote.amountKobo, 0);
    const totalDistanceKm = quotes.reduce((total, quote) => total + quote.distanceKm, 0);
    const liveRouteCount = quotes.filter((quote) => quote.provider === 'google' || quote.pricingMode === 'live_road_route').length;

    return {
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      acceptedQuoteCount: quotes.length,
      totalQuoteValueKobo,
      averageQuoteKobo: quotes.length ? Math.round(totalQuoteValueKobo / quotes.length) : 0,
      averageRatePerKmKobo: totalDistanceKm > 0 ? Math.round(totalQuoteValueKobo / totalDistanceKm) : 0,
      liveRoutePercent: quotes.length ? Math.round((liveRouteCount / quotes.length) * 100) : 0,
      latestQuotes: quotes.slice(0, 20),
    };
  }

  async auditLog(id: string) {
    try {
      const log = await this.prisma.auditLog.findUnique({ where: { id } });
      if (!log) throw new NotFoundException('Audit entry not found.');
      const actor = log.actorId
        ? await this.prisma.user.findUnique({ where: { id: log.actorId }, include: { profile: true } })
        : null;
      const metadata = (log.metadata ?? {}) as Record<string, unknown>;
      return {
        id: log.id,
        actor: actor?.profile?.fullName ?? actor?.email ?? 'System',
        action: this.auditActionLabel(log.action),
        time: log.createdAt.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
        icon: this.auditIcon(log.action, log.entity),
        tone: this.auditTone(log.action),
        category: this.auditCategory(log.action, log.entity),
        role: actor?.role ?? 'SYSTEM',
        target: [log.entity, log.entityId].filter(Boolean).join(' - ') || log.entity,
        ip: String(metadata.ip ?? metadata.source ?? 'Vercel/Supabase'),
        result: String(metadata.status ?? metadata.result ?? 'Recorded'),
      };
    } catch (error) {
      // Used to fall back to a fake preview audit entry on ANY failure - including a
      // genuinely-missing id, since the NotFoundException thrown above was swallowed by
      // this same catch instead of propagating. The fallback didn't even look up the
      // requested id among its 3 hardcoded fakes correctly: any real id (which never
      // matches 'audit-1'/'audit-2'/'audit-3') silently returned the FIRST fake entry
      // ("System - Preview backend started") as if it were the record the admin asked
      // for - a serious integrity problem for a feature that exists for accountability.
      if (error instanceof NotFoundException) throw error;
      throw internalError(`Could not load this audit entry.`, error);
    }
  }

  private auditActionLabel(action: string) {
    return action
      .toLowerCase()
      .split('_')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
  }

  private auditCategory(action: string, entity: string) {
    if (/PAYOUT|ESCROW|PAYMENT/i.test(`${action} ${entity}`)) return 'Finance';
    if (/AUTH|LOGIN|OTP|KYC|USER|ACCOUNT/i.test(`${action} ${entity}`)) return 'Accounts';
    return 'System';
  }

  private auditIcon(action: string, entity: string) {
    if (/PAYOUT|ESCROW|PAYMENT/i.test(`${action} ${entity}`)) return 'payments';
    if (/KYC|VERIFICATION/i.test(`${action} ${entity}`)) return 'verified-user';
    if (/AUTH|LOGIN|OTP|USER/i.test(`${action} ${entity}`)) return 'manage-accounts';
    return 'history';
  }

  private auditTone(action: string): 'success' | 'error' | 'warning' | 'info' {
    if (/REJECT|FAIL|ERROR|DISPUTE/i.test(action)) return 'error';
    if (/REQUEST|PENDING|REVIEW/i.test(action)) return 'warning';
    if (/APPROVE|PAID|RELEASE|SUCCESS|COMPLETE/i.test(action)) return 'success';
    return 'info';
  }

  private auditTime(date: Date) {
    const minutes = Math.max(1, Math.round((Date.now() - date.getTime()) / 60000));
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.round(hours / 24)}d ago`;
  }

  private reportNumber(value: unknown) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
  }
}
