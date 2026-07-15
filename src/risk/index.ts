import { type BybitConnector } from '../exchange';
import { logger, logTrade, logRiskRejection } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import type { TradeSignal } from '../strategy/types';
import {
  type ApprovedTradeSignal,
  type RiskConfig,
  type RiskEvaluation,
  type TradeRecord,
  defaultRiskConfig,
} from './types';

export function computeStopLossPrice(side: string, entryPrice: number, slPercent: number): number {
  return side === 'BUY' ? entryPrice * (1 - slPercent) : entryPrice * (1 + slPercent);
}

export function computeTakeProfitPrice(side: string, entryPrice: number, stopLoss: number): number {
  const riskDistance = Math.abs(entryPrice - stopLoss) / entryPrice;
  const tpDistance = riskDistance * 2;
  return side === 'BUY' ? entryPrice * (1 + tpDistance) : entryPrice * (1 - tpDistance);
}

export class RiskManager {
  private readonly config: RiskConfig;
  private readonly connector: BybitConnector;
  private readonly feed: ReasoningFeed;
  private dailyPnl = 0;
  private openPositions: TradeRecord[] = [];
  private currentDay: string = '';

  constructor(connector: BybitConnector, config: RiskConfig = defaultRiskConfig) {
    this.connector = connector;
    this.config = config;
    this.feed = ReasoningFeed.getInstance();
  }

  async evaluate(
    signal: TradeSignal,
    entryPrice: number,
  ): Promise<RiskEvaluation & { approvedSignal?: ApprovedTradeSignal }> {
    const balance = await this.fetchUsdtBalance();
    if (balance === null) {
      logger.info('RISK CHECK', {
        symbol: signal.symbol,
        approved: false,
        reason: 'unable to fetch balance',
      });
      return { approved: false, reason: 'unable to fetch balance' };
    }

    this.checkDayReset();

    const checks = [
      this.checkConfidence(signal),
      this.checkMaxOpenPositions(),
      this.checkDailyLoss(balance),
    ];

    for (const check of checks) {
      if (!check.approved) {
        this.feed.push('RISK', `❌ Risk manager REJECTED — ${check.reason}`, signal.symbol);
        logger.info('RISK CHECK', { symbol: signal.symbol, approved: false, reason: check.reason });
        return check;
      }
    }

    const stopLoss = this.computeStopLoss(signal.type, entryPrice);
    const takeProfit = computeTakeProfitPrice(signal.type, entryPrice, stopLoss);
    const positionSize = this.computePositionSize(balance, entryPrice, stopLoss);
    const riskAmount = balance * this.config.maxRiskPerTrade;

    if (positionSize <= 0) {
      logger.info('RISK CHECK', {
        symbol: signal.symbol,
        approved: false,
        reason: 'position size is zero or negative',
      });
      this.feed.push(
        'RISK',
        `❌ Risk manager REJECTED — position size zero or negative`,
        signal.symbol,
      );
      return { approved: false, reason: 'position size is zero or negative' };
    }

    const positionValueUsd = positionSize * entryPrice;
    if (positionValueUsd < this.config.minPositionSizeUsd) {
      logger.info('RISK CHECK', {
        symbol: signal.symbol,
        approved: false,
        reason: `position value below minimum`,
      });
      this.feed.push(
        'RISK',
        `❌ Risk manager REJECTED — position value $${positionValueUsd.toFixed(4)} below minimum $${this.config.minPositionSizeUsd}`,
        signal.symbol,
      );
      return {
        approved: false,
        reason: `position value $${positionValueUsd.toFixed(4)} below minimum $${this.config.minPositionSizeUsd}`,
      };
    }

    const approvedSignal: ApprovedTradeSignal = {
      ...signal,
      positionSize,
      stopLoss,
      takeProfit,
      riskAmount,
    };

    logger.info('Signal approved by risk manager', {
      symbol: signal.symbol,
      direction: signal.type,
      positionSize,
      stopLoss,
      takeProfit,
    });

    this.feed.push(
      'RISK',
      `✅ Risk manager: position size ${positionSize.toFixed(8)} ($${(positionSize * entryPrice).toFixed(2)}) based on ${(this.config.maxRiskPerTrade * 100).toFixed(0)}% risk, SL $${stopLoss.toFixed(2)}, TP $${takeProfit.toFixed(2)}`,
      signal.symbol,
    );

    logger.info('RISK CHECK', {
      symbol: signal.symbol,
      approved: true,
      direction: signal.type,
      positionSize,
      stopLoss,
      takeProfit,
    });

    return { approved: true, approvedSignal };
  }

