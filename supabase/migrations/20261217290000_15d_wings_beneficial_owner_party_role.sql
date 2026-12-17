-- Add explicit mission party capacity for beneficial owners and directors where declared.
alter table public.mission_party_roles drop constraint if exists mission_party_roles_party_role_check;
alter table public.mission_party_roles add constraint mission_party_roles_party_role_check
  check (party_role in ('BROKER','PRINCIPAL','PASSENGER','AUTHORISED_REPRESENTATIVE','PAYER',
    'REFUND_BENEFICIARY','OPERATOR_CONTACT','BENEFICIAL_OWNER'));

create or replace function private.enforce_beneficial_owner_person()
returns trigger language plpgsql set search_path=''
as $function$
declare v_subject_kind text;
begin
  if new.party_role='BENEFICIAL_OWNER' then
    select subject_kind into v_subject_kind from public.identity_subjects where id=new.subject_id;
    if v_subject_kind is distinct from 'PERSON' then
      raise exception 'BENEFICIAL_OWNER_MUST_BE_PERSON';
    end if;
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_beneficial_owner_person_only on public.mission_party_roles;
create trigger trg_beneficial_owner_person_only
before insert or update of party_role,subject_id on public.mission_party_roles
for each row execute function private.enforce_beneficial_owner_person();
