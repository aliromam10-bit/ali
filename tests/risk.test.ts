import { describe, it, expect } from 'vitest';
import { computeStopLossPrice, computeTakeProfitPrice } from '../src/risk';

describe('computeStopLossPrice', () => {
  it('should compute BUY stop loss below entry', () => {
    expect(computeStopLossPrice('BUY', 100, 0.02)).toBe(98);
  });

  it('should compute SELL stop loss above entry', () => {
    expect(computeStopLossPrice('SELL', 100, 0.02)).toBe(102);
  });

  it('should handle zero slPercent', () => {
    expect(computeStopLossPrice('BUY', 100, 0)).toBe(100);
  });

  it('should handle large values', () => {
    expect(computeStopLossPrice('BUY', 50000, 0.05)).toBe(47500);
  });
});

describe('computeTakeProfitPrice', () => {
  it('should compute BUY take profit above entry (2:1 risk/reward)', () => {
    const sl = computeStopLossPrice('BUY', 100, 0.02);
    const tp = computeTakeProfitPrice('BUY', 100, sl);
    expect(tp).toBe(104);
  });

  it('should compute SELL take profit below entry (2:1 risk/reward)', () => {
    const sl = computeStopLossPrice('SELL', 100, 0.02);
    const tp = computeTakeProfitPrice('SELL', 100, sl);
    expect(tp).toBe(96);
  });

  it('should return entry price when stop equals entry', () => {
    const tp = computeTakeProfitPrice('BUY', 100, 100);
    expect(tp).toBe(100);
  });
});
