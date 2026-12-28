import type {
  ActiveSessionRecord,
  AircraftRecord,
  AircraftModelLookupItem,
  AirportLookupItem,
  AuditEvent,
  AuthConfigResponse,
  BrokerAttributionInfo,
  ClosureStatusInfo,
  CrewDocument,
  DocumentExpirationRecord,
  DocumentIntelligenceSummary,
  DocumentRequirement,
  FinancialAccountApplication,
  FinancialProduct,
  IntegrityDispute,
  IntegrityEvent,
  KycApplication,
  LedgerEntry,
  MemberItem,
  MeResponse,
  MissionEngagement,
  MissionPayoutRecord,
  OnboardingReadiness,
  OperatingBase,
  OperatorDocument,
  OperatorNotification,
  OperatorWebhook,
  OrganisationProfile,
  PayoutDestination,
  PersonnelRecord,
  ResourceControls,
  RouteClassification,
  SandboxPersona,
  WalletBalances,
  WithdrawalRequest,
} from '../types/occ';

let memoryBearerToken: string | null = null;

export function setAuthToken(token: string | null) {
  memoryBearerToken = token;
}

export function getAuthToken(): string | null {
  return memoryBearerToken;
}

export class ApiError extends Error {
  status: number;
  code: string;
  requestId?: string;

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export type MissionAvailabilityResponse = 'AVAILABLE' | 'SOFT_HELD' | 'COMMITTED_ELSEWHERE' | 'UNAVAILABLE';

export interface MissionOrmHeartbeat {
  mission_id: string;
  operator_id: string;
  operator_quote_id: string;
  tail_number: string;
  quote_status: string;
  is_primary: boolean;
  selection_rank: number | null;
  readiness_status: string;
  last_response: string | null;
  last_response_at: string | null;
  next_ping_at: string | null;
  heartbeat_interval_seconds: number;
  pending_heartbeat_id: string | null;
  pending_timeout_at: string | null;
  pending_sequence_no: number | null;
  departure_airport: string | null;
  arrival_airport: string | null;
  etd: string | null;
}

interface MasterResponse<T> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  meta?: { request_id: string; timestamp: string };
}

async function readApiEnvelope<T>(res: Response, path: string, fallbackCode: string): Promise<T> {
  const responseText = await res.text();
  let payload: MasterResponse<T> | null = null;
  if (responseText.trim()) {
    try {
      payload = JSON.parse(responseText) as MasterResponse<T>;
    } catch {
      payload = null;
    }
  }

  if (!res.ok || payload?.success === false) {
    throw new ApiError(
      res.status,
      payload?.error?.code || fallbackCode,
      payload?.error?.message || `Request failed (${res.status})`,
      payload?.meta?.request_id,
    );
  }

  // A 200 status is not proof that the requested API operation succeeded.
  // Reject HTML/SPA fallbacks, empty bodies, and malformed success envelopes.
  if (
    !payload ||
    payload.success !== true ||
    !Object.prototype.hasOwnProperty.call(payload, 'data')
  ) {
    throw new ApiError(
      502,
      'INVALID_API_RESPONSE',
      `Unexpected API response from ${path} (HTTP ${res.status}). The operator service did not return its required JSON success envelope.`,
      payload?.meta?.request_id,
    );
  }

  return payload.data as T;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  if (memoryBearerToken) {
    headers['Authorization'] = `Bearer ${memoryBearerToken}`;
  }

  const res = await fetch(`/v1/operator${path}`, {
    ...options,
    headers,
  });

  return readApiEnvelope<T>(res, `/v1/operator${path}`, 'REQUEST_FAILED');
}

async function requestMultipart<T>(
  path: string,
  formData: FormData,
  idempotencyKey?: string,
): Promise<T> {
  const headers: Record<string, string> = {};
  if (memoryBearerToken) {
    headers['Authorization'] = `Bearer ${memoryBearerToken}`;
  }
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const res = await fetch(`/v1/operator${path}`, {
    method: 'POST',
    headers,
    body: formData,
  });

  return readApiEnvelope<T>(res, `/v1/operator${path}`, 'UPLOAD_FAILED');
}

async function requestAdmin<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  if (memoryBearerToken) {
    headers['Authorization'] = `Bearer ${memoryBearerToken}`;
  }

  const res = await fetch(`/v1/admin${path}`, {
    ...options,
    headers,
  });

  return readApiEnvelope<T>(res, `/v1/admin${path}`, 'ADMIN_REQUEST_FAILED');
}

