import type { DatasetManifest, ExportAccounting, IntegrityAuditResults, MissingDataStatistics } from '../dataset/DatasetManifest';
import type { IntegrityPolicy } from '../dataset/DatasetConfig';
import { createDatasetManifest, evaluateDatasetUptime, type BackboneStats, type RawSourceTimestampBounds } from '../dataset/ObservationBackbone';
import { ML1_CONFIG_D, ML1_CONFIG_D_VERSION } from '../ML1FeatureConfigs';
import { createInitialML1FeatureStateV6, stepML1FeaturesV6 } from '../ML1FeatureEngine';
import {
    assertV51RepresentationZeroTierCLeakage,
    assertV5RepresentationZeroTierCLeakage,
    assertV5ZoneLifecycleManifestReconciliation,
    summarizeV5ZoneLifecycleAccounting,
    V5_1_DTFX_ZONE_SUMMARY_COLUMNS,
    V5_1_LIFECYCLE_SCHEMA_VERSION,
    V5_1_MITIGATION_THRESHOLD,
    V5_1_MITIGATION_TRIGGER_RULE,
    V5_1_MODEL_INPUT_SCHEMA_VERSION,
    V5_1_REPRESENTATION_SCHEMA_VERSION,
    V5_1_TEACHER_VERSION,
    V5_1_ZONE_SUMMARY_SCHEMA_VERSION,
    V5_DATASET_VERSION,
    V5_MODEL_INPUT_SCHEMA_VERSION,
    V5_OUTCOME_CONFIG_VERSION,
    V5_REPRESENTATION_SCHEMA_VERSION,
    V5_TEACHER_VERSION,
    V5_2_LARGE_CANDLE_SPLIT,
    V5_2_PHL_ENGINE,
    V5_2_TEACHER_VERSION,
    validateV51LifecycleRecord,
    validateV51ManifestCompatibility,
    validateV5DtfxZoneSummaryRecord,
    validateV5ZoneLifecycleRecord,
    type V51CandidateOutcomeRow,
    type V51DtfxReducerSummary,
    type V51RepresentationRow,
    type V51ZoneLifecycleAccountingSummary,
    type V51ZoneLifecycleRecord,
    type V5CandidateOutcomeAccounting,
    type V5CandidateOutcomeRow,
    type V5DtfxReducerSummary,
    type V5DtfxZoneSummaryRecord,
    type V5RepresentationRow,
    type V5ZoneLifecycleAccountingSummary,
    type V5ZoneLifecycleRecord
} from './V5OutcomeContracts';
import { escapeCsvCell, serializeCsvRecord } from './CsvRecords';
import type { V4HTFIncompleteDiagnostic, V4MTFTimeframeContext } from '../mtf/MTFTypes';
import { serializeV5ZoneLifecycleCsv, V5_ZONE_LIFECYCLE_COLUMNS } from './V5LifecycleArtifact';
import {
    V5_3M5M_MTF_VERSION,
    type V5PipelineBarStepOutput,
    type V5PipelineConfig,
    type V5PipelineRunner
} from './V5PipelineEngine';

export { escapeCsvCell as v5CsvEscape, serializeV5ZoneLifecycleCsv };

class SingleMtfV5SerializerCache {
    private lastCandleRef: unknown = Symbol();
    private lastFeaturesRef: unknown = Symbol();
    private lastValidityRef: unknown = Symbol();
    private lastDiagRef: unknown = Symbol();
    private candleJson = 'null';
    private featuresJson = '{}';
    private validityJson = '{}';
    private diagJson = 'null';

    public serializeContext(ctx: V4MTFTimeframeContext): string {
        if (ctx.lastCompletedCandle === null) {
            return `{"timeframe":"${ctx.timeframe}","lastCompletedCandle":null,"lastCompletedOpenTimestamp":null,"lastCompletedCloseTimestamp":null,"contextAgeMs":null,"isAvailable":false,"availabilityStatus":"UNAVAILABLE","isWarmupComplete":false,"features":{},"validity":{}}`;
        }
        if (ctx.lastCompletedCandle !== this.lastCandleRef) {
            this.lastCandleRef = ctx.lastCompletedCandle;
            this.candleJson = JSON.stringify(ctx.lastCompletedCandle);
        }
        if (ctx.features !== this.lastFeaturesRef) {
            this.lastFeaturesRef = ctx.features;
            this.featuresJson = JSON.stringify(ctx.features);
        }
        if (ctx.validity !== this.lastValidityRef) {
            this.lastValidityRef = ctx.validity;
            this.validityJson = JSON.stringify(ctx.validity);
        }
        return `{"timeframe":"${ctx.timeframe}","lastCompletedCandle":${this.candleJson},"lastCompletedOpenTimestamp":${ctx.lastCompletedOpenTimestamp},"lastCompletedCloseTimestamp":${ctx.lastCompletedCloseTimestamp},"contextAgeMs":${ctx.contextAgeMs},"isAvailable":${ctx.isAvailable},"availabilityStatus":"${ctx.availabilityStatus}","isWarmupComplete":${ctx.isWarmupComplete},"features":${this.featuresJson},"validity":${this.validityJson}}`;
    }

    public serializeDiagnostic(diag: V4HTFIncompleteDiagnostic | null): string {
        if (diag !== this.lastDiagRef) {
            this.lastDiagRef = diag;
            this.diagJson = JSON.stringify(diag);
        }
        return this.diagJson;
    }
}

export class MTFV5SerializerCache {
    public readonly cache3m = new SingleMtfV5SerializerCache();
    public readonly cache5m = new SingleMtfV5SerializerCache();
}

export interface V5FileNames {
    readonly continuousFileName: string;
    readonly representationFileName: string;
    readonly strategyEventsFileName: string;
    readonly lifecycleFileName: string;
    readonly manifestFileName: string;
}

export function getV5FileNames(symbol: string, interval: string): V5FileNames {
    return Object.freeze({
        continuousFileName: `MLR1_${symbol}_${interval}_V5_Continuous_Observations.csv`,
        representationFileName: `MLR1_${symbol}_${interval}_V5_Representation_Features.csv`,
        strategyEventsFileName: `MLR1_${symbol}_${interval}_V5_StrategyEvents.csv`,
        lifecycleFileName: `MLR1_${symbol}_${interval}_V5_ZoneLifecycle.csv`,
        manifestFileName: `MLR1_${symbol}_${interval}_V5_Manifest.json`
    });
}

export function getV5FeatureConfigVersion(config: V5PipelineConfig): string {
    return config.mtfConfig !== null
        ? `${ML1_CONFIG_D_VERSION}+${V5_3M5M_MTF_VERSION}`
        : ML1_CONFIG_D_VERSION;
}

export const V5_REPRESENTATION_COLUMNS: readonly (keyof V5RepresentationRow)[] = Object.freeze([
    // Frozen V4 Tier A baseline (35 allowlisted keys)
    'tierA_observation_id',
    'tierA_atr_14',
    'tierA_exhaustion_14',
    'tierA_exhaustion_14_valid',
    'tierA_exhaustion_20',
    'tierA_exhaustion_20_valid',
    'tierA_vcs_ratio_360',
    'tierA_vcs_zscore_360',
    'tierA_vcs_regime_360',
    'tierA_vcs_valid',
    'tierA_vam_center_dist_atr',
    'tierA_vam_slope_3_atr',
    'tierA_vam_efficiency',
    'tierA_vam_adx_14',
    'tierA_vam_di_spread_14',
    'tierA_vam_rsi_14',
    'tierA_vam_trend',
    'tierA_vam_valid',
    'tierA_sma_20_dist_atr',
    'tierA_sma_50_dist_atr',
    'tierA_sma_200_dist_atr',
    'tierA_sma_20_above_50',
    'tierA_sma_50_above_200',
    'tierA_sma_valid',
    'tierA_macd_line_atr',
    'tierA_macd_signal_atr',
    'tierA_macd_hist_atr',
    'tierA_macd_valid',
    'tierA_bb_width_20',
    'tierA_bb_pctb_20',
    'tierA_bb_valid',
    'tierA_context_3m_available',
    'tierA_context_3m_status',
    'tierA_context_5m_available',
    'tierA_context_5m_status',

    // V5 causal structural representation (32 keys; zero Tier C leakage)
    'v5_event_id',
    'v5_phl_zone_id',
    'v5_phl_retest_episode_id',
    'v5_phl_timeframe',
    'v5_phl_zone_side',
    'v5_phl_direction',
    'v5_phl_zone_top',
    'v5_phl_zone_bot',
    'v5_phl_zone_width_atr',
    'v5_phl_retest_count',
    'v5_phl_zone_age_base_bars',
    'v5_phl_zone_age_native_bars',
    'v5_touch_depth_norm_raw',
    'v5_touch_depth_norm_clamped',
    'v5_close_depth_norm_raw',
    'v5_close_depth_norm_clamped',
    'v5_entry_confirmation',
    'v5_entry_confirmation_score',
    'v5_confirmation_bar_index',
    'v5_confirmation_timestamp',
    'v5_active_demand_count',
    'v5_active_supply_count',
    'v5_historical_demand_break_count',
    'v5_historical_supply_break_count',
    'v5_historical_dtfx_leg_ended_count',
    'v5_best_overlap_phl_to_ds_ratio',
    'v5_best_overlap_ds_zone_id',
    'v5_best_overlap_ds_timeframe',
    'v5_best_overlap_ds_retest_count',
    'v5_aligned_active_ds_count',
    'v5_opposed_active_ds_count',
    'v5_aligned_active_ds_tf_mask'
]);

export const V5_STRATEGY_EVENT_COLUMNS: readonly (keyof V5CandidateOutcomeRow)[] = Object.freeze([
    ...V5_REPRESENTATION_COLUMNS,
    'symbol',
    'timeframe',
    'event_role',
    'outcome_eligible',
    'entry_bar_index',
    'entry_time',
    'entry_price',
    'atr_at_confirmation',
    'stop_price',
    'target_price',
    'phl_leg_terminal_bar_index',
    'phl_leg_terminal_reason',
    'observation_cutoff_bar_index',
    'exit_price_60',
    'net_r_60',
    'outcome_60',
    'resolved_bar_index_60',
    'censored_60',
    'censor_reason_60',
    'exit_price_120',
    'net_r_120',
    'outcome_120',
    'resolved_bar_index_120',
    'censored_120',
    'censor_reason_120',
    'exit_price_180',
    'net_r_180',
    'outcome_180',
    'resolved_bar_index_180',
    'censored_180',
    'censor_reason_180'
]);

assertV5RepresentationZeroTierCLeakage(V5_REPRESENTATION_COLUMNS as readonly string[]);

if (new Set<string>(V5_REPRESENTATION_COLUMNS as readonly string[]).size !== V5_REPRESENTATION_COLUMNS.length) {
    throw new Error('V5 Serializer Contract Error: duplicate column in V5_REPRESENTATION_COLUMNS.');
}
if (new Set<string>(V5_STRATEGY_EVENT_COLUMNS as readonly string[]).size !== V5_STRATEGY_EVENT_COLUMNS.length) {
    throw new Error('V5 Serializer Contract Error: duplicate column in V5_STRATEGY_EVENT_COLUMNS.');
}
for (const repCol of V5_REPRESENTATION_COLUMNS) {
    if (!V5_STRATEGY_EVENT_COLUMNS.includes(repCol)) {
        throw new Error(`V5 Serializer Contract Error: V5_STRATEGY_EVENT_COLUMNS missing '${repCol}'.`);
    }
}

const V5_CANONICAL_1M_FEATURE_KEYS: readonly string[] = (() => {
    const res = stepML1FeaturesV6(
        { time: 0, open: 100, high: 101, low: 99, close: 100, volume: 100, isSynthetic: false },
        0,
        createInitialML1FeatureStateV6(ML1_CONFIG_D),
        ML1_CONFIG_D
    );
    const keys = Object.keys(res.observation.features).sort();
    if (keys.length !== 150) {
        throw new Error(`V5 Schema Error: expected 150 canonical 1m features, got ${keys.length}.`);
    }
    return Object.freeze(keys);
})();

export function getV5Canonical1mFeatureKeys(): readonly string[] {
    return V5_CANONICAL_1M_FEATURE_KEYS;
}

export function getV5ContinuousColumns(
    featureKeys: readonly string[],
    include3m5mMtf: boolean
): readonly string[] {
    return Object.freeze([
        'observation_id',
        'source_timestamp',
        'observation_timestamp',
        'open',
        'high',
        'low',
        'close',
        'volume',
        'symbol',
        'timeframe',
        'data_quality',
        ...featureKeys,
        ...featureKeys.map(k => `valid_${k}`),
        ...(include3m5mMtf ? ['context3m', 'htf3mDiagnostic', 'context5m', 'htf5mDiagnostic'] : [])
    ]);
}

export function buildV5ContinuousHeader(
    featureKeys: readonly string[],
    include3m5mMtf: boolean
): string {
    return getV5ContinuousColumns(featureKeys, include3m5mMtf).map(escapeCsvCell).join(',');
}

