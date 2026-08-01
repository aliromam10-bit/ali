import {
  type IStrategy,
  type TradeSignal,
  type VoteResult,
  type WeightedVote,
  type StrategyAuditRecord,
  type TradeResult,
  type StrategyPerformance,
} from './types';
import { type SanitizedData } from '../data/types';
import { type TradingConfig } from '../config/trading';
import { logger, logSignal, QUOTE } from '../utils';
import { Brain, type RegimeResult } from './brain';
import { ReasoningFeed } from '../reasoning/feed';
import fs from 'fs';
import path from 'path';
import { getDataDir } from '../persistence/paths';

interface PersistedStrategyState {
  confidence: number;
  weight: number;
}

export class StrategyEngine {
  private readonly symbol: string;
  private readonly strategies: IStrategy[];
  private readonly config: TradingConfig;
  private readonly weightMap: Map<string, number>;
  /** Configured (immutable) base weight per strategy, used as the anchor for
   *  AlphaPulse's score-driven live-weight adjustments. */
  private readonly baseWeightMap: Map<string, number>;
  private readonly enabled: Set<string>;
  readonly brain: Brain;
  private lastRegime: RegimeResult | null = null;
  private tradeResults: TradeResult[] = [];
  private strategyPerformances = new Map<string, StrategyPerformance>();

  constructor(symbol: string, strategies: IStrategy[], config: TradingConfig) {
    this.symbol = symbol;
    this.strategies = strategies;
    this.config = config;
    this.weightMap = new Map(config.strategyWeights.map((w) => [w.name, w.weight]));
    this.baseWeightMap = new Map(config.strategyWeights.map((w) => [w.name, w.weight]));
    this.enabled = new Set(strategies.map((s) => s.name));
    this.brain = new Brain();
    this.initPerformances();
  }

  /** Names of all strategies currently known to the engine (live or candidate). */
  getStrategyNames(): string[] {
    return this.strategies.map((s) => s.name);
  }

  /** Live IStrategy instance by name (used by the autonomous evolver). */
  getInstance(name: string): IStrategy | undefined {
    return this.strategies.find((s) => s.name === name);
  }

  /** Add a new strategy (e.g. a validated candidate promoted by AlphaPulse). */
  addStrategy(strategy: IStrategy): void {
    if (this.strategies.some((s) => s.name === strategy.name)) return;
    this.strategies.push(strategy);
    this.enabled.add(strategy.name);
    this.weightMap.set(strategy.name, 1);
    this.baseWeightMap.set(strategy.name, 1);
    if (!this.strategyPerformances.has(strategy.name)) {
      this.strategyPerformances.set(strategy.name, {
        strategy: strategy.name,
        trades: 0,
        wins: 0,
        losses: 0,
        totalPnl: 0,
        grossProfit: 0,
        grossLoss: 0,
        winRate: 0,
        avgPnl: 0,
        weight: 1,
        confidence: 1,
      });
    }
  }

  setEnabled(name: string, enabled: boolean): void {
    if (enabled) this.enabled.add(name);
    else this.enabled.delete(name);
  }

  isEnabled(name: string): boolean {
    return this.enabled.has(name);
  }

  /** Adjust a strategy's consensus weight (used by the autonomous engine). */
  setWeight(name: string, weight: number): void {
    this.weightMap.set(name, +Math.max(0.1, Math.min(2, weight)).toFixed(2));
    const perf = this.strategyPerformances.get(name);
    if (perf) perf.weight = this.weightMap.get(name)!;
  }

  /** Returns the current live weight (adjusted by learning). */
  getWeight(name: string): number {
    return this.weightMap.get(name) ?? this.baseWeightMap.get(name) ?? 1;
  }

  /** Returns the configured base weight for a strategy (the anchor AlphaPulse
   *  multiplies by its performance score). Falls back to the current weight. */
  getBaseWeight(name: string): number {
    return this.baseWeightMap.get(name) ?? this.weightMap.get(name) ?? 1;
  }

