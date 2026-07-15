export function ema(values: number[], period: number): number[] {
  const result: number[] = [];
  const multiplier = 2 / (period + 1);
  let prevEma = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  result.push(prevEma);
  for (let i = period; i < values.length; i++) {
    prevEma = (values[i] - prevEma) * multiplier + prevEma;
    result.push(prevEma);
  }
  return result;
}

export function sma(values: number[], period: number): number[] {
  const result: number[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period - 1) {
      result.push(sum / period);
      sum -= values[i - period + 1];
    }
  }
  return result;
}

export function rsi(values: number[], period = 14): number[] {
  if (values.length < period + 1) return [];
  const changes: number[] = [];
  for (let i = 1; i < values.length; i++) changes.push(values[i] - values[i - 1]);
  const rsiValues: number[] = [];
  let avgGain = 0,
    avgLoss = 0;
  for (let i = 0; i < changes.length; i++) {
    const gain = changes[i] > 0 ? changes[i] : 0;
    const loss = changes[i] < 0 ? Math.abs(changes[i]) : 0;
    if (i < period) {
      avgGain += gain;
      avgLoss += loss;
      if (i === period - 1) {
        avgGain /= period;
        avgLoss /= period;
        rsiValues.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
      }
      continue;
    }
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    rsiValues.push(avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  }
  return rsiValues;
}

export function macd(
  values: number[],
  fast = 12,
  slow = 26,
  signal = 9,
): { macdLine: number[]; signalLine: number[]; histogram: number[] } {
  const fastEma = ema(values, fast);
  const slowEma = ema(values, slow);
  const offset = slow - fast;
  const macdLine: number[] = [];
  for (let i = offset; i < fastEma.length; i++) {
    macdLine.push(fastEma[i] - slowEma[i - offset]);
  }
  const signalLine = ema(macdLine, signal);
  const histogram: number[] = [];
  const sigOffset = signal - 1;
  for (let i = sigOffset; i < macdLine.length; i++) {
    histogram.push(macdLine[i] - signalLine[i - sigOffset]);
  }
  return { macdLine, signalLine, histogram };
}

export function adx(high: number[], low: number[], close: number[], period = 14): number[] {
  const tr: number[] = [];
  const plusDM: number[] = [];
  const minusDM: number[] = [];
  for (let i = 1; i < close.length; i++) {
    tr.push(
      Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1])),
    );
    const upMove = high[i] - high[i - 1];
    const downMove = low[i - 1] - low[i];
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
  }
  const atr = ema(tr, period);
  const smoothedPlus = ema(plusDM, period);
  const smoothedMinus = ema(minusDM, period);
  const diPlus: number[] = [];
  const diMinus: number[] = [];
  const dx: number[] = [];
  for (let i = 0; i < atr.length; i++) {
    if (atr[i] === 0) {
      diPlus.push(0);
      diMinus.push(0);
      dx.push(0);
      continue;
    }
    const p = (smoothedPlus[i] / atr[i]) * 100;
    const m = (smoothedMinus[i] / atr[i]) * 100;
    diPlus.push(p);
    diMinus.push(m);
    dx.push(p + m === 0 ? 0 : (Math.abs(p - m) / (p + m)) * 100);
  }
  return sma(dx, period);
}

export function stochastic(
  high: number[],
  low: number[],
  close: number[],
  period = 14,
  smoothK = 3,
  smoothD = 3,
): { k: number[]; d: number[] } {
  const rawK: number[] = [];
  for (let i = period - 1; i < close.length; i++) {
    let hh = -Infinity,
      ll = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (high[j] > hh) hh = high[j];
      if (low[j] < ll) ll = low[j];
    }
    rawK.push(hh === ll ? 50 : ((close[i] - ll) / (hh - ll)) * 100);
  }
  const k = sma(rawK, smoothK);
  const d = sma(k, smoothD);
  return { k, d };
}

export function roc(values: number[], period = 10): number[] {
  const result: number[] = [];
  for (let i = period; i < values.length; i++) {
    result.push(
      values[i - period] === 0 ? 0 : ((values[i] - values[i - period]) / values[i - period]) * 100,
    );
  }
  return result;
}

export function bollinger(
  values: number[],
  period = 20,
  stdDev = 2,
): { middle: number[]; upper: number[]; lower: number[] } {
  const middle = sma(values, period);
  const upper: number[] = [];
  const lower: number[] = [];
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    sumSq += values[i] ** 2;
    if (i >= period - 1) {
      const mean = sum / period;
      const variance = sumSq / period - mean ** 2;
      const std = Math.sqrt(Math.max(variance, 0));
      upper.push(mean + stdDev * std);
      lower.push(mean - stdDev * std);
      sum -= values[i - period + 1];
      sumSq -= values[i - period + 1] ** 2;
    }
  }
  return { middle, upper, lower };
}

export function atr(high: number[], low: number[], close: number[], period = 14): number[] {
  const tr: number[] = [];
  for (let i = 1; i < close.length; i++) {
    tr.push(
      Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1])),
    );
  }
  return ema(tr, period);
}

export function obv(close: number[], volume: number[]): number[] {
  if (close.length === 0) return [];
  const result: number[] = [volume[0] ?? 0];
  for (let i = 1; i < close.length; i++) {
    const vol = volume[i] ?? 0;
    if (close[i] > close[i - 1]) result.push(result[i - 1] + vol);
    else if (close[i] < close[i - 1]) result.push(result[i - 1] - vol);
    else result.push(result[i - 1]);
  }
  return result;
}

export function stddev(values: number[], period: number): number[] {
  const result: number[] = [];
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    sumSq += values[i] ** 2;
    if (i >= period - 1) {
      const mean = sum / period;
      const variance = sumSq / period - mean ** 2;
      result.push(Math.sqrt(Math.max(variance, 0)));
      sum -= values[i - period + 1];
      sumSq -= values[i - period + 1] ** 2;
    }
  }
  return result;
}
