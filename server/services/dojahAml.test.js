import { describe, expect, test } from 'bun:test';
import {
  buildDojahAmlRequest,
  normalizeDojahAmlResponse,
  resolveDojahAmlCategoryOutcome,
  runDojahAmlScreening,
} from './dojahAml.ts';
import { deduplicateAmlScreeningParties, hasVerifiedCoreIdentity } from './missionAmlMonitoring.ts';

describe('core identity precondition for AML data transfer',()=>{
  test('requires a passed identity-document case for a person, not liveness alone',()=>{
    expect(hasVerifiedCoreIdentity('PERSON',[
      {id:'1',subject_id:'s',capability_code:'LIVENESS',status:'VERIFIED',decision:'PASS',expires_at:null,created_at:'2026-12-16T00:00:00Z'},
    ],Date.parse('2026-12-17T00:00:00Z'))).toBe(false);
    expect(hasVerifiedCoreIdentity('PERSON',[
      {id:'2',subject_id:'s',capability_code:'IDENTITY_DOCUMENT_VERIFICATION',status:'VERIFIED',decision:'PASS',expires_at:null,created_at:'2026-12-16T00:00:00Z'},
    ],Date.parse('2026-12-17T00:00:00Z'))).toBe(true);
  });

  test('requires business verification for legal entities',()=>{
    expect(hasVerifiedCoreIdentity('LEGAL_ENTITY',[
      {id:'1',subject_id:'s',capability_code:'IDENTITY_DOCUMENT_VERIFICATION',status:'VERIFIED',decision:'PASS',expires_at:null,created_at:'2026-12-16T00:00:00Z'},
    ],Date.parse('2026-12-17T00:00:00Z'))).toBe(false);
    expect(hasVerifiedCoreIdentity('LEGAL_ENTITY',[
      {id:'2',subject_id:'s',capability_code:'BUSINESS_VERIFICATION',status:'VERIFIED',decision:'PASS',expires_at:null,created_at:'2026-12-16T00:00:00Z'},
    ],Date.parse('2026-12-17T00:00:00Z'))).toBe(true);
  });

  test('does not accept an expired or superseded core identity pass',()=>{
    expect(hasVerifiedCoreIdentity('PERSON',[
      {id:'1',subject_id:'s',capability_code:'IDENTITY_DOCUMENT_VERIFICATION',status:'VERIFIED',decision:'PASS',expires_at:'2026-12-16T00:00:00Z',created_at:'2026-12-15T00:00:00Z'},
    ],Date.parse('2026-12-17T00:00:00Z'))).toBe(false);
    expect(hasVerifiedCoreIdentity('PERSON',[
      {id:'1',subject_id:'s',capability_code:'IDENTITY_DOCUMENT_VERIFICATION',status:'VERIFIED',decision:'PASS',expires_at:null,created_at:'2026-12-15T00:00:00Z'},
      {id:'2',subject_id:'s',capability_code:'IDENTITY_DOCUMENT_VERIFICATION',status:'REJECTED',decision:'FAIL',expires_at:null,created_at:'2026-12-16T00:00:00Z'},
    ],Date.parse('2026-12-17T00:00:00Z'))).toBe(false);
  });
});

describe('mission party AML screening subject selection',()=>{
  test('screens a persistent subject once across multiple mission roles and fails closed if any role is not verified',()=>{
    const parties=deduplicateAmlScreeningParties([
      {subject_id:'subject-1',party_role:'PRINCIPAL',verification_status:'VERIFIED'},
      {subject_id:'subject-1',party_role:'PAYER',verification_status:'VERIFIED'},
      {subject_id:'subject-2',party_role:'PASSENGER',verification_status:'VERIFIED'},
      {subject_id:'subject-2',party_role:'REFUND_BENEFICIARY',verification_status:'PENDING'},
      {subject_id:'subject-3',party_role:'OPERATOR_CONTACT',verification_status:'VERIFIED'},
    ]);
    expect(parties).toHaveLength(2);
    expect(parties.find(item=>item.subject_id==='subject-1')?.verification_status).toBe('VERIFIED');
    expect(parties.find(item=>item.subject_id==='subject-2')?.verification_status).toBe('PENDING');
    expect(parties.some(item=>item.subject_id==='subject-3')).toBe(false);
  });
});

describe('Dojah AML v2 request mapping',()=>{
  test('screens individuals against PEP, sanctions and adverse media without sending unavailable identity fields',()=>{
    const request=buildDojahAmlRequest({
      id:'subject-1',subjectKind:'PERSON',canonicalName:'Jane Doe',countryCode:'NG',
    },'15D-AML-REF-1');
    expect(request.schema).toBe('individual');
    expect(request.unique_reference).toBe('15D-AML-REF-1');
    expect(request.properties).toEqual({names:'Jane Doe'});
    expect(request.screening_options).toEqual({
      pep_check:true,sanction:true,adverse_media_check:true,watchlists:[],
    });
  });

  test('screens legal entities using organization schema and country only when known',()=>{
    const request=buildDojahAmlRequest({
      id:'subject-2',subjectKind:'LEGAL_ENTITY',canonicalName:'Example Aviation Ltd',countryCode:'NG',
    },'15D-AML-REF-2');
    expect(request.schema).toBe('organization');
    expect(request.properties).toEqual({
      names:'Example Aviation Ltd',country_of_incorporation:['NG'],
    });
  });
});

