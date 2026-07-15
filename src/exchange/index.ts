import crypto from 'crypto';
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
import { sleep } from '../utils/helpers';

/** A position currently open on the exchange. */
export interface OpenPosition {
  symbol: string;
  side: 'BUY' | 'SELL';
  /** Size in base contracts/coins. */
  size: number;
  entryPrice: number;
  leverage: number;
  /** Position notional value in quote currency. */
  notional: number;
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
  private config: AppConfig;

  constructor(config: AppConfig) {
    this.config = config;
    this.exchange = this.build(config);
  }

  private build(config: AppConfig): BybitExchange {
    const exchange = new ccxt.bybit({
      apiKey: config.bybit.apiKey,
      secret: config.bybit.apiSecret,
      enableRateLimit: true,
      options: {
        defaultType: 'swap',
      },
    }) as BybitExchange;

    if (config.bybit.demo && typeof (exchange as any).enableDemoTrading === 'function') {
      (exchange as any).enableDemoTrading(true);
    }

    return exchange;
  }

  async init(symbol: string): Promise<{ ok: boolean; message: string }> {
    try {
      await this.exchange.loadMarkets();
    } catch (err: any) {
      const msg = `Failed to load markets — ${err?.message ?? err}`;
      logger.error(msg);
      return { ok: false, message: msg };
    }
    const leverage = this.config.bybit.leverage;

    // Use the perpetual symbol (BTC/USDT:USDT) for setLeverage
    const perpSymbol = symbol.includes(':') ? symbol : symbol + ':USDT';

    try {
      await this.exchange.setLeverage(leverage, perpSymbol);
      logger.info('Leverage set via ccxt', { symbol: perpSymbol, leverage });
      return { ok: true, message: `Leverage ${leverage}x set on ${perpSymbol}` };
    } catch (ccxtErr: any) {
      // retCode 110043 = leverage not modified (already at desired value) — treat as success
      if (ccxtErr.message?.includes('110043')) {
        logger.info('Leverage already set via ccxt', { symbol: perpSymbol, leverage });
        return { ok: true, message: `Leverage ${leverage}x already set on ${perpSymbol}` };
      }

      logger.warn('ccxt setLeverage failed, trying direct API', { error: ccxtErr.message });

      // Fallback: call Bybit v5 API directly
      try {
        await this.setLeverageDirect(leverage, perpSymbol);
        logger.info('Leverage set via direct API', { leverage });
        return { ok: true, message: `Leverage ${leverage}x set via API` };
      } catch (directErr: any) {
        const msg = `Failed to set leverage — ${directErr.message}`;
        logger.error(msg, { leverage, symbol: perpSymbol });
        return { ok: false, message: msg };
      }
    }
  }

  private toBybitSymbol(symbol: string): string {
    return symbol.replace('/', '').replace(':USDT', '');
  }

