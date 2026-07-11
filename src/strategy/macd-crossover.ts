import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { macd } from './indicators';

export class MacdCrossoverStrategy implements IStrategy {
  readonly name = 'macd_crossover';
  private readonly fast: number;
  private readonly slow: number;
  private readonly signal: number;

  constructor(fast = 12, slow = 26, signal = 9) {
    this.fast = fast;
    this.slow = slow;
    this.signal = signal;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.slow + this.signal + 3) return null;

    const { histogram } = macd(closes, this.fast, this.slow, this.signal);
    if (histogram.length < 3) return null;

    const current = histogram[histogram.length - 1];
    const prev = histogram[histogram.length - 2];
    const prev2 = histogram[histogram.length - 3];

    if (prev <= 0 && current > 0) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(current) / Math.abs(prev || 0.001), 1),
        metadata: { histogram: current, prevHistogram: prev, crossover: 'bullish' },
        reason: 'MACD histogram turned positive (upward momentum)',
      };
    }
    if (prev >= 0 && current < 0) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(current) / Math.abs(prev || 0.001), 1),
        metadata: { histogram: current, prevHistogram: prev, crossover: 'bearish' },
        reason: 'MACD histogram turned negative (downward momentum)',
      };
    }

    const bullishDivergence = prev2 < prev && prev < current && prev2 < 0 && current > 0;
    if (bullishDivergence) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: 0.7,
        metadata: { histogram: current, pattern: 'bullish_divergence' },
        reason: 'MACD histogram shows divergence',
      };
    }
    const bearishDivergence = prev2 > prev && prev > current && prev2 > 0 && current < 0;
    if (bearishDivergence) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: 0.7,
        metadata: { histogram: current, pattern: 'bearish_divergence' },
        reason: 'MACD histogram shows divergence',
      };
    }

    return null;
  }
}
