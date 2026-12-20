import {
    MLR1_V5_1_LIFECYCLE_SCHEMA_VERSION,
    MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION,
    MLR1_V5_1_REPRESENTATION_SCHEMA_VERSION,
    MLR1_V5_1_ZONE_SUMMARY_SCHEMA_VERSION,
    MLR1_V5_MODEL_INPUT_SCHEMA_VERSION,
    MLR1_V5_REPRESENTATION_SCHEMA_VERSION,
    TIER_C_QUARANTINE_LIST
} from '../dataset/DatasetSchema';
import type { DatasetManifest } from '../dataset/DatasetManifest';

export const V5_DATASET_VERSION = 5 as const;
export const V5_REPRESENTATION_SCHEMA_VERSION = MLR1_V5_REPRESENTATION_SCHEMA_VERSION;
export const V5_MODEL_INPUT_SCHEMA_VERSION = MLR1_V5_MODEL_INPUT_SCHEMA_VERSION;
export const V5_TEACHER_VERSION = 'CHRONOS_V5_PHL_ENTRY_ZONES_AND_DTFX_DS_v1';

export const V5_HORIZONS = Object.freeze([60, 120, 180] as const);
export const V5_MAX_HORIZON_BARS = 180;
export const V5_STOP_ATR_MULT = 1.5;
export const V5_TARGET_R_MULT = 2.0;
export const V5_TRADE_COST_R = 0.05;
export const V5_OUTCOME_CONFIG_VERSION = 'MLR1_V5_H60_120_180_SL1.5ATR_RR2.0_COST0.05R';
export const TIER_A_V5_CONTINUOUS_MTF_COLUMNS = Object.freeze([
    'context3m', 'htf3mDiagnostic', 'context5m', 'htf5mDiagnostic'
] as const);
export const TIER_C_V5_QUARANTINE_LIST = Object.freeze([
    ...TIER_C_QUARANTINE_LIST,
    'long_exit_price_60', 'long_net_r_60', 'long_outcome_60',
    'short_exit_price_60', 'short_net_r_60', 'short_outcome_60',
    'long_exit_price_120', 'long_net_r_120', 'long_outcome_120',
    'short_exit_price_120', 'short_net_r_120', 'short_outcome_120',
    'long_exit_price_180', 'long_net_r_180', 'long_outcome_180',
    'short_exit_price_180', 'short_net_r_180', 'short_outcome_180'
] as const);
export const TIER_C_V5_1_QUARANTINE_LIST = Object.freeze([
    ...TIER_C_V5_QUARANTINE_LIST,
    'mitigation_status', 'is_mitigated', 'mitigated_base_bar_index',
    'mitigated_timestamp', 'mitigation_depth_raw', 'termination_reason'
] as const);

// Phase 0 Decision 1: Timeframe evaluation rules
export const V5_TIMEFRAME_EVALUATION_CONTRACT = Object.freeze({
    dtfx: Object.freeze({
        zoneCreation: 'ZONE_TIMEFRAME_CLOSE',
        retestEvaluation: '1M_CLOSE',
        breakEvaluation: '1M_CLOSE'
    }),
    phl: Object.freeze({
        zoneCreation: 'ZONE_TIMEFRAME_CLOSE',
        structuralInvalidation: 'ZONE_TIMEFRAME_CLOSE',
        supersessionEvaluation: 'ZONE_TIMEFRAME_CLOSE',
        retestInteraction: '1M_CLOSE'
    })
} as const);

export type V5ZoneTimeframe = '1m' | '3m' | '5m';
export type V5ZoneSource = 'PHL' | 'DTFX_STRICTCBC';
export type V5ZoneSide = 'DEMAND' | 'SUPPLY' | 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE';
export type V5Direction = 'bull' | 'bear';
export type V5EventRole = 'TRADE_CANDIDATE' | 'ZONE_LIFECYCLE';

// DTFX cannot emit SUPERSEDED; PHL cannot emit LEG_ENDED or MITIGATED
export type V5DTFXLifecycleEventType =
    | 'CREATED'
    | 'RETESTED'
    | 'BROKEN'
    | 'EVICTED'
    | 'GAP_RESET'
    | 'LEG_ENDED'
    | 'MITIGATED';

export type V5ZoneLifecycleEvent = V5DTFXLifecycleEventType | 'SUPERSEDED';

export type V5ZoneActivityState =
    | 'ACTIVE'
    | 'BROKEN'
    | 'EVICTED'
    | 'SUPERSEDED'
    | 'GAP_RESET'
    | 'LEG_ENDED'
    | 'MITIGATED';

export interface V5TierAAtConfirmation {
    readonly tierAObservationId: string;
    readonly atr14: number;
    readonly exhaustion14: number;
    readonly exhaustion14Valid: boolean;
    readonly exhaustion20: number;
    readonly exhaustion20Valid: boolean;
    readonly vcsRatio360: number;
    readonly vcsZScore360: number;
    readonly vcsRegime360: number;
    readonly vcsValid: boolean;
    readonly vamCenterDistAtr: number;
    readonly vamSlope3Atr: number;
    readonly vamEfficiency: number;
    readonly vamAdx14: number;
    readonly vamDiSpread14: number;
    readonly vamRsi14: number;
    readonly vamTrend: number;
    readonly vamValid: boolean;
    readonly sma20DistAtr: number;
    readonly sma50DistAtr: number;
    readonly sma200DistAtr: number;
    readonly sma20Above50: number;
    readonly sma50Above200: number;
    readonly smaValid: boolean;
    readonly macdLineAtr: number;
    readonly macdSignalAtr: number;
    readonly macdHistAtr: number;
    readonly macdValid: boolean;
    readonly bbWidth20: number;
    readonly bbPctB20: number;
    readonly bbValid: boolean;
    readonly context3mAvailable: boolean;
    readonly context3mStatus: string;
    readonly context5mAvailable: boolean;
    readonly context5mStatus: string;
}

export type V5TierAConfirmationBaseline = V5TierAAtConfirmation;

// Phase 0 Safeguard A: Deterministic IDs linking Zone -> Episode -> Candidate
export function buildV5ZoneId(params: {
    readonly symbol: string;
    readonly source: V5ZoneSource;
    readonly timeframe: V5ZoneTimeframe;
    readonly side: V5ZoneSide;
    readonly createdSourceTimestamp: number;
    readonly createdConfirmationTimestamp: number;
}): string {
    if (typeof params.symbol !== 'string' || params.symbol.trim().length === 0) {
        throw new Error('V5 Contract Error: symbol must be a non-empty string.');
    }
    if (!Number.isSafeInteger(params.createdSourceTimestamp) || params.createdSourceTimestamp <= 0 ||
        !Number.isSafeInteger(params.createdConfirmationTimestamp) || params.createdConfirmationTimestamp < params.createdSourceTimestamp) {
        throw new Error('V5 Contract Error: zone timestamps must be ordered positive safe integers.');
    }
    return `${params.symbol.trim()}_${params.source}_${params.timeframe}_${params.side}_${params.createdSourceTimestamp}_${params.createdConfirmationTimestamp}`;
}

export function buildV5ZoneLifecycleId(
    zoneId: string,
    eventType: V5ZoneLifecycleEvent,
    confirmationBaseBarIndex: number,
    retestCount = 0
): string {
    if (typeof zoneId !== 'string' || zoneId.trim().length === 0) {
        throw new Error('V5 LifecycleId Error: zoneId must be a non-empty string.');
    }
    if (!Number.isSafeInteger(confirmationBaseBarIndex) || confirmationBaseBarIndex < 0) {
        throw new Error(`V5 LifecycleId Error: invalid confirmationBaseBarIndex ${confirmationBaseBarIndex}.`);
    }
    if (!Number.isSafeInteger(retestCount) || retestCount < 0 || (eventType === 'RETESTED' && retestCount < 1)) {
        throw new Error(`V5 LifecycleId Error: invalid retestCount ${retestCount} for '${eventType}'.`);
    }
    const suffix = eventType === 'RETESTED' ? `RETESTED:R${retestCount}` : eventType;
    return `${zoneId}:${suffix}:${confirmationBaseBarIndex}`;
}

export function buildV5DtfxRetestEpisodeId(
    dtfxZoneId: string,
    retestCount: number,
    episodeConfirmationTimestamp: number
): string {
    if (!Number.isSafeInteger(retestCount) || retestCount < 1) {
        throw new Error(`V5 Contract Error: DTFX retestCount must be >= 1, got ${retestCount}.`);
    }
    return `${dtfxZoneId}:DS_EP${retestCount}:${episodeConfirmationTimestamp}`;
}

export function buildV5PhlRetestEpisodeId(
    phlZoneId: string,
    retestCount: number,
    episodeConfirmationTimestamp: number
): string {
    if (!Number.isSafeInteger(retestCount) || retestCount < 1) {
        throw new Error(`V5 Contract Error: retestCount must be >= 1, got ${retestCount}.`);
    }
    return `${phlZoneId}:EP${retestCount}:${episodeConfirmationTimestamp}`;
}

export function buildV5CandidateEventId(
    phlRetestEpisodeId: string,
    direction: V5Direction
): string {
    return `CAND:${phlRetestEpisodeId}:${direction}`;
}

// Phase 0 Decision 2 & Safeguards A/B: Record schemas
export interface V5ZoneLifecycleRecord {
    readonly lifecycleId: string;
    readonly zoneId: string;
    readonly symbol: string;
    readonly source: V5ZoneSource;
    readonly zoneTimeframe: V5ZoneTimeframe;
    readonly zoneSide: V5ZoneSide;
    readonly zoneDirection: V5Direction;
    readonly eventType: V5ZoneLifecycleEvent;
    readonly eventDirection: V5Direction | null;
    readonly zoneActivity: V5ZoneActivityState;
    readonly eventRole: 'ZONE_LIFECYCLE';
    readonly outcomeEligible: false;
    readonly retestCount: number;
    readonly retestEpisodeId: string | null;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly createdSourceTimestamp: number;
    readonly createdConfirmationTimestamp: number;
    readonly confirmationTimestamp: number;
    readonly createdBaseBarIndex: number;
    readonly confirmationBaseBarIndex: number;
    readonly createdNativeBarIndex: number;
    readonly confirmationNativeBarIndex: number;
    readonly zoneAgeBaseBars: number;
    readonly zoneAgeNativeBars: number;
    readonly touchDepthNormRaw: number | null;
    readonly touchDepthNormClamped: number | null;
    readonly closeDepthNormRaw: number | null;
    readonly closeDepthNormClamped: number | null;
    readonly atr14Valid: boolean;
    readonly zoneWidthAtr: number | null;
    readonly supersededByZoneId: string | null;
    readonly phlLegId: string | null;
}

