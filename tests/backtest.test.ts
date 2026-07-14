import { describe, it, expect } from 'vitest';
import { computeMetrics, computeEquityCurve } from '../src/backtest/metrics';
import type { BacktestTrade, BacktestMetrics } from '../src/backtest/types';

describe('computeMetrics', () => {
  const trades: BacktestTrade[] = [
    {
      entryTimestamp: 1000,
      exitTimestamp: 2000,
      side: 'BUY',
      entryPrice: 100,
      exitPrice: 110,
      positionSize: 1,
      pnl: 10,
      pnlPercent: 0.1,
      exitReason: 'take_profit',
    },
    {
      entryTimestamp: 3000,
      exitTimestamp: 4000,
      side: 'BUY',
      entryPrice: 100,
      exitPrice: 90,
      positionSize: 1,
      pnl: -10,
      pnlPercent: -0.1,
      exitReason: 'stop_loss',
    },
  ];

  const equityCurve = [
    { timestamp: 0, equity: 1000, drawdown: 0, drawdownPercent: 0 },
    { timestamp: 2000, equity: 1010, drawdown: 0, drawdownPercent: 0 },
    { timestamp: 4000, equity: 1000, drawdown: 10, drawdownPercent: 0.0099 },
  ];

  it('should compute basic metrics', () => {
    const metrics = computeMetrics(trades, equityCurve, 1000);
    expect(metrics.totalTrades).toBe(2);
    expect(metrics.winningTrades).toBe(1);
    expect(metrics.losingTrades).toBe(1);
    expect(metrics.winRate).toBe(0.5);
    expect(metrics.totalReturn).toBe(0);
    expect(metrics.finalEquity).toBe(1000);
  });

  it('should compute profit factor with wins and losses', () => {
    const metrics = computeMetrics(trades, equityCurve, 1000);
    expect(metrics.profitFactor).toBe(1);
    expect(metrics.grossProfit).toBeUndefined();
  });

  it('should handle no trades', () => {
    const metrics = computeMetrics([], [{ timestamp: 0, equity: 1000, drawdown: 0, drawdownPercent: 0 }], 1000);
    expect(metrics.totalTrades).toBe(0);
    expect(metrics.winRate).toBe(0);
    expect(metrics.profitFactor).toBe(0);
  });

  it('should handle all winning trades', () => {
    const allWins: BacktestTrade[] = [
      { entryTimestamp: 1000, exitTimestamp: 2000, side: 'BUY', entryPrice: 100, exitPrice: 110, positionSize: 1, pnl: 10, pnlPercent: 0.1, exitReason: 'take_profit' },
    ];
    const curve = [
      { timestamp: 0, equity: 1000, drawdown: 0, drawdownPercent: 0 },
      { timestamp: 2000, equity: 1010, drawdown: 0, drawdownPercent: 0 },
    ];
    const metrics = computeMetrics(allWins, curve, 1000);
    expect(metrics.profitFactor).toBe(Infinity);
    expect(metrics.winRate).toBe(1);
    expect(metrics.totalReturn).toBe(10);
  });

  it('should compute sharpe ratio for positive returns', () => {
    const upTrades = Array.from({ length: 10 }, (_, i) => ({
      entryTimestamp: i * 1000,
      exitTimestamp: (i + 1) * 1000,
      side: 'BUY' as const,
      entryPrice: 100,
      exitPrice: 101,
      positionSize: 1,
      pnl: 1,
      pnlPercent: 0.01,
      exitReason: 'take_profit' as const,
    }));
    const curve = upTrades.map((t, i) => ({
      timestamp: t.exitTimestamp,
      equity: 1000 + (i + 1),
      drawdown: 0,
      drawdownPercent: 0,
    }));
    curve.unshift({ timestamp: 0, equity: 1000, drawdown: 0, drawdownPercent: 0 });

    const metrics = computeMetrics(upTrades, curve, 1000);
    expect(metrics.sharpeRatio).toBeGreaterThan(0);
    expect(metrics.totalTrades).toBe(10);
    expect(metrics.winRate).toBe(1);
  });
});

describe('computeEquityCurve', () => {
  it('should build equity curve from trades', () => {
    const trades: BacktestTrade[] = [
      { entryTimestamp: 1000, exitTimestamp: 2000, side: 'BUY', entryPrice: 100, exitPrice: 110, positionSize: 1, pnl: 10, pnlPercent: 0.1, exitReason: 'take_profit' },
    ];
    const timestamps = [0, 1500, 2000, 2500];
    const curve = computeEquityCurve(trades, 1000, timestamps);

    expect(curve.length).toBe(timestamps.length);
    expect(curve[0].equity).toBe(1000);
    expect(curve[2].equity).toBe(1010);
    expect(curve[3].equity).toBe(1010);
  });

  it('should track drawdown', () => {
    const trades: BacktestTrade[] = [
      { entryTimestamp: 1000, exitTimestamp: 2000, side: 'BUY', entryPrice: 100, exitPrice: 90, positionSize: 1, pnl: -10, pnlPercent: -0.1, exitReason: 'stop_loss' },
    ];
    const timestamps = [0, 2000];
    const curve = computeEquityCurve(trades, 1000, timestamps);

    expect(curve[0].drawdown).toBe(0);
    expect(curve[1].drawdown).toBe(10);
    expect(curve[1].drawdownPercent).toBeGreaterThan(0);
  });
});
