import type { SupabaseClient } from '@supabase/supabase-js';

type DomainStatus = 'NOT_STARTED'|'PENDING'|'VERIFIED'|'EXCEPTION'|'RESTRICTED'|'REJECTED'|'EXPIRED'|'NOT_APPLICABLE';
type DecisionCode = 'GO'|'CONDITIONAL'|'HOLD'|'NO_GO';
const RULESET_VERSION = '15D-MISSION-INTEGRITY-1.0';
const rows = <T,>(value: T[] | null | undefined): T[] => Array.isArray(value) ? value : [];

export async function assessMissionIntegrity(input: { admin: SupabaseClient; missionId: string; brokerId: string; actorId: string }) {
  const { admin, missionId, brokerId, actorId } = input;
  const { data: mission, error: missionError } = await admin.from('missions').select('id,broker_id').eq('id',missionId).maybeSingle();
  if (missionError) throw missionError;
  if (!mission || mission.broker_id !== brokerId) throw new Error('MISSION_NOT_FOUND');

  const [partyQ, caseQ, engagementQ, declarationQ, entitlementQ] = await Promise.all([
    admin.from('mission_party_roles').select('id,party_role,verification_status,subject_id').eq('mission_id',missionId),
    admin.from('identity_verification_cases').select('id,status,decision,risk_level,expires_at,subject_id,created_at').eq('mission_id',missionId),
    admin.from('mission_commercial_engagements').select('id,status,principal_confirmation_status,signatory_authority_status,effective_from,effective_until,version').eq('mission_id',missionId).order('version',{ascending:false}).limit(1),
    admin.from('mission_payment_declarations').select('id,declaration_status,expected_payer_subject_id,expected_recipient_subject_id,expected_amount,currency_code,version').eq('mission_id',missionId).order('version',{ascending:false}).limit(1),
    admin.from('mission_refund_entitlements').select('id,status,entitled_subject_id,original_payer_subject_id,basis_evidence_id,effective_until,version').eq('mission_id',missionId).order('version',{ascending:false}).limit(1),
  ]);
  for (const q of [partyQ,caseQ,engagementQ,declarationQ,entitlementQ]) if(q.error) throw q.error;

  const parties=rows(partyQ.data).filter(p=>p.party_role!=='OPERATOR_CONTACT');
  const cases=rows(caseQ.data);
  let identity:DomainStatus='NOT_STARTED';
  if(parties.length){
    const checks=parties.map(p=>{
      const c=cases.filter(x=>x.subject_id===p.subject_id).sort((a,b)=>new Date(b.created_at||0).getTime()-new Date(a.created_at||0).getTime())[0];
      if(p.verification_status==='REJECTED'||c?.status==='REJECTED') return 'REJECTED';
      if(p.verification_status==='EXCEPTION'||c?.status==='PENDING_REVIEW') return 'EXCEPTION';
      if(p.verification_status==='VERIFIED'&&c?.status==='VERIFIED'&&c?.decision==='PASS'&&(!c.expires_at||new Date(c.expires_at).getTime()>Date.now())) return 'VERIFIED';
      return 'PENDING';
    });
    identity=checks.includes('REJECTED')?'REJECTED':checks.includes('EXCEPTION')?'EXCEPTION':checks.every(x=>x==='VERIFIED')?'VERIFIED':'PENDING';
  }

  const engagement=rows(engagementQ.data)[0];
  let commercial:DomainStatus='NOT_STARTED';
  if(engagement){
    if(['REJECTED','REVOKED'].includes(engagement.status)) commercial='REJECTED';
    else if(engagement.status==='CONFLICT'||engagement.principal_confirmation_status==='DISPUTED'||engagement.signatory_authority_status==='EXCEPTION') commercial='EXCEPTION';
    else if(engagement.status==='EXPIRED'||(engagement.effective_until&&new Date(engagement.effective_until).getTime()<=Date.now())) commercial='EXPIRED';
    else if(engagement.status==='VERIFIED'&&engagement.principal_confirmation_status==='CONFIRMED'&&engagement.signatory_authority_status==='VERIFIED'&&(!engagement.effective_from||new Date(engagement.effective_from).getTime()<=Date.now())) commercial='VERIFIED';
    else commercial='PENDING';
  }

  const declaration=rows(declarationQ.data)[0];
  let payment:DomainStatus='NOT_STARTED';
  if(declaration){
    const {data:evidence,error}=await admin.from('mission_payment_evidence').select('source_type,transaction_status,verification_status,verification_metadata,payer_subject_id,recipient_subject_id,amount,currency_code').eq('mission_id',missionId).eq('declaration_id',declaration.id);
    if(error) throw error;
    const items=rows(evidence);
    const independentlyConfirmed=items.filter(e=>['PROVIDER_CONFIRMED','BANK_EVIDENCE','VIRTUAL_ACCOUNT_COLLECTION','THIRD_PARTY_PROVIDER'].includes(e.source_type)||(e.source_type==='MANUAL_REVIEW'&&e.verification_metadata?.independent_confirmation===true));
    const payerMatches=independentlyConfirmed.every(e=>e.payer_subject_id===declaration.expected_payer_subject_id);
    const recipientMatches=!declaration.expected_recipient_subject_id||independentlyConfirmed.every(e=>e.recipient_subject_id===declaration.expected_recipient_subject_id);
    const currencyMatches=independentlyConfirmed.every(e=>String(e.currency_code||'').toUpperCase()===String(declaration.currency_code||'').toUpperCase());
    const settledTotal=independentlyConfirmed.filter(e=>e.verification_status==='VERIFIED'&&e.transaction_status==='SETTLED').reduce((sum,e)=>sum+Number(e.amount||0),0);
    const amountMatches=declaration.expected_amount==null||Math.abs(settledTotal-Number(declaration.expected_amount))<=0.01;
    if(declaration.declaration_status==='REVOKED'||items.some(e=>['REJECTED','REVERSED'].includes(e.verification_status)||e.transaction_status==='REVERSED')) payment='REJECTED';
    else if(declaration.declaration_status==='EXCEPTION'||items.some(e=>e.verification_status==='EXCEPTION'||e.transaction_status==='DISPUTED')) payment='EXCEPTION';
    else if(declaration.declaration_status==='CONFIRMED'&&independentlyConfirmed.length>0&&independentlyConfirmed.every(e=>e.verification_status==='VERIFIED'&&e.transaction_status==='SETTLED')&&payerMatches&&recipientMatches&&currencyMatches&&amountMatches) payment='VERIFIED';
    else if(independentlyConfirmed.length>0&&(!payerMatches||!recipientMatches||!currencyMatches||!amountMatches)) payment='EXCEPTION';
    else payment='PENDING';
  }

  const entitlement=rows(entitlementQ.data)[0];
  let mcf:DomainStatus='NOT_STARTED';
  if(entitlement){
    if(entitlement.status==='DISPUTED') mcf='EXCEPTION';
    else if(['REVOKED','SUPERSEDED'].includes(entitlement.status)) mcf='REJECTED';
    else if(entitlement.effective_until&&new Date(entitlement.effective_until).getTime()<=Date.now()) mcf='EXPIRED';
    else if(entitlement.status==='VERIFIED'&&entitlement.original_payer_subject_id&&entitlement.entitled_subject_id&&entitlement.basis_evidence_id) mcf='VERIFIED';
    else mcf='PENDING';
  }

  // These two domains intentionally remain fail-closed until their evidence integrations are connected.
  const aml:DomainStatus='PENDING';
  const flight:DomainStatus='PENDING';
  const domains:[string,DomainStatus][]=[['IDENTITY',identity],['COMMERCIAL',commercial],['PAYMENT',payment],['AML',aml],['MCF',mcf],['FLIGHT',flight]];
  const reasons=domains.filter(([,s])=>s!=='VERIFIED'&&s!=='NOT_APPLICABLE').map(([d,s])=>({code:d+'_'+s,domain:d,detail:d+' evidence is '+s.toLowerCase().replaceAll('_',' ')+'.'}));
  const risks=cases.map(c=>String(c.risk_level||'UNASSESSED').toUpperCase());
  const riskLevel=risks.includes('PROHIBITED')?'PROHIBITED':risks.includes('HIGH')?'HIGH':risks.includes('MEDIUM')?'MEDIUM':risks.includes('LOW')?'LOW':'UNASSESSED';
  const rejected=domains.some(([,s])=>s==='REJECTED'||s==='RESTRICTED')||riskLevel==='PROHIBITED';
  const clear=domains.every(([,s])=>s==='VERIFIED'||s==='NOT_APPLICABLE');
  const decision:DecisionCode=rejected?'NO_GO':clear&&riskLevel==='LOW'?'GO':clear&&riskLevel==='MEDIUM'?'CONDITIONAL':'HOLD';
  const summary=decision==='NO_GO'?'A rejected or prohibited integrity condition prevents this mission from proceeding.':decision==='GO'?'All required integrity domains are verified under the active ruleset.':decision==='CONDITIONAL'?'All domains are resolved, with additional controls required.':'One or more required evidence domains remain incomplete or unresolved.';
  const payload={
    identity_status:identity,commercial_status:commercial,payment_status:payment,aml_status:aml,mcf_status:mcf,flight_status:flight,
    decision_code:decision,decision_summary:summary,risk_level:riskLevel,
    blocked_actions:decision==='GO'?[]:['MISSION_ACTIVATION','PROVIDER_SETTLEMENT','REFUND_DISBURSEMENT','BENEFICIARY_CHANGE'],
    decision_reasons:reasons,ruleset_version:RULESET_VERSION,
  };
  const {data,error}=await admin.rpc('record_mission_integrity_assessment',{p_mission_id:missionId,p_payload:payload,p_actor_type:'SYSTEM',p_actor_id:actorId});
  if(error) throw error;
  return {...data,...payload,assessed_at:new Date().toISOString()};
}

export async function assertMissionIntegrityAction(input: {
  admin: SupabaseClient;
  missionId: string;
  action: 'MISSION_ACTIVATION'|'PROVIDER_SETTLEMENT'|'REFUND_DISBURSEMENT'|'BENEFICIARY_CHANGE';
}) {
  const { data, error } = await input.admin.rpc('assert_mission_integrity_action', {
    p_mission_id: input.missionId,
    p_action: input.action,
    p_max_age_seconds: 300,
  });
  if (error || data !== true) throw new Error(error?.message || 'MISSION_INTEGRITY_ACTION_BLOCKED');
  return true;
}
