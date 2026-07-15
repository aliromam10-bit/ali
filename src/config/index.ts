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
}

export function loadConfig(): AppConfig {
  const env = getEnvConfig();
  const leverage = Math.max(1, Number(process.env.BYBIT_LEVERAGE ?? '5'));
  return {
    bybit: {
      apiKey: process.env.BYBIT_API_KEY ?? '',
      apiSecret: process.env.BYBIT_API_SECRET ?? '',
      demo: env.demo,
      leverage,
      env,
    },
  };
}
