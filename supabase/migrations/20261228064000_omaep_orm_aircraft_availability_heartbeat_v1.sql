-- OMAEP-v1.0 / ORM aircraft availability heartbeat
-- This extends the existing ORM heartbeat tables and pivot engine. It does not create a parallel allocator.

create or replace function public.validate_mission_backup_heartbeat_config()
returns trigger language plpgsql
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_quote public.operator_quotes%rowtype;
begin
  select * into v_quote from public.operator_quotes q
  where q.id=new.operator_quote_id and q.mission_id=new.mission_id and q.operator_id=new.operator_id;
  if not found then raise exception 'HEARTBEAT_QUOTE_MISSION_OPERATOR_MISMATCH'; end if;
  if not ((v_quote.is_selected is true and v_quote.status='ACTIVE')
       or (v_quote.is_selected is false and v_quote.status='POSITIONED')) then
    raise exception 'HEARTBEAT_TARGET_MUST_BE_ACTIVE_PRIMARY_OR_POSITIONED_ORM_CANDIDATE';
  end if;
  if nullif(btrim(v_quote.aircraft_tail_number),'') is null then raise exception 'HEARTBEAT_AIRCRAFT_TAIL_REQUIRED'; end if;
  return new;
end;
$$;

create or replace function public.sync_operator_promotion_to_activation_and_heartbeat()
returns trigger language plpgsql
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_etd timestamptz; v_interval integer; v_response_window integer; v_cfg record;
begin
  if new.aircraft_tail_number is not null
     and ((new.is_selected is true and new.status='ACTIVE')
       or (new.is_selected is false and new.status='POSITIONED'))
     and (new.valid_until is null or new.valid_until>now()) then
    select m.etd into v_etd from public.missions m where m.id=new.mission_id;
    if v_etd is not null and v_etd<=now()+interval '72 hours' then
      v_interval:=7200; v_response_window:=3300;
    else
      v_interval:=21600; v_response_window:=6300;
    end if;

    insert into public.mission_backup_heartbeat_config(
      mission_id,operator_quote_id,operator_id,heartbeat_interval_seconds,
      response_window_seconds,max_consecutive_misses,next_ping_at,readiness_status,is_active
    ) values (new.mission_id,new.id,new.operator_id,v_interval,v_response_window,1,now(),'PENDING',true)
    on conflict (mission_id,operator_quote_id) do nothing;

    if new.is_selected is true and new.status='ACTIVE' then
      update public.operator_activation_schedules
         set is_current_operator=false,updated_at=now()
       where mission_id=new.mission_id and is_current_operator is true and operator_quote_id is distinct from new.id;
      update public.operator_activation_schedules
         set is_current_operator=true,updated_at=now()
       where mission_id=new.mission_id and operator_quote_id=new.id;

      update public.mission_backup_heartbeat_config
         set heartbeat_interval_seconds=v_interval,response_window_seconds=v_response_window,
             max_consecutive_misses=1,readiness_status='PENDING',is_active=true,next_ping_at=now(),
             last_response=null,last_response_at=null,consecutive_misses=0,updated_at=now()
       where mission_id=new.mission_id and operator_quote_id=new.id;

      for v_cfg in select c.* from public.mission_backup_heartbeat_config c
        where c.mission_id=new.mission_id and c.operator_quote_id=new.id
      loop
        insert into public.mission_backup_heartbeat_events(
          config_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
        ) values (
          v_cfg.id,v_cfg.mission_id,v_cfg.operator_quote_id,v_cfg.operator_id,'PROMOTED_TO_PRIMARY',
          'HB_PROMOTED_TO_PRIMARY:'||v_cfg.id::text||':'||new.id::text||':'||
            floor(extract(epoch from clock_timestamp())*1000)::bigint::text,
          'ORM_PIVOT_ENGINE',jsonb_build_object('quote_id',new.id,'selection_rank',new.selection_rank,'heartbeat_restarted',true)
        ) on conflict(idempotency_key) do nothing;
      end loop;
    else
      update public.mission_backup_heartbeat_config
         set is_active=true,
             readiness_status=case when readiness_status in ('PAUSED','PROMOTED') then 'PENDING' else readiness_status end,
             next_ping_at=case when readiness_status in ('PAUSED','PROMOTED') then now() else next_ping_at end,
             updated_at=now()
       where mission_id=new.mission_id and operator_quote_id=new.id and readiness_status<>'UNAVAILABLE';
    end if;
  else
    update public.operator_activation_schedules set is_current_operator=false,updated_at=now()
    where operator_quote_id=new.id and is_current_operator is true;
    update public.mission_backup_heartbeat_config
       set is_active=false,readiness_status=case when readiness_status='UNAVAILABLE' then 'UNAVAILABLE' else 'PAUSED' end,
           updated_at=now()
     where mission_id=new.mission_id and operator_quote_id=new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_sync_operator_promotion_to_activation_and_heartbeat on public.operator_quotes;
