import type { NextFunction, Response } from 'express';
import type { AuthenticatedRequest } from './auth.ts';
import { makeReqId, sendError } from './auth.ts';
import { getSupabaseAdmin } from './services/supabase.ts';

export interface IccGovernanceContext {
  authUserId: string;
  staffId: string;
  iccCode: string;
  authorityCode: string;
  baseRegionId: string | null;
  displayName: string;
  email: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    iccGovernance?: IccGovernanceContext;
  }
}

export async function requireIccGovernanceAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const requestId = makeReqId(req.requestId);
  req.requestId = requestId;
  try {
    const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!bearer) {
      sendError(res, 401, 'ICC_AUTHENTICATION_REQUIRED', 'A valid ICC staff access token is required.', requestId);
      return;
    }

    const admin = getSupabaseAdmin();
    if (!admin) {
      sendError(res, 503, 'ICC_IDENTITY_SERVICE_UNAVAILABLE', 'ICC staff identity verification is unavailable.', requestId);
      return;
    }

    const { data: authData, error: authError } = await admin.auth.getUser(bearer);
    const user = authData?.user;
    if (authError || !user?.id || !user.email_confirmed_at) {
      sendError(res, 401, 'ICC_SESSION_INVALID', 'The ICC staff session is invalid or expired.', requestId);
      return;
    }

    const { data: staff, error: staffError } = await admin.from('icc_staff')
      .select('id,auth_user_id,icc_code,authority_code,base_region_id,display_name,account_status,employment_status')
      .eq('auth_user_id', user.id)
      .maybeSingle();
    if (staffError) {
      sendError(res, 503, 'ICC_STAFF_LOOKUP_FAILED', 'ICC staff authority could not be verified.', requestId);
      return;
    }
    if (!staff || staff.account_status !== 'ACTIVE' || staff.employment_status !== 'ACTIVE') {
      sendError(res, 403, 'ICC_STAFF_ACCESS_REQUIRED', 'An active ICC staff identity is required for this resource.', requestId);
      return;
    }

    const email = String(user.email || '');
    const displayName = String(staff.display_name || user.user_metadata?.full_name || '');
    req.iccGovernance = {
      authUserId: String(user.id),
      staffId: String(staff.id),
      iccCode: String(staff.icc_code),
      authorityCode: String(staff.authority_code),
      baseRegionId: staff.base_region_id ? String(staff.base_region_id) : null,
      displayName,
      email,
    };
    req.auth = {
      sessionId: 'icc_governance_session',
      userId: String(user.id),
      organisationId: '__ICC__',
      role: 'READ_ONLY',
      permissions: [],
      email,
      fullName: displayName,
      isPlatformAdmin: false,
    };
    next();
  } catch (error) {
    console.error('[15D ICC] Governance authentication failed.', {
      requestId,
      message: error instanceof Error ? error.message : String(error),
    });
    sendError(res, 503, 'ICC_AUTHENTICATION_UNAVAILABLE', 'ICC staff authentication could not be completed.', requestId);
  }
}
