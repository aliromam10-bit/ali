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
    { name: 'ema_crossover', weight: 1.2 },
    { name: 'macd_crossover', weight: 1.0 },
    { name: 'rsi_mean_reversion', weight: 1.2 },
    { name: 'stochastic_momentum', weight: 0.8 },
    { name: 'roc_momentum', weight: 0.6 },
    { name: 'bollinger_reversion', weight: 1.1 },
    { name: 'vwap_reversion', weight: 0.7 },
    { name: 'atr_breakout', weight: 1.1 },
    { name: 'volume_breakout', weight: 0.8 },
    { name: 'multi_timeframe', weight: 1.3 },
    { name: 'confirmation_engine', weight: 1.0 },
    { name: 'candle_pattern', weight: 1.0 },
    { name: 'chart_pattern', weight: 1.0 },
    { name: 'range_breakout', weight: 0.8 },
    { name: 'zscore_reversion', weight: 0.7 },
    { name: 'order_flow', weight: 0.7 },
    { name: 'liquidity_sweep', weight: 0.8 },
    { name: 'market_structure', weight: 0.7 },
    { name: 'supertrend', weight: 1.2 },
    { name: 'hma_crossover', weight: 1.1 },
    { name: 'keltner_breakout', weight: 1.0 },
    { name: 'donchian_breakout', weight: 1.1 },
    { name: 'triple_confirmation', weight: 1.3 },
    { name: 'pivot_reversal', weight: 0.9 },
    { name: 'volume_momentum', weight: 1.0 },
    { name: 'adaptive_volatility', weight: 0.9 },
    { name: 'rsi_divergence', weight: 1.0 },
    { name: 'ema_confluence', weight: 1.2 },
  ],
  // Consensus threshold = required share of the *whole* strategy committee
  // (HOLD votes included) in one direction before a signal fires. 0.30 keeps
  // demo trading active for learning while blocking lone/weak-directional votes.
  consensusThreshold: 0.3,
  manipulationSafetyThreshold: 250,
  demo: true,
  demoTrainingTradeTimeoutMs: 1_800_000,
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
