export interface StrategyWeight {
  name: string;
  weight: number;
}

export const TREND_STRATEGIES = [
  'ema_crossover',
  'macd_crossover',
  'atr_breakout',
  'multi_timeframe',
  'roc_momentum',
  'chart_pattern',
  'supertrend',
  'hma_crossover',
  'donchian_breakout',
  'ema_confluence',
  'volume_momentum',
];
export const MEAN_REVERSION_STRATEGIES = [
  'rsi_mean_reversion',
  'bollinger_reversion',
  'vwap_reversion',
  'stochastic_momentum',
  'candle_pattern',
  'zscore_reversion',
  'keltner_breakout',
  'rsi_divergence',
];
export const VOLATILITY_STRATEGIES = [
  'keltner_breakout',
  'adaptive_volatility',
  'triple_confirmation',
];

export interface TradingConfig {
  strategyWeights: StrategyWeight[];
  consensusThreshold: number;
  manipulationSafetyThreshold: number;
  demo: boolean;
  demoTrainingTradeTimeoutMs: number;
  demoTrainingTradeSize: number;
  adaptiveWeightsEnabled: boolean;
  multiTimeframe: {
    enabled: boolean;
    lowerTimeframe: string;
    middleTimeframe: string;
    higherTimeframe: string;
    /** Optional short-term anchors (1m/5m) for scalping-grade confirmation. */
    ultraShortTimeframe: string;
    shortTimeframe: string;
    /** Minimum number of timeframes that must agree for a signal (1..4). */
    minAgreement: number;
  };
  manipulationEnabled: boolean;
  manipulation: {
    spoofingThreshold: number;
    washTradeThreshold: number;
    volumeSpikeMultiplier: number;
    lowLiquidityDepthThreshold: number;
    maxSpreadPercent: number;
    pumpDumpVolumeMultiplier: number;
    pumpDumpPricePercent: number;
    stopHuntingWickPercent: number;
    fundingRateSpikeThreshold: number;
  };
}

export const defaultTradingConfig: TradingConfig = {
  strategyWeights: [
    { name: 'ema_crossover', weight: 0.5 },
    { name: 'macd_crossover', weight: 1.8 },
    { name: 'rsi_mean_reversion', weight: 1.6 },
    { name: 'stochastic_momentum', weight: 1.5 },
    { name: 'roc_momentum', weight: 0.3 },
    { name: 'bollinger_reversion', weight: 0.4 },
    { name: 'vwap_reversion', weight: 0.5 },
    { name: 'atr_breakout', weight: 0.2 },
    { name: 'volume_breakout', weight: 0.4 },
    { name: 'multi_timeframe', weight: 0.5 },
    { name: 'confirmation_engine', weight: 0.1 },
    { name: 'candle_pattern', weight: 0.2 },
    { name: 'chart_pattern', weight: 2.0 },
    { name: 'range_breakout', weight: 0.1 },
    { name: 'zscore_reversion', weight: 1.5 },
    { name: 'order_flow', weight: 0.3 },
    { name: 'liquidity_sweep', weight: 0.1 },
    { name: 'market_structure', weight: 0.2 },
    { name: 'supertrend', weight: 0.3 },
    { name: 'hma_crossover', weight: 1.7 },
    { name: 'keltner_breakout', weight: 0.2 },
    { name: 'donchian_breakout', weight: 0.2 },
    { name: 'triple_confirmation', weight: 0.2 },
    { name: 'pivot_reversal', weight: 0.1 },
    { name: 'volume_momentum', weight: 0.4 },
    { name: 'adaptive_volatility', weight: 0.2 },
    { name: 'rsi_divergence', weight: 0.4 },
    { name: 'ema_confluence', weight: 1.4 },
  ],
  // Consensus threshold = required share of the *whole* strategy committee
  // (HOLD votes included) in one direction before a signal fires. With weights
  // rebalanced toward backtest winners, 0.15 keeps the bot trading on genuine
  // winner alignment while low-weight losers can no longer push consensus.
  consensusThreshold: 0.15,
  manipulationSafetyThreshold: 250,
  demo: true,
  // Demo training trades are disabled (0 = off). They opened a random
  // buy/sell every 30 min, bleeding fees with negative EV and attributing
  // coin-flip outcomes to real strategies — corrupting learned confidence.
  // The bot now trades on genuine signal consensus instead.
  demoTrainingTradeTimeoutMs: 0,
  demoTrainingTradeSize: 0.001,
  adaptiveWeightsEnabled: true,
  multiTimeframe: {
    enabled: true,
    lowerTimeframe: '15m',
    middleTimeframe: '1h',
    higherTimeframe: '4h',
    ultraShortTimeframe: '1m',
    shortTimeframe: '5m',
    minAgreement: 3,
  },
  manipulationEnabled: true,
  manipulation: {
    spoofingThreshold: 10,
    washTradeThreshold: 6,
    volumeSpikeMultiplier: 3,
    lowLiquidityDepthThreshold: 0.1,
    maxSpreadPercent: 0.1,
    pumpDumpVolumeMultiplier: 5,
    pumpDumpPricePercent: 0.03,
    stopHuntingWickPercent: 5,
    fundingRateSpikeThreshold: 0.001,
  },
};
