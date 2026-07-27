export interface WhaleWalletConfig {
  address: string;
  label: string;
  chain: 'ethereum';
  trackedTokens: string[];
}

export interface WhaleTransaction {
  txHash: string;
  from: string;
  to: string;
  token: string;
  amount: number;
  usdValue: number;
  timestamp: number;
}

export interface OnChainSnapshot {
  symbol: string;
  timestamp: number;
  whaleTxs: WhaleTransaction[];
  exchangeFlow: ExchangeFlowMetrics | null;
}

export interface ExchangeFlowMetrics {
  symbol: string;
  totalVolume24h: number;
  exchangeVolumeChange24h: number;
  timestamp: number;
}

export interface OnChainAssessment {
  symbol: string;
  timestamp: number;
  riskScore: number;
  pass: boolean;
  reasons: string[];
}

export const ONCHAIN_CACHE_TTL_MS = 60_000;

export const SYMBOL_TO_COINGECKO_ID: Record<string, string> = {
  'ETH/USDC:USDC': 'ethereum',
  'SOL/USDC:USDC': 'solana',
  'DOGE/USDC:USDC': 'dogecoin',
  'SUI/USDC:USDC': 'sui',
  'LINK/USDC:USDC': 'chainlink',
  'AVAX/USDC:USDC': 'avalanche-2',
  'ONDO/USDC:USDC': 'ondo-finance',
  'WIF/USDC:USDC': 'dogwifcoin',
  'BONK/USDC:USDC': 'bonk',
  'FLOKI/USDC:USDC': 'floki',
  'XAU/USDC:USDC': 'tether-gold',
  'XAG/USDC:USDC': 'silver-tokenized-stock',
  'ACE/USDC:USDC': 'endurance',
};

export const TOKEN_ADDRESS_MAP: Record<string, { chain: 'ethereum'; address: string; decimals: number }> = {
  ETH: { chain: 'ethereum', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 },
  LINK: { chain: 'ethereum', address: '0x514910771AF9Ca656af840dff83E8264EcF986CA', decimals: 18 },
  ONDO: { chain: 'ethereum', address: '0xfAbA6f8e4a5E8Ab82F62fe7C39859FA577269BE3', decimals: 18 },
};
