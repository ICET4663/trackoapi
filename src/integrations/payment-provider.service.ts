import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { internalError } from '../common/input-rules';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { isStoreReviewerAccount } from '../common/store-reviewer';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { ensurePaymentModeColumns, paystackMode } from './paystack-mode';

type InitializeEscrowInput = {
  shipmentId?: string;
  customerId?: string;
  amount?: number;
  currency?: string;
  customerEmail?: string;
  method?: 'card' | 'bank_transfer';
  // The web app's own origin, so Paystack redirects the customer back to the
  // exact site they started from (trako.com.ng vs the vercel.app alias have
  // separate localStorage, so a cross-origin return lands them logged out and
  // the client-side verify never runs). Validated against KNOWN_APP_ORIGINS.
  callbackUrl?: string;
};

// Origins the Paystack callback is allowed to return to. Anything else falls
// back to PAYMENT_CALLBACK_URL - a caller-supplied redirect target is an open
// redirect risk and Paystack rejects non-whitelisted callback URLs anyway.
const KNOWN_APP_ORIGINS = new Set([
  'https://trako.com.ng',
  'https://www.trako.com.ng',
  'https://cargo-link-logistics-mm1c.vercel.app',
  'http://localhost:8081',
  'http://localhost:8082',
  'http://localhost:3000',
]);

type PaymentActor = {
  sub: string;
  role: string;
};

// Store reviewer bookings carry this reference prefix. Once a live key is configured, their
// checkout, verification, webhook and refund use PAYSTACK_TEST_SECRET_KEY instead, so Apple
// and Google reviewers book and pay with a test card. Their escrow is never stamped 'live',
// so it can never reach a live payout (see paystack-mode.ts).
const REVIEW_REFERENCE_PREFIX = 'tracko_review_';

