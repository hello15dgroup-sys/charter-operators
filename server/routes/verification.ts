import { createHash, randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { handleRequiredSingleFileUpload } from './documents.ts';
import { ALLOWED_DOCUMENT_MIMES, validateFileMagicBytes } from '../services/documentIntelligence.ts';
import { getSupabaseBucket, uploadPrivateObject } from '../services/supabase.ts';
import { getSupabaseAdmin } from '../services/supabase.ts';
import { assessMissionIntegrity } from '../services/missionIntegrity.ts';
import { hasVerifiedPartyRole, isCommercialEngagementReady, isPaymentDeclarationConfirmed } from '../services/missionIntegrityGuards.ts';
import {
  launchVerificationProvider,
  makeVerificationReference,
  selectVerificationProvider,
} from '../services/verificationProviders.ts';

interface BrokerActor {
  authUserId: string;
  brokerId: string;
  teamMemberId: string | null;
  canCreateMissions: boolean;
}
interface VerificationRequest extends Request {
  brokerActor?: BrokerActor;
}

const allowedCapabilities = new Set([
  'GOVERNMENT_IDENTITY_LOOKUP',
  'IDENTITY_DOCUMENT_VERIFICATION',
  'LIVENESS',
  'FACE_MATCH',
  'BUSINESS_VERIFICATION',
  'AML_SCREENING',
  'SANCTIONS_SCREENING',
  'PEP_SCREENING',
]);

const partyPurpose: Record<string, string> = {
  BROKER: 'BROKER_ONBOARDING',
  PRINCIPAL: 'MISSION_PRINCIPAL',
  PASSENGER: 'PASSENGER',
  AUTHORISED_REPRESENTATIVE: 'AUTHORISED_REPRESENTATIVE',
  PAYER: 'PAYER',
  REFUND_BENEFICIARY: 'REFUND_BENEFICIARY',
  BENEFICIAL_OWNER: 'BENEFICIAL_OWNER',
};

function reply(res: Response, status: number, payload: Record<string, unknown>) {
  return res.status(status).set('Cache-Control', 'no-store').json(payload);
}

async function authenticateBroker(req: VerificationRequest, res: Response, next: NextFunction) {
  const admin = getSupabaseAdmin();
  if (!admin) return reply(res, 503, { success: false, error: 'VERIFICATION_SERVICE_UNAVAILABLE' });

  const bearer = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!bearer) return reply(res, 401, { success: false, error: 'AUTHENTICATION_REQUIRED' });

  try {
    const { data, error } = await admin.auth.getUser(bearer);
    const user = data?.user;
    if (error || !user?.id || !user.email_confirmed_at) {
      return reply(res, 401, { success: false, error: 'AUTHENTICATION_INVALID' });
    }

    const { data: memberships, error: membershipError } = await admin
      .from('broker_team_members')
      .select('id,broker_id,is_active,member_status,can_create_missions,password_set_at')
      .eq('auth_user_id', user.id)
      .limit(2);
    if (membershipError) throw membershipError;
    if (memberships && memberships.length > 1) {
      return reply(res, 409, { success: false, error: 'BROKER_MEMBERSHIP_SELECTION_REQUIRED' });
    }

    let brokerId: string | null = null;
    let teamMemberId: string | null = null;
    let canCreateMissions = false;

    if (memberships?.length === 1) {
      const member = memberships[0];
      if (!member.is_active || member.member_status !== 'ACTIVE' || !member.password_set_at) {
        return reply(res, 403, { success: false, error: 'BROKER_MEMBERSHIP_INACTIVE' });
      }
      const { data: broker, error: brokerError } = await admin
        .from('brokers')
        .select('id,platform_access_status')
        .eq('id', member.broker_id)
        .maybeSingle();
      if (brokerError) throw brokerError;
      if (!broker || broker.platform_access_status !== 'ACTIVE') {
        return reply(res, 403, { success: false, error: 'BROKER_ACCOUNT_NOT_ACTIVE' });
      }
      brokerId = broker.id;
      teamMemberId = member.id;
      canCreateMissions = member.can_create_missions === true;
    } else {
      const { data: broker, error: brokerError } = await admin
        .from('brokers')
        .select('id,platform_access_status')
        .eq('auth_user_id', user.id)
        .maybeSingle();
      if (brokerError) throw brokerError;
      if (!broker || broker.platform_access_status !== 'ACTIVE') {
        return reply(res, 403, { success: false, error: 'BROKER_ACCOUNT_NOT_ACTIVE' });
      }
      brokerId = broker.id;
      canCreateMissions = true;
    }

    if (!brokerId || !canCreateMissions) {
      return reply(res, 403, { success: false, error: 'MISSION_CREATION_NOT_AUTHORIZED' });
    }
    req.brokerActor = { authUserId: user.id, brokerId, teamMemberId, canCreateMissions };
    return next();
  } catch (error) {
    console.error('[Verification] Broker authentication failed', error);
    return reply(res, 500, { success: false, error: 'AUTHENTICATION_CHECK_FAILED' });
  }
}

export const verificationRouter = Router();
verificationRouter.use(authenticateBroker);

