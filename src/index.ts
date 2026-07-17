import './env-loader';
import { logger, computePnl } from './utils';
import { ReasoningFeed } from './reasoning/feed';
import { loadConfig } from './config';
import { loadSettings, saveSettings } from './config/settings';
import { validateAndExitOnFailure } from './config/validator';
import { defaultRiskConfig, type TradeRecord } from './risk/types';
import { defaultTradingConfig, type TradingConfig } from './config/trading';
import { BybitConnector } from './exchange';
import { MarketDataModule } from './data';
import { type SanitizedData } from './data/types';
import { type ProtectiveOrderHit } from './data/realtime';
import { StrategyEngine } from './strategy/engine';
import { type TradeResult } from './strategy/types';
import {
  rsi as computeRsi,
  atr as computeAtr,
  ema as computeEma,
  sma as computeSma,
} from './strategy/indicators';
import { EmaCrossoverStrategy } from './strategy/ema-crossover';
import { MacdCrossoverStrategy } from './strategy/macd-crossover';
import { AdxTrendStrategy } from './strategy/adx-trend';
import { RsiMeanReversionStrategy } from './strategy/rsi-mean-reversion';
import { StochasticMomentumStrategy } from './strategy/stochastic-momentum';
import { RocMomentumStrategy } from './strategy/roc-momentum';
import { BollingerReversionStrategy } from './strategy/bollinger-reversion';
import { VwapReversionStrategy } from './strategy/vwap-reversion';
import { AtrBreakoutStrategy } from './strategy/atr-breakout';
import { VolatilityContractionStrategy } from './strategy/volatility-contraction';
import { ObvConfirmationStrategy } from './strategy/obv-confirmation';
import { VolumeBreakoutStrategy } from './strategy/volume-breakout';
import { MultiTimeframeConfirmationStrategy } from './strategy/multi-timeframe';
import { ConfirmationStrategy } from './strategy/confirmations';
import { RiskManager } from './risk';
import { OrderExecutor } from './execution';
import { DashboardServer } from './dashboard';
import { TelegramNotifier } from './notify/telegram';
import { PositionMonitor } from './position/monitor';
import { TradeGuard } from './trade/guard';
import { AlphaPulse, type AlphaPulseConfig } from './alphapulse/engine';
import { appendTrade, loadTrades } from './persistence/tradeHistory';
import { StrategyRegistry } from './alphapulse/registry';
import { VersionStore } from './alphapulse/version-store';
import { libraryStrategies, libraryCategories } from './strategy/library';
import {
  TREND_STRATEGIES,
  MEAN_REVERSION_STRATEGIES,
  VOLATILITY_STRATEGIES,
} from './config/trading';
import { MarketScanner } from './scanner';
import { MarketIntelligence } from './intelligence';
import { LearningEngine } from './learning/engine';
import { PortfolioManager } from './portfolio';
import { HealthCheck } from './health';
import { runAdvancedAnalysis, computeConfidenceScore } from './analysis';

const MAX_CONCURRENT_SCANS = 5;
const SCAN_INTERVAL_MS = 5_000;

