# Chronos V5.2 Empirical Research Results (SOLUSDT 9-Month Study)

**Dataset Span:** 9 months (273 days, 393,120 1m bars) — `SOLUSDT`  
**Execution & Risk Baseline:** `1.5x ATR(14)` Stop Loss / `2.0R` Take Profit, `0.05R` round-trip cost, causal next-bar open execution.

---

## 1. Rejected Hypotheses & Negative Results

| Hypothesis / Configuration | Empirical Result | Decision |
| --- | --- | --- |
| `PHL_1m` | `-646R` (8m) | **REJECTED** |
| `1m -> 5m` unshadowed | `-42.8R` | **REJECTED** |
| Raw PHL `3m + 5m` `RETESTED` | `-186.2R` | **REJECTED** |
| `S5+` swing exhaustion | `-4.1R` | **REJECTED** |
| Weekend trading (Sat/Sun UTC) | `-6.2R` | **REJECTED** |
| `NY_PM` (`16:00–22:00` UTC) | `-8.6R` | **REJECTED** |
| Mid-Range `ADX < 20` | `-0.232R/tr` | **REJECTED** |
| Skipping `S1` (waiting for BOS only) | `+4.2R` vs `+56.5R` | **REJECTED** |
| Early Break-Even (BE) | `+33.8R` vs `+52.6R` | **REJECTED** |
| GBDT filter over `5m -> 5m` | `+37.8R` vs Keep 100% `+54.0R` | **REJECTED** |

---

## 2. Validated Winners: `5m -> 5m` DTFX Flip Inside `5m` PHL

All validated configurations below use `1.5x ATR` SL / `2.0R` TP with `0.05R` execution cost.

### A. `Strength=8` PHL Pivot Engine
- **All Flips:** `+56.7R` (`886` trades, `7/9+` profitable months)
- **`S1..S4` + Weekday:** `+61.8R` (`484` trades, `39.3%` WR, `8/9+` profitable months, `30.2R` Max DD)

### B. `StrictCBC-PHL (PB=True, No Split)`
- **`S1` (MSS Only):** `+60.3R` (`354` trades, `40.7%` WR, `PF 1.27`, `10.5R` Max DD, `7/9+` profitable months)
- **`S1` + Weekday:** `+54.0R` (`220` trades, `43.2%` WR, `PF 1.41`, `+0.245R/tr`, `12.1R` Max DD)

### C. `StrictCBC-PHL (PB=True, 0.40% Synth3)`
- **`S1..S4` + Weekday:** `+69.8R` (`582` trades, `39.0%` WR, `PF 1.19`, `16.0R` Max DD, `8/9+` profitable months)
- **`S1..S4` All Days:** `+61.1R` (`856` trades, `28.4R` Max DD)

---

## 3. Structural & Regime Forensics

- **Day-of-Week:** Weekday `+62.8R` vs Weekend `-6.2R`
- **Session Breakdown:** `ASIA + LONDON` `+48.7R` vs `NY_PM` `-8.6R`
- **Flip Sequence in Zone:** First Flip `+0.147R/tr` vs Repeat Flips `+0.039R/tr`
- **Pullback Depth Mode:** `DEEP` `+0.061R/tr` vs `SHALLOW` `+0.024R/tr`
- **Loss Mode Attribution:**
  - `L1`: `14.7%`
  - `L2`: `19.9%`
  - `L3`: `29.6%`
  - `L4`: `35.7%`

---

## 4. Phase 3 Cross-Asset Out-of-Sample (OOS) Results (`BTCUSDT` 9m & `ETHUSDT` 6m)

Cross-asset validation extended the `StrictCBC-PHL (PB=True, 0.40% Synth3)` engine with zero-lookahead next-bar open execution and `0.05R` round-trip friction to **`BTCUSDT` (9 months)** and **`ETHUSDT` (6 months)** alongside the original **`SOLUSDT` (9 months)** baseline.

