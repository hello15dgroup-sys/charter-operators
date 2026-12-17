-- Enforce Mission Integrity at the existing mission activation and refund execution boundaries.

alter table public.mission_integrity_assessments
  add column if not exists assessment_dirty boolean not null default true;

create or replace function private.clear_integrity_dirty_on_assessment()
returns trigger language plpgsql set search_path=''
as $function$
begin
  if new.last_evaluated_at is not null and new.last_evaluated_at is distinct from old.last_evaluated_at then
    new.assessment_dirty := false;
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_clear_integrity_dirty_on_assessment on public.mission_integrity_assessments;
create trigger trg_clear_integrity_dirty_on_assessment
before update on public.mission_integrity_assessments
for each row execute function private.clear_integrity_dirty_on_assessment();

create or replace function private.mark_mission_integrity_dirty()
returns trigger language plpgsql set search_path=''
as $function$
declare
  v_new jsonb;
  v_old jsonb;
  v_mission_id text;
begin
  if tg_op='DELETE' then v_old:=to_jsonb(old);
  else
    v_new:=to_jsonb(new);
    if tg_op='UPDATE' then v_old:=to_jsonb(old); end if;
  end if;
  v_mission_id:=coalesce(v_new->>'mission_id',v_old->>'mission_id');
  update public.mission_integrity_assessments
  set assessment_dirty=true,updated_at=now()
  where mission_id=v_mission_id;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$function$;

drop trigger if exists trg_integrity_dirty_party_roles on public.mission_party_roles;
create trigger trg_integrity_dirty_party_roles after insert or update or delete on public.mission_party_roles
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_cases on public.identity_verification_cases;
create trigger trg_integrity_dirty_identity_cases after insert or update or delete on public.identity_verification_cases
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_commercial_engagements on public.mission_commercial_engagements;
create trigger trg_integrity_dirty_commercial_engagements after insert or update or delete on public.mission_commercial_engagements
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_commercial_confirmations on public.mission_commercial_engagement_confirmations;
create trigger trg_integrity_dirty_commercial_confirmations after insert or update or delete on public.mission_commercial_engagement_confirmations
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_payment_declarations on public.mission_payment_declarations;
create trigger trg_integrity_dirty_payment_declarations after insert or update or delete on public.mission_payment_declarations
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_payment_confirmations on public.mission_payment_declaration_confirmations;
create trigger trg_integrity_dirty_payment_confirmations after insert or update or delete on public.mission_payment_declaration_confirmations
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_payment_evidence on public.mission_payment_evidence;
create trigger trg_integrity_dirty_payment_evidence after insert or update or delete on public.mission_payment_evidence
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_refund_entitlements on public.mission_refund_entitlements;
create trigger trg_integrity_dirty_refund_entitlements after insert or update or delete on public.mission_refund_entitlements
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_aml_screenings on public.mission_aml_screening_cases;
create trigger trg_integrity_dirty_aml_screenings after insert or update or delete on public.mission_aml_screening_cases
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_aml_alerts on public.mission_aml_alerts;
create trigger trg_integrity_dirty_aml_alerts after insert or update or delete on public.mission_aml_alerts
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_aml_observations on public.mission_aml_transaction_observations;
create trigger trg_integrity_dirty_aml_observations after insert or update or delete on public.mission_aml_transaction_observations
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_aml_reviews on public.mission_aml_transaction_reviews;
create trigger trg_integrity_dirty_aml_reviews after insert or update or delete on public.mission_aml_transaction_reviews
for each row execute function private.mark_mission_integrity_dirty();

