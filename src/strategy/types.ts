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
}

export interface StrategyPerformance {
  strategy: string;
  trades: number;
  wins: number;
  losses: number;
  totalPnl: number;
  winRate: number;
  avgPnl: number;
  weight: number;
}
