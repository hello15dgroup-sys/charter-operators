import crypto from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  hashPassword,
  hasPermission,
  issueSessionToken,
  revokeSession,
  revokeAllUserSessions,
  requireOperatorAuth,
  ROLE_PERMISSIONS,
  sendError,
  sendSuccess,
  verifyPassword,
  verifySessionToken,
  type AuthenticatedRequest,
} from '../auth.ts';
import {
  computeClosureBlockers,
  computeCrewCredentialState,
  computeReadinessAndEligibility,
  computeRestrictions,
  envelopeAircraft,
  envelopeBase,
  envelopeDestination,
  envelopeDocument,
  envelopeDva,
  envelopeKyc,
  envelopeMission,
  envelopeWithdrawal,
  getOrganisationBalances,
} from '../stateEngine.ts';
import { createAuditEvent, store, syncDocumentExpirations } from '../store.ts';
import {
  getMailerReadiness,
  notifyOperatorByOrganisation,
  sendOperatorCommunicationEmail,
  sendPasswordResetEmail,
  sendTeamInvitationEmail,
  sendVerificationEmail,
} from '../services/mailer.ts';
import { getPersistenceDiagnostics, persistStoreNow } from '../services/persistence.ts';
import { claimAccessCode, consumeAuthToken, consumeEmailVerificationToken, createAuthToken, enforceAuthRateLimit, finalizeOperatorAccessCode, findExistingAccessCodeClaim, requestIp } from '../services/authSecurity.ts';
import {
  lookupOperatorAccessCode,
  syncExternalAccessCodeEmailChange,
  syncExternalAccessCodeRedemption,
} from '../services/operatorAccessCodes.ts';
import {
  classifyRoute,
  resolveAirportByCode,
  searchAirports,
} from '../services/airfields.ts';
import { getSupabaseAdmin, isSupabaseConfigured } from '../services/supabase.ts';
import { beginMfaEnrollment, confirmMfaEnrollment, disableMfa, getMfaEnabled, isMfaKeyConfigured, verifyMfaCode } from '../services/mfa.ts';
import {
  aircraftDocumentUploadHandler,
  analyzeCentralEndpointHandler,
  crewDocumentUploadHandler,
  getDocumentEventsHandler,
  getDocumentExpirationsHandler,
  getMissionComplianceHandler,
  handleOptionalSingleFileUpload,
  handleRequiredSingleFileUpload,
  maintenanceRecordHandler,
  missionEvidenceHandler,
  operatorUploadEndpointHandler,
  replaceDocumentMultipartOrJsonHandler,
  serveSignedPrivateFileHandler,
} from './documents.ts';
import type {
  HeartbeatStatus,
  KycApplication,
  OperatorDocument,
  OperatorRole,
  PivotRecoveryState,
} from '../types.ts';

async function registrationStep<T>(stage: string, operation: () => Promise<T>, timeoutMs = 12000): Promise<T> {
  const startedAt = Date.now();
  console.info('[15D OCC] Registration stage started.', { stage });
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error(`Registration stage timed out: ${stage}`)), timeoutMs);
    });
    const result = await Promise.race([operation(), timeout]);
    console.info('[15D OCC] Registration stage completed.', { stage, durationMs: Date.now() - startedAt });
    return result;
  } catch (error) {
    console.error('[15D OCC] Registration stage failed.', {
      stage,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message.slice(0, 240) : 'Unknown error',
    });
    throw error;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function loadOperatorUserFromDurableStore(
  selector: { id: string } | { email: string },
): Promise<(typeof store.users)[number] | undefined> {
  const client = getSupabaseAdmin();
  if (!client) {
    if (process.env.NODE_ENV === 'production') throw new Error('Durable operator identity storage is unavailable.');
    return 'id' in selector
      ? store.users.find((user) => user.id === selector.id)
      : store.users.find((user) => user.email.toLowerCase() === selector.email.toLowerCase());
  }

  let query = client.from('operator_users')
    .select('id,email,full_name,password_hash,email_verified,mfa_enabled,is_platform_admin,account_status,payload');
  query = 'id' in selector ? query.eq('id', selector.id) : query.eq('email', selector.email.toLowerCase());
  const { data, error } = await query.maybeSingle();
  if (error) throw new Error('Durable operator identity lookup failed: ' + error.message);
  if (!data) return undefined;

  const profile = (data.payload || {}) as Record<string, unknown>;
  const user = {
    id: String(data.id),
    email: String(data.email).toLowerCase(),
    full_name: String(data.full_name),
    first_name: String(profile.first_name || String(data.full_name).split(' ')[0] || ''),
    last_name: String(profile.last_name || ''),
    phone: String(profile.phone || ''),
    password_hash: String(data.password_hash || ''),
    password_configured: profile.password_configured !== false,
    onboarding_email: String(profile.onboarding_email || data.email),
    auth_source: String(profile.auth_source || 'PASSWORD') as any,
    email_verified: Boolean(data.email_verified),
    email_verify_token: null,
    password_reset_token: null,
    mfa_enabled: Boolean(data.mfa_enabled),
    account_status: String(data.account_status || 'ACTIVE'),
    is_platform_admin: Boolean(data.is_platform_admin),
    created_at: String(profile.created_at || new Date().toISOString()),
  } as (typeof store.users)[number];

  const userIndex = store.users.findIndex((item) => item.id === user.id);
  if (userIndex >= 0) store.users[userIndex] = user;
  else store.users.push(user);

  const { data: memberships, error: membershipError } = await client
    .from('organisation_memberships')
    .select('id,user_id,organisation_id,role,status,created_at')
    .eq('user_id', user.id);
  if (membershipError) throw new Error('Durable operator membership lookup failed: ' + membershipError.message);

  for (const membership of memberships || []) {
    const normalized = {
      id: String(membership.id),
      user_id: String(membership.user_id),
      organisation_id: String(membership.organisation_id),
      role: membership.role,
      status: membership.status,
      invited_by: null,
      created_at: String(membership.created_at),
    } as (typeof store.memberships)[number];
    const index = store.memberships.findIndex((item) => item.id === normalized.id);
    if (index >= 0) store.memberships[index] = normalized;
    else store.memberships.push(normalized);
  }

  const organisationIds = [...new Set((memberships || []).map((membership) => String(membership.organisation_id)))];
  if (organisationIds.length) {
    const { data: organisations, error: organisationError } = await client
      .from('organisations')
      .select('id,payload')
      .in('id', organisationIds);
    if (organisationError) throw new Error('Durable operator organisation lookup failed: ' + organisationError.message);
    for (const row of organisations || []) {
      const organisation = row.payload as (typeof store.organisations)[number] | null;
      if (!organisation) continue;
      const index = store.organisations.findIndex((item) => item.id === row.id);
      if (index >= 0) store.organisations[index] = organisation;
      else store.organisations.push(organisation);
    }
  }
  return user;
}

export const operatorRouter = Router();

function hashPayload(body: unknown): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(body ?? {}))
    .digest('hex');
}

type DurableOperatorLink = {
  operator: { id: string; operator_id: string; company_name: string; contact_email: string; integrity_index?: number | null; reputation_rating?: number | null; dispatch_reliability_score?: number | null };
  organisation: { legal_name: string; trading_name: string; aoc_number: string | null; incorporation_country: string | null };
};

async function resolveDurableOperatorLink(auth: NonNullable<AuthenticatedRequest['auth']>): Promise<DurableOperatorLink | null> {
  const client = getSupabaseAdmin();
  if (!client) throw new Error('Durable operator storage is unavailable.');
  const { data: organisation, error: organisationError } = await client.from('organisations')
    .select('legal_name,trading_name,aoc_number,incorporation_country').eq('id', auth.organisationId).maybeSingle();
  if (organisationError || !organisation) throw new Error('OPERATOR_ORGANISATION_LINK_UNAVAILABLE');
  const select = 'id,operator_id,company_name,contact_email,integrity_index,reputation_rating,dispatch_reliability_score';
  const { data: byEmail, error: emailError } = await client.from('operators').select(select).eq('contact_email', auth.email).limit(2);
  if (emailError) throw new Error('OPERATOR_IDENTITY_LOOKUP_FAILED');
  let operator = byEmail?.length === 1 ? byEmail[0] : null;
  if (!operator) {
    for (const name of [...new Set([organisation.trading_name, organisation.legal_name].filter(Boolean))]) {
      const { data, error } = await client.from('operators').select(select).ilike('company_name', String(name)).limit(2);
      if (error) throw new Error('OPERATOR_IDENTITY_LOOKUP_FAILED');
      if (data?.length === 1) { operator = data[0]; break; }
    }
  }
  if (!operator?.id || !operator?.operator_id) return null;
  return {
    operator: {
      id: String(operator.id), operator_id: String(operator.operator_id),
      company_name: String(operator.company_name || organisation.trading_name || organisation.legal_name),
      contact_email: String(operator.contact_email || auth.email),
      integrity_index: operator.integrity_index ?? null,
      reputation_rating: operator.reputation_rating ?? null,
      dispatch_reliability_score: operator.dispatch_reliability_score ?? null,
    },
    organisation: {
      legal_name: String(organisation.legal_name || ''),
      trading_name: String(organisation.trading_name || organisation.legal_name || ''),
      aoc_number: organisation.aoc_number ? String(organisation.aoc_number) : null,
      incorporation_country: organisation.incorporation_country ? String(organisation.incorporation_country) : null,
    },
  };
}

function mapCatalogueTypeToOccCategory(type: string): 'ULTRA' | 'HEAVY' | 'SUPER_MIDSIZE' | 'AIRLINER' | 'LIGHT' | 'MIDSIZE' | 'TURBOPROP' {
  const normalized = type.toLowerCase();
  if (normalized.includes('ultra long')) return 'ULTRA';
  if (normalized.includes('super midsize')) return 'SUPER_MIDSIZE';
  if (normalized.includes('midsize')) return 'MIDSIZE';
  if (normalized.includes('light') || normalized.includes('very light')) return 'LIGHT';
  if (normalized.includes('turboprop')) return 'TURBOPROP';
  if (normalized.includes('airliner') || normalized.includes('regional jet')) return 'AIRLINER';
  return 'HEAVY';
}

const aircraftMediaUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } }).single('file');

const kycEvidenceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }).single('file');
function handleKycEvidenceUpload(req: Request, res: Response, next: NextFunction): void {
  kycEvidenceUpload(req, res, (error: unknown) => {
    if (!error) { next(); return; }
    const authReq = req as AuthenticatedRequest;
    if ((error as { code?: string })?.code === 'LIMIT_FILE_SIZE') {
      sendError(res, 413, 'KYC_EVIDENCE_TOO_LARGE', 'Corporate compliance evidence must not exceed 20 MB.', authReq.requestId);
      return;
    }
    sendError(res, 400, 'KYC_EVIDENCE_UPLOAD_FAILED', 'The selected compliance document could not be processed.', authReq.requestId);
  });
}
function kycEvidenceMagicMatches(buffer: Buffer, mime: string): boolean {
  if (mime === 'application/pdf') return buffer.length > 5 && buffer.toString('ascii', 0, 5) === '%PDF-';
  return mediaMagicMatches(buffer, mime);
}

function handleAircraftMediaUpload(req: Request, res: Response, next: NextFunction): void {
  aircraftMediaUpload(req, res, (error: unknown) => {
    if (!error) { next(); return; }
    const authReq = req as AuthenticatedRequest;
    if ((error as { code?: string })?.code === 'LIMIT_FILE_SIZE') {
      sendError(res, 413, 'AIRCRAFT_MEDIA_TOO_LARGE', 'Aircraft media must not exceed 50 MB.', authReq.requestId);
      return;
    }
    sendError(res, 400, 'AIRCRAFT_MEDIA_UPLOAD_FAILED', 'The selected aircraft media could not be processed.', authReq.requestId);
  });
}
function mediaMagicMatches(buffer: Buffer, mime: string): boolean {
  if (mime === 'image/jpeg') return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/png') return buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mime === 'image/webp') return buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  if (mime === 'image/heic' || mime === 'image/heif' || mime === 'video/mp4' || mime === 'video/quicktime') return buffer.length > 12 && buffer.toString('ascii', 4, 8) === 'ftyp';
  if (mime === 'video/webm') return buffer.length > 4 && buffer.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
  return false;
}
function safeMediaFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() || 'aircraft-media';
  return base.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 100) || 'aircraft-media';
}

function checkIdempotency(
  scopeKey: string,
  req: AuthenticatedRequest,
  res: Response,
  requestId: string,
): { replayed: boolean; cacheKey: string | null; payloadHash: string } {
  const idempKey = String(req.headers['idempotency-key'] || (req.body && req.body.idempotency_key) || '').trim();
  const payloadHash = hashPayload(req.body);
  if (!idempKey) {
    return { replayed: false, cacheKey: null, payloadHash };
  }
  const cacheKey = `${scopeKey}:${idempKey}`;
  const existing = store.idempotencyCache.get(cacheKey);
  if (existing) {
    if (existing.payloadHash !== payloadHash) {
      sendError(
        res,
        409,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key was reused with a materially different request payload.',
        requestId,
      );
      return { replayed: true, cacheKey, payloadHash };
    }
    res.status(existing.status).json(existing.body);
    return { replayed: true, cacheKey, payloadHash };
  }
  return { replayed: false, cacheKey, payloadHash };
}

function storeIdempotencyResponse(
  cacheKey: string | null,
  payloadHash: string,
  status: number,
  body: unknown,
) {
  if (cacheKey) {
    store.idempotencyCache.set(cacheKey, { payloadHash, status, body });
  }
}

// ============================================================================
// 0. BLOCK ANY INTERNAL ENGINE PATHS EXPLICITLY (SECTION 20)
// ============================================================================
operatorRouter.all('/internal/*', (req: AuthenticatedRequest, res) => {
  sendError(
    res,
    403,
    'INTERNAL_ENGINE_FORBIDDEN',
    'Internal ICC, ORM, Pivot, and Financial Operations endpoints are never exposed to operators.',
    req.requestId,
  );
});

// ============================================================================
// 1. ACCESS-CODE VALIDATION, REGISTRATION, EMAIL VERIFICATION & AUTH (§3)
// ============================================================================

function isSandboxEnabled(): boolean {
  return process.env.ALLOW_SANDBOX_MODE === 'true';
}

export function getOperatorAuthConfig(_req: unknown, res: Response): void {
  const diag = getPersistenceDiagnostics();
  const mail = getMailerReadiness();
  sendSuccess(res, 200, {
    needs_bootstrap: !store.users.some((u) => u.is_platform_admin),
    sandbox_enabled: isSandboxEnabled(),
    mail_configured: mail.configured,
    gas_url_configured: mail.urlConfigured,
    gas_secret_configured: mail.secretConfigured,
    mfa_key_configured: isMfaKeyConfigured(),
    supabase_configured: isSupabaseConfigured(),
    supabase_connected: diag.supabaseConnected,
    schema_ready: diag.schemaReady,
    storage_ready: diag.storageReady,
  });
}

operatorRouter.get('/auth/config', getOperatorAuthConfig);

operatorRouter.get('/auth/access-codes/preview', (req, res) => {
  if (!isSandboxEnabled()) {
    sendError(res, 403, 'SANDBOX_DISABLED', 'Access code preview is disabled in production.');
    return;
  }
  sendSuccess(res, 200, {
    available_codes: store.accessCodes.map((c) => ({
      code: c.code,
      status: c.status,
      intended_operator_name: c.intended_operator_name,
      expires_at: c.expires_at,
    })),
  });
});

operatorRouter.post('/access-codes/validate', async (req: AuthenticatedRequest, res) => {
  const code = String(req.body?.access_code || req.body?.code || '').trim();
  const email = String(req.body?.email || req.body?.mail || '').trim().toLowerCase();
  const limit = await enforceAuthRateLimit('access_code_validate',email || 'anonymous',requestIp(req),10,900,900);
  if (!limit.allowed) { sendError(res,429,'AUTH_RATE_LIMITED','Too many invitation validation attempts. Try again later.',undefined,{retry_after_seconds:limit.retryAfterSeconds}); return; }
  const match = await lookupOperatorAccessCode(code, email || undefined);

  if (!match.matched || !match.record) {
    const map: Record<string, { status: number; code: string; msg: string }> = {
      EMAIL_REQUIRED: {
        status: 400,
        code: 'EMAIL_REQUIRED_FOR_ACCESS_CODE',
        msg: 'Enter the email address matched to this access code.',
      },
      EMAIL_MISMATCH: {
        status: 403,
        code: 'ACCESS_CODE_EMAIL_MISMATCH',
        msg: 'This access code does not match that email address.',
      },
      EMAIL_UPDATED_USE_NEW_LOGIN: {
        status: 403,
        code: 'EMAIL_UPDATED_USE_NEW_LOGIN',
        msg: 'Your login email was updated after onboarding. Please sign in with your updated email.',
      },
      ALREADY_REDEEMED: {
        status: 409,
        code: 'ACCESS_CODE_ALREADY_REDEEMED',
        msg: 'Single-use access code has already been redeemed.',
      },
      EXPIRED: {
        status: 410,
        code: 'ACCESS_CODE_EXPIRED',
        msg: 'Access code has expired.',
      },
      REVOKED: {
        status: 403,
        code: 'ACCESS_CODE_REVOKED',
        msg: 'Access code has been revoked.',
      },
    };
    const err = map[match.reason || ''] || {
      status: 404,
      code: 'ACCESS_CODE_INVALID',
      msg: 'Access code was not found.',
    };
    sendError(res, err.status, err.code, err.msg);
    return;
  }

  // Never reveal introducing broker identity
  sendSuccess(res, 200, {
    valid: true,
    operator_category: match.record.operator_category,
    operator_name: match.metadata?.operatorName || match.record.intended_operator_name || '',
    expires_at: match.record.expires_at,
    existing_workspace: Boolean(match.existingOrganisationId),
    registration_allowed: true,
  });
});

operatorRouter.post('/auth/access-code/redeem', async (req: AuthenticatedRequest, res) => {
  const code = String(req.body?.access_code || req.body?.code || '').trim();
  const email = String(req.body?.email || req.body?.mail || '').trim().toLowerCase();
  const match = await lookupOperatorAccessCode(code, email || undefined);
  if (!match.matched || !match.record || match.existingOrganisationId) {
    sendError(
      res,
      400,
      'ACCESS_CODE_NOT_REDEEMABLE',
      'Access code is invalid, mismatched, expired, or already redeemed.',
    );
    return;
  }
  sendSuccess(res, 200, {
    valid: true,
    operator_category: match.record.operator_category,
    expires_at: match.record.expires_at,
    registration_allowed: true,
  });
});

operatorRouter.post('/auth/code-login', (_req, res) => {
  sendError(res, 410, 'INVITATION_LOGIN_RETIRED', 'Invitation codes are onboarding-only. Use your email and password, then complete authenticator MFA.');
});

