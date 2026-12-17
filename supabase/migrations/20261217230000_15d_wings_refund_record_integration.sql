alter table public.refund_records
  add column if not exists refund_destination_id uuid references public.mission_refund_destinations(id);

drop trigger if exists trg_integrity_dirty_refund_destinations on public.mission_refund_destinations;
create trigger trg_integrity_dirty_refund_destinations
after insert or update or delete on public.mission_refund_destinations
for each row execute function private.mark_mission_integrity_dirty();

create or replace function private.enforce_refund_destination_matches_entitlement()
returns trigger
language plpgsql
set search_path=''
as $function$
declare v_entitlement public.mission_refund_entitlements%rowtype;
begin
  if new.entitlement_id is null then
    if new.refund_destination_id is not null then raise exception 'REFUND_DESTINATION_REQUIRES_VERIFIED_ENTITLEMENT'; end if;
    return new;
  end if;
  select * into v_entitlement from public.mission_refund_entitlements
  where id=new.entitlement_id and mission_id=new.mission_id and status='VERIFIED'
    and (effective_until is null or effective_until>now())
  for share;
  if not found then raise exception 'VERIFIED_REFUND_ENTITLEMENT_REQUIRED'; end if;
  if new.beneficiary_subject_id is distinct from v_entitlement.entitled_subject_id then
    raise exception 'REFUND_BENEFICIARY_NOT_ENTITLED';
  end if;
  if new.refund_destination_id is distinct from v_entitlement.refund_destination_id then
    raise exception 'REFUND_DESTINATION_NOT_ENTITLED';
  end if;
  if v_entitlement.refund_destination_id is not null and not exists (
    select 1 from public.mission_refund_destinations d
    where d.id=v_entitlement.refund_destination_id and d.mission_id=new.mission_id
      and d.beneficiary_subject_id=new.beneficiary_subject_id and d.status='VERIFIED'
      and upper(d.asset_code)=upper(new.currency)
  ) then
    raise exception 'VERIFIED_REFUND_DESTINATION_AND_CURRENCY_MATCH_REQUIRED';
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_refund_destination_matches_entitlement on public.refund_records;
create trigger trg_refund_destination_matches_entitlement
before insert or update of entitlement_id,beneficiary_subject_id,refund_destination_id on public.refund_records
for each row execute function private.enforce_refund_destination_matches_entitlement();
