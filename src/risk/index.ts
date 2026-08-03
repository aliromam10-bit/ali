import { BybitConnector } from '../exchange';
import {
  logger,
  logTrade,
  logRiskRejection,
  safeToFixed,
  kellyFraction,
  roundToStep,
  roundUpToStep,
  QUOTE,
} from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { type TradeSignal } from '../strategy/types';
import {
  type ApprovedTradeSignal,
  type RiskConfig,
  type RiskEvaluation,
  type TradeRecord,
  defaultRiskConfig,
} from './types';
import {
  computeAtrStopLoss,
  computeVolatilityStopLoss,
  computeDynamicTakeProfit,
  computeStopLossPrice,
  computeTakeProfitPrice,
} from './exit-strategies';

export { computeStopLossPrice, computeTakeProfitPrice } from './exit-strategies';

export function validateTakeProfit(
  side: 'BUY' | 'SELL',
  takeProfit: number,
  currentPrice: number,
  entryPrice?: number,
): boolean {
  if (!Number.isFinite(takeProfit) || takeProfit <= 0) return false;
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return false;
  // Anchor validation to entry price to prevent TP from drifting away
  // as price moves in favorable direction.
  const refPrice = entryPrice ?? currentPrice;
  return side === 'BUY' ? takeProfit > refPrice : takeProfit < refPrice;
}

export function validateStopLoss(
  side: 'BUY' | 'SELL',
  stopLoss: number,
  currentPrice: number,
  entryPrice?: number,
): boolean {
  if (!Number.isFinite(stopLoss) || stopLoss <= 0) return false;
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return false;
  const refPrice = entryPrice ?? currentPrice;
  return side === 'BUY' ? stopLoss < refPrice : stopLoss > refPrice;
}

export function recalculateTakeProfit(
  side: 'BUY' | 'SELL',
  currentPrice: number,
  stopLoss: number,
  entryPrice?: number,
): number {
  // Use entry price as anchor so TP doesn't drift further away when
  // price moves in the favorable direction.
  const ref = entryPrice ?? currentPrice;
  const riskDist = Math.abs(ref - stopLoss);
  const tpDist = riskDist * 2;
  const buffer = ref * 0.001;
  if (side === 'BUY') {
    return Math.max(ref + buffer, ref + tpDist);
  }
  return Math.min(ref - buffer, ref - tpDist);
}

export function recalculateStopLoss(side: 'BUY' | 'SELL', currentPrice: number, entryPrice?: number): number {
  const ref = entryPrice ?? currentPrice;
  const buffer = ref * 0.01;
  return side === 'BUY' ? ref - buffer : ref + buffer;
}

export interface RiskStatus {
  halted: boolean;
  haltReason: 'consecutive_losses' | 'max_drawdown' | 'kill_switch' | null;
  consecutiveLosses: number;
  dailyPnl: number;
  openPositions: number;
  resumeDay: string | null;
  tradesToday: number;
  losingTradesToday: number;
  maxTradesPerDay: number;
  maxLosingTradesPerDay: number;
  leverage: number;
  maxRiskPerTrade: number;
  killSwitchEngaged: boolean;
  currentDrawdown: number;
  peakEquity: number;
  maxDrawdownPercent: number;
  minLossToCountConsecutiveUsd: number;
}

interface MarketContext {
  spreadPercent?: number;
  midPrice?: number;
  /** Precomputed ATR value (optional) to drive dynamic SL/TP. */
  atrValue?: number;
  /** Raw OHLC arrays (optional) used to compute ATR on the fly. */
  high?: number[];
  low?: number[];
  close?: number[];
}

interface ManualOrderValidation {
  allowed: boolean;
  reason?: string;
  /** When the requested amount exceeds allocated capital, the largest amount
   *  (in base units) that still fits within the capital limit. */
  cappedAmount?: number;
}

export class RiskManager {
  private readonly config: RiskConfig;
  private readonly connector: BybitConnector;
  private readonly feed: ReasoningFeed;
  private dailyPnl = 0;
  private openPositions: TradeRecord[] = [];
  private currentDay: string = '';
  private consecutiveLosses = 0;
  /** Loss streak at the moment a consecutive-loss halt was triggered. Kept so
   *  the halt message reports the count that actually caused the halt — the
   *  live counter resets to 0 on any win while the halt persists
   *  (haltUntilNextUtcDay), which would otherwise under-report the streak. */
  private haltLossStreak: number | null = null;
  private halted = false;
  /** Human-readable cause of the current halt, so rejection messages are accurate
   *  (e.g. "consecutive losses" vs "max drawdown"). Null when not halted. */
  private haltReason: 'consecutive_losses' | 'max_drawdown' | 'kill_switch' | null = null;
  private resumeDay: string | null = null;
  /** Entries (new positions) taken today — capped by maxTradesPerDay. */
  private tradesToday = 0;
  /** Losing trades closed today — capped by maxLosingTradesPerDay (revenge guard). */
  private losingTradesToday = 0;
  private killSwitchEngaged = false;
  /** Peak equity seen (for drawdown tracking). Updated each balance fetch. */
  private peakEquity = 0;
  /** Current realized drawdown from peak (fraction, >= 0). */
  private currentDrawdown = 0;
  /** Optional Kelly Criterion overlay. When stats are supplied, the per-trade
   *  risk % is scaled by the Kelly fraction (hard-capped at 25%) instead of the
   *  flat maxRiskPerTrade. Set to null to disable. */
  private kellyStats: { winRate: number; winLossRatio: number } | null = null;
  private balanceCache: { value: number; ts: number } | null = null;
  private static readonly BALANCE_TTL_MS = 5_000;
  /** Per-symbol exchange contract filters (min qty, min notional, qty step). Cached. */
  private symbolFilters: Map<
    string,
    { minQty: number; minNotional: number; qtyStep: number; qtyPrecision: number }
  > = new Map();

  constructor(connector: BybitConnector, config: RiskConfig = defaultRiskConfig) {
    this.connector = connector;
    this.config = { ...config };
    this.feed = ReasoningFeed.getInstance();
  }

  /**
   * Feeds historical edge stats so position sizing can use the Kelly Criterion
   * as an overlay on top of the flat risk %. The resulting risk fraction is
   * always clamped to (0, 25%] by {@link kellyFraction}, so Kelly can only ever
   * REDUCE risk below the configured ceiling — never increase it past the cap.
   */
  setKellyStats(winRate: number, winLossRatio: number): void {
    if (!Number.isFinite(winRate) || !Number.isFinite(winLossRatio)) return;
    this.kellyStats = { winRate, winLossRatio };
  }

  /** Clears the Kelly overlay, reverting to the flat maxRiskPerTrade. */
  clearKellyStats(): void {
    this.kellyStats = null;
  }

