export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computePnl(
  side: 'BUY' | 'SELL',
  entryPrice: number,
  exitPrice: number,
  positionSize: number,
): number {
  return side === 'BUY'
    ? (exitPrice - entryPrice) * positionSize
    : (entryPrice - exitPrice) * positionSize;
}

export function computeVolatility(closes: number[]): number {
  if (closes.length < 2) return 0;
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    returns.push(Math.abs(closes[i] - closes[i - 1]) / closes[i - 1]);
  }
  return returns.reduce((a, b) => a + b, 0) / returns.length;
}

/**
 * Formats a number to a fixed number of decimals WITHOUT throwing on invalid
 * input. `Number.prototype.toFixed` throws a RangeError for `NaN`/`Infinity`/
 * `-0`, which would crash a logging call at the worst possible moment (mid-trade).
 * Any non-finite value is rendered as `fallback` so logs always stay readable.
 */
export function safeToFixed(value: number, decimals: number, fallback = '0'): string {
  const d = Number.isFinite(decimals) ? Math.max(0, Math.min(100, Math.trunc(decimals))) : 2;
  if (!Number.isFinite(value)) return fallback;
  try {
    return value.toFixed(d);
  } catch {
    return fallback;
  }
}

/**
 * Rounds a quantity to an exchange step + precision, clamped so it can never
 * go negative and never collapses a positive size to 0 (the classic
 * "position size zero" bug on low-priced coins). `step` of 0 = no stepping.
 */
export function roundToStep(size: number, step: number, precision: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  const p = Number.isFinite(precision) ? Math.max(0, Math.min(100, Math.trunc(precision))) : 8;
  const r = step > 0 ? Math.floor(size / step) * step : size;
  return +r.toFixed(p);
}

/**
 * Rounds a quantity UP to the exchange step and precision. Mirrors
 * {@link roundToStep} but never rounds down, so an otherwise-too-small order is
 * pushed to the smallest exchange-acceptable size instead of being dropped.
 */
export function roundUpToStep(size: number, step: number, precision: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  const p = Number.isFinite(precision) ? Math.max(0, Math.min(100, Math.trunc(precision))) : 8;
  const r = step > 0 ? Math.ceil(size / step) * step : size;
  return +r.toFixed(p);
}

/**
 * Volume-Weighted Average Price from OHLCV candles. Returns `null` when there is
 * no volume to weight against. Single source of truth shared by the analysis
 * pipeline and the dashboard so the two never drift.
 */
export function computeVwap(
  highs: number[],
  lows: number[],
  closes: number[],
  volumes: number[],
): number | null {
  if (highs.length === 0) return null;
  const totalVol = volumes.reduce((s, v) => s + v, 0);
  if (totalVol <= 0) return null;
  const vwap =
    volumes.reduce((s, v, i) => s + ((highs[i] + lows[i] + closes[i]) / 3) * v, 0) / totalVol;
  return Number.isFinite(vwap) ? vwap : null;
}

/**
 * Kelly Criterion fraction for position sizing. Returns the fraction of capital
 * that should be risked given a historical win rate and win/loss ratio. Returns
 * 0 for invalid input (no edge) and is hard-clamped to [0, maxFraction] so it
 * can never request more than the configured ceiling.
 */
export function kellyFraction(winRate: number, winLossRatio: number, maxFraction = 0.25): number {
  if (!Number.isFinite(winRate) || !Number.isFinite(winLossRatio)) return 0;
  if (winRate <= 0 || winRate >= 1) return 0;
  if (winLossRatio <= 0) return 0;
  const k = winRate - (1 - winRate) / winLossRatio;
  if (k <= 0) return 0;
  return clamp(k, 0, maxFraction);
}

/** Pearson correlation coefficient of two equal-ish length series. Returns 0 on insufficient data. */
export function pearson(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a1 = x[i] - mx;
    const b1 = y[i] - my;
    num += a1 * b1;
    dx += a1 * a1;
    dy += b1 * b1;
  }
  const den = Math.sqrt(dx * dy);
  return den === 0 ? 0 : clamp(num / den, -1, 1);
}
