import type { MissionEngagement, AircraftRecord } from '../types.ts';
import { getSupabaseAdmin } from './supabase.ts';
import { store } from '../store.ts';
import { computeCrewCredentialState, isDocNonExpired, isDocumentCurrentlyValid } from '../stateEngine.ts';
import { resolveAirportByCode } from './airfields.ts';

type FindingSeverity = 'INFO' | 'ATTENTION' | 'CRITICAL_REVIEW';
type MissionFinding = {
  code: string;
  severity: FindingSeverity;
  title: string;
  message: string;
  action_required: string | null;
  evidence_refs: string[];
};

type WeatherPoint = {
  label: string;
  latitude: number;
  longitude: number;
  forecast: Record<string, unknown> | null;
  aviation?: Record<string, unknown> | null;
  error?: string;
};

type WeatherServiceBinding = {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
};
let WEATHER_INTELLIGENCE_BINDING: WeatherServiceBinding | null = null;

export function setWeatherIntelligenceBinding(binding?: WeatherServiceBinding): void {
  WEATHER_INTELLIGENCE_BINDING = binding || null;
}

const WEATHER_CACHE = new Map<string, { expiresAt: number; value: unknown }>();
const WEATHER_CACHE_TTL_MS = 8 * 60 * 1000;
const WEATHER_CACHE_MAX_ENTRIES = 256;
const WEATHER_TIMEOUT_MS = 9000;

async function fetchJson(url: string): Promise<any> {
  const cached = WEATHER_CACHE.get(url);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEATHER_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': '15D-Wings-OCC-Mission-Intelligence/1.0' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Weather provider returned HTTP ${response.status}`);
    const value = await response.json();
    const now = Date.now();
    for (const [key, entry] of WEATHER_CACHE) {
      if (entry.expiresAt <= now) WEATHER_CACHE.delete(key);
    }
    while (WEATHER_CACHE.size >= WEATHER_CACHE_MAX_ENTRIES) {
      const oldestKey = WEATHER_CACHE.keys().next().value;
      if (!oldestKey) break;
      WEATHER_CACHE.delete(oldestKey);
    }
    WEATHER_CACHE.set(url, { expiresAt: now + WEATHER_CACHE_TTL_MS, value });
    return value;
  } finally {
    clearTimeout(timer);
  }
}

function safeDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function hasExplicitTimezone(value: string | null | undefined): boolean {
  return typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value.trim());
}

export function missionDepartureDate(mission: MissionEngagement): string | null {
  const operatingWindow = String(mission.operating_window_start || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(operatingWindow)) return operatingWindow;
  if (operatingWindow.includes('T')) {
    if (hasExplicitTimezone(operatingWindow)) {
      const parsedWindow = safeDate(operatingWindow);
      if (parsedWindow) return parsedWindow.slice(0, 10);
    }
    const fallbackDate = String(mission.departure_date || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(fallbackDate) ? fallbackDate : null;
  }
  const departureDate = String(mission.departure_date || '').trim();
  const parsed = safeDate(departureDate);
  if (parsed) return parsed.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(departureDate) ? departureDate : null;
}

/**
 * Build a bounded great-circle corridor sample. These points are weather
 * screening coordinates only; they are not a filed route or aircraft trajectory.
 */
export function buildRouteWeatherPoints(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number },
): Array<{ label: string; lat: number; lon: number }> {
  const toRad = (value: number) => value * Math.PI / 180;
  const toDeg = (value: number) => value * 180 / Math.PI;
  const lat1 = toRad(a.lat);
  const lon1 = toRad(a.lon);
  const lat2 = toRad(b.lat);
  const lon2 = toRad(b.lon);
  const delta = 2 * Math.asin(Math.sqrt(
    Math.sin((lat2 - lat1) / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin((lon2 - lon1) / 2) ** 2,
  ));
  const distanceNm = delta * 3440.065;
  const count = Math.max(2, Math.min(3, Math.ceil(distanceNm / 1200) + 1));
  const sinDelta = Math.sin(delta);
  const points = Array.from({ length: count }, (_, index) => {
    const fraction = count === 1 ? 0 : index / (count - 1);
    if (delta < 1e-8) return { lat: a.lat, lon: a.lon, fraction };
    const left = Math.sin((1 - fraction) * delta) / sinDelta;
    const right = Math.sin(fraction * delta) / sinDelta;
    const x = left * Math.cos(lat1) * Math.cos(lon1) + right * Math.cos(lat2) * Math.cos(lon2);
    const y = left * Math.cos(lat1) * Math.sin(lon1) + right * Math.cos(lat2) * Math.sin(lon2);
    const z = left * Math.sin(lat1) + right * Math.sin(lat2);
    return { lat: toDeg(Math.atan2(z, Math.sqrt(x * x + y * y))), lon: toDeg(Math.atan2(y, x)), fraction };
  });
  return points.map((point, index) => ({
    label: index === 0 ? 'DEPARTURE' : index === points.length - 1 ? 'DESTINATION' : `ENROUTE_SAMPLE_${index}`,
    lat: Number(point.lat.toFixed(5)),
    lon: Number(point.lon.toFixed(5)),
  }));
}

export function hasWeatherProductData(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && typeof value === 'object' && Object.keys(value as Record<string, unknown>).length > 0);
}

