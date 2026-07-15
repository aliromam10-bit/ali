import { logger } from '../utils';
import { ReasoningFeed } from '../reasoning/feed';

export interface HealthStatus {
  ok: boolean;
  uptime: number;
  startTime: number;
  memoryMB: number;
  cpuPercent: number;
  components: Record<string, { ok: boolean; lastCheck: number; error?: string }>;
  lastError: string | null;
  errorCount: number;
}

export class HealthCheck {
  private components = new Map<string, { ok: boolean; lastCheck: number; error?: string }>();
  private startTime = Date.now();
  private lastError: string | null = null;
  private errorCount = 0;
  private feed: ReasoningFeed;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastCpuUsage = process.cpuUsage();
  private lastCpuTime = Date.now();

  constructor() {
    this.feed = ReasoningFeed.getInstance();
  }

  start(intervalMs = 30_000): void {
    this.timer = setInterval(() => this.tick(), intervalMs);
    logger.info('HealthCheck started', { intervalMs });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  reportOk(component: string): void {
    this.components.set(component, { ok: true, lastCheck: Date.now() });
  }

  reportError(component: string, error: string): void {
    this.components.set(component, { ok: false, lastCheck: Date.now(), error });
    this.lastError = error;
    this.errorCount++;
    logger.error('HealthCheck: component error', { component, error });
  }

  getStatus(): HealthStatus {
    const now = Date.now();
    const cpu = process.cpuUsage();
    const elapsed = now - this.lastCpuTime;
    const cpuDelta = (cpu.user - this.lastCpuUsage.user) / 1000;
    const cpuPercent = elapsed > 0 ? Math.min(100, (cpuDelta / elapsed) * 100) : 0;
    this.lastCpuUsage = cpu;
    this.lastCpuTime = now;

    const allOk = [...this.components.values()].every((c) => c.ok);

    return {
      ok: allOk,
      uptime: now - this.startTime,
      startTime: this.startTime,
      memoryMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      cpuPercent: Math.round(cpuPercent),
      components: Object.fromEntries(this.components),
      lastError: this.lastError,
      errorCount: this.errorCount,
    };
  }

  private tick(): void {
    const status = this.getStatus();
    if (!status.ok) {
      const failed = Object.entries(status.components)
        .filter(([, c]) => !c.ok)
        .map(([name]) => name);
      if (failed.length > 0) {
        this.feed.push('SYSTEM', `⚠️ HealthCheck: ${failed.join(', ')} unhealthy`);
      }
    }
  }
}
