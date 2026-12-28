-- Align ORM quote ranking, OCC-session heartbeat RPCs, and push subscriptions with the production OCC identity model.

create or replace function public.refresh_mission_primary_operator_quote(p_mission_id text)
returns jsonb language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_primary_id uuid; v_primary_operator text; v_primary_rank integer; v_positioned integer;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if not exists(select 1 from public.missions where id=p_mission_id) then return jsonb_build_object('success',false,'error','MISSION_NOT_FOUND'); end if;
  if public.mission_is_orm_ready(p_mission_id) is not true then return jsonb_build_object('success',false,'error','MISSION_NOT_ORM_READY'); end if;

  update public.operator_quotes set is_selected=false,
    status=case when status='ACTIVE' then 'SUBMITTED' else status end,
    selection_rank=null,updated_at=now()
  where mission_id=p_mission_id and is_selected is true;

  with latest_quote as (
    select distinct on (q.operator_id) q.id,q.operator_id,q.created_at,c.priority_rank
    from public.get_orm_candidates(p_mission_id) c
    join public.operator_quotes q on q.mission_id=c.mission_id and q.operator_id=c.operator_code
    where q.quote_amount>0 and q.status in ('SUBMITTED','ACTIVE','POSITIONED','STANDBY')
      and (q.valid_until is null or q.valid_until>now())
      and (q.tta_expires_at is null or q.tta_expires_at>now())
    order by q.operator_id,q.created_at desc,q.id desc
  ), ranked as (
    select id,operator_id,row_number() over(order by priority_rank asc,created_at asc,id asc)::integer as matrix_rank
    from latest_quote
  )
  update public.operator_quotes q set status='EXCLUDED',is_selected=false,selection_rank=null,updated_at=now()
  where q.mission_id=p_mission_id and q.status in ('ACTIVE','POSITIONED','STANDBY')
    and not exists(select 1 from ranked r where r.id=q.id);

  with latest_quote as (
    select distinct on (q.operator_id) q.id,q.operator_id,q.created_at,c.priority_rank
    from public.get_orm_candidates(p_mission_id) c
    join public.operator_quotes q on q.mission_id=c.mission_id and q.operator_id=c.operator_code
    where q.quote_amount>0 and q.status in ('SUBMITTED','ACTIVE','POSITIONED','STANDBY')
      and (q.valid_until is null or q.valid_until>now())
      and (q.tta_expires_at is null or q.tta_expires_at>now())
    order by q.operator_id,q.created_at desc,q.id desc
  ), ranked as (
    select id,operator_id,row_number() over(order by priority_rank asc,created_at asc,id asc)::integer as matrix_rank
    from latest_quote
  )
  update public.operator_quotes q set selection_rank=r.matrix_rank,is_selected=(r.matrix_rank=1),
    status=case when r.matrix_rank=1 then 'ACTIVE' else 'POSITIONED' end,updated_at=now()
  from ranked r where q.id=r.id;

  select q.id,q.operator_id,q.selection_rank into v_primary_id,v_primary_operator,v_primary_rank
  from public.operator_quotes q where q.mission_id=p_mission_id and q.is_selected is true and q.status='ACTIVE' limit 1;
  select count(*)::integer into v_positioned from public.operator_quotes q where q.mission_id=p_mission_id and q.status='POSITIONED';
  return jsonb_build_object('success',true,'selected',v_primary_id is not null,'quote_id',v_primary_id,
    'operator_id',v_primary_operator,'selection_rank',v_primary_rank,'positioned_count',v_positioned);
end;
$$;

create or replace function public.occ_get_operator_mission_heartbeat_status(p_operator_id text)
returns table(
  mission_id text,operator_id text,operator_quote_id uuid,tail_number text,quote_status text,
  is_primary boolean,selection_rank integer,readiness_status text,last_response text,last_response_at timestamptz,
  next_ping_at timestamptz,heartbeat_interval_seconds integer,pending_heartbeat_id uuid,pending_timeout_at timestamptz,
  pending_sequence_no integer,departure_airport text,arrival_airport text,etd timestamptz
)
language plpgsql stable security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  return query
  select q.mission_id,q.operator_id,q.id,q.aircraft_tail_number,q.status,q.is_selected,q.selection_rank,
    c.readiness_status,c.last_response,c.last_response_at,c.next_ping_at,c.heartbeat_interval_seconds,
    p.id,p.timeout_at,p.sequence_no,m.departure_airport,m.destination_airport,m.etd
  from public.operator_quotes q
  join public.mission_backup_heartbeat_config c on c.mission_id=q.mission_id and c.operator_quote_id=q.id
  left join public.missions m on m.id=q.mission_id
  left join lateral (
    select h.id,h.timeout_at,h.sequence_no from public.mission_heartbeats h
    where h.heartbeat_config_id=c.id and h.status='AWAITING_RESPONSE' order by h.pinged_at desc limit 1
  ) p on true
  where q.operator_id=p_operator_id
  order by q.mission_id,q.selection_rank nulls last;
end;
$$;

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

