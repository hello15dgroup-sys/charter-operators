import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import {
  hashPassword,
  issueSessionToken,
  requirePlatformAdmin,
  sendError,
  sendSuccess,
  type AuthenticatedRequest,
} from '../auth.ts';
import {
  isMailerConfigured,
  notifyOperatorByOrganisation,
  sendAccessCodeInvitationEmail,
} from '../services/mailer.ts';
import { getPersistenceDiagnostics, persistStoreNow } from '../services/persistence.ts';
import { getSupabaseAdmin } from '../services/supabase.ts';
import { listSupabaseOperatorAccessCodes } from '../services/operatorAccessCodes.ts';
import { classifyRoute, resolveAirportByCode } from '../services/airfields.ts';
import { computeReadinessAndEligibility } from '../stateEngine.ts';
import { assessMissionIntegrity } from '../services/missionIntegrity.ts';
import { requireIccMissionRead, requireIccPermission } from '../iccAuth.ts';
import { createAuditEvent, store, syncDocumentExpirations } from '../store.ts';

export const adminRouter = Router();
export const missionIntegrityRouter = Router();

// One-time first-run Platform Admin bootstrap (only active when 0 platform admins exist)
adminRouter.post('/bootstrap', async (req, res) => {
  try {
    const existingAdmin = store.users.some((u) => u.is_platform_admin);
    if (existingAdmin) {
      sendError(
        res,
        409,
        'PLATFORM_ADMIN_ALREADY_CONFIGURED',
        'A 15D Platform Administrator account has already been configured. Please sign in.',
      );
      return;
    }

    const email = String(req.body?.email || '').trim().toLowerCase();
    const fullName = String(req.body?.full_name || '').trim();
    const password = String(req.body?.password || '');

    if (!email || !fullName || password.length < 12) {
      sendError(
        res,
        400,
        'INVALID_BOOTSTRAP_INPUT',
        'Valid email, full name, and password (min 12 characters) are required.',
      );
      return;
    }

    if (store.users.some((u) => u.email === email)) {
      sendError(res, 409, 'EMAIL_ALREADY_REGISTERED', 'Email address is already registered.');
      return;
    }

    const userId = `adm_${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const passwordHash = await hashPassword(password);
    store.users.push({
      id: userId,
      email,
      first_name: fullName.split(' ')[0] || 'Platform',
      last_name: fullName.split(' ').slice(1).join(' ') || 'Admin',
      full_name: fullName,
      phone: '',
      password_hash: passwordHash,
      password_configured: true,
      auth_source: 'BOOTSTRAP',
      email_verified: true,
      email_verify_token: null,
      password_reset_token: null,
      mfa_enabled: false,
      account_status: 'ACTIVE',
      is_platform_admin: true,
      created_at: now,
    });

    await persistStoreNow();
    const adminClient = getSupabaseAdmin();
    if (adminClient) {
      await adminClient.from('occ_auth_credentials').upsert(
        {
          user_id: userId,
          password_hash: passwordHash,
          email_verified_at: now,
          password_changed_at: now,
          mfa_enabled: false,
          updated_at: now,
        },
        { onConflict: 'user_id' },
      );
    }
    const token = await issueSessionToken(userId, '__PLATFORM__', req.headers['user-agent']);
    sendSuccess(res, 201, {
      token,
      user: {
        id: userId,
        email,
        full_name: fullName,
        is_platform_admin: true,
        organisation_id: '__PLATFORM__',
      },
    });
  } catch (err) {
    sendError(
      res,
      503,
      'AUTHENTICATION_SERVICE_UNAVAILABLE',
      err instanceof Error ? err.message : 'Platform admin bootstrap service unavailable.',
    );
  }
});

adminRouter.use(requirePlatformAdmin);


adminRouter.get('/operator-sle/agreements', async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'SLE_REGISTRY_UNAVAILABLE', 'The signed operator SLE registry is unavailable.', req.requestId);
    return;
  }
  try {
    const { data: agreements, error } = await client.from('operator_sle_acceptances')
      .select('id,operator_id,organisation_id,signed_by_user_id,signer_name,signer_title,signer_email,notification_cc,agreement_version,agreement_sha256,signature_method,signature_storage_path,signature_sha256,signed_document_storage_path,signed_document_sha256,accepted_at,status')
      .order('accepted_at', { ascending: false }).limit(250);
    if (error) throw error;
    const agreementIds = (agreements || []).map((item: any) => String(item.id));
    const { data: deliveryEvents, error: deliveryError } = await client.from('operator_sle_delivery_events')
      .select('acceptance_id,mail_dispatched,mail_error,created_at')
      .in('acceptance_id', agreementIds.length ? agreementIds : ['00000000-0000-0000-0000-000000000000'])
      .order('created_at', { ascending: false });
    if (deliveryError) throw deliveryError;
    const latestDeliveryByAcceptance = new Map<string, any>();
    for (const event of deliveryEvents || []) {
      const key = String(event.acceptance_id);
      if (!latestDeliveryByAcceptance.has(key)) latestDeliveryByAcceptance.set(key, event);
    }
    const organisationIds = [...new Set((agreements || []).map((item: any) => String(item.organisation_id)))];
    const operatorIds = [...new Set((agreements || []).map((item: any) => String(item.operator_id)))];
    const [{ data: organisations, error: orgError }, { data: operators, error: operatorError }] = await Promise.all([
      client.from('organisations').select('id,legal_name,incorporation_country,business_email').in('id', organisationIds.length ? organisationIds : ['__none__']),
      client.from('operators').select('id,operator_id,company_name').in('id', operatorIds.length ? operatorIds : ['00000000-0000-0000-0000-000000000000']),
    ]);
    if (orgError || operatorError) throw orgError || operatorError;
    const orgById = new Map((organisations || []).map((item: any) => [String(item.id), item]));
    const operatorById = new Map((operators || []).map((item: any) => [String(item.id), item]));
    const items = await Promise.all((agreements || []).map(async (item: any) => {
      const [document, signature] = await Promise.all([
        client.storage.from('operator-sle-private').createSignedUrl(item.signed_document_storage_path, 3600, { download: '15D-Wings-Operator-SLE-' + item.agreement_version + '.html' }),
        client.storage.from('operator-sle-private').createSignedUrl(item.signature_storage_path, 3600, { download: '15D-Wings-Operator-SLE-Signature.' + String(item.signature_storage_path).split('.').pop() }),
      ]);
      const org: any = orgById.get(String(item.organisation_id)) || {};
      const operator: any = operatorById.get(String(item.operator_id)) || {};
      const delivery: any = latestDeliveryByAcceptance.get(String(item.id)) || {};
      return {
        id: String(item.id),
        operator_uuid: String(item.operator_id),
        operator_code: String(operator.operator_id || ''),
        organisation_id: String(item.organisation_id),
        organisation_name: String(org.legal_name || operator.company_name || 'Unknown operator'),
        incorporation_country: String(org.incorporation_country || ''),
        signer_name: String(item.signer_name),
        signer_title: String(item.signer_title),
        signer_email: String(item.signer_email),
        notification_cc: Array.isArray(item.notification_cc) ? item.notification_cc : [],
        agreement_version: String(item.agreement_version),
        agreement_sha256: String(item.agreement_sha256),
        signature_method: String(item.signature_method),
        accepted_at: String(item.accepted_at),
        mail_dispatched: Boolean(delivery.mail_dispatched),
        mail_error: delivery.mail_error ? String(delivery.mail_error) : null,
        status: String(item.status),
        signed_document_url: document.data?.signedUrl || null,
        signature_url: signature.data?.signedUrl || null,
      };
    }));
    sendSuccess(res, 200, { items, total: items.length }, req.requestId);
  } catch (error) {
    sendError(res, 503, 'SLE_REGISTRY_READ_FAILED', error instanceof Error ? error.message : 'Signed operator SLE records could not be loaded.', req.requestId);
  }
});

adminRouter.get('/overview', async (req: AuthenticatedRequest, res: Response) => {
  const orgSummaries = store.organisations.map((org) => ({
    organisation: org,
    readiness: computeReadinessAndEligibility(org.id),
  }));

  const supabaseCodes = await listSupabaseOperatorAccessCodes();
  const existingExternalIds = new Set(
    store.accessCodes.map((c) => c.external_row_id).filter(Boolean),
  );
  const existingCodes = new Set(store.accessCodes.map((c) => c.code.toUpperCase()));
  const mergedAccessCodes = [
    ...store.accessCodes,
    ...supabaseCodes.filter(
      (sc) =>
        (!sc.external_row_id || !existingExternalIds.has(sc.external_row_id)) &&
        !existingCodes.has(sc.code.toUpperCase()),
    ),
  ];

  sendSuccess(
    res,
    200,
    {
      diagnostics: {
        ...getPersistenceDiagnostics(),
        mailerConfigured: isMailerConfigured(),
      },
      access_codes: mergedAccessCodes,
      organisations: orgSummaries,
      documents: store.documents.filter((d) => d.status !== 'SUPERSEDED'),
      crew_documents: store.crewDocuments.filter((d) => d.status !== 'SUPERSEDED'),
      bases: store.bases,
      aircraft: store.aircraft,
      personnel: store.personnel,
      kyc_applications: store.kycApplications,
      financial_accounts: store.financialAccounts,
      payout_destinations: store.payoutDestinations,
      missions: store.missions,
      mission_payouts: store.missionPayouts,
      withdrawals: store.withdrawals,
    },
    req.requestId,
  );
});

adminRouter.get('/orm/operators', async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'ORM_REGISTRY_UNAVAILABLE', 'The ORM operator registry is not available.', req.requestId);
    return;
  }
  try {
    const [{ data: operators, error: operatorError }, { data: organisations, error: organisationError }] = await Promise.all([
      client.from('operators')
        .select('id,operator_id,company_name,contact_email,status,is_active,is_verified,compliance_status,role_state,score_band,integrity_index,academic_score,academic_status,academic_completed_at,academic_assessment_version')
        .order('operator_id', { ascending: true }),
      client.from('organisations').select('id,legal_name,business_email,orm_operator_id'),
    ]);
    if (operatorError) throw operatorError;
    if (organisationError) throw organisationError;
    const linkedByOperator = new Map<string, string>();
    for (const row of organisations || []) {
      if (row.orm_operator_id) linkedByOperator.set(String(row.orm_operator_id), String(row.id));
    }
    const items = await Promise.all((operators || []).map(async (operator: any) => {
      const { data: eligible, error: eligibilityError } = await client.rpc('operator_is_orm_eligible', {
        p_operator_id: operator.id,
      });
      if (eligibilityError) throw eligibilityError;
      return {
        id: String(operator.id),
        operator_id: String(operator.operator_id),
        company_name: String(operator.company_name),
        contact_email: String(operator.contact_email || ''),
        status: String(operator.status),
        is_active: Boolean(operator.is_active),
        is_verified: Boolean(operator.is_verified),
        compliance_status: String(operator.compliance_status),
        role_state: String(operator.role_state || 'UNASSIGNED'),
        score_band: String(operator.score_band || 'UNASSESSED'),
        integrity_index: operator.integrity_index == null ? null : Number(operator.integrity_index),
        academic_score: operator.academic_score == null ? null : Number(operator.academic_score),
        academic_status: String(operator.academic_status || 'NOT_STARTED'),
        academic_completed_at: operator.academic_completed_at ? String(operator.academic_completed_at) : null,
        academic_assessment_version: operator.academic_assessment_version ? String(operator.academic_assessment_version) : null,
        is_orm_eligible: eligible === true,
        linked_organisation_id: linkedByOperator.get(String(operator.id)) || null,
      };
    }));
    sendSuccess(res, 200, {
      items,
      organisations: (organisations || []).map((row: any) => ({
        id: String(row.id),
        legal_name: String(row.legal_name),
        business_email: String(row.business_email),
        orm_operator_id: row.orm_operator_id ? String(row.orm_operator_id) : null,
      })),
    }, req.requestId);
  } catch (error) {
    sendError(res, 503, 'ORM_REGISTRY_LOOKUP_FAILED', error instanceof Error ? error.message : 'Could not load ORM operator identities.', req.requestId);
  }
});

adminRouter.post('/orm/link', async (req: AuthenticatedRequest, res: Response) => {
  const organisationId = String(req.body?.organisation_id || '').trim();
  const ormOperatorId = String(req.body?.orm_operator_id || '').trim();
  if (!organisationId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ormOperatorId)) {
    sendError(res, 400, 'ORM_LINK_INPUT_INVALID', 'Select one existing OCC organisation and one existing ORM operator.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'ORM_REGISTRY_UNAVAILABLE', 'The ORM operator registry is not available.', req.requestId);
    return;
  }
  const { data, error } = await client.rpc('occ_link_existing_organisation_to_orm_operator', {
    p_organisation_id: organisationId,
    p_orm_operator_id: ormOperatorId,
    p_actor_user_id: req.auth!.userId,
  });
  if (error || data !== true) {
    const message = error?.message || 'The ORM identity link was not confirmed.';
    const code = message.includes('ORM_OPERATOR_ALREADY_LINKED') ? 'ORM_OPERATOR_ALREADY_LINKED'
      : message.includes('OCC_ORGANISATION_ALREADY_LINKED') ? 'OCC_ORGANISATION_ALREADY_LINKED'
      : message.includes('ORM_OPERATOR_NOT_FOUND') ? 'ORM_OPERATOR_NOT_FOUND'
      : message.includes('OCC_ORGANISATION_NOT_FOUND') ? 'OCC_ORGANISATION_NOT_FOUND'
      : 'ORM_LINK_FAILED';
    sendError(res, code.endsWith('NOT_FOUND') ? 404 : code.endsWith('ALREADY_LINKED') ? 409 : 503, code,
      code === 'ORM_OPERATOR_ALREADY_LINKED' ? 'That ORM operator is already linked to another OCC organisation.'
        : code === 'OCC_ORGANISATION_ALREADY_LINKED' ? 'That OCC organisation is already linked to a different ORM operator.'
        : code === 'ORM_OPERATOR_NOT_FOUND' ? 'The selected ORM operator could not be found.'
        : code === 'OCC_ORGANISATION_NOT_FOUND' ? 'The selected OCC organisation could not be found.'
        : 'The identity link could not be saved.', req.requestId);
    return;
  }
  const localOrganisation = store.organisations.find((organisation) => organisation.id === organisationId);
  if (localOrganisation) {
    localOrganisation.orm_operator_id = ormOperatorId;
    await persistStoreNow();
  }
  sendSuccess(res, 200, { linked: true, organisation_id: organisationId, orm_operator_id: ormOperatorId }, req.requestId);
});

adminRouter.post('/access-codes', async (req: AuthenticatedRequest, res: Response) => {
  const intendedEmail = String(req.body?.intended_email || '').trim().toLowerCase() || null;
  const intendedOperatorName =
    String(req.body?.intended_operator_name || '').trim() || 'Invited Airline Operator';
  const operatorCategory = 'AIRCRAFT_OPERATOR' as const;
  const validDays = Math.max(1, Math.min(90, Number(req.body?.valid_days || 14)));
  const customCode = String(req.body?.code || '').trim().toUpperCase();
  const ormOperatorId = String(req.body?.orm_operator_id || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ormOperatorId)) {
    sendError(res, 400, 'ORM_OPERATOR_REQUIRED', 'Select an existing ORM operator identity before issuing an OCC invitation.', req.requestId);
    return;
  }
  const client = getSupabaseAdmin();
  if (!client) {
    sendError(res, 503, 'ORM_REGISTRY_UNAVAILABLE', 'The ORM operator registry is not available.', req.requestId);
    return;
  }
  const { data: ormOperator, error: ormLookupError } = await client.from('operators')
    .select('id,operator_id,company_name,contact_email').eq('id', ormOperatorId).maybeSingle();
  if (ormLookupError || !ormOperator) {
    sendError(res, 404, 'ORM_OPERATOR_NOT_FOUND', 'The selected ORM operator identity could not be found.', req.requestId);
    return;
  }
  const { data: existingLink, error: linkLookupError } = await client.from('organisations')
    .select('id').eq('orm_operator_id', ormOperatorId).maybeSingle();
  if (linkLookupError) {
    sendError(res, 503, 'ORM_LINK_LOOKUP_FAILED', 'Could not verify whether this ORM identity is already linked.', req.requestId);
    return;
  }
  if (existingLink) {
    sendError(res, 409, 'ORM_OPERATOR_ALREADY_LINKED', 'This ORM operator already belongs to an OCC organisation.', req.requestId);
    return;
  }

  const generated =
    customCode ||
    `15D-${crypto.randomBytes(2).toString('hex').toUpperCase()}-${crypto
      .randomBytes(2)
      .toString('hex')
      .toUpperCase()}`;

  if (store.accessCodes.some((c) => c.code === generated)) {
    sendError(res, 409, 'ACCESS_CODE_EXISTS', 'That access code already exists.', req.requestId);
    return;
  }

  const targetEmail = intendedEmail || String(ormOperator.contact_email || '').trim().toLowerCase();
  const operatorDisplayName = intendedOperatorName === 'Invited Airline Operator'
    ? String(ormOperator.company_name || intendedOperatorName)
    : intendedOperatorName;
  if (!targetEmail) {
    sendError(res, 400, 'OPERATOR_EMAIL_REQUIRED', 'The selected ORM operator has no contact email. Supply an invitation email before issuing the code.', req.requestId);
    return;
  }
  const expiresAt = new Date(Date.now() + validDays * 86400_000).toISOString();
  const record = {
    id: `ac_code_${crypto.randomUUID().slice(0, 8)}`,
    code: generated,
    operator_category: operatorCategory,
    status: 'ISSUED' as const,
    intended_email: targetEmail,
    intended_operator_name: operatorDisplayName,
    issuing_authority_ref: `ADM-${req.auth!.userId}`,
    broker_id: null,
    expires_at: expiresAt,
    redeemed_at: null,
    redeemed_by_email: null,
    organisation_id: null,
  };
  const { error: invitationInsertError } = await client.from('operator_access_codes').insert({
    email: targetEmail,
    access_code: generated,
    company_name: String(ormOperator.company_name),
    created_at: new Date().toISOString(),
    broker_id: null,
    redeemed_at: null,
    orm_operator_id: ormOperatorId,
    expires_at: expiresAt,
    status: 'ISSUED',
    occ_organisation_id: null,
  });
  if (invitationInsertError) {
    sendError(res, invitationInsertError.code === '23505' ? 409 : 503,
      invitationInsertError.code === '23505' ? 'ACCESS_CODE_EXISTS' : 'ACCESS_CODE_PERSISTENCE_FAILED',
      invitationInsertError.code === '23505' ? 'That access code already exists.' : 'The invitation could not be saved to the operator registry.',
      req.requestId);
    return;
  }
  Object.assign(record, {
    id: `ac_supa_${generated.slice(0, 12)}`,
    orm_operator_id: ormOperatorId,
    source: 'SUPABASE_OPERATOR_ACCESS_CODES' as const,
    external_row_id: generated,
  });
  store.accessCodes.unshift(record);

  let mailResult = { dispatched: false, reason: 'No recipient email supplied' };
  if (targetEmail) {
    const sent = await sendAccessCodeInvitationEmail({
      to: targetEmail,
      operatorName: operatorDisplayName,
      accessCode: generated,
      expiresAt,
      category: operatorCategory,
    });
    mailResult = { dispatched: sent.dispatched, reason: sent.reason || '' };
  }

  sendSuccess(
    res,
    201,
    {
      access_code: record,
      mail_dispatched: mailResult.dispatched,
      mail_notice: mailResult.dispatched
        ? `Invitation emailed to ${targetEmail}.`
        : mailResult.reason || 'Share the access code directly with the operator.',
    },
    req.requestId,
  );
});

adminRouter.post('/access-codes/:id/revoke', async (req: AuthenticatedRequest, res: Response) => {
  const code = store.accessCodes.find((c) => c.id === req.params.id)
    || (await listSupabaseOperatorAccessCodes()).find((c) => c.id === req.params.id);
  if (!code) {
    sendError(res, 404, 'ACCESS_CODE_NOT_FOUND', 'Access code not found.', req.requestId);
    return;
  }
  if (code.source === 'SUPABASE_OPERATOR_ACCESS_CODES' && code.external_row_id) {
    const client = getSupabaseAdmin();
    if (!client) {
      sendError(res, 503, 'ACCESS_CODE_PERSISTENCE_UNAVAILABLE', 'Could not persist invitation revocation.', req.requestId);
      return;
    }
    const { data: revokedRow, error } = await client.from('operator_access_codes')
      .update({ status: 'REVOKED' })
      .eq('access_code', code.code)
      .eq('status', 'ISSUED')
      .is('redeemed_at', null)
      .select('access_code')
      .maybeSingle();
    if (error) {
      sendError(res, 503, 'ACCESS_CODE_PERSISTENCE_FAILED', 'Could not persist invitation revocation.', req.requestId);
      return;
    }
    if (!revokedRow) {
      sendError(res, 409, 'ACCESS_CODE_NOT_REVOCABLE', 'Only an issued, unredeemed invitation can be revoked.', req.requestId);
      return;
    }
  }
  code.status = 'REVOKED';
  sendSuccess(res, 200, code, req.requestId);
});

adminRouter.post('/missions', async (req: AuthenticatedRequest, res: Response) => {
  const organisationId = String(req.body?.organisation_id || '').trim();
  const departureAirport = String(req.body?.departure_airport || '').trim().toUpperCase();
  const arrivalAirport = String(req.body?.arrival_airport || '').trim().toUpperCase();
  const aircraftCategory = String(req.body?.aircraft_category || 'HEAVY').trim().toUpperCase();
  const passengerCount = Math.max(1, Number(req.body?.passenger_count || 6));
  const departureDate = String(req.body?.departure_date || new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10));
  const commercialAmount = String(req.body?.disclosed_commercial_amount || '35000').trim();
  const currency = String(req.body?.currency || 'USD').trim().toUpperCase();
  const requiredCapability = String(req.body?.required_capability || 'IFR / International Charter').trim();

  const org = store.organisations.find((o) => o.id === organisationId);
  if (!org) {
    sendError(res, 404, 'ORGANISATION_NOT_FOUND', 'Target operator not found.', req.requestId);
    return;
  }
  if (!departureAirport || !arrivalAirport) {
    sendError(res, 400, 'INVALID_ROUTE', 'Departure and arrival airport codes are required.', req.requestId);
    return;
  }

  let departureAirportName =
    typeof req.body?.departure_airport_name === 'string' && req.body.departure_airport_name.trim()
      ? req.body.departure_airport_name.trim()
      : undefined;
  let arrivalAirportName =
    typeof req.body?.arrival_airport_name === 'string' && req.body.arrival_airport_name.trim()
      ? req.body.arrival_airport_name.trim()
      : undefined;

  const [depLookup, arrLookup, routeClassificationRes] = await Promise.all([
    departureAirportName ? Promise.resolve(null) : resolveAirportByCode(departureAirport),
    arrivalAirportName ? Promise.resolve(null) : resolveAirportByCode(arrivalAirport),
    classifyRoute({
      departure_airport: departureAirport,
      destination_airport: arrivalAirport,
    }).catch(() => null),
  ]);

  if (!departureAirportName && depLookup?.name) {
    departureAirportName = depLookup.name;
  }
  if (!arrivalAirportName && arrLookup?.name) {
    arrivalAirportName = arrLookup.name;
  }

  const now = new Date().toISOString();
  const missionRef = `15D-FLT-${Math.floor(1000 + Math.random() * 8999)}`;
  const mission = {
    id: `msn_${crypto.randomUUID().slice(0, 8)}`,
    organisation_id: org.id,
    mission_reference: missionRef,
    departure_airport: departureAirport,
    ...(departureAirportName ? { departure_airport_name: departureAirportName } : {}),
    arrival_airport: arrivalAirport,
    ...(arrivalAirportName ? { arrival_airport_name: arrivalAirportName } : {}),
    ...(routeClassificationRes?.classification
      ? { route_classification: routeClassificationRes.classification }
      : {}),
    aircraft_category: aircraftCategory,
    passenger_count: passengerCount,
    departure_date: departureDate,
    operating_window_start: `${departureDate}T08:00:00Z`,
    operating_window_end: `${departureDate}T20:00:00Z`,
    required_capability: requiredCapability,
    disclosed_commercial_amount: commercialAmount,
    currency,
    response_deadline: new Date(Date.now() + 2 * 86400_000).toISOString(),
    status: 'OPEN' as const,
    assigned_aircraft_id: null,
    availability_confirmed: false,
    commitment_confirmed: false,
    latest_heartbeat: null,
    execution_events: [],
    quotes: [],
    acknowledgement_decision: null,
    acknowledgement_at: null,
    decline_reason_code: null,
    pivot_recovery_state: 'NORMAL' as const,
    pivot_operator_notice: null,
    pivot_response_deadline: null,
    recovery_requests: [],
    incidents: [],
    evidence: [],
    activity_log: [
      {
        id: `act_${crypto.randomUUID().slice(0, 6)}`,
        timestamp: now,
        event: `Mission opportunity ${missionRef} (${departureAirport} -> ${arrivalAirport}) published by 15D Sourcing.`,
        actor: req.auth!.fullName,
      },
    ],
    updated_at: now,
  };

  store.missions.unshift(mission);
  store.notifications.unshift({
    id: `ntf_${crypto.randomUUID().slice(0, 6)}`,
    organisation_id: org.id,
    category: 'MISSION',
    title: `New Mission Opportunity: ${departureAirport} → ${arrivalAirport}`,
    summary: `Charter offer ${missionRef} for ${commercialAmount} ${currency} is awaiting your response.`,
    resource_ref: mission.id,
    action_required: 'SUBMIT_QUOTE_OR_ACCEPT',
    read: false,
    created_at: now,
  });

  const depLabel = departureAirportName
    ? `${departureAirport} (${departureAirportName})`
    : departureAirport;
  const arrLabel = arrivalAirportName
    ? `${arrivalAirport} (${arrivalAirportName})`
    : arrivalAirport;

  await notifyOperatorByOrganisation({
    organisationId: org.id,
    title: `New Mission Opportunity: ${departureAirport} → ${arrivalAirport}`,
    subject: `15D Wings™ OCC — Mission Offer ${missionRef} (${departureAirport} → ${arrivalAirport})`,
    summaryLines: [
      `A new charter mission opportunity (${missionRef}) has been published to your command center for review and quoting.`,
    ],
    details: [
      { label: 'Mission Reference', value: missionRef },
      { label: 'Route', value: `${depLabel} → ${arrLabel}` },
      {
        label: 'Route Classification',
        value: routeClassificationRes?.classification
          ? `${routeClassificationRes.classification.jurisdiction_type}${
              routeClassificationRes.classification.permit_required ? ' (Permit Required)' : ''
            }`
          : '',
      },
      { label: 'Departure Date', value: departureDate },
      { label: 'Aircraft Category', value: aircraftCategory },
      { label: 'Passengers', value: String(passengerCount) },
      { label: 'Disclosed Commercial Rate', value: `${commercialAmount} ${currency}` },
      { label: 'Required Capability', value: requiredCapability },
    ],
    ctaLabel: 'Review Mission Offer',
    ctaPath: '/',
    template: 'MISSION_OPPORTUNITY_PUBLISHED',
    metadata: {
      mission_id: mission.id,
      mission_reference: missionRef,
    },
  });

  sendSuccess(res, 201, mission, req.requestId);
});

adminRouter.post('/decisions', async (req: AuthenticatedRequest, res: Response) => {
  const action = String(req.body?.action || '').trim().toUpperCase();
  const resourceId = String(req.body?.resource_id || '').trim();
  const note = String(req.body?.note || '').trim();
  const now = new Date().toISOString();

  if (action === 'APPROVE_DOCUMENT' || action === 'REJECT_DOCUMENT') {
    const doc = store.documents.find((d) => d.id === resourceId);
    if (!doc) {
      sendError(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.', req.requestId);
      return;
    }
    if (action === 'APPROVE_DOCUMENT') {
      doc.status = 'ACCEPTED';
      doc.authenticity_status = 'MANUALLY_REVIEWED';
      doc.rejection_reason = null;
      const latest = doc.versions[doc.versions.length - 1];
      if (latest) {
        latest.status = 'ACCEPTED';
        latest.authenticity_status = 'MANUALLY_REVIEWED';
        latest.reviewed_at = now;
        latest.reviewer_decision_reason = note || 'Approved by 15D Aviation Compliance Desk.';
      }
      if (doc.latest_intelligence) {
        doc.latest_intelligence.authenticity_status = 'MANUALLY_REVIEWED';
      }
    } else {
      doc.status = 'REQUIRES_RESUBMISSION';
      doc.rejection_reason = note || 'Rejected by 15D Aviation Compliance Desk. Please upload a valid replacement.';
    }
    doc.updated_at = now;
    syncDocumentExpirations(doc.organisation_id);
    createAuditEvent({
      request_id: req.requestId!,
      correlation_id: `ADM-DOC-${doc.id}`,
      actor_id: req.auth!.userId,
      actor_role: 'ICC_DESK',
      organisation_id: doc.organisation_id,
      resource_id: doc.id,
      event_type: `PLATFORM_${action}`,
      previous_state: 'UNDER_REVIEW',
      resulting_state: doc.status,
      outcome: 'SUCCESS',
      failure_reason: null,
    });
    await notifyOperatorByOrganisation({
      organisationId: doc.organisation_id,
      title:
        action === 'APPROVE_DOCUMENT'
          ? 'Compliance Document Verified'
          : 'Document Requires Resubmission',
      subject: `15D Wings™ OCC — ${doc.document_type} ${action === 'APPROVE_DOCUMENT' ? 'Approved' : 'Action Required'}`,
      summaryLines: [
        action === 'APPROVE_DOCUMENT'
          ? `Your compliance document (${doc.document_type}) has been reviewed and approved by the 15D ICC Compliance Desk.`
          : `Your compliance document (${doc.document_type}) requires resubmission before compliance clearance.`,
      ],
      details: [
        { label: 'Document Type', value: doc.document_type },
        { label: 'Status', value: doc.status },
        { label: 'Authenticity', value: doc.authenticity_status },
        { label: 'Reviewer Note', value: doc.rejection_reason || '' },
      ],
      ctaLabel: 'Open Compliance Vault',
      ctaPath: '/',
      template: 'DOCUMENT_DECISION',
      metadata: { document_id: doc.id, action },
    });
    sendSuccess(res, 200, doc, req.requestId);
    return;
  }

  if (action === 'APPROVE_CREW_DOCUMENT' || action === 'REJECT_CREW_DOCUMENT') {
    const cdoc = store.crewDocuments.find((c) => c.id === resourceId);
    if (!cdoc) {
      sendError(res, 404, 'CREW_DOCUMENT_NOT_FOUND', 'Crew document not found.', req.requestId);
      return;
    }
    cdoc.status = action === 'APPROVE_CREW_DOCUMENT' ? 'ACCEPTED' : 'REQUIRES_RESUBMISSION';
    cdoc.authenticity_status =
      action === 'APPROVE_CREW_DOCUMENT'
        ? 'MANUALLY_REVIEWED'
        : 'NOT_INDEPENDENTLY_VERIFIED';
    cdoc.rejection_reason = action === 'REJECT_CREW_DOCUMENT' ? note || 'Needs replacement.' : null;
    if (cdoc.latest_intelligence) {
      cdoc.latest_intelligence.authenticity_status =
        cdoc.authenticity_status as 'NOT_INDEPENDENTLY_VERIFIED' | 'MANUALLY_REVIEWED' | 'REGULATORY_AUTHORITY_VERIFIED';
    }
    cdoc.updated_at = now;
    const crew = store.personnel.find((p) => p.id === cdoc.stakeholder_id);
    if (crew) {
      crew.status = action === 'APPROVE_CREW_DOCUMENT' ? 'VERIFIED' : 'SUBMITTED';
      crew.updated_at = now;
    }
    syncDocumentExpirations(cdoc.organisation_id);
    await notifyOperatorByOrganisation({
      organisationId: cdoc.organisation_id,
      title:
        action === 'APPROVE_CREW_DOCUMENT'
          ? 'Crew Credential Verified'
          : 'Crew Credential Requires Attention',
      subject: `15D Wings™ OCC — Crew Document ${action === 'APPROVE_CREW_DOCUMENT' ? 'Approved' : 'Resubmission Required'}`,
      summaryLines: [
        action === 'APPROVE_CREW_DOCUMENT'
          ? `A crew credential (${cdoc.document_type}) has been reviewed and approved for dispatch readiness.`
          : `A crew credential (${cdoc.document_type}) requires a valid replacement.`,
      ],
      details: [
        { label: 'Crew Member', value: crew?.full_name || '' },
        { label: 'Document Type', value: cdoc.document_type },
        { label: 'Status', value: cdoc.status },
        { label: 'Reviewer Note', value: cdoc.rejection_reason || '' },
      ],
      ctaLabel: 'Open Personnel & Crew',
      ctaPath: '/',
      template: 'CREW_DOCUMENT_DECISION',
      metadata: { crew_document_id: cdoc.id, action },
    });
    sendSuccess(res, 200, cdoc, req.requestId);
    return;
  }

  if (action === 'VERIFY_BASE' || action === 'REJECT_BASE') {
    const base = store.bases.find((b) => b.id === resourceId);
    if (!base) {
      sendError(res, 404, 'BASE_NOT_FOUND', 'Operating base not found.', req.requestId);
      return;
    }
    base.status = action === 'VERIFY_BASE' ? 'VERIFIED' : 'REJECTED';
    base.rejection_reason = action === 'REJECT_BASE' ? note || 'Base could not be verified.' : null;
    base.updated_at = now;
    await notifyOperatorByOrganisation({
      organisationId: base.organisation_id,
      title:
        action === 'VERIFY_BASE' ? 'Operating Base Verified' : 'Operating Base Rejected',
      subject: `15D Wings™ OCC — Operating Base ${base.airport_icao} ${base.status}`,
      summaryLines: [
        action === 'VERIFY_BASE'
          ? `Operating base ${base.airport_icao} (${base.airport_name}) has been verified by 15D Operations.`
          : `Operating base ${base.airport_icao} (${base.airport_name}) was not approved.`,
      ],
      details: [
        { label: 'Airport', value: `${base.airport_icao} — ${base.airport_name}` },
        { label: 'Status', value: base.status },
        { label: 'Reason', value: base.rejection_reason || '' },
      ],
      ctaLabel: 'View Operating Bases',
      ctaPath: '/',
      template: 'OPERATING_BASE_DECISION',
      metadata: { base_id: base.id, action },
    });
    sendSuccess(res, 200, base, req.requestId);
    return;
  }

  if (action === 'VERIFY_AIRCRAFT' || action === 'RELEASE_MAINTENANCE' || action === 'FLAG_AOG') {
    const ac = store.aircraft.find((a) => a.id === resourceId);
    if (!ac) {
      sendError(res, 404, 'AIRCRAFT_NOT_FOUND', 'Aircraft not found.', req.requestId);
      return;
    }
    if (action === 'VERIFY_AIRCRAFT') {
      ac.authorisation_status = 'VERIFIED';
      ac.authorisation_reason = null;
    } else if (action === 'RELEASE_MAINTENANCE') {
      ac.maintenance_status = 'MAINTENANCE_READY';
      ac.reported_defects = null;
    } else {
      ac.maintenance_status = 'AOG_DEFECT';
      ac.reported_defects = note || 'Reported technical defect awaiting maintenance release.';
    }
    ac.updated_at = now;
    await notifyOperatorByOrganisation({
      organisationId: ac.organisation_id,
      title: `Fleet Status Updated: ${ac.registration}`,
      subject: `15D Wings™ OCC — Aircraft ${ac.registration} (${action.replace(/_/g, ' ')})`,
      summaryLines: [
        `Aircraft ${ac.registration} (${ac.manufacturer} ${ac.model}) status has been updated by 15D Flight Operations.`,
      ],
      details: [
        { label: 'Registration', value: ac.registration },
        { label: 'Authorisation Status', value: ac.authorisation_status },
        { label: 'Maintenance Status', value: ac.maintenance_status },
        { label: 'Reported Defects', value: ac.reported_defects || '' },
      ],
      ctaLabel: 'Open Fleet Deck',
      ctaPath: '/',
      template: 'AIRCRAFT_STATUS_DECISION',
      metadata: { aircraft_id: ac.id, action },
    });
    sendSuccess(res, 200, ac, req.requestId);
    return;
  }

  if (action === 'APPROVE_MISSION_EVIDENCE' || action === 'REJECT_MISSION_EVIDENCE') {
    for (const msn of store.missions) {
      const ev = msn.evidence.find((e) => e.id === resourceId);
      if (ev) {
        ev.status = action === 'APPROVE_MISSION_EVIDENCE' ? 'ACCEPTED' : 'REJECTED';
        ev.reviewer_note = note || `Decision by 15D Desk: ${ev.status}`;
        msn.updated_at = now;
        await notifyOperatorByOrganisation({
          organisationId: msn.organisation_id,
          title: `Mission Evidence ${ev.status}: ${msn.mission_reference}`,
          subject: `15D Wings™ OCC — Mission Evidence ${ev.status} (${msn.mission_reference})`,
          summaryLines: [
            `Submitted post-flight or assurance evidence for mission ${msn.mission_reference} has been reviewed.`,
          ],
          details: [
            { label: 'Mission Reference', value: msn.mission_reference },
            { label: 'Evidence Type', value: ev.evidence_type },
            { label: 'Decision', value: ev.status },
            ...(ev.reviewer_note ? [{ label: 'Reviewer Note', value: ev.reviewer_note }] : []),
          ],
          ctaLabel: 'View Mission',
          ctaPath: '/',
          template: 'MISSION_EVIDENCE_DECISION',
          metadata: { mission_id: msn.id, evidence_id: ev.id, action },
        });
        sendSuccess(res, 200, ev, req.requestId);
        return;
      }
    }
    sendError(res, 404, 'EVIDENCE_NOT_FOUND', 'Mission evidence item not found.', req.requestId);
    return;
  }

  if (action === 'APPROVE_KYC' || action === 'REQUEST_KYC_INFO' || action === 'REJECT_KYC') {
    const kyc = store.kycApplications.find((k) => k.id === resourceId);
    if (!kyc) {
      sendError(res, 404, 'KYC_NOT_FOUND', 'KYC application not found.', req.requestId);
      return;
    }
    if (action === 'APPROVE_KYC') {
      kyc.status = 'VERIFIED';
      kyc.decided_at = now;
      kyc.additional_info_request = null;
      kyc.rejection_reason = null;
    } else if (action === 'REQUEST_KYC_INFO') {
      kyc.status = 'ADDITIONAL_INFORMATION_REQUIRED';
      kyc.additional_info_request = note || 'Provide updated beneficial ownership document.';
    } else {
      kyc.status = 'REJECTED';
      kyc.rejection_reason = note || 'Financial compliance verification was unsuccessful.';
    }
    kyc.updated_at = now;
    await notifyOperatorByOrganisation({
      organisationId: kyc.organisation_id,
      title: `OFIC Corporate KYC Update: ${kyc.status}`,
      subject: `15D Wings™ OCC — Corporate KYC ${kyc.status}`,
      summaryLines: [
        action === 'APPROVE_KYC'
          ? 'Your OFIC Corporate KYC verification has been approved. Settlement and withdrawal capabilities are unlocked.'
          : action === 'REQUEST_KYC_INFO'
            ? 'Additional information is required to complete your OFIC Corporate KYC review.'
            : 'Your OFIC Corporate KYC application was not approved.',
      ],
      details: [
        { label: 'Legal Entity', value: kyc.legal_entity_name },
        { label: 'KYC Status', value: kyc.status },
        ...(kyc.additional_info_request
          ? [{ label: 'Requested Information', value: kyc.additional_info_request }]
          : []),
        ...(kyc.rejection_reason ? [{ label: 'Reason', value: kyc.rejection_reason }] : []),
      ],
      ctaLabel: 'Open Financial Treasury',
      ctaPath: '/',
      template: 'OFIC_KYC_DECISION',
      metadata: { kyc_id: kyc.id, action },
    });
    sendSuccess(res, 200, kyc, req.requestId);
    return;
  }

  if (action === 'ISSUE_DVA') {
    const dva = store.financialAccounts.find((f) => f.id === resourceId);
    if (!dva) {
      sendError(res, 404, 'DVA_NOT_FOUND', 'Financial account application not found.', req.requestId);
      return;
    }
    dva.status = 'ISSUED';
    dva.issued_at = now;
    dva.issued_account_number_masked = `•••• ${Math.floor(1000 + Math.random() * 8999)}`;
    dva.issued_bank_or_network = dva.network || '15D Partner Settlement Bank';
    dva.updated_at = now;
    await notifyOperatorByOrganisation({
      organisationId: dva.organisation_id,
      title: 'Dedicated Virtual Account Issued',
      subject: `15D Wings™ OCC — Dedicated Settlement Account Issued (${dva.currency_code})`,
      summaryLines: [
        `Your Dedicated Virtual Account (${dva.currency_code}) has been issued and is active for mission settlement.`,
      ],
      details: [
        { label: 'Account Number', value: dva.issued_account_number_masked },
        { label: 'Bank / Network', value: dva.issued_bank_or_network },
        { label: 'Currency', value: dva.currency_code },
        { label: 'Status', value: dva.status },
      ],
      ctaLabel: 'Open Financial Treasury',
      ctaPath: '/',
      template: 'DVA_ISSUED',
      metadata: { dva_id: dva.id, action },
    });
    sendSuccess(res, 200, dva, req.requestId);
    return;
  }

  if (action === 'VERIFY_DESTINATION' || action === 'REJECT_DESTINATION') {
    const dest = store.payoutDestinations.find((d) => d.id === resourceId);
    if (!dest) {
      sendError(res, 404, 'DESTINATION_NOT_FOUND', 'Payout destination not found.', req.requestId);
      return;
    }
    dest.status = action === 'VERIFY_DESTINATION' ? 'VERIFIED' : 'REJECTED';
    dest.verified_at = action === 'VERIFY_DESTINATION' ? now : null;
    dest.rejection_reason = action === 'REJECT_DESTINATION' ? note || 'Account details could not be verified.' : null;
    dest.updated_at = now;
    await notifyOperatorByOrganisation({
      organisationId: dest.organisation_id,
      title: `Payout Destination ${dest.status}`,
      subject: `15D Wings™ OCC — Payout Destination ${dest.label} (${dest.status})`,
      summaryLines: [
        action === 'VERIFY_DESTINATION'
          ? `Your payout destination "${dest.label}" (${dest.account_identifier_masked}) has been verified for withdrawals.`
          : `Your payout destination "${dest.label}" (${dest.account_identifier_masked}) was rejected.`,
      ],
      details: [
        { label: 'Destination', value: `${dest.label} (${dest.account_identifier_masked})` },
        { label: 'Currency', value: dest.currency },
        { label: 'Status', value: dest.status },
        ...(dest.rejection_reason ? [{ label: 'Reason', value: dest.rejection_reason }] : []),
      ],
      ctaLabel: 'Manage Payout Destinations',
      ctaPath: '/',
      template: 'PAYOUT_DESTINATION_DECISION',
      metadata: { destination_id: dest.id, action },
    });
    sendSuccess(res, 200, dest, req.requestId);
    return;
  }

  if (action === 'COMPLETE_MISSION_AND_CREDIT') {
    const msn = store.missions.find((m) => m.id === resourceId);
    if (!msn) {
      sendError(res, 404, 'MISSION_NOT_FOUND', 'Mission not found.', req.requestId);
      return;
    }
    msn.status = 'CONCLUDED';
    msn.pivot_recovery_state = 'CLOSED';
    msn.updated_at = now;
    const gross = Number(msn.quotes[0]?.quoted_amount || msn.disclosed_commercial_amount || 0);
    const payoutId = `pay_${crypto.randomUUID().slice(0, 8)}`;
    store.missionPayouts.unshift({
      id: payoutId,
      organisation_id: msn.organisation_id,
      mission_id: msn.id,
      mission_reference: msn.mission_reference,
      currency: msn.currency,
      gross_amount: gross.toFixed(2),
      deductions_amount: '0.00',
      payable_amount: gross.toFixed(2),
      payout_type: 'MISSION_PAYOUT',
      status: 'SETTLED',
      provider_reference: `PROV-${payoutId.toUpperCase()}`,
      events: [
        {
          timestamp: now,
          status: 'SETTLED',
          note: note || 'Mission completed and settled by 15D Finance Desk.',
        },
      ],
      settled_at: now,
      updated_at: now,
    });
    store.ledgerEntries.unshift({
      id: `ldg_${crypto.randomUUID().slice(0, 8)}`,
      organisation_id: msn.organisation_id,
      currency: msn.currency,
      entry_type: 'MISSION_PAYOUT_CREDIT',
      reference_id: msn.mission_reference,
      amount: gross.toFixed(2),
      direction: 'CREDIT',
      description: `Settlement for completed mission ${msn.mission_reference}`,
      created_at: now,
    });
    await notifyOperatorByOrganisation({
      organisationId: msn.organisation_id,
      title: `Mission Settlement Credited: ${msn.mission_reference}`,
      subject: `15D Wings™ OCC — Mission ${msn.mission_reference} Settled (${gross.toFixed(2)} ${msn.currency})`,
      summaryLines: [
        `Mission ${msn.mission_reference} has been completed and settled. ${gross.toFixed(2)} ${msn.currency} has been credited to your financial ledger.`,
      ],
      details: [
        { label: 'Mission Reference', value: msn.mission_reference },
        { label: 'Credited Amount', value: `${gross.toFixed(2)} ${msn.currency}` },
        { label: 'Provider Reference', value: `PROV-${payoutId.toUpperCase()}` },
        { label: 'Status', value: 'SETTLED' },
      ],
      ctaLabel: 'View Financial Ledger',
      ctaPath: '/',
      template: 'MISSION_SETTLEMENT_CREDITED',
      metadata: { mission_id: msn.id, payout_id: payoutId, action },
    });
    sendSuccess(res, 200, msn, req.requestId);
    return;
  }

  if (action === 'SETTLE_WITHDRAWAL' || action === 'FAIL_WITHDRAWAL') {
    const wd = store.withdrawals.find((w) => w.id === resourceId);
    if (!wd) {
      sendError(res, 404, 'WITHDRAWAL_NOT_FOUND', 'Withdrawal not found.', req.requestId);
      return;
    }
    if (action === 'SETTLE_WITHDRAWAL') {
      wd.status = 'SETTLED';
      wd.provider_reference = `SET-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      wd.events.unshift({
        timestamp: now,
        status: 'SETTLED',
        note: note || 'Payout confirmed by settlement partner.',
      });
      store.ledgerEntries.unshift({
        id: `ldg_${crypto.randomUUID().slice(0, 8)}`,
        organisation_id: wd.organisation_id,
        currency: wd.currency,
        entry_type: 'WITHDRAWAL_SETTLEMENT_DEBIT',
        reference_id: wd.id,
        amount: wd.amount,
        direction: 'DEBIT',
        description: `Settled withdrawal ${wd.id}`,
        created_at: now,
      });
    } else {
      wd.status = 'FAILED';
      wd.failure_reason = note || 'Payout rejected by beneficiary bank.';
      wd.events.unshift({
        timestamp: now,
        status: 'FAILED',
        note: wd.failure_reason,
      });
    }
    wd.updated_at = now;
    await notifyOperatorByOrganisation({
      organisationId: wd.organisation_id,
      title:
        action === 'SETTLE_WITHDRAWAL'
          ? `Withdrawal Settled (${wd.amount} ${wd.currency})`
          : `Withdrawal Failed (${wd.amount} ${wd.currency})`,
      subject: `15D Wings™ OCC — Withdrawal ${wd.id} ${wd.status}`,
      summaryLines: [
        action === 'SETTLE_WITHDRAWAL'
          ? `Your withdrawal request (${wd.id}) for ${wd.amount} ${wd.currency} has been settled.`
          : `Your withdrawal request (${wd.id}) for ${wd.amount} ${wd.currency} failed to settle.`,
      ],
      details: [
        { label: 'Withdrawal ID', value: wd.id },
        { label: 'Amount', value: `${wd.amount} ${wd.currency}` },
        { label: 'Status', value: wd.status },
        ...(wd.provider_reference ? [{ label: 'Settlement Reference', value: wd.provider_reference }] : []),
        ...(wd.failure_reason ? [{ label: 'Failure Reason', value: wd.failure_reason }] : []),
      ],
      ctaLabel: 'Open Treasury & Payouts',
      ctaPath: '/',
      template: 'WITHDRAWAL_DECISION',
      metadata: { withdrawal_id: wd.id, action },
    });
    sendSuccess(res, 200, wd, req.requestId);
    return;
  }

  sendError(res, 400, 'UNSUPPORTED_ADMIN_ACTION', `Unknown admin decision action: ${action}`, req.requestId);
});


