-- MTLEG workflow events, stakeholder notifications and payment attempt snapshots.
alter table public.empty_leg_offers
  add column if not exists payment_method text,
  add column if not exists payment_provider text,
  add column if not exists payment_pricing_snapshot jsonb,
  add column if not exists payment_instructions jsonb,
  add column if not exists payment_attempt_reference text,
  add column if not exists payment_evidence_reference text,
  add column if not exists payment_evidence_received_at timestamptz,
  add column if not exists payment_verified_at timestamptz,
  add column if not exists payment_verified_by uuid,
  add column if not exists operator_reconfirmed_at timestamptz,
  add column if not exists operator_confirmation_reference text,
  add column if not exists accepted_total_amount numeric(18,2),
  add column if not exists customer_acknowledged_at timestamptz,
  add column if not exists offer_version integer not null default 1;

alter table public.empty_leg_offers
  drop constraint if exists empty_leg_offers_payment_method_check;
alter table public.empty_leg_offers
  add constraint empty_leg_offers_payment_method_check
  check (payment_method is null or payment_method in ('BANK_TRANSFER_USD','BANK_TRANSFER_NGN','USDT','CARD'));

create table if not exists public.mtleg_notifications (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  recipient_type text not null check (recipient_type in ('OPERATOR','ICC','CLIENT','BROKER','STRATEGIC_AUTHORITY','TREASURY')),
  recipient_user_id uuid,
  recipient_email text,
  recipient_organisation_id text,
  title text not null,
  message text not null,
  action_path text,
  resource_type text not null,
  resource_id text not null,
  dedupe_key text not null unique,
  read_at timestamptz,
  created_at timestamptz not null default now(),
  constraint mtleg_notifications_recipient_check
    check (recipient_user_id is not null or recipient_email is not null)
);
alter table public.mtleg_notifications enable row level security;
revoke all on public.mtleg_notifications from public, anon, authenticated;
grant all on public.mtleg_notifications to service_role;

create table if not exists public.mtleg_notification_outbox (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  recipient_type text not null,
  recipient_email text not null,
  subject text not null,
  html_body text not null,
  text_body text not null,
  template_key text not null default 'MTLEG_WORKFLOW_EVENT',
  metadata jsonb not null default '{}'::jsonb,
  status text not null default 'PENDING' check (status in ('PENDING','PROCESSING','RETRY','SENT','DEAD')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 8 check (max_attempts between 1 and 20),
  available_at timestamptz not null default now(),
  locked_at timestamptz,
  locked_by text,
  sent_at timestamptz,
  last_error text,
  dedupe_key text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mtleg_notification_outbox_due_idx
  on public.mtleg_notification_outbox(status, available_at, created_at);
alter table public.mtleg_notification_outbox enable row level security;
revoke all on public.mtleg_notification_outbox from public, anon, authenticated;
grant all on public.mtleg_notification_outbox to service_role;

create or replace function public.mtleg_claim_notification_outbox(
  p_worker_id text,
  p_limit integer default 25
) returns setof public.mtleg_notification_outbox
language plpgsql
security invoker
set search_path = ''
as $function$
begin
  if coalesce(trim(p_worker_id),'') = '' then
    raise exception 'Worker identity is required' using errcode='22023';
  end if;
  return query
  with picked as (
    select id
    from public.mtleg_notification_outbox
    where status in ('PENDING','RETRY')
      and available_at <= now()
      and attempts < max_attempts
    order by created_at
    for update skip locked
    limit greatest(1, least(coalesce(p_limit,25),100))
  )
  update public.mtleg_notification_outbox o
    set status='PROCESSING', attempts=o.attempts+1,
        locked_at=now(), locked_by=p_worker_id, updated_at=now()
  from picked
  where o.id=picked.id
  returning o.*;
end;
$function$;

create or replace function public.mtleg_complete_notification_outbox(
  p_id uuid,
  p_success boolean,
  p_error text default null
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_row public.mtleg_notification_outbox%rowtype;
begin
  select * into v_row from public.mtleg_notification_outbox where id=p_id for update;
  if not found or v_row.status <> 'PROCESSING' then return false; end if;

  if p_success then
    update public.mtleg_notification_outbox
      set status='SENT', sent_at=now(), locked_at=null, locked_by=null,
          last_error=null, updated_at=now()
      where id=p_id;
  else
    update public.mtleg_notification_outbox
      set status=case when attempts >= max_attempts then 'DEAD' else 'RETRY' end,
          available_at=now()+make_interval(secs => least(3600, (power(2, least(attempts,10)) * 30)::integer)),
          locked_at=null, locked_by=null, last_error=left(coalesce(p_error,'Mail dispatch failed'),500),
          updated_at=now()
      where id=p_id;
  end if;
  return true;
end;
$function$;

revoke all on function public.mtleg_claim_notification_outbox(text,integer) from public, anon, authenticated;
revoke all on function public.mtleg_complete_notification_outbox(uuid,boolean,text) from public, anon, authenticated;
grant execute on function public.mtleg_claim_notification_outbox(text,integer) to service_role;
grant execute on function public.mtleg_complete_notification_outbox(uuid,boolean,text) to service_role;

comment on table public.mtleg_notifications is
  'In-app stakeholder notifications for MTLEG. Read state is independent from email delivery state.';
comment on table public.mtleg_notification_outbox is
  'Durable email outbox for MTLEG workflow notifications. Failed delivery remains retryable and never reverses a business event.';
