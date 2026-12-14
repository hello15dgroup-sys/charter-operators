create or replace function public.refresh_mission_primary_operator_quote(p_mission_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_quote_id uuid;
  v_operator_id text;
  v_priority_rank integer;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED';
  end if;

  if not exists (select 1 from public.missions where id = p_mission_id) then
    return jsonb_build_object('success', false, 'error', 'MISSION_NOT_FOUND');
  end if;

  if public.mission_is_orm_ready(p_mission_id) is not true then
    return jsonb_build_object('success', false, 'error', 'MISSION_NOT_ORM_READY');
  end if;

  select q.id, q.operator_id, c.priority_rank
    into v_quote_id, v_operator_id, v_priority_rank
  from public.get_orm_candidates(p_mission_id) c
  join public.operator_quotes q
    on q.mission_id = c.mission_id
   and q.operator_id = c.operator_code
  where q.quote_amount > 0
    and q.status in ('SUBMITTED','ACTIVE')
    and (q.valid_until is null or q.valid_until > now())
    and (q.tta_expires_at is null or q.tta_expires_at > now())
  order by c.priority_rank asc, q.created_at asc
  limit 1;

  update public.operator_quotes
     set is_selected = false,
         status = case when status = 'ACTIVE' then 'SUBMITTED' else status end,
         updated_at = now()
   where mission_id = p_mission_id
     and is_selected is true;

  if v_quote_id is null then
    return jsonb_build_object('success', true, 'selected', false, 'reason', 'NO_ORM_ELIGIBLE_QUOTE');
  end if;

  update public.operator_quotes
     set is_selected = true,
         status = 'ACTIVE',
         selection_rank = v_priority_rank,
         updated_at = now()
   where id = v_quote_id;

  return jsonb_build_object(
    'success', true,
    'selected', true,
    'quote_id', v_quote_id,
    'operator_id', v_operator_id,
    'selection_rank', v_priority_rank
  );
end;
$$;

revoke all on function public.refresh_mission_primary_operator_quote(text) from public, anon, authenticated;
grant execute on function public.refresh_mission_primary_operator_quote(text) to service_role;
