import { type IStrategy, type TradeSignal } from './types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { ema, sma, stddev } from './indicators';
import { clamp } from '../utils';

function closes(candles: RawCandle[]): number[] {
  return candles.map((c) => c.close);
}

function signal(
  type: 'BUY' | 'SELL',
  symbol: string,
  strategy: string,
  confidence: number,
  reason: string,
): TradeSignal {
  return {
    type,
    symbol,
    timestamp: Date.now(),
    strategy,
    confidence: +clamp(confidence, 0, 1).toFixed(3),
    reason,
    id: `${strategy}:${type}:${Date.now()}`,
    metadata: { reason },
  };
}

function hma(values: number[], period: number): number[] {
  const half = Math.floor(period / 2);
  const sqrt = Math.floor(Math.sqrt(period));
  const wma1 = wma(values, half);
  const wma2 = wma(values, period);
  const raw: number[] = [];
  for (let i = 0; i < Math.min(wma1.length, wma2.length); i++) {
    raw.push(2 * wma1[i] - wma2[i]);
  }
  return wma(raw, sqrt);
}

function wma(values: number[], period: number): number[] {
  const result: number[] = [];
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    let weightSum = 0;
    for (let j = 0; j < period; j++) {
      sum += values[i - period + 1 + j] * (period - j);
      weightSum += period - j;
    }
    result.push(sum / weightSum);
  }
  return result;
}

/** Z-score mean reversion around a slow SMA. */
export class ZScoreMeanReversionStrategy implements IStrategy {
  readonly name = 'zscore_reversion';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 50) return null;
    const period = 50;
    const meanArr = sma(c, period);
    const sdArr = stddev(c, period);
    const mean = meanArr[meanArr.length - 1];
    const sd = sdArr[sdArr.length - 1];
    if (sd === 0) return null;
    const price = c[c.length - 1];
    const z = (price - mean) / sd;
    if (z < -2)
      return signal(
        'BUY',
        symbol,
        this.name,
        Math.min(0.9, 0.6 + Math.abs(z) / 10),
        'price far below mean',
      );
    if (z > 2)
      return signal(
        'SELL',
        symbol,
        this.name,
        Math.min(0.9, 0.6 + Math.abs(z) / 10),
        'price far above mean',
      );
    return null;
  }
}

/** Hull MA Crossover: fast, smooth trend detection with minimal lag. */
export class HullMaCrossoverStrategy implements IStrategy {
  readonly name = 'hma_crossover';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 40) return null;
    const fast = hma(c, 8);
    const slow = hma(c, 20);
    if (fast.length < 3 || slow.length < 3) return null;
    const f = fast[fast.length - 1];
    const s = slow[slow.length - 1];
    const prevF = fast[fast.length - 2];
    const prevS = slow[slow.length - 2];
    if (prevF <= prevS && f > s) {
      const dist = Math.abs(f - s) / s;
      const conf = Math.min(0.88, 0.65 + dist * 30);
      return signal('BUY', symbol, this.name, conf, 'HMA fast cross above slow');
    }
    if (prevF >= prevS && f < s) {
      const dist = Math.abs(f - s) / s;
      const conf = Math.min(0.88, 0.65 + dist * 30);
      return signal('SELL', symbol, this.name, conf, 'HMA fast cross below slow');
    }
    return null;
  }
}

/** EMA Confluence: EMA(9)/EMA(21)/EMA(50) alignment for strong trend signals. */
export class EmaConfluenceStrategy implements IStrategy {
  readonly name = 'ema_confluence';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 55) return null;
    const e9 = ema(c, 9);
    const e21 = ema(c, 21);
    const e50 = ema(c, 50);
    if (e9.length < 3 || e21.length < 3 || e50.length < 2) return null;
    const e9v = e9[e9.length - 1];
    const e21v = e21[e21.length - 1];
    const e50v = e50[e50.length - 1];
    const pE9 = e9[e9.length - 2];
    const price = c[c.length - 1];
    const prevPrice = c[c.length - 2];
    const bullishAlign = e9v > e21v && e21v > e50v;
    const bearishAlign = e9v < e21v && e21v < e50v;
    if (bullishAlign && price > e9v && prevPrice <= pE9) {
      const conf = Math.min(0.88, 0.7 + ((e9v - e50v) / e50v) * 5);
      return signal('BUY', symbol, this.name, conf, 'EMA bull confluence');
    }
    if (bearishAlign && price < e9v && prevPrice >= pE9) {
      const conf = Math.min(0.88, 0.7 + ((e50v - e9v) / e50v) * 5);
      return signal('SELL', symbol, this.name, conf, 'EMA bear confluence');
    }
    return null;
  }
}

export const libraryStrategies: IStrategy[] = [
  new ZScoreMeanReversionStrategy(),
  new HullMaCrossoverStrategy(),
  new EmaConfluenceStrategy(),
];

/** Categories used by AlphaPulse for regime-aware activation. */
export const libraryCategories: Record<string, string[]> = {
  zscore_reversion: ['mean_reversion'],
  hma_crossover: ['trend', 'momentum'],
  ema_confluence: ['trend', 'momentum'],
};
