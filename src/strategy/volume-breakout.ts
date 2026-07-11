import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { sma } from './indicators';

export class VolumeBreakoutStrategy implements IStrategy {
  readonly name = 'volume_breakout';

  private readonly lookback: number;
  private readonly volumeMultiplier: number;

  constructor(lookback = 20, volumeMultiplier = 1.5) {
    this.lookback = lookback;
    this.volumeMultiplier = volumeMultiplier;
  }

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const candles = data.candles;
    if (candles.length < this.lookback + 5) return null;

    const current = candles[candles.length - 1];
    const prev = candles[candles.length - 2];
    if (!current || !prev) return null;

    const volumes = candles.map((c) => c.volume);
    const avgVolume = sma(volumes, this.lookback);
    const currentAvgVolume = avgVolume[avgVolume.length - 1];
    if (!currentAvgVolume || currentAvgVolume === 0) return null;

    const volumeConfirmed = current.volume >= currentAvgVolume * this.volumeMultiplier;

    const recentHigh = Math.max(...candles.slice(-this.lookback - 1, -1).map((c) => c.high));
    const recentLow = Math.min(...candles.slice(-this.lookback - 1, -1).map((c) => c.low));

    if (volumeConfirmed && current.close > recentHigh && current.close > prev.close) {
      const strength = Math.min((current.close - recentHigh) / recentHigh / 0.02, 1);
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.max(0, strength),
        metadata: {
          breakoutPrice: current.close,
          resistance: recentHigh,
          volume: current.volume,
          avgVolume: currentAvgVolume,
          direction: 'upside',
        },
        reason: `Volume surge ${(current.volume / currentAvgVolume).toFixed(1)}x average with price breakout`,
      };
    }

    if (volumeConfirmed && current.close < recentLow && current.close < prev.close) {
      const strength = Math.min((recentLow - current.close) / recentLow / 0.02, 1);
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.max(0, strength),
        metadata: {
          breakoutPrice: current.close,
          support: recentLow,
          volume: current.volume,
          avgVolume: currentAvgVolume,
          direction: 'downside',
        },
        reason: `Volume surge ${(current.volume / currentAvgVolume).toFixed(1)}x average with price breakout`,
      };
    }

    return null;
  }
}
