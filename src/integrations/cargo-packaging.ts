// Packaging customers count their cargo in, with the truck space and typical weight of one item.
// Must match the app's src/constants/cargo-packaging.ts: the app turns "400 bags (50 kg)" into
// 28 m³ for the quote, and the API checks the booked item count against the quoted size so a
// count cannot be booked on a smaller (cheaper) share of the truck, or onto a truck it overloads.

type PackagingUnit = { key: string; plural: string; spaceM3: number | null; kgEach: number | null };

export const PACKAGING_UNITS: PackagingUnit[] = [
  { key: 'bag50', plural: 'bags (50 kg)', spaceM3: 0.07, kgEach: 50 },
  { key: 'bag100', plural: 'bags (100 kg)', spaceM3: 0.14, kgEach: 100 },
  { key: 'bag25', plural: 'small bags (25 kg)', spaceM3: 0.035, kgEach: 25 },
  { key: 'cement', plural: 'bags of cement', spaceM3: 0.035, kgEach: 50 },
  { key: 'carton', plural: 'cartons', spaceM3: 0.06, kgEach: 12 },
  { key: 'crate', plural: 'crates', spaceM3: 0.04, kgEach: 15 },
  { key: 'basket', plural: 'baskets', spaceM3: 0.1, kgEach: 40 },
  { key: 'jerrycan', plural: 'jerrycans (25 L)', spaceM3: 0.035, kgEach: 23 },
  { key: 'drum', plural: 'drums (200 L)', spaceM3: 0.32, kgEach: 190 },
  { key: 'pallet', plural: 'pallets', spaceM3: 1.5, kgEach: 750 },
  { key: 'other', plural: 'items', spaceM3: null, kgEach: null },
];

const UNIT_PATTERNS: [RegExp, string][] = [
  [/cement/i, 'cement'],
  [/\b(?:bags?|sacks?)\b.*\b100\s*kg|\b100\s*kg\b.*\b(?:bags?|sacks?)\b/i, 'bag100'],
  [/\b(?:bags?|sacks?)\b.*\b25\s*kg|\b25\s*kg\b.*\b(?:bags?|sacks?)\b|small\s+(?:bags?|sacks?)/i, 'bag25'],
  [/\b(?:bags?|sacks?)\b/i, 'bag50'],
  [/\b(?:cartons?|box|boxes|packs?|packets?)\b/i, 'carton'],
  [/\bcrates?\b/i, 'crate'],
  [/\bbaskets?\b/i, 'basket'],
  [/\bjerry\s*cans?\b/i, 'jerrycan'],
  [/\bdrums?\b/i, 'drum'],
  [/\bpallets?\b/i, 'pallet'],
];

export type CountedLoad = { count: number; plural: string; volumeM3: number; weightTons: number };

/** The truck space and typical weight of a quantity such as "400 bags (50 kg)", or null when
 *  it is not counted in a known packaging (loose cargo, "1 truckload", "20000 kg"). */
export function countedLoad(quantity?: string | null): CountedLoad | null {
  const text = String(quantity ?? '').trim();
  const match = text.match(/(\d[\d,]*(?:\.\d+)?)/);
  if (!match) return null;
  const count = Number(match[1].replace(/,/g, ''));
  const key = UNIT_PATTERNS.find(([pattern]) => pattern.test(text))?.[1];
  const unit = PACKAGING_UNITS.find((candidate) => candidate.key === key);
  if (!unit?.spaceM3 || !unit.kgEach || !Number.isFinite(count) || count <= 0) return null;
  return {
    count,
    plural: unit.plural,
    volumeM3: Number((count * unit.spaceM3).toFixed(2)),
    weightTons: Number(((count * unit.kgEach) / 1000).toFixed(2)),
  };
}
