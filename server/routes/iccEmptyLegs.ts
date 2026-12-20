import { Router, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.ts';
import { sendError, sendSuccess } from '../auth.ts';

import { getSupabaseAdmin } from '../services/supabase.ts';
import { chunkRecipients, sendEmptyLegDistributionEmail } from '../services/emptyLegMailer.ts';
import { enqueueMtlegNotification, dispatchMtlegNotificationOutbox } from '../services/mtlegOutbox.ts';

export const iccEmptyLegsRouter = Router();

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DISTRIBUTION_ACTOR = '15D_MTLEG_DISTRIBUTION';

async function collectRecipients(admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>): Promise<{
  recipients: string[];
  sourceCounts: Record<string, number>;
}> {
  const collected: Array<{ email: string; source: string }> = [];

  // Historical mission contacts are the current client ecosystem source.
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await admin.from('missions')
      .select('client_email')
      .not('client_email', 'is', null)
      .range(offset, offset + 999);
    if (error) throw new Error('MTLEG client audience lookup failed: ' + error.message);
    for (const row of data || []) {
      if (row.client_email) collected.push({ email: String(row.client_email), source: 'MISSION_CLIENT' });
    }
    if (!data || data.length < 1000) break;
  }

  const { data: brokers, error: brokerError } = await admin.from('brokers')
    .select('email')
    .eq('platform_access_status', 'ACTIVE');
  if (brokerError) throw new Error('MTLEG broker audience lookup failed: ' + brokerError.message);
  for (const row of brokers || []) {
    if (row.email) collected.push({ email: String(row.email), source: 'BROKER' });
  }

  const { data: members, error: memberError } = await admin.from('broker_team_members')
    .select('email')
    .eq('is_active', true)
    .eq('member_status', 'ACTIVE');
  if (memberError) throw new Error('MTLEG broker-team audience lookup failed: ' + memberError.message);
  for (const row of members || []) {
    if (row.email) collected.push({ email: String(row.email), source: 'BROKER_TEAM' });
  }

  const seen = new Set<string>();
  const recipients: string[] = [];
  const sourceCounts: Record<string, number> = { MISSION_CLIENT: 0, BROKER: 0, BROKER_TEAM: 0 };
  for (const item of collected) {
    const email = item.email.trim();
    const key = email.toLowerCase();
    if (!EMAIL_PATTERN.test(email) || seen.has(key)) continue;
    seen.add(key);
    recipients.push(email);
    sourceCounts[item.source] += 1;
  }
  return { recipients, sourceCounts };
}


async function getIccInventory(admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>, inventoryId: string, staff: NonNullable<AuthenticatedRequest['iccGovernance']>) {
  const { data: inventory, error } = await admin.from('empty_leg_inventory')
    .select('id,public_reference,organisation_id,operator_id,departure_icao,arrival_icao,aircraft_type,aircraft_registration,departure_window_start,departure_window_end,operator_net_amount,fifteen_d_fee_amount,customer_amount,currency_code,expires_at,status,operator_confirmed_at,aircraft_authorization_id,region_id')
    .eq('id', inventoryId).maybeSingle();
  if (error) throw error;
  if (!inventory) throw new Error('MTLEG_INVENTORY_NOT_FOUND');
  const { data: permitted, error: permissionError } = await admin.rpc('icc_user_has_permission', {
    p_user_id: staff.authUserId,
    p_permission_code: 'empty_leg.manage',
    p_region_id: inventory.region_id,
  });
  if (permissionError || permitted !== true) throw new Error('MTLEG_REGION_PERMISSION_REQUIRED');
  return inventory;
}


iccEmptyLegsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  if (!admin || !staff) return sendError(res, 503, 'MTLEG_QUEUE_UNAVAILABLE', 'ICC MTLEG queue is unavailable.', req.requestId);
  const allowedStatuses = ['SUBMITTED','VALIDATING','VALIDATED','COMMERCIAL_REVIEW','APPROVED','PUBLISHED','INTEREST_RECEIVED','OPERATOR_RECONFIRMATION','OFFERED','CONVERTED','REJECTED','WITHDRAWN','EXPIRED'];
  const requestedStatus = String(req.query.status || '').trim().toUpperCase();
  if (requestedStatus && !allowedStatuses.includes(requestedStatus)) {
    return sendError(res, 400, 'MTLEG_STATUS_FILTER_INVALID', 'Unsupported MTLEG status filter.', req.requestId);
  }
  const { data, error } = await admin.from('empty_leg_inventory')
    .select('id,public_reference,organisation_id,operator_id,aircraft_authorization_id,operator_sector_reference,aircraft_type,aircraft_registration,departure_icao,arrival_icao,departure_window_start,departure_window_end,available_seats,operator_net_amount,currency_code,fifteen_d_fee_amount,customer_amount,pricing_policy_version,pricing_snapshot,status,expires_at,operator_confirmed_at,public_description,internal_notes,created_at,updated_at,region_id')
    .in('status', requestedStatus ? [requestedStatus] : allowedStatuses)
    .order('created_at', { ascending: false }).limit(200);
  if (error) return sendError(res, 503, 'MTLEG_QUEUE_LOOKUP_FAILED', 'MTLEG inventory could not be loaded.', req.requestId);

  const scoped = await Promise.all((data || []).map(async item => {
    const { data: permitted, error: permissionError } = await admin.rpc('icc_user_has_permission', {
      p_user_id: staff.authUserId, p_permission_code: 'empty_leg.manage', p_region_id: item.region_id,
    });
    return !permissionError && permitted === true ? item : null;
  }));
  return sendSuccess(res, 200, scoped.filter(Boolean), req.requestId);
});

iccEmptyLegsRouter.get('/notifications', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  if (!admin || !staff) return sendError(res, 503, 'MTLEG_NOTIFICATIONS_UNAVAILABLE', 'ICC MTLEG notifications are unavailable.', req.requestId);
  const { data, error } = await admin.from('mtleg_notifications')
    .select('id,event_type,title,message,action_path,resource_type,resource_id,read_at,created_at')
    .eq('recipient_user_id', staff.authUserId).eq('recipient_type','ICC')
    .order('created_at',{ascending:false}).limit(100);
  if (error) return sendError(res, 503, 'MTLEG_NOTIFICATIONS_LOOKUP_FAILED', 'ICC MTLEG notifications could not be loaded.', req.requestId);
  return sendSuccess(res, 200, data || [], req.requestId);
});