async function createPrincipalConfirmationInvitation(
  req: AuthenticatedRequest,
  res: Response,
  scope: { engagementId?: string; declarationId?: string },
) {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'PRINCIPAL_CONFIRMATION_UNAVAILABLE','Principal confirmation service is unavailable.',req.requestId);

  const recipientEmail=String(req.body?.recipient_email||'').trim().toLowerCase();
  const contactSource=String(req.body?.contact_source||'').trim().toUpperCase();
  const contactEvidenceReference=String(req.body?.contact_evidence_reference||'').trim();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)||
     !['INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED'].includes(contactSource)||
     !contactEvidenceReference) {
    return sendError(res,400,'PRINCIPAL_INVITATION_INPUT_INVALID',
      'Provide a valid principal email, independently sourced contact classification and evidence reference.',req.requestId);
  }

  try {
    let missionId='';
    let principalSubjectId='';
    if(scope.engagementId){
      const {data,error}=await client.from('mission_commercial_engagements')
        .select('id,mission_id,principal_subject_id,status')
        .eq('id',scope.engagementId).maybeSingle();
      if(error) throw error;
      if(!data) return sendError(res,404,'COMMERCIAL_ENGAGEMENT_NOT_FOUND','Commercial engagement was not found.',req.requestId);
      missionId=data.mission_id;
      principalSubjectId=data.principal_subject_id;
    } else if(scope.declarationId){
      const {data,error}=await client.from('mission_payment_declarations')
        .select('id,mission_id,principal_subject_id,declaration_status')
        .eq('id',scope.declarationId).maybeSingle();
      if(error) throw error;
      if(!data) return sendError(res,404,'PAYMENT_DECLARATION_NOT_FOUND','Payment declaration was not found.',req.requestId);
      missionId=data.mission_id;
      principalSubjectId=data.principal_subject_id;
    }

    const rawToken=crypto.randomBytes(32).toString('hex');
    const tokenHash=crypto.createHash('sha256').update(rawToken).digest('hex');
    const emailHash=crypto.createHash('sha256').update(recipientEmail).digest('hex');
    const expiresAt=new Date(Date.now()+24*60*60*1000).toISOString();
    const {data:created,error:createError}=await client.rpc('create_mission_principal_confirmation_invitation',{
      p_mission_id:missionId,
      p_engagement_id:scope.engagementId||null,
      p_payment_declaration_id:scope.declarationId||null,
      p_principal_subject_id:principalSubjectId,
      p_recipient_email_hash:emailHash,
      p_contact_source:contactSource,
      p_contact_reference_hash:emailHash,
      p_contact_evidence_reference:contactEvidenceReference.slice(0,500),
      p_token_hash:tokenHash,
      p_expires_at:expiresAt,
      p_created_by_auth_user_id:req.auth!.userId,
    });
    if(createError) {
      const message=String(createError.message||'');
      const code=message.includes('INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED')?'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED':
        message.includes('NOT_CONFIRMABLE')?'PRINCIPAL_CONFIRMATION_SCOPE_NOT_ACTIVE':
        'PRINCIPAL_INVITATION_CREATE_FAILED';
      return sendError(res,409,code,'The principal confirmation invitation could not be issued against the current mission records.',req.requestId);
    }
    return sendSuccess(res,201,{
      invitation_id:created?.invitation_id,
      expires_at:created?.expires_at,
      recipient_email:recipientEmail,
      confirmation_path:'/v1/principal-confirmation/'+rawToken,
      delivery_action:'SEND_USING_PREMIUM_MAIL_STUDIO',
      token_storage:'HASH_ONLY',
    },req.requestId);
  } catch(error) {
    console.error('[Mission Integrity] Principal confirmation invitation creation failed.',error);
    return sendError(res,503,'PRINCIPAL_INVITATION_CREATE_FAILED','Principal confirmation invitation could not be created.',req.requestId);
  }
}

