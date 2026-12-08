-- OCC security foundation: credentials, durable sessions, one-time tokens,
-- TOTP MFA, rate limits and transactional mail outbox.
-- Additive only. No existing OCC data is deleted or rewritten.

create table if not exists public.occ_auth_credentials (
  user_id text primary key,
  password_hash text,
  password_changed_at timestamptz,
  email_verified_at timestamptz,
  mfa_enabled boolean not null default false,
  mfa_secret_ciphertext text,
  mfa_pending_secret_ciphertext text,
  mfa_enrolled_at timestamptz,
  recovery_code_hashes text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.occ_auth_sessions (
  session_id uuid primary key,
  user_id text not null,
  organisation_id text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_seen_at timestamptz,
  user_agent text,
  ip_hash text
);
create index if not exists occ_auth_sessions_user_active_idx
  on public.occ_auth_sessions(user_id, expires_at desc) where revoked_at is null;

create table if not exists public.occ_auth_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  purpose text not null check (purpose in ('EMAIL_VERIFY','PASSWORD_RESET','EMAIL_CHANGE')),
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  failed_attempts integer not null default 0 check (failed_attempts between 0 and 10),
  metadata jsonb not null default '{}'::jsonb
);
create index if not exists occ_auth_tokens_user_purpose_idx
  on public.occ_auth_tokens(user_id,purpose,expires_at desc);

create table if not exists public.occ_auth_rate_limits (
  bucket_key text primary key,
  window_started_at timestamptz not null,
  attempts integer not null default 0,
  blocked_until timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.occ_mail_outbox (
  id uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique,
  recipient text not null,
  cc text[] not null default '{}',
  bcc text[] not null default '{}',
  template text not null,
  subject text not null,
  text_body text not null,
  html_body text not null,
  metadata jsonb not null default '{}'::jsonb,
  status text not null default 'PENDING'
    check (status in ('PENDING','SENDING','SENT','RETRY','FAILED')),
  attempts integer not null default 0,
  provider_message_id text,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  next_attempt_at timestamptz not null default now()
);
create index if not exists occ_mail_outbox_dispatch_idx
  on public.occ_mail_outbox(status,next_attempt_at,created_at);

-- These tables contain credential material and must never be exposed to anon/authenticated.
alter table public.occ_auth_credentials enable row level security;
alter table public.occ_auth_sessions enable row level security;
alter table public.occ_auth_tokens enable row level security;
alter table public.occ_auth_rate_limits enable row level security;
alter table public.occ_mail_outbox enable row level security;

revoke all on public.occ_auth_credentials, public.occ_auth_sessions,
  public.occ_auth_tokens, public.occ_auth_rate_limits, public.occ_mail_outbox
  from anon, authenticated;
grant all on public.occ_auth_credentials, public.occ_auth_sessions,
  public.occ_auth_tokens, public.occ_auth_rate_limits, public.occ_mail_outbox
  to service_role;

create or replace function public.occ_consume_auth_token(
  p_token_hash text,
  p_purpose text
) returns table(user_id text, metadata jsonb)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  update public.occ_auth_tokens t
     set consumed_at = now()
   where t.token_hash = p_token_hash
     and t.purpose = p_purpose
     and t.consumed_at is null
     and t.expires_at > now()
     and t.failed_attempts < 10
  returning t.user_id, t.metadata;
end;
$$;
revoke all on function public.occ_consume_auth_token(text,text) from public, anon, authenticated;
grant execute on function public.occ_consume_auth_token(text,text) to service_role;

alter table public.occ_auth_credentials
  add column if not exists last_totp_counter bigint not null default -1;

create or replace function public.occ_consume_recovery_code(
  p_user_id text,
  p_code_hash text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  changed integer;
begin
  update public.occ_auth_credentials
     set recovery_code_hashes = array_remove(recovery_code_hashes, p_code_hash),
         updated_at = now()
   where user_id = p_user_id
     and mfa_enabled = true
     and p_code_hash = any(recovery_code_hashes);
  get diagnostics changed = row_count;
  return changed = 1;
end;
$$;
revoke all on function public.occ_consume_recovery_code(text,text) from public, anon, authenticated;
grant execute on function public.occ_consume_recovery_code(text,text) to service_role;

create or replace function public.occ_consume_totp_counter(
  p_user_id text,
  p_counter bigint
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare changed integer;
begin
  update public.occ_auth_credentials
     set last_totp_counter = p_counter, updated_at = now()
   where user_id = p_user_id
     and mfa_enabled = true
     and last_totp_counter < p_counter;
  get diagnostics changed = row_count;
  return changed = 1;
end;
$$;
revoke all on function public.occ_consume_totp_counter(text,bigint) from public, anon, authenticated;
grant execute on function public.occ_consume_totp_counter(text,bigint) to service_role;