operatorRouter.post('/auth/register', async (req: AuthenticatedRequest, res) => {
  let registrationStage = 'idempotency_check';
  try {
  const idemp = checkIdempotency('public_register', req, res, 'req_reg');
  if (idemp.replayed) return;

  const code = String(req.body?.access_code || req.body?.code || '').trim();
  const email = String(req.body?.email || req.body?.mail || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  registrationStage = 'rate_limit';
  const registrationLimit = await registrationStep('rate_limit', () => enforceAuthRateLimit('registration', email, requestIp(req), 5, 3600, 3600));
  if (!registrationLimit.allowed) { sendError(res, 429, 'AUTH_RATE_LIMITED', 'Too many registration attempts. Try again later.', undefined, { retry_after_seconds: registrationLimit.retryAfterSeconds }); return; }
  const firstName = String(req.body?.first_name || '').trim();
  const lastName = String(req.body?.last_name || '').trim();
  const fullName = String(req.body?.full_name || `${firstName} ${lastName}`.trim()).trim();
  const phone = String(req.body?.phone || '');
  const requestedLegalName = String(req.body?.legal_name || '').trim();
  const requestedRegistrationNumber = String(req.body?.registration_number || '').trim();

  if (!code || !email || !fullName || password.length < 12) {
    sendError(
      res,
      400,
      'INVALID_REGISTRATION_INPUT',
      'Access code, email, full name, and password (min 12 chars) are required.',
    );
    return;
  }

  registrationStage = 'access_code_lookup';
  const match = await registrationStep('access_code_lookup', () => lookupOperatorAccessCode(code, email));
  if (!match.matched || !match.record || match.existingOrganisationId) {
    if (match.reason === 'EMAIL_MISMATCH') {
      sendError(
        res,
        403,
        'ACCESS_CODE_EMAIL_MISMATCH',
        'This invitation code was issued for a different operator email address.',
      );
      return;
    }
    sendError(res, 400, 'ACCESS_CODE_NOT_REDEEMABLE', 'Access code is invalid, expired, or already redeemed.');
    return;
  }
  const accessRecord = match.record;

  const pendingClaim = match.pendingClaim;
  if (requestedRegistrationNumber && store.organisations.some((o) =>
    o.registration_number.toLowerCase() === requestedRegistrationNumber.toLowerCase() &&
    (!pendingClaim || o.id !== pendingClaim.organisationId)
  )) {
    sendError(res, 409, 'DUPLICATE_CORPORATE_IDENTITY', 'Corporate registration number already exists.');
    return;
  }
  const identityClient = getSupabaseAdmin();
  if (!identityClient) throw new Error('Durable registration identity storage is unavailable.');
  const { data: existingIdentity, error: identityLookupError } = await identityClient
    .from('operator_users').select('id,email_verified,account_status').eq('email', email).maybeSingle();
  if (identityLookupError) throw new Error('Could not verify whether this email is already registered.');
  if (existingIdentity) {
    const canResumeSamePendingClaim =
      Boolean(pendingClaim) &&
      existingIdentity.id === pendingClaim?.userId &&
      !existingIdentity.email_verified &&
      String(existingIdentity.account_status || '') === 'EMAIL_VERIFICATION_PENDING';
    if (!canResumeSamePendingClaim) {
      if (!existingIdentity.email_verified && String(existingIdentity.account_status || '') === 'EMAIL_VERIFICATION_PENDING') {
        sendError(res, 409, 'EMAIL_VERIFICATION_PENDING', 'Your account is already created and waiting for email verification. Enter your verification code or request a new email.');
        return;
      }
      sendError(res, 409, 'EMAIL_ALREADY_REGISTERED', 'An account already exists for this email. Please use Password Sign In or Forgot Password.');
      return;
    }
  }

  // Reuse the immutable IDs from an earlier same-email claim. Never create a
  // second organisation/user identity for a single-use invitation.
  let orgId = pendingClaim?.organisationId || `org_${crypto.randomUUID().slice(0, 8)}`;
  let userId = pendingClaim?.userId || `usr_${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();
  // Complete expensive credential derivation before reserving the one-time code.
  registrationStage = 'password_hash';
  const passwordHash = await registrationStep('password_hash', () => hashPassword(password));

  let claimed = Boolean(pendingClaim);
  if (!claimed) {
    registrationStage = 'claim_access_code';
    claimed = await registrationStep('claim_access_code', () => claimAccessCode(code, userId, orgId, email, accessRecord.source === 'SUPABASE_OPERATOR_ACCESS_CODES'));
    if (!claimed) {
      // Close the race where another identical onboarding request claimed the
      // code between lookup and claim. Reuse only the same code+email binding.
      registrationStage = 'recover_existing_claim';
      const concurrentClaim = await registrationStep('recover_existing_claim', () => findExistingAccessCodeClaim(code, email));
      if (concurrentClaim) {
        orgId = concurrentClaim.organisation_id;
        userId = concurrentClaim.user_id;
        claimed = true;
      }
    }
  }
  if (!claimed) {
    sendError(res, 409, 'ACCESS_CODE_ALREADY_REDEEMED', 'This invitation has already been claimed by another onboarding attempt.');
    return;
  }
  accessRecord.status = 'REDEEMED';
  accessRecord.redeemed_at = now;
  accessRecord.redeemed_by_email = email;
  accessRecord.organisation_id = orgId;
  registrationStage = 'sync_external_invitation';
  await registrationStep('sync_external_invitation', () => syncExternalAccessCodeRedemption(accessRecord, orgId, email));

  if (!store.organisations.some((item) => item.id === orgId)) store.organisations.push({
    id: orgId,
    uuid: crypto.randomUUID(),
    legal_name: requestedLegalName || 'Pending legal entity details',
    trading_name: requestedLegalName || 'Pending legal entity details',
    registration_number: requestedRegistrationNumber || `PENDING-${orgId}`,
    incorporation_country: 'PENDING',
    registered_address: 'Pending Profile Completion',
    operational_address: 'Pending Profile Completion',
    business_email: email,
    business_phone: phone,
    website: '',
    aoc_number: 'PENDING',
    operating_jurisdictions: [],
    operating_regions: [],
    authorised_representatives: [fullName],
    beneficial_owners_summary: 'Pending OFIC KYC disclosure',
    standing: 'ONBOARDING',
    onboarded_by_broker_id: accessRecord.broker_id,
    earned_broker_attribution_id: null,
    broker_attribution_status: accessRecord.broker_id ? 'PENDING_QUALIFICATION' : 'NOT_REFERRED',
    broker_commission_status: 'NOT_ENTITLED',
    closure_status: 'NONE',
    closure_reason: null,
    closure_requested_effective_date: null,
    closure_blockers: [],
    updated_at: now,
  });

  const userRecord = {
    id: userId,
    email,
    first_name: firstName || fullName.split(' ')[0] || 'Operator',
    last_name: lastName || fullName.split(' ').slice(1).join(' ') || 'User',
    full_name: fullName,
    phone,
    password_hash: passwordHash,
    password_configured: true,
    onboarding_email: email,
    auth_source: 'ACCESS_CODE' as const,
    email_verified: false,
    email_verify_token: null,
    password_reset_token: null,
    mfa_enabled: false,
    account_status: 'EMAIL_VERIFICATION_PENDING',
    created_at: now,
  };
  const existingUserById = store.users.find((item) => item.id === userId);
  if (existingUserById) {
    if (existingUserById.email.toLowerCase() !== email) {
      throw new Error('Recovered OCC operator identity is bound to a different email.');
    }
    Object.assign(existingUserById, userRecord);
  } else {
    store.users.push(userRecord);
  }

  if (!store.memberships.some((item) => item.user_id === userId && item.organisation_id === orgId)) store.memberships.push({
    id: `mem_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: orgId,
    user_id: userId,
    role: 'ORG_OWNER',
    status: 'ACTIVE',
    invited_by: null,
    created_at: now,
  });

  // Corporate KYC is an independent workflow. Registration does not create or submit a KYC application.

  createAuditEvent({
    request_id: 'req_reg',
    correlation_id: `REG-${orgId}`,
    actor_id: userId,
    actor_role: 'ORG_OWNER',
    organisation_id: orgId,
    resource_id: orgId,
    event_type: 'OPERATOR_REGISTERED_WITH_ACCESS_CODE',
    previous_state: 'UNREGISTERED',
    resulting_state: 'EMAIL_VERIFICATION_PENDING',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  // The claim row is the serialization lock for this one-time registration.
  // This RPC writes identity, organisation, owner membership and credentials
  // in one PostgreSQL transaction before the invitation can be retired.
  registrationStage = 'persist_account';
  const registrationClient = getSupabaseAdmin();
  if (!registrationClient) throw new Error('Durable registration storage is unavailable.');
  const registrationOrg = store.organisations.find((item) => item.id === orgId);
  const registrationUser = store.users.find((item) => item.id === userId);
  const registrationMembership = store.memberships.find((item) => item.user_id === userId && item.organisation_id === orgId);
  if (!registrationOrg || !registrationUser || !registrationMembership) {
    throw new Error('Registration identity could not be assembled completely.');
  }
  const registrationUserPayload = {
    ...registrationUser,
    payload: {
      first_name: registrationUser.first_name,
      last_name: registrationUser.last_name,
      phone: registrationUser.phone,
      onboarding_email: registrationUser.onboarding_email,
      auth_source: registrationUser.auth_source,
      password_configured: registrationUser.password_configured,
      created_at: registrationUser.created_at,
    },
  };
  const { error: registrationError } = await registrationClient.rpc('occ_complete_operator_registration', {
    p_user: registrationUserPayload,
    p_organisation: registrationOrg,
    p_membership: registrationMembership,
    p_email: email,
  });
  if (registrationError) throw new Error('Atomic operator registration failed: ' + registrationError.message);
  registrationStage = 'retire_invitation';
  const invitationRetired = await registrationStep('retire_invitation', () => finalizeOperatorAccessCode(userId, email));
  if (!invitationRetired) {
    sendError(res, 503, 'INVITATION_RETIREMENT_FAILED', 'Your account was created, but the invitation could not yet be retired. Sign in or contact 15D Operations.');
    return;
  }
  store.accessCodes.splice(0, store.accessCodes.length, ...store.accessCodes.filter((item) => item.code.toUpperCase() !== code.toUpperCase()));
  registrationStage = 'persist_account_snapshot';
  await registrationStep('persist_account_snapshot', () => persistStoreNow());
  registrationStage = 'create_email_verification';
  const verificationToken = await registrationStep('create_email_verification', () =>
    createAuthToken(userId, 'EMAIL_VERIFY', { email }, 60 * 60));
  const verificationMail = await registrationStep('send_email_verification', () =>
    sendVerificationEmail({
      to: email,
      fullName,
      organisationName: registrationOrg.legal_name,
      verificationToken,
    }), 25000);
  const body = {
    success: true,
    data: {
      user_id: userId,
      organisation_id: orgId,
      email,
      verification_required: true,
      email_dispatched: verificationMail.dispatched,
      ...(verificationMail.dispatched ? {} : { mail_error: verificationMail.reason || 'Verification email could not be dispatched.' }),
      account_status: 'EMAIL_VERIFICATION_PENDING',
    },
    meta: { request_id: 'req_reg', timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 201, body);
  res.status(201).json(body);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Unknown registration failure';
    console.error('[15D OCC] Operator registration failed.', {
      stage: registrationStage,
      error: detail.slice(0, 240),
      requestId: String(req.headers['idempotency-key'] || '').slice(0, 80) || 'missing',
    });
    sendError(
      res,
      503,
      'REGISTRATION_TEMPORARILY_UNAVAILABLE',
      'Account setup could not be completed safely. Your invitation claim has been preserved; please retry shortly or contact 15D Operations.',
    );
  }
});

operatorRouter.post('/auth/verify-email', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const token = String(req.body?.verification_token || req.body?.token || '').replace(/\s+/g, '').trim();
    if (!token || (/^\d{6}$/.test(token) && !email)) {
      sendError(res, 400, 'INVALID_VERIFICATION_TOKEN', 'Enter both your email address and the 6-digit verification code.');
      return;
    }
    const limit = await enforceAuthRateLimit('email_verify', email, requestIp(req), 8, 1800, 1800);
    if (!limit.allowed) { sendError(res, 429, 'AUTH_RATE_LIMITED', 'Too many verification attempts. Try again later.', undefined, { retry_after_seconds: limit.retryAfterSeconds }); return; }
    const consumed = await consumeEmailVerificationToken(token, email);
    const user = consumed ? await loadOperatorUserFromDurableStore({ id: consumed.user_id }) : undefined;
    if (!user || (email && user.email.toLowerCase() !== email)) {
      sendError(res, 400, 'INVALID_VERIFICATION_TOKEN', 'Verification code is invalid or expired.');
      return;
    }

    user.email_verified = true;
    user.account_status = 'ACTIVE';
    user.email_verify_token = null;
    const membership = store.memberships.find((m) => m.user_id === user.id && m.status === 'ACTIVE');
    if (!membership) {
      sendError(res, 403, 'NO_ACTIVE_MEMBERSHIP', 'No active organisation membership found.');
      return;
    }

    await persistStoreNow();
    const mfaEnabled = await getMfaEnabled(user.id);
    const sessionToken = await issueSessionToken(user.id, membership.organisation_id, req.headers['user-agent']);
    sendSuccess(res, 200, {
      status: 'EMAIL_VERIFIED',
      token: sessionToken,
      organisation_id: membership.organisation_id,
      role: membership.role,
      mfa_enrollment_required: !mfaEnabled,
    });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Email verification service unavailable.');
  }
});

operatorRouter.post('/auth/resend-verification', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const limit = await enforceAuthRateLimit('resend_verification',email,requestIp(req),5,900,900);
    if (!limit.allowed) {
      const waitMinutes = Math.max(1, Math.ceil((limit.retryAfterSeconds || 60) / 60));
      sendError(res, 429, 'AUTH_RATE_LIMITED', `Too many verification emails requested. Wait ${waitMinutes} minute(s) before requesting a new code.`, undefined, { retry_after_seconds: limit.retryAfterSeconds });
      return;
    }
    if (!getMailerReadiness().configured) {
      sendError(res, 503, 'MAIL_NOT_CONFIGURED', 'Email delivery is unavailable because the GAS mail webhook URL is not configured.');
      return;
    }
    const user = await loadOperatorUserFromDurableStore({ email });
    if (user?.email_verified) { sendSuccess(res, 200, { sent: true, mail_dispatched: false }); return; }
    if (!user) {
      sendSuccess(res, 200, { sent: true, mail_dispatched: false });
      return;
    }
    const verificationToken = await createAuthToken(user.id, 'EMAIL_VERIFY', { email: user.email }, 60 * 60);
    user.email_verify_token = null;
    const membership = store.memberships.find((m) => m.user_id === user.id);
    const org = membership ? store.organisations.find((o) => o.id === membership.organisation_id) : null;
    const mailRes = await sendVerificationEmail({
      to: user.email,
      fullName: user.full_name,
      organisationName: org?.legal_name || '15D Wings™ Operator',
      verificationToken,
    });
    if (!mailRes.dispatched && !isSandboxEnabled()) {
      sendError(res, 503, 'MAIL_DISPATCH_FAILED', mailRes.reason || 'Verification email could not be sent right now.');
      return;
    }
    sendSuccess(res, 200, {
      sent: true,
      mail_dispatched: mailRes.dispatched,
      ...(isSandboxEnabled() && !mailRes.dispatched
        ? { verification_token_preview: verificationToken }
        : {}),
    });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Verification resend service unavailable.');
  }
});

operatorRouter.post('/auth/login', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const limit = await enforceAuthRateLimit('password_login', email, requestIp(req), 8, 900, 900);
    if (!limit.allowed) { sendError(res, 429, 'AUTH_RATE_LIMITED', 'Too many sign-in attempts. Try again later.', undefined, { retry_after_seconds: limit.retryAfterSeconds }); return; }
    const user = await loadOperatorUserFromDurableStore({ email });
    if (!user || !await verifyPassword(password, user.password_hash)) {
      sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
      return;
    }
    if (!user.email_verified) {
      sendError(res, 403, 'EMAIL_VERIFICATION_REQUIRED', 'Verify your email address before signing in. Use Resend Verification if needed.');
      return;
    }
    if ((user as any).account_status !== 'ACTIVE') {
      sendError(res, 403, 'ACCOUNT_NOT_ACTIVE', 'This operator account is not active. Contact 15D Operations.');
      return;
    }
    const mfaEnabled = await getMfaEnabled(user.id);
    if (!mfaEnabled) {
      // Password-authenticated bootstrap session is restricted by the router-level
      // MFA gate to enrollment, password setup, /me, and logout only.
      const membership = store.memberships.find((m) => m.user_id === user.id && m.status === 'ACTIVE');
      if (!membership && !user.is_platform_admin) {
        sendError(res, 403, 'MEMBERSHIP_REVOKED', 'Membership is not active.');
        return;
      }
      const orgId = membership?.organisation_id || '__PLATFORM__';
      const token = await issueSessionToken(user.id, orgId, req.headers['user-agent']);
      sendSuccess(res, 200, {
        status: 'MFA_SETUP_REQUIRED',
        token,
        mfa_enrollment_required: true,
        user: { id: user.id, email: user.email, full_name: user.full_name, organisation_id: orgId },
      });
      return;
    }
    const code = String(req.body?.mfa_code || '').trim();
    if (!code) {
      sendError(res, 401, 'MFA_REQUIRED', 'Enter the six-digit authenticator code or a recovery code.', undefined, { mfa_required: true });
      return;
    }
    if (!await verifyMfaCode(user.id, code)) {
      sendError(res, 401, 'MFA_INVALID', 'Authenticator or recovery code is invalid or already used.');
      return;
    }
    const membership = store.memberships.find((m) => m.user_id === user.id && m.status === 'ACTIVE');
    if (!membership && !user.is_platform_admin) {
      sendError(res, 403, 'MEMBERSHIP_REVOKED', 'Membership is not active.');
      return;
    }
    const orgId = membership?.organisation_id || '__PLATFORM__';
    const role = membership?.role || 'ORG_OWNER';
    const token = await issueSessionToken(user.id, orgId, req.headers['user-agent']);
    sendSuccess(res, 200, {
      token,
      user: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role,
        organisation_id: orgId,
        is_platform_admin: Boolean(user.is_platform_admin),
        mfa_enabled: mfaEnabled,
      },
    });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Sign-in service unavailable.');
  }
});

operatorRouter.post('/auth/refresh', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const oldToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const parsed = await verifySessionToken(oldToken);
    if (!parsed) {
      sendError(res, 401, 'INVALID_REFRESH_SESSION', 'Valid active session token required.');
      return;
    }
    await revokeSession(parsed.sid);
    const newToken = await issueSessionToken(parsed.uid, parsed.orgId, req.headers['user-agent']);
    sendSuccess(res, 200, { token: newToken });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Session refresh unavailable.');
  }
});

operatorRouter.post('/auth/forgot-password', async (req, res) => {
  try {
    if (!getMailerReadiness().configured) {
      sendError(res, 503, 'MAIL_NOT_CONFIGURED', 'Password recovery email cannot be sent because the GAS mail webhook URL is not configured.');
      return;
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    const limit = await enforceAuthRateLimit('password_recovery', email, requestIp(req), 5, 3600, 3600);
    if (!limit.allowed) { sendSuccess(res, 200, { message: 'If the account exists, recovery instructions have been sent to your email.' }); return; }
    const user = await loadOperatorUserFromDurableStore({ email });
    if (user) {
      const resetToken = await createAuthToken(user.id, 'PASSWORD_RESET', {}, 60 * 60);
      user.password_reset_token = null;
      const mailRes = await sendPasswordResetEmail({
        to: user.email,
        fullName: user.full_name,
        resetToken,
      });
      if (!mailRes.dispatched) {
        sendError(res, 503, 'MAIL_DISPATCH_FAILED', mailRes.reason || 'Password recovery email could not be sent right now.');
        return;
      }
    }
    sendSuccess(res, 200, {
      mail_dispatched: true,
      message: 'If the account exists, a password recovery code has been sent to your email.',
    });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Password recovery service unavailable.');
  }
});

operatorRouter.post('/auth/reset-password', async (req, res) => {
  try {
    const token = String(req.body?.reset_token || '').trim();
    const newPassword = String(req.body?.new_password || '');
    const limit = await enforceAuthRateLimit('password_reset', 'ip', requestIp(req), 5, 1800, 1800);
    if (!limit.allowed) { sendError(res, 429, 'AUTH_RATE_LIMITED', 'Too many password-reset attempts. Try again later.', undefined, { retry_after_seconds: limit.retryAfterSeconds }); return; }
    if (newPassword.length < 12) { sendError(res,400,'INVALID_RESET_REQUEST','Password must be at least 12 characters.'); return; }
    const consumed = await consumeAuthToken(token, 'PASSWORD_RESET');
    const user = consumed ? await loadOperatorUserFromDurableStore({ id: consumed.user_id }) : undefined;
    if (!user || !token || newPassword.length < 12) {
      sendError(res, 400, 'INVALID_RESET_REQUEST', 'Invalid reset token or password too short.');
      return;
    }
    user.password_hash = await hashPassword(newPassword);
    user.password_configured = true;
    user.auth_source = 'PASSWORD';
    user.password_reset_token = null;
    const authClient = getSupabaseAdmin();
    if (!authClient) throw new Error('Durable authentication storage is unavailable.');
    const { error: credentialError } = await authClient.from('occ_auth_credentials')
      .upsert(
        { user_id: user.id, password_hash: user.password_hash, updated_at: new Date().toISOString() },
        { onConflict: 'user_id' },
      );
    if (credentialError) throw new Error('Could not update durable password credentials.');
    await persistStoreNow();
    await revokeAllUserSessions(user.id);
    sendSuccess(res, 200, { password_reset: true });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Password reset service unavailable.');
  }
});

operatorRouter.get('/auth/sandbox-personas', (_req, res) => {
  if (!isSandboxEnabled()) {
    sendError(res, 403, 'SANDBOX_DISABLED', 'Sandbox personas are disabled.');
    return;
  }
  sendSuccess(res, 200, {
    personas: store.memberships
      .filter((m) => m.status === 'ACTIVE')
      .map((m) => {
        const u = store.users.find((usr) => usr.id === m.user_id);
        const org = store.organisations.find((o) => o.id === m.organisation_id);
        return {
          user_id: m.user_id,
          full_name: u?.full_name ?? 'Operator User',
          email: u?.email ?? '',
          role: m.role,
          organisation_id: m.organisation_id,
          organisation_name: org?.trading_name ?? m.organisation_id,
          standing: org?.standing ?? 'ACTIVE',
        };
      }),
  });
});

operatorRouter.post('/auth/switch-sandbox', async (req, res) => {
  try {
    if (!isSandboxEnabled()) {
      sendError(res, 403, 'SANDBOX_DISABLED', 'Sandbox persona switching is disabled.');
      return;
    }
    const requestedUserId = String(req.body?.user_id || 'usr_meridian_owner');
    const user = store.users.find((u) => u.id === requestedUserId);
    if (!user) {
      sendError(res, 404, 'SANDBOX_USER_NOT_FOUND', 'Sandbox user not found.');
      return;
    }
    const membership = store.memberships.find((m) => m.user_id === user.id && m.status === 'ACTIVE');
    if (!membership) {
      sendError(res, 403, 'MEMBERSHIP_NOT_ACTIVE', 'Sandbox membership is not active.');
      return;
    }
    const token = await issueSessionToken(user.id, membership.organisation_id, req.headers['user-agent']);
    sendSuccess(res, 200, {
      token,
      organisation_id: membership.organisation_id,
      role: membership.role,
      user: { id: user.id, email: user.email, full_name: user.full_name },
    });
  } catch (err) {
    sendError(res, 503, 'AUTHENTICATION_SERVICE_UNAVAILABLE', err instanceof Error ? err.message : 'Sandbox switch service unavailable.');
  }
});

// ============================================================================
// PROTECTED OPERATOR API ROUTES
// ============================================================================
operatorRouter.use(requireOperatorAuth);

// Enforce MFA as a server-side access gate. Until enrollment is confirmed, the
// authenticated onboarding session can reach only password setup, MFA setup,
// logout, and the minimal /me bootstrap endpoint.
operatorRouter.use(async (req: AuthenticatedRequest, res, next) => {
  try {
    const userId = req.auth?.userId;
    if (!userId) return sendError(res, 401, 'AUTHENTICATION_REQUIRED', 'Sign-in is required.', req.requestId);
    if (await getMfaEnabled(userId)) return next();
    const allowed =
      (req.method === 'POST' && ['/auth/mfa/enroll', '/auth/mfa/confirm', '/auth/logout', '/auth/set-password'].includes(req.path)) ||
      (req.method === 'GET' && req.path === '/me');
    if (allowed) return next();
    return sendError(res, 403, 'MFA_ENROLLMENT_REQUIRED', 'Complete authenticator MFA enrollment before accessing the operator workspace.', req.requestId, { mfa_enrollment_required: true });
  } catch {
    return sendError(res, 503, 'MFA_STATUS_UNAVAILABLE', 'MFA status could not be verified. Protected access is blocked.', req.requestId);
  }
});

// Authenticator MFA (RFC 6238 TOTP: Google Authenticator, Microsoft Authenticator, 1Password, etc.)
operatorRouter.post('/auth/mfa/enroll', async (req: AuthenticatedRequest, res) => {
  try {
    const user = store.users.find((u) => u.id === req.auth?.userId);
    if (!user) return sendError(res, 404, 'USER_NOT_FOUND', 'User account not found.', req.requestId);
    if (!isMfaKeyConfigured()) {
      return sendError(
        res,
        503,
        'MFA_KEY_NOT_CONFIGURED',
        'Two-step authenticator enrollment cannot start because the server secret OCC_MFA_ENCRYPTION_KEY (64 hex characters) is not configured in environment Secrets.',
        req.requestId,
      );
    }
    const limit = await enforceAuthRateLimit('mfa_enroll',user.id,requestIp(req),10,3600,3600);
    if (!limit.allowed) return sendError(res,429,'AUTH_RATE_LIMITED','Too many authenticator enrollment attempts. Try again later.',req.requestId,{retry_after_seconds:limit.retryAfterSeconds});
    const result = await beginMfaEnrollment(user.id, user.email);
    return sendSuccess(res, 200, result, req.requestId);
  } catch (err) {
    return sendError(res, 400, 'MFA_ENROLLMENT_FAILED', err instanceof Error ? err.message : 'MFA enrollment failed.', req.requestId);
  }
});

operatorRouter.post('/auth/mfa/confirm', async (req: AuthenticatedRequest, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!/^\d{6}$/.test(code)) return sendError(res, 400, 'INVALID_MFA_CODE', 'Enter the six-digit code from your authenticator.', req.requestId);
    const result = await confirmMfaEnrollment(req.auth!.userId, code);
    return sendSuccess(res, 200, result, req.requestId);
  } catch (err) {
    return sendError(res, 400, 'MFA_CONFIRMATION_FAILED', err instanceof Error ? err.message : 'MFA confirmation failed.', req.requestId);
  }
});

operatorRouter.post('/auth/logout', async (req: AuthenticatedRequest, res) => {
  if (req.auth) {
    await revokeSession(req.auth.sessionId);
  }
  sendSuccess(res, 200, { status: 'LOGGED_OUT' }, req.requestId);
});

// ============================================================================
// 2. AUTHENTICATED USER, ORGANISATION, SESSIONS & SECURITY (§3.6, §3.7, §18)
// ============================================================================

