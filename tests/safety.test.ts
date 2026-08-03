import { describe, it, expect } from 'vitest';
import { RiskManager, computeStopLossPrice, computeTakeProfitPrice } from '../src/risk';
import { defaultRiskConfig } from '../src/risk/types';
import { StrategyEngine } from '../src/strategy/engine';
import { defaultTradingConfig } from '../src/config/trading';
import { MacdCrossoverStrategy } from '../src/strategy/macd-crossover';
import { loadConfig, MAX_LEVERAGE } from '../src/config';
import type { TradeSignal, TradeResult } from '../src/strategy/types';

function mockConnector(balance = 10000): any {
  return {
    fetchBalance: async () => ({
      info: { result: { list: [{ totalAvailableBalance: String(balance) }] } },
    }),
    cancelStaleOrders: async () => 0,
  };
}

function signal(over: Partial<TradeSignal> = {}): TradeSignal {
  return {
    type: 'BUY',
    symbol: 'BTC/USDT:USDT',
    timestamp: Date.now(),
    strategy: 'engine_vote',
    confidence: 0.9,
    id: `sig:${Math.random()}`,
    metadata: {},
    ...over,
  };
}

describe('Leverage safety', () => {
  it('caps leverage at 5x regardless of BYBIT_LEVERAGE', () => {
    process.env.BYBIT_LEVERAGE = '100';
    expect(loadConfig().bybit.leverage).toBe(MAX_LEVERAGE);
    process.env.BYBIT_LEVERAGE = '3';
    expect(loadConfig().bybit.leverage).toBe(3);
    delete process.env.BYBIT_LEVERAGE;
  });
});

describe('RiskManager safety gates', () => {
  it('rejects a signal below the 80% confidence threshold', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      demo: false,
      minConfidence: 0.8,
    });
    const res = await rm.evaluate(signal({ confidence: 0.5 }), 50000);
    expect(res.approved).toBe(false);
    expect(res.reason).toMatch(/confidence/);
  });

  it('approves a signal at/above the 80% confidence threshold', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      demo: false,
      minConfidence: 0.8,
    });
    const res = await rm.evaluate(signal({ confidence: 0.9 }), 50000);
    expect(res.approved).toBe(true);
  });

  it('rejects when a position already exists for the symbol (one position per symbol)', async () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    rm.openPosition({
      symbol: 'BTC/USDT:USDT',
      side: 'BUY',
      entryPrice: 50000,
      positionSize: 0.001,
      stopLoss: 49000,
      takeProfit: 51000,
      timestamp: Date.now(),
    });
    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(false);
    expect(res.reason).toMatch(/already exists/);
  });

  it('auto-sized trade never exceeds the leverage margin cap (stays within allocated capital)', async () => {
    // Low leverage + full balance: the auto-computed size is capped at
    // allocated × leverage, so the required margin can never exceed allocated.
    const rm = new RiskManager(mockConnector(10000), { ...defaultRiskConfig, leverage: 0.1 });
    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(true);
    const qty = res.approvedSignal!.positionSize;
    const requiredMargin = (qty * 50000) / 0.1;
    expect(requiredMargin).toBeLessThanOrEqual(10000 + 1e-6);
  });

  it('manual order is capped to allocated capital when its margin exceeds it', async () => {
    const rm = new RiskManager(mockConnector(10000), { ...defaultRiskConfig, leverage: 0.1 });
    // allocated = 10000 at 0.1x -> max margin 1000 -> max size 0.2 BTC @ 50000.
    // Requesting 1 BTC (margin 10000) must be capped, not blindly sent.
    const res = await rm.validateManualOrder('BTC/USDT:USDT', 'BUY', 1, 50000);
    expect(res.allowed).toBe(true);
    expect(res.cappedAmount).toBeCloseTo(0.02, 8); // (10000 * 0.1) / 50000
    const cappedMargin = (res.cappedAmount! * 50000) / 0.1;
    expect(cappedMargin).toBeLessThanOrEqual(10000 + 1e-6);
  });

  it('rejects when reward:risk ratio is below the minimum', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      // Pin the fixed SL/TP mode so the reward:risk gate is tested
      // deterministically (ATR mode sizes TP off volatility, not the 2R fixed).
      dynamicStopLoss: 'fixed',
      dynamicTakeProfit: 'fixed',
      minRewardRiskRatio: 3,
      defaultStopLossPercent: 0.02,
    });
    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(false);
    expect(res.reason).toMatch(/reward:risk/);
  });

  it('enforces max 3 simultaneous positions', async () => {
    const rm = new RiskManager(mockConnector(), { ...defaultRiskConfig, maxOpenPositions: 3 });
    for (const sym of ['A', 'B', 'C', 'D']) {
      rm.openPosition({
        symbol: sym,
        side: 'BUY',
        entryPrice: 100,
        positionSize: 0.001,
        stopLoss: 99,
        takeProfit: 101,
        timestamp: Date.now(),
      });
    }
    expect(rm.getOpenPositions().length).toBe(3);
    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(false);
    expect(res.reason).toMatch(/max open positions/);
  });
});

