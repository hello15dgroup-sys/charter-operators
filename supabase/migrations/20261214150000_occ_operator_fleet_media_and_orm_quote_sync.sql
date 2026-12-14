-- OCC operator fleet media and ORM-selected quote synchronisation.
-- Applied to Supabase project mhplukffgcxiorpfunyy as occ_operator_fleet_media_and_orm_quote_sync.

create table if not exists public.operator_aircraft_media (
  id uuid primary key default gen_random_uuid(),
  organisation_id text not null,
  aircraft_id text not null references public.aircraft(id) on delete cascade,
  aircraft_uuid text not null,
  media_type text not null check (media_type in ('IMAGE','VIDEO','VIRTUAL_TOUR')),
  storage_bucket text not null default 'occ-aircraft-media',
  storage_path text not null,
  mime_type text not null,
  file_name text not null,
  file_size_bytes bigint not null check (file_size_bytes > 0 and file_size_bytes <= 52428800),
  content_sha256 text not null,
  review_status text not null default 'SUBMITTED'
    check (review_status in ('SUBMITTED','UNDER_REVIEW','APPROVED','REJECTED','REMOVED')),
  created_by text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (storage_bucket, storage_path)
);

create index if not exists operator_aircraft_media_org_aircraft_idx
  on public.operator_aircraft_media (organisation_id, aircraft_id, created_at desc);
create index if not exists operator_aircraft_media_aircraft_type_idx
  on public.operator_aircraft_media (aircraft_id, media_type, review_status);

alter table public.operator_aircraft_media enable row level security;
revoke all on public.operator_aircraft_media from anon, authenticated;
grant select, insert, update on public.operator_aircraft_media to service_role;

create or replace function public.operator_aircraft_media_enforce_ownership()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_aircraft public.aircraft%rowtype;
begin
  select * into v_aircraft
  from public.aircraft
  where id = new.aircraft_id
    and uuid = new.aircraft_uuid
    and organisation_id = new.organisation_id;
  if not found then
    raise exception 'OPERATOR_AIRCRAFT_MEDIA_OWNERSHIP_MISMATCH';
  end if;
  if new.storage_bucket <> 'occ-aircraft-media' then
    raise exception 'OPERATOR_AIRCRAFT_MEDIA_BUCKET_INVALID';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_operator_aircraft_media_enforce_ownership on public.operator_aircraft_media;
create trigger trg_operator_aircraft_media_enforce_ownership
before insert or update of organisation_id, aircraft_id, aircraft_uuid, storage_bucket
on public.operator_aircraft_media
for each row execute function public.operator_aircraft_media_enforce_ownership();

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'occ-aircraft-media',
  'occ-aircraft-media',
  false,
  52428800,
  array['image/jpeg','image/png','image/webp','image/heic','image/heif','video/mp4','video/quicktime','video/webm']
)
on conflict (id) do update
set public = false,
    file_size_limit = 52428800,
    allowed_mime_types = excluded.allowed_mime_types;

create or replace function public.refresh_mission_primary_operator_quote(p_mission_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_quote record;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if not exists (select 1 from public.missions where id = p_mission_id) then
    return jsonb_build_object('success', false, 'error', 'MISSION_NOT_FOUND');
  end if;

  if public.mission_is_orm_ready(p_mission_id) is not true then
    return jsonb_build_object('success', false, 'error', 'MISSION_NOT_ORM_READY');
  end if;

  select q.id, q.operator_id, c.priority_rank
    into v_quote
  from public.get_orm_candidates(p_mission_id) c
  join public.operator_quotes q
    on q.mission_id = c.mission_id
   and q.operator_id = c.operator_code
  where q.quote_amount > 0
    and q.status not in ('REJECTED','EXPIRED','SPECULATIVE','INVALID','INCOMPARABLE')
    and (q.valid_until is null or q.valid_until > now())
    and (q.tta_expires_at is null or q.tta_expires_at > now())
  order by c.priority_rank asc, q.created_at asc
  limit 1;

  update public.operator_quotes
     set is_selected = false,
         status = case when status = 'ACTIVE' then 'SUBMITTED' else status end,
         updated_at = now()
   where mission_id = p_mission_id
     and is_selected is true;

  if v_quote.id is null then
    return jsonb_build_object('success', true, 'selected', false, 'reason', 'NO_ORM_ELIGIBLE_QUOTE');
  end if;

  update public.operator_quotes
     set is_selected = true,
         status = 'ACTIVE',
         selection_rank = v_quote.priority_rank,
         updated_at = now()
   where id = v_quote.id;

  return jsonb_build_object(
    'success', true,
    'selected', true,
    'quote_id', v_quote.id,
    'operator_id', v_quote.operator_id,
    'selection_rank', v_quote.priority_rank
  );
end;
$$;

revoke all on function public.refresh_mission_primary_operator_quote(text) from public, anon, authenticated;
grant execute on function public.refresh_mission_primary_operator_quote(text) to service_role;

drop trigger if exists trg_sync_mission_selected_operator_quote on public.operator_quotes;
create trigger trg_sync_mission_selected_operator_quote
after insert or update of is_selected, status, selection_rank, quote_amount, valid_until, tta_expires_at
on public.operator_quotes
for each row execute function public.sync_mission_selected_operator_quote();
