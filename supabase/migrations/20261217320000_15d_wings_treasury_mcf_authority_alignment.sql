-- Treasury owns MCF entitlement and refund-destination administration.
-- Strategic Lead remains the separate authority for mission activation and disbursement.
create or replace function public.record_mission_refund_destination_verification(
  p_destination_id uuid,
  p_status text,
  p_verification_method text,
  p_evidence_reference text,
  p_actor_type text,
  p_actor_id text,
  p_provider_signature_verified boolean default false
)
returns jsonb language plpgsql set search_path=''
as $function$
declare v_destination public.mission_refund_destinations%rowtype;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' and current_user<>'postgres' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_status is null or p_status not in ('VERIFIED','REJECTED','REVOKED') then raise exception 'INVALID_REFUND_DESTINATION_STATUS'; end if;
  if p_status='VERIFIED' and (nullif(btrim(p_verification_method),'') is null or nullif(btrim(p_evidence_reference),'') is null) then
    raise exception 'REFUND_DESTINATION_VERIFICATION_EVIDENCE_REQUIRED';
  end if;
  if coalesce(p_actor_type,'')='PROVIDER' and p_provider_signature_verified is not true then
    raise exception 'VERIFIED_PROVIDER_SIGNATURE_REQUIRED';
  end if;
  if p_actor_type not in ('PROVIDER','ICC_COMPLIANCE','TREASURY','STRATEGIC_LEAD','SYSTEM') then raise exception 'REFUND_DESTINATION_REVIEW_AUTHORITY_REQUIRED'; end if;

  select * into v_destination from public.mission_refund_destinations where id=p_destination_id for update;
  if not found then raise exception 'REFUND_DESTINATION_NOT_FOUND'; end if;
  if not exists(select 1 from public.mission_party_roles where mission_id=v_destination.mission_id and subject_id=v_destination.beneficiary_subject_id and verification_status='VERIFIED') then
    raise exception 'REFUND_DESTINATION_BENEFICIARY_NOT_A_MISSION_PARTY';
  end if;

  update public.mission_refund_destinations
  set status=p_status,verification_method=p_verification_method,
      verification_evidence_reference=p_evidence_reference,
      verified_by_actor_type=p_actor_type,verified_by_actor_id=p_actor_id,
      verified_at=case when p_status='VERIFIED' then now() else null end,updated_at=now()
  where id=p_destination_id;
  return jsonb_build_object('success',true,'destination_id',p_destination_id,'status',p_status);
end;
$function$;
revoke all on function public.record_mission_refund_destination_verification(uuid,text,text,text,text,text,boolean) from public,anon,authenticated;
grant execute on function public.record_mission_refund_destination_verification(uuid,text,text,text,text,text,boolean) to service_role;

create or replace function public.record_mission_refund_entitlement(
  p_mission_id text,
  p_principal_subject_id uuid,
  p_original_payer_subject_id uuid,
  p_entitled_subject_id uuid,
  p_basis_type text,
  p_basis_evidence_id uuid,
  p_basis_engagement_id uuid,
  p_refund_destination_id uuid,
  p_refund_route_type text,
  p_verification_reason text,
  p_authority_evidence_reference text,
  p_actor_type text,
  p_actor_id text,
  p_verified_by_auth_user_id uuid default null
)
returns jsonb language plpgsql set search_path=''
as $function$
declare
  v_payment public.mission_payment_evidence%rowtype;
  v_engagement public.mission_commercial_engagements%rowtype;
  v_destination public.mission_refund_destinations%rowtype;
  v_entitlement_id uuid;
  v_previous_entitlement_id uuid;
  v_version integer;
