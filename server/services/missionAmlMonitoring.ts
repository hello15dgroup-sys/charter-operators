import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  runDojahAmlScreening,
  resolveDojahAmlCategoryOutcome,
  type DojahAmlCategory,
  type DojahAmlSubject,
} from './dojahAml.ts';

type PartyRow={subject_id:string;party_role:string;verification_status:string};
type SubjectRow={id:string;subject_kind:string;canonical_name:string;country_code:string|null};
type IdentityCase={id:string;subject_id:string;capability_code:string;status:string;decision:string;expires_at:string|null;created_at:string};
type ScreeningCase={
  id:string;mission_id:string;subject_id:string;screening_type:string;status:string;risk_level:string;
  expires_at:string|null;screening_version:number;provider_reference:string|null;provider_id:string|null;
};

const AML_CATEGORIES:DojahAmlCategory[]=['SANCTIONS','PEP','ADVERSE_MEDIA'];

export function hasVerifiedCoreIdentity(
  subjectKind:string,
  cases:IdentityCase[],
  now:number,
):boolean{
  if(subjectKind!=='PERSON'&&subjectKind!=='LEGAL_ENTITY') return false;
  const requiredCapability=subjectKind==='LEGAL_ENTITY'?'BUSINESS_VERIFICATION':'IDENTITY_DOCUMENT_VERIFICATION';
  const latest=cases.filter(item=>item.capability_code===requiredCapability)
    .sort((a,b)=>new Date(b.created_at||0).getTime()-new Date(a.created_at||0).getTime()||
      String(b.id||'').localeCompare(String(a.id||'')))[0];
  return Boolean(latest&&latest.status==='VERIFIED'&&latest.decision==='PASS'&&
    (!latest.expires_at||new Date(latest.expires_at).getTime()>now));
}

export function deduplicateAmlScreeningParties(parties:PartyRow[],subjectId?:string):PartyRow[]{
  const grouped=new Map<string,PartyRow[]>();
  for(const party of parties){
    if(party.party_role==='OPERATOR_CONTACT'||(subjectId&&party.subject_id!==subjectId)) continue;
    const existing=grouped.get(party.subject_id)||[];
    existing.push(party);
    grouped.set(party.subject_id,existing);
  }
  return [...grouped.entries()].map(([id,roles])=>({
    subject_id:id,
    party_role:roles.map(item=>item.party_role).sort().join(','),
    verification_status:roles.every(item=>item.verification_status==='VERIFIED')?'VERIFIED':'PENDING',
  }));
}

function parseValidityDays(value:string|undefined):number|null{
  if(!value||!/^\d+$/.test(value.trim())) return null;
  const parsed=Number(value);
  return Number.isInteger(parsed)&&parsed>=1&&parsed<=365?parsed:null;
}

function providerReference():string{
  return '15D-AML-'+randomUUID().replace(/-/g,'').toUpperCase();
}

function isCurrentClear(item:ScreeningCase|undefined,now:number):boolean{
  return Boolean(item&&item.status==='CLEAR'&&item.expires_at&&new Date(item.expires_at).getTime()>now);
}

function isAwaitingHumanReview(item:ScreeningCase|undefined):boolean{
  return Boolean(item&&['REVIEW_REQUIRED','CONFIRMED_MATCH'].includes(item.status));
}

async function createCase(
  admin:SupabaseClient,
  input:{missionId:string;subjectId:string;screeningType:string;providerId:string|null;providerReference:string|null;initialStatus:'PENDING'|'REVIEW_REQUIRED';normalizedResult:Record<string,unknown>;actorId:string},
):Promise<ScreeningCase>{
  const {data,error}=await admin.rpc('create_mission_aml_screening_case',{
    p_mission_id:input.missionId,p_subject_id:input.subjectId,p_screening_type:input.screeningType,
    p_provider_id:input.providerId,p_provider_reference:input.providerReference,
    p_initial_status:input.initialStatus,p_normalized_result:input.normalizedResult,p_actor_id:input.actorId,
  });
  if(error) throw error;
  const caseId=String(data?.case_id||'');
  if(!caseId) throw new Error('AML_SCREENING_CASE_CREATE_RETURNED_NO_ID');
  const {data:created,error:readError}=await admin.from('mission_aml_screening_cases')
    .select('id,mission_id,subject_id,screening_type,status,risk_level,expires_at,screening_version,provider_reference,provider_id')
    .eq('id',caseId).single();
  if(readError||!created) throw readError||new Error('AML_SCREENING_CASE_READ_FAILED');
  return created as ScreeningCase;
}

