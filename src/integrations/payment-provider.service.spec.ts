import { ConfigService } from '@nestjs/config';
import { createHmac } from 'crypto';
import { PaymentProviderService } from './payment-provider.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { NotificationsService } from '../notifications/notifications.service';

// The "Payment method" selector in the app used to be cosmetic - Paystack's hosted
// checkout shows every channel enabled on the account regardless of what's picked
// in-app, since no `channels` filter was ever sent. These tests pin down that the
// customer's selection now actually narrows what Paystack's checkout page offers.
describe('PaymentProviderService.initializeEscrow - Paystack channel selection', () => {
  let config: { get: jest.Mock };
  let prisma: {
    shipment: { findUnique: jest.Mock; update: jest.Mock };
    $queryRawUnsafe: jest.Mock;
  };
  let notifications: NotificationsService;
  let service: PaymentProviderService;
  let fetchMock: jest.Mock;
  const originalFetch = global.fetch;

  afterEach(() => { global.fetch = originalFetch; });

  beforeEach(() => {
    config = {
      get: jest.fn((key: string) => {
        if (key === 'PAYMENT_PROVIDER') return 'paystack';
        if (key === 'PAYSTACK_SECRET_KEY') return 'sk_test_fake';
        return undefined;
      }),
    };
    prisma = {
      shipment: { findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue(undefined) },
      $queryRawUnsafe: jest.fn().mockImplementation((sql: string) => {
        if (sql.includes('select e."amount", e."currency"')) {
          return Promise.resolve([{ amount: 500000, currency: 'NGN', status: 'PENDING', shipmentStatus: 'PENDING_PAYMENT' }]);
        }
        return Promise.resolve([]);
      }),
    };
    notifications = {} as NotificationsService;
    service = new PaymentProviderService(config as unknown as ConfigService, prisma as unknown as PrismaService, notifications);

    fetchMock = jest.fn().mockResolvedValue({
      json: () => Promise.resolve({ status: true, data: { authorization_url: 'https://paystack.test/checkout', reference: 'ref-1' } }),
    });
    (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
  });

  function paystackRequestBody() {
    const [, requestInit] = fetchMock.mock.calls[0] as [string, { body: string }];
    return JSON.parse(requestInit.body);
  }

  it('sends channels: ["card"] when the customer picks card', async () => {
    await service.initializeEscrow({ amount: 500000, currency: 'NGN', method: 'card' });

    expect(fetchMock).toHaveBeenCalledWith('https://api.paystack.co/transaction/initialize', expect.anything());
    expect(paystackRequestBody().channels).toEqual(['card']);
  });

  it('sends bank/ussd/bank_transfer channels when the customer picks bank_transfer', async () => {
    await service.initializeEscrow({ amount: 500000, currency: 'NGN', method: 'bank_transfer' });

    expect(paystackRequestBody().channels).toEqual(['bank_transfer', 'bank', 'ussd']);
  });

  it('omits channels entirely when no method is specified, letting Paystack show everything enabled on the account', async () => {
    await service.initializeEscrow({ amount: 500000, currency: 'NGN' });

    expect(paystackRequestBody().channels).toBeUndefined();
  });

  it('returns the customer to the recognised origin they started from (with shipment + reference params)', async () => {
    await service.initializeEscrow({
      shipmentId: undefined,
      amount: 500000,
      currency: 'NGN',
      callbackUrl: 'https://trako.com.ng/customer/escrow',
    });

    const callbackUrl = new URL(paystackRequestBody().callback_url);
    expect(callbackUrl.origin).toBe('https://trako.com.ng');
    expect(callbackUrl.pathname).toBe('/customer/escrow');
    expect(callbackUrl.searchParams.get('reference')).toMatch(/^tracko_escrow_/);
  });

  it('falls back to PAYMENT_CALLBACK_URL when the requested callback origin is not recognised', async () => {
    config.get.mockImplementation((key: string) => {
      if (key === 'PAYMENT_PROVIDER') return 'paystack';
      if (key === 'PAYSTACK_SECRET_KEY') return 'sk_test_fake';
      if (key === 'PAYMENT_CALLBACK_URL') return 'https://cargo-link-logistics-mm1c.vercel.app/customer/escrow';
      return undefined;
    });

    await service.initializeEscrow({
      amount: 500000,
      currency: 'NGN',
      callbackUrl: 'https://evil.example.com/customer/escrow',
    });

    expect(new URL(paystackRequestBody().callback_url).origin).toBe('https://cargo-link-logistics-mm1c.vercel.app');
  });

  it('does not reopen checkout or regress shipment status after escrow is funded', async () => {
    prisma.shipment.findUnique.mockResolvedValue({
      id: 'ship-funded', customerId: 'customer-1', quotedPriceKobo: 500000, cargoValueKobo: null,
    });
    prisma.$queryRawUnsafe.mockImplementation((sql: string) => {
      if (sql.includes('verificationStatus')) return Promise.resolve([{ verificationStatus: 'VERIFIED' }]);
      if (sql.includes('from "Escrow" where "shipmentId"')) return Promise.resolve([{ status: 'FUNDED' }]);
      return Promise.resolve([]);
    });

    await expect(service.initializeEscrow({
      shipmentId: 'ship-funded', customerId: 'customer-1', customerEmail: 'customer@trako.com.ng',
    })).rejects.toThrow('Escrow is already funded');
    expect(prisma.shipment.update).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// verifyPaystackSignature() used a plain `digest === signature` string comparison - this
// endpoint decides whether escrow gets marked funded, so that's a real timing side-channel
// on a financially load-bearing check, not just a style nit. Exercised indirectly through
// the public recordWebhook() method, since the signature check itself is private.
describe('PaymentProviderService webhook signature verification is constant-time and crash-safe', () => {
  const secretKey = 'sk_test_fake_webhook_secret';
  const rawBody = JSON.stringify({ event: 'charge.success', data: { reference: 'ref-1', status: 'success' } });

  function buildService() {
    const config = {
      get: jest.fn((key: string) => (key === 'PAYSTACK_SECRET_KEY' ? secretKey : undefined)),
    } as unknown as ConfigService;
    const prisma = {
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    return new PaymentProviderService(config, prisma, {} as NotificationsService);
  }

  it('accepts a genuinely correct signature', async () => {
    const service = buildService();
    const realSignature = createHmac('sha512', secretKey).update(rawBody).digest('hex');

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), realSignature, rawBody);

    expect(result.verified).toBe(true);
  });

  it('rejects a same-length but wrong signature', async () => {
    const service = buildService();
    const realSignature = createHmac('sha512', secretKey).update(rawBody).digest('hex');
    const tamperedSignature = `0${realSignature.slice(1)}` === realSignature ? `1${realSignature.slice(1)}` : `0${realSignature.slice(1)}`;

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), tamperedSignature, rawBody);

    expect(result.verified).toBe(false);
  });

  it('rejects a shorter/malformed signature without throwing (timingSafeEqual would throw on a raw length mismatch)', async () => {
    const service = buildService();

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), 'too-short', rawBody);

    expect(result.verified).toBe(false);
  });

  it('rejects a non-hex signature without throwing', async () => {
    const service = buildService();

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), 'not-valid-hex-!!!-zzzz'.repeat(6), rawBody);

    expect(result.verified).toBe(false);
  });
});

