-- An ORIGINAL_SOURCE refund must go back to the verified original payer.
-- A different entitled party must use an independently verified alternate route.

create or replace function private.enforce_original_source_refund_beneficiary()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  if new.refund_route_type='ORIGINAL_SOURCE' then
    if new.refund_destination_id is not null then
      raise exception 'ORIGINAL_SOURCE_ROUTE_MUST_NOT_USE_ALTERNATE_DESTINATION';
    end if;
    if new.entitled_subject_id is distinct from new.original_payer_subject_id then
      raise exception 'ORIGINAL_SOURCE_BENEFICIARY_MUST_BE_ORIGINAL_PAYER';
    end if;
  elsif new.refund_destination_id is null then
    raise exception 'VERIFIED_REFUND_DESTINATION_REQUIRED';
  end if;
  return new;
end;
$function$;

drop trigger if exists trg_original_source_refund_beneficiary_guard on public.mission_refund_entitlements;
create trigger trg_original_source_refund_beneficiary_guard
before insert or update of original_payer_subject_id,entitled_subject_id,refund_route_type,refund_destination_id
on public.mission_refund_entitlements
for each row execute function private.enforce_original_source_refund_beneficiary();
