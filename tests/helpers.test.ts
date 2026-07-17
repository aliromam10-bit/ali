import { describe, it, expect } from 'vitest';
import { safeToFixed, roundToStep, kellyFraction, clamp, computeVolatility } from '../src/utils/helpers';

describe('safeToFixed', () => {
  it('formats finite values like toFixed', () => {
    expect(safeToFixed(1.23456, 2)).toBe('1.23');
    expect(safeToFixed(100, 0)).toBe('100');
  });

  it('never throws on NaN / Infinity / -0 (root cause of log crashes)', () => {
    expect(() => safeToFixed(NaN, 8)).not.toThrow();
    expect(safeToFixed(NaN, 8)).toBe('0');
    expect(safeToFixed(Infinity, 8)).toBe('0');
    expect(safeToFixed(-Infinity, 8)).toBe('0');
  });

  it('clamps invalid decimal args and never throws', () => {
    expect(() => safeToFixed(1.2, -5)).not.toThrow();
    expect(() => safeToFixed(1.2, 200)).not.toThrow();
    expect(safeToFixed(1.2, -5)).toBe('1');
    // 200 is clamped to the 100-decimal ceiling; result stays a finite string.
    expect(safeToFixed(1.2, 200).startsWith('1.')).toBe(true);
  });
});

describe('roundToStep', () => {
  it('steps a quantity down to the exchange step', () => {
    expect(roundToStep(0.1234, 0.001, 8)).toBeCloseTo(0.123, 8);
  });

  it('never returns a negative value', () => {
    expect(roundToStep(-5, 0.001, 8)).toBe(0);
  });

  it('returns 0 for non-positive size (prevents zero-size order bug)', () => {
    expect(roundToStep(0, 0.001, 8)).toBe(0);
    expect(roundToStep(NaN, 0.001, 8)).toBe(0);
  });

  it('passes through when step is 0', () => {
    expect(roundToStep(0.123456789, 0, 8)).toBeCloseTo(0.12345679, 8);
  });
});

describe('kellyFraction', () => {
  it('returns 0 with no edge (win rate 0 or 1)', () => {
    expect(kellyFraction(0, 2)).toBe(0);
    expect(kellyFraction(1, 2)).toBe(0);
  });

  it('returns a positive fraction for a positive edge', () => {
    const k = kellyFraction(0.6, 1.5);
    expect(k).toBeGreaterThan(0);
    expect(k).toBeLessThanOrEqual(0.25);
  });

  it('returns 0 when loss ratio <= 0', () => {
    expect(kellyFraction(0.6, 0)).toBe(0);
  });

  it('never exceeds the max fraction cap', () => {
    const k = kellyFraction(0.99, 100, 0.25);
    expect(k).toBeLessThanOrEqual(0.25);
  });
});

describe('clamp', () => {
  it('clamps within bounds', () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
  });
});

describe('computeVolatility', () => {
  it('is 0 for insufficient data', () => {
    expect(computeVolatility([1])).toBe(0);
  });

  it('computes average absolute return', () => {
    const v = computeVolatility([100, 110, 99, 105]);
    expect(v).toBeGreaterThan(0);
  });
});
