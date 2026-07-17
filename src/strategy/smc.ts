import { type RawCandle } from '../data/types';
import {
  type Series,
  type Swing,
  findSwings,
  toSeries,
  ok,
  none,
  type ConfResult,
} from './confirmations';

/**
 * Extended Smart-Money-Concepts module.
 *
 * Implements the SMC building blocks that the core confirmation engine did NOT
 * yet cover, reusing its swing/series infrastructure (no duplicated math):
 *  - Breaker Blocks          (failed order block that flips polarity)
 *  - Equal Highs / Lows      (liquidity pools)
 *  - Mitigation Blocks       (retest of an OB that was never fully traded)
 *  - Inducement              (short-term liquidity grab that baits traders)
 *  - Premium / Discount      (50% retracement zone within a leg's range)
 *  - Wyckoff Spring/Upthrust (accumulation / distribution trap)
 *
 * Each function returns a {@link ConfResult} with the same shape the
 * confirmation engine consumes, so they drop straight into its pipeline.
 */

// ---------------------------------------------------------------------------
// 14) Equal Highs / Equal Lows — classic liquidity pools
// ---------------------------------------------------------------------------
export function equalHighsLows(swings: Swing[]): ConfResult {
  const highs = swings.filter((s) => s.type === 'high').slice(-4);
  const lows = swings.filter((s) => s.type === 'low').slice(-4);

  for (let i = 0; i < highs.length - 1; i++) {
    const a = highs[i].price;
    const b = highs[i + 1].price;
    if (a > 0 && Math.abs(a - b) / a < 0.0015) {
      return ok('Equal Highs', 'bear', 0.7, `liquidity pool @ ${b.toFixed(2)}`);
    }
  }
  for (let i = 0; i < lows.length - 1; i++) {
    const a = lows[i].price;
    const b = lows[i + 1].price;
    if (a > 0 && Math.abs(a - b) / a < 0.0015) {
      return ok('Equal Lows', 'bull', 0.7, `liquidity pool @ ${b.toFixed(2)}`);
    }
  }
  return none('Equal Highs/Lows');
}

// ---------------------------------------------------------------------------
// 15) Breaker Block — a failed order block that flips and becomes resistance/support
// ---------------------------------------------------------------------------
export function breakerBlock(s: Series): ConfResult {
  const { open, close, high, low } = s;
  if (close.length < 12) return none('Breaker Block');
  const recent = Math.max(4, close.length - 16);
  // Look for a failed bullish OB: a bearish candle, then price broke above it,
  // then fell back below — now acting as a breaker (supply) on the retest.
  for (let i = close.length - 1; i >= recent; i--) {
    const wasBullBody = open[i] < close[i];
    const wasBearBody = open[i] > close[i];
    const brokeAbove = i + 1 < close.length && high[i + 1] > high[i];
    const failedBackBelow = i + 2 < close.length && close[i + 2] < low[i];
    if (wasBullBody && brokeAbove && failedBackBelow) {
      return ok('Breaker Block', 'bear', 0.85, `bearish breaker @ ${low[i].toFixed(2)}`);
    }
    const brokeBelow = i + 1 < close.length && low[i + 1] < low[i];
    const failedBackAbove = i + 2 < close.length && close[i + 2] > high[i];
    if (wasBearBody && brokeBelow && failedBackAbove) {
      return ok('Breaker Block', 'bull', 0.85, `bullish breaker @ ${high[i].toFixed(2)}`);
    }
  }
  return none('Breaker Block');
}

// ---------------------------------------------------------------------------
// 16) Mitigation Block — price returns to an untouched order block to fill it
// ---------------------------------------------------------------------------
export function mitigationBlock(s: Series): ConfResult {
  const { open, close, low, high } = s;
  if (close.length < 12) return none('Mitigation Block');
  const lastClose = close[close.length - 1];
  for (let i = close.length - 8; i >= Math.max(2, close.length - 18); i--) {
    const bullOb = open[i] < close[i];
    const bearOb = open[i] > close[i];
    // Bullish OB never fully traded (low stayed above its body) then price comes
    // back to mitigate it from above → demand zone.
    if (bullOb && lastClose <= high[i] && lastClose >= open[i]) {
      return ok('Mitigation Block', 'bull', 0.75, `mitigating bull OB @ ${open[i].toFixed(2)}`);
    }
    if (bearOb && lastClose >= low[i] && lastClose <= open[i]) {
      return ok('Mitigation Block', 'bear', 0.75, `mitigating bear OB @ ${open[i].toFixed(2)}`);
    }
  }
  return none('Mitigation Block');
}

