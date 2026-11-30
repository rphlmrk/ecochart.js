import type { DatasetManifest, ExportAccounting, IntegrityAuditResults } from '../dataset/DatasetManifest';
import { createDatasetManifest, evaluateDatasetUptime } from '../dataset/ObservationBackbone';
import { ML1_CONFIG_D, ML1_CONFIG_D_VERSION } from '../ML1FeatureConfigs';
import { createInitialML1FeatureStateV6, stepML1FeaturesV6 } from '../ML1FeatureEngine';
import {
    assertV5RepresentationZeroTierCLeakage,
    summarizeV5ZoneLifecycleAccounting,
    V5_DATASET_VERSION,
    V5_MODEL_INPUT_SCHEMA_VERSION,
    V5_OUTCOME_CONFIG_VERSION,
    V5_REPRESENTATION_SCHEMA_VERSION,
    V5_TEACHER_VERSION,
    type V5CandidateOutcomeAccounting,
    type V5CandidateOutcomeRow,
    type V5DtfxReducerSummary,
    type V5RepresentationRow,
    type V5ZoneLifecycleRecord
} from './V5OutcomeContracts';
import { MTFV4SerializerCache, v4CsvEscape } from './V4CsvSerializer';
import {
    V5_3M5M_MTF_VERSION,
    type V5PipelineBarStepOutput,
    type V5PipelineConfig,
    type V5PipelineRunner
} from './V5PipelineEngine';

export { MTFV4SerializerCache as MTFV5SerializerCache, v4CsvEscape as v5CsvEscape };

export function getV5FileNames(symbol: string, interval: string) {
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
    return getV5ContinuousColumns(featureKeys, include3m5mMtf).map(v4CsvEscape).join(',');
}

export function formatV5ContinuousRow(
    stepOut: V5PipelineBarStepOutput,
    featureKeys: readonly string[],
    mtfCache: MTFV4SerializerCache,
    include3m5mMtf: boolean
): string {
    const { observation, candle, dataQuality } = stepOut;
    const vals: string[] = [
        v4CsvEscape(stepOut.observationId),
        String(stepOut.sourceTimestamp),
        String(stepOut.observationTimestamp),
        String(candle.open),
        String(candle.high),
        String(candle.low),
        String(candle.close),
        String(candle.volume),
        v4CsvEscape(observation.symbol),
        v4CsvEscape(observation.timeframe),
        v4CsvEscape(JSON.stringify(dataQuality)),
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
        vals.push(v4CsvEscape(mtfCache.cache3m.serializeContext(stepOut.context3m)));
        vals.push(v4CsvEscape(mtfCache.cache3m.serializeDiagnostic(stepOut.htf3mDiagnostic)));
        vals.push(v4CsvEscape(mtfCache.cache5m.serializeContext(stepOut.context5m)));
        vals.push(v4CsvEscape(mtfCache.cache5m.serializeDiagnostic(stepOut.htf5mDiagnostic)));
    }

    return vals.join(',');
}

export function serializeV5ContinuousCsv(
    steps: readonly V5PipelineBarStepOutput[],
    featureKeys: readonly string[] = V5_CANONICAL_1M_FEATURE_KEYS,
    include3m5mMtf = true
): string {
    const cache = new MTFV4SerializerCache();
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
    return (V5_REPRESENTATION_COLUMNS as readonly string[]).map(v4CsvEscape).join(',');
}

