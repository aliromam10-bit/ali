import { logger } from '../utils';

export type TradeSide = 'BUY' | 'SELL';

export interface ActiveTrade {
  symbol: string;
  side: TradeSide;
  orderId?: string;
  status: 'pending' | 'open';
  startedAt: number;
}

export interface OrderGuardCheck {
  allowed: boolean;
  reason?: string;
}

const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_SEEN_IDS = 5000;

/**
 * Production-safe trade guard.
 *
 * Responsibilities:
 *  - Prevents duplicate orders (only one active trade per symbol).
 *  - Blocks new orders while a position is open or an order is pending.
 *  - Enforces a minimum cooldown window starting at order submission, so even a
 *    flaky WebSocket / missed close event cannot cause repeated order spam.
 *  - Deduplicates WebSocket execution/order events via orderId/executionId.
 *  - Deduplicates by signal id so the same signal can never open two orders.
 *  - Prevents repeated notifications for the same logical event.
 */
export class TradeGuard {
  private readonly cooldownMs: number;
  private readonly activeTrades = new Map<string, ActiveTrade>();
  private readonly cooldowns = new Map<string, number>();
  private readonly seenOrderIds = new Set<string>();
  private readonly seenExecutionIds = new Set<string>();
  private readonly seenSignalIds = new Set<string>();
  private readonly notifiedKeys = new Map<string, number>();
  private isPlacingOrder = false;

