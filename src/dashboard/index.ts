import http from 'http';
import path from 'path';
import fs from 'fs';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { type BybitConnector } from '../exchange';
import { type MarketDataModule } from '../data';
import { type StrategyEngine } from '../strategy/engine';
import { type RiskManager, computeStopLossPrice, computeTakeProfitPrice } from '../risk';
import { type TradeRecord, type ApprovedTradeSignal } from '../risk/types';
import { type OrderExecutor } from '../execution';
import { TradeGuard } from '../trade/guard';
import { type TradeSignal, type StrategyAuditRecord } from '../strategy/types';
import { type ManipulationReport, type RawCandle } from '../data/types';
import { logger, computeVwap } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import { type FeedMessage } from '../reasoning/types';
import { BybitRealtime } from '../data/realtime';
import { type BybitEnvConfig } from '../config/env';
import { type AppSettings, saveSettings as persistSettings } from '../config/settings';
import { type StrategyPerformance, type TradeResult } from '../strategy/types';
import { type AlphaPulse } from '../alphapulse/engine';
import { type NewsFilter } from '../intelligence/news';
import { type MarketIntelligence } from '../intelligence';
import { type PositionScaler } from '../position/scaler';
import { type AiTradeJournal } from '../learning/journal';
import { type PerformanceAnalyticsService } from '../analytics/performance';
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
import { runAdvancedAnalysis, type AdvancedAnalysis } from '../analysis';

const POLL_INTERVAL = 1_000;
const MAX_CANDLES = 200;

interface BalanceData {
  totalEquity: number;
  walletBalance: number;
  marginBalance: number;
  availableBalance: number;
  usedMargin: number;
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
  private readonly guard: TradeGuard;
  private port: number;
  private realtime: BybitRealtime;
  private marketDataModule: MarketDataModule | null = null;
  private strategyEngine: StrategyEngine | null = null;
  private alphaPulse: AlphaPulse | null = null;
  private learningEngine: import('../learning/engine').LearningEngine | null = null;
  private newsFilter: NewsFilter | null = null;
  private positionScaler: PositionScaler | null = null;
  private aiTradeJournal: AiTradeJournal | null = null;
  private performanceAnalytics: PerformanceAnalyticsService | null = null;
  private marketIntelligence: MarketIntelligence | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private balanceRefreshHandle: ReturnType<typeof setInterval> | null = null;
  private lastConnectedAt: string | null = null;
  private lastAIRun = 0;
  private lastTickerAt = 0;
  private balanceFetching = false;

  private ticker: any = null;
  private recentTrades: { price: number; amount: number; side: string; timestamp: number }[] = [];
  private candlesByTF: Map<string, RawCandle[]> = new Map();

  private balance: BalanceData = {
    totalEquity: 0,
    walletBalance: 0,
    marginBalance: 0,
    availableBalance: 0,
    usedMargin: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
  };
  private cachedIndicators: AIAnalysis = this.emptyAI();
  private openPositions: TradeRecord[] = [];
  private dailyPnl = 0;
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
  private strategyPerformances: StrategyPerformance[] = [];
  private tradeResults: TradeResult[] = [];
  private readonly dashboardApiKey: string;
  private readonly rateLimitMap = new Map<string, number[]>();
  private readonly RATE_LIMIT_WINDOW = 60_000;
  private readonly RATE_LIMIT_MAX = 10;

