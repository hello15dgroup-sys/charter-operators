import { createHash } from 'node:crypto';

export type DojahAmlSubject = {
  id: string;
  subjectKind: 'PERSON'|'LEGAL_ENTITY';
  canonicalName: string;
  countryCode?: string|null;
};

export type DojahAmlCategory = 'SANCTIONS'|'PEP'|'ADVERSE_MEDIA';
export type DojahAmlRisk = 'LOW'|'MEDIUM'|'HIGH'|'UNASSESSED';

export type DojahAmlNormalized = {
  providerReference: string;
  entityType: 'individual'|'organization';
  matchStatus: 'NO_MATCH'|'POTENTIAL_MATCH'|'CONFIRMED_MATCH'|'UNKNOWN';
  riskLevel: DojahAmlRisk;
  totalResults: number;
  totalArticles: number;
  sourceTypes: string[];
  matchedCategories: DojahAmlCategory[];
  providerDate: string|null;
  resultHash: string;
  normalizedResult: Record<string,unknown>;
};

function record(value:unknown):Record<string,unknown>|null {
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
    ? value as Record<string,unknown>
    : null;
}

function asArray(value:unknown):unknown[] {
  return Array.isArray(value)?value:[];
}

function numberOrZero(value:unknown):number {
  const number=Number(value);
  return Number.isFinite(number)&&number>=0?number:0;
}

export function buildDojahAmlRequest(subject:DojahAmlSubject,uniqueReference:string):Record<string,unknown> {
  const schema=subject.subjectKind==='LEGAL_ENTITY'?'organization':'individual';
  const properties:Record<string,unknown>={names:subject.canonicalName};
  if(schema==='organization'&&subject.countryCode){
    properties.country_of_incorporation=[subject.countryCode.toUpperCase()];
  }
  return {
    schema,
    unique_reference:uniqueReference,
    properties,
    screening_options:{
      pep_check:true,
      sanction:true,
      adverse_media_check:true,
      watchlists:[],
    },
  };
}

export function normalizeDojahAmlResponse(
  payload:unknown,
  rawBody:string,
  expectedReference:string,
):DojahAmlNormalized|null {
  const root=record(payload);
  const entity=record(root?.entity);
  if(!entity) return null;
  const providerReference=String(entity.entity_id||'').trim();
  if(!providerReference||providerReference!==expectedReference) return null;

  const entityType=String(entity.entity_type||'').toLowerCase();
  if(entityType!=='individual'&&entityType!=='organization') return null;
  const rawMatch=String(entity.match_status||'').trim().toUpperCase();
  const matchStatus: DojahAmlNormalized['matchStatus'] =
    rawMatch==='NO MATCH'?'NO_MATCH':
    rawMatch==='POTENTIAL MATCH'?'POTENTIAL_MATCH':
    rawMatch==='CONFIRMED MATCH'?'CONFIRMED_MATCH':'UNKNOWN';
  const rawRisk=String(entity.risk_level||'').trim().toUpperCase();
  const riskLevel:DojahAmlRisk =
    rawRisk==='LOW'?'LOW':rawRisk==='MEDIUM'?'MEDIUM':rawRisk==='HIGH'?'HIGH':'UNASSESSED';

  const results=asArray(entity.results).map(record).filter((item):item is Record<string,unknown>=>Boolean(item));
  const sourceTypes=[...new Set(results.map(item=>String(item.source_type||'').trim().toUpperCase()).filter(Boolean))].sort();
  const matchedCategories=new Set<DojahAmlCategory>();
  for(const item of results){
    const sourceType=String(item.source_type||'').trim().toUpperCase();
    const matched=item.match===true;
    const hasArticles=asArray(item.articles).length>0;
    if((sourceType==='SANCTIONS'||sourceType==='CRIMINAL')&&(matched||hasArticles)) matchedCategories.add('SANCTIONS');
    if(sourceType==='PEP'&&(matched||hasArticles)) matchedCategories.add('PEP');
    if(sourceType==='ADVERSE_MEDIA'&&(matched||hasArticles)) matchedCategories.add('ADVERSE_MEDIA');
  }
  const totalResults=numberOrZero(entity.total_results);
  const totalArticles=numberOrZero(entity.total_articles);
  const resultHash=createHash('sha256').update(rawBody).digest('hex');
  return {
    providerReference,entityType,matchStatus,riskLevel,totalResults,totalArticles,
    sourceTypes,matchedCategories:[...matchedCategories].sort(),
    providerDate:typeof entity.date==='string'?entity.date:null,
    resultHash,
    // Deliberately excludes names, DOBs, ID numbers, aliases, source article bodies and URLs.
    normalizedResult:{
      provider:'DOJAH',
      screening_version:'AML_V2',
      entity_type:entityType,
      match_status:matchStatus,
      risk_level:riskLevel,
      total_results:totalResults,
      total_articles:totalArticles,
      source_types:sourceTypes,
      matched_categories:[...matchedCategories].sort(),
      provider_date:typeof entity.date==='string'?entity.date:null,
      provider_reference:providerReference,
    },
  };
}

