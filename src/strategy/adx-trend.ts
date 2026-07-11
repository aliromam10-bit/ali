import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { adx, ema } from './indicators';

export class AdxTrendStrategy implements IStrategy {
  readonly name = 'adx_trend';
  private readonly period: number;
  private readonly strongThreshold: number;

  constructor(period = 14, strongThreshold = 25) {
    this.period = period;
    this.strongThreshold = strongThreshold;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const highs = data.candles.map((c) => c.high);
    const lows = data.candles.map((c) => c.low);
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.period * 2) return null;

    const adxValues = adx(highs, lows, closes, this.period);
    if (adxValues.length < 2) return null;

    const currentAdx = adxValues[adxValues.length - 1];
    const prevAdx = adxValues[adxValues.length - 2];

    if (currentAdx < this.strongThreshold) return null;

    const shortEma = ema(closes, 9);
    const longEma = ema(closes, 21);
    const shortVal = shortEma[shortEma.length - 1];
    const longVal = longEma[longEma.length - 1];
    if (shortVal === undefined || longVal === undefined) return null;

    const uptrend = shortVal > longVal && currentAdx > prevAdx;
    const downtrend = shortVal < longVal && currentAdx > prevAdx;

    if (uptrend) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(currentAdx / 50, 1),
        metadata: { adx: currentAdx, trend: 'uptrend' },
        reason: `ADX ${currentAdx.toFixed(1)} above threshold, EMA uptrend`,
      };
    }
    if (downtrend) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(currentAdx / 50, 1),
        metadata: { adx: currentAdx, trend: 'downtrend' },
        reason: `ADX ${currentAdx.toFixed(1)} above threshold, EMA downtrend`,
      };
    }

    return null;
  }
}
