-- Secure customer acceptance, payment-method selection and evidence submission for MTLEG offers.
-- Payment evidence is not payment verification. Strategic Authority remains the verifier.
create or replace function public.mtleg_customer_accept_offer(
  p_offer_id uuid,
  p_token_hash text,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_token public.mtleg_customer_access_tokens%rowtype;
  v_offer public.empty_leg_offers%rowtype;
  v_event_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required' using errcode='42501';
  end if;
  if coalesce(trim(p_idempotency_key),'')='' or length(p_idempotency_key)>160 then
    raise exception 'Valid idempotency key required' using errcode='22023';
  end if;

  select * into v_token from public.mtleg_customer_access_tokens
    where offer_id=p_offer_id and token_hash=p_token_hash and revoked_at is null
      and expires_at>now() for update;
  if not found then raise exception 'Customer offer access token is invalid or expired' using errcode='42501'; end if;

  select * into v_offer from public.empty_leg_offers where id=p_offer_id for update;
  if not found then raise exception 'MTLEG offer not found' using errcode='P0002'; end if;

  if v_offer.status='ACCEPTED' and v_offer.accepted_total_amount=v_offer.total_client_amount then
    return jsonb_build_object('success',true,'duplicate',true,'offer_id',p_offer_id,'status',v_offer.status);
  end if;
  if v_offer.status<>'ISSUED' or v_offer.valid_until<=now() then
    raise exception 'MTLEG offer is no longer available for acceptance' using errcode='23514';
  end if;

  update public.empty_leg_offers set status='ACCEPTED',payment_status='PENDING',
    accepted_at=now(),customer_acknowledged_at=now(),
    accepted_total_amount=total_client_amount,updated_at=now()
    where id=p_offer_id;

  update public.mtleg_customer_access_tokens set used_at=coalesce(used_at,now()) where id=v_token.id;

  select id into v_event_id from public.empty_leg_events
    where idempotency_key='mtleg-offer-accepted:'||p_offer_id::text;
  if v_event_id is null then
    insert into public.empty_leg_events(inventory_id,event_type,previous_status,new_status,actor_type,actor_id,
      reason,idempotency_key,payload)
    values(v_offer.inventory_id,'MTLEG_CUSTOMER_OFFER_ACCEPTED','OFFERED','ACCEPTED','CLIENT',
      v_token.email,'Customer accepted the issued MTLEG offer and acknowledged the quoted total.',
      'mtleg-offer-accepted:'||p_offer_id::text,
      jsonb_build_object('offer_id',p_offer_id,'interest_id',v_offer.interest_id,'accepted_total_amount',v_offer.total_client_amount))
    returning id into v_event_id;
  end if;
  return jsonb_build_object('success',true,'offer_id',p_offer_id,'status','ACCEPTED','event_id',v_event_id);
end;
$function$;

create or replace function public.mtleg_select_payment_method(
  p_offer_id uuid,
  p_token_hash text,
  p_payment_method text,
  p_payment_reference text,
  p_payment_instructions jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_token public.mtleg_customer_access_tokens%rowtype;
  v_offer public.empty_leg_offers%rowtype;
  v_event_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required' using errcode='42501';
  end if;
  select * into v_token from public.mtleg_customer_access_tokens
    where offer_id=p_offer_id and token_hash=p_token_hash and revoked_at is null
      and expires_at>now() for update;
  if not found then raise exception 'Customer offer access token is invalid or expired' using errcode='42501'; end if;
  select * into v_offer from public.empty_leg_offers where id=p_offer_id for update;
  if not found then raise exception 'MTLEG offer not found' using errcode='P0002'; end if;
  if v_offer.status not in ('ACCEPTED','PAYMENT_PENDING') or v_offer.valid_until<=now() then
    raise exception 'Offer must be accepted and remain valid before payment selection' using errcode='23514';
  end if;
  if p_payment_method not in ('BANK_TRANSFER_USD','BANK_TRANSFER_NGN','USDT') then
    raise exception 'Payment method is not enabled for MTLEG manual settlement' using errcode='22023';
  end if;
  if (p_payment_method='BANK_TRANSFER_USD' and v_offer.offer_currency<>'USD')
     or (p_payment_method='BANK_TRANSFER_NGN' and v_offer.offer_currency<>'NGN')
     or (p_payment_method='USDT' and v_offer.offer_currency<>'USD') then
    raise exception 'Selected payment method does not match offer currency' using errcode='23514';
  end if;
  if coalesce(trim(p_payment_reference),'')='' or jsonb_typeof(p_payment_instructions)<>'object' then
    raise exception 'Valid payment reference and instructions are required' using errcode='22023';
  end if;

  update public.empty_leg_offers set
    status='PAYMENT_PENDING',payment_status='PENDING',payment_method=p_payment_method,
    payment_provider=case when p_payment_method='USDT' then 'MANUAL_CRYPTO_REVIEW' else 'MANUAL_BANK_TRANSFER' end,
    payment_reference=p_payment_reference,payment_attempt_reference=p_payment_reference,
    payment_instructions=p_payment_instructions,updated_at=now()
    where id=p_offer_id;

  select id into v_event_id from public.empty_leg_events
    where idempotency_key='mtleg-payment-method:'||p_offer_id::text||':'||p_payment_reference;
  if v_event_id is null then
    insert into public.empty_leg_events(inventory_id,event_type,previous_status,new_status,actor_type,actor_id,
      reason,idempotency_key,payload)
    values(v_offer.inventory_id,'MTLEG_PAYMENT_METHOD_SELECTED','ACCEPTED','PAYMENT_PENDING','CLIENT',
      v_token.email,'Customer selected an enabled MTLEG payment method.',
      'mtleg-payment-method:'||p_offer_id::text||':'||p_payment_reference,
      jsonb_build_object('offer_id',p_offer_id,'payment_method',p_payment_method,'payment_reference',p_payment_reference))
    returning id into v_event_id;
  end if;
  return jsonb_build_object('success',true,'offer_id',p_offer_id,'payment_status','PENDING',
    'payment_reference',p_payment_reference,'payment_instructions',p_payment_instructions,'event_id',v_event_id);
end;
$function$;

create or replace function public.mtleg_record_payment_evidence(
  p_offer_id uuid,
  p_token_hash text,
  p_payment_method text,
  p_evidence_reference text,
  p_idempotency_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_token public.mtleg_customer_access_tokens%rowtype;
  v_offer public.empty_leg_offers%rowtype;
  v_event_id uuid;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Service role required' using errcode='42501';
  end if;
  if coalesce(trim(p_idempotency_key),'')='' or length(p_idempotency_key)>160 then
    raise exception 'Valid idempotency key required' using errcode='22023';
  end if;
  if coalesce(trim(p_evidence_reference),'')='' or length(p_evidence_reference)>240 then
    raise exception 'Payment evidence reference is required' using errcode='22023';
  end if;
  select * into v_token from public.mtleg_customer_access_tokens
    where offer_id=p_offer_id and token_hash=p_token_hash and revoked_at is null
      and expires_at>now() for update;
  if not found then raise exception 'Customer offer access token is invalid or expired' using errcode='42501'; end if;
  select * into v_offer from public.empty_leg_offers where id=p_offer_id for update;
  if not found then raise exception 'MTLEG offer not found' using errcode='P0002'; end if;
  if v_offer.status<>'PAYMENT_PENDING' or v_offer.payment_status<>'PENDING' or
     v_offer.payment_method is distinct from p_payment_method then
    raise exception 'Payment method must be selected before submitting evidence' using errcode='23514';
  end if;
  if v_offer.valid_until<=now() then raise exception 'MTLEG offer has expired' using errcode='23514'; end if;

  select id into v_event_id from public.empty_leg_events where idempotency_key=p_idempotency_key;
  if v_event_id is not null then
    return jsonb_build_object('success',true,'duplicate',true,'offer_id',p_offer_id,'payment_status','EVIDENCE_RECEIVED');
  end if;

  update public.empty_leg_offers set payment_status='EVIDENCE_RECEIVED',
    payment_evidence_reference=left(trim(p_evidence_reference),240),
    payment_evidence_received_at=now(),updated_at=now()
    where id=p_offer_id;

  insert into public.empty_leg_events(inventory_id,event_type,previous_status,new_status,actor_type,actor_id,
    reason,idempotency_key,payload)
  values(v_offer.inventory_id,'MTLEG_PAYMENT_EVIDENCE_RECEIVED','PAYMENT_PENDING','PAYMENT_PENDING','CLIENT',
    v_token.email,'Customer submitted payment evidence for Strategic Authority verification.',
    p_idempotency_key,jsonb_build_object('offer_id',p_offer_id,'payment_method',p_payment_method,
      'payment_reference',v_offer.payment_reference,'evidence_reference',left(trim(p_evidence_reference),240),
      'amount',v_offer.total_client_amount,'currency',v_offer.offer_currency))
  returning id into v_event_id;

  return jsonb_build_object('success',true,'offer_id',p_offer_id,'payment_status','EVIDENCE_RECEIVED','event_id',v_event_id);
end;
$function$;

revoke all on function public.mtleg_customer_accept_offer(uuid,text,text) from public,anon,authenticated;
revoke all on function public.mtleg_select_payment_method(uuid,text,text,text,jsonb) from public,anon,authenticated;
revoke all on function public.mtleg_record_payment_evidence(uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.mtleg_customer_accept_offer(uuid,text,text) to service_role;
grant execute on function public.mtleg_select_payment_method(uuid,text,text,text,jsonb) to service_role;
grant execute on function public.mtleg_record_payment_evidence(uuid,text,text,text,text) to service_role;
