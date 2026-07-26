import { PerformanceDatabase, type PerformanceRecord, type AdaptiveChange } from './database';
import { type StrategyEngine } from '../strategy/engine';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface LearningState {
  totalTradesTracked: number;
  strategyCount: number;
  recentChanges: AdaptiveChange[];
  lastEvaluation: number;
}

export class LearningEngine {
  private db: PerformanceDatabase;
  private engine: StrategyEngine;
  private feed: ReasoningFeed;
  private evaluationTimer: ReturnType<typeof setInterval> | null = null;
  private lastEvaluation = 0;
  private evalIntervalMs: number;
  private totalTradesTracked = 0;

  constructor(engine: StrategyEngine, evalIntervalMs = 30 * 60 * 1000) {
    this.db = new PerformanceDatabase();
    this.engine = engine;
    this.feed = ReasoningFeed.getInstance();
    this.evalIntervalMs = evalIntervalMs;
    this.totalTradesTracked = this.db.getRecordCount();
  }

  start(): void {
    this.evaluate();
    this.evaluationTimer = setInterval(() => this.evaluate(), this.evalIntervalMs);
    logger.info('LearningEngine started', { evalIntervalMs: this.evalIntervalMs });
  }

  stop(): void {
    if (this.evaluationTimer) clearInterval(this.evaluationTimer);
    this.evaluationTimer = null;
  }

  recordTradeResult(result: {
    strategy: string;
    contributingStrategies?: string[];
    pnl: number;
    side: string;
    exitReason: string;
    marketRegime: string;
    confidence: number;
  }): void {
    // Build the full set of strategies whose outcome should be recorded in
    // memory. Without this, multi-strategy trades only ever update the lead
    // strategy and the rest of the contributing strategies never learn.
    const strategies = new Set<string>(result.contributingStrategies ?? []);
    if (result.strategy && result.strategy !== 'unknown' && result.strategy !== 'engine_vote') strategies.add(result.strategy);
    if (strategies.size === 0) strategies.add('engine_vote');

    for (const strategy of strategies) {
      let perf = this.engine.getStrategyPerformances().find((p) => p.strategy === strategy);
      if (!perf) {
        perf = this.engine.getStrategyPerformances().find((p) => p.strategy === 'engine_vote');
        if (!perf) continue;
      }

      const record: PerformanceRecord = {
        timestamp: Date.now(),
        strategy,
        trades: perf.trades,
        wins: perf.wins,
        losses: perf.losses,
        totalPnl: perf.totalPnl,
        winRate: perf.winRate,
        avgPnl: perf.avgPnl,
        sharpe:
          perf.trades > 1 && perf.avgPnl !== 0
            ? (perf.avgPnl / Math.abs(perf.avgPnl)) *
              Math.sqrt(perf.trades) *
              (perf.winRate * 2 - 1)
            : 0,
        maxDrawdown: 0,
        profitFactor:
          perf.grossProfit > 0 && perf.grossLoss > 0
            ? +(perf.grossProfit / perf.grossLoss).toFixed(4)
            : perf.grossProfit > 0
              ? Infinity
              : perf.grossLoss > 0
                ? 0
                : 1,
        expectancy: perf.avgPnl,
        confidence: perf.confidence,
        weight: perf.weight,
      };
      this.db.recordPerformance(record);

      this.db.recordRegimePerformance({
        regime: result.marketRegime,
        strategy,
        trades: perf.trades,
        winRate: perf.winRate,
        avgPnl: perf.avgPnl,
      });

      this.totalTradesTracked++;
    }
  }

  getDatabase(): PerformanceDatabase {
    return this.db;
  }

  getState(): LearningState {
    return {
      totalTradesTracked: this.totalTradesTracked,
      strategyCount: this.engine.getStrategyNames().length,
      recentChanges: this.db.getChanges(20),
      lastEvaluation: this.lastEvaluation,
    };
  }

  private evaluate(): void {
    try {
      this.lastEvaluation = Date.now();
      const performances = this.engine.getStrategyPerformances();

      for (const perf of performances) {
        if (perf.trades < 5) continue;

        const adjustment = this.db.shouldAdjustWeight(perf.strategy, perf.winRate, 10);
        if (!adjustment.adjust) continue;

        const currentWeight = perf.weight;
        let newWeight = currentWeight;

        if (adjustment.direction === 'up') {
          newWeight = Math.min(2.0, currentWeight + 0.15);
        } else if (adjustment.direction === 'down') {
          newWeight = Math.max(0.1, currentWeight - 0.15);
        }

        if (Math.abs(newWeight - currentWeight) > 0.01) {
          this.engine.setWeight(perf.strategy, newWeight);

          const change: AdaptiveChange = {
            timestamp: Date.now(),
            strategy: perf.strategy,
            previousWeight: currentWeight,
            newWeight,
            reason: `${adjustment.direction === 'up' ? 'Improving' : 'Declining'} performance (win rate ${(perf.winRate * 100).toFixed(0)}%, ${perf.trades} trades)`,
            statisticalConfidence: adjustment.confidence,
          };
          this.db.recordAdaptiveChange(change);

          this.feed.push(
            'BRAIN',
            `🧠 Adaptive weight: ${perf.strategy} ${currentWeight.toFixed(2)} → ${newWeight.toFixed(2)} (${adjustment.direction}, conf ${(adjustment.confidence * 100).toFixed(0)}%)`,
          );
        }
      }

      logger.info('LearningEngine: adaptive evaluation complete', {
        strategies: performances.length,
      });
    } catch (err) {
      logger.error('LearningEngine: evaluation error', { error: (err as Error).message });
    }
  }
}
