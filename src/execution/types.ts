import { type ApprovedTradeSignal } from '../risk/types';

export interface ExecutionConfig {
  maxSpreadPercent: number;
  slippageTolerance: number;
  maxChunkSize: number;
  orderTimeoutMs: number;
  fillPollIntervalMs: number;
  maxFillRetries: number;
}

export const defaultExecutionConfig: ExecutionConfig = {
  maxSpreadPercent: 0.1,
  slippageTolerance: 0.05,
  maxChunkSize: 0.00001,
  orderTimeoutMs: 30_000,
  fillPollIntervalMs: 2_000,
  maxFillRetries: 15,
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

export interface ChunkOrder {
  amount: number;
  price: number;
}

export interface SpreadInfo {
  spread: number;
  spreadPercent: number;
  midPrice: number;
  bid: number;
  ask: number;
}
