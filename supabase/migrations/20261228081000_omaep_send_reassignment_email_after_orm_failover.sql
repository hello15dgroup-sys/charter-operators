alter table public.mission_backup_heartbeat_outbox
  drop constraint if exists mission_backup_heartbeat_outbox_heartbeat_id_key;
create unique index if not exists mission_backup_heartbeat_outbox_heartbeat_event_uidx
  on public.mission_backup_heartbeat_outbox(heartbeat_id,event_type);

alter table public.mission_backup_heartbeat_outbox
  drop constraint if exists mission_backup_heartbeat_outbox_event_type_check;
alter table public.mission_backup_heartbeat_outbox
  add constraint mission_backup_heartbeat_outbox_event_type_check
  check (event_type = any (array[
    'BACKUP_HEARTBEAT_REQUESTED',
    'MISSION_AVAILABILITY_HEARTBEAT_REQUESTED',
    'MISSION_AVAILABILITY_HEARTBEAT_ESCALATED',
    'MISSION_AVAILABILITY_HEARTBEAT_REASSIGNED'
  ]::text[]));

alter table public.mission_backup_heartbeat_events
  drop constraint if exists mission_backup_heartbeat_events_event_type_check;
alter table public.mission_backup_heartbeat_events
  add constraint mission_backup_heartbeat_events_event_type_check
  check (event_type = any (array[
    'HEARTBEAT_QUEUED','HEARTBEAT_ESCALATED','HEARTBEAT_SENT',
    'HOT_READY','NOT_READY','HEARTBEAT_TIMEOUT','MARKED_UNAVAILABLE',
    'PROMOTED','PROMOTED_TO_PRIMARY','PAUSED',
    'HEARTBEAT_AVAILABILITY_CONFIRMED','HEARTBEAT_AVAILABILITY_CONFLICT',
    'ACK_CLICKED','AUDIO_UNLOCKED','AUDIO_FIRED','SPEECH_FIRED',
    'PUSH_RECEIVED','PUSH_SENT','EMAIL_SENT','FAILOVER_TRIGGERED','FAILOVER_BLOCKED',
    'MISSION_REASSIGNED'
  ]::text[]));

create or replace function public.enqueue_orm_mission_reassignment_email()
returns trigger language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_rotation jsonb; v_replacement public.operator_quotes%rowtype;
begin
  if new.event_type<>'FAILOVER_TRIGGERED' then return new; end if;
  v_rotation:=coalesce(new.payload->'rotation_result','{}'::jsonb);
  if coalesce(v_rotation->>'rotated_to','')='' or coalesce(v_rotation->>'quote_id','')='' then return new; end if;
  select * into v_replacement from public.operator_quotes q
    where q.id=(v_rotation->>'quote_id')::uuid and q.mission_id=new.mission_id;
  if not found then return new; end if;
  insert into public.mission_backup_heartbeat_outbox(
    heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,payload
  ) values (
    new.heartbeat_id,new.mission_id,new.operator_quote_id,new.operator_id,
    'MISSION_AVAILABILITY_HEARTBEAT_REASSIGNED',
    jsonb_build_object('heartbeat_id',new.heartbeat_id,'mission_id',new.mission_id,
      'operator_quote_id',new.operator_quote_id,'operator_id',new.operator_id,
      'previous_tail_number',(select h.tail_number from public.mission_heartbeats h where h.id=new.heartbeat_id),
      'replacement_operator_id',v_replacement.operator_id,'replacement_quote_id',v_replacement.id,
      'replacement_tail_number',v_replacement.aircraft_tail_number,
      'reason','ORM automatic failover after aircraft availability conflict or missed response',
      'rotation_result',v_rotation)
  ) on conflict(heartbeat_id,event_type) do nothing;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    new.config_id,new.heartbeat_id,new.mission_id,new.operator_quote_id,new.operator_id,
    'MISSION_REASSIGNED','HB_MISSION_REASSIGNED:'||new.heartbeat_id::text,'ORM_ROTATION_ENGINE',
    jsonb_build_object('replacement_operator_id',v_replacement.operator_id,
      'replacement_quote_id',v_replacement.id,'replacement_tail_number',v_replacement.aircraft_tail_number)
  ) on conflict(idempotency_key) do nothing;
  return new;
end;
$$;

drop trigger if exists trg_enqueue_orm_mission_reassignment_email on public.mission_backup_heartbeat_events;
create trigger trg_enqueue_orm_mission_reassignment_email
after insert on public.mission_backup_heartbeat_events
for each row execute function public.enqueue_orm_mission_reassignment_email();

create or replace function public.mission_complete_backup_heartbeat_outbox(
  p_outbox_id uuid,p_worker_id text,p_success boolean,p_error text default null
)
returns void language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_row public.mission_backup_heartbeat_outbox%rowtype;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  select * into v_row from public.mission_backup_heartbeat_outbox where id=p_outbox_id for update;
  if not found then raise exception 'OUTBOX_ITEM_NOT_FOUND'; end if;
  if v_row.status<>'PROCESSING' or v_row.locked_by<>p_worker_id then raise exception 'OUTBOX_LOCK_NOT_OWNED'; end if;
  if p_success then
    update public.mission_backup_heartbeat_outbox set status='SENT',sent_at=now(),locked_at=null,locked_by=null,last_error=null where id=p_outbox_id;
    insert into public.mission_backup_heartbeat_events(
      config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
    )
    select h.heartbeat_config_id,h.id,h.mission_id,h.operator_quote_id,h.operator_id,
      'EMAIL_SENT','HB_EMAIL_SENT:'||v_row.id::text,'HEARTBEAT_NOTIFICATION_WORKER',
      jsonb_build_object('channel','EMAIL','outbox_id',v_row.id,'outbox_event_type',v_row.event_type)
    from public.mission_heartbeats h where h.id=v_row.heartbeat_id and h.heartbeat_config_id is not null
    on conflict(idempotency_key) do nothing;
  elsif v_row.attempts>=v_row.max_attempts then
    update public.mission_backup_heartbeat_outbox set status='FAILED',locked_at=null,locked_by=null,
      last_error=left(coalesce(p_error,'NOTIFICATION_DELIVERY_FAILED'),2000) where id=p_outbox_id;
  else
    update public.mission_backup_heartbeat_outbox set status='PENDING',
      available_at=now()+make_interval(secs=>least(3600,(5*power(2,least(v_row.attempts,9)))::integer)),
      locked_at=null,locked_by=null,last_error=left(coalesce(p_error,'NOTIFICATION_DELIVERY_FAILED'),2000)
    where id=p_outbox_id;
  end if;
end;
$$;
