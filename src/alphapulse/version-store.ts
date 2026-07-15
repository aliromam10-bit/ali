import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import { logger } from '../utils';
import { type StrategyMeta } from './types';
import { StrategyRegistry } from './registry';
import { getDataDir } from '../persistence/paths';

/**
 * Persists the strategy registry and a full evolution log so every strategy
 * version can be audited and restored. Reads are best-effort (missing files
 * are treated as a fresh start). Writes are asynchronous and serialized through
 * a single promise chain so they never block the event loop (important for
 * long-running 24/7 trading) nor overwrite each other.
 */
export class VersionStore {
  private readonly dir: string;
  private readonly registryPath: string;
  private readonly logPath: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(baseDir = path.resolve(getDataDir(), 'alphapulse')) {
    this.dir = baseDir;
    this.registryPath = path.join(baseDir, 'registry.json');
    this.logPath = path.join(baseDir, 'evolution.log.jsonl');
  }

  load(registry: StrategyRegistry): void {
    try {
      if (!fs.existsSync(this.registryPath)) return;
      const raw = fs.readFileSync(this.registryPath, 'utf8');
      const metas = JSON.parse(raw) as StrategyMeta[];
      registry.load(metas);
      logger.info('AlphaPulse: loaded strategy version history', { count: metas.length });
    } catch (err) {
      logger.warn('AlphaPulse: failed to load version history', { error: (err as Error).message });
    }
  }

  save(registry: StrategyRegistry): Promise<void> {
    const snapshot = JSON.stringify(registry.toJSON(), null, 2);
    this.writeChain = this.writeChain
      .then(async () => {
        try {
          await fsPromises.mkdir(this.dir, { recursive: true });
          await fsPromises.writeFile(this.registryPath, snapshot);
        } catch (err) {
          logger.warn('AlphaPulse: failed to persist registry', {
            error: (err as Error).message,
          });
        }
      })
      .catch(() => undefined);
    return this.writeChain;
  }

  /** Append a single evolution event to the append-only history. */
  recordEvolution(event: {
    timestamp: number;
    type: 'create' | 'mutate' | 'activate' | 'disable' | 'validate';
    name: string;
    version: number;
    parentVersion: number | null;
    lineage: string[];
    reason: string;
  }): Promise<void> {
    const line = JSON.stringify(event) + '\n';
    this.writeChain = this.writeChain
      .then(async () => {
        try {
          await fsPromises.mkdir(this.dir, { recursive: true });
          await fsPromises.appendFile(this.logPath, line);
        } catch (err) {
          logger.warn('AlphaPulse: failed to append evolution event', {
            error: (err as Error).message,
          });
        }
      })
      .catch(() => undefined);
    return this.writeChain;
  }
}