  engageKillSwitch(): void {
    this.killSwitchEngaged = true;
    this.openPositions = [];
    this.halted = true;
    this.haltReason = 'kill_switch';
    this.feed.push(
      'RISK',
      '🛑 EMERGENCY KILL SWITCH ENGAGED — all positions cleared, trading halted',
    );
    logger.warn('KILL SWITCH ENGAGED — all positions cleared');
  }

  disengageKillSwitch(): void {
    this.killSwitchEngaged = false;
    this.halted = false;
    this.haltReason = null;
    this.haltLossStreak = null;
    this.resumeDay = null;
    this.feed.push('RISK', '✅ Kill switch disengaged — trading resumed');
    logger.info('Kill switch disengaged');
  }

  isKillSwitchEngaged(): boolean {
    return this.killSwitchEngaged;
  }

  /**
   * Builds an accurate, user-facing description of the current halt, including
   * the reason and — for recoverable halts — when trading will resume. This
   * replaces the previous message that always blamed "consecutive losses" even
   * when the halt was triggered by the max-drawdown guard, which made the root
   * cause impossible to diagnose.
   */
  private haltMessage(): string {
    const resume =
      this.resumeDay !== null
        ? `resumes ${this.resumeDay} (UTC)`
        : 'manual reset or next UTC day required';
    switch (this.haltReason) {
      case 'consecutive_losses':
        return `trading halted after ${this.haltLossStreak ?? this.consecutiveLosses} consecutive losses (${resume})`;
      case 'max_drawdown':
        return `trading halted — max drawdown ${(this.currentDrawdown * 100).toFixed(1)}% breached ${(this.config.maxDrawdownPercent * 100).toFixed(1)}% limit (${resume})`;
      case 'kill_switch':
        return 'trading halted — emergency kill switch engaged (manual reset required)';
      default:
        return `trading halted (${resume})`;
    }
  }

