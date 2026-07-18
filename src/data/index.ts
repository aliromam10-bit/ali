import { type BybitConnector } from '../exchange';
import { type TradingConfig } from '../config/trading';
import {
  type RawTrade,
  type RawOrderBook,
  type RawCandle,
  type SanitizedData,
  type ManipulationReport,
} from './types';
import { runManipulationChecks } from './detectors';
import { ReasoningFeed } from '../reasoning/feed';

const WASH_TRADE_WINDOW = 60;
const ORDERBOOK_HISTORY_LEN = 10;
const MAX_CANDLES = 250;

function toRawOrderBook(ccxtOrderBook: {
  timestamp?: number;
  bids: [number | string | undefined, number | string | undefined][];
  asks: [number | string | undefined, number | string | undefined][];
}): RawOrderBook {
  const clean = (
    levels: (typeof ccxtOrderBook.bids)[number][],
  ): { price: number; amount: number }[] =>
    (levels ?? [])
      .filter(([p, a]) => p != null && a != null)
      .map(([price, amount]) => ({ price: Number(price), amount: Number(amount) }));

  return {
    timestamp: ccxtOrderBook.timestamp ?? Date.now(),
    bids: clean(ccxtOrderBook.bids),
    asks: clean(ccxtOrderBook.asks),
  };
}

export function toRawCandle(ccxtCandle: number[]): RawCandle {
  return {
    timestamp: ccxtCandle[0],
    open: ccxtCandle[1],
    high: ccxtCandle[2],
    low: ccxtCandle[3],
    close: ccxtCandle[4],
    volume: ccxtCandle[5],
  };
}

export class MarketDataModule {
  private symbol: string;
  private connector: BybitConnector;
  private tradingConfig: TradingConfig;
  private orderBookHistory: RawOrderBook[] = [];
  private recentTrades: RawTrade[] = [];
  private candles: RawCandle[] = [];
  private feed: ReasoningFeed;
  private manipulationEnabled: boolean;

  constructor(
    symbol: string,
    connector: BybitConnector,
    tradingConfig: TradingConfig,
    manipulationEnabled: boolean = true,
  ) {
    this.symbol = symbol;
    this.connector = connector;
    this.tradingConfig = tradingConfig;
    this.manipulationEnabled = manipulationEnabled;
    this.feed = ReasoningFeed.getInstance();
  }

  async fetchAndSanitize(): Promise<SanitizedData> {
    const [ccxtOrderBook, ccxtTrades, ccxtCandles] = await Promise.all([
      this.connector.fetchOrderBook(this.symbol, 50),
      this.connector.fetchTrades(this.symbol, 50),
      this.connector.fetchOHLCV(this.symbol, '1m', MAX_CANDLES),
    ]);

    const orderBook = toRawOrderBook(ccxtOrderBook);
    const trades: RawTrade[] = ((ccxtTrades as any[]) ?? []).map((t: any) => ({
      id: String(t.id ?? t.timestamp),
      timestamp: t.timestamp ?? Date.now(),
      price: t.price,
      amount: t.amount,
      side: t.side ?? 'unknown',
    }));
    const candles: RawCandle[] = ((ccxtCandles as number[][]) ?? []).map(toRawCandle);

    this.updateHistory(orderBook, trades, candles);
    const manipulationReport = this.manipulationEnabled
      ? await this.runManipulationChecks()
      : {
          flags: [],
          confidenceScores: [],
          combinedRiskScore: 0,
          pass: true,
        };

    const lastCandle = this.candles[this.candles.length - 1];
    if (lastCandle) {
      this.feed.push(
        'DATA',
        `📊 Analyzing ${this.symbol} — price $${lastCandle.close}, volume ${lastCandle.volume.toFixed(4)}, high $${lastCandle.high}, low $${lastCandle.low}`,
        this.symbol,
      );
    }

    if (manipulationReport.pass && manipulationReport.confidenceScores.length > 0) {
      this.feed.push(
        'MANIPULATION',
        `✅ Manipulation filter: all checks passed (score ${manipulationReport.combinedRiskScore}/${this.tradingConfig.manipulationSafetyThreshold}), allowing signal`,
        this.symbol,
      );
    }

    return {
      trades: this.recentTrades,
      orderBook: this.orderBookHistory[this.orderBookHistory.length - 1] ?? null,
      candles: this.candles,
      flags: manipulationReport.flags,
      manipulationReport,
    };
  }

  private updateHistory(orderBook: RawOrderBook, trades: RawTrade[], candles: RawCandle[]): void {
    this.orderBookHistory.push(orderBook);
    if (this.orderBookHistory.length > ORDERBOOK_HISTORY_LEN) this.orderBookHistory.shift();
    if (trades.length > 0) {
      this.recentTrades.push(...trades);
      if (this.recentTrades.length > WASH_TRADE_WINDOW * 3)
        this.recentTrades = this.recentTrades.slice(-WASH_TRADE_WINDOW * 2);
    }
    if (candles.length > 0) {
      // Merge new candles with existing ones to accumulate history over time,
      // but cap the in-memory history so a 24/7 process does not grow it
      // without bound. The most recent MAX_CANDLES_HISTORY are kept.
      const merged = new Map<number, RawCandle>();
      for (const c of [...this.candles, ...candles]) {
        merged.set(c.timestamp, c);
      }
      const sorted = [...merged.values()].sort((a, b) => a.timestamp - b.timestamp);
      const MAX_CANDLES_HISTORY = 1000;
      this.candles =
        sorted.length > MAX_CANDLES_HISTORY ? sorted.slice(-MAX_CANDLES_HISTORY) : sorted;
    }
  }

  private async runManipulationChecks(): Promise<ManipulationReport> {
    return runManipulationChecks(
      {
        symbol: this.symbol,
        orderBookHistory: this.orderBookHistory,
        recentTrades: this.recentTrades,
        demo: this.tradingConfig.demo,
      },
      this.candles,
      this.tradingConfig,
      this.symbol,
    );
  }
}