describe('Consecutive-loss circuit breaker', () => {
  function openAndClose(rm: RiskManager, pnl: number): void {
    rm.openPosition({
      symbol: 'BTC/USDT:USDT',
      side: 'BUY',
      entryPrice: 50000,
      positionSize: 0.001,
      stopLoss: 49000,
      takeProfit: 51000,
      timestamp: Date.now(),
    });
    rm.closePosition('BTC/USDT:USDT', pnl);
  }

  it('halts after 3 consecutive losses and keeps the halt until the next UTC day', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      haltAfterConsecutiveLosses: 3,
      haltUntilNextUtcDay: true,
    });
    openAndClose(rm, -10);
    openAndClose(rm, -10);
    expect(rm.getStatus().halted).toBe(false);
    openAndClose(rm, -10);
    expect(rm.getStatus().halted).toBe(true);
    expect(rm.getStatus().consecutiveLosses).toBe(3);

    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(false);

    // A win resets the loss counter but the halt persists until the next UTC day.
    openAndClose(rm, 20);
    expect(rm.getStatus().consecutiveLosses).toBe(0);
    expect(rm.getStatus().halted).toBe(true);
  });

  it('lifts the halt on a win when resume-until-next-day is disabled', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      haltAfterConsecutiveLosses: 3,
      haltUntilNextUtcDay: false,
    });
    openAndClose(rm, -10);
    openAndClose(rm, -10);
    openAndClose(rm, -10);
    expect(rm.getStatus().halted).toBe(true);

    openAndClose(rm, 20);
    expect(rm.getStatus().halted).toBe(false);
    expect(rm.getStatus().consecutiveLosses).toBe(0);
  });

  it('does not count fee/slippage closes below the real-loss threshold toward the halt', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      haltAfterConsecutiveLosses: 3,
      haltUntilNextUtcDay: true,
      minLossToCountConsecutiveUsd: 5.0,
    });
    openAndClose(rm, -3);
    openAndClose(rm, -3);
    openAndClose(rm, -3);
    expect(rm.getStatus().halted).toBe(false);
    expect(rm.getStatus().consecutiveLosses).toBe(0);

    openAndClose(rm, -10);
    openAndClose(rm, -10);
    openAndClose(rm, -10);
    expect(rm.getStatus().halted).toBe(true);
    expect(rm.getStatus().consecutiveLosses).toBe(3);
  });
});

