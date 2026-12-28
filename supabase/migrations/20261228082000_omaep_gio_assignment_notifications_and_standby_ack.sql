alter table public.mission_protocol_assignments
  add column if not exists standby_readiness_status text not null default 'PENDING',
  add column if not exists standby_acknowledged_at timestamptz,
  add column if not exists standby_acknowledged_by_user_id uuid references auth.users(id) on delete set null;
alter table public.mission_protocol_assignments
  drop constraint if exists mission_protocol_assignments_standby_readiness_status_check;
alter table public.mission_protocol_assignments
  add constraint mission_protocol_assignments_standby_readiness_status_check
  check (standby_readiness_status in ('PENDING','READY','UNAVAILABLE'));

create table if not exists public.gio_mission_notification_outbox (
  id uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references public.mission_protocol_assignments(id) on delete cascade,
  mission_id text not null references public.missions(id) on delete cascade,
  gio_intel_id uuid not null references public.gio_intel(id) on delete restrict,
  event_type text not null check (event_type in ('GIO_TASK_ASSIGNED','GIO_STANDBY_ASSIGNED','GIO_TASK_REASSIGNED')),
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'PENDING' check (status in ('PENDING','PROCESSING','SENT','FAILED')),
  attempts integer not null default 0,
  max_attempts integer not null default 8,
  available_at timestamptz not null default now(),
  locked_at timestamptz,
  locked_by text,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  constraint gio_mission_notification_outbox_unique_event unique(assignment_id,event_type)
);
create index if not exists gio_mission_notification_outbox_claim_idx
  on public.gio_mission_notification_outbox(status,available_at,created_at);
alter table public.gio_mission_notification_outbox enable row level security;
revoke all on public.gio_mission_notification_outbox from public,anon,authenticated;
grant all on public.gio_mission_notification_outbox to service_role;

create or replace function public.enqueue_gio_mission_assignment_notification()
returns trigger language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_event text;
begin
  if tg_op='INSERT' then
    if new.status='ASSIGNED' and new.is_primary then v_event:='GIO_TASK_ASSIGNED';
    elsif new.status='SHORTLISTED' and not new.is_primary then v_event:='GIO_STANDBY_ASSIGNED';
    else return new; end if;
  else
    if new.status='ASSIGNED' and new.is_primary
      and (old.status is distinct from new.status or old.is_primary is distinct from new.is_primary) then v_event:='GIO_TASK_REASSIGNED';
    elsif new.status='SHORTLISTED' and not new.is_primary
      and (old.status is distinct from new.status or old.is_primary is distinct from new.is_primary) then v_event:='GIO_STANDBY_ASSIGNED';
    else return new; end if;
  end if;
  insert into public.gio_mission_notification_outbox(assignment_id,mission_id,gio_intel_id,event_type,payload)
  values(new.id,new.mission_id,new.gio_intel_id,v_event,
    jsonb_build_object('assignment_id',new.id,'mission_id',new.mission_id,'gio_intel_id',new.gio_intel_id,
      'protocol_type',new.protocol_type,'is_primary',new.is_primary,'assignment_status',new.status,
      'assigned_at',coalesce(new.assigned_at,now())))
  on conflict(assignment_id,event_type) do nothing;
  return new;
end;
$$;
drop trigger if exists trg_enqueue_gio_mission_assignment_notification on public.mission_protocol_assignments;
create trigger trg_enqueue_gio_mission_assignment_notification
after insert or update of status,is_primary on public.mission_protocol_assignments
for each row execute function public.enqueue_gio_mission_assignment_notification();

create or replace function public.gio_acknowledge_standby_readiness(p_assignment_id uuid,p_readiness text)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','auth','pg_temp'
as $$
declare v_uid uuid:=auth.uid(); v_gio_id uuid; v_assignment public.mission_protocol_assignments%rowtype;
begin
  if v_uid is null then raise exception 'AUTHENTICATION_REQUIRED'; end if;
  if p_readiness not in ('READY','UNAVAILABLE') then raise exception 'INVALID_STANDBY_READINESS'; end if;
  select id into v_gio_id from public.gio_intel where auth_user_id=v_uid;
  if v_gio_id is null then raise exception 'GIO_IDENTITY_NOT_LINKED'; end if;
  select * into v_assignment from public.mission_protocol_assignments
    where id=p_assignment_id and gio_intel_id=v_gio_id for update;
  if not found then raise exception 'GIO_ASSIGNMENT_NOT_FOUND'; end if;
  if v_assignment.status<>'SHORTLISTED' or v_assignment.is_primary is true then raise exception 'ASSIGNMENT_NOT_STANDBY'; end if;
  update public.mission_protocol_assignments set standby_readiness_status=p_readiness,
    standby_acknowledged_at=now(),standby_acknowledged_by_user_id=v_uid,updated_at=now()
  where id=p_assignment_id;
  return jsonb_build_object('success',true,'assignment_id',p_assignment_id,'standby_readiness_status',p_readiness);
end;
$$;

create or replace function public.gio_claim_mission_notification_outbox(p_worker_id text,p_limit integer default 40)
returns setof public.gio_mission_notification_outbox
language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  return query
  with candidates as (
    select id from public.gio_mission_notification_outbox
    where status in ('PENDING','FAILED') and available_at<=now() and attempts<max_attempts
    order by created_at for update skip locked limit greatest(1,least(coalesce(p_limit,40),100))
  )
  update public.gio_mission_notification_outbox o
  set status='PROCESSING',attempts=o.attempts+1,locked_at=now(),locked_by=p_worker_id
  from candidates c where o.id=c.id returning o.*;
end;
$$;

create or replace function public.gio_complete_mission_notification_outbox(
  p_outbox_id uuid,p_worker_id text,p_success boolean,p_error text default null
)
returns void language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_row public.gio_mission_notification_outbox%rowtype;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  select * into v_row from public.gio_mission_notification_outbox where id=p_outbox_id for update;
  if not found then raise exception 'GIO_OUTBOX_ITEM_NOT_FOUND'; end if;
  if v_row.status<>'PROCESSING' or v_row.locked_by<>p_worker_id then raise exception 'GIO_OUTBOX_LOCK_NOT_OWNED'; end if;
  if p_success then
    update public.gio_mission_notification_outbox set status='SENT',sent_at=now(),locked_at=null,locked_by=null,last_error=null where id=p_outbox_id;
  elsif v_row.attempts>=v_row.max_attempts then
    update public.gio_mission_notification_outbox set status='FAILED',locked_at=null,locked_by=null,last_error=left(coalesce(p_error,'GIO_EMAIL_FAILED'),2000) where id=p_outbox_id;
  else
    update public.gio_mission_notification_outbox set status='PENDING',
      available_at=now()+make_interval(secs=>least(3600,(5*power(2,least(v_row.attempts,9)))::integer)),
      locked_at=null,locked_by=null,last_error=left(coalesce(p_error,'GIO_EMAIL_FAILED'),2000)
    where id=p_outbox_id;
  end if;
end;
$$;

revoke all on function public.gio_acknowledge_standby_readiness(uuid,text) from public,anon;
grant execute on function public.gio_acknowledge_standby_readiness(uuid,text) to authenticated;
revoke all on function public.gio_claim_mission_notification_outbox(text,integer) from public,anon,authenticated;
grant execute on function public.gio_claim_mission_notification_outbox(text,integer) to service_role;
revoke all on function public.gio_complete_mission_notification_outbox(uuid,text,boolean,text) from public,anon,authenticated;
grant execute on function public.gio_complete_mission_notification_outbox(uuid,text,boolean,text) to service_role;