verificationRouter.get('/providers', async (_req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  if (!admin) return reply(res, 503, { success: false, error: 'VERIFICATION_SERVICE_UNAVAILABLE' });
  const { data, error } = await admin
    .from('verification_providers')
    .select('id,provider_code,display_name,provider_category,provider_status,environment,supported_jurisdictions')
    .order('display_name');
  if (error) return reply(res, 500, { success: false, error: 'PROVIDER_REGISTRY_UNAVAILABLE' });
  return reply(res, 200, { success: true, providers: data || [] });
});

verificationRouter.post('/cases', async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'VERIFICATION_SERVICE_UNAVAILABLE' });

  const body = (req.body || {}) as Record<string, unknown>;
  const missionId = String(body.mission_id || '').trim();
  const partyRole = String(body.party_role || '').trim().toUpperCase();
  const capabilityCode = String(body.capability_code || '').trim().toUpperCase();
  const jurisdictionCode = String(body.jurisdiction_code || 'NG').trim().toUpperCase();
  const idempotencyInput = String(req.headers['idempotency-key'] || body.idempotency_key || '').trim();

  if (!missionId || !partyPurpose[partyRole] || !allowedCapabilities.has(capabilityCode) ||
      !/^[A-Z]{2}$/.test(jurisdictionCode) || idempotencyInput.length < 12 || idempotencyInput.length > 128) {
    return reply(res, 400, { success: false, error: 'INVALID_VERIFICATION_REQUEST' });
  }

  try {
    const { data: mission, error: missionError } = await admin
      .from('missions')
      .select('id,broker_id,client_id,client_name,status')
      .eq('id', missionId)
      .maybeSingle();
    if (missionError) throw missionError;
    if (!mission || mission.broker_id !== actor.brokerId) {
      return reply(res, 404, { success: false, error: 'MISSION_NOT_FOUND' });
    }

    let canonicalName = String(body.subject_name || '').trim();
    let subjectKind = String(body.subject_kind || 'PERSON').trim().toUpperCase();
    let linkedEntityType = 'CLIENT_MISSION_PARTY';
    let linkedEntityId = missionId + ':' + partyRole + ':' + (String(body.subject_reference || '').trim() || randomUUID());

    if (partyRole === 'BROKER') {
      const { data: broker, error: brokerError } = await admin.from('brokers')
        .select('id,company_name,organization,agency_name,full_name,first_name,last_name')
        .eq('id', actor.brokerId).maybeSingle();
      if (brokerError) throw brokerError;
      if (!broker) return reply(res, 404, { success: false, error: 'BROKER_IDENTITY_NOT_FOUND' });
      const legalName = String(broker.company_name || broker.organization || broker.agency_name || '').trim();
      canonicalName = legalName || String(broker.full_name || [broker.first_name, broker.last_name].filter(Boolean).join(' ')).trim();
      subjectKind = legalName ? 'LEGAL_ENTITY' : 'PERSON';
      linkedEntityType = 'BROKER';
      linkedEntityId = actor.brokerId;
    }

    if (partyRole === 'PRINCIPAL' && mission.client_id) {
      const { data: client, error: clientError } = await admin
        .from('broker_clients')
        .select('id,broker_id,full_name,company_name,client_type')
        .eq('id', mission.client_id)
        .eq('broker_id', actor.brokerId)
        .maybeSingle();
      if (clientError) throw clientError;
      if (client) {
        const clientType = String(client.client_type || '').toUpperCase();
        const isLegalEntity = ['COMPANY','CORPORATE','LEGAL_ENTITY','BUSINESS'].includes(clientType);
        canonicalName = String((isLegalEntity ? client.company_name : client.full_name) || client.company_name || client.full_name || canonicalName).trim();
        subjectKind = isLegalEntity ? 'LEGAL_ENTITY' : 'PERSON';
        linkedEntityType = 'BROKER_CLIENT';
        linkedEntityId = client.id;
      }
    }

    if (!canonicalName || !['PERSON','LEGAL_ENTITY'].includes(subjectKind) || (partyRole==='BENEFICIAL_OWNER'&&subjectKind!=='PERSON')) {
      return reply(res, 400, { success: false, error: 'SUBJECT_IDENTITY_REQUIRED' });
    }

    const compositeIdempotency = actor.brokerId + ':' + missionId + ':' + partyRole + ':' + capabilityCode + ':' + idempotencyInput;
    const { data: existing, error: existingError } = await admin
      .from('identity_verification_cases')
      .select('id,status,provider_id,provider_reference')
      .eq('idempotency_key', compositeIdempotency)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing) {
      return reply(res, 200, {
        success: true, replayed: true, case_id: existing.id, status: existing.status,
        provider_id: existing.provider_id, provider_reference: existing.provider_reference,
      });
    }

    const { data: resolvedSubjectId, error: subjectResolveError } = await admin.rpc(
      'resolve_identity_subject_for_entity',
      {
        p_entity_type: linkedEntityType,
        p_entity_id: linkedEntityId,
        p_subject_kind: subjectKind,
        p_canonical_name: canonicalName,
        p_country_code: jurisdictionCode,
        p_declared_capacity: partyRole,
        p_source_system: '15D_WINGS_BROKER_PLATFORM',
      },
    );
    if (subjectResolveError || !resolvedSubjectId) throw new Error('IDENTITY_SUBJECT_RESOLUTION_FAILED');
    const subjectId = String(resolvedSubjectId);

    const { error: partyError } = await admin.from('mission_party_roles').upsert({
      mission_id: missionId,
      subject_id: subjectId,
      party_role: partyRole,
      broker_id: actor.brokerId,
      declared_by_auth_user_id: actor.authUserId,
      verification_status: 'PENDING',
    }, { onConflict: 'mission_id,subject_id,party_role', ignoreDuplicates: true });
    if (partyError && partyError.code !== '23505') throw partyError;

    const providerRoute = await selectVerificationProvider(admin, capabilityCode, jurisdictionCode);
    const provider = providerRoute?.verification_providers || null;
    const { data: verificationCase, error: caseError } = await admin
      .from('identity_verification_cases')
      .insert({
        subject_id: subjectId,
        mission_id: missionId,
        broker_id: actor.brokerId,
        provider_id: providerRoute?.provider_id || null,
        capability_code: capabilityCode,
        purpose: partyPurpose[partyRole],
        status: 'PENDING_PROVIDER',
        jurisdiction_code: jurisdictionCode,
        idempotency_key: compositeIdempotency,
        created_by_auth_user_id: actor.authUserId,
        created_by_actor_type: 'BROKER',
        created_by_actor_id: actor.teamMemberId || actor.authUserId,
      })
      .select('id,status,provider_id')
      .single();
    if (caseError) throw caseError;

    const providerLaunch = provider
      ? launchVerificationProvider(provider, {
          referenceId: makeVerificationReference(),
          dojahWidgetUrlTemplate: process.env.DOJAH_EASYONBOARD_URL_TEMPLATE,
        })
      : null;
    const launchUrl = providerLaunch?.launchUrl || null;
    const providerReference = providerLaunch?.providerReference || null;
    const providerConfigurationReady = providerLaunch?.ready === true;

    if (providerConfigurationReady && providerLaunch) {
      const { error: updateError } = await admin.rpc('record_identity_verification_decision', {
        p_case_id: verificationCase.id,
        p_new_status: 'READY',
        p_decision: null,
        p_risk_level: 'UNASSESSED',
        p_provider_reference: providerReference,
        p_actor_type: 'SYSTEM',
        p_actor_id: 'VERIFICATION_ROUTER',
      });
      if (updateError) throw updateError;
      const { error: sessionUpdateError } = await admin.from('identity_verification_cases')
        .update({ provider_session_reference: providerLaunch.sessionReference })
        .eq('id', verificationCase.id);
      if (sessionUpdateError) throw sessionUpdateError;
    }

    const { error: auditError } = await admin.from('identity_verification_audit_events').insert({
      case_id: verificationCase.id,
      event_type: 'VERIFICATION_CASE_CREATED',
      actor_type: 'BROKER',
      actor_id: actor.teamMemberId || actor.authUserId,
      new_status: providerConfigurationReady ? 'READY' : 'PENDING_PROVIDER',
      event_metadata: {
        mission_id: missionId,
        party_role: partyRole,
        capability_code: capabilityCode,
        provider_code: provider?.provider_code || null,
        provider_configuration_ready: providerConfigurationReady,
      },
    });
    if (auditError) throw auditError;

    return reply(res, providerConfigurationReady ? 201 : 202, {
      success: true,
      case_id: verificationCase.id,
      subject_id: subjectId,
      status: providerConfigurationReady ? 'READY' : 'PENDING_PROVIDER',
      provider_code: provider?.provider_code || null,
      provider_configuration_ready: providerConfigurationReady,
      launch_url: launchUrl,
      next_action: providerConfigurationReady ? 'OPEN_PROVIDER_VERIFICATION' : 'WAIT_FOR_PROVIDER_CONFIGURATION',
    });
  } catch (error) {
    console.error('[Verification] Case creation failed', error);
    return reply(res, 500, { success: false, error: 'VERIFICATION_CASE_CREATION_FAILED' });
  }
});

