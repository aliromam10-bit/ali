import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { atr, sma, stddev } from './indicators';

export class VolatilityContractionStrategy implements IStrategy {
  readonly name = 'volatility_contraction';
  private readonly atrPeriod: number;
  private readonly lookback: number;
  private readonly contractionRatio: number;

  constructor(atrPeriod = 14, lookback = 20, contractionRatio = 0.6) {
    this.atrPeriod = atrPeriod;
    this.lookback = lookback;
    this.contractionRatio = contractionRatio;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const highs = data.candles.map((c) => c.high);
    const lows = data.candles.map((c) => c.low);
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.lookback + this.atrPeriod + 3) return null;

    const atrValues = atr(highs, lows, closes, this.atrPeriod);
    if (atrValues.length < this.lookback + 2) return null;

    const recentAtr = atrValues.slice(-this.lookback);
    const currentAtr = recentAtr[recentAtr.length - 1];
    const maxAtr = Math.max(...recentAtr);
    if (maxAtr === 0) return null;

    const contraction = currentAtr / maxAtr;
    if (contraction > this.contractionRatio) return null;

    const closesStd = stddev(closes, 10);
    if (closesStd.length < 3) return null;
    const recentStd = closesStd.slice(-3);
    const stdExpanding = recentStd[2] > recentStd[1] && recentStd[1] > recentStd[0];

    if (stdExpanding) {
      const currentClose = closes[closes.length - 1];
      const sma10Arr = sma(closes, 10);
      const sma10 = sma10Arr.length > 0 ? sma10Arr[sma10Arr.length - 1] : currentClose;
      if (currentClose > sma10) {
        return {
          type: 'BUY',
          symbol,
          timestamp: Date.now(),
          strategy: this.name,
          confidence: Math.min((1 - contraction) * 1.5, 1),
          metadata: {
            contraction: +contraction.toFixed(3),
            maxAtr,
            currentAtr,
            direction: 'upside',
          },
          reason: `ATR ratio ${(contraction * 100).toFixed(1)}%, volatility contraction — breakout expected`,
        };
      }
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min((1 - contraction) * 1.5, 1),
        metadata: {
          contraction: +contraction.toFixed(3),
          maxAtr,
          currentAtr,
          direction: 'downside',
        },
        reason: `ATR ratio ${(contraction * 100).toFixed(1)}%, volatility contraction — breakout expected`,
      };
    }

    return null;
  }
}
