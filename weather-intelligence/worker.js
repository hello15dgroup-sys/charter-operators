const AWC_ROOT = 'https://aviationweather.gov/api/data';
const GOOGLE_ROOT = 'https://weather.googleapis.com/v1';
const memoryCache = new Map();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function cachedJson(url, ttlSeconds, headers = {}) {
  const now = Date.now();
  const local = memoryCache.get(url);
  if (local && local.expiresAt > now) return local.value;

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const key = new Request(url, { method: 'GET' });
  if (cache) {
    const hit = await cache.match(key);
    if (hit) {
      const value = await hit.json();
      memoryCache.set(url, { value, expiresAt: now + Math.min(ttlSeconds, 60) * 1000 });
      return value;
    }
  }

  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': '15D-Wings-Weather-Intelligence/1.0', ...headers },
    signal: AbortSignal.timeout(9000),
  });
  if (response.status === 204) return null;
  if (!response.ok) throw new Error('UPSTREAM_HTTP_' + response.status);
  const value = await response.json();
  memoryCache.set(url, { value, expiresAt: now + ttlSeconds * 1000 });
  while (memoryCache.size > 500) memoryCache.delete(memoryCache.keys().next().value);
  if (cache) {
    const stored = new Response(JSON.stringify(value), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=' + ttlSeconds },
    });
    await cache.put(key, stored);
  }
  return value;
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normaliseWeather(row, current = false) {
  if (!row) return null;
  const wind = row.wind || {};
  const precipitation = row.precipitation || {};
  return {
    time: current ? row.currentTime || null : row.interval?.startTime || null,
    interval_end: row.interval?.endTime || null,
    condition: row.weatherCondition?.description?.text || null,
    condition_type: row.weatherCondition?.type || null,
    temperature_c: number(row.temperature?.degrees),
    feels_like_c: number(row.feelsLikeTemperature?.degrees),
    dew_point_c: number(row.dewPoint?.degrees),
    relative_humidity_pct: number(row.relativeHumidity),
    precipitation_probability_pct: number(precipitation.probability?.percent),
    precipitation_type: precipitation.probability?.type || null,
    precipitation_mm: number(precipitation.qpf?.quantity),
    thunderstorm_probability_pct: number(row.thunderstormProbability),
    wind_speed_kmh: number(wind.speed?.value),
    wind_direction_deg: number(wind.direction?.degrees),
    wind_gust_kmh: number(wind.gust?.value),
    visibility_km: number(row.visibility?.distance),
    cloud_cover_pct: number(row.cloudCover),
    pressure_hpa: number(row.airPressure?.meanSeaLevelMillibars),
    uv_index: number(row.uvIndex),
    is_daytime: typeof row.isDaytime === 'boolean' ? row.isDaytime : null,
  };
}

function buildDaily(hours) {
  const groups = new Map();
  for (const hour of hours) {
    if (!hour.time) continue;
    const date = hour.time.slice(0, 10);
    const group = groups.get(date) || [];
    group.push(hour);
    groups.set(date, group);
  }
  return [...groups.entries()].map(([date, rows]) => {
    const nums = (key) => rows.map((r) => r[key]).filter((v) => typeof v === 'number');
    const temps = nums('temperature_c');
    const winds = nums('wind_speed_kmh');
    const gusts = nums('wind_gust_kmh');
    const rain = nums('precipitation_probability_pct');
    const thunder = nums('thunderstorm_probability_pct');
    return {
      date,
      temp_min_c: temps.length ? Math.min(...temps) : null,
      temp_max_c: temps.length ? Math.max(...temps) : null,
      precip_prob_pct: rain.length ? Math.max(...rain) : null,
      max_wind_speed_kmh: winds.length ? Math.max(...winds) : null,
      max_wind_gust_kmh: gusts.length ? Math.max(...gusts) : null,
      max_thunderstorm_probability_pct: thunder.length ? Math.max(...thunder) : null,
      condition_text: rows.find((row) => row.condition)?.condition || null,
      hourly_count: rows.length,
    };
  });
}

async function getAviationWeather(icao) {
  const code = String(icao || '').trim().toUpperCase();
  if (!/^[A-Z]{4}$/.test(code)) {
    return { station: code || null, status: 'NOT_REQUESTED', reason: 'A valid four-character ICAO station identifier was not supplied.' };
  }
  const metarUrl = AWC_ROOT + '/metar?ids=' + encodeURIComponent(code) + '&format=json';
  const tafUrl = AWC_ROOT + '/taf?ids=' + encodeURIComponent(code) + '&format=json';
  const results = await Promise.allSettled([
    cachedJson(metarUrl, 120),
    cachedJson(tafUrl, 600),
  ]);
  const metar = results[0].status === 'fulfilled' ? results[0].value : null;
  const taf = results[1].status === 'fulfilled' ? results[1].value : null;
  const metarAvailable = Array.isArray(metar) ? metar.length > 0 : Boolean(metar);
  const tafAvailable = Array.isArray(taf) ? taf.length > 0 : Boolean(taf);
  return {
    station: code,
    provider: 'AVIATIONWEATHER_GOV',
    metar,
    taf,
    metar_status: results[0].status === 'rejected' ? 'ERROR' : metarAvailable ? 'AVAILABLE' : 'NO_DATA',
    taf_status: results[1].status === 'rejected' ? 'ERROR' : tafAvailable ? 'AVAILABLE' : 'NO_DATA',
    status: metarAvailable && tafAvailable ? 'AVAILABLE' : metarAvailable || tafAvailable ? 'PARTIAL' : 'UNAVAILABLE',
    retrieved_at: new Date().toISOString(),
  };
}

