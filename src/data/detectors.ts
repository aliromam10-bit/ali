import {
  type RawOrderBook,
  type RawTrade,
  type RawCandle,
  type ManipulationFlag,
  type ManipulationReport,
  type OrderBookLevel,
} from './types';
import { type TradingConfig } from '../config/trading';
import { logger, logManipulation } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import ccxt from 'ccxt';

const exchangeCache = new Map<string, any>();

interface DetectorContext {
  symbol: string;
  orderBookHistory: RawOrderBook[];
  recentTrades: RawTrade[];
  demo: boolean;
}

function computeMidPrice(orderBook: RawOrderBook): number | null {
  if (orderBook.bids.length === 0 || orderBook.asks.length === 0) return null;
  return (orderBook.bids[0].price + orderBook.asks[0].price) / 2;
}

function totalVolumeWithinPercent(
  levels: OrderBookLevel[],
  midPrice: number,
  percent: number,
): number {
  const threshold = midPrice * (percent / 100);
  return levels
    .filter((l) => Math.abs(l.price - midPrice) <= threshold)
    .reduce((sum, l) => sum + l.amount, 0);
}

export async function runManipulationChecks(
  ctx: DetectorContext,
  candles: RawCandle[],
  config: TradingConfig,
  symbol: string,
): Promise<ManipulationReport> {
  const confidenceScores: { detector: string; score: number; reason: string }[] = [];
  const allFlags: ManipulationFlag[] = [];
  const feed = ReasoningFeed.getInstance();

  const spoofFlags = detectSpoofing(ctx, config);
  const washFlags = detectWashTrading(ctx, config);
  const spikeFlags = detectVolumeSpikes(ctx, candles, config);
  const liqFlags = detectLowLiquidity(ctx, config);
  const pumpFlags = detectPumpAndDump(ctx, candles, config);
  const huntFlags = detectStopHunting(ctx, candles, config);
  const spreadFlags = detectSpreadWidening(ctx, config);

  allFlags.push(
    ...spoofFlags,
    ...washFlags,
    ...spikeFlags,
    ...liqFlags,
    ...pumpFlags,
    ...huntFlags,
    ...spreadFlags,
  );

  if (spoofFlags.length > 0) {
    const maxSeverity = spoofFlags.reduce(
      (m, f) => Math.max(m, f.severity === 'high' ? 70 : f.severity === 'medium' ? 40 : 20),
      0,
    );
    confidenceScores.push({
      detector: 'spoofing',
      score: maxSeverity,
      reason: `${spoofFlags.length} spoofing event(s)`,
    });
    feed.push(
      'MANIPULATION',
      `⚠ Spoofing detected: ${spoofFlags.length} large orders appeared and vanished — confidence ${maxSeverity}`,
      symbol,
    );
  }
  if (washFlags.length > 0) {
    const maxSeverity = washFlags.reduce(
      (m, f) => Math.max(m, f.severity === 'high' ? 80 : f.severity === 'medium' ? 50 : 25),
      0,
    );
    confidenceScores.push({
      detector: 'wash_trading',
      score: maxSeverity,
      reason: `${washFlags.length} wash trade pattern(s)`,
    });
    feed.push(
      'MANIPULATION',
      `⚠ Wash trading pattern: matched buy/sell at same price x${washFlags.length} — confidence ${maxSeverity}`,
      symbol,
    );
  }
  if (spikeFlags.length > 0) {
    confidenceScores.push({
      detector: 'volume_spike',
      score: 50,
      reason: 'abnormal volume spike detected',
    });
    feed.push(
      'MANIPULATION',
      `⚠ Volume spike detected: abnormal volume without price movement — confidence 50`,
      symbol,
    );
  }
  if (liqFlags.length > 0) {
    const maxSev = liqFlags.reduce(
      (m, f) => Math.max(m, f.severity === 'high' ? 60 : f.severity === 'medium' ? 35 : 15),
      0,
    );
    confidenceScores.push({ detector: 'low_liquidity', score: maxSev, reason: 'thin order book' });
    feed.push(
      'MANIPULATION',
      `⚠ Low liquidity: order book depth thin — confidence ${maxSev}`,
      symbol,
    );
  }
  if (pumpFlags.length > 0) {
    confidenceScores.push({
      detector: 'pump_and_dump',
      score: 75,
      reason: 'pump-and-dump pattern detected',
    });
    feed.push(
      'MANIPULATION',
      `⚠ Pump-and-dump pattern: volume spike + price jump — confidence 75`,
      symbol,
    );
  }
  if (huntFlags.length > 0) {
    confidenceScores.push({
      detector: 'stop_hunting',
      score: 65,
      reason: 'suspicious wick through stop-loss zone',
    });
    feed.push(
      'MANIPULATION',
      `⚠ Stop hunting: suspicious wick through stop-loss zone — confidence 65`,
      symbol,
    );
  }
  if (spreadFlags.length > 0) {
    confidenceScores.push({
      detector: 'spread_widening',
      score: 40,
      reason: 'abnormal bid-ask spread',
    });
    feed.push(
      'MANIPULATION',
      `⚠ Spread widening: bid-ask spread abnormally wide — confidence 40`,
      symbol,
    );
  }

  try {
    const fundingScore = await detectFundingRateSpike(symbol, config, ctx.demo);
    if (fundingScore) {
      confidenceScores.push(fundingScore);
      feed.push(
        'MANIPULATION',
        `⚠ Funding rate spike: ${fundingScore.reason} — confidence ${fundingScore.score}`,
        symbol,
      );
    }
  } catch (e) {
    logger.warn('Funding rate check failed', { error: (e as Error).message });
    feed.push('MANIPULATION', `⚠ Funding rate check failed`, symbol);
  }
  try {
    const crossScore = await detectCrossExchangeDivergence(symbol, config, ctx.demo);
    if (crossScore) {
      confidenceScores.push(crossScore);
      feed.push(
        'MANIPULATION',
        `⚠ Cross-exchange divergence: ${crossScore.reason} — confidence ${crossScore.score}`,
        symbol,
      );
    }
  } catch (e) {
    logger.warn('Cross-exchange divergence check failed', { error: (e as Error).message });
    feed.push('MANIPULATION', `⚠ Cross-exchange divergence check failed`, symbol);
  }

  const combinedRiskScore = confidenceScores.reduce((s, c) => s + c.score, 0);
  const pass = combinedRiskScore <= config.manipulationSafetyThreshold;

  for (const flag of allFlags) {
    logManipulation({
      type: flag.type,
      symbol: flag.symbol,
      severity: flag.severity,
      details: flag.details,
    });
  }

  return {
    flags: allFlags,
    confidenceScores,
    combinedRiskScore,
    pass,
  };
}

