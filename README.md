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
| `USE_DEMO` | No | `true` | Set to `false` for live trading |
| `LOG_LEVEL` | No | `info` | Winston log level (`debug`, `info`, `warn`, `error`) |

### Demo vs Live Mode

- **Demo** (default): Set `USE_DEMO=true` or leave unset. Use Bybit Demo Trading API credentials.
- **Live mode**: Set `USE_DEMO=false`. The config validator will refuse to start unless conservative risk limits are configured:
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

## Production Deployment (Railway)

The bot is production-ready for [Railway](https://railway.app):

- **Auto-restart on crash** via `restartPolicyType: ON_CRASH` (see `railway.json`).
- **Health checks** via `GET /health` (returns `{ status: "ok", ... }`).
- **WebSocket auto-reconnect** with exponential backoff + fallback URL.
- **Graceful shutdown** on `SIGINT`/`SIGTERM` (cancels stale orders, stops the dashboard).
- **Safe internet-disconnection handling** — the trade loop pauses while the realtime feed is down and resumes automatically on reconnect.
- **No duplicate orders after restart** — stale resting orders are cancelled and open exchange positions are reconciled into the risk manager on startup.
- **Persistence** — settings, strategy learning history, and trade history are written to disk and survive process restarts.

### Deploy steps

1. Push the repo to GitHub and create a new Railway project from the repo.
2. Add the required environment variables in the Railway dashboard (or copy `.env.example` → `.env` locally; Railway injects them directly, no `.env` file needed):
   - `BYBIT_API_KEY`, `BYBIT_API_SECRET`
   - `USE_DEMO=true` (demo) or `false` (live)
   - `BYBIT_LEVERAGE` (capped at 5x)
3. Railway auto-detects the Node project, runs `npm run build`, and starts with `npm start` (the `PORT` env var is injected automatically — the dashboard listens on it).
4. The `/health` endpoint is used by Railway's healthcheck.

### Persisting state across redeploys

Railway's filesystem is reset on each new deploy, but **persists across process restarts**. To keep settings / learning history / trade history across redeploys, mount a Railway **volume** at the data directory. Set `DATA_DIR` (default `logs`) to the mounted path, e.g. a volume mounted at `/app/data` with `DATA_DIR=/app/data`.

All persistent files (relative to `DATA_DIR`):

| File | Contents |
|---|---|
| `settings.json` | Capital-allocation setting |
| `alphapulse/registry.json` | Strategy version history + scores |
| `alphapulse/evolution.log.jsonl` | Strategy evolution audit log |
| `trades.log.jsonl` | Closed-trade history |
| `combined.log`, `error.log` | Rotated application logs |

### Live trading

Set `USE_DEMO=false`. The config validator will refuse to start in live mode unless conservative risk limits are configured (see *Demo vs Live Mode* above). Review your API key permissions (trade, not withdraw) before going live.

