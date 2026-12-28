create table if not exists public.operator_mission_push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  operator_id text not null references public.operators(operator_id) on delete cascade,
  auth_user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh_key text not null,
  auth_key text not null,
  user_agent text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  constraint operator_mission_push_endpoint_https check (endpoint like 'https://%'),
  constraint operator_mission_push_p256dh_nonempty check (length(p256dh_key) between 20 and 256),
  constraint operator_mission_push_auth_nonempty check (length(auth_key) between 12 and 128)
);

create index if not exists operator_mission_push_subscriptions_operator_active_idx
  on public.operator_mission_push_subscriptions(operator_id,is_active,last_seen_at desc);

alter table public.operator_mission_push_subscriptions enable row level security;
revoke all on public.operator_mission_push_subscriptions from public,anon,authenticated;
grant all on public.operator_mission_push_subscriptions to service_role;

create or replace function public.register_operator_mission_push_subscription(
  p_endpoint text,p_p256dh text,p_auth text,p_user_agent text default null
)
returns uuid language plpgsql security definer
set search_path to 'pg_catalog','public','auth','pg_temp'
as $$
declare v_uid uuid:=auth.uid(); v_operator_id text; v_id uuid;
begin
  if v_uid is null then raise exception 'AUTHENTICATION_REQUIRED'; end if;
  if p_endpoint !~ '^https://[^[:space:]]+$' or length(p_endpoint)>2048 then raise exception 'INVALID_PUSH_ENDPOINT'; end if;
  if length(coalesce(p_p256dh,'')) not between 20 and 256 then raise exception 'INVALID_PUSH_P256DH_KEY'; end if;
  if length(coalesce(p_auth,'')) not between 12 and 128 then raise exception 'INVALID_PUSH_AUTH_KEY'; end if;
  select o.operator_id into v_operator_id from public.operators o
    where o.auth_user_id=v_uid and o.is_active is true;
  if v_operator_id is null then raise exception 'ACTIVE_OPERATOR_ACCOUNT_REQUIRED'; end if;
  insert into public.operator_mission_push_subscriptions(
    operator_id,auth_user_id,endpoint,p256dh_key,auth_key,user_agent,is_active,last_seen_at,updated_at
  ) values (
    v_operator_id,v_uid,p_endpoint,p_p256dh,p_auth,left(coalesce(p_user_agent,''),500),true,now(),now()
  )
  on conflict(endpoint) do update set
    operator_id=excluded.operator_id,auth_user_id=excluded.auth_user_id,p256dh_key=excluded.p256dh_key,
    auth_key=excluded.auth_key,user_agent=excluded.user_agent,is_active=true,last_seen_at=now(),updated_at=now()
  where public.operator_mission_push_subscriptions.auth_user_id=excluded.auth_user_id
  returning id into v_id;
  if v_id is null then raise exception 'PUSH_ENDPOINT_ALREADY_BOUND_TO_ANOTHER_OPERATOR'; end if;
  return v_id;
end;
$$;

create or replace function public.revoke_operator_mission_push_subscription(p_endpoint text)
returns boolean language plpgsql security definer
set search_path to 'pg_catalog','public','auth','pg_temp'
as $$
declare v_uid uuid:=auth.uid(); v_count integer;
begin
  if v_uid is null then raise exception 'AUTHENTICATION_REQUIRED'; end if;
  update public.operator_mission_push_subscriptions set is_active=false,updated_at=now()
    where endpoint=p_endpoint and auth_user_id=v_uid;
  get diagnostics v_count=row_count;
  return v_count>0;
end;
$$;

revoke all on function public.register_operator_mission_push_subscription(text,text,text,text) from public,anon;
grant execute on function public.register_operator_mission_push_subscription(text,text,text,text) to authenticated;
revoke all on function public.revoke_operator_mission_push_subscription(text) from public,anon;
grant execute on function public.revoke_operator_mission_push_subscription(text) to authenticated;
