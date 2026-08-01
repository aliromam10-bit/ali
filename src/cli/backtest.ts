/**
 * Offline backtesting / optimization CLI.
 *
 * Runs the production strategy ensemble (and any candidate variants) through the
 * shared `BacktestRunner`, Walk-Forward Optimization, and a Monte Carlo risk
 * simulation over historically fetched OHLCV. Fully read-only — it never places
 * an order or touches the exchange beyond public market-data fetches.
 *
 * Usage:
 *   npm run backtest -- [SYMBOL] [TIMEFRAME] [LIMIT]
 *   npx ts-node src/cli/backtest.ts BTC/USDT:USDT 15m 1500
 *
 * Defaults: BTC/USDT:USDT, 15m, 1500 candles.
 */
import { BybitConnector } from '../exchange';
import { loadConfig } from '../config';
import { StrategyEngine } from '../strategy/engine';
import { defaultTradingConfig } from '../config/trading';
import {
  EmaCrossoverStrategy,
  MacdCrossoverStrategy,
  RsiMeanReversionStrategy,
  StochasticMomentumStrategy,
  RocMomentumStrategy,
  BollingerReversionStrategy,
  VwapReversionStrategy,
  AtrBreakoutStrategy,
  VolumeBreakoutStrategy,
  MultiTimeframeConfirmationStrategy,
  CandlePatternStrategy,
  ChartPatternStrategy,
} from '../strategy';
import { ConfirmationStrategy } from '../strategy/confirmations';
import { libraryStrategies } from '../strategy/library';
import { BacktestRunner } from '../alphapulse/backtest-runner';
import { walkForwardOptimize } from '../backtest/walk-forward';
import { monteCarlo } from '../backtest/monte-carlo';
import { computeMetrics } from '../alphapulse/ranking';
import { type BacktestConfig } from '../alphapulse/types';
import { type RawCandle } from '../data/types';
import { type IStrategy, type TradeSignal } from '../strategy/types';
import { type SanitizedData } from '../data/types';
import { logger } from '../utils';

/**
 * Adapter that lets the full strategy ensemble (consensus engine) be replayed
 * by the single-strategy backtester. It simply forwards the engine's consensus
 * signal, so the backtest reflects exactly what the live bot would have traded.
 */
class EnsembleStrategyAdapter implements IStrategy {
  readonly name = 'ensemble';
  constructor(private readonly engine: StrategyEngine) {}
  async evaluate(symbol: string, data: SanitizedData): Promise<TradeSignal | null> {
    const vote = await this.engine.evaluate(symbol, data);
    return vote.signal;
  }
}

function toRawCandles(rows: number[][]): RawCandle[] {
  return rows.map((r) => ({
    open: r[1],
    high: r[2],
    low: r[3],
    close: r[4],
    volume: r[5],
    timestamp: r[0],
  }));
}

