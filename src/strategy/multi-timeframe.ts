import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { toRawCandle } from '../data';
import { logger } from '../utils';
import { ema } from './indicators';
import { type TradingConfig } from '../config/trading';
import { type BybitConnector } from '../exchange';

export class MultiTimeframeConfirmationStrategy implements IStrategy {
  readonly name = 'multi_timeframe';
  private readonly connector: BybitConnector;
  private readonly config: TradingConfig;
  private cache: {
    at: number;
    lower: number[][];
    middle: number[][];
    higher: number[][];
  } | null = null;
  private static readonly CACHE_TTL_MS = 30_000;

  constructor(connector: BybitConnector, config: TradingConfig) {
    this.connector = connector;
    this.config = config;
  }

  async evaluate(symbol: string, data: SanitizedData): Promise<TradeSignal | null> {
    if (!this.config.multiTimeframe.enabled) return null;

    const tfConfig = this.config.multiTimeframe;
    let lowerData = data;
    let middleData = data;
    let higherData = data;

    try {
      let lowerCandles: number[][];
      let middleCandles: number[][];
      let higherCandles: number[][];

      const fresh =
        this.cache && Date.now() - this.cache.at < MultiTimeframeConfirmationStrategy.CACHE_TTL_MS;

      if (fresh && this.cache) {
        lowerCandles = this.cache.lower;
        middleCandles = this.cache.middle;
        higherCandles = this.cache.higher;
      } else {
        [lowerCandles, middleCandles, higherCandles] = await Promise.all([
          this.connector.fetchOHLCV(symbol, tfConfig.lowerTimeframe, 100),
          this.connector.fetchOHLCV(symbol, tfConfig.middleTimeframe, 100),
          this.connector.fetchOHLCV(symbol, tfConfig.higherTimeframe, 100),
        ]);
        this.cache = {
          at: Date.now(),
          lower: lowerCandles,
          middle: middleCandles,
          higher: higherCandles,
        };
      }

      const toRaw = (ccxtCandles: number[][]) => ccxtCandles.map(toRawCandle);

      lowerData = { ...data, candles: toRaw(lowerCandles) };
      middleData = { ...data, candles: toRaw(middleCandles) };
      higherData = { ...data, candles: toRaw(higherCandles) };
    } catch {
      logger.warn('Multi-timeframe data fetch failed, skipping signal this cycle', { symbol });
      return null;
    }

    if (
      lowerData.candles.length === 0 ||
      middleData.candles.length === 0 ||
      higherData.candles.length === 0
    ) {
      logger.warn('Multi-timeframe missing candle data, skipping signal', { symbol });
      return null;
    }

    const signal = (t: number) => (t === 1 ? 'BUY' : 'SELL');

    const lowerCloses = lowerData.candles.map((c) => c.close);
    const middleCloses = middleData.candles.map((c) => c.close);
    const higherCloses = higherData.candles.map((c) => c.close);

    const lowerEma = ema(lowerCloses, 21);
    const middleEma = ema(middleCloses, 21);
    const higherEma = ema(higherCloses, 21);

    const lowerPrice = lowerCloses[lowerCloses.length - 1];
    const middlePrice = middleCloses[middleCloses.length - 1];
    const higherPrice = higherCloses[higherCloses.length - 1];

    const lowerTrend = lowerPrice > (lowerEma[lowerEma.length - 1] ?? lowerPrice) ? 1 : -1;
    const middleTrend = middlePrice > (middleEma[middleEma.length - 1] ?? middlePrice) ? 1 : -1;
    const higherTrend = higherPrice > (higherEma[higherEma.length - 1] ?? higherPrice) ? 1 : -1;

    const sum = lowerTrend + middleTrend + higherTrend;

    if (sum >= 2) {
      const reason = `All timeframes aligned (${tfConfig.lowerTimeframe}/${tfConfig.middleTimeframe}/${tfConfig.higherTimeframe}: ${signal(lowerTrend)}/${signal(middleTrend)}/${signal(higherTrend)})`;
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: sum / 3,
        metadata: { lowerTrend, middleTrend, higherTrend, alignment: 'bullish' },
        reason,
      };
    }
    if (sum <= -2) {
      const reason = `All timeframes aligned (${tfConfig.lowerTimeframe}/${tfConfig.middleTimeframe}/${tfConfig.higherTimeframe}: ${signal(lowerTrend)}/${signal(middleTrend)}/${signal(higherTrend)})`;
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.abs(sum) / 3,
        metadata: { lowerTrend, middleTrend, higherTrend, alignment: 'bearish' },
        reason,
      };
    }

    return null;
  }
}
