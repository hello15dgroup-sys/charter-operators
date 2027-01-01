import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { computeExpiryTier, store } from '../store.ts';
import {
  downloadPrivateObject,
  isSupabaseConfigured,
  uploadPrivateObject,
} from './supabase.ts';
import { normalizeDocumentType } from './documentRequirements.ts';
import type {
  DocumentIntelligenceEvent,
  DocumentIntelligenceSummaryPublic,
  DocumentRequirement,
  DocumentScope,
  DocumentStatus,
  ExtractedDocumentFields,
  PersistenceStatus,
  StakeholderType,
  ValidationDecision,
} from '../types.ts';

export interface DocumentIntelligenceServiceBinding {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

let documentIntelligenceBinding: DocumentIntelligenceServiceBinding | null = null;

/** Injected by the Cloudflare Worker entrypoint for this isolate. */
export function setDocumentIntelligenceBinding(binding?: DocumentIntelligenceServiceBinding): void {
  documentIntelligenceBinding = binding || null;
}

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // 20 MB

export const ALLOWED_DOCUMENT_MIMES = new Set<string>([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

const PRIVATE_STORAGE_ROOT = path.resolve(process.cwd(), '.private_r2_storage');

let fallbackFileSigningSecret: string | null = null;

function getFileSigningSecret(): string {
  const configured =
    process.env.OCC_FILE_SIGNING_SECRET?.trim() ||
    process.env.OCC_SESSION_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) {
    return configured;
  }
  if (!fallbackFileSigningSecret) {
    fallbackFileSigningSecret = crypto.randomBytes(32).toString('hex');
  }
  return fallbackFileSigningSecret;
}


export function sanitizeFilename(rawName: string): string {
  const base = path.basename(String(rawName || 'document.pdf'));
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return (cleaned || 'document.pdf').slice(0, 120);
}

export function validateFileMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length < 4) return false;
  if (mimeType === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mimeType === 'image/heic' || mimeType === 'image/heif') {
    return buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  return false;
}

export function buildScopedStorageKey(params: {
  scope: Exclude<DocumentScope, 'autofleet'>;
  operatorId: string;
  aircraftUuid?: string | null;
  missionId?: string | null;
  eventId: string;
  filename: string;
}): string {
  const safeFile = sanitizeFilename(params.filename);
  const safeOp = params.operatorId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (params.scope === 'fleet') {
    const safeAc = String(params.aircraftUuid || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `fleet/${safeAc}/${params.eventId}-${safeFile}`;
  }
  if (params.scope === 'mission') {
    const safeMsn = String(params.missionId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
    return `mission/${safeMsn}/${params.eventId}-${safeFile}`;
  }
  return `operator/${safeOp}/${params.eventId}-${safeFile}`;
}

export function resolveSafeStoragePath(storageKey: string): string {
  const normalized = storageKey.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(PRIVATE_STORAGE_ROOT, normalized);
  if (!resolved.startsWith(PRIVATE_STORAGE_ROOT + path.sep)) {
    throw new Error('INVALID_STORAGE_PATH');
  }
  return resolved;
}

function localEvidenceStorageAllowed(): boolean {
  return ['development', 'test'].includes(String(process.env.NODE_ENV || '').toLowerCase());
}

export async function writePrivateFile(
  storageKey: string,
  buffer: Buffer,
  mimeType = 'application/octet-stream',
): Promise<void> {
  if (isSupabaseConfigured()) {
    const uploaded = await uploadPrivateObject(storageKey, buffer, mimeType);
    if (uploaded) return;
    if (!localEvidenceStorageAllowed()) {
      throw new Error('Private evidence storage failed; non-development document intake cannot fall back to ephemeral local storage.');
    }
  } else if (!localEvidenceStorageAllowed()) {
    throw new Error('Private evidence storage is not configured; document intake is blocked outside local development.');
  }

  const absPath = resolveSafeStoragePath(storageKey);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, buffer);
}

export async function readPrivateFile(storageKey: string): Promise<Buffer | null> {
  if (isSupabaseConfigured()) {
    const fromBucket = await downloadPrivateObject(storageKey);
    if (fromBucket) return fromBucket;
    if (!localEvidenceStorageAllowed()) return null;
  } else if (!localEvidenceStorageAllowed()) {
    return null;
  }
  try {
    const absPath = resolveSafeStoragePath(storageKey);
    return await fs.readFile(absPath);
  } catch {
    return null;
  }
}

export function generateSignedViewPath(storageKey: string, operatorId: string, ttlSeconds = 900): string {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${operatorId}:${storageKey}:${expires}`;
  const sig = crypto.createHmac('sha256', getFileSigningSecret()).update(payload).digest('hex');
  const params = new URLSearchParams({
    key: storageKey,
    expires: String(expires),
    sig,
  });
  return `/v1/operator/documents/file?${params.toString()}`;
}

export function verifySignedViewQuery(
  storageKey: string,
  operatorId: string,
  expiresStr: string,
  sig: string,
): boolean {
  const expires = Number(expiresStr);
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const payload = `${operatorId}:${storageKey}:${expires}`;
  const expected = crypto.createHmac('sha256', getFileSigningSecret()).update(payload).digest('hex');
  const sigBuf = Buffer.from(sig || '', 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

export function toPublicIntelligenceSummary(
  evt: DocumentIntelligenceEvent,
): DocumentIntelligenceSummaryPublic {
  return {
    event_id: evt.event_id,
    extraction_status: evt.extraction_status,
    extracted_doc_type: evt.extracted_doc_type,
    structured_extraction: evt.structured_extraction,
    extraction_confidence: evt.extraction_confidence,
    validation_decision: evt.validation_decision,
    field_matches: evt.field_matches,
    validation_reasons: evt.validation_reasons,
    authenticity_status: evt.authenticity_status,
    persistence_status: evt.persistence_status,
    r2_storage_key: evt.r2_storage_key,
    signed_view_path: generateSignedViewPath(evt.r2_storage_key, evt.operator_id),
    created_at: evt.created_at,
  };
}

interface DocumentWorkerExtractionResult {
  succeeded: boolean;
  confidence: number;
  fields: ExtractedDocumentFields | null;
  rawTextSnippet: string | null;
  errorMessage: string | null;
  isDocument: boolean | null;
  isAviationDocument: boolean | null;
  provider: string;
  model: string;
  isExpectedDocumentType?: boolean | null;
  extractedLanguage?: string | null;
  freeformDescription?: string | null;
  visualObservations?: string[];
  unreadableOrUncertain?: string[];
  workerApiVersion?: string | null;
}

function firstText(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function stringArray(value: unknown): string[] | null {
  if (Array.isArray(value)) {
    const values = value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => item.trim());
    return values.length ? values : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return stringArray(parsed);
  } catch {
    // A plain OCR line list is also accepted as extracted content.
  }
  const values = value.split(/[\n,;]+/).map((item) => item.trim()).filter(Boolean);
  return values.length ? values : null;
}

export function mapWorkerExtraction(payload: any): DocumentWorkerExtractionResult {
  const extraction = payload?.extraction || {};
  const structured = extraction.structured_data && typeof extraction.structured_data === 'object'
    ? extraction.structured_data as Record<string, unknown>
    : {};
  const extras: Record<string, string | null> = {};

  for (const [key, value] of Object.entries(structured)) {
    if (key === 'additional_fields' || key === 'repeated_records' || key === 'table_data') continue;
    if (typeof value === 'string' && value.trim()) {
      extras[key.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = value.trim();
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      extras[key.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = String(value);
    } else if (typeof value === 'boolean') {
      extras[key.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = String(value);
    } else if (Array.isArray(value) && value.length > 0) {
      extras[key.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = JSON.stringify(value);
    } else if (value && typeof value === 'object') {
      extras[key.toLowerCase().replace(/[^a-z0-9]+/g, '_')] = JSON.stringify(value);
    }
  }
  if (Array.isArray(structured.additional_fields)) {
    for (const item of structured.additional_fields) {
      if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
      extras[item.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')] =
        typeof item.value === 'string' ? item.value.trim() || null :
        typeof item.value === 'number' || typeof item.value === 'boolean' ? String(item.value) :
        item.value && typeof item.value === 'object' ? JSON.stringify(item.value) : null;
    }
  }
  if (Array.isArray(structured.repeated_records) && structured.repeated_records.length) {
    extras.repeated_records = JSON.stringify(structured.repeated_records);
  }
  if (Array.isArray(structured.table_data) && structured.table_data.length) {
    extras.table_data = JSON.stringify(structured.table_data);
  }
  const merged = { ...structured, ...extras };
  const rawText = typeof extraction.raw_text === 'string' ? extraction.raw_text : '';
  const rawConfidence = Number(extraction.confidence ?? 0);
  const confidence = Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 0;
  const unreadable = Array.isArray(extraction.unreadable_or_uncertain)
    ? extraction.unreadable_or_uncertain.filter((value: unknown) => typeof value === 'string')
    : [];
  const readabilityRaw = String(extraction.readability || '').toUpperCase();
  const readability: ExtractedDocumentFields['readability'] =
    readabilityRaw === 'CLEAR' || readabilityRaw === 'ILLEGIBLE'
      ? readabilityRaw
      : !rawText.trim() || extraction.is_document === false
        ? 'ILLEGIBLE'
        : confidence >= 0.82 && unreadable.length === 0 ? 'CLEAR' : 'PARTIAL';

  const fields: ExtractedDocumentFields = {
    document_category: firstText(extraction, ['document_type']),
    holder_or_company_name: firstText(merged, [
      'operator_name', 'insured_party', 'holder_or_company_name', 'person_name',
      'beneficial_owner_name', 'account_holder_name', 'pilot_name', 'passenger_name',
    ]),
    document_number: firstText(merged, [
      'document_number', 'certificate_number', 'license_number', 'licence_number', 'policy_number',
      'permit_number', 'station_licence_number', 'maintenance_release_reference',
      'registration_number', 'passport_number', 'visa_number', 'identity_document_number',
    ]),
    aircraft_registration: firstText(merged, ['aircraft_registration', 'aircraft_tail', 'registration_number']),
    aircraft_serial_number: firstText(merged, ['aircraft_serial_number', 'serial_number']),
    issuing_authority: firstText(merged, ['issuing_authority', 'authority_issuing_body', 'issuer']),
    issuer_country: firstText(merged, ['issuer_country', 'country', 'issuing_country']),
    issue_date: firstText(merged, ['issue_date', 'issued_at', 'release_date', 'effective_date', 'check_date']),
    expiry_date: firstText(merged, ['expiry_date', 'valid_until', 'valid_to', 'expiration_date', 'validity_end']),
    valid_from: firstText(merged, ['valid_from', 'validity_start']),
    valid_until: firstText(merged, ['valid_until', 'valid_to', 'validity_end', 'expiry_date']),
    next_inspection_due: firstText(merged, ['next_inspection_due']),
    policy_number: firstText(merged, ['policy_number']),
    coverage_limit: firstText(merged, ['coverage_limit']),
    operational_approvals: stringArray(merged.operational_approvals),
    approval_scope: firstText(merged, ['approval_scope']),
    licence_category: firstText(merged, ['licence_category', 'licence_type', 'license_category', 'license_type']),
    medical_class: firstText(merged, ['medical_class']),
    type_rating: firstText(merged, ['type_rating', 'aircraft_type']),
    permit_jurisdictions: stringArray(merged.permit_jurisdictions || merged.route_or_airports),
    flight_reference: firstText(merged, ['flight_reference', 'mission_reference', 'flight_number']),
    departure_airport: firstText(merged, ['departure_airport', 'departure_location']),
    arrival_airport: firstText(merged, ['arrival_airport', 'arrival_location']),
    filing_status: firstText(merged, ['filing_status']),
    crew_member_names: stringArray(merged.crew_member_names || merged.crew_members),
    crew_roles: stringArray(merged.crew_roles),
    signatory_name: firstText(merged, ['signatory_name', 'certifying_engineer_name', 'examiner_name']),
    maintenance_action: firstText(merged, ['maintenance_action', 'maintenance_release_reference']),
    readability,
    visual_alterations_detected: Boolean(extraction.visual_alterations_detected),
    visible_summary: String(extraction.freeform_description || payload?.message || 'Document extracted.'),
    additional_fields: Object.keys(extras).length ? extras : undefined,
  };

  return {
    succeeded: payload?.success === true && extraction.status === 'SUCCESS' && Boolean(extraction.structured_data),
    confidence,
    fields,
    rawTextSnippet: rawText.slice(0, 50000) || null,
    errorMessage: payload?.success === true ? null : String(payload?.error || 'Document Intelligence Worker rejected the request.'),
    isDocument: typeof extraction.is_document === 'boolean' ? extraction.is_document : null,
    isExpectedDocumentType: typeof extraction.is_expected_document_type === 'boolean' ? extraction.is_expected_document_type : null,
    isAviationDocument: typeof extraction.is_aviation_document === 'boolean' ? extraction.is_aviation_document : null,
    extractedLanguage: firstText(extraction, ['language']),
    freeformDescription: firstText(extraction, ['freeform_description']),
    visualObservations: Array.isArray(extraction.visual_observations)
      ? extraction.visual_observations.filter((value: unknown): value is string => typeof value === 'string')
      : [],
    unreadableOrUncertain: unreadable,
    workerApiVersion: typeof payload?.api_version === 'string' ? payload.api_version : null,
    provider: String(extraction.provider || '15d-document-intelligence-api'),
    model: String(extraction.model || 'unknown'),
  };
}

async function extractWithDocumentWorker(params: {
  requestId: string;
  idempotencyKey: string | null;
  scope: DocumentScope;
  stakeholderType: StakeholderType;
  stakeholderId: string;
  operatorId: string;
  fleetId?: string | null;
  missionId?: string | null;
  workflow: string;
  declaredDocType: string;
  originalFilename: string;
  mimeType: string;
  fileBuffer: Buffer;
  submittedMetadata: {
    document_number?: string;
    expires_at?: string;
    holder_name?: string;
    aircraft_registration?: string;
    issuing_authority?: string;
  };
  requirement: DocumentRequirement | null;
}): Promise<DocumentWorkerExtractionResult> {
  // Production Cloudflare-to-Cloudflare calls use a Service Binding. No bearer
  // token is required or sent on this private transport. URL/token remains a
  // local-development compatibility path only.
  const binding = documentIntelligenceBinding;
  let baseUrl = String(process.env.DOC_INTELLIGENCE_WORKER_URL || '').trim();
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  const token = String(process.env.DOC_INTELLIGENCE_WORKER_TOKEN || '').trim();
  if (!binding && (!baseUrl || !token)) {
    return {
      succeeded: false, confidence: 0, fields: null, rawTextSnippet: null,
      errorMessage: 'The internal Document Intelligence Service Binding is not configured.',
      isDocument: null, isAviationDocument: null, provider: '15d-document-intelligence-api', model: 'unavailable',
    };
  }
  const endpoint = 'https://document-api.internal/v1/documents/analyze';
  const developmentEndpoint = baseUrl.toLowerCase().endsWith('/v1/documents/analyze')
    ? baseUrl
    : `${baseUrl}/v1/documents/analyze`;
  const buildForm = (): FormData => {
    const form = new FormData();
    const fileBlob = new Blob([new Uint8Array(params.fileBuffer)], { type: params.mimeType });
    form.append('file', fileBlob, sanitizeFilename(params.originalFilename));
    form.append('scope', params.scope);
    form.append('stakeholder_type', params.stakeholderType);
    form.append('stakeholder_id', params.stakeholderId);
    form.append('operator_id', params.operatorId);
    form.append('workflow', params.workflow);
    form.append('doc_type', params.declaredDocType);
    if (params.fleetId) form.append('fleet_id', params.fleetId);
    if (params.missionId) form.append('mission_id', params.missionId);

    const enteredDetails: Record<string, string> = {};
    if (params.submittedMetadata.holder_name) enteredDetails.operator_name = params.submittedMetadata.holder_name;
    if (params.submittedMetadata.document_number) enteredDetails.document_number = params.submittedMetadata.document_number;
    if (params.submittedMetadata.expires_at) enteredDetails.expiry_date = params.submittedMetadata.expires_at;
    if (params.submittedMetadata.aircraft_registration) enteredDetails.aircraft_registration = params.submittedMetadata.aircraft_registration;
    if (params.submittedMetadata.issuing_authority) enteredDetails.issuing_authority = params.submittedMetadata.issuing_authority;
    form.append('entered_details', JSON.stringify(enteredDetails));
    form.append('validation_context', JSON.stringify({
      expected_document_type: params.declaredDocType,
      required_fields: params.requirement?.required_fields || [],
      requires_aviation_document: params.requirement?.requires_aviation_document !== false,
      workflow: params.workflow,
    }));
    return form;
  };

  const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
  const maxAttempts = 3;
  let lastError = 'Document Intelligence Worker request failed.';
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const headers = new Headers({
        'X-Request-ID': params.requestId,
        ...(params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : {}),
      });
      if (!binding) headers.set('Authorization', `Bearer ${token}`);
      const request = new Request(binding ? endpoint : developmentEndpoint, {
        method: 'POST', headers, body: buildForm(),
      });
      const response = binding ? await binding.fetch(request) : await fetch(request);
      const responseText = await response.text();
      let payload: any;
      try {
        payload = JSON.parse(responseText);
      } catch {
        lastError = `Document Intelligence Worker returned non-JSON HTTP ${response.status}.`;
        if (transientStatuses.has(response.status) && attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
          continue;
        }
        break;
      }
      if (!response.ok) {
        lastError = String(payload?.error || `Document Intelligence Worker returned HTTP ${response.status}.`);
        if (transientStatuses.has(response.status) && attempt < maxAttempts) {
          const retryAfter = Number(response.headers.get('Retry-After') || 0);
          const delayMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(1500, retryAfter * 1000)
            : 250 * attempt;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        break;
      }
      if (String(payload?.api_version || '') !== '3.2.0') {
        lastError = `Document Intelligence Worker contract mismatch: OCC requires API 3.2.0; received ${String(payload?.api_version || 'unknown')}.`;
        break;
      }
      const result = mapWorkerExtraction(payload);
      if (!result.succeeded) {
        lastError = result.errorMessage || 'Document Intelligence Worker returned an incomplete extraction contract.';
        break;
      }
      return result;
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Document Intelligence Worker request failed.';
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        continue;
      }
    }
  }

  return {
    succeeded: false, confidence: 0, fields: null, rawTextSnippet: null,
    errorMessage: `Document Intelligence Worker unavailable after ${maxAttempts} attempts: ${lastError}`,
    isDocument: null, isAviationDocument: null, provider: '15d-document-intelligence-api', model: 'unavailable',
  };
}

function normalizeToken(val: string | null | undefined): string {
  return String(val || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function tokensCompatible(expected: string | null | undefined, extracted: string | null | undefined): 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE' {
  const a = normalizeToken(expected);
  const b = normalizeToken(extracted);
  if (!a || !b) return 'UNVERIFIABLE';
  if (a === b) return 'MATCH';
  return 'MISMATCH';
}

export interface DeterministicValidationInput {
  extraction: DocumentWorkerExtractionResult;
  declaredDocType: string;
  requirement: DocumentRequirement | null;
  submittedMetadata: {
    document_number?: string;
    expires_at?: string;
    holder_name?: string;
    aircraft_registration?: string;
    issuing_authority?: string;
    mission_reference?: string;
  };
}

export interface DeterministicValidationOutput {
  documentStatus: DocumentStatus;
  validationDecision: ValidationDecision;
  fieldMatches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'>;
  reasons: string[];
  resolvedExpiresAt: string;
  resolvedDocumentNumber: string;
  resolvedIssuingAuthority: string;
}

const REQUIRED_VISIBLE_FIELDS: Record<string, string[]> = {
  AIR_OPERATOR_CERTIFICATE: ['holder_or_company_name', 'document_number', 'issuing_authority'],
  OPERATIONS_SPECIFICATIONS: ['holder_or_company_name', 'document_number', 'issuing_authority', 'operational_approvals'],
  INSURANCE_CERTIFICATE: ['holder_or_company_name', 'policy_number', 'issuing_authority', 'coverage_limit'],
  DANGEROUS_GOODS_APPROVAL: ['holder_or_company_name', 'document_number', 'issuing_authority', 'approval_scope'],
  CERTIFICATE_OF_AIRWORTHINESS: ['aircraft_registration', 'aircraft_serial_number', 'document_number', 'issuing_authority'],
  AIRCRAFT_REGISTRATION_CERT: ['aircraft_registration', 'aircraft_serial_number', 'document_number', 'issuing_authority'],
  RADIO_LICENCE: ['aircraft_registration', 'document_number', 'issuing_authority'],
  MAINTENANCE_RELEASE: ['aircraft_registration', 'document_number', 'signatory_name', 'maintenance_action'],
  AIRCRAFT_MEL: ['aircraft_registration', 'aircraft_serial_number', 'document_number', 'issuing_authority'],
  LATEST_MAINTENANCE_LOG: ['aircraft_registration', 'issue_date', 'signatory_name', 'maintenance_action'],
  DEFERRED_DEFECT_REGISTER: ['aircraft_registration', 'issue_date', 'deferred_defects'],
  PILOT_LICENCE: ['holder_or_company_name', 'document_number', 'issuing_authority', 'licence_category'],
  MEDICAL_CERTIFICATE: ['holder_or_company_name', 'document_number', 'issuing_authority', 'medical_class'],
  TYPE_RATING_ENDORSEMENT: ['holder_or_company_name', 'document_number', 'issuing_authority', 'type_rating'],
  ENGINEER_LICENCE: ['holder_or_company_name', 'document_number', 'issuing_authority', 'licence_category'],
  OVERFLIGHT_PERMIT: ['document_number', 'issuing_authority', 'issuer_country', 'permit_jurisdictions', 'flight_reference'],
  CREW_MANIFEST: ['flight_reference', 'crew_member_names', 'crew_roles'],
  FLIGHT_PLAN_FILING: ['flight_reference', 'departure_airport', 'arrival_airport', 'filing_status'],
  POST_FLIGHT_TECH_LOG: ['aircraft_registration', 'issue_date', 'signatory_name', 'maintenance_action'],
};

function hasExtractedValue(fields: ExtractedDocumentFields, key: string): boolean {
  const direct = (fields as unknown as Record<string, unknown>)[key];
  const value = direct ?? fields.additional_fields?.[key];
  if (Array.isArray(value)) return value.length > 0 && value.every((item) => typeof item === 'string' && item.trim().length > 0);
  return value !== null && value !== undefined && String(value).trim().length > 0;
}

function validIsoCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

export function runDeterministicValidation(
  input: DeterministicValidationInput,
): DeterministicValidationOutput {
  const { extraction, declaredDocType, requirement, submittedMetadata } = input;
  const resolvedExpiresAt = extraction.fields?.expiry_date || extraction.fields?.valid_until || extraction.fields?.next_inspection_due || '';
  const resolvedNumber = extraction.fields?.document_number || extraction.fields?.policy_number || '';
  const resolvedAuthority = extraction.fields?.issuing_authority || '';
  const review = (
    reasons: string[],
    fieldMatches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'> = {},
  ): DeterministicValidationOutput => ({
    documentStatus: 'REVIEW_REQUIRED',
    validationDecision: 'REVIEW_REQUIRED',
    fieldMatches,
    reasons,
    resolvedExpiresAt,
    resolvedDocumentNumber: resolvedNumber,
    resolvedIssuingAuthority: resolvedAuthority,
  });

  if (!requirement || !requirement.active) {
    return review(['No unique active document requirement exists for this exact stakeholder scope and document type.']);
  }

  const expectedType = normalizeDocumentType(declaredDocType);
  if (!expectedType) {
    return review(['A declared document type is required before the file can be validated.']);
  }

  if (!extraction.succeeded || !extraction.fields) {
    return {
      documentStatus: 'PROCESSING_FAILED',
      validationDecision: 'NOT_REQUESTED',
      fieldMatches: {},
      reasons: [
        extraction.errorMessage ||
          'We could not read the uploaded file. Please try again with a clear PDF or image.',
      ],
      resolvedExpiresAt: '',
      resolvedDocumentNumber: '',
      resolvedIssuingAuthority: '',
    };
  }

  const f = extraction.fields;
  const extractedType = normalizeDocumentType(f.document_category);
  const fieldMatches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'> = {};

  if (extraction.isDocument === false || extractedType === 'UNRELATED_DOCUMENT') {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { document_category: 'MISMATCH' },
      reasons: ['The uploaded file is not a document of an accepted class.'],
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
  }

  if (extraction.isDocument !== true || !extractedType || extractedType === 'UNKNOWN_DOCUMENT') {
    return review(['The Worker could not conclusively identify the uploaded file as the declared document type.'], {
      document_category: 'UNVERIFIABLE',
    });
  }

  if (extractedType !== expectedType) {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { document_category: 'MISMATCH' },
      reasons: [
        `The document is classified as ${extractedType.replace(/_/g, ' ')}, not the required ${expectedType.replace(/_/g, ' ')}.`,
      ],
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
  }
  fieldMatches.document_category = 'MATCH';

  if (requirement.requires_aviation_document !== false && extraction.isAviationDocument === false) {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { ...fieldMatches, aviation_document: 'MISMATCH' },
      reasons: ['This workflow requires aviation evidence, but the Worker classified the file as non-aviation evidence.'],
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
  }
  if (requirement.requires_aviation_document !== false && extraction.isAviationDocument !== true) {
    return review(['The Worker did not return a conclusive aviation-document classification.'], {
      ...fieldMatches,
      aviation_document: 'UNVERIFIABLE',
    });
  }

  if (f.readability === 'ILLEGIBLE' || f.visual_alterations_detected) {
    const reasons: string[] = [];
    if (f.readability === 'ILLEGIBLE') reasons.push('The document image or scan is too unclear to read reliably.');
    if (f.visual_alterations_detected) reasons.push('Possible visual alteration or obscured fields detected; compliance team review is required.');
    return review(reasons, fieldMatches);
  }

  const requiredFields = requirement.required_fields?.length
    ? requirement.required_fields
    : REQUIRED_VISIBLE_FIELDS[expectedType];
  if (!requiredFields || requiredFields.length === 0) {
    return review([`No deterministic extraction schema is configured for ${expectedType}.`], fieldMatches);
  }

  const missingFields = requiredFields.filter((key) => !hasExtractedValue(f, key));
  for (const key of missingFields) fieldMatches[key] = 'UNVERIFIABLE';
  if (missingFields.length > 0) {
    return review(
      [`Required visible document fields could not be established: ${missingFields.join(', ')}.`],
      fieldMatches,
    );
  }

  for (const key of requiredFields) fieldMatches[key] = 'MATCH';

  if (expectedType === 'CREW_MANIFEST') {
    const names = f.crew_member_names || [];
    const roles = f.crew_roles || [];
    if (names.length !== roles.length) {
      return review(['Crew manifest names and crew roles do not form aligned records.'], {
        ...fieldMatches,
        crew_member_records: 'UNVERIFIABLE',
      });
    }
  }

  if (requirement.expiry_required && !resolvedExpiresAt) {
    return review(['An expiry or valid-until date is required for this document type and could not be read.'], {
      ...fieldMatches,
      expiry_date: 'UNVERIFIABLE',
    });
  }

  if (requirement.validity_required && !f.issue_date && !f.valid_from) {
    return review(['The document validity start or issue date could not be established.'], {
      ...fieldMatches,
      issue_date: 'UNVERIFIABLE',
    });
  }
  const validityStart = f.issue_date || f.valid_from;
  if (validityStart && !validIsoCalendarDate(validityStart)) {
    return review(['The extracted issue or validity-start date is not an unambiguous valid ISO calendar date.'], {
      ...fieldMatches,
      issue_date: 'UNVERIFIABLE',
    });
  }

  if (resolvedExpiresAt) {
    if (!validIsoCalendarDate(resolvedExpiresAt)) {
      return review(['The extracted expiry date is not an unambiguous valid ISO calendar date.'], {
        ...fieldMatches,
        expiry_date: 'UNVERIFIABLE',
      });
    }
    const expCheck = computeExpiryTier(resolvedExpiresAt);
    if (expCheck.alertTier === 'EXPIRED') {
      return {
        documentStatus: 'EXPIRED',
        validationDecision: 'MISMATCH_FOUND',
        fieldMatches: { ...fieldMatches, expiry_date: 'MISMATCH' },
        reasons: [`The document expiry date (${resolvedExpiresAt}) has already passed.`],
        resolvedExpiresAt,
        resolvedDocumentNumber: resolvedNumber,
        resolvedIssuingAuthority: resolvedAuthority,
      };
    }
  }

  const comparisons: Array<{ key: string; expected?: string; actual: string | null | undefined; label: string }> = [
    { key: 'expiry_date', expected: submittedMetadata.expires_at, actual: f.expiry_date || f.valid_until || f.next_inspection_due, label: 'expiry date' },
    { key: 'document_number', expected: submittedMetadata.document_number, actual: f.document_number || f.policy_number, label: 'document number' },
    { key: 'holder_name', expected: submittedMetadata.holder_name, actual: f.holder_or_company_name, label: 'holder or company name' },
    { key: 'aircraft_registration', expected: submittedMetadata.aircraft_registration, actual: f.aircraft_registration, label: 'aircraft registration' },
    { key: 'issuing_authority', expected: submittedMetadata.issuing_authority, actual: f.issuing_authority, label: 'issuing authority' },
    { key: 'mission_reference', expected: submittedMetadata.mission_reference, actual: f.flight_reference, label: 'mission or flight reference' },
  ];

  const mismatchReasons: string[] = [];
  const unverifiableReasons: string[] = [];
  for (const comparison of comparisons) {
    if (!comparison.expected) continue;
    const match = tokensCompatible(comparison.expected, comparison.actual);
    fieldMatches[comparison.key] = match;
    if (match === 'MISMATCH') mismatchReasons.push(`The extracted ${comparison.label} does not match the server-verified record.`);
    if (match === 'UNVERIFIABLE') unverifiableReasons.push(`The ${comparison.label} could not be confirmed against the uploaded document.`);
  }

  if (mismatchReasons.length > 0) {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'MISMATCH_FOUND',
      fieldMatches,
      reasons: mismatchReasons,
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
  }
  if (unverifiableReasons.length > 0) return review(unverifiableReasons, fieldMatches);

  const minScore = Number(requirement.minimum_validation_score);
  if (
    !Number.isFinite(minScore) ||
    minScore < 0 ||
    minScore > 1 ||
    !Number.isFinite(extraction.confidence) ||
    extraction.confidence < minScore ||
    f.readability !== 'CLEAR'
  ) {
    return review(['Extraction confidence or document readability is below the configured requirement threshold.'], fieldMatches);
  }

  const submittedComparisonRequested = comparisons.some((comparison) => Boolean(comparison.expected));
  return {
    documentStatus: 'VALIDATION_PASSED',
    validationDecision: submittedComparisonRequested
      ? 'CONSISTENT_WITH_SUBMITTED_DETAILS'
      : 'NOT_REQUESTED',
    fieldMatches,
    reasons: ['Required document fields were extracted and matched the configured requirement. Authenticity and regulatory standing remain subject to independent verification.'],
    resolvedExpiresAt,
    resolvedDocumentNumber: resolvedNumber,
    resolvedIssuingAuthority: resolvedAuthority,
  };
}

export interface AnalyzeDocumentParams {
  requestId: string;
  idempotencyKey: string | null;
  scope: Exclude<DocumentScope, 'autofleet'>;
  stakeholderType: StakeholderType;
  stakeholderId: string;
  operatorId: string;
  fleetId?: string | null;
  missionId?: string | null;
  workflow: string;
  declaredDocType: string;
  originalFilename: string;
  mimeType: string;
  fileBuffer: Buffer;
  submittedMetadata: {
    document_number?: string;
    expires_at?: string;
    holder_name?: string;
    aircraft_registration?: string;
    issuing_authority?: string;
    mission_reference?: string;
  };
  requirement: DocumentRequirement | null;
  targetRecordId?: string | null;
}

export async function processDocumentIntelligence(params: AnalyzeDocumentParams): Promise<{
  event: DocumentIntelligenceEvent;
  validation: DeterministicValidationOutput;
  publicSummary: DocumentIntelligenceSummaryPublic;
}> {
  const eventId = crypto.randomUUID();
  const now = new Date().toISOString();
  const storageKey = buildScopedStorageKey({
    scope: params.scope,
    operatorId: params.operatorId,
    aircraftUuid: params.fleetId,
    missionId: params.missionId,
    eventId,
    filename: params.originalFilename,
  });

  let persistenceStatus: PersistenceStatus = 'PERSISTED';
  try {
    await writePrivateFile(storageKey, params.fileBuffer, params.mimeType);
  } catch {
    persistenceStatus = 'FAILED';
  }

  const extraction: DocumentWorkerExtractionResult = persistenceStatus === 'PERSISTED'
    ? await extractWithDocumentWorker({
        requestId: params.requestId,
        idempotencyKey: params.idempotencyKey,
        scope: params.scope,
        stakeholderType: params.stakeholderType,
        stakeholderId: params.stakeholderId,
        operatorId: params.operatorId,
        fleetId: params.fleetId,
        missionId: params.missionId,
        workflow: params.workflow,
        declaredDocType: params.declaredDocType,
        originalFilename: params.originalFilename,
        mimeType: params.mimeType,
        fileBuffer: params.fileBuffer,
        submittedMetadata: params.submittedMetadata,
        requirement: params.requirement,
      })
    : {
        succeeded: false,
        confidence: 0,
        fields: null,
        rawTextSnippet: null,
        errorMessage: 'Private evidence storage failed; extraction was not started.',
        isDocument: null,
        isAviationDocument: null,
        provider: '15d-document-intelligence-api',
        model: 'unavailable',
      };

  const deterministicValidation = runDeterministicValidation({
    extraction,
    declaredDocType: params.declaredDocType,
    requirement: params.requirement,
    submittedMetadata: params.submittedMetadata,
  });
  const validation: DeterministicValidationOutput =
    persistenceStatus !== 'PERSISTED'
      ? {
          ...deterministicValidation,
          documentStatus: 'PROCESSING_FAILED',
          validationDecision: 'NOT_REQUESTED',
          reasons: [
            ...deterministicValidation.reasons,
            'PRIVATE_EVIDENCE_NOT_DURABLY_STORED: the document was not accepted because its evidence file could not be persisted to private storage.',
          ],
        }
      : !extraction.succeeded
      ? {
          ...deterministicValidation,
          documentStatus: 'UNDER_REVIEW',
          validationDecision: 'REVIEW_REQUIRED',
          reasons: [
            ...deterministicValidation.reasons,
            'AUTOMATED_REVIEW_UNAVAILABLE: evidence is securely stored and has been routed to ICC for manual review. No automated approval has been issued.',
          ],
        }
      : deterministicValidation;

  const event: DocumentIntelligenceEvent = {
    event_id: eventId,
    request_id: params.requestId,
    idempotency_key: params.idempotencyKey,
    scope: params.scope,
    stakeholder_type: params.stakeholderType,
    stakeholder_id: params.stakeholderId,
    operator_id: params.operatorId,
    fleet_id: params.fleetId || null,
    mission_id: params.missionId || null,
    workflow: params.workflow,
    declared_doc_type: params.declaredDocType,
    original_filename: sanitizeFilename(params.originalFilename),
    mime_type: params.mimeType,
    file_size: params.fileBuffer.length,
    r2_storage_key: storageKey,
    extraction_provider: extraction.provider,
    extraction_model: extraction.model,
    extraction_status: extraction.succeeded ? 'SUCCEEDED' : 'FAILED',
    extracted_doc_type: extraction.fields?.document_category || null,
    is_document: extraction.isDocument,
    is_expected_document_type: extraction.isExpectedDocumentType ?? null,
    is_aviation_document: extraction.isAviationDocument,
    extracted_language: extraction.extractedLanguage ?? null,
    freeform_description: extraction.freeformDescription ?? null,
    visual_observations: extraction.visualObservations ?? [],
    unreadable_or_uncertain: extraction.unreadableOrUncertain ?? [],
    entered_details: params.submittedMetadata,
    validation_context: {
      requirement_id: params.requirement?.id ?? null,
      scope: params.scope,
      stakeholder_type: params.stakeholderType,
      expected_document_type: params.declaredDocType,
      requirement_level: params.requirement?.requirement_level ?? null,
      mandatory: params.requirement?.mandatory ?? null,
      required_fields: params.requirement?.required_fields ?? [],
      minimum_validation_score: params.requirement?.minimum_validation_score ?? null,
      requires_aviation_document: params.requirement?.requires_aviation_document !== false,
      requires_independent_verification: params.requirement?.requires_independent_verification ?? true,
      expiry_required: params.requirement?.expiry_required ?? false,
      validity_required: params.requirement?.validity_required ?? false,
      workflow: params.workflow,
    },
    verification_result: {
      document_status: validation.documentStatus,
      validation_decision: validation.validationDecision,
      field_matches: validation.fieldMatches,
      reasons: validation.reasons,
    },
    raw_api_response: {
      api_version: extraction.workerApiVersion ?? null,
      provider: extraction.provider,
      model: extraction.model,
      confidence: extraction.confidence,
      is_document: extraction.isDocument,
      is_expected_document_type: extraction.isExpectedDocumentType ?? null,
      is_aviation_document: extraction.isAviationDocument,
    },
    structured_extraction: extraction.fields,
    raw_ocr_text: extraction.rawTextSnippet,
    extraction_confidence: extraction.confidence,
    validation_decision: validation.validationDecision,
    field_matches: validation.fieldMatches,
    validation_reasons: validation.reasons,
    authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
    persistence_status: persistenceStatus,
    target_record_id: params.targetRecordId || null,
    created_at: now,
  };

  store.documentIntelligenceEvents.unshift(event);

  return {
    event,
    validation,
    publicSummary: toPublicIntelligenceSummary(event),
  };
}