export interface V5PhlRetestCandidateRecord {
    readonly eventId: string;
    readonly phlZoneId: string;
    readonly phlRetestEpisodeId: string;
    readonly zoneTimeframe: V5ZoneTimeframe;
    readonly zoneSide: 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE';
    readonly direction: V5Direction;
    readonly eventRole: 'TRADE_CANDIDATE';
    readonly outcomeEligible: true;
    readonly retestCount: number;
    readonly confirmationBarIndex: number;
    readonly confirmationTimestamp: number;
    readonly touchDepthNormRaw: number;
    readonly touchDepthNormClamped: number;
    readonly closeDepthNormRaw: number;
    readonly closeDepthNormClamped: number;
    readonly entryConfirmation: boolean;
    readonly entryConfirmationScore: number;
    readonly entryConfirmationTimestamp: number | null;
}

// Phase 0 Safeguard B: Active Demand/Supply strictly separate from historical breaks
export interface V5ActiveAndHistoricalDsSnapshot {
    readonly activeDemandCount: number;
    readonly activeSupplyCount: number;
    readonly historicalDemandBreakCount: number;
    readonly historicalSupplyBreakCount: number;
    readonly bestOverlapPhlToDsRatio: number;
    readonly bestOverlapDsZoneId: string | null;
    readonly bestOverlapDsTimeframe: V5ZoneTimeframe | null;
    readonly alignedActiveDsCount: number;
    readonly opposedActiveDsCount: number;
}

// Frozen math helpers: raw & clamped pullback depth + PHL-to-DTFX overlap
export function computeV5DepthMetrics(
    zoneTop: number,
    zoneBot: number,
    price: number,
    zoneDirection: V5Direction
): { readonly raw: number; readonly clamped: number } {
    if (!Number.isFinite(zoneTop) || !Number.isFinite(zoneBot) || !Number.isFinite(price) || zoneTop <= zoneBot) {
        throw new Error(`V5 Depth Error: invalid bounds [${zoneBot}, ${zoneTop}] or price ${price}.`);
    }
    const width = zoneTop - zoneBot;
    const raw = zoneDirection === 'bull' ? (zoneTop - price) / width : (price - zoneBot) / width;
    const clamped = Math.min(1, Math.max(0, raw));
    return { raw, clamped };
}

export function computeV5PhlDsOverlapRatio(
    phlTop: number,
    phlBot: number,
    dsTop: number,
    dsBot: number
): number {
    if (!Number.isFinite(phlTop) || !Number.isFinite(phlBot) || phlTop <= phlBot) {
        throw new Error(`V5 Overlap Error: invalid PHL bounds [${phlBot}, ${phlTop}].`);
    }
    if (!Number.isFinite(dsTop) || !Number.isFinite(dsBot) || dsTop <= dsBot) {
        throw new Error(`V5 Overlap Error: invalid DS bounds [${dsBot}, ${dsTop}].`);
    }
    const intersection = Math.max(0, Math.min(phlTop, dsTop) - Math.max(phlBot, dsBot));
    return intersection / (phlTop - phlBot);
}

export function isV5PhlDsAligned(
    phlSide: 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE',
    dsSide: 'DEMAND' | 'SUPPLY'
): boolean {
    return (phlSide === 'PHL_BUY_ZONE' && dsSide === 'DEMAND') ||
        (phlSide === 'PHL_SELL_ZONE' && dsSide === 'SUPPLY');
}

const VALID_V5_SOURCES = new Set<string>(['DTFX_STRICTCBC', 'PHL']);
const VALID_V5_TIMEFRAMES = new Set<string>(['1m', '3m', '5m']);
const VALID_V5_LIFECYCLE_EVENTS = new Set<string>(['CREATED', 'RETESTED', 'BROKEN', 'EVICTED', 'SUPERSEDED', 'GAP_RESET', 'LEG_ENDED', 'MITIGATED']);

export function validateV5ZoneLifecycleRecord(r: V5ZoneLifecycleRecord): void {
    if (!r || typeof r !== 'object') {
        throw new Error('V5 Lifecycle Error: record must be an object.');
    }
    if (typeof r.lifecycleId !== 'string' || r.lifecycleId.trim().length === 0 ||
        typeof r.zoneId !== 'string' || r.zoneId.trim().length === 0 ||
        typeof r.symbol !== 'string' || r.symbol.trim().length === 0) {
        throw new Error('V5 Lifecycle Error: lifecycleId, zoneId, and symbol must be non-empty trimmed strings.');
    }
    if (!VALID_V5_SOURCES.has(r.source)) {
        throw new Error(`V5 Lifecycle Error: unsupported source '${String(r.source)}'.`);
    }
    if (!VALID_V5_TIMEFRAMES.has(r.zoneTimeframe)) {
        throw new Error(`V5 Lifecycle Error: unsupported zoneTimeframe '${String(r.zoneTimeframe)}'.`);
    }
    if (!VALID_V5_LIFECYCLE_EVENTS.has(r.eventType)) {
        throw new Error(`V5 Lifecycle Error: unsupported eventType '${String(r.eventType)}'.`);
    }
    if (r.eventRole !== 'ZONE_LIFECYCLE' || r.outcomeEligible !== false) {
        throw new Error('V5 Lifecycle Error: lifecycle record must have eventRole=ZONE_LIFECYCLE and outcomeEligible=false.');
    }

    if (r.source === 'DTFX_STRICTCBC') {
        if (r.eventType === 'SUPERSEDED' || r.zoneActivity === 'SUPERSEDED') {
            throw new Error('V5 Lifecycle Error: DTFX_STRICTCBC cannot emit SUPERSEDED.');
        }
        if (r.zoneSide !== 'DEMAND' && r.zoneSide !== 'SUPPLY') {
            throw new Error(`V5 Lifecycle Error: invalid DTFX zoneSide '${String(r.zoneSide)}'.`);
        }
        if (r.eventType === 'LEG_ENDED' && (typeof r.phlLegId !== 'string' || r.phlLegId.trim().length === 0)) {
            throw new Error('V5 Lifecycle Error: DTFX LEG_ENDED requires a non-empty phlLegId.');
        }
    } else {
        if (r.eventType === 'LEG_ENDED' || r.zoneActivity === 'LEG_ENDED' ||
            r.eventType === 'MITIGATED' || r.zoneActivity === 'MITIGATED') {
            throw new Error(`V5 Lifecycle Error: PHL cannot emit '${r.eventType}'.`);
        }
        if (r.phlLegId !== null) {
            throw new Error('V5 Lifecycle Error: PHL records must have phlLegId=null.');
        }
        if (r.zoneSide !== 'PHL_BUY_ZONE' && r.zoneSide !== 'PHL_SELL_ZONE') {
            throw new Error(`V5 Lifecycle Error: invalid PHL zoneSide '${String(r.zoneSide)}'.`);
        }
    }

    const expectedZoneDir: V5Direction =
        (r.zoneSide === 'DEMAND' || r.zoneSide === 'PHL_BUY_ZONE') ? 'bull' : 'bear';
    if (r.zoneDirection !== expectedZoneDir) {
        throw new Error(`V5 Lifecycle Error: zoneSide '${r.zoneSide}' requires zoneDirection '${expectedZoneDir}', got '${String(r.zoneDirection)}'.`);
    }

    const expectedActivity: Record<V5ZoneLifecycleEvent, V5ZoneActivityState> = {
        CREATED: 'ACTIVE',
        RETESTED: 'ACTIVE',
        BROKEN: 'BROKEN',
        EVICTED: 'EVICTED',
        SUPERSEDED: 'SUPERSEDED',
        GAP_RESET: 'GAP_RESET',
        LEG_ENDED: 'LEG_ENDED',
        MITIGATED: 'MITIGATED'
    };
    if (r.zoneActivity !== expectedActivity[r.eventType]) {
        throw new Error(`V5 Lifecycle Error: eventType '${r.eventType}' requires zoneActivity '${expectedActivity[r.eventType]}', got '${String(r.zoneActivity)}'.`);
    }

    if (r.eventType === 'CREATED' || r.eventType === 'RETESTED') {
        if (r.eventDirection !== expectedZoneDir) {
            throw new Error(`V5 Lifecycle Error: ${r.zoneSide} ${r.eventType} requires eventDirection '${expectedZoneDir}'.`);
        }
    } else if (r.eventType === 'BROKEN') {
        const expectedBreakDir: V5Direction = expectedZoneDir === 'bull' ? 'bear' : 'bull';
        if (r.eventDirection !== expectedBreakDir) {
            throw new Error(`V5 Lifecycle Error: ${r.zoneSide} BROKEN requires eventDirection '${expectedBreakDir}'.`);
        }
    } else {
        if (r.eventDirection !== null) {
            throw new Error(`V5 Lifecycle Error: ${r.eventType} must have null eventDirection.`);
        }
    }

    if (r.eventType === 'SUPERSEDED') {
        if (r.source !== 'PHL' || !r.supersededByZoneId || r.supersededByZoneId.trim().length === 0 || r.supersededByZoneId === r.zoneId) {
            throw new Error('V5 Lifecycle Error: SUPERSEDED must belong to PHL and reference a distinct supersededByZoneId.');
        }
    } else if (r.supersededByZoneId !== null) {
        throw new Error('V5 Lifecycle Error: supersededByZoneId must be null unless eventType is SUPERSEDED.');
    }

    if (r.eventType === 'MITIGATED') {
        if (r.source !== 'DTFX_STRICTCBC' ||
            r.zoneActivity !== 'MITIGATED' ||
            r.eventDirection !== null ||
            r.outcomeEligible !== false ||
            r.eventRole !== 'ZONE_LIFECYCLE' ||
            r.supersededByZoneId !== null ||
            r.retestEpisodeId !== null ||
            r.confirmationBaseBarIndex <= r.createdBaseBarIndex ||
            r.confirmationTimestamp <= r.createdConfirmationTimestamp) {
            throw new Error(`V5 Lifecycle Error: invalid MITIGATED lifecycle contract on '${r.lifecycleId}'.`);
        }
    }

    if (!Number.isFinite(r.zoneTop) || !Number.isFinite(r.zoneBot) || r.zoneTop <= r.zoneBot) {
        throw new Error(`V5 Lifecycle Error: invalid zone bounds [${r.zoneBot}, ${r.zoneTop}].`);
    }
    if (!Number.isSafeInteger(r.createdSourceTimestamp) || r.createdSourceTimestamp <= 0 ||
        !Number.isSafeInteger(r.createdConfirmationTimestamp) || r.createdConfirmationTimestamp < r.createdSourceTimestamp ||
        !Number.isSafeInteger(r.confirmationTimestamp) || r.confirmationTimestamp < r.createdConfirmationTimestamp) {
        throw new Error('V5 Lifecycle Error: timestamps violate causal ordering.');
    }
    if (!Number.isSafeInteger(r.retestCount) || r.retestCount < 0) {
        throw new Error(`V5 Lifecycle Error: invalid retestCount ${r.retestCount}.`);
    }
    if (!Number.isSafeInteger(r.createdBaseBarIndex) || r.createdBaseBarIndex < 0 ||
        !Number.isSafeInteger(r.confirmationBaseBarIndex) || r.confirmationBaseBarIndex < r.createdBaseBarIndex ||
        !Number.isSafeInteger(r.createdNativeBarIndex) || r.createdNativeBarIndex < 0 ||
        !Number.isSafeInteger(r.confirmationNativeBarIndex) || r.confirmationNativeBarIndex < r.createdNativeBarIndex) {
        throw new Error('V5 Lifecycle Error: invalid base or native bar indices.');
    }
    if (r.zoneAgeBaseBars !== r.confirmationBaseBarIndex - r.createdBaseBarIndex ||
        r.zoneAgeNativeBars !== r.confirmationNativeBarIndex - r.createdNativeBarIndex) {
        throw new Error('V5 Lifecycle Error: zoneAgeBaseBars/zoneAgeNativeBars disagree with indices.');
    }
    if (r.eventType === 'RETESTED' && (!r.retestEpisodeId || r.retestCount < 1)) {
        throw new Error('V5 Lifecycle Error: RETESTED must have retestEpisodeId and retestCount >= 1.');
    }
    if (r.eventType !== 'RETESTED' && r.retestEpisodeId !== null) {
        throw new Error('V5 Lifecycle Error: retestEpisodeId must be null on non-retest events.');
    }
    if (r.atr14Valid && (r.zoneWidthAtr === null || !Number.isFinite(r.zoneWidthAtr) || r.zoneWidthAtr <= 0)) {
        throw new Error('V5 Lifecycle Error: atr14Valid=true requires finite positive zoneWidthAtr.');
    }
    if (!r.atr14Valid && r.zoneWidthAtr !== null) {
        throw new Error('V5 Lifecycle Error: atr14Valid=false requires zoneWidthAtr=null.');
    }
}

