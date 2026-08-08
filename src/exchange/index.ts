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
import { logger, toBybitSymbol, toPerpSymbol, QUOTE } from '../utils';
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
  for (let attempt = 0; attempt < maxRetries; attempt++) {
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

    // Use the perpetual symbol (e.g. BTC/USDT:USDT) for setLeverage
    const perpSymbol = toPerpSymbol(symbol);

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
    return toBybitSymbol(symbol);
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
    return withRetry(() => this.exchange.fetchBalance());
  }

  /**
   * Parses a Bybit unified-account balance response into equity / available /
   * wallet figures. Bybit v5 returns these account-level fields as STRINGS, and
   * several are empty ("") when not applicable. `Number("")` is 0 and
   * `"" ?? x` does NOT fall through (nullish only catches null/undefined), so a
   * naive parse silently yields 0 ("equity: 0.00"). We coerce safely, treat
   * empty/NaN as 0, and prefer the ccxt-computed per-coin USDT `free` (already
   * = walletBalance − used margin) for available balance when the account
   * aggregate is empty. Single source of truth shared with RiskManager.
   */
  static parseBybitBalance(raw: any): {
    totalEquity: number;
    availableBalance: number;
    walletBalance: number;
    /** USD-equivalent free collateral for each supported margin coin. */
    usdtAvailable: number;
    usdcAvailable: number;
    /** USD value of free collateral across ALL coins (Unified cross-margin). */
    availableUsd: number;
  } | null {
    const num = (v: any): number => {
      const n = typeof v === 'string' ? Number(v) : v;
      return Number.isFinite(n) ? (n as number) : 0;
    };

    const account = raw?.info?.result?.list?.[0];

    // Bybit v5 Unified accounts report account-level aggregates as EMPTY
    // strings ("") when not applicable. Relying on totalAvailableBalance alone
    // silently yields 0, so we compute available margin ourselves from the
    // per-coin breakdown. This is mandatory for Unified accounts funded in
    // USDC (or any non-USDT coin): the bot must count ALL collateral, not just
    // the USDT coin, otherwise it believes the account is empty.
    const coins: any[] = Array.isArray(account?.coin) ? account.coin : [];
    let availableUsd = 0;
    let usdtAvailable = 0;
    let usdcAvailable = 0;
    let walletBalance = 0;
    let equitySum = 0;

    for (const c of coins) {
      const sym = String(c?.coin ?? '').toUpperCase();
      const equity = num(c?.equity);
      const posIM = num(c?.totalPositionIM);
      const orderIM = num(c?.totalOrderIM);
      const wallet = num(c?.walletBalance);
      const usdValue = num(c?.usdValue);
      walletBalance += wallet;
      equitySum += usdValue;

      // Free collateral for this coin (USD-equivalent) = free units × USD/unit.
      const freeUnits = Math.max(0, equity - posIM - orderIM);
      const usdPerUnit = wallet > 0 ? usdValue / wallet : 0;
      const freeUsd = freeUnits * usdPerUnit;
      availableUsd += freeUsd;

      if (sym === 'USDT') usdtAvailable = freeUsd;
      if (sym === 'USDC') usdcAvailable = freeUsd;
    }

    const usdt = raw?.USDT;
    const usdtFree = usdt ? num(usdt.free) : 0;
    // Prefer the computed cross-margin available USD. Fall back to the per-coin
    // USDT free (ccxt-computed) only if the coin breakdown was unusable.
    const availableBalance = availableUsd > 0 ? availableUsd : usdtFree;

    const totalEquity =
      num(account?.totalEquity) > 0
        ? num(account?.totalEquity)
        : equitySum > 0
          ? equitySum
          : num(account?.totalAvailableBalance) > 0
            ? num(account?.totalAvailableBalance)
            : num(account?.totalWalletBalance) > 0
              ? num(account?.totalWalletBalance)
              : 0;
    const totalAvailable =
      num(account?.totalAvailableBalance) > 0 ? num(account?.totalAvailableBalance) : 0;

    if (totalEquity > 0 || availableBalance > 0) {
      return {
        totalEquity,
        availableBalance: availableBalance > 0 ? availableBalance : totalAvailable,
        walletBalance,
        usdtAvailable,
        usdcAvailable,
        availableUsd,
      };
    }
    if (usdt) {
      return {
        totalEquity: usdtFree + num(usdt.used),
        availableBalance: usdtFree,
        walletBalance: num(usdt.total),
        usdtAvailable: usdtFree,
        usdcAvailable: 0,
        availableUsd: usdtFree,
      };
    }
    return null;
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
      const parsed = BybitConnector.parseBybitBalance(balance);
      const equity = parsed ? parsed.totalEquity : 0;

      checks.push(`✓ Futures account detected (equity: ${Number(equity).toFixed(2)} ${QUOTE})`);

      return {
        ok: true,
        message: [
          ...checks,
          `✓ Market: Bybit ${QUOTE} Perpetual (linear)`,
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
      const params: Record<string, unknown> = { settleCoin: 'USDC' };
      const positions = await withRetry(() =>
        this.exchange.fetchPositions(symbol ? [symbol] : undefined, params),
      );
      if (positions.length === 0 && !symbol) {
        const allPositions = await withRetry(() =>
          this.exchange.fetchPositions(),
        );
        if (allPositions.length > 0) {
          logger.info('fetchOpenPositions: found positions without settleCoin filter', {
            count: allPositions.length,
            firstSymbols: allPositions.slice(0, 3).map((p: any) => `${p.symbol ?? p.info?.symbol} contracts=${p.contracts ?? p.info?.size} side=${p.side ?? p.info?.side}`),
          });
        }
      }
      const result: OpenPosition[] = [];
      for (const p of positions) {
        const rawContracts = Number(
          (p as any).contracts ?? (p as any).info?.size ?? (p as any).info?.qty ?? 0,
        );
        if (!Number.isFinite(rawContracts) || rawContracts === 0) continue;
        const size = Math.abs(rawContracts);
        const sym = (p as any).symbol ?? (p as any).info?.symbol;
        if (!sym) continue;
        const rawSide = (p as any).side ?? (p as any).info?.side;
        let side: 'BUY' | 'SELL';
        if (rawSide) {
          side = (rawSide === 'long' || rawSide === 'Buy') ? 'BUY' : 'SELL';
        } else {
          side = rawContracts < 0 ? 'SELL' : 'BUY';
        }
        result.push({
          symbol: sym,
          side,
          size,
          entryPrice: Number((p as any).entryPrice ?? (p as any).info?.avgPrice ?? 0),
          leverage: Number((p as any).leverage ?? (p as any).info?.leverage ?? 0),
          notional: Number((p as any).notional ?? (p as any).info?.positionValue ?? 0),
        });
      }
      logger.info('fetchOpenPositions result', { count: result.length, symbols: result.map(r => `${r.symbol}[${r.side}]${r.size}`) });
      return result;
    } catch (err) {
      logger.error('fetchOpenPositions failed', { error: (err as Error).message });
      if (!symbol) {
        try {
          const allPositions = await withRetry(() => this.exchange.fetchPositions());
          logger.info('fetchOpenPositions fallback', { count: allPositions.length, raw: JSON.stringify(allPositions.slice(0, 3).map((p: any) => ({ symbol: p.symbol, contracts: p.contracts, side: p.side }))) });
          const result: OpenPosition[] = [];
          for (const p of allPositions) {
            const rawContracts = Number(p.contracts ?? p.info?.size ?? p.info?.qty ?? 0);
            if (!Number.isFinite(rawContracts) || rawContracts === 0) continue;
            const size = Math.abs(rawContracts);
            const sym = p.symbol ?? p.info?.symbol;
            if (!sym) continue;
            const rawSide = (p as any).side ?? (p as any).info?.side;
            const side = rawSide
              ? ((rawSide === 'long' || rawSide === 'Buy') ? 'BUY' as const : 'SELL' as const)
              : (rawContracts < 0 ? 'SELL' as const : 'BUY' as const);
            result.push({ symbol: sym, side, size, entryPrice: Number(p.entryPrice ?? p.info?.avgPrice ?? 0), leverage: Number(p.leverage ?? p.info?.leverage ?? 0), notional: Number(p.notional ?? p.info?.positionValue ?? 0) });
          }
          logger.info('fetchOpenPositions fallback result', { count: result.length, symbols: result.map(r => `${r.symbol}[${r.side}]${r.size}`) });
          return result;
        } catch { return []; }
      }
      return [];
    }
  }

  /** Cancels orders that have been resting longer than `maxAgeMs`. Returns count cancelled. */
  async cancelStaleOrders(symbol: string, maxAgeMs: number): Promise<number> {
    // Use orderFilter: 'Order' to exclude TP/SL and trigger orders from stale checks
    const openOrders = await withRetry(() =>
      this.exchange.fetchOpenOrders(symbol, undefined, undefined, { orderFilter: 'Order' } as any),
    );
    let cancelled = 0;
    for (const o of openOrders) {
      if (!o.id) continue;
      // Skip orders without a valid timestamp — they're likely TP/SL conditional orders
      if (!o.timestamp || o.timestamp <= 0) continue;
      const age = Date.now() - o.timestamp;
      if (age > maxAgeMs) {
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

  async fetchOrder(id: string, symbol?: string, params?: Record<string, unknown>): Promise<Order> {
    return withRetry(() => this.exchange.fetchOrder(id, symbol, params));
  }

  async fetchTrades(symbol: string, limit?: number): Promise<Trade[]> {
    return withRetry(() => this.exchange.fetchTrades(symbol, limit));
  }

  async fetchOHLCV(symbol: string, timeframe = '1m', limit?: number): Promise<number[][]> {
    const raw = await withRetry(() =>
      this.exchange.fetchOHLCV(symbol, timeframe, undefined, limit),
    );
    return raw
      .filter((c) => c.every((v) => v != null && Number.isFinite(Number(v))))
      .map((c) => c.map((v) => Number(v)) as unknown as number[]);
  }

  /**
   * Returns the full ccxt markets map (cached by ccxt after first call).
   * Used by the market scanner to discover all tradable USDT Perpetual Futures.
   */
  async fetchMarkets(): Promise<Record<string, unknown>> {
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
    side: 'BUY' | 'SELL',
  ): Promise<{ ok: boolean; message: string }> {
    // Try ccxt approach first (uses createOrder with trading-stop params)
    const idx = side === 'BUY' ? 1 : 2;
    const tryPositionIdx = async (positionIdx: number): Promise<{ ok: boolean; message: string }> => {
      try {
        await withRetry(() =>
          this.exchange.createOrder(symbol, 'market', side.toLowerCase(), 0, undefined, {
            stopLossPrice,
            takeProfitPrice,
            tpslMode: 'Full',
            tpOrderType: 'Market',
            slOrderType: 'Market',
            positionIdx,
          }),
        );

        logger.info('SL/TP set via trading-stop API', { symbol, stopLossPrice, takeProfitPrice });
        return { ok: true, message: `SL ${stopLossPrice} / TP ${takeProfitPrice} set on ${symbol}` };
      } catch (err) {
        throw err;
      }
    };

    try {
      return await tryPositionIdx(idx);
    } catch (err) {
      const msg = (err as Error)?.message ?? '';
      if (msg.includes('34040')) {
        logger.info('SL/TP already set (not modified)', { symbol, stopLossPrice, takeProfitPrice });
        return { ok: true, message: `SL ${stopLossPrice} / TP ${takeProfitPrice} already set on ${symbol}` };
      }
      if (msg.includes('10001') || msg.includes('zero position')) {
        logger.info('No open position — SL/TP skipped (ccxt)', { symbol });
        return { ok: true, message: `no open position on ${symbol} — SL/TP skipped` };
      }
      // If hedge-mode positionIdx fails, retry with one-way mode (positionIdx: 0)
      if (msg.includes('position idx') && msg.includes('not match position mode')) {
        logger.warn('ccxt: one-way mode detected, retrying with positionIdx 0', { symbol, error: msg });
        try { return await tryPositionIdx(0); } catch { /* fall through to direct API */ }
      }
      logger.warn('ccxt setTradingStop failed, trying direct API', { error: msg });
    }

    // Fallback: call Bybit v5 position/trading-stop API directly
    const tryDirectApi = async (positionIdx: number): Promise<{ ok: boolean; message: string }> => {
      let exchangeSymbol = this.toBybitSymbol(symbol);
      try { exchangeSymbol = this.exchange.market(symbol).id ?? exchangeSymbol; } catch { /* use fallback */ }
      const body: Record<string, unknown> = {
        category: 'linear',
        symbol: exchangeSymbol,
        side: side === 'BUY' ? 'Buy' : 'Sell',
        stopLoss: String(stopLossPrice),
        takeProfit: String(takeProfitPrice),
        tpslMode: 'Full',
        tpOrderType: 'Market',
        slOrderType: 'Market',
        positionIdx,
      };

      const json = await this.signedPost('/v5/position/trading-stop', body);
      if (json.retCode === 34040) {
        logger.info('SL/TP already set via direct API (not modified)', { symbol, stopLossPrice, takeProfitPrice });
        return { ok: true, message: `SL ${stopLossPrice} / TP ${takeProfitPrice} already set on ${symbol}` };
      }
      if (json.retCode === 10001 || String(json.retMsg ?? '').includes('zero position')) {
        logger.info('No open position — SL/TP skipped (direct API)', { symbol });
        return { ok: true, message: `no open position on ${symbol} — SL/TP skipped` };
      }
      if (json.retCode !== 0) {
        throw new Error(`API error [${json.retCode}]: ${json.retMsg || JSON.stringify(json)}`);
      }
      logger.info('SL/TP set via direct trading-stop API', { symbol, stopLossPrice, takeProfitPrice });
      return { ok: true, message: `SL ${stopLossPrice} / TP ${takeProfitPrice} set on ${symbol}` };
    };

    try {
      return await tryDirectApi(idx);
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('10001') || msg.includes('zero position')) {
        logger.info('No open position — SL/TP skipped (direct API retry)', { symbol });
        return { ok: true, message: `no open position on ${symbol} — SL/TP skipped` };
      }
      if (msg.includes('position idx') && msg.includes('not match position mode')) {
        logger.warn('direct API: one-way mode detected, retrying with positionIdx 0', { symbol, error: msg });
        try { return await tryDirectApi(0); } catch (e2) {
          const msg2 = (e2 as Error).message;
          if (msg2.includes('10001') || msg2.includes('zero position')) {
            logger.info('No open position — SL/TP skipped (both positionIdx)', { symbol });
            return { ok: true, message: `no open position on ${symbol} — SL/TP skipped` };
          }
          logger.error('setTradingStop failed (both methods, both positionIdx)', { error: msg2 });
          return { ok: false, message: msg2 };
        }
      }
      logger.error('setTradingStop failed (both methods)', { error: msg });
      return { ok: false, message: msg };
    }
  }

  /**
   * Scales OUT of an open position by closing a fraction of it via a reduce-only
   * market order. `fraction` is 0..1 of the current position size to close
   * (e.g. 0.4 closes 40%). Closing-only, so it can never increase exposure.
   * Returns the closed base quantity and notional for bookkeeping.
   */
  async scalePosition(
    symbol: string,
    side: 'BUY' | 'SELL',
    fraction: number,
  ): Promise<{ ok: boolean; message: string; closedQty: number }> {
    const bybitSymbol = this.toBybitSymbol(symbol);
    const closeSide = side === 'BUY' ? 'sell' : 'buy';
    try {
      const positions = await this.fetchOpenPositions();
      const pos = positions.find((p) => p.symbol === symbol);
      if (!pos) return { ok: false, message: `no open position on ${symbol}`, closedQty: 0 };
      const qty = pos.size * Math.max(0, Math.min(1, fraction));
      if (!(qty > 0)) return { ok: false, message: 'zero close quantity', closedQty: 0 };
      const order = await this.placeOrder(bybitSymbol, 'market', closeSide, qty, undefined, {
        reduceOnly: true,
        closeOnTrigger: true,
      });
      const filled = Number((order as { amount?: number }).amount ?? qty);
      logger.info('Position scaled out', { symbol, fraction, qty, orderId: (order as any).id });
      return {
        ok: true,
        message: `scaled out ${(fraction * 100).toFixed(0)}% of ${symbol}`,
        closedQty: filled,
      };
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('scalePosition failed', { symbol, error: msg });
      return { ok: false, message: msg, closedQty: 0 };
    }
  }

  /**
   * Scales INTO a position by adding a reduce-only=false market order of
   * `qty` base units (used by the smart-position scaling feature). The risk
   * manager must have already approved the added exposure before this is called.
   */
  async scaleInPosition(
    symbol: string,
    side: 'BUY' | 'SELL',
    qty: number,
  ): Promise<{ ok: boolean; message: string; filledQty: number }> {
    const bybitSymbol = this.toBybitSymbol(symbol);
    try {
      if (!(qty > 0)) return { ok: false, message: 'zero add quantity', filledQty: 0 };
      const order = await this.placeOrder(bybitSymbol, 'market', side, qty, undefined, {
        reduceOnly: false,
      });
      const filled = Number((order as { amount?: number }).amount ?? qty);
      logger.info('Position scaled in', { symbol, side, qty, orderId: (order as any).id });
      return { ok: true, message: `added ${qty} to ${symbol}`, filledQty: filled };
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('scaleInPosition failed', { symbol, error: msg });
      return { ok: false, message: msg, filledQty: 0 };
    }
  }
}
