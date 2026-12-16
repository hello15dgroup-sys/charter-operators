
-- 15D Wings™ Mission Integrity Foundation v1
-- Additive schema only. Existing mission, financial, operator and broker records remain intact.

create table if not exists public.identity_subjects (
  id uuid primary key default gen_random_uuid(),
  subject_kind text not null check (subject_kind in ('PERSON','LEGAL_ENTITY')),
  canonical_name text not null,
  country_code text,
  lifecycle_status text not null default 'ACTIVE'
    check (lifecycle_status in ('ACTIVE','RESTRICTED','INACTIVE','MERGED')),
  merged_into_subject_id uuid references public.identity_subjects(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (country_code is null or country_code ~ '^[A-Z]{2}$'),
  check (merged_into_subject_id is null or merged_into_subject_id <> id)
);

create index if not exists identity_subjects_name_idx
  on public.identity_subjects (lower(canonical_name));
create index if not exists identity_subjects_kind_status_idx
  on public.identity_subjects (subject_kind, lifecycle_status);

create table if not exists public.identity_subject_links (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.identity_subjects(id),
  entity_type text not null check (entity_type in (
    'AUTH_USER','BROKER','BROKER_TEAM_MEMBER','BROKER_CLIENT','OPERATOR',
    'CLIENT_MISSION_PARTY','CORPORATE_ENTITY','OTHER'
  )),
  entity_id text not null,
  declared_capacity text,
  link_status text not null default 'ACTIVE'
    check (link_status in ('ACTIVE','DISPUTED','REVOKED','SUPERSEDED')),
  source_system text not null default '15D_WINGS',
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_reason text,
  unique (entity_type, entity_id)
);

create index if not exists identity_subject_links_subject_idx
  on public.identity_subject_links (subject_id, link_status);

-- Government identifiers are stored as keyed fingerprints, never as raw document numbers.
-- The HMAC key must exist only in server-side secret storage.
create table if not exists public.identity_subject_identifiers (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.identity_subjects(id),
  identifier_type text not null,
  issuer_country text not null,
  keyed_fingerprint text not null,
  fingerprint_key_version text not null,
  last_four text,
  verification_status text not null default 'UNVERIFIED'
    check (verification_status in ('UNVERIFIED','VERIFIED','DISPUTED','REVOKED','EXPIRED')),
  verified_by_provider_id uuid,
  verified_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (identifier_type, issuer_country, keyed_fingerprint),
  check (issuer_country ~ '^[A-Z]{2}$')
);

create index if not exists identity_subject_identifiers_subject_idx
  on public.identity_subject_identifiers (subject_id, verification_status);

create table if not exists public.verification_providers (
  id uuid primary key default gen_random_uuid(),
  provider_code text not null unique,
  display_name text not null,
  provider_category text not null default 'IDENTITY_COMPLIANCE'
    check (provider_category in ('IDENTITY_COMPLIANCE','DOCUMENT_INTELLIGENCE','SCREENING','MANUAL_REVIEW')),
  adapter_key text not null,
  provider_status text not null default 'CONFIGURATION_REQUIRED'
    check (provider_status in ('CONFIGURATION_REQUIRED','ACTIVE','SUSPENDED','RETIRED')),
  environment text not null default 'SANDBOX'
    check (environment in ('SANDBOX','PRODUCTION')),
  supported_jurisdictions text[] not null default '{}',
  configuration_reference text,
  provider_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.verification_provider_capabilities (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references public.verification_providers(id),
  capability_code text not null,
  jurisdiction_code text not null default 'GLOBAL',
  capability_status text not null default 'PENDING_CONFIGURATION'
    check (capability_status in ('PENDING_CONFIGURATION','ACTIVE','SUSPENDED','NOT_AVAILABLE')),
  priority smallint not null default 100 check (priority between 1 and 1000),
  configuration jsonb not null default '{}'::jsonb,
  effective_from timestamptz not null default now(),
  effective_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider_id, capability_code, jurisdiction_code),
  check (jurisdiction_code = 'GLOBAL' or jurisdiction_code ~ '^[A-Z]{2}$'),
  check (effective_until is null or effective_until > effective_from)
);

create index if not exists verification_provider_capability_route_idx
  on public.verification_provider_capabilities
  (capability_code, jurisdiction_code, capability_status, priority);

create table if not exists public.identity_verification_cases (
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null references public.identity_subjects(id),
  mission_id text references public.missions(id),
  broker_id uuid references public.brokers(id),
  provider_id uuid references public.verification_providers(id),
  capability_code text not null,
  purpose text not null check (purpose in (
    'BROKER_ONBOARDING','BROKER_TEAM_ONBOARDING','PRINCIPAL_ONBOARDING',
    'MISSION_PRINCIPAL','PASSENGER','AUTHORISED_REPRESENTATIVE',
    'PAYER','REFUND_BENEFICIARY','OPERATOR_ONBOARDING','PERIODIC_REVERIFICATION',
    'ENHANCED_DUE_DILIGENCE','OTHER'
  )),
  status text not null default 'PENDING_PROVIDER'
    check (status in (
      'DRAFT','PENDING_CONSENT','READY','SUBMITTED','IN_PROGRESS',
      'PENDING_PROVIDER','PENDING_REVIEW','VERIFIED','REJECTED',
      'FAILED','EXPIRED','CANCELLED','REVOKED'
    )),
  decision text check (decision is null or decision in ('PASS','FAIL','REFER','INCONCLUSIVE')),
  risk_level text not null default 'UNASSESSED'
    check (risk_level in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED')),
  provider_reference text,
  provider_session_reference text,
  provider_decision_code text,
  normalized_result jsonb not null default '{}'::jsonb,
  result_hash text,
  jurisdiction_code text not null default 'NG',
  idempotency_key text not null,
  created_by_auth_user_id uuid references auth.users(id),
  created_by_actor_type text not null default 'SYSTEM',
  created_by_actor_id text,
  updated_by_actor_type text not null default 'SYSTEM',
  updated_by_actor_id text,
  submitted_at timestamptz,
  decided_at timestamptz,
  verified_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (idempotency_key),
  check (jurisdiction_code ~ '^[A-Z]{2}$')
);

create index if not exists identity_verification_cases_subject_idx
  on public.identity_verification_cases (subject_id, created_at desc);
create index if not exists identity_verification_cases_mission_idx
  on public.identity_verification_cases (mission_id, status);
create index if not exists identity_verification_cases_provider_ref_idx
  on public.identity_verification_cases (provider_id, provider_reference)
  where provider_reference is not null;

create table if not exists public.identity_verification_checks (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.identity_verification_cases(id),
  check_code text not null,
  status text not null default 'PENDING'
    check (status in ('PENDING','PASS','FAIL','REFER','INCONCLUSIVE','NOT_RUN','ERROR')),
  score numeric(7,3),
  result_code text,
  result_summary text,
  normalized_result jsonb not null default '{}'::jsonb,
  evaluated_at timestamptz,
  created_at timestamptz not null default now(),
  unique (case_id, check_code)
);

create table if not exists public.identity_verification_evidence (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.identity_verification_cases(id),
  evidence_type text not null,
  storage_provider text not null,
  storage_object_key text not null,
  content_sha256 text not null,
  provider_evidence_reference text,
  evidence_status text not null default 'RECEIVED'
    check (evidence_status in ('RECEIVED','VALIDATED','REJECTED','EXPIRED','QUARANTINED')),
  captured_at timestamptz,
  expires_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (case_id, content_sha256)
);

create table if not exists public.identity_verification_provider_events (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references public.verification_providers(id),
  provider_event_id text not null,
  case_id uuid references public.identity_verification_cases(id),
  event_type text not null,
  payload_hash text not null,
  signature_verified boolean not null default false,
  normalized_payload jsonb not null default '{}'::jsonb,
  processing_status text not null default 'RECEIVED'
    check (processing_status in ('RECEIVED','VERIFIED','PROCESSED','DUPLICATE','REJECTED','FAILED')),
  processing_error_code text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique (provider_id, provider_event_id)
);

create table if not exists public.identity_verification_audit_events (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references public.identity_verification_cases(id),
  event_type text not null,
  actor_type text not null,
  actor_id text,
  previous_status text,
  new_status text,
  reason_code text,
  evidence_reference text,
  event_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists identity_verification_audit_case_idx
  on public.identity_verification_audit_events (case_id, created_at);

create table if not exists public.mission_party_roles (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  subject_id uuid not null references public.identity_subjects(id),
  party_role text not null check (party_role in (
    'BROKER','PRINCIPAL','PASSENGER','AUTHORISED_REPRESENTATIVE',
    'PAYER','REFUND_BENEFICIARY','OPERATOR_CONTACT'
  )),
  represented_subject_id uuid references public.identity_subjects(id),
  broker_id uuid references public.brokers(id),
  authority_case_id uuid references public.identity_verification_cases(id),
  relationship_description text,
  verification_status text not null default 'PENDING'
    check (verification_status in ('PENDING','VERIFIED','EXCEPTION','REJECTED','REVOKED')),
  declared_by_auth_user_id uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists mission_party_roles_mission_idx
  on public.mission_party_roles (mission_id, party_role, verification_status);
create index if not exists mission_party_roles_subject_idx
  on public.mission_party_roles (subject_id, party_role);

create table if not exists public.mission_commercial_engagements (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  broker_id uuid not null references public.brokers(id),
  broker_team_member_id uuid references public.broker_team_members(id),
  principal_subject_id uuid not null references public.identity_subjects(id),
  agreement_type text not null check (agreement_type in ('15D_STANDARD','EXTERNAL_AGREEMENT','CORPORATE_MANDATE','OTHER')),
  agreement_version text,
  document_storage_provider text,
  document_storage_key text,
  document_sha256 text,
  external_agreement_reference text,
  status text not null default 'SUBMITTED'
    check (status in (
      'DRAFT','SUBMITTED','PENDING_PRINCIPAL_CONFIRMATION','PENDING_AUTHORITY_REVIEW',
      'VERIFIED','CONFLICT','REJECTED','EXPIRED','REVOKED','SUPERSEDED'
    )),
  principal_confirmation_status text not null default 'NOT_REQUESTED'
    check (principal_confirmation_status in ('NOT_REQUESTED','INVITED','CONFIRMED','DISPUTED','EXPIRED','REVOKED')),
  principal_confirmed_at timestamptz,
  signatory_authority_status text not null default 'PENDING'
    check (signatory_authority_status in ('PENDING','VERIFIED','EXCEPTION','REJECTED','NOT_APPLICABLE')),
  signed_at timestamptz,
  effective_from timestamptz,
  effective_until timestamptz,
  terms_snapshot jsonb not null default '{}'::jsonb,
  supersedes_engagement_id uuid references public.mission_commercial_engagements(id),
  version integer not null default 1 check (version > 0),
  created_by_auth_user_id uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (document_sha256 is null or document_sha256 ~ '^[a-fA-F0-9]{64}$'),
  check (effective_until is null or effective_from is null or effective_until > effective_from)
);

create index if not exists mission_commercial_engagements_mission_idx
  on public.mission_commercial_engagements (mission_id, status, version desc);
create index if not exists mission_commercial_engagements_principal_idx
  on public.mission_commercial_engagements (principal_subject_id, broker_id, status);

create table if not exists public.mission_payment_declarations (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  engagement_id uuid references public.mission_commercial_engagements(id),
  principal_subject_id uuid not null references public.identity_subjects(id),
  expected_payer_subject_id uuid not null references public.identity_subjects(id),
  expected_recipient_subject_id uuid references public.identity_subjects(id),
  funding_method text not null check (funding_method in ('DIRECT_PRINCIPAL','BROKER_COLLECTION','THIRD_PARTY')),
  payer_relationship text,
  third_party_reason text,
  collection_channel text,
  expected_amount numeric(20,4),
  currency_code text not null,
  declaration_status text not null default 'DECLARED'
    check (declaration_status in ('DECLARED','CONFIRMED','EXCEPTION','SUPERSEDED','REVOKED')),
  version integer not null default 1 check (version > 0),
  declared_by_auth_user_id uuid references auth.users(id),
  confirmed_at timestamptz,
  supersedes_declaration_id uuid references public.mission_payment_declarations(id),
  declaration_snapshot jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (expected_amount is null or expected_amount > 0),
  check (length(currency_code) between 3 and 12),
  check (funding_method <> 'THIRD_PARTY' or nullif(btrim(third_party_reason),'') is not null)
);

create index if not exists mission_payment_declarations_mission_idx
  on public.mission_payment_declarations (mission_id, declaration_status, version desc);
create index if not exists mission_payment_declarations_payer_idx
  on public.mission_payment_declarations (expected_payer_subject_id, declaration_status);

create table if not exists public.mission_payment_evidence (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  declaration_id uuid references public.mission_payment_declarations(id),
  payer_subject_id uuid references public.identity_subjects(id),
  recipient_subject_id uuid references public.identity_subjects(id),
  bank_transaction_evidence_id uuid references public.bank_transaction_evidence(id),
  collection_transaction_id uuid references public.financial_collection_transactions(id),
  payment_transaction_id uuid references public.payment_transactions(id),
  source_type text not null check (source_type in (
    'PROVIDER_CONFIRMED','BROKER_SUBMITTED','BANK_EVIDENCE','VIRTUAL_ACCOUNT_COLLECTION',
    'THIRD_PARTY_PROVIDER','MANUAL_REVIEW'
  )),
  external_transaction_reference text,
  amount numeric(20,4) not null check (amount > 0),
  currency_code text not null,
  transaction_status text not null default 'PENDING'
    check (transaction_status in ('PENDING','SETTLED','FAILED','REVERSED','DISPUTED','UNVERIFIED')),
  transaction_at timestamptz,
  evidence_storage_provider text,
  evidence_storage_key text,
  evidence_sha256 text,
  verification_status text not null default 'PENDING'
    check (verification_status in ('PENDING','VERIFIED','EXCEPTION','REJECTED','REVERSED')),
  verified_at timestamptz,
  verification_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  check (evidence_sha256 is null or evidence_sha256 ~ '^[a-fA-F0-9]{64}$')
);

create index if not exists mission_payment_evidence_mission_idx
  on public.mission_payment_evidence (mission_id, verification_status, transaction_at desc);
create index if not exists mission_payment_evidence_declaration_idx
  on public.mission_payment_evidence (declaration_id);
create unique index if not exists mission_payment_evidence_bank_source_uidx
  on public.mission_payment_evidence (bank_transaction_evidence_id)
  where bank_transaction_evidence_id is not null;
create unique index if not exists mission_payment_evidence_collection_source_uidx
  on public.mission_payment_evidence (collection_transaction_id)
  where collection_transaction_id is not null;

create table if not exists public.mission_refund_entitlements (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  principal_subject_id uuid references public.identity_subjects(id),
  original_payer_subject_id uuid references public.identity_subjects(id),
  entitled_subject_id uuid not null references public.identity_subjects(id),
  basis_type text not null check (basis_type in (
    'ORIGINAL_FUNDING_SOURCE','COMMERCIAL_AGREEMENT','PRINCIPAL_INSTRUCTION',
    'THIRD_PARTY_AUTHORITY','STRATEGIC_AUTHORITY_DECISION'
  )),
  basis_evidence_id uuid references public.mission_payment_evidence(id),
  refund_route_type text not null check (refund_route_type in (
    'ORIGINAL_SOURCE','VERIFIED_BANK_ACCOUNT','PROVIDER_WALLET','OTHER_APPROVED_ROUTE'
  )),
  status text not null default 'PENDING'
    check (status in ('PENDING','VERIFIED','DISPUTED','REVOKED','SUPERSEDED')),
  verification_reason text,
  verified_by_auth_user_id uuid references auth.users(id),
  verified_at timestamptz,
  effective_until timestamptz,
  version integer not null default 1 check (version > 0),
  supersedes_entitlement_id uuid references public.mission_refund_entitlements(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists mission_refund_entitlements_mission_idx
  on public.mission_refund_entitlements (mission_id, status, version desc);
create index if not exists mission_refund_entitlements_subject_idx
  on public.mission_refund_entitlements (entitled_subject_id, status);

alter table public.refund_records
  add column if not exists entitlement_id uuid references public.mission_refund_entitlements(id),
  add column if not exists beneficiary_subject_id uuid references public.identity_subjects(id);

create table if not exists public.mission_integrity_assessments (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null unique references public.missions(id),
  identity_status text not null default 'PENDING'
    check (identity_status in ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE')),
  commercial_status text not null default 'PENDING'
    check (commercial_status in ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE')),
  payment_status text not null default 'PENDING'
    check (payment_status in ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE')),
  mcf_status text not null default 'PENDING'
    check (mcf_status in ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE')),
  flight_status text not null default 'PENDING'
    check (flight_status in ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE')),
  overall_status text not null default 'PENDING'
    check (overall_status in ('PENDING','CONDITIONAL','PROCEED','EXCEPTION','RESTRICTED','ESCALATED','REJECTED','CLOSED')),
  risk_level text not null default 'UNASSESSED'
    check (risk_level in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED')),
  blocked_actions text[] not null default '{}',
  decision_reasons jsonb not null default '[]'::jsonb,
  ruleset_version text not null default '15D-MISSION-INTEGRITY-1.0',
  state_version integer not null default 1 check (state_version > 0),
  last_evaluated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.mission_integrity_events (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  assessment_id uuid references public.mission_integrity_assessments(id),
  domain text not null check (domain in ('IDENTITY','COMMERCIAL','PAYMENT','MCF','FLIGHT','OVERALL')),
  event_type text not null,
  previous_status text,
  new_status text,
  actor_type text not null,
  actor_id text,
  reason_code text,
  evidence_reference text,
  event_payload jsonb not null default '{}'::jsonb,
  state_version integer,
  created_at timestamptz not null default now()
);

create index if not exists mission_integrity_events_mission_idx
  on public.mission_integrity_events (mission_id, created_at desc);
create index if not exists mission_integrity_events_assessment_idx
  on public.mission_integrity_events (assessment_id, created_at);

-- Append-only protection for evidence, provider event payloads and audit history.
create or replace function private.reject_identity_evidence_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog
as $function$
begin
  raise exception 'IDENTITY_EVIDENCE_APPEND_ONLY';
end;
$function$;

create or replace function private.guard_identity_provider_event_update()
returns trigger
language plpgsql
set search_path = pg_catalog
as $function$
begin
  if row(new.id,new.provider_id,new.provider_event_id,new.case_id,new.event_type,
         new.payload_hash,new.signature_verified,new.normalized_payload,new.received_at)
     is distinct from
     row(old.id,old.provider_id,old.provider_event_id,old.case_id,old.event_type,
         old.payload_hash,old.signature_verified,old.normalized_payload,old.received_at) then
    raise exception 'IDENTITY_PROVIDER_EVENT_PAYLOAD_IMMUTABLE';
  end if;
  return new;
end;
$function$;

create or replace function private.enforce_refund_entitlement()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $function$
declare
  v_entitlement public.mission_refund_entitlements%rowtype;
begin
  if new.status in ('APPROVED','PROCESSING','PAID','SETTLED','COMPLETED') then
    if new.entitlement_id is null or new.beneficiary_subject_id is null then
      raise exception 'VERIFIED_REFUND_ENTITLEMENT_REQUIRED';
    end if;

    select * into v_entitlement
    from public.mission_refund_entitlements e
    where e.id = new.entitlement_id
      and e.mission_id = new.mission_id
      and e.entitled_subject_id = new.beneficiary_subject_id
      and e.status = 'VERIFIED'
      and (e.effective_until is null or e.effective_until > now())
    for share;

    if not found then
      raise exception 'REFUND_BENEFICIARY_NOT_ENTITLED';
    end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_identity_verification_evidence_immutable on public.identity_verification_evidence;
create trigger trg_identity_verification_evidence_immutable
before update or delete on public.identity_verification_evidence
for each row execute function private.reject_identity_evidence_mutation();

drop trigger if exists trg_identity_verification_audit_immutable on public.identity_verification_audit_events;
create trigger trg_identity_verification_audit_immutable
before update or delete on public.identity_verification_audit_events
for each row execute function private.reject_identity_evidence_mutation();

drop trigger if exists trg_mission_integrity_events_immutable on public.mission_integrity_events;
create trigger trg_mission_integrity_events_immutable
before update or delete on public.mission_integrity_events
for each row execute function private.reject_identity_evidence_mutation();

drop trigger if exists trg_identity_provider_events_no_delete on public.identity_verification_provider_events;
create trigger trg_identity_provider_events_no_delete
before delete on public.identity_verification_provider_events
for each row execute function private.reject_identity_evidence_mutation();

drop trigger if exists trg_identity_provider_events_payload_immutable on public.identity_verification_provider_events;
create trigger trg_identity_provider_events_payload_immutable
before update on public.identity_verification_provider_events
for each row execute function private.guard_identity_provider_event_update();

drop trigger if exists trg_refund_requires_verified_entitlement on public.refund_records;
create trigger trg_refund_requires_verified_entitlement
before insert or update of status, entitlement_id, beneficiary_subject_id
on public.refund_records
for each row execute function private.enforce_refund_entitlement();

-- Provider decisions are only writable through trusted server-side service-role calls.
create or replace function public.record_identity_verification_decision(
  p_case_id uuid,
  p_new_status text,
  p_decision text,
  p_risk_level text,
  p_provider_decision_code text default null,
  p_provider_reference text default null,
  p_expires_at timestamptz default null,
  p_normalized_result jsonb default '{}'::jsonb,
  p_actor_type text default 'PROVIDER',
  p_actor_id text default null
)
returns jsonb
language plpgsql
set search_path = ''
as $function$
declare
  v_case public.identity_verification_cases%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if p_new_status not in ('IN_PROGRESS','PENDING_PROVIDER','PENDING_REVIEW','VERIFIED','REJECTED','FAILED','EXPIRED','CANCELLED','REVOKED') then
    raise exception 'INVALID_IDENTITY_VERIFICATION_STATUS';
  end if;
  if p_decision is not null and p_decision not in ('PASS','FAIL','REFER','INCONCLUSIVE') then
    raise exception 'INVALID_IDENTITY_VERIFICATION_DECISION';
  end if;
  if p_risk_level is not null and p_risk_level not in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED') then
    raise exception 'INVALID_IDENTITY_VERIFICATION_RISK';
  end if;

  select * into v_case
  from public.identity_verification_cases
  where id = p_case_id
  for update;

  if not found then raise exception 'IDENTITY_VERIFICATION_CASE_NOT_FOUND'; end if;
  if v_case.status in ('REJECTED','FAILED','EXPIRED','CANCELLED','REVOKED')
     and p_new_status not in ('EXPIRED','REVOKED') then
    raise exception 'IDENTITY_VERIFICATION_CASE_TERMINAL';
  end if;

  update public.identity_verification_cases
  set status = p_new_status,
      decision = p_decision,
      risk_level = coalesce(p_risk_level, risk_level),
      provider_decision_code = left(p_provider_decision_code,120),
      provider_reference = coalesce(nullif(p_provider_reference,''),provider_reference),
      normalized_result = coalesce(p_normalized_result,'{}'::jsonb),
      result_hash = encode(digest(convert_to(coalesce(p_normalized_result,'{}'::jsonb)::text,'UTF8'),'sha256'),'hex'),
      expires_at = p_expires_at,
      submitted_at = case when p_new_status in ('SUBMITTED','IN_PROGRESS','PENDING_PROVIDER','PENDING_REVIEW') then coalesce(submitted_at,now()) else submitted_at end,
      decided_at = case when p_new_status in ('VERIFIED','REJECTED','FAILED','EXPIRED') then now() else decided_at end,
      verified_at = case when p_new_status = 'VERIFIED' then now() else null end,
      updated_by_actor_type = coalesce(nullif(p_actor_type,''),'PROVIDER'),
      updated_by_actor_id = p_actor_id,
      updated_at = now()
  where id = p_case_id;

  insert into public.identity_verification_audit_events (
    case_id,event_type,actor_type,actor_id,previous_status,new_status,
    reason_code,evidence_reference,event_metadata
  ) values (
    p_case_id,'VERIFICATION_DECISION',coalesce(nullif(p_actor_type,''),'PROVIDER'),
    p_actor_id,v_case.status,p_new_status,p_provider_decision_code,
    p_provider_reference,jsonb_build_object('decision',p_decision,'risk_level',p_risk_level)
  );

  return jsonb_build_object(
    'success',true,
    'case_id',p_case_id,
    'status',p_new_status,
    'decision',p_decision,
    'risk_level',coalesce(p_risk_level,v_case.risk_level)
  );
end;
$function$;

-- New verification records are server-only. No browser role can read provider or identity evidence.
do $block$
declare
  t text;
begin
  foreach t in array array[
    'identity_subjects','identity_subject_links','identity_subject_identifiers',
    'verification_providers','verification_provider_capabilities',
    'identity_verification_cases','identity_verification_checks',
    'identity_verification_evidence','identity_verification_provider_events',
    'identity_verification_audit_events','mission_party_roles',
    'mission_commercial_engagements','mission_payment_declarations',
    'mission_payment_evidence','mission_refund_entitlements',
    'mission_integrity_assessments','mission_integrity_events'
  ] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on table public.%I from public, anon, authenticated',t);
    execute format('grant select, insert, update, delete on table public.%I to service_role',t);
  end loop;
end;
$block$;

revoke all on function public.record_identity_verification_decision(uuid,text,text,text,text,text,timestamptz,jsonb,text,text) from public, anon, authenticated;
grant execute on function public.record_identity_verification_decision(uuid,text,text,text,text,text,timestamptz,jsonb,text,text) to service_role;

-- Existing refund requests may still be recorded as REQUESTED. They cannot be approved,
-- processed or settled until a verified entitlement is linked to the refund record.

-- Register Dojah as a pluggable provider, but keep it inactive until credentials,
-- contracted capabilities, jurisdiction coverage and webhook authentication are configured.
insert into public.verification_providers (
  provider_code,display_name,provider_category,adapter_key,provider_status,
  environment,supported_jurisdictions,configuration_reference,provider_metadata
) values (
  'DOJAH','Dojah','IDENTITY_COMPLIANCE','DOJAH_EASYONBOARD','CONFIGURATION_REQUIRED',
  'SANDBOX',array['NG'],'DOJAH_APP_ID / DOJAH_API_KEY / DOJAH_WIDGET_ID',
  jsonb_build_object(
    'integration_mode','EASYONBOARD_WIDGET_AND_SERVER_API',
    'activation_required',true,
    'notes','Provider registry entry only. No live calls until configuration and commercial capability confirmation.'
  )
)
on conflict (provider_code) do nothing;

insert into public.verification_provider_capabilities (
  provider_id,capability_code,jurisdiction_code,capability_status,priority,configuration
)
select p.id,c.capability_code,'NG','PENDING_CONFIGURATION',100,'{}'::jsonb
from public.verification_providers p
cross join (values
  ('GOVERNMENT_IDENTITY_LOOKUP'),
  ('IDENTITY_DOCUMENT_VERIFICATION'),
  ('LIVENESS'),
  ('FACE_MATCH'),
  ('BUSINESS_VERIFICATION'),
  ('AML_SCREENING'),
  ('SANCTIONS_SCREENING'),
  ('PEP_SCREENING')
) as c(capability_code)
where p.provider_code='DOJAH'
on conflict (provider_id,capability_code,jurisdiction_code) do nothing;
