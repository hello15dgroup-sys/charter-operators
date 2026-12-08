import { getSupabasePublicKey, getSupabaseServiceKey, getSupabaseUrl } from './supabase.ts';

export interface AirportWorkerEntry {
  id?: number | string;
  name: string;
  city: string | null;
  country: string | null;
  lat: number;
  lon: number;
  iata_code: string | null;
  icao_code: string | null;
  ident: string | null;
  gps_code: string | null;
  type: string | null;
  latitude_deg: number;
  longitude_deg: number;
}

export interface AirportLookupItem {
  code: string;
  icao_code: string;
  iata_code: string | null;
  ident: string | null;
  gps_code: string | null;
  name: string;
  city: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
  type: string | null;
  label: string;
}

export interface AirportSearchResult {
  query: string;
  source: 'AIRFIELD_WORKER' | 'SUPABASE_AIRPORTS';
  items: AirportLookupItem[];
  by_code: Record<string, AirportWorkerEntry>;
}

export interface RouteClassification {
  jurisdiction_type: 'DOMESTIC' | 'INTERNATIONAL' | 'UNKNOWN';
  permit_required: boolean;
  permit_deadline_hours: number;
  detected_countries_count: number;
  sovereign_countries: string[];
}

export interface RouteClassificationResponse {
  ok: boolean;
  source: 'AIRFIELD_WORKER' | 'SUPABASE_AIRPORTS';
  classification: RouteClassification;
}

interface RawSupabaseAirportRow {
  id: number | string;
  ident?: string | null;
  type?: string | null;
  name?: string | null;
  latitude_deg?: number | string | null;
  longitude_deg?: number | string | null;
  iso_country?: string | null;
  municipality?: string | null;
  icao_code?: string | null;
  iata_code?: string | null;
  gps_code?: string | null;
  local_code?: string | null;
}

const ICAO_PREFIX_COUNTRY_FALLBACK: Record<string, string> = {
  EB: 'BE',
  FZ: 'CD',
  DN: 'NG',
  EG: 'GB',
  LF: 'FR',
  DG: 'GH',
  DI: 'CI',
};

function getAirfieldWorkerUrl(): string {
  return (process.env.AIRFIELD_WORKER_URL || '').trim().replace(/\/+$/, '');
}

function getSupabaseRestAuthKey(): string {
  return getSupabaseServiceKey() || getSupabasePublicKey();
}

function normalize(value: unknown): string {
  return String(value || '').trim().toUpperCase();
}

function validCoordinate(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= min && num <= max ? num : null;
}

function airportCode(airport: {
  iata_code?: string | null;
  icao_code?: string | null;
  ident?: string | null;
  gps_code?: string | null;
  local_code?: string | null;
}): string | null {
  return (
    airport.iata_code ||
    airport.icao_code ||
    airport.ident ||
    airport.gps_code ||
    airport.local_code ||
    null
  );
}

function resolveIcaoCode(
  entry: {
    icao_code?: string | null;
    ident?: string | null;
    gps_code?: string | null;
    iata_code?: string | null;
  },
  fallbackCode: string,
): string {
  return (
    normalize(entry.icao_code) ||
    normalize(entry.ident) ||
    normalize(entry.gps_code) ||
    normalize(entry.iata_code) ||
    normalize(fallbackCode)
  );
}

function getRank(
  airport: {
    iata_code?: string | null;
    icao_code?: string | null;
    ident?: string | null;
    gps_code?: string | null;
    name?: string | null;
    city?: string | null;
    municipality?: string | null;
  },
  query: string,
): number {
  const iata = normalize(airport.iata_code);
  const icao = normalize(airport.icao_code);
  const ident = normalize(airport.ident);
  const gps = normalize(airport.gps_code);
  const name = normalize(airport.name);
  const city = normalize(airport.municipality ?? airport.city);

  if (iata === query) return 1;
  if (icao === query) return 2;
  if (ident === query) return 3;
  if (gps === query) return 4;

  if (iata.startsWith(query)) return 5;
  if (icao.startsWith(query)) return 6;
  if (ident.startsWith(query)) return 7;
  if (gps.startsWith(query)) return 8;

  if (name === query) return 9;
  if (name.startsWith(query)) return 10;
  if (name.includes(query)) return 11;

  if (city === query) return 12;
  if (city.startsWith(query)) return 13;
  if (city.includes(query)) return 14;

  return 99;
}

