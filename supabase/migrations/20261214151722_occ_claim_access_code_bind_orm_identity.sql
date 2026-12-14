create or replace function public.occ_claim_access_code(
  p_code_hash text,
  p_user_id text,
  p_organisation_id text,
  p_email text,
  p_orm_operator_id uuid
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if nullif(trim(p_code_hash), '') is null
     or nullif(trim(p_user_id), '') is null
     or nullif(trim(p_organisation_id), '') is null
     or nullif(trim(p_email), '') is null
     or p_orm_operator_id is null then
    raise exception 'OCC_ORM_ACCESS_CODE_CLAIM_INPUT_INVALID';
  end if;

  if not exists (select 1 from public.operators where id = p_orm_operator_id) then
    raise exception 'ORM_OPERATOR_NOT_FOUND';
  end if;

  insert into public.occ_access_code_claims (
    code_hash, user_id, organisation_id, email, orm_operator_id
  ) values (
    p_code_hash, p_user_id, p_organisation_id, lower(trim(p_email)), p_orm_operator_id
  )
  on conflict (code_hash) do update
    set orm_operator_id = coalesce(public.occ_access_code_claims.orm_operator_id, excluded.orm_operator_id)
  where public.occ_access_code_claims.user_id = excluded.user_id
    and public.occ_access_code_claims.organisation_id = excluded.organisation_id
    and lower(public.occ_access_code_claims.email) = lower(excluded.email)
    and (
      public.occ_access_code_claims.orm_operator_id is null
      or public.occ_access_code_claims.orm_operator_id = excluded.orm_operator_id
    );

  return found;
end;
$$;

revoke all on function public.occ_claim_access_code(text,text,text,text,uuid) from public, anon, authenticated;
grant execute on function public.occ_claim_access_code(text,text,text,text,uuid) to service_role;