  async evaluate(
    signal: TradeSignal,
    entryPrice: number,
    ctx?: MarketContext & { allowReverse?: boolean },
  ): Promise<RiskEvaluation & { approvedSignal?: ApprovedTradeSignal }> {
    if (this.killSwitchEngaged) {
      return { approved: false, reason: 'emergency kill switch engaged' };
    }

    const balance = await this.fetchUsdtBalance();
    if (balance === null) {
      logger.info('RISK CHECK', {
        symbol: signal.symbol,
        approved: false,
        reason: 'unable to fetch balance',
      });
      return { approved: false, reason: 'unable to fetch balance' };
    }

    this.checkDayReset();

    if (this.halted) {
      const reason = this.haltMessage();
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logRiskRejection({ reason: 'halted', signalType: signal.type, symbol: signal.symbol });
      return { approved: false, reason };
    }

    // Capital allocation: only this fraction of the account may be traded.
    const allocated = this.allocatedCapital(balance);

    const checks = [
      this.checkConfidence(signal),
      this.checkMaxOpenPositions(),
      this.checkDailyLoss(allocated),
      ...(ctx?.allowReverse ? [] : [this.checkExistingPosition(signal.symbol)]),
      this.checkMaxDrawdown(),
      this.checkMaxTradesPerDay(),
      this.checkMaxLosingTradesPerDay(),
    ];

    for (const check of checks) {
      if (!check.approved) {
        this.feed.push('RISK', `❌ Risk manager REJECTED — ${check.reason}`, signal.symbol);
        logger.info('RISK CHECK', { symbol: signal.symbol, approved: false, reason: check.reason });
        return check;
      }
    }

    const signalSide = signal.type === 'BUY' ? 'BUY' : 'SELL';
    const stopLoss = this.resolveStopLoss(signalSide, entryPrice, ctx);
    const takeProfit = this.resolveTakeProfit(signalSide, entryPrice, stopLoss, ctx);
    const riskAmount = allocated * this.config.maxRiskPerTrade;

    // Fetch real exchange contract filters so we size to a quantity the
    // exchange will accept (min order qty, min notional, qty precision).
    const filters = await this.getSymbolFilters(signal.symbol);
    const minQty = filters?.minQty ?? 0;
    const minNotional = filters?.minNotional ?? 0;
    const qtyStep = filters?.qtyStep ?? 0;
    const qtyPrecision = filters?.qtyPrecision ?? 8;

    const rawSize = this.computePositionSize(allocated, entryPrice, stopLoss);

    // Smallest quantity the exchange will accept for this symbol/price.
    const minValidQty = Math.max(minQty, minNotional > 0 ? minNotional / entryPrice : 0);

    // Hard margin cap: the position value in USD can never exceed allocated × leverage.
    // This is the exchange's margin requirement boundary.
    const maxSizeByMargin = (allocated * this.config.leverage) / entryPrice;

    // Round the risk-based size DOWN to the exchange step, but never let the
    // rounding itself zero out a trade that the exchange would accept. If the
    // step-rounded value collapses to 0 yet a positive quantity is valid,
    // fall back to the minimum valid quantity (rounded UP to the step).
    // After all rounding, the size is always re-capped at maxSizeByMargin so
    // the margin check below never fires on an inflated position.
    const steppedDown = roundToStep(rawSize, qtyStep, qtyPrecision);
    let roundedSize = steppedDown;
    let positionSize = 0;
    if (rawSize > 0) {
      if (steppedDown > 0) {
        positionSize = Math.min(Math.max(steppedDown, minValidQty), maxSizeByMargin);
      } else if (minValidQty > 0) {
        roundedSize = roundUpToStep(minValidQty, qtyStep, qtyPrecision);
        positionSize = Math.min(roundedSize, maxSizeByMargin);
      } else {
        // No exchange minimum known and step-rounding zeroed it: keep the
        // raw positive size (clamped to precision) so the trade survives.
        roundedSize = +rawSize.toFixed(qtyPrecision);
        positionSize = roundedSize;
      }
    }

    // Check whether the margin-capped position meets the exchange minimum.
    // When it does not, the trade is impossible and we reject early rather
    // than sending an order that the exchange will reject.
    if (positionSize > 0 && minValidQty > 0 && positionSize < minValidQty) {
      const reason = `position size ${safeToFixed(positionSize, 8)} below exchange minimum ${safeToFixed(minValidQty, 8)} for ${signal.symbol} — increase allocated capital or reduce leverage`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logger.info('RISK CHECK', { symbol: signal.symbol, approved: false, reason });
      logRiskRejection({
        reason: 'below_exchange_min',
        signalType: signal.type,
        symbol: signal.symbol,
      });
      return { approved: false, reason };
    }

    logger.info('POSITION SIZING', {
      symbol: signal.symbol,
      mode: this.config.demo ? 'DEMO' : 'LIVE',
      accountBalance: balance.toFixed(2),
      availableBalance: balance.toFixed(2),
      allocatedCapital: allocated.toFixed(2),
      capitalAllocationPercent: `${this.config.capitalAllocationPercent.toFixed(0)}%`,
      riskPercent: `${(this.config.maxRiskPerTrade * 100).toFixed(1)}%`,
      leverage: this.config.leverage,
      entryPrice: safeToFixed(entryPrice, 8),
      stopLoss: safeToFixed(stopLoss, 8),
      stopLossDistance: safeToFixed(Math.abs(entryPrice - stopLoss), 8),
      riskAmountUsd: safeToFixed(riskAmount, 2),
      rawPositionSize: safeToFixed(rawSize, 8),
      roundedPositionSize: safeToFixed(roundedSize, 8),
      bybitMinQty: safeToFixed(minQty, 8),
      bybitStepSize: safeToFixed(qtyStep, 8),
      minValidQty: safeToFixed(minValidQty, 8),
      finalPositionSize: safeToFixed(positionSize, 8),
    });

    if (positionSize <= 0) {
      // Full position-size calculation trace so the exact point where the value
      // collapses to zero is always visible.
      const riskAmountTrace = allocated * this.config.maxRiskPerTrade;
      const stopLossDistanceTrace = Math.abs(entryPrice - stopLoss);
      const rawSizeTrace = stopLossDistanceTrace > 0 ? riskAmountTrace / stopLossDistanceTrace : 0;
      const maxNotionalTrace = allocated * this.config.leverage;
      const maxSizeByMarginTrace = entryPrice > 0 ? maxNotionalTrace / entryPrice : 0;
      const minValidQtyTrace = Math.max(
        minQty,
        minNotional > 0 && entryPrice > 0 ? minNotional / entryPrice : 0,
      );
      const trace = {
        symbol: signal.symbol,
        mode: this.config.demo ? 'DEMO' : 'LIVE',
        accountBalance: balance.toFixed(2),
        allocatedCapital: allocated.toFixed(2),
        capitalAllocationPercent: `${this.config.capitalAllocationPercent.toFixed(0)}%`,
        riskPercent: `${(this.config.maxRiskPerTrade * 100).toFixed(1)}%`,
        leverage: this.config.leverage,
        entryPrice: safeToFixed(entryPrice, 8),
        stopLoss: safeToFixed(stopLoss, 8),
        stopLossDistance: safeToFixed(stopLossDistanceTrace, 8),
        riskAmountTrace: safeToFixed(riskAmountTrace, 4),
        rawSizeTrace: `${safeToFixed(rawSizeTrace, 8)} = riskAmount(${safeToFixed(riskAmountTrace, 4)}) / stopLossDistance(${safeToFixed(stopLossDistanceTrace, 8)})`,
        maxNotionalTrace: safeToFixed(maxNotionalTrace, 2),
        maxSizeByMarginTrace: safeToFixed(maxSizeByMarginTrace, 8),
        minQty: safeToFixed(minQty, 8),
        minNotional: safeToFixed(minNotional, 8),
        qtyStep: safeToFixed(qtyStep, 8),
        qtyPrecision,
        minValidQtyTrace: safeToFixed(minValidQtyTrace, 8),
        steppedDown: safeToFixed(steppedDown, 8),
        rawSize: safeToFixed(rawSize, 8),
        roundedSize: safeToFixed(roundedSize, 8),
        finalPositionSize: safeToFixed(positionSize, 8),
      };
      logger.error('POSITION SIZE TRACE — size is zero or negative', trace);
      const reason = `position size is zero or negative (raw ${safeToFixed(rawSize, 8)}, rounded ${safeToFixed(roundedSize, 8)}, min qty ${safeToFixed(minQty, 8)})`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logger.info('RISK CHECK', { symbol: signal.symbol, approved: false, reason });
      return { approved: false, reason };
    }

    // HARD SANITY CHECK: reject unrealistic position sizes that indicate upstream bugs
    const maxReasonablePositionValue = allocated * 10; // Max 10x allocated capital in USD
    const positionValueUsd = positionSize * entryPrice;
    if (positionValueUsd > maxReasonablePositionValue) {
      const reason = `position value $${positionValueUsd.toFixed(2)} exceeds sanity limit $${maxReasonablePositionValue.toFixed(2)} — likely unit mismatch or calculation bug upstream`;
      logger.error('POSITION SIZE SANITY CHECK FAILED', {
        symbol: signal.symbol,
        positionSize,
        positionValueUsd,
        maxReasonablePositionValue,
        allocated,
        entryPrice,
        stopLoss,
        rawSize,
        roundedSize,
      });
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      return { approved: false, reason };
    }

    if (positionValueUsd < this.config.minPositionSizeUsd) {
      const reason = `position value $${positionValueUsd.toFixed(4)} below minimum $${this.config.minPositionSizeUsd}`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logger.info('RISK CHECK', { symbol: signal.symbol, approved: false, reason });
      return { approved: false, reason };
    }

    if (this.config.maxPositionValueUsd > 0 && positionValueUsd > this.config.maxPositionValueUsd) {
      const reason = `position value $${positionValueUsd.toFixed(2)} exceeds max $${this.config.maxPositionValueUsd.toFixed(2)}`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logger.info('RISK CHECK', { symbol: signal.symbol, approved: false, reason });
      logRiskRejection({ reason: 'exceeds_max_position_value', signalType: signal.type, symbol: signal.symbol });
      return { approved: false, reason };
    }

    const rewardRisk = this.computeRewardRisk(signal.type, entryPrice, stopLoss, takeProfit);
    if (rewardRisk < this.config.minRewardRiskRatio) {
      const reason = `reward:risk ${rewardRisk.toFixed(2)}:1 below minimum ${this.config.minRewardRiskRatio}:1`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logRiskRejection({ reason: 'low_rr', signalType: signal.type, symbol: signal.symbol });
      return { approved: false, reason };
    }

    if (ctx?.spreadPercent !== undefined && ctx.spreadPercent > this.config.maxSpreadPercent) {
      const reason = `spread ${ctx.spreadPercent.toFixed(3)}% exceeds max ${this.config.maxSpreadPercent}%`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logRiskRejection({ reason: 'spread', signalType: signal.type, symbol: signal.symbol });
      return { approved: false, reason };
    }

    const requiredMargin = positionValueUsd / this.config.leverage;
    if (requiredMargin > allocated) {
      const reason = `insufficient allocated capital: need $${requiredMargin.toFixed(2)} (${this.config.leverage}x) but only $${allocated.toFixed(2)} allocated (${this.config.capitalAllocationPercent}%)`;
      this.feed.push('RISK', `❌ Risk manager REJECTED — ${reason}`, signal.symbol);
      logRiskRejection({ reason: 'margin', signalType: signal.type, symbol: signal.symbol });
      return { approved: false, reason };
    }

    const approvedSignal: ApprovedTradeSignal = {
      ...signal,
      positionSize,
      stopLoss,
      takeProfit,
      riskAmount,
      allowClose: ctx?.allowReverse ?? false,
    };

    logger.info('Signal approved by risk manager', {
      symbol: signal.symbol,
      direction: signal.type,
      positionSize,
      stopLoss,
      takeProfit,
      rewardRisk,
      requiredMargin,
    });

    this.feed.push(
      'RISK',
      `✅ Risk manager: size ${positionSize.toFixed(8)} ($${(positionSize * entryPrice).toFixed(2)}) @ ${(this.config.maxRiskPerTrade * 100).toFixed(0)}% risk of allocated $${allocated.toFixed(2)} (${this.config.capitalAllocationPercent}%), SL $${stopLoss.toFixed(2)}, TP $${takeProfit.toFixed(2)}, RR ${rewardRisk.toFixed(2)}:1, margin $${requiredMargin.toFixed(2)}`,
      signal.symbol,
    );

    return { approved: true, approvedSignal };
  }

