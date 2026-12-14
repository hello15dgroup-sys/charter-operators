# OCC Document Intelligence Validation Matrix

**Applies to:** Airline Operator / OCC workflows  
**Server-side authority:** `charter-operators`  
**Extraction service:** Document Intelligence Worker (v3.2 contract target)

The matrix below lists the principal code-owned document requirements. Conditional requirements are evaluated only when the mission, aircraft, crew role, route or jurisdiction makes them applicable. The application uses `fleet` as its aircraft-document scope; the normalized ORM registry stores the equivalent scope as `AIRCRAFT`. The Worker extracts visible evidence; the OCC server resolves the applicable requirement and performs deterministic field checks. Neither model confidence nor a successful extraction proves authenticity, regulatory standing, or operational approval.

## Operator documents

| Document type | Requirement | Minimum score | Required extracted fields |
|---|---:|---:|---|
| `AIR_OPERATOR_CERTIFICATE` | Mandatory | 0.72 | Holder/company name, certificate number, issuing authority, issue date, expiry date |
| `OPERATIONS_SPECIFICATIONS` | Mandatory | 0.70 | Holder/company name, document number, issuing authority, operational approvals, issue date, expiry date |
| `INSURANCE_CERTIFICATE` | Mandatory | 0.72 | Holder/company name, policy number, issuing authority/insurer, coverage limit, issue date, expiry date |
| `DANGEROUS_GOODS_APPROVAL` | Conditional | 0.68 | Holder/company name, approval number, issuing authority, approval scope, issue date, expiry date |

## Pilot and technical personnel documents

| Document type | Requirement | Minimum score | Required extracted fields |
|---|---:|---:|---|
| `PILOT_LICENCE` | Mandatory | 0.72 | Holder name, licence number, issuing authority, licence category, issue date, expiry date |
| `MEDICAL_CERTIFICATE` | Mandatory | 0.72 | Holder name, certificate number, issuing authority, medical class, issue date, expiry date |
| `ENGINEER_LICENCE` | Mandatory | 0.72 | Holder name, licence number, issuing authority, licence category, issue date, expiry date |
| `TYPE_RATING_ENDORSEMENT` | Conditional | 0.70 | Holder name, endorsement number, issuing authority, aircraft type rating, issue date, expiry date |

## Fleet and aircraft documents

| Document type | Requirement | Minimum score | Required extracted fields |
|---|---:|---:|---|
| `AIRCRAFT_REGISTRATION_CERT` | Mandatory | 0.70 | Aircraft registration, manufacturer serial number, certificate number, issuing authority |
| `CERTIFICATE_OF_AIRWORTHINESS` | Mandatory | 0.72 | Aircraft registration, manufacturer serial number, certificate number, issuing authority, issue date, expiry date |
| `RADIO_LICENCE` | Mandatory | 0.70 | Aircraft registration, radio licence number, issuing authority, issue date, expiry date |
| `MAINTENANCE_RELEASE` | Mandatory | 0.70 | Aircraft registration, release/document number, certifying signatory, maintenance action, issue date, next inspection due / valid-until date |\n| `AIRCRAFT_MEL` | Mandatory | 0.74 | Aircraft registration, manufacturer serial number, document number, issuing authority, MEL revision, effective date / applicability |\n| `LATEST_MAINTENANCE_LOG` | Mandatory | 0.70 | Aircraft registration, log issue date, certifying/signatory identity, maintenance action, recorded defects and rectification status where present |\n| `DEFERRED_DEFECT_REGISTER` | Conditional | 0.70 | Aircraft registration, register issue date, deferred defect entries, MEL references and rectification limits where present |

## Mission documents

| Document type | Requirement | Minimum score | Required extracted fields |
|---|---:|---:|---|
| `CREW_MANIFEST` | Mandatory | 0.68 | Flight/mission reference, crew member names, aligned crew roles |
| `FLIGHT_PLAN_FILING` | Conditional | 0.65 | Flight reference, departure airport, arrival airport, filing status |
| `OVERFLIGHT_PERMIT` | Mandatory | 0.68 | Permit number, issuing authority, issuer country, covered jurisdictions, flight/mission reference, issue date or valid-from date |
| `POST_FLIGHT_TECH_LOG` | Conditional | 0.68 | Aircraft registration, log date, signatory, maintenance action |

## Validation rules

1. The upload must declare its scope and document type. The server must not infer a document type from the selected module.
2. Requirement resolution is exact by active requirement scope and canonical document type. No cross-scope fallback is permitted.
3. Required fields must be extracted from the uploaded evidence. Operator-entered metadata may be compared with extraction but must never be substituted for missing extracted values.
4. Identifiers and document numbers are compared by normalized exact equality, not substring containment.
5. Dates must be unambiguous valid calendar dates. Expiry/valid-until and next-inspection-due are distinct fields; the latter is relevant to maintenance releases.
6. A missing requirement, missing critical field, unreadable field, insufficient extraction confidence, or unavailable private evidence storage fails closed to review/processing failure.
7. A wrong document category is rejected. A readable document with missing or uncertain critical information is sent for review.
8. `VALIDATION_PASSED` means only that the configured extraction and deterministic field checks passed. `authenticity_status` remains `NOT_INDEPENDENTLY_VERIFIED` until independent evidence or authorised review supports a stronger status.
9. The Worker must not activate an operator, authorise an aircraft, approve a crew member, mark a mission ready, issue a dispatch release, or mutate ORM/Pivot/Strategic Authority state.

## Scope gaps to resolve before adding more requirements

The current OCC registry contains 16 active requirements across **operator, pilot, fleet, and mission** scopes. It does not currently define separate requirement scopes for passenger identity, operating bases, or finance/KYC evidence. Those must be added only with explicit module ownership, jurisdictional applicability, and required-field rules; they must not be silently treated as operator documents.
