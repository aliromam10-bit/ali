import { type RawCandle } from '../data/types';
import { type Series, toSeries } from '../strategy/confirmations';
import { computeMarketProfile } from '../analysis/market-profile';

/**
 * Extended Smart-Money-Concepts analytics: improved Fair Value Gap (FVG)
 * detection with mitigation tracking + confidence scoring, and Order Block (OB)
 * scoring that ranks blocks by size, displacement, and proximity to the POC.
 *
 * Reuses the existing swing/series infrastructure from `confirmations` and the
 * market-profile math so there is no duplicated indicator logic.
 */

export type FvgDirection = 'bull' | 'bear';

export interface FvgGap {
  /** Index of the bar at which the gap is "violated"/measured (bar i). */
  index: number;
  direction: FvgDirection;
  /** Gap low (bull) / high (bear). */
  gapLow: number;
  /** Gap high (bull) / low (bear). */
  gapHigh: number;
  /** Candle that created the gap (i-2). */
  originIndex: number;
  originHigh: number;
  originLow: number;
  /** True once price has returned into the gap (mitigated). */
  mitigated: boolean;
  /** Confidence 0..1 based on gap size relative to ATR-like range. */
  confidence: number;
}

/** Detects 3-candle fair value gaps and tracks whether they have been filled. */
export function detectFairValueGaps(
  candles: RawCandle[],
  options: { lookback?: number; minGapPercent?: number } = {},
): FvgGap[] {
  const { lookback = 60, minGapPercent = 0 } = options;
  if (!candles || candles.length < 3) return [];
  const window = lookback ? candles.slice(-lookback) : candles;
  const highs = window.map((c) => c.high);
  const lows = window.map((c) => c.low);
  const gaps: FvgGap[] = [];
  const n = highs.length;

  for (let i = n - 1; i >= 2; i--) {
    const originHigh = highs[i - 2];
    const originLow = lows[i - 2];
    const gapLow = lows[i];
    const gapHigh = highs[i];
    const range = Math.abs(originHigh - originLow) || 1;

    let direction: FvgDirection | null = null;
    if (originHigh < gapLow)
      direction = 'bull'; // gap up
    else if (originLow > gapHigh) direction = 'bear'; // gap down
    if (!direction) continue;

    const gapSize = direction === 'bull' ? gapLow - originHigh : originLow - gapHigh;
    if (gapSize / range < minGapPercent) continue;

    // Mitigation: any bar AFTER the gap bar that trades back into the gap
    // region fills it. The gap bar itself is the origin of the imbalance.
    let mitigated = false;
    for (let j = i + 1; j < n; j++) {
      if (direction === 'bull' && lows[j] <= gapLow && highs[j] >= originHigh) {
        mitigated = true;
        break;
      }
      if (direction === 'bear' && highs[j] >= gapHigh && lows[j] <= originLow) {
        mitigated = true;
        break;
      }
    }

    gaps.push({
      index: i,
      direction,
      gapLow,
      gapHigh,
      originIndex: i - 2,
      originHigh,
      originLow,
      mitigated,
      confidence: Math.min(1, gapSize / range),
    });
  }
  return gaps;
}

export interface OrderBlockScore {
  index: number;
  direction: 'bull' | 'bear';
  /** Body low (bull OB) / high (bear OB). */
  level: number;
  /** Proximity 0..1 to the current price (higher = closer). */
  proximity: number;
  /** 0..1 — how strongly price displaced away after the block formed. */
  displacement: number;
  /** 0..1 — volume of the block relative to recent average. */
  volumeStrength: number;
  /** 0..1 — proximity to the value-area POC (liquidity confluence). */
  pocConfluence: number;
  /** Composite 0..1 score used for ranking. */
  score: number;
}

/**
 * Scores order blocks using 4 factors: displacement after the block, block
 * volume vs average, proximity to current price, and confluence with the
 * market-profile POC. Reuses {@link computeMarketProfile} for the POC read.
 */
export function scoreOrderBlocks(
  candles: RawCandle[],
  options: { lookback?: number } = {},
): OrderBlockScore[] {
  const { lookback = 60 } = options;
  if (!candles || candles.length < 10) return [];
  const window = lookback ? candles.slice(-lookback) : candles;
  const s: Series = toSeries(window);
  const { open, close, low, high, volume } = s;
  const n = close.length;

  const avgVol = volume.length >= 20 ? volume.slice(-20).reduce((a, b) => a + b, 0) / 20 : 0;
  const lastPrice = close[n - 1];

  const profile = computeMarketProfile(window, 24, 0.7);
  const poc = profile?.pocPrice ?? lastPrice;

  const blocks: OrderBlockScore[] = [];

  for (let i = n - 8; i >= Math.max(2, n - 20); i--) {
    const bodyBull = open[i] < close[i];
    const bodyBear = open[i] > close[i];
    const movedUp = i + 1 < n && close[i + 1] > high[i] * 1.005;
    const movedDown = i + 1 < n && close[i + 1] < low[i] * 0.995;

    let direction: 'bull' | 'bear' | null = null;
    let level = 0;
    if (bodyBear && movedUp) {
      direction = 'bull';
      level = low[i];
    } else if (bodyBull && movedDown) {
      direction = 'bear';
      level = high[i];
    }
    if (!direction) continue;

    // Displacement: how far price travelled away from the block in the next bars.
    let displacement = 0;
    if (i + 2 < n) {
      const move = direction === 'bull' ? close[i + 2] - level : level - close[i + 2];
      const refRange = high[i] - low[i] || 1;
      displacement = Math.min(1, Math.abs(move) / (refRange * 4));
    }
    const volStrength = avgVol > 0 ? Math.min(1, volume[i] / avgVol) : 0.5;
    const proxDist = Math.abs(lastPrice - level);
    const proximity = lastPrice > 0 ? Math.max(0, 1 - proxDist / lastPrice) : 0.5;
    const pocConfluence =
      poc > 0 ? Math.max(0, 1 - Math.abs(level - poc) / (poc * 0.02 || 1)) : 0.5;

    const score = Math.max(
      0,
      Math.min(1, displacement * 0.4 + volStrength * 0.2 + proximity * 0.2 + pocConfluence * 0.2),
    );

    blocks.push({
      index: i,
      direction,
      level,
      proximity,
      displacement,
      volumeStrength: volStrength,
      pocConfluence,
      score,
    });
  }

  return blocks.sort((a, b) => b.score - a.score);
}
