export type OperatorRole =
  | 'ORG_OWNER'
  | 'ADMIN'
  | 'OPS_MANAGER'
  | 'COMPLIANCE_OFFICER'
  | 'FINANCE_OFFICER'
  | 'READ_ONLY';

export type Permission =
  | 'VIEW_ORGANISATION'
  | 'EDIT_ORGANISATION'
  | 'MANAGE_MEMBERS'
  | 'SUBMIT_DOCUMENTS'
  | 'MANAGE_BASES'
  | 'MANAGE_FLEET'
  | 'SUBMIT_MAINTENANCE'
  | 'MANAGE_PERSONNEL'
  | 'DISPUTE_INTEGRITY'
  | 'SUBMIT_KYC'
  | 'APPLY_FINANCIAL_ACCOUNT'
  | 'EDIT_PAYOUT_DESTINATION'
  | 'SUBMIT_QUOTE'
  | 'ACKNOWLEDGE_MISSION'
  | 'SUBMIT_MISSION_EVIDENCE'
  | 'REQUEST_WITHDRAWAL'
  | 'APPROVE_WITHDRAWAL'
  | 'CANCEL_WITHDRAWAL'
  | 'MANAGE_WEBHOOKS'
  | 'REQUEST_CLOSURE';

export type DocumentScope = 'operator' | 'fleet' | 'mission' | 'autofleet';

export type StakeholderType = 'operator' | 'pilot' | 'fleet' | 'mission';

export type DocumentStatus =
  | 'PENDING'
  | 'UPLOAD_PENDING'
  | 'PROCESSING'
  | 'EXTRACTED'
  | 'VALIDATION_PENDING'
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'REVIEW_REQUIRED'
  | 'VALIDATION_PASSED'
  | 'ACCEPTED'
  | 'VERIFIED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'SUPERSEDED'
  | 'REQUIRES_RESUBMISSION'
  | 'PROCESSING_FAILED';

export type ValidationDecision =
  | 'CONSISTENT_WITH_SUBMITTED_DETAILS'
  | 'MISMATCH_FOUND'
  | 'REJECTED_INVALID_DOCUMENT'
  | 'REVIEW_REQUIRED'
  | 'NOT_REQUESTED';

export type AuthenticityStatus =
  | 'NOT_INDEPENDENTLY_VERIFIED'
  | 'MANUALLY_REVIEWED'
  | 'REGULATORY_AUTHORITY_VERIFIED';

export type PersistenceStatus = 'PERSISTED' | 'PARTIAL' | 'FAILED';

export type ExtractionStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type BaseStatus =
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'VERIFIED'
  | 'REJECTED'
  | 'SUSPENDED';

export type AircraftAuthStatus =
  | 'PENDING'
  | 'SUBMITTED'
  | 'VERIFIED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'SUSPENDED';

export type MaintenanceStatus =
  | 'UNKNOWN'
  | 'DUE_INSPECTION'
  | 'AOG_DEFECT'
  | 'PENDING_RELEASE'
  | 'MAINTENANCE_READY';

export type KycStatus =
  | 'NOT_STARTED'
  | 'DRAFT'
  | 'SUBMITTED'
  | 'PROVIDER_REVIEW'
  | 'ADDITIONAL_INFORMATION_REQUIRED'
  | 'RESUBMITTED'
  | 'VERIFIED'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'WITHDRAWN';

export type DvaAppStatus =
  | 'BLOCKED_KYC'
  | 'READY_FOR_SUBMISSION'
  | 'SUBMITTED'
  | 'PROVIDER_REVIEW'
  | 'ADDITIONAL_INFORMATION_REQUIRED'
  | 'APPROVED'
  | 'REJECTED'
  | 'ISSUED'
  | 'ACTIVE'
  | 'RESTRICTED'
  | 'SUSPENDED'
  | 'CLOSED'
  | 'FAILED';

export type PayoutDestStatus =
  | 'UNVERIFIED'
  | 'VERIFICATION_PENDING'
  | 'VERIFIED'
  | 'REJECTED'
  | 'SUSPENDED';

export type MissionOfferStatus =
  | 'OPEN'
  | 'QUOTED'
  | 'AWAITING_OPERATOR_RESPONSE'
  | 'ACCEPTED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'CONCLUDED';

