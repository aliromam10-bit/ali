export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function computePnl(
  side: 'BUY' | 'SELL',
  entryPrice: number,
  exitPrice: number,
  positionSize: number,
): number {
  return side === 'BUY'
    ? (exitPrice - entryPrice) * positionSize
    : (entryPrice - exitPrice) * positionSize;
}

export function computeVolatility(closes: number[]): number {
  if (closes.length < 2) return 0;
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    returns.push(Math.abs(closes[i] - closes[i - 1]) / closes[i - 1]);
  }
  return returns.reduce((a, b) => a + b, 0) / returns.length;
}
