import { describe, expect, test } from 'bun:test';
import { resolveAmlTransactionOutcome } from './missionIntegrity.ts';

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

  test('requires both immutable observation and review to be cleared', () => {
    expect(resolveAmlTransactionOutcome(
      { status: 'OBSERVED' },
      { status: 'CLEARED', risk_level: 'LOW' },
    )).toBe('PENDING');
    expect(resolveAmlTransactionOutcome(
      { status: 'CLEARED' },
      { status: 'CLEARED', risk_level: 'LOW' },
    )).toBe('VERIFIED');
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
