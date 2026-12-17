alter table public.empty_leg_offers
  drop constraint if exists empty_leg_offers_payment_status_check;
alter table public.empty_leg_offers
  add constraint empty_leg_offers_payment_status_check
  check (payment_status in ('NOT_INITIATED','PENDING','EVIDENCE_RECEIVED','SETTLED','VERIFIED','FAILED','REFUNDED'));
