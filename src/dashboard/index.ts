import http from 'http';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { type BybitConnector } from '../exchange';
import { loadConfig } from '../config';
import { type MarketDataModule } from '../data';
import { type StrategyEngine } from '../strategy/engine';
import { type RiskManager } from '../risk/index';
import { type TradeRecord } from '../risk/types';
import { type OrderExecutor } from '../execution/index';
import { type TradeSignal, type StrategyAuditRecord } from '../strategy/types';
import { type ManipulationReport } from '../data/types';
import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { BybitRealtime } from '../data/realtime';
import {
  ema, rsi, macd, adx, atr, bollinger,
} from '../strategy/indicators';

interface ConnectionInfo {
  mode: string;
  maskedKey: string;
  connectedAt: string | null;
  lastConnectionAttempt: string | null;
}

interface StrategyDetail {
  name: string;
  vote: string;
  weight: number;
  score: number;
  timestamp: string;
}

interface DetectorDetail {
  name: string;
  score: number;
  reason: string;
  triggered: boolean;
}

interface BalanceData {
  totalEquity: number | null;
  walletBalance: number | null;
  marginBalance: number | null;
  availableBalance: number | null;
}

interface IndicatorValues {
  rsi: number | null;
  ema9: number | null;
  ema21: number | null;
  macd: { value: number | null; signal: number | null; histogram: number | null };
  adx: number | null;
  atr: number | null;
  upperBB: number | null;
  lowerBB: number | null;
  middleBB: number | null;
}

interface MarketDataSnapshot {
  currentPrice: number | null;
  spread: number | null;
  spreadPercent: number | null;
  bidDepth: number | null;
  askDepth: number | null;
  lastUpdate: string | null;
  orderBookBids: { price: number; amount: number }[];
  orderBookAsks: { price: number; amount: number }[];
  candles: { timestamp: number; open: number; high: number; low: number; close: number; volume: number }[];
  volume24h?: number | null;
  high24h?: number | null;
  low24h?: number | null;
  change24h?: number | null;
  fundingRate?: number | null;
}

interface DashboardData {
  balance: BalanceData | null;
  openPositions: TradeRecord[];
  dailyPnl: number;
  maxDailyLoss: number;
  positionsRemaining: number;
  killSwitchActive: boolean;
  recentSignals: TradeSignal[];
  latestAuditRecord: StrategyAuditRecord | null;
  latestManipulationReport: ManipulationReport | null;
  connection: ConnectionInfo;
  strategyDetails: StrategyDetail[];
  detectorDetails: DetectorDetail[];
  strategiesCount: number;
  feedMessages: import('../reasoning/types').FeedMessage[];
  dataTimestamp: string;
  indicators: IndicatorValues;
  marketData: MarketDataSnapshot;
}

function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 4) return '****';
  return key.slice(0, 2) + '****' + key.slice(-4);
}

const POLL_INTERVAL = 1_000;

