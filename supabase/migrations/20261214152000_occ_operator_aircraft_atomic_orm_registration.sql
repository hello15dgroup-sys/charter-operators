create or replace function public.operator_register_occ_aircraft(
  p_aircraft_id text,
  p_aircraft_uuid text,
  p_organisation_id text,
  p_operator_id text,
  p_registration text,
  p_manufacturer text,
  p_model text,
  p_aircraft_category text,
  p_manufacturing_year integer,
  p_serial_number text,
  p_passenger_capacity integer,
  p_ownership_type text,
  p_home_base_id text,
  p_home_base_icao text,
  p_home_base_name text,
  p_operator_name text,
  p_aoc_number text,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_catalog record;
  v_fleet_id uuid;
  v_authority_type text;
  v_max_passengers integer;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if p_registration !~ '^[A-Z0-9-]{3,12}$'
     or p_ownership_type not in ('OWNED','DRY_LEASE','ACMI_MANAGED')
     or p_aircraft_category not in ('ULTRA','HEAVY','SUPER_MIDSIZE','AIRLINER','LIGHT','MIDSIZE','TURBOPROP')
     or p_manufacturing_year < 1900
     or p_manufacturing_year > extract(year from now())::integer
     or p_passenger_capacity < 1
     or nullif(btrim(p_serial_number),'') is null
     or nullif(btrim(p_home_base_id),'') is null
     or nullif(btrim(p_operator_id),'') is null
     or jsonb_typeof(coalesce(p_payload,'{}'::jsonb)) <> 'object' then
    raise exception 'INVALID_AIRCRAFT_REGISTRATION_INPUT';
  end if;

  select a."Type" as model_type,
         a."Max_Passengers" as max_passengers,
         a."Range_NM" as range_nm,
         a."Cruise_Speed_KTAS" as cruise_speed_ktas
    into v_catalog
  from public.aircrafts a
  where a."Manufacturer" = p_manufacturer
    and a."Model" = p_model
  limit 1;

  if not found then
    raise exception 'AIRCRAFT_MODEL_NOT_IN_MASTER_CATALOGUE';
  end if;

  v_max_passengers := coalesce(v_catalog.max_passengers,0)::integer;
  if v_max_passengers < 1 or p_passenger_capacity > v_max_passengers then
    raise exception 'AIRCRAFT_PASSENGER_CAPACITY_EXCEEDS_MODEL_LIMIT';
  end if;

  if exists(select 1 from public.aircraft where upper(registration)=upper(p_registration))
     or exists(select 1 from public.fleet_aircraft where upper(tail_number)=upper(p_registration)) then
    raise exception 'AIRCRAFT_REGISTRATION_EXISTS';
  end if;

  v_authority_type := case p_ownership_type
    when 'OWNED' then 'OWNER'
    when 'DRY_LEASE' then 'LEASE'
    when 'ACMI_MANAGED' then 'MANAGEMENT'
  end;

  insert into public.fleet_aircraft (
    tail_number, model, category, home_hub_icao, home_hub_name,
    pax_capacity, max_range_nm, cruise_speed_ktas, hourly_rate_usd,
    readiness_status, operator_name, aoc_number, is_verified_aoc, image_url
  ) values (
    upper(p_registration), p_model, v_catalog.model_type, upper(p_home_base_icao),
    p_home_base_name, p_passenger_capacity,
    coalesce(v_catalog.range_nm,0)::integer,
    coalesce(v_catalog.cruise_speed_ktas,0)::integer,
    0, 'MAINTENANCE', p_operator_name, coalesce(nullif(p_aoc_number,''),'PENDING'),
    false, null
  ) returning id into v_fleet_id;

  insert into public.aircraft (
    id, uuid, organisation_id, registration, model,
    authorisation_status, maintenance_status, payload, orm_fleet_aircraft_id, updated_at
  ) values (
    p_aircraft_id, p_aircraft_uuid, p_organisation_id, upper(p_registration), p_model,
    'PENDING', 'UNKNOWN',
    coalesce(p_payload,'{}'::jsonb) || jsonb_build_object('orm_fleet_aircraft_id',v_fleet_id),
    v_fleet_id, now()
  );

  insert into public.operator_aircraft_authorizations (
    operator_id, aircraft_id, authority_type, verification_status, valid_from, updated_at
  ) values (
    p_operator_id, v_fleet_id, v_authority_type, 'PENDING', now(), now()
  );

  insert into public.aircraft_maintenance_status (
    aircraft_id, serviceability_status, assessment_status,
    open_defect_count, open_mel_count, overdue_maintenance,
    source_snapshot, updated_at
  ) values (
    v_fleet_id, 'UNKNOWN', 'NOT_ASSESSED', 0, 0, false,
    jsonb_build_object('source','OCC_OPERATOR_ONBOARDING','operator_aircraft_id',p_aircraft_uuid),
    now()
  ) on conflict (aircraft_id) do nothing;

  return jsonb_build_object(
    'aircraft_id',p_aircraft_id,
    'aircraft_uuid',p_aircraft_uuid,
    'orm_fleet_aircraft_id',v_fleet_id,
    'model_type',v_catalog.model_type,
    'max_passengers',v_max_passengers,
    'authorisation_status','PENDING',
    'maintenance_status','UNKNOWN'
  );
end;
$$;

revoke all on function public.operator_register_occ_aircraft(text,text,text,text,text,text,text,text,integer,text,integer,text,text,text,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.operator_register_occ_aircraft(text,text,text,text,text,text,text,text,integer,text,integer,text,text,text,text,text,text,jsonb) to service_role;
