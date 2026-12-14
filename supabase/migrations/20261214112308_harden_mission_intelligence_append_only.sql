-- Keep mission intelligence assessments and the operations log immutable.
-- This migration mirrors the hardening already applied to the connected project.
create or replace function public.prevent_mission_operations_log_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  raise exception 'mission_operations_log is append-only';
end;
$$;

create or replace function public.prevent_mission_intelligence_assessment_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog
as $$
begin
  raise exception 'mission_intelligence_assessments is append-only';
end;
$$;

drop trigger if exists mission_intelligence_assessments_append_only on public.mission_intelligence_assessments;
create trigger mission_intelligence_assessments_append_only
before update or delete on public.mission_intelligence_assessments
for each row execute function public.prevent_mission_intelligence_assessment_mutation();

revoke all on function public.prevent_mission_operations_log_mutation() from public, anon, authenticated, service_role;
revoke all on function public.prevent_mission_intelligence_assessment_mutation() from public, anon, authenticated, service_role;

revoke update, delete on public.mission_intelligence_assessments from anon, authenticated, service_role;
revoke update, delete on public.mission_operations_log from anon, authenticated, service_role;
