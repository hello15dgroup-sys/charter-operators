import type { NextFunction, Response } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthenticatedRequest } from './auth.ts';
import { makeReqId, sendError } from './auth.ts';
import { getSupabaseAdmin } from './services/supabase.ts';

export type IccStaffRole =
  | 'strategic_lead'
  | 'architect'
  | 'treasury'
  | 'operations_admin'
  | 'compliance_admin'
  | 'mission_control_admin'
  | 'support_admin'
  | 'finance_operations';

export type IccPermission =
  | 'MISSION_INTEGRITY_READ_ASSIGNED'
  | 'MISSION_INTEGRITY_READ_ALL'
  | 'MISSION_INTEGRITY_READ_FINANCIAL'
  | 'MISSION_INTEGRITY_ASSESS'
  | 'COMMERCIAL_REVIEW'
  | 'PAYMENT_DECLARATION_REVIEW'
  | 'REFUND_ENTITLEMENT_MANAGE'
  | 'AML_SCREENING_REVIEW'
  | 'AML_TRANSACTION_REVIEW'
  | 'SOURCE_OF_FUNDS_REVIEW'
  | 'PAYER_OWNERSHIP_REVIEW'
  | 'BANK_EVIDENCE_VERIFY'
  | 'REFUND_DESTINATION_MANAGE'
  | 'REFUND_ASSIGN'
  | 'IDENTITY_REVIEW'
  | 'DOCUMENT_REVIEW'
  | 'FLIGHT_ASSURANCE_REVIEW'
  | 'MISSION_COORDINATE'
  | 'FINANCE_VIEW'
  | 'FINANCE_RECONCILE'
  | 'MISSION_ASSIGN'
  | 'MISSION_ACTIVATION_AUTHORISE'
  | 'DISBURSEMENT_AUTHORISE'
  | 'ICC_OVERSIGHT';

export interface IccStaffContext {
  userId: string;
  email: string;
  fullName: string;
  role: IccStaffRole;
  permissions: IccPermission[];
}

declare module 'express-serve-static-core' {
  interface Request {
    iccStaff?: IccStaffContext;
  }
}

const ROLE_PERMISSIONS: Record<IccStaffRole, IccPermission[]> = {
  strategic_lead: [
    'MISSION_INTEGRITY_READ_ALL','MISSION_INTEGRITY_READ_FINANCIAL','MISSION_INTEGRITY_ASSESS',
    'MISSION_ASSIGN','MISSION_ACTIVATION_AUTHORISE','DISBURSEMENT_AUTHORISE','ICC_OVERSIGHT','DOCUMENT_REVIEW',
  ],
  architect: ['MISSION_INTEGRITY_READ_ASSIGNED','MISSION_COORDINATE'],
  treasury: [
    'MISSION_INTEGRITY_READ_FINANCIAL','BANK_EVIDENCE_VERIFY','REFUND_ENTITLEMENT_MANAGE',
    'REFUND_DESTINATION_MANAGE','REFUND_ASSIGN','FINANCE_VIEW','FINANCE_RECONCILE',
  ],
  operations_admin: ['MISSION_INTEGRITY_READ_ASSIGNED','MISSION_COORDINATE','FLIGHT_ASSURANCE_REVIEW'],
  compliance_admin: [
    'MISSION_INTEGRITY_READ_ALL','MISSION_INTEGRITY_ASSESS','COMMERCIAL_REVIEW',
    'PAYMENT_DECLARATION_REVIEW','AML_SCREENING_REVIEW','AML_TRANSACTION_REVIEW',
    'SOURCE_OF_FUNDS_REVIEW','PAYER_OWNERSHIP_REVIEW','IDENTITY_REVIEW','DOCUMENT_REVIEW','BANK_EVIDENCE_VERIFY',
  ],
  mission_control_admin: [
    'MISSION_INTEGRITY_READ_ALL','MISSION_INTEGRITY_ASSESS','MISSION_COORDINATE',
    'FLIGHT_ASSURANCE_REVIEW','MISSION_ASSIGN',
  ],
  support_admin: ['MISSION_INTEGRITY_READ_ASSIGNED'],
  finance_operations: [
    'MISSION_INTEGRITY_READ_FINANCIAL','BANK_EVIDENCE_VERIFY','FINANCE_VIEW','FINANCE_RECONCILE',
  ],
};

