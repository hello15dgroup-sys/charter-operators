-- OMAEP-v1.0: two-stage heartbeat response window.
-- First miss sends an escalation request; the second miss marks the candidate unavailable.
-- A primary candidate is only rotated after the second response window expires.

create or replace function public.omaep_enforce_two_stage_miss_window()
returns trigger language plpgsql
set search_path to 'pg_catalog','public','pg_temp'
as $$
begin
  new.max_consecutive_misses:=2;
  return new;
end;
$$;

drop trigger if exists trg_omaep_enforce_two_stage_miss_window on public.mission_backup_heartbeat_config;
create trigger trg_omaep_enforce_two_stage_miss_window
before insert or update of max_consecutive_misses
on public.mission_backup_heartbeat_config
for each row execute function public.omaep_enforce_two_stage_miss_window();

update public.mission_backup_heartbeat_config set max_consecutive_misses=2 where max_consecutive_misses<>2;

create or replace function public.mission_queue_due_backup_heartbeats(p_limit integer default 100)
returns integer language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_cfg public.mission_backup_heartbeat_config%rowtype; v_heartbeat_id uuid; v_count integer:=0; v_now timestamptz:=now();
  v_event_type text;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_limit<1 or p_limit>500 then raise exception 'INVALID_LIMIT'; end if;
  for v_cfg in
    select c.* from public.mission_backup_heartbeat_config c
    join public.operator_quotes q on q.id=c.operator_quote_id and q.mission_id=c.mission_id and q.operator_id=c.operator_id
    where c.is_active is true and c.next_ping_at<=v_now and c.readiness_status in ('PENDING','HOT_READY','NOT_READY')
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

    v_event_type:=case when v_cfg.consecutive_misses>0
      then 'MISSION_AVAILABILITY_HEARTBEAT_ESCALATED'
      else 'MISSION_AVAILABILITY_HEARTBEAT_REQUESTED' end;

    insert into public.mission_backup_heartbeat_events(
      config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload,occurred_at
    ) values (
      v_cfg.id,v_heartbeat_id,v_cfg.mission_id,v_cfg.operator_quote_id,v_cfg.operator_id,
      case when v_cfg.consecutive_misses>0 then 'HEARTBEAT_ESCALATED' else 'HEARTBEAT_QUEUED' end,
      'HB_QUEUED:'||v_cfg.id::text||':'||v_cfg.sequence_no::text,'MISSION_HEARTBEAT_ENGINE',
      jsonb_build_object('sequence_no',v_cfg.sequence_no,'response_window_seconds',v_cfg.response_window_seconds,
        'response_deadline',v_now+make_interval(secs=>v_cfg.response_window_seconds),
        'escalation_level',v_cfg.consecutive_misses,
        'selection_role',case when exists(select 1 from public.operator_quotes q2 where q2.id=v_cfg.operator_quote_id and q2.is_selected is true and q2.status='ACTIVE') then 'PRIMARY' else 'POSITIONED_BACKUP' end),
      v_now
    ) on conflict(idempotency_key) do nothing;

    insert into public.mission_backup_heartbeat_outbox(heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,payload)
    values (
      v_heartbeat_id,v_cfg.mission_id,v_cfg.operator_quote_id,v_cfg.operator_id,v_event_type,
      jsonb_build_object('heartbeat_id',v_heartbeat_id,'mission_id',v_cfg.mission_id,
        'operator_quote_id',v_cfg.operator_quote_id,'operator_id',v_cfg.operator_id,'sequence_no',v_cfg.sequence_no,
        'tail_number',(select q.aircraft_tail_number from public.operator_quotes q where q.id=v_cfg.operator_quote_id),
        'selection_rank',(select q.selection_rank from public.operator_quotes q where q.id=v_cfg.operator_quote_id),
        'is_primary',(select q.is_selected from public.operator_quotes q where q.id=v_cfg.operator_quote_id),
        'escalation_level',v_cfg.consecutive_misses,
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
           next_ping_at=case when consecutive_misses+1>=max_consecutive_misses then next_ping_at else now() end,
           updated_at=now()
     where id=v_h.heartbeat_config_id returning * into v_cfg;
    select * into v_quote from public.operator_quotes q where q.id=v_h.operator_quote_id;

    insert into public.mission_backup_heartbeat_events(
      config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
    ) values (
      v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,'HEARTBEAT_TIMEOUT',
      'HB_TIMEOUT:'||v_h.id::text,'MISSION_HEARTBEAT_ENGINE',
      jsonb_build_object('consecutive_misses',v_cfg.consecutive_misses,'max_consecutive_misses',v_cfg.max_consecutive_misses,
        'readiness_status',v_cfg.readiness_status,'is_primary',coalesce(v_quote.is_selected,false),
        'warning_before_failover',v_cfg.readiness_status<>'UNAVAILABLE')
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
          'Primary operator failed to confirm aircraft availability after the warning response window.',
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
