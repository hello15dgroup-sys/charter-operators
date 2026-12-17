-- Add explicit mission party capacity for beneficial owners and directors where declared.
alter table public.mission_party_roles drop constraint if exists mission_party_roles_party_role_check;
alter table public.mission_party_roles add constraint mission_party_roles_party_role_check
  check (party_role in ('BROKER','PRINCIPAL','PASSENGER','AUTHORISED_REPRESENTATIVE','PAYER',
    'REFUND_BENEFICIARY','OPERATOR_CONTACT','BENEFICIAL_OWNER'));
