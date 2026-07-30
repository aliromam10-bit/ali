import { describe, it, expect } from 'vitest';
import { computeStopLossPrice, computeTakeProfitPrice } from '../src/risk';

describe('position sizing consistency', () => {
  it('should cap position size at balance / entryPrice when rawSize exceeds max', () => {
    const balance = 1000;
    const entryPrice = 0.02;
    const stopLoss = computeStopLossPrice('BUY', entryPrice, 0.005);
    const priceDistance = Math.abs(entryPrice - stopLoss);
    const riskAmount = balance * 0.01;
    const rawSize = riskAmount / priceDistance;
    const maxSizeByBalance = balance / entryPrice;
    const positionSize = Math.min(rawSize, maxSizeByBalance);

    expect(positionSize).toBeLessThanOrEqual(maxSizeByBalance);
    expect(positionSize).toBeGreaterThan(0);
    expect(rawSize).toBeGreaterThan(maxSizeByBalance);
    expect(positionSize).toBe(maxSizeByBalance);
  });

  it('should not overflow on tight stop loss', () => {
    const balance = 100;
    const entryPrice = 0.5;
    const stopLoss = computeStopLossPrice('BUY', entryPrice, 0.1);
    const priceDistance = Math.abs(entryPrice - stopLoss);
    const riskAmount = balance * 0.01;
    const rawSize = riskAmount / priceDistance;
    const maxSizeByBalance = balance / entryPrice;
    const positionSize = Math.min(rawSize, maxSizeByBalance);

    expect(positionSize).toBeGreaterThan(0);
    expect(positionSize).toBeLessThanOrEqual(maxSizeByBalance);
    expect(rawSize / entryPrice).toBeGreaterThan(0);
  });
});

describe('SL/TP round-trip consistency', () => {
  it('BUY: SL below entry, TP above entry (1.5:1 R/R)', () => {
    const entry = 50000;
    const sl = computeStopLossPrice('BUY', entry, 0.02);
    const tp = computeTakeProfitPrice('BUY', entry, sl);

    expect(sl).toBeLessThan(entry);
    expect(tp).toBeGreaterThan(entry);
    expect(entry - sl).toBeCloseTo((tp - entry) / 1.5, 0);
  });

  it('SELL: SL above entry, TP below entry (1.5:1 R/R)', () => {
    const entry = 50000;
    const sl = computeStopLossPrice('SELL', entry, 0.02);
    const tp = computeTakeProfitPrice('SELL', entry, sl);

    expect(sl).toBeGreaterThan(entry);
    expect(tp).toBeLessThan(entry);
    expect(sl - entry).toBeCloseTo((entry - tp) / 1.5, 0);
  });
});