export function formatV5ContinuousRow(
    stepOut: V5PipelineBarStepOutput,
    featureKeys: readonly string[],
    mtfCache: MTFV5SerializerCache,
    include3m5mMtf: boolean
): string {
    const { observation, candle, dataQuality } = stepOut;
    const vals: string[] = [
        escapeCsvCell(stepOut.observationId),
        String(stepOut.sourceTimestamp),
        String(stepOut.observationTimestamp),
        String(candle.open),
        String(candle.high),
        String(candle.low),
        String(candle.close),
        String(candle.volume),
        escapeCsvCell(observation.symbol),
        escapeCsvCell(observation.timeframe),
        escapeCsvCell(JSON.stringify(dataQuality)),
        ...featureKeys.map(k => {
            const v = observation.features[k];
            if (!Number.isFinite(v)) {
                throw new Error(`V5 Serialization Error: non-finite feature '${k}' at bar ${stepOut.acceptedBarIndex}.`);
            }
            return String(v);
        }),
        ...featureKeys.map(k => {
            const valid = observation.validity[k];
            if (typeof valid !== 'boolean') {
                throw new Error(`V5 Serialization Error: non-boolean validity '${k}' at bar ${stepOut.acceptedBarIndex}.`);
            }
            return String(valid);
        })
    ];

    if (include3m5mMtf) {
        if (!stepOut.context3m || !stepOut.context5m) {
            throw new Error(`V5 Serialization Error: missing context3m/context5m at bar ${stepOut.acceptedBarIndex}.`);
        }
        vals.push(escapeCsvCell(mtfCache.cache3m.serializeContext(stepOut.context3m)));
        vals.push(escapeCsvCell(mtfCache.cache3m.serializeDiagnostic(stepOut.htf3mDiagnostic)));
        vals.push(escapeCsvCell(mtfCache.cache5m.serializeContext(stepOut.context5m)));
        vals.push(escapeCsvCell(mtfCache.cache5m.serializeDiagnostic(stepOut.htf5mDiagnostic)));
    }

    return vals.join(',');
}

export function serializeV5ContinuousCsv(
    steps: readonly V5PipelineBarStepOutput[],
    featureKeys: readonly string[] = V5_CANONICAL_1M_FEATURE_KEYS,
    include3m5mMtf = true
): string {
    const cache = new MTFV5SerializerCache();
    const lines: string[] = [buildV5ContinuousHeader(featureKeys, include3m5mMtf)];
    for (const step of steps) {
        lines.push(formatV5ContinuousRow(step, featureKeys, cache, include3m5mMtf));
    }
    return lines.join('\r\n');
}

export function buildV5RepresentationRowFromOutcome(row: V5CandidateOutcomeRow): V5RepresentationRow {
    const rep: V5RepresentationRow = Object.freeze({
        tierA_observation_id: row.tierA_observation_id,
        tierA_atr_14: row.tierA_atr_14,
        tierA_exhaustion_14: row.tierA_exhaustion_14,
        tierA_exhaustion_14_valid: row.tierA_exhaustion_14_valid,
        tierA_exhaustion_20: row.tierA_exhaustion_20,
        tierA_exhaustion_20_valid: row.tierA_exhaustion_20_valid,
        tierA_vcs_ratio_360: row.tierA_vcs_ratio_360,
        tierA_vcs_zscore_360: row.tierA_vcs_zscore_360,
        tierA_vcs_regime_360: row.tierA_vcs_regime_360,
        tierA_vcs_valid: row.tierA_vcs_valid,
        tierA_vam_center_dist_atr: row.tierA_vam_center_dist_atr,
        tierA_vam_slope_3_atr: row.tierA_vam_slope_3_atr,
        tierA_vam_efficiency: row.tierA_vam_efficiency,
        tierA_vam_adx_14: row.tierA_vam_adx_14,
        tierA_vam_di_spread_14: row.tierA_vam_di_spread_14,
        tierA_vam_rsi_14: row.tierA_vam_rsi_14,
        tierA_vam_trend: row.tierA_vam_trend,
        tierA_vam_valid: row.tierA_vam_valid,
        tierA_sma_20_dist_atr: row.tierA_sma_20_dist_atr,
        tierA_sma_50_dist_atr: row.tierA_sma_50_dist_atr,
        tierA_sma_200_dist_atr: row.tierA_sma_200_dist_atr,
        tierA_sma_20_above_50: row.tierA_sma_20_above_50,
        tierA_sma_50_above_200: row.tierA_sma_50_above_200,
        tierA_sma_valid: row.tierA_sma_valid,
        tierA_macd_line_atr: row.tierA_macd_line_atr,
        tierA_macd_signal_atr: row.tierA_macd_signal_atr,
        tierA_macd_hist_atr: row.tierA_macd_hist_atr,
        tierA_macd_valid: row.tierA_macd_valid,
        tierA_bb_width_20: row.tierA_bb_width_20,
        tierA_bb_pctb_20: row.tierA_bb_pctb_20,
        tierA_bb_valid: row.tierA_bb_valid,
        tierA_context_3m_available: row.tierA_context_3m_available,
        tierA_context_3m_status: row.tierA_context_3m_status,
        tierA_context_5m_available: row.tierA_context_5m_available,
        tierA_context_5m_status: row.tierA_context_5m_status,
        v5_event_id: row.v5_event_id,
        v5_phl_zone_id: row.v5_phl_zone_id,
        v5_phl_retest_episode_id: row.v5_phl_retest_episode_id,
        v5_phl_timeframe: row.v5_phl_timeframe,
        v5_phl_zone_side: row.v5_phl_zone_side,
        v5_phl_direction: row.v5_phl_direction,
        v5_phl_zone_top: row.v5_phl_zone_top,
        v5_phl_zone_bot: row.v5_phl_zone_bot,
        v5_phl_zone_width_atr: row.v5_phl_zone_width_atr,
        v5_phl_retest_count: row.v5_phl_retest_count,
        v5_phl_zone_age_base_bars: row.v5_phl_zone_age_base_bars,
        v5_phl_zone_age_native_bars: row.v5_phl_zone_age_native_bars,
        v5_touch_depth_norm_raw: row.v5_touch_depth_norm_raw,
        v5_touch_depth_norm_clamped: row.v5_touch_depth_norm_clamped,
        v5_close_depth_norm_raw: row.v5_close_depth_norm_raw,
        v5_close_depth_norm_clamped: row.v5_close_depth_norm_clamped,
        v5_entry_confirmation: row.v5_entry_confirmation,
        v5_entry_confirmation_score: row.v5_entry_confirmation_score,
        v5_confirmation_bar_index: row.v5_confirmation_bar_index,
        v5_confirmation_timestamp: row.v5_confirmation_timestamp,
        v5_active_demand_count: row.v5_active_demand_count,
        v5_active_supply_count: row.v5_active_supply_count,
        v5_historical_demand_break_count: row.v5_historical_demand_break_count,
        v5_historical_supply_break_count: row.v5_historical_supply_break_count,
        v5_historical_dtfx_leg_ended_count: row.v5_historical_dtfx_leg_ended_count,
        v5_best_overlap_phl_to_ds_ratio: row.v5_best_overlap_phl_to_ds_ratio,
        v5_best_overlap_ds_zone_id: row.v5_best_overlap_ds_zone_id,
        v5_best_overlap_ds_timeframe: row.v5_best_overlap_ds_timeframe,
        v5_best_overlap_ds_retest_count: row.v5_best_overlap_ds_retest_count,
        v5_aligned_active_ds_count: row.v5_aligned_active_ds_count,
        v5_opposed_active_ds_count: row.v5_opposed_active_ds_count,
        v5_aligned_active_ds_tf_mask: row.v5_aligned_active_ds_tf_mask
    });
    assertV5RepresentationZeroTierCLeakage(Object.keys(rep));
    return rep;
}

export function buildV5RepresentationHeader(): string {
    assertV5RepresentationZeroTierCLeakage(V5_REPRESENTATION_COLUMNS as readonly string[]);
    return (V5_REPRESENTATION_COLUMNS as readonly string[]).map(escapeCsvCell).join(',');
}

function formatV5CellValue(val: unknown, colName: string, rowId: string): string {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
            throw new Error(`V5 Serialization Error: non-finite numeric '${colName}' on '${rowId}'.`);
        }
        return String(val);
    }
    return escapeCsvCell(val);
}

export function formatV5RepresentationRow(
    row: V5CandidateOutcomeRow
): { readonly repRow: V5RepresentationRow; readonly csvLine: string } {
    const repRow = buildV5RepresentationRowFromOutcome(row);
    const csvLine = V5_REPRESENTATION_COLUMNS
        .map(key => formatV5CellValue(repRow[key], String(key), repRow.v5_event_id))
        .join(',');
    return { repRow, csvLine };
}

export function serializeV5RepresentationCsv(rows: readonly V5CandidateOutcomeRow[]): string {
    const lines: string[] = [buildV5RepresentationHeader()];
    for (const row of rows) {
        lines.push(formatV5RepresentationRow(row).csvLine);
    }
    return lines.join('\r\n');
}

export function buildV5StrategyEventHeader(): string {
    return (V5_STRATEGY_EVENT_COLUMNS as readonly string[]).map(escapeCsvCell).join(',');
}

function assertV5CandidateOutcomeRowInvariants(row: V5CandidateOutcomeRow): void {
    if (row.event_role !== 'TRADE_CANDIDATE' || row.outcome_eligible !== true) {
        throw new Error(`V5 Serialization Error: invalid role/eligibility on '${row.v5_event_id}'.`);
    }
    const horizonCheck = (
        h: 60 | 120 | 180,
        censored: number,
        outcome: string,
        censorReason: string,
        exitPrice: number | null,
        netR: number | null
    ) => {
        if (censored === 1) {
            if (outcome !== 'censored' || censorReason === 'NONE' || exitPrice !== null || netR !== null) {
                throw new Error(`V5 Serialization Error: invalid censored H${h} fields on '${row.v5_event_id}'.`);
            }
        } else if (censored === 0) {
            if (outcome === 'censored' || censorReason !== 'NONE' ||
                exitPrice === null || !Number.isFinite(exitPrice) ||
                netR === null || !Number.isFinite(netR)) {
                throw new Error(`V5 Serialization Error: invalid completed H${h} fields on '${row.v5_event_id}'.`);
            }
        } else {
            throw new Error(`V5 Serialization Error: censored_${h} must be 0 or 1 on '${row.v5_event_id}'.`);
        }
    };
    horizonCheck(60, row.censored_60, row.outcome_60, row.censor_reason_60, row.exit_price_60, row.net_r_60);
    horizonCheck(120, row.censored_120, row.outcome_120, row.censor_reason_120, row.exit_price_120, row.net_r_120);
    horizonCheck(180, row.censored_180, row.outcome_180, row.censor_reason_180, row.exit_price_180, row.net_r_180);
}

export function formatV5StrategyEventRow(row: V5CandidateOutcomeRow): string {
    assertV5CandidateOutcomeRowInvariants(row);
    return V5_STRATEGY_EVENT_COLUMNS
        .map(key => formatV5CellValue(row[key], String(key), row.v5_event_id))
        .join(',');
}

export function serializeV5StrategyEventsCsv(rows: readonly V5CandidateOutcomeRow[]): string {
    const lines: string[] = [buildV5StrategyEventHeader()];
    for (const row of rows) {
        lines.push(formatV5StrategyEventRow(row));
    }
    return lines.join('\r\n');
}

function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== 'object') return value;
    if (!Object.isFrozen(value)) {
        Object.freeze(value);
    }
    for (const key of Object.keys(value as Record<string, unknown>)) {
        deepFreeze((value as Record<string, unknown>)[key]);
    }
    return value;
}

function assertNonNegativeSafeInt(v: unknown, label: string): number {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
        throw new Error(`V5 Accounting Error: '${label}' must be a non-negative safe integer, got ${String(v)}.`);
    }
    return v;
}

function safeAdd(a: number, b: number, label: string): number {
    const sum = a + b;
    if (!Number.isSafeInteger(sum)) {
        throw new Error(`V5 Accounting Error: safe integer overflow in '${label}'.`);
    }
    return sum;
}