create or replace function public.occ_record_mission_alert_event(
  p_operator_id text,p_heartbeat_id uuid,p_event_type text,p_idempotency_key text,
  p_payload jsonb,p_actor_user_id text,p_actor_role text
)
returns boolean language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_h public.mission_heartbeats%rowtype;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_event_type not in ('AUDIO_UNLOCKED','AUDIO_FIRED','SPEECH_FIRED','PUSH_RECEIVED','PUSH_SENT') then raise exception 'ALERT_EVENT_TYPE_NOT_ALLOWED'; end if;
  if nullif(btrim(p_idempotency_key),'') is null then raise exception 'IDEMPOTENCY_KEY_REQUIRED'; end if;
  select * into v_h from public.mission_heartbeats h where h.id=p_heartbeat_id and h.operator_id=p_operator_id;
  if not found or v_h.heartbeat_config_id is null then raise exception 'HEARTBEAT_NOT_OWNED_BY_ORM_OPERATOR'; end if;
  insert into public.mission_backup_heartbeat_events(
    config_id,heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,idempotency_key,actor,payload
  ) values (
    v_h.heartbeat_config_id,v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
    p_event_type,p_idempotency_key,'OPERATOR_PORTAL',
    coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('actor_user_id',p_actor_user_id,'actor_role',p_actor_role)
  ) on conflict(idempotency_key) do nothing;
  return true;
end;
$$;

drop function if exists public.register_operator_mission_push_subscription(text,text,text,text);
drop function if exists public.revoke_operator_mission_push_subscription(text);
alter table public.operator_mission_push_subscriptions
  drop constraint if exists operator_mission_push_subscriptions_auth_user_id_fkey;
alter table public.operator_mission_push_subscriptions rename column auth_user_id to occ_user_id;
alter table public.operator_mission_push_subscriptions alter column occ_user_id type text using occ_user_id::text;
alter table public.operator_mission_push_subscriptions
  add constraint operator_mission_push_subscriptions_occ_user_id_fkey
  foreign key (occ_user_id) references public.operator_users(id) on delete cascade;

create or replace function public.occ_register_operator_mission_push_subscription(
  p_operator_id text,p_occ_user_id text,p_endpoint text,p_p256dh text,p_auth text,p_user_agent text default null
)
returns uuid language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_id uuid;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_endpoint !~ '^https://[^[:space:]]+$' or length(p_endpoint)>2048 then raise exception 'INVALID_PUSH_ENDPOINT'; end if;
  if length(coalesce(p_p256dh,'')) not between 20 and 256 then raise exception 'INVALID_PUSH_P256DH_KEY'; end if;
  if length(coalesce(p_auth,'')) not between 12 and 128 then raise exception 'INVALID_PUSH_AUTH_KEY'; end if;
  if not exists(
    select 1 from public.operator_users u
    join public.organisation_memberships m on m.user_id=u.id and m.status='ACTIVE'
    join public.organisations org on org.id=m.organisation_id
    join public.operators o on o.id=org.orm_operator_id
    where u.id=p_occ_user_id and u.account_status='ACTIVE' and u.email_verified is true and o.operator_id=p_operator_id
  ) then raise exception 'OCC_OPERATOR_MEMBERSHIP_NOT_VERIFIED'; end if;
  insert into public.operator_mission_push_subscriptions(
    operator_id,occ_user_id,endpoint,p256dh_key,auth_key,user_agent,is_active,last_seen_at,updated_at
  ) values (p_operator_id,p_occ_user_id,p_endpoint,p_p256dh,p_auth,left(coalesce(p_user_agent,''),500),true,now(),now())
  on conflict(endpoint) do update set
    operator_id=excluded.operator_id,occ_user_id=excluded.occ_user_id,p256dh_key=excluded.p256dh_key,
    auth_key=excluded.auth_key,user_agent=excluded.user_agent,is_active=true,last_seen_at=now(),updated_at=now()
  where public.operator_mission_push_subscriptions.occ_user_id=excluded.occ_user_id
  returning id into v_id;
  if v_id is null then raise exception 'PUSH_ENDPOINT_ALREADY_BOUND_TO_ANOTHER_OPERATOR'; end if;
  return v_id;
end;
$$;

create or replace function public.occ_revoke_operator_mission_push_subscription(
  p_operator_id text,p_occ_user_id text,p_endpoint text
)
returns boolean language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_count integer;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  update public.operator_mission_push_subscriptions set is_active=false,updated_at=now()
  where endpoint=p_endpoint and occ_user_id=p_occ_user_id and operator_id=p_operator_id;
  get diagnostics v_count=row_count;
  return v_count>0;
end;
$$;

revoke all on function public.occ_get_operator_mission_heartbeat_status(text) from public,anon,authenticated;
grant execute on function public.occ_get_operator_mission_heartbeat_status(text) to service_role;
revoke all on function public.occ_respond_to_mission_heartbeat(text,uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.occ_respond_to_mission_heartbeat(text,uuid,text,text,text,text) to service_role;
revoke all on function public.occ_record_mission_alert_event(text,uuid,text,text,jsonb,text,text) from public,anon,authenticated;
grant execute on function public.occ_record_mission_alert_event(text,uuid,text,text,jsonb,text,text) to service_role;
revoke all on function public.occ_register_operator_mission_push_subscription(text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.occ_register_operator_mission_push_subscription(text,text,text,text,text,text) to service_role;
revoke all on function public.occ_revoke_operator_mission_push_subscription(text,text,text) from public,anon,authenticated;
grant execute on function public.occ_revoke_operator_mission_push_subscription(text,text,text) to service_role;
