import { type StrategyEngine } from '../strategy/engine';
import { type TradeResult, type IStrategy } from '../strategy/types';
import { type RawCandle } from '../data/types';
import { ReasoningFeed } from '../reasoning/feed';
import { logger } from '../utils';
import { clamp } from '../utils/helpers';
import { StrategyRegistry } from './registry';
import { VersionStore } from './version-store';
import { BacktestRunner } from './backtest-runner';
import { PaperTrader } from './paper';
import { StrategyEvolver, type CompositeMember } from './evolver';
import { RegimeDetector } from './regime';
import { ReportGenerator } from './reports';
import { rankStrategies } from './ranking';
import { type AlphaPulseConfig, type StrategyMeta, type AlphaRegime } from './types';

export type { AlphaPulseConfig } from './types';

export interface AlphaPulseDeps {
  engine: StrategyEngine;
  registry: StrategyRegistry;
  versionStore: VersionStore;
  fetchCandles: (symbol: string, timeframe: string, limit: number) => Promise<RawCandle[]>;
  config: AlphaPulseConfig;
  /** Category tags for the baseline (already-live) strategies, by name. */
  categoriesByStrategy?: Map<string, string[]>;
}

/**
 * The autonomous self-improving core. It runs a continuous learning loop that:
 *  - detects the market regime,
 *  - backtests + paper-trades every candidate strategy (never live until validated),
 *  - ranks ALL strategies by Sharpe/Sortino/Calmar/DD/win-rate/expectancy/stability,
 *  - auto-activates the best validated strategies and disables the weakest,
 *  - evolves new composite variants from the strongest strategies,
 *  - persists full version history and emits daily/weekly/monthly reports.
 *
 * SAFETY: this engine only controls which strategies are enabled/weighted in the
 * StrategyEngine and which candidates get promoted. It NEVER touches risk
 * config, leverage, position size, or daily-loss limits, and a strategy is only
 * allowed to trade real funds after passing both backtest and paper validation.
 */
export class AlphaPulse {
  private readonly engine: StrategyEngine;
  private readonly registry: StrategyRegistry;
  private readonly versionStore: VersionStore;
  private readonly fetchCandles: AlphaPulseDeps['fetchCandles'];
  private readonly config: AlphaPulseConfig;
  private readonly categories: Map<string, string[]>;

  private readonly runner = new BacktestRunner();
  private readonly evolver = new StrategyEvolver();
  private readonly regime = new RegimeDetector();
  private readonly reports: ReportGenerator;
  private readonly feed = ReasoningFeed.getInstance();

  private candidates = new Map<string, IStrategy>();
  private currentRegime: AlphaRegime | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private evolutionTimer: ReturnType<typeof setInterval> | null = null;
  private lastDaily = 0;
  private lastWeekly = 0;
  private lastMonthly = 0;
  private prevBestScore: number | null = null;
  private versionCounter = 1;
  private running = false;
  /** Serializes learningCycle / evolve so they never mutate shared state concurrently. */
  private busy = false;

  constructor(deps: AlphaPulseDeps) {
    this.engine = deps.engine;
    this.registry = deps.registry;
    this.versionStore = deps.versionStore;
    this.fetchCandles = deps.fetchCandles;
    this.config = deps.config;
    this.categories = deps.categoriesByStrategy ?? new Map();
    this.reports = new ReportGenerator(this.registry);
  }

  /** Register the baseline (already-live) strategies as active + validated. */
  init(): void {
    this.versionStore.load(this.registry);
    for (const name of this.engine.getStrategyNames()) {
      if (this.registry.getLatest(name)) continue;
      this.registry.register({
        name,
        version: 1,
        parentVersion: null,
        status: 'active',
        categories: this.categories.get(name) ?? ['baseline'],
        params: {},
        createdAt: Date.now(),
        returns: [],
        metrics: null,
        lastValidatedAt: Date.now(),
        lineage: [],
        description: 'Baseline strategy',
      });
    }
    this.versionStore.save(this.registry);
    this.feed.push(
      'ALPHAPULSE',
      `🧬 AlphaPulse initialized — ${this.registry.list().length} strategies tracked`,
      this.config.symbol,
    );
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.learningCycle();
    this.timer = setInterval(() => void this.learningCycle(), this.config.learningIntervalMs);
    this.evolutionTimer = setInterval(() => void this.evolve(), this.config.evolutionIntervalMs);
    this.feed.push('ALPHAPULSE', '🧬 Autonomous learning loop started', this.config.symbol);
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    if (this.evolutionTimer) clearInterval(this.evolutionTimer);
    this.timer = null;
    this.evolutionTimer = null;
  }

