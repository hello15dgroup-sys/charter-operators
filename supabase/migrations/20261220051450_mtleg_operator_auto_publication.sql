-- MTLEG doctrine: trusted operator submissions publish after deterministic server validation.
-- ICC remains an oversight and exception authority; it is not a routine publication gate.

create or replace function public.mtleg_publish_operator_submission(
  p_inventory_id uuid,
  p_organisation_id text,
  p_orm_operator_id uuid,
  p_operator_user_id uuid
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_item public.empty_leg_inventory%rowtype;
  v_org public.organisations%rowtype;
  v_operator public.operators%rowtype;
  v_event_id uuid;
  v_eligible boolean;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required for automatic MTLEG publication' using errcode='42501';
  end if;
  if p_inventory_id is null or p_organisation_id is null or p_orm_operator_id is null or p_operator_user_id is null then
    raise exception 'Inventory, operator organisation, ORM identity and submitting user are required' using errcode='22023';
  end if;

  select * into v_item
  from public.empty_leg_inventory
  where id = p_inventory_id
  for update;
  if not found then raise exception 'MTLEG inventory not found' using errcode='P0002'; end if;

  if v_item.status = 'PUBLISHED' then
    return jsonb_build_object('success',true,'duplicate',true,'inventory_id',v_item.id,'status',v_item.status);
  end if;
  if v_item.status <> 'SUBMITTED' then
    raise exception 'Only a newly submitted MTLEG opportunity can auto-publish (current status: %)',v_item.status using errcode='23514';
  end if;
  if v_item.organisation_id <> p_organisation_id or v_item.operator_id <> p_orm_operator_id then
    raise exception 'MTLEG submission does not belong to the authenticated operator organisation' using errcode='42501';
  end if;

  select * into v_org
  from public.organisations
  where id = p_organisation_id
  for share;
  if not found or v_org.orm_operator_id is null
     or v_org.orm_operator_id::text <> p_orm_operator_id::text
     or coalesce(v_org.standing,'') <> 'ACTIVE'
     or coalesce(v_org.closure_status,'') <> 'NONE' then
    raise exception 'Operator organisation is not currently eligible for MTLEG publication' using errcode='23514';
  end if;

  select * into v_operator
  from public.operators
  where id = p_orm_operator_id
  for share;
  if not found or coalesce(v_operator.is_active,false) is not true
     or coalesce(v_operator.is_verified,false) is not true
     or coalesce(v_operator.is_frozen,true) is not false then
    raise exception 'ORM operator identity is not active, verified and unfrozen' using errcode='23514';
  end if;

  select public.operator_is_orm_eligible(p_operator_id => p_orm_operator_id) into v_eligible;
  if coalesce(v_eligible,false) is not true then
    raise exception 'ORM operator eligibility is no longer current' using errcode='23514';
  end if;

  if v_item.created_by_user_id is distinct from p_operator_user_id
     or v_item.operator_confirmed_at is null
     or coalesce(trim(v_item.operator_sector_reference),'') = ''
     or v_item.aircraft_authorization_id is null
     or not exists (
       select 1
       from public.operator_aircraft_authorizations a
       join public.fleet_aircraft f on f.id = a.aircraft_id
       where a.id = v_item.aircraft_authorization_id
         and a.operator_id = p_orm_operator_id::text
         and a.verification_status = 'VERIFIED'
         and a.valid_from <= now()
         and (a.valid_until is null or a.valid_until >= v_item.departure_window_start)
         and upper(trim(coalesce(f.tail_number,''))) = upper(trim(coalesce(v_item.aircraft_registration,'')))
         and lower(trim(coalesce(f.model,''))) = lower(trim(coalesce(v_item.aircraft_type,'')))
         and coalesce(f.pax_capacity,0) >= v_item.available_seats
     ) then
    raise exception 'Current operator declaration and verified aircraft authority are required' using errcode='23514';
  end if;

  if v_item.expires_at <= now()
     or v_item.departure_window_start <= now()
     or v_item.departure_window_end < v_item.departure_window_start
     or v_item.expires_at > v_item.departure_window_start then
    raise exception 'MTLEG departure window or listing expiry is invalid' using errcode='23514';
  end if;

  if coalesce(trim(v_item.pricing_policy_version),'') = ''
     or jsonb_typeof(v_item.pricing_snapshot) is distinct from 'object'
     or coalesce(v_item.pricing_snapshot->>'policyVersion','') <> v_item.pricing_policy_version
     or coalesce((v_item.pricing_snapshot->>'operatorNetAmount')::numeric,-1) <> v_item.operator_net_amount
     or coalesce((v_item.pricing_snapshot->>'platformFeeAmount')::numeric,-1) <> v_item.fifteen_d_fee_amount
     or coalesce((v_item.pricing_snapshot->>'customerTotal')::numeric,-1) <> v_item.customer_amount
     or v_item.customer_amount < v_item.operator_net_amount + v_item.fifteen_d_fee_amount then
    raise exception 'A server-calculated and internally consistent pricing snapshot is required' using errcode='23514';
  end if;

  update public.empty_leg_inventory
  set status = 'PUBLISHED',
      published_at = now(),
      updated_at = now()
  where id = p_inventory_id;

  insert into public.empty_leg_events(
    inventory_id,event_type,previous_status,new_status,actor_type,actor_id,reason,idempotency_key,payload
  ) values (
    p_inventory_id,
    'MTLEG_AUTO_PUBLISHED',
    'SUBMITTED',
    'PUBLISHED',
    'SYSTEM',
    'MTLEG_OPERATOR_PUBLICATION',
    'Operator submission passed deterministic publication checks and was automatically published.',
    'mtleg-auto-publish:' || p_inventory_id::text,
    jsonb_build_object(
      'organisation_id',p_organisation_id,
      'orm_operator_id',p_orm_operator_id,
      'operator_user_id',p_operator_user_id,
      'operator_attestation',true,
      'publication_mode','AUTOMATIC_AFTER_SYSTEM_VALIDATION',
      'published_at',now()
    )
  ) returning id into v_event_id;

  return jsonb_build_object(
    'success',true,
    'duplicate',false,
    'inventory_id',p_inventory_id,
    'previous_status','SUBMITTED',
    'status','PUBLISHED',
    'published_at',now(),
    'event_id',v_event_id
  );
end;
$function$;

revoke all on function public.mtleg_publish_operator_submission(uuid,text,uuid,uuid) from public, anon, authenticated;
grant execute on function public.mtleg_publish_operator_submission(uuid,text,uuid,uuid) to service_role;