create trigger trg_sync_operator_promotion_to_activation_and_heartbeat
after insert or update of is_selected,status,aircraft_tail_number,valid_until
on public.operator_quotes for each row
execute function public.sync_operator_promotion_to_activation_and_heartbeat();

create or replace function public.mission_queue_due_backup_heartbeats(p_limit integer default 100)
returns integer language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_cfg public.mission_backup_heartbeat_config%rowtype; v_heartbeat_id uuid; v_count integer:=0; v_now timestamptz:=now();
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_limit<1 or p_limit>500 then raise exception 'INVALID_LIMIT'; end if;
  for v_cfg in
    select c.* from public.mission_backup_heartbeat_config c
    join public.operator_quotes q on q.id=c.operator_quote_id and q.mission_id=c.mission_id and q.operator_id=c.operator_id
    where c.is_active is true and c.next_ping_at<=v_now and c.readiness_status in ('PENDING','HOT_READY')
      and ((q.is_selected is true and q.status='ACTIVE') or (q.is_selected is false and q.status='POSITIONED'))
      and (q.valid_until is null or q.valid_until>v_now)
      and nullif(btrim(q.aircraft_tail_number),'') is not null
      and not exists(select 1 from public.mission_heartbeats h where h.heartbeat_config_id=c.id and h.status='AWAITING_RESPONSE')
    order by c.next_ping_at,c.created_at for update of c skip locked limit p_limit
  loop
    update public.mission_backup_heartbeat_config
       set sequence_no=sequence_no+1,last_ping_at=v_now,
           next_ping_at=v_now+make_interval(secs=>heartbeat_interval_seconds),updated_at=v_now
     where id=v_cfg.id returning * into v_cfg;

    insert into public.mission_heartbeats(
      mission_id,operator_id,tail_number,status,pinged_at,timeout_at,
      heartbeat_config_id,operator_quote_id,sequence_no,idempotency_key
    )
    select v_cfg.mission_id,v_cfg.operator_id,q.aircraft_tail_number,'AWAITING_RESPONSE',v_now,
      v_now+make_interval(secs=>v_cfg.response_window_seconds),v_cfg.id,v_cfg.operator_quote_id,v_cfg.sequence_no,
      'MISSION_AVAILABILITY_HEARTBEAT:'||v_cfg.id::text||':'||v_cfg.sequence_no::text
    from public.operator_quotes q where q.id=v_cfg.operator_quote_id returning id into v_heartbeat_id;

    insert into public.mission_backup_heartbeat_events(
      config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload,occurred_at
    ) values (
      v_cfg.id,v_heartbeat_id,v_cfg.mission_id,v_cfg.operator_quote_id,v_cfg.operator_id,
      'HEARTBEAT_QUEUED','HB_QUEUED:'||v_cfg.id::text||':'||v_cfg.sequence_no::text,'MISSION_HEARTBEAT_ENGINE',
      jsonb_build_object('sequence_no',v_cfg.sequence_no,'response_window_seconds',v_cfg.response_window_seconds,
        'response_deadline',v_now+make_interval(secs=>v_cfg.response_window_seconds),
        'selection_role',case when exists(select 1 from public.operator_quotes q2 where q2.id=v_cfg.operator_quote_id and q2.is_selected is true and q2.status='ACTIVE') then 'PRIMARY' else 'POSITIONED_BACKUP' end),
      v_now
    ) on conflict(idempotency_key) do nothing;

    insert into public.mission_backup_heartbeat_outbox(heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,payload)
    values (
      v_heartbeat_id,v_cfg.mission_id,v_cfg.operator_quote_id,v_cfg.operator_id,'MISSION_AVAILABILITY_HEARTBEAT_REQUESTED',
      jsonb_build_object('heartbeat_id',v_heartbeat_id,'mission_id',v_cfg.mission_id,
        'operator_quote_id',v_cfg.operator_quote_id,'operator_id',v_cfg.operator_id,'sequence_no',v_cfg.sequence_no,
        'tail_number',(select q.aircraft_tail_number from public.operator_quotes q where q.id=v_cfg.operator_quote_id),
        'selection_rank',(select q.selection_rank from public.operator_quotes q where q.id=v_cfg.operator_quote_id),
        'is_primary',(select q.is_selected from public.operator_quotes q where q.id=v_cfg.operator_quote_id),
        'response_deadline',v_now+make_interval(secs=>v_cfg.response_window_seconds))
    );
    v_count:=v_count+1;
  end loop;
  return v_count;
