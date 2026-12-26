-- 15D Wings OCC aircraft showcase media and operator-submitted crew records.
-- Extend the existing media table created by occ_operator_fleet_media_and_orm_quote_sync.
-- The authoritative aircraft UUID is stored as text in public.aircraft.uuid.

alter table public.operator_personnel
  alter column licence_number drop not null,
  alter column issuing_authority drop not null,
  alter column medical_valid_until drop not null;

alter table public.operator_personnel
  alter column issuing_authority set default '',
  alter column medical_valid_until drop default;

alter table public.operator_aircraft_media
  add column if not exists title text,
  add column if not exists caption text,
  add column if not exists display_order integer not null default 0,
  add column if not exists metadata jsonb not null default '{}'::jsonb,
  add column if not exists external_url text;

-- Existing ownership trigger validates aircraft_id + aircraft_uuid + organisation_id.
-- Preserve it and the existing review lifecycle; client delivery is APPROVED-only.
alter table public.operator_aircraft_media
  alter column storage_path drop not null;

alter table public.operator_aircraft_media
  drop constraint if exists operator_aircraft_media_media_type_check;
alter table public.operator_aircraft_media
  add constraint operator_aircraft_media_media_type_check
  check (media_type = any (array['IMAGE'::text,'VIDEO'::text,'VIRTUAL_TOUR'::text,'PDF'::text]));

alter table public.operator_aircraft_media
  drop constraint if exists operator_aircraft_media_location_check;
alter table public.operator_aircraft_media
  add constraint operator_aircraft_media_location_check
  check (
    (storage_path is not null and external_url is null)
    or (storage_path is null and external_url is not null)
  );

create index if not exists operator_aircraft_media_client_gallery_idx
  on public.operator_aircraft_media (aircraft_uuid, review_status, display_order, created_at desc);

alter table public.operator_aircraft_media enable row level security;
revoke all on public.operator_aircraft_media from anon, authenticated;
grant select, insert, update, delete on public.operator_aircraft_media to service_role;

-- Keep aircraft media private. Preserve the current 50 MB storage ceiling.
update storage.buckets
set allowed_mime_types = array[
  'image/jpeg','image/png','image/webp','image/heic','image/heif',
  'application/pdf','video/mp4','video/quicktime','video/webm'
],
file_size_limit = 52428800,
public = false
where id = 'occ-aircraft-media';

-- Append-only snapshots of operator-declared crew details. A timestamp proves
-- when the declaration was recorded, not the truth or regulatory validity.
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
set search_path = pg_catalog, public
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
revoke all on function public.capture_operator_personnel_submission() from public, anon, authenticated;
grant execute on function public.capture_operator_personnel_submission() to service_role;

drop trigger if exists operator_personnel_submission_audit on public.operator_personnel;
create trigger operator_personnel_submission_audit
  after insert or update on public.operator_personnel
  for each row execute function public.capture_operator_personnel_submission();

create or replace function public.prevent_operator_personnel_event_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  raise exception 'OPERATOR_PERSONNEL_SUBMISSION_EVENTS_ARE_APPEND_ONLY';
end;
$$;
revoke all on function public.prevent_operator_personnel_event_mutation() from public, anon, authenticated;
grant execute on function public.prevent_operator_personnel_event_mutation() to service_role;

drop trigger if exists operator_personnel_submission_events_immutable on public.operator_personnel_submission_events;
create trigger operator_personnel_submission_events_immutable
  before update or delete on public.operator_personnel_submission_events
  for each row execute function public.prevent_operator_personnel_event_mutation();
