-- A PAYMENT_TO_15D evidence record cannot be independently verified unless
-- the declaration identifies the actual receiving subject and the verified
-- transaction's recipient matches it. SOURCE_TO_BROKER evidence is a separate leg.

create or replace function private.enforce_declared_payment_recipient()
returns trigger
language plpgsql
set search_path=''
as $function$
declare
  v_expected_recipient uuid;
begin
  if new.evidence_leg='PAYMENT_TO_15D' and new.verification_status='VERIFIED' then
    select expected_recipient_subject_id into v_expected_recipient
    from public.mission_payment_declarations
    where id=new.declaration_id and mission_id=new.mission_id;

    if v_expected_recipient is null then
      raise exception 'DECLARED_PAYMENT_RECIPIENT_REQUIRED';
    end if;
    if new.recipient_subject_id is distinct from v_expected_recipient then
      raise exception 'DECLARED_PAYMENT_RECIPIENT_MISMATCH';
    end if;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_payment_evidence_declared_recipient on public.mission_payment_evidence;
create trigger trg_payment_evidence_declared_recipient
before insert or update of verification_status,recipient_subject_id on public.mission_payment_evidence
for each row execute function private.enforce_declared_payment_recipient();