export async function requireIccStaffAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const requestId = makeReqId(req.requestId);
  req.requestId = requestId;
  try {
    const authorization = String(req.headers.authorization || '');
    if (!authorization.startsWith('Bearer ')) {
      sendError(res, 401, 'ICC_AUTHENTICATION_REQUIRED', 'A valid ICC staff access token is required.', requestId);
      return;
    }
    const token = authorization.slice(7).trim();
    if (!token) {
      sendError(res, 401, 'ICC_AUTHENTICATION_REQUIRED', 'A valid ICC staff access token is required.', requestId);
      return;
    }
    const client = getSupabaseAdmin();
    if (!client) {
      sendError(res, 503, 'ICC_IDENTITY_SERVICE_UNAVAILABLE', 'ICC staff identity verification is unavailable.', requestId);
      return;
    }
    // Verify the bearer token with Supabase Auth. Never trust role or identity claims supplied by the client.
    const { data: authData, error: authError } = await client.auth.getUser(token);
    if (authError || !authData.user) {
      sendError(res, 401, 'ICC_SESSION_INVALID', 'The ICC staff session is invalid or expired.', requestId);
      return;
    }
    if (!authData.user.email_confirmed_at) {
      sendError(res, 403, 'ICC_EMAIL_VERIFICATION_REQUIRED', 'Verified staff email is required for ICC access.', requestId);
      return;
    }
    const { data: staff, error: staffError } = await client.from('admin')
      .select('id,role,full_name,email')
      .eq('id', authData.user.id)
      .maybeSingle();
    if (staffError) {
      sendError(res, 503, 'ICC_STAFF_LOOKUP_FAILED', 'ICC staff authority could not be verified.', requestId);
      return;
    }
    if (!staff || !Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, staff.role)) {
      sendError(res, 403, 'ICC_STAFF_ACCESS_REQUIRED', 'An active ICC staff role is required for this resource.', requestId);
      return;
    }
    const role = staff.role as IccStaffRole;
    req.iccStaff = {
      userId: String(staff.id),
      email: String(staff.email || authData.user.email || ''),
      fullName: String(staff.full_name || authData.user.user_metadata?.full_name || ''),
      role,
      permissions: ROLE_PERMISSIONS[role],
    };
    // Shared Mission Integrity handlers use the common actor context. The ICC permission
    // middleware below remains the authority check; this is not a platform-admin elevation.
    req.auth = {
      sessionId: 'icc_staff_session',
      userId: req.iccStaff.userId,
      organisationId: '__ICC__',
      role: 'READ_ONLY',
      permissions: [],
      email: req.iccStaff.email,
      fullName: req.iccStaff.fullName,
      isPlatformAdmin: false,
    };
    next();
  } catch {
    sendError(res, 503, 'ICC_AUTHENTICATION_UNAVAILABLE', 'ICC staff authentication could not be completed.', requestId);
  }
}

export function requireIccPermission(permission: IccPermission) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    // Preserve the legacy Platform Control Desk path for authenticated platform administrators.
    if (req.auth?.isPlatformAdmin) {
      next();
      return;
    }
    if (!req.iccStaff || !req.iccStaff.permissions.includes(permission)) {
      sendError(res, 403, 'ICC_PERMISSION_DENIED', 'Your ICC role is not authorised to perform this Mission Integrity action.', req.requestId, {
        required_permission: permission,
        staff_role: req.iccStaff?.role || null,
      });
      return;
    }
    next();
  };
}

export function requireIccMissionRead(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (req.auth?.isPlatformAdmin) {
    next();
    return;
  }
  const staff = req.iccStaff;
  if (!staff) {
    sendError(res, 403, 'ICC_STAFF_ACCESS_REQUIRED', 'ICC staff authentication is required.', req.requestId);
    return;
  }
  if (staff.permissions.includes('MISSION_INTEGRITY_READ_ALL') ||
      staff.permissions.includes('MISSION_INTEGRITY_READ_FINANCIAL')) {
    next();
    return;
  }
  if (!staff.permissions.includes('MISSION_INTEGRITY_READ_ASSIGNED')) {
    sendError(res, 403, 'ICC_PERMISSION_DENIED', 'Your ICC role cannot view Mission Integrity records.', req.requestId);
    return;
  }
  void (async () => {
    const client = getSupabaseAdmin();
    if (!client) {
      sendError(res, 503, 'ICC_ASSIGNMENT_LOOKUP_UNAVAILABLE', 'Mission assignment scope could not be verified.', req.requestId);
      return;
    }
    const missionId = String(req.params.missionId || '').trim();
    if (!missionId) {
      sendError(res, 400, 'MISSION_ID_REQUIRED', 'A mission ID is required.', req.requestId);
      return;
    }
    const allowedTypes = staff.role === 'architect'
      ? ['ARCHITECT_LEAD', 'ARCHITECT_SUPPORT']
      : staff.role === 'operations_admin'
        ? ['ARCHITECT_LEAD', 'ARCHITECT_SUPPORT']
        : staff.role === 'support_admin'
          ? ['ARCHITECT_SUPPORT']
          : [];
    if (!allowedTypes.length) {
      sendError(res, 403, 'MISSION_ASSIGNMENT_REQUIRED', 'This staff role requires an explicit mission assignment.', req.requestId);
      return;
    }
    const { data, error } = await client.from('mission_staff_assignments')
      .select('id')
      .eq('mission_id', missionId)
      .eq('staff_user_id', staff.userId)
      .eq('status', 'ACTIVE')
      .in('assignment_type', allowedTypes)
      .limit(1)
      .maybeSingle();
    if (error) {
      sendError(res, 503, 'ICC_ASSIGNMENT_LOOKUP_FAILED', 'Mission assignment could not be verified.', req.requestId);
      return;
    }
    if (!data) {
      sendError(res, 403, 'MISSION_ASSIGNMENT_REQUIRED', 'You may only view missions assigned to you.', req.requestId);
      return;
    }
    next();
  })().catch(() => sendError(res, 503, 'ICC_ASSIGNMENT_LOOKUP_FAILED', 'Mission assignment could not be verified.', req.requestId));
}


