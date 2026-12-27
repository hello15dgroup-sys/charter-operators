import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { normaliseWeather, normaliseDaily, normaliseMetar, buildGeneralWeather } from './worker.js';

test('negative current temperature remains FREEZING while clear sky remains SUNNY', () => {
  const current = normaliseWeather({
    currentTime: '2026-12-27T08:00:00Z',
    weatherCondition: { type: 'CLEAR', description: { text: 'Sunny' } },
    temperature: { degrees: -4, unit: 'CELSIUS' },
    feelsLikeTemperature: { degrees: -7, unit: 'CELSIUS' },
  }, true);
  assert.equal(current.temperature_c, -4);
  assert.equal(current.thermal.category, 'FREEZING');
  assert.equal(current.condition_icon, 'sun');
  assert.equal(current.feels_like_c, -7);
  assert.equal(current.feels_like_thermal.category, 'FREEZING');
});

test('daily minimum, maximum, and feels-like bounds each receive independent thermal profiles', () => {
  const daily = normaliseDaily({
    displayDate: { year: 2026, month: 12, day: 27 },
    minTemperature: { degrees: -4, unit: 'CELSIUS' },
    maxTemperature: { degrees: 27, unit: 'CELSIUS' },
    feelsLikeMinTemperature: { degrees: -6, unit: 'CELSIUS' },
    feelsLikeMaxTemperature: { degrees: 29, unit: 'CELSIUS' },
    daytimeForecast: { weatherCondition: { type: 'CLEAR', description: { text: 'Sunny' } } },
  });
  assert.equal(daily.temp_min_c, -4);
  assert.equal(daily.min_thermal.category, 'FREEZING');
  assert.equal(daily.temp_max_c, 27);
  assert.equal(daily.max_thermal.category, 'WARM');
  assert.equal(daily.feels_like_min_thermal.category, 'FREEZING');
  assert.equal(daily.feels_like_max_thermal.category, 'WARM');
  assert.equal(daily.condition_icon, 'sun');
});

test('thermal severity boundaries are stable', () => {
  const cases = [[-1,'FREEZING'],[0,'FREEZING'],[1,'COLD'],[10,'COLD'],[11,'COOL'],[18,'COOL'],[19,'MILD'],[26,'MILD'],[27,'WARM'],[32,'WARM'],[33,'HOT']];
  for (const [temperature, expected] of cases) {
    const current = normaliseWeather({ temperature: { degrees: temperature, unit: 'CELSIUS' }, weatherCondition: { type: 'CLEAR', description: { text: 'Sunny' } } }, true);
    assert.equal(current.thermal.category, expected);
    assert.equal(current.condition_icon, 'sun');
  }
});

test('AviationWeather.gov METAR becomes a normalized current-weather fallback', () => {
  const current = normaliseMetar({
    icaoId: 'DNMM', obsTime: 1798362000, temp: 31, dewp: 24,
    wdir: 240, wspd: 8, wgst: 14, visib: 6.2, altim: 29.85,
    wxString: 'SHRA', fltCat: 'MVFR',
    clouds: [{ cover: 'BKN', base: 1800 }], rawOb: 'METAR DNMM ...',
  });
  assert.equal(current.temperature_c, 31);
  assert.equal(current.thermal.category, 'WARM');
  assert.equal(current.wind_speed_kmh, 14.816);
  assert.equal(current.visibility_km, 6.2 * 1.609344);
  assert.equal(current.condition_icon, 'cloud-rain');
  assert.equal(current.source, 'AVIATIONWEATHER_GOV_METAR');
});

test('AviationWeather.gov METAR keeps the main weather response usable without Google credentials', () => {
  const general = buildGeneralWeather(
    { provider: 'GOOGLE_WEATHER_API', status: 'NOT_CONFIGURED', current: null, hourly: [], daily: [] },
    { provider: 'AVIATIONWEATHER_GOV', status: 'PARTIAL', metar: [{ temp: 28, dewp: 22, wspd: 5, wdir: 180, visib: 10, wxString: '', clouds: [{ cover: 'SCT' }], obsTime: 1798362000 }], taf: null },
  );
  assert.equal(general.status, 'PARTIAL');
  assert.equal(general.current_provider, 'AVIATIONWEATHER_GOV_METAR');
  assert.equal(general.current.temperature_c, 28);
  assert.deepEqual(general.daily, []);
  assert.match(general.forecast_limitation, /not a multi-day forecast/);
});

test('METAR remains primary while Google forecasts stay supplementary', () => {
  const googleCurrent = { temperature_c: 29, condition: 'Cloudy' };
  const general = buildGeneralWeather(
    { current: googleCurrent, hourly: [], daily: [{ date: '2026-12-27' }], time_zone: 'Africa/Lagos' },
    { metar: [{ temp: 27, obsTime: 1798362000 }] },
  );
  assert.equal(general.current_provider, 'AVIATIONWEATHER_GOV_METAR');
  assert.equal(general.current.temperature_c, 27);
  assert.equal(general.daily.length, 1);
  assert.equal(general.status, 'AVAILABLE');
});

test('health remains healthy when optional Google credentials are absent', async () => {
  const response = await worker.fetch(new Request('https://weather.test/v1/health'), {});
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.providers.aviationweather_gov, 'PUBLIC_API');
  assert.equal(body.providers.google_weather_api, 'OPTIONAL_NOT_CONFIGURED');
  assert.equal(body.capability_status.aviation_observations, 'ENABLED');
});

test('point endpoint returns METAR current weather without a Google API key', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('/metar?')) return new Response(JSON.stringify([{
      icaoId: 'DNMM', obsTime: 1798362000, temp: 30, dewp: 23, wdir: 210,
      wspd: 7, visib: 8, altim: 29.92, wxString: 'SHRA',
      clouds: [{ cover: 'BKN', base: 2000 }], rawOb: 'METAR DNMM ...',
    }]), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/taf?')) return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    throw new Error('Unexpected upstream request: ' + url);
  };
  try {
    const response = await worker.fetch(new Request('https://weather.test/v1/point?lat=6.5774&lon=3.3212&icao=DNMM'), {});
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.general_weather.status, 'PARTIAL');
    assert.equal(body.general_weather.current_provider, 'AVIATIONWEATHER_GOV_METAR');
    assert.equal(body.general_weather.current.temperature_c, 30);
    assert.equal(body.general_weather.current.condition_icon, 'cloud-rain');
    assert.equal(body.google_weather.status, 'NOT_CONFIGURED');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Google current conditions remain a fallback when no METAR is available', () => {
  const googleCurrent = { temperature_c: 29, condition: 'Cloudy' };
  const general = buildGeneralWeather(
    { current: googleCurrent, hourly: [], daily: [], time_zone: 'Africa/Lagos' },
    { status: 'UNAVAILABLE', metar: [], taf: [] },
  );
  assert.equal(general.current, googleCurrent);
  assert.equal(general.current_provider, 'GOOGLE_WEATHER_API');
  assert.equal(general.status, 'PARTIAL');
});
