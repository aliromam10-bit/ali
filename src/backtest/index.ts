import { StrategyEngine } from '../strategy/engine';
import { type RawCandle, type SanitizedData } from '../data/types';
import { type TradingConfig } from '../config/trading';
import { logger } from '../utils';
import { computeStopLossPrice, computeTakeProfitPrice } from '../risk';

const BACKTEST_FEE_RATE = 0.00055;
const BACKTEST_WARMUP = 30;
import {
  type BacktestConfig,
  type BacktestTrade,
  type BacktestResult,
  type StrategySuite,
} from './types';
import { computeMetrics, computeEquityCurve } from './metrics';

export class BacktestEngine {
  private readonly config: BacktestConfig;

  constructor(config: BacktestConfig) {
    this.config = config;
  }

  async run(candles: RawCandle[], strategySuites: StrategySuite[]): Promise<BacktestResult[]> {
    const filtered = this.filterCandles(candles);
    if (filtered.length < 50) {
      throw new Error('need at least 50 candles for backtest');
    }

    const results: BacktestResult[] = [];
    for (const suite of strategySuites) {
      logger.info('Running backtest', {
        suite: suite.name,
        candles: filtered.length,
        symbol: this.config.symbol,
      });
      const result = await this.runSingle(filtered, suite);
      results.push(result);
    }
    return results;
  }

  private async runSingle(candles: RawCandle[], suite: StrategySuite): Promise<BacktestResult> {
    const btTradingConfig: TradingConfig = this.config.tradingConfig ?? {
      strategyWeights: [],
      consensusThreshold: 0.6,
      manipulationSafetyThreshold: 30,
      demo: true,
      demoTrainingTradeTimeoutMs: 0,
      demoTrainingTradeSize: 0,
      adaptiveWeightsEnabled: false,
      multiTimeframe: {
        enabled: false,
        lowerTimeframe: '15m',
        middleTimeframe: '1h',
        higherTimeframe: '4h',
      },
      manipulation: {
        spoofingThreshold: 5,
        washTradeThreshold: 4,
        volumeSpikeMultiplier: 3,
        lowLiquidityDepthThreshold: 2,
        maxSpreadPercent: 0.1,
        pumpDumpVolumeMultiplier: 5,
        pumpDumpPricePercent: 0.03,
        stopHuntingWickPercent: 0.015,
        fundingRateSpikeThreshold: 0.001,
        crossExchangeDivergencePercent: 0.005,
        referenceExchange: 'binance',
      },
    };
    const engine = new StrategyEngine(this.config.symbol, suite.strategies, btTradingConfig);

    let balance = this.config.initialCapital;
    const trades: BacktestTrade[] = [];
    let openTrade: {
      side: 'BUY' | 'SELL';
      entryPrice: number;
      entryTime: number;
      positionSize: number;
      stopLoss: number;
      takeProfit: number;
    } | null = null;

    const warmup = BACKTEST_WARMUP;

    for (let i = warmup; i < candles.length; i++) {
      const currentCandle = candles[i];
      const data = this.buildSanitizedData(candles, i);

      if (openTrade) {
        const exit = this.checkExit(openTrade, currentCandle);
        if (exit) {
          const entryCost = openTrade.positionSize * openTrade.entryPrice;
          const exitCost = openTrade.positionSize * exit.price;
          const rawPnl =
            (exit.price - openTrade.entryPrice) *
            openTrade.positionSize *
            (openTrade.side === 'BUY' ? 1 : -1);
          const fees = (entryCost + exitCost) * BACKTEST_FEE_RATE;
          balance += rawPnl - fees;

          trades.push({
            entryTimestamp: openTrade.entryTime,
            exitTimestamp: currentCandle.timestamp,
            side: openTrade.side,
            entryPrice: openTrade.entryPrice,
            exitPrice: exit.price,
            positionSize: openTrade.positionSize,
            pnl: rawPnl - fees,
            pnlPercent:
              openTrade.entryPrice > 0
                ? (rawPnl - fees) / (openTrade.positionSize * openTrade.entryPrice)
                : 0,
            exitReason: exit.reason,
          });

          openTrade = null;
        }
        continue;
      }

      let voteResult;
      try {
        voteResult = await engine.evaluate(data);
      } catch (e) {
        logger.warn('Backtest candle evaluate error', { candle: i, error: (e as Error).message });
        continue;
      }
      if (!voteResult.signal || voteResult.signal.type === 'HOLD') continue;

      const entryPrice = currentCandle.close;
      const stopLoss = computeStopLossPrice(
        voteResult.signal.type,
        entryPrice,
        this.config.riskConfig.defaultStopLossPercent,
      );
      const takeProfit = computeTakeProfitPrice(voteResult.signal.type, entryPrice, stopLoss);
      const riskAmount = balance * this.config.riskConfig.maxRiskPerTrade;
      const priceDistance = Math.abs(entryPrice - stopLoss);
      const rawSize = priceDistance > 0 ? riskAmount / priceDistance : 0;
      const maxSizeByBalance = balance / entryPrice;
      const positionSize = Math.min(rawSize, maxSizeByBalance);

      if (positionSize <= 0) continue;

      openTrade = {
        side: voteResult.signal.type,
        entryPrice,
        entryTime: currentCandle.timestamp,
        positionSize,
        stopLoss,
        takeProfit,
      };
    }

    if (openTrade) {
      const last = candles[candles.length - 1];
      const entryCost = openTrade.positionSize * openTrade.entryPrice;
      const exitCost = openTrade.positionSize * last.close;
      const rawPnl =
        (last.close - openTrade.entryPrice) *
        openTrade.positionSize *
        (openTrade.side === 'BUY' ? 1 : -1);
      const fees = (entryCost + exitCost) * BACKTEST_FEE_RATE;
      balance += rawPnl - fees;

      trades.push({
        entryTimestamp: openTrade.entryTime,
        exitTimestamp: last.timestamp,
        side: openTrade.side,
        entryPrice: openTrade.entryPrice,
        exitPrice: last.close,
        positionSize: openTrade.positionSize,
        pnl: rawPnl - fees,
        pnlPercent:
          openTrade.entryPrice > 0
            ? (rawPnl - fees) / (openTrade.positionSize * openTrade.entryPrice)
            : 0,
        exitReason: 'end',
      });
    }

    const timestamps = candles.slice(warmup).map((c) => c.timestamp);
    const equityCurve = computeEquityCurve(trades, this.config.initialCapital, timestamps);
    const metrics = computeMetrics(trades, equityCurve, this.config.initialCapital);

    logger.info('Backtest complete', {
      suite: suite.name,
      return: metrics.totalReturnPercent,
      sharpe: metrics.sharpeRatio,
      trades: metrics.totalTrades,
      winRate: metrics.winRate,
    });

    return { config: this.config, metrics, trades, equityCurve, strategyConfig: suite.name };
  }

