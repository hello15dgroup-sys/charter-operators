export type VerifiedPartyRole = {
  subject_id: string;
  party_role: string;
  verification_status: string;
};

export function hasVerifiedPartyRole(
  roles: VerifiedPartyRole[],
  subjectId: string,
  allowedRoles: string[],
): boolean {
  return roles.some(role =>
    role.subject_id === subjectId &&
    allowedRoles.includes(role.party_role) &&
    role.verification_status === 'VERIFIED'
  );
}

export type CommercialEngagementGate = {
  status?: string | null;
  principal_confirmation_status?: string | null;
  signatory_authority_status?: string | null;
  effective_from?: string | null;
  effective_until?: string | null;
};

export function isCommercialEngagementReady(
  engagement: CommercialEngagementGate | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!engagement ||
      engagement.status !== 'VERIFIED' ||
      engagement.principal_confirmation_status !== 'CONFIRMED' ||
      !['VERIFIED','NOT_APPLICABLE'].includes(String(engagement.signatory_authority_status || ''))) {
    return false;
  }
  const start = engagement.effective_from ? Date.parse(engagement.effective_from) : null;
  const end = engagement.effective_until ? Date.parse(engagement.effective_until) : null;
  if (start !== null && (!Number.isFinite(start) || start > nowMs)) return false;
  if (end !== null && (!Number.isFinite(end) || end <= nowMs)) return false;
  return true;
}

export function isPaymentDeclarationConfirmed(status: string | null | undefined): boolean {
  return status === 'CONFIRMED';
}
