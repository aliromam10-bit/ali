/**
 * Shared symbol-format utilities.
 *
 * The bot talks to Bybit in several different symbol spellings:
 *   - Canonical perpetual form:  BTC/USDT:USDT   (used internally everywhere)
 *   - Bare Bybit form:           BTCUSDT         (used by public WS topics)
 *   - Bybit contract form:       BTCUSDT         (used by ccxt orders / v5 API)
 *
 * The settlement/quote coin is configurable via the SETTLE_COIN environment
 * variable (default "USDT"). Setting SETTLE_COIN=USDC makes the bot trade
 * USDC-margin perpetual contracts (e.g. BTC/USDC:USDC) instead of USDT ones.
 * Centralising the conversions here guarantees every module uses exactly the
 * same mapping, eliminating the divergent ad-hoc `.replace()` logic that used
 * to live in index.ts, exchange, data/detectors and portfolio.
 */

const SETTLE_COIN = (process.env.SETTLE_COIN ?? 'USDT').toUpperCase();
export const QUOTE = SETTLE_COIN;
export const SETTLE = `:${SETTLE_COIN}`;

/** Returns true when `raw` is already in canonical perpetual form (BTC/USDT:USDT). */
export function isCanonicalSymbol(raw: string): boolean {
  return new RegExp(`^[A-Z0-9]+/${QUOTE}:${QUOTE}$`).test(raw);
}

/** Extracts the base asset (e.g. "BTC") from any supported symbol spelling. */
export function baseFromSymbol(raw: string): string {
  if (!raw) return '';
  // Canonical perpetual form (BASE/QUOTE:QUOTE) carries the quote coin twice
  // (as the /quote and the :settle suffix) — take everything before the '/'.
  const slashIdx = raw.indexOf('/');
  if (slashIdx > 0) return raw.slice(0, slashIdx);
  const bare = raw.replace(/[:/]/g, '');
  if (bare.endsWith('PERP')) return bare.slice(0, -4);
  if (bare.endsWith(QUOTE)) return bare.slice(0, -QUOTE.length);
  return bare;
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

/**
 * Converts a canonical symbol to the bare Bybit contract id used by public WS
 * topics and the v5 REST API. USDT-margined perps use BASEUSDT ids (BTCUSDT),
 * while USDC-margined perps use BASEPERP ids (BTCPERP).
 */
export function toBybitSymbol(raw: string): string {
  const base = baseFromSymbol(raw);
  return `${base}${SETTLE_COIN === 'USDC' ? 'PERP' : QUOTE}`;
}

/** Ensures a canonical perpetual suffix when only the base or bare form is given. */
export function toPerpSymbol(raw: string): string {
  return raw.includes(':') ? raw : toCanonicalSymbol(raw);
}
