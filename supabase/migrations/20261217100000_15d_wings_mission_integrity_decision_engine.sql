-- 15D Wings™ Mission Integrity Decision Engine v1
-- Additive extension of the existing integrity foundation. Not applied to production by this commit.

alter table public.mission_integrity_assessments
  add column if not exists aml_status text not null default 'PENDING'
    check (aml_status in ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE')),
  add column if not exists decision_code text not null default 'HOLD'
    check (decision_code in ('GO','CONDITIONAL','HOLD','NO_GO')),
  add column if not exists decision_summary text not null default 'Assessment has not been completed.';

alter table public.mission_integrity_events drop constraint if exists mission_integrity_events_domain_check;
alter table public.mission_integrity_events add constraint mission_integrity_events_domain_check
  check (domain in ('IDENTITY','COMMERCIAL','PAYMENT','AML','MCF','FLIGHT','OVERALL'));

create index if not exists mission_integrity_decision_idx
  on public.mission_integrity_assessments (decision_code, last_evaluated_at desc);

create or replace function public.record_mission_integrity_assessment(
  p_mission_id text,
  p_payload jsonb,
  p_actor_type text default 'SYSTEM',
  p_actor_id text default 'MISSION_INTEGRITY_ENGINE'
)
returns jsonb
language plpgsql
set search_path = ''
as $function$
declare
  v_assessment public.mission_integrity_assessments%rowtype;
  v_previous jsonb;
  v_domain text;
  v_old text;
  v_new text;
  v_decision text;
  v_overall text;
  v_version integer;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if nullif(btrim(p_mission_id),'') is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'INVALID_MISSION_INTEGRITY_ASSESSMENT';
  end if;

  v_decision := p_payload->>'decision_code';
  if v_decision is null or v_decision not in ('GO','CONDITIONAL','HOLD','NO_GO') then
    raise exception 'INVALID_MISSION_INTEGRITY_DECISION';
  end if;
  if coalesce(p_payload->>'risk_level','UNASSESSED') not in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED') then
    raise exception 'INVALID_MISSION_INTEGRITY_RISK';
  end if;

  foreach v_domain in array array['identity','commercial','payment','aml','mcf','flight'] loop
    v_new := p_payload->>(v_domain || '_status');
    if v_new is null or v_new not in
      ('NOT_STARTED','PENDING','VERIFIED','EXCEPTION','RESTRICTED','REJECTED','EXPIRED','NOT_APPLICABLE') then
      raise exception 'INVALID_MISSION_INTEGRITY_DOMAIN_STATUS';
    end if;
  end loop;

  v_overall := case v_decision
    when 'GO' then 'PROCEED'
    when 'CONDITIONAL' then 'CONDITIONAL'
    when 'HOLD' then 'EXCEPTION'
    when 'NO_GO' then 'REJECTED'
  end;

  insert into public.mission_integrity_assessments (mission_id)
  values (p_mission_id)
  on conflict (mission_id) do nothing;

  select * into v_assessment
  from public.mission_integrity_assessments
  where mission_id = p_mission_id
  for update;

  v_previous := jsonb_build_object(
    'identity',v_assessment.identity_status,
    'commercial',v_assessment.commercial_status,
    'payment',v_assessment.payment_status,
    'aml',v_assessment.aml_status,
    'mcf',v_assessment.mcf_status,
    'flight',v_assessment.flight_status,
    'decision_code',v_assessment.decision_code
  );
  v_version := case when v_assessment.last_evaluated_at is null then 1 else v_assessment.state_version + 1 end;

  update public.mission_integrity_assessments
  set identity_status = p_payload->>'identity_status',
      commercial_status = p_payload->>'commercial_status',
      payment_status = p_payload->>'payment_status',
      aml_status = p_payload->>'aml_status',
      mcf_status = p_payload->>'mcf_status',
      flight_status = p_payload->>'flight_status',
      overall_status = v_overall,
      decision_code = v_decision,
      decision_summary = left(coalesce(p_payload->>'decision_summary','Integrity assessment completed.'),500),
      risk_level = coalesce(p_payload->>'risk_level','UNASSESSED'),
      blocked_actions = coalesce(array(select jsonb_array_elements_text(coalesce(p_payload->'blocked_actions','[]'::jsonb))), '{}'),
      decision_reasons = coalesce(p_payload->'decision_reasons','[]'::jsonb),
      ruleset_version = coalesce(nullif(p_payload->>'ruleset_version',''),'15D-MISSION-INTEGRITY-1.0'),
      state_version = v_version,
      last_evaluated_at = now(),
      updated_at = now()
  where mission_id = p_mission_id
  returning * into v_assessment;

  foreach v_domain in array array['identity','commercial','payment','aml','mcf','flight'] loop
    v_old := v_previous->>v_domain;
    v_new := p_payload->>(v_domain || '_status');
    if v_old is distinct from v_new then
      insert into public.mission_integrity_events
        (mission_id,assessment_id,domain,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_payload,state_version)
      values
        (p_mission_id,v_assessment.id,upper(v_domain),'DOMAIN_STATUS_CHANGED',v_old,v_new,
         coalesce(nullif(p_actor_type,''),'SYSTEM'),p_actor_id,'ASSESSMENT_RECOMPUTED',
         jsonb_build_object('ruleset_version',v_assessment.ruleset_version),v_version);
    end if;
  end loop;

  if v_previous->>'decision_code' is distinct from v_decision then
    insert into public.mission_integrity_events
      (mission_id,assessment_id,domain,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_payload,state_version)
    values
      (p_mission_id,v_assessment.id,'OVERALL','DECISION_CHANGED',v_previous->>'decision_code',v_decision,
       coalesce(nullif(p_actor_type,''),'SYSTEM'),p_actor_id,'DECISION_ENGINE_EVALUATED',
       jsonb_build_object('summary',v_assessment.decision_summary,'risk_level',v_assessment.risk_level,
         'blocked_actions',to_jsonb(v_assessment.blocked_actions),'reasons',v_assessment.decision_reasons),v_version);
  end if;

  return jsonb_build_object(
    'assessment_id',v_assessment.id,
    'mission_id',v_assessment.mission_id,
    'decision_code',v_assessment.decision_code,
    'overall_status',v_assessment.overall_status,
    'state_version',v_assessment.state_version,
    'last_evaluated_at',v_assessment.last_evaluated_at
  );
end;
$function$;

revoke all on function public.record_mission_integrity_assessment(text,jsonb,text,text) from public, anon, authenticated;
grant execute on function public.record_mission_integrity_assessment(text,jsonb,text,text) to service_role;


-- Protected operations must re-check a fresh, completed GO decision at execution time.
create or replace function public.assert_mission_integrity_action(
  p_mission_id text,
  p_action text,
  p_max_age_seconds integer default 300
)
returns boolean
language plpgsql
set search_path = ''
as $function$
declare
  v_assessment public.mission_integrity_assessments%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;
  if p_action not in ('MISSION_ACTIVATION','PROVIDER_SETTLEMENT','REFUND_DISBURSEMENT','BENEFICIARY_CHANGE') then
    raise exception 'UNSUPPORTED_PROTECTED_MISSION_ACTION';
  end if;
  if p_max_age_seconds < 30 or p_max_age_seconds > 900 then
    raise exception 'INVALID_ASSESSMENT_FRESHNESS_WINDOW';
  end if;

  select * into v_assessment
  from public.mission_integrity_assessments
  where mission_id = p_mission_id
  for share;

  if not found then raise exception 'MISSION_INTEGRITY_ASSESSMENT_REQUIRED'; end if;
  if v_assessment.last_evaluated_at is null
     or v_assessment.last_evaluated_at < now() - make_interval(secs => p_max_age_seconds) then
    raise exception 'MISSION_INTEGRITY_ASSESSMENT_STALE';
  end if;
  if v_assessment.decision_code <> 'GO' or p_action = any(v_assessment.blocked_actions) then
    raise exception 'MISSION_INTEGRITY_ACTION_BLOCKED';
  end if;
  return true;
end;
$function$;

revoke all on function public.assert_mission_integrity_action(text,text,integer) from public, anon, authenticated;
grant execute on function public.assert_mission_integrity_action(text,text,integer) to service_role;
