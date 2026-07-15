import { type IStrategy } from '../strategy/types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { computeMetrics } from './ranking';
import { tTestPValue } from './metrics';
import { type BacktestConfig, type BacktestReport, type ValidationResult } from './types';

function toSanitized(candles: RawCandle[]): SanitizedData {
  return { trades: [], orderBook: null, candles, flags: [] };
}

/**
 * Event-driven backtester that replays a strategy over historical OHLCV and
 * simulates entries/exits using fixed SL/TP. It reuses the *real* strategy
 * signal logic (strategy.evaluate) so backtests reflect live behavior. Fully
 * read-only — never touches the exchange. Includes a statistical-significance
 * gate (trade count, profit factor, win rate, drawdown, composite, t-test p).
 */
export class BacktestRunner {
  async run(
    strategy: IStrategy,
    candles: RawCandle[],
    symbol: string,
    cfg: BacktestConfig,
    name: string = strategy.name,
    version = 1,
  ): Promise<BacktestReport> {
    const returns: number[] = [];
    let equity = cfg.initialCapital;
    const equityCurve: number[] = [equity];
    let position: {
      side: 'BUY' | 'SELL';
      entry: number;
      sl: number;
      tp: number;
      bars: number;
    } | null = null;
    let pending: { side: 'BUY' | 'SELL' } | null = null;

    const warmup = 50;
    for (let i = warmup; i < candles.length; i++) {
      const candle = candles[i];

      if (pending && !position) {
        const entry = candle.open;
        const slDist = (entry * cfg.stopLossPercent) / 100;
        const tpDist = (entry * cfg.takeProfitPercent) / 100;
        position = {
          side: pending.side,
          entry,
          sl: pending.side === 'BUY' ? entry - slDist : entry + slDist,
          tp: pending.side === 'BUY' ? entry + tpDist : entry - tpDist,
          bars: 0,
        };
        pending = null;
      }

      if (position) {
        position.bars++;
        const hitSl =
          position.side === 'BUY' ? candle.low <= position.sl : candle.high >= position.sl;
        const hitTp =
          position.side === 'BUY' ? candle.high >= position.tp : candle.low <= position.tp;
        let exit = 0;
        let closed = false;
        if (hitSl) {
          exit = position.sl;
          closed = true;
        } else if (hitTp) {
          exit = position.tp;
          closed = true;
        } else if (position.bars >= cfg.maxBarsOpen) {
          exit = candle.close;
          closed = true;
        }
        if (closed) {
          const dir = position.side === 'BUY' ? 1 : -1;
          const gross = (exit - position.entry) * dir;
          const fee = (position.entry + exit) * cfg.feeRate;
          const pnl = gross - fee;
          returns.push(pnl);
          equity += pnl;
          equityCurve.push(equity);
          position = null;
        }
      }

      if (!position && !pending) {
        const window = candles.slice(0, i + 1);
        const sig = await Promise.resolve(strategy.evaluate(symbol, toSanitized(window)));
        if (sig && sig.type !== 'HOLD' && sig.confidence >= cfg.minConfidence) {
          pending = { side: sig.type };
        }
      }
    }

    const metrics = computeMetrics(returns, equityCurve);
    const validation = this.validate(returns, metrics, cfg);
    return {
      strategyName: name,
      version,
      trades: returns.length,
      equityCurve,
      returns,
      metrics,
      validation,
    };
  }

  /** Parallel backtests across many strategies/candidates (Promise.all). */
  async runParallel(
    jobs: {
      strategy: IStrategy;
      candles: RawCandle[];
      symbol: string;
      name?: string;
      version?: number;
    }[],
    cfg: BacktestConfig,
  ): Promise<BacktestReport[]> {
    return Promise.all(
      jobs.map((j) => this.run(j.strategy, j.candles, j.symbol, cfg, j.name, j.version)),
    );
  }

  private validate(
    returns: number[],
    metrics: ReturnType<typeof computeMetrics>,
    cfg: BacktestConfig,
  ): ValidationResult {
    const reasons: string[] = [];
    if (returns.length < cfg.minTrades)
      reasons.push(`insufficient trades: ${returns.length} < ${cfg.minTrades}`);
    if (metrics.profitFactor <= 1) reasons.push(`profit factor ${metrics.profitFactor} <= 1`);
    if (metrics.winRate < 0.4)
      reasons.push(`win rate ${(metrics.winRate * 100).toFixed(0)}% < 40%`);
    if (metrics.maxDrawdown > 0.3)
      reasons.push(`max drawdown ${(metrics.maxDrawdown * 100).toFixed(0)}% > 30%`);
    if (metrics.compositeScore < 0.4)
      reasons.push(`composite score ${metrics.compositeScore} < 0.4`);
    const p = tTestPValue(returns);
    if (p > 0.05) reasons.push(`not statistically significant (p=${p.toFixed(3)})`);
    return { passed: reasons.length === 0, reasons, metrics, trades: returns.length };
  }
}
