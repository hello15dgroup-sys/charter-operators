export const MTLEG_PRICING_POLICY_VERSION = 'MTLEG_NET_FLOOR_12_V1';
export const MTLEG_PLATFORM_FEE_FLOOR_USD = 600;
export const MTLEG_PLATFORM_FEE_RATE = 0.12;

export interface MtlegPricingInput {
  operatorNetAmount: number;
  currencyCode: string;
  /** USD value of one unit of currencyCode. USD must be exactly 1. */
  usdPerCurrencyUnit: number;
  /** Tax rate applied to the 15D platform fee, expressed as a fraction (e.g. 0.075). */
  vatRate: number;
  /** Ad-valorem processing rate applied to the total customer charge (e.g. 0.025). */
  processingRate: number;
}

export interface MtlegPricingSnapshot {
  policyVersion: typeof MTLEG_PRICING_POLICY_VERSION;
  currencyCode: string;
  operatorNetAmount: number;
  fxUsdPerCurrencyUnit: number;
  operatorNetUsd: number;
  platformFeeFloorUsd: number;
  platformFeeRate: number;
  platformFeeAmount: number;
  platformFeeRule: 'USD_FLOOR' | 'PERCENTAGE';
  vatRate: number;
  vatAmount: number;
  processingRate: number;
  processingAmount: number;
  customerTotal: number;
  retainedPlatformFee: number;
  calculatedAt: string;
}

const roundMinor = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;
const roundRateAmount = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

function assertFinitePositive(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(name + ' must be a finite number greater than zero.');
}

export function calculateMtlegPricing(input: MtlegPricingInput): MtlegPricingSnapshot {
  const currencyCode = String(input.currencyCode || '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyCode)) throw new Error('A valid ISO 4217 currency code is required.');
  assertFinitePositive('operatorNetAmount', input.operatorNetAmount);
  assertFinitePositive('usdPerCurrencyUnit', input.usdPerCurrencyUnit);
  if (currencyCode === 'USD' && Math.abs(input.usdPerCurrencyUnit - 1) > 1e-12) {
    throw new Error('USD pricing must use an FX rate of exactly 1.');
  }
  if (!Number.isFinite(input.vatRate) || input.vatRate < 0 || input.vatRate > 1) {
    throw new Error('vatRate must be between 0 and 1.');
  }
  if (!Number.isFinite(input.processingRate) || input.processingRate < 0 || input.processingRate >= 1) {
    throw new Error('processingRate must be at least 0 and less than 1.');
  }

  const operatorNetAmount = roundMinor(input.operatorNetAmount);
  const operatorNetUsd = operatorNetAmount * input.usdPerCurrencyUnit;
  const floorInOfferCurrency = MTLEG_PLATFORM_FEE_FLOOR_USD / input.usdPerCurrencyUnit;
  const percentageFee = operatorNetAmount * MTLEG_PLATFORM_FEE_RATE;
  const platformFeeAmount = roundMinor(Math.max(floorInOfferCurrency, percentageFee));
  const platformFeeRule = floorInOfferCurrency >= percentageFee ? 'USD_FLOOR' : 'PERCENTAGE';
  const vatAmount = roundMinor(platformFeeAmount * input.vatRate);
  const subtotal = roundMinor(operatorNetAmount + platformFeeAmount + vatAmount);

  // Find the smallest cent-denominated gross charge that leaves at least the
  // full platform fee after the rounded ad-valorem processor deduction and VAT.
  let customerTotal = roundMinor(subtotal / (1 - input.processingRate));
  let processingAmount = roundRateAmount(customerTotal * input.processingRate);
  for (let i = 0; i < 5 && roundMinor(customerTotal - processingAmount) < subtotal; i += 1) {
    customerTotal = roundMinor(customerTotal + 0.01);
    processingAmount = roundRateAmount(customerTotal * input.processingRate);
  }
  if (roundMinor(customerTotal - processingAmount) < subtotal) {
    throw new Error('Unable to gross up processing deductions to the required precision.');
  }

  const retainedPlatformFee = roundMinor(customerTotal - processingAmount - vatAmount - operatorNetAmount);
  if (retainedPlatformFee < platformFeeAmount) {
    throw new Error('Calculated settlement does not preserve the 15D platform fee floor.');
  }

  return {
    policyVersion: MTLEG_PRICING_POLICY_VERSION,
    currencyCode,
    operatorNetAmount,
    fxUsdPerCurrencyUnit: input.usdPerCurrencyUnit,
    operatorNetUsd: roundMinor(operatorNetUsd),
    platformFeeFloorUsd: MTLEG_PLATFORM_FEE_FLOOR_USD,
    platformFeeRate: MTLEG_PLATFORM_FEE_RATE,
    platformFeeAmount,
    platformFeeRule,
    vatRate: input.vatRate,
    vatAmount,
    processingRate: input.processingRate,
    processingAmount,
    customerTotal,
    retainedPlatformFee,
    calculatedAt: new Date().toISOString(),
  };
}
