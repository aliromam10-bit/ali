import { describe, it, expect, beforeEach } from 'vitest';
import { type IStrategy, type TradeSignal, type SanitizedData, type TradeResult } from '../src/strategy/types';
import { type RawCandle } from '../src/data/types';
import {
  mean,
  stdDev,
  sharpe,
  sortino,
  maxDrawdown,
  calmar,
  winRate,
  profitFactor,
  stability,
  tTestPValue,
} from '../src/alphapulse/metrics';
import { computeMetrics, compositeScore, rankStrategies } from '../src/alphapulse/ranking';
import { RegimeDetector } from '../src/alphapulse/regime';
import { BacktestRunner } from '../src/alphapulse/backtest-runner';
import { ParameterOptimizer } from '../src/alphapulse/optimizer';
import { StrategyEvolver } from '../src/alphapulse/evolver';
import { StrategyRegistry } from '../src/alphapulse/registry';
import { VersionStore } from '../src/alphapulse/version-store';
import { AlphaPulse, type AlphaPulseConfig } from '../src/alphapulse/engine';
import * as os from 'os';
import * as path from 'path';

function candle(close: number, i: number, vol = 1000): RawCandle {
  return {
    timestamp: i * 60_000,
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: vol,
  };
}

function oscillatingCandles(n: number): RawCandle[] {
  const out: RawCandle[] = [];
  for (let i = 0; i < n; i++) out.push(candle(100 + 10 * Math.sin(i / 5), i));
  return out;
}

class AlwaysBuy implements IStrategy {
  readonly name = 'always_buy';
  evaluate(_symbol: string, _data: SanitizedData): TradeSignal {
    return {
      type: 'BUY',
      symbol: _symbol,
      timestamp: Date.now(),
      strategy: this.name,
      confidence: 0.9,
      id: 'x',
      metadata: {},
    };
  }
}

class AlwaysSell implements IStrategy {
  readonly name = 'always_sell';
  evaluate(_symbol: string, _data: SanitizedData): TradeSignal {
    return {
      type: 'SELL',
      symbol: _symbol,
      timestamp: Date.now(),
      strategy: this.name,
      confidence: 0.9,
      id: 'x',
      metadata: {},
    };
  }
}

class UpOnEven implements IStrategy {
  readonly name = 'up_on_even';
  evaluate(symbol: string, data: SanitizedData): TradeSignal | null {
    const c = data.candles[data.candles.length - 1]?.close ?? 0;
    if (c < 105)
      return { type: 'BUY', symbol, timestamp: Date.now(), strategy: this.name, confidence: 0.9, id: 'x', metadata: {} };
    return { type: 'SELL', symbol, timestamp: Date.now(), strategy: this.name, confidence: 0.9, id: 'x', metadata: {} };
  }
}

const backtestCfg = {
  initialCapital: 1000,
  stopLossPercent: 1.5,
  takeProfitPercent: 3,
  feeRate: 0.00055,
  minTrades: 20,
  minConfidence: 0.8,
  maxBarsOpen: 48,
};

describe('alphapulse/metrics', () => {
  it('computes mean/stdDev/sharpe/sortino', () => {
    const r = [0.01, -0.005, 0.02, 0.0, 0.015];
    expect(mean(r)).toBeCloseTo(0.008);
    expect(stdDev(r)).toBeGreaterThan(0);
    expect(sharpe(r)).toBeGreaterThan(0);
    expect(sortino(r)).toBeGreaterThan(0);
  });

  it('maxDrawdown detects the worst peak-to-trough', () => {
    expect(maxDrawdown([100, 120, 90, 110])).toBeCloseTo(0.25);
  });

  it('calmar is 0 when no drawdown', () => {
    expect(calmar([0.01, 0.01, 0.01], [100, 101, 102, 103])).toBe(0);
  });

  it('winRate/profitFactor/stability', () => {
    expect(winRate([1, -1, 1])).toBeCloseTo(2 / 3);
    expect(profitFactor([1, 1, -1])).toBeCloseTo(2);
    expect(stability([0.01, 0.0101, 0.0099])).toBeGreaterThan(0.9);
  });

  it('tTestPValue is small for a clearly positive mean', () => {
    const p = tTestPValue([0.02, 0.03, 0.025, 0.018, 0.022, 0.021]);
    expect(p).toBeLessThan(0.05);
  });

  it('tTestPValue is 1 for a single sample', () => {
    expect(tTestPValue([0.01])).toBe(1);
  });
});

