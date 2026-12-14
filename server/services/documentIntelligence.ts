import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { computeExpiryTier, store } from '../store.ts';
import {
  downloadPrivateObject,
  isSupabaseConfigured,
  uploadPrivateObject,
} from './supabase.ts';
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

export async function writePrivateFile(
  storageKey: string,
  buffer: Buffer,
  mimeType = 'application/octet-stream',
): Promise<void> {
  if (isSupabaseConfigured()) {
    const uploaded = await uploadPrivateObject(storageKey, buffer, mimeType);
    if (uploaded) {
      return;
    }
  }
  const absPath = resolveSafeStoragePath(storageKey);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, buffer);
}

export async function readPrivateFile(storageKey: string): Promise<Buffer | null> {
  if (isSupabaseConfigured()) {
    const fromBucket = await downloadPrivateObject(storageKey);
    if (fromBucket) {
      return fromBucket;
    }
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
}

function firstText(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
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
    }
  }
  if (Array.isArray(structured.additional_fields)) {
    for (const item of structured.additional_fields) {
      if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
      extras[item.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_')] =
        typeof item.value === 'string' ? item.value.trim() || null : null;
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
  const confidence = Math.max(0, Math.min(1, Number(extraction.confidence ?? 0)));
  const unreadable = Array.isArray(extraction.unreadable_or_uncertain)
    ? extraction.unreadable_or_uncertain.filter((value: unknown) => typeof value === 'string')
    : [];
  const fields: ExtractedDocumentFields = {
    document_category: firstText(extraction, ['document_type']),
    holder_or_company_name: firstText(merged, [
      'operator_name', 'insured_party', 'holder_or_company_name', 'person_name',
      'beneficial_owner_name', 'account_holder_name', 'pilot_name', 'passenger_name',
    ]),
    document_number: firstText(merged, [
      'document_number', 'certificate_number', 'license_number', 'policy_number',
      'permit_number', 'station_licence_number', 'maintenance_release_reference',
      'registration_number', 'passport_number', 'visa_number', 'identity_document_number',
    ]),
    aircraft_registration: firstText(merged, ['aircraft_registration', 'aircraft_tail', 'registration_number']),
    issuing_authority: firstText(merged, ['issuing_authority', 'authority_issuing_body', 'issuer']),
    issuer_country: firstText(merged, ['country', 'issuer_country', 'issuing_country']),
    issue_date: firstText(merged, ['issue_date', 'issued_at', 'release_date', 'effective_date']),
    expiry_date: firstText(merged, ['expiry_date', 'valid_until', 'valid_to', 'expiration_date']),
    readability: !rawText.trim() || extraction.is_document === false
      ? 'ILLEGIBLE'
      : confidence >= 0.82 && unreadable.length === 0 ? 'CLEAR' : 'PARTIAL',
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
    isAviationDocument: typeof extraction.is_aviation_document === 'boolean' ? extraction.is_aviation_document : null,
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
  const baseUrl = String(process.env.DOC_INTELLIGENCE_WORKER_URL || '').trim().replace(/\/+$/, '');
  const token = String(process.env.DOC_INTELLIGENCE_WORKER_TOKEN || '').trim();
  if (!baseUrl || !token) {
    return {
      succeeded: false, confidence: 0, fields: null, rawTextSnippet: null,
      errorMessage: 'The Document Intelligence Worker URL and service token must both be configured.',
      isDocument: null, isAviationDocument: null, provider: '15d-document-intelligence-api', model: 'unavailable',
    };
  }

  const endpoint = /\/v1\/documents\/analyze$/i.test(baseUrl)
    ? baseUrl
    : `${baseUrl}/v1/documents/analyze`;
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

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Request-ID': params.requestId,
        ...(params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : {}),
      },
      body: form,
    });
    const responseText = await response.text();
    let payload: any;
    try {
      payload = JSON.parse(responseText);
    } catch {
      throw new Error(`Document Intelligence Worker returned non-JSON HTTP ${response.status}.`);
    }
    if (!response.ok) {
      throw new Error(String(payload?.error || `Document Intelligence Worker returned HTTP ${response.status}.`));
    }
    if (String(payload?.api_version || '') !== '3.2.0') {
      throw new Error(`Document Intelligence Worker contract mismatch: OCC requires API 3.2.0; received ${String(payload?.api_version || 'unknown')}.`);
    }
    const result = mapWorkerExtraction(payload);
    if (!result.succeeded) throw new Error(result.errorMessage || 'Document Intelligence Worker returned an incomplete extraction contract.');
    return result;
  } catch (error) {
    return {
      succeeded: false, confidence: 0, fields: null, rawTextSnippet: null,
      errorMessage: error instanceof Error ? error.message : 'Document Intelligence Worker request failed.',
      isDocument: null, isAviationDocument: null, provider: '15d-document-intelligence-api', model: 'unavailable',
    };
  }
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
  if (a === b || a.includes(b) || b.includes(a)) return 'MATCH';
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

