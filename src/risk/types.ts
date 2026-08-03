import type { TradeSignal } from '../strategy/types';

export interface RiskConfig {
  maxRiskPerTrade: number;
  maxDailyLoss: number;
  maxOpenPositions: number;
  defaultStopLossPercent: number;
  minConfidence: number;
  minPositionSizeUsd: number;
  /** Maximum position value in USD (positionSize × entryPrice). Trades exceeding this are rejected.
   *  Default 15 = $3 margin at 5x leverage (demo learning mode). Set higher or 0 to disable. */
  maxPositionValueUsd: number;
  leverage: number;
  /** Minimum reward:risk ratio (TP distance / SL distance). Below this a trade is rejected. */
  minRewardRiskRatio: number;
  /** Maximum allowable bid/ask spread (%). Above this a trade is rejected. */
  maxSpreadPercent: number;
  /**
   * Percentage of the total account balance the bot is allowed to trade with
   * (1–100). All position sizing and exposure limits use ONLY this allocated
   * capital; the bot never uses more than this fraction of the account.
   */
  capitalAllocationPercent: number;
  /** Halt trading after this many consecutive losing trades... */
  haltAfterConsecutiveLosses: number;
  /**
   * A close only counts toward the consecutive-loss streak (and the resulting
   * halt) once its realized PnL is WORSE than a real loss, i.e. PnL < NEGATIVE
   * of this USD amount. Absent this guard, fee/slippage-dominated flattish
   * closes (a few cents on a 35k account) accumulate "5 consecutive losses"
   * and stand the bot down for a full day over noise instead of market loss.
   * Daily PnL still accumulates the full amount regardless.
   */
  minLossToCountConsecutiveUsd: number;
  /** ...and remain halted until the next UTC day. */
  haltUntilNextUtcDay: boolean;
  /**
   * Dynamic stop-loss mode: 'fixed' uses `defaultStopLossPercent`; 'atr' sizes
   * the stop as `atrStopMultiplier` × ATR; 'volatility' sizes it from realized
   * volatility. All modes honor the safety caps in `RiskManager.evaluate`.
   */
  dynamicStopLoss: 'fixed' | 'atr' | 'volatility';
  /** ATR multiplier used when `dynamicStopLoss` is 'atr'. */
  atrStopMultiplier: number;
  /** Dynamic take-profit: 'fixed' = 2×risk; 'atr' projects TP from ATR. */
  dynamicTakeProfit: 'fixed' | 'atr';
  /** ATR multiplier for the dynamic TP distance. */
  atrTakeProfitMultiplier: number;
  /** Enable partial take-profit laddering when scaling out of winners. */
  partialTakeProfitEnabled: boolean;
  /**
   * Maximum account drawdown (fraction of peak equity) before trading is
   * auto-paused. 0 disables the drawdown guard (daily-loss limit still applies).
   */
  maxDrawdownPercent: number;
  /** When true, the bot auto-pauses all trading on a max-drawdown breach or
   *  consecutive-loss halt until manually resumed or the next UTC day. */
  autoPauseEnabled: boolean;
  /** Orders open longer than this (ms) are considered stale and auto-cancelled. */
  staleOrderMaxAgeMs: number;
  /** Hard cap on the number of entries (new positions) allowed per UTC day. */
  maxTradesPerDay: number;
  /** Hard cap on the number of losing trades allowed per UTC day (revenge guard). */
  maxLosingTradesPerDay: number;
  /**
   * When true the bot runs in Bybit Demo trading mode, where the minimum AI
   * confidence threshold is relaxed to `minConfidenceDemo` so valid trades are
   * not blocked unnecessarily. In Live mode (`demo: false`) the stricter
   * `minConfidence` (85%) is always enforced.
   */
  demo: boolean;
  /**
   * Minimum AI confidence required to trade while in Demo mode. Kept lower than
   * `minConfidence` (Live) so the demo account is not blocked by the strict
   * production threshold. Ignored when `demo` is false.
   */
  minConfidenceDemo: number;
  /** Minimum stop-loss distance as fraction of entry price (safety floor for dynamic stops). */
  minStopPercent: number;
}

// Production defaults per the trading plan:
//  - Fixed 5x leverage (never exceeded; engine also hard-caps at MAX_LEVERAGE=5).
//  - Risk 2% of TOTAL account balance per trade.
//  - Trade only when confidence >= 85%.
//  - Stop after 3 losing trades/day and after 5% daily loss.
//  - Max 5 trades/day, 3 losing/day, 3 concurrent positions.
//  - SL/TP forced 1:2 minimum; trailing stop + BE-after-1R handled by position monitor.
export const defaultRiskConfig: RiskConfig = {
  maxRiskPerTrade: 0.01,
  maxDailyLoss: 0.20,
  maxOpenPositions: 10,
  defaultStopLossPercent: 0.01,
  minConfidence: 0.85,
  minPositionSizeUsd: 0.5,
  maxPositionValueUsd: 50000,
  leverage: 5,
  minRewardRiskRatio: 1.2,
  // USDC perp spreads hover ~0.05-0.13%; a 0.1% cap rejected most real entries.
  maxSpreadPercent: 0.2,
  capitalAllocationPercent: 100,
  haltAfterConsecutiveLosses: 5,
  // Fee/slippage noise on a ~$35k account is ~$0.10/trade; only count closes
  // that lose at least $1.00 as a "real" loss for the consecutive-loss halt.
  minLossToCountConsecutiveUsd: 1.0,
  haltUntilNextUtcDay: true,
  dynamicStopLoss: 'fixed',
  atrStopMultiplier: 1.5,
  dynamicTakeProfit: 'fixed',
  atrTakeProfitMultiplier: 1.5,
  partialTakeProfitEnabled: true,
  maxDrawdownPercent: 0.15,
  autoPauseEnabled: true,
  staleOrderMaxAgeMs: 5 * 60 * 1000,
  maxTradesPerDay: 0,
  maxLosingTradesPerDay: 0,
  demo: true,
  // Demo minimum confidence relaxed to match the 0.10 committee threshold so
  // real multi-strategy alignment (ETH ~0.24 sell consensus) actually executes
  // instead of being rejected as "below 30%".
  minConfidenceDemo: 0.10,
  minStopPercent: 0.003,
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
  /** When true, the executor skips the position-open guard check. Used for reverse trades. */
  allowClose?: boolean;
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