export function assertV5CandidateAccountingEquations(a: V5CandidateOutcomeAccounting): void {
    if (!a || typeof a !== 'object') {
        throw new Error('V5 Accounting Error: candidateAccounting must be an object.');
    }
    const total = assertNonNegativeSafeInt(a.totalCandidateEvents, 'totalCandidateEvents');
    const exclMissing = assertNonNegativeSafeInt(a.excludedMissingNextOpen, 'excludedMissingNextOpen');
    const exclAtr = assertNonNegativeSafeInt(a.excludedUnwarmedAtr, 'excludedUnwarmedAtr');
    const eligible = assertNonNegativeSafeInt(a.eligibleCandidateRows, 'eligibleCandidateRows');
    const compAll = assertNonNegativeSafeInt(a.candidatesCompletedAllHorizons, 'candidatesCompletedAllHorizons');
    const partCens = assertNonNegativeSafeInt(a.candidatesPartiallyCensored, 'candidatesPartiallyCensored');
    const fullCens = assertNonNegativeSafeInt(a.candidatesFullyCensored, 'candidatesFullyCensored');
    const crossLeg = assertNonNegativeSafeInt(a.crossLegOutcomeCount, 'crossLegOutcomeCount');

    if (crossLeg !== 0) {
        throw new Error(`V5 Accounting Error: crossLegOutcomeCount must be 0, got ${crossLeg}.`);
    }
    if (!a.countsByTimeframe || typeof a.countsByTimeframe !== 'object') {
        throw new Error('V5 Accounting Error: countsByTimeframe must be an object.');
    }
    const tfKeys = Object.keys(a.countsByTimeframe);
    if (tfKeys.length !== 3 || !tfKeys.includes('1m') || !tfKeys.includes('3m') || !tfKeys.includes('5m')) {
        throw new Error(`V5 Accounting Error: countsByTimeframe must have exact keys 1m, 3m, 5m (got [${tfKeys.join(',')}]).`);
    }
    const c1 = assertNonNegativeSafeInt(a.countsByTimeframe['1m'], 'countsByTimeframe.1m');
    const c3 = assertNonNegativeSafeInt(a.countsByTimeframe['3m'], 'countsByTimeframe.3m');
    const c5 = assertNonNegativeSafeInt(a.countsByTimeframe['5m'], 'countsByTimeframe.5m');

    const totalSum = safeAdd(safeAdd(exclMissing, exclAtr, 'exclMissing+exclAtr'), eligible, 'totalCandidateEvents');
    if (total !== totalSum) {
        throw new Error(`V5 Accounting Error: total (${total}) !== exclMissing (${exclMissing}) + exclAtr (${exclAtr}) + eligible (${eligible}).`);
    }
    const horizonSum = safeAdd(safeAdd(compAll, partCens, 'compAll+partCens'), fullCens, 'eligibleCandidateRows');
    if (eligible !== horizonSum) {
        throw new Error(`V5 Accounting Error: eligible (${eligible}) !== completed (${compAll}) + partial (${partCens}) + full (${fullCens}).`);
    }
    const tfSum = safeAdd(safeAdd(c1, c3, 'c1+c3'), c5, 'countsByTimeframe sum');
    if (eligible !== tfSum) {
        throw new Error(`V5 Accounting Error: eligible (${eligible}) !== timeframe sum (${tfSum}).`);
    }
}

export function assertV5DtfxReducerSummary(s: V5DtfxReducerSummary): void {
    if (!s || typeof s !== 'object') {
        throw new Error('V5 Reducer Summary Error: dtfxReducerSummary must be an object.');
    }
    assertExactStringMapKeys(
        s as unknown as Record<string, unknown>,
        [
            'totalZonesCreated',
            'zonesCompletedBrokenBeforeBoundary',
            'zonesCensoredByLegEnded',
            'zonesCensoredByGapReset',
            'zonesCensoredByEviction',
            'zonesCensoredByEndOfStream',
            'zonesWithRetestInteractionCount',
            'crossLegLifecycleOrOutcomeCount'
        ],
        'dtfxReducerSummary'
    );
    const total = assertNonNegativeSafeInt(s.totalZonesCreated, 'dtfxReducerSummary.totalZonesCreated');
    const broken = assertNonNegativeSafeInt(s.zonesCompletedBrokenBeforeBoundary, 'dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary');
    const legEnded = assertNonNegativeSafeInt(s.zonesCensoredByLegEnded, 'dtfxReducerSummary.zonesCensoredByLegEnded');
    const gap = assertNonNegativeSafeInt(s.zonesCensoredByGapReset, 'dtfxReducerSummary.zonesCensoredByGapReset');
    const evict = assertNonNegativeSafeInt(s.zonesCensoredByEviction, 'dtfxReducerSummary.zonesCensoredByEviction');
    const eos = assertNonNegativeSafeInt(s.zonesCensoredByEndOfStream, 'dtfxReducerSummary.zonesCensoredByEndOfStream');
    const retested = assertNonNegativeSafeInt(s.zonesWithRetestInteractionCount, 'dtfxReducerSummary.zonesWithRetestInteractionCount');
    const cross = assertNonNegativeSafeInt(s.crossLegLifecycleOrOutcomeCount, 'dtfxReducerSummary.crossLegLifecycleOrOutcomeCount');

    const statusSum = safeAdd(safeAdd(safeAdd(safeAdd(broken, legEnded, 'broken+legEnded'), gap, '+gap'), evict, '+evict'), eos, 'reducer statusSum');
    if (cross !== 0 || retested > total || total !== statusSum) {
        throw new Error('V5 Reducer Summary Error: inconsistent dtfxReducerSummary totals or non-zero cross-leg count.');
    }
}

function assertExactStringMapKeys(obj: Readonly<Record<string, unknown>>, expectedKeys: readonly string[], label: string): void {
    const actualKeys = Object.keys(obj);
    if (actualKeys.length !== expectedKeys.length) {
        throw new Error(`V5 Manifest Error: '${label}' must have exact ${expectedKeys.length} keys (got ${actualKeys.length}).`);
    }
    for (const k of expectedKeys) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) {
            throw new Error(`V5 Manifest Error: '${label}' missing required key '${k}'.`);
        }
    }
}

function assertExactTimeframeArray(arr: unknown, label: string): void {
    if (!Array.isArray(arr) || arr.length !== 3) {
        throw new Error(`V5 Manifest Error: '${label}' must be a 3-element array ['1m','3m','5m'].`);
    }
    const allowed = new Set<string>(['1m', '3m', '5m']);
    const seen = new Set<string>();
    for (const item of arr) {
        if (typeof item !== 'string' || !allowed.has(item) || seen.has(item)) {
            throw new Error(`V5 Manifest Error: '${label}' contains invalid or duplicate timeframe '${String(item)}'.`);
        }
        seen.add(item);
    }
    if (arr[0] !== '1m' || arr[1] !== '3m' || arr[2] !== '5m') {
        throw new Error(`V5 Manifest Error: '${label}' must equal ['1m','3m','5m'].`);
    }
}

function assertV5LifecycleVsReducerConsistency(
    lifeAcct: V5ZoneLifecycleAccountingSummary,
    reducer: V5DtfxReducerSummary,
    candidateAcct: V5CandidateOutcomeAccounting
): void {
    if (!lifeAcct || typeof lifeAcct !== 'object') {
        throw new Error('V5 Manifest Error: zoneLifecycleAccounting must be an object.');
    }
    assertExactStringMapKeys(
        lifeAcct as unknown as Record<string, unknown>,
        [
            'dtfxCreatedCount',
            'dtfxRetestedCount',
            'dtfxBrokenCount',
            'dtfxEvictedCount',
            'dtfxGapResetCount',
            'dtfxLegEndedCount',
            'dtfxLegEndedByTimeframe',
            'phlCreatedCount',
            'phlRetestedCount',
            'phlBrokenCount',
            'phlEvictedCount',
            'phlSupersededCount',
            'phlGapResetCount'
        ],
        'zoneLifecycleAccounting'
    );

    const dtfxCreated = assertNonNegativeSafeInt(lifeAcct.dtfxCreatedCount, 'zoneLifecycleAccounting.dtfxCreatedCount');
    const dtfxRetested = assertNonNegativeSafeInt(lifeAcct.dtfxRetestedCount, 'zoneLifecycleAccounting.dtfxRetestedCount');
    const dtfxBroken = assertNonNegativeSafeInt(lifeAcct.dtfxBrokenCount, 'zoneLifecycleAccounting.dtfxBrokenCount');
    const dtfxEvicted = assertNonNegativeSafeInt(lifeAcct.dtfxEvictedCount, 'zoneLifecycleAccounting.dtfxEvictedCount');
    const dtfxGap = assertNonNegativeSafeInt(lifeAcct.dtfxGapResetCount, 'zoneLifecycleAccounting.dtfxGapResetCount');
    const dtfxLeg = assertNonNegativeSafeInt(lifeAcct.dtfxLegEndedCount, 'zoneLifecycleAccounting.dtfxLegEndedCount');

    assertNonNegativeSafeInt(lifeAcct.phlCreatedCount, 'zoneLifecycleAccounting.phlCreatedCount');
    const phlRetested = assertNonNegativeSafeInt(lifeAcct.phlRetestedCount, 'zoneLifecycleAccounting.phlRetestedCount');
    assertNonNegativeSafeInt(lifeAcct.phlBrokenCount, 'zoneLifecycleAccounting.phlBrokenCount');
    assertNonNegativeSafeInt(lifeAcct.phlEvictedCount, 'zoneLifecycleAccounting.phlEvictedCount');
    assertNonNegativeSafeInt(lifeAcct.phlSupersededCount, 'zoneLifecycleAccounting.phlSupersededCount');
    assertNonNegativeSafeInt(lifeAcct.phlGapResetCount, 'zoneLifecycleAccounting.phlGapResetCount');

    if (!lifeAcct.dtfxLegEndedByTimeframe || typeof lifeAcct.dtfxLegEndedByTimeframe !== 'object') {
        throw new Error('V5 Manifest Error: zoneLifecycleAccounting.dtfxLegEndedByTimeframe must be an object.');
    }
    assertExactStringMapKeys(
        lifeAcct.dtfxLegEndedByTimeframe as unknown as Record<string, unknown>,
        ['1m', '3m', '5m'],
        'zoneLifecycleAccounting.dtfxLegEndedByTimeframe'
    );
    const le1 = assertNonNegativeSafeInt(lifeAcct.dtfxLegEndedByTimeframe['1m'], 'dtfxLegEndedByTimeframe.1m');
    const le3 = assertNonNegativeSafeInt(lifeAcct.dtfxLegEndedByTimeframe['3m'], 'dtfxLegEndedByTimeframe.3m');
    const le5 = assertNonNegativeSafeInt(lifeAcct.dtfxLegEndedByTimeframe['5m'], 'dtfxLegEndedByTimeframe.5m');
    if (safeAdd(safeAdd(le1, le3, 'le1+le3'), le5, 'dtfxLegEndedByTimeframe sum') !== dtfxLeg) {
        throw new Error('V5 Manifest Error: dtfxLegEndedByTimeframe sum !== dtfxLegEndedCount.');
    }

    if (phlRetested !== candidateAcct.totalCandidateEvents) {
        throw new Error('V5 Manifest Error: phlRetestedCount !== candidateAccounting.totalCandidateEvents.');
    }
    // Note: dtfxRetestedCount counts total retest episodes across zones; zonesWithRetestInteractionCount counts unique zones with >=1 retest.
    if (dtfxRetested === 0 && reducer.zonesWithRetestInteractionCount !== 0) {
        throw new Error('V5 Manifest Error: zonesWithRetestInteractionCount > 0 when dtfxRetestedCount === 0.');
    }
    if (dtfxRetested > 0 &&
        (reducer.zonesWithRetestInteractionCount < 1 || reducer.zonesWithRetestInteractionCount > dtfxRetested)) {
        throw new Error('V5 Manifest Error: zonesWithRetestInteractionCount inconsistent with dtfxRetestedCount.');
    }

    const terminalSum = safeAdd(
        safeAdd(safeAdd(dtfxBroken, dtfxLeg, 'dtfxBroken+dtfxLegEnded'), dtfxGap, '+dtfxGapReset'),
        dtfxEvicted,
        '+dtfxEvicted'
    );
    // Note: End-of-stream is not a CSV lifecycle event; EOS-censored zones equal Created minus all CSV-recorded terminals.
    if (dtfxCreated !== reducer.totalZonesCreated ||
        dtfxBroken !== reducer.zonesCompletedBrokenBeforeBoundary ||
        dtfxLeg !== reducer.zonesCensoredByLegEnded ||
        dtfxGap !== reducer.zonesCensoredByGapReset ||
        dtfxEvicted !== reducer.zonesCensoredByEviction ||
        safeAdd(terminalSum, reducer.zonesCensoredByEndOfStream, 'terminalSum+eos') !== dtfxCreated) {
        throw new Error('V5 Manifest Error: zoneLifecycleAccounting disagrees with dtfxReducerSummary.');
    }
}

function assertV5ExportAccountingContract(
    ea: ExportAccounting,
    fileNames: ReturnType<typeof getV5FileNames>,
    candidateAcct: V5CandidateOutcomeAccounting,
    totalLifecycleRecords: number
): void {
    const raw = assertNonNegativeSafeInt(ea.rawSourceCandleCount, 'exportAccounting.rawSourceCandleCount');
    const acc = assertNonNegativeSafeInt(ea.acceptedSourceObservationCount, 'exportAccounting.acceptedSourceObservationCount');
    const rej = assertNonNegativeSafeInt(ea.rejectedSourceObservationCount, 'exportAccounting.rejectedSourceObservationCount');
    if (raw !== safeAdd(acc, rej, 'acceptedSourceObservationCount+rejectedSourceObservationCount')) {
        throw new Error(`V5 Manifest Error: rawSourceCandleCount (${raw}) !== accepted (${acc}) + rejected (${rej}).`);
    }

    const tACont = assertNonNegativeSafeInt(ea.tierAContinuousObservationCount, 'exportAccounting.tierAContinuousObservationCount');
    const tARep = assertNonNegativeSafeInt(ea.tierAEventRepresentationRowCount, 'exportAccounting.tierAEventRepresentationRowCount');
    const tB = assertNonNegativeSafeInt(ea.tierBConfirmedTeacherEventCount, 'exportAccounting.tierBConfirmedTeacherEventCount');
    const tC = assertNonNegativeSafeInt(ea.tierCOutcomeRowCount, 'exportAccounting.tierCOutcomeRowCount');

    const expectedFiles = [
        fileNames.continuousFileName,
        fileNames.lifecycleFileName,
        fileNames.representationFileName,
        fileNames.strategyEventsFileName
    ];
    assertExactStringMapKeys(ea.actualFileRowCounts, expectedFiles, 'actualFileRowCounts');
    for (const f of expectedFiles) {
        assertNonNegativeSafeInt(ea.actualFileRowCounts[f], `actualFileRowCounts.${f}`);
    }

    const counts = ea.actualFileRowCounts;
    if (tACont !== counts[fileNames.continuousFileName] ||
        tB !== counts[fileNames.lifecycleFileName] ||
        tB !== totalLifecycleRecords ||
        tARep !== counts[fileNames.representationFileName] ||
        tC !== counts[fileNames.strategyEventsFileName] ||
        counts[fileNames.representationFileName] !== counts[fileNames.strategyEventsFileName] ||
        counts[fileNames.strategyEventsFileName] !== candidateAcct.eligibleCandidateRows) {
        throw new Error('V5 Manifest Error: Tier A/B/C exportAccounting disagrees with actualFileRowCounts or candidateAccounting.');
    }
}