// 15D Wings™ Mission Integrity: restricted ICC review and financial-authority workflows.
missionIntegrityRouter.post('/commercial-engagements/:engagementId/principal-invitations', requireIccPermission('COMMERCIAL_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  return createPrincipalConfirmationInvitation(req,res,{engagementId:req.params.engagementId});
});

missionIntegrityRouter.post('/payment-declarations/:declarationId/principal-invitations', requireIccPermission('PAYMENT_DECLARATION_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  return createPrincipalConfirmationInvitation(req,res,{declarationId:req.params.declarationId});
});

missionIntegrityRouter.post('/commercial-engagements/:engagementId/review', requireIccPermission('COMMERCIAL_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const body = req.body || {};
  const confirmationMethod = String(body.confirmation_method || '').toUpperCase();
  const contactSource = String(body.contact_source || '').toUpperCase();
  const confirmationResult = String(body.confirmation_result || '').toUpperCase();
  const authorityResult = String(body.authority_result || 'PENDING').toUpperCase();
  const evidenceReference = String(body.evidence_reference || '').trim();
  const contactHash = String(body.contact_reference_hash || '').trim() || null;
  if (!['INDEPENDENT_EMAIL','PHONE','SIGNED_BPEA','CORPORATE_CHANNEL','OTHER'].includes(confirmationMethod) ||
      !['INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED','BROKER_SUPPLIED_ONLY'].includes(contactSource) ||
      !['CONFIRMED','DISPUTED','UNREACHABLE','NOT_CONFIRMED'].includes(confirmationResult) ||
      !['VERIFIED','EXCEPTION','PENDING','NOT_APPLICABLE'].includes(authorityResult) ||
      !evidenceReference || (contactHash && !/^[a-f0-9]{64}$/i.test(contactHash))) {
    return sendError(res,400,'COMMERCIAL_REVIEW_INPUT_INVALID','Provide a valid independent confirmation method, contact source, result, authority result and evidence reference.',req.requestId);
  }
  const { data, error } = await client.rpc('record_mission_commercial_engagement_review', {
    p_engagement_id: req.params.engagementId,
    p_confirmation_method: confirmationMethod,
    p_contact_source: contactSource,
    p_contact_reference_hash: contactHash,
    p_confirmation_result: confirmationResult,
    p_authority_result: authorityResult,
    p_evidence_reference: evidenceReference,
    p_actor_type: 'ICC_COMPLIANCE',
    p_actor_id: req.auth!.userId,
  });
  if (error) {
    const message = error.message || '';
    const code = message.includes('INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED') ? 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED'
      : message.includes('COMMERCIAL_ENGAGEMENT_NOT_FOUND') ? 'COMMERCIAL_ENGAGEMENT_NOT_FOUND'
      : 'COMMERCIAL_ENGAGEMENT_REVIEW_FAILED';
    return sendError(res,code.endsWith('NOT_FOUND') ? 404 : 409,code,
      code === 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED' ? 'A broker-supplied contact alone cannot confirm the principal relationship.'
        : code === 'COMMERCIAL_ENGAGEMENT_NOT_FOUND' ? 'Commercial engagement was not found.'
        : 'Commercial engagement review could not be recorded.',req.requestId);
  }
  return sendSuccess(res,200,data,req.requestId);
});