function formatV5CellValue(val: unknown, colName: string, rowId: string): string {
    if (val === null || val === undefined) return '';
    if (typeof val === 'number') {
        if (!Number.isFinite(val)) {
            throw new Error(`V5 Serialization Error: non-finite numeric '${colName}' on '${rowId}'.`);
        }
        return String(val);
    }
    return v4CsvEscape(val);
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
    return (V5_STRATEGY_EVENT_COLUMNS as readonly string[]).map(v4CsvEscape).join(',');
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

    if (!auditResults || !auditResults.passed || !auditResults.chronologyValid ||
        !auditResults.identityUnique || !auditResults.inputOutcomeSeparationValid) {
        throw new Error(`V5 Manifest Error: audit failed (${auditResults?.remarks?.join('; ') || 'unknown'}).`);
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
    const uptime = evaluateDatasetUptime(
        stats,
        config.integrityPolicy,
        config.intervalMs,
        config.sourceTimestampBounds ?? { startTimestamp, endTimestamp }
    );
    const fileNames = getV5FileNames(config.symbol, config.interval);
    const zoneLifecycleAccounting = summarizeV5ZoneLifecycleAccounting(lifecycleRecords);

    const exportAccounting: ExportAccounting = {
        rawSourceCandleCount: totalRawCandles,
        acceptedSourceObservationCount: stats.acceptedObservationCount,
        rejectedSourceObservationCount: stats.rejectedObservationCount,
        tierAContinuousObservationCount: stats.acceptedObservationCount,
        tierAEventRepresentationRowCount: params.representationRowCount,
        tierBConfirmedTeacherEventCount: candidateAccounting.totalCandidateEvents,
        tierCOutcomeRowCount: params.strategyEventRowCount,
        actualFileRowCounts: {
            [fileNames.continuousFileName]: params.continuousRowCount,
            [fileNames.representationFileName]: params.representationRowCount,
            [fileNames.strategyEventsFileName]: params.strategyEventRowCount,
            [fileNames.lifecycleFileName]: lifecycleRecords.length
        }
    };

    const manifest = createDatasetManifest(
        `DS_${config.symbol}_${config.interval}_V${V5_DATASET_VERSION}`,
        'BINANCE_SPOT',
        {
            symbol: config.symbol,
            baseTimeframe: config.interval,
            datasetVersion: V5_DATASET_VERSION,
            representationSchemaVersion: V5_REPRESENTATION_SCHEMA_VERSION,
            modelInputSchemaVersion: V5_MODEL_INPUT_SCHEMA_VERSION,
            sourceIntervalMs: config.intervalMs,
            featureConfigVersion: getV5FeatureConfigVersion(config),
            teacherVersion: V5_TEACHER_VERSION,
            outcomeConfigVersion: V5_OUTCOME_CONFIG_VERSION,
            dateRange: { startTimestamp, endTimestamp },
            integrityPolicy: config.integrityPolicy,
            exportConfig: {
                exportTierA: true,
                exportTierB: true,
                exportTierC: true,
                separateFiles: true
            }
        },
        stats,
        uptime,
        {
            passed: auditResults.passed,
            chronologyValid: auditResults.chronologyValid,
            identityUnique: auditResults.identityUnique,
            inputOutcomeSeparationValid: auditResults.inputOutcomeSeparationValid,
            remarks: [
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
            ]
        },
        exportAccounting
    );

    const withTs = params.buildTimestamp === undefined
        ? manifest
        : { ...manifest, buildTimestamp: params.buildTimestamp };

    const finalizedManifest: DatasetManifest = Object.freeze({
        ...withTs,
        teacherTimeframes: Object.freeze({
            phl: Object.freeze([...config.phlTimeframes]),
            dtfxStrictCbc: Object.freeze([...config.dtfxTimeframes])
        }),
        fileChecksums: Object.freeze({
            [fileNames.continuousFileName]: params.fileChecksums.continuousSha256,
            [fileNames.representationFileName]: params.fileChecksums.representationSha256,
            [fileNames.strategyEventsFileName]: params.fileChecksums.strategyEventsSha256,
            [fileNames.lifecycleFileName]: params.fileChecksums.lifecycleSha256
        }),
        zoneLifecycleAccounting,
        v5OutcomeAndCensoringAccounting: Object.freeze({
            candidateAccounting: Object.freeze({
                totalCandidateEvents: candidateAccounting.totalCandidateEvents,
                excludedMissingNextOpen: candidateAccounting.excludedMissingNextOpen,
                excludedUnwarmedAtr: candidateAccounting.excludedUnwarmedAtr,
                eligibleCandidateRows: candidateAccounting.eligibleCandidateRows,
                candidatesCompletedAllHorizons: candidateAccounting.candidatesCompletedAllHorizons,
                candidatesPartiallyCensored: candidateAccounting.candidatesPartiallyCensored,
                candidatesFullyCensored: candidateAccounting.candidatesFullyCensored,
                crossLegOutcomeCount: candidateAccounting.crossLegOutcomeCount,
                countsByTimeframe: Object.freeze({ ...candidateAccounting.countsByTimeframe })
            }),
            dtfxReducerSummary: Object.freeze({
                totalZonesCreated: dtfxReducerSummary.totalZonesCreated,
                zonesCompletedBrokenBeforeBoundary: dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary,
                zonesCensoredByLegEnded: dtfxReducerSummary.zonesCensoredByLegEnded,
                zonesCensoredByGapReset: dtfxReducerSummary.zonesCensoredByGapReset,
                zonesCensoredByEviction: dtfxReducerSummary.zonesCensoredByEviction,
                zonesCensoredByEndOfStream: dtfxReducerSummary.zonesCensoredByEndOfStream,
                zonesWithRetestInteractionCount: dtfxReducerSummary.zonesWithRetestInteractionCount,
                crossLegLifecycleOrOutcomeCount: dtfxReducerSummary.crossLegLifecycleOrOutcomeCount
            })
        })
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
        const v = vals[k];
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
            throw new Error(`V5 Manifest Error: ${label}.${k} must be a nonnegative safe integer.`);
        }
        out[k] = v;
    }
    return out;
}

export function validateV5DatasetManifest(manifest: DatasetManifest): void {
    if (!manifest || typeof manifest !== 'object') {
        throw new Error('V5 Manifest Error: manifest must be an object.');
    }
    if (manifest.datasetVersion !== V5_DATASET_VERSION ||
        manifest.representationSchemaVersion !== V5_REPRESENTATION_SCHEMA_VERSION ||
        manifest.modelInputSchemaVersion !== V5_MODEL_INPUT_SCHEMA_VERSION ||
        manifest.outcomeVersion !== V5_OUTCOME_CONFIG_VERSION ||
        manifest.teacherVersion !== V5_TEACHER_VERSION) {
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
    const validTfs = new Set(['1m', '3m', '5m']);
    if (!manifest.teacherTimeframes ||
        !Array.isArray(manifest.teacherTimeframes.phl) || manifest.teacherTimeframes.phl.length === 0 ||
        manifest.teacherTimeframes.phl.some(tf => !validTfs.has(tf)) ||
        !Array.isArray(manifest.teacherTimeframes.dtfxStrictCbc) || manifest.teacherTimeframes.dtfxStrictCbc.length === 0 ||
        manifest.teacherTimeframes.dtfxStrictCbc.some(tf => !validTfs.has(tf))) {
        throw new Error('V5 Manifest Error: invalid teacherTimeframes.');
    }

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
    if (legByTf['1m'] + legByTf['3m'] + legByTf['5m'] !== zlaInts['dtfxLegEndedCount']) {
        throw new Error('V5 Manifest Error: dtfxLegEndedByTimeframe sum !== dtfxLegEndedCount.');
    }
    const totalLifecycleRows =
        zlaInts['dtfxCreatedCount'] + zlaInts['dtfxRetestedCount'] + zlaInts['dtfxBrokenCount'] +
        zlaInts['dtfxEvictedCount'] + zlaInts['dtfxGapResetCount'] + zlaInts['dtfxLegEndedCount'] +
        zlaInts['phlCreatedCount'] + zlaInts['phlRetestedCount'] + zlaInts['phlBrokenCount'] +
        zlaInts['phlEvictedCount'] + zlaInts['phlSupersededCount'] + zlaInts['phlGapResetCount'];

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

    if (candInts['crossLegOutcomeCount'] !== 0) {
        throw new Error(`V5 Manifest Error: crossLegOutcomeCount must be 0, got ${candInts['crossLegOutcomeCount']}.`);
    }
    if (candInts['totalCandidateEvents'] !== candInts['eligibleCandidateRows'] + candInts['excludedMissingNextOpen'] + candInts['excludedUnwarmedAtr']) {
        throw new Error('V5 Manifest Error: totalCandidateEvents !== eligibleCandidateRows + excluded.');
    }
    if (candInts['eligibleCandidateRows'] !== candInts['candidatesCompletedAllHorizons'] + candInts['candidatesPartiallyCensored'] + candInts['candidatesFullyCensored']) {
        throw new Error('V5 Manifest Error: eligibleCandidateRows !== completedAll + partiallyCensored + fullyCensored.');
    }
    if (candInts['eligibleCandidateRows'] !== tfCounts['1m'] + tfCounts['3m'] + tfCounts['5m']) {
        throw new Error('V5 Manifest Error: eligibleCandidateRows !== sum(countsByTimeframe).');
    }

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
    if (redInts['crossLegLifecycleOrOutcomeCount'] !== 0) {
        throw new Error(`V5 Manifest Error: crossLegLifecycleOrOutcomeCount must be 0, got ${redInts['crossLegLifecycleOrOutcomeCount']}.`);
    }
    const redSum =
        redInts['zonesCompletedBrokenBeforeBoundary'] +
        redInts['zonesCensoredByLegEnded'] +
        redInts['zonesCensoredByGapReset'] +
        redInts['zonesCensoredByEviction'] +
        redInts['zonesCensoredByEndOfStream'];
    if (redInts['totalZonesCreated'] !== redSum) {
        throw new Error(`V5 Manifest Error: dtfxReducerSummary totalZonesCreated (${redInts['totalZonesCreated']}) !== sum (${redSum}).`);
    }
    if (redInts['zonesWithRetestInteractionCount'] > redInts['totalZonesCreated']) {
        throw new Error('V5 Manifest Error: zonesWithRetestInteractionCount > totalZonesCreated.');
    }
    if (redInts['totalZonesCreated'] !== zlaInts['dtfxCreatedCount'] ||
        redInts['zonesCompletedBrokenBeforeBoundary'] !== zlaInts['dtfxBrokenCount'] ||
        redInts['zonesCensoredByLegEnded'] !== zlaInts['dtfxLegEndedCount'] ||
        redInts['zonesCensoredByGapReset'] !== zlaInts['dtfxGapResetCount'] ||
        redInts['zonesCensoredByEviction'] !== zlaInts['dtfxEvictedCount']) {
        throw new Error('V5 Manifest Error: dtfxReducerSummary disagrees with zoneLifecycleAccounting.');
    }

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
    if (eaInts['rawSourceCandleCount'] !== eaInts['acceptedSourceObservationCount'] + eaInts['rejectedSourceObservationCount']) {
        throw new Error('V5 Manifest Error: rawSourceCandleCount !== accepted + rejected.');
    }
    const countValsRaw = assertStrictPlainObjectDescriptorValues(
        eaVals['actualFileRowCounts'],
        'actualFileRowCounts',
        expectedFileKeys
    );
    const countVals = assertNonNegSafeIntMap(countValsRaw, expectedFileKeys, 'actualFileRowCounts');

    if (eaInts['acceptedSourceObservationCount'] !== manifest.acceptedObservationCount ||
        eaInts['tierAContinuousObservationCount'] !== manifest.acceptedObservationCount ||
        countVals[fileNames.continuousFileName] !== manifest.acceptedObservationCount ||
        eaInts['tierBConfirmedTeacherEventCount'] !== candInts['totalCandidateEvents'] ||
        eaInts['tierCOutcomeRowCount'] !== candInts['eligibleCandidateRows'] ||
        eaInts['tierAEventRepresentationRowCount'] !== candInts['eligibleCandidateRows'] ||
        countVals[fileNames.representationFileName] !== candInts['eligibleCandidateRows'] ||
        countVals[fileNames.strategyEventsFileName] !== candInts['eligibleCandidateRows'] ||
        countVals[fileNames.lifecycleFileName] !== totalLifecycleRows) {
        throw new Error('V5 Manifest Error: exportAccounting disagrees with accepted/candidate/eligible/lifecycle populations.');
    }
}
