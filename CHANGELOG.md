# CHANGELOG — Production-Quality AI Trading System

This document records every change made to transform the bot into a safer,
smarter, production-grade AI trading system. All changes keep the project
building cleanly (`tsc`), passing lint (`eslint`, 0 errors), and passing the
full test suite (`vitest`).

## Position Sync on Restart & Capital-Aware One-Click Trading

- **Position Sync on Restart** — at startup the bot now fetches open positions
  from Bybit (`BybitConnector.fetchOpenPositions`) and reconciles them into the
  `RiskManager` (`syncOpenPositions`) and `TradeGuard` (`markSyncedPosition`).
  This prevents the bot from opening a **duplicate position** for a symbol it
  already holds after a restart. The bot's own SL/TP still emit `sl_tp_hit` to
  close the synced record correctly. Idempotent (safe against repeated WS
  snapshots and re-runs).
- **One-Click respects Capital Allocation + all risk limits** — the dashboard
  `POST /api/trade` now routes through `RiskManager.validateManualOrder`
  before placing an order. It enforces one-position-per-symbol, max open
  positions, daily-loss limit, trading halt, and the capital-allocation ceiling.
  A requested amount that would exceed allocated capital is **capped down** to
  the maximum size that fits within the limit (and reported to the user) rather
  than rejected outright; an amount that cannot fit even the minimum is
  rejected. Manual trades can no longer exceed allocated capital.

## Production Audit & Stabilization

Deep audit of the full codebase (runtime, strategies, risk, execution, WebSocket,
dashboard, AlphaPulse). Fixes applied:

- **Consensus bug (correctness)** — `StrategyEngine.evaluate` normalized BUY/SELL
  share by *total* voting weight (including the opposing side), which
  double-counted the opposing side and could suppress a clear majority signal
  (e.g. 4 BUY vs 1 SELL → 56% < 60% threshold → no trade). Now normalized by the
  *directional* weight (`buyScore / (buyScore + sellScore)`).
- **`addStrategy` weight registration** — promoted/added strategies now register a
  `weightMap` entry (default 1) so they are not silently down-weighted to the
  fallback in `evaluate`.
- **Memory leak (TradeGuard)** — `seenOrderIds` / `seenExecutionIds` /
  `seenSignalIds` Sets were unbounded; now capped at 5000 entries (cleared on
  overflow) to prevent growth over long runs.
- **Performance — balance API** — `RiskManager.fetchUsdtBalance` now caches the
  resolved balance for 5s, cutting redundant Bybit REST calls on every
  trade-decision cycle.
- **Performance — dashboard payload** — `collectPayload` logs section now builds
  per-category buckets in a single pass instead of 6 full array scans per
  broadcast (every 1s).
- **Dead code** — removed unreachable "Timeframes mixed" branches in
  `MultiTimeframeConfirmationStrategy` (each timeframe trend is strictly ±1, so
  the aligned case is the only reachable one).
- **DRY** — `bollinger` now reuses `stddev`; `Brain.computeBBWidth` reuses
  `bollinger`; `VolatilityContractionStrategy` and `ZScoreMeanReversionStrategy`
  reuse `sma`/`stddev` instead of re-implementing mean/standard-deviation.

## Capital Allocation Control (Dashboard + Risk)

The bot now trades only a user-selected fraction of total account balance,
enforced end-to-end from the risk manager through the dashboard.

- **RiskConfig** (`src/risk/types.ts`) — new `capitalAllocationPercent` field
  (default **10%**), clamped 1–100.
- **RiskManager** (`src/risk/index.ts`) — all position sizing, exposure, and
  margin/daily-loss limits are now derived from **allocated capital**
  (`totalBalance × capitalAllocationPercent / 100`). The size cap already
  bounds position value to allocated capital; an additional margin check
  rejects any trade whose margin requirement would exceed allocated capital.
  New `setCapitalAllocationPercent(pct)` runtime setter (clamped, applies
  immediately to all future trades).
- **Persistent settings** (`src/config/settings.ts`) — `loadSettings` /
  `saveSettings` persist `capitalAllocationPercent` to `logs/settings.json`.
  `src/index.ts` seeds `riskConfig.capitalAllocationPercent` from disk at
  startup, so the choice survives restarts and applies to **both Demo and Live**.
