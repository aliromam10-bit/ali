import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { rsi } from './indicators';

export class RsiMeanReversionStrategy implements IStrategy {
  readonly name = 'rsi_mean_reversion';

  private readonly period: number;
  private readonly oversold: number;
  private readonly overbought: number;

  constructor(period = 14, oversold = 30, overbought = 70) {
    this.period = period;
    this.oversold = oversold;
    this.overbought = overbought;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.period + 5) return null;

    const rsiValues = rsi(closes, this.period);
    if (rsiValues.length < 2) return null;

    const currentRsi = rsiValues[rsiValues.length - 1];
    const prevRsi = rsiValues[rsiValues.length - 2];

    if (prevRsi <= this.oversold && currentRsi > this.oversold) {
      const confidence = Math.min(
        1,
        Math.max(0, 1 - (currentRsi - this.oversold) / (50 - this.oversold)),
      );
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence,
        metadata: { rsi: currentRsi, threshold: this.oversold, regime: 'oversold' },
        reason: `RSI crossed above oversold (was ${prevRsi.toFixed(1)}, now ${currentRsi.toFixed(1)})`,
      };
    }

    if (prevRsi >= this.overbought && currentRsi < this.overbought) {
      const confidence = Math.min(
        1,
        Math.max(0, 1 - (this.overbought - currentRsi) / (this.overbought - 50)),
      );
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence,
        metadata: { rsi: currentRsi, threshold: this.overbought, regime: 'overbought' },
        reason: `RSI crossed below overbought (was ${prevRsi.toFixed(1)}, now ${currentRsi.toFixed(1)})`,
      };
    }

    return null;
  }
}
