import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { countedLoad } from './cargo-packaging';
import { PRICING_SETTING_DEFAULTS, PRICING_VERSION } from './pricing-settings';
import { RateLimitService } from '../auth/rate-limit.service';
import { PrismaService } from '../prisma/prisma.service';

type PlaceSuggestion = {
  id: string;
  label: string;
  address: string;
  city: string;
  state: string;
  latitude: number;
  longitude: number;
  provider: string;
};

// Trako only moves freight inside Nigeria: search results are kept inside this box.
const NIGERIA_BOUNDS = { low: { latitude: 4.0, longitude: 2.5 }, high: { latitude: 14.0, longitude: 15.0 } };

// A Google lookup plus Google's own error text when it failed, so a broken key or a
// disabled API shows up in the response instead of silently falling back to sample data.
type GoogleLookup<T> = { value: T; error?: string };

// Free OpenStreetMap services used only when Google fails (e.g. billing off on the key's
// project), so people can still find real addresses and get road distances. Both are
// public, fair-use services: requests are already rate-limited per person above.
const PHOTON_URL = 'https://photon.komoot.io';
const OSRM_URL = 'https://router.project-osrm.org';
const OSM_HEADERS = { 'User-Agent': 'TrakoLogistics/1.0 (+https://www.trako.com.ng)' };

type PhotonFeature = {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    osm_type?: string;
    osm_id?: number;
    name?: string;
    housenumber?: string;
    street?: string;
    district?: string;
    city?: string;
    county?: string;
    state?: string;
    country?: string;
    countrycode?: string;
  };
};

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const PREVIEW_PLACES: PlaceSuggestion[] = [
  {
    id: 'preview-lagos-lekki',
    label: 'Lekki Phase 1',
    address: 'Lekki Phase 1, Lagos, Nigeria',
    city: 'Lagos',
    state: 'Lagos',
    latitude: 6.4474,
    longitude: 3.4723,
    provider: 'mock',
  },
  {
    id: 'preview-lagos-vi',
    label: 'Victoria Island',
    address: 'Victoria Island, Lagos, Nigeria',
    city: 'Lagos',
    state: 'Lagos',
    latitude: 6.4281,
    longitude: 3.4219,
    provider: 'mock',
  },
  {
    id: 'preview-abuja-wuse',
    label: 'Wuse Market',
    address: 'Wuse Market, Abuja, Nigeria',
    city: 'Abuja',
    state: 'FCT',
    latitude: 9.0765,
    longitude: 7.3986,
    provider: 'mock',
  },
  {
    id: 'preview-ibadan-dugbe',
    label: 'Dugbe',
    address: 'Dugbe, Ibadan, Oyo, Nigeria',
    city: 'Ibadan',
    state: 'Oyo',
    latitude: 7.3878,
    longitude: 3.8792,
    provider: 'mock',
  },
  {
    id: 'preview-kano-sabongari',
    label: 'Sabon Gari Market',
    address: 'Sabon Gari Market, Kano, Nigeria',
    city: 'Kano',
    state: 'Kano',
    latitude: 12.0022,
    longitude: 8.5919,
    provider: 'mock',
  },
  {
    id: 'preview-ph-transamadi',
    label: 'Trans-Amadi Industrial Layout',
    address: 'Trans-Amadi Industrial Layout, Port Harcourt, Nigeria',
    city: 'Port Harcourt',
    state: 'Rivers',
    latitude: 4.8156,
    longitude: 7.0498,
    provider: 'mock',
  },
];

const ROAD_FACTOR = 1.29;
// Pickup and destination closer than this are the same place: there is no trip to price.
// Anything further, however short, is priced on its own distance (the minimum fare still applies).
const SAME_PLACE_METRES = 50;
// Trucks drive about this many hours a day; longer trips stop overnight (night driving is
// avoided on Nigerian highways for safety). Shown as days on the road; never priced.
const DRIVING_HOURS_PER_DAY = 10;
type TruckPricingProfile = {
  label: string;
  capacityTons: number;
  capacityM3: number;
  fuel: 'PETROL' | 'DIESEL';
  // Hired-driver pay relative to a heavy truck's (trip allowance and per-km settings).
  driverPayScale: number;
  // Litres per 100 km: empty, and with the truck fully loaded.
  litresPer100KmEmpty: number;
  litresPer100KmLoaded: number;
  baseFareNgn: number;
  // Cost per km apart from fuel: driver pay, tyres, maintenance, insurance.
  operatingPerKmNgn: number;
  minimumFareNgn: number;
  // Average pace on Nigerian roads including checkpoints, bad stretches and stops (slower than
  // the car times Google and OSRM give).
  averageSpeedKmh: number;
};

type RouteEstimateInput = {
  originLatitude?: number;
  originLongitude?: number;
  destinationLatitude?: number;
  destinationLongitude?: number;
  truckType?: string;
  weightTons?: number;
  volumeM3?: number;
};

type NormalizedQuoteInput = {
  originLatitude: number;
  originLongitude: number;
  destinationLatitude: number;
  destinationLongitude: number;
  truckType: string;
  weightTons: number;
  volumeM3: number;
};

type RouteQuoteCore = {
  provider: string;
  distanceKm: number;
  durationMinutes: number;
  quotedPriceKobo: number;
  currency: string;
  pricingMode: string;
  pricingVersion: string;
  quoteValidMinutes: number;
  pricingBreakdown: Record<string, string | number>;
};

type RouteQuote = RouteQuoteCore & {
  quoteToken: string;
  quoteExpiresAt: string;
};

type SignedQuotePayload = {
  input: NormalizedQuoteInput;
  quote: RouteQuoteCore;
  expiresAt: string;
};

