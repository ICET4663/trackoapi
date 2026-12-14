import type { ConfigService } from '@nestjs/config';
import type { RateLimitService } from '../auth/rate-limit.service';
import type { PrismaService } from '../prisma/prisma.service';
import { MapsProviderService } from './maps-provider.service';

// Prints sample quotes with the default settings (run: npx jest pricing-examples). Asserts only
// that every quote is the carrier cost plus commission.
describe('pricing examples (default settings)', () => {
  const originalFetch = global.fetch;
  afterAll(() => { global.fetch = originalFetch; });

  // Sized the way customers book: item counts (space per item as in the app's packaging list:
  // carton 0.06 m3, 50 kg bag 0.07 m3), no weight. `hours` is the live route's car time.
  const trips = [
    { name: 'Pickup, Lagos local, 25 km in 1.5 h traffic, 30 cartons', km: 25, hours: 1.5, truckType: 'Pickup', volumeM3: 1.8 },
    { name: 'Cargo van, Ikeja to Lekki, 40 km in 2.5 h traffic, 80 cartons', km: 40, hours: 2.5, truckType: 'Cargo van', volumeM3: 4.8 },
    { name: 'Light truck, Lagos to Abeokuta, 80 km, 200 bags', km: 80, hours: 1.6, truckType: 'Light truck', volumeM3: 14 },
    { name: 'Flatbed, Ikeja to Ibadan, 120.4 km, 400 bags', km: 120.4, hours: 2.2, truckType: 'Flatbed', volumeM3: 28 },
    { name: 'Flatbed, Ikeja to Ibadan, 120.4 km, whole truck', km: 120.4, hours: 2.2, truckType: 'Flatbed', volumeM3: undefined },
    { name: 'Standard truck, Lagos to Abuja, 760 km, 500 bags', km: 760, hours: 11, truckType: 'Standard truck', volumeM3: 35 },
    { name: 'Articulated trailer, Lagos to Kano, 1,000 km, whole truck', km: 1000, hours: 14, truckType: 'Articulated trailer', volumeM3: undefined },
  ];

  it.each(trips)('$name', async ({ name, km, hours, truckType, volumeM3 }) => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ routes: [{ distanceMeters: km * 1000, duration: `${Math.round(hours * 3600)}s` }] }),
    }) as unknown as typeof fetch;
    const service = new MapsProviderService(
      { get: (key: string) => (key === 'GOOGLE_MAPS_API_KEY' ? 'k' : undefined) } as unknown as ConfigService,
      { platformSetting: { findMany: jest.fn().mockResolvedValue([]) } } as unknown as PrismaService,
      { assertAllowed: jest.fn() } as unknown as RateLimitService,
    );
    const q = await service.routeEstimate({ originLatitude: 6.6, originLongitude: 3.35, destinationLatitude: 7.4, destinationLongitude: 3.9, truckType, volumeM3 });
    const b = q.pricingBreakdown;
    const n = (kobo: unknown) => `NGN ${Math.round(Number(kobo) / 100).toLocaleString('en-US')}`;
    const share = `${Math.round(Number(b.spaceShare) * 100)}% of truck, charged ${Math.round(Number(b.chargedSpaceShare) * 100)}%`;
    const time = `${Math.round(q.durationMinutes / 6) / 10} h${Number(b.delayHours) ? `, ${b.delayHours} h delay ${n(b.delayCostKobo)}` : ''}${Number(b.overnightStops) ? `, ${b.overnightStops} night(s) ${n(b.overnightAllowanceKobo)}` : ''}`;
    process.stdout.write(`EXAMPLE | ${name} | ${share} | ${time} | customer ${n(q.quotedPriceKobo)} | carrier ${n(b.carrierCostKobo)} (fuel ${n(b.fuelCostKobo)} for ${b.fuelLitres} L ${b.fuelType}, running ${n(b.operatingCostKobo)}, base ${n(b.baseFareKobo)}${Number(b.minimumFareAdjustmentKobo) ? `, minimum-fare top-up ${n(b.minimumFareAdjustmentKobo)}` : ''}) | Trako ${n(b.commissionKobo)}\n`);
    expect(Number(b.carrierCostKobo) + Number(b.commissionKobo)).toBe(q.quotedPriceKobo);
  });
});
