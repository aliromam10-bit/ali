import { type BybitConnector } from '../exchange';
import { type RiskManager } from '../risk';
import { type TradeRecord } from '../risk/types';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface MonitorConfig {
  /** Poll interval for price/SL adjustments, in ms. */
  pollIntervalMs: number;
  /** Trailing distance as a multiple of the initial 1R risk distance. */
  trailingMultiple: number;
  /** Buffer above/below entry when moving SL to breakeven (fraction, e.g. 0.001). */
  beBufferPercent: number;
  /** Open orders older than this (ms) are treated as stale and cancelled. */
  staleOrderTtlMs: number;
}

export const defaultMonitorConfig: MonitorConfig = {
  pollIntervalMs: 15_000,
  trailingMultiple: 1.5,
  beBufferPercent: 0.001,
  staleOrderTtlMs: 10 * 60_000,
};

/**
 * Watches open positions and:
 *  - moves the stop-loss to breakeven once price has reached +1R of profit;
 *  - trails the stop behind price once at breakeven (locking in profit);
 *  - cancels stale resting orders that were never filled.
 *
 * SL/TP updates use Bybit's position trading-stop API (reduce-only,
 * close-on-trigger) so they can never increase risk.
 */
export class PositionMonitor {
  private readonly connector: BybitConnector;
  private readonly riskManager: RiskManager;
  private readonly config: MonitorConfig;
  private readonly feed: ReasoningFeed;
  private readonly breakeven = new Set<string>();
  private readonly trailBaseRisk = new Map<string, number>();
  private readonly orderSeen = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    connector: BybitConnector,
    riskManager: RiskManager,
    config: MonitorConfig = defaultMonitorConfig,
  ) {
    this.connector = connector;
    this.riskManager = riskManager;
    this.config = config;
    this.feed = ReasoningFeed.getInstance();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.config.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Resets per-position state (used after a restart so BE logic re-arms). */
  forget(symbol: string): void {
    this.breakeven.delete(symbol);
    this.trailBaseRisk.delete(symbol);
    this.orderSeen.delete(symbol);
  }

  async tick(): Promise<void> {
    await this.managePositions();
    await this.cancelStaleOrders();
  }

  private async managePositions(): Promise<void> {
    const positions = this.riskManager.getOpenPositions();
    for (const pos of positions) {
      try {
        await this.manageOne(pos);
      } catch (err) {
        logger.warn('PositionMonitor: failed to manage position', {
          symbol: pos.symbol,
          error: (err as Error).message,
        });
      }
    }
  }

  private async manageOne(pos: TradeRecord): Promise<void> {
    const ticker = await this.connector.fetchTicker(pos.symbol);
    const price = Number(
      (ticker as { last?: number; lastPrice?: number }).last ??
        (ticker as { lastPrice?: number }).lastPrice ??
        0,
    );
    if (!(price > 0) || !(pos.stopLoss && pos.takeProfit)) return;

    const isLong = pos.side === 'BUY';
    const riskDist = Math.abs(pos.entryPrice - pos.stopLoss);
    if (riskDist <= 0) return;

    const inProfit = isLong ? price > pos.entryPrice : price < pos.entryPrice;
    const profitDist = isLong ? price - pos.entryPrice : pos.entryPrice - price;

    // 1) Move to breakeven once price reaches +1R.
    if (!this.breakeven.has(pos.symbol) && inProfit && profitDist >= riskDist) {
      const beSl = isLong
        ? pos.entryPrice * (1 - this.config.beBufferPercent)
        : pos.entryPrice * (1 + this.config.beBufferPercent);
      await this.updateStop(pos, beSl);
      this.breakeven.add(pos.symbol);
      this.trailBaseRisk.set(pos.symbol, riskDist);
      logger.info('PositionMonitor: moved SL to breakeven', {
        symbol: pos.symbol,
        beSl,
        price,
      });
      this.feed.push(
        'RISK',
        `🛡️ SL moved to breakeven on ${pos.symbol} (price ${price.toFixed(2)}, +1R reached)`,
        pos.symbol,
      );
      return;
    }

    // 2) Trail the stop once at breakeven.
    if (this.breakeven.has(pos.symbol)) {
      const baseRisk = this.trailBaseRisk.get(pos.symbol) ?? riskDist;
      const trailDist = this.config.trailingMultiple * baseRisk;
      const candidate = isLong ? price - trailDist : price + trailDist;
      const improved = isLong ? candidate > pos.stopLoss! : candidate < pos.stopLoss!;
      if (improved) {
        await this.updateStop(pos, candidate);
        pos.stopLoss = candidate;
        logger.info('PositionMonitor: trailed SL', {
          symbol: pos.symbol,
          newSl: candidate,
          price,
        });
      }
    }
  }

  private async updateStop(pos: TradeRecord, newSl: number): Promise<void> {
    // Never send a zero/negative TP to the exchange — a missing take-profit must
    // not be silently turned into a market-close trigger. Skip the update if the
    // protective orders were never properly established.
    if (!pos.takeProfit || pos.takeProfit <= 0) {
      logger.warn('PositionMonitor: skipping SL update — TP not established for position', {
        symbol: pos.symbol,
      });
      return;
    }
    const result = await this.connector.setTradingStop(pos.symbol, newSl, pos.takeProfit, pos.side);
    if (!result.ok) {
      logger.warn('PositionMonitor: failed to update SL', {
        symbol: pos.symbol,
        error: result.message,
      });
    }
  }

  private async cancelStaleOrders(): Promise<void> {
    try {
      const open = await this.connector.fetchOpenOrders();
      const now = Date.now();
      const live = new Set<string>();
      for (const o of open) {
        const id = o.id ?? '';
        if (!id) continue;
        live.add(id);
        if (!this.orderSeen.has(id)) this.orderSeen.set(id, now);
      }
      for (const [id, seen] of this.orderSeen) {
        if (!live.has(id)) {
          this.orderSeen.delete(id);
          continue;
        }
        if (now - seen > this.config.staleOrderTtlMs) {
          try {
            await this.connector.cancelOrder(id, '');
            logger.warn('PositionMonitor: cancelled stale order', { id });
          } catch {
            // ignore — will retry next tick
          }
          this.orderSeen.delete(id);
        }
      }
    } catch (err) {
      logger.warn('PositionMonitor: stale-order scan failed', {
        error: (err as Error).message,
      });
    }
  }
}
