import crypto from 'node:crypto';
import multer from 'multer';
import type { NextFunction, Request } from 'express';
import { Router, type Response } from 'express';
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
  dispatchGasEmail,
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
import { operatorEmptyLegsRouter } from './operatorEmptyLegs.ts';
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
  const ormOperatorId = pendingClaim?.ormOperatorId || accessRecord.orm_operator_id || null;
  if (!ormOperatorId) {
    sendError(res, 409, 'ORM_OPERATOR_LINK_REQUIRED', 'This OCC invitation is not bound to a permanent ORM operator identity. 15D Operations must link the operator before registration can continue.');
    return;
  }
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
        sendError(res, 409, 'EMAIL_ALREADY_REGISTERED', 'Your account is already created and waiting for email verification. Enter your verification code or request a new email.');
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
    claimed = await registrationStep('claim_access_code', () => claimAccessCode(code, userId, orgId, email, accessRecord.source === 'SUPABASE_OPERATOR_ACCESS_CODES', ormOperatorId));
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
    orm_operator_id: ormOperatorId,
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
  if (registrationOrg) {
    const existingOrmId = String((registrationOrg as any).orm_operator_id || '');
    if (existingOrmId && existingOrmId !== ormOperatorId) throw new Error('OCC organisation is already bound to a different ORM operator identity.');
    (registrationOrg as any).orm_operator_id = ormOperatorId;
  }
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
  let academyStatus: string | null = null;
  let academyScore: number | null = null;
  let academyCompletedAt: string | null = null;
  let sleRequired = Boolean(auth.ormOperatorUuid);
  if (auth.ormOperatorUuid) {
    const academyClient = getSupabaseAdmin();
    if (!academyClient) {
      sendError(res, 503, 'ACADEMY_STATUS_UNAVAILABLE', 'Operator Academy verification status is unavailable. Please retry.', req.requestId);
      return;
    }
    const [{ data: academyOrg, error: academyOrgError }, { data: academyOperator, error: academyOperatorError }] = await Promise.all([
      academyClient.from('organisations').select('orm_operator_id').eq('id', auth.organisationId).maybeSingle(),
      academyClient.from('operators').select('academic_status,academic_score,academic_completed_at').eq('id', auth.ormOperatorUuid).maybeSingle(),
    ]);
    if (academyOrgError || academyOperatorError) {
      sendError(res, 503, 'ACADEMY_STATUS_UNAVAILABLE', 'Operator Academy verification status could not be loaded.', req.requestId);
      return;
    }
    if (!academyOrg || academyOrg.orm_operator_id !== auth.ormOperatorUuid || !academyOperator) {
      sendError(res, 409, 'ORM_IDENTITY_LINK_MISMATCH', 'The organisation is not securely linked to its permanent ORM operator identity. Contact 15D Operations.', req.requestId);
      return;
    }
    academyStatus = String(academyOperator.academic_status || 'NOT_STARTED');
    academyScore = academyOperator.academic_score === null ? null : Number(academyOperator.academic_score);
    academyCompletedAt = academyOperator.academic_completed_at ? String(academyOperator.academic_completed_at) : null;
    const { data: activeSle, error: activeSleError } = await academyClient.from('operator_sle_versions')
      .select('version').eq('status', 'ACTIVE').order('effective_at', { ascending: false }).limit(1).maybeSingle();
    if (activeSleError || !activeSle) {
      sendError(res, 503, 'SLE_STATUS_UNAVAILABLE', 'The active operator SLE version could not be loaded.', req.requestId);
      return;
    }
    const { data: sleAcceptance, error: sleAcceptanceError } = await academyClient.from('operator_sle_acceptances')
      .select('id').eq('operator_id', auth.ormOperatorUuid).eq('agreement_version', activeSle.version).eq('status', 'ACCEPTED').maybeSingle();
    if (sleAcceptanceError) {
      sendError(res, 503, 'SLE_STATUS_UNAVAILABLE', 'Operator SLE acceptance status could not be loaded.', req.requestId);
      return;
    }
    sleRequired = !sleAcceptance;
  }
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
    orm_operator_uuid: auth.ormOperatorUuid || null,
    orm_operator_code: auth.ormOperatorCode || null,
    orm_identity_linked: Boolean(auth.ormOperatorUuid),
    academy_required: Boolean(auth.ormOperatorUuid && academyStatus !== 'PASSED'),
    sle_required: sleRequired,
    academy_status: academyStatus,
    academic_score: academyScore,
    academy_completed_at: academyCompletedAt,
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

async function withAuthoritativeOperatorOii(
  auth: { organisationId: string; ormOperatorUuid?: string | null },
  summary: ReturnType<typeof computeReadinessAndEligibility>,
) {
  const operatorUuid = auth.ormOperatorUuid || null;
  if (!operatorUuid) {
    return {
      ...summary,
      orm_eligible: false,
      orm_eligibility_status: 'NOT_ELIGIBLE',
      orm_eligibility_note: 'A permanent ORM operator identity must be linked before the organisation can enter the Operator Rotational Matrix.',
      requirements: {
        ...summary.requirements,
        integrity_threshold_met: false,
        academic_assessment_passed: false,
        orm_identity_linked: false,
      },
      oii_operator_summary: {
        ...summary.oii_operator_summary,
        integrity_status: 'UNASSESSED',
        integrity_band: 'UNASSESSED',
        score: null,
        factors: {
          ...summary.oii_operator_summary.factors,
          academic_performance: 'IDENTITY_LINK_REQUIRED',
        },
      },
    };
  }

  const client = getSupabaseAdmin();
  if (!client) throw new Error('Authoritative OII database connection is unavailable.');
  const [{ data: org, error: orgError }, { data: operator, error: operatorError }, { data: eligible, error: eligibilityError }] = await Promise.all([
    client.from('organisations').select('orm_operator_id').eq('id', auth.organisationId).maybeSingle(),
    client.from('operators').select('integrity_index,score_band,academic_score,academic_status,academic_completed_at,last_integrity_update').eq('id', operatorUuid).maybeSingle(),
    client.rpc('operator_is_orm_eligible', { p_operator_id: operatorUuid }),
  ]);
  if (orgError || operatorError || eligibilityError) {
    throw new Error('Authoritative operator standing could not be evaluated.');
  }
  if (!org || org.orm_operator_id !== operatorUuid || !operator) {
    throw new Error('The organisation-to-ORM operator identity link could not be verified.');
  }

  const academicPassed = operator.academic_status === 'PASSED' && operator.academic_score !== null;
  const actualScore = operator.integrity_index === null ? null : Number(operator.integrity_index);
  const actualBand = String(operator.score_band || 'UNASSESSED');
  const ormEligible = eligible === true;
  return {
    ...summary,
    orm_eligible: ormEligible,
    orm_eligibility_status: ormEligible ? 'ELIGIBLE' : 'NOT_ELIGIBLE',
    orm_eligibility_note: !academicPassed
      ? 'Complete and pass the Operator Academy assessment. It is a required verification gate for ORM consideration.'
      : summary.orm_eligibility_note,
    requirements: {
      ...summary.requirements,
      integrity_threshold_met: actualScore !== null && actualScore >= 60 && actualBand !== 'SUSPENDED',
      academic_assessment_passed: academicPassed,
      orm_identity_linked: true,
    },
    oii_operator_summary: {
      ...summary.oii_operator_summary,
      integrity_status: actualBand === 'SUSPENDED' ? 'SUSPENDED' : actualScore === null ? 'UNASSESSED' : 'ACTIVE',
      integrity_band: actualBand,
      score: actualScore,
      last_evaluated_at: operator.last_integrity_update || summary.oii_operator_summary.last_evaluated_at,
      factors: {
        ...summary.oii_operator_summary.factors,
        academic_performance: academicPassed ? `PASSED (${operator.academic_score}%)` : 'REQUIRED',
      },
    },
  };
}

