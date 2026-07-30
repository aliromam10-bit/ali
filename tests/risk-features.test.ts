import { describe, it, expect } from 'vitest';
import {
  computeAtrStopLoss,
  computeVolatilityStopLoss,
  computeDynamicTakeProfit,
  computeTrailingStop,
  computePartialTpLevels,
  defaultPartialTpLadder,
} from '../src/risk/exit-strategies';
import { monteCarlo, monteCarloRiskScore } from '../src/backtest/monte-carlo';
import { NewsFilter } from '../src/intelligence/news';
import { AiTradeJournal } from '../src/learning/journal';
import { pearson } from '../src/utils';

describe('exit-strategies', () => {
  it('ATR stop loss sits below entry for a long', () => {
    const sl = computeAtrStopLoss({
      side: 'BUY',
      entryPrice: 100,
      currentPrice: 100,
      atrValue: 2,
      atrMultiplier: 1.5,
    });
    expect(sl).toBeLessThan(100);
    expect(sl).toBeGreaterThan(90);
  });

  it('volatility stop loss stays within safety caps', () => {
    const sl = computeVolatilityStopLoss({
      side: 'BUY',
      entryPrice: 100,
      currentPrice: 100,
      atrValue: 1,
      maxStopPercent: 0.1,
      minStopPercent: 0.002,
    });
    expect(sl).toBeLessThan(100);
    expect(100 - sl).toBeLessThanOrEqual(10);
  });

  it('dynamic TP keeps at least the minimum reward:risk', () => {
    const tp = computeDynamicTakeProfit({
      side: 'BUY',
      entryPrice: 100,
      stopLoss: 98,
      minRewardRisk: 2,
    });
    expect(tp - 100).toBeGreaterThanOrEqual((100 - 98) * 2 - 1e-6);
  });

  it('trailing stop only improves in the favorable direction', () => {
    const r = computeTrailingStop('BUY', 110, 2, 105, 1.5);
    expect(r.stop).toBe(110 - 3);
    expect(r.improved).toBe(true);
    const noImprove = computeTrailingStop('BUY', 110, 2, 109, 1.5);
    expect(noImprove.improved).toBe(false);
  });

  it('partial TP ladder produces 3 tiers that sum to 1', () => {
    const ladder = defaultPartialTpLadder();
    expect(ladder.reduce((s, l) => s + l.fraction, 0)).toBeCloseTo(1, 6);
    const levels = computePartialTpLevels('BUY', 100, 2, ladder);
    expect(levels).toHaveLength(3);
    expect(levels[0].price).toBe(101.2);
    expect(levels[1].price).toBe(102.4);
    expect(levels[2].price).toBe(104);
  });
});

describe('monte-carlo', () => {
  it('produces reproducible percentiles for a seeded series', () => {
    const returns = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? 5 : -4));
    const mc = monteCarlo(returns, { iterations: 200, blockSize: 3, initialCapital: 1000, seed: 42 });
    expect(mc.iterations).toBe(200);
    expect(mc.equityPercentiles.p50).toBeGreaterThan(0);
    expect(mc.worstDrawdown).toBeGreaterThanOrEqual(0);
    expect(mc.profitProbability).toBeGreaterThanOrEqual(0);
    expect(mc.profitProbability).toBeLessThanOrEqual(1);
  });

  it('deterministic with same seed', () => {
    const returns = Array.from({ length: 50 }, () => (Math.sin(1) > 0 ? 3 : -2));
    const a = monteCarloRiskScore(returns, 1000, 7);
    const b = monteCarloRiskScore(returns, 1000, 7);
    expect(a).toBeCloseTo(b, 10);
  });
});

describe('news filter', () => {
  it('blocks trading within the pre-event window', () => {
    const future = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // +10m
    const nf = new NewsFilter({ preEventMinutes: 30, postEventMinutes: 15, enabled: true });
    nf.addEvents([{ time: future, title: 'FOMC', impact: 'high', symbols: [] }]);
    const block = nf.shouldBlock('BTC/USDT:USDT');
    expect(block.blocked).toBe(true);
  });

  it('does not block when disabled', () => {
    const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const nf = new NewsFilter({ preEventMinutes: 30, postEventMinutes: 15, enabled: false });
    nf.addEvents([{ time: future, title: 'FOMC', impact: 'high', symbols: [] }]);
    expect(nf.shouldBlock().blocked).toBe(false);
  });
});

describe('ai trade journal', () => {
  it('records trades and learns per-feature edges', () => {
    const j = new AiTradeJournal();
    const beforeStats = j.getStats();
    for (let k = 0; k < 3; k++) {
      j.recordTrade({
        symbol: 'BTC/USDT:USDT',
        side: 'BUY',
        entryPrice: 100,
        exitPrice: 105,
        positionSize: 1,
        pnl: 5,
        pnlPercent: 0.05,
        entryTime: Date.now(),
        exitTime: Date.now() + 1000,
        exitReason: 'take_profit',
        contributingStrategies: ['ema_crossover'],
        confidence: 0.8,
        indicators: {},
        marketRegime: 'trending_up',
        volatility: 0.02,
        trend: 'bullish',
        volume: 1.2,
        winLossReason: 'WIN',
      });
    }
    const stats = j.getStats();
    expect(stats.total - beforeStats.total).toBe(3);
    expect(stats.wins - beforeStats.wins).toBe(3);
    expect(j.featureStats().length).toBeGreaterThan(0);
  });
});

describe('pearson correlation', () => {
  it('returns 1 for perfectly correlated series', () => {
    expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 6);
  });
  it('returns -1 for perfectly inversely correlated series', () => {
    expect(pearson([1, 2, 3, 4], [-2, -4, -6, -8])).toBeCloseTo(-1, 6);
  });
});