create or replace function public.assert_mission_integrity_action(
  p_mission_id text,
  p_action text,
  p_max_age_seconds integer default 300
)
returns boolean
language plpgsql
set search_path=''
as $function$
declare v_assessment public.mission_integrity_assessments%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' and current_user <> 'postgres' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;
  if p_action is null or p_action not in ('MISSION_ACTIVATION','PROVIDER_SETTLEMENT','REFUND_DISBURSEMENT','FLIGHT_EXECUTION','BENEFICIARY_CHANGE') then
    raise exception 'UNSUPPORTED_PROTECTED_MISSION_ACTION';
  end if;
  if p_action='BENEFICIARY_CHANGE' then raise exception 'STRATEGIC_FINANCIAL_AUTHORITY_REQUIRED'; end if;
  if p_max_age_seconds is null or p_max_age_seconds < 30 or p_max_age_seconds > 900 then raise exception 'INVALID_ASSESSMENT_FRESHNESS_WINDOW'; end if;

  select * into v_assessment from public.mission_integrity_assessments
  where mission_id=p_mission_id for share;
  if not found then raise exception 'MISSION_INTEGRITY_ASSESSMENT_REQUIRED'; end if;
  if v_assessment.assessment_dirty is true or v_assessment.last_evaluated_at is null
     or v_assessment.last_evaluated_at < now()-make_interval(secs=>p_max_age_seconds) then
    raise exception 'MISSION_INTEGRITY_ASSESSMENT_STALE';
  end if;
  if v_assessment.decision_code <> 'GO' then raise exception 'MISSION_INTEGRITY_ACTION_BLOCKED'; end if;
  if p_action='FLIGHT_EXECUTION' and v_assessment.flight_status <> 'VERIFIED' then
    raise exception 'FLIGHT_EXECUTION_ASSURANCE_REQUIRED';
  end if;
  if p_action=any(v_assessment.blocked_actions) then raise exception 'MISSION_INTEGRITY_ACTION_BLOCKED'; end if;
  return true;
end;
$function$;
revoke all on function public.assert_mission_integrity_action(text,text,integer) from public,anon,authenticated;
grant execute on function public.assert_mission_integrity_action(text,text,integer) to service_role;

-- The original payment event remains append-only. Its downstream sourcing jobs wait
-- in BLOCKED state until a fresh Mission Integrity GO is recorded.
create or replace function public.enqueue_mse_activation_event()
returns trigger
language plpgsql
security definer
set search_path to 'public','pg_temp'
as $function$
declare
  v_integrity_authorised boolean := false;
  v_sub72_authorised boolean := true;
  v_job_status text;
  v_reason text;
begin
  select exists(
    select 1 from public.mission_integrity_assessments a
    where a.mission_id=new.mission_id and a.decision_code='GO'
      and a.assessment_dirty is false
      and a.last_evaluated_at >= now()-interval '5 minutes'
  ) into v_integrity_authorised;

  if new.workflow_mode='SUB_72_URGENT' then
    select exists(
      select 1 from public.sub_72_hour_mission_assessments a
      where a.mission_id=new.mission_id and a.assessment_status='COMPLETED'
        and a.decision_payload->>'decision'='GO'
        and a.decision_payload->>'outcome'='SOURCING_GO'
        and a.decision_payload->>'sourcing_activation_authorised'='true'
        and jsonb_typeof(a.decision_payload->'blockers')='array'
        and jsonb_array_length(a.decision_payload->'blockers')=0
    ) into v_sub72_authorised;
  end if;

  v_job_status := case when v_integrity_authorised and v_sub72_authorised then 'PENDING' else 'BLOCKED' end;
  v_reason := case when not v_integrity_authorised then 'MISSION_INTEGRITY_HOLD'
    when not v_sub72_authorised then 'SUB72_ASSESSMENT_NOT_AUTHORISED_AT_PAYMENT_ACTIVATION' else null end;

  insert into public.mse_execution_outbox
    (activation_event_id,mission_id,workflow_mode,job_type,job_status,last_error,result)
  values
    (new.id,new.mission_id,new.workflow_mode,
     case when new.workflow_mode='SUB_72_URGENT' then 'START_ORM_SOURCING' else 'RUN_MSE_ASSESSMENT' end,
     v_job_status,v_reason,jsonb_build_object('mission_integrity_authorised_at_enqueue',v_integrity_authorised,
       'sub72_assessment_authorised_at_enqueue',v_sub72_authorised))
  on conflict(activation_event_id) do nothing;
  return new;
