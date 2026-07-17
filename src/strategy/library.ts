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

/** Fast momentum scalper: EMA(3) vs EMA(7) cross with an RSI(5) filter. */
export class ScalpingStrategy implements IStrategy {
  readonly name = 'scalping';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 10) return null;
    const e3 = ema(c, 3);
    const e7 = ema(c, 7);
    const r = rsi(c, 5);
    if (e3.length < 2 || e7.length < 2 || r.length === 0) return null;
    const a = e3[e3.length - 1];
    const b = e7[e7.length - 1];
    const rsiV = r[r.length - 1];
    if (a > b && rsiV < 75)
      return signal('BUY', symbol, this.name, 0.7 + (rsiV / 100) * 0.2, 'fast EMA cross up');
    if (a < b && rsiV > 25)
      return signal('SELL', symbol, this.name, 0.7 + (1 - rsiV / 100) * 0.2, 'fast EMA cross down');
    return null;
  }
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
    if (rangePct > 0.06) return null; // only trade tight ranges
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

/** Momentum score combining ROC and MACD histogram slope. */
export class MomentumScoreStrategy implements IStrategy {
  readonly name = 'momentum_score';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 35) return null;
    const r = roc(c, 10);
    const m = macd(c, 12, 26, 9);
    if (r.length === 0 || m.histogram.length < 3) return null;
    const rocV = r[r.length - 1];
    const hist = m.histogram;
    const slope = hist[hist.length - 1] - hist[hist.length - 3];
    if (rocV > 0 && slope > 0)
      return signal(
        'BUY',
        symbol,
        this.name,
        Math.min(0.9, 0.6 + rocV / 5),
        'momentum accelerating up',
      );
    if (rocV < 0 && slope < 0)
      return signal(
        'SELL',
        symbol,
        this.name,
        Math.min(0.9, 0.6 + Math.abs(rocV) / 5),
        'momentum accelerating down',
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
    // Sweep of prior low then bullish close => buy.
    if (lastC.low < swingLow && lastC.close > lastC.open && lastC.close > swingLow)
      return signal('BUY', symbol, this.name, 0.75, 'liquidity sweep of lows + reversal');
    if (lastC.high > swingHigh && lastC.close < lastC.open && lastC.close < swingHigh)
      return signal('SELL', symbol, this.name, 0.75, 'liquidity sweep of highs + reversal');
    return null;
  }
}

/** ICT/SMC: market-structure shift (CHoCH) detection. */
export class IctSmcStrategy implements IStrategy {
  readonly name = 'ict_smc';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (h.length < 12) return null;
    const recent = 10;
    const hh = Math.max(...last(h, recent));
    const ll = Math.min(...last(l, recent));
    const swingHigh = hh;
    const swingLow = ll;
    const c = closes(data.candles);
    const price = c[c.length - 1];
    if (price > swingHigh)
      return signal('BUY', symbol, this.name, 0.7, 'bullish structure break (BOS)');
    if (price < swingLow)
      return signal('SELL', symbol, this.name, 0.7, 'bearish structure break (BOS)');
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

/** Funding-analysis: counter-trend mean reversion on funding-rate spikes. */
export class FundingAnalysisStrategy implements IStrategy {
  readonly name = 'funding_analysis';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    if (c.length < 30) return null;
    const spike = data.flags?.some((f) => f.type === 'funding_rate_spike');
    if (!spike) return null;
    const m = macd(c, 12, 26, 9);
    if (m.histogram.length === 0) return null;
    const hist = m.histogram[m.histogram.length - 1];
    // Extreme funding usually mean-reverts: fade the momentum.
    if (hist > 0)
      return signal('SELL', symbol, this.name, 0.7, 'funding spike + overbought — fade');
    if (hist < 0) return signal('BUY', symbol, this.name, 0.7, 'funding spike + oversold — fade');
    return null;
  }
}

/** Volatility expansion: continuation in the direction of an ATR breakout. */
export class VolatilityExpansionStrategy implements IStrategy {
  readonly name = 'volatility_expansion';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const a = atr(h, l, c, 14);
    if (a.length < 15) return null;
    const avg = a.slice(-15, -1).reduce((s, v) => s + v, 0) / 14;
    const cur = a[a.length - 1];
    if (avg === 0 || cur < avg * 1.5) return null; // require an expansion
    const rocV = roc(c, 3);
    if (rocV.length === 0) return null;
    if (rocV[rocV.length - 1] > 0)
      return signal('BUY', symbol, this.name, 0.75, 'volatility expansion upward');
    if (rocV[rocV.length - 1] < 0)
      return signal('SELL', symbol, this.name, 0.75, 'volatility expansion downward');
    return null;
  }
}

/** AI-experimental: blended heuristic score from RSI + MACD + volatility. */
export class AiExperimentalStrategy implements IStrategy {
  readonly name = 'ai_experimental';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = closes(data.candles);
    const h = highs(data.candles);
    const l = lows(data.candles);
    if (c.length < 30) return null;
    const r = rsi(c, 14);
    const m = macd(c, 12, 26, 9);
    const a = atr(h, l, c, 14);
    if (r.length === 0 || m.histogram.length === 0 || a.length === 0) return null;
    const rsiV = r[r.length - 1];
    const hist = m.histogram[m.histogram.length - 1];
    const vol = a[a.length - 1] / (c[c.length - 1] || 1);
    // Logistic-ish combination.
    const score = 0.4 * (rsiV / 100) + 0.4 * (hist > 0 ? 1 : 0) + 0.2 * Math.min(1, vol * 20);
    const prev = c[c.length - 2];
    const price = c[c.length - 1];
    if (score > 0.62 && price > prev)
      return signal('BUY', symbol, this.name, score, 'experimental AI long score');
    if (score < 0.38 && price < prev)
      return signal('SELL', symbol, this.name, 1 - score, 'experimental AI short score');
    return null;
  }
}

export const libraryStrategies: IStrategy[] = [
  new ScalpingStrategy(),
  new RangeBreakoutStrategy(),
  new ZScoreMeanReversionStrategy(),
  new MomentumScoreStrategy(),
  new OrderFlowStrategy(),
  new LiquiditySweepStrategy(),
  new IctSmcStrategy(),
  new MarketStructureStrategy(),
  new FundingAnalysisStrategy(),
  new VolatilityExpansionStrategy(),
  new AiExperimentalStrategy(),
];

/** Categories used by AlphaPulse for regime-aware activation. */
export const libraryCategories: Record<string, string[]> = {
  scalping: ['scalping', 'momentum'],
  range_breakout: ['breakout', 'ranging'],
  zscore_reversion: ['mean_reversion'],
  momentum_score: ['momentum', 'trend'],
  order_flow: ['order_flow', 'scalping'],
  liquidity_sweep: ['order_flow', 'ict_smc'],
  ict_smc: ['ict_smc', 'market_structure'],
  market_structure: ['market_structure', 'trend'],
  funding_analysis: ['funding', 'mean_reversion'],
  volatility_expansion: ['volatility', 'breakout'],
  ai_experimental: ['ai', 'experimental'],
};
