import { type IStrategy, type TradeSignal } from './types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { atr, bollinger, ema, macd, rsi, roc, sma, stddev } from './indicators';
import { clamp } from '../utils';

function closes(candles: RawCandle[]): number[] {
  return candles.map((c) => c.close);
}
function highs(candles: RawCandle[]): number[] {
  return candles.map((c) => c.high);
}
function lows(candles: RawCandle[]): number[] {
  return candles.map((c) => c.low);
}
function volumes(candles: RawCandle[]): number[] {
  return candles.map((c) => c.volume);
}

function signal(
  type: 'BUY' | 'SELL',
  symbol: string,
  strategy: string,
  confidence: number,
  reason: string,
): TradeSignal {
  return {
    type,
    symbol,
    timestamp: Date.now(),
    strategy,
    confidence: +clamp(confidence, 0, 1).toFixed(3),
    reason,
    id: `${strategy}:${type}:${Date.now()}`,
    metadata: { reason },
  };
}

function last(arr: number[], n: number): number[] {
  return arr.slice(-n);
}

function hma(values: number[], period: number): number[] {
  const half = Math.floor(period / 2);
  const sqrt = Math.floor(Math.sqrt(period));
  const wma1 = wma(values, half);
  const wma2 = wma(values, period);
  const raw: number[] = [];
  for (let i = 0; i < Math.min(wma1.length, wma2.length); i++) {
    raw.push(2 * wma1[i] - wma2[i]);
  }
  return wma(raw, sqrt);
}

function wma(values: number[], period: number): number[] {
  const result: number[] = [];
  for (let i = period - 1; i < values.length; i++) {
    let sum = 0;
    let weightSum = 0;
    for (let j = 0; j < period; j++) {
      sum += values[i - period + 1 + j] * (period - j);
      weightSum += period - j;
    }
    result.push(sum / weightSum);
  }
  return result;
}

/** Range breakout: trade the break of a recent consolidation channel. */
export class RangeBreakoutStrategy implements IStrategy {
  readonly name = 'range_breakout';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const look = 20;
    const recentH = Math.max(...last(h, look));
    const recentL = Math.min(...last(l, look));
    const bb = bollinger(c, 20, 2);
    const width = bb.upper[bb.upper.length - 1] - bb.lower[bb.lower.length - 1];
    const mid = bb.middle[bb.middle.length - 1];
    const rangePct = mid > 0 ? width / mid : 0;
    if (rangePct > 0.06) return null;
    const price = c[c.length - 1];
    if (price > recentH) return signal('BUY', symbol, this.name, 0.8, 'broke range high');
    if (price < recentL) return signal('SELL', symbol, this.name, 0.8, 'broke range low');
    return null;
  }
}

/** Z-score mean reversion around a slow SMA. */
export class ZScoreMeanReversionStrategy implements IStrategy {
  readonly name = 'zscore_reversion';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 50) return null;
    const period = 50;
    const meanArr = sma(c, period);
    const sdArr = stddev(c, period);
    const mean = meanArr[meanArr.length - 1];
    const sd = sdArr[sdArr.length - 1];
    if (sd === 0) return null;
    const price = c[c.length - 1];
    const z = (price - mean) / sd;
    if (z < -2)
      return signal(
        'BUY',
        symbol,
        this.name,
        Math.min(0.9, 0.6 + Math.abs(z) / 10),
        'price far below mean',
      );
    if (z > 2)
      return signal(
        'SELL',
        symbol,
        this.name,
        Math.min(0.9, 0.6 + Math.abs(z) / 10),
        'price far above mean',
      );
    return null;
  }
}