verificationRouter.get('/cases/:caseId', async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'VERIFICATION_SERVICE_UNAVAILABLE' });
  const { data, error } = await admin
    .from('identity_verification_cases')
    .select('id,mission_id,subject_id,provider_id,capability_code,purpose,status,decision,risk_level,provider_reference,provider_decision_code,submitted_at,decided_at,verified_at,expires_at,created_at,updated_at')
    .eq('id', req.params.caseId)
    .eq('broker_id', actor.brokerId)
    .maybeSingle();
  if (error) return reply(res, 500, { success: false, error: 'VERIFICATION_CASE_LOOKUP_FAILED' });
  if (!data) return reply(res, 404, { success: false, error: 'VERIFICATION_CASE_NOT_FOUND' });
  return reply(res, 200, { success: true, verification_case: data });
});


verificationRouter.post('/missions/:missionId/integrity/assess', async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  const missionId = String(req.params.missionId || '').trim();
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'INTEGRITY_SERVICE_UNAVAILABLE' });
  if (!missionId || missionId.length > 128) return reply(res, 400, { success: false, error: 'INVALID_MISSION_REFERENCE' });
  try {
    const result = await assessMissionIntegrity({
      admin,
      missionId,
      brokerId: actor.brokerId,
      actorId: actor.teamMemberId || actor.authUserId,
    });
    return reply(res, 200, { success: true, assessment: { assessment_id: result.assessment_id, mission_id: result.mission_id, decision_code: result.decision_code, overall_status: result.overall_status, identity_status: result.identity_status, commercial_status: result.commercial_status, payment_status: result.payment_status, aml_status: result.aml_status, mcf_status: result.mcf_status, flight_status: result.flight_status, decision_summary: result.decision_summary, blocked_actions: result.blocked_actions, ruleset_version: result.ruleset_version, state_version: result.state_version, last_evaluated_at: result.last_evaluated_at } });
  } catch (error) {
    if (error instanceof Error && error.message === 'MISSION_NOT_FOUND') {
      return reply(res, 404, { success: false, error: 'MISSION_NOT_FOUND' });
    }
    console.error('[Mission Integrity] Assessment failed', error);
    return reply(res, 503, { success: false, error: 'MISSION_INTEGRITY_ASSESSMENT_UNAVAILABLE' });
  }
});

