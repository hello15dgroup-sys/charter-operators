-- Identity party state is driven only by the core proof capability for the subject kind.
-- Ancillary checks (liveness, face match, government lookup) cannot replace identity proof.
create index if not exists identity_verification_cases_party_capability_latest_idx
  on public.identity_verification_cases (mission_id,subject_id,capability_code,created_at desc);

create or replace function private.sync_mission_party_role_verification_from_identity_case()
returns trigger
language plpgsql
set search_path=''
as $function$
declare
  v_subject_kind text;
  v_required_capability text;
  v_role_status text;
begin
  select subject_kind into v_subject_kind
  from public.identity_subjects
  where id=new.subject_id;

  if v_subject_kind is null then
    return new;
  end if;

  v_required_capability := case
    when v_subject_kind='LEGAL_ENTITY' then 'BUSINESS_VERIFICATION'
    else 'IDENTITY_DOCUMENT_VERIFICATION'
  end;

  -- Only the core identity/business verification case can update the party gate.
  if new.capability_code is distinct from v_required_capability then
    return new;
  end if;

  -- Ignore an older event when a newer case for the same mission, subject and
  -- required capability already exists.
  if exists (
    select 1
    from public.identity_verification_cases newer
    where newer.mission_id=new.mission_id
      and newer.subject_id=new.subject_id
      and newer.capability_code=new.capability_code
      and (newer.created_at>new.created_at or (newer.created_at=new.created_at and newer.id>new.id))
  ) then
    return new;
  end if;

  v_role_status := case
    when new.status='REVOKED' then 'REVOKED'
    when new.status='REJECTED' or new.decision='FAIL' then 'REJECTED'
    when new.status='PENDING_REVIEW' or new.decision in ('REFER','INCONCLUSIVE') then 'EXCEPTION'
    when new.status='VERIFIED' and new.decision='PASS'
      and (new.expires_at is null or new.expires_at>now()) then 'VERIFIED'
    else 'PENDING'
  end;

  update public.mission_party_roles
  set verification_status=v_role_status,updated_at=now()
  where mission_id=new.mission_id
    and subject_id=new.subject_id
    and verification_status<>'REVOKED';

  return new;
end;
$function$;

drop trigger if exists trg_sync_party_role_from_identity_case on public.identity_verification_cases;
create trigger trg_sync_party_role_from_identity_case
after insert or update of status,decision,expires_at on public.identity_verification_cases
for each row execute function private.sync_mission_party_role_verification_from_identity_case();
