import { type IStrategy } from '../strategy/types';
import { type RiskConfig } from '../risk/types';
import { type TradingConfig } from '../config/trading';

export interface BacktestConfig {
  symbol: string;
  initialCapital: number;
  startDate?: number;
  endDate?: number;
  riskConfig: RiskConfig;
  tradingConfig?: TradingConfig;
}

export interface BacktestTrade {
  entryTimestamp: number;
  exitTimestamp: number;
  side: 'BUY' | 'SELL';
  entryPrice: number;
  exitPrice: number;
  positionSize: number;
  pnl: number;
  pnlPercent: number;
  exitReason: 'take_profit' | 'stop_loss' | 'signal' | 'end';
}

export interface BacktestEquityPoint {
  timestamp: number;
  equity: number;
  drawdown: number;
  drawdownPercent: number;
}

export interface BacktestMetrics {
  totalReturn: number;
  totalReturnPercent: number;
  winRate: number;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  sharpeRatio: number;
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number;
  finalEquity: number;
}

export interface BacktestResult {
  config: BacktestConfig;
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  equityCurve: BacktestEquityPoint[];
  strategyConfig: string;
}

export interface StrategySuite {
  name: string;
  strategies: IStrategy[];
}