const onboardingHandler = async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  try {
    const summary = await withAuthoritativeOperatorOii(auth, computeReadinessAndEligibility(auth.organisationId));
    sendSuccess(res, 200, summary, req.requestId);
  } catch (error) {
    sendError(res, 503, 'OPERATOR_STANDING_UNAVAILABLE', error instanceof Error ? error.message : 'Operator standing is temporarily unavailable.', req.requestId);
  }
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
operatorRouter.get('/fleet', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const items = store.aircraft
    .filter((a) => a.organisation_id === auth.organisationId)
    .map((a) => envelopeAircraft(a, auth));
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.get('/fleet/aircraft-models', async (req: AuthenticatedRequest, res) => {
  if (!hasPermission(req.auth!, 'MANAGE_FLEET')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot search the aircraft catalogue.', req.requestId);
    return;
  }
  const query = String(req.query.q || '').trim().replace(/[,%]/g, ' ');
  if (query.length < 2) {
    sendSuccess(res, 200, { query, items: [] }, req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'AIRCRAFT_CATALOGUE_UNAVAILABLE', 'Aircraft catalogue is unavailable.', req.requestId);
    return;
  }
  const columns = 'Manufacturer,Model,Category,Type,Max_Passengers,Range_NM,Cruise_Speed_KTAS';
  const terms = query.split(/\s+/).filter(Boolean);
  const modelQuery = terms.length > 1 ? terms.slice(-2).join(' ') : query;
  const manufacturerQuery = terms.length > 1 ? terms[0] : query;
  const [fullModelMatches, modelTailMatches, manufacturerMatches, fullManufacturerMatches] = await Promise.all([
    client.from('aircrafts').select(columns).ilike('Model', `%${query}%`).limit(12),
    client.from('aircrafts').select(columns).ilike('Model', `%${modelQuery}%`).limit(12),
    client.from('aircrafts').select(columns).ilike('Manufacturer', `%${manufacturerQuery}%`).limit(8),
    client.from('aircrafts').select(columns).ilike('Manufacturer', `%${query}%`).limit(8),
  ]);
  if (fullModelMatches.error || modelTailMatches.error || manufacturerMatches.error || fullManufacturerMatches.error) {
    sendError(res, 503, 'AIRCRAFT_CATALOGUE_LOOKUP_FAILED', 'Aircraft catalogue search could not be completed.', req.requestId);
    return;
  }
  const seen = new Set<string>();
  const rows = [
    ...(fullModelMatches.data || []),
    ...(modelTailMatches.data || []),
    ...(manufacturerMatches.data || []),
    ...(fullManufacturerMatches.data || []),
  ].filter((row) => {
    const key = `${String(row.Manufacturer || '').toLowerCase()}|${String(row.Model || '').toLowerCase()}`;
    if (!row.Manufacturer || !row.Model || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 15);
  const items = rows.map((row) => {
    const modelType = String(row.Type || '');
    const normalized = modelType.toLowerCase();
    const aircraftCategory = normalized.includes('ultra') ? 'ULTRA'
      : normalized.includes('super midsize') ? 'SUPER_MIDSIZE'
      : normalized.includes('heavy') || normalized.includes('large') ? 'HEAVY'
      : normalized.includes('very light') || normalized.includes('light jet') ? 'LIGHT'
      : normalized.includes('midsize') ? 'MIDSIZE'
      : normalized.includes('turboprop') ? 'TURBOPROP'
      : 'AIRLINER';
    return {
      manufacturer: String(row.Manufacturer),
      model: String(row.Model),
      catalog_category: row.Category == null ? null : String(row.Category),
      catalog_type: row.Type == null ? null : String(row.Type),
      aircraft_category: aircraftCategory,
      max_passengers: row.Max_Passengers == null ? null : Number(row.Max_Passengers),
      range_nm: row.Range_NM == null ? null : Number(row.Range_NM),
      cruise_speed_ktas: row.Cruise_Speed_KTAS == null ? null : Number(row.Cruise_Speed_KTAS),
    };
  });
  sendSuccess(res, 200, { query, items }, req.requestId);
});

operatorRouter.post('/fleet/aircraft', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_FLEET')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot register aircraft.', req.requestId);
    return;
  }
  const reg = String(req.body?.registration || '').trim().toUpperCase();
  const manufacturer = String(req.body?.manufacturer || '').trim();
  const model = String(req.body?.model || '').trim();
  const category = String(req.body?.aircraft_category || '').trim();
  const manufacturingYear = Number(req.body?.manufacturing_year);
  const serialNumber = String(req.body?.serial_number || '').trim();
  const passengerCapacity = Number(req.body?.passenger_capacity);
  const ownershipType = String(req.body?.ownership_type || '');
  const homeBaseId = String(req.body?.home_base_id || '').trim();
  const allowedCategories = ['ULTRA', 'HEAVY', 'SUPER_MIDSIZE', 'AIRLINER', 'LIGHT', 'MIDSIZE', 'TURBOPROP'];
  const allowedOwnership = ['OWNED', 'DRY_LEASE', 'ACMI_MANAGED'];
  if (!/^[A-Z0-9-]{3,12}$/.test(reg) || !manufacturer || !model || !allowedCategories.includes(category)
      || !Number.isInteger(manufacturingYear) || manufacturingYear < 1900 || manufacturingYear > new Date().getUTCFullYear()
      || !serialNumber || !Number.isInteger(passengerCapacity) || passengerCapacity < 1
      || !allowedOwnership.includes(ownershipType) || !homeBaseId) {
    sendError(res, 400, 'INVALID_AIRCRAFT_INPUT', 'Enter a valid registration, catalogue model, year of manufacture, serial number, passenger capacity, ownership type and registered home base.', req.requestId);
    return;
  }
  const homeBase = store.bases.find((base) => base.id === homeBaseId && base.organisation_id === auth.organisationId);
  if (!homeBase) {
    sendError(res, 422, 'AIRCRAFT_HOME_BASE_INVALID', 'Select an operating base belonging to this organisation.', req.requestId);
    return;
  }
  if (!auth.ormOperatorUuid) {
    sendError(res, 409, 'ORM_OPERATOR_LINK_REQUIRED', 'Your organisation must be linked to an ORM operator identity before aircraft can be registered.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'DURABLE_FLEET_STORAGE_UNAVAILABLE', 'Aircraft registration storage is unavailable.', req.requestId);
    return;
  }
  const { data: organisation, error: organisationError } = await client.from('organisations')
    .select('legal_name,trading_name,aoc_number').eq('id', auth.organisationId).maybeSingle();
  if (organisationError || !organisation) {
    sendError(res, 503, 'AIRCRAFT_OPERATOR_PROFILE_UNAVAILABLE', 'Operator profile could not be loaded for aircraft registration.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  const acId = `ac_${crypto.randomUUID().slice(0, 6)}`;
  const acUuid = crypto.randomUUID();
  const operatorName = String(organisation.trading_name || organisation.legal_name || '').trim();
  const payload = {
    id: acId,
    uuid: acUuid,
    organisation_id: auth.organisationId,
    orm_operator_id: auth.ormOperatorUuid,
    registration: reg,
    manufacturer,
    model,
    aircraft_category: category,
    manufacturing_year: manufacturingYear,
    serial_number: serialNumber,
    passenger_capacity: passengerCapacity,
    ownership_type: ownershipType,
    home_base_id: homeBase.id,
    home_base_icao: homeBase.airport_icao,
    authorisation_status: 'PENDING',
    authorisation_reason: 'Awaiting independent operator authority and document review.',
    maintenance_status: 'UNKNOWN',
    maintenance_release_ref: null,
    next_inspection_due: '',
    reported_defects: null,
    documents: [],
    updated_at: now,
  };
  const { data: registrationResult, error: registrationError } = await client.rpc('operator_register_occ_aircraft', {
    p_aircraft_id: acId,
    p_aircraft_uuid: acUuid,
    p_organisation_id: auth.organisationId,
    p_operator_id: auth.ormOperatorUuid,
    p_registration: reg,
    p_manufacturer: manufacturer,
    p_model: model,
    p_aircraft_category: category,
    p_manufacturing_year: manufacturingYear,
    p_serial_number: serialNumber,
    p_passenger_capacity: passengerCapacity,
    p_ownership_type: ownershipType,
    p_home_base_id: homeBase.id,
    p_home_base_icao: homeBase.airport_icao,
    p_home_base_name: homeBase.airport_name,
    p_operator_name: operatorName,
    p_aoc_number: String(organisation.aoc_number || ''),
    p_payload: payload,
  });
  if (registrationError) {
    const message = String(registrationError.message || '');
    if (message.includes('AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE')) {
      sendError(res, 422, 'AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE', 'Select an aircraft model from the master catalogue.', req.requestId);
      return;
    }
    if (message.includes('AIRCRAFT_PASSENGER_CAPACITY_EXCEEDS_MODEL_LIMIT')) {
      sendError(res, 422, 'AIRCRAFT_PASSENGER_CAPACITY_EXCEEDS_MODEL_LIMIT', 'Passenger capacity cannot exceed the maximum listed for this aircraft model.', req.requestId);
      return;
    }
    if (message.includes('AIRCRAFT_REGISTRATION_EXISTS')) {
      sendError(res, 409, 'AIRCRAFT_REGISTRATION_EXISTS', 'This aircraft registration is already recorded.', req.requestId);
      return;
    }
    if (message.includes('INVALID_AIRCRAFT_REGISTRATION_INPUT')) {
      sendError(res, 400, 'INVALID_AIRCRAFT_INPUT', 'The aircraft details did not pass registration validation.', req.requestId);
      return;
    }
    console.error('[15D OCC] Aircraft registration RPC failed.', { requestId: req.requestId, error: message.slice(0, 240) });
    sendError(res, 503, 'AIRCRAFT_REGISTRATION_FAILED', 'Aircraft registration could not be completed. Please try again.', req.requestId);
    return;
  }
  const ormFleetAircraftId = String(registrationResult?.orm_fleet_aircraft_id || '');
  if (!ormFleetAircraftId) {
    sendError(res, 503, 'AIRCRAFT_REGISTRATION_LINK_MISSING', 'Aircraft was created but its fleet registry link could not be confirmed. Contact operations support before retrying.', req.requestId);
    return;
  }
  const ac = { ...payload, orm_fleet_aircraft_id: ormFleetAircraftId } as typeof store.aircraft[number] & { orm_fleet_aircraft_id: string };
  const { data: authorization } = await client.from('operator_aircraft_authorizations')
    .select('id').eq('operator_id', auth.ormOperatorUuid).eq('aircraft_id', ormFleetAircraftId).maybeSingle();
  store.aircraft.push(ac);
  if (authorization?.id) {
    store.operatorAircraftAuthorizations.push({
      id: String(authorization.id),
      operator_id: auth.organisationId,
      aircraft_uuid: acUuid,
      aircraft_id: acId,
      registration: reg,
      authority_type: ownershipType as 'OWNED' | 'DRY_LEASE' | 'ACMI_MANAGED',
      status: 'PENDING',
      valid_from: now,
      valid_until: '',
      revoked_at: null,
    });
  }
  try {
    await persistStoreNow();
  } catch (error) {
    console.error('[15D OCC] Aircraft snapshot persistence failed after normalized registration.', {
      requestId: req.requestId,
      error: error instanceof Error ? error.message.slice(0, 240) : 'Unknown error',
    });
  }
  sendSuccess(res, 201, envelopeAircraft(ac, auth), req.requestId);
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


const aircraftShowcaseUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
});

function handleAircraftShowcaseUpload(req: Request, res: Response, next: NextFunction) {
  aircraftShowcaseUpload.single('file')(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      const authReq = req as AuthenticatedRequest;
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      sendError(res, tooLarge ? 413 : 400, tooLarge ? 'AIRCRAFT_MEDIA_TOO_LARGE' : 'AIRCRAFT_MEDIA_UPLOAD_ERROR',
        tooLarge ? 'Aircraft media is limited to 50 MB per file.' : 'The aircraft media upload could not be processed.',
        authReq.requestId);
      return;
    }
    if (error) {
      sendError(res, 400, 'AIRCRAFT_MEDIA_UPLOAD_ERROR', 'The aircraft media upload could not be processed.',
        (req as AuthenticatedRequest).requestId);
      return;
    }
    next();
  });
}

function isAircraftMediaMagicValid(buffer: Buffer, mime: string): boolean {
  if (mime === 'image/jpeg') return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/png') return buffer.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (mime === 'image/webp') return buffer.length >= 12 && buffer.toString('ascii',0,4) === 'RIFF' && buffer.toString('ascii',8,12) === 'WEBP';
  if (mime === 'image/heic' || mime === 'image/heif') return buffer.length >= 12 && buffer.toString('ascii',4,8) === 'ftyp';
  if (mime === 'application/pdf') return buffer.subarray(0,5).toString('ascii') === '%PDF-';
  if (mime === 'video/mp4' || mime === 'video/quicktime') return buffer.length >= 12 && buffer.toString('ascii',4,8) === 'ftyp';
  if (mime === 'video/webm') return buffer.length >= 4 && buffer.subarray(0,4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3]));
  return false;
}

const AIRCRAFT_MEDIA_ROLES = new Set([
  'EXTERIOR_IMAGE','CABIN_IMAGE','CABIN_360_IMAGE','CABIN_360_VIDEO','SPECIFICATION_PDF',
]);
const AIRCRAFT_MEDIA_MIMES = new Set([
  'image/jpeg','image/png','image/webp','image/heic','image/heif',
  'application/pdf','video/mp4','video/quicktime','video/webm',
]);

operatorRouter.get('/fleet/aircraft/:id/media', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_FLEET')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot manage aircraft showcase media.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'AIRCRAFT_MEDIA_UNAVAILABLE', 'Aircraft media service is unavailable.', req.requestId); return; }
  const { data: aircraft, error: aircraftError } = await client.from('aircraft')
    .select('id,uuid').eq('id', req.params.id).eq('organisation_id', auth.organisationId).maybeSingle();
  if (aircraftError || !aircraft) { sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft was not found in your operator fleet.', req.requestId); return; }
  const { data, error } = await client.from('operator_aircraft_media')
    .select('id,media_type,mime_type,file_name,file_size_bytes,review_status,created_at,title,caption,display_order,metadata,external_url,storage_bucket,storage_path')
    .eq('organisation_id', auth.organisationId).eq('aircraft_id', aircraft.id)
    .order('display_order', { ascending: true }).order('created_at', { ascending: false });
  if (error) { sendError(res, 503, 'AIRCRAFT_MEDIA_LOOKUP_FAILED', 'Aircraft media could not be loaded.', req.requestId); return; }
  const items = await Promise.all((data || []).map(async (item: any) => {
    if (!item.storage_path) return { ...item, signed_url: null };
    const { data: signed } = await client.storage.from(item.storage_bucket).createSignedUrl(item.storage_path, 900);
    return { ...item, signed_url: signed?.signedUrl || null };
  }));
  sendSuccess(res, 200, { aircraft_uuid: aircraft.uuid, items }, req.requestId);
});

operatorRouter.post('/fleet/aircraft/:id/media', handleAircraftShowcaseUpload, async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_FLEET')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot upload aircraft showcase media.', req.requestId);
    return;
  }
  const file = req.file;
  if (!file?.buffer?.length) { sendError(res, 400, 'AIRCRAFT_MEDIA_FILE_REQUIRED', 'Select an aircraft image, PDF or 360-degree media file.', req.requestId); return; }
  const mime = String(file.mimetype || '').toLowerCase();
  const role = String(req.body?.media_role || '').trim().toUpperCase();
  if (!AIRCRAFT_MEDIA_ROLES.has(role) || !AIRCRAFT_MEDIA_MIMES.has(mime) || !isAircraftMediaMagicValid(file.buffer, mime)) {
    sendError(res, 415, 'AIRCRAFT_MEDIA_FORMAT_INVALID', 'File type or file contents do not match the selected aircraft media category.', req.requestId);
    return;
  }
  const roleMimeValid =
    (role === 'SPECIFICATION_PDF' && mime === 'application/pdf') ||
    (role === 'CABIN_360_VIDEO' && mime.startsWith('video/')) ||
    (role !== 'SPECIFICATION_PDF' && role !== 'CABIN_360_VIDEO' && mime.startsWith('image/'));
  if (!roleMimeValid) { sendError(res, 415, 'AIRCRAFT_MEDIA_ROLE_MISMATCH', 'Choose a file format that matches the selected media category.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'AIRCRAFT_MEDIA_UNAVAILABLE', 'Aircraft media service is unavailable.', req.requestId); return; }
  const { data: aircraft, error: aircraftError } = await client.from('aircraft')
    .select('id,uuid').eq('id', req.params.id).eq('organisation_id', auth.organisationId).maybeSingle();
  if (aircraftError || !aircraft) { sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft was not found in your operator fleet.', req.requestId); return; }
  const safeName = String(file.originalname || 'aircraft-media').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
  const storagePath = `${auth.organisationId}/${aircraft.uuid}/${crypto.randomUUID()}-${safeName}`;
  const bucket = 'occ-aircraft-media';
  const { error: storageError } = await client.storage.from(bucket).upload(storagePath, file.buffer, { contentType: mime, upsert: false });
  if (storageError) { sendError(res, 502, 'AIRCRAFT_MEDIA_STORAGE_FAILED', 'Aircraft media could not be stored securely.', req.requestId); return; }
  const mediaType = mime === 'application/pdf' ? 'PDF' : mime.startsWith('video/') ? 'VIDEO' : 'IMAGE';
  const title = String(req.body?.title || '').trim().slice(0, 120) || null;
  const caption = String(req.body?.caption || '').trim().slice(0, 500) || null;
  const { data: media, error: insertError } = await client.from('operator_aircraft_media').insert({
    organisation_id: auth.organisationId, aircraft_id: aircraft.id, aircraft_uuid: aircraft.uuid,
    media_type: mediaType, storage_bucket: bucket, storage_path: storagePath, mime_type: mime,
    file_name: safeName, file_size_bytes: file.size,
    content_sha256: crypto.createHash('sha256').update(file.buffer).digest('hex'),
    review_status: 'SUBMITTED', created_by: auth.userId, title, caption,
    display_order: Number.isFinite(Number(req.body?.display_order)) ? Math.max(0, Math.min(999, Number(req.body.display_order))) : 0,
    metadata: { media_role: role, submitted_by: auth.userId, declaration: 'OPERATOR_SUBMITTED_NOT_INDEPENDENTLY_CERTIFIED' },
  }).select('id,media_type,mime_type,file_name,file_size_bytes,review_status,created_at,title,caption,display_order,metadata').single();
  if (insertError || !media) {
    await client.storage.from(bucket).remove([storagePath]);
    sendError(res, 503, 'AIRCRAFT_MEDIA_RECORD_FAILED', 'The aircraft media record could not be saved.', req.requestId);
    return;
  }
  const { data: signed } = await client.storage.from(bucket).createSignedUrl(storagePath, 900);
  sendSuccess(res, 201, { media: { ...media, signed_url: signed?.signedUrl || null } }, req.requestId);
});

operatorRouter.post('/fleet/aircraft/:id/media/tour', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_FLEET')) { sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot manage aircraft showcase media.', req.requestId); return; }
  let parsed: URL;
  try { parsed = new URL(String(req.body?.external_url || '').trim()); } catch { sendError(res, 400, 'VIRTUAL_TOUR_URL_INVALID', 'Enter a valid HTTPS virtual-tour URL.', req.requestId); return; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) { sendError(res, 400, 'VIRTUAL_TOUR_URL_INVALID', 'Virtual tours must use a public HTTPS URL without embedded credentials.', req.requestId); return; }
  const client = getSupabaseAdmin();
  if (!client) { sendError(res, 503, 'AIRCRAFT_MEDIA_UNAVAILABLE', 'Aircraft media service is unavailable.', req.requestId); return; }
  const { data: aircraft, error: aircraftError } = await client.from('aircraft')
    .select('id,uuid').eq('id', req.params.id).eq('organisation_id', auth.organisationId).maybeSingle();
  if (aircraftError || !aircraft) { sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft was not found in your operator fleet.', req.requestId); return; }
  const url = parsed.toString();
  const { data: media, error } = await client.from('operator_aircraft_media').insert({
    organisation_id: auth.organisationId, aircraft_id: aircraft.id, aircraft_uuid: aircraft.uuid,
    media_type: 'VIRTUAL_TOUR', storage_bucket: 'occ-aircraft-media', storage_path: null,
    external_url: url, mime_type: 'text/uri-list', file_name: parsed.hostname,
    file_size_bytes: 1, content_sha256: crypto.createHash('sha256').update(url).digest('hex'),
    review_status: 'SUBMITTED', created_by: auth.userId, title: String(req.body?.title || 'Virtual cabin tour').slice(0,120),
    caption: String(req.body?.caption || '').slice(0,500) || null,
    metadata: { media_role: 'VIRTUAL_TOUR_URL', submitted_by: auth.userId, declaration: 'OPERATOR_SUBMITTED_NOT_INDEPENDENTLY_CERTIFIED' },
  }).select('id,media_type,file_name,review_status,created_at,title,caption,metadata,external_url').single();
  if (error || !media) { sendError(res, 503, 'AIRCRAFT_MEDIA_RECORD_FAILED', 'The virtual-tour link could not be saved.', req.requestId); return; }
  sendSuccess(res, 201, { media }, req.requestId);
});


