import type { DocumentRequirement } from '../types.ts';

export type DocumentRequirementScope = 'operator' | 'pilot' | 'fleet' | 'mission';

const DOCUMENT_TYPE_ALIASES: Record<string, string> = {
  AOC: 'AIR_OPERATOR_CERTIFICATE',
  AIR_OPERATOR_CERT: 'AIR_OPERATOR_CERTIFICATE',
  OPERATIONS_SPEC: 'OPERATIONS_SPECIFICATIONS',
  PILOT_LICENSE: 'PILOT_LICENCE',
  AIRCRAFT_REGISTRATION_CERTIFICATE: 'AIRCRAFT_REGISTRATION_CERT',
  RADIO_LICENSE: 'RADIO_LICENCE',
  TYPE_RATING: 'TYPE_RATING_ENDORSEMENT',
  FLIGHT_PLAN: 'FLIGHT_PLAN_FILING',
  TECH_LOG: 'POST_FLIGHT_TECH_LOG',
};

export function normalizeDocumentType(value: unknown): string {
  const normalized = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return DOCUMENT_TYPE_ALIASES[normalized] || normalized;
}

/**
 * Resolve only an active requirement in the exact stakeholder scope.
 * A pilot document must never inherit an operator rule (or vice versa).
 * Ambiguous duplicate active rules fail closed.
 */
export function resolveDocumentRequirement(
  requirements: DocumentRequirement[],
  scope: DocumentRequirementScope,
  documentType: string,
): DocumentRequirement | null {
  const canonicalType = normalizeDocumentType(documentType);
  if (!canonicalType) return null;

  const matches = requirements.filter(
    (requirement) =>
      requirement.active === true &&
      requirement.scope === scope &&
      normalizeDocumentType(requirement.doc_type || requirement.document_type) === canonicalType,
  );

  return matches.length === 1 ? matches[0] : null;
}
