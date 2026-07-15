import './env-loader';
import { logger } from './utils';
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
  const marketData = new MarketDataModule('BTC/USDT:USDT', connector, tradingConfig);
  const riskManager = new RiskManager(connector, riskConfig);
  const tradeGuard = new TradeGuard();
  const executor = new OrderExecutor(connector, undefined, tradeGuard);
  const dashboard = new DashboardServer(
    connector,
    riskManager,
    executor,
    config.bybit.env,
    Number(process.env.PORT) || 3000,
    tradeGuard,
    saveSettings,
  );

  const telegram = new TelegramNotifier(config.telegram.botToken, config.telegram.chatId);
  const positionMonitor = new PositionMonitor(connector, riskManager);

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

  const engine = new StrategyEngine('BTC/USDT:USDT', strategies, tradingConfig);
  let lastTradeTimestamp = Date.now();
  let lastContributingStrategies: string[] = [];

  // -- AlphaPulse: autonomous self-improving engine -------------------------
  const categoriesByStrategy = new Map<string, string[]>();
  for (const n of TREND_STRATEGIES) categoriesByStrategy.set(n, ['trend']);
  for (const n of MEAN_REVERSION_STRATEGIES) categoriesByStrategy.set(n, ['mean_reversion']);
  for (const n of VOLATILITY_STRATEGIES) categoriesByStrategy.set(n, ['volatility']);
  for (const [n, cats] of Object.entries(libraryCategories)) categoriesByStrategy.set(n, cats);

  const registry = new StrategyRegistry();
  const versionStore = new VersionStore();
  const alphaPulseConfig: AlphaPulseConfig = {
    symbol: 'BTC/USDT:USDT',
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
  alphaPulse.start();

  // Restore recent trade history so the dashboard reflects past trades after a restart.
  {
    const history = loadTrades(200);
    for (const t of history) engine.recordTradeResult(t);
    if (history.length > 0) {
      logger.info('Restored trade history from disk', { count: history.length });
    }
  }

  /** Entry-time market context captured per symbol so closed trades can be enriched
   *  for the AI decision engine (regime, volatility, trend, volume, indicators). */
  interface MarketContext {
    confidence: number;
    indicators: Record<string, number | null>;
    marketRegime: string;
    volatility: number;
    trend: string;
    volume: number;
  }
  const positionContexts = new Map<string, MarketContext>();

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

  ReasoningFeed.getInstance().push(
    'SYSTEM',
    `🚀 AlphaPulse starting — mode: ${config.bybit.demo ? 'DEMO' : 'LIVE'}, ${strategies.length} strategies, threshold ${(tradingConfig.consensusThreshold * 100).toFixed(0)}%`,
  );

  dashboard.setMarketDataModule(marketData);
  dashboard.setStrategyEngine(engine);
  dashboard.setAlphaPulse(alphaPulse);
  dashboard.start();
  positionMonitor.start();

  function recordClosedTrade(
    symbol: string,
    side: string,
    entryPrice: number,
    positionSize: number,
    exitPrice: number,
    pnl: number,
    exitReason: string,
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
      entryTime: 0,
      exitTime: Date.now(),
      exitReason,
      contributingStrategies: [...lastContributingStrategies],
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
    appendTrade(tradeResult);
    lastTradeTimestamp = Date.now();
  }

  const rt = dashboard.getRealtime();
  rt.on('sl_tp_hit', (hit: ProtectiveOrderHit) => {
    const notifyKey = `sl_tp:${hit.symbol}:${hit.orderId || hit.stopOrderType}`;
    if (!tradeGuard.shouldNotify(notifyKey)) {
      logger.debug('Duplicate sl_tp_hit event ignored', { notifyKey });
      return;
    }

    const positions = riskManager.getOpenPositions();
    const match = positions.find((p) => p.symbol.includes(hit.symbol.replace('USDT', '')));
    if (!match) return;

    const isLong = match.side === 'BUY';
    const rawPnl = isLong
      ? (hit.fillPrice - match.entryPrice) * match.positionSize
      : (match.entryPrice - hit.fillPrice) * match.positionSize;

    const exitReason = hit.stopOrderType === 'StopLoss' ? 'stop_loss' : 'take_profit';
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
    if (!tradeGuard.shouldNotify(notifyKey)) {
      logger.debug('Duplicate position_closed event ignored', { notifyKey });
      return;
    }

    const positions = riskManager.getOpenPositions();
    const match = positions.find((p) => p.symbol.includes(evt.symbol.replace('USDT', '')));
    if (!match) return;

    const currentPrice = dashboard.getRealtime().getLatestTicker('BTCUSDT')?.lastPrice ?? 0;
    riskManager.closePosition(match.symbol, 0);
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
      0,
      'manual_close',
    );

    logger.info('POSITION CLOSED', {
      symbol: match.symbol,
      reason: 'manual_close',
    });
    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `👤 Position manually closed on ${match.symbol}`,
      match.symbol,
    );
    telegram.positionClosed(match.symbol, match.side, 0, 'manual_close');
  });

  rt.on('liquidation', (evt: { symbol: string; filledAmount?: number }) => {
    const notifyKey = `liquidation:${evt.symbol}`;
    if (!tradeGuard.shouldNotify(notifyKey)) {
      logger.debug('Duplicate liquidation event ignored', { notifyKey });
      return;
    }

    const match = riskManager
      .getOpenPositions()
      .find((p) => p.symbol.includes((evt.symbol || '').replace('USDT', '')));
    if (!match) return;

    const currentPrice = dashboard.getRealtime().getLatestTicker('BTCUSDT')?.lastPrice ?? 0;
    riskManager.closePosition(match.symbol, 0);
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
      0,
      'liquidation',
    );

    logger.error('LIQUIDATION DETECTED', {
      symbol: match.symbol,
      filledAmount: evt.filledAmount,
    });
    ReasoningFeed.getInstance().push(
      'EXECUTION',
      `💀 LIQUIDATION: ${match.symbol} — ${evt.filledAmount} BTC liquidated`,
      match.symbol,
    );
    telegram.error('LIQUIDATION', `${match.symbol} — ${evt.filledAmount} BTC liquidated`);
  });

  // --- Startup connection & leverage sequence ---------------------------------
  // Resilient by design: a transient/unreachable Bybit (geo-blocked demo API,
  // network outage, rate-limit) must NEVER crash the process. The dashboard
  // stays up and a background loop retries the connection until Bybit is reachable.
  let stopped = false;
  let connectRetry: ReturnType<typeof setInterval> | null = null;
  const startupLog: string[] = [];
  startupLog.push(`API key: ${config.bybit.apiKey ? '✓ loaded' : '✗ MISSING'}`);
  startupLog.push(`API secret: ${config.bybit.apiSecret ? '✓ loaded' : '✗ MISSING'}`);
  logger.info('Startup check — credentials', {
    hasKey: !!config.bybit.apiKey,
    hasSecret: !!config.bybit.apiSecret,
  });

  async function runStartupConnect(): Promise<boolean> {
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

      const leverageResult = await connector.init('BTC/USDT');
      if (!leverageResult.ok) {
        logger.warn('Leverage init failed — retrying in background', {
          message: leverageResult.message,
        });
        return false;
      }
      startupLog.push(`✓ ${leverageResult.message}`);

      // Auto-cancel any stale resting orders from a previous session before trading.
      try {
        const cancelled = await riskManager.autoCancelStaleOrders('BTC/USDT:USDT');
        if (cancelled > 0) {
          startupLog.push(`✓ Cancelled ${cancelled} stale order(s)`);
          logger.info('Startup: stale orders cancelled', { count: cancelled });
        }
      } catch (err) {
        logger.warn('Startup stale-order cancellation skipped', {
          error: (err as Error).message,
        });
      }

      // Reconcile any positions left open on the exchange from a previous session
      // so the bot does not open a duplicate for a symbol it already holds.
      try {
        const openPositions = await connector.fetchOpenPositions('BTC/USDT:USDT');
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
            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());
            logger.info('Startup position sync complete', { count: synced });
          }
        }
      } catch (err) {
        logger.warn('Startup position sync skipped', { error: (err as Error).message });
      }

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
    ReasoningFeed.getInstance().push('SYSTEM', `✅ Bot ready — all checks passed`, 'BTC/USDT:USDT');
    logger.info('Startup complete — bot ready', { checks: startupLog });
  } else {
    dashboard.markReconnecting();
    ReasoningFeed.getInstance().push(
      'SYSTEM',
      `🔄 Bybit unreachable — dashboard running, retrying connection in background`,
      'BTC/USDT:USDT',
    );
    logger.warn('Startup incomplete — bot will keep retrying connection in background');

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
          'BTC/USDT:USDT',
        );
        logger.info('Reconnected — bot ready');
      }
    }, 30_000);
  }

  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  async function pollCycle(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      // Do not trade while the realtime feed is disconnected — placing orders
      // with stale/missing market data during an outage is unsafe. The WebSocket
      // layer reconnects automatically, after which trading resumes.
      if (!rt.isConnected()) {
        logger.warn('Realtime feed disconnected — skipping trade cycle', {
          mode: config.bybit.demo ? 'DEMO' : 'LIVE',
        });
        return;
      }

      const sanitizedData = await marketData.fetchAndSanitize();

      if (sanitizedData.manipulationReport) {
        dashboard.pushManipulationReport(sanitizedData.manipulationReport);
      }

      if (sanitizedData.manipulationReport && !sanitizedData.manipulationReport.pass) {
        logger.warn('Manipulation risk too high, skipping strategy evaluation', {
          riskScore: sanitizedData.manipulationReport.combinedRiskScore,
        });
        return;
      }

      const voteResult = await engine.evaluate(sanitizedData);
      dashboard.pushAuditRecord(voteResult.auditRecord);
      dashboard.setStrategyPerformances(engine.getStrategyPerformances());
      dashboard.setTradeResults(engine.getTradeResults());

      if (voteResult.signal) {
        // Hard gate: never trade unless the 13-confirmation SMC/TA engine
        // agrees with the consensus direction. It only emits a signal when
        // >= 11 of 13 confirmations align AND confidence >= 0.85, so its
        // absence or disagreement blocks the trade entirely.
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
          return;
        }

        lastContributingStrategies = (voteResult.signal.metadata.contributing as string[]) || [];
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

        const riskResult = await riskManager.evaluate(voteResult.signal, entryPrice, {
          spreadPercent,
        });

        if (riskResult.approved && riskResult.approvedSignal) {
          lastTradeTimestamp = Date.now();

          logger.info('Trade signal fully approved — executing order', {
            symbol: 'BTC/USDT:USDT',
            type: riskResult.approvedSignal.type,
            size: riskResult.approvedSignal.positionSize,
            price: entryPrice,
          });

          const fillReport = await executor.execute(riskResult.approvedSignal);

          if (fillReport.status === 'filled' || fillReport.status === 'partial') {
            ReasoningFeed.getInstance().push(
              'EXECUTION',
              `✅ ${riskResult.approvedSignal.type} order filled: ${fillReport.filledAmount} BTC at $${fillReport.avgFillPrice} (${fillReport.status})`,
              'BTC/USDT:USDT',
            );

            const tradeRecord: TradeRecord = {
              symbol: 'BTC/USDT:USDT',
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

            await executor.placeProtectiveOrders(
              riskResult.approvedSignal,
              fillReport.filledAmount,
            );

            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());

            logger.info('POSITION OPENED', {
              symbol: tradeRecord.symbol,
              side: tradeRecord.side,
              entryPrice: tradeRecord.entryPrice,
              positionSize: tradeRecord.positionSize,
              stopLoss: tradeRecord.stopLoss,
              takeProfit: tradeRecord.takeProfit,
              orderId: fillReport.chunks[0]?.orderId,
            });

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
            ReasoningFeed.getInstance().push(
              'EXECUTION',
              `❌ Order failed: ${fillReport.status} — ${fillReport.error || 'unknown error'}`,
              'BTC/USDT:USDT',
            );
            logger.error('Order execution failed', {
              status: fillReport.status,
              error: fillReport.error,
            });
          }
        } else {
          logger.warn('Signal rejected by risk manager', { reason: riskResult.reason });
          if (riskResult.reason && /daily loss limit/i.test(riskResult.reason)) {
            telegram.dailyLossLimitHit(riskManager.getDailyPnl());
          }
        }
      } else {
        logger.info('No consensus signal this cycle');
      }

      if (
        tradingConfig.demo &&
        tradingConfig.demoTrainingTradeTimeoutMs > 0 &&
        Date.now() - lastTradeTimestamp > tradingConfig.demoTrainingTradeTimeoutMs
      ) {
        lastTradeTimestamp = Date.now();
        const trainingSize = tradingConfig.demoTrainingTradeSize;
        const trainingSide = Math.random() > 0.5 ? 'BUY' : 'SELL';
        logger.info('Placing demo training trade', {
          side: trainingSide,
          size: trainingSize,
        });
        ReasoningFeed.getInstance().push(
          'EXECUTION',
          `🎓 DEMO TRAINING: Placing ${trainingSide} ${trainingSize} BTC (no signal for ${(tradingConfig.demoTrainingTradeTimeoutMs / 60000).toFixed(0)} min)`,
          'BTC/USDT:USDT',
        );
        try {
          await executor.manualMarketOrder('BTC/USDT:USDT', trainingSide, trainingSize);
        } catch {
          logger.warn('Demo training trade failed (non-critical)');
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('Poll cycle error', { error: msg });
      ReasoningFeed.getInstance().push('SYSTEM', `⚠️ Cycle error: ${msg}`, 'BTC/USDT:USDT');
    } finally {
      polling = false;
      if (!stopped) pollTimer = setTimeout(pollCycle, 5_000);
    }
  }

  pollTimer = setTimeout(pollCycle, 1000);

  const staleCheckInterval = setInterval(
    async () => {
      if (stopped) return;
      try {
        await riskManager.autoCancelStaleOrders('BTC/USDT:USDT');
      } catch {
        /* non-critical */
      }
    },
    5 * 60 * 1000,
  );

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    stopped = true;
    logger.info(`Shutdown initiated (${signal})`, { mode: config.bybit.demo ? 'DEMO' : 'LIVE' });
    if (pollTimer) clearTimeout(pollTimer);
    if (connectRetry) clearInterval(connectRetry);
    clearInterval(staleCheckInterval);
    try {
      dashboard.stop();
    } catch (err) {
      logger.warn('Error during dashboard shutdown', { error: (err as Error).message });
    }
    // Best-effort: cancel any open resting orders so a restart does not leave
    // orphaned orders. Within-session positions are left to the exchange and
    // reconciled on the next startup via position sync.
    try {
      await riskManager.autoCancelStaleOrders('BTC/USDT:USDT');
    } catch {
      /* non-critical */
    }
    await new Promise((r) => setTimeout(r, 100));
    logger.info('Bot stopped cleanly');
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // Crash-safety: log fatal errors and exit with a non-zero code so the platform
  // (e.g. Railway restartPolicy: ON_CRASH) restarts the process. Continuing in
  // an unknown state is riskier than a clean restart for a trading bot.
  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception — exiting for restart', {
      error: (err as Error).message,
      stack: (err as Error).stack,
    });
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection — exiting for restart', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    process.exit(1);
  });
}

main().catch((err) => {
  logger.error('Fatal error', { error: (err as Error).message });
  process.exit(1);
});
