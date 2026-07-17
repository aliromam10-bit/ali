import { type RawCandle } from '../data/types';
import { ema, rsi, macd, adx, atr, bollinger, roc } from '../strategy/indicators';
import { supertrend } from './supertrend';
import { ichimoku } from './ichimoku';
import { volumeProfile } from './volume-profile';
import { computeMarketProfile } from './market-profile';
import { computeOrderFlow } from './order-flow';
import { detectFairValueGaps, scoreOrderBlocks } from './smc-analytics';
import { detectLiquidity } from './liquidity';
import { clamp, computeVwap } from '../utils';

export interface AdvancedAnalysis {
  ema20: number | null;
  ema50: number | null;
  ema100: number | null;
  ema200: number | null;
  rsi: number | null;
  macd: { value: number | null; signal: number | null; histogram: number | null };
  adx: number | null;
  atr: number | null;
  vwap: number | null;
  superTrend: { trend: 'up' | 'down' | 'none'; value: number };
  bollingerBands: { upper: number | null; middle: number | null; lower: number | null };
  bollingerWidth: number | null;
  ichimoku: {
    tenkanSen: number | null;
    kijunSen: number | null;
    senkouSpanA: number | null;
    senkouSpanB: number | null;
    cloudBullish: boolean;
    tkCrossBullish: boolean;
  };
  volumeProfile: {
    pocPrice: number | null;
    vah: number | null;
    val: number | null;
    imbalance: string;
  };
  /** Detailed market profile (POC/VAH/VAL built from the price histogram). */
  marketProfile: {
    pocPrice: number | null;
    vah: number | null;
    val: number | null;
    valueAreaFraction: number;
    totalVolume: number;
  } | null;
  /** Order-flow analytics: CVD, delta, volume imbalance. */
  orderFlow: {
    cvd: number;
    netDelta: number;
    cvdTrend: number;
    imbalance: number;
    diverging: boolean;
  } | null;
  /** Unmitigated fair value gaps detected in the window. */
  fvg: {
    bullish: number;
    bearish: number;
    unmitigated: number;
    topBullGap: number | null;
    topBearGap: number | null;
  };
  /** Liquidity map: resting levels, recent sweeps / stop-hunts, and bias. */
  liquidity: {
    supports: number[];
    resistances: number[];
    /** True when a recent adverse stop-hunt sweep was detected in this window. */
    stopHunt: boolean;
    /** 1 = bullish liquidity bias, -1 = bearish, 0 = none. */
    bias: number;
  };
  /** Top order blocks ranked by confluence score (highest first). */
  orderBlocks: Array<{
    direction: 'bull' | 'bear';
    level: number;
    score: number;
  }>;
  support: number | null;
  resistance: number | null;
  volatility: number;
  momentum: number;
  trendStrength: number;
  trendDirection: string;
  marketRegime: string;
  confidence: number;
}

