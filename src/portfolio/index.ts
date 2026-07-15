import { type RiskManager } from '../risk';
import { ReasoningFeed } from '../reasoning/feed';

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

  constructor(riskManager: RiskManager) {
    this.riskManager = riskManager;
    this.feed = ReasoningFeed.getInstance();
  }

  recordPnl(pnl: number): void {
    this.weeklyPnlAccum += pnl;
    this.monthlyPnlAccum += pnl;
    if (Date.now() - this.weekStart > 7 * 24 * 60 * 60 * 1000) {
      this.weeklyPnlAccum = pnl;
      this.weekStart = Date.now();
    }
    if (Date.now() - this.monthStart > 30 * 24 * 60 * 60 * 1000) {
      this.monthlyPnlAccum = pnl;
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
    };
  }

  private countCorrelatedPositions(positions: PortfolioState['positions']): number {
    if (positions.length < 2) return 0;
    let correlated = 0;
    const symbols = positions.map((p) => p.symbol);

    for (let i = 0; i < symbols.length; i++) {
      for (let j = i + 1; j < symbols.length; j++) {
        const baseI = symbols[i].replace('/USDT:USDT', '').replace('USDT', '');
        const baseJ = symbols[j].replace('/USDT:USDT', '').replace('USDT', '');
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
    return { allowed: true };
  }

  async getTotalExposure(): Promise<number> {
    return (await this.getState()).positions.reduce((s, p) => s + p.size * p.currentPrice, 0);
  }
}
