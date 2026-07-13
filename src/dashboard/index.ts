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
}

interface DashboardData {
  balance: { total: number; free: number; used: number } | null;
  openPositions: TradeRecord[];
  dailyPnl: number;
  maxDailyLoss: number;
  positionsRemaining: number;
  killSwitchActive: boolean;
  recentSignals: TradeSignal[];
  latestAuditRecord: StrategyAuditRecord | null;
  latestManipulationReport: ManipulationReport | null;
  connection: ConnectionInfo;
  marketData: MarketDataSnapshot;
  strategyDetails: StrategyDetail[];
  detectorDetails: DetectorDetail[];
  strategiesCount: number;
  feedMessages: import('../reasoning/types').FeedMessage[];
  dataTimestamp: string;
}

function maskApiKey(key: string): string {
  if (!key) return '';
  if (key.length <= 4) return '****';
  return key.slice(0, 2) + '****' + key.slice(-4);
}

const POLL_INTERVAL = 2_000;

export class DashboardServer {
  private readonly app: express.Express;
  private readonly server: http.Server;
  private readonly wss: WebSocketServer;
  private readonly connector: BybitConnector;
  private readonly riskManager: RiskManager;
  private readonly executor: OrderExecutor;
  private readonly port: number;
  private marketDataModule: MarketDataModule | null = null;
  private strategyEngine: StrategyEngine | null = null;
  private recentSignals: TradeSignal[] = [];
  private latestAuditRecord: StrategyAuditRecord | null = null;
  private latestManipulationReport: ManipulationReport | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private balanceRefreshHandle: ReturnType<typeof setInterval> | null = null;
  private lastConnectedAt: string | null = null;
  private cachedBalance: DashboardData['balance'] = null;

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

    this.app = express();
    this.app.use(express.json({ limit: '100kb' }));

    const publicDir = path.join(__dirname, 'public');
    if (fs.existsSync(publicDir)) {
      this.app.use(express.static(publicDir));
    }

    this.app.get('/api/status', (_req, res) => this.handleStatus(res));
    this.app.post('/api/kill-switch', (_req, res) => this.handleKillSwitch(res));
    this.app.post('/api/manual-trade', (req, res) => this.handleManualTrade(req, res));
    this.app.post('/api/signal', (req, res) => this.handleSignal(req.body, res));
    this.app.get('/api/config', (_req, res) => this.handleGetConfig(res));
    this.app.post('/api/config', (req, res) => this.handleSaveConfig(req, res));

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
    this.intervalHandle = setInterval(() => this.broadcast(), POLL_INTERVAL);
    // Refresh balance independently every 10s regardless of WebSocket clients
    this.balanceRefreshHandle = setInterval(async () => {
      try {
        const bal = await this.connector.fetchBalance();
        const account = (bal.info as any)?.result?.list?.[0];
        if (account?.totalEquity != null) {
          const total = Number(account.totalEquity);
          const wallet = Number(account.totalWalletBalance ?? total);
          const margin = Number(account.totalMarginBalance ?? total);
          const usedMargin = margin - Number(account.totalAvailableBalance ?? margin);
          this.cachedBalance = {
            total: +total.toFixed(2),
            free: +wallet.toFixed(2),
            used: +usedMargin.toFixed(2),
          };
        }
      } catch (_) {}
    }, 10_000);
  }

  stop(): void {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
    if (this.balanceRefreshHandle) clearInterval(this.balanceRefreshHandle);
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

  private getMarketData(): MarketDataSnapshot {
    const snapshot = this.marketDataModule?.getSnapshot();
    if (!snapshot || !snapshot.orderBook) {
      const latest = this.latestAuditRecord;
      return {
        currentPrice: null,
        spread: null,
        spreadPercent: null,
        bidDepth: null,
        askDepth: null,
        lastUpdate: latest ? new Date(latest.timestamp).toISOString() : null,
        orderBookBids: [],
        orderBookAsks: [],
        candles: [],
      };
    }
    const ob = snapshot.orderBook;
    const bid = ob.bids[0]?.price ?? 0;
    const ask = ob.asks[0]?.price ?? 0;
    const spread = ask - bid;
    const mid = (bid + ask) / 2;
    const spreadPercent = mid > 0 ? (spread / mid) * 100 : 0;
    const bidDepth = ob.bids.reduce((s, l) => s + l.amount, 0);
    const askDepth = ob.asks.reduce((s, l) => s + l.amount, 0);
    const lastCandle = snapshot.candles?.[snapshot.candles.length - 1];
    return {
      currentPrice: lastCandle?.close ?? mid,
      spread: +spread.toFixed(8),
      spreadPercent: +spreadPercent.toFixed(4),
      bidDepth: +bidDepth.toFixed(4),
      askDepth: +askDepth.toFixed(4),
      lastUpdate: new Date().toISOString(),
      orderBookBids: ob.bids.slice(0, 12),
      orderBookAsks: ob.asks.slice(0, 12),
      candles: snapshot.candles?.slice(-80) ?? [],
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
      'spoofing',
      'wash_trading',
      'volume_spike',
      'low_liquidity',
      'pump_and_dump',
      'stop_hunting',
      'spread_widening',
      'funding_rate_spike',
      'cross_exchange_divergence',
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
    const balanceData = this.cachedBalance;

    // Force a fresh balance fetch on API status requests when cache is empty
    if (balanceData === null) {
      try {
        const bal = await this.connector.fetchBalance();
        const account = (bal.info as any)?.result?.list?.[0];
        if (account?.totalEquity != null) {
          const total = Number(account.totalEquity);
          const wallet = Number(account.totalWalletBalance ?? total);
          const margin = Number(account.totalMarginBalance ?? total);
          const usedMargin = margin - Number(account.totalAvailableBalance ?? margin);
          this.cachedBalance = {
            total: +total.toFixed(2),
            free: +wallet.toFixed(2),
            used: +usedMargin.toFixed(2),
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
    const dailyPnl = this.riskManager.getDailyPnl();
    const openPositions = this.riskManager.getOpenPositions();
    const maxDailyLoss = balanceData ? balanceData.total * riskConfig.maxDailyLoss : 0;

    return {
      balance: balanceData,
      openPositions,
      dailyPnl,
      maxDailyLoss: +maxDailyLoss.toFixed(2),
      positionsRemaining: Math.max(0, riskConfig.maxOpenPositions - openPositions.length),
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
    };
  }

  private async broadcast(): Promise<void> {
    if (this.wss.clients.size === 0) return;
    const data = await this.collectData();
    const message = JSON.stringify(data);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(message);
    }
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
    const tradeSymbol = symbol || 'BTC/USDT';
    const tradeAmount = Number(amount);

    if (!tradeAmount || tradeAmount <= 0) {
      res.status(400).json({ success: false, message: 'Invalid amount' });
      return;
    }

    const result = await this.executor.manualMarketOrder(tradeSymbol, tradeSide, tradeAmount);
    if (result.success) {
      res.json({ success: true, message: `Trade opened: ${tradeSide} ${tradeAmount} ${tradeSymbol}` });
    } else {
      res.status(500).json({ success: false, message: result.error ?? 'Trade failed' });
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
