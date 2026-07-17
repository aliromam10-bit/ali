import { describe, it, expect, vi } from 'vitest';
import { RiskManager } from '../src/risk';
import { defaultRiskConfig, type RiskConfig } from '../src/risk/types';
import type { BybitConnector } from '../src/exchange';
import type { TradeSignal } from '../src/strategy/types';

function makeSignal(overrides: Partial<TradeSignal> = {}): TradeSignal {
  return {
    symbol: 'BTC/USDT:USDT',
    type: 'BUY',
    confidence: 0.9,
    timestamp: Date.now(),
    strategy: 'engine_vote',
    id: `sig:${Math.random()}`,
    metadata: {},
    ...overrides,
  } as TradeSignal;
}

function makeConnector(balance: number, markets?: Record<string, unknown>): BybitConnector {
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
    fetchMarkets: vi
      .fn()
      .mockResolvedValue(
        markets ??
          ({
            'BTC/USDT:USDT': {
              limits: { amount: { min: 0.0001 }, cost: { min: 5 } },
              precision: { amount: 4 },
              info: { symbol: 'BTC/USDT:USDT' },
            },
          } as unknown as Record<string, unknown>),
      ),
  } as unknown as BybitConnector;
}

const liveConfig: RiskConfig = {
  ...defaultRiskConfig,
  demo: false,
  minConfidence: 0.85,
};

const demoConfig: RiskConfig = {
  ...defaultRiskConfig,
  demo: true,
  minConfidence: 0.85,
  minConfidenceDemo: 0.7,
};

describe('AI confidence threshold: Demo vs Live', () => {
  it('DEMO approves a 72% confidence signal (below 85% Live threshold, above 70% Demo)', async () => {
    const rm = new RiskManager(makeConnector(10000), demoConfig);
    const res = await rm.evaluate(makeSignal({ confidence: 0.72 }), 50000);
    expect(res.approved).toBe(true);
  });

  it('DEMO still rejects a 65% confidence signal (below 70% Demo threshold)', async () => {
    const rm = new RiskManager(makeConnector(10000), demoConfig);
    const res = await rm.evaluate(makeSignal({ confidence: 0.65 }), 50000);
    expect(res.approved).toBe(false);
    expect(res.reason).toMatch(/DEMO minimum 70%/);
  });

  it('LIVE rejects an 82% confidence signal (below strict 85% threshold)', async () => {
    const rm = new RiskManager(makeConnector(10000), liveConfig);
    const res = await rm.evaluate(makeSignal({ confidence: 0.82 }), 50000);
    expect(res.approved).toBe(false);
    expect(res.reason).toMatch(/LIVE minimum 85%/);
  });

  it('LIVE approves an 86% confidence signal', async () => {
    const rm = new RiskManager(makeConnector(10000), liveConfig);
    const res = await rm.evaluate(makeSignal({ confidence: 0.86 }), 50000);
    expect(res.approved).toBe(true);
  });

  it('LIVE remains strict even at exactly 84.9%', async () => {
    const rm = new RiskManager(makeConnector(10000), liveConfig);
    const res = await rm.evaluate(makeSignal({ confidence: 0.849 }), 50000);
    expect(res.approved).toBe(false);
  });
});

describe('Position sizing never yields zero or negative quantity', () => {
  it('produces a positive, leverage-capped quantity for a normal BTC trade', async () => {
    const rm = new RiskManager(makeConnector(10000), demoConfig);
    const res = await rm.evaluate(makeSignal(), 50000);
    expect(res.approved).toBe(true);
    const qty = res.approvedSignal!.positionSize;
    expect(qty).toBeGreaterThan(0);
    // Notional must not exceed allocated * leverage (10000 * 5 = 50000).
    expect(qty * 50000).toBeLessThanOrEqual(10000 * demoConfig.leverage + 1e-6);
    // Quantity respects the exchange qty step (precision 4 -> rounded).
    expect(qty).toBeCloseTo(Number(qty.toFixed(4)), 8);
  });

  it('enforces the exchange minimum order quantity so the trade stays valid', async () => {
    const markets = {
      'BTC/USDT:USDT': {
        limits: { amount: { min: 0.01 }, cost: { min: 100 } },
        precision: { amount: 3 },
        info: { symbol: 'BTC/USDT:USDT' },
      },
    } as unknown as Record<string, unknown>;
    const rm = new RiskManager(makeConnector(10000, markets), demoConfig);
    const res = await rm.evaluate(makeSignal(), 50000);
    expect(res.approved).toBe(true);
    // Min qty 0.01 must be honored even though the risk-based size is smaller.
    expect(res.approvedSignal!.positionSize).toBeGreaterThanOrEqual(0.01 - 1e-9);
  });

  it('never returns zero/negative for a tiny-cap high-price coin', async () => {
    const markets = {
      'XYZ/USDT:USDT': {
        limits: { amount: { min: 0.01 }, cost: { min: 1 } },
        precision: { amount: 2 },
        info: { symbol: 'XYZ/USDT:USDT' },
      },
    } as unknown as Record<string, unknown>;
    const rm = new RiskManager(makeConnector(500), demoConfig);
    const res = await rm.evaluate(makeSignal({ symbol: 'XYZ/USDT:USDT' }), 1234.56);
    expect(res.approved).toBe(true);
    expect(res.approvedSignal!.positionSize).toBeGreaterThan(0);
  });

  it('handles a missing symbol-filter gracefully and still returns a positive size', async () => {
    const rm = new RiskManager(makeConnector(10000, {}), demoConfig);
    const res = await rm.evaluate(makeSignal(), 50000);
    expect(res.approved).toBe(true);
    expect(res.approvedSignal!.positionSize).toBeGreaterThan(0);
  });

  it('regression: step-rounding must NOT floor a valid trade to zero', async () => {
    // Small balance + high price -> risk-based size (0.002) is below one step
    // (0.01). The old code floored it to 0 and rejected. It must now fall
    // back to the exchange minimum valid quantity.
    const markets = {
      'BTC/USDT:USDT': {
        limits: { amount: { min: 0.01 }, cost: { min: 5 } },
        precision: { amount: 2 },
        info: { symbol: 'BTC/USDT:USDT' },
      },
    } as unknown as Record<string, unknown>;
    const rm = new RiskManager(makeConnector(100, markets), demoConfig);
    const res = await rm.evaluate(makeSignal(), 50000);
    expect(res.approved).toBe(true);
    expect(res.approvedSignal!.positionSize).toBeGreaterThan(0);
    expect(res.approvedSignal!.positionSize).toBeCloseTo(0.01, 8);
  });
});