export type PivotRecoveryState =
  | 'NORMAL'
  | 'AT_RISK'
  | 'UNDER_REVIEW'
  | 'RECOVERY_REQUESTED'
  | 'REPLACEMENT_IN_PROGRESS'
  | 'REPLACED'
  | 'HOLD_AND_VERIFY'
  | 'CLOSED';

export type HeartbeatStatus =
  | 'NOT_READY'
  | 'PREPARING'
  | 'HOT_READY'
  | 'DELAYED'
  | 'UNAVAILABLE'
  | 'COMPLETED';

export type EvidenceStatus =
  | 'NOT_SUBMITTED'
  | 'PROCESSING'
  | 'REVIEW_REQUIRED'
  | 'VALIDATION_PASSED'
  | 'SUBMITTED'
  | 'UNDER_REVIEW'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'PROCESSING_FAILED';

export type MissionPayoutStatus =
  | 'NOT_DUE'
  | 'SCHEDULED'
  | 'FUNDING_PENDING'
  | 'READY_FOR_PROCESSING'
  | 'PROCESSING'
  | 'SUBMITTED_TO_PROVIDER'
  | 'SETTLEMENT_PENDING'
  | 'SETTLED'
  | 'FAILED'
  | 'RECONCILIATION_REQUIRED';

export type WithdrawalStatus =
  | 'REQUESTED'
  | 'VALIDATING'
  | 'RESERVED'
  | 'APPROVED'
  | 'SUBMITTED'
  | 'PROCESSING'
  | 'SETTLED'
  | 'REJECTED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNKNOWN_PROVIDER_OUTCOME'
  | 'RECONCILIATION_REQUIRED'
  | 'REVERSED';

export type AccountStanding =
  | 'ONBOARDING'
  | 'ACTIVE'
  | 'RESTRICTED'
  | 'SUSPENDED'
  | 'CLOSED';

export type ClosureStatus =
  | 'NONE'
  | 'REQUESTED'
  | 'UNDER_REVIEW'
  | 'PENDING_ACTIVE_MISSIONS'
  | 'PENDING_FINANCIAL_CLOSURE'
  | 'PENDING_COMPLIANCE'
  | 'APPROVED'
  | 'CLOSED'
  | 'REJECTED';

export interface MasterEnvelope<T> {
  success: boolean;
  data: T;
  meta: {
    request_id: string;
    timestamp: string;
  };
}

export interface ResourceControls<T> {
  resource_id: string;
  status: string;
  permitted_actions: string[];
  required_actions: string[];
  restriction: string | null;
  operator_actionable_reason: string | null;
  deadline: string | null;
  last_updated_at: string;
  data: T;
}

export interface AccessCodeRecord {
  id: string;
  code: string;
  operator_category: 'AIRCRAFT_OPERATOR';
  status: 'ISSUED' | 'REDEEMED' | 'EXPIRED' | 'REVOKED';
  intended_email: string | null;
  intended_operator_name: string;
  issuing_authority_ref: string;
  broker_id: string | null;
  expires_at: string;
  redeemed_at: string | null;
  redeemed_by_email: string | null;
  organisation_id: string | null;
  orm_operator_id?: string | null;
  source?: 'CONTROL_DESK' | 'SUPABASE_OPERATOR_ACCESS_CODES';
  external_row_id?: string | null;
}

export interface OperatorUser {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  phone: string;
  password_hash: string;
  password_configured?: boolean;
  onboarding_email?: string | null;
  auth_source?: 'ACCESS_CODE' | 'PASSWORD' | 'BOOTSTRAP' | 'INVITE';
  email_verified: boolean;
  email_verify_token: string | null;
  password_reset_token: string | null;
  mfa_enabled: boolean;
  account_status?: string;
  is_platform_admin?: boolean;
  created_at: string;
}

export interface ActiveSessionRecord {
  sid: string;
  user_id: string;
  organisation_id: string;
  user_agent: string;
  created_at: string;
  expires_at: string;
  revoked: boolean;
}

export interface OrganisationMembership {
  id: string;
  organisation_id: string;
  user_id: string;
  role: OperatorRole;
  status: 'ACTIVE' | 'INVITED' | 'SUSPENDED' | 'REVOKED';
  invited_by: string | null;
  created_at: string;
}

