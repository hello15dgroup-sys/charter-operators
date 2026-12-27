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

  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const key = new Request(url, { method: 'GET' });
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const value = await hit.json();
        memoryCache.set(url, { value, expiresAt: now + Math.min(ttlSeconds, 60) * 1000 });
        return value;
      }
    } catch {
      // Edge cache is an optimisation; provider requests remain authoritative.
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
    try {
      const stored = new Response(JSON.stringify(value), {
        headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=' + ttlSeconds },
      });
      await cache.put(key, stored);
    } catch {
      // Cache failures must not turn a successful provider response into a failure.
    }
  }
  return value;
}

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function temperatureC(value) {
  const degrees = number(value?.degrees);
  if (degrees === null) return null;
  return String(value?.unit || 'CELSIUS').toUpperCase() === 'FAHRENHEIT'
    ? (degrees - 32) * 5 / 9
    : degrees;
}

function thermalProfile(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (value <= 0) return { category: 'FREEZING', label: 'Freezing', icon: 'thermometer-snowflake' };
  if (value <= 10) return { category: 'COLD', label: 'Cold', icon: 'thermometer-snowflake' };
  if (value <= 18) return { category: 'COOL', label: 'Cool', icon: 'thermometer' };
  if (value <= 25) return { category: 'MILD', label: 'Mild', icon: 'thermometer' };
  if (value <= 30) return { category: 'WARM', label: 'Warm', icon: 'thermometer-sun' };
  return { category: 'HOT', label: 'Hot', icon: 'thermometer-sun' };
}

function conditionIcon(condition, isDaytime = null) {
  const type = String(condition?.type || '').toUpperCase();
  const description = String(condition?.description?.text || '').toLowerCase();
  const combined = type + ' ' + description;
  if (/thunder|lightning/.test(combined)) return 'cloud-lightning';
  if (/snow|sleet|ice/.test(combined)) return 'cloud-snow';
  if (/drizzle/.test(combined)) return 'cloud-drizzle';
  if (/rain|shower/.test(combined)) return 'cloud-rain';
  if (/fog|mist|haze/.test(combined)) return 'cloud-fog';
  if (/wind/.test(combined)) return 'wind';
  if (/partly|mostly sunny/.test(combined)) return 'cloud-sun';
  if (/clear|sunny/.test(combined)) return 'sun';
  if (/cloud/.test(combined)) return 'cloud';
  return isDaytime === false ? 'cloud' : 'cloud-sun';
}

function windKmh(value) {
  const speed = number(value?.value);
  if (speed === null) return null;
  const unit = String(value?.unit || 'KILOMETERS_PER_HOUR').toUpperCase();
  if (unit === 'MILES_PER_HOUR') return speed * 1.609344;
  if (unit === 'METERS_PER_SECOND') return speed * 3.6;
  return speed;
}

function visibilityKm(value) {
  const distance = number(value?.distance);
  if (distance === null) return null;
  const unit = String(value?.unit || 'KILOMETERS').toUpperCase();
  if (unit === 'MILES') return distance * 1.609344;
  if (unit === 'METERS') return distance / 1000;
  return distance;
}

function precipitationMm(value) {
  const quantity = number(value?.quantity);
  if (quantity === null) return null;
  const unit = String(value?.unit || 'MILLIMETERS').toUpperCase();
  return unit === 'INCHES' ? quantity * 25.4 : quantity;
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
    condition_icon: conditionIcon(row.weatherCondition, row.isDaytime),
    temperature_c: temperatureC(row.temperature),
    feels_like_c: temperatureC(row.feelsLikeTemperature),
    thermal: thermalProfile(temperatureC(row.temperature)),
    feels_like_thermal: thermalProfile(temperatureC(row.feelsLikeTemperature)),
    dew_point_c: temperatureC(row.dewPoint),
    relative_humidity_pct: number(row.relativeHumidity),
    precipitation_probability_pct: number(precipitation.probability?.percent),
    precipitation_type: precipitation.probability?.type || null,
    precipitation_mm: precipitationMm(precipitation.qpf),
    thunderstorm_probability_pct: number(row.thunderstormProbability),
    wind_speed_kmh: windKmh(wind.speed),
    wind_direction_deg: number(wind.direction?.degrees),
    wind_gust_kmh: windKmh(wind.gust),
    visibility_km: visibilityKm(row.visibility),
    cloud_cover_pct: number(row.cloudCover),
    pressure_hpa: number(row.airPressure?.meanSeaLevelMillibars),
    uv_index: number(row.uvIndex),
    is_daytime: typeof row.isDaytime === 'boolean' ? row.isDaytime : null,
  };
}