describe('alphapulse/ranking', () => {
  it('computeMetrics returns finite compositeScore', () => {
    const m = computeMetrics([0.01, -0.005, 0.02], [100, 101, 100.5, 102.5]);
    expect(m.compositeScore).toBeGreaterThanOrEqual(0);
    expect(m.compositeScore).toBeLessThanOrEqual(1);
    expect(m.totalTrades).toBe(3);
  });

  it('compositeScore rewards higher sharpe', () => {
    const low = compositeScore({ sharpe: 0, sortino: 0, calmar: 0, maxDrawdown: 0.4, winRate: 0.4, expectancy: 0, stability: 0.1, profitFactor: 1, totalTrades: 10, totalPnl: 0 });
    const high = compositeScore({ sharpe: 2.5, sortino: 3, calmar: 2, maxDrawdown: 0.05, winRate: 0.65, expectancy: 0.01, stability: 0.9, profitFactor: 2, totalTrades: 100, totalPnl: 50 });
    expect(high).toBeGreaterThan(low);
  });

  it('rankStrategies sorts descending', () => {
    const ranked = rankStrategies([
      { name: 'a', version: 1, score: 0.2, metrics: {} as never },
      { name: 'b', version: 1, score: 0.8, metrics: {} as never },
    ]);
    expect(ranked[0].name).toBe('b');
  });
});

describe('alphapulse/regime', () => {
  it('detects a strong uptrend', () => {
    const det = new RegimeDetector();
    const candles: RawCandle[] = [];
    for (let i = 0; i < 60; i++) candles.push(candle(100 + i * 1.5, i));
    expect(det.detect(candles).regime).toBe('trending_up');
  });
  it('detects low volume / flat when volume collapses', () => {
    const det = new RegimeDetector();
    const candles: RawCandle[] = [];
    for (let i = 0; i < 60; i++) candles.push(candle(100, i, i < 50 ? 1000 : 1));
    expect(det.detect(candles).regime).toBe('low_volume');
  });
});

describe('alphapulse/backtest-runner', () => {
  it('runs a strategy and produces metrics + validation', async () => {
    const runner = new BacktestRunner();
    const report = await runner.run(new AlwaysBuy(), oscillatingCandles(200), 'TEST/USDT', backtestCfg);
    expect(report.trades).toBeGreaterThan(0);
    expect(report.metrics.compositeScore).toBeGreaterThanOrEqual(0);
    expect(typeof report.validation.passed).toBe('boolean');
  });

  it('runs backtests in parallel', async () => {
    const runner = new BacktestRunner();
    const reports = await runner.runParallel(
      [
        { strategy: new AlwaysBuy(), candles: oscillatingCandles(150), symbol: 'T' },
        { strategy: new UpOnEven(), candles: oscillatingCandles(150), symbol: 'T' },
      ],
      backtestCfg,
    );
    expect(reports.length).toBe(2);
    expect(reports[0].trades).toBeGreaterThan(0);
  });
});

describe('alphapulse/optimizer', () => {
  it('returns the top-N parameter combos by score', async () => {
    const runner = new BacktestRunner();
    const optimizer = new ParameterOptimizer(runner, oscillatingCandles(160), 'T', backtestCfg);
    const results = await optimizer.optimize(
      () => new AlwaysBuy(),
      { p1: [1, 2], p2: [3, 4] },
      2,
    );
    expect(results.length).toBe(2);
    expect(results[0].report.metrics).toBeDefined();
  });
});

describe('alphapulse/evolver', () => {
  it('composite blends member signals to a consensus', async () => {
    const evolver = new StrategyEvolver();
    const composite = evolver.createComposite('c1', 1, [
      { strategy: new AlwaysBuy(), weight: 1 },
      { strategy: new AlwaysBuy(), weight: 1 },
    ]);
    const sig = await composite.evaluate('T', { trades: [], orderBook: null, candles: [candle(100, 0)], flags: [] });
    expect(sig?.type).toBe('BUY');
  });

  it('buyers outweigh sellers in a composite', async () => {
    const evolver = new StrategyEvolver();
    const composite = evolver.createComposite('c2', 1, [
      { strategy: new AlwaysBuy(), weight: 3 },
      { strategy: new AlwaysSell(), weight: 1 },
    ]);
    const sig = await composite.evaluate('T', { trades: [], orderBook: null, candles: [candle(100, 0)], flags: [] });
    expect(sig?.type).toBe('BUY');
  });

  it('mutate re-weights members toward winners', () => {
    const evolver = new StrategyEvolver();
    const base = evolver.createComposite('c3', 1, [
      { strategy: new AlwaysBuy(), weight: 1 },
      { strategy: new AlwaysSell(), weight: 1 },
    ]);
    const mutated = evolver.mutateComposite(base, 'c3m', 2, new Map([['always_buy', 0.9]]), {
      biasToWinners: true,
    });
    expect(mutated.members[0].weight).toBeGreaterThan(1);
  });
});