  private initPerformances(): void {
    for (const w of this.config.strategyWeights) {
      this.strategyPerformances.set(w.name, {
        strategy: w.name,
        trades: 0,
        wins: 0,
        losses: 0,
        totalPnl: 0,
        grossProfit: 0,
        grossLoss: 0,
        winRate: 0,
        avgPnl: 0,
        weight: w.weight,
        confidence: 1,
      });
    }
    if (!this.strategyPerformances.has('engine_vote')) {
      this.strategyPerformances.set('engine_vote', {
        strategy: 'engine_vote',
        trades: 0,
        wins: 0,
        losses: 0,
        totalPnl: 0,
        grossProfit: 0,
        grossLoss: 0,
        winRate: 0,
        avgPnl: 0,
        weight: 1,
        confidence: 1,
      });
    }
  }

  /**
   * Restores persisted AI confidence / weight for each strategy so that
   * self-improvement survives a bot restart. Only overrides fields that were
   * actually learned; counts are rebuilt separately from trade history.
   */
  restoreLearningState(): void {
    try {
      const file = this.learningStateFile();
      if (!fs.existsSync(file)) return;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
        string,
        PersistedStrategyState
      >;
      for (const [name, state] of Object.entries(saved)) {
        const perf = this.strategyPerformances.get(name);
        if (!perf) continue;
        if (typeof state.confidence === 'number') {
          perf.confidence = +Math.min(1.5, Math.max(0.05, state.confidence)).toFixed(3);
        }
        if (typeof state.weight === 'number') {
          // Anchor the live weight to the configured base weight scaled by the
          // learned confidence, so config rebalancing always takes effect and
          // learning tunes on top instead of clobbering the config values.
          const base = this.baseWeightMap.get(name) ?? 1;
          perf.weight = +Math.min(2, Math.max(0.1, base * perf.confidence)).toFixed(2);
          this.weightMap.set(name, perf.weight);
        }
      }
      logger.info('Restored AI learning state from disk', {
        strategies: Object.keys(saved).length,
      });
    } catch (err) {
      logger.warn('Failed to restore learning state', { error: (err as Error).message });
    }
  }

  /** Persists the current AI confidence / weight for every strategy. */
  saveLearningState(): void {
    try {
      const file = this.learningStateFile();
      const dir = path.dirname(file);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const out: Record<string, PersistedStrategyState> = {};
      for (const [name, perf] of this.strategyPerformances) {
        out[name] = { confidence: perf.confidence, weight: perf.weight };
      }
      fs.writeFileSync(file, JSON.stringify(out, null, 2));
    } catch (err) {
      logger.warn('Failed to save learning state', { error: (err as Error).message });
    }
  }

  private learningStateFile(): string {
    return path.join(getDataDir(), 'strategy-learning.json');
  }