  private async signedPost(
    path: string,
    bodyObj: Record<string, unknown>,
  ): Promise<{ retCode: number; retMsg?: string }> {
    const timestamp = Date.now().toString();
    const recvWindow = '5000';
    const body = JSON.stringify(bodyObj);
    const apiKey = this.exchange.apiKey ?? '';
    const apiSecret = this.exchange.secret ?? '';
    const signStr = timestamp + apiKey + recvWindow + body;
    const sign = crypto.createHmac('sha256', apiSecret).update(signStr).digest('hex').toLowerCase();

    const response = await fetch(`${this.config.bybit.env.restUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BAPI-API-KEY': apiKey,
        'X-BAPI-TIMESTAMP': timestamp,
        'X-BAPI-SIGN': sign,
        'X-BAPI-RECV-WINDOW': recvWindow,
      },
      body,
    });

    return (await response.json()) as { retCode: number; retMsg?: string };
  }

  private async setLeverageDirect(leverage: number, perpSymbol: string): Promise<void> {
    const bybitSymbol = this.toBybitSymbol(perpSymbol);
    const json = await this.signedPost('/v5/position/set-leverage', {
      category: 'linear',
      symbol: bybitSymbol,
      buyLeverage: String(leverage),
      sellLeverage: String(leverage),
    });
    if (json.retCode !== 0 && json.retCode !== 110043) {
      throw new Error(`API error [${json.retCode}]: ${json.retMsg || JSON.stringify(json)}`);
    }
  }

  async fetchBalance(): Promise<Balances> {
    const bal = await withRetry(() => this.exchange.fetchBalance());
    return bal;
  }

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    const checks: string[] = [];

    try {
      if (!this.exchange.apiKey) {
        return { ok: false, message: 'BYBIT_API_KEY is not set in .env' };
      }
      checks.push('✓ API key loaded');

      if (!this.exchange.secret) {
        return { ok: false, message: 'BYBIT_API_SECRET is not set in .env' };
      }
      checks.push('✓ API secret loaded');

      await this.exchange.fetchTime();
      checks.push('✓ Bybit server reachable');

      const balance = await withRetry(() => this.exchange.fetchBalance());
      const account = (balance.info as any)?.result?.list?.[0];
      const equity =
        account?.totalMarginBalance != null
          ? account.totalMarginBalance
          : (balance.USDT?.free ?? 0);

      checks.push(`✓ Futures account detected (equity: ${Number(equity).toFixed(2)} USDT)`);

      return {
        ok: true,
        message: [
          ...checks,
          `✓ Market: Bybit USDT Perpetual (linear)`,
          `✓ Leverage: ${this.config.bybit.leverage}x`,
        ].join('\n'),
      };
    } catch (err: any) {
      if (err instanceof ccxt.AuthenticationError) {
        return {
          ok: false,
          message: `❌ Authentication failed — ${err.message}\n  Check that your API key has trade permissions enabled on Bybit.`,
        };
      }
      return { ok: false, message: `❌ Connection error — ${err.message}` };
    }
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

  /** Fetches open positions for `symbol` (or all symbols) from Bybit. */
  async fetchOpenPositions(symbol?: string): Promise<OpenPosition[]> {
    try {
      const positions = await withRetry(() =>
        this.exchange.fetchPositions(symbol ? [symbol] : undefined),
      );
      const result: OpenPosition[] = [];
      for (const p of positions) {
        const size = Number(
          (p as any).contracts ?? (p as any).info?.size ?? (p as any).info?.qty ?? 0,
        );
        if (!Number.isFinite(size) || size <= 0) continue;
        const sym = (p as any).symbol ?? (p as any).info?.symbol;
        if (!sym) continue;
        result.push({
          symbol: sym,
          side: (p as any).side === 'short' ? 'SELL' : 'BUY',
          size,
          entryPrice: Number((p as any).entryPrice ?? (p as any).info?.avgPrice ?? 0),
          leverage: Number((p as any).leverage ?? (p as any).info?.leverage ?? 0),
          notional: Number((p as any).notional ?? (p as any).info?.positionValue ?? 0),
        });
      }
      return result;
    } catch (err) {
      logger.error('fetchOpenPositions failed', { error: (err as Error).message });
      return [];
    }
  }

  /** Cancels orders that have been resting longer than `maxAgeMs`. Returns count cancelled. */
  async cancelStaleOrders(symbol: string, maxAgeMs: number): Promise<number> {
    const openOrders = await withRetry(() => this.exchange.fetchOpenOrders(symbol));
    let cancelled = 0;
    for (const o of openOrders) {
      if (!o.id) continue;
      const age = Date.now() - (o.timestamp ?? 0);
      if (age > maxAgeMs || Number.isNaN(age)) {
        try {
          await this.cancelOrder(o.id, symbol);
          cancelled++;
          logger.info('Stale order cancelled', { orderId: o.id, ageMs: age });
        } catch (err) {
          logger.warn('Failed to cancel stale order', {
            orderId: o.id,
            error: (err as Error).message,
          });
        }
      }
    }
    return cancelled;
  }

  async fetchOrder(id: string, symbol?: string): Promise<Order> {
    return withRetry(() => this.exchange.fetchOrder(id, symbol));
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

  /**
   * Returns the full ccxt markets map (cached by ccxt after first call).
   * Used by the market scanner to discover all tradable USDT Perpetual Futures.
   */
  async fetchMarkets(): Promise<Record<string, unknown>> {
    return (await this.exchange.loadMarkets()) as Record<string, unknown>;
  }

  /** Loads and returns the ccxt markets map. */
  async loadMarkets(): Promise<Record<string, unknown>> {
    return (await this.exchange.loadMarkets()) as Record<string, unknown>;
  }

  /** Fetches tickers for all symbols. */
  async fetchTickers(): Promise<Record<string, unknown>> {
    return withRetry(() => this.exchange.fetchTickers());
  }

  async setTradingStop(
    symbol: string,
    stopLossPrice: number,
    takeProfitPrice: number,
    _side: 'BUY' | 'SELL',
  ): Promise<{ ok: boolean; message: string }> {
    const bybitSymbol = this.toBybitSymbol(symbol);
    try {
      const json = await this.signedPost('/v5/position/trading-stop', {
        category: 'linear',
        symbol: bybitSymbol,
        stopLoss: String(stopLossPrice),
        takeProfit: String(takeProfitPrice),
        tpTriggerBy: 'LastPrice',
        slTriggerBy: 'LastPrice',
        tpslMode: 'Full',
        tpOrderType: 'Market',
        slOrderType: 'Market',
        positionIdx: 0,
      });

      if (json.retCode !== 0) {
        throw new Error(
          `Trading stop API error [${json.retCode}]: ${json.retMsg || JSON.stringify(json)}`,
        );
      }

      logger.info('SL/TP set via trading-stop API', { symbol, stopLossPrice, takeProfitPrice });
      return {
        ok: true,
        message: `SL ${stopLossPrice} / TP ${takeProfitPrice} set on ${bybitSymbol}`,
      };
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('setTradingStop failed', { error: msg });
      return { ok: false, message: msg };
    }
  }
}
