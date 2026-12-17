-- One verified settled transaction reference cannot fund two evidence rows
-- for the same mission, leg and provider/source namespace.
create unique index if not exists mission_payment_evidence_verified_reference_uidx
  on public.mission_payment_evidence (
    mission_id,
    evidence_leg,
    coalesce(nullif(verification_metadata->>'provider_code',''),source_type),
    lower(external_transaction_reference)
  )
  where verification_status='VERIFIED'
    and transaction_status='SETTLED'
    and external_transaction_reference is not null;

-- Bind a Mission Integrity payment evidence item to the exact independently
-- verified transaction, not merely another settled transaction with the same
-- amount and currency.

create or replace function public.record_mission_payment_evidence_verification(
  p_evidence_id uuid,
  p_verification_status text,
  p_transaction_status text,
  p_verified_payer_subject_id uuid,
  p_funding_source_subject_id uuid,
  p_recipient_subject_id uuid,
  p_bank_transaction_evidence_id uuid default null,
  p_collection_transaction_id uuid default null,
  p_payment_transaction_id uuid default null,
  p_provider_code text default null,
  p_provider_reference text default null,
  p_provider_signature_verified boolean default false,
  p_payer_ownership_verified boolean default false,
  p_actor_type text default 'SYSTEM',
  p_actor_id text default null
)
returns jsonb language plpgsql set search_path=''
as $function$
declare
  v_evidence public.mission_payment_evidence%rowtype;
  v_declaration public.mission_payment_declarations%rowtype;
  v_bank public.bank_transaction_evidence%rowtype;
  v_linked_bank public.bank_transaction_evidence%rowtype;
  v_collection public.financial_collection_transactions%rowtype;
  v_payment public.payment_transactions%rowtype;
  v_source_type text;
  v_expected_reference text;
  v_source_timestamp timestamptz;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_verification_status is null or p_verification_status not in ('VERIFIED','EXCEPTION','REJECTED','REVERSED','PENDING') then raise exception 'INVALID_PAYMENT_EVIDENCE_STATUS'; end if;
  if p_transaction_status is null or p_transaction_status not in ('SETTLED','FAILED','REVERSED','DISPUTED','UNVERIFIED','PENDING') then raise exception 'INVALID_PAYMENT_TRANSACTION_STATUS'; end if;
  if num_nonnulls(p_bank_transaction_evidence_id,p_collection_transaction_id,p_payment_transaction_id)>1 then raise exception 'AMBIGUOUS_PAYMENT_EVIDENCE_SOURCE'; end if;
  if coalesce(p_actor_type,'SYSTEM')='PROVIDER' and p_provider_signature_verified is not true then raise exception 'VERIFIED_PROVIDER_SIGNATURE_REQUIRED'; end if;

  select * into v_evidence from public.mission_payment_evidence where id=p_evidence_id for update;
  if not found then raise exception 'MISSION_PAYMENT_EVIDENCE_NOT_FOUND'; end if;
  if v_evidence.evidence_leg <> 'PAYMENT_TO_15D' then raise exception 'PAYMENT_TO_15D_EVIDENCE_REQUIRED'; end if;
  select * into v_declaration from public.mission_payment_declarations where id=v_evidence.declaration_id;
  if not found then raise exception 'MISSION_PAYMENT_DECLARATION_NOT_FOUND'; end if;

  if p_verification_status='VERIFIED' then
    if p_transaction_status <> 'SETTLED' then raise exception 'SETTLED_TRANSACTION_REQUIRED'; end if;
    if p_verified_payer_subject_id is null or p_funding_source_subject_id is null or p_payer_ownership_verified is not true then
      raise exception 'VERIFIED_PAYER_AND_SOURCE_OF_FUNDS_REQUIRED';
    end if;
    if p_verified_payer_subject_id is distinct from coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id)
       or p_funding_source_subject_id is distinct from v_declaration.expected_payer_subject_id
       or (v_declaration.expected_recipient_subject_id is not null and p_recipient_subject_id is distinct from v_declaration.expected_recipient_subject_id) then
      raise exception 'DECLARED_PAYMENT_PARTY_MISMATCH';
    end if;

    v_expected_reference := nullif(btrim(v_evidence.external_transaction_reference),'');
    if v_expected_reference is null then raise exception 'DECLARED_TRANSACTION_REFERENCE_REQUIRED'; end if;
    if v_evidence.transaction_at is null then raise exception 'DECLARED_TRANSACTION_TIME_REQUIRED'; end if;

    if p_bank_transaction_evidence_id is not null then
      select * into v_bank from public.bank_transaction_evidence where id=p_bank_transaction_evidence_id;
      if not found or v_bank.transaction_status not in ('SETTLED','SUCCESS','COMPLETED')
        or abs(v_bank.amount-v_evidence.amount)>0.01 or coalesce(upper(v_bank.currency),'')<>upper(v_evidence.currency_code) then
        raise exception 'BANK_TRANSACTION_EVIDENCE_MISMATCH';
      end if;
      if v_expected_reference is distinct from nullif(btrim(v_bank.external_transaction_id),'')
        and v_expected_reference is distinct from nullif(btrim(v_bank.provider_reference),'')
        and v_expected_reference is distinct from nullif(btrim(v_bank.bank_reference),'') then
        raise exception 'BANK_TRANSACTION_REFERENCE_MISMATCH';
      end if;
      v_source_timestamp := coalesce(v_bank.occurred_at,v_bank.initiated_at,v_bank.settled_at);
      if v_source_timestamp is null or abs(extract(epoch from (v_source_timestamp-v_evidence.transaction_at)))>172800 then
        raise exception 'BANK_TRANSACTION_TIME_MISMATCH';
      end if;
      v_source_type := 'BANK_EVIDENCE';

    elsif p_collection_transaction_id is not null then
      select * into v_collection from public.financial_collection_transactions where id=p_collection_transaction_id;
      if not found or v_collection.collection_status not in ('SETTLED','POSTED','COMPLETED')
        or abs(v_collection.amount-v_evidence.amount)>0.01 or coalesce(upper(v_collection.currency_code),'')<>upper(v_evidence.currency_code) then
        raise exception 'VIRTUAL_ACCOUNT_COLLECTION_MISMATCH';
      end if;
      if v_expected_reference is distinct from nullif(btrim(v_collection.provider_transaction_reference),'')
        and v_expected_reference is distinct from nullif(btrim(v_collection.payment_reference),'') then
        raise exception 'VIRTUAL_ACCOUNT_TRANSACTION_REFERENCE_MISMATCH';
      end if;
      v_source_timestamp := v_collection.occurred_at;
      if v_source_timestamp is null or abs(extract(epoch from (v_source_timestamp-v_evidence.transaction_at)))>172800 then
        raise exception 'VIRTUAL_ACCOUNT_TRANSACTION_TIME_MISMATCH';
      end if;
      v_source_type := 'VIRTUAL_ACCOUNT_COLLECTION';

    elsif p_payment_transaction_id is not null then
      select * into v_payment from public.payment_transactions where id=p_payment_transaction_id;
      if not found or upper(v_payment.status) not in ('SETTLED','SUCCESS','COMPLETED')
        or v_payment.mission_id is distinct from v_evidence.mission_id
        or abs(v_payment.amount_raw-v_evidence.amount)>0.01 or coalesce(upper(v_payment.cur),'')<>upper(v_evidence.currency_code) then
        raise exception 'PAYMENT_PROVIDER_TRANSACTION_MISMATCH';
      end if;
      if v_payment.bank_evidence_id is not null then
        select * into v_linked_bank from public.bank_transaction_evidence where id=v_payment.bank_evidence_id;
        if not found or v_linked_bank.transaction_status not in ('SETTLED','SUCCESS','COMPLETED')
          or abs(v_linked_bank.amount-v_evidence.amount)>0.01
          or coalesce(upper(v_linked_bank.currency),'')<>upper(v_evidence.currency_code)
          or (v_expected_reference is distinct from nullif(btrim(v_linked_bank.external_transaction_id),'')
            and v_expected_reference is distinct from nullif(btrim(v_linked_bank.provider_reference),'')
            and v_expected_reference is distinct from nullif(btrim(v_linked_bank.bank_reference),'')) then
          raise exception 'PAYMENT_TRANSACTION_LINKED_BANK_EVIDENCE_MISMATCH';
        end if;
        v_source_timestamp := coalesce(v_linked_bank.occurred_at,v_linked_bank.initiated_at,v_linked_bank.settled_at);
        if v_source_timestamp is null or abs(extract(epoch from (v_source_timestamp-v_evidence.transaction_at)))>172800 then
          raise exception 'PAYMENT_TRANSACTION_LINKED_BANK_TIME_MISMATCH';
        end if;
      elsif p_provider_signature_verified is not true
        or nullif(btrim(p_provider_reference),'') is distinct from v_expected_reference
        or nullif(btrim(p_provider_code),'') is null then
        raise exception 'SIGNED_PROVIDER_TRANSACTION_REFERENCE_REQUIRED';
      end if;
      v_source_type := 'PROVIDER_CONFIRMED';

    elsif p_provider_signature_verified is true
      and nullif(btrim(p_provider_reference),'') is not null
      and nullif(btrim(p_provider_code),'') is not null then
      if nullif(btrim(p_provider_reference),'') is distinct from v_expected_reference then
        raise exception 'PROVIDER_TRANSACTION_REFERENCE_MISMATCH';
      end if;
      v_source_type := 'PROVIDER_CONFIRMED';
    else
      raise exception 'INDEPENDENT_SETTLEMENT_EVIDENCE_REQUIRED';
    end if;
  else
    v_source_type := v_evidence.source_type;
  end if;

  update public.mission_payment_evidence
  set payer_subject_id=coalesce(p_verified_payer_subject_id,payer_subject_id),
      funding_source_subject_id=coalesce(p_funding_source_subject_id,funding_source_subject_id),
      recipient_subject_id=coalesce(p_recipient_subject_id,recipient_subject_id),
      bank_transaction_evidence_id=coalesce(p_bank_transaction_evidence_id,bank_transaction_evidence_id),
      collection_transaction_id=coalesce(p_collection_transaction_id,collection_transaction_id),
      payment_transaction_id=coalesce(p_payment_transaction_id,payment_transaction_id),
      source_type=v_source_type,
      transaction_status=p_transaction_status,
      verification_status=p_verification_status,
      verified_at=case when p_verification_status='VERIFIED' then now() else null end,
      verification_metadata=coalesce(verification_metadata,'{}'::jsonb)||jsonb_build_object(
        'verification_actor_type',p_actor_type,'verification_actor_id',p_actor_id,
        'provider_code',p_provider_code,'provider_reference',p_provider_reference,
        'provider_signature_verified',p_provider_signature_verified,
        'payer_ownership_verified',p_payer_ownership_verified)
  where id=p_evidence_id;

  if p_verification_status='VERIFIED' then
    insert into public.mission_aml_transaction_observations
      (mission_id,payment_evidence_id,payer_subject_id,recipient_subject_id,provider_code,
       external_transaction_reference,amount,currency_code,status)
    values
      (v_evidence.mission_id,p_evidence_id,p_verified_payer_subject_id,p_recipient_subject_id,
       p_provider_code,coalesce(nullif(btrim(p_provider_reference),''),v_evidence.external_transaction_reference),v_evidence.amount,v_evidence.currency_code,'OBSERVED')
    on conflict (payment_evidence_id) do nothing;
  end if;

  return jsonb_build_object('success',true,'evidence_id',p_evidence_id,
    'verification_status',p_verification_status,'transaction_status',p_transaction_status,'source_type',v_source_type);
end;
$function$;
