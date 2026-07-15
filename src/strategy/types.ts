import { type SanitizedData } from '../data/types';

export type SignalType = 'BUY' | 'SELL' | 'HOLD';

export interface TradeSignal {
  type: SignalType;
  symbol: string;
  timestamp: number;
  strategy: string;
  confidence: number;
  id?: string;
  reason?: string;
  metadata: Record<string, unknown>;
}

export interface IStrategy {
  readonly name: string;
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null | Promise<TradeSignal | null>;
}

export interface WeightedVote {
  strategy: string;
  weight: number;
  signal: TradeSignal | null;
  score: number;
}

export interface StrategyAuditRecord {
  symbol: string;
  timestamp: number;
  individualVotes: WeightedVote[];
  buyScore: number;
  sellScore: number;
  totalWeight: number;
  finalSignal: TradeSignal | null;
  consensusReached: boolean;
  consensusThreshold: number;
  regime?: string;
}

export type VoteResult = {
  signal: TradeSignal | null;
  votes: { buy: number; sell: number; hold: number };
  agreement: boolean;
  auditRecord: StrategyAuditRecord;
};

export interface TradeResult {
  symbol: string;
  side: 'BUY' | 'SELL';
  entryPrice: number;
  exitPrice: number;
  positionSize: number;
  pnl: number;
  pnlPercent: number;
  entryTime: number;
  exitTime: number;
  exitReason: string;
  contributingStrategies: string[];
  /** Consensus confidence at entry (0..1). */
  confidence: number;
  /** Snapshot of key indicators at entry time. */
  indicators: Record<string, number | null>;
  /** Market regime at entry (e.g. trending_up, ranging, volatile). */
  marketRegime: string;
  /** Realized volatility (e.g. ATR/price) at entry (0..1). */
  volatility: number;
  /** Dominant trend at entry (bullish/bearish/neutral). */
  trend: string;
  /** Relative volume at entry vs recent average (e.g. 1.0 = average). */
  volume: number;
  /** Why the trade won or lost — used by the AI engine for continuous improvement. */
  winLossReason: string;
}

export interface StrategyPerformance {
  strategy: string;
  trades: number;
  wins: number;
  losses: number;
  totalPnl: number;
  grossProfit: number;
  grossLoss: number;
  winRate: number;
  avgPnl: number;
  weight: number;
  /** Adaptive AI confidence (0.3..1.5). Increased for successful patterns, reduced for losing. */
  confidence: number;
}
