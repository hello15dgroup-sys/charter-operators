create table if not exists public.operator_sle_delivery_events (
  id uuid primary key default gen_random_uuid(),
  acceptance_id uuid not null references public.operator_sle_acceptances(id),
  mail_dispatched boolean not null,
  mail_error text,
  relay_reference text,
  created_at timestamptz not null default now()
);
create index if not exists idx_operator_sle_delivery_events_latest on public.operator_sle_delivery_events(acceptance_id,created_at desc);
alter table public.operator_sle_delivery_events enable row level security;
revoke all on public.operator_sle_delivery_events from anon,authenticated;
grant all on public.operator_sle_delivery_events to service_role;
create or replace function public.prevent_operator_sle_acceptance_mutation()
returns trigger
language plpgsql
set search_path=''
as $function$
begin
  raise exception 'Operator SLE acceptance records are immutable; append a separate event instead.';
end;
$function$;
revoke all on function public.prevent_operator_sle_acceptance_mutation() from public,anon,authenticated;
drop trigger if exists trg_operator_sle_acceptance_immutable on public.operator_sle_acceptances;
create trigger trg_operator_sle_acceptance_immutable
before update or delete on public.operator_sle_acceptances
for each row execute function public.prevent_operator_sle_acceptance_mutation();
alter table public.operator_sle_acceptances drop column if exists mail_dispatched;
alter table public.operator_sle_acceptances drop column if exists mail_error;