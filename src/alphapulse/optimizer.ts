import { type IStrategy } from '../strategy/types';
import { type RawCandle } from '../data/types';
import { BacktestRunner } from './backtest-runner';
import { type BacktestConfig, type BacktestReport, type ParamSpace } from './types';

export interface OptimizerResult {
  params: Record<string, number>;
  report: BacktestReport;
}

function cartesian(space: ParamSpace): Record<string, number>[] {
  const keys = Object.keys(space);
  let combos: Record<string, number>[] = [{}];
  for (const k of keys) {
    const next: Record<string, number>[] = [];
    for (const c of combos) {
      for (const v of space[k]) next.push({ ...c, [k]: v });
    }
    combos = next;
  }
  return combos;
}

const MAX_COMBOS = 48;

/**
 * Grid (or sampled) parameter search. Builds a strategy per parameter combo via
 * the supplied factory and backtests them in parallel, returning the top-N by
 * composite score. Runs entirely on historical data — no live trading.
 */
export class ParameterOptimizer {
  constructor(
    private readonly runner: BacktestRunner,
    private readonly candles: RawCandle[],
    private readonly symbol: string,
    private readonly cfg: BacktestConfig,
  ) {}

  async optimize(
    factory: (params: Record<string, number>) => IStrategy,
    space: ParamSpace,
    topN = 3,
  ): Promise<OptimizerResult[]> {
    let combos = cartesian(space);
    if (combos.length > MAX_COMBOS) {
      // Deterministic shuffle (seeded by combo count) then truncate.
      combos = combos
        .sort((a, b) => JSON.stringify(a).length - JSON.stringify(b).length)
        .slice(0, MAX_COMBOS);
    }

    const jobs = combos.map((params, idx) => ({
      strategy: factory(params),
      candles: this.candles,
      symbol: this.symbol,
      name: `opt_${idx}`,
      version: 1,
    }));

    const reports = await this.runner.runParallel(jobs, this.cfg);
    const withParams: OptimizerResult[] = reports.map((report, i) => ({
      params: combos[i],
      report,
    }));
    withParams.sort((a, b) => b.report.metrics.compositeScore - a.report.metrics.compositeScore);
    return withParams.slice(0, topN);
  }
}