end;
$$;

create or replace function public.mission_expire_due_backup_heartbeats()
returns integer language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_h public.mission_heartbeats%rowtype; v_cfg public.mission_backup_heartbeat_config%rowtype;
  v_quote public.operator_quotes%rowtype; v_count integer:=0; v_rotation jsonb;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  for v_h in select h.* from public.mission_heartbeats h
    where h.status='AWAITING_RESPONSE' and h.timeout_at<=now() and h.heartbeat_config_id is not null
    order by h.timeout_at for update skip locked
  loop
    update public.mission_heartbeats set status='TIMEOUT' where id=v_h.id and status='AWAITING_RESPONSE';
    if not found then continue; end if;

    update public.mission_backup_heartbeat_config
       set consecutive_misses=consecutive_misses+1,
           readiness_status=case when consecutive_misses+1>=max_consecutive_misses then 'UNAVAILABLE' else 'NOT_READY' end,
           is_active=case when consecutive_misses+1>=max_consecutive_misses then false else true end,
           updated_at=now()
     where id=v_h.heartbeat_config_id returning * into v_cfg;
    select * into v_quote from public.operator_quotes q where q.id=v_h.operator_quote_id;

    insert into public.mission_backup_heartbeat_events(
      config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
    ) values (
      v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,'HEARTBEAT_TIMEOUT',
      'HB_TIMEOUT:'||v_h.id::text,'MISSION_HEARTBEAT_ENGINE',
      jsonb_build_object('consecutive_misses',v_cfg.consecutive_misses,'max_consecutive_misses',v_cfg.max_consecutive_misses,
        'readiness_status',v_cfg.readiness_status,'is_primary',coalesce(v_quote.is_selected,false))
    ) on conflict(idempotency_key) do nothing;

    if v_cfg.readiness_status='UNAVAILABLE' then
      insert into public.mission_backup_heartbeat_events(
        config_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
      ) values (
        v_cfg.id,v_cfg.mission_id,v_cfg.operator_quote_id,v_cfg.operator_id,'MARKED_UNAVAILABLE',
        'HB_UNAVAILABLE:'||v_cfg.id::text||':'||v_cfg.consecutive_misses,'MISSION_HEARTBEAT_ENGINE',
        jsonb_build_object('reason','MAX_CONSECUTIVE_HEARTBEAT_MISSES')
      ) on conflict(idempotency_key) do nothing;

      if v_quote.is_selected is true and v_quote.status='ACTIVE' then
        v_rotation:=public.execute_mission_operator_rotation(
          v_h.mission_id,v_quote.id,'PIVOT_PRIMARY_HEARTBEAT_TIMEOUT',
          'Primary operator failed to confirm aircraft availability within the heartbeat response window.',
          'MISSION_HEARTBEAT_TIMEOUT:'||v_h.id::text
        );
        insert into public.mission_backup_heartbeat_events(
          config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
        ) values (
          v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
          case when coalesce(v_rotation->>'rotated_to','')<>'' then 'FAILOVER_TRIGGERED' else 'FAILOVER_BLOCKED' end,
          'HB_FAILOVER_TIMEOUT:'||v_h.id::text,'ORM_ROTATION_ENGINE',
          jsonb_build_object('rotation_result',v_rotation)
        ) on conflict(idempotency_key) do nothing;
      end if;
    end if;
    v_count:=v_count+1;
  end loop;
  return v_count;
