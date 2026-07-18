import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';
import fs from 'fs';
import path from 'path';
import { getDataDir } from '../persistence/paths';

export interface NewsEvent {
  /** ISO timestamp of the event (when the news is released). */
  time: string;
  /** Human-readable event name (e.g. "US CPI", "FOMC Rate Decision"). */
  title: string;
  /** Impact classification. */
  impact: 'high' | 'medium' | 'low';
  /** Optional affected symbols (e.g. ['BTC']); empty = market-wide. */
  symbols: string[];
  /** Optional free-form source tag. */
  source?: string;
}

export interface NewsFilterConfig {
  /** Minutes to avoid trading BEFORE a high-impact event. */
  preEventMinutes: number;
  /** Minutes to avoid trading AFTER a high-impact event. */
  postEventMinutes: number;
  /** When false the filter is a no-op (e.g. disable in tests). */
  enabled: boolean;
}

export const defaultNewsFilterConfig: NewsFilterConfig = {
  preEventMinutes: 30,
  postEventMinutes: 15,
  enabled: true,
};

/**
 * Economic-news filter. Blocks new entries within a configurable window around
 * high-impact events so the bot never trades into a low-liquidity/news-driven
 * volatility spike. Events come from:
 *   1) a persisted calendar file (`news-calendar.json` in the data dir), and
 *   2) programmatic additions (e.g. a scheduled provider sync).
 *
 * The filter is PURE with respect to trading safety: it can only ever DENY a
 * new trade around news; it never cancels existing positions or changes risk.
 */
export class NewsFilter {
  private config: NewsFilterConfig;
  private events: NewsEvent[] = [];
  private readonly feed: ReasoningFeed;
  private readonly file: string;

  constructor(config: NewsFilterConfig = defaultNewsFilterConfig) {
    this.config = config;
    this.feed = ReasoningFeed.getInstance();
    this.file = path.join(getDataDir(), 'news-calendar.json');
    this.load();
    this.clean();
  }

  setConfig(config: Partial<NewsFilterConfig>): void {
    this.config = { ...this.config, ...config };
  }

  getConfig(): NewsFilterConfig {
    return { ...this.config };
  }

