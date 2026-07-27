import { logger } from '../utils';
import { type WhaleTransaction, type ExchangeFlowMetrics, type OnChainAssessment, ONCHAIN_CACHE_TTL_MS } from './types';
import { getWalletsForSymbol, KNOWN_EXCHANGE_DEPOSIT_WALLETS } from './wallets';
import { fetchWhaleTransactions } from './etherscan';
import { fetchExchangeFlowMetrics } from './coingecko';
import { TtlCache } from './cache';

const ONCHAIN_POLL_INTERVAL_MS = 60_000;
const WHALE_LOOKBACK_HOURS = 24;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class OnChainScanner {
  private static instance: OnChainScanner;

  static getInstance(): OnChainScanner {
    if (!this.instance) {
      this.instance = new OnChainScanner();
    }
    return this.instance;
  }

  private assessmentCache = new TtlCache<OnChainAssessment>(ONCHAIN_CACHE_TTL_MS);
  private whaleCache = new TtlCache<WhaleTransaction[]>(ONCHAIN_CACHE_TTL_MS);
  private exchangeCache = new TtlCache<ExchangeFlowMetrics | null>(ONCHAIN_CACHE_TTL_MS);
  private timer: ReturnType<typeof setInterval> | null = null;
  private tradableSymbols: string[] = [];

  private constructor() {}

  start(symbols: string[]): void {
    this.tradableSymbols = symbols;
    logger.info('OnChainScanner started', { symbols: symbols.length, intervalMs: ONCHAIN_POLL_INTERVAL_MS });
    this.poll();
    this.timer = setInterval(() => this.poll(), ONCHAIN_POLL_INTERVAL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    logger.info('OnChainScanner stopped');
  }

  updateSymbols(symbols: string[]): void {
    this.tradableSymbols = symbols;
  }

  getAssessment(symbol: string): OnChainAssessment {
    const cached = this.assessmentCache.get(symbol);
    if (cached) return cached;

    return {
      symbol,
      timestamp: Date.now(),
      riskScore: 0,
      pass: true,
      reasons: [],
    };
  }

  private async poll(): Promise<void> {
    logger.info('OnChainScanner: poll cycle starting', { symbols: this.tradableSymbols.length });
    for (const symbol of this.tradableSymbols) {
      try {
        const wallets = getWalletsForSymbol(symbol);
        const whaleTxs: WhaleTransaction[] = [];

        for (const wallet of wallets) {
          const cacheKey = `whale:${wallet.address.toLowerCase()}`;
          let txs = this.whaleCache.get(cacheKey);
          if (!txs) {
            txs = await fetchWhaleTransactions(wallet, WHALE_LOOKBACK_HOURS);
            this.whaleCache.set(cacheKey, txs);
          }
          whaleTxs.push(...txs);
        }

        const exchangeCacheKey = `exchange:${symbol}`;
        let exchangeFlow = this.exchangeCache.get(exchangeCacheKey);
        if (exchangeFlow === undefined) {
          exchangeFlow = await fetchExchangeFlowMetrics(symbol);
          this.exchangeCache.set(exchangeCacheKey, exchangeFlow);
        }

        const assessment = this.computeRiskScore(symbol, whaleTxs, exchangeFlow);
        this.assessmentCache.set(symbol, assessment);

        if (!assessment.pass) {
          logger.info('ON-CHAIN: blocking trade', {
            symbol,
            riskScore: assessment.riskScore,
            reasons: assessment.reasons,
          });
        }
      } catch (err) {
        logger.debug('OnChainScanner poll error', {
          symbol,
          error: (err as Error).message,
        });
      }

      await sleep(500);
    }
    logger.info('OnChainScanner: poll cycle complete');
  }

  private computeRiskScore(
    symbol: string,
    whaleTxs: WhaleTransaction[],
    exchangeFlow: ExchangeFlowMetrics | null,
  ): OnChainAssessment {
    const reasons: string[] = [];
    let riskScore = 0;

    const recentWhaleTxs = whaleTxs.filter((tx) => Date.now() - tx.timestamp < 3600_000);

    if (recentWhaleTxs.length > 0) {
      const totalWhaleValue = recentWhaleTxs.reduce((sum, tx) => sum + tx.usdValue, 0);

      if (totalWhaleValue > 1_000_000) {
        riskScore += 60;
        reasons.push(`Whale activity $${(totalWhaleValue / 1_000_000).toFixed(1)}M last hour`);
      } else if (totalWhaleValue > 500_000) {
        riskScore += 40;
        reasons.push(`Whale activity $${(totalWhaleValue / 1_000).toFixed(0)}K last hour`);
      } else if (totalWhaleValue > 100_000) {
        riskScore += 20;
        reasons.push(`Whale activity $${(totalWhaleValue / 1_000).toFixed(0)}K last hour`);
      }

      const exchangeAddresses = KNOWN_EXCHANGE_DEPOSIT_WALLETS.map((w) => w.address.toLowerCase());
      const toExchange = recentWhaleTxs.filter((tx) =>
        exchangeAddresses.includes(tx.to.toLowerCase()),
      );
      const fromExchange = recentWhaleTxs.filter((tx) =>
        exchangeAddresses.includes(tx.from.toLowerCase()),
      );

      if (toExchange.length > 0) {
        const totalInflow = toExchange.reduce((s, tx) => s + tx.usdValue, 0);
        riskScore += 25;
        reasons.push(`${toExchange.length} whale→exchange tx ($${(totalInflow / 1_000).toFixed(0)}K inflow)`);
      }

      if (fromExchange.length > 0) {
        reasons.push(`${fromExchange.length} exchange→whale tx (accumulation, no penalty)`);
      }

      if (totalWhaleValue > 100_000 && toExchange.length > 0) {
        riskScore += 10;
        reasons.push(`Whale+exchange compounding penalty`);
      }
    }

    if (exchangeFlow && exchangeFlow.exchangeVolumeChange24h > 75) {
      riskScore += 10;
      reasons.push(`Bybit ${exchangeFlow.exchangeVolumeChange24h.toFixed(0)}% of global vol`);
    }

    return {
      symbol,
      timestamp: Date.now(),
      riskScore,
      pass: riskScore < 50,
      reasons,
    };
  }
}