iccEmptyLegsRouter.post('/notifications/:notificationId/read', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  if (!admin || !staff) return sendError(res, 503, 'MTLEG_NOTIFICATIONS_UNAVAILABLE', 'ICC MTLEG notifications are unavailable.', req.requestId);
  const { data, error } = await admin.from('mtleg_notifications')
    .update({read_at:new Date().toISOString()})
    .eq('id',req.params.notificationId).eq('recipient_user_id',staff.authUserId).eq('recipient_type','ICC')
    .is('read_at',null).select('id,read_at').maybeSingle();
  if (error || !data) return sendError(res,404,'MTLEG_NOTIFICATION_NOT_FOUND','Unread MTLEG notification was not found.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});

iccEmptyLegsRouter.get('/:inventoryId', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  if (!admin || !staff) return sendError(res,503,'MTLEG_DETAIL_UNAVAILABLE','ICC MTLEG detail is unavailable.',req.requestId);
  try {
    const inventory = await getIccInventory(admin,String(req.params.inventoryId),staff);
    const [{data:events,error:eventError},{data:interests,error:interestError}] = await Promise.all([
      admin.from('empty_leg_events').select('*').eq('inventory_id',inventory.id).order('created_at',{ascending:false}).limit(100),
      admin.from('empty_leg_interests').select('id,requester_type,requester_name,requester_email,requested_seats,request_details,status,created_at,updated_at').eq('inventory_id',inventory.id).order('created_at',{ascending:false}).limit(100),
    ]);
    if(eventError||interestError) throw eventError||interestError;
    let public_url: string | null = null;
    if (['PUBLISHED', 'INTEREST_RECEIVED'].includes(String(inventory.status))) {
      try {
        const base = new URL(String(process.env.MTLEG_PUBLIC_URL || '').trim());
        if (base.protocol === 'https:') public_url = new URL('/empty-legs/' + encodeURIComponent(String(inventory.public_reference)), base).toString();
      } catch { /* public hostname is not configured */ }
    }
    return sendSuccess(res,200,{inventory,events:events||[],interests:interests||[],public_url},req.requestId);
  } catch(error) {
    const code=error instanceof Error?error.message:'MTLEG_DETAIL_FAILED';
    return sendError(res,code==='MTLEG_INVENTORY_NOT_FOUND'?404:code==='MTLEG_REGION_PERMISSION_REQUIRED'?403:503,
      code==='MTLEG_INVENTORY_NOT_FOUND'?'MTLEG_INVENTORY_NOT_FOUND':code==='MTLEG_REGION_PERMISSION_REQUIRED'?'MTLEG_REGION_PERMISSION_REQUIRED':'MTLEG_DETAIL_FAILED',
      code==='MTLEG_INVENTORY_NOT_FOUND'?'The MTLEG opportunity was not found.':code==='MTLEG_REGION_PERMISSION_REQUIRED'?'Your ICC identity does not have authority for this MTLEG region.':'MTLEG details could not be loaded.',req.requestId);
  }
});

iccEmptyLegsRouter.post('/:inventoryId/verify', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  const inventoryId = String(req.params.inventoryId || '').trim();
  if (!admin || !staff) return sendError(res, 503, 'MTLEG_VERIFICATION_UNAVAILABLE', 'ICC MTLEG verification is unavailable.', req.requestId);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inventoryId)) {
    return sendError(res, 400, 'MTLEG_INVENTORY_ID_INVALID', 'A valid MTLEG inventory ID is required.', req.requestId);
  }

  const decision = String(req.body?.decision || '').trim().toUpperCase();
  const reason = String(req.body?.reason || '').trim().slice(0, 1200);
  const evidenceRefs = Array.isArray(req.body?.evidence_refs)
    ? req.body.evidence_refs.map((value: unknown) => String(value || '').trim()).filter(Boolean).slice(0, 20)
    : [];
  const checks = {
    orm_identity_verified: req.body?.checks?.orm_identity_verified === true,
    operator_eligibility_verified: req.body?.checks?.operator_eligibility_verified === true,
    aircraft_authorisation_verified: req.body?.checks?.aircraft_authorisation_verified === true,
    repositioning_evidence_reviewed: req.body?.checks?.repositioning_evidence_reviewed === true,
    route_and_time_window_checked: req.body?.checks?.route_and_time_window_checked === true,
    operator_confirmation_current: req.body?.checks?.operator_confirmation_current === true,
    pricing_policy_checked: req.body?.checks?.pricing_policy_checked === true,
    public_disclosure_checked: req.body?.checks?.public_disclosure_checked === true,
  };

  if (!['PASS', 'FAIL', 'REQUEST_INFORMATION'].includes(decision) || !reason ||
      (decision === 'PASS' && (evidenceRefs.length === 0 || Object.values(checks).some(value => !value)))) {
    return sendError(res, 400, 'MTLEG_VERIFICATION_INPUT_INVALID',
      'Provide a decision and reason. PASS requires evidence references and every mandatory verification check.', req.requestId);
  }

  try {
    const inventory = await getIccInventory(admin, inventoryId, staff);
    if (new Date(inventory.expires_at).getTime() <= Date.now()) {
      return sendError(res, 409, 'MTLEG_OPPORTUNITY_EXPIRED', 'Expired inventory cannot pass ICC verification.', req.requestId);
    }
    if (!inventory.operator_confirmed_at || !inventory.aircraft_authorization_id) {
      return sendError(res, 409, 'MTLEG_OPERATOR_EVIDENCE_INCOMPLETE', 'Operator confirmation and aircraft authorisation must be attached before ICC verification.', req.requestId);
    }

    if (decision === 'PASS') {
      if (inventory.status === 'SUBMITTED') {
        const start = await admin.rpc('icc_transition_empty_leg', {
          p_inventory_id: inventoryId, p_to_status: 'VALIDATING', p_actor_user_id: staff.authUserId,
          p_reason: 'ICC began evidence verification for MTLEG inventory.',
          p_idempotency_key: 'mtleg-verify-start:' + inventoryId,
          p_payload: { event_type: 'MTLEG_OFFER_VERIFICATION', decision, icc_code: staff.iccCode },
        });
        if (start.error) throw start.error;
      }
      const { data: current, error: currentError } = await admin.from('empty_leg_inventory')
        .select('status').eq('id', inventoryId).single();
      if (currentError) throw currentError;
      if (current.status === 'VALIDATING') {
        const validated = await admin.rpc('icc_transition_empty_leg', {
          p_inventory_id: inventoryId, p_to_status: 'VALIDATED', p_actor_user_id: staff.authUserId,
          p_reason: 'ICC passed the mandatory MTLEG evidence verification checklist.',
          p_idempotency_key: 'mtleg-validated:' + inventoryId,
          p_payload: { event_type: 'MTLEG_OFFER_VERIFICATION', decision, icc_code: staff.iccCode },
        });
        if (validated.error) throw validated.error;
      } else if (current.status !== 'VALIDATED') {
        return sendError(res, 409, 'MTLEG_VERIFICATION_STATE_INVALID', 'Only submitted or validating MTLEG inventory can pass verification.', req.requestId, { current_status: current.status });
      }
    } else if (decision === 'FAIL') {
      if (!['SUBMITTED', 'VALIDATING', 'COMMERCIAL_REVIEW'].includes(inventory.status)) {
        return sendError(res, 409, 'MTLEG_VERIFICATION_STATE_INVALID', 'This MTLEG record cannot be rejected from its current state.', req.requestId, { current_status: inventory.status });
      }
      const rejected = await admin.rpc('icc_transition_empty_leg', {
        p_inventory_id: inventoryId, p_to_status: 'REJECTED', p_actor_user_id: staff.authUserId,
        p_reason: reason, p_idempotency_key: 'mtleg-rejected:' + inventoryId,
        p_payload: { event_type: 'MTLEG_OFFER_VERIFICATION', decision, icc_code: staff.iccCode },
      });
      if (rejected.error) throw rejected.error;
    }

    const { error: eventError } = await admin.from('empty_leg_events').insert({
      inventory_id: inventoryId, event_type: 'MTLEG_OFFER_VERIFICATION',
      previous_status: inventory.status, new_status: decision === 'PASS' ? 'VALIDATED' : inventory.status,
      actor_type: 'ICC', actor_id: staff.authUserId, reason,
      idempotency_key: 'mtleg-offer-verification:' + inventoryId + ':' + decision,
      payload: { decision, checks, evidence_refs: evidenceRefs, icc_code: staff.iccCode, authority_code: staff.authorityCode, reviewed_at: new Date().toISOString() },
    });
    if (eventError && !String(eventError.message).toLowerCase().includes('duplicate')) throw eventError;

    const { data: org } = await admin.from('organisations').select('business_email,legal_name').eq('id', inventory.organisation_id).maybeSingle();
    const { data: operator } = await admin.from('operators').select('auth_user_id,user_id,contact_email').eq('id',inventory.operator_id).maybeSingle();
    const operatorEmail=String(operator?.contact_email||org?.business_email||'').trim();
    await enqueueMtlegNotification(admin,{
      eventType:'MTLEG_OFFER_VERIFICATION',recipientType:'OPERATOR',
      recipientUserId:String(operator?.auth_user_id||operator?.user_id||'')||null,
      recipientEmail:operatorEmail||null,recipientOrganisationId:inventory.organisation_id,
      title:decision==='PASS'?'MTLEG opportunity passed ICC verification':decision==='FAIL'?'MTLEG opportunity failed ICC verification':'ICC requested more MTLEG information',
      message:reason,actionPath:'/empty-legs/'+inventory.id,resourceType:'MTLEG_INVENTORY',resourceId:inventory.id,
      dedupeKey:'mtleg-icc-verification:'+inventory.id+':'+decision,
      email:operatorEmail?{
        subject:'15D Wings™ | MTLEG ICC verification '+decision.toLowerCase(),
        heading:decision==='PASS'?'Your MTLEG opportunity passed ICC verification.':decision==='FAIL'?'Your MTLEG opportunity did not pass ICC verification.':'ICC requires additional MTLEG information.',
        summary:reason,reference:String(inventory.public_reference),
        actionUrl:String(process.env.APP_URL||'').trim()||null,actionLabel:'OPEN OPERATOR WORKSPACE',
      }:undefined,
    });
    try { await dispatchMtlegNotificationOutbox(admin,20); } catch(error) {
      console.error('[15D MTLEG] ICC verification notification queued for retry.',{inventoryId,message:error instanceof Error?error.message:String(error)});
    }
    return sendSuccess(res, 200, { inventory_id: inventoryId, decision, resulting_status: decision === 'PASS' ? 'VALIDATED' : inventory.status }, req.requestId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'MTLEG verification failed.';
    const code = message === 'MTLEG_INVENTORY_NOT_FOUND' ? 'MTLEG_INVENTORY_NOT_FOUND' :
      message === 'MTLEG_REGION_PERMISSION_REQUIRED' ? 'MTLEG_REGION_PERMISSION_REQUIRED' : 'MTLEG_VERIFICATION_FAILED';
    return sendError(res, code === 'MTLEG_INVENTORY_NOT_FOUND' ? 404 : code === 'MTLEG_REGION_PERMISSION_REQUIRED' ? 403 : 409,
      code, code === 'MTLEG_INVENTORY_NOT_FOUND' ? 'The MTLEG opportunity was not found.' :
      code === 'MTLEG_REGION_PERMISSION_REQUIRED' ? 'Your ICC identity does not have authority for this MTLEG region.' :
      'ICC verification could not be completed. ' + message.slice(0, 180), req.requestId);
  }
});

