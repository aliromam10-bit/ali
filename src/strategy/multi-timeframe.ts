import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { ema } from './indicators';
import { type TradingConfig } from '../config/trading';
import { type BybitConnector } from '../exchange';

function resampleCandles(
  candles: SanitizedData['candles'],
  targetCount: number,
): SanitizedData['candles'] {
  if (candles.length <= targetCount || targetCount <= 0) return candles;
  const step = Math.max(1, Math.floor(candles.length / targetCount));
  const result: SanitizedData['candles'] = [];
  for (let i = candles.length - targetCount; i < candles.length; i += step) {
    const group = candles.slice(Math.max(0, i - step + 1), i + 1);
    if (group.length === 0) continue;
    result.push({
      timestamp: group[group.length - 1].timestamp,
      open: group[0].open,
      high: Math.max(...group.map((c) => c.high)),
      low: Math.min(...group.map((c) => c.low)),
      close: group[group.length - 1].close,
      volume: group.reduce((s, c) => s + c.volume, 0),
    });
  }
  return result;
}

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

      const toRaw = (ccxtCandles: number[][]) =>
        ccxtCandles.map((c) => ({
          timestamp: c[0],
          open: c[1],
          high: c[2],
          low: c[3],
          close: c[4],
          volume: c[5],
        }));

      lowerData = { ...data, candles: toRaw(lowerCandles) };
      middleData = { ...data, candles: toRaw(middleCandles) };
      higherData = { ...data, candles: toRaw(higherCandles) };
    } catch {
      const resampled = resampleCandles(data.candles, 80);
      lowerData = { ...data, candles: resampled };
      middleData = { ...data, candles: resampled };
      higherData = { ...data, candles: resampled };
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

    const tfToSignal = (t: number) => (t === 1 ? 'BUY' : 'SELL');
    const lowerSignal = tfToSignal(lowerTrend);
    const middleSignal = tfToSignal(middleTrend);
    const higherSignal = tfToSignal(higherTrend);
    const allAligned = lowerTrend === middleTrend && middleTrend === higherTrend;

    if (sum >= 2) {
      return {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: sum / 3,
        metadata: { lowerTrend, middleTrend, higherTrend, alignment: 'bullish' },
        reason: allAligned
          ? `All timeframes aligned (${tfConfig.lowerTimeframe}/${tfConfig.middleTimeframe}/${tfConfig.higherTimeframe}: ${lowerSignal}/${middleSignal}/${higherSignal})`
          : `Timeframes mixed (${tfConfig.lowerTimeframe}:${lowerSignal}, ${tfConfig.middleTimeframe}:${middleSignal}, ${tfConfig.higherTimeframe}:${higherSignal})`,
      };
    }
    if (sum <= -2) {
      return {
        type: 'SELL',
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: Math.abs(sum) / 3,
        metadata: { lowerTrend, middleTrend, higherTrend, alignment: 'bearish' },
        reason: allAligned
          ? `All timeframes aligned (${tfConfig.lowerTimeframe}/${tfConfig.middleTimeframe}/${tfConfig.higherTimeframe}: ${lowerSignal}/${middleSignal}/${higherSignal})`
          : `Timeframes mixed (${tfConfig.lowerTimeframe}:${lowerSignal}, ${tfConfig.middleTimeframe}:${middleSignal}, ${tfConfig.higherTimeframe}:${higherSignal})`,
      };
    }

    return null;
  }
}
