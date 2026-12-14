-- Link the OCC operator aircraft record to the ORM fleet record.
alter table public.aircraft
  add column if not exists orm_fleet_aircraft_id uuid
  references public.fleet_aircraft(id) on delete set null;

-- Keep the ORM fleet category vocabulary aligned with the authoritative aircrafts catalogue.
alter table public.fleet_aircraft
  drop constraint if exists fleet_aircraft_category_check;

alter table public.fleet_aircraft
  add constraint fleet_aircraft_category_check
  check (category = any (array[
    'Light Jet',
    'Midsize Jet',
    'Super Midsize Jet',
    'Heavy Jet',
    'Large / Heavy Jet',
    'Ultra Long Range',
    'Very Light Jet (VLJ)',
    'Turboprop',
    'Regional Jet',
    'Narrowbody Airliner',
    'Widebody Airliner',
    'VIP Airliner'
  ]::text[]));
