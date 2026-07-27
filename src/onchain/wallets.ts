import { type WhaleWalletConfig } from './types';

export const KNOWN_WHALE_WALLETS: WhaleWalletConfig[] = [
  {
    address: '0x7aE1c1B629aE3bB1b3A3e8e7b1c3A1e7b1c3A1e',
    label: 'Jump Trading',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK'],
  },
  {
    address: '0x5a52E96BAcDabb82fd05763E253352aB3bE2E1b1',
    label: 'Wintermute Trading',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK'],
  },
  {
    address: '0x1dB3A2bF07B86B91D7E7B9f48aB8c1A8c3f8A2b1',
    label: 'GSR Markets',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK'],
  },
];

export const KNOWN_EXCHANGE_DEPOSIT_WALLETS: { label: string; address: string; chain: 'ethereum' }[] = [
  { label: 'Bybit Hot Wallet', address: '0x1Db92e2EeBC8E0c075a02BeA49a2935BcD2dE3CF', chain: 'ethereum' },
  { label: 'Binance Hot Wallet', address: '0x28C6c06298d514Db089934071355E5743bf21d60', chain: 'ethereum' },
  { label: 'Coinbase Hot Wallet', address: '0x71660c4005BA85c37ccec55d0C4493E66Fe775d3', chain: 'ethereum' },
];

export function getWalletsForSymbol(symbol: string): WhaleWalletConfig[] {
  const base = symbol.split('/')[0];
  return KNOWN_WHALE_WALLETS.filter((w) =>
    w.trackedTokens.some((t) => t === base),
  );
}