  openPosition(record: TradeRecord): void {
    this.openPositions.push(record);
    logTrade({
      event: 'open',
      symbol: record.symbol,
      side: record.side,
      entryPrice: record.entryPrice,
      positionSize: record.positionSize,
      stopLoss: record.stopLoss,
      takeProfit: record.takeProfit,
    });
  }

  closePosition(symbol: string, realizedPnl: number): void {
    const idx = this.openPositions.findIndex((p) => p.symbol === symbol);
    if (idx === -1) return;

    const [removed] = this.openPositions.splice(idx, 1);
    this.dailyPnl += realizedPnl;
    logTrade({
      event: 'close',
      symbol: removed.symbol,
      side: removed.side,
      entryPrice: removed.entryPrice,
      positionSize: removed.positionSize,
      pnl: realizedPnl,
      exitReason: realizedPnl >= 0 ? 'take_profit' : 'stop_loss',
    });
  }

  getOpenPositions(): TradeRecord[] {
    return [...this.openPositions];
  }

  getDailyPnl(): number {
    return this.dailyPnl;
  }

  getConfig(): RiskConfig {
    return { ...this.config };
  }

  private checkConfidence(signal: TradeSignal): RiskEvaluation {
    if (signal.confidence < this.config.minConfidence) {
      logRiskRejection({
        reason: 'low_confidence',
        signalType: signal.type,
        symbol: signal.symbol,
      });
      return {
        approved: false,
        reason: `confidence ${signal.confidence} below minimum ${this.config.minConfidence}`,
      };
    }
    return { approved: true };
  }

  private checkMaxOpenPositions(): RiskEvaluation {
    if (this.openPositions.length >= this.config.maxOpenPositions) {
      logRiskRejection({ reason: 'max_positions_reached', signalType: '', symbol: '' });
      return {
        approved: false,
        reason: `max open positions (${this.config.maxOpenPositions}) reached`,
      };
    }
    return { approved: true };
  }

  private checkDailyLoss(balance: number): RiskEvaluation {
    const maxLoss = balance * this.config.maxDailyLoss;
    if (this.dailyPnl <= -maxLoss) {
      logRiskRejection({ reason: 'daily_loss_limit', signalType: '', symbol: '' });
      return {
        approved: false,
        reason: `daily loss limit of ${this.config.maxDailyLoss * 100}% breached (${this.dailyPnl} USDT)`,
      };
    }
    return { approved: true };
  }

  private computeStopLoss(side: string, entryPrice: number): number {
    return computeStopLossPrice(side, entryPrice, this.config.defaultStopLossPercent);
  }

  private computePositionSize(balance: number, entryPrice: number, stopLoss: number): number {
    const riskAmount = balance * this.config.maxRiskPerTrade;
    const priceDistance = Math.abs(entryPrice - stopLoss);
    if (priceDistance === 0) return 0;
    const rawSize = riskAmount / priceDistance;
    const maxSizeByBalance = balance / entryPrice;
    return Math.min(rawSize, maxSizeByBalance);
  }

  private async fetchUsdtBalance(): Promise<number | null> {
    try {
      const balance = await this.connector.fetchBalance();
      const account = (balance.info as any)?.result?.list?.[0];
      if (account?.totalAvailableBalance != null) {
        return Number(account.totalAvailableBalance);
      }
      const usdt = balance.USDT;
      if (!usdt) {
        logger.warn('Risk: no USDT balance found');
        return null;
      }
      return (usdt.free ?? 0) + (usdt.used ?? 0);
    } catch (err) {
      logger.error('Risk: fetchUsdtBalance failed', { error: (err as Error).message });
      return null;
    }
  }

  private checkDayReset(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (this.currentDay !== today) {
      this.currentDay = today;
      this.dailyPnl = 0;
      logger.info('Daily P&L reset for new trading day', { date: today });
    }
  }
}