  /** Loads the persisted calendar (best-effort; missing file is fine). */
  private load(): void {
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as NewsEvent[];
        this.events = Array.isArray(raw) ? raw : [];
      }
    } catch (err) {
      logger.warn('NewsFilter: failed to load calendar', { error: (err as Error).message });
    }
  }

  /** Persists the current calendar to disk. */
  save(): void {
    try {
      const dir = path.dirname(this.file);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.events, null, 2));
    } catch (err) {
      logger.warn('NewsFilter: failed to save calendar', { error: (err as Error).message });
    }
  }

  /** Adds or replaces events in the calendar (dedupes by title + fuzzy time). */
  addEvents(events: NewsEvent[]): void {
    for (const e of events) {
      const eTime = new Date(e.time).getTime();
      if (!Number.isFinite(eTime)) continue;
      const exists = this.events.some((x) => {
        if (x.title !== e.title) return false;
        const xTime = new Date(x.time).getTime();
        return Number.isFinite(xTime) && Math.abs(xTime - eTime) < 60_000;
      });
      if (!exists) this.events.push(e);
    }
    this.save();
  }

  /** Removes events older than `olderThanMs` (housekeeping). */
  prune(olderThanMs = 7 * 24 * 60 * 60 * 1000): void {
    const cutoff = Date.now() - olderThanMs;
    const before = this.events.length;
    this.events = this.events.filter((e) => new Date(e.time).getTime() >= cutoff);
    if (this.events.length !== before) this.save();
  }

  /**
   * Removes events that don't match known built-in titles or have no source
   * (likely test/debug artifacts that polluted the calendar).
   */
  clean(): void {
    const knownTitles = new Set([
      'FOMC Rate Decision',
      'US CPI Inflation Report',
      'US Nonfarm Payrolls',
    ]);
    const before = this.events.length;
    this.events = this.events.filter(
      (e) => knownTitles.has(e.title) || e.source === 'builtin-recurring',
    );
    if (this.events.length !== before) {
      logger.info('NewsFilter: cleaned spurious events', { removed: before - this.events.length });
      this.save();
    }
  }

  /**
   * Returns whether trading should be blocked right now, plus the offending
   * event. `symbol` narrows market-wide vs single-asset events.
   */
  shouldBlock(
    symbol?: string,
    now: number = Date.now(),
  ): { blocked: boolean; reason?: string; event?: NewsEvent } {
    if (!this.config.enabled) return { blocked: false };
    this.prune();
    for (const e of this.events) {
      if (e.impact !== 'high' && e.impact !== 'medium') continue;
      const t = new Date(e.time).getTime();
      if (!Number.isFinite(t)) continue;
      const pre =
        (e.impact === 'high' ? this.config.preEventMinutes : this.config.preEventMinutes / 2) *
        60_000;
      const post =
        (e.impact === 'high' ? this.config.postEventMinutes : this.config.postEventMinutes / 2) *
        60_000;
      const start = t - pre;
      const end = t + post;
      const applies =
        e.symbols.length === 0 || !symbol || e.symbols.some((s) => symbol.includes(s));
      if (applies && now >= start && now <= end) {
        const mins = Math.ceil((end - now) / 60_000);
        return {
          blocked: true,
          reason: `high-impact news "${e.title}" at ${e.time} (avoid window, ~${mins}m left)`,
          event: e,
        };
      }
    }
    return { blocked: false };
  }

  /** Lists upcoming events within the next `withinHours` (for the dashboard). */
  upcoming(withinHours = 24, now: number = Date.now()): NewsEvent[] {
    const horizon = now + withinHours * 60 * 60 * 1000;
    return this.events
      .filter((e) => {
        const t = new Date(e.time).getTime();
        return Number.isFinite(t) && t >= now && t <= horizon;
      })
      .sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
  }

  /**
   * Seeds a built-in recurring macro calendar so the filter is active
   * out-of-the-box even before an external provider sync populates
   * `news-calendar.json`. Covers the major scheduled US events that move crypto
   * (FOMC, CPI, Nonfarm Payrolls) for the next `daysAhead` days. A live news
   * feed should call {@link addEvents} with the authoritative schedule; this is
   * a safe, conservative fallback that only ever DENIES new entries.
   */
  seedRecurringEvents(daysAhead = 60, now: number = Date.now()): void {
    const generated: NewsEvent[] = [];
    const end = now + daysAhead * 24 * 60 * 60 * 1000;

    // FOMC — published 2025/2026 schedule (year-month-day, 14:00 ET = 18:00 UTC).
    const fomcDates = [
      '2025-01-28',
      '2025-03-18',
      '2025-04-29',
      '2025-06-17',
      '2025-07-29',
      '2025-09-16',
      '2025-10-28',
      '2025-12-09',
      '2026-01-27',
      '2026-03-17',
      '2026-04-28',
      '2026-06-16',
      '2026-07-28',
      '2026-09-15',
      '2026-10-27',
      '2026-12-08',
    ];
    for (const d of fomcDates) {
      const t = new Date(`${d}T18:00:00Z`).getTime();
      if (t >= now && t <= end) {
        generated.push({
          time: new Date(t).toISOString(),
          title: 'FOMC Rate Decision',
          impact: 'high',
          symbols: [],
          source: 'builtin-recurring',
        });
      }
    }

    // Monthly CPI (≈12th of the month, 08:30 ET = 12:30 UTC) and Nonfarm
    // Payrolls (first Friday, 08:30 ET = 12:30 UTC) for the window.
    const cursor = new Date(now);
    cursor.setUTCHours(0, 0, 0, 0);
    for (let step = 0; step < daysAhead + 31; step++) {
      const y = cursor.getUTCFullYear();
      const m = cursor.getUTCMonth();
      const day = cursor.getUTCDate();
      const dow = cursor.getUTCDay();

      // CPI: the 12th at 12:30 UTC.
      if (day === 12) {
        const t = new Date(Date.UTC(y, m, 12, 12, 30, 0)).getTime();
        if (t >= now && t <= end) {
          generated.push({
            time: new Date(t).toISOString(),
            title: 'US CPI Inflation Report',
            impact: 'high',
            symbols: [],
            source: 'builtin-recurring',
          });
        }
      }
      // NFP: first Friday (dow === 5) at 12:30 UTC.
      if (day <= 7 && dow === 5) {
        const t = new Date(Date.UTC(y, m, day, 12, 30, 0)).getTime();
        if (t >= now && t <= end) {
          generated.push({
            time: new Date(t).toISOString(),
            title: 'US Nonfarm Payrolls',
            impact: 'high',
            symbols: [],
            source: 'builtin-recurring',
          });
        }
      }
      cursor.setUTCDate(day + 1);
    }

    this.addEvents(generated);
  }
}
