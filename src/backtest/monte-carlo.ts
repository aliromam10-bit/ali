import {
  sharpe,
  maxDrawdown,
  winRate,
  profitFactor,
  mean,
  expectancy,
} from '../alphapulse/metrics';

/**
 * Monte Carlo simulation: resamples a trade/return series to estimate the
 * distribution of outcomes (equity, max drawdown, profit factor) under
 * sampling variation. Pure + deterministic-seeded so results are reproducible
 * in tests. Reuses the metric helpers from `alphapulse/metrics`.
 */
export interface MonteCarloConfig {
  /** Number of simulated paths. */
  iterations: number;
  /** Block size for block-bootstrapping (preserves autocorrelation). 1 = iid. */
  blockSize: number;
  /** Starting equity for each path. */
  initialCapital: number;
  /** Optional fixed seed for reproducibility. */
  seed?: number;
}

export interface MonteCarloResult {
  iterations: number;
  /** Final-equity percentiles (e.g. p5, p50, p95). */
  equityPercentiles: { p5: number; p25: number; p50: number; p75: number; p95: number };
  /** Worst max-drawdown across paths (fraction). */
  worstDrawdown: number;
  /** Best max-drawdown across paths (fraction). */
  bestDrawdown: number;
  /** Probability the path ends profitable (final equity > start). */
  profitProbability: number;
  /** Mean/median final equity. */
  meanFinalEquity: number;
  medianFinalEquity: number;
  /** Aggregated metrics averaged across paths. */
  aggregate: {
    sharpe: number;
    profitFactor: number;
    winRate: number;
    expectancy: number;
  };
  /** Per-path final equities (for plotting / further analysis). */
  finalEquities: number[];
}

/** Mulberry32 — small, fast, deterministic PRNG. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Block-bootstraps a return series into a new series of length `length`. */
function blockBootstrap(
  returns: number[],
  blockSize: number,
  length: number,
  rand: () => number,
): number[] {
  if (returns.length === 0) return [];
  if (blockSize <= 1) {
    const out: number[] = [];
    for (let i = 0; i < length; i++) out.push(returns[Math.floor(rand() * returns.length)]);
    return out;
  }
  const out: number[] = [];
  while (out.length < length) {
    const start = Math.floor(rand() * Math.max(1, returns.length - blockSize + 1));
    for (let j = 0; j < blockSize && out.length < length; j++) out.push(returns[start + j]);
  }
  return out;
}

export function monteCarlo(returns: number[], cfg: MonteCarloConfig): MonteCarloResult {
  const rand = mulberry32(cfg.seed ?? 0xc0ffee);
  const finalEquities: number[] = [];
  const drawdowns: number[] = [];
  const sharpes: number[] = [];
  const pfs: number[] = [];
  const wrs: number[] = [];
  const exps: number[] = [];
  const pathLen = Math.max(returns.length, 10);

  for (let it = 0; it < cfg.iterations; it++) {
    const sample = blockBootstrap(returns, cfg.blockSize, pathLen, rand);
    let equity = cfg.initialCapital;
    const curve: number[] = [equity];
    const pathReturns: number[] = [];
    for (const r of sample) {
      equity += r;
      curve.push(equity);
      pathReturns.push(r);
    }
    finalEquities.push(equity);
    drawdowns.push(maxDrawdown(curve));
    sharpes.push(sharpe(pathReturns));
    pfs.push(profitFactor(pathReturns));
    wrs.push(winRate(pathReturns));
    exps.push(expectancy(pathReturns));
  }

  const sorted = [...finalEquities].sort((a, b) => a - b);
  const pct = (p: number) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * sorted.length)));
    return sorted[idx];
  };
  const profitable = finalEquities.filter((e) => e > cfg.initialCapital).length;

  return {
    iterations: cfg.iterations,
    equityPercentiles: {
      p5: pct(0.05),
      p25: pct(0.25),
      p50: pct(0.5),
      p75: pct(0.75),
      p95: pct(0.95),
    },
    worstDrawdown: drawdowns.length ? Math.max(...drawdowns) : 0,
    bestDrawdown: drawdowns.length ? Math.min(...drawdowns) : 0,
    profitProbability: finalEquities.length ? profitable / finalEquities.length : 0,
    meanFinalEquity: mean(finalEquities),
    medianFinalEquity: pct(0.5),
    aggregate: {
      sharpe: mean(sharpes),
      profitFactor: mean(pfs),
      winRate: mean(wrs),
      expectancy: mean(exps),
    },
    finalEquities,
  };
}

/** Convenience: runs Monte Carlo and returns a single composite risk score. */
export function monteCarloRiskScore(
  returns: number[],
  initialCapital: number,
  seed = 0xc0ffee,
): number {
  if (returns.length < 5) return 0;
  const mc = monteCarlo(returns, {
    iterations: 500,
    blockSize: 3,
    initialCapital,
    seed,
  });
  // Score blends profit probability, median-vs-initial, and worst drawdown.
  const medianGain = (mc.medianFinalEquity - initialCapital) / initialCapital;
  const score =
    mc.profitProbability * 0.5 +
    Math.max(0, Math.min(1, medianGain * 5)) * 0.3 +
    (1 - mc.worstDrawdown) * 0.2;
  return Math.max(0, Math.min(1, score));
}
