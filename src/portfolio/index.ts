import { type RiskManager } from '../risk';
import { ReasoningFeed } from '../reasoning/feed';
import { baseFromSymbol, pearson } from '../utils';

export interface PortfolioState {
  totalEquity: number;
  allocatedCapital: number;
  usedMargin: number;
  availableMargin: number;
  totalRisk: number;
  dailyPnl: number;
  weeklyPnl: number;
  monthlyPnl: number;
  openPositionCount: number;
  maxOpenPositions: number;
  positions: Array<{
    symbol: string;
    side: string;
    size: number;
    entryPrice: number;
    currentPrice: number;
    pnl: number;
    pnlPercent: number;
    riskAmount: number;
    riskPercent: number;
    marginUsed: number;
  }>;
  portfolioRiskPercent: number;
  diversificationScore: number;
  correlatedPositions: number;
  /** Total notional exposure across all open positions (USD). */
  totalExposureUsd: number;
  /** Maximum total notional exposure allowed (USD); 0 = uncapped. */
  maxTotalExposureUsd: number;
}

export interface PortfolioRiskConfig {
  /** Hard cap on total notional exposure (USD). 0 disables the cap. */
  maxTotalExposureUsd: number;
  /** Return-correlation threshold above which new positions are blocked (0..1). */
  correlationThreshold: number;
  /** Minimum samples required before the historical correlation filter applies. */
  correlationMinSamples: number;
}

export class PortfolioManager {
  private riskManager: RiskManager;
  private feed: ReasoningFeed;
  private tickers: Map<string, number> = new Map();
  private updateCallbacks: Array<(state: PortfolioState) => void> = [];
  private weekStart = Date.now();
  private monthStart = Date.now();
  private weeklyPnlAccum = 0;
  private monthlyPnlAccum = 0;
  private maxTotalExposureUsd = 0;
  private correlationThreshold = 0.8;
  private correlationMinSamples = 30;
  private returnSeries: Map<string, number[]> = new Map();
  private lastPrice: Map<string, number> = new Map();

  constructor(riskManager: RiskManager, config?: Partial<PortfolioRiskConfig>) {
    this.riskManager = riskManager;
    this.feed = ReasoningFeed.getInstance();
    if (config?.maxTotalExposureUsd !== undefined) {
      this.maxTotalExposureUsd = Math.max(0, config.maxTotalExposureUsd);
    }
    if (config?.correlationThreshold !== undefined) {
      this.correlationThreshold = Math.max(0, Math.min(1, config.correlationThreshold));
    }
    if (config?.correlationMinSamples !== undefined) {
      this.correlationMinSamples = Math.max(2, config.correlationMinSamples);
    }
  }

  /** Updates the max total exposure cap at runtime (USD). */
  setMaxTotalExposureUsd(value: number): void {
    this.maxTotalExposureUsd = Math.max(0, value);
  }

  getMaxTotalExposureUsd(): number {
    return this.maxTotalExposureUsd;
  }

  recordPnl(pnl: number): void {
    this.weeklyPnlAccum += pnl;
    this.monthlyPnlAccum += pnl;
    if (Date.now() - this.weekStart > 7 * 24 * 60 * 60 * 1000) {
      this.weeklyPnlAccum = 0;
      this.weekStart = Date.now();
    }
    if (Date.now() - this.monthStart > 30 * 24 * 60 * 60 * 1000) {
      this.monthlyPnlAccum = 0;
      this.monthStart = Date.now();
    }
  }

  onUpdate(cb: (state: PortfolioState) => void): void {
    this.updateCallbacks.push(cb);
  }

  updateTicker(symbol: string, price: number): void {
    this.tickers.set(symbol, price);
  }

  async getState(): Promise<PortfolioState> {
    const config = this.riskManager.getConfig();
    const status = this.riskManager.getStatus();
    const positions = this.riskManager.getOpenPositions();
    const balance = await this.riskManager.getBalance();

    const totalEquity = balance?.totalEquity ?? 0;
    const allocatedCapital = totalEquity * (config.capitalAllocationPercent / 100);
    const leverage = config.leverage || 1;

    let usedMargin = 0;
    let totalRisk = 0;

    const positionDetails = positions.map((p) => {
      const curPrice = this.tickers.get(p.symbol) ?? p.entryPrice;
      const pnl =
        p.side === 'BUY'
          ? (curPrice - p.entryPrice) * p.positionSize
          : (p.entryPrice - curPrice) * p.positionSize;
      const positionValue = p.positionSize * curPrice;
      const marginUsed = positionValue / leverage;
      const riskAmount = positionValue * config.maxRiskPerTrade;
      const riskPercent = allocatedCapital > 0 ? (riskAmount / allocatedCapital) * 100 : 0;
      const pnlPercent = p.entryPrice > 0 ? (pnl / (p.entryPrice * p.positionSize)) * 100 : 0;

      usedMargin += marginUsed;
      totalRisk += riskAmount;

      return {
        symbol: p.symbol,
        side: p.side,
        size: p.positionSize,
        entryPrice: p.entryPrice,
        currentPrice: curPrice,
        pnl,
        pnlPercent,
        riskAmount,
        riskPercent,
        marginUsed,
      };
    });

    const portfolioRiskPercent = allocatedCapital > 0 ? (totalRisk / allocatedCapital) * 100 : 0;
    const totalExposureUsd = positionDetails.reduce((s, p) => s + p.size * p.currentPrice, 0);
    const totalPositions = positionDetails.length;
    const correlatedPositions = this.countCorrelatedPositions(positionDetails);
    const diversificationScore =
      totalPositions > 0 ? Math.max(0, 100 - (correlatedPositions / totalPositions) * 50) : 100;

    const dailyPnl = status.dailyPnl;

    return {
      totalEquity,
      allocatedCapital,
      usedMargin,
      availableMargin: allocatedCapital - usedMargin,
      totalRisk,
      dailyPnl,
      weeklyPnl: this.weeklyPnlAccum,
      monthlyPnl: this.monthlyPnlAccum,
      openPositionCount: totalPositions,
      maxOpenPositions: config.maxOpenPositions,
      positions: positionDetails,
      portfolioRiskPercent,
      diversificationScore,
      correlatedPositions,
      totalExposureUsd,
      maxTotalExposureUsd: this.maxTotalExposureUsd,
    };
  }

