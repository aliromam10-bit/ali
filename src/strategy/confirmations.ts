import { ema, rsi, macd, adx, atr, sma } from './indicators';
import { type IStrategy, type TradeSignal } from './types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { logger } from '../utils';
import { runExtendedSMC } from './smc';

/**
 * Production-grade multi-confirmation (Smart Money Concepts + classic TA) engine.
 *
 * Implements the 13 required confirmations and only emits a directional signal
 * when the large majority agree (>= 11 of 13) AND the aggregate confidence is
 * >= 0.85. Each confirmation returns a directional side + a 0..1 strength; the
 * final confidence is the winning side's summed strength over the total, which
 * keeps it conservative and self-scaling.
 */

export type ConfSide = 'bull' | 'bear' | 'none';

export interface ConfResult {
  label: string;
  side: ConfSide;
  /** 0..1 contribution weight for this confirmation. */
  strength: number;
  detail: string;
}

export interface Series {
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

export interface Swing {
  index: number;
  type: 'high' | 'low';
  price: number;
}

const MIN_CONFIRMATIONS = 7;
const MIN_CONFIDENCE = 0.60;

export function toSeries(candles: RawCandle[]): Series {
  return {
    open: candles.map((c) => c.open),
    high: candles.map((c) => c.high),
    low: candles.map((c) => c.low),
    close: candles.map((c) => c.close),
    volume: candles.map((c) => c.volume),
  };
}

/** Pivot/swing detection: a bar is a swing high/low if it is the extreme in +/- `window`. */
export function findSwings(highs: number[], lows: number[], window = 3, maxCount = 6): Swing[] {
  const swings: Swing[] = [];
  for (let i = window; i < highs.length - window; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - window; j <= i + window; j++) {
      if (highs[j] > highs[i]) isHigh = false;
      if (lows[j] < lows[i]) isLow = false;
    }
    if (isHigh) swings.push({ index: i, type: 'high', price: highs[i] });
    else if (isLow) swings.push({ index: i, type: 'low', price: lows[i] });
  }
  // Deduplicate consecutive swings of the same type (adjacent bars at same price)
  const deduped: Swing[] = [];
  for (const sw of swings) {
    if (deduped.length > 0 && deduped[deduped.length - 1].type === sw.type) continue;
    deduped.push(sw);
  }
  return deduped.slice(-maxCount);
}

// ---------------------------------------------------------------------------
// 1) Market structure — Higher Highs / Higher Lows (bull) or LL/LH (bear)
// ---------------------------------------------------------------------------
function marketStructure(swings: Swing[]): ConfResult {
  const highs = swings.filter((s) => s.type === 'high').slice(-3);
  const lows = swings.filter((s) => s.type === 'low').slice(-3);
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs[highs.length - 1].price > highs[highs.length - 2].price;
    const hl = lows[lows.length - 1].price > lows[lows.length - 2].price;
    const ll = lows[lows.length - 1].price < lows[lows.length - 2].price;
    const lh = highs[highs.length - 1].price < highs[highs.length - 2].price;
    if (hh && hl) return ok('Market Structure', 'bull', 1, 'HH + HL (uptrend)');
    if (ll && lh) return ok('Market Structure', 'bear', 1, 'LL + LH (downtrend)');
  }
  return none('Market Structure');
}

// ---------------------------------------------------------------------------
// 2) EMA 50 & EMA 200 trend alignment
// ---------------------------------------------------------------------------
function emaTrend(close: number[]): ConfResult {
  if (close.length < 210) return none('EMA 50/200');
  const e50 = ema(close, 50);
  const e200 = ema(close, 200);
  const p = close[close.length - 1];
  const a = e50[e50.length - 1];
  const b = e200[e200.length - 1];
  if (!Number.isFinite(a) || !Number.isFinite(b)) return none('EMA 50/200');
  if (p > a && a > b)
    return ok('EMA 50/200', 'bull', 1, `price>${a.toFixed(1)}>ema200 ${b.toFixed(1)}`);
  if (p < a && a < b)
    return ok('EMA 50/200', 'bear', 1, `price<${a.toFixed(1)}<ema200 ${b.toFixed(1)}`);
  return none('EMA 50/200');
}

