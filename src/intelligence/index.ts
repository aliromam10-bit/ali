import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface MarketSentiment {
  source: string;
  score: number;
  label: string;
  timestamp: number;
}

export interface TrendingCoin {
  symbol: string;
  name: string;
  rank: number;
  score: number;
}

export interface IntelligenceData {
  fearGreedIndex: number;
  fearGreedLabel: string;
  trendingCoins: TrendingCoin[];
  topGainers: TrendingCoin[];
  topLosers: TrendingCoin[];
  marketSentiments: MarketSentiment[];
  newsSentiment: number;
  fundingRates: Record<string, number>;
  openInterest: Record<string, number>;
  longShortRatios: Record<string, number>;
  timestamp: number;
}

export class MarketIntelligence {
  private feed: ReasoningFeed;
  private cache: IntelligenceData | null = null;
  private refreshIntervalMs: number;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(refreshIntervalMs = 5 * 60 * 1000) {
    this.feed = ReasoningFeed.getInstance();
    this.refreshIntervalMs = refreshIntervalMs;
  }

  async start(): Promise<void> {
    await this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(), this.refreshIntervalMs);
    logger.info('MarketIntelligence started', { refreshIntervalMs: this.refreshIntervalMs });
  }

  stop(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
  }

  getData(): IntelligenceData | null {
    return this.cache;
  }

  private async refresh(): Promise<void> {
    try {
      const [fgi, sentiments, cgData] = await Promise.all([
        this.fetchFearGreedIndex(),
        this.fetchSentiments(),
        this.fetchCoinGeckoData(),
      ]);

      this.cache = {
        fearGreedIndex: fgi.index,
        fearGreedLabel: fgi.label,
        trendingCoins: cgData.trending,
        topGainers: cgData.gainers,
        topLosers: cgData.losers,
        marketSentiments: sentiments,
        newsSentiment: this.computeAggregateSentiment(sentiments),
        fundingRates: {},
        openInterest: {},
        longShortRatios: {},
        timestamp: Date.now(),
      };

      this.feed.push(
        'SYSTEM',
        `📊 MarketIntelligence: Fear & Greed ${fgi.label} (${fgi.index}), ${sentiments.length} sentiment sources, ${cgData.trending.length} trending, ${cgData.gainers.length} gainers, ${cgData.losers.length} losers`,
      );
    } catch (err) {
      logger.error('MarketIntelligence refresh failed', { error: (err as Error).message });
    }
  }

  private async fetchFearGreedIndex(): Promise<{ index: number; label: string }> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      const res = await fetch('https://api.alternative.me/fng/?limit=1&format=json', {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const data = (await res.json()) as any;
        const item = data?.data?.[0];
        if (item) {
          const idx = parseInt(item.value) ?? 50;
          const label = item.value_classification || 'Neutral';
          return { index: idx, label };
        }
      }
    } catch (err) {
      logger.warn('fetchFearGreedIndex failed', { error: (err as Error).message });
    }
    return { index: 50, label: 'Neutral' };
  }

  private async fetchSentiments(): Promise<MarketSentiment[]> {
    const sentiments: MarketSentiment[] = [];
    const now = Date.now();

    try {
      const token = process.env.CRYPTONEURAL_API_TOKEN || process.env.CRYPTOPANIC_API_TOKEN || '';
      if (token) {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(
          `https://cryptopanic.com/api/v1/posts/?auth_token=${token}&kind=news&limit=5`,
          { signal: controller.signal },
        );
        clearTimeout(timeout);
        if (res.ok) {
          const data = (await res.json()) as any;
          const results = data?.results ?? [];
          const positive = results.filter(
            (r: any) => (r.votes?.positive ?? 0) > (r.votes?.negative ?? 0),
          ).length;
          const total = results.length || 1;
          sentiments.push({
            source: 'CryptoPanic',
            score: (positive / total) * 100,
            label: positive > total / 2 ? 'Bullish' : 'Bearish',
            timestamp: now,
          });
        }
      }
    } catch (err) {
      logger.warn('fetchSentiments failed', { error: (err as Error).message });
    }

    return sentiments;
  }

  private async fetchCoinGeckoData(): Promise<{
    trending: TrendingCoin[];
    gainers: TrendingCoin[];
    losers: TrendingCoin[];
  }> {
    const result: { trending: TrendingCoin[]; gainers: TrendingCoin[]; losers: TrendingCoin[] } = {
      trending: [],
      gainers: [],
      losers: [],
    };
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch('https://api.coingecko.com/api/v3/search/trending', {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const data: any = await res.json();
        const coins = data?.coins ?? [];
        result.trending = coins.slice(0, 10).map((c: any) => ({
          symbol: (c.item?.symbol || '').toUpperCase(),
          name: c.item?.name || '',
          rank: c.item?.market_cap_rank || 0,
          score: c.item?.score || 0,
        }));
      }
    } catch (err) {
      logger.warn('fetchCoinGeckoData trending failed', { error: (err as Error).message });
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(
        'https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=volume_desc&per_page=50&page=1&sparkline=false',
        { signal: controller.signal },
      );
      clearTimeout(timeout);
      if (res.ok) {
        const data: any = await res.json();
        const sorted = [...data].sort(
          (a: any, b: any) => b.price_change_percentage_24h - a.price_change_percentage_24h,
        );
        result.gainers = sorted.slice(0, 5).map((c: any) => ({
          symbol: c.symbol.toUpperCase(),
          name: c.name,
          rank: c.market_cap_rank || 0,
          score: c.price_change_percentage_24h || 0,
        }));
        result.losers = sorted
          .slice(-5)
          .reverse()
          .map((c: any) => ({
            symbol: c.symbol.toUpperCase(),
            name: c.name,
            rank: c.market_cap_rank || 0,
            score: c.price_change_percentage_24h || 0,
          }));
      }
    } catch (err) {
      logger.warn('fetchCoinGeckoData markets failed', { error: (err as Error).message });
    }

    return result;
  }

  private computeAggregateSentiment(sentiments: MarketSentiment[]): number {
    if (sentiments.length === 0) return 50;
    return sentiments.reduce((sum, s) => sum + s.score, 0) / sentiments.length;
  }
}
