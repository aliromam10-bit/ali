import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { obv, ema } from './indicators';

export class ObvConfirmationStrategy implements IStrategy {
  readonly name = 'obv_confirmation';
  private readonly obvPeriod: number;
  private readonly signalPeriod: number;

  constructor(obvPeriod = 14, signalPeriod = 9) {
    this.obvPeriod = obvPeriod;
    this.signalPeriod = signalPeriod;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const closes = data.candles.map((c) => c.close);
    const volumes = data.candles.map((c) => c.volume);
    if (closes.length < this.obvPeriod + this.signalPeriod + 3) return null;

    const obvValues = obv(closes, volumes);
    if (obvValues.length < this.obvPeriod + 2) return null;

    const obvEma = ema(obvValues, this.signalPeriod);
    const currentObv = obvValues[obvValues.length - 1];
    const prevObv = obvValues[obvValues.length - 2];
    const currentObvEma = obvEma[obvEma.length - 1];

    const currentClose = closes[closes.length - 1];
    const prevClose = closes[closes.length - 2];

    const priceUp = currentClose > prevClose;
    const obvUp = currentObv > prevObv;
    const divergence = priceUp !== obvUp;

    if (divergence) {
      if (priceUp && !obvUp) {
        return {
          type: 'SELL',
          symbol,
          timestamp: Date.now(),
          strategy: this.name,
          confidence: 0.6,
          metadata: { obv: currentObv, obvEma: currentObvEma, divergence: 'bearish' },
          reason: 'OBV diverging from price (bearish)',
        };
      }
      if (!priceUp && obvUp) {
        return {
          type: 'BUY',
          symbol,
          timestamp: Date.now(),
          strategy: this.name,
          confidence: 0.6,
          metadata: { obv: currentObv, obvEma: currentObvEma, divergence: 'bullish' },
          reason: 'OBV diverging from price (bullish)',
        };
      }
    }

    if (currentObv > currentObvEma && prevObv <= obvValues[obvValues.length - 3]) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: 0.5,
        metadata: { obv: currentObv, obvEma: currentObvEma, cross: 'bullish' },
        reason: 'OBV crossed above EMA — bullish momentum',
      };
    }
    if (currentObv < currentObvEma && prevObv >= obvValues[obvValues.length - 3]) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: 0.5,
        metadata: { obv: currentObv, obvEma: currentObvEma, cross: 'bearish' },
        reason: 'OBV crossed below EMA — bearish momentum',
      };
    }

    return null;
  }
}