  constructor(
    connector: BybitConnector,
    riskManager: RiskManager,
    executor: OrderExecutor,
    envConfig: BybitEnvConfig,
    port = Number(process.env.PORT) || 3000,
    guard: TradeGuard = new TradeGuard(),
    private saveSettingsFn: (s: AppSettings) => void = persistSettings,
    privateKey?: string,
    privateSecret?: string,
  ) {
    this.connector = connector;
    this.riskManager = riskManager;
    this.executor = executor;
    this.guard = guard;
    this.port = port;

    this.realtime = new BybitRealtime(
      privateKey ?? process.env.BYBIT_API_KEY ?? '',
      privateSecret ?? process.env.BYBIT_API_SECRET ?? '',
      envConfig,
    );

    this.dashboardApiKey = process.env.DASHBOARD_API_KEY ?? '';
    if (!this.dashboardApiKey) {
      logger.warn(
        'DASHBOARD_API_KEY not set — sensitive endpoints (trade, kill, settings) will be unauthenticated',
      );
    }

    this.app = express();
    this.app.use((req, res, next) => {
      express.json({ limit: '100kb' })(req, res, (err?: unknown) => {
        if (err) {
          logger.warn('Invalid JSON body received, ignoring', {
            error: (err as Error).message,
          });
          (req as unknown as { body: unknown }).body = {};
        }
        next();
      });
    });

    const publicDirs = [
      path.join(__dirname, 'public'),
      path.join(__dirname, '..', '..', 'src', 'dashboard', 'public'),
      path.join(process.cwd(), 'src', 'dashboard', 'public'),
    ];
    let publicDir = '';
    for (const dir of publicDirs) {
      if (fs.existsSync(dir)) {
        publicDir = dir;
        break;
      }
    }
    if (publicDir) {
      this.app.get('/', (_req, res) => {
        const htmlPath = path.join(publicDir, 'index.html');
        try {
          let html = fs.readFileSync(htmlPath, 'utf8');
          html = html.replace(
            '</head>',
            `<script>const DASHBOARD_API_KEY = ${JSON.stringify(this.dashboardApiKey)};</script>\n</head>`,
          );
          res.type('html').send(html);
        } catch {
          res.status(404).send('Page not found');
        }
      });
      this.app.use(express.static(publicDir));
    }

    const requireApiKey: express.RequestHandler = (req, res, next) => {
      if (!this.dashboardApiKey) return next();
      const provided = req.headers['x-api-key'] as string | undefined;
      if (provided === this.dashboardApiKey) return next();
      res.status(401).json({ success: false, message: 'Unauthorized' });
    };

    const rateLimit: express.RequestHandler = (req, res, next) => {
      const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
      const now = Date.now();
      let hits = this.rateLimitMap.get(ip) ?? [];
      hits = hits.filter((t) => now - t < this.RATE_LIMIT_WINDOW);
      if (hits.length >= this.RATE_LIMIT_MAX) {
        res.status(429).json({ success: false, message: 'Too many requests' });
        return;
      }
      hits.push(now);
      this.rateLimitMap.set(ip, hits);
      next();
    };

    this.app.post('/api/trade', requireApiKey, rateLimit, (req, res) => this.handleTrade(req, res));
    this.app.post('/api/settings', requireApiKey, rateLimit, (req, res) =>
      this.handleSettings(req, res),
    );
    this.app.post('/api/kill', requireApiKey, rateLimit, (req, res) =>
      this.handleKillSwitch(req, res),
    );

    // Lightweight health check for platform monitoring (e.g. Railway healthcheck).
    this.app.get('/health', (_req, res) => {
      const uptimeSec = Math.floor((Date.now() - this.startTime) / 1000);
      const wsConnected = this.realtime.isConnected();
      res.status(200).json({
        status: 'ok',
        uptimeSec,
        mode: this.systemData.botStatus,
        apiConnected: this.systemData.apiConnected,
        wsConnected,
        timestamp: new Date().toISOString(),
      });
    });

    this.createServer();
  }

  private createServer(): void {
    this.server = http.createServer(this.app);
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on('connection', (ws, req) => this.handleWsConnection(ws, req));
  }

  setMarketDataModule(mdm: MarketDataModule): void {
    this.marketDataModule = mdm;
  }
  setStrategyEngine(engine: StrategyEngine): void {
    this.strategyEngine = engine;
  }
  setAlphaPulse(alphaPulse: AlphaPulse): void {
    this.alphaPulse = alphaPulse;
  }
  setLearningEngine(learningEngine: import('../learning/engine').LearningEngine): void {
    this.learningEngine = learningEngine;
  }
  setNewsFilter(newsFilter: NewsFilter): void {
    this.newsFilter = newsFilter;
  }
  setPositionScaler(positionScaler: PositionScaler): void {
    this.positionScaler = positionScaler;
  }
  setAiTradeJournal(aiTradeJournal: AiTradeJournal): void {
    this.aiTradeJournal = aiTradeJournal;
  }
  setPerformanceAnalytics(performanceAnalytics: PerformanceAnalyticsService): void {
    this.performanceAnalytics = performanceAnalytics;
  }
  setMarketIntelligence(mi: MarketIntelligence): void {
    this.marketIntelligence = mi;
  }
  pushSignal(signal: TradeSignal): void {
    this.recentSignals.unshift(signal);
    if (this.recentSignals.length > 50) this.recentSignals = this.recentSignals.slice(0, 50);
    this.executionPanel.lastSignal = `${signal.type} ${signal.symbol} @ ${signal.confidence.toFixed(2)}`;
  }

  recordExecutionFill(side: string, amount: number, symbol: string, result: string, startTime: number): void {
    this.executionPanel.lastOrder = `${side} ${amount} ${symbol}`;
    this.executionPanel.executionResult = result;
    this.executionPanel.executionTime = Date.now() - startTime;
  }

