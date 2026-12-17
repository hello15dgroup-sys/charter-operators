CREATE OR REPLACE FUNCTION public.try_qualify_broker_operator_attribution_trigger()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
declare
  v_operator_uuid uuid;
  v_operator_code text;
  v_aircraft_id uuid;
  v_doc_event_id uuid;
  v_maintenance_record_id uuid;
  v_operator_row record;
begin
  if tg_table_name = 'operators' then
    v_operator_uuid := case when tg_op = 'DELETE' then old.id else new.id end;
    perform public.qualify_broker_operator_attribution(v_operator_uuid);

  elsif tg_table_name = 'operator_documents' then
    v_operator_code := case when tg_op = 'DELETE' then old.operator_id else new.operator_id end;
    select id into v_operator_uuid from public.operators where id::text = v_operator_code;
    if v_operator_uuid is not null then perform public.qualify_broker_operator_attribution(v_operator_uuid); end if;

  elsif tg_table_name = 'document_intelligence_events' then
    v_doc_event_id := case when tg_op = 'DELETE' then old.id else new.id end;
    for v_operator_row in
      select distinct o.id from public.operator_documents od
      join public.operators o on o.id::text = od.operator_id
      where od.document_event_id = v_doc_event_id
    loop perform public.qualify_broker_operator_attribution(v_operator_row.id); end loop;

  elsif tg_table_name = 'orm_document_requirements' then
    for v_operator_row in select id from public.operators
    loop perform public.qualify_broker_operator_attribution(v_operator_row.id); end loop;

  elsif tg_table_name = 'operator_base_locations' then
    v_operator_uuid := case when tg_op = 'DELETE' then old.operator_id else new.operator_id end;
    if v_operator_uuid is not null then perform public.qualify_broker_operator_attribution(v_operator_uuid); end if;

  elsif tg_table_name = 'operator_aircraft_authorizations' then
    v_operator_code := case when tg_op = 'DELETE' then old.operator_id else new.operator_id end;
    select id into v_operator_uuid from public.operators where operator_id = v_operator_code;
    if v_operator_uuid is not null then perform public.qualify_broker_operator_attribution(v_operator_uuid); end if;

  elsif tg_table_name = 'fleet_aircraft' then
    v_aircraft_id := case when tg_op = 'DELETE' then old.id else new.id end;
    for v_operator_row in
      select distinct o.id from public.operator_aircraft_authorizations oa
      join public.operators o on o.operator_id = oa.operator_id
      where oa.aircraft_id = v_aircraft_id
    loop perform public.qualify_broker_operator_attribution(v_operator_row.id); end loop;

  elsif tg_table_name in ('aircraft_maintenance_status', 'aircraft_maintenance_records') then
    v_aircraft_id := case when tg_op = 'DELETE' then old.aircraft_id else new.aircraft_id end;
    for v_operator_row in
      select distinct o.id from public.operator_aircraft_authorizations oa
      join public.operators o on o.operator_id = oa.operator_id
      where oa.aircraft_id = v_aircraft_id
    loop perform public.qualify_broker_operator_attribution(v_operator_row.id); end loop;

  elsif tg_table_name = 'aircraft_maintenance_evidence' then
    v_maintenance_record_id := case when tg_op = 'DELETE' then old.maintenance_record_id else new.maintenance_record_id end;
    for v_operator_row in
      select distinct o.id from public.aircraft_maintenance_records mr
      join public.operator_aircraft_authorizations oa on oa.aircraft_id = mr.aircraft_id
      join public.operators o on o.operator_id = oa.operator_id
      where mr.id = v_maintenance_record_id
    loop perform public.qualify_broker_operator_attribution(v_operator_row.id); end loop;

  elsif tg_table_name = 'operator_sle_acceptances' then
    v_operator_uuid := case when tg_op = 'DELETE' then old.operator_id else new.operator_id end;
    if v_operator_uuid is not null then perform public.qualify_broker_operator_attribution(v_operator_uuid); end if;
  end if;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$function$;
DROP TRIGGER IF EXISTS trg_operator_sle_broker_attribution_qualification ON public.operator_sle_acceptances;
CREATE TRIGGER trg_operator_sle_broker_attribution_qualification
AFTER INSERT ON public.operator_sle_acceptances
FOR EACH ROW EXECUTE FUNCTION public.try_qualify_broker_operator_attribution_trigger();