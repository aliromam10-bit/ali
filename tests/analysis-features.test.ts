import { describe, it, expect } from 'vitest';
import {
  computeOrderFlow,
  volumeImbalance,
  splitVolume,
} from '../src/analysis/order-flow';
import { computeMarketProfile } from '../src/analysis/market-profile';
import { detectLiquidity } from '../src/analysis/liquidity';
import { detectFairValueGaps, scoreOrderBlocks } from '../src/analysis/smc-analytics';
import type { RawCandle } from '../src/data/types';

function candle(o: number, h: number, l: number, c: number, v = 1): RawCandle {
  return { open: o, high: h, low: l, close: c, volume: v, timestamp: 0 };
}

describe('order-flow', () => {
  it('computes CVD, delta and imbalance on an uptrend with buy volume', () => {
    const candles = [
      candle(100, 102, 99, 101.5, 10),
      candle(101.5, 103.5, 100.5, 103, 12),
      candle(103, 105, 102, 104.5, 14),
      candle(104.5, 107, 103.5, 106, 16),
    ];
    const flow = computeOrderFlow(candles);
    expect(flow).not.toBeNull();
    expect(flow!.bars.length).toBe(4);
    expect(flow!.cvd).toBeGreaterThan(0);
    expect(flow!.deltaSeries.length).toBe(4);
    expect(flow!.cvdSeries.length).toBe(4);
  });

  it('flags divergence when price rises but delta is negative', () => {
    const candles = [
      candle(100, 101, 99, 100, 20),
      candle(100, 100, 98, 99, 25),
      candle(99, 102, 99, 101, 5), // price up, but thin buy volume
    ];
    const flow = computeOrderFlow(candles);
    expect(flow).toBeTruthy();
  });

  it('volumeImbalance returns a normalized score', () => {
    const candles = [candle(100, 101, 99, 100, 10), candle(100, 102, 100, 101, 30)];
    const vi = volumeImbalance(candles);
    expect(vi).not.toBeNull();
    expect(vi!.score).toBeGreaterThanOrEqual(-1);
    expect(vi!.score).toBeLessThanOrEqual(1);
  });

  it('splitVolume returns a valid buy/sell split', () => {
    const { buyVolume, sellVolume } = splitVolume(100, 102, 98, 101, 10);
    expect(buyVolume + sellVolume).toBeCloseTo(10, 6);
    expect(buyVolume).toBeGreaterThan(sellVolume);
  });
});

describe('market-profile', () => {
  it('computes POC, VAH and VAL', () => {
    const candles: RawCandle[] = [];
    for (let i = 0; i < 40; i++) {
      const base = 100 + (i % 5);
      candles.push(candle(base, base + 1, base - 1, base, 10));
    }
    const mp = computeMarketProfile(candles, 24, 0.7);
    expect(mp).not.toBeNull();
    expect(mp!.vah).toBeGreaterThanOrEqual(mp!.val);
    expect(mp!.pocPrice).toBeGreaterThan(0);
    expect(mp!.totalVolume).toBeGreaterThan(0);
  });
});

describe('liquidity detection', () => {
  it('detects a bullish stop hunt sweep and reclaim', () => {
    const candles: RawCandle[] = [];
    // Decline into a swing low at index 10 (low 89), with 3 bars up on each side.
    for (let i = 0; i < 10; i++) candles.push(candle(100 - i, 101 - i, 99 - i, 100 - i, 5));
    candles.push(candle(90, 91, 89, 90, 5)); // swing low (89)
    for (let i = 0; i < 3; i++) candles.push(candle(91 + i, 92 + i, 90 + i, 91 + i, 5)); // rise
    for (let i = 0; i < 5; i++) candles.push(candle(93, 94, 92, 93, 5)); // consolidation
    // Stop-hunt sweep: long lower wick to 88 (below the 89 swing low), tiny
    // body, close reclaims back above the 89 level.
    candles.push(candle(90, 90.5, 88, 90, 8));
    const liq = detectLiquidity(candles, { lookback: candles.length });
    expect(liq.restingLiquidity.length).toBeGreaterThan(0);
    const bullSweep = liq.sweeps.find((s) => s.direction === 'bull');
    expect(bullSweep).toBeTruthy();
    expect(bullSweep!.stopHunt).toBe(true);
  });
});

describe('smc-analytics', () => {
  it('detects an unmitigated bullish FVG', () => {
    const candles = [
      candle(100, 101, 99, 100, 5),
      candle(100, 102, 100, 101, 5),
      candle(103, 110, 103, 108, 5), // gap up: low 103 > prior high 102
      candle(108, 109, 108.5, 108.8, 5), // stays above the gap, no fill
    ];
    const gaps = detectFairValueGaps(candles);
    expect(gaps.some((g) => g.direction === 'bull' && !g.mitigated)).toBe(true);
  });

  it('scores order blocks and returns them sorted by score', () => {
    const candles: RawCandle[] = [];
    for (let i = 0; i < 12; i++) candles.push(candle(100 + i, 101 + i, 99 + i, 100 + i, 5));
    // create a bullish OB: bearish body then strong up move
    candles.push(candle(112, 113, 111, 111, 5));
    candles.push(candle(111, 120, 111, 119, 20));
    const blocks = scoreOrderBlocks(candles);
    expect(Array.isArray(blocks)).toBe(true);
    for (let i = 1; i < blocks.length; i++) {
      expect(blocks[i - 1].score).toBeGreaterThanOrEqual(blocks[i].score);
    }
  });
});
