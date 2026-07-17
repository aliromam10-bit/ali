import { type IStrategy } from '../strategy/types';
import { type RawCandle } from '../data/types';
import { computeMetrics } from '../alphapulse/ranking';
import { tTestPValue } from '../alphapulse/metrics';
import {
  type BacktestConfig,
  type BacktestReport,
  type ValidationResult,
} from '../alphapulse/types';
import { computeOrderFlow } from '../analysis/order-flow';
import { detectLiquidity } from '../analysis/liquidity';
import { defaultPartialTpLadder, computePartialTpLevels } from '../risk/exit-strategies';

export interface AdvancedBacktestConfig extends BacktestConfig {
  /** Per-trade slippage as a fraction of price (simulated adverse fill). */
  slippagePercent: number;
  /** Enable trailing stop (locks in profit once in profit). */
  trailingStop: boolean;
  /** Enable the 3-tier partial take-profit ladder. */
  partialTakeProfit: boolean;
  /** Move SL to breakeven after +1R. */
  breakevenStop: boolean;
  /** Use order-flow/CVD divergence as an early exit trigger. */
  orderFlowExit: boolean;
}

export const defaultAdvancedBacktestConfig: AdvancedBacktestConfig = {
  initialCapital: 1000,
  stopLossPercent: 1.5,
  takeProfitPercent: 3,
  feeRate: 0.00055,
  minTrades: 20,
  minConfidence: 0.8,
  maxBarsOpen: 48,
  slippagePercent: 0.0005,
  trailingStop: true,
  partialTakeProfit: true,
  breakevenStop: true,
  orderFlowExit: true,
};

export interface AdvancedBacktestReport extends BacktestReport {
  config: AdvancedBacktestConfig;
  /** Number of trades closed via partial TP scaling. */
  partialTpCloses: number;
  /** Number of trades exited early on order-flow divergence. */
  orderFlowExits: number;
  /** Effective average slippage paid (quote). */
  avgSlippage: number;
}

/**
 * Advanced event-driven backtester. Extends the classic replay with:
 *  - configurable slippage + fees (realistic fills),
 *  - ATR/volatility stop-loss and dynamic TP,
 *  - trailing stop + breakeven,
 *  - 3-tier partial take-profit scaling,
 *  - order-flow (CVD divergence) early-exit signal.
 *
 * It REUSES the live `IStrategy.evaluate` signal logic and the shared
 * `computeMetrics`/`tTestPValue` ranking, so backtests reflect production
 * behavior. Fully read-only — never touches the exchange.
 */
export class AdvancedBacktestEngine {
  async run(
    strategy: IStrategy,
    candles: RawCandle[],
    symbol: string,
    cfg: AdvancedBacktestConfig,
    name: string = strategy.name,
  ): Promise<AdvancedBacktestReport> {
    const returns: number[] = [];
    const equityCurve: number[] = [cfg.initialCapital];
    let equity = cfg.initialCapital;
    let position: {
      side: 'BUY' | 'SELL';
      entry: number;
      sl: number;
      tp: number;
      bars: number;
      baseRisk: number;
      beTriggered: boolean;
      partialIdx: number;
    } | null = null;
    let pending: { side: 'BUY' | 'SELL' } | null = null;
    const slip = cfg.slippagePercent;
    let partialTpCloses = 0;
    let orderFlowExits = 0;
    let totalSlippage = 0;
    let fills = 0;
    const warmup = 50;

    for (let i = warmup; i < candles.length; i++) {
      const candle = candles[i];

      // Entry fill (apply adverse slippage to the entry price).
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
          // Trailing / breakeven / partial TP.
          const price = candle.close;
          const profitDist = p.side === 'BUY' ? price - p.entry : p.entry - price;
          if (cfg.breakevenStop && !p.beTriggered && profitDist >= p.baseRisk) {
            const be = p.side === 'BUY' ? p.entry * (1 - slip) : p.entry * (1 + slip);
            p.sl = be;
            p.beTriggered = true;
          }
          if (p.beTriggered && cfg.trailingStop) {
            const trailDist = p.baseRisk * 1.5;
            const cand = p.side === 'BUY' ? price - trailDist : price + trailDist;
            if (p.side === 'BUY' ? cand > p.sl : cand < p.sl) p.sl = cand;
          }
          if (cfg.partialTakeProfit && profitDist >= p.baseRisk && p.partialIdx < 3) {
            const ladder = defaultPartialTpLadder();
            const levels = computePartialTpLevels(p.side, p.entry, p.baseRisk, ladder);
            const lvl = levels[p.partialIdx];
            if (lvl && (p.side === 'BUY' ? price >= lvl.price : price <= lvl.price)) {
              // Partial close: realize a fraction of the PnL, keep rest open.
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
          // Order-flow divergence early exit.
          if (cfg.orderFlowExit && p.bars % 5 === 0) {
            const flow = computeOrderFlow(candles.slice(Math.max(0, i - 29), i + 1), 30);
            const liq = detectLiquidity(candles.slice(Math.max(0, i - 59), i + 1), {
              lookback: 30,
            });
            const divBear = flow?.diverging && p.side === 'BUY' && flow.netDelta < 0;
            const divBull = flow?.diverging && p.side === 'SELL' && flow.netDelta > 0;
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
        const sig = await Promise.resolve(
          strategy.evaluate(symbol, { trades: [], orderBook: null, candles: window, flags: [] }),
        );
        if (sig && sig.type !== 'HOLD' && sig.confidence >= cfg.minConfidence) {
          pending = { side: sig.type };
        }
      }
    }

    const metrics = computeMetrics(returns, equityCurve);
    const validation: ValidationResult = {
      passed: true,
      reasons: [],
      metrics,
      trades: returns.length,
    };
    // Reuse the production validation gate.
    if (returns.length < cfg.minTrades) validation.reasons.push(`insufficient trades`);
    if (metrics.profitFactor <= 1) validation.reasons.push(`profit factor <=1`);
    if (metrics.maxDrawdown > 0.3) validation.reasons.push(`max dd >30%`);
    const p = tTestPValue(returns);
    if (p > 0.05) validation.reasons.push(`not significant p=${p.toFixed(3)}`);
    validation.passed = validation.reasons.length === 0;

    return {
      strategyName: name,
      version: 1,
      trades: returns.length,
      equityCurve,
      returns,
      metrics,
      validation,
      config: cfg,
      partialTpCloses,
      orderFlowExits,
      avgSlippage: fills > 0 ? totalSlippage / fills : 0,
    };
  }
}