export class DashboardServer {
  private readonly app: express.Express;
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly connector: BybitConnector;
  private readonly riskManager: RiskManager;
  private readonly executor: OrderExecutor;
  private readonly port: number;
  private realtime: BybitRealtime;
  private marketDataModule: MarketDataModule | null = null;
  private strategyEngine: StrategyEngine | null = null;
  private recentSignals: TradeSignal[] = [];
  private latestAuditRecord: StrategyAuditRecord | null = null;
  private latestManipulationReport: ManipulationReport | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private balanceRefreshHandle: ReturnType<typeof setInterval> | null = null;
  private lastConnectedAt: string | null = null;
  private cachedBalance: BalanceData | null = null;
  private openPositions: TradeRecord[] = [];
  private dailyPnl = 0;
  private cachedIndicators: IndicatorValues = {
    rsi: null, ema9: null, ema21: null,
    macd: { value: null, signal: null, histogram: null },
    adx: null, atr: null,
    upperBB: null, lowerBB: null, middleBB: null,
  };
  private cachedCandles: { timestamp: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
  private candleTimestamps: Set<number> = new Set();

  constructor(
    connector: BybitConnector,
    riskManager: RiskManager,
    executor: OrderExecutor,
    port = 3000,
  ) {
    this.connector = connector;
    this.riskManager = riskManager;
    this.executor = executor;
    this.port = port;

    this.realtime = new BybitRealtime(process.env.USE_DEMO !== 'false');

    this.app = express();
    this.app.use(express.json({ limit: '100kb' }));

    const publicDir = path.join(__dirname, 'public');
    const srcPublicDir = path.join(__dirname, '..', '..', 'src', 'dashboard', 'public');
    const dir = fs.existsSync(publicDir) ? publicDir : (fs.existsSync(srcPublicDir) ? srcPublicDir : null);
    if (dir) {
      this.app.use(express.static(dir));
    }

    this.app.get('/api/status', (_req, res) => this.handleStatus(res));
    this.app.post('/api/kill-switch', (_req, res) => this.handleKillSwitch(res));
    this.app.post('/api/manual-trade', (req, res) => this.handleManualTrade(req, res));
    this.app.post('/api/signal', (req, res) => this.handleSignal(req.body, res));
    this.app.get('/api/config', (_req, res) => this.handleGetConfig(res));
    this.app.post('/api/config', (req, res) => this.handleSaveConfig(req, res));
    this.app.get('/api/candles', (req, res) => this.handleCandles(req, res));

    this.server = http.createServer(this.app);
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on('connection', (ws) => this.handleConnection(ws));
  }

  setMarketDataModule(mdm: MarketDataModule): void {
    this.marketDataModule = mdm;
  }

  setStrategyEngine(engine: StrategyEngine): void {
    this.strategyEngine = engine;
  }

  start(): void {
    this.server.listen(this.port, () => {
      logger.info('Dashboard server started', { port: this.port });
    });

    this.realtime.on('ticker', (ticker) => {
      this.broadcastData();
    });
    this.realtime.on('kline', (kline) => {
      this.handleRealtimeKline(kline);
    });
    this.realtime.on('orderbook', () => {
      this.broadcastData();
    });
    this.realtime.connect();
    this.realtime.subscribeTicker('BTCUSDT');
    this.realtime.subscribeKline('BTCUSDT', '1');
    this.realtime.subscribeKline('BTCUSDT', '5');
    this.realtime.subscribeKline('BTCUSDT', '15');
    this.realtime.subscribeOrderBook('BTCUSDT');
    this.realtime.subscribeTrades('BTCUSDT');

    this.intervalHandle = setInterval(() => this.broadcastData(), POLL_INTERVAL);

    this.balanceRefreshHandle = setInterval(async () => {
      try {
        const bal = await this.connector.fetchBalance();
        const account = (bal.info as any)?.result?.list?.[0];
        if (account?.totalEquity != null) {
          this.cachedBalance = {
            totalEquity: Number(account.totalEquity),
            walletBalance: Number(account.totalWalletBalance ?? account.totalEquity),
            marginBalance: Number(account.totalMarginBalance ?? account.totalEquity),
            availableBalance: Number(account.totalAvailableBalance ?? account.totalEquity),
          };
        }
      } catch (err) {
        logger.error('Balance refresh failed', { error: (err as Error).message });
      }
    }, 10_000);
  }

  stop(): void {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
    if (this.balanceRefreshHandle) clearInterval(this.balanceRefreshHandle);
    this.realtime.disconnect();
    this.wss.close();
    this.server.close();
  }

  pushSignal(signal: TradeSignal): void {
    this.recentSignals.unshift(signal);
    if (this.recentSignals.length > 50) this.recentSignals = this.recentSignals.slice(0, 50);
  }

  pushAuditRecord(record: StrategyAuditRecord): void {
    this.latestAuditRecord = record;
  }

  pushManipulationReport(report: ManipulationReport): void {
    this.latestManipulationReport = report;
  }

  markConnected(): void {
    this.lastConnectedAt = new Date().toISOString();
  }

  setOpenPositions(positions: TradeRecord[]): void {
    this.openPositions = positions;
  }

  setDailyPnl(pnl: number): void {
    this.dailyPnl = pnl;
  }

  private getConnectionInfo(): ConnectionInfo {
    const isDemo = process.env.USE_DEMO !== 'false';
    const mode = isDemo ? 'demo' : 'live';
    return {
      mode,
      maskedKey: maskApiKey(process.env.BYBIT_API_KEY ?? ''),
      connectedAt: this.lastConnectedAt,
      lastConnectionAttempt: this.lastConnectedAt,
    };
  }

  private handleRealtimeKline(kline: any): void {
    const ts = Math.floor(kline.timestamp / 1000) * 1000;
    if (this.candleTimestamps.has(ts)) {
      const idx = this.cachedCandles.findIndex((c) => c.timestamp === ts);
      if (idx >= 0) {
        this.cachedCandles[idx] = {
          timestamp: ts,
          open: kline.open,
          high: Math.max(this.cachedCandles[idx].high, kline.high),
          low: Math.min(this.cachedCandles[idx].low, kline.low),
          close: kline.close,
          volume: kline.volume,
        };
      }
    } else {
      this.cachedCandles.push({
        timestamp: ts,
        open: kline.open,
        high: kline.high,
        low: kline.low,
        close: kline.close,
        volume: kline.volume,
      });
      this.candleTimestamps.add(ts);
      if (this.cachedCandles.length > 200) {
        const removed = this.cachedCandles.shift();
        if (removed) this.candleTimestamps.delete(removed.timestamp);
      }
    }
    this.computeIndicators();
  }

  private computeIndicators(): void {
    const candles = this.cachedCandles;
    if (candles.length < 20) return;

    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const volumes = candles.map((c) => c.volume);

    const rsiVals = rsi(closes, 14);
    const ema9Vals = ema(closes, 9);
    const ema21Vals = ema(closes, 21);
    const macdVals = macd(closes, 12, 26, 9);
    const adxVals = adx(highs, lows, closes, 14);
    const atrVals = atr(highs, lows, closes, 14);
    const bb = bollinger(closes, 20, 2);

    this.cachedIndicators = {
      rsi: rsiVals.length > 0 ? rsiVals[rsiVals.length - 1] : null,
      ema9: ema9Vals.length > 0 ? ema9Vals[ema9Vals.length - 1] : null,
      ema21: ema21Vals.length > 0 ? ema21Vals[ema21Vals.length - 1] : null,
      macd: {
        value: macdVals.macdLine.length > 0 ? macdVals.macdLine[macdVals.macdLine.length - 1] : null,
        signal: macdVals.signalLine.length > 0 ? macdVals.signalLine[macdVals.signalLine.length - 1] : null,
        histogram: macdVals.histogram.length > 0 ? macdVals.histogram[macdVals.histogram.length - 1] : null,
      },
      adx: adxVals.length > 0 ? adxVals[adxVals.length - 1] : null,
      atr: atrVals.length > 0 ? atrVals[atrVals.length - 1] : null,
      upperBB: bb.upper.length > 0 ? bb.upper[bb.upper.length - 1] : null,
      lowerBB: bb.lower.length > 0 ? bb.lower[bb.lower.length - 1] : null,
      middleBB: bb.middle.length > 0 ? bb.middle[bb.middle.length - 1] : null,
    };
  }

  private getMarketData(): MarketDataSnapshot {
    const snapshot = this.marketDataModule?.getSnapshot();
    const ticker = this.realtime.getLatestTicker('BTCUSDT');
    const orderBook = this.realtime.getLatestOrderBook('BTCUSDT');

    let currentPrice: number | null = null;
    let bid = 0, ask = 0;

    if (ticker) {
      currentPrice = ticker.lastPrice;
      bid = ticker.bid1;
      ask = ticker.ask1;
    } else if (snapshot?.orderBook) {
      const ob = snapshot.orderBook;
      bid = ob.bids[0]?.price ?? 0;
      ask = ob.asks[0]?.price ?? 0;
      currentPrice = snapshot.candles?.[snapshot.candles.length - 1]?.close ?? (bid + ask) / 2;
    }

    const spread = ask - bid;
    const mid = (bid + ask) / 2;
    const spreadPercent = mid > 0 ? (spread / mid) * 100 : 0;

    const volume = ticker ? ticker.volume24h : (snapshot?.candles?.length ? snapshot.candles[snapshot.candles.length - 1].volume : null);
    const high24h = ticker ? ticker.high24h : null;
    const low24h = ticker ? ticker.low24h : null;
    const change24h = ticker ? ticker.change24h : null;
    const fundingRate = ticker ? ticker.fundingRate : null;

    const obBids = orderBook?.bids?.slice(0, 12) ?? snapshot?.orderBook?.bids?.slice(0, 12) ?? [];
    const obAsks = orderBook?.asks?.slice(0, 12) ?? snapshot?.orderBook?.asks?.slice(0, 12) ?? [];

    const candles = this.cachedCandles.length > 0
      ? this.cachedCandles.slice(-80)
      : (snapshot?.candles?.slice(-80) ?? []);

    return {
      currentPrice,
      spread: +spread.toFixed(8),
      spreadPercent: +spreadPercent.toFixed(4),
      bidDepth: obBids.reduce((s: number, l: any) => s + l.amount, 0),
      askDepth: obAsks.reduce((s: number, l: any) => s + l.amount, 0),
      lastUpdate: new Date().toISOString(),
      orderBookBids: obBids,
      orderBookAsks: obAsks,
      candles,
      volume24h: volume,
      high24h,
      low24h,
      change24h,
      fundingRate,
    };
  }

  private getStrategyDetails(): StrategyDetail[] {
    const record = this.latestAuditRecord;
    if (!record) return [];
    return record.individualVotes.map((v) => ({
      name: v.strategy,
      vote: v.signal?.type ?? 'HOLD',
      weight: +v.weight.toFixed(3),
      score: +v.score.toFixed(4),
      timestamp: new Date(record.timestamp).toISOString(),
    }));
  }

  private getDetectorDetails(): DetectorDetail[] {
    const report = this.latestManipulationReport;
    if (!report) return [];
    const names = [
      'spoofing', 'wash_trading', 'volume_spike', 'low_liquidity',
      'pump_and_dump', 'stop_hunting', 'spread_widening',
      'funding_rate_spike', 'cross_exchange_divergence',
    ];
    return names.map((name) => {
      const found = report.confidenceScores.find((c) => c.detector === name);
      return {
        name,
        score: found?.score ?? 0,
        reason: found?.reason ?? 'no data',
        triggered: (found?.score ?? 0) > 0,
      };
    });
  }

  private async collectData(): Promise<DashboardData> {
    if (this.cachedBalance === null) {
      try {
        const bal = await this.connector.fetchBalance();
        const account = (bal.info as any)?.result?.list?.[0];
        if (account?.totalEquity != null) {
          this.cachedBalance = {
            totalEquity: Number(account.totalEquity),
            walletBalance: Number(account.totalWalletBalance ?? account.totalEquity),
            marginBalance: Number(account.totalMarginBalance ?? account.totalEquity),
            availableBalance: Number(account.totalAvailableBalance ?? account.totalEquity),
          };
        }
      } catch (err) {
        const e = err as Error & { constructor?: { name?: string } };
        logger.error('Failed to fetch balance', { error: e.message });
        if (e.message?.includes('API key is invalid') || e.message?.includes('10003')) {
          ReasoningFeed.getInstance().push(
            'SYSTEM',
            '❌ API key is invalid — go to https://www.bybit.com/en/help-center/article/How-to-create-a-Demo-Trading-Account, create a new Demo Trading API key, and update in Settings',
          );
        } else if (e.message?.includes('AuthenticationError')) {
          ReasoningFeed.getInstance().push('SYSTEM', `❌ Authentication failed — ${e.message}`);
        }
      }
    }

    const riskConfig = this.riskManager.getConfig();
    const maxDailyLoss = this.cachedBalance?.totalEquity
      ? this.cachedBalance.totalEquity * riskConfig.maxDailyLoss
      : 0;

    const livePositions = this.riskManager.getOpenPositions();
    const livePnl = this.riskManager.getDailyPnl();

    this.openPositions = livePositions;
    this.dailyPnl = livePnl;

    return {
      balance: this.cachedBalance,
      openPositions: livePositions,
      dailyPnl: livePnl,
      maxDailyLoss: +maxDailyLoss.toFixed(2),
      positionsRemaining: Math.max(0, riskConfig.maxOpenPositions - livePositions.length),
      killSwitchActive: this.executor.isKilled(),
      recentSignals: this.recentSignals,
      latestAuditRecord: this.latestAuditRecord,
      latestManipulationReport: this.latestManipulationReport,
      connection: this.getConnectionInfo(),
      marketData: this.getMarketData(),
      strategyDetails: this.getStrategyDetails(),
      detectorDetails: this.getDetectorDetails(),
      strategiesCount: this.strategyEngine
        ? (this.latestAuditRecord?.individualVotes.length ?? 0)
        : 0,
      feedMessages: ReasoningFeed.getInstance().getRecent(50),
      dataTimestamp: new Date().toISOString(),
      indicators: this.cachedIndicators,
    };
  }

  private broadcastData(): void {
    if (this.wss.clients.size === 0) return;
    this.collectData().then((data) => {
      const message = JSON.stringify(data);
      for (const client of this.wss.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(message);
      }
    }).catch((err) => {
      logger.error('Broadcast error', { error: (err as Error).message });
    });
  }

  private async handleStatus(res: express.Response): Promise<void> {
    const data = await this.collectData();
    res.json(data);
  }

  private handleGetConfig(res: express.Response): void {
    res.json(this.getConnectionInfo());
  }

  private handleSaveConfig(req: express.Request, res: express.Response): void {
    try {
      const { apiKey, apiSecret, useDemo } = req.body;
      const envPath = path.join(__dirname, '..', '..', '.env');
      let envContent = '';
      if (fs.existsSync(envPath)) {
        envContent = fs.readFileSync(envPath, 'utf8');
      }
      const newKey = typeof apiKey === 'string' ? apiKey.trim() : '';
      const newSecret = typeof apiSecret === 'string' ? apiSecret.trim() : '';
      const lines = envContent.split('\n').filter((l) => {
        const trimmed = l.trim();
        if (newKey && trimmed.startsWith('BYBIT_API_KEY=')) return false;
        if (newSecret && trimmed.startsWith('BYBIT_API_SECRET=')) return false;
        if (trimmed.startsWith('USE_TESTNET=')) return false;
        if (trimmed.startsWith('USE_DEMO=')) return false;
        return true;
      });
      if (newKey) lines.push(`BYBIT_API_KEY=${newKey}`);
      if (newSecret) lines.push(`BYBIT_API_SECRET=${newSecret}`);
      lines.push(`USE_DEMO=${useDemo !== false}`);
      const cleaned = lines.filter((l, i) => !(l.trim() === '' && lines[i + 1]?.trim() === ''));
      fs.writeFileSync(envPath, cleaned.join('\n').replace(/\n+$/, '') + '\n');
      if (newKey) process.env.BYBIT_API_KEY = newKey;
      if (newSecret) process.env.BYBIT_API_SECRET = newSecret;
      process.env.USE_DEMO = useDemo !== false ? 'true' : 'false';
      this.connector.reconnect(loadConfig());
      logger.info('Configuration saved to .env and connection refreshed');
      this.lastConnectedAt = new Date().toISOString();
      res.json({
        success: true,
        message: 'Configuration saved and applied.',
        maskedKey: maskApiKey(process.env.BYBIT_API_KEY ?? ''),
        mode: process.env.USE_DEMO !== 'false' ? 'demo' : 'live',
      });
    } catch (err) {
      logger.error('Failed to save config', { error: (err as Error).message });
      res.status(500).json({ success: false, message: 'Failed to save configuration' });
    }
  }

  private handleKillSwitch(res: express.Response): void {
    this.executor.killSwitch();
    this.executor.cancelAllOpenOrders();
    res.json({ success: true, message: 'Kill-switch activated' });
  }

  private async handleManualTrade(
    req: express.Request,
    res: express.Response,
  ): Promise<void> {
    const { side, amount, symbol } = req.body as {
      side?: string;
      amount?: number;
      symbol?: string;
    };
    const tradeSide = side === 'SELL' ? 'SELL' : 'BUY';
    const tradeSymbol = 'BTC/USDT:USDT';
    const tradeAmount = Number(amount);

    if (!tradeAmount || tradeAmount <= 0) {
      res.status(400).json({ success: false, message: 'Invalid amount' });
      return;
    }

    logger.info('Manual trade requested', { side: tradeSide, amount: tradeAmount, symbol: tradeSymbol });

    const result = await this.executor.manualMarketOrder(tradeSymbol, tradeSide, tradeAmount);
    if (result.success) {
      res.json({ success: true, message: `Trade opened: ${tradeSide} ${tradeAmount} ${tradeSymbol}` });
    } else {
      logger.error('Manual trade failed', { error: result.error, side: tradeSide, amount: tradeAmount });
      res.status(500).json({ success: false, message: result.error ?? 'Trade failed' });
    }
  }

  private async handleCandles(
    req: express.Request,
    res: express.Response,
  ): Promise<void> {
    try {
      const timeframe = (req.query.timeframe as string) || '1m';
      const symbol = 'BTC/USDT:USDT';
      const limit = parseInt(req.query.limit as string) || 100;
      const raw = await this.connector.fetchOHLCV(symbol, timeframe, limit);
      const candles = raw.map((c) => ({
        timestamp: c[0],
        open: c[1],
        high: c[2],
        low: c[3],
        close: c[4],
        volume: c[5],
      }));
      res.json({ success: true, candles, timeframe });
    } catch (err) {
      logger.error('Failed to fetch candles', { error: (err as Error).message });
      res.status(500).json({ success: false, message: 'Failed to fetch candles' });
    }
  }

  private handleSignal(body: Record<string, unknown>, res: express.Response): void {
    if (body?.signal) this.pushSignal(body.signal as TradeSignal);
    res.json({ success: true });
  }

  private handleConnection(ws: WebSocket): void {
    logger.info('Dashboard client connected');
    ws.on('close', () => logger.info('Dashboard client disconnected'));
  }
}