- **Dashboard API** — new `POST /api/settings` endpoint validates and applies
  the allocation, then persists it; `handleSettings` rejects out-of-range input.
- **Dashboard payload** — `capital` block exposes `totalBalance`,
  `capitalAllocationPercent`, and `allocatedCapital` (Allowed Trading Capital).
- **Dashboard UI** (`src/dashboard/public/index.html`) — new **💰 Capital
  Allocation** card in the Risk Management section with a slider + numeric
  input (1–100%, default 10%) and live display of Total Balance, Capital
  Allocation (%), and Allowed Trading Capital. Changes debounce-save via the
  API and update immediately.
- **Tests** — `tests/safety.test.ts` covers default, clamping, allocated-capital
  sizing, proportional scaling, and margin-exceeds-allocated rejection.

## AlphaPulse — Autonomous Self-Improving Upgrade

The system is now a continuously learning, self-evolving AI trading engine.
All new code lives under `src/alphapulse/` (the autonomous core) and
`src/strategy/library.ts` (expanded strategy library).

### New autonomous core (`src/alphapulse/`)
- `metrics.ts` — pure statistical functions: Sharpe, Sortino, Calmar,
  max-drawdown, win rate, expectancy, stability, profit factor, and a
  one-sample t-test p-value for statistical significance.
- `ranking.ts` — `computeMetrics` + a weighted `compositeScore` (0..1) blending
  all metrics; `rankStrategies` sorts by score.
- `regime.ts` — `RegimeDetector` classifies five regimes (trending_up,
  trending_down, ranging, volatile, low_volume, news_driven proxy) so the
  ensemble can switch strategy families per regime.
- `registry.ts` — `StrategyRegistry` tracks every strategy's status, parameters,
  version lineage, and per-trade PnL series; supports full version history and
  restore.
- `version-store.ts` — `VersionStore` persists the registry to
  `logs/alphapulse/registry.json` and appends every evolution event to an
  append-only `evolution.log.jsonl`.
- `backtest-runner.ts` — `BacktestRunner` replays a strategy over historical
  OHLCV (reusing the *real* signal logic) with fixed SL/TP, running many
  backtests in parallel and applying a statistical significance gate
  (trade count, profit factor, win rate, drawdown, composite score, t-test).
- `paper.ts` — `PaperTrader` simulates candidate strategies on a live candle
  stream with **no orders sent** — the mandatory paper-trading gate.
- `optimizer.ts` — `ParameterOptimizer` grid/random-searches parameters over
  historical data in parallel and returns the top-N by composite score.
- `evolver.ts` — `StrategyEvolver` + `CompositeCandidateStrategy` create new
  strategy variations by **combining the strongest parts** (signals) of top
  performers; `mutateComposite` derives a re-weighted variant (favoring recent
  winners).
- `reports.ts` — `ReportGenerator` builds daily / weekly / monthly performance
  reports (top/worst strategies, activations, evolutions, lessons learned,
  performance delta).
- `engine.ts` — `AlphaPulse` orchestrator runs a continuous loop: detect
  regime → validate candidates (backtest + paper) → rank all → auto-activate
  the best validated / disable the weakest (with a safety floor) → evolve new
  composites → persist history → emit reports. It records live trades into the
  registry so ranking always reflects reality.

### SAFETY GUARDRAILS (hard constraints)
- AlphaPulse only toggles strategy `enabled`/`weight` and promotes validated
  candidates in `StrategyEngine`. It **never** touches risk config, leverage,
  position size, or daily-loss limits.
- A strategy is promoted to live trading **only after** passing both backtest
  and paper validation (`Status: candidate → backtesting → paper → validated →
  active`). Unvalidated strategies never trade with real funds.
- `StrategyEngine` now honors an `enabled` flag (disabled strategies are
  skipped in consensus voting) and exposes `addStrategy` / `setEnabled` /
  `setWeight` / `getInstance` for the orchestrator.

