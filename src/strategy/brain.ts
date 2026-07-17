import { type RawCandle as Candle } from '../data/types';
import { adx as computeADX, bollinger } from './indicators';
import { computeVolatility } from '../utils/helpers';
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
  private regimeCache: Map<string, { result: RegimeResult; timestamp: number }> = new Map();

  detectRegime(candles: Candle[]): RegimeResult {
    return this.detectRegimeForSymbol('default', candles);
  }

  /** Per-symbol regime detection. The cache is keyed by symbol so concurrent
   *  multi-symbol scans never return another symbol's cached regime. */
  detectRegimeForSymbol(symbol: string, candles: Candle[]): RegimeResult {
    const cached = this.regimeCache.get(symbol);
    if (cached && Date.now() - cached.timestamp < 30_000) {
      return cached.result;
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
    const volatility = computeVolatility(closes);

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
    this.regimeCache.set(symbol, { result, timestamp: Date.now() });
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
    const { middle, upper, lower } = bollinger(closes, period, 2);
    if (middle.length === 0) return 0;
    const i = middle.length - 1;
    return middle[i] > 0 ? (upper[i] - lower[i]) / middle[i] : 0;
  }
}
