import { BadRequestException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { countedLoad } from './cargo-packaging';
import { MapsProviderService } from './maps-provider.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { RateLimitService } from '../auth/rate-limit.service';

// 15 Dec: a booking's item count must match the size it was quoted for, so "800 bags" cannot be
// booked on the price of 28 m³ (400 bags), and a count cannot go on a truck it overfills.

const service = new MapsProviderService({ get: () => undefined } as unknown as ConfigService, {} as PrismaService, {} as RateLimitService);
const route = { originLatitude: 6.6, originLongitude: 3.35, destinationLatitude: 7.43, destinationLongitude: 3.91 };

describe('countedLoad', () => {
  it('reads the stored quantity text the app writes', () => {
    expect(countedLoad('400 bags (50 kg)')).toEqual({ count: 400, plural: 'bags (50 kg)', volumeM3: 28, weightTons: 20 });
    expect(countedLoad('300 bags of cement')).toMatchObject({ volumeM3: 10.5, weightTons: 15 });
    expect(countedLoad('1,200 cartons')).toMatchObject({ count: 1200, volumeM3: 72 });
    expect(countedLoad('20 small bags (25 kg)')).toMatchObject({ volumeM3: 0.7 });
    expect(countedLoad('4 pallets')).toMatchObject({ volumeM3: 6, weightTons: 3 });
  });

  it('has nothing to check for loose cargo or a weight', () => {
    for (const text of ['1 truckload', '20000 kg', '15 items', 'Sand', '', null, undefined, '0 bags']) {
      expect(countedLoad(text)).toBeNull();
    }
  });
});

describe('assertCountedLoad', () => {
  it('accepts the count at the size it was quoted for, rounding to 0.1 m³ allowed', () => {
    expect(() => service.assertCountedLoad('400 bags (50 kg)', { ...route, truckType: 'Flatbed', volumeM3: 28 })).not.toThrow();
    expect(() => service.assertCountedLoad('7 cartons', { ...route, truckType: 'Pickup', volumeM3: 0.4 })).not.toThrow();
    // More space than the count needs is the customer's choice (they pay more).
    expect(() => service.assertCountedLoad('400 bags (50 kg)', { ...route, truckType: 'Flatbed', volumeM3: 40 })).not.toThrow();
    // No size means the whole truck, the highest price.
    expect(() => service.assertCountedLoad('400 bags (50 kg)', { ...route, truckType: 'Flatbed' })).not.toThrow();
    expect(() => service.assertCountedLoad('1 truckload', { ...route, truckType: 'Flatbed', volumeM3: 5 })).not.toThrow();
  });

  it('refuses a count booked on a smaller share of the truck than it needs', () => {
    expect(() => service.assertCountedLoad('800 bags (50 kg)', { ...route, truckType: 'Flatbed', volumeM3: 28 }))
      .toThrow('800 bags (50 kg) take about 56 cubic metres, more than a Flatbed holds (55).');
    expect(() => service.assertCountedLoad('600 bags (50 kg)', { ...route, truckType: 'Flatbed', volumeM3: 13.8 }))
      .toThrow('600 bags (50 kg) take about 42 cubic metres, more than the 13.8 in this quote. Request a new quote for the full load.');
  });

  it('refuses a count that overfills or, unweighed, overloads the truck even when quoted as the whole truck', () => {
    expect(() => service.assertCountedLoad('100 cartons', { ...route, truckType: 'Pickup' })).toThrow(BadRequestException);
    expect(() => service.assertCountedLoad('300 bags of cement', { ...route, truckType: 'Light truck' }))
      .toThrow('300 bags of cement weigh about 15 tons; a Light truck carries up to 6. Choose a larger truck or move fewer items.');
    // A weighed load is checked by the quote against its real weight instead.
    expect(() => service.assertCountedLoad('300 bags of cement', { ...route, truckType: 'Light truck', weightTons: 5 })).not.toThrow();
  });
});