export interface V5ZoneLifecycleAccountingSummary {
    readonly dtfxCreatedCount: number;
    readonly dtfxRetestedCount: number;
    readonly dtfxBrokenCount: number;
    readonly dtfxEvictedCount: number;
    readonly dtfxGapResetCount: number;
    readonly dtfxLegEndedCount: number;
    readonly dtfxLegEndedByTimeframe: {
        readonly '1m': number;
        readonly '3m': number;
        readonly '5m': number;
    };
    readonly phlCreatedCount: number;
    readonly phlRetestedCount: number;
    readonly phlBrokenCount: number;
    readonly phlEvictedCount: number;
    readonly phlSupersededCount: number;
    readonly phlGapResetCount: number;
}

export function summarizeV5ZoneLifecycleAccounting(
    records: readonly V5ZoneLifecycleRecord[]
): V5ZoneLifecycleAccountingSummary {
    let dtfxCreatedCount = 0, dtfxRetestedCount = 0, dtfxBrokenCount = 0, dtfxEvictedCount = 0, dtfxGapResetCount = 0, dtfxLegEndedCount = 0;
    const dtfxLegEndedByTf = { '1m': 0, '3m': 0, '5m': 0 };
    let phlCreatedCount = 0, phlRetestedCount = 0, phlBrokenCount = 0, phlEvictedCount = 0, phlSupersededCount = 0, phlGapResetCount = 0;

    for (const r of records) {
        validateV5ZoneLifecycleRecord(r);
        if (r.source === 'DTFX_STRICTCBC') {
            if (r.eventType === 'CREATED') dtfxCreatedCount++;
            else if (r.eventType === 'RETESTED') dtfxRetestedCount++;
            else if (r.eventType === 'BROKEN') dtfxBrokenCount++;
            else if (r.eventType === 'EVICTED') dtfxEvictedCount++;
            else if (r.eventType === 'GAP_RESET') dtfxGapResetCount++;
            else if (r.eventType === 'LEG_ENDED') {
                dtfxLegEndedCount++;
                dtfxLegEndedByTf[r.zoneTimeframe]++;
            }
        } else if (r.source === 'PHL') {
            if (r.eventType === 'CREATED') phlCreatedCount++;
            else if (r.eventType === 'RETESTED') phlRetestedCount++;
            else if (r.eventType === 'BROKEN') phlBrokenCount++;
            else if (r.eventType === 'EVICTED') phlEvictedCount++;
            else if (r.eventType === 'SUPERSEDED') phlSupersededCount++;
            else if (r.eventType === 'GAP_RESET') phlGapResetCount++;
        } else {
            throw new Error(`V5 Lifecycle Accounting Error: unknown source '${String(r.source)}'.`);
        }
    }

    return Object.freeze({
        dtfxCreatedCount,
        dtfxRetestedCount,
        dtfxBrokenCount,
        dtfxEvictedCount,
        dtfxGapResetCount,
        dtfxLegEndedCount,
        dtfxLegEndedByTimeframe: Object.freeze({ ...dtfxLegEndedByTf }),
        phlCreatedCount,
        phlRetestedCount,
        phlBrokenCount,
        phlEvictedCount,
        phlSupersededCount,
        phlGapResetCount
    });
}

export function assertV5ZoneLifecycleManifestReconciliation(
    records: readonly V5ZoneLifecycleRecord[],
    manifestAccounting: Omit<V5ZoneLifecycleAccountingSummary, 'dtfxLegEndedByTimeframe'> & {
        readonly dtfxLegEndedByTimeframe?: V5ZoneLifecycleAccountingSummary['dtfxLegEndedByTimeframe'];
    }
): void {
    const actual = summarizeV5ZoneLifecycleAccounting(records);
    const scalarKeys = [
        'dtfxCreatedCount', 'dtfxRetestedCount', 'dtfxBrokenCount', 'dtfxEvictedCount', 'dtfxGapResetCount', 'dtfxLegEndedCount',
        'phlCreatedCount', 'phlRetestedCount', 'phlBrokenCount', 'phlEvictedCount', 'phlSupersededCount', 'phlGapResetCount'
    ] as const;
    for (const k of scalarKeys) {
        if (actual[k] !== manifestAccounting[k]) {
            throw new Error(
                `V5 Lifecycle Reconciliation Error: manifest.${k} (${manifestAccounting[k]}) !== actual CSV count (${actual[k]}).`
            );
        }
    }
    for (const tf of ['1m', '3m', '5m'] as const) {
        if (actual.dtfxLegEndedByTimeframe[tf] !== manifestAccounting.dtfxLegEndedByTimeframe?.[tf]) {
            throw new Error(
                `V5 Lifecycle Reconciliation Error: manifest.dtfxLegEndedByTimeframe['${tf}'] (${manifestAccounting.dtfxLegEndedByTimeframe?.[tf]}) !== actual (${actual.dtfxLegEndedByTimeframe[tf]}).`
            );
        }
    }
}

// =========================================================================
// Step 3A: V5 Outcome Censoring, Lifecycle Reduction & Representation Contracts
// =========================================================================

export type V5HorizonOutcomeClass =
    | 'full_target'
    | 'hard_stop'
    | 'timeout_net_gain'
    | 'timeout_net_loss'
    | 'censored';

export type V5CensorReason =
    | 'NONE'
    | 'PHL_LEG_BROKEN'
    | 'PHL_LEG_SUPERSEDED'
    | 'GAP_RESET'
    | 'EVICTED'
    | 'END_OF_STREAM';

export interface V5HorizonSnapshot {
    readonly outcome: V5HorizonOutcomeClass;
    readonly exitPrice: number | null;
    readonly netR: number | null;
    readonly resolvedBarIndex: number;
    readonly censored: boolean;
    readonly censorReason: V5CensorReason;
}

export interface V5CausalStructuralSnapshot {
    readonly phlZoneId: string;
    readonly phlRetestEpisodeId: string;
    readonly phlZoneTimeframe: V5ZoneTimeframe;
    readonly phlZoneSide: 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE';
    readonly phlDirection: V5Direction;
    readonly phlZoneTop: number;
    readonly phlZoneBot: number;
    readonly phlZoneWidthAtr: number | null;
    readonly phlRetestCount: number;
    readonly phlZoneAgeBaseBars: number;
    readonly phlZoneAgeNativeBars: number;
    readonly touchDepthNormRaw: number;
    readonly touchDepthNormClamped: number;
    readonly closeDepthNormRaw: number;
    readonly closeDepthNormClamped: number;
    readonly entryConfirmation: boolean;
    readonly entryConfirmationScore: number;
    readonly entryConfirmationTimestamp: number | null;

