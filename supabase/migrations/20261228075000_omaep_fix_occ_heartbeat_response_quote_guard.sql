create or replace function public.occ_respond_to_mission_heartbeat(
  p_operator_id text,p_heartbeat_id uuid,p_response text,p_idempotency_key text,
  p_actor_user_id text,p_actor_role text
)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_h public.mission_heartbeats%rowtype; v_cfg public.mission_backup_heartbeat_config%rowtype;
  v_quote public.operator_quotes%rowtype; v_ready boolean; v_readiness text; v_rotation jsonb;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_response not in ('HOT_READY','NOT_READY','AVAILABLE','SOFT_HELD','COMMITTED_ELSEWHERE','UNAVAILABLE') then raise exception 'INVALID_HEARTBEAT_RESPONSE'; end if;
  if nullif(btrim(p_idempotency_key),'') is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED'; end if;
  v_ready:=p_response in ('HOT_READY','AVAILABLE','SOFT_HELD');
  v_readiness:=case when v_ready then 'HOT_READY' else 'UNAVAILABLE' end;
  select * into v_h from public.mission_heartbeats h where h.id=p_heartbeat_id for update;
  if not found then raise exception 'HEARTBEAT_NOT_FOUND'; end if;
  if v_h.operator_id<>p_operator_id then raise exception 'HEARTBEAT_NOT_OWNED_BY_ORM_OPERATOR'; end if;
  if v_h.status<>'AWAITING_RESPONSE' then
    if v_h.response_value=p_response then return jsonb_build_object('success',true,'replayed',true,'status',v_h.status); end if;
    raise exception 'HEARTBEAT_ALREADY_RESOLVED';
  end if;
  if v_h.timeout_at<=now() then raise exception 'HEARTBEAT_RESPONSE_WINDOW_EXPIRED'; end if;
  select * into v_cfg from public.mission_backup_heartbeat_config c where c.id=v_h.heartbeat_config_id for update;
  if not found or v_cfg.readiness_status in ('PROMOTED','PAUSED','UNAVAILABLE') then raise exception 'MISSION_HEARTBEAT_NOT_ACTIVE'; end if;
  select * into v_quote from public.operator_quotes q
    where q.id=v_h.operator_quote_id and q.mission_id=v_h.mission_id and q.operator_id=p_operator_id for update;
  if not found or not ((v_quote.is_selected is true and v_quote.status='ACTIVE')
    or (v_quote.is_selected is false and v_quote.status='POSITIONED')) then
    raise exception 'MISSION_QUOTE_NOT_IN_ACTIVE_ORM_MATRIX';
  end if;
  update public.mission_heartbeats set status=case when v_ready then 'CONFIRMED' else 'CONFLICT' end,
    responded_at=now(),response_value=p_response where id=v_h.id returning * into v_h;
  update public.mission_backup_heartbeat_config set readiness_status=v_readiness,
    last_response=case when v_ready then 'HOT_READY' else 'NOT_READY' end,last_response_at=now(),
    consecutive_misses=0,is_active=v_ready,
    next_ping_at=case when v_ready then now()+make_interval(secs=>heartbeat_interval_seconds) else next_ping_at end,
    updated_at=now() where id=v_cfg.id returning * into v_cfg;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
    case when v_ready then 'HEARTBEAT_AVAILABILITY_CONFIRMED' else 'HEARTBEAT_AVAILABILITY_CONFLICT' end,
    p_idempotency_key,'OPERATOR',
    jsonb_build_object('response',p_response,'availability_state',p_response,'actor_user_id',p_actor_user_id,
      'actor_role',p_actor_role,'tail_number',v_h.tail_number,'selection_rank',v_quote.selection_rank,'is_primary',v_quote.is_selected)
  ) on conflict(idempotency_key) do nothing;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    v_cfg.id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,'ACK_CLICKED',
    'HB_ACK_CLICKED:'||v_h.id::text,'OPERATOR_PORTAL',
    jsonb_build_object('response',p_response,'actor_user_id',p_actor_user_id,'actor_role',p_actor_role)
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
      'HB_FAILOVER_RESPONSE:'||v_h.id::text,'ORM_ROTATION_ENGINE',
      jsonb_build_object('rotation_result',v_rotation,'actor_user_id',p_actor_user_id,'actor_role',p_actor_role)
    ) on conflict(idempotency_key) do nothing;
  end if;
  return jsonb_build_object('success',true,'replayed',false,'heartbeat_id',v_h.id,
    'availability_state',p_response,'readiness_status',v_cfg.readiness_status,'is_primary',v_quote.is_selected,'rotation',v_rotation);
end;
$$;