/** Order-flow / liquidity: bid/ask imbalance bias. */
export class OrderFlowStrategy implements IStrategy {
  readonly name = 'order_flow';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 5 || !data.orderBook) return null;
    const bidVol = data.orderBook.bids.slice(0, 10).reduce((s, l) => s + l.amount, 0);
    const askVol = data.orderBook.asks.slice(0, 10).reduce((s, l) => s + l.amount, 0);
    const total = bidVol + askVol;
    if (total === 0) return null;
    const imbalance = (bidVol - askVol) / total;
    const price = c[c.length - 1];
    const prev = c[c.length - 2];
    if (imbalance > 0.25 && price > prev)
      return signal('BUY', symbol, this.name, 0.6 + imbalance, 'strong bid imbalance + uptick');
    if (imbalance < -0.25 && price < prev)
      return signal(
        'SELL',
        symbol,
        this.name,
        0.6 + Math.abs(imbalance),
        'strong ask imbalance + downtick',
      );
    return null;
  }
}

/** Liquidity sweep: a wick that takes out a prior extreme then reverses. */
export class LiquiditySweepStrategy implements IStrategy {
  readonly name = 'liquidity_sweep';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const h = highs(data.candles);
    const l = lows(data.candles);
    const c = closes(data.candles);
    if (c.length < 25) return null;
    const swingHigh = Math.max(...last(h, 20).slice(0, 19));
    const swingLow = Math.min(...last(l, 20).slice(0, 19));
    const lastC = data.candles[data.candles.length - 1];
    if (lastC.low < swingLow && lastC.close > lastC.open && lastC.close > swingLow)
      return signal('BUY', symbol, this.name, 0.75, 'liquidity sweep of lows + reversal');
    if (lastC.high > swingHigh && lastC.close < lastC.open && lastC.close < swingHigh)
      return signal('SELL', symbol, this.name, 0.75, 'liquidity sweep of highs + reversal');
    return null;
  }
}

/** Market-structure classification (HH/HL vs LH/LL). */
export class MarketStructureStrategy implements IStrategy {
  readonly name = 'market_structure';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 30) return null;
    const pivots: number[] = [];
    for (let i = 5; i < c.length - 5; i += 5) pivots.push(c[i]);
    if (pivots.length < 4) return null;
    const up =
      pivots[pivots.length - 1] > pivots[pivots.length - 2] &&
      pivots[pivots.length - 2] > pivots[pivots.length - 3];
    const down =
      pivots[pivots.length - 1] < pivots[pivots.length - 2] &&
      pivots[pivots.length - 2] < pivots[pivots.length - 3];
    if (up) return signal('BUY', symbol, this.name, 0.7, 'higher-high / higher-low sequence');
    if (down) return signal('SELL', symbol, this.name, 0.7, 'lower-high / lower-low sequence');
    return null;
  }
}

// ============================================================
// 10 NEW STRONG STRATEGIES
// ============================================================

/**
 * SuperTrend: ATR-based trend-following. Uses trailing ATR bands to
 * determine trend direction. Filters choppy markets naturally.
 */
export class SuperTrendStrategy implements IStrategy {
  readonly name = 'supertrend';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const period = 10;
    const multiplier = 3;
    const a = atr(h, l, c, period);
    if (a.length < 5) return null;
    const atrVal = a[a.length - 1];
    const close = c[c.length - 1];
    const prevClose = c[c.length - 2];
    const prevHigh = h[h.length - 2];
    const prevLow = l[l.length - 2];
    const upperBand = ((prevHigh + prevLow) / 2) + multiplier * atrVal;
    const lowerBand = ((prevHigh + prevLow) / 2) - multiplier * atrVal;
    const prevUpper = ((h[h.length - 3] || prevHigh) + (l[l.length - 3] || prevLow)) / 2 + multiplier * (a[a.length - 2] || atrVal);
    const prevLower = ((h[h.length - 3] || prevHigh) + (l[l.length - 3] || prevLow)) / 2 - multiplier * (a[a.length - 2] || atrVal);
    const trendUp = close > prevLower && prevClose > prevLower;
    const trendDown = close < prevUpper && prevClose < prevUpper;
    if (trendUp && !trendDown && close > upperBand)
      return signal('BUY', symbol, this.name, 0.78, 'supertrend bullish');
    if (trendDown && !trendUp && close < lowerBand)
      return signal('SELL', symbol, this.name, 0.78, 'supertrend bearish');
    return null;
  }
}