end;
$$;

create or replace function public.operator_respond_to_backup_heartbeat(p_heartbeat_id uuid,p_response text,p_idempotency_key text)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_uid uuid:=auth.uid(); v_operator public.operators%rowtype; v_h public.mission_heartbeats%rowtype;
  v_cfg public.mission_backup_heartbeat_config%rowtype; v_quote public.operator_quotes%rowtype;
  v_ready boolean; v_readiness text; v_rotation jsonb;
begin
  if v_uid is null then raise exception 'AUTHENTICATION_REQUIRED'; end if;
  if p_response not in ('HOT_READY','NOT_READY','AVAILABLE','SOFT_HELD','COMMITTED_ELSEWHERE','UNAVAILABLE') then raise exception 'INVALID_HEARTBEAT_RESPONSE'; end if;
  if nullif(btrim(p_idempotency_key),'') is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED'; end if;
  v_ready:=p_response in ('HOT_READY','AVAILABLE','SOFT_HELD');
  v_readiness:=case when v_ready then 'HOT_READY' else 'UNAVAILABLE' end;
  select * into v_operator from public.operators o where o.auth_user_id=v_uid for share;
  if not found then raise exception 'OPERATOR_ACCOUNT_NOT_LINKED'; end if;
  select * into v_h from public.mission_heartbeats h where h.id=p_heartbeat_id for update;
  if not found then raise exception 'HEARTBEAT_NOT_FOUND'; end if;
  if v_h.operator_id<>v_operator.operator_id then raise exception 'HEARTBEAT_NOT_OWNED_BY_OPERATOR'; end if;
  if v_h.status<>'AWAITING_RESPONSE' then
    if v_h.response_value=p_response then return jsonb_build_object('success',true,'replayed',true,'status',v_h.status); end if;
    raise exception 'HEARTBEAT_ALREADY_RESOLVED';
  end if;
  if v_h.timeout_at<=now() then raise exception 'HEARTBEAT_RESPONSE_WINDOW_EXPIRED'; end if;
  select * into v_cfg from public.mission_backup_heartbeat_config c where c.id=v_h.heartbeat_config_id for update;
  if not found or v_cfg.readiness_status in ('PROMOTED','PAUSED','UNAVAILABLE') then raise exception 'MISSION_HEARTBEAT_NOT_ACTIVE'; end if;
  select * into v_quote from public.operator_quotes q where q.id=v_h.operator_quote_id and q.mission_id=v_h.mission_id for update;
  if not found or not ((v_quote.is_selected is true and v_quote.status='ACTIVE') or (v_quote.is_selected is false and v_quote.status='POSITIONED')) then
    raise exception 'MISSION_QUOTE_NOT_IN_ACTIVE_ORM_MATRIX';
  end if;
  update public.mission_heartbeats set status=case when v_ready then 'CONFIRMED' else 'CONFLICT' end,
    responded_at=now(),response_value=p_response where id=v_h.id returning * into v_h;
  update public.mission_backup_heartbeat_config
    set readiness_status=v_readiness,last_response=case when v_ready then 'HOT_READY' else 'NOT_READY' end,
      last_response_at=now(),consecutive_misses=0,is_active=v_ready,
      next_ping_at=case when v_ready then now()+make_interval(secs=>heartbeat_interval_seconds) else next_ping_at end,
      updated_at=now()
    where id=v_cfg.id returning * into v_cfg;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
    case when v_ready then 'HEARTBEAT_AVAILABILITY_CONFIRMED' else 'HEARTBEAT_AVAILABILITY_CONFLICT' end,
    p_idempotency_key,'OPERATOR',
    jsonb_build_object('response',p_response,'availability_state',p_response,'auth_user_id',v_uid,
      'tail_number',v_h.tail_number,'selection_rank',v_quote.selection_rank,'is_primary',v_quote.is_selected)
  ) on conflict(idempotency_key) do nothing;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,'ACK_CLICKED',
    'HB_ACK_CLICKED:'||v_h.id::text,'OPERATOR_PORTAL',jsonb_build_object('response',p_response,'auth_user_id',v_uid)
  ) on conflict(idempotency_key) do nothing;
  if not v_ready and v_quote.is_selected is true and v_quote.status='ACTIVE' then
    v_rotation:=public.execute_mission_operator_rotation(
      v_h.mission_id,v_quote.id,'PIVOT_PRIMARY_TAIL_UNAVAILABLE',
      'Primary operator reported aircraft state '||p_response||'; tail is no longer available for this mission.',
      'MISSION_HEARTBEAT_UNAVAILABLE:'||v_h.id::text
    );
    insert into public.mission_backup_heartbeat_events(
      config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
    ) values (
      v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
      case when coalesce(v_rotation->>'rotated_to','')<>'' then 'FAILOVER_TRIGGERED' else 'FAILOVER_BLOCKED' end,
      'HB_FAILOVER_RESPONSE:'||v_h.id::text,'ORM_ROTATION_ENGINE',jsonb_build_object('rotation_result',v_rotation)
    ) on conflict(idempotency_key) do nothing;
  end if;
  return jsonb_build_object('success',true,'replayed',false,'heartbeat_id',v_h.id,
    'availability_state',p_response,'readiness_status',v_cfg.readiness_status,'is_primary',v_quote.is_selected,'rotation',v_rotation);
