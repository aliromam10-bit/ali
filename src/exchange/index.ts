import { sha256 } from '@noble/hashes/sha2.js';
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

const FUTURES_SYMBOL = 'BTC/USDT:USDT';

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
  private config: AppConfig;
  private perpSymbol: string;

  constructor(config: AppConfig) {
    this.config = config;
    this.perpSymbol = FUTURES_SYMBOL;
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

  reconnect(config: AppConfig): void {
    this.config = config;
    this.exchange = this.build(config);
  }

  async init(symbol: string): Promise<{ ok: boolean; message: string }> {
    await this.exchange.loadMarkets();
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
        await this.setLeverageDirect(leverage);
        logger.info('Leverage set via direct API', { leverage });
        return { ok: true, message: `Leverage ${leverage}x set via API` };
      } catch (directErr: any) {
        const msg = `Failed to set leverage — ${directErr.message}`;
        logger.error(msg, { leverage, symbol: perpSymbol });
        return { ok: false, message: msg };
      }
    }
  }

  private async setLeverageDirect(leverage: number): Promise<void> {
    const bybitSymbol = 'BTCUSDT';
    const body = JSON.stringify({
      category: 'linear',
      symbol: bybitSymbol,
      buyLeverage: String(leverage),
      sellLeverage: String(leverage),
    });

    const timestamp = Date.now().toString();
    const recvWindow = '5000';
    const signText = timestamp + this.exchange.apiKey + recvWindow + body;
    const secret = this.exchange.secret ?? '';
    const sign = (this.exchange as any).hmac(
      (this.exchange as any).encode(signText),
      (this.exchange as any).encode(secret),
      sha256,
      'hex',
    );

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-BAPI-API-KEY': this.exchange.apiKey ?? '',
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-SIGN': (sign as string).toLowerCase(),
      'X-BAPI-RECV-WINDOW': recvWindow,
    };

    const baseUrl = this.config.bybit.demo
      ? 'https://api-demo.bybit.com'
      : 'https://api.bybit.com';

    const response = await (this.exchange as any).fetch(
      `${baseUrl}/v5/position/set-leverage`,
      'POST',
      headers,
      body,
    );

    const json = typeof response === 'object' ? response : JSON.parse(response);
    if (json.retCode !== 0 && json.retCode !== 110043) {
      throw new Error(`API error [${json.retCode}]: ${json.retMsg || JSON.stringify(json)}`);
    }
  }

  async fetchBalance(): Promise<Balances> {
    const bal = await withRetry(() => this.exchange.fetchBalance());
    const account = (bal.info as any)?.result?.list?.[0];
    logger.info('Balance fetched', {
      totalEquity: account?.totalEquity ? Number(account.totalEquity) : null,
      walletBalance: account?.totalWalletBalance ? Number(account.totalWalletBalance) : null,
      marginBalance: account?.totalMarginBalance ? Number(account.totalMarginBalance) : null,
      availableBalance: account?.totalAvailableBalance ? Number(account.totalAvailableBalance) : null,
    });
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
      const totalEq = account?.totalEquity ? Number(account.totalEquity) : null;
      const availBal = account?.totalAvailableBalance ? Number(account.totalAvailableBalance) : null;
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