/**
 * Hull MA Crossover: Uses Hull Moving Average for fast, smooth trend
 * detection with significantly less lag than standard EMAs.
 */
export class HullMaCrossoverStrategy implements IStrategy {
  readonly name = 'hma_crossover';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 40) return null;
    const fast = hma(c, 8);
    const slow = hma(c, 20);
    if (fast.length < 3 || slow.length < 3) return null;
    const f = fast[fast.length - 1];
    const s = slow[slow.length - 1];
    const prevF = fast[fast.length - 2];
    const prevS = slow[slow.length - 2];
    if (prevF <= prevS && f > s) {
      const dist = Math.abs(f - s) / s;
      const conf = Math.min(0.88, 0.65 + dist * 30);
      return signal('BUY', symbol, this.name, conf, 'HMA fast cross above slow');
    }
    if (prevF >= prevS && f < s) {
      const dist = Math.abs(f - s) / s;
      const conf = Math.min(0.88, 0.65 + dist * 30);
      return signal('SELL', symbol, this.name, conf, 'HMA fast cross below slow');
    }
    return null;
  }
}

/**
 * Keltner Breakout: Uses ATR-based Keltner channels. Signals on
 * breakouts beyond the channels with volume confirmation.
 */
export class KeltnerBreakoutStrategy implements IStrategy {
  readonly name = 'keltner_breakout';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    const v = volumes(data.candles);
    if (c.length < 30) return null;
    const ema20 = ema(c, 20);
    const a = atr(h, l, c, 14);
    if (ema20.length === 0 || a.length < 2) return null;
    const mid = ema20[ema20.length - 1];
    const atrVal = a[a.length - 1];
    const prevAtr = a[a.length - 2];
    if (atrVal === 0) return null;
    const upper = mid + 2 * atrVal;
    const lower = mid - 2 * atrVal;
    const price = c[c.length - 1];
    const volSma = sma(v, 10);
    if (volSma.length === 0) return null;
    const avgVol = volSma[volSma.length - 1];
    const volSurge = avgVol > 0 && (v[v.length - 1] / avgVol) > 1.3;
    if (price > upper && volSurge)
      return signal('BUY', symbol, this.name, 0.82, 'keltner upper break + volume');
    if (price < lower && volSurge)
      return signal('SELL', symbol, this.name, 0.82, 'keltner lower break + volume');
    if (price < lower)
      return signal('BUY', symbol, this.name, 0.65, 'keltner lower band bounce');
    if (price > upper)
      return signal('SELL', symbol, this.name, 0.65, 'keltner upper band rejection');
    return null;
  }
}

/**
 * Donchian Breakout: Classic N-period price channel breakout.
 * Simple but proven in trending markets.
 */
export class DonchianBreakoutStrategy implements IStrategy {
  readonly name = 'donchian_breakout';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const period = 20;
    const hh = Math.max(...last(h, period));
    const ll = Math.min(...last(l, period));
    const price = c[c.length - 1];
    const prev = c[c.length - 2];
    const prevH = Math.max(...last(h, period + 1).slice(0, period));
    const prevL = Math.min(...last(l, period + 1).slice(0, period));
    if (price > hh && prev <= prevH && hh > ll) {
      const range = (hh - ll) / ll;
      const conf = Math.min(0.85, 0.6 + range * 5);
      return signal('BUY', symbol, this.name, conf, 'donchian upper breakout');
    }
    if (price < ll && prev >= prevL && hh > ll) {
      const range = (hh - ll) / ll;
      const conf = Math.min(0.85, 0.6 + range * 5);
      return signal('SELL', symbol, this.name, conf, 'donchian lower breakout');
    }
    return null;
  }
}