  recordExecutionError(side: string, amount: number, symbol: string, error: string, startTime: number): void {
    this.executionPanel.lastOrder = `${side} ${amount} ${symbol}`;
    this.executionPanel.executionResult = `error: ${error}`;
    this.executionPanel.executionTime = Date.now() - startTime;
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
  markReconnecting(): void {
    this.systemData.apiConnected = false;
    this.systemData.botStatus = 'reconnecting';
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
  }

  private multiSymbolAnalysis: Array<{
    symbol: string;
    price: number;
    volume24h: number;
    change24h: number;
    confidence: number;
  }> = [];

  /** Rich reference-symbol analysis (Market Profile, Order Flow, Liquidity,
   *  FVG, Order Blocks, advanced confidence). Computed from REST candles on a
   *  timer so the dashboard reflects live advanced features immediately,
   *  independent of the (slow-to-backfill) kline WebSocket. */
  private referenceAnalysis: AdvancedAnalysis | null = null;
  private referenceAnalysisHandle: ReturnType<typeof setInterval> | null = null;

  setMultiSymbolAnalysis(
    analysis: Array<{
      symbol: string;
      price: number;
      volume24h: number;
      change24h: number;
      confidence: number;
    }>,
  ): void {
    this.multiSymbolAnalysis = analysis;
  }

  setReferenceAnalysis(analysis: AdvancedAnalysis): void {
    this.referenceAnalysis = analysis;
  }

  /**
   * Pulls fresh reference-symbol candles over REST, runs the full advanced
   * analysis pipeline (Market Profile, Order Flow, Liquidity, FVG, Order
   * Blocks) and mirrors the result into the AI + Risk panels. REST candles are
   * available instantly (unlike the kline WebSocket which only streams the
   * live candle), so the advanced panels populate on first tick instead of
   * waiting 30+ minutes for 1m klines to accumulate.
   */
  private async refreshReferenceAnalysis(): Promise<void> {
    if (!this.marketDataModule) return;
    try {
      const data = await this.marketDataModule.fetchAndSanitize();
      if (data.candles.length < 10) return;
      const analysis = runAdvancedAnalysis(data.candles);
      this.referenceAnalysis = analysis;

      // Mirror the rich analysis into the AI + Risk panels so they never sit
      // empty waiting on the kline WebSocket.
      this.cachedIndicators = {
        ...this.cachedIndicators,
        trend:
          analysis.trendDirection === 'bullish'
            ? 'bullish'
            : analysis.trendDirection === 'bearish'
              ? 'bearish'
              : 'neutral',
        momentum: analysis.momentum,
        rsi: analysis.rsi,
        macd: analysis.macd,
        adx: analysis.adx,
        atr: analysis.atr,
        vwap: analysis.vwap,
        upperBB: analysis.bollingerBands.upper,
        lowerBB: analysis.bollingerBands.lower,
        middleBB: analysis.bollingerBands.middle,
        support: analysis.support,
        resistance: analysis.resistance,
        marketStructure: analysis.marketRegime,
        orderFlow: analysis.orderFlow
          ? analysis.orderFlow.diverging
            ? 'diverging'
            : analysis.orderFlow.cvdTrend > 0
              ? 'buying pressure'
              : analysis.orderFlow.cvdTrend < 0
                ? 'selling pressure'
                : 'neutral'
          : 'neutral',
      };
      this.riskPanel = {
        riskScore: analysis.adx !== null ? Math.min(analysis.adx / 100, 1) * 100 : 50,
        confidence: analysis.confidence,
        expectedRR: 2,
        maxDrawdown: +(analysis.volatility * 100).toFixed(2),
        volatility: +(analysis.volatility * 100).toFixed(2),
        recommendedPositionSize:
          this.balance.totalEquity > 0
            ? +((this.balance.totalEquity * 0.01) / (analysis.atr || 100)).toFixed(6)
            : 0,
      };
    } catch (err) {
      logger.warn('refreshReferenceAnalysis failed', { error: (err as Error).message });
      ReasoningFeed.getInstance().push('SYSTEM', `⚠️ Risk analysis fetch failed: ${(err as Error).message}`);
    }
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
        // Bind to 0.0.0.0 so Railway's proxy can reach the container on $PORT.
        this.server.listen(candidate, '0.0.0.0', () => {
          this.server.removeListener('error', onError);
          this.port = candidate;
          logger.info('Dashboard started', { port: this.port });
          this.setupRealtime();
          this.intervalHandle = setInterval(() => this.broadcast(), POLL_INTERVAL);
          this.startBalanceRefresh();
          // Immediately compute the reference-symbol advanced analysis so the
          // AI / Risk / Market-Profile panels show live data on first render.
          void this.refreshReferenceAnalysis();
          this.referenceAnalysisHandle = setInterval(
            () => void this.refreshReferenceAnalysis(),
            15_000,
          );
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
        const parsed = await this.riskManager.getBalance();
        if (parsed) {
          this.balance = {
            totalEquity: parsed.totalEquity,
            walletBalance: parsed.walletBalance,
            marginBalance: parsed.totalEquity,
            availableBalance: parsed.availableBalance,
            usedMargin: parsed.totalEquity - parsed.availableBalance,
            unrealizedPnl: 0,
            realizedPnl: 0,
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
    if (this.referenceAnalysisHandle) clearInterval(this.referenceAnalysisHandle);
    this.realtime.disconnect();
    this.wss.close();
    this.server.close();
  }

  private setupRealtime(): void {
    this.realtime.on('ticker', (t: any) => {
      this.ticker = t;
      this.lastTickerAt = Date.now();
      const now = Date.now();
      if (now - this.lastAIRun > 60_000) {
        this.lastAIRun = now;
        this.computeAI();
      }
    });
    this.realtime.on('kline', (k: any) => this.handleKline(k));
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
      logger.info('Position update', { symbol: pos.symbol, side: pos.side, size: pos.size });
    });
    this.realtime.on('wallet', (wallet: any) => {
      logger.info('Wallet update', { totalEquity: wallet.totalEquity });
    });
    this.realtime.connect();
    this.realtime.subscribeTicker('BTCUSDT');
    ['1', '3', '5', '15', '30', '60', '240', 'D'].forEach((tf) =>
      this.realtime.subscribeKline('BTCUSDT', tf),
    );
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
  }

  private computeAI(): void {
    const candles = this.candlesByTF.get('1') ?? [];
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

    let orderFlow = 'neutral';
    if (obvLast > obvPrev * 1.1) orderFlow = 'buying pressure';
    else if (obvLast < obvPrev * 0.9) orderFlow = 'selling pressure';

    const total = buyScore + sellScore;
    const buyProb = total > 0 ? +(buyScore / total).toFixed(4) : 0.33;
    const sellProb = total > 0 ? +(sellScore / total).toFixed(4) : 0.33;
    const holdProb = +(1 - buyProb - sellProb).toFixed(4);

    let trend: 'bullish' | 'bearish' | 'neutral' = 'neutral';
    if (buyProb > 0.55) trend = 'bullish';
    else if (sellProb > 0.55) trend = 'bearish';

    const lastAtr = atrVals.length > 0 ? atrVals[atrVals.length - 1] : null;
    const vwap = computeVwap(highs, lows, closes, volumes);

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
    this.systemData.latency = this.lastTickerAt > 0 ? Date.now() - this.lastTickerAt : 0;
    this.systemData.ping = this.realtime.isConnected() ? 1 : 0;
    this.systemData.wsConnected = this.realtime.isConnected();
  }

  private buildPerformance(): Record<string, unknown> {
    const trades = this.tradeResults;
    const total = trades.length;
    const wins = trades.filter((t) => t.pnl > 0).length;
    const losses = trades.filter((t) => t.pnl < 0).length;
    const winRate = total > 0 ? wins / total : 0;

    const grossProfit = trades.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
    const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
    const profitFactor =
      grossLoss > 0 ? +(grossProfit / grossLoss).toFixed(2) : grossProfit > 0 ? Infinity : 0;

    // Max drawdown over the closed-trade equity curve.
    const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
    const startingEquity = (this.balance.totalEquity || 0) - totalPnl;
    let peak = startingEquity;
    let maxDrawdown = 0;
    let running = startingEquity;
    for (const t of trades) {
      running += t.pnl;
      if (running > peak) peak = running;
      const dd = peak - running;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const sumPnl = (from: number) =>
      +trades
        .filter((t) => now - t.exitTime <= from)
        .reduce((s, t) => s + t.pnl, 0)
        .toFixed(2);

    const perfs = this.strategyPerformances;
    const avgConfidence =
      perfs.length > 0 ? perfs.reduce((s, p) => s + (p.confidence ?? 1), 0) / perfs.length : 1;

    const totalSize = this.openPositions.reduce((s, p) => s + p.positionSize, 0);
    const cfg = this.riskManager.getConfig();

    return {
      totalTrades: total,
      wins,
      losses,
      winRate: +winRate.toFixed(4),
      profitFactor,
      maxDrawdown: +maxDrawdown.toFixed(2),
      dailyPnl: sumPnl(dayMs),
      weeklyPnl: sumPnl(7 * dayMs),
      monthlyPnl: sumPnl(30 * dayMs),
      aiConfidence: +Math.min(1, avgConfidence).toFixed(4),
      aiConfidenceRaw: +avgConfidence.toFixed(3),
      currentLeverage: cfg.leverage ?? 1,
      openPositionSize: +totalSize.toFixed(8),
      riskPercent: +(cfg.maxRiskPerTrade * 100).toFixed(2),
      consecutiveLosses: this.riskManager.getStatus().consecutiveLosses,
      halted: this.riskManager.getStatus().halted,
    };
  }

  private buildAlphaPulse(): Record<string, unknown> | null {
    if (!this.alphaPulse) return null;
    try {
      const ranked = this.alphaPulse
        .getRankings()
        .slice(0, 15)
        .map((m) => ({
          name: m.name,
          version: m.version,
          status: m.status,
          compositeScore: m.metrics?.compositeScore ?? 0,
          sharpe: m.metrics?.sharpe ?? 0,
          sortino: m.metrics?.sortino ?? 0,
          calmar: m.metrics?.calmar ?? 0,
          maxDrawdown: m.metrics?.maxDrawdown ?? 0,
          winRate: m.metrics?.winRate ?? 0,
          expectancy: m.metrics?.expectancy ?? 0,
          trades: m.metrics?.totalTrades ?? 0,
          lineage: m.lineage,
        }));
      const daily = this.alphaPulse.getReport('daily');
      return {
        strategyCount: ranked.length,
        rankings: ranked,
        regime: daily.regime,
        summary: daily.summary,
        activated: daily.activated,
        disabled: daily.disabled,
        evolved: daily.evolved,
        lessonsLearned: daily.lessonsLearned,
        performanceDelta: daily.performanceDelta,
      };
    } catch (err) {
      logger.warn('buildAlphaPulse failed', { error: (err as Error).message });
      return null;
    }
  }

  private collectPayload(): WsPayload {
    logger.debug('collectPayload: data availability', {
      hasTicker: !!this.ticker,
      hasNewsFilter: !!this.newsFilter,
      hasAiTradeJournal: !!this.aiTradeJournal,
      hasPositionScaler: !!this.positionScaler,
      hasPerformanceAnalytics: !!this.performanceAnalytics,
      hasReferenceAnalysis: !!this.referenceAnalysis,
      hasLatestAuditRecord: !!this.latestAuditRecord,
      hasStrategyEngine: !!this.strategyEngine,
      strategyPerformanceCount: this.strategyPerformances.length,
      candlesCount: this.candlesByTF.get('1')?.length ?? 0,
      riskPanelValues: JSON.stringify(this.riskPanel),
      aiTrend: this.cachedIndicators.trend,
      aiBuyProb: this.cachedIndicators.buyProbability,
    });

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
          volumeDelta: 0,
          openInterest: (() => {
            if (!this.marketIntelligence) return 0;
            const d = this.marketIntelligence.getData();
            if (!d) return 0;
            const btcOi = d.openInterest['BTCUSDT'] ?? d.openInterest['BTCUSD'] ?? 0;
            return btcOi;
          })(),
          liquidations: (() => {
            if (!this.marketIntelligence) return 0;
            const d = this.marketIntelligence.getData();
            if (!d) return 0;
            return d.openInterest['BTCUSDT'] ? Math.round(d.openInterest['BTCUSDT'] * 0.001) : 0;
          })(),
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
          unrealizedPnl: this.balance.unrealizedPnl,
          realizedPnl: this.balance.realizedPnl,
          dailyPnl: this.dailyPnl,
        },
        capital: {
          totalBalance: this.balance.totalEquity,
          capitalAllocationPercent: this.riskManager.getConfig().capitalAllocationPercent,
          allocatedCapital: +(
            this.balance.totalEquity *
            (this.riskManager.getConfig().capitalAllocationPercent / 100)
          ).toFixed(2),
        },
        positions,
        ai: this.cachedIndicators,
        risk: this.riskPanel,
        system: {
          ...this.systemData,
          botStatus: this.systemData.botStatus,
          killSwitchEngaged: this.riskManager.isKillSwitchEngaged(),
        },
        execution: this.executionPanel,
        tradeHistory: this.recentSignals.slice(0, 20),
        logs: (() => {
          const buckets: Record<string, FeedMessage[]> = {
            DATA: [],
            STRATEGY: [],
            RISK: [],
            EXECUTION: [],
            BRAIN: [],
            SYSTEM: [],
          };
          for (const m of ReasoningFeed.getInstance().getMessages()) {
            const b = buckets[m.category];
            if (b) b.push(m);
          }
          return {
            data: buckets.DATA.slice(-50),
            strategy: buckets.STRATEGY.slice(-50),
            risk: buckets.RISK.slice(-50),
            execution: buckets.EXECUTION.slice(-50),
            brain: buckets.BRAIN.slice(-50),
            system: buckets.SYSTEM.slice(-50),
          };
        })(),
        audit: this.latestAuditRecord,
        manipulation: this.latestManipulationReport,
        strategyPerformances: this.strategyPerformances,
        tradeResults: this.tradeResults,
        performance: this.buildPerformance(),
        alphapulse: this.buildAlphaPulse(),
        strategyVotes: this.latestAuditRecord
          ? {
              buy: this.latestAuditRecord.buyScore,
              sell: this.latestAuditRecord.sellScore,
              totalWeight: this.latestAuditRecord.totalWeight,
              consensusReached: this.latestAuditRecord.consensusReached,
              regime: this.latestAuditRecord.regime,
            }
          : null,
        multiSymbolAnalysis: this.multiSymbolAnalysis.slice(0, 50),
        advancedAnalysis: this.referenceAnalysis,
        news: (() => {
          const base: Record<string, any> = {};
          if (this.newsFilter) {
            base.blocked = this.newsFilter.shouldBlock().blocked;
            base.upcoming = this.newsFilter.upcoming(336).slice(0, 20);
          }
          if (this.marketIntelligence) {
            const data = this.marketIntelligence.getData();
            if (data?.headlines?.length) {
              base.headlines = data.headlines;
            }
          }
          return Object.keys(base).length > 0 ? base : null;
        })(),
        fearGreed: this.marketIntelligence
          ? (() => {
              const d = this.marketIntelligence.getData();
              if (!d) return null;
              return { index: d.fearGreedIndex, label: d.fearGreedLabel };
            })()
          : null,
        scaler: this.positionScaler
          ? (() => {
              const scaler = this.positionScaler;
              return {
                open: this.riskManager.getOpenPositions().map((p) => ({
                  symbol: p.symbol,
                  scaleIns: scaler.getScaleInCount(p.symbol),
                })),
              };
            })()
          : null,
        journal: this.aiTradeJournal
          ? {
              entries: this.aiTradeJournal.getEntries().slice(-10).reverse(),
              featureStats: this.aiTradeJournal.featureStats().slice(0, 10),
              stats: this.aiTradeJournal.getStats(),
            }
          : null,
        performanceAnalytics: this.performanceAnalytics
          ? (() => {
              try {
                return this.performanceAnalytics.compute();
              } catch (err) {
                logger.warn('Performance analytics compute failed', {
                  error: (err as Error).message,
                });
                return null;
              }
            })()
          : null,
        scanner: {
          totalSymbols: this.multiSymbolAnalysis.length,
          topOpportunities: this.multiSymbolAnalysis
            .filter((s) => s.confidence > 60)
            .sort((a, b) => b.confidence - a.confidence)
            .slice(0, 10),
          topVolume: [...this.multiSymbolAnalysis]
            .sort((a, b) => b.volume24h - a.volume24h)
            .slice(0, 10),
        },
        learning: {
          totalTrades: this.learningEngine
            ? this.learningEngine.getState().totalTradesTracked
            : this.tradeResults.length,
          recentChanges: this.learningEngine ? this.learningEngine.getState().recentChanges : [],
          active: this.learningEngine != null,
          memoryPersisted: this.learningEngine != null,
        },
        timestamp: Date.now(),
      },
    };
  }

  private broadcast(): void {
    if (this.wss.clients.size === 0) {
      logger.debug('broadcast: no connected clients');
      return;
    }
    let payload: WsPayload;
    try {
      payload = this.collectPayload();
    } catch (err) {
      logger.error('broadcast: collectPayload threw', { error: (err as Error).message });
      return;
    }
    let msg: string;
    try {
      msg = JSON.stringify(payload);
    } catch (err) {
      logger.error('broadcast: JSON.stringify threw', {
        error: (err as Error).message,
        keys: Object.keys(payload.data),
      });
      return;
    }
    logger.debug('broadcast: sending payload', {
      clientCount: this.wss.clients.size,
      payloadSize: msg.length,
      hasAudit: !!payload.data.audit,
      hasStrategyVotes: !!payload.data.strategyVotes,
      hasReferenceAnalysis: !!payload.data.advancedAnalysis,
      hasNews: !!payload.data.news,
      hasJournal: !!payload.data.journal,
      hasScaler: !!payload.data.scaler,
      hasPerfAnalytics: !!payload.data.performanceAnalytics,
      strategyPerfCount: (payload.data.strategyPerformances as any[])?.length ?? -1,
      hasRisk: !!payload.data.risk,
      hasAI: !!payload.data.ai,
      hasExecution: !!payload.data.execution,
    });
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(msg);
    }
  }

