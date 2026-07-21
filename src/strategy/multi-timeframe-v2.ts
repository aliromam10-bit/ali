import { type IStrategy, type TradeSignal } from './types';
import { type SanitizedData } from '../data/types';
import { logger } from '../utils';
import { ema } from './indicators';
import { type TradingConfig } from '../config/trading';
import { type BybitConnector } from '../exchange';

export type TimeframeTrend = 1 | -1 | 0;

export interface TimeframeConfirmation {
  timeframe: string;
  trend: TimeframeTrend;
  alignment: number; // 0..1
  emaFast: number;
  emaSlow: number;
  price: number;
}

/**
 * Multi-timeframe trend confirmation across 1m / 5m / 15m / 1h (configurable).
 *
 * Each timeframe is scored for its trend via a fast/slow EMA cross plus price
 * position. A directional signal is emitted only when at least
 * `minAgreement` timeframes agree AND the weighted alignment clears the
 * confidence bar — so a 1m scalp flicker cannot override a 1h trend. This
 * replaces the weaker 3-timeframe EMA-only heuristic with a tiered, scored
 * confirmation while remaining fully backward compatible (same config keys).
 */
export class MultiTimeframeV2Strategy implements IStrategy {
  readonly name = 'multi_timeframe_v2';
  private readonly connector: BybitConnector;
  private readonly config: TradingConfig;
  private cache: {
    at: number;
    data: Map<string, number[][]>;
  } | null = null;
  private static readonly CACHE_TTL_MS = 20_000;

  constructor(connector: BybitConnector, config: TradingConfig) {
    this.connector = connector;
    this.config = config;
  }

  async evaluate(symbol: string, data: SanitizedData): Promise<TradeSignal | null> {
    if (!this.config.multiTimeframe.enabled) return null;

    const tf = this.config.multiTimeframe;
    const timeframes = [
      tf.ultraShortTimeframe,
      tf.shortTimeframe,
      tf.lowerTimeframe,
      tf.middleTimeframe,
    ];

    let candlesByTf: Map<string, number[][]>;
    try {
      const fresh =
        this.cache && Date.now() - this.cache.at < MultiTimeframeV2Strategy.CACHE_TTL_MS;
      if (fresh && this.cache) {
        candlesByTf = this.cache.data;
      } else {
        const dataModuleCandles =
          data.candles.length > 0
            ? data.candles.map(
                (c) => [c.timestamp, c.open, c.high, c.low, c.close, c.volume] as number[],
              )
            : null;
        const timeframesToFetch = dataModuleCandles
          ? [tf.shortTimeframe, tf.lowerTimeframe, tf.middleTimeframe]
          : timeframes;
        const fetched = await Promise.all(
          timeframesToFetch.map((t) => this.connector.fetchOHLCV(symbol, t, 100)),
        );
        candlesByTf = new Map(timeframesToFetch.map((t, i) => [t, fetched[i]]));
        if (dataModuleCandles) {
          candlesByTf.set(tf.ultraShortTimeframe, dataModuleCandles);
        }
        this.cache = { at: Date.now(), data: candlesByTf };
      }
    } catch {
      logger.warn('Multi-timeframe fetch failed, skipping signal this cycle', { symbol });
      return null;
    }

    const confirmations: TimeframeConfirmation[] = [];
    for (const t of timeframes) {
      const raw = candlesByTf.get(t);
      if (!raw || raw.length < 25) continue;
      const closes = raw.map((c) => c[4]);
      const fast = ema(closes, 9);
      const slow = ema(closes, 21);
      if (fast.length === 0 || slow.length === 0) continue;
      const ef = fast[fast.length - 1];
      const es = slow[slow.length - 1];
      const price = closes[closes.length - 1];
      let trend: TimeframeTrend = 0;
      let alignment = 0;
      if (price > ef && ef > es) {
        trend = 1;
        alignment = Math.min(1, 0.5 + (price - ef) / (es > 0 ? es : 1) / 2);
      } else if (price < ef && ef < es) {
        trend = -1;
        alignment = Math.min(1, 0.5 + (ef - price) / (es > 0 ? es : 1) / 2);
      }
      confirmations.push({ timeframe: t, trend, alignment, emaFast: ef, emaSlow: es, price });
    }

    if (confirmations.length === 0) return null;

    const bull = confirmations.filter((c) => c.trend === 1);
    const bear = confirmations.filter((c) => c.trend === -1);
    const bullAlign = bull.reduce((s, c) => s + c.alignment, 0) / Math.max(1, confirmations.length);
    const bearAlign = bear.reduce((s, c) => s + c.alignment, 0) / Math.max(1, confirmations.length);

    const minAgreement = Math.max(1, Math.min(4, tf.minAgreement));
    const biasBull = bull.length >= bear.length && bull.length >= minAgreement;
    const biasBear = bear.length > bull.length && bear.length >= minAgreement;

    if (!biasBull && !biasBear) return null;

    const alignment = biasBull ? bullAlign : bearAlign;
    const agreeCount = biasBull ? bull.length : bear.length;
    const confidence = +Math.min(
      1,
      alignment * 0.7 + (agreeCount / confirmations.length) * 0.3,
    ).toFixed(4);

    if (confidence < 0.5) return null;

    const type = biasBull ? 'BUY' : 'SELL';
    const detail = confirmations
      .map((c) => `${c.timeframe}:${c.trend === 1 ? '↑' : c.trend === -1 ? '↓' : '→'}`)
      .join(' ');

    return {
      type,
      symbol,
      timestamp: Date.now(),
      strategy: this.name,
      confidence,
      metadata: {
        confirmations: agreeCount,
        totalTimeframes: confirmations.length,
        alignment,
        agreement: detail,
        bull: biasBull,
      },
      reason: `Multi-timeframe (${tf.ultraShortTimeframe}/${tf.shortTimeframe}/${tf.lowerTimeframe}/${tf.middleTimeframe}) aligned ${type} — ${detail}`,
    };
  }
}
