import { parseCapacityKg, parseCapacityM3 } from './truck-capacity';

describe('truck capacity input', () => {
  it('reads tons by default and kg when written', () => {
    expect(parseCapacityKg('30 tons')).toBe(30_000);
    expect(parseCapacityKg('12000 kg')).toBe(12_000);
    expect(parseCapacityKg('2.5')).toBe(2_500);
  });

  it('refuses a negative, empty or implausible capacity', () => {
    expect(parseCapacityKg('-5 tons')).toBeNull();
    expect(parseCapacityKg('- 5 tons')).toBeNull();
    expect(parseCapacityKg('heavy')).toBeNull();
    expect(parseCapacityKg('18000')).toBeNull(); // 18,000 tons
    expect(parseCapacityKg(undefined)).toBeNull();
  });

  it('reads body volume and refuses negative or oversized values', () => {
    expect(parseCapacityM3('55')).toBe(55);
    expect(parseCapacityM3('33.333 m3')).toBe(33.33);
    expect(parseCapacityM3('-55')).toBeNull();
    expect(parseCapacityM3('0')).toBeNull();
    expect(parseCapacityM3('5000')).toBeNull();
  });
});
