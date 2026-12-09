-- Consume the one-time email token and activate the account in the same transaction.
create or replace function public.occ_consume_email_verification_token(
  p_token_hash text,
  p_email text default ''
)
returns table(user_id text, metadata jsonb)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_token public.occ_auth_tokens%rowtype;
  v_email text;
  v_updated integer;
begin
  select * into v_token
    from public.occ_auth_tokens t
   where t.token_hash = p_token_hash
     and t.purpose = 'EMAIL_VERIFY'
     and t.consumed_at is null
     and t.expires_at > now()
     and t.failed_attempts < 10
   for update;

  if not found then
    return;
  end if;

  v_email := lower(trim(coalesce(v_token.metadata->>'email','')));
  if v_email = '' or (trim(coalesce(p_email,'')) <> '' and v_email <> lower(trim(p_email))) then
    return;
  end if;

  update public.occ_auth_tokens
     set consumed_at = now()
   where id = v_token.id;

  update public.operator_users
     set email_verified = true,
         account_status = 'ACTIVE'
   where id = v_token.user_id
     and lower(email) = v_email
     and account_status in ('EMAIL_VERIFICATION_PENDING', 'ACTIVE');
  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    raise exception 'Operator account cannot transition to verified state';
  end if;

  update public.occ_auth_credentials
     set email_verified_at = coalesce(email_verified_at, now()),
         updated_at = now()
   where user_id = v_token.user_id;
  if not found then
    raise exception 'OCC authentication credential record is missing';
  end if;

  return query select v_token.user_id, v_token.metadata;
end;
$function$;

revoke all on function public.occ_consume_email_verification_token(text,text) from public, anon, authenticated;
grant execute on function public.occ_consume_email_verification_token(text,text) to service_role;
