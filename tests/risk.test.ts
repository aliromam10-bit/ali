import { describe, it, expect, vi } from 'vitest';
import { RiskManager, computeStopLossPrice, computeTakeProfitPrice } from '../src/risk';
import { defaultRiskConfig, type RiskConfig } from '../src/risk/types';
import type { BybitConnector } from '../src/exchange';
import type { TradeSignal } from '../src/strategy/types';

describe('computeStopLossPrice', () => {
  it('should compute BUY stop loss below entry', () => {
    expect(computeStopLossPrice('BUY', 100, 0.02)).toBe(98);
  });

  it('should compute SELL stop loss above entry', () => {
    expect(computeStopLossPrice('SELL', 100, 0.02)).toBe(102);
  });

  it('should handle zero slPercent', () => {
    expect(computeStopLossPrice('BUY', 100, 0)).toBe(100);
  });

  it('should handle large values', () => {
    expect(computeStopLossPrice('BUY', 50000, 0.05)).toBe(47500);
  });
});

describe('computeTakeProfitPrice', () => {
  it('should compute BUY take profit above entry (1.5:1 risk/reward)', () => {
    const sl = computeStopLossPrice('BUY', 100, 0.02);
    const tp = computeTakeProfitPrice('BUY', 100, sl);
    expect(tp).toBe(103);
  });

  it('should compute SELL take profit below entry (1.5:1 risk/reward)', () => {
    const sl = computeStopLossPrice('SELL', 100, 0.02);
    const tp = computeTakeProfitPrice('SELL', 100, sl);
    expect(tp).toBe(97);
  });

  it('should return entry price when stop equals entry', () => {
    const tp = computeTakeProfitPrice('BUY', 100, 100);
    expect(tp).toBe(100);
  });
});

function makeSignal(overrides: Partial<TradeSignal> = {}): TradeSignal {
  return {
    symbol: 'BTC/USDT:USDT',
    type: 'BUY',
    confidence: 0.9,
    ...overrides,
  } as TradeSignal;
}

function makeConnector(balance: number): BybitConnector {
  return {
    fetchBalance: vi.fn().mockResolvedValue({
      info: {
        result: {
          list: [
            {
              totalEquity: String(balance),
              totalAvailableBalance: String(balance),
              walletBalance: String(balance),
            },
          ],
        },
      },
      USDT: { free: balance, used: 0, total: balance },
    }),
  } as unknown as BybitConnector;
}

describe('RiskManager daily loss protection', () => {
  const config: RiskConfig = {
    ...defaultRiskConfig,
    capitalAllocationPercent: 100,
    // Pin the daily-loss ceiling so the 5%-of-allocated assertions below stay
    // deterministic regardless of the (tunable) production default.
    maxDailyLoss: 0.05,
  };

  it('never blocks trading when realized daily loss is 0.00 USDT', async () => {
    const rm = new RiskManager(makeConnector(1000), config);
    const res = await rm.evaluate(makeSignal(), 100);
    expect(res.approved).toBe(true);
  });

  it('does NOT reject by daily loss when allocated capital is 0 (no zero-limit edge case)', async () => {
    const rm = new RiskManager(makeConnector(0), config);
    // dailyPnl negative + zero capital would historically trigger (0 <= -0).
    (rm as any).dailyPnl = -60;
    const res = await rm.evaluate(makeSignal(), 100);
    expect(res.reason).not.toMatch(/daily loss limit/i);
  });

  it('does NOT reject with a NaN / null daily pnl', async () => {
    const rm = new RiskManager(makeConnector(1000), config);
    (rm as any).dailyPnl = NaN;
    const res = await rm.evaluate(makeSignal(), 100);
    expect(res.approved).toBe(true);
  });

  it('rejects only after cumulative realized loss exceeds 5% of allocated capital', async () => {
    const rm = new RiskManager(makeConnector(1000), config);
    // 5% of 1000 = 50 USDT limit. Loss of -30 is within limit.
    (rm as any).dailyPnl = -30;
    expect((await rm.evaluate(makeSignal(), 100)).approved).toBe(true);
    // Loss of -60 exceeds the 50 USDT limit.
    (rm as any).dailyPnl = -60;
    const rejected = await rm.evaluate(makeSignal(), 100);
    expect(rejected.approved).toBe(false);
    expect(rejected.reason).toMatch(/daily loss limit/i);
  });

  it('ignores open positions; only realized losses count', async () => {
    const rm = new RiskManager(makeConnector(1000), config);
    // An open position in memory must NOT count as a realized loss.
    (rm as any).openPositions = [
      { symbol: 'ETH/USDT:USDT', side: 'BUY', entryPrice: 100, positionSize: 1, stopLoss: 98, takeProfit: 104, timestamp: Date.now() },
    ];
    (rm as any).dailyPnl = 0;
    const res = await rm.evaluate(makeSignal(), 100);
    expect(res.approved).toBe(true);
  });

  it('resets the daily loss counter on a new UTC day', async () => {
    const rm = new RiskManager(makeConnector(1000), config);
    (rm as any).dailyPnl = -60;
    // Current day matches -> still breached.
    expect((await rm.evaluate(makeSignal(), 100)).approved).toBe(false);
    // Simulate the next UTC day by advancing the day marker so checkDayReset resets.
    (rm as any).currentDay = '2030-01-01';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-02T12:00:00Z'));
    try {
      const res = await rm.evaluate(makeSignal(), 100);
      expect(res.approved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('manual orders are not blocked by 0.00 USDT realized loss', async () => {
    const rm = new RiskManager(makeConnector(1000), config);
    const res = await rm.validateManualOrder('BTC/USDT:USDT', 'BUY', 0.01, 100);
    expect(res.allowed).toBe(true);
  });
});
