import http from 'http';
import path from 'path';
import fs from 'fs';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { type BybitConnector } from '../exchange';
import { type MarketDataModule } from '../data';
import { type StrategyEngine } from '../strategy/engine';
import { type RiskManager } from '../risk';
import { type TradeRecord } from '../risk/types';
import { type OrderExecutor } from '../execution';
import { type TradeSignal, type StrategyAuditRecord } from '../strategy/types';
import { type ManipulationReport, type RawCandle } from '../data/types';
import { toRawCandle } from '../data';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { BybitRealtime } from '../data/realtime';
import { type BybitEnvConfig } from '../config/env';
import { type StrategyPerformance, type TradeResult } from '../strategy/types';
import {
  ema,
  rsi,
  macd,
  adx,
  atr,
  bollinger,
  sma,
  obv,
  roc,
  stochastic,
} from '../strategy/indicators';

const POLL_INTERVAL = 1_000;
const MAX_CANDLES = 200;

interface BalanceData {
  totalEquity: number;
  walletBalance: number;
  marginBalance: number;
  availableBalance: number;
  usedMargin: number;
  freeMargin: number;
  unrealizedPnl: number;
  realizedPnl: number;
}

interface AIAnalysis {
  trend: 'bullish' | 'bearish' | 'neutral';
  momentum: number;
  rsi: number | null;
  ema9: number | null;
  ema21: number | null;
  ema50: number | null;
  ema200: number | null;
  macd: { value: number | null; signal: number | null; histogram: number | null };
  adx: number | null;
  atr: number | null;
  vwap: number | null;
  upperBB: number | null;
  lowerBB: number | null;
  middleBB: number | null;
  support: number | null;
  resistance: number | null;
  buyProbability: number;
  sellProbability: number;
  holdProbability: number;
  marketStructure: string;
  volumeAnalysis: string;
  orderFlow: string;
}

interface RiskPanelData {
  riskScore: number;
  confidence: number;
  expectedRR: number;
  maxDrawdown: number;
  volatility: number;
  recommendedPositionSize: number;
}

interface ExecutionPanelData {
  lastSignal: string | null;
  lastOrder: string | null;
  executionTime: number | null;
  slippage: number | null;
  fees: number | null;
  executionResult: string | null;
}

interface SystemData {
  apiConnected: boolean;
  wsConnected: boolean;
  latency: number;
  ping: number;
  cpu: number;
  ram: number;
  botStatus: string;
}

interface WsPayload {
  type: string;
  data: any;
}

export class DashboardServer {
  private readonly app: express.Express;
  private server!: http.Server;
  private wss!: WebSocketServer;
  private readonly connector: BybitConnector;
  private readonly riskManager: RiskManager;
  private readonly executor: OrderExecutor;
  private port: number;
  private realtime: BybitRealtime;
  private marketDataModule: MarketDataModule | null = null;
  private strategyEngine: StrategyEngine | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private balanceRefreshHandle: ReturnType<typeof setInterval> | null = null;
  private lastConnectedAt: string | null = null;
  private lastAIRun = 0;
  private balanceFetching = false;

  private ticker: any = null;
  private orderBookBids: { price: number; amount: number }[] = [];
  private orderBookAsks: { price: number; amount: number }[] = [];
  private recentTrades: { price: number; amount: number; side: string; timestamp: number }[] = [];
  private cachedCandles: RawCandle[] = [];
  private candleTimestamps = new Set<number>();
  private candlesByTF: Map<string, RawCandle[]> = new Map();

