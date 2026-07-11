import dotenv from 'dotenv';
import { logger } from './utils';
import { ReasoningFeed } from './reasoning/feed';
import { loadConfig } from './config';
import { validateAndExitOnFailure } from './config/validator';
import { defaultRiskConfig } from './risk/types';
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
  const tradingConfig: TradingConfig = defaultTradingConfig;

  validateAndExitOnFailure(config, defaultRiskConfig);

  logger.info('AlphaPulse starting...', {
    testnet: config.bybit.testnet,
    nodeEnv: process.env.NODE_ENV ?? 'development',
    strategies: tradingConfig.strategyWeights.length,
    consensusThreshold: tradingConfig.consensusThreshold,
  });

  const connector = new BybitConnector(config);
  const marketData = new MarketDataModule('BTC/USDT', connector, tradingConfig);
  const riskManager = new RiskManager(connector, defaultRiskConfig);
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

  const engine = new StrategyEngine('BTC/USDT', strategies, tradingConfig);

  ReasoningFeed.getInstance().push(
    'SYSTEM',
    `🚀 AlphaPulse started — mode: ${config.bybit.testnet ? 'TESTNET' : 'LIVE'}, ${strategies.length} strategies loaded, threshold ${(tradingConfig.consensusThreshold * 100).toFixed(0)}%`,
  );

  dashboard.setMarketDataModule(marketData);
  dashboard.setStrategyEngine(engine);
  dashboard.start();
  dashboard.markConnected();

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

        const riskResult = await riskManager.evaluate(
          voteResult.signal,
          sanitizedData.candles[sanitizedData.candles.length - 1]?.close ?? 0,
        );

        if (riskResult.approved && riskResult.approvedSignal) {
          logger.info('Trade signal fully approved', {
            symbol: 'BTC/USDT',
            type: riskResult.approvedSignal.type,
            size: riskResult.approvedSignal.positionSize,
          });
        } else {
          logger.warn('Signal rejected by risk manager', { reason: riskResult.reason });
        }
      }
    } catch (err) {
      const msg = (err as Error).message;
      logger.error('Poll cycle error', { error: msg });
      ReasoningFeed.getInstance().push('SYSTEM', `⚠️ Cycle error: ${msg}`, 'BTC/USDT');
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
