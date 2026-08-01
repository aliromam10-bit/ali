import { BybitConnector } from '../exchange';
import { loadConfig } from '../config';
import { defaultTradingConfig } from '../config/trading';
import { BacktestRunner } from '../alphapulse/backtest-runner';
import { type BacktestConfig } from '../alphapulse/types';
import { type RawCandle, type SanitizedData } from '../data/types';
import { type IStrategy } from '../strategy/types';
import {
  EmaCrossoverStrategy,
  MacdCrossoverStrategy,
  RsiMeanReversionStrategy,
  StochasticMomentumStrategy,
  RocMomentumStrategy,
  BollingerReversionStrategy,
  VwapReversionStrategy,
  AtrBreakoutStrategy,
  VolumeBreakoutStrategy,
  MultiTimeframeConfirmationStrategy,
  CandlePatternStrategy,
  ChartPatternStrategy,
} from '../strategy';
import { ConfirmationStrategy } from '../strategy/confirmations';
import { libraryStrategies } from '../strategy/library';

function toRaw(rows: number[][]): RawCandle[] {
  return rows.map((r) => ({
    open: r[1],
    high: r[2],
    low: r[3],
    close: r[4],
    volume: r[5],
    timestamp: r[0],
  }));
}

function sanitized(candles: RawCandle[]): SanitizedData {
  return { trades: [], orderBook: null, candles, flags: [] };
}

const backtestCfg: BacktestConfig = {
  initialCapital: 1000,
  stopLossPercent: 1.5,
  takeProfitPercent: 3,
  feeRate: 0.00055,
  minTrades: 5,
  minConfidence: 0.8,
  maxBarsOpen: 48,
};

async function main() {
  const symbol = process.argv[2] ?? 'BTC/USDT:USDT';
  const timeframe = process.argv[3] ?? '15m';
  const limit = Number(process.argv[4] ?? '1500');
  const config = loadConfig();
  const connector = new BybitConnector(config);
  const rows = await connector.fetchOHLCV(symbol, timeframe, limit);
  const candles = toRaw(rows);
  console.log(`Candles: ${candles.length} (${symbol} ${timeframe})`);

  const strategies: IStrategy[] = [
    new EmaCrossoverStrategy(),
    new MacdCrossoverStrategy(),
    new RsiMeanReversionStrategy(),
    new StochasticMomentumStrategy(),
    new RocMomentumStrategy(),
    new BollingerReversionStrategy(),
    new VwapReversionStrategy(),
    new AtrBreakoutStrategy(),
    new VolumeBreakoutStrategy(),
    new MultiTimeframeConfirmationStrategy(connector, defaultTradingConfig),
    new ConfirmationStrategy(),
    new CandlePatternStrategy(),
    new ChartPatternStrategy(),
    ...libraryStrategies,
  ];

  const runner = new BacktestRunner();
  const rows2: string[][] = [['strategy', 'votes_B', 'votes_S', 'votes_HOLD', 'no_signal', 'pct_signal', 'max_conf', 'pct_conf>=0.8', 'bt_trades', 'bt_pnl']];

  for (const s of strategies) {
    let b = 0,
      s2 = 0,
      h = 0,
      n = 0;
    let maxConf = 0;
    let over8 = 0;
    const warmup = 60;
    for (let i = warmup; i < candles.length; i += 2) {
      const sig = await Promise.resolve(s.evaluate(symbol, sanitized(candles.slice(0, i + 1))));
      if (!sig) {
        n++;
        continue;
      }
      if (sig.confidence > maxConf) maxConf = sig.confidence;
      if (sig.confidence >= 0.8) over8++;
      if (sig.type === 'BUY') b++;
      else if (sig.type === 'SELL') s2++;
      else h++;
    }
    const total = b + s2 + h + n;
    const pctSignal = total > 0 ? ((b + s2) / total) * 100 : 0;
    const pctOver8 = total > 0 ? (over8 / total) * 100 : 0;

    let bt: Awaited<ReturnType<typeof runner.run>> | null = null;
    try {
      bt = await runner.run(s, candles, symbol, backtestCfg, s.name, 1);
    } catch (e) {
      bt = null;
    }
    rows2.push([
      s.name,
      String(b),
      String(s2),
      String(h),
      String(n),
      pctSignal.toFixed(1),
      maxConf.toFixed(2),
      pctOver8.toFixed(1),
      bt ? String(bt.trades) : 'ERR',
      bt ? bt.returns.reduce((a, c) => a + c, 0).toFixed(1) : '-',
    ]);
  }

  const w = rows2[0].map((_, ci) => Math.max(...rows2.map((r) => r[ci].length)));
  for (const r of rows2) {
    console.log(r.map((c, ci) => c.padEnd(w[ci])).join('  '));
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('crashed', e);
  process.exit(1);
});
