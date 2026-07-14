export interface StrategyWeight {
  name: string;
  weight: number;
}

export const TREND_STRATEGIES = [
  'ema_crossover',
  'macd_crossover',
  'adx_trend',
  'atr_breakout',
  'multi_timeframe',
  'roc_momentum',
];
export const MEAN_REVERSION_STRATEGIES = [
  'rsi_mean_reversion',
  'bollinger_reversion',
  'vwap_reversion',
  'stochastic_momentum',
];
export const VOLATILITY_STRATEGIES = ['volatility_contraction'];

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
  };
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
    crossExchangeDivergencePercent: number;
    referenceExchange: string;
  };
}

export const defaultTradingConfig: TradingConfig = {
  strategyWeights: [
    { name: 'ema_crossover', weight: 1.0 },
    { name: 'macd_crossover', weight: 1.0 },
    { name: 'adx_trend', weight: 0.8 },
    { name: 'rsi_mean_reversion', weight: 0.9 },
    { name: 'stochastic_momentum', weight: 0.8 },
    { name: 'roc_momentum', weight: 0.6 },
    { name: 'bollinger_reversion', weight: 0.9 },
    { name: 'vwap_reversion', weight: 0.7 },
    { name: 'atr_breakout', weight: 0.8 },
    { name: 'volatility_contraction', weight: 0.6 },
    { name: 'obv_confirmation', weight: 0.7 },
    { name: 'volume_breakout', weight: 0.8 },
    { name: 'multi_timeframe', weight: 0.9 },
  ],
  consensusThreshold: 0.6,
  manipulationSafetyThreshold: 200,
  demo: true,
  demoTrainingTradeTimeoutMs: 1_800_000,
  demoTrainingTradeSize: 0.001,
  adaptiveWeightsEnabled: true,
  multiTimeframe: {
    enabled: true,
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
