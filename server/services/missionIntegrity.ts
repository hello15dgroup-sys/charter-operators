import type { SupabaseClient } from '@supabase/supabase-js';

type DomainStatus = 'NOT_STARTED'|'PENDING'|'VERIFIED'|'EXCEPTION'|'RESTRICTED'|'REJECTED'|'EXPIRED'|'NOT_APPLICABLE';
type DecisionCode = 'GO'|'CONDITIONAL'|'HOLD'|'NO_GO';
const RULESET_VERSION = '15D-MISSION-INTEGRITY-1.0';
const rows = <T,>(value: T[] | null | undefined): T[] => Array.isArray(value) ? value : [];
export function resolveCoreIdentityOutcome(
  subjectKind: string | undefined,
  verificationCases: Array<{
    id?: string | null;
    capability_code?: string | null;
    status?: string | null;
    decision?: string | null;
    expires_at?: string | null;
    created_at?: string | null;
  }>,
  nowMs = Date.now(),
  partyStatus?: string | null,
): DomainStatus {
  if (subjectKind !== 'PERSON' && subjectKind !== 'LEGAL_ENTITY') return 'PENDING';
  if (partyStatus === 'REVOKED' || partyStatus === 'REJECTED') return 'REJECTED';
  if (partyStatus === 'EXCEPTION') return 'EXCEPTION';
  if (partyStatus !== undefined && partyStatus !== 'VERIFIED') return 'PENDING';
  const requiredCapability=subjectKind==='LEGAL_ENTITY'
    ? 'BUSINESS_VERIFICATION'
    : 'IDENTITY_DOCUMENT_VERIFICATION';
  const latest=verificationCases
    .filter(item=>item.capability_code===requiredCapability)
    .sort((a,b)=>new Date(b.created_at||0).getTime()-new Date(a.created_at||0).getTime()||
      String(b.id||'').localeCompare(String(a.id||'')))[0];
  if(!latest)return 'PENDING';
  if(latest.status==='REJECTED'||latest.status==='REVOKED'||latest.decision==='FAIL')return 'REJECTED';
  if(latest.status==='PENDING_REVIEW'||latest.decision==='REFER'||latest.decision==='INCONCLUSIVE')return 'EXCEPTION';
  if(latest.status==='VERIFIED'&&latest.decision==='PASS'&&
     (!latest.expires_at||new Date(latest.expires_at).getTime()>nowMs))return 'VERIFIED';
  return 'PENDING';
}

export function resolveAmlScreeningOutcome(
  screening: { status?: string | null; risk_level?: string | null; expires_at?: string | null } | null | undefined,
  nowMs = Date.now(),
): DomainStatus {
  if (!screening) return 'PENDING';
  if (screening.status === 'CONFIRMED_MATCH') return 'REJECTED';
  if (screening.risk_level === 'PROHIBITED') return 'RESTRICTED';
  if (screening.status === 'REVIEW_REQUIRED' || screening.risk_level === 'HIGH') return 'EXCEPTION';
  if (screening.status === 'EXPIRED' ||
      (screening.expires_at && new Date(screening.expires_at).getTime() <= nowMs)) return 'EXPIRED';
  if (screening.status === 'CLEAR' &&
      screening.expires_at && new Date(screening.expires_at).getTime() > nowMs &&
      ['LOW','MEDIUM'].includes(String(screening.risk_level || ''))) return 'VERIFIED';
  return 'PENDING';
}

export function resolveOverallRiskLevel(riskLevels: Array<string | null | undefined>): string {
  const assessed=riskLevels.map(value=>String(value||'UNASSESSED').toUpperCase())
    .filter(value=>value!=='UNASSESSED');
  if (assessed.includes('PROHIBITED')) return 'PROHIBITED';
  if (assessed.includes('HIGH')) return 'HIGH';
  if (assessed.includes('MEDIUM')) return 'MEDIUM';
  if (assessed.includes('LOW')) return 'LOW';
  return 'UNASSESSED';
}