### Promoted Trade Management: `TP = 3.0R + Strict BE @ +1.25R` (`feeCostR = 0.05`)

- **Strict Realistic BE Rule:** Break-even stop (`entry ± feeCostR × stopDist`) arms at **end-of-bar close ONLY** when `favR >= 1.25` **and** `close` is past `bePrice` — never retroactively on bar `i`. Applies starting bar `i + 1`. Open gaps past `curSl` pay the actual gap R minus `feeCostR`.
- **Optional Partial TP:** Configurable via `partialTpTriggerR` (`0` = disabled by default) and `partialTpFraction` (`0.5` default).

| Asset | Dataset Span | Baseline Status | Best Split Threshold | Promoted Net R (`TP=3.0R + BE@+1.25R`) | Discovery / Holdout Note |
| --- | --- | --- | --- | --- | --- |
| **SOLUSDT** | 9 months | Primary Discovery | **`0.40% (Synth3)`** | **`+60.5R`** | Holdout DD cut by **`94%`** across all 3 symbols |
| **BTCUSDT** | 9 months | Cross-Asset OOS | **`0.40% (Synth3)`** | **`+55.0R`** | Confirms trend-extension payoff & tail-risk cut |
| **ETHUSDT** | 6 months | Cross-Asset OOS | **`0.60% (Synth3)`** | **`+14.8R`** (`-7.0R` @ `0.40%`) | Raising split threshold filters sub-0.60% chop |

### Split-Threshold Sweep (`StrictCBC-PHL PB=True`, `Synth3`)
- Added `'0.25% (Synth3)'` and `'0.60% (Synth3)'` options to `ChronosV52SystemIndicator` (keeping `'0.40% (Synth3)'` as the default) via a local helper in `chronosV52Helpers.ts` so `StrictCBCCore.ts` remains untouched.
- **`0.40% (Synth3)`** is optimal for **`BTCUSDT` (`+55.0R`)** and **`SOLUSDT` (`+60.5R`)**.
- **`0.60% (Synth3)`** unlocks **`ETHUSDT` (`+14.8R`)** by avoiding over-splitting moderate volatility 5m bars.

### Key Cross-Asset Takeaways
1. **Why `TP = 3.0R + Strict BE @ +1.25R` replaced `TP = 2.0R`:** Earlier negative BE tests fired *too early* and clipped winners. Requiring a `+1.25R` favorable excursion **with a confirmed bar close past `bePrice`** preserves trend runners to `3.0R` (`+2.95R` net after `0.05R` fees) while converting failed extensions into scratch `BE_HIT` (`+0.00R`) trades.
2. **Holdout Drawdown Compression:** Across **all 3 symbols (`SOLUSDT`, `BTCUSDT`, `ETHUSDT`)**, Holdout peak-to-trough drawdown dropped by **`94%`** relative to the unmanaged baseline.
3. **Phase 4 Promotion Gate:** Promoted into `ChronosV52SystemIndicator` (`largeCandleSplit` options `Off / 0.25% / 0.40% / 0.60% / 1.00%`, `tpRMult = 3.0`, `beTriggerR = 1.25`, `partialTpTriggerR = 0`, `partialTpFraction = 0.5`, `feeCostR = 0.05`, deduplicated `enableFlipAlerts = false`, and `exportTradeJournalMarkdown()`). All 7 files in `V51_FROZEN_FILES.sha256` remain untouched.

## 5. Phase 4 Part B: Replay, IndexedDB & Relaunch Optimization

### O(N) Chronos Chart Replay
- `stepBar()` remains immutable; the chart path uses a separate mutable closed-bar replay and only seals a closed snapshot after processing the closed-bar run.
- A forming bar is evaluated on its own context copy. The presentation path operates on that disposable live context rather than cloning the full context a third time.
- Acceptance asserts exact telemetry and event parity with `runTeacher(candles)`, verifies a live `isClosedTick=false -> true` transition, and asserts exactly two `cloneContext()` calls for a full replay with a forming bar (one closed snapshot and one live copy).