export const occApi = {
  // Real Production Auth, Access Code Registration & Recovery
  getAuthConfig: () => request<AuthConfigResponse>('/auth/config'),
  login: async (email: string, password: string, mfa_code?: string) => {
    const res = await request<{
      token: string;
      user: {
        id: string;
        email: string;
        full_name: string;
        role: string;
        organisation_id: string;
        is_platform_admin?: boolean;
      };
      mfa_enrollment_required?: boolean;
      status?: string;
    }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, ...(mfa_code ? { mfa_code } : {}) }),
    });
    setAuthToken(res.token);
    return res;
  },
  loginWithAccessCode: async (email: string, access_code: string) => {
    const res = await request<{
      token: string;
      is_new_workspace: boolean;
      user: {
        id: string;
        email: string;
        full_name: string;
        role: string;
        organisation_id: string;
        is_platform_admin?: boolean;
        password_configured?: boolean;
      };
    }>('/auth/code-login', {
      method: 'POST',
      body: JSON.stringify({ email, access_code }),
    });
    setAuthToken(res.token);
    return res;
  },
  changeEmail: (body: {
    new_email: string;
    current_password?: string;
    update_business_email?: boolean;
  }) =>
    request<{ verification_required: boolean; email: string; mail_dispatched: boolean }>('/auth/change-email', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  confirmEmailChange: (token: string) =>
    request<{ email: string; previous_email: string; verification_complete: boolean; sessions_revoked: boolean }>('/auth/change-email/confirm', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  setPassword: (body: { current_password?: string; new_password: string }) =>
    request<{ password_configured: boolean }>('/auth/set-password', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  logout: async () => {
    try {
      await request<{ status: string }>('/auth/logout', { method: 'POST' });
    } finally {
      setAuthToken(null);
    }
  },
  resendVerification: (email: string) =>
    request<{ sent: boolean; mail_dispatched: boolean; verification_token_preview?: string }>(
      '/auth/resend-verification',
      { method: 'POST', body: JSON.stringify({ email }) },
    ),
  forgotPassword: (email: string) =>
    request<{ mail_dispatched: boolean; message: string }>('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  resetPassword: (reset_token: string, new_password: string) =>
    request<{ password_reset: boolean }>('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ reset_token, new_password }),
    }),

  // First-Run Platform Admin Bootstrap & 15D Control Desk
  bootstrapPlatformAdmin: async (body: {
    email: string;
    full_name: string;
    password: string;
  }) => {
    const res = await requestAdmin<{
      token: string;
      user: { id: string; email: string; full_name: string; is_platform_admin: boolean };
    }>('/bootstrap', { method: 'POST', body: JSON.stringify(body) });
    setAuthToken(res.token);
    return res;
  },
  getAdminOverview: () =>
    requestAdmin<{
      diagnostics: {
        supabaseConfigured: boolean;
        supabaseConnected: boolean;
        schemaReady: boolean;
        storageReady: boolean;
        mailerConfigured: boolean;
        lastPersistedAt: string | null;
        lastError: string | null;
      };
      access_codes: Array<{
        id: string;
        code: string;
        operator_category: string;
        status: string;
        intended_email: string | null;
        intended_operator_name: string | null;
        expires_at: string;
        redeemed_by_email: string | null;
        orm_operator_id?: string | null;
      }>;
      organisations: Array<{
        organisation: OrganisationProfile;
        readiness: OnboardingReadiness;
      }>;
      documents: OperatorDocument[];
      crew_documents: CrewDocument[];
      bases: OperatingBase[];
      aircraft: AircraftRecord[];
      personnel: PersonnelRecord[];
      kyc_applications: KycApplication[];
      financial_accounts: FinancialAccountApplication[];
      payout_destinations: PayoutDestination[];
      missions: MissionEngagement[];
      mission_payouts: MissionPayoutRecord[];
      withdrawals: WithdrawalRequest[];
    }>('/overview'),
  getOperatorSleAgreements: () => requestAdmin<{
    items: Array<{
      id: string; operator_uuid: string; operator_code: string; organisation_id: string;
      organisation_name: string; incorporation_country: string; signer_name: string;
      signer_title: string; signer_email: string; notification_cc: string[];
      agreement_version: string; agreement_sha256: string; signature_method: string;
      accepted_at: string; mail_dispatched: boolean; mail_error: string | null;
      status: string; signed_document_url: string | null; signature_url: string | null;
    }>;
    total: number;
  }>('/operator-sle/agreements'),
  getOrmOperators: () =>
    requestAdmin<{ items: Array<{
      id: string;
      operator_id: string;
      company_name: string;
      contact_email: string;
      status: string;
      is_active: boolean;
      is_verified: boolean;
      compliance_status: string;
      role_state: string;
      score_band: string;
      integrity_index: number | null;
      academic_score: number | null;
      academic_status: string;
      academic_completed_at: string | null;
      academic_assessment_version: string | null;
      is_orm_eligible: boolean;
      linked_organisation_id: string | null;
    }>; organisations: Array<{ id: string; legal_name: string; business_email: string; orm_operator_id: string | null }> }>('/orm/operators'),
  adminLinkOrmOrganisation: (body: { organisation_id: string; orm_operator_id: string }) =>
    request<{ linked: boolean; organisation_id: string; orm_operator_id: string }>('/orm/link', { method: 'POST', body: JSON.stringify(body) }),
  adminIssueAccessCode: (body: {
    intended_email?: string;
    intended_operator_name?: string;
    operator_category?: string;
    orm_operator_id: string;
    valid_days?: number;
  }) =>
    requestAdmin<{
      access_code: { id: string; code: string; expires_at: string };
      mail_dispatched: boolean;
      mail_notice: string;
    }>('/access-codes', { method: 'POST', body: JSON.stringify(body) }),
  adminRevokeAccessCode: (id: string) =>
    requestAdmin<unknown>(`/access-codes/${id}/revoke`, { method: 'POST' }),
  adminCreateMission: (body: {
    organisation_id: string;
    departure_airport: string;
    departure_airport_name?: string;
    arrival_airport: string;
    arrival_airport_name?: string;
    aircraft_category: string;
    passenger_count: number;
    departure_date: string;
    disclosed_commercial_amount: string;
    currency: string;
  }) => requestAdmin<MissionEngagement>('/missions', { method: 'POST', body: JSON.stringify(body) }),
  adminDecision: (body: { action: string; resource_id: string; note?: string }) =>
    requestAdmin<unknown>('/decisions', { method: 'POST', body: JSON.stringify(body) }),

  // Sandbox & Access Code Auth (§3)
  getSandboxPersonas: () => request<{ personas: SandboxPersona[] }>('/auth/sandbox-personas'),
  switchSandboxPersona: async (userId: string) => {
    const res = await request<{
      token: string;
      organisation_id: string;
      role: string;
      user: { id: string; email: string; full_name: string };
    }>('/auth/switch-sandbox', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId }),
    });
    setAuthToken(res.token);
    return res;
  },
  validateAccessCode: (access_code: string, email?: string) =>
    request<{
      valid: boolean;
      operator_category: string;
      operator_name?: string;
      expires_at: string;
      existing_workspace?: boolean;
      registration_allowed: boolean;
    }>(
      '/access-codes/validate',
      { method: 'POST', body: JSON.stringify({ access_code, ...(email ? { email } : {}) }) },
    ),
  registerWithAccessCode: async (body: {
    access_code: string;
    email: string;
    full_name: string;
    password: string;
    legal_name: string;
    registration_number: string;
  }) => {
    // Keep retries deterministic without exposing the raw one-time invitation
    // in request headers, edge logs, or idempotency metadata.
    const fingerprint = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${body.access_code.trim().toUpperCase()}:${body.email.trim().toLowerCase()}`),
    );
    const fingerprintHex = Array.from(new Uint8Array(fingerprint))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    return request<{
      user_id: string;
      organisation_id: string;
      email: string;
      verification_required: boolean;
      email_dispatched?: boolean;
      mail_error?: string;
      account_status: string;
    }>('/auth/register', {
      method: 'POST',
      headers: { 'Idempotency-Key': `reg-${fingerprintHex}` },
      body: JSON.stringify(body),
    });
  },
  verifyEmail: async (email: string, verification_token: string) => {
    const res = await request<{
      status?: string;
      token: string;
      organisation_id: string;
      role: string;
      mfa_enrollment_required?: boolean;
    }>('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ email, verification_token }),
    });
    setAuthToken(res.token);
    return res;
  },

  // Identity, Organisation, Sessions & Security (§3.6, §3.7, §18)
  getMe: () => request<MeResponse>('/me'),
  getAcademyAssessment: () => request<{
    assessment_version: string;
    pass_score: number;
    required: boolean;
    status: string;
    academic_score: number | null;
    completed_at: string | null;
    oii_score: number | null;
    oii_band: string | null;
    latest_attempt: { attempt_number: number; score: number; passed: boolean; created_at: string } | null;
    questions: Array<{ id: string; question: string; options: string[] }>;
  }>('/academy/assessment'),
  getOperatorSle: () => request<{
    organisation_name: string; operator_uuid: string; version: string; title: string;
    terms_markdown: string; terms_sha256: string; effective_at: string; required: boolean;
    acceptance: null | {
      id: string; signer_name: string; signer_title: string; signer_email: string;
      notification_cc: string[]; agreement_version: string; agreement_sha256: string;
      signature_method: string; accepted_at: string; mail_dispatched: boolean;
      mail_error: string | null; signed_document_url: string | null;
    };
    current_user_name: string; current_user_email: string;
  }>('/sle'),
  acceptOperatorSle: (body: {
    signer_name: string; signer_title: string; notification_cc: string[];
    acceptance_confirmed: boolean; signature_method: 'DRAWN' | 'UPLOADED'; signature_data_url: string;
  }, idempotencyKey: string) => request<{
    status: string; acceptance_id?: string; accepted_at: string;
    signed_document_url: string | null; mail_dispatched?: boolean; mail_notice?: string;
  }>('/sle/accept', {
    method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body: JSON.stringify(body),
  }),
  submitAcademyAssessment: (answers: Record<string, number>, idempotencyKey: string) =>
    request<{
      status: string;
      attempt_number?: number;
      score?: number;
      passed: boolean;
      academic_score?: number | null;
      feedback: Array<{
        question_id: string;
        selected_option_index: number;
        correct_option_index: number;
        correct: boolean;
        explanation: string;
      }>;
    }>('/academy/assessment/submit', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ answers }),
    }),
  getOrganisation: () => request<ResourceControls<OrganisationProfile>>('/organisation'),
  updateOrganisation: (patch: Partial<OrganisationProfile>) =>
    request<OrganisationProfile>('/organisation', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getMembers: () => request<{ permitted_actions: string[]; items: MemberItem[] }>('/organisation/users'),
  inviteMember: (body: { email: string; full_name: string; role: string }) =>
    request<MemberItem>('/organisation/users/invitations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateMember: (id: string, body: { role?: string; status?: string }) =>
    request<MemberItem>(`/members/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  getSessions: () =>
    request<{ items: ActiveSessionRecord[] } | ActiveSessionRecord[]>('/sessions').then((data) =>
      Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [],
    ),
  revokeSession: (sid: string) => request<{ revoked: boolean }>(`/sessions/${sid}`, { method: 'DELETE' }),
  beginMfaEnrollment: () => request<{ secret: string; otpauth_uri: string }>('/auth/mfa/enroll', { method: 'POST' }),
  confirmMfaEnrollment: (code: string) => request<{ enabled: boolean; recovery_codes: string[] }>('/auth/mfa/confirm', { method: 'POST', body: JSON.stringify({ code }) }),
  disableMfa: (code: string) => request<{ mfa_enabled: boolean }>('/security/disable-mfa', { method: 'POST', body: JSON.stringify({ code }) }),

  // Onboarding, Documents, Expirations, Bases, Fleet & Personnel (§4–§5 + Document Intelligence)
  getOnboardingStatus: () => request<OnboardingReadiness>('/onboarding/status'),
  getDocumentRequirements: (scope?: 'operator' | 'pilot' | 'fleet' | 'mission') =>
    request<{ requirements: DocumentRequirement[] }>(
      scope ? `/documents/requirements?scope=${scope}` : '/documents/requirements',
    ),
  getDocumentExpirations: () =>
    request<{
      summary: {
        expired: number;
        within_24h: number;
        within_7d: number;
        within_30d: number;
        valid: number;
      };
      expirations: DocumentExpirationRecord[];
    }>('/documents/expirations'),
  getDocuments: () => request<Array<ResourceControls<OperatorDocument>>>('/documents'),
  uploadOperatorDocument: (formData: FormData, idempotencyKey?: string) =>
    requestMultipart<
      ResourceControls<OperatorDocument> & { document_intelligence: DocumentIntelligenceSummary }
    >('/documents/upload', formData, idempotencyKey),
  replaceDocumentWithFile: (id: string, formData: FormData, idempotencyKey?: string) =>
    requestMultipart<
      ResourceControls<OperatorDocument> & { document_intelligence: DocumentIntelligenceSummary }
    >(`/documents/${id}/replace`, formData, idempotencyKey),
  submitDocument: (body: {
    document_type: string;
    title: string;
    issuing_authority: string;
    document_number: string;
    expires_at: string;
    file_name: string;
  }) =>
    request<ResourceControls<OperatorDocument>>('/documents', {
      method: 'POST',
      headers: { 'Idempotency-Key': `doc-${body.document_type}-${body.document_number}-${Date.now()}` },
      body: JSON.stringify(body),
    }),
  replaceDocument: (
    id: string,
    body: { file_name: string; document_number?: string; expires_at?: string },
  ) =>
    request<ResourceControls<OperatorDocument>>(`/documents/${id}/replace`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  fetchSignedDocumentBlob: async (signedViewPath: string): Promise<Blob> => {
    const headers: Record<string, string> = {};
    if (memoryBearerToken) {
      headers['Authorization'] = `Bearer ${memoryBearerToken}`;
    }
    const res = await fetch(signedViewPath, { headers });
    if (!res.ok) {
      throw new ApiError(res.status, 'DOCUMENT_FETCH_FAILED', 'Could not open private document.');
    }
    return res.blob();
  },
  searchAirports: (query: string) =>
    request<{
      query: string;
      source: 'AIRFIELD_WORKER' | 'SUPABASE_AIRPORTS';
      items: AirportLookupItem[];
      by_code: Record<string, unknown>;
    }>(`/airports/search?q=${encodeURIComponent(query)}`),
  classifyRoute: (body: {
    legs?: Array<{ departure_airport?: string; arrival_airport?: string }>;
    departure_airport?: string;
    destination_airport?: string;
  }) =>
    request<{
      ok: boolean;
      source: 'AIRFIELD_WORKER' | 'SUPABASE_AIRPORTS';
      classification: RouteClassification;
    }>('/airports/classify', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getBases: () => request<Array<ResourceControls<OperatingBase>>>('/bases'),
  submitBase: (body: {
    airport_icao: string;
    airport_iata?: string;
    airport_name: string;
    country: string;
    jurisdiction: string;
    base_type: string;
    operational_contact: { name: string; email: string; phone: string };
  }) =>
    request<ResourceControls<OperatingBase>>('/bases', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getFleet: () => request<Array<ResourceControls<AircraftRecord>>>('/fleet'),

  getAircraftMedia: (aircraftId: string) =>
    request<{ aircraft_uuid: string; items: Array<{ id: string; media_type: string; mime_type?: string; file_name: string; file_size_bytes?: number; review_status: string; title?: string | null; caption?: string | null; signed_url?: string | null; external_url?: string | null; metadata?: Record<string, unknown> }> }>(`/fleet/aircraft/${aircraftId}/media`),
  uploadAircraftMedia: (aircraftId: string, formData: FormData) =>
    requestMultipart<{ media: Record<string, any> }>(`/fleet/aircraft/${aircraftId}/media`, formData),
  submitAircraftVirtualTour: (aircraftId: string, body: { external_url: string; title?: string; caption?: string }) =>
    request<{ media: Record<string, any> }>(`/fleet/aircraft/${aircraftId}/media/tour`, { method: 'POST', body: JSON.stringify(body) }),

  searchAircraftModels: (query: string) =>
    request<{ query: string; items: AircraftModelLookupItem[] }>(
      `/fleet/aircraft-models?q=${encodeURIComponent(query)}`,
    ).then((result) => result.items || []),
  registerAircraft: (body: {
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
  }) =>
    request<ResourceControls<AircraftRecord>>('/fleet/aircraft', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  uploadAircraftDocument: (aircraftId: string, formData: FormData, idempotencyKey?: string) =>
    requestMultipart<
      ResourceControls<OperatorDocument> & {
        document_intelligence: DocumentIntelligenceSummary;
        aircraft?: ResourceControls<AircraftRecord>;
      }
    >(`/fleet/aircraft/${aircraftId}/documents/upload`, formData, idempotencyKey),
  uploadMaintenanceDocument: (aircraftId: string, formData: FormData, idempotencyKey?: string) =>
    requestMultipart<
      ResourceControls<OperatorDocument> & {
        document_intelligence: DocumentIntelligenceSummary;
        aircraft?: ResourceControls<AircraftRecord>;
      }
    >(`/fleet/aircraft/${aircraftId}/maintenance-records`, formData, idempotencyKey),
  submitMaintenanceRelease: (
    aircraftId: string,
    body: { release_ref: string; next_inspection_due: string; notes: string },
  ) =>
    request<ResourceControls<AircraftRecord>>(`/fleet/aircraft/${aircraftId}/maintenance-records`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getPersonnel: () => request<PersonnelRecord[]>('/personnel'),
  uploadCrewDocument: (personnelId: string, formData: FormData, idempotencyKey?: string) =>
    requestMultipart<{
      document: CrewDocument;
      personnel: PersonnelRecord;
      document_intelligence: DocumentIntelligenceSummary;
    }>(`/personnel/${personnelId}/documents/upload`, formData, idempotencyKey),
  registerPersonnel: (body: {
    full_name: string;
    role: string;
    licence_number?: string | null;
  }) =>
    request<PersonnelRecord>('/personnel', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // OII Integrity & Disputes (§6)
  getIntegrity: () =>
    request<{
      integrity_status: string;
      integrity_band: string;
      score: number | null;
      last_evaluated_at: string;
      factors: Record<string, string>;
      academic_score?: number | null;
      academic_status?: string;
      academic_completed_at?: string | null;
      academic_assessment_version?: string | null;
      orm_eligible?: boolean;
      events: IntegrityEvent[];
      disputes: IntegrityDispute[];
    }>('/integrity'),
  submitIntegrityDispute: (body: { integrity_event_id: string; reason: string }) =>
    request<IntegrityDispute>('/integrity/disputes', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Mission Intelligence & append-only Operations Log
  runMissionIntelligenceAssessment: (missionReference: string, aircraftId: string) =>
    request<import('../types/occ').MissionIntelligenceAssessment>(
      `/mission-intelligence/${encodeURIComponent(missionReference)}/assess`,
      { method: 'POST', body: JSON.stringify({ aircraft_id: aircraftId }) },
    ),
  getMissionIntelligenceHistory: (missionReference: string, limit = 30) =>
    request<import('../types/occ').MissionIntelligenceHistory>(
      `/mission-intelligence/${encodeURIComponent(missionReference)}/history?limit=${limit}`,
    ),

  // MTLEG operator submission and pricing policy
  getMtlegEligibility: () => request<{
    enabled: boolean; orm_ready: boolean; aircraft_authorizations: Array<{
      id: string; aircraft_id: string; authority_type: string; authority_reference: string | null;
      valid_from: string; valid_until: string | null;
      aircraft_registration: string; aircraft_model: string; pax_capacity: number;
    }>; pricing_configuration_ready: boolean; ngn_fx_configured: boolean;
    pricing_policy: { version: string; floor_usd: number; rate: number; crossover_usd: number };
  }>('/empty-legs/eligibility'),
  getMtlegNotifications: () => request<Array<{
    id: string; event_type: string; title: string; message: string; action_path: string | null;
    resource_type: string; resource_id: string; read_at: string | null; created_at: string;
  }>>('/empty-legs/notifications'),
  markMtlegNotificationRead: (id: string) => request<{ id: string; read_at: string }>(
    '/empty-legs/notifications/' + encodeURIComponent(id) + '/read', { method: 'POST' }
  ),
  getMtlegInventory: () => request<Array<{
    id: string; public_reference: string; departure_icao: string; arrival_icao: string;
    departure_window_start: string; departure_window_end: string; aircraft_type: string;
    aircraft_registration: string | null; available_seats: number; operator_net_amount: number;
    currency_code: string; fifteen_d_fee_amount: number; customer_amount: number;
    status: string; expires_at: string; pricing_policy_version?: string; public_url?: string | null;
  }>>('/empty-legs'),
  getMtlegInterests: () => request<Array<{
    id: string; inventory_id: string; requester_type: string; requester_name: string | null;
    requester_email: string; requested_seats: number; request_details: Record<string, unknown>;
    status: string; created_at: string; inventory: {
      public_reference: string; departure_icao: string; arrival_icao: string;
      aircraft_type: string; available_seats: number; status: string; expires_at: string;
    } | null;
  }>>('/empty-legs/interests'),
  issueMtlegOffer: (interestId: string, body: { operator_confirmation_reference: string; valid_hours: number }) =>
    request<unknown>('/empty-legs/interests/' + encodeURIComponent(interestId) + '/offer', {
      method: 'POST',
      headers: { 'Idempotency-Key': 'mtleg-offer-' + interestId + '-' + Date.now() },
      body: JSON.stringify(body),
    }),
  submitMtleg: (body: {
    aircraft_authorization_id: string; aircraft_type: string; aircraft_registration: string;
    departure_icao: string; arrival_icao: string; departure_window_start: string;
    departure_window_end: string; expires_at: string; available_seats: number;
    operator_net_amount: number; currency_code: string; operator_confirmation_reference: string;
    public_description: string; operator_confirms_availability: boolean;
  }) => request<unknown>('/empty-legs', {
    method: 'POST', headers: { 'Idempotency-Key': `mtleg-submit-${Date.now()}` },
    body: JSON.stringify(body),
  }),

  // Missions, Assurance, Heartbeat, Execution & Pivot (§7–§10)
  getEngagements: () => request<Array<ResourceControls<MissionEngagement>>>('/missions/engagements'),
  getOrmMissionHeartbeats: () => request<MissionOrmHeartbeat[]>('/missions/orm-heartbeats'),
  respondToOrmHeartbeat: (heartbeatId: string, response: MissionAvailabilityResponse, idempotencyKey: string) =>
    request<{ success: boolean; heartbeat_id: string; availability_state: string; rotation?: Record<string, unknown> }>(
      `/missions/orm-heartbeats/${heartbeatId}/respond`,
      { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body: JSON.stringify({ response }) },
    ),
  recordOrmHeartbeatEvent: (heartbeatId: string, eventType: string, idempotencyKey: string, payload: Record<string, unknown> = {}) =>
    request<{ recorded: boolean }>(
      `/missions/orm-heartbeats/${heartbeatId}/events`,
      { method: 'POST', headers: { 'Idempotency-Key': idempotencyKey }, body: JSON.stringify({ event_type: eventType, payload }) },
    ),
  registerOrmPushSubscription: (body: { endpoint: string; p256dh: string; auth: string; user_agent: string }) =>
    request<{ subscription_id: string }>('/missions/orm-heartbeats/push-subscriptions', {
      method: 'POST', body: JSON.stringify(body),
    }),
  revokeOrmPushSubscription: (endpoint: string) =>
    request<{ revoked: boolean }>('/missions/orm-heartbeats/push-subscriptions', {
      method: 'DELETE', body: JSON.stringify({ endpoint }),
    }),
  submitQuote: (
    offerId: string,
    body: { quoted_amount: string; currency: string; aircraft_id: string; notes: string },
  ) =>
    request<ResourceControls<MissionEngagement>>(`/missions/offers/${offerId}/quote`, {
      method: 'POST',
      headers: { 'Idempotency-Key': `quote-${offerId}-${Date.now()}` },
      body: JSON.stringify(body),
    }),
  acknowledgeEngagement: (engagementId: string, body: { aircraft_id: string }) =>
    request<ResourceControls<MissionEngagement>>(
      `/missions/engagements/${engagementId}/acknowledge`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': `ack-${engagementId}-${Date.now()}` },
        body: JSON.stringify({ decision: 'ACCEPT', confirmation: true, ...body }),
      },
    ),
  declineEngagement: (engagementId: string, body: { reason_code: string; reason: string }) =>
    request<ResourceControls<MissionEngagement>>(
      `/missions/engagements/${engagementId}/decline`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': `dec-${engagementId}-${Date.now()}` },
        body: JSON.stringify(body),
      },
    ),
  uploadMissionEvidenceFile: (missionRef: string, formData: FormData, idempotencyKey?: string) =>
    requestMultipart<{
      mission: ResourceControls<MissionEngagement>;
      document_intelligence: DocumentIntelligenceSummary;
    }>(`/missions/${missionRef}/assurance/evidence`, formData, idempotencyKey),
  submitMissionEvidence: (
    missionRef: string,
    body: { evidence_type: string; file_name: string },
  ) =>
    request<ResourceControls<MissionEngagement>>(
      `/missions/${missionRef}/assurance/evidence`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  sendHeartbeat: (
    missionRef: string,
    body: { operational_status: string; location_reference: string },
  ) =>
    request<ResourceControls<MissionEngagement>>(`/missions/${missionRef}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reportIncident: (
    missionRef: string,
    body: { incident_type: string; severity: string; reason: string },
  ) =>
    request<ResourceControls<MissionEngagement>>(`/missions/${missionRef}/incidents`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  respondRecovery: (
    missionRef: string,
    body: { recovery_request_id: string; response: string; reason: string },
  ) =>
    request<ResourceControls<MissionEngagement>>(
      `/missions/${missionRef}/recovery-responses`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  // OFIC KYC, Products, DVA & Destinations (§11–§12, §15)
  getKycStatus: () => request<ResourceControls<KycApplication>>('/financial/kyc/status'),
  addKycParty: (
    appId: string,
    body: { party_type: string; full_name: string; ownership_percentage: number; nationality_code: string },
  ) =>
    request<ResourceControls<KycApplication>>(`/financial/kyc/applications/${appId}/parties`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  submitKycEvidence: (appId: string, evidence_name: string) =>
    request<ResourceControls<KycApplication>>(`/financial/kyc/applications/${appId}/evidence`, {
      method: 'POST',
      body: JSON.stringify({ evidence_name }),
    }),
  submitKycToProvider: (appId: string, body: { source_of_funds: string; jurisdiction_code: string }) =>
    request<ResourceControls<KycApplication>>(`/financial/kyc/applications/${appId}/submit`, {
      method: 'POST',
      headers: { 'Idempotency-Key': `kyc-sub-${appId}-${Date.now()}` },
      body: JSON.stringify({ confirm_information_accuracy: true, ...body }),
    }),
  refreshFinancialCompliance: () =>
    request<ResourceControls<KycApplication>>('/financial/compliance/refresh', { method: 'POST' }),
  getFinancialProducts: () => request<FinancialProduct[]>('/financial/accounts/products'),
  getDvaApplications: () =>
    request<Array<ResourceControls<FinancialAccountApplication>>>('/financial/dvas/applications'),
  applyDvaAccount: (body: {
    product_id: string;
    account_kind: string;
    currency_code: string;
    network: string;
  }) =>
    request<ResourceControls<FinancialAccountApplication>>('/financial/dvas/applications', {
      method: 'POST',
      headers: { 'Idempotency-Key': `dva-${body.product_id}-${Date.now()}` },
      body: JSON.stringify(body),
    }),
  getDestinations: () =>
    request<Array<ResourceControls<PayoutDestination>>>('/financial/destinations'),
  registerDestination: (body: {
    destination_type: string;
    label: string;
    provider_code: string;
    currency: string;
    asset: string;
    network: string;
    account_identifier: string;
    beneficiary_name: string;
  }) =>
    request<ResourceControls<PayoutDestination>>('/financial/destinations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  verifyDestination: (id: string) =>
    request<ResourceControls<PayoutDestination>>(`/financial/destinations/${id}/verify`, {
      method: 'POST',
    }),

  // Wallet, Payouts, Withdrawals & Transactions (§13–§14)
  getWallet: () => request<WalletBalances>('/financial/wallet'),
  getMissionPayouts: () => request<MissionPayoutRecord[]>('/financial/payouts'),
  getTransactions: () => request<LedgerEntry[]>('/financial/transactions'),
  getWithdrawals: () =>
    request<Array<ResourceControls<WithdrawalRequest>>>('/financial/withdrawals'),
  requestWithdrawal: (body: {
    destination_id: string;
    amount: string;
    currency: string;
    idempotency_key: string;
    description?: string;
  }) =>
    request<ResourceControls<WithdrawalRequest>>('/financial/withdrawals', {
      method: 'POST',
      headers: { 'Idempotency-Key': body.idempotency_key },
      body: JSON.stringify(body),
    }),
  cancelWithdrawal: (id: string) =>
    request<ResourceControls<WithdrawalRequest>>(`/financial/withdrawals/${id}/cancel`, {
      method: 'POST',
    }),

  // Broker Attribution, Notifications, Webhooks, Closure & Audit (§16–§19)
  getBrokerAttribution: () => request<BrokerAttributionInfo>('/broker-attribution'),
  getNotifications: () => request<OperatorNotification[]>('/notifications'),
  markNotificationRead: (id: string) =>
    request<OperatorNotification>(`/notifications/${id}/read`, { method: 'POST' }),
  getWebhooks: () => request<OperatorWebhook[]>('/webhooks'),
  createWebhook: (body: { url: string; events: string[] }) =>
    request<OperatorWebhook>('/webhooks', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteWebhook: (id: string) =>
    request<{ deleted: boolean }>(`/webhooks/${id}`, { method: 'DELETE' }),
  getClosureStatus: () => request<ClosureStatusInfo>('/account/closure-status'),
  requestClosure: (body: { reason: string; requested_effective_date: string }) =>
    request<ClosureStatusInfo>('/account/closure-requests', {
      method: 'POST',
      body: JSON.stringify({ ...body, confirmation: true }),
    }),
  getAudit: () => request<AuditEvent[]>('/audit'),

  // Provider / ICC Simulator
  simulateWebhook: (body: { event_type: string; resource_id: string; recovery_state?: string }) =>
    request<{ resource_id: string; resulting_state: string }>('/webhooks/simulate', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
