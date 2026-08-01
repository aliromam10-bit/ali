import { type IStrategy, type TradeSignal } from './types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { findSwings } from './confirmations';
import { clamp } from '../utils';

interface Swing {
  index: number;
  type: 'high' | 'low';
  price: number;
}

interface DetectedPattern {
  side: 'BUY' | 'SELL';
  strength: number;
  name: string;
  breakdownPrice: number;
}

function detectHeadAndShoulders(highs: Swing[], lows: Swing[]): DetectedPattern | null {
  const h = highs.slice(-5);
  if (h.length < 3) return null;
  const last3 = h.slice(-3);
  const p1 = last3[0].price;
  const p2 = last3[1].price;
  const p3 = last3[2].price;
  if (p2 > p1 + (p1 - p3) * 0.3 && p2 > p3 + (p3 - p1) * 0.3) {
    const leftShoulder = p1;
    const head = p2;
    const rightShoulder = p3;
    if (Math.abs(rightShoulder - leftShoulder) / Math.max(leftShoulder, rightShoulder) > 0.2)
      return null;
    const necklineLows = lows.slice(-4, -2);
    if (necklineLows.length < 2) return null;
    const neckline = Math.min(necklineLows[0].price, necklineLows[1].price);
    const necklineHigh = Math.max(necklineLows[0].price, necklineLows[1].price);
    if (Math.abs(necklineHigh - neckline) / neckline > 0.05) return null;
    return { side: 'SELL', strength: 0.85, name: 'head_and_shoulders', breakdownPrice: neckline };
  }
  return null;
}

function detectInvHeadAndShoulders(highs: Swing[], lows: Swing[]): DetectedPattern | null {
  const l = lows.slice(-5);
  if (l.length < 3) return null;
  const last3 = l.slice(-3);
  const p1 = last3[0].price;
  const p2 = last3[1].price;
  const p3 = last3[2].price;
  if (p2 < p1 - (p3 - p1) * 0.3 && p2 < p3 - (p1 - p3) * 0.3) {
    const leftShoulder = p1;
    const head = p2;
    const rightShoulder = p3;
    if (Math.abs(rightShoulder - leftShoulder) / Math.max(leftShoulder, rightShoulder) > 0.2)
      return null;
    const necklineHighs = highs.slice(-4, -2);
    if (necklineHighs.length < 2) return null;
    const neckline = Math.max(necklineHighs[0].price, necklineHighs[1].price);
    const necklineLow = Math.min(necklineHighs[0].price, necklineHighs[1].price);
    if (Math.abs(neckline - necklineLow) / neckline > 0.05) return null;
    return {
      side: 'BUY',
      strength: 0.85,
      name: 'inv_head_and_shoulders',
      breakdownPrice: neckline,
    };
  }
  return null;
}

function detectDoubleTop(highs: Swing[], lows: Swing[]): DetectedPattern | null {
  const h = highs.slice(-6);
  if (h.length < 3) return null;
  const last2 = h.slice(-2);
  const peak = Math.max(last2[0].price, last2[1].price);
  const recentMax = Math.max(...h.map((s) => s.price));
  const diff = Math.abs(last2[0].price - last2[1].price) / Math.max(last2[0].price, last2[1].price);
  if (diff > 0.01) return null;
  if (recentMax - peak > peak * 0.01) return null;
  const betweenLows = lows
    .filter((s) => s.index > last2[0].index && s.index < last2[1].index)
    .map((s) => s.price);
  if (betweenLows.length === 0) return null;
  const trough = Math.min(...betweenLows);
  if (peak - trough < trough * 0.003) return null;
  return { side: 'SELL', strength: 0.8, name: 'double_top', breakdownPrice: trough };
}

function detectDoubleBottom(lows: Swing[], highs: Swing[]): DetectedPattern | null {
  const l = lows.slice(-6);
  if (l.length < 3) return null;
  const last2 = l.slice(-2);
  const trough = Math.min(last2[0].price, last2[1].price);
  const recentMin = Math.min(...l.map((s) => s.price));
  const diff = Math.abs(last2[0].price - last2[1].price) / Math.max(last2[0].price, last2[1].price);
  if (diff > 0.01) return null;
  if (trough - recentMin > trough * 0.01) return null;
  const betweenHighs = highs
    .filter((s) => s.index > last2[0].index && s.index < last2[1].index)
    .map((s) => s.price);
  if (betweenHighs.length === 0) return null;
  const peak = Math.max(...betweenHighs);
  if (peak - trough < trough * 0.003) return null;
  return { side: 'BUY', strength: 0.8, name: 'double_bottom', breakdownPrice: peak };
}

