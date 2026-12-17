import { Router, type Response } from 'express';
import type { AuthenticatedRequest } from '../auth.ts';
import { hasPermission, sendError, sendSuccess } from '../auth.ts';
import { getSupabaseAdmin } from '../services/supabase.ts';
import { calculateMtlegPricing } from '../services/mtlegPricing.ts';
import { enqueueMtlegNotification, dispatchMtlegNotificationOutbox } from '../services/mtlegOutbox.ts';

export const operatorEmptyLegsRouter = Router();

function readRate(name: string): number | null {
  const raw = String(process.env[name] || '').trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value < 1 ? value : null;
}

function readPositiveRate(name: string): number | null {
  const raw = String(process.env[name] || '').trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function getOrmReadyContext(auth: NonNullable<AuthenticatedRequest['auth']>, admin: NonNullable<ReturnType<typeof getSupabaseAdmin>>) {
  const { data: org, error: orgError } = await admin.from('organisations')
    .select('id,orm_operator_id,standing,closure_status,business_email,legal_name')
    .eq('id', auth.organisationId).maybeSingle();
  if (orgError || !org) throw new Error('OCC_ORGANISATION_NOT_FOUND');
  if (!org.orm_operator_id || String(org.orm_operator_id) !== String(auth.ormOperatorUuid || '')) {
    throw new Error('ORM_IDENTITY_LINK_REQUIRED');
  }
  if (org.standing !== 'ACTIVE' || org.closure_status !== 'NONE') throw new Error('OCC_ORGANISATION_NOT_IN_GOOD_STANDING');

  const { data: operator, error: operatorError } = await admin.from('operators')
    .select('id,is_active,is_verified,is_frozen,status,compliance_status')
    .eq('id', org.orm_operator_id).maybeSingle();
  if (operatorError || !operator) throw new Error('ORM_OPERATOR_NOT_FOUND');
  if (!operator.is_active || !operator.is_verified || operator.is_frozen) throw new Error('ORM_OPERATOR_NOT_ACTIVE');
  const { data: eligible, error: eligibilityError } = await admin.rpc('operator_is_orm_eligible', {
    p_operator_id: org.orm_operator_id,
  });
  if (eligibilityError || eligible !== true) throw new Error('ORM_OPERATOR_NOT_READY');
  return { org, operator };
}

function sendReadinessError(res: Response, code: string, requestId?: string) {
  const messages: Record<string, string> = {
    OCC_ORGANISATION_NOT_FOUND: 'The operator organisation could not be verified.',
    ORM_IDENTITY_LINK_REQUIRED: 'This OCC organisation is not linked to its authenticated ORM operator identity.',
    OCC_ORGANISATION_NOT_IN_GOOD_STANDING: 'The OCC organisation must be active and clear of closure restrictions.',
    ORM_OPERATOR_NOT_FOUND: 'The linked ORM operator identity could not be found.',
    ORM_OPERATOR_NOT_ACTIVE: 'The ORM operator identity is inactive, unverified or frozen.',
    ORM_OPERATOR_NOT_READY: 'The ORM readiness assessment has not approved this operator for MTLEG submissions.',
  };
  sendError(res, 403, code, messages[code] || 'ORM readiness could not be confirmed.', requestId);
}

operatorEmptyLegsRouter.get('/notifications', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_NOTIFICATIONS_UNAVAILABLE', 'MTLEG notifications are unavailable.', req.requestId);
  const auth = req.auth!;
  const { data, error } = await admin.from('mtleg_notifications')
    .select('id,event_type,recipient_type,title,message,action_path,resource_type,resource_id,read_at,created_at')
    .eq('recipient_user_id', auth.userId)
    .in('recipient_type', ['OPERATOR','BROKER','TREASURY','STRATEGIC_AUTHORITY'])
    .order('created_at', { ascending: false }).limit(100);
  if (error) return sendError(res, 503, 'MTLEG_NOTIFICATIONS_LOOKUP_FAILED', 'MTLEG notifications could not be loaded.', req.requestId);
  return sendSuccess(res, 200, data || [], req.requestId);
});

operatorEmptyLegsRouter.post('/notifications/:notificationId/read', async (req: AuthenticatedRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_NOTIFICATIONS_UNAVAILABLE', 'MTLEG notifications are unavailable.', req.requestId);
  const { data, error } = await admin.from('mtleg_notifications')
    .update({ read_at: new Date().toISOString() })
    .eq('id', req.params.notificationId)
    .eq('recipient_user_id', req.auth!.userId)
    .is('read_at', null)
    .select('id,read_at').maybeSingle();
  if (error || !data) return sendError(res, 404, 'MTLEG_NOTIFICATION_NOT_FOUND', 'Unread MTLEG notification was not found for this operator account.', req.requestId);
  return sendSuccess(res, 200, data, req.requestId);
});