  private filterCandles(candles: RawCandle[]): RawCandle[] {
    let filtered = candles.slice();
    if (this.config.startDate)
      filtered = filtered.filter((c) => c.timestamp >= this.config.startDate!);
    if (this.config.endDate) filtered = filtered.filter((c) => c.timestamp <= this.config.endDate!);
    return filtered.sort((a, b) => a.timestamp - b.timestamp);
  }

  private buildSanitizedData(candles: RawCandle[], upTo: number): SanitizedData {
    return { candles: candles.slice(0, upTo + 1), trades: [], orderBook: null, flags: [] };
  }

  private checkExit(
    trade: { side: 'BUY' | 'SELL'; stopLoss: number; takeProfit: number },
    candle: RawCandle,
  ): { price: number; reason: BacktestTrade['exitReason'] } | null {
    if (trade.side === 'BUY') {
      if (candle.low <= trade.stopLoss) return { price: trade.stopLoss, reason: 'stop_loss' };
      if (candle.high >= trade.takeProfit)
        return { price: trade.takeProfit, reason: 'take_profit' };
    } else {
      if (candle.high >= trade.stopLoss) return { price: trade.stopLoss, reason: 'stop_loss' };
      if (candle.low <= trade.takeProfit) return { price: trade.takeProfit, reason: 'take_profit' };
    }
    return null;
  }
}
