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

  /** Adds or replaces events in the calendar (dedupes by time+title). */
  addEvents(events: NewsEvent[]): void {
    for (const e of events) {
      const exists = this.events.some((x) => x.time === e.time && x.title === e.title);
      if (!exists) this.events.push(e);
    }
    this.save();
  }

  /** Removes events older than `olderThanMs` (housekeeping). */
  prune(olderThanMs = 7 * 24 * 60 * 60 * 1000): void {
    const cutoff = Date.now() - olderThanMs;
    this.events = this.events.filter((e) => new Date(e.time).getTime() >= cutoff);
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
}