verificationRouter.get('/missions/:missionId/integrity', async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'INTEGRITY_SERVICE_UNAVAILABLE' });
  const { data: mission, error: missionError } = await admin.from('missions')
    .select('id,broker_id').eq('id', String(req.params.missionId)).maybeSingle();
  if (missionError) return reply(res, 503, { success: false, error: 'MISSION_INTEGRITY_LOOKUP_FAILED' });
  if (!mission || mission.broker_id !== actor.brokerId) return reply(res, 404, { success: false, error: 'MISSION_NOT_FOUND' });
  const { data, error } = await admin.from('mission_integrity_assessments')
    .select('mission_id,identity_status,commercial_status,payment_status,aml_status,mcf_status,flight_status,overall_status,decision_code,decision_summary,blocked_actions,ruleset_version,state_version,last_evaluated_at')
    .eq('mission_id', String(req.params.missionId)).maybeSingle();
  if (error) return reply(res, 503, { success: false, error: 'MISSION_INTEGRITY_LOOKUP_FAILED' });
  if (!data) return reply(res, 200, { success: true, assessment: null });
  return reply(res, 200, { success: true, assessment: data });
});


function validateIntegrityUpload(req: VerificationRequest, res: Response): Express.Multer.File | null {
  const file = req.file;
  if (!file?.buffer?.length) {
    reply(res, 400, { success: false, error: 'EVIDENCE_FILE_REQUIRED' });
    return null;
  }
  const mime = String(file.mimetype || '').toLowerCase();
  if (!ALLOWED_DOCUMENT_MIMES.has(mime) || !validateFileMagicBytes(file.buffer, mime)) {
    reply(res, 400, { success: false, error: 'EVIDENCE_FILE_TYPE_INVALID' });
    return null;
  }
  return file;
}

function integrityIdempotencyKey(req: Request, brokerId: string, missionId: string): string | null {
  const key = String(req.headers['idempotency-key'] || req.body?.idempotency_key || '').trim();
  if (key.length < 12 || key.length > 128) return null;
  return createHash('sha256').update(brokerId + ':' + missionId + ':' + key).digest('hex');
}