// Personnel (§5.5)
operatorRouter.get('/personnel', (req: AuthenticatedRequest, res) => {
  const items = store.personnel
    .filter((p) => p.organisation_id === req.auth!.organisationId)
    .map((p) => ({
      ...p,
      credential_readiness: 'NOT_ASSESSED',
      credential_summary: 'Operator-submitted information. 15D Wings™ records these details for flight coordination and does not independently certify crew credentials.',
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

operatorRouter.post('/personnel', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'MANAGE_PERSONNEL')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot register personnel.', req.requestId);
    return;
  }
  const fullName = String(req.body?.full_name || '').trim();
  const licenceNumber = String(req.body?.licence_number || '').trim() || null;
  const role = String(req.body?.role || '');
  const allowedRoles = ['PIC_CAPTAIN', 'FIRST_OFFICER', 'DISPATCHER', 'CERTIFYING_ENGINEER', 'CABIN_SAFETY'];
  if (!fullName || fullName.length > 160 || !allowedRoles.includes(role) || (licenceNumber && licenceNumber.length > 100)) {
    sendError(res, 400, 'INVALID_PERSONNEL_INPUT', 'Enter a crew member name and role. Licence number is optional.', req.requestId);
    return;
  }
  const now = new Date().toISOString();
  const person = {
    id: `prs_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    submitted_by: auth.userId,
    full_name: fullName,
    role: role as 'PIC_CAPTAIN' | 'FIRST_OFFICER' | 'DISPATCHER' | 'CERTIFYING_ENGINEER' | 'CABIN_SAFETY',
    licence_number: licenceNumber,
    issuing_authority: null,
    qualifications: [],
    medical_valid_until: null,
    status: 'SUBMITTED' as const,
    documents: [],
    updated_at: now,
  };
  store.personnel.push(person);
  try {
    await persistStoreNow();
  } catch (error) {
    store.personnel.pop();
    sendError(res, 503, 'CREW_SUBMISSION_PERSISTENCE_FAILED', 'Crew details could not be securely recorded. Please retry.', req.requestId);
    return;
  }
  createAuditEvent({
    request_id: req.requestId || 'req_crew_submission',
    correlation_id: `CREW-${person.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: person.id,
    event_type: 'OPERATOR_CREW_DETAILS_SUBMITTED',
    previous_state: 'NOT_RECORDED',
    resulting_state: 'OPERATOR_SUBMITTED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });
  sendSuccess(res, 201, {
    ...person,
    credential_readiness: 'NOT_ASSESSED',
    credential_summary: 'Operator-submitted information. Not independently verified by 15D Wings™.',
  }, req.requestId);
});

// ============================================================================
// 4.1 OPERATOR ACADEMY — SERVER-GRADED, ORM-LINKED ASSESSMENT
// ============================================================================
const OPERATOR_ACADEMY_ASSESSMENT_VERSION = '15D-OPERATOR-ACADEMY-2026.1';
const OPERATOR_ACADEMY_PASS_SCORE = 80;
const OPERATOR_ACADEMY_QUESTIONS = [
  { id: 'funded-invitation', q: 'What does a funded mission invitation mean?', options: ['The aircraft is already cleared to depart.', 'The applicable mission funding requirement has been satisfied before the operator invitation.', 'Every extra expense is automatically approved.'], correct: 1, explain: 'Funding establishes the commercial foundation. It does not replace readiness, permits or operational approval.' },
  { id: 'payout-security', q: 'Does 100% payout security mean the entire payout is immediately withdrawable?', options: ['Yes, always.', 'No. Release follows the applicable milestones and conditions.', 'Only if the operator is primary in ORM.'], correct: 1, explain: 'Secured allocation and withdrawable balance are separate financial states.' },
  { id: 'sub72-workflow', q: 'What is the key difference between a Standard and Sub-72 mission?', options: ['Sub-72 removes technical checks.', 'Sub-72 uses the same core workflow with a compressed timeline.', 'Sub-72 is always an empty leg.'], correct: 1, explain: 'Urgency compresses the clock; it does not waive readiness gates.' },
  { id: 'technical-hard-stop', q: 'A mission-intelligence check identifies a mission-critical maintenance incompatibility. What should happen?', options: ['Proceed and upload a permit later.', 'Treat it as a hard stop for that aircraft and consider a suitable alternative.', 'Ignore it if the client has paid.'], correct: 1, explain: 'Funding cannot make an aircraft technically suitable.' },
  { id: 'orm-rotation', q: 'Can an operator be primary for one mission and secondary or shadow for another?', options: ['Yes. ORM roles are mission-specific and rotate.', 'No. Primary status is permanent.', 'Only after changing organisation.'], correct: 0, explain: 'There is no permanent primary position.' },
  { id: 'sky-party', q: 'What does Sky Party permit?', options: ['Unrestricted party behaviour.', 'A curated social-networking experience subject to aircraft, crew and safety rules.', 'An exemption from operator policies.'], correct: 1, explain: 'It is a name for a controlled social experience, not a safety exemption.' },
] as const;


const OPERATOR_SLE_BUCKET = 'operator-sle-private';
const OPERATOR_SLE_INTERNAL_EMAILS = ['ops@15dwings.com.ng', 'icc@15dwings.com.ng'];

function escapeSleHtml(value: string): string {
  return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderSleMarkdown(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (inList) { output.push('</ul>'); inList = false; }
      continue;
    }
    if (line.startsWith('# ')) {
      if (inList) { output.push('</ul>'); inList = false; }
      output.push('<h1>' + escapeSleHtml(line.slice(2)) + '</h1>');
    } else if (line.startsWith('## ')) {
      if (inList) { output.push('</ul>'); inList = false; }
      output.push('<h2>' + escapeSleHtml(line.slice(3)) + '</h2>');
    } else if (line.startsWith('**') && line.endsWith('**')) {
      output.push('<p><strong>' + escapeSleHtml(line.slice(2, -2)) + '</strong></p>');
    } else if (line.startsWith('- ')) {
      if (!inList) { output.push('<ul>'); inList = true; }
      output.push('<li>' + escapeSleHtml(line.slice(2)).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>') + '</li>');
    } else {
      if (inList) { output.push('</ul>'); inList = false; }
      output.push('<p>' + escapeSleHtml(line).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>') + '</p>');
    }
  }
  if (inList) output.push('</ul>');
  return output.join('\n');
}

function signedSleHtml(params: {
  organisationName: string; operatorCode: string; version: string; terms: string;
  signerName: string; signerTitle: string; signerEmail: string; acceptedAt: string;
  signatureDataUrl: string;
}): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>15D Wings Operator SLE</title><style>' +
  '@page{size:A4;margin:18mm}body{font-family:Arial,sans-serif;color:#172033;line-height:1.62;font-size:11pt;max-width:900px;margin:32px auto;padding:0 24px}' +
  'h1{font-size:22pt;line-height:1.25;color:#0b1424}h2{font-size:14pt;margin:26px 0 8px;color:#145fc2;border-bottom:1px solid #dbe4ef;padding-bottom:6px}' +
  'p{margin:8px 0}li{margin:5px 0}ul{padding-left:22px}.meta{background:#f5f8fc;border:1px solid #dbe4ef;border-radius:10px;padding:14px;margin:18px 0}' +
  '.signature{margin-top:28px;padding-top:20px;border-top:1px solid #ccd5e0}.signature img{max-width:280px;max-height:110px;object-fit:contain;display:block;margin:10px 0}.foot{margin-top:30px;font-size:9pt;color:#64748b}</style></head><body>' +
  '<div style="font-size:10pt;letter-spacing:2px;color:#1877F2;font-weight:bold">15D WINGS™ · ARCHITECTS OF CERTAINTY</div>' +
  renderSleMarkdown(params.terms) +
  '<div class="meta"><strong>Operator:</strong> ' + escapeSleHtml(params.organisationName) +
  '<br><strong>ORM reference:</strong> ' + escapeSleHtml(params.operatorCode) +
  '<br><strong>Agreement version:</strong> ' + escapeSleHtml(params.version) +
  '<br><strong>Agreement accepted:</strong> ' + escapeSleHtml(params.acceptedAt) + '</div>' +
  '<div class="signature"><h2>Electronic acceptance and signature</h2><p><strong>Signatory:</strong> ' + escapeSleHtml(params.signerName) +
  '</p><p><strong>Title / capacity:</strong> ' + escapeSleHtml(params.signerTitle) + '</p><p><strong>Email:</strong> ' + escapeSleHtml(params.signerEmail) +
  '</p><img src="' + params.signatureDataUrl + '" alt="Operator electronic signature"><p>Signed electronically on ' + escapeSleHtml(params.acceptedAt) +
  '. The signature image and immutable acceptance metadata are retained in the private 15D Wings agreement record.</p></div>' +
  '<div class="foot">This electronic agreement copy is issued by 15D Wings™. Retain it with your operator records. A printed or PDF copy may be produced using your browser Print / Save as PDF function.</div></body></html>';
}

operatorRouter.get('/sle', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!auth.ormOperatorUuid) {
    sendError(res, 409, 'ORM_OPERATOR_LINK_REQUIRED', 'A permanent ORM operator identity must be linked before the SLE can be signed.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'SLE_UNAVAILABLE', 'The operator SLE service is unavailable. Please retry.', req.requestId);
    return;
  }
  const [{ data: org, error: orgError }, { data: version, error: versionError }] = await Promise.all([
    client.from('organisations').select('id,legal_name,orm_operator_id').eq('id', auth.organisationId).maybeSingle(),
    client.from('operator_sle_versions').select('version,title,terms_markdown,terms_sha256,effective_at').eq('status', 'ACTIVE').order('effective_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (orgError || versionError || !org || !version || org.orm_operator_id !== auth.ormOperatorUuid) {
    sendError(res, 503, 'SLE_UNAVAILABLE', 'The active SLE version or organisation identity could not be verified.', req.requestId);
    return;
  }
  const { data: acceptance, error: acceptanceError } = await client.from('operator_sle_acceptances')
    .select('id,signer_name,signer_title,signer_email,notification_cc,agreement_version,agreement_sha256,signature_method,accepted_at,signed_document_storage_path')
    .eq('operator_id', auth.ormOperatorUuid).eq('agreement_version', version.version).eq('status', 'ACCEPTED').maybeSingle();
  if (acceptanceError) {
    sendError(res, 503, 'SLE_UNAVAILABLE', 'Your SLE acceptance status could not be loaded.', req.requestId);
    return;
  }
  let delivery: { mail_dispatched: boolean; mail_error: string | null } | null = null;
  if (acceptance) {
    const { data: deliveryEvent } = await client.from('operator_sle_delivery_events')
      .select('mail_dispatched,mail_error').eq('acceptance_id', acceptance.id)
      .order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (deliveryEvent) delivery = { mail_dispatched: Boolean(deliveryEvent.mail_dispatched), mail_error: deliveryEvent.mail_error ? String(deliveryEvent.mail_error) : null };
  }
  let signedDocumentUrl: string | null = null;
  if (acceptance && acceptance.signed_document_storage_path) {
    const { data: signed } = await client.storage.from(OPERATOR_SLE_BUCKET)
      .createSignedUrl(acceptance.signed_document_storage_path, 3600, { download: '15D-Wings-Operator-SLE-' + version.version + '.html' });
    signedDocumentUrl = signed?.signedUrl || null;
  }
  const user = store.users.find((item) => item.id === auth.userId);
  sendSuccess(res, 200, {
    organisation_name: org.legal_name, operator_uuid: auth.ormOperatorUuid,
    version: version.version, title: version.title, terms_markdown: version.terms_markdown,
    terms_sha256: version.terms_sha256, effective_at: version.effective_at,
    required: !acceptance,
    acceptance: acceptance ? {
      id: acceptance.id, signer_name: acceptance.signer_name, signer_title: acceptance.signer_title,
      signer_email: acceptance.signer_email, notification_cc: acceptance.notification_cc || [],
      agreement_version: acceptance.agreement_version, agreement_sha256: acceptance.agreement_sha256,
      signature_method: acceptance.signature_method, accepted_at: acceptance.accepted_at,
      mail_dispatched: Boolean(delivery?.mail_dispatched), mail_error: delivery?.mail_error || null,
      signed_document_url: signedDocumentUrl,
    } : null,
    current_user_name: user?.full_name || '', current_user_email: user?.email || '',
  }, req.requestId);
});

operatorRouter.post('/sle/accept', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!auth.ormOperatorUuid) {
    sendError(res, 409, 'ORM_OPERATOR_LINK_REQUIRED', 'A permanent ORM operator identity must be linked before the SLE can be signed.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'SLE_UNAVAILABLE', 'The operator SLE service is unavailable. Please retry.', req.requestId);
    return;
  }
  const signerName = String(req.body?.signer_name || '').trim().slice(0, 160);
  const signerTitle = String(req.body?.signer_title || '').trim().slice(0, 120);
  const acceptanceConfirmed = req.body?.acceptance_confirmed === true;
  const signatureMethod = String(req.body?.signature_method || '').toUpperCase();
  const signatureDataUrl = String(req.body?.signature_data_url || '');
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotency_key || '').trim();
  const rawCc = Array.isArray(req.body?.notification_cc) ? req.body.notification_cc : String(req.body?.notification_cc || '').split(',');
  const ccEmails: string[] = Array.from(new Set<string>(rawCc.map((v: unknown): string => String(v || '').trim().toLowerCase()).filter((v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)))).slice(0, 5);
  if (!signerName || !signerTitle || !acceptanceConfirmed || !['DRAWN','UPLOADED'].includes(signatureMethod) || idempotencyKey.length < 12 || idempotencyKey.length > 128) {
    sendError(res, 422, 'SLE_ACCEPTANCE_INCOMPLETE', 'Enter the authorised signatory details, confirm acceptance, provide a signature and submit a valid request reference.', req.requestId);
    return;
  }
  const match = signatureDataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) {
    sendError(res, 422, 'SLE_SIGNATURE_INVALID', 'Draw a signature or upload a PNG, JPG or WEBP signature image.', req.requestId);
    return;
  }
  const signatureMime = match[1];
  const signatureBytes = Buffer.from(match[2], 'base64');
  if (signatureBytes.length < 100 || signatureBytes.length > 1 * 1024 * 1024) {
    sendError(res, 413, 'SLE_SIGNATURE_SIZE_INVALID', 'Signature image must be smaller than 3 MB.', req.requestId);
    return;
  }
  const isPng = signatureMime === 'image/png' && signatureBytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const isJpeg = signatureMime === 'image/jpeg' && signatureBytes[0] === 0xff && signatureBytes[1] === 0xd8 && signatureBytes[2] === 0xff;
  const isWebp = signatureMime === 'image/webp' && signatureBytes.subarray(0, 4).toString() === 'RIFF' && signatureBytes.subarray(8, 12).toString() === 'WEBP';
  if (!(isPng || isJpeg || isWebp)) {
    sendError(res, 422, 'SLE_SIGNATURE_INVALID', 'The uploaded signature does not match its declared image format.', req.requestId);
    return;
  }

  const [{ data: org, error: orgError }, { data: version, error: versionError }, { data: membership, error: membershipError }] = await Promise.all([
    client.from('organisations').select('id,legal_name,orm_operator_id').eq('id', auth.organisationId).maybeSingle(),
    client.from('operator_sle_versions').select('version,title,terms_markdown,terms_sha256').eq('status', 'ACTIVE').order('effective_at', { ascending: false }).limit(1).maybeSingle(),
    client.from('organisation_memberships').select('role,status').eq('organisation_id', auth.organisationId).eq('user_id', auth.userId).eq('status', 'ACTIVE').maybeSingle(),
  ]);
  if (orgError || versionError || membershipError || !org || !version || !membership || org.orm_operator_id !== auth.ormOperatorUuid) {
    sendError(res, 409, 'SLE_SIGNATORY_NOT_VERIFIED', 'The organisation, active SLE version or signatory membership could not be verified.', req.requestId);
    return;
  }
  if (!['ORG_OWNER','ADMIN'].includes(String(membership.role))) {
    sendError(res, 403, 'SLE_SIGNATORY_NOT_AUTHORISED', 'Only an organisation owner or administrator may sign the operator SLE. Ask your authorised company signatory to complete it.', req.requestId);
    return;
  }
  const user = store.users.find((item) => item.id === auth.userId);
  const signerEmail = String(user?.email || '').trim().toLowerCase();
  if (!signerEmail) {
    sendError(res, 403, 'SLE_SIGNATORY_EMAIL_UNAVAILABLE', 'The authenticated signatory email could not be verified.', req.requestId);
    return;
  }
  const { data: existing, error: existingError } = await client.from('operator_sle_acceptances')
    .select('id,accepted_at,signed_document_storage_path')
    .eq('operator_id', auth.ormOperatorUuid).eq('agreement_version', version.version).eq('status', 'ACCEPTED').maybeSingle();
  if (existingError) {
    sendError(res, 503, 'SLE_STATUS_UNAVAILABLE', 'Existing SLE acceptance could not be checked.', req.requestId);
    return;
  }
  if (existing) {
    const { data: signed } = await client.storage.from(OPERATOR_SLE_BUCKET)
      .createSignedUrl(existing.signed_document_storage_path, 3600, { download: '15D-Wings-Operator-SLE-' + version.version + '.html' });
    sendSuccess(res, 200, { status: 'ALREADY_ACCEPTED', accepted_at: existing.accepted_at, signed_document_url: signed?.signedUrl || null }, req.requestId);
    return;
  }
  const acceptedAt = new Date().toISOString();
  const agreementId = crypto.randomUUID();
  const extension = signatureMime === 'image/jpeg' ? 'jpg' : signatureMime === 'image/webp' ? 'webp' : 'png';
  const signaturePath = auth.organisationId + '/' + auth.ormOperatorUuid + '/' + version.version + '/' + agreementId + '/signature.' + extension;
  const signatureSha = crypto.createHash('sha256').update(signatureBytes).digest('hex');
  const signatureUpload = await client.storage.from(OPERATOR_SLE_BUCKET).upload(signaturePath, signatureBytes, { contentType: signatureMime, upsert: false });
  if (signatureUpload.error) {
    sendError(res, 503, 'SLE_SIGNATURE_STORAGE_FAILED', 'The signature could not be securely stored. The agreement has not been accepted.', req.requestId);
    return;
  }
  const signedHtml = signedSleHtml({
    organisationName: org.legal_name, operatorCode: auth.ormOperatorCode || auth.ormOperatorUuid, version: version.version,
    terms: version.terms_markdown, signerName, signerTitle, signerEmail, acceptedAt, signatureDataUrl,
  });
  const signedHtmlBytes = Buffer.from(signedHtml, 'utf8');
  const signedHtmlPath = auth.organisationId + '/' + auth.ormOperatorUuid + '/' + version.version + '/' + agreementId + '/signed-agreement.html';
  const htmlSha = crypto.createHash('sha256').update(signedHtmlBytes).digest('hex');
  const documentUpload = await client.storage.from(OPERATOR_SLE_BUCKET).upload(signedHtmlPath, signedHtmlBytes, { contentType: 'text/html', upsert: false });
  if (documentUpload.error) {
    await client.storage.from(OPERATOR_SLE_BUCKET).remove([signaturePath]);
    sendError(res, 503, 'SLE_DOCUMENT_STORAGE_FAILED', 'The signed agreement copy could not be securely stored. The agreement has not been accepted.', req.requestId);
    return;
  }
  const { data: acceptance, error: insertError } = await client.from('operator_sle_acceptances').insert({
    id: agreementId, operator_id: auth.ormOperatorUuid, organisation_id: auth.organisationId,
    signed_by_user_id: auth.userId, signer_name: signerName, signer_title: signerTitle, signer_email: signerEmail,
    notification_cc: ccEmails, agreement_version: version.version, agreement_sha256: version.terms_sha256,
    signature_method: signatureMethod, signature_storage_path: signaturePath, signature_sha256: signatureSha,
    signed_document_storage_path: signedHtmlPath, signed_document_sha256: htmlSha, accepted_at: acceptedAt,
    ip_address: requestIp(req) || null, user_agent: String(req.headers['user-agent'] || '').slice(0, 1000),
    idempotency_key: idempotencyKey,
  }).select('id,accepted_at').single();
  if (insertError || !acceptance) {
    await client.storage.from(OPERATOR_SLE_BUCKET).remove([signaturePath, signedHtmlPath]);
    sendError(res, insertError?.code === '23505' ? 409 : 503, insertError?.code === '23505' ? 'SLE_ALREADY_ACCEPTED' : 'SLE_ACCEPTANCE_FAILED', insertError?.code === '23505' ? 'An SLE acceptance already exists for this operator and version.' : 'The signed agreement could not be recorded. No acceptance has been assumed.', req.requestId);
    return;
  }

  const ccRecipients = [...new Set([...OPERATOR_SLE_INTERNAL_EMAILS, ...ccEmails].filter((email) => email !== signerEmail))];
  const mail = await dispatchGasEmail({
    to: signerEmail, cc: ccRecipients,
    subject: '15D Wings™ Operator SLE signed — ' + org.legal_name + ' — ' + version.version,
    text: 'The 15D Wings™ Operator Service Level Engagement has been signed by ' + signerName + ' (' + signerTitle + ') for ' + org.legal_name + '. The signed agreement is attached as an HTML document. Retain it with your company records. Contact ops@15dwings.com.ng or icc@15dwings.com.ng for assistance.',
    html: '<p>Hello ' + escapeSleHtml(signerName) + ',</p><p>Your signed 15D Wings™ Operator SLE for <strong>' + escapeSleHtml(org.legal_name) + '</strong> has been recorded.</p><p>The signed agreement is attached. The same copy is available in your authenticated Compliance section.</p><p>Operations: ops@15dwings.com.ng<br>ICC support: icc@15dwings.com.ng</p>',
    template: 'OPERATOR_SLE_SIGNED',
    metadata: { request_id: 'sle_' + agreementId.replace(/-/g, ''), organisation_id: auth.organisationId, agreement_version: version.version },
    attachments: [{ filename: '15D-Wings-Operator-SLE-' + version.version + '.html', mime_type: 'text/html', content_base64: signedHtmlBytes.toString('base64') }],
  });
  const deliveryError = mail.dispatched ? null : String(mail.reason || 'Mail dispatch not confirmed').slice(0, 500);
  const { error: deliveryRecordError } = await client.from('operator_sle_delivery_events').insert({
    acceptance_id: agreementId,
    mail_dispatched: mail.dispatched,
    mail_error: deliveryError,
    relay_reference: 'sle_' + agreementId.replace(/-/g, ''),
  });
  const { data: signed } = await client.storage.from(OPERATOR_SLE_BUCKET)
    .createSignedUrl(signedHtmlPath, 3600, { download: '15D-Wings-Operator-SLE-' + version.version + '.html' });
  sendSuccess(res, 201, {
    status: 'ACCEPTED', acceptance_id: agreementId, accepted_at: acceptedAt,
    signed_document_url: signed?.signedUrl || null, mail_dispatched: mail.dispatched,
    mail_notice: deliveryRecordError
      ? 'The signed agreement is recorded. Email delivery status could not be logged; please use the Compliance download if no copy arrives.'
      : mail.dispatched
        ? 'Signed SLE emailed to the signatory, nominated CC recipients and ICC.'
        : 'Agreement recorded; email dispatch was not confirmed: ' + (mail.reason || 'unknown mail error') + '. Download your signed copy from Compliance.',
  }, req.requestId);
});

operatorRouter.get('/academy/assessment', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!auth.ormOperatorUuid) {
    sendError(res, 409, 'ORM_OPERATOR_LINK_REQUIRED', 'A permanent ORM operator identity must be linked before Academy verification can be completed.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'ACADEMY_UNAVAILABLE', 'Operator Academy service is unavailable. Please retry.', req.requestId);
    return;
  }
  const [{ data: org, error: orgError }, { data: operator, error: operatorError }, { data: attempts, error: attemptsError }] = await Promise.all([
    client.from('organisations').select('orm_operator_id').eq('id', auth.organisationId).maybeSingle(),
    client.from('operators').select('academic_status,academic_score,academic_completed_at,academic_assessment_version,integrity_index,score_band').eq('id', auth.ormOperatorUuid).maybeSingle(),
    client.from('operator_academy_assessment_attempts').select('attempt_number,score,passed,created_at').eq('operator_id', auth.ormOperatorUuid).eq('assessment_version', OPERATOR_ACADEMY_ASSESSMENT_VERSION).order('attempt_number', { ascending: false }).limit(1),
  ]);
  if (orgError || operatorError || attemptsError) {
    sendError(res, 503, 'ACADEMY_UNAVAILABLE', 'Operator Academy status could not be loaded.', req.requestId);
    return;
  }
  if (!org || org.orm_operator_id !== auth.ormOperatorUuid || !operator) {
    sendError(res, 409, 'ORM_IDENTITY_LINK_MISMATCH', 'The organisation is not securely linked to its permanent ORM operator identity.', req.requestId);
    return;
  }
  const latestAttempt = attempts?.[0] || null;
  sendSuccess(res, 200, {
    assessment_version: OPERATOR_ACADEMY_ASSESSMENT_VERSION,
    pass_score: OPERATOR_ACADEMY_PASS_SCORE,
    required: operator.academic_status !== 'PASSED',
    status: operator.academic_status || 'NOT_STARTED',
    academic_score: operator.academic_score,
    completed_at: operator.academic_completed_at,
    oii_score: operator.integrity_index,
    oii_band: operator.score_band,
    latest_attempt: latestAttempt,
    questions: OPERATOR_ACADEMY_QUESTIONS.map(({ id, q, options }) => ({ id, question: q, options })),
  }, req.requestId);
});

operatorRouter.post('/academy/assessment/submit', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!auth.ormOperatorUuid) {
    sendError(res, 409, 'ORM_OPERATOR_LINK_REQUIRED', 'A permanent ORM operator identity must be linked before Academy verification can be completed.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'ACADEMY_UNAVAILABLE', 'Operator Academy service is unavailable. Please retry.', req.requestId);
    return;
  }
  const answers = req.body?.answers;
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotency_key || '').trim();
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) || idempotencyKey.length < 12 || idempotencyKey.length > 128) {
    sendError(res, 400, 'INVALID_ACADEMY_SUBMISSION', 'Submit one answer for every question with a valid idempotency key.', req.requestId);
    return;
  }
  const answerIds = Object.keys(answers);
  const expectedIds = OPERATOR_ACADEMY_QUESTIONS.map((question) => question.id);
  if (answerIds.length !== expectedIds.length || expectedIds.some((id) => !Object.prototype.hasOwnProperty.call(answers, id))) {
    sendError(res, 422, 'ACADEMY_ANSWERS_INCOMPLETE', 'Answer every Academy assessment question before submitting.', req.requestId);
    return;
  }
  const submittedAnswers: Array<{ question_id: string; selected_option_index: number }> = [];
  let correctCount = 0;
  for (const question of OPERATOR_ACADEMY_QUESTIONS) {
    const selected = answers[question.id];
    if (!Number.isInteger(selected) || selected < 0 || selected >= question.options.length) {
      sendError(res, 422, 'ACADEMY_ANSWER_INVALID', 'One or more selected answers are invalid.', req.requestId);
      return;
    }
    submittedAnswers.push({ question_id: question.id, selected_option_index: selected });
    if (selected === question.correct) correctCount += 1;
  }
  const questionCount = OPERATOR_ACADEMY_QUESTIONS.length;
  const score = Math.round((correctCount * 100) / questionCount);
  const passed = score >= OPERATOR_ACADEMY_PASS_SCORE;
  const { data, error } = await client.rpc('record_operator_academy_assessment_attempt', {
    p_operator_id: auth.ormOperatorUuid,
    p_organisation_id: auth.organisationId,
    p_user_id: auth.userId,
    p_assessment_version: OPERATOR_ACADEMY_ASSESSMENT_VERSION,
    p_question_count: questionCount,
    p_correct_answers: correctCount,
    p_score: score,
    p_passed: passed,
    p_answers: submittedAnswers,
    p_idempotency_key: idempotencyKey,
  });
  if (error) {
    console.error('[15D OCC] Academy assessment submission failed.', { code: error.code, message: error.message.slice(0, 200) });
    sendError(res, 503, 'ACADEMY_SUBMISSION_FAILED', 'Your assessment could not be recorded. No completion has been assumed. Please retry.', req.requestId);
    return;
  }
  const result = data as Record<string, unknown>;
  const alreadyPassed = result.status === 'ALREADY_PASSED';
  sendSuccess(res, 200, {
    ...result,
    passed: alreadyPassed || Boolean(result.passed),
    feedback: OPERATOR_ACADEMY_QUESTIONS.map((question) => {
      const selected = answers[question.id] as number;
      return {
        question_id: question.id,
        selected_option_index: selected,
        correct_option_index: question.correct,
        correct: selected === question.correct,
        explanation: question.explain,
      };
    }),
  }, req.requestId);
});

