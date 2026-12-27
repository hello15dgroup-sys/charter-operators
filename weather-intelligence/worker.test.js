import { describe, expect, test, afterEach } from 'bun:test';
import weatherWorker from './worker.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('15D central weather intelligence Worker', () => {
  test('normalises AviationWeather.gov station products and Google daily weather', async () => {
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/metar')) {
        return Response.json([{ icaoId: 'DNMM', obsTime: 1798210800, rawOb: 'METAR DNMM' }]);
      }
      if (url.pathname.endsWith('/taf')) {
        return Response.json([{ icaoId: 'DNMM', rawTAF: 'TAF DNMM' }]);
      }
      if (url.pathname.endsWith('/currentConditions:lookup')) {
        return Response.json({
          currentTime: '2026-12-25T15:00:00Z',
          weatherCondition: { description: { text: 'Clear', languageCode: 'en' }, type: 'CLEAR' },
          temperature: { degrees: 30, unit: 'CELSIUS' },
          feelsLikeTemperature: { degrees: 31, unit: 'CELSIUS' },
          relativeHumidity: 70,
          wind: { direction: { degrees: 180 }, speed: { value: 10 }, gust: { value: 14 } },
          visibility: { distance: 10 },
          cloudCover: 5,
          airPressure: { meanSeaLevelMillibars: 1012 },
          isDaytime: true,
        });
      }
      if (url.pathname.endsWith('/forecast/days:lookup')) {
        return Response.json({
          timeZone: { id: 'Africa/Lagos' },
          forecastDays: [{
            displayDate: { year: 2026, month: 12, day: 25 },
            daytimeForecast: {
              weatherCondition: { description: { text: 'Mostly sunny' }, type: 'MOSTLY_SUNNY' },
              precipitation: { probability: { percent: 10, type: 'RAIN' }, qpf: { quantity: 0 } },
              thunderstormProbability: 0,
              wind: { speed: { value: 12 }, gust: { value: 18 } },
              cloudCover: 15,
            },
            nighttimeForecast: {
              weatherCondition: { description: { text: 'Partly cloudy' }, type: 'PARTLY_CLOUDY' },
              precipitation: { probability: { percent: 20, type: 'RAIN' }, qpf: { quantity: 0.2 } },
              thunderstormProbability: 0,
              wind: { speed: { value: 8 }, gust: { value: 12 } },
              cloudCover: 35,
            },
            maxTemperature: { degrees: 32 },
            minTemperature: { degrees: 24 },
          }],
        });
      }
      throw new Error('Unexpected provider URL: ' + url.toString());
    };

    const response = await weatherWorker.fetch(
      new Request('https://internal/v1/point?lat=6.5774&lon=3.3212&icao=DNMM'),
      { GOOGLE_WEATHER_API_KEY: 'test-key' },
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.aviation.status).toBe('AVAILABLE');
    expect(payload.aviation.station).toBe('DNMM');
    expect(payload.general_weather.status).toBe('AVAILABLE');
    expect(payload.general_weather.current.temperature_c).toBe(30);
    expect(payload.general_weather.daily[0].date).toBe('2026-12-25');
    expect(payload.general_weather.daily[0].temp_max_c).toBe(32);
    expect(payload.general_weather.time_zone).toBe('Africa/Lagos');
    expect(payload.freshness.forecast_days_returned).toBe(1);
  });

  test('does not fabricate Google data when the API key is absent', async () => {
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/metar')) return Response.json([{ icaoId: 'DNMM' }]);
      if (url.pathname.endsWith('/taf')) return Response.json([{ icaoId: 'DNMM' }]);
      throw new Error('Google requests must not be made without a key');
    };

    const response = await weatherWorker.fetch(
      new Request('https://internal/v1/point?lat=6.5774&lon=3.3212&icao=DNMM'),
      {},
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload.aviation.status).toBe('AVAILABLE');
    expect(payload.general_weather.status).toBe('NOT_CONFIGURED');
    expect(payload.general_weather.current).toBeNull();
    expect(payload.general_weather.daily).toEqual([]);
  });
  test('keeps sub-zero thermal severity independent from sunny sky conditions', async () => {
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/metar')) return Response.json([{ icaoId: 'EGLL', obsTime: 1798210800 }]);
      if (url.pathname.endsWith('/taf')) return Response.json([{ icaoId: 'EGLL' }]);
      if (url.pathname.endsWith('/currentConditions:lookup')) {
        return Response.json({
          currentTime: '2026-12-27T06:00:00Z',
          weatherCondition: { description: { text: 'Sunny' }, type: 'CLEAR' },
          temperature: { degrees: -4, unit: 'CELSIUS' },
          feelsLikeTemperature: { degrees: -8, unit: 'CELSIUS' },
          isDaytime: true,
        });
      }
      if (url.pathname.endsWith('/forecast/days:lookup')) {
        return Response.json({
          timeZone: { id: 'Europe/London' },
          forecastDays: [{
            displayDate: { year: 2026, month: 12, day: 27 },
            daytimeForecast: { weatherCondition: { description: { text: 'Sunny' }, type: 'CLEAR' } },
            nighttimeForecast: { weatherCondition: { description: { text: 'Clear' }, type: 'CLEAR' } },
            minTemperature: { degrees: -9, unit: 'CELSIUS' },
            maxTemperature: { degrees: -2, unit: 'CELSIUS' },
            feelsLikeMinTemperature: { degrees: -12, unit: 'CELSIUS' },
            feelsLikeMaxTemperature: { degrees: -4, unit: 'CELSIUS' },
          }],
        });
      }
      throw new Error('Unexpected provider URL: ' + url.toString());
    };

    const response = await weatherWorker.fetch(
      new Request('https://internal/v1/point?lat=51.47&lon=-0.4543&icao=EGLL'),
      { GOOGLE_WEATHER_API_KEY: 'test-key' },
    );
    const payload = await response.json();
    const current = payload.general_weather.current;
    const daily = payload.general_weather.daily[0];

    expect(response.status).toBe(200);
    expect(current.temperature_c).toBe(-4);
    expect(current.thermal.category).toBe('FREEZING');
    expect(current.feels_like_c).toBe(-8);
    expect(current.feels_like_thermal.category).toBe('FREEZING');
    expect(current.condition_icon).toBe('sun');
    expect(daily.temp_min_c).toBe(-9);
    expect(daily.temp_max_c).toBe(-2);
    expect(daily.min_thermal.category).toBe('FREEZING');
    expect(daily.max_thermal.category).toBe('FREEZING');
    expect(daily.condition_icon).toBe('sun');
  });

});
