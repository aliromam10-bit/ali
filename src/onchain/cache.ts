import { ONCHAIN_CACHE_TTL_MS } from './types';

export class TtlCache<V> {
  private store = new Map<string, { value: V; ts: number }>();
  private ttl: number;

  constructor(ttlMs: number = ONCHAIN_CACHE_TTL_MS) {
    this.ttl = ttlMs;
  }

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.ts > this.ttl) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V): void {
    this.store.set(key, { value, ts: Date.now() });
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  clear(): void {
    this.store.clear();
  }

  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now - entry.ts > this.ttl) this.store.delete(key);
    }
  }
}