// Paystack posts every subscribed event (including payout transfer results) to the same
// webhook URL - recordWebhook() must route on the real body.event, not the URL's :event
// segment, and must never let a failed/reversed transfer go unnoticed after
// reviewPayoutRequest() already told the recipient (and the DB) that they'd been paid.
describe('PaymentProviderService routes transfer.* webhooks to Payout, not Escrow', () => {
  const secretKey = 'sk_test_fake_webhook_secret';

  function buildService(queryRawUnsafe: jest.Mock, notificationCreate = jest.fn().mockResolvedValue(undefined)) {
    const config = {
      get: jest.fn((key: string) => (key === 'PAYSTACK_SECRET_KEY' ? secretKey : undefined)),
    } as unknown as ConfigService;
    const prisma = {
      $queryRawUnsafe: queryRawUnsafe,
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    return new PaymentProviderService(config, prisma, { create: notificationCreate } as unknown as NotificationsService);
  }

  function sign(rawBody: string) {
    return createHmac('sha512', secretKey).update(rawBody).digest('hex');
  }

  it('records a successful transfer against the matching Payout row without touching escrow logic', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'payout-1', driverId: 'driver-1', amountKobo: 500_000 }]);
    const notificationCreate = jest.fn().mockResolvedValue(undefined);
    const service = buildService(queryRawUnsafe, notificationCreate);
    const rawBody = JSON.stringify({ event: 'transfer.success', data: { reference: 'payout-1-123', transfer_code: 'TRF_xyz', amount: 500_000 } });

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), sign(rawBody), rawBody);

    expect(result.verified).toBe(true);
    expect(queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('set "transferStatus" = $1'), 'success', 'payout-1-123');
    expect(notificationCreate).not.toHaveBeenCalled();
  });

  it('flags admin urgently when a "PAID" transfer actually fails - the recipient was never really paid', async () => {
    const queryRawUnsafe = jest.fn().mockResolvedValue([{ id: 'payout-1', driverId: 'driver-1', amountKobo: 500_000 }]);
    const notificationCreate = jest.fn().mockResolvedValue(undefined);
    const service = buildService(queryRawUnsafe, notificationCreate);
    const rawBody = JSON.stringify({ event: 'transfer.failed', data: { reference: 'payout-1-123', transfer_code: 'TRF_xyz', amount: 500_000 } });

    await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), sign(rawBody), rawBody);

    expect(queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('set "transferStatus" = $1'), 'failed', 'payout-1-123');
    expect(notificationCreate).toHaveBeenCalledWith(expect.objectContaining({
      role: 'ADMIN',
      tone: 'DANGER',
      body: expect.stringContaining('has not actually been paid'),
    }));
  });

  it('ignores an unsigned transfer webhook rather than trusting an unverified payout update', async () => {
    const queryRawUnsafe = jest.fn();
    const service = buildService(queryRawUnsafe);
    const rawBody = JSON.stringify({ event: 'transfer.success', data: { reference: 'payout-1-123', transfer_code: 'TRF_xyz' } });

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), 'wrong-signature', rawBody);

    expect(result.verified).toBe(false);
    expect(queryRawUnsafe).not.toHaveBeenCalled();
  });
});

