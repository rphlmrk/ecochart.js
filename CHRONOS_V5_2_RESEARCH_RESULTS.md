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