  openPosition(record: TradeRecord): void {
    if (
      this.config.maxOpenPositions > 0 &&
      this.openPositions.length >= this.config.maxOpenPositions
    ) {
      logger.warn('Open position rejected — max open positions reached', {
        symbol: record.symbol,
        max: this.config.maxOpenPositions,
      });
      return;
    }
    const existing = this.openPositions.find((p) => p.symbol === record.symbol);
    if (existing) {
      logger.warn('Open position ignored — symbol already has a position', {
        symbol: record.symbol,
      });
      return;
    }
    this.openPositions.push(record);
    this.tradesToday += 1;
    logTrade({
      event: 'open',
      symbol: record.symbol,
      side: record.side,
      entryPrice: record.entryPrice,
      positionSize: record.positionSize,
      stopLoss: record.stopLoss,
      takeProfit: record.takeProfit,
    });
  }

  closePosition(
    symbol: string,
    realizedPnl: number,
    exitReason?: string,
    opts?: { countTowardRisk?: boolean },
  ): void {
    const idx = this.openPositions.findIndex((p) => p.symbol === symbol);
    if (idx === -1) return;

    const [removed] = this.openPositions.splice(idx, 1);
    // Synthetic closes (e.g. demo training trades) must not feed the circuit
    // breaker: they are ~50/50 random, so counting them makes the bot halt on
    // training noise instead of real signal losses.
    if (opts?.countTowardRisk !== false) {
      this.dailyPnl += realizedPnl;
      this.updateConsecutiveLosses(realizedPnl);
    }

    logTrade({
      event: 'close',
      symbol: removed.symbol,
      side: removed.side,
      entryPrice: removed.entryPrice,
      positionSize: removed.positionSize,
      pnl: realizedPnl,
      exitReason: exitReason ?? (realizedPnl >= 0 ? 'take_profit' : 'stop_loss'),
    });
  }

  getOpenPositions(): TradeRecord[] {
    return [...this.openPositions];
  }

  /**
   * Adjusts the position size for a symbol after a scale-in or partial TP.
   * Keeps the risk manager's internal bookkeeping in sync with the exchange.
   */
  adjustPositionSize(symbol: string, newSize: number): void {
    const pos = this.openPositions.find((p) => p.symbol === symbol);
    if (pos) pos.positionSize = newSize;
  }

  /**
   * Reconciles open exchange positions into the risk manager after a restart so
   * the bot will not open a duplicate position for a symbol it already holds.
   * Returns the number of positions that were synced. SL/TP are derived from the
   * default stop-loss percent for internal bookkeeping only — the exchange keeps
   * the real protective orders, which still emit `sl_tp_hit` to close this record.
   */
  syncOpenPositions(
    positions: { symbol: string; side: 'BUY' | 'SELL'; entryPrice: number; positionSize: number }[],
  ): number {
    let synced = 0;
    for (const pos of positions) {
      if (!pos.symbol || !(pos.positionSize > 0) || !(pos.entryPrice > 0)) continue;
      if (this.hasOpenPosition(pos.symbol)) continue;
      if (this.openPositions.length >= this.config.maxOpenPositions) break;
      const stopLoss = this.resolveStopLoss(pos.side, pos.entryPrice, undefined);
      const takeProfit = this.resolveTakeProfit(pos.side, pos.entryPrice, stopLoss, undefined);
      this.openPositions.push({
        symbol: pos.symbol,
        side: pos.side,
        entryPrice: pos.entryPrice,
        positionSize: pos.positionSize,
        stopLoss,
        takeProfit,
        timestamp: Date.now(),
      });
      synced++;
      this.feed.push(
        'RISK',
        `🔄 Synced existing ${pos.side} position on ${pos.symbol} (${pos.positionSize}) from exchange`,
        pos.symbol,
      );
      logger.info('Synced open position from exchange', {
        symbol: pos.symbol,
        side: pos.side,
        size: pos.positionSize,
        entryPrice: pos.entryPrice,
      });
    }
    return synced;
  }

  /**
   * Validates a user-initiated (one-click) manual order against the same risk
   * limits used for automated trades, including the capital-allocation ceiling.
   * The requested amount is reduced to fit within allocated capital when it would
   * otherwise exceed the limit; the (possibly capped) amount is returned.
   */
  async validateManualOrder(
    symbol: string,
    side: 'BUY' | 'SELL',
    requestedAmount: number,
    entryPrice: number,
    options?: { allowReverse?: boolean },
  ): Promise<ManualOrderValidation> {
    if (!requestedAmount || requestedAmount <= 0) {
      return { allowed: false, reason: 'invalid amount' };
    }
    if (!entryPrice || entryPrice <= 0) {
      return { allowed: false, reason: 'unable to determine entry price' };
    }

    const balance = await this.fetchUsdtBalance();
    if (balance === null) {
      return { allowed: false, reason: 'unable to fetch balance' };
    }

    this.checkDayReset();

    if (this.halted) {
      return {
        allowed: false,
        reason: this.haltMessage(),
      };
    }

    const allocated = this.allocatedCapital(balance);

    if (
      this.config.maxOpenPositions > 0 &&
      this.openPositions.length >= this.config.maxOpenPositions
    ) {
      return {
        allowed: false,
        reason: `max open positions (${this.config.maxOpenPositions}) reached`,
      };
    }
    if (!options?.allowReverse && this.hasOpenPosition(symbol)) {
      return {
        allowed: false,
        reason: `a position already exists for ${symbol} (one position per symbol)`,
      };
    }
    const maxLoss = allocated * this.config.maxDailyLoss;
    const realizedDailyLoss = Number.isFinite(this.dailyPnl) ? this.dailyPnl : 0;
    const triggered = maxLoss > 0 && realizedDailyLoss < 0 && realizedDailyLoss <= -maxLoss;

    logger.info('DAILY LOSS CHECK (manual)', {
      allocatedCapital: allocated.toFixed(2),
      realizedDailyLoss: realizedDailyLoss.toFixed(2),
      dailyLimit: maxLoss.toFixed(2),
      maxDailyLossPercent: `${(this.config.maxDailyLoss * 100).toFixed(0)}%`,
      triggered,
    });

    if (triggered) {
      return {
        allowed: false,
        reason: `daily loss limit of ${(this.config.maxDailyLoss * 100).toFixed(0)}% of allocated capital breached (${realizedDailyLoss.toFixed(2)} ${QUOTE})`,
      };
    }

    const leverage = this.config.leverage;
    const requiredMargin = (requestedAmount * entryPrice) / leverage;

    let amount = requestedAmount;
    if (requiredMargin > allocated) {
      amount = Number(safeToFixed((allocated * leverage) / entryPrice, 8));
      logger.info('Manual order amount capped to allocated capital', {
        symbol,
        requestedAmount,
        cappedAmount: amount,
        allocated,
        leverage,
      });
    }

    const positionValueUsd = amount * entryPrice;
    if (amount <= 0 || positionValueUsd < this.config.minPositionSizeUsd) {
      return {
        allowed: false,
        reason: `requested amount exceeds allocated capital; capped size $${positionValueUsd.toFixed(2)} is below minimum $${this.config.minPositionSizeUsd}`,
      };
    }

    return { allowed: true, cappedAmount: amount };
  }

