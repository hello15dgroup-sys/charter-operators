-- Retire one-time invitation credentials after a password has been established.
-- Keep only the SHA-256 fingerprint in occ_access_code_claims for audit/replay prevention.
create or replace function public.occ_finalize_operator_access_code(
  p_user_id text,
  p_email text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_code_hash text;
  v_claim_email text;
begin
  select c.code_hash, lower(c.email)
    into v_code_hash, v_claim_email
    from public.occ_access_code_claims c
   where c.user_id = p_user_id
   order by c.claimed_at desc
   limit 1;

  if v_code_hash is null or v_claim_email is distinct from lower(trim(p_email)) then
    return false;
  end if;

  -- Delete the source invite rows only after the claim has been durably recorded.
  -- Hash comparison means the raw code is never passed back into this function.
  delete from public.operator_access_codes
   where encode(extensions.digest(upper(trim(access_code)), 'sha256'), 'hex') = v_code_hash
     and lower(email) = lower(trim(p_email));

  delete from public.access_codes
   where encode(extensions.digest(upper(trim(code)), 'sha256'), 'hex') = v_code_hash
     and lower(assigned_email) = lower(trim(p_email));

  return true;
end;
$$;

revoke all on function public.occ_finalize_operator_access_code(text,text) from public, anon, authenticated;
grant execute on function public.occ_finalize_operator_access_code(text,text) to service_role;