describe('AI decision engine learning', () => {
  function tradeResult(pnl: number, strategies: string[]): TradeResult {
    return {
      symbol: 'BTC/USDT:USDT',
      side: 'BUY',
      entryPrice: 50000,
      exitPrice: 50000 + pnl,
      positionSize: 0.001,
      pnl,
      pnlPercent: pnl / 50,
      entryTime: 0,
      exitTime: Date.now(),
      exitReason: pnl > 0 ? 'take_profit' : 'stop_loss',
      contributingStrategies: strategies,
      confidence: 0.9,
      indicators: { rsi: 30 },
      marketRegime: 'ranging',
      volatility: 0.01,
      trend: 'neutral',
      volume: 1,
      winLossReason: 'test',
    };
  }

  it('increases strategy confidence after a win and decreases after a loss', () => {
    const engine = new StrategyEngine('BTC/USDT:USDT', [new MacdCrossoverStrategy()], {
      ...defaultTradingConfig,
      adaptiveWeightsEnabled: true,
    });
    const name = 'macd_crossover';
    const before = engine.getStrategyPerformances().find((p) => p.strategy === name)!.confidence;

    engine.recordTradeResult(tradeResult(50, [name]));
    const afterWin = engine.getStrategyPerformances().find((p) => p.strategy === name)!.confidence;
    expect(afterWin).toBeGreaterThan(before);

    engine.recordTradeResult(tradeResult(-50, [name]));
    const afterLoss = engine.getStrategyPerformances().find((p) => p.strategy === name)!.confidence;
    expect(afterLoss).toBeLessThan(afterWin);
  });
});

describe('SL/TP helpers', () => {
  it('1.5:1 reward:risk from compute helpers', () => {
    const sl = computeStopLossPrice('BUY', 100, 0.02);
    const tp = computeTakeProfitPrice('BUY', 100, sl);
    expect((tp - 100) / (100 - sl)).toBeCloseTo(1.5, 5);
  });
});

describe('Capital allocation', () => {
  it('defaults to full-balance allocation (100%)', () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    expect(rm.getConfig().capitalAllocationPercent).toBe(100);
  });

  it('setCapitalAllocationPercent clamps to 1–100 and rejects out of range', () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    expect(rm.setCapitalAllocationPercent(0).success).toBe(false);
    expect(rm.setCapitalAllocationPercent(150).success).toBe(false);
    expect(rm.setCapitalAllocationPercent(25).success).toBe(true);
    expect(rm.getConfig().capitalAllocationPercent).toBe(25);
  });

  it('risks maxRiskPerTrade of the TOTAL balance per trade', async () => {
    const rm = new RiskManager(mockConnector(10000), {
      ...defaultRiskConfig,
      // Pin fixed SL/TP so the exact risk math is asserted deterministically.
      dynamicStopLoss: 'fixed',
      dynamicTakeProfit: 'fixed',
    });
    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(true);
    const sl = res.approvedSignal!.stopLoss;
    const riskUsd = res.approvedSignal!.positionSize * (50000 - sl);
    expect(riskUsd).toBeCloseTo(10000 * 0.01, 1);
  });

  it('a larger total balance allows a proportionally larger position', async () => {
    const low = new RiskManager(mockConnector(5000), defaultRiskConfig);
    const high = new RiskManager(mockConnector(20000), defaultRiskConfig);
    const rLow = await low.evaluate(signal({ confidence: 0.95 }), 50000);
    const rHigh = await high.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(rLow.approved && rHigh.approved).toBe(true);
    expect(rHigh.approvedSignal!.positionSize).toBeGreaterThan(rLow.approvedSignal!.positionSize);
  });

  it('auto-sized trade stays within allocated capital at 10% allocation', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      leverage: 0.1,
      capitalAllocationPercent: 10,
    });
    const res = await rm.evaluate(signal({ confidence: 0.95 }), 50000);
    expect(res.approved).toBe(true);
    const requiredMargin = (res.approvedSignal!.positionSize * 50000) / 0.1;
    expect(requiredMargin).toBeLessThanOrEqual(10000 * 0.1 + 1e-6);
  });
});

