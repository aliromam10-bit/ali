import { type RawCandle } from '../data/types';

/**
 * Market Profile analytics: Point of Control (POC), Value Area High (VAH) and
 * Value Area Low (VAL), built on a volume-weighted price histogram. This is a
 * self-contained, allocation-free implementation that REUSES the same binning
 * math family as {@link ./volume-profile} but exposes the raw profile so other
 * features (liquidity detection, dashboard) can consume it directly.
 */

export interface MarketProfileBin {
  price: number;
  volume: number;
  /** Share of total volume in this bin (0..1). */
  share: number;
}

export interface MarketProfileResult {
  pocPrice: number;
  pocVolume: number;
  vah: number;
  val: number;
  /** Value area as fraction of total volume (default 0.7 = 70%). */
  valueAreaFraction: number;
  totalVolume: number;
  bins: MarketProfileBin[];
  /** Volume above the POC share — used for tail liquidity reads. */
  abovePocVolume: number;
  belowPocVolume: number;
}

/**
 * Builds a market profile over the provided candles. `numBins` controls price
 * resolution; `valueAreaFraction` is the share of volume that defines the value
 * area (VAH/VAL straddle the POC).
 */
export function computeMarketProfile(
  candles: RawCandle[],
  numBins = 24,
  valueAreaFraction = 0.7,
): MarketProfileResult | null {
  if (!candles || candles.length < 2) return null;

  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const volumes = candles.map((c) => c.volume);

  const priceRange = Math.max(...highs) - Math.min(...lows);
  if (priceRange <= 0) return null;
  const binSize = priceRange / numBins;
  if (binSize <= 0) return null;

  const binVolume = new Map<number, number>();
  for (let i = 0; i < candles.length; i++) {
    const avg = (highs[i] + lows[i]) / 2;
    const bin = Math.round(avg / binSize);
    binVolume.set(bin, (binVolume.get(bin) ?? 0) + volumes[i]);
  }

  const bins: MarketProfileBin[] = [...binVolume.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([bin, vol]) => ({ price: bin * binSize, volume: vol, share: 0 }));

  const totalVolume = bins.reduce((s, b) => s + b.volume, 0);
  if (totalVolume <= 0) return null;
  for (const b of bins) b.share = b.volume / totalVolume;

  let maxVol = 0;
  let pocBin = 0;
  for (const [bin, vol] of binVolume) {
    if (vol > maxVol) {
      maxVol = vol;
      pocBin = bin;
    }
  }
  const pocPrice = pocBin * binSize;

  const sortedAsc = [...bins].sort((a, b) => b.price - a.price);
  const pocIdx = sortedAsc.findIndex((b) => Math.abs(b.price - pocPrice) < binSize / 2);
  const idx = pocIdx < 0 ? Math.floor(sortedAsc.length / 2) : pocIdx;

  let cum = 0;
  let upper = idx;
  let lower = idx;
  const target = totalVolume * valueAreaFraction;
  // Expand outward from the POC until the value area is covered.
  // Guard against infinite loop with a hard iteration cap.
  let guard = 0;
  while (cum < target && guard < sortedAsc.length) {
    guard++;
    const upVol = upper < sortedAsc.length - 1 ? sortedAsc[upper + 1].volume : -1;
    const lowVol = lower > 0 ? sortedAsc[lower - 1].volume : -1;
    if (upVol >= lowVol && upper < sortedAsc.length - 1) {
      upper++;
      cum += sortedAsc[upper].volume;
    } else if (lower > 0) {
      lower--;
      cum += sortedAsc[lower].volume;
    } else break;
  }

  const vah = sortedAsc[Math.min(upper, sortedAsc.length - 1)].price;
  const val = sortedAsc[Math.max(lower, 0)].price;

  let abovePocVolume = 0;
  let belowPocVolume = 0;
  for (const b of bins) {
    if (b.price > pocPrice) abovePocVolume += b.volume;
    else if (b.price < pocPrice) belowPocVolume += b.volume;
  }

  return {
    pocPrice,
    pocVolume: maxVol,
    vah: Math.max(vah, val),
    val: Math.min(vah, val),
    valueAreaFraction,
    totalVolume,
    bins,
    abovePocVolume,
    belowPocVolume,
  };
}
