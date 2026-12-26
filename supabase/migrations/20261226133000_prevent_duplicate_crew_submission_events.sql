-- Avoid duplicate crew submission snapshots when OCC persists an unchanged state snapshot.
create or replace function public.capture_operator_personnel_submission()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if tg_op = 'UPDATE' and old is not distinct from new then
    return new;
  end if;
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