export function buildV5DatasetManifest(params: {
    readonly runner: V5PipelineRunner;
    readonly config: V5PipelineConfig;
    readonly totalRawCandles: number;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
    readonly candidateAccounting: V5CandidateOutcomeAccounting;
    readonly dtfxReducerSummary: V5DtfxReducerSummary;
    readonly lifecycleRecords: readonly V5ZoneLifecycleRecord[];
    readonly continuousRowCount: number;
    readonly representationRowCount: number;
    readonly strategyEventRowCount: number;
    readonly auditResults: IntegrityAuditResults;
    readonly fileChecksums: {
        readonly continuousSha256: string;
        readonly representationSha256: string;
        readonly strategyEventsSha256: string;
        readonly lifecycleSha256: string;
    };
    readonly buildTimestamp?: number;
}): DatasetManifest {
    const {
        runner,
        config,
        totalRawCandles,
        startTimestamp,
        endTimestamp,
        candidateAccounting,
        dtfxReducerSummary,
        lifecycleRecords,
        auditResults
    } = params;

    if (typeof config.symbol !== 'string' || config.symbol.trim().length === 0) {
        throw new Error('V5 Manifest Builder Error: symbol must be a non-empty string.');
    }
    if (typeof config.interval !== 'string' || config.interval.trim().length === 0) {
        throw new Error('V5 Manifest Builder Error: timeframe must be a non-empty string.');
    }
    if (!Number.isSafeInteger(config.intervalMs) || config.intervalMs <= 0) {
        throw new Error('V5 Manifest Builder Error: intervalMs must be a positive safe integer.');
    }
    if (typeof config.requireContiguous !== 'boolean') {
        throw new Error('V5 Manifest Builder Error: requireContiguous must be a boolean.');
    }
    if (config.mtfConfig !== null && (typeof config.mtfConfig !== 'object' || Array.isArray(config.mtfConfig))) {
        throw new Error('V5 Manifest Builder Error: mtfConfig must be null or an object.');
    }
    assertNonNegativeSafeInt(params.continuousRowCount, 'continuousRowCount');

    if (!auditResults || !auditResults.passed || !auditResults.chronologyValid ||
        !auditResults.identityUnique || !auditResults.inputOutcomeSeparationValid) {
        throw new Error(`V5 Manifest Error: audit failed (${auditResults?.remarks?.join('; ') || 'unknown'}).`);
    }

    assertV5CandidateAccountingEquations(candidateAccounting);
    assertV5DtfxReducerSummary(dtfxReducerSummary);

    if (params.representationRowCount !== candidateAccounting.eligibleCandidateRows ||
        params.strategyEventRowCount !== candidateAccounting.eligibleCandidateRows) {
        throw new Error(
            `V5 Manifest Error: eligibleCandidateRows (${candidateAccounting.eligibleCandidateRows}) !== ` +
            `rep/strategy row counts (${params.representationRowCount}/${params.strategyEventRowCount}).`
        );
    }

    const shaEntries = [
        ['continuousSha256', params.fileChecksums.continuousSha256],
        ['representationSha256', params.fileChecksums.representationSha256],
        ['strategyEventsSha256', params.fileChecksums.strategyEventsSha256],
        ['lifecycleSha256', params.fileChecksums.lifecycleSha256]
    ] as const;
    for (const [label, sha] of shaEntries) {
        if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) {
            throw new Error(`V5 Manifest Error: invalid ${label} '${String(sha)}'.`);
        }
    }

    const stats = runner.getStats();
    if (params.continuousRowCount !== stats.acceptedObservationCount) {
        throw new Error(
            `V5 Manifest Error: continuousRowCount (${params.continuousRowCount}) !== stats.acceptedObservationCount (${stats.acceptedObservationCount}).`
        );
    }
    const uptime = evaluateDatasetUptime(
        stats,
        config.integrityPolicy,
        config.intervalMs,
        config.sourceTimestampBounds ?? { startTimestamp, endTimestamp }
    );
    if (config.requireContiguous && (!uptime.isUptimeValid || stats.missingIntervalCount > 0)) {
        throw new Error('V5 Manifest Error: contiguous export rejected stream with missing intervals.');
    }

    const fileNames = getV5FileNames(config.symbol, config.interval);
    const zoneLifecycleAccounting = summarizeV5ZoneLifecycleAccounting(lifecycleRecords);
    assertV5LifecycleVsReducerConsistency(zoneLifecycleAccounting, dtfxReducerSummary, candidateAccounting);

    const exportAccounting: ExportAccounting = Object.freeze({
        rawSourceCandleCount: totalRawCandles,
        acceptedSourceObservationCount: stats.acceptedObservationCount,
        rejectedSourceObservationCount: stats.rejectedObservationCount,
        tierAContinuousObservationCount: stats.acceptedObservationCount,
        tierAEventRepresentationRowCount: params.representationRowCount,
        tierBConfirmedTeacherEventCount: lifecycleRecords.length,
        tierCOutcomeRowCount: params.strategyEventRowCount,
        actualFileRowCounts: Object.freeze({
            [fileNames.continuousFileName]: params.continuousRowCount,
            [fileNames.representationFileName]: params.representationRowCount,
            [fileNames.strategyEventsFileName]: params.strategyEventRowCount,
            [fileNames.lifecycleFileName]: lifecycleRecords.length
        })
    });
    assertV5ExportAccountingContract(exportAccounting, fileNames, candidateAccounting, lifecycleRecords.length);

    const frozenBuildConfig = Object.freeze({
        symbol: config.symbol,
        baseTimeframe: config.interval,
        datasetVersion: V5_DATASET_VERSION,
        representationSchemaVersion: V5_REPRESENTATION_SCHEMA_VERSION,
        modelInputSchemaVersion: V5_MODEL_INPUT_SCHEMA_VERSION,
        sourceIntervalMs: config.intervalMs,
        featureConfigVersion: getV5FeatureConfigVersion(config),
        teacherVersion: V5_TEACHER_VERSION,
        outcomeConfigVersion: V5_OUTCOME_CONFIG_VERSION,
        dateRange: Object.freeze({ startTimestamp, endTimestamp }),
        integrityPolicy: Object.freeze({ ...config.integrityPolicy }),
        exportConfig: Object.freeze({
            exportTierA: true,
            exportTierB: true,
            exportTierC: true,
            separateFiles: true
        })
    });

    const frozenAuditResults: IntegrityAuditResults = Object.freeze({
        passed: auditResults.passed,
        chronologyValid: auditResults.chronologyValid,
        identityUnique: auditResults.identityUnique,
        inputOutcomeSeparationValid: auditResults.inputOutcomeSeparationValid,
        remarks: Object.freeze([
            `V5 Pipeline (PHL Entry Zones + DTFX D/S Context, 3m/5m MTF, PHL-boundary censoring): ` +
                `${candidateAccounting.totalCandidateEvents} candidates, ${candidateAccounting.eligibleCandidateRows} eligible ` +
                `(all=${candidateAccounting.candidatesCompletedAllHorizons}, partial=${candidateAccounting.candidatesPartiallyCensored}, full=${candidateAccounting.candidatesFullyCensored}), ` +
                `excluded(missingOpen=${candidateAccounting.excludedMissingNextOpen}, unwarmedAtr=${candidateAccounting.excludedUnwarmedAtr}).`,
            `DTFX Reducer: created=${dtfxReducerSummary.totalZonesCreated}, broken=${dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary}, ` +
                `legEnded=${dtfxReducerSummary.zonesCensoredByLegEnded}, gapReset=${dtfxReducerSummary.zonesCensoredByGapReset}, ` +
                `evicted=${dtfxReducerSummary.zonesCensoredByEviction}, eos=${dtfxReducerSummary.zonesCensoredByEndOfStream}.`,
            `SHA-256 ${fileNames.continuousFileName}: ${params.fileChecksums.continuousSha256}`,
            `SHA-256 ${fileNames.representationFileName}: ${params.fileChecksums.representationSha256}`,
            `SHA-256 ${fileNames.strategyEventsFileName}: ${params.fileChecksums.strategyEventsSha256}`,
            `SHA-256 ${fileNames.lifecycleFileName}: ${params.fileChecksums.lifecycleSha256}`,
            ...auditResults.remarks
        ])
    });

    const manifest = createDatasetManifest(
        `DS_${config.symbol}_${config.interval}_V${V5_DATASET_VERSION}`,
        'BINANCE_SPOT',
        frozenBuildConfig,
        stats,
        uptime,
        frozenAuditResults,
        exportAccounting
    );

    const withTs = params.buildTimestamp === undefined
        ? manifest
        : { ...manifest, buildTimestamp: params.buildTimestamp };

    const finalizedManifest: DatasetManifest = deepFreeze({
        ...withTs,
        teacherTimeframes: {
            phl: [...config.phlTimeframes],
            dtfxStrictCbc: [...config.dtfxTimeframes]
        },
        fileChecksums: {
            [fileNames.continuousFileName]: params.fileChecksums.continuousSha256,
            [fileNames.representationFileName]: params.fileChecksums.representationSha256,
            [fileNames.strategyEventsFileName]: params.fileChecksums.strategyEventsSha256,
            [fileNames.lifecycleFileName]: params.fileChecksums.lifecycleSha256
        },
        zoneLifecycleAccounting: {
            ...zoneLifecycleAccounting,
            dtfxLegEndedByTimeframe: { ...zoneLifecycleAccounting.dtfxLegEndedByTimeframe }
        },
        v5PipelineSettings: {
            requireContiguous: config.requireContiguous,
            include3m5mMtf: config.mtfConfig !== null
        },
        v5OutcomeAndCensoringAccounting: {
            candidateAccounting: {
                totalCandidateEvents: candidateAccounting.totalCandidateEvents,
                excludedMissingNextOpen: candidateAccounting.excludedMissingNextOpen,
                excludedUnwarmedAtr: candidateAccounting.excludedUnwarmedAtr,
                eligibleCandidateRows: candidateAccounting.eligibleCandidateRows,
                candidatesCompletedAllHorizons: candidateAccounting.candidatesCompletedAllHorizons,
                candidatesPartiallyCensored: candidateAccounting.candidatesPartiallyCensored,
                candidatesFullyCensored: candidateAccounting.candidatesFullyCensored,
                crossLegOutcomeCount: candidateAccounting.crossLegOutcomeCount,
                countsByTimeframe: { ...candidateAccounting.countsByTimeframe }
            },
            dtfxReducerSummary: {
                totalZonesCreated: dtfxReducerSummary.totalZonesCreated,
                zonesCompletedBrokenBeforeBoundary: dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary,
                zonesCensoredByLegEnded: dtfxReducerSummary.zonesCensoredByLegEnded,
                zonesCensoredByGapReset: dtfxReducerSummary.zonesCensoredByGapReset,
                zonesCensoredByEviction: dtfxReducerSummary.zonesCensoredByEviction,
                zonesCensoredByEndOfStream: dtfxReducerSummary.zonesCensoredByEndOfStream,
                zonesWithRetestInteractionCount: dtfxReducerSummary.zonesWithRetestInteractionCount,
                crossLegLifecycleOrOutcomeCount: dtfxReducerSummary.crossLegLifecycleOrOutcomeCount
            }
        }
    });

    validateV5DatasetManifest(finalizedManifest, lifecycleRecords);
    return finalizedManifest;
}

export function createEmptyV5ZoneLifecycleAccounting(): {
    dtfxCreatedCount: number;
    dtfxRetestedCount: number;
    dtfxBrokenCount: number;
    dtfxEvictedCount: number;
    dtfxGapResetCount: number;
    dtfxLegEndedCount: number;
    dtfxLegEndedByTimeframe: { '1m': number; '3m': number; '5m': number };
    phlCreatedCount: number;
    phlRetestedCount: number;
    phlBrokenCount: number;
    phlEvictedCount: number;
    phlSupersededCount: number;
    phlGapResetCount: number;
} {
    return {
        dtfxCreatedCount: 0,
        dtfxRetestedCount: 0,
        dtfxBrokenCount: 0,
        dtfxEvictedCount: 0,
        dtfxGapResetCount: 0,
        dtfxLegEndedCount: 0,
        dtfxLegEndedByTimeframe: { '1m': 0, '3m': 0, '5m': 0 },
        phlCreatedCount: 0,
        phlRetestedCount: 0,
        phlBrokenCount: 0,
        phlEvictedCount: 0,
        phlSupersededCount: 0,
        phlGapResetCount: 0
    };
}

