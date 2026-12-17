-- 15D Wings™ AML/CTF evidence and monitoring foundation v1.
-- Provider screening remains inactive until a verified provider adapter is configured.

create table if not exists public.mission_aml_screening_cases (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  subject_id uuid not null references public.identity_subjects(id),
  provider_id uuid references public.verification_providers(id),
  screening_type text not null check (screening_type in ('SANCTIONS','PEP','ADVERSE_MEDIA','BENEFICIAL_OWNERSHIP','PERIODIC_RESCREEN')),
  status text not null default 'PENDING' check (status in ('PENDING','CLEAR','REVIEW_REQUIRED','CONFIRMED_MATCH','ERROR','EXPIRED')),
  risk_level text not null default 'UNASSESSED' check (risk_level in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED')),
  provider_reference text,
  provider_decision_code text,
  normalized_result jsonb not null default '{}'::jsonb,
  result_hash text,
  signature_verified boolean not null default false,
  screened_at timestamptz,
  expires_at timestamptz,
  screening_version integer not null default 1 check (screening_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (mission_id,subject_id,screening_type,screening_version),
  check (result_hash is null or result_hash ~ '^[a-fA-F0-9]{64}$')
);
create index if not exists mission_aml_screening_mission_idx
  on public.mission_aml_screening_cases (mission_id,status,screening_type,created_at desc);
create index if not exists mission_aml_screening_subject_idx
  on public.mission_aml_screening_cases (subject_id,screening_type,created_at desc);

create table if not exists public.mission_aml_alerts (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  subject_id uuid references public.identity_subjects(id),
  screening_case_id uuid references public.mission_aml_screening_cases(id),
  payment_evidence_id uuid references public.mission_payment_evidence(id),
  alert_type text not null,
  severity text not null check (severity in ('LOW','MEDIUM','HIGH','CRITICAL')),
  status text not null default 'OPEN' check (status in ('OPEN','UNDER_REVIEW','CLEARED','CONFIRMED','ESCALATED')),
  reason_code text not null,
  evidence_reference text,
  resolution_code text,
  resolution_note text,
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mission_aml_alerts_mission_idx
  on public.mission_aml_alerts (mission_id,status,severity,created_at desc);

create table if not exists public.mission_aml_transaction_observations (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  payment_evidence_id uuid not null references public.mission_payment_evidence(id),
  payer_subject_id uuid references public.identity_subjects(id),
  recipient_subject_id uuid references public.identity_subjects(id),
  provider_code text,
  external_transaction_reference text,
  amount numeric(20,4) not null check (amount > 0),
  currency_code text not null,
  risk_indicators jsonb not null default '[]'::jsonb,
  status text not null default 'OBSERVED' check (status in ('OBSERVED','REVIEW_REQUIRED','CLEARED','ESCALATED','CONFIRMED_SUSPICIOUS')),
  observed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (payment_evidence_id)
);
create index if not exists mission_aml_transaction_mission_idx
  on public.mission_aml_transaction_observations (mission_id,status,observed_at desc);

create table if not exists public.mission_aml_audit_events (
  id uuid primary key default gen_random_uuid(),
  mission_id text not null references public.missions(id),
  screening_case_id uuid references public.mission_aml_screening_cases(id),
  alert_id uuid references public.mission_aml_alerts(id),
  payment_evidence_id uuid references public.mission_payment_evidence(id),
  event_type text not null,
  actor_type text not null,
  actor_id text,
  previous_status text,
  new_status text,
  reason_code text,
  evidence_hash text,
  event_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists mission_aml_audit_mission_idx
  on public.mission_aml_audit_events (mission_id,created_at desc);

alter table public.mission_aml_screening_cases enable row level security;
alter table public.mission_aml_alerts enable row level security;
alter table public.mission_aml_transaction_observations enable row level security;
alter table public.mission_aml_audit_events enable row level security;

revoke all on public.mission_aml_screening_cases,public.mission_aml_alerts,
  public.mission_aml_transaction_observations,public.mission_aml_audit_events from anon,authenticated;
grant select,insert,update,delete on public.mission_aml_screening_cases,public.mission_aml_alerts to service_role;
grant select,insert on public.mission_aml_transaction_observations,public.mission_aml_audit_events to service_role;

create or replace function private.reject_mission_aml_audit_mutation()
returns trigger language plpgsql set search_path=pg_catalog
as $function$ begin raise exception 'MISSION_AML_AUDIT_APPEND_ONLY'; end; $function$;

drop trigger if exists trg_mission_aml_transaction_observation_immutable on public.mission_aml_transaction_observations;
create trigger trg_mission_aml_transaction_observation_immutable before update or delete on public.mission_aml_transaction_observations
for each row execute function private.reject_mission_aml_audit_mutation();

drop trigger if exists trg_mission_aml_audit_immutable on public.mission_aml_audit_events;
create trigger trg_mission_aml_audit_immutable before update or delete on public.mission_aml_audit_events
for each row execute function private.reject_mission_aml_audit_mutation();

create or replace function public.record_mission_aml_screening_decision(
  p_case_id uuid,
  p_status text,
  p_risk_level text,
  p_provider_decision_code text default null,
  p_provider_reference text default null,
  p_normalized_result jsonb default '{}'::jsonb,
  p_result_hash text default null,
  p_expires_at timestamptz default null,
  p_signature_verified boolean default false,
  p_actor_type text default 'PROVIDER',
  p_actor_id text default null
)
returns jsonb language plpgsql set search_path=''
as $function$
declare v_case public.mission_aml_screening_cases%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_status is null or p_status not in ('CLEAR','REVIEW_REQUIRED','CONFIRMED_MATCH','ERROR','EXPIRED') then raise exception 'INVALID_AML_SCREENING_STATUS'; end if;
  if p_risk_level is null or p_risk_level not in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED') then raise exception 'INVALID_AML_RISK_LEVEL'; end if;
  if coalesce(p_actor_type,'PROVIDER')='PROVIDER' and p_signature_verified is not true then raise exception 'VERIFIED_PROVIDER_SIGNATURE_REQUIRED'; end if;
  if p_result_hash is not null and p_result_hash !~ '^[a-fA-F0-9]{64}

  select * into v_case from public.mission_aml_screening_cases where id=p_case_id for update;
  if not found then raise exception 'MISSION_AML_CASE_NOT_FOUND'; end if;
  if v_case.status in ('CONFIRMED_MATCH','EXPIRED') and p_status not in ('EXPIRED') then raise exception 'MISSION_AML_CASE_TERMINAL'; end if;

  update public.mission_aml_screening_cases
  set status=p_status,risk_level=p_risk_level,
      provider_decision_code=left(p_provider_decision_code,120),
      provider_reference=coalesce(nullif(p_provider_reference,''),provider_reference),
      normalized_result=coalesce(p_normalized_result,'{}'::jsonb),
      result_hash=p_result_hash,signature_verified=p_signature_verified,expires_at=p_expires_at,
      screened_at=now(),updated_at=now()
  where id=p_case_id;

  insert into public.mission_aml_audit_events
    (mission_id,screening_case_id,event_type,actor_type,actor_id,previous_status,new_status,reason_code,evidence_hash,event_metadata)
  values
    (v_case.mission_id,p_case_id,'AML_SCREENING_DECISION',coalesce(p_actor_type,'PROVIDER'),p_actor_id,
     v_case.status,p_status,p_provider_decision_code,p_result_hash,
     jsonb_build_object('screening_type',v_case.screening_type,'risk_level',p_risk_level,'signature_verified',p_signature_verified));

  if p_status='REVIEW_REQUIRED' or p_status='CONFIRMED_MATCH' then
    insert into public.mission_aml_alerts
      (mission_id,subject_id,screening_case_id,alert_type,severity,status,reason_code,evidence_reference)
    values
      (v_case.mission_id,v_case.subject_id,p_case_id,'SCREENING_'||p_status,
       case when p_status='CONFIRMED_MATCH' then 'CRITICAL' when p_risk_level in ('HIGH','PROHIBITED') then 'HIGH' else 'MEDIUM' end,
       case when p_status='CONFIRMED_MATCH' then 'CONFIRMED' else 'OPEN' end,
       coalesce(p_provider_decision_code,'SCREENING_REVIEW_REQUIRED'),p_provider_reference);
  end if;

  return jsonb_build_object('success',true,'case_id',p_case_id,'status',p_status,'risk_level',p_risk_level);
end;
$function$;

revoke all on function public.record_mission_aml_screening_decision(uuid,text,text,text,text,jsonb,text,timestamptz,boolean,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_aml_screening_decision(uuid,text,text,text,text,jsonb,text,boolean,text,text) to service_role;
 then raise exception 'INVALID_AML_RESULT_HASH'; end if;
  if p_status='CLEAR' and (p_expires_at is null or p_expires_at<=now()) then raise exception 'VALID_SCREENING_EXPIRY_REQUIRED'; end if;

  select * into v_case from public.mission_aml_screening_cases where id=p_case_id for update;
  if not found then raise exception 'MISSION_AML_CASE_NOT_FOUND'; end if;
  if v_case.status in ('CONFIRMED_MATCH','EXPIRED') and p_status not in ('EXPIRED') then raise exception 'MISSION_AML_CASE_TERMINAL'; end if;

  update public.mission_aml_screening_cases
  set status=p_status,risk_level=p_risk_level,
      provider_decision_code=left(p_provider_decision_code,120),
      provider_reference=coalesce(nullif(p_provider_reference,''),provider_reference),
      normalized_result=coalesce(p_normalized_result,'{}'::jsonb),
      result_hash=p_result_hash,signature_verified=p_signature_verified,
      screened_at=now(),updated_at=now()
  where id=p_case_id;

  insert into public.mission_aml_audit_events
    (mission_id,screening_case_id,event_type,actor_type,actor_id,previous_status,new_status,reason_code,evidence_hash,event_metadata)
  values
    (v_case.mission_id,p_case_id,'AML_SCREENING_DECISION',coalesce(p_actor_type,'PROVIDER'),p_actor_id,
     v_case.status,p_status,p_provider_decision_code,p_result_hash,
     jsonb_build_object('screening_type',v_case.screening_type,'risk_level',p_risk_level,'signature_verified',p_signature_verified));

  if p_status='REVIEW_REQUIRED' or p_status='CONFIRMED_MATCH' then
    insert into public.mission_aml_alerts
      (mission_id,subject_id,screening_case_id,alert_type,severity,status,reason_code,evidence_reference)
    values
      (v_case.mission_id,v_case.subject_id,p_case_id,'SCREENING_'||p_status,
       case when p_status='CONFIRMED_MATCH' then 'CRITICAL' when p_risk_level in ('HIGH','PROHIBITED') then 'HIGH' else 'MEDIUM' end,
       case when p_status='CONFIRMED_MATCH' then 'CONFIRMED' else 'OPEN' end,
       coalesce(p_provider_decision_code,'SCREENING_REVIEW_REQUIRED'),p_provider_reference);
  end if;

  return jsonb_build_object('success',true,'case_id',p_case_id,'status',p_status,'risk_level',p_risk_level);
end;
$function$;

revoke all on function public.record_mission_aml_screening_decision(uuid,text,text,text,text,jsonb,text,boolean,text,text) from public,anon,authenticated;
grant execute on function public.record_mission_aml_screening_decision(uuid,text,text,text,text,jsonb,text,boolean,text,text) to service_role;
