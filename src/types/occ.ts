export type GlassMode = 'blue' | 'violet' | 'emerald' | 'amber' | 'crimson' | 'locked';

export type OperatorRole =
  | 'ORG_OWNER'
  | 'ADMIN'
  | 'OPS_MANAGER'
  | 'COMPLIANCE_OFFICER'
  | 'FINANCE_OFFICER'
  | 'READ_ONLY';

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

export interface SandboxPersona {
  user_id: string;
  full_name: string;
  email: string;
  role: OperatorRole;
  organisation_id: string;
  orm_operator_uuid?: string | null;
  orm_operator_code?: string | null;
  orm_identity_linked?: boolean;
  organisation_name: string;
  standing: string;
}

export interface MeResponse {
  user_id: string;
  operator_id: string;
  organisation_id: string;
  orm_operator_uuid?: string | null;
  orm_operator_code?: string | null;
  orm_identity_linked?: boolean;
  academy_required?: boolean;
  sle_required?: boolean;
  academy_status?: string | null;
  academic_score?: number | null;
  academy_completed_at?: string | null;
  organisation_name: string;
  email: string;
  onboarding_email?: string | null;
  password_configured?: boolean;
  full_name: string;
  email_verified: boolean;
  mfa_enabled: boolean;
  account_status: string;
  role: OperatorRole;
  permissions: string[];
  is_platform_admin?: boolean;
}

export interface AuthConfigResponse {
  needs_bootstrap: boolean;
  sandbox_enabled: boolean;
  mail_configured: boolean;
  gas_url_configured?: boolean;
  gas_secret_configured?: boolean;
  mfa_key_configured?: boolean;
  supabase_configured: boolean;
  supabase_connected: boolean;
  schema_ready: boolean;
  storage_ready: boolean;
}

export interface OperatingRegionAirport {
  icao_code: string;
  iata_code?: string | null;
  airport_name: string;
  city?: string | null;
  country?: string | null;
}

export interface AirportLookupItem {
  code: string;
  icao_code: string;
  iata_code: string | null;
  ident: string | null;
  gps_code: string | null;
  name: string;
  city: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
  type: string | null;
  label: string;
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
  uuid?: string;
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
  standing: string;
  onboarded_by_broker_id: string | null;
  earned_broker_attribution_id: string | null;
  broker_attribution_status: string;
  broker_commission_status: string;
  closure_status: string;
  closure_reason: string | null;
  closure_requested_effective_date: string | null;
  closure_blockers: string[];
  updated_at: string;
}

export interface RestrictionItem {
  id: string;
  code: string;
  domain: string;
  severity: 'WARNING' | 'BLOCKING';
  title: string;
  reason: string;
  required_action: string;
  affected_resource_id: string;
}

export interface OperatorNextStep {
  code: string;
  title: string;
  what_happened: string;
  what_it_means: string;
  what_to_do_next: string;
  action_label: string;
  permitted_action: string;
  target_tab: 'overview' | 'company' | 'compliance' | 'fleet' | 'missions' | 'finance' | 'activity';
  severity: 'ready' | 'processing' | 'attention' | 'restricted';
}

export interface OnboardingReadiness {
  operator_id: string;
  organisation_standing: string;
  onboarding_status: string;
  sections: {
    corporate_profile: string;
    documents: string;
    bases: string;
    fleet: string;
    maintenance: string;
    compliance: string;
  };
  aviation_compliance_status: string;
  financial_readiness_status: string;
  orm_eligible: boolean;
  orm_eligibility_status: string;
  orm_eligibility_note: string;
  next_step: OperatorNextStep;
  requirements: Record<string, boolean>;
  readiness_percentage: number;
  ready_aircraft_count: number;
  total_aircraft_count: number;
  oii_operator_summary: {
    integrity_status: string;
    integrity_band: string;
    score: number | null;
    last_evaluated_at: string;
    factors: Record<string, string>;
    appeal_available: boolean;
  };
  restrictions: RestrictionItem[];
}

