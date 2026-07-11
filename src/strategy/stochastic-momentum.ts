import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { stochastic } from './indicators';

export class StochasticMomentumStrategy implements IStrategy {
  readonly name = 'stochastic_momentum';
  private readonly period: number;
  private readonly smoothK: number;
  private readonly smoothD: number;
  private readonly oversold: number;
  private readonly overbought: number;

  constructor(period = 14, smoothK = 3, smoothD = 3, oversold = 20, overbought = 80) {
    this.period = period;
    this.smoothK = smoothK;
    this.smoothD = smoothD;
    this.oversold = oversold;
    this.overbought = overbought;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const highs = data.candles.map((c) => c.high);
    const lows = data.candles.map((c) => c.low);
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.period + this.smoothK + this.smoothD + 2) return null;

    const { k, d } = stochastic(highs, lows, closes, this.period, this.smoothK, this.smoothD);
    if (k.length < 3 || d.length < 3) return null;

    const currentK = k[k.length - 1];
    const prevK = k[k.length - 2];
    const currentD = d[d.length - 1];

    if (prevK <= this.oversold && currentK > this.oversold && currentK > currentD) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.max(0, 1 - currentK / this.oversold / 2),
        metadata: { k: currentK, d: currentD, regime: 'oversold_cross' },
        reason: 'Stochastic %K crossed above %D in oversold',
      };
    }
    if (prevK >= this.overbought && currentK < this.overbought && currentK < currentD) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.max(0, currentK / this.overbought / 2 - 0.5),
        metadata: { k: currentK, d: currentD, regime: 'overbought_cross' },
        reason: 'Stochastic %K crossed below %D in overbought',
      };
    }

    return null;
  }
}
