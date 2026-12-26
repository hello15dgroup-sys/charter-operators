-- 15D Wings OCC: aircraft showcase media and operator-submitted crew records.
-- This migration extends the existing private OCC aircraft media bucket and
-- preserves submitted crew details as operator declarations, not platform verification.

alter table public.operator_personnel
  alter column licence_number drop not null,
  alter column issuing_authority drop not null,
  alter column medical_valid_until drop not null;

alter table public.operator_personnel
  alter column issuing_authority set default '',
  alter column medical_valid_until drop default;

create table if not exists public.operator_aircraft_media (
  id uuid primary key default gen_random_uuid(),
  aircraft_uuid uuid not null,
  organisation_id text not null references public.organisations(id) on delete restrict,
  media_kind text not null check (media_kind in ('EXTERIOR_IMAGE','CABIN_IMAGE','SPECIFICATION_PDF','CABIN_360_IMAGE','CABIN_360_VIDEO','VIRTUAL_TOUR_URL')),
  storage_path text,
  external_url text,
  title text,
  caption text,
  mime_type text,
  file_size_bytes bigint,
  display_order integer not null default 0,
  client_visible boolean not null default false,
  submitted_by text not null,
  submitted_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  constraint operator_aircraft_media_location_check check (
    (storage_path is not null and external_url is null)
    or (storage_path is null and external_url is not null)
  )
);

create index if not exists operator_aircraft_media_aircraft_idx
  on public.operator_aircraft_media (aircraft_uuid, client_visible, display_order);

create index if not exists operator_aircraft_media_org_idx
  on public.operator_aircraft_media (organisation_id, submitted_at desc);

alter table public.operator_aircraft_media enable row level security;
revoke all on public.operator_aircraft_media from anon, authenticated;
grant select, insert, update, delete on public.operator_aircraft_media to service_role;

-- Immutable event snapshots: every crew insert/update is retained with the
-- server-side transaction timestamp and actor supplied by the authenticated API.
create table if not exists public.operator_personnel_submission_events (
  id uuid primary key default gen_random_uuid(),
  personnel_id text not null,
  organisation_id text not null references public.organisations(id) on delete restrict,
  event_type text not null check (event_type in ('SUBMITTED','AMENDED')),
  submitted_record jsonb not null,
  actor_id text not null,
  recorded_at timestamptz not null default now()
);

create index if not exists operator_personnel_submission_events_person_idx
  on public.operator_personnel_submission_events (organisation_id, personnel_id, recorded_at desc);

alter table public.operator_personnel_submission_events enable row level security;
revoke all on public.operator_personnel_submission_events from anon, authenticated;
grant select, insert on public.operator_personnel_submission_events to service_role;

create or replace function public.capture_operator_personnel_submission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.operator_personnel_submission_events (
    personnel_id, organisation_id, event_type, submitted_record, actor_id
  ) values (
    new.id,
    new.organisation_id,
    case when tg_op = 'INSERT' then 'SUBMITTED' else 'AMENDED' end,
    to_jsonb(new),
    coalesce(nullif(new.payload->>'submitted_by', ''), nullif(current_setting('request.jwt.claim.sub', true), ''), 'service_role')
  );
  return new;
end;
$$;

drop trigger if exists operator_personnel_submission_audit on public.operator_personnel;
create trigger operator_personnel_submission_audit
  after insert or update on public.operator_personnel
  for each row execute function public.capture_operator_personnel_submission();

create or replace function public.prevent_operator_personnel_event_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'OPERATOR_PERSONNEL_SUBMISSION_EVENTS_ARE_APPEND_ONLY';
end;
$$;

drop trigger if exists operator_personnel_submission_events_immutable on public.operator_personnel_submission_events;
create trigger operator_personnel_submission_events_immutable
  before update or delete on public.operator_personnel_submission_events
  for each row execute function public.prevent_operator_personnel_event_mutation();

-- Existing bucket remains private. PDF and 360-degree media formats are added;
-- the client must use the authenticated media-delivery endpoint or short-lived
-- signed URLs rather than public object URLs.
update storage.buckets
set allowed_mime_types = array[
  'image/jpeg','image/png','image/webp','image/heic','image/heif',
  'application/pdf','video/mp4','video/quicktime','video/webm'
],
file_size_limit = 262144000
where id = 'occ-aircraft-media';