// ============================================================================
// 4. OII & ORM ELIGIBILITY (§6–§7.1)
// ============================================================================

operatorRouter.get('/integrity', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const events = store.integrityEvents.filter((e) => e.organisation_id === auth.organisationId);
  const disputes = store.integrityDisputes.filter((d) => d.organisation_id === auth.organisationId);
  try {
    const state = await withAuthoritativeOperatorOii(auth, computeReadinessAndEligibility(auth.organisationId));
    const operatorUuid = auth.ormOperatorUuid || null;
    let academic: Record<string, unknown> = {};
    if (operatorUuid) {
      const client = getSupabaseAdmin();
      const { data, error } = await client!.from('operators')
        .select('academic_score,academic_status,academic_completed_at,academic_assessment_version')
        .eq('id', operatorUuid).maybeSingle();
      if (error || !data) throw new Error('Academy standing could not be loaded.');
      academic = {
        academic_score: data.academic_score,
        academic_status: data.academic_status,
        academic_completed_at: data.academic_completed_at,
        academic_assessment_version: data.academic_assessment_version,
      };
    }
    sendSuccess(res, 200, {
      ...state.oii_operator_summary,
      ...academic,
      orm_eligible: state.orm_eligible,
      events,
      disputes,
    }, req.requestId);
  } catch (error) {
    sendError(res, 503, 'OPERATOR_STANDING_UNAVAILABLE', error instanceof Error ? error.message : 'Operator standing is temporarily unavailable.', req.requestId);
  }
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

operatorRouter.get('/eligibility', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  try {
    const state = await withAuthoritativeOperatorOii(auth, computeReadinessAndEligibility(auth.organisationId));
    sendSuccess(res, 200, {
      orm_eligible: state.orm_eligible,
      eligibility_status: state.orm_eligibility_status,
      last_evaluated_at: state.oii_operator_summary.last_evaluated_at,
      requirements: state.requirements,
      note: state.orm_eligibility_note,
      restrictions: state.restrictions,
    }, req.requestId);
  } catch (error) {
    sendError(res, 503, 'OPERATOR_ELIGIBILITY_UNAVAILABLE', error instanceof Error ? error.message : 'Operator eligibility is temporarily unavailable.', req.requestId);
  }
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

  const msn = store.missions.find(
    (m) => m.id === req.params.offer_id && m.organisation_id === auth.organisationId,
  );
  if (!msn) {
    sendError(res, 404, 'OFFER_NOT_FOUND', 'Mission offer not found.', req.requestId);
    return;
  }
  if (new Date(msn.response_deadline).getTime() < Date.now()) {
    sendError(res, 422, 'RESPONSE_WINDOW_CLOSED', 'Offer deadline has passed.', req.requestId);
    return;
  }
  const aircraftId = String(req.body?.aircraft_id || '');
  const ac = store.aircraft.find(
    (a) => a.id === aircraftId && a.organisation_id === auth.organisationId,
  );
  if (!ac || ac.authorisation_status !== 'VERIFIED' || ac.maintenance_status !== 'MAINTENANCE_READY') {
    sendError(res, 422, 'AIRCRAFT_NOT_ELIGIBLE', 'Selected aircraft must be VERIFIED and MAINTENANCE_READY.', req.requestId);
    return;
  }

  const quotedAmount = Number(req.body?.quoted_amount || msn.disclosed_commercial_amount).toFixed(2);
  const quoteValue = Number(quotedAmount);
  const quoteCurrency = String(req.body?.currency || msn.currency || '').trim().toUpperCase();
  if (!Number.isFinite(quoteValue) || quoteValue <= 0 || !/^[A-Z]{3}$/.test(quoteCurrency)) {
    sendError(res, 422, 'INVALID_QUOTE_VALUE', 'Enter a valid positive quotation and three-letter currency code.', req.requestId);
    return;
  }
  if (!auth.ormOperatorCode) {
    sendError(res, 403, 'ORM_IDENTITY_REQUIRED', 'Your organisation must be linked to an ORM operator identity before submitting a mission quote.', req.requestId);
    return;
  }
  const db = getSupabaseAdmin();
  if (!db) {
    sendError(res, 503, 'ORM_QUOTE_STORE_UNAVAILABLE', 'The authoritative ORM quote store is unavailable. The quotation has not been accepted.', req.requestId);
    return;
  }
  const { data: ormOperator, error: ormOperatorError } = await db.from('operators')
    .select('operator_id,company_name').eq('operator_id', auth.ormOperatorCode).maybeSingle();
  if (ormOperatorError || !ormOperator) {
    sendError(res, 403, 'ORM_OPERATOR_NOT_FOUND', 'The linked ORM operator record could not be verified.', req.requestId);
    return;
  }
  const estimatedAvailabilityAt = new Date(String(req.body?.estimated_availability_at || msn.operating_window_start));
  const quoteValidUntil = new Date(String(req.body?.valid_until || msn.response_deadline));
  if (!Number.isFinite(estimatedAvailabilityAt.getTime()) || !Number.isFinite(quoteValidUntil.getTime())) {
    sendError(res, 422, 'INVALID_QUOTE_VALIDITY', 'The aircraft availability and quotation validity times must be valid dates.', req.requestId);
    return;
  }
  const quoteRecord = {
    mission_id: msn.id,
    operator_id: auth.ormOperatorCode,
    operator_name: String(ormOperator.company_name || auth.fullName),
    aircraft_tail_number: ac.registration,
    aircraft_type: String((ac as any).model || (ac as any).aircraft_type || (ac as any).category || 'UNSPECIFIED'),
    quote_amount: quoteValue,
    quote_currency_code: quoteCurrency,
    estimated_availability_at: estimatedAvailabilityAt.toISOString(),
    valid_until: quoteValidUntil.toISOString(),
    notes: String(req.body?.notes || ''),
    status: 'SUBMITTED',
    selection_rank: null,
    is_selected: false,
    created_by: auth.userId,
    updated_at: new Date().toISOString(),
  };
  const { data: existingOrmQuote, error: existingOrmQuoteError } = await db.from('operator_quotes')
    .select('id').eq('mission_id', msn.id).eq('operator_id', auth.ormOperatorCode)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (existingOrmQuoteError) {
    sendError(res, 503, 'ORM_QUOTE_LOOKUP_FAILED', 'The existing ORM quotation could not be checked.', req.requestId);
    return;
  }
  const persistedQuote = existingOrmQuote?.id
    ? await db.from('operator_quotes').update(quoteRecord).eq('id', existingOrmQuote.id).select('id').single()
    : await db.from('operator_quotes').insert(quoteRecord).select('id').single();
  if (persistedQuote.error || !persistedQuote.data) {
    sendError(res, 422, 'ORM_QUOTE_PERSIST_FAILED', 'The quotation could not be recorded in the authoritative ORM matrix.', req.requestId, {
      reason: persistedQuote.error?.message || 'QUOTE_WRITE_FAILED',
    });
    return;
  }
  const { data: ormAllocation, error: ormAllocationError } = await db.rpc('refresh_mission_primary_operator_quote', {
    p_mission_id: msn.id,
  });
  if (ormAllocationError) {
    sendError(res, 503, 'ORM_MATRIX_REFRESH_FAILED', 'The quotation was recorded, but the ORM matrix could not be recalculated. Do not treat the aircraft as assigned.', req.requestId, {
      quote_id: persistedQuote.data.id,
      reason: ormAllocationError.message,
    });
    return;
  }

  const now = new Date().toISOString();
  const prev = msn.status;
  msn.quotes.push({
    version: msn.quotes.length + 1,
    currency: String(req.body?.currency || msn.currency),
    quoted_amount: quotedAmount,
    aircraft_id: ac.id,
    estimated_availability_at: String(req.body?.estimated_availability_at || msn.operating_window_start),
    valid_until: String(req.body?.valid_until || msn.response_deadline),
    notes: String(req.body?.notes || ''),
    submitted_by: auth.userId,
    submitted_at: now,
  });
  msn.status = 'QUOTED';
  if (ormAllocation?.selected === true && ormAllocation?.operator_id === auth.ormOperatorCode) msn.assigned_aircraft_id = ac.id;
  else delete msn.assigned_aircraft_id;
  msn.disclosed_commercial_amount = quotedAmount;
  msn.updated_at = now;
  msn.activity_log.unshift({
    id: `act_${crypto.randomUUID().slice(0, 6)}`,
    timestamp: now,
    event: `Quote v${msn.quotes.length} (${quotedAmount} ${msn.currency}) submitted for ${ac.registration}. Acknowledgement remains separate.`,
    actor: auth.fullName,
  });

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `MSN-${msn.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: msn.id,
    event_type: 'MISSION_QUOTE_SUBMITTED',
    previous_state: prev,
    resulting_state: 'QUOTED',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  await notifyOperatorByOrganisation({
    organisationId: auth.organisationId,
    title: `Mission Quote Submitted: ${msn.mission_reference}`,
    subject: `15D Wings™ OCC — Quote v${msn.quotes.length} Submitted (${msn.mission_reference})`,
    summaryLines: [
      `Quote v${msn.quotes.length} for mission ${msn.mission_reference} (${msn.departure_airport} → ${msn.arrival_airport}) has been logged with ${ac.registration}.`,
    ],
    details: [
      { label: 'Mission Reference', value: msn.mission_reference },
      { label: 'Route', value: `${msn.departure_airport} → ${msn.arrival_airport}` },
      { label: 'Aircraft', value: ac.registration },
      { label: 'Quoted Amount', value: `${quotedAmount} ${msn.currency}` },
      { label: 'Submitted By', value: auth.fullName },
    ],
    ctaLabel: 'Open Missions Desk',
    ctaPath: '/',
    template: 'MISSION_QUOTE_SUBMITTED',
    metadata: { mission_id: msn.id, mission_reference: msn.mission_reference },
  });

  const body = {
    success: true,
    data: { ...envelopeMission(msn, auth), orm_allocation: ormAllocation, orm_quote_id: persistedQuote.data.id },
    meta: { request_id: req.requestId!, timestamp: now },
  };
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

  const clientMissionDb = getSupabaseAdmin();
  if (!clientMissionDb) {
    sendError(res, 503, 'CLIENT_MISSION_AIRCRAFT_LINK_UNAVAILABLE', 'The client mission aircraft link could not be persisted. The engagement was not accepted.', req.requestId);
    return;
  }
  const { data: linkedMission, error: linkError } = await clientMissionDb.from('missions')
    .update({ operator_aircraft_uuid: ac.uuid, operator_aircraft: ac.registration, updated_at: new Date().toISOString() })
    .eq('id', msn.id).eq('operator_id', auth.organisationId)
    .select('id').maybeSingle();
  if (linkError || !linkedMission) {
    sendError(res, 409, 'CLIENT_MISSION_AIRCRAFT_LINK_FAILED', 'The client mission could not be linked to this aircraft UUID. No acceptance was recorded.', req.requestId);
    return;
  }

  const now = new Date().toISOString();
  const prev = msn.status;
  msn.assigned_aircraft_id = ac.id;
  msn.assigned_aircraft_uuid = ac.uuid;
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

// ORM aircraft availability heartbeat — separate from the operational location/readiness heartbeat below.
operatorRouter.get('/missions/orm-heartbeats', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'VIEW_ORGANISATION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot view mission availability heartbeats.', req.requestId);
    return;
  }
  if (!auth.ormOperatorCode) {
    sendError(res, 403, 'ORM_IDENTITY_REQUIRED', 'This organisation is not linked to an active ORM operator identity.', req.requestId);
    return;
  }
  const db = getSupabaseAdmin();
  if (!db) {
    sendError(res, 503, 'ORM_HEARTBEAT_STORE_UNAVAILABLE', 'Mission availability heartbeat storage is unavailable.', req.requestId);
    return;
  }
  const { data, error } = await db.rpc('occ_get_operator_mission_heartbeat_status', {
    p_operator_id: auth.ormOperatorCode,
  });
  if (error) {
    sendError(res, 503, 'ORM_HEARTBEAT_LOOKUP_FAILED', 'Mission availability status could not be loaded.', req.requestId, {
      reason: error.message,
    });
    return;
  }
  sendSuccess(res, 200, data || [], req.requestId);
});

operatorRouter.post('/missions/orm-heartbeats/:heartbeat_id/respond', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'ACKNOWLEDGE_MISSION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot acknowledge mission aircraft availability.', req.requestId);
    return;
  }
  if (!auth.ormOperatorCode) {
    sendError(res, 403, 'ORM_IDENTITY_REQUIRED', 'This organisation is not linked to an active ORM operator identity.', req.requestId);
    return;
  }
  const heartbeatId = String(req.params.heartbeat_id || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(heartbeatId)) {
    sendError(res, 400, 'INVALID_HEARTBEAT_ID', 'A valid server heartbeat ID is required.', req.requestId);
    return;
  }
  const response = String(req.body?.response || '').trim().toUpperCase();
  if (!['AVAILABLE', 'SOFT_HELD', 'COMMITTED_ELSEWHERE', 'UNAVAILABLE'].includes(response)) {
    sendError(res, 422, 'INVALID_AIRCRAFT_AVAILABILITY_STATE', 'Choose AVAILABLE, SOFT_HELD, COMMITTED_ELSEWHERE, or UNAVAILABLE.', req.requestId);
    return;
  }
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotency_key || '').trim();
  if (!idempotencyKey) {
    sendError(res, 400, 'IDEMPOTENCY_KEY_REQUIRED', 'An Idempotency-Key header is required for an availability response.', req.requestId);
    return;
  }
  const db = getSupabaseAdmin();
  if (!db) {
    sendError(res, 503, 'ORM_HEARTBEAT_STORE_UNAVAILABLE', 'Mission availability heartbeat storage is unavailable.', req.requestId);
    return;
  }
  const { data, error } = await db.rpc('occ_respond_to_mission_heartbeat', {
    p_operator_id: auth.ormOperatorCode,
    p_heartbeat_id: heartbeatId,
    p_response: response,
    p_idempotency_key: idempotencyKey,
    p_actor_user_id: auth.userId,
    p_actor_role: auth.role,
  });
  if (error) {
    const reason = error.message || 'HEARTBEAT_RESPONSE_REJECTED';
    const status = /NOT_OWNED|ORM_IDENTITY|SERVICE_ROLE/i.test(reason) ? 403
      : /EXPIRED|ALREADY_RESOLVED|NOT_ACTIVE|NOT_IN_ACTIVE_ORM_MATRIX|INVALID/i.test(reason) ? 422
        : 503;
    sendError(res, status, 'ORM_HEARTBEAT_RESPONSE_REJECTED', 'The server did not accept this aircraft availability response.', req.requestId, { reason });
    return;
  }
  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `MSN-${String((data as any)?.mission_id || heartbeatId)}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: heartbeatId,
    event_type: 'MISSION_AIRCRAFT_AVAILABILITY_RESPONSE',
    previous_state: 'AWAITING_RESPONSE',
    resulting_state: response,
    outcome: 'SUCCESS',
    failure_reason: null,
  });
  sendSuccess(res, 200, data, req.requestId);
});

