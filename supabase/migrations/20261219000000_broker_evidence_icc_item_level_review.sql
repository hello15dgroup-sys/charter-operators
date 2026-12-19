-- Atomic, item-level ICC decisions for broker onboarding evidence.
-- A case is verified only after every received evidence item is individually approved.

create or replace function public.icc_decide_broker_evidence(
  p_case_id uuid,
  p_evidence_id uuid,
  p_decision text,
  p_note text,
  p_actor_id text
) returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_case public.identity_verification_cases%rowtype;
  v_evidence public.identity_verification_evidence%rowtype;
  v_pending_count integer;
  v_now timestamptz := now();
  v_case_status text;
  v_case_decision text;
  v_event_type text;
begin
  if coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Broker evidence review is server-only' using errcode='42501';
  end if;

  if upper(coalesce(p_decision,'')) not in ('APPROVE','REJECT')
     or length(trim(coalesce(p_note,''))) < 8
     or length(trim(coalesce(p_actor_id,''))) < 1 then
    raise exception 'A valid decision, reviewer note and actor are required' using errcode='22023';
  end if;

  select * into v_case
  from public.identity_verification_cases
  where id = p_case_id
    and broker_id is not null
    and purpose in ('BROKER_ONBOARDING','BROKER_TEAM_ONBOARDING','PERIODIC_REVERIFICATION','AUTHORISED_REPRESENTATIVE')
  for update;

  if not found then
    return jsonb_build_object('success',false,'error','BROKER_REVIEW_CASE_NOT_FOUND','http_status',404);
  end if;
  if v_case.status <> 'PENDING_REVIEW' then
    return jsonb_build_object('success',false,'error','BROKER_REVIEW_ALREADY_DECIDED','http_status',409);
  end if;

  select * into v_evidence
  from public.identity_verification_evidence
  where id = p_evidence_id and case_id = p_case_id
  for update;

  if not found then
    return jsonb_build_object('success',false,'error','BROKER_REVIEW_EVIDENCE_NOT_FOUND','http_status',404);
  end if;
  if v_evidence.evidence_status <> 'RECEIVED' then
    return jsonb_build_object('success',false,'error','BROKER_EVIDENCE_ALREADY_REVIEWED','http_status',409);
  end if;

  update public.identity_verification_evidence
  set evidence_status = case when upper(p_decision) = 'APPROVE' then 'VALIDATED' else 'REJECTED' end,
      metadata = coalesce(metadata,'{}'::jsonb) || jsonb_build_object(
        'manual_review', jsonb_build_object(
          'decision', upper(p_decision),
          'reviewer_note', trim(p_note),
          'reviewer_actor_id', p_actor_id,
          'reviewed_at', v_now
        )
      )
  where id = p_evidence_id and case_id = p_case_id;

  if upper(p_decision) = 'REJECT' then
    v_case_status := 'REJECTED';
    v_case_decision := 'FAIL';
    v_event_type := 'ICC_BROKER_EVIDENCE_ITEM_REJECTED';
  else
    select count(*) into v_pending_count
    from public.identity_verification_evidence
    where case_id = p_case_id and evidence_status <> 'VALIDATED';

    if v_pending_count = 0 then
      v_case_status := 'VERIFIED';
      v_case_decision := 'PASS';
      v_event_type := 'ICC_BROKER_EVIDENCE_CASE_VERIFIED';
    else
      v_case_status := 'PENDING_REVIEW';
      v_case_decision := 'REFER';
      v_event_type := 'ICC_BROKER_EVIDENCE_ITEM_APPROVED';
    end if;
  end if;

  update public.identity_verification_cases
  set status = v_case_status,
      decision = v_case_decision,
      decided_at = case when v_case_status in ('VERIFIED','REJECTED') then v_now else decided_at end,
      verified_at = case when v_case_status = 'VERIFIED' then v_now else null end,
      updated_at = v_now,
      updated_by_actor_type = 'ICC_COMPLIANCE',
      updated_by_actor_id = p_actor_id,
      normalized_result = coalesce(normalized_result,'{}'::jsonb) || jsonb_build_object(
        'manual_review_latest', jsonb_build_object(
          'evidence_id', p_evidence_id,
          'decision', upper(p_decision),
          'reviewer_note', trim(p_note),
          'reviewer_actor_id', p_actor_id,
          'reviewed_at', v_now,
          'case_status', v_case_status
        )
      )
  where id = p_case_id;

  insert into public.identity_verification_audit_events(
    case_id,event_type,actor_type,actor_id,previous_status,new_status,reason_code,evidence_reference,event_metadata
  ) values (
    p_case_id,v_event_type,'ICC_COMPLIANCE',p_actor_id,v_case.status,v_case_status,
    upper(p_decision),p_evidence_id::text,
    jsonb_build_object('reviewer_note',trim(p_note),'evidence_id',p_evidence_id,'evidence_sha256',v_evidence.content_sha256)
  );

  return jsonb_build_object(
    'success',true,
    'case_id',p_case_id,
    'evidence_id',p_evidence_id,
    'evidence_status',case when upper(p_decision) = 'APPROVE' then 'VALIDATED' else 'REJECTED' end,
    'status',v_case_status,
    'decision',v_case_decision,
    'case_complete',v_case_status in ('VERIFIED','REJECTED'),
    'reviewed_at',v_now
  );
end;
$function$;

revoke all on function public.icc_decide_broker_evidence(uuid,uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.icc_decide_broker_evidence(uuid,uuid,text,text,text) to service_role;