/**
 * Triple Confirmation: Only signals when RSI, MACD, and Bollinger Bands
 * all agree on direction. High conviction, fewer false signals.
 */
export class TripleConfirmationStrategy implements IStrategy {
  readonly name = 'triple_confirmation';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 30) return null;
    const r = rsi(c, 14);
    const m = macd(c, 12, 26, 9);
    const bb = bollinger(c, 20, 2);
    if (r.length === 0 || m.histogram.length === 0 || bb.upper.length === 0) return null;
    const rsiV = r[r.length - 1];
    const prevRsi = r[r.length - 2];
    const hist = m.histogram[m.histogram.length - 1];
    const prevHist = m.histogram[m.histogram.length - 2];
    const price = c[c.length - 1];
    const mid = bb.middle[bb.middle.length - 1];
    let buySignals = 0;
    let sellSignals = 0;
    if (rsiV > 50 && rsiV > prevRsi) buySignals++;
    if (rsiV < 50 && rsiV < prevRsi) sellSignals++;
    if (hist > 0 && hist > prevHist) buySignals++;
    if (hist < 0 && hist < prevHist) sellSignals++;
    if (price > mid) buySignals++;
    if (price < mid) sellSignals++;
    if (buySignals >= 3)
      return signal('BUY', symbol, this.name, 0.75 + buySignals * 0.05, 'triple-conf BUY');
    if (sellSignals >= 3)
      return signal('SELL', symbol, this.name, 0.75 + sellSignals * 0.05, 'triple-conf SELL');
    return null;
  }
}

/**
 * Pivot Reversal: Detects swing pivot points and signals reversals
 * when price breaks a recent pivot with momentum confirmation.
 */
export class PivotReversalStrategy implements IStrategy {
  readonly name = 'pivot_reversal';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const left = 3;
    const right = 3;
    const pivotsHigh: number[] = [];
    const pivotsLow: number[] = [];
    for (let i = left; i < c.length - right; i++) {
      const isHigh = h.slice(i - left, i + right + 1).every((v, _, arr) => h[i] >= v);
      const isLow = l.slice(i - left, i + right + 1).every((v, _, arr) => l[i] <= v);
      if (isHigh) pivotsHigh.push(h[i]);
      if (isLow) pivotsLow.push(l[i]);
    }
    if (pivotsHigh.length < 2 || pivotsLow.length < 2) return null;
    const lastPivotHigh = pivotsHigh[pivotsHigh.length - 1];
    const lastPivotLow = pivotsLow[pivotsLow.length - 1];
    const price = c[c.length - 1];
    const r = rsi(c, 14);
    if (r.length < 2) return null;
    const rsiV = r[r.length - 1];
    if (price < lastPivotLow && rsiV < 40)
      return signal('SELL', symbol, this.name, 0.76, 'pivot low breakdown');
    if (price > lastPivotHigh && rsiV > 60)
      return signal('BUY', symbol, this.name, 0.76, 'pivot high breakout');
    const prevPrice = c[c.length - 2];
    if (price > lastPivotHigh && prevPrice <= lastPivotHigh && rsiV > 50)
      return signal('BUY', symbol, this.name, 0.7, 'pivot high breakout confirmed');
    if (price < lastPivotLow && prevPrice >= lastPivotLow && rsiV < 50)
      return signal('SELL', symbol, this.name, 0.7, 'pivot low breakdown confirmed');
    return null;
  }
}

/**
 * Volume Momentum: Price ROC with volume confirmation. Only signals
 * when volume confirms the momentum direction.
 */
