import Parser from 'rss-parser';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface MarketSentiment {
  source: string;
  score: number;
  label: string;
  timestamp: number;
}

export interface NewsHeadline {
  title: string;
  url: string;
  source: string;
  positiveVotes: number;
  negativeVotes: number;
  publishedAt: string;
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
  headlines: NewsHeadline[];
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
    this.rssParser = new Parser();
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
      const [fgi, sentiments, cgData, oiData] = await Promise.all([
        this.fetchFearGreedIndex(),
        this.fetchSentiments(),
        this.fetchCoinGeckoData(),
        this.fetchBybitOpenInterest(),
      ]);

      this.cache = {
        fearGreedIndex: fgi.index,
        fearGreedLabel: fgi.label,
        trendingCoins: cgData.trending,
        topGainers: cgData.gainers,
        topLosers: cgData.losers,
        marketSentiments: sentiments,
        newsSentiment: this.computeAggregateSentiment(sentiments),
        headlines: this.headlines,
        fundingRates: {},
        openInterest: oiData.openInterest,
        longShortRatios: oiData.longShortRatios,
        timestamp: Date.now(),
      };

      this.feed.push(
        'SYSTEM',
        `📊 MarketIntelligence: Fear & Greed ${fgi.label} (${fgi.index}), ${sentiments.length} sentiment sources, ${cgData.trending.length} trending, ${cgData.gainers.length} gainers, ${cgData.losers.length} losers, ${Object.keys(oiData.openInterest).length} OI symbols`,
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

  private headlines: NewsHeadline[] = [];
  private rssParser: Parser;

  private async fetchSentiments(): Promise<MarketSentiment[]> {
    const sentiments: MarketSentiment[] = [];
    const now = Date.now();
    this.headlines = [];

    try {
      const feeds = await Promise.allSettled([
        this.fetchRssFeed('https://www.coindesk.com/arc/outboundfeeds/rss/', 'CoinDesk'),
        this.fetchRssFeed('https://cointelegraph.com/rss', 'CoinTelegraph'),
      ]);

      for (const result of feeds) {
        if (result.status === 'fulfilled') {
          this.headlines.push(...result.value);
        }
      }

      this.headlines.sort(
        (a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
      );

      if (this.headlines.length > 0) {
        sentiments.push({
          source: 'RSS News',
          score: 50,
          label: 'Neutral',
          timestamp: now,
        });
      }
    } catch (err) {
      logger.warn('fetchSentiments failed', { error: (err as Error).message });
    }

    return sentiments;
  }

  private async fetchRssFeed(url: string, sourceName: string): Promise<NewsHeadline[]> {
    const items: NewsHeadline[] = [];
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);

      if (!res.ok) {
        logger.warn(`RSS feed ${sourceName} returned ${res.status}`);
        return items;
      }

      const xml = await res.text();
      const feed = await this.rssParser.parseString(xml);
      const feedItems = feed.items ?? [];

      for (const item of feedItems.slice(0, 8)) {
        const title = item.title || '';
        const link = item.link || '';
        const pubDate = item.pubDate || item.isoDate || '';
        if (title && link) {
          items.push({
            title,
            url: link,
            source: sourceName,
            positiveVotes: 0,
            negativeVotes: 0,
            publishedAt: pubDate,
          });
        }
      }
    } catch (err) {
      logger.warn(`RSS feed ${sourceName} failed`, { error: (err as Error).message });
    }
    return items;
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

  private async fetchBybitOpenInterest(): Promise<{
    openInterest: Record<string, number>;
    longShortRatios: Record<string, number>;
  }> {
    const result: {
      openInterest: Record<string, number>;
      longShortRatios: Record<string, number>;
    } = {
      openInterest: {},
      longShortRatios: {},
    };
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const res = await fetch('https://api.bybit.com/v5/market/tickers?category=linear', {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const data = (await res.json()) as any;
        const tickers = data?.result?.list ?? [];
        for (const t of tickers) {
          const symbol = t.symbol || '';
          const oi = parseFloat(t.openInterest);
          if (symbol && !isNaN(oi) && oi > 0) {
            result.openInterest[symbol] = oi;
          }
        }
      }
    } catch (err) {
      logger.warn('fetchBybitOpenInterest failed', { error: (err as Error).message });
    }
    return result;
  }
}