  async evaluate(symbol: string, data: SanitizedData): Promise<VoteResult> {
    if (!data.candles?.length) throw new Error(`No candle data for ${symbol}`);
    const regime = this.brain.detectRegimeForSymbol(symbol, data.candles);
    this.lastRegime = regime;
    const feed = ReasoningFeed.getInstance();

    const regimeEmoji: Record<string, string> = {
      trending_up: '📈',
      trending_down: '📉',
      ranging: '📊',
      volatile: '⚡',
    };
    feed.push(
      'BRAIN',
      `🧠 Market regime: ${regimeEmoji[regime.regime] || '📊'} ${regime.regime.replace('_', ' ').toUpperCase()} (ADX: ${(regime.adx ?? 0).toFixed(1)}, BB width: ${((regime.bbWidth ?? 0) * 100).toFixed(1)}%, volatility: ${((regime.volatility ?? 0) * 100).toFixed(2)}%)`,
      symbol,
    );

    const settled = await Promise.allSettled(
      this.strategies
        .filter((s) => this.enabled.has(s.name) && (this.weightMap.get(s.name) ?? 1) >= 0.15)
        .map((s) =>
          Promise.resolve(s.evaluate(symbol, data)).then((signal) => ({
            strategy: s.name,
            signal,
          })),
        ),
    );
    const results = settled
      .filter(
        (r): r is PromiseFulfilledResult<{ strategy: string; signal: any }> =>
          r.status === 'fulfilled',
      )
      .map((r) => r.value);
    for (const r of settled) {
      if (r.status === 'rejected') {
        const reason = r.reason;
        const message = reason instanceof Error ? reason.message : String(reason ?? 'unknown');
        logger.error('Strategy evaluation failed', { error: message });
      }
    }

    const fmtName = (s: string): string => {
      const map: Record<string, string> = {
        ema_crossover: 'EMA Cross',
        macd_crossover: 'MACD Cross',
        rsi_mean_reversion: 'RSI Mom',
        stochastic_momentum: 'Stochastic',
        roc_momentum: 'ROC',
        bollinger_reversion: 'Bollinger Rev',
        vwap_reversion: 'VWAP Rev',
        atr_breakout: 'ATR Breakout',
        volume_breakout: 'Vol Breakout',
        multi_timeframe: 'Multi-TF',
        confirmation_engine: '13-Conf',
        supertrend: 'SuperTrend',
        hma_crossover: 'HMA Cross',
        keltner_breakout: 'Keltner',
        donchian_breakout: 'Donchian',
        triple_confirmation: 'Triple-Conf',
        pivot_reversal: 'Pivot Rev',
        volume_momentum: 'Vol Mom',
        adaptive_volatility: 'Adapt Vol',
        rsi_divergence: 'RSI Div',
        ema_confluence: 'EMA Conf',
      };
      return map[s] || s;
    };

    const votes: WeightedVote[] = [];
    let buyScore = 0;
    let sellScore = 0;
    let totalWeight = 0;

    for (const { strategy, signal } of results) {
      const baseWeight = this.weightMap.get(strategy) ?? 1;
      const adaptive = this.brain.getAdaptiveWeight(strategy, baseWeight, regime.regime);
      const perfConfidence = this.strategyPerformances.get(strategy)?.confidence ?? 1;
      const weight = +(adaptive * perfConfidence).toFixed(4);
      totalWeight += weight;

      if (!signal || signal.type === 'HOLD') {
        votes.push({ strategy, weight, signal, score: 0 });
        if (signal) {
          const reason = signal.reason || `confidence ${(signal.confidence * 100).toFixed(0)}%`;
          feed.push('STRATEGY', `📊 ${fmtName(strategy)}: HOLD — ${reason}`, symbol);
        } else {
          feed.push('STRATEGY', `📊 ${fmtName(strategy)}: no signal (insufficient data)`, symbol);
        }
        continue;
      }

      const directionalConfidence = signal.confidence;
      const score = weight * directionalConfidence;

      if (signal.type === 'BUY') buyScore += score;
      else if (signal.type === 'SELL') sellScore += score;

      votes.push({ strategy, weight, signal, score });

      const arrow = signal.type === 'BUY' ? '🟢' : '🔴';
      const reason = signal.reason || `confidence ${(directionalConfidence * 100).toFixed(0)}%`;
      feed.push('STRATEGY', `${arrow} ${fmtName(strategy)}: ${signal.type} — ${reason}`, symbol);
    }

    const threshold = process.env.ALPHA_VALIDATION === '1' ? 0.05 : this.config.consensusThreshold;
    // Committee share: BUY (or SELL) weight as a fraction of *all* voting weight,
    // including HOLD votes. HOLDs dilute confidence so a lone directional vote
    // among many holds can never produce a high-confidence signal. The dominant
    // direction must clear the threshold AND outvote the opposing side.
    const normalizedBuy = totalWeight > 0 ? buyScore / totalWeight : 0;
    const normalizedSell = totalWeight > 0 ? sellScore / totalWeight : 0;

    let finalSignal: TradeSignal | null = null;

    if (normalizedBuy >= threshold && normalizedBuy > normalizedSell) {
      finalSignal = this.buildSignal(symbol, 'BUY', normalizedBuy, votes);
      feed.push(
        'STRATEGY',
        `🎯 Consensus: BUY ${(normalizedBuy * 100).toFixed(0)}% (threshold ${(threshold * 100).toFixed(0)}%) — signal passed to risk manager`,
        symbol,
      );
    } else if (normalizedSell >= threshold && normalizedSell > normalizedBuy) {
      finalSignal = this.buildSignal(symbol, 'SELL', normalizedSell, votes);
      feed.push(
        'STRATEGY',
        `🎯 Consensus: SELL ${(normalizedSell * 100).toFixed(0)}% (threshold ${(threshold * 100).toFixed(0)}%) — signal passed to risk manager`,
        symbol,
      );
    } else {
      const dominant = normalizedBuy >= normalizedSell ? 'BUY' : 'SELL';
      const pct = (Math.max(normalizedBuy, normalizedSell) * 100).toFixed(0);
      feed.push(
        'STRATEGY',
        `⏸ Consensus not reached — ${dominant} ${pct}% below threshold ${(threshold * 100).toFixed(0)}%, holding`,
        symbol,
      );
    }

    const auditRecord: StrategyAuditRecord = {
      symbol,
      timestamp: Date.now(),
      individualVotes: votes,
      buyScore: +normalizedBuy.toFixed(4),
      sellScore: +normalizedSell.toFixed(4),
      totalWeight,
      finalSignal,
      consensusReached: finalSignal !== null,
      consensusThreshold: threshold,
      regime: this.lastRegime?.regime,
    };

    if (finalSignal) {
      logSignal({
        type: finalSignal.type,
        symbol,
        confidence: finalSignal.confidence,
        strategies: finalSignal.metadata.contributing as string[],
      });
    }

    logger.info('Strategy consensus', {
      symbol,
      buyScore: normalizedBuy,
      sellScore: normalizedSell,
      threshold,
      reached: finalSignal !== null,
      direction: finalSignal?.type ?? 'none',
    });

    return {
      signal: finalSignal,
      votes: {
        buy: votes.filter((v) => v.signal?.type === 'BUY').length,
        sell: votes.filter((v) => v.signal?.type === 'SELL').length,
        hold: votes.filter((v) => !v.signal || v.signal.type === 'HOLD').length,
      },
      agreement: finalSignal !== null,
      auditRecord,
    };
  }

