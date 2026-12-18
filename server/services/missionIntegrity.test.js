import { describe, expect, test } from 'bun:test';
import { resolveAmlTransactionOutcome, resolveCoreIdentityOutcome, resolvePayerOwnershipOutcome, resolveAmlScreeningOutcome, resolveOverallRiskLevel, hasVerifiedRefundEntitlementBasis, resolveExpectedPaymentRecipientMatch } from './missionIntegrity.ts';

describe('AML transaction integrity decision', () => {
  test('does not allow a cleared reviewer decision to override a suspicious raw observation', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'CONFIRMED_SUSPICIOUS' },
      { status: 'CLEARED', risk_level: 'LOW' },
    )).toBe('REJECTED');
  });

  test('does not allow a cleared reviewer decision to override an escalated raw observation', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'ESCALATED' },
      { status: 'CLEARED', risk_level: 'LOW' },
    )).toBe('EXCEPTION');
  });

  test('allows a documented review to clear an immutable OBSERVED transaction without rewriting it', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'OBSERVED' },
      { status: 'CLEARED', risk_level: 'LOW' },
    )).toBe('VERIFIED');
  });

  test('allows a documented review to resolve REVIEW_REQUIRED but not ESCALATED', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'REVIEW_REQUIRED' },
      { status: 'CLEARED', risk_level: 'MEDIUM' },
    )).toBe('VERIFIED');
    expect(resolveAmlTransactionOutcome(
      { status: 'ESCALATED' },
      { status: 'CLEARED', risk_level: 'MEDIUM' },
    )).toBe('EXCEPTION');
  });

  test('requires an explicit assessed risk level before a review can clear a transaction', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'OBSERVED' },
      { status: 'CLEARED', risk_level: 'UNASSESSED' },
    )).toBe('PENDING');
  });

  test('holds when either the observation or reviewer disposition is missing', () => {
    expect(resolveAmlTransactionOutcome(null, { status: 'CLEARED', risk_level: 'LOW' })).toBe('PENDING');
    expect(resolveAmlTransactionOutcome({ status: 'CLEARED' }, null)).toBe('PENDING');
  });

  test('rejects prohibited risk and escalates high risk', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'CLEARED' },
      { status: 'CLEARED', risk_level: 'PROHIBITED' },
    )).toBe('REJECTED');
    expect(resolveAmlTransactionOutcome(
      { status: 'CLEARED' },
      { status: 'CLEARED', risk_level: 'HIGH' },
    )).toBe('EXCEPTION');
  });
});


