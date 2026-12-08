-- 15D WINGS — OPERATORS COMMAND CENTER (OCC)
-- Complete Production PostgreSQL Schema & Private Storage Setup for Supabase
-- Paste and run once inside Supabase Dashboard -> SQL Editor.

create extension if not exists pgcrypto;

-- 1. Atomic OCC Runtime State Snapshot (Server Service-Role Only)
create table if not exists public.occ_state_snapshots (
  id text primary key,
  schema_version integer not null default 1,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.occ_state_snapshots enable row level security;

-- 2. Organisations (Airline Operators)
create table if not exists public.organisations (
  id text primary key,
  uuid uuid unique not null default gen_random_uuid(),
  legal_name text not null,
  trading_name text,
  registration_number text not null,
  incorporation_country text not null default 'NG',
  business_email text not null,
  aoc_number text,
  standing text not null default 'ONBOARDING',
  closure_status text not null default 'NONE',
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.organisations enable row level security;

-- 3. Operator Users & Platform Admins
create table if not exists public.operator_users (
  id text primary key,
  email text unique not null,
  full_name text not null,
  password_hash text not null,
  email_verified boolean not null default false,
  mfa_enabled boolean not null default false,
  is_platform_admin boolean not null default false,
  account_status text not null default 'ACTIVE',
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.operator_users enable row level security;

-- 4. Organisation Memberships
create table if not exists public.organisation_memberships (
  id text primary key,
  user_id text not null references public.operator_users(id) on delete cascade,
  organisation_id text not null references public.organisations(id) on delete cascade,
  role text not null,
  status text not null default 'ACTIVE',
  created_at timestamptz not null default now()
);
alter table public.organisation_memberships enable row level security;

-- 5. Invitation Access Codes
create table if not exists public.access_codes (
  id text primary key,
  code text unique not null,
  operator_category text not null default 'AIRCRAFT_OPERATOR',
  status text not null default 'ISSUED',
  intended_email text,
  intended_operator_name text,
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  redeemed_by_email text,
  organisation_id text,
  payload jsonb not null default '{}'::jsonb
);
alter table public.access_codes enable row level security;

-- 6. Operator & Fleet Documents
create table if not exists public.operator_documents (
  id text primary key,
  organisation_id text not null,
  scope text not null,
  stakeholder_type text not null,
  stakeholder_id text not null,
  document_type text not null,
  title text not null,
  document_number text,
  expires_at text,
  aircraft_id text,
  aircraft_uuid text,
  status text not null,
  authenticity_status text not null default 'NOT_INDEPENDENTLY_VERIFIED',
  current_version integer not null default 1,
  latest_event_id text,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.operator_documents enable row level security;

-- 7. Crew Documents (Isolated per-crew readiness)
create table if not exists public.crew_documents (
  id text primary key,
  organisation_id text not null,
  stakeholder_type text not null default 'pilot',
  stakeholder_id text not null,
  document_type text not null,
  title text not null,
  document_number text,
  expires_at text,
  status text not null,
  authenticity_status text not null default 'NOT_INDEPENDENTLY_VERIFIED',
  current_version integer not null default 1,
  latest_event_id text,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.crew_documents enable row level security;

-- 8. Operator-Aircraft Authorizations
create table if not exists public.operator_aircraft_authorizations (
  id text primary key,
  operator_id text not null,
  aircraft_id text not null,
  aircraft_uuid text not null,
  status text not null default 'ACTIVE',
  authorized_at timestamptz not null default now()
);
alter table public.operator_aircraft_authorizations enable row level security;

-- 9. Immutable Document Intelligence Event Ledger
create table if not exists public.document_intelligence_events (
  event_id text primary key,
  operator_id text not null,
  scope text not null,
  stakeholder_type text not null,
  stakeholder_id text not null,
  target_record_id text,
  declared_doc_type text not null,
  extracted_doc_type text,
  validation_decision text not null,
  authenticity_status text not null default 'NOT_INDEPENDENTLY_VERIFIED',
  persistence_status text not null default 'PERSISTED',
  r2_storage_key text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
alter table public.document_intelligence_events enable row level security;

-- 10. Document Expirations Tracking
create table if not exists public.document_expirations (
  id text primary key,
  organisation_id text not null,
  scope text not null,
  stakeholder_type text not null,
  stakeholder_id text not null,
  document_id text not null,
  document_type text not null,
  title text not null,
  expires_at text not null,
  days_remaining integer not null,
  alert_tier text not null,
  status text not null,
  last_checked_at timestamptz not null default now()
);
alter table public.document_expirations enable row level security;

-- 11. Operating Bases, Fleet & Personnel
create table if not exists public.operating_bases (
  id text primary key,
  organisation_id text not null,
  airport_icao text not null,
  airport_name text not null,
  country text not null,
  status text not null,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.operating_bases enable row level security;

create table if not exists public.aircraft (
  id text primary key,
  uuid text not null,
  organisation_id text not null,
  registration text not null,
  model text not null,
  authorisation_status text not null,
  maintenance_status text not null,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.aircraft enable row level security;

create table if not exists public.personnel (
  id text primary key,
  organisation_id text not null,
  full_name text not null,
  role text not null,
  licence_number text not null,
  status text not null,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.personnel enable row level security;

-- 12. Missions, Financial KYC, Accounts, Withdrawals & Audit
create table if not exists public.missions (
  id text primary key,
  organisation_id text not null,
  mission_reference text unique not null,
  status text not null,
  assigned_aircraft_id text,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.missions enable row level security;

create table if not exists public.audit_events (
  id text primary key,
  organisation_id text not null,
  actor_id text not null,
  event_type text not null,
  resource_id text not null,
  outcome text not null,
  payload jsonb not null default '{}'::jsonb,
  timestamp timestamptz not null default now()
);
alter table public.audit_events enable row level security;

-- 13. Private Storage Bucket for Operator, Fleet, Crew & Mission Documents
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'occ-documents',
  'occ-documents',
  false,
  20971520,
  array['application/pdf','image/jpeg','image/png','image/webp','image/heic','image/heif']
)
on conflict (id) do nothing;