function detectTriangle(
  highs: Swing[],
  lows: Swing[],
  currentPrice: number,
): DetectedPattern | null {
  const h = highs.slice(-5);
  const l = lows.slice(-5);
  if (h.length < 3 || l.length < 3) return null;

  const hSlope = h.length >= 2 ? (h[h.length - 1].price - h[0].price) / (h.length - 1) : 0;
  const lSlope = l.length >= 2 ? (l[l.length - 1].price - l[0].price) / (l.length - 1) : 0;

  const hFlat = Math.abs(hSlope) < 0.001;
  const lFlat = Math.abs(lSlope) < 0.001;

  if (hFlat && lSlope > 0.001) {
    const resistance = h[h.length - 1].price;
    if (currentPrice > resistance * 1.005) {
      return {
        side: 'BUY',
        strength: 0.8,
        name: 'ascending_triangle_breakout',
        breakdownPrice: resistance,
      };
    }
    return null;
  }

  if (lFlat && hSlope < -0.001) {
    const support = l[l.length - 1].price;
    if (currentPrice < support * 0.995) {
      return {
        side: 'SELL',
        strength: 0.8,
        name: 'descending_triangle_breakdown',
        breakdownPrice: support,
      };
    }
    return null;
  }

  if (hSlope < -0.001 && lSlope > 0.001) {
    const apex = (h[h.length - 1].price + l[l.length - 1].price) / 2;
    const width = Math.abs(h[h.length - 1].price - l[l.length - 1].price);
    if (currentPrice > h[h.length - 1].price && width / apex < 0.05) {
      return {
        side: 'BUY',
        strength: 0.75,
        name: 'sym_triangle_breakout',
        breakdownPrice: h[h.length - 1].price,
      };
    }
    if (currentPrice < l[l.length - 1].price && width / apex < 0.05) {
      return {
        side: 'SELL',
        strength: 0.75,
        name: 'sym_triangle_breakdown',
        breakdownPrice: l[l.length - 1].price,
      };
    }
    return null;
  }

  return null;
}

function detectFlag(
  candles: RawCandle[],
  currentPrice: number,
  prevPrice: number,
): DetectedPattern | null {
  if (candles.length < 20) return null;
  const mid = Math.floor(candles.length / 2);
  const firstHalf = candles.slice(0, mid);
  const secondHalf = candles.slice(mid);

  const fhMove = firstHalf[firstHalf.length - 1].close - firstHalf[0].open;
  const shRange =
    Math.max(...secondHalf.map((c) => c.high)) - Math.min(...secondHalf.map((c) => c.low));
  const shAvgBody =
    secondHalf.reduce((s, c) => s + Math.abs(c.close - c.open), 0) / secondHalf.length;

  if (Math.abs(fhMove) / firstHalf[0].open < 0.02) return null;
  if (shRange / Math.abs(fhMove) > 0.5) return null;
  if (shAvgBody / shRange > 0.5) return null;

  if (fhMove > 0) {
    if (currentPrice > secondHalf[secondHalf.length - 1].high) {
      return {
        side: 'BUY',
        strength: 0.8,
        name: 'bull_flag_breakout',
        breakdownPrice: currentPrice,
      };
    }
    return {
      side: 'BUY',
      strength: 0.55,
      name: 'bull_flag',
      breakdownPrice: secondHalf[secondHalf.length - 1].high,
    };
  } else {
    if (currentPrice < secondHalf[secondHalf.length - 1].low) {
      return {
        side: 'SELL',
        strength: 0.8,
        name: 'bear_flag_breakdown',
        breakdownPrice: currentPrice,
      };
    }
    return {
      side: 'SELL',
      strength: 0.55,
      name: 'bear_flag',
      breakdownPrice: secondHalf[secondHalf.length - 1].low,
    };
  }
}

export class ChartPatternStrategy implements IStrategy {
  readonly name = 'chart_pattern';

  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const candles = data.candles;
    if (!candles || candles.length < 30) return null;

    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const closes = candles.map((c) => c.close);

    const swings = findSwings(highs, lows, 3, 15);
    const swingHighs = swings.filter((s) => s.type === 'high');
    const swingLows = swings.filter((s) => s.type === 'low');

    if (swingHighs.length < 3 || swingLows.length < 3) return null;

    const currentPrice = closes[closes.length - 1];
    const prevPrice = closes.length >= 2 ? closes[closes.length - 2] : currentPrice;

    const patterns: DetectedPattern[] = [];

    const hs = detectHeadAndShoulders(swingHighs, swingLows);
    if (hs) patterns.push(hs);

    const ihs = detectInvHeadAndShoulders(swingHighs, swingLows);
    if (ihs) patterns.push(ihs);

    const dt = detectDoubleTop(swingHighs, swingLows);
    if (dt) patterns.push(dt);

    const db = detectDoubleBottom(swingLows, swingHighs);
    if (db) patterns.push(db);

    const tr = detectTriangle(swingHighs, swingLows, currentPrice);
    if (tr) patterns.push(tr);

    const fl = detectFlag(candles, currentPrice, prevPrice);
    if (fl) patterns.push(fl);

    if (patterns.length === 0) return null;

    let buyStrength = 0;
    let sellStrength = 0;
    const names: string[] = [];
    const breakdownPrices: number[] = [];

    for (const p of patterns) {
      names.push(p.name);
      breakdownPrices.push(p.breakdownPrice);
      if (p.side === 'BUY') buyStrength += p.strength;
      else sellStrength += p.strength;
    }

    if (buyStrength === sellStrength) return null;
    const side = buyStrength > sellStrength ? 'BUY' : 'SELL';
    const maxStr = Math.max(buyStrength, sellStrength);
    const confidence = clamp((maxStr / Math.max(buyStrength + sellStrength, 1)) * 0.85, 0, 1);

    const nearestBreakdown =
      side === 'BUY' ? Math.min(...breakdownPrices) : Math.max(...breakdownPrices);

    return {
      type: side,
      symbol,
      timestamp: Date.now(),
      strategy: this.name,
      confidence: +confidence.toFixed(3),
      reason: `chart_patterns: ${names.join(',')}`,
      id: `${this.name}:${side}:${Date.now()}`,
      metadata: {
        patterns: names,
        breakdownPrice: +nearestBreakdown.toFixed(4),
        buyStrength: +buyStrength.toFixed(2),
        sellStrength: +sellStrength.toFixed(2),
      },
    };
  }
}
