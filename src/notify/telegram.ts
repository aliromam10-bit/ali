import { logger } from '../utils';

/**
 * Lightweight Telegram notifier. Sends alert messages to a chat via the
 * Bot API. All failures are swallowed (logged) so that alert delivery never
 * crashes the trading loop.
 */
export class TelegramNotifier {
  private readonly botToken: string;
  private readonly chatId: string;
  private readonly enabled: boolean;

  constructor(botToken: string, chatId: string) {
    this.botToken = botToken;
    this.chatId = chatId;
    this.enabled = Boolean(botToken && chatId);
  }

  static fromEnv(botToken: string, chatId: string): TelegramNotifier {
    return new TelegramNotifier(botToken, chatId);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  async send(message: string): Promise<void> {
    if (!this.enabled) return;
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text: message, parse_mode: 'HTML' }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        logger.warn('Telegram send failed', { status: res.status, text });
      }
    } catch (err) {
      logger.warn('Telegram send error', { error: (err as Error).message });
    }
  }

  /** Escape characters that break Telegram HTML parsing. */
  private static esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  alert(title: string, lines: string[]): void {
    void this.send(
      `<b>${TelegramNotifier.esc(title)}</b>\n${lines.map((l) => TelegramNotifier.esc(l)).join('\n')}`,
    );
  }

  positionOpened(
    symbol: string,
    side: string,
    size: number,
    entry: number,
    sl: number,
    tp: number,
    conf: number,
  ): void {
    this.alert('🟢 POSITION OPENED', [
      `${symbol} ${side}`,
      `Size: ${size.toFixed(6)} BTC @ $${entry.toFixed(2)}`,
      `SL: $${sl.toFixed(2)} | TP: $${tp.toFixed(2)}`,
      `Confidence: ${(conf * 100).toFixed(0)}%`,
    ]);
  }

  positionClosed(symbol: string, side: string, pnl: number, reason: string): void {
    const emoji = pnl >= 0 ? '✅' : '🔴';
    this.alert(`${emoji} POSITION CLOSED`, [
      `${symbol} ${side}`,
      `Realized PnL: $${pnl.toFixed(2)}`,
      `Reason: ${reason}`,
    ]);
  }

  signalBlocked(reason: string): void {
    this.alert('⏸ TRADE BLOCKED', [reason]);
  }

  dailyLossLimitHit(dailyLoss: number): void {
    this.alert('🛑 DAILY LOSS LIMIT HIT', [
      `Daily loss: $${dailyLoss.toFixed(2)}`,
      'Trading halted for the rest of the day.',
    ]);
  }

  error(context: string, message: string): void {
    this.alert('⚠️ ERROR', [`${context}: ${message}`]);
  }
}