export function runDeterministicValidation(
  input: DeterministicValidationInput,
): DeterministicValidationOutput {
  const { extraction, declaredDocType, requirement, submittedMetadata } = input;
  const f = extraction.fields;
  const empty = {
    resolvedExpiresAt: f?.expiry_date || '',
    resolvedDocumentNumber: f?.document_number || '',
    resolvedIssuingAuthority: f?.issuing_authority || '',
  };

  if (!extraction.succeeded || !f) {
    return {
      documentStatus: 'PROCESSING_FAILED',
      validationDecision: 'NOT_REQUESTED',
      fieldMatches: {},
      reasons: [extraction.errorMessage || 'Document extraction did not complete.'],
      ...empty,
    };
  }

  const reasons: string[] = [];
  const fieldMatches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'> = {};
  const extractedCat = String(f.document_category || '').trim().toUpperCase();
  const declared = String(declaredDocType || '').trim().toUpperCase();

  if (!requirement) {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'REVIEW_REQUIRED',
      fieldMatches: {},
      reasons: [`No active server-side requirement exists for ${declaredDocType} in this workflow scope. It cannot pass automatically.`],
      ...empty,
    };
  }

  if (extraction.isDocument === false || extractedCat === 'UNRELATED_DOCUMENT') {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { document_category: 'MISMATCH' },
      reasons: ['The uploaded file is not a document of an accepted class.'],
      ...empty,
    };
  }
  if (extraction.isDocument !== true || !extractedCat || extractedCat === 'UNKNOWN_DOCUMENT') {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'REVIEW_REQUIRED',
      fieldMatches: { document_category: 'UNVERIFIABLE' },
      reasons: ['The Worker could not conclusively identify the uploaded file as the declared document type.'],
      ...empty,
    };
  }

  if (extractedCat !== declared) {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { document_category: 'MISMATCH' },
      reasons: [`The Worker classified this as ${extractedCat.replace(/_/g, ' ')}, not the required ${declared.replace(/_/g, ' ')}.`],
      ...empty,
    };
  }
  fieldMatches.document_category = 'MATCH';

  if (requirement.requires_aviation_document !== false && extraction.isAviationDocument === false) {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { ...fieldMatches, aviation_document: 'MISMATCH' },
      reasons: ['This workflow requires an aviation document, but the Worker classified the file as non-aviation evidence.'],
      ...empty,
    };
  }
  if (requirement.requires_aviation_document !== false && extraction.isAviationDocument !== true) {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'REVIEW_REQUIRED',
      fieldMatches: { ...fieldMatches, aviation_document: 'UNVERIFIABLE' },
      reasons: ['The Worker did not return a conclusive aviation-document classification.'],
      ...empty,
    };
  }

  if (f.readability === 'ILLEGIBLE' || f.visual_alterations_detected) {
    if (f.readability === 'ILLEGIBLE') reasons.push('The document image or scan is too unclear to read reliably.');
    if (f.visual_alterations_detected) reasons.push('Visible alteration or obscuring indicators require human compliance review; they are not proof of fraud.');
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'REVIEW_REQUIRED',
      fieldMatches,
      reasons,
      ...empty,
    };
  }

  const fieldValue = (key: string): string | null => {
    const direct = (f as any)[key];
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
    const extraKey = key.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const extra = f.additional_fields?.[extraKey];
    return typeof extra === 'string' && extra.trim() ? extra.trim() : null;
  };
  const missingRequired: string[] = [];
  for (const requiredField of requirement.required_fields || []) {
    if (!fieldValue(requiredField)) missingRequired.push(requiredField);
  }
  if (requirement.expiry_required && !f.expiry_date && !missingRequired.includes('expiry_date')) {
    missingRequired.push('expiry_date');
  }
  if (missingRequired.length) {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'REVIEW_REQUIRED',
      fieldMatches,
      reasons: missingRequired.map((field) => `Required field '${field}' could not be reliably extracted from the document itself.`),
      ...empty,
    };
  }
  const strictDateFields = (requirement.required_fields || []).filter((field) => field === 'issue_date' || field === 'expiry_date');
  for (const dateField of strictDateFields) {
    const value = dateField === 'issue_date' ? f.issue_date : f.expiry_date;
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return {
        documentStatus: 'REVIEW_REQUIRED',
        validationDecision: 'REVIEW_REQUIRED',
        fieldMatches: { ...fieldMatches, [dateField]: 'UNVERIFIABLE' },
        reasons: [`The extracted ${dateField.replace(/_/g, ' ')} is not a valid ISO calendar date.`],
        ...empty,
      };
    }
    if (value) {
      const date = new Date(`${value}T00:00:00.000Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
        return {
          documentStatus: 'REVIEW_REQUIRED',
          validationDecision: 'REVIEW_REQUIRED',
          fieldMatches: { ...fieldMatches, [dateField]: 'UNVERIFIABLE' },
          reasons: [`The extracted ${dateField.replace(/_/g, ' ')} is not a valid calendar date.`],
          ...empty,
        };
      }
    }
  }

  const resolvedExpiresAt = f.expiry_date || '';
  const resolvedNumber = f.document_number || '';
  const resolvedAuthority = f.issuing_authority || '';

  if (resolvedExpiresAt) {
    const date = new Date(resolvedExpiresAt);
    if (!Number.isFinite(date.getTime())) {
      return {
        documentStatus: 'REVIEW_REQUIRED',
        validationDecision: 'REVIEW_REQUIRED',
        fieldMatches: { ...fieldMatches, expiry_date: 'UNVERIFIABLE' },
        reasons: ['The extracted expiry date is not a valid calendar date.'],
        resolvedExpiresAt,
        resolvedDocumentNumber: resolvedNumber,
        resolvedIssuingAuthority: resolvedAuthority,
      };
    }
    if (computeExpiryTier(resolvedExpiresAt).alertTier === 'EXPIRED') {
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

  const comparisons: Array<[string, string | undefined, string | null]> = [
    ['document_number', submittedMetadata.document_number, f.document_number],
    ['expiry_date', submittedMetadata.expires_at, f.expiry_date],
    ['holder_name', submittedMetadata.holder_name, f.holder_or_company_name],
    ['aircraft_registration', submittedMetadata.aircraft_registration, f.aircraft_registration],
    ['issuing_authority', submittedMetadata.issuing_authority, f.issuing_authority],
  ];
  for (const [field, expected, actual] of comparisons) {
    if (!expected) continue;
    fieldMatches[field] = tokensCompatible(expected, actual);
    if (fieldMatches[field] === 'MISMATCH') reasons.push(`The extracted ${field.replace(/_/g, ' ')} differs from the value attached to this submission.`);
    if (fieldMatches[field] === 'UNVERIFIABLE') reasons.push(`The submitted ${field.replace(/_/g, ' ')} could not be compared because the document field was not readable.`);
  }

  if (Object.values(fieldMatches).includes('MISMATCH') || Object.values(fieldMatches).includes('UNVERIFIABLE')) {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: Object.values(fieldMatches).includes('MISMATCH') ? 'MISMATCH_FOUND' : 'REVIEW_REQUIRED',
      fieldMatches,
      reasons,
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
  }

  const minScore = requirement.minimum_validation_score ?? 0.7;
  if (extraction.confidence < minScore || f.readability === 'PARTIAL') {
    return {
      documentStatus: 'REVIEW_REQUIRED',
      validationDecision: 'REVIEW_REQUIRED',
      fieldMatches,
      reasons: ['Extraction confidence or readability is below the requirement threshold; manual review is required.'],
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
  }

  return {
    documentStatus: 'VALIDATION_PASSED',
    validationDecision: 'CONSISTENT_WITH_SUBMITTED_DETAILS',
    fieldMatches,
    reasons: [requirement.requires_independent_verification
      ? 'Document fields meet the extraction checks. Independent issuer/authenticity verification and final compliance acceptance are still required.'
      : 'Document fields meet the extraction checks. This result does not independently prove authenticity.'],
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
  };
  requirement: DocumentRequirement | null;
  targetRecordId?: string | null;
}

export async function processDocumentIntelligence(params: AnalyzeDocumentParams): Promise<{
  event: DocumentIntelligenceEvent;
  validation: DeterministicValidationOutput;
  publicSummary: DocumentIntelligenceSummaryPublic;
}> {
  const eventId = `die_${crypto.randomUUID().slice(0, 10)}`;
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
  let extraction: DocumentWorkerExtractionResult;
  try {
    await writePrivateFile(storageKey, params.fileBuffer, params.mimeType);
    extraction = await extractWithDocumentWorker({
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
    });
  } catch (error) {
    persistenceStatus = 'FAILED';
    extraction = {
      succeeded: false,
      confidence: 0,
      fields: null,
      rawTextSnippet: null,
      errorMessage: error instanceof Error ? error.message : 'Original document could not be stored.',
      isDocument: null,
      isAviationDocument: null,
      provider: '15d-document-intelligence-api',
      model: 'unavailable',
    };
  }

  const validation = runDeterministicValidation({
    extraction,
    declaredDocType: params.declaredDocType,
    requirement: params.requirement,
    submittedMetadata: params.submittedMetadata,
  });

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