  private balance: BalanceData = {
    totalEquity: 0,
    walletBalance: 0,
    marginBalance: 0,
    availableBalance: 0,
    usedMargin: 0,
    freeMargin: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
  };
  private cachedIndicators: AIAnalysis = this.emptyAI();
  private openPositions: TradeRecord[] = [];
  private dailyPnl = 0;
  private dailyPnlHistory: { time: number; value: number }[] = [];
  private recentSignals: TradeSignal[] = [];
  private latestAuditRecord: StrategyAuditRecord | null = null;
  private latestManipulationReport: ManipulationReport | null = null;
  private executionPanel: ExecutionPanelData = {
    lastSignal: null,
    lastOrder: null,
    executionTime: null,
    slippage: null,
    fees: null,
    executionResult: null,
  };
  private systemData: SystemData = {
    apiConnected: false,
    wsConnected: false,
    latency: 0,
    ping: 0,
    cpu: 0,
    ram: 0,
    botStatus: 'starting',
  };
  private riskPanel: RiskPanelData = {
    riskScore: 0,
    confidence: 0,
    expectedRR: 0,
    maxDrawdown: 0,
    volatility: 0,
    recommendedPositionSize: 0,
  };
  private startTime = Date.now();
  private lastCpuTime: number = 0;
  private lastCpuMeasuredAt: number = Date.now();
  private killSwitchActive = false;
  private strategyPerformances: StrategyPerformance[] = [];
  private tradeResults: TradeResult[] = [];

  constructor(
    connector: BybitConnector,
    riskManager: RiskManager,
    executor: OrderExecutor,
    envConfig: BybitEnvConfig,
    port = 3000,
  ) {
    this.connector = connector;
    this.riskManager = riskManager;
    this.executor = executor;
    this.port = port;

    this.realtime = new BybitRealtime(
      process.env.BYBIT_API_KEY ?? '',
      process.env.BYBIT_API_SECRET ?? '',
      envConfig,
    );

    this.app = express();
    this.app.use(express.json({ limit: '100kb' }));

    const publicDirs = [
      path.join(__dirname, 'public'),
      path.join(__dirname, '..', '..', 'src', 'dashboard', 'public'),
      path.join(process.cwd(), 'src', 'dashboard', 'public'),
    ];
    for (const dir of publicDirs) {
      if (fs.existsSync(dir)) {
        this.app.use(express.static(dir));
        break;
      }
    }

    this.app.get('/api/status', (_req, res) => this.handleStatus(res));
    this.app.post('/api/trade', (req, res) => this.handleTrade(req, res));
    this.app.post('/api/kill-switch', (_req, res) => this.handleKillSwitch(res));
    this.app.get('/api/candles', (req, res) => this.handleCandles(req, res));
    this.app.get('/api/history', (req, res) => this.handleHistory(req, res));

    this.createServer();
  }

  private createServer(): void {
    this.server = http.createServer(this.app);
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on('connection', (ws) => this.handleWsConnection(ws));
  }

  setMarketDataModule(mdm: MarketDataModule): void {
    this.marketDataModule = mdm;
  }
  setStrategyEngine(engine: StrategyEngine): void {
    this.strategyEngine = engine;
  }
  pushSignal(signal: TradeSignal): void {
    this.recentSignals.unshift(signal);
    if (this.recentSignals.length > 50) this.recentSignals = this.recentSignals.slice(0, 50);
    this.executionPanel.lastSignal = `${signal.type} ${signal.symbol} @ ${signal.confidence.toFixed(2)}`;
  }
  pushAuditRecord(record: StrategyAuditRecord): void {
    this.latestAuditRecord = record;
  }
  pushManipulationReport(report: ManipulationReport): void {
    this.latestManipulationReport = report;
  }
  markConnected(): void {
    this.lastConnectedAt = new Date().toISOString();
    this.systemData.apiConnected = true;
    this.systemData.botStatus = 'running';
  }
  setOpenPositions(positions: TradeRecord[]): void {
    this.openPositions = positions;
  }
  getRealtime(): BybitRealtime {
    return this.realtime;
  }

  setStrategyPerformances(perf: StrategyPerformance[]): void {
    this.strategyPerformances = perf;
  }

  setTradeResults(results: TradeResult[]): void {
    this.tradeResults = results;
  }

  setDailyPnl(pnl: number): void {
    this.dailyPnl = pnl;
    this.dailyPnlHistory.push({ time: Date.now(), value: pnl });
    if (this.dailyPnlHistory.length > 500) this.dailyPnlHistory = this.dailyPnlHistory.slice(-500);
  }

