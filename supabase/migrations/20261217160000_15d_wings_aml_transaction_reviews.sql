alter table public.mission_integrity_events drop constraint if exists mission_integrity_events_domain_check;
alter table public.mission_integrity_events add constraint mission_integrity_events_domain_check
  check (domain in ('IDENTITY','COMMERCIAL','PAYMENT','AML','MCF','FLIGHT','OVERALL'));

-- AML screening and transaction review history. Raw observations remain immutable.

create table if not exists public.mission_aml_transaction_reviews (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  payment_evidence_id uuid not null references public.mission_payment_evidence(id),
  status text not null check (status in ('CLEARED','REVIEW_REQUIRED','ESCALATED','CONFIRMED_SUSPICIOUS')),
  risk_level text not null default 'UNASSESSED' check (risk_level in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED')),
  risk_indicators jsonb not null default '[]'::jsonb,
  reason_code text not null,
  evidence_reference text not null,
  reviewed_by_actor_type text not null,
  reviewed_by_actor_id text not null,
  created_at timestamptz not null default now()
);
create index if not exists mission_aml_transaction_reviews_latest_idx
  on public.mission_aml_transaction_reviews (payment_evidence_id,created_at desc);

alter table public.mission_aml_transaction_reviews enable row level security;
revoke all on public.mission_aml_transaction_reviews from anon,authenticated;
grant select,insert on public.mission_aml_transaction_reviews to service_role;

drop trigger if exists trg_mission_aml_transaction_review_immutable on public.mission_aml_transaction_reviews;
create trigger trg_mission_aml_transaction_review_immutable
before update or delete on public.mission_aml_transaction_reviews
for each row execute function private.reject_mission_aml_audit_mutation();

create or replace function private.record_mission_aml_integrity_event()
returns trigger
language plpgsql
set search_path=''
as $function$
declare
  v_new jsonb;
  v_old jsonb;
  v_mission_id text;
  v_screening_case_id uuid;
  v_alert_id uuid;
  v_payment_evidence_id uuid;
  v_record_id text;
  v_old_status text;
  v_new_status text;
  v_event_type text;
begin
  if tg_op='DELETE' then v_old:=to_jsonb(old);
  else
    v_new:=to_jsonb(new);
    if tg_op='UPDATE' then v_old:=to_jsonb(old); end if;
  end if;
  v_mission_id:=coalesce(v_new->>'mission_id',v_old->>'mission_id');
  v_record_id:=coalesce(v_new->>'id',v_old->>'id');
  v_old_status:=coalesce(v_old->>'status',v_old->>'collection_status');
  v_new_status:=coalesce(v_new->>'status',v_new->>'collection_status');
  v_event_type:=tg_table_name||'_'||lower(tg_op);
  if tg_table_name='mission_aml_screening_cases' then v_screening_case_id:=coalesce((v_new->>'id')::uuid,(v_old->>'id')::uuid); end if;
  if tg_table_name='mission_aml_alerts' then v_alert_id:=coalesce((v_new->>'id')::uuid,(v_old->>'id')::uuid); end if;
  v_payment_evidence_id:=coalesce((v_new->>'payment_evidence_id')::uuid,(v_old->>'payment_evidence_id')::uuid);

  insert into public.mission_aml_audit_events
    (mission_id,screening_case_id,alert_id,payment_evidence_id,event_type,actor_type,actor_id,
     previous_status,new_status,reason_code,event_metadata)
  values
    (v_mission_id,v_screening_case_id,v_alert_id,v_payment_evidence_id,v_event_type,
     'SYSTEM','DATABASE_TRIGGER',v_old_status,v_new_status,'AML_RECORD_CHANGED',
     jsonb_build_object('record_id',v_record_id,'table',tg_table_name));

  insert into public.mission_integrity_events
    (mission_id,domain,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_payload)
  values
    (v_mission_id,'AML',v_event_type,v_old_status,v_new_status,'SYSTEM','DATABASE_TRIGGER',
     'AML_RECORD_CHANGED',jsonb_build_object('record_id',v_record_id,'table',tg_table_name));

  if tg_op='DELETE' then return old; end if;
  return new;
end;
$function$;

drop trigger if exists trg_mission_aml_screening_integrity_event on public.mission_aml_screening_cases;
create trigger trg_mission_aml_screening_integrity_event after insert or update on public.mission_aml_screening_cases
for each row execute function private.record_mission_aml_integrity_event();
drop trigger if exists trg_mission_aml_alert_integrity_event on public.mission_aml_alerts;
create trigger trg_mission_aml_alert_integrity_event after insert or update on public.mission_aml_alerts
for each row execute function private.record_mission_aml_integrity_event();
drop trigger if exists trg_mission_aml_observation_integrity_event on public.mission_aml_transaction_observations;
create trigger trg_mission_aml_observation_integrity_event after insert on public.mission_aml_transaction_observations
for each row execute function private.record_mission_aml_integrity_event();
drop trigger if exists trg_mission_aml_review_integrity_event on public.mission_aml_transaction_reviews;
create trigger trg_mission_aml_review_integrity_event after insert on public.mission_aml_transaction_reviews
for each row execute function private.record_mission_aml_integrity_event();

create or replace function public.record_mission_aml_transaction_review(
  p_payment_evidence_id uuid,
  p_status text,
  p_risk_level text,
  p_risk_indicators jsonb,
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
  v_evidence public.mission_payment_evidence%rowtype;
  v_review_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_status is null or p_status not in ('CLEARED','REVIEW_REQUIRED','ESCALATED','CONFIRMED_SUSPICIOUS') then
    raise exception 'INVALID_AML_TRANSACTION_REVIEW_STATUS';
  end if;
  if p_risk_level is null or p_risk_level not in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED') then
    raise exception 'INVALID_AML_TRANSACTION_RISK_LEVEL';
  end if;
  if nullif(btrim(p_evidence_reference),'') is null or nullif(btrim(p_reason_code),'') is null then
    raise exception 'AML_REVIEW_EVIDENCE_AND_REASON_REQUIRED';
  end if;
  select * into v_evidence from public.mission_payment_evidence where id=p_payment_evidence_id;
  if not found or v_evidence.verification_status<>'VERIFIED' or v_evidence.transaction_status<>'SETTLED' then
    raise exception 'SETTLED_VERIFIED_PAYMENT_EVIDENCE_REQUIRED';
  end if;

  insert into public.mission_aml_transaction_reviews
    (mission_id,payment_evidence_id,status,risk_level,risk_indicators,reason_code,evidence_reference,reviewed_by_actor_type,reviewed_by_actor_id)
  values
    (v_evidence.mission_id,p_payment_evidence_id,p_status,p_risk_level,coalesce(p_risk_indicators,'[]'::jsonb),
     p_reason_code,p_evidence_reference,p_actor_type,p_actor_id)
  returning id into v_review_id;

  if p_status in ('REVIEW_REQUIRED','ESCALATED','CONFIRMED_SUSPICIOUS') then
    insert into public.mission_aml_alerts
      (mission_id,payment_evidence_id,alert_type,severity,status,reason_code,evidence_reference)
    values
      (v_evidence.mission_id,p_payment_evidence_id,'TRANSACTION_'||p_status,
       case when p_status='CONFIRMED_SUSPICIOUS' then 'CRITICAL' when p_status='ESCALATED' then 'HIGH' else 'MEDIUM' end,
       case when p_status='CONFIRMED_SUSPICIOUS' then 'CONFIRMED' when p_status='ESCALATED' then 'ESCALATED' else 'OPEN' end,
       p_reason_code,p_evidence_reference);
  elsif p_status='CLEARED' then
    update public.mission_aml_alerts
    set status='CLEARED',resolution_code='TRANSACTION_REVIEW_CLEARED',
        resolution_note=left(p_reason_code,500),resolved_by=p_actor_id,resolved_at=now(),updated_at=now()
    where payment_evidence_id=p_payment_evidence_id and status in ('OPEN','UNDER_REVIEW','ESCALATED');
  end if;

  return jsonb_build_object('success',true,'review_id',v_review_id,'status',p_status);
end;
$function$;
revoke all on function public.record_mission_aml_transaction_review(uuid,text,text,jsonb,text,text,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_aml_transaction_review(uuid,text,text,jsonb,text,text,text,text) to service_role;