function makeFlag(
  type: ManipulationFlag['type'],
  severity: ManipulationFlag['severity'],
  ctx: DetectorContext,
  details: Record<string, unknown>,
): ManipulationFlag {
  const latestOb = ctx.orderBookHistory[ctx.orderBookHistory.length - 1];
  return {
    type,
    severity,
    symbol: ctx.symbol,
    timestamp: latestOb?.timestamp ?? Date.now(),
    details,
  };
}

export function detectSpoofing(ctx: DetectorContext, config: TradingConfig): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  const { orderBookHistory } = ctx;
  if (orderBookHistory.length < config.manipulation.spoofingThreshold + 1) return flags;
  const latest = orderBookHistory[orderBookHistory.length - 1];
  const mid = computeMidPrice(latest);
  if (!mid) return flags;

  type LevelWithSide = { price: number; amount: number; side: 'bid' | 'ask' };
  const allLevels: LevelWithSide[] = [
    ...latest.bids.map((l) => ({ ...l, side: 'bid' as const })),
    ...latest.asks.map((l) => ({ ...l, side: 'ask' as const })),
  ];

  const bidAvg =
    latest.bids.length > 0 ? latest.bids.reduce((s, l) => s + l.amount, 0) / latest.bids.length : 0;
  const askAvg =
    latest.asks.length > 0 ? latest.asks.reduce((s, l) => s + l.amount, 0) / latest.asks.length : 0;

  for (const level of allLevels) {
    const sideAvg = level.side === 'bid' ? bidAvg : askAvg;
    if (level.amount < sideAvg * config.manipulation.spoofingThreshold) continue;
    let disappeared = false;
    for (let i = orderBookHistory.length - 2; i >= 0; i--) {
      const prev = orderBookHistory[i];
      const prevLevels = level.side === 'bid' ? prev.bids : prev.asks;
      const exists = prevLevels.some(
        (pl) => Math.abs(pl.price - level.price) / level.price < 0.001,
      );
      if (!exists) break;
      const stillThere = prevLevels.some(
        (pl) =>
          Math.abs(pl.price - level.price) / level.price < 0.001 && pl.amount >= level.amount * 0.8,
      );
      if (!stillThere) {
        disappeared = true;
        break;
      }
    }
    if (disappeared) {
      flags.push(
        makeFlag('spoofing', level.amount > sideAvg * 20 ? 'high' : 'medium', ctx, {
          price: level.price,
          amount: level.amount,
          side: level.side,
        }),
      );
    }
  }
  return flags;
}