end;
$function$;

create or replace function public.ground_enqueue_activation()
returns trigger
language plpgsql
security definer
set search_path to 'public','pg_temp'
as $function$
declare
  qid uuid;
  v_decision text;
  v_dirty boolean;
  v_evaluated_at timestamptz;
begin
  insert into public.ground_activation_queue(activation_event_id,mission_id,status)
  values(new.id,new.mission_id,'PENDING')
  on conflict(activation_event_id) do nothing
  returning id into qid;

  if qid is not null then
    select decision_code,assessment_dirty,last_evaluated_at
    into v_decision,v_dirty,v_evaluated_at
    from public.mission_integrity_assessments where mission_id=new.mission_id;

    if not found or v_decision<>'GO' or v_dirty is distinct from false
       or v_evaluated_at is null or v_evaluated_at<now()-interval '5 minutes' then
      update public.ground_activation_queue
      set status='BLOCKED',reason='MISSION_INTEGRITY_HOLD'
      where id=qid;
      return new;
    end if;
    perform public.ground_process_activation(new.id);
  end if;
  return new;
end;
$function$;

create or replace function private.enforce_ground_work_order_integrity()
returns trigger language plpgsql set search_path=''
as $function$
begin
  perform public.assert_mission_integrity_action(new.mission_id,'MISSION_ACTIVATION',300);
  return new;
end;
$function$;
drop trigger if exists trg_ground_work_order_integrity on public.ground_work_orders;
create trigger trg_ground_work_order_integrity
before insert on public.ground_work_orders
for each row execute function private.enforce_ground_work_order_integrity();

create or replace function private.enforce_refund_integrity_gate()
returns trigger language plpgsql set search_path=''
as $function$
begin
  if tg_op='UPDATE' and old.entitlement_id is not null and
    (old.entitlement_id is distinct from new.entitlement_id
     or old.beneficiary_subject_id is distinct from new.beneficiary_subject_id
     or old.beneficiary_name is distinct from new.beneficiary_name
     or old.beneficiary_email is distinct from new.beneficiary_email
     or old.beneficiary_phone is distinct from new.beneficiary_phone
     or old.payout_bank_snapshot is distinct from new.payout_bank_snapshot) then
    raise exception 'REFUND_BENEFICIARY_CHANGE_REQUIRES_NEW_ENTITLEMENT';
  end if;
  if new.status in ('APPROVED','PROCESSING','PAID','SETTLED','COMPLETED') then
    perform public.assert_mission_integrity_action(new.mission_id,'REFUND_DISBURSEMENT',300);
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_refund_mission_integrity_gate on public.refund_records;
create trigger trg_refund_mission_integrity_gate
before insert or update on public.refund_records
for each row execute function private.enforce_refund_integrity_gate();

create or replace function private.reprocess_blocked_mission_activations()
returns trigger
language plpgsql
security definer
set search_path to 'public','pg_temp'
as $function$
declare v_event record;
begin
  if new.decision_code='GO' and new.assessment_dirty is false
     and (old.decision_code is distinct from 'GO' or old.assessment_dirty is distinct from false) then
    update public.mse_execution_outbox
    set job_status='PENDING',last_error=null,
        result=coalesce(result,'{}'::jsonb)||jsonb_build_object('mission_integrity_authorised_at',now())
    where mission_id=new.mission_id and job_status='BLOCKED' and last_error='MISSION_INTEGRITY_HOLD';

    for v_event in
      select activation_event_id from public.ground_activation_queue
      where mission_id=new.mission_id and status='BLOCKED' and reason='MISSION_INTEGRITY_HOLD'
    loop
      perform public.ground_process_activation(v_event.activation_event_id);
    end loop;
  end if;
  return new;
end;
$function$;
drop trigger if exists trg_reprocess_integrity_blocked_activations on public.mission_integrity_assessments;
create trigger trg_reprocess_integrity_blocked_activations
after update on public.mission_integrity_assessments
for each row execute function private.reprocess_blocked_mission_activations();