    // Active Demand/Supply strictly separate from historical breaks & LEG_ENDED
    readonly activeDemandCount: number;
    readonly activeSupplyCount: number;
    readonly historicalDemandBreakCount: number;
    readonly historicalSupplyBreakCount: number;
    readonly historicalDtfxLegEndedCount: number;
    readonly bestOverlapPhlToDsRatio: number;
    readonly bestOverlapDsZoneId: string | null;
    readonly bestOverlapDsTimeframe: V5ZoneTimeframe | null;
    readonly bestOverlapDsRetestCount: number | null;
    readonly alignedActiveDsCount: number;
    readonly opposedActiveDsCount: number;
    readonly alignedActiveDsTfMask: number; // bitmask: 1=1m, 2=3m, 4=5m
}

export interface V5RepresentationRow {
    // Frozen V4 Tier A baseline (35 allowlisted keys, unchanged)
    readonly tierA_observation_id: string;
    readonly tierA_atr_14: number;
    readonly tierA_exhaustion_14: number;
    readonly tierA_exhaustion_14_valid: number;
    readonly tierA_exhaustion_20: number;
    readonly tierA_exhaustion_20_valid: number;
    readonly tierA_vcs_ratio_360: number;
    readonly tierA_vcs_zscore_360: number;
    readonly tierA_vcs_regime_360: number;
    readonly tierA_vcs_valid: number;
    readonly tierA_vam_center_dist_atr: number;
    readonly tierA_vam_slope_3_atr: number;
    readonly tierA_vam_efficiency: number;
    readonly tierA_vam_adx_14: number;
    readonly tierA_vam_di_spread_14: number;
    readonly tierA_vam_rsi_14: number;
    readonly tierA_vam_trend: number;
    readonly tierA_vam_valid: number;
    readonly tierA_sma_20_dist_atr: number;
    readonly tierA_sma_50_dist_atr: number;
    readonly tierA_sma_200_dist_atr: number;
    readonly tierA_sma_20_above_50: number;
    readonly tierA_sma_50_above_200: number;
    readonly tierA_sma_valid: number;
    readonly tierA_macd_line_atr: number;
    readonly tierA_macd_signal_atr: number;
    readonly tierA_macd_hist_atr: number;
    readonly tierA_macd_valid: number;
    readonly tierA_bb_width_20: number;
    readonly tierA_bb_pctb_20: number;
    readonly tierA_bb_valid: number;
    readonly tierA_context_3m_available: number;
    readonly tierA_context_3m_status: string;
    readonly tierA_context_5m_available: number;
    readonly tierA_context_5m_status: string;

    // V5 Causal Structural Representation (strictly separate from Tier A & Tier C)
    readonly v5_event_id: string;
    readonly v5_phl_zone_id: string;
    readonly v5_phl_retest_episode_id: string;
    readonly v5_phl_timeframe: V5ZoneTimeframe;
    readonly v5_phl_zone_side: 'PHL_BUY_ZONE' | 'PHL_SELL_ZONE';
    readonly v5_phl_direction: V5Direction;
    readonly v5_phl_zone_top: number;
    readonly v5_phl_zone_bot: number;
    readonly v5_phl_zone_width_atr: number | null;
    readonly v5_phl_retest_count: number;
    readonly v5_phl_zone_age_base_bars: number;
    readonly v5_phl_zone_age_native_bars: number;
    readonly v5_touch_depth_norm_raw: number;
    readonly v5_touch_depth_norm_clamped: number;
    readonly v5_close_depth_norm_raw: number;
    readonly v5_close_depth_norm_clamped: number;
    readonly v5_entry_confirmation: number;
    readonly v5_entry_confirmation_score: number;
    readonly v5_confirmation_bar_index: number;
    readonly v5_confirmation_timestamp: number;
    readonly v5_active_demand_count: number;
    readonly v5_active_supply_count: number;
    readonly v5_historical_demand_break_count: number;
    readonly v5_historical_supply_break_count: number;
    readonly v5_historical_dtfx_leg_ended_count: number;
    readonly v5_best_overlap_phl_to_ds_ratio: number;
    readonly v5_best_overlap_ds_zone_id: string;
    readonly v5_best_overlap_ds_timeframe: string;
    readonly v5_best_overlap_ds_retest_count: number;
    readonly v5_aligned_active_ds_count: number;
    readonly v5_opposed_active_ds_count: number;
    readonly v5_aligned_active_ds_tf_mask: number;
}

export interface V5CandidateOutcomeRow extends V5RepresentationRow {
    readonly symbol: string;
    readonly timeframe: string;
    readonly event_role: 'TRADE_CANDIDATE';
    readonly outcome_eligible: true;
    readonly entry_bar_index: number;
    readonly entry_time: number;
    readonly entry_price: number;
    readonly atr_at_confirmation: number;
    readonly stop_price: number;
    readonly target_price: number;
    readonly phl_leg_terminal_bar_index: number | null;
    readonly phl_leg_terminal_reason: 'NONE' | 'PHL_LEG_BROKEN' | 'PHL_LEG_SUPERSEDED' | 'GAP_RESET';
    readonly observation_cutoff_bar_index: number;

    readonly exit_price_60: number | null;
    readonly net_r_60: number | null;
    readonly outcome_60: V5HorizonOutcomeClass;
    readonly resolved_bar_index_60: number;
    readonly censored_60: number;
    readonly censor_reason_60: V5CensorReason;

    readonly exit_price_120: number | null;
    readonly net_r_120: number | null;
    readonly outcome_120: V5HorizonOutcomeClass;
    readonly resolved_bar_index_120: number;
    readonly censored_120: number;
    readonly censor_reason_120: V5CensorReason;

    readonly exit_price_180: number | null;
    readonly net_r_180: number | null;
    readonly outcome_180: V5HorizonOutcomeClass;
    readonly resolved_bar_index_180: number;
    readonly censored_180: number;
    readonly censor_reason_180: V5CensorReason;
}

export type V5DtfxReductionStatus =
    | 'ACTIVE'
    | 'COMPLETED_BROKEN'
    | 'COMPLETED_MITIGATED'
    | 'CENSORED_LEG_ENDED'
    | 'CENSORED_GAP_RESET'
    | 'CENSORED_EVICTED'
    | 'CENSORED_END_OF_STREAM';

export interface V5DtfxZoneReductionRecord {
    readonly zoneId: string;
    readonly phlLegId: string | null;
    readonly zoneTimeframe: V5ZoneTimeframe;
    readonly zoneSide: 'DEMAND' | 'SUPPLY';
    readonly createdBaseBarIndex: number;
    readonly terminalBaseBarIndex: number | null;
    readonly terminalEventType: V5ZoneLifecycleEvent | null;
    readonly retestCountWithinLeg: number;
    readonly firstRetestBaseBarIndex: number | null;
    readonly reductionStatus: V5DtfxReductionStatus;
    readonly crossedPhlBoundary: boolean;
}

export interface V5DtfxReducerSummary {
    readonly totalZonesCreated: number;
    readonly zonesCompletedBrokenBeforeBoundary: number;
    readonly zonesCensoredByLegEnded: number;
    readonly zonesCensoredByGapReset: number;
    readonly zonesCensoredByEviction: number;
    readonly zonesCensoredByEndOfStream: number;
    readonly zonesWithRetestInteractionCount: number;
    readonly crossLegLifecycleOrOutcomeCount: number;
}

export interface V5CandidateOutcomeAccounting {
    readonly totalCandidateEvents: number;
    readonly excludedMissingNextOpen: number;
    readonly excludedUnwarmedAtr: number;
    readonly eligibleCandidateRows: number;
    readonly candidatesCompletedAllHorizons: number;
    readonly candidatesPartiallyCensored: number;
    readonly candidatesFullyCensored: number;
    readonly crossLegOutcomeCount: number;
    readonly countsByTimeframe: Readonly<Record<V5ZoneTimeframe, number>>;
}

const V5_PROHIBITED_REP_TERMS = new Set([
    ...TIER_C_V5_QUARANTINE_LIST.map(k => k.toLowerCase()),
    'entry_bar_index', 'entry_time', 'entry_price', 'exit_price',
    'stop_price', 'target_price', 'net_r', 'outcome', 'censored',
    'censor_reason', 'resolved_bar_index', 'phl_leg_terminal_bar_index', 'observation_cutoff_bar_index'
]);

export function assertV5RepresentationZeroTierCLeakage(columns: readonly string[]): void {
    for (const col of columns) {
        const lower = col.toLowerCase();
        const stripped = lower.replace(/^tiera_|^v5_/, '');
        if (V5_PROHIBITED_REP_TERMS.has(lower) ||
            V5_PROHIBITED_REP_TERMS.has(stripped) ||
            /(^|_)(entry_(bar|time|price)|exit|stop|target|net_r|outcome|censored|censor_reason|resolved_bar_index)(_|$)/.test(stripped)) {
            throw new Error(`V5 Leakage Error: prohibited Tier C column '${col}' in representation layer.`);
        }
    }
}

// =========================================================================
// Stage A: V5.1 Body-fib05 Mitigation Contract & Zero-Lookahead Summary
// =========================================================================

export const V5_1_REPRESENTATION_SCHEMA_VERSION = MLR1_V5_1_REPRESENTATION_SCHEMA_VERSION;
export const V5_1_MODEL_INPUT_SCHEMA_VERSION = MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION;
export const V5_1_LIFECYCLE_SCHEMA_VERSION = MLR1_V5_1_LIFECYCLE_SCHEMA_VERSION;
export const V5_1_ZONE_SUMMARY_SCHEMA_VERSION = MLR1_V5_1_ZONE_SUMMARY_SCHEMA_VERSION;
export const V5_1_TEACHER_VERSION = 'CHRONOS_V5_1_PHL_ENTRY_ZONES_AND_DTFX_MITIGATION_v1';
export const V5_2_TEACHER_VERSION = 'CHRONOS_V5_2_STRICTCBC_PHL_AND_DTFX_MITIGATION_v1';
export const V5_2_PHL_ENGINE = 'StrictCBC_PB' as const;
export const V5_2_LARGE_CANDLE_SPLIT = '0.40% (Synth3)' as const;
export const V5_1_MITIGATION_THRESHOLD = 0.5 as const;
export const V5_1_MITIGATION_TRIGGER_RULE = 'BODY_FIB05' as const;

