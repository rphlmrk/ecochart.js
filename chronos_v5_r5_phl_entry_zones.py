#!/usr/bin/env python3
"""Chronos V5.1 Stage E3: independent Kaggle R5 audit/model harness."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import tempfile
import sys
from pathlib import Path as _Path

if _Path("/kaggle/working").is_dir() and "/kaggle/working" not in sys.path:
    sys.path.insert(0, "/kaggle/working")

import numpy as np
import pandas as pd

from chronos_v5_data import (
    ML1_CONFIG_D_KEYS,
    CONTINUOUS_COLUMNS,
    TrainOnlyScaler,
    V5_1_REPRESENTATION_COLUMNS,
    V5_1_STRATEGY_EVENT_COLUMNS,
    V5_1_ZONE_LIFECYCLE_COLUMNS,
    V5_1_DTFX_ZONE_SUMMARY_COLUMNS,
    assert_interval_purging,
    assert_zero_interval_overlap,
    audit_v51_folder,
    coerce_bool_series,
    e2_synthetic_negative_tests,
    fit_train_scalers,
    transform_train_only,
)


FRICTION_R = 0.05
HORIZONS = (60, 120, 180)
CENSOR_REASONS = (
    "PHL_LEG_BROKEN",
    "PHL_LEG_SUPERSEDED",
    "GAP_RESET",
    "END_OF_STREAM",
)
LOGISTIC_L2 = 50.0
LOGISTIC_STEPS = 1200
LOGISTIC_LEARNING_RATE = 0.15
R5C_EXCLUDED_BASE_KEYS = frozenset({
    # Raw price / ATR / volume levels (non-stationary across price regimes)
    "ATR_14", "ATR_20",
    "BodySize", "CandleRange", "UpperWick", "LowerWick",
    "RollingHighestHigh_5", "RollingHighestHigh_10",
    "RollingHighestHigh_20", "RollingHighestHigh_50",
    "RollingLowestLow_5", "RollingLowestLow_10",
    "RollingLowestLow_20", "RollingLowestLow_50",
    "RollingRangeWidth_5", "RollingRangeWidth_10",
    "RollingRangeWidth_20", "RollingRangeWidth_50",
    "Volume", "LogVolume", "SignedVolume_20",
    # Clock-minute & raw un-encoded time features (keep Sin/Cos Hour & Day)
    "MinuteOfHour", "SinMinuteOfHour", "CosMinuteOfHour",
    "HourOfDay", "DayOfWeek",
    # Constant / sparse source-quality flags
    "IsSourceValid", "IsValidOHLCV", "IsDiscontinuity",
    "IsDuplicateTimestamp", "IsOutOfOrder", "IsUnexpectedInterval",
    "IsInvalidIndex", "IsSynthetic", "HasDataGap",
    "HasExpectedPreviousTimestamp", "HasPreviousCandle", "TimeDeltaSeconds",
})
DIRECTIONAL_INTERACTION_KEYS = (
    "EMA_9_Slope_3",
    "SMA_50_Distance",
    "SMA_200_Distance",
    "VAM_Slope_3_ATR",
    "VAM_DI_Spread_14",
    "MACD_Hist_ATR",
    "Momentum_10",
    "Return_5",
)
MODEL_CATEGORICAL_COLUMNS = (
    "tierA_vam_trend", "tierA_vcs_regime_360", "tierA_context_3m_status",
    "tierA_context_5m_status", "v5_phl_timeframe", "v5_phl_zone_side",
    "v5_phl_direction",
)
MODEL_EXCLUDED_COLUMNS = {
    # Identity / timestamp keys
    "tierA_observation_id", "v5_event_id", "v5_phl_zone_id",
    "v5_phl_retest_episode_id", "v5_confirmation_bar_index",
    "v5_confirmation_timestamp",
    # Raw PHL price levels
    "v5_phl_zone_top", "v5_phl_zone_bot",
    # Monotonic cumulative since-start-of-export counters
    "v5_historical_demand_break_count", "v5_historical_supply_break_count",
    "v5_historical_dtfx_leg_ended_count",
    "v5_historical_mitigated_demand_count", "v5_historical_mitigated_supply_count",
    # Redundant numeric tierA_* copies already represented by ML1_CONFIG_D
    "tierA_atr_14",
    "tierA_exhaustion_14", "tierA_exhaustion_14_valid",
    "tierA_exhaustion_20", "tierA_exhaustion_20_valid",
    "tierA_vcs_ratio_360", "tierA_vcs_zscore_360", "tierA_vcs_valid",
    "tierA_vam_center_dist_atr", "tierA_vam_slope_3_atr",
    "tierA_vam_efficiency", "tierA_vam_adx_14",
    "tierA_vam_di_spread_14", "tierA_vam_rsi_14", "tierA_vam_valid",
    "tierA_sma_20_dist_atr", "tierA_sma_50_dist_atr", "tierA_sma_200_dist_atr",
    "tierA_sma_20_above_50", "tierA_sma_50_above_200", "tierA_sma_valid",
    "tierA_macd_line_atr", "tierA_macd_signal_atr",
    "tierA_macd_hist_atr", "tierA_macd_valid",
    "tierA_bb_width_20", "tierA_bb_pctb_20", "tierA_bb_valid",
}
CONTEXT_NUMERIC_KEYS = (
    "isAvailable",
    "isWarmupComplete",
    "contextAgeMs",
    "features.ATR_14_Normalized",
    "features.EMA_9_Distance",
    "features.EMA_9_Slope_3",
    "features.EMA_20_Distance",
    "features.EMA_20_Slope_3",
    "features.SMA_50_Distance",
    "features.SMA_200_Distance",
    "features.VAM_Center_Dist_ATR",
    "features.VAM_Slope_3_ATR",
    "features.VAM_ADX_14",
    "features.VAM_DI_Spread_14",
    "features.VAM_RSI_14",
    "features.VAM_Trend",
    "features.MACD_Hist_ATR",
    "features.BB_PctB_20",
    "features.BB_Width_20",
    "features.Momentum_10",
    "features.Return_5",
    "features.CloseLocation",
    "features.RelativeVolume_20",
)
TIER_A_RULE_FEATURES = (
    "tierA_atr_14", "tierA_vcs_ratio_360", "tierA_vcs_zscore_360",
    "tierA_vam_adx_14", "tierA_vam_rsi_14", "tierA_sma_20_dist_atr",
    "tierA_sma_50_dist_atr", "tierA_sma_200_dist_atr",
    "tierA_macd_hist_atr", "tierA_bb_pctb_20", "tierA_bb_width_20",
)
TIER_A_VALIDITY = {
    "tierA_atr_14": "tierA_atr_14_valid",
    "tierA_vcs_ratio_360": "tierA_vcs_valid",
    "tierA_vcs_zscore_360": "tierA_vcs_valid",
    "tierA_vam_adx_14": "tierA_vam_valid",
    "tierA_vam_rsi_14": "tierA_vam_valid",
    "tierA_sma_20_dist_atr": "tierA_sma_valid",
    "tierA_sma_50_dist_atr": "tierA_sma_valid",
    "tierA_sma_200_dist_atr": "tierA_sma_valid",
    "tierA_macd_hist_atr": "tierA_macd_valid",
    "tierA_bb_pctb_20": "tierA_bb_valid",
    "tierA_bb_width_20": "tierA_bb_valid",
}


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _coerce_bool_series(values: pd.Series, name: str,
                        default: bool = False) -> pd.Series:
    return coerce_bool_series(values, name, default=default)


def horizon_metrics(events: pd.DataFrame, horizon: int) -> dict:
    if events.empty:
        return {
            "horizon": horizon,
            "candidate_count": 0,
            "resolved_count": 0,
            "censored_count": 0,
            "resolved_win_rate_after_cost": None,
            "resolved_expectancy_after_cost_r": None,
            "resolved_profit_factor_after_cost": None,
            "censoring_aware_ev_floor_0": None,
            "censor_reasons": {},
            "sequential_non_overlapping": {
                "trade_count": 0,
                "total_net_r_after_cost": 0.0,
                "max_drawdown_r": 0.0,
            },
        }
    net_col = f"net_r_{horizon}"
    censored_col = f"censored_{horizon}"
    resolved_bar_col = f"resolved_bar_index_{horizon}"
    is_censored = _coerce_bool_series(events[censored_col], censored_col, default=True)
    resolved = events.loc[~is_censored].copy()
    net = pd.to_numeric(resolved[net_col], errors="coerce").to_numpy(dtype=np.float64)
    net = net[np.isfinite(net)]
    censor_counts = {}
    if f"censor_reason_{horizon}" in events:
        raw_counts = events.loc[is_censored, f"censor_reason_{horizon}"].value_counts(dropna=False)
        censor_counts = {str(k): int(v) for k, v in raw_counts.items()}

    net_after_cost = net - FRICTION_R
    wins = net_after_cost > 0.0
    pos = float(net_after_cost[net_after_cost > 0].sum())
    neg = float(abs(net_after_cost[net_after_cost < 0].sum()))
    profit_factor = pos / neg if neg > 0 else None

    seq_frame = resolved.sort_values(["entry_bar_index", "v5_event_id"], kind="mergesort")
    busy_until = -1
    seq = []
    for _, row in seq_frame.iterrows():
        entry = int(pd.to_numeric(row["entry_bar_index"], errors="raise"))
        value = float(pd.to_numeric(row[net_col], errors="coerce"))
        if entry <= busy_until or not np.isfinite(value):
            continue
        seq.append(float(value) - FRICTION_R)
        exit_bar = (
            pd.to_numeric(row[resolved_bar_col], errors="coerce")
            if resolved_bar_col in row else np.nan
        )
        busy_until = int(exit_bar) if np.isfinite(exit_bar) else entry + horizon - 1
    seq_arr = np.asarray(seq, dtype=np.float64)
    cum = np.cumsum(seq_arr) if len(seq_arr) else np.asarray([], dtype=np.float64)
    peak = np.maximum.accumulate(np.insert(cum, 0, 0.0))[1:] if len(cum) else np.asarray([], dtype=np.float64)
    max_drawdown = float(np.max(peak - cum)) if len(cum) else 0.0

    return {
        "horizon": horizon,
        "candidate_count": int(len(events)),
        "resolved_count": int(len(net)),
        "censored_count": int(is_censored.sum()),
        "resolved_win_rate_after_cost": round(float(wins.mean()), 6) if len(wins) else None,
        "resolved_expectancy_after_cost_r": round(float(net_after_cost.mean()), 6) if len(net_after_cost) else None,
        "resolved_profit_factor_after_cost": profit_factor,
        "censoring_aware_ev_floor_0": round(float(net_after_cost.sum()) / len(events), 6),
        "censor_reasons": censor_counts,
        "sequential_non_overlapping": {
            "trade_count": int(len(seq_arr)),
            "total_net_r_after_cost": round(float(seq_arr.sum()), 6) if len(seq_arr) else 0.0,
            "max_drawdown_r": round(max_drawdown, 6),
        },
    }


def r5a_baseline(events: pd.DataFrame) -> dict:
    timeframes = sorted(events["v5_phl_timeframe"].astype(str).unique())
    aligned_n = pd.to_numeric(events["v5_aligned_active_ds_count"], errors="coerce").fillna(0).astype(int)
    opposed_n = pd.to_numeric(events["v5_opposed_active_ds_count"], errors="coerce").fillna(0).astype(int)
    result = {}
    for timeframe in timeframes:
        timeframe_mask = events["v5_phl_timeframe"].astype(str) == timeframe
        sub = events.loc[timeframe_mask]
        zero_overlap = events.loc[timeframe_mask & (aligned_n + opposed_n == 0)]
        result[f"PHL_{timeframe}"] = {
            "all": {str(h): horizon_metrics(sub, h) for h in HORIZONS},
            "zero_dtfx_overlap": {
                str(h): horizon_metrics(zero_overlap, h) for h in HORIZONS
            },
        }
    return result


def r5b_dtfx_ablation(events: pd.DataFrame, zone_summary: pd.DataFrame | None = None,
                      zone_summary_scope: str = "split_scoped") -> dict:
    aligned = pd.to_numeric(events["v5_aligned_active_ds_count"], errors="coerce").fillna(0).astype(int)
    opposed = pd.to_numeric(events["v5_opposed_active_ds_count"], errors="coerce").fillna(0).astype(int)
    mitigated = (
        pd.to_numeric(events["v5_historical_mitigated_demand_count"], errors="coerce").fillna(0).astype(int)
        + pd.to_numeric(events["v5_historical_mitigated_supply_count"], errors="coerce").fillna(0).astype(int)
    )
    variants = {
        "no_dtfx_overlap": events[(aligned + opposed) == 0],
        "aligned_active_unmitigated_overlap": events[aligned > 0],
        "opposed_only_active_ds_overlap": events[(aligned == 0) & (opposed > 0)],
        "causal_historical_mitigated_counts": events[mitigated > 0],
    }
    result = {
        name: {str(h): horizon_metrics(frame, h) for h in HORIZONS}
        for name, frame in variants.items()
    }
    if zone_summary is not None:
        summary_block = {
            "scope": zone_summary_scope,
            "zone_count": int(len(zone_summary)),
            "termination_reasons": {
                str(key): int(value)
                for key, value in zone_summary["termination_reason"]
                .value_counts(dropna=False).items()
            },
        }
        result["zone_summary"] = summary_block
        result["offline_dtfx_summary_diagnostics"] = dict(summary_block)
    return result


def _parse_context(value: object) -> dict:
    if isinstance(value, dict):
        return value
    if not value:
        return {}
    try:
        parsed = json.loads(str(value))
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _nested_value(value: dict, path: str):
    current = value
    for key in path.split("."):
        if not isinstance(current, dict):
            return None
        current = current.get(key)
    if isinstance(current, bool):
        return float(current)
    try:
        number = float(current)
    except (TypeError, ValueError):
        return None
    return number if np.isfinite(number) else None


def _make_model_feature_spec(train_events: pd.DataFrame,
                             train_continuous: pd.DataFrame) -> dict:
    base_keys = [key for key in ML1_CONFIG_D_KEYS if key not in R5C_EXCLUDED_BASE_KEYS]
    base_indices = [ML1_CONFIG_D_KEYS.index(key) for key in base_keys]

    numeric_columns = []
    for column in V5_1_REPRESENTATION_COLUMNS:
        if column in MODEL_EXCLUDED_COLUMNS or column in MODEL_CATEGORICAL_COLUMNS:
            continue
        values = pd.to_numeric(train_events[column], errors="coerce")
        if values.notna().any():
            numeric_columns.append(column)

    categories = {}
    for column in MODEL_CATEGORICAL_COLUMNS:
        if column in train_events:
            categories[column] = sorted({
                str(value) for value in train_events[column]
                if str(value).strip()
            })

    mtf_categories = {}
    for timeframe in ("3m", "5m"):
        statuses = set()
        for value in train_continuous[f"context{timeframe}"]:
            status = _parse_context(value).get("availabilityStatus")
            if status is not None and str(status).strip():
                statuses.add(str(status))
        mtf_categories[timeframe] = sorted(statuses)

    interaction_keys = list(DIRECTIONAL_INTERACTION_KEYS)

    extra_names = [f"representation:{column}" for column in numeric_columns]
    for column, values in categories.items():
        extra_names.extend(f"representation:{column}={value}" for value in values)
    for timeframe in ("3m", "5m"):
        extra_names.extend(f"context{timeframe}:{key}" for key in CONTEXT_NUMERIC_KEYS)
        extra_names.extend(
            f"context{timeframe}:availabilityStatus={value}"
            for value in mtf_categories[timeframe]
        )
    extra_names.extend(f"interaction:dir_sign*{key}" for key in interaction_keys)
    return {
        "base_feature_keys": base_keys,
        "base_feature_indices": base_indices,
        "representation_numeric": numeric_columns,
        "representation_categories": categories,
        "mtf_categories": mtf_categories,
        "directional_interactions": interaction_keys,
        "extra_feature_names": extra_names,
    }


def _extra_feature_matrix(events: pd.DataFrame, continuous: pd.DataFrame,
                          feature_spec: dict) -> np.ndarray:
    obs_ids = continuous["observation_id"].astype(str)
    _require(obs_ids.is_unique, "Duplicate observation_id in model-input Continuous data")
    cont_by_id = continuous.set_index(obs_ids, drop=False)

    interaction_keys = tuple(feature_spec.get("directional_interactions", ()))
    interaction_vals: dict[str, dict[str, float]] = {}
    for key in interaction_keys:
        valid_col = coerce_bool_series(
            continuous[f"valid_{key}"], f"valid_{key}", default=False
        ).to_numpy(dtype=bool)
        num_col = pd.to_numeric(continuous[key], errors="coerce").to_numpy(dtype=np.float64)
        interaction_vals[key] = {
            obs_id: float(val) if (is_valid and np.isfinite(val)) else np.nan
            for obs_id, is_valid, val in zip(obs_ids, valid_col, num_col)
        }

    output = np.zeros((len(events), len(feature_spec["extra_feature_names"])), dtype=np.float64)
    for row_index, (_, event) in enumerate(events.iterrows()):
        observation_id = str(event["tierA_observation_id"])
        _require(observation_id in cont_by_id.index,
                 f"Missing Tier-A observation join for event {event['v5_event_id']}")
        cursor = 0
        for column in feature_spec["representation_numeric"]:
            value = pd.to_numeric(pd.Series([event[column]]), errors="coerce").iloc[0]
            output[row_index, cursor] = float(value) if np.isfinite(value) else np.nan
            cursor += 1
        for column, categories in feature_spec["representation_categories"].items():
            value = str(event[column])
            for category in categories:
                output[row_index, cursor] = float(value == category)
                cursor += 1
        continuous_row = cont_by_id.loc[observation_id]
        for timeframe in ("3m", "5m"):
            context = _parse_context(continuous_row[f"context{timeframe}"])
            validity_map = context.get("validity") if isinstance(context.get("validity"), dict) else {}
            for key in CONTEXT_NUMERIC_KEYS:
                if key.startswith("features."):
                    feat_name = key.split(".", 1)[1]
                    if feat_name in validity_map and validity_map.get(feat_name) is False:
                        value = None
                    else:
                        value = _nested_value(context, key)
                else:
                    value = _nested_value(context, key)
                output[row_index, cursor] = value if value is not None else np.nan
                cursor += 1
            status = str(context.get("availabilityStatus", ""))
            for category in feature_spec["mtf_categories"][timeframe]:
                output[row_index, cursor] = float(status == category)
                cursor += 1
        dir_sign = _direction_sign(event["v5_phl_direction"])
        for key in interaction_keys:
            base_val = interaction_vals[key][observation_id]
            output[row_index, cursor] = (
                float(dir_sign) * base_val
                if (dir_sign != 0 and np.isfinite(base_val))
                else np.nan
            )
            cursor += 1
        _require(cursor == output.shape[1], "Internal model feature layout mismatch")
    return output


def _model_matrix(events: pd.DataFrame, continuous: pd.DataFrame,
                  scaler: TrainOnlyScaler, model: dict) -> np.ndarray:
    continuous_ids = continuous["observation_id"].astype(str)
    _require(continuous_ids.is_unique, "Duplicate observation_id in model-input Continuous data")
    base_full = transform_train_only(continuous, scaler)
    base_indices = model["feature_spec"].get("base_feature_indices")
    base = base_full[:, base_indices] if base_indices is not None else base_full
    base_by_id = {key: base[index] for index, key in enumerate(continuous_ids)}
    event_base = []
    for _, event in events.iterrows():
        observation_id = str(event["tierA_observation_id"])
        _require(observation_id in base_by_id,
                 f"Missing Tier-A observation join for event {event['v5_event_id']}")
        event_base.append(base_by_id[observation_id])
    base_matrix = np.asarray(event_base, dtype=np.float64).reshape(len(events), -1)
    extras = _extra_feature_matrix(events, continuous, model["feature_spec"])
    means = np.asarray(model["ex_mean"], dtype=np.float64)
    scales = np.asarray(model["ex_std"], dtype=np.float64)
    extras = np.where(np.isfinite(extras), extras, means)
    extras = (extras - means) / scales
    return np.concatenate((base_matrix, extras), axis=1)


def _resolved_labels(events: pd.DataFrame, horizon: int) -> tuple[np.ndarray, np.ndarray]:
    censored = _coerce_bool_series(
        events[f"censored_{horizon}"], f"censored_{horizon}", default=True
    ).to_numpy()
    net = pd.to_numeric(events[f"net_r_{horizon}"], errors="coerce").to_numpy(dtype=np.float64)
    mask = (~censored) & np.isfinite(net)
    labels = (net[mask] - FRICTION_R > 0.0).astype(np.float64)
    return mask, labels


def _sigmoid(values: np.ndarray) -> np.ndarray:
    clipped = np.clip(values, -40.0, 40.0)
    return 1.0 / (1.0 + np.exp(-clipped))


def _fit_logistic(features: np.ndarray, labels: np.ndarray) -> tuple[np.ndarray, float]:
    _require(len(labels) >= 2 and len(np.unique(labels)) == 2,
             "R5C logistic training requires resolved H120 outcomes in both classes")
    weights = np.zeros(features.shape[1], dtype=np.float64)
    bias = 0.0
    for _ in range(LOGISTIC_STEPS):
        probabilities = _sigmoid(features @ weights + bias)
        error = probabilities - labels
        weights -= LOGISTIC_LEARNING_RATE * (
            features.T @ error / len(labels) + LOGISTIC_L2 * weights / len(labels)
        )
        bias -= LOGISTIC_LEARNING_RATE * float(error.mean())
    return weights, bias


def _select_validation_threshold(events: pd.DataFrame,
                                probabilities: np.ndarray) -> float:
    resolved_mask, _ = _resolved_labels(events, 120)
    net = pd.to_numeric(events["net_r_120"], errors="coerce").to_numpy(dtype=np.float64)
    valid_indices = np.flatnonzero(resolved_mask)
    _require(len(valid_indices) > 0, "Validation has no resolved H120 outcomes for threshold selection")
    candidate_probabilities = probabilities[valid_indices]
    candidates = np.unique(np.quantile(candidate_probabilities, np.linspace(0.0, 1.0, 101)))
    min_selected = (
        1 if len(valid_indices) < 10
        else max(10, int(0.10 * len(valid_indices)))
    )
    best_threshold = float(candidates[0])
    best_expectancy = -np.inf
    best_count = -1
    for threshold in candidates:
        selected = valid_indices[probabilities[valid_indices] >= threshold]
        if len(selected) < min_selected:
            continue
        expectancy = float(np.mean(net[selected] - FRICTION_R))
        if expectancy > best_expectancy or (
            expectancy == best_expectancy and len(selected) > best_count
        ):
            best_threshold = float(threshold)
            best_expectancy = expectancy
            best_count = len(selected)
    return best_threshold


def _tier_a_valid_mask(events: pd.DataFrame, continuous: pd.DataFrame,
                       feature: str) -> np.ndarray:
    if feature == "tierA_atr_14":
        cont = continuous.set_index(continuous["observation_id"].astype(str), drop=False)
        observation_ids = events["tierA_observation_id"].astype(str)
        missing = set(observation_ids) - set(cont.index)
        _require(not missing,
                 f"Missing Tier-A observation(s) for validity lookup: {sorted(missing)[:3]}")
        matched = cont.loc[observation_ids, "valid_ATR_14"]
        return _coerce_bool_series(matched, "valid_ATR_14").to_numpy()
    flag_column = TIER_A_VALIDITY[feature]
    return _coerce_bool_series(events[flag_column], flag_column).to_numpy()


def _rule_quantiles(train_events: pd.DataFrame, train_continuous: pd.DataFrame) -> dict:
    quantiles = {}
    for feature in TIER_A_RULE_FEATURES:
        valid = _tier_a_valid_mask(train_events, train_continuous, feature)
        values = pd.to_numeric(train_events[feature], errors="coerce").to_numpy(dtype=np.float64)
        values = values[valid & np.isfinite(values)]
        quantiles[feature] = {
            "q20": float(np.quantile(values, 0.20)) if len(values) else 0.0,
            "q80": float(np.quantile(values, 0.80)) if len(values) else 0.0,
        }
    return quantiles


def _direction_sign(value: object) -> int:
    if value is None or pd.isna(value):
        return 0
    if not isinstance(value, (bool, np.bool_)):
        try:
            numeric = float(value)
            if np.isfinite(numeric):
                if numeric > 0:
                    return 1
                if numeric < 0:
                    return -1
                return 0
        except (TypeError, ValueError):
            pass
    text = str(value).strip().upper()
    if any(token in text for token in ("BULL", "BUY", "LONG", "UP")):
        return 1
    if any(token in text for token in ("BEAR", "SELL", "SHORT", "DOWN")):
        return -1
    return 0


def _tier_a_rule_mask(events: pd.DataFrame, continuous: pd.DataFrame,
                      quantiles: dict) -> np.ndarray:
    cont_by_id = continuous.set_index(continuous["observation_id"].astype(str), drop=False)
    selected = np.zeros(len(events), dtype=bool)
    for index, (_, event) in enumerate(events.iterrows()):
        direction = _direction_sign(event["v5_phl_direction"])
        if direction == 0:
            continue
        def valid_value(feature: str) -> float | None:
            valid_flag = _tier_a_valid_mask(events.iloc[[index]], continuous, feature)[0]
            value = pd.to_numeric(pd.Series([event[feature]]), errors="coerce").iloc[0]
            if not valid_flag or not np.isfinite(value):
                return None
            return float(value)

        votes = 0
        vam_valid = bool(_coerce_bool_series(
            pd.Series([event["tierA_vam_valid"]]), "tierA_vam_valid"
        ).iloc[0])
        vam_trend = _direction_sign(event["tierA_vam_trend"])
        slope = pd.to_numeric(pd.Series([event["tierA_vam_slope_3_atr"]]), errors="coerce").iloc[0]
        if vam_valid and vam_trend == direction and np.isfinite(slope) and slope * direction > 0:
            votes += 1

        sma_valid = bool(_coerce_bool_series(
            pd.Series([event["tierA_sma_valid"]]), "tierA_sma_valid"
        ).iloc[0])
        sma_distances = [valid_value(name) for name in (
            "tierA_sma_20_dist_atr", "tierA_sma_50_dist_atr", "tierA_sma_200_dist_atr"
        )]
        if sma_valid and sum(value is not None and value * direction > 0 for value in sma_distances) >= 2:
            votes += 1

        macd_valid = bool(_coerce_bool_series(
            pd.Series([event["tierA_macd_valid"]]), "tierA_macd_valid"
        ).iloc[0])
        macd_hist = valid_value("tierA_macd_hist_atr")
        if macd_valid and macd_hist is not None and macd_hist * direction > 0:
            votes += 1

        atr = valid_value("tierA_atr_14")
        vcs = valid_value("tierA_vcs_ratio_360")
        atr_q = quantiles["tierA_atr_14"]
        vcs_q = quantiles["tierA_vcs_ratio_360"]
        if atr is not None and vcs is not None and atr_q["q20"] <= atr <= atr_q["q80"] and vcs <= vcs_q["q80"]:
            votes += 1

        bb = valid_value("tierA_bb_pctb_20")
        bb_q = quantiles["tierA_bb_pctb_20"]
        if bb is not None and bb_q["q20"] <= bb <= bb_q["q80"]:
            votes += 1

        observation_id = str(event["tierA_observation_id"])
        context_ok = True
        for timeframe in ("3m", "5m"):
            context = _parse_context(cont_by_id.loc[observation_id, f"context{timeframe}"])
            candle = context.get("lastCompletedCandle") or {}
            open_price = _nested_value({"lastCompletedCandle": candle}, "lastCompletedCandle.open")
            close_price = _nested_value({"lastCompletedCandle": candle}, "lastCompletedCandle.close")
            event_status = str(event[f"tierA_context_{timeframe}_status"])
            context_ok = context_ok and context.get("availabilityStatus") == "AVAILABLE_VALID"
            context_ok = context_ok and context.get("isAvailable") is True
            context_ok = context_ok and event_status == "AVAILABLE_VALID"
            context_ok = context_ok and open_price is not None and close_price is not None
            context_ok = context_ok and (close_price - open_price) * direction > 0
        selected[index] = context_ok and votes >= 3
    return selected


def fit_r5c_model(train_events: pd.DataFrame, validation_events: pd.DataFrame,
                  train_continuous: pd.DataFrame, validation_continuous: pd.DataFrame,
                  scaler: TrainOnlyScaler) -> dict:
    feature_spec = _make_model_feature_spec(train_events, train_continuous)
    train_extras = _extra_feature_matrix(train_events, train_continuous, feature_spec)
    ex_mean = np.zeros(train_extras.shape[1], dtype=np.float64)
    ex_std = np.ones(train_extras.shape[1], dtype=np.float64)
    for col_idx in range(train_extras.shape[1]):
        finite_col = train_extras[:, col_idx]
        finite_col = finite_col[np.isfinite(finite_col)]
        if len(finite_col) > 0:
            ex_mean[col_idx] = float(np.mean(finite_col))
            col_std = float(np.std(finite_col))
            if np.isfinite(col_std) and col_std >= 1e-12:
                ex_std[col_idx] = col_std
    model = {
        "feature_spec": feature_spec,
        "ex_mean": ex_mean.tolist(),
        "ex_std": ex_std.tolist(),
    }
    train_features = _model_matrix(train_events, train_continuous, scaler, model)
    validation_features = _model_matrix(validation_events, validation_continuous, scaler, model)
    train_mask, train_labels = _resolved_labels(train_events, 120)
    weights, bias = _fit_logistic(train_features[train_mask], train_labels)
    validation_probabilities = _sigmoid(validation_features @ weights + bias)
    threshold = _select_validation_threshold(validation_events, validation_probabilities)
    train_probabilities = _sigmoid(train_features[train_mask] @ weights + bias)
    base_feature_keys = feature_spec["base_feature_keys"]
    model.update({
        "feature_names": list(base_feature_keys) + feature_spec["extra_feature_names"],
        "weights": weights.tolist(),
        "bias": float(bias),
        "q_low": float(np.quantile(train_probabilities, 0.20)),
        "q_high": float(np.quantile(train_probabilities, 0.80)),
        "threshold": float(threshold),
        "extra_start": len(base_feature_keys),
        "rule_quantiles": _rule_quantiles(train_events, train_continuous),
        "regularization_l2": LOGISTIC_L2,
        "label_rule": "resolved H120 net_r_120 - friction_r > 0",
    })
    return model


def evaluate_r5c_model(events: pd.DataFrame, continuous: pd.DataFrame,
                       scaler: TrainOnlyScaler, frozen_model: dict) -> dict:
    features = _model_matrix(events, continuous, scaler, frozen_model)
    probabilities = _sigmoid(features @ np.asarray(frozen_model["weights"], dtype=np.float64)
                             + float(frozen_model["bias"]))
    predicted = probabilities >= float(frozen_model["threshold"])
    selected_events = events.loc[predicted]
    rules = _tier_a_rule_mask(events, continuous, frozen_model["rule_quantiles"])
    rule_events = events.loc[rules]
    return {
        "candidate_count": int(len(events)),
        "logistic": {
            "selected_count": int(predicted.sum()),
            "threshold": float(frozen_model["threshold"]),
            "probability_quantiles_train": {
                "q_low": float(frozen_model["q_low"]),
                "q_high": float(frozen_model["q_high"]),
            },
            "all_candidate_horizons": {
                str(h): horizon_metrics(events, h) for h in HORIZONS
            },
            "threshold_selected_horizons": {
                str(h): horizon_metrics(selected_events, h) for h in HORIZONS
            },
        },
        "tier_a_mtf_rules": {
            "selected_count": int(rules.sum()),
            "selection_rule": "3 of 5 valid Tier-A votes plus aligned valid 3m and 5m candles",
            "train_quantiles": frozen_model["rule_quantiles"],
            "all_candidate_horizons": {
                str(h): horizon_metrics(events, h) for h in HORIZONS
            },
            "rule_selected_horizons": {
                str(h): horizon_metrics(rule_events, h) for h in HORIZONS
            },
        },
    }


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def freeze_r5_artifacts(out_dir: Path, train_results: dict,
                        validation_results: dict, scaler: TrainOnlyScaler,
                        frozen_model: dict, purged_count: int) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "freeze_state": "FROZEN_BEFORE_HOLDOUT",
        "friction_r": FRICTION_R,
        "horizons": list(HORIZONS),
        "feature_order": frozen_model["feature_names"],
        "mtf": ["3m", "5m"],
        "purged_train_rows": int(purged_count),
        "weights": frozen_model["weights"],
        "bias": frozen_model["bias"],
        "scaler": {
            "fitted_on_split": "train",
            "means": scaler.means,
            "scales": scaler.scales,
            "valid_counts": scaler.valid_counts,
            "invalid_counts": scaler.invalid_counts,
        },
        "quantiles": {"q_low": frozen_model["q_low"], "q_high": frozen_model["q_high"]},
        "extra_scaler": {"mean": frozen_model["ex_mean"], "std": frozen_model["ex_std"]},
        "extra_start": frozen_model["extra_start"],
        "thresholds": {"r5c_prob": frozen_model["threshold"]},
        "selection_rules": {
            "rule": "max_val_resolved_expectancy_after_cost_r_H120",
            "tier_a_mtf": "3 of 5 valid Tier-A votes plus aligned valid 3m and 5m candles",
        },
        "model_feature_spec": frozen_model["feature_spec"],
        "tier_a_rule_quantiles": frozen_model["rule_quantiles"],
        "model_config": {
            "type": "deterministic_l2_logistic",
            "l2": frozen_model["regularization_l2"],
            "training_label": frozen_model["label_rule"],
            "steps": LOGISTIC_STEPS,
            "learning_rate": LOGISTIC_LEARNING_RATE,
        },
        "train_results": train_results,
        "validation_results": validation_results,
    }
    freeze_path = out_dir / "r5_freeze.json"
    freeze_path.write_text(json.dumps(payload, sort_keys=True, indent=2), encoding="utf-8")
    manifest = {
        "freeze_state": "FROZEN_BEFORE_HOLDOUT",
        "freeze_file": freeze_path.name,
        "sha256": sha256_file(freeze_path),
        "holdout_allowed": False,
    }
    manifest_path = out_dir / "r5_freeze_manifest.sha256.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def audit_discovery_holdout_isolation(discovery, holdout) -> None:
    for label, left, right in (
        ("event", set(discovery.strategy["v5_event_id"].astype(str)),
         set(holdout.strategy["v5_event_id"].astype(str))),
        ("phl_zone", set(discovery.strategy["v5_phl_zone_id"].astype(str)),
         set(holdout.strategy["v5_phl_zone_id"].astype(str))),
        ("zone", set(discovery.lifecycle["zoneId"].astype(str)),
         set(holdout.lifecycle["zoneId"].astype(str))),
    ):
        _require(not (left & right), f"Discovery/Holdout {label} ID collision")
    _require(not discovery.strategy.empty and not holdout.strategy.empty,
             "Discovery and Holdout must both contain scored candidates")
    discovery_times = pd.to_numeric(
        discovery.strategy["v5_confirmation_timestamp"], errors="raise"
    )
    holdout_times = pd.to_numeric(
        holdout.strategy["v5_confirmation_timestamp"], errors="raise"
    )
    _require(int(discovery_times.max()) < int(holdout_times.min()),
             "Discovery/Holdout scored candidate timestamp ranges overlap or are out of order")


def run_real(discovery_dir: str, validation_dir: str | None, holdout_dir: str | None,
             out_dir: str, train_frac: float = 0.70, seq_length: int = 60) -> dict:
    discovery = audit_v51_folder(discovery_dir, "Discovery")
    if validation_dir:
        validation = audit_v51_folder(validation_dir, "Validation")
        train_raw = discovery.strategy
        val_raw = validation.strategy
        train_cont = discovery.continuous
        val_cont = validation.continuous
        train_summary = discovery.summary
        train_summary_scope = "split_scoped:discovery_folder"
        val_summary = validation.summary
        val_summary_scope = "split_scoped:validation_folder"
    else:
        _require(0.0 < train_frac < 1.0, "train_frac must be strictly between 0 and 1")
        event_count = len(discovery.strategy)
        split_index = int(event_count * train_frac)
        _require(0 < split_index < event_count,
                 "Discovery dataset too small to split into Train + Validation")
        train_raw = discovery.strategy.iloc[:split_index].copy()
        val_raw = discovery.strategy.iloc[split_index:].copy()
        val_cont = discovery.continuous
        min_val_conf_ts = int(pd.to_numeric(val_raw["v5_confirmation_timestamp"], errors="raise").min())
        if not discovery.summary.empty:
            created_conf_ts = pd.to_numeric(
                discovery.summary["createdConfirmationTimestamp"], errors="coerce"
            )
            train_summary = discovery.summary.loc[created_conf_ts < min_val_conf_ts].copy()
            val_summary = discovery.summary.loc[created_conf_ts >= min_val_conf_ts].copy()
        else:
            train_summary = discovery.summary.copy()
            val_summary = discovery.summary.copy()
        train_summary_scope = f"split_scoped:createdConfirmationTimestamp<{min_val_conf_ts}"
        val_summary_scope = f"split_scoped:createdConfirmationTimestamp>={min_val_conf_ts}"

    train_surviving = assert_interval_purging(train_raw, val_raw, seq_length=seq_length)
    purged_count = int(len(train_raw) - len(train_surviving))
    assert_zero_interval_overlap(train_surviving, val_raw, seq_length=seq_length)
    _require(not train_surviving.empty, "No training candidates remain after interval purging")
    max_train_timestamp = int(pd.to_numeric(
        train_surviving["v5_confirmation_timestamp"], errors="raise"
    ).max())
    train_cont = discovery.continuous[
        pd.to_numeric(discovery.continuous["source_timestamp"], errors="raise")
        <= max_train_timestamp
    ].copy()

    train_scaler = fit_train_scalers(train_cont)
    train_results = {
        "R5A": r5a_baseline(train_surviving),
        "R5B": r5b_dtfx_ablation(train_surviving, train_summary, train_summary_scope),
    }
    validation_results = {
        "R5A": r5a_baseline(val_raw),
        "R5B": r5b_dtfx_ablation(val_raw, val_summary, val_summary_scope),
    }
    frozen_model = fit_r5c_model(
        train_surviving, val_raw, train_cont, val_cont, train_scaler
    )
    train_results["R5C"] = evaluate_r5c_model(
        train_surviving, train_cont, train_scaler, frozen_model
    )
    validation_results["R5C"] = evaluate_r5c_model(
        val_raw, val_cont, train_scaler, frozen_model
    )

    output = Path(out_dir)
    holdout_lock = output / "r5_holdout_single_shot.json"
    _require(not holdout_lock.exists(),
             "Holdout single-shot artifact already exists; refusing to alter the frozen run")
    freeze = freeze_r5_artifacts(
        output,
        train_results,
        validation_results,
        train_scaler,
        frozen_model,
        purged_count,
    )

    holdout_result = None
    if holdout_dir:
        holdout_payload = audit_v51_folder(holdout_dir, "Holdout", seq_length=seq_length)
        audit_discovery_holdout_isolation(discovery, holdout_payload)
        freeze_manifest_path = output / "r5_freeze_manifest.sha256.json"
        freeze_manifest = json.loads(freeze_manifest_path.read_text(encoding="utf-8"))
        freeze_data_path = output / freeze_manifest["freeze_file"]
        _require(sha256_file(freeze_data_path) == freeze_manifest["sha256"],
                 "Frozen artifact SHA-256 mismatch before Holdout evaluation")
        frozen_doc = json.loads(freeze_data_path.read_text(encoding="utf-8"))
        frozen_scaler = TrainOnlyScaler(
            means=frozen_doc["scaler"]["means"],
            scales=frozen_doc["scaler"]["scales"],
            valid_counts=frozen_doc["scaler"]["valid_counts"],
            invalid_counts=frozen_doc["scaler"]["invalid_counts"],
        )
        frozen_doc["feature_spec"] = frozen_doc["model_feature_spec"]
        frozen_doc["ex_mean"] = frozen_doc["extra_scaler"]["mean"]
        frozen_doc["ex_std"] = frozen_doc["extra_scaler"]["std"]
        frozen_doc["rule_quantiles"] = frozen_doc["tier_a_rule_quantiles"]
        frozen_doc["threshold"] = frozen_doc["thresholds"]["r5c_prob"]
        frozen_doc["q_low"] = frozen_doc["quantiles"]["q_low"]
        frozen_doc["q_high"] = frozen_doc["quantiles"]["q_high"]
        holdout_result = {
            "R5A": r5a_baseline(holdout_payload.strategy),
            "R5B": r5b_dtfx_ablation(holdout_payload.strategy, holdout_payload.summary),
            "R5C": evaluate_r5c_model(
                holdout_payload.strategy,
                holdout_payload.continuous,
                frozen_scaler,
                frozen_doc,
            ),
        }
        holdout_lock.write_text(json.dumps({
            "holdout_state": "ONE_SINGLE_SHOT_COMPLETED",
            "freeze_sha256": freeze_manifest["sha256"],
            "holdout": holdout_result,
        }, indent=2), encoding="utf-8")

    return {
        "purged_train_rows": purged_count,
        "freeze_manifest": freeze,
        "holdout_executed": holdout_result is not None,
    }


def _build_synthetic_v51_folder(folder: Path, symbol: str, n_cont: int,
                                base_ts: int, warmup_count: int,
                                ev_bars: tuple[int, ...]) -> None:
    folder.mkdir(parents=True, exist_ok=True)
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
            mtf_sign = 1.0 if index % 2 == 0 else -1.0
            mtf_features = {
                "ATR_14_Normalized": 0.005 + (index % 7) * 0.001,
                "EMA_9_Distance": mtf_sign * (0.1 + (index % 5) * 0.05),
                "EMA_9_Slope_3": mtf_sign * (0.05 + (index % 4) * 0.02),
                "EMA_20_Distance": mtf_sign * (0.15 + (index % 6) * 0.04),
                "EMA_20_Slope_3": mtf_sign * (0.04 + (index % 3) * 0.02),
                "SMA_50_Distance": mtf_sign * 0.2,
                "SMA_200_Distance": mtf_sign * 0.3,
                "VAM_Center_Dist_ATR": mtf_sign * 0.1,
                "VAM_Slope_3_ATR": mtf_sign * 0.08,
                "VAM_ADX_14": 22.0 + (index % 9),
                "VAM_DI_Spread_14": mtf_sign * 4.0,
                "VAM_RSI_14": 55.0 if mtf_sign > 0 else 45.0,
                "VAM_Trend": mtf_sign,
                "MACD_Hist_ATR": mtf_sign * 0.12,
                "BB_PctB_20": 0.6 if mtf_sign > 0 else 0.4,
                "BB_Width_20": 0.04 + (index % 5) * 0.005,
                "Momentum_10": mtf_sign * 0.003,
                "Return_5": mtf_sign * 0.002,
                "CloseLocation": 0.75 if mtf_sign > 0 else 0.25,
                "RelativeVolume_20": 1.1 + (index % 4) * 0.1,
            }
            row[f"context{timeframe}"] = json.dumps({
                "timeframe": timeframe,
                "isAvailable": True,
                "isWarmupComplete": True,
                "availabilityStatus": "AVAILABLE_VALID",
                "contextAgeMs": 0,
                "lastCompletedCandle": {
                    "open": candle_open,
                    "high": max(candle_open, candle_close) + 0.1,
                    "low": min(candle_open, candle_close) - 0.1,
                    "close": candle_close,
                    "volume": 10.0 + index,
                },
                "features": mtf_features,
                "validity": {key: True for key in mtf_features},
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
            "tierA_macd_signal_atr": "0", "tierA_macd_hist_atr": str(direction * (0.1 + event_index * 0.01)),
            "tierA_macd_valid": "1", "tierA_bb_width_20": str(0.5 + event_index * 0.02),
            "tierA_bb_pctb_20": str(0.35 + event_index * 0.01), "tierA_bb_valid": "1",
            "tierA_context_3m_available": "1", "tierA_context_3m_status": "AVAILABLE_VALID",
            "tierA_context_5m_available": "1", "tierA_context_5m_status": "AVAILABLE_VALID",
            "v5_event_id": f"EV_{symbol}_{event_index}",
            "v5_phl_zone_id": f"ZONE_{symbol}_{event_index}",
            "v5_phl_retest_episode_id": f"EP_{symbol}_{event_index}",
            "v5_phl_timeframe": "1m", "v5_phl_zone_side": "PHL_BUY_ZONE" if direction > 0 else "PHL_SELL_ZONE",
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
        }
        strategy.update({
            "entry_bar_index": str(confirmation_bar + 1),
            "entry_time": str(conf_ts + 60_000), "entry_price": "100",
            "atr_at_confirmation": "1", "stop_price": "99", "target_price": "102",
            "phl_leg_terminal_bar_index": "", "phl_leg_terminal_reason": "NONE",
            "observation_cutoff_bar_index": str(confirmation_bar + 5),
        })
        for horizon in HORIZONS:
            outcome = 0.4 if event_index % 2 == 0 else -0.3
            strategy.update({
                f"exit_price_{horizon}": "101" if outcome > 0 else "99",
                f"net_r_{horizon}": str(outcome),
                f"outcome_{horizon}": "TARGET_HIT" if outcome > 0 else "STOP_HIT",
                f"resolved_bar_index_{horizon}": str(confirmation_bar + min(horizon, 5)),
                f"censored_{horizon}": "0", f"censor_reason_{horizon}": "NONE",
            })
        strategy_rows.append(strategy)

    zone_bars = [max(1, bar - 5) for bar in ev_bars]
    lifecycle_rows = []
    summary_rows = []
    for z_idx, created_bar in enumerate(zone_bars):
        created_ts = base_ts + created_bar * 60_000
        terminal_bar = created_bar + 3
        terminal_ts = base_ts + terminal_bar * 60_000
        z_id = f"DTFX_{symbol}_{z_idx}"
        lifecycle_rows.extend([
            {
                "lifecycleId": f"LC_{symbol}_{z_idx}_C", "zoneId": z_id, "symbol": symbol,
                "source": "DTFX_STRICTCBC", "zoneTimeframe": "5m", "zoneSide": "DEMAND",
                "zoneDirection": "bull", "eventType": "CREATED", "eventDirection": "bull",
                "zoneActivity": "ACTIVE", "eventRole": "STRUCTURAL_CONTEXT",
                "outcomeEligible": "false", "retestCount": "0", "retestEpisodeId": "",
                "zoneTop": "101", "zoneBot": "99",
                "createdSourceTimestamp": str(created_ts),
                "createdConfirmationTimestamp": str(created_ts),
                "confirmationTimestamp": str(created_ts),
                "createdBaseBarIndex": str(created_bar), "confirmationBaseBarIndex": str(created_bar),
                "createdNativeBarIndex": str(created_bar), "confirmationNativeBarIndex": str(created_bar),
                "zoneAgeBaseBars": "0", "zoneAgeNativeBars": "0",
                "touchDepthNormRaw": "0", "touchDepthNormClamped": "0",
                "closeDepthNormRaw": "0", "closeDepthNormClamped": "0",
                "atr14Valid": "true", "zoneWidthAtr": "2",
                "supersededByZoneId": "", "phlLegId": "",
                "mitigationStatus": "UNMITIGATED", "isMitigated": "false",
                "mitigatedBaseBarIndex": "", "mitigatedTimestamp": "",
                "mitigationDepthRaw": "", "bodyMitigationPrice": "", "mitigationThreshold": "0.5",
            },
            {
                "lifecycleId": f"LC_{symbol}_{z_idx}_M", "zoneId": z_id, "symbol": symbol,
                "source": "DTFX_STRICTCBC", "zoneTimeframe": "5m", "zoneSide": "DEMAND",
                "zoneDirection": "bull", "eventType": "MITIGATED", "eventDirection": "bull",
                "zoneActivity": "COMPLETED_MITIGATED", "eventRole": "STRUCTURAL_CONTEXT",
                "outcomeEligible": "false", "retestCount": "0", "retestEpisodeId": "",
                "zoneTop": "101", "zoneBot": "99",
                "createdSourceTimestamp": str(created_ts),
                "createdConfirmationTimestamp": str(created_ts),
                "confirmationTimestamp": str(terminal_ts),
                "createdBaseBarIndex": str(created_bar), "confirmationBaseBarIndex": str(terminal_bar),
                "createdNativeBarIndex": str(created_bar), "confirmationNativeBarIndex": str(terminal_bar),
                "zoneAgeBaseBars": str(terminal_bar - created_bar),
                "zoneAgeNativeBars": str(terminal_bar - created_bar),
                "touchDepthNormRaw": "0.6", "touchDepthNormClamped": "0.6",
                "closeDepthNormRaw": "0.6", "closeDepthNormClamped": "0.6",
                "atr14Valid": "true", "zoneWidthAtr": "2",
                "supersededByZoneId": "", "phlLegId": "",
                "mitigationStatus": "MITIGATED", "isMitigated": "true",
                "mitigatedBaseBarIndex": str(terminal_bar), "mitigatedTimestamp": str(terminal_ts),
                "mitigationDepthRaw": "0.6", "bodyMitigationPrice": "99.8", "mitigationThreshold": "0.5",
            },
        ])
        summary_rows.append({
            "zoneId": z_id, "symbol": symbol, "phlLegId": "", "zoneTimeframe": "5m",
            "zoneSide": "DEMAND", "zoneDirection": "bull", "zoneTop": "101", "zoneBot": "99",
            "fib05": "100", "createdBaseBarIndex": str(created_bar),
            "createdConfirmationTimestamp": str(created_ts),
            "terminalBaseBarIndex": str(terminal_bar), "terminalTimestamp": str(terminal_ts),
            "retestCountWithinLeg": "0", "mitigation_status": "MITIGATED",
            "is_mitigated": "true", "mitigated_base_bar_index": str(terminal_bar),
            "mitigated_timestamp": str(terminal_ts), "mitigation_depth_raw": "0.6",
            "mitigation_threshold": "0.5", "termination_reason": "COMPLETED_MITIGATED",
        })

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
        frame.to_csv(folder / filename, index=False)
    checksums = {filename: sha256_file(folder / filename) for filename in file_frames}
    manifest = {
        "datasetVersion": 5,
        "representationSchemaVersion": "MLR1_REPRESENTATION_V5_1",
        "modelInputSchemaVersion": "MLR1_MODEL_INPUT_V5_1",
        "lifecycleSchemaVersion": "MLR1_LIFECYCLE_V5_1",
        "zoneSummarySchemaVersion": "MLR1_DTFX_ZONE_SUMMARY_V5_1",
        "v51MitigationConfig": {"triggerRule": "BODY_FIB05"},
        "v5OutcomeAndCensoringAccounting": {
            "candidateAccounting": {"crossLegOutcomeCount": 0},
            "dtfxReducerSummary": {
                "crossLegLifecycleOrOutcomeCount": 0,
                "totalZonesCreated": len(summary_rows),
                "zonesCompletedBrokenBeforeBoundary": 0,
                "zonesCompletedMitigated": len(summary_rows),
                "zonesCensoredByLegEnded": 0,
                "zonesCensoredByGapReset": 0,
                "zonesCensoredByEviction": 0,
                "zonesCensoredByEndOfStream": 0,
            },
        },
        "v5PipelineSettings": {
            "warmupCandleCount": warmup_count,
            "warmupMode": "FEATURE_MTF_ONLY" if warmup_count else "NONE",
        },
        "startTimestamp": base_ts,
        "fileChecksums": checksums,
    }
    (folder / f"{symbol}_Manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )


DEFAULT_KAGGLE_DISCOVERY_DIR = "/kaggle/input/datasets/rphlmrk/mlr1-solusdt-1m-v5/MLR1_SOLUSDT_1m"


def main() -> int:
    import sys

    default_out = (
        "/kaggle/working/chronos_v5_r5_output"
        if Path("/kaggle/working").is_dir() else "./chronos_v5_r5_output"
    )
    parser = argparse.ArgumentParser()
    parser.add_argument("--discovery-dir")
    parser.add_argument("--validation-dir")
    parser.add_argument("--holdout-dir")
    parser.add_argument("--out-dir", default=default_out)
    parser.add_argument("--train-frac", type=float, default=0.70)
    parser.add_argument("--seq-length", type=int, default=60)
    parser.add_argument("--run-synthetic-tests", action="store_true")
    parser.add_argument("--allow-holdout", action="store_true")
    args, _ = parser.parse_known_args()

    if args.run_synthetic_tests:
        _require(_direction_sign(1) == 1 and _direction_sign("1") == 1 and _direction_sign(-1) == -1 and _direction_sign("-1") == -1,
                 "Numeric tierA_vam_trend _direction_sign check failed")
        count = e2_synthetic_negative_tests()
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            discovery_dir = root / "Discovery"
            holdout_dir = root / "Holdout"
            output_dir = root / "Output"
            _build_synthetic_v51_folder(
                discovery_dir, "DISC", n_cont=120, base_ts=1_700_000_100_000,
                warmup_count=0, ev_bars=tuple(range(20, 100, 4)),
            )
            _build_synthetic_v51_folder(
                holdout_dir, "HOLD", n_cont=75, base_ts=1_700_008_000_000,
                warmup_count=15, ev_bars=(20, 26, 32, 38, 44, 50),
            )
            result = run_real(
                str(discovery_dir), None, str(holdout_dir), str(output_dir),
                train_frac=0.5, seq_length=5,
            )
            _require(result["holdout_executed"], "Synthetic R5 Holdout flow did not execute")
            freeze_doc = json.loads((output_dir / "r5_freeze.json").read_text(encoding="utf-8"))
            feature_order = freeze_doc["feature_order"]
            _require(
                float(freeze_doc["model_config"]["l2"]) == 50.0,
                "Synthetic R5 freeze expected LOGISTIC_L2 == 50.0",
            )
            _require(
                len(freeze_doc["weights"]) == len(feature_order),
                "Synthetic R5 weights / feature_order length mismatch",
            )
            for forbidden in (
                "ATR_14", "Volume", "MinuteOfHour", "IsDiscontinuity",
                "representation:v5_phl_zone_top", "representation:v5_phl_zone_bot",
                "representation:v5_historical_mitigated_demand_count",
                "representation:tierA_atr_14", "representation:tierA_sma_20_dist_atr",
                "context3m:lastCompletedCandle.open", "context5m:lastCompletedCandle.close",
            ):
                _require(
                    forbidden not in feature_order,
                    f"Non-stationary / excluded feature leaked into R5C feature_order: {forbidden}",
                )
            for required in (
                "interaction:dir_sign*EMA_9_Slope_3",
                "interaction:dir_sign*Return_5",
                "representation:v5_phl_zone_width_atr",
                "context3m:features.EMA_20_Distance",
                "context5m:features.VAM_RSI_14",
            ):
                _require(
                    required in feature_order,
                    f"Expected stationary R5C feature missing from feature_order: {required}",
                )
        print(f"E2D synthetic negative tests passed: {count}/13")
        print("R5 full pipeline synthetic end-to-end dry-run: PASSED (no real metrics fabricated)")
        return 0

    if not args.discovery_dir and "ipykernel" in sys.modules:
        if Path(DEFAULT_KAGGLE_DISCOVERY_DIR).is_dir():
            args.discovery_dir = DEFAULT_KAGGLE_DISCOVERY_DIR

    if not args.discovery_dir:
        parser.error("Real R5A-R5D requires --discovery-dir")
    audit_v51_folder(args.discovery_dir, "Discovery", seq_length=args.seq_length)
    print("E2 real Discovery pre-flight: PASSED")
    if args.holdout_dir and not args.allow_holdout:
        raise ValueError("Holdout is physically locked; R5D requires explicit --allow-holdout")
    holdout = args.holdout_dir if args.allow_holdout else None
    result = run_real(
        args.discovery_dir,
        args.validation_dir,
        holdout,
        args.out_dir,
        train_frac=args.train_frac,
        seq_length=args.seq_length,
    )
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    import sys
    _exit_code = main()
    if "ipykernel" not in sys.modules:
        raise SystemExit(_exit_code)