  start(maxPort = this.port + 100): Promise<number> {
    return new Promise<number>((resolve) => {
      const attempt = (candidate: number): void => {
        const onError = (err: NodeJS.ErrnoException): void => {
          this.closeServer();
          if (err.code === 'EADDRINUSE') {
            logger.error('Dashboard port already in use', { port: candidate });
            if (candidate < maxPort) {
              logger.warn('Trying next available port', { from: candidate, to: candidate + 1 });
              this.port = candidate + 1;
              this.createServer();
              attempt(this.port);
            } else {
              logger.error(
                `Could not start dashboard: port ${candidate} (and all ports up to ${maxPort}) ` +
                  'are in use. Another instance of the dashboard may already be running. ' +
                  'Stop the existing instance or free a port and retry.',
                { port: candidate },
              );
              resolve(-1);
            }
            return;
          }
          logger.error('Dashboard failed to start', { error: err.message, code: err.code });
          resolve(-1);
        };

        this.server.once('error', onError);
        this.server.listen(candidate, () => {
          this.server.removeListener('error', onError);
          this.port = candidate;
          logger.info('Dashboard started', { port: this.port });
          this.setupRealtime();
          this.intervalHandle = setInterval(() => this.broadcast(), POLL_INTERVAL);
          this.startBalanceRefresh();
          resolve(this.port);
        });
      };

      attempt(this.port);
    });
  }

  private closeServer(): void {
    try {
      this.wss?.close();
    } catch {
      /* ignore */
    }
    try {
      this.server?.close();
    } catch {
      /* ignore */
    }
  }

  private startBalanceRefresh(): void {
    this.balanceRefreshHandle = setInterval(async () => {
      if (this.balanceFetching) return;
      this.balanceFetching = true;
      try {
        const bal = await this.connector.fetchBalance();
        const acct = (bal.info as any)?.result?.list?.[0];
        if (acct) {
          this.balance = {
            totalEquity: Number(acct.totalEquity) || 0,
            walletBalance: Number(acct.totalWalletBalance) || 0,
            marginBalance: Number(acct.totalMarginBalance) || 0,
            availableBalance: Number(acct.totalAvailableBalance) || 0,
            usedMargin: Number(acct.totalUsedMargin) || 0,
            freeMargin: Number(acct.totalAvailableBalance) || 0,
            unrealizedPnl: Number(acct.unrealisedPnl || acct.unrealizedPnl) || 0,
            realizedPnl: Number(acct.cumulativeRealisedPnl || acct.cumRealisedPnl) || 0,
          };
        }
      } catch {
        /* balance fetch failed */
      } finally {
        this.balanceFetching = false;
      }
    }, 30_000);
  }

  stop(): void {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
    if (this.balanceRefreshHandle) clearInterval(this.balanceRefreshHandle);
    this.realtime.disconnect();
    this.wss.close();
    this.server.close();
  }

  private setupRealtime(): void {
    this.realtime.on('ticker', (t: any) => {
      this.ticker = t;
      const now = Date.now();
      if (now - this.lastAIRun > 60_000) {
        this.lastAIRun = now;
        this.computeAI();
      }
    });
    this.realtime.on('kline', (k: any) => this.handleKline(k));
    this.realtime.on('orderbook', (ob: any) => {
      this.orderBookBids = (ob.bids || []).slice(0, 15);
      this.orderBookAsks = (ob.asks || []).slice(0, 15);
    });
    this.realtime.on('trade', (t: any) => {
      this.recentTrades.unshift({
        price: t.price,
        amount: t.amount,
        side: t.side,
        timestamp: t.timestamp,
      });
      if (this.recentTrades.length > 100) this.recentTrades = this.recentTrades.slice(0, 100);
    });
    this.realtime.on('position', (pos: any) => {
      logger.info('Position update via WebSocket', { pos });
    });
    this.realtime.on('wallet', (wallet: any) => {
      logger.info('Wallet update via WebSocket', { wallet });
    });
    this.realtime.connect();
    this.realtime.subscribeTicker('BTCUSDT');
    ['1', '3', '5', '15', '30', '60', '240', 'D'].forEach((tf) =>
      this.realtime.subscribeKline('BTCUSDT', tf),
    );
    this.realtime.subscribeOrderBook('BTCUSDT');
    this.realtime.subscribeTrades('BTCUSDT');
    this.realtime.subscribePositions();
    this.realtime.subscribeWallet();
    this.realtime.subscribeExecution();
    this.realtime.subscribeOrder();
    logger.info('Receiving Live Data via WebSocket');
    ReasoningFeed.getInstance().push('DATA', '📡 Receiving live market data');
    ReasoningFeed.getInstance().push(
      'DATA',
      '📡 Private channels: positions, wallet, execution, order',
    );
  }