export function runAdvancedAnalysis(candles: RawCandle[]): AdvancedAnalysis {
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const volumes = candles.map((c) => c.volume);

  const enough = (n: number) => closes.length >= n;

  const ema20_: number | null = enough(20) ? (last(ema(closes, 20)) ?? null) : null;
  const ema50_: number | null = enough(50) ? (last(ema(closes, 50)) ?? null) : null;
  const ema100_: number | null = enough(100) ? (last(ema(closes, 100)) ?? null) : null;
  const ema200_: number | null = enough(200) ? (last(ema(closes, 200)) ?? null) : null;

  const rsiVal: number | null = enough(20) ? (last(rsi(closes, 14)) ?? null) : null;
  const atrVal: number | null = enough(20) ? (last(atr(highs, lows, closes, 14)) ?? null) : null;
  const adxVal: number | null = enough(30) ? (last(adx(highs, lows, closes, 14)) ?? null) : null;

  const macdVals = enough(40) ? macd(closes, 12, 26, 9) : null;
  const macdResult: AdvancedAnalysis['macd'] = macdVals
    ? {
        value: last(macdVals.macdLine) ?? null,
        signal: last(macdVals.signalLine) ?? null,
        histogram: last(macdVals.histogram) ?? null,
      }
    : { value: null, signal: null, histogram: null };

  const bb = enough(20) ? bollinger(closes, 20, 2) : null;
  const bollingerBands = bb
    ? {
        upper: last(bb.upper) ?? null,
        middle: last(bb.middle) ?? null,
        lower: last(bb.lower) ?? null,
      }
    : { upper: null, middle: null, lower: null };

  const bbWidth =
    bollingerBands.upper &&
    bollingerBands.lower &&
    bollingerBands.middle &&
    bollingerBands.middle > 0
      ? (bollingerBands.upper - bollingerBands.lower) / bollingerBands.middle
      : null;

  const st = enough(20) ? supertrend(highs, lows, closes) : [];
  const superTrendResult =
    st.length > 0
      ? { trend: st[st.length - 1].trend, value: st[st.length - 1].value }
      : { trend: 'none' as const, value: 0 };

  const ichi = enough(80) ? ichimoku(highs, lows, closes) : null;

  const vp = enough(20) ? volumeProfile(highs, lows, closes, volumes) : null;
  const mp = enough(20) ? computeMarketProfile(candles, 24, 0.7) : null;
  const flow = enough(20) ? computeOrderFlow(candles, 60) : null;
  const fvgs = detectFairValueGaps(candles, { lookback: 60 });
  const liq = enough(20) ? detectLiquidity(candles, { lookback: 60 }) : null;
  const obs = enough(10) ? scoreOrderBlocks(candles, { lookback: 60 }) : [];

  const vwapVal = computeVwap(highs, lows, closes, volumes);

  const support = enough(20) ? Math.min(...lows.slice(-20)) : null;
  const resistance = enough(20) ? Math.max(...highs.slice(-20)) : null;

  const volatility =
    atrVal && closes.length > 0 && closes[closes.length - 1] > 0
      ? atrVal / closes[closes.length - 1]
      : 0;

  const rocVal = enough(20) ? (last(roc(closes, 10)) ?? 0) : 0;
  const momentum = rocVal;

  const lastClose = closes[closes.length - 1];
  let trendStrength = 0;
  let trendDirection = 'neutral';

  if (ema20_ !== null && ema50_ !== null) {
    trendStrength = Math.abs((ema20_ - ema50_) / ema50_) * 100;
    trendDirection = ema20_ > ema50_ ? 'bullish' : 'bearish';
  }

  let marketRegime = 'ranging';
  if (adxVal !== null && adxVal > 25) marketRegime = 'trending';
  if (adxVal !== null && adxVal > 50) marketRegime = 'strong_trend';
  if (bbWidth !== null && bbWidth > 0.06 && volatility > 0.03) marketRegime = 'volatile';

  let confidence = 0.5;
  let signals = 0;

  if (trendDirection === 'bullish') {
    confidence += 0.05;
    signals++;
  }
  if (adxVal !== null && adxVal > 25) {
    confidence += 0.05;
    signals++;
  }
  if (rsiVal !== null && rsiVal > 50 && rsiVal < 70) {
    confidence += 0.05;
    signals++;
  }
  if (macdResult.histogram !== null && macdResult.histogram > 0) {
    confidence += 0.05;
    signals++;
  }
  if (superTrendResult.trend === 'up') {
    confidence += 0.05;
    signals++;
  }
  if (bb && lastClose > (last(bb.middle) ?? lastClose)) {
    confidence += 0.05;
    signals++;
  }
  if (ichi?.cloudBullish) {
    confidence += 0.05;
    signals++;
  }
  if (vp?.imbalance === 'buy') {
    confidence += 0.05;
    signals++;
  }

  if (trendDirection === 'bearish') {
    confidence -= 0.05;
    signals++;
  }
  if (rsiVal !== null && rsiVal < 50) {
    confidence -= 0.05;
    signals++;
  }
  if (macdResult.histogram !== null && macdResult.histogram < 0) {
    confidence -= 0.05;
    signals++;
  }
  if (superTrendResult.trend === 'down') {
    confidence -= 0.05;
    signals++;
  }
  if (ichi?.cloudBullish === false && ichi !== null) {
    confidence -= 0.05;
    signals++;
  }
  if (vp?.imbalance === 'sell') {
    confidence -= 0.05;
    signals++;
  }

  if (signals > 0) {
    confidence = +(confidence / Math.max(signals, 1) + 0.5).toFixed(4);
    confidence = clamp(confidence, 0, 1);
  }

  return {
    ema20: ema20_,
    ema50: ema50_,
    ema100: ema100_,
    ema200: ema200_,
    rsi: rsiVal,
    macd: macdResult,
    adx: adxVal,
    atr: atrVal,
    vwap: vwapVal,
    superTrend: superTrendResult,
    bollingerBands,
    bollingerWidth: bbWidth,
    ichimoku: {
      tenkanSen: ichi?.tenkanSen ?? null,
      kijunSen: ichi?.kijunSen ?? null,
      senkouSpanA: ichi?.senkouSpanA ?? null,
      senkouSpanB: ichi?.senkouSpanB ?? null,
      cloudBullish: ichi?.cloudBullish ?? false,
      tkCrossBullish: ichi?.tkCrossBullish ?? false,
    },
    volumeProfile: {
      pocPrice: vp?.pocPrice ?? null,
      vah: vp?.vah ?? null,
      val: vp?.val ?? null,
      imbalance: vp?.imbalance ?? 'neutral',
    },
    marketProfile: mp
      ? {
          pocPrice: mp.pocPrice,
          vah: mp.vah,
          val: mp.val,
          valueAreaFraction: mp.valueAreaFraction,
          totalVolume: mp.totalVolume,
        }
      : null,
    orderFlow: flow
      ? {
          cvd: flow.cvd,
          netDelta: flow.netDelta,
          cvdTrend: flow.cvdTrend,
          imbalance: flow.imbalance,
          diverging: flow.diverging,
        }
      : null,
    fvg: {
      bullish: fvgs.filter((f) => f.direction === 'bull').length,
      bearish: fvgs.filter((f) => f.direction === 'bear').length,
      unmitigated: fvgs.filter((f) => !f.mitigated).length,
      topBullGap:
        fvgs
          .filter((f) => f.direction === 'bull' && !f.mitigated)
          .sort((a, b) => b.index - a.index)[0]?.gapLow ?? null,
      topBearGap:
        fvgs
          .filter((f) => f.direction === 'bear' && !f.mitigated)
          .sort((a, b) => b.index - a.index)[0]?.gapHigh ?? null,
    },
    liquidity: liq
      ? {
          supports: liq.restingLiquidity.filter((l) => l.type === 'support').map((l) => l.price),
          resistances: liq.restingLiquidity
            .filter((l) => l.type === 'resistance')
            .map((l) => l.price),
          stopHunt: liq.lastStopHunt?.stopHunt ?? false,
          bias: liq.bias,
        }
      : { supports: [], resistances: [], stopHunt: false, bias: 0 },
    orderBlocks: obs.slice(0, 3).map((b) => ({
      direction: b.direction,
      level: b.level,
      score: b.score,
    })),
    support,
    resistance,
    volatility,
    momentum,
    trendStrength,
    trendDirection,
    marketRegime,
    confidence,
  };
}