export interface OperatingRegionAirport {
  icao_code: string;
  iata_code?: string | null;
  airport_name: string;
  city?: string | null;
  country?: string | null;
}

export interface RouteClassification {
  jurisdiction_type: 'DOMESTIC' | 'INTERNATIONAL' | 'UNKNOWN';
  permit_required: boolean;
  permit_deadline_hours: number;
  detected_countries_count: number;
  sovereign_countries: string[];
}

export interface OrganisationProfile {
  id: string;
  uuid: string;
  orm_operator_id?: string | null;
  legal_name: string;
  trading_name: string;
  registration_number: string;
  incorporation_country: string;
  registered_address: string;
  operational_address: string;
  business_email: string;
  business_phone: string;
  website: string;
  aoc_number: string;
  operating_jurisdictions: string[];
  operating_regions?: OperatingRegionAirport[];
  authorised_representatives: string[];
  beneficial_owners_summary: string;
  standing: AccountStanding;
  onboarded_by_broker_id: string | null;
  earned_broker_attribution_id: string | null;
  broker_attribution_status: 'NOT_REFERRED' | 'PENDING_QUALIFICATION' | 'QUALIFIED' | 'DISPUTED';
  broker_commission_status: 'NOT_APPLICABLE' | 'NOT_ENTITLED' | 'PENDING_COMMERCIAL_APPROVAL' | 'AUTHORISED';
  closure_status: ClosureStatus;
  closure_reason: string | null;
  closure_requested_effective_date: string | null;
  closure_blockers: string[];
  updated_at: string;
}

export interface DocumentRequirement {
  id: string;
  scope: 'operator' | 'pilot' | 'fleet' | 'mission';
  document_type: string;
  doc_type: string;
  mandatory: boolean;
  requirement_level: 'MANDATORY' | 'CONDITIONAL' | 'OPTIONAL';
  applies_to: 'OPERATOR' | 'PILOT' | 'AIRCRAFT' | 'BASE' | 'MISSION';
  validity_required: boolean;
  expiry_required: boolean;
  minimum_validation_score: number;
  requires_independent_verification: boolean;
  requires_aviation_document?: boolean;
  required_fields?: string[];
  active: boolean;
  reusable_for_missions?: boolean;
  applicable_roles?: string[];
  description: string;
}

export interface ExtractedDocumentFields {
  document_category: string | null;
  holder_or_company_name: string | null;
  document_number: string | null;
  aircraft_registration: string | null;
  aircraft_serial_number?: string | null;
  issuing_authority: string | null;
  issuer_country: string | null;
  issue_date: string | null;
  expiry_date: string | null;
  valid_from?: string | null;
  valid_until?: string | null;
  next_inspection_due?: string | null;
  policy_number?: string | null;
  coverage_limit?: string | null;
  operational_approvals?: string[] | null;
  approval_scope?: string | null;
  licence_category?: string | null;
  medical_class?: string | null;
  type_rating?: string | null;
  permit_jurisdictions?: string[] | null;
  flight_reference?: string | null;
  departure_airport?: string | null;
  arrival_airport?: string | null;
  filing_status?: string | null;
  crew_member_names?: string[] | null;
  crew_roles?: string[] | null;
  signatory_name?: string | null;
  maintenance_action?: string | null;
  readability: 'CLEAR' | 'PARTIAL' | 'ILLEGIBLE';
  visual_alterations_detected: boolean;
  visible_summary: string;
  additional_fields?: Record<string, string | null>;
}

export interface DocumentIntelligenceEvent {
  event_id: string;
  request_id: string;
  idempotency_key: string | null;
  scope: DocumentScope;
  stakeholder_type: StakeholderType;
  stakeholder_id: string;
  operator_id: string;
  fleet_id: string | null;
  mission_id: string | null;
  workflow: string;
  declared_doc_type: string;
  original_filename: string;
  mime_type: string;
  file_size: number;
  r2_storage_key: string;
  extraction_provider: string;
  extraction_model: string;
  extraction_status: ExtractionStatus;
  extracted_doc_type: string | null;
  is_document?: boolean | null;
  is_expected_document_type?: boolean | null;
  is_aviation_document?: boolean | null;
  extracted_language?: string | null;
  freeform_description?: string | null;
  visual_observations?: string[];
  unreadable_or_uncertain?: string[];
  entered_details?: Record<string, unknown>;
  validation_context?: Record<string, unknown>;
  verification_result?: Record<string, unknown>;
  raw_api_response?: Record<string, unknown> | null;
  structured_extraction: ExtractedDocumentFields | null;
  raw_ocr_text: string | null; // Internal only — stripped from standard operator API responses
  extraction_confidence: number;
  validation_decision: ValidationDecision;
  field_matches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'>;
  validation_reasons: string[];
  authenticity_status: AuthenticityStatus;
  persistence_status: PersistenceStatus;
  target_record_id: string | null;
  created_at: string;
}