function incrementV5Counter(value: number, field: string): number {
    if (!Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
        throw new Error(`V5 Accounting Error: invalid or overflowing ${field}.`);
    }
    return value + 1;
}

export function accumulateV5ZoneLifecycleAccounting(
    acc: ReturnType<typeof createEmptyV5ZoneLifecycleAccounting> & { dtfxMitigatedCount?: number },
    r: V5ZoneLifecycleRecord
): void {
    validateV5ZoneLifecycleRecord(r);
    if (r.source === 'DTFX_STRICTCBC') {
        if (r.eventType === 'CREATED') acc.dtfxCreatedCount = incrementV5Counter(acc.dtfxCreatedCount, 'dtfxCreatedCount');
        else if (r.eventType === 'RETESTED') acc.dtfxRetestedCount = incrementV5Counter(acc.dtfxRetestedCount, 'dtfxRetestedCount');
        else if (r.eventType === 'BROKEN') acc.dtfxBrokenCount = incrementV5Counter(acc.dtfxBrokenCount, 'dtfxBrokenCount');
        else if (r.eventType === 'MITIGATED' && typeof acc.dtfxMitigatedCount === 'number') {
            acc.dtfxMitigatedCount = incrementV5Counter(acc.dtfxMitigatedCount, 'dtfxMitigatedCount');
        }
        else if (r.eventType === 'EVICTED') acc.dtfxEvictedCount = incrementV5Counter(acc.dtfxEvictedCount, 'dtfxEvictedCount');
        else if (r.eventType === 'GAP_RESET') acc.dtfxGapResetCount = incrementV5Counter(acc.dtfxGapResetCount, 'dtfxGapResetCount');
        else if (r.eventType === 'LEG_ENDED') {
            acc.dtfxLegEndedCount = incrementV5Counter(acc.dtfxLegEndedCount, 'dtfxLegEndedCount');
            acc.dtfxLegEndedByTimeframe[r.zoneTimeframe] = incrementV5Counter(
                acc.dtfxLegEndedByTimeframe[r.zoneTimeframe],
                `dtfxLegEndedByTimeframe.${r.zoneTimeframe}`
            );
        } else {
            throw new Error(`V5 Accounting Error: unsupported DTFX eventType '${String(r.eventType)}'.`);
        }
    } else if (r.source === 'PHL') {
        if (r.eventType === 'CREATED') acc.phlCreatedCount = incrementV5Counter(acc.phlCreatedCount, 'phlCreatedCount');
        else if (r.eventType === 'RETESTED') acc.phlRetestedCount = incrementV5Counter(acc.phlRetestedCount, 'phlRetestedCount');
        else if (r.eventType === 'BROKEN') acc.phlBrokenCount = incrementV5Counter(acc.phlBrokenCount, 'phlBrokenCount');
        else if (r.eventType === 'EVICTED') acc.phlEvictedCount = incrementV5Counter(acc.phlEvictedCount, 'phlEvictedCount');
        else if (r.eventType === 'SUPERSEDED') acc.phlSupersededCount = incrementV5Counter(acc.phlSupersededCount, 'phlSupersededCount');
        else if (r.eventType === 'GAP_RESET') acc.phlGapResetCount = incrementV5Counter(acc.phlGapResetCount, 'phlGapResetCount');
        else {
            throw new Error(`V5 Accounting Error: unsupported PHL eventType '${String(r.eventType)}'.`);
        }
    } else {
        throw new Error(`V5 Accounting Error: unknown source '${String(r.source)}'.`);
    }
}

export function buildV5StreamingDatasetManifest(params: {
    readonly symbol: string;
    readonly timeframe: string;
    readonly intervalMs: number;
    readonly include3m5mMtf: boolean;
    readonly requireContiguous: boolean;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
    readonly stats: BackboneStats;
    readonly integrityPolicy: IntegrityPolicy;
    readonly continuousRowCount: number;
    readonly lifecycleCount: number;
    readonly zoneLifecycleAccounting: V5ZoneLifecycleAccountingSummary;
    readonly candidateRowCount: number;
    readonly candidateAccounting: V5CandidateOutcomeAccounting;
    readonly dtfxReducerSummary: V5DtfxReducerSummary;
    readonly fileChecksums: Readonly<Record<string, string>>;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
    readonly mtfStats?: Partial<MissingDataStatistics>;
    readonly buildTimestamp?: number;
}): DatasetManifest {
    if (typeof params.symbol !== 'string' || params.symbol.trim().length === 0 ||
        typeof params.timeframe !== 'string' || params.timeframe.trim().length === 0 ||
        !Number.isSafeInteger(params.intervalMs) || params.intervalMs <= 0 ||
        typeof params.include3m5mMtf !== 'boolean' || typeof params.requireContiguous !== 'boolean') {
        throw new Error('V5 Streaming Manifest Error: invalid symbol/timeframe/intervalMs/boolean settings.');
    }
    assertNonNegativeSafeInt(params.continuousRowCount, 'continuousRowCount');
    assertNonNegativeSafeInt(params.lifecycleCount, 'lifecycleCount');
    assertNonNegativeSafeInt(params.candidateRowCount, 'candidateRowCount');

    const fileNames = getV5FileNames(params.symbol, params.timeframe);
    assertV5CandidateAccountingEquations(params.candidateAccounting);
    assertV5DtfxReducerSummary(params.dtfxReducerSummary);
    if (params.candidateAccounting.eligibleCandidateRows !== params.candidateRowCount) {
        throw new Error('V5 Streaming Manifest Error: eligibleCandidateRows !== candidateRowCount.');
    }
    if (params.continuousRowCount !== params.stats.acceptedObservationCount) {
        throw new Error(
            `V5 Streaming Manifest Error: continuousRowCount (${params.continuousRowCount}) !== stats.acceptedObservationCount (${params.stats.acceptedObservationCount}).`
        );
    }

    const frozenLifeAcct: V5ZoneLifecycleAccountingSummary = {
        ...params.zoneLifecycleAccounting,
        dtfxLegEndedByTimeframe: { ...params.zoneLifecycleAccounting.dtfxLegEndedByTimeframe }
    };
    assertV5LifecycleVsReducerConsistency(frozenLifeAcct, params.dtfxReducerSummary, params.candidateAccounting);

    const uptime = evaluateDatasetUptime(
        params.stats,
        params.integrityPolicy,
        params.intervalMs,
        params.sourceTimestampBounds ?? {
            startTimestamp: params.startTimestamp,
            endTimestamp: params.endTimestamp
        }
    );
    if (params.requireContiguous && (!uptime.isUptimeValid || params.stats.missingIntervalCount > 0)) {
        throw new Error('V5 Streaming Manifest Error: contiguous export rejected stream with missing intervals.');
    }

    const expectedFiles = [
        fileNames.continuousFileName,
        fileNames.representationFileName,
        fileNames.strategyEventsFileName,
        fileNames.lifecycleFileName
    ];
    assertExactStringMapKeys(params.fileChecksums, expectedFiles, 'fileChecksums');
    for (const f of expectedFiles) {
        if (typeof params.fileChecksums[f] !== 'string' || !/^[0-9a-f]{64}$/.test(params.fileChecksums[f])) {
            throw new Error(`V5 Streaming Manifest Error: invalid SHA-256 for '${f}'.`);
        }
    }

    const exportAccounting: ExportAccounting = Object.freeze({
        rawSourceCandleCount: params.stats.sourceRowCount,
        acceptedSourceObservationCount: params.stats.acceptedObservationCount,
        rejectedSourceObservationCount: params.stats.rejectedObservationCount,
        tierAContinuousObservationCount: params.continuousRowCount,
        tierAEventRepresentationRowCount: params.candidateRowCount,
        tierBConfirmedTeacherEventCount: params.lifecycleCount,
        tierCOutcomeRowCount: params.candidateRowCount,
        actualFileRowCounts: Object.freeze({
            [fileNames.continuousFileName]: params.continuousRowCount,
            [fileNames.representationFileName]: params.candidateRowCount,
            [fileNames.strategyEventsFileName]: params.candidateRowCount,
            [fileNames.lifecycleFileName]: params.lifecycleCount
        })
    });
    assertV5ExportAccountingContract(exportAccounting, fileNames, params.candidateAccounting, params.lifecycleCount);

    const featureConfigVersion = params.include3m5mMtf
        ? `${ML1_CONFIG_D_VERSION}+${V5_3M5M_MTF_VERSION}`
        : ML1_CONFIG_D_VERSION;

    const frozenBuildConfig = Object.freeze({
        symbol: params.symbol,
        baseTimeframe: params.timeframe,
        datasetVersion: V5_DATASET_VERSION,
        representationSchemaVersion: V5_REPRESENTATION_SCHEMA_VERSION,
        modelInputSchemaVersion: V5_MODEL_INPUT_SCHEMA_VERSION,
        sourceIntervalMs: params.intervalMs,
        featureConfigVersion,
        teacherVersion: V5_TEACHER_VERSION,
        outcomeConfigVersion: V5_OUTCOME_CONFIG_VERSION,
        dateRange: Object.freeze({ startTimestamp: params.startTimestamp, endTimestamp: params.endTimestamp }),
        integrityPolicy: Object.freeze({ ...params.integrityPolicy }),
        exportConfig: Object.freeze({
            exportTierA: true,
            exportTierB: true,
            exportTierC: true,
            separateFiles: true
        })
    });

    const frozenAuditResults: IntegrityAuditResults = Object.freeze({
        passed: true,
        chronologyValid: true,
        identityUnique: true,
        inputOutcomeSeparationValid: true,
        remarks: Object.freeze([
            `V5 Pipeline (PHL Entry Zones + DTFX D/S Context, 3m/5m MTF, PHL-boundary censoring): ` +
                `${params.candidateAccounting.totalCandidateEvents} candidates, ${params.candidateAccounting.eligibleCandidateRows} eligible ` +
                `(all=${params.candidateAccounting.candidatesCompletedAllHorizons}, partial=${params.candidateAccounting.candidatesPartiallyCensored}, full=${params.candidateAccounting.candidatesFullyCensored}), ` +
                `excluded(missingOpen=${params.candidateAccounting.excludedMissingNextOpen}, unwarmedAtr=${params.candidateAccounting.excludedUnwarmedAtr}).`,
            `DTFX Reducer: created=${params.dtfxReducerSummary.totalZonesCreated}, broken=${params.dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary}, ` +
                `legEnded=${params.dtfxReducerSummary.zonesCensoredByLegEnded}, gapReset=${params.dtfxReducerSummary.zonesCensoredByGapReset}, ` +
                `evicted=${params.dtfxReducerSummary.zonesCensoredByEviction}, eos=${params.dtfxReducerSummary.zonesCensoredByEndOfStream}.`,
            `SHA-256 ${fileNames.continuousFileName}: ${params.fileChecksums[fileNames.continuousFileName]}`,
            `SHA-256 ${fileNames.representationFileName}: ${params.fileChecksums[fileNames.representationFileName]}`,
            `SHA-256 ${fileNames.strategyEventsFileName}: ${params.fileChecksums[fileNames.strategyEventsFileName]}`,
            `SHA-256 ${fileNames.lifecycleFileName}: ${params.fileChecksums[fileNames.lifecycleFileName]}`
        ])
    });

    const baseManifest = createDatasetManifest(
        `DS_${params.symbol}_${params.timeframe}_V${V5_DATASET_VERSION}`,
        'BINANCE_SPOT',
        frozenBuildConfig,
        params.stats,
        uptime,
        frozenAuditResults,
        exportAccounting,
        params.mtfStats
    );

    const withTs = params.buildTimestamp === undefined
        ? baseManifest
        : { ...baseManifest, buildTimestamp: params.buildTimestamp };

    const finalizedManifest: DatasetManifest = deepFreeze({
        ...withTs,
        teacherTimeframes: { phl: ['1m', '3m', '5m'], dtfxStrictCbc: ['1m', '3m', '5m'] },
        fileChecksums: {
            [fileNames.continuousFileName]: params.fileChecksums[fileNames.continuousFileName],
            [fileNames.representationFileName]: params.fileChecksums[fileNames.representationFileName],
            [fileNames.strategyEventsFileName]: params.fileChecksums[fileNames.strategyEventsFileName],
            [fileNames.lifecycleFileName]: params.fileChecksums[fileNames.lifecycleFileName]
        },
        zoneLifecycleAccounting: frozenLifeAcct,
        v5PipelineSettings: { requireContiguous: params.requireContiguous, include3m5mMtf: params.include3m5mMtf },
        v5OutcomeAndCensoringAccounting: {
            candidateAccounting: { ...params.candidateAccounting, countsByTimeframe: { ...params.candidateAccounting.countsByTimeframe } },
            dtfxReducerSummary: { ...params.dtfxReducerSummary }
        }
    });

    validateV5DatasetManifest(finalizedManifest);
    return finalizedManifest;
}

function assertStrictPlainObjectDescriptorValues(
    obj: unknown,
    label: string,
    expectedKeys: readonly string[]
): Record<string, unknown> {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error(`V5 Manifest Error: ${label} must be a non-null plain object.`);
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
        throw new Error(`V5 Manifest Error: ${label} has an unexpected prototype.`);
    }
    const ownKeys = Reflect.ownKeys(obj);
    if (ownKeys.length !== expectedKeys.length || ownKeys.some(k => typeof k !== 'string')) {
        throw new Error(`V5 Manifest Error: ${label} keys do not match exact expected string keys.`);
    }
    const out: Record<string, unknown> = {};
    for (const key of expectedKeys) {
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc || !('value' in desc) || !desc.enumerable) {
            throw new Error(`V5 Manifest Error: ${label}.${key} must be an own enumerable data property.`);
        }
        out[key] = desc.value;
    }
    return out;
}

