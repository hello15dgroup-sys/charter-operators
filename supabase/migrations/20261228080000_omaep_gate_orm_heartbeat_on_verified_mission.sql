create or replace function public.validate_mission_backup_heartbeat_config()
returns trigger language plpgsql
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_quote public.operator_quotes%rowtype;
begin
  if public.mission_is_orm_ready(new.mission_id) is not true then raise exception 'MISSION_NOT_ORM_READY'; end if;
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
declare v_etd timestamptz; v_interval integer; v_response_window integer;
begin
  if public.mission_is_orm_ready(new.mission_id) is true
     and new.aircraft_tail_number is not null
     and ((new.is_selected is true and new.status='ACTIVE') or (new.is_selected is false and new.status='POSITIONED'))
     and (new.valid_until is null or new.valid_until>now()) then
    select m.etd into v_etd from public.missions m where m.id=new.mission_id;
    if v_etd is not null and v_etd<=now()+interval '72 hours' then
      v_interval:=7200; v_response_window:=3300;
    else
      v_interval:=21600; v_response_window:=6300;
    end if;
    insert into public.mission_backup_heartbeat_config(
      mission_id,operator_quote_id,operator_id,heartbeat_interval_seconds,response_window_seconds,
      max_consecutive_misses,next_ping_at,readiness_status,is_active
    ) values (new.mission_id,new.id,new.operator_id,v_interval,v_response_window,2,now(),'PENDING',true)
    on conflict (mission_id,operator_quote_id) do nothing;
    if new.is_selected is true and new.status='ACTIVE' then
      update public.operator_activation_schedules set is_current_operator=false,updated_at=now()
        where mission_id=new.mission_id and is_current_operator is true and operator_quote_id is distinct from new.id;
      update public.operator_activation_schedules set is_current_operator=true,updated_at=now()
        where mission_id=new.mission_id and operator_quote_id=new.id;
      update public.mission_backup_heartbeat_config set heartbeat_interval_seconds=v_interval,
        response_window_seconds=v_response_window,max_consecutive_misses=2,readiness_status='PENDING',
        is_active=true,next_ping_at=now(),last_response=null,last_response_at=null,consecutive_misses=0,updated_at=now()
        where mission_id=new.mission_id and operator_quote_id=new.id;
    else
      update public.mission_backup_heartbeat_config set is_active=true,
        readiness_status=case when readiness_status in ('PAUSED','PROMOTED') then 'PENDING' else readiness_status end,
        next_ping_at=case when readiness_status in ('PAUSED','PROMOTED') then now() else next_ping_at end,updated_at=now()
        where mission_id=new.mission_id and operator_quote_id=new.id and readiness_status<>'UNAVAILABLE';
    end if;
  else
    update public.operator_activation_schedules set is_current_operator=false,updated_at=now()
      where operator_quote_id=new.id and is_current_operator is true;
    update public.mission_backup_heartbeat_config set is_active=false,
      readiness_status=case when readiness_status='UNAVAILABLE' then 'UNAVAILABLE' else 'PAUSED' end,updated_at=now()
      where mission_id=new.mission_id and operator_quote_id=new.id;
  end if;
  return new;
end;
$$;

create or replace function public.refresh_orm_matrix_when_mission_ready()
returns trigger language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' then return new; end if;
  if new.payment_verified is true
     and (tg_op='INSERT' or old.payment_verified is distinct from new.payment_verified
       or old.payment_status is distinct from new.payment_status or old.status is distinct from new.status) then
    perform public.refresh_mission_primary_operator_quote(new.id);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_refresh_orm_matrix_when_mission_ready on public.missions;
create trigger trg_refresh_orm_matrix_when_mission_ready
after insert or update of payment_verified,payment_status,status
on public.missions for each row execute function public.refresh_orm_matrix_when_mission_ready();