// A successful card charge used to save the reusable card as a PaymentMethod, and record the
// BillingCharge, as two independent steps - so every BillingCharge row had a NULL
// paymentMethodId, and the frontend's per-card "Billing history" screen (which does send a
// paymentMethodId filter) had no real way to know which saved card a charge belonged to.
describe('PaymentProviderService charge.success attributes the BillingCharge to the saved card', () => {
  const secretKey = 'sk_test_fake_webhook_secret';
  const authorization = {
    authorization_code: 'AUTH_abc123',
    card_type: 'visa',
    last4: '4242',
    exp_month: '08',
    exp_year: '2030',
    channel: 'card',
    reusable: true,
  };
  const rawBody = JSON.stringify({
    event: 'charge.success',
    data: {
      status: 'success',
      reference: 'ref-1',
      amount: 500000,
      currency: 'NGN',
      metadata: { shipmentId: 'ship-1' },
      authorization,
    },
  });

  // `claimsEscrow: false` simulates a concurrent confirmation (webhook vs. verify)
  // that already flipped the escrow from PENDING between our read and our update.
  function buildService({ claimsEscrow = true } = {}) {
    const config = {
      get: jest.fn((key: string) => (key === 'PAYSTACK_SECRET_KEY' ? secretKey : undefined)),
    } as unknown as ConfigService;
    const executeRawUnsafe = jest.fn().mockResolvedValue(undefined);
    const paymentMethodCreate = jest.fn().mockResolvedValue({ id: 'pm-99' });
    const shipmentUpdate = jest.fn().mockResolvedValue(undefined);
    const prisma = {
      $queryRawUnsafe: jest.fn().mockImplementation((sql: string) => {
        if (sql.includes('select e."amount", e."currency"')) {
          return Promise.resolve([{ amount: 500000, currency: 'NGN', status: 'PENDING', shipmentStatus: 'PENDING_PAYMENT' }]);
        }
        if (sql.includes(`set "status" = 'FUNDED'`)) {
          return Promise.resolve(claimsEscrow ? [{ shipmentId: 'ship-1' }] : []);
        }
        return Promise.resolve([]);
      }),
      $executeRawUnsafe: executeRawUnsafe,
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
      shipment: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'ship-1',
          customerId: 'cust-1',
          quotedPriceKobo: 500000,
          reference: 'TRK-1',
        }),
        update: shipmentUpdate,
      },
      paymentMethod: {
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        create: paymentMethodCreate,
      },
    } as unknown as PrismaService;
    const notificationCreate = jest.fn().mockResolvedValue({ id: 'notif-1' });
    const notifications = { create: notificationCreate } as unknown as NotificationsService;
    const service = new PaymentProviderService(config, prisma, notifications);
    return { service, executeRawUnsafe, paymentMethodCreate, shipmentUpdate, notificationCreate };
  }

  it('notifies once: a confirmation that loses the race to fund escrow sends no alerts and records no charge', async () => {
    const { service, executeRawUnsafe, shipmentUpdate, notificationCreate } = buildService({ claimsEscrow: false });
    const signature = createHmac('sha512', secretKey).update(rawBody).digest('hex');

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), signature, rawBody);

    // The escrow is funded (by the other call), so this is still a success...
    expect(result.escrowUpdated).toBe(true);
    // ...but the winning call owns the timeline entry, the charge and the alerts.
    expect(shipmentUpdate).not.toHaveBeenCalled();
    expect(executeRawUnsafe).not.toHaveBeenCalledWith(expect.stringContaining('"BillingCharge"'), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
    expect(notificationCreate).not.toHaveBeenCalled();
  });

  it('the confirmation that funds escrow notifies the customer, dispatch and admin', async () => {
    const { service, notificationCreate } = buildService();
    const signature = createHmac('sha512', secretKey).update(rawBody).digest('hex');

    await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), signature, rawBody);

    expect(notificationCreate).toHaveBeenCalledTimes(3);
    expect(notificationCreate).toHaveBeenCalledWith(expect.objectContaining({ userId: 'cust-1', title: 'Escrow funded' }));
  });

  it('saves the card, then inserts the BillingCharge tagged with that card\'s id', async () => {
    const { service, executeRawUnsafe, paymentMethodCreate, shipmentUpdate } = buildService();
    const signature = createHmac('sha512', secretKey).update(rawBody).digest('hex');

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(rawBody), signature, rawBody);

    expect(result.escrowUpdated).toBe(true);
    expect(shipmentUpdate).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'ship-1' },
      data: expect.objectContaining({ status: 'ESCROW_FUNDED' }),
    }));
    expect(paymentMethodCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ userId: 'cust-1', maskedNumber: '**** 4242' }),
    }));
    expect(executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('"paymentMethodId"'),
      expect.any(String),
      'cust-1',
      'pm-99',
      expect.any(String),
      expect.any(String),
      expect.any(String),
    );
  });

  it('leaves paymentMethodId null for a non-card (e.g. bank transfer) charge, instead of guessing', async () => {
    const bankBody = JSON.stringify({
      event: 'charge.success',
      data: {
        status: 'success', reference: 'ref-2', amount: 500000, currency: 'NGN',
        metadata: { shipmentId: 'ship-1' },
        authorization: { channel: 'bank_transfer', reusable: false },
      },
    });
    const { service, executeRawUnsafe, paymentMethodCreate } = buildService();
    const signature = createHmac('sha512', secretKey).update(bankBody).digest('hex');

    await service.recordWebhook('paystack', 'charge.success', JSON.parse(bankBody), signature, bankBody);

    expect(paymentMethodCreate).not.toHaveBeenCalled();
    expect(executeRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('"paymentMethodId"'),
      expect.any(String),
      'cust-1',
      null,
      expect.any(String),
      expect.any(String),
      expect.any(String),
    );
  });

  it('does not fund escrow when Paystack reports a different amount', async () => {
    const mismatchedBody = JSON.stringify({
      event: 'charge.success',
      data: {
        status: 'success', reference: 'ref-mismatch', amount: 100,
        currency: 'NGN', metadata: { shipmentId: 'ship-1' },
      },
    });
    const { service, executeRawUnsafe } = buildService();
    const signature = createHmac('sha512', secretKey).update(mismatchedBody).digest('hex');

    const result = await service.recordWebhook('paystack', 'charge.success', JSON.parse(mismatchedBody), signature, mismatchedBody);

    expect(result.escrowUpdated).toBe(false);
    expect(executeRawUnsafe).not.toHaveBeenCalled();
  });
});

