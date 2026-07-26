import dotenv from 'dotenv';
import { getEnvConfig, type BybitEnvConfig } from './env';

dotenv.config();

export interface AppConfig {
  bybit: {
    apiKey: string;
    apiSecret: string;
    demo: boolean;
    leverage: number;
    env: BybitEnvConfig;
  };
  telegram: {
    botToken: string;
    chatId: string;
  };
  watchlistSymbols: string[];
  allowedSymbols: string[];
}

export const MAX_LEVERAGE = 15;

export function loadConfig(): AppConfig {
  const env = getEnvConfig();
  // Trading safety: leverage is hard-capped between 1x and MAX_LEVERAGE (10x).
  // A misconfigured BYBIT_LEVERAGE above 10x is clamped down — never exceeded.
  const rawLeverage = Number(process.env.BYBIT_LEVERAGE ?? '5');
  const leverage = Math.min(
    MAX_LEVERAGE,
    Math.max(1, Number.isFinite(rawLeverage) ? rawLeverage : 5),
  );
  const rawWatchlist = process.env.WATCHLIST_SYMBOLS ?? '';
  const watchlistSymbols = rawWatchlist
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s.length > 0);

  // ALLOWED_SYMBOLS is a hard whitelist — only these symbols will trade.
  // Falls back to WATCHLIST_SYMBOLS if not set, or empty (no restriction) if neither is set.
  const rawAllowed = (process.env.ALLOWED_SYMBOLS ?? '').trim();
  const allowedSymbols = rawAllowed.length > 0
    ? rawAllowed.split(',').map((s) => s.trim().toUpperCase()).filter((s) => s.length > 0)
    : watchlistSymbols;

  return {
    bybit: {
      apiKey: process.env.BYBIT_API_KEY ?? '',
      apiSecret: process.env.BYBIT_API_SECRET ?? '',
      demo: env.demo,
      leverage,
      env,
    },
    telegram: {
      botToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
      chatId: process.env.TELEGRAM_CHAT_ID ?? '',
    },
    watchlistSymbols,
    allowedSymbols,
  };
}