missionIntegrityRouter.post('/payment-declarations/:declarationId/confirm', requireIccPermission('PAYMENT_DECLARATION_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const body = req.body || {};
  const confirmationMethod = String(body.confirmation_method || '').toUpperCase();
  const contactSource = String(body.contact_source || '').toUpperCase();
  const confirmationResult = String(body.confirmation_result || '').toUpperCase();
  const evidenceReference = String(body.evidence_reference || '').trim();
  const contactHash = String(body.contact_reference_hash || '').trim() || null;
  if (!['INDEPENDENT_EMAIL','PHONE','SIGNED_BPEA','CORPORATE_CHANNEL','OTHER'].includes(confirmationMethod) ||
      !['INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED','BROKER_SUPPLIED_ONLY'].includes(contactSource) ||
      !['CONFIRMED','DISPUTED','UNREACHABLE','NOT_CONFIRMED'].includes(confirmationResult) ||
      !evidenceReference || (contactHash && !/^[a-f0-9]{64}$/i.test(contactHash))) {
    return sendError(res,400,'PAYMENT_CONFIRMATION_INPUT_INVALID','Provide a valid independent confirmation method, contact source, result and evidence reference.',req.requestId);
  }
  const { data, error } = await client.rpc('record_mission_payment_declaration_confirmation', {
    p_declaration_id: req.params.declarationId,
    p_confirmation_method: confirmationMethod,
    p_contact_source: contactSource,
    p_contact_reference_hash: contactHash,
    p_confirmation_result: confirmationResult,
    p_evidence_reference: evidenceReference,
    p_actor_type: 'ICC_COMPLIANCE',
    p_actor_id: req.auth!.userId,
  });
  if (error) {
    const message = error.message || '';
    const code = message.includes('INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED') ? 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED'
      : message.includes('PAYMENT_DECLARATION_NOT_FOUND') ? 'PAYMENT_DECLARATION_NOT_FOUND'
      : 'PAYMENT_DECLARATION_CONFIRMATION_FAILED';
    return sendError(res,code.endsWith('NOT_FOUND') ? 404 : 409,code,
      code === 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED' ? 'A broker-supplied contact alone cannot confirm payment instructions.'
        : code === 'PAYMENT_DECLARATION_NOT_FOUND' ? 'Payment declaration was not found.'
        : 'Payment declaration confirmation could not be recorded.',req.requestId);
  }
  return sendSuccess(res,200,data,req.requestId);
});

