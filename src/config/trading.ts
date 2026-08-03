export interface StrategyWeight {
  name: string;
  weight: number;
}

export const TREND_STRATEGIES = [
  'macd_crossover',
  'chart_pattern',
  'hma_crossover',
  'ema_confluence',
];
export const MEAN_REVERSION_STRATEGIES = [
  'rsi_mean_reversion',
  'bollinger_reversion',
  'stochastic_momentum',
  'zscore_reversion',
];
export const VOLATILITY_STRATEGIES: string[] = [];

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
    { name: 'bollinger_reversion', weight: 2.0 },
    { name: 'chart_pattern', weight: 1.9 },
    { name: 'macd_crossover', weight: 1.8 },
    { name: 'hma_crossover', weight: 1.7 },
    { name: 'stochastic_momentum', weight: 1.6 },
    { name: 'rsi_mean_reversion', weight: 1.3 },
    { name: 'zscore_reversion', weight: 1.2 },
    { name: 'ema_confluence', weight: 1.1 },
  ],
  // Consensus threshold = required share of the *whole* strategy committee
  // (HOLD votes included) in one direction before a signal fires. The committee
  // now contains only backtest-verified winners. Lowered to 0.10 so genuine
  // multi-strategy alignment (e.g. ETH ~0.125 sell consensus) crosses the bar
  // and actually executes instead of being starved by a too-high cutoff.
  consensusThreshold: 0.10,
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
