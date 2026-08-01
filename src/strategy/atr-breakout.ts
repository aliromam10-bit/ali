import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { atr } from './indicators';

export class AtrBreakoutStrategy implements IStrategy {
  readonly name = 'atr_breakout';
  private readonly period: number;
  private readonly multiplier: number;

  constructor(period = 14, multiplier = 1.5) {
    this.period = period;
    this.multiplier = multiplier;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const highs = data.candles.map((c) => c.high);
    const lows = data.candles.map((c) => c.low);
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.period + 5) return null;

    const atrValues = atr(highs, lows, closes, this.period);
    if (atrValues.length < 2) return null;

    const currentAtr = atrValues[atrValues.length - 1];
    const prevAtr = atrValues[atrValues.length - 2];
    const currentClose = closes[closes.length - 1];
    const prevClose = closes[closes.length - 2];

    const lookbackHigh = Math.max(...highs.slice(-(this.period + 1), -1));
    const lookbackLow = Math.min(...lows.slice(-(this.period + 1), -1));

    if (currentClose > lookbackHigh && currentClose > prevClose + currentAtr * this.multiplier) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(currentClose - lookbackHigh) / currentAtr, 1),
        metadata: { atr: currentAtr, breakout: 'upside', range: lookbackHigh - lookbackLow },
        reason: `Price broke above ATR channel (${currentAtr.toFixed(2)})`,
      };
    }
    if (currentClose < lookbackLow && currentClose < prevClose - currentAtr * this.multiplier) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(lookbackLow - currentClose) / currentAtr, 1),
        metadata: { atr: currentAtr, breakout: 'downside', range: lookbackHigh - lookbackLow },
        reason: `Price broke below ATR channel (${currentAtr.toFixed(2)})`,
      };
    }

    if (currentAtr < prevAtr * 0.8) {
      return {
        type: 'HOLD',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: 0.6,
        metadata: { atr: currentAtr, prevAtr, contraction: true },
        reason: 'ATR contracting, no breakout',
      };
    }

    return null;
  }
}