### Expanded strategy library (`src/strategy/library.ts`)
Added 11 new strategy types requested: scalping, range breakout, z-score mean
reversion, momentum score, order-flow/liquidity, liquidity sweep, ICT/SMC
(market-structure shift), market structure (HH/HL), funding analysis (uses
funding-rate-spike manipulation flags to fade extremes), volatility expansion,
and an AI-experimental heuristic. Each implements the existing `IStrategy`
interface and is seeded as a candidate so AlphaPulse can validate and promote
the strong ones. Combined with the 13 baseline strategies this gives a broad,
regime-diverse library.

### Integration
- `src/index.ts` — wires `AlphaPulse` (registry, version store, config,
  `fetchCandles` over the connector, category map), seeds the library
  candidates, starts the learning loop, and feeds every closed live trade into
  `alphaPulse.recordLiveTrade(...)`.
- `src/dashboard/index.ts` — new `setAlphaPulse` + `buildAlphaPulse()` adds a
  live `alphapulse` panel (rankings with Sharpe/Sortino/Calmar/DD/win-rate,
  regime, report summary, activations/evolutions, lessons learned).
- `src/reasoning/feed.ts` + `types.ts` — added the `ALPHAPULSE` feed category
  and a `recent()` helper for report lesson aggregation.

### Tests (`tests/alphapulse.test.ts`)
22 new tests covering metrics, ranking, regime detection, backtest runner,
optimizer, evolver (composite blending + mutation), registry lineage, and the
`AlphaPulse` orchestrator (init, live-trade recording, rankings, reports).
Total suite: **89 passing**.

## 1. Trading Safety

### `src/config/index.ts`
- Added `MAX_LEVERAGE = 5` export and hard-capped the configured leverage with
  `Math.min(MAX_LEVERAGE, Math.max(1, …))`. A misconfigured `BYBIT_LEVERAGE`
  above 5x is now clamped down — leverage can **never** exceed 5x.

### `src/config/validator.ts`
- **Live-mode** validation now refuses to start unless:
  - `leverage <= 5`
  - `maxRiskPerTrade <= 1%`
  - `maxDailyLoss <= 5%`
  - `maxOpenPositions <= 3`
  - `minConfidence >= 0.8` (80%)
- Added a **universal** safety guard: `leverage > 5` is always an error,
  regardless of demo/live mode.

### `src/risk/index.ts` (rewritten `evaluate`)
Added the following hard gates before any order is approved:
- **Confidence >= 80%** (`minConfidence = 0.8`).
- **Max 3 simultaneous positions** (enforced both in `evaluate` and in
  `openPosition`).
- **One position per symbol** — rejects if a position already exists for the
  symbol (no duplicate positions).
- **Reward:Risk >= 2:1** — computed from the actual SL/TP distances.
- **Spread too high** — rejects when the live bid/ask spread exceeds the
  configured maximum (passed in from the poll cycle, no extra API call).
- **Margin sufficient** — required margin (`size * price / leverage`) must not
  exceed available balance.
- **Daily loss limit 5%** — unchanged behavior, now with clearer messaging.
- **Consecutive-loss circuit breaker** — after `haltAfterConsecutiveLosses`
  (3) losing trades, trading halts and resumes only on the **next UTC day**
  (`haltUntilNextUtcDay`). `getStatus()` exposes `halted`,
  `consecutiveLosses`, `resumeDay`.
- **Stale-order auto-cancel** — new `autoCancelStaleOrders(symbol)` delegates
  to the connector and is invoked at startup and every 5 minutes.

### `src/risk/types.ts`
- `minConfidence` raised `0.3 → 0.8`.
- New config fields: `minRewardRiskRatio` (2), `maxSpreadPercent` (0.1),
  `haltAfterConsecutiveLosses` (3), `haltUntilNextUtcDay` (true),
  `staleOrderMaxAgeMs` (5 min).
- Slippage is enforced at execution time via the executor's existing
  `slippageTolerance` (0.05) — a market order's estimated half-spread
  slippage must not exceed it (see `src/execution/index.ts` `checkSpread`).
- Removed unused `defaultTakeProfitPercent` (TP is always derived from SL).

### `src/exchange/index.ts`
- Added `cancelStaleOrders(symbol, maxAgeMs)` — fetches open orders and cancels
  any older than the threshold (used for auto-cancel).