async function getWeatherIntelligencePoint(
  label: string,
  latitude: number,
  longitude: number,
  targetDate: string,
  icao?: string,
  targetTimestamp?: string,
): Promise<WeatherPoint> {
  if (!WEATHER_INTELLIGENCE_BINDING) {
    return {
      label, latitude, longitude, forecast: null,
      aviation: icao ? await getAviationWeather(icao) : null,
      error: 'Central 15D Weather Intelligence service binding is not configured; only direct AviationWeather.gov station fallback was attempted.',
    };
  }
  const endpoint = new URL('https://15d-weather-intelligence.internal/v1/point');
  endpoint.searchParams.set('lat', String(latitude));
  endpoint.searchParams.set('lon', String(longitude));
    if (icao) endpoint.searchParams.set('icao', icao);
  try {
    const response = await WEATHER_INTELLIGENCE_BINDING.fetch(new Request(endpoint.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }));
    if (!response.ok) throw new Error('Central weather service returned HTTP ' + response.status);
    const payload = await response.json() as Record<string, any>;
    const general = payload.general_weather || {};
    const dailyRows = Array.isArray(general.daily) ? general.daily : [];
    let localTargetDate = targetDate;
    if (targetTimestamp && general.time_zone) {
      const instant = new Date(targetTimestamp);
      if (Number.isFinite(instant.getTime())) {
        try {
          const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: general.time_zone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).formatToParts(instant);
          const dateParts = Object.fromEntries(parts.map((part) => [part.type, part.value]));
          localTargetDate = `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
        } catch {
          // Keep the supplied mission date if provider timezone conversion is unavailable.
        }
      }
    }
    const targetForecast = dailyRows.find((row: any) => String(row.date || '') === localTargetDate) || null;
    const summary = {
      minimum_temperature_c: targetForecast?.temp_min_c ?? null,
      maximum_temperature_c: targetForecast?.temp_max_c ?? null,
      precipitation_mm_total: targetForecast?.precipitation_mm ?? null,
      maximum_snowfall_cm_per_hour: null,
      maximum_cloud_cover_pct: targetForecast?.max_cloud_cover_pct ?? null,
      minimum_visibility_m: typeof targetForecast?.min_visibility_km === 'number' ? targetForecast.min_visibility_km * 1000 : null,
      maximum_wind_speed_kmh: targetForecast?.max_wind_speed_kmh ?? null,
      maximum_wind_gust_kmh: targetForecast?.max_wind_gust_kmh ?? null,
      maximum_thunderstorm_probability_pct: targetForecast?.max_thunderstorm_probability_pct ?? null,
      possible_icing_indicator_hours: [],
      pressure_level_icing_indicators: [],
      freezing_precipitation_hours: [],
      forecast_days_for_target_date: targetForecast ? 1 : 0,
    };
    return {
      label, latitude, longitude,
      aviation: payload.aviation || null,
      forecast: general.status === 'AVAILABLE' || general.status === 'PARTIAL' ? {
        provider: 'GOOGLE_WEATHER_API',
        model_time_zone: general.time_zone || 'UTC',
        target_date: localTargetDate,
        current: general.current || null,
        hourly: [],
        daily: dailyRows,
        summary,
        freshness: payload.freshness || null,
        aviation_weather: payload.aviation || null,
      } : null,
      error: general.status === 'NOT_CONFIGURED' ? 'Google Weather API key is not configured on the central service.'
        : general.status === 'UNAVAILABLE' || general.status === 'ERROR' ? 'Google general-weather data is currently unavailable.'
        : !targetForecast ? 'Google Weather has no daily forecast for the requested mission date (forecast horizon is limited).' : undefined,
    };
  } catch (error) {
    return {
      label, latitude, longitude, forecast: null,
      aviation: icao ? await getAviationWeather(icao) : null,
      error: error instanceof Error ? error.message : 'Central weather service request failed.',
    };
  }
}

async function getAviationWeather(icao: string): Promise<Record<string, unknown>> {
  const code = String(icao || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]{4}$/.test(code)) return { station: code, status: 'UNAVAILABLE', reason: 'A four-character ICAO station code is required.' };
  const root = 'https://aviationweather.gov/api/data';
  const [metar, taf] = await Promise.allSettled([
    fetchJson(`${root}/metar?ids=${code}&format=json`),
    fetchJson(`${root}/taf?ids=${code}&format=json`),
  ]);
  const metarData = metar.status === 'fulfilled' ? metar.value : null;
  const tafData = taf.status === 'fulfilled' ? taf.value : null;
  const metarAvailable = hasWeatherProductData(metarData);
  const tafAvailable = hasWeatherProductData(tafData);
  return {
    station: code,
    metar: metarData,
    taf: tafData,
    metar_available: metarAvailable,
    taf_available: tafAvailable,
    status: metarAvailable && tafAvailable ? 'AVAILABLE' : metarAvailable || tafAvailable ? 'PARTIAL' : 'UNAVAILABLE',
    provider: 'AVIATIONWEATHER_GOV',
  };
}

function structuredRecordList(value: unknown): Array<Record<string, unknown>> {
  let candidate = value;
  if (typeof candidate === 'string') {
    try { candidate = JSON.parse(candidate); } catch { return []; }
  }
  if (!Array.isArray(candidate)) return [];
  return candidate.filter((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === 'object' && !Array.isArray(item),
  );
}

function recordText(record: Record<string, unknown>): string {
  return [
    record.description, record.defect, record.item, record.maintenance_item,
    record.defect_description, record.system, record.ata_chapter,
    record.mel_reference, record.operational_restrictions,
  ].map((value) => typeof value === 'string' ? value : JSON.stringify(value || '')).join(' ');
}

function extractedStringArray(value: unknown): string[] {
  let candidate = value;
  if (typeof candidate === 'string') {
    const textValue = candidate;
    try { candidate = JSON.parse(textValue); } catch {
      return textValue.split(/[\\n,;]+/).map((item: string) => item.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(candidate)) return [];
  return candidate.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
}

function normalisePersonName(value: string): string {
  return value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
}

function normaliseAircraftType(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function recordIsExplicitlyOpen(record: Record<string, unknown>): boolean {
  const status = String(record.status || record.record_status || record.defect_status || record.rectification_status || '').toUpperCase();
  return ['OPEN', 'DEFERRED', 'OUTSTANDING', 'PENDING', 'MEL_DEFERRED'].includes(status);
}

function includesAny(value: unknown, words: string[]): boolean {
  const text = typeof value === 'string' ? value.toLowerCase() : JSON.stringify(value || {}).toLowerCase();
  return words.some((word) => text.includes(word));
}

export async function assessMissionIntelligence(params: {
  organisationId: string;
  actorId: string;
  requestId: string;
  mission: MissionEngagement;
  aircraft: AircraftRecord;
  checkpoint?: 'T48' | 'T24' | 'T6';
}): Promise<Record<string, unknown>> {
  const { mission, aircraft } = params;
  const client = getSupabaseAdmin();
  if (!client) throw new Error('DURABLE_MAINTENANCE_STORAGE_UNAVAILABLE');

  const aircraftUuid = String(aircraft.uuid || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(aircraftUuid)) {
    throw new Error('AIRCRAFT_UUID_MISSING: Selected aircraft has no durable aircraft UUID for maintenance evidence lookup.');
  }
  const targetDate = missionDepartureDate(mission);
  const departureInstant = hasExplicitTimezone(mission.operating_window_start)
    ? safeDate(mission.operating_window_start)
    : null;
  const findings: MissionFinding[] = [];
  const add = (finding: MissionFinding) => findings.push(finding);
  const operatorDocuments = store.documents.filter((doc) =>
    doc.organisation_id === params.organisationId && doc.scope === 'operator' && doc.status !== 'SUPERSEDED',
  );
  const aircraftEligibilityDocuments = store.documents.filter((doc) =>
    doc.organisation_id === params.organisationId &&
    doc.scope === 'fleet' &&
    doc.aircraft_uuid === aircraftUuid &&
    doc.status !== 'SUPERSEDED',
  );
  const verifiedDocument = (documents: typeof store.documents, type: string) =>
    documents.find((doc) => doc.document_type === type && isDocumentCurrentlyValid(doc)) || null;
  const requiredOperatorEvidence = [
    { type: 'AIR_OPERATOR_CERTIFICATE', label: 'Air Operator Certificate' },
    { type: 'OPERATIONS_SPECIFICATIONS', label: 'Operations Specifications' },
    { type: 'INSURANCE_CERTIFICATE', label: 'Aviation insurance certificate' },
  ];
  const operatorEvidenceSnapshot = requiredOperatorEvidence.map((item) => {
    const document = verifiedDocument(operatorDocuments, item.type);
    if (!document) add({
      code: 'OPERATOR_CORE_EVIDENCE_MISSING',
      severity: 'ATTENTION',
      title: `${item.label} needs attention`,
      message: `A current accepted ${item.label.toLowerCase()} was not found in the operator's verified document vault.`,
      action_required: `Upload or renew the ${item.label.toLowerCase()} in the operator profile. Once accepted, it is reused for subsequent missions.`,
      evidence_refs: [],
    });
    return { document_type: item.type, present_and_current: Boolean(document), document_id: document?.id || null };
  });
  const requiredAircraftEvidence = [
    { type: 'AIRCRAFT_REGISTRATION_CERT', label: 'Aircraft registration certificate' },
    { type: 'CERTIFICATE_OF_AIRWORTHINESS', label: 'Certificate of Airworthiness' },
    { type: 'RADIO_LICENCE', label: 'Aircraft radio licence' },
  ];
  const aircraftEvidenceSnapshot = requiredAircraftEvidence.map((item) => {
    const document = verifiedDocument(aircraftEligibilityDocuments, item.type);
    if (!document) add({
      code: 'AIRCRAFT_CORE_EVIDENCE_MISSING',
      severity: 'ATTENTION',
      title: `${item.label} needs attention`,
      message: `A current accepted ${item.label.toLowerCase()} was not found for aircraft ${aircraft.registration}.`,
      action_required: `Upload or renew the ${item.label.toLowerCase()} on this aircraft record. Once accepted, it is reused for subsequent missions.`,
      evidence_refs: [],
    });
    return { document_type: item.type, present_and_current: Boolean(document), document_id: document?.id || null };
  });
  const aircraftAuthorization = store.operatorAircraftAuthorizations.find((authorization) =>
    authorization.operator_id === params.organisationId &&
    authorization.aircraft_uuid === aircraftUuid &&
    authorization.status === 'ACTIVE' &&
    isDocNonExpired(authorization.valid_until),
  ) || null;
  if (!aircraftAuthorization) add({
    code: 'AIRCRAFT_OPERATOR_AUTHORIZATION_NOT_CONFIRMED',
    severity: 'ATTENTION',
    title: 'Operator-aircraft authorization needs confirmation',
    message: 'No current active operator authorization record was found linking this aircraft to the operator.',
    action_required: 'Confirm ownership, lease or other operating authority and complete the operator-aircraft authorization record.',
    evidence_refs: [],
  });
  const eligibilitySnapshot = {
    operator: operatorEvidenceSnapshot,
    aircraft: aircraftEvidenceSnapshot,
    operator_aircraft_authorization: Boolean(aircraftAuthorization),
  };

  if (!targetDate) {
    add({
      code: 'MISSION_DEPARTURE_TIME_UNRESOLVED', severity: 'ATTENTION',
      title: 'Departure timing needs confirmation',
      message: 'The mission departure date or operating window could not be interpreted. Weather cannot be matched reliably to the flight date.',
      action_required: 'Confirm the mission departure date and operating window.',
      evidence_refs: [],
    });
  }
  if (String(mission.operating_window_start || '').includes('T') && !hasExplicitTimezone(mission.operating_window_start)) {
    add({
      code: 'MISSION_DEPARTURE_TIMEZONE_AMBIGUOUS', severity: 'ATTENTION',
      title: 'Departure time needs a timezone',
      message: 'The operating-window timestamp has no explicit UTC offset or Z suffix. The system will not guess the local departure time for maintenance-limit comparisons or scheduled checkpoints.',
      action_required: 'Confirm the departure time with its airport-local timezone or an explicit UTC offset.',
      evidence_refs: [],
    });
  }

  const [departureAirport, arrivalAirport, maintenanceResult, maintenanceStatusResult] = await Promise.all([
    resolveAirportByCode(mission.departure_airport),
    resolveAirportByCode(mission.arrival_airport),
    client.from('aircraft_maintenance_records').select('*').eq('aircraft_id', aircraftUuid).order('opened_at', { ascending: false }).limit(100),
    client.from('aircraft_maintenance_status').select('*').eq('aircraft_id', aircraftUuid).maybeSingle(),
  ]);
  if (maintenanceResult.error) throw new Error('MAINTENANCE_RECORD_LOOKUP_FAILED: ' + maintenanceResult.error.message);
  if (maintenanceStatusResult.error) throw new Error('MAINTENANCE_STATUS_LOOKUP_FAILED: ' + maintenanceStatusResult.error.message);

  const maintenanceRecords = maintenanceResult.data || [];
  const maintenanceStatus = maintenanceStatusResult.data || null;
  const aircraftDocuments = store.documents
    .filter((doc) =>
      doc.organisation_id === params.organisationId &&
      doc.scope === 'fleet' &&
      doc.aircraft_uuid === aircraftUuid &&
      doc.status !== 'SUPERSEDED',
    )
    .map((doc) => {
      const event = store.documentIntelligenceEvents.find((item) => item.event_id === doc.latest_event_id) || null;
      return {
        id: doc.id,
        doc_type: doc.document_type,
        status: doc.status,
        document_event_id: doc.latest_event_id,
        created_at: doc.updated_at,
        issue_date: doc.issued_at,
        intelligence: event ? {
          structured_data: event.structured_extraction || {},
          created_at: event.created_at,
          validation_decision: event.validation_decision,
          authenticity_status: event.authenticity_status,
        } : null,
      };
    });
  const evidenceDate = (doc: any) => {
    const fields = doc.intelligence?.structured_data || {};
    const issueDate = safeDate(String(fields.issue_date || fields.effective_date || doc.issue_date || ''));
    return issueDate || safeDate(doc.created_at) || '';
  };
  const sortedDocuments = [...aircraftDocuments].sort((a: any, b: any) =>
    evidenceDate(b).localeCompare(evidenceDate(a)),
  );
  const openRecords = maintenanceRecords.filter((record: any) =>
    !['CLOSED', 'RECTIFIED', 'CANCELLED', 'RESOLVED'].includes(String(record.record_status || '').toUpperCase()),
  );
  const latestMel = sortedDocuments.find((doc: any) => ['AIRCRAFT_MEL', 'MEL'].includes(String(doc.doc_type).toUpperCase()));
  const latestMaintenanceLog = sortedDocuments.find((doc: any) => ['LATEST_MAINTENANCE_LOG', 'MAINTENANCE_LOG'].includes(String(doc.doc_type).toUpperCase()));
  const latestMaintenanceRelease = sortedDocuments.find((doc: any) => String(doc.doc_type).toUpperCase() === 'MAINTENANCE_RELEASE');
  const logStructured = (latestMaintenanceLog?.intelligence?.structured_data || {}) as Record<string, any>;
  const extractedLogEntries = [
    ...structuredRecordList(logStructured.repeated_records || logStructured.additional_fields?.repeated_records),
    ...structuredRecordList(logStructured.table_data || logStructured.additional_fields?.table_data),
    ...structuredRecordList(logStructured.maintenance_entries || logStructured.additional_fields?.maintenance_entries),
    ...structuredRecordList(logStructured.defects || logStructured.additional_fields?.defects),
  ];
  const latestLogIssueDate = safeDate(String(logStructured.issue_date || logStructured.additional_fields?.issue_date || latestMaintenanceLog?.issue_date || ''));
  const latestMaintenanceRecordAt = safeDate(maintenanceRecords[0]?.opened_at);
  if (latestMaintenanceLog && !latestLogIssueDate) add({
    code: 'MAINTENANCE_LOG_DATE_UNVERIFIABLE',
    severity: 'ATTENTION',
    title: 'Maintenance log date could not be established',
    message: 'A maintenance log is on file, but its issue date could not be extracted or matched to the submitted record. The system cannot establish whether it is the latest available log.',
    action_required: 'Ask the operator maintenance department to confirm the log issue date and provide a dated current copy if necessary.',
    evidence_refs: [String(latestMaintenanceLog.id)],
  });
  if (latestLogIssueDate && latestMaintenanceRecordAt && latestLogIssueDate < latestMaintenanceRecordAt) add({
    code: 'MAINTENANCE_LOG_PREDATES_LATEST_RECORDED_WORK',
    severity: 'ATTENTION',
    title: 'Uploaded maintenance log predates a later recorded maintenance event',
    message: 'The latest uploaded maintenance log appears older than a maintenance event already recorded in the aircraft maintenance register.',
    action_required: 'Ask the maintenance department for the most recent log covering the later maintenance event, or confirm that the uploaded log is the current controlled record.',
    evidence_refs: latestMaintenanceLog?.id ? [String(latestMaintenanceLog.id)] : [],
  });
  const explicitlyOpenLogEntries = extractedLogEntries.filter(recordIsExplicitlyOpen);
  const unclassifiedLogEntries = extractedLogEntries.filter((record) =>
    Boolean(recordText(record).trim()) && !recordIsExplicitlyOpen(record) &&
    !['CLOSED', 'RECTIFIED', 'CANCELLED', 'RESOLVED'].includes(String(record.status || record.record_status || record.defect_status || '').toUpperCase()),
  );
  const crewManifest = (mission.evidence || []).find((item) => item.evidence_type === 'CREW_MANIFEST');
  const crewManifestEvent = crewManifest?.document_intelligence_event_id
    ? store.documentIntelligenceEvents.find((item) => item.event_id === crewManifest.document_intelligence_event_id)
    : null;
  const crewFields = (crewManifestEvent?.structured_extraction || {}) as Record<string, any>;
  const crewNames = extractedStringArray(
    crewFields.crew_member_names || crewFields.additional_fields?.crew_member_names,
  );
  const crewRoles = extractedStringArray(
    crewFields.crew_roles || crewFields.additional_fields?.crew_roles,
  );
  const crewMembers = crewNames.map((name, index) => {
    const normalizedName = normalisePersonName(name);
    const person = store.personnel.find((item) =>
      item.organisation_id === params.organisationId &&
      normalisePersonName(item.full_name) === normalizedName,
    );
    if (!person) return { name, role: crewRoles[index] || null, matched: false, readiness: 'NOT_IN_OPERATOR_REGISTER' };
    const credential = computeCrewCredentialState(person);
    const memberDocs = store.crewDocuments.filter((doc) =>
      doc.organisation_id === params.organisationId &&
      doc.stakeholder_id === person.id &&
      doc.status !== 'SUPERSEDED',
    );
    const typeRatingDocs = memberDocs.filter((doc) =>
      doc.document_type === 'TYPE_RATING_ENDORSEMENT' && isDocumentCurrentlyValid(doc),
    );
    const expectedType = normaliseAircraftType(aircraft.model);
    const matchingTypeRating = typeRatingDocs.some((doc) => {
      const event = store.documentIntelligenceEvents.find((item) => item.event_id === doc.latest_event_id);
      const fields = (event?.structured_extraction || {}) as Record<string, any>;
      const rating = normaliseAircraftType(String(
        fields.type_rating || fields.aircraft_type || fields.additional_fields?.type_rating || '',
      ));
      return Boolean(rating && expectedType && (rating.includes(expectedType) || expectedType.includes(rating)));
    });
    return {
      name,
      role: person.role,
      matched: true,
      readiness: credential.credential_readiness,
      credential_summary: credential.credential_summary,
      type_rating_evidence_found: matchingTypeRating,
    };
  });
  const crewSnapshot = {
    manifest_present: Boolean(crewManifest),
    manifest_status: crewManifest?.status || null,
    extracted_crew_names: crewNames,
    extracted_crew_roles: crewRoles,
    members: crewMembers,
    note: 'Crew names are matched to the operator personnel register. Credentials are evidence checks, not a substitute for operator crew assignment and licensing review.',
  };

  const passengerManifest = (mission.evidence || []).find((item) => item.evidence_type === 'PASSENGER_MANIFEST');
  if (mission.passenger_count > 0 && (!passengerManifest || !['ACCEPTED', 'VERIFIED'].includes(String(passengerManifest.status).toUpperCase()))) add({
    code: 'PASSENGER_MANIFEST_REQUIRES_CONFIRMATION',
    severity: 'ATTENTION',
    title: 'Passenger manifest needs confirmation',
    message: 'This mission has passengers, but an accepted passenger manifest is not available in the mission evidence register.',
    action_required: 'Provide the passenger manifest in the operator’s approved format and confirm that names and travel details match the mission and applicable border requirements.',
    evidence_refs: passengerManifest?.id ? [String(passengerManifest.id)] : [],
  });
  if (!crewManifest || !crewNames.length) add({
    code: 'CREW_MANIFEST_NOT_CONFIRMED', severity: 'ATTENTION',
    title: 'Mission crew manifest needs confirmation',
    message: 'A current crew manifest with extractable crew names is not available for this mission.',
    action_required: 'Upload the assigned crew manifest when the crew is confirmed. Existing verified crew credentials will be reused; individual licence and medical documents do not need to be re-uploaded for each mission.',
    evidence_refs: crewManifest?.id ? [String(crewManifest.id)] : [],
  });
  if (crewManifest && !['ACCEPTED', 'VERIFIED'].includes(String(crewManifest.status).toUpperCase())) add({
    code: 'CREW_MANIFEST_REQUIRES_REVIEW', severity: 'ATTENTION',
    title: 'Crew manifest is awaiting review',
    message: 'The crew manifest is on file but has not reached an accepted or verified evidence status.',
    action_required: 'Confirm the extracted names and roles against the operator’s assigned crew roster.',
    evidence_refs: [String(crewManifest.id)],
  });
  for (const member of crewMembers) {
    if (!member.matched) {
      add({
        code: 'CREW_MEMBER_NOT_IN_OPERATOR_REGISTER', severity: 'ATTENTION',
        title: 'A manifest crew member is not in the operator personnel register',
        message: `${member.name} could not be matched to a personnel record for this operator.`,
        action_required: 'Confirm the crew member identity and complete their operator personnel onboarding before relying on their credentials.',
        evidence_refs: crewManifest?.id ? [String(crewManifest.id)] : [],
      });
    } else if (member.readiness !== 'READY') {
      add({
        code: 'CREW_CREDENTIALS_REQUIRE_REVIEW', severity: 'ATTENTION',
        title: `Crew credentials need attention: ${member.name}`,
        message: String(member.credential_summary || 'One or more role-required crew credentials are missing, expired or awaiting review.'),
        action_required: 'Review the crew member’s existing licence, medical and identity records. Upload only the missing or updated credential.',
        evidence_refs: crewManifest?.id ? [String(crewManifest.id)] : [],
      });
    }
    if (member.matched && ['PIC_CAPTAIN', 'FIRST_OFFICER'].includes(String(member.role)) && !member.type_rating_evidence_found) {
      add({
        code: 'CREW_TYPE_RATING_REQUIRES_CONFIRMATION', severity: 'ATTENTION',
        title: `Confirm aircraft type rating for ${member.name}`,
        message: `No current type-rating evidence matching ${aircraft.model} was identified in the crew record. The system has not assumed the pilot is unqualified.`,
        action_required: 'Confirm the applicable aircraft type rating and recurrent qualification with the operator’s crew records before flight.',
        evidence_refs: crewManifest?.id ? [String(crewManifest.id)] : [],
      });
    }
  }
  if (!latestMel) add({
    code: 'AIRCRAFT_MEL_NOT_ON_FILE', severity: 'ATTENTION',
    title: 'Approved aircraft MEL not on file',
    message: `The current Minimum Equipment List for ${aircraft.registration} is not present in the aircraft evidence register.`,
    action_required: 'Upload the current approved MEL for this aircraft. It only needs to be uploaded once and can be reused for subsequent missions while current.',
    evidence_refs: [],
  });
  if (!latestMaintenanceLog) add({
    code: 'LATEST_MAINTENANCE_LOG_NOT_ON_FILE', severity: 'ATTENTION',
    title: 'Latest maintenance log requested',
    message: `The latest maintenance log from the maintenance department for ${aircraft.registration} has not been supplied.`,
    action_required: 'Ask the maintenance department to provide the most recent aircraft maintenance log. A new upload is only needed when the record is updated.',
    evidence_refs: [],
  });
  for (const [label, document] of [
    ['approved MEL', latestMel],
    ['latest maintenance log', latestMaintenanceLog],
    ['maintenance release', latestMaintenanceRelease],
  ] as Array<[string, any]>) {
    if (document && !['VERIFIED', 'ACCEPTED'].includes(String(document.status || '').toUpperCase())) {
      add({
        code: 'MAINTENANCE_EVIDENCE_REQUIRES_REVIEW',
        severity: 'ATTENTION',
        title: `${label} requires document review`,
        message: `The latest ${label} is on file but its current OCC document status is ${String(document.status || 'UNKNOWN')}. Presence alone does not establish that the evidence is accepted or current.`,
        action_required: 'Review the extraction findings and have the operator’s authorised maintenance/compliance personnel confirm the evidence and its applicability.',
        evidence_refs: [String(document.id)],
      });
    }
  }
  if (['AOG_DEFECT', 'DUE_INSPECTION'].includes(String(aircraft.maintenance_status))) add({
    code: 'AIRCRAFT_MAINTENANCE_STATUS_CRITICAL',
    severity: 'CRITICAL_REVIEW',
    title: 'Aircraft maintenance status requires priority review',
    message: `The OCC aircraft record currently shows ${aircraft.maintenance_status}. This status must be resolved or formally assessed by authorised maintenance personnel.`,
    action_required: 'Refer the aircraft to maintenance control. Confirm rectification, inspection status and the authorised maintenance disposition before the mission.',
    evidence_refs: [],
  });
  else if (aircraft.maintenance_status !== 'MAINTENANCE_READY') add({
    code: 'AIRCRAFT_MAINTENANCE_STATUS_NOT_READY',
    severity: 'ATTENTION',
    title: 'Aircraft maintenance status is not marked ready',
    message: `The OCC aircraft record currently shows maintenance status ${aircraft.maintenance_status}. Mission Intelligence does not change this status.`,
    action_required: 'Ask the operator’s maintenance department to review and update the authoritative aircraft maintenance status when appropriate.',
    evidence_refs: [],
  });
  if (!latestMaintenanceRelease) add({
    code: 'MAINTENANCE_RELEASE_NOT_ON_FILE', severity: 'ATTENTION',
    title: 'Maintenance release evidence not found',
    message: 'No maintenance release evidence is linked to the selected aircraft in the current evidence register.',
    action_required: 'Confirm the applicable current maintenance release / certificate of release to service with the operator’s authorised maintenance personnel.',
    evidence_refs: [],
  });
  if (!maintenanceStatus || String(maintenanceStatus.assessment_status || '').toUpperCase() === 'NOT_ASSESSED') add({
    code: 'MAINTENANCE_STATUS_NOT_ASSESSED', severity: 'ATTENTION',
    title: 'Maintenance status has not been assessed',
    message: 'The aircraft maintenance status register does not contain a completed assessment.',
    action_required: 'Have the operator’s maintenance department review the aircraft status and update the maintenance record.',
    evidence_refs: [],
  });
  const serviceabilityStatus = String(maintenanceStatus?.serviceability_status || '').toUpperCase();
  if (serviceabilityStatus === 'UNSERVICEABLE') add({
    code: 'AIRCRAFT_RECORDED_UNSERVICEABLE',
    severity: 'CRITICAL_REVIEW',
    title: 'Aircraft maintenance register records the aircraft as unserviceable',
    message: 'The authoritative maintenance status register currently records this aircraft as UNSERVICEABLE.',
    action_required: 'Do not treat this assessment as clearance. Refer the aircraft to the operator’s authorised maintenance control for rectification and formal status update.',
    evidence_refs: [],
  });
  else if (serviceabilityStatus && !['SERVICEABLE', 'SERVICEABLE_WITH_LIMITATIONS', 'MAINTENANCE_READY'].includes(serviceabilityStatus)) add({
    code: 'AIRCRAFT_SERVICEABILITY_STATUS_REQUIRES_REVIEW',
    severity: 'ATTENTION',
    title: 'Aircraft serviceability status needs review',
    message: `The maintenance status register reports ${serviceabilityStatus}.`,
    action_required: 'Have maintenance control confirm the current serviceability state and any applicable limitations.',
    evidence_refs: [],
  });
  if (Number(maintenanceStatus?.open_defect_count || 0) > openRecords.length) add({
    code: 'MAINTENANCE_DEFECT_REGISTER_COUNT_MISMATCH',
    severity: 'ATTENTION',
    title: 'Maintenance defect count does not reconcile',
    message: 'The maintenance status summary reports more open defects than the detailed maintenance records returned for this aircraft.',
    action_required: 'Reconcile the maintenance status summary with the detailed defect register before relying on this assessment.',
    evidence_refs: [],
  });
  const nextInspectionDueAt = safeDate(maintenanceStatus?.next_inspection_due_at || aircraft.next_inspection_due);
  const nextInspectionDueHours = Number(maintenanceStatus?.next_inspection_due_hours);
  if ((nextInspectionDueAt && departureInstant && nextInspectionDueAt <= departureInstant) ||
    (Number.isFinite(nextInspectionDueHours) && nextInspectionDueHours > 0 &&
      Number(maintenanceStatus?.current_flight_hours || 0) >= nextInspectionDueHours)) add({
    code: 'NEXT_INSPECTION_LIMIT_REACHED',
    severity: 'CRITICAL_REVIEW',
    title: 'Next inspection may be due before the mission',
    message: 'The aircraft maintenance status indicates that a scheduled inspection time or flight-hour limit may be reached by the planned departure.',
    action_required: 'Ask maintenance control to confirm the applicable inspection interval, projected flight hours and maintenance disposition before the mission.',
    evidence_refs: [],
  });
  if (aircraft.reported_defects?.trim()) add({
    code: 'AIRCRAFT_REPORTED_DEFECTS_NEED_RECONCILIATION',
    severity: 'ATTENTION',
    title: 'Aircraft record contains reported defects',
    message: 'The aircraft profile contains reported defects that must be reconciled with the current maintenance log and approved deferred-defect/MEL register.',
    action_required: 'Ask maintenance control to confirm the current status of each reported defect and ensure it is represented in the authoritative maintenance records.',
    evidence_refs: [],
  });
  if (Number(maintenanceStatus?.open_mel_count || 0) > openRecords.filter((record: any) => Boolean(record.mel_reference)).length) add({
    code: 'OPEN_MEL_COUNT_MISMATCH',
    severity: 'ATTENTION',
    title: 'Open MEL item count does not reconcile',
    message: 'The maintenance status summary reports more open MEL items than the detailed maintenance records returned for this aircraft.',
    action_required: 'Reconcile the current MEL item register with the detailed maintenance records and the latest approved MEL.',
    evidence_refs: latestMel ? [String(latestMel.id)] : [],
  });
  if (maintenanceStatus?.overdue_maintenance === true) add({
    code: 'OVERDUE_MAINTENANCE_RECORDED', severity: 'CRITICAL_REVIEW',
    title: 'Overdue maintenance is recorded',
    message: 'The aircraft maintenance status register indicates overdue maintenance. This requires review by authorised maintenance personnel before the mission proceeds.',
    action_required: 'Resolve or formally assess the overdue maintenance status and provide the authorised maintenance disposition.',
    evidence_refs: [],
  });
  if (openRecords.length) add({
    code: 'OPEN_MAINTENANCE_ITEMS', severity: 'ATTENTION',
    title: `${openRecords.length} open maintenance item(s) recorded`,
    message: 'The aircraft has open or deferred maintenance records. These are not automatically disqualifying; each item must be checked against its approved deferral conditions and the proposed mission.',
    action_required: 'Review each open item, its MEL reference, rectification deadline, flight-hour/cycle limits and operational restrictions.',
    evidence_refs: openRecords.map((record: any) => String(record.id)),
  });
  if (explicitlyOpenLogEntries.length) add({
    code: 'OPEN_DEFECTS_EXTRACTED_FROM_LATEST_LOG', severity: 'ATTENTION',
    title: 'Open or deferred items appear in the latest maintenance log',
    message: 'The latest uploaded maintenance log contains entries marked open, deferred or outstanding. These entries need reconciliation with the operator’s current defect register and approved MEL.',
    action_required: 'Confirm each extracted item’s current status, MEL reference, rectification interval and operational restrictions with maintenance control.',
    evidence_refs: latestMaintenanceLog?.id ? [String(latestMaintenanceLog.id)] : [],
  });
  if (unclassifiedLogEntries.length) add({
    code: 'MAINTENANCE_LOG_ENTRIES_NEED_STATUS_CONFIRMATION', severity: 'ATTENTION',
    title: 'Maintenance log entries need status confirmation',
    message: 'The latest maintenance log contains technical entries whose current rectification status could not be determined from the extracted fields. The system has not assumed that they are open or closed.',
    action_required: 'Have maintenance control confirm the current status of these entries and update the defect register where applicable.',
    evidence_refs: latestMaintenanceLog?.id ? [String(latestMaintenanceLog.id)] : [],
  });

  const melFields = (latestMel?.intelligence?.structured_data || {}) as Record<string, any>;
  const extractedMelRegistration = String(
    melFields.aircraft_registration || melFields.additional_fields?.aircraft_registration || '',
  ).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const selectedRegistration = String(aircraft.registration || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (latestMel && (!extractedMelRegistration || extractedMelRegistration !== selectedRegistration)) {
    add({
      code: 'MEL_AIRCRAFT_IDENTITY_REVIEW', severity: 'ATTENTION',
      title: 'Confirm MEL aircraft applicability',
      message: extractedMelRegistration
        ? 'The aircraft registration extracted from the MEL does not match the selected aircraft.'
        : 'The aircraft registration could not be confirmed from the MEL extraction.',
      action_required: 'Confirm the MEL revision and exact aircraft/configuration applicability with the operator’s maintenance department.',
      evidence_refs: [String(latestMel.id)],
    });
  }
  const extractedMelRevision = String(melFields.mel_revision || melFields.additional_fields?.mel_revision || '').trim();
  const revisionMismatches = openRecords.filter((record: any) =>
    record.mel_revision && extractedMelRevision &&
    String(record.mel_revision).trim().toLowerCase() !== extractedMelRevision.toLowerCase(),
  );
  if (revisionMismatches.length) add({
    code: 'MEL_REVISION_MISMATCH', severity: 'ATTENTION',
    title: 'Maintenance record and uploaded MEL revisions differ',
    message: 'One or more open maintenance records reference a different MEL revision from the latest uploaded MEL. The system cannot determine which deferral conditions apply.',
    action_required: 'Have maintenance control reconcile the MEL revision and each affected deferred item before the mission is assessed further.',
    evidence_refs: revisionMismatches.map((record: any) => String(record.id)).concat(latestMel ? [String(latestMel.id)] : []),
  });
  const overdueRecords = openRecords.filter((record: any) => {
    const dueAt = safeDate(record.due_at || record.mel_expires_at);
    const dueHours = Number(record.due_flight_hours);
    const dueCycles = Number(record.due_cycles);
    return Boolean((dueAt && departureInstant && dueAt <= departureInstant) ||
      (Number.isFinite(dueHours) && dueHours > 0 && Number(maintenanceStatus?.current_flight_hours || 0) >= dueHours) ||
      (Number.isFinite(dueCycles) && dueCycles > 0 && Number(maintenanceStatus?.current_cycles || 0) >= dueCycles));
  });
  if (overdueRecords.length) add({
    code: 'MAINTENANCE_LIMIT_REACHED_BEFORE_MISSION', severity: 'CRITICAL_REVIEW',
    title: 'A maintenance or deferral limit may be reached before departure',
    message: 'At least one open maintenance item appears to have a time, flight-hour or cycle limit at or before the planned departure. This requires confirmation against the approved maintenance programme and MEL.',
    action_required: 'Escalate to maintenance control to confirm the limit, current hours/cycles, rectification status and approved operational disposition.',
    evidence_refs: overdueRecords.map((record: any) => String(record.id)),
  });

  const weatherPoints: WeatherPoint[] = [];
  const weatherSnapshot: Record<string, unknown> = {
    provider_status: 'AVIATION_STATION_PRODUCTS_ONLY',
    route_forecast_status: 'UNAVAILABLE',
    target_date: targetDate,
    aviation_weather: {},
    route_points: [],
    limitations: [
      'AviationWeather.gov METAR and TAF are airport-station products and do not provide a complete en-route weather forecast.',
      'Station observations and forecasts do not replace the operator-approved aviation weather briefing, SIGMET/AIRMET, NOTAM or route/altitude review.',
      'Google Weather provides general weather information only; it is not an approved aviation weather briefing and does not provide a flight-level turbulence, wind-shear or icing assessment.',
      'Any sampled route coordinates are weather-screening points only; they are not the filed route or aircraft trajectory.',
    ],
  };

  // Aviation station products and general forecasts are retrieved through the shared central service.
  const aviationWeather: Record<string, any> = {};

  if (targetDate && departureAirport?.lat != null && departureAirport?.lon != null && arrivalAirport?.lat != null && arrivalAirport?.lon != null) {
    const points = buildRouteWeatherPoints(
      { lat: departureAirport.lat, lon: departureAirport.lon },
      { lat: arrivalAirport.lat, lon: arrivalAirport.lon },
    );
    const forecasts = await Promise.all(points.map((point, index) =>
      getWeatherIntelligencePoint(
        point.label, point.lat, point.lon, targetDate,
        index === 0 ? departureAirport.icao_code : index === points.length - 1 ? arrivalAirport.icao_code : undefined,
        mission.operating_window_start,
      ),
    ));
    weatherPoints.push(...forecasts);
    aviationWeather.departure = weatherPoints[0]?.aviation || null;
    aviationWeather.destination = weatherPoints[weatherPoints.length - 1]?.aviation || null;
    weatherSnapshot.aviation_weather = aviationWeather;
    if (aviationWeather.departure?.status !== 'AVAILABLE' || aviationWeather.destination?.status !== 'AVAILABLE') add({
      code: 'OFFICIAL_STATION_WEATHER_UNAVAILABLE', severity: 'ATTENTION',
      title: 'Official METAR/TAF station data is incomplete',
      message: 'AviationWeather.gov did not return both METAR and TAF products for both endpoint station identifiers. Some stations do not issue TAFs, and an IATA code cannot be used as an ICAO station identifier. Missing products have not been treated as favourable conditions.',
      action_required: 'Confirm the airport ICAO identifiers and obtain the applicable official station products and operator-approved route briefing.',
      evidence_refs: [],
    });
    weatherSnapshot.route_points = weatherPoints;
    const usableForecastPoints = weatherPoints.filter((point) => point.forecast && Number((point.forecast as any)?.summary?.forecast_days_for_target_date || 0) > 0).length;
    weatherSnapshot.route_forecast_status = usableForecastPoints === points.length ? 'AVAILABLE'
      : usableForecastPoints > 0 ? 'PARTIAL' : 'UNAVAILABLE';
    weatherSnapshot.provider_status = usableForecastPoints === points.length ? 'AVAILABLE' : usableForecastPoints > 0 ? 'PARTIAL' : 'AVIATION_STATION_PRODUCTS_ONLY';
    if (usableForecastPoints > 0 && usableForecastPoints < points.length) add({
      code: 'PARTIAL_ROUTE_WEATHER_COVERAGE', severity: 'ATTENTION',
      title: 'Weather coverage is incomplete along the route sample',
      message: `Forecast data was available at ${usableForecastPoints} of ${points.length} sampled route points. Missing points have not been treated as favourable conditions.`,
      action_required: 'Review official aviation weather products for the full route and request a refreshed assessment when missing forecast data becomes available.',
      evidence_refs: [],
    });
    if (!usableForecastPoints) add({
      code: 'WEATHER_FORECAST_UNAVAILABLE', severity: 'ATTENTION',
      title: 'Route-model forecast unavailable',
      message: 'Google general-weather forecasts were unavailable or not configured. AviationWeather.gov airport-station products were checked separately; they do not establish en-route conditions.',
      action_required: 'Use the operator-approved aviation weather briefing for the complete route and request a refreshed assessment when a route forecast source is available.',
      evidence_refs: [],
    });
  } else {
    const [departureStation, destinationStation] = await Promise.all([
      getAviationWeather(departureAirport?.icao_code || mission.departure_airport),
      getAviationWeather(arrivalAirport?.icao_code || mission.arrival_airport),
    ]);
    weatherSnapshot.aviation_weather = { departure: departureStation, destination: destinationStation };
    weatherSnapshot.provider_status = 'AVIATION_STATION_PRODUCTS_ONLY';
    weatherSnapshot.route_forecast_status = 'UNAVAILABLE';
    add({
      code: 'ROUTE_WEATHER_COORDINATES_UNAVAILABLE', severity: 'ATTENTION',
      title: 'Route weather could not be sampled',
      message: 'Airport coordinates or mission timing were unavailable, so a Google general-weather forecast could not be sampled. AviationWeather.gov station products were still requested independently.',
      action_required: 'Confirm both airport identifiers, the airport registry coordinates and the planned departure date.',
      evidence_refs: [],
    });
  }

  const summaries = weatherPoints.map((point) => (point.forecast as any)?.summary).filter(Boolean);
  const icingPoints = weatherPoints.filter((point) => {
    const summary = (point.forecast as any)?.summary;
    return Array.isArray(summary?.possible_icing_indicator_hours) && summary.possible_icing_indicator_hours.length > 0;
  });
  const snowPoints = weatherPoints.filter((point) => Number((point.forecast as any)?.summary?.maximum_snowfall_cm_per_hour || 0) > 0);
  const coldWetPoints = weatherPoints.filter((point) => {
    const summary = (point.forecast as any)?.summary;
    return typeof summary?.minimum_temperature_c === 'number' && summary.minimum_temperature_c <= 2 &&
      (Number(summary.precipitation_mm_total || 0) > 0 || Number(summary.maximum_snowfall_cm_per_hour || 0) > 0);
  });

  if (icingPoints.length) add({
    code: 'POTENTIAL_ICING_ENVIRONMENT', severity: 'ATTENTION',
    title: 'Potential icing environment indicated',
    message: 'Forecast surface and/or pressure-level temperature, moisture and cloud indicators suggest a possible icing environment at one or more sampled route points. This is not a definitive icing forecast and does not determine de-icing requirements.',
    action_required: 'Have the operator’s flight operations and maintenance personnel review official aviation weather, aircraft ice-protection capability, applicable MEL limitations and the approved de-icing/anti-icing procedures.',
    evidence_refs: [],
  });
  const freezingPrecipitationPoints = weatherPoints.filter((point) =>
    Array.isArray((point.forecast as any)?.summary?.freezing_precipitation_hours) &&
    (point.forecast as any).summary.freezing_precipitation_hours.length > 0,
  );
  if (freezingPrecipitationPoints.length) add({
    code: 'FREEZING_PRECIPITATION_INDICATED',
    severity: 'CRITICAL_REVIEW',
    title: 'Freezing precipitation code appears in the route forecast',
    message: 'The forecast includes a freezing drizzle or freezing rain weather code at one or more sampled points. This is a priority operational-weather review trigger.',
    action_required: 'Review current official METAR/TAF and applicable SIGMET products, aircraft ice-protection capability, operator winter-weather procedures and the approved de-icing/anti-icing plan with authorised flight operations personnel.',
    evidence_refs: [],
  });
  if (snowPoints.length || coldWetPoints.length) add({
    code: 'COLD_WET_OR_SNOW_CONDITIONS', severity: 'ATTENTION',
    title: 'Cold, wet or snow conditions indicated',
    message: 'Forecast data indicates snow or cold precipitation at one or more sampled points. Airport surface condition, runway contamination, braking action and ground de-icing considerations are not established by this forecast alone.',
    action_required: 'Review airport runway condition reports, operator winter-operations procedures, de-icing facilities and aircraft limitations.',
    evidence_refs: [],
  });

  const iceTerms = ['anti-ice', 'anti ice', 'de-ice', 'deice', 'ice protection', 'pitot heat', 'windshield heat', 'wing heat', 'engine inlet heat'];
  const tyreTerms = ['tyre', 'tire', 'brake', 'landing gear', 'anti skid', 'anti-skid'];
  const reportedDefectText = String(aircraft.reported_defects || '');
  const reportedIceDefect = includesAny(reportedDefectText, iceTerms) ? reportedDefectText : '';
  const reportedTyreDefect = includesAny(reportedDefectText, tyreTerms) ? reportedDefectText : '';
  const iceDefect = openRecords.find((record: any) =>
    includesAny(`${record.description || ''} ${record.ata_chapter || ''} ${record.mel_reference || ''} ${JSON.stringify(record.operational_restrictions || {})}`, iceTerms),
  ) || explicitlyOpenLogEntries.find((record) => includesAny(recordText(record), iceTerms)) || (reportedIceDefect ? { id: 'aircraft-reported-defects', description: reportedIceDefect } : null);
  if (icingPoints.length && iceDefect) add({
    code: 'WEATHER_MEL_ICE_PROTECTION_INTERSECTION', severity: 'CRITICAL_REVIEW',
    title: 'Weather indicator intersects with an open ice-protection defect',
    message: 'A possible icing environment is indicated and an open maintenance item appears to reference an ice-protection or heating system. The system cannot determine MEL dispatchability; the aircraft-specific approved MEL and operator procedures must be reviewed.',
    action_required: 'Escalate to the operator’s maintenance control and authorised flight operations personnel. Confirm the exact defect, approved MEL item, operating limitations, required procedures and mission applicability.',
    evidence_refs: [String(iceDefect.id), ...(latestMel ? [String(latestMel.id)] : [])],
  });

  const tyreDefect = openRecords.find((record: any) =>
    includesAny(`${record.description || ''} ${record.ata_chapter || ''} ${record.mel_reference || ''}`, tyreTerms),
  ) || explicitlyOpenLogEntries.find((record) => includesAny(recordText(record), tyreTerms)) || (reportedTyreDefect ? { id: 'aircraft-reported-defects', description: reportedTyreDefect } : null);
  if ((snowPoints.length || coldWetPoints.length) && tyreDefect) add({
    code: 'WEATHER_MAINTENANCE_GROUND_HANDLING_INTERSECTION', severity: 'CRITICAL_REVIEW',
    title: 'Weather indicator intersects with an open landing-gear or braking item',
    message: 'Cold/wet or snow conditions are indicated and an open maintenance item references tyres, brakes, anti-skid or landing gear. This is a review trigger, not a determination that the aircraft is unserviceable.',
    action_required: 'Ask authorised maintenance and flight operations personnel to assess the defect against the approved MEL, runway conditions, aircraft limitations and the planned operation.',
    evidence_refs: [String(tyreDefect.id)],
  });

  const assessmentStatus = findings.some((f) => f.severity === 'CRITICAL_REVIEW') ? 'CRITICAL_REVIEW'
    : findings.some((f) => f.severity === 'ATTENTION') ? 'ATTENTION'
    : 'INFORMATION';
  const now = new Date().toISOString();
  const routeSnapshot = {
    departure: { code: mission.departure_airport, name: departureAirport?.name || null, latitude: departureAirport?.lat ?? null, longitude: departureAirport?.lon ?? null },
    destination: { code: mission.arrival_airport, name: arrivalAirport?.name || null, latitude: arrivalAirport?.lat ?? null, longitude: arrivalAirport?.lon ?? null },
    aircraft: { id: aircraft.id, registration: aircraft.registration, model: aircraft.model, category: aircraft.aircraft_category },
    planned_departure_at: safeDate(mission.operating_window_start) || null,
    target_date: targetDate,
  };
  const maintenanceSnapshot = {
    aircraft_id: aircraftUuid,
    registration: aircraft.registration,
    status: maintenanceStatus,
    latest_mel: latestMel,
    latest_maintenance_log: latestMaintenanceLog,
    latest_maintenance_release: latestMaintenanceRelease,
    open_records: openRecords,
    extracted_latest_log_entries: extractedLogEntries,
    explicitly_open_log_entries: explicitlyOpenLogEntries,
    latest_maintenance_record_at: maintenanceRecords[0]?.opened_at || null,
    evidence_status: {
      mel_on_file: Boolean(latestMel),
      latest_maintenance_log_on_file: Boolean(latestMaintenanceLog),
      maintenance_release_on_file: Boolean(latestMaintenanceRelease),
    },
    note: 'Document presence and extracted fields do not independently prove authenticity, airworthiness or release to service.',
  };
  const insert = await client.from('mission_intelligence_assessments').insert({
    organisation_id: params.organisationId,
    mission_id: mission.id,
    mission_reference: mission.mission_reference,
    aircraft_id: aircraftUuid,
    aircraft_registration: aircraft.registration,
    assessment_status: assessmentStatus,
    planned_departure_at: safeDate(mission.operating_window_start),
    route_snapshot: routeSnapshot,
    weather_snapshot: weatherSnapshot,
    maintenance_snapshot: maintenanceSnapshot,
    crew_snapshot: crewSnapshot,
    findings,
    source_metadata: {
      weather_sources: [
        ...(weatherPoints.some((point) => point.forecast) ? ['Google Weather API (general weather conditions and forecasts)'] : []),
        'AviationWeather.gov METAR/TAF API',
      ],
      weather_assessed_at: now,
      scheduled_checkpoint: params.checkpoint || null,
      eligibility_snapshot: eligibilitySnapshot,
      crew_source: 'OCC mission crew manifest and operator personnel/credential registries',
      maintenance_source: 'Supabase aircraft maintenance and aircraft document registries',
      methodology: 'Rule-based screening; not an airworthiness determination or dispatch release.',
      forecast_summaries: summaries,
    },
    assessed_by: params.actorId,
    request_id: params.requestId,
    assessed_at: now,
  }).select('id,assessment_status,assessed_at').single();
  if (insert.error || !insert.data) throw new Error('MISSION_ASSESSMENT_PERSIST_FAILED: ' + (insert.error?.message || 'No assessment returned'));

  const logRows = findings.map((finding) => ({
    organisation_id: params.organisationId,
    mission_id: mission.id,
    mission_reference: mission.mission_reference,
    assessment_id: insert.data.id,
    event_type: finding.code,
    severity: finding.severity,
    message: finding.message,
    action_required: finding.action_required,
    event_payload: { title: finding.title, evidence_refs: finding.evidence_refs, aircraft_registration: aircraft.registration },
    actor_type: 'SYSTEM',
    actor_id: 'MISSION_INTELLIGENCE',
    occurred_at: now,
  }));
  if (params.checkpoint) logRows.push({
    organisation_id: params.organisationId,
    mission_id: mission.id,
    mission_reference: mission.mission_reference,
    assessment_id: insert.data.id,
    event_type: `MISSION_INTELLIGENCE_${params.checkpoint}_COMPLETED`,
    severity: 'SYSTEM',
    message: `Scheduled ${params.checkpoint} Mission Intelligence checkpoint completed.`,
    action_required: null,
    event_payload: { checkpoint: params.checkpoint, aircraft_registration: aircraft.registration },
    actor_type: 'SYSTEM',
    actor_id: 'MISSION_INTELLIGENCE_SCHEDULER',
    occurred_at: now,
  } as any);
  logRows.push({
    organisation_id: params.organisationId,
    mission_id: mission.id,
    mission_reference: mission.mission_reference,
    assessment_id: insert.data.id,
    event_type: 'MISSION_INTELLIGENCE_ASSESSMENT_COMPLETED',
    severity: 'SYSTEM',
    message: `Mission Intelligence assessment completed with status ${assessmentStatus}.`,
    action_required: null,
    event_payload: { finding_count: findings.length, aircraft_registration: aircraft.registration },
    actor_type: 'SYSTEM',
    actor_id: 'MISSION_INTELLIGENCE',
    occurred_at: now,
  } as any);
  const logInsert = await client.from('mission_operations_log').insert(logRows);
  if (logInsert.error) throw new Error('MISSION_OPERATIONS_LOG_PERSIST_FAILED: Assessment saved but append-only operations log write failed: ' + logInsert.error.message);

  return {
    assessment_id: insert.data.id,
    assessment_purpose: params.checkpoint ? `SCHEDULED_${params.checkpoint}` : 'MISSION_READINESS_AWARENESS',
    assessment_status: assessmentStatus,
    assessed_at: insert.data.assessed_at,
    mission_reference: mission.mission_reference,
    aircraft: { id: aircraft.id, registration: aircraft.registration, model: aircraft.model },
    route: routeSnapshot,
    weather: weatherSnapshot,
    maintenance: maintenanceSnapshot,
    crew: crewSnapshot,
    eligibility: eligibilitySnapshot,
    findings,
    operations_log_entries_created: logRows.length,
    decision_authority: 'OPERATOR_AUTHORISED_PERSONNEL',
    operational_release: false,
    note: 'This is a decision-support screening assessment only. It does not certify airworthiness, determine MEL dispatchability, require de-icing, approve a flight, or issue a dispatch release.',
  };
}

