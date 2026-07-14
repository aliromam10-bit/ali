import { type BybitConnector } from '../exchange';
import { type ApprovedTradeSignal } from '../risk/types';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { sleep } from '../utils/helpers';
import {
  type ExecutionConfig,
  type FillReport,
  type FillStatus,
  type ChunkOrder,
  type SpreadInfo,
  defaultExecutionConfig,
} from './types';

function computeLimitPrice(side: string, midPrice: number, slippageTolerance: number): number {
  const offset = midPrice * (slippageTolerance / 100);
  return side === 'BUY' ? midPrice + offset : midPrice - offset;
}

function buildChunks(totalAmount: number, maxChunkSize: number): ChunkOrder[] {
  if (totalAmount <= 0) return [];
  if (totalAmount <= maxChunkSize) {
    return [{ amount: totalAmount, price: 0 }];
  }

  const count = Math.ceil(totalAmount / maxChunkSize);
  const chunkSize = totalAmount / count;
  const chunks: ChunkOrder[] = [];
  for (let i = 0; i < count; i++) {
    const amount = i < count - 1 ? chunkSize : totalAmount - chunkSize * (count - 1);
    chunks.push({ amount: +amount.toFixed(8), price: 0 });
  }
  return chunks;
}

export class OrderExecutor {
  private readonly connector: BybitConnector;
  private readonly config: ExecutionConfig;
  private readonly feed: ReasoningFeed;
  private killed = false;

  constructor(connector: BybitConnector, config: ExecutionConfig = defaultExecutionConfig) {
    this.connector = connector;
    this.config = config;
    this.feed = ReasoningFeed.getInstance();
  }

  killSwitch(): void {
    this.killed = true;
    logger.warn('Kill-switch activated, attempting to cancel all open orders');
    this.feed.push('EXECUTION', '⛔ Kill switch activated — all orders cancelled, trading halted');
  }

  async manualMarketOrder(
    symbol: string,
    side: 'BUY' | 'SELL',
    amount: number,
  ): Promise<{ success: boolean; orderId?: string; error?: string }> {
    if (this.killed) {
      this.feed.push(
        'EXECUTION',
        `⛔ Manual ${side} ${symbol} blocked — kill switch active`,
        symbol,
      );
      return { success: false, error: 'kill-switch is active' };
    }

    if (!amount || amount <= 0) {
      return { success: false, error: 'invalid amount' };
    }

    try {
      const order = await this.connector.placeOrder(
        symbol,
        'market',
        side.toLowerCase(),
        amount,
        undefined,
        { createMarketBuyOrderRequiresPrice: false },
      );
      logger.info('Raw Bybit response:', { order });
      this.feed.push(
        'EXECUTION',
        `⚡ Manual trade opened: ${side} ${amount} ${symbol} (market) — order ${order.id ?? 'n/a'}`,
        symbol,
      );
      logger.info('Manual market order placed', { symbol, side, amount, orderId: order.id });
      return { success: true, orderId: order.id };
    } catch (err) {
      const msg = (err as Error).message;
      this.feed.push('EXECUTION', `❌ Manual ${side} ${symbol} failed — ${msg}`, symbol);
      logger.error('Manual market order failed', { symbol, side, amount, error: msg });
      return { success: false, error: msg };
    }
  }