// ---------------------------------------------------------------------------
// 17) Inducement — a short-term liquidity grab that baits breakout traders
// ---------------------------------------------------------------------------
export function inducement(s: Series): ConfResult {
  const { high, low, close } = s;
  if (close.length < 8) return none('Inducement');
  const lastHigh = high[high.length - 1];
  const lastLow = low[low.length - 1];
  const prevHigh = high[high.length - 3] ?? lastHigh;
  const prevLow = low[low.length - 3] ?? lastLow;
  const lastClose = close[close.length - 1];
  // Bullish inducement: swept a prior low then reclaimed — baiting shorts.
  if (lastLow < prevLow && lastClose > prevLow) {
    return ok('Inducement', 'bull', 0.7, `swept lows then reclaimed`);
  }
  if (lastHigh > prevHigh && lastClose < prevHigh) {
    return ok('Inducement', 'bear', 0.7, `swept highs then reclaimed`);
  }
  return none('Inducement');
}

// ---------------------------------------------------------------------------
// 18) Premium / Discount — is price in the premium (sell) or discount (buy)
//     half of the most recent major leg?
// ---------------------------------------------------------------------------
export function premiumDiscount(s: Series): ConfResult {
  const { close, high, low } = s;
  if (close.length < 20) return none('Premium/Discount');
  const legHigh = Math.max(...high.slice(-20));
  const legLow = Math.min(...low.slice(-20));
  if (legHigh <= legLow) return none('Premium/Discount');
  const mid = (legHigh + legLow) / 2;
  const p = close[close.length - 1];
  if (p >= mid && p <= legHigh) return ok('Premium/Discount', 'bear', 0.6, `price in premium zone`);
  if (p >= legLow && p < mid) return ok('Premium/Discount', 'bull', 0.6, `price in discount zone`);
  return none('Premium/Discount');
}

// ---------------------------------------------------------------------------
// 19) Wyckoff Spring / Upthrust — accumulation/distribution traps
// ---------------------------------------------------------------------------
export function wyckoff(s: Series): ConfResult {
  const { high, low, close, open } = s;
  if (close.length < 10) return none('Wyckoff');
  const lastIdx = close.length - 1;
  const lastLow = low[lastIdx];
  const lastHigh = high[lastIdx];
  const lastClose = close[lastIdx];
  // Support/resistance reference uses the prior swing structure (not a rolling
  // min over the last N bars) so a single liquidity-grab wick cannot redefine
  // the very range it is trying to break — the classic false-spring trap.
  // Exclude the last few bars so the grabbing wick itself is not treated as the
  // established support/resistance level.
  const refEnd = Math.max(1, lastIdx - 4);
  const swings = findSwings(high.slice(0, refEnd), low.slice(0, refEnd), 3, 12);
  const priorLows = swings.filter((x) => x.type === 'low').map((x) => x.price);
  const priorHighs = swings.filter((x) => x.type === 'high').map((x) => x.price);
  if (priorLows.length === 0 && priorHighs.length === 0) return none('Wyckoff');
  const support = priorLows.length > 0 ? Math.min(...priorLows) : Math.min(...low.slice(0, refEnd));
  const resistance =
    priorHighs.length > 0 ? Math.max(...priorHighs) : Math.max(...high.slice(0, refEnd));

  // Spring: a wick below support that closes back inside the range (accumulation).
  const lowerWick = Math.min(open[lastIdx], lastClose) - lastLow;
  const body = Math.abs(lastClose - open[lastIdx]) || 1e-8;
  if (lastLow < support * 0.999 && lastClose > support && lowerWick > body) {
    return ok('Wyckoff Spring', 'bull', 0.9, `spring below support ${support.toFixed(2)}`);
  }
  // Upthrust: a wick above resistance that closes back inside (distribution).
  const upperWick = lastHigh - Math.max(open[lastIdx], lastClose);
  if (lastHigh > resistance * 1.001 && lastClose < resistance && upperWick > body) {
    return ok(
      'Wyckoff Upthrust',
      'bear',
      0.9,
      `upthrust above resistance ${resistance.toFixed(2)}`,
    );
  }
  return none('Wyckoff');
}

/** Runs every extended-SMC confirmation and returns the results for the engine. */
export function runExtendedSMC(candles: RawCandle[]): ConfResult[] {
  const s = toSeries(candles);
  const swings = findSwings(s.high, s.low, 3, 12);
  return [
    equalHighsLows(swings),
    breakerBlock(s),
    mitigationBlock(s),
    inducement(s),
    premiumDiscount(s),
    wyckoff(s),
  ];
}
