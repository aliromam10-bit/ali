import { logger } from '../utils';
import { type ExchangeFlowMetrics, SYMBOL_TO_COINGECKO_ID } from './types';

const COINGECKO_BASE = 'https://api.coingecko.com/api/v3';

interface CoinGeckoResponse {
  tickers: CoinGeckoTicker[];
}

interface CoinGeckoTicker {
  market: { name: string };
  volume: number;
  trade_url: string;
}

export async function fetchExchangeFlowMetrics(symbol: string): Promise<ExchangeFlowMetrics | null> {
  const coinId = SYMBOL_TO_COINGECKO_ID[symbol];
  if (!coinId) {
    logger.debug('No CoinGecko ID for symbol', { symbol });
    return null;
  }

  try {
    const url = `${COINGECKO_BASE}/coins/${coinId}/tickers?page=1&order=volume_desc`;
    const response = await fetch(url);

    if (!response.ok) {
      if (response.status === 429) {
        logger.debug('CoinGecko rate limited', { coinId });
      } else {
        logger.warn('CoinGecko API error', { status: response.status, coinId });
      }
      return null;
    }

    const data = (await response.json()) as CoinGeckoResponse;
    const tickers = data.tickers ?? [];

    const totalVolume24h = tickers.reduce((sum, t) => sum + (t.volume ?? 0), 0);
    const bybitTicker = tickers.find((t) => t.market.name.toLowerCase() === 'bybit');
    const bybitVolume = bybitTicker?.volume ?? 0;

    const exchangeVolumeChange24h = totalVolume24h > 0
      ? ((bybitVolume / totalVolume24h) * 100)
      : 0;

    logger.debug('CoinGecko: exchange flow metrics', {
      symbol,
      totalVolume24h,
      bybitVolume,
      bybitShare: exchangeVolumeChange24h.toFixed(1) + '%',
    });

    return {
      symbol,
      totalVolume24h,
      exchangeVolumeChange24h,
      timestamp: Date.now(),
    };
  } catch (err) {
    logger.warn('CoinGecko fetch failed', {
      symbol,
      error: (err as Error).message,
    });
    return null;
  }
}