export class VolumeMomentumStrategy implements IStrategy {
  readonly name = 'volume_momentum';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const v = volumes(data.candles);
    if (c.length < 30 || v.length < 30) return null;
    const r = roc(c, 10);
    const volSma = sma(v, 14);
    if (r.length === 0 || volSma.length === 0) return null;
    const rocV = r[r.length - 1];
    const prevRoc = r.length > 1 ? r[r.length - 2] : 0;
    const avgVol = volSma[volSma.length - 1];
    const curVol = v[v.length - 1];
    const volRatio = avgVol > 0 ? curVol / avgVol : 1;
    if (rocV > 1.5 && prevRoc <= 1.5 && volRatio > 1.2) {
      const conf = Math.min(0.85, 0.6 + (rocV / 10) + (volRatio - 1) * 0.15);
      return signal('BUY', symbol, this.name, conf, 'volume-confirmed momentum up');
    }
    if (rocV < -1.5 && prevRoc >= -1.5 && volRatio > 1.2) {
      const conf = Math.min(0.85, 0.6 + (Math.abs(rocV) / 10) + (volRatio - 1) * 0.15);
      return signal('SELL', symbol, this.name, conf, 'volume-confirmed momentum down');
    }
    return null;
  }
}

/**
 * Adaptive Volatility: Adjusts its sensitivity based on current ATR.
 * Wider stops/entries in high volatility, tighter in low vol.
 */
export class AdaptiveVolatilityStrategy implements IStrategy {
  readonly name = 'adaptive_volatility';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const a = atr(h, l, c, 14);
    const r = rsi(c, 14);
    const m = macd(c, 12, 26, 9);
    if (a.length < 5 || r.length === 0 || m.histogram.length < 2) return null;
    const atrVal = a[a.length - 1];
    const price = c[c.length - 1];
    const volPct = price > 0 ? atrVal / price : 0;
    const rsiV = r[r.length - 1];
    const hist = m.histogram[m.histogram.length - 1];
    const prevHist = m.histogram[m.histogram.length - 2];
    let threshold = volPct > 0.02 ? 0.6 : 0.5;
    let score = 0;
    if (hist > 0 && hist > prevHist) score++;
    if (rsiV > 55) score++;
    if (hist > 0 && rsiV > 50) score += 0.5;
    if (score >= threshold + 0.5 && hist > 0)
      return signal('BUY', symbol, this.name, 0.7 + score * 0.05, 'adaptive vol BUY');
    if (hist < 0 && hist < prevHist) score++;
    if (rsiV < 45) score++;
    if (score >= threshold + 0.5 && hist < 0)
      return signal('SELL', symbol, this.name, 0.7 + score * 0.05, 'adaptive vol SELL');
    return null;
  }
}

/**
 * RSI Divergence: Detects hidden and regular RSI divergences.
 * Regular divergence = trend reversal, Hidden divergence = trend continuation.
 */
export class RsiDivergenceStrategy implements IStrategy {
  readonly name = 'rsi_divergence';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 30) return null;
    const r = rsi(c, 14);
    if (r.length < 20) return null;
    const price = c[c.length - 1];
    const rsiV = r[r.length - 1];
    const lookback = 10;
    const priceSwingLow = Math.min(...last(c, lookback));
    const priceSwingHigh = Math.max(...last(c, lookback));
    const priceSwingLowIdx = last(c, lookback).indexOf(priceSwingLow);
    const priceSwingHighIdx = last(c, lookback).indexOf(priceSwingHigh);
    const rsiSlice = last(r, lookback);
    const rsiLow = Math.min(...rsiSlice);
    const rsiHigh = Math.max(...rsiSlice);
    const rsiLowIdx = rsiSlice.indexOf(rsiLow);
    const rsiHighIdx = rsiSlice.indexOf(rsiHigh);
    const prevClose = c[c.length - 2];
    const prevRsi = r[r.length - 2];
    let buyConf = 0;
    let sellConf = 0;
    if (price <= priceSwingLow && rsiV > rsiLow && priceSwingLowIdx === rsiLowIdx && rsiV > rsiLow + 3) {
      buyConf = 0.75;
    }
    if (price >= priceSwingHigh && rsiV < rsiHigh && priceSwingHighIdx === rsiHighIdx && rsiV < rsiHigh - 3) {
      sellConf = 0.75;
    }
    if (price > prevClose && rsiV > prevRsi && rsiV > 50 && rsiV < rsiHigh) {
      buyConf = Math.max(buyConf, 0.65);
    }
    if (price < prevClose && rsiV < prevRsi && rsiV < 50 && rsiV > rsiLow) {
      sellConf = Math.max(sellConf, 0.65);
    }
    if (buyConf > 0)
      return signal('BUY', symbol, this.name, buyConf, 'RSI divergence bullish');
    if (sellConf > 0)
      return signal('SELL', symbol, this.name, sellConf, 'RSI divergence bearish');
    return null;
  }
}