describe('PaymentProviderService customer payment verification ownership', () => {
  const originalFetch = global.fetch;

  afterEach(() => { global.fetch = originalFetch; });

  it('does not let one customer verify another customer\'s shipment payment', async () => {
    const config = {
      get: jest.fn((key: string) => (key === 'PAYSTACK_SECRET_KEY' ? 'sk_test_fake' : undefined)),
    } as unknown as ConfigService;
    const prisma = {
      shipment: { findUnique: jest.fn().mockResolvedValue({ customerId: 'customer-owner' }) },
    } as unknown as PrismaService;
    (global as unknown as { fetch: jest.Mock }).fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        status: true,
        data: {
          status: 'success', reference: 'ref-owned', amount: 500000, currency: 'NGN',
          metadata: { shipmentId: 'ship-owned' },
        },
      }),
    });
    const service = new PaymentProviderService(config, prisma, {} as NotificationsService);

    await expect(service.verifyPaystackPayment('ref-owned', { sub: 'customer-other', role: 'CUSTOMER' }))
      .rejects.toThrow('This payment belongs to another customer account.');
  });

  // Before, only successful payments were checked: a declined or abandoned payment's
  // shipment id and amount went to anyone signed in who had or guessed the reference.
  function serviceFor(transaction: Record<string, unknown>) {
    const config = {
      get: jest.fn((key: string) => (key === 'PAYSTACK_SECRET_KEY' ? 'sk_test_fake' : undefined)),
    } as unknown as ConfigService;
    const prisma = {
      shipment: { findUnique: jest.fn().mockResolvedValue({ customerId: 'customer-owner', reference: 'TRK-1', status: 'PENDING_PAYMENT' }) },
      auditLog: { create: jest.fn().mockResolvedValue(undefined) },
    } as unknown as PrismaService;
    (global as unknown as { fetch: jest.Mock }).fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ status: true, data: transaction }),
    });
    const notificationCreate = jest.fn().mockResolvedValue(null);
    const service = new PaymentProviderService(config, prisma, { create: notificationCreate } as unknown as NotificationsService);
    return { service, notificationCreate };
  }

  it('tells another customer nothing about a declined payment, and sends no notice', async () => {
    const { service, notificationCreate } = serviceFor({
      status: 'failed', reference: 'ref-declined', amount: 500000, currency: 'NGN', metadata: { shipmentId: 'ship-owned' },
    });

    await expect(service.verifyPaystackPayment('ref-declined', { sub: 'customer-other', role: 'CUSTOMER' }))
      .rejects.toThrow('This payment belongs to another customer account.');
    expect(notificationCreate).not.toHaveBeenCalled();
  });

  it('tells a customer nothing about a payment that is not for a Trako shipment', async () => {
    const { service } = serviceFor({ status: 'success', reference: 'other-ref', amount: 900000, currency: 'NGN', metadata: {} });

    await expect(service.verifyPaystackPayment('other-ref', { sub: 'customer-owner', role: 'CUSTOMER' }))
      .rejects.toThrow('This payment belongs to another customer account.');
  });

  it('still answers the shipment customer about a declined payment', async () => {
    const { service } = serviceFor({
      status: 'failed', reference: 'ref-declined', amount: 500000, currency: 'NGN', metadata: { shipmentId: 'ship-owned' },
    });

    const result = await service.verifyPaystackPayment('ref-declined', { sub: 'customer-owner', role: 'CUSTOMER' });
    expect(result.verified).toBe(false);
    expect(result.shipmentId).toBe('ship-owned');
  });
});