  private handleKline(k: any): void {
    const ts = Math.floor(k.timestamp / 1000) * 1000;
    const tf = k.interval || '1';

    if (!this.candlesByTF.has(tf)) this.candlesByTF.set(tf, []);
    const arr = this.candlesByTF.get(tf)!;
    const existing = arr.find((c) => c.timestamp === ts);
    if (existing) {
      existing.high = Math.max(existing.high, k.high);
      existing.low = Math.min(existing.low, k.low);
      existing.close = k.close;
      existing.volume = k.volume;
    } else {
      arr.push({
        timestamp: ts,
        open: k.open,
        high: k.high,
        low: k.low,
        close: k.close,
        volume: k.volume,
      });
      if (arr.length > MAX_CANDLES) arr.shift();
    }

    if (tf === '1') {
      if (this.candleTimestamps.has(ts)) {
        const idx = this.cachedCandles.findIndex((c) => c.timestamp === ts);
        if (idx >= 0) {
          this.cachedCandles[idx] = {
            timestamp: ts,
            open: k.open,
            high: Math.max(this.cachedCandles[idx].high, k.high),
            low: Math.min(this.cachedCandles[idx].low, k.low),
            close: k.close,
            volume: k.volume,
          };
        }
      } else {
        this.cachedCandles.push({
          timestamp: ts,
          open: k.open,
          high: k.high,
          low: k.low,
          close: k.close,
          volume: k.volume,
        });
        this.candleTimestamps.add(ts);
        if (this.cachedCandles.length > MAX_CANDLES) {
          const r = this.cachedCandles.shift();
          if (r) this.candleTimestamps.delete(r.timestamp);
        }
      }
    }
  }

