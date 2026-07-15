import { type ApprovedTradeSignal } from '../risk/types';

export interface ExecutionConfig {
  maxSpreadPercent: number;
  slippageTolerance: number;
  /** Single market order is used for normal trades. Split into chunks only when the
   *  total size exceeds this Bybit per-order limit (e.g. 100 BTC on BTCUSDT linear). */
  maxOrderSize: number;
  fillConfirmRetries: number;
  fillConfirmIntervalMs: number;
}

export const defaultExecutionConfig: ExecutionConfig = {
  maxSpreadPercent: 0.1,
  slippageTolerance: 0.05,
  maxOrderSize: 100,
  fillConfirmRetries: 3,
  fillConfirmIntervalMs: 500,
};

export type FillStatus = 'filled' | 'partial' | 'cancelled' | 'failed';

export interface FillReport {
  signal: ApprovedTradeSignal;
  status: FillStatus;
  filledAmount: number;
  avgFillPrice: number;
  chunks: { orderId: string; amount: number; price: number; filled: boolean }[];
  totalFees?: number;
  error?: string;
}

export interface SpreadInfo {
  spread: number;
  spreadPercent: number;
  slippagePercent: number;
  midPrice: number;
  bid: number;
  ask: number;
}