export interface DocumentIntelligenceSummaryPublic {
  event_id: string;
  extraction_status: ExtractionStatus;
  extracted_doc_type: string | null;
  structured_extraction: ExtractedDocumentFields | null;
  extraction_confidence: number;
  validation_decision: ValidationDecision;
  field_matches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'>;
  validation_reasons: string[];
  authenticity_status: AuthenticityStatus;
  persistence_status: PersistenceStatus;
  r2_storage_key: string;
  signed_view_path?: string;
  created_at: string;
}

export interface DocumentVersion {
  version: number;
  file_reference: string;
  file_name: string;
  mime_type?: string;
  file_size?: number;
  submitted_at: string;
  submitted_by: string;
  status: DocumentStatus;
  reviewer_decision_reason: string | null;
  reviewed_at: string | null;
  document_intelligence_event_id?: string | null;
  validation_decision?: ValidationDecision | null;
  authenticity_status?: AuthenticityStatus;
}

export interface OperatorDocument {
  id: string;
  organisation_id: string;
  scope: 'operator' | 'fleet';
  stakeholder_type: 'operator' | 'fleet';
  stakeholder_id: string;
  document_type:
    | 'AIR_OPERATOR_CERTIFICATE'
    | 'OPERATIONS_SPECIFICATIONS'
    | 'INSURANCE_CERTIFICATE'
    | 'CERTIFICATE_OF_AIRWORTHINESS'
    | 'AIRCRAFT_REGISTRATION_CERT'
    | 'RADIO_LICENCE'
    | 'MAINTENANCE_RELEASE'
    | 'AIRCRAFT_MEL'
    | 'LATEST_MAINTENANCE_LOG'
    | 'DEFERRED_DEFECT_REGISTER'
    | 'NOISE_CERTIFICATE'
    | 'DANGEROUS_GOODS_APPROVAL';
  title: string;
  issuing_authority: string;
  issuer_country: string;
  document_number: string;
  issued_at: string;
  expires_at: string;
  aircraft_id: string | null;
  aircraft_uuid?: string | null;
  status: DocumentStatus;
  authenticity_status: AuthenticityStatus;
  current_version: number;
  rejection_reason: string | null;
  latest_event_id?: string | null;
  latest_intelligence?: DocumentIntelligenceSummaryPublic | null;
  versions: DocumentVersion[];
  updated_at: string;
}

export interface CrewDocument {
  id: string;
  organisation_id: string;
  scope: 'operator';
  stakeholder_type: 'pilot';
  stakeholder_id: string;
  document_type:
    | 'PILOT_LICENCE'
    | 'MEDICAL_CERTIFICATE'
    | 'TYPE_RATING_ENDORSEMENT'
    | 'LINE_PROFICIENCY_CHECK'
    | 'DANGEROUS_GOODS_TRAINING'
    | 'CREW_GOVERNMENT_ID'
    | 'ENGINEER_LICENCE';
  title: string;
  issuing_authority: string;
  document_number: string;
  issued_at: string;
  expires_at: string;
  status: DocumentStatus;
  authenticity_status: AuthenticityStatus;
  current_version: number;
  rejection_reason: string | null;
  latest_event_id: string | null;
  latest_intelligence: DocumentIntelligenceSummaryPublic | null;
  versions: DocumentVersion[];
  updated_at: string;
}

export interface DocumentExpirationRecord {
  id: string;
  organisation_id: string;
  scope: DocumentScope;
  stakeholder_type: StakeholderType;
  stakeholder_id: string;
  document_id: string;
  document_type: string;
  title: string;
  expires_at: string;
  days_remaining: number;
  alert_tier: 'EXPIRED' | 'WITHIN_24H' | 'WITHIN_7D' | 'WITHIN_30D' | 'VALID';
  status: 'ACTIVE' | 'EXPIRING_SOON' | 'EXPIRED' | 'SUPERSEDED';
  last_checked_at: string;
}

