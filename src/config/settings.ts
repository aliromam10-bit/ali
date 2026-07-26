import fs from 'fs';
import path from 'path';
import { logger } from '../utils';
import { getDataDir } from '../persistence/paths';

export interface AppSettings {
  /** Percentage of total account balance the bot is allowed to trade with (1–100). */
  capitalAllocationPercent: number;
}

const DEFAULT_SETTINGS: AppSettings = { capitalAllocationPercent: 100 };

const SETTINGS_DIR = getDataDir();
const SETTINGS_FILE = path.join(SETTINGS_DIR, 'settings.json');

/** Reads persisted app settings, falling back to defaults if absent/corrupt. */
export function loadSettings(): AppSettings {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = fs.readFileSync(SETTINGS_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      const pct = Number(parsed.capitalAllocationPercent);
      return {
        capitalAllocationPercent:
          Number.isFinite(pct) && pct >= 1 && pct <= 100
            ? pct
            : DEFAULT_SETTINGS.capitalAllocationPercent,
      };
    }
  } catch (err) {
    logger.warn('Failed to load settings, using defaults', { error: (err as Error).message });
  }
  return { ...DEFAULT_SETTINGS };
}

/** Persists app settings to disk so they survive restarts. Best-effort. */
export function saveSettings(settings: AppSettings): void {
  try {
    if (!fs.existsSync(SETTINGS_DIR)) fs.mkdirSync(SETTINGS_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  } catch (err) {
    logger.warn('Failed to save settings', { error: (err as Error).message });
  }
}
