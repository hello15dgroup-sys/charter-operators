/**
 * MCF administration belongs to ICC Treasury.
 * Strategic Lead authority remains separate and is checked by the disbursement
 * and mission-activation workflows, not by entitlement preparation.
 */
export function isTreasuryMcfAuthority(role: string | null | undefined): boolean {
  return role === 'treasury';
}
