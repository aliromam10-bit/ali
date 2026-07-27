import { type BybitConnector } from '../exchange';
import { logger, toCanonicalSymbol, QUOTE } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface MarketInfo {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  volume24h: number;
  openInterest: number;
  fundingRate: number;
  price: number;
  priceChange24h: number;
  listed: boolean;
  active: boolean;
}

export interface ScannerConfig {
  refreshMarketsIntervalMs: number;
  scanIntervalMs: number;
  minVolume24h: number;
  minAgeHours: number;
  maxConcurrency: number;
}

export const defaultScannerConfig: ScannerConfig = {
  refreshMarketsIntervalMs: 60 * 60 * 1000,
  scanIntervalMs: 30_000,
  minVolume24h: 10_000,
  minAgeHours: 48,
  maxConcurrency: 5,
};

export class MarketScanner {
  private connector: BybitConnector;
  private config: ScannerConfig;
  private allSymbols: MarketInfo[] = [];
  private tradableSymbols: MarketInfo[] = [];
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private scanTimer: ReturnType<typeof setInterval> | null = null;
  private scanCallbacks: Array<(symbols: MarketInfo[]) => void> = [];
  private lastRefresh = 0;
  private feed: ReasoningFeed;
  private watchlistSymbols: string[];
  private allowedSymbols: string[];
  private readonly MIN_PRICE_USD = 0.01;

  constructor(
    connector: BybitConnector,
    config: ScannerConfig = defaultScannerConfig,
    watchlistSymbols: string[] = [],
    allowedSymbols: string[] = [],
  ) {
    this.connector = connector;
    this.config = config;
    this.watchlistSymbols = watchlistSymbols.map((s) => s.toUpperCase());
    this.allowedSymbols = allowedSymbols.length > 0
      ? allowedSymbols.map((s) => s.toUpperCase())
      : [];
    this.feed = ReasoningFeed.getInstance();
  }

  onScan(cb: (symbols: MarketInfo[]) => void): void {
    this.scanCallbacks.push(cb);
  }

