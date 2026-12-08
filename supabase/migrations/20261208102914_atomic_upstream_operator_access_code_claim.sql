create or replace function public.occ_claim_operator_access_code(
  p_code_hash text,
  p_code text,
  p_user_id text,
  p_organisation_id text,
  p_email text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.occ_access_code_claims(code_hash,user_id,organisation_id,email)
  values (p_code_hash,p_user_id,p_organisation_id,lower(p_email))
  on conflict (code_hash) do nothing;
  if not found then
    return false;
  end if;

  update public.operator_access_codes
     set redeemed_at = now()
   where upper(access_code) = upper(p_code)
     and lower(email) = lower(p_email)
     and redeemed_at is null;

  if not found then
    delete from public.occ_access_code_claims
     where code_hash = p_code_hash;
    return false;
  end if;
  return true;
end;
$$;
revoke all on function public.occ_claim_operator_access_code(text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.occ_claim_operator_access_code(text,text,text,text,text) to service_role;
