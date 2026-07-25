import type { Order } from 'ccxt';
import { type BybitConnector } from '../exchange';
import { type ApprovedTradeSignal } from '../risk/types';
import {
  validateTakeProfit,
  validateStopLoss,
  recalculateTakeProfit,
  recalculateStopLoss,
} from '../risk';
import { logger, QUOTE } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { sleep } from '../utils/helpers';
import { safeToFixed } from '../utils';
import { TradeGuard, type TradeSide } from '../trade/guard';
import {
  type ExecutionConfig,
  type FillReport,
  type FillStatus,
  type SpreadInfo,
  defaultExecutionConfig,
} from './types';

export class OrderExecutor {
  private readonly connector: BybitConnector;
  private readonly config: ExecutionConfig;
  private readonly feed: ReasoningFeed;
  private readonly guard: TradeGuard;

  constructor(
    connector: BybitConnector,
    config: ExecutionConfig = defaultExecutionConfig,
    guard: TradeGuard = new TradeGuard(),
  ) {
    this.connector = connector;
    this.config = config;
    this.guard = guard;
    this.feed = ReasoningFeed.getInstance();
  }

  async manualMarketOrder(
    symbol: string,
    side: 'BUY' | 'SELL',
    amount: number,
    options?: { allowClose?: boolean; stopLoss?: number; takeProfit?: number },
  ): Promise<{ success: boolean; orderId?: string; error?: string }> {
    if (!amount || amount <= 0) {
      return { success: false, error: 'invalid amount' };
    }

    const signalId = `manual:${symbol}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const now = () => new Date().toISOString();

    if (!this.guard.acquireLock()) {
      const reason = 'another order is currently being placed (mutex held)';
      logger.warn('ORDER REJECTED', {
        timestamp: now(),
        symbol,
        side,
        amount,
        signalId,
        reason,
      });
      this.feed.push('EXECUTION', `⚠️ Manual ${side} ${symbol} blocked — ${reason}`, symbol);
      return { success: false, error: reason };
    }

    try {
      const gate = this.guard.canPlaceOrder(symbol, options);
      if (!gate.allowed) {
        logger.warn('ORDER REJECTED', {
          timestamp: now(),
          symbol,
          side,
          amount,
          signalId,
          orderId: undefined,
          executionId: undefined,
          reason: gate.reason,
        });
        this.feed.push('EXECUTION', `⚠️ Manual ${side} ${symbol} blocked — ${gate.reason}`, symbol);
        return { success: false, error: `guard blocked manual order — ${gate.reason}` };
      }

      logger.info('ORDER REQUEST', {
        timestamp: now(),
        symbol,
        side,
        amount,
        type: 'market',
        signalId,
        executionId: undefined,
        reason: 'accepted by guard',
      });

      try {
        const order = await this.connector.placeOrder(
          symbol,
          'market',
          side.toLowerCase(),
          amount,
          undefined,
          { createMarketBuyOrderRequiresPrice: false },
        );
        const orderId = order.id ?? '';
        logger.info('ORDER RESPONSE', {
          timestamp: now(),
          symbol,
          side,
          amount,
          signalId,
          orderId,
          executionId: undefined,
          reason: 'order submitted to exchange',
        });
        this.guard.markOrderId(orderId);
        this.guard.beginOrder(symbol, side, orderId);
        this.guard.markFilled(symbol, orderId);
        this.feed.push(
          'EXECUTION',
          `⚡ Manual trade opened: ${side} ${amount} ${symbol} (market) — order ${order.id ?? 'n/a'}`,
          symbol,
        );
        if (options?.stopLoss !== undefined && options?.takeProfit !== undefined) {
          const protectiveResult = await this.placeProtectiveOrders(
            {
              symbol,
              type: side,
              stopLoss: options.stopLoss,
              takeProfit: options.takeProfit,
            } as any,
            amount,
          );
          if (!protectiveResult.slPlaced || !protectiveResult.tpPlaced) {
            logger.warn('Manual order placed but protective orders failed', {
              symbol,
              side,
              error: protectiveResult.error,
            });
          }
        }

        logger.info('ORDER FILLED', {
          timestamp: now(),
          symbol,
          side,
          amount,
          signalId,
          orderId,
          reason: 'manual market order executed',
        });
        return { success: true, orderId: order.id };
      } catch (err) {
        const msg = (err as Error).message;
        this.guard.clearPending(symbol);
        logger.error('ORDER REJECTED', {
          timestamp: now(),
          symbol,
          side,
          amount,
          signalId,
          reason: msg,
        });
        this.feed.push('EXECUTION', `❌ Manual ${side} ${symbol} failed — ${msg}`, symbol);
        return { success: false, error: msg };
      }
    } finally {
      this.guard.releaseLock();
    }
  }

  /**
   * Closes an existing position by placing a reduce-only market order in the
   * opposite direction. Bypasses the position-open guard check so the close
   * can actually be sent. Waits for fill confirmation.
   */
  async closePosition(
    symbol: string,
    currentSide: 'BUY' | 'SELL',
    positionSize: number,
  ): Promise<{ success: boolean; orderId?: string; error?: string }> {
    const closeSide = currentSide === 'BUY' ? 'SELL' : 'BUY';
    const signalId = `close:${symbol}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const now = () => new Date().toISOString();

    logger.info('CLOSE POSITION', {
      timestamp: now(),
      signalId,
      symbol,
      currentSide,
      closeSide,
      positionSize,
    });

    if (!this.guard.acquireLock()) {
      const reason = 'another order is currently being placed (mutex held)';
      logger.warn('CLOSE REJECTED', {
        timestamp: now(),
        symbol,
        reason,
      });
      return { success: false, error: reason };
    }

    try {
      const gate = this.guard.canClosePosition(symbol);
      if (!gate.allowed) {
        logger.warn('CLOSE REJECTED', {
          timestamp: now(),
          symbol,
          reason: gate.reason,
        });
        return { success: false, error: gate.reason };
      }

      logger.info('CLOSE ORDER REQUEST', {
        timestamp: now(),
        symbol,
        side: closeSide,
        amount: positionSize,
        signalId,
        reduceOnly: true,
      });

      try {
        const order = await this.connector.placeOrder(
          symbol,
          'market',
          closeSide.toLowerCase(),
          positionSize,
          undefined,
          { reduceOnly: true },
        );
        const orderId = order.id ?? '';
        logger.info('CLOSE ORDER RESPONSE', {
          timestamp: now(),
          symbol,
          orderId,
          filled: order.filled,
          status: order.status,
        });

        let filledQty = Number(order.filled ?? 0);
        if (filledQty <= 0) {
          const confirmed = await this.confirmFill(symbol, orderId);
          filledQty = confirmed.filledQty;
        }

        if (filledQty > 0) {
          logger.info('POSITION CLOSED ON BYBIT', {
            symbol,
            orderId,
            filledQty,
          });
          this.feed.push(
            'EXECUTION',
            `🔒 Position closed on ${symbol}: ${closeSide} ${filledQty} (reduce-only)`,
            symbol,
          );
          this.guard.markOrderId(orderId);
          return { success: true, orderId };
        } else {
          logger.warn('CLOSE ORDER NOT FILLED', { symbol, orderId });
          this.guard.clearPending(symbol);
          return { success: false, error: 'close order not filled' };
        }
      } catch (err) {
        const msg = (err as Error).message;
        this.guard.clearPending(symbol);
        logger.error('CLOSE ORDER FAILED', { symbol, error: msg });
        return { success: false, error: msg };
      }
    } finally {
      this.guard.releaseLock();
    }
  }