function assertNonNegSafeIntMap(
    vals: Record<string, unknown>,
    keys: readonly string[],
    label: string
): Record<string, number> {
    const out: Record<string, number> = {};
    for (const k of keys) {
        out[k] = assertNonNegativeSafeInt(vals[k], `${label}.${k}`);
    }
    return out;
}

export function validateV5DatasetManifest(
    manifest: DatasetManifest,
    lifecycleRecords?: readonly V5ZoneLifecycleRecord[]
): void {
    if (!manifest || typeof manifest !== 'object') {
        throw new Error('V5 Manifest Error: manifest must be an object.');
    }
    if (manifest.datasetVersion !== V5_DATASET_VERSION ||
        manifest.representationSchemaVersion !== V5_REPRESENTATION_SCHEMA_VERSION ||
        manifest.modelInputSchemaVersion !== V5_MODEL_INPUT_SCHEMA_VERSION ||
        manifest.outcomeVersion !== V5_OUTCOME_CONFIG_VERSION ||
        (manifest.teacherVersion !== V5_TEACHER_VERSION &&
         manifest.teacherVersion !== V5_1_TEACHER_VERSION &&
         manifest.teacherVersion !== V5_2_TEACHER_VERSION)) {
        throw new Error('V5 Manifest Error: V5 dataset/schema/outcome/teacher version mismatch.');
    }
    if (!manifest.auditResults || !manifest.auditResults.passed ||
        !manifest.auditResults.chronologyValid || !manifest.auditResults.identityUnique ||
        !manifest.auditResults.inputOutcomeSeparationValid) {
        throw new Error('V5 Manifest Error: manifest auditResults must have passed.');
    }
    if (manifest.experimentalTeachers !== undefined) {
        throw new Error('V5 Manifest Error: V5 manifest must not contain legacy experimentalTeachers.');
    }

    const settings = manifest.v5PipelineSettings;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
        (Object.getPrototypeOf(settings) !== Object.prototype && Object.getPrototypeOf(settings) !== null)) {
        throw new Error('V5 Manifest Validation Error: v5PipelineSettings must be a plain object.');
    }
    const psKeys = Object.keys(manifest.v5PipelineSettings);
    const hasWarmupCount = Object.prototype.hasOwnProperty.call(manifest.v5PipelineSettings, 'warmupCandleCount');
    const hasWarmupMode = Object.prototype.hasOwnProperty.call(manifest.v5PipelineSettings, 'warmupMode');
    if (hasWarmupCount !== hasWarmupMode) {
        throw new Error('V5 Manifest Validation Error: warmupCandleCount and warmupMode must both be present or both absent.');
    }
    const isV52 = (manifest.teacherVersion as string) === V5_2_TEACHER_VERSION;
    const expectedPsKeys = [
        'requireContiguous',
        'include3m5mMtf',
        ...(isV52 ? ['phlEngine', 'largeCandleSplit'] : []),
        ...(hasWarmupCount ? ['warmupCandleCount', 'warmupMode'] : [])
    ];
    if (psKeys.length !== expectedPsKeys.length || expectedPsKeys.some(k => !Object.prototype.hasOwnProperty.call(manifest.v5PipelineSettings, k))) {
        throw new Error('V5 Manifest Validation Error: invalid v5PipelineSettings keys.');
    }
    const pipelineSettingsRaw = assertStrictPlainObjectDescriptorValues(
        manifest.v5PipelineSettings,
        'v5PipelineSettings',
        expectedPsKeys
    );
    if (typeof pipelineSettingsRaw['requireContiguous'] !== 'boolean' ||
        typeof pipelineSettingsRaw['include3m5mMtf'] !== 'boolean') {
        throw new Error('V5 Manifest Validation Error: v5PipelineSettings fields must be booleans.');
    }
    if (isV52 && (pipelineSettingsRaw['phlEngine'] !== V5_2_PHL_ENGINE ||
        pipelineSettingsRaw['largeCandleSplit'] !== V5_2_LARGE_CANDLE_SPLIT)) {
        throw new Error('V5.2 Manifest Validation Error: invalid StrictCBC-PHL engine settings.');
    }
    if (hasWarmupCount) {
        const wc = pipelineSettingsRaw['warmupCandleCount'];
        const wm = pipelineSettingsRaw['warmupMode'];
        if (wm !== 'NONE' && wm !== 'FEATURE_MTF_ONLY') {
            throw new Error(`V5 Manifest Validation Error: invalid warmupMode '${String(wm)}'.`);
        }
        if (typeof wc !== 'number' || !Number.isSafeInteger(wc) || wc < 0) {
            throw new Error(`V5 Manifest Validation Error: invalid warmupCandleCount '${String(wc)}'.`);
        }
        if ((wc === 0 && wm !== 'NONE') || (wc > 0 && wm !== 'FEATURE_MTF_ONLY')) {
            throw new Error(`V5 Manifest Validation Error: inconsistent warmup pair (${wc}, '${wm}').`);
        }
    }

    const tfRosterRaw = assertStrictPlainObjectDescriptorValues(
        manifest.teacherTimeframes,
        'teacherTimeframes',
        ['phl', 'dtfxStrictCbc']
    );
    assertExactTimeframeArray(tfRosterRaw['phl'], 'teacherTimeframes.phl');
    assertExactTimeframeArray(tfRosterRaw['dtfxStrictCbc'], 'teacherTimeframes.dtfxStrictCbc');

    const fileNames = getV5FileNames(manifest.symbol, manifest.timeframe);
    const expectedFileKeys = [
        fileNames.continuousFileName,
        fileNames.representationFileName,
        fileNames.strategyEventsFileName,
        fileNames.lifecycleFileName
    ] as const;

    const checksumVals = assertStrictPlainObjectDescriptorValues(
        manifest.fileChecksums,
        'fileChecksums',
        expectedFileKeys
    );
    for (const fk of expectedFileKeys) {
        const sha = checksumVals[fk];
        if (typeof sha !== 'string' || !/^[0-9a-f]{64}$/.test(sha)) {
            throw new Error(`V5 Manifest Error: invalid SHA-256 checksum on '${fk}'.`);
        }
    }

    const zlaKeys = [
        'dtfxCreatedCount', 'dtfxRetestedCount', 'dtfxBrokenCount', 'dtfxEvictedCount', 'dtfxGapResetCount', 'dtfxLegEndedCount',
        'dtfxLegEndedByTimeframe',
        'phlCreatedCount', 'phlRetestedCount', 'phlBrokenCount', 'phlEvictedCount', 'phlSupersededCount', 'phlGapResetCount'
    ] as const;
    const zlaRaw = assertStrictPlainObjectDescriptorValues(manifest.zoneLifecycleAccounting, 'zoneLifecycleAccounting', zlaKeys);
    const zlaInts = assertNonNegSafeIntMap(
        zlaRaw,
        [
            'dtfxCreatedCount', 'dtfxRetestedCount', 'dtfxBrokenCount', 'dtfxEvictedCount', 'dtfxGapResetCount', 'dtfxLegEndedCount',
            'phlCreatedCount', 'phlRetestedCount', 'phlBrokenCount', 'phlEvictedCount', 'phlSupersededCount', 'phlGapResetCount'
        ],
        'zoneLifecycleAccounting'
    );
    const legByTfRaw = assertStrictPlainObjectDescriptorValues(
        zlaRaw['dtfxLegEndedByTimeframe'],
        'zoneLifecycleAccounting.dtfxLegEndedByTimeframe',
        ['1m', '3m', '5m']
    );
    const legByTf = assertNonNegSafeIntMap(legByTfRaw, ['1m', '3m', '5m'], 'zoneLifecycleAccounting.dtfxLegEndedByTimeframe');
    if (safeAdd(safeAdd(legByTf['1m'], legByTf['3m'], 'legByTf.1m+3m'), legByTf['5m'], 'legByTf.sum') !== zlaInts['dtfxLegEndedCount']) {
        throw new Error('V5 Manifest Error: dtfxLegEndedByTimeframe sum !== dtfxLegEndedCount.');
    }
    let totalLifecycleRows = 0;
    for (const zk of [
        'dtfxCreatedCount', 'dtfxRetestedCount', 'dtfxBrokenCount', 'dtfxEvictedCount', 'dtfxGapResetCount', 'dtfxLegEndedCount',
        'phlCreatedCount', 'phlRetestedCount', 'phlBrokenCount', 'phlEvictedCount', 'phlSupersededCount', 'phlGapResetCount'
    ]) {
        totalLifecycleRows = safeAdd(totalLifecycleRows, zlaInts[zk], `totalLifecycleRows.${zk}`);
    }

    const v5Root = assertStrictPlainObjectDescriptorValues(
        manifest.v5OutcomeAndCensoringAccounting,
        'v5OutcomeAndCensoringAccounting',
        ['candidateAccounting', 'dtfxReducerSummary']
    );
    const candKeys = [
        'totalCandidateEvents',
        'excludedMissingNextOpen',
        'excludedUnwarmedAtr',
        'eligibleCandidateRows',
        'candidatesCompletedAllHorizons',
        'candidatesPartiallyCensored',
        'candidatesFullyCensored',
        'crossLegOutcomeCount',
        'countsByTimeframe'
    ] as const;
    const candRaw = assertStrictPlainObjectDescriptorValues(
        v5Root['candidateAccounting'],
        'v5OutcomeAndCensoringAccounting.candidateAccounting',
        candKeys
    );
    const candInts = assertNonNegSafeIntMap(
        candRaw,
        [
            'totalCandidateEvents', 'excludedMissingNextOpen', 'excludedUnwarmedAtr',
            'eligibleCandidateRows', 'candidatesCompletedAllHorizons', 'candidatesPartiallyCensored',
            'candidatesFullyCensored', 'crossLegOutcomeCount'
        ],
        'candidateAccounting'
    );
    const tfCountsRaw = assertStrictPlainObjectDescriptorValues(
        candRaw['countsByTimeframe'],
        'candidateAccounting.countsByTimeframe',
        ['1m', '3m', '5m']
    );
    const tfCounts = assertNonNegSafeIntMap(tfCountsRaw, ['1m', '3m', '5m'], 'candidateAccounting.countsByTimeframe');

    const normalizedCandidateAcct: V5CandidateOutcomeAccounting = {
        totalCandidateEvents: candInts['totalCandidateEvents'],
        excludedMissingNextOpen: candInts['excludedMissingNextOpen'],
        excludedUnwarmedAtr: candInts['excludedUnwarmedAtr'],
        eligibleCandidateRows: candInts['eligibleCandidateRows'],
        candidatesCompletedAllHorizons: candInts['candidatesCompletedAllHorizons'],
        candidatesPartiallyCensored: candInts['candidatesPartiallyCensored'],
        candidatesFullyCensored: candInts['candidatesFullyCensored'],
        crossLegOutcomeCount: candInts['crossLegOutcomeCount'],
        countsByTimeframe: {
            '1m': tfCounts['1m'],
            '3m': tfCounts['3m'],
            '5m': tfCounts['5m']
        }
    };
    assertV5CandidateAccountingEquations(normalizedCandidateAcct);

    const redKeys = [
        'totalZonesCreated',
        'zonesCompletedBrokenBeforeBoundary',
        'zonesCensoredByLegEnded',
        'zonesCensoredByGapReset',
        'zonesCensoredByEviction',
        'zonesCensoredByEndOfStream',
        'zonesWithRetestInteractionCount',
        'crossLegLifecycleOrOutcomeCount'
    ] as const;
    const redRaw = assertStrictPlainObjectDescriptorValues(
        v5Root['dtfxReducerSummary'],
        'v5OutcomeAndCensoringAccounting.dtfxReducerSummary',
        redKeys
    );
    const redInts = assertNonNegSafeIntMap(redRaw, redKeys, 'dtfxReducerSummary');
    const normalizedReducerSummary: V5DtfxReducerSummary = {
        totalZonesCreated: redInts['totalZonesCreated'],
        zonesCompletedBrokenBeforeBoundary: redInts['zonesCompletedBrokenBeforeBoundary'],
        zonesCensoredByLegEnded: redInts['zonesCensoredByLegEnded'],
        zonesCensoredByGapReset: redInts['zonesCensoredByGapReset'],
        zonesCensoredByEviction: redInts['zonesCensoredByEviction'],
        zonesCensoredByEndOfStream: redInts['zonesCensoredByEndOfStream'],
        zonesWithRetestInteractionCount: redInts['zonesWithRetestInteractionCount'],
        crossLegLifecycleOrOutcomeCount: redInts['crossLegLifecycleOrOutcomeCount']
    };
    assertV5DtfxReducerSummary(normalizedReducerSummary);

    const normalizedZla: V5ZoneLifecycleAccountingSummary = {
        dtfxCreatedCount: zlaInts['dtfxCreatedCount'],
        dtfxRetestedCount: zlaInts['dtfxRetestedCount'],
        dtfxBrokenCount: zlaInts['dtfxBrokenCount'],
        dtfxEvictedCount: zlaInts['dtfxEvictedCount'],
        dtfxGapResetCount: zlaInts['dtfxGapResetCount'],
        dtfxLegEndedCount: zlaInts['dtfxLegEndedCount'],
        dtfxLegEndedByTimeframe: {
            '1m': legByTf['1m'],
            '3m': legByTf['3m'],
            '5m': legByTf['5m']
        },
        phlCreatedCount: zlaInts['phlCreatedCount'],
        phlRetestedCount: zlaInts['phlRetestedCount'],
        phlBrokenCount: zlaInts['phlBrokenCount'],
        phlEvictedCount: zlaInts['phlEvictedCount'],
        phlSupersededCount: zlaInts['phlSupersededCount'],
        phlGapResetCount: zlaInts['phlGapResetCount']
    };
    assertV5LifecycleVsReducerConsistency(normalizedZla, normalizedReducerSummary, normalizedCandidateAcct);

    const eaCounterKeys = [
        'rawSourceCandleCount',
        'acceptedSourceObservationCount',
        'rejectedSourceObservationCount',
        'tierAContinuousObservationCount',
        'tierAEventRepresentationRowCount',
        'tierBConfirmedTeacherEventCount',
        'tierCOutcomeRowCount'
    ] as const;
    const eaVals = assertStrictPlainObjectDescriptorValues(
        manifest.exportAccounting,
        'exportAccounting',
        [...eaCounterKeys, 'actualFileRowCounts']
    );
    const eaInts = assertNonNegSafeIntMap(eaVals, eaCounterKeys, 'exportAccounting');
    const countValsRaw = assertStrictPlainObjectDescriptorValues(
        eaVals['actualFileRowCounts'],
        'actualFileRowCounts',
        expectedFileKeys
    );
    assertNonNegSafeIntMap(countValsRaw, expectedFileKeys, 'actualFileRowCounts');

    assertV5ExportAccountingContract(
        manifest.exportAccounting,
        fileNames,
        normalizedCandidateAcct,
        totalLifecycleRows
    );
    if (eaInts['acceptedSourceObservationCount'] !== manifest.acceptedObservationCount ||
        eaInts['tierAContinuousObservationCount'] !== manifest.acceptedObservationCount) {
        throw new Error('V5 Manifest Error: exportAccounting accepted/Tier A count disagrees with manifest.acceptedObservationCount.');
    }

    if (lifecycleRecords) {
        assertV5ZoneLifecycleManifestReconciliation(lifecycleRecords, normalizedZla);
    }
}