export function resolveDojahAmlCategoryOutcome(
  category:DojahAmlCategory,
  result:DojahAmlNormalized,
  validityDays:number|null,
): {status:'CLEAR'|'REVIEW_REQUIRED';riskLevel:DojahAmlRisk;expiresAt:Date|null;reasonCode:string} {
  const categoryMatched=result.matchedCategories.includes(category);
  const recognized=result.matchStatus!=='UNKNOWN'&&result.riskLevel!=='UNASSESSED';
  if(!recognized){
    return {status:'REVIEW_REQUIRED',riskLevel:'UNASSESSED',expiresAt:null,reasonCode:'DOJAH_AML_RESULT_AMBIGUOUS'};
  }
  if(categoryMatched||result.matchStatus!=='NO_MATCH'||result.riskLevel!=='LOW'){
    return {status:'REVIEW_REQUIRED',riskLevel:result.riskLevel,expiresAt:null,
      reasonCode:categoryMatched?'DOJAH_CATEGORY_MATCH_REQUIRES_REVIEW':'DOJAH_OVERALL_RISK_REQUIRES_REVIEW'};
  }
  if(!validityDays||!Number.isInteger(validityDays)||validityDays<1||validityDays>365){
    return {status:'REVIEW_REQUIRED',riskLevel:'LOW',expiresAt:null,reasonCode:'SCREENING_VALIDITY_POLICY_NOT_CONFIGURED'};
  }
  const expiresAt=new Date(Date.now()+validityDays*24*60*60*1000);
  return {status:'CLEAR',riskLevel:'LOW',expiresAt,reasonCode:'DOJAH_NO_MATCH'};
}

export async function runDojahAmlScreening(input:{
  endpoint:string;
  appId:string;
  apiKey:string;
  subject:DojahAmlSubject;
  uniqueReference:string;
}):Promise<{ok:true;result:DojahAmlNormalized}|{ok:false;errorCode:string;httpStatus?:number}>{
  if(!input.endpoint||!input.appId||!input.apiKey) return {ok:false,errorCode:'DOJAH_AML_CONFIGURATION_REQUIRED'};
  try{
    const endpoint=new URL(input.endpoint);
    if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||
       !(endpoint.hostname==='dojah.io'||endpoint.hostname.endsWith('.dojah.io'))) {
      return {ok:false,errorCode:'DOJAH_AML_ENDPOINT_MUST_BE_HTTPS'};
    }
  }catch{
    return {ok:false,errorCode:'DOJAH_AML_ENDPOINT_INVALID'};
  }
  const body=buildDojahAmlRequest(input.subject,input.uniqueReference);
  try{
    const response=await fetch(input.endpoint,{
      method:'POST',
      headers:{
        AppId:input.appId,
        Authorization:input.apiKey,
        'Content-Type':'application/json',
        Accept:'application/json',
      },
      body:JSON.stringify(body),
      signal:AbortSignal.timeout(20000),
    });
    const rawBody=await response.text();
    if(!response.ok) return {ok:false,errorCode:'DOJAH_AML_HTTP_ERROR',httpStatus:response.status};
    let payload:unknown;
    try{payload=JSON.parse(rawBody);}catch{return {ok:false,errorCode:'DOJAH_AML_RESPONSE_INVALID_JSON'};}
    const result=normalizeDojahAmlResponse(payload,rawBody,input.uniqueReference);
    if(!result) return {ok:false,errorCode:'DOJAH_AML_RESPONSE_REFERENCE_OR_SCHEMA_MISMATCH'};
    return {ok:true,result};
  }catch{
    return {ok:false,errorCode:'DOJAH_AML_NETWORK_OR_TIMEOUT'};
  }
}