function byCodeDictToItems(
  byCode: Record<string, AirportWorkerEntry>,
  query: string,
): AirportLookupItem[] {
  const q = normalize(query);
  const scored = Object.entries(byCode)
    .filter(([, entry]) => Boolean(entry && entry.name))
    .map(([code, entry]) => {
      const icaoCode = resolveIcaoCode(entry, code);
      const name = String(entry.name || '').trim();
      const iataCode = entry.iata_code ? normalize(entry.iata_code) : null;
      return {
        rank: q ? getRank(entry, q) : 50,
        item: {
          code: normalize(code) || icaoCode,
          icao_code: icaoCode,
          iata_code: iataCode,
          ident: entry.ident ? normalize(entry.ident) : null,
          gps_code: entry.gps_code ? normalize(entry.gps_code) : null,
          name,
          city: entry.city || null,
          country: entry.country || null,
          lat: Number.isFinite(Number(entry.lat)) ? Number(entry.lat) : null,
          lon: Number.isFinite(Number(entry.lon)) ? Number(entry.lon) : null,
          type: entry.type || null,
          label: `${icaoCode} — ${name}`,
        } satisfies AirportLookupItem,
      };
    });

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return a.item.name.localeCompare(b.item.name);
  });

  return scored.slice(0, 25).map((entry) => entry.item);
}