export interface OperatorAircraftAuthorization {
  id: string;
  operator_id: string;
  aircraft_uuid: string;
  aircraft_id: string;
  registration: string;
  authority_type: 'OWNED' | 'DRY_LEASE' | 'ACMI_MANAGED';
  status: 'ACTIVE' | 'PENDING' | 'SUSPENDED' | 'REVOKED' | 'EXPIRED';
  valid_from: string;
  valid_until: string;
  revoked_at: string | null;
}

export interface OperatingBase {
  id: string;
  organisation_id: string;
  airport_icao: string;
  airport_iata: string;
  airport_name: string;
  country: string;
  jurisdiction: string;
  base_type: 'PRIMARY' | 'SECONDARY' | 'TECH_STOP';
  operational_contact: {
    name: string;
    email: string;
    phone: string;
  };
  effective_from: string;
  status: BaseStatus;
  documents: string[];
  rejection_reason: string | null;
  updated_at: string;
}

export interface AircraftRecord {
  id: string;
  uuid: string;
  orm_fleet_aircraft_id?: string;
  orm_operator_id?: string;
  organisation_id: string;
  registration: string;
  manufacturer: string;
  model: string;
  aircraft_category: 'ULTRA' | 'HEAVY' | 'SUPER_MIDSIZE' | 'AIRLINER' | 'LIGHT' | 'MIDSIZE' | 'TURBOPROP';
  manufacturing_year: number;
  serial_number: string;
  passenger_capacity: number;
  ownership_type: 'OWNED' | 'DRY_LEASE' | 'ACMI_MANAGED';
  home_base_id: string;
  home_base_icao: string;
  authorisation_status: AircraftAuthStatus;
  authorisation_reason: string | null;
  maintenance_status: MaintenanceStatus;
  maintenance_release_ref: string | null;
  next_inspection_due: string;
  reported_defects: string | null;
  documents: string[];
  updated_at: string;
}

export interface PersonnelRecord {
  id: string;
  organisation_id: string;
  submitted_by?: string;
  full_name: string;
  role: 'PIC_CAPTAIN' | 'FIRST_OFFICER' | 'DISPATCHER' | 'CERTIFYING_ENGINEER' | 'CABIN_SAFETY';
  licence_number: string | null;
  issuing_authority: string | null;
  qualifications: string[];
  medical_valid_until: string | null;
  status: 'SUBMITTED' | 'VERIFIED' | 'EXPIRED' | 'SUSPENDED';
  credential_readiness?: 'READY' | 'PENDING_REVIEW' | 'ACTION_REQUIRED' | 'NOT_ASSESSED';
  credential_summary?: string;
  crew_documents?: CrewDocument[];
  documents: string[];
  updated_at: string;
}

export interface IntegrityEvent {
  id: string;
  organisation_id: string;
  event_type:
    | 'MISSION_COMMITMENT_ACCEPTED'
    | 'MISSION_EXECUTED'
    | 'DOCUMENT_DISCREPANCY'
    | 'CORRECTIVE_ACTION_COMPLETED'
    | 'COMPLIANCE_RESTRICTION';
  summary: string;
  recorded_at: string;
  evidence_ref: string;
}

export interface IntegrityDispute {
  id: string;
  organisation_id: string;
  integrity_event_id: string;
  reason: string;
  evidence_references: string[];
  status: 'UNDER_REVIEW' | 'UPHELD' | 'DISMISSED';
  submitted_by: string;
  submitted_at: string;
}

export interface KycParty {
  id: string;
  party_type: 'DIRECTOR' | 'BENEFICIAL_OWNER' | 'AUTHORISED_REPRESENTATIVE' | 'SIGNATORY';
  full_name: string;
  date_of_birth: string;
  nationality_code: string;
  residence_country_code: string;
  ownership_percentage: number;
  control_basis: string;
}

