-- These OCC identity/state tables are server-owned. The browser must use the OCC API,
-- never direct PostgREST access. RLS remains enabled as defense in depth.
alter table public.operator_users enable row level security;
alter table public.organisations enable row level security;
alter table public.organisation_memberships enable row level security;
alter table public.occ_state_snapshots enable row level security;

revoke all on public.operator_users, public.organisations,
  public.organisation_memberships, public.occ_state_snapshots
  from public, anon, authenticated;
grant all on public.operator_users, public.organisations,
  public.organisation_memberships, public.occ_state_snapshots
  to service_role;
