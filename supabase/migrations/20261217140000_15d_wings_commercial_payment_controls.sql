-- Commercial relationship confirmation and payment-role separation.
alter table public.mission_payment_declarations
  add column if not exists expected_remitter_subject_id uuid references public.identity_subjects(id),
  add column if not exists submission_idempotency_key text;
alter table public.mission_commercial_engagements
  add column if not exists submission_idempotency_key text;
alter table public.mission_payment_evidence
  add column if not exists submission_idempotency_key text;
alter table public.mission_payment_evidence
  add column if not exists funding_source_subject_id uuid references public.identity_subjects(id);

create unique index if not exists mission_commercial_engagement_idempotency_uidx on public.mission_commercial_engagements (submission_idempotency_key) where submission_idempotency_key is not null;
create unique index if not exists mission_payment_declaration_idempotency_uidx on public.mission_payment_declarations (submission_idempotency_key) where submission_idempotency_key is not null;
create unique index if not exists mission_payment_evidence_idempotency_uidx on public.mission_payment_evidence (submission_idempotency_key) where submission_idempotency_key is not null;

create table if not exists public.mission_commercial_engagement_confirmations (
  id uuid primary key default gen_random_uuid(),
  engagement_id uuid not null references public.mission_commercial_engagements(id),
  mission_id text not null references public.missions(id),
  confirmation_method text not null check (confirmation_method in ('INDEPENDENT_EMAIL','PHONE','SIGNED_BPEA','CORPORATE_CHANNEL','OTHER')),
  contact_source text not null check (contact_source in ('INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED','BROKER_SUPPLIED_ONLY')),
  contact_reference_hash text,
  confirmation_result text not null check (confirmation_result in ('CONFIRMED','DISPUTED','UNREACHABLE','NOT_CONFIRMED')),
  authority_result text not null check (authority_result in ('VERIFIED','EXCEPTION','PENDING','NOT_APPLICABLE')),
  evidence_reference text not null,
  verified_by_actor_type text not null,
  verified_by_actor_id text not null,
  created_at timestamptz not null default now(),
  check (contact_reference_hash is null or contact_reference_hash ~ '^[a-fA-F0-9]{64}$'),
  check (confirmation_result <> 'CONFIRMED' or contact_source <> 'BROKER_SUPPLIED_ONLY'),
  check (authority_result <> 'VERIFIED' or length(btrim(evidence_reference)) > 0)
);
create index if not exists mission_commercial_confirmation_engagement_idx
  on public.mission_commercial_engagement_confirmations (engagement_id,created_at desc);

alter table public.mission_commercial_engagement_confirmations enable row level security;
revoke all on public.mission_commercial_engagement_confirmations from anon,authenticated;
grant select,insert on public.mission_commercial_engagement_confirmations to service_role;

create or replace function private.record_mission_integrity_domain_event()
returns trigger
language plpgsql
set search_path=''
as $function$
declare
  v_domain text;
  v_mission_id text;
  v_old_status text;
  v_new_status text;
  v_record_id text;
begin
  v_mission_id := coalesce(to_jsonb(new)->>'mission_id',to_jsonb(old)->>'mission_id');
  v_record_id := coalesce(to_jsonb(new)->>'id',to_jsonb(old)->>'id');
  v_domain := case tg_table_name
    when 'mission_commercial_engagements' then 'COMMERCIAL'
    when 'mission_commercial_engagement_confirmations' then 'COMMERCIAL'
    when 'mission_payment_declaration_confirmations' then 'PAYMENT'
    when 'mission_payment_declarations' then 'PAYMENT'
    when 'mission_payment_evidence' then 'PAYMENT'
    when 'mission_refund_entitlements' then 'MCF'
    else 'OVERALL'
  end;
  v_old_status := coalesce(to_jsonb(old)->>'status',to_jsonb(old)->>'declaration_status',to_jsonb(old)->>'verification_status');
  v_new_status := coalesce(to_jsonb(new)->>'status',to_jsonb(new)->>'declaration_status',to_jsonb(new)->>'verification_status');
  insert into public.mission_integrity_events
    (mission_id,domain,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_payload)
  values
    (v_mission_id,v_domain,tg_table_name||'_'||lower(tg_op),v_old_status,v_new_status,
     'SYSTEM','DATABASE_TRIGGER','DOMAIN_RECORD_CHANGED',jsonb_build_object('record_id',v_record_id,'table',tg_table_name));
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$function$;