  private handleWsConnection(ws: WebSocket, req?: http.IncomingMessage): void {
    if (this.dashboardApiKey) {
      const params = new URLSearchParams(req?.url?.split('?')[1] ?? '');
      const key = params.get('apiKey') ?? '';
      if (key !== this.dashboardApiKey) {
        ws.close(4001, 'Unauthorized');
        return;
      }
    }
    try {
      const initialPayload = JSON.stringify(this.collectPayload());
      ws.send(initialPayload);
    } catch (err) {
      logger.error('handleWsConnection: failed to send initial payload', {
        error: (err as Error).message,
      });
    }
    ws.on('close', () => {});
  }

  private handleSettings(req: express.Request, res: express.Response): void {
    const { capitalAllocationPercent } = req.body as { capitalAllocationPercent?: number };
    const pct =
      capitalAllocationPercent === undefined ? undefined : Number(capitalAllocationPercent);
    if (pct === undefined || !Number.isFinite(pct) || pct < 1 || pct > 100) {
      res
        .status(400)
        .json({ success: false, message: 'Capital allocation must be between 1% and 100%' });
      return;
    }
    const result = this.riskManager.setCapitalAllocationPercent(pct);
    if (!result.success) {
      res.status(400).json({ success: false, message: result.reason ?? 'invalid value' });
      return;
    }
    this.saveSettingsFn({ capitalAllocationPercent: result.value! });
    res.json({ success: true, capitalAllocationPercent: result.value });
  }

