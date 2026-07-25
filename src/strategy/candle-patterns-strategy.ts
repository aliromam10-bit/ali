import { type IStrategy, type TradeSignal } from './types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { clamp } from '../utils';

interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
}

function body(c: Candle): number {
  return Math.abs(c.close - c.open);
}

function upperWick(c: Candle): number {
  return c.high - Math.max(c.open, c.close);
}

function lowerWick(c: Candle): number {
  return Math.min(c.open, c.close) - c.low;
}

function totalRange(c: Candle): number {
  return c.high - c.low;
}

function isBull(c: Candle): boolean {
  return c.close > c.open;
}

function isBear(c: Candle): boolean {
  return c.close < c.open;
}

function avgBody(candles: Candle[]): number {
  let sum = 0;
  for (const c of candles) sum += body(c);
  return sum / candles.length;
}

interface Pattern {
  side: 'BUY' | 'SELL';
  strength: number;
  name: string;
}

function detectBullishEngulfing(prev: Candle, curr: Candle): Pattern | null {
  if (!isBear(prev) || !isBull(curr)) return null;
  if (curr.open < prev.close && curr.close > prev.open) {
    return { side: 'BUY', strength: 0.85, name: 'bullish_engulfing' };
  }
  return null;
}

function detectBearishEngulfing(prev: Candle, curr: Candle): Pattern | null {
  if (!isBull(prev) || !isBear(curr)) return null;
  if (curr.open > prev.close && curr.close < prev.open) {
    return { side: 'SELL', strength: 0.85, name: 'bearish_engulfing' };
  }
  return null;
}

function detectDoji(curr: Candle, avgB: number): Pattern | null {
  const r = totalRange(curr);
  if (r === 0) return null;
  if (body(curr) / r <= 0.1 && body(curr) < avgB * 0.5) {
    if (isBull(curr)) return { side: 'BUY', strength: 0.5, name: 'doji' };
    if (isBear(curr)) return { side: 'SELL', strength: 0.5, name: 'doji' };
    return { side: 'BUY', strength: 0.4, name: 'doji' };
  }
  return null;
}

function detectHammer(curr: Candle, avgB: number, trendBearish: boolean): Pattern | null {
  if (!trendBearish) return null;
  const r = totalRange(curr);
  if (r === 0) return null;
  const b = body(curr);
  const lw = lowerWick(curr);
  const uw = upperWick(curr);
  if (b / r <= 0.4 && lw >= b * 2 && uw <= b * 0.5) {
    return { side: 'BUY', strength: 0.75, name: 'hammer' };
  }
  return null;
}

function detectShootingStar(curr: Candle, avgB: number, trendBullish: boolean): Pattern | null {
  if (!trendBullish) return null;
  const r = totalRange(curr);
  if (r === 0) return null;
  const b = body(curr);
  const uw = upperWick(curr);
  const lw = lowerWick(curr);
  if (b / r <= 0.4 && uw >= b * 2 && lw <= b * 0.5) {
    return { side: 'SELL', strength: 0.75, name: 'shooting_star' };
  }
  return null;
}

function detectPinBar(curr: Candle): Pattern | null {
  const r = totalRange(curr);
  if (r === 0) return null;
  const b = body(curr);
  if (b / r > 0.3) return null;
  const lw = lowerWick(curr);
  const uw = upperWick(curr);
  const longer = Math.max(lw, uw);
  const shorter = Math.min(lw, uw);
  if (longer >= b * 2 && shorter <= b * 0.5) {
    if (lw > uw) return { side: 'BUY', strength: 0.8, name: 'pin_bar_bullish' };
    return { side: 'SELL', strength: 0.8, name: 'pin_bar_bearish' };
  }
  return null;
}

function detectMorningStar(p1: Candle, p2: Candle, p3: Candle, avgB: number): Pattern | null {
  if (!isBear(p1) || !isBull(p3)) return null;
  const b2 = body(p2);
  if (b2 > avgB * 0.7) return null;
  if (p3.close >= p1.open + (p1.close - p1.open) * 0.5) {
    return { side: 'BUY', strength: 0.9, name: 'morning_star' };
  }
  return null;
}

function detectEveningStar(p1: Candle, p2: Candle, p3: Candle, avgB: number): Pattern | null {
  if (!isBull(p1) || !isBear(p3)) return null;
  const b2 = body(p2);
  if (b2 > avgB * 0.7) return null;
  if (p3.close <= p1.open + (p1.close - p1.open) * 0.5) {
    return { side: 'SELL', strength: 0.9, name: 'evening_star' };
  }
  return null;
}

function trendDirection(candles: Candle[]): 'bullish' | 'bearish' | null {
  if (candles.length < 10) return null;
  const recent = candles.slice(-10);
  const avg = recent.reduce((s, c) => s + c.close, 0) / recent.length;
  const first = recent[0].close;
  const last = recent[recent.length - 1].close;
  const ema5 = recent.slice(-5).reduce((s, c) => s + c.close, 0) / 5;
  if (last > first && ema5 > avg) return 'bullish';
  if (last < first && ema5 < avg) return 'bearish';
  return null;
}

export class CandlePatternStrategy implements IStrategy {
  readonly name = 'candle_pattern';

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const candles = data.candles;
    if (!candles || candles.length < 5) return null;

    const cs: Candle[] = candles.map((c) => ({
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));

    const trend = trendDirection(cs);
    const trendBullish = trend === 'bullish';
    const trendBearish = trend === 'bearish';
    const avgB = avgBody(cs);

    const patterns: Pattern[] = [];
    const curr = cs[cs.length - 1];
    const prev = cs.length >= 2 ? cs[cs.length - 2] : null;
    const p2 = cs.length >= 3 ? cs[cs.length - 3] : null;

    if (prev) {
      const e = detectBullishEngulfing(prev, curr);
      if (e) patterns.push(e);
      const eb = detectBearishEngulfing(prev, curr);
      if (eb) patterns.push(eb);
    }

    const d = detectDoji(curr, avgB);
    if (d) patterns.push(d);

    const h = detectHammer(curr, avgB, trendBearish);
    if (h) patterns.push(h);

    const ss = detectShootingStar(curr, avgB, trendBullish);
    if (ss) patterns.push(ss);

    const pb = detectPinBar(curr);
    if (pb) patterns.push(pb);

    if (prev && p2) {
      const ms = detectMorningStar(p2, prev, curr, avgB);
      if (ms) patterns.push(ms);
      const es = detectEveningStar(p2, prev, curr, avgB);
      if (es) patterns.push(es);
    }

    if (patterns.length === 0) return null;

    let buyStrength = 0;
    let sellStrength = 0;
    const names: string[] = [];
    for (const p of patterns) {
      names.push(p.name);
      if (p.side === 'BUY') buyStrength += p.strength;
      else sellStrength += p.strength;
    }

    const side = buyStrength >= sellStrength ? 'BUY' : 'SELL';
    const maxStr = Math.max(buyStrength, sellStrength);
    const confidence = clamp((maxStr / Math.max(buyStrength + sellStrength, 1)) * 0.85, 0, 1);

    return {
      type: side,
      symbol,
      timestamp: Date.now(),
      strategy: this.name,
      confidence: +confidence.toFixed(3),
      reason: `candle_patterns: ${names.join(',')}`,
      id: `${this.name}:${side}:${Date.now()}`,
      metadata: { patterns: names, buyStrength: +buyStrength.toFixed(2), sellStrength: +sellStrength.toFixed(2) },
    };
  }
}