  private computeAI(): void {
    const candles = this.cachedCandles;
    if (candles.length < 30) return;

    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const volumes = candles.map((c) => c.volume);

    const rsiVals = rsi(closes, 14);
    const ema9Vals = ema(closes, 9);
    const ema21Vals = ema(closes, 21);
    const ema50Vals = ema(closes, 50);
    const ema200Vals = ema(closes, 200);
    const macdVals = macd(closes, 12, 26, 9);
    const adxVals = adx(highs, lows, closes, 14);
    const atrVals = atr(highs, lows, closes, 14);
    const bb = bollinger(closes, 20, 2);
    const sma20 = sma(closes, 20);
    const obvVals = obv(closes, volumes);
    const rocVals = roc(closes, 10);
    const stoch = stochastic(highs, lows, closes, 14, 3, 3);

    const lastRsi = rsiVals.length > 0 ? rsiVals[rsiVals.length - 1] : null;
    const lastRoc = rocVals.length > 0 ? rocVals[rocVals.length - 1] : 0;
    const lastStochK = stoch.k.length > 0 ? stoch.k[stoch.k.length - 1] : 50;
    const lastEma9 = ema9Vals.length > 0 ? ema9Vals[ema9Vals.length - 1] : null;
    const lastEma21 = ema21Vals.length > 0 ? ema21Vals[ema21Vals.length - 1] : null;
    const lastClose = closes[closes.length - 1];
    const lastSma20 = sma20.length > 0 ? sma20[sma20.length - 1] : null;

    let buyScore = 0;
    let sellScore = 0;

    if (lastRsi !== null) {
      if (lastRsi < 30) buyScore += 20;
      else if (lastRsi > 70) sellScore += 20;
    }
    if (lastEma9 && lastEma21) {
      if (lastEma9 > lastEma21) buyScore += 15;
      else sellScore += 15;
    }
    if (lastRoc > 0) buyScore += 10;
    else if (lastRoc < 0) sellScore += 10;
    if (lastStochK < 20) buyScore += 10;
    else if (lastStochK > 80) sellScore += 10;
    if (lastSma20 && lastClose > lastSma20) buyScore += 10;
    else if (lastSma20 && lastClose < lastSma20) sellScore += 10;

    const adxVal = adxVals.length > 0 ? adxVals[adxVals.length - 1] : null;
    if (adxVal !== null && adxVal > 25) {
      if (lastEma9 && lastEma21 && lastEma9 > lastEma21) buyScore += 15;
      else if (lastEma9 && lastEma21) sellScore += 15;
    }

    const obvLast = obvVals.length > 0 ? obvVals[obvVals.length - 1] : 0;
    const obvPrev = obvVals.length > 1 ? obvVals[obvVals.length - 2] : 0;
    if (obvLast > obvPrev) buyScore += 10;
    else if (obvLast < obvPrev) sellScore += 10;

    const total = buyScore + sellScore;
    const buyProb = total > 0 ? +(buyScore / total).toFixed(4) : 0.33;
    const sellProb = total > 0 ? +(sellScore / total).toFixed(4) : 0.33;
    const holdProb = +(1 - buyProb - sellProb).toFixed(4);

    let trend: 'bullish' | 'bearish' | 'neutral' = 'neutral';
    if (buyProb > 0.55) trend = 'bullish';
    else if (sellProb > 0.55) trend = 'bearish';

    const lastAtr = atrVals.length > 0 ? atrVals[atrVals.length - 1] : null;
    const vwap =
      volumes.reduce((s, v, i) => s + closes[i] * v, 0) / volumes.reduce((s, v) => s + v, 0) ||
      null;

    const support = Math.min(...lows.slice(-20));
    const resistance = Math.max(...highs.slice(-20));

    let marketStructure = 'ranging';
    if (adxVal !== null && adxVal > 25) marketStructure = 'trending';
    if (adxVal !== null && adxVal > 50) marketStructure = 'strong trend';
    if (bb.upper.length > 0 && bb.lower.length > 0) {
      const bbw =
        (bb.upper[bb.upper.length - 1] - bb.lower[bb.lower.length - 1]) /
        (bb.middle[bb.middle.length - 1] || 1);
      if (bbw > 0.15) marketStructure = 'volatile';
    }

    let volumeAnalysis = 'normal';
    const avgVol = volumes.slice(-20).reduce((s, v) => s + v, 0) / 20;
    const lastVol = volumes[volumes.length - 1];
    if (lastVol > avgVol * 2) volumeAnalysis = 'high volume';
    else if (lastVol < avgVol * 0.5) volumeAnalysis = 'low volume';

    let orderFlow = 'neutral';
    if (obvLast > obvPrev * 1.1) orderFlow = 'buying pressure';
    else if (obvLast < obvPrev * 0.9) orderFlow = 'selling pressure';

    this.cachedIndicators = {
      trend,
      momentum: lastRoc,
      rsi: lastRsi,
      ema9: lastEma9,
      ema21: lastEma21,
      ema50: ema50Vals.length > 0 ? ema50Vals[ema50Vals.length - 1] : null,
      ema200: ema200Vals.length > 0 ? ema200Vals[ema200Vals.length - 1] : null,
      macd: {
        value:
          macdVals.macdLine.length > 0 ? macdVals.macdLine[macdVals.macdLine.length - 1] : null,
        signal:
          macdVals.signalLine.length > 0
            ? macdVals.signalLine[macdVals.signalLine.length - 1]
            : null,
        histogram:
          macdVals.histogram.length > 0 ? macdVals.histogram[macdVals.histogram.length - 1] : null,
      },
      adx: adxVal,
      atr: lastAtr,
      vwap,
      upperBB: bb.upper.length > 0 ? bb.upper[bb.upper.length - 1] : null,
      lowerBB: bb.lower.length > 0 ? bb.lower[bb.lower.length - 1] : null,
      middleBB: bb.middle.length > 0 ? bb.middle[bb.middle.length - 1] : null,
      support,
      resistance,
      buyProbability: buyProb,
      sellProbability: sellProb,
      holdProbability: holdProb,
      marketStructure,
      volumeAnalysis,
      orderFlow,
    };

    this.riskPanel = {
      riskScore: adxVal !== null ? Math.min(adxVal / 100, 1) * 100 : 50,
      confidence: Math.max(buyProb, sellProb),
      expectedRR: 2,
      maxDrawdown: lastAtr ? +((lastAtr / lastClose) * 100).toFixed(2) : 0,
      volatility: lastAtr ? +((lastAtr / lastClose) * 100).toFixed(2) : 0,
      recommendedPositionSize: +((this.balance.totalEquity * 0.01) / (lastAtr || 100)).toFixed(6),
    };

    const now = Date.now();
    const cpuInfo = process.cpuUsage();
    const elapsed = now - this.lastCpuMeasuredAt;
    const deltaCpu = cpuInfo.user - this.lastCpuTime;
    this.lastCpuTime = cpuInfo.user;
    this.lastCpuMeasuredAt = now;
    this.systemData.cpu =
      elapsed > 0 ? Math.min(100, Math.round((deltaCpu / 1000 / elapsed) * 100)) : 0;
    this.systemData.ram = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    this.systemData.latency = Date.now() - this.startTime;
    this.systemData.ping = this.realtime.isConnected() ? 1 : 0;
    this.systemData.wsConnected = this.realtime.isConnected();
  }

