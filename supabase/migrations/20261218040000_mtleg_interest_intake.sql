alter table public.empty_leg_interests
  add column if not exists idempotency_key text;
create unique index if not exists empty_leg_interests_idempotency_idx
  on public.empty_leg_interests(idempotency_key)
  where idempotency_key is not null;

create or replace function public.mtleg_record_interest(
  p_public_reference text,
  p_requester_type text,
  p_requester_name text,
  p_requester_email text,
  p_requested_seats integer,
  p_request_details jsonb,
  p_idempotency_key text
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_item public.empty_leg_inventory%rowtype;
  v_interest public.empty_leg_interests%rowtype;
  v_previous_status text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required for public MTLEG interest intake' using errcode='42501';
  end if;
  if coalesce(trim(p_idempotency_key),'') = '' or length(p_idempotency_key)>160 then
    raise exception 'A valid idempotency key is required' using errcode='22023';
  end if;
  if lower(trim(coalesce(p_requester_email,''))) !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'A valid requester email is required' using errcode='22023';
  end if;
  if p_requester_type not in ('CLIENT','BROKER') then
    raise exception 'Requester type must be CLIENT or BROKER' using errcode='22023';
  end if;
  if p_requested_seats is null or p_requested_seats < 1 then
    raise exception 'At least one passenger seat is required' using errcode='22023';
  end if;

  select * into v_item from public.empty_leg_inventory
    where public_reference=trim(p_public_reference)
    for update;
  if not found then raise exception 'MTLEG opportunity not found' using errcode='P0002'; end if;

  select * into v_interest from public.empty_leg_interests
    where idempotency_key=p_idempotency_key;
  if found then
    return jsonb_build_object('success',true,'duplicate',true,'interest_id',v_interest.id,'inventory_id',v_item.id,'status',v_interest.status);
  end if;

  if v_item.status not in ('PUBLISHED','INTEREST_RECEIVED') or v_item.expires_at <= now() then
    raise exception 'MTLEG opportunity is not open for interest' using errcode='23514';
  end if;
  if p_requested_seats > v_item.available_seats then
    raise exception 'Requested passenger count exceeds available capacity' using errcode='23514';
  end if;

  v_previous_status := v_item.status;
  insert into public.empty_leg_interests(
    inventory_id,requester_type,requester_name,requester_email,requested_seats,request_details,status,idempotency_key
  ) values (
    v_item.id,p_requester_type,left(trim(coalesce(p_requester_name,'')),160),
    lower(trim(p_requester_email)),p_requested_seats,coalesce(p_request_details,'{}'::jsonb),'RECEIVED',p_idempotency_key
  ) returning * into v_interest;

  if v_item.status='PUBLISHED' then
    update public.empty_leg_inventory set status='INTEREST_RECEIVED',updated_at=now() where id=v_item.id;
  end if;

  insert into public.empty_leg_events(
    inventory_id,event_type,previous_status,new_status,actor_type,actor_id,reason,idempotency_key,payload
  ) values (
    v_item.id,'MTLEG_INTEREST_RECEIVED',v_previous_status,
    case when v_previous_status='PUBLISHED' then 'INTEREST_RECEIVED' else v_previous_status end,
    p_requester_type,lower(trim(p_requester_email)),
    'A customer expressed interest in a published MTLEG opportunity.',
    'mtleg-interest:'||p_idempotency_key,
    jsonb_build_object('interest_id',v_interest.id,'requester_type',p_requester_type,
      'requested_seats',p_requested_seats,'received_at',now())
  );

  return jsonb_build_object('success',true,'duplicate',false,'interest_id',v_interest.id,
    'inventory_id',v_item.id,'public_reference',v_item.public_reference,'status',v_interest.status);
end;
$function$;

revoke all on function public.mtleg_record_interest(text,text,text,text,integer,jsonb,text) from public, anon, authenticated;
grant execute on function public.mtleg_record_interest(text,text,text,text,integer,jsonb,text) to service_role;
