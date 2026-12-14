import { describe, expect, test } from 'bun:test';
import { normalizeDocumentType, resolveDocumentRequirement } from './documentRequirements.ts';

function requirement(scope: 'operator' | 'pilot' | 'fleet' | 'mission', docType: string, active = true) {
  return {
    id: `req_${scope}_${docType}`,
    scope,
    document_type: docType,
    doc_type: docType,
    mandatory: true,
    requirement_level: 'MANDATORY' as const,
    applies_to: scope === 'pilot' ? 'PILOT' as const : scope === 'fleet' ? 'AIRCRAFT' as const : scope === 'mission' ? 'MISSION' as const : 'OPERATOR' as const,
    validity_required: true,
    expiry_required: true,
    minimum_validation_score: 0.7,
    requires_independent_verification: true,
    active,
    description: 'test requirement',
  };
}

describe('document requirement resolution', () => {
  test('normalizes known labels and spelling variants to canonical document types', () => {
    expect(normalizeDocumentType('Pilot License')).toBe('PILOT_LICENCE');
    expect(normalizeDocumentType('AOC')).toBe('AIR_OPERATOR_CERTIFICATE');
    expect(normalizeDocumentType('Flight Plan')).toBe('FLIGHT_PLAN_FILING');
  });

  test('resolves only the exact active stakeholder scope', () => {
    const rules = [
      requirement('operator', 'AIR_OPERATOR_CERTIFICATE'),
      requirement('pilot', 'PILOT_LICENCE'),
    ];
    expect(resolveDocumentRequirement(rules, 'pilot', 'PILOT_LICENCE')?.scope).toBe('pilot');
    expect(resolveDocumentRequirement(rules, 'operator', 'PILOT_LICENCE')).toBeNull();
    expect(resolveDocumentRequirement(rules, 'pilot', 'AIR_OPERATOR_CERTIFICATE')).toBeNull();
  });

  test('inactive or missing requirements fail closed', () => {
    expect(resolveDocumentRequirement(
      [requirement('operator', 'AIR_OPERATOR_CERTIFICATE', false)],
      'operator',
      'AIR_OPERATOR_CERTIFICATE',
    )).toBeNull();
    expect(resolveDocumentRequirement([], 'mission', 'OVERFLIGHT_PERMIT')).toBeNull();
  });

  test('duplicate active requirements are treated as ambiguous', () => {
    const rules = [
      requirement('fleet', 'CERTIFICATE_OF_AIRWORTHINESS'),
      requirement('fleet', 'CERTIFICATE_OF_AIRWORTHINESS'),
    ];
    expect(resolveDocumentRequirement(rules, 'fleet', 'CERTIFICATE_OF_AIRWORTHINESS')).toBeNull();
  });
});
