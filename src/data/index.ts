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
const MAX_CANDLES = 100;

function toRawOrderBook(ccxtOrderBook: {
  timestamp?: number;
  bids: [number | string | undefined, number | string | undefined][];
  asks: [number | string | undefined, number | string | undefined][];
}): RawOrderBook {
  return {
    timestamp: ccxtOrderBook.timestamp ?? Date.now(),
    bids: ccxtOrderBook.bids.map(([price, amount]) => ({
      price: Number(price),
      amount: Number(amount),
    })),
    asks: ccxtOrderBook.asks.map(([price, amount]) => ({
      price: Number(price),
      amount: Number(amount),
    })),
  };
}

function toRawCandle(ccxtCandle: number[]): RawCandle {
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

  constructor(symbol: string, connector: BybitConnector, tradingConfig: TradingConfig) {
    this.symbol = symbol;
    this.connector = connector;
    this.tradingConfig = tradingConfig;
    this.feed = ReasoningFeed.getInstance();
  }

  async fetchAndSanitize(): Promise<SanitizedData> {
    const [ccxtOrderBook, ccxtTrades, ccxtCandles] = await Promise.all([
      this.connector.fetchOrderBook(this.symbol, 50),
      this.connector.fetchTrades?.(this.symbol, 50) ?? Promise.resolve([]),
      this.connector.fetchOHLCV?.(this.symbol, '1m', MAX_CANDLES) ?? Promise.resolve([]),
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
    const manipulationReport = await this.runManipulationChecks();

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
    if (candles.length > 0) this.candles = candles;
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

  getManipulationReport(): Promise<ManipulationReport> {
    return this.runManipulationChecks();
  }

  getSnapshot(): SanitizedData {
    return {
      trades: this.recentTrades,
      orderBook: this.orderBookHistory[this.orderBookHistory.length - 1] ?? null,
      candles: this.candles,
      flags: [],
    };
  }
}