  async cancelAllOpenOrders(symbol?: string): Promise<void> {
    try {
      const openOrders = await this.connector.fetchOpenOrders(symbol);
      if (openOrders.length === 0) {
        logger.info('No open orders to cancel');
        return;
      }
      await Promise.all(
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

    try {
      if (this.killed) {
        this.feed.push(
          'EXECUTION',
          `⛔ Order ${signal.type} ${signal.positionSize.toFixed(8)} ${sym} cancelled — kill switch active`,
          sym,
        );
        return {
          signal,
          status: 'cancelled',
          filledAmount: 0,
          avgFillPrice: 0,
          chunks: [],
          error: 'kill-switch is active',
        };
      }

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

      const limitPrice = computeLimitPrice(
        signal.type,
        spreadInfo.midPrice,
        this.config.slippageTolerance,
      );

      const chunks = buildChunks(signal.positionSize, this.config.maxChunkSize);
      if (chunks.length === 0) {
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

      chunks.forEach((c) => {
        c.price = limitPrice;
      });

      this.feed.push(
        'EXECUTION',
        `📤 Order placed: ${signal.type} ${signal.positionSize.toFixed(8)} ${sym} at $${limitPrice.toFixed(2)}, SL $${signal.stopLoss.toFixed(2)}, TP $${signal.takeProfit.toFixed(2)}`,
        sym,
      );

      logger.info('Executing order', {
        symbol: sym,
        side: signal.type,
        totalAmount: signal.positionSize,
        chunks: chunks.length,
        limitPrice,
        spreadPercent: spreadInfo.spreadPercent,
      });

      return this.executeChunks(signal, chunks);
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
  }

  private async executeChunks(
    signal: ApprovedTradeSignal,
    chunks: ChunkOrder[],
  ): Promise<FillReport> {
    const chunkResults: FillReport['chunks'] = [];
    let totalFilled = 0;
    let totalCost = 0;
    let overallStatus: FillStatus = 'filled';
    const sym = signal.symbol;

    for (let i = 0; i < chunks.length; i++) {
      if (this.killed) {
        logger.warn('Kill-switch triggered during chunk execution');
        overallStatus = 'cancelled';
        break;
      }

      const chunk = chunks[i];
      const order = await this.placeChunk(signal, chunk, i + 1, chunks.length);
      if (!order || !order.id) {
        this.feed.push('EXECUTION', `❌ Chunk ${i + 1}/${chunks.length} failed to place`, sym);
        overallStatus = 'failed';
        break;
      }

      const orderId = order.id;
      const fillResult = await this.pollFill(signal.symbol, orderId);
      chunkResults.push({
        orderId,
        amount: chunk.amount,
        price: chunk.price,
        filled: fillResult.filled,
      });

      if (fillResult.filled) {
        totalFilled += chunk.amount;
        totalCost += chunk.amount * chunk.price;
      } else {
        logger.warn('Chunk not filled', { chunk: i + 1, orderId: order.id });
        if (i < chunks.length - 1) {
          overallStatus = 'partial';
        }
      }
    }

    const avgFillPrice = totalFilled > 0 ? totalCost / totalFilled : 0;

    if (totalFilled > 0) {
      this.feed.push(
        'EXECUTION',
        `✅ Order filled: ${signal.type} ${totalFilled.toFixed(8)} ${sym} at avg $${avgFillPrice.toFixed(2)} (status: ${overallStatus})`,
        sym,
      );
    } else {
      this.feed.push(
        'EXECUTION',
        `❌ Order failed: ${signal.type} ${sym} — no fills (status: ${overallStatus})`,
        sym,
      );
    }

    return {
      signal,
      status: totalFilled === 0 ? 'failed' : overallStatus,
      filledAmount: +totalFilled.toFixed(8),
      avgFillPrice: +avgFillPrice.toFixed(8),
      chunks: chunkResults,
    };
  }

  private async placeChunk(
    signal: ApprovedTradeSignal,
    chunk: ChunkOrder,
    index: number,
    total: number,
  ) {
    try {
      logger.info('Placing chunk', {
        symbol: signal.symbol,
        side: signal.type,
        chunk: `${index}/${total}`,
        amount: chunk.amount,
        price: chunk.price,
      });
      return await this.connector.placeOrder(
        signal.symbol,
        'limit',
        signal.type.toLowerCase(),
        chunk.amount,
        chunk.price,
      );
    } catch (err) {
      logger.error('Failed to place chunk', {
        error: (err as Error).message,
        chunk: index,
      });
      return null;
    }
  }

  private async pollFill(symbol: string, orderId: string): Promise<{ filled: boolean }> {
    for (let attempt = 0; attempt < this.config.maxFillRetries; attempt++) {
      if (this.killed) return { filled: false };

      await sleep(this.config.fillPollIntervalMs);

      try {
        const orders = await this.connector.fetchOpenOrders(symbol);
        const stillOpen = orders.some((o) => o.id === orderId);

        if (!stillOpen) {
          try {
            const fetched = await this.connector.fetchOrder(orderId, symbol);
            const filled = (fetched.filled ?? 0) > 0;
            return { filled };
          } catch {
            return { filled: false };
          }
        }
      } catch {
        continue;
      }
    }

    try {
      await this.connector.cancelOrder(orderId, symbol);
      logger.warn('Order timed out and was cancelled', { orderId });
    } catch {
      // ignore cancel failure
    }

    return { filled: false };
  }

  async placeProtectiveOrders(
    signal: ApprovedTradeSignal,
    filledAmount: number,
  ): Promise<{ slPlaced: boolean; tpPlaced: boolean; error?: string }> {
    if (this.killed) {
      return { slPlaced: false, tpPlaced: false, error: 'kill-switch is active' };
    }
    if (!signal.stopLoss || !signal.takeProfit || filledAmount <= 0) {
      return { slPlaced: false, tpPlaced: false, error: 'invalid SL/TP or amount' };
    }

    const result = await this.connector.setTradingStop(
      signal.symbol,
      signal.stopLoss,
      signal.takeProfit,
      signal.type as 'BUY' | 'SELL',
    );

    if (result.ok) {
      logger.info('Protective orders placed', {
        symbol: signal.symbol,
        stopLoss: signal.stopLoss,
        takeProfit: signal.takeProfit,
      });
      this.feed.push(
        'EXECUTION',
        `🛡️ SL $${signal.stopLoss.toFixed(2)} / TP $${signal.takeProfit.toFixed(2)} placed on ${signal.symbol}`,
        signal.symbol,
      );
      return { slPlaced: true, tpPlaced: true };
    }

    logger.error('Failed to place protective orders', { error: result.message });
    this.feed.push(
      'EXECUTION',
      `❌ Failed to place SL/TP on ${signal.symbol}: ${result.message}`,
      signal.symbol,
    );
    return { slPlaced: false, tpPlaced: false, error: result.message };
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

      return { spread, spreadPercent, midPrice, bid: bidNum, ask: askNum };
    } catch {
      return null;
    }
  }
}