async function updatePendingCaseProvider(
  admin:SupabaseClient,
  item:ScreeningCase,
  providerId:string,
  reference:string,
  actorId:string,
):Promise<ScreeningCase>{
  let updateQuery=admin.from('mission_aml_screening_cases')
    .update({provider_id:providerId,provider_reference:reference,updated_at:new Date().toISOString()})
    .eq('id',item.id).eq('status','PENDING');
  updateQuery=item.provider_id
    ? updateQuery.eq('provider_id',item.provider_id)
    : updateQuery.is('provider_id',null);
  updateQuery=item.provider_reference
    ? updateQuery.eq('provider_reference',item.provider_reference)
    : updateQuery.is('provider_reference',null);
  const {data,error}=await updateQuery
    .select('id,mission_id,subject_id,screening_type,status,risk_level,expires_at,screening_version,provider_reference,provider_id')
    .maybeSingle();
  if(error) throw error;
  if(data){
    const {error:auditError}=await admin.from('mission_aml_audit_events').insert({
      mission_id:data.mission_id,screening_case_id:data.id,event_type:'SCREENING_PROVIDER_ASSIGNED',
      actor_type:'ICC_COMPLIANCE',actor_id:actorId,new_status:'PENDING',
      reason_code:'AML_SCREENING_PROVIDER_ROUTED',
      event_metadata:{provider_id:providerId,provider_reference:reference},
    });
    if(auditError) throw auditError;
    return data as ScreeningCase;
  }

  // Another ICC run may have claimed this pending case first. Reuse its
  // committed provider reference instead of racing a second external request.
  const {data:current,error:readError}=await admin.from('mission_aml_screening_cases')
    .select('id,mission_id,subject_id,screening_type,status,risk_level,expires_at,screening_version,provider_reference,provider_id')
    .eq('id',item.id).maybeSingle();
  if(readError) throw readError;
  if(current&&current.status==='PENDING'&&current.provider_id===providerId&&current.provider_reference){
    return current as ScreeningCase;
  }
  throw new Error('AML_SCREENING_CASE_CHANGED_DURING_PROVIDER_ASSIGNMENT');
}

async function recordDecision(
  admin:SupabaseClient,
  input:{
    caseId:string;status:string;riskLevel:string;decisionCode:string;providerReference:string|null;
    normalizedResult:Record<string,unknown>;resultHash:string|null;expiresAt:string|null;
    actorType:string;actorId:string;
  },
):Promise<void>{
  const {error}=await admin.rpc('record_mission_aml_screening_decision',{
    p_case_id:input.caseId,p_status:input.status,p_risk_level:input.riskLevel,
    p_provider_decision_code:input.decisionCode,p_provider_reference:input.providerReference,
    p_normalized_result:input.normalizedResult,p_result_hash:input.resultHash,
    p_expires_at:input.expiresAt,p_signature_verified:false,
    p_actor_type:input.actorType,p_actor_id:input.actorId,
  });
  if(error) throw error;
}

function capabilityIsActive(
  rows:Array<{capability_status:string;jurisdiction_code:string;effective_from:string;effective_until:string|null;priority:number}>,
  countryCode:string|null,
  now:number,
):boolean{
  return rows.some(item=>
    item.capability_status==='ACTIVE'&&
    new Date(item.effective_from).getTime()<=now&&
    (!item.effective_until||new Date(item.effective_until).getTime()>now)&&
    (item.jurisdiction_code==='*'||item.jurisdiction_code.toUpperCase()===(countryCode||'').toUpperCase())
  );
}