  private buildSignal(
    symbol: string,
    type: 'BUY' | 'SELL',
    normalizedScore: number,
    votes: WeightedVote[],
  ): TradeSignal {
    const contributing = votes.filter((v) => v.signal?.type === type).map((v) => v.strategy);

    return {
      type,
      symbol,
      timestamp: Date.now(),
      strategy: 'engine_vote',
      confidence: normalizedScore,
      id: `${symbol}:${type}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
      metadata: {
        agreement: contributing.length,
        totalStrategies: this.strategies.length,
        contributing,
        weightedScore: normalizedScore,
        individualVotes: votes.map((v) => ({
          strategy: v.strategy,
          weight: v.weight,
          vote: v.signal?.type ?? 'HOLD',
          score: v.score,
        })),
      },
    };
  }

  recordTradeResult(result: TradeResult): void {
    this.tradeResults.push(result);
    if (this.tradeResults.length > 200) this.tradeResults = this.tradeResults.slice(-200);

    const isProfitable = result.pnl > 0;
    const isBreakeven = result.pnl === 0;

    const strats =
      result.contributingStrategies.length > 0 ? result.contributingStrategies : ['engine_vote'];
    for (const s of strats) {
      const perf = this.strategyPerformances.get(s);
      if (!perf) continue;

      // Breakeven trades don't carry directional signal — skip them from
      // performance stats so winRate stays meaningful.
      if (!isBreakeven) {
        perf.trades++;
        if (isProfitable) perf.wins++;
        else perf.losses++;
      }
      perf.totalPnl += result.pnl;
      if (result.pnl > 0) perf.grossProfit += result.pnl;
      else if (result.pnl < 0) perf.grossLoss += Math.abs(result.pnl);
      perf.winRate = perf.trades > 0 ? perf.wins / perf.trades : 0;
      perf.avgPnl = perf.trades > 0 ? perf.totalPnl / perf.trades : 0;

      // AI confidence reinforcement: reward successful patterns, penalize losing ones.
      if (this.config.adaptiveWeightsEnabled) {
        const before = perf.confidence;
        if (isProfitable) {
          // Increase confidence only for patterns that actually made money.
          perf.confidence = +Math.min(
            1.5,
            perf.confidence + 0.05 + Math.min(result.pnlPercent ?? 0, 0.01) * 2,
          ).toFixed(3);
        } else if (!isBreakeven) {
          // Reduce confidence for losing patterns (false signals).
          perf.confidence = +Math.max(0.05, perf.confidence - 0.2).toFixed(3);
        }
        perf.weight = +Math.min(2.0, Math.max(0.1, perf.confidence)).toFixed(2);
        this.weightMap.set(s, perf.weight);
        if (perf.confidence !== before) {
          ReasoningFeed.getInstance().push(
            'BRAIN',
            `${isProfitable ? '📈' : '📉'} AI confidence for ${s}: ${before.toFixed(2)} → ${perf.confidence.toFixed(2)} (${isProfitable ? 'win' : 'loss'})`,
            this.symbol,
          );
        }
      }
    }

    const analysis = this.analyzeMistake(result, isProfitable, isBreakeven);
    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `📊 Trade closed: ${result.side} ${result.positionSize} ${result.symbol} — PnL: ${result.pnl >= 0 ? '+' : ''}${result.pnl.toFixed(2)} ${QUOTE} (${(result.pnlPercent * 100).toFixed(2)}%), reason: ${result.exitReason}`,
      result.symbol,
    );
    ReasoningFeed.getInstance().push('BRAIN', `🧠 ${analysis}`, result.symbol);

    // Persist AI confidence / weight so self-improvement survives restart.
    this.saveLearningState();
  }

  /**
   * Analyzes a closed trade to detect false signals / mistakes and produce a
   * human-readable lesson the AI engine uses for continuous improvement.
   */
  private analyzeMistake(result: TradeResult, isProfitable: boolean, isBreakeven: boolean): string {
    if (result.contributingStrategies.length === 0) {
      return 'Lesson: trade closed with no contributing strategies recorded (entry context missing).';
    }

    if (isProfitable) {
      return `Lesson: WIN — regime ${result.marketRegime}, vol ${(result.volatility * 100).toFixed(1)}%, trend ${result.trend}, vol×${result.volume.toFixed(2)}. Confidence ${(result.confidence * 100).toFixed(0)}%. Reinforcing ${result.contributingStrategies.join(', ')}.`;
    }

    if (isBreakeven) {
      return `Lesson: BREAKEVEN — no edge captured. Review ${result.contributingStrategies.join(', ')} entry timing.`;
    }

    const regimeMismatch =
      (result.marketRegime === 'ranging' && result.trend !== 'neutral') ||
      (result.marketRegime === 'trending_up' && result.side === 'SELL') ||
      (result.marketRegime === 'trending_down' && result.side === 'BUY');

    const parts: string[] = [
      `Lesson: LOSS — regime ${result.marketRegime}, vol ${(result.volatility * 100).toFixed(1)}%, trend ${result.trend}, vol×${result.volume.toFixed(2)}.`,
    ];
    if (result.exitReason === 'stop_loss') {
      parts.push('Stopped out: SL too tight or trend reversed — widen filter in volatile regimes.');
    }
    if (regimeMismatch) {
      parts.push('Possible false signal: strategy voted against the dominant regime.');
    }
    if (result.volume > 3) {
      parts.push('High volume at entry suggests possible exhaustion / manipulation.');
    }
    parts.push(`Penalizing confidence of ${result.contributingStrategies.join(', ')}.`);
    return parts.join(' ');
  }

  getTradeResults(): TradeResult[] {
    return [...this.tradeResults];
  }

  getStrategyPerformances(): StrategyPerformance[] {
    return [...this.strategyPerformances.values()].sort((a, b) => b.weight - a.weight);
  }
}