missionIntegrityRouter.post('/refund-entitlements', requireIccPermission('REFUND_ENTITLEMENT_MANAGE'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const { data: authority, error: authorityError } = await client.from('mission_financial_authority_assignments')
    .select('id').eq('auth_user_id',req.auth!.userId).eq('authority_role','STRATEGIC_LEAD')
    .eq('is_active',true).is('revoked_at',null).maybeSingle();
  if (authorityError) return sendError(res,503,'FINANCIAL_AUTHORITY_LOOKUP_FAILED','Strategic financial authority could not be verified.',req.requestId);
  if (!authority) return sendError(res,403,'STRATEGIC_LEAD_AUTHORITY_REQUIRED','Only an explicitly assigned Strategic Lead may establish a refund entitlement.',req.requestId);

  const body = req.body || {};
  const required = ['mission_id','principal_subject_id','original_payer_subject_id','entitled_subject_id','basis_type','refund_route_type','verification_reason'];
  if (required.some(key => !String(body[key] || '').trim())) {
    return sendError(res,400,'REFUND_ENTITLEMENT_INPUT_INVALID','Mission, principal, original payer, entitled party, basis, route and reason are required.',req.requestId);
  }
  const { data, error } = await client.rpc('record_mission_refund_entitlement', {
    p_mission_id: String(body.mission_id),
    p_principal_subject_id: String(body.principal_subject_id),
    p_original_payer_subject_id: String(body.original_payer_subject_id),
    p_entitled_subject_id: String(body.entitled_subject_id),
    p_basis_type: String(body.basis_type),
    p_basis_evidence_id: body.basis_evidence_id || null,
    p_basis_engagement_id: body.basis_engagement_id || null,
    p_refund_destination_id: body.refund_destination_id || null,
    p_refund_route_type: String(body.refund_route_type),
    p_verification_reason: String(body.verification_reason).slice(0,1000),
    p_authority_evidence_reference: String(body.authority_evidence_reference || '').slice(0,500) || null,
    p_actor_type: 'STRATEGIC_LEAD',
    p_actor_id: req.auth!.userId,
    p_verified_by_auth_user_id: req.auth!.userId,
  });
  if (error) {
    const message = error.message || '';
    const code = message.includes('ORIGINAL_FUNDING_SOURCE_BENEFICIARY_MISMATCH') ? 'ORIGINAL_FUNDING_SOURCE_BENEFICIARY_MISMATCH'
      : message.includes('VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED') ? 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED'
      : message.includes('STRATEGIC_FINANCIAL_AUTHORITY_REQUIRED') ? 'STRATEGIC_FINANCIAL_AUTHORITY_REQUIRED'
      : 'REFUND_ENTITLEMENT_CREATION_FAILED';
    return sendError(res,409,code,'Refund entitlement could not be verified against the supplied financial or commercial evidence.',req.requestId);
  }
  return sendSuccess(res,201,data,req.requestId);
});


