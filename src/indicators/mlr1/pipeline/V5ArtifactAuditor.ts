import type { DatasetManifest, IntegrityAuditResults } from '../dataset/DatasetManifest';
import { extractDataQuality, generateObservationId, validateCandleOhlcv } from '../dataset/ObservationBackbone';
import {
    HTF_DIAGNOSTIC_ALLOWLIST,
    MTF_COMPLETED_CANDLE_ALLOWLIST,
    MTF_CONTEXT_ALLOWLIST
} from '../dataset/DatasetSchema';
import { ML1_CONFIG_D, ML1_CONFIG_D_3M, ML1_CONFIG_D_5M } from '../ML1FeatureConfigs';
import { createInitialML1FeatureStateV6, stepML1FeaturesV6, validateML1ConfigV6 } from '../ML1FeatureEngine';
import type { ML1Candle, ML1Observation } from '../ML1FeatureTypes';
import { validateV4MTFConfig, type ValidatedV4MTFGlobalConfig } from '../mtf/MTFConfig';
import { createInitialV4MTFState } from '../mtf/MTFState';
import { stepV4MTFCombined } from '../mtf/MTFFeatureEngine';
import { alignV4MTFContext } from '../mtf/MTFAligner';
import type { V4HTFIncompleteDiagnostic, V4MTFState, V4MTFTimeframeContext } from '../mtf/MTFTypes';
import { parseCsvDocumentCRLF } from './CsvRecords';
import {
    assertV51DtfxReducerSummary,
    assertV5CandidateAccountingEquations,
    getV51FileNames,
    getV5Canonical1mFeatureKeys,
    getV5ContinuousColumns,
    getV5FeatureConfigVersion,
    getV5FileNames,
    V5_1_REPRESENTATION_COLUMNS,
    V5_1_STRATEGY_EVENT_COLUMNS,
    V5_1_ZONE_LIFECYCLE_COLUMNS,
    V5_REPRESENTATION_COLUMNS,
    V5_STRATEGY_EVENT_COLUMNS,
    validateV5DatasetManifest
} from './V5CsvSerializer';
import {
    auditV5LifecycleArtifacts,
    buildCompletedNativeIndexTimeline,
    V5_ZONE_LIFECYCLE_COLUMNS
} from './V5LifecycleArtifact';
import {
    createDefaultV5PHLMultiConfigs,
    createInitialV5PHLMultiState,
    stepPHLV5Multi
} from '../teachers/ProtectedHighsLowsTeacher';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCMultiState,
    stepDTFXStrictCBCV5Multi
} from '../teachers/DTFXStrictCBCTeacher';
import {
    assertV51RepresentationZeroTierCLeakage,
    TIER_C_V5_QUARANTINE_LIST,
    assertV5RepresentationZeroTierCLeakage,
    computeV5DepthMetrics,
    computeV5PhlDsOverlapRatio,
    evaluateV5BodyMitigation,
    isV5PhlDsAligned,
    toV51LifecycleRecord,
    V5_1_DTFX_ZONE_SUMMARY_COLUMNS,
    V5_1_MITIGATION_THRESHOLD,
    V5_DATASET_VERSION,
    V5_HORIZONS,
    V5_MAX_HORIZON_BARS,
    V5_STOP_ATR_MULT,
    V5_TARGET_R_MULT,
    V5_TRADE_COST_R,
    V51IncrementalLifecycleAccumulator,
    validateV51LifecycleRecord,
    validateV51ManifestCompatibilityFromCsv,
    validateV5DtfxZoneSummaryRecord,
    validateV5ZoneLifecycleRecord,
    type V51CandidateOutcomeRow,
    type V51DtfxReducerSummary,
    type V51ZoneLifecycleRecord,
    type V5CensorReason,
    type V5Direction,
    type V5DtfxTerminationReason,
    type V5DtfxZoneSummaryRecord,
    type V5HorizonOutcomeClass,
    type V5MitigationStatus,
    type V5PhlRetestCandidateRecord,
    type V5ZoneActivityState,
    type V5ZoneLifecycleEvent,
    type V5ZoneLifecycleRecord,
    type V5ZoneSide,
    type V5ZoneSource,
    type V5ZoneTimeframe
} from './V5OutcomeContracts';
import { createV51PipelineConfig, createV5PipelineConfig, V5_3M5M_MTF_VERSION, V5DtfxZoneLifecycleReducer, V5PipelineRunner, type V5PipelineConfig } from './V5PipelineEngine';

export const V5_REPLAY_TOLERANCE = 1e-12;

export interface V5AuditInput {
    readonly rawCandles: readonly ML1Candle[];
    readonly continuousCsv: string;
    readonly representationCsv: string;
    readonly strategyEventsCsv: string;
    readonly lifecycleCsv: string;
    readonly manifestJson: string;
    readonly include3m5mMtf?: boolean;
    readonly allowGaps?: boolean;
    readonly pipelineConfig?: V5PipelineConfig;
}

const DATA_QUALITY_KEYS = [
    'isSourceValid', 'hasDataGap', 'isDiscontinuity', 'isDuplicate', 'isOutOfOrder', 'isUnexpectedInterval'
] as const;

const QUARANTINED_LOWER = new Set(TIER_C_V5_QUARANTINE_LIST.map(k => k.toLowerCase()));
const VALID_AVAILABILITY = new Set<string>(['UNAVAILABLE', 'WARMING_UP', 'AVAILABLE_VALID', 'STALE']);
const VALID_V5_OUTCOMES = new Set<string>([
    'full_target', 'hard_stop', 'timeout_net_gain', 'timeout_net_loss', 'censored'
]);
const VALID_CENSOR_REASONS = new Set<string>([
    'NONE', 'PHL_LEG_BROKEN', 'PHL_LEG_SUPERSEDED', 'GAP_RESET', 'EVICTED', 'END_OF_STREAM'
]);

const V5_HTF_CANONICAL_FEATURES: ReadonlySet<string> = (() => {
    const res = stepML1FeaturesV6(
        { time: 0, open: 100, high: 101, low: 99, close: 100, volume: 100, isSynthetic: false },
        0,
        createInitialML1FeatureStateV6(ML1_CONFIG_D_3M),
        ML1_CONFIG_D_3M
    );
    const keys = Object.keys(res.observation.features);
    if (keys.length !== 147) {
        throw new Error(`V5ArtifactAuditor Schema Error: expected 147 HTF features, got ${keys.length}.`);
    }
    return new Set(keys);
})();

async function computeUtf8Sha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function assertExactPlainObject(obj: unknown, label: string, expectedKeys: readonly string[]): Record<string, unknown> {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj) || Object.getPrototypeOf(obj) !== Object.prototype) {
        throw new Error(`${label} must be a plain object.`);
    }
    const keys = Object.keys(obj);
    if (keys.length !== expectedKeys.length || expectedKeys.some(k => !Object.prototype.hasOwnProperty.call(obj, k))) {
        throw new Error(`${label} keys mismatch.`);
    }
    return obj as Record<string, unknown>;
}

function assertRecursiveNoQuarantinedKeys(val: unknown, depth = 0): void {
    if (depth > 4) throw new Error('Nested JSON exceeds max depth.');
    if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return;
    if (Array.isArray(val)) {
        for (const item of val) assertRecursiveNoQuarantinedKeys(item, depth + 1);
        return;
    }
    if (typeof val === 'object') {
        for (const k of Object.keys(val)) {
            const lower = k.toLowerCase();
            if (QUARANTINED_LOWER.has(lower) ||
                /(^|_)(entry_(bar|time|price)|exit|stop|target|net_r|outcome|censored|censor_reason|resolved_bar_index|forward|future|horizon|mfe|mae)(_|$)/.test(lower)) {
                throw new Error(`Recursive leakage guard rejected '${k}'.`);
            }
            assertRecursiveNoQuarantinedKeys((val as Record<string, unknown>)[k], depth + 1);
        }
        return;
    }
    throw new Error('Unsupported value in nested JSON.');
}

function parseFiniteNum(raw: string | undefined, label: string): number {
    if (raw === undefined || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)) {
        throw new Error(`Invalid numeric '${label}' (${String(raw)}).`);
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`Non-finite '${label}' (${raw}).`);
    return n;
}

