import { type BacktestTrade, type BacktestEquityPoint, type BacktestMetrics } from './types';

export function computeMetrics(
  trades: BacktestTrade[],
  equityCurve: BacktestEquityPoint[],
  initialCapital: number,
): BacktestMetrics {
  const finalEquity =
    equityCurve.length > 0 ? equityCurve[equityCurve.length - 1].equity : initialCapital;
  const totalReturn = finalEquity - initialCapital;
  const totalReturnPercent = initialCapital > 0 ? totalReturn / initialCapital : 0;

  const winningTrades = trades.filter((t) => t.pnl > 0);
  const losingTrades = trades.filter((t) => t.pnl <= 0);
  const totalTrades = trades.length;

  const winRate = totalTrades > 0 ? winningTrades.length / totalTrades : 0;

  const avgWin =
    winningTrades.length > 0
      ? winningTrades.reduce((s, t) => s + t.pnl, 0) / winningTrades.length
      : 0;

  const avgLoss =
    losingTrades.length > 0 ? losingTrades.reduce((s, t) => s + t.pnl, 0) / losingTrades.length : 0;

  const grossProfit = winningTrades.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losingTrades.reduce((s, t) => s + t.pnl, 0));
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;

  const maxDrawdown = equityCurve.reduce((max, p) => Math.max(max, p.drawdown), 0);
  const maxDrawdownPercent = equityCurve.reduce((max, p) => Math.max(max, p.drawdownPercent), 0);

  const returns = equityCurve.map((p, i) => {
    if (i === 0) return 0;
    const prev = equityCurve[i - 1].equity;
    return prev > 0 ? (p.equity - prev) / prev : 0;
  });

  const meanReturn = returns.length > 0 ? returns.reduce((s, r) => s + r, 0) / returns.length : 0;
  const variance =
    returns.length > 1
      ? returns.reduce((s, r) => s + (r - meanReturn) ** 2, 0) / (returns.length - 1)
      : 0;
  const stddev = Math.sqrt(variance);
  const sharpeRatio = stddev > 0 ? (meanReturn / stddev) * Math.sqrt(365 * 24 * 60) : 0;

  return {
    totalReturn: +totalReturn.toFixed(2),
    totalReturnPercent: +totalReturnPercent.toFixed(4),
    winRate: +winRate.toFixed(4),
    maxDrawdown: +maxDrawdown.toFixed(2),
    maxDrawdownPercent: +maxDrawdownPercent.toFixed(4),
    sharpeRatio: +sharpeRatio.toFixed(4),
    totalTrades,
    winningTrades: winningTrades.length,
    losingTrades: losingTrades.length,
    avgWin: +avgWin.toFixed(2),
    avgLoss: +avgLoss.toFixed(2),
    profitFactor: +profitFactor.toFixed(4),
    finalEquity: +finalEquity.toFixed(2),
  };
}

export function computeEquityCurve(
  trades: BacktestTrade[],
  initialCapital: number,
  candleTimestamps: number[],
): BacktestEquityPoint[] {
  const curve: BacktestEquityPoint[] = [];
  let equity = initialCapital;
  let peak = initialCapital;
  const closedTrades: BacktestTrade[] = [];

  for (let i = 0; i < candleTimestamps.length; i++) {
    const ts = candleTimestamps[i];

    while (closedTrades.length < trades.length && trades[closedTrades.length].exitTimestamp <= ts) {
      const trade = trades[closedTrades.length];
      equity += trade.pnl;
      closedTrades.push(trade);
    }

    if (equity > peak) peak = equity;
    const drawdown = peak - equity;
    const drawdownPercent = peak > 0 ? drawdown / peak : 0;

    curve.push({
      timestamp: ts,
      equity: +equity.toFixed(2),
      drawdown: +drawdown.toFixed(2),
      drawdownPercent: +drawdownPercent.toFixed(4),
    });
  }

  return curve;
}
