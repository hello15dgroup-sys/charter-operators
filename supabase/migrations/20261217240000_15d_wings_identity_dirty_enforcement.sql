-- Identity evidence mutations invalidate any prior Mission Integrity assessment.
drop trigger if exists trg_integrity_dirty_identity_subjects on public.identity_subjects;
create trigger trg_integrity_dirty_identity_subjects after insert or update or delete on public.identity_subjects
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_links on public.identity_subject_links;
create trigger trg_integrity_dirty_identity_links after insert or update or delete on public.identity_subject_links
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_identifiers on public.identity_subject_identifiers;
create trigger trg_integrity_dirty_identity_identifiers after insert or update or delete on public.identity_subject_identifiers
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_checks on public.identity_verification_checks;
create trigger trg_integrity_dirty_identity_checks after insert or update or delete on public.identity_verification_checks
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_evidence on public.identity_verification_evidence;
create trigger trg_integrity_dirty_identity_evidence after insert or update or delete on public.identity_verification_evidence
for each row execute function private.mark_mission_integrity_dirty();
drop trigger if exists trg_integrity_dirty_identity_provider_events on public.identity_verification_provider_events;
create trigger trg_integrity_dirty_identity_provider_events after insert or update or delete on public.identity_verification_provider_events
for each row execute function private.mark_mission_integrity_dirty();