  hasOpenPosition(symbol: string): boolean {
    return this.openPositions.some((p) => p.symbol === symbol);
  }

  /** Returns the open position for a symbol, or undefined if none exists. */
  getPosition(symbol: string): TradeRecord | undefined {
    return this.openPositions.find((p) => p.symbol === symbol);
  }

  getDailyPnl(): number {
    return this.dailyPnl;
  }

  getConfig(): RiskConfig {
    return { ...this.config };
  }

  private balanceFullCache: { value: { totalEquity: number; availableBalance: number; walletBalance: number; usdtAvailable: number; usdcAvailable: number; availableUsd: number } | null; ts: number } | null = null;

  async getBalance(): Promise<{
    totalEquity: number;
    availableBalance: number;
    walletBalance: number;
    usdtAvailable: number;
    usdcAvailable: number;
    availableUsd: number;
  } | null> {
    const now = Date.now();
    if (this.balanceFullCache && now - this.balanceFullCache.ts < RiskManager.BALANCE_TTL_MS) {
      return this.balanceFullCache.value;
    }
    try {
      const raw = await this.connector.fetchBalance();
      const parsed = RiskManager.parseBybitBalance(raw);
      this.balanceFullCache = { value: parsed, ts: Date.now() };
      logger.debug('BALANCE DEBUG: getBalance full parse', {
        totalEquity: parsed?.totalEquity,
        availableBalance: parsed?.availableBalance,
        walletBalance: parsed?.walletBalance,
        usdtAvailable: parsed?.usdtAvailable,
        usdcAvailable: parsed?.usdcAvailable,
        availableUsd: parsed?.availableUsd,
        tradeCapitalEnv: process.env.TRADE_CAPITAL || '(not set)',
      });
      return parsed;
    } catch (err) {
      logger.error('getBalance failed', { error: (err as Error).message });
      return null;
    }
  }

  /**
   * Single source of truth for parsing a Bybit unified-account balance response.
   * Handles both the v5 `result.list[0]` envelope and the per-coin CCXT `USDT`
   * fallback. Centralized here so every caller (getBalance, fetchUsdtBalance)
   * parses balances identically — no divergence, no duplicated logic.
   */
  private static parseBybitBalance(raw: any): {
    totalEquity: number;
    availableBalance: number;
    walletBalance: number;
    usdtAvailable: number;
    usdcAvailable: number;
    availableUsd: number;
  } | null {
    return BybitConnector.parseBybitBalance(raw);
  }

  /**
   * Updates the capital allocation percentage at runtime (1–100).
   * Applies immediately to all future trades. Returns success/failure so the
   * caller (dashboard) can surface invalid input. Hard clamped to 1–100%.
   */
  setCapitalAllocationPercent(pct: number): { success: boolean; reason?: string; value?: number } {
    const clamped = Math.round(Number(pct));
    if (!Number.isFinite(clamped) || clamped < 1 || clamped > 100) {
      return { success: false, reason: 'Capital allocation must be between 1% and 100%' };
    }
    this.config.capitalAllocationPercent = clamped;
    this.feed.push(
      'RISK',
      `🛡️ Capital allocation set to ${clamped}% — future position sizing uses only ${clamped}% of account equity`,
    );
    return { success: true, value: clamped };
  }

  /** Allocated trading capital = total balance × allocation %. */
  private allocatedCapital(balance: number): number {
    return balance * (this.config.capitalAllocationPercent / 100);
  }

  getStatus(): RiskStatus {
    return {
      halted: this.halted,
      haltReason: this.haltReason,
      consecutiveLosses: this.consecutiveLosses,
      dailyPnl: this.dailyPnl,
      openPositions: this.openPositions.length,
      resumeDay: this.resumeDay,
      tradesToday: this.tradesToday,
      losingTradesToday: this.losingTradesToday,
      maxTradesPerDay: this.config.maxTradesPerDay,
      maxLosingTradesPerDay: this.config.maxLosingTradesPerDay,
      leverage: this.config.leverage,
      maxRiskPerTrade: this.config.maxRiskPerTrade,
      killSwitchEngaged: this.killSwitchEngaged,
      currentDrawdown: this.currentDrawdown,
      peakEquity: this.peakEquity,
      maxDrawdownPercent: this.config.maxDrawdownPercent,
      minLossToCountConsecutiveUsd: this.config.minLossToCountConsecutiveUsd,
    };
  }

  /** Cancels orders that have been open longer than the configured stale threshold. */
  async autoCancelStaleOrders(symbol: string): Promise<number> {
    try {
      return await this.connector.cancelStaleOrders(symbol, this.config.staleOrderMaxAgeMs);
    } catch (err) {
      logger.error('autoCancelStaleOrders failed', { error: (err as Error).message });
      return 0;
    }
  }