operatorRouter.post('/auth/change-email', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const user = store.users.find((u) => u.id === auth.userId);
  if (!user) { sendError(res,404,'USER_NOT_FOUND','User account not found.',req.requestId); return; }
  const newEmail = String(req.body?.new_email || req.body?.email || '').trim().toLowerCase();
  const currentPassword = String(req.body?.current_password || '');
  const updateBusinessEmail = req.body?.update_business_email !== false;
  if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    sendError(res,400,'INVALID_EMAIL','Please provide a valid email address.',req.requestId); return;
  }
  if (user.email.toLowerCase() === newEmail) {
    sendError(res,400,'SAME_EMAIL','New email address matches your current sign-in email.',req.requestId); return;
  }
  const hasPasswordConfigured = user.password_configured === true ||
    (user.password_configured !== false && user.auth_source !== 'ACCESS_CODE');
  if (hasPasswordConfigured && !await verifyPassword(currentPassword,user.password_hash)) {
    sendError(res,401,'INVALID_PASSWORD','Enter your current password to confirm changing your sign-in email.',req.requestId); return;
  }
  if (store.users.some((u) => u.id !== user.id && u.email.toLowerCase() === newEmail)) {
    sendError(res,409,'EMAIL_ALREADY_REGISTERED','Another account is already using that email address.',req.requestId); return;
  }
  const client = getSupabaseAdmin();
  if (client) {
    const {data:existing,error} = await client.from('operator_users').select('id').eq('email',newEmail).neq('id',user.id).maybeSingle();
    if (error) { sendError(res,503,'IDENTITY_LOOKUP_UNAVAILABLE','Could not verify the new email address.',req.requestId); return; }
    if (existing) { sendError(res,409,'EMAIL_ALREADY_REGISTERED','Another account is already using that email address.',req.requestId); return; }
  }
  const token = await createAuthToken(user.id,'EMAIL_CHANGE',{
    new_email:newEmail, update_business_email:updateBusinessEmail, previous_email:user.email,
  },60*60);
  const mail = await sendOperatorCommunicationEmail({
    to:newEmail,
    title:'Confirm your 15D Wings™ sign-in email change',
    subject:'15D Wings™ OCC — Confirm Your New Sign-In Email',
    greetingName:user.full_name,
    summaryLines:['A request was made to change the sign-in email on your 15D Wings™ OCC account.','Enter the one-time confirmation code below in your current OCC session. This code expires in 1 hour.'],
    details:[{label:'New sign-in email',value:newEmail},{label:'Confirmation code',value:token}],
    template:'EMAIL_CHANGE_CONFIRMATION',
    metadata:{user_id:user.id,organisation_id:auth.organisationId},
  });
  if (!mail.dispatched) {
    sendError(res,503,'EMAIL_CHANGE_DELIVERY_FAILED','The confirmation email could not be sent. Your sign-in email has not changed.',req.requestId);
    return;
  }
  sendSuccess(res,200,{verification_required:true,email:newEmail,mail_dispatched:true},req.requestId);
});

operatorRouter.post('/auth/change-email/confirm', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const token = String(req.body?.token || '').replace(/\s+/g, '').trim();
  const limit = await enforceAuthRateLimit('email_change_confirm','ip',requestIp(req),5,1800,1800);
  if (!limit.allowed) { sendError(res,429,'AUTH_RATE_LIMITED','Too many email confirmation attempts. Try again later.',req.requestId,{retry_after_seconds:limit.retryAfterSeconds}); return; }
  const consumed = await consumeAuthToken(token,'EMAIL_CHANGE');
  const user = consumed && consumed.user_id === auth.userId ? store.users.find((u) => u.id === consumed.user_id) : undefined;
  const newEmail = String(consumed?.metadata?.new_email || '').trim().toLowerCase();
  if (!user || !newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    sendError(res,400,'INVALID_EMAIL_CHANGE_TOKEN','Email confirmation code is invalid or expired.',req.requestId); return;
  }
  if (store.users.some((u) => u.id !== user.id && u.email.toLowerCase() === newEmail)) {
    sendError(res,409,'EMAIL_ALREADY_REGISTERED','Another account is already using that email address.',req.requestId); return;
  }
  const client = getSupabaseAdmin();
  if (client) {
    const {data:existing,error} = await client.from('operator_users').select('id').eq('email',newEmail).neq('id',user.id).maybeSingle();
    if (error || existing) { sendError(res,error?503:409,error?'IDENTITY_LOOKUP_UNAVAILABLE':'EMAIL_ALREADY_REGISTERED',error?'Could not verify the new email address.':'Another account is already using that email address.',req.requestId); return; }
  }
  const previousEmail = user.email;
  user.email = newEmail;
  user.email_verified = true;
  user.email_verify_token = null;
  const updateBusinessEmail = consumed!.metadata.update_business_email === true;
  const membership = store.memberships.find((m) => m.user_id === user.id && m.status === 'ACTIVE');
  const org = membership ? store.organisations.find((o) => o.id === membership.organisation_id) : undefined;
  if (org && updateBusinessEmail) { org.business_email = newEmail; org.updated_at = new Date().toISOString(); }
  if (org) {
    for (const code of store.accessCodes) if (code.organisation_id === org.id) code.redeemed_by_email = newEmail;
    await syncExternalAccessCodeEmailChange(org.id,newEmail);
  }
  createAuditEvent({
    request_id:req.requestId || 'req_email_change', correlation_id:'EMAIL-'+user.id,
    actor_id:user.id, actor_role:membership?.role || 'ORG_OWNER',
    organisation_id:membership?.organisation_id || '__PLATFORM__', resource_id:user.id,
    event_type:'OPERATOR_EMAIL_CHANGED', previous_state:previousEmail, resulting_state:newEmail,
    outcome:'SUCCESS', failure_reason:null,
  });
  await persistStoreNow();
  await revokeAllUserSessions(user.id);
  await sendOperatorCommunicationEmail({
    to:previousEmail,title:'15D Wings™ sign-in email changed',
    subject:'15D Wings™ OCC — Sign-In Email Changed',
    greetingName:user.full_name,
    summaryLines:['The sign-in email on your 15D Wings™ OCC account has been changed.','If you did not authorise this change, contact 15D Operations Support immediately.'],
    details:[{label:'Previous email',value:previousEmail},{label:'New email',value:newEmail}],
    template:'SIGNIN_EMAIL_CHANGED',
    metadata:{user_id:user.id},
  });
  sendSuccess(res,200,{email:newEmail,previous_email:previousEmail,verification_complete:true,sessions_revoked:true},req.requestId);
});

operatorRouter.post('/auth/set-password', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const user = store.users.find((u) => u.id === auth.userId);
  if (!user) {
    sendError(res, 404, 'USER_NOT_FOUND', 'User account not found.', req.requestId);
    return;
  }

  const currentPassword = String(req.body?.current_password || '');
  const newPassword = String(req.body?.new_password || '');
  if (newPassword.length < 12) {
    sendError(
      res,
      400,
      'INVALID_PASSWORD',
      'New password must be at least 12 characters.',
      req.requestId,
    );
    return;
  }

  const hasPasswordConfigured =
    user.password_configured === true ||
    (user.password_configured !== false && user.auth_source !== 'ACCESS_CODE');

  if (hasPasswordConfigured && !await verifyPassword(currentPassword, user.password_hash)) {
    sendError(
      res,
      401,
      'INVALID_PASSWORD',
      'Your current password is incorrect.',
      req.requestId,
    );
    return;
  }

  const newHash = await hashPassword(newPassword);
  const previousAuthSource = user.auth_source;
  user.password_hash = newHash;
  user.password_configured = true;
  user.auth_source = 'PASSWORD';
  const authClient = getSupabaseAdmin();
  if (authClient) {
    const { error: credErr } = await authClient
      .from('occ_auth_credentials')
      .upsert(
        {
          user_id: user.id,
          password_hash: newHash,
          password_changed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' },
      );
    if (credErr) {
      sendError(res, 503, 'CREDENTIAL_UPDATE_FAILED', 'Could not update durable password credentials.', req.requestId);
      return;
    }
  }
  if (!hasPasswordConfigured && previousAuthSource === 'ACCESS_CODE') {
    const retired = await finalizeOperatorAccessCode(user.id, user.email);
    if (!retired) {
      sendError(res, 503, 'INVITATION_RETIREMENT_FAILED', 'The invitation could not be securely retired. Contact 15D Operations.', req.requestId);
      return;
    }
    store.accessCodes.splice(0, store.accessCodes.length, ...store.accessCodes.filter((item) => item.organisation_id !== auth.organisationId));
  }
  await persistStoreNow();

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `PWD-${user.id}`,
    actor_id: user.id,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: user.id,
    event_type: 'OPERATOR_PASSWORD_UPDATED',
    previous_state: hasPasswordConfigured ? 'PASSWORD_SET' : 'ACCESS_CODE_ONLY',
    resulting_state: 'PASSWORD_SET',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    preferredEmails: [user.email],
    title: 'Operator Password Configured',
    subject: '15D Wings™ OCC — Account Password Updated',
    summaryLines: [
      `The sign-in password for ${user.email} has been ${hasPasswordConfigured ? 'updated' : 'configured'}.`,
    ],
    details: [
      { label: 'Account', value: user.email },
      { label: 'Status', value: 'PASSWORD_SET' },
    ],
    ctaLabel: 'Open Command Center',
    ctaPath: '/',
    template: 'PASSWORD_UPDATED',
    metadata: { user_id: user.id },
  });

  sendSuccess(res, 200, { password_configured: true }, req.requestId);
});

operatorRouter.get('/me', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const user = store.users.find((u) => u.id === auth.userId);
  if (!user) {
    sendError(res, 404, 'USER_NOT_FOUND', 'User account not found.', req.requestId);
    return;
  }
  const org = store.organisations.find((o) => o.id === auth.organisationId);
  const passwordConfigured = user.password_configured === true || (user.password_configured !== false && user.auth_source !== 'ACCESS_CODE');
  let mfaEnabled = false;
  try {
    mfaEnabled = await getMfaEnabled(user.id);
  } catch (err) {
    sendError(res, 503, 'MFA_STATUS_UNAVAILABLE', err instanceof Error ? err.message : 'MFA status unavailable.', req.requestId);
    return;
  }
  sendSuccess(res, 200, {
    user_id: user.id, operator_id: org?.id || '__PLATFORM__',
    organisation_id: org?.id || '__PLATFORM__',
    organisation_name: org?.legal_name || '15D Wings™ Operations Control',
    email: user.email, onboarding_email: user.onboarding_email || null,
    password_configured: passwordConfigured, full_name: user.full_name,
    email_verified: user.email_verified, mfa_enabled: mfaEnabled,
    account_status: org?.standing || 'ACTIVE', role: auth.role,
    permissions: auth.permissions, is_platform_admin: Boolean(user.is_platform_admin),
  }, req.requestId);
});

operatorRouter.get('/permissions', (req: AuthenticatedRequest, res) => {
  sendSuccess(
    res,
    200,
    { role: req.auth!.role, permissions: req.auth!.permissions, role_matrix: ROLE_PERMISSIONS },
    req.requestId,
  );
});

const getOrgHandler = (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const org = store.organisations.find((o) => o.id === auth.organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Organisation record not found.', req.requestId);
    return;
  }
  sendSuccess(
    res,
    200,
    {
      resource_id: org.id,
      status: org.standing,
      permitted_actions: hasPermission(auth, 'EDIT_ORGANISATION') ? ['UPDATE_PROFILE'] : [],
      required_actions: org.standing === 'ONBOARDING' ? ['COMPLETE_ORGANISATION_PROFILE'] : [],
      restriction: org.standing === 'RESTRICTED' ? 'Active compliance restrictions present.' : null,
      operator_actionable_reason:
        org.standing === 'ACTIVE'
          ? 'Organisation active. Material corporate edits trigger compliance review.'
          : 'Organisation requires onboarding completion or restriction resolution.',
      deadline: null,
      last_updated_at: org.updated_at,
      data: org,
    },
    req.requestId,
  );
};

const patchOrgHandler = (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'EDIT_ORGANISATION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot modify organisation profile.', req.requestId);
    return;
  }
  const org = store.organisations.find((o) => o.id === auth.organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Organisation record not found.', req.requestId);
    return;
  }
  const prevStanding = org.standing;
  const fields = [
    'trading_name',
    'incorporation_country',
    'registered_address',
    'operational_address',
    'business_email',
    'business_phone',
    'website',
    'aoc_number',
  ] as const;
  for (const key of fields) {
    if (typeof req.body?.[key] === 'string') {
      org[key] = req.body[key].trim();
    }
  }
  if (Array.isArray(req.body?.operating_regions)) {
    const seenCodes = new Set<string>();
    const normalizedRegions: Array<{
      icao_code: string;
      iata_code?: string | null;
      airport_name: string;
      city?: string | null;
      country?: string | null;
    }> = [];
    for (const entry of req.body.operating_regions) {
      if (!entry || typeof entry !== 'object') continue;
      const icaoCode = String((entry as Record<string, unknown>).icao_code || '')
        .trim()
        .toUpperCase();
      const airportName = String((entry as Record<string, unknown>).airport_name || '').trim();
      if (icaoCode.length < 2 || !airportName) continue;
      if (seenCodes.has(icaoCode)) continue;
      seenCodes.add(icaoCode);
      const iataRaw = (entry as Record<string, unknown>).iata_code;
      const cityRaw = (entry as Record<string, unknown>).city;
      const countryRaw = (entry as Record<string, unknown>).country;
      normalizedRegions.push({
        icao_code: icaoCode,
        iata_code: iataRaw ? String(iataRaw).trim().toUpperCase() : null,
        airport_name: airportName,
        city: cityRaw ? String(cityRaw).trim() : null,
        country: countryRaw ? String(countryRaw).trim().toUpperCase() : null,
      });
    }
    org.operating_regions = normalizedRegions;
    org.operating_jurisdictions = normalizedRegions.map(
      (r) => `${r.icao_code} — ${r.airport_name}`,
    );
  } else if (Array.isArray(req.body?.operating_jurisdictions)) {
    org.operating_jurisdictions = req.body.operating_jurisdictions.map(String);
  }
  org.updated_at = new Date().toISOString();

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `ORG-${org.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: org.id,
    resource_id: org.id,
    event_type: 'ORGANISATION_PROFILE_UPDATED',
    previous_state: prevStanding,
    resulting_state: org.standing,
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  sendSuccess(res, 200, org, req.requestId);
};

operatorRouter.get('/organisation', getOrgHandler);
operatorRouter.patch('/organisation', patchOrgHandler);
operatorRouter.get('/profile', getOrgHandler);
operatorRouter.patch('/profile', patchOrgHandler);

// Airfields & Region-of-Operation Airport Lookup (Airfield Worker / Supabase public.airports)
operatorRouter.get('/airports/search', async (req: AuthenticatedRequest, res) => {
  const q = String(req.query?.q || '').trim();
  if (q.length < 2) {
    sendSuccess(
      res,
      200,
      {
        query: q,
        source: 'SUPABASE_AIRPORTS',
        items: [],
        by_code: {},
      },
      req.requestId,
    );
    return;
  }

  try {
    const result = await searchAirports(q);
    sendSuccess(res, 200, result, req.requestId);
  } catch (err) {
    sendError(
      res,
      502,
      'AIRPORT_LOOKUP_FAILED',
      err instanceof Error ? err.message : 'Unable to query airport directory.',
      req.requestId,
    );
  }
});

operatorRouter.post('/airports/classify', async (req: AuthenticatedRequest, res) => {
  try {
    const result = await classifyRoute(req.body || {});
    sendSuccess(res, 200, result, req.requestId);
  } catch (err) {
    sendError(
      res,
      502,
      'ROUTE_CLASSIFICATION_FAILED',
      err instanceof Error ? err.message : 'Unable to classify route jurisdiction.',
      req.requestId,
    );
  }
});

// Organisation Users & Memberships (§18.3)
const listMembersHandler = (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const items = store.memberships
    .filter((m) => m.organisation_id === auth.organisationId)
    .map((m) => {
      const u = store.users.find((usr) => usr.id === m.user_id);
      return {
        id: m.id,
        user_id: m.user_id,
        email: u?.email ?? '',
        full_name: u?.full_name ?? '',
        role: m.role,
        status: m.status,
        mfa_enabled: u?.mfa_enabled ?? false,
        created_at: m.created_at,
      };
    });
  sendSuccess(
    res,
    200,
    {
      permitted_actions: hasPermission(auth, 'MANAGE_MEMBERS')
        ? ['INVITE_MEMBER', 'UPDATE_MEMBER_ROLE', 'REMOVE_MEMBER']
        : [],
      items,
    },
    req.requestId,
  );
};

const inviteMemberHandler = async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_MEMBERS')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Insufficient permission to invite users.', req.requestId);
    return;
  }
  const email = String(req.body?.email || '').trim().toLowerCase();
  const fullName = String(req.body?.full_name || '').trim();
  const role = String(req.body?.role || 'READ_ONLY') as OperatorRole;
  if (!email || !fullName || !(role in ROLE_PERMISSIONS)) {
    sendError(res, 400, 'INVALID_MEMBER_PAYLOAD', 'Valid email, full name, and role are required.', req.requestId);
    return;
  }
  let user = store.users.find((u) => u.email === email);
  let setupToken: string | null = null;
  if (!user) {
    user = {
      id: `usr_${crypto.randomUUID().slice(0, 8)}`,
      email,
      first_name: fullName.split(' ')[0] || 'Member',
      last_name: fullName.split(' ').slice(1).join(' ') || 'User',
      full_name: fullName,
      phone: '',
      password_hash: await hashPassword(crypto.randomBytes(16).toString('hex')),
      password_configured: false,
      auth_source: 'INVITE',
      email_verified: true,
      email_verify_token: null,
      password_reset_token: null,
      mfa_enabled: false,
      created_at: new Date().toISOString(),
    };
    store.users.push(user);
    setupToken = await createAuthToken(user.id,'PASSWORD_RESET',{invitation:true,organisation_id:auth.organisationId},24*60*60);
  }
  if (!user) { sendError(res,500,'MEMBER_PROVISIONING_FAILED','Could not provision the invited member.',req.requestId); return; }
  const existing = store.memberships.find(
    (m) => m.organisation_id === auth.organisationId && m.user_id === user.id && m.status !== 'REVOKED',
  );
  if (existing) {
    sendError(res, 409, 'MEMBER_ALREADY_EXISTS', 'User already belongs to this organisation.', req.requestId);
    return;
  }
  const membership = {
    id: `mem_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    user_id: user.id,
    role,
    status: 'ACTIVE' as const,
    invited_by: auth.userId,
    created_at: new Date().toISOString(),
  };
  store.memberships.push(membership);
  await persistStoreNow();

  const org = store.organisations.find((o) => o.id === auth.organisationId);
  if (setupToken) {
    await sendTeamInvitationEmail({
      to: email, fullName, organisationName: org?.legal_name || '15D Wings™ Operator',
      role, invitedBy: auth.fullName, resetToken: setupToken,
    });
  } else {
    await sendOperatorCommunicationEmail({
      to:email,title:'You have been added to a 15D Wings™ operator workspace',
      subject:'15D Wings™ OCC — Workspace Access Granted',greetingName:fullName,
      summaryLines:[`${auth.fullName} added you to ${org?.legal_name || 'an operator workspace'} as ${role}. Sign in with your existing account credentials.`],
      template:'TEAM_MEMBER_ADDED',metadata:{user_id:user.id,organisation_id:auth.organisationId},
    });
  }

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `MEM-${membership.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: membership.id,
    event_type: 'MEMBER_INVITED',
    previous_state: 'NONE',
    resulting_state: `ACTIVE:${role}`,
    outcome: 'SUCCESS',
    failure_reason: null,
  });
  sendSuccess(res, 201, membership, req.requestId);
};

operatorRouter.get('/members', listMembersHandler);
operatorRouter.post('/members/invite', inviteMemberHandler);
operatorRouter.get('/organisation/users', listMembersHandler);
operatorRouter.post('/organisation/users/invitations', inviteMemberHandler);

operatorRouter.patch('/members/:id', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_MEMBERS')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Insufficient permission.', req.requestId);
    return;
  }
  const membership = store.memberships.find(
    (m) => m.id === req.params.id && m.organisation_id === auth.organisationId,
  );
  if (!membership) {
    sendError(res, 404, 'MEMBER_NOT_FOUND', 'Organisation member not found.', req.requestId);
    return;
  }
  const prev = `${membership.status}:${membership.role}`;
  if (req.body?.role && req.body.role in ROLE_PERMISSIONS) {
    if (membership.user_id === auth.userId && req.body.role !== auth.role) {
      sendError(res, 403, 'SELF_ROLE_MODIFICATION_FORBIDDEN', 'Users cannot elevate or modify their own role.', req.requestId);
      return;
    }
    membership.role = req.body.role as OperatorRole;
  }
  if (req.body?.status === 'REVOKED' || req.body?.status === 'SUSPENDED' || req.body?.status === 'ACTIVE') {
    if (membership.user_id === auth.userId && req.body.status !== 'ACTIVE') {
      sendError(res, 400, 'CANNOT_REVOKE_SELF', 'Users cannot revoke their own membership.', req.requestId);
      return;
    }
    membership.status = req.body.status;
  }
  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `MEM-${membership.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: membership.id,
    event_type: 'MEMBER_UPDATED',
    previous_state: prev,
    resulting_state: `${membership.status}:${membership.role}`,
    outcome: 'SUCCESS',
    failure_reason: null,
  });
  sendSuccess(res, 200, membership, req.requestId);
});

// Sessions & Security Controls (§18.1–§18.2)
operatorRouter.get('/sessions', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const client = getSupabaseAdmin();
  if (client) {
    const {data,error} = await client.from('occ_auth_sessions')
      .select('session_id,user_id,organisation_id,user_agent,created_at,expires_at,revoked_at')
      .eq('user_id',auth.userId).is('revoked_at',null).gt('expires_at',new Date().toISOString())
      .order('created_at',{ascending:false});
    if (error) { sendError(res,503,'SESSION_LIST_UNAVAILABLE','Could not load active sessions.',req.requestId); return; }
    sendSuccess(res,200,{items:(data || []).map((s) => ({
      sid:s.session_id,user_id:s.user_id,organisation_id:s.organisation_id,
      user_agent:s.user_agent || 'OCC Web Client',created_at:s.created_at,
      expires_at:s.expires_at,revoked:false,
    }))},req.requestId);
    return;
  }
  sendSuccess(res,200,{items:store.sessions.filter(s => s.user_id===auth.userId && !s.revoked && new Date(s.expires_at).getTime()>Date.now())},req.requestId);
});

operatorRouter.delete('/sessions/:session_id', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const sessionId = String(req.params.session_id || '');
  const client = getSupabaseAdmin();
  if (client) {
    const {data,error} = await client.from('occ_auth_sessions').select('session_id')
      .eq('session_id',sessionId).eq('user_id',auth.userId).is('revoked_at',null).maybeSingle();
    if (error || !data) { sendError(res,404,'SESSION_NOT_FOUND','Active session not found.',req.requestId); return; }
  } else {
    const session = store.sessions.find(s => s.sid===sessionId && s.user_id===auth.userId && !s.revoked);
    if (!session) { sendError(res,404,'SESSION_NOT_FOUND','Active session not found.',req.requestId); return; }
  }
  await revokeSession(sessionId);
  sendSuccess(res,200,{revoked:true,session_id:sessionId},req.requestId);
});

operatorRouter.get('/security/status', async (req: AuthenticatedRequest, res) => {
  const user = store.users.find((u) => u.id === req.auth!.userId)!;
  try {
    const enabled = await getMfaEnabled(user.id);
    sendSuccess(res, 200, { mfa_enabled: enabled, email_verified: user.email_verified }, req.requestId);
  } catch (err) {
    sendError(res, 503, 'MFA_STATUS_UNAVAILABLE', err instanceof Error ? err.message : 'MFA status unavailable.', req.requestId);
  }
});

operatorRouter.post('/security/enable-mfa', (_req: AuthenticatedRequest, res) => {
  sendError(res, 410, 'MFA_ENROLLMENT_FLOW_REQUIRED', 'Use /auth/mfa/enroll followed by /auth/mfa/confirm. MFA cannot be enabled by toggling a flag.');
});

operatorRouter.post('/security/disable-mfa', async (req: AuthenticatedRequest, res) => {
  try {
    const limit = await enforceAuthRateLimit('mfa_disable',req.auth!.userId,requestIp(req),5,900,900);
    if (!limit.allowed) { sendError(res,429,'AUTH_RATE_LIMITED','Too many MFA disable attempts. Try again later.',req.requestId,{retry_after_seconds:limit.retryAfterSeconds}); return; }
    await disableMfa(req.auth!.userId, String(req.body?.code || ''));
    await revokeAllUserSessions(req.auth!.userId);
    sendSuccess(res, 200, { mfa_enabled: false, reauthentication_required: true }, req.requestId);
  } catch (err) {
    sendError(res, 400, 'MFA_DISABLE_FAILED', err instanceof Error ? err.message : 'MFA disable failed.', req.requestId);
  }
});
// ============================================================================
// 3. ONBOARDING, DOCUMENTS, VERIFICATION, BASES, FLEET, PERSONNEL (§4–§5)
// ============================================================================

