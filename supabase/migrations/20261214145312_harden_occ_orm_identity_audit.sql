revoke all on table public.occ_orm_identity_link_events from public, anon, authenticated, service_role;
grant select, insert on table public.occ_orm_identity_link_events to service_role;

revoke all on function public.reject_occ_orm_identity_link_event_mutation() from public, anon, authenticated, service_role;