operatorRouter.post('/missions/orm-heartbeats/:heartbeat_id/events', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'ACKNOWLEDGE_MISSION') || !auth.ormOperatorCode) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role or ORM identity cannot record mission alert events.', req.requestId);
    return;
  }
  const heartbeatId = String(req.params.heartbeat_id || '').trim();
  const eventType = String(req.body?.event_type || '').trim().toUpperCase();
  const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(heartbeatId) || !idempotencyKey) {
    sendError(res, 400, 'INVALID_ALERT_EVENT_REQUEST', 'A valid heartbeat ID and Idempotency-Key are required.', req.requestId);
    return;
  }
  const db = getSupabaseAdmin();
  if (!db) {
    sendError(res, 503, 'ORM_HEARTBEAT_STORE_UNAVAILABLE', 'Mission alert audit storage is unavailable.', req.requestId);
    return;
  }
  const { error } = await db.rpc('occ_record_mission_alert_event', {
    p_operator_id: auth.ormOperatorCode,
    p_heartbeat_id: heartbeatId,
    p_event_type: eventType,
    p_idempotency_key: idempotencyKey,
    p_payload: req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {},
    p_actor_user_id: auth.userId,
    p_actor_role: auth.role,
  });
  if (error) {
    sendError(res, 422, 'MISSION_ALERT_EVENT_REJECTED', 'The alert audit event could not be recorded.', req.requestId, { reason: error.message });
    return;
  }
  sendSuccess(res, 200, { recorded: true }, req.requestId);
});

