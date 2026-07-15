import { type RawCandle } from '../data/types';
import { adx } from '../strategy/indicators';
import { type AlphaRegime, type RegimeResult } from './types';

/**
 * Expanded regime detector covering five regimes so the ensemble can switch
 * between trending, ranging, volatile, low-volume and (proxy) news-driven
 * strategies. News detection is a heuristic: an abnormal volatility + volume
 * spike with no sustained trend is treated as news_driven (a real news feed
 * would replace this proxy).
 */
export class RegimeDetector {
  private cache: { result: RegimeResult; timestamp: number; lastTs: number } | null = null;
  private readonly cacheTtlMs = 30_000;

  detect(
    candles: RawCandle[],
    opts?: { relativeVolume?: number; fundingSpike?: boolean },
  ): RegimeResult {
    const lastTs = candles.length ? candles[candles.length - 1].timestamp : 0;
    if (
      this.cache &&
      this.cache.lastTs === lastTs &&
      Date.now() - this.cache.timestamp < this.cacheTtlMs
    ) {
      return this.cache.result;
    }
    const empty: RegimeResult = {
      regime: 'ranging',
      adx: 0,
      bbWidth: 0,
      volatility: 0,
      relativeVolume: opts?.relativeVolume ?? 1,
      fundingSpike: opts?.fundingSpike ?? false,
    };
    if (candles.length < 30) {
      this.cache = { result: empty, timestamp: Date.now(), lastTs };
      return empty;
    }

    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const volumes = candles.map((c) => c.volume);

    const adxVals = adx(highs, lows, closes, 14);
    const adxVal = adxVals.length > 0 ? adxVals[adxVals.length - 1] : 0;
    const bbWidth = this.bbWidth(closes, 20);
    const volatility = this.volatility(closes);
    const relVol = this.relativeVolume(volumes);

    const regime = this.classify(
      adxVal,
      bbWidth,
      volatility,
      relVol,
      opts?.fundingSpike ?? false,
      closes,
    );

    const result: RegimeResult = {
      regime,
      adx: +adxVal.toFixed(2),
      bbWidth: +bbWidth.toFixed(4),
      volatility: +volatility.toFixed(4),
      relativeVolume: +relVol.toFixed(2),
      fundingSpike: opts?.fundingSpike ?? false,
    };
    this.cache = { result, timestamp: Date.now(), lastTs };
    return result;
  }

  private classify(
    adxVal: number,
    bbWidth: number,
    volatility: number,
    relVol: number,
    fundingSpike: boolean,
    closes: number[],
  ): AlphaRegime {
    // Low-volume market: thin participation, no decisive move.
    if (relVol < 0.5 && volatility < 0.01 && adxVal < 20) {
      return 'low_volume';
    }

    const trendingUp =
      adxVal > 25 && closes[closes.length - 1] > closes[Math.floor(closes.length / 2)];
    const trendingDown =
      adxVal > 25 && closes[closes.length - 1] < closes[Math.floor(closes.length / 2)];

    // News-driven proxy: extreme volatility/volume with no clear directional trend.
    if ((volatility > 0.05 || relVol > 4) && adxVal < 20) {
      return 'news_driven';
    }
    if (fundingSpike && volatility > 0.03) {
      return 'news_driven';
    }

    if (trendingUp) return 'trending_up';
    if (trendingDown) return 'trending_down';
    if (bbWidth > 0.06 && volatility > 0.03) return 'volatile';
    return 'ranging';
  }

  private bbWidth(closes: number[], period = 20): number {
    if (closes.length < period) return 0;
    const slice = closes.slice(-period);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const std = Math.sqrt(slice.reduce((s, v) => s + (v - mean) ** 2, 0) / period);
    return mean > 0 ? (2 * std) / mean : 0;
  }

  private volatility(closes: number[]): number {
    if (closes.length < 2) return 0;
    const returns: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      returns.push(Math.abs(closes[i] - closes[i - 1]) / closes[i - 1]);
    }
    return returns.reduce((a, b) => a + b, 0) / returns.length;
  }

  private relativeVolume(volumes: number[]): number {
    if (volumes.length < 20) return 1;
    const recent = volumes.slice(-5);
    const baseline = volumes.slice(-25, -5);
    const avgRecent = recent.reduce((a, b) => a + b, 0) / recent.length;
    const avgBase = baseline.reduce((a, b) => a + b, 0) / baseline.length;
    return avgBase > 0 ? avgRecent / avgBase : 1;
  }
}