  private countCorrelatedPositions(positions: PortfolioState['positions']): number {
    if (positions.length < 2) return 0;
    let correlated = 0;
    const symbols = positions.map((p) => p.symbol);

    for (let i = 0; i < symbols.length; i++) {
      for (let j = i + 1; j < symbols.length; j++) {
        const baseI = baseFromSymbol(symbols[i]);
        const baseJ = baseFromSymbol(symbols[j]);
        if (baseI === baseJ) {
          correlated++;
        }
      }
    }
    return correlated;
  }

  async canOpenNewPosition(symbol: string): Promise<{ allowed: boolean; reason?: string }> {
    const state = await this.getState();
    if (state.openPositionCount >= state.maxOpenPositions) {
      return { allowed: false, reason: `max positions (${state.maxOpenPositions}) reached` };
    }
    if (state.positions.some((p) => p.symbol === symbol)) {
      return { allowed: false, reason: `position already exists for ${symbol}` };
    }
    if (state.portfolioRiskPercent > 50) {
      return {
        allowed: false,
        reason: `portfolio risk ${state.portfolioRiskPercent.toFixed(0)}% exceeds limit`,
      };
    }
    if (this.maxTotalExposureUsd > 0 && state.totalExposureUsd > this.maxTotalExposureUsd) {
      return {
        allowed: false,
        reason: `total exposure $${state.totalExposureUsd.toFixed(0)} exceeds cap $${this.maxTotalExposureUsd.toFixed(0)}`,
      };
    }
    const corr = this.correlationBlock(symbol, state);
    if (corr.blocked) {
      return { allowed: false, reason: corr.reason };
    }
    return { allowed: true };
  }

  /**
   * Correlation filter: blocks opening a new position in a symbol that is
   * highly correlated (same base asset or > threshold historical return
   * correlation) with an existing open position. Reuses `baseFromSymbol` and the
   * per-symbol return history maintained here, so no external data is needed.
   */
  private correlationBlock(
    symbol: string,
    state: PortfolioState,
  ): { blocked: boolean; reason?: string } {
    const newBase = baseFromSymbol(symbol);
    for (const p of state.positions) {
      if (baseFromSymbol(p.symbol) === newBase) {
        return {
          blocked: true,
          reason: `symbol ${symbol} is the same base asset as open ${p.symbol} (correlation filter)`,
        };
      }
    }
    // Historical return-correlation check against tracked series.
    const series = this.returnSeries.get(symbol);
    if (series && series.length >= this.correlationMinSamples) {
      for (const p of state.positions) {
        const other = this.returnSeries.get(p.symbol);
        if (!other || other.length < this.correlationMinSamples) continue;
        const rho = pearson(series, other);
        if (rho >= this.correlationThreshold) {
          return {
            blocked: true,
            reason: `${symbol} return-correlation ${rho.toFixed(2)} with ${p.symbol} >= ${this.correlationThreshold} (correlation filter)`,
          };
        }
      }
    }
    return { blocked: false };
  }

  /**
   * Records a per-bar return for a symbol so the correlation filter can build a
   * rolling history. Call this from the trade loop on each price tick.
   */
  recordReturn(symbol: string, price: number): void {
    const prev = this.lastPrice.get(symbol);
    if (prev && prev > 0) {
      const r = (price - prev) / prev;
      const arr = this.returnSeries.get(symbol) ?? [];
      arr.push(r);
      if (arr.length > 200) arr.shift();
      this.returnSeries.set(symbol, arr);
    }
    this.lastPrice.set(symbol, price);
  }

  async getTotalExposure(): Promise<number> {
    return (await this.getState()).positions.reduce((s, p) => s + p.size * p.currentPrice, 0);
  }
}
