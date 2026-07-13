import WebSocket from 'ws';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface RealtimeTicker {
  symbol: string;
  lastPrice: number;
  indexPrice: number;
  markPrice: number;
  fundingRate: number;
  volume24h: number;
  turnover24h: number;
  high24h: number;
  low24h: number;
  change24h: number;
  bid1: number;
  ask1: number;
  timestamp: number;
}

export interface RealtimeKline {
  symbol: string;
  interval: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover: number;
}

export interface RealtimeOrderBookLevel {
  price: number;
  amount: number;
}

export interface RealtimeOrderBook {
  bids: RealtimeOrderBookLevel[];
  asks: RealtimeOrderBookLevel[];
  timestamp: number;
}

export interface RealtimeTrade {
  price: number;
  amount: number;
  side: 'Buy' | 'Sell';
  timestamp: number;
}

type DataHandler = (data: any) => void;

export class BybitRealtime {
  private ws: WebSocket | null = null;
  private wsUrl: string;
  private isDemo: boolean;
  private subscribed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private handlers: Map<string, Set<DataHandler>> = new Map();
  private lastTicker: Map<string, RealtimeTicker> = new Map();
  private lastKlines: Map<string, RealtimeKline> = new Map();
  private lastOrderBook: Map<string, RealtimeOrderBook> = new Map();
  constructor(demo: boolean) {
    this.isDemo = demo;
    this.wsUrl = 'wss://stream.bybit.com/v5/public/linear';
  }

