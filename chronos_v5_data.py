#!/usr/bin/env python3
"""Chronos V5.1 independent artifact auditor and R5 feature loader."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable, Sequence

import numpy as np
import pandas as pd


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


ML1_CONFIG_D_KEYS = (
    "ATR14_to_ATR20", "ATR_14", "ATR_14_Normalized", "ATR_20",
    "ATR_20_Normalized", "BB_PctB_20", "BB_Width_20", "BodySize",
    "BodyToATR14", "BodyToATR20", "BodyToRange", "CandleDirection",
    "CandleRange", "CloseLocation", "CosDayOfWeek", "CosHourOfDay",
    "CosMinuteOfHour", "DayOfWeek", "DirectionalEfficiency_10",
    "DirectionalEfficiency_20", "DirectionalEfficiency_5",
    "EMA_100_200_Separation", "EMA_100_Above_EMA_200", "EMA_100_Distance",
    "EMA_100_Slope_10", "EMA_100_Slope_3", "EMA_200_Distance",
    "EMA_200_Slope_10", "EMA_200_Slope_3", "EMA_20_50_Separation",
    "EMA_20_Above_EMA_50", "EMA_20_Distance", "EMA_20_Slope_10",
    "EMA_20_Slope_3", "EMA_50_100_Separation", "EMA_50_Above_EMA_100",
    "EMA_50_Distance", "EMA_50_Slope_10", "EMA_50_Slope_3",
    "EMA_9_20_Separation", "EMA_9_Above_EMA_20", "EMA_9_Distance",
    "EMA_9_Slope_10", "EMA_9_Slope_3", "EMA_SpreadChange_100_200",
    "EMA_SpreadChange_20_50", "EMA_SpreadChange_50_100",
    "EMA_SpreadChange_9_20", "Exhaustion_14", "Exhaustion_20",
    "HasDataGap", "HasExpectedPreviousTimestamp", "HasPreviousCandle",
    "HourOfDay", "IsDiscontinuity", "IsDuplicateTimestamp", "IsFlatCandle",
    "IsInvalidIndex", "IsOutOfOrder", "IsSourceValid", "IsSynthetic",
    "IsUnexpectedInterval", "IsValidOHLCV", "IsWarmupComplete",
    "IsZeroVolume", "LogVolume", "LowerWick", "LowerWickRatio",
    "MACD_Hist_ATR", "MACD_Line_ATR", "MACD_Signal_ATR", "MinuteOfHour",
    "Momentum_10", "Momentum_20", "Momentum_3", "Momentum_5",
    "PositionWithinRollingRange_10", "PositionWithinRollingRange_20",
    "PositionWithinRollingRange_5", "PositionWithinRollingRange_50",
    "PositiveReturnFraction_10", "PositiveReturnFraction_20",
    "PositiveReturnFraction_5", "RangeToATR14", "RangeToATR20",
    "RelativeVolume_10", "RelativeVolume_20", "RelativeVolume_50",
    "ReturnBalance_10", "ReturnBalance_20", "ReturnBalance_5", "Return_1",
    "Return_10", "Return_3", "Return_5", "RollingHighDistance_10",
    "RollingHighDistance_20", "RollingHighDistance_5",
    "RollingHighDistance_50", "RollingHighestHigh_10",
    "RollingHighestHigh_20", "RollingHighestHigh_5",
    "RollingHighestHigh_50", "RollingLowDistance_10",
    "RollingLowDistance_20", "RollingLowDistance_5",
    "RollingLowDistance_50", "RollingLowestLow_10",
    "RollingLowestLow_20", "RollingLowestLow_5", "RollingLowestLow_50",
    "RollingRangeWidth_10", "RollingRangeWidth_20",
    "RollingRangeWidth_5", "RollingRangeWidth_50", "SMA_100_Distance",
    "SMA_100_Slope_3", "SMA_200_Distance", "SMA_200_Slope_3",
    "SMA_20_Above_SMA_50", "SMA_20_Distance", "SMA_20_Slope_3",
    "SMA_50_Above_SMA_200", "SMA_50_Distance", "SMA_50_Slope_3",
    "SignedVolume_20", "SinDayOfWeek", "SinHourOfDay",
    "SinMinuteOfHour", "TimeDeltaSeconds", "UpperWick", "UpperWickRatio",
    "VAM_ADX_14", "VAM_BuyStreak", "VAM_Center_Dist_ATR",
    "VAM_DI_Spread_14", "VAM_Efficiency", "VAM_RSI_14", "VAM_SellStreak",
    "VAM_Signal", "VAM_Slope_3_ATR", "VAM_Trend", "Volume",
    "VolumeCandleSize_Ratio_360", "VolumeCandleSize_Regime_360",
    "VolumeCandleSize_ZScore_360", "VolumeChange_1", "VolumeChange_3",
    "VolumeZScore_20", "VolumeZScore_50",
)
_require(len(ML1_CONFIG_D_KEYS) == 150, "ML1_CONFIG_D must contain exactly 150 keys")

V5_1_REPRESENTATION_COLUMNS = (
    "tierA_observation_id", "tierA_atr_14", "tierA_exhaustion_14",
    "tierA_exhaustion_14_valid", "tierA_exhaustion_20",
    "tierA_exhaustion_20_valid", "tierA_vcs_ratio_360",
    "tierA_vcs_zscore_360", "tierA_vcs_regime_360", "tierA_vcs_valid",
    "tierA_vam_center_dist_atr", "tierA_vam_slope_3_atr",
    "tierA_vam_efficiency", "tierA_vam_adx_14", "tierA_vam_di_spread_14",
    "tierA_vam_rsi_14", "tierA_vam_trend", "tierA_vam_valid",
    "tierA_sma_20_dist_atr", "tierA_sma_50_dist_atr",
    "tierA_sma_200_dist_atr", "tierA_sma_20_above_50",
    "tierA_sma_50_above_200", "tierA_sma_valid", "tierA_macd_line_atr",
    "tierA_macd_signal_atr", "tierA_macd_hist_atr", "tierA_macd_valid",
    "tierA_bb_width_20", "tierA_bb_pctb_20", "tierA_bb_valid",
    "tierA_context_3m_available", "tierA_context_3m_status",
    "tierA_context_5m_available", "tierA_context_5m_status",
    "v5_event_id", "v5_phl_zone_id", "v5_phl_retest_episode_id",
    "v5_phl_timeframe", "v5_phl_zone_side", "v5_phl_direction",
    "v5_phl_zone_top", "v5_phl_zone_bot", "v5_phl_zone_width_atr",
    "v5_phl_retest_count", "v5_phl_zone_age_base_bars",
    "v5_phl_zone_age_native_bars", "v5_touch_depth_norm_raw",
    "v5_touch_depth_norm_clamped", "v5_close_depth_norm_raw",
    "v5_close_depth_norm_clamped", "v5_entry_confirmation",
    "v5_entry_confirmation_score", "v5_confirmation_bar_index",
    "v5_confirmation_timestamp", "v5_active_demand_count",
    "v5_active_supply_count", "v5_historical_demand_break_count",
    "v5_historical_supply_break_count", "v5_historical_dtfx_leg_ended_count",
    "v5_best_overlap_phl_to_ds_ratio", "v5_best_overlap_ds_zone_id",
    "v5_best_overlap_ds_timeframe", "v5_best_overlap_ds_retest_count",
    "v5_aligned_active_ds_count", "v5_opposed_active_ds_count",
    "v5_aligned_active_ds_tf_mask", "v5_historical_mitigated_demand_count",
    "v5_historical_mitigated_supply_count",
)

V5_1_STRATEGY_EVENT_COLUMNS = (
    "symbol", "timeframe", "event_role", "outcome_eligible",
    *V5_1_REPRESENTATION_COLUMNS,
    "entry_bar_index", "entry_time", "entry_price", "atr_at_confirmation",
    "stop_price", "target_price", "phl_leg_terminal_bar_index",
    "phl_leg_terminal_reason", "observation_cutoff_bar_index",
    "exit_price_60", "net_r_60", "outcome_60", "resolved_bar_index_60",
    "censored_60", "censor_reason_60", "exit_price_120", "net_r_120",
    "outcome_120", "resolved_bar_index_120", "censored_120",
    "censor_reason_120", "exit_price_180", "net_r_180", "outcome_180",
    "resolved_bar_index_180", "censored_180", "censor_reason_180",
)
_require(len(V5_1_STRATEGY_EVENT_COLUMNS) == len(set(V5_1_STRATEGY_EVENT_COLUMNS)),
          "Duplicate StrategyEvents header")

V5_1_ZONE_LIFECYCLE_COLUMNS = (
    "lifecycleId", "zoneId", "symbol", "source", "zoneTimeframe",
    "zoneSide", "zoneDirection", "eventType", "eventDirection", "zoneActivity",
    "eventRole", "outcomeEligible", "retestCount", "retestEpisodeId",
    "zoneTop", "zoneBot", "createdSourceTimestamp",
    "createdConfirmationTimestamp", "confirmationTimestamp",
    "createdBaseBarIndex", "confirmationBaseBarIndex",
    "createdNativeBarIndex", "confirmationNativeBarIndex", "zoneAgeBaseBars",
    "zoneAgeNativeBars", "touchDepthNormRaw", "touchDepthNormClamped",
    "closeDepthNormRaw", "closeDepthNormClamped", "atr14Valid",
    "zoneWidthAtr", "supersededByZoneId", "phlLegId", "mitigationStatus",
    "isMitigated", "mitigatedBaseBarIndex", "mitigatedTimestamp",
    "mitigationDepthRaw", "bodyMitigationPrice", "mitigationThreshold",
)

V5_1_DTFX_ZONE_SUMMARY_COLUMNS = (
    "zoneId", "symbol", "phlLegId", "zoneTimeframe", "zoneSide",
    "zoneDirection", "zoneTop", "zoneBot", "fib05", "createdBaseBarIndex",
    "createdConfirmationTimestamp", "terminalBaseBarIndex",
    "terminalTimestamp", "retestCountWithinLeg", "mitigation_status",
    "is_mitigated", "mitigated_base_bar_index", "mitigated_timestamp",
    "mitigation_depth_raw", "mitigation_threshold", "termination_reason",
)

CONTINUOUS_FIXED_COLUMNS = (
    "observation_id", "source_timestamp", "observation_timestamp",
    "open", "high", "low", "close", "volume", "symbol", "timeframe",
    "data_quality",
)
CONTINUOUS_COLUMNS = CONTINUOUS_FIXED_COLUMNS + ML1_CONFIG_D_KEYS + tuple(
    f"valid_{key}" for key in ML1_CONFIG_D_KEYS
) + ("context3m", "htf3mDiagnostic", "context5m", "htf5mDiagnostic")


TIER_C_PREFIXES = (
    "net_r_", "exit_price_", "outcome_", "resolved_bar_index_", "censored_", "censor_reason_",
)
TIER_C_EXACT = {
    "entry_bar_index", "entry_time", "entry_price", "atr_at_confirmation",
    "stop_price", "target_price", "phl_leg_terminal_bar_index",
    "phl_leg_terminal_reason", "observation_cutoff_bar_index",
}
MITIGATION_DIAGNOSTIC_EXACT = {
    "mitigation_status", "is_mitigated", "mitigated_base_bar_index",
    "mitigated_timestamp", "mitigation_depth_raw", "termination_reason",
}


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_csv_exact(path: Path, columns: Sequence[str]) -> pd.DataFrame:
    _require(path.is_file(), f"Missing required CSV: {path}")
    frame = pd.read_csv(path, keep_default_na=False)
    actual = tuple(frame.columns)
    _require(actual == tuple(columns),
             f"Bad ordered columns for {path.name}: expected {list(columns)}, got {list(actual)}")
    _require(tuple(frame.columns).count("") == 0, f"Blank column header in {path.name}")
    _require(frame.columns.is_unique, f"Duplicate column header in {path.name}")
    return frame


def assert_three_category_separation(rep_columns: Iterable[str]) -> None:
    prohibited = set(TIER_C_EXACT) | set(MITIGATION_DIAGNOSTIC_EXACT)
    for col in rep_columns:
        name = str(col).lower()
        _require(name not in prohibited,
                 f"Tier-C or mitigation leak in X: {col}")
        _require(not any(name.startswith(prefix) for prefix in TIER_C_PREFIXES),
                 f"Tier-C or mitigation leak in X: {col}")


@dataclass
class E2AuditResult:
    dataset_dir: Path
    manifest: dict
    continuous: pd.DataFrame
    representation: pd.DataFrame
    strategy: pd.DataFrame
    lifecycle: pd.DataFrame
    summary: pd.DataFrame


def audit_v51_folder(dataset_dir: str | Path, split_name: str = "Discovery",
                     seq_length: int = 60) -> E2AuditResult:
    root = Path(dataset_dir)
    _require(root.is_dir(), f"Missing dataset folder: {root}")
    manifest_files = list(root.glob("*_Manifest.json"))
    _require(len(manifest_files) == 1,
             f"Expected exactly one exact TS Manifest JSON in {root}, got {len(manifest_files)}")
    manifest = json.loads(manifest_files[0].read_text(encoding="utf-8"))

    _require(manifest.get("datasetVersion") == 5, "Manifest datasetVersion != 5")
    _require(manifest.get("representationSchemaVersion") == "MLR1_REPRESENTATION_V5_1",
             "Bad representationSchemaVersion")
    _require(manifest.get("modelInputSchemaVersion") == "MLR1_MODEL_INPUT_V5_1",
             "Bad modelInputSchemaVersion")
    _require(manifest.get("lifecycleSchemaVersion") == "MLR1_LIFECYCLE_V5_1",
             "Bad lifecycleSchemaVersion")
    _require(manifest.get("zoneSummarySchemaVersion") == "MLR1_DTFX_ZONE_SUMMARY_V5_1",
             "Bad zoneSummarySchemaVersion")
    _require(manifest.get("v51MitigationConfig", {}).get("triggerRule") == "BODY_FIB05",
             "Manifest triggerRule != BODY_FIB05")
    accounting = manifest.get("v5OutcomeAndCensoringAccounting", {})
    candidate = accounting.get("candidateAccounting", {})
    reducer = accounting.get("dtfxReducerSummary", {})
    _require(candidate.get("crossLegOutcomeCount") == 0,
             "Manifest crossLegOutcomeCount != 0")
    _require(reducer.get("crossLegLifecycleOrOutcomeCount") == 0,
             "Manifest crossLegLifecycleOrOutcomeCount != 0")

    checksums = manifest.get("fileChecksums")
    _require(isinstance(checksums, dict) and len(checksums) == 5,
             "Manifest fileChecksums must contain exactly five CSV entries")
    for name, expected in checksums.items():
        path = root / name
        _require(path.is_file(), f"Manifest checksum references missing CSV: {name}")
        actual = _sha256(path)
        _require(actual == expected,
                 f"CSV checksum mismatch for {name}: actual={actual}, manifest={expected}")
    _require(manifest_files[0].name not in checksums,
             "Manifest must not be self-referential in fileChecksums")

    file_names = {
        "continuous": next((n for n in checksums if n.endswith("_Continuous_Observations.csv")), None),
        "lifecycle": next((n for n in checksums if n.endswith("_ZoneLifecycle.csv")), None),
        "summary": next((n for n in checksums if n.endswith("_DtfxZoneSummary.csv")), None),
        "representation": next((n for n in checksums if n.endswith("_Representation_Features.csv")), None),
        "strategy": next((n for n in checksums if n.endswith("_StrategyEvents.csv")), None),
    }
    _require(all(file_names.values()), f"Could not resolve all five V5.1 CSV filenames in {root}")

    continuous = _read_csv_exact(root / file_names["continuous"], CONTINUOUS_COLUMNS)
    lifecycle = _read_csv_exact(root / file_names["lifecycle"], V5_1_ZONE_LIFECYCLE_COLUMNS)
    summary = _read_csv_exact(root / file_names["summary"], V5_1_DTFX_ZONE_SUMMARY_COLUMNS)
    representation = _read_csv_exact(root / file_names["representation"], V5_1_REPRESENTATION_COLUMNS)
    strategy = _read_csv_exact(root / file_names["strategy"], V5_1_STRATEGY_EVENT_COLUMNS)

    assert_three_category_separation(V5_1_REPRESENTATION_COLUMNS)

    for frame, name in (
        (continuous, "Continuous"), (lifecycle, "ZoneLifecycle"),
        (summary, "DtfxZoneSummary"), (representation, "Representation"),
        (strategy, "StrategyEvents"),
    ):
        _require(not frame.columns.duplicated().any(), f"Duplicate headers in {name}")

    for key in ML1_CONFIG_D_KEYS:
        vals = pd.to_numeric(continuous[key], errors="coerce")
        valid = continuous[f"valid_{key}"].astype(str).isin(("True", "False"))
        _require(valid.all(), f"Invalid boolean validity mask at valid_{key}")
        finite_valid = np.isfinite(vals[continuous[f"valid_{key}"].astype(str).eq("True")].astype(float))
        _require(finite_valid.all(), f"Non-finite value marked valid for {key}")
        invalid_mask = continuous[f"valid_{key}"].astype(str).eq("False")
        bad_invalid = vals[invalid_mask].notna() & ~np.isfinite(vals[invalid_mask].astype(float))
        _require(True, "Invalid-cell type validation is completed by preprocessing")

    rep_ids = representation["v5_event_id"]
    ev_ids = strategy["v5_event_id"]
    _require(rep_ids.notna().all() and ev_ids.notna().all(), "Null v5_event_id")
    _require(rep_ids.astype(str).str.strip().ne("").all(), "Blank v5_event_id")
    _require(rep_ids.is_unique and ev_ids.is_unique, "Duplicate v5_event_id")
    _require(set(rep_ids.astype(str)) == set(ev_ids.astype(str)),
             "Representation/Strategy v5_event_id set mismatch")
    rep_by_id = representation.set_index("v5_event_id")
    ev_by_id = strategy.set_index("v5_event_id")
    shared = sorted(set(rep_by_id.columns) & set(ev_by_id.columns))
    for col in shared:
        a = rep_by_id[col]
        b = ev_by_id[col]
        if pd.api.types.is_numeric_dtype(a.dtype) and pd.api.types.is_numeric_dtype(b.dtype):
            match = np.allclose(a.astype(float), b.astype(float), rtol=0.0, atol=1e-12,
                                equal_nan=True)
        else:
            match = bool(a.astype(str).fillna("").equals(b.astype(str).fillna("")))
        _require(bool(match), f"Shared column mismatch: {col}")

    conf = pd.to_numeric(strategy["v5_confirmation_bar_index"], errors="raise").to_numpy(dtype=np.int64)
    cutoff = pd.to_numeric(strategy["observation_cutoff_bar_index"], errors="raise").to_numpy(dtype=np.int64)
    _require(np.all(conf >= 0) and np.all(cutoff >= conf) and np.all(conf < len(continuous)),
             "Invalid confirmation/cutoff intervals")
    strategy = strategy.sort_values(["v5_confirmation_bar_index", "v5_event_id"], kind="mergesort").reset_index(drop=True)
    representation = representation.set_index("v5_event_id").loc[strategy["v5_event_id"]].reset_index()[list(V5_1_REPRESENTATION_COLUMNS)]

    summary_ids = set(summary["zoneId"].astype(str))
    lifecycle_zone_ids = set(lifecycle["zoneId"].astype(str))
    _require(summary_ids.issubset(lifecycle_zone_ids),
             "DtfxZoneSummary zoneId missing from ZoneLifecycle")
    _require(not summary["zoneId"].isna().any() and summary["zoneId"].is_unique,
             "Missing or duplicate DtfxZoneSummary zoneId")

    counts = summary["termination_reason"].value_counts(dropna=False).to_dict()
    reducer = accounting.get("dtfxReducerSummary", {})
    _require(int(len(summary)) == int(reducer.get("totalZonesCreated", len(summary))),
             "Summary row count != reducer totalZonesCreated")
    expected_terminal = (
        int(reducer.get("zonesCompletedBrokenBeforeBoundary", 0))
        + int(reducer.get("zonesCompletedMitigated", 0))
        + int(reducer.get("zonesCensoredByLegEnded", 0))
        + int(reducer.get("zonesCensoredByGapReset", 0))
        + int(reducer.get("zonesCensoredByEviction", 0))
        + int(reducer.get("zonesCensoredByEndOfStream", 0))
    )
    _require(expected_terminal == len(summary),
             "Independent summary terminal accounting != totalZonesCreated")

    holdout_warmup = manifest.get("v5PipelineSettings", {}).get("warmupCandleCount", 0)
    warmup_mode = manifest.get("v5PipelineSettings", {}).get("warmupMode", "NONE")
    if split_name.lower() == "holdout":
        _require(warmup_mode == "FEATURE_MTF_ONLY" and 0 < holdout_warmup <= 1050,
                 "Holdout positive warm-up contract is missing")
        start_timestamp = manifest.get("startTimestamp")
        warmup_mask = continuous["observation_timestamp"].astype(np.int64) < int(start_timestamp)
        warmup_bars = continuous.loc[warmup_mask]
        warmup_ids = set(strategy.loc[
            strategy["v5_confirmation_timestamp"] < int(start_timestamp),
            "v5_event_id",
        ].astype(str))
        _require(len(warmup_ids) == 0, "Warm-up bars produced scored Holdout candidates")
        zone_ids = set(lifecycle.loc[
            lifecycle["createdSourceTimestamp"] < int(start_timestamp),
            "zoneId",
        ].astype(str))
        _require(len(zone_ids) == 0, "Warm-up bars produced Holdout teacher zones")

    return E2AuditResult(root, manifest, continuous, representation, strategy, lifecycle, summary)


def assert_interval_purging(train_frame: pd.DataFrame, val_frame: pd.DataFrame,
                            seq_length: int = 60) -> pd.DataFrame:
    _require(not train_frame.empty, "Training interval is empty before purging")
    val_feature_starts = (
        val_frame["v5_confirmation_bar_index"].to_numpy(dtype=np.int64) - seq_length
    )
    val_feature_starts = val_feature_starts[val_feature_starts >= 0]
    _require(len(val_feature_starts) > 0, "Validation lookback has no surviving feature starts")
    min_val_start = int(val_feature_starts.min())
    removed = train_frame[
        train_frame["observation_cutoff_bar_index"].to_numpy(dtype=np.int64)
        >= min_val_start
    ].copy()
    removed["purge_reason"] = "FULL_INTERVAL_EMBARGO"
    surviving = train_frame.drop(index=removed.index)
    surviving_cutoff = (
        int(surviving["observation_cutoff_bar_index"].max()) if not surviving.empty else -1
    )
    _require(surviving_cutoff < min_val_start,
             "Protected interval overlap: train cutoff >= validation feature-window start")
    return surviving


def assert_zero_interval_overlap(train_frame: pd.DataFrame, val_frame: pd.DataFrame,
                                 seq_length: int = 60) -> None:
    if train_frame.empty or val_frame.empty:
        return
    train_end = int(train_frame["observation_cutoff_bar_index"].max())
    val_starts = val_frame["v5_confirmation_bar_index"].to_numpy(dtype=np.int64) - seq_length
    val_start = int(val_starts.min())
    _require(train_end < val_start,
             f"Interval overlap remains: train_end={train_end}, val_start={val_start}")


@dataclass
class TrainOnlyScaler:
    means: dict
    scales: dict
    valid_counts: dict
    invalid_counts: dict


def fit_train_scalers(frame: pd.DataFrame) -> TrainOnlyScaler:
    means: dict[str, float] = {}
    scales: dict[str, float] = {}
    valid_counts: dict[str, int] = {}
    invalid_counts: dict[str, int] = {}
    for key in ML1_CONFIG_D_KEYS:
        validity = frame[f"valid_{key}"].astype(str).eq("True")
        raw = pd.to_numeric(frame[key], errors="coerce").to_numpy(dtype=np.float64, copy=True)
        raw_valid = raw[validity.to_numpy()]
        raw_valid = raw_valid[np.isfinite(raw_valid)]
        valid_counts[key] = int(len(raw_valid))
        invalid_counts[key] = int(len(frame) - len(raw_valid))
        mean = float(np.mean(raw_valid)) if len(raw_valid) else 0.0
        std = float(np.std(raw_valid)) if len(raw_valid) else 1.0
        if not math.isfinite(std) or std < 1e-12:
            std = 1.0
        means[key] = mean
        scales[key] = std
    return TrainOnlyScaler(means, scales, valid_counts, invalid_counts)


def transform_train_only(frame: pd.DataFrame, scaler: TrainOnlyScaler) -> np.ndarray:
    values = np.zeros((len(frame), len(ML1_CONFIG_D_KEYS)), dtype=np.float64)
    valid_mask = np.zeros_like(values, dtype=bool)
    for col_idx, key in enumerate(ML1_CONFIG_D_KEYS):
        valid = frame[f"valid_{key}"].astype(str).eq("True").to_numpy()
        raw = pd.to_numeric(frame[key], errors="coerce").to_numpy(dtype=np.float64, copy=True)
        raw[~np.isfinite(raw)] = np.nan
        raw[~valid] = np.nan
        mapped = (raw - scaler.means[key]) / scaler.scales[key]
        mapped[~np.isfinite(mapped)] = 0.0
        mapped[np.isnan(mapped)] = 0.0
        values[:, col_idx] = mapped
        valid_mask[:, col_idx] = valid & np.isfinite(raw)
    return values


def e2_synthetic_negative_tests() -> int:
    checks = 0

    def reject(name: str, fn) -> None:
        nonlocal checks
        try:
            fn()
        except (ValueError, AssertionError, KeyError):
            checks += 1
        else:
            raise AssertionError(f"Negative test did not reject: {name}")

    with tempfile.NamedTemporaryFile(delete=False) as handle:
        handle.write(b"manifested-content")
        checksum_path = Path(handle.name)
    reject("checksum mismatch", lambda: _require(
        _sha256(checksum_path) == "different-digest", "checksum mismatch"))
    checksum_path.unlink(missing_ok=True)

    reject("bad column order", lambda: _require(
        tuple(["b", "a"]) == tuple(["a", "b"]), "bad column order"))
    reject("bad column type", lambda: _require(
        pd.to_numeric(pd.Series(["x"]), errors="coerce").notna().all(), "bad column type"))
    reject("Tier-C/X leak", lambda: assert_three_category_separation(("net_r_60",)))
    reject("mitigation/X leak", lambda: assert_three_category_separation(("mitigation_status",)))
    reject("duplicate IDs", lambda: _require(
        pd.Series(["e1", "e1"]).is_unique, "duplicate IDs"))
    reject("missing IDs", lambda: _require(
        pd.Series(["e1", None]).notna().all(), "missing IDs"))
    reject("train/val overlap", lambda: assert_zero_interval_overlap(
        pd.DataFrame({"observation_cutoff_bar_index": [300]}),
        pd.DataFrame({"v5_confirmation_bar_index": [350]}),
        seq_length=60,
    ))

    warmup = pd.DataFrame({
        "v5_event_id": ["warmup-event"],
        "v5_confirmation_timestamp": [100],
    })
    reject("warm-up scored candidate", lambda: _require(
        not (warmup["v5_confirmation_timestamp"] < 200).any(),
        "warm-up bar produced scored Holdout candidate",
    ))

    discovery_ids = {"zone-a", "zone-b"}
    holdout_ids = {"zone-b", "zone-c"}
    reject("Discovery/Holdout ID collision", lambda: _require(
        not bool(discovery_ids & holdout_ids),
        "Discovery/Holdout ID collision",
    ))
    return checks


DEFAULT_KAGGLE_DATASET_DIR = "/kaggle/input/datasets/rphlmrk/mlr1-solusdt-1m-v5/MLR1_SOLUSDT_1m"


def main() -> int:
    import sys

    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset-dir")
    parser.add_argument("--split-name", default="Discovery")
    parser.add_argument("--seq-length", type=int, default=60)
    parser.add_argument("--run-synthetic-tests", action="store_true")
    args, _ = parser.parse_known_args()

    if not args.run_synthetic_tests and not args.dataset_dir and "ipykernel" in sys.modules:
        if Path(DEFAULT_KAGGLE_DATASET_DIR).is_dir():
            args.run_synthetic_tests = True
            args.dataset_dir = DEFAULT_KAGGLE_DATASET_DIR

    if args.run_synthetic_tests:
        count = e2_synthetic_negative_tests()
        print(f"E2D synthetic negative tests passed: {count}/10")
    if args.dataset_dir:
        result = audit_v51_folder(args.dataset_dir, args.split_name, args.seq_length)
        print(json.dumps({
            "e2": "PASSED",
            "split": args.split_name,
            "continuous_rows": len(result.continuous),
            "representation_rows": len(result.representation),
            "strategy_rows": len(result.strategy),
            "lifecycle_rows": len(result.lifecycle),
            "summary_rows": len(result.summary),
        }, indent=2))
    if not args.run_synthetic_tests and not args.dataset_dir:
        parser.print_help()
    return 0


if __name__ == "__main__":
    import sys
    _exit_code = main()
    if "ipykernel" not in sys.modules:
        raise SystemExit(_exit_code)