// =========================================================================
// Stage B Part 2A: V5.1 Serializers & Manifest Builders (Keeps V5.0 Intact)
// =========================================================================

export interface V51FileNames extends V5FileNames {
    readonly dtfxZoneSummaryFileName: string;
}

export function getV51FileNames(symbol: string, interval: string): V51FileNames {
    const base = getV5FileNames(symbol, interval);
    return Object.freeze({
        ...base,
        dtfxZoneSummaryFileName: `MLR1_${symbol}_${interval}_V5_DtfxZoneSummary.csv`
    });
}

export function assertUniqueColumns(columns: readonly string[], label: string): void {
    const seen = new Set<string>();
    for (const c of columns) {
        if (seen.has(c)) {
            throw new Error(`V5.1 Schema Error: duplicate column '${c}' in ${label}.`);
        }
        seen.add(c);
    }
}

export const V5_1_ZONE_LIFECYCLE_COLUMNS: readonly (keyof V51ZoneLifecycleRecord)[] = Object.freeze([
    ...V5_ZONE_LIFECYCLE_COLUMNS,
    'mitigationStatus',
    'isMitigated',
    'mitigatedBaseBarIndex',
    'mitigatedTimestamp',
    'mitigationDepthRaw',
    'bodyMitigationPrice',
    'mitigationThreshold'
]);

export const V5_1_REPRESENTATION_COLUMNS: readonly (keyof V51RepresentationRow)[] = Object.freeze([
    ...V5_REPRESENTATION_COLUMNS,
    'v5_historical_mitigated_demand_count',
    'v5_historical_mitigated_supply_count'
]);

assertV51RepresentationZeroTierCLeakage(V5_1_REPRESENTATION_COLUMNS as readonly string[]);

export const V5_1_STRATEGY_EVENT_COLUMNS: readonly (keyof V51CandidateOutcomeRow)[] = Object.freeze([
    'symbol',
    'timeframe',
    'event_role',
    'outcome_eligible',
    ...(V5_1_REPRESENTATION_COLUMNS as readonly (keyof V51CandidateOutcomeRow)[]),
    'entry_bar_index',
    'entry_time',
    'entry_price',
    'atr_at_confirmation',
    'stop_price',
    'target_price',
    'phl_leg_terminal_bar_index',
    'phl_leg_terminal_reason',
    'observation_cutoff_bar_index',
    'exit_price_60', 'net_r_60', 'outcome_60', 'resolved_bar_index_60', 'censored_60', 'censor_reason_60',
    'exit_price_120', 'net_r_120', 'outcome_120', 'resolved_bar_index_120', 'censored_120', 'censor_reason_120',
    'exit_price_180', 'net_r_180', 'outcome_180', 'resolved_bar_index_180', 'censored_180', 'censor_reason_180'
]);

assertUniqueColumns(V5_1_ZONE_LIFECYCLE_COLUMNS as readonly string[], 'V5_1_ZONE_LIFECYCLE_COLUMNS');
assertUniqueColumns(V5_1_DTFX_ZONE_SUMMARY_COLUMNS as readonly string[], 'V5_1_DTFX_ZONE_SUMMARY_COLUMNS');
assertUniqueColumns(V5_1_REPRESENTATION_COLUMNS as readonly string[], 'V5_1_REPRESENTATION_COLUMNS');
assertUniqueColumns(V5_1_STRATEGY_EVENT_COLUMNS as readonly string[], 'V5_1_STRATEGY_EVENT_COLUMNS');

for (const repCol of V5_1_REPRESENTATION_COLUMNS) {
    if (!V5_1_STRATEGY_EVENT_COLUMNS.includes(repCol as keyof V51CandidateOutcomeRow)) {
        throw new Error(`V5.1 Serializer Contract Error: V5_1_STRATEGY_EVENT_COLUMNS missing '${String(repCol)}'.`);
    }
}

export function assertV51MitigationCounts(row: V51RepresentationRow): void {
    assertNonNegativeSafeInt(row.v5_historical_mitigated_demand_count, 'v5_historical_mitigated_demand_count');
    assertNonNegativeSafeInt(row.v5_historical_mitigated_supply_count, 'v5_historical_mitigated_supply_count');
}

function formatCell(val: unknown): string {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
            throw new Error(`V5.1 Serialization Error: non-finite numeric cell '${String(val)}'.`);
        }
        return String(val);
    }
    return String(val);
}

export function formatV51LifecycleRow(r: V51ZoneLifecycleRecord): string {
    validateV51LifecycleRecord(r);
    return serializeCsvRecord(V5_1_ZONE_LIFECYCLE_COLUMNS.map(col => formatCell(r[col])));
}

export function formatV51DtfxZoneSummaryRow(r: V5DtfxZoneSummaryRecord): string {
    validateV5DtfxZoneSummaryRecord(r);
    return serializeCsvRecord(V5_1_DTFX_ZONE_SUMMARY_COLUMNS.map(col => formatCell(r[col])));
}

export function formatV51RepresentationRow(row: V51RepresentationRow): string {
    assertV51MitigationCounts(row);
    return serializeCsvRecord(V5_1_REPRESENTATION_COLUMNS.map(col => formatCell(row[col])));
}

export function formatV51StrategyEventRow(row: V51CandidateOutcomeRow): string {
    assertV5CandidateOutcomeRowInvariants(row);
    assertV51MitigationCounts(row);
    return serializeCsvRecord(V5_1_STRATEGY_EVENT_COLUMNS.map(col => formatCell(row[col])));
}

export function serializeV51ZoneLifecycleCsv(records: readonly V51ZoneLifecycleRecord[]): string {
    const header = serializeCsvRecord(V5_1_ZONE_LIFECYCLE_COLUMNS as readonly string[]);
    return [header, ...records.map(formatV51LifecycleRow)].join('\r\n');
}

export function serializeV51DtfxZoneSummaryCsv(records: readonly V5DtfxZoneSummaryRecord[]): string {
    const header = serializeCsvRecord(V5_1_DTFX_ZONE_SUMMARY_COLUMNS as readonly string[]);
    return [header, ...records.map(formatV51DtfxZoneSummaryRow)].join('\r\n');
}

export function serializeV51RepresentationCsv(rows: readonly V51RepresentationRow[]): string {
    const header = serializeCsvRecord(V5_1_REPRESENTATION_COLUMNS as readonly string[]);
    return [header, ...rows.map(formatV51RepresentationRow)].join('\r\n');
}

export function serializeV51StrategyEventsCsv(rows: readonly V51CandidateOutcomeRow[]): string {
    const header = serializeCsvRecord(V5_1_STRATEGY_EVENT_COLUMNS as readonly string[]);
    return [header, ...rows.map(formatV51StrategyEventRow)].join('\r\n');
}

export function assertV51DtfxReducerSummary(s: V51DtfxReducerSummary): void {
    if (!s || typeof s !== 'object') {
        throw new Error('V5.1 Reducer Summary Error: dtfxReducerSummary must be an object.');
    }
    assertExactStringMapKeys(
        s as unknown as Record<string, unknown>,
        [
            'totalZonesCreated',
            'zonesCompletedBrokenBeforeBoundary',
            'zonesCompletedMitigated',
            'zonesCensoredByLegEnded',
            'zonesCensoredByGapReset',
            'zonesCensoredByEviction',
            'zonesCensoredByEndOfStream',
            'zonesWithRetestInteractionCount',
            'crossLegLifecycleOrOutcomeCount'
        ],
        'v51.dtfxReducerSummary'
    );
    const total = assertNonNegativeSafeInt(s.totalZonesCreated, 'totalZonesCreated');
    const broken = assertNonNegativeSafeInt(s.zonesCompletedBrokenBeforeBoundary, 'zonesCompletedBrokenBeforeBoundary');
    const mit = assertNonNegativeSafeInt(s.zonesCompletedMitigated, 'zonesCompletedMitigated');
    const legEnded = assertNonNegativeSafeInt(s.zonesCensoredByLegEnded, 'zonesCensoredByLegEnded');
    const gap = assertNonNegativeSafeInt(s.zonesCensoredByGapReset, 'zonesCensoredByGapReset');
    const evict = assertNonNegativeSafeInt(s.zonesCensoredByEviction, 'zonesCensoredByEviction');
    const eos = assertNonNegativeSafeInt(s.zonesCensoredByEndOfStream, 'zonesCensoredByEndOfStream');
    const retested = assertNonNegativeSafeInt(s.zonesWithRetestInteractionCount, 'zonesWithRetestInteractionCount');
    const cross = assertNonNegativeSafeInt(s.crossLegLifecycleOrOutcomeCount, 'crossLegLifecycleOrOutcomeCount');

    const statusSum = safeAdd(
        safeAdd(safeAdd(safeAdd(safeAdd(broken, mit, 'broken+mit'), legEnded, '+legEnded'), gap, '+gap'), evict, '+evict'),
        eos,
        'v51 statusSum'
    );
    if (cross !== 0 || retested > total || total !== statusSum) {
        throw new Error('V5.1 Reducer Summary Error: inconsistent totals or non-zero cross-leg count.');
    }
}