iccEmptyLegsRouter.post('/:inventoryId/approve', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  const inventoryId = String(req.params.inventoryId || '').trim();
  if (!admin || !staff) return sendError(res, 503, 'MTLEG_APPROVAL_UNAVAILABLE', 'ICC MTLEG approval is unavailable.', req.requestId);
  const reason = String(req.body?.reason || '').trim().slice(0, 1200);
  if (!reason) return sendError(res, 400, 'MTLEG_APPROVAL_REASON_REQUIRED', 'A reason is required for commercial approval.', req.requestId);
  try {
    const inventory = await getIccInventory(admin, inventoryId, staff);
    if (inventory.status !== 'VALIDATED' && inventory.status !== 'COMMERCIAL_REVIEW') {
      return sendError(res, 409, 'MTLEG_NOT_VALIDATED', 'Only ICC-validated MTLEG inventory can enter commercial approval.', req.requestId, { current_status: inventory.status });
    }
    if (inventory.status === 'VALIDATED') {
      const review = await admin.rpc('icc_transition_empty_leg', {
        p_inventory_id: inventoryId, p_to_status: 'COMMERCIAL_REVIEW', p_actor_user_id: staff.authUserId,
        p_reason: 'ICC opened MTLEG commercial review.', p_idempotency_key: 'mtleg-commercial-review:' + inventoryId,
        p_payload: { icc_code: staff.iccCode, authority_code: staff.authorityCode },
      });
      if (review.error) throw review.error;
    }
    const approved = await admin.rpc('icc_transition_empty_leg', {
      p_inventory_id: inventoryId, p_to_status: 'APPROVED', p_actor_user_id: staff.authUserId,
      p_reason: reason, p_idempotency_key: 'mtleg-approved:' + inventoryId,
      p_payload: { event_type: 'MTLEG_INVENTORY_APPROVED', icc_code: staff.iccCode, authority_code: staff.authorityCode },
    });
    if (approved.error) throw approved.error;
    await admin.from('empty_leg_events').insert({
      inventory_id: inventoryId, event_type: 'MTLEG_INVENTORY_APPROVED',
      previous_status: 'VALIDATED', new_status: 'APPROVED', actor_type: 'ICC', actor_id: staff.authUserId,
      reason, idempotency_key: 'mtleg-inventory-approved:' + inventoryId,
      payload: { icc_code: staff.iccCode, authority_code: staff.authorityCode, approved_at: new Date().toISOString() },
    });
    const { data: org } = await admin.from('organisations').select('business_email').eq('id', inventory.organisation_id).maybeSingle();
    const { data: operator } = await admin.from('operators').select('auth_user_id,user_id,contact_email').eq('id',inventory.operator_id).maybeSingle();
    const operatorEmail=String(operator?.contact_email||org?.business_email||'').trim();
    await enqueueMtlegNotification(admin,{
      eventType:'MTLEG_INVENTORY_APPROVED',recipientType:'OPERATOR',
      recipientUserId:String(operator?.auth_user_id||operator?.user_id||'')||null,
      recipientEmail:operatorEmail||null,recipientOrganisationId:inventory.organisation_id,
      title:'MTLEG opportunity approved for publication',
      message:'ICC has approved the opportunity commercially. It is not public yet; publication and distribution are the next controlled step.',
      actionPath:'/empty-legs/'+inventory.id,resourceType:'MTLEG_INVENTORY',resourceId:inventory.id,
      dedupeKey:'mtleg-inventory-approved:'+inventory.id+':operator',
      email:operatorEmail?{
        subject:'15D Wings™ | MTLEG opportunity approved',
        heading:'Your MTLEG opportunity has been approved for publication.',
        summary:'ICC has approved the opportunity commercially. It is not yet public; publication and distribution are the next controlled step.',
        reference:String(inventory.public_reference),actionUrl:String(process.env.APP_URL||'').trim()||null,
        actionLabel:'OPEN OPERATOR WORKSPACE',
      }:undefined,
    });
    try { await dispatchMtlegNotificationOutbox(admin,20); } catch(error) {
      console.error('[15D MTLEG] ICC approval notification queued for retry.',{inventoryId,message:error instanceof Error?error.message:String(error)});
    }
    return sendSuccess(res, 200, { inventory_id: inventoryId, status: 'APPROVED' }, req.requestId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'MTLEG approval failed.';
    return sendError(res, 409, 'MTLEG_APPROVAL_FAILED', 'Commercial approval could not be completed. ' + message.slice(0, 180), req.requestId);
  }
});


