import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';

export class VwapReversionStrategy implements IStrategy {
  readonly name = 'vwap_reversion';
  private readonly deviationThreshold: number;

  constructor(deviationThreshold = 2) {
    this.deviationThreshold = deviationThreshold;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const candles = data.candles;
    if (candles.length < 20) return null;

    let cumVwap = 0;
    let cumVolume = 0;
    for (const c of candles) {
      const typical = (c.high + c.low + c.close) / 3;
      cumVwap += typical * c.volume;
      cumVolume += c.volume;
    }
    if (cumVolume === 0) return null;
    const vwap = cumVwap / cumVolume;

    let sumSqDev = 0;
    for (const c of candles) {
      const typical = (c.high + c.low + c.close) / 3;
      sumSqDev += c.volume * (typical - vwap) ** 2;
    }
    const std = Math.sqrt(sumSqDev / cumVolume);

    const current = candles[candles.length - 1];
    const currentTypical = (current.high + current.low + current.close) / 3;
    const deviation = (currentTypical - vwap) / (std || 1);

    if (deviation <= -this.deviationThreshold) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(deviation) / (this.deviationThreshold * 2), 1),
        metadata: {
          vwap: +vwap.toFixed(4),
          deviation: +deviation.toFixed(2),
          std: +std.toFixed(4),
        },
        reason: 'Price far below VWAP — oversold, mean reversion up expected',
      };
    }
    if (deviation >= this.deviationThreshold) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.min(Math.abs(deviation) / (this.deviationThreshold * 2), 1),
        metadata: {
          vwap: +vwap.toFixed(4),
          deviation: +deviation.toFixed(2),
          std: +std.toFixed(4),
        },
        reason: 'Price far above VWAP — overbought, mean reversion down expected',
      };
    }

    return null;
  }
}
