import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { hashDojahPayload, normalizeDojahKycPayload, verifyDojahSignature } from './dojahWebhook.ts';

describe('Dojah webhook authentication', () => {
  test('verifies the raw-body HMAC SHA-256 signature', () => {
    const body=Buffer.from('{"reference_id":"15DW-ABC","verification_status":"Pending"}');
    const secret='subscription-webhook-secret';
    const signature=createHmac('sha256',secret).update(body).digest('hex');
    expect(verifyDojahSignature(body,signature,secret)).toBe(true);
    expect(verifyDojahSignature(Buffer.from(body.toString()+' '),signature,secret)).toBe(false);
    expect(verifyDojahSignature(body,'not-a-signature',secret)).toBe(false);
    expect(verifyDojahSignature(body,signature,undefined)).toBe(false);
  });

  test('hashes the exact received bytes', () => {
    const body=Buffer.from('{"a":1}');
    expect(hashDojahPayload(body)).not.toBe(hashDojahPayload(Buffer.from('{ "a": 1 }')));
  });
});

describe('Dojah EasyOnboard result normalisation', () => {
  test('approves only a completed session with a true top-level status and all step statuses true', () => {
    expect(normalizeDojahKycPayload({
      reference_id:'15DW-ABC',verification_status:'Completed',status:true,
      data:{identity_document:{status:true},liveness:{status:true},face_match:{status:true}},
    })?.status).toBe('VERIFIED');
  });

  test('does not equate Completed with Passed when a configured step fails', () => {
    const result=normalizeDojahKycPayload({
      verification_status:'Completed',status:true,
      data:{identity_document:{status:true},address:{status:false}},
    });
    expect(result?.status).toBe('REJECTED');
    expect(result?.decision).toBe('FAIL');
  });

  test('rejects a completed KYC flow when the separate top-level AML step fails', () => {
    const result=normalizeDojahKycPayload({
      verification_status:'Completed',status:true,
      data:{identity_document:{status:true},liveness:{status:true}},
      aml:{status:false},
    });
    expect(result?.status).toBe('REJECTED');
    expect(result?.decision).toBe('FAIL');
    expect(result?.steps.some(step=>step.code==='AML'&&step.passed===false)).toBe(true);
  });

  test('routes an ambiguous top-level AML result to manual review', () => {
    const result=normalizeDojahKycPayload({
      verification_status:'Completed',status:true,
      data:{identity_document:{status:true}},
      aml:{message:'screening result pending'},
    });
    expect(result?.status).toBe('PENDING_REVIEW');
    expect(result?.decision).toBe('REFER');
  });

  test('ignores supporting metadata entries that do not contain a step status', () => {
    expect(normalizeDojahKycPayload({
      verification_status:'Completed',status:true,
      data:{
        identity_document:{status:true},
        additional_document:{document_type:'supporting_evidence',url:'https://example.invalid/file'},
      },
    })?.status).toBe('VERIFIED');
  });

  test('does not mistake an absent optional AML block for an AML failure', () => {
    expect(normalizeDojahKycPayload({
      verification_status:'Completed',status:true,
      data:{identity_document:{status:true}},
    })?.status).toBe('VERIFIED');
  });

  test('sends ambiguous completed payloads to manual review', () => {
    expect(normalizeDojahKycPayload({
      verification_status:'Completed',status:true,data:{identity_document:{}},
    })?.status).toBe('PENDING_REVIEW');
    expect(normalizeDojahKycPayload({
      verification_status:'Completed',status:true,data:{},
    })?.status).toBe('PENDING_REVIEW');
  });

  test('keeps pending and ongoing results non-approved', () => {
    expect(normalizeDojahKycPayload({verification_status:'Pending'})?.status).toBe('PENDING_REVIEW');
    expect(normalizeDojahKycPayload({verification_status:'Ongoing'})?.status).toBe('IN_PROGRESS');
  });

  test('does not reject a person merely because the hosted flow failed or was abandoned', () => {
    expect(normalizeDojahKycPayload({verification_status:'Failed'})?.decision).toBe('INCONCLUSIVE');
    expect(normalizeDojahKycPayload({verification_status:'Abandoned'})?.decision).toBe('INCONCLUSIVE');
  });

  test('rejects unrecognised or malformed payloads for manual investigation', () => {
    expect(normalizeDojahKycPayload({verification_status:'Unknown'})).toBeNull();
    expect(normalizeDojahKycPayload([])).toBeNull();
  });
});