verificationRouter.post('/missions/:missionId/commercial-engagements', handleRequiredSingleFileUpload, async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  const missionId = String(req.params.missionId || '').trim();
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'COMMERCIAL_SERVICE_UNAVAILABLE' });
  const file = validateIntegrityUpload(req, res);
  if (!file) return;
  const idempotencyKey = integrityIdempotencyKey(req, actor.brokerId, missionId);
  if (!idempotencyKey) return reply(res, 400, { success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' });
  const principalSubjectId = String(req.body?.principal_subject_id || '').trim();
  const agreementType = String(req.body?.agreement_type || 'EXTERNAL_AGREEMENT').trim().toUpperCase();
  const optionalDates = ['signed_at','effective_from','effective_until'].map(key => String(req.body?.[key] || '').trim()).filter(Boolean);
  if (optionalDates.some(value => !Number.isFinite(new Date(value).getTime()))) {
    return reply(res, 400, { success: false, error: 'COMMERCIAL_ENGAGEMENT_DATE_INVALID' });
  }
  if (req.body?.effective_from && req.body?.effective_until &&
      new Date(String(req.body.effective_until)).getTime() <= new Date(String(req.body.effective_from)).getTime()) {
    return reply(res, 400, { success: false, error: 'COMMERCIAL_ENGAGEMENT_DATE_RANGE_INVALID' });
  }
  if (!principalSubjectId || !['15D_STANDARD','EXTERNAL_AGREEMENT','CORPORATE_MANDATE','OTHER'].includes(agreementType)) {
    return reply(res, 400, { success: false, error: 'COMMERCIAL_ENGAGEMENT_INPUT_INVALID' });
  }
  try {
    const { data: mission, error: missionError } = await admin.from('missions').select('id,broker_id').eq('id', missionId).maybeSingle();
    if (missionError) throw missionError;
    if (!mission || mission.broker_id !== actor.brokerId) return reply(res, 404, { success: false, error: 'MISSION_NOT_FOUND' });
    const { data: principalRole, error: principalError } = await admin.from('mission_party_roles')
      .select('id,subject_id,party_role,verification_status').eq('mission_id', missionId).eq('subject_id', principalSubjectId).eq('party_role', 'PRINCIPAL').maybeSingle();
    if (principalError) throw principalError;
    if (!principalRole || !hasVerifiedPartyRole([principalRole], principalSubjectId, ['PRINCIPAL'])) {
      return reply(res, 409, { success: false, error: 'VERIFIED_PRINCIPAL_PARTY_REQUIRED' });
    }
    const { data: existing, error: existingError } = await admin.from('mission_commercial_engagements')
      .select('id,status,principal_confirmation_status,version').eq('submission_idempotency_key', idempotencyKey).maybeSingle();
    if (existingError) throw existingError;
    if (existing) return reply(res, 200, { success: true, replayed: true, engagement: existing });

    const documentHash = createHash('sha256').update(file.buffer).digest('hex');
    const storageKey = 'mission-integrity/' + missionId + '/commercial/' + randomUUID();
    if (!await uploadPrivateObject(storageKey, file.buffer, file.mimetype)) {
      return reply(res, 503, { success: false, error: 'COMMERCIAL_DOCUMENT_STORAGE_FAILED' });
    }
    const termsSnapshot = {
      scope: String(req.body?.scope || '').slice(0, 2000),
      payment_terms: String(req.body?.payment_terms || '').slice(0, 2000),
      payment_source: String(req.body?.payment_source || '').slice(0, 1000),
      refund_terms: String(req.body?.refund_terms || '').slice(0, 2000),
      third_party_payer_disclosure: String(req.body?.third_party_payer_disclosure || '').slice(0, 1000),
    };
    const { data: engagement, error } = await admin.from('mission_commercial_engagements').insert({
      mission_id: missionId,
      broker_id: actor.brokerId,
      broker_team_member_id: actor.teamMemberId,
      principal_subject_id: principalSubjectId,
      agreement_type: agreementType,
      agreement_version: String(req.body?.agreement_version || '').slice(0, 80) || null,
      document_storage_provider: 'supabase-private:' + getSupabaseBucket(),
      document_storage_key: storageKey,
      document_sha256: documentHash,
      external_agreement_reference: String(req.body?.external_agreement_reference || '').slice(0, 160) || null,
      status: 'SUBMITTED',
      principal_confirmation_status: 'NOT_REQUESTED',
      signatory_authority_status: 'PENDING',
      signed_at: req.body?.signed_at ? new Date(String(req.body.signed_at)).toISOString() : null,
      effective_from: req.body?.effective_from ? new Date(String(req.body.effective_from)).toISOString() : null,
      effective_until: req.body?.effective_until ? new Date(String(req.body.effective_until)).toISOString() : null,
      terms_snapshot: termsSnapshot,
      submission_idempotency_key: idempotencyKey,
      created_by_auth_user_id: actor.authUserId,
    }).select('id,status,principal_confirmation_status,signatory_authority_status,version,created_at').single();
    if (error) throw error;
    return reply(res, 201, { success: true, engagement, principal_confirmation_required: true, next_action: 'INDEPENDENT_PRINCIPAL_CONFIRMATION' });
  } catch (error) {
    console.error('[Mission Integrity] Commercial engagement submission failed', error);
    return reply(res, 503, { success: false, error: 'COMMERCIAL_ENGAGEMENT_SUBMISSION_FAILED' });
  }
});

