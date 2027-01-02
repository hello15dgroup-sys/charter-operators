import { describe, expect, test } from 'bun:test';
import { isTreasuryMcfAuthority } from './mcfAuthority.ts';

describe('MCF authority separation', () => {
  test('Treasury can manage refund entitlements, destinations and assignment', () => {
    expect(isTreasuryMcfAuthority('treasury')).toBe(true);
  });

  test('Strategic Lead does not acquire Treasury MCF administration permissions', () => {
    expect(isTreasuryMcfAuthority('strategic_lead')).toBe(false);
  });

  test('other ICC roles cannot manage MCF records', () => {
    for (const role of ['architect','operations_admin','compliance_admin','mission_control_admin','support_admin','finance_operations']) {
      expect(isTreasuryMcfAuthority(role)).toBe(false);
    }
  });

  test('missing staff context and platform-admin fallback cannot bypass the Treasury role check', () => {
    expect(isTreasuryMcfAuthority(undefined)).toBe(false);
    expect(isTreasuryMcfAuthority(null)).toBe(false);
    expect(isTreasuryMcfAuthority('platform_admin')).toBe(false);
  });
});