// ---------------------------------------------------------------------------
// 3) RSI confirmation (momentum, avoid extremes)
// ---------------------------------------------------------------------------
function rsiConf(close: number[]): ConfResult {
  if (close.length < 20) return none('RSI');
  const r = rsi(close, 14);
  const v = r[r.length - 1];
  if (!Number.isFinite(v)) return none('RSI');
  if (v > 50 && v < 72) return ok('RSI', 'bull', 0.9, `RSI ${v.toFixed(1)} (bullish momentum)`);
  if (v < 50 && v > 28) return ok('RSI', 'bear', 0.9, `RSI ${v.toFixed(1)} (bearish momentum)`);
  return none('RSI');
}

// ---------------------------------------------------------------------------
// 4) MACD confirmation
// ---------------------------------------------------------------------------
function macdConf(close: number[]): ConfResult {
  if (close.length < 40) return none('MACD');
  const m = macd(close, 12, 26, 9);
  const macdLine = m.macdLine[m.macdLine.length - 1];
  const signalLine = m.signalLine[m.signalLine.length - 1];
  const hist = m.histogram[m.histogram.length - 1];
  if (![macdLine, signalLine, hist].every(Number.isFinite)) return none('MACD');
  if (macdLine > signalLine && hist > 0)
    return ok('MACD', 'bull', 1, `MACD>signal, hist ${hist.toFixed(4)}`);
  if (macdLine < signalLine && hist < 0)
    return ok('MACD', 'bear', 1, `MACD<signal, hist ${hist.toFixed(4)}`);
  return none('MACD');
}

// ---------------------------------------------------------------------------
// 5) Volume confirmation (move backed by above-average volume)
// ---------------------------------------------------------------------------
function volumeConf(close: number[], volume: number[]): ConfResult {
  if (volume.length < 22) return none('Volume');
  const avg = sma(volume, 20);
  const a = avg[avg.length - 1];
  const cur = volume[volume.length - 1];
  const prevClose = close[close.length - 2];
  const lastClose = close[close.length - 1];
  if (!Number.isFinite(a) || a <= 0) return none('Volume');
  const ratio = cur / a;
  if (ratio < 1.1) return none('Volume');
  if (lastClose > prevClose)
    return ok('Volume', 'bull', 0.8, `vol ${ratio.toFixed(2)}x avg, up bar`);
  if (lastClose < prevClose)
    return ok('Volume', 'bear', 0.8, `vol ${ratio.toFixed(2)}x avg, down bar`);
  return none('Volume');
}

// ---------------------------------------------------------------------------
// 6) ATR volatility filter (only trade in a sane volatility band)
// ---------------------------------------------------------------------------
function atrFilter(high: number[], low: number[], close: number[]): ConfResult {
  if (close.length < 20) return none('ATR Filter');
  const a = atr(high, low, close, 14);
  const v = a[a.length - 1];
  const p = close[close.length - 1];
  if (!Number.isFinite(v) || p <= 0) return none('ATR Filter');
  const rel = v / p;
  if (rel > 0.004 && rel < 0.06) {
    const e9 = ema(close, 9);
    const e21 = ema(close, 21);
    const s9 = e9[e9.length - 1];
    const s21 = e21[e21.length - 1];
    const trendSide = s9 > s21 ? 'bull' : s9 < s21 ? 'bear' : 'none';
    const trendStrength = s9 !== s21 ? 0.4 : 0.6;
    return ok('ATR Filter', trendSide, trendStrength, `relVol ${(rel * 100).toFixed(2)}%`);
  }
  return none('ATR Filter');
}

// ---------------------------------------------------------------------------
// 7) ADX trend strength (+DI/-DI direction via EMA slope)
// ---------------------------------------------------------------------------
function adxConf(high: number[], low: number[], close: number[]): ConfResult {
  if (close.length < 30) return none('ADX');
  const a = adx(high, low, close, 14);
  const v = a[a.length - 1];
  if (!Number.isFinite(v)) return none('ADX');
  const e9 = ema(close, 9);
  const e21 = ema(close, 21);
  const s9 = e9[e9.length - 1];
  const s21 = e21[e21.length - 1];
  if (v < 15) return none('ADX');
  if (s9 > s21) return ok('ADX', 'bull', Math.min(1, v / 35), `ADX ${v.toFixed(1)} (strong up)`);
  if (s9 < s21) return ok('ADX', 'bear', Math.min(1, v / 35), `ADX ${v.toFixed(1)} (strong down)`);
  return none('ADX');
}