export type V5MitigationStatus = 'MITIGATED' | 'UNMITIGATED';

export type V5DtfxTerminationReason =
    | 'MITIGATED'
    | 'BROKEN'
    | 'LEG_ENDED'
    | 'GAP_RESET'
    | 'EVICTED'
    | 'END_OF_STREAM';

const VALID_V51_TERMINATION_REASONS = new Set<string>([
    'MITIGATED',
    'BROKEN',
    'LEG_ENDED',
    'GAP_RESET',
    'EVICTED',
    'END_OF_STREAM'
]);

export interface V5DtfxZoneSummaryRecord {
    readonly zoneId: string;
    readonly symbol: string;
    readonly phlLegId: string | null;
    readonly zoneTimeframe: V5ZoneTimeframe;
    readonly zoneSide: 'DEMAND' | 'SUPPLY';
    readonly zoneDirection: V5Direction;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly fib05: number;
    readonly createdBaseBarIndex: number;
    readonly createdConfirmationTimestamp: number;
    readonly terminalBaseBarIndex: number;
    readonly terminalTimestamp: number;
    readonly retestCountWithinLeg: number;
    readonly mitigation_status: V5MitigationStatus;
    readonly is_mitigated: boolean;
    readonly mitigated_base_bar_index: number | null;
    readonly mitigated_timestamp: number | null;
    readonly mitigation_depth_raw: number;
    readonly mitigation_threshold: typeof V5_1_MITIGATION_THRESHOLD;
    readonly termination_reason: V5DtfxTerminationReason;
}

export interface V51CausalRepresentationMitigationFields {
    readonly v5_historical_mitigated_demand_count: number;
    readonly v5_historical_mitigated_supply_count: number;
}

export interface V51ZoneLifecycleAccountingSummary extends V5ZoneLifecycleAccountingSummary {
    readonly dtfxMitigatedCount: number;
}

export interface V51DtfxReducerSummary extends V5DtfxReducerSummary {
    readonly zonesCompletedMitigated: number;
}

/**
 * Pure body-penetration rule for 50% (fib05) mitigation:
 * - Demand: min(open, close) <= fib05
 * - Supply: max(open, close) >= fib05
 * Wick crossings without body penetration do NOT mitigate.
 */
export function evaluateV5BodyMitigation(params: {
    readonly zoneDirection: V5Direction;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly fib05: number;
    readonly open: number;
    readonly close: number;
}): { readonly mitigated: boolean; readonly bodyExtreme: number; readonly bodyDepthRaw: number } {
    const { zoneDirection, zoneTop, zoneBot, fib05, open, close } = params;
    if (zoneDirection !== 'bull' && zoneDirection !== 'bear') {
        throw new Error(`V5.1 Mitigation Error: invalid zoneDirection '${String(zoneDirection)}'.`);
    }
    if (!Number.isFinite(zoneTop) || !Number.isFinite(zoneBot) || zoneTop <= zoneBot) {
        throw new Error(`V5.1 Mitigation Error: invalid bounds [${zoneBot}, ${zoneTop}].`);
    }
    const expectedMid = (zoneTop + zoneBot) * 0.5;
    const midTol = 1e-12 * Math.max(1, Math.abs(expectedMid));
    if (!Number.isFinite(fib05) || Math.abs(fib05 - expectedMid) > midTol) {
        throw new Error(`V5.1 Mitigation Error: fib05 (${fib05}) must equal zone midpoint (${expectedMid}).`);
    }
    if (!Number.isFinite(open) || open <= 0 || !Number.isFinite(close) || close <= 0) {
        throw new Error(`V5.1 Mitigation Error: invalid candle open/close (${open}, ${close}).`);
    }
    const bodyExtreme = zoneDirection === 'bull' ? Math.min(open, close) : Math.max(open, close);
    const mitigated = zoneDirection === 'bull' ? bodyExtreme <= fib05 : bodyExtreme >= fib05;
    const bodyDepthRaw = computeV5DepthMetrics(zoneTop, zoneBot, bodyExtreme, zoneDirection).raw;
    return Object.freeze({ mitigated, bodyExtreme, bodyDepthRaw });
}

export function validateV5DtfxZoneSummaryRecord(r: V5DtfxZoneSummaryRecord): void {
    if (!r || typeof r !== 'object') throw new Error('V5.1 Summary Error: record must be an object.');
    if (typeof r.zoneId !== 'string' || r.zoneId.trim().length === 0 ||
        typeof r.symbol !== 'string' || r.symbol.trim().length === 0) {
        throw new Error('V5.1 Summary Error: empty zoneId or symbol.');
    }
    if (r.phlLegId !== null && (typeof r.phlLegId !== 'string' || r.phlLegId.trim().length === 0)) {
        throw new Error(`V5.1 Summary Error: phlLegId must be null or a non-empty string, got '${String(r.phlLegId)}'.`);
    }
    if (r.zoneTimeframe !== '1m' && r.zoneTimeframe !== '3m' && r.zoneTimeframe !== '5m') {
        throw new Error(`V5.1 Summary Error: invalid timeframe '${String(r.zoneTimeframe)}'.`);
    }
    const expDir: V5Direction = r.zoneSide === 'DEMAND' ? 'bull' : r.zoneSide === 'SUPPLY' ? 'bear' : ('' as never);
    if ((r.zoneSide !== 'DEMAND' && r.zoneSide !== 'SUPPLY') || r.zoneDirection !== expDir) {
        throw new Error(`V5.1 Summary Error: invalid zoneSide/zoneDirection (${String(r.zoneSide)}/${String(r.zoneDirection)}).`);
    }
    if (!Number.isFinite(r.zoneTop) || !Number.isFinite(r.zoneBot) || r.zoneTop <= r.zoneBot) {
        throw new Error(`V5.1 Summary Error: invalid bounds [${r.zoneBot}, ${r.zoneTop}].`);
    }
    const expectedMid = (r.zoneTop + r.zoneBot) * 0.5;
    const midTol = 1e-12 * Math.max(1, Math.abs(expectedMid));
    if (!Number.isFinite(r.fib05) || Math.abs(r.fib05 - expectedMid) > midTol) {
        throw new Error(`V5.1 Summary Error: fib05 (${r.fib05}) !== midpoint (${expectedMid}).`);
    }
    if (!Number.isSafeInteger(r.createdBaseBarIndex) || r.createdBaseBarIndex < 0 ||
        !Number.isSafeInteger(r.terminalBaseBarIndex) || r.terminalBaseBarIndex < r.createdBaseBarIndex ||
        !Number.isSafeInteger(r.createdConfirmationTimestamp) || r.createdConfirmationTimestamp <= 0 ||
        !Number.isSafeInteger(r.terminalTimestamp) || r.terminalTimestamp < r.createdConfirmationTimestamp ||
        !Number.isSafeInteger(r.retestCountWithinLeg) || r.retestCountWithinLeg < 0) {
        throw new Error('V5.1 Summary Error: invalid indices, timestamps, or retestCountWithinLeg.');
    }
    if (typeof r.termination_reason !== 'string' || !VALID_V51_TERMINATION_REASONS.has(r.termination_reason)) {
        throw new Error(`V5.1 Summary Error: invalid termination_reason '${String(r.termination_reason)}'.`);
    }
    if (r.mitigation_threshold !== V5_1_MITIGATION_THRESHOLD || !Number.isFinite(r.mitigation_depth_raw)) {
        throw new Error('V5.1 Summary Error: invalid mitigation_threshold or mitigation_depth_raw.');
    }

    if (r.mitigation_status === 'MITIGATED') {
        if (!r.is_mitigated || r.termination_reason !== 'MITIGATED' ||
            typeof r.mitigated_base_bar_index !== 'number' ||
            !Number.isSafeInteger(r.mitigated_base_bar_index) ||
            r.mitigated_base_bar_index !== r.terminalBaseBarIndex ||
            r.mitigated_base_bar_index <= r.createdBaseBarIndex ||
            typeof r.mitigated_timestamp !== 'number' ||
            !Number.isSafeInteger(r.mitigated_timestamp) ||
            r.mitigated_timestamp !== r.terminalTimestamp ||
            r.mitigated_timestamp <= r.createdConfirmationTimestamp ||
            r.mitigation_depth_raw < 0.5 - 1e-12) {
            throw new Error(`V5.1 Summary Error: invalid MITIGATED summary state on '${r.zoneId}'.`);
        }
    } else if (r.mitigation_status === 'UNMITIGATED') {
        if (r.is_mitigated || r.termination_reason === 'MITIGATED' ||
            r.mitigated_base_bar_index !== null || r.mitigated_timestamp !== null) {
            throw new Error(`V5.1 Summary Error: invalid UNMITIGATED summary state on '${r.zoneId}'.`);
        }
        if (r.mitigation_depth_raw >= V5_1_MITIGATION_THRESHOLD) {
            throw new Error(`V5.1 Summary Error: UNMITIGATED zone '${r.zoneId}' reached the mitigation threshold.`);
        }
    } else {
        throw new Error(`V5.1 Summary Error: unknown mitigation_status '${String(r.mitigation_status)}'.`);
    }
}

export function isV51Manifest(manifest: DatasetManifest): boolean {
    return manifest.representationSchemaVersion === V5_1_REPRESENTATION_SCHEMA_VERSION ||
        manifest.modelInputSchemaVersion === V5_1_MODEL_INPUT_SCHEMA_VERSION ||
        manifest.lifecycleSchemaVersion === V5_1_LIFECYCLE_SCHEMA_VERSION ||
        manifest.zoneSummarySchemaVersion === V5_1_ZONE_SUMMARY_SCHEMA_VERSION ||
        manifest.teacherVersion === V5_1_TEACHER_VERSION ||
        manifest.teacherVersion === V5_2_TEACHER_VERSION ||
        manifest.v51MitigationConfig !== undefined;
}