describe('Dojah AML transport safety',()=>{
  test('rejects non-HTTPS or credential-bearing endpoint URLs before making a request',async()=>{
    const subject={id:'subject-1',subjectKind:'PERSON',canonicalName:'Jane Doe'};
    expect(await runDojahAmlScreening({
      endpoint:'http://example.com/aml',appId:'app',apiKey:'secret',subject,uniqueReference:'15D-AML-1',
    })).toEqual({ok:false,errorCode:'DOJAH_AML_ENDPOINT_MUST_BE_HTTPS'});
    expect(await runDojahAmlScreening({
      endpoint:'https://user:pass@example.com/aml',appId:'app',apiKey:'secret',subject,uniqueReference:'15D-AML-1',
    })).toEqual({ok:false,errorCode:'DOJAH_AML_ENDPOINT_MUST_BE_HTTPS'});
    expect(await runDojahAmlScreening({
      endpoint:'https://attacker.example/aml',appId:'app',apiKey:'secret',subject,uniqueReference:'15D-AML-1',
    })).toEqual({ok:false,errorCode:'DOJAH_AML_ENDPOINT_MUST_BE_HTTPS'});
    expect(await runDojahAmlScreening({
      endpoint:'not-a-url',appId:'app',apiKey:'secret',subject,uniqueReference:'15D-AML-1',
    })).toEqual({ok:false,errorCode:'DOJAH_AML_ENDPOINT_INVALID'});
  });
});

describe('Dojah AML v2 response normalization',()=>{
  const raw='{"entity":{"entity_id":"15D-AML-REF","entity_type":"individual","match_status":"No Match","risk_level":"Low","total_results":0,"total_articles":0,"results":[]}}';

  test('requires the provider entity reference to match the submitted unique reference',()=>{
    expect(normalizeDojahAmlResponse(JSON.parse(raw),raw,'15D-AML-REF')?.matchStatus).toBe('NO_MATCH');
    expect(normalizeDojahAmlResponse(JSON.parse(raw),raw,'OTHER')).toBeNull();
  });

  test('extracts category matches without retaining names, aliases, ID numbers or article bodies',()=>{
    const payload={entity:{
      entity_id:'15D-AML-REF',entity_type:'individual',match_status:'Confirmed Match',
      risk_level:'High',total_results:2,total_articles:1,date:'2026-12-17T00:00:00Z',
      results:[
        {source_type:'PEP',match:true,name:['Sensitive Person'],date_of_birth:['1980-01-01']},
        {source_type:'ADVERSE_MEDIA',articles:[{headline:'Sensitive headline',body:'Sensitive article body',source:'https://example.com'}]},
      ],
    }};
    const result=normalizeDojahAmlResponse(payload,JSON.stringify(payload),'15D-AML-REF');
    expect(result?.matchedCategories).toEqual(['ADVERSE_MEDIA','PEP']);
    expect(result?.sourceTypes).toEqual(['ADVERSE_MEDIA','PEP']);
    expect(JSON.stringify(result?.normalizedResult)).not.toContain('Sensitive');
    expect(JSON.stringify(result?.normalizedResult)).not.toContain('1980-01-01');
  });

  test('rejects malformed and unknown provider outcomes',()=>{
    expect(normalizeDojahAmlResponse({entity:{entity_id:'15D-AML-REF',entity_type:'individual',match_status:'unrecognised',risk_level:'unknown'}},'{}','15D-AML-REF')?.matchStatus).toBe('UNKNOWN');
    expect(normalizeDojahAmlResponse({entity:{}},'{}','15D-AML-REF')).toBeNull();
    expect(normalizeDojahAmlResponse({},'{}','15D-AML-REF')).toBeNull();
  });
});

describe('Dojah AML decision mapping',()=>{
  /** @type {import('./dojahAml.ts').DojahAmlNormalized} */
  const noMatch={
    providerReference:'15D-AML-REF',entityType:'individual',matchStatus:'NO_MATCH',
    riskLevel:'LOW',totalResults:0,totalArticles:0,sourceTypes:[],matchedCategories:[],
    providerDate:null,resultHash:'a'.repeat(64),normalizedResult:{},
  };

  test('clears only a low-risk no-match when 15D has an explicit screening validity policy',()=>{
    const result=resolveDojahAmlCategoryOutcome('SANCTIONS',noMatch,30);
    expect(result.status).toBe('CLEAR');
    expect(result.riskLevel).toBe('LOW');
    expect(result.expiresAt).toBeInstanceOf(Date);
  });

  test('does not clear when screening validity has not been configured',()=>{
    const result=resolveDojahAmlCategoryOutcome('SANCTIONS',noMatch,null);
    expect(result.status).toBe('REVIEW_REQUIRED');
    expect(result.reasonCode).toBe('SCREENING_VALIDITY_POLICY_NOT_CONFIGURED');
  });

  test('routes PEP, sanctions and adverse media hits to human review, never automatic prohibition',()=>{
    /** @type {Array<'SANCTIONS'|'PEP'|'ADVERSE_MEDIA'>} */
    const categories=['SANCTIONS','PEP','ADVERSE_MEDIA'];
    for(const category of categories){
      const result=resolveDojahAmlCategoryOutcome(category,{...noMatch,matchedCategories:[category],matchStatus:'CONFIRMED_MATCH',riskLevel:'HIGH'},30);
      expect(result.status).toBe('REVIEW_REQUIRED');
      expect(result.riskLevel).toBe('HIGH');
    }
  });

  test('routes potential, confirmed and high-risk no-match outcomes to review',()=>{
    expect(resolveDojahAmlCategoryOutcome('PEP',{...noMatch,matchStatus:'POTENTIAL_MATCH'},30).status).toBe('REVIEW_REQUIRED');
    expect(resolveDojahAmlCategoryOutcome('PEP',{...noMatch,matchStatus:'CONFIRMED_MATCH'},30).status).toBe('REVIEW_REQUIRED');
    expect(resolveDojahAmlCategoryOutcome('PEP',{...noMatch,riskLevel:'HIGH'},30).status).toBe('REVIEW_REQUIRED');
  });
});