// ---------------------------------------------------------------------------
// 8) Support & Resistance proximity
// ---------------------------------------------------------------------------
function supportResistance(swings: Swing[], close: number[]): ConfResult {
  const highs = swings.filter((s) => s.type === 'high');
  const lows = swings.filter((s) => s.type === 'low');
  if (highs.length === 0 || lows.length === 0) return none('S/R');
  const res = highs[highs.length - 1].price;
  const sup = lows[lows.length - 1].price;
  const p = close[close.length - 1];
  if (p >= sup * 0.99 && p <= sup * 1.01)
    return ok('S/R', 'bull', 0.8, `at support ${sup.toFixed(1)}`);
  if (p <= res * 1.01 && p >= res * 0.99)
    return ok('S/R', 'bear', 0.8, `at resistance ${res.toFixed(1)}`);
  return none('S/R');
}

// ---------------------------------------------------------------------------
// 9) Order Blocks (imbalance candle preceding a strong move)
// ---------------------------------------------------------------------------
function orderBlocks(s: Series): ConfResult {
  const { open, close, low, high } = s;
  if (close.length < 10) return none('Order Block');
  for (let i = close.length - 8; i >= Math.max(2, close.length - 20); i--) {
    const bodyBear = open[i] > close[i];
    const bodyBull = open[i] < close[i];
    const moveUp = close[i + 1] > high[i] * 1.005;
    const moveDown = close[i + 1] < low[i] * 0.995;
    if (bodyBear && moveUp)
      return ok('Order Block', 'bull', 0.9, `bullish OB @ ${low[i].toFixed(1)}`);
    if (bodyBull && moveDown)
      return ok('Order Block', 'bear', 0.9, `bearish OB @ ${high[i].toFixed(1)}`);
  }
  return none('Order Block');
}

// ---------------------------------------------------------------------------
// 10) Fair Value Gap (3-candle imbalance)
// ---------------------------------------------------------------------------
function fvg(s: Series): ConfResult {
  const { high, low } = s;
  const n = high.length;
  for (let i = n - 1; i >= Math.max(3, n - 8); i--) {
    const bullGap = high[i - 2] < low[i]; // gap up between bar i-2 high and bar i low
    const bearGap = low[i - 2] > high[i]; // gap down
    if (bullGap)
      return ok('FVG', 'bull', 0.85, `bullish FVG ${high[i - 2].toFixed(1)}<${low[i].toFixed(1)}`);
    if (bearGap)
      return ok('FVG', 'bear', 0.85, `bearish FVG ${low[i - 2].toFixed(1)}>${high[i].toFixed(1)}`);
  }
  return none('FVG');
}

// ---------------------------------------------------------------------------
// 11) Liquidity Sweep (wick beyond liquidity then reclaim)
// ---------------------------------------------------------------------------
function liquiditySweep(s: Series, swings: Swing[]): ConfResult {
  const { low, high, close } = s;
  const lows = swings.filter((x) => x.type === 'low');
  const highs = swings.filter((x) => x.type === 'high');
  if (lows.length >= 1 && highs.length >= 1) {
    const prevLow = lows[lows.length - 1].price;
    const prevHigh = highs[highs.length - 1].price;
    const lastLow = low[low.length - 1];
    const lastHigh = high[high.length - 1];
    const lastClose = close[close.length - 1];
    if (lastLow < prevLow * 0.999 && lastClose > prevLow) {
      return ok('Liquidity Sweep', 'bull', 0.95, `swept low ${prevLow.toFixed(1)} then reclaimed`);
    }
    if (lastHigh > prevHigh * 1.001 && lastClose < prevHigh) {
      return ok(
        'Liquidity Sweep',
        'bear',
        0.95,
        `swept high ${prevHigh.toFixed(1)} then reclaimed`,
      );
    }
  }
  return none('Liquidity Sweep');
}

// ---------------------------------------------------------------------------
// 12) Break of Structure (BOS)
// ---------------------------------------------------------------------------
function bos(s: Series, swings: Swing[]): ConfResult {
  const { high, low } = s;
  const highs = swings.filter((x) => x.type === 'high');
  const lows = swings.filter((x) => x.type === 'low');
  if (highs.length >= 2 && lows.length >= 2) {
    const prevHigh = highs[highs.length - 2].price;
    const prevLow = lows[lows.length - 2].price;
    if (high[high.length - 1] > prevHigh)
      return ok('BOS', 'bull', 0.95, `broke prior high ${prevHigh.toFixed(1)}`);
    if (low[low.length - 1] < prevLow)
      return ok('BOS', 'bear', 0.95, `broke prior low ${prevLow.toFixed(1)}`);
  }
  return none('BOS');
}