iccEmptyLegsRouter.post(
  '/:inventoryId/publish',
  async (req: AuthenticatedRequest, res: Response) => {
    const admin = getSupabaseAdmin();
    const staff = req.iccGovernance;
    const inventoryId = String(req.params.inventoryId || '').trim();
    const publicBaseUrl = String(process.env.MTLEG_PUBLIC_URL || '').trim().replace(/\/+$/, '');

    if (!admin || !staff) {
      sendError(res, 503, 'MTLEG_DISTRIBUTION_UNAVAILABLE', 'Empty-leg publication services are unavailable.', req.requestId);
      return;
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inventoryId)) {
      sendError(res, 400, 'MTLEG_INVENTORY_ID_INVALID', 'A valid empty-leg inventory ID is required.', req.requestId);
      return;
    }
    if (!publicBaseUrl) {
      sendError(res, 503, 'MTLEG_PUBLIC_URL_NOT_CONFIGURED', 'The public client opportunity URL has not been configured. No publication transition was made.', req.requestId);
      return;
    }

    let publicOrigin: URL;
    try {
      publicOrigin = new URL(publicBaseUrl);
      if (publicOrigin.protocol !== 'https:') throw new Error('HTTPS required');
    } catch {
      sendError(res, 503, 'MTLEG_PUBLIC_URL_INVALID', 'The public client opportunity URL must be a valid HTTPS URL.', req.requestId);
      return;
    }

    try {
      const { data: inventory, error: inventoryError } = await admin.from('empty_leg_inventory')
        .select('id,public_reference,organisation_id,operator_id,aircraft_type,aircraft_registration,departure_icao,arrival_icao,departure_window_start,departure_window_end,available_seats,customer_amount,currency_code,public_description,expires_at,status,operator_confirmed_at,region_id')
        .eq('id', inventoryId)
        .maybeSingle();
      if (inventoryError) throw inventoryError;
      if (!inventory) {
        sendError(res, 404, 'MTLEG_INVENTORY_NOT_FOUND', 'The empty-leg opportunity was not found.', req.requestId);
        return;
      }
      if (!inventory.operator_confirmed_at) {
        sendError(res, 409, 'MTLEG_OPERATOR_CONFIRMATION_REQUIRED', 'An operator-confirmed opportunity is required before publication.', req.requestId);
        return;
      }
      if (new Date(inventory.expires_at).getTime() <= Date.now()) {
        sendError(res, 409, 'MTLEG_OPPORTUNITY_EXPIRED', 'The opportunity has expired and cannot be published.', req.requestId);
        return;
      }
      if (!['APPROVED', 'PUBLISHED'].includes(String(inventory.status))) {
        sendError(res, 409, 'MTLEG_APPROVAL_REQUIRED', 'The opportunity must pass ICC validation and commercial approval before publication.', req.requestId, {
          current_status: inventory.status,
          required_status: 'APPROVED',
        });
        return;
      }

      const { data: permitted, error: permissionError } = await admin.rpc('icc_user_has_permission', {
        p_user_id: staff.authUserId,
        p_permission_code: 'empty_leg.manage',
        p_region_id: inventory.region_id,
      });
      if (permissionError || permitted !== true) {
        sendError(res, 403, 'MTLEG_REGION_PERMISSION_REQUIRED', 'Your ICC identity does not have empty-leg publication authority for this region.', req.requestId, {
          region_id: inventory.region_id,
        });
        return;
      }

      const { recipients, sourceCounts } = await collectRecipients(admin);
      if (recipients.length === 0) {
        sendError(res, 409, 'MTLEG_DISTRIBUTION_AUDIENCE_EMPTY', 'No valid client or broker email recipients were found.', req.requestId);
        return;
      }

      // The database transition is the authoritative publication gate.
      if (inventory.status === 'APPROVED') {
        const { error: transitionError } = await admin.rpc('icc_transition_empty_leg', {
          p_inventory_id: inventoryId,
          p_to_status: 'PUBLISHED',
          p_actor_user_id: staff.authUserId,
          p_reason: 'ICC approved publication of operator-confirmed MTLEG opportunity.',
          p_idempotency_key: 'mtleg-publish:' + inventoryId,
          p_payload: { source: 'ICC_EMPTY_LEG_PUBLICATION_API', icc_code: staff.iccCode, authority_code: staff.authorityCode },
        });
        if (transitionError) {
          sendError(res, 409, 'MTLEG_PUBLICATION_TRANSITION_REJECTED', 'The database rejected the empty-leg publication transition.', req.requestId, {
            reason: transitionError.message,
          });
          return;
        }
      }

      const publicUrl = new URL('/empty-legs/' + encodeURIComponent(String(inventory.public_reference)), publicOrigin).toString();
      const batches = chunkRecipients(recipients);
      let deliveredBatches = 0;
      let skippedBatches = 0;
      const failures: Array<{ batch: number; reason: string }> = [];

      for (let index = 0; index < batches.length; index += 1) {
        const batchNumber = index + 1;
        const idempotencyKey = 'mtleg:' + inventoryId + ':distribution:' + batchNumber;
        const { data: priorEvent, error: priorEventError } = await admin.from('empty_leg_events')
          .select('id')
          .eq('inventory_id', inventoryId)
          .eq('idempotency_key', idempotencyKey)
          .maybeSingle();
        if (priorEventError) throw priorEventError;
        if (priorEvent) {
          skippedBatches += 1;
          continue;
        }

        const result = await sendEmptyLegDistributionEmail({
          recipients: batches[index],
          publicUrl,
          departureIcao: inventory.departure_icao,
          arrivalIcao: inventory.arrival_icao,
          departureWindowStart: inventory.departure_window_start,
          departureWindowEnd: inventory.departure_window_end,
          aircraftType: inventory.aircraft_type,
          aircraftRegistration: inventory.aircraft_registration,
          availableSeats: inventory.available_seats,
          customerAmount: inventory.customer_amount,
          currencyCode: inventory.currency_code,
          publicDescription: inventory.public_description,
          inventoryReference: String(inventory.public_reference),
          batchNumber,
        });
        if (!result.dispatched) {
          failures.push({ batch: batchNumber, reason: result.reason || 'GAS mail relay did not accept the message' });
          continue;
        }

        const { error: eventError } = await admin.from('empty_leg_events').insert({
          inventory_id: inventoryId,
          event_type: 'DISTRIBUTION_EMAIL_SENT',
          previous_status: null,
          new_status: 'PUBLISHED',
          actor_type: 'SYSTEM',
          actor_id: DISTRIBUTION_ACTOR,
          reason: 'Branded MTLEG opportunity notification accepted by GAS mail relay.',
          idempotency_key: idempotencyKey,
          payload: {
            batch_number: batchNumber,
            recipient_count: batches[index].length,
            audience_source_counts: sourceCounts,
            template: 'MTLEG_CONFIRMED_OPPORTUNITY',
            public_reference: inventory.public_reference,
          },
        });
        if (eventError) throw new Error('Email accepted but distribution audit event could not be recorded: ' + eventError.message);
        deliveredBatches += 1;
      }

      if (failures.length > 0) {
        sendError(res, 502, 'MTLEG_DISTRIBUTION_PARTIAL', 'The opportunity is published, but one or more email batches were not accepted. Retry this endpoint to resume failed batches.', req.requestId, {
          delivered_batches: deliveredBatches,
          skipped_batches: skippedBatches,
          failed_batches: failures,
          total_batches: batches.length,
          recipient_count: recipients.length,
        });
        return;
      }

      sendSuccess(res, 200, {
        inventory_id: inventoryId,
        public_reference: inventory.public_reference,
        status: 'PUBLISHED',
        public_url: publicUrl,
        recipient_count: recipients.length,
        audience_source_counts: sourceCounts,
        delivered_batches: deliveredBatches,
        skipped_batches: skippedBatches,
      }, req.requestId);
    } catch (error) {
      console.error('[15D ICC] Empty-leg publication and distribution failed.', {
        inventoryId,
        actorId: staff.authUserId,
        message: error instanceof Error ? error.message : String(error),
      });
      sendError(res, 500, 'MTLEG_PUBLICATION_FAILED', 'Empty-leg publication and branded distribution could not be completed.', req.requestId);
    }
  },
);