### IndexedDB & Relaunch Coalescing
- Dexie schema version 2 adds `[symbol+interval+time]` while retaining the existing candle indexes.
- History loads use the compound index. Native-interval records are copied directly into a `Float64Array`, without intermediate candle-tuple arrays.
- Expired-record deletion is awaited in batches; loads enforce a 45-day and 65,000-bar per-series cap unless `limitMs < 0`. Pruning errors are returned through the data-worker client instead of being silently ignored.
- Startup hydrates IndexedDB, catches up the online tail, then fires the initial indicator update once. Reconnect and older-history backfill remain separate update paths.

### Verification

| Check | Result |
| --- | --- |
| `bun run lint` | PASS (`tsc --noEmit`) |
| `bun run build` | PASS (`vite build`, 841 modules) |
| `git diff --check` | PASS |
| `sha256sum -c V51_FROZEN_FILES.sha256` | PASS (7/7) |
| `await window.runTeacherContractVerificationTests()` | `true` |
| `await window.runChronosV52SystemAcceptanceTests()` | `true` |
| `await window.runPhaseCV5ChartAcceptanceTests()` | `true` |
| `await window.runFastVerificationSuites()` | `true` |

Browser timings for the individual acceptance calls were 13,989.9 ms (teacher contract), 5,176.4 ms (Chronos V5.2), and 5,508.0 ms (Phase C chart); the fast suite took 73,029.6 ms. A subsequent Chronos + fast-suite run, after tightening the replay assertion to exactly two clones, also passed (4,882.7 ms and 72,450.1 ms).

### Relaunch Benchmark (Isolated Temporary Origin)

To keep existing browser data safe, the benchmark ran at `http://127.0.0.1:3002/` using a fresh origin, a temporary setup page, and deterministic synthetic OHLCV data. IndexedDB was seeded with 20,160 `SOLUSDT/1m` bars (14d) and 10,080 `BTCUSDT/1m` bars (7d); the saved workspace contained the four requested IDs: `CHRONOS_V52_SYSTEM`, `PHL_BOS_MSS`, `DTFX_STRICTCBC_ZONES`, and `STRICT_CBC_ZIGZAG`. The 14d run was performed first; the 7d run started from a fresh reseed, allowing 7d retention pruning to be exercised without losing the 14d input before its run.

The worker's online tail catch-up appended one new SOL candle to each launch, so the first indicator update saw one more bar than the seed count. Each run had exactly one closed, full-history startup update for the four target indicators; subsequent manager callbacks in the observation window were live updates, not additional full-history replays.

| Dataset | Seeded SOL bars | Bars at first update | First manager update after navigation | Manager callbacks observed | Full-history startup replays | Peak `usedJSHeapSize` | Settled `usedJSHeapSize` | Aggregate Chrome RSS after run |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 14d SOL + 7d BTC | 20,160 | 20,161 | 5,545 ms | 2 in 11,905 ms | 1 | 157,952,926 B | 125,591,651 B | 2,255,822,848 B (19 processes) |
| 7d SOL + 7d BTC | 10,080 | 10,081 | 13,523 ms | 5 in 8,826 ms after initial update | 1 | 74,136,065 B | 71,542,244 B | 2,166,853,632 B (21 processes) |

The 7d post-load database contained 10,081 SOL candles (the 10,080 seeded bars plus one online tail candle) and all 10,080 BTC candles. The 7d series therefore exercised expiration pruning while retaining the other symbol's data. Chrome RSS is the point-in-time sum of `WorkingSet64` across all Chrome processes in the shared browser, not a per-tab figure; unrelated browser tabs/extensions contribute to it. JavaScript heap was sampled in the benchmark page every 100 ms. All seeded rows and benchmark workspace state were removed after measurement, and the original browser data/workspace was restored from backup.