async function getGoogleWeather(lat, lon, hours, apiKey) {
  if (!apiKey) return { provider: 'GOOGLE_WEATHER_API', status: 'NOT_CONFIGURED', current: null, hourly: [], daily: [] };
  const currentUrl = new URL(GOOGLE_ROOT + '/currentConditions:lookup');
  currentUrl.searchParams.set('key', apiKey);
  currentUrl.searchParams.set('location.latitude', String(lat));
  currentUrl.searchParams.set('location.longitude', String(lon));
  const hourlyUrl = new URL(GOOGLE_ROOT + '/forecast/hours:lookup');
  hourlyUrl.searchParams.set('key', apiKey);
  hourlyUrl.searchParams.set('location.latitude', String(lat));
  hourlyUrl.searchParams.set('location.longitude', String(lon));
  hourlyUrl.searchParams.set('hours', String(hours));
  hourlyUrl.searchParams.set('pageSize', String(Math.min(hours, 240)));

  const results = await Promise.allSettled([
    cachedJson(currentUrl.toString(), 600),
    cachedJson(hourlyUrl.toString(), 1800),
  ]);
  const currentRaw = results[0].status === 'fulfilled' ? results[0].value : null;
  const hourlyRaw = results[1].status === 'fulfilled' ? results[1].value : null;
  const hourly = Array.isArray(hourlyRaw?.forecastHours)
    ? hourlyRaw.forecastHours.map((row) => normaliseWeather(row)).filter(Boolean)
    : [];
  const current = normaliseWeather(currentRaw, true);
  return {
    provider: 'GOOGLE_WEATHER_API',
    status: current && hourly.length ? 'AVAILABLE' : current || hourly.length ? 'PARTIAL' : 'UNAVAILABLE',
    current,
    hourly,
    daily: buildDaily(hourly),
    time_zone: hourlyRaw?.timeZone?.id || currentRaw?.timeZone?.id || null,
    errors: [
      results[0].status === 'rejected' ? 'CURRENT_CONDITIONS_UNAVAILABLE' : null,
      results[1].status === 'rejected' ? 'HOURLY_FORECAST_UNAVAILABLE' : null,
    ].filter(Boolean),
    retrieved_at: new Date().toISOString(),
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (url.pathname === '/v1/health') {
      return json({
        status: 'ok',
        service: '15d-weather-intelligence',
        providers: {
          aviationweather_gov: 'PUBLIC_API',
          google_weather_api: env.GOOGLE_WEATHER_API_KEY ? 'CONFIGURED' : 'NOT_CONFIGURED',
        },
        timestamp: new Date().toISOString(),
      });
    }
    if (url.pathname !== '/v1/point') return json({ error: 'NOT_FOUND' }, 404);
    const lat = Number(url.searchParams.get('lat'));
    const lon = Number(url.searchParams.get('lon'));
    const icao = url.searchParams.get('icao') || '';
    const hours = Math.max(1, Math.min(240, Number(url.searchParams.get('hours') || 72)));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return json({ error: 'INVALID_COORDINATES' }, 400);
    }

    const [aviation, google] = await Promise.all([
      getAviationWeather(icao).catch((error) => ({
        station: icao || null, provider: 'AVIATIONWEATHER_GOV', status: 'ERROR',
        reason: error instanceof Error ? error.message : 'AVIATION_PROVIDER_ERROR',
      })),
      getGoogleWeather(lat, lon, hours, env.GOOGLE_WEATHER_API_KEY).catch((error) => ({
        provider: 'GOOGLE_WEATHER_API', status: 'ERROR', current: null, hourly: [], daily: [],
        errors: [error instanceof Error ? error.message : 'GOOGLE_PROVIDER_ERROR'],
      })),
    ]);

    return json({
      point: { latitude: lat, longitude: lon, icao: icao || null },
      source_priority: ['AVIATIONWEATHER_GOV', 'GOOGLE_WEATHER_API', 'PUBLIC_MODEL_DATASETS'],
      aviation,
      general_weather: google,
      freshness: {
        retrieved_at: new Date().toISOString(),
        aviation_observation_time: Array.isArray(aviation.metar) ? aviation.metar[0]?.obsTime || aviation.metar[0]?.reportTime || null : null,
        google_current_time: google.current?.time || null,
        forecast_hours_returned: google.hourly?.length || 0,
      },
      limitations: [
        'METAR and TAF are station products; they do not describe the complete en-route atmosphere.',
        'Google Weather is general weather intelligence, not an approved aviation weather briefing or dispatch release.',
        'No flight-level turbulence, wind-shear, icing, NOTAM or aircraft-specific dispatch determination is made by this service.',
        'Missing or stale provider data must not be interpreted as favourable conditions.',
      ],
    });
  },
};