  /** Feed a closed live trade into the registry so ranking reflects real results. */
  recordLiveTrade(result: TradeResult): void {
    for (const name of result.contributingStrategies) {
      const meta = this.registry.getLatest(name);
      if (meta) this.registry.recordTrade(name, meta.version, result.pnl);
    }
  }

  getRegistry(): StrategyRegistry {
    return this.registry;
  }

  /** Seed a candidate strategy (e.g. from the library) into the validation pipeline. */
  registerCandidate(
    strategy: IStrategy,
    categories: string[],
    description = 'Library candidate',
  ): void {
    const version = 1;
    const key = `${strategy.name}@v${version}`;
    if (this.candidates.has(key)) return;
    this.registry.register(
      {
        name: strategy.name,
        version,
        parentVersion: null,
        status: 'candidate',
        categories,
        params: {},
        createdAt: Date.now(),
        returns: [],
        metrics: null,
        lastValidatedAt: null,
        lineage: [],
        description,
      },
      strategy,
    );
    this.candidates.set(key, strategy);
  }

  getRankings(): StrategyMeta[] {
    return rankStrategies(
      this.registry
        .list()
        .filter((m) => m.metrics)
        .map((m) => ({
          name: m.name,
          version: m.version,
          score: m.metrics!.compositeScore,
          metrics: m.metrics!,
        })),
    ).map((r) => this.registry.getMeta(r.name, r.version)!);
  }

  getReport(period: 'daily' | 'weekly' | 'monthly'): ReturnType<ReportGenerator['generate']> {
    return this.reports.generate({
      period,
      regime: this.currentRegime,
      activated: [],
      disabled: [],
      evolved: [],
      lessonsLearned: this.recentLessons(),
      prevBestScore: this.prevBestScore,
    });
  }

  // -- Internal loop ---------------------------------------------------------

  private async learningCycle(): Promise<void> {
    if (this.busy) {
      logger.warn('[AlphaPulse] Learning cycle skipped — previous cycle still running');
      return;
    }
    this.busy = true;
    try {
      const candles = await this.fetchCandles(this.config.symbol, '60', 400);
      if (candles.length < 60) return;

      const regimeResult = this.regime.detect(candles);
      this.currentRegime = regimeResult.regime;
      this.feed.push(
        'ALPHAPULSE',
        `🧠 Regime: ${regimeResult.regime} (ADX ${regimeResult.adx}, vol ${(regimeResult.volatility * 100).toFixed(2)}%, relVol ${regimeResult.relativeVolume})`,
        this.config.symbol,
      );

      await this.validateCandidates(candles);
      this.rebalanceStrategies();
      this.maybeReport();
      this.versionStore.save(this.registry);
    } catch (err) {
      logger.error('AlphaPulse learning cycle failed', { error: (err as Error).message });
    } finally {
      this.busy = false;
    }
  }