export function resolveExpectedPaymentRecipientMatch(
  expectedRecipientSubjectId: string | null | undefined,
  independentlyConfirmedRecipientSubjectIds: Array<string | null | undefined>,
): boolean {
  return Boolean(expectedRecipientSubjectId) &&
    independentlyConfirmedRecipientSubjectIds.length > 0 &&
    independentlyConfirmedRecipientSubjectIds.every(value => value === expectedRecipientSubjectId);
}

export function resolvePayerOwnershipOutcome(
  expectedPayerSubjectId: string | null | undefined,
  review: { status?: string | null; payer_subject_id?: string | null } | null | undefined,
): DomainStatus {
  if (!review) return 'PENDING';
  if (review.status === 'REJECTED') return 'REJECTED';
  if (review.status === 'EXCEPTION') return 'EXCEPTION';
  if (review.status === 'VERIFIED' && expectedPayerSubjectId &&
      review.payer_subject_id === expectedPayerSubjectId) return 'VERIFIED';
  return 'PENDING';
}

export function hasVerifiedRefundEntitlementBasis(input: {
  basis_type?: string | null;
  basis_evidence_id?: string | null;
  basis_engagement_id?: string | null;
  authority_evidence_reference?: string | null;
} | null | undefined): boolean {
  if (!input) return false;
  if (input.basis_type === 'ORIGINAL_FUNDING_SOURCE') return Boolean(input.basis_evidence_id);
  if (input.basis_type === 'COMMERCIAL_AGREEMENT') return Boolean(input.basis_engagement_id);
  return ['PRINCIPAL_INSTRUCTION','THIRD_PARTY_AUTHORITY','STRATEGIC_AUTHORITY_DECISION'].includes(String(input.basis_type || '')) &&
    Boolean(String(input.authority_evidence_reference || '').trim());
}

export function resolveAmlTransactionOutcome(
  observation: { status?: string | null } | null | undefined,
  review: { status?: string | null; risk_level?: string | null } | null | undefined,
): DomainStatus {
  if (!observation || !review) return 'PENDING';
  if (observation.status === 'CONFIRMED_SUSPICIOUS' ||
      review.status === 'CONFIRMED_SUSPICIOUS' ||
      review.risk_level === 'PROHIBITED') return 'REJECTED';
  // The raw observation is append-only and normally remains OBSERVED forever.
  // REVIEW_REQUIRED can be resolved by a documented reviewer disposition;
  // ESCALATED requires a separate escalation-resolution workflow.
  if (observation.status === 'ESCALATED' ||
      review.status === 'ESCALATED' ||
      review.status === 'REVIEW_REQUIRED' ||
      review.risk_level === 'HIGH') return 'EXCEPTION';
  if (!['OBSERVED','REVIEW_REQUIRED'].includes(String(observation.status || ''))) return 'PENDING';
  return review.status === 'CLEARED' && ['LOW','MEDIUM'].includes(String(review.risk_level || ''))
    ? 'VERIFIED'
    : 'PENDING';
}


