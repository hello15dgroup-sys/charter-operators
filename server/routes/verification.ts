import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { getSupabaseAdmin } from '../services/supabase.ts';
import {
  createDojahEasyOnboardUrl,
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
  PRINCIPAL: 'MISSION_PRINCIPAL',
  PASSENGER: 'PASSENGER',
  AUTHORISED_REPRESENTATIVE: 'AUTHORISED_REPRESENTATIVE',
  PAYER: 'PAYER',
  REFUND_BENEFICIARY: 'REFUND_BENEFICIARY',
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

    if (partyRole === 'PRINCIPAL' && mission.client_id) {
      const { data: client, error: clientError } = await admin
        .from('broker_clients')
        .select('id,broker_id,full_name,company_name,client_type')
        .eq('id', mission.client_id)
        .eq('broker_id', actor.brokerId)
        .maybeSingle();
      if (clientError) throw clientError;
      if (client) {
        canonicalName = String(client.company_name || client.full_name || canonicalName).trim();
        subjectKind = ['COMPANY','CORPORATE','LEGAL_ENTITY'].includes(String(client.client_type || '').toUpperCase())
          ? 'LEGAL_ENTITY' : 'PERSON';
        linkedEntityType = 'BROKER_CLIENT';
        linkedEntityId = client.id;
      }
    }

    if (!canonicalName || !['PERSON','LEGAL_ENTITY'].includes(subjectKind)) {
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

    let subjectId: string | null = null;
    if (linkedEntityType === 'BROKER_CLIENT') {
      const { data: link, error: linkError } = await admin
        .from('identity_subject_links')
        .select('subject_id')
        .eq('entity_type', linkedEntityType)
        .eq('entity_id', linkedEntityId)
        .eq('link_status', 'ACTIVE')
        .maybeSingle();
      if (linkError) throw linkError;
      subjectId = link?.subject_id || null;
    }

    if (!subjectId) {
      const { data: subject, error: subjectError } = await admin
        .from('identity_subjects')
        .insert({ subject_kind: subjectKind, canonical_name: canonicalName, country_code: jurisdictionCode })
        .select('id')
        .single();
      if (subjectError) throw subjectError;
      subjectId = subject.id;

      const { error: linkError } = await admin.from('identity_subject_links').insert({
        subject_id: subjectId,
        entity_type: linkedEntityType,
        entity_id: linkedEntityId,
        declared_capacity: partyRole,
        source_system: '15D_WINGS_BROKER_PLATFORM',
      });
      if (linkError && linkError.code !== '23505') throw linkError;
    }

    const { error: partyError } = await admin.from('mission_party_roles').insert({
      mission_id: missionId,
      subject_id: subjectId,
      party_role: partyRole,
      broker_id: actor.brokerId,
      declared_by_auth_user_id: actor.authUserId,
      verification_status: 'PENDING',
    });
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

    let launchUrl: string | null = null;
    let providerReference: string | null = null;
    let providerConfigurationReady = false;

    if (provider?.provider_code === 'DOJAH' && provider.adapter_key === 'DOJAH_EASYONBOARD') {
      providerReference = makeVerificationReference();
      launchUrl = createDojahEasyOnboardUrl(process.env.DOJAH_EASYONBOARD_URL_TEMPLATE, providerReference);
      providerConfigurationReady = Boolean(launchUrl);
      if (launchUrl) {
        const { error: updateError } = await admin.from('identity_verification_cases').update({
          status: 'READY',
          provider_reference: providerReference,
          provider_session_reference: 'DOJAH_EASYONBOARD',
          updated_by_actor_type: 'SYSTEM',
          updated_by_actor_id: 'VERIFICATION_ROUTER',
          updated_at: new Date().toISOString(),
        }).eq('id', verificationCase.id);
        if (updateError) throw updateError;
      }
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