end;
$$;

create or replace function public.get_operator_mission_heartbeat_status()
returns table(
  mission_id text,operator_id text,operator_quote_id uuid,tail_number text,quote_status text,
  is_primary boolean,selection_rank integer,readiness_status text,last_response text,last_response_at timestamptz,
  next_ping_at timestamptz,heartbeat_interval_seconds integer,pending_heartbeat_id uuid,pending_timeout_at timestamptz,
  pending_sequence_no integer,departure_airport text,arrival_airport text,etd timestamptz
)
language sql stable security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
  select q.mission_id,q.operator_id,q.id,q.aircraft_tail_number,q.status,q.is_selected,q.selection_rank,
    c.readiness_status,c.last_response,c.last_response_at,c.next_ping_at,c.heartbeat_interval_seconds,
    p.id,p.timeout_at,p.sequence_no,m.departure_airport,m.destination_airport,m.etd
  from public.operators o
  join public.operator_quotes q on q.operator_id=o.operator_id
  join public.mission_backup_heartbeat_config c on c.mission_id=q.mission_id and c.operator_quote_id=q.id
  left join public.missions m on m.id=q.mission_id
  left join lateral (
    select h.id,h.timeout_at,h.sequence_no from public.mission_heartbeats h
    where h.heartbeat_config_id=c.id and h.status='AWAITING_RESPONSE'
    order by h.pinged_at desc limit 1
  ) p on true
  where o.auth_user_id=auth.uid()
  order by coalesce(p.timeout_at,c.next_ping_at),q.mission_id;
$$;

create or replace function public.operator_record_mission_alert_event(
  p_heartbeat_id uuid,p_event_type text,p_idempotency_key text,p_payload jsonb default '{}'::jsonb
)
returns boolean language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_uid uuid:=auth.uid(); v_operator_id text; v_h public.mission_heartbeats%rowtype;
begin
  if v_uid is null then raise exception 'AUTHENTICATION_REQUIRED'; end if;
  if p_event_type not in ('AUDIO_UNLOCKED','AUDIO_FIRED','SPEECH_FIRED','PUSH_RECEIVED') then raise exception 'ALERT_EVENT_TYPE_NOT_ALLOWED'; end if;
  if nullif(btrim(p_idempotency_key),'') is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED'; end if;
  select o.operator_id into v_operator_id from public.operators o where o.auth_user_id=v_uid;
  if v_operator_id is null then raise exception 'OPERATOR_ACCOUNT_NOT_LINKED'; end if;
  select * into v_h from public.mission_heartbeats h where h.id=p_heartbeat_id and h.operator_id=v_operator_id;
  if not found or v_h.heartbeat_config_id is null then raise exception 'HEARTBEAT_NOT_OWNED_BY_OPERATOR'; end if;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    v_h.heartbeat_config_id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
    p_event_type,p_idempotency_key,'OPERATOR_PORTAL',
    coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('auth_user_id',v_uid)
  ) on conflict(idempotency_key) do nothing;
  return true;
