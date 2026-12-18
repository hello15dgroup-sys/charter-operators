-- Capture every submitted payment/source-of-funds record as an immutable AML observation.
-- A broker-uploaded receipt is an observation, not proof of settlement or clearance.
-- Independent payment verification and a separate AML review remain required.

create or replace function private.capture_payment_evidence_aml_observation()
returns trigger
language plpgsql
set search_path=''
as $function$
declare
  v_declaration public.mission_payment_declarations%rowtype;
  v_related_payment public.mission_payment_evidence%rowtype;
  v_expected_payer uuid;
  v_expected_recipient uuid;
  v_expected_amount numeric;
  v_expected_currency text;
  v_indicators jsonb := '[]'::jsonb;
  v_status text := 'OBSERVED';
begin
  if new.declaration_id is null then
    v_indicators := v_indicators || jsonb_build_array('PAYMENT_DECLARATION_MISSING');
  else
    select * into v_declaration
    from public.mission_payment_declarations
    where id=new.declaration_id and mission_id=new.mission_id;

    if not found then
      v_indicators := v_indicators || jsonb_build_array('PAYMENT_DECLARATION_NOT_FOUND');
    else
      if new.evidence_leg='SOURCE_TO_BROKER' then
        v_expected_payer := v_declaration.expected_payer_subject_id;
        v_expected_recipient := coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id);
        if new.related_payment_evidence_id is null then
          v_indicators := v_indicators || jsonb_build_array('RELATED_PAYMENT_EVIDENCE_MISSING');
        else
          select * into v_related_payment
          from public.mission_payment_evidence
          where id=new.related_payment_evidence_id
            and mission_id=new.mission_id
            and evidence_leg='PAYMENT_TO_15D';
          if not found then
            v_indicators := v_indicators || jsonb_build_array('RELATED_PAYMENT_EVIDENCE_NOT_FOUND');
          else
            v_expected_amount := v_related_payment.amount;
            v_expected_currency := v_related_payment.currency_code;
          end if;
        end if;
      else
        v_expected_payer := coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id);
        v_expected_recipient := v_declaration.expected_recipient_subject_id;
        v_expected_amount := v_declaration.expected_amount;
        v_expected_currency := v_declaration.currency_code;
      end if;

      if v_expected_payer is not null and new.payer_subject_id is distinct from v_expected_payer then
        v_indicators := v_indicators || jsonb_build_array('DECLARED_PAYER_MISMATCH');
      end if;
      if v_expected_recipient is not null and new.recipient_subject_id is distinct from v_expected_recipient then
        v_indicators := v_indicators || jsonb_build_array('DECLARED_RECIPIENT_MISMATCH');
      end if;
      if v_expected_currency is not null and upper(new.currency_code) is distinct from upper(v_expected_currency) then
        v_indicators := v_indicators || jsonb_build_array('DECLARED_CURRENCY_MISMATCH');
      end if;
      if v_expected_amount is not null then
        if new.evidence_leg='SOURCE_TO_BROKER' and abs(new.amount-v_expected_amount)>0.01 then
          v_indicators := v_indicators || jsonb_build_array('SOURCE_TO_BROKER_AMOUNT_MISMATCH');
        elsif new.evidence_leg='PAYMENT_TO_15D' and new.amount-v_expected_amount>0.01 then
          v_indicators := v_indicators || jsonb_build_array('DECLARED_AMOUNT_EXCEEDED');
        end if;
      end if;
    end if;
  end if;

  if new.transaction_status in ('DISPUTED','REVERSED','FAILED')
     or new.verification_status in ('EXCEPTION','REJECTED','REVERSED') then
    v_indicators := v_indicators || jsonb_build_array('PAYMENT_EVIDENCE_STATUS_REQUIRES_REVIEW');
  end if;

  if jsonb_array_length(v_indicators)>0 then
    v_status := 'REVIEW_REQUIRED';
  end if;

  insert into public.mission_aml_transaction_observations
    (mission_id,payment_evidence_id,payer_subject_id,recipient_subject_id,
     provider_code,external_transaction_reference,amount,currency_code,risk_indicators,status)
  values
    (new.mission_id,new.id,new.payer_subject_id,new.recipient_subject_id,
     null,new.external_transaction_reference,new.amount,new.currency_code,v_indicators,v_status)
  on conflict (payment_evidence_id) do nothing;

  return new;
end;
$function$;

drop trigger if exists trg_capture_payment_evidence_aml_observation on public.mission_payment_evidence;
create trigger trg_capture_payment_evidence_aml_observation
after insert on public.mission_payment_evidence
for each row execute function private.capture_payment_evidence_aml_observation();


-- Preserve every later settlement/verification state transition as an AML audit
-- event. The initial observation above is never rewritten to make a transaction
-- appear retrospectively clean.
create or replace function private.audit_payment_evidence_aml_state_change()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  if old.transaction_status is not distinct from new.transaction_status
     and old.verification_status is not distinct from new.verification_status then
    return new;
  end if;

  insert into public.mission_aml_audit_events
    (mission_id,payment_evidence_id,event_type,actor_type,actor_id,
     previous_status,new_status,reason_code,evidence_hash,event_metadata)
  values
    (new.mission_id,new.id,'PAYMENT_EVIDENCE_STATE_CHANGED','SYSTEM','DATABASE_TRIGGER',
     old.transaction_status||'/'||old.verification_status,
     new.transaction_status||'/'||new.verification_status,
     'PAYMENT_EVIDENCE_STATE_CHANGED',new.evidence_sha256,
     jsonb_build_object(
       'evidence_leg',new.evidence_leg,
       'source_type',new.source_type,
       'previous_transaction_status',old.transaction_status,
       'new_transaction_status',new.transaction_status,
       'previous_verification_status',old.verification_status,
       'new_verification_status',new.verification_status
     ));

  insert into public.mission_integrity_events
    (mission_id,domain,event_type,previous_status,new_status,actor_type,actor_id,
     reason_code,event_payload)
  values
    (new.mission_id,'AML','PAYMENT_EVIDENCE_STATE_CHANGED',
     old.transaction_status||'/'||old.verification_status,
     new.transaction_status||'/'||new.verification_status,
     'SYSTEM','DATABASE_TRIGGER','PAYMENT_EVIDENCE_STATE_CHANGED',
     jsonb_build_object('payment_evidence_id',new.id,'evidence_leg',new.evidence_leg));

  return new;
end;
$function$;

drop trigger if exists trg_audit_payment_evidence_aml_state_change on public.mission_payment_evidence;
create trigger trg_audit_payment_evidence_aml_state_change
after update of transaction_status,verification_status on public.mission_payment_evidence
for each row execute function private.audit_payment_evidence_aml_state_change();