// ICC intervention is reserved for exceptions and published-listing integrity incidents.
iccEmptyLegsRouter.post('/:inventoryId/intervene', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const staff = req.iccGovernance;
  const inventoryId = String(req.params.inventoryId || '').trim();
  const action = String(req.body?.action || '').trim().toUpperCase();
  const reason = String(req.body?.reason || '').trim().slice(0, 1200);
  if (!admin || !staff) return sendError(res, 503, 'MTLEG_INTERVENTION_UNAVAILABLE', 'ICC MTLEG intervention is unavailable.', req.requestId);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inventoryId)) {
    return sendError(res, 400, 'MTLEG_INVENTORY_ID_INVALID', 'A valid MTLEG inventory ID is required.', req.requestId);
  }
  if (!['WITHDRAWN', 'UNAVAILABLE'].includes(action) || !reason) {
    return sendError(res, 400, 'MTLEG_INTERVENTION_INPUT_INVALID', 'Choose WITHDRAWN or UNAVAILABLE and provide a reason.', req.requestId);
  }
  try {
    const inventory = await getIccInventory(admin, inventoryId, staff);
    const allowed = action === 'UNAVAILABLE'
      ? ['VALIDATED', 'PUBLISHED', 'INTEREST_RECEIVED', 'OPERATOR_RECONFIRMATION', 'OFFERED']
      : ['SUBMITTED', 'VALIDATING', 'VALIDATED', 'COMMERCIAL_REVIEW', 'APPROVED', 'PUBLISHED', 'INTEREST_RECEIVED', 'OPERATOR_RECONFIRMATION', 'OFFERED'];
    if (!allowed.includes(String(inventory.status))) {
      return sendError(res, 409, 'MTLEG_INTERVENTION_STATE_INVALID', 'This opportunity cannot be changed from its current status.', req.requestId, { current_status: inventory.status });
    }
    const transition = await admin.rpc('icc_transition_empty_leg', {
      p_inventory_id: inventoryId,
      p_to_status: action,
      p_actor_user_id: staff.authUserId,
      p_reason: reason,
      p_idempotency_key: 'mtleg-icc-intervention:' + inventoryId + ':' + action + ':' + reason.slice(0, 80),
      p_payload: { event_type: 'MTLEG_ICC_INTERVENTION', icc_code: staff.iccCode, authority_code: staff.authorityCode, intervention: action },
    });
    if (transition.error) throw transition.error;

    const { data: org } = await admin.from('organisations').select('business_email').eq('id', inventory.organisation_id).maybeSingle();
    const { data: operator } = await admin.from('operators').select('auth_user_id,user_id,contact_email').eq('id', inventory.operator_id).maybeSingle();
    const operatorEmail = String(operator?.contact_email || org?.business_email || '').trim();
    const operatorUserId = String(operator?.auth_user_id || operator?.user_id || '').trim();
    if (operatorEmail || operatorUserId) {
      await enqueueMtlegNotification(admin, {
        eventType: 'MTLEG_ICC_INTERVENTION',
        recipientType: 'OPERATOR',
        recipientUserId: operatorUserId || null,
        recipientEmail: operatorEmail || null,
        recipientOrganisationId: inventory.organisation_id,
        title: action === 'WITHDRAWN' ? '15D Wings™ removed an empty-leg listing' : '15D Wings™ marked an empty leg unavailable',
        message: reason,
        actionPath: '/empty-legs/' + inventory.id,
        resourceType: 'MTLEG_INVENTORY',
        resourceId: inventory.id,
        dedupeKey: 'mtleg-icc-intervention-notice:' + inventory.id + ':' + action,
        email: operatorEmail ? {
          subject: '15D Wings™ | Empty-leg listing intervention',
          heading: action === 'WITHDRAWN' ? 'Your empty-leg listing has been withdrawn.' : 'Your empty-leg listing has been marked unavailable.',
          summary: reason,
          reference: String(inventory.public_reference),
          actionUrl: String(process.env.APP_URL || '').trim() || null,
          actionLabel: 'OPEN OPERATOR WORKSPACE',
        } : undefined,
      });
      try { await dispatchMtlegNotificationOutbox(admin, 20); } catch (error) {
        console.error('[15D MTLEG] ICC intervention notification queued for retry.', {
          inventoryId, message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return sendSuccess(res, 200, { inventory_id: inventoryId, status: action, intervention_recorded: true }, req.requestId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'MTLEG intervention failed.';
    const code = message === 'MTLEG_INVENTORY_NOT_FOUND' ? 'MTLEG_INVENTORY_NOT_FOUND' :
      message === 'MTLEG_REGION_PERMISSION_REQUIRED' ? 'MTLEG_REGION_PERMISSION_REQUIRED' : 'MTLEG_INTERVENTION_FAILED';
    return sendError(res, code === 'MTLEG_INVENTORY_NOT_FOUND' ? 404 : code === 'MTLEG_REGION_PERMISSION_REQUIRED' ? 403 : 409,
      code, code === 'MTLEG_INVENTORY_NOT_FOUND' ? 'The MTLEG opportunity was not found.' :
      code === 'MTLEG_REGION_PERMISSION_REQUIRED' ? 'Your ICC identity does not have authority for this MTLEG region.' :
      'ICC intervention could not be completed. ' + message.slice(0, 180), req.requestId);
  }
});
