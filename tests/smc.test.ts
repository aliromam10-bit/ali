import { describe, it, expect } from 'vitest';
import {
  runExtendedSMC,
  equalHighsLows,
  breakerBlock,
  mitigationBlock,
  inducement,
  premiumDiscount,
  wyckoff,
} from '../src/strategy/smc';
import { findSwings, toSeries, type Swing } from '../src/strategy/confirmations';
import type { RawCandle } from '../src/data/types';

function candle(o: number, h: number, l: number, c: number, v = 1): RawCandle {
  return { open: o, high: h, low: l, close: c, volume: v, timestamp: 0 };
}

// A clear double-top (M shape) producing two equal swing highs ~108.
function equalHighsSeries(): RawCandle[] {
  const out: RawCandle[] = [];
  out.push(candle(90, 91, 89, 90));
  out.push(candle(90, 92, 89, 91));
  out.push(candle(91, 108, 90, 108)); // PEAK A
  out.push(candle(108, 108, 100, 101));
  out.push(candle(101, 102, 97, 98));
  out.push(candle(98, 99, 96, 97));
  out.push(candle(97, 103, 96, 102));
  out.push(candle(102, 108.03, 101, 107)); // PEAK B (equal)
  out.push(candle(107, 107, 99, 100));
  out.push(candle(100, 101, 96, 97));
  out.push(candle(97, 98, 95, 96));
  out.push(candle(96, 97, 94, 95));
  out.push(candle(95, 96, 93, 94));
  out.push(candle(94, 95, 92, 93));
  return out;
}

// Wyckoff spring: a flat range with support ~96, then a wick to 92 on the LAST
// bar that reclaims back into the range (the detector inspects the last bar).
function wyckoffSpringSeries(): RawCandle[] {
  const out: RawCandle[] = [];
  for (let i = 0; i < 16; i++) out.push(candle(98, 100, 96, 98));
  out.push(candle(98, 99, 97, 98));
  out.push(candle(98, 99, 97, 98));
  out.push(candle(98, 99, 97, 98));
  out.push(candle(98, 99, 92, 98)); // spring wick to 92 (LAST bar), closes 98
  return out;
}

describe('smc wiring', () => {
  it('toSeries maps candles to OHLCV arrays', () => {
    const s = toSeries([candle(1, 2, 0, 1), candle(2, 3, 1, 2)]);
    expect(s.close).toEqual([1, 2]);
    expect(s.high).toEqual([2, 3]);
  });

  it('findSwings returns a valid swing array', () => {
    const swings: Swing[] = findSwings([1, 2, 3, 2, 1, 2, 3], [1, 2, 3, 2, 1, 2, 3], 3, 12);
    expect(Array.isArray(swings)).toBe(true);
  });
});

describe('equalHighsLows', () => {
  it('detects a liquidity pool from two equal swing highs', () => {
    const candles = equalHighsSeries();
    const s = toSeries(candles);
    const swings = findSwings(s.high, s.low, 3, 12);
    const res = equalHighsLows(swings);
    expect(res.side).not.toBe('none');
    expect(res.label).toContain('Equal');
  });
});

describe('wyckoff', () => {
  it('detects a spring below support that reclaims', () => {
    const res = wyckoff(toSeries(wyckoffSpringSeries()));
    expect(res.label).toBe('Wyckoff Spring');
    expect(res.side).toBe('bull');
  });
});

describe('runExtendedSMC', () => {
  it('returns exactly six confirmation results of valid shape', () => {
    const results = runExtendedSMC(wyckoffSpringSeries());
    expect(results).toHaveLength(6);
    for (const r of results) {
      expect(['bull', 'bear', 'none']).toContain(r.side);
      expect(typeof r.strength).toBe('number');
    }
  });

  it('does not throw on minimal data', () => {
    expect(() => runExtendedSMC([candle(1, 2, 0, 1)])).not.toThrow();
  });
});

describe('premiumDiscount', () => {
  it('produces a valid directional result over a long up-leg', () => {
    const candles: RawCandle[] = [];
    for (let i = 0; i < 25; i++) candles.push(candle(100 + i, 101 + i, 99 + i, 100 + i, 1));
    const res = premiumDiscount(toSeries(candles));
    expect(['bull', 'bear', 'none']).toContain(res.side);
  });
});

describe('breakerBlock / mitigationBlock / inducement', () => {
  it('produce valid-shaped results on a normal series', () => {
    const s = toSeries(equalHighsSeries());
    expect(['bull', 'bear', 'none']).toContain(breakerBlock(s).side);
    expect(['bull', 'bear', 'none']).toContain(mitigationBlock(s).side);
    expect(['bull', 'bear', 'none']).toContain(inducement(s).side);
  });
});