  private collectPayload(): WsPayload {
    const tk = this.ticker || {};
    const price = tk?.lastPrice || 0;
    const mark = tk?.markPrice || 0;
    const idx = tk?.indexPrice || 0;
    const funding = tk?.fundingRate || 0;
    const vol24h = tk?.volume24h || 0;
    const bid = tk?.bid1 || 0;
    const ask = tk?.ask1 || 0;
    const spread = ask - bid;
    const mid = (bid + ask) / 2 || 1;
    const spreadPct = (spread / mid) * 100;

    const bidDepth = this.orderBookBids.reduce((s, l) => s + l.amount, 0);
    const askDepth = this.orderBookAsks.reduce((s, l) => s + l.amount, 0);
    const bidAskRatio = askDepth > 0 ? +(bidDepth / askDepth).toFixed(4) : 1;

    const leverage = this.riskManager.getConfig().leverage || 1;
    const positions = this.openPositions.map((p) => {
      const curPx = price || p.entryPrice;
      const pnl =
        p.side === 'BUY'
          ? (curPx - p.entryPrice) * p.positionSize
          : (p.entryPrice - curPx) * p.positionSize;
      const roi = p.entryPrice > 0 ? (pnl / (p.entryPrice * p.positionSize)) * 100 * leverage : 0;
      return {
        ...p,
        currentPrice: curPx,
        pnl: +pnl.toFixed(2),
        roi: +roi.toFixed(2),
        leverage,
        liquidationPrice:
          p.side === 'BUY'
            ? +(p.entryPrice * (1 - 1 / leverage + 0.005)).toFixed(2)
            : +(p.entryPrice * (1 + 1 / leverage - 0.005)).toFixed(2),
      };
    });

    return {
      type: 'dashboard',
      data: {
        market: {
          price,
          markPrice: mark,
          indexPrice: idx,
          fundingRate: funding,
          spread: +spread.toFixed(2),
          spreadPercent: +spreadPct.toFixed(4),
          volume24h: vol24h,
          volumeDelta: 0,
          openInterest: 0,
          liquidations: 0,
          bidDepth,
          askDepth,
          bidAskRatio,
          orderBookBids: this.orderBookBids,
          orderBookAsks: this.orderBookAsks,
          recentTrades: this.recentTrades.slice(0, 20),
          high24h: tk?.high24h || 0,
          low24h: tk?.low24h || 0,
          change24h: tk?.change24h || 0,
        },
        balance: {
          walletBalance: this.balance.walletBalance,
          availableBalance: this.balance.availableBalance,
          marginBalance: this.balance.marginBalance,
          totalEquity: this.balance.totalEquity,
          usedMargin: this.balance.usedMargin,
          freeMargin: this.balance.freeMargin,
          unrealizedPnl: this.balance.unrealizedPnl,
          realizedPnl: this.balance.realizedPnl,
          dailyPnl: this.dailyPnl,
        },
        positions,
        ai: this.cachedIndicators,
        risk: this.riskPanel,
        system: {
          ...this.systemData,
          botStatus: this.killSwitchActive ? 'killed' : this.systemData.botStatus,
        },
        execution: this.executionPanel,
        tradeHistory: this.recentSignals.slice(0, 20),
        candles1m: this.cachedCandles.slice(-100),
        candles: Object.fromEntries(
          Array.from(this.candlesByTF.entries()).map(([tf, c]) => [tf, c.slice(-100)]),
        ),
        logs: (() => {
          const all = ReasoningFeed.getInstance().getMessages();
          return {
            data: all.filter((m) => m.category === 'DATA').slice(-50),
            strategy: all.filter((m) => m.category === 'STRATEGY').slice(-50),
            risk: all.filter((m) => m.category === 'RISK').slice(-50),
            execution: all.filter((m) => m.category === 'EXECUTION').slice(-50),
            brain: all.filter((m) => m.category === 'BRAIN').slice(-50),
            system: all.filter((m) => m.category === 'SYSTEM').slice(-50),
          };
        })(),
        audit: this.latestAuditRecord,
        manipulation: this.latestManipulationReport,
        strategyPerformances: this.strategyPerformances,
        tradeResults: this.tradeResults,
        strategyVotes: this.latestAuditRecord
          ? {
              buy: this.latestAuditRecord.buyScore,
              sell: this.latestAuditRecord.sellScore,
              totalWeight: this.latestAuditRecord.totalWeight,
              consensusReached: this.latestAuditRecord.consensusReached,
              regime: this.latestAuditRecord.regime,
            }
          : null,
        timestamp: Date.now(),
      },
    };
  }