begin
  if coalesce(auth.jwt()->>'role','')<>'service_role' and current_user<>'postgres' then raise exception 'SERVICE_ROLE_REQUIRED'; end if;
  if p_actor_type is null or p_actor_type not in ('TREASURY','STRATEGIC_LEAD','SYSTEM') then raise exception 'MCF_AUTHORITY_REQUIRED'; end if;
  if p_basis_type is null or p_basis_type not in ('ORIGINAL_FUNDING_SOURCE','COMMERCIAL_AGREEMENT','PRINCIPAL_INSTRUCTION','THIRD_PARTY_AUTHORITY','STRATEGIC_AUTHORITY_DECISION') then
    raise exception 'INVALID_REFUND_ENTITLEMENT_BASIS';
  end if;
  if p_mission_id is null or p_principal_subject_id is null or p_original_payer_subject_id is null or p_entitled_subject_id is null
     or nullif(btrim(p_verification_reason),'') is null then
    raise exception 'REFUND_ENTITLEMENT_PARTIES_AND_REASON_REQUIRED';
  end if;
  if not exists(select 1 from public.mission_party_roles where mission_id=p_mission_id and subject_id=p_principal_subject_id and verification_status='VERIFIED')
     or not exists(select 1 from public.mission_party_roles where mission_id=p_mission_id and subject_id=p_original_payer_subject_id and verification_status='VERIFIED')
     or not exists(select 1 from public.mission_party_roles where mission_id=p_mission_id and subject_id=p_entitled_subject_id and verification_status='VERIFIED') then
    raise exception 'VERIFIED_REFUND_PARTIES_REQUIRED';
  end if;

  if p_basis_type='ORIGINAL_FUNDING_SOURCE' then
    if p_basis_evidence_id is null then raise exception 'ORIGINAL_PAYMENT_EVIDENCE_REQUIRED'; end if;
    select * into v_payment from public.mission_payment_evidence
    where id=p_basis_evidence_id and mission_id=p_mission_id and evidence_leg='PAYMENT_TO_15D'
      and verification_status='VERIFIED' and transaction_status='SETTLED';
    if not found or coalesce(v_payment.funding_source_subject_id,v_payment.payer_subject_id) is distinct from p_original_payer_subject_id
       or p_entitled_subject_id is distinct from p_original_payer_subject_id then
      raise exception 'ORIGINAL_FUNDING_SOURCE_BENEFICIARY_MISMATCH';
    end if;
  elsif p_basis_type='COMMERCIAL_AGREEMENT' then
    if p_basis_engagement_id is null then raise exception 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED'; end if;
    select * into v_engagement from public.mission_commercial_engagements
    where id=p_basis_engagement_id and mission_id=p_mission_id and status='VERIFIED'
      and principal_confirmation_status='CONFIRMED'
      and signatory_authority_status in ('VERIFIED','NOT_APPLICABLE');
    if not found or v_engagement.principal_subject_id is distinct from p_principal_subject_id then
      raise exception 'VERIFIED_COMMERCIAL_ENGAGEMENT_REQUIRED';
    end if;
    if p_entitled_subject_id is distinct from p_principal_subject_id and nullif(btrim(p_authority_evidence_reference),'') is null then
      raise exception 'ALTERNATE_REFUND_BENEFICIARY_AUTHORITY_REQUIRED';
    end if;
  elsif nullif(btrim(p_authority_evidence_reference),'') is null then
    raise exception 'REFUND_AUTHORITY_EVIDENCE_REQUIRED';
  end if;

  if p_refund_route_type is null then raise exception 'REFUND_ROUTE_TYPE_REQUIRED'; end if;
  if p_refund_route_type='ORIGINAL_SOURCE' then
    if p_refund_destination_id is not null then raise exception 'ORIGINAL_SOURCE_ROUTE_MUST_NOT_USE_ALTERNATE_DESTINATION'; end if;
  else
    if p_refund_destination_id is null then raise exception 'VERIFIED_REFUND_DESTINATION_REQUIRED'; end if;
    select * into v_destination from public.mission_refund_destinations
    where id=p_refund_destination_id and mission_id=p_mission_id
      and beneficiary_subject_id=p_entitled_subject_id and status='VERIFIED';
    if not found then raise exception 'VERIFIED_REFUND_DESTINATION_REQUIRED'; end if;
    if (p_refund_route_type='VERIFIED_BANK_ACCOUNT' and v_destination.destination_type<>'BANK_ACCOUNT')
       or (p_refund_route_type='PROVIDER_WALLET' and v_destination.destination_type<>'PROVIDER_WALLET')
       or (p_refund_route_type='OTHER_APPROVED_ROUTE' and v_destination.destination_type<>'OTHER_APPROVED_ROUTE') then
      raise exception 'REFUND_DESTINATION_ROUTE_TYPE_MISMATCH';
    end if;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_mission_id,0));
  select id into v_previous_entitlement_id from public.mission_refund_entitlements
  where mission_id=p_mission_id and status='VERIFIED'
    and (effective_until is null or effective_until>now())
  order by version desc limit 1 for update;
  select coalesce(max(version),0)+1 into v_version
  from public.mission_refund_entitlements where mission_id=p_mission_id;

  if exists (
    select 1 from public.refund_records r
    join public.mission_refund_entitlements e on e.id=r.entitlement_id
    where e.mission_id=p_mission_id and e.status='VERIFIED'
      and r.status not in ('SETTLED','REJECTED','CANCELLED','FAILED','VOIDED','COMPLETED')
  ) then
    raise exception 'OPEN_REFUND_REQUEST_PREVENTS_ENTITLEMENT_REPLACEMENT';
  end if;
  update public.mission_refund_entitlements
  set status='SUPERSEDED',effective_until=coalesce(effective_until,now()),updated_at=now()
  where mission_id=p_mission_id and status='VERIFIED'
    and (effective_until is null or effective_until>now());

  insert into public.mission_refund_entitlements
    (mission_id,principal_subject_id,original_payer_subject_id,entitled_subject_id,basis_type,
     basis_evidence_id,basis_engagement_id,refund_destination_id,refund_route_type,status,verification_reason,
     authority_evidence_reference,verified_by_auth_user_id,verified_at,version,supersedes_entitlement_id)
  values
    (p_mission_id,p_principal_subject_id,p_original_payer_subject_id,p_entitled_subject_id,p_basis_type,
     p_basis_evidence_id,p_basis_engagement_id,p_refund_destination_id,p_refund_route_type,'VERIFIED',p_verification_reason,
     p_authority_evidence_reference,p_verified_by_auth_user_id,now(),v_version,v_previous_entitlement_id)
  returning id into v_entitlement_id;

  return jsonb_build_object('success',true,'entitlement_id',v_entitlement_id,'status','VERIFIED');
end;
$function$;
revoke all on function public.record_mission_refund_entitlement(text,uuid,uuid,uuid,text,uuid,uuid,uuid,text,text,text,text,text,uuid) from public,anon,authenticated;
grant execute on function public.record_mission_refund_entitlement(text,uuid,uuid,uuid,text,uuid,uuid,uuid,text,text,text,text,text,uuid) to service_role;
