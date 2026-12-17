import { describe, expect, test } from 'bun:test';
import {
  hasVerifiedPartyRole,
  isCommercialEngagementReady,
  isPaymentDeclarationConfirmed,
} from './missionIntegrityGuards.ts';

describe('Mission Integrity commercial and payment intake gates', () => {
  test('requires a verified mission party role, not merely a declared role', () => {
    const roles = [
      { subject_id: 'principal-1', party_role: 'PRINCIPAL', verification_status: 'PENDING' },
      { subject_id: 'payer-1', party_role: 'PAYER', verification_status: 'VERIFIED' },
    ];
    expect(hasVerifiedPartyRole(roles, 'principal-1', ['PRINCIPAL'])).toBe(false);
    expect(hasVerifiedPartyRole(roles, 'payer-1', ['PAYER'])).toBe(true);
  });

  test('requires independently confirmed commercial engagement and signatory authority', () => {
    expect(isCommercialEngagementReady({
      status: 'SUBMITTED',
      principal_confirmation_status: 'NOT_REQUESTED',
      signatory_authority_status: 'PENDING',
    })).toBe(false);
    expect(isCommercialEngagementReady({
      status: 'VERIFIED',
      principal_confirmation_status: 'CONFIRMED',
      signatory_authority_status: 'EXCEPTION',
    })).toBe(false);
    expect(isCommercialEngagementReady({
      status: 'VERIFIED',
      principal_confirmation_status: 'CONFIRMED',
      signatory_authority_status: 'VERIFIED',
    }, Date.parse('2026-12-17T12:00:00Z'))).toBe(true);
  });

  test('rejects engagements outside their effective period', () => {
    const base = {
      status: 'VERIFIED',
      principal_confirmation_status: 'CONFIRMED',
      signatory_authority_status: 'VERIFIED',
    };
    expect(isCommercialEngagementReady({
      ...base, effective_from: '2026-12-18T00:00:00Z',
    }, Date.parse('2026-12-17T12:00:00Z'))).toBe(false);
    expect(isCommercialEngagementReady({
      ...base, effective_until: '2026-12-17T12:00:00Z',
    }, Date.parse('2026-12-17T12:00:00Z'))).toBe(false);
  });

  test('only a principal-confirmed payment declaration permits evidence upload', () => {
    expect(isPaymentDeclarationConfirmed('DECLARED')).toBe(false);
    expect(isPaymentDeclarationConfirmed('EXCEPTION')).toBe(false);
    expect(isPaymentDeclarationConfirmed('CONFIRMED')).toBe(true);
  });
});
