import { type RawCandle as Candle } from '../data/types';

export type MarketRegime = 'trending_up' | 'trending_down' | 'ranging' | 'volatile';

export interface RegimeResult {
  regime: MarketRegime;
  adx: number;
  bbWidth: number;
  volatility: number;
}

export interface StrategyRecord {
  name: string;
  trades: number;
  wins: number;
  totalReturn: number;
}

export class Brain {
  private strategyHistory = new Map<string, StrategyRecord>();
  private regimeCache: { result: RegimeResult; timestamp: number } | null = null;

  detectRegime(candles: Candle[]): RegimeResult {
    if (candles.length < 30) {
      return { regime: 'ranging', adx: 0, bbWidth: 0, volatility: 0 };
    }

    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);

    const adx = this.computeADX(highs, lows, closes);
    const bbWidth = this.computeBBWidth(closes);
    const volatility = this.computeVolatility(closes);

    let regime: MarketRegime;
    if (adx > 25 && closes[closes.length - 1] > closes[Math.floor(closes.length / 2)]) {
      regime = 'trending_up';
    } else if (adx > 25 && closes[closes.length - 1] < closes[Math.floor(closes.length / 2)]) {
      regime = 'trending_down';
    } else if (bbWidth > 0.15 && volatility > 0.03) {
      regime = 'volatile';
    } else {
      regime = 'ranging';
    }

    const result: RegimeResult = { regime, adx, bbWidth, volatility };
    this.regimeCache = { result, timestamp: Date.now() };
    return result;
  }

  getAdaptiveWeight(strategyName: string, baseWeight: number, regime: MarketRegime): number {
    const record = this.strategyHistory.get(strategyName);
    if (!record || record.trades < 3) return baseWeight;

    const winRate = record.trades > 0 ? record.wins / record.trades : 0;

    const trendStrategies = [
      'ema_crossover',
      'macd_crossover',
      'adx_trend',
      'atr_breakout',
      'multi_timeframe',
    ];
    const meanReversion = [
      'rsi_mean_reversion',
      'bollinger_reversion',
      'vwap_reversion',
      'stochastic_momentum',
    ];
    const volatilityStrategies = ['volatility_contraction'];

    let regimeMultiplier = 1;
    if (
      (regime === 'trending_up' || regime === 'trending_down') &&
      trendStrategies.includes(strategyName)
    ) {
      regimeMultiplier = 1.3;
    } else if (regime === 'ranging' && meanReversion.includes(strategyName)) {
      regimeMultiplier = 1.3;
    } else if (regime === 'volatile' && volatilityStrategies.includes(strategyName)) {
      regimeMultiplier = 1.3;
    } else if (
      (regime === 'trending_up' || regime === 'trending_down') &&
      meanReversion.includes(strategyName)
    ) {
      regimeMultiplier = 0.6;
    } else if (regime === 'ranging' && trendStrategies.includes(strategyName)) {
      regimeMultiplier = 0.6;
    }

    const accuracyBoost = 1 + (winRate - 0.5) * 0.4;
    return +(baseWeight * regimeMultiplier * Math.max(accuracyBoost, 0.3)).toFixed(4);
  }

  recordTradeResult(strategyName: string, wasWin: boolean, returnPct: number): void {
    const existing = this.strategyHistory.get(strategyName) ?? {
      name: strategyName,
      trades: 0,
      wins: 0,
      totalReturn: 0,
    };
    existing.trades++;
    if (wasWin) existing.wins++;
    existing.totalReturn += returnPct;
    this.strategyHistory.set(strategyName, existing);
  }

  getStrategyRecords(): StrategyRecord[] {
    return Array.from(this.strategyHistory.values());
  }

  private computeADX(highs: number[], lows: number[], closes: number[], period = 14): number {
    if (closes.length < period + 1) return 0;
    const tr: number[] = [];
    const plusDM: number[] = [];
    const minusDM: number[] = [];
    for (let i = 1; i < closes.length; i++) {
      tr.push(
        Math.max(
          highs[i] - lows[i],
          Math.abs(highs[i] - closes[i - 1]),
          Math.abs(lows[i] - closes[i - 1]),
        ),
      );
      const upMove = highs[i] - highs[i - 1];
      const downMove = lows[i - 1] - lows[i];
      plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
      minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
    }
    const atr = this.sma(tr, period);
    const plusDI = this.sma(plusDM, period).map((v, i) => (atr[i] ? (v / atr[i]) * 100 : 0));
    const minusDI = this.sma(minusDM, period).map((v, i) => (atr[i] ? (v / atr[i]) * 100 : 0));
    const dx = plusDI.map((p, i) =>
      p + minusDI[i] > 0 ? (Math.abs(p - minusDI[i]) / (p + minusDI[i])) * 100 : 0,
    );
    const adx = this.sma(dx, period);
    return adx.length > 0 ? adx[adx.length - 1] : 0;
  }

  private computeBBWidth(closes: number[], period = 20): number {
    if (closes.length < period) return 0;
    const slice = closes.slice(-period);
    const mean = slice.reduce((a, b) => a + b, 0) / period;
    const std = Math.sqrt(slice.reduce((sum, v) => sum + (v - mean) ** 2, 0) / period);
    return mean > 0 ? (2 * std) / mean : 0;
  }

  private computeVolatility(closes: number[]): number {
    if (closes.length < 2) return 0;
    const returns = [];
    for (let i = 1; i < closes.length; i++) {
      returns.push(Math.abs(closes[i] - closes[i - 1]) / closes[i - 1]);
    }
    return returns.reduce((a, b) => a + b, 0) / returns.length;
  }

  private sma(values: number[], period: number): number[] {
    const result: number[] = [];
    for (let i = period - 1; i < values.length; i++) {
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += values[j];
      result.push(sum / period);
    }
    return result;
  }
}