export interface DocumentRequirement {
  id?: string;
  scope: 'operator' | 'pilot' | 'fleet' | 'mission';
  document_type: string;
  doc_type?: string;
  mandatory: boolean;
  requirement_level?: 'MANDATORY' | 'CONDITIONAL' | 'OPTIONAL';
  applies_to: string;
  validity_required: boolean;
  expiry_required?: boolean;
  minimum_validation_score?: number;
  requires_independent_verification?: boolean;
  requires_aviation_document?: boolean;
  required_fields?: string[];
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

export interface DocumentIntelligenceSummary {
  event_id: string;
  extraction_status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  extracted_doc_type: string | null;
  structured_extraction: ExtractedDocumentFields | null;
  extraction_confidence: number;
  validation_decision:
    | 'CONSISTENT_WITH_SUBMITTED_DETAILS'
    | 'MISMATCH_FOUND'
    | 'REJECTED_INVALID_DOCUMENT'
    | 'REVIEW_REQUIRED'
    | 'NOT_REQUESTED';
  field_matches: Record<string, 'MATCH' | 'MISMATCH' | 'UNVERIFIABLE'>;
  validation_reasons: string[];
  authenticity_status: 'NOT_INDEPENDENTLY_VERIFIED' | 'MANUALLY_REVIEWED' | 'REGULATORY_AUTHORITY_VERIFIED';
  persistence_status: 'PERSISTED' | 'PARTIAL' | 'FAILED';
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
  status: string;
  reviewer_decision_reason: string | null;
  reviewed_at: string | null;
  document_intelligence_event_id?: string | null;
  validation_decision?: string | null;
  authenticity_status?: string;
}

export interface OperatorDocument {
  id: string;
  organisation_id: string;
  scope: 'operator' | 'fleet';
  stakeholder_type: 'operator' | 'fleet';
  stakeholder_id: string;
  document_type: string;
  title: string;
  issuing_authority: string;
  issuer_country: string;
  document_number: string;
  issued_at: string;
  expires_at: string;
  aircraft_id: string | null;
  aircraft_uuid?: string | null;
  status: string;
  authenticity_status: string;
  current_version: number;
  rejection_reason: string | null;
  latest_event_id?: string | null;
  latest_intelligence?: DocumentIntelligenceSummary | null;
  versions: DocumentVersion[];
  updated_at: string;
}

export interface CrewDocument {
  id: string;
  organisation_id: string;
  scope: 'operator';
  stakeholder_type: 'pilot';
  stakeholder_id: string;
  document_type: string;
  title: string;
  issuing_authority: string;
  document_number: string;
  issued_at: string;
  expires_at: string;
  status: string;
  authenticity_status: string;
  current_version: number;
  rejection_reason: string | null;
  latest_event_id: string | null;
  latest_intelligence: DocumentIntelligenceSummary | null;
  versions: DocumentVersion[];
  updated_at: string;
}

export interface DocumentExpirationRecord {
  id: string;
  organisation_id: string;
  scope: string;
  stakeholder_type: string;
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

export interface OperatingBase {
  id: string;
  organisation_id: string;
  airport_icao: string;
  airport_iata: string;
  airport_name: string;
  country: string;
  jurisdiction: string;
  base_type: string;
  operational_contact: {
    name: string;
    email: string;
    phone: string;
  };
  effective_from: string;
  status: string;
  rejection_reason: string | null;
  updated_at: string;
}

export interface AircraftModelLookupItem {
  manufacturer: string;
  model: string;
  catalog_category: string | null;
  catalog_type: string | null;
  aircraft_category: string;
  max_passengers: number | null;
  range_nm: number | null;
  cruise_speed_ktas: number | null;
}

export interface AircraftModelLookupItem {
  manufacturer: string;
  model: string;
  catalog_category: string | null;
  catalog_type: string | null;
  aircraft_category: string;
  max_passengers: number | null;
  range_nm: number | null;
  cruise_speed_ktas: number | null;
}

export interface AircraftRecord {
  id: string;
  uuid?: string;
  organisation_id: string;
  registration: string;
  manufacturer: string;
  model: string;
  aircraft_category: string;
  manufacturing_year: number;
  serial_number: string;
  passenger_capacity: number;
  ownership_type: string;
  home_base_id: string;
  home_base_icao: string;
  authorisation_status: string;
  authorisation_reason: string | null;
  maintenance_status: string;
  maintenance_release_ref: string | null;
  next_inspection_due: string;
  reported_defects: string | null;
  updated_at: string;
}

export interface PersonnelRecord {
  id: string;
  full_name: string;
  role: string;
  licence_number: string;
  issuing_authority: string;
  qualifications: string[];
  medical_valid_until: string;
  status: string;
  credential_readiness?: 'READY' | 'PENDING_REVIEW' | 'ACTION_REQUIRED';
  credential_summary?: string;
  crew_documents?: CrewDocument[];
  updated_at: string;
}

export interface IntegrityEvent {
  id: string;
  organisation_id: string;
  event_type: string;
  summary: string;
  recorded_at: string;
  evidence_ref: string;
}

export interface IntegrityDispute {
  id: string;
  integrity_event_id: string;
  reason: string;
  status: string;
  submitted_at: string;
}

export interface KycParty {
  id: string;
  party_type: string;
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
  status: string;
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
  account_kind: string;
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
  account_kind: string;
  currency_code: string;
  network: string;
  status: string;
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
  destination_type: string;
  label: string;
  provider_code: string;
  currency: string;
  asset: string;
  network: string | null;
  account_identifier_masked: string;
  beneficiary_name: string;
  status: string;
  rejection_reason: string | null;
  verified_at: string | null;
  updated_at: string;
}


export interface MissionIntelligenceFinding {
  code: string;
  severity: 'INFO' | 'ATTENTION' | 'CRITICAL_REVIEW';
  title: string;
  message: string;
  action_required: string | null;
  evidence_refs: string[];
}

export interface MissionIntelligenceAssessment {
  assessment_id: string;
  assessment_status: 'INFORMATION' | 'ATTENTION' | 'CRITICAL_REVIEW' | 'DATA_INCOMPLETE';
  assessed_at: string;
  mission_reference: string;
  aircraft: { id: string; registration: string; model: string };
  route: Record<string, unknown>;
  weather: Record<string, unknown>;
  maintenance: Record<string, unknown>;
  crew: Record<string, unknown>;
  eligibility: Record<string, unknown>;
  findings: MissionIntelligenceFinding[];
  operations_log_entries_created: number;
  decision_authority: 'OPERATOR_AUTHORISED_PERSONNEL';
  operational_release: false;
  note: string;
}

export interface MissionIntelligenceHistory {
  assessments: Array<Record<string, unknown>>;
  operations_log: Array<{
    id: string;
    event_type: string;
    severity: 'INFO' | 'ATTENTION' | 'CRITICAL_REVIEW' | 'SYSTEM';
    message: string;
    action_required: string | null;
    occurred_at: string;
    event_payload: Record<string, unknown>;
  }>;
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
  status: string;
  assigned_aircraft_id: string | null;
  availability_confirmed: boolean;
  commitment_confirmed: boolean;
  latest_heartbeat: {
    operational_status: string;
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
  quotes: Array<{
    version: number;
    currency: string;
    quoted_amount: string;
    aircraft_id: string;
    notes: string;
    submitted_by: string;
    submitted_at: string;
  }>;
  acknowledgement_decision: string | null;
  acknowledgement_at: string | null;
  decline_reason_code: string | null;
  pivot_recovery_state: string;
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
  evidence: Array<{
    id: string;
    mission_reference: string;
    evidence_type: string;
    file_reference: string;
    file_name: string;
    version: number;
    status: string;
    reviewer_note: string | null;
    captured_at: string;
    latest_intelligence?: DocumentIntelligenceSummary | null;
  }>;
  reusable_compliance_docs?: MissionReusableDocument[];
  activity_log: Array<{ id: string; timestamp: string; event: string; actor: string }>;
  updated_at: string;
}

export interface WalletBalances {
  currency: string;
  available_balance: string;
  reserved_balance: string;
  pending_balance: string;
  settled_withdrawals: string;
  total_mission_earnings_settled: string;
  permitted_actions: string[];
}

export interface MissionPayoutRecord {
  id: string;
  mission_id: string;
  mission_reference: string;
  currency: string;
  gross_amount: string;
  deductions_amount: string;
  payable_amount: string;
  payout_type: string;
  status: string;
  provider_reference: string | null;
  settled_at: string | null;
  updated_at: string;
}

export interface WithdrawalRequest {
  id: string;
  destination_id: string;
  amount: string;
  currency: string;
  description: string;
  idempotency_key: string;
  status: string;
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
  currency: string;
  entry_type: string;
  reference_id: string;
  amount: string;
  direction: 'CREDIT' | 'DEBIT' | 'HOLD';
  description: string;
  created_at: string;
}

export interface OperatorNotification {
  id: string;
  category: string;
  title: string;
  summary: string;
  resource_ref: string;
  action_required: string | null;
  read: boolean;
  created_at: string;
}

export interface OperatorWebhook {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  signing_secret_masked: string;
  created_at: string;
}

export interface ActiveSessionRecord {
  sid: string;
  user_agent: string;
  created_at: string;
  expires_at: string;
}

export interface BrokerAttributionInfo {
  attribution_status: string;
  provisional_referral_code: string | null;
  earned_attribution_id: string | null;
  commission_status: string;
  note: string;
}

export interface ClosureStatusInfo {
  closure_status: string;
  reason: string | null;
  requested_effective_date: string | null;
  blockers: string[];
  retention_notice: string;
}

export interface MemberItem {
  id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: OperatorRole;
  status: string;
  mfa_enabled: boolean;
  created_at: string;
}

export interface AuditEvent {
  id: string;
  request_id: string;
  correlation_id: string;
  actor_id: string;
  actor_role: string;
  organisation_id: string;
  resource_id: string;
  event_type: string;
  previous_state: string;
  resulting_state: string;
  outcome: string;
  failure_reason: string | null;
  timestamp: string;
}