async function searchAirportsViaExternalWorker(
  workerUrl: string,
  query: string,
): Promise<Record<string, AirportWorkerEntry> | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${workerUrl}/search?q=${encodeURIComponent(query)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || 'error' in payload) {
      return null;
    }
    return payload as Record<string, AirportWorkerEntry>;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function searchAirportsInSupabase(query: string): Promise<Record<string, AirportWorkerEntry>> {
  const q = normalize(query);
  if (q.length < 2) return {};

  const safe = q.replace(/[^A-Z0-9\s'-]/g, '').trim();
  if (!safe) return {};

  const filters = [
    `iata_code.eq.${safe}`,
    `icao_code.eq.${safe}`,
    `ident.eq.${safe}`,
    `gps_code.eq.${safe}`,
    `local_code.eq.${safe}`,
    `iata_code.ilike.${safe}*`,
    `icao_code.ilike.${safe}*`,
    `ident.ilike.${safe}*`,
    `gps_code.ilike.${safe}*`,
    `name.ilike.*${safe}*`,
    `municipality.ilike.*${safe}*`,
  ];

  const params = new URLSearchParams({
    select:
      'id,ident,type,name,latitude_deg,longitude_deg,iso_country,municipality,icao_code,iata_code,gps_code,local_code',
    or: `(${filters.join(',')})`,
    limit: '60',
  });

  const supabaseUrl = getSupabaseUrl();
  const apiKey = getSupabaseRestAuthKey();
  const res = await fetch(`${supabaseUrl}/rest/v1/airports?${params.toString()}`, {
    method: 'GET',
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    throw new Error(`Supabase airports query failed (${res.status})`);
  }

  const rows = (await res.json()) as RawSupabaseAirportRow[];
  const ranked = (Array.isArray(rows) ? rows : [])
    .map((row) => {
      const lat = validCoordinate(row.latitude_deg, -90, 90);
      const lon = validCoordinate(row.longitude_deg, -180, 180);
      if (lat === null || lon === null) return null;
      return {
        row,
        lat,
        lon,
        rank: getRank(row, safe),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return String(a.row.name || '').localeCompare(String(b.row.name || ''));
  });

  const out: Record<string, AirportWorkerEntry> = {};
  for (const { row, lat, lon } of ranked.slice(0, 25)) {
    const code = airportCode(row);
    if (!code) continue;
    const normalizedCode = normalize(code);
    if (!out[normalizedCode]) {
      out[normalizedCode] = {
        id: row.id,
        name: String(row.name || '').trim(),
        city: row.municipality || null,
        country: row.iso_country || null,
        lat,
        lon,
        iata_code: row.iata_code || null,
        icao_code: row.icao_code || null,
        ident: row.ident || null,
        gps_code: row.gps_code || null,
        type: row.type || null,
        latitude_deg: lat,
        longitude_deg: lon,
      };
    }
  }

  return out;
}

export async function searchAirports(query: string): Promise<AirportSearchResult> {
  const cleanQuery = String(query || '').trim();
  if (normalize(cleanQuery).length < 2) {
    return {
      query: cleanQuery,
      source: 'SUPABASE_AIRPORTS',
      items: [],
      by_code: {},
    };
  }

  const workerUrl = getAirfieldWorkerUrl();
  if (workerUrl) {
    const workerData = await searchAirportsViaExternalWorker(workerUrl, cleanQuery);
    if (workerData) {
      return {
        query: cleanQuery,
        source: 'AIRFIELD_WORKER',
        items: byCodeDictToItems(workerData, cleanQuery),
        by_code: workerData,
      };
    }
  }

  const supabaseData = await searchAirportsInSupabase(cleanQuery);
  return {
    query: cleanQuery,
    source: 'SUPABASE_AIRPORTS',
    items: byCodeDictToItems(supabaseData, cleanQuery),
    by_code: supabaseData,
  };
}

export async function resolveAirportByCode(code: string): Promise<AirportLookupItem | null> {
  const normalized = normalize(code);
  if (normalized.length < 2) return null;
  try {
    const result = await searchAirports(normalized);
    return (
      result.items.find(
        (item) =>
          item.icao_code === normalized ||
          item.iata_code === normalized ||
          item.ident === normalized ||
          item.code === normalized,
      ) ||
      result.items[0] ||
      null
    );
  } catch {
    return null;
  }
}

async function classifyRouteViaExternalWorker(
  workerUrl: string,
  body: Record<string, unknown>,
): Promise<RouteClassificationResponse | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${workerUrl}/classify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      ok?: boolean;
      classification?: RouteClassification;
    };
    if (!payload?.ok || !payload.classification) return null;
    return {
      ok: true,
      source: 'AIRFIELD_WORKER',
      classification: payload.classification,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function lookupCountryForAirportCode(code: string): Promise<string | null> {
  const safe = normalize(code).replace(/[^A-Z0-9]/g, '');
  if (!safe) return null;

  const filters = [
    `icao_code.eq.${safe}`,
    `iata_code.eq.${safe}`,
    `ident.eq.${safe}`,
    `gps_code.eq.${safe}`,
  ];
  const params = new URLSearchParams({
    select: 'iso_country,icao_code,iata_code,ident,gps_code',
    or: `(${filters.join(',')})`,
    limit: '3',
  });

  const supabaseUrl = getSupabaseUrl();
  const apiKey = getSupabaseRestAuthKey();
  try {
    const res = await fetch(`${supabaseUrl}/rest/v1/airports?${params.toString()}`, {
      method: 'GET',
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
    });
    if (res.ok) {
      const rows = (await res.json()) as Array<{ iso_country?: string | null }>;
      const iso = normalize(rows?.[0]?.iso_country);
      if (iso) return iso;
    }
  } catch {
    // Fall through to ICAO prefix fallback
  }

  const prefix = safe.slice(0, 2);
  return ICAO_PREFIX_COUNTRY_FALLBACK[prefix] || null;
}

export async function classifyRoute(input: {
  legs?: Array<{
    departure_airport?: string;
    arrival_airport?: string;
    from?: string;
    to?: string;
    dep?: string;
    arr?: string;
  }>;
  departure_airport?: string;
  destination_airport?: string;
  arrival_airport?: string;
  normalized?: Record<string, unknown>;
}): Promise<RouteClassificationResponse> {
  const workerUrl = getAirfieldWorkerUrl();
  if (workerUrl) {
    const external = await classifyRouteViaExternalWorker(workerUrl, input);
    if (external) return external;
  }

  const normalizedPayload = (input.normalized || input) as {
    legs?: Array<Record<string, unknown>>;
    departure_airport?: string;
    destination_airport?: string;
    arrival_airport?: string;
  };

  const rawCodes = new Set<string>();
  const addCode = (val: unknown) => {
    const c = normalize(val);
    if (c.length >= 3) rawCodes.add(c);
  };

  addCode(normalizedPayload.departure_airport);
  addCode(normalizedPayload.destination_airport);
  addCode(normalizedPayload.arrival_airport);

  if (Array.isArray(normalizedPayload.legs)) {
    for (const leg of normalizedPayload.legs) {
      if (!leg || typeof leg !== 'object') continue;
      addCode(leg.departure_airport);
      addCode(leg.arrival_airport);
      addCode(leg.from);
      addCode(leg.to);
      addCode(leg.dep);
      addCode(leg.arr);
    }
  }

  const resolvedCountries = await Promise.all(
    Array.from(rawCodes).map((code) => lookupCountryForAirportCode(code)),
  );
  const sovereignCountries = Array.from(
    new Set(resolvedCountries.filter((c): c is string => Boolean(c))),
  ).sort();

  const count = sovereignCountries.length;
  const permitRequired = count > 1;
  const jurisdictionType: RouteClassification['jurisdiction_type'] =
    count === 0 ? 'UNKNOWN' : count === 1 ? 'DOMESTIC' : 'INTERNATIONAL';

  return {
    ok: true,
    source: 'SUPABASE_AIRPORTS',
    classification: {
      jurisdiction_type: jurisdictionType,
      permit_required: permitRequired,
      permit_deadline_hours: permitRequired ? 48 : 0,
      detected_countries_count: count,
      sovereign_countries: sovereignCountries,
    },
  };
}