missionIntegrityRouter.post('/missions/:missionId/aml/screenings', requireIccPermission('AML_SCREENING_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'AML_SERVICE_UNAVAILABLE','AML monitoring database is unavailable.',req.requestId);
  const missionId = String(req.params.missionId || '').trim();
  const subjectId = String(req.body?.subject_id || '').trim();
  const screeningType = String(req.body?.screening_type || '').toUpperCase();
  if (!missionId || !subjectId || !['SANCTIONS','PEP','ADVERSE_MEDIA','BENEFICIAL_OWNERSHIP'].includes(screeningType)) {
    return sendError(res,400,'AML_SCREENING_INPUT_INVALID','Mission, mission-party subject and screening type are required.',req.requestId);
  }
  const { data: party, error: partyError } = await client.from('mission_party_roles')
    .select('id').eq('mission_id',missionId).eq('subject_id',subjectId).maybeSingle();
  if (partyError) return sendError(res,503,'MISSION_PARTY_LOOKUP_FAILED','Mission party could not be verified.',req.requestId);
  if (!party) return sendError(res,404,'MISSION_PARTY_NOT_FOUND','Subject is not a declared party to this mission.',req.requestId);

  const { data: prior, error: priorError } = await client.from('mission_aml_screening_cases')
    .select('id,status,risk_level,expires_at,screening_version').eq('mission_id',missionId)
    .eq('subject_id',subjectId).eq('screening_type',screeningType)
    .order('screening_version',{ascending:false}).limit(1).maybeSingle();
  if (priorError) return sendError(res,503,'AML_SCREENING_LOOKUP_FAILED','Existing screening state could not be loaded.',req.requestId);
  if (prior && prior.status==='PENDING') {
    return sendSuccess(res,200,{screening_case:prior,replayed:true,provider_adapter_ready:false,next_action:'WAIT_FOR_CONFIGURED_SCREENING_PROVIDER'},req.requestId);
  }
  if (prior && prior.status==='CLEAR' && prior.expires_at && new Date(prior.expires_at).getTime()>Date.now()) {
    return sendSuccess(res,200,{screening_case:prior,replayed:true,provider_adapter_ready:false,next_action:'NO_RESCREEN_REQUIRED'},req.requestId);
  }
  const screeningVersion = Number(prior?.screening_version || 0)+1;
  const { data: screeningCase, error } = await client.from('mission_aml_screening_cases').insert({
    mission_id:missionId,subject_id:subjectId,screening_type:screeningType,
    status:'PENDING',risk_level:'UNASSESSED',screening_version:screeningVersion,
  }).select('id,mission_id,subject_id,screening_type,status,risk_level,screening_version,created_at').single();
  if (error) return sendError(res,503,'AML_SCREENING_CASE_CREATE_FAILED','AML screening case could not be created.',req.requestId);
  return sendSuccess(res,202,{screening_case:screeningCase,provider_adapter_ready:false,next_action:'CONFIGURE_AND_CONNECT_VERIFIED_AML_PROVIDER'},req.requestId);
});