const onboardingHandler = (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const summary = computeReadinessAndEligibility(auth.organisationId);
  sendSuccess(res, 200, summary, req.requestId);
};

operatorRouter.get('/onboarding', onboardingHandler);
operatorRouter.get('/onboarding/status', onboardingHandler);

operatorRouter.get('/verification/status', (req: AuthenticatedRequest, res) => {
  const summary = computeReadinessAndEligibility(req.auth!.organisationId);
  sendSuccess(
    res,
    200,
    {
      aviation_compliance_status: summary.aviation_compliance_status,
      sections: summary.sections,
      restrictions: summary.restrictions,
    },
    req.requestId,
  );
});

operatorRouter.post('/verification/resubmit', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `VRF-${auth.organisationId}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: auth.organisationId,
    event_type: 'AVIATION_VERIFICATION_RESUBMITTED',
    previous_state: 'ACTION_REQUIRED',
    resulting_state: 'UNDER_REVIEW',
    outcome: 'SUCCESS',
    failure_reason: null,
  });
  sendSuccess(res, 202, { status: 'UNDER_REVIEW', message: 'Verification dossier queued for ICC review.' }, req.requestId);
});

operatorRouter.get('/documents/requirements', (req: AuthenticatedRequest, res) => {
  const scopeFilter = String(req.query.scope || '').trim().toLowerCase();
  const requirements = store.documentRequirements.filter(
    (r) => r.active && (!scopeFilter || r.scope === scopeFilter),
  );
  sendSuccess(res, 200, { requirements }, req.requestId);
});

operatorRouter.get('/documents/expirations', getDocumentExpirationsHandler);

operatorRouter.get('/documents/file', serveSignedPrivateFileHandler);

operatorRouter.post(
  '/documents/analyze',
  handleRequiredSingleFileUpload,
  analyzeCentralEndpointHandler,
);

operatorRouter.post(
  '/documents/upload',
  handleRequiredSingleFileUpload,
  operatorUploadEndpointHandler,
);

operatorRouter.get('/documents', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  syncDocumentExpirations(auth.organisationId);
  const docs = store.documents
    .filter((d) => d.organisation_id === auth.organisationId)
    .map((d) => envelopeDocument(d, auth));
  sendSuccess(res, 200, docs, req.requestId);
});

operatorRouter.get('/documents/:id/events', getDocumentEventsHandler);

operatorRouter.get('/documents/:id', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const doc = store.documents.find(
    (d) => d.id === req.params.id && d.organisation_id === auth.organisationId,
  );
  if (!doc) {
    sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.', req.requestId);
    return;
  }
  sendSuccess(res, 200, envelopeDocument(doc, auth), req.requestId);
});

operatorRouter.post('/documents', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_DOCUMENTS')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit compliance documents.', req.requestId);
    return;
  }
  const idemp = checkIdempotency(`doc:${auth.organisationId}`, req, res, req.requestId!);
  if (idemp.replayed) return;

  if (req.body?.status && req.body.status !== 'SUBMITTED') {
    sendError(
      res,
      422,
      'STATE_TRANSITION_FORBIDDEN',
      'Operators cannot approve or verify their own documents.',
      req.requestId,
    );
    return;
  }

  const now = new Date().toISOString();
  const id = `doc_${crypto.randomUUID().slice(0, 8)}`;
  const fileName = String(req.body?.file_name || '').trim();
  const documentType = String(req.body?.document_type || '').trim();
  const title = String(req.body?.title || '').trim();
  const issuingAuthority = String(req.body?.issuing_authority || '').trim();
  const issuerCountry = String(req.body?.issuer_country || '').trim().toUpperCase();
  const documentNumber = String(req.body?.document_number || '').trim();
  const issuedAt = String(req.body?.issued_at || '').trim();
  const expiresAt = String(req.body?.expires_at || '').trim();
  if (!fileName || !documentType || !title || !issuingAuthority || !/^[A-Z]{2}$/.test(issuerCountry)
      || !documentNumber || !/^\d{4}-\d{2}-\d{2}$/.test(issuedAt)
      || !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt) || expiresAt < issuedAt) {
    sendError(res, 400, 'INVALID_DOCUMENT_METADATA', 'File name, document type, title, issuing authority, issuer country, document number, issue date and expiry date are required and must be valid.', req.requestId);
    return;
  }
  const aircraftId = req.body?.aircraft_id ? String(req.body.aircraft_id) : null;
  const ac = aircraftId
    ? store.aircraft.find((a) => a.id === aircraftId && a.organisation_id === auth.organisationId)
    : null;
  const isFleet = Boolean(ac);

  const doc: OperatorDocument = {
    id,
    organisation_id: auth.organisationId,
    scope: isFleet ? 'fleet' : 'operator',
    stakeholder_type: isFleet ? 'fleet' : 'operator',
    stakeholder_id: ac?.uuid || auth.organisationId,
    document_type: documentType as OperatorDocument['document_type'],
    title,
    issuing_authority: issuingAuthority,
    issuer_country: issuerCountry,
    document_number: documentNumber,
    issued_at: issuedAt,
    expires_at: expiresAt,
    aircraft_id: ac?.id || null,
    aircraft_uuid: ac?.uuid || null,
    status: 'SUBMITTED',
    authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
    current_version: 1,
    rejection_reason: null,
    latest_event_id: null,
    latest_intelligence: null,
    versions: [
      {
        version: 1,
        file_reference: `${isFleet ? `fleet/${ac?.uuid}` : `operator/${auth.organisationId}`}/${id}_v1-${fileName}`,
        file_name: fileName,
        submitted_at: now,
        submitted_by: auth.userId,
        status: 'SUBMITTED',
        reviewer_decision_reason: null,
        reviewed_at: null,
        authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED',
      },
    ],
    updated_at: now,
  };

  store.documents.unshift(doc);
  syncDocumentExpirations(auth.organisationId);
  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `DOC-${doc.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: doc.id,
    event_type: 'DOCUMENT_SUBMITTED',
    previous_state: 'PENDING',
    resulting_state: 'SUBMITTED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  const body = {
    success: true,
    data: envelopeDocument(doc, auth),
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 201, body);
  res.status(201).json(body);
});

operatorRouter.post(
  '/documents/:id/replace',
  handleOptionalSingleFileUpload,
  replaceDocumentMultipartOrJsonHandler,
);

// Bases
operatorRouter.get('/bases', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const items = store.bases
    .filter((b) => b.organisation_id === auth.organisationId)
    .map((b) => envelopeBase(b, auth));
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/bases', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_BASES')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit bases.', req.requestId);
    return;
  }
  const icao = String(req.body?.airport_icao || '').trim().toUpperCase();
  const baseType = String(req.body?.base_type || '');
  const contact = req.body?.operational_contact || {};
  if (!/^[A-Z]{4}$/.test(icao) || !['PRIMARY', 'SECONDARY', 'TECH_STOP'].includes(baseType)) {
    sendError(res, 400, 'INVALID_BASE_INPUT', 'A valid ICAO code and base type are required.', req.requestId);
    return;
  }

  const matched = await resolveAirportByCode(icao);
  if (!matched || !matched.name || !matched.country) {
    sendError(res, 422, 'AIRPORT_NOT_IN_REFERENCE_DATA', 'Airport name and country could not be verified against the airport directory. No base was created.', req.requestId);
    return;
  }
  const operationalContact = {
    name: String(contact.name || auth.fullName).trim(),
    email: String(contact.email || auth.email).trim().toLowerCase(),
    phone: String(contact.phone || '').trim(),
  };
  if (!operationalContact.name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(operationalContact.email) || !operationalContact.phone) {
    sendError(res, 400, 'INVALID_BASE_CONTACT', 'A valid operational contact name, email and phone number are required.', req.requestId);
    return;
  }

  const now = new Date().toISOString();
  const base = {
    id: `base_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    airport_icao: icao,
    airport_iata: String(matched.iata_code || ''),
    airport_name: String(matched.name),
    country: String(matched.country),
    jurisdiction: String(req.body?.jurisdiction || matched.country),
    base_type: baseType as 'PRIMARY' | 'SECONDARY' | 'TECH_STOP',
    operational_contact: operationalContact,
    effective_from: now.slice(0, 10),
    status: 'SUBMITTED' as const,
    documents: [],
    rejection_reason: null,
    updated_at: now,
  };
  store.bases.push(base);
  sendSuccess(res, 201, envelopeBase(base, auth), req.requestId);
});

// Fleet & Maintenance

operatorRouter.get('/fleet/models', async (req: AuthenticatedRequest, res) => {
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'AIRCRAFT_CATALOGUE_UNAVAILABLE', 'Aircraft model catalogue is unavailable.', req.requestId); return; }
  const { data, error } = await client.from('aircrafts').select('*');
  if (error) { sendError(res, 503, 'AIRCRAFT_CATALOGUE_UNAVAILABLE', 'Aircraft model catalogue could not be loaded safely.', req.requestId); return; }
  const models = (data || []).map((row: Record<string, unknown>) => ({
    manufacturer: String(row.Manufacturer || ''), model: String(row.Model || ''),
    model_type: String(row.Type || ''), category: String(row.Category || ''),
    max_passengers: Number(row.Max_Passengers ?? row.capacity ?? 0),
    range_nm: Number(row.Range_NM ?? row.range_nm ?? 0),
    cruise_speed_ktas: Number(row.Cruise_Speed_KTAS ?? 0),
  })).filter((row) => row.manufacturer && row.model && row.max_passengers > 0)
    .sort((a, b) => a.manufacturer.localeCompare(b.manufacturer) || a.model.localeCompare(b.model));
  sendSuccess(res, 200, models, req.requestId);
});

operatorRouter.get('/fleet', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const client = getSupabaseAdmin();
  if (!client) {
    if (process.env.NODE_ENV === 'production') { sendError(res, 503, 'DURABLE_FLEET_UNAVAILABLE', 'Your aircraft records are temporarily unavailable.', req.requestId); return; }
    sendSuccess(res, 200, store.aircraft.filter((a) => a.organisation_id === auth.organisationId).map((a) => envelopeAircraft(a, auth)), req.requestId);
    return;
  }
  const { data: rows, error } = await client.from('aircraft')
    .select('id,uuid,organisation_id,registration,model,authorisation_status,maintenance_status,payload,updated_at')
    .eq('organisation_id', auth.organisationId).order('updated_at', { ascending: false });
  if (error) { sendError(res, 503, 'DURABLE_FLEET_UNAVAILABLE', 'Your aircraft records could not be loaded.', req.requestId); return; }
  const aircraft = (rows || []).map((row: Record<string, unknown>) => {
    const payload = (row.payload || {}) as Record<string, unknown>;
    const item = { ...payload, id: String(row.id), uuid: String(row.uuid), organisation_id: String(row.organisation_id),
      registration: String(row.registration), model: String(row.model), authorisation_status: String(row.authorisation_status),
      maintenance_status: String(row.maintenance_status), updated_at: String(row.updated_at) } as unknown as (typeof store.aircraft)[number];
    const index = store.aircraft.findIndex((current) => current.id === item.id);
    if (index >= 0) store.aircraft[index] = item; else store.aircraft.push(item);
    return item;
  });
  const ids = aircraft.map((item) => item.id);
  const mediaByAircraft = new Map<string, Array<Record<string, unknown>>>();
  if (ids.length) {
    const { data: mediaRows, error: mediaError } = await client.from('operator_aircraft_media')
      .select('id,aircraft_id,media_type,file_name,mime_type,file_size_bytes,review_status,storage_path,created_at')
      .eq('organisation_id', auth.organisationId).in('aircraft_id', ids)
      .neq('review_status', 'REMOVED').order('created_at', { ascending: false });
    if (mediaError) { sendError(res, 503, 'AIRCRAFT_MEDIA_LOOKUP_FAILED', 'Aircraft media records could not be loaded.', req.requestId); return; }
    for (const media of mediaRows || []) {
      const { data: signed } = await client.storage.from('occ-aircraft-media').createSignedUrl(String(media.storage_path), 3600);
      const key = String(media.aircraft_id);
      mediaByAircraft.set(key, [...(mediaByAircraft.get(key) || []), { ...media, signed_url: signed?.signedUrl || null }]);
    }
  }
  const items = aircraft.map((item) => {
    const envelope = envelopeAircraft(item, auth);
    return { ...envelope, data: { ...envelope.data, media: mediaByAircraft.get(item.id) || [] } };
  });
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/fleet/aircraft', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_FLEET')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot register aircraft.', req.requestId); return; }
  const reg = String(req.body?.registration || '').trim().toUpperCase();
  const manufacturer = String(req.body?.manufacturer || '').trim();
  const model = String(req.body?.model || '').trim();
  const manufacturingYear = Number(req.body?.manufacturing_year);
  const serialNumber = String(req.body?.serial_number || '').trim();
  const passengerCapacity = Number(req.body?.passenger_capacity);
  const ownershipType = String(req.body?.ownership_type || '');
  const homeBaseId = String(req.body?.home_base_id || '').trim();
  if (!reg || !manufacturer || !model || !['OWNED','DRY_LEASE','ACMI_MANAGED'].includes(ownershipType)
      || !Number.isInteger(manufacturingYear) || manufacturingYear < 1900 || manufacturingYear > new Date().getUTCFullYear()
      || !serialNumber || !Number.isInteger(passengerCapacity) || passengerCapacity < 1 || !homeBaseId) {
    sendError(res, 400, 'INVALID_AIRCRAFT_INPUT', 'Registration, catalogue model, manufacturing year, serial number, passenger capacity, ownership type and registered home base are required.', req.requestId); return;
  }
  const homeBase = store.bases.find((base) => base.id === homeBaseId && base.organisation_id === auth.organisationId);
  if (!homeBase) { sendError(res, 422, 'AIRCRAFT_HOME_BASE_INVALID', 'Select an operating base already registered to this organisation.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'DURABLE_FLEET_UNAVAILABLE', 'Aircraft registration requires durable database storage.', req.requestId); return; }
  const { data: masterRows, error: masterError } = await client.from('aircrafts').select('*')
    .eq('Manufacturer', manufacturer).eq('Model', model).limit(1);
  if (masterError || !masterRows?.length) { sendError(res, 422, 'AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE', 'Select a manufacturer and model from the approved aircraft catalogue.', req.requestId); return; }
  const master = masterRows[0] as Record<string, unknown>;
  const maxPassengers = Number(master.Max_Passengers ?? 0);
  if (!Number.isInteger(maxPassengers) || maxPassengers < 1 || passengerCapacity > maxPassengers) {
    sendError(res, 422, 'AIRCRAFT_CAPACITY_EXCEEDS_MODEL', `Passenger capacity must be between 1 and the catalogue maximum of ${maxPassengers}.`, req.requestId); return;
  }
  const operatorLink = await resolveDurableOperatorLink(auth);
  if (!operatorLink) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record. Contact 15D Compliance before registering fleet assets.', req.requestId); return; }
  const now = new Date().toISOString();
  const acId = `ac_${crypto.randomUUID().replace(/-/g,'').slice(0,12)}`;
  const acUuid = crypto.randomUUID();
  const category = mapCatalogueTypeToOccCategory(String(master.Type || ''));
  const ac = {
    id: acId, uuid: acUuid, organisation_id: auth.organisationId, registration: reg, manufacturer, model,
    aircraft_category: category, manufacturing_year: manufacturingYear, serial_number: serialNumber,
    passenger_capacity: passengerCapacity, ownership_type: ownershipType, home_base_id: homeBase.id,
    home_base_icao: homeBase.airport_icao, authorisation_status: 'PENDING' as const,
    authorisation_reason: 'Awaiting independent operator authority and document review.',
    maintenance_status: 'UNKNOWN' as const, maintenance_release_ref: null, next_inspection_due: '',
    reported_defects: null, documents: [], updated_at: now,
  };
  const { data: registrationResult, error: registrationError } = await client.rpc('operator_register_occ_aircraft', {
    p_aircraft_id: acId, p_aircraft_uuid: acUuid, p_organisation_id: auth.organisationId,
    p_operator_id: operatorLink.operator.operator_id, p_registration: reg, p_manufacturer: manufacturer,
    p_model: model, p_aircraft_category: category, p_manufacturing_year: manufacturingYear,
    p_serial_number: serialNumber, p_passenger_capacity: passengerCapacity, p_ownership_type: ownershipType,
    p_home_base_id: homeBase.id, p_home_base_icao: homeBase.airport_icao, p_home_base_name: homeBase.airport_name,
    p_operator_name: operatorLink.operator.company_name, p_aoc_number: operatorLink.organisation.aoc_number || '',
    p_payload: ac,
  });
  if (registrationError) {
    const code = registrationError.message.includes('AIRCRAFT_REGISTRATION_EXISTS') ? 'AIRCRAFT_REGISTRATION_EXISTS'
      : registrationError.message.includes('AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE') ? 'AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE'
      : registrationError.message.includes('AIRCRAFT_PASSENGER_CAPACITY_EXCEEDS_MODEL_LIMIT') ? 'AIRCRAFT_CAPACITY_EXCEEDS_MODEL'
      : 'AIRCRAFT_REGISTRATION_FAILED';
    sendError(res, 422, code, code === 'AIRCRAFT_REGISTRATION_EXISTS' ? 'This aircraft registration is already recorded.'
      : code === 'AIRCRAFT_CAPACITY_EXCEEDS_MODEL' ? 'Passenger capacity exceeds the approved model maximum.'
      : code === 'AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE' ? 'The selected model is no longer present in the approved catalogue.'
      : 'The aircraft could not be registered in the durable OCC and ORM fleet records.', req.requestId);
    return;
  }
  (ac as any).orm_fleet_aircraft_id = registrationResult?.orm_fleet_aircraft_id || null;
  store.aircraft.push(ac as any);
  createAuditEvent({ request_id: req.requestId!, correlation_id: `AC-${acUuid}`, actor_id: auth.userId,
    actor_role: auth.role, organisation_id: auth.organisationId, resource_id: acId,
    event_type: 'OPERATOR_AIRCRAFT_REGISTERED', previous_state: 'NONE', resulting_state: 'PENDING',
    outcome: 'SUCCESS', failure_reason: null });
  sendSuccess(res, 201, envelopeAircraft(ac as any, auth), req.requestId);
});

operatorRouter.post('/fleet/aircraft/:id/media', handleAircraftMediaUpload, async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_FLEET')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot upload aircraft media.', req.requestId); return; }
  const aircraft = store.aircraft.find((item) => item.id === req.params.id && item.organisation_id === auth.organisationId);
  if (!aircraft) { sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft not found in this operator workspace.', req.requestId); return; }
  const file = req.file;
  const mediaType = String(req.body?.media_type || '').toUpperCase();
  const mime = String(file?.mimetype || '').toLowerCase();
  const imageMimes = new Set(['image/jpeg','image/png','image/webp','image/heic','image/heif']);
  const videoMimes = new Set(['video/mp4','video/quicktime','video/webm']);
  if (!file || !file.buffer?.length || !['IMAGE','VIDEO','VIRTUAL_TOUR'].includes(mediaType)
      || (mediaType === 'IMAGE' ? !imageMimes.has(mime) : !videoMimes.has(mime))
      || !mediaMagicMatches(file.buffer, mime)) {
    sendError(res, 400, 'AIRCRAFT_MEDIA_INVALID', 'Upload a valid JPEG, PNG, WEBP, HEIC image or MP4, MOV, WEBM video and select the matching media type.', req.requestId); return;
  }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'AIRCRAFT_MEDIA_STORAGE_UNAVAILABLE', 'Aircraft media storage is unavailable.', req.requestId); return; }
  const bucket = 'occ-aircraft-media';
  const filename = safeMediaFilename(file.originalname || 'aircraft-media');
  const storagePath = `${auth.organisationId}/${aircraft.uuid}/${mediaType.toLowerCase()}/${crypto.randomUUID()}-${filename}`;
  const { error: uploadError } = await client.storage.from(bucket).upload(storagePath, file.buffer, { contentType: mime, upsert: false });
  if (uploadError) { sendError(res, 503, 'AIRCRAFT_MEDIA_STORAGE_FAILED', 'The media file could not be stored securely.', req.requestId); return; }
  const contentHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const { data: media, error: insertError } = await client.from('operator_aircraft_media').insert({
    organisation_id: auth.organisationId, aircraft_id: aircraft.id, aircraft_uuid: aircraft.uuid,
    media_type: mediaType, storage_bucket: bucket, storage_path: storagePath, mime_type: mime,
    file_name: filename, file_size_bytes: file.size, content_sha256: contentHash,
    review_status: 'SUBMITTED', created_by: auth.userId,
  }).select('id,aircraft_id,media_type,file_name,mime_type,file_size_bytes,review_status,storage_path,created_at').single();
  if (insertError || !media) {
    await client.storage.from(bucket).remove([storagePath]);
    sendError(res, 503, 'AIRCRAFT_MEDIA_RECORD_FAILED', 'The media upload could not be attached to the aircraft record.', req.requestId); return;
  }
  const { data: signed } = await client.storage.from(bucket).createSignedUrl(storagePath, 3600);
  createAuditEvent({ request_id: req.requestId!, correlation_id: `AC-MEDIA-${media.id}`, actor_id: auth.userId,
    actor_role: auth.role, organisation_id: auth.organisationId, resource_id: aircraft.id,
    event_type: 'OPERATOR_AIRCRAFT_MEDIA_UPLOADED', previous_state: 'NONE', resulting_state: 'SUBMITTED',
    outcome: 'SUCCESS', failure_reason: null });
  sendSuccess(res, 201, { ...media, signed_url: signed?.signedUrl || null }, req.requestId);
});

operatorRouter.post(
  '/fleet/aircraft/:id/documents/upload',
  handleRequiredSingleFileUpload,
  aircraftDocumentUploadHandler,
);

operatorRouter.post(
  '/fleet/aircraft/:id/maintenance-records',
  handleOptionalSingleFileUpload,
  maintenanceRecordHandler,
);

// Personnel (§5.5)
operatorRouter.get('/personnel', (req: AuthenticatedRequest, res) => {
  const items = store.personnel
    .filter((p) => p.organisation_id === req.auth!.organisationId)
    .map((p) => ({
      ...p,
      ...computeCrewCredentialState(p),
    }));
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.get('/personnel/:id/documents', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const person = store.personnel.find(
    (p) => p.id === req.params.id && p.organisation_id === auth.organisationId,
  );
  if (!person) {
    sendError(res, 404, 'CREW_MEMBER_NOT_FOUND', 'Crew member not found.', req.requestId);
    return;
  }
  const crewState = computeCrewCredentialState(person);
  sendSuccess(res, 200, { personnel: person, ...crewState }, req.requestId);
});

operatorRouter.post(
  '/personnel/:id/documents/upload',
  handleRequiredSingleFileUpload,
  crewDocumentUploadHandler,
);

operatorRouter.post('/personnel', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_PERSONNEL')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot register personnel.', req.requestId);
    return;
  }
  const fullName = String(req.body?.full_name || '').trim();
  const licenceNumber = String(req.body?.licence_number || '').trim();
  const role = String(req.body?.role || '');
  const issuingAuthority = String(req.body?.issuing_authority || '').trim();
  const qualifications = Array.isArray(req.body?.qualifications) ? req.body.qualifications.map((value: unknown) => String(value).trim()).filter(Boolean) : [];
  const medicalValidUntil = String(req.body?.medical_valid_until || '').trim();
  const allowedRoles = ['PIC_CAPTAIN', 'FIRST_OFFICER', 'DISPATCHER', 'CERTIFYING_ENGINEER', 'CABIN_SAFETY'];
  if (!fullName || !licenceNumber || !allowedRoles.includes(role) || !issuingAuthority || qualifications.length === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(medicalValidUntil)) {
    sendError(res, 400, 'INVALID_PERSONNEL_INPUT', 'Full name, licence number, role, issuing authority, qualifications and medical validity date are required.', req.requestId);
    return;
  }
  const person = {
    id: `prs_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    full_name: fullName,
    role: role as 'PIC_CAPTAIN' | 'FIRST_OFFICER' | 'DISPATCHER' | 'CERTIFYING_ENGINEER' | 'CABIN_SAFETY',
    licence_number: licenceNumber,
    issuing_authority: issuingAuthority,
    qualifications,
    medical_valid_until: medicalValidUntil,
    status: 'SUBMITTED' as const,
    documents: [],
    updated_at: new Date().toISOString(),
  };
  store.personnel.push(person);
  sendSuccess(res, 201, { ...person, ...computeCrewCredentialState(person) }, req.requestId);
});

