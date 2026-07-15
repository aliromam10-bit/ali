export interface IchimokuResult {
  tenkanSen: number;
  kijunSen: number;
  senkouSpanA: number;
  senkouSpanB: number;
  chikouSpan: number;
  cloudBullish: boolean;
  tkCrossBullish: boolean;
}

export function ichimoku(
  high: number[],
  low: number[],
  close: number[],
  conversionPeriod = 9,
  basePeriod = 26,
  spanBPeriod = 52,
  displacement = 26,
): IchimokuResult | null {
  if (close.length < spanBPeriod + displacement) return null;

  const last = close.length - 1;

  const tenkanSen = (max(high, conversionPeriod, last) + min(low, conversionPeriod, last)) / 2;
  const kijunSen = (max(high, basePeriod, last) + min(low, basePeriod, last)) / 2;
  const senkouSpanA = (tenkanSen + kijunSen) / 2;
  const senkouSpanB = (max(high, spanBPeriod, last) + min(low, spanBPeriod, last)) / 2;

  const chikouIndex = last - displacement;
  const chikouSpan = chikouIndex >= 0 ? close[chikouIndex] : close[0];

  const cloudBullish = senkouSpanA > senkouSpanB;
  const tkCrossBullish = tenkanSen > kijunSen;

  return {
    tenkanSen,
    kijunSen,
    senkouSpanA,
    senkouSpanB,
    chikouSpan,
    cloudBullish,
    tkCrossBullish,
  };
}

function max(values: number[], period: number, index: number): number {
  let m = -Infinity;
  const start = Math.max(0, index - period + 1);
  for (let i = start; i <= index; i++) {
    if (values[i] > m) m = values[i];
  }
  return m;
}

function min(values: number[], period: number, index: number): number {
  let m = Infinity;
  const start = Math.max(0, index - period + 1);
  for (let i = start; i <= index; i++) {
    if (values[i] < m) m = values[i];
  }
  return m;
}