operatorEmptyLegsRouter.get('/eligibility', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_QUOTE') || !['ORG_OWNER', 'ADMIN', 'OPS_MANAGER'].includes(auth.role)) {
    sendError(res, 403, 'MTLEG_SUBMISSION_PERMISSION_REQUIRED', 'Your operator role cannot submit MTLEG opportunities.', req.requestId);
    return;
  }
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_DATABASE_UNAVAILABLE', 'MTLEG services are unavailable.', req.requestId);
  try {
    const { org, operator } = await getOrmReadyContext(auth, admin);
    const { data: authorizations, error } = await admin.from('operator_aircraft_authorizations')
      .select('id,aircraft_id,authority_type,authority_reference,verification_status,valid_from,valid_until')
      .eq('operator_id', String(operator.id))
      .eq('verification_status', 'VERIFIED')
      .lte('valid_from', new Date().toISOString());
    if (error) throw error;
    const usable = (authorizations || []).filter(item =>
      !item.valid_until || new Date(item.valid_until).getTime() >= Date.now() + 60_000
    );
    sendSuccess(res, 200, {
      enabled: true,
      organisation_id: org.id,
      orm_operator_id: operator.id,
      orm_ready: true,
      aircraft_authorizations: usable,
      pricing_policy: { version: 'MTLEG_NET_FLOOR_12_V1', floor_usd: 600, rate: 0.12, crossover_usd: 5000 },
      pricing_configuration_ready: readRate('MTLEG_VAT_RATE') !== null &&
        readRate('MTLEG_PROCESSING_RATE_BANK_TRANSFER') !== null,
      ngn_fx_configured: readPositiveRate('MTLEG_USD_PER_NGN') !== null,
    }, req.requestId);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'ORM_READINESS_CHECK_FAILED';
    sendReadinessError(res, code, req.requestId);
  }
});

operatorEmptyLegsRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_DATABASE_UNAVAILABLE', 'MTLEG services are unavailable.', req.requestId);
  try {
    await getOrmReadyContext(auth, admin);
    const { data, error } = await admin.from('empty_leg_inventory')
      .select('id,public_reference,aircraft_type,aircraft_registration,departure_icao,arrival_icao,departure_window_start,departure_window_end,available_seats,operator_net_amount,currency_code,fifteen_d_fee_amount,customer_amount,status,expires_at,operator_confirmed_at,created_at')
      .eq('organisation_id', auth.organisationId)
      .order('created_at', { ascending: false }).limit(100);
    if (error) throw error;
    sendSuccess(res, 200, data || [], req.requestId);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'MTLEG_LIST_FAILED';
    if (code.startsWith('ORM_') || code.startsWith('OCC_')) return sendReadinessError(res, code, req.requestId);
    sendError(res, 503, 'MTLEG_LIST_FAILED', 'MTLEG opportunities could not be loaded.', req.requestId);
  }
});

operatorEmptyLegsRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_QUOTE') || !['ORG_OWNER', 'ADMIN', 'OPS_MANAGER'].includes(auth.role)) {
    sendError(res, 403, 'MTLEG_SUBMISSION_PERMISSION_REQUIRED', 'Your operator role cannot submit MTLEG opportunities.', req.requestId);
    return;
  }
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_DATABASE_UNAVAILABLE', 'MTLEG services are unavailable.', req.requestId);

  let context: Awaited<ReturnType<typeof getOrmReadyContext>>;
  try {
    context = await getOrmReadyContext(auth, admin);
  } catch (error) {
    sendReadinessError(res, error instanceof Error ? error.message : 'ORM_READINESS_CHECK_FAILED', req.requestId);
    return;
  }

  const body = req.body || {};
  const aircraftAuthorizationId = String(body.aircraft_authorization_id || '').trim();
  const departure = String(body.departure_icao || '').trim().toUpperCase();
  const arrival = String(body.arrival_icao || '').trim().toUpperCase();
  const aircraftType = String(body.aircraft_type || '').trim();
  const aircraftRegistration = String(body.aircraft_registration || '').trim().toUpperCase();
  const operatorReference = String(body.operator_confirmation_reference || '').trim();
  const currency = String(body.currency_code || '').trim().toUpperCase();
  const operatorNet = Number(body.operator_net_amount);
  const seats = Number(body.available_seats);
  const departureStart = new Date(String(body.departure_window_start || ''));
  const departureEnd = new Date(String(body.departure_window_end || ''));
  const expiresAt = new Date(String(body.expires_at || ''));
  const confirms = body.operator_confirms_availability === true;

  if (!aircraftAuthorizationId || !/^[A-Z0-9]{4}$/.test(departure) ||
      !/^[A-Z0-9]{4}$/.test(arrival) || departure === arrival || !aircraftType ||
      !operatorReference || !confirms || !['USD', 'NGN'].includes(currency) ||
      !Number.isFinite(operatorNet) || operatorNet <= 0 || !Number.isInteger(seats) || seats < 1 ||
      !Number.isFinite(departureStart.getTime()) || !Number.isFinite(departureEnd.getTime()) ||
      !Number.isFinite(expiresAt.getTime()) || departureStart.getTime() <= Date.now() ||
      departureEnd < departureStart || expiresAt.getTime() <= Date.now() ||
      expiresAt.getTime() > departureStart.getTime()) {
    sendError(res, 400, 'MTLEG_SUBMISSION_INVALID',
      'Provide valid ICAO route, aircraft, seat capacity, operator net, future UTC departure window, earlier expiry, confirmation reference and explicit operator availability attestation.', req.requestId);
    return;
  }

  const { data: authorization, error: authorizationError } = await admin.from('operator_aircraft_authorizations')
    .select('id,aircraft_id,verification_status,valid_from,valid_until')
    .eq('id', aircraftAuthorizationId)
    .eq('operator_id', String(context.operator.id))
    .eq('verification_status', 'VERIFIED')
    .maybeSingle();
  if (authorizationError || !authorization ||
      new Date(authorization.valid_from).getTime() > Date.now() ||
      (authorization.valid_until && new Date(authorization.valid_until).getTime() < departureStart.getTime())) {
    sendError(res, 409, 'MTLEG_VERIFIED_AIRCRAFT_AUTH_REQUIRED',
      'Select an aircraft with verified operator authorisation valid through the departure window.', req.requestId);
    return;
  }

  const vatRate = readRate('MTLEG_VAT_RATE');
  const processingRate = readRate('MTLEG_PROCESSING_RATE_BANK_TRANSFER');
  const usdPerCurrencyUnit = currency === 'USD' ? 1 : readPositiveRate('MTLEG_USD_PER_NGN');
  if (vatRate === null || processingRate === null || usdPerCurrencyUnit === null) {
    sendError(res, 503, 'MTLEG_PRICING_CONFIGURATION_REQUIRED',
      'MTLEG tax, bank-transfer processing and NGN FX configuration must be completed before a priced opportunity can be submitted.', req.requestId);
    return;
  }

  let pricing;
  try {
    pricing = calculateMtlegPricing({
      operatorNetAmount: operatorNet,
      currencyCode: currency,
      usdPerCurrencyUnit,
      vatRate,
      processingRate,
    });
  } catch (error) {
    sendError(res, 400, 'MTLEG_PRICING_CALCULATION_FAILED',
      error instanceof Error ? error.message : 'MTLEG pricing could not be calculated.', req.requestId);
    return;
  }

  const { data: inventory, error: insertError } = await admin.from('empty_leg_inventory').insert({
    organisation_id: auth.organisationId,
    operator_id: context.operator.id,
    aircraft_authorization_id: authorization.id,
    operator_sector_reference: operatorReference,
    aircraft_registration: aircraftRegistration || null,
    aircraft_type: aircraftType,
    departure_icao: departure,
    arrival_icao: arrival,
    departure_window_start: departureStart.toISOString(),
    departure_window_end: departureEnd.toISOString(),
    available_seats: seats,
    operator_net_amount: pricing.operatorNetAmount,
    currency_code: currency,
    fifteen_d_fee_amount: pricing.platformFeeAmount,
    customer_amount: pricing.customerTotal,
    pricing_model: 'HYBRID',
    pricing_policy_version: pricing.policyVersion,
    pricing_snapshot: pricing,
    status: 'SUBMITTED',
    operator_confirmed_at: new Date().toISOString(),
    expires_at: expiresAt.toISOString(),
    public_description: String(body.public_description || '').trim().slice(0, 1200) || null,
    internal_notes: String(body.internal_notes || '').trim().slice(0, 2000) || null,
    created_by_user_id: auth.userId,
  }).select('id,public_reference,departure_icao,arrival_icao,departure_window_start,departure_window_end,aircraft_type,aircraft_registration,available_seats,operator_net_amount,currency_code,fifteen_d_fee_amount,customer_amount,pricing_policy_version,pricing_snapshot,status,expires_at').single();

  if (insertError || !inventory) {
    sendError(res, 409, 'MTLEG_INVENTORY_CREATE_FAILED', 'The MTLEG opportunity could not be saved.', req.requestId);
    return;
  }

  await admin.from('empty_leg_events').insert({
    inventory_id: inventory.id,
    event_type: 'MTLEG_INVENTORY_SUBMITTED',
    previous_status: null,
    new_status: 'SUBMITTED',
    actor_type: 'OPERATOR',
    actor_id: auth.userId,
    reason: 'Operator submitted an explicitly confirmed MTLEG opportunity.',
    idempotency_key: 'mtleg-submit:' + inventory.id,
    payload: {
      organisation_id: auth.organisationId,
      orm_operator_id: context.operator.id,
      aircraft_authorization_id: authorization.id,
      operator_confirmation_reference: operatorReference,
      operator_attestation: true,
      pricing_policy_version: pricing.policyVersion,
    },
  });

  const { data: iccStaff, error: staffError } = await admin.from('icc_staff')
    .select('id,auth_user_id,icc_code,authority_code')
    .eq('account_status', 'ACTIVE').eq('employment_status', 'ACTIVE');
  if (staffError) {
    await admin.from('empty_leg_events').insert({
      inventory_id: inventory.id, event_type: 'MTLEG_ICC_NOTIFICATION_QUEUE_FAILED',
      actor_type: 'SYSTEM', actor_id: 'MTLEG_OUTBOX',
      reason: 'ICC staff audience could not be resolved.',
      payload: { error: staffError.message.slice(0, 180) },
    });
  }

  let queued = 0;
  for (const member of iccStaff || []) {
    if (!member.auth_user_id) continue;
    const { data: authUser } = await admin.auth.admin.getUserById(String(member.auth_user_id));
    const email = String(authUser?.user?.email || '').trim();
    if (!email) continue;
    const actionBase = String(process.env.MTLEG_ICC_WORKSPACE_URL || '').trim();
    let actionUrl: string | null = null;
    if (actionBase) {
      try {
        const url = new URL(actionBase);
        if (url.protocol === 'https:') {
          url.searchParams.set('mtleg_inventory', String(inventory.id));
          actionUrl = url.toString();
        }
      } catch { /* fail closed: the notification remains useful without a link */ }
    }
    await enqueueMtlegNotification(admin, {
      eventType: 'MTLEG_INVENTORY_SUBMITTED',
      recipientType: 'ICC',
      recipientUserId: String(member.auth_user_id),
      recipientEmail: email,
      title: 'MTLEG opportunity requires verification',
      message: context.org.legal_name + ' submitted ' + departure + ' to ' + arrival + '. It is not public until verification and commercial approval are complete.',
      actionPath: '/empty-legs/' + inventory.id,
      resourceType: 'MTLEG_INVENTORY',
      resourceId: String(inventory.id),
      dedupeKey: 'mtleg-inventory-submitted:' + inventory.id + ':icc:' + member.auth_user_id,
      email: {
        subject: '15D Wings™ | MTLEG submitted for ICC verification',
        heading: 'A confirmed empty-leg opportunity requires ICC verification.',
        summary: context.org.legal_name + ' submitted ' + departure + ' to ' + arrival +
          '. The opportunity is not public and cannot be requested until ICC verification and commercial approval are complete.',
        reference: String(inventory.public_reference),
        actionUrl,
        actionLabel: 'OPEN ICC MTLEG REVIEW',
      },
    });
    queued += 1;
  }
  let dispatch = { claimed: 0, sent: 0, retrying: 0 };
  try {
    dispatch = await dispatchMtlegNotificationOutbox(admin, 25);
  } catch (error) {
    console.error('[15D MTLEG] Immediate notification dispatch deferred.', {
      inventoryId: inventory.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  await admin.from('empty_leg_events').insert({
    inventory_id: inventory.id,
    event_type: 'MTLEG_ICC_NOTIFICATION_QUEUED',
    actor_type: 'SYSTEM',
    actor_id: 'MTLEG_OUTBOX',
    reason: 'ICC dashboard notifications and durable email delivery were queued.',
    payload: { recipients_queued: queued, email_sent: dispatch.sent, email_retrying: dispatch.retrying },
  });

  sendSuccess(res, 201, { inventory, icc_notifications_queued: queued, emails_sent: dispatch.sent, emails_pending_retry: dispatch.retrying }, req.requestId);
});
