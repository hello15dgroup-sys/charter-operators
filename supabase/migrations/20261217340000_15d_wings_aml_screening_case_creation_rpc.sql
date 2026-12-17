-- Provider-neutral AML screening case creation with per-subject/type version serialization.

create or replace function public.create_mission_aml_screening_case(
  p_mission_id text,
  p_subject_id uuid,
  p_screening_type text,
  p_provider_id uuid default null,
  p_provider_reference text default null,
  p_initial_status text default 'PENDING',
  p_normalized_result jsonb default '{}'::jsonb,
  p_actor_id text default null
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare
  v_version integer;
  v_case_id uuid;
  v_provider_status text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_screening_type is null or p_screening_type not in ('SANCTIONS','PEP','ADVERSE_MEDIA','BENEFICIAL_OWNERSHIP','PERIODIC_RESCREEN') then
    raise exception 'INVALID_AML_SCREENING_TYPE';
  end if;
  if p_initial_status is null or p_initial_status not in ('PENDING','REVIEW_REQUIRED') then
    raise exception 'INVALID_INITIAL_AML_SCREENING_STATUS';
  end if;
  if p_mission_id is null or p_subject_id is null then raise exception 'AML_SCREENING_PARTIES_REQUIRED'; end if;
  if nullif(btrim(p_actor_id),'') is null then raise exception 'AML_SCREENING_ACTOR_REQUIRED'; end if;
  if not exists(
    select 1 from public.mission_party_roles
    where mission_id=p_mission_id and subject_id=p_subject_id and party_role<>'OPERATOR_CONTACT'
  ) then raise exception 'AML_SCREENING_SUBJECT_NOT_A_MISSION_PARTY'; end if;

  if p_provider_id is not null then
    select provider_status into v_provider_status from public.verification_providers where id=p_provider_id;
    if not found or v_provider_status<>'ACTIVE' then raise exception 'AML_SCREENING_PROVIDER_NOT_ACTIVE'; end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'mission-aml-screening:'||p_mission_id||':'||p_subject_id::text||':'||p_screening_type,0
  ));
  select coalesce(max(screening_version),0)+1 into v_version
  from public.mission_aml_screening_cases
  where mission_id=p_mission_id and subject_id=p_subject_id and screening_type=p_screening_type;

  insert into public.mission_aml_screening_cases
    (mission_id,subject_id,provider_id,screening_type,status,risk_level,provider_reference,
     normalized_result,screening_version)
  values
    (p_mission_id,p_subject_id,p_provider_id,p_screening_type,p_initial_status,'UNASSESSED',
     nullif(left(p_provider_reference,160),''),coalesce(p_normalized_result,'{}'::jsonb),v_version)
  returning id into v_case_id;

  insert into public.mission_aml_audit_events
    (mission_id,screening_case_id,event_type,actor_type,actor_id,new_status,reason_code,event_metadata)
  values
    (p_mission_id,v_case_id,'SCREENING_CASE_CREATED','ICC_COMPLIANCE',p_actor_id,p_initial_status,
     'MISSION_AML_SCREENING_CASE_CREATED',
     jsonb_build_object('subject_id',p_subject_id,'screening_type',p_screening_type,
       'screening_version',v_version,'provider_id',p_provider_id,'provider_reference',p_provider_reference));

  return jsonb_build_object('success',true,'case_id',v_case_id,'screening_version',v_version,
    'screening_type',p_screening_type,'status',p_initial_status);
end;
$function$;

revoke all on function public.create_mission_aml_screening_case(text,uuid,text,uuid,text,text,jsonb,text) from public,anon,authenticated;
grant execute on function public.create_mission_aml_screening_case(text,uuid,text,uuid,text,text,jsonb,text) to service_role;
