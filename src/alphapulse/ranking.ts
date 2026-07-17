import {
  calmar,
  expectancy,
  maxDrawdown,
  profitFactor,
  sharpe,
  sortino,
  stability,
  winRate,
} from './metrics';
import { type StrategyMetrics } from './types';
import { clamp } from '../utils';

/** Build a full metrics snapshot from a per-trade PnL series + equity curve. */
export function computeMetrics(returns: number[], equityCurve: number[]): StrategyMetrics {
  const base: Omit<StrategyMetrics, 'compositeScore'> = {
    sharpe: +sharpe(returns).toFixed(3),
    sortino: +sortino(returns).toFixed(3),
    calmar: +calmar(returns, equityCurve).toFixed(3),
    maxDrawdown: +maxDrawdown(equityCurve).toFixed(4),
    winRate: +winRate(returns).toFixed(3),
    expectancy: +expectancy(returns).toFixed(4),
    stability: +stability(returns).toFixed(3),
    profitFactor: Number.isFinite(profitFactor(returns)) ? +profitFactor(returns).toFixed(3) : 1e6,
    totalTrades: returns.length,
    totalPnl: +returns.reduce((a, b) => a + b, 0).toFixed(2),
  };
  return { ...base, compositeScore: compositeScore(base) };
}

/**
 * Weighted composite score (0..1). Each metric is normalized into a band where
 * the strategy is competitive, then combined. Higher is better.
 */
export function compositeScore(m: Omit<StrategyMetrics, 'compositeScore'>): number {
  const norm = (v: number, lo: number, hi: number): number => clamp((v - lo) / (hi - lo), 0, 1);

  const s = norm(m.sharpe, 0, 3);
  const so = norm(m.sortino, 0, 4);
  const c = norm(m.calmar, 0, 3);
  const dd = 1 - norm(m.maxDrawdown, 0, 0.5); // smaller drawdown is better
  const wr = norm(m.winRate, 0.3, 0.7);
  const exp = norm(m.expectancy, -0.01, 0.01);
  const st = m.stability;
  const pf = norm(Number.isFinite(m.profitFactor) ? m.profitFactor : 5, 0.8, 2.5);

  const score =
    0.22 * s + 0.13 * so + 0.13 * c + 0.12 * dd + 0.1 * wr + 0.1 * exp + 0.1 * st + 0.1 * pf;

  return +score.toFixed(4);
}

export interface RankedStrategy {
  name: string;
  version: number;
  score: number;
  metrics: StrategyMetrics;
}

/** Sort strategies by composite score descending. */
export function rankStrategies(entries: RankedStrategy[]): RankedStrategy[] {
  return [...entries].sort((a, b) => b.score - a.score);
}
