-- Provider settlement of operator disbursements is a protected financial action.
-- This trigger is the database boundary, so it covers provider callbacks, manual
-- maker/checker approval and any other server-side path that attempts SETTLED.

create or replace function private.enforce_operator_disbursement_mission_integrity()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  if new.status='SETTLED' then
    if tg_op='INSERT' then
      perform public.assert_mission_integrity_action(new.mission_id,'PROVIDER_SETTLEMENT',300);
    elsif old.status is distinct from 'SETTLED' then
      perform public.assert_mission_integrity_action(new.mission_id,'PROVIDER_SETTLEMENT',300);
    end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_operator_disbursement_mission_integrity on public.operator_disbursements;
create trigger trg_operator_disbursement_mission_integrity
before insert or update of status on public.operator_disbursements
for each row execute function private.enforce_operator_disbursement_mission_integrity();