export interface KycApplication {
  id: string;
  organisation_id: string;
  provider_code: string;
  provider_name: string;
  status: KycStatus;
  jurisdiction_code: string;
  legal_entity_name: string;
  registration_number: string;
  application_purpose: string;
  parties: KycParty[];
  source_of_funds: string;
  evidence_refs: string[];
  provider_reference: string | null;
  additional_info_request: string | null;
  rejection_reason: string | null;
  submitted_at: string | null;
  decided_at: string | null;
  expires_at: string | null;
  updated_at: string;
}

export interface FinancialProduct {
  product_id: string;
  financial_provider_id: string;
  provider_code: string;
  provider_name: string;
  account_kind: 'VIRTUAL_BANK_ACCOUNT' | 'FIAT_WALLET' | 'STABLECOIN_WALLET';
  currency_code: string;
  network: string;
  supported_jurisdictions: string[];
}

export interface FinancialAccountApplication {
  id: string;
  organisation_id: string;
  kyc_application_id: string;
  financial_provider_id: string;
  provider_code: string;
  provider_name: string;
  account_kind: 'VIRTUAL_BANK_ACCOUNT' | 'FIAT_WALLET' | 'STABLECOIN_WALLET';
  currency_code: string;
  network: string;
  status: DvaAppStatus;
  external_provider_ref: string | null;
  issued_account_number_masked: string | null;
  issued_bank_or_network: string | null;
  issued_at: string | null;
  rejection_reason: string | null;
  updated_at: string;
}

export interface PayoutDestination {
  id: string;
  organisation_id: string;
  destination_type: 'VIRTUAL_BANK_ACCOUNT' | 'BANK_ACCOUNT' | 'FIAT_WALLET' | 'STABLECOIN_WALLET';
  label: string;
  provider_code: string;
  currency: string;
  asset: string;
  network: string | null;
  account_identifier_masked: string;
  beneficiary_name: string;
  status: PayoutDestStatus;
  rejection_reason: string | null;
  verified_at: string | null;
  updated_at: string;
}

export interface MissionQuote {
  version: number;
  currency: string;
  quoted_amount: string;
  aircraft_id: string;
  estimated_availability_at: string;
  valid_until: string;
  notes: string;
  submitted_by: string;
  submitted_at: string;
}

export interface MissionEvidenceItem {
  id: string;
  mission_reference: string;
  organisation_id: string;
  evidence_type:
    | 'AIRCRAFT_READY'
    | 'CREW_MANIFEST'
    | 'FLIGHT_PLAN_FILING'
    | 'OVERFLIGHT_PERMIT'
    | 'LANDING_PERMIT'
    | 'SLOT_CONFIRMATION'
    | 'GROUND_HANDLING_CONFIRMATION'
    | 'FUEL_RELEASE'
    | 'PASSENGER_MANIFEST'
    | 'LOADSHEET'
    | 'WHEELS_UP_LOG'
    | 'POST_FLIGHT_TECH_LOG';
  file_reference: string;
  file_name: string;
  aircraft_id: string | null;
  version: number;
  status: EvidenceStatus;
  reviewer_note: string | null;
  submitted_by: string;
  captured_at: string;
  notes: string;
  document_intelligence_event_id?: string | null;
  latest_intelligence?: DocumentIntelligenceSummaryPublic | null;
}

export interface MissionReusableDocument {
  document_type: string;
  source_scope: 'operator' | 'fleet';
  source_document_id: string;
  title: string;
  document_number: string;
  expires_at: string;
  status: string;
  reused_without_reupload: boolean;
}

export interface MissionEngagement {
  id: string;
  organisation_id: string;
  mission_reference: string;
  departure_airport: string;
  departure_airport_name?: string;
  arrival_airport: string;
  arrival_airport_name?: string;
  route_classification?: RouteClassification;
  aircraft_category: string;
  passenger_count: number;
  departure_date: string;
  operating_window_start: string;
  operating_window_end: string;
  required_capability: string;
  disclosed_commercial_amount: string;
  currency: string;
  response_deadline: string;
  status: MissionOfferStatus;
  assigned_aircraft_id: string | null;
  assigned_aircraft_uuid?: string | null;
  availability_confirmed: boolean;
  commitment_confirmed: boolean;
  latest_heartbeat: {
    operational_status: HeartbeatStatus;
    location_reference: string;
    reported_at: string;
  } | null;
  execution_events: Array<{
    id: string;
    event_type: string;
    location_reference: string;
    occurred_at: string;
    notes: string;
  }>;
  quotes: MissionQuote[];
  acknowledgement_decision: 'ACCEPT' | 'DECLINE' | null;
  acknowledgement_at: string | null;
  decline_reason_code: string | null;
  pivot_recovery_state: PivotRecoveryState;
  pivot_operator_notice: string | null;
  pivot_response_deadline: string | null;
  recovery_requests: Array<{
    recovery_request_id: string;
    prompt: string;
    deadline: string;
    response: string | null;
    reason: string | null;
    responded_at: string | null;
  }>;
  incidents: Array<{
    id: string;
    incident_type: string;
    severity: string;
    reason: string;
    occurred_at: string;
  }>;
  evidence: MissionEvidenceItem[];
  reusable_compliance_docs?: MissionReusableDocument[];
  activity_log: Array<{ id: string; timestamp: string; event: string; actor: string }>;
  updated_at: string;
}

