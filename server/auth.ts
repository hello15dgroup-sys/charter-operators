import type { Request, Response, NextFunction } from 'express';
import type { OperatorRole, Permission } from './types.ts';
import { store } from './store.ts';
import { getSupabaseAdmin } from './services/supabase.ts';
import { sha256Hex, signSessionPayload, verifySessionPayload, hashPassword as hashPasswordWeb, verifyPassword as verifyPasswordWeb } from './services/workerCrypto.ts';

export const ROLE_PERMISSIONS: Record<OperatorRole, Permission[]> = {
  ORG_OWNER: [
    'VIEW_ORGANISATION',
    'EDIT_ORGANISATION',
    'MANAGE_MEMBERS',
    'SUBMIT_DOCUMENTS',
    'MANAGE_BASES',
    'MANAGE_FLEET',
    'SUBMIT_MAINTENANCE',
    'MANAGE_PERSONNEL',
    'DISPUTE_INTEGRITY',
    'SUBMIT_KYC',
    'APPLY_FINANCIAL_ACCOUNT',
    'EDIT_PAYOUT_DESTINATION',
    'SUBMIT_QUOTE',
    'ACKNOWLEDGE_MISSION',
    'SUBMIT_MISSION_EVIDENCE',
    'REQUEST_WITHDRAWAL',
    'APPROVE_WITHDRAWAL',
    'CANCEL_WITHDRAWAL',
    'MANAGE_WEBHOOKS',
    'REQUEST_CLOSURE',
  ],
  ADMIN: [
    'VIEW_ORGANISATION',
    'EDIT_ORGANISATION',
    'MANAGE_MEMBERS',
    'SUBMIT_DOCUMENTS',
    'MANAGE_BASES',
    'MANAGE_FLEET',
    'SUBMIT_MAINTENANCE',
    'MANAGE_PERSONNEL',
    'DISPUTE_INTEGRITY',
    'SUBMIT_KYC',
    'SUBMIT_QUOTE',
    'ACKNOWLEDGE_MISSION',
    'SUBMIT_MISSION_EVIDENCE',
    'MANAGE_WEBHOOKS',
  ],
  OPS_MANAGER: [
    'VIEW_ORGANISATION',
    'MANAGE_BASES',
    'MANAGE_FLEET',
    'SUBMIT_MAINTENANCE',
    'MANAGE_PERSONNEL',
    'SUBMIT_QUOTE',
    'ACKNOWLEDGE_MISSION',
    'SUBMIT_MISSION_EVIDENCE',
  ],
  COMPLIANCE_OFFICER: [
    'VIEW_ORGANISATION',
    'SUBMIT_DOCUMENTS',
    'MANAGE_PERSONNEL',
    'DISPUTE_INTEGRITY',
    'SUBMIT_KYC',
    'SUBMIT_MISSION_EVIDENCE',
  ],
  FINANCE_OFFICER: [
    'VIEW_ORGANISATION',
    'SUBMIT_KYC',
    'APPLY_FINANCIAL_ACCOUNT',
    'EDIT_PAYOUT_DESTINATION',
    'REQUEST_WITHDRAWAL',
    'CANCEL_WITHDRAWAL',
  ],
  READ_ONLY: ['VIEW_ORGANISATION'],
};

export interface SessionPayload { sid: string; uid: string; orgId: string; exp: number; }

export function makeReqId(existing?: string): string { return existing || `req_${crypto.randomUUID().slice(0, 10)}`; }

export function sendSuccess<T>(res: Response, status: number, data: T, requestId?: string) {
  return res.status(status).json({ success: true, data, meta: { request_id: makeReqId(requestId), timestamp: new Date().toISOString() } });
}
export function sendError(res: Response,status: number,code: string,message: string,requestId?: string,details: Record<string, unknown> = {}) {
  return res.status(status).json({ success: false, error: { code, message, details }, meta: { request_id: makeReqId(requestId), timestamp: new Date().toISOString() } });
}
export async function hashPassword(password: string): Promise<string> { return hashPasswordWeb(password); }
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> { return verifyPasswordWeb(password, storedHash); }

