# 15D Mission Intelligence

## Purpose

Mission Intelligence is an OCC decision-support capability. For a proposed mission and selected aircraft, it combines the operator's aircraft maintenance evidence with route/date weather screening and records a dated assessment.

It does **not** certify airworthiness, decide MEL dispatchability, determine that de-icing is required, approve a flight, or issue a dispatch release. The operator's appropriately authorised maintenance and flight-operations personnel retain those decisions. The scheduled cron is production-only; preview deployments are explicitly skipped.

## Components

1. **Document Intelligence v3.2.0** remains the document extraction and deterministic validation service.
2. **Aircraft Maintenance Evidence** holds the aircraft-specific approved MEL, latest maintenance log, maintenance release/CRS, and (where separately maintained) deferred-defect register.
3. **Weather screening** queries NOAA Aviation Weather Center METAR/TAF products. Optional route-model forecasts can be added through an independently operated Open-Meteo instance.
4. **Mission Intelligence** compares route/date indicators with open maintenance records, extracted maintenance-log entries, the mission crew manifest and operator personnel credentials.
5. **Mission Operations Log** stores each finding and assessment as an append-only event.

## Minimum evidence used for mission screening

The mission assessment reuses accepted, current operator-level Air Operator Certificate, Operations Specifications and aviation insurance; aircraft registration, Certificate of Airworthiness and radio licence; the aircraft MEL, latest maintenance log and maintenance release; and the assigned crew manifest matched to the operator personnel/credential registry. Existing accepted evidence is reused rather than requested again.

Company incorporation, proof of business address, tax/KYC and other operator onboarding documents remain in the operator verification workflow. They are not re-requested as per-mission flight-readiness uploads. Noise certificates, dangerous-goods training/declarations, permits, airport slots, ground handling and fuel release remain conditional on the aircraft, operation, route and jurisdiction.

## Required aircraft evidence

- `AIRCRAFT_MEL`: current approved MEL applicable to the airframe/configuration.
- `LATEST_MAINTENANCE_LOG`: most recent available record issued by the operator's maintenance department.
- `MAINTENANCE_RELEASE`: applicable maintenance release / CRS evidence.
- `DEFERRED_DEFECT_REGISTER`: conditional when the operator maintains this separately from the MEL and maintenance log.

The MEL and latest maintenance log are uploaded once to the aircraft record and reused for subsequent missions. A new upload is requested when the maintenance department issues a new log or MEL revision. The system does not invent an arbitrary age limit for maintenance logs; it displays the record date and asks for maintenance-control confirmation when freshness or status is unclear.

## Assessment inputs

- Mission reference, departure, destination, date and operating window.
- Extracted crew manifest names/roles matched to the operator personnel register and current role-required credentials.
- Selected aircraft identity and registration.
- Aircraft maintenance status and open/deferred maintenance records.
- Current aircraft MEL, latest maintenance log and maintenance release evidence.
- Structured maintenance-log entries returned by Document Intelligence.
- Airport coordinates from the OCC airfield registry.
- Open-Meteo hourly surface temperature, dew point, precipitation, snowfall, cloud cover, visibility, wind, freezing-level height, WMO weather codes and pressure-level temperature/humidity/cloud indicators from 850 to 150 hPa.
- NOAA aviation METAR and TAF products for departure and destination stations.

## Weather screening safeguards

NOAA Aviation Weather Center METAR and TAF products are the no-subscription baseline. Its Data API documents worldwide METAR and TAF coverage, while PIREPs/AIREPs are primarily US and North Atlantic; station products do not provide a global en-route forecast. The system therefore reports route-model forecast coverage as unavailable unless `OPEN_METEO_BASE_URL` is configured to an independently operated Open-Meteo instance. No API key is required for that self-hosted endpoint. Do not point the production Worker at Open-Meteo's public free API, whose hosted service is intended for non-commercial use. Self-hosting is commercially permitted, but the Open-Meteo server is AGPL-3.0 and its weather data is CC BY 4.0; comply with the AGPL source-disclosure obligations and retain data attribution. The upstream self-hosting guide lists a minimum of 8 GB RAM and 100 GB storage, so it is not assumed to be cost-free infrastructure.

- The initial route sample uses departure, destination and a geographic midpoint. It is a screening sample, not a full route/altitude weather model.
- Pressure-level indicators cover model pressure surfaces from 850 to 150 hPa. They are not a flight-path vertical profile and do not establish liquid water content, aircraft-specific icing envelopes or exact flight-level conditions.
- Freezing drizzle/rain WMO codes are escalated for priority operational review; they do not automatically determine that de-icing is required.
- A self-hosted Open-Meteo output, when configured, is model forecast data, not an approved aviation weather briefing. Without it, route-model forecast coverage is explicitly unavailable.
- NOAA METAR/TAF are station products and do not replace en-route SIGMET, AIRMET, NOTAM, upper-air or operator briefing procedures.
- Possible icing is flagged from temperature/moisture/cloud indicators only. It is not a definitive icing forecast and never automatically means de-icing is required.
- Snow/cold/wet indicators request review of runway condition, braking action, winter-operations procedures and de-icing facilities.
- Unavailable or out-of-horizon weather data is reported as unavailable; it is never treated as favourable.

## Maintenance/weather cross-check

An open or deferred maintenance item that references ice-protection/heating systems is escalated for authorised review when possible icing indicators are present. A tyre, brake, anti-skid or landing-gear item is similarly escalated when cold/wet/snow indicators are present.

The system does not infer a dispatch prohibition from a keyword match. The actual approved MEL item, revision, category, rectification interval, operating limitations, procedures and aircraft configuration must be reviewed by authorised personnel.

## Assessment states

- `INFORMATION`: no additional attention finding generated from the available evidence.
- `ATTENTION`: evidence is missing, unclear, weather data is unavailable, or a condition requires review.
- `CRITICAL_REVIEW`: a potential conflict between an open maintenance item and a weather indicator needs priority review.
- `DATA_INCOMPLETE`: reserved for incomplete assessment inputs; never a green result.

These states are not flight-release statuses.

## Operations log

Every assessment is stored in `mission_intelligence_assessments`. Each finding and assessment completion is appended to `mission_operations_log`. RLS is enabled, direct anon/authenticated access is revoked, and database triggers reject update/delete operations on the operations log.

The log records assessment IDs, mission and aircraft identity, timestamps, finding codes, evidence references, weather-source metadata and action requests. Scheduled checkpoints are recorded as distinct `MISSION_INTELLIGENCE_T48_COMPLETED`, `MISSION_INTELLIGENCE_T24_COMPLETED` and `MISSION_INTELLIGENCE_T6_COMPLETED` events. When a mission workspace is opened, the panel refreshes an assessment if none exists for the selected aircraft or the latest assessment is more than 30 minutes old. A Cloudflare Cron trigger also runs T-48, T-24 and T-6 checks for accepted missions with an assigned aircraft and a timezone-qualified operating-window start. Date-only or timezone-ambiguous departures are not scheduled; the operator must confirm the time and run the assessment. Previous assessments are never overwritten.

## API

- `POST /v1/operator/mission-intelligence/:mission_reference/assess` with `{ "aircraft_id": "..." }`
- `GET /v1/operator/mission-intelligence/:mission_reference/history?limit=30`

Both endpoints require an authenticated operator session and enforce organisation/mission/aircraft ownership.

## Service binding

The OCC Worker calls the separate `document-api` Worker through the `DOCUMENT_INTELLIGENCE` Cloudflare Service Binding. Production requests do not send a Bearer token over this internal binding. The public Document API route must remain protected independently; the service binding does not authorise browser access.
