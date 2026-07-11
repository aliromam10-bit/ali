import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  bybit: {
    apiKey: string;
    apiSecret: string;
    demo: boolean;
  };
}

export function loadConfig(): AppConfig {
  return {
    bybit: {
      apiKey: process.env.BYBIT_API_KEY ?? '',
      apiSecret: process.env.BYBIT_API_SECRET ?? '',
      demo: process.env.USE_DEMO !== 'false',
    },
  };
}