let ephemeralDevSessionSecret: string | null = null;

function getSessionSecret(required = true): string {
  const configured = String(process.env.OCC_SESSION_SECRET || '').trim();
  if (configured.length >= 32) {
    return configured;
  }
  if (process.env.NODE_ENV !== 'production') {
    if (!ephemeralDevSessionSecret) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      ephemeralDevSessionSecret = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }
    return ephemeralDevSessionSecret;
  }
  if (required) {
    throw new Error('OCC_SESSION_SECRET must be configured with at least 32 characters.');
  }
  return '';
}

export async function issueSessionToken(userId: string, organisationId: string, userAgent = 'OCC Web Client'): Promise<string> {
  const secret = getSessionSecret(true);
  const sid = crypto.randomUUID();
  const exp = Date.now() + 12 * 60 * 60 * 1000;
  const payload: SessionPayload = { sid, uid: userId, orgId: organisationId, exp };
  const token = await signSessionPayload(payload, secret);
  const client = getSupabaseAdmin();
  if (client) {
    const { data: durableUser, error: userError } = await client.from('operator_users')
      .select('id,email_verified,is_platform_admin,account_status')
      .eq('id', userId).maybeSingle();
    if (userError || !durableUser || !durableUser.email_verified || durableUser.account_status !== 'ACTIVE') {
      throw new Error('Cannot issue a session for an unverified, inactive, or unknown OCC user.');
    }
    if (organisationId === '__PLATFORM__') {
      if (!durableUser.is_platform_admin) throw new Error('Platform administrator authority is required.');
    } else {
      const { data: membership, error: membershipError } = await client.from('organisation_memberships')
        .select('organisation_id').eq('user_id', userId).eq('organisation_id', organisationId)
        .eq('status', 'ACTIVE').maybeSingle();
      if (membershipError || !membership) {
        throw new Error('Cannot issue a session without an active durable organisation membership.');
      }
    }
    const tokenHash = await sha256Hex(token);
    const { error } = await client.from('occ_auth_sessions').insert({
      session_id: sid, user_id: userId, organisation_id: organisationId, token_hash: tokenHash,
      expires_at: new Date(exp).toISOString(), user_agent: String(userAgent || 'OCC Web Client').slice(0, 500),
    });
    if (error) throw new Error('Could not persist OCC session: ' + error.message);
    store.sessions.unshift({
      sid, user_id: userId, organisation_id: organisationId,
      user_agent: String(userAgent || 'OCC Web Client'),
      created_at: new Date().toISOString(), expires_at: new Date(exp).toISOString(), revoked: false,
    });
  } else if (process.env.NODE_ENV === 'production') {
    throw new Error('OCC session storage is unavailable. Configure SUPABASE_SERVICE_ROLE_KEY.');
  } else {
    store.sessions.unshift({ sid, user_id: userId, organisation_id: organisationId, user_agent: String(userAgent || 'OCC Web Client'), created_at: new Date().toISOString(), expires_at: new Date(exp).toISOString(), revoked: false });
  }
  return token;
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  const secret = getSessionSecret(false);
  if (!secret || secret.length < 32) return null;
  const parsed = await verifySessionPayload(token, secret) as unknown as SessionPayload | null;
  if (!parsed || !parsed.sid || !parsed.uid || !parsed.orgId) return null;
  const client = getSupabaseAdmin();
  if (client) {
    const tokenHash = await sha256Hex(token);
    const { data, error } = await client.from('occ_auth_sessions').select('session_id')
      .eq('session_id', parsed.sid).eq('user_id', parsed.uid).eq('organisation_id', parsed.orgId)
      .eq('token_hash', tokenHash).is('revoked_at', null).gt('expires_at', new Date().toISOString()).maybeSingle();
    if (error || !data) return null;
    return parsed;
  }
  if (process.env.NODE_ENV === 'production') return null;
  if (store.revokedSessionIds.has(parsed.sid) || store.sessions.some(s => s.sid === parsed.sid && s.revoked)) return null;
  return parsed;
}