drop trigger if exists trg_integrity_engagement_event on public.mission_commercial_engagements;
create trigger trg_integrity_engagement_event after insert or update on public.mission_commercial_engagements
for each row execute function private.record_mission_integrity_domain_event();
create table if not exists public.mission_payment_declaration_confirmations (
  id uuid primary key default gen_random_uuid(),
  declaration_id uuid not null references public.mission_payment_declarations(id),
  mission_id text not null references public.missions(id),
  confirmation_method text not null check (confirmation_method in ('INDEPENDENT_EMAIL','PHONE','SIGNED_BPEA','CORPORATE_CHANNEL','OTHER')),
  contact_source text not null check (contact_source in ('INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED','BROKER_SUPPLIED_ONLY')),
  contact_reference_hash text,
  confirmation_result text not null check (confirmation_result in ('CONFIRMED','DISPUTED','UNREACHABLE','NOT_CONFIRMED')),
  evidence_reference text not null,
  verified_by_actor_type text not null,
  verified_by_actor_id text not null,
  created_at timestamptz not null default now(),
  check (contact_reference_hash is null or contact_reference_hash ~ '^[a-fA-F0-9]{64} on public.mission_commercial_engagement_confirmations;
create trigger trg_integrity_commercial_confirmation_event after insert on public.mission_commercial_engagement_confirmations
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_payment_confirmation_event on public.mission_payment_declaration_confirmations;
create trigger trg_integrity_payment_confirmation_event after insert on public.mission_payment_declaration_confirmations
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_payment_declaration_event on public.mission_payment_declarations;
create trigger trg_integrity_payment_declaration_event after insert or update on public.mission_payment_declarations
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_payment_evidence_event on public.mission_payment_evidence;
create trigger trg_integrity_payment_evidence_event after insert or update on public.mission_payment_evidence
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_refund_entitlement_event on public.mission_refund_entitlements;
create trigger trg_integrity_refund_entitlement_event after insert or update on public.mission_refund_entitlements
for each row execute function private.record_mission_integrity_domain_event();

create or replace function public.record_mission_commercial_engagement_review(
  p_engagement_id uuid,
  p_confirmation_method text,
  p_contact_source text,
  p_contact_reference_hash text,
  p_confirmation_result text,
  p_authority_result text,
  p_evidence_reference text,
  p_actor_type text,
  p_actor_id text
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare v_engagement public.mission_commercial_engagements%rowtype; v_status text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_confirmation_result='CONFIRMED' and p_contact_source='BROKER_SUPPLIED_ONLY' then
    raise exception 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED';
  end if;
  if p_authority_result='VERIFIED' and nullif(btrim(p_evidence_reference),'') is null then
    raise exception 'SIGNATORY_AUTHORITY_EVIDENCE_REQUIRED';
  end if;
  select * into v_engagement from public.mission_commercial_engagements where id=p_engagement_id for update;
  if not found then raise exception 'COMMERCIAL_ENGAGEMENT_NOT_FOUND'; end if;
  if v_engagement.status in ('REJECTED','REVOKED','EXPIRED','SUPERSEDED') then raise exception 'COMMERCIAL_ENGAGEMENT_TERMINAL'; end if;

  v_status := case
    when p_confirmation_result='DISPUTED' then 'CONFLICT'
    when p_confirmation_result='CONFIRMED' and p_authority_result in ('VERIFIED','NOT_APPLICABLE') then 'VERIFIED'
    when p_confirmation_result='CONFIRMED' then 'PENDING_AUTHORITY_REVIEW'
    else 'PENDING_PRINCIPAL_CONFIRMATION'
  end;

  insert into public.mission_commercial_engagement_confirmations
    (engagement_id,mission_id,confirmation_method,contact_source,contact_reference_hash,
     confirmation_result,authority_result,evidence_reference,verified_by_actor_type,verified_by_actor_id)
  values
    (p_engagement_id,v_engagement.mission_id,p_confirmation_method,p_contact_source,p_contact_reference_hash,
     p_confirmation_result,p_authority_result,p_evidence_reference,p_actor_type,p_actor_id);

  update public.mission_commercial_engagements
  set status=v_status,
      principal_confirmation_status=case when p_confirmation_result='CONFIRMED' then 'CONFIRMED'
        when p_confirmation_result='DISPUTED' then 'DISPUTED' else principal_confirmation_status end,
      principal_confirmed_at=case when p_confirmation_result='CONFIRMED' then now() else principal_confirmed_at end,
      signatory_authority_status=p_authority_result,
      updated_at=now()
  where id=p_engagement_id;

  return jsonb_build_object('success',true,'engagement_id',p_engagement_id,'status',v_status);
end;
$function$;
revoke all on function public.record_mission_commercial_engagement_review(uuid,text,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_commercial_engagement_review(uuid,text,text,text,text,text,text,text,text) to service_role;


create table if not exists public.mission_payment_declaration_confirmations (
  id uuid primary key default gen_random_uuid(),
  declaration_id uuid not null references public.mission_payment_declarations(id),
  mission_id text not null references public.missions(id),
  confirmation_method text not null check (confirmation_method in ('INDEPENDENT_EMAIL','PHONE','SIGNED_BPEA','CORPORATE_CHANNEL','OTHER')),
  contact_source text not null check (contact_source in ('INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED','BROKER_SUPPLIED_ONLY')),
  contact_reference_hash text,
  confirmation_result text not null check (confirmation_result in ('CONFIRMED','DISPUTED','UNREACHABLE','NOT_CONFIRMED')),
  evidence_reference text not null,
  verified_by_actor_type text not null,
  verified_by_actor_id text not null,
  created_at timestamptz not null default now(),
  check (contact_reference_hash is null or contact_reference_hash ~ '^[a-fA-F0-9]{64}$'),
  check (confirmation_result <> 'CONFIRMED' or contact_source <> 'BROKER_SUPPLIED_ONLY')
);
alter table public.mission_payment_declaration_confirmations enable row level security;
revoke all on public.mission_payment_declaration_confirmations from anon,authenticated;
grant select,insert on public.mission_payment_declaration_confirmations to service_role;

create table if not exists public.mission_financial_authority_assignments (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid not null references auth.users(id),
  authority_role text not null check (authority_role in ('STRATEGIC_LEAD')),
  is_active boolean not null default true,
  granted_by_auth_user_id uuid references auth.users(id),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (auth_user_id,authority_role)
);
alter table public.mission_financial_authority_assignments enable row level security;
revoke all on public.mission_financial_authority_assignments from anon,authenticated;
grant select,insert,update on public.mission_financial_authority_assignments to service_role;

alter table public.mission_refund_entitlements
  add column if not exists basis_engagement_id uuid references public.mission_commercial_engagements(id),
  add column if not exists authority_evidence_reference text;

create or replace function public.record_mission_payment_declaration_confirmation(
  p_declaration_id uuid,
  p_confirmation_method text,
  p_contact_source text,
  p_contact_reference_hash text,
  p_confirmation_result text,
  p_evidence_reference text,
  p_actor_type text,
  p_actor_id text
)
returns jsonb language plpgsql set search_path=''
as $function$
declare v_declaration public.mission_payment_declarations%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_confirmation_result='CONFIRMED' and p_contact_source='BROKER_SUPPLIED_ONLY' then raise exception 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED'; end if;
  if nullif(btrim(p_evidence_reference),'') is null then raise exception 'PRINCIPAL_CONFIRMATION_EVIDENCE_REQUIRED'; end if;
  select * into v_declaration from public.mission_payment_declarations where id=p_declaration_id for update;
  if not found then raise exception 'PAYMENT_DECLARATION_NOT_FOUND'; end if;
  if v_declaration.declaration_status in ('SUPERSEDED','REVOKED') then raise exception 'PAYMENT_DECLARATION_TERMINAL'; end if;

  insert into public.mission_payment_declaration_confirmations
    (declaration_id,mission_id,confirmation_method,contact_source,contact_reference_hash,confirmation_result,evidence_reference,verified_by_actor_type,verified_by_actor_id)
  values
    (p_declaration_id,v_declaration.mission_id,p_confirmation_method,p_contact_source,p_contact_reference_hash,p_confirmation_result,p_evidence_reference,p_actor_type,p_actor_id);

  update public.mission_payment_declarations
  set declaration_status=case when p_confirmation_result='CONFIRMED' then 'CONFIRMED'
      when p_confirmation_result='DISPUTED' then 'EXCEPTION' else 'DECLARED' end,
      confirmed_at=case when p_confirmation_result='CONFIRMED' then now() else confirmed_at end,
      updated_at=now()
  where id=p_declaration_id;

  return jsonb_build_object('success',true,'declaration_id',p_declaration_id,
    'declaration_status',case when p_confirmation_result='CONFIRMED' then 'CONFIRMED'
      when p_confirmation_result='DISPUTED' then 'EXCEPTION' else 'DECLARED' end);
end;
$function$;
revoke all on function public.record_mission_payment_declaration_confirmation(uuid,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_payment_declaration_confirmation(uuid,text,text,text,text,text,text,text) to service_role;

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
  v_collection public.financial_collection_transactions%rowtype;
  v_payment public.payment_transactions%rowtype;
  v_source_type text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_verification_status is null or p_verification_status not in ('VERIFIED','EXCEPTION','REJECTED','REVERSED','PENDING') then raise exception 'INVALID_PAYMENT_EVIDENCE_STATUS'; end if;
  if p_transaction_status is null or p_transaction_status not in ('SETTLED','FAILED','REVERSED','DISPUTED','UNVERIFIED','PENDING') then raise exception 'INVALID_PAYMENT_TRANSACTION_STATUS'; end if;

  select * into v_evidence from public.mission_payment_evidence where id=p_evidence_id for update;
  if not found then raise exception 'MISSION_PAYMENT_EVIDENCE_NOT_FOUND'; end if;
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
    if p_bank_transaction_evidence_id is not null then
      select * into v_bank from public.bank_transaction_evidence where id=p_bank_transaction_evidence_id;
      if not found or v_bank.transaction_status not in ('SETTLED','SUCCESS','COMPLETED')
        or abs(v_bank.amount-v_evidence.amount)>0.01 or upper(v_bank.currency)<>upper(v_evidence.currency_code) then
        raise exception 'BANK_TRANSACTION_EVIDENCE_MISMATCH';
      end if;
      v_source_type := 'BANK_EVIDENCE';
    elsif p_collection_transaction_id is not null then
      select * into v_collection from public.financial_collection_transactions where id=p_collection_transaction_id;
      if not found or v_collection.collection_status not in ('SETTLED','POSTED','COMPLETED')
        or abs(v_collection.amount-v_evidence.amount)>0.01 or upper(v_collection.currency_code)<>upper(v_evidence.currency_code) then
        raise exception 'VIRTUAL_ACCOUNT_COLLECTION_MISMATCH';
      end if;
      v_source_type := 'VIRTUAL_ACCOUNT_COLLECTION';
    elsif p_payment_transaction_id is not null then
      select * into v_payment from public.payment_transactions where id=p_payment_transaction_id;
      if not found or upper(v_payment.status) not in ('SETTLED','SUCCESS','COMPLETED')
        or abs(v_payment.amount_raw-v_evidence.amount)>0.01 or upper(v_payment.cur)<>upper(v_evidence.currency_code) then
        raise exception 'PAYMENT_PROVIDER_TRANSACTION_MISMATCH';
      end if;
      v_source_type := 'PROVIDER_CONFIRMED';
    elsif p_provider_signature_verified is true and nullif(btrim(p_provider_reference),'') is not null then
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
       p_provider_code,p_provider_reference,v_evidence.amount,v_evidence.currency_code,'OBSERVED')
    on conflict (payment_evidence_id) do nothing;
  end if;

  return jsonb_build_object('success',true,'evidence_id',p_evidence_id,
    'verification_status',p_verification_status,'transaction_status',p_transaction_status,'source_type',v_source_type);
end;
$function$;
revoke all on function public.record_mission_payment_evidence_verification(uuid,text,text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,boolean,boolean,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_payment_evidence_verification(uuid,text,text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,boolean,boolean,text,text) to service_role;

create or replace function public.record_mission_refund_entitlement(
  p_mission_id text,
  p_principal_subject_id uuid,
  p_original_payer_subject_id uuid,
  p_entitled_subject_id uuid,
  p_basis_type text,
  p_basis_evidence_id uuid,
  p_basis_engagement_id uuid,
  p_refund_route_type text,
  p_verification_reason text,
  p_authority_evidence_reference text,
  p_actor_type text,
  p_actor_id text,
  p_verified_by_auth_user_id uuid default null
)
returns jsonb language plpgsql set search_path=''
as $function$
declare
  v_payment public.mission_payment_evidence%rowtype;
  v_engagement public.mission_commercial_engagements%rowtype;
  v_entitlement_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_actor_type is null or p_actor_type not in ('STRATEGIC_LEAD','SYSTEM') then raise exception 'STRATEGIC_FINANCIAL_AUTHORITY_REQUIRED'; end if;
  if p_basis_type is null or p_basis_type not in ('ORIGINAL_FUNDING_SOURCE','COMMERCIAL_AGREEMENT','PRINCIPAL_INSTRUCTION','THIRD_PARTY_AUTHORITY','STRATEGIC_AUTHORITY_DECISION') then
    raise exception 'INVALID_REFUND_ENTITLEMENT_BASIS';
  end if;
  if p_basis_type='ORIGINAL_FUNDING_SOURCE' then
    if p_basis_evidence_id is null then raise exception 'ORIGINAL_PAYMENT_EVIDENCE_REQUIRED'; end if;
    select * into v_payment from public.mission_payment_evidence
    where id=p_basis_evidence_id and mission_id=p_mission_id and verification_status='VERIFIED' and transaction_status='SETTLED';
    if not found or coalesce(v_payment.funding_source_subject_id,v_payment.payer_subject_id) is distinct from p_entitled_subject_id then
      raise exception 'ORIGINAL_FUNDING_SOURCE_BENEFICIARY_MISMATCH';
    end if;
  elsif p_basis_type='COMMERCIAL_AGREEMENT' then
    if p_basis_engagement_id is null then raise exception 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED'; end if;
    select * into v_engagement from public.mission_commercial_engagements
    where id=p_basis_engagement_id and mission_id=p_mission_id and status='VERIFIED'
      and principal_confirmation_status='CONFIRMED'
      and signatory_authority_status in ('VERIFIED','NOT_APPLICABLE');
    if not found then raise exception 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED'; end if;
    if p_entitled_subject_id is distinct from p_principal_subject_id and nullif(btrim(p_authority_evidence_reference),'') is null then
      raise exception 'ALTERNATE_REFUND_BENEFICIARY_AUTHORITY_REQUIRED';
    end if;
  elsif nullif(btrim(p_authority_evidence_reference),'') is null then
    raise exception 'REFUND_AUTHORITY_EVIDENCE_REQUIRED';
  end if;
  if p_refund_route_type is null then raise exception 'REFUND_ROUTE_TYPE_REQUIRED'; end if;
  if p_refund_route_type <> 'ORIGINAL_SOURCE' and nullif(btrim(p_authority_evidence_reference),'') is null then
    raise exception 'ALTERNATE_REFUND_ROUTE_AUTHORITY_REQUIRED';
  end if;

  insert into public.mission_refund_entitlements
    (mission_id,principal_subject_id,original_payer_subject_id,entitled_subject_id,basis_type,
     basis_evidence_id,basis_engagement_id,refund_route_type,status,verification_reason,
     authority_evidence_reference,verified_by_auth_user_id,verified_at)
  values
    (p_mission_id,p_principal_subject_id,p_original_payer_subject_id,p_entitled_subject_id,p_basis_type,
     p_basis_evidence_id,p_basis_engagement_id,p_refund_route_type,'VERIFIED',p_verification_reason,
     p_authority_evidence_reference,p_verified_by_auth_user_id,now())
  returning id into v_entitlement_id;

  return jsonb_build_object('success',true,'entitlement_id',v_entitlement_id,'status','VERIFIED');
end;
$function$;
revoke all on function public.record_mission_refund_entitlement(text,uuid,uuid,uuid,text,uuid,uuid,text,text,text,text,text,uuid) from public,anon,authenticated;
grant execute on function public.record_mission_refund_entitlement(text,uuid,uuid,uuid,text,uuid,uuid,text,text,text,text,text,uuid) to service_role;
),
  check (confirmation_result <> 'CONFIRMED' or contact_source <> 'BROKER_SUPPLIED_ONLY')
);

drop trigger if exists trg_integrity_commercial_confirmation_event on public.mission_commercial_engagement_confirmations;
create trigger trg_integrity_commercial_confirmation_event after insert on public.mission_commercial_engagement_confirmations
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_payment_confirmation_event on public.mission_payment_declaration_confirmations;
create trigger trg_integrity_payment_confirmation_event after insert on public.mission_payment_declaration_confirmations
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_payment_declaration_event on public.mission_payment_declarations;
create trigger trg_integrity_payment_declaration_event after insert or update on public.mission_payment_declarations
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_payment_evidence_event on public.mission_payment_evidence;
create trigger trg_integrity_payment_evidence_event after insert or update on public.mission_payment_evidence
for each row execute function private.record_mission_integrity_domain_event();
drop trigger if exists trg_integrity_refund_entitlement_event on public.mission_refund_entitlements;
create trigger trg_integrity_refund_entitlement_event after insert or update on public.mission_refund_entitlements
for each row execute function private.record_mission_integrity_domain_event();

create or replace function public.record_mission_commercial_engagement_review(
  p_engagement_id uuid,
  p_confirmation_method text,
  p_contact_source text,
  p_contact_reference_hash text,
  p_confirmation_result text,
  p_authority_result text,
  p_evidence_reference text,
  p_actor_type text,
  p_actor_id text
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare v_engagement public.mission_commercial_engagements%rowtype; v_status text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_confirmation_result='CONFIRMED' and p_contact_source='BROKER_SUPPLIED_ONLY' then
    raise exception 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED';
  end if;
  if p_authority_result='VERIFIED' and nullif(btrim(p_evidence_reference),'') is null then
    raise exception 'SIGNATORY_AUTHORITY_EVIDENCE_REQUIRED';
  end if;
  select * into v_engagement from public.mission_commercial_engagements where id=p_engagement_id for update;
  if not found then raise exception 'COMMERCIAL_ENGAGEMENT_NOT_FOUND'; end if;
  if v_engagement.status in ('REJECTED','REVOKED','EXPIRED','SUPERSEDED') then raise exception 'COMMERCIAL_ENGAGEMENT_TERMINAL'; end if;

  v_status := case
    when p_confirmation_result='DISPUTED' then 'CONFLICT'
    when p_confirmation_result='CONFIRMED' and p_authority_result in ('VERIFIED','NOT_APPLICABLE') then 'VERIFIED'
    when p_confirmation_result='CONFIRMED' then 'PENDING_AUTHORITY_REVIEW'
    else 'PENDING_PRINCIPAL_CONFIRMATION'
  end;

  insert into public.mission_commercial_engagement_confirmations
    (engagement_id,mission_id,confirmation_method,contact_source,contact_reference_hash,
     confirmation_result,authority_result,evidence_reference,verified_by_actor_type,verified_by_actor_id)
  values
    (p_engagement_id,v_engagement.mission_id,p_confirmation_method,p_contact_source,p_contact_reference_hash,
     p_confirmation_result,p_authority_result,p_evidence_reference,p_actor_type,p_actor_id);

  update public.mission_commercial_engagements
  set status=v_status,
      principal_confirmation_status=case when p_confirmation_result='CONFIRMED' then 'CONFIRMED'
        when p_confirmation_result='DISPUTED' then 'DISPUTED' else principal_confirmation_status end,
      principal_confirmed_at=case when p_confirmation_result='CONFIRMED' then now() else principal_confirmed_at end,
      signatory_authority_status=p_authority_result,
      updated_at=now()
  where id=p_engagement_id;

  return jsonb_build_object('success',true,'engagement_id',p_engagement_id,'status',v_status);
end;
$function$;
revoke all on function public.record_mission_commercial_engagement_review(uuid,text,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_commercial_engagement_review(uuid,text,text,text,text,text,text,text,text) to service_role;


create table if not exists public.mission_payment_declaration_confirmations (
  id uuid primary key default gen_random_uuid(),
  declaration_id uuid not null references public.mission_payment_declarations(id),
  mission_id text not null references public.missions(id),
  confirmation_method text not null check (confirmation_method in ('INDEPENDENT_EMAIL','PHONE','SIGNED_BPEA','CORPORATE_CHANNEL','OTHER')),
  contact_source text not null check (contact_source in ('INDEPENDENTLY_SOURCED','PREVIOUSLY_VERIFIED','BROKER_SUPPLIED_ONLY')),
  contact_reference_hash text,
  confirmation_result text not null check (confirmation_result in ('CONFIRMED','DISPUTED','UNREACHABLE','NOT_CONFIRMED')),
  evidence_reference text not null,
  verified_by_actor_type text not null,
  verified_by_actor_id text not null,
  created_at timestamptz not null default now(),
  check (contact_reference_hash is null or contact_reference_hash ~ '^[a-fA-F0-9]{64}$'),
  check (confirmation_result <> 'CONFIRMED' or contact_source <> 'BROKER_SUPPLIED_ONLY')
);
alter table public.mission_payment_declaration_confirmations enable row level security;
revoke all on public.mission_payment_declaration_confirmations from anon,authenticated;
grant select,insert on public.mission_payment_declaration_confirmations to service_role;

create table if not exists public.mission_financial_authority_assignments (
  id uuid primary key default gen_random_uuid(),
  auth_user_id uuid not null references auth.users(id),
  authority_role text not null check (authority_role in ('STRATEGIC_LEAD')),
  is_active boolean not null default true,
  granted_by_auth_user_id uuid references auth.users(id),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (auth_user_id,authority_role)
);
alter table public.mission_financial_authority_assignments enable row level security;
revoke all on public.mission_financial_authority_assignments from anon,authenticated;
grant select,insert,update on public.mission_financial_authority_assignments to service_role;

alter table public.mission_refund_entitlements
  add column if not exists basis_engagement_id uuid references public.mission_commercial_engagements(id),
  add column if not exists authority_evidence_reference text;

create or replace function public.record_mission_payment_declaration_confirmation(
  p_declaration_id uuid,
  p_confirmation_method text,
  p_contact_source text,
  p_contact_reference_hash text,
  p_confirmation_result text,
  p_evidence_reference text,
  p_actor_type text,
  p_actor_id text
)
returns jsonb language plpgsql set search_path=''
as $function$
declare v_declaration public.mission_payment_declarations%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_confirmation_result='CONFIRMED' and p_contact_source='BROKER_SUPPLIED_ONLY' then raise exception 'INDEPENDENT_PRINCIPAL_CONTACT_REQUIRED'; end if;
  if nullif(btrim(p_evidence_reference),'') is null then raise exception 'PRINCIPAL_CONFIRMATION_EVIDENCE_REQUIRED'; end if;
  select * into v_declaration from public.mission_payment_declarations where id=p_declaration_id for update;
  if not found then raise exception 'PAYMENT_DECLARATION_NOT_FOUND'; end if;
  if v_declaration.declaration_status in ('SUPERSEDED','REVOKED') then raise exception 'PAYMENT_DECLARATION_TERMINAL'; end if;

  insert into public.mission_payment_declaration_confirmations
    (declaration_id,mission_id,confirmation_method,contact_source,contact_reference_hash,confirmation_result,evidence_reference,verified_by_actor_type,verified_by_actor_id)
  values
    (p_declaration_id,v_declaration.mission_id,p_confirmation_method,p_contact_source,p_contact_reference_hash,p_confirmation_result,p_evidence_reference,p_actor_type,p_actor_id);

  update public.mission_payment_declarations
  set declaration_status=case when p_confirmation_result='CONFIRMED' then 'CONFIRMED'
      when p_confirmation_result='DISPUTED' then 'EXCEPTION' else 'DECLARED' end,
      confirmed_at=case when p_confirmation_result='CONFIRMED' then now() else confirmed_at end,
      updated_at=now()
  where id=p_declaration_id;

  return jsonb_build_object('success',true,'declaration_id',p_declaration_id,
    'declaration_status',case when p_confirmation_result='CONFIRMED' then 'CONFIRMED'
      when p_confirmation_result='DISPUTED' then 'EXCEPTION' else 'DECLARED' end);
end;
$function$;
revoke all on function public.record_mission_payment_declaration_confirmation(uuid,text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_payment_declaration_confirmation(uuid,text,text,text,text,text,text,text) to service_role;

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
  v_collection public.financial_collection_transactions%rowtype;
  v_payment public.payment_transactions%rowtype;
  v_source_type text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_verification_status is null or p_verification_status not in ('VERIFIED','EXCEPTION','REJECTED','REVERSED','PENDING') then raise exception 'INVALID_PAYMENT_EVIDENCE_STATUS'; end if;
  if p_transaction_status is null or p_transaction_status not in ('SETTLED','FAILED','REVERSED','DISPUTED','UNVERIFIED','PENDING') then raise exception 'INVALID_PAYMENT_TRANSACTION_STATUS'; end if;

  select * into v_evidence from public.mission_payment_evidence where id=p_evidence_id for update;
  if not found then raise exception 'MISSION_PAYMENT_EVIDENCE_NOT_FOUND'; end if;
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
    if p_bank_transaction_evidence_id is not null then
      select * into v_bank from public.bank_transaction_evidence where id=p_bank_transaction_evidence_id;
      if not found or v_bank.transaction_status not in ('SETTLED','SUCCESS','COMPLETED')
        or abs(v_bank.amount-v_evidence.amount)>0.01 or upper(v_bank.currency)<>upper(v_evidence.currency_code) then
        raise exception 'BANK_TRANSACTION_EVIDENCE_MISMATCH';
      end if;
      v_source_type := 'BANK_EVIDENCE';
    elsif p_collection_transaction_id is not null then
      select * into v_collection from public.financial_collection_transactions where id=p_collection_transaction_id;
      if not found or v_collection.collection_status not in ('SETTLED','POSTED','COMPLETED')
        or abs(v_collection.amount-v_evidence.amount)>0.01 or upper(v_collection.currency_code)<>upper(v_evidence.currency_code) then
        raise exception 'VIRTUAL_ACCOUNT_COLLECTION_MISMATCH';
      end if;
      v_source_type := 'VIRTUAL_ACCOUNT_COLLECTION';
    elsif p_payment_transaction_id is not null then
      select * into v_payment from public.payment_transactions where id=p_payment_transaction_id;
      if not found or upper(v_payment.status) not in ('SETTLED','SUCCESS','COMPLETED')
        or abs(v_payment.amount_raw-v_evidence.amount)>0.01 or upper(v_payment.cur)<>upper(v_evidence.currency_code) then
        raise exception 'PAYMENT_PROVIDER_TRANSACTION_MISMATCH';
      end if;
      v_source_type := 'PROVIDER_CONFIRMED';
    elsif p_provider_signature_verified is true and nullif(btrim(p_provider_reference),'') is not null then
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
       p_provider_code,p_provider_reference,v_evidence.amount,v_evidence.currency_code,'OBSERVED')
    on conflict (payment_evidence_id) do nothing;
  end if;

  return jsonb_build_object('success',true,'evidence_id',p_evidence_id,
    'verification_status',p_verification_status,'transaction_status',p_transaction_status,'source_type',v_source_type);
end;
$function$;
revoke all on function public.record_mission_payment_evidence_verification(uuid,text,text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,boolean,boolean,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_payment_evidence_verification(uuid,text,text,uuid,uuid,uuid,uuid,uuid,uuid,text,text,boolean,boolean,text,text) to service_role;

create or replace function public.record_mission_refund_entitlement(
  p_mission_id text,
  p_principal_subject_id uuid,
  p_original_payer_subject_id uuid,
  p_entitled_subject_id uuid,
  p_basis_type text,
  p_basis_evidence_id uuid,
  p_basis_engagement_id uuid,
  p_refund_route_type text,
  p_verification_reason text,
  p_authority_evidence_reference text,
  p_actor_type text,
  p_actor_id text,
  p_verified_by_auth_user_id uuid default null
)
returns jsonb language plpgsql set search_path=''
as $function$
declare
  v_payment public.mission_payment_evidence%rowtype;
  v_engagement public.mission_commercial_engagements%rowtype;
  v_entitlement_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_actor_type is null or p_actor_type not in ('STRATEGIC_LEAD','SYSTEM') then raise exception 'STRATEGIC_FINANCIAL_AUTHORITY_REQUIRED'; end if;
  if p_basis_type is null or p_basis_type not in ('ORIGINAL_FUNDING_SOURCE','COMMERCIAL_AGREEMENT','PRINCIPAL_INSTRUCTION','THIRD_PARTY_AUTHORITY','STRATEGIC_AUTHORITY_DECISION') then
    raise exception 'INVALID_REFUND_ENTITLEMENT_BASIS';
  end if;
  if p_basis_type='ORIGINAL_FUNDING_SOURCE' then
    if p_basis_evidence_id is null then raise exception 'ORIGINAL_PAYMENT_EVIDENCE_REQUIRED'; end if;
    select * into v_payment from public.mission_payment_evidence
    where id=p_basis_evidence_id and mission_id=p_mission_id and verification_status='VERIFIED' and transaction_status='SETTLED';
    if not found or coalesce(v_payment.funding_source_subject_id,v_payment.payer_subject_id) is distinct from p_entitled_subject_id then
      raise exception 'ORIGINAL_FUNDING_SOURCE_BENEFICIARY_MISMATCH';
    end if;
  elsif p_basis_type='COMMERCIAL_AGREEMENT' then
    if p_basis_engagement_id is null then raise exception 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED'; end if;
    select * into v_engagement from public.mission_commercial_engagements
    where id=p_basis_engagement_id and mission_id=p_mission_id and status='VERIFIED'
      and principal_confirmation_status='CONFIRMED'
      and signatory_authority_status in ('VERIFIED','NOT_APPLICABLE');
    if not found then raise exception 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED'; end if;
    if p_entitled_subject_id is distinct from p_principal_subject_id and nullif(btrim(p_authority_evidence_reference),'') is null then
      raise exception 'ALTERNATE_REFUND_BENEFICIARY_AUTHORITY_REQUIRED';
    end if;
  elsif nullif(btrim(p_authority_evidence_reference),'') is null then
    raise exception 'REFUND_AUTHORITY_EVIDENCE_REQUIRED';
  end if;
  if p_refund_route_type is null then raise exception 'REFUND_ROUTE_TYPE_REQUIRED'; end if;
  if p_refund_route_type <> 'ORIGINAL_SOURCE' and nullif(btrim(p_authority_evidence_reference),'') is null then
    raise exception 'ALTERNATE_REFUND_ROUTE_AUTHORITY_REQUIRED';
  end if;

  insert into public.mission_refund_entitlements
    (mission_id,principal_subject_id,original_payer_subject_id,entitled_subject_id,basis_type,
     basis_evidence_id,basis_engagement_id,refund_route_type,status,verification_reason,
     authority_evidence_reference,verified_by_auth_user_id,verified_at)
  values
    (p_mission_id,p_principal_subject_id,p_original_payer_subject_id,p_entitled_subject_id,p_basis_type,
     p_basis_evidence_id,p_basis_engagement_id,p_refund_route_type,'VERIFIED',p_verification_reason,
     p_authority_evidence_reference,p_verified_by_auth_user_id,now())
  returning id into v_entitlement_id;

  return jsonb_build_object('success',true,'entitlement_id',v_entitlement_id,'status','VERIFIED');
end;
$function$;
revoke all on function public.record_mission_refund_entitlement(text,uuid,uuid,uuid,text,uuid,uuid,text,text,text,text,text,uuid) from public,anon,authenticated;
grant execute on function public.record_mission_refund_entitlement(text,uuid,uuid,uuid,text,uuid,uuid,text,text,text,text,text,uuid) to service_role;
