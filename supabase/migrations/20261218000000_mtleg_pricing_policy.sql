-- MTLEG pricing policy v1: USD 600 net floor or 12% of operator net, whichever is greater.
-- Tax and processor rates are transaction inputs and are snapshotted per offer.
alter table public.empty_leg_inventory
  add column if not exists pricing_policy_version text,
  add column if not exists pricing_snapshot jsonb;

alter table public.empty_leg_offers
  add column if not exists pricing_policy_version text,
  add column if not exists pricing_snapshot jsonb,
  add column if not exists vat_amount numeric(18,2) not null default 0,
  add column if not exists payment_processing_amount numeric(18,2) not null default 0;

alter table public.empty_leg_offers
  drop constraint if exists empty_leg_offers_pricing_deductions_nonnegative;

alter table public.empty_leg_offers
  add constraint empty_leg_offers_pricing_deductions_nonnegative
  check (vat_amount >= 0 and payment_processing_amount >= 0);

comment on column public.empty_leg_inventory.pricing_policy_version is
  'Version of the MTLEG operator-net to customer-price policy applied to this inventory record.';
comment on column public.empty_leg_inventory.pricing_snapshot is
  'Immutable JSON snapshot of the MTLEG pricing calculation used for publication; includes FX and policy inputs.';
comment on column public.empty_leg_offers.pricing_policy_version is
  'Version of the MTLEG pricing policy locked when this formal offer was issued.';
comment on column public.empty_leg_offers.pricing_snapshot is
  'Immutable JSON snapshot containing operator net, USD FX rate, 15D fee, VAT, payment processing, total and calculation timestamp.';
comment on column public.empty_leg_offers.vat_amount is
  'VAT/tax amount calculated on the 15D platform fee, in offer currency.';
comment on column public.empty_leg_offers.payment_processing_amount is
  'Payment processing amount grossed up on the total customer charge, in offer currency.';

create or replace function public.mtleg_calculate_pricing(
  p_operator_net_amount numeric,
  p_currency_code text,
  p_usd_per_currency_unit numeric,
  p_vat_rate numeric,
  p_processing_rate numeric
) returns jsonb
language plpgsql
immutable
set search_path = ''
as $function$
declare
  v_currency text := upper(trim(coalesce(p_currency_code, '')));
  v_operator_net numeric(18,2);
  v_floor numeric(18,2);
  v_percentage_fee numeric(18,2);
  v_fee numeric(18,2);
  v_rule text;
  v_vat numeric(18,2);
  v_subtotal numeric(18,2);
  v_total numeric(18,2);
  v_processing numeric(18,2);
  v_retained numeric(18,2);
  v_operator_usd numeric(18,2);
  v_attempt integer := 0;
begin
  if p_operator_net_amount is null or p_operator_net_amount <= 0 then
    raise exception 'Operator net amount must be greater than zero' using errcode='22023';
  end if;
  if v_currency !~ '^[A-Z]{3}$' then
    raise exception 'A valid ISO 4217 currency code is required' using errcode='22023';
  end if;
  if p_usd_per_currency_unit is null or p_usd_per_currency_unit <= 0 then
    raise exception 'A positive USD FX snapshot is required' using errcode='22023';
  end if;
  if v_currency = 'USD' and p_usd_per_currency_unit <> 1 then
    raise exception 'USD FX rate must equal 1' using errcode='22023';
  end if;
  if p_vat_rate is null or p_vat_rate < 0 or p_vat_rate > 1 then
    raise exception 'VAT rate must be between 0 and 1' using errcode='22023';
  end if;
  if p_processing_rate is null or p_processing_rate < 0 or p_processing_rate >= 1 then
    raise exception 'Processing rate must be at least 0 and less than 1' using errcode='22023';
  end if;

  v_operator_net := round(p_operator_net_amount, 2);
  v_operator_usd := round(v_operator_net * p_usd_per_currency_unit, 2);
  v_floor := round(600 / p_usd_per_currency_unit, 2);
  v_percentage_fee := round(v_operator_net * 0.12, 2);
  v_fee := greatest(v_floor, v_percentage_fee);
  v_rule := case when v_floor >= v_percentage_fee then 'USD_FLOOR' else 'PERCENTAGE' end;
  v_vat := round(v_fee * p_vat_rate, 2);
  v_subtotal := round(v_operator_net + v_fee + v_vat, 2);
  v_total := round(v_subtotal / (1 - p_processing_rate), 2);
  v_processing := round(v_total * p_processing_rate, 2);

  while round(v_total - v_processing, 2) < v_subtotal and v_attempt < 5 loop
    v_total := v_total + 0.01;
    v_processing := round(v_total * p_processing_rate, 2);
    v_attempt := v_attempt + 1;
  end loop;

  v_retained := round(v_total - v_processing - v_vat - v_operator_net, 2);
  if v_retained < v_fee then
    raise exception 'Pricing calculation failed to preserve the platform fee' using errcode='22003';
  end if;

  return jsonb_build_object(
    'policy_version', 'MTLEG_NET_FLOOR_12_V1',
    'currency_code', v_currency,
    'operator_net_amount', v_operator_net,
    'fx_usd_per_currency_unit', p_usd_per_currency_unit,
    'operator_net_usd', v_operator_usd,
    'platform_fee_floor_usd', 600,
    'platform_fee_rate', 0.12,
    'platform_fee_amount', v_fee,
    'platform_fee_rule', v_rule,
    'vat_rate', p_vat_rate,
    'vat_amount', v_vat,
    'processing_rate', p_processing_rate,
    'processing_amount', v_processing,
    'customer_total', v_total,
    'retained_platform_fee', v_retained,
    'calculated_at', now()
  );
end;
$function$;

revoke all on function public.mtleg_calculate_pricing(numeric,text,numeric,numeric,numeric) from public, anon, authenticated;
grant execute on function public.mtleg_calculate_pricing(numeric,text,numeric,numeric,numeric) to service_role;
