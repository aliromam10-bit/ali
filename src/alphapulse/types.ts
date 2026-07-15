import { type RawCandle } from '../data/types';
import { type IStrategy } from '../strategy/types';

/** Five-class market regime used for strategy switching. */
export type AlphaRegime =
  'trending_up' | 'trending_down' | 'ranging' | 'volatile' | 'low_volume' | 'news_driven';

export interface RegimeResult {
  regime: AlphaRegime;
  adx: number;
  bbWidth: number;
  volatility: number;
  relativeVolume: number;
  fundingSpike: boolean;
}

/** Lifecycle status of a strategy inside the autonomous engine. */
export type StrategyStatus =
  | 'active' // trading live (validated)
  | 'disabled' // paused by the engine (weak performer)
  | 'candidate' // newly generated, not yet validated
  | 'backtesting' // running historical backtest
  | 'paper' // running paper trading
  | 'validated'; // passed backtest + paper, awaiting activation

export interface StrategyMetrics {
  sharpe: number;
  sortino: number;
  calmar: number;
  maxDrawdown: number;
  winRate: number;
  expectancy: number;
  stability: number;
  profitFactor: number;
  totalTrades: number;
  totalPnl: number;
  /** Composite 0..1 score combining all metrics, higher is better. */
  compositeScore: number;
}

export interface StrategyMeta {
  name: string;
  version: number;
  parentVersion: number | null;
  status: StrategyStatus;
  categories: string[];
  params: Record<string, number>;
  createdAt: number;
  /** Per-trade PnL series (absolute, quote currency). */
  returns: number[];
  metrics: StrategyMetrics | null;
  lastValidatedAt: number | null;
  /** Names of the strategies this one was derived from (for lineage/restore). */
  lineage: string[];
  description: string;
}

export interface ValidationResult {
  passed: boolean;
  reasons: string[];
  metrics: StrategyMetrics;
  trades: number;
}

export interface BacktestConfig {
  initialCapital: number;
  stopLossPercent: number;
  takeProfitPercent: number;
  /** Per-trade fee rate (taker), e.g. 0.00055. */
  feeRate: number;
  /** Minimum number of closed trades required for statistical significance. */
  minTrades: number;
  /** Minimum confidence (0..1) a strategy signal must reach to open. */
  minConfidence: number;
  /** Maximum bars a position may stay open before forced exit. */
  maxBarsOpen: number;
}

export interface BacktestReport {
  strategyName: string;
  version: number;
  trades: number;
  equityCurve: number[];
  returns: number[];
  metrics: StrategyMetrics;
  validation: ValidationResult;
}

export interface ParamSpace {
  [param: string]: number[];
}

export interface Report {
  period: 'daily' | 'weekly' | 'monthly';
  generatedAt: number;
  regime: AlphaRegime | null;
  summary: string;
  topStrategies: {
    name: string;
    version: number;
    compositeScore: number;
    status: StrategyStatus;
  }[];
  worstStrategies: {
    name: string;
    version: number;
    compositeScore: number;
    status: StrategyStatus;
  }[];
  activated: string[];
  disabled: string[];
  evolved: string[];
  lessonsLearned: string[];
  performanceDelta: string;
}

export interface AlphaPulseConfig {
  symbol: string;
  backtest: BacktestConfig;
  /** How often (ms) to run the continuous learning cycle. */
  learningIntervalMs: number;
  /** Minimum composite score to keep a strategy active. */
  minActiveScore: number;
  /** Minimum number of validated strategies to keep active (safety floor). */
  minActiveStrategies: number;
  /** How often (ms) to attempt strategy evolution. */
  evolutionIntervalMs: number;
  /** Max candidate strategies kept in memory at once. */
  maxCandidates: number;
}

export type { RawCandle, IStrategy };
