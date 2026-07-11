# Crypto Trading Bot

A modular, multi-strategy crypto trading bot for Bybit with real-time manipulation detection, risk management, and a live dashboard.

## Project Structure

```
src/
├── exchange/       Bybit connector (ccxt) with retry + rate-limiting
├── data/           Market data fetcher + manipulation filter
├── strategy/       Pluggable strategies + voting engine
├── risk/           Position sizing, SL/TP, daily loss limits
├── execution/      Order placement, chunking, fill verification, kill-switch
├── backtest/       Historical replay with performance metrics
├── dashboard/      Express + WebSocket live dashboard
├── utils/          Winston logger with file output + sanitization
├── config/         Env loader + live-mode validator
└── index.ts        Entry point
```

## Setup

### Prerequisites

- Node.js >= 18
- npm

### Install

```bash
npm install
npm run build
```

### Environment Variables

Copy `.env.example` to `.env` and fill in your credentials:

| Variable | Required | Default | Description |
|---|---|---|---|
| `BYBIT_API_KEY` | Yes | — | Bybit API key |
| `BYBIT_API_SECRET` | Yes | — | Bybit API secret |
| `USE_TESTNET` | No | `true` | Set to `false` for live trading |
| `LOG_LEVEL` | No | `info` | Winston log level (`debug`, `info`, `warn`, `error`) |

### Testnet vs Live Mode

- **Testnet** (default): Set `USE_TESTNET=true` or leave unset. Use Bybit testnet credentials.
- **Live mode**: Set `USE_TESTNET=false`. The config validator will refuse to start unless conservative risk limits are configured:
  - `defaultStopLossPercent` between 0.5% and 5%
  - `maxRiskPerTrade` between 0.01% and 2%
  - `maxDailyLoss` between 0.1% and 10%
  - `maxOpenPositions` >= 1
  - `minConfidence` >= 0.2

## Running

```bash
npm run dev      # development (ts-node)
npm run build    # compile TypeScript
npm start        # run compiled JS
```

## Logs

All logs are written to `logs/combined.log` and `logs/error.log` (rotated at 10MB). API keys and secrets are automatically redacted from log output. Structured log events:

- `trade` — position open/close with P&L
- `signal` — generated trade signal with confidence
- `risk_rejection` — signal rejected by risk manager
- `manipulation` — spoofing, wash trading, volume spike, or low liquidity detected

## Dashboard

Start the bot with the dashboard server enabled, then open `http://localhost:3000`:

- Real-time balance, positions, and daily P&L
- Recent strategy signals
- Kill-switch button to cancel all orders and halt trading

## Backtesting

```typescript
const engine = new BacktestEngine({
  symbol: 'BTC/USDT',
  initialCapital: 1000,
  riskConfig: defaultRiskConfig,
});

const results = await engine.run(candles, [
  { name: 'Fast EMA + RSI', strategies: [ema, rsi] },
  { name: 'Conservative', strategies: [emaSlow, breakout] },
]);
```

Metrics computed: win rate, max drawdown, Sharpe ratio, total return, number of trades, profit factor.

## Strategies

| Strategy | Signal | Parameters |
|---|---|---|
| EMA Crossover | Short EMA crosses above/below long EMA | Periods: 9/21 (configurable) |
| RSI Mean-Reversion | RSI exits oversold (<30) or overbought (>70) | Period: 14, thresholds: 30/70 |
| Volume Breakout | Price breaks support/resistance with volume >1.5x avg | Lookback: 20, vol multiplier: 1.5x |

At least 2 of 3 strategies must agree before a signal is emitted. Signals are suppressed if the manipulation filter detects high-severity spoofing or wash trading.
