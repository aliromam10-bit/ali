export interface RawTrade {
  id: string;
  timestamp: number;
  price: number;
  amount: number;
  side: 'buy' | 'sell' | 'unknown';
}

export interface OrderBookLevel {
  price: number;
  amount: number;
}

export interface RawOrderBook {
  timestamp: number;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
}

export interface RawCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type ManipulationType =
  | 'spoofing'
  | 'wash_trading'
  | 'volume_spike'
  | 'low_liquidity'
  | 'pump_and_dump'
  | 'stop_hunting'
  | 'spread_widening'
  | 'funding_rate_spike'
  | 'cross_exchange_divergence';

export type Severity = 'low' | 'medium' | 'high';

export interface ManipulationFlag {
  type: ManipulationType;
  severity: Severity;
  symbol: string;
  timestamp: number;
  details: Record<string, unknown>;
}

export interface ManipulationReport {
  flags: ManipulationFlag[];
  confidenceScores: { detector: string; score: number; reason: string }[];
  combinedRiskScore: number;
  pass: boolean;
}

export interface SanitizedData {
  trades: RawTrade[];
  orderBook: RawOrderBook | null;
  candles: RawCandle[];
  flags: ManipulationFlag[];
  manipulationReport?: ManipulationReport;
}
