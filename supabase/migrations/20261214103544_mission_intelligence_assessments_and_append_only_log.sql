create table if not exists public.mission_intelligence_assessments (
  id uuid primary key default gen_random_uuid(),
  organisation_id text not null,
  mission_id text not null,
  mission_reference text not null,
  aircraft_id text,
  aircraft_registration text,
  assessment_status text not null check (assessment_status in ('INFORMATION','ATTENTION','CRITICAL_REVIEW','DATA_INCOMPLETE')),
  assessment_purpose text not null default 'MISSION_READINESS_AWARENESS',
  planned_departure_at timestamptz,
  route_snapshot jsonb not null default '{}'::jsonb,
  weather_snapshot jsonb not null default '{}'::jsonb,
  maintenance_snapshot jsonb not null default '{}'::jsonb,
  crew_snapshot jsonb not null default '{}'::jsonb,
  findings jsonb not null default '[]'::jsonb,
  source_metadata jsonb not null default '{}'::jsonb,
  assessed_by text not null,
  request_id text,
  assessed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists mission_intelligence_assessments_org_mission_time_idx
  on public.mission_intelligence_assessments (organisation_id, mission_id, assessed_at desc);

create table if not exists public.mission_operations_log (
  id uuid primary key default gen_random_uuid(),
  organisation_id text not null,
  mission_id text not null,
  mission_reference text not null,
  assessment_id uuid references public.mission_intelligence_assessments(id) on delete set null,
  event_type text not null,
  severity text not null check (severity in ('INFO','ATTENTION','CRITICAL_REVIEW','SYSTEM')),
  message text not null,
  action_required text,
  event_payload jsonb not null default '{}'::jsonb,
  actor_type text not null default 'SYSTEM',
  actor_id text,
  occurred_at timestamptz not null default now()
);
create index if not exists mission_operations_log_org_mission_time_idx
  on public.mission_operations_log (organisation_id, mission_id, occurred_at desc);

alter table public.mission_intelligence_assessments enable row level security;
alter table public.mission_operations_log enable row level security;
revoke all on public.mission_intelligence_assessments from anon, authenticated;
revoke all on public.mission_operations_log from anon, authenticated;
grant select, insert on public.mission_intelligence_assessments to service_role;
grant select, insert on public.mission_operations_log to service_role;

create or replace function public.prevent_mission_operations_log_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'mission_operations_log is append-only';
end;
$$;

drop trigger if exists mission_operations_log_append_only on public.mission_operations_log;
create trigger mission_operations_log_append_only
before update or delete on public.mission_operations_log
for each row execute function public.prevent_mission_operations_log_mutation();