export function detectWashTrading(ctx: DetectorContext, config: TradingConfig): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  const trades = ctx.recentTrades;
  if (trades.length < config.manipulation.washTradeThreshold) return flags;
  const grouped = new Map<string, RawTrade[]>();
  for (const t of trades) {
    const key = `${t.price.toFixed(4)}:${t.amount.toFixed(8)}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(t);
  }
  for (const [, group] of grouped) {
    if (group.length < config.manipulation.washTradeThreshold) continue;
    let buyCount = 0,
      sellCount = 0;
    for (const t of group) {
      if (t.side === 'buy') buyCount++;
      else if (t.side === 'sell') sellCount++;
    }
    const minCount = Math.min(buyCount, sellCount);
    if (minCount < 2) continue;
    const timeSpan = group[group.length - 1].timestamp - group[0].timestamp;
    if (timeSpan > 60_000) continue;
    flags.push(
      makeFlag('wash_trading', minCount >= 5 ? 'high' : 'medium', ctx, {
        price: group[0].price,
        amount: group[0].amount,
        matchedPairs: minCount,
        timeSpanMs: timeSpan,
      }),
    );
  }
  return flags;
}

export function detectVolumeSpikes(
  ctx: DetectorContext,
  candles: RawCandle[],
  config: TradingConfig,
): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  if (candles.length < 20) return flags;
  const volumes = candles.slice(0, -1).map((c) => c.volume);
  if (volumes.length < 10) return flags;
  const mean = volumes.reduce((s, v) => s + v, 0) / volumes.length;
  const variance = volumes.reduce((s, v) => s + (v - mean) ** 2, 0) / volumes.length;
  const stddev = Math.sqrt(variance);
  const threshold = mean + Math.max(stddev * config.manipulation.volumeSpikeMultiplier, mean * 0.5);
  const current = candles[candles.length - 1];
  if (current.volume <= threshold) return flags;
  const priceRange = Math.abs(current.high - current.low) / Math.max(current.close, 0.001);
  if (priceRange > 0.005) return flags;
  flags.push(
    makeFlag('volume_spike', current.volume > mean + stddev * 5 ? 'high' : 'medium', ctx, {
      volume: current.volume,
      meanVolume: +mean.toFixed(4),
      stddev: +stddev.toFixed(4),
      priceRange: +priceRange.toFixed(6),
    }),
  );
  return flags;
}

export function detectLowLiquidity(
  ctx: DetectorContext,
  config: TradingConfig,
): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  const latest = ctx.orderBookHistory[ctx.orderBookHistory.length - 1];
  if (!latest) return flags;
  const mid = computeMidPrice(latest);
  if (!mid) return flags;
  const bidDepth = totalVolumeWithinPercent(latest.bids, mid, 1);
  const askDepth = totalVolumeWithinPercent(latest.asks, mid, 1);
  const bidDepthUsd = bidDepth * mid;
  const askDepthUsd = askDepth * mid;
  const spread = (latest.asks[0]?.price ?? 0) - (latest.bids[0]?.price ?? 0);
  const spreadPercent = spread / mid;

  const isDemo = ctx.demo;
  const highThreshold = isDemo ? 5000 : 30000;
  const mediumDepthMultiplier = isDemo ? 0.3 : config.manipulation.lowLiquidityDepthThreshold;
  const lowThreshold = isDemo ? 25000 : 300000;

  let severity: 'low' | 'medium' | 'high' = 'low';
  if (bidDepthUsd < highThreshold || askDepthUsd < highThreshold || spreadPercent > 0.01)
    severity = 'high';
  else if (
    bidDepthUsd < mediumDepthMultiplier * mid ||
    askDepthUsd < mediumDepthMultiplier * mid ||
    spreadPercent > 0.005
  )
    severity = 'medium';
  else if (bidDepthUsd < lowThreshold || askDepthUsd < lowThreshold || spreadPercent > 0.003)
    severity = 'low';
  else return flags;
  flags.push(
    makeFlag('low_liquidity', severity, ctx, {
      bidDepth: +bidDepth.toFixed(4),
      askDepth: +askDepth.toFixed(4),
      spreadPercent: +spreadPercent.toFixed(6),
      midPrice: mid,
    }),
  );
  return flags;
}

export function detectPumpAndDump(
  ctx: DetectorContext,
  candles: RawCandle[],
  config: TradingConfig,
): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  if (candles.length < 30) return flags;
  const volumes = candles.map((c) => c.volume);
  const meanVol = volumes.slice(0, -1).reduce((s, v) => s + v, 0) / (volumes.length - 1);
  const current = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  if (!current || !prev) return flags;
  const volSpike = current.volume > meanVol * config.manipulation.pumpDumpVolumeMultiplier;
  const priceJump =
    Math.abs(current.close - current.open) / current.open >
    config.manipulation.pumpDumpPricePercent;
  const reversal =
    Math.sign(current.close - current.open) !== Math.sign(current.close - prev.close);
  if (volSpike && priceJump) {
    flags.push(
      makeFlag('pump_and_dump', reversal ? 'high' : 'medium', ctx, {
        volume: current.volume,
        avgVolume: +meanVol.toFixed(4),
        priceChange: +(((current.close - current.open) / current.open) * 100).toFixed(2),
        reversal,
      }),
    );
  }
  return flags;
}

export function detectStopHunting(
  ctx: DetectorContext,
  candles: RawCandle[],
  _config: TradingConfig,
): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  if (candles.length < 5) return flags;
  const current = candles[candles.length - 1];
  const prev = candles[candles.length - 2];
  if (!current || !prev) return flags;
  const candleBody = Math.abs(current.close - current.open);
  const lowerWick = Math.min(current.open, current.close) - current.low;
  const upperWick = current.high - Math.max(current.open, current.close);
  if (candleBody === 0) return flags;
  const bodyPercent = candleBody / (current.high - current.low || 1);
  const wickPercent = Math.max(lowerWick, upperWick) / candleBody;
  if (wickPercent > 5 && bodyPercent < 0.3) {
    const recentLows = Math.min(...candles.slice(-10).map((c) => c.low));
    const nearSupport = Math.abs(current.low - recentLows) / (current.high - current.low || 1) < 2;
    const wickBelow = lowerWick > upperWick && current.close > (current.high + current.low) / 2;
    if ((nearSupport && wickBelow) || wickPercent > 10) {
      flags.push(
        makeFlag('stop_hunting', wickPercent > 10 ? 'high' : 'medium', ctx, {
          lowerWick,
          upperWick,
          wickRatio: +wickPercent.toFixed(1),
          candleBody,
          nearSupport,
        }),
      );
    }
  }
  return flags;
}

export function detectSpreadWidening(
  ctx: DetectorContext,
  config: TradingConfig,
): ManipulationFlag[] {
  const flags: ManipulationFlag[] = [];
  const { orderBookHistory } = ctx;
  if (orderBookHistory.length < 5) return flags;
  const spreads: number[] = [];
  for (const ob of orderBookHistory) {
    const mid = computeMidPrice(ob);
    if (!mid) continue;
    const bid = ob.bids[0]?.price ?? 0;
    const ask = ob.asks[0]?.price ?? 0;
    spreads.push((ask - bid) / mid);
  }
  if (spreads.length < 3) return flags;
  const meanSpread = spreads.slice(0, -1).reduce((s, v) => s + v, 0) / (spreads.length - 1);
  const currentSpread = spreads[spreads.length - 1];
  const threshold = config.manipulation.maxSpreadPercent / 100;
  if (currentSpread > meanSpread * 3 && currentSpread > threshold) {
    flags.push(
      makeFlag('spread_widening', 'medium', ctx, {
        currentSpread: +(currentSpread * 100).toFixed(3),
        meanSpread: +(meanSpread * 100).toFixed(3),
        ratio: +(currentSpread / meanSpread).toFixed(1),
      }),
    );
  }
  return flags;
}

export async function detectFundingRateSpike(
  symbol: string,
  config: TradingConfig,
  demo: boolean,
): Promise<{ detector: string; score: number; reason: string } | null> {
  try {
    let exchange = exchangeCache.get('bybit_funding');
    if (!exchange) {
      exchange = new ccxt.bybit({ enableRateLimit: true });
      if (demo && typeof (exchange as any).enableDemoTrading === 'function') {
        (exchange as any).enableDemoTrading(true);
      }
      exchangeCache.set('bybit_funding', exchange);
    }
    let fundingRates: any;
    try {
      fundingRates = await exchange.fetchFundingRates();
    } catch {
      return null;
    }
    const mainSymbol = symbol.replace(':USDT', '');
    const rateEntry = (fundingRates as any)[symbol] ?? (fundingRates as any)[mainSymbol];
    if (!rateEntry) return null;
    const rate = Math.abs(rateEntry.fundingRate ?? 0);
    if (rate > config.manipulation.fundingRateSpikeThreshold) {
      return {
        detector: 'funding_rate_spike',
        score: 60,
        reason: `funding rate ${(rate * 100).toFixed(4)}% exceeds threshold`,
      };
    }
  } catch (e) {
    logger.warn('Funding rate detection error', { error: (e as Error).message });
  }
  return null;
}

export async function detectCrossExchangeDivergence(
  symbol: string,
  config: TradingConfig,
  demo: boolean,
): Promise<{ detector: string; score: number; reason: string } | null> {
  if (!config.manipulation.referenceExchange) return null;
  try {
    let refExchange = exchangeCache.get('ref_' + config.manipulation.referenceExchange);
    if (!refExchange) {
      refExchange = new (ccxt as any)[config.manipulation.referenceExchange]({
        enableRateLimit: true,
      });
      exchangeCache.set('ref_' + config.manipulation.referenceExchange, refExchange);
    }
    let primaryEx = exchangeCache.get('bybit_cross');
    if (!primaryEx) {
      primaryEx = new ccxt.bybit({
        enableRateLimit: true,
        options: { defaultType: 'swap' },
      });
      if (demo && typeof (primaryEx as any).enableDemoTrading === 'function') {
        (primaryEx as any).enableDemoTrading(true);
      }
      exchangeCache.set('bybit_cross', primaryEx);
    }
    const [primaryTicker, refTicker] = await Promise.all([
      primaryEx.fetchTicker(symbol),
      refExchange.fetchTicker(symbol),
    ]);
    const primaryPrice = primaryTicker.last ?? primaryTicker.close;
    const refPrice = refTicker.last ?? refTicker.close;
    if (!primaryPrice || !refPrice || refPrice === 0) return null;
    const divergence = Math.abs(primaryPrice - refPrice) / refPrice;
    if (divergence > config.manipulation.crossExchangeDivergencePercent) {
      return {
        detector: 'cross_exchange_divergence',
        score: 55,
        reason: `${(divergence * 100).toFixed(3)}% divergence from ${config.manipulation.referenceExchange}`,
      };
    }
  } catch (e) {
    logger.warn('Cross-exchange divergence detection error', { error: (e as Error).message });
  }
  return null;
}