export function validateV51ManifestCompatibility(
    manifest: DatasetManifest,
    actualDtfxZoneSummaryRowCount: number
): void {
    if (!isV51Manifest(manifest)) {
        throw new Error('V5.1 Manifest Error: manifest is not a V5.1 artifact.');
    }
    if (manifest.datasetVersion !== V5_DATASET_VERSION ||
        manifest.representationSchemaVersion !== V5_1_REPRESENTATION_SCHEMA_VERSION ||
        manifest.modelInputSchemaVersion !== V5_1_MODEL_INPUT_SCHEMA_VERSION ||
        manifest.lifecycleSchemaVersion !== V5_1_LIFECYCLE_SCHEMA_VERSION ||
        manifest.zoneSummarySchemaVersion !== V5_1_ZONE_SUMMARY_SCHEMA_VERSION ||
        (manifest.teacherVersion !== V5_1_TEACHER_VERSION && manifest.teacherVersion !== V5_2_TEACHER_VERSION)) {
        throw new Error('V5.1 Manifest Error: incomplete or mixed V5.0/V5.1 schema or teacher versions.');
    }

    const mc = manifest.v51MitigationConfig;
    if (!mc || typeof mc !== 'object' ||
        Object.keys(mc).length !== 4 ||
        mc.mitigationThreshold !== V5_1_MITIGATION_THRESHOLD ||
        mc.triggerRule !== V5_1_MITIGATION_TRIGGER_RULE ||
        mc.rollingLegWindow !== 2 ||
        !Number.isSafeInteger(mc.dtfxZoneSummaryFileRowCount) ||
        mc.dtfxZoneSummaryFileRowCount < 0) {
        throw new Error('V5.1 Manifest Error: missing or invalid v51MitigationConfig.');
    }

    const lifeMit = manifest.zoneLifecycleAccounting?.dtfxMitigatedCount;
    const redMit = manifest.v5OutcomeAndCensoringAccounting?.dtfxReducerSummary.zonesCompletedMitigated;
    if (typeof lifeMit !== 'number' || !Number.isSafeInteger(lifeMit) || lifeMit < 0 ||
        typeof redMit !== 'number' || !Number.isSafeInteger(redMit) || redMit < 0 ||
        lifeMit !== redMit) {
        throw new Error('V5.1 Manifest Error: dtfxMitigatedCount must exist and equal zonesCompletedMitigated.');
    }

    if (!Number.isSafeInteger(actualDtfxZoneSummaryRowCount) ||
        actualDtfxZoneSummaryRowCount < 0 ||
        mc.dtfxZoneSummaryFileRowCount !== actualDtfxZoneSummaryRowCount) {
        throw new Error(
            `V5.1 Manifest Error: dtfxZoneSummaryFileRowCount (${mc.dtfxZoneSummaryFileRowCount}) !== actual (${actualDtfxZoneSummaryRowCount}).`
        );
    }

    if (manifest.v5PipelineSettings !== undefined) {
        const ps = manifest.v5PipelineSettings;
        if (!ps || typeof ps !== 'object') {
            throw new Error('V5.1 Manifest Error: invalid v5PipelineSettings.');
        }
        const psKeys = Object.keys(ps);
        const hasWarmupCount = Object.prototype.hasOwnProperty.call(ps, 'warmupCandleCount');
        const hasWarmupMode = Object.prototype.hasOwnProperty.call(ps, 'warmupMode');
        if (hasWarmupCount !== hasWarmupMode) {
            throw new Error('V5.1 Manifest Error: warmupCandleCount and warmupMode must both be present or both absent.');
        }
        const isV52 = manifest.teacherVersion === V5_2_TEACHER_VERSION;
        const expectedPsKeys = [
            'requireContiguous',
            'include3m5mMtf',
            ...(isV52 ? ['phlEngine', 'largeCandleSplit'] : []),
            ...(hasWarmupCount ? ['warmupCandleCount', 'warmupMode'] : [])
        ];
        if (psKeys.length !== expectedPsKeys.length || expectedPsKeys.some(k => !Object.prototype.hasOwnProperty.call(ps, k))) {
            throw new Error('V5.1 Manifest Error: invalid v5PipelineSettings keys.');
        }
        if (typeof ps.requireContiguous !== 'boolean' || typeof ps.include3m5mMtf !== 'boolean') {
            throw new Error('V5.1 Manifest Error: v5PipelineSettings fields must be booleans.');
        }
        if (isV52 && (ps.phlEngine !== V5_2_PHL_ENGINE || ps.largeCandleSplit !== V5_2_LARGE_CANDLE_SPLIT)) {
            throw new Error('V5.2 Manifest Error: phlEngine must be StrictCBC_PB and largeCandleSplit must be 0.40% (Synth3).');
        }
        if (hasWarmupCount) {
            const wc = ps.warmupCandleCount;
            const wm = ps.warmupMode;
            if (typeof wc !== 'number' || !Number.isSafeInteger(wc) || wc < 0) {
                throw new Error(`V5.1 Manifest Error: invalid warmupCandleCount '${String(wc)}'.`);
            }
            if ((wc === 0 && wm !== 'NONE') || (wc > 0 && wm !== 'FEATURE_MTF_ONLY')) {
                throw new Error(`V5.1 Manifest Error: warmupMode '${String(wm)}' disagrees with warmupCandleCount=${wc}.`);
            }
        }
    }
}

export const V5_1_DTFX_ZONE_SUMMARY_COLUMNS: readonly (keyof V5DtfxZoneSummaryRecord)[] = Object.freeze([
    'zoneId',
    'symbol',
    'phlLegId',
    'zoneTimeframe',
    'zoneSide',
    'zoneDirection',
    'zoneTop',
    'zoneBot',
    'fib05',
    'createdBaseBarIndex',
    'createdConfirmationTimestamp',
    'terminalBaseBarIndex',
    'terminalTimestamp',
    'retestCountWithinLeg',
    'mitigation_status',
    'is_mitigated',
    'mitigated_base_bar_index',
    'mitigated_timestamp',
    'mitigation_depth_raw',
    'mitigation_threshold',
    'termination_reason'
]);

const TERMINAL_V51_LIFECYCLE_EVENTS = new Set<V5ZoneLifecycleEvent>([
    'BROKEN',
    'LEG_ENDED',
    'MITIGATED',
    'EVICTED',
    'GAP_RESET',
    'SUPERSEDED'
]);