  private updateConsecutiveLosses(realizedPnl: number): void {
    if (realizedPnl > 0) {
      this.consecutiveLosses = 0;
      if (this.halted && this.haltReason === 'consecutive_losses' && !this.config.haltUntilNextUtcDay) {
        this.halted = false;
        this.haltReason = null;
        this.haltLossStreak = null;
      }
      return;
    }

    if (realizedPnl === 0) return;

    // Real-loss guard: fee/slippage closes (|pnl| below the threshold) must not
    // feed the consecutive-loss halt — otherwise 5 flattish closes stand the
    // bot down for a whole day over noise instead of actual market loss. The
    // full amount still flows into dailyPnl above via closePosition.
    if (realizedPnl > -this.config.minLossToCountConsecutiveUsd) {
      logger.info('Consecutive-loss counter skipped (loss below real-loss threshold)', {
        realizedPnl,
        minLossToCountConsecutiveUsd: this.config.minLossToCountConsecutiveUsd,
      });
      return;
    }

    this.consecutiveLosses += 1;
    this.losingTradesToday += 1;
    if (
      this.config.haltAfterConsecutiveLosses >= 1 &&
      this.consecutiveLosses >= this.config.haltAfterConsecutiveLosses
    ) {
      this.halted = true;
      this.haltReason = 'consecutive_losses';
      this.haltLossStreak = this.consecutiveLosses;
      if (this.config.haltUntilNextUtcDay) {
        this.resumeDay = this.nextUtcDay();
      }
      this.feed.push(
        'RISK',
        `🛑 TRADING HALTED after ${this.consecutiveLosses} consecutive losses — ${
          this.config.haltUntilNextUtcDay
            ? `resumes ${this.resumeDay} (UTC)`
            : 'manual reset required'
        }`,
      );
      logger.warn('Trading halted after consecutive losses', {
        consecutiveLosses: this.consecutiveLosses,
        resumeDay: this.resumeDay,
      });
    }
  }

  private checkConfidence(signal: TradeSignal): RiskEvaluation {
    const required =
      process.env.ALPHA_VALIDATION === '1'
        ? 0.05
        : this.config.demo
          ? this.config.minConfidenceDemo
          : this.config.minConfidence;
    const requiredPct = (required * 100).toFixed(0);
    const mode = this.config.demo ? 'DEMO' : 'LIVE';
    if (signal.confidence < required) {
      logger.info('CONFIDENCE CHECK', {
        symbol: signal.symbol,
        mode,
        aiConfidence: `${(signal.confidence * 100).toFixed(1)}%`,
        requiredThreshold: `${requiredPct}%`,
        requiredFor: this.config.demo ? `DEMO min (${requiredPct}%)` : `LIVE min (${requiredPct}%)`,
        passed: false,
      });
      logRiskRejection({
        reason: 'low_confidence',
        signalType: signal.type,
        symbol: signal.symbol,
      });
      return {
        approved: false,
        reason: `confidence ${(signal.confidence * 100).toFixed(1)}% below ${mode} minimum ${requiredPct}%`,
      };
    }
    logger.info('CONFIDENCE CHECK', {
      symbol: signal.symbol,
      mode,
      aiConfidence: `${(signal.confidence * 100).toFixed(1)}%`,
      requiredThreshold: `${requiredPct}%`,
      passed: true,
    });
    return { approved: true };
  }

  private checkMaxOpenPositions(): RiskEvaluation {
    if (
      this.config.maxOpenPositions > 0 &&
      this.openPositions.length >= this.config.maxOpenPositions
    ) {
      logRiskRejection({ reason: 'max_positions_reached', signalType: '', symbol: '' });
      return {
        approved: false,
        reason: `max open positions (${this.config.maxOpenPositions}) reached`,
      };
    }
    return { approved: true };
  }

  private checkExistingPosition(symbol: string): RiskEvaluation {
    if (this.hasOpenPosition(symbol)) {
      logRiskRejection({ reason: 'position_exists', signalType: '', symbol });
      return {
        approved: false,
        reason: `a position already exists for ${symbol} (one position per symbol)`,
      };
    }
    return { approved: true };
  }

  private checkMaxTradesPerDay(): RiskEvaluation {
    if (this.config.maxTradesPerDay > 0 && this.tradesToday >= this.config.maxTradesPerDay) {
      logRiskRejection({ reason: 'max_trades_per_day', signalType: '', symbol: '' });
      return {
        approved: false,
        reason: `daily trade limit of ${this.config.maxTradesPerDay} reached (${this.tradesToday} today)`,
      };
    }
    return { approved: true };
  }

  private checkMaxLosingTradesPerDay(): RiskEvaluation {
    if (
      this.config.maxLosingTradesPerDay > 0 &&
      this.losingTradesToday >= this.config.maxLosingTradesPerDay
    ) {
      logRiskRejection({ reason: 'max_losing_trades_per_day', signalType: '', symbol: '' });
      return {
        approved: false,
        reason: `daily losing-trade limit of ${this.config.maxLosingTradesPerDay} reached (${this.losingTradesToday} losses today) — revenge trading blocked`,
      };
    }
    return { approved: true };
  }

  private checkDailyLoss(capital: number): RiskEvaluation {
    const maxLoss = capital * this.config.maxDailyLoss;
    const realizedDailyLoss = Number.isFinite(this.dailyPnl) ? this.dailyPnl : 0;
    const lossPercent = maxLoss > 0 ? (realizedDailyLoss / maxLoss) * 100 : 0;
    const triggered = maxLoss > 0 && realizedDailyLoss < 0 && realizedDailyLoss <= -maxLoss;

    logger.info('DAILY LOSS CHECK', {
      allocatedCapital: capital.toFixed(2),
      realizedDailyLoss: realizedDailyLoss.toFixed(2),
      lossPercentOfLimit: `${lossPercent.toFixed(2)}%`,
      dailyLimit: maxLoss.toFixed(2),
      maxDailyLossPercent: `${(this.config.maxDailyLoss * 100).toFixed(0)}%`,
      triggered,
      reason: triggered
        ? `cumulative realized daily loss ${realizedDailyLoss.toFixed(2)} ${QUOTE} exceeds ${this.config.maxDailyLoss * 100}% limit (${maxLoss.toFixed(2)} ${QUOTE} of allocated capital)`
        : 'realized daily loss within limit',
    });

    if (triggered) {
      logRiskRejection({ reason: 'daily_loss_limit', signalType: '', symbol: '' });
      return {
        approved: false,
        reason: `daily loss limit of ${(this.config.maxDailyLoss * 100).toFixed(0)}% of allocated capital breached (${realizedDailyLoss.toFixed(2)} ${QUOTE})`,
      };
    }
    return { approved: true };
  }

