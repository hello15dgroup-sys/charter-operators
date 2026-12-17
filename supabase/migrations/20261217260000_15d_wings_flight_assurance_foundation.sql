-- Flight assurance is a downstream execution gate. Mission sourcing is not a dispatch release.
alter table public.mission_operator_assurance
  drop constraint if exists mission_operator_assurance_pillar_check;
alter table public.mission_operator_assurance
  add constraint mission_operator_assurance_pillar_check
  check (pillar in ('FUEL','PERMIT','AIRCRAFT','CREW','PIC_ACKNOWLEDGEMENT','PIC_FINAL_GO_NO_GO',
    'LICENSED_DISPATCHER_ACKNOWLEDGEMENT','SLOT','PAYMENT','SOURCE_CONFIDENCE','OTHER'));

create table if not exists public.operator_personnel_auth_links (
  id uuid primary key default gen_random_uuid(),
  organisation_id text not null references public.organisations(id),
  operator_user_id text not null references public.operator_users(id),
  personnel_id text not null references public.operator_personnel(id),
  status text not null default 'ACTIVE' check (status in ('ACTIVE','REVOKED')),
  linked_by_user_id text not null references public.operator_users(id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (organisation_id,operator_user_id,personnel_id)
);
create index if not exists operator_personnel_auth_links_user_idx
  on public.operator_personnel_auth_links (organisation_id,operator_user_id,status);
alter table public.operator_personnel_auth_links enable row level security;
revoke all on public.operator_personnel_auth_links from anon,authenticated;
grant select,insert,update on public.operator_personnel_auth_links to service_role;

create or replace function private.mark_operator_flight_readiness_dirty()
returns trigger language plpgsql set search_path=''
as $function$
declare
  v_new jsonb;
  v_old jsonb;
  v_mission_id text;
  v_org_id text;
  v_tail text;
  v_event_id uuid;
begin
  if tg_op='DELETE' then v_old:=to_jsonb(old);
  else
    v_new:=to_jsonb(new);
    if tg_op='UPDATE' then v_old:=to_jsonb(old); end if;
  end if;

  if tg_table_name in ('mission_operator_assurance','mission_documents') then
    v_mission_id:=coalesce(v_new->>'mission_id',v_old->>'mission_id');
    update public.mission_integrity_assessments set assessment_dirty=true,updated_at=now() where mission_id=v_mission_id;
  elsif tg_table_name='operator_mission_engagements' then
    v_mission_id:=coalesce(v_new->>'mission_reference',v_old->>'mission_reference');
    update public.mission_integrity_assessments set assessment_dirty=true,updated_at=now() where mission_id=v_mission_id;
  elsif tg_table_name in ('operator_personnel','operator_documents','operators','operator_personnel_auth_links') then
    v_org_id:=coalesce(v_new->>'organisation_id',v_old->>'organisation_id');
    if tg_table_name='operator_documents' then v_org_id:=coalesce(v_new->>'operator_id',v_old->>'operator_id'); end if;
    if tg_table_name='operators' then v_org_id:=coalesce(v_new->>'id',v_old->>'id'); end if;
    update public.mission_integrity_assessments a set assessment_dirty=true,updated_at=now()
    where a.mission_id in (select m.id from public.missions m where m.operator_id=v_org_id);
  elsif tg_table_name in ('aircraft_documents','fleet_aircraft') then
    if tg_table_name='aircraft_documents' then
      select fa.tail_number into v_tail from public.fleet_aircraft fa
      where fa.id::text=coalesce(v_new->>'aircraft_id',v_old->>'aircraft_id');
    else
      v_tail:=coalesce(v_new->>'tail_number',v_old->>'tail_number');
    end if;
    update public.mission_integrity_assessments a set assessment_dirty=true,updated_at=now()
    where a.mission_id in (select m.id from public.missions m where m.operator_aircraft=v_tail);
  elsif tg_table_name='orm_document_requirements' then
    update public.mission_integrity_assessments set assessment_dirty=true,updated_at=now();
  elsif tg_table_name='document_intelligence_events' then
    v_event_id:=coalesce((v_new->>'id')::uuid,(v_old->>'id')::uuid);
    update public.mission_integrity_assessments a set assessment_dirty=true,updated_at=now()
    where a.mission_id in (
      select md.mission_id from public.mission_documents md where md.document_event_id=v_event_id
      union
      select m.id from public.aircraft_documents ad
        join public.fleet_aircraft fa on fa.id=ad.aircraft_id
        join public.missions m on m.operator_aircraft=fa.tail_number
        where ad.document_event_id=v_event_id
      union
      select m.id from public.operator_documents od
        join public.missions m on m.operator_id=od.operator_id
        where od.document_event_id=v_event_id
    );
  end if;

  if tg_op='DELETE' then return old; end if;
  return new;
end;
$function$;

drop trigger if exists trg_flight_dirty_mission_documents on public.mission_documents;
create trigger trg_flight_dirty_mission_documents after insert or update or delete on public.mission_documents
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_operator_assurance on public.mission_operator_assurance;
create trigger trg_flight_dirty_operator_assurance after insert or update or delete on public.mission_operator_assurance
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_operator_engagements on public.operator_mission_engagements;
create trigger trg_flight_dirty_operator_engagements after insert or update or delete on public.operator_mission_engagements
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_operator_personnel on public.operator_personnel;
create trigger trg_flight_dirty_operator_personnel after insert or update or delete on public.operator_personnel
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_operator_documents on public.operator_documents;
create trigger trg_flight_dirty_operator_documents after insert or update or delete on public.operator_documents
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_operator_records on public.operators;
create trigger trg_flight_dirty_operator_records after insert or update or delete on public.operators
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_aircraft_documents on public.aircraft_documents;
create trigger trg_flight_dirty_aircraft_documents after insert or update or delete on public.aircraft_documents
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_fleet_aircraft on public.fleet_aircraft;
create trigger trg_flight_dirty_fleet_aircraft after insert or update or delete on public.fleet_aircraft
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_document_requirements on public.orm_document_requirements;
create trigger trg_flight_dirty_document_requirements after insert or update or delete on public.orm_document_requirements
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_document_events on public.document_intelligence_events;
create trigger trg_flight_dirty_document_events after insert or update or delete on public.document_intelligence_events
for each row execute function private.mark_operator_flight_readiness_dirty();
drop trigger if exists trg_flight_dirty_personnel_auth_links on public.operator_personnel_auth_links;
create trigger trg_flight_dirty_personnel_auth_links after insert or update or delete on public.operator_personnel_auth_links
for each row execute function private.mark_operator_flight_readiness_dirty();

create or replace function private.record_operator_flight_assurance_event()
returns trigger language plpgsql set search_path=''
as $function$
begin
  insert into public.mission_integrity_events
    (mission_id,domain,event_type,previous_status,new_status,actor_type,actor_id,reason_code,event_payload)
  values
    (new.mission_id,'FLIGHT','OPERATOR_ASSURANCE_'||new.pillar,null,new.assurance_status,
     coalesce(new.source_channel,'OPERATOR'),coalesce(new.source_identity,new.verified_by),
     'OPERATOR_FLIGHT_ASSURANCE_RECORDED',
     jsonb_build_object('assurance_id',new.id,'operator_id',new.operator_id,'pillar',new.pillar,
       'version',new.version,'evidence_reference',new.evidence_reference));
  return new;
end;
$function$;
drop trigger if exists trg_operator_flight_assurance_audit on public.mission_operator_assurance;
create trigger trg_operator_flight_assurance_audit after insert on public.mission_operator_assurance
for each row execute function private.record_operator_flight_assurance_event();

create or replace function public.record_mission_flight_assurance(
  p_mission_id text,
  p_operator_id text,
  p_pillar text,
  p_assurance_status text,
  p_evidence_type text,
  p_evidence_reference text,
  p_evidence_payload jsonb,
  p_source_channel text,
  p_source_identity text,
  p_actor_type text,
  p_actor_id text,
  p_operator_user_id text default null,
  p_valid_until timestamptz default null
)
returns jsonb
language plpgsql
set search_path=''
as $function$
declare
  v_mission public.missions%rowtype;
  v_person public.operator_personnel%rowtype;
  v_version integer;
  v_assurance_id uuid;
  v_crew jsonb;
  v_crew_status text;
  v_person_id text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' and current_user<>'postgres' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_pillar is null or p_pillar not in ('FUEL','PERMIT','AIRCRAFT','CREW','PIC_ACKNOWLEDGEMENT','PIC_FINAL_GO_NO_GO','LICENSED_DISPATCHER_ACKNOWLEDGEMENT','SLOT','PAYMENT','SOURCE_CONFIDENCE','OTHER') then
    raise exception 'INVALID_FLIGHT_ASSURANCE_PILLAR';
  end if;
  if p_assurance_status is null or p_assurance_status not in ('PENDING','REQUESTED','RECEIVED','VERIFIED','AT_RISK','OVERDUE','DISPUTED','NOT_APPLICABLE','FAILED') then
    raise exception 'INVALID_FLIGHT_ASSURANCE_STATUS';
  end if;
  if p_actor_type is null or p_actor_type not in ('OPERATOR','PIC','LICENSED_DISPATCHER','ICC_COMPLIANCE','SYSTEM') then
    raise exception 'INVALID_FLIGHT_ASSURANCE_ACTOR';
  end if;
  if p_assurance_status in ('VERIFIED','FAILED') and nullif(btrim(p_evidence_reference),'') is null then
    raise exception 'FLIGHT_ASSURANCE_EVIDENCE_REFERENCE_REQUIRED';
  end if;
  if p_evidence_payload is not null and pg_column_size(p_evidence_payload)>32768 then
    raise exception 'FLIGHT_ASSURANCE_PAYLOAD_TOO_LARGE';
  end if;

  select * into v_mission from public.missions where id=p_mission_id for share;
  if not found or v_mission.operator_id is distinct from p_operator_id then raise exception 'MISSION_OPERATOR_ASSIGNMENT_MISMATCH'; end if;
  if not exists (
    select 1 from public.operator_mission_engagements e
    where e.mission_reference=p_mission_id and e.organisation_id=p_operator_id and e.status='ACCEPTED'
  ) then raise exception 'ACCEPTED_OPERATOR_MISSION_ENGAGEMENT_REQUIRED'; end if;

  if p_actor_type='OPERATOR' and (p_operator_user_id is null or not exists(select 1 from public.organisation_memberships m where m.user_id=p_operator_user_id and m.organisation_id=p_operator_id and m.status='ACTIVE')) then
    raise exception 'ACTIVE_OPERATOR_USER_MEMBERSHIP_REQUIRED';
  end if;

  if p_pillar in ('PIC_ACKNOWLEDGEMENT','PIC_FINAL_GO_NO_GO') then
    if p_actor_type<>'PIC' or p_operator_user_id is null then raise exception 'PIC_IDENTITY_REQUIRED'; end if;
    select * into v_person from public.operator_personnel
    where id=p_actor_id and organisation_id=p_operator_id and role='PIC_CAPTAIN' and status='VERIFIED';
    if not found then raise exception 'VERIFIED_PIC_PERSONNEL_REQUIRED'; end if;
    if not exists (
      select 1 from public.operator_personnel_auth_links l
      where l.organisation_id=p_operator_id and l.operator_user_id=p_operator_user_id
        and l.personnel_id=p_actor_id and l.status='ACTIVE'
    ) or not exists(select 1 from public.organisation_memberships m where m.user_id=p_operator_user_id and m.organisation_id=p_operator_id and m.status='ACTIVE') then raise exception 'PIC_AUTHENTICATED_PERSONNEL_LINK_REQUIRED'; end if;
    select evidence_payload,assurance_status into v_crew,v_crew_status from public.mission_operator_assurance
    where mission_id=p_mission_id and operator_id=p_operator_id and pillar='CREW'
    order by version desc limit 1;
    if v_crew is null or v_crew_status<>'VERIFIED' or v_crew->>'pic_personnel_id' is distinct from p_actor_id then
      raise exception 'PIC_NOT_ASSIGNED_TO_MISSION_CREW';
    end if;
    if p_pillar='PIC_ACKNOWLEDGEMENT' and p_assurance_status<>'VERIFIED' then raise exception 'PIC_ACKNOWLEDGEMENT_MUST_BE_VERIFIED'; end if;
    if p_pillar='PIC_FINAL_GO_NO_GO' and (p_assurance_status not in ('VERIFIED','FAILED')
       or (p_assurance_status='VERIFIED' and (p_valid_until is null or p_valid_until<=now() or p_valid_until>now()+interval '24 hours'))) then
      raise exception 'VALID_TIME_BOUNDED_PIC_FINAL_DECISION_REQUIRED';
    end if;
  elsif p_pillar='LICENSED_DISPATCHER_ACKNOWLEDGEMENT' then
    if p_assurance_status='NOT_APPLICABLE' and p_actor_type='ICC_COMPLIANCE' then
      if nullif(btrim(p_evidence_reference),'') is null or nullif(btrim(p_evidence_payload->>'reason_code'),'') is null then
        raise exception 'DISPATCHER_NOT_APPLICABLE_BASIS_REQUIRED';
      end if;
    else
      if p_actor_type<>'LICENSED_DISPATCHER' or p_operator_user_id is null or p_assurance_status<>'VERIFIED' then raise exception 'LICENSED_DISPATCHER_IDENTITY_REQUIRED'; end if;
      select * into v_person from public.operator_personnel
      where id=p_actor_id and organisation_id=p_operator_id and role='DISPATCHER' and status='VERIFIED';
      if not found or not exists (
        select 1 from public.operator_personnel_auth_links l
        where l.organisation_id=p_operator_id and l.operator_user_id=p_operator_user_id
          and l.personnel_id=p_actor_id and l.status='ACTIVE'
      ) or not exists(select 1 from public.organisation_memberships m where m.user_id=p_operator_user_id and m.organisation_id=p_operator_id and m.status='ACTIVE') then raise exception 'VERIFIED_DISPATCHER_PERSONNEL_LINK_REQUIRED'; end if;
      select evidence_payload,assurance_status into v_crew,v_crew_status from public.mission_operator_assurance
      where mission_id=p_mission_id and operator_id=p_operator_id and pillar='CREW'
      order by version desc limit 1;
      if v_crew is null or v_crew_status<>'VERIFIED' or v_crew->>'dispatcher_personnel_id' is distinct from p_actor_id then
        raise exception 'DISPATCHER_NOT_ASSIGNED_TO_MISSION_CREW';
      end if;
    end if;
  elsif p_pillar='AIRCRAFT' and p_assurance_status='VERIFIED' then
    if nullif(v_mission.operator_aircraft,'') is null or p_actor_type not in ('OPERATOR','ICC_COMPLIANCE') then
      raise exception 'ASSIGNED_AIRCRAFT_AND_REVIEWER_REQUIRED';
    end if;
    if not exists(select 1 from public.orm_aircraft_document_readiness r
      where r.tail_number=v_mission.operator_aircraft and r.document_readiness='READY'
        and r.mandatory_documents_required>0 and r.mandatory_documents_satisfied>=r.mandatory_documents_required) then
      raise exception 'AIRCRAFT_ORM_DOCUMENT_READINESS_REQUIRED';
    end if;
  elsif p_pillar in ('PERMIT','SLOT','FUEL') and p_assurance_status in ('VERIFIED','NOT_APPLICABLE') then
    if p_actor_type<>'ICC_COMPLIANCE' then raise exception 'ICC_OPERATIONAL_EVIDENCE_REVIEW_REQUIRED'; end if;
    if p_pillar='PERMIT' and p_assurance_status='NOT_APPLICABLE' and v_mission.permit_required is true then
      raise exception 'REQUIRED_PERMIT_CANNOT_BE_NOT_APPLICABLE';
    end if;
    if p_pillar='FUEL' and p_assurance_status='NOT_APPLICABLE'
       and (nullif(v_mission.fuel_supplier,'') is not null or nullif(v_mission.fuel_release_number,'') is not null) then
      raise exception 'DECLARED_FUEL_REQUIREMENT_CANNOT_BE_NOT_APPLICABLE';
    end if;
  elsif p_pillar='CREW' then
    if p_actor_type not in ('OPERATOR','ICC_COMPLIANCE') then raise exception 'CREW_MANIFEST_REVIEW_AUTHORITY_REQUIRED'; end if;
    if jsonb_typeof(p_evidence_payload->'crew_personnel_ids')<>'array'
       or nullif(p_evidence_payload->>'pic_personnel_id','') is null then raise exception 'CREW_MANIFEST_PIC_AND_ROSTER_REQUIRED'; end if;
    if not exists (
      select 1 from public.operator_personnel p
      where p.id=p_evidence_payload->>'pic_personnel_id'
        and p.organisation_id=p_operator_id and p.role='PIC_CAPTAIN' and p.status='VERIFIED'
    ) then raise exception 'VERIFIED_PIC_PERSONNEL_REQUIRED'; end if;
    if nullif(p_evidence_payload->>'dispatcher_personnel_id','') is not null and
       not (p_evidence_payload->'crew_personnel_ids' ? (p_evidence_payload->>'dispatcher_personnel_id')) then
      raise exception 'DISPATCHER_MUST_BE_INCLUDED_IN_CREW_MANIFEST';
    end if;
    for v_person_id in select jsonb_array_elements_text(p_evidence_payload->'crew_personnel_ids')
    loop
      if not exists(select 1 from public.operator_personnel p where p.id=v_person_id and p.organisation_id=p_operator_id and p.status='VERIFIED') then
        raise exception 'CREW_MEMBER_NOT_VERIFIED';
      end if;
    end loop;
  elsif p_actor_type not in ('OPERATOR','ICC_COMPLIANCE','SYSTEM') then
    raise exception 'OPERATOR_ASSURANCE_ACTOR_REQUIRED';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_mission_id||':'||p_operator_id||':'||p_pillar,0));
  select coalesce(max(version),0)+1 into v_version from public.mission_operator_assurance
  where mission_id=p_mission_id and operator_id=p_operator_id and pillar=p_pillar;

  insert into public.mission_operator_assurance
    (mission_id,operator_id,pillar,assurance_status,evidence_type,evidence_reference,evidence_payload,
     source_channel,source_identity,requested_at,received_at,due_at,verified_at,verified_by,notes,version,updated_at)
  values
    (p_mission_id,p_operator_id,p_pillar,p_assurance_status,p_evidence_type,p_evidence_reference,
     coalesce(p_evidence_payload,'{}'::jsonb),p_source_channel,p_source_identity,now(),now(),p_valid_until,
     case when p_assurance_status in ('VERIFIED','FAILED') then now() else null end,
     p_actor_id,left(coalesce(p_evidence_payload->>'notes',''),1000),v_version,now())
  returning id into v_assurance_id;

  return jsonb_build_object('success',true,'assurance_id',v_assurance_id,'pillar',p_pillar,
    'assurance_status',p_assurance_status,'version',v_version);
end;
$function$;
revoke all on function public.record_mission_flight_assurance(text,text,text,text,text,text,jsonb,text,text,text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.record_mission_flight_assurance(text,text,text,text,text,text,jsonb,text,text,text,text,text,timestamptz) to service_role;

create or replace function private.mark_mission_operator_assignment_dirty()
returns trigger language plpgsql set search_path=''
as $function$
begin
  update public.mission_integrity_assessments
  set assessment_dirty=true,updated_at=now()
  where mission_id=new.id;
  return new;
end;
$function$;
drop trigger if exists trg_flight_dirty_mission_assignment on public.missions;
create trigger trg_flight_dirty_mission_assignment
after update of operator_id,operator_aircraft,permit_required,fuel_supplier,fuel_release_number,fuel_status
on public.missions
for each row execute function private.mark_mission_operator_assignment_dirty();
