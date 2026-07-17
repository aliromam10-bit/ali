import { type TradeResult } from '../strategy/types';
import { type AiTradeJournal } from '../learning/journal';
import { type RiskManager } from '../risk';
import {
  sharpe,
  sortino,
  calmar,
  maxDrawdown,
  profitFactor,
  expectancy,
  stability,
} from '../alphapulse/metrics';
import { monteCarloRiskScore, monteCarlo, type MonteCarloResult } from '../backtest/monte-carlo';

/**
 * Performance Analytics aggregator. Turns raw closed trades + the AI journal +
 * the live risk manager into a single dashboard-ready analytics object:
 * equity curve, drawdown, rolling win rate, per-regime edge, expectancy, and
 * risk-adjusted return ratios. All math reuses `alphapulse/metrics` so the
 * dashboard reflects the same scoring the autonomous engine uses.
 */
export interface PerformanceAnalytics {
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  totalPnl: number;
  avgPnl: number;
  expectancy: number;
  profitFactor: number;
  sharpe: number;
  sortino: number;
  calmar: number;
  maxDrawdown: number;
  stability: number;
  equityCurve: number[];
  drawdownCurve: number[];
  rollingWinRate: Array<{ index: number; winRate: number }>;
  perRegime: Record<string, { trades: number; wins: number; winRate: number; avgPnl: number }>;
  perStrategy: Record<string, { trades: number; wins: number; winRate: number; avgPnl: number }>;
  bestConditions: { key: string; value: string; winRate: number; edge: number }[];
  worstConditions: { key: string; value: string; winRate: number; edge: number }[];
  /** Monte Carlo risk score (0..1) from a block-bootstrap of the PnL series. */
  monteCarloRiskScore: number;
  /** Full Monte Carlo simulation result (percentiles, drawdowns, etc.). */
  monteCarlo: MonteCarloResult | null;
  currentDrawdown: number;
  dailyPnl: number;
}

export class PerformanceAnalyticsService {
  constructor(
    private readonly journal: AiTradeJournal,
    private readonly riskManager: RiskManager,
  ) {}

  compute(trades?: TradeResult[]): PerformanceAnalytics {
    const list = trades ?? (this.journal.getEntries() as unknown as TradeResult[]);
    const pnls = list.map((t) => t.pnl);
    const equityCurve: number[] = [0];
    let eq = 0;
    for (const p of pnls) {
      eq += p;
      equityCurve.push(eq);
    }
    const ddCurve = this.drawdownSeries(equityCurve);
    const wins = list.filter((t) => t.pnl > 0).length;
    const losses = list.filter((t) => t.pnl < 0).length;
    const totalPnl = pnls.reduce((s, p) => s + p, 0);

    const perRegime: PerformanceAnalytics['perRegime'] = {};
    const perStrategy: PerformanceAnalytics['perStrategy'] = {};
    for (const t of list) {
      const r = (perRegime[t.marketRegime] ??= { trades: 0, wins: 0, winRate: 0, avgPnl: 0 });
      r.trades++;
      if (t.pnl > 0) r.wins++;
      r.avgPnl += t.pnl;
      for (const s of t.contributingStrategies) {
        const st = (perStrategy[s] ??= { trades: 0, wins: 0, winRate: 0, avgPnl: 0 });
        st.trades++;
        if (t.pnl > 0) st.wins++;
        st.avgPnl += t.pnl;
      }
    }
    for (const k of Object.keys(perRegime)) {
      const r = perRegime[k];
      r.winRate = r.trades ? r.wins / r.trades : 0;
      r.avgPnl = r.trades ? r.avgPnl / r.trades : 0;
    }
    for (const k of Object.keys(perStrategy)) {
      const st = perStrategy[k];
      st.winRate = st.trades ? st.wins / st.trades : 0;
      st.avgPnl = st.trades ? st.avgPnl / st.trades : 0;
    }

    const rolling: Array<{ index: number; winRate: number }> = [];
    const window = 20;
    for (let i = window; i <= list.length; i += window) {
      const slice = list.slice(i - window, i);
      const w = slice.filter((t) => t.pnl > 0).length;
      rolling.push({ index: i, winRate: w / slice.length });
    }

    const best = this.journal.bestConditions(5);
    const worst = this.journal.worstConditions(5);
    const status = this.riskManager.getStatus();

    // Monte Carlo risk assessment over the realized PnL series. Skipped when
    // there are too few trades to sample meaningfully.
    const startEquity = 10000;
    const mc =
      pnls.length >= 5
        ? monteCarlo(pnls, {
            iterations: 300,
            blockSize: 3,
            initialCapital: startEquity,
            seed: 0xc0ffee,
          })
        : null;
    const mcRisk = mc ? monteCarloRiskScore(pnls, startEquity) : 0;

    return {
      totalTrades: list.length,
      wins,
      losses,
      winRate: list.length ? wins / list.length : 0,
      totalPnl,
      avgPnl: list.length ? totalPnl / list.length : 0,
      expectancy: expectancy(pnls),
      profitFactor: profitFactor(pnls),
      sharpe: sharpe(pnls),
      sortino: sortino(pnls),
      calmar: calmar(pnls, equityCurve),
      maxDrawdown: maxDrawdown(equityCurve),
      stability: stability(pnls),
      equityCurve,
      drawdownCurve: ddCurve,
      rollingWinRate: rolling,
      perRegime,
      perStrategy,
      bestConditions: best.map((b) => ({
        key: b.key,
        value: b.value,
        winRate: b.winRate,
        edge: b.edge,
      })),
      worstConditions: worst.map((w) => ({
        key: w.key,
        value: w.value,
        winRate: w.winRate,
        edge: w.edge,
      })),
      monteCarloRiskScore: mcRisk,
      monteCarlo: mc,
      currentDrawdown: status.currentDrawdown ?? 0,
      dailyPnl: status.dailyPnl ?? 0,
    };
  }

  private drawdownSeries(equityCurve: number[]): number[] {
    let peak = -Infinity;
    return equityCurve.map((e) => {
      if (e > peak) peak = e;
      return peak > 0 ? (peak - e) / peak : 0;
    });
  }
}
