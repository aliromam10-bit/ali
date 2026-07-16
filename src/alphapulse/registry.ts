import { type IStrategy } from '../strategy/types';
import { computeMetrics } from './ranking';
import { type StrategyMeta, type StrategyMetrics, type StrategyStatus } from './types';

const EQUITY_BASE = 1000;
// Bound in-memory + persisted registry growth for 24/7 runs. Fully evolved
// lineages are retained in evolution.log.jsonl for history; only the live
// ranking registry is capped. Pruning a non-active oldest version never affects
// live trading (the StrategyEngine holds its own instances).
const MAX_TOTAL_METAS = 150;

function equityCurveFromReturns(returns: number[]): number[] {
  const curve: number[] = [EQUITY_BASE];
  let eq = EQUITY_BASE;
  for (const r of returns) {
    eq += r;
    curve.push(eq);
  }
  return curve;
}

/**
 * Central, serializable record of every strategy the autonomous engine knows
 * about — including its full version lineage, live status, parameters and the
 * per-trade PnL series used for ranking. Live IStrategy instances are kept in
 * a parallel non-serialized map. Any version can be restored from history.
 */
export class StrategyRegistry {
  private metas = new Map<string, StrategyMeta>();
  private instances = new Map<string, IStrategy>();
  /** Latest version key per strategy name (for lineage / restore). */
  private latest = new Map<string, string>();

  static key(name: string, version: number): string {
    return `${name}@v${version}`;
  }

  register(meta: StrategyMeta, instance?: IStrategy): void {
    const k = StrategyRegistry.key(meta.name, meta.version);
    this.metas.set(k, meta);
    if (instance) this.instances.set(k, instance);
    const prev = this.latest.get(meta.name);
    if (!prev) {
      this.latest.set(meta.name, k);
    } else {
      const prevVer = this.metas.get(prev)?.version ?? 0;
      if (meta.version >= prevVer) this.latest.set(meta.name, k);
    }
    this.pruneIfNeeded();
  }

  private pruneIfNeeded(): void {
    if (this.metas.size <= MAX_TOTAL_METAS) return;
    const oldestFirst = [...this.metas.values()].sort((a, b) => a.createdAt - b.createdAt);
    const victim = oldestFirst.find((m) => m.status !== 'active' && m.status !== 'validated');
    if (!victim) return;
    const vk = StrategyRegistry.key(victim.name, victim.version);
    this.metas.delete(vk);
    this.instances.delete(vk);
    if (this.latest.get(victim.name) === vk) this.latest.delete(victim.name);
  }

  getInstance(name: string, version: number): IStrategy | undefined {
    return this.instances.get(StrategyRegistry.key(name, version));
  }

  getMeta(name: string, version: number): StrategyMeta | undefined {
    return this.metas.get(StrategyRegistry.key(name, version));
  }

  getLatest(name: string): StrategyMeta | undefined {
    const k = this.latest.get(name);
    return k ? this.metas.get(k) : undefined;
  }

  /** All versions of a strategy (oldest first). */
  versions(name: string): StrategyMeta[] {
    return [...this.metas.values()]
      .filter((m) => m.name === name)
      .sort((a, b) => a.version - b.version);
  }

  list(): StrategyMeta[] {
    return [...this.metas.values()];
  }

  listByStatus(status: StrategyStatus): StrategyMeta[] {
    return this.list().filter((m) => m.status === status);
  }

  listActive(): StrategyMeta[] {
    return this.list().filter((m) => m.status === 'active');
  }

  setStatus(name: string, version: number, status: StrategyStatus): void {
    const m = this.getMeta(name, version);
    if (m) m.status = status;
  }

  /** Record a closed-trade PnL and recompute metrics from the updated series. */
  recordTrade(name: string, version: number, pnl: number): void {
    const m = this.getMeta(name, version);
    if (!m) return;
    m.returns.push(pnl);
    m.metrics = computeMetrics(m.returns, equityCurveFromReturns(m.returns));
  }

  setMetricsFromReturns(name: string, version: number): void {
    const m = this.getMeta(name, version);
    if (!m) return;
    m.metrics = computeMetrics(m.returns, equityCurveFromReturns(m.returns));
  }

  /** Replace the PnL series (used to load backtest/paper results into a candidate). */
  replaceReturns(name: string, version: number, returns: number[]): void {
    const m = this.getMeta(name, version);
    if (!m) return;
    m.returns = [...returns];
    m.metrics = computeMetrics(m.returns, equityCurveFromReturns(m.returns));
  }

  setMetrics(name: string, version: number, metrics: StrategyMetrics): void {
    const m = this.getMeta(name, version);
    if (m) m.metrics = metrics;
  }

  setValidated(name: string, version: number, at: number): void {
    const m = this.getMeta(name, version);
    if (m) {
      m.lastValidatedAt = at;
      m.status = 'active';
    }
  }

  /** Serializable snapshot for persistence. */
  toJSON(): StrategyMeta[] {
    return this.list().map((m) => ({ ...m, returns: [...m.returns] }));
  }

  load(metas: StrategyMeta[]): void {
    for (const m of metas) {
      // Instances are not persisted; only metadata/lineage is restored.
      this.register({ ...m, returns: [...m.returns] });
    }
  }
}