async function main() {
  const config = loadConfig();
  const tradingConfig: TradingConfig = { ...defaultTradingConfig, demo: config.bybit.demo };

  validateAndExitOnFailure(config, defaultRiskConfig);

  const settings = loadSettings();
  const riskConfig = {
    ...defaultRiskConfig,
    leverage: config.bybit.leverage,
    capitalAllocationPercent: settings.capitalAllocationPercent,
  };

  logger.info('AlphaPulse starting...', {
    demo: config.bybit.demo,
    leverage: config.bybit.leverage,
    nodeEnv: process.env.NODE_ENV ?? 'development',
    strategies: tradingConfig.strategyWeights.length,
    consensusThreshold: tradingConfig.consensusThreshold,
  });

  logger.info('Environment configuration', {
    environment: config.bybit.demo ? 'DEMO' : 'MAINNET',
    restUrl: config.bybit.env.restUrl,
    publicWsUrl: config.bybit.env.publicWsUrl,
    privateWsUrl: config.bybit.env.privateWsUrl,
  });

  const connector = new BybitConnector(config);

  // --- Market Scanner: discovers all tradable USDT Perpetual Futures ----------
  const scanner = new MarketScanner(connector);
  const marketIntelligence = new MarketIntelligence();
  const healthCheck = new HealthCheck();
  const tradeGuard = new TradeGuard();
  const riskManager = new RiskManager(connector, riskConfig);
  const executor = new OrderExecutor(connector, undefined, tradeGuard);
  const portfolio = new PortfolioManager(riskManager);
  const telegram = new TelegramNotifier(config.telegram.botToken, config.telegram.chatId);
  const positionMonitor = new PositionMonitor(connector, riskManager);

  // Report scheduling
  let lastDailyReport = '';
  let lastWeeklyReport = '';
  const reportInterval = setInterval(
    async () => {
      const today = new Date().toISOString().slice(0, 10);
      const weekStart = new Date();
      weekStart.setDate(weekStart.getDate() - weekStart.getDay());
      const weekStr = weekStart.toISOString().slice(0, 10);

      if (lastDailyReport !== today) {
        lastDailyReport = today;
        const trades = engine.getTradeResults();
        const recent = trades.filter((t) => {
          const d = new Date(t.exitTime);
          return d.toISOString().slice(0, 10) === today;
        });
        const wins = recent.filter((t) => t.pnl > 0).length;
        const losses = recent.filter((t) => t.pnl < 0).length;
        const totalPnl = recent.reduce((s, t) => s + t.pnl, 0);
        const winRate = recent.length > 0 ? ((wins / recent.length) * 100).toFixed(0) : 'N/A';
        const lines = [
          `Date: ${today}`,
          `Trades: ${recent.length}`,
          `Wins: ${wins} | Losses: ${losses}`,
          `Win Rate: ${winRate}%`,
          `Total PnL: ${totalPnl >= 0 ? '+' : ''}$${totalPnl.toFixed(2)}`,
          `Open Positions: ${riskManager.getOpenPositions().length}`,
        ];
        telegram.dailyReport(lines);
      }

      if (lastWeeklyReport !== weekStr) {
        lastWeeklyReport = weekStr;
        const trades = engine.getTradeResults();
        const weekTrades = trades.filter((t) => {
          const d = new Date(t.exitTime);
          return d.toISOString().slice(0, 10) >= weekStr;
        });
        const wins = weekTrades.filter((t) => t.pnl > 0).length;
        const losses = weekTrades.filter((t) => t.pnl < 0).length;
        const totalPnl = weekTrades.reduce((s, t) => s + t.pnl, 0);
        const winRate =
          weekTrades.length > 0 ? ((wins / weekTrades.length) * 100).toFixed(0) : 'N/A';
        const lines = [
          `Week: ${weekStr}`,
          `Trades: ${weekTrades.length}`,
          `Wins: ${wins} | Losses: ${losses}`,
          `Win Rate: ${winRate}%`,
          `Total PnL: ${totalPnl >= 0 ? '+' : ''}$${totalPnl.toFixed(2)}`,
          `Open Positions: ${riskManager.getOpenPositions().length}`,
        ];
        telegram.weeklyReport(lines);
      }
    },
    60 * 60 * 1000,
  ); // Check every hour

  const strategies = [
    new EmaCrossoverStrategy(),
    new MacdCrossoverStrategy(),
    new AdxTrendStrategy(),
    new RsiMeanReversionStrategy(),
    new StochasticMomentumStrategy(),
    new RocMomentumStrategy(),
    new BollingerReversionStrategy(),
    new VwapReversionStrategy(),
    new AtrBreakoutStrategy(),
    new VolatilityContractionStrategy(),
    new ObvConfirmationStrategy(),
    new VolumeBreakoutStrategy(),
    new MultiTimeframeConfirmationStrategy(connector, tradingConfig),
    new ConfirmationStrategy(),
  ];

  // Primary engine for BTC/USDT (used for core strategy evaluation)
  const primarySymbol = 'BTC/USDT:USDT';
  const engine = new StrategyEngine(primarySymbol, strategies, tradingConfig);
  let lastTradeTimestamp = Date.now();

  // --- AlphaPulse ------------------------------------------------------------
  const categoriesByStrategy = new Map<string, string[]>();
  for (const n of TREND_STRATEGIES) categoriesByStrategy.set(n, ['trend']);
  for (const n of MEAN_REVERSION_STRATEGIES) categoriesByStrategy.set(n, ['mean_reversion']);
  for (const n of VOLATILITY_STRATEGIES) categoriesByStrategy.set(n, ['volatility']);
  for (const [n, cats] of Object.entries(libraryCategories)) categoriesByStrategy.set(n, cats);

  const registry = new StrategyRegistry();
  const versionStore = new VersionStore();
  const alphaPulseConfig: AlphaPulseConfig = {
    symbol: primarySymbol,
    backtest: {
      initialCapital: 1000,
      stopLossPercent: 1.5,
      takeProfitPercent: 3,
      feeRate: 0.00055,
      minTrades: 20,
      minConfidence: 0.8,
      maxBarsOpen: 48,
    },
    learningIntervalMs: 10 * 60 * 1000,
    minActiveScore: 0.35,
    minActiveStrategies: 5,
    evolutionIntervalMs: 30 * 60 * 1000,
    maxCandidates: 8,
  };
  const alphaPulse = new AlphaPulse({
    engine,
    registry,
    versionStore,
    fetchCandles: async (sym, tf, limit) => {
      const raw = await connector.fetchOHLCV(sym, tf, limit);
      return raw.map((c) => ({
        timestamp: c[0],
        open: c[1],
        high: c[2],
        low: c[3],
        close: c[4],
        volume: c[5],
      }));
    },
    config: alphaPulseConfig,
    categoriesByStrategy,
  });
  alphaPulse.init();
  for (const s of libraryStrategies) {
    alphaPulse.registerCandidate(
      s,
      libraryCategories[s.name] ?? ['experimental'],
      `Library: ${s.name}`,
    );
  }

  // --- Learning Engine (self-improvement) ------------------------------------
  const learningEngine = new LearningEngine(engine);

  // --- Dashboard -------------------------------------------------------------
  const dashboard = new DashboardServer(
    connector,
    riskManager,
    executor,
    config.bybit.env,
    Number(process.env.PORT) || 3000,
    tradeGuard,
    saveSettings,
    config.bybit.apiKey,
    config.bybit.apiSecret,
  );

  ReasoningFeed.getInstance().push(
    'SYSTEM',
    `🚀 AlphaPulse starting — mode: ${config.bybit.demo ? 'DEMO' : 'LIVE'}, ${strategies.length} strategies, threshold ${(tradingConfig.consensusThreshold * 100).toFixed(0)}%`,
  );

  dashboard.setStrategyEngine(engine);
  dashboard.setAlphaPulse(alphaPulse);

  // Restore recent trade history
  {
    const history = loadTrades(200);
    for (const t of history) engine.recordTradeResult(t);
    if (history.length > 0) {
      logger.info('Restored trade history from disk', { count: history.length });
    }
  }

  interface MarketContext {
    confidence: number;
    indicators: Record<string, number | null>;
    marketRegime: string;
    volatility: number;
    trend: string;
    volume: number;
  }
  const positionContexts = new Map<string, MarketContext>();
  const positionEntryTimes = new Map<string, number>();

  function buildMarketContext(data: SanitizedData, confidence: number): MarketContext {
    const candles = data.candles ?? [];
    const closes = candles.map((c) => c.close);
    const highs = candles.map((c) => c.high);
    const lows = candles.map((c) => c.low);
    const volumes = candles.map((c) => c.volume);
    const indicators: Record<string, number | null> = {};
    let volatility = 0;
    let trend = 'neutral';
    let volume = 1;

    if (closes.length >= 2) {
      const rsiVals = computeRsi(closes, 14);
      const atrVals = computeAtr(highs, lows, closes, 14);
      const ema9 = computeEma(closes, 9);
      const ema21 = computeEma(closes, 21);
      const sma20 = computeSma(closes, 20);
      const lastClose = closes[closes.length - 1];
      indicators.rsi = rsiVals.length ? +rsiVals[rsiVals.length - 1].toFixed(2) : null;
      indicators.atr = atrVals.length ? +atrVals[atrVals.length - 1].toFixed(2) : null;
      indicators.ema9 = ema9.length ? +ema9[ema9.length - 1].toFixed(2) : null;
      indicators.ema21 = ema21.length ? +ema21[ema21.length - 1].toFixed(2) : null;
      indicators.sma20 = sma20.length ? +sma20[sma20.length - 1].toFixed(2) : null;
      const atrLast = atrVals.length ? atrVals[atrVals.length - 1] : 0;
      volatility = lastClose > 0 ? +(atrLast / lastClose).toFixed(4) : 0;
      const e9 = ema9.length ? ema9[ema9.length - 1] : lastClose;
      const e21 = ema21.length ? ema21[ema21.length - 1] : lastClose;
      trend = e9 > e21 ? 'bullish' : e9 < e21 ? 'bearish' : 'neutral';
      if (volumes.length >= 20) {
        const avgVol = volumes.slice(-20).reduce((s, v) => s + v, 0) / 20;
        volume = avgVol > 0 ? +(volumes[volumes.length - 1] / avgVol).toFixed(2) : 1;
      }
    }

    return {
      confidence,
      indicators,
      marketRegime: engine.brain.detectRegime(candles).regime,
      volatility,
      trend,
      volume,
    };
  }

  // --- Primary Market Data (BTC/USDT) ----------------------------------------
  const marketData = new MarketDataModule(primarySymbol, connector, tradingConfig);
  dashboard.setMarketDataModule(marketData);

  // --- Event Handlers --------------------------------------------------------
  const rt = dashboard.getRealtime();
  rt.on('ticker', (t: any) => {
    const sym = t.symbol || '';
    portfolio.updateTicker(sym.replace('USDT', '/USDT:USDT'), t.lastPrice || 0);
  });

  rt.on('sl_tp_hit', (hit: ProtectiveOrderHit) => {
    const notifyKey = `sl_tp:${hit.symbol}:${hit.orderId || hit.stopOrderType}`;
    if (!tradeGuard.shouldNotify(notifyKey)) return;

    const positions = riskManager.getOpenPositions();
    const match = positions.find((p) =>
      p.symbol.includes(hit.symbol.replace('USDT', '').replace('/', '')),
    );
    if (!match) return;

    const rawPnl = computePnl(match.side, match.entryPrice, hit.fillPrice, match.positionSize);

    const exitReason = hit.stopOrderType === 'StopLoss' ? 'stop_loss' : 'take_profit';
    riskManager.closePosition(match.symbol, rawPnl);
    tradeGuard.closePosition(match.symbol);
    portfolio.recordPnl(rawPnl);
    positionMonitor.forget(match.symbol);
    dashboard.setOpenPositions(riskManager.getOpenPositions());
    dashboard.setDailyPnl(riskManager.getDailyPnl());

    recordClosedTrade(
      match.symbol,
      match.side,
      match.entryPrice,
      match.positionSize,
      hit.fillPrice,
      rawPnl,
      exitReason,
    );

    logger.info('POSITION CLOSED', {
      symbol: match.symbol,
      reason: exitReason,
      pnl: rawPnl,
    });
    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `${exitReason === 'stop_loss' ? '🛑' : '✅'} Position closed — ${exitReason} (PnL: ${rawPnl.toFixed(2)} USDT)`,
      match.symbol,
    );
    telegram.positionClosed(match.symbol, match.side, rawPnl, exitReason);
  });

  rt.on('position_closed', (evt: { symbol: string }) => {
    const notifyKey = `position_closed:${evt.symbol}`;
    if (!tradeGuard.shouldNotify(notifyKey)) return;

    const positions = riskManager.getOpenPositions();
    const match = positions.find((p) =>
      p.symbol.includes((evt.symbol || '').replace('USDT', '').replace('/', '')),
    );
    if (!match) return;

    const currentPrice = dashboard.getRealtime().getLatestTicker(evt.symbol)?.lastPrice ?? 0;
    const rawPnl = computePnl(match.side, match.entryPrice, currentPrice, match.positionSize);
    riskManager.closePosition(match.symbol, rawPnl);
    tradeGuard.closePosition(match.symbol);
    positionMonitor.forget(match.symbol);
    dashboard.setOpenPositions(riskManager.getOpenPositions());
    dashboard.setDailyPnl(riskManager.getDailyPnl());

    recordClosedTrade(
      match.symbol,
      match.side,
      match.entryPrice,
      match.positionSize,
      currentPrice,
      rawPnl,
      'manual_close',
    );

    telegram.positionClosed(match.symbol, match.side, rawPnl, 'manual_close');
  });

  function recordClosedTrade(
    symbol: string,
    side: string,
    entryPrice: number,
    positionSize: number,
    exitPrice: number,
    pnl: number,
    exitReason: string,
    entryTime?: number,
  ): void {
    const pnlPercent = entryPrice > 0 ? pnl / (entryPrice * positionSize) : 0;
    const ctx = positionContexts.get(symbol) ?? {
      confidence: 0,
      indicators: {},
      marketRegime: engine.brain.detectRegime([]).regime,
      volatility: 0,
      trend: 'neutral',
      volume: 1,
    };
    positionContexts.delete(symbol);
    const resolvedEntryTime = entryTime ?? positionEntryTimes.get(symbol) ?? 0;
    positionEntryTimes.delete(symbol);

    const isProfitable = pnl > 0;
    const winLossReason =
      exitReason === 'stop_loss'
        ? 'Stop loss hit — adverse move against position'
        : exitReason === 'take_profit'
          ? 'Take profit hit — target reached'
          : exitReason === 'liquidation'
            ? 'Liquidation — fatal adverse move'
            : 'Manual / signal close';

    const tradeResult: TradeResult = {
      symbol,
      side: side as 'BUY' | 'SELL',
      entryPrice,
      exitPrice,
      positionSize,
      pnl,
      pnlPercent,
      entryTime: resolvedEntryTime,
      exitTime: Date.now(),
      exitReason,
      contributingStrategies: [],
      confidence: ctx.confidence,
      indicators: ctx.indicators,
      marketRegime: ctx.marketRegime,
      volatility: ctx.volatility,
      trend: ctx.trend,
      volume: ctx.volume,
      winLossReason: isProfitable ? `WIN — ${winLossReason}` : `LOSS — ${winLossReason}`,
    };
    engine.recordTradeResult(tradeResult);
    alphaPulse.recordLiveTrade(tradeResult);
    const leadStrategy = tradeResult.contributingStrategies[0] || 'unknown';
    learningEngine.recordTradeResult({
      strategy: leadStrategy,
      pnl: tradeResult.pnl,
      side: tradeResult.side,
      exitReason: tradeResult.exitReason,
      marketRegime: tradeResult.marketRegime,
      confidence: tradeResult.confidence,
    });
    appendTrade(tradeResult);
    lastTradeTimestamp = Date.now();
  }

  // --- Startup connection & leverage -----------------------------------------
  let stopped = false;
  let connectRetry: ReturnType<typeof setInterval> | null = null;
  const startupLog: string[] = [];

  async function runStartupConnect(symbol = primarySymbol): Promise<boolean> {
    startupLog.length = 0;
    startupLog.push(`API key: ${config.bybit.apiKey ? '✓ loaded' : '✗ MISSING'}`);
    startupLog.push(`API secret: ${config.bybit.apiSecret ? '✓ loaded' : '✗ MISSING'}`);
    try {
      const conn = await connector.testConnection();
      if (!conn.ok) {
        logger.warn('Startup connection check failed — retrying in background', {
          message: conn.message,
        });
        return false;
      }
      conn.message.split('\n').forEach((l) => startupLog.push(l));
      logger.info('Connection OK', { details: conn.message });

      const leverageResult = await connector.init(symbol);
      if (!leverageResult.ok) {
        logger.warn('Leverage init failed — retrying in background', {
          message: leverageResult.message,
        });
        return false;
      }
      startupLog.push(`✓ ${leverageResult.message}`);

      try {
        const cancelled = await riskManager.autoCancelStaleOrders(symbol);
        if (cancelled > 0) {
          startupLog.push(`✓ Cancelled ${cancelled} stale order(s)`);
        }
      } catch {}

      try {
        const openPositions = await connector.fetchOpenPositions();
        if (openPositions.length > 0) {
          const synced = riskManager.syncOpenPositions(
            openPositions.map((p) => ({
              symbol: p.symbol,
              side: p.side,
              entryPrice: p.entryPrice,
              positionSize: p.size,
            })),
          );
          for (const p of openPositions) {
            tradeGuard.markSyncedPosition(p.symbol, p.side);
          }
          if (synced > 0) {
            startupLog.push(`✓ Synced ${synced} open position(s) from previous session`);
            startupLog.push(`✓ Multi-symbol support: scanning all USDT perpetual futures`);
            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());
          }
        }
      } catch {}

      return true;
    } catch (err) {
      logger.warn('Startup connect error — retrying in background', {
        error: (err as Error).message,
      });
      return false;
    }
  }

  const startupOk = await runStartupConnect();
  if (startupOk) {
    dashboard.markConnected();
    ReasoningFeed.getInstance().push('SYSTEM', `✅ Bot ready — all checks passed`, primarySymbol);
    logger.info('Startup complete — bot ready', { checks: startupLog });
  } else {
    dashboard.markReconnecting();
    ReasoningFeed.getInstance().push(
      'SYSTEM',
      `🔄 Bybit unreachable — dashboard running, retrying connection in background`,
      primarySymbol,
    );
    connectRetry = setInterval(async () => {
      if (stopped || !connectRetry) {
        if (connectRetry) clearInterval(connectRetry);
        return;
      }
      const ok = await runStartupConnect();
      if (ok) {
        if (connectRetry) clearInterval(connectRetry);
        connectRetry = null;
        dashboard.markConnected();
        ReasoningFeed.getInstance().push(
          'SYSTEM',
          `✅ Bot ready — reconnected to Bybit`,
          primarySymbol,
        );
      }
    }, 30_000);
  }

  // --- Start background services ---------------------------------------------
  await scanner.start();
  await marketIntelligence.start();
  await alphaPulse.start();
  learningEngine.start();
  healthCheck.start();
  dashboard.start();
  positionMonitor.start();

  // --- Multi-symbol scanning & trading loop ----------------------------------
  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  async function pollCycle(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      if (!rt.isConnected()) {
        logger.warn('Realtime feed disconnected — skipping trade cycle');
        return;
      }

      const tradableSymbols = scanner.getTradableSymbols();
      const topSymbols = tradableSymbols.slice(0, 20);

      // Primary symbol (BTC/USDT) always gets full strategy evaluation
      const sanitizedData = await marketData.fetchAndSanitize();

      if (sanitizedData.manipulationReport) {
        dashboard.pushManipulationReport(sanitizedData.manipulationReport);
      }

      if (!sanitizedData.manipulationReport?.pass) {
        logger.warn('Manipulation risk too high on primary, skipping strategy evaluation', {
          riskScore: sanitizedData.manipulationReport?.combinedRiskScore,
        });
      } else {
        const voteResult = await engine.evaluate(sanitizedData);
        dashboard.pushAuditRecord(voteResult.auditRecord);
        dashboard.setStrategyPerformances(engine.getStrategyPerformances());
        dashboard.setTradeResults(engine.getTradeResults());

        if (voteResult.signal) {
          const confVote = voteResult.auditRecord.individualVotes.find(
            (v) => v.strategy === 'confirmation_engine',
          );
          if (!confVote?.signal || confVote.signal.type !== voteResult.signal.type) {
            logger.info('Trade blocked by confirmation engine gate', {
              signal: voteResult.signal.type,
              confirmation: confVote?.signal?.type ?? 'none',
            });
            dashboard.pushSignal(voteResult.signal);
            telegram.signalBlocked(
              `Confirmation engine gate: consensus ${voteResult.signal.type} but 13-confirmation engine had ${confVote?.signal?.type ?? 'no signal'}`,
            );
          } else {
            dashboard.pushSignal(voteResult.signal);
            const entryPrice = sanitizedData.candles[sanitizedData.candles.length - 1]?.close ?? 0;
            const orderBook = sanitizedData.orderBook;
            let spreadPercent: number | undefined;
            if (orderBook && orderBook.bids.length > 0 && orderBook.asks.length > 0) {
              const bid = orderBook.bids[0].price;
              const ask = orderBook.asks[0].price;
              const mid = (bid + ask) / 2;
              if (mid > 0) spreadPercent = ((ask - bid) / mid) * 100;
            }

            // ===== LIVE TRACE: SIGNAL GENERATED =====
            const buyVotes = voteResult.auditRecord.individualVotes.filter(
              (v) => v.signal?.type === 'BUY',
            ).length;
            const sellVotes = voteResult.auditRecord.individualVotes.filter(
              (v) => v.signal?.type === 'SELL',
            ).length;
            const holdVotes = voteResult.auditRecord.individualVotes.filter(
              (v) => !v.signal || v.signal.type === 'HOLD',
            ).length;
            logger.info('>>> LIVE TRACE: SIGNAL GENERATED', {
              coin: primarySymbol,
              signal: voteResult.signal.type,
              buyScore: voteResult.auditRecord.buyScore?.toFixed(4),
              sellScore: voteResult.auditRecord.sellScore?.toFixed(4),
              confidence: (voteResult.signal.confidence * 100).toFixed(1) + '%',
              buyVotes,
              sellVotes,
              holdVotes,
              entryPrice: entryPrice.toFixed(2),
              spreadPercent: spreadPercent?.toFixed(4),
              candlesCount: sanitizedData.candles.length,
            });

            const portfolioCheck = await portfolio.canOpenNewPosition(primarySymbol);
            if (!portfolioCheck.allowed) {
              logger.info('>>> LIVE TRACE: BLOCKED BY PORTFOLIO', {
                reason: portfolioCheck.reason,
              });
            } else {
              const riskResult = await riskManager.evaluate(voteResult.signal, entryPrice, {
                spreadPercent,
              });

              // ===== LIVE TRACE: RISK EVALUATION =====
              const balance = await riskManager.getBalance();
              logger.info('>>> LIVE TRACE: RISK EVALUATION', {
                coin: primarySymbol,
                signal: voteResult.signal.type,
                approved: riskResult.approved,
                reason: riskResult.reason,
                positionSize: riskResult.approvedSignal?.positionSize?.toFixed(6),
                stopLoss: riskResult.approvedSignal?.stopLoss?.toFixed(2),
                takeProfit: riskResult.approvedSignal?.takeProfit?.toFixed(2),
                riskAmount: riskResult.approvedSignal?.riskAmount?.toFixed(4),
                capitalAvailable: balance?.availableBalance?.toFixed(2),
                capitalTotal: balance?.totalEquity?.toFixed(2),
                riskManagerStatus: riskManager.getStatus(),
              });

              if (riskResult.approved && riskResult.approvedSignal) {
                logger.info('>>> LIVE TRACE: SENDING ORDER TO BYBIT', {
                  coin: primarySymbol,
                  side: riskResult.approvedSignal.type,
                  size: riskResult.approvedSignal.positionSize?.toFixed(6),
                  entryPrice: entryPrice.toFixed(2),
                });

                lastTradeTimestamp = Date.now();
                const fillReport = await executor.execute(riskResult.approvedSignal);

                // ===== LIVE TRACE: BYBIT RESPONSE =====
                logger.info('>>> LIVE TRACE: BYBIT RESPONSE', {
                  coin: primarySymbol,
                  status: fillReport.status,
                  filledAmount: fillReport.filledAmount?.toFixed(6),
                  avgFillPrice: fillReport.avgFillPrice?.toFixed(2),
                  orderId: fillReport.chunks?.[0]?.orderId,
                  error: fillReport.error,
                  chunksAttempted: fillReport.chunks?.length,
                  chunksFilled: fillReport.chunks?.filter((c) => c.filled).length,
                });

                if (fillReport.status === 'filled' || fillReport.status === 'partial') {
                  const tradeRecord: TradeRecord = {
                    symbol: primarySymbol,
                    side: riskResult.approvedSignal.type as 'BUY' | 'SELL',
                    entryPrice: fillReport.avgFillPrice,
                    positionSize: fillReport.filledAmount,
                    stopLoss: riskResult.approvedSignal.stopLoss,
                    takeProfit: riskResult.approvedSignal.takeProfit,
                    timestamp: Date.now(),
                  };
                  riskManager.openPosition(tradeRecord);
                  positionContexts.set(
                    tradeRecord.symbol,
                    buildMarketContext(sanitizedData, voteResult.signal.confidence),
                  );
                  positionEntryTimes.set(tradeRecord.symbol, tradeRecord.timestamp);

                  logger.info('>>> LIVE TRACE: PLACING SL/TP', {
                    coin: primarySymbol,
                    stopLoss: riskResult.approvedSignal.stopLoss?.toFixed(2),
                    takeProfit: riskResult.approvedSignal.takeProfit?.toFixed(2),
                  });

                  const protectiveResult = await executor.placeProtectiveOrders(
                    riskResult.approvedSignal,
                    fillReport.filledAmount,
                  );

                  logger.info('>>> LIVE TRACE: POSITION OPENED', {
                    coin: primarySymbol,
                    side: riskResult.approvedSignal.type,
                    size: fillReport.filledAmount?.toFixed(6),
                    entry: fillReport.avgFillPrice?.toFixed(2),
                    slPlaced: protectiveResult.slPlaced,
                    tpPlaced: protectiveResult.tpPlaced,
                    protectiveError: protectiveResult.error,
                  });

                  dashboard.setOpenPositions(riskManager.getOpenPositions());
                  dashboard.setDailyPnl(riskManager.getDailyPnl());

                  telegram.positionOpened(
                    tradeRecord.symbol,
                    tradeRecord.side,
                    tradeRecord.positionSize,
                    tradeRecord.entryPrice,
                    tradeRecord.stopLoss ?? 0,
                    tradeRecord.takeProfit ?? 0,
                    voteResult.signal?.confidence ?? 0,
                  );
                } else {
                  logger.error('>>> LIVE TRACE: ORDER NOT FILLED', {
                    coin: primarySymbol,
                    status: fillReport.status,
                    error: fillReport.error,
                  });
                }
              } else {
                logger.warn('>>> LIVE TRACE: REJECTED BY RISK MANAGER', {
                  reason: riskResult.reason,
                });
              }
            }
          }
        } else {
          logger.info('No consensus signal this cycle');
        }
      }

      // --- Multi-symbol scan: analyze top symbols for dashboard --------------
      const batchSize = MAX_CONCURRENT_SCANS;
      const symbolAnalyses: Array<{
        symbol: string;
        price: number;
        volume24h: number;
        change24h: number;
        confidence: number;
      }> = [];

      for (let i = 0; i < topSymbols.length; i += batchSize) {
        const batch = topSymbols.slice(i, i + batchSize);
        const results = await Promise.allSettled(
          batch.map(async (m) => {
            try {
              const candles = await connector.fetchOHLCV(m.symbol, '1h', 100);
              if (!candles || candles.length < 20) return null;
              const rawCandles = candles.map((c) => ({
                timestamp: c[0],
                open: c[1],
                high: c[2],
                low: c[3],
                close: c[4],
                volume: c[5],
              }));
              const analysis = runAdvancedAnalysis(rawCandles);
              return {
                symbol: m.symbol,
                price: m.price,
                volume24h: m.volume24h,
                change24h: m.priceChange24h,
                confidence: computeConfidenceScore(analysis),
              };
            } catch {
              return null;
            }
          }),
        );

        for (const r of results) {
          if (r.status === 'fulfilled' && r.value) {
            symbolAnalyses.push(r.value);
          }
        }
      }

      dashboard.setMultiSymbolAnalysis(symbolAnalyses);

      // Demo training trade
      if (
        tradingConfig.demo &&
        tradingConfig.demoTrainingTradeTimeoutMs > 0 &&
        Date.now() - lastTradeTimestamp > tradingConfig.demoTrainingTradeTimeoutMs
      ) {
        const trainingSide = Math.random() > 0.5 ? 'BUY' : 'SELL';
        try {
          await executor.manualMarketOrder(
            primarySymbol,
            trainingSide,
            tradingConfig.demoTrainingTradeSize,
          );
          lastTradeTimestamp = Date.now();
        } catch (e) {
          logger.warn('Demo training trade failed', { error: (e as Error).message });
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('Poll cycle error', { error: msg });
      ReasoningFeed.getInstance().push('SYSTEM', `⚠️ Cycle error: ${msg}`, primarySymbol);
    } finally {
      polling = false;
      if (!stopped) pollTimer = setTimeout(pollCycle, SCAN_INTERVAL_MS);
    }
  }

  pollTimer = setTimeout(pollCycle, 1000);

  const staleCheckInterval = setInterval(
    async () => {
      if (stopped) return;
      try {
        const symbols = scanner
          .getTradableSymbols()
          .slice(0, 5)
          .map((m) => m.symbol);
        for (const sym of symbols) {
          await riskManager.autoCancelStaleOrders(sym).catch(() => {});
        }
      } catch {}
    },
    5 * 60 * 1000,
  );

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    stopped = true;
    logger.info(`Shutdown initiated (${signal})`);
    if (pollTimer) clearTimeout(pollTimer);
    if (connectRetry) clearInterval(connectRetry);
    clearInterval(staleCheckInterval);
    clearInterval(reportInterval);

    scanner.stop();
    marketIntelligence.stop();
    learningEngine.stop();
    healthCheck.stop();

    try {
      dashboard.stop();
    } catch {}
    try {
      await riskManager.autoCancelStaleOrders(primarySymbol);
    } catch {}

    telegram.botStopped();
    await new Promise((r) => setTimeout(r, 100));
    logger.info('Bot stopped cleanly');
    process.exit(0);
  }

  telegram.botStarted();
  healthCheck.reportOk('startup');

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception — exiting for restart', {
      error: (err as Error).message,
      stack: (err as Error).stack,
    });
    void shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection — exiting for restart', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    void shutdown('unhandledRejection');
  });
}

main().catch((err) => {
  logger.error('Fatal error', { error: (err as Error).message });
  setTimeout(() => process.exit(1), 100);
});
