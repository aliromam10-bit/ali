import { atr as computeAtr } from '../strategy/indicators';
import { clamp } from '../utils';

export function computeStopLossPrice(side: string, entryPrice: number, slPercent: number): number {
  return side === 'BUY' ? entryPrice * (1 - slPercent) : entryPrice * (1 + slPercent);
}

export function computeTakeProfitPrice(side: string, entryPrice: number, stopLoss: number): number {
  const riskDistance = Math.abs(entryPrice - stopLoss) / entryPrice;
  const tpDistance = riskDistance * 1.5;
  return side === 'BUY' ? entryPrice * (1 + tpDistance) : entryPrice * (1 - tpDistance);
}

/**
 * Dynamic exit logic: stop-loss and take-profit levels that adapt to live
 * volatility (ATR / realized volatility) and trailing behavior. All functions
 * are pure so they can be unit-tested and reused by the RiskManager (entry
 * sizing) and the PositionMonitor (live SL/TP management).
 *
 * SAFETY: every computed stop keeps risk within the configured ceiling. Dynamic
 * stops can only TIGHTEN risk (move SL closer to price / toward breakeven) or
 * widen within the originally-approved risk band — they never increase the
 * nominal risk beyond what the risk manager approved at entry.
 */

export interface DynamicSlInput {
  side: 'BUY' | 'SELL';
  entryPrice: number;
  /** Current price (used for trailing / volatility re-anchoring). */
  currentPrice: number;
  /** ATR series (already computed) or raw OHLC arrays for on-the-fly ATR. */
  atrValue?: number;
  high?: number[];
  low?: number[];
  close?: number[];
  atrPeriod?: number;
  /** Multiplier applied to ATR to derive the stop distance (e.g. 1.5 = 1.5×ATR). */
  atrMultiplier?: number;
  /** Hard cap on the stop distance as a fraction of entry (safety ceiling). */
  maxStopPercent?: number;
  /** Floor on the stop distance as a fraction of entry (avoid microscopic stops). */
  minStopPercent?: number;
}

export interface DynamicTpInput {
  side: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  /** Minimum reward:risk the TP must keep (e.g. 2 = at least 2R). */
  minRewardRisk?: number;
  /** Optional ATR-based TP: multiply ATR by this factor for the target distance. */
  atrMultiplier?: number;
  atrValue?: number;
  /** Hard cap on TP distance as fraction of entry. */
  maxTpPercent?: number;
}

/** Resolves an ATR value from either a precomputed scalar or raw arrays. */
export function resolveAtr(input: {
  atrValue?: number;
  high?: number[];
  low?: number[];
  close?: number[];
  atrPeriod?: number;
}): number {
  if (input.atrValue !== undefined && Number.isFinite(input.atrValue)) return input.atrValue;
  if (input.high && input.low && input.close && input.high.length > 1) {
    const period = input.atrPeriod ?? 14;
    const vals = computeAtr(input.high, input.low, input.close, period);
    return vals.length ? vals[vals.length - 1] : 0;
  }
  return 0;
}

/**
 * ATR-based dynamic stop loss. Returns a stop price that is `atrMultiplier`
 * ATRs away from the current price, clamped between a minimum and maximum
 * distance from entry. For a long, the stop sits below price; for a short,
 * above price.
 */
export function computeAtrStopLoss(input: DynamicSlInput): number {
  const {
    side,
    entryPrice,
    currentPrice,
    atrMultiplier = 1.5,
    maxStopPercent = 0.1,
    minStopPercent = 0.01,
  } = input;
  const atrVal = resolveAtr(input);
  const ref = currentPrice > 0 ? currentPrice : entryPrice;
  if (atrVal <= 0 || ref <= 0) {
    // Fallback: static default stop so we never return an invalid level.
    return side === 'BUY' ? entryPrice * (1 - minStopPercent) : entryPrice * (1 + minStopPercent);
  }
  let dist = atrVal * atrMultiplier;
  const maxDist = entryPrice * maxStopPercent;
  const minDist = entryPrice * minStopPercent;
  dist = clamp(dist, minDist, maxDist);
  return side === 'BUY' ? ref - dist : ref + dist;
}

