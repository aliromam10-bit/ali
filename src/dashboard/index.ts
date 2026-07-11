import http from 'http';
import fs from 'fs';
import path from 'path';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { type BybitConnector } from '../exchange';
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
  private lastConnectedAt: string | null = null;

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
  }

  stop(): void {
    if (this.intervalHandle) clearInterval(this.intervalHandle);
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
    const isDemo = process.env.USE_DEMO === 'true';
    const isTestnet = process.env.USE_TESTNET !== 'false' && !isDemo;
    const mode = isDemo ? 'demo' : isTestnet ? 'testnet' : 'live';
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
    let balanceData: DashboardData['balance'] = null;
    try {
      const bal = await this.connector.fetchBalance();
      const usdt = bal.USDT;
      if (usdt) {
        balanceData = {
          total: (usdt.free ?? 0) + (usdt.used ?? 0),
          free: usdt.free ?? 0,
          used: usdt.used ?? 0,
        };
      }
    } catch (err) {
      const e = err as Error & { constructor?: { name?: string } };
      logger.error('Failed to fetch balance', { error: e.message });
      if (e.message?.includes('API key is invalid') || e.message?.includes('10003')) {
        ReasoningFeed.getInstance().push(
          'SYSTEM',
          '❌ API key is invalid — go to https://testnet.bybit.com, create a new API key, and update in Settings',
        );
      } else if (e.message?.includes('AuthenticationError')) {
        ReasoningFeed.getInstance().push('SYSTEM', `❌ Authentication failed — ${e.message}`);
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
      const { apiKey, apiSecret, useTestnet } = req.body;
      const envPath = path.join(__dirname, '..', '..', '.env');
      let envContent = '';
      if (fs.existsSync(envPath)) {
        envContent = fs.readFileSync(envPath, 'utf8');
      }
      const lines = envContent.split('\n').filter((l) => {
        const trimmed = l.trim();
        if (trimmed.startsWith('BYBIT_API_KEY=')) return false;
        if (trimmed.startsWith('BYBIT_API_SECRET=')) return false;
        if (trimmed.startsWith('USE_TESTNET=')) return false;
        return true;
      });
      if (apiKey) lines.push(`BYBIT_API_KEY=${apiKey}`);
      if (apiSecret) lines.push(`BYBIT_API_SECRET=${apiSecret}`);
      lines.push(`USE_TESTNET=${useTestnet !== false}`);
      fs.writeFileSync(envPath, lines.join('\n') + '\n');
      process.env.BYBIT_API_KEY = apiKey ?? process.env.BYBIT_API_KEY;
      process.env.BYBIT_API_SECRET = apiSecret ?? process.env.BYBIT_API_SECRET;
      process.env.USE_TESTNET = useTestnet !== false ? 'true' : 'false';
      logger.info('Configuration saved to .env');
      this.lastConnectedAt = new Date().toISOString();
      res.json({
        success: true,
        message: 'Configuration saved. Restart the bot for changes to take full effect.',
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

  private handleSignal(body: Record<string, unknown>, res: express.Response): void {
    if (body?.signal) this.pushSignal(body.signal as TradeSignal);
    res.json({ success: true });
  }

  private handleConnection(ws: WebSocket): void {
    logger.info('Dashboard client connected');
    ws.on('close', () => logger.info('Dashboard client disconnected'));
  }
}
