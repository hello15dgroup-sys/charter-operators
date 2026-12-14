import { describe, expect, test } from 'bun:test';
import { buildRouteWeatherPoints, hasExplicitTimezone, hasWeatherProductData, missionDepartureDate } from './missionIntelligence.ts';

describe('mission weather route sampling', () => {
  test('keeps departure and destination as the first and last samples', () => {
    const points = buildRouteWeatherPoints(
      { lat: 6.5774, lon: 3.3212 },
      { lat: 51.4700, lon: -0.4543 },
    );
    expect(points.length).toBeGreaterThan(2);
    expect(points[0].label).toBe('DEPARTURE');
    expect(points[0].lat).toBe(6.5774);
    expect(points.at(-1)?.label).toBe('DESTINATION');
    expect(points.at(-1)?.lat).toBe(51.47);
  });

  test('uses a bounded set of great-circle samples for long routes', () => {
    const points = buildRouteWeatherPoints(
      { lat: 40.6413, lon: -73.7781 },
      { lat: 35.5494, lon: 139.7798 },
    );
    expect(points.length).toBeGreaterThan(3);
    expect(points.length).toBeLessThanOrEqual(12);
    expect(points.slice(1, -1).every((point) => point.label.startsWith('ENROUTE_SAMPLE_'))).toBe(true);
    expect(points.every((point) => Number.isFinite(point.lat) && Number.isFinite(point.lon))).toBe(true);
    expect(points.every((point) => point.lat >= -90 && point.lat <= 90 && point.lon >= -180 && point.lon <= 180)).toBe(true);
  });

  test('does not generate false intermediate points for identical coordinates', () => {
    const points = buildRouteWeatherPoints({ lat: 10, lon: 20 }, { lat: 10, lon: 20 });
    expect(points).toHaveLength(2);
    expect(points[0].lat).toBe(10);
    expect(points[1].lon).toBe(20);
  });
});

describe('aviation weather product availability', () => {
  test('treats empty NOAA responses as unavailable', () => {
    expect(hasWeatherProductData([])).toBe(false);
    expect(hasWeatherProductData(null)).toBe(false);
    expect(hasWeatherProductData({})).toBe(false);
  });

  test('recognises a returned METAR/TAF payload', () => {
    expect(hasWeatherProductData([{ icaoId: 'EGLL', rawOb: 'METAR EGLL' }])).toBe(true);
    expect(hasWeatherProductData({ icaoId: 'EGLL', rawTAF: 'TAF EGLL' })).toBe(true);
  });
});

describe('mission departure-time guards', () => {
  test('requires an explicit timezone on a timestamp', () => {
    expect(hasExplicitTimezone('2026-12-15T09:30:00Z')).toBe(true);
    expect(hasExplicitTimezone('2026-12-15T09:30:00+01:00')).toBe(true);
    expect(hasExplicitTimezone('2026-12-15T09:30:00')).toBe(false);
  });

  test('uses a supplied date-only mission date when the time is ambiguous', () => {
    expect(missionDepartureDate({
      operating_window_start: '2026-12-15T09:30:00',
      departure_date: '2026-12-15',
    } as any)).toBe('2026-12-15');
  });

  test('does not invent a date when both timestamp and mission date are ambiguous', () => {
    expect(missionDepartureDate({
      operating_window_start: '2026-12-15T09:30:00',
      departure_date: '15/12/2026',
    } as any)).toBeNull();
  });
});
