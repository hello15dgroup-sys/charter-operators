import { describe, expect, test } from 'bun:test';
import { calculateMtlegPricing, MTLEG_PLATFORM_FEE_FLOOR_USD, MTLEG_PLATFORM_FEE_RATE } from './mtlegPricing.ts';

describe('MTLEG pricing policy', () => {
  test('applies the USD 600 net floor below the crossover', () => {
    const quote = calculateMtlegPricing({
      operatorNetAmount: 4000, currencyCode: 'USD', usdPerCurrencyUnit: 1,
      vatRate: 0.075, processingRate: 0.025,
    });
    expect(quote.platformFeeAmount).toBe(600);
    expect(quote.platformFeeRule).toBe('USD_FLOOR');
    expect(quote.vatAmount).toBe(45);
    expect(quote.customerTotal).toBe(4764.1);
    expect(quote.processingAmount).toBe(119.1);
    expect(quote.retainedPlatformFee).toBe(600);
  });

  test('switches exactly at USD 5,000', () => {
    const at = calculateMtlegPricing({
      operatorNetAmount: 5000, currencyCode: 'USD', usdPerCurrencyUnit: 1,
      vatRate: 0, processingRate: 0,
    });
    const above = calculateMtlegPricing({
      operatorNetAmount: 5000.01, currencyCode: 'USD', usdPerCurrencyUnit: 1,
      vatRate: 0, processingRate: 0,
    });
    expect(at.platformFeeAmount).toBe(600);
    expect(above.platformFeeAmount).toBe(600);
    expect(above.platformFeeRule).toBe('PERCENTAGE');
    expect(MTLEG_PLATFORM_FEE_FLOOR_USD / MTLEG_PLATFORM_FEE_RATE).toBe(5000);
  });

  test('uses the captured FX rate to convert the USD floor for non-USD offers', () => {
    const quote = calculateMtlegPricing({
      operatorNetAmount: 6000000, currencyCode: 'NGN', usdPerCurrencyUnit: 0.0004,
      vatRate: 0, processingRate: 0,
    });
    expect(quote.platformFeeAmount).toBe(1500000);
    expect(quote.operatorNetUsd).toBe(2400);
    expect(quote.platformFeeRule).toBe('USD_FLOOR');
  });

  test('rejects missing or invalid FX and deduction rates', () => {
    expect(() => calculateMtlegPricing({
      operatorNetAmount: 4000, currencyCode: 'USD', usdPerCurrencyUnit: 0.9,
      vatRate: 0, processingRate: 0,
    })).toThrow();
    expect(() => calculateMtlegPricing({
      operatorNetAmount: 4000, currencyCode: 'USD', usdPerCurrencyUnit: 1,
      vatRate: 0, processingRate: 1,
    })).toThrow();
  });

  test('never lets rounded processing deductions reduce the retained fee', () => {
    const quote = calculateMtlegPricing({
      operatorNetAmount: 3999.99, currencyCode: 'USD', usdPerCurrencyUnit: 1,
      vatRate: 0.075, processingRate: 0.0275,
    });
    expect(quote.retainedPlatformFee).toBeGreaterThanOrEqual(quote.platformFeeAmount);
  });
});