// ============================================================================
// 4. OII & ORM ELIGIBILITY (§6–§7.1)
// ============================================================================

operatorRouter.get('/integrity', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const state = computeReadinessAndEligibility(auth.organisationId);
  const events = store.integrityEvents.filter((e) => e.organisation_id === auth.organisationId);
  const disputes = store.integrityDisputes.filter((d) => d.organisation_id === auth.organisationId);
  sendSuccess(
    res,
    200,
    {
      ...state.oii_operator_summary,
      events,
      disputes,
    },
    req.requestId,
  );
});

operatorRouter.get('/integrity/history', (req: AuthenticatedRequest, res) => {
  const events = store.integrityEvents.filter((e) => e.organisation_id === req.auth!.organisationId);
  sendSuccess(res, 200, events, req.requestId);
});

operatorRouter.post('/integrity/disputes', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'DISPUTE_INTEGRITY')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot file integrity disputes.', req.requestId);
    return;
  }
  const eventId = String(req.body?.integrity_event_id || '');
  const reason = String(req.body?.reason || '').trim();
  const evt = store.integrityEvents.find(
    (e) => e.id === eventId && e.organisation_id === auth.organisationId,
  );
  if (!evt || !reason) {
    sendError(res, 400, 'INVALID_DISPUTE_INPUT', 'Valid integrity event ID and dispute reason are required.', req.requestId);
    return;
  }
  const dispute = {
    id: `disp_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    integrity_event_id: evt.id,
    reason,
    evidence_references: Array.isArray(req.body?.evidence_references)
      ? req.body.evidence_references.map(String)
      : [],
    status: 'UNDER_REVIEW' as const,
    submitted_by: auth.userId,
    submitted_at: new Date().toISOString(),
  };
  // Dispute initiates review — does NOT automatically remove or alter the OII event
  store.integrityDisputes.unshift(dispute);
  sendSuccess(res, 201, dispute, req.requestId);
});

operatorRouter.get('/eligibility', (req: AuthenticatedRequest, res) => {
  const state = computeReadinessAndEligibility(req.auth!.organisationId);
  sendSuccess(
    res,
    200,
    {
      orm_eligible: state.orm_eligible,
      eligibility_status: state.orm_eligibility_status,
      last_evaluated_at: state.oii_operator_summary.last_evaluated_at,
      requirements: state.requirements,
      note: state.orm_eligibility_note,
      restrictions: state.restrictions,
    },
    req.requestId,
  );
});

operatorRouter.get('/restrictions', (req: AuthenticatedRequest, res) => {
  sendSuccess(res, 200, computeRestrictions(req.auth!.organisationId), req.requestId);
});

// ============================================================================
// 5. ORM OFFERS, ENGAGEMENTS, ASSURANCE, HEARTBEAT, EXECUTION & PIVOT (§7–§10)
// ============================================================================

operatorRouter.get('/missions/offers', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  let list = store.missions.filter(
    (m) => m.organisation_id === auth.organisationId && ['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(m.status),
  );
  if (req.query.aircraft_category) {
    list = list.filter((m) => m.aircraft_category === String(req.query.aircraft_category));
  }
  if (req.query.departure_airport) {
    list = list.filter((m) => m.departure_airport === String(req.query.departure_airport).toUpperCase());
  }
  sendSuccess(res, 200, list.map((m) => envelopeMission(m, auth)), req.requestId);
});

operatorRouter.get('/missions/engagements', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const items = store.missions
    .filter((m) => m.organisation_id === auth.organisationId)
    .map((m) => envelopeMission(m, auth));
  sendSuccess(res, 200, items, req.requestId);
});


operatorRouter.post('/missions/offers/:offer_id/quote', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_QUOTE')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit mission quotes.', req.requestId);
    return;
  }
  const idemp = checkIdempotency(`quote:${auth.organisationId}:${req.params.offer_id}`, req, res, req.requestId!);
  if (idemp.replayed) return;
  const msn = store.missions.find((m) => m.id === req.params.offer_id && m.organisation_id === auth.organisationId);
  if (!msn) { sendError(res, 404, 'OFFER_NOT_FOUND', 'Mission offer not found.', req.requestId); return; }
  if (new Date(msn.response_deadline).getTime() < Date.now()) {
    sendError(res, 422, 'RESPONSE_WINDOW_CLOSED', 'Offer deadline has passed.', req.requestId); return;
  }
  const aircraftId = String(req.body?.aircraft_id || '');
  const ac = store.aircraft.find((a) => a.id === aircraftId && a.organisation_id === auth.organisationId);
  if (!ac || ac.authorisation_status !== 'VERIFIED' || ac.maintenance_status !== 'MAINTENANCE_READY') {
    sendError(res, 422, 'AIRCRAFT_NOT_ELIGIBLE', 'Selected aircraft must be independently VERIFIED and maintenance-ready.', req.requestId); return;
  }
  const quoteValue = Number(req.body?.quoted_amount || 0);
  const currency = String(req.body?.currency || msn.currency || 'USD').toUpperCase();
  const missionCurrency = String(msn.currency || 'USD').toUpperCase();
  if (!Number.isFinite(quoteValue) || quoteValue <= 0 || !/^[A-Z]{3}$/.test(currency) || currency !== missionCurrency) {
    sendError(res, 400, 'INVALID_QUOTE_AMOUNT', 'Enter a positive quote amount in the mission currency. Quote currency conversion is not enabled for this workflow.', req.requestId); return;
  }
  const quotedAmount = quoteValue.toFixed(2);
  const now = new Date().toISOString();
  const validUntil = String(req.body?.valid_until || msn.response_deadline);
  const validUntilTime = new Date(validUntil).getTime();
  if (!Number.isFinite(validUntilTime) || validUntilTime <= Date.now()) {
    sendError(res, 422, 'QUOTE_EXPIRY_INVALID', 'The quote validity deadline must be in the future.', req.requestId); return;
  }
  const client = getSupabaseAdmin();
  let primarySelection: Record<string, unknown> | null = null;
  if (client) {
    const link = await resolveDurableOperatorLink(auth);
    if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
    const [{ data: asset }, { data: candidates, error: ormError }] = await Promise.all([
      client.from('financial_assets').select('asset_code').eq('asset_code', currency).eq('asset_status', 'ACTIVE').maybeSingle(),
      client.rpc('get_orm_candidates', { p_mission_id: msn.id }),
    ]);
    if (ormError) { sendError(res, 503, 'ORM_READINESS_UNAVAILABLE', 'Mission readiness and ORM selection could not be evaluated.', req.requestId); return; }
    if (!asset) { sendError(res, 422, 'QUOTE_CURRENCY_NOT_CONFIGURED', 'The quote currency is not enabled in the financial engine.', req.requestId); return; }
    const candidate = (candidates || []).find((item: Record<string, unknown>) => String(item.operator_uuid) === link.operator.id);
    if (!candidate) {
      sendError(res, 422, 'OPERATOR_NOT_ORM_ELIGIBLE', 'This operator is not currently eligible in ORM for this mission. Check aircraft authorisation, maintenance evidence, operator compliance and mission readiness.', req.requestId);
      return;
    }
    const { data: savedQuote, error: quoteError } = await client.from('operator_quotes').insert({
      mission_id: msn.id,
      operator_id: link.operator.operator_id,
      operator_name: link.operator.company_name,
      aircraft_tail_number: ac.registration,
      aircraft_type: ac.model,
      quote_amount: quotedAmount,
      quote_currency_code: currency,
      platform_markup_rate: 0.05,
      gross_quote_amount: null,
      suitability_score: 0,
      fleet_tier_match: true,
      reputation_rating: Number(candidate.reputation_rating || link.operator.reputation_rating || 0),
      dispatch_reliability_score: Number(candidate.dispatch_reliability_score || link.operator.dispatch_reliability_score || 0),
      lead_time_hours: Number.isFinite(new Date(msn.operating_window_start).getTime()) ? Math.max(0, Math.floor((new Date(msn.operating_window_start).getTime() - Date.now()) / 3600000)) : 24,
      is_selected: false,
      selection_rank: Number(candidate.priority_rank || 0),
      status: 'SUBMITTED',
      notes: String(req.body?.notes || '').slice(0, 2000),
      valid_until: validUntil,
      tta_expires_at: validUntil,
      dispatch_status: 'PENDING_ACK',
    }).select('*').single();
    if (quoteError || !savedQuote) {
      sendError(res, 503, 'QUOTE_PERSISTENCE_FAILED', 'The quote could not be recorded in the mission database.', req.requestId); return;
    }
    const { data: selection, error: selectionError } = await client.rpc('refresh_mission_primary_operator_quote', { p_mission_id: msn.id });
    if (selectionError) {
      sendError(res, 503, 'ORM_QUOTE_SELECTION_FAILED', 'The quote was recorded but the ORM primary-operator selection did not complete. Contact 15D Operations; do not submit a duplicate quote.', req.requestId); return;
    }
    primarySelection = selection as Record<string, unknown>;
    if (primarySelection?.selected !== true) {
      sendError(res, 409, 'QUOTE_NOT_SELECTED_BY_ORM', 'Your quote is recorded, but ORM has not selected it as the primary operator quote. No mission award or financial activation has occurred.', req.requestId); return;
    }
  } else if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'QUOTE_DATABASE_UNAVAILABLE', 'Mission quotes require the durable ORM and financial database.', req.requestId); return;
  }

  const prev = msn.status;
  msn.quotes.push({
    version: msn.quotes.length + 1,
    currency,
    quoted_amount: quotedAmount,
    aircraft_id: ac.id,
    estimated_availability_at: String(req.body?.estimated_availability_at || msn.operating_window_start),
    valid_until: validUntil,
    notes: String(req.body?.notes || ''),
    submitted_by: auth.userId,
    submitted_at: now,
  });
  msn.status = 'QUOTED';
  msn.assigned_aircraft_id = ac.id;
  // The client-disclosed amount is not overwritten by an operator quote.
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Quote v${msn.quotes.length} (${quotedAmount} ${currency}) submitted for ${ac.registration}; ORM selected the primary operator quote.`,
    actor: auth.fullName,
  });
  createAuditEvent({
    request_id: req.requestId!, correlation_id: `MSN-${msn.id}`, actor_id: auth.userId,
    actor_role: auth.role, organisation_id: auth.organisationId, resource_id: msn.id,
    event_type: 'MISSION_QUOTE_SUBMITTED_AND_ORM_SELECTED', previous_state: prev,
    resulting_state: 'QUOTED', outcome: 'SUCCESS', failure_reason: null,
  });
  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    title: `Primary Mission Quote Recorded: ${msn.mission_reference}`,
    subject: `15D Wings™ OCC — ORM Quote Recorded (${msn.mission_reference})`,
    summaryLines: [`Your quote for mission ${msn.mission_reference} was stored in Supabase and selected by ORM as the current primary operator quote. Final mission acceptance remains a separate step.`],
    details: [
      { label: 'Mission Reference', value: msn.mission_reference },
      { label: 'Aircraft', value: ac.registration },
      { label: 'Quote', value: `${quotedAmount} ${currency}` },
      { label: 'ORM Rank', value: String(primarySelection?.selection_rank ?? '—') },
      { label: 'Dispatch Acknowledgement', value: 'Pending — not yet accepted' },
    ],
    ctaLabel: 'Open Missions Desk', ctaPath: '/', template: 'MISSION_QUOTE_SUBMITTED',
    metadata: { mission_id: msn.id, mission_reference: msn.mission_reference, orm_selection: primarySelection },
  });
  const body = { success: true, data: envelopeMission(msn, auth), meta: { request_id: req.requestId!, timestamp: now } };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 200, body);
  res.status(200).json(body);
});

operatorRouter.post('/missions/offers/:offer_id/availability', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) => m.id === req.params.offer_id && m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'OFFER_NOT_FOUND', 'Mission offer not found.', req.requestId);
    return;
  }
  msn.availability_confirmed = true;
  msn.updated_at = new Date().toISOString();
  sendSuccess(res, 200, envelopeMission(msn, auth), req.requestId);
});

operatorRouter.post('/missions/engagements/:engagement_id/acknowledge', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'ACKNOWLEDGE_MISSION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot acknowledge engagements.', req.requestId);
    return;
  }
  const idemp = checkIdempotency(`ack:${auth.organisationId}:${req.params.engagement_id}`, req, res, req.requestId!);
  if (idemp.replayed) return;

  const msn = store.missions.find(
    (m) => m.id === req.params.engagement_id && m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'ENGAGEMENT_NOT_FOUND', 'Mission engagement not found.', req.requestId);
    return;
  }
  if (new Date(msn.response_deadline).getTime() < Date.now()) {
    sendError(res, 422, 'RESPONSE_WINDOW_CLOSED', 'Response deadline has passed.', req.requestId);
    return;
  }
  if (!['OPEN', 'QUOTED', 'AWAITING_OPERATOR_RESPONSE'].includes(msn.status)) {
    sendError(res, 409, 'INVALID_STATE_TRANSITION', `Cannot acknowledge mission in ${msn.status} state.`, req.requestId);
    return;
  }

  const aircraftId = String(req.body?.aircraft_id || msn.assigned_aircraft_id || '');
  const ac = store.aircraft.find(
    (a) => a.id === aircraftId && a.organisation_id === auth.organisationId,
  );
  if (!ac || ac.authorisation_status !== 'VERIFIED' || ac.maintenance_status !== 'MAINTENANCE_READY') {
    sendError(res, 422, 'AIRCRAFT_NOT_ELIGIBLE', 'Verified and maintenance-ready aircraft required.', req.requestId);
    return;
  }

  const now = new Date().toISOString();
  const prev = msn.status;
  msn.assigned_aircraft_id = ac.id;
  msn.status = 'ACCEPTED';
  msn.acknowledgement_decision = 'ACCEPT';
  msn.acknowledgement_at = now;
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Engagement acknowledged (ACCEPT) with ${ac.registration}.`,
    actor: auth.fullName,
  });

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `MSN-${msn.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: msn.id,
    event_type: 'MISSION_ENGAGEMENT_ACCEPTED',
    previous_state: prev,
    resulting_state: 'ACCEPTED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    title: `Mission Accepted: ${msn.mission_reference}`,
    subject: `15D Wings™ OCC — Mission ${msn.mission_reference} Accepted (${ac.registration})`,
    summaryLines: [
      `Engagement for mission ${msn.mission_reference} (${msn.departure_airport} → ${msn.arrival_airport}) has been acknowledged and accepted with ${ac.registration}.`,
    ],
    details: [
      { label: 'Mission Reference', value: msn.mission_reference },
      { label: 'Route', value: `${msn.departure_airport} → ${msn.arrival_airport}` },
      { label: 'Assigned Aircraft', value: ac.registration },
      { label: 'Commercial Rate', value: `${msn.disclosed_commercial_amount} ${msn.currency}` },
      { label: 'Confirmed By', value: auth.fullName },
    ],
    ctaLabel: 'Open Active Mission',
    ctaPath: '/',
    template: 'MISSION_ACCEPTED',
    metadata: { mission_id: msn.id, mission_reference: msn.mission_reference },
  });

  const body = {
    success: true,
    data: envelopeMission(msn, auth),
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 200, body);
  res.status(200).json(body);
});

operatorRouter.post('/missions/engagements/:engagement_id/decline', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'ACKNOWLEDGE_MISSION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot decline engagements.', req.requestId);
    return;
  }
  const idemp = checkIdempotency(`dec:${auth.organisationId}:${req.params.engagement_id}`, req, res, req.requestId!);
  if (idemp.replayed) return;

  const msn = store.missions.find(
    (m) => m.id === req.params.engagement_id && m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'ENGAGEMENT_NOT_FOUND', 'Mission engagement not found.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  const prev = msn.status;
  msn.status = 'DECLINED';
  msn.acknowledgement_decision = 'DECLINE';
  msn.decline_reason_code = String(req.body?.reason_code || 'OPERATOR_DECLINED');
  msn.acknowledgement_at = now;
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Offer declined (${msn.decline_reason_code}); passed to ORM internal rotation.`,
    actor: auth.fullName,
  });

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `MSN-${msn.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: msn.id,
    event_type: 'MISSION_ENGAGEMENT_DECLINED',
    previous_state: prev,
    resulting_state: 'DECLINED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    title: `Mission Offer Declined: ${msn.mission_reference}`,
    subject: `15D Wings™ OCC — Mission ${msn.mission_reference} Declined`,
    summaryLines: [
      `Mission offer ${msn.mission_reference} (${msn.departure_airport} → ${msn.arrival_airport}) was declined and released back to 15D dispatch rotation.`,
    ],
    details: [
      { label: 'Mission Reference', value: msn.mission_reference },
      { label: 'Route', value: `${msn.departure_airport} → ${msn.arrival_airport}` },
      { label: 'Reason Code', value: msn.decline_reason_code },
      { label: 'Declined By', value: auth.fullName },
    ],
    ctaLabel: 'Open Missions Desk',
    ctaPath: '/',
    template: 'MISSION_DECLINED',
    metadata: { mission_id: msn.id, mission_reference: msn.mission_reference },
  });

  const body = {
    success: true,
    data: envelopeMission(msn, auth),
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 200, body);
  res.status(200).json(body);
});

operatorRouter.post('/missions/engagements/:engagement_id/commitment', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) => m.id === req.params.engagement_id && m.organisation_id === auth.organisationId,
  );
  if (!msn || msn.status !== 'ACCEPTED') {
    sendError(res, 409, 'ENGAGEMENT_NOT_ACCEPTED', 'Commitment requires an accepted engagement.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  msn.commitment_confirmed = true;
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: 'Operational commitment confirmed within TTA window.',
    actor: auth.fullName,
  });
  sendSuccess(res, 200, envelopeMission(msn, auth), req.requestId);
});

operatorRouter.get('/missions/:mission_reference/compliance', getMissionComplianceHandler);

operatorRouter.post(
  '/missions/:mission_reference/assurance/evidence',
  handleOptionalSingleFileUpload,
  missionEvidenceHandler,
);

operatorRouter.post('/missions/:mission_reference/heartbeat', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) =>
      (m.mission_reference === req.params.mission_reference || m.id === req.params.mission_reference) &&
      m.organisation_id === auth.organisationId,
  );
  if (!msn || msn.status !== 'ACCEPTED') {
    sendError(res, 409, 'ENGAGEMENT_NOT_ACTIVE', 'Active engagement required.', req.requestId);
    return;
  }
  const allowed: HeartbeatStatus[] = ['NOT_READY', 'PREPARING', 'HOT_READY', 'DELAYED', 'UNAVAILABLE', 'COMPLETED'];
  const status = String(req.body?.operational_status || 'PREPARING') as HeartbeatStatus;
  if (!allowed.includes(status)) {
    sendError(res, 400, 'INVALID_HEARTBEAT_STATUS', 'Heartbeat status must match permitted state model.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  msn.latest_heartbeat = {
    operational_status: status,
    location_reference: String(req.body?.location_reference || msn.departure_airport).toUpperCase(),
    reported_at: now,
  };
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Operational heartbeat: ${status} @ ${msn.latest_heartbeat.location_reference} (PIC retains dispatch authority).`,
    actor: auth.fullName,
  });
  sendSuccess(res, 200, envelopeMission(msn, auth), req.requestId);
});

operatorRouter.post('/missions/:mission_reference/execution-events', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) =>
      (m.mission_reference === req.params.mission_reference || m.id === req.params.mission_reference) &&
      m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  const evt = {
    id: `ex_${crypto.randomUUID().slice(0, 6)}`,
    event_type: String(req.body?.event_type || 'AIRCRAFT_POSITIONED'),
    location_reference: String(req.body?.location_reference || msn.departure_airport).toUpperCase(),
    occurred_at: now,
    notes: String(req.body?.notes || 'Execution update reported.'),
  };
  msn.execution_events.unshift(evt);
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Execution event ${evt.event_type} @ ${evt.location_reference}.`,
    actor: auth.fullName,
  });
  sendSuccess(res, 201, envelopeMission(msn, auth), req.requestId);
});