## 2. AI Decision Engine

### `src/strategy/types.ts`
- `TradeResult` enriched with: `confidence`, `indicators` (snapshot),
  `marketRegime`, `volatility`, `trend`, `volume`, `winLossReason`.
- `StrategyPerformance` gains an adaptive `confidence` field (0.3–1.5).

### `src/strategy/engine.ts`
- **Continuous learning**: per contributing strategy, `confidence` is nudged
  **up** after a profitable trade and **down** after a loss (false-signal
  penalty). The effective vote weight is now
  `baseWeight × regimeMultiplier × adaptiveConfidence`.
- **Mistake analysis** (`analyzeMistake`): every closed trade produces a
  human-readable lesson (regime mismatch, SL too tight, exhaustion-volume,
  etc.) pushed to the reasoning feed.
- Trade records now store the full entry context for later review.

### `src/index.ts`
- Captures an **entry-time market context** per symbol (`buildMarketContext`)
  — confidence, indicators (RSI/ATR/EMA/SMA), regime, volatility, trend,
  relative volume — and attaches it to the closed-trade record so the AI
  engine has a complete picture of every completed trade.
- Passes the live spread into `riskManager.evaluate` (no duplicate fetch).
- Typed the three WebSocket handlers (`sl_tp_hit`, `position_closed`,
  `liquidation`) with their real interfaces (`ProtectiveOrderHit`, etc.).
- Wires startup + periodic (5 min) stale-order cancellation.

## 3. Strategy Engine
- All 13 strategies retained (none are true duplicates — each targets a
  distinct edge: EMA, MACD, ADX, RSI, Stochastic, ROC, Bollinger, VWAP, ATR,
  Volatility Contraction, OBV, Volume Breakout, Multi-Timeframe).
- **Performance**: `src/strategy/multi-timeframe.ts` now caches the 3 OHLCV
  fetches for 30s, eliminating 3 API calls every 5s poll cycle.

## 4. Dashboard (`src/dashboard/index.ts`)
New `buildPerformance()` block added to the live payload, exposing:
- Win rate, Profit Factor, Max Drawdown
- Daily / Weekly / Monthly PnL
- AI Confidence (adaptive strategy-confidence average)
- Current Leverage, Open Position Size, Risk %
- Halt status + consecutive-loss count

## 5. Cleanup / Dead Code
- `src/reasoning/feed.ts`: removed the unused `Listener` type.
- Removed runtime artifact files from the repo root:
  - `bot_error.log`
  - `bot_out_new.txt`
  - `bot_out.txt`
  - `bot_output.log`
  (These were generated logs, not source; `.log` is already git-ignored.)
- `defaultTakeProfitPercent` removed (dead config; TP always derived from SL).
- Prettier/formatting errors introduced during edits were auto-fixed via
  `eslint --fix` (0 errors remain).

## 6. Testing
- **New file `tests/safety.test.ts`** (10 tests) covering:
  - Leverage capped at 5x.
  - Risk rejection below 80% confidence.
  - Per-symbol duplicate-position rejection.
  - Insufficient-margin rejection.
  - Reward:risk below minimum rejection.
  - Max-3-positions enforcement.
  - Consecutive-loss circuit breaker (halt + next-day resume semantics).
  - AI engine confidence increase on win / decrease on loss.
  - SL/TP 2:1 helper.
- Full suite: **67 passing tests**, 0 failures.

## 7. Build & Quality Gates
- `npm run build` (tsc): passes.
- `npm run lint`: 0 errors (only pre-existing `any` warnings remain in the
  WebSocket/JSON-parsing hot paths, which are inherent to untyped exchange
  payloads and were reduced where safely possible).
- `npm test`: 67 passing.

## Summary of Optimizations
1. Multi-timeframe OHLCV fetch caching (3 calls/poll → cached 30s).
2. Spread computed once per poll cycle and reused by the risk layer.
3. Per-symbol + max-position guards prevent redundant/excess orders.
4. Stale-order auto-cancel avoids stuck/resting orders.
5. Consecutive-loss halt stops trading into a losing streak.
6. Typed event handlers reduce runtime ambiguity.