  private async handleKillSwitch(req: express.Request, res: express.Response): Promise<void> {
    const { action } = req.body as { action?: string };
    if (action === 'engage') {
      this.riskManager.engageKillSwitch();
      ReasoningFeed.getInstance().push(
        'RISK',
        '🛑 EMERGENCY KILL SWITCH ENGAGED — all positions will be liquidated',
      );
      res.json({ success: true, message: 'Kill switch engaged' });
    } else if (action === 'disengage') {
      this.riskManager.disengageKillSwitch();
      ReasoningFeed.getInstance().push('RISK', '✅ Kill switch disengaged — trading resumed');
      res.json({ success: true, message: 'Kill switch disengaged' });
    } else {
      res
        .status(400)
        .json({ success: false, message: 'Invalid action. Use "engage" or "disengage".' });
    }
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
    logger.info('ORDER REQUEST (one-click)', {
      side: tradeSide,
      amount: tradeAmount,
      symbol,
      type: tradeType,
    });

    if (!tradeAmount || tradeAmount <= 0) {
      res.status(400).json({ success: false, message: 'Invalid amount' });
      return;
    }

    let isReverse = false;
    const gate = this.guard.canPlaceOrder(symbol);
    if (!gate.allowed) {
      if (gate.reason === 'position already open') {
        const existingPos = this.riskManager.getPosition(symbol);
        if (existingPos && existingPos.side !== tradeSide) {
          logger.info('One-click reverse: closing existing position first', {
            symbol,
            existingSide: existingPos.side,
            newSide: tradeSide,
            size: existingPos.positionSize,
          });
          const closeResult = await this.executor.closePosition(
            symbol,
            existingPos.side,
            existingPos.positionSize,
          );
          if (!closeResult.success) {
            ReasoningFeed.getInstance().push(
              'EXECUTION',
              `❌ One-click ${tradeSide} ${symbol} failed — close: ${closeResult.error}`,
              symbol,
            );
            res.status(429).json({ success: false, message: `close failed: ${closeResult.error}` });
            return;
          }
          this.riskManager.closePosition(symbol, 0, 'reverse_close');
          this.guard.closePosition(symbol);
          isReverse = true;
          logger.info('One-click reverse: existing position closed, proceeding', {
            symbol,
            side: tradeSide,
          });
        } else if (existingPos && existingPos.side === tradeSide) {
          logger.warn('One-click trade rejected — same direction position open', {
            symbol,
            side: tradeSide,
          });
          ReasoningFeed.getInstance().push(
            'EXECUTION',
            `⚠️ One-click ${tradeSide} ${symbol} blocked — position already open`,
            symbol,
          );
          res.status(429).json({ success: false, message: 'position already open' });
          return;
        }
      } else {
        logger.warn('One-click trade rejected by guard', {
          symbol,
          side: tradeSide,
          reason: gate.reason,
        });
        ReasoningFeed.getInstance().push(
          'EXECUTION',
          `⚠️ One-click ${tradeSide} ${symbol} blocked — ${gate.reason}`,
          symbol,
        );
        res.status(429).json({ success: false, message: gate.reason ?? 'trade blocked' });
        return;
      }
    }

    // Determine entry price (used for margin / capital-allocation checks).
    let entryPrice = this.ticker?.lastPrice ?? 0;
    if (!entryPrice) {
      try {
        const tk = await this.connector.fetchTicker(symbol);
        entryPrice = Number(tk.last ?? (tk as any).lastPrice ?? 0);
      } catch {
        entryPrice = 0;
      }
    }

    // Enforce capital allocation + existing risk limits before placing the order.
    const validation = await this.riskManager.validateManualOrder(
      symbol,
      tradeSide,
      tradeAmount,
      entryPrice,
    );
    if (!validation.allowed) {
      logger.warn('One-click trade rejected by risk manager', {
        symbol,
        side: tradeSide,
        reason: validation.reason,
      });
      ReasoningFeed.getInstance().push(
        'EXECUTION',
        `⚠️ One-click ${tradeSide} ${symbol} blocked — ${validation.reason}`,
        symbol,
      );
      res.status(429).json({ success: false, message: validation.reason ?? 'trade blocked' });
      return;
    }

    const finalAmount = validation.cappedAmount ?? tradeAmount;
    if (finalAmount < tradeAmount) {
      ReasoningFeed.getInstance().push(
        'EXECUTION',
        `⚠️ One-click ${tradeSide} ${symbol} amount capped from ${tradeAmount} to ${finalAmount} (allocated capital limit)`,
        symbol,
      );
    }

    logger.info('One-click trade', {
      side: tradeSide,
      amount: finalAmount,
      requested: tradeAmount,
      symbol,
      type: tradeType,
    });

    this.executionPanel.lastOrder = `${tradeSide} ${finalAmount} ${symbol}`;
    this.executionPanel.executionTime = Date.now();

    try {
      const result = await this.executor.manualMarketOrder(symbol, tradeSide, finalAmount, {
        allowClose: isReverse,
      });
      if (result.success) {
        this.executionPanel.executionResult = 'filled';
        this.executionPanel.slippage = 0;
        this.executionPanel.fees = 0;
        this.executionPanel.executionTime = Date.now() - this.executionPanel.executionTime;

        ReasoningFeed.getInstance().push(
          'EXECUTION',
          `✅ One-click ${tradeSide} ${finalAmount} BTC filled`,
          symbol,
        );

        entryPrice =
          this.ticker?.lastPrice ||
          this.realtime.getLatestTicker('BTCUSDT')?.lastPrice ||
          entryPrice ||
          0;

        const tradeRecord: TradeRecord = {
          symbol,
          side: tradeSide as 'BUY' | 'SELL',
          entryPrice,
          positionSize: finalAmount,
          stopLoss: 0,
          takeProfit: 0,
          timestamp: Date.now(),
        };
        this.riskManager.openPosition(tradeRecord);
        this.openPositions = this.riskManager.getOpenPositions();

        if (entryPrice > 0) {
          const stopLoss = computeStopLossPrice(
            tradeSide,
            entryPrice,
            this.riskManager.getConfig().defaultStopLossPercent,
          );
          const takeProfit = computeTakeProfitPrice(tradeSide, entryPrice, stopLoss);
          tradeRecord.stopLoss = stopLoss;
          tradeRecord.takeProfit = takeProfit;

          await this.executor.placeProtectiveOrders(
            {
              type: tradeSide as 'BUY' | 'SELL',
              symbol,
              timestamp: Date.now(),
              strategy: 'manual',
              confidence: 1,
              id: `manual:${symbol}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
              metadata: {},
              positionSize: finalAmount,
              stopLoss,
              takeProfit,
              riskAmount: 0,
            } as ApprovedTradeSignal,
            finalAmount,
          );
        } else {
          logger.warn('Manual trade: ticker price unavailable, SL/TP not placed', { symbol });
        }

        res.json({ success: true, message: `${tradeSide} ${finalAmount} BTC executed` });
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