export async function revokeAllUserSessions(userId: string): Promise<void> {
  const client = getSupabaseAdmin();
  if (client) {
    const { error } = await client.from('occ_auth_sessions').update({ revoked_at: new Date().toISOString() })
      .eq('user_id', userId).is('revoked_at', null);
    if (error) throw new Error('Could not revoke existing OCC sessions: ' + error.message);
  } else if (process.env.NODE_ENV === 'production') throw new Error('OCC session storage is unavailable.');
  for (const session of store.sessions) {
    if (session.user_id === userId) { session.revoked = true; store.revokedSessionIds.add(session.sid); }
  }
}

export async function revokeSession(sessionId: string): Promise<void> {
  const client = getSupabaseAdmin();
  if (client) {
    const { error } = await client.from('occ_auth_sessions').update({ revoked_at: new Date().toISOString() }).eq('session_id', sessionId).is('revoked_at', null);
    if (error) throw new Error('Could not revoke OCC session: ' + error.message);
  } else if (process.env.NODE_ENV === 'production') throw new Error('OCC session storage is unavailable.');
  store.revokedSessionIds.add(sessionId);
  const session = store.sessions.find(s => s.sid === sessionId); if (session) session.revoked = true;
}

export interface AuthenticatedContext { sessionId: string; userId: string; organisationId: string; ormOperatorUuid?: string | null; ormOperatorCode?: string | null; role: OperatorRole; permissions: Permission[]; email: string; fullName: string; isPlatformAdmin?: boolean; }
export interface AuthenticatedRequest extends Request { auth?: AuthenticatedContext; requestId?: string; }