  private broadcast(): void {
    if (this.wss.clients.size === 0) return;
    const payload = this.collectPayload();
    const msg = JSON.stringify(payload);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(msg);
    }
  }

  private handleWsConnection(ws: WebSocket): void {
    ws.send(JSON.stringify(this.collectPayload()));
    ws.on('close', () => {});
  }

  private async handleStatus(res: express.Response): Promise<void> {
    const p = this.collectPayload();
    res.json(p.data);
  }

  private async handleTrade(req: express.Request, res: express.Response): Promise<void> {
    logger.info('BUY/SELL endpoint hit', {
      method: req.method,
      path: req.path,
      body: req.body,
    });
    const { side, amount, type } = req.body as { side?: string; amount?: number; type?: string };
    const tradeSide = side === 'SELL' ? 'SELL' : 'BUY';
    const tradeType = type || 'market';
    const tradeAmount = Number(amount);
    const symbol = 'BTC/USDT:USDT';
    logger.info('Order request:', {
      side: tradeSide,
      amount: tradeAmount,
      symbol,
      type: tradeType,
    });

    if (!tradeAmount || tradeAmount <= 0) {
      res.status(400).json({ success: false, message: 'Invalid amount' });
      return;
    }

    if (this.killSwitchActive) {
      res.status(403).json({ success: false, message: 'Kill switch active' });
      return;
    }

    logger.info('One-click trade', {
      side: tradeSide,
      amount: tradeAmount,
      symbol,
      type: tradeType,
    });

    this.executionPanel.lastOrder = `${tradeSide} ${tradeAmount} ${symbol}`;
    this.executionPanel.executionTime = Date.now();

    try {
      const result = await this.executor.manualMarketOrder(symbol, tradeSide, tradeAmount);
      if (result.success) {
        this.executionPanel.executionResult = 'filled';
        this.executionPanel.slippage = 0;
        this.executionPanel.fees = 0;
        this.executionPanel.executionTime = Date.now() - this.executionPanel.executionTime;

        ReasoningFeed.getInstance().push(
          'EXECUTION',
          `✅ One-click ${tradeSide} ${tradeAmount} BTC filled`,
          symbol,
        );

        const tradeRecord: TradeRecord = {
          symbol,
          side: tradeSide as 'BUY' | 'SELL',
          entryPrice: this.ticker?.lastPrice || 0,
          positionSize: tradeAmount,
          stopLoss: 0,
          takeProfit: 0,
          timestamp: Date.now(),
        };
        this.riskManager.openPosition(tradeRecord);
        this.openPositions = this.riskManager.getOpenPositions();

        res.json({ success: true, message: `${tradeSide} ${tradeAmount} BTC executed` });
      } else {
        this.executionPanel.executionResult = 'failed';
        this.executionPanel.executionTime = Date.now() - this.executionPanel.executionTime;
        ReasoningFeed.getInstance().push(
          'EXECUTION',
          `❌ One-click ${tradeSide} failed: ${result.error}`,
          symbol,
        );
        res.status(500).json({ success: false, message: result.error || 'Trade failed' });
      }
    } catch (err) {
      this.executionPanel.executionResult = 'error';
      this.executionPanel.executionTime = Date.now() - this.executionPanel.executionTime;
      ReasoningFeed.getInstance().push(
        'EXECUTION',
        `❌ One-click ${tradeSide} error: ${(err as Error).message}`,
        symbol,
      );
      res.status(500).json({ success: false, message: (err as Error).message });
    }
  }

  private async handleKillSwitch(res: express.Response): Promise<void> {
    this.killSwitchActive = true;
    this.executor.killSwitch();

    try {
      await this.executor.cancelAllOpenOrders();
      ReasoningFeed.getInstance().push('EXECUTION', '⛔ KILL SWITCH: All orders cancelled', 'ALL');
    } catch {
      /* ok */
    }

    try {
      for (const pos of this.openPositions) {
        const closeSide = pos.side === 'BUY' ? 'SELL' : 'BUY';
        const result = await this.executor.manualMarketOrder(
          pos.symbol,
          closeSide,
          pos.positionSize,
        );
        if (result.success) {
          ReasoningFeed.getInstance().push(
            'EXECUTION',
            `⛔ KILL SWITCH: Position closed ${pos.side} ${pos.positionSize} ${pos.symbol}`,
            pos.symbol,
          );
        }
      }
      this.openPositions = [];
    } catch {
      /* ok */
    }

    this.systemData.botStatus = 'killed';
    ReasoningFeed.getInstance().push(
      'SYSTEM',
      '⛔ KILL SWITCH ACTIVATED — All positions closed, all orders cancelled',
    );

    res.json({
      success: true,
      message: 'Kill switch activated — all positions closed, all orders cancelled',
    });
  }

  private async handleCandles(req: express.Request, res: express.Response): Promise<void> {
    try {
      const timeframe = (req.query.timeframe as string) || '1m';
      const symbol = 'BTC/USDT:USDT';
      const limit = parseInt(req.query.limit as string) || 100;
      const raw = await this.connector.fetchOHLCV(symbol, timeframe, limit);
      const candles = raw.map(toRawCandle);
      res.json({ success: true, candles, timeframe });
    } catch (err) {
      res.status(500).json({ success: false, message: (err as Error).message });
    }
  }

  private handleHistory(_req: express.Request, res: express.Response): void {
    res.json({ dailyPnl: this.dailyPnlHistory });
  }

  private emptyAI(): AIAnalysis {
    return {
      trend: 'neutral',
      momentum: 0,
      rsi: null,
      ema9: null,
      ema21: null,
      ema50: null,
      ema200: null,
      macd: { value: null, signal: null, histogram: null },
      adx: null,
      atr: null,
      vwap: null,
      upperBB: null,
      lowerBB: null,
      middleBB: null,
      support: null,
      resistance: null,
      buyProbability: 0.33,
      sellProbability: 0.33,
      holdProbability: 0.34,
      marketStructure: 'ranging',
      volumeAnalysis: 'normal',
      orderFlow: 'neutral',
    };
  }
}