export async function assessMissionIntegrity(input: { admin: SupabaseClient; missionId: string; brokerId: string; actorId: string }) {
  const { admin, missionId, brokerId, actorId } = input;
  const { data: mission, error: missionError } = await admin.from('missions').select('id,broker_id').eq('id',missionId).maybeSingle();
  if (missionError) throw missionError;
  if (!mission || mission.broker_id !== brokerId) throw new Error('MISSION_NOT_FOUND');

  const {data:missionRecord,error:missionRecordError}=await admin.from('missions')
    .select('id,operator_id,operator_aircraft,permit_required,fuel_supplier,fuel_release_number,fuel_status')
    .eq('id',missionId).maybeSingle();
  if(missionRecordError) throw missionRecordError;
  const [partyQ, caseQ, engagementQ, declarationQ, entitlementQ, amlCaseQ, amlAlertQ, amlTransactionQ, amlReviewQ, payerOwnershipQ,
    operatorAssuranceQ,missionDocsQ,operatorDocsQ,aircraftDocsQ,operatorEngagementQ] = await Promise.all([
    admin.from('mission_party_roles').select('id,party_role,verification_status,subject_id').eq('mission_id',missionId),
    admin.from('identity_verification_cases').select('id,status,decision,risk_level,expires_at,subject_id,capability_code,created_at').eq('mission_id',missionId),
    admin.from('mission_commercial_engagements').select('id,status,principal_confirmation_status,signatory_authority_status,effective_from,effective_until,version').eq('mission_id',missionId).order('version',{ascending:false}).limit(1),
    admin.from('mission_payment_declarations').select('id,declaration_status,expected_payer_subject_id,expected_remitter_subject_id,expected_recipient_subject_id,expected_amount,currency_code,version').eq('mission_id',missionId).order('version',{ascending:false}).limit(1),
    admin.from('mission_refund_entitlements').select('id,status,entitled_subject_id,original_payer_subject_id,basis_type,basis_evidence_id,basis_engagement_id,authority_evidence_reference,refund_route_type,refund_destination_id,effective_until,version').eq('mission_id',missionId).order('version',{ascending:false}).limit(1),
    admin.from('mission_aml_screening_cases').select('id,subject_id,screening_type,status,risk_level,expires_at,screening_version').eq('mission_id',missionId).order('screening_version',{ascending:false}),
    admin.from('mission_aml_alerts').select('id,status,severity,reason_code').eq('mission_id',missionId).in('status',['OPEN','UNDER_REVIEW','CONFIRMED','ESCALATED']),
    admin.from('mission_aml_transaction_observations').select('payment_evidence_id,status').eq('mission_id',missionId),
    admin.from('mission_aml_transaction_reviews').select('payment_evidence_id,status,risk_level,created_at').eq('mission_id',missionId).order('created_at',{ascending:false}),
    admin.from('mission_payment_payer_ownership_reviews').select('payment_evidence_id,payer_subject_id,review_version,status').eq('mission_id',missionId).order('review_version',{ascending:false}),
    admin.from('mission_operator_assurance').select('operator_id,pillar,assurance_status,version,due_at,evidence_payload').eq('mission_id',missionId).order('version',{ascending:false}),
    admin.from('orm_mission_document_readiness').select('mission_document_readiness,mandatory_documents_required,mandatory_documents_satisfied').eq('mission_id',missionId).maybeSingle(),
    missionRecord?.operator_id ? admin.from('orm_operator_document_readiness').select('document_readiness,mandatory_documents_required,mandatory_documents_satisfied').eq('operator_id',missionRecord.operator_id).maybeSingle() : Promise.resolve({data:null,error:null}),
    missionRecord?.operator_aircraft ? admin.from('orm_aircraft_document_readiness').select('document_readiness,mandatory_documents_required,mandatory_documents_satisfied').eq('tail_number',missionRecord.operator_aircraft).maybeSingle() : Promise.resolve({data:null,error:null}),
    missionRecord?.operator_id ? admin.from('operator_mission_engagements').select('status').eq('mission_reference',missionId).eq('organisation_id',missionRecord.operator_id).order('updated_at',{ascending:false}).limit(1).maybeSingle() : Promise.resolve({data:null,error:null}),
  ]);
  for (const q of [partyQ,caseQ,engagementQ,declarationQ,entitlementQ,amlCaseQ,amlAlertQ,amlTransactionQ,amlReviewQ,payerOwnershipQ,operatorAssuranceQ,missionDocsQ,operatorDocsQ,aircraftDocsQ,operatorEngagementQ]) if(q.error) throw q.error;

  const parties=rows(partyQ.data).filter(p=>p.party_role!=='OPERATOR_CONTACT');
  const partySubjectIds=parties.map(p=>p.subject_id);
  const partySubjectsLookup: {data:{id:string;subject_kind:string}[]|null;error:unknown}=partySubjectIds.length
    ? await admin.from('identity_subjects').select('id,subject_kind').in('id',partySubjectIds)
    : {data:[],error:null};
  if(partySubjectsLookup.error) throw partySubjectsLookup.error;
  const subjectKindById=new Map((partySubjectsLookup.data||[]).map(subject=>[subject.id,subject.subject_kind] as const));
  const cases=rows(caseQ.data);
  let identity:DomainStatus='NOT_STARTED';
  if(parties.length){
    const checks=parties.map(p=>resolveCoreIdentityOutcome(subjectKindById.get(p.subject_id),
      cases.filter(item=>item.subject_id===p.subject_id),Date.now(),p.verification_status));
    identity=checks.includes('REJECTED')?'REJECTED':checks.includes('EXCEPTION')?'EXCEPTION':checks.every(x=>x==='VERIFIED')?'VERIFIED':'PENDING';
  }

  const engagement=rows(engagementQ.data)[0];
  let commercial:DomainStatus='NOT_STARTED';
  if(engagement){
    if(['REJECTED','REVOKED'].includes(engagement.status)) commercial='REJECTED';
    else if(engagement.status==='CONFLICT'||engagement.principal_confirmation_status==='DISPUTED'||engagement.signatory_authority_status==='EXCEPTION') commercial='EXCEPTION';
    else if(engagement.status==='EXPIRED'||(engagement.effective_until&&new Date(engagement.effective_until).getTime()<=Date.now())) commercial='EXPIRED';
    else if(engagement.status==='VERIFIED'&&engagement.principal_confirmation_status==='CONFIRMED'&&['VERIFIED','NOT_APPLICABLE'].includes(engagement.signatory_authority_status)&&(!engagement.effective_from||new Date(engagement.effective_from).getTime()<=Date.now())) commercial='VERIFIED';
    else commercial='PENDING';
  }

  const declaration=rows(declarationQ.data)[0];
  const {data:paymentEvidenceData,error:paymentEvidenceError}=await admin.from('mission_payment_evidence').select('id,declaration_id,evidence_leg,related_payment_evidence_id,source_type,transaction_status,verification_status,verification_metadata,payer_subject_id,funding_source_subject_id,recipient_subject_id,amount,currency_code').eq('mission_id',missionId);
  if(paymentEvidenceError) throw paymentEvidenceError;
  const allPaymentEvidence=rows(paymentEvidenceData);
  let payment:DomainStatus='NOT_STARTED';
  if(declaration){
    const items=allPaymentEvidence.filter(e=>e.declaration_id===declaration.id&&e.evidence_leg==='PAYMENT_TO_15D');
    const sourceItems=allPaymentEvidence.filter(e=>e.declaration_id===declaration.id&&e.evidence_leg==='SOURCE_TO_BROKER');
    const independentlyConfirmed=items.filter(e=>['PROVIDER_CONFIRMED','BANK_EVIDENCE','VIRTUAL_ACCOUNT_COLLECTION','THIRD_PARTY_PROVIDER'].includes(e.source_type)||(e.source_type==='MANUAL_REVIEW'&&e.verification_metadata?.independent_confirmation===true));
    const payerMatches=independentlyConfirmed.every(e=>e.payer_subject_id===(declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id));
    const sourceMatches=independentlyConfirmed.every(e=>e.funding_source_subject_id===declaration.expected_payer_subject_id);
    const recipientMatches=resolveExpectedPaymentRecipientMatch(
      declaration.expected_recipient_subject_id,
      independentlyConfirmed.map(e=>e.recipient_subject_id),
    );
    const currencyMatches=independentlyConfirmed.every(e=>String(e.currency_code||'').toUpperCase()===String(declaration.currency_code||'').toUpperCase());
    const settledTotal=independentlyConfirmed.filter(e=>e.verification_status==='VERIFIED'&&e.transaction_status==='SETTLED').reduce((sum,e)=>sum+Number(e.amount||0),0);
    const amountWithinExpected=declaration.expected_amount==null||settledTotal<=Number(declaration.expected_amount)+0.01;
    const amountComplete=declaration.expected_amount==null||Math.abs(settledTotal-Number(declaration.expected_amount))<=0.01;
    const payerOwnershipReviews=rows(payerOwnershipQ.data);
    const latestPayerOwnershipByEvidence=new Map<string,typeof payerOwnershipReviews[number]>();
    for(const review of payerOwnershipReviews){
      if(!latestPayerOwnershipByEvidence.has(review.payment_evidence_id)) latestPayerOwnershipByEvidence.set(review.payment_evidence_id,review);
    }
    const expectedRemitter=declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id;
    const payerOwnershipOutcomes=independentlyConfirmed.map(evidence=>
      resolvePayerOwnershipOutcome(expectedRemitter,latestPayerOwnershipByEvidence.get(evidence.id)));
    const payerOwnershipRejected=payerOwnershipOutcomes.includes('REJECTED');
    const payerOwnershipException=payerOwnershipOutcomes.includes('EXCEPTION');
    const payerOwnershipVerified=payerOwnershipOutcomes.length>0&&payerOwnershipOutcomes.every(status=>status==='VERIFIED');
    const sourceOfFundsMatches=declaration.expected_payer_subject_id===(declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id)||items.every(paymentItem=>{
      const source=sourceItems.find(item=>item.related_payment_evidence_id===paymentItem.id);
      return Boolean(source&&source.verification_status==='VERIFIED'&&source.transaction_status==='SETTLED'&&source.source_type==='MANUAL_REVIEW'&&source.verification_metadata?.independent_confirmation===true&&source.payer_subject_id===declaration.expected_payer_subject_id&&source.recipient_subject_id===(declaration.expected_remitter_subject_id||declaration.expected_payer_subject_id)&&Math.abs(Number(source.amount)-Number(paymentItem.amount))<=0.01&&String(source.currency_code).toUpperCase()===String(paymentItem.currency_code).toUpperCase());
    });
    if(declaration.declaration_status==='REVOKED'||payerOwnershipRejected||items.some(e=>['REJECTED','REVERSED'].includes(e.verification_status)||e.transaction_status==='REVERSED')||sourceItems.some(e=>['REJECTED','REVERSED'].includes(e.verification_status)||e.transaction_status==='REVERSED')) payment='REJECTED';
    else if(declaration.declaration_status==='EXCEPTION'||payerOwnershipException||items.some(e=>e.verification_status==='EXCEPTION'||e.transaction_status==='DISPUTED')||sourceItems.some(e=>e.verification_status==='EXCEPTION'||e.transaction_status==='DISPUTED')) payment='EXCEPTION';
    else if(declaration.declaration_status==='CONFIRMED'&&independentlyConfirmed.length>0&&independentlyConfirmed.every(e=>e.verification_status==='VERIFIED'&&e.transaction_status==='SETTLED')&&payerMatches&&sourceMatches&&recipientMatches&&currencyMatches&&amountComplete&&sourceOfFundsMatches&&payerOwnershipVerified) payment='VERIFIED';
    else if(independentlyConfirmed.length>0&&(!payerMatches||!sourceMatches||!recipientMatches||!currencyMatches||!amountWithinExpected||sourceItems.some(item=>item.verification_status==='EXCEPTION'||item.verification_status==='REJECTED'))) payment='EXCEPTION';
    else payment='PENDING';
  }

  const entitlement=rows(entitlementQ.data)[0];
  let mcf:DomainStatus='NOT_STARTED';
  if(entitlement){
    if(entitlement.status==='DISPUTED') mcf='EXCEPTION';
    else if(['REVOKED','SUPERSEDED'].includes(entitlement.status)) mcf='REJECTED';
    else if(entitlement.effective_until&&new Date(entitlement.effective_until).getTime()<=Date.now()) mcf='EXPIRED';
    else if(entitlement.status==='VERIFIED'&&entitlement.original_payer_subject_id&&entitlement.entitled_subject_id&&hasVerifiedRefundEntitlementBasis(entitlement)){
      if(entitlement.refund_route_type==='ORIGINAL_SOURCE'&&!entitlement.refund_destination_id) mcf='VERIFIED';
      else if(entitlement.refund_destination_id){
        const {data:destination,error:destinationError}=await admin.from('mission_refund_destinations')
          .select('id,status,beneficiary_subject_id').eq('id',entitlement.refund_destination_id)
          .eq('mission_id',missionId).eq('beneficiary_subject_id',entitlement.entitled_subject_id).maybeSingle();
        if(destinationError) throw destinationError;
        mcf=destination?.status==='VERIFIED'?'VERIFIED':(['REJECTED','REVOKED'].includes(destination?.status)?'EXCEPTION':'PENDING');
      } else mcf='PENDING';
    } else mcf='PENDING';
  }

  const amlCases=rows(amlCaseQ.data);
  const amlAlerts=rows(amlAlertQ.data);
  const amlTransactions=rows(amlTransactionQ.data);
  const amlTransactionReviews=rows(amlReviewQ.data);
  const operatorAssurance=rows(operatorAssuranceQ.data).filter(item=>item.operator_id===missionRecord?.operator_id);
  const missionDocs=missionDocsQ.data;
  const operatorDocs=operatorDocsQ.data;
  const aircraftDocs=aircraftDocsQ.data;
  const operatorEngagement=operatorEngagementQ.data;
  const requiredScreeningsForParty=(party:{subject_id:string})=>subjectKindById.get(party.subject_id)==='LEGAL_ENTITY'
    ? ['SANCTIONS','PEP','ADVERSE_MEDIA','BENEFICIAL_OWNERSHIP']
    : ['SANCTIONS','PEP','ADVERSE_MEDIA'];
  const screeningOutcomes:DomainStatus[]=[];
  for(const party of parties){
    for(const screeningType of requiredScreeningsForParty(party)){
      const screening=amlCases.filter(item=>item.subject_id===party.subject_id&&item.screening_type===screeningType)
        .sort((a,b)=>Number(b.screening_version)-Number(a.screening_version))[0];
      screeningOutcomes.push(resolveAmlScreeningOutcome(screening));
    }
  }
  const activePaymentEvidence=declaration?allPaymentEvidence.filter(item=>item.declaration_id===declaration.id):[];
  const transactionByEvidence=new Map(amlTransactions.map(item=>[item.payment_evidence_id,item] as const));
  const latestReviewByEvidence=new Map<string,typeof amlTransactionReviews[number]>();
  for(const review of amlTransactionReviews){if(!latestReviewByEvidence.has(review.payment_evidence_id))latestReviewByEvidence.set(review.payment_evidence_id,review);}
  const transactionOutcomes:DomainStatus[]=activePaymentEvidence.map(evidence=>{
    const observation=transactionByEvidence.get(evidence.id);
    const review=latestReviewByEvidence.get(evidence.id);
    return resolveAmlTransactionOutcome(observation,review);
  });
  let aml:DomainStatus='PENDING';
  if(!parties.length) aml='NOT_STARTED';
  else if(amlAlerts.some(alert=>alert.status==='CONFIRMED')) aml='REJECTED';
  else if(amlAlerts.some(alert=>alert.status==='ESCALATED'||alert.status==='OPEN'||alert.status==='UNDER_REVIEW')) aml='EXCEPTION';
  else {
    const combined=[...screeningOutcomes,...transactionOutcomes];
    aml=combined.includes('REJECTED')?'REJECTED':combined.includes('RESTRICTED')?'RESTRICTED':
      combined.includes('EXCEPTION')?'EXCEPTION':combined.includes('EXPIRED')?'EXPIRED':
      combined.length>0&&combined.every(status=>status==='VERIFIED')?'VERIFIED':'PENDING';
  }
  // Flight execution is evaluated separately from mission activation and remains fail-closed.
  const latestAssurance=new Map<string,typeof operatorAssurance[number]>();
  for(const item of [...operatorAssurance].sort((a,b)=>Number(b.version)-Number(a.version))){
    if(!latestAssurance.has(item.pillar)) latestAssurance.set(item.pillar,item);
  }
  const assuranceOutcome=(pillar:string,allowNotApplicable=false):DomainStatus=>{
    const item=latestAssurance.get(pillar);
    if(!item)return 'PENDING';
    if(item.assurance_status==='FAILED')return 'REJECTED';
    if(['DISPUTED','AT_RISK','OVERDUE'].includes(item.assurance_status))return 'EXCEPTION';
    if(item.assurance_status==='VERIFIED'){
      if(pillar==='PIC_FINAL_GO_NO_GO'&&(!item.due_at||new Date(item.due_at).getTime()<=Date.now()))return 'PENDING';
      return 'VERIFIED';
    }
    if(allowNotApplicable&&item.assurance_status==='NOT_APPLICABLE')return 'NOT_APPLICABLE';
    return 'PENDING';
  };
  const documentOutcome=(row:any,readinessField:string):DomainStatus=>{
    if(!row)return 'PENDING';
    if(row[readinessField]==='READY'&&Number(row.mandatory_documents_required)>0&&Number(row.mandatory_documents_satisfied)>=Number(row.mandatory_documents_required))return 'VERIFIED';
    if(['BLOCKED','REJECTED','FAILED'].includes(String(row[readinessField])))return 'REJECTED';
    if(row[readinessField]==='REVIEW_REQUIRED')return 'EXCEPTION';
    return 'PENDING';
  };
  const flightChecks:DomainStatus[]=[];
  flightChecks.push(operatorEngagement?.status==='ACCEPTED'?'VERIFIED':
    ['DECLINED','REJECTED','EXPIRED','CONCLUDED'].includes(String(operatorEngagement?.status||''))?'REJECTED':'PENDING');
  flightChecks.push(documentOutcome(missionDocs,'mission_document_readiness'));
  flightChecks.push(documentOutcome(operatorDocs,'document_readiness'));
  flightChecks.push(documentOutcome(aircraftDocs,'document_readiness'));
  flightChecks.push(assuranceOutcome('AIRCRAFT'));
  flightChecks.push(assuranceOutcome('CREW'));
  flightChecks.push(assuranceOutcome('PIC_ACKNOWLEDGEMENT'));
  flightChecks.push(assuranceOutcome('PIC_FINAL_GO_NO_GO'));
  flightChecks.push(assuranceOutcome('SLOT',true));
  if(missionRecord?.permit_required)flightChecks.push(assuranceOutcome('PERMIT'));
  if(missionRecord?.fuel_supplier||missionRecord?.fuel_release_number||(missionRecord?.fuel_status&&missionRecord.fuel_status!=='NOT_REQUIRED'))flightChecks.push(assuranceOutcome('FUEL',true));
  flightChecks.push(assuranceOutcome('LICENSED_DISPATCHER_ACKNOWLEDGEMENT',true));
  const flight:DomainStatus=flightChecks.some(s=>s==='REJECTED'||s==='RESTRICTED')?'REJECTED':
    flightChecks.some(s=>s==='EXCEPTION')?'EXCEPTION':
    flightChecks.every(s=>s==='VERIFIED'||s==='NOT_APPLICABLE')?'VERIFIED':'PENDING';
  const domains:[string,DomainStatus][]=[['IDENTITY',identity],['COMMERCIAL',commercial],['PAYMENT',payment],['AML',aml],['MCF',mcf],['FLIGHT',flight]];
  const reasons=domains.filter(([,s])=>s!=='VERIFIED'&&s!=='NOT_APPLICABLE').map(([d,s])=>({code:d+'_'+s,domain:d,detail:d+' evidence is '+s.toLowerCase().replaceAll('_',' ')+'.'}));
  const latestIdentityRiskCases=new Map<string,typeof cases[number]>();
  for(const item of [...cases].sort((a,b)=>new Date(b.created_at||0).getTime()-new Date(a.created_at||0).getTime())){
    const key=item.subject_id+':'+String(item.capability_code||'UNKNOWN');
    if(!latestIdentityRiskCases.has(key)) latestIdentityRiskCases.set(key,item);
  }
  const latestAmlRiskCases=new Map<string,typeof amlCases[number]>();
  for(const item of [...amlCases].sort((a,b)=>Number(b.screening_version)-Number(a.screening_version))){
    const key=item.subject_id+':'+item.screening_type;
    if(!latestAmlRiskCases.has(key)) latestAmlRiskCases.set(key,item);
  }
  const risks=[...latestIdentityRiskCases.values(),...latestAmlRiskCases.values(),...latestReviewByEvidence.values()]
    .map(item=>String(item.risk_level||'UNASSESSED').toUpperCase());
  const riskLevel=resolveOverallRiskLevel(risks);
  const activationDomains:DomainStatus[]=[identity,commercial,payment,aml,mcf];
  const rejected=activationDomains.some(s=>s==='REJECTED'||s==='RESTRICTED')||riskLevel==='PROHIBITED';
  const clear=activationDomains.every(s=>s==='VERIFIED'||s==='NOT_APPLICABLE');
  const decision:DecisionCode=rejected?'NO_GO':clear&&riskLevel==='LOW'?'GO':clear&&riskLevel==='MEDIUM'?'CONDITIONAL':'HOLD';
  const summary=decision==='NO_GO'?'A rejected or prohibited integrity condition prevents this mission from proceeding.':
    decision==='GO'?'Identity, commercial, payment, AML and MCF controls are clear. Mission activation may proceed; flight execution remains separately gated.':
    decision==='CONDITIONAL'?'Required domains are resolved with medium residual risk; restricted actions require additional authority.':
    'One or more required identity, commercial, payment, AML or MCF evidence domains remain incomplete or unresolved.';
  const blockedActions=decision==='GO'
    ? [...(flight==='VERIFIED'?[]:['FLIGHT_EXECUTION']),'BENEFICIARY_CHANGE']
    : ['MISSION_ACTIVATION','PROVIDER_SETTLEMENT','REFUND_DISBURSEMENT','FLIGHT_EXECUTION','BENEFICIARY_CHANGE'];
  const payload={
    identity_status:identity,commercial_status:commercial,payment_status:payment,aml_status:aml,mcf_status:mcf,flight_status:flight,
    decision_code:decision,decision_summary:summary,risk_level:riskLevel,
    blocked_actions:blockedActions,
    decision_reasons:reasons,ruleset_version:RULESET_VERSION,
  };
  const {data,error}=await admin.rpc('record_mission_integrity_assessment',{p_mission_id:missionId,p_payload:payload,p_actor_type:'SYSTEM',p_actor_id:actorId});
  if(error) throw error;
  return {...data,...payload,assessed_at:new Date().toISOString()};
}

export async function assertMissionIntegrityAction(input: {
  admin: SupabaseClient;
  missionId: string;
  action: 'MISSION_ACTIVATION'|'PROVIDER_SETTLEMENT'|'REFUND_DISBURSEMENT'|'FLIGHT_EXECUTION'|'BENEFICIARY_CHANGE';
}) {
  const { data, error } = await input.admin.rpc('assert_mission_integrity_action', {
    p_mission_id: input.missionId,
    p_action: input.action,
    p_max_age_seconds: 300,
  });
  if (error || data !== true) throw new Error(error?.message || 'MISSION_INTEGRITY_ACTION_BLOCKED');
  return true;
}
