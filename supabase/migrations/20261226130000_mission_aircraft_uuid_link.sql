-- Explicitly bind a client mission's allocated operator aircraft to the OCC aircraft UUID.
-- operator_aircraft remains the human-readable registration; the UUID is the join key.

create unique index if not exists aircraft_uuid_unique_idx
  on public.aircraft (uuid);

alter table public.missions
  add column if not exists operator_aircraft_uuid text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'missions_operator_aircraft_uuid_fkey'
      and conrelid = 'public.missions'::regclass
  ) then
    alter table public.missions
      add constraint missions_operator_aircraft_uuid_fkey
      foreign key (operator_aircraft_uuid)
      references public.aircraft(uuid)
      on delete set null;
  end if;
end;
$$;

create or replace function private.sync_mission_operator_aircraft_uuid()
returns trigger
language plpgsql
set search_path = pg_catalog, public, private
as $$
declare
  v_aircraft_uuid text;
begin
  if nullif(btrim(coalesce(new.operator_id, '')), '') is null
     or nullif(btrim(coalesce(new.operator_aircraft, '')), '') is null then
    new.operator_aircraft_uuid := null;
    return new;
  end if;

  select a.uuid
    into v_aircraft_uuid
    from public.aircraft a
   where a.organisation_id = new.operator_id
     and lower(btrim(a.registration)) = lower(btrim(new.operator_aircraft))
   limit 1;

  new.operator_aircraft_uuid := v_aircraft_uuid;
  return new;
end;
$$;

drop trigger if exists trg_sync_mission_operator_aircraft_uuid on public.missions;
create trigger trg_sync_mission_operator_aircraft_uuid
before insert or update of operator_id, operator_aircraft
on public.missions
for each row
execute function private.sync_mission_operator_aircraft_uuid();

update public.missions m
   set operator_aircraft_uuid = a.uuid
  from public.aircraft a
 where a.organisation_id = m.operator_id
   and lower(btrim(a.registration)) = lower(btrim(m.operator_aircraft))
   and m.operator_aircraft_uuid is distinct from a.uuid;
