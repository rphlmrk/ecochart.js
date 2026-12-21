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

V5_1_TEACHER_VERSION = "CHRONOS_V5_1_PHL_ENTRY_ZONES_AND_DTFX_MITIGATION_v1"
V5_2_TEACHER_VERSION = "CHRONOS_V5_2_STRICTCBC_PHL_AND_DTFX_MITIGATION_v1"
V5_2_PHL_ENGINE = "StrictCBC_PB"
V5_2_LARGE_CANDLE_SPLIT = "0.40% (Synth3)"


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def coerce_bool_series(
    values: pd.Series,
    name: str,
    default: bool | None = None,
) -> pd.Series:
    """Strictly coerce TS CSV / pandas booleans ('true'/'false', 'True'/'False', '0'/'1', bool)."""
    parsed: list[bool] = []
    for value in values:
        if isinstance(value, (bool, np.bool_)):
            parsed.append(bool(value))
            continue
        if isinstance(value, (int, np.integer)):
            if value == 1:
                parsed.append(True)
                continue
            if value == 0:
                parsed.append(False)
                continue
            raise ValueError(f"Invalid boolean value in {name}: {value!r}")
        if isinstance(value, (float, np.floating)):
            if np.isnan(value):
                if default is None:
                    raise ValueError(f"Missing boolean value in {name}")
                parsed.append(default)
                continue
            if value == 1.0:
                parsed.append(True)
                continue
            if value == 0.0:
                parsed.append(False)
                continue
            raise ValueError(f"Invalid boolean value in {name}: {value!r}")
        if value is None or pd.isna(value):
            if default is None:
                raise ValueError(f"Missing boolean value in {name}")
            parsed.append(default)
            continue
        text = str(value).strip().lower()
        if text in {"true", "1", "1.0"}:
            parsed.append(True)
        elif text in {"false", "0", "0.0"}:
            parsed.append(False)
        elif text in {"", "nan", "none", "<na>"}:
            if default is None:
                raise ValueError(f"Missing boolean value in {name}")
            parsed.append(default)
        else:
            raise ValueError(f"Invalid boolean value in {name}: {value!r}")
    return pd.Series(parsed, index=values.index, dtype=bool)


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
    teacher_version = manifest.get("teacherVersion")
    _require(teacher_version in {V5_1_TEACHER_VERSION, V5_2_TEACHER_VERSION},
             "Bad or missing teacherVersion")
    pipeline_settings = manifest.get("v5PipelineSettings", {})
    if teacher_version == V5_2_TEACHER_VERSION:
        _require(
            pipeline_settings.get("phlEngine") == V5_2_PHL_ENGINE
            and pipeline_settings.get("largeCandleSplit") == V5_2_LARGE_CANDLE_SPLIT,
            "V5.2 requires StrictCBC_PB with 0.40% (Synth3)",
        )
    else:
        _require(
            "phlEngine" not in pipeline_settings
            and "largeCandleSplit" not in pipeline_settings,
            "V5.1 Strength=8 archive must not declare V5.2 engine settings",
        )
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
        raw_text = continuous[key].astype(str).str.strip()
        vals = pd.to_numeric(continuous[key], errors="coerce")
        valid_mask = coerce_bool_series(continuous[f"valid_{key}"], f"valid_{key}", default=None)
        valid_arr = valid_mask.to_numpy(dtype=bool)
        vals_arr = vals.to_numpy(dtype=np.float64)
        _require(
            bool(np.all(np.isfinite(vals_arr[valid_arr]))),
            f"Non-finite or empty value marked valid for {key}",
        )
        invalid_non_empty = (~valid_arr) & (raw_text.to_numpy() != "")
        bad_invalid = invalid_non_empty & (~np.isfinite(vals_arr))
        _require(
            not bool(np.any(bad_invalid)),
            f"Non-empty non-finite invalid cell for {key}",
        )

    rep_ids = representation["v5_event_id"]
    ev_ids = strategy["v5_event_id"]
    _require(rep_ids.notna().all() and ev_ids.notna().all(), "Null v5_event_id")
    _require(rep_ids.astype(str).str.strip().ne("").all(), "Blank v5_event_id")
    _require(ev_ids.astype(str).str.strip().ne("").all(), "Blank StrategyEvents v5_event_id")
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
    strategy["v5_confirmation_bar_index"] = conf
    strategy = strategy.sort_values(["v5_confirmation_bar_index", "v5_event_id"], kind="mergesort").reset_index(drop=True)
    representation = representation.set_index("v5_event_id").loc[strategy["v5_event_id"]].reset_index()[list(V5_1_REPRESENTATION_COLUMNS)]

    summary_ids = set(summary["zoneId"].astype(str))
    lifecycle_zone_ids = set(lifecycle["zoneId"].astype(str))
    _require(summary_ids.issubset(lifecycle_zone_ids),
             "DtfxZoneSummary zoneId missing from ZoneLifecycle")
    _require(not summary["zoneId"].isna().any() and summary["zoneId"].is_unique,
             "Missing or duplicate DtfxZoneSummary zoneId")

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
        _require(
            isinstance(holdout_warmup, (int, np.integer))
            and not isinstance(holdout_warmup, bool)
            and warmup_mode == "FEATURE_MTF_ONLY"
            and 0 < int(holdout_warmup) <= 1050,
            "Holdout positive warm-up contract is missing",
        )
        start_timestamp_raw = manifest.get("startTimestamp")
        _require(start_timestamp_raw is not None, "Holdout manifest missing startTimestamp")
        start_timestamp = int(start_timestamp_raw)
        _require(not continuous.empty, "Holdout Continuous_Observations is empty")
        cont_source_ts = pd.to_numeric(continuous["source_timestamp"], errors="raise")
        _require(
            int(cont_source_ts.min()) >= start_timestamp,
            "Holdout Continuous_Observations contains pre-startTimestamp source rows",
        )
        if not strategy.empty:
            strat_conf_ts = pd.to_numeric(strategy["v5_confirmation_timestamp"], errors="raise")
            _require(
                int(strat_conf_ts.min()) >= start_timestamp,
                "Warm-up bars produced scored Holdout candidates",
            )
        if not lifecycle.empty:
            life_src_ts = pd.to_numeric(lifecycle["createdSourceTimestamp"], errors="raise")
            _require(
                int(life_src_ts.min()) >= start_timestamp,
                "Warm-up bars produced Holdout teacher zones",
            )
        if int(holdout_warmup) >= 14:
            atr_valid = coerce_bool_series(continuous["valid_ATR_14"], "valid_ATR_14", default=None)
            first_disc = pd.to_numeric(continuous["IsDiscontinuity"].iloc[0], errors="coerce")
            if not np.isfinite(first_disc) or float(first_disc) == 0.0:
                _require(
                    bool(atr_valid.iloc[0]),
                    "First Holdout continuous row is not ATR_14-warmed despite warmupCandleCount >= 14",
                )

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
        validity = coerce_bool_series(frame[f"valid_{key}"], f"valid_{key}", default=None)
        raw = pd.to_numeric(frame[key], errors="coerce").to_numpy(dtype=np.float64, copy=True)
        raw_valid = raw[validity.to_numpy(dtype=bool)]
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
        valid = coerce_bool_series(frame[f"valid_{key}"], f"valid_{key}", default=None).to_numpy(dtype=bool)
        raw = pd.to_numeric(frame[key], errors="coerce").to_numpy(dtype=np.float64, copy=True)
        raw[~np.isfinite(raw)] = np.nan
        raw[~valid] = np.nan
        mapped = (raw - scaler.means[key]) / scaler.scales[key]
        mapped[~np.isfinite(mapped)] = 0.0
        mapped[np.isnan(mapped)] = 0.0
        values[:, col_idx] = mapped
        valid_mask[:, col_idx] = valid & np.isfinite(raw)
    return values