  on(event: string, handler: DataHandler): void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
  }

  off(event: string, handler: DataHandler): void {
    this.handlers.get(event)?.delete(handler);
  }

  private emit(type: string, data: any): void {
    this.handlers.get(type)?.forEach((h) => {
      try { h(data); } catch { }
    });
  }

  private getLastTicker(symbol: string): RealtimeTicker | undefined {
    return this.lastTicker.get(symbol);
  }

  private getLastKline(symbol: string, interval: string): RealtimeKline | undefined {
    return this.lastKlines.get(`${symbol}_${interval}`);
  }

  private getLastOrderBook(symbol: string): RealtimeOrderBook | undefined {
    return this.lastOrderBook.get(symbol);
  }

  connect(): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;

    this.ws = new WebSocket(this.wsUrl);

    this.ws.onopen = () => {
      logger.info('Bybit WebSocket connected');
      ReasoningFeed.getInstance().push('DATA', '🔌 WebSocket connected to Bybit');

      if (this.subscribed) {
        this.resubscribe();
      }

      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ op: 'ping' }));
        }
      }, 20_000);
    };

    this.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data.toString());

        if (msg.op === 'pong') return;
        if (msg.type === 'snapshot' || msg.type === 'delta') {
          this.handleOrderBook(msg);
          return;
        }
        if (!msg.data) return;
        const topic: string = msg.topic || '';
        const topicParts = topic.split('.');
        const topicSymbol = topicParts[topicParts.length - 1] || '';

        if (topic.startsWith('tickers.')) {
          this.handleTicker(msg.data, topicSymbol);
        } else if (topic.startsWith('kline.')) {
          this.handleKline(msg.data, topicSymbol);
        } else if (topic.startsWith('publicTrade.')) {
          this.handleTrade(msg.data, topicSymbol);
        }
      } catch { }
    };

    this.ws.onclose = () => {
      logger.warn('Bybit WebSocket disconnected, reconnecting...');
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), 3000);
    };

    this.ws.onerror = (err: any) => {
      const errMsg = err?.message || err?.reason || JSON.stringify(err) || 'Unknown WebSocket error';
      logger.error('Bybit WebSocket error', { error: errMsg });
    };
  }

  private handleTicker(data: any, topicSymbol = ''): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const ticker: RealtimeTicker = {
        symbol: item.symbol || topicSymbol,
        lastPrice: parseFloat(item.lastPrice) || 0,
        indexPrice: parseFloat(item.indexPrice) || 0,
        markPrice: parseFloat(item.markPrice) || 0,
        fundingRate: parseFloat(item.fundingRate) || 0,
        volume24h: parseFloat(item.volume24h) || 0,
        turnover24h: parseFloat(item.turnover24h) || 0,
        high24h: parseFloat(item.highPrice24h) || 0,
        low24h: parseFloat(item.lowPrice24h) || 0,
        change24h: parseFloat(item.price24hPcnt) || 0,
        bid1: parseFloat(item.bid1Price) || 0,
        ask1: parseFloat(item.ask1Price) || 0,
        timestamp: Date.now(),
      };
      this.lastTicker.set(ticker.symbol, ticker);
      this.emit('ticker', ticker);
    }
  }

  private handleKline(data: any, topicSymbol = ''): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const kline: RealtimeKline = {
        symbol: item.symbol || topicSymbol,
        interval: item.interval || '',
        timestamp: parseInt(item.timestamp) || parseInt(item.start) || parseInt(item.T) || Date.now(),
        open: parseFloat(item.open) || parseFloat(item.o) || 0,
        high: parseFloat(item.high) || parseFloat(item.h) || 0,
        low: parseFloat(item.low) || parseFloat(item.l) || 0,
        close: parseFloat(item.close) || parseFloat(item.c) || 0,
        volume: parseFloat(item.volume) || parseFloat(item.v) || 0,
        turnover: parseFloat(item.turnover) || parseFloat(item.qv) || 0,
      };
      const key = `${kline.symbol}_${kline.interval}`;
      this.lastKlines.set(key, kline);
      this.emit('kline', kline);
    }
  }

  private handleTrade(data: any, topicSymbol = ''): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const trade: RealtimeTrade = {
        price: parseFloat(item.price) || parseFloat(item.p) || 0,
        amount: parseFloat(item.size) || parseFloat(item.v) || parseFloat(item.amount) || 0,
        side: item.side || item.S || 'Buy',
        timestamp: parseInt(item.timestamp) || parseInt(item.T) || Date.now(),
      };
      this.emit('trade', trade);
    }
  }

  private orderBookCache = new Map<string, RealtimeOrderBook>();

  private handleOrderBook(msg: any): void {
    try {
      const topic = msg.topic || '';
      const symbol = topic.replace('orderbook.200.', '');
      const data = msg.data || {};
      const type = msg.type;

      let ob = this.orderBookCache.get(symbol);
      if (type === 'snapshot' || !ob) {
        ob = {
          bids: (data.b || []).map((b: string[]) => ({
            price: parseFloat(b[0]),
            amount: parseFloat(b[1]),
          })),
          asks: (data.a || []).map((a: string[]) => ({
            price: parseFloat(a[0]),
            amount: parseFloat(a[1]),
          })),
          timestamp: data.ts ? parseInt(data.ts) : Date.now(),
        };
      } else if (type === 'delta') {
        if (data.b) {
          for (const b of data.b) {
            const price = parseFloat(b[0]);
            const amount = parseFloat(b[1]);
            const idx = ob.bids.findIndex((l) => l.price === price);
            if (amount === 0 && idx >= 0) ob.bids.splice(idx, 1);
            else if (idx >= 0) ob.bids[idx].amount = amount;
            else ob.bids.push({ price, amount });
          }
        }
        if (data.a) {
          for (const a of data.a) {
            const price = parseFloat(a[0]);
            const amount = parseFloat(a[1]);
            const idx = ob.asks.findIndex((l) => l.price === price);
            if (amount === 0 && idx >= 0) ob.asks.splice(idx, 1);
            else if (idx >= 0) ob.asks[idx].amount = amount;
            else ob.asks.push({ price, amount });
          }
        }
        ob.timestamp = data.ts ? parseInt(data.ts) : Date.now();
      }

      ob.bids.sort((a, b) => b.price - a.price);
      ob.asks.sort((a, b) => a.price - b.price);
      this.orderBookCache.set(symbol, ob);
      this.lastOrderBook.set(symbol, ob);
      this.emit('orderbook', ob);
    } catch (err) {
      logger.error('OrderBook handler error', { error: (err as Error).message });
    }
  }

  subscribeTicker(symbol: string): void {
    this.subscribe([`tickers.${symbol}`]);
  }

  subscribeKline(symbol: string, interval: string): void {
    this.subscribe([`kline.${interval}.${symbol}`]);
  }

  subscribeOrderBook(symbol: string): void {
    this.subscribe([`orderbook.200.${symbol}`]);
  }

  subscribeTrades(symbol: string): void {
    this.subscribe([`publicTrade.${symbol}`]);
  }

  private subscribedTopics: string[] = [];

  private subscribe(topics: string[]): void {
    this.subscribedTopics.push(...topics);
    this.subscribed = true;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        op: 'subscribe',
        args: topics,
      }));
    }
  }

  private resubscribe(): void {
    if (this.subscribedTopics.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({
        op: 'subscribe',
        args: this.subscribedTopics,
      }));
    }
  }

  disconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  getLatestTicker(symbol: string): RealtimeTicker | undefined {
    return this.lastTicker.get(symbol);
  }

  getLatestKline(symbol: string, interval: string): RealtimeKline | undefined {
    return this.lastKlines.get(`${symbol}_${interval}`);
  }

  getLatestOrderBook(symbol: string): RealtimeOrderBook | undefined {
    return this.lastOrderBook.get(symbol);
  }
}
