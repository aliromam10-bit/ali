export interface VolumeProfileResult {
  pocPrice: number;
  pocVolume: number;
  vah: number;
  val: number;
  valueAreaVolume: number;
  totalVolume: number;
  highVolumeNodes: Array<{ price: number; volume: number }>;
  imbalance: 'buy' | 'sell' | 'neutral';
  delta: number;
}

export function volumeProfile(
  high: number[],
  low: number[],
  close: number[],
  volume: number[],
  numBins = 24,
): VolumeProfileResult | null {
  if (high.length < 20) return null;

  const bins = new Map<number, number>();
  const priceRange = Math.max(...high) - Math.min(...low);
  if (priceRange <= 0) return null;
  const binSize = priceRange / numBins;

  let buyVol = 0;
  let sellVol = 0;

  for (let i = 0; i < high.length; i++) {
    const avg = (high[i] + low[i]) / 2;
    const bin = Math.round(avg / (binSize || 1));
    bins.set(bin, (bins.get(bin) ?? 0) + volume[i]);

    if (close[i] > (high[i] + low[i]) / 2) buyVol += volume[i];
    else if (close[i] < (high[i] + low[i]) / 2) sellVol += volume[i];
    else {
      buyVol += volume[i] / 2;
      sellVol += volume[i] / 2;
    }
  }

  const sortedBins = [...bins.entries()].sort((a, b) => b[0] - a[0]);
  const totalVolume = sortedBins.reduce((s, [, v]) => s + v, 0);

  let maxVol = 0;
  let pocBin = 0;
  for (const [bin, vol] of sortedBins) {
    if (vol > maxVol) {
      maxVol = vol;
      pocBin = bin;
    }
  }

  sortedBins.sort((a, b) => b[0] - a[0]);
  const valueAreaTarget = totalVolume * 0.7;
  let valueAreaCum = 0;
  let pocIdx = sortedBins.findIndex(([b]) => b === pocBin);
  if (pocIdx < 0) pocIdx = Math.floor(sortedBins.length / 2);

  let upperIdx = pocIdx;
  let lowerIdx = pocIdx;
  const highVols: Array<{ price: number; volume: number }> = [];

  while (valueAreaCum < valueAreaTarget) {
    const upperVol = upperIdx < sortedBins.length - 1 ? sortedBins[upperIdx + 1][1] : 0;
    const lowerVol = lowerIdx > 0 ? sortedBins[lowerIdx - 1][1] : 0;

    if (upperVol >= lowerVol && upperIdx < sortedBins.length - 1) {
      upperIdx++;
      valueAreaCum += sortedBins[upperIdx][1];
      if (sortedBins[upperIdx][1] > maxVol * 0.5) {
        highVols.push({
          price: sortedBins[upperIdx][0] * binSize,
          volume: sortedBins[upperIdx][1],
        });
      }
    } else if (lowerIdx > 0) {
      lowerIdx--;
      valueAreaCum += sortedBins[lowerIdx][1];
      if (sortedBins[lowerIdx][1] > maxVol * 0.5) {
        highVols.push({
          price: sortedBins[lowerIdx][0] * binSize,
          volume: sortedBins[lowerIdx][1],
        });
      }
    } else break;
  }

  const pocPrice = pocBin * binSize;
  const vah = upperIdx < sortedBins.length ? sortedBins[upperIdx][0] * binSize : pocPrice;
  const val = lowerIdx >= 0 ? sortedBins[lowerIdx][0] * binSize : pocPrice;

  const delta = buyVol - sellVol;
  const imbalance: 'buy' | 'sell' | 'neutral' =
    delta > totalVolume * 0.05 ? 'buy' : delta < -totalVolume * 0.05 ? 'sell' : 'neutral';

  return {
    pocPrice,
    pocVolume: maxVol,
    vah: Math.max(vah, val),
    val: Math.min(vah, val),
    valueAreaVolume: valueAreaCum,
    totalVolume,
    highVolumeNodes: highVols,
    imbalance,
    delta,
  };
}
