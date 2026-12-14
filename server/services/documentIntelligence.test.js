import { describe, expect, test } from 'bun:test';
import { runDeterministicValidation } from './documentIntelligence.ts';

const requirement = {
  id: 'req_pilot_licence',
  scope: 'pilot',
  document_type: 'Pilot Licence',
  doc_type: 'PILOT_LICENCE',
  mandatory: true,
  requirement_level: 'MANDATORY',
  applies_to: 'PILOT',
  validity_required: true,
  expiry_required: true,
  minimum_validation_score: 0.85,
  requires_independent_verification: true,
  active: true,
  description: 'Pilot licence',
};

function extraction(overrides: Record<string, unknown> = {}) {
  return {
    succeeded: true,
    confidence: 0.98,
    rawTextSnippet: null,
    errorMessage: null,
    fields: {
      document_category: 'PILOT_LICENCE',
      holder_or_company_name: 'Jane Doe',
      document_number: 'ATPL-12345',
      aircraft_registration: null,
      aircraft_serial_number: null,
      issuing_authority: 'Civil Aviation Authority',
      issuer_country: 'NG',
      issue_date: '2024-01-01',
      expiry_date: '2030-01-01',
      valid_from: null,
      valid_until: null,
      policy_number: null,
      coverage_limit: null,
      operational_approvals: null,
      approval_scope: null,
      licence_category: 'ATPL',
      medical_class: null,
      type_rating: null,
      permit_jurisdictions: null,
      flight_reference: null,
      departure_airport: null,
      arrival_airport: null,
      filing_status: null,
      crew_member_names: null,
      crew_roles: null,
      signatory_name: null,
      maintenance_action: null,
      readability: 'CLEAR',
      visual_alterations_detected: false,
      visible_summary: 'Pilot licence',
      ...overrides,
    },
  } as any;
}

describe('deterministic document validation', () => {
  test('accepts only a complete, correctly classified extraction above the requirement threshold', () => {
    const result = runDeterministicValidation({
      extraction: extraction(),
      declaredDocType: 'Pilot License',
      requirement,
      submittedMetadata: { document_number: 'ATPL-12345', holder_name: 'Jane Doe' },
    });
    expect(result.documentStatus).toBe('VALIDATION_PASSED');
    expect(result.validationDecision).toBe('CONSISTENT_WITH_SUBMITTED_DETAILS');
  });

  test('does not pass a document when the active requirement is missing', () => {
    const result = runDeterministicValidation({
      extraction: extraction(),
      declaredDocType: 'PILOT_LICENCE',
      requirement: null,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.validationDecision).toBe('REVIEW_REQUIRED');
  });

  test('does not treat a missing extracted expiry as verified from operator-entered metadata', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ expiry_date: null }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: { expires_at: '2030-01-01' },
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.resolvedExpiresAt).toBe('');
  });

  test('requires the model to classify the document; a missing category cannot pass', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ document_category: null }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
  });

  test('rejects a document from a different category instead of accepting a close family', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ document_category: 'MEDICAL_CERTIFICATE' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REJECTED');
    expect(result.validationDecision).toBe('REJECTED_INVALID_DOCUMENT');
  });

  test('uses exact normalized comparisons and does not accept substring matches', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ document_number: '12345' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: { document_number: 'ATPL-12345' },
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.validationDecision).toBe('MISMATCH_FOUND');
  });

  test('requires the document-specific fields for a crew manifest to align', () => {
    const crewRequirement = { ...requirement, scope: 'mission', doc_type: 'CREW_MANIFEST', expiry_required: false };
    const result = runDeterministicValidation({
      extraction: extraction({
        document_category: 'CREW_MANIFEST',
        flight_reference: '15D-MSN-001',
        crew_member_names: ['Jane Doe', 'John Doe'],
        crew_roles: ['PIC'],
      }),
      declaredDocType: 'CREW_MANIFEST',
      requirement: crewRequirement as any,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
  });

  test('marks expired evidence as expired', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ expiry_date: '2020-01-01' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('EXPIRED');
    expect(result.validationDecision).toBe('MISMATCH_FOUND');
  });
});
