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

## 4. Open Gate Before Live Deployment

- **Phase 3 Cross-Asset Out-of-Sample (OOS) Gate:** Run `6–9` month OOS validation on **`ETHUSDT`** and **`BTCUSDT`** before deploying live capital.
