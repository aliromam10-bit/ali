# AlphaPulse — Railway Production Deployment Checklist

Verified-ready items for deploying the AlphaPulse trading bot to Railway.
**Do not change trading logic** — this checklist only covers deployment prep.

## Pre-deploy verification (all ✅ in current code)

- [x] **Start script** — `package.json` → `"start": "node dist/index.js"`; Railway `buildCommand: "npm run build"` produces `dist/`.
- [x] **Health check** — `GET /health` returns `200 {status:"ok",...}` (src/dashboard/index.ts). `railway.json` → `healthcheckPath: "/health"`, `healthcheckTimeout: 300`.
- [x] **PORT binding** — `PORT` read from `process.env.PORT` (index.ts + dashboard constructor) and the server now binds explicitly to `0.0.0.0:PORT` for Railway's proxy.
- [x] **Graceful shutdown** — `SIGINT`/`SIGTERM` handlers clear timers, stop the dashboard, cancel stale orders, then `process.exit(0)`.
- [x] **Auto-restart** — `uncaughtException`/`unhandledRejection` → `process.exit(1)`; `railway.json` → `restartPolicyType: "ON_CRASH"`, `restartPolicyMaxRetries: 10`.
- [x] **Persistent state** — `DATA_DIR` flows to settings, AlphaPulse learning history (registry + evolution log), trade history, and logs via `getDataDir()`.
- [x] **Volume compatibility** — set `DATA_DIR` to your mounted volume path (e.g. `/data`); default `./logs` is ephemeral on Railway.

## Required environment variables (Railway → Variables)

| Variable | Required | Notes |
|----------|----------|-------|
| `BYBIT_API_KEY` | ✅ | Trading + read API key. |
| `BYBIT_API_SECRET` | ✅ | API secret. |
| `USE_DEMO` | ✅ | `true` = demo/testnet (recommended first), exactly `false` = LIVE. |
| `BYBIT_LEVERAGE` | optional | 1–5; hard-capped at 5x by code. Defaults to 5. |
| `PORT` | auto | Injected by Railway — do NOT set manually. |
| `LOG_LEVEL` | optional | `error|warn|info|debug` (default `info`). |
| `DATA_DIR` | optional | Set to mounted volume path (e.g. `/data`) for durable state. |
| `NODE_ENV` | optional | Set to `production` if desired. |

In **LIVE** mode the config validator **refuses to start** unless conservative limits hold
(stop-loss ≥ 0.5%, max risk/trade ≤ 1%, max daily loss ≤ 5%, max open positions 1–3,
min confidence ≥ 80%, leverage ≤ 5x).

## Railway project setup

1. **New Project → Deploy from GitHub** → select `aliruman0009-cmd/Alpha-pulse` (branch `main`).
2. **Builder:** NIXPACKS (auto-detected from `package.json`); `buildCommand` and `startCommand` come from `railway.json`.
3. **Variables:** add the required keys above (copy from `.env.example`).
4. **Volume (recommended):** create a Volume, mount at `/data`, and set `DATA_DIR=/data` so
   settings, strategy learning, and trade history survive redeploys.
5. **Healthcheck:** leave as `railway.json` (`/health`, 300s timeout).
6. **Restart policy:** `ON_CRASH`, max 10 retries (already in `railway.json`).
7. **Deploy.** Watch the deploy logs: you should see
   `Dashboard started`, `AlphaPulse initialized`, and (if `USE_DEMO=false` + connection OK)
   `Bot ready — all checks passed`.

## First-run safety (do this before LIVE)

- [ ] Deploy once with `USE_DEMO=true`; confirm `/health` is green, dashboard loads, no crash-loop.
- [ ] Let it run 24–48h in demo; confirm no false SELL signals and funding-rate cache behaves.
- [ ] Review `README.md` risk section; confirm conservative limits are set for live.
- [ ] Flip `USE_DEMO=false` only after the demo run is clean and you accept live-trading risk.
- [ ] Simulate a restart (redeploy) and confirm open positions are reconciled via startup position sync
      (no duplicate orders).

## Post-deploy monitoring

- [ ] `/health` stays `200`; `wsConnected` reflects realtime feed state (auto-reconnects).
- [ ] `combined.log` / `error.log` under `DATA_DIR` for audit trail.
- [ ] `DATA_DIR/alphapulse/registry.json` + `evolution.log.jsonl` persist learning history.
- [ ] `DATA_DIR/trades.log.jsonl` persists closed-trade history across restarts.
- [ ] Alert: if the process crash-loops (10 restarts exhausted), Railway stops — investigate logs,
      do NOT auto-resume blindly in LIVE mode.

## Hard safety invariants (enforced in code — never bypass)

- Leverage capped at **5x** (`MAX_LEVERAGE`).
- Max **1% risk/trade**, max **3 positions**, max **5% daily loss**, halt after 3 consecutive losses.
- Confidence **≥ 80%**, RR **≥ 2:1**, one position per symbol.
- AlphaPulse only manages strategy selection/weights — it never changes risk, size, or leverage.
