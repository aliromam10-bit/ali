import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { roc, ema } from './indicators';

export class RocMomentumStrategy implements IStrategy {
  readonly name = 'roc_momentum';
  private readonly period: number;
  private readonly signalPeriod: number;
  private readonly threshold: number;

  constructor(period = 10, signalPeriod = 5, threshold = 2) {
    this.period = period;
    this.signalPeriod = signalPeriod;
    this.threshold = threshold;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const closes = data.candles.map((c) => c.close);
    if (closes.length < this.period + this.signalPeriod + 3) return null;

    const rocValues = roc(closes, this.period);
    if (rocValues.length < this.signalPeriod + 2) return null;

    const rocSignal = ema(rocValues, this.signalPeriod);
    const currentRoc = rocValues[rocValues.length - 1];
    const prevRoc = rocValues[rocValues.length - 2];
    const currentSignal = rocSignal[rocSignal.length - 1];

    if (prevRoc <= -this.threshold && currentRoc > currentSignal) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(currentRoc) / 20, 1),
        metadata: { roc: currentRoc, signal: currentSignal, turning: 'up' },
        reason: `ROC turned positive (${currentRoc.toFixed(1)}%), upward momentum`,
      };
    }
    if (prevRoc >= this.threshold && currentRoc < currentSignal) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(currentRoc) / 20, 1),
        metadata: { roc: currentRoc, signal: currentSignal, turning: 'down' },
        reason: `ROC turned negative (${currentRoc.toFixed(1)}%), downward momentum`,
      };
    }

    return null;
  }
}
