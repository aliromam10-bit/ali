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
import { logger, logSignal } from '../utils';
import { Brain, type RegimeResult } from './brain';
import { ReasoningFeed } from '../reasoning/feed';

export class StrategyEngine {
  private readonly symbol: string;
  private readonly strategies: IStrategy[];
  private readonly config: TradingConfig;
  private readonly weightMap: Map<string, number>;
  readonly brain: Brain;
  private lastRegime: RegimeResult | null = null;
  private tradeResults: TradeResult[] = [];
  private strategyPerformances = new Map<string, StrategyPerformance>();

  constructor(symbol: string, strategies: IStrategy[], config: TradingConfig) {
    this.symbol = symbol;
    this.strategies = strategies;
    this.config = config;
    this.weightMap = new Map(config.strategyWeights.map((w) => [w.name, w.weight]));
    this.brain = new Brain();
    this.initPerformances();
  }

  private initPerformances(): void {
    for (const w of this.config.strategyWeights) {
      this.strategyPerformances.set(w.name, {
        strategy: w.name,
        trades: 0,
        wins: 0,
        losses: 0,
        totalPnl: 0,
        winRate: 0,
        avgPnl: 0,
        weight: w.weight,
      });
    }
  }

  async evaluate(data: SanitizedData): Promise<VoteResult> {
    const regime = this.brain.detectRegime(data.candles);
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
      `🧠 Market regime: ${regimeEmoji[regime.regime] || '📊'} ${regime.regime.replace('_', ' ').toUpperCase()} (ADX: ${regime.adx.toFixed(1)}, BB width: ${(regime.bbWidth * 100).toFixed(1)}%, volatility: ${(regime.volatility * 100).toFixed(2)}%)`,
      this.symbol,
    );

    const settled = await Promise.allSettled(
      this.strategies.map((s) =>
        Promise.resolve(s.evaluate(this.symbol, data)).then((signal) => ({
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
        logger.error('Strategy evaluation failed', { error: (r.reason as Error).message });
      }
    }

    const fmtName = (s: string): string => {
      const map: Record<string, string> = {
        ema_crossover: 'EMA Cross',
        macd_crossover: 'MACD Cross',
        adx_trend: 'ADX Trend',
        rsi_mean_reversion: 'RSI Mom',
        stochastic_momentum: 'Stochastic',
        roc_momentum: 'ROC',
        bollinger_reversion: 'Bollinger Rev',
        vwap_reversion: 'VWAP Rev',
        atr_breakout: 'ATR Breakout',
        volatility_contraction: 'Vol Contract',
        obv_confirmation: 'OBV Confirm',
        volume_breakout: 'Vol Breakout',
        multi_timeframe: 'Multi-TF',
      };
      return map[s] || s;
    };

    const votes: WeightedVote[] = [];
    let buyScore = 0;
    let sellScore = 0;
    let totalWeight = 0;
    let holdWeight = 0;

    for (const { strategy, signal } of results) {
      const baseWeight = this.weightMap.get(strategy) ?? 1;
      const weight = this.brain.getAdaptiveWeight(strategy, baseWeight, regime.regime);
      totalWeight += weight;

      if (!signal || signal.type === 'HOLD') {
        holdWeight += weight;
        votes.push({ strategy, weight, signal, score: 0 });
        if (signal) {
          const reason = signal.reason || `confidence ${(signal.confidence * 100).toFixed(0)}%`;
          feed.push('STRATEGY', `📊 ${fmtName(strategy)}: HOLD — ${reason}`, this.symbol);
        } else {
          feed.push(
            'STRATEGY',
            `📊 ${fmtName(strategy)}: no signal (insufficient data)`,
            this.symbol,
          );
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
      feed.push(
        'STRATEGY',
        `${arrow} ${fmtName(strategy)}: ${signal.type} — ${reason}`,
        this.symbol,
      );
    }

    const threshold = this.config.consensusThreshold;
    const votingWeight = totalWeight - holdWeight;
    const normalizedBuy = votingWeight > 0 ? buyScore / votingWeight : 0;
    const normalizedSell = votingWeight > 0 ? sellScore / votingWeight : 0;

    let finalSignal: TradeSignal | null = null;

    if (normalizedBuy >= threshold) {
      finalSignal = this.buildSignal('BUY', normalizedBuy, votes);
      feed.push(
        'STRATEGY',
        `🎯 Consensus: BUY ${(normalizedBuy * 100).toFixed(0)}% (threshold ${(threshold * 100).toFixed(0)}%) — signal passed to risk manager`,
        this.symbol,
      );
    } else if (normalizedSell >= threshold) {
      finalSignal = this.buildSignal('SELL', normalizedSell, votes);
      feed.push(
        'STRATEGY',
        `🎯 Consensus: SELL ${(normalizedSell * 100).toFixed(0)}% (threshold ${(threshold * 100).toFixed(0)}%) — signal passed to risk manager`,
        this.symbol,
      );
    } else {
      const dominant = normalizedBuy >= normalizedSell ? 'BUY' : 'SELL';
      const pct = (Math.max(normalizedBuy, normalizedSell) * 100).toFixed(0);
      feed.push(
        'STRATEGY',
        `⏸ Consensus not reached — ${dominant} ${pct}% below threshold ${(threshold * 100).toFixed(0)}%, holding`,
        this.symbol,
      );
    }

    const auditRecord: StrategyAuditRecord = {
      symbol: this.symbol,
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
        symbol: this.symbol,
        confidence: finalSignal.confidence,
        strategies: finalSignal.metadata.contributing as string[],
      });
    }

    logger.info('Strategy consensus', {
      symbol: this.symbol,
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
    type: 'BUY' | 'SELL',
    normalizedScore: number,
    votes: WeightedVote[],
  ): TradeSignal {
    const contributing = votes.filter((v) => v.signal?.type === type).map((v) => v.strategy);

    return {
      type,
      symbol: this.symbol,
      timestamp: Date.now(),
      strategy: 'engine_vote',
      confidence: normalizedScore,
      id: `${this.symbol}:${type}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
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
    for (const s of result.contributingStrategies) {
      const perf = this.strategyPerformances.get(s);
      if (!perf) continue;

      perf.trades++;
      if (isProfitable) perf.wins++;
      else perf.losses++;
      perf.totalPnl += result.pnl;
      perf.winRate = perf.trades > 0 ? perf.wins / perf.trades : 0;
      perf.avgPnl = perf.trades > 0 ? perf.totalPnl / perf.trades : 0;

      if (this.config.adaptiveWeightsEnabled && perf.trades >= 3) {
        const newWeight = Math.max(0.1, Math.min(2.0, perf.winRate * 2));
        perf.weight = +newWeight.toFixed(2);
        this.weightMap.set(s, perf.weight);
      }
    }

    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `📊 Trade closed: ${result.side} ${result.positionSize} ${result.symbol} — PnL: ${result.pnl >= 0 ? '+' : ''}${result.pnl.toFixed(2)} USDT (${(result.pnlPercent * 100).toFixed(2)}%), reason: ${result.exitReason}`,
      result.symbol,
    );
  }

  getTradeResults(): TradeResult[] {
    return [...this.tradeResults];
  }

  getStrategyPerformances(): StrategyPerformance[] {
    return [...this.strategyPerformances.values()].sort((a, b) => b.weight - a.weight);
  }
}