end;
$$;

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
      'EMAIL_SENT','HB_EMAIL_SENT:'||h.id::text,'HEARTBEAT_NOTIFICATION_WORKER',
      jsonb_build_object('channel','EMAIL','outbox_id',v_row.id)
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

create or replace function public.mission_run_heartbeat_sweep()
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_expired integer; v_queued integer;
begin
  if session_user<>'postgres' then raise exception 'DATABASE_SCHEDULER_ONLY'; end if;
  perform set_config('request.jwt.claims','{"role":"service_role"}',true);
  v_expired:=public.mission_expire_due_backup_heartbeats();
  v_queued:=public.mission_queue_due_backup_heartbeats(100);
  return jsonb_build_object('expired',v_expired,'queued',v_queued,'processed_at',now());
end;
$$;

insert into public.mission_pivot_rules(
  trigger_code,category,description,applies_to,trigger_condition,action,severity,approval_state,enabled,
  requires_human_confirmation,policy_source,policy_version,recovery_first,auto_rotate,auto_abort,evaluation_mode
) values
('PIVOT_PRIMARY_TAIL_UNAVAILABLE','OPERATOR',
 'Primary operator confirms that the aircraft is committed elsewhere or unavailable for this mission. Rotate to the next fresh, positioned, ORM-eligible candidate.',
 'ALL','{"event_type":"AIRCRAFT_AVAILABILITY_CONFLICT","replacement_required":true}'::jsonb,
 'PIVOT','CRITICAL','APPROVED',true,false,'15D_INTERNAL_POLICY','OMAEP-v1.0',true,true,false,'EVENT_DRIVEN'),
('PIVOT_PRIMARY_HEARTBEAT_TIMEOUT','OPERATOR',
 'Primary operator fails to confirm aircraft availability within the mission heartbeat response window. Rotate to the next fresh, positioned, ORM-eligible candidate.',
 'ALL','{"event_type":"AIRCRAFT_AVAILABILITY_HEARTBEAT_TIMEOUT","replacement_required":true}'::jsonb,
 'PIVOT','CRITICAL','APPROVED',true,false,'15D_INTERNAL_POLICY','OMAEP-v1.0',true,true,false,'EVENT_DRIVEN')
on conflict(trigger_code) do update set
  description=excluded.description,trigger_condition=excluded.trigger_condition,action=excluded.action,severity=excluded.severity,
  approval_state='APPROVED',enabled=true,requires_human_confirmation=false,policy_source=excluded.policy_source,
  policy_version=excluded.policy_version,recovery_first=true,auto_rotate=true,auto_abort=false,evaluation_mode='EVENT_DRIVEN',updated_at=now();

do $$
declare v_job record;
begin
  for v_job in select jobid from cron.job where jobname='mission-heartbeat-cron' loop perform cron.unschedule(v_job.jobid); end loop;
end;
$$;

revoke all on function public.mission_run_heartbeat_sweep() from public,anon,authenticated,service_role;
grant execute on function public.mission_run_heartbeat_sweep() to postgres;

do $$
declare v_job record;
begin
  for v_job in select jobid from cron.job where jobname='15d-orm-availability-heartbeat-sweep' loop perform cron.unschedule(v_job.jobid); end loop;
  perform cron.schedule('15d-orm-availability-heartbeat-sweep','* * * * *','select public.mission_run_heartbeat_sweep();');
end;
$$;

revoke all on function public.get_operator_mission_heartbeat_status() from public,anon;
grant execute on function public.get_operator_mission_heartbeat_status() to authenticated;
revoke all on function public.operator_record_mission_alert_event(uuid,text,text,jsonb) from public,anon;
grant execute on function public.operator_record_mission_alert_event(uuid,text,text,jsonb) to authenticated;
revoke all on function public.operator_respond_to_backup_heartbeat(uuid,text,text) from public,anon;
grant execute on function public.operator_respond_to_backup_heartbeat(uuid,text,text) to authenticated;
