-- Identity records are global; invalidate every mission currently linked to the affected subject/case.
create or replace function private.mark_identity_mission_integrity_dirty()
returns trigger language plpgsql set search_path=''
as $function$
declare
  v_new jsonb;
  v_old jsonb;
  v_subject_id uuid;
  v_case_id uuid;
begin
  if tg_op='DELETE' then v_old:=to_jsonb(old);
  else
    v_new:=to_jsonb(new);
    if tg_op='UPDATE' then v_old:=to_jsonb(old); end if;
  end if;

  if tg_table_name in ('identity_subjects','identity_subject_links','identity_subject_identifiers') then
    v_subject_id:=case when tg_table_name='identity_subjects'
      then coalesce((v_new->>'id')::uuid,(v_old->>'id')::uuid)
      else coalesce((v_new->>'subject_id')::uuid,(v_old->>'subject_id')::uuid) end;
    update public.mission_integrity_assessments a
    set assessment_dirty=true,updated_at=now()
    where a.mission_id in (select distinct p.mission_id from public.mission_party_roles p where p.subject_id=v_subject_id);
  else
    v_case_id:=coalesce((v_new->>'case_id')::uuid,(v_old->>'case_id')::uuid);
    update public.mission_integrity_assessments a
    set assessment_dirty=true,updated_at=now()
    where a.mission_id in (select distinct c.mission_id from public.identity_verification_cases c where c.id=v_case_id);
  end if;

  if tg_op='DELETE' then return old; end if;
  return new;
end;
$function$;

drop trigger if exists trg_integrity_dirty_identity_subjects on public.identity_subjects;
create trigger trg_integrity_dirty_identity_subjects after insert or update or delete on public.identity_subjects
for each row execute function private.mark_identity_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_links on public.identity_subject_links;
create trigger trg_integrity_dirty_identity_links after insert or update or delete on public.identity_subject_links
for each row execute function private.mark_identity_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_identifiers on public.identity_subject_identifiers;
create trigger trg_integrity_dirty_identity_identifiers after insert or update or delete on public.identity_subject_identifiers
for each row execute function private.mark_identity_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_checks on public.identity_verification_checks;
create trigger trg_integrity_dirty_identity_checks after insert or update or delete on public.identity_verification_checks
for each row execute function private.mark_identity_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_evidence on public.identity_verification_evidence;
create trigger trg_integrity_dirty_identity_evidence after insert or update or delete on public.identity_verification_evidence
for each row execute function private.mark_identity_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_provider_events on public.identity_verification_provider_events;
create trigger trg_integrity_dirty_identity_provider_events after insert or update or delete on public.identity_verification_provider_events
for each row execute function private.mark_identity_mission_integrity_dirty();
