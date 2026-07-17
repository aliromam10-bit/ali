export interface SuperTrendResult {
  trend: 'up' | 'down';
  value: number;
  direction: number;
}

import { atr as computeATR } from '../strategy/indicators';

export function supertrend(
  high: number[],
  low: number[],
  close: number[],
  period = 10,
  multiplier = 3,
): SuperTrendResult[] {
  const result: SuperTrendResult[] = [];
  if (close.length < period + 1) return result;

  const atrValues = computeATR(high, low, close, period);

  let prevUpper = 0;
  let prevLower = 0;
  let prevDirection = 1;

  for (let i = period; i < close.length; i++) {
    const hl2 = (high[i] + low[i]) / 2;
    const atrIdx = i - period;
    const atr = atrIdx < atrValues.length ? atrValues[atrIdx] : atrValues[atrValues.length - 1];

    let upper = hl2 + multiplier * atr;
    let lower = hl2 - multiplier * atr;

    if (i > period) {
      upper = prevUpper === 0 || close[i - 1] > prevUpper ? Math.max(upper, prevUpper) : upper;
      lower = prevLower === 0 || close[i - 1] < prevLower ? Math.min(lower, prevLower) : lower;
    }

    let direction = prevDirection;
    if (close[i] > prevUpper && prevDirection !== 1) direction = 1;
    else if (close[i] < prevLower && prevDirection !== -1) direction = -1;

    result.push({
      trend: direction === 1 ? 'up' : 'down',
      value: direction === 1 ? lower : upper,
      direction,
    });

    prevUpper = upper;
    prevLower = lower;
    prevDirection = direction;
  }

  return result;
}
