import { logger } from '../utils';
import { type WhaleTransaction, type WhaleWalletConfig, TOKEN_ADDRESS_MAP } from './types';
import { KNOWN_EXCHANGE_DEPOSIT_WALLETS } from './wallets';

const ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY ?? '';
// Etherscan V1 API is deprecated (returns NOTOK "switch to Etherscan API V2").
// V2 requires a chainid param and lives under /v2/api.
const ETHERSCAN_BASE = 'https://api.etherscan.io/v2/api';
const ETHERSCAN_CHAIN_ID = 1;

interface EtherscanTx {
  hash: string;
  from: string;
  to: string;
  value: string;
  timeStamp: string;
  tokenSymbol: string;
  tokenDecimal: string;
  contractAddress: string;
}

interface EtherscanResponse {
  status: string;
  message: string;
  result: EtherscanTx[];
}

function isExchangeWallet(address: string): string | null {
  const entry = KNOWN_EXCHANGE_DEPOSIT_WALLETS.find(
    (w) => w.address.toLowerCase() === address.toLowerCase(),
  );
  return entry ? entry.label : null;
}

const PRICE_ESTIMATES: Record<string, number> = {
  ETH: 1900,
  LINK: 8.5,
  ONDO: 0.4,
};

function estimateUsdValue(amount: number, token: string): number {
  return amount * (PRICE_ESTIMATES[token] ?? 0);
}

export async function fetchWhaleTransactions(
  wallet: WhaleWalletConfig,
  lookbackHours = 24,
): Promise<WhaleTransaction[]> {
  if (!ETHERSCAN_API_KEY) {
    logger.warn('ETHERSCAN_API_KEY not set — on-chain whale tracking disabled');
    return [];
  }

  const results: WhaleTransaction[] = [];

  for (const token of wallet.trackedTokens) {
    const tokenInfo = TOKEN_ADDRESS_MAP[token];
    if (!tokenInfo) {
      logger.debug('No token address mapping', { token });
      continue;
    }

    try {
      const url = `${ETHERSCAN_BASE}?chainid=${ETHERSCAN_CHAIN_ID}&module=account&action=tokentx&contractaddress=${tokenInfo.address}&address=${wallet.address}&startblock=0&endblock=99999999&sort=desc&apikey=${ETHERSCAN_API_KEY}`;

      const response = await fetch(url);
      if (!response.ok) {
        logger.warn('Etherscan API error', { status: response.status, wallet: wallet.label });
        continue;
      }

      const json = (await response.json()) as EtherscanResponse;
      if (json.status !== '1') {
        logger.debug('Etherscan no tx', { wallet: wallet.label, token, message: json.message });
        continue;
      }

      const txs = (json.result ?? []).slice(0, 10);
      const cutoff = Date.now() - lookbackHours * 3600_000;

      for (const tx of txs) {
        const txTime = parseInt(tx.timeStamp) * 1000;
        if (txTime < cutoff) break;

        const rawAmount = parseFloat(tx.value) / Math.pow(10, tokenInfo.decimals);
        const usdValue = estimateUsdValue(rawAmount, token);

        if (usdValue < 100_000) continue;

        results.push({
          txHash: tx.hash,
          from: tx.from,
          to: tx.to,
          token,
          amount: rawAmount,
          usdValue,
          timestamp: txTime,
        });

        logger.info('ON-CHAIN: whale tx detected', {
          label: wallet.label,
          token,
          tokenAmount: rawAmount.toFixed(4),
          usdValue: usdValue.toFixed(0),
          from: isExchangeWallet(tx.from) ? `Exchange(${isExchangeWallet(tx.from)})` : shorten(tx.from),
          to: isExchangeWallet(tx.to) ? `Exchange(${isExchangeWallet(tx.to)})` : shorten(tx.to),
          txHash: shorten(tx.hash),
        });
      }
    } catch (err) {
      logger.warn('Etherscan fetch failed', {
        wallet: wallet.label,
        error: (err as Error).message,
        token,
      });
    }
  }

  return results;
}

function shorten(s: string): string {
  return s.length > 12 ? `${s.slice(0, 6)}...${s.slice(-4)}` : s;
}
