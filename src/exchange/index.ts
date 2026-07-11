import ccxt, {
  type bybit as BybitExchange,
  type Balances,
  type Ticker,
  type OrderBook,
  type Order,
  type Trade,
} from 'ccxt';
import { type AppConfig } from '../config';
import { logger } from '../utils';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;

      if (err instanceof ccxt.RateLimitExceeded) {
        const retryAfter = (err as any).retryAfter;
        const retryAfterMs = retryAfter ? retryAfter * 1000 : Math.pow(2, attempt) * 1000;
        logger.warn('Rate limit hit, backing off', {
          retryAfterMs,
          attempt,
        });
        await sleep(retryAfterMs);
        continue;
      }

      if (err instanceof ccxt.NetworkError) {
        if (attempt < maxRetries) {
          const delay = Math.pow(2, attempt) * 1000;
          logger.warn('Network error, retrying', {
            delayMs: delay,
            attempt,
            error: err.message,
          });
          await sleep(delay);
          continue;
        }
      }

      if (err instanceof ccxt.AuthenticationError) {
        throw err;
      }

      throw err;
    }
  }
  throw lastError!;
}

export class BybitConnector {
  private exchange: BybitExchange;

  constructor(config: AppConfig) {
    this.exchange = this.build(config);
  }

  private build(config: AppConfig): BybitExchange {
    const exchange = new ccxt.bybit({
      apiKey: config.bybit.apiKey,
      secret: config.bybit.apiSecret,
      enableRateLimit: true,
      options: {
        defaultType: 'spot',
      },
    }) as BybitExchange;

    if (config.bybit.demo) {
      exchange.enableDemoTrading(true);
    }

    return exchange;
  }

  reconnect(config: AppConfig): void {
    this.exchange = this.build(config);
  }

  async fetchBalance(): Promise<Balances> {
    return withRetry(() => this.exchange.fetchBalance());
  }

  async fetchTicker(symbol: string): Promise<Ticker> {
    return withRetry(() => this.exchange.fetchTicker(symbol));
  }

  async fetchOrderBook(symbol: string, limit?: number): Promise<OrderBook> {
    return withRetry(() => this.exchange.fetchOrderBook(symbol, limit));
  }

  async placeOrder(
    symbol: string,
    type: string,
    side: string,
    amount: number,
    price?: number,
    params?: Record<string, unknown>,
  ): Promise<Order> {
    return withRetry(() => this.exchange.createOrder(symbol, type, side, amount, price, params));
  }

  async cancelOrder(id: string, symbol?: string): Promise<Order> {
    return withRetry(() => this.exchange.cancelOrder(id, symbol));
  }

  async fetchOpenOrders(symbol?: string): Promise<Order[]> {
    return withRetry(() => this.exchange.fetchOpenOrders(symbol));
  }

  async fetchTrades(symbol: string, limit?: number): Promise<Trade[]> {
    return withRetry(() => this.exchange.fetchTrades(symbol, limit));
  }

  async fetchOHLCV(symbol: string, timeframe = '1m', limit?: number): Promise<number[][]> {
    const raw = await withRetry(() =>
      this.exchange.fetchOHLCV(symbol, timeframe, undefined, limit),
    );
    return raw.map((c) => c.map((v) => Number(v ?? 0)) as unknown as number[]);
  }
}
