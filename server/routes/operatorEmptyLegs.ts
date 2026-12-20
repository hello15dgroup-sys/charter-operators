import crypto from 'node:crypto';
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
    const publicBase = String(process.env.MTLEG_PUBLIC_URL || '').trim();
    const items = (data || []).map(item => {
      let public_url: string | null = null;
      if (['PUBLISHED', 'INTEREST_RECEIVED'].includes(String(item.status)) && publicBase) {
        try {
          const base = new URL(publicBase);
          if (base.protocol === 'https:') public_url = new URL('/empty-legs/' + encodeURIComponent(String(item.public_reference)), base).toString();
        } catch { /* fail closed when the public hostname is not configured */ }
      }
      return { ...item, public_url };
    });
    sendSuccess(res, 200, items, req.requestId);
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

  const publicBase = String(process.env.MTLEG_PUBLIC_URL || '').trim();
  let publicOrigin: URL;
  try {
    publicOrigin = new URL(publicBase);
    if (publicOrigin.protocol !== 'https:') throw new Error('HTTPS required');
  } catch {
    sendError(res, 503, 'MTLEG_PUBLIC_URL_NOT_CONFIGURED',
      'The public Empty Leg hostname must be configured with a valid HTTPS URL before an opportunity can be published.', req.requestId);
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

  const publication = await admin.rpc('mtleg_publish_operator_submission', {
    p_inventory_id: inventory.id,
    p_organisation_id: auth.organisationId,
    p_orm_operator_id: context.operator.id,
    p_operator_user_id: auth.userId,
  });

  if (publication.error || publication.data?.success !== true) {
    const reason = publication.error?.message || 'The automatic publication gate did not confirm success.';
    await admin.from('empty_leg_events').insert({
      inventory_id: inventory.id,
      event_type: 'MTLEG_AUTO_PUBLICATION_BLOCKED',
      previous_status: 'SUBMITTED',
      new_status: 'SUBMITTED',
      actor_type: 'SYSTEM',
      actor_id: 'MTLEG_AUTO_PUBLISH',
      reason: 'System validation could not complete automatic publication. ICC exception review is required.',
      idempotency_key: 'mtleg-auto-publication-blocked:' + inventory.id,
      payload: { error: reason.slice(0, 240), publication_mode: 'AUTOMATIC_AFTER_SYSTEM_VALIDATION' },
    });
    const { data: exceptionStaff } = await admin.from('icc_staff')
      .select('auth_user_id')
      .eq('account_status', 'ACTIVE').eq('employment_status', 'ACTIVE');
    for (const member of exceptionStaff || []) {
      if (!member.auth_user_id) continue;
      const { data: authUser } = await admin.auth.admin.getUserById(String(member.auth_user_id));
      const email = String(authUser?.user?.email || '').trim();
      await enqueueMtlegNotification(admin, {
        eventType: 'MTLEG_AUTO_PUBLICATION_BLOCKED',
        recipientType: 'ICC',
        recipientEmail: email || null,
        recipientUserId: String(member.auth_user_id),
        title: 'MTLEG publication exception requires attention',
        message: context.org.legal_name + ' submitted ' + departure + ' to ' + arrival +
          ', but a system publication check did not complete. The opportunity is not public.',
        actionPath: '/empty-legs/' + inventory.id,
        resourceType: 'MTLEG_INVENTORY',
        resourceId: String(inventory.id),
        dedupeKey: 'mtleg-auto-publication-blocked:' + inventory.id + ':icc:' + member.auth_user_id,
      });
    }
    return sendSuccess(res, 201, {
      inventory: { ...inventory, status: 'SUBMITTED' },
      publication_status: 'EXCEPTION_REVIEW_REQUIRED',
      public_url: null,
    }, req.requestId);
  }

  const publicUrl = new URL('/empty-legs/' + encodeURIComponent(String(inventory.public_reference)), publicOrigin).toString();
  const publishedInventory = { ...inventory, status: 'PUBLISHED', public_url: publicUrl };
  const { data: iccStaff, error: staffError } = await admin.from('icc_staff')
    .select('id,auth_user_id,icc_code,authority_code')
    .eq('account_status', 'ACTIVE').eq('employment_status', 'ACTIVE');
  if (staffError) {
    await admin.from('empty_leg_events').insert({
      inventory_id: inventory.id, event_type: 'MTLEG_ICC_NOTIFICATION_QUEUE_FAILED',
      actor_type: 'SYSTEM', actor_id: 'MTLEG_OUTBOX',
      reason: 'ICC oversight notification audience could not be resolved.',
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
      } catch { /* notification remains useful without a link */ }
    }
    await enqueueMtlegNotification(admin, {
      eventType: 'MTLEG_AUTO_PUBLISHED',
      recipientType: 'ICC',
      recipientUserId: String(member.auth_user_id),
      recipientEmail: email,
      title: 'MTLEG opportunity automatically published',
      message: context.org.legal_name + ' submitted ' + departure + ' to ' + arrival +
        '. System validation passed and the opportunity is now public. ICC oversight is required only if an exception is identified.',
      actionPath: '/empty-legs/' + inventory.id,
      resourceType: 'MTLEG_INVENTORY',
      resourceId: String(inventory.id),
      dedupeKey: 'mtleg-auto-published:' + inventory.id + ':icc:' + member.auth_user_id,
      email: {
        subject: '15D Wings™ | MTLEG opportunity published',
        heading: 'A new operator-declared empty-leg opportunity is now public.',
        summary: context.org.legal_name + ' submitted ' + departure + ' to ' + arrival +
          '. Automated identity, eligibility, aircraft-authorisation, schedule and pricing checks passed. No routine ICC approval was required.',
        reference: String(inventory.public_reference),
        actionUrl,
        actionLabel: 'OPEN ICC OVERSIGHT',
      },
    });
    queued += 1;
  }
  let dispatch = { claimed: 0, sent: 0, retrying: 0 };
  try {
    dispatch = await dispatchMtlegNotificationOutbox(admin, 25);
  } catch (error) {
    console.error('[15D MTLEG] ICC oversight notification dispatch deferred.', {
      inventoryId: inventory.id,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  await admin.from('empty_leg_events').insert({
    inventory_id: inventory.id,
    event_type: 'MTLEG_ICC_OVERSIGHT_NOTIFIED',
    actor_type: 'SYSTEM',
    actor_id: 'MTLEG_OUTBOX',
    reason: 'ICC was notified for oversight; publication did not require manual ICC approval.',
    payload: { recipients_queued: queued, email_sent: dispatch.sent, email_retrying: dispatch.retrying },
  });

  sendSuccess(res, 201, {
    inventory: publishedInventory,
    publication_status: 'PUBLISHED',
    public_url: publicUrl,
    icc_oversight_notifications_queued: queued,
    emails_sent: dispatch.sent,
    emails_pending_retry: dispatch.retrying,
  }, req.requestId);
});


operatorEmptyLegsRouter.get('/interests', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_DATABASE_UNAVAILABLE', 'MTLEG services are unavailable.', req.requestId);
  try {
    await getOrmReadyContext(auth, admin);
    const { data: inventory, error: inventoryError } = await admin.from('empty_leg_inventory')
      .select('id,public_reference,departure_icao,arrival_icao,aircraft_type,available_seats,status,expires_at')
      .eq('organisation_id', auth.organisationId);
    if (inventoryError) throw inventoryError;
    const inventoryIds = (inventory || []).map(item => String(item.id));
    if (!inventoryIds.length) return sendSuccess(res, 200, [], req.requestId);
    const { data: interests, error: interestError } = await admin.from('empty_leg_interests')
      .select('id,inventory_id,requester_type,requester_name,requester_email,requested_seats,request_details,status,created_at')
      .in('inventory_id', inventoryIds)
      .order('created_at', { ascending: false }).limit(150);
    if (interestError) throw interestError;
    const inventoryById = new Map((inventory || []).map(item => [String(item.id), item]));
    const result = (interests || []).map(item => ({
      ...item,
      inventory: inventoryById.get(String(item.inventory_id)) || null,
    }));
    return sendSuccess(res, 200, result, req.requestId);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'MTLEG_INTEREST_LIST_FAILED';
    if (code.startsWith('ORM_') || code.startsWith('OCC_')) return sendReadinessError(res, code, req.requestId);
    return sendError(res, 503, 'MTLEG_INTEREST_LIST_FAILED', 'Customer interests could not be loaded.', req.requestId);
  }
});

operatorEmptyLegsRouter.post('/interests/:interestId/offer', async (req: AuthenticatedRequest, res: Response) => {
  const auth = req.auth!;
  if (!hasPermission(auth, 'SUBMIT_QUOTE') || !['ORG_OWNER', 'ADMIN', 'OPS_MANAGER'].includes(auth.role)) {
    return sendError(res, 403, 'MTLEG_OFFER_PERMISSION_REQUIRED', 'Your operator role cannot issue MTLEG offers.', req.requestId);
  }
  const admin = getSupabaseAdmin();
  if (!admin) return sendError(res, 503, 'MTLEG_DATABASE_UNAVAILABLE', 'MTLEG services are unavailable.', req.requestId);

  let context: Awaited<ReturnType<typeof getOrmReadyContext>>;
  try { context = await getOrmReadyContext(auth, admin); }
  catch (error) {
    sendReadinessError(res, error instanceof Error ? error.message : 'ORM_READINESS_CHECK_FAILED', req.requestId);
    return;
  }

  const interestId = String(req.params.interestId || '').trim();
  const confirmationReference = String(req.body?.operator_confirmation_reference || '').trim();
  const validHours = Math.max(1, Math.min(48, Number(req.body?.valid_hours || 12)));
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(interestId) || !confirmationReference) {
    return sendError(res, 400, 'MTLEG_OFFER_INPUT_INVALID', 'A valid interest ID and fresh operator confirmation reference are required.', req.requestId);
  }

  const { data: interest, error: interestError } = await admin.from('empty_leg_interests')
    .select('id,inventory_id,requester_type,requester_name,requester_email,broker_id,requested_seats,request_details,status')
    .eq('id', interestId).maybeSingle();
  if (interestError || !interest) return sendError(res, 404, 'MTLEG_INTEREST_NOT_FOUND', 'The customer interest was not found.', req.requestId);

  const { data: inventory, error: inventoryError } = await admin.from('empty_leg_inventory')
    .select('id,public_reference,organisation_id,operator_id,departure_icao,arrival_icao,departure_window_start,departure_window_end,aircraft_type,aircraft_registration,available_seats,operator_net_amount,currency_code,fifteen_d_fee_amount,customer_amount,pricing_policy_version,pricing_snapshot,status,expires_at')
    .eq('id', interest.inventory_id).eq('organisation_id', auth.organisationId).maybeSingle();
  if (inventoryError || !inventory) return sendError(res, 404, 'MTLEG_INVENTORY_NOT_FOUND', 'The opportunity does not belong to this operator organisation.', req.requestId);
  if (!['PUBLISHED', 'INTEREST_RECEIVED', 'OPERATOR_RECONFIRMATION'].includes(String(inventory.status)) ||
      !['RECEIVED', 'QUALIFYING', 'OPERATOR_RECONFIRMATION'].includes(String(interest.status))) {
    return sendError(res, 409, 'MTLEG_INTEREST_NOT_OFFERABLE', 'This interest or inventory is no longer eligible for a formal offer.', req.requestId, {
      inventory_status: inventory.status, interest_status: interest.status,
    });
  }
  if (Number(interest.requested_seats) > Number(inventory.available_seats) ||
      new Date(inventory.expires_at).getTime() <= Date.now()) {
    return sendError(res, 409, 'MTLEG_CAPACITY_OR_EXPIRY_BLOCK', 'The requested passenger capacity is unavailable or the opportunity has expired.', req.requestId);
  }

  const reconfirm = await admin.rpc('operator_reconfirm_empty_leg', {
    p_inventory_id: inventory.id,
    p_organisation_id: auth.organisationId,
    p_orm_operator_id: context.operator.id,
    p_operator_user_id: auth.userId,
    p_confirmation_reference: confirmationReference,
  });
  if (reconfirm.error) return sendError(res, 409, 'MTLEG_RECONFIRMATION_REJECTED', 'The database rejected operator availability reconfirmation.', req.requestId, { reason: reconfirm.error.message });

  const priorSnapshot = (inventory.pricing_snapshot || {}) as Record<string, unknown>;
  const fxRate = Number(priorSnapshot.fxUsdPerCurrencyUnit);
  const vatRate = Number(priorSnapshot.vatRate);
  const processingRate = Number(priorSnapshot.processingRate);
  if (!Number.isFinite(fxRate) || fxRate <= 0 || !Number.isFinite(vatRate) || vatRate < 0 ||
      !Number.isFinite(processingRate) || processingRate < 0) {
    return sendError(res, 503, 'MTLEG_PRICING_SNAPSHOT_INVALID', 'The inventory pricing snapshot is incomplete. ICC must return the listing for correction.', req.requestId);
  }

  let pricing;
  try {
    pricing = calculateMtlegPricing({
      operatorNetAmount: Number(inventory.operator_net_amount),
      currencyCode: String(inventory.currency_code),
      usdPerCurrencyUnit: fxRate,
      vatRate,
      processingRate,
    });
  } catch (error) {
    return sendError(res, 409, 'MTLEG_OFFER_PRICING_FAILED', error instanceof Error ? error.message : 'The formal offer could not be priced.', req.requestId);
  }

  const now = Date.now();
  const validUntil = new Date(Math.min(
    now + validHours * 60 * 60 * 1000,
    new Date(inventory.expires_at).getTime(),
  )).toISOString();
  if (Date.parse(validUntil) <= now) return sendError(res, 409, 'MTLEG_OFFER_EXPIRED', 'No valid offer window remains.', req.requestId);

  const { data: offer, error: offerError } = await admin.from('empty_leg_offers').insert({
    interest_id: interest.id,
    inventory_id: inventory.id,
    operator_confirmed_at: new Date().toISOString(),
    operator_reconfirmed_at: new Date().toISOString(),
    operator_confirmation_reference: confirmationReference.slice(0, 180),
    offer_currency: inventory.currency_code,
    operator_net_amount: pricing.operatorNetAmount,
    fifteen_d_fee_amount: pricing.platformFeeAmount,
    total_client_amount: pricing.customerTotal,
    vat_amount: pricing.vatAmount,
    payment_processing_amount: pricing.processingAmount,
    pricing_policy_version: pricing.policyVersion,
    pricing_snapshot: pricing,
    payment_status: 'NOT_INITIATED',
    status: 'ISSUED',
    valid_until: validUntil,
    created_by: auth.userId,
    offer_version: 1,
  }).select('id,interest_id,inventory_id,offer_currency,operator_net_amount,fifteen_d_fee_amount,total_client_amount,vat_amount,payment_processing_amount,pricing_policy_version,pricing_snapshot,status,payment_status,valid_until,created_at').single();

  if (offerError || !offer) return sendError(res, 409, 'MTLEG_FORMAL_OFFER_CREATE_FAILED', 'The formal offer could not be created.', req.requestId);

  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const { error: tokenError } = await admin.from('mtleg_customer_access_tokens').insert({
    offer_id: offer.id,
    interest_id: interest.id,
    email: interest.requester_email.toLowerCase(),
    token_hash: tokenHash,
    expires_at: validUntil,
  });
  if (tokenError) {
    await admin.from('empty_leg_offers').update({ status: 'WITHDRAWN' }).eq('id', offer.id);
    return sendError(res, 503, 'MTLEG_OFFER_ACCESS_TOKEN_FAILED', 'A secure customer offer access link could not be created.', req.requestId);
  }

  const issued = await admin.rpc('operator_issue_mtleg_offer', {
    p_inventory_id: inventory.id,
    p_interest_id: interest.id,
    p_offer_id: offer.id,
    p_organisation_id: auth.organisationId,
    p_orm_operator_id: context.operator.id,
    p_operator_user_id: auth.userId,
  });
  if (issued.error) {
    await admin.from('mtleg_customer_access_tokens').update({ revoked_at: new Date().toISOString() }).eq('offer_id', offer.id);
    await admin.from('empty_leg_offers').update({ status: 'WITHDRAWN' }).eq('id', offer.id);
    return sendError(res, 409, 'MTLEG_OFFER_TRANSITION_REJECTED', 'The database rejected formal offer issuance.', req.requestId, { reason: issued.error.message });
  }

  const publicBase = String(process.env.MTLEG_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  let customerUrl: string | null = null;
  if (publicBase) {
    try {
      const base = new URL(publicBase);
      if (base.protocol === 'https:') {
        customerUrl = new URL('/mtleg/offer/' + encodeURIComponent(offer.id) + '?token=' + encodeURIComponent(rawToken), base).toString();
      }
    } catch { /* no unsafe or guessed email link */ }
  }

  await enqueueMtlegNotification(admin, {
    eventType: 'MTLEG_FORMAL_OFFER_ISSUED',
    recipientType: 'CLIENT',
    recipientEmail: interest.requester_email,
    title: 'Your MTLEG formal offer is ready',
    message: 'The operator has reconfirmed availability and issued a customer-specific offer. Review the terms and payment options before accepting.',
    actionPath: customerUrl,
    resourceType: 'MTLEG_OFFER',
    resourceId: String(offer.id),
    dedupeKey: 'mtleg-offer-issued:' + offer.id + ':client',
    email: {
      subject: '15D Wings™ | Your empty-leg offer is ready',
      heading: 'Your customer-specific MTLEG offer is ready for review.',
      summary: 'The operator has reconfirmed availability for ' + inventory.departure_icao + ' to ' + inventory.arrival_icao +
        '. Review the offer, validity window and payment terms. The opportunity is not booked until payment is verified and the mission is activated.',
      reference: String(inventory.public_reference),
      actionUrl: customerUrl,
      actionLabel: 'REVIEW FORMAL OFFER',
    },
  });

  const { data: operatorRow } = await admin.from('operators')
    .select('auth_user_id,user_id,contact_email')
    .eq('id', context.operator.id).maybeSingle();
  const operatorUserId = String(operatorRow?.auth_user_id || operatorRow?.user_id || auth.userId);
  const operatorEmail = String(operatorRow?.contact_email || context.org.business_email || auth.email);
  await enqueueMtlegNotification(admin, {
    eventType: 'MTLEG_FORMAL_OFFER_ISSUED',
    recipientType: 'OPERATOR',
    recipientUserId: operatorUserId,
    recipientEmail: operatorEmail,
    recipientOrganisationId: auth.organisationId,
    title: 'MTLEG formal offer issued',
    message: 'A customer-specific offer was issued and its secure review link was sent to the requester.',
    actionPath: '/empty-legs/offers/' + offer.id,
    resourceType: 'MTLEG_OFFER',
    resourceId: String(offer.id),
    dedupeKey: 'mtleg-offer-issued:' + offer.id + ':operator',
    email: {
      subject: '15D Wings™ | MTLEG offer issued',
      heading: 'A customer-specific MTLEG offer has been issued.',
      summary: 'The formal offer for ' + inventory.departure_icao + ' to ' + inventory.arrival_icao + ' is now awaiting customer review.',
      reference: String(inventory.public_reference),
      actionUrl: String(process.env.APP_URL || '').trim() || null,
      actionLabel: 'OPEN OPERATOR WORKSPACE',
    },
  });

  if (interest.broker_id) {
    const { data: broker } = await admin.from('brokers').select('id,email').eq('id', interest.broker_id).maybeSingle();
    if (broker?.email) {
      await enqueueMtlegNotification(admin, {
        eventType: 'MTLEG_FORMAL_OFFER_ISSUED',
        recipientType: 'BROKER',
        recipientEmail: broker.email,
        title: 'MTLEG offer issued for your client',
        message: 'The operator has issued a formal MTLEG offer for the opportunity you introduced. The client has received the secure offer link.',
        actionPath: '/mtleg/offers/' + offer.id,
        resourceType: 'MTLEG_OFFER',
        resourceId: String(offer.id),
        dedupeKey: 'mtleg-offer-issued:' + offer.id + ':broker',
        email: {
          subject: '15D Wings™ | MTLEG offer issued for your client',
          heading: 'The operator has issued the formal offer.',
          summary: 'The customer-specific offer is now with your client for review. Do not collect payment outside the approved 15D payment workflow.',
          reference: String(inventory.public_reference),
          actionUrl: customerUrl,
          actionLabel: 'VIEW CUSTOMER OFFER',
        },
      });
    }
  }

  let dispatch = { claimed: 0, sent: 0, retrying: 0 };
  try { dispatch = await dispatchMtlegNotificationOutbox(admin, 25); } catch (error) {
    console.error('[15D MTLEG] Offer notification dispatch deferred.', { offerId: offer.id, message: error instanceof Error ? error.message : String(error) });
  }

  return sendSuccess(res, 201, {
    offer,
    customer_link_dispatched: Boolean(customerUrl),
    notification_emails_sent: dispatch.sent,
    notification_emails_pending_retry: dispatch.retrying,
  }, req.requestId);
});
