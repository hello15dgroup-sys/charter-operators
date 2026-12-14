-- Link each OCC organisation to one canonical ORM operator identity.
-- Identity association is created by ICC when issuing an OCC invitation and is
-- carried through the single-use claim into atomic organisation registration.

alter table public.organisations
  add column if not exists orm_operator_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'organisations_orm_operator_id_fkey'
      and conrelid = 'public.organisations'::regclass
  ) then
    alter table public.organisations
      add constraint organisations_orm_operator_id_fkey
      foreign key (orm_operator_id) references public.operators(id)
      on delete restrict;
  end if;
end $$;

create unique index if not exists organisations_orm_operator_id_uidx
  on public.organisations (orm_operator_id)
  where orm_operator_id is not null;

-- Safe legacy backfill: require both exact legal-name and exact contact-email
-- matches, a single ORM match, and no existing organisation link.
update public.organisations o
   set orm_operator_id = op.id,
       payload = jsonb_set(coalesce(o.payload, '{}'::jsonb), '{orm_operator_id}', to_jsonb(op.id), true),
       updated_at = now()
  from public.operators op
 where o.orm_operator_id is null
   and lower(trim(o.legal_name)) = lower(trim(op.company_name))
   and lower(trim(o.business_email)) = lower(trim(op.contact_email))
   and (select count(*) from public.operators op2
         where lower(trim(op2.company_name)) = lower(trim(o.legal_name))
           and lower(trim(op2.contact_email)) = lower(trim(o.business_email))) = 1
   and not exists (select 1 from public.organisations other_org
                    where other_org.orm_operator_id = op.id and other_org.id <> o.id);

-- Append-only audit trail for identity associations.
create table if not exists public.occ_orm_identity_link_events (
  id uuid primary key default gen_random_uuid(),
  organisation_id text not null references public.organisations(id) on delete restrict,
  orm_operator_id uuid not null references public.operators(id) on delete restrict,
  event_type text not null default 'IDENTITY_LINKED' check (event_type = 'IDENTITY_LINKED'),
  source text not null check (source in ('OCC_ACCESS_CODE_REGISTRATION','ICC_MANUAL_LINK')),
  actor_user_id text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (organisation_id, orm_operator_id, source)
);

alter table public.occ_orm_identity_link_events enable row level security;
revoke all on public.occ_orm_identity_link_events from public, anon, authenticated;
grant select, insert on public.occ_orm_identity_link_events to service_role;

create or replace function public.reject_occ_orm_identity_link_event_mutation()
returns trigger
language plpgsql
set search_path to 'pg_catalog'
as $function$
begin
  raise exception 'OCC ORM identity link events are append-only';
end;
$function$;

drop trigger if exists occ_orm_identity_link_events_append_only on public.occ_orm_identity_link_events;
create trigger occ_orm_identity_link_events_append_only
before update or delete on public.occ_orm_identity_link_events
for each row execute function public.reject_occ_orm_identity_link_event_mutation();

revoke all on function public.reject_occ_orm_identity_link_event_mutation() from public, anon, authenticated, service_role;

alter table public.operator_access_codes
  add column if not exists orm_operator_id uuid,
  add column if not exists expires_at timestamptz,
  add column if not exists status text not null default 'ISSUED',
  add column if not exists occ_organisation_id text;

update public.operator_access_codes
set status = case when redeemed_at is not null then 'REDEEMED' else 'ISSUED' end
where status is null
   or (redeemed_at is not null and status <> 'REDEEMED');

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'operator_access_codes_orm_operator_id_fkey'
      and conrelid = 'public.operator_access_codes'::regclass
  ) then
    alter table public.operator_access_codes
      add constraint operator_access_codes_orm_operator_id_fkey
      foreign key (orm_operator_id) references public.operators(id)
      on delete restrict;
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'operator_access_codes_status_check'
      and conrelid = 'public.operator_access_codes'::regclass
  ) then
    alter table public.operator_access_codes
      add constraint operator_access_codes_status_check
      check (status in ('ISSUED','REDEEMED','EXPIRED','REVOKED'));
  end if;
end $$;

