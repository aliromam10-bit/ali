export interface BybitEnvConfig {
  demo: boolean;
  restUrl: string;
  publicWsUrl: string;
  privateWsUrl: string;
  wsFallbackUrl: string;
}

const SETTLE_COIN = (process.env.SETTLE_COIN ?? 'USDT').toLowerCase();
const FALLBACK_PATH = `/contract/${SETTLE_COIN}/public/v3`;

export function getEnvConfig(): BybitEnvConfig {
  const demo = process.env.USE_DEMO === 'true';
  if (demo) {
    return {
      demo: true,
      restUrl: 'https://api-demo.bybit.com',
      publicWsUrl: 'wss://stream.bybit.com/v5/public/linear',
      privateWsUrl: 'wss://stream-demo.bybit.com/v5/private',
      wsFallbackUrl: `wss://stream.bybit.com${FALLBACK_PATH}`,
    };
  }
  return {
    demo: false,
    restUrl: 'https://api.bybit.com',
    publicWsUrl: 'wss://stream.bybit.com/v5/public/linear',
    privateWsUrl: 'wss://stream.bybit.com/v5/private',
    wsFallbackUrl: `wss://stream.bybit.com${FALLBACK_PATH}`,
  };
}
