import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  bybit: {
    apiKey: string;
    apiSecret: string;
    testnet: boolean;
    demo: boolean;
  };
}

export function loadConfig(): AppConfig {
  return {
    bybit: {
      apiKey: process.env.BYBIT_API_KEY ?? '',
      apiSecret: process.env.BYBIT_API_SECRET ?? '',
      testnet: process.env.USE_TESTNET !== 'false' && process.env.USE_DEMO !== 'true',
      demo: process.env.USE_DEMO === 'true',
    },
  };
}
