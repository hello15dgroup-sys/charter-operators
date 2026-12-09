-- Preserve operator profile payload on atomic registration while preventing
-- completed/verified accounts from being reset on replay, and allow optional-email
-- rows in operator_access_codes during atomic claim.
create or replace function public.occ_complete_operator_registration(
  p_user jsonb,
  p_organisation jsonb,
  p_membership jsonb,
  p_email text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id text;
  v_org_id text;
  v_email text;
  v_claim public.occ_access_code_claims%rowtype;
  v_existing_membership public.organisation_memberships%rowtype;
  v_profile jsonb;
begin
  v_user_id := nullif(trim(p_user->>'id'), '');
  v_org_id := nullif(trim(p_organisation->>'id'), '');
  v_email := lower(trim(coalesce(p_email, '')));

  if v_user_id is null or v_org_id is null or v_email = ''
     or lower(trim(coalesce(p_user->>'email',''))) <> v_email
     or nullif(trim(p_user->>'password_hash'),'') is null
     or nullif(trim(p_user->>'full_name'),'') is null then
    raise exception 'Invalid operator registration identity payload';
  end if;

  select * into v_claim
    from public.occ_access_code_claims c
   where c.user_id = v_user_id
     and c.organisation_id = v_org_id
     and lower(c.email) = v_email
   order by c.claimed_at desc
   limit 1
   for update;

  if not found then
    raise exception 'A matching invitation claim is required to complete registration';
  end if;

  v_profile := coalesce(
    nullif(p_user->'payload', '{}'::jsonb),
    jsonb_strip_nulls(jsonb_build_object(
      'first_name', p_user->>'first_name',
      'last_name', p_user->>'last_name',
      'phone', p_user->>'phone',
      'onboarding_email', p_user->>'onboarding_email',
      'auth_source', p_user->>'auth_source',
      'password_configured', coalesce((p_user->>'password_configured')::boolean, true),
      'created_at', p_user->>'created_at'
    ))
  );

  insert into public.organisations (
    id, uuid, legal_name, trading_name, registration_number,
    incorporation_country, business_email, aoc_number, standing,
    closure_status, payload, updated_at
  ) values (
    v_org_id,
    coalesce(nullif(p_organisation->>'uuid','')::uuid, gen_random_uuid()),
    coalesce(nullif(trim(p_organisation->>'legal_name'),''), 'Pending legal entity details'),
    nullif(trim(p_organisation->>'trading_name'),''),
    coalesce(nullif(trim(p_organisation->>'registration_number'),''), 'PENDING-' || v_org_id),
    coalesce(nullif(trim(p_organisation->>'incorporation_country'),''), 'PENDING'),
    v_email,
    nullif(trim(p_organisation->>'aoc_number'),''),
    'ONBOARDING',
    'NONE',
    p_organisation,
    now()
  )
  on conflict (id) do update set
    legal_name = excluded.legal_name,
    trading_name = excluded.trading_name,
    registration_number = excluded.registration_number,
    incorporation_country = excluded.incorporation_country,
    business_email = excluded.business_email,
    aoc_number = excluded.aoc_number,
    payload = excluded.payload,
    updated_at = now();

  insert into public.operator_users (
    id, email, full_name, password_hash, email_verified, mfa_enabled,
    is_platform_admin, account_status, payload, created_at
  ) values (
    v_user_id, v_email, trim(p_user->>'full_name'), p_user->>'password_hash',
    false, false, false, 'EMAIL_VERIFICATION_PENDING',
    coalesce(v_profile, '{}'::jsonb), now()
  )
  on conflict (id) do update set
    full_name = excluded.full_name,
    password_hash = excluded.password_hash,
    payload = excluded.payload
  where lower(public.operator_users.email) = v_email
    and public.operator_users.email_verified = false
    and public.operator_users.account_status = 'EMAIL_VERIFICATION_PENDING';

  if not found then
    raise exception 'Operator identity is already completed or bound to another email address';
  end if;

  insert into public.occ_auth_credentials (
    user_id, password_hash, email_verified_at, mfa_enabled, updated_at
  ) values (
    v_user_id, p_user->>'password_hash', null, false, now()
  )
  on conflict (user_id) do update set
    password_hash = excluded.password_hash,
    updated_at = now();

  select * into v_existing_membership
    from public.organisation_memberships m
   where m.user_id = v_user_id
     and m.organisation_id = v_org_id
   limit 1
   for update;

  if found then
    if v_existing_membership.status <> 'ACTIVE'
       or v_existing_membership.role <> 'ORG_OWNER' then
      raise exception 'Existing operator membership is not an active owner membership';
    end if;
  else
    insert into public.organisation_memberships (
      id, user_id, organisation_id, role, status, created_at
    ) values (
      coalesce(nullif(trim(p_membership->>'id'), ''), 'mem_' || replace(gen_random_uuid()::text, '-', '')::text),
      v_user_id, v_org_id, 'ORG_OWNER', 'ACTIVE', now()
    );
  end if;

  return true;
end;
$function$;

revoke all on function public.occ_complete_operator_registration(jsonb,jsonb,jsonb,text) from public, anon, authenticated;
grant execute on function public.occ_complete_operator_registration(jsonb,jsonb,jsonb,text) to service_role;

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
     and (email is null or trim(email) = '' or lower(email) = lower(p_email))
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