/**
 * Service-to-service ICC authentication for the dedicated ICC Worker.
 * The ICC Worker first authenticates the staff bearer session and checks the
 * Compliance & Integrity role. This middleware verifies the signed assertion,
 * consumes a one-time nonce in Supabase, and grants only DOCUMENT_REVIEW.
 */
export async function requireIccServiceAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const secret = String(process.env.OCC_COMPLIANCE_SHARED_SECRET || '').trim();
    const timestamp = String(req.headers['x-15d-icc-timestamp'] || '');
    const nonce = String(req.headers['x-15d-icc-nonce'] || '');
    const signature = String(req.headers['x-15d-icc-signature'] || '');
    const actorId = String(req.headers['x-15d-icc-actor'] || '');
    const seconds = Number(timestamp);
    if (secret.length < 32 || !Number.isFinite(seconds) ||
        Math.abs(Date.now() / 1000 - seconds) > 300 ||
        !/^[a-f0-9]{32,128}$/i.test(nonce) ||
        !/^[a-f0-9]{64}$/i.test(signature) ||
        !/^[0-9a-f-]{36}$/i.test(actorId)) {
      sendError(res, 401, 'ICC_SERVICE_AUTHENTICATION_FAILED', 'A valid signed ICC service assertion is required.', req.requestId);
      return;
    }

    const body = req.method === 'GET' ? '' : JSON.stringify(req.body ?? {});
    const bodyHash = createHash('sha256').update(body).digest('hex');
    const signedPath = req.originalUrl || req.url;
    const expected = createHmac('sha256', secret).update(`${timestamp}\n${nonce}\n${actorId}\n${req.method}\n${signedPath}\n${bodyHash}`).digest();
    const supplied = Buffer.from(signature, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      sendError(res, 401, 'ICC_SERVICE_AUTHENTICATION_FAILED', 'The ICC service signature is invalid.', req.requestId);
      return;
    }

    const admin = getSupabaseAdmin();
    if (!admin) {
      sendError(res, 503, 'ICC_SERVICE_AUTHENTICATION_UNAVAILABLE', 'ICC service authentication storage is unavailable.', req.requestId);
      return;
    }
    const { error } = await admin.from('icc_authority_request_nonces').insert({
      nonce,
      expires_at: new Date((seconds + 600) * 1000).toISOString(),
    });
    if (error) {
      sendError(res, 401, 'ICC_SERVICE_REQUEST_REPLAYED', 'The ICC service request could not be authenticated or its nonce was already used.', req.requestId);
      return;
    }

    req.iccStaff = {
      userId: actorId,
      email: '',
      fullName: 'ICC Compliance & Integrity',
      role: 'compliance_admin',
      permissions: ['DOCUMENT_REVIEW'],
    };
    req.auth = {
      sessionId: 'icc_service_session',
      userId: actorId,
      organisationId: '__ICC__',
      role: 'READ_ONLY',
      permissions: [],
      email: '',
      fullName: 'ICC Compliance & Integrity',
      isPlatformAdmin: false,
    };
    next();
  } catch {
    sendError(res, 503, 'ICC_SERVICE_AUTHENTICATION_UNAVAILABLE', 'ICC service authentication could not be completed.', req.requestId);
  }
}
