import { type IStrategy } from '../strategy/types';
import { type RawCandle } from '../data/types';
import { BacktestRunner } from '../alphapulse/backtest-runner';
import { type BacktestConfig } from '../alphapulse/types';

/**
 * Walk-Forward Optimization (WFO): splits a historical window into successive
 * train/test segments. For each fold, the strategy is optimized on the in-sample
 * (train) window and its robust performance is measured on the out-of-sample
 * (test) window. This guards against overfitting — a strategy only "passes" if
 * it performs on data it was NOT optimized on.
 *
 * The optimizer is pluggable: callers supply a function that, given the train
 * candles, returns a list of candidate strategy instances (e.g. parameter
 * variants). The best in-sample candidate is then evaluated out-of-sample.
 */
export interface WalkForwardFold {
  index: number;
  trainStart: number;
  trainEnd: number;
  testStart: number;
  testEnd: number;
  bestCandidate: string;
  inSampleScore: number;
  outOfSampleScore: number;
  outOfSampleTrades: number;
  outOfSampleProfitFactor: number;
}

export interface WalkForwardResult {
  folds: WalkForwardFold[];
  /** Average out-of-sample composite score across folds. */
  averageOosScore: number;
  /** Fraction of folds that were profitable out-of-sample. */
  oosHitRate: number;
  /** True when the strategy generalizes (OOS performance stays acceptable). */
  robust: boolean;
  /** Best overall parameter signature across folds (most frequent winner). */
  bestParameterHint: string;
}

export interface WalkForwardConfig {
  /** Number of candles per in-sample (train) window. */
  trainSize: number;
  /** Number of candles per out-of-sample (test) window. */
  testSize: number;
  /** Step between folds (defaults to testSize for non-overlapping tests). */
  step?: number;
  /** Minimum OOS composite score to count a fold as "good". */
  minOosScore: number;
}

export function walkForwardOptimize(
  candles: RawCandle[],
  symbol: string,
  cfg: WalkForwardConfig,
  backtestCfg: BacktestConfig,
  candidatesFactory: (train: RawCandle[], foldIndex: number) => IStrategy[],
  runner: BacktestRunner,
): WalkForwardResult {
  const step = cfg.step ?? cfg.testSize;
  const folds: WalkForwardFold[] = [];
  const winnerCounts = new Map<string, number>();

  for (let start = 0; start + cfg.trainSize + cfg.testSize <= candles.length; start += step) {
    const foldIndex = folds.length;
    const train = candles.slice(start, start + cfg.trainSize);
    const test = candles.slice(start + cfg.trainSize, start + cfg.trainSize + cfg.testSize);

    const candidates = candidatesFactory(train, foldIndex);
    let best: IStrategy | null = null;
    let bestScore = -Infinity;
    let bestName = 'none';

    for (const c of candidates) {
      const report = runner.run(c, train, symbol, backtestCfg, c.name, 1) as any;
      const score = report.metrics?.compositeScore ?? 0;
      const trades = report.trades ?? 0;
      // Require a minimum sample so we don't chase noise.
      if (trades >= backtestCfg.minTrades && score > bestScore) {
        bestScore = score;
        best = c;
        bestName = c.name;
      }
    }

    let oosScore = 0;
    let oosTrades = 0;
    let oosPf = 0;
    if (best) {
      const oos = runner.run(best, test, symbol, backtestCfg, bestName, 1) as any;
      oosScore = oos.metrics?.compositeScore ?? 0;
      oosTrades = oos.trades ?? 0;
      oosPf = oos.metrics?.profitFactor ?? 0;
      winnerCounts.set(bestName, (winnerCounts.get(bestName) ?? 0) + 1);
    }

    folds.push({
      index: foldIndex,
      trainStart: start,
      trainEnd: start + cfg.trainSize,
      testStart: start + cfg.trainSize,
      testEnd: start + cfg.trainSize + cfg.testSize,
      bestCandidate: bestName,
      inSampleScore: Number.isFinite(bestScore) ? bestScore : 0,
      outOfSampleScore: oosScore,
      outOfSampleTrades: oosTrades,
      outOfSampleProfitFactor: oosPf,
    });
  }

  const oosScores = folds.map((f) => f.outOfSampleScore);
  const averageOosScore = oosScores.length
    ? oosScores.reduce((a, b) => a + b, 0) / oosScores.length
    : 0;
  const goodFolds = folds.filter((f) => f.outOfSampleScore >= cfg.minOosScore);
  const oosHitRate = folds.length ? goodFolds.length / folds.length : 0;

  let bestParameterHint = 'none';
  let max = 0;
  for (const [name, count] of winnerCounts) {
    if (count > max) {
      max = count;
      bestParameterHint = name;
    }
  }

  return {
    folds,
    averageOosScore,
    oosHitRate,
    robust: folds.length > 0 && oosHitRate >= 0.5 && averageOosScore >= cfg.minOosScore,
    bestParameterHint,
  };
}
