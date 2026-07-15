import path from 'path';

/**
 * Root directory for all persisted state (settings, strategy learning history,
 * trade history, logs). Defaults to `logs/` for backward compatibility but can
 * be redirected with the `DATA_DIR` env var — useful when mounting a Railway
 * volume so state survives redeploys.
 */
export function getDataDir(): string {
  return path.resolve(process.env.DATA_DIR ?? 'logs');
}
