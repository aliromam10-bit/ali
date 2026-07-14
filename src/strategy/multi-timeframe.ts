import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { toRawCandle } from '../data';
import { ema } from './indicators';
import { type TradingConfig } from '../config/trading';
import { type BybitConnector } from '../exchange';

export class MultiTimeframeConfirmationStrategy implements IStrategy {
  readonly name = 'multi_timeframe';
  private readonly connector: BybitConnector;
  private readonly config: TradingConfig;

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
      const [lowerCandles, middleCandles, higherCandles] = await Promise.all([
        this.connector.fetchOHLCV(symbol, tfConfig.lowerTimeframe, 100),
        this.connector.fetchOHLCV(symbol, tfConfig.middleTimeframe, 100),
        this.connector.fetchOHLCV(symbol, tfConfig.higherTimeframe, 100),
      ]);

      const toRaw = (ccxtCandles: number[][]) => ccxtCandles.map(toRawCandle);

      lowerData = { ...data, candles: toRaw(lowerCandles) };
      middleData = { ...data, candles: toRaw(middleCandles) };
      higherData = { ...data, candles: toRaw(higherCandles) };
    } catch {
      const last80 = data.candles.slice(-80);
      lowerData = { ...data, candles: last80 };
      middleData = { ...data, candles: last80 };
      higherData = { ...data, candles: last80 };
    }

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
      const signal = (t: number) => (t === 1 ? 'BUY' : 'SELL');
      const reason =
        lowerTrend === middleTrend && middleTrend === higherTrend
          ? `All timeframes aligned (${tfConfig.lowerTimeframe}/${tfConfig.middleTimeframe}/${tfConfig.higherTimeframe}: ${signal(lowerTrend)}/${signal(middleTrend)}/${signal(higherTrend)})`
          : `Timeframes mixed (${tfConfig.lowerTimeframe}:${signal(lowerTrend)}, ${tfConfig.middleTimeframe}:${signal(middleTrend)}, ${tfConfig.higherTimeframe}:${signal(higherTrend)})`;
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
      const signal = (t: number) => (t === 1 ? 'BUY' : 'SELL');
      const reason =
        lowerTrend === middleTrend && middleTrend === higherTrend
          ? `All timeframes aligned (${tfConfig.lowerTimeframe}/${tfConfig.middleTimeframe}/${tfConfig.higherTimeframe}: ${signal(lowerTrend)}/${signal(middleTrend)}/${signal(higherTrend)})`
          : `Timeframes mixed (${tfConfig.lowerTimeframe}:${signal(lowerTrend)}, ${tfConfig.middleTimeframe}:${signal(middleTrend)}, ${tfConfig.higherTimeframe}:${signal(higherTrend)})`;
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