// Keyed by a lowercase substring of the truck-type name. Matched in declaration
// order (see truckProfile), so the specific keys come before the generic ones
// ("light"/"refrigerat" before "truck"; "container"/"lowbed"/"articulated" before
// "trailer"). Capacities MUST match the frontend src/constants/truck-catalog.ts,
// or a truck that passes the client capacity check gets rejected here.
// Fuel use and running costs are planning estimates for Nigerian roads (Nov 2026); check
// them with real drivers. The five admin-tuned classes take base fare, running cost and
// minimum fare from PRICING_SETTING_DEFAULTS / admin settings instead of this table.
const TRUCK_PRICING: Record<string, TruckPricingProfile> = {
  pickup: { label: 'Pickup', capacityTons: 1, capacityM3: 4, fuel: 'PETROL', driverPayScale: 0.4, litresPer100KmEmpty: 11, litresPer100KmLoaded: 14, baseFareNgn: 10_000, operatingPerKmNgn: 120, minimumFareNgn: 18_000, averageSpeedKmh: 55 },
  van: { label: 'Cargo van', capacityTons: 2, capacityM3: 9, fuel: 'PETROL', driverPayScale: 0.4, litresPer100KmEmpty: 12, litresPer100KmLoaded: 16, baseFareNgn: 12_000, operatingPerKmNgn: 150, minimumFareNgn: 22_000, averageSpeedKmh: 55 },
  light: { label: 'Light truck', capacityTons: 6, capacityM3: 20, fuel: 'DIESEL', driverPayScale: 0.6, litresPer100KmEmpty: 16, litresPer100KmLoaded: 20, baseFareNgn: 20_000, operatingPerKmNgn: 220, minimumFareNgn: 40_000, averageSpeedKmh: 50 },
  refrigerat: { label: 'Refrigerated truck', capacityTons: 12, capacityM3: 38, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 26, litresPer100KmLoaded: 34, baseFareNgn: 50_000, operatingPerKmNgn: 380, minimumFareNgn: 100_000, averageSpeedKmh: 45 },
  box: { label: 'Box truck', capacityTons: 15, capacityM3: 45, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 22, litresPer100KmLoaded: 28, baseFareNgn: 35_000, operatingPerKmNgn: 300, minimumFareNgn: 70_000, averageSpeedKmh: 45 },
  flatbed: { label: 'Flatbed', capacityTons: 30, capacityM3: 55, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 30, litresPer100KmLoaded: 38, baseFareNgn: 50_000, operatingPerKmNgn: 380, minimumFareNgn: 100_000, averageSpeedKmh: 45 },
  tipper: { label: 'Tipper', capacityTons: 30, capacityM3: 18, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 30, litresPer100KmLoaded: 40, baseFareNgn: 50_000, operatingPerKmNgn: 400, minimumFareNgn: 100_000, averageSpeedKmh: 40 },
  tanker: { label: 'Tanker', capacityTons: 33, capacityM3: 38, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 30, litresPer100KmLoaded: 40, baseFareNgn: 60_000, operatingPerKmNgn: 420, minimumFareNgn: 120_000, averageSpeedKmh: 40 },
  container: { label: 'Container trailer', capacityTons: 30, capacityM3: 67, fuel: 'DIESEL', driverPayScale: 1.15, litresPer100KmEmpty: 32, litresPer100KmLoaded: 40, baseFareNgn: 60_000, operatingPerKmNgn: 420, minimumFareNgn: 120_000, averageSpeedKmh: 40 },
  lowbed: { label: 'Lowbed trailer', capacityTons: 45, capacityM3: 30, fuel: 'DIESEL', driverPayScale: 1.15, litresPer100KmEmpty: 35, litresPer100KmLoaded: 45, baseFareNgn: 90_000, operatingPerKmNgn: 500, minimumFareNgn: 180_000, averageSpeedKmh: 35 },
  articulated: { label: 'Articulated trailer', capacityTons: 40, capacityM3: 90, fuel: 'DIESEL', driverPayScale: 1.15, litresPer100KmEmpty: 32, litresPer100KmLoaded: 42, baseFareNgn: 70_000, operatingPerKmNgn: 450, minimumFareNgn: 140_000, averageSpeedKmh: 40 },
  trailer: { label: 'Trailer', capacityTons: 35, capacityM3: 70, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 32, litresPer100KmLoaded: 40, baseFareNgn: 60_000, operatingPerKmNgn: 420, minimumFareNgn: 120_000, averageSpeedKmh: 40 },
  truck: { label: 'Standard truck', capacityTons: 20, capacityM3: 40, fuel: 'DIESEL', driverPayScale: 1, litresPer100KmEmpty: 24, litresPer100KmLoaded: 30, baseFareNgn: 35_000, operatingPerKmNgn: 320, minimumFareNgn: 70_000, averageSpeedKmh: 45 },
};

const ADMIN_TUNED_KEYS = new Set(['flatbed', 'box', 'tipper', 'tanker', 'truck']);