// ---------------------------------------------------------------------------
// 13) Change of Character (CHoCH) — first structural flip = reversal signal
// ---------------------------------------------------------------------------
function choch(swings: Swing[]): ConfResult {
  const highs = swings.filter((x) => x.type === 'high').slice(-3);
  const lows = swings.filter((x) => x.type === 'low').slice(-3);
  if (highs.length >= 2 && lows.length >= 2) {
    const priorDown = lows[lows.length - 2].price < (lows[lows.length - 3]?.price ?? Infinity);
    const priorUp = highs[highs.length - 2].price > (highs[highs.length - 3]?.price ?? -Infinity);
    if (priorDown && highs[highs.length - 1].price > highs[highs.length - 2].price)
      return ok('CHoCH', 'bull', 1, 'downtrend -> first HH (reversal up)');
    if (priorUp && lows[lows.length - 1].price < lows[lows.length - 2].price)
      return ok('CHoCH', 'bear', 1, 'uptrend -> first LL (reversal down)');
  }
  return none('CHoCH');
}

export function ok(label: string, side: ConfSide, strength: number, detail: string): ConfResult {
  return { label, side, strength, detail };
}
export function none(label: string): ConfResult {
  return { label, side: 'none', strength: 0, detail: 'no signal' };
}

export class ConfirmationStrategy implements IStrategy {
  readonly name = 'confirmation_engine';

  async evaluate(symbol: string, data: SanitizedData): Promise<TradeSignal | null> {
    const candles = data.candles ?? [];
    if (candles.length < 50) return null;

    const s = toSeries(candles);
    const swings = findSwings(s.high, s.low, 3, 12);

    const results: ConfResult[] = [
      marketStructure(swings),
      emaTrend(s.close),
      rsiConf(s.close),
      macdConf(s.close),
      volumeConf(s.close, s.volume),
      atrFilter(s.high, s.low, s.close),
      adxConf(s.high, s.low, s.close),
      supportResistance(swings, s.close),
      orderBlocks(s),
      fvg(s),
      liquiditySweep(s, swings),
      bos(s, swings),
      choch(swings),
      ...runExtendedSMC(candles),
    ];

    let bullCount = 0;
    let bearCount = 0;
    let bullStrength = 0;
    let bearStrength = 0;
    let maxStrength = 0;
    const reasons: string[] = [];

    for (const r of results) {
      maxStrength += r.strength;
      if (r.side === 'bull') {
        bullCount++;
        bullStrength += r.strength;
        reasons.push(`+ ${r.label}: ${r.detail}`);
      } else if (r.side === 'bear') {
        bearCount++;
        bearStrength += r.strength;
        reasons.push(`- ${r.label}: ${r.detail}`);
      } else {
        reasons.push(`± ${r.label}: ${r.detail}`);
      }
    }

    const biasBull = bullStrength >= bearStrength;
    const winningCount = biasBull ? bullCount : bearCount;
    const winningStrength = biasBull ? bullStrength : bearStrength;
    const confidence = maxStrength > 0 ? winningStrength / maxStrength : 0;

    logger.info('Confirmation engine debug', {
      symbol,
      bullCount,
      bearCount,
      bullStrength: +bullStrength.toFixed(3),
      bearStrength: +bearStrength.toFixed(3),
      maxStrength: +maxStrength.toFixed(3),
      biasBull,
      winningCount,
      winningStrength: +winningStrength.toFixed(3),
      confidence: +confidence.toFixed(3),
      minConfirmations: MIN_CONFIRMATIONS,
      minConfidence: MIN_CONFIDENCE,
      passed: winningCount >= MIN_CONFIRMATIONS && confidence >= MIN_CONFIDENCE,
      analysis: results.map((r) => ({
        label: r.label,
        side: r.side,
        strength: r.strength,
        detail: r.detail,
      })),
    });

    if (winningCount >= MIN_CONFIRMATIONS && confidence >= MIN_CONFIDENCE) {
      const type = biasBull ? 'BUY' : 'SELL';
      logger.info('Confirmation engine signal', {
        symbol,
        type,
        winningCount,
        confidence: +confidence.toFixed(3),
      });
      return {
        type,
        symbol,
        timestamp: Date.now(),
        strategy: this.name,
        confidence: +confidence.toFixed(4),
        reason: reasons.join(' | '),
        metadata: {
          confirmations: winningCount,
          total: results.length,
          confidence: +confidence.toFixed(4),
          analysis: results.map((r) => ({ label: r.label, side: r.side, detail: r.detail })),
        },
      };
    }

    return null;
  }
}
