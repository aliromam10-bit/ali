import WebSocket from 'ws';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import crypto from 'crypto';
import { type BybitEnvConfig } from '../config/env';
import { type OrderBookLevel } from './types';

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

interface RealtimeKline {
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

interface RealtimeOrderBook {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  timestamp: number;
}

interface RealtimeTrade {
  price: number;
  amount: number;
  side: 'Buy' | 'Sell';
  timestamp: number;
}

interface PositionUpdate {
  symbol: string;
  side: string;
  size: number;
  entryPrice: number;
  markPrice: number;
  unrealisedPnl: number;
  realisedPnl: number;
  liquidationPrice: number;
  leverage: string;
  timestamp: number;
}

interface WalletUpdate {
  accountType: string;
  totalEquity: string;
  walletBalance: string;
  unrealisedPnl: string;
  coin: { coin: string; equity: string; walletBalance: string }[];
}

export interface ProtectiveOrderHit {
  symbol: string;
  side: 'Buy' | 'Sell';
  orderId: string;
  stopOrderType: 'StopLoss' | 'TakeProfit' | '';
  filledAmount: number;
  fillPrice: number;
  timestamp: number;
}

type DataHandler = (data: any) => void;

const PING_INTERVAL = 20_000;
const MAX_RECONNECT_DELAY = 30_000;
const PRIVATE_TOPICS = new Set(['position', 'wallet', 'execution', 'order']);

export class BybitRealtime {
  private ws: WebSocket | null = null;
  private privateWs: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private privateReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsPingTimer: ReturnType<typeof setInterval> | null = null;
  private privateWsPingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private handlers = new Map<string, Set<DataHandler>>();
  private lastTicker = new Map<string, RealtimeTicker>();
  private lastKlines = new Map<string, RealtimeKline>();
  private subscribedTopics = new Set<string>();
  private reportedSubscribeFailures = new Set<string>();
  private seenOrderIds = new Set<string>();
  private seenExecutionIds = new Set<string>();
  private apiKey: string;
  private apiSecret: string;
  private useFallback = false;

  private envConfig: BybitEnvConfig;

  constructor(apiKey: string, apiSecret: string, envConfig: BybitEnvConfig) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.envConfig = envConfig;
  }

  on(event: string, handler: DataHandler): void {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(handler);
  }

  private emit(type: string, data: any): void {
    this.handlers.get(type)?.forEach((h) => {
      try {
        h(data);
      } catch (e) {
        logger.warn('Handler error', { type, error: (e as Error).message });
      }
    });
  }

  getLatestTicker(symbol: string): RealtimeTicker | undefined {
    const t = this.lastTicker.get(symbol);
    if (t) return t;
    const bare = symbol.replace('/', '').replace(/:.*$/, '');
    return this.lastTicker.get(bare);
  }

  isConnected(): boolean {
    if (!this.ws) return false;
    return this.ws.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.useFallback = false;
    this.doConnect();
    this.connectPrivate();
  }