  /**
   * Max-drawdown guard: if realized drawdown from the peak equity exceeds the
   * configured ceiling, trading is auto-paused (halted) to protect capital. This
   * is an ADDITIONAL safety layer on top of the daily-loss limit — it can only
   * ever stop trading, never start it. Honors `autoPauseEnabled`.
   */
  private checkMaxDrawdown(): RiskEvaluation {
    if (!this.config.autoPauseEnabled) return { approved: true };
    if (this.config.maxDrawdownPercent <= 0) return { approved: true };
    if (this.peakEquity <= 0) return { approved: true };
    if (this.currentDrawdown > this.config.maxDrawdownPercent) {
      if (this.config.autoPauseEnabled && !this.halted) {
        this.halted = true;
        this.haltReason = 'max_drawdown';
        // Resume only once drawdown recovers below the limit, OR at the next UTC
        // day as a hard backstop. Previously no resume time was set, so a drawdown
        // halt blocked trading permanently until midnight with "resumes null".
        this.resumeDay = this.nextUtcDay();
        this.feed.push(
          'RISK',
          `🛑 AUTO-PAUSE: max drawdown ${(this.currentDrawdown * 100).toFixed(1)}% exceeded limit ${(this.config.maxDrawdownPercent * 100).toFixed(1)}% — trading paused (resumes ${this.resumeDay} UTC or when drawdown recovers)`,
        );
        logger.warn('Trading auto-paused due to max drawdown breach', {
          drawdown: this.currentDrawdown,
          limit: this.config.maxDrawdownPercent,
          resumeDay: this.resumeDay,
        });
      }
      return {
        approved: false,
        reason: `max drawdown ${(this.currentDrawdown * 100).toFixed(1)}% exceeded ${(this.config.maxDrawdownPercent * 100).toFixed(1)}% limit`,
      };
    }
    // Drawdown has recovered below the limit — lift an auto-pause so trading can
    // resume without waiting for the next UTC day. Only auto-pauses are lifted
    // automatically; kill-switch and consecutive-loss halts require explicit reset.
    if (this.halted && this.haltReason === 'max_drawdown') {
      this.halted = false;
      this.haltReason = null;
      this.haltLossStreak = null;
      this.resumeDay = null;
      this.feed.push(
        'RISK',
        `✅ Max-drawdown auto-pause lifted — drawdown recovered to ${(this.currentDrawdown * 100).toFixed(1)}% (under ${(this.config.maxDrawdownPercent * 100).toFixed(1)}% limit)`,
      );
      logger.info('Max-drawdown auto-pause lifted — drawdown recovered', {
        drawdown: this.currentDrawdown,
      });
    }
    return { approved: true };
  }

  private computeStopLoss(side: string, entryPrice: number): number {
    return computeStopLossPrice(side, entryPrice, this.config.defaultStopLossPercent);
  }

  /**
   * Resolves the stop-loss price for a potential trade. Uses the configured
   * dynamic mode (ATR / volatility) when data is available, otherwise falls
   * back to the fixed `defaultStopLossPercent`. Dynamic stops are clamped to the
   * safety bands in {@link ./exit-strategies} so risk never exceeds the
   * configured ceiling.
   */
  private resolveStopLoss(
    side: 'BUY' | 'SELL',
    entryPrice: number,
    ctx?: MarketContext,
  ): number {
    if (side !== 'BUY' && side !== 'SELL') throw new Error(`Invalid side: ${side}`);
    const common = {
      side,
      entryPrice,
      currentPrice: entryPrice,
      atrValue: ctx?.atrValue,
      high: ctx?.high,
      low: ctx?.low,
      close: ctx?.close,
      atrMultiplier: this.config.atrStopMultiplier,
      maxStopPercent: this.config.defaultStopLossPercent * 2,
      minStopPercent: this.config.minStopPercent,
    };
    if (this.config.dynamicStopLoss === 'atr') {
      return computeAtrStopLoss(common);
    }
    if (this.config.dynamicStopLoss === 'volatility') {
      return computeVolatilityStopLoss(common);
    }
    return this.computeStopLoss(side, entryPrice);
  }

  /**
   * Resolves the take-profit price. Uses the dynamic ATR projection when
   * enabled, otherwise the fixed 2R default. Always preserves at least the
   * configured minimum reward:risk ratio.
   */
  private resolveTakeProfit(
    side: 'BUY' | 'SELL' | string,
    entryPrice: number,
    stopLoss: number,
    ctx?: MarketContext,
  ): number {
    const s = side === 'BUY' ? 'BUY' : 'SELL';
    if (this.config.dynamicTakeProfit === 'atr') {
      return computeDynamicTakeProfit({
        side: s,
        entryPrice,
        stopLoss,
        minRewardRisk: this.config.minRewardRiskRatio,
        atrMultiplier: this.config.atrTakeProfitMultiplier,
        atrValue: ctx?.atrValue,
        maxTpPercent: this.config.defaultStopLossPercent * 3,
      });
    }
    return computeTakeProfitPrice(s, entryPrice, stopLoss);
  }

  private computeRewardRisk(
    side: string,
    entryPrice: number,
    stopLoss: number,
    takeProfit: number,
  ): number {
    const riskDistance = Math.abs(entryPrice - stopLoss);
    const rewardDistance = Math.abs(takeProfit - entryPrice);
    if (!isFinite(riskDistance) || !isFinite(rewardDistance) || riskDistance === 0) return 0;
    return +(rewardDistance / riskDistance).toFixed(2);
  }

  /**
   * Computes the order quantity (base units) for a trade.
   *
   * Sizing is risk-first: risk a fixed % of the allocated capital, measured
   * against the stop-loss distance. We then hard-cap the resulting notional at
   * `allocated × leverage` so we never request more margin than the account
   * can post (leverage is enforced here as the margin ceiling). Any solvent
   * account with a valid non-zero stop loss yields a strictly positive size,
   * which — combined with the downstream step/min-qty rounding — guarantees a
   * valid trade never collapses to zero or negative quantity.
   */
  private computePositionSize(balance: number, entryPrice: number, stopLoss: number): number {
    const priceDistance = Math.abs(entryPrice - stopLoss);
    if (priceDistance === 0 || entryPrice <= 0) return 0;

    // Kelly overlay: when edge stats are available, scale the risk % down toward
    // the Kelly fraction (capped at 25%). This is purely a reduction of the flat
    // risk % — it can never push risk above maxRiskPerTrade.
    let riskPercent = this.config.maxRiskPerTrade;
    if (this.kellyStats) {
      const kelly = kellyFraction(this.kellyStats.winRate, this.kellyStats.winLossRatio, 0.25);
      if (kelly > 0) riskPercent = Math.min(this.config.maxRiskPerTrade, kelly);
    }
    const riskAmount = balance * riskPercent;
    const rawSize = riskAmount / priceDistance;

    const maxNotional = balance * this.config.leverage;
    const maxSizeByMargin = maxNotional / entryPrice;
    
    // USD-value cap: position value must not exceed 100% of allocated capital
    // This prevents runaway unit counts for low-price coins (e.g., PEPE at $0.0016)
    // while allowing legitimate full-capital positions regardless of coin price.
    const maxSizeByValue = balance / entryPrice;
    
    return Math.min(rawSize, maxSizeByMargin, maxSizeByValue);
  }

