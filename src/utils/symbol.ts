/**
 * Shared symbol-format utilities.
 *
 * The bot talks to Bybit in several different symbol spellings:
 *   - Canonical perpetual form:  BTC/USDT:USDT   (used internally everywhere)
 *   - Bare Bybit form:           BTCUSDT         (used by public WS topics)
 *   - Bybit contract form:       BTCUSDT         (used by ccxt orders / v5 API)
 *
 * Centralising the conversions here guarantees every module uses exactly the
 * same mapping, eliminating the divergent ad-hoc `.replace()` logic that used
 * to live in index.ts, exchange, data/detectors and portfolio.
 */

export const QUOTE = 'USDT';
export const SETTLE = ':USDT';

/** Returns true when `raw` is already in canonical perpetual form (BTC/USDT:USDT). */
export function isCanonicalSymbol(raw: string): boolean {
  return /^[A-Z0-9]+\/USDT:USDT$/.test(raw);
}

/** Extracts the base asset (e.g. "BTC") from any supported symbol spelling. */
export function baseFromSymbol(raw: string): string {
  const bare = raw.replace(/[:/]/g, '');
  return bare.endsWith(QUOTE) ? bare.slice(0, -QUOTE.length) : bare;
}

/**
 * Normalises any supported symbol spelling to the canonical perpetual form
 * (BTC/USDT:USDT). Handles bare Bybit (BTCUSDT), contract (BTCUSDT) and
 * partially-qualified inputs (BTC, BTC/USDT).
 */
export function toCanonicalSymbol(raw: string): string {
  if (!raw) return '';
  if (isCanonicalSymbol(raw)) return raw;

  const base = baseFromSymbol(raw);
  return `${base}/${QUOTE}${SETTLE}`;
}

/** Converts a canonical symbol to the bare Bybit contract form (BTCUSDT). */
export function toBybitSymbol(raw: string): string {
  return raw.replace('/', '').replace(/:\w+$/, '');
}

/** Ensures a canonical perpetual suffix when only the base or bare form is given. */
export function toPerpSymbol(raw: string): string {
  return raw.includes(':') ? raw : `${toBybitSymbol(raw)}${SETTLE}`;
}