missionIntegrityRouter.post('/aml/screenings/:caseId/decision', requireIccPermission('AML_SCREENING_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'AML_SERVICE_UNAVAILABLE','AML monitoring database is unavailable.',req.requestId);
  const status = String(req.body?.status || '').toUpperCase();
  const riskLevel = String(req.body?.risk_level || 'UNASSESSED').toUpperCase();
  const reasonCode = String(req.body?.reason_code || '').trim();
  const evidenceReference = String(req.body?.evidence_reference || '').trim();
  const expiresAt = String(req.body?.expires_at || '').trim();
  if (!['CLEAR','REVIEW_REQUIRED','CONFIRMED_MATCH','ERROR','EXPIRED'].includes(status) ||
      !['UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED'].includes(riskLevel) ||
      !reasonCode || !evidenceReference || (status==='CLEAR' && (!expiresAt || !Number.isFinite(new Date(expiresAt).getTime()) || new Date(expiresAt).getTime()<=Date.now()))) {
    return sendError(res,400,'AML_DECISION_INPUT_INVALID','Status, risk level, reason code and evidence reference are required.',req.requestId);
  }
  const { data, error } = await client.rpc('record_mission_aml_screening_decision',{
    p_case_id:req.params.caseId,p_status:status,p_risk_level:riskLevel,
    p_provider_decision_code:reasonCode,p_provider_reference:evidenceReference,
    p_normalized_result:{reviewed_by:'ICC_COMPLIANCE',review_basis:reasonCode},
    p_result_hash:null,p_expires_at:expiresAt?new Date(expiresAt).toISOString():null,p_signature_verified:false,p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,
  });
  if(error) return sendError(res,409,'AML_SCREENING_DECISION_FAILED','AML screening decision could not be recorded.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});

missionIntegrityRouter.post('/payment-evidence/:evidenceId/aml-review', requireIccPermission('AML_TRANSACTION_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'AML_SERVICE_UNAVAILABLE','AML monitoring database is unavailable.',req.requestId);
  const status = String(req.body?.status || '').toUpperCase();
  const riskLevel = String(req.body?.risk_level || 'UNASSESSED').toUpperCase();
  const reasonCode = String(req.body?.reason_code || '').trim();
  const evidenceReference = String(req.body?.evidence_reference || '').trim();
  const indicators = Array.isArray(req.body?.risk_indicators) ? req.body.risk_indicators.slice(0,30) : [];
  if (!['CLEARED','REVIEW_REQUIRED','ESCALATED','CONFIRMED_SUSPICIOUS'].includes(status) ||
      !['UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED'].includes(riskLevel) ||
      !reasonCode || !evidenceReference) {
    return sendError(res,400,'AML_TRANSACTION_REVIEW_INPUT_INVALID','Status, risk level, reason code and evidence reference are required.',req.requestId);
  }
  const { data, error } = await client.rpc('record_mission_aml_transaction_review',{
    p_payment_evidence_id:req.params.evidenceId,p_status:status,p_risk_level:riskLevel,
    p_risk_indicators:indicators,p_reason_code:reasonCode,p_evidence_reference:evidenceReference,
    p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,
  });
  if(error) return sendError(res,409,'AML_TRANSACTION_REVIEW_FAILED','AML transaction review could not be recorded.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});


missionIntegrityRouter.post('/source-of-funds-evidence/:evidenceId/review', requireIccPermission('SOURCE_OF_FUNDS_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'PAYMENT_EVIDENCE_UNAVAILABLE','Payment evidence database is unavailable.',req.requestId);
  const status=String(req.body?.status||'').toUpperCase();
  const reasonCode=String(req.body?.reason_code||'').trim();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  if(!['VERIFIED','EXCEPTION','REJECTED'].includes(status)||!reasonCode||!evidenceReference){
    return sendError(res,400,'SOURCE_OF_FUNDS_REVIEW_INPUT_INVALID','Status, reason code and independent review evidence reference are required.',req.requestId);
  }
  const {data,error}=await client.rpc('record_mission_source_of_funds_evidence_review',{
    p_source_evidence_id:req.params.evidenceId,p_status:status,p_reason_code:reasonCode,
    p_evidence_reference:evidenceReference,p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,
  });
  if(error) return sendError(res,409,'SOURCE_OF_FUNDS_REVIEW_FAILED','Source-of-funds evidence could not be independently reviewed.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});

missionIntegrityRouter.post('/payment-evidence/:evidenceId/payer-ownership-review', requireIccPermission('PAYER_OWNERSHIP_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'PAYMENT_EVIDENCE_UNAVAILABLE','Payment evidence database is unavailable.',req.requestId);
  const status=String(req.body?.status||'').toUpperCase();
  const method=String(req.body?.verification_method||'').toUpperCase();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  const evidenceHash=String(req.body?.evidence_hash||'').trim()||null;
  if(!['VERIFIED','EXCEPTION','REJECTED'].includes(status)||
     !['BANK_ACCOUNT_OWNERSHIP_DOCUMENT','PROVIDER_ACCOUNT_OWNERSHIP','INDEPENDENT_BANK_CONFIRMATION'].includes(method)||
     !evidenceReference||evidenceReference.length>240||
     (evidenceHash&&!/^[a-f0-9]{64}$/i.test(evidenceHash))){
    return sendError(res,400,'PAYER_OWNERSHIP_REVIEW_INPUT_INVALID','Provide a review outcome, independent ownership-verification method and evidence reference.',req.requestId);
  }
  const {data:evidence,error:evidenceError}=await client.from('mission_payment_evidence')
    .select('id,mission_id,evidence_leg,payer_subject_id,declaration_id').eq('id',req.params.evidenceId).maybeSingle();
  if(evidenceError) return sendError(res,503,'PAYMENT_EVIDENCE_LOOKUP_FAILED','Payment evidence could not be loaded.',req.requestId);
  if(!evidence||evidence.evidence_leg!=='PAYMENT_TO_15D') return sendError(res,404,'PAYMENT_EVIDENCE_NOT_FOUND','Payment-to-15D evidence was not found.',req.requestId);
  const {data:declaration,error:declarationError}=await client.from('mission_payment_declarations')
    .select('expected_payer_subject_id,expected_remitter_subject_id').eq('id',evidence.declaration_id).maybeSingle();
  if(declarationError||!declaration) return sendError(res,503,'PAYMENT_DECLARATION_LOOKUP_FAILED','Payment declaration could not be loaded.',req.requestId);
  const expectedPayer=declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id;
  if(evidence.payer_subject_id!==expectedPayer) return sendError(res,409,'DECLARED_REMITTER_MISMATCH','The payment evidence does not identify the declared remitter.',req.requestId);
  const {data,error}=await client.rpc('record_mission_payment_payer_ownership_review',{
    p_payment_evidence_id:evidence.id,p_status:status,p_verification_method:method,
    p_evidence_reference:evidenceReference,p_evidence_hash:evidenceHash,
    p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,
  });
  if(error) return sendError(res,409,'PAYER_OWNERSHIP_REVIEW_FAILED','Payer-account ownership review could not be recorded.',req.requestId);
  return sendSuccess(res,201,data,req.requestId);
});

missionIntegrityRouter.post('/payment-evidence/:evidenceId/verify-bank-evidence', requireIccPermission('BANK_EVIDENCE_VERIFY'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'PAYMENT_EVIDENCE_UNAVAILABLE','Payment evidence database is unavailable.',req.requestId);
  const bankEvidenceId=String(req.body?.bank_transaction_evidence_id||'').trim();
  if(!bankEvidenceId) return sendError(res,400,'BANK_TRANSACTION_EVIDENCE_REQUIRED','A trusted bank transaction evidence reference is required.',req.requestId);
  const {data:evidence,error:evidenceError}=await client.from('mission_payment_evidence')
    .select('id,mission_id,declaration_id,evidence_leg,external_transaction_reference,amount,currency_code')
    .eq('id',req.params.evidenceId).maybeSingle();
  if(evidenceError) return sendError(res,503,'PAYMENT_EVIDENCE_LOOKUP_FAILED','Payment evidence could not be loaded.',req.requestId);
  if(!evidence||evidence.evidence_leg!=='PAYMENT_TO_15D') return sendError(res,404,'PAYMENT_EVIDENCE_NOT_FOUND','Payment-to-15D evidence was not found.',req.requestId);
  const {data:declaration,error:declarationError}=await client.from('mission_payment_declarations')
    .select('expected_payer_subject_id,expected_remitter_subject_id,expected_recipient_subject_id')
    .eq('id',evidence.declaration_id).maybeSingle();
  if(declarationError||!declaration) return sendError(res,503,'PAYMENT_DECLARATION_LOOKUP_FAILED','Payment declaration could not be loaded.',req.requestId);
  const remitterSubjectId=declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id;
  const {data:subject,error:subjectError}=await client.from('identity_subjects')
    .select('canonical_name').eq('id',remitterSubjectId).maybeSingle();
  if(subjectError||!subject?.canonical_name) return sendError(res,409,'VERIFIED_REMITTER_IDENTITY_REQUIRED','The declared remitter identity is not sufficiently resolved.',req.requestId);
  const {data:ownershipReview,error:ownershipReviewError}=await client.from('mission_payment_payer_ownership_reviews')
    .select('id,status,payer_subject_id,evidence_reference,verification_method,review_version')
    .eq('payment_evidence_id',evidence.id).order('review_version',{ascending:false}).limit(1).maybeSingle();
  if(ownershipReviewError) return sendError(res,503,'PAYER_OWNERSHIP_REVIEW_LOOKUP_FAILED','Payer-account ownership review could not be loaded.',req.requestId);
  if(!ownershipReview||ownershipReview.status!=='VERIFIED'||ownershipReview.payer_subject_id!==remitterSubjectId) {
    return sendError(res,409,'PAYER_ACCOUNT_OWNERSHIP_REVIEW_REQUIRED','A separate ICC review of independent payer-account ownership evidence is required. A matching account name alone is insufficient.',req.requestId);
  }
  const {data:bank,error:bankError}=await client.from('bank_transaction_evidence')
    .select('id,session_id,provider_code,provider_reference,bank_reference,external_transaction_id,source_account_name,destination_payment_account_id,amount,currency,transaction_status')
    .eq('id',bankEvidenceId).maybeSingle();
  if(bankError) return sendError(res,503,'BANK_EVIDENCE_LOOKUP_FAILED','Trusted bank evidence could not be loaded.',req.requestId);
  if(!bank) return sendError(res,404,'BANK_EVIDENCE_NOT_FOUND','Trusted bank evidence was not found.',req.requestId);
  const normalizeName=(value:string)=>value.toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim().replace(/\s+/g,' ');
  const nameMatches=normalizeName(String(bank.source_account_name||''))===normalizeName(subject.canonical_name);
  const referenceMatches=[bank.provider_reference,bank.bank_reference,bank.external_transaction_id]
    .some(value=>String(value||'').trim()===evidence.external_transaction_reference);
  if(!nameMatches||!referenceMatches||(bank.session_id&&bank.session_id!==evidence.mission_id)||!bank.destination_payment_account_id||
      !['SETTLED','SUCCESS','COMPLETED'].includes(String(bank.transaction_status||'').toUpperCase())||
      Math.abs(Number(bank.amount)-Number(evidence.amount))>0.01||
      String(bank.currency||'').toUpperCase()!==String(evidence.currency_code).toUpperCase()){
    return sendError(res,409,'BANK_EVIDENCE_RECONCILIATION_FAILED','The bank record does not reconcile with the declared remitter, transaction reference, destination account, amount and currency.',req.requestId);
  }
  const {data,error}=await client.rpc('record_mission_payment_evidence_verification',{
    p_evidence_id:evidence.id,p_verification_status:'VERIFIED',p_transaction_status:'SETTLED',
    p_verified_payer_subject_id:remitterSubjectId,p_funding_source_subject_id:declaration.expected_payer_subject_id,
    p_recipient_subject_id:declaration.expected_recipient_subject_id||null,
    p_bank_transaction_evidence_id:bank.id,p_collection_transaction_id:null,p_payment_transaction_id:null,
    p_provider_code:bank.provider_code,p_provider_reference:bank.provider_reference||bank.bank_reference||bank.external_transaction_id,
    p_provider_signature_verified:false,p_payer_ownership_verified:ownershipReview.status==='VERIFIED',
    p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,
  });
  if(error) return sendError(res,409,'PAYMENT_EVIDENCE_VERIFICATION_FAILED','Payment evidence could not be verified against the trusted bank record.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});


missionIntegrityRouter.post('/refund-destinations', requireIccPermission('REFUND_DESTINATION_MANAGE'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const {data:authority,error:authorityError}=await client.from('mission_financial_authority_assignments')
    .select('id').eq('auth_user_id',req.auth!.userId).eq('authority_role','STRATEGIC_LEAD')
    .eq('is_active',true).is('revoked_at',null).maybeSingle();
  if(authorityError) return sendError(res,503,'FINANCIAL_AUTHORITY_LOOKUP_FAILED','Strategic financial authority could not be verified.',req.requestId);
  if(!authority) return sendError(res,403,'STRATEGIC_LEAD_AUTHORITY_REQUIRED','Only an assigned Strategic Lead may register a refund destination.',req.requestId);

  const body=req.body||{};
  const missionId=String(body.mission_id||'').trim();
  const beneficiarySubjectId=String(body.beneficiary_subject_id||'').trim();
  const destinationType=String(body.destination_type||'').toUpperCase();
  const assetCode=String(body.asset_code||'').toUpperCase();
  const beneficiaryName=String(body.beneficiary_name||'').trim();
  if(!missionId||!beneficiarySubjectId||!beneficiaryName||
      !['BANK_ACCOUNT','PROVIDER_WALLET','OTHER_APPROVED_ROUTE'].includes(destinationType)||
      !['USD','NGN','USDC','USDT'].includes(assetCode)){
    return sendError(res,400,'REFUND_DESTINATION_INPUT_INVALID','Mission, beneficiary, destination type, asset and beneficiary name are required.',req.requestId);
  }
  if(destinationType==='BANK_ACCOUNT'&&(!String(body.bank_code||'').trim()||!String(body.masked_account_reference||'').trim())){
    return sendError(res,400,'MASKED_BANK_DESTINATION_REQUIRED','Bank code and masked account reference are required; do not submit a raw account number.',req.requestId);
  }
  if(destinationType!=='BANK_ACCOUNT'&&(!String(body.provider_code||'').trim()||!String(body.provider_destination_reference||'').trim())){
    return sendError(res,400,'PROVIDER_DESTINATION_REFERENCE_REQUIRED','A provider code and provider-issued destination reference are required.',req.requestId);
  }
  const {data:party,error:partyError}=await client.from('mission_party_roles')
    .select('id,verification_status').eq('mission_id',missionId).eq('subject_id',beneficiarySubjectId).eq('verification_status','VERIFIED').limit(1).maybeSingle();
  if(partyError) return sendError(res,503,'MISSION_PARTY_LOOKUP_FAILED','Refund beneficiary identity could not be loaded.',req.requestId);
  if(!party||party.verification_status!=='VERIFIED') return sendError(res,409,'VERIFIED_REFUND_BENEFICIARY_REQUIRED','Refund destination beneficiary must be a verified mission party.',req.requestId);

  const {data:destination,error}=await client.from('mission_refund_destinations').insert({
    mission_id:missionId,beneficiary_subject_id:beneficiarySubjectId,destination_type:destinationType,
    asset_code:assetCode,provider_code:String(body.provider_code||'').trim()||null,
    provider_destination_reference:String(body.provider_destination_reference||'').trim()||null,
    masked_account_reference:String(body.masked_account_reference||'').trim()||null,
    beneficiary_name:beneficiaryName.slice(0,180),bank_code:String(body.bank_code||'').trim()||null,status:'PENDING',
    created_by_actor_type:'STRATEGIC_LEAD',created_by_actor_id:req.auth!.userId,
  }).select('id,mission_id,beneficiary_subject_id,destination_type,asset_code,provider_code,masked_account_reference,beneficiary_name,status,created_at').single();
  if(error) return sendError(res,503,'REFUND_DESTINATION_CREATE_FAILED','Refund destination could not be registered.',req.requestId);
  return sendSuccess(res,201,{destination,next_action:'INDEPENDENT_DESTINATION_VERIFICATION_REQUIRED'},req.requestId);
});

missionIntegrityRouter.post('/refund-destinations/:destinationId/verify', requireIccPermission('REFUND_DESTINATION_MANAGE'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const {data:authority,error:authorityError}=await client.from('mission_financial_authority_assignments')
    .select('id').eq('auth_user_id',req.auth!.userId).eq('authority_role','STRATEGIC_LEAD')
    .eq('is_active',true).is('revoked_at',null).maybeSingle();
  if(authorityError) return sendError(res,503,'FINANCIAL_AUTHORITY_LOOKUP_FAILED','Strategic financial authority could not be verified.',req.requestId);
  if(!authority) return sendError(res,403,'STRATEGIC_LEAD_AUTHORITY_REQUIRED','Only an assigned Strategic Lead may verify an alternate refund destination.',req.requestId);
  const status=String(req.body?.status||'').toUpperCase();
  const method=String(req.body?.verification_method||'').toUpperCase();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  if(!['VERIFIED','REJECTED','REVOKED'].includes(status)||!method||!evidenceReference){
    return sendError(res,400,'REFUND_DESTINATION_REVIEW_INPUT_INVALID','Status, verification method and evidence reference are required.',req.requestId);
  }
  const {data,error}=await client.rpc('record_mission_refund_destination_verification',{
    p_destination_id:req.params.destinationId,p_status:status,p_verification_method:method,
    p_evidence_reference:evidenceReference,p_actor_type:'STRATEGIC_LEAD',p_actor_id:req.auth!.userId,
    p_provider_signature_verified:false,
  });
  if(error) return sendError(res,409,'REFUND_DESTINATION_VERIFICATION_FAILED','Refund destination could not be verified.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});

missionIntegrityRouter.post('/refund-records/:refundId/assign-entitlement', requireIccPermission('REFUND_ASSIGN'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const {data:authority,error:authorityError}=await client.from('mission_financial_authority_assignments')
    .select('id').eq('auth_user_id',req.auth!.userId).eq('authority_role','STRATEGIC_LEAD')
    .eq('is_active',true).is('revoked_at',null).maybeSingle();
  if(authorityError) return sendError(res,503,'FINANCIAL_AUTHORITY_LOOKUP_FAILED','Strategic financial authority could not be verified.',req.requestId);
  if(!authority) return sendError(res,403,'STRATEGIC_LEAD_AUTHORITY_REQUIRED','Only an assigned Strategic Lead may assign a refund entitlement.',req.requestId);

  const entitlementId=String(req.body?.entitlement_id||'').trim();
  if(!entitlementId) return sendError(res,400,'REFUND_ENTITLEMENT_REQUIRED','A verified refund entitlement is required.',req.requestId);
  const {data:refund,error:refundError}=await client.from('refund_records')
    .select('id,mission_id,status,entitlement_id,currency').eq('id',req.params.refundId).maybeSingle();
  if(refundError) return sendError(res,503,'REFUND_RECORD_LOOKUP_FAILED','Refund request could not be loaded.',req.requestId);
  if(!refund) return sendError(res,404,'REFUND_RECORD_NOT_FOUND','Refund request was not found.',req.requestId);
  if(refund.entitlement_id) return sendError(res,409,'REFUND_ENTITLEMENT_ALREADY_ASSIGNED','A refund entitlement is already assigned; beneficiary rewrites are not permitted.',req.requestId);
  if(!['REQUESTED','PENDING'].includes(String(refund.status).toUpperCase())) return sendError(res,409,'REFUND_RECORD_NOT_ASSIGNABLE','Only a pending refund request can receive its initial entitlement.',req.requestId);

  const {data:entitlement,error:entitlementError}=await client.from('mission_refund_entitlements')
    .select('id,mission_id,entitled_subject_id,refund_destination_id,refund_route_type,status')
    .eq('id',entitlementId).eq('mission_id',refund.mission_id).maybeSingle();
  if(entitlementError) return sendError(res,503,'REFUND_ENTITLEMENT_LOOKUP_FAILED','Refund entitlement could not be loaded.',req.requestId);
  if(!entitlement||entitlement.status!=='VERIFIED') return sendError(res,409,'VERIFIED_REFUND_ENTITLEMENT_REQUIRED','The entitlement must be verified for this mission.',req.requestId);
  const {data:subject,error:subjectError}=await client.from('identity_subjects')
    .select('canonical_name').eq('id',entitlement.entitled_subject_id).maybeSingle();
  if(subjectError||!subject?.canonical_name) return sendError(res,409,'REFUND_BENEFICIARY_IDENTITY_REQUIRED','Refund beneficiary identity is unresolved.',req.requestId);

  let payoutSnapshot:Record<string,unknown>={refund_route_type:entitlement.refund_route_type,beneficiary_subject_id:entitlement.entitled_subject_id,beneficiary_name:subject.canonical_name};
  if(entitlement.refund_destination_id){
    const {data:destination,error:destinationError}=await client.from('mission_refund_destinations')
      .select('id,destination_type,asset_code,provider_code,provider_destination_reference,masked_account_reference,bank_code,status,beneficiary_name')
      .eq('id',entitlement.refund_destination_id).eq('mission_id',refund.mission_id)
      .eq('beneficiary_subject_id',entitlement.entitled_subject_id).maybeSingle();
    if(destinationError||!destination||destination.status!=='VERIFIED') return sendError(res,409,'VERIFIED_REFUND_DESTINATION_REQUIRED','The alternate payout destination is not verified.',req.requestId);
    if(String(destination.asset_code).toUpperCase()!==String(refund.currency).trim().toUpperCase()) return sendError(res,409,'REFUND_DESTINATION_CURRENCY_MISMATCH','The verified destination asset must match the refund currency; conversion is not enabled in this flow.',req.requestId);
    payoutSnapshot={refund_route_type:entitlement.refund_route_type,destination_type:destination.destination_type,
      asset_code:destination.asset_code,provider_code:destination.provider_code,
      provider_destination_reference:destination.provider_destination_reference,
      masked_account_reference:destination.masked_account_reference,bank_code:destination.bank_code,
      beneficiary_subject_id:entitlement.entitled_subject_id,beneficiary_name:destination.beneficiary_name};
  }
  const {data:updated,error:updateError}=await client.from('refund_records').update({
    entitlement_id:entitlement.id,beneficiary_subject_id:entitlement.entitled_subject_id,
    refund_destination_id:entitlement.refund_destination_id,beneficiary_name:subject.canonical_name,
    payout_bank_snapshot:payoutSnapshot,updated_at:new Date().toISOString(),
  }).eq('id',refund.id).is('entitlement_id',null)
    .select('id,mission_id,status,entitlement_id,beneficiary_subject_id,refund_destination_id').maybeSingle();
  if(updateError||!updated) return sendError(res,409,'REFUND_ENTITLEMENT_ASSIGNMENT_FAILED','Refund entitlement could not be attached to the request.',req.requestId);
  return sendSuccess(res,200,updated,req.requestId);
});


missionIntegrityRouter.post('/identity-cases/:caseId/decision', requireIccPermission('IDENTITY_REVIEW'), async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'IDENTITY_VERIFICATION_UNAVAILABLE','Identity verification database is unavailable.',req.requestId);
  const status=String(req.body?.status||'').toUpperCase();
  const decision=String(req.body?.decision||'').toUpperCase();
  const riskLevel=String(req.body?.risk_level||'UNASSESSED').toUpperCase();
  const reasonCode=String(req.body?.reason_code||'').trim();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  const expiresAt=String(req.body?.expires_at||'').trim();
  const allowed=(
    (status==='VERIFIED'&&decision==='PASS')||
    (status==='REJECTED'&&decision==='FAIL')||
    (status==='PENDING_REVIEW'&&['REFER','INCONCLUSIVE'].includes(decision))
  );
  if(!allowed||!['UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED'].includes(riskLevel)||
      !reasonCode||!evidenceReference||
      (expiresAt&&(!Number.isFinite(new Date(expiresAt).getTime())||new Date(expiresAt).getTime()<=Date.now()))){
    return sendError(res,400,'IDENTITY_DECISION_INPUT_INVALID','Provide a valid status, decision, risk level, reason, evidence reference and optional future expiry.',req.requestId);
  }
  const {data,error}=await client.rpc('record_identity_verification_decision',{
    p_case_id:req.params.caseId,p_new_status:status,p_decision:decision,p_risk_level:riskLevel,
    p_provider_decision_code:reasonCode,p_provider_reference:evidenceReference,
    p_expires_at:expiresAt?new Date(expiresAt).toISOString():null,
    p_normalized_result:{review_method:'ICC_MANUAL_REVIEW',reason_code:reasonCode},
    p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,
  });
  if(error) return sendError(res,409,'IDENTITY_DECISION_FAILED','Identity verification decision could not be recorded.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});


missionIntegrityRouter.post('/missions/:missionId/flight-assurance/:pillar/review', requireIccPermission('FLIGHT_ASSURANCE_REVIEW'), requireIccMissionRead, async (req: AuthenticatedRequest, res: Response) => {
  const client=getSupabaseAdmin();
  if(!client) return sendError(res,503,'FLIGHT_ASSURANCE_UNAVAILABLE','Flight assurance database is unavailable.',req.requestId);
  const missionId=String(req.params.missionId||'').trim();
  const pillar=String(req.params.pillar||'').toUpperCase();
  const status=String(req.body?.assurance_status||'').toUpperCase();
  const evidenceReference=String(req.body?.evidence_reference||'').trim();
  const reasonCode=String(req.body?.reason_code||'').trim();
  if(!missionId||!['AIRCRAFT','PERMIT','SLOT','FUEL','LICENSED_DISPATCHER_ACKNOWLEDGEMENT'].includes(pillar)||
      !['VERIFIED','FAILED','NOT_APPLICABLE','AT_RISK','OVERDUE','DISPUTED','RECEIVED','PENDING'].includes(status)||
      !evidenceReference||!reasonCode){
    return sendError(res,400,'FLIGHT_ASSURANCE_REVIEW_INPUT_INVALID','Provide a supported assurance pillar, status, reason and evidence reference.',req.requestId);
  }
  const {data:mission,error:missionError}=await client.from('missions').select('id,operator_id').eq('id',missionId).maybeSingle();
  if(missionError||!mission?.operator_id) return sendError(res,404,'ASSIGNED_OPERATOR_REQUIRED','Mission must have an assigned operator before flight assurance review.',req.requestId);
  const {data,error}=await client.rpc('record_mission_flight_assurance',{
    p_mission_id:missionId,p_operator_id:mission.operator_id,p_pillar:pillar,
    p_assurance_status:status,p_evidence_type:String(req.body?.evidence_type||'ICC_OPERATIONAL_REVIEW').slice(0,80),
    p_evidence_reference:evidenceReference,
    p_evidence_payload:{reason_code:reasonCode,notes:String(req.body?.notes||'').slice(0,1000)},
    p_source_channel:'ICC',p_source_identity:req.auth!.userId,
    p_actor_type:'ICC_COMPLIANCE',p_actor_id:req.auth!.userId,p_operator_user_id:null,p_valid_until:null,
  });
  if(error) return sendError(res,409,'FLIGHT_ASSURANCE_REVIEW_FAILED','Flight assurance review could not be recorded.',req.requestId);
  return sendSuccess(res,200,data,req.requestId);
});

missionIntegrityRouter.get('/missions/:missionId/assessment', requireIccMissionRead, async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const missionId = String(req.params.missionId || '').trim();
  const { data: mission, error: missionError } = await client.from('missions')
    .select('id,broker_id').eq('id',missionId).maybeSingle();
  if (missionError) return sendError(res,503,'MISSION_LOOKUP_FAILED','Mission could not be loaded.',req.requestId);
  if (!mission) return sendError(res,404,'MISSION_NOT_FOUND','Mission was not found.',req.requestId);
  const { data: assessment, error: assessmentError } = await client.from('mission_integrity_assessments')
    .select('mission_id,identity_status,commercial_status,payment_status,aml_status,mcf_status,flight_status,overall_status,decision_code,decision_summary,risk_level,blocked_actions,decision_reasons,ruleset_version,state_version,last_evaluated_at,assessment_dirty')
    .eq('mission_id',missionId).maybeSingle();
  if (assessmentError) return sendError(res,503,'MISSION_INTEGRITY_LOOKUP_FAILED','Mission Integrity assessment could not be loaded.',req.requestId);
  if (!assessment) return sendSuccess(res,200,{mission_id:missionId,assessment:null,assessment_required:true},req.requestId);
  const financialOnly = Boolean(req.iccStaff?.permissions.includes('MISSION_INTEGRITY_READ_FINANCIAL')) &&
    !Boolean(req.iccStaff?.permissions.includes('MISSION_INTEGRITY_READ_ALL'));
  const assignedOnly = Boolean(req.iccStaff?.permissions.includes('MISSION_INTEGRITY_READ_ASSIGNED'));
  const safeAssessment = financialOnly
    ? { mission_id:assessment.mission_id,payment_status:assessment.payment_status,mcf_status:assessment.mcf_status,overall_status:assessment.overall_status,decision_code:assessment.decision_code,decision_summary:assessment.decision_summary,risk_level:assessment.risk_level,blocked_actions:assessment.blocked_actions.filter((action:string)=>['PROVIDER_SETTLEMENT','REFUND_DISBURSEMENT','BENEFICIARY_CHANGE'].includes(action)),ruleset_version:assessment.ruleset_version,state_version:assessment.state_version,last_evaluated_at:assessment.last_evaluated_at,assessment_dirty:assessment.assessment_dirty }
    : assignedOnly
      ? { mission_id:assessment.mission_id,identity_status:assessment.identity_status,commercial_status:assessment.commercial_status,payment_status:assessment.payment_status,flight_status:assessment.flight_status,overall_status:assessment.overall_status,decision_code:assessment.decision_code,decision_summary:assessment.decision_summary,blocked_actions:assessment.blocked_actions,ruleset_version:assessment.ruleset_version,state_version:assessment.state_version,last_evaluated_at:assessment.last_evaluated_at,assessment_dirty:assessment.assessment_dirty }
      : assessment;
  return sendSuccess(res,200,{mission_id:missionId,assessment:safeAssessment},req.requestId);
});

missionIntegrityRouter.get('/missions/:missionId/events', requireIccMissionRead, async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const missionId = String(req.params.missionId || '').trim();
  const { data: mission, error: missionError } = await client.from('missions')
    .select('id').eq('id',missionId).maybeSingle();
  if (missionError) return sendError(res,503,'MISSION_LOOKUP_FAILED','Mission could not be loaded.',req.requestId);
  if (!mission) return sendError(res,404,'MISSION_NOT_FOUND','Mission was not found.',req.requestId);
  const { data: events, error } = await client.from('mission_integrity_events')
    .select('id,domain,event_type,previous_status,new_status,actor_type,reason_code,created_at,event_payload')
    .eq('mission_id',missionId).order('created_at',{ascending:false}).limit(200);
  if (error) return sendError(res,503,'MISSION_INTEGRITY_EVENTS_LOOKUP_FAILED','Mission Integrity history could not be loaded.',req.requestId);
  const staff = req.iccStaff;
  const financialOnly = Boolean(staff?.permissions.includes('MISSION_INTEGRITY_READ_FINANCIAL')) &&
    !Boolean(staff?.permissions.includes('MISSION_INTEGRITY_READ_ALL'));
  const assignedOnly = Boolean(staff?.permissions.includes('MISSION_INTEGRITY_READ_ASSIGNED'));
  const visibleEvents = (events || []).filter((event:any) => {
    if (financialOnly) return ['PAYMENT','MCF'].includes(String(event.domain));
    if (assignedOnly) return ['COMMERCIAL','FLIGHT'].includes(String(event.domain));
    return true;
  }).map((event:any) => ({
    id:event.id,domain:event.domain,event_type:event.event_type,
    previous_status:event.previous_status,new_status:event.new_status,
    actor_type:event.actor_type,reason_code:event.reason_code,created_at:event.created_at,
  }));
  return sendSuccess(res,200,{mission_id:missionId,items:visibleEvents},req.requestId);
});

missionIntegrityRouter.post('/missions/:missionId/assess', requireIccPermission('MISSION_INTEGRITY_ASSESS'), async (req: AuthenticatedRequest, res: Response) => {
  const client = getSupabaseAdmin();
  if (!client) return sendError(res,503,'MISSION_INTEGRITY_UNAVAILABLE','Mission Integrity database is unavailable.',req.requestId);
  const missionId = String(req.params.missionId || '').trim();
  const { data: mission, error } = await client.from('missions')
    .select('id,broker_id').eq('id',missionId).maybeSingle();
  if (error) return sendError(res,503,'MISSION_LOOKUP_FAILED','Mission could not be loaded.',req.requestId);
  if (!mission) return sendError(res,404,'MISSION_NOT_FOUND','Mission was not found.',req.requestId);
  try {
    const assessment = await assessMissionIntegrity({
      admin:client,
      missionId,
      brokerId:String(mission.broker_id || ''),
      actorId:req.auth!.userId,
    });
    return sendSuccess(res,200,assessment,req.requestId);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    return sendError(res,message==='MISSION_NOT_FOUND'?404:409,
      message==='MISSION_NOT_FOUND'?'MISSION_NOT_FOUND':'MISSION_INTEGRITY_ASSESSMENT_FAILED',
      message==='MISSION_NOT_FOUND'?'Mission was not found.':'Mission Integrity assessment could not be completed.',req.requestId);
  }
});


// The legacy Platform Control Desk path remains platform-admin protected by adminRouter middleware.
adminRouter.use('/mission-integrity', missionIntegrityRouter);