describe('Position sync on restart', () => {
  it('synces open exchange positions into the risk manager', () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    const n = rm.syncOpenPositions([
      { symbol: 'BTC/USDT:USDT', side: 'BUY', entryPrice: 50000, positionSize: 0.1 },
    ]);
    expect(n).toBe(1);
    expect(rm.getOpenPositions().length).toBe(1);
    expect(rm.getOpenPositions()[0].positionSize).toBe(0.1);
  });

  it('ignores a duplicate symbol already synced', () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    rm.syncOpenPositions([
      { symbol: 'BTC/USDT:USDT', side: 'BUY', entryPrice: 50000, positionSize: 0.1 },
    ]);
    const n = rm.syncOpenPositions([
      { symbol: 'BTC/USDT:USDT', side: 'BUY', entryPrice: 51000, positionSize: 0.2 },
    ]);
    expect(n).toBe(0);
    expect(rm.getOpenPositions().length).toBe(1);
  });

  it('never exceeds max open positions when syncing', () => {
    const rm = new RiskManager(mockConnector(), { ...defaultRiskConfig, maxOpenPositions: 2 });
    const n = rm.syncOpenPositions([
      { symbol: 'A', side: 'BUY', entryPrice: 100, positionSize: 0.001 },
      { symbol: 'B', side: 'BUY', entryPrice: 100, positionSize: 0.001 },
      { symbol: 'C', side: 'BUY', entryPrice: 100, positionSize: 0.001 },
    ]);
    expect(n).toBe(2);
    expect(rm.getOpenPositions().length).toBe(2);
  });

  it('blocks a one-click trade for a symbol synced from the exchange', async () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    rm.syncOpenPositions([
      { symbol: 'BTC/USDT:USDT', side: 'BUY', entryPrice: 50000, positionSize: 0.1 },
    ]);
    const res = await rm.validateManualOrder('BTC/USDT:USDT', 'BUY', 0.01, 50000);
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/already exists/);
  });
});

describe('One-click manual order validation', () => {
  it('caps a requested amount that exceeds allocated capital', async () => {
    const rm = new RiskManager(mockConnector(10000), {
      ...defaultRiskConfig,
      capitalAllocationPercent: 10,
      leverage: 5,
    });
    // allocated = 1000; margin for 1 BTC @ 50000 = 10000 >> 1000.
    const res = await rm.validateManualOrder('BTC/USDT:USDT', 'BUY', 1, 50000);
    expect(res.allowed).toBe(true);
    expect(res.cappedAmount).toBeCloseTo(0.1, 8); // (1000 * 5) / 50000
  });

  it('rejects when a position already exists for the symbol', async () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    rm.openPosition({
      symbol: 'BTC/USDT:USDT',
      side: 'BUY',
      entryPrice: 50000,
      positionSize: 0.001,
      stopLoss: 49000,
      takeProfit: 51000,
      timestamp: Date.now(),
    });
    const res = await rm.validateManualOrder('BTC/USDT:USDT', 'BUY', 0.001, 50000);
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/already exists/);
  });

  it('rejects when max open positions is reached', async () => {
    const rm = new RiskManager(mockConnector(), { ...defaultRiskConfig, maxOpenPositions: 3 });
    for (const sym of ['A', 'B', 'C']) {
      rm.openPosition({
        symbol: sym,
        side: 'BUY',
        entryPrice: 100,
        positionSize: 0.001,
        stopLoss: 99,
        takeProfit: 101,
        timestamp: Date.now(),
      });
    }
    const res = await rm.validateManualOrder('D', 'BUY', 0.001, 100);
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/max open positions/);
  });

  it('rejects when the daily loss limit is breached', async () => {
    const rm = new RiskManager(mockConnector(), {
      ...defaultRiskConfig,
      capitalAllocationPercent: 10,
      maxDailyLoss: 0.05,
    });
    rm.openPosition({
      symbol: 'BTC/USDT:USDT',
      side: 'BUY',
      entryPrice: 50000,
      positionSize: 0.001,
      stopLoss: 49000,
      takeProfit: 51000,
      timestamp: Date.now(),
    });
    rm.closePosition('BTC/USDT:USDT', -60); // -60 <= -50 (5% of allocated 1000)
    const res = await rm.validateManualOrder('ETH/USDT:USDT', 'BUY', 0.001, 100);
    expect(res.allowed).toBe(false);
    expect(res.reason).toMatch(/daily loss limit/);
  });

  it('rejects an invalid amount', async () => {
    const rm = new RiskManager(mockConnector(), defaultRiskConfig);
    const res = await rm.validateManualOrder('BTC/USDT:USDT', 'BUY', 0, 50000);
    expect(res.allowed).toBe(false);
  });
});
