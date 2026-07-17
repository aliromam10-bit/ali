import { type TradeResult } from '../strategy/types';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import fs from 'fs';
import path from 'path';
import { getDataDir } from '../persistence/paths';

export interface JournalEntry {
  id: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  entryPrice: number;
  exitPrice: number;
  pnl: number;
  pnlPercent: number;
  exitReason: string;
  marketRegime: string;
  trend: string;
  volatilityBucket: string;
  volumeBucket: string;
  contributingStrategies: string[];
  confidence: number;
  lesson: string;
  outcome: 'win' | 'loss' | 'breakeven';
  timestamp: number;
}

export interface FeatureStats {
  key: string;
  value: string;
  trades: number;
  wins: number;
  winRate: number;
  avgPnl: number;
  edge: number; // winRate - baseline
}

function volatilityBucket(vol: number): string {
  if (vol < 0.01) return 'low';
  if (vol < 0.03) return 'medium';
  return 'high';
}

function volumeBucket(v: number): string {
  if (v < 0.8) return 'low';
  if (v < 1.5) return 'normal';
  return 'high';
}

/**
 * AI Trade Journal: a persistent, self-learning trade log. Every closed trade
 * is stored with its feature signature (regime, trend, volatility, volume,
 * exit reason, contributing strategies) and a generated lesson. The journal
 * aggregates per-feature win rates so the bot can reason about *why* it wins or
 * loses and surface the best/worst conditions — the foundation for continuous
 * improvement beyond raw strategy weights.
 */
export class AiTradeJournal {
  private entries: JournalEntry[] = [];
  private readonly feed: ReasoningFeed;
  private readonly file: string;
  private baselineWinRate = 0.5;

  constructor() {
    this.feed = ReasoningFeed.getInstance();
    this.file = path.join(getDataDir(), 'ai-trade-journal.jsonl');
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.file)) {
        const lines = fs.readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean);
        this.entries = lines.map((l) => JSON.parse(l) as JournalEntry);
        this.recomputeBaseline();
      }
    } catch (err) {
      logger.warn('AiTradeJournal: failed to load', { error: (err as Error).message });
    }
  }

  private recomputeBaseline(): void {
    if (this.entries.length === 0) {
      this.baselineWinRate = 0.5;
      return;
    }
    const wins = this.entries.filter((e) => e.outcome === 'win').length;
    this.baselineWinRate = wins / this.entries.length;
  }

  /** Records a closed trade, persists it, and emits a learning note. */
  recordTrade(result: TradeResult): JournalEntry {
    const outcome: JournalEntry['outcome'] =
      result.pnl > 0 ? 'win' : result.pnl < 0 ? 'loss' : 'breakeven';
    const vBucket = volatilityBucket(result.volatility);
    const volBucket = volumeBucket(result.volume);

    const lesson = this.buildLesson(result, outcome, vBucket, volBucket);

    const entry: JournalEntry = {
      id: `${result.symbol}:${result.exitTime}:${Math.random().toString(36).slice(2, 8)}`,
      symbol: result.symbol,
      side: result.side,
      entryPrice: result.entryPrice,
      exitPrice: result.exitPrice,
      pnl: result.pnl,
      pnlPercent: result.pnlPercent,
      exitReason: result.exitReason,
      marketRegime: result.marketRegime,
      trend: result.trend,
      volatilityBucket: vBucket,
      volumeBucket: volBucket,
      contributingStrategies: [...result.contributingStrategies],
      confidence: result.confidence,
      lesson,
      outcome,
      timestamp: result.exitTime,
    };
    this.entries.push(entry);
    if (this.entries.length > 5000) this.entries = this.entries.slice(-5000);
    this.recomputeBaseline();
    this.appendFile(entry);
    return entry;
  }

  private buildLesson(
    result: TradeResult,
    outcome: JournalEntry['outcome'],
    vBucket: string,
    volBucket: string,
  ): string {
    const dir = result.side;
    if (outcome === 'win') {
      return `WIN ${dir} ${result.symbol} in ${result.marketRegime}/${result.trend} (vol ${vBucket}, vol×${volBucket}) via ${result.contributingStrategies.join(',')} — reinforce this setup.`;
    }
    if (outcome === 'loss') {
      const why =
        result.exitReason === 'stop_loss'
          ? 'stopped out'
          : result.exitReason === 'liquidation'
            ? 'liquidated'
            : result.exitReason === 'manual_close'
              ? 'manual close'
              : 'closed';
      return `LOSS ${dir} ${result.symbol} (${why}) in ${result.marketRegime}/${result.trend} (vol ${vBucket}) — avoid or tighten filter here.`;
    }
    return `BREAKEVEN ${dir} ${result.symbol} — neutral; review timing.`;
  }

  private appendFile(entry: JournalEntry): void {
    try {
      fs.appendFileSync(this.file, JSON.stringify(entry) + '\n');
    } catch (err) {
      logger.warn('AiTradeJournal: failed to append', { error: (err as Error).message });
    }
  }

  /**
   * Computes per-feature win-rate statistics, revealing which market
   * conditions the bot has an edge in. Reuses the recorded feature signature.
   */
  featureStats(): FeatureStats[] {
    const groups = new Map<string, JournalEntry[]>();
    const add = (key: string, value: string, e: JournalEntry) => {
      const gk = `${key}=${value}`;
      if (!groups.has(gk)) groups.set(gk, []);
      groups.get(gk)!.push(e);
    };
    for (const e of this.entries) {
      add('regime', e.marketRegime, e);
      add('trend', e.trend, e);
      add('volatility', e.volatilityBucket, e);
      add('volume', e.volumeBucket, e);
      add('exitReason', e.exitReason, e);
      add('side', e.side, e);
      for (const s of e.contributingStrategies) add('strategy', s, e);
    }
    const stats: FeatureStats[] = [];
    for (const [gk, list] of groups) {
      const [key, value] = gk.split('=');
      if (list.length < 3) continue; // need a minimum sample
      const wins = list.filter((e) => e.outcome === 'win').length;
      const wr = wins / list.length;
      const avgPnl = list.reduce((s, e) => s + e.pnl, 0) / list.length;
      stats.push({
        key,
        value,
        trades: list.length,
        wins,
        winRate: +wr.toFixed(3),
        avgPnl: +avgPnl.toFixed(2),
        edge: +(wr - this.baselineWinRate).toFixed(3),
      });
    }
    return stats.sort((a, b) => b.edge - a.edge);
  }

  /** Best conditions (positive edge) the bot has learned. */
  bestConditions(limit = 5): FeatureStats[] {
    return this.featureStats()
      .filter((s) => s.edge > 0)
      .slice(0, limit);
  }

  /** Worst conditions (negative edge) the bot has learned — avoid these. */
  worstConditions(limit = 5): FeatureStats[] {
    return this.featureStats()
      .filter((s) => s.edge < 0)
      .slice(-limit)
      .reverse();
  }

  getEntries(): JournalEntry[] {
    return [...this.entries];
  }

  getStats(): { total: number; wins: number; losses: number; winRate: number; baseline: number } {
    const wins = this.entries.filter((e) => e.outcome === 'win').length;
    const losses = this.entries.filter((e) => e.outcome === 'loss').length;
    return {
      total: this.entries.length,
      wins,
      losses,
      winRate: this.entries.length ? wins / this.entries.length : 0,
      baseline: this.baselineWinRate,
    };
  }
}