  private setupWebSocket(
    url: string,
    handlers: {
      onOpen: () => void;
      onMessage: (msg: any) => void;
      onClose?: () => void;
    },
    onUnexpectedResponse?: (response: any) => void,
    pingTimerRef?: { current: ReturnType<typeof setInterval> | null },
  ): WebSocket {
    const ws = new WebSocket(url);

    ws.on('open', () => {
      logger.info('✓ WebSocket Connected', { url });
      ReasoningFeed.getInstance().push('DATA', `🔌 ✓ WebSocket connected: ${url}`);
      this.reconnectAttempt = 0;

      const pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 'ping' }));
        }
      }, PING_INTERVAL);

      if (pingTimerRef) {
        if (pingTimerRef.current) clearInterval(pingTimerRef.current);
        pingTimerRef.current = pingTimer;
      }

      handlers.onOpen();
    });

    ws.on('message', (data: Buffer) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.op === 'pong') return;
        handlers.onMessage(msg);
      } catch (e) {
        logger.warn('WS message parse error', { error: (e as Error).message });
      }
    });

    if (onUnexpectedResponse) {
      ws.on('unexpected-response', (_request: any, response: any) => {
        onUnexpectedResponse(response);
      });
    }

    ws.on('error', (err: Error & { code?: string }) => {
      const errMsg =
        `${err.message || ''} ${err.code ? `(code: ${err.code})` : ''}`.trim() || 'Unknown error';
      logger.error('WebSocket error', { url, error: errMsg });
      ws.close();
    });

    ws.on('close', (code: number, reason: Buffer) => {
      const reasonStr = reason?.toString() || `code ${code}`;
      logger.warn('WebSocket disconnected', { url, code, reason: reasonStr });
      if (pingTimerRef?.current) {
        clearInterval(pingTimerRef.current);
        pingTimerRef.current = null;
      }
      handlers.onClose?.();
    });

    return ws;
  }

  private doConnect(): void {
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;

    const url = this.useFallback ? this.envConfig.wsFallbackUrl : this.envConfig.publicWsUrl;
    logger.info('WebSocket doConnect', {
      url,
      useFallback: this.useFallback,
      demo: this.envConfig.demo,
    });

    const pingRef = { current: this.wsPingTimer };
    this.ws = this.setupWebSocket(
      url,
      {
        onOpen: () => {
          this.resubscribePublic();
        },
        onMessage: (msg) => {
          if (msg.success === true && msg.op === 'subscribe') return;
          if (msg.success === false && msg.op === 'subscribe') {
            const topics: string[] = Array.isArray(msg.args) ? msg.args : [String(msg.args ?? '')];
            const key = topics.join(',');
            if (!this.reportedSubscribeFailures.has(key)) {
              this.reportedSubscribeFailures.add(key);
              // Non-fatal: the instrument may simply not exist on this stream
              // (e.g. USDC perps are not served on the production linear WS).
              logger.warn('Subscription failed', { error: msg.ret_msg, topics });
              ReasoningFeed.getInstance().push('DATA', `⚠️ Subscription failed: ${msg.ret_msg}`);
            }
            return;
          }

          if (msg.type === 'snapshot' || msg.type === 'delta') {
            this.handleOrderBook(msg);
            return;
          }

          if (!msg.data && !msg.topic) return;
          const topic: string = msg.topic || '';

          if (topic.startsWith('tickers.')) {
            this.handleTicker(msg.data, topic);
          } else if (topic.startsWith('kline.')) {
            this.handleKline(msg.data, topic);
          } else if (topic.startsWith('publicTrade.')) {
            this.handleTrade(msg.data);
          }
        },
        onClose: () => {
          this.scheduleReconnect();
        },
      },
      (response) => {
        let body = '';
        let responseConsumed = false;
        const onData = (chunk: Buffer) => {
          body += chunk.toString();
        };
        const onEnd = () => {
          if (responseConsumed) return;
          responseConsumed = true;
          response.removeListener('data', onData);
          response.removeListener('end', onEnd);

          const statusCode = response.statusCode;
          const statusMessage = response.statusMessage || '';
          logger.error(`WebSocket server returned ${statusCode} ${statusMessage}`, {
            url,
            statusCode,
            statusMessage,
            body: body.slice(0, 300),
          });

          if (this.ws) {
            this.ws.removeAllListeners();
            this.ws = null;
          }

          if (pingRef.current) {
            clearInterval(pingRef.current);
            pingRef.current = null;
          }

          if (!this.useFallback) {
            this.useFallback = true;
            logger.info('Trying fallback WebSocket URL...');
            this.doConnect();
          } else {
            logger.error('Both WebSocket URLs failed, retrying primary in 30s');
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
            this.reconnectTimer = setTimeout(() => {
              this.useFallback = false;
              this.doConnect();
            }, 30000);
          }
        };
        response.on('data', onData);
        response.on('end', onEnd);
      },
      pingRef,
    );
    this.wsPingTimer = pingRef.current;
  }

  private connectPrivate(): void {
    if (!this.apiKey || !this.apiSecret) return;

    if (
      this.privateWs &&
      (this.privateWs.readyState === WebSocket.OPEN ||
        this.privateWs.readyState === WebSocket.CONNECTING)
    )
      return;

    const privPingRef = { current: this.privateWsPingTimer };
    this.privateWs = this.setupWebSocket(
      this.envConfig.privateWsUrl,
      {
        onOpen: () => {
          this.authenticatePrivate();
        },
        onMessage: (msg) => {
          if (msg.op === 'auth') {
            if (msg.success === true) {
              logger.info('✓ Private WebSocket authenticated successfully');
              ReasoningFeed.getInstance().push('DATA', '✅ ✓ Private WS authenticated');
              this.resubscribePrivate();
            } else {
              logger.error('Private WebSocket auth failed — private features unavailable', {
                error: msg.ret_msg,
              });
              ReasoningFeed.getInstance().push('DATA', `⚠️ Private WS auth failed: ${msg.ret_msg}`);
            }
            return;
          }

          if (msg.success === true && msg.op === 'subscribe') {
            logger.info('✓ Private Subscribed Successfully', { topics: msg.args });
            return;
          }
          if (msg.success === false && msg.op === 'subscribe') {
            const topics: string[] = Array.isArray(msg.args) ? msg.args : [String(msg.args ?? '')];
            const key = topics.join(',');
            if (!this.reportedSubscribeFailures.has(key)) {
              this.reportedSubscribeFailures.add(key);
              logger.warn('Private subscription failed', { error: msg.ret_msg, topics });
            }
            return;
          }

          if (!msg.data && !msg.topic) return;
          const topic: string = msg.topic || '';

          if (topic === 'position') {
            this.handlePosition(msg.data);
          } else if (topic === 'wallet') {
            this.handleWallet(msg.data);
          } else if (topic === 'order') {
            this.handleOrder(msg.data);
          } else if (topic === 'execution') {
            this.handleExecution(msg.data);
          }
        },
        onClose: () => {
          if (this.stopped) return;
          if (privPingRef.current) {
            clearInterval(privPingRef.current);
            privPingRef.current = null;
          }
          if (this.privateReconnectTimer) clearTimeout(this.privateReconnectTimer);
          this.privateReconnectTimer = setTimeout(() => this.connectPrivate(), 5000);
        },
      },
      undefined,
      privPingRef,
    );
    this.privateWsPingTimer = privPingRef.current;
  }

  private authenticatePrivate(): void {
    if (!this.privateWs || this.privateWs.readyState !== WebSocket.OPEN) return;

    const expires = Date.now() + 10000;
    const signStr = `GET/realtime${expires}`;
    const signature = crypto.createHmac('sha256', this.apiSecret).update(signStr).digest('hex');

    this.privateWs.send(JSON.stringify({ op: 'auth', args: [this.apiKey, expires, signature] }));
    logger.info('Private WebSocket auth sent');
  }

  private markSeen(set: Set<string>, id: string, maxSize = 5000): void {
    if (set.size >= maxSize) set.clear();
    set.add(id);
  }

  private resubscribePublic(): void {
    const publicTopics = [...this.subscribedTopics].filter((t) => !PRIVATE_TOPICS.has(t));
    if (publicTopics.length > 0) {
      this.sendSubscribe(this.ws, publicTopics);
    }
  }

  private resubscribePrivate(): void {
    const privateTopics = [...this.subscribedTopics].filter((t) => PRIVATE_TOPICS.has(t));
    if (privateTopics.length > 0) {
      this.sendSubscribe(this.privateWs, privateTopics);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.reconnectAttempt++;
    const delay = Math.min(
      1000 * Math.pow(2, Math.min(this.reconnectAttempt, 5)),
      MAX_RECONNECT_DELAY,
    );
    logger.info(`WebSocket reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);

    if (this.wsPingTimer) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (this.stopped) return;
      this.useFallback = false;
      this.orderBookCache.clear();
      this.doConnect();
    }, delay);
  }

  private sendSubscribe(ws: WebSocket | null, topics: string[]): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ op: 'subscribe', args: topics }));
  }

  private queueOrSend(topics: string[]): void {
    for (const t of topics) this.subscribedTopics.add(t);

    const isPrivate = topics.some((t) => PRIVATE_TOPICS.has(t));
    const ws = isPrivate ? this.privateWs : this.ws;

    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    this.sendSubscribe(ws, topics);
  }

  subscribeTicker(symbol: string): void {
    this.queueOrSend([`tickers.${symbol}`]);
  }

  subscribeKline(symbol: string, interval: string): void {
    this.queueOrSend([`kline.${interval}.${symbol}`]);
  }

  subscribeOrderBook(symbol: string): void {
    this.queueOrSend([`orderbook.200.${symbol}`]);
  }

  subscribeTrades(symbol: string): void {
    this.queueOrSend([`publicTrade.${symbol}`]);
  }

  subscribePositions(): void {
    this.queueOrSend(['position']);
  }

  subscribeWallet(): void {
    this.queueOrSend(['wallet']);
  }

  subscribeExecution(): void {
    this.queueOrSend(['execution']);
  }

  subscribeOrder(): void {
    this.queueOrSend(['order']);
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.privateReconnectTimer) clearTimeout(this.privateReconnectTimer);
    if (this.wsPingTimer) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
    if (this.privateWsPingTimer) {
      clearInterval(this.privateWsPingTimer);
      this.privateWsPingTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    if (this.privateWs) {
      try {
        this.privateWs.close();
      } catch {}
      this.privateWs = null;
    }
  }

  private handleTicker(data: any, topic: string): void {
    const symbol = topic.replace('tickers.', '');
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const ticker: RealtimeTicker = {
        symbol: item.symbol || symbol,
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

  private handleKline(data: any, topic: string): void {
    const parts = topic.split('.');
    const interval = parts[1] || '';
    const symbol = parts[2] || '';
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const kline: RealtimeKline = {
        symbol: item.symbol || symbol,
        interval: item.interval || interval,
        timestamp:
          parseInt(item.timestamp) || parseInt(item.start) || parseInt(item.T) || Date.now(),
        open: parseFloat(item.open) || parseFloat(item.o) || 0,
        high: parseFloat(item.high) || parseFloat(item.h) || 0,
        low: parseFloat(item.low) || parseFloat(item.l) || 0,
        close: parseFloat(item.close) || parseFloat(item.c) || 0,
        volume: parseFloat(item.volume) || parseFloat(item.v) || 0,
        turnover: parseFloat(item.turnover) || parseFloat(item.qv) || 0,
      };
      const key = `${kline.symbol}_${kline.interval}`;
      const prev = this.lastKlines.get(key);
      if (prev && prev.timestamp === kline.timestamp && prev.close === kline.close) continue;
      this.lastKlines.set(key, kline);
      this.emit('kline', kline);
    }
  }

  private handleTrade(data: any): void {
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
      this.emit('orderbook', ob);
    } catch (err) {
      logger.error('OrderBook handler error', { error: (err as Error).message });
    }
  }

  private handleWallet(data: any): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const walletUpdate: WalletUpdate = {
        accountType: item.accountType || '',
        totalEquity: item.totalEquity || '0',
        walletBalance: item.walletBalance || '0',
        unrealisedPnl: item.unrealisedPnl || '0',
        coin: item.coin || [],
      };
      this.emit('wallet', walletUpdate);
    }
  }

  private handleExecution(data: any): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const execId = item.execId || '';
      if (execId) {
        if (this.seenExecutionIds.has(execId)) {
          logger.debug('Duplicate execution event ignored', { execId });
          continue;
        }
        this.markSeen(this.seenExecutionIds, execId);
      }

      logger.info('EXECUTION EVENT', {
        symbol: item.symbol,
        execId,
        orderId: item.orderId || '',
        execType: item.execType || '',
        side: item.side || '',
        execQty: item.execQty || '',
        execPrice: item.execPrice || '',
      });

      if (item.execType === 'AdlTrade' || item.execType === 'Liquidation') {
        logger.warn('Liquidation detected via execution WebSocket', {
          symbol: item.symbol,
          execType: item.execType,
          execQty: item.execQty,
          execPrice: item.execPrice,
        });
        this.emit('liquidation', {
          symbol: item.symbol,
          execType: item.execType,
          filledAmount: parseFloat(item.execQty) || 0,
          fillPrice: parseFloat(item.execPrice) || 0,
          timestamp: Date.now(),
        });
      }
    }
    this.emit('execution', data);
  }

  private handleOrder(data: any): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const orderId = item.orderId || '';
      const execId = item.execId || '';
      const execType = item.execType || '';
      const isTradeFill = execType === 'Trade' || execType === 'PartialFill';
      if (orderId && !isTradeFill) {
        if (this.seenOrderIds.has(orderId)) {
          continue;
        }
        this.markSeen(this.seenOrderIds, orderId);
      }
      if (execId && this.seenExecutionIds.has(execId)) {
        continue;
      }
      if (execId) this.markSeen(this.seenExecutionIds, execId);

      const stopType: string = item.stopOrderType || '';
      const orderStatus: string = item.orderStatus || '';
      const isReduceOnly = item.reduceOnly === true;
      const isFilled = orderStatus === 'Filled';

      if (isReduceOnly && isFilled && (stopType === 'StopLoss' || stopType === 'TakeProfit')) {
        const hit: ProtectiveOrderHit = {
          symbol: item.symbol || '',
          side: item.side || 'Sell',
          orderId: item.orderId || '',
          stopOrderType: stopType as 'StopLoss' | 'TakeProfit',
          filledAmount: parseFloat(item.cumExecQty) || 0,
          fillPrice: parseFloat(item.avgPrice) || 0,
          timestamp: Date.now(),
        };
        logger.info('Protective order hit', {
          type: stopType,
          symbol: hit.symbol,
          filledAmount: hit.filledAmount,
          fillPrice: hit.fillPrice,
        });
        this.emit('sl_tp_hit', hit);
      }
    }
    this.emit('order', data);
  }

  private prevPositionSizes = new Map<string, number>();
  private static readonly MAX_POSITION_TRACKING = 500;

  private handlePosition(data: any): void {
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      const positionUpdate: PositionUpdate = {
        symbol: item.symbol || '',
        side: item.side || '',
        size: parseFloat(item.size) || 0,
        entryPrice: parseFloat(item.entryPrice) || 0,
        markPrice: parseFloat(item.markPrice) || 0,
        unrealisedPnl: parseFloat(item.unrealisedPnl) || 0,
        realisedPnl: parseFloat(item.realisedPnl) || 0,
        liquidationPrice: parseFloat(item.liquidationPrice) || 0,
        leverage: item.leverage || '1',
        timestamp: Date.now(),
      };
      this.emit('position', positionUpdate);

      const sym = item.symbol || '';
      const prevSize = this.prevPositionSizes.get(sym) ?? 0;
      const currSize = parseFloat(item.size) || 0;
      if (currSize > 0) {
        this.prevPositionSizes.set(sym, currSize);
        if (this.prevPositionSizes.size > BybitRealtime.MAX_POSITION_TRACKING) {
          this.prevPositionSizes.clear();
        }
      } else if (this.prevPositionSizes.has(sym)) {
        this.prevPositionSizes.delete(sym);
      }

      if (prevSize > 0 && currSize === 0) {
        logger.info('Position fully closed via WebSocket', { symbol: sym });
        // Carry the authoritative exchange figures so the consumer can compute
        // a real PnL instead of falling back to a zero-pnl entry price.
        this.emit('position_closed', {
          symbol: sym,
          timestamp: Date.now(),
          side: positionUpdate.side,
          entryPrice: positionUpdate.entryPrice,
          markPrice: positionUpdate.markPrice,
          realisedPnl: positionUpdate.realisedPnl,
          avgPrice: parseFloat(item.avgPrice) || positionUpdate.markPrice,
        });
        this.prevPositionSizes.delete(sym);
      } else if (prevSize > 0 && currSize < prevSize && currSize > 0) {
        logger.info('Position partially reduced via WebSocket', {
          symbol: sym,
          prevSize,
          currSize,
          reducedBy: prevSize - currSize,
        });
      }
    }
  }
}
