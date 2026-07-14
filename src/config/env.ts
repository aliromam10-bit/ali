export interface BybitEnvConfig {
  demo: boolean;
  restUrl: string;
  publicWsUrl: string;
  privateWsUrl: string;
  wsFallbackUrl: string;
}

export function getEnvConfig(): BybitEnvConfig {
  const demo = process.env.USE_DEMO !== 'false';
  if (demo) {
    return {
      demo: true,
      restUrl: 'https://api-demo.bybit.com',
      publicWsUrl: 'wss://stream.bybit.com/v5/public/linear',
      privateWsUrl: 'wss://stream-demo.bybit.com/v5/private',
      wsFallbackUrl: 'wss://stream.bybit.com/contract/usdt/public/v3',
    };
  }
  return {
    demo: false,
    restUrl: 'https://api.bybit.com',
    publicWsUrl: 'wss://stream.bybit.com/v5/public/linear',
    privateWsUrl: 'wss://stream.bybit.com/v5/private',
    wsFallbackUrl: 'wss://stream.bybit.com/contract/usdt/public/v3',
  };
}