function parseIntNonNeg(raw: string | undefined, label: string): number {
    if (raw === undefined || !/^(?:0|[1-9]\d*)$/.test(raw)) {
        throw new Error(`Invalid non-negative integer '${label}' (${String(raw)}).`);
    }
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Unsafe non-negative integer '${label}' (${raw}).`);
    return n;
}

function parseNullableIntNonNeg(raw: string | undefined, label: string): number | null {
    if (raw === undefined || raw === '') return null;
    return parseIntNonNeg(raw, label);
}

function parseNullableFiniteNum(raw: string | undefined, label: string): number | null {
    if (raw === undefined || raw === '') return null;
    return parseFiniteNum(raw, label);
}

function parseBoolCell(raw: string | undefined, label: string): boolean {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`Invalid boolean '${label}' (${String(raw)}).`);
}

function parseBitStrict(raw: string | undefined, label: string): 0 | 1 {
    if (raw === '0') return 0;
    if (raw === '1') return 1;
    throw new Error(`Invalid bit '${label}' (${String(raw)}).`);
}

function validateHtfJsonPair(
    ctxStr: string,
    diagStr: string,
    expectedTf: '3m' | '5m',
    obsTs: number,
    expectedCtx: V4MTFTimeframeContext,
    expectedDiag: V4HTFIncompleteDiagnostic | null
): void {
    const durationMs = expectedTf === '3m' ? 180_000 : 300_000;
    const expectedSrcCount = expectedTf === '3m' ? 3 : 5;

    const ctxRaw = JSON.parse(ctxStr);
    assertRecursiveNoQuarantinedKeys(ctxRaw);
    const ctx = assertExactPlainObject(ctxRaw, `context${expectedTf}`, MTF_CONTEXT_ALLOWLIST);
    if (ctx['timeframe'] !== expectedTf ||
        typeof ctx['isAvailable'] !== 'boolean' ||
        typeof ctx['isWarmupComplete'] !== 'boolean' ||
        !VALID_AVAILABILITY.has(String(ctx['availabilityStatus']))) {
        throw new Error(`invalid context${expectedTf} status`);
    }
    const featObj = ctx['features'] as Record<string, unknown>;
    const valObj = ctx['validity'] as Record<string, unknown>;
    if (!featObj || typeof featObj !== 'object' || Array.isArray(featObj) ||
        !valObj || typeof valObj !== 'object' || Array.isArray(valObj)) {
        throw new Error(`context${expectedTf} features/validity must be plain objects`);
    }
    let lastCompletedOpen: number | null = null;
    if (ctx['lastCompletedCandle'] === null) {
        if (ctx['lastCompletedOpenTimestamp'] !== null || ctx['lastCompletedCloseTimestamp'] !== null ||
            ctx['contextAgeMs'] !== null || ctx['isAvailable'] !== false ||
            ctx['availabilityStatus'] !== 'UNAVAILABLE' || ctx['isWarmupComplete'] !== false ||
            Object.keys(featObj).length !== 0 || Object.keys(valObj).length !== 0) {
            throw new Error(`null context${expectedTf}.lastCompletedCandle must have empty metadata`);
        }
    } else {
        const mc = assertExactPlainObject(ctx['lastCompletedCandle'], `context${expectedTf}.lastCompletedCandle`, MTF_COMPLETED_CANDLE_ALLOWLIST);
        const mcOpen = mc['openTimestamp'] as number;
        const mcClose = mc['closeTimestamp'] as number;
        const mcO = mc['open'] as number;
        const mcH = mc['high'] as number;
        const mcL = mc['low'] as number;
        const mcC = mc['close'] as number;
        const mcV = mc['volume'] as number;
        if (mc['timeframe'] !== expectedTf || mc['completeness'] !== 'COMPLETE' ||
            !Number.isSafeInteger(mcOpen) || mcOpen < 0 || mcOpen % durationMs !== 0 ||
            mcClose !== mcOpen + durationMs || mcClose > obsTs ||
            ctx['lastCompletedOpenTimestamp'] !== mcOpen || ctx['lastCompletedCloseTimestamp'] !== mcClose ||
            ctx['contextAgeMs'] !== obsTs - mcClose || mc['sourceObservationCount'] !== expectedSrcCount ||
            typeof mcO !== 'number' || !Number.isFinite(mcO) || mcO <= 0 ||
            typeof mcH !== 'number' || !Number.isFinite(mcH) || mcH <= 0 ||
            typeof mcL !== 'number' || !Number.isFinite(mcL) || mcL <= 0 ||
            typeof mcC !== 'number' || !Number.isFinite(mcC) || mcC <= 0 ||
            typeof mcV !== 'number' || !Number.isFinite(mcV) || mcV < 0 ||
            mcH < mcL || mcH < Math.max(mcO, mcC) || mcL > Math.min(mcO, mcC)) {
            throw new Error(`invalid/non-causal context${expectedTf}.lastCompletedCandle`);
        }
        const expectedAvail = ctx['availabilityStatus'] === 'WARMING_UP' || ctx['availabilityStatus'] === 'AVAILABLE_VALID';
        if (ctx['isAvailable'] !== expectedAvail ||
            ctx['isWarmupComplete'] !== (ctx['availabilityStatus'] === 'AVAILABLE_VALID')) {
            throw new Error(`inconsistent context${expectedTf} availability/warmup status`);
        }
        lastCompletedOpen = mcOpen;
        if (Object.keys(featObj).length !== V5_HTF_CANONICAL_FEATURES.size ||
            Object.keys(valObj).length !== V5_HTF_CANONICAL_FEATURES.size) {
            throw new Error(`context${expectedTf} must have exactly 147 features`);
        }
        for (const fk of V5_HTF_CANONICAL_FEATURES) {
            if (!Object.prototype.hasOwnProperty.call(featObj, fk) || !Object.prototype.hasOwnProperty.call(valObj, fk) ||
                typeof featObj[fk] !== 'number' || !Number.isFinite(featObj[fk] as number) || typeof valObj[fk] !== 'boolean') {
                throw new Error(`context${expectedTf} invalid/missing '${fk}'`);
            }
        }
    }

    if (ctx['isAvailable'] !== expectedCtx.isAvailable ||
        ctx['availabilityStatus'] !== expectedCtx.availabilityStatus ||
        ctx['isWarmupComplete'] !== expectedCtx.isWarmupComplete ||
        ctx['lastCompletedOpenTimestamp'] !== expectedCtx.lastCompletedOpenTimestamp ||
        ctx['lastCompletedCloseTimestamp'] !== expectedCtx.lastCompletedCloseTimestamp ||
        ctx['contextAgeMs'] !== expectedCtx.contextAgeMs) {
        throw new Error(`REPLAY_MISMATCH: context${expectedTf} metadata diverges from independent MTF replay`);
    }
    if (expectedCtx.lastCompletedCandle === null) {
        if (ctx['lastCompletedCandle'] !== null) {
            throw new Error(`REPLAY_MISMATCH: context${expectedTf}.lastCompletedCandle expected null`);
        }
    } else {
        const mc = ctx['lastCompletedCandle'] as Record<string, unknown>;
        const ec = expectedCtx.lastCompletedCandle;
        if (!mc || mc['openTimestamp'] !== ec.openTimestamp || mc['closeTimestamp'] !== ec.closeTimestamp ||
            mc['sourceObservationCount'] !== ec.sourceObservationCount ||
            Math.abs((mc['open'] as number) - ec.open) > V5_REPLAY_TOLERANCE ||
            Math.abs((mc['high'] as number) - ec.high) > V5_REPLAY_TOLERANCE ||
            Math.abs((mc['low'] as number) - ec.low) > V5_REPLAY_TOLERANCE ||
            Math.abs((mc['close'] as number) - ec.close) > V5_REPLAY_TOLERANCE ||
            Math.abs((mc['volume'] as number) - ec.volume) > V5_REPLAY_TOLERANCE) {
            throw new Error(`REPLAY_MISMATCH: context${expectedTf}.lastCompletedCandle diverges from independent MTF replay`);
        }
        for (const fk of V5_HTF_CANONICAL_FEATURES) {
            if (Math.abs((featObj[fk] as number) - expectedCtx.features[fk]) > V5_REPLAY_TOLERANCE ||
                valObj[fk] !== expectedCtx.validity[fk]) {
                throw new Error(`REPLAY_MISMATCH: context${expectedTf} feature '${fk}' diverges from independent MTF replay`);
            }
        }
    }

    const diagRaw = JSON.parse(diagStr);
    if (diagRaw !== null) {
        assertRecursiveNoQuarantinedKeys(diagRaw);
        const diag = assertExactPlainObject(diagRaw, `htf${expectedTf}Diagnostic`, HTF_DIAGNOSTIC_ALLOWLIST);
        const dOpen = diag['openTimestamp'] as number;
        const dClose = diag['closeTimestamp'] as number;
        const actualSrc = diag['actualSourceCount'] as number;
        const dup = diag['duplicateCount'] as number;
        const inv = diag['invalidSourceCount'] as number;
        const missing = diag['missingTimestamps'] as unknown[];
        const comp = String(diag['completeness']);
        if (diag['timeframe'] !== expectedTf ||
            typeof dOpen !== 'number' || !Number.isSafeInteger(dOpen) || dOpen < 0 || dOpen % durationMs !== 0 ||
            typeof dClose !== 'number' || !Number.isSafeInteger(dClose) || dClose !== dOpen + durationMs || dClose > obsTs ||
            diag['expectedSourceCount'] !== expectedSrcCount ||
            typeof actualSrc !== 'number' || !Number.isSafeInteger(actualSrc) || actualSrc < 0 || actualSrc > expectedSrcCount ||
            typeof dup !== 'number' || !Number.isSafeInteger(dup) || dup < 0 ||
            typeof inv !== 'number' || !Number.isSafeInteger(inv) || inv < 0 ||
            !Array.isArray(missing) || actualSrc + missing.length !== expectedSrcCount) {
            throw new Error(`invalid htf${expectedTf}Diagnostic`);
        }
        if (comp !== 'INCOMPLETE_MISSING' && comp !== 'INCOMPLETE_DUPLICATE' && comp !== 'INCOMPLETE_INVALID') {
            throw new Error(`htf${expectedTf}Diagnostic invalid completeness '${comp}'`);
        }
        if (inv > 0 && comp !== 'INCOMPLETE_INVALID') throw new Error('diag precedence');
        if (inv === 0 && dup > 0 && comp !== 'INCOMPLETE_DUPLICATE') throw new Error('diag precedence');
        if (comp === 'INCOMPLETE_INVALID' && inv <= 0) throw new Error('INCOMPLETE_INVALID requires invalidSourceCount > 0');
        if (comp === 'INCOMPLETE_DUPLICATE' && (inv !== 0 || dup <= 0)) throw new Error('INCOMPLETE_DUPLICATE requires dup > 0 and inv === 0');
        if (comp === 'INCOMPLETE_MISSING' && (inv !== 0 || dup !== 0 || missing.length === 0 || actualSrc >= expectedSrcCount)) {
            throw new Error('INCOMPLETE_MISSING requires missing timestamps with zero dup/inv');
        }
        let prevMt = -1;
        for (const mt of missing) {
            if (typeof mt !== 'number' || !Number.isSafeInteger(mt) ||
                mt < dOpen || mt >= dClose || (mt - dOpen) % 60_000 !== 0 ||
                (prevMt !== -1 && mt <= prevMt)) {
                throw new Error(`invalid/unsorted/duplicate missingTimestamp inside htf${expectedTf}Diagnostic`);
            }
            prevMt = mt;
        }
        if (lastCompletedOpen !== null && dClose > lastCompletedOpen) {
            throw new Error(`htf${expectedTf}Diagnostic post-dates active candle`);
        }
    }

    if (expectedDiag === null) {
        if (diagRaw !== null) {
            throw new Error(`REPLAY_MISMATCH: htf${expectedTf}Diagnostic expected null`);
        }
    } else {
        if (diagRaw === null) {
            throw new Error(`REPLAY_MISMATCH: htf${expectedTf}Diagnostic expected non-null`);
        }
        const diag = diagRaw as Record<string, unknown>;
        const missing = diag['missingTimestamps'] as number[];
        if (diag['timeframe'] !== expectedDiag.timeframe ||
            diag['openTimestamp'] !== expectedDiag.openTimestamp ||
            diag['closeTimestamp'] !== expectedDiag.closeTimestamp ||
            diag['expectedSourceCount'] !== expectedDiag.expectedSourceCount ||
            diag['actualSourceCount'] !== expectedDiag.actualSourceCount ||
            diag['duplicateCount'] !== expectedDiag.duplicateCount ||
            diag['invalidSourceCount'] !== expectedDiag.invalidSourceCount ||
            diag['completeness'] !== expectedDiag.completeness ||
            missing.length !== expectedDiag.missingTimestamps.length ||
            missing.some((mt, i) => mt !== expectedDiag.missingTimestamps[i])) {
            throw new Error(`REPLAY_MISMATCH: htf${expectedTf}Diagnostic diverges from independent MTF replay`);
        }
    }
}

function buildReplayMtfConfig(symbol: string): ValidatedV4MTFGlobalConfig {
    return validateV4MTFConfig({
        symbol,
        baseTimeframe: '1m',
        config3m: {
            timeframe: '3m',
            durationMs: 180_000,
            alignment: 'UTC_HALF_OPEN',
            expectedSourceIntervalMs: 60_000,
            gapPolicy: 'REJECT_AND_RESET',
            featureConfig: validateML1ConfigV6({
                ...ML1_CONFIG_D_3M,
                symbol,
                emaPeriods: [...ML1_CONFIG_D_3M.emaPeriods],
                atrPeriods: [...ML1_CONFIG_D_3M.atrPeriods],
                rollingRangePeriods: [...ML1_CONFIG_D_3M.rollingRangePeriods],
                momentumPeriods: [...ML1_CONFIG_D_3M.momentumPeriods],
                volumeSmaPeriods: [...ML1_CONFIG_D_3M.volumeSmaPeriods],
                cciPeriods: [...ML1_CONFIG_D_3M.cciPeriods],
                volumeCandleSizePeriods: [],
                smaPeriods: [...ML1_CONFIG_D_3M.smaPeriods]
            })
        },
        config5m: {
            timeframe: '5m',
            durationMs: 300_000,
            alignment: 'UTC_HALF_OPEN',
            expectedSourceIntervalMs: 60_000,
            gapPolicy: 'REJECT_AND_RESET',
            featureConfig: validateML1ConfigV6({
                ...ML1_CONFIG_D_5M,
                symbol,
                emaPeriods: [...ML1_CONFIG_D_5M.emaPeriods],
                atrPeriods: [...ML1_CONFIG_D_5M.atrPeriods],
                rollingRangePeriods: [...ML1_CONFIG_D_5M.rollingRangePeriods],
                momentumPeriods: [...ML1_CONFIG_D_5M.momentumPeriods],
                volumeSmaPeriods: [...ML1_CONFIG_D_5M.volumeSmaPeriods],
                cciPeriods: [...ML1_CONFIG_D_5M.cciPeriods],
                volumeCandleSizePeriods: [],
                smaPeriods: [...ML1_CONFIG_D_5M.smaPeriods]
            })
        }
    });
}

function parseLifecycleRecordRow(cells: readonly string[]): V5ZoneLifecycleRecord {
    const m = new Map<string, string>();
    for (let i = 0; i < V5_ZONE_LIFECYCLE_COLUMNS.length; i++) {
        m.set(V5_ZONE_LIFECYCLE_COLUMNS[i], cells[i]);
    }
    const rec: V5ZoneLifecycleRecord = {
        lifecycleId: m.get('lifecycleId')!,
        zoneId: m.get('zoneId')!,
        symbol: m.get('symbol')!,
        source: m.get('source')! as V5ZoneSource,
        zoneTimeframe: m.get('zoneTimeframe')! as V5ZoneTimeframe,
        zoneSide: m.get('zoneSide')! as V5ZoneSide,
        zoneDirection: m.get('zoneDirection')! as V5Direction,
        eventType: m.get('eventType')! as V5ZoneLifecycleEvent,
        eventDirection: m.get('eventDirection') === '' ? null : (m.get('eventDirection')! as V5Direction),
        zoneActivity: m.get('zoneActivity')! as V5ZoneActivityState,
        eventRole: 'ZONE_LIFECYCLE',
        outcomeEligible: false,
        retestCount: parseIntNonNeg(m.get('retestCount'), 'retestCount'),
        retestEpisodeId: m.get('retestEpisodeId') === '' ? null : m.get('retestEpisodeId')!,
        zoneTop: parseFiniteNum(m.get('zoneTop'), 'zoneTop'),
        zoneBot: parseFiniteNum(m.get('zoneBot'), 'zoneBot'),
        createdSourceTimestamp: parseIntNonNeg(m.get('createdSourceTimestamp'), 'createdSourceTimestamp'),
        createdConfirmationTimestamp: parseIntNonNeg(m.get('createdConfirmationTimestamp'), 'createdConfirmationTimestamp'),
        confirmationTimestamp: parseIntNonNeg(m.get('confirmationTimestamp'), 'confirmationTimestamp'),
        createdBaseBarIndex: parseIntNonNeg(m.get('createdBaseBarIndex'), 'createdBaseBarIndex'),
        confirmationBaseBarIndex: parseIntNonNeg(m.get('confirmationBaseBarIndex'), 'confirmationBaseBarIndex'),
        createdNativeBarIndex: parseIntNonNeg(m.get('createdNativeBarIndex'), 'createdNativeBarIndex'),
        confirmationNativeBarIndex: parseIntNonNeg(m.get('confirmationNativeBarIndex'), 'confirmationNativeBarIndex'),
        zoneAgeBaseBars: parseIntNonNeg(m.get('zoneAgeBaseBars'), 'zoneAgeBaseBars'),
        zoneAgeNativeBars: parseIntNonNeg(m.get('zoneAgeNativeBars'), 'zoneAgeNativeBars'),
        touchDepthNormRaw: parseNullableFiniteNum(m.get('touchDepthNormRaw'), 'touchDepthNormRaw'),
        touchDepthNormClamped: parseNullableFiniteNum(m.get('touchDepthNormClamped'), 'touchDepthNormClamped'),
        closeDepthNormRaw: parseNullableFiniteNum(m.get('closeDepthNormRaw'), 'closeDepthNormRaw'),
        closeDepthNormClamped: parseNullableFiniteNum(m.get('closeDepthNormClamped'), 'closeDepthNormClamped'),
        atr14Valid: parseBoolCell(m.get('atr14Valid'), 'atr14Valid'),
        zoneWidthAtr: parseNullableFiniteNum(m.get('zoneWidthAtr'), 'zoneWidthAtr'),
        supersededByZoneId: m.get('supersededByZoneId') === '' ? null : m.get('supersededByZoneId')!,
        phlLegId: m.get('phlLegId') === '' ? null : m.get('phlLegId')!
    };
    validateV5ZoneLifecycleRecord(rec);
    return rec;
}

export class V5ArtifactAuditor {
    public static async audit(params: V5AuditInput): Promise<IntegrityAuditResults> {
        let chronologyValid = true;
        let identityUnique = true;
        let inputOutcomeSeparationValid = true;
        const remarks: string[] = [];

        const fail = (cat: 'chrono' | 'id' | 'sep' | 'other', msg: string): IntegrityAuditResults => {
            if (cat === 'chrono') chronologyValid = false;
            if (cat === 'id') identityUnique = false;
            if (cat === 'sep') inputOutcomeSeparationValid = false;
            remarks.push(msg);
            return Object.freeze({
                passed: false,
                chronologyValid,
                identityUnique,
                inputOutcomeSeparationValid,
                remarks: Object.freeze([...remarks])
            });
        };

        try {
            if (!Array.isArray(params.rawCandles as unknown) || params.rawCandles.length === 0) {
                return fail('chrono', 'V5 Audit Error: rawCandles must be a non-empty array.');
            }

            // 1. Parse and validate Manifest
            const manifest = JSON.parse(params.manifestJson) as DatasetManifest;
            validateV5DatasetManifest(manifest);

            if (manifest.timeframe !== '1m' || manifest.buildConfig.sourceIntervalMs !== 60_000) {
                return fail('chrono', `V5 Audit Error: requires '1m' (60000ms), got '${manifest.timeframe}' (${manifest.buildConfig.sourceIntervalMs}).`);
            }

            const { requireContiguous, include3m5mMtf } = manifest.v5PipelineSettings!;
            const manifestHasMtf = manifest.featureVersion.includes(V5_3M5M_MTF_VERSION);
            if (manifestHasMtf !== include3m5mMtf) {
                return fail('sep', `V5 Audit Error: manifest featureVersion '${manifest.featureVersion}' disagrees with v5PipelineSettings.include3m5mMtf (${include3m5mMtf}).`);
            }
            if (params.include3m5mMtf !== undefined && params.include3m5mMtf !== include3m5mMtf) {
                return fail('sep', `V5 Audit Error: include3m5mMtf (${params.include3m5mMtf}) disagrees with v5PipelineSettings.include3m5mMtf (${include3m5mMtf}).`);
            }
            const allowGaps = params.allowGaps ?? !requireContiguous;
            if (params.allowGaps !== undefined && params.allowGaps !== !requireContiguous) {
                return fail('chrono', `V5 Audit Error: allowGaps (${params.allowGaps}) disagrees with v5PipelineSettings.requireContiguous (${requireContiguous}).`);
            }
            const expectedMinUptime = requireContiguous ? 1.0 : undefined;
            if (manifest.buildConfig.integrityPolicy.requireMinimumUptimeFraction !== expectedMinUptime) {
                return fail('chrono', 'V5 Audit Error: manifest integrityPolicy.requireMinimumUptimeFraction disagrees with v5PipelineSettings.requireContiguous.');
            }
            const cfg = params.pipelineConfig ?? createV5PipelineConfig({
                symbol: manifest.symbol,
                interval: manifest.timeframe,
                intervalMs: manifest.buildConfig.sourceIntervalMs,
                include3m5mMtf,
                requireContiguous
            });
            if (cfg.symbol !== manifest.symbol ||
                cfg.interval !== manifest.timeframe ||
                cfg.intervalMs !== manifest.buildConfig.sourceIntervalMs ||
                Boolean(cfg.mtfConfig) !== include3m5mMtf ||
                getV5FeatureConfigVersion(cfg) !== manifest.featureVersion ||
                cfg.requireContiguous !== requireContiguous ||
                cfg.phlTimeframes.join(',') !== manifest.teacherTimeframes!.phl.join(',') ||
                cfg.dtfxTimeframes.join(',') !== manifest.teacherTimeframes!.dtfxStrictCbc.join(',')) {
                return fail('sep', 'V5 Audit Error: supplied pipelineConfig disagrees with manifest contract.');
            }
            const fileNames = getV5FileNames(manifest.symbol, manifest.timeframe);

            // 2. Verify SHA-256 checksums across all 4 CSV artifacts
            const [contSha, repSha, evSha, lifeSha] = await Promise.all([
                computeUtf8Sha256Hex(params.continuousCsv),
                computeUtf8Sha256Hex(params.representationCsv),
                computeUtf8Sha256Hex(params.strategyEventsCsv),
                computeUtf8Sha256Hex(params.lifecycleCsv)
            ]);
            const shaChecks: ReadonlyArray<readonly [string, string]> = [
                [fileNames.continuousFileName, contSha],
                [fileNames.representationFileName, repSha],
                [fileNames.strategyEventsFileName, evSha],
                [fileNames.lifecycleFileName, lifeSha]
            ];
            for (const [fName, actualSha] of shaChecks) {
                const expectedSha = manifest.fileChecksums?.[fName];
                if (actualSha !== expectedSha) {
                    return fail('other', `SHA-256 mismatch on '${fName}': actual ${actualSha} !== manifest ${String(expectedSha)}.`);
                }
            }

            // 3. Validate rawCandles timeline
            const rawCandles = params.rawCandles;
            if (!Array.isArray(rawCandles) || rawCandles.length === 0) {
                return fail('chrono', 'V5 Audit Error: rawCandles must be a non-empty array.');
            }
            if (rawCandles.length !== manifest.sourceRowCount || rawCandles.length !== manifest.acceptedObservationCount) {
                return fail('other', `V5 Audit Error: rawCandles length (${rawCandles.length}) !== manifest accepted/source count (${manifest.acceptedObservationCount}).`);
            }
            const gridAnchor = rawCandles[0].time;
            for (let i = 0; i < rawCandles.length; i++) {
                const c = rawCandles[i];
                if (!validateCandleOhlcv(c) || c.time < 1e12 || (c.time - gridAnchor) % 60_000 !== 0) {
                    return fail('chrono', `V5 Audit Error: invalid or off-grid raw candle at bar ${i}.`);
                }
                if (i > 0) {
                    const delta = c.time - rawCandles[i - 1].time;
                    if (delta <= 0) return fail('chrono', `V5 Audit Error: non-increasing raw candle timestamp at bar ${i}.`);
                    if (!allowGaps && delta !== 60_000) {
                        return fail('chrono', `V5 Audit Error: unexpected gap (${delta}ms) at bar ${i} with allowGaps=false.`);
                    }
                }
            }

            // 4. Parse Continuous CSV & verify independent raw-candle 1m + MTF replay
            const contRows = parseCsvDocumentCRLF(params.continuousCsv);
            const contHeader = contRows[0] ?? [];
            const canonicalFeatures = getV5Canonical1mFeatureKeys();
            const expectedContHeaders = getV5ContinuousColumns(canonicalFeatures, include3m5mMtf);

            if (contHeader.some(c => QUARANTINED_LOWER.has(c.toLowerCase())) ||
                contHeader.includes('context15m') || contHeader.includes('htf15mDiagnostic') ||
                contHeader.includes('context1h') || contHeader.includes('htf1hDiagnostic')) {
                return fail('sep', 'V5 Continuous header contains forbidden 15m/1h or Tier C columns.');
            }
            if (contHeader.length !== expectedContHeaders.length ||
                contHeader.some((c, i) => c !== expectedContHeaders[i])) {
                return fail('sep', 'V5 Continuous header does not match exact ordered 150-feature V5 schema.');
            }
            if (contRows.length - 1 !== rawCandles.length ||
                contRows.length - 1 !== manifest.exportAccounting.actualFileRowCounts[fileNames.continuousFileName]) {
                return fail('other', `V5 Continuous row count (${contRows.length - 1}) !== expected (${rawCandles.length}).`);
            }

            const replayFeatureConfig = validateML1ConfigV6({
                ...ML1_CONFIG_D,
                symbol: manifest.symbol,
                timeframe: '1m',
                expectedIntervalMs: 60_000,
                gapDiscontinuityThresholdMs: Math.max(ML1_CONFIG_D.gapDiscontinuityThresholdMs, 60_000 * 5),
                emaPeriods: [...ML1_CONFIG_D.emaPeriods],
                atrPeriods: [...ML1_CONFIG_D.atrPeriods],
                rollingRangePeriods: [...ML1_CONFIG_D.rollingRangePeriods],
                momentumPeriods: [...ML1_CONFIG_D.momentumPeriods],
                volumeSmaPeriods: [...ML1_CONFIG_D.volumeSmaPeriods],
                cciPeriods: [...ML1_CONFIG_D.cciPeriods],
                volumeCandleSizePeriods: [...ML1_CONFIG_D.volumeCandleSizePeriods],
                enableVAM: ML1_CONFIG_D.enableVAM,
                smaPeriods: [...ML1_CONFIG_D.smaPeriods],
                enableMACD: ML1_CONFIG_D.enableMACD,
                bbPeriod: ML1_CONFIG_D.bbPeriod,
                bbStdMult: ML1_CONFIG_D.bbStdMult
            });
            let replayFeatureState = createInitialML1FeatureStateV6(replayFeatureConfig);
            const replayMtfConfig = include3m5mMtf ? buildReplayMtfConfig(manifest.symbol) : null;
            let replayMtfState: V4MTFState | null = replayMtfConfig ? createInitialV4MTFState(replayMtfConfig) : null;

            const seenObsIds = new Set<string>();
            const obsIdByBar = new Array<string>(rawCandles.length);
            const atr14ByBar = new Array<number>(rawCandles.length);
            const atrValidByBar = new Array<boolean>(rawCandles.length);
            const fixedOffset = 11;
            const featCount = canonicalFeatures.length;

            for (let rowIdx = 0; rowIdx < rawCandles.length; rowIdx++) {
                const cells = contRows[rowIdx + 1];
                if (!cells || cells.length !== expectedContHeaders.length) {
                    return fail('other', `V5 Continuous row ${rowIdx} column count mismatch.`);
                }
                const obsId = cells[0];
                const expectedObsId = generateObservationId(manifest.symbol, manifest.timeframe, rawCandles[rowIdx].time, V5_DATASET_VERSION);
                if (!obsId || obsId.trim() === '' || obsId !== expectedObsId || seenObsIds.has(obsId)) {
                    return fail('id', `V5 Continuous row ${rowIdx} has invalid/mismatched/duplicate observation_id '${obsId}' (expected '${expectedObsId}').`);
                }
                seenObsIds.add(obsId);
                obsIdByBar[rowIdx] = obsId;

                const candle = rawCandles[rowIdx];
                const srcTs = parseIntNonNeg(cells[1], 'source_timestamp');
                const obsTs = parseIntNonNeg(cells[2], 'observation_timestamp');
                if (srcTs !== candle.time || obsTs !== srcTs + 60_000) {
                    return fail('chrono', `V5 Continuous row ${rowIdx} timestamp mismatch.`);
                }
                const o = parseFiniteNum(cells[3], 'open');
                const h = parseFiniteNum(cells[4], 'high');
                const l = parseFiniteNum(cells[5], 'low');
                const c = parseFiniteNum(cells[6], 'close');
                const v = parseFiniteNum(cells[7], 'volume');
                if (Math.abs(o - candle.open) > V5_REPLAY_TOLERANCE ||
                    Math.abs(h - candle.high) > V5_REPLAY_TOLERANCE ||
                    Math.abs(l - candle.low) > V5_REPLAY_TOLERANCE ||
                    Math.abs(c - candle.close) > V5_REPLAY_TOLERANCE ||
                    Math.abs(v - candle.volume) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `V5 Continuous row ${rowIdx} OHLCV diverges from raw candle.`);
                }
                if (cells[8] !== manifest.symbol || cells[9] !== '1m') {
                    return fail('sep', `V5 Continuous row ${rowIdx} symbol/timeframe mismatch.`);
                }

                const dq = assertExactPlainObject(JSON.parse(cells[10]), 'data_quality', DATA_QUALITY_KEYS);
                const replayCandle: ML1Candle = Object.freeze({
                    time: candle.time,
                    open: candle.open,
                    high: candle.high,
                    low: candle.low,
                    close: candle.close,
                    volume: candle.volume,
                    isSynthetic: false as const
                });
                const featStep = stepML1FeaturesV6(replayCandle, rowIdx, replayFeatureState, replayFeatureConfig);
                replayFeatureState = featStep.nextState;
                const expectedDq = extractDataQuality(featStep.observation);
                for (const dk of DATA_QUALITY_KEYS) {
                    if (dq[dk] !== expectedDq[dk]) {
                        return fail('other', `V5 Continuous row ${rowIdx} data_quality.${dk} diverges from replay.`);
                    }
                }
                if (dq['isSourceValid'] !== true) {
                    return fail('other', `V5 Continuous row ${rowIdx} data_quality.isSourceValid !== true.`);
                }

                for (let f = 0; f < featCount; f++) {
                    const fk = canonicalFeatures[f];
                    const parsedVal = parseFiniteNum(cells[fixedOffset + f], fk);
                    const parsedValid = parseBoolCell(cells[fixedOffset + featCount + f], `valid_${fk}`);
                    const expVal = featStep.observation.features[fk];
                    const expValid = featStep.observation.validity[fk];
                    if (!Number.isFinite(expVal) || Math.abs(parsedVal - expVal) > V5_REPLAY_TOLERANCE) {
                        return fail('other', `V5 Continuous row ${rowIdx} feature '${fk}' diverges from replay (${parsedVal} vs ${expVal}).`);
                    }
                    if (parsedValid !== expValid) {
                        return fail('other', `V5 Continuous row ${rowIdx} validity 'valid_${fk}' diverges from replay (${parsedValid} vs ${expValid}).`);
                    }
                }
                atr14ByBar[rowIdx] = featStep.observation.features['ATR_14'];
                atrValidByBar[rowIdx] = featStep.observation.validity['ATR_14'] === true;

                if (include3m5mMtf && replayMtfState !== null && replayMtfConfig !== null) {
                    const combined = stepV4MTFCombined(replayCandle, true, replayMtfState, replayMtfConfig, rowIdx);
                    replayMtfState = combined.nextState;
                    const expectedAligned = alignV4MTFContext(obsTs, manifest.symbol, replayMtfState, replayMtfConfig);
                    validateHtfJsonPair(
                        cells[cells.length - 4],
                        cells[cells.length - 3],
                        '3m',
                        obsTs,
                        expectedAligned.context3m,
                        replayMtfState.state3m.aggregation.lastDiagnostic
                    );
                    validateHtfJsonPair(
                        cells[cells.length - 2],
                        cells[cells.length - 1],
                        '5m',
                        obsTs,
                        expectedAligned.context5m,
                        replayMtfState.state5m.aggregation.lastDiagnostic
                    );
                }
            }

            // 5. Lifecycle CSV audit + independent V5DtfxZoneLifecycleReducer replay
            const continuousBaseTimestamps = rawCandles.map(c => c.time);
            const lifeAudit = await auditV5LifecycleArtifacts({
                lifecycleCsv: params.lifecycleCsv,
                manifestJson: params.manifestJson,
                continuousBaseTimestamps,
                allowGaps
            });
            if (!lifeAudit.passed) {
                return fail('chrono', `V5 Lifecycle audit failed: ${lifeAudit.remarks.join('; ')}`);
            }

            const lifeRows = parseCsvDocumentCRLF(params.lifecycleCsv);
            const lifeHdr = lifeRows[0] ?? [];
            if (lifeHdr.length !== V5_ZONE_LIFECYCLE_COLUMNS.length ||
                lifeHdr.some((c, i) => c !== V5_ZONE_LIFECYCLE_COLUMNS[i])) {
                return fail('other', 'V5_ZoneLifecycle.csv header mismatch.');
            }

            const allLifecycleRecords: V5ZoneLifecycleRecord[] = [];
            const phlByBar = new Map<number, V5ZoneLifecycleRecord[]>();
            const dtfxByBar = new Map<number, V5ZoneLifecycleRecord[]>();
            const phlCreatedBarByZoneId = new Map<string, number>();
            const phlTerminalByZoneIdPre = new Map<string, { bar: number; eventType: 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET' }>();
            const phlEvictedByZoneIdPre = new Map<string, number>();
            const phlRetestByEpisodeId = new Map<string, {
                readonly zoneId: string;
                readonly bar: number;
                readonly tf: V5ZoneTimeframe;
                readonly side: V5ZoneSide;
                readonly dir: V5Direction;
                readonly retestCount: number;
            }>();
            for (let r = 1; r < lifeRows.length; r++) {
                const rec = parseLifecycleRecordRow(lifeRows[r]);
                allLifecycleRecords.push(rec);
                const bucket = rec.source === 'PHL' ? phlByBar : dtfxByBar;
                const list = bucket.get(rec.confirmationBaseBarIndex);
                if (list) list.push(rec);
                else bucket.set(rec.confirmationBaseBarIndex, [rec]);

                if (rec.source === 'PHL') {
                    if (rec.phlLegId !== null) {
                        return fail('other', `PHL lifecycle row '${rec.lifecycleId}' must have null phlLegId.`);
                    }
                    if (rec.eventType === 'CREATED') {
                        if (phlCreatedBarByZoneId.has(rec.zoneId)) {
                            return fail('id', `Duplicate PHL CREATED for '${rec.zoneId}'.`);
                        }
                        phlCreatedBarByZoneId.set(rec.zoneId, rec.confirmationBaseBarIndex);
                    } else if (rec.eventType === 'RETESTED') {
                        if (!rec.retestEpisodeId || phlRetestByEpisodeId.has(rec.retestEpisodeId)) {
                            return fail('id', `Duplicate or missing PHL retestEpisodeId '${String(rec.retestEpisodeId)}'.`);
                        }
                        phlRetestByEpisodeId.set(rec.retestEpisodeId, {
                            zoneId: rec.zoneId,
                            bar: rec.confirmationBaseBarIndex,
                            tf: rec.zoneTimeframe,
                            side: rec.zoneSide,
                            dir: rec.zoneDirection,
                            retestCount: rec.retestCount
                        });
                    } else if (rec.eventType === 'EVICTED') {
                        if (phlTerminalByZoneIdPre.has(rec.zoneId) || phlEvictedByZoneIdPre.has(rec.zoneId)) {
                            return fail('other', `Duplicate or contradictory PHL EVICTED/terminal event for '${rec.zoneId}' in lifecycle CSV.`);
                        }
                        phlEvictedByZoneIdPre.set(rec.zoneId, rec.confirmationBaseBarIndex);
                    } else if (rec.eventType === 'BROKEN' || rec.eventType === 'SUPERSEDED' || rec.eventType === 'GAP_RESET') {
                        if (phlTerminalByZoneIdPre.has(rec.zoneId) || phlEvictedByZoneIdPre.has(rec.zoneId)) {
                            return fail('other', `Duplicate or contradictory PHL terminal event for '${rec.zoneId}' in lifecycle CSV.`);
                        }
                        phlTerminalByZoneIdPre.set(rec.zoneId, { bar: rec.confirmationBaseBarIndex, eventType: rec.eventType });
                    }
                }
            }

            // Row-order-independent PHL lifecycle ordering checks (uses bar indices, not CSV row order)
            for (const barKey of phlByBar.keys()) {
                if (barKey < 0 || barKey >= rawCandles.length) {
                    return fail('chrono', `PHL lifecycle event bar ${barKey} out of rawCandles range.`);
                }
            }
            for (const barKey of dtfxByBar.keys()) {
                if (barKey < 0 || barKey >= rawCandles.length) {
                    return fail('chrono', `DTFX lifecycle event bar ${barKey} out of rawCandles range.`);
                }
            }
            for (const [epId, ep] of phlRetestByEpisodeId.entries()) {
                const cBar = phlCreatedBarByZoneId.get(ep.zoneId);
                if (cBar === undefined || ep.bar <= cBar) {
                    return fail('chrono', `PHL RETESTED '${epId}' lacks prior CREATED or occurs on/before creation bar.`);
                }
                const term = phlTerminalByZoneIdPre.get(ep.zoneId);
                if (term && ep.bar >= term.bar) {
                    return fail('chrono', `PHL RETESTED '${epId}' at bar ${ep.bar} occurs on/after terminal '${term.eventType}' bar ${term.bar}.`);
                }
                const evBar = phlEvictedByZoneIdPre.get(ep.zoneId);
                if (evBar !== undefined && ep.bar >= evBar) {
                    return fail('chrono', `PHL RETESTED '${epId}' at bar ${ep.bar} occurs on/after EVICTED bar ${evBar}.`);
                }
            }
            for (const [zId, terminal] of phlTerminalByZoneIdPre.entries()) {
                const cBar = phlCreatedBarByZoneId.get(zId);
                if (cBar === undefined || terminal.bar <= cBar) {
                    return fail('chrono', `PHL terminal '${terminal.eventType}' for '${zId}' lacks prior CREATED or occurs on/before creation bar.`);
                }
            }
            for (const [zId, evBar] of phlEvictedByZoneIdPre.entries()) {
                const cBar = phlCreatedBarByZoneId.get(zId);
                if (cBar === undefined || evBar < cBar) {
                    return fail('chrono', `PHL EVICTED for '${zId}' lacks CREATED or precedes creation bar.`);
                }
            }

            validateV5DatasetManifest(manifest, allLifecycleRecords);
            if (phlRetestByEpisodeId.size !== manifest.v5OutcomeAndCensoringAccounting!.candidateAccounting.totalCandidateEvents) {
                return fail('other', `PHL RETESTED episode count (${phlRetestByEpisodeId.size}) !== manifest totalCandidateEvents.`);
            }

            const activeLegByTf: Record<V5ZoneTimeframe, string | null> = { '1m': null, '3m': null, '5m': null };
            const phlZoneTerminals = new Map<string, {
                readonly bar: number;
                readonly reason: 'PHL_LEG_BROKEN' | 'PHL_LEG_SUPERSEDED' | 'GAP_RESET';
            }>();
            const phlEvictedByZoneId = new Map<string, number>();
            // Artifact consistency verification via production V5DtfxZoneLifecycleReducer replay (not an independent second algorithm)
            const reducer = new V5DtfxZoneLifecycleReducer();
            const phlPhaseRank: Record<string, number> = {
                RETESTED: 0,
                GAP_RESET: 1,
                EVICTED: 2,
                BROKEN: 2,
                SUPERSEDED: 2,
                CREATED: 3
            };
            const orderedPhlBars = [...phlByBar.keys()].sort((a, b) => a - b);
            const phlReplayMap = new Map<number, V5ZoneLifecycleRecord[]>();
            for (const b of orderedPhlBars) {
                phlReplayMap.set(
                    b,
                    [...phlByBar.get(b)!].sort((x, y) =>
                        (phlPhaseRank[x.eventType] ?? 9) - (phlPhaseRank[y.eventType] ?? 9) || x.zoneId.localeCompare(y.zoneId)
                    )
                );
            }
            const dtfxPhaseRank: Record<string, number> = {
                LEG_ENDED: 0,
                BROKEN: 1,
                GAP_RESET: 1,
                CREATED: 2,
                RETESTED: 3,
                EVICTED: 4
            };

            for (let b = 0; b < rawCandles.length; b++) {
                const phlEvents = phlReplayMap.get(b) ?? [];
                for (const tf of ['1m', '3m', '5m'] as const) {
                    const tfPhl = phlEvents.filter(ev => ev.zoneTimeframe === tf);
                    const sameBarTerminatedIds = new Set<string>();
                    for (const ev of tfPhl) {
                        if (ev.eventType === 'RETESTED') {
                            if (phlEvictedByZoneId.has(ev.zoneId) || phlZoneTerminals.has(ev.zoneId)) {
                                return fail('other', `PHL RETESTED after terminal/eviction on '${ev.zoneId}'.`);
                            }
                        }
                    }
                    const gapEv = tfPhl.find(ev => ev.eventType === 'GAP_RESET');
                    if (gapEv) {
                        activeLegByTf[tf] = null;
                        if (phlZoneTerminals.has(gapEv.zoneId) || phlEvictedByZoneId.has(gapEv.zoneId)) {
                            return fail('other', `Duplicate or contradictory PHL terminal event for '${gapEv.zoneId}' in lifecycle CSV.`);
                        }
                        phlZoneTerminals.set(gapEv.zoneId, { bar: b, reason: 'GAP_RESET' });
                        sameBarTerminatedIds.add(gapEv.zoneId);
                        continue;
                    }
                    for (const ev of tfPhl) {
                        if (ev.eventType === 'EVICTED') {
                            if (phlZoneTerminals.has(ev.zoneId) || phlEvictedByZoneId.has(ev.zoneId)) {
                                return fail('other', `Duplicate or contradictory PHL EVICTED/terminal event for '${ev.zoneId}' in lifecycle CSV.`);
                            }
                            phlEvictedByZoneId.set(ev.zoneId, b);
                            sameBarTerminatedIds.add(ev.zoneId);
                            if (activeLegByTf[tf] === ev.zoneId) activeLegByTf[tf] = null;
                        } else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED') {
                            if (phlZoneTerminals.has(ev.zoneId) || phlEvictedByZoneId.has(ev.zoneId)) {
                                return fail('other', `Duplicate or contradictory PHL terminal event for '${ev.zoneId}' in lifecycle CSV.`);
                            }
                            phlZoneTerminals.set(ev.zoneId, {
                                bar: b,
                                reason: ev.eventType === 'BROKEN' ? 'PHL_LEG_BROKEN' : 'PHL_LEG_SUPERSEDED'
                            });
                            sameBarTerminatedIds.add(ev.zoneId);
                            if (activeLegByTf[tf] === ev.zoneId) activeLegByTf[tf] = null;
                        }
                    }
                    for (const ev of tfPhl) {
                        if (ev.eventType === 'CREATED' && !sameBarTerminatedIds.has(ev.zoneId) && activeLegByTf[tf] === null) {
                            activeLegByTf[tf] = ev.zoneId;
                        }
                    }
                }

                const dtfxEvents = (dtfxByBar.get(b) ?? []).slice().sort((a, z) =>
                    a.confirmationBaseBarIndex - z.confirmationBaseBarIndex ||
                    a.zoneTimeframe.localeCompare(z.zoneTimeframe) ||
                    (dtfxPhaseRank[a.eventType] ?? 9) - (dtfxPhaseRank[z.eventType] ?? 9) ||
                    a.lifecycleId.localeCompare(z.lifecycleId)
                );
                reducer.applyEvents(dtfxEvents, activeLegByTf);
            }
            reducer.finalizeEndOfStream(rawCandles.length - 1);

            const replayedSummary = reducer.getSummary();
            const manifestReducer = manifest.v5OutcomeAndCensoringAccounting!.dtfxReducerSummary;
            const reducerFields = [
                'totalZonesCreated',
                'zonesCompletedBrokenBeforeBoundary',
                'zonesCensoredByLegEnded',
                'zonesCensoredByGapReset',
                'zonesCensoredByEviction',
                'zonesCensoredByEndOfStream',
                'zonesWithRetestInteractionCount',
                'crossLegLifecycleOrOutcomeCount'
            ] as const;
            for (const k of reducerFields) {
                if (replayedSummary[k] !== manifestReducer[k]) {
                    return fail('other', `V5 DTFX reducer replay mismatch on '${k}': replayed ${replayedSummary[k]} !== manifest ${manifestReducer[k]}.`);
                }
            }

            // 6. Representation & StrategyEvents Headers, Zero Tier C Leakage & 1:1 Parity
            const repRows = parseCsvDocumentCRLF(params.representationCsv);
            const evRows = parseCsvDocumentCRLF(params.strategyEventsCsv);
            const repHdr = repRows[0] ?? [];
            const evHdr = evRows[0] ?? [];

            if (repHdr.length !== V5_REPRESENTATION_COLUMNS.length ||
                repHdr.some((c, i) => c !== V5_REPRESENTATION_COLUMNS[i])) {
                return fail('sep', 'V5 Representation header mismatch.');
            }
            assertV5RepresentationZeroTierCLeakage(repHdr);

            if (evHdr.length !== V5_STRATEGY_EVENT_COLUMNS.length ||
                evHdr.some((c, i) => c !== V5_STRATEGY_EVENT_COLUMNS[i])) {
                return fail('chrono', 'V5 StrategyEvents header mismatch.');
            }

            const repDataCount = repRows.length - 1;
            const evDataCount = evRows.length - 1;
            const manifestCand = manifest.v5OutcomeAndCensoringAccounting!.candidateAccounting;
            if (repDataCount !== evDataCount ||
                repDataCount !== manifestCand.eligibleCandidateRows ||
                repDataCount !== manifest.exportAccounting.actualFileRowCounts[fileNames.representationFileName] ||
                evDataCount !== manifest.exportAccounting.actualFileRowCounts[fileNames.strategyEventsFileName]) {
                return fail('other', `Representation/StrategyEvents row count mismatch (rep=${repDataCount}, ev=${evDataCount}, manifest=${manifestCand.eligibleCandidateRows}).`);
            }

            const seenEventIds = new Set<string>();
            let completedAll = 0;
            let partiallyCensored = 0;
            let fullyCensored = 0;
            const countsByTf: Record<V5ZoneTimeframe, number> = { '1m': 0, '3m': 0, '5m': 0 };
            const lastBarIndex = rawCandles.length - 1;

            for (let r = 1; r <= evDataCount; r++) {
                const repCells = repRows[r];
                const evCells = evRows[r];
                if (!repCells || repCells.length !== V5_REPRESENTATION_COLUMNS.length) {
                    return fail('sep', `V5 Representation row ${r} column count mismatch.`);
                }
                if (!evCells || evCells.length !== V5_STRATEGY_EVENT_COLUMNS.length) {
                    return fail('other', `V5 StrategyEvents row ${r} column count mismatch.`);
                }

                const repMap = new Map<string, string>();
                for (let c = 0; c < V5_REPRESENTATION_COLUMNS.length; c++) {
                    repMap.set(V5_REPRESENTATION_COLUMNS[c], repCells[c]);
                }
                const evMap = new Map<string, string>();
                for (let c = 0; c < V5_STRATEGY_EVENT_COLUMNS.length; c++) {
                    evMap.set(V5_STRATEGY_EVENT_COLUMNS[c], evCells[c]);
                }

                for (const col of V5_REPRESENTATION_COLUMNS) {
                    if (repMap.get(col) !== evMap.get(col)) {
                        return fail('sep', `1:1 parity mismatch on column '${col}' at row ${r}.`);
                    }
                }

                const eventId = evMap.get('v5_event_id')!;
                if (!eventId || eventId.trim() === '' || seenEventIds.has(eventId)) {
                    return fail('id', `Invalid or duplicate v5_event_id '${eventId}' at row ${r}.`);
                }
                seenEventIds.add(eventId);

                if (evMap.get('symbol') !== manifest.symbol || evMap.get('timeframe') !== '1m' ||
                    evMap.get('event_role') !== 'TRADE_CANDIDATE' || evMap.get('outcome_eligible') !== 'true') {
                    return fail('sep', `Invalid symbol/timeframe/role/eligibility on '${eventId}'.`);
                }

                const phlTf = evMap.get('v5_phl_timeframe') as V5ZoneTimeframe;
                if (phlTf !== '1m' && phlTf !== '3m' && phlTf !== '5m') {
                    return fail('other', `Invalid v5_phl_timeframe '${String(phlTf)}' on '${eventId}'.`);
                }
                countsByTf[phlTf]++;

                const phlSide = evMap.get('v5_phl_zone_side')!;
                const phlDir = evMap.get('v5_phl_direction')!;
                if ((phlSide === 'PHL_BUY_ZONE' && phlDir !== 'bull') ||
                    (phlSide === 'PHL_SELL_ZONE' && phlDir !== 'bear') ||
                    (phlSide !== 'PHL_BUY_ZONE' && phlSide !== 'PHL_SELL_ZONE')) {
                    return fail('other', `Invalid PHL zone side/direction (${phlSide}/${phlDir}) on '${eventId}'.`);
                }

                const confBar = parseIntNonNeg(evMap.get('v5_confirmation_bar_index'), 'v5_confirmation_bar_index');
                const confTs = parseIntNonNeg(evMap.get('v5_confirmation_timestamp'), 'v5_confirmation_timestamp');
                if (confBar >= rawCandles.length || confTs !== rawCandles[confBar].time) {
                    return fail('chrono', `Confirmation bar/timestamp mismatch on '${eventId}'.`);
                }
                if (evMap.get('tierA_observation_id') !== obsIdByBar[confBar]) {
                    return fail('id', `tierA_observation_id mismatch on '${eventId}'.`);
                }

                const tierAAtr = parseFiniteNum(evMap.get('tierA_atr_14'), 'tierA_atr_14');
                const atrAtConf = parseFiniteNum(evMap.get('atr_at_confirmation'), 'atr_at_confirmation');
                if (!atrValidByBar[confBar] ||
                    tierAAtr <= 0 ||
                    Math.abs(tierAAtr - atr14ByBar[confBar]) > V5_REPLAY_TOLERANCE ||
                    Math.abs(atrAtConf - tierAAtr) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `ATR mismatch or unwarmed ATR on '${eventId}'.`);
                }

                const entryBar = parseIntNonNeg(evMap.get('entry_bar_index'), 'entry_bar_index');
                const entryTime = parseIntNonNeg(evMap.get('entry_time'), 'entry_time');
                const entryPrice = parseFiniteNum(evMap.get('entry_price'), 'entry_price');
                if (entryBar !== confBar + 1 || entryBar >= rawCandles.length ||
                    entryTime !== rawCandles[entryBar].time || entryTime <= confTs ||
                    Math.abs(entryPrice - rawCandles[entryBar].open) > V5_REPLAY_TOLERANCE) {
                    return fail('chrono', `Entry bar/time/price mismatch on '${eventId}'.`);
                }

                const isBull = phlDir === 'bull';
                const stopDist = atrAtConf * V5_STOP_ATR_MULT;
                const targetDist = stopDist * V5_TARGET_R_MULT;
                const expStop = isBull ? entryPrice - stopDist : entryPrice + stopDist;
                const expTarget = isBull ? entryPrice + targetDist : entryPrice - targetDist;
                const stopPrice = parseFiniteNum(evMap.get('stop_price'), 'stop_price');
                const targetPrice = parseFiniteNum(evMap.get('target_price'), 'target_price');
                if (Math.abs(stopPrice - expStop) > V5_REPLAY_TOLERANCE ||
                    Math.abs(targetPrice - expTarget) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `Stop/target price mismatch on '${eventId}'.`);
                }

                const phlZoneId = evMap.get('v5_phl_zone_id')!;
                const phlRetestEpisodeId = evMap.get('v5_phl_retest_episode_id')!;
                const phlRetestCount = parseIntNonNeg(evMap.get('v5_phl_retest_count'), 'v5_phl_retest_count');
                const linkedEp = phlRetestByEpisodeId.get(phlRetestEpisodeId);
                if (!linkedEp ||
                    linkedEp.zoneId !== phlZoneId ||
                    linkedEp.bar !== confBar ||
                    linkedEp.tf !== phlTf ||
                    linkedEp.side !== phlSide ||
                    linkedEp.dir !== phlDir ||
                    linkedEp.retestCount !== phlRetestCount) {
                    return fail('id', `Candidate '${eventId}' missing matching PHL RETESTED lifecycle episode '${phlRetestEpisodeId}'.`);
                }

                const alignedDsCnt = parseIntNonNeg(evMap.get('v5_aligned_active_ds_count'), 'v5_aligned_active_ds_count');
                const overlapRatio = parseFiniteNum(evMap.get('v5_best_overlap_phl_to_ds_ratio'), 'v5_best_overlap_phl_to_ds_ratio');
                const overlapId = evMap.get('v5_best_overlap_ds_zone_id') ?? '';
                const overlapTf = evMap.get('v5_best_overlap_ds_timeframe') ?? '';
                if ((alignedDsCnt === 0 && (overlapRatio !== 0 || overlapId !== '' || overlapTf !== '')) ||
                    (alignedDsCnt > 0 && (overlapRatio <= 0 || overlapId === '' || overlapTf === ''))) {
                    return fail('other', `Overlap consistency violation on '${eventId}'.`);
                }

                // Reconcile PHL leg boundary & observation cutoff against lifecycle CSV
                const phlTerm = phlZoneTerminals.get(phlZoneId);
                const evictBar = phlEvictedByZoneId.get(phlZoneId);
                const h180End = entryBar + V5_MAX_HORIZON_BARS - 1;
                let expTermReason: 'NONE' | 'PHL_LEG_BROKEN' | 'PHL_LEG_SUPERSEDED' | 'GAP_RESET' = 'NONE';
                let expTermBar: number | null = null;
                let expCutoff = Math.min(h180End, lastBarIndex);

                if (phlTerm && (phlTerm.reason === 'GAP_RESET' ? phlTerm.bar <= h180End : phlTerm.bar < h180End)) {
                    expTermReason = phlTerm.reason;
                    expTermBar = phlTerm.bar;
                    expCutoff = phlTerm.reason === 'GAP_RESET' ? phlTerm.bar - 1 : phlTerm.bar;
                }

                const actTermBar = parseNullableIntNonNeg(evMap.get('phl_leg_terminal_bar_index'), 'phl_leg_terminal_bar_index');
                const actTermReason = evMap.get('phl_leg_terminal_reason')!;
                const actCutoff = parseIntNonNeg(evMap.get('observation_cutoff_bar_index'), 'observation_cutoff_bar_index');
                if (evictBar !== undefined &&
                    (actCutoff > evictBar || actTermReason === 'PHL_LEG_BROKEN' || actTermReason === 'PHL_LEG_SUPERSEDED')) {
                    return fail('chrono', `Evicted PHL zone '${phlZoneId}' cannot have post-eviction outcomes or be labelled ${actTermReason}.`);
                }
                if (actTermReason !== expTermReason || actTermBar !== expTermBar || actCutoff !== expCutoff) {
                    return fail(
                        'chrono',
                        `Boundary/cutoff mismatch on '${eventId}': got (${actTermReason}, ${String(actTermBar)}, ${actCutoff}), expected (${expTermReason}, ${String(expTermBar)}, ${expCutoff}).`
                    );
                }

                // Independent raw-candle replay across [entryBar .. expCutoff]
                let resolvedBarrier = false;
                let barrierKind: 'hard_stop' | 'full_target' = 'hard_stop';
                let barrierExitPrice = 0;
                let barrierHitBar = -1;

                for (let f = entryBar; f <= expCutoff; f++) {
                    const b = rawCandles[f];
                    if (isBull) {
                        if (b.open <= expStop) { barrierExitPrice = b.open; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (b.open >= expTarget) { barrierExitPrice = b.open; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (b.low <= expStop) { barrierExitPrice = expStop; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (b.high >= expTarget) { barrierExitPrice = expTarget; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                    } else {
                        if (b.open >= expStop) { barrierExitPrice = b.open; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (b.open <= expTarget) { barrierExitPrice = b.open; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (b.high >= expStop) { barrierExitPrice = expStop; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (b.low <= expTarget) { barrierExitPrice = expTarget; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                    }
                }

                let rowCensoredCount = 0;
                for (const h of V5_HORIZONS) {
                    const hEnd = entryBar + h - 1;
                    const actOutcome = evMap.get(`outcome_${h}`) as V5HorizonOutcomeClass;
                    const actExit = parseNullableFiniteNum(evMap.get(`exit_price_${h}`), `exit_price_${h}`);
                    const actNetR = parseNullableFiniteNum(evMap.get(`net_r_${h}`), `net_r_${h}`);
                    const actResBar = parseIntNonNeg(evMap.get(`resolved_bar_index_${h}`), `resolved_bar_index_${h}`);
                    const actCensored = parseIntNonNeg(evMap.get(`censored_${h}`), `censored_${h}`);
                    const actCensorReason = evMap.get(`censor_reason_${h}`) as V5CensorReason;

                    if (!VALID_V5_OUTCOMES.has(actOutcome) || !VALID_CENSOR_REASONS.has(actCensorReason) ||
                        (actCensored !== 0 && actCensored !== 1) || actResBar < entryBar || actResBar > expCutoff) {
                        return fail('other', `Invalid H${h} outcome/censor schema on '${eventId}'.`);
                    }

                    let expCensored = 0;
                    let expCensorReason: V5CensorReason = 'NONE';
                    let expOutcome: V5HorizonOutcomeClass;
                    let expExitPrice: number | null;
                    let expNetR: number | null;
                    let expResBar: number;

                    if (expCutoff >= hEnd) {
                        const hitWithinH = resolvedBarrier && barrierHitBar <= hEnd;
                        expResBar = hitWithinH ? barrierHitBar : hEnd;
                        const px = hitWithinH ? barrierExitPrice : rawCandles[hEnd].close;
                        expExitPrice = px;
                        const grossR = isBull
                            ? (px - entryPrice) / stopDist
                            : (entryPrice - px) / stopDist;
                        expNetR = grossR - V5_TRADE_COST_R;
                        expOutcome = hitWithinH
                            ? barrierKind
                            : (expNetR > 0 ? 'timeout_net_gain' : 'timeout_net_loss') as V5HorizonOutcomeClass;
                    } else if (expTermReason !== 'GAP_RESET' && resolvedBarrier) {
                        expResBar = barrierHitBar;
                        const px = barrierExitPrice;
                        expExitPrice = px;
                        const grossR = isBull
                            ? (px - entryPrice) / stopDist
                            : (entryPrice - px) / stopDist;
                        expNetR = grossR - V5_TRADE_COST_R;
                        expOutcome = barrierKind;
                    } else {
                        expCensored = 1;
                        expCensorReason = expTermReason === 'NONE' ? 'END_OF_STREAM' : expTermReason;
                        expOutcome = 'censored';
                        expExitPrice = null;
                        expNetR = null;
                        expResBar = expCutoff;
                    }

                    if (actCensored !== expCensored ||
                        actCensorReason !== expCensorReason ||
                        actOutcome !== expOutcome ||
                        actResBar !== expResBar) {
                        return fail(
                            'other',
                            `H${h} outcome/censor mismatch on '${eventId}': got (${actOutcome}, cens=${actCensored}, ${actCensorReason}, bar=${actResBar}), expected (${expOutcome}, cens=${expCensored}, ${expCensorReason}, bar=${expResBar}).`
                        );
                    }
                    if (expCensored === 1) {
                        if (actExit !== null || actNetR !== null) {
                            return fail('other', `H${h} censored row must have null exit_price/net_r on '${eventId}'.`);
                        }
                    } else {
                        if (actExit === null || actNetR === null ||
                            Math.abs(actExit - expExitPrice!) > V5_REPLAY_TOLERANCE ||
                            Math.abs(actNetR - expNetR!) > V5_REPLAY_TOLERANCE) {
                            return fail('other', `H${h} numeric replay mismatch on '${eventId}'.`);
                        }
                    }

                    rowCensoredCount += expCensored;
                }

                if (rowCensoredCount === 0) completedAll++;
                else if (rowCensoredCount === 3) fullyCensored++;
                else partiallyCensored++;
            }

            if (completedAll !== manifestCand.candidatesCompletedAllHorizons ||
                partiallyCensored !== manifestCand.candidatesPartiallyCensored ||
                fullyCensored !== manifestCand.candidatesFullyCensored ||
                countsByTf['1m'] !== manifestCand.countsByTimeframe['1m'] ||
                countsByTf['3m'] !== manifestCand.countsByTimeframe['3m'] ||
                countsByTf['5m'] !== manifestCand.countsByTimeframe['5m']) {
                return fail('other', 'StrategyEvents censoring/timeframe counts disagree with manifest candidateAccounting.');
            }

            return Object.freeze({
                passed: true,
                chronologyValid: true,
                identityUnique: true,
                inputOutcomeSeparationValid: true,
                remarks: Object.freeze([])
            });
        } catch (e: any) {
            return fail('other', e?.message || String(e));
        }
    }
}

// =========================================================================
// Stage B Part 2: V5.1 Offline Forensic Artifact Auditor
// =========================================================================

const V5_1_LIFE_FLOAT_COLS = new Set<string>([
    'zoneTop', 'zoneBot', 'touchDepthNormRaw', 'touchDepthNormClamped',
    'closeDepthNormRaw', 'closeDepthNormClamped', 'zoneWidthAtr',
    'mitigationDepthRaw', 'bodyMitigationPrice', 'mitigationThreshold'
]);

const V5_1_LIFE_BOOL_COLS = new Set<string>(['outcomeEligible', 'atr14Valid', 'isMitigated']);
const V5_1_LIFE_NULLABLE_INT_COLS = new Set<string>(['mitigatedBaseBarIndex', 'mitigatedTimestamp']);
const V5_1_LIFE_NULLABLE_STR_COLS = new Set<string>(['eventDirection', 'retestEpisodeId', 'supersededByZoneId', 'phlLegId', 'mitigationStatus']);

const V5_1_STRATEGY_FLOAT_COLS = new Set<string>([
    'tierA_atr_14', 'tierA_exhaustion_14', 'tierA_exhaustion_20',
    'tierA_vcs_ratio_360', 'tierA_vcs_zscore_360', 'tierA_vam_center_dist_atr',
    'tierA_vam_slope_3_atr', 'tierA_vam_efficiency', 'tierA_vam_adx_14',
    'tierA_vam_di_spread_14', 'tierA_vam_rsi_14', 'tierA_sma_20_dist_atr',
    'tierA_sma_50_dist_atr', 'tierA_sma_200_dist_atr', 'tierA_macd_line_atr',
    'tierA_macd_signal_atr', 'tierA_macd_hist_atr', 'tierA_bb_width_20',
    'tierA_bb_pctb_20', 'v5_phl_zone_top', 'v5_phl_zone_bot',
    'v5_phl_zone_width_atr', 'v5_touch_depth_norm_raw', 'v5_touch_depth_norm_clamped',
    'v5_close_depth_norm_raw', 'v5_close_depth_norm_clamped', 'v5_entry_confirmation_score',
    'v5_best_overlap_phl_to_ds_ratio', 'entry_price', 'atr_at_confirmation',
    'stop_price', 'target_price', 'exit_price_60', 'net_r_60',
    'exit_price_120', 'net_r_120', 'exit_price_180', 'net_r_180'
]);

function requireFiniteFeature(features: Readonly<Record<string, number>>, key: string, ctx: string): number {
    if (!Object.prototype.hasOwnProperty.call(features, key)) {
        throw new Error(`V5.1 Audit Error: missing required feature '${key}' (${ctx}).`);
    }
    const v = features[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new Error(`V5.1 Audit Error: non-finite feature '${key}'=${String(v)} (${ctx}).`);
    }
    return v;
}

const V51_TF_RANK: Readonly<Record<V5ZoneTimeframe, number>> = { '1m': 1, '3m': 2, '5m': 3 };
const V51_TF_BIT: Readonly<Record<V5ZoneTimeframe, number>> = { '1m': 1, '3m': 2, '5m': 4 };

export interface V51AuditInput extends V5AuditInput {
    readonly dtfxZoneSummaryCsv: string;
    readonly warmupCandles?: readonly ML1Candle[];
}

function parseV51LifecycleRecordRow(cells: readonly string[]): V51ZoneLifecycleRecord {
    const m = new Map<string, string>();
    for (let i = 0; i < V5_1_ZONE_LIFECYCLE_COLUMNS.length; i++) {
        m.set(String(V5_1_ZONE_LIFECYCLE_COLUMNS[i]), cells[i]);
    }
    const rec: V51ZoneLifecycleRecord = {
        lifecycleId: m.get('lifecycleId')!,
        zoneId: m.get('zoneId')!,
        symbol: m.get('symbol')!,
        source: m.get('source')! as V5ZoneSource,
        zoneTimeframe: m.get('zoneTimeframe')! as V5ZoneTimeframe,
        zoneSide: m.get('zoneSide')! as V5ZoneSide,
        zoneDirection: m.get('zoneDirection')! as V5Direction,
        eventType: m.get('eventType')! as V5ZoneLifecycleEvent,
        eventDirection: m.get('eventDirection') === '' ? null : (m.get('eventDirection')! as V5Direction),
        zoneActivity: m.get('zoneActivity')! as V5ZoneActivityState,
        eventRole: m.get('eventRole')! as V5ZoneLifecycleRecord['eventRole'],
        outcomeEligible: parseBoolCell(m.get('outcomeEligible'), 'outcomeEligible') as V5ZoneLifecycleRecord['outcomeEligible'],
        retestCount: parseIntNonNeg(m.get('retestCount'), 'retestCount'),
        retestEpisodeId: m.get('retestEpisodeId') === '' ? null : m.get('retestEpisodeId')!,
        zoneTop: parseFiniteNum(m.get('zoneTop'), 'zoneTop'),
        zoneBot: parseFiniteNum(m.get('zoneBot'), 'zoneBot'),
        createdSourceTimestamp: parseIntNonNeg(m.get('createdSourceTimestamp'), 'createdSourceTimestamp'),
        createdConfirmationTimestamp: parseIntNonNeg(m.get('createdConfirmationTimestamp'), 'createdConfirmationTimestamp'),
        confirmationTimestamp: parseIntNonNeg(m.get('confirmationTimestamp'), 'confirmationTimestamp'),
        createdBaseBarIndex: parseIntNonNeg(m.get('createdBaseBarIndex'), 'createdBaseBarIndex'),
        confirmationBaseBarIndex: parseIntNonNeg(m.get('confirmationBaseBarIndex'), 'confirmationBaseBarIndex'),
        createdNativeBarIndex: parseIntNonNeg(m.get('createdNativeBarIndex'), 'createdNativeBarIndex'),
        confirmationNativeBarIndex: parseIntNonNeg(m.get('confirmationNativeBarIndex'), 'confirmationNativeBarIndex'),
        zoneAgeBaseBars: parseIntNonNeg(m.get('zoneAgeBaseBars'), 'zoneAgeBaseBars'),
        zoneAgeNativeBars: parseIntNonNeg(m.get('zoneAgeNativeBars'), 'zoneAgeNativeBars'),
        touchDepthNormRaw: parseNullableFiniteNum(m.get('touchDepthNormRaw'), 'touchDepthNormRaw'),
        touchDepthNormClamped: parseNullableFiniteNum(m.get('touchDepthNormClamped'), 'touchDepthNormClamped'),
        closeDepthNormRaw: parseNullableFiniteNum(m.get('closeDepthNormRaw'), 'closeDepthNormRaw'),
        closeDepthNormClamped: parseNullableFiniteNum(m.get('closeDepthNormClamped'), 'closeDepthNormClamped'),
        atr14Valid: parseBoolCell(m.get('atr14Valid'), 'atr14Valid'),
        zoneWidthAtr: parseNullableFiniteNum(m.get('zoneWidthAtr'), 'zoneWidthAtr'),
        supersededByZoneId: m.get('supersededByZoneId') === '' ? null : m.get('supersededByZoneId')!,
        phlLegId: m.get('phlLegId') === '' ? null : m.get('phlLegId')!,
        mitigationStatus: (() => {
            const rawMitStatus = m.get('mitigationStatus');
            if (rawMitStatus !== 'MITIGATED' && rawMitStatus !== 'UNMITIGATED') {
                throw new Error(`V5.1 Lifecycle invalid mitigationStatus '${String(rawMitStatus)}' on '${m.get('lifecycleId') ?? ''}'.`);
            }
            return rawMitStatus;
        })(),
        isMitigated: parseBoolCell(m.get('isMitigated'), 'isMitigated'),
        mitigatedBaseBarIndex: parseNullableIntNonNeg(m.get('mitigatedBaseBarIndex'), 'mitigatedBaseBarIndex'),
        mitigatedTimestamp: parseNullableIntNonNeg(m.get('mitigatedTimestamp'), 'mitigatedTimestamp'),
        mitigationDepthRaw: parseNullableFiniteNum(m.get('mitigationDepthRaw'), 'mitigationDepthRaw'),
        bodyMitigationPrice: parseNullableFiniteNum(m.get('bodyMitigationPrice'), 'bodyMitigationPrice'),
        mitigationThreshold: parseFiniteNum(m.get('mitigationThreshold'), 'mitigationThreshold') as typeof V5_1_MITIGATION_THRESHOLD
    };
    validateV51LifecycleRecord(rec);
    return rec;
}

function parseV51SummaryRecordRow(cells: readonly string[]): V5DtfxZoneSummaryRecord {
    const m = new Map<string, string>();
    for (let i = 0; i < V5_1_DTFX_ZONE_SUMMARY_COLUMNS.length; i++) {
        m.set(String(V5_1_DTFX_ZONE_SUMMARY_COLUMNS[i]), cells[i]);
    }
    const rec: V5DtfxZoneSummaryRecord = {
        zoneId: m.get('zoneId')!,
        symbol: m.get('symbol')!,
        phlLegId: m.get('phlLegId') === '' ? null : m.get('phlLegId')!,
        zoneTimeframe: m.get('zoneTimeframe')! as V5ZoneTimeframe,
        zoneSide: m.get('zoneSide')! as 'DEMAND' | 'SUPPLY',
        zoneDirection: m.get('zoneDirection')! as V5Direction,
        zoneTop: parseFiniteNum(m.get('zoneTop'), 'zoneTop'),
        zoneBot: parseFiniteNum(m.get('zoneBot'), 'zoneBot'),
        fib05: parseFiniteNum(m.get('fib05'), 'fib05'),
        createdBaseBarIndex: parseIntNonNeg(m.get('createdBaseBarIndex'), 'createdBaseBarIndex'),
        createdConfirmationTimestamp: parseIntNonNeg(m.get('createdConfirmationTimestamp'), 'createdConfirmationTimestamp'),
        terminalBaseBarIndex: parseIntNonNeg(m.get('terminalBaseBarIndex'), 'terminalBaseBarIndex'),
        terminalTimestamp: parseIntNonNeg(m.get('terminalTimestamp'), 'terminalTimestamp'),
        retestCountWithinLeg: parseIntNonNeg(m.get('retestCountWithinLeg'), 'retestCountWithinLeg'),
        mitigation_status: m.get('mitigation_status')! as V5MitigationStatus,
        is_mitigated: parseBoolCell(m.get('is_mitigated'), 'is_mitigated'),
        mitigated_base_bar_index: parseNullableIntNonNeg(m.get('mitigated_base_bar_index'), 'mitigated_base_bar_index'),
        mitigated_timestamp: parseNullableIntNonNeg(m.get('mitigated_timestamp'), 'mitigated_timestamp'),
        mitigation_depth_raw: parseFiniteNum(m.get('mitigation_depth_raw'), 'mitigation_depth_raw'),
        mitigation_threshold: parseFiniteNum(m.get('mitigation_threshold'), 'mitigation_threshold') as typeof V5_1_MITIGATION_THRESHOLD,
        termination_reason: m.get('termination_reason')! as V5DtfxTerminationReason
    };
    validateV5DtfxZoneSummaryRecord(rec);
    return rec;
}

function assertNoEarlierDtfxBreakOrMitigation(
    rawCandles: readonly ML1Candle[],
    zone: {
        readonly zoneId: string;
        readonly zoneDirection: 'bull' | 'bear';
        readonly zoneTop: number;
        readonly zoneBot: number;
        readonly fib05: number;
        readonly createdBaseBarIndex: number;
    },
    endBarInclusive: number
): number | null {
    if (!Number.isSafeInteger(zone.createdBaseBarIndex) ||
        zone.createdBaseBarIndex < 0 ||
        zone.createdBaseBarIndex >= rawCandles.length ||
        !Number.isSafeInteger(endBarInclusive) ||
        endBarInclusive < zone.createdBaseBarIndex ||
        endBarInclusive >= rawCandles.length ||
        !Number.isFinite(zone.zoneTop) ||
        !Number.isFinite(zone.zoneBot) ||
        !Number.isFinite(zone.fib05) ||
        zone.zoneTop <= zone.zoneBot ||
        (zone.zoneDirection !== 'bull' && zone.zoneDirection !== 'bear')) {
        throw new Error(`V5.1 Audit Error: invalid scan bounds or zone geometry for '${zone.zoneId}'.`);
    }
    let lastSurvDepth: number | null = null;
    for (let kb = zone.createdBaseBarIndex + 1; kb <= endBarInclusive; kb++) {
        const rc = rawCandles[kb];
        if (!rc || !Number.isFinite(rc.open) || rc.open <= 0 ||
            !Number.isFinite(rc.high) || rc.high <= 0 ||
            !Number.isFinite(rc.low) || rc.low <= 0 ||
            !Number.isFinite(rc.close) || rc.close <= 0) {
            throw new Error(`V5.1 Audit Error: invalid OHLC at raw candle ${kb}.`);
        }
        const broke = zone.zoneDirection === 'bull' ? rc.close < zone.zoneBot : rc.close > zone.zoneTop;
        if (broke) {
            throw new Error(`V5.1 Audit Error: zone '${zone.zoneId}' broke at bar ${kb} (missed BROKEN).`);
        }
        const evM = evaluateV5BodyMitigation({
            zoneDirection: zone.zoneDirection,
            zoneTop: zone.zoneTop,
            zoneBot: zone.zoneBot,
            fib05: zone.fib05,
            open: rc.open,
            close: rc.close
        });
        if (evM.mitigated) {
            throw new Error(`V5.1 Audit Error: zone '${zone.zoneId}' mitigated at bar ${kb} (missed MITIGATED).`);
        }
        lastSurvDepth = evM.bodyDepthRaw;
    }
    return lastSurvDepth;
}

export class V51ArtifactAuditor {
    public static async audit(params: V51AuditInput): Promise<IntegrityAuditResults> {
        let chronologyValid = true;
        let identityUnique = true;
        let inputOutcomeSeparationValid = true;
        const remarks: string[] = [];

        const fail = (cat: 'chrono' | 'id' | 'sep' | 'other', msg: string): IntegrityAuditResults => {
            if (cat === 'chrono') chronologyValid = false;
            if (cat === 'id') identityUnique = false;
            if (cat === 'sep') inputOutcomeSeparationValid = false;
            remarks.push(msg);
            return Object.freeze({
                passed: false,
                chronologyValid,
                identityUnique,
                inputOutcomeSeparationValid,
                remarks: Object.freeze([...remarks])
            });
        };

        try {
            if (!Array.isArray(params.rawCandles as unknown) || params.rawCandles.length === 0) {
                return fail('chrono', 'V5.1 Audit Error: rawCandles must be a non-empty array.');
            }

            // 1. Parse & validate V5.1 Manifest + DTFX Zone Summary CSV count compatibility
            const manifest = JSON.parse(params.manifestJson) as DatasetManifest;
            validateV51ManifestCompatibilityFromCsv(manifest, params.dtfxZoneSummaryCsv);

            if (manifest.timeframe !== '1m' || manifest.buildConfig.sourceIntervalMs !== 60_000) {
                return fail('chrono', `V5.1 Audit Error: requires '1m' (60000ms), got '${manifest.timeframe}' (${manifest.buildConfig.sourceIntervalMs}).`);
            }
            if (!manifest.v5PipelineSettings || !manifest.teacherTimeframes || !manifest.v5OutcomeAndCensoringAccounting || !manifest.zoneLifecycleAccounting) {
                return fail('other', 'V5.1 Audit Error: manifest missing required V5 pipeline settings or accounting.');
            }

            const { requireContiguous, include3m5mMtf, warmupCandleCount, warmupMode } = manifest.v5PipelineSettings;
            if (warmupCandleCount !== undefined && (!Number.isSafeInteger(warmupCandleCount) || warmupCandleCount < 0)) {
                return fail('other', `V5.1 Audit Error: invalid manifest.v5PipelineSettings.warmupCandleCount (${String(warmupCandleCount)}).`);
            }
            if (warmupMode !== undefined) {
                const expectedMode = (warmupCandleCount ?? 0) > 0 ? 'FEATURE_MTF_ONLY' : 'NONE';
                if (warmupCandleCount === undefined || warmupMode !== expectedMode) {
                    return fail('other', `V5.1 Audit Error: invalid manifest.v5PipelineSettings.warmupMode (${String(warmupMode)}).`);
                }
            }
            const warmupCandles = params.warmupCandles ?? [];
            if (!Array.isArray(warmupCandles as unknown) || (warmupCandleCount ?? 0) !== warmupCandles.length) {
                return fail('chrono', `V5.1 Audit Error: manifest warmupCandleCount (${warmupCandleCount ?? 0}) !== warmupCandles length (${Array.isArray(warmupCandles) ? warmupCandles.length : 'invalid'}).`);
            }
            const manifestHasMtf = manifest.featureVersion.includes(V5_3M5M_MTF_VERSION);
            if (manifestHasMtf !== include3m5mMtf) {
                return fail('sep', `V5.1 Audit Error: manifest featureVersion '${manifest.featureVersion}' disagrees with include3m5mMtf (${include3m5mMtf}).`);
            }
            if (params.include3m5mMtf !== undefined && params.include3m5mMtf !== include3m5mMtf) {
                return fail('sep', `V5.1 Audit Error: include3m5mMtf (${params.include3m5mMtf}) disagrees with manifest (${include3m5mMtf}).`);
            }
            const allowGaps = params.allowGaps ?? !requireContiguous;
            if (params.allowGaps !== undefined && params.allowGaps !== !requireContiguous) {
                return fail('chrono', `V5.1 Audit Error: allowGaps (${params.allowGaps}) disagrees with requireContiguous (${requireContiguous}).`);
            }
            const expectedMinUptime = requireContiguous ? 1.0 : undefined;
            if (manifest.buildConfig.integrityPolicy.requireMinimumUptimeFraction !== expectedMinUptime) {
                return fail('chrono', 'V5.1 Audit Error: manifest integrityPolicy.requireMinimumUptimeFraction disagrees with requireContiguous.');
            }

            const cfg = params.pipelineConfig ?? createV51PipelineConfig({
                symbol: manifest.symbol,
                interval: manifest.timeframe,
                intervalMs: manifest.buildConfig.sourceIntervalMs,
                include3m5mMtf,
                requireContiguous
            });
            if (cfg.enableBodyFib05Mitigation !== true ||
                cfg.symbol !== manifest.symbol ||
                cfg.interval !== manifest.timeframe ||
                cfg.intervalMs !== manifest.buildConfig.sourceIntervalMs ||
                Boolean(cfg.mtfConfig) !== include3m5mMtf ||
                getV5FeatureConfigVersion(cfg) !== manifest.featureVersion ||
                cfg.requireContiguous !== requireContiguous ||
                cfg.phlTimeframes.join(',') !== manifest.teacherTimeframes.phl.join(',') ||
                cfg.dtfxTimeframes.join(',') !== manifest.teacherTimeframes.dtfxStrictCbc.join(',')) {
                return fail('sep', 'V5.1 Audit Error: supplied pipelineConfig disagrees with manifest contract.');
            }

            const defaultPhlCfgs = createDefaultV5PHLMultiConfigs(cfg.symbol, cfg.interval, cfg.intervalMs, cfg.phlTimeframes, {
                largeCandleSplit: '0.40% (Synth3)'
            });
            const defaultDtfxCfgs = createDefaultV5DTFXStrictCBCMultiConfigs(cfg.symbol, cfg.interval, cfg.intervalMs, cfg.dtfxTimeframes, {
                largeCandleSplit: '0.40% (Synth3)'
            });
            const phlCfgs = params.pipelineConfig ? cfg.phlConfigs : defaultPhlCfgs;
            const dtfxCfgs = params.pipelineConfig ? cfg.dtfxConfigs : defaultDtfxCfgs;

            const manifestCand = manifest.v5OutcomeAndCensoringAccounting.candidateAccounting;
            const manifestReducer = manifest.v5OutcomeAndCensoringAccounting.dtfxReducerSummary;
            assertV5CandidateAccountingEquations(manifestCand);
            assertV51DtfxReducerSummary(manifestReducer as V51DtfxReducerSummary);

            const fileNames = getV51FileNames(manifest.symbol, manifest.timeframe);
            const expectedFiles = [
                fileNames.continuousFileName,
                fileNames.lifecycleFileName,
                fileNames.dtfxZoneSummaryFileName,
                fileNames.representationFileName,
                fileNames.strategyEventsFileName
            ];

            // 2. Verify SHA-256 digests across all 5 CSV files & exportAccounting
            if (!manifest.fileChecksums || Object.keys(manifest.fileChecksums).length !== expectedFiles.length) {
                return fail('other', 'V5.1 Audit Error: manifest.fileChecksums keys count mismatch.');
            }
            const [contSha, lifeSha, sumSha, repSha, evSha] = await Promise.all([
                computeUtf8Sha256Hex(params.continuousCsv),
                computeUtf8Sha256Hex(params.lifecycleCsv),
                computeUtf8Sha256Hex(params.dtfxZoneSummaryCsv),
                computeUtf8Sha256Hex(params.representationCsv),
                computeUtf8Sha256Hex(params.strategyEventsCsv)
            ]);
            const shaChecks: ReadonlyArray<readonly [string, string]> = [
                [fileNames.continuousFileName, contSha],
                [fileNames.lifecycleFileName, lifeSha],
                [fileNames.dtfxZoneSummaryFileName, sumSha],
                [fileNames.representationFileName, repSha],
                [fileNames.strategyEventsFileName, evSha]
            ];
            for (const [fName, actualSha] of shaChecks) {
                const expectedSha = manifest.fileChecksums[fName];
                if (typeof expectedSha !== 'string' || !/^[0-9a-f]{64}$/.test(expectedSha)) {
                    return fail('other', `V5.1 Manifest missing valid SHA-256 for '${fName}'.`);
                }
                if (actualSha !== expectedSha) {
                    return fail('other', `SHA-256 mismatch on '${fName}': actual ${actualSha} !== manifest ${String(expectedSha)}.`);
                }
            }

            const ea = manifest.exportAccounting;
            const eaCounts = ea.actualFileRowCounts;
            if (!eaCounts || Object.keys(eaCounts).length !== expectedFiles.length ||
                expectedFiles.some(f => !Object.prototype.hasOwnProperty.call(eaCounts, f))) {
                return fail('other', 'V5.1 Audit Error: exportAccounting.actualFileRowCounts keys mismatch.');
            }
            if (ea.rawSourceCandleCount !== ea.acceptedSourceObservationCount + ea.rejectedSourceObservationCount ||
                ea.acceptedSourceObservationCount !== manifest.acceptedObservationCount ||
                ea.tierAContinuousObservationCount !== eaCounts[fileNames.continuousFileName] ||
                ea.tierAEventRepresentationRowCount !== eaCounts[fileNames.representationFileName] ||
                ea.tierBConfirmedTeacherEventCount !== eaCounts[fileNames.lifecycleFileName] ||
                ea.tierCOutcomeRowCount !== eaCounts[fileNames.strategyEventsFileName] ||
                eaCounts[fileNames.representationFileName] !== eaCounts[fileNames.strategyEventsFileName] ||
                eaCounts[fileNames.strategyEventsFileName] !== manifestCand.eligibleCandidateRows ||
                eaCounts[fileNames.dtfxZoneSummaryFileName] !== manifestReducer.totalZonesCreated) {
                return fail('other', 'V5.1 Audit Error: exportAccounting disagrees with actualFileRowCounts or accounting totals.');
            }

            // 3. Validate rawCandles timeline
            const rawCandles = params.rawCandles;
            if (rawCandles.length !== manifest.sourceRowCount || rawCandles.length !== manifest.acceptedObservationCount) {
                return fail('other', `V5.1 Audit Error: rawCandles length (${rawCandles.length}) !== manifest source/accepted count (${manifest.acceptedObservationCount}).`);
            }
            const gridAnchor = rawCandles[0].time;
            for (let i = 0; i < rawCandles.length; i++) {
                const c = rawCandles[i];
                if (!validateCandleOhlcv(c) || c.time < 1e12 || (c.time - gridAnchor) % 60_000 !== 0) {
                    return fail('chrono', `V5.1 Audit Error: invalid or off-grid raw candle at bar ${i}.`);
                }
                if (i > 0) {
                    const delta = c.time - rawCandles[i - 1].time;
                    if (delta <= 0) return fail('chrono', `V5.1 Audit Error: non-increasing raw candle timestamp at bar ${i}.`);
                    if (!allowGaps && delta !== 60_000) {
                        return fail('chrono', `V5.1 Audit Error: unexpected gap (${delta}ms) at bar ${i} with allowGaps=false.`);
                    }
                }
            }

            // 4. Parse Continuous CSV & verify independent raw-candle 1m + MTF + teacher + V5PipelineRunner replay
            const contRows = parseCsvDocumentCRLF(params.continuousCsv);
            const contHeader = contRows[0] ?? [];
            const canonicalFeatures = getV5Canonical1mFeatureKeys();
            const expectedContHeaders = getV5ContinuousColumns(canonicalFeatures, include3m5mMtf);

            if (new Set(contHeader).size !== contHeader.length ||
                contHeader.some(c => QUARANTINED_LOWER.has(c.toLowerCase())) ||
                contHeader.includes('context15m') || contHeader.includes('htf15mDiagnostic') ||
                contHeader.includes('context1h') || contHeader.includes('htf1hDiagnostic')) {
                return fail('sep', 'V5.1 Continuous header contains duplicate, forbidden 15m/1h, or Tier C columns.');
            }
            if (contHeader.length !== expectedContHeaders.length ||
                contHeader.some((c, i) => c !== expectedContHeaders[i])) {
                return fail('sep', 'V5.1 Continuous header does not match exact ordered 150-feature V5 schema.');
            }
            if (contRows.length - 1 !== rawCandles.length ||
                contRows.length - 1 !== eaCounts[fileNames.continuousFileName]) {
                return fail('other', `V5.1 Continuous row count (${contRows.length - 1}) !== expected (${rawCandles.length}).`);
            }

            const replayFeatureConfig = validateML1ConfigV6({
                ...ML1_CONFIG_D,
                symbol: manifest.symbol,
                timeframe: '1m',
                expectedIntervalMs: 60_000,
                gapDiscontinuityThresholdMs: Math.max(ML1_CONFIG_D.gapDiscontinuityThresholdMs, 60_000 * 5),
                emaPeriods: [...ML1_CONFIG_D.emaPeriods],
                atrPeriods: [...ML1_CONFIG_D.atrPeriods],
                rollingRangePeriods: [...ML1_CONFIG_D.rollingRangePeriods],
                momentumPeriods: [...ML1_CONFIG_D.momentumPeriods],
                volumeSmaPeriods: [...ML1_CONFIG_D.volumeSmaPeriods],
                cciPeriods: [...ML1_CONFIG_D.cciPeriods],
                volumeCandleSizePeriods: [...ML1_CONFIG_D.volumeCandleSizePeriods],
                enableVAM: ML1_CONFIG_D.enableVAM,
                smaPeriods: [...ML1_CONFIG_D.smaPeriods],
                enableMACD: ML1_CONFIG_D.enableMACD,
                bbPeriod: ML1_CONFIG_D.bbPeriod,
                bbStdMult: ML1_CONFIG_D.bbStdMult
            });
            let replayFeatureState = createInitialML1FeatureStateV6(replayFeatureConfig);
            const replayMtfConfig = include3m5mMtf ? buildReplayMtfConfig(manifest.symbol) : null;
            let replayMtfState: V4MTFState | null = replayMtfConfig ? createInitialV4MTFState(replayMtfConfig) : null;

            const seenObsIds = new Set<string>();
            const obsIdByBar = new Array<string>(rawCandles.length);
            const independentObsIdByBar = new Array<string>(rawCandles.length);
            const independentObsByBar = new Array<ML1Observation>(rawCandles.length);
            const independentCtx3mByBar = new Array<V4MTFTimeframeContext | null>(rawCandles.length).fill(null);
            const independentCtx5mByBar = new Array<V4MTFTimeframeContext | null>(rawCandles.length).fill(null);
            const isDiscontinuityByBar = new Array<boolean>(rawCandles.length).fill(false);
            const atr14ByBar = new Array<number>(rawCandles.length);
            const independentAtrValidByBar: boolean[] = [];

            let phlReplayState = createInitialV5PHLMultiState();
            let dtfxReplayState = createInitialV5DTFXStrictCBCMultiState();
            const fullReplayRunner = new V5PipelineRunner(cfg);
            const expectedLifecycleById = new Map<string, V51ZoneLifecycleRecord>();
            const expectedCandidateById = new Map<string, {
                readonly bar: number;
                readonly cand: V5PhlRetestCandidateRecord;
                readonly atr: number | null;
            }>();
            const warmupCount = warmupCandles.length;
            if (warmupCount > 0) {
                for (let w = 0; w < warmupCount; w++) {
                    const wc = warmupCandles[w];
                    if (!validateCandleOhlcv(wc) || wc.time < 1e12 || (wc.time - rawCandles[0].time) % 60_000 !== 0) {
                        return fail('chrono', `V5.1 Audit Error: invalid or off-grid warmup candle at index ${w}.`);
                    }
                    if (w > 0) {
                        const wDelta = wc.time - warmupCandles[w - 1].time;
                        if (wDelta <= 0) return fail('chrono', `V5.1 Audit Error: non-increasing warmup candle timestamp at index ${w}.`);
                        if (!allowGaps && wDelta !== 60_000) {
                            return fail('chrono', `V5.1 Audit Error: unexpected gap (${wDelta}ms) in warmup candle ${w} with allowGaps=false.`);
                        }
                    }
                    const wcFrozen: ML1Candle = Object.freeze({
                        time: wc.time,
                        open: wc.open,
                        high: wc.high,
                        low: wc.low,
                        close: wc.close,
                        volume: wc.volume,
                        isSynthetic: false as const
                    });
                    replayFeatureState = stepML1FeaturesV6(wcFrozen, w, replayFeatureState, replayFeatureConfig).nextState;
                    if (include3m5mMtf && replayMtfState !== null && replayMtfConfig !== null) {
                        replayMtfState = stepV4MTFCombined(wcFrozen, true, replayMtfState, replayMtfConfig, w).nextState;
                    }
                    fullReplayRunner.warmupCandle(wcFrozen);
                }
                const lastWarmupTime = warmupCandles[warmupCount - 1].time;
                if (rawCandles[0].time <= lastWarmupTime) {
                    return fail('chrono', `V5.1 Audit Error: rawCandles[0] (${rawCandles[0].time}) must strictly follow last warmup candle (${lastWarmupTime}).`);
                }
                if (!allowGaps && rawCandles[0].time !== lastWarmupTime + 60_000) {
                    return fail('chrono', `V5.1 Audit Error: non-contiguous gap between warmup and rawCandles[0] with allowGaps=false.`);
                }
            }

            const expectedOutcomeRowsById = new Map<string, V51CandidateOutcomeRow>();
            const fixedOffset = 11;
            const featCount = canonicalFeatures.length;

            for (let rowIdx = 0; rowIdx < rawCandles.length; rowIdx++) {
                const cells = contRows[rowIdx + 1];
                if (!cells || cells.length !== expectedContHeaders.length) {
                    return fail('other', `V5.1 Continuous row ${rowIdx} column count mismatch.`);
                }
                const obsId = cells[0];
                const expectedObsId = generateObservationId(manifest.symbol, manifest.timeframe, rawCandles[rowIdx].time, V5_DATASET_VERSION);
                if (!obsId || obsId.trim() === '' || obsId !== expectedObsId || seenObsIds.has(obsId)) {
                    return fail('id', `V5.1 Continuous row ${rowIdx} invalid/duplicate observation_id '${obsId}'.`);
                }
                seenObsIds.add(obsId);
                obsIdByBar[rowIdx] = obsId;
                independentObsIdByBar[rowIdx] = expectedObsId;

                const candle = rawCandles[rowIdx];
                const srcTs = parseIntNonNeg(cells[1], 'source_timestamp');
                const obsTs = parseIntNonNeg(cells[2], 'observation_timestamp');
                if (srcTs !== candle.time || obsTs !== srcTs + 60_000) {
                    return fail('chrono', `V5.1 Continuous row ${rowIdx} timestamp mismatch.`);
                }
                const o = parseFiniteNum(cells[3], 'open');
                const h = parseFiniteNum(cells[4], 'high');
                const l = parseFiniteNum(cells[5], 'low');
                const c = parseFiniteNum(cells[6], 'close');
                const v = parseFiniteNum(cells[7], 'volume');
                if (Math.abs(o - candle.open) > V5_REPLAY_TOLERANCE ||
                    Math.abs(h - candle.high) > V5_REPLAY_TOLERANCE ||
                    Math.abs(l - candle.low) > V5_REPLAY_TOLERANCE ||
                    Math.abs(c - candle.close) > V5_REPLAY_TOLERANCE ||
                    Math.abs(v - candle.volume) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `V5.1 Continuous row ${rowIdx} OHLCV diverges from raw candle.`);
                }
                if (cells[8] !== manifest.symbol || cells[9] !== '1m') {
                    return fail('sep', `V5.1 Continuous row ${rowIdx} symbol/timeframe mismatch.`);
                }

                const dq = assertExactPlainObject(JSON.parse(cells[10]), 'data_quality', DATA_QUALITY_KEYS);
                const replayCandle: ML1Candle = Object.freeze({
                    time: candle.time,
                    open: candle.open,
                    high: candle.high,
                    low: candle.low,
                    close: candle.close,
                    volume: candle.volume,
                    isSynthetic: false as const
                });
                const featStep = stepML1FeaturesV6(replayCandle, warmupCount + rowIdx, replayFeatureState, replayFeatureConfig);
                replayFeatureState = featStep.nextState;
                const expectedDq = extractDataQuality(featStep.observation);
                for (const dk of DATA_QUALITY_KEYS) {
                    if (dq[dk] !== expectedDq[dk]) {
                        return fail('other', `V5.1 Continuous row ${rowIdx} data_quality.${dk} diverges from replay.`);
                    }
                }
                if (dq['isSourceValid'] !== true) {
                    return fail('other', `V5.1 Continuous row ${rowIdx} data_quality.isSourceValid !== true.`);
                }

                for (let f = 0; f < featCount; f++) {
                    const fk = canonicalFeatures[f];
                    const parsedVal = parseFiniteNum(cells[fixedOffset + f], fk);
                    const parsedValid = parseBoolCell(cells[fixedOffset + featCount + f], `valid_${fk}`);
                    const expVal = featStep.observation.features[fk];
                    const expValid = featStep.observation.validity[fk];
                    if (!Number.isFinite(expVal) || Math.abs(parsedVal - expVal) > V5_REPLAY_TOLERANCE) {
                        return fail('other', `V5.1 Continuous row ${rowIdx} feature '${fk}' diverges from replay.`);
                    }
                    if (parsedValid !== expValid) {
                        return fail('other', `V5.1 Continuous row ${rowIdx} validity 'valid_${fk}' diverges from replay.`);
                    }
                }
                const atr14Val = featStep.observation.features['ATR_14'];
                const atrValid = featStep.observation.validity['ATR_14'] === true && Number.isFinite(atr14Val) && atr14Val > 0;
                atr14ByBar[rowIdx] = atr14Val;
                independentAtrValidByBar.push(atrValid);
                independentObsByBar[rowIdx] = featStep.observation;

                const atrForTeachers = atrValid ? atr14Val : null;
                const replayDiscontinuity = featStep.observation.features['IsDiscontinuity'] === 1;
                isDiscontinuityByBar[rowIdx] = replayDiscontinuity;

                const phlStep = stepPHLV5Multi(
                    replayCandle,
                    rowIdx,
                    phlReplayState,
                    phlCfgs,
                    replayDiscontinuity,
                    atrForTeachers
                );
                phlReplayState = phlStep.nextState;

                const dtfxStep = stepDTFXStrictCBCV5Multi(
                    replayCandle,
                    rowIdx,
                    dtfxReplayState,
                    dtfxCfgs,
                    replayDiscontinuity,
                    atrForTeachers,
                    phlStep.legContexts,
                    { enableBodyFib05Mitigation: true }
                );
                dtfxReplayState = dtfxStep.nextState;

                for (const pev of phlStep.lifecycleEvents) {
                    const v51Ev = toV51LifecycleRecord(pev);
                    if (expectedLifecycleById.has(v51Ev.lifecycleId)) {
                        return fail('id', `Behavioral replay produced duplicate PHL lifecycleId '${v51Ev.lifecycleId}'.`);
                    }
                    expectedLifecycleById.set(v51Ev.lifecycleId, v51Ev);
                }
                for (const dev of dtfxStep.lifecycleEvents) {
                    const v51Ev = toV51LifecycleRecord(dev);
                    if (expectedLifecycleById.has(v51Ev.lifecycleId)) {
                        return fail('id', `Behavioral replay produced duplicate DTFX lifecycleId '${v51Ev.lifecycleId}'.`);
                    }
                    expectedLifecycleById.set(v51Ev.lifecycleId, v51Ev);
                }
                for (const cand of phlStep.retestCandidates) {
                    expectedCandidateById.set(cand.eventId, { bar: rowIdx, cand, atr: atrForTeachers });
                }

                if (include3m5mMtf && replayMtfState !== null && replayMtfConfig !== null) {
                    const combined = stepV4MTFCombined(replayCandle, true, replayMtfState, replayMtfConfig, warmupCount + rowIdx);
                    replayMtfState = combined.nextState;
                    const expectedAligned = alignV4MTFContext(obsTs, manifest.symbol, replayMtfState, replayMtfConfig);
                    independentCtx3mByBar[rowIdx] = expectedAligned.context3m;
                    independentCtx5mByBar[rowIdx] = expectedAligned.context5m;
                    validateHtfJsonPair(
                        cells[cells.length - 4],
                        cells[cells.length - 3],
                        '3m',
                        obsTs,
                        expectedAligned.context3m,
                        replayMtfState.state3m.aggregation.lastDiagnostic
                    );
                    validateHtfJsonPair(
                        cells[cells.length - 2],
                        cells[cells.length - 1],
                        '5m',
                        obsTs,
                        expectedAligned.context5m,
                        replayMtfState.state5m.aggregation.lastDiagnostic
                    );
                }

                const runStep = fullReplayRunner.stepCandle(replayCandle);
                for (const outRow of (runStep.v51CompletedOutcomeRows ?? runStep.completedOutcomeRows)) {
                    if (expectedOutcomeRowsById.has(outRow.v5_event_id)) {
                        return fail('id', `V5.1 Behavioral replay produced duplicate candidate '${outRow.v5_event_id}'.`);
                    }
                    expectedOutcomeRowsById.set(outRow.v5_event_id, outRow);
                }
            }
            contRows.length = 0;
            const runFin = fullReplayRunner.finalize();
            for (const outRow of (runFin.v51TrailingOutcomeRows ?? runFin.trailingOutcomeRows)) {
                if (expectedOutcomeRowsById.has(outRow.v5_event_id)) {
                    return fail('id', `V5.1 Behavioral replay produced duplicate trailing candidate '${outRow.v5_event_id}'.`);
                }
                expectedOutcomeRowsById.set(outRow.v5_event_id, outRow);
            }
            if (independentObsByBar.length !== rawCandles.length ||
                independentObsIdByBar.length !== rawCandles.length ||
                independentCtx3mByBar.length !== rawCandles.length ||
                independentCtx5mByBar.length !== rawCandles.length ||
                isDiscontinuityByBar.length !== rawCandles.length ||
                independentAtrValidByBar.length !== rawCandles.length) {
                return fail('other', 'V5.1 Audit Error: independent observation/discontinuity arrays misaligned with rawCandles.');
            }

            // 5. V5.1 ZoneLifecycle CSV audit + timeline + native indices + transactional sequence accumulator
            const continuousBaseTimestamps = rawCandles.map(c => c.time);
            const nativeTimelineByTf: Record<V5ZoneTimeframe, number[]> = {
                '1m': buildCompletedNativeIndexTimeline(continuousBaseTimestamps, 60_000, 60_000, allowGaps),
                '3m': buildCompletedNativeIndexTimeline(continuousBaseTimestamps, 180_000, 60_000, allowGaps),
                '5m': buildCompletedNativeIndexTimeline(continuousBaseTimestamps, 300_000, 60_000, allowGaps)
            };

            const lifeRows = parseCsvDocumentCRLF(params.lifecycleCsv);
            const lifeHdr = lifeRows[0] ?? [];
            if (lifeHdr.length !== V5_1_ZONE_LIFECYCLE_COLUMNS.length ||
                lifeHdr.some((c, i) => c !== String(V5_1_ZONE_LIFECYCLE_COLUMNS[i]))) {
                return fail('other', 'V5.1 ZoneLifecycle CSV header mismatch.');
            }
            if (lifeRows.length - 1 !== eaCounts[fileNames.lifecycleFileName]) {
                return fail('other', `V5.1 ZoneLifecycle row count (${lifeRows.length - 1}) !== manifest (${eaCounts[fileNames.lifecycleFileName]}).`);
            }

            const lifeAccum = new V51IncrementalLifecycleAccumulator();
            const seenLifecycleIds = new Set<string>();
            const phlByBar = new Map<number, V51ZoneLifecycleRecord[]>();
            const dtfxByBar = new Map<number, V51ZoneLifecycleRecord[]>();
            const phlCreatedBarByZoneId = new Map<string, number>();
            const phlTerminalByZoneIdPre = new Map<string, { bar: number; eventType: 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET' }>();
            const phlEvictedByZoneIdPre = new Map<string, number>();
            const phlRetestByEpisodeId = new Map<string, {
                readonly zoneId: string;
                readonly bar: number;
                readonly tf: V5ZoneTimeframe;
                readonly side: V5ZoneSide;
                readonly dir: V5Direction;
                readonly retestCount: number;
            }>();
            const mitDemandDeltaAtBar = new Int32Array(rawCandles.length);
            const mitSupplyDeltaAtBar = new Int32Array(rawCandles.length);

            for (let r = 1; r < lifeRows.length; r++) {
                const cells = lifeRows[r];
                if (!cells || cells.length !== V5_1_ZONE_LIFECYCLE_COLUMNS.length) {
                    return fail('other', `V5.1 ZoneLifecycle row ${r} column count mismatch.`);
                }
                const rec = parseV51LifecycleRecordRow(cells);
                if (rec.symbol !== manifest.symbol) {
                    return fail('sep', `V5.1 ZoneLifecycle row ${r} symbol '${rec.symbol}' !== '${manifest.symbol}'.`);
                }
                if (seenLifecycleIds.has(rec.lifecycleId)) {
                    return fail('id', `Duplicate lifecycleId '${rec.lifecycleId}'.`);
                }
                seenLifecycleIds.add(rec.lifecycleId);

                if (rec.createdBaseBarIndex < 0 || rec.createdBaseBarIndex >= rawCandles.length ||
                    rec.confirmationBaseBarIndex < 0 || rec.confirmationBaseBarIndex >= rawCandles.length) {
                    return fail('chrono', `Lifecycle bar index out of range on '${rec.lifecycleId}'.`);
                }
                if (rec.createdConfirmationTimestamp !== continuousBaseTimestamps[rec.createdBaseBarIndex] ||
                    rec.confirmationTimestamp !== continuousBaseTimestamps[rec.confirmationBaseBarIndex]) {
                    return fail('chrono', `Lifecycle timestamp/bar mismatch on '${rec.lifecycleId}'.`);
                }

                const tfTimeline = nativeTimelineByTf[rec.zoneTimeframe];
                const expectedCreatedNative = tfTimeline[rec.createdBaseBarIndex];
                const confLookupIdx = rec.eventType === 'GAP_RESET'
                    ? rec.confirmationBaseBarIndex - 1
                    : rec.confirmationBaseBarIndex;
                const expectedConfNative = tfTimeline[confLookupIdx];
                if (expectedCreatedNative === undefined || expectedCreatedNative < 0 || rec.createdNativeBarIndex !== expectedCreatedNative ||
                    expectedConfNative === undefined || expectedConfNative < 0 || rec.confirmationNativeBarIndex !== expectedConfNative ||
                    rec.zoneAgeNativeBars !== expectedConfNative - expectedCreatedNative) {
                    return fail('chrono', `Native bar index/age mismatch on '${rec.lifecycleId}'.`);
                }

                lifeAccum.push(rec);

                const bucket = rec.source === 'PHL' ? phlByBar : dtfxByBar;
                const list = bucket.get(rec.confirmationBaseBarIndex);
                if (list) list.push(rec);
                else bucket.set(rec.confirmationBaseBarIndex, [rec]);

                const expLife = expectedLifecycleById.get(rec.lifecycleId);
                if (!expLife) {
                    return fail('other', `V5.1 ZoneLifecycle row '${rec.lifecycleId}' unexpected by independent behavioral teacher replay.`);
                }
                for (const col of V5_1_ZONE_LIFECYCLE_COLUMNS) {
                    const colStr = String(col);
                    const actualVal = (rec as unknown as Record<string, unknown>)[colStr];
                    const expVal = (expLife as unknown as Record<string, unknown>)[colStr];
                    if (V5_1_LIFE_FLOAT_COLS.has(colStr)) {
                        const actualNum = actualVal as number | null;
                        const expNum = expVal as number | null;
                        if (actualNum === null || expNum === null) {
                            if (actualNum !== expNum) {
                                return fail('other', `V5.1 ZoneLifecycle '${rec.lifecycleId}' field '${colStr}' nullability mismatch.`);
                            }
                        } else if (!Number.isFinite(actualNum) || !Number.isFinite(expNum) || Math.abs(actualNum - expNum) > V5_REPLAY_TOLERANCE) {
                            return fail('other', `V5.1 ZoneLifecycle '${rec.lifecycleId}' field '${colStr}' mismatch: CSV=${actualNum} !== replay=${expNum}.`);
                        }
                    } else if (V5_1_LIFE_BOOL_COLS.has(colStr)) {
                        if (typeof actualVal !== 'boolean' || actualVal !== expVal) {
                            return fail('other', `V5.1 ZoneLifecycle '${rec.lifecycleId}' bool field '${colStr}' mismatch: CSV=${String(actualVal)} !== replay=${String(expVal)}.`);
                        }
                    } else if (V5_1_LIFE_NULLABLE_INT_COLS.has(colStr)) {
                        if ((actualVal !== null && !Number.isSafeInteger(actualVal)) || actualVal !== expVal) {
                            return fail('other', `V5.1 ZoneLifecycle '${rec.lifecycleId}' int field '${colStr}' mismatch: CSV=${String(actualVal)} !== replay=${String(expVal)}.`);
                        }
                    } else if (V5_1_LIFE_NULLABLE_STR_COLS.has(colStr)) {
                        if ((actualVal !== null && typeof actualVal !== 'string') || actualVal !== expVal) {
                            return fail('other', `V5.1 ZoneLifecycle '${rec.lifecycleId}' str field '${colStr}' mismatch: CSV=${String(actualVal)} !== replay=${String(expVal)}.`);
                        }
                    } else if (actualVal !== expVal) {
                        return fail('other', `V5.1 ZoneLifecycle '${rec.lifecycleId}' field '${colStr}' mismatch: CSV=${String(actualVal)} !== replay=${String(expVal)}.`);
                    }
                }

                if (rec.source === 'PHL') {
                    if (rec.phlLegId !== null) {
                        return fail('other', `PHL lifecycle row '${rec.lifecycleId}' must have null phlLegId.`);
                    }
                    if (rec.eventType === 'CREATED') {
                        if (phlCreatedBarByZoneId.has(rec.zoneId)) {
                            return fail('id', `Duplicate PHL CREATED for '${rec.zoneId}'.`);
                        }
                        phlCreatedBarByZoneId.set(rec.zoneId, rec.confirmationBaseBarIndex);
                    } else if (rec.eventType === 'RETESTED') {
                        if (!rec.retestEpisodeId || phlRetestByEpisodeId.has(rec.retestEpisodeId)) {
                            return fail('id', `Duplicate or missing PHL retestEpisodeId '${String(rec.retestEpisodeId)}'.`);
                        }
                        phlRetestByEpisodeId.set(rec.retestEpisodeId, {
                            zoneId: rec.zoneId,
                            bar: rec.confirmationBaseBarIndex,
                            tf: rec.zoneTimeframe,
                            side: rec.zoneSide,
                            dir: rec.zoneDirection,
                            retestCount: rec.retestCount
                        });
                    } else if (rec.eventType === 'EVICTED') {
                        if (phlTerminalByZoneIdPre.has(rec.zoneId) || phlEvictedByZoneIdPre.has(rec.zoneId)) {
                            return fail('other', `Duplicate/contradictory PHL EVICTED for '${rec.zoneId}'.`);
                        }
                        phlEvictedByZoneIdPre.set(rec.zoneId, rec.confirmationBaseBarIndex);
                    } else if (rec.eventType === 'BROKEN' || rec.eventType === 'SUPERSEDED' || rec.eventType === 'GAP_RESET') {
                        if (phlTerminalByZoneIdPre.has(rec.zoneId) || phlEvictedByZoneIdPre.has(rec.zoneId)) {
                            return fail('other', `Duplicate/contradictory PHL terminal for '${rec.zoneId}'.`);
                        }
                        phlTerminalByZoneIdPre.set(rec.zoneId, { bar: rec.confirmationBaseBarIndex, eventType: rec.eventType });
                    }
                } else {
                    if (rec.eventType === 'MITIGATED') {
                        // Independent raw-candle first-touch causal scan (rejects delayed MITIGATED or prior-break)
                        const fib05 = (rec.zoneTop + rec.zoneBot) * 0.5;
                        assertNoEarlierDtfxBreakOrMitigation(
                            rawCandles,
                            {
                                zoneId: rec.zoneId,
                                zoneDirection: rec.zoneDirection,
                                zoneTop: rec.zoneTop,
                                zoneBot: rec.zoneBot,
                                fib05,
                                createdBaseBarIndex: rec.createdBaseBarIndex
                            },
                            rec.confirmationBaseBarIndex - 1
                        );

                        // Independent raw-candle verification of body-fib05 mitigation (rejects wick-only tampering)
                        const mc = rawCandles[rec.confirmationBaseBarIndex];
                        const brokeOnBar = rec.zoneDirection === 'bull' ? mc.close < rec.zoneBot : mc.close > rec.zoneTop;
                        if (brokeOnBar) {
                            return fail('other', `DTFX MITIGATED '${rec.lifecycleId}' violates BROKEN precedence on candle close.`);
                        }
                        const evalMit = evaluateV5BodyMitigation({
                            zoneDirection: rec.zoneDirection,
                            zoneTop: rec.zoneTop,
                            zoneBot: rec.zoneBot,
                            fib05,
                            open: mc.open,
                            close: mc.close
                        });
                        if (!evalMit.mitigated ||
                            Math.abs(evalMit.bodyExtreme - rec.bodyMitigationPrice!) > V5_REPLAY_TOLERANCE ||
                            Math.abs(evalMit.bodyDepthRaw - rec.mitigationDepthRaw!) > V5_REPLAY_TOLERANCE) {
                            return fail('other', `DTFX MITIGATED '${rec.lifecycleId}' fails independent raw-candle body-fib05 verification.`);
                        }
                        if (rec.zoneSide === 'DEMAND') mitDemandDeltaAtBar[rec.confirmationBaseBarIndex]++;
                        else mitSupplyDeltaAtBar[rec.confirmationBaseBarIndex]++;
                    } else if (rec.eventType === 'BROKEN') {
                        const bc = rawCandles[rec.confirmationBaseBarIndex];
                        const brokeOnBar = rec.zoneDirection === 'bull' ? bc.close < rec.zoneBot : bc.close > rec.zoneTop;
                        if (!brokeOnBar) {
                            return fail('other', `DTFX BROKEN '${rec.lifecycleId}' candle close did not break zone bounds.`);
                        }
                    }
                }
            }
            lifeRows.length = 0;

            if (seenLifecycleIds.size !== expectedLifecycleById.size) {
                return fail(
                    'other',
                    `V5.1 ZoneLifecycle count (${seenLifecycleIds.size}) !== behavioral teacher replay count (${expectedLifecycleById.size}).`
                );
            }

            // Reconcile all 14 incremental lifecycle accounting fields with manifest.zoneLifecycleAccounting
            const lifeSummary = lifeAccum.getSummary();
            const mLife = manifest.zoneLifecycleAccounting;
            const legTfKeys = mLife.dtfxLegEndedByTimeframe ? Object.keys(mLife.dtfxLegEndedByTimeframe) : [];
            if (!mLife.dtfxLegEndedByTimeframe ||
                legTfKeys.length !== 3 ||
                !legTfKeys.includes('1m') || !legTfKeys.includes('3m') || !legTfKeys.includes('5m') ||
                lifeSummary.dtfxCreatedCount !== mLife.dtfxCreatedCount ||
                lifeSummary.dtfxRetestedCount !== mLife.dtfxRetestedCount ||
                lifeSummary.dtfxBrokenCount !== mLife.dtfxBrokenCount ||
                lifeSummary.dtfxMitigatedCount !== mLife.dtfxMitigatedCount ||
                lifeSummary.dtfxEvictedCount !== mLife.dtfxEvictedCount ||
                lifeSummary.dtfxGapResetCount !== mLife.dtfxGapResetCount ||
                lifeSummary.dtfxLegEndedCount !== mLife.dtfxLegEndedCount ||
                lifeSummary.dtfxLegEndedByTimeframe['1m'] !== mLife.dtfxLegEndedByTimeframe['1m'] ||
                lifeSummary.dtfxLegEndedByTimeframe['3m'] !== mLife.dtfxLegEndedByTimeframe['3m'] ||
                lifeSummary.dtfxLegEndedByTimeframe['5m'] !== mLife.dtfxLegEndedByTimeframe['5m'] ||
                lifeSummary.phlCreatedCount !== mLife.phlCreatedCount ||
                lifeSummary.phlRetestedCount !== mLife.phlRetestedCount ||
                lifeSummary.phlBrokenCount !== mLife.phlBrokenCount ||
                lifeSummary.phlEvictedCount !== mLife.phlEvictedCount ||
                lifeSummary.phlSupersededCount !== mLife.phlSupersededCount ||
                lifeSummary.phlGapResetCount !== mLife.phlGapResetCount) {
                return fail('other', 'V5.1 ZoneLifecycle accounting disagrees with manifest.zoneLifecycleAccounting.');
            }

            for (const [epId, ep] of phlRetestByEpisodeId.entries()) {
                const cBar = phlCreatedBarByZoneId.get(ep.zoneId);
                if (cBar === undefined || ep.bar <= cBar) {
                    return fail('chrono', `PHL RETESTED '${epId}' lacks prior CREATED or predates creation.`);
                }
                const term = phlTerminalByZoneIdPre.get(ep.zoneId);
                if (term && ep.bar >= term.bar) {
                    return fail('chrono', `PHL RETESTED '${epId}' occurs on/after terminal '${term.eventType}'.`);
                }
                const evBar = phlEvictedByZoneIdPre.get(ep.zoneId);
                if (evBar !== undefined && ep.bar >= evBar) {
                    return fail('chrono', `PHL RETESTED '${epId}' occurs on/after EVICTED bar ${evBar}.`);
                }
            }
            for (const [zId, terminal] of phlTerminalByZoneIdPre.entries()) {
                const cBar = phlCreatedBarByZoneId.get(zId);
                if (cBar === undefined || terminal.bar <= cBar) {
                    return fail('chrono', `PHL terminal '${terminal.eventType}' for '${zId}' precedes creation.`);
                }
            }
            for (const [zId, evBar] of phlEvictedByZoneIdPre.entries()) {
                const cBar = phlCreatedBarByZoneId.get(zId);
                if (cBar === undefined || evBar < cBar) {
                    return fail('chrono', `PHL EVICTED for '${zId}' lacks CREATED or precedes creation.`);
                }
            }
            if (phlRetestByEpisodeId.size !== manifestCand.totalCandidateEvents) {
                return fail('other', `PHL RETESTED count (${phlRetestByEpisodeId.size}) !== manifest totalCandidateEvents (${manifestCand.totalCandidateEvents}).`);
            }

            // 6. Independent chronological behavioral + structural snapshot + reducer replay
            const activeLegByTf: Record<V5ZoneTimeframe, string | null> = { '1m': null, '3m': null, '5m': null };
            const phlZoneTerminals = new Map<string, {
                readonly bar: number;
                readonly reason: 'PHL_LEG_BROKEN' | 'PHL_LEG_SUPERSEDED' | 'GAP_RESET';
            }>();
            const phlEvictedByZoneId = new Map<string, number>();
            const indPhlActiveByZoneId = new Map<string, {
                readonly zoneSide: 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE';
                readonly zoneDirection: V5Direction;
                readonly zoneTimeframe: V5ZoneTimeframe;
                readonly zoneTop: number;
                readonly zoneBot: number;
                readonly createdBaseBarIndex: number;
            }>();
            const reducer = new V5DtfxZoneLifecycleReducer();

            const phlPhaseRank: Record<string, number> = {
                RETESTED: 0,
                GAP_RESET: 1,
                EVICTED: 2,
                BROKEN: 2,
                SUPERSEDED: 2,
                CREATED: 3
            };
            const dtfxPhaseRank: Record<string, number> = {
                LEG_ENDED: 0,
                BROKEN: 1,
                GAP_RESET: 1,
                CREATED: 2,
                RETESTED: 3,
                MITIGATED: 4,
                EVICTED: 5
            };
            const orderedPhlBars = [...phlByBar.keys()].sort((a, b) => a - b);
            const phlReplayMap = new Map<number, V51ZoneLifecycleRecord[]>();
            for (const b of orderedPhlBars) {
                phlReplayMap.set(
                    b,
                    [...phlByBar.get(b)!].sort((x, y) =>
                        (phlPhaseRank[x.eventType] ?? 9) - (phlPhaseRank[y.eventType] ?? 9) || x.zoneId.localeCompare(y.zoneId)
                    )
                );
            }

            const activeDtfxZones = new Map<string, {
                readonly phlLegId: string | null;
                readonly zoneSide: 'DEMAND' | 'SUPPLY';
                readonly zoneTimeframe: V5ZoneTimeframe;
                readonly zoneDirection: V5Direction;
                readonly zoneTop: number;
                readonly zoneBot: number;
                readonly fib05: number;
                readonly createdBaseBarIndex: number;
                readonly createdConfirmationTimestamp: number;
                retestCount: number;
                wasOutside: boolean;
                lastRetestBar: number;
            }>();
            const indDtfxActiveOrderByTf: Record<V5ZoneTimeframe, string[]> = { '1m': [], '3m': [], '5m': [] };
            const seenDtfxRetestEps = new Set<string>();
            const indDtfxZonesSeenRetestBar = new Set<string>();
            const seenPhlRetestEpsStep6 = new Set<string>();
            const expectedUnmitDepthByZoneId = new Map<string, number>();
            const removeFromDtfxOrder = (tf: V5ZoneTimeframe, zoneId: string) => {
                const arr = indDtfxActiveOrderByTf[tf];
                const idx = arr.indexOf(zoneId);
                if (idx >= 0) arr.splice(idx, 1);
            };

            let indDtfxBreaksDemand = 0;
            let indDtfxBreaksSupply = 0;
            let indDtfxLegEnded = 0;
            const indStructByEpId = new Map<string, {
                readonly phlZoneId: string;
                readonly phlZoneSide: 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE';
                readonly phlDirection: V5Direction;
                readonly phlZoneTop: number;
                readonly phlZoneBot: number;
                readonly phlCreatedBaseBarIndex: number;
                readonly activeDemand: number;
                readonly activeSupply: number;
                readonly histDemandBreaks: number;
                readonly histSupplyBreaks: number;
                readonly histLegEnded: number;
                readonly bestRatio: number;
                readonly bestDsZoneId: string;
                readonly bestDsTimeframe: string;
                readonly bestDsRetestCount: number;
                readonly alignedCount: number;
                readonly opposedCount: number;
                readonly alignedTfMask: number;
            }>();

            for (let b = 0; b < rawCandles.length; b++) {
                const candleB = rawCandles[b];
                const hasGapDiscontinuity = isDiscontinuityByBar[b] || (b > 0 && candleB.time - rawCandles[b - 1].time !== 60_000);
                const phlEvents = phlReplayMap.get(b) ?? [];
                const phlEndedLegByTf: Record<V5ZoneTimeframe, Set<string>> = {
                    '1m': new Set<string>(),
                    '3m': new Set<string>(),
                    '5m': new Set<string>()
                };

                for (const tf of cfg.phlTimeframes) {
                    const tfPhl = phlEvents.filter(ev => ev.zoneTimeframe === tf);
                    const sameBarTerminatedIds = new Set<string>();
                    for (const ev of tfPhl) {
                        if (ev.eventType === 'RETESTED') {
                            if (typeof ev.retestEpisodeId !== 'string' || ev.retestEpisodeId.trim().length === 0) {
                                return fail('id', `V5.1 PHL RETESTED record '${ev.lifecycleId}' has invalid/empty retestEpisodeId.`);
                            }
                            if (seenPhlRetestEpsStep6.has(ev.retestEpisodeId)) {
                                return fail('id', `V5.1 Duplicate PHL retestEpisodeId '${ev.retestEpisodeId}'.`);
                            }
                            seenPhlRetestEpsStep6.add(ev.retestEpisodeId);
                            if (phlEvictedByZoneId.has(ev.zoneId) || phlZoneTerminals.has(ev.zoneId)) {
                                return fail('other', `PHL RETESTED after terminal/eviction on '${ev.zoneId}'.`);
                            }
                            const activePhl = indPhlActiveByZoneId.get(ev.zoneId);
                            if (!activePhl || b <= activePhl.createdBaseBarIndex ||
                                candleB.high < activePhl.zoneBot || candleB.low > activePhl.zoneTop) {
                                return fail('chrono', `PHL RETESTED '${ev.lifecycleId}' fails active-zone overlap on raw candle ${b}.`);
                            }
                        }
                    }
                    const gapEv = tfPhl.find(ev => ev.eventType === 'GAP_RESET');
                    if (gapEv) {
                        if (!hasGapDiscontinuity) {
                            return fail('chrono', `PHL GAP_RESET '${gapEv.lifecycleId}' on non-discontinuity bar ${b}.`);
                        }
                        activeLegByTf[tf] = null;
                        if (phlZoneTerminals.has(gapEv.zoneId) || phlEvictedByZoneId.has(gapEv.zoneId)) {
                            return fail('other', `Duplicate/contradictory PHL terminal for '${gapEv.zoneId}'.`);
                        }
                        phlZoneTerminals.set(gapEv.zoneId, { bar: b, reason: 'GAP_RESET' });
                        sameBarTerminatedIds.add(gapEv.zoneId);
                        phlEndedLegByTf[tf].add(gapEv.zoneId);
                        indPhlActiveByZoneId.delete(gapEv.zoneId);
                        continue;
                    }
                    for (const ev of tfPhl) {
                        if (ev.eventType === 'EVICTED') {
                            if (phlZoneTerminals.has(ev.zoneId) || phlEvictedByZoneId.has(ev.zoneId)) {
                                return fail('other', `Duplicate/contradictory PHL EVICTED for '${ev.zoneId}'.`);
                            }
                            phlEvictedByZoneId.set(ev.zoneId, b);
                            sameBarTerminatedIds.add(ev.zoneId);
                            phlEndedLegByTf[tf].add(ev.zoneId);
                            indPhlActiveByZoneId.delete(ev.zoneId);
                            if (activeLegByTf[tf] === ev.zoneId) activeLegByTf[tf] = null;
                        } else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED') {
                            if (phlZoneTerminals.has(ev.zoneId) || phlEvictedByZoneId.has(ev.zoneId)) {
                                return fail('other', `Duplicate/contradictory PHL terminal for '${ev.zoneId}'.`);
                            }
                            phlZoneTerminals.set(ev.zoneId, {
                                bar: b,
                                reason: ev.eventType === 'BROKEN' ? 'PHL_LEG_BROKEN' : 'PHL_LEG_SUPERSEDED'
                            });
                            sameBarTerminatedIds.add(ev.zoneId);
                            phlEndedLegByTf[tf].add(ev.zoneId);
                            indPhlActiveByZoneId.delete(ev.zoneId);
                            if (activeLegByTf[tf] === ev.zoneId) activeLegByTf[tf] = null;
                        }
                    }
                    for (const ev of tfPhl) {
                        if (ev.eventType === 'CREATED' && !sameBarTerminatedIds.has(ev.zoneId) && activeLegByTf[tf] === null) {
                            if (ev.zoneTop <= ev.zoneBot) {
                                return fail('other', `PHL CREATED '${ev.lifecycleId}' invalid bounds.`);
                            }
                            activeLegByTf[tf] = ev.zoneId;
                            indPhlActiveByZoneId.set(ev.zoneId, {
                                zoneSide: ev.zoneSide as 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE',
                                zoneDirection: ev.zoneDirection,
                                zoneTimeframe: ev.zoneTimeframe,
                                zoneTop: ev.zoneTop,
                                zoneBot: ev.zoneBot,
                                createdBaseBarIndex: ev.createdBaseBarIndex
                            });
                        }
                    }
                }

                const dtfxEvents = (dtfxByBar.get(b) ?? [])
                    .slice()
                    .sort((a, z) =>
                        a.confirmationBaseBarIndex - z.confirmationBaseBarIndex ||
                        a.zoneTimeframe.localeCompare(z.zoneTimeframe) ||
                        (dtfxPhaseRank[a.eventType] ?? 9) - (dtfxPhaseRank[z.eventType] ?? 9) ||
                        a.lifecycleId.localeCompare(z.lifecycleId)
                    )
                    .map(ev => {
                        if (ev.eventType === 'MITIGATED') {
                            return Object.freeze({
                                ...ev,
                                eventOpenPrice: candleB.open,
                                eventClosePrice: candleB.close,
                                bodyMitigationPrice: ev.bodyMitigationPrice,
                                bodyMitigationDepthRaw: ev.mitigationDepthRaw
                            });
                        }
                        return ev;
                    });
                reducer.applyEvents(dtfxEvents, activeLegByTf);

                const evictedOnBarByTf: Record<V5ZoneTimeframe, string[]> = { '1m': [], '3m': [], '5m': [] };
                for (const ev of dtfxEvents) {
                    if (ev.eventType === 'CREATED') {
                        if (ev.zoneTop <= ev.zoneBot || ev.phlLegId === null || ev.phlLegId !== activeLegByTf[ev.zoneTimeframe]) {
                            return fail('other', `DTFX CREATED '${ev.lifecycleId}' failed independent leg/bounds validation.`);
                        }
                        activeDtfxZones.set(ev.zoneId, {
                            phlLegId: ev.phlLegId,
                            zoneSide: ev.zoneSide as 'DEMAND' | 'SUPPLY',
                            zoneTimeframe: ev.zoneTimeframe,
                            zoneDirection: ev.zoneDirection,
                            zoneTop: ev.zoneTop,
                            zoneBot: ev.zoneBot,
                            fib05: (ev.zoneTop + ev.zoneBot) * 0.5,
                            createdBaseBarIndex: ev.createdBaseBarIndex,
                            createdConfirmationTimestamp: ev.createdConfirmationTimestamp,
                            retestCount: 0,
                            wasOutside: ev.zoneDirection === 'bull' ? candleB.close > ev.zoneTop : candleB.close < ev.zoneBot,
                            lastRetestBar: -1
                        });
                        indDtfxActiveOrderByTf[ev.zoneTimeframe].push(ev.zoneId);
                    } else if (ev.eventType === 'RETESTED') {
                        const existing = activeDtfxZones.get(ev.zoneId);
                        if (typeof ev.retestEpisodeId !== 'string' || ev.retestEpisodeId.trim().length === 0 ||
                            seenDtfxRetestEps.has(ev.retestEpisodeId)) {
                            return fail('id', `V5.1 Invalid or duplicate DTFX retestEpisodeId '${String(ev.retestEpisodeId)}'.`);
                        }
                        if (!existing || !existing.wasOutside || b <= existing.createdBaseBarIndex || b <= existing.lastRetestBar) {
                            return fail('chrono', `V5.1 DTFX RETESTED '${ev.zoneId}' at bar ${b} violated outside-to-inside transition.`);
                        }
                        if (ev.retestCount !== existing.retestCount + 1 ||
                            candleB.high < existing.zoneBot || candleB.low > existing.zoneTop) {
                            return fail('chrono', `DTFX RETESTED '${ev.lifecycleId}' failed independent touch/sequence check on bar ${b}.`);
                        }
                        seenDtfxRetestEps.add(ev.retestEpisodeId);
                        existing.retestCount = ev.retestCount;
                        existing.wasOutside = false;
                        existing.lastRetestBar = b;
                        indDtfxZonesSeenRetestBar.add(ev.zoneId);
                    } else if (ev.eventType === 'BROKEN') {
                        const existing = activeDtfxZones.get(ev.zoneId);
                        if (!existing || b <= existing.createdBaseBarIndex) {
                            return fail('other', `DTFX BROKEN '${ev.lifecycleId}' on unknown/non-advancing zone.`);
                        }
                        const lastSurvDepth = assertNoEarlierDtfxBreakOrMitigation(
                            rawCandles,
                            {
                                zoneId: ev.zoneId,
                                zoneDirection: existing.zoneDirection,
                                zoneTop: existing.zoneTop,
                                zoneBot: existing.zoneBot,
                                fib05: existing.fib05,
                                createdBaseBarIndex: existing.createdBaseBarIndex
                            },
                            b - 1
                        );
                        expectedUnmitDepthByZoneId.set(ev.zoneId, lastSurvDepth ?? 0);
                        if (ev.zoneSide === 'DEMAND') indDtfxBreaksDemand++;
                        else indDtfxBreaksSupply++;
                        activeDtfxZones.delete(ev.zoneId);
                        removeFromDtfxOrder(ev.zoneTimeframe, ev.zoneId);
                    } else if (ev.eventType === 'MITIGATED') {
                        const existing = activeDtfxZones.get(ev.zoneId);
                        if (!existing || b <= existing.createdBaseBarIndex) {
                            return fail('other', `DTFX MITIGATED '${ev.lifecycleId}' on unknown/non-advancing zone.`);
                        }
                        assertNoEarlierDtfxBreakOrMitigation(
                            rawCandles,
                            {
                                zoneId: ev.zoneId,
                                zoneDirection: existing.zoneDirection,
                                zoneTop: existing.zoneTop,
                                zoneBot: existing.zoneBot,
                                fib05: existing.fib05,
                                createdBaseBarIndex: existing.createdBaseBarIndex
                            },
                            b - 1
                        );
                        activeDtfxZones.delete(ev.zoneId);
                        removeFromDtfxOrder(ev.zoneTimeframe, ev.zoneId);
                    } else if (ev.eventType === 'LEG_ENDED') {
                        const existing = activeDtfxZones.get(ev.zoneId);
                        if (!existing || activeLegByTf[ev.zoneTimeframe] === existing.phlLegId) {
                            return fail('other', `DTFX LEG_ENDED '${ev.lifecycleId}' while PHL leg still active.`);
                        }
                        const lastSurvDepth = assertNoEarlierDtfxBreakOrMitigation(
                            rawCandles,
                            {
                                zoneId: ev.zoneId,
                                zoneDirection: existing.zoneDirection,
                                zoneTop: existing.zoneTop,
                                zoneBot: existing.zoneBot,
                                fib05: existing.fib05,
                                createdBaseBarIndex: existing.createdBaseBarIndex
                            },
                            b - 1
                        );
                        expectedUnmitDepthByZoneId.set(ev.zoneId, lastSurvDepth ?? 0);
                        indDtfxLegEnded++;
                        activeDtfxZones.delete(ev.zoneId);
                        removeFromDtfxOrder(ev.zoneTimeframe, ev.zoneId);
                    } else if (ev.eventType === 'GAP_RESET') {
                        const existing = activeDtfxZones.get(ev.zoneId);
                        if (!existing || !hasGapDiscontinuity || activeLegByTf[ev.zoneTimeframe] !== null) {
                            return fail('chrono', `DTFX GAP_RESET '${ev.lifecycleId}' on non-discontinuity bar ${b}.`);
                        }
                        const lastSurvDepth = assertNoEarlierDtfxBreakOrMitigation(
                            rawCandles,
                            {
                                zoneId: ev.zoneId,
                                zoneDirection: existing.zoneDirection,
                                zoneTop: existing.zoneTop,
                                zoneBot: existing.zoneBot,
                                fib05: existing.fib05,
                                createdBaseBarIndex: existing.createdBaseBarIndex
                            },
                            b - 1
                        );
                        expectedUnmitDepthByZoneId.set(ev.zoneId, lastSurvDepth ?? 0);
                        activeDtfxZones.delete(ev.zoneId);
                        removeFromDtfxOrder(ev.zoneTimeframe, ev.zoneId);
                    } else if (ev.eventType === 'EVICTED') {
                        const existing = activeDtfxZones.get(ev.zoneId);
                        if (!existing) {
                            return fail('other', `DTFX EVICTED '${ev.lifecycleId}' on unknown/inactive zone.`);
                        }
                        const prevSurvDepth = b > existing.createdBaseBarIndex
                            ? assertNoEarlierDtfxBreakOrMitigation(
                                rawCandles,
                                {
                                    zoneId: ev.zoneId,
                                    zoneDirection: existing.zoneDirection,
                                    zoneTop: existing.zoneTop,
                                    zoneBot: existing.zoneBot,
                                    fib05: existing.fib05,
                                    createdBaseBarIndex: existing.createdBaseBarIndex
                                },
                                b - 1
                            )
                            : null;
                        assertNoEarlierDtfxBreakOrMitigation(
                            rawCandles,
                            {
                                zoneId: ev.zoneId,
                                zoneDirection: existing.zoneDirection,
                                zoneTop: existing.zoneTop,
                                zoneBot: existing.zoneBot,
                                fib05: existing.fib05,
                                createdBaseBarIndex: existing.createdBaseBarIndex
                            },
                            b
                        );
                        expectedUnmitDepthByZoneId.set(ev.zoneId, prevSurvDepth ?? 0);
                        evictedOnBarByTf[ev.zoneTimeframe].push(ev.zoneId);
                        activeDtfxZones.delete(ev.zoneId);
                    }
                }

                for (const tf of cfg.dtfxTimeframes) {
                    const tfCfg = dtfxCfgs.find(c => c.zoneTimeframe === tf);
                    if (!tfCfg) {
                        return fail('other', `V5.1 Audit Error: missing DTFX config for timeframe '${tf}'.`);
                    }
                    const maxActivePerTf = tfCfg.maxActiveZones;
                    const evictedIds = evictedOnBarByTf[tf];
                    const orderArr = indDtfxActiveOrderByTf[tf];
                    const overflow = Math.max(0, orderArr.length - maxActivePerTf);
                    if (evictedIds.length !== overflow) {
                        return fail('other', `DTFX FIFO eviction count mismatch on ${tf} bar ${b}: evicted=${evictedIds.length}, overflow=${overflow}.`);
                    }
                    if (overflow > 0) {
                        const expectedEvictedSet = new Set(orderArr.slice(0, overflow));
                        for (const eid of evictedIds) {
                            if (!expectedEvictedSet.has(eid)) {
                                return fail('other', `DTFX EVICTED '${eid}' violates FIFO oldest-first eviction order on ${tf} bar ${b}.`);
                            }
                        }
                        orderArr.splice(0, overflow);
                    }
                    if (orderArr.length > maxActivePerTf) {
                        return fail('other', `DTFX active zone count (${orderArr.length}) exceeds maxActiveZones (${maxActivePerTf}) on ${tf} bar ${b}.`);
                    }

                    for (const activeId of indDtfxActiveOrderByTf[tf]) {
                        if (indDtfxZonesSeenRetestBar.has(activeId)) continue;
                        const zs = activeDtfxZones.get(activeId)!;
                        if (b === zs.createdBaseBarIndex) continue;
                        const outNow = zs.zoneDirection === 'bull' ? candleB.low > zs.zoneTop : candleB.high < zs.zoneBot;
                        zs.wasOutside = zs.wasOutside || outNow;
                    }
                    if (isDiscontinuityByBar[b] && indDtfxActiveOrderByTf[tf].length > 0) {
                        return fail('chrono', `V5.1 Audit Error: DTFX zones on ${tf} survived discontinuity at bar ${b} without GAP_RESET.`);
                    }
                    if (phlEndedLegByTf[tf].size > 0) {
                        for (const activeId of indDtfxActiveOrderByTf[tf]) {
                            const zs = activeDtfxZones.get(activeId)!;
                            if (phlEndedLegByTf[tf].has(zs.phlLegId ?? '')) {
                                return fail('other', `V5.1 Audit Error: DTFX zone '${activeId}' survived ended PHL leg '${zs.phlLegId}' at bar ${b} without LEG_ENDED.`);
                            }
                        }
                    }
                }
                indDtfxZonesSeenRetestBar.clear();

                // Compute independent causal structural & best-overlap snapshot for every PHL RETESTED episode on bar b
                for (const pev of phlEvents) {
                    if (pev.eventType !== 'RETESTED' || !pev.retestEpisodeId) continue;
                    const phlActive = indPhlActiveByZoneId.get(pev.zoneId);
                    if (!phlActive) {
                        return fail('other', `PHL RETESTED '${pev.retestEpisodeId}' missing active PHL zone state.`);
                    }
                    let activeDemand = 0;
                    let activeSupply = 0;
                    let alignedCount = 0;
                    let opposedCount = 0;
                    let alignedTfMask = 0;
                    let bestZone: {
                        readonly zoneId: string;
                        readonly zoneTimeframe: V5ZoneTimeframe;
                        readonly createdConfirmationTimestamp: number;
                        readonly retestCount: number;
                    } | null = null;
                    let bestRatio = 0;

                    for (const [zId, zMeta] of activeDtfxZones.entries()) {
                        if (zMeta.zoneSide === 'DEMAND') activeDemand++;
                        else activeSupply++;

                        const ratio = computeV5PhlDsOverlapRatio(
                            phlActive.zoneTop,
                            phlActive.zoneBot,
                            zMeta.zoneTop,
                            zMeta.zoneBot
                        );
                        if (ratio <= 0) continue;

                        if (isV5PhlDsAligned(phlActive.zoneSide, zMeta.zoneSide)) {
                            alignedCount++;
                            alignedTfMask |= V51_TF_BIT[zMeta.zoneTimeframe];

                            const better =
                                bestZone === null ||
                                ratio > bestRatio ||
                                (ratio === bestRatio && V51_TF_RANK[zMeta.zoneTimeframe] > V51_TF_RANK[bestZone.zoneTimeframe]) ||
                                (ratio === bestRatio && V51_TF_RANK[zMeta.zoneTimeframe] === V51_TF_RANK[bestZone.zoneTimeframe] &&
                                    zMeta.createdConfirmationTimestamp > bestZone.createdConfirmationTimestamp) ||
                                (ratio === bestRatio && V51_TF_RANK[zMeta.zoneTimeframe] === V51_TF_RANK[bestZone.zoneTimeframe] &&
                                    zMeta.createdConfirmationTimestamp === bestZone.createdConfirmationTimestamp &&
                                    zId < bestZone.zoneId);

                            if (better) {
                                bestZone = {
                                    zoneId: zId,
                                    zoneTimeframe: zMeta.zoneTimeframe,
                                    createdConfirmationTimestamp: zMeta.createdConfirmationTimestamp,
                                    retestCount: zMeta.retestCount
                                };
                                bestRatio = ratio;
                            }
                        } else {
                            opposedCount++;
                        }
                    }

                    indStructByEpId.set(pev.retestEpisodeId, {
                        phlZoneId: pev.zoneId,
                        phlZoneSide: phlActive.zoneSide,
                        phlDirection: phlActive.zoneDirection,
                        phlZoneTop: phlActive.zoneTop,
                        phlZoneBot: phlActive.zoneBot,
                        phlCreatedBaseBarIndex: phlActive.createdBaseBarIndex,
                        activeDemand,
                        activeSupply,
                        histDemandBreaks: indDtfxBreaksDemand,
                        histSupplyBreaks: indDtfxBreaksSupply,
                        histLegEnded: indDtfxLegEnded,
                        bestRatio,
                        bestDsZoneId: bestZone ? bestZone.zoneId : '',
                        bestDsTimeframe: bestZone ? bestZone.zoneTimeframe : '',
                        bestDsRetestCount: bestZone ? bestZone.retestCount : 0,
                        alignedCount,
                        opposedCount,
                        alignedTfMask
                    });
                }

                for (const [zId, zMeta] of activeDtfxZones.entries()) {
                    if (b > zMeta.createdBaseBarIndex) {
                        const broke = zMeta.zoneDirection === 'bull'
                            ? candleB.close < zMeta.zoneBot
                            : candleB.close > zMeta.zoneTop;
                        if (broke) {
                            return fail('other', `Surviving zone '${zId}' broke on bar ${b} without BROKEN event.`);
                        }
                        const mit = evaluateV5BodyMitigation({
                            zoneDirection: zMeta.zoneDirection,
                            zoneTop: zMeta.zoneTop,
                            zoneBot: zMeta.zoneBot,
                            fib05: zMeta.fib05,
                            open: candleB.open,
                            close: candleB.close
                        });
                        if (mit.mitigated) {
                            return fail('other', `Surviving zone '${zId}' reached body-fib05 on bar ${b} without MITIGATED event.`);
                        }
                        reducer.recordSurvivingBarBodyDepth(zId, mit.bodyDepthRaw, b, candleB.time);
                    }
                }
            }
            const lastBarIndex = rawCandles.length - 1;
            for (const [zId, zMeta] of activeDtfxZones.entries()) {
                const lastSurvDepth = assertNoEarlierDtfxBreakOrMitigation(
                    rawCandles,
                    {
                        zoneId: zId,
                        zoneDirection: zMeta.zoneDirection,
                        zoneTop: zMeta.zoneTop,
                        zoneBot: zMeta.zoneBot,
                        fib05: zMeta.fib05,
                        createdBaseBarIndex: zMeta.createdBaseBarIndex
                    },
                    lastBarIndex
                );
                expectedUnmitDepthByZoneId.set(zId, lastSurvDepth ?? 0);
            }
            reducer.finalizeEndOfStream(lastBarIndex, rawCandles[lastBarIndex].time);

            const replayedV51Summary = reducer.getV51Summary();
            const reducerFields = [
                'totalZonesCreated',
                'zonesCompletedBrokenBeforeBoundary',
                'zonesCompletedMitigated',
                'zonesCensoredByLegEnded',
                'zonesCensoredByGapReset',
                'zonesCensoredByEviction',
                'zonesCensoredByEndOfStream',
                'zonesWithRetestInteractionCount',
                'crossLegLifecycleOrOutcomeCount'
            ] as const;
            for (const k of reducerFields) {
                if (replayedV51Summary[k] !== manifestReducer[k]) {
                    return fail('other', `V5.1 DTFX reducer replay mismatch on '${k}': replayed ${replayedV51Summary[k]} !== manifest ${manifestReducer[k]}.`);
                }
            }

            // 7. Reconcile V5_DtfxZoneSummary.csv against replayed summaries & exact zoneId set
            const sumRows = parseCsvDocumentCRLF(params.dtfxZoneSummaryCsv);
            const sumHdr = sumRows[0] ?? [];
            if (sumHdr.length !== V5_1_DTFX_ZONE_SUMMARY_COLUMNS.length ||
                sumHdr.some((c, i) => c !== String(V5_1_DTFX_ZONE_SUMMARY_COLUMNS[i]))) {
                return fail('other', 'V5_DtfxZoneSummary.csv header mismatch.');
            }
            const expectedSummaries = reducer.getV51ZoneSummaries();
            if (sumRows.length - 1 !== expectedSummaries.length) {
                return fail('other', `V5_DtfxZoneSummary.csv row count (${sumRows.length - 1}) !== expected (${expectedSummaries.length}).`);
            }
            const expectedSummaryById = new Map<string, V5DtfxZoneSummaryRecord>();
            for (const es of expectedSummaries) expectedSummaryById.set(es.zoneId, es);
            const seenSummaryZoneIds = new Set<string>();

            for (let r = 1; r < sumRows.length; r++) {
                const cells = sumRows[r];
                if (!cells || cells.length !== V5_1_DTFX_ZONE_SUMMARY_COLUMNS.length) {
                    return fail('other', `V5_DtfxZoneSummary row ${r} column count mismatch.`);
                }
                const sRec = parseV51SummaryRecordRow(cells);
                if (seenSummaryZoneIds.has(sRec.zoneId)) {
                    return fail('id', `Duplicate zoneId '${sRec.zoneId}' in V5_DtfxZoneSummary.csv.`);
                }
                seenSummaryZoneIds.add(sRec.zoneId);

                const exp = expectedSummaryById.get(sRec.zoneId);
                if (!exp) {
                    return fail('other', `V5_DtfxZoneSummary contains unknown zoneId '${sRec.zoneId}'.`);
                }
                if (sRec.symbol !== exp.symbol ||
                    sRec.phlLegId !== exp.phlLegId ||
                    sRec.zoneTimeframe !== exp.zoneTimeframe ||
                    sRec.zoneSide !== exp.zoneSide ||
                    sRec.zoneDirection !== exp.zoneDirection ||
                    Math.abs(sRec.zoneTop - exp.zoneTop) > V5_REPLAY_TOLERANCE ||
                    Math.abs(sRec.zoneBot - exp.zoneBot) > V5_REPLAY_TOLERANCE ||
                    Math.abs(sRec.fib05 - exp.fib05) > V5_REPLAY_TOLERANCE ||
                    sRec.createdBaseBarIndex !== exp.createdBaseBarIndex ||
                    sRec.createdConfirmationTimestamp !== exp.createdConfirmationTimestamp ||
                    sRec.terminalBaseBarIndex !== exp.terminalBaseBarIndex ||
                    sRec.terminalTimestamp !== exp.terminalTimestamp ||
                    sRec.retestCountWithinLeg !== exp.retestCountWithinLeg ||
                    sRec.mitigation_status !== exp.mitigation_status ||
                    sRec.is_mitigated !== exp.is_mitigated ||
                    sRec.mitigated_base_bar_index !== exp.mitigated_base_bar_index ||
                    sRec.mitigated_timestamp !== exp.mitigated_timestamp ||
                    Math.abs(sRec.mitigation_depth_raw - exp.mitigation_depth_raw) > V5_REPLAY_TOLERANCE ||
                    sRec.mitigation_threshold !== exp.mitigation_threshold ||
                    sRec.termination_reason !== exp.termination_reason) {
                    return fail('other', `V5_DtfxZoneSummary mismatch vs independent raw-candle replay on '${sRec.zoneId}'.`);
                }
                if (!sRec.is_mitigated) {
                    const expUnmit = expectedUnmitDepthByZoneId.get(sRec.zoneId);
                    if (expUnmit === undefined || Math.abs(sRec.mitigation_depth_raw - expUnmit) > V5_REPLAY_TOLERANCE) {
                        return fail('other', `V5_DtfxZoneSummary unmitigated depth mismatch on '${sRec.zoneId}'.`);
                    }
                }
            }
            sumRows.length = 0;
            if (seenSummaryZoneIds.size !== expectedSummaryById.size) {
                return fail('other', `V5_DtfxZoneSummary zoneId set size (${seenSummaryZoneIds.size}) !== expected (${expectedSummaryById.size}).`);
            }

            // Compute cumulative causal mitigation counts up to & including each bar
            const cumMitDemandAtBar = new Int32Array(rawCandles.length);
            const cumMitSupplyAtBar = new Int32Array(rawCandles.length);
            for (let b = 0, d = 0, s = 0; b < rawCandles.length; b++) {
                d += mitDemandDeltaAtBar[b];
                s += mitSupplyDeltaAtBar[b];
                cumMitDemandAtBar[b] = d;
                cumMitSupplyAtBar[b] = s;
            }

            // 8. V5.1 Representation & StrategyEvents Headers, Zero Tier C Leakage, Parity, 35 Tier A, Structural/Overlap, Depth, & Outcomes
            const repRows = parseCsvDocumentCRLF(params.representationCsv);
            const evRows = parseCsvDocumentCRLF(params.strategyEventsCsv);
            const repHdr = repRows[0] ?? [];
            const evHdr = evRows[0] ?? [];

            if (repHdr.length !== V5_1_REPRESENTATION_COLUMNS.length ||
                repHdr.some((c, i) => c !== String(V5_1_REPRESENTATION_COLUMNS[i]))) {
                return fail('sep', 'V5.1 Representation header mismatch.');
            }
            assertV51RepresentationZeroTierCLeakage(repHdr);

            if (evHdr.length !== V5_1_STRATEGY_EVENT_COLUMNS.length ||
                evHdr.some((c, i) => c !== String(V5_1_STRATEGY_EVENT_COLUMNS[i]))) {
                return fail('chrono', 'V5.1 StrategyEvents header mismatch.');
            }

            const repDataCount = repRows.length - 1;
            const evDataCount = evRows.length - 1;
            if (repDataCount !== evDataCount ||
                repDataCount !== manifestCand.eligibleCandidateRows ||
                repDataCount !== eaCounts[fileNames.representationFileName] ||
                evDataCount !== eaCounts[fileNames.strategyEventsFileName] ||
                evDataCount !== expectedOutcomeRowsById.size) {
                return fail('other', `V5.1 Representation/StrategyEvents row count mismatch (rep=${repDataCount}, ev=${evDataCount}, manifest=${manifestCand.eligibleCandidateRows}, replay=${expectedOutcomeRowsById.size}).`);
            }

            const seenEventIds = new Set<string>();
            let completedAll = 0;
            let partiallyCensored = 0;
            let fullyCensored = 0;
            const countsByTf: Record<V5ZoneTimeframe, number> = { '1m': 0, '3m': 0, '5m': 0 };

            const repColIdx: Record<string, number> = Object.create(null);
            for (let c = 0; c < V5_1_REPRESENTATION_COLUMNS.length; c++) {
                repColIdx[String(V5_1_REPRESENTATION_COLUMNS[c])] = c;
            }
            const evColIdx: Record<string, number> = Object.create(null);
            for (let c = 0; c < V5_1_STRATEGY_EVENT_COLUMNS.length; c++) {
                evColIdx[String(V5_1_STRATEGY_EVENT_COLUMNS[c])] = c;
            }
            const repToEvIdx = new Int32Array(V5_1_REPRESENTATION_COLUMNS.length);
            for (let c = 0; c < V5_1_REPRESENTATION_COLUMNS.length; c++) {
                const evIdx = evColIdx[String(V5_1_REPRESENTATION_COLUMNS[c])];
                repToEvIdx[c] = evIdx === undefined ? -1 : evIdx;
            }
            let curRepCells: string[] = [];
            let curEvCells: string[] = [];
            const repMap = {
                get(col: string): string | undefined {
                    const idx = repColIdx[col];
                    return idx === undefined ? undefined : curRepCells[idx];
                }
            };
            const evMap = {
                get(col: string): string | undefined {
                    const idx = evColIdx[col];
                    return idx === undefined ? undefined : curEvCells[idx];
                }
            };

            for (let r = 1; r <= evDataCount; r++) {
                const repCells = repRows[r];
                const evCells = evRows[r];
                if (!repCells || repCells.length !== V5_1_REPRESENTATION_COLUMNS.length) {
                    return fail('sep', `V5.1 Representation row ${r} column count mismatch.`);
                }
                if (!evCells || evCells.length !== V5_1_STRATEGY_EVENT_COLUMNS.length) {
                    return fail('other', `V5.1 StrategyEvents row ${r} column count mismatch.`);
                }

                curRepCells = repCells;
                curEvCells = evCells;

                for (let c = 0; c < V5_1_REPRESENTATION_COLUMNS.length; c++) {
                    const evIdx = repToEvIdx[c];
                    if (repCells[c] !== (evIdx >= 0 ? evCells[evIdx] : undefined)) {
                        return fail('sep', `1:1 parity mismatch on column '${String(V5_1_REPRESENTATION_COLUMNS[c])}' at row ${r}.`);
                    }
                }

                const eventId = evMap.get('v5_event_id')!;
                if (!eventId || eventId.trim() === '' || seenEventIds.has(eventId)) {
                    return fail('id', `Invalid or duplicate v5_event_id '${eventId}' at row ${r}.`);
                }
                seenEventIds.add(eventId);

                if (evMap.get('symbol') !== manifest.symbol || evMap.get('timeframe') !== '1m' ||
                    evMap.get('event_role') !== 'TRADE_CANDIDATE' || evMap.get('outcome_eligible') !== 'true') {
                    return fail('sep', `Invalid symbol/timeframe/role/eligibility on '${eventId}'.`);
                }

                const phlTf = evMap.get('v5_phl_timeframe') as V5ZoneTimeframe;
                if (phlTf !== '1m' && phlTf !== '3m' && phlTf !== '5m') {
                    return fail('other', `Invalid v5_phl_timeframe '${String(phlTf)}' on '${eventId}'.`);
                }
                countsByTf[phlTf]++;

                const phlSide = evMap.get('v5_phl_zone_side')!;
                const phlDir = evMap.get('v5_phl_direction')!;
                if ((phlSide === 'PHL_BUY_ZONE' && phlDir !== 'bull') ||
                    (phlSide === 'PHL_SELL_ZONE' && phlDir !== 'bear') ||
                    (phlSide !== 'PHL_BUY_ZONE' && phlSide !== 'PHL_SELL_ZONE')) {
                    return fail('other', `Invalid PHL zone side/direction on '${eventId}'.`);
                }

                const confBar = parseIntNonNeg(evMap.get('v5_confirmation_bar_index'), 'v5_confirmation_bar_index');
                const confTs = parseIntNonNeg(evMap.get('v5_confirmation_timestamp'), 'v5_confirmation_timestamp');
                if (confBar >= rawCandles.length || confTs !== rawCandles[confBar].time) {
                    return fail('chrono', `Confirmation bar/timestamp mismatch on '${eventId}'.`);
                }
                if (evMap.get('tierA_observation_id') !== obsIdByBar[confBar]) {
                    return fail('id', `tierA_observation_id mismatch on '${eventId}'.`);
                }

                // Independent verification of ALL 35 Tier A fields via requireFiniteFeature + MTF contexts
                const obsAtConf = independentObsByBar[confBar];
                const c3AtConf = independentCtx3mByBar[confBar];
                const c5AtConf = independentCtx5mByBar[confBar];

                if (evMap.get('tierA_observation_id') !== independentObsIdByBar[confBar]) {
                    return fail('id', `V5.1 Independent tierA_observation_id mismatch on '${eventId}'.`);
                }
                const tierAFloatMap: ReadonlyArray<[string, number]> = [
                    ['tierA_atr_14', requireFiniteFeature(obsAtConf.features, 'ATR_14', eventId)],
                    ['tierA_exhaustion_14', requireFiniteFeature(obsAtConf.features, 'Exhaustion_14', eventId)],
                    ['tierA_exhaustion_20', requireFiniteFeature(obsAtConf.features, 'Exhaustion_20', eventId)],
                    ['tierA_vcs_ratio_360', requireFiniteFeature(obsAtConf.features, 'VolumeCandleSize_Ratio_360', eventId)],
                    ['tierA_vcs_zscore_360', requireFiniteFeature(obsAtConf.features, 'VolumeCandleSize_ZScore_360', eventId)],
                    ['tierA_vcs_regime_360', requireFiniteFeature(obsAtConf.features, 'VolumeCandleSize_Regime_360', eventId)],
                    ['tierA_vam_center_dist_atr', requireFiniteFeature(obsAtConf.features, 'VAM_Center_Dist_ATR', eventId)],
                    ['tierA_vam_slope_3_atr', requireFiniteFeature(obsAtConf.features, 'VAM_Slope_3_ATR', eventId)],
                    ['tierA_vam_efficiency', requireFiniteFeature(obsAtConf.features, 'VAM_Efficiency', eventId)],
                    ['tierA_vam_adx_14', requireFiniteFeature(obsAtConf.features, 'VAM_ADX_14', eventId)],
                    ['tierA_vam_di_spread_14', requireFiniteFeature(obsAtConf.features, 'VAM_DI_Spread_14', eventId)],
                    ['tierA_vam_rsi_14', requireFiniteFeature(obsAtConf.features, 'VAM_RSI_14', eventId)],
                    ['tierA_vam_trend', requireFiniteFeature(obsAtConf.features, 'VAM_Trend', eventId)],
                    ['tierA_sma_20_dist_atr', requireFiniteFeature(obsAtConf.features, 'SMA_20_Distance', eventId)],
                    ['tierA_sma_50_dist_atr', requireFiniteFeature(obsAtConf.features, 'SMA_50_Distance', eventId)],
                    ['tierA_sma_200_dist_atr', requireFiniteFeature(obsAtConf.features, 'SMA_200_Distance', eventId)],
                    ['tierA_sma_20_above_50', requireFiniteFeature(obsAtConf.features, 'SMA_20_Above_SMA_50', eventId)],
                    ['tierA_sma_50_above_200', requireFiniteFeature(obsAtConf.features, 'SMA_50_Above_SMA_200', eventId)],
                    ['tierA_macd_line_atr', requireFiniteFeature(obsAtConf.features, 'MACD_Line_ATR', eventId)],
                    ['tierA_macd_signal_atr', requireFiniteFeature(obsAtConf.features, 'MACD_Signal_ATR', eventId)],
                    ['tierA_macd_hist_atr', requireFiniteFeature(obsAtConf.features, 'MACD_Hist_ATR', eventId)],
                    ['tierA_bb_width_20', requireFiniteFeature(obsAtConf.features, 'BB_Width_20', eventId)],
                    ['tierA_bb_pctb_20', requireFiniteFeature(obsAtConf.features, 'BB_PctB_20', eventId)]
                ];
                for (const [col, expVal] of tierAFloatMap) {
                    const actualVal = parseFiniteNum(evMap.get(col), col);
                    if (Math.abs(actualVal - expVal) > V5_REPLAY_TOLERANCE) {
                        return fail('other', `V5.1 Independent ${col} mismatch on '${eventId}': CSV=${actualVal} !== ind=${expVal}.`);
                    }
                }

                const tierABitMap: ReadonlyArray<[string, boolean]> = [
                    ['tierA_exhaustion_14_valid', obsAtConf.validity['Exhaustion_14'] === true],
                    ['tierA_exhaustion_20_valid', obsAtConf.validity['Exhaustion_20'] === true],
                    ['tierA_vcs_valid', obsAtConf.validity['VolumeCandleSize_Ratio_360'] === true],
                    ['tierA_vam_valid', obsAtConf.validity['VAM_Signal'] === true],
                    ['tierA_sma_valid', obsAtConf.validity['SMA_20_Distance'] === true && obsAtConf.validity['SMA_50_Distance'] === true && obsAtConf.validity['SMA_200_Distance'] === true],
                    ['tierA_macd_valid', obsAtConf.validity['MACD_Signal_ATR'] === true],
                    ['tierA_bb_valid', obsAtConf.validity['BB_Width_20'] === true],
                    ['tierA_context_3m_available', c3AtConf?.isAvailable === true],
                    ['tierA_context_5m_available', c5AtConf?.isAvailable === true]
                ];
                for (const [col, expBool] of tierABitMap) {
                    if (parseBitStrict(evMap.get(col), col) !== (expBool ? 1 : 0)) {
                        return fail('other', `V5.1 Independent ${col} bit mismatch on '${eventId}'.`);
                    }
                }
                if (evMap.get('tierA_context_3m_status') !== (c3AtConf?.availabilityStatus ?? 'UNAVAILABLE') ||
                    evMap.get('tierA_context_5m_status') !== (c5AtConf?.availabilityStatus ?? 'UNAVAILABLE')) {
                    return fail('other', `V5.1 Independent MTF Tier A status mismatch on '${eventId}'.`);
                }

                // Independent causal structural + best-overlap + tie-breaker + PHL geometry/depth verification
                const phlZoneId = evMap.get('v5_phl_zone_id')!;
                const phlRetestEpisodeId = evMap.get('v5_phl_retest_episode_id')!;
                const snapAtEp = indStructByEpId.get(phlRetestEpisodeId);
                if (!snapAtEp ||
                    snapAtEp.phlZoneId !== phlZoneId ||
                    snapAtEp.phlZoneSide !== phlSide ||
                    snapAtEp.phlDirection !== phlDir) {
                    return fail('id', `V5.1 Independent structural snapshot missing/mismatched for episode '${phlRetestEpisodeId}'.`);
                }

                const tierAAtr = parseFiniteNum(evMap.get('tierA_atr_14'), 'tierA_atr_14');
                const atrAtConf = parseFiniteNum(evMap.get('atr_at_confirmation'), 'atr_at_confirmation');
                if (!independentAtrValidByBar[confBar] ||
                    tierAAtr <= 0 ||
                    Math.abs(tierAAtr - atr14ByBar[confBar]) > V5_REPLAY_TOLERANCE ||
                    Math.abs(atrAtConf - tierAAtr) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `ATR mismatch or unwarmed ATR on '${eventId}'.`);
                }

                const actPhlTop = parseFiniteNum(evMap.get('v5_phl_zone_top'), 'v5_phl_zone_top');
                const actPhlBot = parseFiniteNum(evMap.get('v5_phl_zone_bot'), 'v5_phl_zone_bot');
                const actWidthAtr = parseFiniteNum(evMap.get('v5_phl_zone_width_atr'), 'v5_phl_zone_width_atr');
                const expWidthAtr = (snapAtEp.phlZoneTop - snapAtEp.phlZoneBot) / atrAtConf;
                if (Math.abs(actPhlTop - snapAtEp.phlZoneTop) > V5_REPLAY_TOLERANCE ||
                    Math.abs(actPhlBot - snapAtEp.phlZoneBot) > V5_REPLAY_TOLERANCE ||
                    Math.abs(actWidthAtr - expWidthAtr) > V5_REPLAY_TOLERANCE ||
                    parseIntNonNeg(evMap.get('v5_phl_zone_age_base_bars'), 'v5_phl_zone_age_base_bars') !== confBar - snapAtEp.phlCreatedBaseBarIndex) {
                    return fail('other', `V5.1 Independent PHL geometry/width/age mismatch on '${eventId}'.`);
                }

                const confCandle = rawCandles[confBar];
                const isBull = phlDir === 'bull';
                const touchExtreme = isBull ? confCandle.low : confCandle.high;
                const expTouchDepth = computeV5DepthMetrics(snapAtEp.phlZoneTop, snapAtEp.phlZoneBot, touchExtreme, snapAtEp.phlDirection);
                const expCloseDepth = computeV5DepthMetrics(snapAtEp.phlZoneTop, snapAtEp.phlZoneBot, confCandle.close, snapAtEp.phlDirection);
                if (Math.abs(parseFiniteNum(evMap.get('v5_touch_depth_norm_raw'), 'v5_touch_depth_norm_raw') - expTouchDepth.raw) > V5_REPLAY_TOLERANCE ||
                    Math.abs(parseFiniteNum(evMap.get('v5_touch_depth_norm_clamped'), 'v5_touch_depth_norm_clamped') - expTouchDepth.clamped) > V5_REPLAY_TOLERANCE ||
                    Math.abs(parseFiniteNum(evMap.get('v5_close_depth_norm_raw'), 'v5_close_depth_norm_raw') - expCloseDepth.raw) > V5_REPLAY_TOLERANCE ||
                    Math.abs(parseFiniteNum(evMap.get('v5_close_depth_norm_clamped'), 'v5_close_depth_norm_clamped') - expCloseDepth.clamped) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `V5.1 Independent raw-candle depth metric mismatch on '${eventId}'.`);
                }

                const alignedDsCnt = parseIntNonNeg(evMap.get('v5_aligned_active_ds_count'), 'v5_aligned_active_ds_count');
                const opposedDsCnt = parseIntNonNeg(evMap.get('v5_opposed_active_ds_count'), 'v5_opposed_active_ds_count');
                const alignedMask = parseIntNonNeg(evMap.get('v5_aligned_active_ds_tf_mask'), 'v5_aligned_active_ds_tf_mask');
                const overlapRatio = parseFiniteNum(evMap.get('v5_best_overlap_phl_to_ds_ratio'), 'v5_best_overlap_phl_to_ds_ratio');
                const overlapId = evMap.get('v5_best_overlap_ds_zone_id') ?? '';
                const overlapTf = evMap.get('v5_best_overlap_ds_timeframe') ?? '';
                const overlapRetestCnt = parseIntNonNeg(evMap.get('v5_best_overlap_ds_retest_count'), 'v5_best_overlap_ds_retest_count');
                if (parseIntNonNeg(evMap.get('v5_active_demand_count'), 'v5_active_demand_count') !== snapAtEp.activeDemand ||
                    parseIntNonNeg(evMap.get('v5_active_supply_count'), 'v5_active_supply_count') !== snapAtEp.activeSupply ||
                    parseIntNonNeg(evMap.get('v5_historical_demand_break_count'), 'v5_historical_demand_break_count') !== snapAtEp.histDemandBreaks ||
                    parseIntNonNeg(evMap.get('v5_historical_supply_break_count'), 'v5_historical_supply_break_count') !== snapAtEp.histSupplyBreaks ||
                    parseIntNonNeg(evMap.get('v5_historical_dtfx_leg_ended_count'), 'v5_historical_dtfx_leg_ended_count') !== snapAtEp.histLegEnded ||
                    alignedDsCnt !== snapAtEp.alignedCount ||
                    opposedDsCnt !== snapAtEp.opposedCount ||
                    alignedMask !== snapAtEp.alignedTfMask ||
                    Math.abs(overlapRatio - snapAtEp.bestRatio) > V5_REPLAY_TOLERANCE ||
                    overlapId !== snapAtEp.bestDsZoneId ||
                    overlapTf !== snapAtEp.bestDsTimeframe ||
                    overlapRetestCnt !== snapAtEp.bestDsRetestCount) {
                    return fail('other', `V5.1 Independent structural/overlap tie-break mismatch on '${eventId}'.`);
                }

                // Causal inclusive body-fib05 mitigation counts
                const mitDem = parseIntNonNeg(repMap.get('v5_historical_mitigated_demand_count'), 'v5_historical_mitigated_demand_count');
                const mitSup = parseIntNonNeg(repMap.get('v5_historical_mitigated_supply_count'), 'v5_historical_mitigated_supply_count');
                if (mitDem !== cumMitDemandAtBar[confBar] || mitSup !== cumMitSupplyAtBar[confBar]) {
                    return fail(
                        'sep',
                        `Causal mitigation count mismatch on '${eventId}' at bar ${confBar}: got (${mitDem}, ${mitSup}), expected (${cumMitDemandAtBar[confBar]}, ${cumMitSupplyAtBar[confBar]}).`
                    );
                }

                const entryBar = parseIntNonNeg(evMap.get('entry_bar_index'), 'entry_bar_index');
                const entryTime = parseIntNonNeg(evMap.get('entry_time'), 'entry_time');
                const entryPrice = parseFiniteNum(evMap.get('entry_price'), 'entry_price');
                if (entryBar !== confBar + 1 || entryBar >= rawCandles.length ||
                    entryTime !== rawCandles[entryBar].time || entryTime <= confTs ||
                    Math.abs(entryPrice - rawCandles[entryBar].open) > V5_REPLAY_TOLERANCE) {
                    return fail('chrono', `Entry bar/time/price mismatch on '${eventId}'.`);
                }

                const stopDist = atrAtConf * V5_STOP_ATR_MULT;
                const targetDist = stopDist * V5_TARGET_R_MULT;
                const expStop = isBull ? entryPrice - stopDist : entryPrice + stopDist;
                const expTarget = isBull ? entryPrice + targetDist : entryPrice - targetDist;
                const stopPrice = parseFiniteNum(evMap.get('stop_price'), 'stop_price');
                const targetPrice = parseFiniteNum(evMap.get('target_price'), 'target_price');
                if (Math.abs(stopPrice - expStop) > V5_REPLAY_TOLERANCE ||
                    Math.abs(targetPrice - expTarget) > V5_REPLAY_TOLERANCE) {
                    return fail('other', `Stop/target price mismatch on '${eventId}'.`);
                }

                const phlRetestCount = parseIntNonNeg(evMap.get('v5_phl_retest_count'), 'v5_phl_retest_count');
                const expCand = expectedCandidateById.get(eventId);
                if (!expCand ||
                    expCand.bar !== confBar ||
                    expCand.atr === null ||
                    Math.abs(expCand.atr - atrAtConf) > V5_REPLAY_TOLERANCE ||
                    expCand.cand.phlZoneId !== phlZoneId ||
                    expCand.cand.phlRetestEpisodeId !== phlRetestEpisodeId ||
                    expCand.cand.retestCount !== phlRetestCount ||
                    expCand.cand.zoneTimeframe !== phlTf ||
                    expCand.cand.direction !== phlDir) {
                    return fail('id', `Candidate '${eventId}' diverges from independent PHL teacher replay.`);
                }
                const linkedEp = phlRetestByEpisodeId.get(phlRetestEpisodeId);
                if (!linkedEp ||
                    linkedEp.zoneId !== phlZoneId ||
                    linkedEp.bar !== confBar ||
                    linkedEp.tf !== phlTf ||
                    linkedEp.side !== phlSide ||
                    linkedEp.dir !== phlDir ||
                    linkedEp.retestCount !== phlRetestCount) {
                    return fail('id', `Candidate '${eventId}' missing matching PHL RETESTED lifecycle episode '${phlRetestEpisodeId}'.`);
                }

                const phlTerm = phlZoneTerminals.get(phlZoneId);
                const evictBar = phlEvictedByZoneId.get(phlZoneId);
                const h180End = entryBar + V5_MAX_HORIZON_BARS - 1;
                let expTermReason: 'NONE' | 'PHL_LEG_BROKEN' | 'PHL_LEG_SUPERSEDED' | 'GAP_RESET' = 'NONE';
                let expTermBar: number | null = null;
                let expCutoff = Math.min(h180End, lastBarIndex);

                if (phlTerm && (phlTerm.reason === 'GAP_RESET' ? phlTerm.bar <= h180End : phlTerm.bar < h180End)) {
                    expTermReason = phlTerm.reason;
                    expTermBar = phlTerm.bar;
                    expCutoff = phlTerm.reason === 'GAP_RESET' ? phlTerm.bar - 1 : phlTerm.bar;
                }

                const actTermBar = parseNullableIntNonNeg(evMap.get('phl_leg_terminal_bar_index'), 'phl_leg_terminal_bar_index');
                const actTermReason = evMap.get('phl_leg_terminal_reason')!;
                const actCutoff = parseIntNonNeg(evMap.get('observation_cutoff_bar_index'), 'observation_cutoff_bar_index');
                if (evictBar !== undefined &&
                    (actCutoff > evictBar || actTermReason === 'PHL_LEG_BROKEN' || actTermReason === 'PHL_LEG_SUPERSEDED')) {
                    return fail('chrono', `Evicted PHL zone '${phlZoneId}' cannot have post-eviction outcomes or be labelled ${actTermReason}.`);
                }
                if (actTermReason !== expTermReason || actTermBar !== expTermBar || actCutoff !== expCutoff) {
                    return fail('chrono', `Boundary/cutoff mismatch on '${eventId}'.`);
                }

                let resolvedBarrier = false;
                let barrierKind: 'hard_stop' | 'full_target' = 'hard_stop';
                let barrierExitPrice = 0;
                let barrierHitBar = -1;

                for (let f = entryBar; f <= expCutoff; f++) {
                    const fb = rawCandles[f];
                    if (isBull) {
                        if (fb.open <= expStop) { barrierExitPrice = fb.open; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (fb.open >= expTarget) { barrierExitPrice = fb.open; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (fb.low <= expStop) { barrierExitPrice = expStop; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (fb.high >= expTarget) { barrierExitPrice = expTarget; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                    } else {
                        if (fb.open >= expStop) { barrierExitPrice = fb.open; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (fb.open <= expTarget) { barrierExitPrice = fb.open; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (fb.high >= expStop) { barrierExitPrice = expStop; barrierKind = 'hard_stop'; resolvedBarrier = true; barrierHitBar = f; break; }
                        if (fb.low <= expTarget) { barrierExitPrice = expTarget; barrierKind = 'full_target'; resolvedBarrier = true; barrierHitBar = f; break; }
                    }
                }

                let rowCensoredCount = 0;
                for (const h of V5_HORIZONS) {
                    const hEnd = entryBar + h - 1;
                    const actOutcome = evMap.get(`outcome_${h}`) as V5HorizonOutcomeClass;
                    const actExit = parseNullableFiniteNum(evMap.get(`exit_price_${h}`), `exit_price_${h}`);
                    const actNetR = parseNullableFiniteNum(evMap.get(`net_r_${h}`), `net_r_${h}`);
                    const actResBar = parseIntNonNeg(evMap.get(`resolved_bar_index_${h}`), `resolved_bar_index_${h}`);
                    const actCensored = parseIntNonNeg(evMap.get(`censored_${h}`), `censored_${h}`);
                    const actCensorReason = evMap.get(`censor_reason_${h}`) as V5CensorReason;

                    if (!VALID_V5_OUTCOMES.has(actOutcome) || !VALID_CENSOR_REASONS.has(actCensorReason) ||
                        (actCensored !== 0 && actCensored !== 1) || actResBar < entryBar || actResBar > expCutoff) {
                        return fail('other', `Invalid H${h} outcome/censor schema on '${eventId}'.`);
                    }

                    let expCensored = 0;
                    let expCensorReason: V5CensorReason = 'NONE';
                    let expOutcome: V5HorizonOutcomeClass;
                    let expExitPrice: number | null;
                    let expNetR: number | null;
                    let expResBar: number;

                    if (expCutoff >= hEnd) {
                        const hitWithinH = resolvedBarrier && barrierHitBar <= hEnd;
                        expResBar = hitWithinH ? barrierHitBar : hEnd;
                        const px = hitWithinH ? barrierExitPrice : rawCandles[hEnd].close;
                        expExitPrice = px;
                        const grossR = isBull
                            ? (px - entryPrice) / stopDist
                            : (entryPrice - px) / stopDist;
                        expNetR = grossR - V5_TRADE_COST_R;
                        expOutcome = hitWithinH
                            ? barrierKind
                            : (expNetR > 0 ? 'timeout_net_gain' : 'timeout_net_loss') as V5HorizonOutcomeClass;
                    } else if (expTermReason !== 'GAP_RESET' && resolvedBarrier) {
                        expResBar = barrierHitBar;
                        const px = barrierExitPrice;
                        expExitPrice = px;
                        const grossR = isBull
                            ? (px - entryPrice) / stopDist
                            : (entryPrice - px) / stopDist;
                        expNetR = grossR - V5_TRADE_COST_R;
                        expOutcome = barrierKind;
                    } else {
                        expCensored = 1;
                        expCensorReason = expTermReason === 'NONE' ? 'END_OF_STREAM' : expTermReason;
                        expOutcome = 'censored';
                        expExitPrice = null;
                        expNetR = null;
                        expResBar = expCutoff;
                    }

                    if (actCensored !== expCensored ||
                        actCensorReason !== expCensorReason ||
                        actOutcome !== expOutcome ||
                        actResBar !== expResBar) {
                        return fail('other', `H${h} outcome/censor mismatch on '${eventId}'.`);
                    }
                    if (expCensored === 1) {
                        if (actExit !== null || actNetR !== null) {
                            return fail('other', `H${h} censored row must have null exit_price/net_r on '${eventId}'.`);
                        }
                    } else {
                        if (actExit === null || actNetR === null ||
                            Math.abs(actExit - expExitPrice!) > V5_REPLAY_TOLERANCE ||
                            Math.abs(actNetR - expNetR!) > V5_REPLAY_TOLERANCE) {
                            return fail('other', `H${h} numeric replay mismatch on '${eventId}'.`);
                        }
                    }

                    rowCensoredCount += expCensored;
                }

                if (rowCensoredCount === 0) completedAll++;
                else if (rowCensoredCount === 3) fullyCensored++;
                else partiallyCensored++;

                // Compare ALL 97 StrategyEvents columns against independent V5PipelineRunner replay
                const expOutcomeRow = expectedOutcomeRowsById.get(eventId);
                if (!expOutcomeRow) {
                    return fail('id', `Candidate '${eventId}' missing from independent V5PipelineRunner replay.`);
                }
                for (const col of V5_1_STRATEGY_EVENT_COLUMNS) {
                    const colStr = String(col);
                    const rawCell = evMap.get(colStr)!;
                    const expVal = (expOutcomeRow as unknown as Record<string, unknown>)[colStr];
                    if (V5_1_STRATEGY_FLOAT_COLS.has(colStr)) {
                        const actualNum = parseNullableFiniteNum(rawCell, colStr);
                        const expNum = expVal === null || expVal === undefined ? null : Number(expVal);
                        if (actualNum === null || expNum === null) {
                            if (actualNum !== expNum) {
                                return fail('other', `V5.1 StrategyEvents field '${colStr}' nullability mismatch on '${eventId}'.`);
                            }
                        } else if (!Number.isFinite(expNum) || Math.abs(actualNum - expNum) > V5_REPLAY_TOLERANCE) {
                            return fail('other', `V5.1 StrategyEvents field '${colStr}' numeric mismatch on '${eventId}': CSV=${actualNum} !== replay=${expNum}.`);
                        }
                    } else {
                        const expStr = expVal === null || expVal === undefined ? '' : String(expVal);
                        if (rawCell !== expStr) {
                            return fail('other', `V5.1 StrategyEvents field '${colStr}' mismatch on '${eventId}': CSV='${rawCell}' !== replay='${expStr}'.`);
                        }
                    }
                }
            }
            repRows.length = 0;
            evRows.length = 0;

            let indTotalCands = 0, indExclMissing = 0, indExclAtr = 0;
            const indEligibleCandidateIds = new Set<string>();
            for (const [cId, info] of expectedCandidateById.entries()) {
                indTotalCands++;
                const entryBar = info.bar + 1;
                const phlTerm = phlZoneTerminals.get(info.cand.phlZoneId);
                const maxBar = phlTerm ? (phlTerm.reason === 'GAP_RESET' ? phlTerm.bar - 1 : phlTerm.bar) : lastBarIndex;
                if (!independentAtrValidByBar[info.bar]) {
                    indExclAtr++;
                } else if (entryBar > maxBar || entryBar >= rawCandles.length || isDiscontinuityByBar[entryBar]) {
                    indExclMissing++;
                } else {
                    indEligibleCandidateIds.add(cId);
                }
            }

            if (seenEventIds.size !== indEligibleCandidateIds.size ||
                seenEventIds.size !== expectedOutcomeRowsById.size ||
                Array.from(indEligibleCandidateIds).some(id => !seenEventIds.has(id)) ||
                Array.from(expectedOutcomeRowsById.keys()).some(id => !seenEventIds.has(id))) {
                return fail('other', 'V5.1 Exported event IDs disagree with independently replayed eligible candidates/outcomes.');
            }

            const candTfKeys = Object.keys(manifestCand.countsByTimeframe);
            if (candTfKeys.length !== 3 ||
                !candTfKeys.includes('1m') || !candTfKeys.includes('3m') || !candTfKeys.includes('5m') ||
                completedAll !== manifestCand.candidatesCompletedAllHorizons ||
                partiallyCensored !== manifestCand.candidatesPartiallyCensored ||
                fullyCensored !== manifestCand.candidatesFullyCensored ||
                countsByTf['1m'] !== manifestCand.countsByTimeframe['1m'] ||
                countsByTf['3m'] !== manifestCand.countsByTimeframe['3m'] ||
                countsByTf['5m'] !== manifestCand.countsByTimeframe['5m']) {
                return fail('other', 'V5.1 StrategyEvents censoring/timeframe counts disagree with manifest candidateAccounting.');
            }

            const rCand = runFin.candidateAccounting;
            if (manifestCand.totalCandidateEvents !== indTotalCands ||
                manifestCand.excludedMissingNextOpen !== indExclMissing ||
                manifestCand.excludedUnwarmedAtr !== indExclAtr ||
                manifestCand.totalCandidateEvents !== rCand.totalCandidateEvents ||
                manifestCand.excludedMissingNextOpen !== rCand.excludedMissingNextOpen ||
                manifestCand.excludedUnwarmedAtr !== rCand.excludedUnwarmedAtr ||
                manifestCand.eligibleCandidateRows !== rCand.eligibleCandidateRows ||
                manifestCand.candidatesCompletedAllHorizons !== rCand.candidatesCompletedAllHorizons ||
                manifestCand.candidatesPartiallyCensored !== rCand.candidatesPartiallyCensored ||
                manifestCand.candidatesFullyCensored !== rCand.candidatesFullyCensored ||
                manifestCand.crossLegOutcomeCount !== 0 ||
                manifestCand.countsByTimeframe['1m'] !== rCand.countsByTimeframe['1m'] ||
                manifestCand.countsByTimeframe['3m'] !== rCand.countsByTimeframe['3m'] ||
                manifestCand.countsByTimeframe['5m'] !== rCand.countsByTimeframe['5m']) {
                return fail('other', 'V5.1 Manifest candidateAccounting disagrees with independent V5PipelineRunner replay.');
            }

            return Object.freeze({
                passed: true,
                chronologyValid: true,
                identityUnique: true,
                inputOutcomeSeparationValid: true,
                remarks: Object.freeze([])
            });
        } catch (e: any) {
            return fail('other', e?.message || String(e));
        }
    }
}
