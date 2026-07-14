import { type RawCandle as Candle } from '../data/types';
import { adx as computeADX } from './indicators';
import {
  TREND_STRATEGIES,
  MEAN_REVERSION_STRATEGIES,
  VOLATILITY_STRATEGIES,
} from '../config/trading';

export type MarketRegime = 'trending_up' | 'trending_down' | 'ranging' | 'volatile';

export interface RegimeResult {
  regime: MarketRegime;
  adx: number;
  bbWidth: number;
  volatility: number;
}

export class Brain {
  private regimeCache: { result: RegimeResult; timestamp: number } | null = null;

  detectRegime(candles: Candle[]): RegimeResult {
    if (this.regimeCache && Date.now() - this.regimeCache.timestamp < 30_000) {
      return this.regimeCache.result;
    }
    if (candles.length < 30) {
      return { regime: 'ranging', adx: 0, bbWidth: 0, volatility: 0 };
    }

    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);

    const adxVals = computeADX(highs, lows, closes, 14);
    const adx = adxVals.length > 0 ? adxVals[adxVals.length - 1] : 0;
    const bbWidth = this.computeBBWidth(closes);
    const volatility = this.computeVolatility(closes);

    let regime: MarketRegime;
    if (adx > 25 && closes[closes.length - 1] > closes[Math.floor(closes.length / 2)]) {
      regime = 'trending_up';
    } else if (adx > 25 && closes[closes.length - 1] < closes[Math.floor(closes.length / 2)]) {
      regime = 'trending_down';
    } else if (bbWidth > 0.06 && volatility > 0.03) {
      regime = 'volatile';
    } else {
      regime = 'ranging';
    }

    const result: RegimeResult = { regime, adx, bbWidth, volatility };
    this.regimeCache = { result, timestamp: Date.now() };
    return result;
  }

  getAdaptiveWeight(strategyName: string, baseWeight: number, regime: MarketRegime): number {
    const inTrend = TREND_STRATEGIES.includes(strategyName);
    const inReversion = MEAN_REVERSION_STRATEGIES.includes(strategyName);
    const inVolatility = VOLATILITY_STRATEGIES.includes(strategyName);
    const trending = regime === 'trending_up' || regime === 'trending_down';

    let regimeMultiplier = 1;
    if (
      (trending && inTrend) ||
      (regime === 'ranging' && inReversion) ||
      (regime === 'volatile' && inVolatility)
    ) {
      regimeMultiplier = 1.3;
    } else if ((trending && inReversion) || (regime === 'ranging' && inTrend)) {
      regimeMultiplier = 0.6;
    }

    return +(baseWeight * regimeMultiplier).toFixed(4);
  }

  private computeBBWidth(closes: number[], period = 20): number {
    if (closes.length < period) return 0;
    const slice = closes.slice(-period);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const std = Math.sqrt(slice.reduce((sum, v) => sum + (v - mean) ** 2, 0) / period);
    return mean > 0 ? (2 * std) / mean : 0;
  }

  private computeVolatility(closes: number[]): number {
    if (closes.length < 2) return 0;
    const returns = [];
    for (let i = 1; i < closes.length; i++) {
      returns.push(Math.abs(closes[i] - closes[i - 1]) / closes[i - 1]);
    }
    return returns.reduce((a, b) => a + b, 0) / returns.length;
  }
}
