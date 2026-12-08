alter table public.occ_auth_credentials
  add column if not exists mfa_failed_attempts integer not null default 0,
  add column if not exists mfa_locked_until timestamptz;

create or replace function public.occ_record_mfa_failure(p_user_id text)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare lock_until timestamptz;
begin
  update public.occ_auth_credentials
     set mfa_failed_attempts = mfa_failed_attempts + 1,
         mfa_locked_until = case
           when mfa_failed_attempts + 1 >= 10 then now() + interval '15 minutes'
           else mfa_locked_until
         end,
         updated_at = now()
   where user_id = p_user_id
  returning mfa_locked_until into lock_until;
  return lock_until;
end;
$$;
revoke all on function public.occ_record_mfa_failure(text) from public, anon, authenticated;
grant execute on function public.occ_record_mfa_failure(text) to service_role;

create or replace function public.occ_consume_recovery_code(
  p_user_id text,
  p_code_hash text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare changed integer;
begin
  update public.occ_auth_credentials
     set recovery_code_hashes = array_remove(recovery_code_hashes, p_code_hash),
         mfa_failed_attempts = 0,
         mfa_locked_until = null,
         updated_at = now()
   where user_id = p_user_id
     and mfa_enabled = true
     and (mfa_locked_until is null or mfa_locked_until <= now())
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
     set last_totp_counter = p_counter,
         mfa_failed_attempts = 0,
         mfa_locked_until = null,
         updated_at = now()
   where user_id = p_user_id
     and mfa_enabled = true
     and (mfa_locked_until is null or mfa_locked_until <= now())
     and last_totp_counter < p_counter;
  get diagnostics changed = row_count;
  return changed = 1;
end;
$$;
revoke all on function public.occ_consume_totp_counter(text,bigint) from public, anon, authenticated;
grant execute on function public.occ_consume_totp_counter(text,bigint) to service_role;
