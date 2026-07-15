/** Pure statistical helpers used to rank strategies. No side effects. */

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
  return Math.max(0, Math.min(1, 1 / (1 + cv)));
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
  // Normal CDF approximation (Abramowitz & Stegun 7.1.26).
  const x = Math.abs(t) / Math.SQRT2;
  const erf =
    1 -
    Math.pow(1 + 0.3275911 * x, -1) *
      (0.254829592 * Math.exp(-(x * x)) -
        0.284496736 * Math.exp(-2 * (x * x)) +
        1.421413741 * Math.exp(-3 * (x * x)) -
        1.453152027 * Math.exp(-4 * (x * x)) +
        1.060332147 * Math.exp(-5 * (x * x)));
  return Math.max(0, 2 * (1 - 0.5 * (1 + erf)));
}

export const normalCdf = (z: number): number => {
  const x = z / Math.SQRT2;
  const erf =
    1 -
    Math.pow(1 + 0.3275911 * x, -1) *
      (0.254829592 * Math.exp(-(x * x)) -
        0.284496736 * Math.exp(-2 * (x * x)) +
        1.421413741 * Math.exp(-3 * (x * x)) -
        1.453152027 * Math.exp(-4 * (x * x)) +
        1.060332147 * Math.exp(-5 * (x * x)));
  return 0.5 * (1 + erf);
};
