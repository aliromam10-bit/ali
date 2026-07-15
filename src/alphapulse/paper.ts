import { type IStrategy } from '../strategy/types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { computeMetrics } from './ranking';
import { type BacktestConfig, type BacktestReport } from './types';

function toSanitized(candles: RawCandle[]): SanitizedData {
  return { trades: [], orderBook: null, candles, flags: [] };
}

interface PaperState {
  strategy: IStrategy;
  position: { side: 'BUY' | 'SELL'; entry: number; sl: number; tp: number; bars: number } | null;
  pending: { side: 'BUY' | 'SELL' } | null;
  returns: number[];
  equity: number;
  equityCurve: number[];
  lastTs: number;
}

/**
 * Simulates candidate strategies on a live (or recently fetched) candle stream
 * WITHOUT sending any orders. Used as the mandatory paper-trading gate before a
 * strategy is allowed to trade with real funds. State is preserved across
 * updates so positions span multiple ticks.
 */
export class PaperTrader {
  private states = new Map<string, PaperState>();
  private readonly cfg: BacktestConfig;
  private readonly symbol: string;

  constructor(strategies: IStrategy[], cfg: BacktestConfig, symbol: string) {
    this.cfg = cfg;
    this.symbol = symbol;
    for (const s of strategies) {
      this.states.set(s.name, {
        strategy: s,
        position: null,
        pending: null,
        returns: [],
        equity: cfg.initialCapital,
        equityCurve: [cfg.initialCapital],
        lastTs: -1,
      });
    }
  }

  /** Feed the latest candles; only bars newer than the last seen are processed. */
  async update(candles: RawCandle[]): Promise<void> {
    const ordered = [...candles].sort((a, b) => a.timestamp - b.timestamp);
    for (const state of this.states.values()) {
      for (let i = 0; i < ordered.length; i++) {
        const candle = ordered[i];
        if (candle.timestamp <= state.lastTs) continue;
        await this.step(state, ordered, i);
      }
      const last = ordered[ordered.length - 1];
      if (last) state.lastTs = last.timestamp;
    }
  }

  private async step(state: PaperState, ordered: RawCandle[], i: number): Promise<void> {
    const candle = ordered[i];

    if (state.pending && !state.position) {
      const entry = candle.open;
      const slDist = (entry * this.cfg.stopLossPercent) / 100;
      const tpDist = (entry * this.cfg.takeProfitPercent) / 100;
      state.position = {
        side: state.pending.side,
        entry,
        sl: state.pending.side === 'BUY' ? entry - slDist : entry + slDist,
        tp: state.pending.side === 'BUY' ? entry + tpDist : entry - tpDist,
        bars: 0,
      };
      state.pending = null;
    }

    if (state.position) {
      state.position.bars++;
      const p = state.position;
      const hitSl = p.side === 'BUY' ? candle.low <= p.sl : candle.high >= p.sl;
      const hitTp = p.side === 'BUY' ? candle.high >= p.tp : candle.low <= p.tp;
      let exit = 0;
      let closed = false;
      if (hitSl) {
        exit = p.sl;
        closed = true;
      } else if (hitTp) {
        exit = p.tp;
        closed = true;
      } else if (p.bars >= this.cfg.maxBarsOpen) {
        exit = candle.close;
        closed = true;
      }
      if (closed) {
        const dir = p.side === 'BUY' ? 1 : -1;
        const gross = (exit - p.entry) * dir;
        const fee = (p.entry + exit) * this.cfg.feeRate;
        const pnl = gross - fee;
        state.returns.push(pnl);
        state.equity += pnl;
        state.equityCurve.push(state.equity);
        state.position = null;
      }
    }

    if (!state.position && !state.pending) {
      const window = ordered.slice(0, i + 1);
      const sig = await Promise.resolve(state.strategy.evaluate(this.symbol, toSanitized(window)));
      if (sig && sig.type !== 'HOLD' && sig.confidence >= this.cfg.minConfidence) {
        state.pending = { side: sig.type };
      }
    }
  }

  getReports(): BacktestReport[] {
    return [...this.states.values()].map((s) => {
      const metrics = computeMetrics(s.returns, s.equityCurve);
      return {
        strategyName: s.strategy.name,
        version: 1,
        trades: s.returns.length,
        equityCurve: s.equityCurve,
        returns: s.returns,
        metrics,
        validation: { passed: false, reasons: ['paper stage'], metrics, trades: s.returns.length },
      } as BacktestReport;
    });
  }
}
