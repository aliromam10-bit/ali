import { type IStrategy } from '../strategy/types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { computeMetrics } from './ranking';
import { tTestPValue } from './metrics';
import { type BacktestConfig, type BacktestReport, type ValidationResult } from './types';
import { computeOrderFlow } from '../analysis/order-flow';
import { detectLiquidity } from '../analysis/liquidity';
import { defaultPartialTpLadder, computePartialTpLevels } from '../risk/exit-strategies';

function toSanitized(candles: RawCandle[]): SanitizedData {
  return { trades: [], orderBook: null, candles, flags: [] };
}

/**
 * Optional advanced fill/exit model layered on top of the base replay. Every
 * option is OFF by default so the canonical AlphaPulse backtest is unchanged;
 * enabling them makes the simulation realistic (slippage + adaptive exits).
 */
export interface AdvancedBacktestOptions {
  /** Per-trade adverse slippage as a fraction of price (simulated bad fill). */
  slippagePercent?: number;
  /** Move SL to breakeven once price reaches +1R. */
  breakevenStop?: boolean;
  /** Trail the SL behind price once at breakeven (locks in profit). */
  trailingStop?: boolean;
  /** Scale out via the 3-tier partial take-profit ladder. */
  partialTakeProfit?: boolean;
  /** Exit early on order-flow (CVD) divergence or a liquidity stop-hunt. */
  orderFlowExit?: boolean;
}

interface Position {
  side: 'BUY' | 'SELL';
  entry: number;
  sl: number;
  tp: number;
  bars: number;
  baseRisk: number;
  beTriggered: boolean;
  partialIdx: number;
}

/**
 * Event-driven backtester that replays a strategy over historical OHLCV and
 * simulates entries/exits using fixed SL/TP (plus optional advanced fills).
 * It reuses the *real* strategy signal logic (strategy.evaluate) so backtests
 * reflect live behavior. Fully read-only — never touches the exchange.
 * Includes a statistical-significance gate (trade count, profit factor, win
 * rate, drawdown, composite, t-test p).
 */
export class BacktestRunner {
  async run(
    strategy: IStrategy,
    candles: RawCandle[],
    symbol: string,
    cfg: BacktestConfig,
    name: string = strategy.name,
    version = 1,
    advanced: AdvancedBacktestOptions = {},
  ): Promise<BacktestReport> {
    const slip = advanced.slippagePercent ?? 0;
    const returns: number[] = [];
    let equity = cfg.initialCapital;
    const equityCurve: number[] = [equity];
    let position: Position | null = null;
    let pending: { side: 'BUY' | 'SELL' } | null = null;
    let partialTpCloses = 0;
    let orderFlowExits = 0;
    let totalSlippage = 0;
    let fills = 0;

    const warmup = 50;
    for (let i = warmup; i < candles.length; i++) {
      const candle = candles[i];

      // Entry fill (apply adverse slippage to the entry price when enabled).
      if (pending && !position) {
        const slipAmt = candle.open * slip;
        const entry = pending.side === 'BUY' ? candle.open + slipAmt : candle.open - slipAmt;
        const slDist = (entry * cfg.stopLossPercent) / 100;
        const tpDist = (entry * cfg.takeProfitPercent) / 100;
        position = {
          side: pending.side,
          entry,
          sl: pending.side === 'BUY' ? entry - slDist : entry + slDist,
          tp: pending.side === 'BUY' ? entry + tpDist : entry - tpDist,
          bars: 0,
          baseRisk: Math.abs(slDist),
          beTriggered: false,
          partialIdx: 0,
        };
        pending = null;
        totalSlippage += slipAmt;
        fills++;
      }

      if (position) {
        position.bars++;
        const p = position;
        const dir = p.side === 'BUY' ? 1 : -1;
        let exit = 0;
        let closed = false;

        const hitSl = p.side === 'BUY' ? candle.low <= p.sl : candle.high >= p.sl;
        const hitTp = p.side === 'BUY' ? candle.high >= p.tp : candle.low <= p.tp;

        if (hitSl) {
          exit = p.sl;
          closed = true;
        } else if (hitTp) {
          exit = p.tp;
          closed = true;
        } else {
          // Advanced exit model: breakeven + trailing + partial TP + order flow.
          const price = candle.close;
          const profitDist = p.side === 'BUY' ? price - p.entry : p.entry - price;
          if (advanced.breakevenStop && !p.beTriggered && profitDist >= p.baseRisk) {
            p.sl =
              p.side === 'BUY'
                ? p.entry * (1 - Math.max(slip, 0.001))
                : p.entry * (1 + Math.max(slip, 0.001));
            p.beTriggered = true;
          }
          if (p.beTriggered && advanced.trailingStop) {
            const trailDist = p.baseRisk * 1.5;
            const cand = p.side === 'BUY' ? price - trailDist : price + trailDist;
            if (p.side === 'BUY' ? cand > p.sl : cand < p.sl) p.sl = cand;
          }
          if (advanced.partialTakeProfit && profitDist >= p.baseRisk && p.partialIdx < 3) {
            const ladder = defaultPartialTpLadder();
            const levels = computePartialTpLevels(p.side, p.entry, p.baseRisk, ladder);
            const lvl = levels[p.partialIdx];
            if (lvl && (p.side === 'BUY' ? price >= lvl.price : price <= lvl.price)) {
              const frac = lvl.fraction;
              const gross = (price - p.entry) * dir * frac;
              const fee = (p.entry + price) * cfg.feeRate * frac;
              const pnl = gross - fee;
              returns.push(pnl);
              equity += pnl;
              equityCurve.push(equity);
              partialTpCloses++;
              p.partialIdx++;
            }
          }
          if (advanced.orderFlowExit && p.bars % 5 === 0) {
            const flow = computeOrderFlow(candles.slice(Math.max(0, i - 29), i + 1), 30);
            const liq = detectLiquidity(candles.slice(Math.max(0, i - 59), i + 1), {
              lookback: 30,
            });
            const divBear = flow?.diverging && p.side === 'BUY' && (flow.netDelta ?? 0) < 0;
            const divBull = flow?.diverging && p.side === 'SELL' && (flow.netDelta ?? 0) > 0;
            if (divBear || divBull || (liq.lastStopHunt && liq.bias !== dir)) {
              exit = price;
              closed = true;
              orderFlowExits++;
            }
          }
          if (p.bars >= cfg.maxBarsOpen && !closed) {
            exit = candle.close;
            closed = true;
          }
        }

        if (closed) {
          const gross = (exit - p.entry) * dir;
          const fee = (p.entry + exit) * cfg.feeRate;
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
    const report: BacktestReport = {
      strategyName: name,
      version,
      trades: returns.length,
      equityCurve,
      returns,
      metrics,
      validation,
    };
    // Surface advanced-mode counters when that model was active.
    if (advanced.partialTakeProfit || advanced.orderFlowExit) {
      (report as BacktestReport & { advanced?: unknown }).advanced = {
        partialTpCloses,
        orderFlowExits,
        avgSlippage: fills > 0 ? totalSlippage / fills : 0,
      };
    }
    return report;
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
