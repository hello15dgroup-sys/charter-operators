-- Distinguish funds paid to 15D from funds originally collected by a broker.
alter table public.mission_payment_evidence
  add column if not exists evidence_leg text not null default 'PAYMENT_TO_15D'
    check (evidence_leg in ('PAYMENT_TO_15D','SOURCE_TO_BROKER')),
  add column if not exists related_payment_evidence_id uuid references public.mission_payment_evidence(id);

create index if not exists mission_payment_evidence_leg_idx
  on public.mission_payment_evidence (mission_id,declaration_id,evidence_leg,created_at desc);

create or replace function private.enforce_source_of_funds_evidence_verification()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  if new.evidence_leg='SOURCE_TO_BROKER' and new.verification_status='VERIFIED'
     and (coalesce(new.verification_metadata->>'verification_path','')<>'SOURCE_OF_FUNDS_MANUAL'
       or coalesce(new.verification_metadata->>'independent_confirmation','false')<>'true') then
    raise exception 'SOURCE_OF_FUNDS_INDEPENDENT_REVIEW_REQUIRED';
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_source_of_funds_evidence_review_guard on public.mission_payment_evidence;
create trigger trg_source_of_funds_evidence_review_guard
before insert or update on public.mission_payment_evidence
for each row execute function private.enforce_source_of_funds_evidence_verification();

create or replace function public.record_mission_source_of_funds_evidence_review(
  p_source_evidence_id uuid,
  p_status text,
  p_reason_code text,
  p_evidence_reference text,
  p_actor_type text,
  p_actor_id text
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare
  v_source public.mission_payment_evidence%rowtype;
  v_payment public.mission_payment_evidence%rowtype;
  v_declaration public.mission_payment_declarations%rowtype;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' and current_user<>'postgres' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;
  if p_status is null or p_status not in ('VERIFIED','EXCEPTION','REJECTED') then
    raise exception 'INVALID_SOURCE_OF_FUNDS_REVIEW_STATUS';
  end if;
  if p_actor_type is null or p_actor_type not in ('ICC_COMPLIANCE','SYSTEM') then
    raise exception 'SOURCE_OF_FUNDS_REVIEW_AUTHORITY_REQUIRED';
  end if;
  if nullif(btrim(p_reason_code),'') is null or nullif(btrim(p_evidence_reference),'') is null then
    raise exception 'SOURCE_OF_FUNDS_REVIEW_EVIDENCE_REQUIRED';
  end if;

  select * into v_source from public.mission_payment_evidence where id=p_source_evidence_id for update;
  if not found or v_source.evidence_leg<>'SOURCE_TO_BROKER' then
    raise exception 'SOURCE_OF_FUNDS_EVIDENCE_NOT_FOUND';
  end if;
  if v_source.related_payment_evidence_id is null then raise exception 'RELATED_PAYMENT_EVIDENCE_REQUIRED'; end if;
  select * into v_payment from public.mission_payment_evidence where id=v_source.related_payment_evidence_id;
  if not found or v_payment.evidence_leg<>'PAYMENT_TO_15D' or v_payment.declaration_id<>v_source.declaration_id then
    raise exception 'RELATED_PAYMENT_EVIDENCE_MISMATCH';
  end if;
  select * into v_declaration from public.mission_payment_declarations where id=v_source.declaration_id;
  if not found then raise exception 'PAYMENT_DECLARATION_NOT_FOUND'; end if;

  if v_source.payer_subject_id is distinct from v_declaration.expected_payer_subject_id
     or v_source.recipient_subject_id is distinct from coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id)
     or not exists(select 1 from public.mission_party_roles where mission_id=v_source.mission_id and subject_id=v_source.payer_subject_id and verification_status='VERIFIED')
     or not exists(select 1 from public.mission_party_roles where mission_id=v_source.mission_id and subject_id=v_source.recipient_subject_id and verification_status='VERIFIED')
     or abs(v_source.amount-v_payment.amount)>0.01
     or upper(v_source.currency_code)<>upper(v_payment.currency_code) then
    raise exception 'SOURCE_OF_FUNDS_PARTY_OR_AMOUNT_MISMATCH';
  end if;

  update public.mission_payment_evidence
  set source_type=case when p_status='VERIFIED' then 'MANUAL_REVIEW' else source_type end,
      verification_status=p_status,
      transaction_status=case when p_status='VERIFIED' then 'SETTLED' when p_status='REJECTED' then 'FAILED' else 'DISPUTED' end,
      verified_at=case when p_status='VERIFIED' then now() else null end,
      verification_metadata=coalesce(verification_metadata,'{}'::jsonb)||jsonb_build_object(
        'verification_path','SOURCE_OF_FUNDS_MANUAL',
        'independent_confirmation',p_status='VERIFIED',
        'verification_reason_code',p_reason_code,
        'verification_evidence_reference',p_evidence_reference,
        'verification_actor_type',p_actor_type,
        'verification_actor_id',p_actor_id)
  where id=p_source_evidence_id;

  if p_status='VERIFIED' then
    insert into public.mission_aml_transaction_observations
      (mission_id,payment_evidence_id,payer_subject_id,recipient_subject_id,
       external_transaction_reference,amount,currency_code,status)
    values
      (v_source.mission_id,p_source_evidence_id,v_source.payer_subject_id,v_source.recipient_subject_id,
       v_source.external_transaction_reference,v_source.amount,v_source.currency_code,'OBSERVED')
    on conflict (payment_evidence_id) do nothing;
  end if;

  return jsonb_build_object('success',true,'source_evidence_id',p_source_evidence_id,'status',p_status);
end;
$function$;
revoke all on function public.record_mission_source_of_funds_evidence_review(uuid,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_source_of_funds_evidence_review(uuid,text,text,text,text,text) to service_role;


create or replace function private.enforce_broker_collection_source_evidence()
returns trigger
language plpgsql
set search_path=''
as $function$
declare
  v_declaration public.mission_payment_declarations%rowtype;
begin
  if new.evidence_leg='PAYMENT_TO_15D' and new.verification_status='VERIFIED' then
    select * into v_declaration from public.mission_payment_declarations where id=new.declaration_id;
    if not found then raise exception 'PAYMENT_DECLARATION_NOT_FOUND'; end if;
    if v_declaration.expected_payer_subject_id is distinct from
       coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id) then
      if not exists (
        select 1 from public.mission_payment_evidence source
        where source.related_payment_evidence_id=new.id
          and source.evidence_leg='SOURCE_TO_BROKER'
          and source.verification_status='VERIFIED'
          and source.transaction_status='SETTLED'
          and source.source_type='MANUAL_REVIEW'
          and source.verification_metadata->>'independent_confirmation'='true'
          and source.payer_subject_id=v_declaration.expected_payer_subject_id
          and source.recipient_subject_id=coalesce(v_declaration.expected_remitter_subject_id,v_declaration.expected_payer_subject_id)
          and abs(source.amount-new.amount)<=0.01
          and upper(source.currency_code)=upper(new.currency_code)
      ) then
        raise exception 'BROKER_SOURCE_OF_FUNDS_EVIDENCE_REQUIRED';
      end if;
    end if;
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_broker_collection_source_evidence_required on public.mission_payment_evidence;
create trigger trg_broker_collection_source_evidence_required
before insert or update on public.mission_payment_evidence
for each row execute function private.enforce_broker_collection_source_evidence();
