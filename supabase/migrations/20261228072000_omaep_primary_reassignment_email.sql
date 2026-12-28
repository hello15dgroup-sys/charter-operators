-- Queue a written T+Y notice to the former primary whenever ORM rotation succeeds.
create or replace function public.omaep_enqueue_primary_reassignment_email()
returns trigger language plpgsql security definer
set search_path to 'pg_catalog','public','pg_temp'
as $$
declare v_h public.mission_heartbeats%rowtype; v_quote public.operator_quotes%rowtype;
begin
  if new.event_type<>'FAILOVER_TRIGGERED' or new.heartbeat_id is null then return new; end if;
  select * into v_h from public.mission_heartbeats h where h.id=new.heartbeat_id;
  if not found then return new; end if;
  select * into v_quote from public.operator_quotes q where q.id=v_h.operator_quote_id;
  if not found then return new; end if;
  insert into public.mission_backup_heartbeat_outbox(
    heartbeat_id,mission_id,operator_quote_id,operator_id,event_type,payload
  )
  select v_h.id,v_h.mission_id,v_h.operator_quote_id,v_h.operator_id,
    'MISSION_AVAILABILITY_HEARTBEAT_REASSIGNED',
    jsonb_build_object(
      'heartbeat_id',v_h.id,'mission_id',v_h.mission_id,'operator_quote_id',v_h.operator_quote_id,
      'operator_id',v_h.operator_id,'tail_number',v_h.tail_number,'is_primary',true,
      'selection_rank',v_quote.selection_rank,'rotation_result',new.payload->'rotation_result',
      'reassigned_at',coalesce(new.occurred_at,now())
    )
  where not exists(
    select 1 from public.mission_backup_heartbeat_outbox o
    where o.heartbeat_id=v_h.id and o.event_type='MISSION_AVAILABILITY_HEARTBEAT_REASSIGNED'
  );
  return new;
end;
$$;
drop trigger if exists trg_omaep_enqueue_primary_reassignment_email on public.mission_backup_heartbeat_events;
create trigger trg_omaep_enqueue_primary_reassignment_email
after insert on public.mission_backup_heartbeat_events
for each row execute function public.omaep_enqueue_primary_reassignment_email();
revoke all on function public.omaep_enqueue_primary_reassignment_email() from public,anon,authenticated;
