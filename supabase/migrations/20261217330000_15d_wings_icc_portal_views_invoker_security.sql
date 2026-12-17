-- Replace SECURITY DEFINER portal views with invoker-security views.
-- RLS and column grants on source tables become the effective access boundary.

-- The view consumers are authenticated ICC staff only.
revoke all on public.vw_architect_portal,public.vw_treasury_portal,public.vw_strategic_lead_portal from anon;
grant select on public.vw_architect_portal,public.vw_treasury_portal,public.vw_strategic_lead_portal to authenticated;

-- Grant only the source columns required by the three portal projections.
grant select (id,status,legs,departure_airport,destination_airport,client_name,client_email,
  payment_status,outstanding_balance,upfront_deposit,operator_quote,platform_fee,broker_id)
  on public.missions to authenticated;
grant select (mission_id,operator_id,status) on public.mission_assignments to authenticated;
grant select (mission_id,given_name,surname,passport_number) on public.passenger_manifest to authenticated;
grant select (mission_id,tail_number,status) on public.mission_heartbeats to authenticated;
grant select (mission_id,deposit_status,balance_status) on public.financial_accounts to authenticated;
grant select (mission_id,amount,type) on public.journal_entries to authenticated;
grant select (id,company_name,email) on public.brokers to authenticated;

-- Mission row access is limited to the Strategic Lead or the staff member's active
-- architect/treasury assignment. The portal views apply the same role-specific scope.
drop policy if exists icc_portal_mission_read_scope on public.missions;
create policy icc_portal_mission_read_scope
on public.missions for select to authenticated
using (
  public.is_strategic_lead()
  or exists (
    select 1 from public.mission_staff_assignments msa
    where msa.mission_id=missions.id
      and msa.staff_user_id=(select auth.uid())
      and msa.status='ACTIVE'
      and msa.assignment_type in ('ARCHITECT_LEAD','ARCHITECT_SUPPORT','TREASURY')
  )
);

drop policy if exists icc_portal_mission_assignment_read_scope on public.mission_assignments;
create policy icc_portal_mission_assignment_read_scope
on public.mission_assignments for select to authenticated
using (
  public.is_strategic_lead()
  or exists (
    select 1 from public.mission_staff_assignments msa
    where msa.mission_id=mission_assignments.mission_id
      and msa.staff_user_id=(select auth.uid())
      and msa.status='ACTIVE'
      and msa.assignment_type in ('ARCHITECT_LEAD','ARCHITECT_SUPPORT')
  )
);

drop policy if exists icc_portal_passenger_manifest_read_scope on public.passenger_manifest;
create policy icc_portal_passenger_manifest_read_scope
on public.passenger_manifest for select to authenticated
using (
  public.is_strategic_lead()
  or exists (
    select 1 from public.mission_staff_assignments msa
    where msa.mission_id=passenger_manifest.mission_id
      and msa.staff_user_id=(select auth.uid())
      and msa.status='ACTIVE'
      and msa.assignment_type in ('ARCHITECT_LEAD','ARCHITECT_SUPPORT')
  )
);

drop policy if exists icc_portal_heartbeat_read_scope on public.mission_heartbeats;
create policy icc_portal_heartbeat_read_scope
on public.mission_heartbeats for select to authenticated
using (
  public.is_strategic_lead()
  or exists (
    select 1 from public.mission_staff_assignments msa
    where msa.mission_id=mission_heartbeats.mission_id
      and msa.staff_user_id=(select auth.uid())
      and msa.status='ACTIVE'
      and msa.assignment_type in ('ARCHITECT_LEAD','ARCHITECT_SUPPORT')
  )
);

drop policy if exists icc_portal_financial_account_read_scope on public.financial_accounts;
create policy icc_portal_financial_account_read_scope
on public.financial_accounts for select to authenticated
using (
  public.is_strategic_lead()
  or exists (
    select 1 from public.mission_staff_assignments msa
    where msa.mission_id=financial_accounts.mission_id
      and msa.staff_user_id=(select auth.uid())
      and msa.status='ACTIVE'
      and msa.assignment_type='TREASURY'
  )
);

drop policy if exists icc_portal_journal_entry_read_scope on public.journal_entries;
create policy icc_portal_journal_entry_read_scope
on public.journal_entries for select to authenticated
using (
  public.is_strategic_lead()
  or exists (
    select 1 from public.mission_staff_assignments msa
    where msa.mission_id=journal_entries.mission_id
      and msa.staff_user_id=(select auth.uid())
      and msa.status='ACTIVE'
      and msa.assignment_type='TREASURY'
  )
);

drop policy if exists strategic_lead_read_all_broker_portal_fields on public.brokers;
create policy strategic_lead_read_all_broker_portal_fields
on public.brokers for select to authenticated
using (public.is_strategic_lead());

-- Remove the admin-table join from the architect view. Assignment type and active
-- authenticated staff assignment are the authoritative scope for this portal.
create or replace view public.vw_architect_portal as
select
  m.id as mission_id,
  m.status as mission_status,
  m.legs,
  m.departure_airport,
  m.destination_airport,
  ma.operator_id,
  ma.status as assignment_status,
  pm.given_name,
  pm.surname,
  pm.passport_number,
  mh.tail_number,
  mh.status as heartbeat_status
from public.missions m
left join public.mission_assignments ma on m.id=ma.mission_id
left join public.passenger_manifest pm on m.id=pm.mission_id
left join public.mission_heartbeats mh on m.id=mh.mission_id
where public.is_strategic_lead()
   or exists (
     select 1 from public.mission_staff_assignments msa
     where msa.mission_id=m.id
       and msa.staff_user_id=(select auth.uid())
       and msa.assignment_type in ('ARCHITECT_LEAD','ARCHITECT_SUPPORT')
       and msa.status='ACTIVE'
   );

create or replace view public.vw_treasury_portal as
select
  m.id as mission_id,
  m.client_name,
  m.client_email,
  m.payment_status,
  m.outstanding_balance,
  m.upfront_deposit,
  fa.deposit_status,
  fa.balance_status,
  je.amount as journal_amount,
  je.type as journal_type,
  pm.surname as passenger_surname
from public.missions m
left join public.financial_accounts fa on m.id=fa.mission_id
left join public.journal_entries je on m.id=je.mission_id
left join public.passenger_manifest pm on m.id=pm.mission_id
where public.is_strategic_lead()
   or exists (
     select 1 from public.mission_staff_assignments msa
     where msa.mission_id=m.id
       and msa.staff_user_id=(select auth.uid())
       and msa.assignment_type='TREASURY'
       and msa.status='ACTIVE'
   );

-- A strategic lead sees each broker alongside its own missions, not the previous
-- unconditional broker × mission Cartesian product.
create or replace view public.vw_strategic_lead_portal as
select
  b.id as broker_id,
  b.company_name,
  b.email as broker_email,
  m.id as mission_id,
  m.client_name,
  m.status as mission_status,
  m.operator_quote,
  m.platform_fee
from public.brokers b
full join public.missions m on m.broker_id=b.id
where public.is_strategic_lead();

alter view public.vw_architect_portal set (security_invoker=true);
alter view public.vw_treasury_portal set (security_invoker=true);
alter view public.vw_strategic_lead_portal set (security_invoker=true);
