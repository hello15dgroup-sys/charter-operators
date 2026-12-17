-- MTLEG customer offer access and payment attempts.
create table if not exists public.mtleg_customer_access_tokens (
  id uuid primary key default gen_random_uuid(),
  offer_id uuid not null references public.empty_leg_offers(id) on delete cascade,
  interest_id uuid not null references public.empty_leg_interests(id) on delete cascade,
  email text not null,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists mtleg_customer_access_tokens_offer_idx
  on public.mtleg_customer_access_tokens(offer_id, expires_at);
alter table public.mtleg_customer_access_tokens enable row level security;
revoke all on public.mtleg_customer_access_tokens from public, anon, authenticated;
grant all on public.mtleg_customer_access_tokens to service_role;

create table if not exists public.mtleg_payment_method_config (
  method_code text primary key check (method_code in ('BANK_TRANSFER_USD','BANK_TRANSFER_NGN','USDT','CARD')),
  enabled boolean not null default false,
  provider_code text,
  currency_code text not null check (currency_code in ('USD','NGN','USDT')),
  processing_rate numeric(8,6) not null default 0 check (processing_rate >= 0 and processing_rate < 1),
  public_instructions jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.mtleg_payment_method_config enable row level security;
revoke all on public.mtleg_payment_method_config from public, anon, authenticated;
grant all on public.mtleg_payment_method_config to service_role;

create table if not exists public.mtleg_payment_attempts (
  id uuid primary key default gen_random_uuid(),
  offer_id uuid not null references public.empty_leg_offers(id),
  interest_id uuid not null references public.empty_leg_interests(id),
  method_code text not null check (method_code in ('BANK_TRANSFER_USD','BANK_TRANSFER_NGN','USDT','CARD')),
  provider_code text,
  currency_code text not null check (currency_code in ('USD','NGN','USDT')),
  amount numeric(18,2) not null check (amount > 0),
  pricing_snapshot jsonb not null,
  payment_reference text not null unique,
  provider_reference text,
  status text not null default 'PENDING' check (status in ('PENDING','EVIDENCE_RECEIVED','PROCESSING','VERIFIED','FAILED','EXPIRED','REFUNDED')),
  evidence_reference text,
  proof_url text,
  provider_payload jsonb not null default '{}'::jsonb,
  initiated_at timestamptz not null default now(),
  evidence_received_at timestamptz,
  verified_at timestamptz,
  verified_by uuid,
  idempotency_key text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mtleg_payment_attempts_offer_idx
  on public.mtleg_payment_attempts(offer_id, created_at desc);
create unique index if not exists mtleg_payment_attempts_one_open_per_offer
  on public.mtleg_payment_attempts(offer_id)
  where status in ('PENDING','EVIDENCE_RECEIVED','PROCESSING');
alter table public.mtleg_payment_attempts enable row level security;
revoke all on public.mtleg_payment_attempts from public, anon, authenticated;
grant all on public.mtleg_payment_attempts to service_role;

comment on table public.mtleg_customer_access_tokens is
  'Hashed, expiring, email-bound access grants for a single MTLEG offer. Raw tokens are never stored.';
comment on table public.mtleg_payment_method_config is
  'Server-owned MTLEG payment method configuration. Public instructions may be returned only through an authenticated offer access route.';
comment on table public.mtleg_payment_attempts is
  'Separate payment attempts for MTLEG offers. Receipt/evidence, verification and mission activation remain separate events.';
