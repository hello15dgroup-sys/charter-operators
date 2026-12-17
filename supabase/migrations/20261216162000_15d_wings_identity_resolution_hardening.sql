
-- 15D Wings™ identity subject resolution and integrity uniqueness hardening.

create unique index if not exists mission_party_roles_mission_subject_role_uidx
  on public.mission_party_roles (mission_id, subject_id, party_role);

create unique index if not exists mission_payment_evidence_payment_transaction_uidx
  on public.mission_payment_evidence (payment_transaction_id)
  where payment_transaction_id is not null;

create or replace function public.resolve_identity_subject_for_entity(
  p_entity_type text,
  p_entity_id text,
  p_subject_kind text,
  p_canonical_name text,
  p_country_code text,
  p_declared_capacity text default null,
  p_source_system text default '15D_WINGS'
)
returns uuid
language plpgsql
set search_path = ''
as $function$
declare
  v_subject_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if p_entity_type not in (
    'AUTH_USER','BROKER','BROKER_TEAM_MEMBER','BROKER_CLIENT','OPERATOR',
    'CLIENT_MISSION_PARTY','CORPORATE_ENTITY','OTHER'
  ) then
    raise exception 'INVALID_IDENTITY_ENTITY_TYPE';
  end if;
  if p_subject_kind not in ('PERSON','LEGAL_ENTITY') then
    raise exception 'INVALID_IDENTITY_SUBJECT_KIND';
  end if;
  if nullif(btrim(p_entity_id),'') is null or nullif(btrim(p_canonical_name),'') is null then
    raise exception 'IDENTITY_ENTITY_AND_NAME_REQUIRED';
  end if;
  if p_country_code is not null and p_country_code !~ '^[A-Z]{2}$' then
    raise exception 'INVALID_IDENTITY_COUNTRY_CODE';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_entity_type || ':' || p_entity_id, 0)
  );

  select subject_id into v_subject_id
  from public.identity_subject_links
  where entity_type = p_entity_type
    and entity_id = p_entity_id
    and link_status = 'ACTIVE'
  for update;

  if v_subject_id is not null then
    return v_subject_id;
  end if;

  insert into public.identity_subjects (subject_kind,canonical_name,country_code)
  values (p_subject_kind,btrim(p_canonical_name),p_country_code)
  returning id into v_subject_id;

  insert into public.identity_subject_links (
    subject_id,entity_type,entity_id,declared_capacity,source_system
  ) values (
    v_subject_id,p_entity_type,p_entity_id,p_declared_capacity,coalesce(p_source_system,'15D_WINGS')
  );

  return v_subject_id;
end;
$function$;

revoke all on function public.resolve_identity_subject_for_entity(text,text,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.resolve_identity_subject_for_entity(text,text,text,text,text,text,text) to service_role;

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
set search_path = ''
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
  if v_case.status in ('REJECTED','FAILED','EXPIRED','CANCELLED','REVOKED')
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

revoke all on function public.record_identity_verification_decision(uuid,text,text,text,text,text,timestamptz,jsonb,text,text) from public, anon, authenticated;
grant execute on function public.record_identity_verification_decision(uuid,text,text,text,text,text,timestamptz,jsonb,text,text) to service_role;
