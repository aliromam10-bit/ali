/** Pure statistical helpers used to rank strategies. No side effects. */

import { clamp } from '../utils';

export function mean(xs: number[]): number {
  if (xs.length === 0) return 0;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stdDev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

/** Annualization factor assumption: per-trade returns treated as ~daily. */
const ANNUALIZATION = 252;

export function sharpe(returns: number[], riskFreePerPeriod = 0): number {
  const sd = stdDev(returns);
  if (sd === 0) return 0;
  return (mean(returns) - riskFreePerPeriod) / sd;
}

/** Sortino punishes only downside deviation. */
export function sortino(returns: number[], target = 0): number {
  const downs = returns.filter((r) => r < target);
  const dd = downs.length
    ? Math.sqrt(downs.reduce((s, r) => s + (r - target) ** 2, 0) / downs.length)
    : 0;
  if (dd === 0) return 0;
  return (mean(returns) - target) / dd;
}

export function maxDrawdown(equityCurve: number[]): number {
  let peak = -Infinity;
  let mdd = 0;
  for (const e of equityCurve) {
    if (e > peak) peak = e;
    const dd = peak > 0 ? (peak - e) / peak : 0;
    if (dd > mdd) mdd = dd;
  }
  return mdd;
}

export function calmar(returns: number[], equityCurve: number[]): number {
  const mdd = maxDrawdown(equityCurve);
  if (mdd === 0) return 0;
  return (mean(returns) * ANNUALIZATION) / mdd;
}

export function expectancy(returns: number[]): number {
  return mean(returns);
}

export function winRate(returns: number[]): number {
  if (returns.length === 0) return 0;
  return returns.filter((r) => r > 0).length / returns.length;
}

export function profitFactor(returns: number[]): number {
  const gains = returns.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(returns.filter((r) => r < 0).reduce((a, b) => a + b, 0));
  if (losses === 0) return gains > 0 ? Infinity : 0;
  return gains / losses;
}

/** Stability: inverted coefficient of variation, clamped 0..1 (1 = very stable). */
export function stability(returns: number[]): number {
  const m = mean(returns);
  const sd = stdDev(returns);
  if (m === 0) return 0;
  const cv = Math.abs(sd / m);
  return clamp(1 / (1 + cv), 0, 1);
}

/**
 * Two-sided p-value for a one-sample t-test (mean != 0) using a normal
 * approximation. Returns 1 when sample is too small to be meaningful.
 */
export function tTestPValue(returns: number[]): number {
  if (returns.length < 2) return 1;
  const sd = stdDev(returns);
  if (sd === 0) return 1;
  const t = mean(returns) / (sd / Math.sqrt(returns.length));
  const p = 2 * (1 - normalCdf(Math.abs(t)));
  return clamp(p, 0, 1);
}

export const normalCdf = (z: number): number => {
  if (z < -6) return 0;
  if (z > 6) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const t2 = t * t;
  const t3 = t2 * t;
  const t4 = t3 * t;
  const t5 = t4 * t;
  const poly = a1 * t + a2 * t2 + a3 * t3 + a4 * t4 + a5 * t5;
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + (z >= 0 ? erf : -erf));
};
