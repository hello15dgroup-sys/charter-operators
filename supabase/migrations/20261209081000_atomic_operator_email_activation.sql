-- Email ownership confirmation is a distinct, durable account-state transition.
create or replace function public.occ_activate_operator_email(p_user_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_updated integer;
begin
  update public.operator_users
     set email_verified = true,
         account_status = 'ACTIVE'
   where id = p_user_id
     and account_status in ('EMAIL_VERIFICATION_PENDING', 'ACTIVE');
  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    return false;
  end if;

  update public.occ_auth_credentials
     set email_verified_at = coalesce(email_verified_at, now()),
         updated_at = now()
   where user_id = p_user_id;
  if not found then
    raise exception 'OCC authentication credential record is missing';
  end if;
  return true;
end;
$function$;

revoke all on function public.occ_activate_operator_email(text) from public, anon, authenticated;
grant execute on function public.occ_activate_operator_email(text) to service_role;