operatorRouter.post('/missions/orm-heartbeats/push-subscriptions', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'ACKNOWLEDGE_MISSION') || !auth.ormOperatorCode) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role or ORM identity cannot register mission push notifications.', req.requestId);
    return;
  }
  const endpoint = String(req.body?.endpoint || '').trim();
  const p256dh = String(req.body?.p256dh || '').trim();
  const authKey = String(req.body?.auth || '').trim();
  if (!endpoint.startsWith('https://') || !p256dh || !authKey) {
    sendError(res, 422, 'INVALID_PUSH_SUBSCRIPTION', 'A valid Web Push endpoint and encryption keys are required.', req.requestId);
    return;
  }
  const db = getSupabaseAdmin();
  if (!db) {
    sendError(res, 503, 'PUSH_SUBSCRIPTION_STORE_UNAVAILABLE', 'Push subscription storage is unavailable.', req.requestId);
    return;
  }
  const { data, error } = await db.rpc('occ_register_operator_mission_push_subscription', {
    p_operator_id: auth.ormOperatorCode,
    p_occ_user_id: auth.userId,
    p_endpoint: endpoint,
    p_p256dh: p256dh,
    p_auth: authKey,
    p_user_agent: String(req.body?.user_agent || req.headers['user-agent'] || ''),
  });
  if (error) {
    sendError(res, 422, 'PUSH_SUBSCRIPTION_REJECTED', 'The browser notification subscription could not be registered.', req.requestId, { reason: error.message });
    return;
  }
  sendSuccess(res, 200, { subscription_id: data }, req.requestId);
});

operatorRouter.delete('/missions/orm-heartbeats/push-subscriptions', async (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'ACKNOWLEDGE_MISSION') || !auth.ormOperatorCode) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role or ORM identity cannot revoke mission push notifications.', req.requestId);
    return;
  }
  const endpoint = String(req.body?.endpoint || '').trim();
  const db = getSupabaseAdmin();
  if (!db || !endpoint) {
    sendError(res, 422, 'INVALID_PUSH_SUBSCRIPTION', 'A valid push endpoint is required.', req.requestId);
    return;
  }
  const { data, error } = await db.rpc('occ_revoke_operator_mission_push_subscription', {
    p_operator_id: auth.ormOperatorCode,
    p_occ_user_id: auth.userId,
    p_endpoint: endpoint,
  });
  if (error) {
    sendError(res, 503, 'PUSH_SUBSCRIPTION_REVOKE_FAILED', 'The browser notification subscription could not be revoked.', req.requestId, { reason: error.message });
    return;
  }
  sendSuccess(res, 200, { revoked: Boolean(data) }, req.requestId);
});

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

operatorRouter.get('/financial/kyc/status', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const kyc =
    store.kycApplications.find((k) => k.organisation_id === auth.organisationId) ||
    buildDefaultNotStartedKyc(auth.organisationId);
  sendSuccess(res, 200, envelopeKyc(kyc, auth), req.requestId);
});

operatorRouter.get('/financial/kyc/requirements', (req: AuthenticatedRequest, res) => {
  sendSuccess(
    res,
    200,
    {
      requirements: [
        'CAC / Corporate Registration Extract',
        'Registered Business Address Proof',
        'Directors & Identity Verification',
        'Beneficial Ownership (>=25%) & Control Structure',
        'Authorised Signatories & Board Resolution',
        'Source of Funds & Charter Revenue Profile',
      ],
    },
    req.requestId,
  );
});

operatorRouter.post('/financial/kyc/applications', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'KYC_PROVIDER_NOT_CONFIGURED', 'No verified corporate KYC provider adapter is configured. The application has not been submitted.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot create KYC applications.', req.requestId);
    return;
  }
  const kyc = getOrCreateDraftKyc(auth.organisationId);
  if (!kyc) {
    sendError(res, 404, 'KYC_NOT_FOUND', 'OFIC record not found.', req.requestId);
    return;
  }
  if (req.body?.source_of_funds) kyc.source_of_funds = String(req.body.source_of_funds);
  if (req.body?.jurisdiction_code) kyc.jurisdiction_code = String(req.body.jurisdiction_code);
  if (kyc.status === 'NOT_STARTED') kyc.status = 'DRAFT';
  kyc.updated_at = new Date().toISOString();
  sendSuccess(res, 200, envelopeKyc(kyc, auth), req.requestId);
});

operatorRouter.post('/financial/kyc/applications/:id/parties', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'KYC_PROVIDER_NOT_CONFIGURED', 'Corporate KYC is unavailable until a provider adapter is configured.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot modify KYC parties.', req.requestId);
    return;
  }
  const kyc = getOrCreateDraftKyc(auth.organisationId, String(req.params.id));
  if (!kyc) {
    sendError(res, 404, 'KYC_NOT_FOUND', 'KYC application not found.', req.requestId);
    return;
  }
  const partyType = String(req.body?.party_type || '');
  const dateOfBirth = String(req.body?.date_of_birth || '');
  const nationalityCode = String(req.body?.nationality_code || '').toUpperCase();
  const residenceCountryCode = String(req.body?.residence_country_code || '').toUpperCase();
  const ownershipPercentage = Number(req.body?.ownership_percentage);
  const controlBasis = String(req.body?.control_basis || '').trim();
  const party = {
    id: `pty_${crypto.randomUUID().slice(0, 6)}`,
    party_type: partyType as 'DIRECTOR' | 'BENEFICIAL_OWNER' | 'AUTHORISED_REPRESENTATIVE' | 'SIGNATORY',
    full_name: String(req.body?.full_name || '').trim(),
    date_of_birth: dateOfBirth,
    nationality_code: nationalityCode,
    residence_country_code: residenceCountryCode,
    ownership_percentage: ownershipPercentage,
    control_basis: controlBasis,
  };
  if (!['DIRECTOR','BENEFICIAL_OWNER','AUTHORISED_REPRESENTATIVE','SIGNATORY'].includes(partyType)
      || !party.full_name || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)
      || !/^[A-Z]{2}$/.test(nationalityCode) || !/^[A-Z]{2}$/.test(residenceCountryCode)
      || !Number.isFinite(ownershipPercentage) || ownershipPercentage < 0 || ownershipPercentage > 100
      || !controlBasis) {
    sendError(res, 400, 'INVALID_KYC_PARTY', 'Party type, full name, date of birth, nationality, residence country, ownership percentage and control basis must be supplied accurately.', req.requestId);
    return;
  }
  kyc.parties.push(party);
  kyc.updated_at = new Date().toISOString();
  sendSuccess(res, 201, envelopeKyc(kyc, auth), req.requestId);
});

operatorRouter.post('/financial/kyc/applications/:id/evidence', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'KYC_EVIDENCE_STORAGE_NOT_CONFIGURED', 'Private KYC evidence storage is not configured. No evidence reference was recorded.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit KYC evidence.', req.requestId);
    return;
  }
  const kyc = getOrCreateDraftKyc(auth.organisationId, String(req.params.id));
  if (!kyc) {
    sendError(res, 404, 'KYC_NOT_FOUND', 'KYC application not found.', req.requestId);
    return;
  }
  const evidenceReference = String(req.body?.evidence_ref || '').trim();
  if (!evidenceReference) { sendError(res, 400, 'KYC_EVIDENCE_REFERENCE_REQUIRED', 'Provide a durable private-storage evidence reference.'); return; }
  kyc.evidence_refs.push(evidenceReference);
  if (kyc.status === 'NOT_STARTED') kyc.status = 'DRAFT';
  kyc.updated_at = new Date().toISOString();
  sendSuccess(res, 200, envelopeKyc(kyc, auth), req.requestId);
});

