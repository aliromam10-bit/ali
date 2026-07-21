import winston from 'winston';
import fs from 'fs';
import path from 'path';
import { getDataDir } from '../persistence/paths';

const SENSITIVE_KEYS = new Set(['apiKey', 'apiSecret', 'secret', 'key', 'password', 'token']);

export function sanitize(data: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (SENSITIVE_KEYS.has(key)) {
      result[key] = '[REDACTED]';
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = sanitize(value as Record<string, unknown>);
    } else {
      result[key] = value;
    }
  }
  return result;
}

const logsDir = getDataDir();
// Ensure the log directory exists before winston's file transports open it.
try {
  if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
} catch {
  /* non-fatal: console transport still works */
}

export const logger = winston.createLogger({
  level: process.env.LOG_LEVEL ?? 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json(),
  ),
  defaultMeta: { service: 'crypto-trading-bot' },
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.printf(({ level, message, timestamp, ...meta }) => {
          const safe = sanitize(meta as Record<string, unknown>);
          const metaStr = Object.keys(safe).length > 1 ? ` ${JSON.stringify(safe)}` : '';
          return `${timestamp} [${level}]: ${message}${metaStr}`;
        }),
      ),
    }),
    new winston.transports.File({
      filename: path.join(logsDir, 'error.log'),
      level: 'error',
      maxsize: 10_485_760,
      maxFiles: 5,
    }),
    new winston.transports.File({
      filename: path.join(logsDir, 'combined.log'),
      maxsize: 10_485_760,
      maxFiles: 10,
    }),
  ],
});

export function logTrade(data: {
  event: 'open' | 'close';
  symbol: string;
  side: string;
  entryPrice: number;
  positionSize: number;
  stopLoss?: number;
  takeProfit?: number;
  pnl?: number;
  exitReason?: string;
}): void {
  logger.info('trade', sanitize(data as any));
}

export function logSignal(data: {
  type: string;
  symbol: string;
  confidence: number;
  strategies: string[];
}): void {
  logger.info('signal', sanitize(data as any));
}

export function logRiskRejection(data: {
  reason: string;
  signalType: string;
  symbol: string;
}): void {
  logger.warn('risk_rejection', sanitize(data as any));
}

export {
  computePnl,
  computeVolatility,
  clamp,
  safeToFixed,
  roundToStep,
  roundUpToStep,
  computeVwap,
  kellyFraction,
  pearson,
} from './helpers';
export {
  toCanonicalSymbol,
  toBybitSymbol,
  toPerpSymbol,
  baseFromSymbol,
  isCanonicalSymbol,
  QUOTE,
  SETTLE,
} from './symbol';

export function logManipulation(data: {
  type: string;
  symbol: string;
  severity: string;
  details: Record<string, unknown>;
}): void {
  logger.warn('manipulation', sanitize(data as any));
}