def build_synthetic_v51_folder(
    folder: str | Path,
    symbol: str,
    n_cont: int,
    base_ts: int,
    warmup_count: int,
    ev_bars: Sequence[int],
    zone_prefix: str | None = None,
    teacher_version: str = V5_1_TEACHER_VERSION,
) -> Path:
    """Create a TS-faithful 6-file V5.1 folder on disk for synthetic tests."""
    root = Path(folder)
    root.mkdir(parents=True, exist_ok=True)
    prefix = zone_prefix or symbol
    observation_ids = [f"OBS_{symbol}_{index}" for index in range(n_cont)]
    continuous_rows = []
    for index in range(n_cont):
        timestamp = base_ts + index * 60_000
        row = {column: "" for column in CONTINUOUS_COLUMNS}
        row.update({
            "observation_id": observation_ids[index],
            "source_timestamp": timestamp,
            "observation_timestamp": timestamp + 60_000,
            "open": 100.0 + index * 0.1,
            "high": 101.0 + index * 0.1,
            "low": 99.0 + index * 0.1,
            "close": 100.2 + index * 0.1,
            "volume": 10.0 + index,
            "symbol": symbol,
            "timeframe": "1m",
            "data_quality": "VALID",
        })
        for key in ML1_CONFIG_D_KEYS:
            row[key] = 0.0 if key == "IsDiscontinuity" else float((index % 17) + 1) / 10.0
            row[f"valid_{key}"] = "true"
        for timeframe in ("3m", "5m"):
            candle_open = 100.0 + index * 0.1
            candle_close = candle_open + (0.25 if index % 2 == 0 else -0.25)
            row[f"context{timeframe}"] = json.dumps({
                "timeframe": timeframe,
                "isAvailable": True,
                "availabilityStatus": "AVAILABLE_VALID",
                "contextAgeMs": 0,
                "lastCompletedCandle": {
                    "open": candle_open,
                    "high": max(candle_open, candle_close) + 0.1,
                    "low": min(candle_open, candle_close) - 0.1,
                    "close": candle_close,
                    "volume": 10.0 + index,
                },
            }, sort_keys=True)
            row[f"htf{timeframe}Diagnostic"] = "{}"
        continuous_rows.append(row)

    representation_rows = []
    strategy_rows = []
    for event_index, confirmation_bar in enumerate(ev_bars):
        direction = 1 if event_index % 2 == 0 else -1
        conf_ts = base_ts + confirmation_bar * 60_000
        representation = {column: "0" for column in V5_1_REPRESENTATION_COLUMNS}
        representation.update({
            "tierA_observation_id": observation_ids[confirmation_bar],
            "tierA_atr_14": str(1.0 + event_index * 0.01),
            "tierA_exhaustion_14": "0.1", "tierA_exhaustion_14_valid": "1",
            "tierA_exhaustion_20": "0.1", "tierA_exhaustion_20_valid": "1",
            "tierA_vcs_ratio_360": str(0.5 + event_index * 0.01),
            "tierA_vcs_zscore_360": str(event_index * 0.1),
            "tierA_vcs_regime_360": "1", "tierA_vcs_valid": "1",
            "tierA_vam_center_dist_atr": str(direction * 0.2),
            "tierA_vam_slope_3_atr": str(direction * 0.1),
            "tierA_vam_efficiency": "0.5", "tierA_vam_adx_14": "20",
            "tierA_vam_di_spread_14": str(direction * 5),
            "tierA_vam_rsi_14": "55", "tierA_vam_trend": "1" if direction > 0 else "-1",
            "tierA_vam_valid": "1",
            "tierA_sma_20_dist_atr": str(direction * 0.2),
            "tierA_sma_50_dist_atr": str(direction * 0.3),
            "tierA_sma_200_dist_atr": str(direction * 0.4),
            "tierA_sma_20_above_50": "1" if direction > 0 else "0",
            "tierA_sma_50_above_200": "1" if direction > 0 else "0",
            "tierA_sma_valid": "1",
            "tierA_macd_line_atr": str(direction * 0.2),
            "tierA_macd_signal_atr": "0",
            "tierA_macd_hist_atr": str(direction * (0.1 + event_index * 0.01)),
            "tierA_macd_valid": "1",
            "tierA_bb_width_20": str(0.5 + event_index * 0.02),
            "tierA_bb_pctb_20": str(0.35 + event_index * 0.01), "tierA_bb_valid": "1",
            "tierA_context_3m_available": "1", "tierA_context_3m_status": "AVAILABLE_VALID",
            "tierA_context_5m_available": "1", "tierA_context_5m_status": "AVAILABLE_VALID",
            "v5_event_id": f"EV_{prefix}_{event_index}",
            "v5_phl_zone_id": f"PHL_{prefix}_{event_index}",
            "v5_phl_retest_episode_id": f"EP_{prefix}_{event_index}",
            "v5_phl_timeframe": "1m",
            "v5_phl_zone_side": "PHL_BUY_ZONE" if direction > 0 else "PHL_SELL_ZONE",
            "v5_phl_direction": "bull" if direction > 0 else "bear",
            "v5_phl_zone_top": "101", "v5_phl_zone_bot": "99",
            "v5_phl_zone_width_atr": "2", "v5_phl_retest_count": "1",
            "v5_phl_zone_age_base_bars": "10", "v5_phl_zone_age_native_bars": "10",
            "v5_touch_depth_norm_raw": "0.2", "v5_touch_depth_norm_clamped": "0.2",
            "v5_close_depth_norm_raw": "0.1", "v5_close_depth_norm_clamped": "0.1",
            "v5_entry_confirmation": "1", "v5_entry_confirmation_score": "1",
            "v5_confirmation_bar_index": str(confirmation_bar),
            "v5_confirmation_timestamp": str(conf_ts),
            "v5_best_overlap_ds_zone_id": "", "v5_best_overlap_ds_timeframe": "",
        })
        representation_rows.append(representation)
        strategy = {
            "symbol": symbol,
            "timeframe": "1m",
            "event_role": "TRADE_CANDIDATE",
            "outcome_eligible": "true",
            **representation,
            "entry_bar_index": str(confirmation_bar + 1),
            "entry_time": str(conf_ts + 60_000),
            "entry_price": "100",
            "atr_at_confirmation": "1",
            "stop_price": "99",
            "target_price": "102",
            "phl_leg_terminal_bar_index": "",
            "phl_leg_terminal_reason": "NONE",
            "observation_cutoff_bar_index": str(confirmation_bar + 5),
        }
        for horizon in (60, 120, 180):
            outcome = 0.4 if event_index % 2 == 0 else -0.3
            strategy.update({
                f"exit_price_{horizon}": "101" if outcome > 0 else "99",
                f"net_r_{horizon}": str(outcome),
                f"outcome_{horizon}": "TARGET_HIT" if outcome > 0 else "STOP_HIT",
                f"resolved_bar_index_{horizon}": str(confirmation_bar + min(horizon, 5)),
                f"censored_{horizon}": "0",
                f"censor_reason_{horizon}": "NONE",
            })
        strategy_rows.append(strategy)

    zone_id = f"DTFX_{prefix}_ZONE_0"
    created_bar = max(1, (ev_bars[0] if ev_bars else 10) - 5)
    created_ts = base_ts + created_bar * 60_000
    terminal_bar = created_bar + 4
    terminal_ts = base_ts + terminal_bar * 60_000
    lifecycle_rows = [
        {
            "lifecycleId": f"LC_{prefix}_0",
            "zoneId": zone_id,
            "symbol": symbol,
            "source": "DTFX_STRICTCBC",
            "zoneTimeframe": "5m",
            "zoneSide": "DEMAND",
            "zoneDirection": "bull",
            "eventType": "CREATED",
            "eventDirection": "bull",
            "zoneActivity": "ACTIVE",
            "eventRole": "STRUCTURAL_CONTEXT",
            "outcomeEligible": "false",
            "retestCount": "0",
            "retestEpisodeId": "",
            "zoneTop": "101",
            "zoneBot": "99",
            "createdSourceTimestamp": str(created_ts),
            "createdConfirmationTimestamp": str(created_ts),
            "confirmationTimestamp": str(created_ts),
            "createdBaseBarIndex": str(created_bar),
            "confirmationBaseBarIndex": str(created_bar),
            "createdNativeBarIndex": str(created_bar),
            "confirmationNativeBarIndex": str(created_bar),
            "zoneAgeBaseBars": "0",
            "zoneAgeNativeBars": "0",
            "touchDepthNormRaw": "0",
            "touchDepthNormClamped": "0",
            "closeDepthNormRaw": "0",
            "closeDepthNormClamped": "0",
            "atr14Valid": "true",
            "zoneWidthAtr": "2",
            "supersededByZoneId": "",
            "phlLegId": "",
            "mitigationStatus": "UNMITIGATED",
            "isMitigated": "false",
            "mitigatedBaseBarIndex": "",
            "mitigatedTimestamp": "",
            "mitigationDepthRaw": "",
            "bodyMitigationPrice": "",
            "mitigationThreshold": "0.5",
        },
        {
            "lifecycleId": f"LC_{prefix}_1",
            "zoneId": zone_id,
            "symbol": symbol,
            "source": "DTFX_STRICTCBC",
            "zoneTimeframe": "5m",
            "zoneSide": "DEMAND",
            "zoneDirection": "bull",
            "eventType": "MITIGATED",
            "eventDirection": "bull",
            "zoneActivity": "COMPLETED_MITIGATED",
            "eventRole": "STRUCTURAL_CONTEXT",
            "outcomeEligible": "false",
            "retestCount": "0",
            "retestEpisodeId": "",
            "zoneTop": "101",
            "zoneBot": "99",
            "createdSourceTimestamp": str(created_ts),
            "createdConfirmationTimestamp": str(created_ts),
            "confirmationTimestamp": str(terminal_ts),
            "createdBaseBarIndex": str(created_bar),
            "confirmationBaseBarIndex": str(terminal_bar),
            "createdNativeBarIndex": str(created_bar),
            "confirmationNativeBarIndex": str(terminal_bar),
            "zoneAgeBaseBars": str(terminal_bar - created_bar),
            "zoneAgeNativeBars": str(terminal_bar - created_bar),
            "touchDepthNormRaw": "0.6",
            "touchDepthNormClamped": "0.6",
            "closeDepthNormRaw": "0.6",
            "closeDepthNormClamped": "0.6",
            "atr14Valid": "true",
            "zoneWidthAtr": "2",
            "supersededByZoneId": "",
            "phlLegId": "",
            "mitigationStatus": "MITIGATED",
            "isMitigated": "true",
            "mitigatedBaseBarIndex": str(terminal_bar),
            "mitigatedTimestamp": str(terminal_ts),
            "mitigationDepthRaw": "0.6",
            "bodyMitigationPrice": "99.8",
            "mitigationThreshold": "0.5",
        },
    ]
    summary_rows = [
        {
            "zoneId": zone_id,
            "symbol": symbol,
            "phlLegId": "",
            "zoneTimeframe": "5m",
            "zoneSide": "DEMAND",
            "zoneDirection": "bull",
            "zoneTop": "101",
            "zoneBot": "99",
            "fib05": "100",
            "createdBaseBarIndex": str(created_bar),
            "createdConfirmationTimestamp": str(created_ts),
            "terminalBaseBarIndex": str(terminal_bar),
            "terminalTimestamp": str(terminal_ts),
            "retestCountWithinLeg": "0",
            "mitigation_status": "MITIGATED",
            "is_mitigated": "true",
            "mitigated_base_bar_index": str(terminal_bar),
            "mitigated_timestamp": str(terminal_ts),
            "mitigation_depth_raw": "0.6",
            "mitigation_threshold": "0.5",
            "termination_reason": "COMPLETED_MITIGATED",
        }
    ]

    continuous = pd.DataFrame(continuous_rows, columns=CONTINUOUS_COLUMNS)
    lifecycle = pd.DataFrame(lifecycle_rows, columns=V5_1_ZONE_LIFECYCLE_COLUMNS)
    summary = pd.DataFrame(summary_rows, columns=V5_1_DTFX_ZONE_SUMMARY_COLUMNS)
    representation = pd.DataFrame(representation_rows, columns=V5_1_REPRESENTATION_COLUMNS)
    strategy = pd.DataFrame(strategy_rows, columns=V5_1_STRATEGY_EVENT_COLUMNS)
    file_frames = {
        f"{symbol}_Continuous_Observations.csv": continuous,
        f"{symbol}_ZoneLifecycle.csv": lifecycle,
        f"{symbol}_DtfxZoneSummary.csv": summary,
        f"{symbol}_Representation_Features.csv": representation,
        f"{symbol}_StrategyEvents.csv": strategy,
    }
    for filename, frame in file_frames.items():
        frame.to_csv(root / filename, index=False)
    checksums = {filename: _sha256(root / filename) for filename in file_frames}
    manifest = {
        "datasetVersion": 5,
        "representationSchemaVersion": "MLR1_REPRESENTATION_V5_1",
        "modelInputSchemaVersion": "MLR1_MODEL_INPUT_V5_1",
        "lifecycleSchemaVersion": "MLR1_LIFECYCLE_V5_1",
        "zoneSummarySchemaVersion": "MLR1_DTFX_ZONE_SUMMARY_V5_1",
        "teacherVersion": teacher_version,
        "v51MitigationConfig": {"triggerRule": "BODY_FIB05"},
        "v5OutcomeAndCensoringAccounting": {
            "candidateAccounting": {"crossLegOutcomeCount": 0},
            "dtfxReducerSummary": {
                "crossLegLifecycleOrOutcomeCount": 0,
                "totalZonesCreated": 1,
                "zonesCompletedBrokenBeforeBoundary": 0,
                "zonesCompletedMitigated": 1,
                "zonesCensoredByLegEnded": 0,
                "zonesCensoredByGapReset": 0,
                "zonesCensoredByEviction": 0,
                "zonesCensoredByEndOfStream": 0,
            },
        },
        "v5PipelineSettings": {
            "warmupCandleCount": warmup_count,
            "warmupMode": "FEATURE_MTF_ONLY" if warmup_count else "NONE",
            **(
                {"phlEngine": V5_2_PHL_ENGINE, "largeCandleSplit": V5_2_LARGE_CANDLE_SPLIT}
                if teacher_version == V5_2_TEACHER_VERSION
                else {}
            ),
        },
        "startTimestamp": base_ts,
        "fileChecksums": checksums,
    }
    (root / f"{symbol}_Manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )
    return root


def _rehash_manifest(folder: Path, symbol: str) -> None:
    manifest_path = folder / f"{symbol}_Manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for filename in list(manifest["fileChecksums"].keys()):
        manifest["fileChecksums"][filename] = _sha256(folder / filename)
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")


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

    with tempfile.TemporaryDirectory() as temporary_directory:
        tmp = Path(temporary_directory)

        # Positive sanity baseline with lowercase TS booleans & numeric tierA_vam_trend
        baseline_dir = build_synthetic_v51_folder(
            tmp / "baseline", "SOLUSDT", n_cont=40, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 20),
        )
        baseline_res = audit_v51_folder(baseline_dir, split_name="Discovery")
        scaler = fit_train_scalers(baseline_res.continuous)
        scaled = transform_train_only(baseline_res.continuous, scaler)
        _require(scaled.shape == (40, len(ML1_CONFIG_D_KEYS)), "Unexpected scaled matrix shape")

        strictcbc_dir = build_synthetic_v51_folder(
            tmp / "strictcbc_v52", "SOLUSDT", n_cont=40, base_ts=1_700_000_300_000,
            warmup_count=0, ev_bars=(10, 20), teacher_version=V5_2_TEACHER_VERSION,
        )
        strictcbc_res = audit_v51_folder(strictcbc_dir, split_name="Discovery")
        _require(len(strictcbc_res.continuous) == 40, "V5.2 StrictCBC fixture did not pass E2 audit")

        # 1. Manifest checksum mismatch on real 6-file folder
        chk_dir = build_synthetic_v51_folder(
            tmp / "bad_checksum", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        cont_path = chk_dir / "SOLUSDT_Continuous_Observations.csv"
        cont_path.write_text(cont_path.read_text(encoding="utf-8") + "\n", encoding="utf-8")
        reject("checksum mismatch", lambda: audit_v51_folder(chk_dir))

        # 2. Bad header / swapped column order on real 6-file folder
        hdr_dir = build_synthetic_v51_folder(
            tmp / "bad_header", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        rep_path = hdr_dir / "SOLUSDT_Representation_Features.csv"
        rep_df = pd.read_csv(rep_path, keep_default_na=False)
        swapped = list(rep_df.columns)
        swapped[0], swapped[1] = swapped[1], swapped[0]
        rep_df[swapped].to_csv(rep_path, index=False)
        _rehash_manifest(hdr_dir, "SOLUSDT")
        reject("bad column order", lambda: audit_v51_folder(hdr_dir))

        # 3. Bad boolean mask value on real 6-file folder
        bool_dir = build_synthetic_v51_folder(
            tmp / "bad_bool", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        c_path = bool_dir / "SOLUSDT_Continuous_Observations.csv"
        c_df = pd.read_csv(c_path, keep_default_na=False)
        c_df["valid_ATR_14"] = c_df["valid_ATR_14"].astype(object)
        c_df.loc[0, "valid_ATR_14"] = "maybe"
        c_df.to_csv(c_path, index=False)
        _rehash_manifest(bool_dir, "SOLUSDT")
        reject("bad boolean mask", lambda: audit_v51_folder(bool_dir))

        # 4. Non-empty non-finite invalid cell (valid=false + "NaN")
        inv_dir = build_synthetic_v51_folder(
            tmp / "bad_invalid_cell", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        inv_path = inv_dir / "SOLUSDT_Continuous_Observations.csv"
        inv_df = pd.read_csv(inv_path, keep_default_na=False)
        inv_df["valid_ATR_14"] = inv_df["valid_ATR_14"].astype(object)
        inv_df["ATR_14"] = inv_df["ATR_14"].astype(object)
        inv_df.loc[0, "valid_ATR_14"] = "false"
        inv_df.loc[0, "ATR_14"] = "NaN"
        inv_df.to_csv(inv_path, index=False)
        _rehash_manifest(inv_dir, "SOLUSDT")
        reject("bad invalid feature cell", lambda: audit_v51_folder(inv_dir))

        # 5. Tier-C / mitigation leak in Representation schema
        reject("Tier-C/X leak", lambda: assert_three_category_separation(("net_r_60",)))
        reject("mitigation/X leak", lambda: assert_three_category_separation(("mitigation_status",)))

        # 6. Duplicate v5_event_id on real 6-file folder
        dup_dir = build_synthetic_v51_folder(
            tmp / "dup_id", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        for fname in ("SOLUSDT_Representation_Features.csv", "SOLUSDT_StrategyEvents.csv"):
            fpath = dup_dir / fname
            fdf = pd.read_csv(fpath, keep_default_na=False)
            fdf.loc[1, "v5_event_id"] = fdf.loc[0, "v5_event_id"]
            fdf.to_csv(fpath, index=False)
        _rehash_manifest(dup_dir, "SOLUSDT")
        reject("duplicate IDs", lambda: audit_v51_folder(dup_dir))

        # 7. Missing/blank v5_event_id on real 6-file folder
        miss_dir = build_synthetic_v51_folder(
            tmp / "missing_id", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        for fname in ("SOLUSDT_Representation_Features.csv", "SOLUSDT_StrategyEvents.csv"):
            fpath = miss_dir / fname
            fdf = pd.read_csv(fpath, keep_default_na=False)
            fdf.loc[1, "v5_event_id"] = ""
            fdf.to_csv(fpath, index=False)
        _rehash_manifest(miss_dir, "SOLUSDT")
        reject("missing IDs", lambda: audit_v51_folder(miss_dir))

        # 8. Interval overlap rejection
        reject("train/val overlap", lambda: assert_zero_interval_overlap(
            pd.DataFrame({"observation_cutoff_bar_index": [300]}),
            pd.DataFrame({"v5_confirmation_bar_index": [350]}),
            seq_length=60,
        ))

        # 9. Holdout warm-up violations on real 6-file folders (missing/0 warmup & pre-start candidate)
        cold_hold_dir = build_synthetic_v51_folder(
            tmp / "cold_holdout", "SOLUSDT", n_cont=30, base_ts=1_700_008_000_000,
            warmup_count=0, ev_bars=(10, 18),
        )
        reject("Holdout missing warm-up", lambda: audit_v51_folder(cold_hold_dir, split_name="Holdout"))

        leak_hold_dir = build_synthetic_v51_folder(
            tmp / "warmup_leak_holdout", "SOLUSDT", n_cont=30, base_ts=1_700_008_000_000,
            warmup_count=15, ev_bars=(10, 18),
        )
        s_path = leak_hold_dir / "SOLUSDT_StrategyEvents.csv"
        s_df = pd.read_csv(s_path, keep_default_na=False)
        s_df["v5_confirmation_timestamp"] = s_df["v5_confirmation_timestamp"].astype(object)
        s_df.loc[0, "v5_confirmation_timestamp"] = str(1_700_008_000_000 - 60_000)
        s_df.to_csv(s_path, index=False)
        r_path = leak_hold_dir / "SOLUSDT_Representation_Features.csv"
        r_df = pd.read_csv(r_path, keep_default_na=False)
        r_df["v5_confirmation_timestamp"] = r_df["v5_confirmation_timestamp"].astype(object)
        r_df.loc[0, "v5_confirmation_timestamp"] = str(1_700_008_000_000 - 60_000)
        r_df.to_csv(r_path, index=False)
        _rehash_manifest(leak_hold_dir, "SOLUSDT")
        reject("warm-up scored candidate", lambda: audit_v51_folder(leak_hold_dir, split_name="Holdout"))

        # 10. Cold Holdout first row despite warmupCandleCount >= 14
        cold_atr_dir = build_synthetic_v51_folder(
            tmp / "cold_atr_holdout", "SOLUSDT", n_cont=30, base_ts=1_700_008_000_000,
            warmup_count=15, ev_bars=(10, 18),
        )
        cold_atr_path = cold_atr_dir / "SOLUSDT_Continuous_Observations.csv"
        cold_atr_df = pd.read_csv(cold_atr_path, keep_default_na=False)
        cold_atr_df["valid_ATR_14"] = cold_atr_df["valid_ATR_14"].astype(object)
        cold_atr_df["IsDiscontinuity"] = cold_atr_df["IsDiscontinuity"].astype(object)
        cold_atr_df.loc[0, "valid_ATR_14"] = "false"
        cold_atr_df.loc[0, "IsDiscontinuity"] = "0"
        cold_atr_df.to_csv(cold_atr_path, index=False)
        _rehash_manifest(cold_atr_dir, "SOLUSDT")
        reject("cold Holdout ATR_14", lambda: audit_v51_folder(cold_atr_dir, split_name="Holdout"))

        # 11. Discovery / Holdout zone ID collision across two real 6-file folders
        disc_dir = build_synthetic_v51_folder(
            tmp / "disc_col", "SOLUSDT", n_cont=30, base_ts=1_700_000_100_000,
            warmup_count=0, ev_bars=(10, 18), zone_prefix="SHARED",
        )
        hold_dir = build_synthetic_v51_folder(
            tmp / "hold_col", "SOLUSDT", n_cont=30, base_ts=1_700_008_000_000,
            warmup_count=15, ev_bars=(10, 18), zone_prefix="SHARED",
        )
        disc_res = audit_v51_folder(disc_dir, split_name="Discovery")
        hold_res = audit_v51_folder(hold_dir, split_name="Holdout")
        reject("Discovery/Holdout ID collision", lambda: _require(
            not (set(disc_res.lifecycle["zoneId"].astype(str)) & set(hold_res.lifecycle["zoneId"].astype(str))),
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
        print(f"E2D synthetic negative tests passed: {count}/13")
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
