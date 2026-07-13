import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  bybit: {
    apiKey: string;
    apiSecret: string;
    demo: boolean;
    leverage: number;
  };
}

export function loadConfig(): AppConfig {
  const leverage = Math.max(1, Number(process.env.BYBIT_LEVERAGE ?? '1'));
  return {
    bybit: {
      apiKey: process.env.BYBIT_API_KEY ?? '',
      apiSecret: process.env.BYBIT_API_SECRET ?? '',
      demo: process.env.USE_DEMO !== 'false',
      leverage,
    },
  };
}
