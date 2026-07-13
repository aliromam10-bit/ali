import type { TradeSignal } from '../strategy/types';

export { type TradeSignal };

export interface RiskConfig {
  maxRiskPerTrade: number;
  maxDailyLoss: number;
  maxOpenPositions: number;
  defaultStopLossPercent: number;
  defaultTakeProfitPercent: number;
  minConfidence: number;
  minPositionSizeUsd: number;
  leverage: number;
}

export const defaultRiskConfig: RiskConfig = {
  maxRiskPerTrade: 0.01,
  maxDailyLoss: 0.05,
  maxOpenPositions: 3,
  defaultStopLossPercent: 0.02,
  defaultTakeProfitPercent: 0.04,
  minConfidence: 0.3,
  minPositionSizeUsd: 0.5,
  leverage: 1,
};

export interface RiskEvaluation {
  approved: boolean;
  reason?: string;
}

export interface ApprovedTradeSignal extends TradeSignal {
  positionSize: number;
  stopLoss: number;
  takeProfit: number;
  riskAmount: number;
}

export interface TradeRecord {
  symbol: string;
  side: 'BUY' | 'SELL';
  entryPrice: number;
  positionSize: number;
  stopLoss: number;
  takeProfit: number;
  timestamp: number;
  realizedPnl?: number;
}
