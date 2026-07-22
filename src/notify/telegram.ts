import { logger, QUOTE } from '../utils';

export class TelegramNotifier {
  private readonly botToken: string;
  private readonly chatId: string;
  private readonly enabled: boolean;

  constructor(botToken: string, chatId: string) {
    this.botToken = botToken;
    this.chatId = chatId;
    this.enabled = Boolean(botToken && chatId);
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  async send(message: string): Promise<void> {
    if (!this.enabled) return;
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: this.chatId, text: message, parse_mode: 'HTML' }),
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        logger.warn('Telegram send failed', { status: res.status, text });
      }
    } catch (err) {
      clearTimeout(timeout);
      if ((err as Error).name === 'AbortError') {
        logger.warn('Telegram send timed out after 10s');
      } else {
        logger.warn('Telegram send error', { error: (err as Error).message });
      }
    }
  }

  private static esc(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  alert(title: string, lines: string[]): void {
    void this.send(
      `<b>${TelegramNotifier.esc(title)}</b>\n${lines.map((l) => TelegramNotifier.esc(l)).join('\n')}`,
    );
  }

  botStarted(): void {
    this.alert('🤖 ALPHAPULSE STARTED', [
      'Trading bot is online',
      `Mode: ${process.env.USE_DEMO !== 'false' ? 'DEMO' : 'LIVE'}`,
      `Time: ${new Date().toISOString()}`,
    ]);
  }

  botStopped(): void {
    this.alert('🛑 ALPHAPULSE STOPPED', [
      'Trading bot is shutting down',
      `Time: ${new Date().toISOString()}`,
    ]);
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
      `Size: ${size.toFixed(6)} @ $${entry.toFixed(2)}`,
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

  takeProfit(symbol: string, pnl: number): void {
    this.alert('💰 TAKE PROFIT', [`${symbol} hit TP target`, `PnL: +$${pnl.toFixed(2)}`]);
  }

  stopLoss(symbol: string, pnl: number): void {
    this.alert('🛑 STOP LOSS', [`${symbol} hit SL`, `PnL: ${pnl.toFixed(2)} ${QUOTE}`]);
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

  dailyReport(lines: string[]): void {
    this.alert('📊 DAILY REPORT', lines);
  }

  weeklyReport(lines: string[]): void {
    this.alert('📈 WEEKLY REPORT', lines);
  }

  error(context: string, message: string): void {
    this.alert('⚠️ ERROR', [`${context}: ${message}`]);
  }
}
