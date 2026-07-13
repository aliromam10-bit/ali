import dotenv from 'dotenv';
import { logger } from './utils';
import { ReasoningFeed } from './reasoning/feed';
import { loadConfig } from './config';
import { validateAndExitOnFailure } from './config/validator';
import { defaultRiskConfig, type TradeRecord } from './risk/types';
import { defaultTradingConfig, type TradingConfig } from './config/trading';
import { BybitConnector } from './exchange';
import { MarketDataModule } from './data';
import { StrategyEngine } from './strategy/engine';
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
import { RiskManager } from './risk';
import { OrderExecutor } from './execution';
import { DashboardServer } from './dashboard';

dotenv.config();

async function main() {
  const config = loadConfig();
  const tradingConfig: TradingConfig = { ...defaultTradingConfig, demo: config.bybit.demo };

  validateAndExitOnFailure(config, defaultRiskConfig);

  const riskConfig = { ...defaultRiskConfig, leverage: config.bybit.leverage };

  logger.info('AlphaPulse starting...', {
    demo: config.bybit.demo,
    leverage: config.bybit.leverage,
    nodeEnv: process.env.NODE_ENV ?? 'development',
    strategies: tradingConfig.strategyWeights.length,
    consensusThreshold: tradingConfig.consensusThreshold,
  });

  const connector = new BybitConnector(config);
  const marketData = new MarketDataModule('BTC/USDT:USDT', connector, tradingConfig);
  const riskManager = new RiskManager(connector, riskConfig);
  const executor = new OrderExecutor(connector);
  const dashboard = new DashboardServer(connector, riskManager, executor, 3000);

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
  ];

  const engine = new StrategyEngine('BTC/USDT:USDT', strategies, tradingConfig);

  ReasoningFeed.getInstance().push(
    'SYSTEM',
    `🚀 AlphaPulse starting — mode: ${config.bybit.demo ? 'DEMO' : 'LIVE'}, ${strategies.length} strategies, threshold ${(tradingConfig.consensusThreshold * 100).toFixed(0)}%`,
  );

  dashboard.setMarketDataModule(marketData);
  dashboard.setStrategyEngine(engine);
  dashboard.start();

  // --- Startup connection & leverage sequence ---
  const startupLog: string[] = [];
  startupLog.push(`API key: ${config.bybit.apiKey ? `✓ loaded (${config.bybit.apiKey.slice(0, 2)}...${config.bybit.apiKey.slice(-4)})` : '✗ MISSING'}`);
  startupLog.push(`API secret: ${config.bybit.apiSecret ? '✓ loaded' : '✗ MISSING'}`);
  logger.info('Startup check — credentials', { hasKey: !!config.bybit.apiKey, hasSecret: !!config.bybit.apiSecret });

  const conn = await connector.testConnection();
  if (conn.ok) {
    conn.message.split('\n').forEach(l => startupLog.push(l));
    logger.info('Connection OK', { details: conn.message });
  } else {
    startupLog.push(`✗ ${conn.message}`);
    logger.error('Connection failed', { message: conn.message });
    ReasoningFeed.getInstance().push('SYSTEM', `❌ ${conn.message}`, 'BTC/USDT:USDT');
  }

  const leverageResult = await connector.init('BTC/USDT');
  if (leverageResult.ok) {
    startupLog.push(`✓ ${leverageResult.message}`);
  } else {
    startupLog.push(`✗ ${leverageResult.message}`);
  }

  if (conn.ok && leverageResult.ok) {
    dashboard.markConnected();
    ReasoningFeed.getInstance().push('SYSTEM', `✅ Bot ready — all checks passed`, 'BTC/USDT:USDT');
    logger.info('Startup complete — bot ready', { checks: startupLog });
  } else if (!conn.ok) {
    ReasoningFeed.getInstance().push(
      'SYSTEM',
      `❌ Cannot connect to Bybit — verify API key/secret and permissions in .env, then restart`,
      'BTC/USDT:USDT',
    );
    logger.error('Bot cannot start — connection failed');
  }

  const pollInterval = setInterval(async () => {
    try {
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

      if (voteResult.signal) {
        dashboard.pushSignal(voteResult.signal);

        const entryPrice = sanitizedData.candles[sanitizedData.candles.length - 1]?.close ?? 0;
        const riskResult = await riskManager.evaluate(voteResult.signal, entryPrice);

        if (riskResult.approved && riskResult.approvedSignal) {
          logger.info('Trade signal fully approved — executing order', {
            symbol: 'BTC/USDT:USDT',
            type: riskResult.approvedSignal.type,
            size: riskResult.approvedSignal.positionSize,
            price: entryPrice,
          });

          // === CRITICAL FIX: Actually execute the approved signal ===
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

            dashboard.setOpenPositions(riskManager.getOpenPositions());
            dashboard.setDailyPnl(riskManager.getDailyPnl());

            logger.info('Position opened', { tradeRecord });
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
        }
      } else {
        logger.info('No consensus signal this cycle');
      }
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('Poll cycle error', { error: msg });
      ReasoningFeed.getInstance().push('SYSTEM', `⚠️ Cycle error: ${msg}`, 'BTC/USDT:USDT');
    }
  }, 15_000);

  process.on('SIGINT', () => {
    clearInterval(pollInterval);
    dashboard.stop();
    logger.info('Bot stopped');
    process.exit(0);
  });
}

main().catch((err) => {
  logger.error('Fatal error', { error: (err as Error).message });
  process.exit(1);
});
