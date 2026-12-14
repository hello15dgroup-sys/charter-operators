import { describe, expect, test } from "bun:test";
import {
  mapWorkerExtraction,
  runDeterministicValidation,
} from "./documentIntelligence.ts";

const requirement = {
  id: "req_op_aoc",
  scope: "operator",
  document_type: "AIR_OPERATOR_CERTIFICATE",
  doc_type: "AIR_OPERATOR_CERTIFICATE",
  mandatory: true,
  requirement_level: "MANDATORY",
  applies_to: "OPERATOR",
  validity_required: true,
  expiry_required: true,
  minimum_validation_score: 0.72,
  requires_independent_verification: true,
  requires_aviation_document: true,
  required_fields: [
    "holder_or_company_name",
    "document_number",
    "issuing_authority",
    "issuer_country",
    "issue_date",
    "expiry_date",
  ],
  active: true,
  description: "Test-only requirement",
};

function extracted(overrides = {}) {
  return {
    succeeded: true,
    confidence: 0.98,
    isDocument: true,
    isAviationDocument: true,
    provider: "15d-document-intelligence-api",
    model: "test-model",
    rawTextSnippet: "AIR OPERATOR CERTIFICATE AOC-123",
    errorMessage: null,
    fields: {
      document_category: "AIR_OPERATOR_CERTIFICATE",
      holder_or_company_name: "Example Air Ltd",
      document_number: "AOC-123",
      aircraft_registration: null,
      issuing_authority: "Civil Aviation Authority",
      issuer_country: "NG",
      issue_date: "2024-01-01",
      expiry_date: "2099-12-31",
      readability: "CLEAR",
      visual_alterations_detected: false,
      visible_summary: "AOC",
      additional_fields: {},
      ...overrides,
    },
  };
}

describe("OCC Document Intelligence server-side evidence gate", () => {
  test("does not pass a document when no exact scope/type requirement exists", () => {
    const result = runDeterministicValidation({
      extraction: extracted(),
      declaredDocType: "AIR_OPERATOR_CERTIFICATE",
      requirement: null,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe("REVIEW_REQUIRED");
    expect(result.validationDecision).toBe("REVIEW_REQUIRED");
  });

  test("rejects a document classified as a different canonical type", () => {
    const result = runDeterministicValidation({
      extraction: extracted({ document_category: "INSURANCE_CERTIFICATE" }),
      declaredDocType: "AIR_OPERATOR_CERTIFICATE",
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe("REJECTED");
    expect(result.validationDecision).toBe("REJECTED_INVALID_DOCUMENT");
  });

  test("does not substitute user-entered expiry for a date absent from the document", () => {
    const result = runDeterministicValidation({
      extraction: extracted({ expiry_date: null }),
      declaredDocType: "AIR_OPERATOR_CERTIFICATE",
      requirement,
      submittedMetadata: { expires_at: "2099-12-31" },
    });
    expect(result.documentStatus).toBe("REVIEW_REQUIRED");
    expect(result.validationDecision).toBe("REVIEW_REQUIRED");
    expect(result.resolvedExpiresAt).toBe("");
  });

  test("requires the document itself to supply all required evidence fields", () => {
    const result = runDeterministicValidation({
      extraction: extracted({ document_number: null }),
      declaredDocType: "AIR_OPERATOR_CERTIFICATE",
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe("REVIEW_REQUIRED");
    expect(result.reasons.join(" ")).toContain("document_number");
  });

  test("passes extraction checks only when exact type and required fields are present", () => {
    const result = runDeterministicValidation({
      extraction: extracted(),
      declaredDocType: "AIR_OPERATOR_CERTIFICATE",
      requirement,
      submittedMetadata: {},
    });
    expect(result.documentStatus).toBe("VALIDATION_PASSED");
    expect(result.validationDecision).toBe("CONSISTENT_WITH_SUBMITTED_DETAILS");
    expect(result.resolvedIssuingAuthority).toBe("Civil Aviation Authority");
  });

  test("maps policy, issuer and coverage fields from the Worker schema", () => {
    const result = mapWorkerExtraction({
      success: true,
      message: "Extracted",
      extraction: {
        status: "SUCCESS",
        provider: "google-gemini",
        model: "test-model",
        document_type: "INSURANCE_CERTIFICATE",
        is_document: true,
        is_aviation_document: true,
        confidence: 0.95,
        raw_text: "INSURANCE POLICY",
        structured_data: {
          operator_name: "Example Air Ltd",
          policy_number: "POL-123",
          insurer_name: "Example Underwriters",
          coverage_limit: "10000000",
          coverage_currency: "USD",
          country: "NG",
          additional_fields: [],
          repeated_records: [],
          table_data: [],
        },
        visual_observations: [],
        unreadable_or_uncertain: [],
      },
    });
    expect(result.succeeded).toBe(true);
    expect(result.fields?.document_number).toBe("POL-123");
    expect(result.fields?.additional_fields?.insurer_name).toBe("Example Underwriters");
    expect(result.fields?.additional_fields?.coverage_limit).toBe("10000000");
  });
});
