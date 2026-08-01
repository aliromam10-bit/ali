import { type RawCandle } from '../data/types';

/**
 * Shared smart-money-concepts infrastructure (swing/series helpers) reused by
 * the SMC and liquidity analytics modules. The `ConfirmationStrategy` committee
 * member was removed after backtesting showed it consistently lost money.
 */

export type ConfSide = 'bull' | 'bear' | 'none';

export interface ConfResult {
  label: string;
  side: ConfSide;
  /** 0..1 contribution weight for this confirmation. */
  strength: number;
  detail: string;
}

export interface Series {
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

export interface Swing {
  index: number;
  type: 'high' | 'low';
  price: number;
}

export function toSeries(candles: RawCandle[]): Series {
  return {
    open: candles.map((c) => c.open),
    high: candles.map((c) => c.high),
    low: candles.map((c) => c.low),
    close: candles.map((c) => c.close),
    volume: candles.map((c) => c.volume),
  };
}

/** Pivot/swing detection: a bar is a swing high/low if it is the extreme in +/- `window`. */
export function findSwings(highs: number[], lows: number[], window = 3, maxCount = 6): Swing[] {
  const swings: Swing[] = [];
  for (let i = window; i < highs.length - window; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - window; j <= i + window; j++) {
      if (highs[j] > highs[i]) isHigh = false;
      if (lows[j] < lows[i]) isLow = false;
    }
    if (isHigh) swings.push({ index: i, type: 'high', price: highs[i] });
    else if (isLow) swings.push({ index: i, type: 'low', price: lows[i] });
  }
  // Deduplicate consecutive swings of the same type (adjacent bars at same price)
  const deduped: Swing[] = [];
  for (const sw of swings) {
    if (deduped.length > 0 && deduped[deduped.length - 1].type === sw.type) continue;
    deduped.push(sw);
  }
  return deduped.slice(-maxCount);
}

export function ok(label: string, side: ConfSide, strength: number, detail: string): ConfResult {
  return { label, side, strength, detail };
}
export function none(label: string): ConfResult {
  return { label, side: 'none', strength: 0, detail: 'no signal' };
}