async function main(): Promise<void> {
  const symbol = process.argv[2] ?? 'BTC/USDT:USDT';
  const timeframe = process.argv[3] ?? '15m';
  const limit = Number(process.argv[4] ?? '1500');

  logger.info('BACKTEST CLI', { symbol, timeframe, limit });
  const config = loadConfig();
  const connector = new BybitConnector(config);

  let rows: number[][];
  try {
    rows = await connector.fetchOHLCV(symbol, timeframe, limit);
  } catch (err) {
    logger.error('Failed to fetch historical candles', { error: (err as Error).message });
    process.exit(1);
    return;
  }
  if (!rows || rows.length < 120) {
    logger.error('Not enough historical data to backtest', { rows: rows?.length ?? 0 });
    process.exit(1);
    return;
  }
  const candles = toRawCandles(rows);
  logger.info('Fetched candles', { count: candles.length });

  const backtestCfg: BacktestConfig = {
    initialCapital: 1000,
    stopLossPercent: 1.5,
    takeProfitPercent: 3,
    feeRate: 0.00055,
    minTrades: 20,
    minConfidence: 0.8,
    maxBarsOpen: 48,
  };

  const strategies: IStrategy[] = [
    new EmaCrossoverStrategy(),
    new MacdCrossoverStrategy(),
    new RsiMeanReversionStrategy(),
    new StochasticMomentumStrategy(),
    new RocMomentumStrategy(),
    new BollingerReversionStrategy(),
    new VwapReversionStrategy(),
    new AtrBreakoutStrategy(),
    new VolumeBreakoutStrategy(),
    new MultiTimeframeConfirmationStrategy(connector, defaultTradingConfig),
    new ConfirmationStrategy(),
    new CandlePatternStrategy(),
    new ChartPatternStrategy(),
    ...libraryStrategies,
  ];

  const engine = new StrategyEngine(symbol, strategies, defaultTradingConfig);
  const ensemble = new EnsembleStrategyAdapter(engine);
  const runner = new BacktestRunner();

  // 1) Base backtest over the full window using the live strategy ensemble.
  const report = await runner.run(ensemble, candles, symbol, backtestCfg, 'ensemble', 1, {
    slippagePercent: 0.0005,
    breakevenStop: true,
    trailingStop: true,
    partialTakeProfit: true,
    orderFlowExit: true,
  });
  const metrics = computeMetrics(report.returns, report.equityCurve);
  logger.info('BACKTEST', {
    trades: report.trades,
    profitFactor: +metrics.profitFactor.toFixed(2),
    winRate: +metrics.winRate.toFixed(2),
    maxDrawdown: +(metrics.maxDrawdown * 100).toFixed(1) + '%',
    compositeScore: +metrics.compositeScore.toFixed(2),
    passed: report.validation.passed,
    reasons: report.validation.reasons,
  });
  console.log(
    `\n[BACKTEST] trades=${report.trades} PF=${metrics.profitFactor.toFixed(2)} ` +
      `winRate=${(metrics.winRate * 100).toFixed(0)}% maxDD=${(metrics.maxDrawdown * 100).toFixed(1)}% ` +
      `composite=${metrics.compositeScore.toFixed(2)} passed=${report.validation.passed}`,
  );
  if (!report.validation.passed) {
    console.log(`  rejected: ${report.validation.reasons.join('; ')}`);
  }

  // 2) Walk-Forward Optimization to test generalization (no overfitting).
  const wfo = walkForwardOptimize(
    candles,
    symbol,
    { trainSize: 400, testSize: 200, minOosScore: 0.4 },
    backtestCfg,
    () => [ensemble],
    runner,
  );
  logger.info('WALK-FORWARD', {
    folds: wfo.folds.length,
    averageOosScore: +wfo.averageOosScore.toFixed(2),
    oosHitRate: +wfo.oosHitRate.toFixed(2),
    robust: wfo.robust,
    bestParameterHint: wfo.bestParameterHint,
  });
  console.log(
    `[WALK-FORWARD] folds=${wfo.folds.length} avgOOS=${wfo.averageOosScore.toFixed(2)} ` +
      `hitRate=${wfo.oosHitRate.toFixed(2)} robust=${wfo.robust}`,
  );

  // 3) Monte Carlo risk simulation over the realized return series.
  const mc = monteCarlo(report.returns, {
    iterations: 500,
    blockSize: 3,
    initialCapital: 1000,
    seed: 0xc0ffee,
  });
  logger.info('MONTE-CARLO', {
    profitProbability: +mc.profitProbability.toFixed(2),
    medianFinalEquity: +mc.medianFinalEquity.toFixed(0),
    worstDrawdown: +(mc.worstDrawdown * 100).toFixed(1) + '%',
  });
  console.log(
    `[MONTE-CARLO] profitProb=${mc.profitProbability.toFixed(2)} ` +
      `medianEquity=${mc.medianFinalEquity.toFixed(0)} worstDD=${(mc.worstDrawdown * 100).toFixed(1)}%`,
  );

  process.exit(0);
}

main().catch((err) => {
  logger.error('Backtest CLI crashed', { error: (err as Error).message });
  process.exit(1);
});
