-- Durable OCC access-code claims and shared authentication throttling.
create table if not exists public.occ_access_code_claims (
  code_hash text primary key,
  user_id text not null,
  organisation_id text not null,
  email text not null,
  claimed_at timestamptz not null default now()
);
alter table public.occ_access_code_claims enable row level security;
revoke all on public.occ_access_code_claims from anon, authenticated, public;
grant all on public.occ_access_code_claims to service_role;

create or replace function public.occ_claim_access_code(
  p_code_hash text, p_user_id text, p_organisation_id text, p_email text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.occ_access_code_claims(code_hash,user_id,organisation_id,email)
  values (p_code_hash,p_user_id,p_organisation_id,lower(p_email))
  on conflict (code_hash) do nothing;
  return found;
end;
$$;
revoke all on function public.occ_claim_access_code(text,text,text,text) from public, anon, authenticated;
grant execute on function public.occ_claim_access_code(text,text,text,text) to service_role;

create or replace function public.occ_check_auth_rate_limit(
  p_bucket_key text, p_max_attempts integer, p_window_seconds integer, p_block_seconds integer
) returns table(allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path = ''
as $$
declare r public.occ_auth_rate_limits%rowtype;
declare now_at timestamptz := now();
begin
  if p_max_attempts < 1 or p_window_seconds < 1 or p_block_seconds < 1 then
    raise exception 'Invalid rate limit parameters';
  end if;
  insert into public.occ_auth_rate_limits(bucket_key,window_started_at,attempts,blocked_until,updated_at)
  values (p_bucket_key,now_at,1,null,now_at)
  on conflict (bucket_key) do update
    set window_started_at = case
          when public.occ_auth_rate_limits.blocked_until is not null
               and public.occ_auth_rate_limits.blocked_until > now_at
            then public.occ_auth_rate_limits.window_started_at
          when public.occ_auth_rate_limits.window_started_at + make_interval(secs => p_window_seconds) <= now_at
            then now_at
          else public.occ_auth_rate_limits.window_started_at
        end,
        attempts = case
          when public.occ_auth_rate_limits.blocked_until is not null
               and public.occ_auth_rate_limits.blocked_until > now_at
            then public.occ_auth_rate_limits.attempts
          when public.occ_auth_rate_limits.window_started_at + make_interval(secs => p_window_seconds) <= now_at
            then 1
          else public.occ_auth_rate_limits.attempts + 1
        end,
        blocked_until = case
          when public.occ_auth_rate_limits.blocked_until is not null
               and public.occ_auth_rate_limits.blocked_until > now_at
            then public.occ_auth_rate_limits.blocked_until
          when public.occ_auth_rate_limits.window_started_at + make_interval(secs => p_window_seconds) <= now_at
            then null
          when public.occ_auth_rate_limits.attempts + 1 >= p_max_attempts
            then now_at + make_interval(secs => p_block_seconds)
          else public.occ_auth_rate_limits.blocked_until
        end,
        updated_at = now_at
  returning * into r;
  return query select
    (r.blocked_until is null or r.blocked_until <= now_at) and r.attempts <= p_max_attempts,
    case when r.blocked_until > now_at then greatest(1,ceil(extract(epoch from (r.blocked_until-now_at)))::integer) else 0 end;
end;
$$;
revoke all on function public.occ_check_auth_rate_limit(text,integer,integer,integer) from public, anon, authenticated;
grant execute on function public.occ_check_auth_rate_limit(text,integer,integer,integer) to service_role;

create index if not exists occ_auth_tokens_active_lookup_idx
  on public.occ_auth_tokens(token_hash,purpose,expires_at) where consumed_at is null;