create unique index if not exists operator_access_codes_access_code_uidx
  on public.operator_access_codes (upper(access_code));

-- Bind legacy invitations only where both company name and contact email match
-- exactly one existing ORM record. Ambiguous/mismatched rows remain unassigned.
update public.operator_access_codes c
   set orm_operator_id = op.id
  from public.operators op
 where c.orm_operator_id is null
   and lower(trim(c.company_name)) = lower(trim(op.company_name))
   and lower(trim(c.email)) = lower(trim(op.contact_email))
   and (select count(*) from public.operators op2
         where lower(trim(op2.company_name)) = lower(trim(c.company_name))
           and lower(trim(op2.contact_email)) = lower(trim(c.email))) = 1
   and not exists (select 1 from public.organisations org
                    where org.orm_operator_id = op.id);

alter table public.occ_access_code_claims
  add column if not exists orm_operator_id uuid;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'occ_access_code_claims_orm_operator_id_fkey'
      and conrelid = 'public.occ_access_code_claims'::regclass
  ) then
    alter table public.occ_access_code_claims
      add constraint occ_access_code_claims_orm_operator_id_fkey
      foreign key (orm_operator_id) references public.operators(id)
      on delete restrict;
  end if;
end $$;

-- The claim operation locks the issued invitation, captures its assigned ORM
-- identity, and reserves the OCC organisation ID in the same transaction.
create or replace function public.occ_claim_operator_access_code(
  p_code_hash text,
  p_code text,
  p_user_id text,
  p_organisation_id text,
  p_email text
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_orm_operator_id uuid;
begin
  select c.orm_operator_id
    into v_orm_operator_id
    from public.operator_access_codes c
   where upper(c.access_code) = upper(trim(p_code))
     and lower(c.email) = lower(trim(p_email))
     and c.redeemed_at is null
     and c.status = 'ISSUED'
     and (c.expires_at is null or c.expires_at > now())
   for update;

  if v_orm_operator_id is null then
    return false;
  end if;

  insert into public.occ_access_code_claims (
    code_hash, user_id, organisation_id, email, orm_operator_id
  ) values (
    p_code_hash, p_user_id, p_organisation_id, lower(trim(p_email)), v_orm_operator_id
  )
  on conflict (code_hash) do nothing;

  if not found then
    return false;
  end if;

  update public.operator_access_codes
     set redeemed_at = now(),
         status = 'REDEEMED',
         occ_organisation_id = p_organisation_id
   where upper(access_code) = upper(trim(p_code))
     and lower(email) = lower(trim(p_email))
     and redeemed_at is null;

  if not found then
    delete from public.occ_access_code_claims
     where code_hash = p_code_hash;
    return false;
  end if;

  return true;
end;
$function$;

-- Organisation registration must consume exactly the ORM identity bound to
-- the claimed invitation. It cannot choose or overwrite another operator.
create or replace function public.occ_complete_operator_registration(
  p_user jsonb,
  p_organisation jsonb,
  p_membership jsonb,
  p_email text
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_user_id text;
  v_org_id text;
  v_email text;
  v_claim public.occ_access_code_claims%rowtype;
  v_existing_membership public.organisation_memberships%rowtype;
  v_requested_orm_operator_id uuid;
begin
  v_user_id := nullif(trim(p_user->>'id'), '');
  v_org_id := nullif(trim(p_organisation->>'id'), '');
  v_email := lower(trim(coalesce(p_email, '')));
  v_requested_orm_operator_id := nullif(trim(p_organisation->>'orm_operator_id'), '')::uuid;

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

  if v_claim.orm_operator_id is null
     or v_requested_orm_operator_id is distinct from v_claim.orm_operator_id then
    raise exception 'ORM_OPERATOR_LINK_MISMATCH: invitation is not bound to the requested ORM operator';
  end if;

  if exists (
    select 1 from public.organisations o
     where o.orm_operator_id = v_claim.orm_operator_id
       and o.id <> v_org_id
  ) then
    raise exception 'ORM_OPERATOR_ALREADY_LINKED: this ORM operator is already linked to another OCC organisation';
  end if;

  insert into public.organisations (
    id, uuid, legal_name, trading_name, registration_number,
    incorporation_country, business_email, aoc_number, standing,
    closure_status, payload, orm_operator_id, updated_at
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
    v_claim.orm_operator_id,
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
    orm_operator_id = excluded.orm_operator_id,
    updated_at = now()
  where public.organisations.orm_operator_id is null
     or public.organisations.orm_operator_id = excluded.orm_operator_id;

  if not found then
    raise exception 'OCC organisation already exists with a different ORM operator link';
  end if;

  insert into public.operator_users (
    id, email, full_name, password_hash, email_verified, mfa_enabled,
    is_platform_admin, account_status, payload, created_at
  ) values (
    v_user_id, v_email, trim(p_user->>'full_name'), p_user->>'password_hash',
    false, false, false, 'EMAIL_VERIFICATION_PENDING',
    jsonb_strip_nulls(jsonb_build_object(
      'first_name', p_user->>'first_name',
      'last_name', p_user->>'last_name',
      'phone', p_user->>'phone',
      'onboarding_email', p_user->>'onboarding_email',
      'auth_source', p_user->>'auth_source',
      'password_configured', coalesce((p_user->>'password_configured')::boolean, true),
      'created_at', p_user->>'created_at'
    )),
    now()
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

  insert into public.occ_orm_identity_link_events (
    organisation_id, orm_operator_id, source, actor_user_id, details
  ) values (
    p_organisation_id, v_orm_operator_id, 'OCC_ACCESS_CODE_REGISTRATION', p_user_id,
    jsonb_build_object('email', lower(trim(p_email)))
  ) on conflict (organisation_id, orm_operator_id, source) do nothing;

  return true;
end;
$function$;

create or replace function public.occ_link_existing_organisation_to_orm_operator(
  p_organisation_id text,
  p_orm_operator_id uuid,
  p_actor_user_id text
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_current_operator_id uuid;
begin
  if nullif(trim(p_organisation_id), '') is null
     or nullif(trim(p_actor_user_id), '') is null
     or p_orm_operator_id is null then
    raise exception 'OCC_ORM_LINK_INPUT_INVALID';
  end if;

  perform 1 from public.operators where id = p_orm_operator_id;
  if not found then raise exception 'ORM_OPERATOR_NOT_FOUND'; end if;

  select orm_operator_id into v_current_operator_id
    from public.organisations
   where id = p_organisation_id
   for update;
  if not found then raise exception 'OCC_ORGANISATION_NOT_FOUND'; end if;

  if v_current_operator_id is not null and v_current_operator_id <> p_orm_operator_id then
    raise exception 'OCC_ORGANISATION_ALREADY_LINKED';
  end if;

  if exists (
    select 1 from public.organisations
     where orm_operator_id = p_orm_operator_id
       and id <> p_organisation_id
  ) then
    raise exception 'ORM_OPERATOR_ALREADY_LINKED';
  end if;

  update public.organisations
     set orm_operator_id = p_orm_operator_id,
         payload = jsonb_set(coalesce(payload, '{}'::jsonb), '{orm_operator_id}', to_jsonb(p_orm_operator_id), true),
         updated_at = now()
   where id = p_organisation_id;

  insert into public.occ_orm_identity_link_events (
    organisation_id, orm_operator_id, source, actor_user_id
  ) values (
    p_organisation_id, p_orm_operator_id, 'ICC_MANUAL_LINK', p_actor_user_id
  ) on conflict (organisation_id, orm_operator_id, source) do nothing;

  return true;
end;
$function$;

revoke all on function public.occ_link_existing_organisation_to_orm_operator(text,uuid,text) from public, anon, authenticated;
grant execute on function public.occ_link_existing_organisation_to_orm_operator(text,uuid,text) to service_role;

revoke all on function public.occ_claim_operator_access_code(text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.occ_claim_operator_access_code(text,text,text,text,text) to service_role;
revoke all on function public.occ_complete_operator_registration(jsonb,jsonb,jsonb,text) from public, anon, authenticated;
grant execute on function public.occ_complete_operator_registration(jsonb,jsonb,jsonb,text) to service_role;