operatorRouter.post('/financial/kyc/applications/:id/submit', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'KYC_PROVIDER_NOT_CONFIGURED', 'No verified corporate KYC provider adapter is configured. The application remains unsubmitted.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot submit KYC.', req.requestId);
    return;
  }
  const idemp = checkIdempotency(`kyc_sub:${auth.organisationId}:${req.params.id}`, req, res, req.requestId!);
  if (idemp.replayed) return;

  const kyc = getOrCreateDraftKyc(auth.organisationId, String(req.params.id));
  if (!kyc) {
    sendError(res, 404, 'KYC_NOT_FOUND', 'KYC application not found.', req.requestId);
    return;
  }
  const prev = kyc.status;
  const now = new Date().toISOString();
  if (req.body?.source_of_funds) kyc.source_of_funds = String(req.body.source_of_funds);
  if (req.body?.jurisdiction_code) kyc.jurisdiction_code = String(req.body.jurisdiction_code);
  kyc.status = 'PROVIDER_REVIEW';
  kyc.provider_reference = `SB-CORP-${Math.floor(1000000 + Math.random() * 8999999)}`;
  kyc.submitted_at = now;
  kyc.rejection_reason = null;
  kyc.updated_at = now;

  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `KYC-${kyc.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: kyc.id,
    event_type: 'OFIC_KYC_SUBMITTED_TO_PROVIDER',
    previous_state: prev,
    resulting_state: 'PROVIDER_REVIEW',
    outcome: 'SUCCESS',
    failure_reason: null,
  });

  const body = {
    success: true,
    data: envelopeKyc(kyc, auth),
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 200, body);
  res.status(200).json(body);
});

operatorRouter.post('/financial/compliance/refresh', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'KYC_PROVIDER_NOT_CONFIGURED', 'Provider compliance refresh is unavailable until a verified provider adapter is configured.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_KYC')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot trigger compliance refresh.', req.requestId);
    return;
  }
  const kyc = getOrCreateDraftKyc(auth.organisationId);
  if (!kyc) {
    sendError(res, 404, 'KYC_NOT_FOUND', 'KYC record not found.', req.requestId);
    return;
  }
  const prev = kyc.status;
  kyc.status = 'PROVIDER_REVIEW';
  kyc.updated_at = new Date().toISOString();
  createAuditEvent({
    request_id: req.requestId!,
    correlation_id: `KYC-REF-${kyc.id}`,
    actor_id: auth.userId,
    actor_role: auth.role,
    organisation_id: auth.organisationId,
    resource_id: kyc.id,
    event_type: 'FINANCIAL_COMPLIANCE_REFRESH_REQUESTED',
    previous_state: prev,
    resulting_state: 'PROVIDER_REVIEW',
    outcome: 'SUCCESS',
    failure_reason: null,
  });
  sendSuccess(res, 200, envelopeKyc(kyc, auth), req.requestId);
});

// Financial Products & DVA Applications (§12)
operatorRouter.get('/financial/accounts/products', (req: AuthenticatedRequest, res) => {
  sendSuccess(res, 200, store.financialProducts, req.requestId);
});

operatorRouter.get('/financial/dvas/applications', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const items = store.financialAccounts
    .filter((f) => f.organisation_id === auth.organisationId)
    .map((f) => envelopeDva(f, auth));
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/financial/dvas/applications', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'DVA_PROVIDER_NOT_CONFIGURED', 'No external virtual-account provider is configured. No DVA application was created.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'APPLY_FINANCIAL_ACCOUNT')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot apply for DVA accounts.', req.requestId);
    return;
  }
  const idemp = checkIdempotency(`dva:${auth.organisationId}`, req, res, req.requestId!);
  if (idemp.replayed) return;

  const kyc = store.kycApplications.find((k) => k.organisation_id === auth.organisationId);
  if (!kyc || kyc.status !== 'VERIFIED') {
    sendError(
      res,
      422,
      'KYC_GATE_BLOCKED',
      'OFIC Corporate KYC must be VERIFIED before applying for a virtual account.',
      req.requestId,
    );
    return;
  }

  const productId = String(req.body?.product_id || '');
  const product =
    store.financialProducts.find((p) => p.product_id === productId) ||
    store.financialProducts[0];

  const now = new Date().toISOString();
  const app = {
    id: `dva_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    kyc_application_id: kyc.id,
    financial_provider_id: product.financial_provider_id,
    provider_code: product.provider_code,
    provider_name: product.provider_name,
    account_kind: req.body?.account_kind || product.account_kind,
    currency_code: String(req.body?.currency_code || product.currency_code).toUpperCase(),
    network: String(req.body?.network || product.network),
    status: 'PROVIDER_REVIEW' as const,
    external_provider_ref: `PRV-APP-${Math.floor(10000 + Math.random() * 89999)}`,
    issued_account_number_masked: null,
    issued_bank_or_network: null,
    issued_at: null,
    rejection_reason: null,
    updated_at: now,
  };

  store.financialAccounts.push(app);
  const body = {
    success: true,
    data: envelopeDva(app, auth),
    meta: { request_id: req.requestId!, timestamp: now },
  };
  storeIdempotencyResponse(idemp.cacheKey, idemp.payloadHash, 201, body);
  res.status(201).json(body);
});

// Payout Destinations (§12.6)
operatorRouter.get('/financial/destinations', (req: AuthenticatedRequest, res) => {
  const auth = req.auth!;
  const items = store.payoutDestinations
    .filter((d) => d.organisation_id === auth.organisationId)
    .map((d) => envelopeDestination(d, auth));
  sendSuccess(res, 200, items, req.requestId);
});

