create or replace function public.prevent_operator_sle_delivery_event_mutation()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  raise exception 'Operator SLE delivery events are append-only.';
end;
$function$;
revoke all on function public.prevent_operator_sle_delivery_event_mutation() from public,anon,authenticated;
drop trigger if exists trg_operator_sle_delivery_event_immutable on public.operator_sle_delivery_events;
create trigger trg_operator_sle_delivery_event_immutable
before update or delete on public.operator_sle_delivery_events
for each row execute function public.prevent_operator_sle_delivery_event_mutation();