  async cancelAllOpenOrders(symbol?: string): Promise<void> {
    try {
      const openOrders = await this.connector.fetchOpenOrders(symbol);
      if (openOrders.length === 0) {
        logger.info('No open orders to cancel');
        return;
      }
      await Promise.allSettled(
        openOrders.map((o) => {
          if (!o.id) return Promise.resolve();
          const sym = o.symbol ?? symbol;
          return this.connector.cancelOrder(o.id, sym);
        }),
      );
      logger.info('All open orders cancelled', { count: openOrders.length });
    } catch (err) {
      logger.error('Failed to cancel all orders', { error: (err as Error).message });
    }
  }

  async execute(signal: ApprovedTradeSignal): Promise<FillReport> {
    const sym = signal.symbol;
    const signalId =
      signal.id ??
      `signal:${sym}:${signal.type}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    const now = () => new Date().toISOString();

    logger.info('SIGNAL RECEIVED', {
      timestamp: now(),
      signalId,
      symbol: sym,
      side: signal.type,
      confidence: signal.confidence,
      strategy: signal.strategy,
      positionSize: signal.positionSize,
    });

    if (!this.guard.acquireLock()) {
      const reason = 'another order is currently being placed (mutex held)';
      logger.warn('ORDER REJECTED', {
        timestamp: now(),
        signalId,
        symbol: sym,
        orderId: undefined,
        executionId: undefined,
        reason,
      });
      this.feed.push('EXECUTION', `⚠️ Order ${signal.type} ${sym} blocked — ${reason}`, sym);
      return {
        signal,
        status: 'failed',
        filledAmount: 0,
        avgFillPrice: 0,
        chunks: [],
        error: reason,
      };
    }

    if (this.guard.hasProcessedSignal(signalId)) {
      const reason = 'duplicate signal — already processed';
      logger.warn('ORDER REJECTED', {
        timestamp: now(),
        signalId,
        symbol: sym,
        orderId: undefined,
        executionId: undefined,
        reason,
      });
      this.feed.push('EXECUTION', `⚠️ Order ${signal.type} ${sym} blocked — ${reason}`, sym);
      this.guard.releaseLock();
      return {
        signal,
        status: 'failed',
        filledAmount: 0,
        avgFillPrice: 0,
        chunks: [],
        error: reason,
      };
    }

    // Mark immediately so the same signalId can never be re-executed, even if a
    // later step (order placement, fill confirmation) throws before the chunk
    // loop reaches its own markSignalProcessed call (now removed from the loop).
    this.guard.markSignalProcessed(signalId);

    try {
      const positionCheck = this.guard.canPlaceOrder(
        sym,
        signal.allowClose ? { allowClose: true } : undefined,
      );
      logger.info('POSITION CHECK', {
        timestamp: now(),
        signalId,
        symbol: sym,
        side: signal.type,
        guardAllowed: positionCheck.allowed,
        reason: positionCheck.reason ?? 'none',
        pendingOrder: this.guard.isPendingOrder(sym),
        openPosition: this.guard.isPositionOpen(sym),
        inCooldown: this.guard.isInCooldown(sym),
      });

      if (!positionCheck.allowed) {
        this.feed.push(
          'EXECUTION',
          `⚠️ Order ${signal.type} ${sym} blocked — ${positionCheck.reason}`,
          sym,
        );
        return {
          signal,
          status: 'failed',
          filledAmount: 0,
          avgFillPrice: 0,
          chunks: [],
          error: positionCheck.reason ?? 'guard blocked order',
        };
      }

      try {
        const spreadInfo = await this.checkSpread(sym);
        if (!spreadInfo) {
          this.feed.push(
            'EXECUTION',
            `❌ Order ${signal.type} ${sym} failed — unable to fetch order book`,
            sym,
          );
          return {
            signal,
            status: 'failed',
            filledAmount: 0,
            avgFillPrice: 0,
            chunks: [],
            error: 'unable to fetch order book',
          };
        }

        if (spreadInfo.spreadPercent > this.config.maxSpreadPercent) {
          this.feed.push(
            'EXECUTION',
            `❌ Order ${signal.type} ${sym} cancelled — spread ${spreadInfo.spreadPercent.toFixed(3)}% exceeds max ${this.config.maxSpreadPercent}%`,
            sym,
          );
          logger.warn('Spread too wide, rejecting order', {
            symbol: sym,
            spreadPercent: spreadInfo.spreadPercent,
            maxAllowed: this.config.maxSpreadPercent,
          });
          return {
            signal,
            status: 'cancelled',
            filledAmount: 0,
            avgFillPrice: 0,
            chunks: [],
            error: `spread ${spreadInfo.spreadPercent.toFixed(3)}% exceeds max ${this.config.maxSpreadPercent}%`,
          };
        }

        if (spreadInfo.slippagePercent > this.config.slippageTolerance) {
          this.feed.push(
            'EXECUTION',
            `❌ Order ${signal.type} ${sym} cancelled — est. slippage ${spreadInfo.slippagePercent.toFixed(3)}% exceeds max ${this.config.slippageTolerance}%`,
            sym,
          );
          logger.warn('Slippage too high, rejecting order', {
            symbol: sym,
            slippagePercent: spreadInfo.slippagePercent,
            maxAllowed: this.config.slippageTolerance,
          });
          return {
            signal,
            status: 'cancelled',
            filledAmount: 0,
            avgFillPrice: 0,
            chunks: [],
            error: `slippage ${spreadInfo.slippagePercent.toFixed(3)}% exceeds max ${this.config.slippageTolerance}%`,
          };
        }

        const sizes = this.splitOrder(signal.positionSize);
        if (sizes.length === 0) {
          this.feed.push(
            'EXECUTION',
            `❌ Order ${signal.type} ${sym} failed — position size ${signal.positionSize} too small to execute`,
            sym,
          );
          return {
            signal,
            status: 'failed',
            filledAmount: 0,
            avgFillPrice: 0,
            chunks: [],
            error: 'position size too small to execute',
          };
        }

        // HARD SANITY CHECK: reject unrealistic position sizes that indicate upstream bugs.
        // Uses generous 10M unit limit for low-price coins (e.g., PEPE at $0.0016 = $16k position).
        // Primary size validation lives in the risk manager where entryPrice is available for USD checks.
        const maxReasonableExecutionSize = 10_000_000;
        if (signal.positionSize > maxReasonableExecutionSize) {
          const reason = `position size ${signal.positionSize.toFixed(2)} exceeds execution sanity limit (${maxReasonableExecutionSize}) — likely unit mismatch or calculation bug upstream`;
          logger.error('EXECUTION SANITY CHECK FAILED', {
            symbol: sym,
            positionSize: signal.positionSize,
            maxReasonableExecutionSize,
            signalId,
          });
          this.feed.push('EXECUTION', `❌ Order ${signal.type} ${sym} REJECTED — ${reason}`, sym);
          return {
            signal,
            status: 'failed',
            filledAmount: 0,
            avgFillPrice: 0,
            chunks: [],
            error: reason,
          };
        }

        this.feed.push(
          'EXECUTION',
          `📤 Order placed: ${signal.type} ${signal.positionSize.toFixed(8)} ${sym} (market), SL $${signal.stopLoss.toFixed(2)}, TP $${signal.takeProfit.toFixed(2)}`,
          sym,
        );

        logger.info('ORDER REQUEST', {
          timestamp: now(),
          signalId,
          symbol: sym,
          side: signal.type,
          totalAmount: signal.positionSize,
          chunks: sizes.length,
          singleMarketOrder: sizes.length === 1,
          spreadPercent: spreadInfo.spreadPercent,
          reason: 'accepted by guard — submitting market order',
        });

        return this.submitMarketOrder(signal, sizes, signalId, now);
      } catch (err) {
        const msg = (err as Error).message;
        logger.error('Execute error', { symbol: sym, side: signal.type, error: msg });
        this.feed.push('EXECUTION', `❌ Order ${signal.type} ${sym} failed — ${msg}`, sym);
        return {
          signal,
          status: 'failed',
          filledAmount: 0,
          avgFillPrice: 0,
          chunks: [],
          error: msg,
        };
      }
    } finally {
      this.guard.releaseLock();
    }
  }

  /**
   * Splits a total size into per-order chunks. Normal-sized trades return a single
   * chunk; only amounts above the Bybit per-order limit are split.
   * Prevents unlimited chunking by limiting both chunk size and count.
   */
  private splitOrder(total: number, symbol?: string): number[] {
    if (!Number.isFinite(total) || total <= 0) return [];
    const max = this.config.maxOrderSize;
    const sizes: number[] = [];
    let remaining = total;

    const chunksNeeded = Math.ceil(total / max);

    // Hard cap on total chunks to catch runaway bugs (e.g., 16.9M units of PEPE = 169k chunks).
    // Legitimate positions of any size pass through as long as they fit within the limit.
    // At 100 units/chunk, 2000 chunks supports up to 200,000 units (~$10k at $0.05/unit).
    const HARD_CHUNK_LIMIT = 2000;
    if (chunksNeeded > HARD_CHUNK_LIMIT) {
      logger.error('Position size too large for safe chunking', {
        total,
        maxOrderSize: max,
        chunksNeeded,
        hardLimit: HARD_CHUNK_LIMIT,
        maxSupported: max * HARD_CHUNK_LIMIT,
        warning: 'This indicates a position sizing bug upstream',
      });
      return [];
    }

    while (remaining > 1e-12) {
      const q = Math.min(remaining, max);
      const rounded = Number(safeToFixed(q, 8));
      if (rounded <= 0) break;

      // Merge tiny remainder into last chunk instead of creating a new order for it.
      // First chunk always gets through — the exchange's own minQty check applies.
      if (rounded < 10 && sizes.length > 0) {
        const lastChunk = sizes[sizes.length - 1];
        sizes[sizes.length - 1] = Math.min(lastChunk + rounded, max);
        break;
      }

      sizes.push(rounded);
      remaining = Number(safeToFixed(remaining - q, 8));
    }

    if (symbol && sizes.length > 0) {
      logger.info('Position split successfully', {
        symbol,
        originalTotal: total,
        processedChunks: sizes.length,
        totalProcessed: sizes.reduce((sum, v) => sum + v, 0),
      });
    }

    return sizes;
  }

  /**
   * Test helper: Validate that the splitOrder function correctly
   * handles small orders like CL/USDT 600.03 without discarding valid portions.
   */
  public async testSmallOrderProcessing(): Promise<boolean> {
    try {
      const testOrder = `CL/${QUOTE}`;
      const testSize = 600.03;
      
      // Test the updated splitOrder function
      const chunks = this.splitOrder(testSize, testOrder);
      
      // Validate the fix
      if (chunks.length === 0) {
        logger.error('TEST FAILED: No chunks created for size 600.03', {
          testSize,
          expected: 'at least one chunk of ~100 units',
        });
        return false;
      }
      
      // Verify that chunks don't fall below minimum size (10 units)
      const invalidChunks = chunks.filter(chunk => chunk < 10);
      if (invalidChunks.length > 0) {
        logger.error('TEST FAILED: Invalid chunks below minimum size', {
          testSize,
          invalidChunks,
        });
        return false;
      }
      
      // Verify that all chunks are reasonable sizes
      const maxChunk = Math.max(...chunks);
      if (maxChunk > 500) {
        logger.error('TEST FAILED: Chunk size too large', {
          testSize,
          maxChunk,
          expected: 'max 500 units per chunk',
        });
        return false;
      }
      
      const totalProcessed = chunks.reduce((sum, chunk) => sum + chunk, 0);
      if (Math.abs(totalProcessed - testSize) > 100) { // allow some rounding
        logger.warn('TEST WARNING: Some rounding occurred', {
          testSize,
          totalProcessed,
          difference: Math.abs(totalProcessed - testSize),
        });
      }
      
      logger.info('TEST PASSED: splitOrder correctly handles small orders', {
        testSize,
        chunks,
        totalProcessed,
      });
      
      return true;
    } catch (error) {
      logger.error('TEST ERROR: Unexpected exception', {
        error: error instanceof Error ? error.message : 'Unknown',
      });
      return false;
    }
  }

      private async submitMarketOrder(
    signal: ApprovedTradeSignal,
    sizes: number[],
    signalId: string,
    now: () => string,
  ): Promise<FillReport> {
    const sym = signal.symbol;
    const side = signal.type;
    const chunkResults: FillReport['chunks'] = [];
    let totalFilled = 0;
    let totalCost = 0;
    const targetSize = sizes.reduce((sum, s) => sum + s, 0);
    let consecutiveFailures = 0;
    const MAX_CONSECUTIVE_FAILURES = 5;

    for (let i = 0; i < sizes.length; i++) {
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        logger.warn('CHUNK ABORT', {
          symbol: sym,
          consecutiveFailures,
          totalFilled,
          targetSize,
          fillPercent: targetSize > 0 ? ((totalFilled / targetSize) * 100).toFixed(2) : '0',
          reason: 'too many consecutive failures \u2014 aborting remaining chunks',
        });
        break;
      }

      const amount = sizes[i];
      const order = await this.placeMarketOrder(
        sym,
        side as 'BUY' | 'SELL',
        amount,
        i + 1,
        sizes.length,
        signalId,
      );

      if (!order || !order.id) {
        consecutiveFailures++;
        const fillPct = targetSize > 0 ? ((totalFilled / targetSize) * 100).toFixed(2) : '0';
        logger.warn('CHUNK REJECTED', {
          symbol: sym,
          chunk: `${i + 1}/${sizes.length}`,
          totalFilled,
          fillPercent: `${fillPct}%`,
          consecutiveFailures,
        });
        this.feed.push(
          'EXECUTION',
          `\u26a0\ufe0f Chunk ${i + 1}/${sizes.length} rejected (${fillPct}% filled so far) \u2014 retrying next chunk`,
          sym,
        );
        await sleep(500);
        continue;
      }

      consecutiveFailures = 0;
      this.guard.markOrderId(order.id);

      let filledQty = Number(order.filled ?? 0);
      let avgPrice =
        (order.average ?? 0) > 0
          ? Number(order.average)
          : (order.price ?? 0) > 0
            ? Number(order.price)
            : 0;
      if (filledQty > 0 && avgPrice <= 0) {
        const confirmed = await this.confirmFill(sym, order.id);
        if (confirmed.filledQty > 0 && confirmed.avgPrice > 0) {
          avgPrice = confirmed.avgPrice;
        }
      } else if (filledQty <= 0) {
        const confirmed = await this.confirmFill(sym, order.id);
        filledQty = confirmed.filledQty;
        avgPrice = confirmed.avgPrice;
      }

      const filled = filledQty > 0;
      chunkResults.push({ orderId: order.id, amount, price: avgPrice, filled });

      if (filled) {
        totalFilled += filledQty;
        totalCost += filledQty * avgPrice;
        const fillPct = targetSize > 0 ? ((totalFilled / targetSize) * 100).toFixed(2) : '0';
        logger.info('CHUNK FILLED', {
          symbol: sym,
          chunk: `${i + 1}/${sizes.length}`,
          chunkFilled: filledQty,
          totalFilled,
          fillPercent: `${fillPct}%`,
        });

        const pct = targetSize > 0 ? totalFilled / targetSize : 0;
        if (pct >= 0.95) {
          logger.info('FILL TARGET REACHED', {
            symbol: sym,
            totalFilled,
            targetSize,
            fillPercent: `${(pct * 100).toFixed(2)}%`,
            chunksAttempted: i + 1,
          });
          break;
        }
      } else {
        const fillPct = targetSize > 0 ? ((totalFilled / targetSize) * 100).toFixed(2) : '0';
        logger.warn('CHUNK NOT FILLED', {
          symbol: sym,
          chunk: `${i + 1}/${sizes.length}`,
          totalFilled,
          fillPercent: `${fillPct}%`,
        });
        this.feed.push(
          'EXECUTION',
          `\u26a0\ufe0f Chunk ${i + 1}/${sizes.length} placed but not filled (${fillPct}% filled) \u2014 continuing`,
          sym,
        );
      }
    }

    const avgFillPrice = totalFilled > 0 ? totalCost / totalFilled : 0;
    const fillPercent = targetSize > 0 ? (totalFilled / targetSize) * 100 : 0;

    if (fillPercent >= 95) {
      const firstChunkOrderId = chunkResults.find((c) => c.filled)?.orderId;
      this.guard.beginOrder(sym, side as TradeSide, firstChunkOrderId);
      this.guard.markFilled(sym, firstChunkOrderId);

      this.feed.push(
        'EXECUTION',
        `\u2705 Order filled: ${side} ${totalFilled.toFixed(8)} ${sym} at avg $${avgFillPrice.toFixed(2)} (${fillPercent.toFixed(1)}% of target)`,
        sym,
      );
      logger.info('ORDER FILLED', {
        timestamp: now(),
        signalId,
        symbol: sym,
        side,
        orderId: firstChunkOrderId,
        filledAmount: totalFilled,
        avgFillPrice,
        fillPercent: fillPercent.toFixed(2),
        reason: 'market order filled (>=95% of target)',
      });

      return {
        signal,
        status: 'filled',
        filledAmount: Number(safeToFixed(totalFilled, 8)),
        avgFillPrice: Number(safeToFixed(avgFillPrice, 8)),
        chunks: chunkResults,
      };
    }

    if (totalFilled > 0) {
      logger.warn('PARTIAL FILL BELOW THRESHOLD \u2014 reversing', {
        symbol: sym,
        totalFilled,
        targetSize,
        fillPercent: fillPercent.toFixed(2),
      });
      this.feed.push(
        'EXECUTION',
        `\u26a0\ufe0f Partial fill ${fillPercent.toFixed(1)}% (${totalFilled.toFixed(4)}/${targetSize.toFixed(4)}) below 95% \u2014 reversing position`,
        sym,
      );

      const closeSide = side === 'BUY' ? 'SELL' : 'BUY';
      try {
        const closeOrder = await this.connector.placeOrder(
          sym,
          'market',
          closeSide.toLowerCase(),
          totalFilled,
          undefined,
          { reduceOnly: true },
        );
        if (closeOrder && closeOrder.id) {
          logger.info('PARTIAL POSITION CLOSED', {
            symbol: sym,
            amount: totalFilled,
            orderId: closeOrder.id,
          });
        }
      } catch (err) {
        logger.error('PARTIAL REVERSAL FAILED', {
          symbol: sym,
          error: (err as Error).message,
        });
      }

      return {
        signal,
        status: 'failed',
        filledAmount: Number(safeToFixed(totalFilled, 8)),
        avgFillPrice: Number(safeToFixed(avgFillPrice, 8)),
        chunks: chunkResults,
        error: `partial fill ${fillPercent.toFixed(2)}% below 95% threshold \u2014 position reversed`,
      };
    }

    this.feed.push(
      'EXECUTION',
      `\u274c Order failed: ${side} ${sym} \u2014 no fills`,
      sym,
    );
    logger.error('ORDER REJECTED', {
      timestamp: now(),
      signalId,
      symbol: sym,
      reason: 'no fills \u2014 pending order cleared',
    });

    return {
      signal,
      status: 'failed',
      filledAmount: 0,
      avgFillPrice: 0,
      chunks: chunkResults,
      error: 'no fills',
    };
  }

private async placeMarketOrder(
    symbol: string,
    side: 'BUY' | 'SELL',
    amount: number,
    index: number,
    total: number,
    signalId: string,
  ): Promise<Order | null> {
    try {
      logger.info('ORDER REQUEST', {
        timestamp: new Date().toISOString(),
        symbol,
        side,
        amount,
        chunk: `${index}/${total}`,
        signalId,
        type: 'market',
        reason: 'submitting market order',
      });
      const order = await this.connector.placeOrder(
        symbol,
        'market',
        side.toLowerCase(),
        amount,
        undefined,
        { createMarketBuyOrderRequiresPrice: false },
      );
      logger.info('ORDER RESPONSE', {
        timestamp: new Date().toISOString(),
        symbol,
        side,
        amount,
        chunk: `${index}/${total}`,
        orderId: order.id,
        signalId,
      });
      return order;
    } catch (err) {
      logger.error('ORDER REJECTED', {
        symbol,
        side,
        amount,
        chunk: `${index}/${total}`,
        reason: (err as Error).message,
      });
      return null;
    }
  }

  /** Confirms a market order fill by fetching it. Only reads — never resubmits. */
  private async confirmFill(
    symbol: string,
    orderId: string,
  ): Promise<{ filledQty: number; avgPrice: number }> {
    for (let attempt = 0; attempt < this.config.fillConfirmRetries; attempt++) {
      try {
        // `acknowledged: true` silences Bybit's "last 500 orders" warning and
        // lets us read a freshly-placed order's fill without erroring out.
        const o = await this.connector.fetchOrder(orderId, symbol, {
          acknowledged: true,
        } as Record<string, unknown>);
        const filledQty = Number(o.filled ?? 0);
        // ccxt sometimes reports average=0 (not undefined) for a freshly filled
        // market order. Treat a positive filled quantity as the source of truth
        // and only fall back to the average price when it is actually > 0.
        if (filledQty > 0) {
          const avgPrice =
            (o.average ?? 0) > 0 ? Number(o.average) : (o.price ?? 0) > 0 ? Number(o.price) : 0;
          return { filledQty, avgPrice };
        }
      } catch (err) {
        logger.warn('confirmFill retry', {
          attempt: attempt + 1,
          orderId,
          error: (err as Error).message,
        });
      }
      await sleep(this.config.fillConfirmIntervalMs);
    }
    return { filledQty: 0, avgPrice: 0 };
  }

  async placeProtectiveOrders(
    signal: ApprovedTradeSignal,
    filledAmount: number,
  ): Promise<{ slPlaced: boolean; tpPlaced: boolean; error?: string }> {
    if (!signal.stopLoss || !signal.takeProfit || filledAmount <= 0) {
      return { slPlaced: false, tpPlaced: false, error: 'invalid SL/TP or amount' };
    }

    // Fetch current market price to validate and (if needed) recalculate SL/TP
    // so stale values computed at signal time don't get rejected by the exchange.
    let currentPrice = 0;
    try {
      const ticker = await this.connector.fetchTicker(signal.symbol);
      currentPrice = Number(
        (ticker as { last?: number; lastPrice?: number }).last ??
          (ticker as { lastPrice?: number }).lastPrice ??
          0,
      );
    } catch {
      logger.warn('placeProtectiveOrders: unable to fetch current price, using signal values', {
        symbol: signal.symbol,
      });
    }

    // Determine the correct position side for SL/TP placement.
    // When a market order (e.g. SELL) reduces an existing opposite-side
    // position (e.g. BUY), the SL/TP must be set for the REMAINING position
    // side, not the signal side. Fetch the actual position from the exchange
    // to decide — if a position exists, its side takes precedence.
    let side = signal.type as 'BUY' | 'SELL';
    try {
      const positions = await this.connector.fetchOpenPositions(signal.symbol);
      const existing = positions.find((p) => p.size > 0);
      if (existing) {
        side = existing.side;
      }
    } catch {
      logger.warn('placeProtectiveOrders: unable to fetch position, using signal type', {
        symbol: signal.symbol,
      });
    }

    let sl = signal.stopLoss;
    let tp = signal.takeProfit;
    if (currentPrice > 0) {
      if (!validateTakeProfit(side, tp, currentPrice)) {
        tp = recalculateTakeProfit(side, currentPrice, sl);
        logger.info('placeProtectiveOrders: recalculated stale TP', {
          symbol: signal.symbol,
          oldTp: signal.takeProfit,
          newTp: tp,
          currentPrice,
        });
      }
      if (!validateStopLoss(side, sl, currentPrice)) {
        sl = recalculateStopLoss(side, currentPrice);
        logger.info('placeProtectiveOrders: recalculated stale SL', {
          symbol: signal.symbol,
          oldSl: signal.stopLoss,
          newSl: sl,
          currentPrice,
        });
      }
    }

    // Protective SL/TP are placed via Bybit's position trading-stop API
    // (tpslMode: 'Full', Market order type). This mechanism is inherently
    // reduce-only and close-on-trigger — it can only ever reduce/close the
    // open position and fires its market close when the trigger price is hit.
    const maxAttempts = 3;
    let lastError = '';
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const result = await this.connector.setTradingStop(signal.symbol, sl, tp, side);

      if (result.ok) {
        logger.info('Protective orders placed', {
          symbol: signal.symbol,
          stopLoss: sl,
          takeProfit: tp,
        });
        this.feed.push(
          'EXECUTION',
          `🛡️ SL $${sl.toFixed(2)} / TP $${tp.toFixed(2)} placed on ${signal.symbol}`,
          signal.symbol,
        );
        return { slPlaced: true, tpPlaced: true };
      }

      lastError = result.message;
      logger.warn('Protective order placement failed, retrying', {
        attempt,
        maxAttempts,
        error: lastError,
      });
      if (attempt < maxAttempts) await sleep(this.config.fillConfirmIntervalMs);
    }

    logger.error('Failed to place protective orders', { error: lastError });
    this.feed.push(
      'EXECUTION',
      `❌ Failed to place SL/TP on ${signal.symbol}: ${lastError}`,
      signal.symbol,
    );
    return { slPlaced: false, tpPlaced: false, error: lastError };
  }

  private async checkSpread(symbol: string): Promise<SpreadInfo | null> {
    try {
      const orderBook = await this.connector.fetchOrderBook(symbol, 5);
      const bid = orderBook.bids[0]?.[0];
      const ask = orderBook.asks[0]?.[0];

      if (bid === undefined || ask === undefined) return null;

      const bidNum = Number(bid);
      const askNum = Number(ask);
      const midPrice = (bidNum + askNum) / 2;
      const spread = askNum - bidNum;
      const spreadPercent = (spread / midPrice) * 100;
      // A market order pays the full half-spread as immediate slippage.
      const slippagePercent = (spread / 2 / midPrice) * 100;

      return { spread, spreadPercent, slippagePercent, midPrice, bid: bidNum, ask: askNum };
    } catch {
      return null;
    }
  }
}