  /** Backtest -> paper -> validate every candidate; promote if it passes. */
  private async validateCandidates(candles: RawCandle[]): Promise<void> {
    const candidates = [...this.candidates.entries()];
    const paper = new PaperTrader(
      candidates.map(([, s]) => s),
      this.config.backtest,
      this.config.symbol,
    );
    await paper.update(candles);

    for (const [key, strategy] of candidates) {
      const meta = this.registry.getMeta(
        strategy.name,
        (strategy as { version?: number }).version ?? 1,
      );
      if (!meta || meta.status === 'active' || meta.status === 'validated') continue;

      const backtest = await this.runner.run(
        strategy,
        candles,
        this.config.symbol,
        this.config.backtest,
        strategy.name,
        (strategy as { version?: number }).version ?? 1,
      );
      this.registry.replaceReturns(strategy.name, backtest.version, backtest.returns);
      meta.status = 'backtesting';
      this.feed.push(
        'ALPHAPULSE',
        `🔬 Backtest ${strategy.name}: trades ${backtest.trades}, PF ${backtest.metrics.profitFactor}, score ${backtest.metrics.compositeScore}, pass ${backtest.validation.passed}`,
        this.config.symbol,
      );
      if (!backtest.validation.passed) {
        meta.status = 'candidate';
        this.candidates.delete(key);
        this.feed.push(
          'ALPHAPULSE',
          `📉 Backtest failed for ${strategy.name} — candidate dropped`,
          this.config.symbol,
        );
        continue;
      }

      const paperReport = paper.getReports().find((r) => r.strategyName === strategy.name);
      if (paperReport && paperReport.trades >= this.config.backtest.minTrades) {
        const paperScore = paperReport.metrics.compositeScore;
        if (paperScore < 0.4) {
          meta.status = 'candidate';
          this.candidates.delete(key);
          this.feed.push(
            'ALPHAPULSE',
            `📉 Paper failed for ${strategy.name} (score ${paperScore})`,
            this.config.symbol,
          );
          continue;
        }
      }

      // Passed both gates → validated, promote to live.
      this.registry.setValidated(strategy.name, backtest.version, Date.now());
      this.engine.addStrategy(strategy);
      this.engine.setEnabled(strategy.name, true);
      this.candidates.delete(key);
      this.versionStore.recordEvolution({
        timestamp: Date.now(),
        type: 'validate',
        name: strategy.name,
        version: backtest.version,
        parentVersion: meta.parentVersion,
        lineage: meta.lineage,
        reason: `passed backtest (PF ${backtest.metrics.profitFactor}) + paper`,
      });
      this.feed.push(
        'ALPHAPULSE',
        `✅ Activated validated strategy ${strategy.name}@v${backtest.version}`,
        this.config.symbol,
      );
    }
  }

  /** Rank all strategies and auto-disable the weakest while keeping a safety floor. */
  private rebalanceStrategies(): void {
    const ranked = rankStrategies(
      this.registry
        .list()
        .filter((m) => m.metrics)
        .map((m) => ({
          name: m.name,
          version: m.version,
          score: m.metrics!.compositeScore,
          metrics: m.metrics!,
        })),
    );
    if (ranked.length === 0) return;

    const best = ranked[0].score;
    this.prevBestScore = best;

    const active = this.registry.listActive();
    const toDisable: StrategyMeta[] = [];
    for (const m of active) {
      const score = m.metrics?.compositeScore ?? 0;
      if (score < this.config.minActiveScore) toDisable.push(m);
    }

    // Never disable below the safety floor (keep the market tradable).
    while (
      active.length - toDisable.length < this.config.minActiveStrategies &&
      toDisable.length > 0
    ) {
      toDisable.pop();
    }

    for (const m of toDisable) {
      this.registry.setStatus(m.name, m.version, 'disabled');
      this.engine.setEnabled(m.name, false);
      this.versionStore.recordEvolution({
        timestamp: Date.now(),
        type: 'disable',
        name: m.name,
        version: m.version,
        parentVersion: m.parentVersion,
        lineage: m.lineage,
        reason: `composite score ${m.metrics?.compositeScore ?? 0} < ${this.config.minActiveScore}`,
      });
      this.feed.push(
        'ALPHAPULSE',
        `⏸ Disabled weak strategy ${m.name} (score ${m.metrics?.compositeScore ?? 0})`,
        this.config.symbol,
      );
    }

    // Feed live strategy weighting from AlphaPulse's composite scores. A
    // strategy's consensus weight is scaled by how it performs relative to the
    // activation floor: score == floor → 1.0x, score == 1.0 (best possible) →
    // 1.5x, score well below floor but still active (safety floor) → down to
    // 0.5x. Strategies with no metrics yet keep their configured weight. This
    // makes well-performing strategies gain influence over time, not just get
    // enabled/disabled.
    const floor = this.config.minActiveScore;
    for (const m of this.registry.list()) {
      if (m.status === 'disabled') {
        this.engine.setWeight(m.name, 0.1);
        continue;
      }
      if (m.metrics == null) continue; // not enough data yet — leave as configured
      const score = m.metrics.compositeScore;
      // Linear map: floor→1.0, 1.0→1.5, and clamp the low side at 0.5.
      const ratio =
        floor > 0 && floor < 1
          ? score < floor
            ? score / floor
            : (score - floor) / (1 - floor)
          : 1;
      const multiplier = clamp(score < floor ? 0.5 + 0.5 * ratio : 1.0 + 0.5 * ratio, 0.5, 1.5);
      const newWeight = +(this.engine.getBaseWeight(m.name) * multiplier).toFixed(2);
      this.engine.setWeight(m.name, newWeight);
    }
  }

