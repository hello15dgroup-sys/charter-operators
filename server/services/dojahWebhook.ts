import { createHmac, timingSafeEqual, createHash } from 'node:crypto';

export type DojahDecision = {
  status: 'IN_PROGRESS'|'PENDING_REVIEW'|'VERIFIED'|'REJECTED'|'FAILED'|'CANCELLED';
  decision: 'PASS'|'FAIL'|'REFER'|'INCONCLUSIVE'|null;
  decisionCode: string;
  verificationStatus: string;
  topLevelPassed: boolean|null;
  steps: Array<{ code:string; status:'PASS'|'FAIL'|'REFER'; passed:boolean|null }>;
};

export function verifyDojahSignature(rawBody: Buffer, signature: string|undefined, secret: string|undefined): boolean {
  if(!secret||!signature||!/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected=createHmac('sha256',secret).update(rawBody).digest();
  const received=Buffer.from(signature,'hex');
  return received.length===expected.length&&timingSafeEqual(expected,received);
}

export function hashDojahPayload(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

function asRecord(value:unknown):Record<string,unknown>|null {
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
    ? value as Record<string,unknown>
    : null;
}

export function normalizeDojahKycPayload(payload:unknown):DojahDecision|null {
  const root=asRecord(payload);
  if(!root) return null;
  const verificationStatus=String(root.verification_status||'').trim().toLowerCase();
  const topLevelPassed=typeof root.status==='boolean'?root.status:null;
  const data=asRecord(root.data);
  const stepMap=new Map<string,{code:string;status:'PASS'|'FAIL'|'REFER';passed:boolean|null}>();
  for(const [key,value] of Object.entries(data||{})){
    const item=asRecord(value);
    // Some Dojah data entries are supporting metadata and intentionally have no
    // status field. Only actual step-result objects participate in the gate.
    if(!item||!Object.prototype.hasOwnProperty.call(item,'status')) continue;
    const passed=typeof item.status==='boolean'?item.status:null;
    const code=key.toUpperCase().replace(/[^A-Z0-9_]/g,'_').slice(0,80)||'UNKNOWN_STEP';
    stepMap.set(code,{code,status:passed===true?'PASS':passed===false?'FAIL':'REFER',passed});
  }
  // Dojah can return AML separately from the configured KYC data steps.
  // It must participate in the same fail-closed decision.
  const aml=asRecord(root.aml);
  if(aml && typeof aml.status==='boolean'){
    const passed=aml.status;
    stepMap.set('AML',{code:'AML',status:passed?'PASS':'FAIL',passed});
  } else if(aml) {
    stepMap.set('AML',{code:'AML',status:'REFER',passed:null});
  }
  const steps=[...stepMap.values()];
  if(verificationStatus==='ongoing'){
    return {status:'IN_PROGRESS',decision:null,decisionCode:'DOJAH_ONGOING',verificationStatus,topLevelPassed,steps};
  }
  if(verificationStatus==='pending'){
    return {status:'PENDING_REVIEW',decision:'REFER',decisionCode:'DOJAH_PENDING',verificationStatus,topLevelPassed,steps};
  }
  if(verificationStatus==='failed'){
    return {status:'FAILED',decision:'INCONCLUSIVE',decisionCode:'DOJAH_FLOW_FAILED',verificationStatus,topLevelPassed,steps};
  }
  if(verificationStatus==='abandoned'){
    return {status:'CANCELLED',decision:'INCONCLUSIVE',decisionCode:'DOJAH_FLOW_ABANDONED',verificationStatus,topLevelPassed,steps};
  }
  if(verificationStatus==='completed'){
    if(topLevelPassed===false||steps.some(step=>step.passed===false)){
      return {status:'REJECTED',decision:'FAIL',decisionCode:'DOJAH_COMPLETED_WITH_FAILED_STEP',verificationStatus,topLevelPassed,steps};
    }
    if(topLevelPassed===true&&steps.length>0&&steps.every(step=>step.passed===true)){
      return {status:'VERIFIED',decision:'PASS',decisionCode:'DOJAH_ALL_STEPS_PASSED',verificationStatus,topLevelPassed,steps};
    }
    // Completed means the session ended, not that every configured check passed.
    // Unknown/missing step statuses must be manually reviewed, never auto-approved.
    return {status:'PENDING_REVIEW',decision:'REFER',decisionCode:'DOJAH_COMPLETED_RESULT_AMBIGUOUS',verificationStatus,topLevelPassed,steps};
  }
  return null;
}
