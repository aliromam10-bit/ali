import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { bollinger, rsi } from './indicators';

export class BollingerReversionStrategy implements IStrategy {
  readonly name = 'bollinger_reversion';
  private readonly period: number;
  private readonly stdDev: number;

  constructor(period = 20, stdDev = 2) {
    this.period = period;
    this.stdDev = stdDev;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.period + 5) return null;

    const bands = bollinger(closes, this.period, this.stdDev);
    if (bands.upper.length < 2) return null;

    const currentClose = closes[closes.length - 1];
    const prevClose = closes[closes.length - 2];
    const upper = bands.upper[bands.upper.length - 1];
    const lower = bands.lower[bands.lower.length - 1];
    const middle = bands.middle[bands.middle.length - 1];
    const prevUpper = bands.upper[bands.upper.length - 2];
    const prevLower = bands.lower[bands.lower.length - 2];

    const squeezePrev = prevUpper - prevLower;
    const squeezeCurr = upper - lower;
    const squeezing = squeezeCurr < squeezePrev * 0.9;

    if (squeezing) {
      return null;
    }

    const rsiValues = rsi(closes, 14);
    const currentRsi = rsiValues[rsiValues.length - 1];

    const bandWidth = upper - lower;

    if (currentClose <= lower && prevClose > prevLower) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence:
          bandWidth === 0 ? 0 : Math.min(Math.abs((lower - currentClose) / bandWidth) * 5, 1),
        metadata: { close: currentClose, lower, middle, upper, rsi: currentRsi, touch: 'lower' },
        reason: 'Price touched lower Bollinger Band, bounce expected',
      };
    }
    if (currentClose >= upper && prevClose < prevUpper) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence:
          bandWidth === 0 ? 0 : Math.min(Math.abs((currentClose - upper) / bandWidth) * 5, 1),
        metadata: { close: currentClose, lower, middle, upper, rsi: currentRsi, touch: 'upper' },
        reason: 'Price touched upper Bollinger Band, reversal expected',
      };
    }

    return null;
  }
}