describe('core identity proof decision', () => {
  test('does not treat a missing or invalid subject kind as a natural person', () => {
    const passed=[{ capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS' }];
    expect(resolveCoreIdentityOutcome(undefined, passed, Date.now(), 'VERIFIED')).toBe('PENDING');
    expect(resolveCoreIdentityOutcome('UNKNOWN', passed, Date.now(), 'VERIFIED')).toBe('PENDING');
  });

  test('does not treat liveness or face match alone as identity-document verification', () => {
    expect(resolveCoreIdentityOutcome('PERSON', [
      { capability_code: 'LIVENESS', status: 'VERIFIED', decision: 'PASS' },
      { capability_code: 'FACE_MATCH', status: 'VERIFIED', decision: 'PASS' },
    ])).toBe('PENDING');
  });

  test('requires business verification for legal entities', () => {
    expect(resolveCoreIdentityOutcome('LEGAL_ENTITY', [
      { capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS' },
    ])).toBe('PENDING');
    expect(resolveCoreIdentityOutcome('LEGAL_ENTITY', [
      { capability_code: 'BUSINESS_VERIFICATION', status: 'VERIFIED', decision: 'PASS' },
    ])).toBe('VERIFIED');
  });

  test('requires identity-document verification for people and beneficial owners', () => {
    expect(resolveCoreIdentityOutcome('PERSON', [
      { capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS' },
    ])).toBe('VERIFIED');
  });

  test('uses the newest core-proof case so a failed retry invalidates an older pass', () => {
    expect(resolveCoreIdentityOutcome('PERSON', [
      { capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS', created_at: '2026-12-16T10:00:00Z' },
      { capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'REJECTED', decision: 'FAIL', created_at: '2026-12-17T10:00:00Z' },
    ])).toBe('REJECTED');
  });

  test('a revoked provider case is a hard identity stop', () => {
    expect(resolveCoreIdentityOutcome('PERSON', [
      { capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'REVOKED', decision: 'PASS' },
    ])).toBe('REJECTED');
  });

  test('does not accept an expired core identity result', () => {
    expect(resolveCoreIdentityOutcome('PERSON', [
      { capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS', expires_at: '2026-12-16T00:00:00Z' },
    ], Date.parse('2026-12-17T00:00:00Z'))).toBe('PENDING');
  });

  test('a revoked or rejected mission-party identity state cannot be bypassed by an older passed case', () => {
    const passed=[{ capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS' }];
    expect(resolveCoreIdentityOutcome('PERSON', passed, Date.now(), 'REVOKED')).toBe('REJECTED');
    expect(resolveCoreIdentityOutcome('PERSON', passed, Date.now(), 'REJECTED')).toBe('REJECTED');
    expect(resolveCoreIdentityOutcome('PERSON', passed, Date.now(), 'EXCEPTION')).toBe('EXCEPTION');
  });

  test('a passed provider case cannot bypass a mission party role that remains pending', () => {
    const passed=[{ capability_code: 'IDENTITY_DOCUMENT_VERIFICATION', status: 'VERIFIED', decision: 'PASS' }];
    expect(resolveCoreIdentityOutcome('PERSON', passed, Date.now(), 'PENDING')).toBe('PENDING');
    expect(resolveCoreIdentityOutcome('PERSON', passed, Date.now(), 'VERIFIED')).toBe('VERIFIED');
  });
});

describe('payment recipient reconciliation', () => {
  test('requires a declared recipient and at least one independently confirmed payment', () => {
    expect(resolveExpectedPaymentRecipientMatch(null, ['15d-payee'])).toBe(false);
    expect(resolveExpectedPaymentRecipientMatch('15d-payee', [])).toBe(false);
  });

  test('requires every independently confirmed payment to match the declared recipient', () => {
    expect(resolveExpectedPaymentRecipientMatch('15d-payee', ['15d-payee'])).toBe(true);
    expect(resolveExpectedPaymentRecipientMatch('15d-payee', ['15d-payee','other-payee'])).toBe(false);
    expect(resolveExpectedPaymentRecipientMatch('15d-payee', [null])).toBe(false);
  });
});

describe('payer account ownership decision', () => {
  test('requires a separate verified ownership review for the declared remitter', () => {
    expect(resolvePayerOwnershipOutcome('subject-remitter', null)).toBe('PENDING');
    expect(resolvePayerOwnershipOutcome('subject-remitter', {
      status: 'VERIFIED', payer_subject_id: 'subject-remitter',
    })).toBe('VERIFIED');
  });

  test('does not accept a review for a different payer identity', () => {
    expect(resolvePayerOwnershipOutcome('subject-remitter', {
      status: 'VERIFIED', payer_subject_id: 'different-subject',
    })).toBe('PENDING');
  });

  test('preserves rejected and exception outcomes', () => {
    expect(resolvePayerOwnershipOutcome('subject-remitter', {
      status: 'REJECTED', payer_subject_id: 'subject-remitter',
    })).toBe('REJECTED');
    expect(resolvePayerOwnershipOutcome('subject-remitter', {
      status: 'EXCEPTION', payer_subject_id: 'subject-remitter',
    })).toBe('EXCEPTION');
  });
});

describe('AML screening and aggregate risk decision', () => {
  test('requires explicit low or medium risk and a future expiry for a clear screening', () => {
    expect(resolveAmlScreeningOutcome({
      status: 'CLEAR', risk_level: 'UNASSESSED', expires_at: '2027-01-01T00:00:00Z',
    })).toBe('PENDING');
    expect(resolveAmlScreeningOutcome({
      status: 'CLEAR', risk_level: 'LOW', expires_at: '2026-12-16T00:00:00Z',
    }, Date.parse('2026-12-17T00:00:00Z'))).toBe('EXPIRED');
    expect(resolveAmlScreeningOutcome({
      status: 'CLEAR', risk_level: 'LOW', expires_at: '2027-01-01T00:00:00Z',
    }, Date.parse('2026-12-17T00:00:00Z'))).toBe('VERIFIED');
  });

  test('keeps match, prohibited and high-risk screening outcomes fail-closed', () => {
    expect(resolveAmlScreeningOutcome({ status: 'CONFIRMED_MATCH', risk_level: 'LOW' })).toBe('REJECTED');
    expect(resolveAmlScreeningOutcome({ status: 'CLEAR', risk_level: 'PROHIBITED' })).toBe('RESTRICTED');
    expect(resolveAmlScreeningOutcome({ status: 'CLEAR', risk_level: 'HIGH' })).toBe('EXCEPTION');
  });

  test('unassessed identity metadata does not erase a low assessed AML risk signal', () => {
    expect(resolveOverallRiskLevel(['UNASSESSED', 'LOW', 'LOW'])).toBe('LOW');
    expect(resolveOverallRiskLevel(['UNASSESSED'])).toBe('UNASSESSED');
    expect(resolveOverallRiskLevel(['LOW', 'MEDIUM'])).toBe('MEDIUM');
    expect(resolveOverallRiskLevel(['LOW', 'PROHIBITED'])).toBe('PROHIBITED');
  });
});


describe('MCF refund entitlement basis decision', () => {
  test('requires original funding evidence for original-source entitlement', () => {
    expect(hasVerifiedRefundEntitlementBasis({
      basis_type: 'ORIGINAL_FUNDING_SOURCE',
      basis_evidence_id: 'payment-evidence-1',
    })).toBe(true);
    expect(hasVerifiedRefundEntitlementBasis({
      basis_type: 'ORIGINAL_FUNDING_SOURCE',
      authority_evidence_reference: 'authority-ref',
    })).toBe(false);
  });

  test('requires a verified engagement for commercial-agreement entitlement', () => {
    expect(hasVerifiedRefundEntitlementBasis({
      basis_type: 'COMMERCIAL_AGREEMENT',
      basis_engagement_id: 'engagement-1',
    })).toBe(true);
    expect(hasVerifiedRefundEntitlementBasis({
      basis_type: 'COMMERCIAL_AGREEMENT',
      authority_evidence_reference: 'authority-ref',
    })).toBe(false);
  });

  test('accepts documented principal, third-party and strategic authority bases', () => {
    for (const basis_type of ['PRINCIPAL_INSTRUCTION','THIRD_PARTY_AUTHORITY','STRATEGIC_AUTHORITY_DECISION']) {
      expect(hasVerifiedRefundEntitlementBasis({
        basis_type,
        authority_evidence_reference: 'independently-verified-authority-reference',
      })).toBe(true);
    }
  });

  test('does not accept an authority basis without its evidence reference', () => {
    expect(hasVerifiedRefundEntitlementBasis({
      basis_type: 'THIRD_PARTY_AUTHORITY',
      authority_evidence_reference: ' ',
    })).toBe(false);
  });
});
