-- Durable operator-owned records that do not belong in the platform's
-- client mission or document-intelligence tables.
create table if not exists public.operator_document_records (
  id text primary key,
  organisation_id text not null references public.organisations(id) on delete restrict,
  scope text not null,
  stakeholder_type text not null,
  stakeholder_id text not null,
  document_type text not null,
  title text not null,
  issuing_authority text not null,
  issuer_country text not null,
  document_number text not null,
  issued_at date not null,
  expires_at date not null,
  aircraft_id text,
  aircraft_uuid uuid,
  status text not null,
  authenticity_status text not null,
  current_version integer not null default 1,
  rejection_reason text,
  latest_event_id text,
  latest_intelligence jsonb,
  versions jsonb not null default '[]'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists operator_document_records_org_idx
  on public.operator_document_records(organisation_id, stakeholder_type, stakeholder_id);

create table if not exists public.operator_personnel (
  id text primary key,
  organisation_id text not null references public.organisations(id) on delete restrict,
  full_name text not null,
  role text not null,
  licence_number text not null,
  issuing_authority text not null,
  qualifications jsonb not null default '[]'::jsonb,
  medical_valid_until date not null,
  status text not null,
  documents jsonb not null default '[]'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  constraint operator_personnel_org_licence_unique unique (organisation_id, licence_number)
);

create table if not exists public.operator_mission_engagements (
  id text primary key,
  organisation_id text not null references public.organisations(id) on delete restrict,
  mission_reference text not null,
  status text not null,
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  constraint operator_mission_engagements_org_mission_unique unique (organisation_id, mission_reference)
);

alter table public.operator_document_records enable row level security;
alter table public.operator_personnel enable row level security;
alter table public.operator_mission_engagements enable row level security;

revoke all on public.operator_document_records, public.operator_personnel, public.operator_mission_engagements from anon, authenticated;
grant select, insert, update, delete on public.operator_document_records, public.operator_personnel, public.operator_mission_engagements to service_role;