export async function getMissionIntelligenceHistory(params: {
  organisationId: string;
  missionId: string;
  limit?: number;
}) {
  const client = getSupabaseAdmin();
  if (!client) throw new Error('DURABLE_MAINTENANCE_STORAGE_UNAVAILABLE');
  const requestedLimit = Number(params.limit || 50);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(100, requestedLimit)) : 50;
  const [assessments, log] = await Promise.all([
    client.from('mission_intelligence_assessments').select('*')
      .eq('organisation_id', params.organisationId).eq('mission_id', params.missionId)
      .order('assessed_at', { ascending: false }).limit(limit),
    client.from('mission_operations_log').select('*')
      .eq('organisation_id', params.organisationId).eq('mission_id', params.missionId)
      .order('occurred_at', { ascending: false }).limit(limit),
  ]);
  if (assessments.error) throw new Error('MISSION_ASSESSMENT_HISTORY_FAILED: ' + assessments.error.message);
  if (log.error) throw new Error('MISSION_OPERATIONS_LOG_READ_FAILED: ' + log.error.message);
  const assessmentRows = (assessments.data || []).map((row: any) => ({
    ...row,
    aircraft: row.route_snapshot?.aircraft || {
      id: row.aircraft_id,
      registration: row.aircraft_registration,
    },
    route: row.route_snapshot || {},
    weather: row.weather_snapshot || {},
    maintenance: row.maintenance_snapshot || {},
    crew: row.crew_snapshot || {},
    eligibility: row.source_metadata?.eligibility_snapshot || {},
    note: 'Historical decision-support screening only; it is not an airworthiness determination or flight release.',
    operational_release: false,
  }));
  return { assessments: assessmentRows, operations_log: log.data || [] };
}