@Injectable()
export class MapsProviderService {
  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly rateLimit: RateLimitService,
  ) {}

  status() {
    const configured = Boolean(this.config.get<string>('GOOGLE_MAPS_API_KEY'));
    return {
      provider: configured ? 'google' : 'mock',
      mode: configured ? 'configured' : 'mock',
      realRoutingEnabled: configured,
      requiredEnv: ['GOOGLE_MAPS_API_KEY'],
      endpoints: [
        'GET /v1/maps/places?query=...',
        'GET /v1/maps/geocode?address=...',
        'POST /v1/maps/route-estimate',
      ],
    };
  }

  // These three methods proxy paid Google Maps calls behind session auth only - with no
  // per-caller ceiling, a single compromised or scripted account could run up real,
  // unbounded Google Cloud billing. Rate-limited per actor (falls back to a shared
  // anonymous bucket only if no id is supplied, which callers should avoid).
  async places(query = '', actorId = 'anonymous') {
    await this.rateLimit.assertAllowed(`maps-places:${actorId}`, { limit: 60, windowMs: 5 * 60 * 1000, label: 'Location search' });
    const key = this.config.get<string>('GOOGLE_MAPS_API_KEY');
    let providerError: string | undefined;
    if (key && query.trim().length >= 2) {
      const google = await this.googlePlaces(query.trim(), key);
      if (google.value.length) return { provider: 'google', results: google.value };
      // Google answered with no match: say so, rather than offering unrelated sample places.
      if (!google.error) return { provider: 'google', results: [] };
      providerError = google.error;
    }

    if (this.osmFallbackEnabled() && query.trim().length >= 2) {
      const osm = await this.osmPlaces(query.trim());
      if (osm.value.length) return { provider: 'openstreetmap', results: osm.value, ...(providerError ? { providerError } : {}) };
      if (osm.error) providerError = [providerError, osm.error].filter(Boolean).join('; ');
    }

    const normalized = query.trim().toLowerCase();
    const results = normalized
      ? PREVIEW_PLACES.filter((place) =>
          `${place.label} ${place.address} ${place.city} ${place.state}`.toLowerCase().includes(normalized),
        )
      : PREVIEW_PLACES;

    return { provider: 'mock', results: results.slice(0, 8), ...(providerError ? { providerError } : {}) };
  }

  async geocode(address = '', actorId = 'anonymous') {
    await this.rateLimit.assertAllowed(`maps-geocode:${actorId}`, { limit: 30, windowMs: 5 * 60 * 1000, label: 'Address lookup' });
    const coordinates = this.parseCoordinates(address);
    const key = this.config.get<string>('GOOGLE_MAPS_API_KEY');
    let providerError: string | undefined;
    if (key && address.trim().length >= 2) {
      const google = coordinates
        ? await this.googleReverseGeocode(coordinates.latitude, coordinates.longitude, key)
        : await this.googleGeocode(address, key);
      if (google.value) return { provider: 'google', result: google.value };
      providerError = google.error;
    }

    if (this.osmFallbackEnabled() && address.trim().length >= 2) {
      const osm = coordinates
        ? await this.osmReverse(coordinates.latitude, coordinates.longitude)
        : await this.osmPlaces(address.trim(), 1).then((lookup) => ({ value: lookup.value[0] ?? null, error: lookup.error }));
      if (osm.value) return { provider: 'openstreetmap', result: osm.value, ...(providerError ? { providerError } : {}) };
      if (osm.error) providerError = [providerError, osm.error].filter(Boolean).join('; ');
    }

    if (coordinates) {
      const formatted = `${coordinates.latitude.toFixed(5)}, ${coordinates.longitude.toFixed(5)}`;
      return {
        provider: 'coordinate',
        result: {
          id: `current-${formatted}`,
          label: 'Current location',
          address: `Current GPS location - ${formatted}`,
          city: '',
          state: '',
          latitude: coordinates.latitude,
          longitude: coordinates.longitude,
          provider: 'coordinate',
        },
        ...(providerError ? { providerError } : {}),
      };
    }

    const normalized = address.trim().toLowerCase();
    // Only a sample place that actually matches. This used to fall back to the first sample
    // (Lekki Phase 1), so any address Google could not resolve was pinned in Lekki.
    const result = normalized
      ? PREVIEW_PLACES.find((place) => `${place.label} ${place.address}`.toLowerCase().includes(normalized)) ?? null
      : null;

    return { provider: result ? 'mock' : 'none', result, ...(providerError ? { providerError } : {}) };
  }

  async routeEstimate(input: RouteEstimateInput, actorId = 'anonymous'): Promise<RouteQuote> {
    await this.rateLimit.assertAllowed(`maps-route-estimate:${actorId}`, { limit: 20, windowMs: 5 * 60 * 1000, label: 'Route pricing' });
    this.assertQuoteInput(input);
    const adjustments = await this.pricingAdjustments();
    const normalizedInput = this.normalizeQuoteInput(input);
    const { originLatitude, originLongitude, destinationLatitude, destinationLongitude } = normalizedInput;
    const googleKey = this.config.get<string>('GOOGLE_MAPS_API_KEY');
    const liveRoute = googleKey
      ? await this.googleRoute(originLatitude, originLongitude, destinationLatitude, destinationLongitude, googleKey).catch(() => null)
      : null;
    const osmRoute = !liveRoute && this.osmFallbackEnabled()
      ? await this.osmRoute(originLatitude, originLongitude, destinationLatitude, destinationLongitude)
      : null;
    const roadRoute = liveRoute ?? osmRoute;
    const straightKm = this.distanceKm(originLatitude, originLongitude, destinationLatitude, destinationLongitude);
    // The real distance, however short: a few hundred metres is priced on those metres (the
    // class minimum fare still applies). Same place was refused above.
    const distanceKm = Math.max(0.1, roadRoute?.distanceKm ?? straightKm * ROAD_FACTOR);
    const profile = this.truckProfile(normalizedInput.truckType, adjustments);
    const safeWeight = normalizedInput.weightTons;
    const safeVolume = normalizedInput.volumeM3;
    // THE LOAD MUST FIT. Size (from the item count and packaging, or the customer's space
    // estimate) against the truck's load space; weight, when known, against what it may carry.
    if (safeVolume > profile.capacityM3) {
      throw new BadRequestException(`This load takes about ${Number(safeVolume.toFixed(1))} cubic metres, more than a ${profile.label} holds (${profile.capacityM3}). Choose a larger truck or move fewer items.`);
    }
    if (safeWeight > profile.capacityTons) {
      throw new BadRequestException(`${profile.label} carries up to ${profile.capacityTons} tons. Choose a larger truck or reduce the load.`);
    }
    // SIZE, NOT WEIGHT, SETS THE PRICE. Most loads in Nigeria are not weighed: customers count
    // bags, cartons or pallets. No size given = the customer has the whole truck.
    const weightUtilization = safeWeight / profile.capacityTons;
    const spaceGiven = safeVolume > 0;
    const spaceShare = spaceGiven ? safeVolume / profile.capacityM3 : 1;
    // How hard the engine works: the fuller of space and (known) weight.
    const loadFactor = Math.min(1, Math.max(spaceShare, weightUtilization));
    const minimumSpaceShare = Math.min(100, Math.max(10, adjustments.pricingMinimumSpaceSharePercent)) / 100;
    const chargedSpaceShare = Math.max(minimumSpaceShare, spaceShare);

    // TRIP TIME, for the estimate only. Live routes give car times; a loaded truck is never
    // faster than its own pace. Trips over a day's driving stop overnight. Neither traffic nor
    // night driving changes the price (owner decision 14 Dec 2026): it is fixed by the route's
    // distance, and drivers raise trip problems with admin or through a dispute.
    const paceHours = distanceKm / profile.averageSpeedKmh;
    const routeHours = roadRoute ? roadRoute.durationMinutes / 60 : 0;
    const tripHours = Math.max(paceHours, routeHours);
    const overnightStops = Math.max(0, Math.ceil(tripHours / DRIVING_HOURS_PER_DAY) - 1);
    const durationMinutes = Math.max(5, Math.round(tripHours * 60));

    // What the whole trip costs the truck: base fare (getting to the pickup; loading and
    // offloading are the driver's job and included) + fuel at today's pump price (more the
    // fuller the truck, plus the empty share of the drive back) + running costs per km.
    const distancePricing = this.distancePricing(distanceKm);
    const fuelPriceNgn = profile.fuel === 'PETROL' ? adjustments.pricingPetrolPriceNgn : adjustments.pricingDieselPriceNgn;
    const litresPer100Km = profile.litresPer100KmEmpty + (profile.litresPer100KmLoaded - profile.litresPer100KmEmpty) * loadFactor;
    const emptyReturnShare = Math.min(100, Math.max(0, adjustments.pricingEmptyReturnPercent)) / 100;
    const fuelLitres = (distanceKm * litresPer100Km) / 100 + (distanceKm * emptyReturnShare * profile.litresPer100KmEmpty) / 100;
    const fuelCostNgn = Math.round(fuelLitres * fuelPriceNgn);
    const operatingNgn = Math.round(distanceKm * profile.operatingPerKmNgn * distancePricing.multiplier);
    const tollAllowanceNgn = adjustments.pricingTollAllowanceNgn;
    // A part load pays its charged share of the truck's trip; tolls are per trip and paid in full.
    const baseFareShareNgn = Math.round(profile.baseFareNgn * chargedSpaceShare);
    const linehaulShareNgn = Math.round((fuelCostNgn + operatingNgn) * chargedSpaceShare);
    const preSurgeSubtotalNgn = baseFareShareNgn + linehaulShareNgn + tollAllowanceNgn;
    const demandSurgeNgn = Math.round(preSurgeSubtotalNgn * (adjustments.pricingDemandSurgePercent / 100));
    const tripCostNgn = preSurgeSubtotalNgn + demandSurgeNgn;
    // The carrier never gets less than the class minimum fare, nor less than the trip's fuel and
    // tolls: the truck makes the whole journey for this one load. Trako's commission is added
    // on top; the customer sees one total.
    const carrierFloorNgn = Math.max(profile.minimumFareNgn, fuelCostNgn + tollAllowanceNgn);
    const carrierNgn = Math.max(carrierFloorNgn, tripCostNgn);
    const minimumFareAdjustmentNgn = carrierNgn - tripCostNgn;
    const commissionPercent = Math.min(30, Math.max(0, adjustments.fee));
    const commissionNgn = Math.round(carrierNgn * (commissionPercent / 100));
    const quotedPriceKobo = (carrierNgn + commissionNgn) * 100;
    // A hired driver's pay when the truck belongs to someone else, who gets the rest of the
    // carrier amount (fuel, truck costs): trip allowance + per km. Never more than the carrier
    // amount minus fuel, so the owner always gets the fuel money back. A driver on their own
    // truck gets the whole amount.
    const hiredDriverPayNgn = Math.max(0, Math.min(
      Math.round((adjustments.pricingDriverTripAllowanceNgn + distanceKm * adjustments.pricingDriverPayPerKmNgn) * profile.driverPayScale),
      carrierNgn - fuelCostNgn,
    ));
    const roundedDistanceKm = Number(distanceKm.toFixed(1));

    const quote: RouteQuoteCore = {
      provider: liveRoute ? 'google' : osmRoute ? 'openstreetmap' : 'coordinate',
      distanceKm: roundedDistanceKm,
      durationMinutes,
      quotedPriceKobo,
      currency: 'NGN',
      pricingMode: roadRoute ? 'live_road_route' : 'coordinate_estimate',
      pricingVersion: PRICING_VERSION,
      quoteValidMinutes: adjustments.pricingQuoteValidityMinutes,
      pricingBreakdown: {
        carrierCostKobo: carrierNgn * 100,
        commissionKobo: commissionNgn * 100,
        commissionRate: commissionPercent / 100,
        hiredDriverPayKobo: hiredDriverPayNgn * 100,
        fuelType: profile.fuel,
        fuelLitres: Number(fuelLitres.toFixed(1)),
        fuelPricePerLitreNgn: fuelPriceNgn,
        fuelCostKobo: fuelCostNgn * 100,
        operatingCostKobo: operatingNgn * 100,
        emptyReturnRate: emptyReturnShare,
        minimumFareAdjustmentKobo: minimumFareAdjustmentNgn * 100,
        baseFareKobo: baseFareShareNgn * 100,
        linehaulKobo: linehaulShareNgn * 100,
        escrowFeeKobo: commissionNgn * 100,
        fuelSurchargeKobo: 0,
        tollAllowanceKobo: tollAllowanceNgn * 100,
        demandSurgeKobo: demandSurgeNgn * 100,
        // Estimate only: neither changes the price.
        tripHours: Number(tripHours.toFixed(2)),
        overnightStops,
        operatingPerKmKobo: profile.operatingPerKmNgn * 100,
        roadFactor: roadRoute ? 1 : ROAD_FACTOR,
        routeSource: liveRoute ? 'google_routes' : osmRoute ? 'osrm_road_route' : 'coordinate_factor',
        averageSpeedKmh: profile.averageSpeedKmh,
        weightTons: safeWeight,
        truckMultiplier: 1,
        truckType: profile.label,
        truckCapacityTons: profile.capacityTons,
        truckCapacityM3: profile.capacityM3,
        volumeM3: safeVolume,
        pricingBasis: 'load_size',
        spaceSource: spaceGiven ? 'customer_estimate' : 'full_truck',
        spaceShare: Number(spaceShare.toFixed(3)),
        chargedSpaceShare: Number(chargedSpaceShare.toFixed(3)),
        minimumSpaceShare,
        loadFactor: Number(loadFactor.toFixed(3)),
        // Only checked against capacity and used for fuel when it is the fuller measure.
        weightUtilization: Number(weightUtilization.toFixed(3)),
        distanceBand: distancePricing.band,
        distanceMultiplier: distancePricing.multiplier,
        serviceFeeRate: commissionPercent / 100,
        demandSurgeRate: adjustments.pricingDemandSurgePercent / 100,
      },
    };
    const quoteExpiresAt = new Date(Date.now() + adjustments.pricingQuoteValidityMinutes * 60_000).toISOString();
    return {
      ...quote,
      quoteExpiresAt,
      quoteToken: this.signQuote({ input: normalizedInput, quote, expiresAt: quoteExpiresAt }),
    };
  }

  verifyQuoteToken(token: string, input: RouteEstimateInput): RouteQuote {
    this.assertQuoteInput(input);
    const [encodedPayload, suppliedSignature] = token.split('.');
    if (!encodedPayload || !suppliedSignature) throw new BadRequestException('This quote is invalid. Request a new quote.');
    const expectedSignature = this.quoteSignature(encodedPayload);
    const supplied = Buffer.from(suppliedSignature, 'base64url');
    const expected = Buffer.from(expectedSignature, 'base64url');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new BadRequestException('This quote is invalid. Request a new quote.');
    }
    let payload: SignedQuotePayload;
    try {
      payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as SignedQuotePayload;
    } catch {
      throw new BadRequestException('This quote is invalid. Request a new quote.');
    }
    if (!payload.expiresAt || new Date(payload.expiresAt).getTime() <= Date.now()) {
      throw new BadRequestException('This quote has expired. Request a new quote.');
    }
    if (JSON.stringify(payload.input) !== JSON.stringify(this.normalizeQuoteInput(input))) {
      throw new BadRequestException('Shipment details changed after the quote. Request a new quote.');
    }
    if (!payload.quote || !Number.isFinite(payload.quote.quotedPriceKobo) || payload.quote.quotedPriceKobo <= 0) {
      throw new BadRequestException('This quote is invalid. Request a new quote.');
    }
    return { ...payload.quote, quoteExpiresAt: payload.expiresAt, quoteToken: token };
  }

  // A booking's item count must match the size it was quoted for. The app works the size out
  // from the count ("400 bags (50 kg)" is 28 m³), but a request could book the count on a
  // smaller, cheaper share of the truck, or on a truck it does not fit or overloads.
  // Loose cargo ("1 truckload", sand, machinery) has no count to check.
  assertCountedLoad(quantity: string | null | undefined, input: RouteEstimateInput) {
    const counted = countedLoad(quantity);
    if (!counted) return;
    const profile = this.truckProfile(input.truckType, {});
    const items = `${counted.count.toLocaleString('en-NG')} ${counted.plural}`;
    const declaredVolume = Number(input.volumeM3) || 0;
    const declaredWeight = Number(input.weightTons) || 0;
    if (counted.volumeM3 > profile.capacityM3) {
      throw new BadRequestException(`${items} take about ${Number(counted.volumeM3.toFixed(1))} cubic metres, more than a ${profile.label} holds (${profile.capacityM3}). Choose a larger truck or move fewer items.`);
    }
    if (!(declaredWeight > 0) && counted.weightTons > profile.capacityTons) {
      throw new BadRequestException(`${items} weigh about ${Number(counted.weightTons.toFixed(1))} tons; a ${profile.label} carries up to ${profile.capacityTons}. Choose a larger truck or move fewer items.`);
    }
    // The app rounds the size to 0.1 m³, so allow that much.
    if (declaredVolume > 0 && declaredVolume + 0.06 < counted.volumeM3) {
      throw new BadRequestException(`${items} take about ${Number(counted.volumeM3.toFixed(1))} cubic metres, more than the ${declaredVolume} in this quote. Request a new quote for the full load.`);
    }
  }

  // Refuses a quote that cannot be a real trip, before anything is priced: a missing or
  // impossible location, a place outside Nigeria, the same place twice, or a negative size.
  // (Missing coordinates used to be priced as Lagos to Abuja.)
  private assertQuoteInput(input: RouteEstimateInput) {
    const points = [
      ['pickup', input.originLatitude, input.originLongitude],
      ['destination', input.destinationLatitude, input.destinationLongitude],
    ] as const;
    for (const [name, latitude, longitude] of points) {
      if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        throw new BadRequestException(`Choose the ${name} on the map or from the search list, so the route can be measured.`);
      }
      if (latitude < NIGERIA_BOUNDS.low.latitude || latitude > NIGERIA_BOUNDS.high.latitude
        || longitude < NIGERIA_BOUNDS.low.longitude || longitude > NIGERIA_BOUNDS.high.longitude) {
        throw new BadRequestException(`The ${name} is outside Nigeria. Trako carries loads within Nigeria only.`);
      }
    }
    const apartMetres = this.distanceKm(
      input.originLatitude as number, input.originLongitude as number,
      input.destinationLatitude as number, input.destinationLongitude as number,
    ) * 1000;
    if (apartMetres < SAME_PLACE_METRES) {
      throw new BadRequestException('The pickup and destination are the same place, so there is no trip to price. Choose where the load is going.');
    }
    for (const [label, value] of [['weight', input.weightTons], ['size', input.volumeM3]] as const) {
      if (typeof value === 'number' && Number.isFinite(value) && value < 0) {
        throw new BadRequestException(`The cargo ${label} cannot be negative.`);
      }
    }
  }

  private normalizeQuoteInput(input: RouteEstimateInput): NormalizedQuoteInput {
    // Coordinates are checked by assertQuoteInput first; there is no default location.
    const normalizeCoordinate = (value: number | undefined) => Number(Number(value).toFixed(6));
    const weight = Number.isFinite(input.weightTons) && Number(input.weightTons) > 0 ? Number(input.weightTons) : 0;
    const volume = Number.isFinite(input.volumeM3) && Number(input.volumeM3) > 0 ? Number(input.volumeM3) : 0;
    return {
      originLatitude: normalizeCoordinate(input.originLatitude),
      originLongitude: normalizeCoordinate(input.originLongitude),
      destinationLatitude: normalizeCoordinate(input.destinationLatitude),
      destinationLongitude: normalizeCoordinate(input.destinationLongitude),
      truckType: String(input.truckType ?? 'truck').trim().toLowerCase(),
      weightTons: Number(weight.toFixed(3)),
      volumeM3: Number(volume.toFixed(3)),
    };
  }

  private signQuote(payload: SignedQuotePayload) {
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${encodedPayload}.${this.quoteSignature(encodedPayload)}`;
  }

  private quoteSignature(encodedPayload: string) {
    // 'JWT_SECRET' here was never a real configured variable anywhere in this codebase
    // (the actual one is JWT_ACCESS_SECRET) - so in any environment without a dedicated
    // QUOTE_SIGNING_SECRET, this always fell through to the hardcoded fallback string,
    // which is sitting in plaintext in the public repo. That defeats the entire point of
    // signing: anyone reading the source could compute a valid signature for a tampered
    // quote (e.g. an artificially low price) themselves. Falling back to the real,
    // already-required JWT_ACCESS_SECRET keeps this genuinely unguessable even before a
    // dedicated QUOTE_SIGNING_SECRET is provisioned.
    const secret = this.config.get<string>('QUOTE_SIGNING_SECRET')
      ?? this.config.get<string>('JWT_ACCESS_SECRET')
      ?? 'tracko-development-quote-secret';
    return createHmac('sha256', secret).update(encodedPayload).digest('base64url');
  }

  private async pricingAdjustments() {
    const keys = Object.keys(PRICING_SETTING_DEFAULTS);
    const rows = await this.prisma.platformSetting.findMany({
      where: { key: { in: keys } },
      select: { key: true, value: true },
    }).catch(() => []);
    const configured = new Map(rows.map((row) => [row.key, Number(row.value)]));
    return Object.fromEntries(
      Object.entries(PRICING_SETTING_DEFAULTS).map(([key, fallback]) => {
        const value = configured.get(key);
        return [key, Number.isFinite(value) ? value : fallback];
      }),
    ) as Record<string, number>;
  }

  private async googleRoute(
    originLatitude: number,
    originLongitude: number,
    destinationLatitude: number,
    destinationLongitude: number,
    key: string,
  ) {
    const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: originLatitude, longitude: originLongitude } } },
        destination: { location: { latLng: { latitude: destinationLatitude, longitude: destinationLongitude } } },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
        computeAlternativeRoutes: false,
        languageCode: 'en-NG',
        units: 'METRIC',
      }),
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as {
      routes?: Array<{ distanceMeters?: number; duration?: string; polyline?: { encodedPolyline?: string } }>;
    };
    const route = payload.routes?.[0];
    const distanceMeters = Number(route?.distanceMeters);
    const durationSeconds = Number.parseFloat(String(route?.duration ?? '').replace(/s$/, ''));
    if (!Number.isFinite(distanceMeters) || distanceMeters <= 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
      return null;
    }
    return {
      distanceKm: Number((distanceMeters / 1000).toFixed(1)),
      durationMinutes: Math.max(1, Math.round(durationSeconds / 60)),
      encodedPolyline: route?.polyline?.encodedPolyline || null,
    };
  }

  // The road route between two points as a Google encoded polyline, for drawing the
  // planned route on trip maps. Null when Maps is not configured or Google has no route.
  async roadRoute(origin: { latitude: number; longitude: number }, destination: { latitude: number; longitude: number }) {
    const key = this.config.get<string>('GOOGLE_MAPS_API_KEY');
    const google = key
      ? await this.googleRoute(origin.latitude, origin.longitude, destination.latitude, destination.longitude, key).catch(() => null)
      : null;
    // OSRM's polyline uses the same encoding (precision 5) as Google's, so trip maps draw it as is.
    const route = google?.encodedPolyline || !this.osmFallbackEnabled()
      ? google
      : await this.osmRoute(origin.latitude, origin.longitude, destination.latitude, destination.longitude, true);
    if (!route?.encodedPolyline) return null;
    return { encodedPolyline: route.encodedPolyline, distanceKm: route.distanceKm, durationMinutes: route.durationMinutes };
  }

  private truckProfile(truckType: string | undefined, adjustments: Record<string, number>) {
    const normalizedTruckType = (truckType ?? '').toLowerCase();
    const key = Object.keys(TRUCK_PRICING).find((candidate) => normalizedTruckType.includes(candidate)) ?? 'truck';
    const defaults = TRUCK_PRICING[key];
    // Only the five carded classes are admin-tunable; everything else uses its fixed rate.
    if (!ADMIN_TUNED_KEYS.has(key)) return { ...defaults };
    const prefix = key === 'truck' ? 'Standard' : key.charAt(0).toUpperCase() + key.slice(1);
    return {
      ...defaults,
      baseFareNgn: adjustments[`pricing${prefix}BaseFareNgn`] ?? defaults.baseFareNgn,
      operatingPerKmNgn: adjustments[`pricing${prefix}OperatingPerKmNgn`] ?? defaults.operatingPerKmNgn,
      minimumFareNgn: adjustments[`pricing${prefix}MinimumFareNgn`] ?? defaults.minimumFareNgn,
    };
  }

  private distancePricing(distanceKm: number) {
    // Short local runs carry a handling premium; regional trips are the reference
    // rate; long haul tapers smoothly toward 0.8x by ~1500 km (fuel and driver
    // cost per km fall the longer the trip), instead of one flat long-haul step.
    if (distanceKm <= 60) return { band: 'LOCAL', multiplier: 1.15 };
    if (distanceKm <= 200) return { band: 'REGIONAL', multiplier: 1 };
    const taper = Math.min(1, (distanceKm - 200) / 1300);
    return { band: 'LONG_HAUL', multiplier: Number((1 - 0.2 * taper).toFixed(3)) };
  }

  private async googlePlaces(query: string, key: string): Promise<GoogleLookup<PlaceSuggestion[]>> {
    const errors: string[] = [];
    // Places API (New). Google no longer lets new projects enable the legacy Places API,
    // so this is the one most keys can use; the legacy Text Search stays as a fallback.
    try {
      const response = await fetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': key,
          'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location',
        },
        body: JSON.stringify({
          textQuery: query,
          regionCode: 'NG',
          languageCode: 'en',
          pageSize: 8,
          locationRestriction: { rectangle: NIGERIA_BOUNDS },
        }),
        signal: AbortSignal.timeout(5000),
      });
      const payload = (await response.json().catch(() => null)) as {
        places?: Array<{ id: string; displayName?: { text?: string }; formattedAddress?: string; location?: { latitude?: number; longitude?: number } }>;
        error?: { message?: string; status?: string };
      } | null;
      if (response.ok) {
        const places = (payload?.places ?? [])
          .filter((place) => Number.isFinite(place.location?.latitude) && Number.isFinite(place.location?.longitude))
          .map((place) => ({
            id: place.id,
            label: place.displayName?.text || place.formattedAddress || query,
            address: place.formattedAddress ?? '',
            city: this.cityFromAddress(place.formattedAddress ?? ''),
            state: '',
            latitude: place.location!.latitude as number,
            longitude: place.location!.longitude as number,
            provider: 'google',
          }));
        return { value: places };
      }
      errors.push(`Places API (New): ${payload?.error?.message ?? `HTTP ${response.status}`}`);
    } catch (error) {
      errors.push(`Places API (New): ${describeError(error)}`);
    }

    try {
      const url = new URL('https://maps.googleapis.com/maps/api/place/textsearch/json');
      url.searchParams.set('query', `${query}, Nigeria`);
      url.searchParams.set('region', 'ng');
      url.searchParams.set('key', key);
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const payload = (await response.json()) as {
        status?: string;
        error_message?: string;
        results?: Array<{ place_id: string; name: string; formatted_address: string; geometry?: { location?: { lat: number; lng: number } } }>;
      };
      if (payload.status === 'OK' || payload.status === 'ZERO_RESULTS') {
        return {
          value: (payload.results ?? [])
            .filter((item) => Number.isFinite(item.geometry?.location?.lat) && Number.isFinite(item.geometry?.location?.lng))
            .slice(0, 8)
            .map((item) => ({
              id: item.place_id,
              label: item.name,
              address: item.formatted_address,
              city: this.cityFromAddress(item.formatted_address),
              state: '',
              latitude: item.geometry!.location!.lat,
              longitude: item.geometry!.location!.lng,
              provider: 'google',
            })),
        };
      }
      errors.push(`Places API (legacy): ${[payload.status, payload.error_message].filter(Boolean).join(' - ') || `HTTP ${response.status}`}`);
    } catch (error) {
      errors.push(`Places API (legacy): ${describeError(error)}`);
    }
    return { value: [], error: errors.join('; ') };
  }

  private async googleGeocode(address: string, key: string): Promise<GoogleLookup<PlaceSuggestion | null>> {
    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('address', `${address}, Nigeria`);
    url.searchParams.set('region', 'ng');
    url.searchParams.set('key', key);
    return this.geocodeRequest(url);
  }

  private async googleReverseGeocode(latitude: number, longitude: number, key: string): Promise<GoogleLookup<PlaceSuggestion | null>> {
    const url = new URL('https://maps.googleapis.com/maps/api/geocode/json');
    url.searchParams.set('latlng', `${latitude},${longitude}`);
    url.searchParams.set('result_type', 'street_address|route|premise|sublocality|locality');
    url.searchParams.set('key', key);
    const lookup = await this.geocodeRequest(url);
    // Keep the exact point the person chose; Google's answer only names it.
    return lookup.value ? { value: { ...lookup.value, latitude, longitude } } : lookup;
  }

  private async geocodeRequest(url: URL): Promise<GoogleLookup<PlaceSuggestion | null>> {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const payload = (await response.json()) as {
        status?: string;
        error_message?: string;
        results?: Array<{ place_id: string; formatted_address: string; geometry?: { location?: { lat: number; lng: number } } }>;
      };
      const result = payload.results?.[0];
      const lat = result?.geometry?.location?.lat;
      const lng = result?.geometry?.location?.lng;
      if (payload.status === 'OK' && result && Number.isFinite(lat) && Number.isFinite(lng)) {
        return {
          value: {
            id: result.place_id,
            label: this.cityFromAddress(result.formatted_address),
            address: result.formatted_address,
            city: this.cityFromAddress(result.formatted_address),
            state: '',
            latitude: lat as number,
            longitude: lng as number,
            provider: 'google',
          },
        };
      }
      if (payload.status === 'ZERO_RESULTS') return { value: null };
      return { value: null, error: `Geocoding API: ${[payload.status, payload.error_message].filter(Boolean).join(' - ') || `HTTP ${response.status}`}` };
    } catch (error) {
      return { value: null, error: `Geocoding API: ${describeError(error)}` };
    }
  }

  private osmFallbackEnabled() {
    return this.config.get<string>('MAPS_OSM_FALLBACK') !== 'false';
  }

  private fromPhoton(feature: PhotonFeature): PlaceSuggestion | null {
    const props = feature.properties ?? {};
    const [longitude, latitude] = feature.geometry?.coordinates ?? [];
    if (typeof latitude !== 'number' || typeof longitude !== 'number' || !Number.isFinite(latitude) || !Number.isFinite(longitude) || (props.countrycode && props.countrycode !== 'NG')) return null;
    const street = [props.housenumber, props.street].filter(Boolean).join(' ');
    const city = props.city ?? props.county ?? props.district ?? '';
    const label = props.name ?? (street || city || 'Address');
    const parts = [label === street ? null : street, props.district && props.district !== city ? props.district : null, city, props.state, 'Nigeria']
      .filter((part): part is string => Boolean(part) && part !== label);
    return {
      id: `osm-${props.osm_type ?? 'X'}${props.osm_id ?? `${latitude.toFixed(5)},${longitude.toFixed(5)}`}`,
      label,
      address: [label, ...parts].join(', '),
      city,
      state: props.state ?? '',
      latitude,
      longitude,
      provider: 'openstreetmap',
    };
  }

  private async osmPlaces(query: string, limit = 8): Promise<GoogleLookup<PlaceSuggestion[]>> {
    try {
      const url = new URL(`${PHOTON_URL}/api/`);
      url.searchParams.set('q', query);
      url.searchParams.set('limit', String(limit + 4));
      url.searchParams.set('lang', 'en');
      const { low, high } = NIGERIA_BOUNDS;
      url.searchParams.set('bbox', `${low.longitude},${low.latitude},${high.longitude},${high.latitude}`);
      const response = await fetch(url, { headers: OSM_HEADERS, signal: AbortSignal.timeout(5000) });
      if (!response.ok) return { value: [], error: `OpenStreetMap search: HTTP ${response.status}` };
      const payload = (await response.json()) as { features?: PhotonFeature[] };
      const seen = new Set<string>();
      const places = (payload.features ?? [])
        .map((feature) => this.fromPhoton(feature))
        .filter((place): place is PlaceSuggestion => {
          if (!place || seen.has(place.address)) return false;
          seen.add(place.address);
          return true;
        });
      return { value: places.slice(0, limit) };
    } catch (error) {
      return { value: [], error: `OpenStreetMap search: ${describeError(error)}` };
    }
  }

  private async osmReverse(latitude: number, longitude: number): Promise<GoogleLookup<PlaceSuggestion | null>> {
    try {
      const url = new URL(`${PHOTON_URL}/reverse`);
      url.searchParams.set('lat', String(latitude));
      url.searchParams.set('lon', String(longitude));
      url.searchParams.set('lang', 'en');
      const response = await fetch(url, { headers: OSM_HEADERS, signal: AbortSignal.timeout(5000) });
      if (!response.ok) return { value: null, error: `OpenStreetMap lookup: HTTP ${response.status}` };
      const payload = (await response.json()) as { features?: PhotonFeature[] };
      const place = payload.features?.[0] ? this.fromPhoton(payload.features[0]) : null;
      // Keep the exact point the person chose; the lookup only names it.
      return { value: place ? { ...place, latitude, longitude } : null };
    } catch (error) {
      return { value: null, error: `OpenStreetMap lookup: ${describeError(error)}` };
    }
  }

  private async osmRoute(lat1: number, lon1: number, lat2: number, lon2: number, withPolyline = false) {
    try {
      const overview = withPolyline ? 'overview=full&geometries=polyline' : 'overview=false';
      const url = `${OSRM_URL}/route/v1/driving/${lon1},${lat1};${lon2},${lat2}?${overview}`;
      const response = await fetch(url, { headers: OSM_HEADERS, signal: AbortSignal.timeout(6000) });
      if (!response.ok) return null;
      const payload = (await response.json()) as { code?: string; routes?: Array<{ distance?: number; duration?: number; geometry?: string }> };
      const route = payload.routes?.[0];
      if (payload.code !== 'Ok' || !route || !Number.isFinite(route.distance) || !Number.isFinite(route.duration)) return null;
      return {
        distanceKm: Number(Math.max(1, (route.distance as number) / 1000).toFixed(1)),
        // OSRM assumes car speeds; loaded trucks are slower, so allow 30% more time.
        durationMinutes: Math.max(1, Math.round(((route.duration as number) / 60) * 1.3)),
        encodedPolyline: typeof route.geometry === 'string' ? route.geometry : null,
      };
    } catch {
      return null;
    }
  }

  private parseCoordinates(value: string) {
    const match = value.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const latitude = Number(match[1]);
    const longitude = Number(match[2]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return null;
    }
    return { latitude, longitude };
  }

  private cityFromAddress(address: string) {
    return address.split(',').map((part) => part.trim()).filter(Boolean)[0] ?? 'Address';
  }

  private distanceKm(lat1: number, lon1: number, lat2: number, lon2: number) {
    const earthKm = 6371;
    const dLat = this.toRadians(lat2 - lat1);
    const dLon = this.toRadians(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(this.toRadians(lat1)) * Math.cos(this.toRadians(lat2)) * Math.sin(dLon / 2) ** 2;
    return earthKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  private toRadians(value: number) {
    return (value * Math.PI) / 180;
  }
}