operatorRouter.post('/missions/:mission_reference/incidents', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) =>
      (m.mission_reference === req.params.mission_reference || m.id === req.params.mission_reference) &&
      m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  const inc = {
    id: `inc_${crypto.randomUUID().slice(0, 6)}`,
    incident_type: String(req.body?.incident_type || 'AIRCRAFT_UNAVAILABLE'),
    severity: String(req.body?.severity || 'HIGH'),
    reason: String(req.body?.reason || 'Technical operational issue reported.'),
    occurred_at: now,
  };
  msn.incidents.unshift(inc);
  msn.pivot_recovery_state = 'UNDER_REVIEW';
  msn.pivot_operator_notice = 'Incident transmitted to Pivot continuity engine. Recovery assessment in progress.';
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Incident reported (${inc.incident_type}); Pivot continuity state moved to UNDER_REVIEW.`,
    actor: auth.fullName,
  });
  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    title: `Mission Incident Alert: ${msn.mission_reference}`,
    subject: `15D Wings™ OCC — Mission Incident Reported (${msn.mission_reference})`,
    summaryLines: [
      `An operational incident (${inc.incident_type}, severity ${inc.severity}) has been reported on mission ${msn.mission_reference}. Pivot continuity recovery assessment is underway.`,
    ],
    details: [
      { label: 'Mission Reference', value: msn.mission_reference },
      { label: 'Incident Type', value: inc.incident_type },
      { label: 'Severity', value: inc.severity },
      { label: 'Reason', value: inc.reason },
      { label: 'Reported By', value: auth.fullName },
    ],
    ctaLabel: 'Open Pivot Recovery Console',
    ctaPath: '/',
    template: 'MISSION_INCIDENT_REPORTED',
    metadata: { mission_id: msn.id, incident_id: inc.id },
  });
  sendSuccess(res, 201, envelopeMission(msn, auth), req.requestId);
});

operatorRouter.post('/missions/:mission_reference/recovery-responses', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const msn = store.missions.find(
    (m) =>
      (m.mission_reference === req.params.mission_reference || m.id === req.params.mission_reference) &&
      m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
    return;
  }
  const reqId = String(req.body?.recovery_request_id || '');
  const rr = msn.recovery_requests.find((r) => r.recovery_request_id === reqId);
  if (!rr) {
    sendError(res, 404, 'RECOVERY_REQUEST_NOT_FOUND', 'Recovery request not found.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  rr.response = String(req.body?.response || 'UNABLE_TO_RECOVER');
  rr.reason = String(req.body?.reason || '');
  rr.responded_at = now;
  msn.pivot_recovery_state = rr.response === 'RECOVERED' ? 'HOLD_AND_VERIFY' : 'REPLACEMENT_IN_PROGRESS';
  msn.pivot_operator_notice =
    rr.response === 'RECOVERED'
      ? 'HOLD_AND_VERIFY: Recovery response recorded pending internal Pivot verification.'
      : 'Pivot & ORM coordinating replacement sourcing internally.';
  msn.updated_at = now;
  sendSuccess(res, 200, envelopeMission(msn, auth), req.requestId);
});

// ============================================================================
// 6. OFIC KYC, COMPLIANCE MAINTENANCE, PRODUCTS, DVA & DESTINATIONS (§11–§12, §15)
// ============================================================================

function buildDefaultNotStartedKyc(organisationId: string): KycApplication {
  const org = store.organisations.find((o) => o.id === organisationId);
  const countryCode =
    org?.incorporation_country && org.incorporation_country !== 'PENDING'
      ? org.incorporation_country
      : 'NG';
  return {
    id: `kyc_draft_${organisationId}`,
    organisation_id: organisationId,
    provider_code: 'OFIC_KYB',
    provider_name: '15D Financial Compliance (OFIC)',
    provider_reference: null,
    status: 'NOT_STARTED',
    legal_entity_name: org?.legal_name || 'Pending legal entity details',
    registration_number: org?.registration_number || 'PENDING',
    application_purpose: 'Charter operator financial onboarding & payout settlement',
    source_of_funds: '',
    jurisdiction_code: countryCode,
    parties: [],
    evidence_refs: [],
    submitted_at: null,
    decided_at: null,
    expires_at: null,
    rejection_reason: null,
    additional_info_request: null,
    updated_at: org?.updated_at || new Date().toISOString(),
  };
}

function getOrCreateDraftKyc(organisationId: string, requestedId?: string): KycApplication | undefined {
  const existing = requestedId
    ? store.kycApplications.find(
        (k) => k.id === requestedId && k.organisation_id === organisationId,
      )
    : store.kycApplications.find((k) => k.organisation_id === organisationId);
  if (existing) return existing;

  const orgKyc = store.kycApplications.find((k) => k.organisation_id === organisationId);
  if (orgKyc) {
    return requestedId && orgKyc.id !== requestedId ? undefined : orgKyc;
  }

  if (requestedId && requestedId !== `kyc_draft_${organisationId}`) {
    return undefined;
  }

  const created = buildDefaultNotStartedKyc(organisationId);
  store.kycApplications.push(created);
  return created;
}


async function loadOperatorKycEnvelope(auth: AuthenticatedRequest['auth']): Promise<any> {
  if (!auth) return null;
  const client = getSupabaseAdmin();
  const link = await resolveDurableOperatorLink(auth);
  if (!client || !link) return envelopeKyc(
    store.kycApplications.find((item) => item.organisation_id === auth.organisationId) || buildDefaultNotStartedKyc(auth.organisationId),
    auth,
  );
  const { data: apps, error } = await client.from('operator_kyc_applications').select('*')
    .eq('operator_id', link.operator.id).order('created_at', { ascending: false }).limit(1);
  if (error) throw new Error('OPERATOR_KYC_LOOKUP_FAILED');
  let app = apps?.[0];
  if (!app) {
    const { data: manualProvider } = await client.from('operator_kyc_providers').select('id')
      .eq('provider_code', '15D_MANUAL_REVIEW').eq('provider_status', 'ACTIVE').maybeSingle();
    if (!manualProvider) return envelopeKyc(buildDefaultNotStartedKyc(auth.organisationId), auth);
    const { data: createdDraft, error: draftError } = await client.from('operator_kyc_applications').insert({
      operator_id: link.operator.id, kyc_provider_id: manualProvider.id,
      jurisdiction_code: normaliseCountryCode(link.organisation.incorporation_country),
      legal_entity_name: link.organisation.legal_name || link.operator.company_name,
      registration_number: '', application_purpose: 'OPERATOR_DVA',
      status: 'DRAFT', risk_level: 'UNASSESSED',
      provider_result: { execution_mode: 'MANUAL', review_owner: '15D_COMPLIANCE' }, version: 1,
    }).select('*').single();
    if (draftError || !createdDraft) return envelopeKyc(buildDefaultNotStartedKyc(auth.organisationId), auth);
    app = createdDraft;
  }
  const [{ data: provider }, { data: parties }, { data: evidence }] = await Promise.all([
    client.from('operator_kyc_providers').select('provider_code,display_name').eq('id', app.kyc_provider_id).maybeSingle(),
    client.from('operator_kyc_parties').select('*').eq('kyc_application_id', app.id).order('created_at'),
    client.from('operator_kyc_evidence').select('*').eq('kyc_application_id', app.id).order('created_at'),
  ]);
  const providerResult = (app.provider_result || {}) as Record<string, unknown>;
  const mapped: KycApplication = {
    id: String(app.id),
    organisation_id: auth.organisationId,
    provider_code: String(provider?.provider_code || '15D_MANUAL_REVIEW'),
    provider_name: String(provider?.display_name || '15D Manual Compliance Desk'),
    status: String(app.status),
    jurisdiction_code: String(app.jurisdiction_code),
    legal_entity_name: String(app.legal_entity_name),
    registration_number: String(app.registration_number || ''),
    application_purpose: String(app.application_purpose || 'OPERATOR_DVA'),
    parties: (parties || []).map((party: Record<string, unknown>) => ({
      id: String(party.id),
      party_type: String(party.party_type) === 'ACCOUNT_SIGNATORY' ? 'SIGNATORY' : String(party.party_type),
      full_name: String(party.full_name),
      date_of_birth: String(party.date_of_birth || ''),
      nationality_code: String(party.nationality_code || ''),
      residence_country_code: String(party.residence_country_code || ''),
      ownership_percentage: Number(party.ownership_percentage || 0),
      control_basis: String(party.control_basis || ''),
    })),
    source_of_funds: String(providerResult.source_of_funds || ''),
    evidence_refs: (evidence || []).map((item: Record<string, unknown>) => String(((item.provider_result || {}) as Record<string, unknown>).file_name || item.evidence_type || 'Evidence document')).filter(Boolean),
    provider_reference: app.provider_application_reference ? String(app.provider_application_reference) : null,
    additional_info_request: app.provider_decision_summary ? String(app.provider_decision_summary) : null,
    rejection_reason: app.provider_decision_code === 'REJECTED' ? String(app.provider_decision_summary || 'Application rejected') : null,
    submitted_at: app.submitted_at ? String(app.submitted_at) : null,
    decided_at: app.verified_at ? String(app.verified_at) : null,
    expires_at: app.expires_at ? String(app.expires_at) : null,
    updated_at: String(app.updated_at),
  };
  return envelopeKyc(mapped, auth);
}

function normaliseCountryCode(value: unknown): string {
  const raw = String(value || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(raw)) return raw;
  if (raw.includes('NIGERIA')) return 'NG';
  if (raw.includes('UNITED STATES') || raw === 'USA') return 'US';
  if (raw.includes('UNITED KINGDOM') || raw === 'UK') return 'GB';
  return 'NG';
}

operatorRouter.get('/financial/kyc/status', async (req: AuthenticatedRequest, res) => {
  try {
    const kyc = await loadOperatorKycEnvelope(req.auth);
    sendSuccess(res, 200, kyc, req.requestId);
  } catch {
    sendError(res, 503, 'OPERATOR_KYC_LOOKUP_FAILED', 'Your compliance application could not be loaded from the secure finance database.', req.requestId);
  }
});

operatorRouter.get('/financial/kyc/requirements', (req: AuthenticatedRequest, res) => {
  sendSuccess(res, 200, {
    requirements: [
      'CAC / Corporate Registration Extract',
      'Registered Business Address Proof',
      'Directors & Identity Verification',
      'Beneficial Ownership (>=25%) & Control Structure',
      'Authorised Signatories & Board Resolution',
      'Source of Funds & Charter Revenue Profile',
    ],
    review_mode: 'MANUAL_15D_COMPLIANCE_REVIEW',
    note: 'Submitting an application places it in the 15D Compliance review queue. Submission is not verification.',
  }, req.requestId);
});

operatorRouter.post('/financial/kyc/applications', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot create KYC applications.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'Secure compliance storage is unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const { data: provider, error: providerError } = await client.from('operator_kyc_providers')
    .select('id').eq('provider_code', '15D_MANUAL_REVIEW').eq('provider_status', 'ACTIVE').maybeSingle();
  if (providerError || !provider) { sendError(res, 503, 'MANUAL_KYC_REVIEW_NOT_CONFIGURED', 'The 15D manual compliance review desk is not configured.', req.requestId); return; }
  const jurisdiction = normaliseCountryCode(req.body?.jurisdiction_code || link.organisation.incorporation_country);
  const { data: existingRows, error: existingError } = await client.from('operator_kyc_applications').select('*')
    .eq('operator_id', link.operator.id).in('status', ['DRAFT','ADDITIONAL_INFORMATION_REQUIRED','RESUBMITTED'])
    .order('created_at', { ascending: false }).limit(1);
  if (existingError) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'The compliance application could not be checked.', req.requestId); return; }
  const sourceOfFunds = String(req.body?.source_of_funds || '').trim();
  let application = existingRows?.[0];
  if (application) {
    const providerResult = { ...(application.provider_result || {}), source_of_funds: sourceOfFunds, execution_mode: 'MANUAL' };
    const { data, error } = await client.from('operator_kyc_applications').update({
      jurisdiction_code: jurisdiction,
      provider_result: providerResult,
      updated_at: new Date().toISOString(),
    }).eq('id', application.id).select('*').single();
    if (error) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'The compliance application could not be updated.', req.requestId); return; }
    application = data;
  } else {
    const { data, error } = await client.from('operator_kyc_applications').insert({
      operator_id: link.operator.id,
      kyc_provider_id: provider.id,
      jurisdiction_code: jurisdiction,
      legal_entity_name: link.organisation.legal_name || link.operator.company_name,
      registration_number: String(req.body?.registration_number || ''),
      application_purpose: 'OPERATOR_DVA',
      status: 'DRAFT',
      risk_level: 'UNASSESSED',
      provider_result: { source_of_funds: sourceOfFunds, execution_mode: 'MANUAL', review_owner: '15D_COMPLIANCE' },
      version: 1,
    }).select('*').single();
    if (error || !data) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'The compliance application could not be created.', req.requestId); return; }
    application = data;
  }
  const response = await loadOperatorKycEnvelope(auth);
  sendSuccess(res, 200, response, req.requestId);
});

operatorRouter.post('/financial/kyc/applications/:id/parties', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot modify KYC parties.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'Secure compliance storage is unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const { data: app } = await client.from('operator_kyc_applications').select('id,status')
    .eq('id', req.params.id).eq('operator_id', link.operator.id).maybeSingle();
  if (!app || !['DRAFT','ADDITIONAL_INFORMATION_REQUIRED','RESUBMITTED'].includes(String(app.status))) {
    sendError(res, 404, 'KYC_NOT_EDITABLE', 'This compliance application is unavailable or no longer editable.', req.requestId); return;
  }
  const partyTypeRaw = String(req.body?.party_type || '');
  const partyType = ['SIGNATORY','AUTHORIZED_SIGNATORY'].includes(partyTypeRaw) ? 'ACCOUNT_SIGNATORY' : partyTypeRaw;
  const fullName = String(req.body?.full_name || '').trim();
  const dateOfBirth = String(req.body?.date_of_birth || '');
  const nationalityCode = String(req.body?.nationality_code || '').toUpperCase();
  const residenceCountryCode = String(req.body?.residence_country_code || '').toUpperCase();
  const ownership = Number(req.body?.ownership_percentage);
  const controlBasis = String(req.body?.control_basis || '').trim();
  if (!['DIRECTOR','BENEFICIAL_OWNER','AUTHORISED_REPRESENTATIVE','ACCOUNT_SIGNATORY','CONTROL_PERSON'].includes(partyType)
      || !fullName || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)
      || !/^[A-Z]{2}$/.test(nationalityCode) || !/^[A-Z]{2}$/.test(residenceCountryCode)
      || !Number.isFinite(ownership) || ownership < 0 || ownership > 100 || !controlBasis) {
    sendError(res, 400, 'INVALID_KYC_PARTY', 'Party details are incomplete or invalid.', req.requestId); return;
  }
  const { error } = await client.from('operator_kyc_parties').insert({
    kyc_application_id: app.id, party_type: partyType, full_name: fullName,
    date_of_birth: dateOfBirth, nationality_code: nationalityCode,
    residence_country_code: residenceCountryCode, ownership_percentage: ownership,
    control_basis: controlBasis, verification_status: 'PENDING', screening_status: 'PENDING',
    provider_result: { execution_mode: 'MANUAL' },
  });
  if (error) { sendError(res, 503, 'KYC_PARTY_SAVE_FAILED', 'The authorised person could not be added to the compliance application.', req.requestId); return; }
  sendSuccess(res, 201, await loadOperatorKycEnvelope(auth), req.requestId);
});


operatorRouter.post('/financial/kyc/applications/:id/evidence', handleKycEvidenceUpload, async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit KYC evidence.', req.requestId); return; }
  const file = req.file;
  const mime = String(file?.mimetype || '').toLowerCase();
  const allowed = new Set(['application/pdf','image/jpeg','image/png','image/webp','image/heic','image/heif']);
  if (!file || !file.buffer?.length || !allowed.has(mime) || !kycEvidenceMagicMatches(file.buffer, mime)) {
    sendError(res, 400, 'KYC_EVIDENCE_FILE_INVALID', 'Upload a valid PDF or supported image file.', req.requestId); return;
  }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'Secure compliance storage is unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const { data: app } = await client.from('operator_kyc_applications').select('id,status')
    .eq('id', req.params.id).eq('operator_id', link.operator.id).maybeSingle();
  if (!app || !['DRAFT','ADDITIONAL_INFORMATION_REQUIRED','RESUBMITTED'].includes(String(app.status))) {
    sendError(res, 404, 'KYC_NOT_EDITABLE', 'This compliance application is unavailable or no longer editable.', req.requestId); return;
  }
  const evidenceType = String(req.body?.evidence_type || 'CORPORATE_REGISTRATION').trim().toUpperCase();
  if (!/^[A-Z0-9_]{3,64}$/.test(evidenceType)) { sendError(res, 400, 'KYC_EVIDENCE_TYPE_INVALID', 'Choose a valid evidence category.', req.requestId); return; }
  const bucket = 'occ-kyc-evidence';
  const filename = safeMediaFilename(file.originalname || 'compliance-evidence');
  const storagePath = `${auth.organisationId}/${app.id}/${crypto.randomUUID()}-${filename}`;
  const { error: uploadError } = await client.storage.from(bucket).upload(storagePath, file.buffer, { contentType: mime, upsert: false });
  if (uploadError) { sendError(res, 503, 'KYC_EVIDENCE_STORAGE_FAILED', 'The compliance document could not be stored privately.', req.requestId); return; }
  const contentHash = crypto.createHash('sha256').update(file.buffer).digest('hex');
  const { error: insertError } = await client.from('operator_kyc_evidence').insert({
    kyc_application_id: app.id,
    evidence_type: evidenceType,
    issuer_country_code: req.body?.issuer_country_code ? normaliseCountryCode(req.body.issuer_country_code) : null,
    storage_object_reference: `${bucket}/${storagePath}`,
    content_sha256: contentHash,
    evidence_status: 'SUBMITTED',
    provider_result: { execution_mode: 'MANUAL', file_name: filename, mime_type: mime, file_size_bytes: file.size },
  });
  if (insertError) {
    await client.storage.from(bucket).remove([storagePath]);
    sendError(res, 503, 'KYC_EVIDENCE_RECORD_FAILED', 'The private evidence upload could not be attached to the compliance application.', req.requestId); return;
  }
  await client.from('operator_kyc_audit_events').insert({
    operator_id: link.operator.id, kyc_application_id: app.id, actor_type: 'OPERATOR_USER',
    actor_id: null, event_type: 'MANUAL_KYC_EVIDENCE_UPLOADED', from_status: String(app.status),
    to_status: String(app.status), event_reference: contentHash,
    event_metadata: { evidence_type: evidenceType, file_name: filename },
  });
  sendSuccess(res, 201, await loadOperatorKycEnvelope(auth), req.requestId);
});

operatorRouter.post('/financial/kyc/applications/:id/submit', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit KYC.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'Secure compliance storage is unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const { data: app } = await client.from('operator_kyc_applications').select('id,status')
    .eq('id', req.params.id).eq('operator_id', link.operator.id).maybeSingle();
  if (!app || !['DRAFT','ADDITIONAL_INFORMATION_REQUIRED','RESUBMITTED'].includes(String(app.status))) {
    sendError(res, 404, 'KYC_NOT_EDITABLE', 'This compliance application is unavailable or no longer editable.', req.requestId); return;
  }
  const [{ count: partyCount }, { count: evidenceCount }] = await Promise.all([
    client.from('operator_kyc_parties').select('id', { count: 'exact', head: true }).eq('kyc_application_id', app.id),
    client.from('operator_kyc_evidence').select('id', { count: 'exact', head: true }).eq('kyc_application_id', app.id).eq('evidence_status', 'SUBMITTED'),
  ]);
  if (!partyCount || !evidenceCount) {
    sendError(res, 422, 'KYC_SUBMISSION_INCOMPLETE', 'Add at least one director, beneficial owner or authorised signatory and attach supporting corporate evidence before submitting.', req.requestId); return;
  }
  const now = new Date().toISOString();
  const providerReference = `MANUAL-KYC-${crypto.randomUUID().slice(0,8).toUpperCase()}`;
  const { error } = await client.from('operator_kyc_applications').update({
    status: 'SUBMITTED', provider_application_reference: providerReference,
    submitted_at: now, updated_at: now,
    provider_result: { execution_mode: 'MANUAL', review_owner: '15D_COMPLIANCE', source_of_funds: String(req.body?.source_of_funds || '') },
  }).eq('id', app.id).eq('operator_id', link.operator.id);
  if (error) { sendError(res, 503, 'KYC_SUBMISSION_FAILED', 'The compliance application could not be submitted to the 15D manual review queue.', req.requestId); return; }
  await client.from('operator_kyc_audit_events').insert({
    operator_id: link.operator.id, kyc_application_id: app.id, actor_type: 'OPERATOR_USER',
    actor_id: null, event_type: 'MANUAL_KYC_SUBMITTED', from_status: app.status, to_status: 'SUBMITTED',
    event_reference: providerReference, event_metadata: { request_id: req.requestId, review_owner: '15D_COMPLIANCE' },
  });
  createAuditEvent({ request_id: req.requestId!, correlation_id: `KYC-${app.id}`, actor_id: auth.userId,
    actor_role: auth.role, organisation_id: auth.organisationId, resource_id: app.id,
    event_type: 'MANUAL_KYC_SUBMITTED', previous_state: String(app.status), resulting_state: 'SUBMITTED',
    outcome: 'SUCCESS', failure_reason: null });
  sendSuccess(res, 200, await loadOperatorKycEnvelope(auth), req.requestId);
});

operatorRouter.post('/financial/compliance/refresh', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot trigger compliance refresh.', req.requestId); return; }
  const client = getSupabaseAdmin();
  const link = await resolveDurableOperatorLink(auth);
  if (!client || !link) { sendError(res, 503, 'KYC_STORAGE_UNAVAILABLE', 'Secure compliance storage is unavailable.', req.requestId); return; }
  const { data: app } = await client.from('operator_kyc_applications').select('id,status')
    .eq('operator_id', link.operator.id).in('status', ['SUBMITTED','PROVIDER_REVIEW']).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!app) { sendError(res, 404, 'KYC_NOT_FOUND', 'No submitted compliance application is awaiting review.', req.requestId); return; }
  const { error } = await client.from('operator_kyc_applications').update({
    status: 'PROVIDER_REVIEW', updated_at: new Date().toISOString(),
  }).eq('id', app.id);
  if (error) { sendError(res, 503, 'KYC_REFRESH_FAILED', 'The compliance review request could not be refreshed.', req.requestId); return; }
  sendSuccess(res, 200, await loadOperatorKycEnvelope(auth), req.requestId);
});


function encryptOperatorPayoutDetails(details: Record<string, unknown>) {
  const masterKey = process.env.OCC_FINANCIAL_DESTINATION_ENCRYPTION_KEY
    || process.env.OCC_MFA_ENCRYPTION_KEY
    || process.env.OCC_SESSION_SECRET
    || '';
  if (masterKey.length < 32) throw new Error('PAYOUT_ENCRYPTION_KEY_NOT_CONFIGURED');
  const aadVersion = '15D-OCC-PAYOUT-DESTINATION-V1';
  const key = crypto.createHash('sha256').update(`15D|PAYOUT-DESTINATION|AES-256-GCM|${masterKey}`).digest();
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aadVersion, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(details), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return {
    ciphertext: encrypted.toString('base64'),
    nonce: nonce.toString('base64'),
    keyVersion: process.env.OCC_FINANCIAL_DESTINATION_ENCRYPTION_KEY ? 'OCC-FINANCIAL-DESTINATION-KEY-V1' : 'OCC-DERIVED-MFA-KEY-V1',
    aadVersion,
  };
}

function mapPayoutDestinationRow(row: Record<string, any>, auth: NonNullable<AuthenticatedRequest['auth']>) {
  const metadata = (row.provider_metadata || {}) as Record<string, unknown>;
  const wallet = row.wallet_address ? String(row.wallet_address) : '';
  const last4 = row.account_number_last4 ? String(row.account_number_last4) : '';
  const masked = wallet
    ? `${wallet.slice(0, 8)}…${wallet.slice(-6)}`
    : last4 ? `•••• ${last4}` : 'Details on file';
  const verification = String(row.verification_status || 'PENDING');
  const status = verification === 'VERIFIED' && row.destination_status === 'ACTIVE' ? 'VERIFIED'
    : verification === 'REJECTED' ? 'REJECTED'
    : verification === 'SUSPENDED' ? 'SUSPENDED'
    : verification === 'REVIEW_REQUIRED' ? 'VERIFICATION_PENDING'
    : 'UNVERIFIED';
  const destination = {
    id: String(row.id),
    organisation_id: auth.organisationId,
    destination_type: String(row.destination_type),
    label: String(metadata.label || row.bank_name || (wallet ? `${row.currency_code} wallet` : `${row.currency_code} bank account`)),
    provider_code: 'INTERNAL_MANUAL',
    currency: String(row.currency_code),
    asset: String(row.currency_code),
    network: String(metadata.network_name || metadata.network_code || (row.destination_type === 'BANK_ACCOUNT' ? metadata.transfer_rail || 'BANK' : '')),
    account_identifier_masked: masked,
    beneficiary_name: String(row.beneficiary_name || ''),
    bank_name: String(row.bank_name || ''),
    bank_code: String(row.bank_code || ''),
    swift_bic: String(metadata.swift_bic || ''),
    transfer_rail: String(metadata.transfer_rail || ''),
    review_requested: Boolean(metadata.manual_review_requested_at),
    status,
    rejection_reason: row.provider_decision_summary ? String(row.provider_decision_summary) : null,
    verified_at: row.verified_at ? String(row.verified_at) : null,
    updated_at: String(row.updated_at),
  };
  return envelopeDestination(destination as any, auth);
}

operatorRouter.get('/financial/accounts/products', async (req: AuthenticatedRequest, res) => {
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'DVA_CATALOGUE_UNAVAILABLE', 'Financial account products are unavailable.', req.requestId); return; }
  const [{ data: provider }, { data: assets, error }] = await Promise.all([
    client.from('financial_providers').select('id,provider_code,display_name,supported_jurisdictions')
      .eq('provider_code', 'INTERNAL_MANUAL').eq('operating_status', 'ACTIVE').maybeSingle(),
    client.from('financial_assets').select('id,asset_code,display_name,asset_status')
      .in('asset_code', ['NGN','USD']).eq('asset_status', 'ACTIVE'),
  ]);
  if (error || !provider) { sendError(res, 503, 'DVA_CATALOGUE_UNAVAILABLE', 'The manual DVA provisioning desk or currency products are not configured.', req.requestId); return; }
  const products = (assets || []).map((asset: Record<string, unknown>) => ({
    product_id: `MANUAL-DVA-${asset.asset_code}`,
    financial_provider_id: provider.id,
    provider_code: provider.provider_code,
    provider_name: provider.display_name,
    account_kind: 'VIRTUAL_BANK_ACCOUNT',
    currency_code: asset.asset_code,
    network: 'MANUAL_BANK_PROVISIONING',
    display_name: `${asset.display_name} dedicated virtual account`,
    supported_jurisdictions: provider.supported_jurisdictions || ['GLOBAL'],
    execution_mode: 'MANUAL',
  }));
  sendSuccess(res, 200, products, req.requestId);
});

operatorRouter.get('/financial/dvas/applications', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'DVA_STORAGE_UNAVAILABLE', 'Virtual account records are unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const { data: apps, error } = await client.from('operator_dva_applications').select('*')
    .eq('operator_id', link.operator.id).order('created_at', { ascending: false });
  if (error) { sendError(res, 503, 'DVA_STORAGE_UNAVAILABLE', 'Virtual account applications could not be loaded.', req.requestId); return; }
  const { data: verifiedKyc } = await client.from('operator_kyc_applications').select('id')
    .eq('operator_id', link.operator.id).eq('status', 'VERIFIED')
    .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString()).limit(1).maybeSingle();
  const kycVerified = Boolean(verifiedKyc);
  const ids = (apps || []).map((app: Record<string, unknown>) => String(app.id));
  const { data: accounts, error: accountsError } = ids.length
    ? await client.from('operator_dva_accounts').select('*').eq('operator_id', link.operator.id).in('dva_application_id', ids)
    : { data: [], error: null };
  if (accountsError) { sendError(res, 503, 'DVA_STORAGE_UNAVAILABLE', 'Issued virtual account details could not be loaded.', req.requestId); return; }
  const providerIds = [...new Set((apps || []).map((app: Record<string, unknown>) => String(app.financial_provider_id)))];
  const { data: providers } = providerIds.length
    ? await client.from('financial_providers').select('id,provider_code,display_name').in('id', providerIds)
    : { data: [] };
  const providerAccountIds = [...new Set((accounts || []).map((account: Record<string, unknown>) => String(account.financial_provider_account_id || '')).filter(Boolean))];
  const { data: providerAccounts } = providerAccountIds.length
    ? await client.from('financial_provider_accounts').select('id,provider_metadata,provider_account_reference,account_status').in('id', providerAccountIds)
    : { data: [] };
  const items = (apps || []).map((app: Record<string, any>) => {
    const provider = (providers || []).find((item: Record<string, unknown>) => String(item.id) === String(app.financial_provider_id));
    const account = (accounts || []).find((item: Record<string, unknown>) => String(item.dva_application_id) === String(app.id));
    const metadata = (account?.provider_metadata || {}) as Record<string, unknown>;
    const providerAccount = (providerAccounts || []).find((item: Record<string, unknown>) => String(item.id) === String(account?.financial_provider_account_id || ''));
    const providerMetadata = (providerAccount?.provider_metadata || {}) as Record<string, unknown>;
    const accountDetails = { ...providerMetadata, ...metadata };
    const issuedAccountNumber = String(accountDetails.account_number || accountDetails.accountNumber || '') || null;
    const issuedBankName = String(accountDetails.bank_name || accountDetails.bankName || '') || null;
    const issuedSwift = String(accountDetails.swift_bic || accountDetails.swiftBic || '') || null;
    const issuedIban = String(accountDetails.iban || '') || null;
    const accountIssued = Boolean(account && ['ISSUED','ACTIVE'].includes(String(account.status || 'ISSUED')));
    const itemData = {
      id: String(app.id), organisation_id: auth.organisationId, kyc_application_id: String(app.kyc_application_id),
      financial_provider_id: String(app.financial_provider_id), provider_code: String(provider?.provider_code || 'INTERNAL_MANUAL'),
      provider_name: String(provider?.display_name || '15D Manual Finance Desk'),
      account_kind: String(app.account_kind), currency_code: String(app.currency_code),
      network: 'MANUAL_BANK_PROVISIONING', status: accountIssued ? String(account.status || 'ISSUED') : String(app.status),
      external_provider_ref: String(app.provider_application_reference || account?.provider_account_reference || ''),
      issued_account_number: issuedAccountNumber,
      issued_account_number_masked: issuedAccountNumber ? `•••• ${issuedAccountNumber.slice(-4)}` : account?.account_number_last4 ? `•••• ${account.account_number_last4}` : null,
      issued_account_name: String(account?.account_name || accountDetails.account_name || accountDetails.account_holder_name || '') || null,
      issued_bank_name: issuedBankName,
      issued_bank_or_network: account ? String(issuedBankName || provider?.display_name || 'Bank details pending') : null,
      issued_bank_code: String(accountDetails.bank_code || accountDetails.bankCode || '') || null,
      issued_swift_bic: issuedSwift,
      issued_iban: issuedIban,
      issued_at: account?.provider_verified_at ? String(account.provider_verified_at) : null,
      rejection_reason: app.provider_decision_summary ? String(app.provider_decision_summary) : null,
      manual_provisioning: !accountIssued,
      updated_at: String(app.updated_at),
    };
    return envelopeDva(itemData as any, auth, kycVerified);
  });
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/financial/dvas/applications', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'APPLY_FINANCIAL_ACCOUNT')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot apply for DVA accounts.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'DVA_STORAGE_UNAVAILABLE', 'Virtual account applications require durable database storage.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const currency = String(req.body?.currency_code || '').toUpperCase();
  const productId = String(req.body?.product_id || '');
  if (!['NGN','USD'].includes(currency) || productId !== `MANUAL-DVA-${currency}`) {
    sendError(res, 400, 'DVA_PRODUCT_INVALID', 'Choose an available NGN or USD dedicated virtual-account product.', req.requestId); return;
  }
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotency_key || `DVA-${auth.organisationId}-${currency}`).trim();
  const { data: existing } = await client.from('operator_dva_applications').select('*')
    .eq('operator_id', link.operator.id).eq('idempotency_key', idempotencyKey).maybeSingle();
  if (existing) { sendSuccess(res, 200, envelopeDva({ ...existing, organisation_id: auth.organisationId }, auth), req.requestId); return; }

  const { data: kyc } = await client.from('operator_kyc_applications').select('id,jurisdiction_code,status,expires_at')
    .eq('operator_id', link.operator.id).eq('status', 'VERIFIED')
    .or('expires_at.is.null,expires_at.gt.' + new Date().toISOString())
    .order('verified_at', { ascending: false }).limit(1).maybeSingle();
  if (!kyc) {
    sendError(res, 422, 'KYC_GATE_BLOCKED', 'A 15D Compliance VERIFIED OFIC application is required before a dedicated virtual account can be requested. Submitting KYC does not count as verification.', req.requestId);
    return;
  }
  const { data: provider, error: providerError } = await client.from('financial_providers').select('id')
    .eq('provider_code', 'INTERNAL_MANUAL').eq('operating_status', 'ACTIVE').maybeSingle();
  if (providerError || !provider) { sendError(res, 503, 'DVA_MANUAL_DESK_UNAVAILABLE', 'The 15D manual virtual-account provisioning desk is not configured.', req.requestId); return; }
  const { data: asset } = await client.from('financial_assets').select('asset_code')
    .eq('asset_code', currency).eq('asset_status', 'ACTIVE').maybeSingle();
  if (!asset) { sendError(res, 422, 'DVA_CURRENCY_UNAVAILABLE', 'The selected currency is not enabled for virtual accounts.', req.requestId); return; }
  const reference = `MANUAL-DVA-${crypto.randomUUID().slice(0,10).toUpperCase()}`;
  const now = new Date().toISOString();
  const { data: app, error } = await client.from('operator_dva_applications').insert({
    operator_id: link.operator.id, kyc_application_id: kyc.id, financial_provider_id: provider.id,
    account_kind: 'VIRTUAL_BANK_ACCOUNT', currency_code: currency,
    jurisdiction_code: normaliseCountryCode(kyc.jurisdiction_code),
    status: 'SUBMITTED', provider_application_reference: reference,
    provider_result: { execution_mode: 'MANUAL', review_owner: '15D_FINANCE_OPS', provisioning_required: true },
    submitted_at: now, idempotency_key: idempotencyKey,
  }).select('*').single();
  if (error || !app) { sendError(res, 503, 'DVA_APPLICATION_FAILED', 'The dedicated virtual-account request could not be recorded.', req.requestId); return; }
  await client.from('operator_kyc_audit_events').insert({
    operator_id: link.operator.id, kyc_application_id: kyc.id, actor_type: 'OPERATOR_USER',
    actor_id: null, event_type: 'MANUAL_DVA_REQUESTED', from_status: null, to_status: 'SUBMITTED',
    event_reference: reference, event_metadata: { dva_application_id: app.id, currency_code: currency },
  });
  const itemData = {
    id: String(app.id), organisation_id: auth.organisationId, kyc_application_id: String(app.kyc_application_id),
    financial_provider_id: String(app.financial_provider_id), provider_code: 'INTERNAL_MANUAL',
    provider_name: '15D Manual Finance Desk', account_kind: String(app.account_kind),
    currency_code: String(app.currency_code), network: 'MANUAL_BANK_PROVISIONING',
    status: String(app.status), external_provider_ref: reference,
    issued_account_number_masked: null, issued_bank_or_network: null, issued_at: null,
    rejection_reason: null, manual_provisioning: true, updated_at: String(app.updated_at),
  };
  sendSuccess(res, 201, envelopeDva(itemData as any, auth, true), req.requestId);
});

// Payout Destinations (§12.6)
operatorRouter.get('/financial/destinations', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'PAYOUT_DESTINATION_STORAGE_UNAVAILABLE', 'Payout destinations are unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const { data, error } = await client.from('operator_payout_destinations').select('*')
    .eq('operator_id', link.operator.id).order('created_at', { ascending: false });
  if (error) { sendError(res, 503, 'PAYOUT_DESTINATION_STORAGE_UNAVAILABLE', 'Payout destinations could not be loaded.', req.requestId); return; }
  sendSuccess(res, 200, (data || []).map((row: Record<string, any>) => mapPayoutDestinationRow(row, auth)), req.requestId);
});

operatorRouter.post('/financial/destinations', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'EDIT_PAYOUT_DESTINATION')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot register payout destinations.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'PAYOUT_DESTINATION_STORAGE_UNAVAILABLE', 'Secure payout destination storage is unavailable.', req.requestId); return; }
  const link = await resolveDurableOperatorLink(auth);
  if (!link) { sendError(res, 422, 'OPERATOR_PROFILE_LINK_MISSING', 'Your organisation is not linked to an operator registry record.', req.requestId); return; }
  const destinationType = String(req.body?.destination_type || 'BANK_ACCOUNT').toUpperCase();
  const assetCode = String(req.body?.asset || req.body?.currency || '').toUpperCase();
  const jurisdiction = normaliseCountryCode(req.body?.jurisdiction_code || link.organisation.incorporation_country);
  const beneficiaryName = String(req.body?.beneficiary_name || '').trim();
  const { data: provider, error: providerError } = await client.from('financial_providers').select('id')
    .eq('provider_code', 'INTERNAL_MANUAL').eq('operating_status', 'ACTIVE').maybeSingle();
  if (providerError || !provider) { sendError(res, 503, 'MANUAL_FINANCE_DESK_UNAVAILABLE', 'The 15D manual finance desk is not configured.', req.requestId); return; }
  const { data: asset, error: assetError } = await client.from('financial_assets').select('id,asset_code,default_decimals,asset_class,asset_status')
    .eq('asset_code', assetCode).maybeSingle();
  if (assetError || !asset || asset.asset_status !== 'ACTIVE' && asset.asset_class !== 'STABLECOIN') {
    sendError(res, 422, 'PAYOUT_ASSET_UNAVAILABLE', 'The selected currency or digital asset is not configured for payout onboarding.', req.requestId); return;
  }

  let networkId: string | null = null;
  let walletAddress: string | null = null;
  let bankCode: string | null = null;
  let bankName: string | null = null;
  let accountLast4: string | null = null;
  let secret: ReturnType<typeof encryptOperatorPayoutDetails> | null = null;
  let metadata: Record<string, unknown> = { manual_review_required: true, execution_mode: 'MANUAL' };

  if (destinationType === 'BANK_ACCOUNT') {
    const transferRail = String(req.body?.transfer_rail || (assetCode === 'NGN' ? 'LOCAL' : 'SWIFT_WIRE')).toUpperCase();
    bankName = String(req.body?.bank_name || '').trim();
    bankCode = String(req.body?.bank_code || '').trim() || null;
    const accountNumber = String(req.body?.account_number || '').replace(/\s+/g, '');
    const swiftBic = String(req.body?.swift_bic || '').trim().toUpperCase();
    const iban = String(req.body?.iban || '').replace(/\s+/g, '').toUpperCase();
    const bankAddress = String(req.body?.bank_address || '').trim();
    const branchName = String(req.body?.branch_name || '').trim();
    bankCode = bankCode || (transferRail === 'SWIFT_WIRE' ? swiftBic : null);
    const routingNumber = String(req.body?.routing_number || '').trim();
    if (!beneficiaryName || !bankName || !/^\d{6,34}$/.test(accountNumber)
        || (assetCode === 'NGN' && (!/^\d{10}$/.test(accountNumber) || !bankCode))
        || !['LOCAL','SWIFT_WIRE'].includes(transferRail)
        || (transferRail === 'SWIFT_WIRE' && (!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(swiftBic) || !bankAddress))) {
      sendError(res, 400, 'INVALID_BANK_DESTINATION', 'Enter the beneficiary, bank name and account number. Nigerian local transfers require a 10-digit account number and bank code; SWIFT wires require a valid BIC/SWIFT code and bank address.', req.requestId); return;
    }
    try {
      secret = encryptOperatorPayoutDetails({ account_number: accountNumber, iban, swift_bic: swiftBic, bank_address: bankAddress, branch_name: branchName, routing_number: routingNumber });
    } catch {
      sendError(res, 503, 'PAYOUT_ENCRYPTION_KEY_NOT_CONFIGURED', 'Secure bank-detail encryption is not configured. No bank details were stored.', req.requestId); return;
    }
    accountLast4 = accountNumber.slice(-4);
    metadata = { ...metadata, label: String(req.body?.label || `${assetCode} ${transferRail === 'LOCAL' ? 'local' : 'wire'} account`),
      transfer_rail: transferRail, swift_bic: swiftBic || null, bank_address_on_file: Boolean(bankAddress),
      branch_name: branchName || null, iban_on_file: Boolean(iban), submitted_at: new Date().toISOString() };
  } else if (destinationType === 'STABLECOIN_DVA') {
    walletAddress = String(req.body?.wallet_address || '').trim();
    const networkName = String(req.body?.network_name || req.body?.network || '').trim();
    if (!['USDC','USDT'].includes(assetCode) || !walletAddress || !networkName || !beneficiaryName) {
      sendError(res, 400, 'INVALID_STABLECOIN_DESTINATION', 'Choose USDC or USDT and provide the receiving wallet address and blockchain network.', req.requestId); return;
    }
    const networkCode = networkName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0,32);
    const { data: existingNetwork } = await client.from('financial_networks').select('id,network_status')
      .eq('network_code', networkCode).maybeSingle();
    if (existingNetwork) {
      if (['SUSPENDED','RETIRED'].includes(String(existingNetwork.network_status))) {
        sendError(res, 422, 'STABLECOIN_NETWORK_UNAVAILABLE', 'That blockchain network is suspended or retired and cannot be used for a new payout destination.', req.requestId); return;
      }
      networkId = String(existingNetwork.id);
    }
    else {
      const { data: createdNetwork, error: networkError } = await client.from('financial_networks').insert({
        network_code: networkCode, display_name: networkName, network_status: 'PENDING_REVIEW',
        chain_id: req.body?.chain_id ? String(req.body.chain_id) : null,
      }).select('id').single();
      if (networkError || !createdNetwork) { sendError(res, 503, 'STABLECOIN_NETWORK_REGISTRATION_FAILED', 'The requested blockchain network could not be recorded for manual review.', req.requestId); return; }
      networkId = String(createdNetwork.id);
    }
    const { data: mapping } = await client.from('financial_asset_networks').select('id')
      .eq('asset_id', asset.id).eq('network_id', networkId).maybeSingle();
    if (!mapping) {
      const { error: mappingError } = await client.from('financial_asset_networks').insert({
        asset_id: asset.id, network_id: networkId, token_decimals: asset.default_decimals,
        regulatory_status: 'PENDING_REVIEW', deposit_enabled: false, withdrawal_enabled: false, conversion_enabled: false,
      });
      if (mappingError) { sendError(res, 503, 'STABLECOIN_NETWORK_REVIEW_FAILED', 'The asset/network combination could not be queued for compliance review.', req.requestId); return; }
    }
    metadata = { ...metadata, label: String(req.body?.label || `${assetCode} ${networkName} wallet`),
      network_code: networkCode, network_name: networkName, network_review_required: true };
  } else {
    sendError(res, 400, 'PAYOUT_DESTINATION_TYPE_INVALID', 'Use a bank account or stablecoin wallet destination.', req.requestId); return;
  }

  const { data: destinationId, error: registerError } = await client.rpc('operator_register_payout_destination', {
    p_operator_id: link.operator.id,
    p_destination_type: destinationType,
    p_provider_id: provider.id,
    p_asset_code: assetCode,
    p_currency_code: assetCode,
    p_jurisdiction_code: jurisdiction,
    p_provider_account_reference: destinationType === 'STABLECOIN_DVA' ? `MANUAL-WALLET-${crypto.randomUUID()}` : null,
    p_provider_beneficiary_reference: null,
    p_bank_code: bankCode,
    p_bank_name: bankName,
    p_beneficiary_name: beneficiaryName,
    p_account_number_last4: accountLast4,
    p_wallet_address: walletAddress,
    p_network_id: networkId,
    p_verification_status: 'PENDING',
    p_verification_reference: null,
    p_is_default: false,
    p_provider_metadata: metadata,
    p_secret_ciphertext: secret?.ciphertext || null,
    p_secret_nonce: secret?.nonce || null,
    p_secret_key_version: secret?.keyVersion || null,
    p_secret_aad_version: secret?.aadVersion || null,
  });
  if (registerError || !destinationId) {
    sendError(res, 422, 'PAYOUT_DESTINATION_REGISTRATION_FAILED', 'The payout destination could not be stored. Check the details and try again.', req.requestId); return;
  }
  const { data: saved } = await client.from('operator_payout_destinations').select('*').eq('id', destinationId).single();
  if (!saved) { sendError(res, 503, 'PAYOUT_DESTINATION_LOOKUP_FAILED', 'The destination was stored but its confirmation could not be loaded.', req.requestId); return; }
  createAuditEvent({ request_id: req.requestId!, correlation_id: `PAYOUT-DEST-${destinationId}`, actor_id: auth.userId,
    actor_role: auth.role, organisation_id: auth.organisationId, resource_id: String(destinationId),
    event_type: 'OPERATOR_PAYOUT_DESTINATION_SUBMITTED', previous_state: 'NONE', resulting_state: 'PENDING',
    outcome: 'SUCCESS', failure_reason: null });
  sendSuccess(res, 201, mapPayoutDestinationRow(saved, auth), req.requestId);
});

operatorRouter.post('/financial/destinations/:id/verify', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'EDIT_PAYOUT_DESTINATION')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot request destination review.', req.requestId); return; }
  const client = getSupabaseAdmin();
  const link = await resolveDurableOperatorLink(auth);
  if (!client || !link) { sendError(res, 503, 'PAYOUT_DESTINATION_STORAGE_UNAVAILABLE', 'Payout destination review is unavailable.', req.requestId); return; }
  const { data: destination } = await client.from('operator_payout_destinations').select('*')
    .eq('id', req.params.id).eq('operator_id', link.operator.id).maybeSingle();
  if (!destination) { sendError(res, 404, 'DESTINATION_NOT_FOUND', 'Destination not found.', req.requestId); return; }
  if (destination.verification_status === 'VERIFIED') { sendError(res, 409, 'DESTINATION_ALREADY_VERIFIED', 'This destination is already verified.', req.requestId); return; }
  const metadata = { ...(destination.provider_metadata || {}), manual_review_requested_at: new Date().toISOString(), manual_review_requested_by: auth.userId };
  const { data: updated, error } = await client.from('operator_payout_destinations').update({
    verification_status: 'REVIEW_REQUIRED', destination_status: 'PENDING', provider_metadata: metadata, updated_at: new Date().toISOString(),
  }).eq('id', destination.id).eq('operator_id', link.operator.id).select('*').single();
  if (error || !updated) { sendError(res, 503, 'DESTINATION_REVIEW_REQUEST_FAILED', 'The manual review request could not be recorded.', req.requestId); return; }
  createAuditEvent({ request_id: req.requestId!, correlation_id: `PAYOUT-REVIEW-${destination.id}`, actor_id: auth.userId,
    actor_role: auth.role, organisation_id: auth.organisationId, resource_id: String(destination.id),
    event_type: 'OPERATOR_PAYOUT_DESTINATION_REVIEW_REQUESTED', previous_state: String(destination.verification_status),
    resulting_state: 'REVIEW_REQUIRED', outcome: 'SUCCESS', failure_reason: null });
  sendSuccess(res, 200, mapPayoutDestinationRow(updated, auth), req.requestId);
});

// ============================================================================
// 7. MISSION PAYOUTS, LEDGER, WALLET & WITHDRAWALS (§13–§14)
// ============================================================================

operatorRouter.get('/financial/wallet', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  sendSuccess(
    res,
    200,
    {
      ...getOrganisationBalances(auth.organisationId),
      permitted_actions: hasPermission(auth, 'REQUEST_WITHDRAWAL') ? ['REQUEST_WITHDRAWAL'] : [],
    },
    req.requestId,
  );
});

operatorRouter.get('/financial/payouts', (req: AuthenticatedRequest, res) => {
  const payouts = store.missionPayouts.filter((p) => p.organisation_id === req.auth!.organisationId);
  sendSuccess(res, 200, payouts, req.requestId);
});

operatorRouter.get('/financial/transactions', (req: AuthenticatedRequest, res) => {
  const entries = store.ledgerEntries.filter((e) => e.organisation_id === req.auth!.organisationId);
  sendSuccess(res, 200, entries, req.requestId);
});

operatorRouter.get('/financial/withdrawals', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const items = store.withdrawals
    .filter((w) => w.organisation_id === auth.organisationId)
    .map((w) => envelopeWithdrawal(w, auth));
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/financial/withdrawals', async (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'WITHDRAWAL_WORKFLOW_NOT_DEPLOYED', 'Dedicated database-backed withdrawal reservation and approval are not deployed. No funds were reserved or moved.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'REQUEST_WITHDRAWAL')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot request withdrawals.', req.requestId);
    return;
  }

  const idempKey = String(req.headers['idempotency-key'] || req.body?.idempotency_key || '').trim();
  if (!idempKey) {
    sendError(res, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key is required for withdrawal requests.', req.requestId);
    return;
  }

  const idemp = checkIdempotency(`wd:${auth.organisationId}`, req, res, req.requestId!);
  if (idemp.replayed) return;

  const kyc = store.kycApplications.find((k) => k.organisation_id === auth.organisationId);
  if (!kyc || kyc.status !== 'VERIFIED') {
    sendError(res, 422, 'OFIC_KYC_REQUIRED', 'Withdrawals blocked until OFIC Corporate KYC is VERIFIED.', req.requestId);
    return;
  }

  const destId = String(req.body?.destination_id || '');
  const dest = store.payoutDestinations.find(
    (d) => d.id === destId && d.organisation_id === auth.organisationId,
  );
  if (!dest) {
    sendError(res, 404, 'PAYOUT_DESTINATION_NOT_FOUND', 'Payout destination not found.', req.requestId);
    return;
  }
  if (dest.status !== 'VERIFIED') {
    sendError(res, 422, 'DESTINATION_UNVERIFIED', 'Unverified payout destinations cannot receive withdrawals.', req.requestId);
    return;
  }

  const amountNum = Number(req.body?.amount || 0);
  if (!Number.isFinite(amountNum) || amountNum <= 0) {
    sendError(res, 400, 'INVALID_AMOUNT', 'Withdrawal amount must be greater than zero.', req.requestId);
    return;
  }

  const balances = getOrganisationBalances(auth.organisationId);
  if (amountNum > Number(balances.available_balance)) {
    sendError(
      res,
      422,
      'INSUFFICIENT_AVAILABLE_BALANCE',
      `Requested ${amountNum.toFixed(2)} exceeds available balance (${balances.available_balance}).`,
      req.requestId,
    );
    return;
  }

  const now = new Date().toISOString();
  const wdId = `wd_${crypto.randomUUID().slice(0, 6)}`;
  const amountStr = amountNum.toFixed(2);
  const withdrawal = {
    id: wdId,
    organisation_id: auth.organisationId,
    destination_id: dest.id,
    amount: amountStr,
    currency: dest.currency,
    description: String(req.body?.description || 'Operator withdrawal'),
    idempotency_key: idempKey,
    status: 'RESERVED' as const,
    requested_by: auth.userId,
    approved_by: null,
    provider_reference: null,
    failure_reason: null,
    reconciliation_note: null,
    events: [
      { timestamp: now, status: 'REQUESTED', note: 'Withdrawal request validated.' },
      { timestamp: now, status: 'RESERVED', note: `Funds (${amountStr} ${dest.currency}) reserved atomically.` },
    ],
    created_at: now,
    updated_at: now,
  };

  store.withdrawals.unshift(withdrawal);
  store.ledgerEntries.unshift({
    id: `led_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    currency: dest.currency,
    entry_type: 'WITHDRAWAL_RESERVATION',
    reference_id: wdId,
    amount: amountStr,
    direction: 'HOLD',
    description: `Atomic reservation (${wdId}) to ${dest.label} (${dest.account_identifier_masked})`,
    created_at: now,
  });

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `WD-${wdId}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: wdId,
    event_type: 'WITHDRAWAL_REQUESTED_AND_RESERVED',
    previous_state: 'NONE',
    resulting_state: 'RESERVED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    title: `Withdrawal Request Reserved (${amountStr} ${dest.currency})`,
    subject: `15D Wings™ OCC — Withdrawal Request ${wdId} (${amountStr} ${dest.currency})`,
    summaryLines: [
      `Your withdrawal request (${wdId}) for ${amountStr} ${dest.currency} to ${dest.label} (${dest.account_identifier_masked}) has been validated and funds reserved.`,
    ],
    details: [
      { label: 'Withdrawal ID', value: wdId },
      { label: 'Amount', value: `${amountStr} ${dest.currency}` },
      { label: 'Destination', value: `${dest.label} (${dest.account_identifier_masked})` },
      { label: 'Status', value: withdrawal.status },
      { label: 'Requested By', value: auth.fullName },
    ],
    ctaLabel: 'Open Financial Treasury',
    ctaPath: '/',
    template: 'WITHDRAWAL_REQUESTED',
    metadata: { withdrawal_id: wdId },
  });

  const body = {
    success: true,
    data: envelopeWithdrawal(withdrawal, auth),
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 201, body);
  res.status(201).json(body);
});

operatorRouter.post('/financial/withdrawals/:id/cancel', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'CANCEL_WITHDRAWAL')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot cancel withdrawals.', req.requestId);
    return;
  }
  const wd = store.withdrawals.find(
    (w) => w.id === req.params.id && w.organisation_id === auth.organisationId,
  );
  if (!wd) {
    sendError(res, 404, 'WITHDRAWAL_NOT_FOUND', 'Withdrawal not found.', req.requestId);
    return;
  }
  if (!['REQUESTED', 'VALIDATING', 'RESERVED'].includes(wd.status)) {
    sendError(res, 409, 'CANCELLATION_UNSAFE', `Cannot cancel withdrawal in ${wd.status} state.`, req.requestId);
    return;
  }
  const prev = wd.status;
  const now = new Date().toISOString();
  wd.status = 'CANCELLED';
  wd.updated_at = now;
  wd.events.unshift({ timestamp: now, status: 'CANCELLED', note: 'Cancelled prior to provider submission; reservation released.' });

  store.ledgerEntries.unshift({
    id: `led_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    currency: wd.currency,
    entry_type: 'WITHDRAWAL_RELEASE',
    reference_id: wd.id,
    amount: wd.amount,
    direction: 'CREDIT',
    description: `Reservation released following cancellation of ${wd.id}`,
    created_at: now,
  });

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `WD-${wd.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: wd.id,
    event_type: 'WITHDRAWAL_CANCELLED_AND_RELEASED',
    previous_state: prev,
    resulting_state: 'CANCELLED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  sendSuccess(res, 200, envelopeWithdrawal(wd, auth), req.requestId);
});

// ============================================================================
// 8. BROKER ATTRIBUTION, NOTIFICATIONS, WEBHOOKS, CLOSURE & AUDIT (§16–§19)
// ============================================================================

operatorRouter.get('/broker-attribution', (req: AuthenticatedRequest, res) => {
  const org = store.organisations.find((o) => o.id === req.auth!.organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Organisation record not found.', req.requestId);
    return;
  }
  sendSuccess(
    res,
    200,
    {
      attribution_status: org.broker_attribution_status,
      provisional_referral_code: org.onboarded_by_broker_id,
      earned_attribution_id: org.earned_broker_attribution_id,
      commission_status: org.broker_commission_status,
      note: 'Referral does not establish earned attribution; qualification requires full ORM eligibility.',
    },
    req.requestId,
  );
});

operatorRouter.get('/notifications', (req: AuthenticatedRequest, res) => {
  const items = store.notifications.filter((n) => n.organisation_id === req.auth!.organisationId);
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/notifications/:id/read', (req: AuthenticatedRequest, res) => {
  const item = store.notifications.find(
    (n) => n.id === req.params.id && n.organisation_id === req.auth!.organisationId,
  );
  if (!item) {
    sendError(res, 404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.', req.requestId);
    return;
  }
  item.read = true;
  sendSuccess(res, 200, item, req.requestId);
});

operatorRouter.get('/webhooks', (req: AuthenticatedRequest, res) => {
  const items = store.webhooks.filter((w) => w.organisation_id === req.auth!.organisationId);
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/webhooks', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_WEBHOOKS')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot configure webhooks.', req.requestId);
    return;
  }
  const url = String(req.body?.url || '').trim();
  if (!url.startsWith('https://')) {
    sendError(res, 400, 'INVALID_WEBHOOK_URL', 'HTTPS webhook endpoint URL is required.', req.requestId);
    return;
  }
  const hook = {
    id: `wh_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    url,
    events: Array.isArray(req.body?.events) ? req.body.events.map(String) : ['mission.offer.created'],
    active: true,
    signing_secret_masked: `whsec_••••${crypto.randomBytes(3).toString('hex')}`,
    created_at: new Date().toISOString(),
  };
  store.webhooks.unshift(hook);
  sendSuccess(res, 201, hook, req.requestId);
});