operatorRouter.post('/financial/destinations', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'PAYOUT_DESTINATION_STORAGE_NOT_CONFIGURED', 'Secure provider-backed payout destination registration is not available. No bank or wallet details were stored.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'EDIT_PAYOUT_DESTINATION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot register payout destinations.', req.requestId);
    return;
  }
  const label = String(req.body?.label || '').trim();
  const rawIdentifier = String(req.body?.account_identifier || '').trim();
  const beneficiary = String(req.body?.beneficiary_name || '').trim();
  if (!label || !rawIdentifier || !beneficiary) {
    sendError(res, 400, 'INVALID_DESTINATION_INPUT', 'Label, account identifier, and beneficiary are required.', req.requestId);
    return;
  }
  const masked =
    rawIdentifier.length > 8
      ? `${rawIdentifier.slice(0, 4)} •••• ${rawIdentifier.slice(-4)}`
      : `•••• ${rawIdentifier.slice(-4)}`;

  const dest = {
    id: `dest_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: auth.organisationId,
    destination_type: req.body?.destination_type || 'BANK_ACCOUNT',
    label,
    provider_code: String(req.body?.provider_code || 'SWIFT_WIRE'),
    currency: String(req.body?.currency || 'USD').toUpperCase(),
    asset: String(req.body?.asset || 'USD').toUpperCase(),
    network: req.body?.network ? String(req.body.network) : 'SWIFT',
    account_identifier_masked: masked,
    beneficiary_name: beneficiary,
    status: 'UNVERIFIED' as const,
    rejection_reason: null,
    verified_at: null,
    updated_at: new Date().toISOString(),
  };
  store.payoutDestinations.push(dest);
  sendSuccess(res, 201, envelopeDestination(dest, auth), req.requestId);
});

operatorRouter.post('/financial/destinations/:id/verify', (req: AuthenticatedRequest, res) => {
  if (process.env.NODE_ENV === 'production') {
    sendError(res, 503, 'PAYOUT_DESTINATION_VERIFICATION_NOT_CONFIGURED', 'No provider verification adapter is configured. The destination was not marked verified.', req.requestId);
    return;
  }
  const auth = req.auth!;
  if (!hasPermission(auth, 'EDIT_PAYOUT_DESTINATION')) {
    sendError(res, 403, 'FORBIDDEN_ROLE_PERMISSION', 'Role cannot verify destinations.', req.requestId);
    return;
  }
  const dest = store.payoutDestinations.find(
    (d) => d.id === req.params.id && d.organisation_id === auth.organisationId,
  );
  if (!dest) {
    sendError(res, 404, 'DESTINATION_NOT_FOUND', 'Destination not found.', req.requestId);
    return;
  }
  dest.status = 'VERIFICATION_PENDING';
  dest.updated_at = new Date().toISOString();
  sendSuccess(res, 200, envelopeDestination(dest, auth), req.requestId);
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
    doc.authenticity_status = 'MANUALLY_REVIEWED';
    doc.rejection_reason = null;
    doc.updated_at = now;
    const latest = doc.versions[doc.versions.length - 1];
    if (latest) {
      latest.status = 'VERIFIED';
      latest.authenticity_status = 'MANUALLY_REVIEWED';
      latest.reviewer_decision_reason = 'Manually reviewed and approved by the 15D ICC Compliance Desk.';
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
    cdoc.authenticity_status = 'MANUALLY_REVIEWED';
    cdoc.rejection_reason = null;
    cdoc.updated_at = now;
    const latest = cdoc.versions[cdoc.versions.length - 1];
    if (latest) {
      latest.status = 'ACCEPTED';
      latest.authenticity_status = 'MANUALLY_REVIEWED';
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


// 15D Wings™ flight-assurance identity binding. A PIC decision is accepted only
// from a verified personnel record linked to the authenticated operator account.
operatorRouter.post('/personnel/:personnel_id/auth-link', async (req: AuthenticatedRequest, res) => {
  const auth=req.auth!;
  if(!hasPermission(auth,'MANAGE_PERSONNEL')) {
    sendError(res,403,'FORBIDDEN_ROLE_PERMISSION','Role cannot link operator accounts to flight personnel.',req.requestId); return;
  }
  const client=getSupabaseAdmin();
  if(!client) { sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId); return; }
  const operatorUserId=String(req.body?.operator_user_id||'').trim();
  if(!operatorUserId) { sendError(res,400,'OPERATOR_USER_REQUIRED','An operator account is required.',req.requestId); return; }
  const {data:person,error:personError}=await client.from('operator_personnel')
    .select('id,organisation_id,role,status,full_name').eq('id',req.params.personnel_id)
    .eq('organisation_id',auth.organisationId).maybeSingle();
  if(personError||!person||person.status!=='VERIFIED'||!['PIC_CAPTAIN','DISPATCHER'].includes(person.role)) {
    sendError(res,409,'VERIFIED_PIC_OR_DISPATCHER_REQUIRED','Only verified PIC or dispatcher personnel can be linked.',req.requestId); return;
  }
  const {data:membership,error:membershipError}=await client.from('organisation_memberships')
    .select('id').eq('user_id',operatorUserId).eq('organisation_id',auth.organisationId).eq('status','ACTIVE').maybeSingle();
  if(membershipError||!membership) {
    sendError(res,404,'ACTIVE_OPERATOR_MEMBERSHIP_REQUIRED','The selected user is not an active member of this operator organisation.',req.requestId); return;
  }
  const {data:existing,error:existingError}=await client.from('operator_personnel_auth_links')
    .select('id,status').eq('organisation_id',auth.organisationId).eq('operator_user_id',operatorUserId)
    .eq('personnel_id',person.id).maybeSingle();
  if(existingError) { sendError(res,503,'PERSONNEL_LINK_LOOKUP_FAILED','Personnel account link could not be loaded.',req.requestId); return; }
  if(existing?.status==='ACTIVE') { sendSuccess(res,200,{link:existing,replayed:true},req.requestId); return; }
  const {data:link,error}=await client.from('operator_personnel_auth_links').upsert({
    organisation_id:auth.organisationId,operator_user_id:operatorUserId,personnel_id:person.id,
    status:'ACTIVE',linked_by_user_id:auth.userId,revoked_at:null,
  },{onConflict:'organisation_id,operator_user_id,personnel_id'}).select('id,organisation_id,operator_user_id,personnel_id,status,created_at').single();
  if(error) { sendError(res,503,'PERSONNEL_LINK_CREATE_FAILED','Personnel account link could not be created.',req.requestId); return; }
  sendSuccess(res,201,{link,personnel_name:person.full_name},req.requestId);
});

operatorRouter.post('/missions/:mission_reference/flight-assurance/crew', async (req: AuthenticatedRequest, res) => {
  const auth=req.auth!;
  if(!hasPermission(auth,'MANAGE_PERSONNEL')) {
    sendError(res,403,'FORBIDDEN_ROLE_PERMISSION','Role cannot submit mission crew assurance.',req.requestId); return;
  }
  const client=getSupabaseAdmin();
  if(!client) { sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId); return; }
  const missionId=String(req.params.mission_reference||'').trim();
  const picPersonnelId=String(req.body?.pic_personnel_id||'').trim();
  const crewIds=Array.isArray(req.body?.crew_personnel_ids)?[...new Set(req.body.crew_personnel_ids.map((value:unknown)=>String(value).trim()).filter(Boolean))]:[];
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  if(!missionId||!picPersonnelId||!crewIds.includes(picPersonnelId)||crewIds.length===0||!evidenceReference) {
    sendError(res,400,'CREW_MANIFEST_INPUT_INVALID','Mission, PIC, crew roster and crew manifest evidence reference are required.',req.requestId); return;
  }
  const {data:mission,error:missionError}=await client.from('missions').select('id,operator_id').eq('id',missionId).maybeSingle();
  if(missionError||!mission||mission.operator_id!==auth.organisationId) {
    sendError(res,404,'MISSION_NOT_ASSIGNED_TO_OPERATOR','Mission is not assigned to this operator organisation.',req.requestId); return;
  }
  const {data:engagement,error:engagementError}=await client.from('operator_mission_engagements')
    .select('id,status').eq('mission_reference',missionId).eq('organisation_id',auth.organisationId).order('updated_at',{ascending:false}).limit(1).maybeSingle();
  if(engagementError||!engagement||engagement.status!=='ACCEPTED') {
    sendError(res,409,'ACCEPTED_OPERATOR_ENGAGEMENT_REQUIRED','Operator must accept the mission before submitting crew assurance.',req.requestId); return;
  }
  const {data:personnel,error:personnelError}=await client.from('operator_personnel')
    .select('id,role,status').eq('organisation_id',auth.organisationId).in('id',crewIds);
  if(personnelError||!personnel||personnel.length!==crewIds.length||personnel.some(person=>person.status!=='VERIFIED')) {
    sendError(res,409,'VERIFIED_CREW_REQUIRED','Every assigned crew member must be verified in the operator personnel register.',req.requestId); return;
  }
  const pic=personnel.find(person=>person.id===picPersonnelId);
  if(!pic||pic.role!=='PIC_CAPTAIN') {
    sendError(res,409,'VERIFIED_PIC_REQUIRED','The designated PIC must hold a verified PIC_CAPTAIN personnel record.',req.requestId); return;
  }
  const {data,error}=await client.rpc('record_mission_flight_assurance',{
    p_mission_id:missionId,p_operator_id:auth.organisationId,p_pillar:'CREW',
    p_assurance_status:'VERIFIED',p_evidence_type:'OPERATOR_CREW_MANIFEST',
    p_evidence_reference:evidenceReference,p_evidence_payload:{
      crew_personnel_ids:crewIds,pic_personnel_id:picPersonnelId,
      dispatcher_personnel_id:String(req.body?.dispatcher_personnel_id||'').trim()||null,
      notes:String(req.body?.notes||'').slice(0,1000),
    },
    p_source_channel:'OPERATOR_PORTAL',p_source_identity:auth.userId,
    p_actor_type:'OPERATOR',p_actor_id:auth.userId,p_operator_user_id:auth.userId,p_valid_until:null,
  });
  if(error) { sendError(res,409,'CREW_ASSURANCE_RECORD_FAILED','Crew assurance could not be recorded.',req.requestId); return; }
  sendSuccess(res,201,data,req.requestId);
});

operatorRouter.post('/missions/:mission_reference/flight-assurance/pic-final-decision', async (req: AuthenticatedRequest, res) => {
  const auth=req.auth!;
  const client=getSupabaseAdmin();
  if(!client) { sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId); return; }
  const missionId=String(req.params.mission_reference||'').trim();
  const decision=String(req.body?.decision||'').toUpperCase();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  const validUntil=String(req.body?.valid_until||'').trim();
  if(!missionId||!['GO','NO_GO'].includes(decision)||!evidenceReference||
      (decision==='GO'&&(!validUntil||!Number.isFinite(new Date(validUntil).getTime())||
        new Date(validUntil).getTime()<=Date.now()||new Date(validUntil).getTime()>Date.now()+24*60*60*1000))) {
    sendError(res,400,'PIC_FINAL_DECISION_INPUT_INVALID','Provide GO or NO_GO, evidence reference and a future validity window of no more than 24 hours for GO.',req.requestId); return;
  }
  const {data:link,error:linkError}=await client.from('operator_personnel_auth_links')
    .select('personnel_id').eq('organisation_id',auth.organisationId).eq('operator_user_id',auth.userId).eq('status','ACTIVE').limit(10);
  if(linkError||!link||link.length===0) { sendError(res,403,'PIC_PERSONNEL_AUTH_LINK_REQUIRED','This operator account is not linked to verified flight personnel.',req.requestId); return; }
  const personnelIds=link.map(item=>item.personnel_id);
  const {data:personnel,error:personnelError}=await client.from('operator_personnel')
    .select('id,role,status').eq('organisation_id',auth.organisationId).in('id',personnelIds);
  if(personnelError) { sendError(res,503,'PIC_PERSONNEL_LOOKUP_FAILED','PIC personnel identity could not be verified.',req.requestId); return; }
  const {data:mission,error:missionError}=await client.from('missions').select('id,operator_id').eq('id',missionId).maybeSingle();
  if(missionError||!mission||mission.operator_id!==auth.organisationId) { sendError(res,404,'MISSION_NOT_ASSIGNED_TO_OPERATOR','Mission is not assigned to this operator organisation.',req.requestId); return; }
  const {data:crew,error:crewError}=await client.from('mission_operator_assurance')
    .select('assurance_status,evidence_payload,version').eq('mission_id',missionId)
    .eq('operator_id',auth.organisationId).eq('pillar','CREW').order('version',{ascending:false}).limit(1).maybeSingle();
  const assignedPicId=String(crew?.evidence_payload?.pic_personnel_id||'');
  const pic=personnel?.find(person=>person.id===assignedPicId&&person.role==='PIC_CAPTAIN'&&person.status==='VERIFIED');
  if(crewError||!crew||crew.assurance_status!=='VERIFIED'||!pic) {
    sendError(res,409,'PIC_NOT_ASSIGNED_TO_MISSION_CREW','The authenticated PIC is not the verified PIC in the latest accepted crew manifest.',req.requestId); return;
  }

  const common={
    p_mission_id:missionId,p_operator_id:auth.organisationId,p_assurance_status:'VERIFIED',
    p_evidence_type:'PIC_MISSION_ACKNOWLEDGEMENT',p_evidence_reference:evidenceReference,
    p_evidence_payload:{decision,notes:String(req.body?.notes||'').slice(0,1000)},
    p_source_channel:'OPERATOR_PORTAL',p_source_identity:pic.id,p_actor_type:'PIC',
    p_actor_id:pic.id,p_operator_user_id:auth.userId,p_valid_until:null,
  };
  const {error:ackError}=await client.rpc('record_mission_flight_assurance',{
    ...common,p_pillar:'PIC_ACKNOWLEDGEMENT',
  });
  if(ackError) { sendError(res,409,'PIC_ACKNOWLEDGEMENT_FAILED','PIC mission acknowledgement could not be recorded.',req.requestId); return; }
  const {data,error}=await client.rpc('record_mission_flight_assurance',{
    ...common,p_pillar:'PIC_FINAL_GO_NO_GO',
    p_assurance_status:decision==='GO'?'VERIFIED':'FAILED',
    p_evidence_type:'PIC_FINAL_GO_NO_GO',
    p_valid_until:decision==='GO'?new Date(validUntil).toISOString():null,
  });
  if(error) { sendError(res,409,'PIC_FINAL_DECISION_FAILED','PIC final GO/NO-GO decision could not be recorded.',req.requestId); return; }
  sendSuccess(res,200,{decision,...(data as Record<string,unknown>)},req.requestId);
});


operatorRouter.post('/missions/:mission_reference/flight-assurance/:pillar/submit', async (req: AuthenticatedRequest, res) => {
  const auth=req.auth!;
  if(!hasPermission(auth,'ACKNOWLEDGE_MISSION')) {
    sendError(res,403,'FORBIDDEN_ROLE_PERMISSION','Role cannot submit mission flight-assurance evidence.',req.requestId); return;
  }
  const client=getSupabaseAdmin();
  if(!client) { sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId); return; }
  const missionId=String(req.params.mission_reference||'').trim();
  const pillar=String(req.params.pillar||'').toUpperCase();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  if(!['AIRCRAFT','PERMIT','SLOT','FUEL'].includes(pillar)||!missionId||!evidenceReference) {
    sendError(res,400,'FLIGHT_ASSURANCE_SUBMISSION_INVALID','A supported pillar and evidence reference are required.',req.requestId); return;
  }
  const {data:mission,error:missionError}=await client.from('missions').select('id,operator_id').eq('id',missionId).maybeSingle();
  if(missionError||!mission||mission.operator_id!==auth.organisationId) {
    sendError(res,404,'MISSION_NOT_ASSIGNED_TO_OPERATOR','Mission is not assigned to this operator organisation.',req.requestId); return;
  }
  const {data,error}=await client.rpc('record_mission_flight_assurance',{
    p_mission_id:missionId,p_operator_id:auth.organisationId,p_pillar:pillar,
    p_assurance_status:'RECEIVED',p_evidence_type:String(req.body?.evidence_type||'OPERATOR_EVIDENCE').slice(0,80),
    p_evidence_reference:evidenceReference,p_evidence_payload:{notes:String(req.body?.notes||'').slice(0,1000)},
    p_source_channel:'OPERATOR_PORTAL',p_source_identity:auth.userId,
    p_actor_type:'OPERATOR',p_actor_id:auth.userId,p_operator_user_id:auth.userId,p_valid_until:null,
  });
  if(error) { sendError(res,409,'FLIGHT_ASSURANCE_SUBMISSION_FAILED','Flight-assurance evidence could not be submitted.',req.requestId); return; }
  sendSuccess(res,202,data,req.requestId);
});

operatorRouter.post('/missions/:mission_reference/flight-assurance/dispatcher-acknowledgement', async (req: AuthenticatedRequest, res) => {
  const auth=req.auth!;
  const client=getSupabaseAdmin();
  if(!client) { sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId); return; }
  const missionId=String(req.params.mission_reference||'').trim();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  if(!missionId||!evidenceReference) { sendError(res,400,'DISPATCHER_ACKNOWLEDGEMENT_INPUT_INVALID','Mission and dispatcher acknowledgement evidence reference are required.',req.requestId); return; }
  const {data:links,error:linkError}=await client.from('operator_personnel_auth_links')
    .select('personnel_id').eq('organisation_id',auth.organisationId).eq('operator_user_id',auth.userId).eq('status','ACTIVE').limit(10);
  if(linkError||!links?.length) { sendError(res,403,'DISPATCHER_PERSONNEL_AUTH_LINK_REQUIRED','This operator account is not linked to verified dispatcher personnel.',req.requestId); return; }
  const ids=links.map(item=>item.personnel_id);
  const {data:personnel,error:personnelError}=await client.from('operator_personnel')
    .select('id,role,status').eq('organisation_id',auth.organisationId).in('id',ids);
  if(personnelError) { sendError(res,503,'DISPATCHER_PERSONNEL_LOOKUP_FAILED','Dispatcher identity could not be verified.',req.requestId); return; }
  const {data:mission,error:missionError}=await client.from('missions').select('id,operator_id').eq('id',missionId).maybeSingle();
  if(missionError||!mission||mission.operator_id!==auth.organisationId) { sendError(res,404,'MISSION_NOT_ASSIGNED_TO_OPERATOR','Mission is not assigned to this operator organisation.',req.requestId); return; }
  const {data:crew,error:crewError}=await client.from('mission_operator_assurance')
    .select('assurance_status,evidence_payload,version').eq('mission_id',missionId)
    .eq('operator_id',auth.organisationId).eq('pillar','CREW').order('version',{ascending:false}).limit(1).maybeSingle();
  const assignedDispatcherId=String(crew?.evidence_payload?.dispatcher_personnel_id||'');
  const dispatcher=personnel?.find(person=>person.id===assignedDispatcherId&&person.role==='DISPATCHER'&&person.status==='VERIFIED');
  if(crewError||!crew||crew.assurance_status!=='VERIFIED'||!dispatcher) {
    sendError(res,409,'DISPATCHER_NOT_ASSIGNED_TO_MISSION_CREW','The authenticated dispatcher is not assigned in the latest verified crew manifest.',req.requestId); return;
  }
  const {data,error}=await client.rpc('record_mission_flight_assurance',{
    p_mission_id:missionId,p_operator_id:auth.organisationId,p_pillar:'LICENSED_DISPATCHER_ACKNOWLEDGEMENT',
    p_assurance_status:'VERIFIED',p_evidence_type:'LICENSED_DISPATCHER_ACKNOWLEDGEMENT',
    p_evidence_reference:evidenceReference,p_evidence_payload:{notes:String(req.body?.notes||'').slice(0,1000)},
    p_source_channel:'OPERATOR_PORTAL',p_source_identity:dispatcher.id,
    p_actor_type:'LICENSED_DISPATCHER',p_actor_id:dispatcher.id,p_operator_user_id:auth.userId,p_valid_until:null,
  });
  if(error) { sendError(res,409,'DISPATCHER_ACKNOWLEDGEMENT_FAILED','Licensed dispatcher acknowledgement could not be recorded.',req.requestId); return; }
  sendSuccess(res,200,data,req.requestId);
});


operatorRouter.delete('/personnel/:personnel_id/auth-link/:operator_user_id', async (req: AuthenticatedRequest, res) => {
  const auth=req.auth!;
  if(!hasPermission(auth,'MANAGE_PERSONNEL')) {
    sendError(res,403,'FORBIDDEN_ROLE_PERMISSION','Role cannot revoke operator personnel account links.',req.requestId); return;
  }
  const client=getSupabaseAdmin();
  if(!client) { sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId); return; }
  const {data,error}=await client.from('operator_personnel_auth_links').update({
    status:'REVOKED',revoked_at:new Date().toISOString(),
  }).eq('organisation_id',auth.organisationId).eq('personnel_id',req.params.personnel_id)
    .eq('operator_user_id',req.params.operator_user_id).eq('status','ACTIVE')
    .select('id,status,revoked_at').maybeSingle();
  if(error||!data) { sendError(res,404,'ACTIVE_PERSONNEL_LINK_NOT_FOUND','Active personnel account link was not found.',req.requestId); return; }
  sendSuccess(res,200,{link:data},req.requestId);
});


// MTLEG operator submission workspace; inherits operator authentication and MFA gates.
operatorRouter.use('/empty-legs', operatorEmptyLegsRouter);
