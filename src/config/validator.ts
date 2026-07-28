import { type AppConfig, loadConfig } from './index';
import { type RiskConfig, defaultRiskConfig } from '../risk/types';
import { logger } from '../utils';

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateConfig(config: AppConfig, riskConfig: RiskConfig): ValidationResult {
  const errors: string[] = [];

  if (!config.bybit.apiKey) {
    errors.push('BYBIT_API_KEY is not set');
  }

  if (!config.bybit.apiSecret) {
    errors.push('BYBIT_API_SECRET is not set');
  }

  if (!config.bybit.demo) {
    if (riskConfig.defaultStopLossPercent < 0.005) {
      errors.push(
        `LIVE MODE: defaultStopLossPercent must be at least 0.5% (got ${riskConfig.defaultStopLossPercent * 100}%)`,
      );
    }

    if (riskConfig.defaultStopLossPercent > 0.05) {
      errors.push(
        `LIVE MODE: defaultStopLossPercent exceeds 5% (got ${riskConfig.defaultStopLossPercent * 100}%)`,
      );
    }

    if (riskConfig.maxRiskPerTrade <= 0 || riskConfig.maxRiskPerTrade > 0.05) {
      errors.push(
        `LIVE MODE: maxRiskPerTrade must be > 0% and at most 5% (got ${riskConfig.maxRiskPerTrade * 100}%)`,
      );
    }

    if (riskConfig.maxDailyLoss <= 0 || riskConfig.maxDailyLoss > 0.05) {
      errors.push(
        `LIVE MODE: maxDailyLoss must be > 0% and at most 5% (got ${riskConfig.maxDailyLoss * 100}%)`,
      );
    }

    if (riskConfig.maxOpenPositions < 1 || riskConfig.maxOpenPositions > 4) {
      errors.push(
        `LIVE MODE: maxOpenPositions must be between 1 and 4 (got ${riskConfig.maxOpenPositions})`,
      );
    }

    if (riskConfig.minConfidence < 0.8) {
      errors.push(
        `LIVE MODE: minConfidence must be at least 80% (got ${riskConfig.minConfidence * 100}%)`,
      );
    }
  }

  if (config.bybit.leverage > 10) {
    errors.push(`SAFETY: leverage must never exceed 10x (got ${config.bybit.leverage}x)`);
  }

  return { valid: errors.length === 0, errors };
}

export function validateAndExitOnFailure(config?: AppConfig, riskConfig?: RiskConfig): void {
  const cfg = config ?? loadConfig();
  const rc = riskConfig ?? defaultRiskConfig;

  const result = validateConfig(cfg, rc);

  if (!result.valid) {
    logger.error('Configuration validation failed');
    for (const err of result.errors) {
      logger.error(`  - ${err}`);
    }
    if (!cfg.bybit.demo) {
      logger.error('Refusing to start in LIVE mode with invalid configuration');
      process.exit(1);
    } else {
      logger.warn('Running in demo mode — continuing despite configuration warnings');
    }
  } else {
    logger.info('Configuration validation passed');
  }
}
