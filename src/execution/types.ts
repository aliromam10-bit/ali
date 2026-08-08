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
  maxSpreadPercent: 0.2,
  // Half-spread is the immediate fill cost of a market order. Tied to the
  // 0.2% max spread so the slippage check never rejects what the spread check allows.
  slippageTolerance: 0.1,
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