export function computeConfidenceScore(analysis: AdvancedAnalysis): number {
  let score = 50;

  if (analysis.ema20 !== null && analysis.ema50 !== null) {
    if (analysis.ema20 > analysis.ema50) score += 5;
    else score -= 5;
  }
  if (analysis.rsi !== null) {
    if (analysis.rsi > 50 && analysis.rsi < 70) score += 5;
    else if (analysis.rsi < 30) score -= 5;
    else if (analysis.rsi > 70) score -= 5;
  }
  if (analysis.macd.histogram !== null) {
    if (analysis.macd.histogram > 0) score += 5;
    else score -= 5;
  }
  if (analysis.adx !== null && analysis.adx > 25) score += 5;
  if (analysis.superTrend.trend === 'up') score += 8;
  else if (analysis.superTrend.trend === 'down') score -= 8;
  if (analysis.ichimoku.cloudBullish) score += 5;
  else if (analysis.ichimoku.tenkanSen !== null) score -= 3;

  if (analysis.volumeProfile.imbalance === 'buy') score += 5;
  else if (analysis.volumeProfile.imbalance === 'sell') score -= 5;

  score = clamp(score, 0, 100);
  return score;
}

function last<T>(arr: T[]): T | null {
  return arr.length > 0 ? (arr[arr.length - 1] ?? null) : null;
}