  async start(): Promise<void> {
    await this.refreshMarkets();
    this.refreshTimer = setInterval(
      () => void this.refreshMarkets(),
      this.config.refreshMarketsIntervalMs,
    );
    this.scanTimer = setInterval(() => void this.runScan(), this.config.scanIntervalMs);
    logger.info('MarketScanner started', {
      refreshIntervalMs: this.config.refreshMarketsIntervalMs,
      scanIntervalMs: this.config.scanIntervalMs,
    });
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.scanTimer) clearInterval(this.scanTimer);
    this.refreshTimer = null;
    this.scanTimer = null;
    this.feed.push('SYSTEM', '🛑 MarketScanner stopped');
  }

  getTradableSymbols(): MarketInfo[] {
    return [...this.tradableSymbols];
  }

  getAllSymbols(): MarketInfo[] {
    return [...this.allSymbols];
  }

  isTradable(symbol: string): boolean {
    return this.tradableSymbols.some((m) => m.symbol === symbol);
  }

  private refreshing = false;
  private scanning = false;

  private async refreshMarkets(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const tickers = await this.connector.fetchTickers();
      const markets = await this.connector.fetchMarkets();

      const now = Date.now();
      const symbols: MarketInfo[] = [];

      for (const [symbol, market] of Object.entries(markets)) {
        const m = market as any;
        if (!m.active || m.quote !== QUOTE || m.linear !== true) continue;
        if (m.type !== 'swap' && m.type !== 'future') continue;

        const ticker = tickers[symbol] as any;
        if (!ticker) continue;

        const firstTrade = m.info?.launchTs ?? m.info?.listTime ?? 0;
        const ageHours = firstTrade > 0 ? (now - firstTrade) / (60 * 60 * 1000) : Infinity;

        symbols.push({
          symbol,
          baseAsset: m.base ?? '',
          quoteAsset: m.quote ?? '',
          volume24h: Number(ticker?.quoteVolume ?? 0),
          openInterest: Number(m.info?.openInterest ?? 0),
          fundingRate: Number(ticker?.fundingRate ?? 0),
          price: Number(ticker?.last ?? 0),
          priceChange24h: Number(ticker?.percentage ?? 0),
          listed: ageHours > this.config.minAgeHours,
          active: m.active !== false,
        });
      }

      this.allSymbols = symbols;
      this.tradableSymbols = symbols.filter(
        (m) =>
          m.active && m.listed && m.volume24h >= this.config.minVolume24h && m.quoteAsset === QUOTE,
      );

      // Restrict to user-configured watchlist when provided
      if (this.watchlistSymbols.length > 0) {
        const watchlistSet = new Set(this.watchlistSymbols.map(toCanonicalSymbol));
        this.tradableSymbols = this.tradableSymbols.filter((m) => watchlistSet.has(m.symbol));
        if (this.tradableSymbols.length === 0) {
          logger.warn('MarketScanner: watchlist set but no symbols matched exchange markets', {
            watchlist: this.watchlistSymbols,
          });
        }
      }

      // Exclude ultra-low-price coins that produce absurdly large position sizes
      // (e.g., 1000PEPE at $0.0029 → 3.3M units = 33k chunks, exceeding HARD_CHUNK_LIMIT).
      const excludedCount = this.tradableSymbols.length;
      this.tradableSymbols = this.tradableSymbols.filter((m) => {
        if (m.price < this.MIN_PRICE_USD) {
          logger.info('EXCLUDED LOW-PRICE SYMBOL', {
            symbol: m.symbol,
            price: m.price,
            reason: `price $${m.price} below minimum $${this.MIN_PRICE_USD}`,
          });
          return false;
        }
        return true;
      });
      const removedCount = excludedCount - this.tradableSymbols.length;
      if (removedCount > 0) {
        logger.info(`MarketScanner: excluded ${removedCount} low-price symbol(s)`, {
          threshold: this.MIN_PRICE_USD,
        });
      }

      // Hard whitelist: only allow symbols whose BASE ASSET is in the allowedSymbols list.
      // This prevents "unsigned terms" errors for symbols whose Bybit agreements haven't been accepted.
      // When empty, no whitelist restriction is applied.
      if (this.allowedSymbols.length > 0) {
        const allowedSet = new Set(this.allowedSymbols.map((s) => s.toUpperCase()));
        this.tradableSymbols = this.tradableSymbols.filter((m) => {
          const base = m.baseAsset.toUpperCase();
          if (!allowedSet.has(base)) {
            logger.info('BLOCKED BY WHITELIST', {
              symbol: m.symbol,
              baseAsset: base,
              reason: 'not in ALLOWED_SYMBOLS',
            });
            return false;
          }
          return true;
        });
      }

      this.tradableSymbols.sort((a, b) => b.volume24h - a.volume24h);

      this.lastRefresh = now;
      logger.info('MarketScanner: markets refreshed', {
        total: this.allSymbols.length,
        tradable: this.tradableSymbols.length,
        watchlistActive: this.watchlistSymbols.length > 0,
        whitelistActive: this.allowedSymbols.length > 0,
        whitelist: this.allowedSymbols.length > 0 ? this.allowedSymbols : undefined,
      });
      this.feed.push(
        'SYSTEM',
        `📡 MarketScanner: ${this.tradableSymbols.length}/${this.allSymbols.length} tradable ${QUOTE} perpetual symbols`,
      );
    } catch (err) {
      logger.error('MarketScanner: refresh failed', { error: (err as Error).message });
    } finally {
      this.refreshing = false;
    }
  }

  private async runScan(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const symbols = this.tradableSymbols.slice();
      if (symbols.length === 0) return;

      const updated: MarketInfo[] = [];
      const batches = this.chunk(symbols, this.config.maxConcurrency);

      for (const batch of batches) {
        const results = await Promise.allSettled(batch.map((m) => this.scanSymbol(m.symbol)));
        for (const r of results) {
          if (r.status === 'fulfilled' && r.value) updated.push(r.value);
        }
      }

      if (updated.length > 0) {
        const updatedMap = new Map(updated.map((m) => [m.symbol, m]));
        this.tradableSymbols = this.tradableSymbols.map((m) => updatedMap.get(m.symbol) ?? m);
      }

      for (const cb of this.scanCallbacks) {
        try {
          cb(this.tradableSymbols);
        } catch {}
      }
    } catch (err) {
      logger.error('MarketScanner: scan cycle error', { error: (err as Error).message });
    } finally {
      this.scanning = false;
    }
  }

  private async scanSymbol(symbol: string): Promise<MarketInfo | null> {
    try {
      const ticker = await this.connector.fetchTicker(symbol);
      if (!ticker) return null;
      const existing = this.tradableSymbols.find((m) => m.symbol === symbol);
      return {
        symbol,
        baseAsset: existing?.baseAsset ?? '',
        quoteAsset: QUOTE,
        volume24h: Number((ticker as any).quoteVolume ?? 0),
        openInterest: existing?.openInterest ?? 0,
        fundingRate: Number((ticker as any).fundingRate ?? 0),
        price: Number((ticker as any).last ?? 0),
        priceChange24h: Number((ticker as any).percentage ?? 0),
        listed: true,
        active: true,
      };
    } catch {
      return null;
    }
  }

  private chunk<T>(arr: T[], size: number): T[][] {
    const result: T[][] = [];
    for (let i = 0; i < arr.length; i += size) result.push(arr.slice(i, i + size));
    return result;
  }
}