export async function runMissionAmlScreenings(
  admin:SupabaseClient,
  missionId:string,
  options:{subjectId?:string;actorId:string},
):Promise<Record<string,unknown>>{
  const now=Date.now();
  const environment=String(process.env.DOJAH_AML_ENVIRONMENT||'').trim().toUpperCase();
  const endpoint=String(process.env.DOJAH_AML_SCREENING_URL||'').trim();
  const appId=String(process.env.DOJAH_APP_ID||'').trim();
  const apiKey=String(process.env.DOJAH_API_KEY||'').trim();
  const validityDays=parseValidityDays(process.env.DOJAH_AML_SCREENING_VALIDITY_DAYS);

  const {data:parties,error:partyError}=await admin.from('mission_party_roles')
    .select('subject_id,party_role,verification_status').eq('mission_id',missionId)
    .neq('party_role','OPERATOR_CONTACT');
  if(partyError) throw partyError;
  const selectedParties=deduplicateAmlScreeningParties((parties||[]) as PartyRow[],options.subjectId);
  if(!selectedParties.length) return {success:false,error:'NO_SCREENABLE_MISSION_PARTIES'};

  const subjectIds=[...new Set(selectedParties.map(item=>item.subject_id))];
  const [subjectsQ,casesQ,identityCasesQ,providerQ]=await Promise.all([
    admin.from('identity_subjects').select('id,subject_kind,canonical_name,country_code').in('id',subjectIds),
    admin.from('mission_aml_screening_cases')
      .select('id,subject_id,screening_type,status,risk_level,expires_at,screening_version,provider_reference,provider_id')
      .eq('mission_id',missionId).order('screening_version',{ascending:false}),
    admin.from('identity_verification_cases')
      .select('id,subject_id,capability_code,status,decision,expires_at,created_at')
      .in('subject_id',subjectIds).order('created_at',{ascending:false}),
    environment?admin.from('verification_providers').select('id,provider_status,environment')
      .eq('provider_code','DOJAH').eq('environment',environment).maybeSingle()
      :Promise.resolve({data:null,error:null}),
  ]);
  if(subjectsQ.error) throw subjectsQ.error;
  if(casesQ.error) throw casesQ.error;
  if(identityCasesQ.error) throw identityCasesQ.error;
  if(providerQ.error) throw providerQ.error;

  const subjectById=new Map((subjectsQ.data||[]).map(item=>[item.id,item as SubjectRow]));
  const identityCasesBySubject=new Map<string,IdentityCase[]>();
  for(const item of (identityCasesQ.data||[]) as IdentityCase[]){
    const existing=identityCasesBySubject.get(item.subject_id)||[];
    existing.push(item);
    identityCasesBySubject.set(item.subject_id,existing);
  }
  const latestByKey=new Map<string,ScreeningCase>();
  for(const item of (casesQ.data||[]) as ScreeningCase[]){
    const key=item.subject_id+'|'+item.screening_type;
    if(!latestByKey.has(key)) latestByKey.set(key,item);
  }

  const provider=providerQ.data;
  const activeProvider=provider?.provider_status==='ACTIVE'&&provider.environment===environment?provider:null;
  let providerCapabilityRows:Array<{capability_status:string;jurisdiction_code:string;effective_from:string;effective_until:string|null;priority:number}>=[];
  if(activeProvider){
    const {data,error}=await admin.from('verification_provider_capabilities')
      .select('capability_status,jurisdiction_code,effective_from,effective_until,priority')
      .eq('provider_id',activeProvider.id).eq('capability_code','AML_SCREENING');
    if(error) throw error;
    providerCapabilityRows=(data||[]) as typeof providerCapabilityRows;
  }

  const outcomes:Array<Record<string,unknown>>=[];
  for(const party of selectedParties){
    const subject=subjectById.get(party.subject_id);
    if(!subject) {
      outcomes.push({subject_id:party.subject_id,status:'SUBJECT_RECORD_MISSING'});
      continue;
    }
    if(subject.subject_kind!=='PERSON'&&subject.subject_kind!=='LEGAL_ENTITY'){
      outcomes.push({subject_id:subject.id,status:'SUBJECT_KIND_UNSUPPORTED'});
      continue;
    }
    if(!String(subject.canonical_name||'').trim()){
      outcomes.push({subject_id:subject.id,status:'SUBJECT_NAME_REQUIRED'});
      continue;
    }
    const isLegalEntity=subject.subject_kind==='LEGAL_ENTITY';
    const coreIdentityVerified=hasVerifiedCoreIdentity(subject.subject_kind,identityCasesBySubject.get(subject.id)||[],now);
    const identityReady=party.verification_status==='VERIFIED'&&coreIdentityVerified;
    const requiredTypes=[...AML_CATEGORIES,...(isLegalEntity?['BENEFICIAL_OWNERSHIP']:[])];
    const casesForSubject=new Map<string,ScreeningCase>();
    const needsProviderRun:string[]=[];
    let reference:string|null=null;

    for(const screeningType of requiredTypes){
      const key=subject.id+'|'+screeningType;
      let current=latestByKey.get(key);
      if(isCurrentClear(current,now)||isAwaitingHumanReview(current)){
        if(current) casesForSubject.set(screeningType,current);
        continue;
      }

      if(screeningType==='BENEFICIAL_OWNERSHIP'){
        if(!current||!['REVIEW_REQUIRED','CONFIRMED_MATCH'].includes(current.status)){
          if(!current||current.status!=='PENDING'){
            current=await createCase(admin,{
              missionId,subjectId:subject.id,screeningType,providerId:null,providerReference:null,
              initialStatus:'REVIEW_REQUIRED',
              normalizedResult:{reason_code:'BENEFICIAL_OWNER_DISCLOSURE_AND_VERIFICATION_REQUIRED',manual_review_required:true},
              actorId:options.actorId,
            });
          }
          await recordDecision(admin,{
            caseId:current.id,status:'REVIEW_REQUIRED',riskLevel:'UNASSESSED',
            decisionCode:'BENEFICIAL_OWNER_DISCLOSURE_AND_VERIFICATION_REQUIRED',providerReference:null,
            normalizedResult:{reason_code:'BENEFICIAL_OWNER_DISCLOSURE_AND_VERIFICATION_REQUIRED',manual_review_required:true},
            resultHash:null,expiresAt:null,actorType:'SYSTEM',actorId:'15D_AML_BENEFICIAL_OWNERSHIP_GATE',
          });
        }
        casesForSubject.set(screeningType,current);
        continue;
      }

      const capabilityReady=Boolean(activeProvider&&capabilityIsActive(providerCapabilityRows,subject.country_code,now)&&
        endpoint&&appId&&apiKey);
      if(!current||current.status!=='PENDING'){
        current=await createCase(admin,{
          missionId,subjectId:subject.id,screeningType,providerId:capabilityReady?activeProvider!.id:null,
          providerReference:null,initialStatus:'PENDING',
          normalizedResult:{provider:'DOJAH',reason_code:capabilityReady?'AWAITING_PROVIDER_SCREENING':'PROVIDER_CONFIGURATION_REQUIRED'},
          actorId:options.actorId,
        });
      }
      if(activeProvider&&capabilityReady&&identityReady){
        reference=reference||(current.provider_id===activeProvider.id?current.provider_reference:null)||providerReference();
        if(current.provider_id!==activeProvider.id||current.provider_reference!==reference){
          current=await updatePendingCaseProvider(admin,current,activeProvider.id,reference,options.actorId);
        }
        reference=current.provider_reference||reference;
        needsProviderRun.push(screeningType);
      }
      casesForSubject.set(screeningType,current);
    }

    const eligibleForProvider=Boolean(activeProvider&&capabilityIsActive(providerCapabilityRows,subject.country_code,now)&&endpoint&&appId&&apiKey);
    if(needsProviderRun.length&&activeProvider&&eligibleForProvider&&identityReady&&reference){
      const subjectInput:DojahAmlSubject={
        id:subject.id,subjectKind:isLegalEntity?'LEGAL_ENTITY':'PERSON',
        canonicalName:subject.canonical_name,countryCode:subject.country_code,
      };
      const providerResult=await runDojahAmlScreening({
        endpoint,appId,apiKey,subject:subjectInput,uniqueReference:reference,
      });
      if(!providerResult.ok){
        for(const screeningType of needsProviderRun){
          const current=casesForSubject.get(screeningType)!;
          await recordDecision(admin,{
            caseId:current.id,status:'ERROR',riskLevel:'UNASSESSED',decisionCode:providerResult.errorCode,
            providerReference:reference,
            normalizedResult:{provider:'DOJAH',error_code:providerResult.errorCode,http_status:providerResult.httpStatus||null},
            resultHash:null,expiresAt:null,actorType:'PROVIDER_API',actorId:'DOJAH_AML_V2',
          });
        }
        outcomes.push({subject_id:subject.id,status:'PROVIDER_ERROR',error_code:providerResult.errorCode,
          cases:[...casesForSubject.entries()].map(([screening_type,item])=>({screening_type,case_id:item.id,status:'ERROR',screening_version:item.screening_version}))});
        continue;
      }

      for(const screeningType of needsProviderRun as DojahAmlCategory[]){
        const current=casesForSubject.get(screeningType)!;
        const decision=resolveDojahAmlCategoryOutcome(screeningType,providerResult.result,validityDays);
        await recordDecision(admin,{
          caseId:current.id,status:decision.status,riskLevel:decision.riskLevel,
          decisionCode:decision.reasonCode,providerReference:reference,
          normalizedResult:{
            ...providerResult.result.normalizedResult,
            screening_type:screeningType,
            decision_reason:decision.reasonCode,
            screening_validity_days:validityDays,
          },
          resultHash:providerResult.result.resultHash,
          expiresAt:decision.expiresAt?.toISOString()||null,
          actorType:'PROVIDER_API',actorId:'DOJAH_AML_V2',
        });
        casesForSubject.set(screeningType,{...current,status:decision.status,risk_level:decision.riskLevel,
          expires_at:decision.expiresAt?.toISOString()||null,provider_reference:reference,provider_id:activeProvider.id});
      }
      outcomes.push({subject_id:subject.id,status:'SCREENED',provider_reference:reference,
        screening_types:needsProviderRun,
        cases:[...casesForSubject.entries()].map(([screening_type,item])=>({screening_type,case_id:item.id,status:item.status,screening_version:item.screening_version}))});
    } else {
      outcomes.push({
        subject_id:subject.id,
        status:!identityReady?'IDENTITY_VERIFICATION_REQUIRED':
          !eligibleForProvider?'PROVIDER_CONFIGURATION_REQUIRED':'SCREENINGS_ALREADY_CURRENT_OR_AWAITING_REVIEW',
        screening_types:requiredTypes,
        cases:[...casesForSubject.entries()].map(([screening_type,item])=>({screening_type,case_id:item.id,status:item.status,screening_version:item.screening_version})),
      });
    }
  }

  const providerReadyForAnyParty=selectedParties.some(party=>{
    const subject=subjectById.get(party.subject_id);
    return Boolean(subject&&activeProvider&&capabilityIsActive(providerCapabilityRows,subject.country_code,now)&&endpoint&&appId&&apiKey);
  });
  return {
    success:true,mission_id:missionId,provider:'DOJAH',provider_ready:providerReadyForAnyParty,
    screening_validity_days:validityDays,subjects:outcomes,
  };
}
