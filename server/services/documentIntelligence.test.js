import { describe, expect, test } from 'bun:test';
import { mapWorkerExtraction, runDeterministicValidation } from './documentIntelligence.ts';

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

function extraction(overrides = {}) {
  const {
    isDocument = true,
    isAviationDocument = true,
    fields: fieldOverrides = {},
    ...directFieldOverrides
  } = overrides;
  return {
    succeeded: true,
    confidence: 0.98,
    isDocument,
    isAviationDocument,
    provider: '15d-document-intelligence-api',
    model: 'test-model',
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
      additional_fields: {},
      ...directFieldOverrides,
      ...fieldOverrides,
    },
  };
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
      requirement: crewRequirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
  });


  test('requires the server-owned module fields, not merely the declared document class', () => {
    const strictRequirement = {
      ...requirement,
      required_fields: ['holder_or_company_name', 'document_number', 'issuing_authority', 'issuer_country', 'licence_category', 'issue_date', 'expiry_date'],
    };
    const result = runDeterministicValidation({
      extraction: extraction({ additional_fields: { licence_category: null }, licence_category: null }),
      declaredDocType: 'PILOT_LICENCE',
      requirement: strictRequirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.reasons.join(' ')).toContain('licence_category');
  });

  test('does not pass when the Worker cannot confirm aviation-document classification', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ isAviationDocument: null }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
  });

  test('does not require aviation classification for financial KYC evidence', () => {
    const result = runDeterministicValidation({
      extraction: extraction({
        fields: {
          document_category: 'BANK_ACCOUNT_PROOF',
          holder_or_company_name: 'Example Air Ltd',
          document_number: null,
          issuer_country: 'NG',
          issue_date: null,
          expiry_date: null,
          valid_from: null,
          valid_until: null,
          readability: 'CLEAR',
          visual_alterations_detected: false,
          visible_summary: 'Bank account proof',
          additional_fields: {
            account_holder_name: 'Example Air Ltd',
            bank_name: 'Example Bank',
            account_number_last4: '1234',
          },
        },
        isAviationDocument: false,
      }),
      declaredDocType: 'BANK_ACCOUNT_PROOF',
      requirement: {
        ...requirement,
        document_type: 'BANK_ACCOUNT_PROOF',
        doc_type: 'BANK_ACCOUNT_PROOF',
        requires_aviation_document: false,
        validity_required: false,
        expiry_required: false,
        required_fields: ['account_holder_name', 'bank_name', 'account_number_last4', 'issuer_country'],
      },
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('VALIDATION_PASSED');
    expect(result.validationDecision).toBe('NOT_REQUESTED');
  });

  test('maps the v3.2 Worker response into the OCC extended field schema', () => {
    const result = mapWorkerExtraction({
      api_version: '3.2.0',
      success: true,
      message: 'Extraction completed',
      extraction: {
        status: 'SUCCESS',
        provider: 'google-gemini',
        model: 'test-model',
        document_type: 'INSURANCE_CERTIFICATE',
        is_document: true,
        is_expected_document_type: true,
        is_aviation_document: true,
        confidence: 0.96,
        language: 'en',
        freeform_description: 'Aviation insurance certificate',
        visual_observations: ['Embossed insurer seal visible'],
        unreadable_or_uncertain: ['Small-print exclusion is unclear'],
        raw_text: 'INSURANCE POLICY POL-123',
        structured_data: {
          operator_name: 'Example Air Ltd',
          policy_number: 'POL-123',
          insurer_name: 'Example Underwriters',
          coverage_limit: '10000000',
          coverage_currency: 'USD',
          country: 'NG',
          dangerous_goods_classes: ['2.1', '3'],
          additional_fields: [],
          repeated_records: [],
          table_data: [],
        },
        visual_alterations_detected: false,
      },
    });
    expect(result.succeeded).toBe(true);
    expect(result.fields?.document_category).toBe('INSURANCE_CERTIFICATE');
    expect(result.fields?.document_number).toBe('POL-123');
    expect(result.fields?.additional_fields?.insurer_name).toBe('Example Underwriters');
    expect(result.fields?.additional_fields?.coverage_currency).toBe('USD');
    expect(result.fields?.additional_fields?.dangerous_goods_classes).toBe('["2.1","3"]');
    expect(result.isDocument).toBe(true);
    expect(result.isExpectedDocumentType).toBe(true);
    expect(result.isAviationDocument).toBe(true);
    expect(result.extractedLanguage).toBe('en');
    expect(result.freeformDescription).toBe('Aviation insurance certificate');
    expect(result.visualObservations).toEqual(['Embossed insurer seal visible']);
    expect(result.unreadableOrUncertain).toEqual(['Small-print exclusion is unclear']);
    expect(result.workerApiVersion).toBe('3.2.0');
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

  test('routes a future issue date to review instead of passing it', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ issue_date: '2099-01-01', expiry_date: '2100-01-01' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.reasons.join(' ')).toContain('issue date is in the future');
  });

  test('routes a not-yet-effective credential to review', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ issue_date: '2024-01-01', valid_from: '2099-01-01', expiry_date: '2100-01-01' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.reasons.join(' ')).toContain('has not started yet');
  });

  test('routes internally inconsistent validity dates to review', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ issue_date: '2024-01-01', valid_from: '2029-01-01', expiry_date: '2028-12-31' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.reasons.join(' ')).toContain('occurs after its expiry date');
  });

  test('routes impossible calendar dates to review', () => {
    const result = runDeterministicValidation({
      extraction: extraction({ issue_date: '2024-02-30' }),
      declaredDocType: 'PILOT_LICENCE',
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe('REVIEW_REQUIRED');
    expect(result.reasons.join(' ')).toContain('valid ISO calendar date');
  });
});
