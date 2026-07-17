import { type RawCandle } from '../data/types';

/**
 * Advanced Order-Flow analytics: Cumulative Volume Delta (CVD), per-bar Delta,
 * and Volume Imbalance. All functions are pure and operate on raw OHLCV so they
 * can be reused by strategies, the dashboard, and the backtester.
 *
 *  - CVD     : running sum of (buy volume - sell volume) across the window.
 *  - Delta   : per-bar buy/sell imbalance (close above/below bar midpoint).
 *  - VIM     : Volume Imbalance Metric — share of volume on the aggressive side.
 */

export interface OrderFlowBar {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** Signed delta for this bar (buyVol - sellVol). */
  delta: number;
  /** Cumulative delta up to and including this bar. */
  cvd: number;
  /** Aggressive buy volume estimate for this bar. */
  buyVolume: number;
  /** Aggressive sell volume estimate for this bar. */
  sellVolume: number;
}

export interface OrderFlowResult {
  bars: OrderFlowBar[];
  /** Final cumulative volume delta. */
  cvd: number;
  /** Per-bar delta series (aligned with `bars`). */
  deltaSeries: number[];
  /** CVD series (running). */
  cvdSeries: number[];
  /** Net delta over the window (last CVD - first CVD). */
  netDelta: number;
  /** Average absolute delta per bar (activity). */
  avgAbsDelta: number;
  /** Direction of the CVD trend: 1 up, -1 down, 0 flat. */
  cvdTrend: number;
  /** Volume imbalance metric in [-1, 1]; positive = buy dominance. */
  imbalance: number;
  /** True when price and CVD diverge (hidden momentum). */
  diverging: boolean;
}

/** Split a bar's volume into buy/sell using the close-vs-range heuristic. */
export function splitVolume(
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
): { buyVolume: number; sellVolume: number } {
  if (volume <= 0) return { buyVolume: 0, sellVolume: 0 };
  if (high <= low) {
    // Doji / zero-range bar: split evenly (no directional pressure).
    return { buyVolume: volume / 2, sellVolume: volume / 2 };
  }
  const range = high - low;
  const mid = (high + low) / 2;
  // Map the close's position within the bar's range to a buy ratio in [0,1],
  // centered at 0.5 when the close sits exactly at the midpoint. A close above
  // the midpoint is net-buy, below is net-sell — symmetric and never inverted.
  const buyRatio = Math.max(0, Math.min(1, 0.5 + ((close - mid) / range) * 0.5));
  return { buyVolume: volume * buyRatio, sellVolume: volume * (1 - buyRatio) };
}

/**
 * Computes the full order-flow profile for a candle window. `lookback` limits
 * how many trailing bars are considered (most recent N). Returns `null` when
 * there is not enough data.
 */
export function computeOrderFlow(candles: RawCandle[], lookback?: number): OrderFlowResult | null {
  if (!candles || candles.length < 2) return null;

  const window = lookback ? candles.slice(-lookback) : candles;
  const bars: OrderFlowBar[] = [];
  let cvd = 0;
  let firstCvd = 0;
  let absSum = 0;
  let buyVolTotal = 0;
  let sellVolTotal = 0;

  window.forEach((c, i) => {
    const { buyVolume, sellVolume } = splitVolume(c.open, c.high, c.low, c.close, c.volume);
    const delta = buyVolume - sellVolume;
    if (i === 0) firstCvd = cvd;
    cvd += delta;
    absSum += Math.abs(delta);
    buyVolTotal += buyVolume;
    sellVolTotal += sellVolume;
    bars.push({
      timestamp: c.timestamp,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      delta,
      cvd,
      buyVolume,
      sellVolume,
    });
  });

  const deltaSeries = bars.map((b) => b.delta);
  const cvdSeries = bars.map((b) => b.cvd);
  const netDelta = cvd - firstCvd;
  const avgAbsDelta = bars.length > 0 ? absSum / bars.length : 0;

  // CVD trend via simple slope over the last third of the window.
  const trendSlice = cvdSeries.slice(Math.floor(cvdSeries.length / 3));
  let cvdTrend = 0;
  if (trendSlice.length >= 2) {
    const slope = trendSlice[trendSlice.length - 1] - trendSlice[0];
    cvdTrend = slope > 0 ? 1 : slope < 0 ? -1 : 0;
  }

  const totalVol = buyVolTotal + sellVolTotal;
  const imbalance = totalVol > 0 ? (buyVolTotal - sellVolTotal) / totalVol : 0;

  // Divergence: price rises but CVD falls (bearish) or vice versa.
  const firstPrice = window[0].close;
  const lastPrice = window[window.length - 1].close;
  const priceUp = lastPrice > firstPrice;
  const diverging = (priceUp && netDelta < 0) || (!priceUp && netDelta > 0);

  return {
    bars,
    cvd,
    deltaSeries,
    cvdSeries,
    netDelta,
    avgAbsDelta,
    cvdTrend,
    imbalance,
    diverging,
  };
}

/**
 * Volume Imbalance: compares the volume traded at the bid vs ask over a window
 * using the per-bar split. Returns a normalized score in [-1, 1] (positive =
 * aggressive buying) plus per-bar detail. Reuses {@link computeOrderFlow}.
 */
export function volumeImbalance(
  candles: RawCandle[],
  lookback?: number,
): {
  score: number;
  buyVolume: number;
  sellVolume: number;
  ratio: number;
} | null {
  const flow = computeOrderFlow(candles, lookback);
  if (!flow) return null;
  const buyVolume = flow.bars.reduce((s, b) => s + b.buyVolume, 0);
  const sellVolume = flow.bars.reduce((s, b) => s + b.sellVolume, 0);
  const total = buyVolume + sellVolume;
  const score = total > 0 ? (buyVolume - sellVolume) / total : 0;
  const ratio = sellVolume > 0 ? buyVolume / sellVolume : buyVolume > 0 ? Infinity : 1;
  return { score, buyVolume, sellVolume, ratio };
}