export async function requireOperatorAuth(req: AuthenticatedRequest,res: Response,next: NextFunction): Promise<void> {
  const requestId = makeReqId(); req.requestId = requestId;
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) { sendError(res,401,'AUTHENTICATION_REQUIRED','Valid Bearer access token is required.',requestId); return; }
    const payload = await verifySessionToken(authHeader.slice(7).trim());
    if (!payload) { sendError(res,401,'SESSION_INVALID_OR_EXPIRED','Session has expired, been revoked, or failed signature verification.',requestId); return; }
    const client = getSupabaseAdmin();
    if (client) {
      const { data: dbUser, error: userError } = await client.from('operator_users')
        .select('id,email,full_name,password_hash,email_verified,mfa_enabled,is_platform_admin,account_status,payload')
        .eq('id', payload.uid).maybeSingle();
      if (userError || !dbUser || dbUser.account_status !== 'ACTIVE') {
        sendError(res,401,'USER_NOT_FOUND','Authenticated user is unavailable or inactive.',requestId); return;
      }
      if (!dbUser.email_verified) { sendError(res,403,'EMAIL_VERIFICATION_REQUIRED','Verified email is required before accessing protected operator resources.',requestId); return; }
      const profile = (dbUser.payload || {}) as Record<string, unknown>;
      const durableUser = {
        id: String(dbUser.id), email: String(dbUser.email), full_name: String(dbUser.full_name),
        first_name: String(profile.first_name || String(dbUser.full_name).split(' ')[0] || ''),
        last_name: String(profile.last_name || ''), phone: String(profile.phone || ''),
        password_hash: String(dbUser.password_hash || ''), password_configured: profile.password_configured !== false,
        onboarding_email: String(profile.onboarding_email || dbUser.email),
        auth_source: String(profile.auth_source || 'PASSWORD') as any,
        email_verified: Boolean(dbUser.email_verified), email_verify_token: null,
        password_reset_token: null,
        mfa_enabled: Boolean(dbUser.mfa_enabled),
        account_status: String(dbUser.account_status || 'ACTIVE'),
        is_platform_admin: Boolean(dbUser.is_platform_admin),
        created_at: String(profile.created_at || new Date().toISOString()),
      } as any;
      const userIndex = store.users.findIndex((u) => u.id === payload.uid);
      if (userIndex >= 0) store.users[userIndex] = { ...store.users[userIndex], ...durableUser };
      else store.users.push(durableUser);
      if (payload.orgId === '__PLATFORM__' && dbUser.is_platform_admin) {
        req.auth = { sessionId: payload.sid, userId: dbUser.id, organisationId: '__PLATFORM__', role: 'ORG_OWNER', permissions: ROLE_PERMISSIONS.ORG_OWNER, email: dbUser.email, fullName: dbUser.full_name, isPlatformAdmin: true };
        next(); return;
      }
      const { data: membership, error: membershipError } = await client.from('organisation_memberships')
        .select('id,user_id,organisation_id,role,status,created_at').eq('user_id',payload.uid).eq('organisation_id',payload.orgId).eq('status','ACTIVE').maybeSingle();
      if (membershipError || !membership) { sendError(res,403,'MEMBERSHIP_REVOKED_OR_MISSING','Active organisation membership is required for this resource.',requestId); return; }
      const normalizedMembership = {
        id: String(membership.id), user_id: String(membership.user_id),
        organisation_id: String(membership.organisation_id), role: membership.role,
        status: membership.status, invited_by: null, created_at: String(membership.created_at),
      } as any;
      const membershipIndex = store.memberships.findIndex((item) => item.id === normalizedMembership.id);
      if (membershipIndex >= 0) store.memberships[membershipIndex] = normalizedMembership;
      else store.memberships.push(normalizedMembership);
      const { data: dbOrganisation, error: organisationError } = await client.from('organisations')
        .select('id,uuid,legal_name,trading_name,registration_number,incorporation_country,business_email,aoc_number,standing,closure_status,payload,orm_operator_id,updated_at')
        .eq('id', membership.organisation_id).maybeSingle();
      if (organisationError) { sendError(res,503,'ORGANISATION_LOOKUP_UNAVAILABLE','Organisation access could not be verified.',requestId); return; }
      if (dbOrganisation) {
        const organisation = ({ ...(dbOrganisation.payload || {
          id: String(dbOrganisation.id),
          uuid: String(dbOrganisation.uuid || dbOrganisation.id),
          legal_name: String(dbOrganisation.legal_name || 'Pending legal entity details'),
          trading_name: String(dbOrganisation.trading_name || dbOrganisation.legal_name || 'Pending legal entity details'),
          registration_number: String(dbOrganisation.registration_number || 'PENDING'),
          incorporation_country: String(dbOrganisation.incorporation_country || 'PENDING'),
          registered_address: 'Pending Profile Completion',
          operational_address: 'Pending Profile Completion',
          business_email: String(dbOrganisation.business_email || dbUser.email),
          business_phone: '',
          website: '',
          aoc_number: String(dbOrganisation.aoc_number || 'PENDING'),
          operating_jurisdictions: [],
          operating_regions: [],
          authorised_representatives: [String(dbUser.full_name)],
          beneficial_owners_summary: 'Pending OFIC KYC disclosure',
          standing: String(dbOrganisation.standing || 'ONBOARDING'),
          onboarded_by_broker_id: null,
          earned_broker_attribution_id: null,
          broker_attribution_status: 'NOT_REFERRED',
          broker_commission_status: 'NOT_ENTITLED',
          closure_status: String(dbOrganisation.closure_status || 'NONE'),
          closure_reason: null,
          closure_requested_effective_date: null,
          closure_blockers: [],
          updated_at: String(dbOrganisation.updated_at || new Date().toISOString()),
        }), orm_operator_id: dbOrganisation.orm_operator_id || null }) as any;
        const organisationIndex = store.organisations.findIndex((item) => item.id === organisation.id);
        if (organisationIndex >= 0) store.organisations[organisationIndex] = organisation;
        else store.organisations.push(organisation);
      }
      const ormOperatorUuid = dbOrganisation?.orm_operator_id ? String(dbOrganisation.orm_operator_id) : null;
      let ormOperatorCode: string | null = null;
      if (ormOperatorUuid) {
        const { data: ormIdentity, error: ormIdentityError } = await client.from('operators')
          .select('id,operator_id').eq('id', ormOperatorUuid).maybeSingle();
        if (ormIdentityError || !ormIdentity) { sendError(res,503,'ORM_IDENTITY_LOOKUP_UNAVAILABLE','The organisation ORM identity could not be verified.',requestId); return; }
        ormOperatorCode = String(ormIdentity.operator_id);
      }
      const role = membership.role as OperatorRole;
      if (!ROLE_PERMISSIONS[role]) { sendError(res,403,'INVALID_MEMBERSHIP_ROLE','Membership role is not recognised.',requestId); return; }
      req.auth = { sessionId:payload.sid,userId:dbUser.id,organisationId:membership.organisation_id,ormOperatorUuid,ormOperatorCode,role,permissions:ROLE_PERMISSIONS[role],email:dbUser.email,fullName:dbUser.full_name,isPlatformAdmin:Boolean(dbUser.is_platform_admin) };
      next(); return;
    }
    if (process.env.NODE_ENV === 'production') { sendError(res,503,'AUTHENTICATION_STORAGE_UNAVAILABLE','Durable authentication storage is unavailable.',requestId); return; }
    const user = store.users.find((u) => u.id === payload.uid);
    if (!user) { sendError(res,401,'USER_NOT_FOUND','Authenticated user record does not exist.',requestId); return; }
    if (!user.email_verified) { sendError(res,403,'EMAIL_VERIFICATION_REQUIRED','Verified email is required before accessing protected operator resources.',requestId); return; }
    if (payload.orgId === '__PLATFORM__' && user.is_platform_admin) {
      req.auth = { sessionId:payload.sid,userId:user.id,organisationId:'__PLATFORM__',role:'ORG_OWNER',permissions:ROLE_PERMISSIONS.ORG_OWNER,email:user.email,fullName:user.full_name,isPlatformAdmin:true };
      next(); return;
    }
    const membership = store.memberships.find(m => m.user_id === user.id && m.organisation_id === payload.orgId && m.status === 'ACTIVE');
    if (!membership) { sendError(res,403,'MEMBERSHIP_REVOKED_OR_MISSING','Active organisation membership is required for this resource.',requestId); return; }
    req.auth = { sessionId:payload.sid,userId:user.id,organisationId:membership.organisation_id,role:membership.role,permissions:ROLE_PERMISSIONS[membership.role],email:user.email,fullName:user.full_name,isPlatformAdmin:Boolean(user.is_platform_admin) };
    next();
  } catch (err) { sendError(res,503,'AUTHENTICATION_SERVICE_UNAVAILABLE',err instanceof Error ? err.message : 'Authentication service unavailable.',requestId); }
}
export async function requirePlatformAdmin(req: AuthenticatedRequest,res: Response,next: NextFunction): Promise<void> {
  const requestId = makeReqId(req.requestId); req.requestId = requestId;
  const adminKeyHeader = String(req.headers['x-15d-admin-key'] || '').trim();
  const configuredKey = String(process.env.OCC_ADMIN_API_KEY || '').trim();
  if (configuredKey && adminKeyHeader && adminKeyHeader === configuredKey) {
    req.auth = { sessionId:'admin_api_key', userId:'platform_api_key', organisationId:'__PLATFORM__', role:'ORG_OWNER', permissions:ROLE_PERMISSIONS.ORG_OWNER, email:'platform@15dwings.internal', fullName:'15D Platform API', isPlatformAdmin:true }; next(); return;
  }
  await requireOperatorAuth(req,res,() => { if (!req.auth?.isPlatformAdmin) { sendError(res,403,'PLATFORM_ADMIN_REQUIRED','15D Platform Administrator privileges are required for this action.',req.requestId); return; } next(); });
}
export function hasPermission(ctx: AuthenticatedContext,perm: Permission): boolean { return ctx.permissions.includes(perm); }