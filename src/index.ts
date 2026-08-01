import './env-loader';
import { logger, computePnl, toCanonicalSymbol, baseFromSymbol, QUOTE } from './utils';
import { ReasoningFeed } from './reasoning/feed';
import { loadConfig } from './config';
import { loadSettings, saveSettings } from './config/settings';
import { validateAndExitOnFailure } from './config/validator';
import { defaultRiskConfig, type TradeRecord } from './risk/types';
import { type TradeSignal } from './strategy/types';
import { defaultTradingConfig, type TradingConfig } from './config/trading';
import { BybitConnector } from './exchange';
import { MarketDataModule } from './data';
import { type SanitizedData } from './data/types';
import { type ProtectiveOrderHit } from './data/realtime';
import { StrategyEngine } from './strategy/engine';
import { type TradeResult, type VoteResult } from './strategy/types';
import {
  rsi as computeRsi,
  atr as computeAtr,
  ema as computeEma,
  sma as computeSma,
} from './strategy/indicators';
import { EmaCrossoverStrategy } from './strategy/ema-crossover';
import { MacdCrossoverStrategy } from './strategy/macd-crossover';
import { RsiMeanReversionStrategy } from './strategy/rsi-mean-reversion';
import { StochasticMomentumStrategy } from './strategy/stochastic-momentum';
import { RocMomentumStrategy } from './strategy/roc-momentum';
import { BollingerReversionStrategy } from './strategy/bollinger-reversion';
import { VwapReversionStrategy } from './strategy/vwap-reversion';
import { AtrBreakoutStrategy } from './strategy/atr-breakout';
import { VolumeBreakoutStrategy } from './strategy/volume-breakout';
import { MultiTimeframeConfirmationStrategy } from './strategy/multi-timeframe';
import { ConfirmationStrategy } from './strategy/confirmations';
import { CandlePatternStrategy } from './strategy/candle-patterns-strategy';
import { ChartPatternStrategy } from './strategy/chart-patterns-strategy';
import { RiskManager } from './risk';
import { OrderExecutor } from './execution';
import { DashboardServer } from './dashboard';
import { TelegramNotifier } from './notify/telegram';
import { PositionMonitor } from './position/monitor';
import { TradeGuard } from './trade/guard';
import { AlphaPulse, type AlphaPulseConfig } from './alphapulse/engine';
import { appendTrade, loadTrades } from './persistence/tradeHistory';
import { computeStopLossPrice, computeTakeProfitPrice } from './risk/exit-strategies';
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
import { NewsFilter } from './intelligence/news';
import { AiTradeJournal } from './learning/journal';
import { PositionScaler } from './position/scaler';
import { PerformanceAnalyticsService } from './analytics/performance';
import { HealthCheck } from './health';
import { runAdvancedAnalysis, computeConfidenceScore } from './analysis';
import { OnChainScanner } from './onchain';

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
    demo: config.bybit.demo,
  };

  const minConfidenceLoaded = riskConfig.demo
    ? riskConfig.minConfidenceDemo
    : riskConfig.minConfidence;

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

  // --- Startup configuration banner -------------------------------------------
  logger.info('=== STARTUP CONFIGURATION BANNER ===', {
    'Demo mode': config.bybit.demo,
    'Environment name': config.bybit.demo ? 'DEMO (api-demo.bybit.com)' : 'MAINNET (api.bybit.com)',
    'API endpoint': config.bybit.env.restUrl,
    'Minimum confidence loaded': `${(minConfidenceLoaded * 100).toFixed(0)}% (${
      config.bybit.demo ? 'DEMO min' : 'LIVE min'
    })`,
    'Risk %': `${(riskConfig.maxRiskPerTrade * 100).toFixed(1)}%`,
    Leverage: `${riskConfig.leverage}x`,
    'Capital allocation %': `${riskConfig.capitalAllocationPercent}%`,
    'Min position value USD': `$${riskConfig.minPositionSizeUsd}`,
    'Max position value USD': `$${riskConfig.maxPositionValueUsd}`,
  });
  if (config.bybit.demo && minConfidenceLoaded >= 0.85) {
    logger.error(
      'CONFIG ERROR: Demo mode is active but the loaded minimum confidence is ' +
        `${(minConfidenceLoaded * 100).toFixed(0)}% (>= 85%). Demo mode requires min confidence = 70%. ` +
        'A stale build or wrong config is being used — fix before trading.',
    );
  }

  const connector = new BybitConnector(config);

  // --- Market Scanner: discovers all tradable  Perpetual Futures ----------
  const scanner = new MarketScanner(
    connector,
    undefined,
    config.watchlistSymbols,
    config.allowedSymbols,
  );
  const marketIntelligence = new MarketIntelligence();
  const healthCheck = new HealthCheck();
  const tradeGuard = new TradeGuard();
  const riskManager = new RiskManager(connector, riskConfig);
  const executor = new OrderExecutor(connector, undefined, tradeGuard);
  const portfolio = new PortfolioManager(riskManager);
  const telegram = new TelegramNotifier(config.telegram.botToken, config.telegram.chatId);
  const positionMonitor = new PositionMonitor(connector, riskManager);

  // --- Advanced risk / analytics services (production-grade features) --------
  const newsFilter = new NewsFilter();
  // Seed the built-in recurring macro calendar so the news filter is active
  // out-of-the-box (a live provider sync would add the authoritative schedule).
  newsFilter.seedRecurringEvents(60);
  const tradeJournal = new AiTradeJournal();
  const positionScaler = new PositionScaler(connector, riskManager);
  const performanceAnalytics = new PerformanceAnalyticsService(tradeJournal, riskManager);
  // Cap total portfolio exposure at the allocated capital × leverage (safety).
  // We only know the live balance after connect, so seed a conservative cap and
  // tighten it once the balance is fetched in the trade loop.
  portfolio.setMaxTotalExposureUsd(0);

  // Report scheduling
  let lastDailyReport = '';
  let lastWeeklyReport = '';
  const reportInterval = setInterval(
    async () => {
      if (stopped) return;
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

      // Performance-analytics snapshot (reuses the AI trade journal).
      try {
        const snap = performanceAnalytics.compute();
        const best = snap.bestConditions[0];
        const worst = snap.worstConditions[0];
        logger.info('PERFORMANCE ANALYTICS', {
          trades: snap.totalTrades,
          winRate: +(snap.winRate * 100).toFixed(1),
          profitFactor: +snap.profitFactor.toFixed(2),
          sharpe: +snap.sharpe.toFixed(2),
          maxDrawdown: +(snap.maxDrawdown * 100).toFixed(1) + '%',
          totalPnl: snap.totalPnl.toFixed(2),
          bestCondition: best ? `${best.key}=${best.value} (edge ${best.edge})` : 'n/a',
          worstCondition: worst ? `${worst.key}=${worst.value} (edge ${worst.edge})` : 'n/a',
        });
      } catch (err) {
        logger.warn('Performance analytics snapshot failed', { error: (err as Error).message });
      }
    },
    60 * 60 * 1000,
  ); // Check every hour

  const strategies = [
    new EmaCrossoverStrategy(),
    new MacdCrossoverStrategy(),
    new RsiMeanReversionStrategy(),
    new StochasticMomentumStrategy(),
    new RocMomentumStrategy(),
    new BollingerReversionStrategy(),
    new VwapReversionStrategy(),
    new AtrBreakoutStrategy(),
    new VolumeBreakoutStrategy(),
    new MultiTimeframeConfirmationStrategy(connector, tradingConfig),
    new ConfirmationStrategy(),
    new CandlePatternStrategy(),
    new ChartPatternStrategy(),
    ...libraryStrategies,
  ];

  // Reference symbol for dashboard display and backtesting
  const referenceSymbol = `BTC/${QUOTE}:${QUOTE}`;
  const engine = new StrategyEngine(referenceSymbol, strategies, tradingConfig);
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
    symbol: referenceSymbol,
    backtest: {
      initialCapital: 1000,
      stopLossPercent: 1.5,
      takeProfitPercent: 3,
      feeRate: 0.00055,
      minTrades: 20,
      minConfidence: 0.3,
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
  dashboard.setLearningEngine(learningEngine);
  dashboard.setNewsFilter(newsFilter);
  dashboard.setPositionScaler(positionScaler);
  dashboard.setAiTradeJournal(tradeJournal);
  dashboard.setPerformanceAnalytics(performanceAnalytics);
  dashboard.setMarketIntelligence(marketIntelligence);

  // Restore recent trade history
  {
    const history = loadTrades(200);
    for (const t of history) {
      // Seed in-memory strategy performance counters only. The learning DB,
      // trade journal, and trades.log are already persisted on the volume and
      // loaded by their constructors — replaying into them would duplicate.
      engine.recordTradeResult(t);
    }
    if (history.length > 0) {
      logger.info('Restored trade history from disk', { count: history.length });
    }
  }

  // Restore persisted AI learning state (confidence / weights) so
  // self-improvement survives a restart. This must run after the trade-history
  // replay above so the persisted values take precedence.
  engine.restoreLearningState();

  // Seed the dashboard with restored history & strategy performances so the
  // frontend panels populate immediately instead of waiting for the first
  // poll cycle.
  dashboard.setTradeResults(engine.getTradeResults());
  dashboard.setStrategyPerformances(engine.getStrategyPerformances());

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
  const positionContributingStrategies = new Map<string, string[]>();
  // Caches the most recent consensus vote per symbol so that, when a position
  // closes without an entry-time contributing-strategies record (e.g. manual
  // orders, demo training trades, or positions synced from the exchange), we can
  // still attribute the outcome to the strategies that would have voted for the
  // closing direction. Prevents learning from silently dropping real trades.
  const lastVoteBySymbol = new Map<string, VoteResult>();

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

  // --- Per-symbol data modules ------------------------------------------------
  const symbolDataModules = new Map<string, MarketDataModule>();
  function getOrCreateDataModule(symbol: string): MarketDataModule {
    let dm = symbolDataModules.get(symbol);
    if (!dm) {
      dm = new MarketDataModule(
        symbol,
        connector,
        tradingConfig,
        tradingConfig.manipulationEnabled,
      );
      symbolDataModules.set(symbol, dm);
      if (symbolDataModules.size > 50) {
        const symbolsToKeep = new Set(scanner.getTradableSymbols().map((m) => m.symbol));
        for (const k of symbolDataModules.keys()) {
          if (!symbolsToKeep.has(k)) symbolDataModules.delete(k);
        }
      }
    }
    return dm;
  }
  // Reference symbol data module for dashboard display
  const referenceDataModule = new MarketDataModule(
    referenceSymbol,
    connector,
    tradingConfig,
    tradingConfig.manipulationEnabled,
  );
  dashboard.setMarketDataModule(referenceDataModule);

  /** Normalizes a symbol from various WS formats to the canonical form (e.g. BTC/USDT:USDT). */
  function normalizeSymbol(raw: string): string {
    return toCanonicalSymbol(raw);
  }

  /** Finds a local position matching a WS event symbol (handles format differences). */
  function matchPosition(symbol: string): TradeRecord | undefined {
    const norm = normalizeSymbol(symbol);
    const positions = riskManager.getOpenPositions();
    return positions.find(
      (p) => p.symbol === norm || p.symbol.startsWith(`${baseFromSymbol(norm)}/`),
    );
  }

  function cleanupLocalPosition(symbol: string, rawPnl: number, exitReason: string): void {
    riskManager.closePosition(symbol, rawPnl, exitReason);
    tradeGuard.closePosition(symbol);
    portfolio.recordPnl(rawPnl);
    positionMonitor.forget(symbol);
    positionContributingStrategies.delete(symbol);
    dashboard.setOpenPositions(riskManager.getOpenPositions());
    dashboard.setDailyPnl(riskManager.getDailyPnl());
    telegram.positionClosed(symbol, '', rawPnl, exitReason);
  }

  // --- Event Handlers --------------------------------------------------------
  const rt = dashboard.getRealtime();

  // Guards against double-counting a single close when both the `order`-topic
  // `sl_tp_hit` event and the `position`-topic `position_closed` event fire for
  // the same fill (Bybit commonly emits both). Without this, one trade would
  // be recorded and learned from twice.
  const recentlyClosed = new Map<string, number>();
  function pruneOldEntries(map: Map<string, unknown>, maxAge: number): void {
    const cutoff = Date.now() - maxAge;
    for (const [k, v] of map) {
      if (typeof v === 'number' && v < cutoff) map.delete(k);
    }
  }
  function markClosed(symbol: string): boolean {
    const now = Date.now();
    const last = recentlyClosed.get(symbol) ?? 0;
    if (now - last < 10_000) return false;
    recentlyClosed.set(symbol, now);
    if (recentlyClosed.size > 200) pruneOldEntries(recentlyClosed, 30_000);
    return true;
  }

  // Subscribe to private WS channels so the bot itself receives order-fill
  // notifications (including reduce-only StopLoss/TakeProfit fills). Without
  // the `order` topic, the `sl_tp_hit` handler never fires and real SL/TP
  // closes are mislabeled as `manual_close` with zero PnL.
  rt.subscribePositions();
  rt.subscribeWallet();
  rt.subscribeExecution();
  rt.subscribeOrder();

  rt.on('ticker', (t: any) => {
    const sym = t.symbol || '';
    const norm = normalizeSymbol(sym);
    portfolio.updateTicker(norm, t.lastPrice || 0);
    portfolio.recordReturn(norm, t.lastPrice || 0);
  });

  rt.on('sl_tp_hit', (hit: ProtectiveOrderHit) => {
    const match = matchPosition(hit.symbol);
    if (!match) return;
    if (!markClosed(hit.symbol)) return;

    const rawPnl = computePnl(match.side, match.entryPrice, hit.fillPrice, match.positionSize);
    const exitReason = hit.stopOrderType === 'StopLoss' ? 'stop_loss' : 'take_profit';
    const sym = match.symbol;

    cleanupLocalPosition(sym, rawPnl, exitReason);

    recordClosedTrade(
      sym,
      match.side,
      match.entryPrice,
      match.positionSize,
      hit.fillPrice,
      rawPnl,
      exitReason,
    );

    logger.info('POSITION CLOSED', { symbol: sym, reason: exitReason, pnl: rawPnl });
    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `${exitReason === 'stop_loss' ? '🛑' : '✅'} Position closed — ${exitReason} (PnL: ${rawPnl.toFixed(2)} ${QUOTE})`,
      sym,
    );
  });

  rt.on(
    'position_closed',
    async (evt: {
      symbol: string;
      side?: string;
      entryPrice?: number;
      markPrice?: number;
      avgPrice?: number;
      realisedPnl?: number;
    }) => {
      const match = matchPosition(evt.symbol);
      if (!match) return;
      if (!markClosed(evt.symbol)) return;

      // Prefer the exchange's authoritative realised PnL. If the WS payload
      // didn't carry it, fall back to computing from the close price (markPrice
      // or avgPrice from the position update, then the live ticker).
      let rawPnl = typeof evt.realisedPnl === 'number' ? evt.realisedPnl : 0;
      const closePrice =
        evt.markPrice && evt.markPrice > 0
          ? evt.markPrice
          : evt.avgPrice && evt.avgPrice > 0
            ? evt.avgPrice
            : (dashboard.getRealtime().getLatestTicker(evt.symbol)?.lastPrice ?? 0);

      // Classify the exit reason from the close price vs the known SL/TP levels
      // on the local position. This makes real SL/TP closes detectable even when
      // the `order` topic `sl_tp_hit` event does not fire.
      let exitReason = 'manual_close';
      const sl = match.stopLoss ?? 0;
      const tp = match.takeProfit ?? 0;
      if (closePrice > 0 && (sl > 0 || tp > 0)) {
        const slDist = Math.abs(closePrice - sl);
        const tpDist = Math.abs(closePrice - tp);
        const threshold = Math.max(sl, tp) * 0.01 || 0.01; // 1% tolerance
        if (sl > 0 && slDist <= threshold && slDist <= tpDist) {
          exitReason = 'stop_loss';
        } else if (tp > 0 && tpDist <= threshold) {
          exitReason = 'take_profit';
        }
      }

      if (rawPnl === 0 && closePrice > 0) {
        rawPnl = computePnl(match.side, match.entryPrice, closePrice, match.positionSize);
      }
      const sym = match.symbol;

      cleanupLocalPosition(sym, rawPnl, exitReason);

      let exitPrice = closePrice > 0 ? closePrice : match.entryPrice;
      if (exitPrice <= 0) {
        try {
          const ticker = await connector.fetchTicker(sym);
          exitPrice = Number((ticker as any).last ?? (ticker as any).lastPrice ?? 0);
        } catch {
          /* use fallback */
        }
      }
      recordClosedTrade(
        sym,
        match.side,
        match.entryPrice || exitPrice,
        match.positionSize,
        exitPrice,
        rawPnl,
        exitReason,
      );

      logger.info('POSITION CLOSED (position_closed path)', {
        symbol: sym,
        reason: exitReason,
        pnl: rawPnl,
        closePrice,
        source: rawPnl !== 0 ? 'realisedPnl/closePrice' : 'zero',
      });
    },
  );

  rt.on('liquidation', (evt: { symbol: string; fillPrice?: number }) => {
    const match = matchPosition(evt.symbol);
    if (!match) return;
    if (!markClosed(evt.symbol)) return;

    const fill = typeof evt.fillPrice === 'number' && evt.fillPrice > 0 ? evt.fillPrice : 0;
    const ticker = dashboard.getRealtime().getLatestTicker(evt.symbol);
    const currentPrice = ticker?.lastPrice ?? 0;
    const exitPrice = fill > 0 ? fill : currentPrice > 0 ? currentPrice : match.entryPrice;
    const rawPnl = computePnl(match.side, match.entryPrice, exitPrice, match.positionSize);
    const sym = match.symbol;

    cleanupLocalPosition(sym, rawPnl, 'liquidation');

    recordClosedTrade(
      sym,
      match.side,
      match.entryPrice,
      match.positionSize,
      exitPrice,
      rawPnl,
      'liquidation',
    );

    logger.warn('POSITION LIQUIDATED', { symbol: sym, pnl: rawPnl });
    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `💀 Position liquidated on ${sym} (PnL: ${rawPnl.toFixed(2)} ${QUOTE})`,
      sym,
    );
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
    const cachedContributors = positionContributingStrategies.get(symbol);
    positionContributingStrategies.delete(symbol);

    // Fallback: if no entry-time contributors were recorded (manual order, demo
    // training trade, exchange-synced position, or any gap), attribute the trade
    // to the strategies that voted for its closing direction in the most recent
    // consensus pass. This keeps every real outcome attached to real strategies
    // so the learning engine actually learns from wins/losses.
    let contributingStrategies: string[] = cachedContributors ?? [];
    if (contributingStrategies.length === 0) {
      const lastVote = lastVoteBySymbol.get(symbol);
      const signalType = side as 'BUY' | 'SELL';
      if (lastVote?.auditRecord?.individualVotes?.length) {
        contributingStrategies = lastVote.auditRecord.individualVotes
          .filter((v) => v.signal?.type === signalType)
          .map((v) => v.strategy);
      }
    }
    if (contributingStrategies.length === 0) contributingStrategies = ['engine_vote'];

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
      contributingStrategies,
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
    const leadStrategy = tradeResult.contributingStrategies[0] || 'engine_vote';
    learningEngine.recordTradeResult({
      strategy: leadStrategy,
      contributingStrategies: tradeResult.contributingStrategies,
      pnl: tradeResult.pnl,
      side: tradeResult.side,
      exitReason: tradeResult.exitReason,
      marketRegime: tradeResult.marketRegime,
      confidence: tradeResult.confidence,
    });
    // AI Trade Journal: persist + learn from every closed trade.
    tradeJournal.recordTrade(tradeResult);
    appendTrade(tradeResult);
    lastTradeTimestamp = Date.now();
    logger.info('LEARNING RECORDED', {
      symbol,
      pnl,
      pnlPercent,
      reason: exitReason,
      strategies: contributingStrategies,
      isProfitable,
    });
  }

  // --- Startup connection & leverage -----------------------------------------
  let stopped = false;
  let connectRetry: ReturnType<typeof setInterval> | null = null;
  const startupLog: string[] = [];

  async function runStartupConnect(symbol = referenceSymbol): Promise<boolean> {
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
            const lastVote = lastVoteBySymbol.get(p.symbol);
            if (lastVote?.auditRecord?.individualVotes?.length) {
              positionContributingStrategies.set(
                p.symbol,
                lastVote.auditRecord.individualVotes
                  .filter((v) => v.signal?.type === p.side)
                  .map((v) => v.strategy),
              );
            }
          }
          if (synced > 0) {
            startupLog.push(`✓ Synced ${synced} open position(s) from previous session`);
            startupLog.push(`✓ Multi-symbol support: scanning all  perpetual futures`);
            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());
            for (const pos of riskManager.getOpenPositions()) {
              logger.info('PLACING SL/TP FOR SYNCED POSITION', {
                symbol: pos.symbol,
                sl: pos.stopLoss,
                tp: pos.takeProfit,
                side: pos.side,
              });
              try {
                const r = await connector.setTradingStop(
                  pos.symbol,
                  pos.stopLoss,
                  pos.takeProfit,
                  pos.side,
                );
                startupLog.push(`✓ SL/TP ${r.ok ? 'placed' : 'already set'} for ${pos.symbol}`);
              } catch (e) {
                logger.warn('Failed to place SL/TP for synced position', {
                  symbol: pos.symbol,
                  error: (e as Error).message,
                });
              }
            }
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
    ReasoningFeed.getInstance().push('SYSTEM', `✅ Bot ready — all checks passed`, referenceSymbol);
    logger.info('Startup complete — bot ready', { checks: startupLog });
  } else {
    dashboard.markReconnecting();
    ReasoningFeed.getInstance().push(
      'SYSTEM',
      `🔄 Bybit unreachable — dashboard running, retrying connection in background`,
      referenceSymbol,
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
          referenceSymbol,
        );
      }
    }, 30_000);
  }

  // --- Periodic position reconciliation (sync with Bybit every 5 min) --------
  const MAX_POSITION_AGE_MS = 2 * 60 * 60 * 1000; // 2 hours — force close older positions
  const syncInterval = setInterval(
    async () => {
      if (stopped) return;
      try {
        const exchangePositions = await connector.fetchOpenPositions();
        const localPositions = riskManager.getOpenPositions();
        const exchangeSymbols = new Set(exchangePositions.map((p) => p.symbol));
        const now = Date.now();

        // Force-close positions that have been open too long (stale positions)
        for (const local of localPositions) {
          const age = now - (local.timestamp ?? now);
          if (age > MAX_POSITION_AGE_MS) {
            logger.warn('Position sync: position stale, force closing', {
              symbol: local.symbol,
              ageHours: (age / 3_600_000).toFixed(1),
              side: local.side,
              size: local.positionSize,
            });
            await executor.closePosition(local.symbol, local.side, local.positionSize);
            const ticker = await connector.fetchTicker(local.symbol).catch(() => null);
            const exitPrice = ticker
              ? Number((ticker as any).last ?? (ticker as any).lastPrice ?? local.entryPrice)
              : local.entryPrice;
            const pnl =
              local.side === 'BUY'
                ? (exitPrice - local.entryPrice) * local.positionSize
                : (local.entryPrice - exitPrice) * local.positionSize;
            recordClosedTrade(
              local.symbol,
              local.side,
              local.entryPrice,
              local.positionSize,
              exitPrice,
              pnl,
              'stale_close',
              local.timestamp,
            );
            riskManager.closePosition(local.symbol, pnl, 'stale_close');
            tradeGuard.closePosition(local.symbol);
            positionMonitor.forget(local.symbol);
            positionContributingStrategies.delete(local.symbol);
            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());
            ReasoningFeed.getInstance().push(
              'SYSTEM',
              `⏰ Stale position closed: ${local.symbol} (age ${(age / 3_600_000).toFixed(1)}h)`,
              local.symbol,
            );
            continue;
          }
        }

        for (const local of localPositions) {
          if (!exchangeSymbols.has(local.symbol)) {
            logger.warn(
              'Position sync: position closed on Bybit but still open locally, cleaning up',
              {
                symbol: local.symbol,
                side: local.side,
                size: local.positionSize,
              },
            );

            // Try to compute exit price and PnL for the learning system
            let exitPrice = local.entryPrice;
            let pnl = 0;
            try {
              const ticker = await connector.fetchTicker(local.symbol);
              const markPrice = (ticker as any).markPrice ?? (ticker as any).last ?? ticker.last;
              if (typeof markPrice === 'number' && markPrice > 0) {
                exitPrice = markPrice;
                pnl =
                  local.side === 'BUY'
                    ? (exitPrice - local.entryPrice) * local.positionSize
                    : (local.entryPrice - exitPrice) * local.positionSize;
              }
            } catch {
              // Ticker fetch failed — use entry price and zero PnL
            }

            recordClosedTrade(
              local.symbol,
              local.side,
              local.entryPrice,
              local.positionSize,
              exitPrice,
              pnl,
              'sync_cleanup',
              local.timestamp,
            );

            riskManager.closePosition(local.symbol, pnl, 'sync_cleanup');
            tradeGuard.closePosition(local.symbol);
            positionMonitor.forget(local.symbol);
            positionContributingStrategies.delete(local.symbol);
            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());
            ReasoningFeed.getInstance().push(
              'SYSTEM',
              `🔄 Synced: ${local.symbol} closed on Bybit — local state cleaned up`,
              local.symbol,
            );
          }
        }

        // Also sync new positions from exchange that we don't know about
        const synced = riskManager.syncOpenPositions(
          exchangePositions.map((p) => ({
            symbol: p.symbol,
            side: p.side,
            entryPrice: p.entryPrice,
            positionSize: p.size,
          })),
        );
        if (synced > 0) {
          for (const p of exchangePositions) {
            tradeGuard.markSyncedPosition(p.symbol, p.side);
            const lastVote = lastVoteBySymbol.get(p.symbol);
            if (lastVote?.auditRecord?.individualVotes?.length) {
              positionContributingStrategies.set(
                p.symbol,
                lastVote.auditRecord.individualVotes
                  .filter((v) => v.signal?.type === p.side)
                  .map((v) => v.strategy),
              );
            }
            try {
              const pos = riskManager.getPosition(p.symbol);
              if (pos && pos.stopLoss && pos.takeProfit) {
                const r = await connector.setTradingStop(
                  pos.symbol,
                  pos.stopLoss,
                  pos.takeProfit,
                  pos.side,
                );
                if (r.ok) {
                  logger.info('SL/TP placed for synced position', { symbol: p.symbol });
                }
              }
            } catch (e) {
              logger.warn('Failed to place SL/TP for synced position', {
                symbol: p.symbol,
                error: (e as Error).message,
              });
            }
          }
          dashboard.setOpenPositions(riskManager.getOpenPositions());
        }
      } catch (err) {
        logger.warn('Position sync failed', { error: (err as Error).message });
      }
    },
    5 * 60 * 1000,
  );

  // --- Start background services ---------------------------------------------
  await scanner.start();
  const onChainSymbols = scanner.getTradableSymbols().map((m) => m.symbol);
  OnChainScanner.getInstance().start(onChainSymbols);
  // TEMPORARY validation-only: open one real demo trade on the first tradable
  // USDC symbol to exercise the full open→SL/TP→close→learning pipeline.
  // Gated by ALPHA_VALIDATION=1; removed after validation.
  if (process.env.ALPHA_VALIDATION === '1') {
    setTimeout(() => void runValidationTrade(), 8000);
  }
  await marketIntelligence.start();
  await alphaPulse.start();
  learningEngine.start();
  healthCheck.start();
  try {
    await dashboard.start();
  } catch (err) {
    logger.error('Dashboard failed to start — bot continues without web UI', {
      error: (err as Error).message,
    });
  }
  positionMonitor.start();

  // TEMPORARY validation-only function: open ONE real demo trade on the first
  // tradable USDC symbol, attach SL/TP, then close it after a short hold to
  // exercise the entire production pipeline (open → SL/TP → close → PnL →
  // learning). Gated by ALPHA_VALIDATION=1; removed after validation.
  async function runValidationTrade(): Promise<void> {
    try {
      const symbols = scanner.getTradableSymbols();
      if (symbols.length === 0) {
        logger.warn('VALIDATION: no tradable symbols, skipping one-shot trade');
        return;
      }
      const target = symbols[0];
      const symbol = target.symbol;
      logger.info('VALIDATION: opening one real demo trade', { symbol });

      const signal: TradeSignal = {
        type: 'BUY',
        symbol,
        timestamp: Date.now(),
        strategy: 'validation',
        confidence: 1,
        reason: 'validation one-shot',
        metadata: {},
      };

      const risk = await riskManager.evaluate(signal, target.price || 1, {
        high: [],
        low: [],
        close: [],
        atrValue: undefined,
      });
      if (!risk.approved || !risk.approvedSignal) {
        logger.warn('VALIDATION: risk rejected one-shot trade', { reason: risk.reason });
        return;
      }

      const fill = await executor.execute(risk.approvedSignal);
      if (fill.status === 'filled' || fill.status === 'partial') {
        const tradeRecord: TradeRecord = {
          symbol,
          side: 'BUY',
          entryPrice: fill.avgFillPrice,
          positionSize: fill.filledAmount,
          stopLoss: risk.approvedSignal.stopLoss,
          takeProfit: risk.approvedSignal.takeProfit,
          timestamp: Date.now(),
        };
        riskManager.openPosition(tradeRecord);
        positionContexts.set(symbol, buildMarketContext(target as any, 1));
        positionEntryTimes.set(symbol, tradeRecord.timestamp);
        positionContributingStrategies.set(symbol, ['validation']);

        const protective = await executor.placeProtectiveOrders(
          risk.approvedSignal,
          fill.filledAmount,
        );
        logger.info('VALIDATION: position opened', {
          symbol,
          size: fill.filledAmount,
          slPlaced: protective.slPlaced,
          tpPlaced: protective.tpPlaced,
        });

        dashboard.setOpenPositions(riskManager.getOpenPositions());

        // Close the validation trade after a short hold (exercise real close path).
        setTimeout(async () => {
          try {
            await executor.closePosition(symbol, 'BUY', fill.filledAmount);
            const exitTicker = dashboard.getRealtime().getLatestTicker(symbol);
            const exitPrice = exitTicker?.lastPrice ?? target.price;
            const pnl = computePnl('BUY', tradeRecord.entryPrice, exitPrice, fill.filledAmount);
            recordClosedTrade(
              symbol,
              'BUY',
              tradeRecord.entryPrice,
              fill.filledAmount,
              exitPrice,
              pnl,
              'manual_close',
              tradeRecord.timestamp,
            );
            riskManager.closePosition(symbol, pnl, 'manual_close');
            tradeGuard.closePosition(symbol);
            portfolio.recordPnl(pnl);
            positionMonitor.forget(symbol);
            positionContributingStrategies.delete(symbol);
            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());
            logger.info('VALIDATION: position closed', { symbol, pnl });
          } catch (e) {
            logger.error('VALIDATION: close failed', { error: (e as Error).message });
          }
        }, 25000);
      } else {
        logger.error('VALIDATION: order not filled', { status: fill.status, error: fill.error });
      }
    } catch (e) {
      logger.error('VALIDATION: trade failed', { error: (e as Error).message });
    }
  }

  // --- Multi-symbol scanning & trading loop ----------------------------------
  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  async function pollCycle(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      const wsConnected = rt.isConnected();
      if (!wsConnected) {
        // Market analysis (REST candles) does not require the WebSocket, so we
        // still run the consensus / confidence / advanced-analysis pass to keep
        // the dashboard's Strategy Votes, Confidence, Risk, Brain and
        // Performance panels populated. We simply skip order placement and
        // live-feed-dependent position reconciliation.
        logger.warn('Realtime feed disconnected — running analysis-only pass (no order execution)');
      }

      const tradableSymbols = scanner.getTradableSymbols();
      if (tradableSymbols.length === 0) {
        dashboard.setMultiSymbolAnalysis([]);
        return; // finally block below still resets polling + restarts timer
      }

      // Filter out symbols that already have an open position
      const openPositions = riskManager.getOpenPositions();
      const openSymbols = new Set(openPositions.map((p) => p.symbol));
      const candidates = tradableSymbols.filter((m) => !openSymbols.has(m.symbol));
      const topCandidates = candidates.slice(0, 20);

      // --- Batch-fetch data for all candidate symbols (parallel within batches) -
      interface EnrichedEntry {
        symbol: string;
        data: SanitizedData | null;
        marketInfo: (typeof tradableSymbols)[0];
      }
      const enriched: EnrichedEntry[] = [];
      const batchSize = MAX_CONCURRENT_SCANS;

      for (let i = 0; i < topCandidates.length; i += batchSize) {
        const batch = topCandidates.slice(i, i + batchSize);
        const results = await Promise.allSettled(
          batch.map(async (m) => {
            try {
              const dm = getOrCreateDataModule(m.symbol);
              const data = await dm.fetchAndSanitize();
              if (data.candles.length < 50) return { symbol: m.symbol, data: null, marketInfo: m };
              return { symbol: m.symbol, data, marketInfo: m };
            } catch (err) {
              logger.warn('Failed to fetch data for symbol', {
                symbol: m.symbol,
                error: (err as Error).message,
              });
              return { symbol: m.symbol, data: null, marketInfo: m };
            }
          }),
        );
        for (const r of results) {
          if (r.status === 'fulfilled') enriched.push(r.value);
        }
      }

      // --- Build dashboard multi-symbol analysis from enriched data ------------
      const symbolAnalyses: Array<{
        symbol: string;
        price: number;
        volume24h: number;
        change24h: number;
        confidence: number;
      }> = [];
      // Per-symbol advanced analysis reused by the trade loop below (liquidity /
      // order-flow / FVG filters) so we compute it exactly once per cycle.
      const analysesBySymbol = new Map<string, ReturnType<typeof runAdvancedAnalysis>>();
      for (const entry of enriched) {
        if (!entry.data) continue;
        const lastCandle = entry.data.candles[entry.data.candles.length - 1];
        if (!lastCandle) continue;
        const analysis = runAdvancedAnalysis(entry.data.candles);
        analysesBySymbol.set(entry.symbol, analysis);
        symbolAnalyses.push({
          symbol: entry.symbol,
          price: lastCandle.close,
          volume24h: entry.marketInfo.volume24h,
          change24h: entry.marketInfo.priceChange24h,
          confidence: computeConfidenceScore(analysis),
        });
      }
      dashboard.setMultiSymbolAnalysis(symbolAnalyses);

      // Refresh the portfolio total-exposure cap from live equity once per cycle
      const portfolioBalance = await riskManager.getBalance();
      if (portfolioBalance && typeof portfolioBalance.totalEquity === 'number') {
        const allocated =
          portfolioBalance.totalEquity * (riskConfig.capitalAllocationPercent / 100);
        portfolio.setMaxTotalExposureUsd(allocated * riskConfig.leverage);
      }

      // --- Evaluate each symbol sequentially for trade signals -----------------
      for (const entry of enriched) {
        if (!entry.data) continue;
        const sanitizedData = entry.data;
        const symbol = entry.symbol;

        // Always evaluate strategies for dashboard/monitoring regardless of position limit
        const voteResult = await engine.evaluate(symbol, sanitizedData);
        lastVoteBySymbol.set(symbol, voteResult);
        if (lastVoteBySymbol.size > 100) {
          const symbolsToKeep = scanner.getTradableSymbols().map((m) => m.symbol);
          for (const k of lastVoteBySymbol.keys()) {
            if (!symbolsToKeep.includes(k)) lastVoteBySymbol.delete(k);
          }
        }
        dashboard.pushAuditRecord(voteResult.auditRecord);
        dashboard.setStrategyPerformances(engine.getStrategyPerformances());
        dashboard.setTradeResults(engine.getTradeResults());

        if (sanitizedData.manipulationReport) {
          dashboard.pushManipulationReport(sanitizedData.manipulationReport);
        }

        if (voteResult.signal) {
          logger.info('>>> LIVE TRACE: SIGNAL GENERATED', {
            symbol,
            type: voteResult.signal.type,
            confidence: voteResult.signal.confidence,
            votes: voteResult.votes,
          });
        }

        if (riskManager.getOpenPositions().length >= riskManager.getConfig().maxOpenPositions) {
          logger.info('Max positions reached — skipping trade execution', {
            symbol,
            open: riskManager.getOpenPositions().length,
            max: riskManager.getConfig().maxOpenPositions,
            signalType: voteResult.signal?.type ?? 'none',
            signalConfidence: voteResult.signal?.confidence ?? 0,
          });
          continue;
        }

        if (process.env.ALPHA_VALIDATION !== '1' && !tradingConfig.demo) {
          if (!sanitizedData.manipulationReport?.pass) {
            logger.debug('Manipulation risk too high, skipping', {
              symbol,
              riskScore: sanitizedData.manipulationReport?.combinedRiskScore,
            });
            continue;
          }
        }

        const onChain = OnChainScanner.getInstance().getAssessment(symbol);
        if (!onChain.pass && process.env.ALPHA_VALIDATION !== '1') {
          logger.info('ON-CHAIN: trade blocked', {
            symbol,
            riskScore: onChain.riskScore,
            reasons: onChain.reasons,
          });
          continue;
        }

        // Economic-news filter: never open into a high-impact news window.
        const newsBlock = newsFilter.shouldBlock(symbol);
        if (newsBlock.blocked) {
          logger.debug('Trade blocked by economic-news filter', {
            symbol,
            reason: newsBlock.reason,
          });
          continue;
        }

        if (!voteResult.signal) {
          logger.debug('No consensus signal', { symbol });
          continue;
        }

        if (!tradingConfig.demo) {
          const confVote = voteResult.auditRecord.individualVotes.find(
            (v) => v.strategy === 'confirmation_engine',
          );
          if (
            process.env.ALPHA_VALIDATION !== '1' &&
            (!confVote?.signal || confVote.signal.type !== voteResult.signal.type)
          ) {
            logger.info('Trade blocked by confirmation engine gate', {
              symbol,
              signal: voteResult.signal.type,
              confirmation: confVote?.signal?.type ?? 'none',
            });
            dashboard.pushSignal(voteResult.signal);
            telegram.signalBlocked(
              `Confirmation engine gate: consensus ${voteResult.signal.type} but 13-confirmation engine had ${confVote?.signal?.type ?? 'no signal'} on ${symbol}`,
            );
            continue;
          }
        }

        // Liquidity / stop-hunt guard. A recent *bullish* liquidity sweep
        // (stop-hunt below support, then reclaim) is a bullish setup and must
        // not be faded by a SELL; a *bearish* sweep must not be faded by a BUY.
        // This reuses the live advanced analysis already computed for this
        // symbol, so no extra candles are fetched.
        const liq = analysesBySymbol.get(symbol)?.liquidity;
        if (liq?.stopHunt) {
          const opposing =
            (voteResult.signal.type === 'BUY' && liq.bias < 0) ||
            (voteResult.signal.type === 'SELL' && liq.bias > 0);
          if (opposing) {
            logger.info('Trade blocked by liquidity stop-hunt guard', {
              symbol,
              signal: voteResult.signal.type,
              bias: liq.bias,
            });
            continue;
          }
        }

        // Without a live WebSocket we can still evaluate consensus + confidence
        // (above) and surface them on the dashboard, but we must NOT place
        // orders or manage positions whose fills we cannot track.
        if (!wsConnected) {
          dashboard.pushSignal(voteResult.signal);
          logger.info('Analysis-only pass: consensus signal (not executing without live feed)', {
            coin: symbol,
            signal: voteResult.signal.type,
          });
          continue;
        }

        // Check for close-before-reverse: if we already have a position on this
        // symbol AND the new signal is the opposite side, close the existing
        // position first, then open the new one.
        const existingPosition = riskManager.getPosition(symbol);
        const isReverse = existingPosition && existingPosition.side !== voteResult.signal.type;

        if (existingPosition && !isReverse) {
          logger.info('Position already open with same direction, skipping', {
            symbol,
            existingSide: existingPosition.side,
            signalSide: voteResult.signal.type,
          });
          continue;
        }

        if (isReverse) {
          logger.info('>>> REVERSE TRADE DETECTED', {
            coin: symbol,
            existingSide: existingPosition!.side,
            existingSize: existingPosition!.positionSize,
            newSignal: voteResult.signal.type,
          });

          const closeResult = await executor.closePosition(
            symbol,
            existingPosition!.side,
            existingPosition!.positionSize,
          );

          if (!closeResult.success) {
            logger.warn('>>> REVERSE FAILED — close order did not fill', {
              coin: symbol,
              error: closeResult.error,
            });
            continue;
          }

          logger.info('>>> REVERSE: CLOSE CONFIRMED, cleaning up local state', {
            coin: symbol,
          });

          // Record the closed (reversed) trade so the AI Brain, Learning Engine
          // and trade history always capture every exit. The WS `position_closed`
          // handler keys off the risk-manager's open positions, so we record here
          // BEFORE removing local state (the later removal makes the WS event a
          // no-op, preventing a double record).
          const exitTicker = dashboard.getRealtime().getLatestTicker(symbol);
          const reverseExitPrice = exitTicker?.lastPrice ?? existingPosition!.entryPrice;
          const reversePnl = computePnl(
            existingPosition!.side,
            existingPosition!.entryPrice,
            reverseExitPrice,
            existingPosition!.positionSize,
          );
          recordClosedTrade(
            symbol,
            existingPosition!.side,
            existingPosition!.entryPrice,
            existingPosition!.positionSize,
            reverseExitPrice,
            reversePnl,
            'reverse_close',
          );

          riskManager.closePosition(symbol, reversePnl, 'reverse_close');
          tradeGuard.closePosition(symbol);
          portfolio.recordPnl(reversePnl);
          positionMonitor.forget(symbol);
          positionContributingStrategies.delete(symbol);
          dashboard.setOpenPositions(riskManager.getOpenPositions());
          dashboard.setDailyPnl(riskManager.getDailyPnl());

          // Check max positions after close
          if (riskManager.getOpenPositions().length >= riskManager.getConfig().maxOpenPositions)
            break;
        }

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
          coin: symbol,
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

        const portfolioCheck = await portfolio.canOpenNewPosition(symbol);
        if (!portfolioCheck.allowed) {
          logger.info('>>> LIVE TRACE: BLOCKED BY PORTFOLIO', {
            symbol,
            reason: portfolioCheck.reason,
          });
          continue;
        }

        // Use 15-minute candles for stop-loss ATR calculation (more stable than 1m)
        const raw15m = await connector.fetchOHLCV(symbol, '15m', 50);
        const highsForRisk = raw15m.map((c: any) => c[2]);
        const lowsForRisk = raw15m.map((c: any) => c[3]);
        const closesForRisk = raw15m.map((c: any) => c[4]);
        const atrSeries = computeAtr(highsForRisk, lowsForRisk, closesForRisk, 14);
        const atrValue = atrSeries.length > 0 ? atrSeries[atrSeries.length - 1] : undefined;
        const riskResult = await riskManager.evaluate(voteResult.signal, entryPrice, {
          spreadPercent,
          allowReverse: !!isReverse,
          atrValue,
        });

        logger.info('>>> LIVE TRACE: RISK EVALUATION', {
          coin: symbol,
          signal: voteResult.signal.type,
          approved: riskResult.approved,
          reason: riskResult.reason,
          positionSize: riskResult.approvedSignal?.positionSize?.toFixed(6),
          stopLoss: riskResult.approvedSignal?.stopLoss?.toFixed(2),
          takeProfit: riskResult.approvedSignal?.takeProfit?.toFixed(2),
          riskAmount: riskResult.approvedSignal?.riskAmount?.toFixed(4),
          capitalAvailable: portfolioBalance
            ? (portfolioBalance.totalEquity * (riskConfig.capitalAllocationPercent / 100)).toFixed(
                2,
              )
            : undefined,
          capitalTotal: portfolioBalance?.totalEquity?.toFixed(2),
          riskManagerStatus: riskManager.getStatus(),
        });

        if (!riskResult.approved || !riskResult.approvedSignal) {
          logger.warn('>>> LIVE TRACE: REJECTED BY RISK MANAGER', {
            symbol,
            reason: riskResult.reason,
          });
          continue;
        }

        const openPosForSymbol = riskManager.getOpenPositions().find((p) => p.symbol === symbol);
        if (openPosForSymbol) {
          logger.warn('>>> LIVE TRACE: DUPLICATE POSITION BLOCKED', {
            symbol,
            existingSide: openPosForSymbol.side,
            newSide: riskResult.approvedSignal.type,
          });
          continue;
        }

        logger.info('>>> LIVE TRACE: SENDING ORDER TO BYBIT', {
          coin: symbol,
          side: riskResult.approvedSignal.type,
          size: riskResult.approvedSignal.positionSize?.toFixed(6),
          entryPrice: entryPrice.toFixed(2),
        });

        lastTradeTimestamp = Date.now();
        const fillReport = await executor.execute(riskResult.approvedSignal);

        logger.info('>>> LIVE TRACE: BYBIT RESPONSE', {
          coin: symbol,
          status: fillReport.status,
          filledAmount: fillReport.filledAmount?.toFixed(6),
          avgFillPrice: fillReport.avgFillPrice?.toFixed(2),
          orderId: fillReport.chunks?.[0]?.orderId,
          error: fillReport.error,
          chunksAttempted: fillReport.chunks?.length,
          chunksFilled: fillReport.chunks?.filter((c) => c.filled).length,
        });

        if (fillReport.status === 'filled' || fillReport.status === 'partial') {
          dashboard.recordExecutionFill(
            riskResult.approvedSignal.type,
            fillReport.filledAmount,
            symbol,
            'filled',
            lastTradeTimestamp,
          );

          const tradeRecord: TradeRecord = {
            symbol,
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
          positionContributingStrategies.set(
            tradeRecord.symbol,
            voteResult.auditRecord.individualVotes
              .filter((v) => v.signal?.type === voteResult.signal!.type)
              .map((v) => v.strategy),
          );

          logger.info('>>> LIVE TRACE: PLACING SL/TP', {
            coin: symbol,
            stopLoss: riskResult.approvedSignal.stopLoss?.toFixed(2),
            takeProfit: riskResult.approvedSignal.takeProfit?.toFixed(2),
          });

          const protectiveResult = await executor.placeProtectiveOrders(
            riskResult.approvedSignal,
            fillReport.filledAmount,
          );

          logger.info('>>> LIVE TRACE: POSITION OPENED', {
            coin: symbol,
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
          dashboard.recordExecutionError(
            riskResult.approvedSignal.type,
            riskResult.approvedSignal.positionSize,
            symbol,
            fillReport.error || fillReport.status,
            lastTradeTimestamp,
          );
          logger.error('>>> LIVE TRACE: ORDER NOT FILLED', {
            coin: symbol,
            status: fillReport.status,
            error: fillReport.error,
          });
        }

        // Stop evaluating more symbols if maxOpenPositions reached
        if (riskManager.getOpenPositions().length >= riskManager.getConfig().maxOpenPositions)
          break;
      }

      // Demo training trade (on reference symbol only)
      if (
        tradingConfig.demo &&
        tradingConfig.demoTrainingTradeTimeoutMs > 0 &&
        Date.now() - lastTradeTimestamp > tradingConfig.demoTrainingTradeTimeoutMs
      ) {
        const trainingSide = Date.now() % 2 === 0 ? 'BUY' : 'SELL';
        // Close any existing training position on the reference symbol first
        const existingTrainingPos = riskManager.getPosition(referenceSymbol);
        if (existingTrainingPos) {
          logger.info('Demo training: closing existing position before opening new', {
            symbol: referenceSymbol,
            side: existingTrainingPos.side,
          });
          // Suppress the WS close handler for this synthetic training close so
          // it is not double-processed, then close WITHOUT feeding the circuit
          // breaker (training trades are ~50/50 noise and must not halt trading).
          markClosed(referenceSymbol);
          await executor.closePosition(
            referenceSymbol,
            existingTrainingPos.side,
            existingTrainingPos.positionSize,
          );
          const exitTicker = await connector.fetchTicker(referenceSymbol).catch(() => null);
          const exitPrice = exitTicker
            ? Number(
                (exitTicker as any).last ??
                  (exitTicker as any).lastPrice ??
                  existingTrainingPos.entryPrice,
              )
            : existingTrainingPos.entryPrice;
          const exitPnl = computePnl(
            existingTrainingPos.side,
            existingTrainingPos.entryPrice,
            exitPrice,
            existingTrainingPos.positionSize,
          );
          recordClosedTrade(
            referenceSymbol,
            existingTrainingPos.side,
            existingTrainingPos.entryPrice,
            existingTrainingPos.positionSize,
            exitPrice,
            exitPnl,
            'demo_training_close',
          );
          riskManager.closePosition(referenceSymbol, exitPnl, 'demo_training_close', {
            countTowardRisk: false,
          });
          tradeGuard.closePosition(referenceSymbol);
          positionMonitor.forget(referenceSymbol);
          positionContributingStrategies.delete(referenceSymbol);
          dashboard.setOpenPositions(riskManager.getOpenPositions());
          logger.info('Demo training: previous position closed', {
            symbol: referenceSymbol,
            pnl: exitPnl,
          });
        }
        try {
          const result = await executor.manualMarketOrder(
            referenceSymbol,
            trainingSide,
            tradingConfig.demoTrainingTradeSize,
          );
          if (result.success) {
            const positions = await connector.fetchOpenPositions();
            const pos = positions.find((p) => toCanonicalSymbol(p.symbol) === referenceSymbol);
            if (pos) {
              const config = riskManager.getConfig();
              const sl = computeStopLossPrice(
                trainingSide,
                pos.entryPrice,
                config.defaultStopLossPercent,
              );
              const tp = computeTakeProfitPrice(trainingSide, pos.entryPrice, sl);
              const tradeRecord: TradeRecord = {
                symbol: referenceSymbol,
                side: trainingSide,
                entryPrice: pos.entryPrice,
                positionSize: pos.size,
                stopLoss: sl,
                takeProfit: tp,
                timestamp: Date.now(),
              };
              riskManager.openPosition(tradeRecord);
              positionEntryTimes.set(referenceSymbol, Date.now());

              executor
                .placeProtectiveOrders(
                  {
                    symbol: referenceSymbol,
                    type: trainingSide,
                    positionSize: pos.size,
                    stopLoss: sl,
                    takeProfit: tp,
                    riskAmount: 0,
                    confidence: 0,
                    strategy: 'demo_training',
                    reason: 'demo training trade',
                    timestamp: Date.now(),
                    metadata: {},
                  },
                  pos.size,
                )
                .catch((e) =>
                  logger.warn('Demo training SL/TP placement failed', {
                    error: (e as Error).message,
                  }),
                );
            }
            // Attribute the training trade to the latest consensus vote so its
            // outcome still feeds the learning engine even though it bypasses the
            // normal entry path.
            if (!positionContributingStrategies.has(referenceSymbol)) {
              const vote = lastVoteBySymbol.get(referenceSymbol);
              if (vote?.auditRecord?.individualVotes?.length) {
                positionContributingStrategies.set(
                  referenceSymbol,
                  vote.auditRecord.individualVotes
                    .filter((v) => v.signal?.type === trainingSide)
                    .map((v) => v.strategy),
                );
              }
            }
          }
          lastTradeTimestamp = Date.now();
        } catch (e) {
          logger.warn('Demo training trade failed', { error: (e as Error).message });
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('Poll cycle error', { error: msg });
      ReasoningFeed.getInstance().push('SYSTEM', `⚠️ Cycle error: ${msg}`, referenceSymbol);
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

  // --- Smart position scaling: opportunistically add to winning positions ----
  const scalerInterval = setInterval(async () => {
    if (stopped) return;
    if (!rt.isConnected()) return;
    try {
      const positions = riskManager.getOpenPositions();
      for (const pos of positions) {
        const ticker = rt.getLatestTicker(pos.symbol);
        const price = ticker?.lastPrice ?? 0;
        if (price > 0) await positionScaler.evaluateScaleIn(pos, price);
      }
    } catch (err) {
      logger.warn('Position scaler tick failed', { error: (err as Error).message });
    }
  }, 60 * 1000);

  let shuttingDown = false;
  async function shutdown(signal: string, exitCode = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    stopped = true;
    logger.info(`Shutdown initiated (${signal})`);
    if (pollTimer) clearTimeout(pollTimer);
    if (connectRetry) clearInterval(connectRetry);
    clearInterval(staleCheckInterval);
    clearInterval(reportInterval);
    clearInterval(scalerInterval);
    clearInterval(syncInterval);

    scanner.stop();
    OnChainScanner.getInstance().stop();
    marketIntelligence.stop();
    learningEngine.stop();
    healthCheck.stop();
    positionMonitor.stop();

    try {
      dashboard.stop();
    } catch {}
    try {
      await riskManager.autoCancelStaleOrders(referenceSymbol);
    } catch {}

    telegram.botStopped();
    await new Promise((r) => setTimeout(r, 100));
    logger.info('Bot stopped cleanly');
    process.exit(exitCode);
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
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection — exiting for restart', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    void shutdown('unhandledRejection', 1);
  });
}

main().catch((err) => {
  logger.error('Fatal error', { error: (err as Error).message });
  setTimeout(() => process.exit(1), 100);
});