/**
 * EMA Confluence: Uses EMA(9), EMA(21), EMA(50) alignment for strong
 * trend signals. Only acts when all EMAs are aligned in same direction
 * with proper stacking.
 */
export class EmaConfluenceStrategy implements IStrategy {
  readonly name = 'ema_confluence';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 55) return null;
    const e9 = ema(c, 9);
    const e21 = ema(c, 21);
    const e50 = ema(c, 50);
    if (e9.length < 3 || e21.length < 3 || e50.length < 2) return null;
    const e9v = e9[e9.length - 1];
    const e21v = e21[e21.length - 1];
    const e50v = e50[e50.length - 1];
    const pE9 = e9[e9.length - 2];
    const pE21 = e21[e21.length - 2];
    const price = c[c.length - 1];
    const prevPrice = c[c.length - 2];
    const bullishAlign = e9v > e21v && e21v > e50v;
    const bearishAlign = e9v < e21v && e21v < e50v;
    if (bullishAlign && price > e9v && prevPrice <= pE9) {
      const conf = Math.min(0.88, 0.7 + (e9v - e50v) / e50v * 5);
      return signal('BUY', symbol, this.name, conf, 'EMA bull confluence');
    }
    if (bearishAlign && price < e9v && prevPrice >= pE9) {
      const conf = Math.min(0.88, 0.7 + (e50v - e9v) / e50v * 5);
      return signal('SELL', symbol, this.name, conf, 'EMA bear confluence');
    }
    return null;
  }
}

export const libraryStrategies: IStrategy[] = [
  new RangeBreakoutStrategy(),
  new ZScoreMeanReversionStrategy(),
  new OrderFlowStrategy(),
  new LiquiditySweepStrategy(),
  new MarketStructureStrategy(),
  new SuperTrendStrategy(),
  new HullMaCrossoverStrategy(),
  new KeltnerBreakoutStrategy(),
  new DonchianBreakoutStrategy(),
  new TripleConfirmationStrategy(),
  new PivotReversalStrategy(),
  new VolumeMomentumStrategy(),
  new AdaptiveVolatilityStrategy(),
  new RsiDivergenceStrategy(),
  new EmaConfluenceStrategy(),
];

/** Categories used by AlphaPulse for regime-aware activation. */
export const libraryCategories: Record<string, string[]> = {
  range_breakout: ['breakout', 'ranging'],
  zscore_reversion: ['mean_reversion'],
  order_flow: ['order_flow', 'scalping'],
  liquidity_sweep: ['order_flow', 'ict_smc'],
  market_structure: ['market_structure', 'trend'],
  supertrend: ['trend', 'volatility'],
  hma_crossover: ['trend', 'momentum'],
  keltner_breakout: ['volatility', 'breakout'],
  donchian_breakout: ['trend', 'breakout'],
  triple_confirmation: ['trend', 'mean_reversion'],
  pivot_reversal: ['trend', 'ict_smc'],
  volume_momentum: ['momentum', 'trend'],
  adaptive_volatility: ['volatility', 'mean_reversion'],
  rsi_divergence: ['mean_reversion', 'trend'],
  ema_confluence: ['trend', 'momentum'],
};