operatorRouter.delete('/webhooks/:id', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_WEBHOOKS')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot delete webhooks.', req.requestId);
    return;
  }
  const idx = store.webhooks.findIndex(
    (w) => w.id === req.params.id && w.organisation_id === auth.organisationId,
  );
  if (idx === -1) {
    sendError(res, 404, 'WEBHOOK_NOT_FOUND', 'Webhook not found.', req.requestId);
    return;
  }
  store.webhooks.splice(idx, 1);
  sendSuccess(res, 200, { deleted: true }, req.requestId);
});

// Account Closure Lifecycle (§19)
operatorRouter.get('/account/closure-status', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const org = store.organisations.find((o) => o.id === auth.organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Organisation record not found.', req.requestId);
    return;
  }
  const blockers = computeClosureBlockers(auth.organisationId);
  sendSuccess(
    res,
    200,
    {
      closure_status: org.closure_status,
      reason: org.closure_reason,
      requested_effective_date: org.closure_requested_effective_date,
      blockers,
      retention_notice: 'Closure retains all legally required financial ledger and audit history.',
    },
    req.requestId,
  );
});

operatorRouter.post('/account/closure-requests', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'REQUEST_CLOSURE')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Only Organisation Owner can request closure.', req.requestId);
    return;
  }
  const org = store.organisations.find((o) => o.id === auth.organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Organisation record not found.', req.requestId);
    return;
  }
  const blockers = computeClosureBlockers(auth.organisationId);
  const now = new Date().toISOString();
  const prev = org.closure_status;

  org.closure_reason = String(req.body?.reason || 'BUSINESS_CLOSURE');
  org.closure_requested_effective_date = String(req.body?.requested_effective_date || now.slice(0, 10));
  org.closure_blockers = blockers;

  if (blockers.some((b) => b.includes('mission'))) {
    org.closure_status = 'PENDING_ACTIVE_MISSIONS';
  } else if (blockers.length > 0) {
    org.closure_status = 'PENDING_FINANCIAL_CLOSURE';
  } else {
    org.closure_status = 'UNDER_REVIEW';
  }
  org.updated_at = now;

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `CLS-${org.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: org.id,
    resource_id: org.id,
    event_type: 'ACCOUNT_CLOSURE_REQUESTED',
    previous_state: prev,
    resulting_state: org.closure_status,
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  await notifyOperatorByOrganisation({
    organisationId: org.id,
    title: 'Operator Account Closure Request Logged',
    subject: `15D Wings™ OCC — Account Closure Request (${org.closure_status})`,
    summaryLines: [
      `An account closure request for ${org.legal_name} has been submitted with status ${org.closure_status}.`,
    ],
    details: [
      { label: 'Organisation', value: org.legal_name },
      { label: 'Closure Status', value: org.closure_status },
      { label: 'Reason', value: org.closure_reason },
      { label: 'Requested Effective Date', value: org.closure_requested_effective_date },
      ...(blockers.length > 0 ? [{ label: 'Open Blockers', value: blockers.join('; ') }] : []),
    ],
    ctaLabel: 'Open Closure Lifecycle',
    ctaPath: '/',
    template: 'ACCOUNT_CLOSURE_REQUESTED',
    metadata: { organisation_id: org.id, closure_status: org.closure_status },
  });

  sendSuccess(
    res,
    202,
    {
      closure_status: org.closure_status,
      blockers,
      reason: org.closure_reason,
      requested_effective_date: org.closure_requested_effective_date,
    },
    req.requestId,
  );
});

operatorRouter.get('/audit', (req: AuthenticatedRequest, res) => {
  const events = store.auditEvents.filter((e) => e.organisation_id === req.auth!.organisationId);
  sendSuccess(res, 200, events, req.requestId);
});

// ============================================================================
// 9. SIMULATED ICC / EXTERNAL PROVIDER WEBHOOK HARNESS
// ============================================================================
operatorRouter.post('/webhooks/simulate', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!isSandboxEnabled() && !auth.isPlatformAdmin) {
    sendError(
      res,
      403,
      'SIMULATION_DISABLED',
      'Simulated approvals are disabled for airline operators in production.',
      req.requestId,
    );
    return;
  }
  const eventType = String(req.body?.event_type || '');
  const resourceId = String(req.body?.resource_id || '');
  const eventId = String(req.body?.event_id || `EVT-${crypto.randomUUID().slice(0, 8)}`);
  const now = new Date().toISOString();

  if (store.processedWebhookEvents.has(eventId)) {
    sendSuccess(res, 200, { status: 'DUPLICATE_IGNORED', event_id: eventId }, req.requestId);
    return;
  }
  store.processedWebhookEvents.add(eventId);

  if (eventType === 'AVIATION_DESK_APPROVE_DOCUMENT') {
    const doc = store.documents.find((d) => d.id === resourceId && d.organisation_id === auth.organisationId);
    if (!doc) {
      sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.', req.requestId);
      return;
    }
    const prev = doc.status;
    doc.status = 'VERIFIED';
    doc.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
    doc.rejection_reason = null;
    doc.updated_at = now;
    const latest = doc.versions[doc.versions.length - 1];
    if (latest) {
      latest.status = 'VERIFIED';
      latest.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
      latest.reviewer_decision_reason = 'Verified by 15D Aviation Compliance Team.';
      latest.reviewed_at = now;
    }
    if (doc.aircraft_id) {
      const ac = store.aircraft.find((a) => a.id === doc.aircraft_id && a.organisation_id === auth.organisationId);
      if (ac) {
        ac.authorisation_status = 'VERIFIED';
        ac.authorisation_reason = null;
        ac.updated_at = now;
      }
    }
    syncDocumentExpirations(auth.organisationId);
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: eventId,
      actor_id: 'ICC_DESK',
      actor_role: 'ICC_DESK',
      organisation_id: auth.organisationId,
      resource_id: doc.id,
      event_type: 'AVIATION_DOCUMENT_VERIFIED',
      previous_state: prev,
      resulting_state: 'VERIFIED',
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, { resource_id: doc.id, resulting_state: 'VERIFIED' }, req.requestId);
    return;
  }

  if (eventType === 'AVIATION_DESK_APPROVE_CREW_DOCUMENT') {
    const cdoc = store.crewDocuments.find((c) => c.id === resourceId && c.organisation_id === auth.organisationId);
    if (!cdoc) {
      sendError(res, 404, 'CREW_DOCUMENT_NOT_FOUND', 'Crew document not found.', req.requestId);
      return;
    }
    const prev = cdoc.status;
    cdoc.status = 'ACCEPTED';
    cdoc.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
    cdoc.rejection_reason = null;
    cdoc.updated_at = now;
    const latest = cdoc.versions[cdoc.versions.length - 1];
    if (latest) {
      latest.status = 'ACCEPTED';
      latest.authenticity_status = 'REGULATORY_AUTHORITY_VERIFIED';
      latest.reviewer_decision_reason = 'Crew credential approved by 15D Compliance Team.';
      latest.reviewed_at = now;
    }
    const person = store.personnel.find((p) => p.id === cdoc.stakeholder_id && p.organisation_id === auth.organisationId);
    if (person) {
      person.status = 'VERIFIED';
      person.updated_at = now;
    }
    syncDocumentExpirations(auth.organisationId);
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: eventId,
      actor_id: 'ICC_DESK',
      actor_role: 'ICC_DESK',
      organisation_id: auth.organisationId,
      resource_id: cdoc.id,
      event_type: 'CREW_DOCUMENT_ACCEPTED',
      previous_state: prev,
      resulting_state: 'ACCEPTED',
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, { resource_id: cdoc.id, resulting_state: 'ACCEPTED' }, req.requestId);
    return;
  }

  if (eventType === 'AVIATION_DESK_APPROVE_MISSION_EVIDENCE') {
    let updatedItemId: string | null = null;
    for (const msn of store.missions) {
      if (msn.organisation_id !== auth.organisationId) continue;
      const ev = msn.evidence.find((e) => e.id === resourceId);
      if (ev) {
        ev.status = 'ACCEPTED';
        ev.reviewer_note = 'Mission evidence approved by Operations Compliance.';
        msn.updated_at = now;
        updatedItemId = ev.id;
        break;
      }
    }
    if (!updatedItemId) {
      sendError(res, 404, 'MISSION_EVIDENCE_NOT_FOUND', 'Mission evidence item not found.', req.requestId);
      return;
    }
    sendSuccess(res, 200, { resource_id: updatedItemId, resulting_state: 'ACCEPTED' }, req.requestId);
    return;
  }

  if (eventType === 'MAINTENANCE_DESK_RELEASE_AIRCRAFT') {
    const ac = store.aircraft.find((a) => a.id === resourceId && a.organisation_id === auth.organisationId);
    if (!ac) {
      sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft not found.', req.requestId);
      return;
    }
    const prev = ac.maintenance_status;
    ac.maintenance_status = 'MAINTENANCE_READY';
    ac.reported_defects = null;
    ac.updated_at = now;
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: eventId,
      actor_id: 'ICC_DESK',
      actor_role: 'ICC_DESK',
      organisation_id: auth.organisationId,
      resource_id: ac.id,
      event_type: 'AIRCRAFT_MAINTENANCE_READY_CONFIRMED',
      previous_state: prev,
      resulting_state: 'MAINTENANCE_READY',
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, { resource_id: ac.id, resulting_state: 'MAINTENANCE_READY' }, req.requestId);
    return;
  }

  if (eventType === 'OFIC_PROVIDER_VERIFY_KYC') {
    const kyc = store.kycApplications.find((k) => k.organisation_id === auth.organisationId);
    if (!kyc) {
      sendError(res, 404, 'KYC_NOT_FOUND', 'KYC application not found.', req.requestId);
      return;
    }
    const prev = kyc.status;
    kyc.status = 'VERIFIED';
    kyc.decided_at = now;
    kyc.expires_at = new Date(Date.now() + 365 * 86400_000).toISOString();
    kyc.rejection_reason = null;
    kyc.updated_at = now;
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: eventId,
      actor_id: 'SYSTEM_PROVIDER',
      actor_role: 'SYSTEM_PROVIDER',
      organisation_id: auth.organisationId,
      resource_id: kyc.id,
      event_type: 'OFIC_KYC_PROVIDER_VERIFIED',
      previous_state: prev,
      resulting_state: 'VERIFIED',
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, { resource_id: kyc.id, resulting_state: 'VERIFIED' }, req.requestId);
    return;
  }

  if (eventType === 'DVA_PROVIDER_ISSUE_ACCOUNT') {
    const dva = store.financialAccounts.find((d) => d.id === resourceId && d.organisation_id === auth.organisationId);
    if (!dva) {
      sendError(res, 404, 'DVA_NOT_FOUND', 'DVA application not found.', req.requestId);
      return;
    }
    const kyc = store.kycApplications.find((k) => k.organisation_id === auth.organisationId);
    if (!kyc || kyc.status !== 'VERIFIED') {
      sendError(res, 422, 'KYC_GATE_ACTIVE', 'OFIC KYC must be VERIFIED.', req.requestId);
      return;
    }
    const prev = dva.status;
    dva.status = 'ISSUED';
    dva.issued_at = now;
    dva.issued_account_number_masked = `•••• •••• ${Math.floor(1000 + Math.random() * 8999)} (${dva.currency_code})`;
    dva.issued_bank_or_network = dva.provider_name;
    dva.updated_at = now;
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: eventId,
      actor_id: 'SYSTEM_PROVIDER',
      actor_role: 'SYSTEM_PROVIDER',
      organisation_id: auth.organisationId,
      resource_id: dva.id,
      event_type: 'DVA_ACCOUNT_ISSUED',
      previous_state: prev,
      resulting_state: 'ISSUED',
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, { resource_id: dva.id, resulting_state: 'ISSUED' }, req.requestId);
    return;
  }

  if (eventType === 'DESTINATION_PROVIDER_VERIFY') {
    const dest = store.payoutDestinations.find((d) => d.id === resourceId && d.organisation_id === auth.organisationId);
    if (!dest) {
      sendError(res, 404, 'DESTINATION_NOT_FOUND', 'Destination not found.', req.requestId);
      return;
    }
    const prev = dest.status;
    dest.status = 'VERIFIED';
    dest.verified_at = now;
    dest.updated_at = now;
    sendSuccess(res, 200, { resource_id: dest.id, resulting_state: 'VERIFIED' }, req.requestId);
    return;
  }

  if (eventType === 'WITHDRAWAL_PROVIDER_SETTLE' || eventType === 'WITHDRAWAL_PROVIDER_TIMEOUT') {
    const wd = store.withdrawals.find((w) => w.id === resourceId && w.organisation_id === auth.organisationId);
    if (!wd) {
      sendError(res, 404, 'WITHDRAWAL_NOT_FOUND', 'Withdrawal not found.', req.requestId);
      return;
    }
    const prev = wd.status;
    if (eventType === 'WITHDRAWAL_PROVIDER_TIMEOUT') {
      wd.status = 'RECONCILIATION_REQUIRED';
      wd.reconciliation_note = 'Unknown provider outcome after timeout. Reservation remains locked until reconciliation.';
      wd.events.unshift({ timestamp: now, status: 'RECONCILIATION_REQUIRED', note: wd.reconciliation_note });
    } else {
      wd.status = 'SETTLED';
      wd.provider_reference = `SET-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      wd.reconciliation_note = null;
      wd.events.unshift({ timestamp: now, status: 'SETTLED', note: `Settled (${wd.provider_reference}).` });
      store.ledgerEntries.unshift({
        id: `led_${crypto.randomUUID().slice(0, 6)}`,
        organisation_id: auth.organisationId,
        currency: wd.currency,
        entry_type: 'WITHDRAWAL_SETTLEMENT_DEBIT',
        reference_id: wd.id,
        amount: wd.amount,
        direction: 'DEBIT',
        description: `Provider settlement confirmed (${wd.provider_reference}) for withdrawal ${wd.id}.`,
        created_at: now,
      });
    }
    wd.updated_at = now;
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: eventId,
      actor_id: 'SYSTEM_PROVIDER',
      actor_role: 'SYSTEM_PROVIDER',
      organisation_id: auth.organisationId,
      resource_id: wd.id,
      event_type: eventType,
      previous_state: prev,
      resulting_state: wd.status,
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    sendSuccess(res, 200, { resource_id: wd.id, resulting_state: wd.status }, req.requestId);
    return;
  }

  if (eventType === 'PIVOT_CONTINUITY_NOTICE') {
    const msn = store.missions.find((m) => m.id === resourceId && m.organisation_id === auth.organisationId);
    if (!msn) {
      sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
      return;
    }
    const nextState: PivotRecoveryState =
      req.body?.recovery_state === 'HOLD_AND_VERIFY' ? 'HOLD_AND_VERIFY' : 'RECOVERY_REQUESTED';
    const prev = msn.pivot_recovery_state;
    msn.pivot_recovery_state = nextState;
    msn.pivot_operator_notice =
      nextState === 'HOLD_AND_VERIFY'
        ? 'HOLD_AND_VERIFY: Mission held pending verification of crew & readiness evidence.'
        : 'Pivot Recovery Request: Confirm crew & airframe readiness within 4 hours.';
    msn.pivot_response_deadline = new Date(Date.now() + 4 * 3600_000).toISOString();
    if (nextState === 'RECOVERY_REQUESTED') {
      msn.recovery_requests.unshift({
        recovery_request_id: `rec_${crypto.randomUUID().slice(0, 6)}`,
        prompt: 'Confirm recovery availability for assigned sector.',
        deadline: msn.pivot_response_deadline,
        response: null,
        reason: null,
        responded_at: null,
      });
    }
    msn.updated_at = now;
    msn.activity_log.unshift({
      id: `act_${crypto.randomUUID().slice(0, 6)}`,
      timestamp: now,
      event: `Pivot recovery state changed: ${prev} → ${nextState}.`,
      actor: 'Pivot Engine',
    });
    sendSuccess(res, 200, { resource_id: msn.id, resulting_state: nextState }, req.requestId);
    return;
  }

  sendError(res, 400, 'UNSUPPORTED_WEBHOOK_EVENT', 'Unsupported webhook event type.', req.requestId);
});
