-- Stablecoin destination asset codes (USDC / USDT) are 4 characters.
-- The referenced financial_assets row remains the source of truth.
alter table public.operator_payout_destinations
  drop constraint if exists operator_payout_destinations_currency_code_check;

alter table public.operator_payout_destinations
  add constraint operator_payout_destinations_currency_code_check
  check (currency_code ~ '^[A-Z]{3,5}$');
