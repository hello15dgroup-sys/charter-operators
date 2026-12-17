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
