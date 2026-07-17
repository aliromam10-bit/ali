import { type TradeRecord } from '../risk/types';
import { type RiskManager } from '../risk';
import { type BybitConnector } from '../exchange';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { riskDistance } from '../risk/exit-strategies';

export interface ScalingConfig {
  /** Maximum number of scale-in additions per position. */
  maxScaleIns: number;
  /** Scale-in only when price has moved favorably by this R multiple. */
  scaleInRMultiple: number;
  /** Each scale-in adds this fraction of the ORIGINAL size. */
  scaleInFraction: number;
  /** Maximum total exposure multiple of the original size (e.g. 2 = 2x). */
  maxExposureMultiple: number;
  /** Enable scale-out via partial TP (handled by PositionMonitor too). */
  scaleOutEnabled: boolean;
}

export const defaultScalingConfig: ScalingConfig = {
  maxScaleIns: 2,
  scaleInRMultiple: 1,
  scaleInFraction: 0.5,
  maxExposureMultiple: 2,
  scaleOutEnabled: true,
};

/**
 * Smart position scaling: adds to winning positions (scale-in) at favorable R
 * multiples and never exceeds a configured exposure ceiling. Scale-outs are
 * performed by the PositionMonitor (partial TP) — this class owns scale-IN and
 * the aggregate exposure bookkeeping so risk is always capped.
 */
export class PositionScaler {
  private readonly connector: BybitConnector;
  private readonly riskManager: RiskManager;
  private readonly config: ScalingConfig;
  private readonly feed: ReasoningFeed;
  private readonly scaleInCount = new Map<string, number>();

  constructor(
    connector: BybitConnector,
    riskManager: RiskManager,
    config: ScalingConfig = defaultScalingConfig,
  ) {
    this.connector = connector;
    this.riskManager = riskManager;
    this.config = config;
    this.feed = ReasoningFeed.getInstance();
  }

  forget(symbol: string): void {
    this.scaleInCount.delete(symbol);
  }

  /**
   * Evaluates a single open position for a scale-in opportunity. Returns the
   * added base quantity (0 if none). Reuses `RiskManager` exposure caps and the
   * trailing-stop math for consistency.
   */
  async evaluateScaleIn(pos: TradeRecord, currentPrice: number): Promise<number> {
    if (!pos.stopLoss || !pos.takeProfit) return 0;
    const done = this.scaleInCount.get(pos.symbol) ?? 0;
    if (done >= this.config.maxScaleIns) return 0;

    const baseRisk = riskDistance(pos.entryPrice, pos.stopLoss);
    if (baseRisk <= 0) return 0;
    const isLong = pos.side === 'BUY';
    const favorable = isLong ? currentPrice - pos.entryPrice : pos.entryPrice - currentPrice;
    if (favorable < baseRisk * this.config.scaleInRMultiple) return 0;

    // Exposure ceiling check against the risk manager's open positions.
    const open = this.riskManager.getOpenPositions();
    const same = open.find((p) => p.symbol === pos.symbol) ?? pos;
    const currentTotal = same.positionSize;
    const proposed = currentTotal * (1 + this.config.scaleInFraction);
    if (proposed > pos.positionSize * this.config.maxExposureMultiple) return 0;

    try {
      const addQty = pos.positionSize * this.config.scaleInFraction;
      const result = await this.connector.scaleInPosition(pos.symbol, pos.side, addQty);
      if (result.ok && result.filledQty > 0) {
        this.scaleInCount.set(pos.symbol, done + 1);
        // Reflect the larger size in the risk manager's bookkeeping.
        same.positionSize = currentTotal + result.filledQty;
        this.feed.push(
          'RISK',
          `📈 Scaled IN ${pos.symbol} — added ${result.filledQty.toFixed(6)} (total ${same.positionSize.toFixed(6)}), now ${done + 1}/${this.config.maxScaleIns}`,
          pos.symbol,
        );
        logger.info('PositionScaler: scaled in', {
          symbol: pos.symbol,
          added: result.filledQty,
          totalSize: same.positionSize,
        });
        return result.filledQty;
      }
      logger.warn('PositionScaler: scale-in rejected', {
        symbol: pos.symbol,
        error: result.message,
      });
    } catch (err) {
      logger.warn('PositionScaler: scale-in failed', {
        symbol: pos.symbol,
        error: (err as Error).message,
      });
    }
    return 0;
  }

  getScaleInCount(symbol: string): number {
    return this.scaleInCount.get(symbol) ?? 0;
  }
}