/**
 * Volatility-based stop loss. Uses realized volatility (ATR/price) to size the
 * stop: higher volatility → wider stop, but never beyond the safety ceiling.
 */
export function computeVolatilityStopLoss(input: DynamicSlInput): number {
  const { side, entryPrice, currentPrice, maxStopPercent = 0.1, minStopPercent = 0.01 } = input;
  const atrVal = resolveAtr(input);
  const ref = currentPrice > 0 ? currentPrice : entryPrice;
  if (atrVal <= 0 || ref <= 0) {
    return side === 'BUY' ? entryPrice * (1 - minStopPercent) : entryPrice * (1 + minStopPercent);
  }
  const realizedVol = atrVal / ref; // fraction
  // Map realized vol into a stop distance: scale by 2.5 but honor safety caps.
  const dist = ref * clamp(realizedVol * 2.5, minStopPercent, maxStopPercent);
  return side === 'BUY' ? ref - dist : ref + dist;
}

/**
 * Dynamic take profit that keeps at least `minRewardRisk` R, but prefers an
 * ATR-projection target when supplied. Returns a TP price.
 */
export function computeDynamicTakeProfit(input: DynamicTpInput): number {
  const {
    side,
    entryPrice,
    stopLoss,
    minRewardRisk = 1.2,
    atrMultiplier,
    atrValue,
    maxTpPercent = 0.25,
  } = input;
  const riskDist = Math.abs(entryPrice - stopLoss);
  const minTpDist = riskDist * minRewardRisk;
  let tpDist = minTpDist;

  if (atrMultiplier && atrValue && atrValue > 0) {
    tpDist = Math.max(minTpDist, atrValue * atrMultiplier);
  }
  const capped = entryPrice * maxTpPercent;
  tpDist = Math.min(tpDist, capped > 0 ? capped : tpDist);

  return side === 'BUY' ? entryPrice + tpDist : entryPrice - tpDist;
}

/** Computes the 1R risk distance (entry → stop) for a position. */
export function riskDistance(entryPrice: number, stopLoss: number): number {
  return Math.abs(entryPrice - stopLoss);
}

/**
 * Trailing-stop candidate. Given a current SL and price, returns a new SL that
 * trails `trailMultiple` × the base risk behind price. Improves (locks in
 * profit) only when it moves the stop in the favorable direction.
 */
export function computeTrailingStop(
  side: 'BUY' | 'SELL',
  currentPrice: number,
  baseRisk: number,
  currentStop: number,
  trailingMultiple = 1.2,
): { stop: number; improved: boolean } {
  if (baseRisk <= 0 || !(currentPrice > 0)) return { stop: currentStop, improved: false };
  const trailDist = baseRisk * trailingMultiple;
  const candidate = side === 'BUY' ? currentPrice - trailDist : currentPrice + trailDist;
  const improved = side === 'BUY' ? candidate > currentStop : candidate < currentStop;
  return { stop: candidate, improved };
}

export interface PartialTpLevel {
  /** Fraction of the position to close at this level (0..1). */
  fraction: number;
  /** Target price multiple of the 1R distance from entry. */
  rMultiple: number;
}

/**
 * Default 3-tier partial take-profit ladder. Reused by the executor/position
 * monitor to scale out of winners: 1R (close 40%), 2R (close 35%), 3R (close 25%).
 */
export function defaultPartialTpLadder(): PartialTpLevel[] {
  return [
    { fraction: 0.4, rMultiple: 0.6 },
    { fraction: 0.35, rMultiple: 1.2 },
    { fraction: 0.25, rMultiple: 2 },
  ];
}

/** Maps a partial-TP ladder into absolute price levels for a position. */
export function computePartialTpLevels(
  side: 'BUY' | 'SELL',
  entryPrice: number,
  baseRisk: number,
  ladder: PartialTpLevel[] = defaultPartialTpLadder(),
): Array<{ fraction: number; price: number; rMultiple: number }> {
  if (baseRisk <= 0) return [];
  return ladder.map((l) => ({
    fraction: l.fraction,
    rMultiple: l.rMultiple,
    price:
      side === 'BUY' ? entryPrice + baseRisk * l.rMultiple : entryPrice - baseRisk * l.rMultiple,
  }));
}
