import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { ema } from './indicators';

export class EmaCrossoverStrategy implements IStrategy {
  readonly name = 'ema_crossover';

  private readonly shortPeriod: number;
  private readonly longPeriod: number;

  constructor(shortPeriod = 9, longPeriod = 21) {
    this.shortPeriod = shortPeriod;
    this.longPeriod = longPeriod;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.longPeriod + 5) return null;

    const shortEma = ema(closes, this.shortPeriod);
    const longEma = ema(closes, this.longPeriod);

    const shortVal = shortEma[shortEma.length - 1];
    const longVal = longEma[longEma.length - 1];
    const prevShort = shortEma[shortEma.length - 2];
    const prevLong = longEma[longEma.length - 2];

    if (prevShort === undefined || prevLong === undefined) return null;

    const prevDiff = prevShort - prevLong;
    const currDiff = shortVal - longVal;

    if (prevDiff <= 0 && currDiff > 0) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(0.85, 0.6 + (Math.abs(currDiff) / longVal) * 50),
        metadata: { shortEma: shortVal, longEma: longVal, crossover: 'bullish' },
        reason: `fast EMA (${this.shortPeriod}) crossed above slow EMA (${this.longPeriod})`,
      };
    }

    if (prevDiff >= 0 && currDiff < 0) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(0.85, 0.6 + (Math.abs(currDiff) / longVal) * 50),
        metadata: { shortEma: shortVal, longEma: longVal, crossover: 'bearish' },
        reason: `fast EMA (${this.shortPeriod}) crossed below slow EMA (${this.longPeriod})`,
      };
    }

    return null;
  }
}
