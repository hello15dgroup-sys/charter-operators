create or replace function public.operator_reconfirm_empty_leg(
  p_inventory_id uuid,
  p_organisation_id text,
  p_orm_operator_id uuid,
  p_operator_user_id uuid,
  p_confirmation_reference text
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_item public.empty_leg_inventory%rowtype;
  v_event_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required for operator MTLEG reconfirmation' using errcode='42501';
  end if;
  if coalesce(trim(p_confirmation_reference),'') = '' then
    raise exception 'Operator confirmation reference is required' using errcode='22023';
  end if;
  select * into v_item from public.empty_leg_inventory
    where id=p_inventory_id and organisation_id=p_organisation_id and operator_id=p_orm_operator_id
    for update;
  if not found then raise exception 'MTLEG inventory is not owned by the authenticated ORM organisation' using errcode='42501'; end if;
  if v_item.status not in ('PUBLISHED','INTEREST_RECEIVED','OPERATOR_RECONFIRMATION') then
    raise exception 'MTLEG inventory is not available for operator reconfirmation from status %',v_item.status using errcode='23514';
  end if;
  if v_item.expires_at <= now() then raise exception 'MTLEG inventory has expired' using errcode='23514'; end if;
  if v_item.aircraft_authorization_id is null or not exists (
    select 1 from public.operator_aircraft_authorizations a
    where a.id=v_item.aircraft_authorization_id
      and a.operator_id=p_orm_operator_id::text
      and a.verification_status='VERIFIED'
      and a.valid_from<=now()
      and (a.valid_until is null or a.valid_until>=v_item.departure_window_start)
  ) then
    raise exception 'Verified aircraft authorisation valid through departure is required' using errcode='23514';
  end if;

  update public.empty_leg_inventory
    set status='OPERATOR_RECONFIRMATION',
        operator_confirmed_at=now(),
        operator_sector_reference=left(trim(p_confirmation_reference),180),
        updated_at=now()
    where id=p_inventory_id;

  insert into public.empty_leg_events(
    inventory_id,event_type,previous_status,new_status,actor_type,actor_id,reason,idempotency_key,payload
  ) values (
    p_inventory_id,'MTLEG_OPERATOR_RECONFIRMED',v_item.status,'OPERATOR_RECONFIRMATION',
    'OPERATOR',p_operator_user_id::text,'Operator reconfirmed availability for a customer-specific MTLEG request.',
    'mtleg-operator-reconfirm:'||p_inventory_id::text||':'||extract(epoch from clock_timestamp())::bigint::text,
    jsonb_build_object('organisation_id',p_organisation_id,'orm_operator_id',p_orm_operator_id,
      'confirmation_reference',left(trim(p_confirmation_reference),180),'reconfirmed_at',now())
  ) returning id into v_event_id;

  return jsonb_build_object('success',true,'inventory_id',p_inventory_id,
    'status','OPERATOR_RECONFIRMATION','operator_confirmed_at',now(),'event_id',v_event_id);
end;
$function$;

create or replace function public.operator_issue_mtleg_offer(
  p_inventory_id uuid,
  p_interest_id uuid,
  p_offer_id uuid,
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
  v_interest public.empty_leg_interests%rowtype;
  v_offer public.empty_leg_offers%rowtype;
  v_event_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required for operator MTLEG offer issuance' using errcode='42501';
  end if;
  select * into v_item from public.empty_leg_inventory
    where id=p_inventory_id and organisation_id=p_organisation_id and operator_id=p_orm_operator_id
    for update;
  if not found then raise exception 'MTLEG inventory is not owned by the authenticated ORM organisation' using errcode='42501'; end if;
  select * into v_interest from public.empty_leg_interests
    where id=p_interest_id and inventory_id=p_inventory_id for update;
  if not found then raise exception 'MTLEG interest does not belong to this inventory' using errcode='P0002'; end if;
  select * into v_offer from public.empty_leg_offers
    where id=p_offer_id and interest_id=p_interest_id and inventory_id=p_inventory_id for update;
  if not found or v_offer.status <> 'ISSUED' then raise exception 'A newly issued formal offer is required' using errcode='23514'; end if;
  if v_item.status <> 'OPERATOR_RECONFIRMATION' or v_item.operator_confirmed_at is null
     or v_item.operator_confirmed_at < now()-interval '60 minutes' then
    raise exception 'Operator availability must be reconfirmed within the last 60 minutes' using errcode='23514';
  end if;
  if v_interest.status not in ('RECEIVED','QUALIFYING','OPERATOR_RECONFIRMATION') then
    raise exception 'MTLEG interest is not eligible for an offer from status %',v_interest.status using errcode='23514';
  end if;
  if v_offer.valid_until > v_item.expires_at or v_offer.valid_until <= now() then
    raise exception 'Formal offer validity must be live and no later than inventory expiry' using errcode='23514';
  end if;

  update public.empty_leg_inventory set status='OFFERED',updated_at=now() where id=p_inventory_id;
  update public.empty_leg_interests set status='OFFER_ISSUED',updated_at=now() where id=p_interest_id;
  update public.empty_leg_offers
    set operator_confirmed_at=v_item.operator_confirmed_at,
        operator_reconfirmed_at=v_item.operator_confirmed_at,
        status='ISSUED',updated_at=now()
    where id=p_offer_id;

  insert into public.empty_leg_events(
    inventory_id,event_type,previous_status,new_status,actor_type,actor_id,reason,idempotency_key,payload
  ) values (
    p_inventory_id,'MTLEG_FORMAL_OFFER_ISSUED',v_item.status,'OFFERED',
    'OPERATOR',p_operator_user_id::text,'Operator issued a formal customer-specific MTLEG offer.',
    'mtleg-formal-offer-issued:'||p_offer_id::text,
    jsonb_build_object('interest_id',p_interest_id,'offer_id',p_offer_id,
      'operator_user_id',p_operator_user_id,'issued_at',now())
  ) returning id into v_event_id;

  return jsonb_build_object('success',true,'inventory_id',p_inventory_id,
    'interest_id',p_interest_id,'offer_id',p_offer_id,'status','OFFER_ISSUED','event_id',v_event_id);
end;
$function$;

revoke all on function public.operator_reconfirm_empty_leg(uuid,text,uuid,uuid,text) from public, anon, authenticated;
revoke all on function public.operator_issue_mtleg_offer(uuid,uuid,uuid,text,uuid,uuid) from public, anon, authenticated;
grant execute on function public.operator_reconfirm_empty_leg(uuid,text,uuid,uuid,text) to service_role;
grant execute on function public.operator_issue_mtleg_offer(uuid,uuid,uuid,text,uuid,uuid) to service_role;