describe('alphapulse/registry', () => {
  it('records trades and recomputes metrics', () => {
    const reg = new StrategyRegistry();
    reg.register({
      name: 's1',
      version: 1,
      parentVersion: null,
      status: 'active',
      categories: ['trend'],
      params: {},
      createdAt: Date.now(),
      returns: [],
      metrics: null,
      lastValidatedAt: null,
      lineage: [],
      description: 't',
    });
    reg.recordTrade('s1', 1, 5);
    reg.recordTrade('s1', 1, -2);
    const meta = reg.getLatest('s1');
    expect(meta?.returns.length).toBe(2);
    expect(meta?.metrics?.totalTrades).toBe(2);
  });

  it('tracks version lineage', () => {
    const reg = new StrategyRegistry();
    reg.register({ name: 'v', version: 1, parentVersion: null, status: 'active', categories: [], params: {}, createdAt: 0, returns: [], metrics: null, lastValidatedAt: null, lineage: [], description: '' });
    reg.register({ name: 'v', version: 2, parentVersion: 1, status: 'candidate', categories: [], params: {}, createdAt: 0, returns: [], metrics: null, lastValidatedAt: null, lineage: ['v@v1'], description: '' });
    expect(reg.versions('v').length).toBe(2);
    expect(reg.getLatest('v')?.version).toBe(2);
  });
});

describe('AlphaPulse orchestrator', () => {
  function fakeEngine() {
    const names = new Set<string>(['ema_crossover', 'macd_crossover']);
    const instances = new Map<string, IStrategy>();
    const enabled = new Set<string>(names);
    return {
      getStrategyNames: () => [...names],
      getInstance: (n: string) => instances.get(n),
      addStrategy: (s: IStrategy) => {
        names.add(s.name);
        instances.set(s.name, s);
        enabled.add(s.name);
      },
      setEnabled: (n: string, e: boolean) => {
        if (e) enabled.add(n);
        else enabled.delete(n);
      },
      isEnabled: (n: string) => enabled.has(n),
      _enabled: enabled,
    } as unknown as import('../src/strategy/engine').StrategyEngine;
  }

  function makeConfig(): AlphaPulseConfig {
    return {
      symbol: 'T/USDT',
      backtest: backtestCfg,
      learningIntervalMs: 1_000_000,
      minActiveScore: 0.35,
      minActiveStrategies: 1,
      evolutionIntervalMs: 1_000_000,
      maxCandidates: 4,
    };
  }

  function makePulse(engine: ReturnType<typeof fakeEngine>) {
    const registry = new StrategyRegistry();
    const versionStore = new VersionStore(path.join(os.tmpdir(), `alphapulse-test-${Date.now()}-${Math.random()}`));
    const alpha = new AlphaPulse({
      engine,
      registry,
      versionStore,
      fetchCandles: async () => oscillatingCandles(120),
      config: makeConfig(),
    });
    return { alpha, registry };
  }

  it('initializes baseline strategies as active', () => {
    const { alpha, registry } = makePulse(fakeEngine());
    alpha.init();
    expect(registry.getLatest('ema_crossover')?.status).toBe('active');
    expect(registry.list().length).toBeGreaterThanOrEqual(2);
  });

  it('records live trades into the registry', () => {
    const engine = fakeEngine();
    const { alpha, registry } = makePulse(engine);
    alpha.init();
    const result: TradeResult = {
      symbol: 'T/USDT',
      side: 'BUY',
      entryPrice: 100,
      exitPrice: 110,
      positionSize: 1,
      pnl: 10,
      pnlPercent: 0.1,
      entryTime: 0,
      exitTime: Date.now(),
      exitReason: 'take_profit',
      contributingStrategies: ['ema_crossover'],
      confidence: 0.9,
      indicators: {},
      marketRegime: 'trending_up',
      volatility: 0.01,
      trend: 'bullish',
      volume: 1,
      winLossReason: 'win',
    };
    alpha.recordLiveTrade(result);
    expect(registry.getLatest('ema_crossover')?.returns.length).toBe(1);
  });

  it('produces rankings and reports', () => {
    const { alpha, registry } = makePulse(fakeEngine());
    alpha.init();
    const meta = registry.getLatest('ema_crossover')!;
    registry.recordTrade('ema_crossover', meta.version, 5);
    expect(alpha.getRankings().length).toBeGreaterThan(0);
    const report = alpha.getReport('daily');
    expect(report.period).toBe('daily');
    expect(typeof report.summary).toBe('string');
  });
});
