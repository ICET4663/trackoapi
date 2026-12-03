// Truck size as owners type it ("30 tons", "30000 kg", "55"). Shared by truck registration and
// truck edits so both accept and refuse the same input.

/** A minus sign before the number (e.g. "-5 tons") is refused, not read as 5. */
function positiveNumber(raw: string): number | null {
  const match = raw.match(/(-?)\s*(\d+(?:\.\d+)?)/);
  if (!match || match[1] === '-') return null;
  const value = Number(match[2]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Weight capacity in kg, or null. A bare number means tons; "kg" means kilograms. */
export function parseCapacityKg(input: unknown): number | null {
  const raw = String(input ?? '').trim().toLowerCase();
  const value = positiveNumber(raw);
  if (value === null) return null;
  const kg = raw.includes('kg') ? Math.round(value) : Math.round(value * 1000);
  // The heaviest road-legal Nigerian articulated combination is well under 100 tons -
  // a value outside this range almost always means the owner typed a bare number
  // meaning kg (e.g. "18000") that the tons-by-default heuristic above misread as
  // 18000 tons, rather than a truck that actually exists.
  return kg >= 300 && kg <= 100_000 ? kg : null;
}

/** Body volume in cubic meters, or null. */
export function parseCapacityM3(input: unknown): number | null {
  const value = positiveNumber(String(input ?? '').trim());
  // A 40 ft container is about 67 m³; 200 leaves room for the largest box bodies.
  return value !== null && value <= 200 ? Number(value.toFixed(2)) : null;
}