  /**
   * Fetches the exchange contract filters for a symbol (min order qty, min
   * notional, and quantity step/precision). Falls back gracefully when markets
   * are unavailable so position sizing never throws. Results are cached.
   */
  private symbolFilterPromises = new Map<string, Promise<{
    minQty: number; minNotional: number; qtyStep: number; qtyPrecision: number;
  } | null>>();

  private async getSymbolFilters(symbol: string): Promise<{
    minQty: number;
    minNotional: number;
    qtyStep: number;
    qtyPrecision: number;
  } | null> {
    const cached = this.symbolFilters.get(symbol);
    if (cached) return cached;
    const pending = this.symbolFilterPromises.get(symbol);
    if (pending) return pending;
    const promise = this.fetchSymbolFilters(symbol);
    this.symbolFilterPromises.set(symbol, promise);
    try {
      const result = await promise;
      return result;
    } finally {
      this.symbolFilterPromises.delete(symbol);
    }
  }

  private async fetchSymbolFilters(symbol: string): Promise<{
    minQty: number; minNotional: number; qtyStep: number; qtyPrecision: number;
  } | null> {
    try {
      const markets = (await this.connector.fetchMarkets()) as Record<string, any>;
      const market =
        markets[symbol] ??
        Object.values(markets).find((m: any) => m?.info?.symbol === symbol || m?.id === symbol);
      if (!market) return null;

      const limits = market.limits?.amount ?? {};
      const minQty = Number(limits.min ?? 0) || 0;
      const minNotional = Number(market.limits?.cost?.min ?? market.info?.minOrderValue ?? 0) || 0;
      // ccxt/Bybit exposes `precision.amount` as the STEP VALUE (e.g. 0.001),
      // not a decimal count. Use it directly; fall back to the raw lotSizeFilter
      // qtyStep if needed. Derive qtyPrecision from the step when possible.
      const rawPrecision = market.precision?.amount;
      let qtyStepRaw = 0;
      let qtyPrecision = 8;
      if (rawPrecision != null) {
        const p = Number(rawPrecision);
        if (Number.isFinite(p)) {
          if (p > 1) {
            // Represented as a decimal COUNT (some mocks / exchanges).
            qtyPrecision = Math.round(p);
            qtyStepRaw = Math.pow(10, -qtyPrecision);
          } else {
            // Represented as the STEP VALUE (Bybit ccxt returns e.g. 0.001).
            qtyStepRaw = p;
            qtyPrecision = Math.max(0, Math.round(-Math.log10(p)));
          }
        }
      }
      if (qtyStepRaw <= 0) {
        qtyStepRaw = Number(market.info?.lotSizeFilter?.qtyStep ?? 0) || 0;
        if (qtyStepRaw > 0) qtyPrecision = Math.max(0, Math.round(-Math.log10(qtyStepRaw)));
      }

      const filters = { minQty, minNotional, qtyStep: qtyStepRaw, qtyPrecision };
      this.symbolFilters.set(symbol, filters);
      if (this.symbolFilters.size > 100) {
        const keys = [...this.symbolFilters.keys()].slice(0, 50);
        for (const k of keys) this.symbolFilters.delete(k);
      }
      return filters;
    } catch (err) {
      logger.warn('Unable to fetch symbol filters, using raw sizing', {
        symbol,
        error: (err as Error).message,
      });
      return null;
    }
  }

  /** Rounds a quantity DOWN to the exchange step and precision; never returns < 0. */

  private async fetchUsdtBalance(): Promise<number | null> {
    const fixedCapital = process.env.TRADE_CAPITAL;
    if (fixedCapital) {
      const cap = Number(fixedCapital);
      if (Number.isFinite(cap) && cap > 0) {
        logger.debug('BALANCE DEBUG: using TRADE_CAPITAL env override', { fixedCapital, cap });
        this.balanceCache = { value: cap, ts: Date.now() };
        return cap;
      }
    }

    const now = Date.now();
    if (this.balanceCache && now - this.balanceCache.ts < RiskManager.BALANCE_TTL_MS) {
      return this.balanceCache.value;
    }
    try {
      const balance = await this.connector.fetchBalance();
      const parsed = RiskManager.parseBybitBalance(balance);
      logger.debug('BALANCE DEBUG: fetchUsdtBalance raw parse', {
        totalEquity: parsed?.totalEquity,
        availableBalance: parsed?.availableBalance,
        walletBalance: parsed?.walletBalance,
        usdtAvailable: parsed?.usdtAvailable,
        usdcAvailable: parsed?.usdcAvailable,
        availableUsd: parsed?.availableUsd,
      });
      // Position sizing MUST be based on TOTAL account equity, not the free
      // (available) USDT balance. Free balance collapses to a few dollars once
      // capital is locked in open positions / margin, which made allocatedCapital
      // ~$0.01 and every trade get rejected as "below exchange minimum". Only
      // total equity reflects the real capital available to trade.
      const value: number | null = parsed && parsed.totalEquity > 0 ? parsed.totalEquity : null;
      if (value !== null && Number.isFinite(value)) {
        // Drawdown / peak-equity MUST be measured against TOTAL account equity,
        // not the free (available) balance. Free balance collapses whenever
        // capital is allocated to open positions or pending orders, which caused
        // a false ~96% drawdown (peakEquity ended up as the ~$4 free balance while
        // total equity was ~$116k). Only total equity reflects real P&L.
        const equity = parsed && parsed.totalEquity > 0 ? parsed.totalEquity : value;
        if (equity > this.peakEquity) this.peakEquity = equity;
        if (this.peakEquity > 0 && equity < this.peakEquity) {
          this.currentDrawdown = (this.peakEquity - equity) / this.peakEquity;
        }
        this.balanceCache = { value, ts: now };
      } else {
        this.balanceCache = null;
      }
      return value;
    } catch (err) {
      logger.error('Risk: fetchUsdtBalance failed', { error: (err as Error).message });
      this.balanceCache = null;
      return null;
    }
  }

  private checkDayReset(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (this.currentDay === today) return;
    const firstInit = this.currentDay === '';
    this.currentDay = today;
    if (firstInit) return; // first call only initializes the day marker
    this.dailyPnl = 0;
    this.consecutiveLosses = 0;
    this.haltLossStreak = null;
    this.halted = false;
    this.haltReason = null;
    this.resumeDay = null;
    this.tradesToday = 0;
    this.losingTradesToday = 0;
    logger.info('Daily P&L + consecutive-loss counters reset for new trading day', { date: today });
    this.feed.push('RISK', `✅ New UTC day ${today} — trading halt lifted, resuming`);
  }

  private nextUtcDay(): string {
    const now = new Date();
    const next = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
    );
    return next.toISOString().slice(0, 10);
  }
}
