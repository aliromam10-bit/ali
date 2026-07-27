import { type WhaleWalletConfig } from './types';

export const KNOWN_WHALE_WALLETS: WhaleWalletConfig[] = [
  {
    address: '0xf584f8728b874a6a5c7a8d4d387c9aae9172d621',
    label: 'Jump Trading',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK'],
  },
  {
    address: '0xDBF5E9c5206d0dB70a90108bf936DA60221dC080',
    label: 'Wintermute',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK'],
  },
  {
    address: '0xce84449a8ebec019ac110a4b6662e55d0fd9f228',
    label: 'Wintermute Deposit',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK'],
  },
  {
    address: '0xd8D6fFE342210057BF4DcC31dA28D006f253cEF0',
    label: 'GSR Markets',
    chain: 'ethereum',
    trackedTokens: ['ETH', 'LINK', 'ONDO'],
  },
];

export const KNOWN_EXCHANGE_DEPOSIT_WALLETS: { label: string; address: string; chain: 'ethereum' }[] = [
  { label: 'Bybit Hot Wallet', address: '0xf89d7b9c864f589bbf53a82105107622b35eaa40', chain: 'ethereum' },
  { label: 'Binance Hot Wallet', address: '0x28C6c06298d514Db089934071355E5743bf21d60', chain: 'ethereum' },
  { label: 'Coinbase Hot Wallet', address: '0x71660c4005BA85c37ccec55d0C4493E66Fe775d3', chain: 'ethereum' },
];

export function getWalletsForSymbol(symbol: string): WhaleWalletConfig[] {
  const base = symbol.split('/')[0];
  return KNOWN_WHALE_WALLETS.filter((w) =>
    w.trackedTokens.some((t) => t === base),
  );
}