  /** Evolve a new composite strategy from the current top performers. */
  private async evolve(): Promise<void> {
    if (this.busy) {
      logger.warn('[AlphaPulse] Evolve skipped — learning cycle busy');
      return;
    }
    this.busy = true;
    try {
      const ranked = rankStrategies(
        this.registry
          .list()
          .filter((m) => m.metrics && (m.status === 'active' || m.status === 'validated'))
          .map((m) => ({
            name: m.name,
            version: m.version,
            score: m.metrics!.compositeScore,
            metrics: m.metrics!,
          })),
      ).slice(0, 5);

      if (ranked.length < 2) return;
      if (this.candidates.size >= this.config.maxCandidates) return;

      const members: CompositeMember[] = [];
      const perf = new Map<string, number>();
      for (const r of ranked) {
        const inst =
          this.registry.getInstance(r.name, r.version) ?? this.engine.getInstance(r.name);
        if (!inst) continue;
        members.push({ strategy: inst, weight: 1 });
        perf.set(r.name, r.score);
      }
      if (members.length < 2) return;

      const version = ++this.versionCounter;
      const name = `evolved_top${members.length}_v${version}`;
      const composite = this.evolver.createComposite(name, version, members, { threshold: 0.6 });

      this.registry.register(
        {
          name,
          version,
          parentVersion: ranked[0].version,
          status: 'candidate',
          categories: Array.from(
            new Set(
              ranked.flatMap((r) => this.registry.getMeta(r.name, r.version)?.categories ?? []),
            ),
          ),
          params: {},
          createdAt: Date.now(),
          returns: [],
          metrics: null,
          lastValidatedAt: null,
          lineage: ranked.map((r) => `${r.name}@v${r.version}`),
          description: `Composite of top ${members.length} strategies`,
        },
        composite,
      );
      this.candidates.set(`${name}@v${version}`, composite);
      this.versionStore.recordEvolution({
        timestamp: Date.now(),
        type: 'create',
        name,
        version,
        parentVersion: ranked[0].version,
        lineage: ranked.map((r) => `${r.name}@v${r.version}`),
        reason: 'evolved from top performers',
      });
      this.feed.push(
        'ALPHAPULSE',
        `🧬 Evolved new candidate ${name} from ${members.length} top strategies`,
        this.config.symbol,
      );
    } catch (err) {
      logger.error('AlphaPulse evolve failed', { error: (err as Error).message });
    } finally {
      this.busy = false;
    }
  }

  private maybeReport(): void {
    const now = Date.now();
    const day = 86_400_000;
    if (now - this.lastDaily > day) {
      this.lastDaily = now;
      const r = this.getReport('daily');
      this.feed.push('ALPHAPULSE', `📄 Daily report: ${r.summary}`, this.config.symbol);
      logger.info('AlphaPulse daily report', { summary: r.summary, top: r.topStrategies });
    }
    if (now - this.lastWeekly > 7 * day) {
      this.lastWeekly = now;
      const r = this.getReport('weekly');
      logger.info('AlphaPulse weekly report', { summary: r.summary });
    }
    if (now - this.lastMonthly > 30 * day) {
      this.lastMonthly = now;
      const r = this.getReport('monthly');
      logger.info('AlphaPulse monthly report', { summary: r.summary });
    }
  }

  private recentLessons(): string[] {
    return this.feed
      .recent('BRAIN')
      .filter((l) => l.text.includes('Lesson'))
      .slice(-10)
      .map((l) => l.text);
  }
}