function parseStrictCrlfCsv(csv: string): string[][] {
    if (typeof csv !== 'string' || csv.length === 0) {
        throw new Error('V5.1 CSV Error: empty CSV input.');
    }
    // Reject bare \n or bare \r outside CRLF pairs
    for (let k = 0; k < csv.length; k++) {
        const ch = csv.charCodeAt(k);
        if (ch === 10 && (k === 0 || csv.charCodeAt(k - 1) !== 13)) {
            throw new Error(`V5.1 CSV Error: bare LF without CR at offset ${k}.`);
        }
        if (ch === 13 && (k + 1 >= csv.length || csv.charCodeAt(k + 1) !== 10)) {
            throw new Error(`V5.1 CSV Error: bare CR without LF at offset ${k}.`);
        }
    }
    // Strip at most ONE trailing CRLF (double trailing CRLF remains an invalid blank row)
    const content = csv.endsWith('\r\n') ? csv.slice(0, -2) : csv;
    if (content.length === 0) {
        throw new Error('V5.1 CSV Error: missing CSV header.');
    }

    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;
    let fieldStart = true;

    for (let i = 0; i < content.length; i++) {
        const ch = content[i];
        if (inQuotes) {
            if (ch === '"') {
                if (i + 1 < content.length && content[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                    // After closing quote, next char must be ',', '\r', or EOF
                    if (i + 1 < content.length && content[i + 1] !== ',' && content[i + 1] !== '\r') {
                        throw new Error(`V5.1 CSV Error: unexpected character '${content[i + 1]}' after closing quote.`);
                    }
                }
            } else {
                field += ch;
            }
        } else {
            if (ch === '"') {
                if (!fieldStart) {
                    throw new Error('V5.1 CSV Error: unescaped quote inside unquoted field.');
                }
                inQuotes = true;
                fieldStart = false;
            } else if (ch === ',') {
                row.push(field);
                field = '';
                fieldStart = true;
            } else if (ch === '\r' && content[i + 1] === '\n') {
                row.push(field);
                rows.push(row);
                row = [];
                field = '';
                fieldStart = true;
                i++; // skip \n
            } else {
                field += ch;
                fieldStart = false;
            }
        }
    }

    if (inQuotes) {
        throw new Error('V5.1 CSV Error: unterminated quoted field.');
    }
    row.push(field);
    rows.push(row);
    return rows;
}

export function summarizeV51ZoneLifecycleAccounting(
    records: readonly V5ZoneLifecycleRecord[]
): V51ZoneLifecycleAccountingSummary {
    const nonMitigated: V5ZoneLifecycleRecord[] = [];
    let dtfxMitigatedCount = 0;

    const seenCreated = new Set<string>();
    const terminatedZones = new Map<string, V5ZoneLifecycleEvent>();
    const lastBarByZone = new Map<string, number>();

    for (const r of records) {
        validateV5ZoneLifecycleRecord(r);

        const priorTerminal = terminatedZones.get(r.zoneId);
        if (priorTerminal !== undefined) {
            throw new Error(
                `V5.1 Lifecycle Sequence Error: '${r.eventType}' emitted for '${r.zoneId}' after terminal '${priorTerminal}'.`
            );
        }

        if (r.eventType === 'CREATED') {
            if (seenCreated.has(r.zoneId)) {
                throw new Error(`V5.1 Lifecycle Sequence Error: duplicate CREATED for '${r.zoneId}'.`);
            }
            seenCreated.add(r.zoneId);
            lastBarByZone.set(r.zoneId, r.confirmationBaseBarIndex);
        } else {
            if (!seenCreated.has(r.zoneId)) {
                throw new Error(
                    `V5.1 Lifecycle Sequence Error: '${r.eventType}' emitted before CREATED for '${r.zoneId}'.`
                );
            }
            const prevBar = lastBarByZone.get(r.zoneId)!;
            if (r.confirmationBaseBarIndex < prevBar) {
                throw new Error(
                    `V5.1 Lifecycle Sequence Error: '${r.eventType}' bar (${r.confirmationBaseBarIndex}) precedes prior bar (${prevBar}) on '${r.zoneId}'.`
                );
            }
            lastBarByZone.set(r.zoneId, r.confirmationBaseBarIndex);
            if (TERMINAL_V51_LIFECYCLE_EVENTS.has(r.eventType)) {
                terminatedZones.set(r.zoneId, r.eventType);
            }
        }

        if (r.eventType === 'MITIGATED') {
            dtfxMitigatedCount++;
        } else {
            nonMitigated.push(r);
        }
    }
    const base = summarizeV5ZoneLifecycleAccounting(nonMitigated);
    return Object.freeze({
        ...base,
        dtfxMitigatedCount
    });
}

export function countV51DtfxZoneSummaryCsvRows(summaryCsv: string): number {
    if (typeof summaryCsv !== 'string' || summaryCsv.length === 0) {
        throw new Error('V5.1 Summary CSV Error: missing or empty V5_DtfxZoneSummary.csv.');
    }
    const rows = parseStrictCrlfCsv(summaryCsv);
    const hdr = rows[0] ?? [];
    if (hdr.length !== V5_1_DTFX_ZONE_SUMMARY_COLUMNS.length ||
        hdr.some((c, idx) => c !== V5_1_DTFX_ZONE_SUMMARY_COLUMNS[idx])) {
        throw new Error('V5.1 Summary CSV Error: header does not match V5_1_DTFX_ZONE_SUMMARY_COLUMNS.');
    }
    for (let i = 1; i < rows.length; i++) {
        if (rows[i].length !== V5_1_DTFX_ZONE_SUMMARY_COLUMNS.length) {
            throw new Error(`V5.1 Summary CSV Error: malformed row ${i} column count.`);
        }
    }
    return rows.length - 1;
}

export function validateV51ManifestCompatibilityFromCsv(
    manifest: DatasetManifest,
    summaryCsv: string
): void {
    const actualDataRowCount = countV51DtfxZoneSummaryCsvRows(summaryCsv);
    validateV51ManifestCompatibility(manifest, actualDataRowCount);
}

const V5_1_PROHIBITED_REP_TERMS = new Set(TIER_C_V5_1_QUARANTINE_LIST.map(k => k.toLowerCase()));

export function assertV51RepresentationZeroTierCLeakage(columns: readonly string[]): void {
    assertV5RepresentationZeroTierCLeakage(columns);
    for (const col of columns) {
        const lower = col.toLowerCase();
        const stripped = lower.replace(/^tiera_|^v5_/, '');
        if (V5_1_PROHIBITED_REP_TERMS.has(lower) || V5_1_PROHIBITED_REP_TERMS.has(stripped)) {
            throw new Error(`V5.1 Leakage Error: post-lifecycle field '${col}' is prohibited in representation layer.`);
        }
    }
}

export interface V51ZoneLifecycleRecord extends V5ZoneLifecycleRecord {
    readonly mitigationStatus: V5MitigationStatus;
    readonly isMitigated: boolean;
    readonly mitigatedBaseBarIndex: number | null;
    readonly mitigatedTimestamp: number | null;
    readonly mitigationDepthRaw: number | null;
    readonly bodyMitigationPrice: number | null;
    readonly mitigationThreshold: typeof V5_1_MITIGATION_THRESHOLD;
}

/**
 * Note on UNMITIGATED summary depth sentinel:
 * When an UNMITIGATED zone terminates before any eligible post-creation surviving candle
 * has been observed, V5.1 summary records emit 0.0 as the explicit sentinel for zero
 * observed post-creation body penetration.
 */
export function validateV51LifecycleRecord(r: V51ZoneLifecycleRecord): void {
    validateV5ZoneLifecycleRecord(r);
    if (r.mitigationThreshold !== V5_1_MITIGATION_THRESHOLD) {
        throw new Error(`V5.1 Lifecycle Error: invalid mitigationThreshold ${String(r.mitigationThreshold)}.`);
    }
    if (r.eventType === 'MITIGATED') {
        if (r.source !== 'DTFX_STRICTCBC' ||
            r.zoneActivity !== 'MITIGATED' ||
            r.eventDirection !== null ||
            r.outcomeEligible !== false ||
            r.mitigationStatus !== 'MITIGATED' ||
            r.isMitigated !== true ||
            r.mitigatedBaseBarIndex === null ||
            !Number.isSafeInteger(r.mitigatedBaseBarIndex) ||
            r.mitigatedBaseBarIndex < 0 ||
            r.mitigatedBaseBarIndex !== r.confirmationBaseBarIndex ||
            r.mitigatedTimestamp === null ||
            !Number.isSafeInteger(r.mitigatedTimestamp) ||
            r.mitigatedTimestamp <= 0 ||
            r.mitigatedTimestamp !== r.confirmationTimestamp ||
            r.mitigationDepthRaw === null ||
            !Number.isFinite(r.mitigationDepthRaw) ||
            r.mitigationDepthRaw < V5_1_MITIGATION_THRESHOLD - 1e-12 ||
            r.bodyMitigationPrice === null ||
            !Number.isFinite(r.bodyMitigationPrice) ||
            r.bodyMitigationPrice <= 0) {
            throw new Error(`V5.1 Lifecycle Error: invalid MITIGATED fields on '${r.lifecycleId}'.`);
        }
    } else {
        if (r.mitigationStatus !== 'UNMITIGATED' ||
            r.isMitigated !== false ||
            r.mitigatedBaseBarIndex !== null ||
            r.mitigatedTimestamp !== null ||
            r.mitigationDepthRaw !== null ||
            r.bodyMitigationPrice !== null) {
            throw new Error(`V5.1 Lifecycle Error: non-MITIGATED event '${r.lifecycleId}' must keep mitigation fields UNMITIGATED/null.`);
        }
    }
}

export function toV51LifecycleRecord(
    rec: V5ZoneLifecycleRecord & {
        readonly bodyMitigationPrice?: number | null;
        readonly bodyMitigationDepthRaw?: number | null;
    }
): V51ZoneLifecycleRecord {
    const baseRecord: V5ZoneLifecycleRecord = Object.freeze({
        lifecycleId: rec.lifecycleId,
        zoneId: rec.zoneId,
        symbol: rec.symbol,
        source: rec.source,
        zoneTimeframe: rec.zoneTimeframe,
        zoneSide: rec.zoneSide,
        zoneDirection: rec.zoneDirection,
        eventType: rec.eventType,
        eventDirection: rec.eventDirection,
        zoneActivity: rec.zoneActivity,
        eventRole: rec.eventRole,
        outcomeEligible: rec.outcomeEligible,
        retestCount: rec.retestCount,
        retestEpisodeId: rec.retestEpisodeId,
        zoneTop: rec.zoneTop,
        zoneBot: rec.zoneBot,
        createdSourceTimestamp: rec.createdSourceTimestamp,
        createdConfirmationTimestamp: rec.createdConfirmationTimestamp,
        confirmationTimestamp: rec.confirmationTimestamp,
        createdBaseBarIndex: rec.createdBaseBarIndex,
        confirmationBaseBarIndex: rec.confirmationBaseBarIndex,
        createdNativeBarIndex: rec.createdNativeBarIndex,
        confirmationNativeBarIndex: rec.confirmationNativeBarIndex,
        zoneAgeBaseBars: rec.zoneAgeBaseBars,
        zoneAgeNativeBars: rec.zoneAgeNativeBars,
        touchDepthNormRaw: rec.touchDepthNormRaw,
        touchDepthNormClamped: rec.touchDepthNormClamped,
        closeDepthNormRaw: rec.closeDepthNormRaw,
        closeDepthNormClamped: rec.closeDepthNormClamped,
        atr14Valid: rec.atr14Valid,
        zoneWidthAtr: rec.zoneWidthAtr,
        supersededByZoneId: rec.supersededByZoneId,
        phlLegId: rec.phlLegId
    });
    validateV5ZoneLifecycleRecord(baseRecord);

    const isMit = baseRecord.eventType === 'MITIGATED';
    const out: V51ZoneLifecycleRecord = Object.freeze({
        ...baseRecord,
        mitigationStatus: isMit ? 'MITIGATED' : 'UNMITIGATED',
        isMitigated: isMit,
        mitigatedBaseBarIndex: isMit ? baseRecord.confirmationBaseBarIndex : null,
        mitigatedTimestamp: isMit ? baseRecord.confirmationTimestamp : null,
        mitigationDepthRaw: isMit ? (rec.bodyMitigationDepthRaw ?? null) : null,
        bodyMitigationPrice: isMit ? (rec.bodyMitigationPrice ?? null) : null,
        mitigationThreshold: V5_1_MITIGATION_THRESHOLD
    });
    validateV51LifecycleRecord(out);
    return out;
}

export interface V51RepresentationRow extends V5RepresentationRow {
    readonly v5_historical_mitigated_demand_count: number;
    readonly v5_historical_mitigated_supply_count: number;
}

export interface V51CandidateOutcomeRow extends V5CandidateOutcomeRow {
    readonly v5_historical_mitigated_demand_count: number;
    readonly v5_historical_mitigated_supply_count: number;
}

/**
 * O(number of zones) transactional stateful sequence validator + incremental lifecycle counter
 * for streaming exports (enforces CREATED-first, monotonic bar/timestamp ordering, post-terminal
 * rejection, and atomic rollback on any validation/sequence/overflow error).
 */
export class V51IncrementalLifecycleAccumulator {
    private readonly seenCreated = new Set<string>();
    private readonly terminatedZones = new Map<string, V5ZoneLifecycleEvent>();
    private readonly lastBarByZone = new Map<string, number>();
    private readonly lastTimestampByZone = new Map<string, number>();
    private readonly seenRetestEpisodeIds = new Set<string>();
    private totalCount = 0;

    private dtfxCreatedCount = 0;
    private dtfxRetestedCount = 0;
    private dtfxBrokenCount = 0;
    private dtfxEvictedCount = 0;
    private dtfxGapResetCount = 0;
    private dtfxLegEndedCount = 0;
    private dtfxMitigatedCount = 0;
    private readonly dtfxLegEndedByTf: Record<V5ZoneTimeframe, number> = { '1m': 0, '3m': 0, '5m': 0 };

    private phlCreatedCount = 0;
    private phlRetestedCount = 0;
    private phlBrokenCount = 0;
    private phlEvictedCount = 0;
    private phlSupersededCount = 0;
    private phlGapResetCount = 0;

    private safeInc(current: number, label: string): number {
        const next = current + 1;
        if (!Number.isSafeInteger(next)) {
            throw new Error(`V5.1 Lifecycle Accumulator Error: safe integer overflow on '${label}'.`);
        }
        return next;
    }

    public push(r: V51ZoneLifecycleRecord): void {
        validateV51LifecycleRecord(r);
        if (r.eventType === 'RETESTED' &&
            (typeof r.retestEpisodeId !== 'string' || r.retestEpisodeId.trim().length === 0)) {
            throw new Error(`V5.1 Lifecycle Sequence Error: RETESTED '${r.lifecycleId}' requires non-empty retestEpisodeId.`);
        }

        if (r.retestEpisodeId !== null && this.seenRetestEpisodeIds.has(r.retestEpisodeId)) {
            throw new Error(`V5.1 Lifecycle Sequence Error: duplicate retestEpisodeId '${r.retestEpisodeId}'.`);
        }

        const priorTerminal = this.terminatedZones.get(r.zoneId);
        if (priorTerminal !== undefined) {
            throw new Error(
                `V5.1 Lifecycle Sequence Error: '${r.eventType}' emitted for '${r.zoneId}' after terminal '${priorTerminal}'.`
            );
        }

        const isCreated = r.eventType === 'CREATED';
        if (isCreated) {
            if (this.seenCreated.has(r.zoneId)) {
                throw new Error(`V5.1 Lifecycle Sequence Error: duplicate CREATED for '${r.zoneId}'.`);
            }
        } else {
            if (!this.seenCreated.has(r.zoneId)) {
                throw new Error(
                    `V5.1 Lifecycle Sequence Error: '${r.eventType}' emitted before CREATED for '${r.zoneId}'.`
                );
            }
            const prevBar = this.lastBarByZone.get(r.zoneId)!;
            const prevTs = this.lastTimestampByZone.get(r.zoneId)!;
            if (r.confirmationBaseBarIndex < prevBar) {
                throw new Error(
                    `V5.1 Lifecycle Sequence Error: '${r.eventType}' bar (${r.confirmationBaseBarIndex}) precedes prior bar (${prevBar}) on '${r.zoneId}'.`
                );
            }
            if (r.confirmationTimestamp < prevTs ||
                (r.confirmationTimestamp === prevTs && r.confirmationBaseBarIndex !== prevBar) ||
                (r.confirmationBaseBarIndex === prevBar && r.confirmationTimestamp !== prevTs)) {
                throw new Error(
                    `V5.1 Lifecycle Sequence Error: invalid timestamp/bar progression (${r.confirmationTimestamp}@${r.confirmationBaseBarIndex} vs ${prevTs}@${prevBar}) on '${r.zoneId}'.`
                );
            }
        }

        const nextTotal = this.safeInc(this.totalCount, 'totalCount');
        let counterName:
            | 'dtfxCreated'
            | 'dtfxRetested'
            | 'dtfxBroken'
            | 'dtfxEvicted'
            | 'dtfxGapReset'
            | 'dtfxLegEnded'
            | 'dtfxMitigated'
            | 'phlCreated'
            | 'phlRetested'
            | 'phlBroken'
            | 'phlEvicted'
            | 'phlSuperseded'
            | 'phlGapReset';
        let nextCounterVal = 0;
        let nextTfLegEndedVal = 0;

        if (r.source === 'DTFX_STRICTCBC') {
            if (r.eventType === 'CREATED') {
                counterName = 'dtfxCreated';
                nextCounterVal = this.safeInc(this.dtfxCreatedCount, counterName);
            } else if (r.eventType === 'RETESTED') {
                counterName = 'dtfxRetested';
                nextCounterVal = this.safeInc(this.dtfxRetestedCount, counterName);
            } else if (r.eventType === 'BROKEN') {
                counterName = 'dtfxBroken';
                nextCounterVal = this.safeInc(this.dtfxBrokenCount, counterName);
            } else if (r.eventType === 'EVICTED') {
                counterName = 'dtfxEvicted';
                nextCounterVal = this.safeInc(this.dtfxEvictedCount, counterName);
            } else if (r.eventType === 'GAP_RESET') {
                counterName = 'dtfxGapReset';
                nextCounterVal = this.safeInc(this.dtfxGapResetCount, counterName);
            } else if (r.eventType === 'LEG_ENDED') {
                counterName = 'dtfxLegEnded';
                nextCounterVal = this.safeInc(this.dtfxLegEndedCount, counterName);
                nextTfLegEndedVal = this.safeInc(this.dtfxLegEndedByTf[r.zoneTimeframe], `dtfxLegEndedByTf.${r.zoneTimeframe}`);
            } else if (r.eventType === 'MITIGATED') {
                counterName = 'dtfxMitigated';
                nextCounterVal = this.safeInc(this.dtfxMitigatedCount, counterName);
            } else {
                throw new Error(`V5.1 Lifecycle Accumulator Error: unsupported DTFX eventType '${String(r.eventType)}'.`);
            }
        } else if (r.source === 'PHL') {
            if (r.eventType === 'CREATED') {
                counterName = 'phlCreated';
                nextCounterVal = this.safeInc(this.phlCreatedCount, counterName);
            } else if (r.eventType === 'RETESTED') {
                counterName = 'phlRetested';
                nextCounterVal = this.safeInc(this.phlRetestedCount, counterName);
            } else if (r.eventType === 'BROKEN') {
                counterName = 'phlBroken';
                nextCounterVal = this.safeInc(this.phlBrokenCount, counterName);
            } else if (r.eventType === 'EVICTED') {
                counterName = 'phlEvicted';
                nextCounterVal = this.safeInc(this.phlEvictedCount, counterName);
            } else if (r.eventType === 'SUPERSEDED') {
                counterName = 'phlSuperseded';
                nextCounterVal = this.safeInc(this.phlSupersededCount, counterName);
            } else if (r.eventType === 'GAP_RESET') {
                counterName = 'phlGapReset';
                nextCounterVal = this.safeInc(this.phlGapResetCount, counterName);
            } else {
                throw new Error(`V5.1 Lifecycle Accumulator Error: unsupported PHL eventType '${String(r.eventType)}'.`);
            }
        } else {
            throw new Error(`V5.1 Lifecycle Accumulator Error: unsupported source '${String(r.source)}'.`);
        }

        // Transactional commit after all validation, sequence, and overflow checks pass
        if (isCreated) {
            this.seenCreated.add(r.zoneId);
        } else if (TERMINAL_V51_LIFECYCLE_EVENTS.has(r.eventType)) {
            this.terminatedZones.set(r.zoneId, r.eventType);
        }
        if (r.retestEpisodeId !== null) {
            this.seenRetestEpisodeIds.add(r.retestEpisodeId);
        }
        this.lastBarByZone.set(r.zoneId, r.confirmationBaseBarIndex);
        this.lastTimestampByZone.set(r.zoneId, r.confirmationTimestamp);
        this.totalCount = nextTotal;

        switch (counterName) {
            case 'dtfxCreated': this.dtfxCreatedCount = nextCounterVal; break;
            case 'dtfxRetested': this.dtfxRetestedCount = nextCounterVal; break;
            case 'dtfxBroken': this.dtfxBrokenCount = nextCounterVal; break;
            case 'dtfxEvicted': this.dtfxEvictedCount = nextCounterVal; break;
            case 'dtfxGapReset': this.dtfxGapResetCount = nextCounterVal; break;
            case 'dtfxLegEnded':
                this.dtfxLegEndedCount = nextCounterVal;
                this.dtfxLegEndedByTf[r.zoneTimeframe] = nextTfLegEndedVal;
                break;
            case 'dtfxMitigated': this.dtfxMitigatedCount = nextCounterVal; break;
            case 'phlCreated': this.phlCreatedCount = nextCounterVal; break;
            case 'phlRetested': this.phlRetestedCount = nextCounterVal; break;
            case 'phlBroken': this.phlBrokenCount = nextCounterVal; break;
            case 'phlEvicted': this.phlEvictedCount = nextCounterVal; break;
            case 'phlSuperseded': this.phlSupersededCount = nextCounterVal; break;
            case 'phlGapReset': this.phlGapResetCount = nextCounterVal; break;
        }
    }

    public getCount(): number {
        return this.totalCount;
    }

    public getSummary(): V51ZoneLifecycleAccountingSummary {
        return Object.freeze({
            dtfxCreatedCount: this.dtfxCreatedCount,
            dtfxRetestedCount: this.dtfxRetestedCount,
            dtfxBrokenCount: this.dtfxBrokenCount,
            dtfxMitigatedCount: this.dtfxMitigatedCount,
            dtfxEvictedCount: this.dtfxEvictedCount,
            dtfxGapResetCount: this.dtfxGapResetCount,
            dtfxLegEndedCount: this.dtfxLegEndedCount,
            dtfxLegEndedByTimeframe: Object.freeze({
                '1m': this.dtfxLegEndedByTf['1m'],
                '3m': this.dtfxLegEndedByTf['3m'],
                '5m': this.dtfxLegEndedByTf['5m']
            }),
            phlCreatedCount: this.phlCreatedCount,
            phlRetestedCount: this.phlRetestedCount,
            phlBrokenCount: this.phlBrokenCount,
            phlEvictedCount: this.phlEvictedCount,
            phlSupersededCount: this.phlSupersededCount,
            phlGapResetCount: this.phlGapResetCount
        });
    }
}