verificationRouter.post('/missions/:missionId/payment-declarations', async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  const missionId = String(req.params.missionId || '').trim();
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'PAYMENT_DECLARATION_SERVICE_UNAVAILABLE' });
  const idempotencyKey = integrityIdempotencyKey(req, actor.brokerId, missionId);
  if (!idempotencyKey) return reply(res, 400, { success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' });
  const body = req.body || {};
  const engagementId = String(body.engagement_id || '').trim();
  const principalSubjectId = String(body.principal_subject_id || '').trim();
  const expectedPayerSubjectId = String(body.expected_payer_subject_id || '').trim();
  const expectedRemitterSubjectId = String(body.expected_remitter_subject_id || expectedPayerSubjectId).trim();
  const fundingMethod = String(body.funding_method || '').trim().toUpperCase();
  const currency = String(body.currency_code || '').trim().toUpperCase();
  const amount = Number(body.expected_amount);
  const thirdPartyReason = String(body.third_party_reason || '').trim();
  const collectionChannel = String(body.collection_channel || '').trim().toUpperCase();
  if (expectedPayerSubjectId !== principalSubjectId && !thirdPartyReason) {
    return reply(res, 400, { success: false, error: 'THIRD_PARTY_SOURCE_OF_FUNDS_REASON_REQUIRED' });
  }
  if ((fundingMethod === 'THIRD_PARTY' && expectedPayerSubjectId === principalSubjectId) ||
      (fundingMethod === 'THIRD_PARTY' && expectedRemitterSubjectId !== expectedPayerSubjectId)) {
    return reply(res, 400, { success: false, error: 'THIRD_PARTY_PAYMENT_PARTY_MISMATCH' });
  }
  if (!engagementId || !principalSubjectId || !expectedPayerSubjectId ||
      !['DIRECT_PRINCIPAL','BROKER_COLLECTION','THIRD_PARTY'].includes(fundingMethod) ||
      !['USD','NGN'].includes(currency) || !Number.isFinite(amount) || amount <= 0 ||
      (fundingMethod === 'THIRD_PARTY' && !thirdPartyReason) ||
      (collectionChannel && !['15D_VIRTUAL_ACCOUNT','BROKER_VIRTUAL_ACCOUNT','DIRECT_PROVIDER','EXTERNAL_BANK_TRANSFER','STABLECOIN_PROVIDER','OTHER'].includes(collectionChannel))) {
    return reply(res, 400, { success: false, error: 'PAYMENT_DECLARATION_INPUT_INVALID' });
  }
  try {
    const { data: mission, error: missionError } = await admin.from('missions').select('id,broker_id').eq('id', missionId).maybeSingle();
    if (missionError) throw missionError;
    if (!mission || mission.broker_id !== actor.brokerId) return reply(res, 404, { success: false, error: 'MISSION_NOT_FOUND' });
    const { data: engagement, error: engagementError } = await admin.from('mission_commercial_engagements')
      .select('id,principal_subject_id,status,principal_confirmation_status,signatory_authority_status,effective_from,effective_until')
      .eq('id', engagementId).eq('mission_id', missionId).eq('broker_id', actor.brokerId).maybeSingle();
    if (engagementError) throw engagementError;
    if (!engagement || engagement.principal_subject_id !== principalSubjectId || !isCommercialEngagementReady(engagement)) {
      return reply(res, 409, { success: false, error: 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED' });
    }
    const { data: existing, error: existingError } = await admin.from('mission_payment_declarations')
      .select('id,declaration_status,version').eq('submission_idempotency_key', idempotencyKey).maybeSingle();
    if (existingError) throw existingError;
    if (existing) return reply(res, 200, { success: true, replayed: true, declaration: existing });

    const { data: partyRoles, error: partyError } = await admin.from('mission_party_roles')
      .select('subject_id,party_role,verification_status').eq('mission_id', missionId);
    if (partyError) throw partyError;
    const verifiedRoles = partyRoles || [];
    if (!hasVerifiedPartyRole(verifiedRoles, principalSubjectId, ['PRINCIPAL']) ||
        !hasVerifiedPartyRole(verifiedRoles, expectedPayerSubjectId, fundingMethod === 'THIRD_PARTY' ? ['PAYER'] : ['PRINCIPAL','PAYER']) ||
        !hasVerifiedPartyRole(verifiedRoles, expectedRemitterSubjectId, fundingMethod === 'BROKER_COLLECTION' ? ['BROKER'] : ['PRINCIPAL','PAYER'])) {
      return reply(res, 409, { success: false, error: 'VERIFIED_PAYER_AND_REMITTER_PARTY_ROLES_REQUIRED' });
    }
    if (fundingMethod === 'DIRECT_PRINCIPAL' && (expectedPayerSubjectId !== principalSubjectId || expectedRemitterSubjectId !== principalSubjectId)) {
      return reply(res, 409, { success: false, error: 'DIRECT_PRINCIPAL_PAYER_MISMATCH' });
    }
    if (fundingMethod === 'BROKER_COLLECTION' && expectedRemitterSubjectId === principalSubjectId) {
      return reply(res, 409, { success: false, error: 'BROKER_REMITTER_IDENTITY_REQUIRED' });
    }
    const expectedRecipientSubjectId = String(body.expected_recipient_subject_id || '').trim() || null;
    if (expectedRecipientSubjectId && !verifiedRoles.some(item =>
      item.subject_id === expectedRecipientSubjectId && item.verification_status === 'VERIFIED')) {
      return reply(res, 409, { success: false, error: 'VERIFIED_EXPECTED_RECIPIENT_PARTY_REQUIRED' });
    }
    const { data: declaration, error } = await admin.from('mission_payment_declarations').insert({
      mission_id: missionId,
      engagement_id: engagementId,
      principal_subject_id: principalSubjectId,
      expected_payer_subject_id: expectedPayerSubjectId,
      expected_remitter_subject_id: expectedRemitterSubjectId,
      expected_recipient_subject_id: expectedRecipientSubjectId,
      funding_method: fundingMethod,
      payer_relationship: String(body.payer_relationship || '').slice(0, 240) || null,
      third_party_reason: thirdPartyReason.slice(0, 1000) || null,
      collection_channel: collectionChannel || null,
      expected_amount: amount,
      currency_code: currency,
      declaration_status: 'DECLARED',
      submission_idempotency_key: idempotencyKey,
      declared_by_auth_user_id: actor.authUserId,
      declaration_snapshot: { funding_method: fundingMethod, currency_code: currency, collection_channel: collectionChannel || null, payer_relationship: String(body.payer_relationship || '').slice(0, 240) },
    }).select('id,declaration_status,version,expected_amount,currency_code,created_at').single();
    if (error) throw error;
    return reply(res, 201, { success: true, declaration, principal_confirmation_required: true, next_action: 'PRINCIPAL_PAYMENT_DECLARATION_CONFIRMATION' });
  } catch (error) {
    console.error('[Mission Integrity] Payment declaration failed', error);
    return reply(res, 503, { success: false, error: 'PAYMENT_DECLARATION_FAILED' });
  }
});

verificationRouter.post('/missions/:missionId/payment-evidence', handleRequiredSingleFileUpload, async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  const missionId = String(req.params.missionId || '').trim();
  if (!admin || !actor) return reply(res, 503, { success: false, error: 'PAYMENT_EVIDENCE_SERVICE_UNAVAILABLE' });
  const file = validateIntegrityUpload(req, res);
  if (!file) return;
  const idempotencyKey = integrityIdempotencyKey(req, actor.brokerId, missionId);
  if (!idempotencyKey) return reply(res, 400, { success: false, error: 'IDEMPOTENCY_KEY_REQUIRED' });
  const declarationId = String(req.body?.declaration_id || '').trim();
  const payerSubjectId = String(req.body?.payer_subject_id || '').trim();
  const transactionReference = String(req.body?.external_transaction_reference || '').trim();
  const amount = Number(req.body?.amount);
  const currency = String(req.body?.currency_code || '').trim().toUpperCase();
  const transactionAt = String(req.body?.transaction_at || '').trim();
  if (!declarationId || !payerSubjectId || !transactionReference || !Number.isFinite(amount) || amount <= 0 ||
      !['USD','NGN'].includes(currency) || !transactionAt || !Number.isFinite(new Date(transactionAt).getTime())) {
    return reply(res, 400, { success: false, error: 'PAYMENT_EVIDENCE_INPUT_INVALID' });
  }
  try {
    const { data: mission, error: missionError } = await admin.from('missions').select('id,broker_id').eq('id', missionId).maybeSingle();
    if (missionError) throw missionError;
    if (!mission || mission.broker_id !== actor.brokerId) return reply(res, 404, { success: false, error: 'MISSION_NOT_FOUND' });
    const { data: declaration, error: declarationError } = await admin.from('mission_payment_declarations')
      .select('id,expected_payer_subject_id,expected_remitter_subject_id,expected_amount,currency_code,expected_recipient_subject_id,declaration_status')
      .eq('id', declarationId).eq('mission_id', missionId).maybeSingle();
    if (declarationError) throw declarationError;
    if (!declaration) return reply(res, 404, { success: false, error: 'PAYMENT_DECLARATION_NOT_FOUND' });
    if (!isPaymentDeclarationConfirmed(declaration.declaration_status)) {
      return reply(res, 409, { success: false, error: 'PAYMENT_DECLARATION_NOT_CONFIRMED' });
    }
    const { data: existing, error: existingError } = await admin.from('mission_payment_evidence')
      .select('id,verification_status,transaction_status').eq('submission_idempotency_key', idempotencyKey).maybeSingle();
    if (existingError) throw existingError;
    if (existing) return reply(res, 200, { success: true, replayed: true, evidence: existing });

    const fileHash = createHash('sha256').update(file.buffer).digest('hex');
    const storageKey = 'mission-integrity/' + missionId + '/payments/' + randomUUID();
    if (!await uploadPrivateObject(storageKey, file.buffer, file.mimetype)) {
      return reply(res, 503, { success: false, error: 'PAYMENT_EVIDENCE_STORAGE_FAILED' });
    }
    const mismatch = payerSubjectId !== String(declaration.expected_remitter_subject_id || declaration.expected_payer_subject_id) ||
      currency !== String(declaration.currency_code).toUpperCase() ||
      (declaration.expected_amount != null && amount - Number(declaration.expected_amount) > 0.01);
    const { data: evidence, error } = await admin.from('mission_payment_evidence').insert({
      mission_id: missionId,
      declaration_id: declarationId,
      payer_subject_id: payerSubjectId,
      funding_source_subject_id: declaration.expected_payer_subject_id,
      recipient_subject_id: declaration.expected_recipient_subject_id,
      source_type: 'BROKER_SUBMITTED',
      external_transaction_reference: transactionReference.slice(0, 180),
      amount,
      currency_code: currency,
      transaction_status: 'UNVERIFIED',
      transaction_at: new Date(transactionAt).toISOString(),
      evidence_storage_provider: 'supabase-private:' + getSupabaseBucket(),
      evidence_storage_key: storageKey,
      evidence_sha256: fileHash,
      verification_status: mismatch ? 'EXCEPTION' : 'PENDING',
      verification_metadata: { submitted_by_actor: actor.teamMemberId || actor.authUserId, declaration_match: !mismatch, independent_confirmation: false },
      submission_idempotency_key: idempotencyKey,
    }).select('id,verification_status,transaction_status,amount,currency_code,created_at').single();
    if (error) throw error;
    return reply(res, 201, { success: true, evidence, independent_provider_or_bank_verification_required: true });
  } catch (error) {
    console.error('[Mission Integrity] Payment evidence submission failed', error);
    return reply(res, 503, { success: false, error: 'PAYMENT_EVIDENCE_SUBMISSION_FAILED' });
  }
});


verificationRouter.post('/missions/:missionId/payment-evidence/:paymentEvidenceId/source-of-funds', handleRequiredSingleFileUpload, async (req: VerificationRequest, res: Response) => {
  const admin = getSupabaseAdmin();
  const actor = req.brokerActor;
  const missionId = String(req.params.missionId || '').trim();
  if (!admin || !actor) return reply(res,503,{success:false,error:'SOURCE_OF_FUNDS_SERVICE_UNAVAILABLE'});
  const file = validateIntegrityUpload(req,res);
  if (!file) return;
  const baseIdempotencyKey = integrityIdempotencyKey(req,actor.brokerId,missionId);
  if (!baseIdempotencyKey) return reply(res,400,{success:false,error:'IDEMPOTENCY_KEY_REQUIRED'});
  const idempotencyKey = createHash('sha256').update(baseIdempotencyKey+':SOURCE_TO_BROKER').digest('hex');
  const transactionReference = String(req.body?.external_transaction_reference || '').trim();
  const transactionAt = String(req.body?.transaction_at || '').trim();
  const amount = Number(req.body?.amount);
  const currency = String(req.body?.currency_code || '').trim().toUpperCase();
  if (!transactionReference || !transactionAt || !Number.isFinite(new Date(transactionAt).getTime()) ||
      !Number.isFinite(amount) || amount<=0 || !['USD','NGN'].includes(currency)) {
    return reply(res,400,{success:false,error:'SOURCE_OF_FUNDS_INPUT_INVALID'});
  }
  try {
    const {data:mission,error:missionError}=await admin.from('missions').select('id,broker_id').eq('id',missionId).maybeSingle();
    if(missionError) throw missionError;
    if(!mission||mission.broker_id!==actor.brokerId) return reply(res,404,{success:false,error:'MISSION_NOT_FOUND'});
    const {data:paymentEvidence,error:evidenceError}=await admin.from('mission_payment_evidence')
      .select('id,declaration_id,evidence_leg,amount,currency_code,verification_status,transaction_status')
      .eq('id',req.params.paymentEvidenceId).eq('mission_id',missionId).maybeSingle();
    if(evidenceError) throw evidenceError;
    if(!paymentEvidence||paymentEvidence.evidence_leg!=='PAYMENT_TO_15D') return reply(res,404,{success:false,error:'PAYMENT_EVIDENCE_NOT_FOUND'});
    const {data:declaration,error:declarationError}=await admin.from('mission_payment_declarations')
      .select('id,expected_payer_subject_id,expected_remitter_subject_id,declaration_status')
      .eq('id',paymentEvidence.declaration_id).eq('mission_id',missionId).maybeSingle();
    if(declarationError) throw declarationError;
    if(!declaration||!isPaymentDeclarationConfirmed(declaration.declaration_status)||
       declaration.expected_payer_subject_id===String(declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id)) {
      return reply(res,409,{success:false,error:'SEPARATE_SOURCE_OF_FUNDS_EVIDENCE_NOT_REQUIRED'});
    }
    if(Math.abs(amount-Number(paymentEvidence.amount))>0.01||currency!==String(paymentEvidence.currency_code).toUpperCase()) {
      return reply(res,409,{success:false,error:'SOURCE_OF_FUNDS_AMOUNT_CURRENCY_MISMATCH'});
    }
    const {data:existing,error:existingError}=await admin.from('mission_payment_evidence')
      .select('id,verification_status,transaction_status').eq('submission_idempotency_key',idempotencyKey).maybeSingle();
    if(existingError) throw existingError;
    if(existing) return reply(res,200,{success:true,replayed:true,evidence:existing});

    const fileHash=createHash('sha256').update(file.buffer).digest('hex');
    const storageKey='mission-integrity/'+missionId+'/source-of-funds/'+randomUUID();
    if(!await uploadPrivateObject(storageKey,file.buffer,file.mimetype)) return reply(res,503,{success:false,error:'SOURCE_OF_FUNDS_STORAGE_FAILED'});
    const {data:evidence,error}=await admin.from('mission_payment_evidence').insert({
      mission_id:missionId,declaration_id:declaration.id,evidence_leg:'SOURCE_TO_BROKER',
      related_payment_evidence_id:paymentEvidence.id,
      payer_subject_id:declaration.expected_payer_subject_id,
      funding_source_subject_id:declaration.expected_payer_subject_id,
      recipient_subject_id:declaration.expected_remitter_subject_id,
      source_type:'BROKER_SUBMITTED',
      external_transaction_reference:transactionReference.slice(0,180),
      amount,currency_code:currency,transaction_status:'UNVERIFIED',
      transaction_at:new Date(transactionAt).toISOString(),
      evidence_storage_provider:'supabase-private:'+getSupabaseBucket(),
      evidence_storage_key:storageKey,evidence_sha256:fileHash,
      verification_status:'PENDING',
      verification_metadata:{submitted_by_actor:actor.teamMemberId||actor.authUserId,independent_confirmation:false,related_payment_evidence_id:paymentEvidence.id},
      submission_idempotency_key:idempotencyKey,
    }).select('id,evidence_leg,verification_status,transaction_status,amount,currency_code,created_at').single();
    if(error) throw error;
    return reply(res,201,{success:true,evidence,independent_review_required:true});
  } catch(error) {
    console.error('[Mission Integrity] Source-of-funds evidence submission failed',error);
    return reply(res,503,{success:false,error:'SOURCE_OF_FUNDS_SUBMISSION_FAILED'});
  }
});