export interface MissionPayoutRecord {
  id: string;
  organisation_id: string;
  mission_id: string;
  mission_reference: string;
  currency: string;
  gross_amount: string;
  deductions_amount: string;
  payable_amount: string;
  payout_type: 'MISSION_PAYOUT';
  status: MissionPayoutStatus;
  provider_reference: string | null;
  events: Array<{ timestamp: string; status: string; note: string }>;
  settled_at: string | null;
  updated_at: string;
}

export interface WithdrawalRequest {
  id: string;
  organisation_id: string;
  destination_id: string;
  amount: string;
  currency: string;
  description: string;
  idempotency_key: string;
  status: WithdrawalStatus;
  requested_by: string;
  approved_by: string | null;
  provider_reference: string | null;
  failure_reason: string | null;
  reconciliation_note: string | null;
  events: Array<{ timestamp: string; status: string; note: string }>;
  created_at: string;
  updated_at: string;
}

export interface LedgerEntry {
  id: string;
  organisation_id: string;
  currency: string;
  entry_type:
    | 'MISSION_PAYOUT_CREDIT'
    | 'WITHDRAWAL_RESERVATION'
    | 'WITHDRAWAL_RELEASE'
    | 'WITHDRAWAL_SETTLEMENT_DEBIT';
  reference_id: string;
  amount: string;
  direction: 'CREDIT' | 'DEBIT' | 'HOLD';
  description: string;
  created_at: string;
}

export interface OperatorNotification {
  id: string;
  organisation_id: string;
  category: 'AVIATION' | 'OFIC' | 'DVA' | 'MISSION' | 'PIVOT' | 'FINANCE' | 'SECURITY';
  title: string;
  summary: string;
  resource_ref: string;
  action_required: string | null;
  read: boolean;
  created_at: string;
}

export interface OperatorWebhook {
  id: string;
  organisation_id: string;
  url: string;
  events: string[];
  active: boolean;
  signing_secret_masked: string;
  created_at: string;
}

export interface AuditEvent {
  id: string;
  request_id: string;
  correlation_id: string;
  actor_id: string;
  actor_role: OperatorRole | 'SYSTEM_PROVIDER' | 'ICC_DESK' | 'strategic_lead' | 'architect' | 'treasury' | 'operations_admin' | 'compliance_admin' | 'mission_control_admin' | 'support_admin' | 'finance_operations';
  organisation_id: string;
  resource_id: string;
  event_type: string;
  previous_state: string;
  resulting_state: string;
  outcome: 'SUCCESS' | 'DENIED' | 'FAILED';
  failure_reason: string | null;
  timestamp: string;
}

export interface RestrictionItem {
  id: string;
  code: string;
  domain: 'AVIATION' | 'FLEET' | 'MAINTENANCE' | 'OFIC' | 'DVA' | 'INTEGRITY';
  severity: 'WARNING' | 'BLOCKING';
  title: string;
  reason: string;
  required_action: string;
  affected_resource_id: string;
}

export interface InternalOnlyContext {
  orm_internal_candidate_pool: string[];
  orm_ranking_score_internal: number;
  orm_rotation_sequence_index: number;
  pivot_replacement_candidate_ids: string[];
  oii_internal_formula_weights: { on_time: number; doc_accuracy: number; incidents: number };
  internal_oii_band_raw: number;
  internal_aml_notes: string;
  internal_finance_desk_queue_priority: string;
}
