-- Synchronise mission party verification state from the latest identity case only.
create or replace function private.sync_mission_party_role_verification_from_identity_case()
returns trigger
language plpgsql
set search_path=''
as $function$
declare v_role_status text;
begin
  if exists (
    select 1 from public.identity_verification_cases newer
    where newer.mission_id=new.mission_id and newer.subject_id=new.subject_id
      and (newer.created_at>new.created_at or (newer.created_at=new.created_at and newer.id>new.id))
  ) then
    return new;
  end if;

  v_role_status := case
    when new.status='REVOKED' then 'REVOKED'
    when new.status='REJECTED' or new.decision='FAIL' then 'REJECTED'
    when new.status='PENDING_REVIEW' or new.decision in ('REFER','INCONCLUSIVE') then 'EXCEPTION'
    when new.status='VERIFIED' and new.decision='PASS' then 'VERIFIED'
    else null
  end;

  if v_role_status is not null then
    update public.mission_party_roles
    set verification_status=v_role_status,updated_at=now()
    where mission_id=new.mission_id and subject_id=new.subject_id
      and verification_status<>'REVOKED';
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_sync_party_role_from_identity_case on public.identity_verification_cases;
create trigger trg_sync_party_role_from_identity_case
after insert or update on public.identity_verification_cases
for each row execute function private.sync_mission_party_role_verification_from_identity_case();