export function buildV51StreamingDatasetManifest(params: {
    readonly symbol: string;
    readonly timeframe: string;
    readonly intervalMs: number;
    readonly include3m5mMtf: boolean;
    readonly requireContiguous: boolean;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
    readonly stats: BackboneStats;
    readonly integrityPolicy: IntegrityPolicy;
    readonly continuousRowCount: number;
    readonly lifecycleCount: number;
    readonly zoneLifecycleAccounting: V51ZoneLifecycleAccountingSummary;
    readonly dtfxZoneSummaryCount: number;
    readonly candidateRowCount: number;
    readonly candidateAccounting: V5CandidateOutcomeAccounting;
    readonly dtfxReducerSummary: V51DtfxReducerSummary;
    readonly fileChecksums: Readonly<Record<string, string>>;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
    readonly mtfStats?: Partial<MissingDataStatistics>;
    readonly buildTimestamp?: number;
    readonly warmupCandleCount?: number;
    readonly warmupMode?: 'NONE' | 'FEATURE_MTF_ONLY';
}): DatasetManifest {
    if (typeof params.symbol !== 'string' || params.symbol.trim().length === 0 ||
        typeof params.timeframe !== 'string' || params.timeframe.trim().length === 0 ||
        !Number.isSafeInteger(params.intervalMs) || params.intervalMs <= 0 ||
        typeof params.include3m5mMtf !== 'boolean' || typeof params.requireContiguous !== 'boolean') {
        throw new Error('V5.1 Manifest Error: invalid symbol/timeframe/intervalMs/settings.');
    }
    let resolvedWarmupMode: 'NONE' | 'FEATURE_MTF_ONLY' | undefined;
    if (params.warmupCandleCount !== undefined) {
        assertNonNegativeSafeInt(params.warmupCandleCount, 'warmupCandleCount');
        resolvedWarmupMode = params.warmupCandleCount > 0 ? 'FEATURE_MTF_ONLY' : 'NONE';
        if (params.warmupMode !== undefined && params.warmupMode !== resolvedWarmupMode) {
            throw new Error(
                `V5.1 Manifest Error: warmupMode (${params.warmupMode}) disagrees with warmupCandleCount (${params.warmupCandleCount}).`
            );
        }
    } else if (params.warmupMode !== undefined) {
        throw new Error('V5.1 Manifest Error: warmupMode requires warmupCandleCount.');
    }
    assertNonNegativeSafeInt(params.continuousRowCount, 'continuousRowCount');
    assertNonNegativeSafeInt(params.lifecycleCount, 'lifecycleCount');
    assertNonNegativeSafeInt(params.dtfxZoneSummaryCount, 'dtfxZoneSummaryCount');
    assertNonNegativeSafeInt(params.candidateRowCount, 'candidateRowCount');

    assertV5CandidateAccountingEquations(params.candidateAccounting);
    assertV51DtfxReducerSummary(params.dtfxReducerSummary);
    if (params.candidateAccounting.eligibleCandidateRows !== params.candidateRowCount) {
        throw new Error('V5.1 Manifest Error: eligibleCandidateRows !== candidateRowCount.');
    }
    if (params.continuousRowCount !== params.stats.acceptedObservationCount) {
        throw new Error(
            `V5.1 Manifest Error: continuousRowCount (${params.continuousRowCount}) !== stats.acceptedObservationCount (${params.stats.acceptedObservationCount}).`
        );
    }
    if (params.dtfxZoneSummaryCount !== params.dtfxReducerSummary.totalZonesCreated) {
        throw new Error('V5.1 Manifest Error: dtfxZoneSummaryCount !== totalZonesCreated.');
    }

    const la = params.zoneLifecycleAccounting;
    if (!la || typeof la !== 'object') {
        throw new Error('V5.1 Manifest Error: zoneLifecycleAccounting must be an object.');
    }
    assertExactStringMapKeys(
        la as unknown as Record<string, unknown>,
        [
            'dtfxCreatedCount',
            'dtfxRetestedCount',
            'dtfxBrokenCount',
            'dtfxMitigatedCount',
            'dtfxEvictedCount',
            'dtfxGapResetCount',
            'dtfxLegEndedCount',
            'dtfxLegEndedByTimeframe',
            'phlCreatedCount',
            'phlRetestedCount',
            'phlBrokenCount',
            'phlEvictedCount',
            'phlSupersededCount',
            'phlGapResetCount'
        ],
        'v51.zoneLifecycleAccounting'
    );
    const laDtfxCreated = assertNonNegativeSafeInt(la.dtfxCreatedCount, 'dtfxCreatedCount');
    const laDtfxRetested = assertNonNegativeSafeInt(la.dtfxRetestedCount, 'dtfxRetestedCount');
    const laDtfxBroken = assertNonNegativeSafeInt(la.dtfxBrokenCount, 'dtfxBrokenCount');
    const laDtfxMit = assertNonNegativeSafeInt(la.dtfxMitigatedCount, 'dtfxMitigatedCount');
    const laDtfxEvicted = assertNonNegativeSafeInt(la.dtfxEvictedCount, 'dtfxEvictedCount');
    const laDtfxGap = assertNonNegativeSafeInt(la.dtfxGapResetCount, 'dtfxGapResetCount');
    const laLegEnded = assertNonNegativeSafeInt(la.dtfxLegEndedCount, 'dtfxLegEndedCount');
    const laPhlCreated = assertNonNegativeSafeInt(la.phlCreatedCount, 'phlCreatedCount');
    const laPhlRetested = assertNonNegativeSafeInt(la.phlRetestedCount, 'phlRetestedCount');
    const laPhlBroken = assertNonNegativeSafeInt(la.phlBrokenCount, 'phlBrokenCount');
    const laPhlEvicted = assertNonNegativeSafeInt(la.phlEvictedCount, 'phlEvictedCount');
    const laPhlSuperseded = assertNonNegativeSafeInt(la.phlSupersededCount, 'phlSupersededCount');
    const laPhlGap = assertNonNegativeSafeInt(la.phlGapResetCount, 'phlGapResetCount');

    const legByTfRaw = assertStrictPlainObjectDescriptorValues(
        la.dtfxLegEndedByTimeframe,
        'zoneLifecycleAccounting.dtfxLegEndedByTimeframe',
        ['1m', '3m', '5m']
    );
    const legByTf = assertNonNegSafeIntMap(legByTfRaw, ['1m', '3m', '5m'], 'zoneLifecycleAccounting.dtfxLegEndedByTimeframe');
    if (safeAdd(safeAdd(legByTf['1m'], legByTf['3m'], 'v51.le1+le3'), legByTf['5m'], 'v51.dtfxLegEndedByTimeframe') !== laLegEnded) {
        throw new Error('V5.1 Manifest Error: dtfxLegEndedByTimeframe sum !== dtfxLegEndedCount.');
    }

    const dtfxSum = safeAdd(
        safeAdd(
            safeAdd(
                safeAdd(
                    safeAdd(safeAdd(laDtfxCreated, laDtfxRetested, 'v51.dc+dr'), laDtfxBroken, '+db'),
                    laDtfxMit,
                    '+dm'
                ),
                laDtfxEvicted,
                '+de'
            ),
            laDtfxGap,
            '+dg'
        ),
        laLegEnded,
        '+dle'
    );
    const phlSum = safeAdd(
        safeAdd(
            safeAdd(
                safeAdd(safeAdd(laPhlCreated, laPhlRetested, 'v51.pc+pr'), laPhlBroken, '+pb'),
                laPhlEvicted,
                '+pe'
            ),
            laPhlSuperseded,
            '+ps'
        ),
        laPhlGap,
        '+pg'
    );
    if (safeAdd(dtfxSum, phlSum, 'v51.totalLifecycleEvents') !== params.lifecycleCount) {
        throw new Error('V5.1 Manifest Error: sum of zoneLifecycleAccounting counters !== lifecycleCount.');
    }

    const red = params.dtfxReducerSummary;
    if (laDtfxRetested === 0 && red.zonesWithRetestInteractionCount !== 0) {
        throw new Error('V5.1 Manifest Error: zonesWithRetestInteractionCount > 0 when dtfxRetestedCount === 0.');
    }
    if (laDtfxRetested > 0 && (red.zonesWithRetestInteractionCount < 1 || red.zonesWithRetestInteractionCount > laDtfxRetested)) {
        throw new Error('V5.1 Manifest Error: zonesWithRetestInteractionCount inconsistent with dtfxRetestedCount.');
    }

    const terminalSum = safeAdd(
        safeAdd(safeAdd(safeAdd(laDtfxBroken, laDtfxMit, 'dtfxBroken+dtfxMitigated'), laLegEnded, '+dtfxLegEnded'), laDtfxGap, '+dtfxGapReset'),
        laDtfxEvicted,
        '+dtfxEvicted'
    );
    if (laDtfxCreated !== red.totalZonesCreated ||
        laDtfxBroken !== red.zonesCompletedBrokenBeforeBoundary ||
        laDtfxMit !== red.zonesCompletedMitigated ||
        laLegEnded !== red.zonesCensoredByLegEnded ||
        laDtfxGap !== red.zonesCensoredByGapReset ||
        laDtfxEvicted !== red.zonesCensoredByEviction ||
        safeAdd(terminalSum, red.zonesCensoredByEndOfStream, 'v51.terminalSum+eos') !== laDtfxCreated ||
        laPhlRetested !== params.candidateAccounting.totalCandidateEvents) {
        throw new Error('V5.1 Manifest Error: lifecycle accounting disagrees with reducer or candidate accounting.');
    }

    const fileNames = getV51FileNames(params.symbol, params.timeframe);
    const expectedFiles = [
        fileNames.continuousFileName,
        fileNames.lifecycleFileName,
        fileNames.dtfxZoneSummaryFileName,
        fileNames.representationFileName,
        fileNames.strategyEventsFileName
    ];
    assertExactStringMapKeys(params.fileChecksums, expectedFiles, 'fileChecksums');
    for (const f of expectedFiles) {
        if (typeof params.fileChecksums[f] !== 'string' || !/^[0-9a-f]{64}$/.test(params.fileChecksums[f])) {
            throw new Error(`V5.1 Manifest Error: invalid SHA-256 for '${f}'.`);
        }
    }

    const uptime = evaluateDatasetUptime(
        params.stats,
        params.integrityPolicy,
        params.intervalMs,
        params.sourceTimestampBounds ?? {
            startTimestamp: params.startTimestamp,
            endTimestamp: params.endTimestamp
        }
    );
    if (params.requireContiguous && (!uptime.isUptimeValid || params.stats.missingIntervalCount > 0)) {
        throw new Error('V5.1 Manifest Error: contiguous export rejected gapped stream.');
    }

    const featureConfigVersion = params.include3m5mMtf
        ? `${ML1_CONFIG_D_VERSION}+${V5_3M5M_MTF_VERSION}`
        : ML1_CONFIG_D_VERSION;

    const exportAccounting: ExportAccounting = {
        rawSourceCandleCount: params.stats.sourceRowCount,
        acceptedSourceObservationCount: params.stats.acceptedObservationCount,
        rejectedSourceObservationCount: params.stats.rejectedObservationCount,
        tierAContinuousObservationCount: params.continuousRowCount,
        tierAEventRepresentationRowCount: params.candidateRowCount,
        tierBConfirmedTeacherEventCount: params.lifecycleCount,
        tierCOutcomeRowCount: params.candidateRowCount,
        actualFileRowCounts: {
            [fileNames.continuousFileName]: params.continuousRowCount,
            [fileNames.lifecycleFileName]: params.lifecycleCount,
            [fileNames.dtfxZoneSummaryFileName]: params.dtfxZoneSummaryCount,
            [fileNames.representationFileName]: params.candidateRowCount,
            [fileNames.strategyEventsFileName]: params.candidateRowCount
        }
    };

    const baseManifest = createDatasetManifest(
        `DS_${params.symbol}_${params.timeframe}_V5_1`,
        'BINANCE_SPOT',
        {
            symbol: params.symbol,
            baseTimeframe: params.timeframe,
            datasetVersion: V5_DATASET_VERSION,
            representationSchemaVersion: V5_1_REPRESENTATION_SCHEMA_VERSION,
            modelInputSchemaVersion: V5_1_MODEL_INPUT_SCHEMA_VERSION,
            sourceIntervalMs: params.intervalMs,
            featureConfigVersion,
            teacherVersion: V5_2_TEACHER_VERSION,
            outcomeConfigVersion: V5_OUTCOME_CONFIG_VERSION,
            dateRange: { startTimestamp: params.startTimestamp, endTimestamp: params.endTimestamp },
            integrityPolicy: params.integrityPolicy,
            exportConfig: { exportTierA: true, exportTierB: true, exportTierC: true, separateFiles: true }
        },
        params.stats,
        uptime,
        {
            passed: true,
            chronologyValid: true,
            identityUnique: true,
            inputOutcomeSeparationValid: true,
            remarks: expectedFiles.map(f => `SHA-256 ${f}: ${params.fileChecksums[f]}`)
        },
        exportAccounting,
        params.mtfStats
    );

    const withTs = params.buildTimestamp === undefined ? baseManifest : { ...baseManifest, buildTimestamp: params.buildTimestamp };
    const manifest: DatasetManifest = deepFreeze({
        ...withTs,
        lifecycleSchemaVersion: V5_1_LIFECYCLE_SCHEMA_VERSION,
        zoneSummarySchemaVersion: V5_1_ZONE_SUMMARY_SCHEMA_VERSION,
        teacherTimeframes: { phl: ['1m', '3m', '5m'], dtfxStrictCbc: ['1m', '3m', '5m'] },
        fileChecksums: { ...params.fileChecksums },
        zoneLifecycleAccounting: { ...la, dtfxLegEndedByTimeframe: { ...la.dtfxLegEndedByTimeframe } },
        v5PipelineSettings: params.warmupCandleCount !== undefined
            ? {
                requireContiguous: params.requireContiguous,
                include3m5mMtf: params.include3m5mMtf,
                phlEngine: V5_2_PHL_ENGINE,
                largeCandleSplit: V5_2_LARGE_CANDLE_SPLIT,
                warmupCandleCount: params.warmupCandleCount,
                warmupMode: resolvedWarmupMode!
            }
            : {
                requireContiguous: params.requireContiguous,
                include3m5mMtf: params.include3m5mMtf,
                phlEngine: V5_2_PHL_ENGINE,
                largeCandleSplit: V5_2_LARGE_CANDLE_SPLIT
            },
        v51MitigationConfig: {
            mitigationThreshold: V5_1_MITIGATION_THRESHOLD,
            triggerRule: V5_1_MITIGATION_TRIGGER_RULE,
            rollingLegWindow: 2,
            dtfxZoneSummaryFileRowCount: params.dtfxZoneSummaryCount
        },
        v5OutcomeAndCensoringAccounting: {
            candidateAccounting: { ...params.candidateAccounting, countsByTimeframe: { ...params.candidateAccounting.countsByTimeframe } },
            dtfxReducerSummary: { ...params.dtfxReducerSummary }
        }
    });

    validateV51ManifestCompatibility(manifest, params.dtfxZoneSummaryCount);
    return manifest;
}
