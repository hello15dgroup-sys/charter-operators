-- A VERIFIED identity decision is terminal for provider callbacks.
-- The webhook route checks this before calling the RPC, but the database must
-- enforce the same rule under concurrent delivery / replay conditions.
-- Explicit expiry or revocation remains available to authorised service-role
-- workflows; an incoming provider result cannot downgrade VERIFIED to IN_PROGRESS.

create or replace function public.record_identity_verification_decision(
  p_case_id uuid,
  p_new_status text,
  p_decision text,
  p_risk_level text,
  p_provider_decision_code text default null,
  p_provider_reference text default null,
  p_expires_at timestamptz default null,
  p_normalized_result jsonb default '{}'::jsonb,
  p_actor_type text default 'PROVIDER',
  p_actor_id text default null
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare
  v_case public.identity_verification_cases%rowtype;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if p_new_status not in ('READY','SUBMITTED','IN_PROGRESS','PENDING_PROVIDER','PENDING_REVIEW','VERIFIED','REJECTED','FAILED','EXPIRED','CANCELLED','REVOKED') then
    raise exception 'INVALID_IDENTITY_VERIFICATION_STATUS';
  end if;
  if p_decision is not null and p_decision not in ('PASS','FAIL','REFER','INCONCLUSIVE') then
    raise exception 'INVALID_IDENTITY_VERIFICATION_DECISION';
  end if;
  if p_risk_level is not null and p_risk_level not in ('UNASSESSED','LOW','MEDIUM','HIGH','PROHIBITED') then
    raise exception 'INVALID_IDENTITY_VERIFICATION_RISK';
  end if;

  select * into v_case
  from public.identity_verification_cases
  where id = p_case_id
  for update;

  if not found then raise exception 'IDENTITY_VERIFICATION_CASE_NOT_FOUND'; end if;

  if v_case.status in ('VERIFIED','REJECTED','FAILED','EXPIRED','CANCELLED','REVOKED')
     and p_new_status not in ('EXPIRED','REVOKED') then
    raise exception 'IDENTITY_VERIFICATION_CASE_TERMINAL';
  end if;

  update public.identity_verification_cases
  set status = p_new_status,
      decision = p_decision,
      risk_level = coalesce(p_risk_level, risk_level),
      provider_decision_code = left(p_provider_decision_code,120),
      provider_reference = coalesce(nullif(p_provider_reference,''),provider_reference),
      normalized_result = coalesce(p_normalized_result,'{}'::jsonb),
      result_hash = null,
      expires_at = p_expires_at,
      submitted_at = case when p_new_status in ('SUBMITTED','IN_PROGRESS','PENDING_PROVIDER','PENDING_REVIEW') then coalesce(submitted_at,now()) else submitted_at end,
      decided_at = case when p_new_status in ('VERIFIED','REJECTED','FAILED','EXPIRED') then now() else decided_at end,
      verified_at = case when p_new_status = 'VERIFIED' then now() else null end,
      updated_by_actor_type = coalesce(nullif(p_actor_type,''),'PROVIDER'),
      updated_by_actor_id = p_actor_id,
      updated_at = now()
  where id = p_case_id;

  insert into public.identity_verification_audit_events (
    case_id,event_type,actor_type,actor_id,previous_status,new_status,
    reason_code,evidence_reference,event_metadata
  ) values (
    p_case_id,'VERIFICATION_DECISION',coalesce(nullif(p_actor_type,''),'PROVIDER'),
    p_actor_id,v_case.status,p_new_status,p_provider_decision_code,
    p_provider_reference,jsonb_build_object('decision',p_decision,'risk_level',p_risk_level)
  );

  return jsonb_build_object(
    'success',true,
    'case_id',p_case_id,
    'status',p_new_status,
    'decision',p_decision,
    'risk_level',coalesce(p_risk_level,v_case.risk_level)
  );
end;
$function$;
