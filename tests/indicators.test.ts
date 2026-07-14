import { describe, it, expect } from 'vitest';
import {
  sma,
  ema,
  rsi,
  macd,
  bollinger,
  stochastic,
  adx,
  atr,
  obv,
  stddev,
  roc,
} from '../src/strategy/indicators';

describe('sma', () => {
  it('should compute simple moving average', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const result = sma(values, 3);
    expect(result).toHaveLength(8);
    expect(result[0]).toBeCloseTo(2, 10);
    expect(result[result.length - 1]).toBeCloseTo(9, 10);
  });

  it('should return empty array when period exceeds length', () => {
    expect(sma([1, 2], 5)).toEqual([]);
  });

  it('should handle single element', () => {
    expect(sma([5], 1)).toEqual([5]);
  });
});

describe('ema', () => {
  it('should compute exponential moving average', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const result = ema(values, 3);
    expect(result.length).toBeGreaterThan(0);
    expect(result[result.length - 1]).toBeGreaterThan(0);
  });

  it('should handle empty input without throwing', () => {
    expect(() => ema([], 3)).not.toThrow();
  });
});

describe('rsi', () => {
  it('should compute RSI within 0-100 range', () => {
    const values = Array.from({ length: 20 }, (_, i) => 100 + Math.sin(i * 0.5) * 10);
    const result = rsi(values, 14);
    expect(result.length).toBeGreaterThan(0);
    for (const v of result) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  it('should return 100 when all gains', () => {
    const values = Array.from({ length: 20 }, (_, i) => 100 + i);
    const result = rsi(values, 14);
    expect(result[result.length - 1]).toBeCloseTo(100, 1);
  });

  it('should return 0 when all losses', () => {
    const values = Array.from({ length: 20 }, (_, i) => 100 - i);
    const result = rsi(values, 14);
    expect(result[result.length - 1]).toBeCloseTo(0, 1);
  });

  it('should return empty when insufficient data', () => {
    expect(rsi([1, 2, 3], 14)).toEqual([]);
  });
});

describe('macd', () => {
  it('should compute MACD with histogram', () => {
    const values = Array.from({ length: 100 }, (_, i) => 100 + Math.sin(i * 0.3) * 20);
    const result = macd(values, 12, 26, 9);
    expect(result.macdLine.length).toBeGreaterThan(0);
    expect(result.signalLine.length).toBeGreaterThan(0);
    expect(result.histogram.length).toBeGreaterThan(0);
  });
});

describe('bollinger', () => {
  it('should compute bands with upper > middle > lower', () => {
    const values = Array.from({ length: 30 }, (_, i) => 100 + Math.sin(i * 0.5) * 10);
    const result = bollinger(values, 20, 2);
    expect(result.upper.length).toBeGreaterThan(0);
    expect(result.middle.length).toBeGreaterThan(0);
    expect(result.lower.length).toBeGreaterThan(0);
    const last = result.upper.length - 1;
    expect(result.upper[last]).toBeGreaterThan(result.middle[last]);
    expect(result.middle[last]).toBeGreaterThan(result.lower[last]);
  });
});

describe('stochastic', () => {
  it('should compute K and D lines in 0-100 range', () => {
    const high = Array.from({ length: 30 }, (_, i) => 110 + Math.sin(i * 0.5) * 5);
    const low = Array.from({ length: 30 }, (_, i) => 90 + Math.sin(i * 0.5) * 5);
    const close = Array.from({ length: 30 }, (_, i) => 100 + Math.sin(i * 0.5) * 3);
    const result = stochastic(high, low, close, 14, 3, 3);
    expect(result.k.length).toBeGreaterThan(0);
    expect(result.d.length).toBeGreaterThan(0);
    for (const v of result.k) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });
});

describe('adx', () => {
  it('should compute ADX values', () => {
    const high = Array.from({ length: 40 }, (_, i) => 100 + Math.sin(i * 0.3) * 5 + i * 0.5);
    const low = Array.from({ length: 40 }, (_, i) => 98 + Math.sin(i * 0.3) * 5 + i * 0.5);
    const close = Array.from({ length: 40 }, (_, i) => 99 + Math.sin(i * 0.3) * 5 + i * 0.5);
    const result = adx(high, low, close, 14);
    expect(result.length).toBeGreaterThan(0);
    for (const v of result) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });
});

describe('atr', () => {
  it('should compute ATR values', () => {
    const high = Array.from({ length: 30 }, (_, i) => 100 + Math.sin(i * 0.5) * 10 + i);
    const low = Array.from({ length: 30 }, (_, i) => 98 + Math.sin(i * 0.5) * 10 + i);
    const close = Array.from({ length: 30 }, (_, i) => 99 + Math.sin(i * 0.5) * 10 + i);
    const result = atr(high, low, close, 14);
    expect(result.length).toBeGreaterThan(0);
    for (const v of result) {
      expect(v).toBeGreaterThan(0);
    }
  });
});

describe('obv', () => {
  it('should compute OBV increasing when price rises', () => {
    const close = [100, 102, 104, 106, 108];
    const volume = [100, 100, 100, 100, 100];
    const result = obv(close, volume);
    expect(result.length).toBe(close.length);
    expect(result[result.length - 1]).toBeGreaterThan(result[0]);
  });

  it('should compute OBV decreasing when price falls', () => {
    const close = [108, 106, 104, 102, 100];
    const volume = [100, 100, 100, 100, 100];
    const result = obv(close, volume);
    expect(result.length).toBe(close.length);
    expect(result[result.length - 1]).toBeLessThan(result[0]);
  });
});

describe('stddev', () => {
  it('should compute standard deviation', () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const result = stddev(values, 5);
    expect(result.length).toBe(6);
    expect(result[0]).toBeGreaterThan(0);
  });
});

describe('roc', () => {
  it('should compute rate of change', () => {
    const values = [100, 102, 104, 106, 108, 110];
    const result = roc(values, 3);
    expect(result.length).toBe(3);
    expect(result[0]).toBeCloseTo(6, 0);
  });
});
