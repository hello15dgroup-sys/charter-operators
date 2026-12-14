import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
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

const EXTRACTION_MODEL = 'gemini-4-hydrogen';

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

interface GeminiExtractionResult {
  succeeded: boolean;
  confidence: number;
  fields: ExtractedDocumentFields | null;
  rawTextSnippet: string | null;
  errorMessage: string | null;
}

async function extractWithGeminiVision(params: {
  fileBuffer: Buffer;
  mimeType: string;
  declaredDocType: string;
  scope: DocumentScope;
}): Promise<GeminiExtractionResult> {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return {
      succeeded: false,
      confidence: 0,
      fields: null,
      rawTextSnippet: null,
      errorMessage: 'Document extraction service is not configured with a valid server-side vision key.',
    };
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const prompt = [
      'You are the 15D Wings™ Aviation Document Intelligence extraction engine.',
      `The operator declared this upload under scope "${params.scope}" as document type "${params.declaredDocType}".`,
      'Extract ONLY what is visibly present in the attached file. Do NOT invent, guess, or extrapolate missing values.',
      'If a field is not clearly visible, return null for that field.',
      'Classify document_category as one of:',
      'AIR_OPERATOR_CERTIFICATE, OPERATIONS_SPECIFICATIONS, INSURANCE_CERTIFICATE, DANGEROUS_GOODS_APPROVAL,',
      'CERTIFICATE_OF_AIRWORTHINESS, AIRCRAFT_REGISTRATION_CERT, RADIO_LICENCE, MAINTENANCE_RELEASE,',
      'PILOT_LICENCE, MEDICAL_CERTIFICATE, TYPE_RATING_ENDORSEMENT, ENGINEER_LICENCE,',
      'OVERFLIGHT_PERMIT, CREW_MANIFEST, FLIGHT_PLAN_FILING, POST_FLIGHT_TECH_LOG, UNRELATED_DOCUMENT.',
      'For company certificates, extract holder/company name, certificate number, issuing authority, issue date and expiry date.',
      'For insurance, extract policy number, insurer/authority, coverage limit and the visible policy validity dates.',
      'For aircraft records, extract registration mark, manufacturer serial number, certificate number, authority and validity dates.',
      'For crew credentials, extract holder name, licence category, medical class or aircraft type rating as applicable.',
      'For permits, extract permit number, issuing authority, issuer country, covered jurisdictions, flight reference and validity period.',
      'For manifests, extract the flight reference and aligned crew member names and crew roles as visible lists.',
      'For flight plans, extract flight reference, departure airport, arrival airport and filing status.',
      'For post-flight technical logs, extract aircraft registration, date, signatory name and maintenance action.',
      'All values must be visible in the file. Do not infer missing fields from the declared document type or uploaded form data.',
      'Format dates as YYYY-MM-DD when clearly readable.',
      'Return readability as CLEAR, PARTIAL, or ILLEGIBLE, and set visual_alterations_detected to true only if tampering/cropping/obscuring is visibly evident.',
    ].join('\n');

    const response = await ai.models.generateContent({
      model: EXTRACTION_MODEL,
      contents: [
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: params.mimeType,
                data: params.fileBuffer.toString('base64'),
              },
            },
            { text: prompt },
          ],
        },
      ],
      config: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            document_category: { type: Type.STRING, nullable: true },
            holder_or_company_name: { type: Type.STRING, nullable: true },
            document_number: { type: Type.STRING, nullable: true },
            aircraft_registration: { type: Type.STRING, nullable: true },
            issuing_authority: { type: Type.STRING, nullable: true },
            issuer_country: { type: Type.STRING, nullable: true },
            issue_date: { type: Type.STRING, nullable: true },
            expiry_date: { type: Type.STRING, nullable: true },
            aircraft_serial_number: { type: Type.STRING, nullable: true },
            valid_from: { type: Type.STRING, nullable: true },
            valid_until: { type: Type.STRING, nullable: true },
            next_inspection_due: { type: Type.STRING, nullable: true },
            policy_number: { type: Type.STRING, nullable: true },
            coverage_limit: { type: Type.STRING, nullable: true },
            operational_approvals: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
            approval_scope: { type: Type.STRING, nullable: true },
            licence_category: { type: Type.STRING, nullable: true },
            medical_class: { type: Type.STRING, nullable: true },
            type_rating: { type: Type.STRING, nullable: true },
            permit_jurisdictions: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
            flight_reference: { type: Type.STRING, nullable: true },
            departure_airport: { type: Type.STRING, nullable: true },
            arrival_airport: { type: Type.STRING, nullable: true },
            filing_status: { type: Type.STRING, nullable: true },
            crew_member_names: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
            crew_roles: { type: Type.ARRAY, items: { type: Type.STRING }, nullable: true },
            signatory_name: { type: Type.STRING, nullable: true },
            maintenance_action: { type: Type.STRING, nullable: true },
            readability: { type: Type.STRING },
            visual_alterations_detected: { type: Type.BOOLEAN },
            confidence: { type: Type.NUMBER },
            visible_summary: { type: Type.STRING },
            raw_visible_text_excerpt: { type: Type.STRING, nullable: true },
          },
          required: [
            'readability',
            'visual_alterations_detected',
            'confidence',
            'visible_summary',
          ],
        },
      },
    });

    const rawJson = (response.text || '').trim();
    if (!rawJson) {
      return {
        succeeded: false,
        confidence: 0,
        fields: null,
        rawTextSnippet: null,
        errorMessage: 'Vision engine returned an empty response.',
      };
    }

    const parsed = JSON.parse(rawJson) as {
      document_category?: string | null;
      holder_or_company_name?: string | null;
      document_number?: string | null;
      aircraft_registration?: string | null;
      issuing_authority?: string | null;
      issuer_country?: string | null;
      issue_date?: string | null;
      expiry_date?: string | null;
      aircraft_serial_number?: string | null;
      valid_from?: string | null;
      valid_until?: string | null;
      next_inspection_due?: string | null;
      policy_number?: string | null;
      coverage_limit?: string | null;
      operational_approvals?: string[] | null;
      approval_scope?: string | null;
      licence_category?: string | null;
      medical_class?: string | null;
      type_rating?: string | null;
      permit_jurisdictions?: string[] | null;
      flight_reference?: string | null;
      departure_airport?: string | null;
      arrival_airport?: string | null;
      filing_status?: string | null;
      crew_member_names?: string[] | null;
      crew_roles?: string[] | null;
      signatory_name?: string | null;
      maintenance_action?: string | null;
      readability?: string;
      visual_alterations_detected?: boolean;
      confidence?: number;
      visible_summary?: string;
      raw_visible_text_excerpt?: string | null;
    };

    const readabilityRaw = String(parsed.readability || 'PARTIAL').toUpperCase();
    const readability: ExtractedDocumentFields['readability'] =
      readabilityRaw === 'CLEAR' || readabilityRaw === 'ILLEGIBLE'
        ? readabilityRaw
        : 'PARTIAL';

    const confidence = Math.max(0, Math.min(1, Number(parsed.confidence ?? 0.5)));

    return {
      succeeded: true,
      confidence,
      fields: {
        document_category: parsed.document_category || null,
        holder_or_company_name: parsed.holder_or_company_name || null,
        document_number: parsed.document_number || null,
        aircraft_registration: parsed.aircraft_registration || null,
        issuing_authority: parsed.issuing_authority || null,
        issuer_country: parsed.issuer_country || null,
        issue_date: parsed.issue_date || null,
        expiry_date: parsed.expiry_date || null,
        aircraft_serial_number: parsed.aircraft_serial_number || null,
        valid_from: parsed.valid_from || null,
        valid_until: parsed.valid_until || null,
        next_inspection_due: parsed.next_inspection_due || null,
        policy_number: parsed.policy_number || null,
        coverage_limit: parsed.coverage_limit || null,
        operational_approvals: Array.isArray(parsed.operational_approvals) ? parsed.operational_approvals.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())) : null,
        approval_scope: parsed.approval_scope || null,
        licence_category: parsed.licence_category || null,
        medical_class: parsed.medical_class || null,
        type_rating: parsed.type_rating || null,
        permit_jurisdictions: Array.isArray(parsed.permit_jurisdictions) ? parsed.permit_jurisdictions.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())) : null,
        flight_reference: parsed.flight_reference || null,
        departure_airport: parsed.departure_airport || null,
        arrival_airport: parsed.arrival_airport || null,
        filing_status: parsed.filing_status || null,
        crew_member_names: Array.isArray(parsed.crew_member_names) ? parsed.crew_member_names.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())) : null,
        crew_roles: Array.isArray(parsed.crew_roles) ? parsed.crew_roles.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())) : null,
        signatory_name: parsed.signatory_name || null,
        maintenance_action: parsed.maintenance_action || null,
        readability,
        visual_alterations_detected: Boolean(parsed.visual_alterations_detected),
        visible_summary: String(parsed.visible_summary || 'Document processed.'),
      },
      rawTextSnippet: parsed.raw_visible_text_excerpt || null,
      errorMessage: null,
    };
  } catch (err) {
    return {
      succeeded: false,
      confidence: 0,
      fields: null,
      rawTextSnippet: null,
      errorMessage: err instanceof Error ? err.message : 'Vision extraction failed.',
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
  if (a === b) return 'MATCH';
  return 'MISMATCH';
}

export interface DeterministicValidationInput {
  extraction: GeminiExtractionResult;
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
  const value = (fields as unknown as Record<string, unknown>)[key];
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

  if (!extractedType) {
    return review(['The vision engine did not establish a document category from visible evidence.']);
  }

  if (extractedType === 'UNRELATED_DOCUMENT') {
    return {
      documentStatus: 'REJECTED',
      validationDecision: 'REJECTED_INVALID_DOCUMENT',
      fieldMatches: { document_category: 'MISMATCH' },
      reasons: ['The uploaded file does not appear to be an aviation or operational document.'],
      resolvedExpiresAt,
      resolvedDocumentNumber: resolvedNumber,
      resolvedIssuingAuthority: resolvedAuthority,
    };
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

  if (f.readability === 'ILLEGIBLE' || f.visual_alterations_detected) {
    const reasons: string[] = [];
    if (f.readability === 'ILLEGIBLE') reasons.push('The document image or scan is too unclear to read reliably.');
    if (f.visual_alterations_detected) reasons.push('Possible visual alteration or obscured fields detected; compliance team review is required.');
    return review(reasons, fieldMatches);
  }

  const requiredFields = REQUIRED_VISIBLE_FIELDS[expectedType];
  if (!requiredFields) {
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
  try {
    await writePrivateFile(storageKey, params.fileBuffer, params.mimeType);
  } catch {
    persistenceStatus = 'FAILED';
  }

  const extraction = await extractWithGeminiVision({
    fileBuffer: params.fileBuffer,
    mimeType: params.mimeType,
    declaredDocType: params.declaredDocType,
    scope: params.scope,
  });

  const deterministicValidation = runDeterministicValidation({
    extraction,
    declaredDocType: params.declaredDocType,
    requirement: params.requirement,
    submittedMetadata: params.submittedMetadata,
  });
  const validation: DeterministicValidationOutput =
    persistenceStatus === 'PERSISTED'
      ? deterministicValidation
      : {
          ...deterministicValidation,
          documentStatus: 'PROCESSING_FAILED',
          validationDecision: 'NOT_REQUESTED',
          reasons: [
            ...deterministicValidation.reasons,
            'PRIVATE_EVIDENCE_NOT_DURABLY_STORED: the document was not accepted because its evidence file could not be persisted to private storage.',
          ],
        };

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
    extraction_provider: 'google-gemini-vision',
    extraction_model: EXTRACTION_MODEL,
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