  constructor(cooldownMs: number = DEFAULT_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  // ---------------------------------------------------------------------------
  // Mutex — at most one order may be placed at a time across all entry points
  // (poll cycle, dashboard one-click, demo training trade).
  // ---------------------------------------------------------------------------

  get placingOrder(): boolean {
    return this.isPlacingOrder;
  }

  acquireLock(): boolean {
    if (this.isPlacingOrder) return false;
    this.isPlacingOrder = true;
    return true;
  }

  releaseLock(): void {
    this.isPlacingOrder = false;
  }

  // ---------------------------------------------------------------------------
  // WebSocket event deduplication
  // ---------------------------------------------------------------------------

  hasSeenOrderId(orderId: string): boolean {
    return !!orderId && this.seenOrderIds.has(orderId);
  }

  markOrderId(orderId: string): void {
    if (!orderId) return;
    if (this.seenOrderIds.size >= MAX_SEEN_IDS) this.seenOrderIds.clear();
    this.seenOrderIds.add(orderId);
  }

  hasSeenExecutionId(executionId: string): boolean {
    return !!executionId && this.seenExecutionIds.has(executionId);
  }

  markExecutionId(executionId: string): void {
    if (!executionId) return;
    if (this.seenExecutionIds.size >= MAX_SEEN_IDS) this.seenExecutionIds.clear();
    this.seenExecutionIds.add(executionId);
  }

  // ---------------------------------------------------------------------------
  // Per-signal deduplication
  // ---------------------------------------------------------------------------

  hasProcessedSignal(signalId: string): boolean {
    return !!signalId && this.seenSignalIds.has(signalId);
  }

  markSignalProcessed(signalId: string): void {
    if (!signalId) return;
    if (this.seenSignalIds.size >= MAX_SEEN_IDS) this.seenSignalIds.clear();
    this.seenSignalIds.add(signalId);
  }

  // ---------------------------------------------------------------------------
  // Notification deduplication
  // ---------------------------------------------------------------------------

  /**
   * Returns true exactly once per `key` within `ttlMs`. Subsequent calls for the
   * same key (before the TTL expires) return false so notifications are not repeated.
   */
  shouldNotify(key: string, ttlMs: number = this.cooldownMs): boolean {
    const now = Date.now();
    const expiresAt = this.notifiedKeys.get(key);
    if (expiresAt !== undefined && expiresAt > now) {
      return false;
    }
    if (this.notifiedKeys.size >= 2000) this.notifiedKeys.clear();
    this.notifiedKeys.set(key, now + ttlMs);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Active trade / position state
  // ---------------------------------------------------------------------------

  isPendingOrder(symbol: string): boolean {
    const t = this.activeTrades.get(symbol);
    return !!t && t.status === 'pending';
  }

  isPositionOpen(symbol: string): boolean {
    const t = this.activeTrades.get(symbol);
    return !!t && t.status === 'open';
  }

  hasActiveTrade(symbol: string): boolean {
    return this.activeTrades.has(symbol);
  }

  getActiveTrade(symbol: string): ActiveTrade | undefined {
    return this.activeTrades.get(symbol);
  }

  // ---------------------------------------------------------------------------
  // Cooldown
  // ---------------------------------------------------------------------------

  isInCooldown(symbol: string): boolean {
    const until = this.cooldowns.get(symbol);
    return until !== undefined && until > Date.now();
  }

  getRemainingCooldownMs(symbol: string): number {
    const until = this.cooldowns.get(symbol);
    if (until === undefined) return 0;
    return Math.max(0, until - Date.now());
  }

  /** Starts the post-order cooldown. Called when an order is actually submitted. */
  startCooldown(symbol: string): void {
    const until = Date.now() + this.cooldownMs;
    this.cooldowns.set(symbol, until);
    logger.info('COOLDOWN STARTED', {
      symbol,
      durationMs: this.cooldownMs,
      endsAt: new Date(until).toISOString(),
      remainingMs: this.cooldownMs,
    });
  }

  // ---------------------------------------------------------------------------
  // Pre-trade gate
  // ---------------------------------------------------------------------------

  /**
   * Central guard used before placing any order.
   * Returns { allowed: false, reason } when:
   *  - another order is currently being placed (mutex held),
   *  - the symbol is still inside its cooldown window,
   *  - a position is already open, or
   *  - an order is pending.
   *
   * When `allowClose` is true, the position-open check is skipped so that
   * reduce-only / close orders can be placed against an existing position.
   */
  canPlaceOrder(symbol: string, options?: { allowClose?: boolean }): OrderGuardCheck {
    if (this.isInCooldown(symbol)) {
      const remainingMs = this.getRemainingCooldownMs(symbol);
      logger.warn('ORDER REJECTED — cooldown active', {
        symbol,
        remainingMs,
        remainingSec: Math.ceil(remainingMs / 1000),
      });
      return {
        allowed: false,
        reason: `cooldown active (${Math.ceil(remainingMs / 1000)}s remaining)`,
      };
    }

    if (!options?.allowClose) {
      if (this.isPositionOpen(symbol)) {
        logger.warn('ORDER REJECTED — position already open', { symbol });
        return { allowed: false, reason: 'position already open' };
      }
    }

    if (this.isPendingOrder(symbol)) {
      logger.warn('ORDER REJECTED — pending order exists', { symbol });
      return { allowed: false, reason: 'pending order exists' };
    }

    return { allowed: true };
  }

  /** Bypasses the position-open check so a reduce-only close order can be placed. */
  canClosePosition(symbol: string): OrderGuardCheck {
    return this.canPlaceOrder(symbol, { allowClose: true });
  }

  // ---------------------------------------------------------------------------
  // State transitions
  // ---------------------------------------------------------------------------

  /**
   * Registers an order as submitted for the symbol and starts the cooldown.
   * Safe to call once per execute() call (the first chunk that is actually sent).
   */
  beginOrder(symbol: string, side: TradeSide, orderId?: string): void {
    this.activeTrades.set(symbol, {
      symbol,
      side,
      orderId,
      status: 'pending',
      startedAt: Date.now(),
    });
    this.startCooldown(symbol);
  }

  markFilled(symbol: string, orderId?: string, side?: TradeSide): void {
    const existing = this.activeTrades.get(symbol);
    if (!existing) {
      this.activeTrades.set(symbol, {
        symbol,
        side: side ?? 'BUY',
        orderId,
        status: 'open',
        startedAt: Date.now(),
      });
    } else {
      existing.status = 'open';
      if (orderId) existing.orderId = orderId;
    }
    logger.info('ORDER FILLED', { symbol, orderId });
  }

  /**
   * Registers a position that already exists on the exchange (e.g. discovered at
   * startup before any order was placed this session) so the guard refuses to
   * open a duplicate for the same symbol.
   */
  markSyncedPosition(symbol: string, side: TradeSide): void {
    if (this.activeTrades.has(symbol)) return;
    this.activeTrades.set(symbol, {
      symbol,
      side,
      status: 'open',
      startedAt: Date.now(),
    });
    logger.info('SYNCED POSITION REGISTERED', { symbol, side });
  }

  /** Closes the active trade for the symbol. The cooldown keeps running. */
  closePosition(symbol: string): void {
    const existing = this.activeTrades.get(symbol);
    if (!existing) return;
    this.activeTrades.delete(symbol);
    logger.info('POSITION CLOSED', {
      symbol,
      side: existing.side,
      orderId: existing.orderId,
      cooldownRemainingMs: this.getRemainingCooldownMs(symbol),
    });
  }

  /** Clears a pending order that never filled (e.g. timed out) and its cooldown. */
  clearPending(symbol: string): void {
    const existing = this.activeTrades.get(symbol);
    if (existing && existing.status === 'pending') {
      this.activeTrades.delete(symbol);
      this.cooldowns.delete(symbol);
      logger.info('PENDING ORDER CLEARED', { symbol, orderId: existing.orderId });
    }
  }

  reset(): void {
    this.activeTrades.clear();
    this.cooldowns.clear();
    this.seenOrderIds.clear();
    this.seenExecutionIds.clear();
    this.seenSignalIds.clear();
    this.notifiedKeys.clear();
    this.isPlacingOrder = false;
  }
}