function normaliseDaily(row) {
  const day = row.daytimeForecast || row.fullDayForecast || {};
  const night = row.nighttimeForecast || {};
  const displayDate = row.displayDate || {};
  const date = displayDate.year && displayDate.month && displayDate.day
    ? [displayDate.year, String(displayDate.month).padStart(2, '0'), String(displayDate.day).padStart(2, '0')].join('-')
    : String(row.interval?.startTime || '').slice(0, 10);
  const numeric = (values) => values.map((value) => number(value)).filter((value) => value !== null);
  const precip = numeric([day.precipitation?.probability?.percent, night.precipitation?.probability?.percent]);
  const qpf = numeric([precipitationMm(day.precipitation?.qpf), precipitationMm(night.precipitation?.qpf)]);
  const winds = numeric([windKmh(day.wind?.speed), windKmh(night.wind?.speed)]);
  const gusts = numeric([windKmh(day.wind?.gust), windKmh(night.wind?.gust)]);
  const thunderstorms = numeric([day.thunderstormProbability, night.thunderstormProbability]);
  const clouds = numeric([day.cloudCover, night.cloudCover]);
  const visibilities = numeric([visibilityKm(day.visibility), visibilityKm(night.visibility)]);
  const conditions = [day.weatherCondition?.description?.text, night.weatherCondition?.description?.text].filter(Boolean);
  return {
    date,
    temp_min_c: temperatureC(row.minTemperature),
    temp_max_c: temperatureC(row.maxTemperature),
    feels_like_min_c: temperatureC(row.feelsLikeMinTemperature),
    feels_like_max_c: temperatureC(row.feelsLikeMaxTemperature),
    precip_prob_pct: precip.length ? Math.max(...precip) : null,
    precipitation_mm: qpf.length ? Math.max(...qpf) : null,
    max_wind_speed_kmh: winds.length ? Math.max(...winds) : null,
    max_wind_gust_kmh: gusts.length ? Math.max(...gusts) : null,
    max_thunderstorm_probability_pct: thunderstorms.length ? Math.max(...thunderstorms) : null,
    max_cloud_cover_pct: clouds.length ? Math.max(...clouds) : null,
    min_visibility_km: visibilities.length ? Math.min(...visibilities) : null,
    condition_text: [...new Set(conditions)].join(' / ') || null,
    condition_icon: conditionIcon(day.weatherCondition || night.weatherCondition, true),
    min_thermal: thermalProfile(temperatureC(row.minTemperature)),
    max_thermal: thermalProfile(temperatureC(row.maxTemperature)),
    feels_like_min_thermal: thermalProfile(temperatureC(row.feelsLikeMinTemperature)),
    feels_like_max_thermal: thermalProfile(temperatureC(row.feelsLikeMaxTemperature)),
    sunrise: row.sunEvents?.sunriseTime || null,
    sunset: row.sunEvents?.sunsetTime || null,
  };
}

async function getGoogleWeather(lat, lon, apiKey) {
  if (!apiKey) return { provider: 'GOOGLE_WEATHER_API', status: 'NOT_CONFIGURED', current: null, hourly: [], daily: [] };
  const currentUrl = new URL(GOOGLE_ROOT + '/currentConditions:lookup');
  currentUrl.searchParams.set('key', apiKey);
  currentUrl.searchParams.set('location.latitude', String(lat));
  currentUrl.searchParams.set('location.longitude', String(lon));
  currentUrl.searchParams.set('unitsSystem', 'METRIC');
  const dailyUrl = new URL(GOOGLE_ROOT + '/forecast/days:lookup');
  dailyUrl.searchParams.set('key', apiKey);
  dailyUrl.searchParams.set('location.latitude', String(lat));
  dailyUrl.searchParams.set('location.longitude', String(lon));
  dailyUrl.searchParams.set('unitsSystem', 'METRIC');
  dailyUrl.searchParams.set('days', '10');
  dailyUrl.searchParams.set('pageSize', '10');

  const results = await Promise.allSettled([
    cachedJson(currentUrl.toString(), 600),
    cachedJson(dailyUrl.toString(), 1800),
  ]);
  const currentRaw = results[0].status === 'fulfilled' ? results[0].value : null;
  const dailyRaw = results[1].status === 'fulfilled' ? results[1].value : null;
  const current = normaliseWeather(currentRaw, true);
  const daily = Array.isArray(dailyRaw?.forecastDays)
    ? dailyRaw.forecastDays.map(normaliseDaily).filter((row) => row.date)
    : [];
  return {
    provider: 'GOOGLE_WEATHER_API',
    status: current && daily.length ? 'AVAILABLE' : current || daily.length ? 'PARTIAL' : 'UNAVAILABLE',
    current,
    hourly: [],
    daily,
    time_zone: dailyRaw?.timeZone?.id || currentRaw?.timeZone?.id || null,
    errors: [
      results[0].status === 'rejected' ? 'CURRENT_CONDITIONS_UNAVAILABLE' : null,
      results[1].status === 'rejected' ? 'DAILY_FORECAST_UNAVAILABLE' : null,
    ].filter(Boolean),
    retrieved_at: new Date().toISOString(),
  };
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


export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== 'GET') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);
    if (url.pathname === '/v1/health') {
      return json({
        status: env.GOOGLE_WEATHER_API_KEY ? 'ok' : 'degraded',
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
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return json({ error: 'INVALID_COORDINATES' }, 400);
    }

    const [aviation, google] = await Promise.all([
      getAviationWeather(icao).catch((error) => ({
        station: icao || null, provider: 'AVIATIONWEATHER_GOV', status: 'ERROR',
        reason: error instanceof Error ? error.message : 'AVIATION_PROVIDER_ERROR',
      })),
      getGoogleWeather(lat, lon, env.GOOGLE_WEATHER_API_KEY).catch((error) => ({
        provider: 'GOOGLE_WEATHER_API', status: 'ERROR', current: null, hourly: [], daily: [],
        errors: [error instanceof Error ? error.message : 'GOOGLE_PROVIDER_ERROR'],
      })),
    ]);

    return json({
      point: { latitude: lat, longitude: lon, icao: icao || null },
      source_priority: ['AVIATIONWEATHER_GOV', 'GOOGLE_WEATHER_API'],
      aviation,
      general_weather: google,
      freshness: {
        retrieved_at: new Date().toISOString(),
        aviation_observation_time: Array.isArray(aviation.metar) ? aviation.metar[0]?.obsTime || aviation.metar[0]?.reportTime || null : null,
        google_current_time: google.current?.time || null,
        forecast_days_returned: google.daily?.length || 0,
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
