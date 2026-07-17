import fs from 'fs';
import path from 'path';
import { getDataDir } from '../persistence/paths';
import { logger } from '../utils';

export interface PerformanceRecord {
  timestamp: number;
  strategy: string;
  trades: number;
  wins: number;
  losses: number;
  totalPnl: number;
  winRate: number;
  avgPnl: number;
  sharpe: number;
  maxDrawdown: number;
  profitFactor: number;
  expectancy: number;
  confidence: number;
  weight: number;
}

export interface AdaptiveChange {
  timestamp: number;
  strategy: string;
  previousWeight: number;
  newWeight: number;
  reason: string;
  statisticalConfidence: number;
}

export interface MarketRegimePerformance {
  regime: string;
  strategy: string;
  trades: number;
  winRate: number;
  avgPnl: number;
}

export class PerformanceDatabase {
  private dbPath: string;
  private records: PerformanceRecord[] = [];
  private changes: AdaptiveChange[] = [];
  private regimeRecords: MarketRegimePerformance[] = [];

  constructor() {
    this.dbPath = path.join(getDataDir(), 'performance');
    if (!fs.existsSync(this.dbPath)) {
      fs.mkdirSync(this.dbPath, { recursive: true });
    }
    this.load();
  }

  recordPerformance(record: PerformanceRecord): void {
    this.records.push(record);
    this.save();
  }

  recordAdaptiveChange(change: AdaptiveChange): void {
    this.changes.push(change);
    logger.info('Adaptive change recorded', {
      strategy: change.strategy,
      from: change.previousWeight,
      to: change.newWeight,
      reason: change.reason,
    });
    this.save();
  }

  recordRegimePerformance(rp: MarketRegimePerformance): void {
    this.regimeRecords.push(rp);
    this.save();
  }

  getStrategyPerformance(strategy: string, lookback = 50): PerformanceRecord | null {
    const strategyRecords = this.records.filter((r) => r.strategy === strategy).slice(-lookback);
    if (strategyRecords.length === 0) return null;

    const latest = strategyRecords[strategyRecords.length - 1];
    const recent = strategyRecords.slice(-10);
    const recentWins = recent.filter((r) => r.wins > r.losses).length;

    return {
      ...latest,
      winRate: recent.length > 0 ? recentWins / recent.length : latest.winRate,
    };
  }

  getAllStrategyStats(): Map<
    string,
    { currentWeight: number; winRate: number; avgPnl: number; trades: number; timestamp: number }
  > {
    const stats = new Map<
      string,
      { currentWeight: number; winRate: number; avgPnl: number; trades: number; timestamp: number }
    >();
    for (const r of this.records) {
      const existing = stats.get(r.strategy);
      if (!existing || r.timestamp > existing.timestamp) {
        stats.set(r.strategy, {
          currentWeight: r.weight,
          winRate: r.winRate,
          avgPnl: r.avgPnl,
          trades: r.trades,
          timestamp: r.timestamp,
        });
      }
    }
    return stats;
  }

  getChanges(lookback = 100): AdaptiveChange[] {
    return this.changes.slice(-lookback);
  }

  getRecordCount(): number {
    return this.records.length;
  }

  getRegimePerformance(regime: string, strategy: string): MarketRegimePerformance | null {
    return this.regimeRecords.find((r) => r.regime === regime && r.strategy === strategy) ?? null;
  }

  shouldAdjustWeight(
    strategy: string,
    currentWinRate: number,
    minTrades = 10,
  ): { adjust: boolean; direction: 'up' | 'down' | 'none'; confidence: number } {
    const stats = this.getStrategyPerformance(strategy);
    if (!stats || stats.trades < minTrades) {
      return { adjust: false, direction: 'none', confidence: 0 };
    }

    const expectedWinRate = 0.5;
    const deviation = currentWinRate - expectedWinRate;
    const totalTrades = stats.trades;
    const se = Math.sqrt((expectedWinRate * (1 - expectedWinRate)) / totalTrades);
    const statisticalConfidence = Math.min(1, Math.abs(deviation / (se || 1)) / 3);

    if (statisticalConfidence < 0.8) {
      return { adjust: false, direction: 'none', confidence: statisticalConfidence };
    }

    return {
      adjust: true,
      direction: currentWinRate > expectedWinRate ? 'up' : 'down',
      confidence: statisticalConfidence,
    };
  }

  private load(): void {
    try {
      const recordsFile = path.join(this.dbPath, 'records.json');
      const changesFile = path.join(this.dbPath, 'changes.json');
      const regimeFile = path.join(this.dbPath, 'regime.json');

      if (fs.existsSync(recordsFile)) {
        this.records = JSON.parse(fs.readFileSync(recordsFile, 'utf8'));
      }
      if (fs.existsSync(changesFile)) {
        this.changes = JSON.parse(fs.readFileSync(changesFile, 'utf8'));
      }
      if (fs.existsSync(regimeFile)) {
        this.regimeRecords = JSON.parse(fs.readFileSync(regimeFile, 'utf8'));
      }
    } catch (err) {
      logger.warn('Failed to load performance database', { error: (err as Error).message });
    }
  }

  private save(): void {
    try {
      const recordsFile = path.join(this.dbPath, 'records.json');
      const changesFile = path.join(this.dbPath, 'changes.json');
      const regimeFile = path.join(this.dbPath, 'regime.json');

      fs.writeFileSync(recordsFile, JSON.stringify(this.records.slice(-500), null, 2));
      fs.writeFileSync(changesFile, JSON.stringify(this.changes.slice(-200), null, 2));
      fs.writeFileSync(regimeFile, JSON.stringify(this.regimeRecords.slice(-200), null, 2));

      this.records = this.records.slice(-500);
      this.changes = this.changes.slice(-200);
      this.regimeRecords = this.regimeRecords.slice(-200);
    } catch (err) {
      logger.warn('Failed to save performance database', { error: (err as Error).message });
    }
  }
}