@Injectable()
export class PaymentProviderService {
  private readonly logger = new Logger(PaymentProviderService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  status() {
    const provider = this.config.get<string>('PAYMENT_PROVIDER') ?? 'mock';
    const hasPaystackKey = Boolean(this.config.get<string>('PAYSTACK_SECRET_KEY'));
    const hasStripeKey = Boolean(this.config.get<string>('STRIPE_SECRET_KEY'));

    return {
      provider,
      mode: hasPaystackKey || hasStripeKey ? 'configured' : 'mock',
      environment: hasPaystackKey
        ? paystackMode(this.config.get<string>('PAYSTACK_SECRET_KEY'))
        : 'mock',
      escrowEnabled: true,
      realChargeEnabled: hasPaystackKey || hasStripeKey,
      webhookSignatureVerification: provider === 'paystack' ? 'raw-body-hmac-sha512' : 'provider-dependent',
      webhookPath: provider === 'paystack' ? '/v1/payments/webhooks/paystack/charge.success' : '/v1/payments/webhooks/:provider/:event',
      // A driver/owner "PAID" payout now sends a real Paystack transfer (see
      // SettingsService.reviewPayoutRequest()) - this reuses the same PAYSTACK_SECRET_KEY,
      // no separate config. otpRisk flags that Paystack's "Approve transfers with OTP"
      // dashboard setting, if left on, blocks every automated payout until an admin
      // manually enters an OTP in the Paystack dashboard - disable it there for
      // uninterrupted automated payouts.
      payoutAutomation: provider === 'paystack' && hasPaystackKey
        ? { enabled: true, transferWebhookEvents: ['transfer.success', 'transfer.failed', 'transfer.reversed'], otpRisk: 'Disable "Approve transfers with OTP" in Paystack Dashboard > Settings > Preferences, or transfers will stall waiting on manual OTP entry.' }
        : { enabled: false },
      // Live mode needs PAYSTACK_TEST_SECRET_KEY so store reviewers still pay with a test card.
      reviewerTestCheckout: hasPaystackKey
        && (paystackMode(this.config.get<string>('PAYSTACK_SECRET_KEY')) === 'test' || this.liveReviewerTestKey() !== undefined),
      requiredEnv: provider === 'stripe' ? ['STRIPE_SECRET_KEY'] : ['PAYSTACK_SECRET_KEY'],
    };
  }

  // The test key reviewer payments use while the main key is live; undefined in test mode,
  // where the main key already is a test key.
  private liveReviewerTestKey() {
    if (paystackMode(this.config.get<string>('PAYSTACK_SECRET_KEY')) !== 'live') return undefined;
    const testKey = this.config.get<string>('PAYSTACK_TEST_SECRET_KEY')?.trim();
    return testKey && paystackMode(testKey) === 'test' ? testKey : undefined;
  }

  // The key that created a payment, read from its reference.
  private secretKeyFor(reference?: string | null) {
    if (reference?.startsWith(REVIEW_REFERENCE_PREFIX)) {
      const testKey = this.liveReviewerTestKey();
      if (testKey) return testKey;
    }
    return this.config.get<string>('PAYSTACK_SECRET_KEY');
  }

  // True when a payment went through the reviewer test key while the main key is live.
  private isReviewerTestPayment(reference?: string | null) {
    return Boolean(reference?.startsWith(REVIEW_REFERENCE_PREFIX) && this.liveReviewerTestKey());
  }

  // A reviewer test payment may only fund a store reviewer's own shipment: with a live key
  // configured, test money must never mark a real customer's escrow funded.
  private async testPaymentAllowedFor(shipmentId: string, reference?: string | null) {
    if (!this.isReviewerTestPayment(reference)) return true;
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { customer: { select: { email: true } } },
    }).catch(() => null);
    const allowed = isStoreReviewerAccount(shipment?.customer?.email);
    if (!allowed) this.logger.warn(`Refused reviewer test payment ${reference} for shipment ${shipmentId}: not a store reviewer's shipment`);
    return allowed;
  }

  async initializeEscrow(input: InitializeEscrowInput) {
    const shipmentId = input.shipmentId ?? `preview-shipment-${Date.now()}`;
    const currency = input.currency ?? 'NGN';
    const shipment = input.shipmentId
      ? await this.prisma.shipment.findUnique({
          where: { id: input.shipmentId },
          select: { id: true, customerId: true, quotedPriceKobo: true, cargoValueKobo: true, customer: { select: { email: true } } },
        })
      : null;

    if (input.shipmentId && !shipment) {
      throw new BadRequestException('Shipment was not found for escrow payment.');
    }
    if (shipment && input.customerId && shipment.customerId !== input.customerId) {
      throw new ForbiddenException('This customer cannot fund escrow for this shipment.');
    }
    if (input.customerId) {
      const [customer] = await this.prisma.$queryRawUnsafe<Array<{ verificationStatus: string }>>(
        'select "verificationStatus"::text as "verificationStatus" from "User" where "id" = $1 limit 1',
        input.customerId,
      );
      // Fails closed: `customer` coming back empty (no matching User row for a customerId
      // the caller supplied) must be treated the same as "not verified", not silently
      // skipped - the original `customer && ...` check let an unresolvable customerId
      // bypass the KYC gate entirely instead of rejecting it.
      if (!customer || customer.verificationStatus !== 'VERIFIED') {
        throw new BadRequestException('Complete KYC approval before funding escrow.');
      }
    }

    if (input.shipmentId) {
      const [existingEscrow] = await this.prisma.$queryRawUnsafe<Array<{ status: string }>>(
        `select "status"::text as "status" from "Escrow" where "shipmentId" = $1 limit 1`,
        input.shipmentId,
      );
      if (existingEscrow && ['FUNDED', 'HELD', 'RELEASE_READY', 'RELEASED'].includes(existingEscrow.status)) {
        throw new BadRequestException('Escrow is already funded for this shipment. Continue to admin review and driver assignment.');
      }
    }

    const amount = shipment?.quotedPriceKobo ?? shipment?.cargoValueKobo ?? input.amount ?? 0;
    if (!amount || amount <= 0) {
      throw new BadRequestException('A valid escrow amount is required.');
    }
    const reviewer = isStoreReviewerAccount(shipment?.customer?.email);
    if (reviewer && paystackMode(this.config.get<string>('PAYSTACK_SECRET_KEY')) === 'live' && !this.liveReviewerTestKey()) {
      throw new BadRequestException('Review checkout is not set up yet (no Paystack test key), so no payment was started. Please contact support.');
    }
    // A random part so a reference can't be guessed from the time and looked up through
    // /v1/payments/paystack/verify (it used to be the prefix and Date.now() only).
    const providerReference = `${reviewer ? REVIEW_REFERENCE_PREFIX : 'tracko_escrow_'}${Date.now()}_${randomBytes(6).toString('hex')}`;
    const status = this.status();

    try {
      await this.prisma.$queryRawUnsafe(
        `insert into "Escrow" ("id", "shipmentId", "amount", "currency", "status", "updatedAt")
         values ($1, $2, $3, $4, 'PENDING'::"EscrowStatus", current_timestamp)
         on conflict ("shipmentId")
         do update set "amount" = excluded."amount", "currency" = excluded."currency", "updatedAt" = current_timestamp`,
        `escrow-${shipmentId}`,
        shipmentId,
        amount,
        currency,
      );
      await this.prisma.shipment.update({
        where: { id: shipmentId },
        data: {
          status: 'PENDING_PAYMENT',
          timeline: {
            create: {
              status: 'PENDING_PAYMENT',
              note: 'Escrow payment initialized.',
            },
          },
        },
      });
    } catch (error) {
      throw internalError(`Could not create the escrow record, so no payment was started.`, error);
    }

    if (status.provider === 'paystack' && status.realChargeEnabled) {
      return this.initializePaystackEscrow({
        shipmentId,
        amount,
        currency,
        customerEmail: input.customerEmail,
        providerReference,
        method: input.method,
        callbackUrl: input.callbackUrl,
      });
    }

    return {
      provider: status.provider,
      mode: status.mode,
      shipmentId,
      amount,
      currency,
      providerReference,
      authorizationUrl: null,
      message:
        status.mode === 'mock'
          ? 'Mock escrow initialized. Add payment provider keys before charging real money.'
          : 'Provider credentials found. Connect the provider SDK/API in this service before live charges.',
    };
  }

  async recordWebhook(provider: string, event: string, body: unknown, signature?: string, rawBody?: Buffer | string) {
    const verified =
      provider === 'paystack'
        ? this.verifyPaystackSignature(body, signature, rawBody, this.webhookReference(body))
        : this.status().mode === 'mock';

    // Paystack posts every subscribed event to the one webhook URL configured on the
    // dashboard - the real event type is always `body.event`, not the `:event` path
    // segment (that's just this app's own organizational choice for the URL). Payout
    // transfers land here too, so branch on the wire event before assuming charge.success.
    const wireEvent = this.wireEventName(body) ?? event;
    if (provider === 'paystack' && wireEvent.startsWith('transfer.')) {
      return this.recordTransferWebhook(wireEvent, body, verified);
    }

    const payment = this.extractPaymentEvent(body);
    let escrowUpdated = false;
    // A charge.success event can arrive more than once (Paystack retries on
    // timeout, and the client-side verify() call can race the webhook). Treat
    // this as already-processed rather than re-crediting/re-notifying.
    let alreadyProcessed = false;

    if (verified && provider === 'paystack' && payment.shipmentId && payment.success
      && await this.testPaymentAllowedFor(payment.shipmentId, payment.reference)) {
      const currentStatus = await this.escrowStatus(payment.shipmentId);
      if (currentStatus && currentStatus !== 'PENDING') {
        alreadyProcessed = true;
        escrowUpdated = true;
      } else {
        escrowUpdated = await this.markEscrowFunded(
          payment.shipmentId,
          payment.amount,
          payment.currency,
          provider,
          payment.reference,
          payment.authorization,
        );
      }
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'PAYMENT_WEBHOOK_RECEIVED',
          entity: 'PaymentProvider',
          entityId: payment.shipmentId,
          metadata: this.toJson({ provider, event, body, verified, payment, escrowUpdated, alreadyProcessed }),
        },
      });
    } catch {
      // Preview fallback below.
    }

    return {
      received: true,
      provider,
      event,
      verified,
      escrowUpdated,
      alreadyProcessed,
      processedAt: new Date().toISOString(),
    };
  }

  private wireEventName(body: unknown): string | null {
    const payload = body as { event?: string } | null;
    return typeof payload?.event === 'string' ? payload.event : null;
  }

  private webhookReference(body: unknown): string | undefined {
    const reference = (body as { data?: { reference?: unknown } } | null)?.data?.reference;
    return typeof reference === 'string' ? reference : undefined;
  }

  // transfer.success confirms a payout that reviewPayoutRequest() already marked PAID -
  // just records the confirmation. transfer.failed/transfer.reversed mean the opposite:
  // Trako told the recipient (and its own records) that money moved, but it didn't. That
  // must never fail silently - it's flagged to admin as urgently as a failed escrow charge.
  private async recordTransferWebhook(event: string, body: unknown, verified: boolean) {
    const payload = (body ?? {}) as {
      data?: { reference?: string; transfer_code?: string; amount?: number; recipient?: { name?: string } };
    };
    const reference = payload.data?.reference;
    let updated = false;

    if (verified && reference) {
      try {
        const transferStatus = event === 'transfer.success' ? 'success' : event === 'transfer.reversed' ? 'reversed' : 'failed';
        const rows = await this.prisma.$queryRawUnsafe<Array<{ id: string; driverId: string; amountKobo: number }>>(
          `update "Payout" set "transferStatus" = $1, "updatedAt" = current_timestamp
           where "transferReference" = $2
           returning "id", "driverId", "amountKobo"`,
          transferStatus,
          reference,
        );
        const payout = rows[0];
        if (payout) {
          updated = true;
          if (transferStatus !== 'success') {
            await this.notifications.create({
              role: 'ADMIN',
              title: 'Payout transfer did not complete',
              body: `A ${this.formatMoney(payout.amountKobo)} payout was marked PAID but Paystack reports it ${transferStatus}. It needs manual follow-up - the recipient has not actually been paid.`,
              tone: 'DANGER',
              entity: 'Payout',
              entityId: payout.id,
              actionUrl: '/admin/finance',
              preferenceKey: 'escrowPayments',
            }).catch(() => null);
            // The driver was already told this withdrawal was paid.
            await this.notifications.create({
              userId: payout.driverId,
              title: 'Withdrawal delayed',
              body: `Your ${this.formatMoney(payout.amountKobo)} withdrawal did not reach your bank. Our finance team is looking into it; you do not need to request it again.`,
              tone: 'WARNING',
              entity: 'Payout',
              entityId: payout.id,
              actionUrl: '/driver/earnings',
              preferenceKey: 'escrowPayments',
              onceOnly: true,
            }).catch(() => null);
          }
        }
      } catch (error) {
        this.logger.error(`Failed to apply transfer webhook for reference ${reference}: ${this.errorMessage(error)}`);
      }
    }

    await this.prisma.auditLog.create({
      data: {
        action: 'PAYOUT_TRANSFER_WEBHOOK_RECEIVED',
        entity: 'Payout',
        entityId: reference,
        metadata: this.toJson({ event, body, verified, updated }),
      },
    }).catch(() => null);

    return { received: true, provider: 'paystack', event, verified, escrowUpdated: false, alreadyProcessed: false, processedAt: new Date().toISOString() };
  }

  private async escrowStatus(shipmentId: string): Promise<string | null> {
    try {
      const [row] = await this.prisma.$queryRawUnsafe<Array<{ status: string }>>(
        'select "status"::text as "status" from "Escrow" where "shipmentId" = $1 limit 1',
        shipmentId,
      );
      return row?.status ?? null;
    } catch {
      return null;
    }
  }

  // Sends a shipment's payment back to the customer through Paystack (owner rule, 14
  // October: full refund when a paid shipment is cancelled before pickup). Before this,
  // a refund only changed Trako's ledger and finance had to refund in the Paystack
  // dashboard by hand. The charge's reference is kept in its BillingCharge id
  // ("bill-<reference>", see recordSuccessfulPayment).
  async refundShipmentPayment(shipmentId: string): Promise<{ status: 'refunded' | 'pending' | 'not_applicable' | 'failed'; detail: string }> {
    if (this.status().provider !== 'paystack' || !this.config.get<string>('PAYSTACK_SECRET_KEY')) {
      return { status: 'not_applicable', detail: 'Payments are not processed through Paystack here; refund recorded in Trako only.' };
    }
    try {
      const shipment = await this.prisma.shipment.findUnique({ where: { id: shipmentId }, select: { reference: true } });
      if (!shipment) return { status: 'failed', detail: 'Shipment not found.' };
      const charges = await this.prisma.$queryRawUnsafe<Array<{ id: string }>>(
        `select "id" from "BillingCharge" where "ref" = $1 and "id" like 'bill-%' order by "createdAt" asc limit 1`,
        shipment.reference,
      );
      const reference = charges[0]?.id.slice('bill-'.length);
      if (!reference) return { status: 'failed', detail: 'No Paystack payment was found for this shipment; refund it in the Paystack dashboard.' };

      const response = await fetch('https://api.paystack.co/refund', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.secretKeyFor(reference)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ transaction: reference }),
      });
      const payload = (await response.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: { status?: string } };
      if (!response.ok || payload.status === false) {
        // A second request for the same charge is refused by Paystack; the first one stands.
        if (/already|fully reversed|refunded/i.test(payload.message ?? '')) return { status: 'refunded', detail: payload.message ?? 'Already refunded.' };
        return { status: 'failed', detail: payload.message ?? `Paystack refund failed (${response.status}).` };
      }
      return payload.data?.status === 'processed'
        ? { status: 'refunded', detail: 'Paystack refund processed.' }
        : { status: 'pending', detail: `Paystack refund ${payload.data?.status ?? 'queued'}; the bank may take a few days.` };
    } catch (error) {
      return { status: 'failed', detail: `Could not reach Paystack for the refund: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  // A customer who pays and never comes back to Trako (tab closed, signed out, another browser)
  // leaves the escrow PENDING unless Paystack's webhook reaches the API. The dispatch sweep calls
  // this every few minutes: it asks Paystack about recent checkouts whose escrow is still PENDING
  // and funds the ones Paystack reports paid, through the same amount-checked path as the webhook.
  // Silent otherwise: Paystack reports a checkout that is still open as "abandoned", so an
  // unpaid result here must not send "Payment not completed" to someone still paying.
  async confirmRecentPendingPayments(options: { now?: Date; withinHours?: number; limit?: number } = {}) {
    const status = this.status();
    if (status.provider !== 'paystack' || !status.realChargeEnabled) {
      return { skipped: 'Paystack checkout is not configured.' };
    }
    const now = options.now ?? new Date();
    const since = new Date(now.getTime() - (options.withinHours ?? 24) * 60 * 60 * 1000);
    const rows = await this.prisma.$queryRawUnsafe<Array<{ shipmentId: string; reference: string | null }>>(
      `select a."entityId" as "shipmentId",
              a."metadata"->'payload'->'data'->>'reference' as "reference"
       from "AuditLog" a
       join "Escrow" e on e."shipmentId" = a."entityId"
       where a."action" = 'PAYSTACK_ESCROW_INITIALIZED'
         and a."createdAt" >= $1
         and e."status" = 'PENDING'::"EscrowStatus"
       order by a."createdAt" desc
       limit $2`,
      since,
      options.limit ?? 20,
    );

    const funded: string[] = [];
    const failed: string[] = [];
    const seen = new Set<string>();
    let checked = 0;
    for (const row of rows) {
      const reference = row.reference?.trim();
      if (!reference || seen.has(reference) || funded.includes(row.shipmentId)) continue;
      seen.add(reference);
      checked += 1;
      try {
        const confirmed = await this.confirmPaidReference(row.shipmentId, reference);
        if (confirmed) funded.push(row.shipmentId);
      } catch (error) {
        failed.push(reference);
        this.logger.warn(`Pending payment check for ${reference} failed: ${this.errorMessage(error)}`);
      }
    }
    return { checked, funded, failed: failed.length };
  }

  // Funds escrow for one reference only when Paystack says it succeeded for this same shipment.
  private async confirmPaidReference(shipmentId: string, reference: string) {
    const secretKey = this.secretKeyFor(reference);
    if (!secretKey) return false;
    const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return false;
    const payload = (await response.json().catch(() => ({}))) as { status?: boolean; data?: { status?: string } };
    if (!payload.status || payload.data?.status !== 'success') return false;

    const payment = this.extractPaymentEvent({ event: 'charge.success', data: payload.data });
    if (payment.shipmentId !== shipmentId) {
      this.logger.warn(`Paystack reference ${reference} belongs to shipment ${payment.shipmentId ?? 'none'}, not ${shipmentId}`);
      return false;
    }
    if (!(await this.testPaymentAllowedFor(shipmentId, payment.reference ?? reference))) return false;
    const escrowUpdated = await this.markEscrowFunded(
      shipmentId, payment.amount, payment.currency, 'paystack', payment.reference ?? reference, payment.authorization,
    );

    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'PAYSTACK_PAYMENT_CONFIRMED_BY_SWEEP',
          entity: 'PaymentProvider',
          entityId: shipmentId,
          metadata: this.toJson({ reference, escrowUpdated, payload }),
        },
      });
    } catch {
      // Funding already happened; a missing audit row must not undo or repeat it.
    }
    return escrowUpdated;
  }

  async verifyPaystackPayment(reference: string, actor?: PaymentActor) {
    const secretKey = this.secretKeyFor(reference);
    if (!secretKey) {
      return {
        verified: false,
        provider: 'paystack',
        reference,
        escrowUpdated: false,
        message: 'Paystack key is missing.',
      };
    }

    const response = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
    });

    const payload = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: {
        status?: string;
        reference?: string;
        amount?: number;
        currency?: string;
        metadata?: { shipmentId?: string; purpose?: string };
        authorization?: {
          authorization_code?: string;
          card_type?: string;
          bank?: string;
          last4?: string;
          exp_month?: string;
          exp_year?: string;
          channel?: string;
          reusable?: boolean;
        };
      };
    };

    const payment = this.extractPaymentEvent({ event: 'charge.success', data: payload.data });
    const verified = Boolean(response.ok && payload.status && payload.data?.status === 'success');
    // Only the shipment's customer (or operations) learns anything about a payment. This
    // used to apply to successful payments only, so a declined or abandoned payment's
    // shipment and amount went to anyone signed in who had (or guessed) the reference.
    if (actor && !['ADMIN', 'DISPATCHER'].includes(actor.role)) {
      const shipment = payment.shipmentId
        ? await this.prisma.shipment.findUnique({ where: { id: payment.shipmentId }, select: { customerId: true } })
        : null;
      if (!shipment || shipment.customerId !== actor.sub) {
        throw new ForbiddenException('This payment belongs to another customer account.');
      }
    }
    const escrowUpdated = verified && payment.shipmentId && await this.testPaymentAllowedFor(payment.shipmentId, payment.reference ?? reference)
      ? await this.markEscrowFunded(payment.shipmentId, payment.amount, payment.currency, 'paystack', payment.reference ?? reference, payment.authorization)
      : false;
    if (!verified && response.ok && payment.shipmentId) {
      await this.notifyUnsuccessfulPayment(payment.shipmentId, payload.data?.reference ?? reference, payload.data?.status, actor)
        .catch(() => null);
    }

    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'PAYSTACK_PAYMENT_VERIFIED',
          entity: 'PaymentProvider',
          entityId: payment.shipmentId,
          metadata: this.toJson({ reference, verified, escrowUpdated, payload }),
        },
      });
    } catch {
      // Payment verification should not fail because audit logging is unavailable.
    }

    return {
      verified,
      provider: 'paystack',
      reference: payload.data?.reference ?? reference,
      shipmentId: payment.shipmentId,
      amount: payment.amount,
      currency: payment.currency,
      escrowUpdated,
      message: verified
        ? escrowUpdated
          ? 'Payment verified and escrow marked as funded.'
          : 'Payment verified, but escrow could not be updated automatically.'
        : this.unverifiedMessage(payload.data?.status),
    };
  }

  // A payment Paystack has settled as unsuccessful leaves the shipment unpaid, and the
  // customer may have closed checkout without seeing why. Tell them once per payment
  // reference (they can re-check it any number of times). Pending payments are not
  // final, and a shipment that was paid by a later attempt needs no alert.
  private async notifyUnsuccessfulPayment(
    shipmentId: string,
    reference: string,
    transactionStatus: string | undefined,
    actor?: PaymentActor,
  ) {
    const alerts: Record<string, { title: string; body: string }> = {
      failed: { title: 'Payment declined', body: 'Paystack declined the payment for {reference}. Try another card or payment method to book your truck.' },
      abandoned: { title: 'Payment not completed', body: 'The payment for {reference} was not completed. Pay again to fund escrow and book your truck.' },
      reversed: { title: 'Payment reversed', body: 'The payment for {reference} was reversed, so escrow was not funded. Pay again to continue.' },
    };
    const alert = transactionStatus ? alerts[transactionStatus] : undefined;
    if (!alert) return;

    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      select: { customerId: true, reference: true, status: true },
    });
    if (!shipment || !['DRAFT', 'QUOTED', 'PENDING_PAYMENT'].includes(String(shipment.status))) return;
    // Only the shipment's own customer (or operations) checking it may trigger the alert.
    if (actor && actor.sub !== shipment.customerId && !['ADMIN', 'DISPATCHER'].includes(actor.role)) return;

    await this.notifications.create({
      userId: shipment.customerId,
      title: alert.title,
      body: alert.body.replace('{reference}', shipment.reference),
      tone: 'WARNING',
      entity: 'Escrow',
      entityId: reference,
      actionUrl: `/customer/escrow?shipmentId=${encodeURIComponent(shipmentId)}`,
      preferenceKey: 'escrowPayments',
      onceOnly: true,
    });
  }

  // Paystack's own `message` is "Verification successful" even for an abandoned
  // charge (it describes the API call, not the payment), which reads as a false
  // positive on the escrow screen. Report the transaction state plainly instead.
  private unverifiedMessage(transactionStatus?: string) {
    switch (transactionStatus) {
      case 'abandoned':
        return 'This payment was not completed on Paystack. Start the payment again to fund escrow.';
      case 'failed':
        return 'Paystack declined this payment. Try another card or payment method.';
      case 'ongoing':
      case 'pending':
        return 'This payment is still processing on Paystack. Check again in a moment.';
      case 'reversed':
        return 'This payment was reversed, so escrow was not funded.';
      default:
        return 'Payment could not be verified yet. If you completed checkout, try again shortly.';
    }
  }

  private async initializePaystackEscrow(input: {
    shipmentId: string;
    amount: number;
    currency: string;
    customerEmail?: string;
    providerReference: string;
    method?: 'card' | 'bank_transfer';
    callbackUrl?: string;
  }) {
    const secretKey = this.secretKeyFor(input.providerReference);
    if (!secretKey) return this.mockProviderResponse(input, 'Paystack key is missing.');

    // Paystack's hosted checkout offers every channel enabled on the account when no
    // `channels` filter is sent. Narrowing it here makes the customer's in-app method
    // choice actually mean something, instead of it being a purely cosmetic selector
    // that Paystack's own page would ignore anyway.
    const channels =
      input.method === 'card'
        ? ['card']
        : input.method === 'bank_transfer'
          ? ['bank_transfer', 'bank', 'ussd']
          : undefined;

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: input.customerEmail ?? this.config.get<string>('PAYMENT_FALLBACK_EMAIL') ?? 'payments@tracko.local',
        amount: input.amount,
        currency: input.currency,
        reference: input.providerReference,
        callback_url: this.paymentCallbackUrl(input.shipmentId, input.providerReference, input.callbackUrl),
        ...(channels ? { channels } : {}),
        metadata: {
          shipmentId: input.shipmentId,
          purpose: 'shipment_escrow',
        },
      }),
    });

    const payload = (await response.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { authorization_url?: string; reference?: string; access_code?: string };
    };

    try {
      await this.prisma.auditLog.create({
        data: {
          action: 'PAYSTACK_ESCROW_INITIALIZED',
          entity: 'Escrow',
          entityId: input.shipmentId,
          metadata: this.toJson({ ok: response.ok, payload }),
        },
      });
    } catch {
      // Preview audit fallback.
    }

    if (!response.ok || !payload.status) {
      return this.mockProviderResponse(input, payload.message ?? 'Paystack payment initialization failed.');
    }

    return {
      provider: 'paystack',
      mode: 'configured',
      shipmentId: input.shipmentId,
      amount: input.amount,
      currency: input.currency,
      providerReference: payload.data?.reference ?? input.providerReference,
      authorizationUrl: payload.data?.authorization_url ?? null,
      accessCode: payload.data?.access_code,
      message: 'Paystack escrow payment initialized. Redirect the customer to authorizationUrl.',
    };
  }

  private mockProviderResponse(input: { shipmentId: string; amount: number; currency: string; providerReference: string }, message: string) {
    return {
      provider: this.status().provider,
      mode: this.status().mode,
      shipmentId: input.shipmentId,
      amount: input.amount,
      currency: input.currency,
      providerReference: input.providerReference,
      authorizationUrl: null,
      message,
    };
  }

  private paymentCallbackUrl(shipmentId: string, reference: string, requestedCallbackUrl?: string) {
    const baseUrl = this.resolveCallbackBaseUrl(requestedCallbackUrl);
    if (!baseUrl) return undefined;

    try {
      const url = new URL(baseUrl);
      url.searchParams.set('shipmentId', shipmentId);
      url.searchParams.set('reference', reference);
      return url.toString();
    } catch {
      const separator = baseUrl.includes('?') ? '&' : '?';
      return `${baseUrl}${separator}shipmentId=${encodeURIComponent(shipmentId)}&reference=${encodeURIComponent(reference)}`;
    }
  }

  // Prefer the origin the customer is actually on (passed by the web app) so the
  // Paystack redirect returns them to the same site with their session intact.
  // Only honour it when its origin is one we recognise - otherwise fall back to
  // the configured PAYMENT_CALLBACK_URL. CORS_ORIGIN entries count as recognised.
  private resolveCallbackBaseUrl(requestedCallbackUrl?: string) {
    const envBase = this.config.get<string>('PAYMENT_CALLBACK_URL')?.trim() || undefined;
    if (!requestedCallbackUrl) return envBase;

    let requested: URL;
    try {
      requested = new URL(requestedCallbackUrl);
    } catch {
      this.logger.warn(`Ignoring malformed escrow callbackUrl "${requestedCallbackUrl}"`);
      return envBase;
    }

    const corsOrigins = (this.config.get<string>('CORS_ORIGIN') ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    const allowed = KNOWN_APP_ORIGINS.has(requested.origin) || corsOrigins.includes(requested.origin);
    if (!allowed) {
      this.logger.warn(`Ignoring unrecognised escrow callback origin "${requested.origin}"`);
      return envBase;
    }

    // Keep only origin + path; our own query params get appended by the caller.
    return `${requested.origin}${requested.pathname}`;
  }

  private async markEscrowFunded(
    shipmentId: string,
    amount?: number,
    currency?: string,
    provider = 'paystack',
    reference?: string,
    authorization?: {
      authorization_code?: string;
      card_type?: string;
      bank?: string;
      last4?: string;
      exp_month?: string;
      exp_year?: string;
      channel?: string;
      reusable?: boolean;
    },
  ) {
    try {
      const [escrow] = await this.prisma.$queryRawUnsafe<Array<{
        amount: number;
        currency: string;
        status: string;
        shipmentStatus?: string;
      }>>(
        `select e."amount", e."currency", e."status"::text as "status",
                s."status"::text as "shipmentStatus"
         from "Escrow" e
         join "Shipment" s on s."id" = e."shipmentId"
         where e."shipmentId" = $1 limit 1`,
        shipmentId,
      );
      if (!escrow || !Number.isFinite(amount) || amount !== escrow.amount || !currency || currency !== escrow.currency) {
        this.logger.warn(
          `Escrow for shipment ${shipmentId} not marked funded: ` +
            `paid ${amount} ${currency ?? '?'} vs expected ${escrow?.amount ?? 'no-record'} ${escrow?.currency ?? '?'}`,
        );
        return false;
      }
      const wasPending = escrow.status === 'PENDING';
      if (!wasPending && !['FUNDED', 'HELD', 'RELEASE_READY', 'RELEASED'].includes(escrow.status)) return false;
      // The webhook and the app's own verification often arrive together for one payment.
      // Both can read PENDING above, so only the call whose update actually flips the row
      // records the charge and notifies; the other would send every alert a second time.
      let claimed = false;
      if (wasPending) {
        // Stamp live money as it is claimed, so payouts never count test-mode escrow.
        const live = provider === 'paystack' && paystackMode(this.config.get<string>('PAYSTACK_SECRET_KEY')) === 'live'
          && !this.isReviewerTestPayment(reference);
        if (live) await ensurePaymentModeColumns(this.prisma);
        const claimedRows = await this.prisma.$queryRawUnsafe<Array<{ shipmentId: string }>>(
          `update "Escrow"
           set "status" = 'FUNDED'::"EscrowStatus",${live ? `
               "paymentMode" = 'live',` : ''}
               "updatedAt" = current_timestamp
           where "shipmentId" = $1 and "status" = 'PENDING'::"EscrowStatus"
           returning "shipmentId"`,
          shipmentId,
        );
        claimed = claimedRows.length > 0;
        if (!claimed) return true;
      }

      // Paystack verification can be replayed safely. Besides making the callback
      // idempotent, this repairs legacy split states where Escrow reached FUNDED but
      // a later checkout initialization (or a transient DB failure) left Shipment at
      // PENDING_PAYMENT. Without this reconciliation admin review and driver matching
      // both hide a payment that was genuinely completed.
      if (escrow.shipmentStatus && ['DRAFT', 'QUOTED', 'PENDING_PAYMENT'].includes(escrow.shipmentStatus)) {
        await this.prisma.shipment.update({
          where: { id: shipmentId },
          data: {
            status: 'ESCROW_FUNDED',
            timeline: {
              create: {
                status: 'ESCROW_FUNDED',
                note: wasPending ? `Escrow funded by ${provider}.` : 'Funded escrow status reconciled.',
              },
            },
          },
        });
      }

      if (!claimed) return true;
      // Resolve/save the card *before* recording the charge, so the charge can be
      // attributed to it - the two used to run independently, leaving every BillingCharge
      // row with a NULL paymentMethodId and every "billing history for this card" screen
      // silently showing nothing (or, before that, everything).
      const paymentMethodId = await this.savePaymentMethodFromAuthorization(shipmentId, authorization);
      await this.recordSuccessfulPayment(shipmentId, amount, currency, provider, reference, paymentMethodId);
      return true;
    } catch (error) {
      this.logger.error(`Could not mark escrow funded for shipment ${shipmentId}: ${this.errorMessage(error)}`);
      return false;
    }
  }

  private errorMessage(error: unknown) {
    return error instanceof Error ? error.message : 'Unknown database error';
  }

  private async recordSuccessfulPayment(shipmentId: string, amount?: number, currency = 'NGN', provider = 'paystack', reference?: string, paymentMethodId?: string) {
    const shipment = await this.prisma.shipment.findUnique({
      where: { id: shipmentId },
      include: { customer: true },
    }).catch(() => null);

    if (!shipment) return;

    const amountKobo = Number(amount ?? shipment.quotedPriceKobo ?? 0);
    const ref = reference ?? `${provider}_${shipment.reference}`;
    const amountLabel = this.formatMoney(amountKobo, currency);

    await this.prisma.$executeRawUnsafe(
      `insert into "BillingCharge" ("id", "userId", "paymentMethodId", "ref", "dateLabel", "amount")
       values ($1, $2, $3, $4, $5, $6)
       on conflict ("id") do nothing`,
      `bill-${ref}`.slice(0, 120),
      shipment.customerId,
      paymentMethodId ?? null,
      shipment.reference,
      new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      amountLabel,
    ).catch(() => null);

    await Promise.all([
      this.notifications.create({
        userId: shipment.customerId,
        title: 'Escrow funded',
        body: `${amountLabel} has been secured for shipment ${shipment.reference}. Admin review is now ready.`,
        templateKey: 'notifyTpl.customerEscrowFunded',
        vars: { amount: amountLabel, reference: shipment.reference },
        tone: 'SUCCESS',
        entity: 'Shipment',
        entityId: shipmentId,
        actionUrl: `/customer/shipment/${shipmentId}`,
        preferenceKey: 'escrowPayments',
      }),
      this.notifications.create({
        role: 'DISPATCHER',
        title: 'Shipment ready for assignment',
        body: `${shipment.reference} escrow is funded and ready for driver assignment.`,
        tone: 'INFO',
        entity: 'Shipment',
        entityId: shipmentId,
        actionUrl: '/dispatcher/assignment',
        preferenceKey: 'escrowPayments',
      }),
      this.notifications.create({
        role: 'ADMIN',
        title: 'Escrow payment received',
        body: `${shipment.reference} received ${amountLabel} through ${provider}.`,
        tone: 'SUCCESS',
        entity: 'Escrow',
        entityId: shipmentId,
        actionUrl: '/admin/finance',
        preferenceKey: 'escrowPayments',
      }),
    ]).catch(() => null);
  }

  private formatMoney(amountKobo?: number, currency = 'NGN') {
    const amount = Math.round(Number(amountKobo ?? 0) / 100).toLocaleString('en-US');
    return `${currency === 'NGN' ? 'N' : `${currency} `}${amount}`;
  }

  private verifyPaystackSignature(body: unknown, signature?: string, rawBody?: Buffer | string, reference?: string) {
    // A reviewer test payment's webhook is signed with the test key that created it.
    const secretKey = this.secretKeyFor(reference);
    if (!secretKey || !signature) return false;
    const payload = rawBody ?? JSON.stringify(body ?? {});
    const digest = createHmac('sha512', secretKey).update(payload).digest('hex');
    // This endpoint decides whether escrow gets marked funded - a plain `===` string
    // comparison leaks timing information about how many leading characters of the digest
    // matched, byte by byte, which is exactly the kind of side channel a constant-time
    // comparison exists to close (the same fix already applied to quote-token
    // verification elsewhere in this codebase). Node's Buffer.from(str, 'hex') silently
    // truncates at the first invalid hex character rather than throwing, so an
    // attacker-supplied signature that isn't valid hex safely fails the length check below
    // instead of ever reaching timingSafeEqual (which throws on mismatched lengths).
    const suppliedBuffer = Buffer.from(signature, 'hex');
    const digestBuffer = Buffer.from(digest, 'hex');
    return suppliedBuffer.length === digestBuffer.length && timingSafeEqual(suppliedBuffer, digestBuffer);
  }

  private extractPaymentEvent(body: unknown) {
    const payload = (body ?? {}) as {
      event?: string;
      data?: {
        status?: string;
        reference?: string;
        amount?: number;
        currency?: string;
        metadata?: { shipmentId?: string; purpose?: string };
        authorization?: {
          authorization_code?: string;
          card_type?: string;
          bank?: string;
          last4?: string;
          exp_month?: string;
          exp_year?: string;
          channel?: string;
          reusable?: boolean;
        };
      };
    };
    return {
      success: payload.event === 'charge.success' || payload.data?.status === 'success',
      reference: payload.data?.reference,
      amount: typeof payload.data?.amount === 'number' ? payload.data.amount : undefined,
      currency: payload.data?.currency,
      shipmentId: payload.data?.metadata?.shipmentId,
      authorization: payload.data?.authorization,
    };
  }

  // Paystack's own flow for "saving a card": a successful card charge with
  // reusable=true returns an authorization_code good for future off-session charges.
  // There's no separate "add a card without paying" API - so the customer's card is
  // saved automatically the first time they fund escrow with one, same as most apps
  // built on Paystack. Bank transfer/USSD charges are not reusable, so those never
  // create a saved "payment method" here.
  // Returns the resolved PaymentMethod id (new or already-saved) so the caller can
  // attribute the BillingCharge row to it - without this, per-card billing history
  // had no way to know which saved card a charge actually belonged to.
  private async savePaymentMethodFromAuthorization(
    shipmentId: string,
    authorization?: {
      authorization_code?: string;
      card_type?: string;
      bank?: string;
      last4?: string;
      exp_month?: string;
      exp_year?: string;
      channel?: string;
      reusable?: boolean;
    },
  ): Promise<string | undefined> {
    if (!authorization?.reusable || !authorization.authorization_code || authorization.channel !== 'card') return undefined;

    try {
      const shipment = await this.prisma.shipment.findUnique({ where: { id: shipmentId }, select: { customerId: true } });
      if (!shipment) return undefined;

      const detail = `auth:${authorization.authorization_code}`;
      const existing = await this.prisma.paymentMethod.findFirst({ where: { userId: shipment.customerId, detail } });
      if (existing) return existing.id;

      const isFirstMethod = (await this.prisma.paymentMethod.count({ where: { userId: shipment.customerId } })) === 0;

      const created = await this.prisma.paymentMethod.create({
        data: {
          userId: shipment.customerId,
          brand: authorization.card_type ?? authorization.bank ?? 'Card',
          maskedNumber: authorization.last4 ? `**** ${authorization.last4}` : '****',
          detail,
          type: 'CARD',
          isDefault: isFirstMethod,
          expiry: authorization.exp_month && authorization.exp_year ? `${authorization.exp_month}/${authorization.exp_year.slice(-2)}` : undefined,
        },
      });
      return created.id;
    } catch {
      // Saving the card for reuse is a convenience on top of a successful payment -
      // the escrow funding itself must not be treated as failed if this part errors.
      return undefined;
    }
  }

  private toJson(value: unknown): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify(value ?? null)) as Prisma.InputJsonValue;
  }
}
