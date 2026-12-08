import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import type { OperatorRole, Permission } from './types.ts';
import { store } from './store.ts';

let fallbackSessionSecret: string | null = null;

function getSessionSecret(): string {
  const configured = process.env.OCC_SESSION_SECRET?.trim();
  if (configured && configured.length >= 32) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('OCC_SESSION_SECRET must be configured with at least 32 characters in production.');
  }
  if (!fallbackSessionSecret) fallbackSessionSecret = crypto.randomBytes(32).toString('hex');
  return fallbackSessionSecret;
}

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

export interface SessionPayload {
  sid: string;
  uid: string;
  orgId: string;
  exp: number;
}

export function makeReqId(existing?: string): string {
  return existing || `req_${crypto.randomUUID().slice(0, 10)}`;
}

export function sendSuccess<T>(res: Response, status: number, data: T, requestId?: string) {
  return res.status(status).json({
    success: true,
    data,
    meta: {
      request_id: makeReqId(requestId),
      timestamp: new Date().toISOString(),
    },
  });
}

export function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  requestId?: string,
  details: Record<string, unknown> = {},
) {
  return res.status(status).json({
    success: false,
    error: {
      code,
      message,
      details,
    },
    meta: {
      request_id: makeReqId(requestId),
      timestamp: new Date().toISOString(),
    },
  });
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

export function issueSessionToken(
  userId: string,
  organisationId: string,
  userAgent = 'OCC Web Client',
): string {
  const sid = crypto.randomUUID();
  const exp = Date.now() + 1000 * 60 * 60 * 12;
  const payload: SessionPayload = { sid, uid: userId, orgId: organisationId, exp };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');

  store.sessions.unshift({
    sid,
    user_id: userId,
    organisation_id: organisationId,
    user_agent: userAgent,
    created_at: new Date().toISOString(),
    expires_at: new Date(exp).toISOString(),
    revoked: false,
  });

  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionPayload;
    if (!parsed.sid || !parsed.uid || !parsed.orgId || parsed.exp < Date.now()) {
      return null;
    }
    if (store.revokedSessionIds.has(parsed.sid)) {
      return null;
    }
    const sess = store.sessions.find((s) => s.sid === parsed.sid);
    if (sess && sess.revoked) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface AuthenticatedContext {
  sessionId: string;
  userId: string;
  organisationId: string;
  role: OperatorRole;
  permissions: Permission[];
  email: string;
  fullName: string;
  isPlatformAdmin?: boolean;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthenticatedContext;
  requestId?: string;
}

export function requireOperatorAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): void {
  const requestId = makeReqId();
  req.requestId = requestId;

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    sendError(res, 401, 'AUTHENTICATION_REQUIRED', 'Valid Bearer access token is required.', requestId);
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  const payload = verifySessionToken(token);
  if (!payload) {
    sendError(
      res,
      401,
      'SESSION_INVALID_OR_EXPIRED',
      'Session has expired, been revoked, or failed signature verification.',
      requestId,
    );
    return;
  }

  const user = store.users.find((u) => u.id === payload.uid);
  if (!user) {
    sendError(res, 401, 'USER_NOT_FOUND', 'Authenticated user record does not exist.', requestId);
    return;
  }

  if (!user.email_verified) {
    sendError(
      res,
      403,
      'EMAIL_VERIFICATION_REQUIRED',
      'Verified email is required before accessing protected operator resources.',
      requestId,
    );
    return;
  }

  if (payload.orgId === '__PLATFORM__' && user.is_platform_admin) {
    req.auth = {
      sessionId: payload.sid,
      userId: user.id,
      organisationId: '__PLATFORM__',
      role: 'ORG_OWNER',
      permissions: ROLE_PERMISSIONS.ORG_OWNER,
      email: user.email,
      fullName: user.full_name,
      isPlatformAdmin: true,
    };
    next();
    return;
  }

  const membership = store.memberships.find(
    (m) =>
      m.user_id === user.id &&
      m.organisation_id === payload.orgId &&
      m.status === 'ACTIVE',
  );
  if (!membership) {
    sendError(
      res,
      403,
      'MEMBERSHIP_REVOKED_OR_MISSING',
      'Active organisation membership is required for this resource.',
      requestId,
    );
    return;
  }

  req.auth = {
    sessionId: payload.sid,
    userId: user.id,
    organisationId: membership.organisation_id,
    role: membership.role,
    permissions: ROLE_PERMISSIONS[membership.role],
    email: user.email,
    fullName: user.full_name,
    isPlatformAdmin: Boolean(user.is_platform_admin),
  };

  next();
}

export function requirePlatformAdmin(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): void {
  const requestId = makeReqId(req.requestId);
  req.requestId = requestId;

  const adminKeyHeader = String(req.headers['x-15d-admin-key'] || '').trim();
  const configuredKey = String(process.env.OCC_ADMIN_API_KEY || '').trim();
  if (configuredKey && adminKeyHeader) {
    const a = Buffer.from(adminKeyHeader, 'utf8');
    const b = Buffer.from(configuredKey, 'utf8');
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req.auth = {
        sessionId: 'admin_api_key',
        userId: 'platform_api_key',
        organisationId: '__PLATFORM__',
        role: 'ORG_OWNER',
        permissions: ROLE_PERMISSIONS.ORG_OWNER,
        email: 'platform@15dwings.internal',
        fullName: '15D Platform API',
        isPlatformAdmin: true,
      };
      next();
      return;
    }
  }

  requireOperatorAuth(req, res, () => {
    if (!req.auth?.isPlatformAdmin) {
      sendError(
        res,
        403,
        'PLATFORM_ADMIN_REQUIRED',
        '15D Platform Administrator privileges are required for this action.',
        req.requestId,
      );
      return;
    }
    next();
  });
}

export function hasPermission(ctx: AuthenticatedContext, perm: Permission): boolean {
  return ctx.permissions.includes(perm);
}
