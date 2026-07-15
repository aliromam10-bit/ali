import fs from 'fs';
import path from 'path';
import { logger } from '../utils';
import { type TradeResult } from '../strategy/types';
import { getDataDir } from './paths';

const FILE = path.join(getDataDir(), 'trades.log.jsonl');

/** Appends a closed trade to the append-only history file (best-effort). */
export function appendTrade(result: TradeResult): void {
  try {
    const dir = path.dirname(FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(FILE, JSON.stringify(result) + '\n');
  } catch (err) {
    logger.warn('Failed to persist trade history', { error: (err as Error).message });
  }
}

/** Loads the most recent `limit` trades from the history file. */
export function loadTrades(limit = 200): TradeResult[] {
  try {
    if (!fs.existsSync(FILE)) return [];
    const lines = fs.readFileSync(FILE, 'utf8').trim().split('\n').filter(Boolean);
    const all = lines.map((l) => JSON.parse(l) as TradeResult);
    return all.slice(-limit);
  } catch (err) {
    logger.warn('Failed to load trade history', { error: (err as Error).message });
    return [];
  }
}
