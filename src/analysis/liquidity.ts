import { type RawCandle } from '../data/types';
import { type Series, toSeries, findSwings, type Swing } from '../strategy/confirmations';
import { computeOrderFlow } from './order-flow';
import { computeMarketProfile } from './market-profile';

/**
 * Liquidity detection: resting liquidity levels, liquidity sweeps, and stop
 * hunts. Reuses the swing/series helpers from `confirmations` and the
 * order-flow + market-profile analytics so nothing is recomputed from scratch.
 */

export interface LiquidityLevel {
  price: number;
  /** 'support' resting bids below price; 'resistance' resting asks above. */
  type: 'support' | 'resistance';
  /** Strength 0..1 from volume confluence at this level. */
  strength: number;
}

export interface SweepEvent {
  index: number;
  direction: 'bull' | 'bear';
  sweptLevel: number;
  /** True when price reclaimed back inside the range after the sweep. */
  reclaimed: boolean;
  /** True when the sweep aligns with a stop-hunt pattern (wick + reversal). */
  stopHunt: boolean;
  confidence: number;
}

export interface LiquidityAnalysis {
  restingLiquidity: LiquidityLevel[];
  sweeps: SweepEvent[];
  /** Most recent stop-hunt event, if any. */
  lastStopHunt: SweepEvent | null;
  /** Overall bias suggested by liquidity structure: 1 bull, -1 bear, 0 none. */
  bias: number;
}

/** Finds resting liquidity from prior swing highs/lows + the value-area edges. */
function findRestingLiquidity(candles: RawCandle[], lookback?: number): LiquidityLevel[] {
  const window = lookback ? candles.slice(-lookback) : candles;
  const s: Series = toSeries(window);
  const swings: Swing[] = findSwings(s.high, s.low, 3, 12);
  const levels: LiquidityLevel[] = [];

  for (const sw of swings) {
    const type: 'support' | 'resistance' = sw.type === 'low' ? 'support' : 'resistance';
    levels.push({ price: sw.price, type, strength: 0.6 });
  }

  const profile = computeMarketProfile(window, 24, 0.7);
  if (profile) {
    levels.push({ price: profile.val, type: 'support', strength: 0.7 });
    levels.push({ price: profile.vah, type: 'resistance', strength: 0.7 });
    levels.push({ price: profile.pocPrice, type: 'support', strength: 0.5 });
  }

  // Dedupe nearby levels, keeping the stronger one.
  const deduped: LiquidityLevel[] = [];
  for (const l of levels.sort((a, b) => b.strength - a.strength)) {
    if (deduped.some((d) => Math.abs(d.price - l.price) / (l.price || 1) < 0.0015)) continue;
    deduped.push(l);
  }
  return deduped;
}

export function detectLiquidity(
  candles: RawCandle[],
  options: { lookback?: number } = {},
): LiquidityAnalysis {
  const { lookback = 60 } = options;
  const window = lookback ? candles.slice(-lookback) : candles;
  const s: Series = toSeries(window);
  const { low, high, close, open } = s;
  const swings: Swing[] = findSwings(s.high, s.low, 3, 12);
  const n = close.length;

  const restingLiquidity = findRestingLiquidity(window);
  const sweeps: SweepEvent[] = [];

  const lows = swings.filter((x) => x.type === 'low');
  const highs = swings.filter((x) => x.type === 'high');

  for (let i = Math.max(1, n - 12); i < n; i++) {
    const lastLow = low[i];
    const lastHigh = high[i];
    const lastClose = close[i];
    const body = Math.abs(close[i] - open[i]) || 1e-8;

    // Bullish stop hunt: sweep a prior low (wick below) then reclaim. The
    // reference swing low must be strictly before the current bar so that a
    // fresh extreme created by the sweep itself is not mistaken for the level.
    const priorLows = lows.filter((l) => l.index < i);
    if (priorLows.length >= 1) {
      const prevLow = priorLows[priorLows.length - 1].price;
      if (lastLow < prevLow * 0.999 && lastClose > prevLow) {
        const lowerWick = Math.min(open[i], lastClose) - lastLow;
        const stopHunt = lowerWick > body * 1.5;
        sweeps.push({
          index: i,
          direction: 'bull',
          sweptLevel: prevLow,
          reclaimed: true,
          stopHunt,
          confidence: stopHunt ? 0.95 : 0.8,
        });
      }
    }
    // Bearish stop hunt: sweep a prior high (wick above) then reclaim.
    const priorHighs = highs.filter((h) => h.index < i);
    if (priorHighs.length >= 1) {
      const prevHigh = priorHighs[priorHighs.length - 1].price;
      if (lastHigh > prevHigh * 1.001 && lastClose < prevHigh) {
        const upperWick = lastHigh - Math.max(open[i], lastClose);
        const stopHunt = upperWick > body * 1.5;
        sweeps.push({
          index: i,
          direction: 'bear',
          sweptLevel: prevHigh,
          reclaimed: true,
          stopHunt,
          confidence: stopHunt ? 0.95 : 0.8,
        });
      }
    }
  }

  const lastStopHunt = sweeps.filter((s2) => s2.stopHunt).pop() ?? null;
  const flow = computeOrderFlow(window, lookback);
  let bias = 0;
  if (lastStopHunt) bias = lastStopHunt.direction === 'bull' ? 1 : -1;
  else if (flow) bias = flow.cvdTrend;

  return { restingLiquidity, sweeps, lastStopHunt, bias };
}
