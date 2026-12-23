import { ML1_CONFIG_D, ML1_CONFIG_D_3M, ML1_CONFIG_D_5M } from '../ML1FeatureConfigs';
import { createInitialML1FeatureStateV6, stepML1FeaturesV6, validateML1ConfigV6 } from '../ML1FeatureEngine';
import type { ML1Candle, ML1FeatureStateV6, ML1Observation, ValidatedML1FeatureConfigV6 } from '../ML1FeatureTypes';
import { validateV4MTFConfig, type ValidatedV4MTFGlobalConfig } from '../mtf/MTFConfig';
import { createInitialV4MTFState, validateV4MTFState } from '../mtf/MTFState';
import { stepV4MTFCombined } from '../mtf/MTFFeatureEngine';
import { alignV4MTFContext } from '../mtf/MTFAligner';
import type { V4HTFIncompleteDiagnostic, V4MTFState, V4MTFTimeframeContext } from '../mtf/MTFTypes';
import {
    createInitialBackboneStats,
    extractDataQuality,
    generateObservationId,
    processSourceObservation,
    validateCandleOhlcv,
    type BackboneStats,
    type RawSourceTimestampBounds
} from '../dataset/ObservationBackbone';
import type { DataQualityStatus } from '../dataset/DatasetTypes';
import type { IntegrityPolicy } from '../dataset/DatasetConfig';
import {
    classifyV5PHLDiscontinuity,
    createDefaultV5PHLMultiConfigs,
    createInitialV5PHLMultiState,
    getV5PHLActiveZoneViews,
    stepPHLV5Multi,
    V5_PHL_TIMEFRAMES,
    type PHLV4Config,
    type V5PHLLifecycleEvent,
    type V5PHLMultiLegContext,
    type V5PHLMultiState
} from '../teachers/ProtectedHighsLowsTeacher';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCMultiState,
    getV5DTFXActiveZoneViews,
    stepDTFXStrictCBCV5Multi,
    V5_DTFX_STRICTCBC_TIMEFRAMES,
    type DTFXStrictCBCConfig,
    type V5DTFXActiveZoneView,
    type V5DTFXLifecycleEvent,
    type V5DTFXStrictCBCMultiState
} from '../teachers/DTFXStrictCBCTeacher';
import {
    assertV5RepresentationZeroTierCLeakage,
    computeV5PhlDsOverlapRatio,
    evaluateV5BodyMitigation,
    isV5PhlDsAligned,
    toV51LifecycleRecord,
    V51IncrementalLifecycleAccumulator,
    validateV5DtfxZoneSummaryRecord,
    validateV5ZoneLifecycleRecord,
    V5_1_MITIGATION_THRESHOLD,
    V5_DATASET_VERSION,
    V5_MAX_HORIZON_BARS,
    V5_STOP_ATR_MULT,
    V5_TARGET_R_MULT,
    V5_TRADE_COST_R,
    type V51CandidateOutcomeRow,
    type V51DtfxReducerSummary,
    type V51ZoneLifecycleAccountingSummary,
    type V51ZoneLifecycleRecord,
    type V5CandidateOutcomeAccounting,
    type V5CandidateOutcomeRow,
    type V5CausalStructuralSnapshot,
    type V5CensorReason,
    type V5DtfxReducerSummary,
    type V5DtfxZoneReductionRecord,
    type V5DtfxZoneSummaryRecord,
    type V5HorizonOutcomeClass,
    type V5HorizonSnapshot,
    type V5PhlRetestCandidateRecord,
    type V5TierAConfirmationBaseline,
    type V5ZoneLifecycleRecord,
    type V5ZoneTimeframe
} from './V5OutcomeContracts';

export const V5_3M5M_MTF_VERSION = 'M5_3M5M_v1';

const V5_DTFX_LIFECYCLE_PHASE_RANK: Readonly<Record<string, number>> = Object.freeze({
    LEG_ENDED: 0,
    BROKEN: 1,
    GAP_RESET: 1,
    CREATED: 2,
    RETESTED: 3,
    MITIGATED: 4,
    EVICTED: 5
});

function compareV5DtfxLifecycleEvents(a: V5DTFXLifecycleEvent, b: V5DTFXLifecycleEvent): number {
    return a.confirmationBaseBarIndex - b.confirmationBaseBarIndex ||
        a.zoneTimeframe.localeCompare(b.zoneTimeframe) ||
        (V5_DTFX_LIFECYCLE_PHASE_RANK[a.eventType] ?? 9) -
        (V5_DTFX_LIFECYCLE_PHASE_RANK[b.eventType] ?? 9) ||
        a.lifecycleId.localeCompare(b.lifecycleId);
}

// =========================================================================
// 1. DTFX Zone Lifecycle Reducer (LEG_ENDED is censored, never BROKEN)
// =========================================================================
export class V5DtfxZoneLifecycleReducer {
    private readonly records = new Map<string, V5DtfxZoneReductionRecord>();
    private readonly activeZoneIds = new Set<string>();
    private readonly lastEventBarByZoneId = new Map<string, number>();
    private readonly zoneMetaSnapshotById = new Map<string, {
        readonly symbol: string;
        readonly zoneDirection: 'bull' | 'bear';
        readonly zoneTop: number;
        readonly zoneBot: number;
        readonly fib05: number;
        readonly createdConfirmationTimestamp: number;
        readonly lastTimestamp: number;
        readonly lastSurvivingBodyDepthRaw: number | null;
        readonly lastSurvivingBarIndex: number;
        readonly mitigatedBar: number | null;
        readonly mitigatedTimestamp: number | null;
        readonly finalBodyDepthRaw: number | null;
    }>();
    private readonly undrainedTerminatedIds: string[] = [];
    private eosFinalized = false;

    public recordSurvivingBarBodyDepth(zoneId: string, bodyDepthRaw: number, barIndex: number, timestamp: number): void {
        const snap = this.zoneMetaSnapshotById.get(zoneId);
        if (!snap || !this.activeZoneIds.has(zoneId)) {
            throw new Error(`V5.1 Reducer Error: cannot record surviving body depth for inactive/unknown zone '${zoneId}'.`);
        }
        if (!Number.isSafeInteger(barIndex) || barIndex <= snap.lastSurvivingBarIndex) {
            throw new Error(`V5.1 Reducer Error: non-advancing surviving barIndex (${barIndex} <= ${snap.lastSurvivingBarIndex}) on '${zoneId}'.`);
        }
        const lastEvBar = this.lastEventBarByZoneId.get(zoneId);
        if (!Number.isSafeInteger(timestamp) || timestamp < snap.lastTimestamp ||
            (timestamp === snap.lastTimestamp && barIndex !== lastEvBar) ||
            (barIndex === lastEvBar && timestamp !== snap.lastTimestamp)) {
            throw new Error(
                `V5.1 Reducer Error: invalid timestamp/bar ordering (${timestamp}@${barIndex} vs ${snap.lastTimestamp}@${String(lastEvBar)}) on '${zoneId}'.`
            );
        }
        if (!Number.isFinite(bodyDepthRaw) || bodyDepthRaw >= V5_1_MITIGATION_THRESHOLD) {
            throw new Error(`V5.1 Reducer Error: surviving zone '${zoneId}' bodyDepthRaw (${bodyDepthRaw}) >= 0.5.`);
        }
        this.zoneMetaSnapshotById.set(zoneId, {
            ...snap,
            lastSurvivingBodyDepthRaw: bodyDepthRaw,
            lastSurvivingBarIndex: barIndex,
            lastTimestamp: timestamp
        });
    }

    public applyEvents(
        dtfxEvents: readonly V5ZoneLifecycleRecord[],
        activeLegByTf: Readonly<Record<V5ZoneTimeframe, string | null>>
    ): void {
        if (this.eosFinalized) {
            throw new Error('V5 Reducer Error: cannot apply events after finalizeEndOfStream.');
        }
        const simRecords = new Map(this.records);
        const simActiveIds = new Set(this.activeZoneIds);
        const simLastBar = new Map(this.lastEventBarByZoneId);
        const simSnaps = new Map(this.zoneMetaSnapshotById);
        const newlyTerminated: string[] = [];

        for (const ev of dtfxEvents) {
            validateV5ZoneLifecycleRecord(ev);
            if (ev.source !== 'DTFX_STRICTCBC') {
                throw new Error(`V5 Reducer Error: expected DTFX_STRICTCBC source, got '${String(ev.source)}'.`);
            }
            if (ev.zoneSide !== 'DEMAND' && ev.zoneSide !== 'SUPPLY') {
                throw new Error(`V5 Reducer Error: invalid DTFX zoneSide '${String(ev.zoneSide)}'.`);
            }
            if (!Number.isSafeInteger(ev.createdBaseBarIndex) || ev.createdBaseBarIndex < 0 ||
                !Number.isSafeInteger(ev.confirmationBaseBarIndex) || ev.confirmationBaseBarIndex < 0) {
                throw new Error(`V5 Reducer Error: non-safe-integer bar indices on '${ev.zoneId}'.`);
            }

            if (ev.eventType === 'CREATED') {
                if (simRecords.has(ev.zoneId)) {
                    throw new Error(`V5 Reducer Error: duplicate DTFX CREATED for '${ev.zoneId}'.`);
                }
                if (ev.phlLegId === null || ev.phlLegId !== activeLegByTf[ev.zoneTimeframe]) {
                    throw new Error(`V5 Reducer Error: DTFX zone '${ev.zoneId}' created with cross-leg/null phlLegId.`);
                }
                if (ev.confirmationBaseBarIndex !== ev.createdBaseBarIndex ||
                    ev.confirmationTimestamp !== ev.createdConfirmationTimestamp ||
                    ev.retestCount !== 0) {
                    throw new Error(`V5 Reducer Error: invalid CREATED bar/timestamp/retestCount on '${ev.zoneId}'.`);
                }
                simRecords.set(ev.zoneId, Object.freeze({
                    zoneId: ev.zoneId,
                    phlLegId: ev.phlLegId,
                    zoneTimeframe: ev.zoneTimeframe,
                    zoneSide: ev.zoneSide,
                    createdBaseBarIndex: ev.createdBaseBarIndex,
                    terminalBaseBarIndex: null,
                    terminalEventType: null,
                    retestCountWithinLeg: 0,
                    firstRetestBaseBarIndex: null,
                    reductionStatus: 'ACTIVE',
                    crossedPhlBoundary: false
                }));
                simSnaps.set(ev.zoneId, {
                    symbol: ev.symbol,
                    zoneDirection: ev.zoneDirection,
                    zoneTop: ev.zoneTop,
                    zoneBot: ev.zoneBot,
                    fib05: (ev.zoneTop + ev.zoneBot) * 0.5,
                    createdConfirmationTimestamp: ev.createdConfirmationTimestamp,
                    lastTimestamp: ev.confirmationTimestamp,
                    lastSurvivingBodyDepthRaw: null,
                    lastSurvivingBarIndex: ev.confirmationBaseBarIndex,
                    mitigatedBar: null,
                    mitigatedTimestamp: null,
                    finalBodyDepthRaw: null
                });
                simActiveIds.add(ev.zoneId);
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                continue;
            }

            const existing = simRecords.get(ev.zoneId);
            if (!existing) {
                throw new Error(`V5 Reducer Error: '${ev.eventType}' for unknown DTFX zone '${ev.zoneId}'.`);
            }
            if (!simActiveIds.has(ev.zoneId)) {
                throw new Error(`V5 Reducer Error: '${ev.eventType}' on already-terminated DTFX zone '${ev.zoneId}'.`);
            }
            if (ev.zoneTimeframe !== existing.zoneTimeframe || ev.zoneSide !== existing.zoneSide) {
                throw new Error(
                    `V5 Reducer Error: '${ev.eventType}' timeframe/side (${ev.zoneTimeframe}/${ev.zoneSide}) !== original (${existing.zoneTimeframe}/${existing.zoneSide}).`
                );
            }
            if (ev.createdBaseBarIndex !== existing.createdBaseBarIndex) {
                throw new Error(`V5 Reducer Error: '${ev.eventType}' createdBaseBarIndex mismatch on '${ev.zoneId}'.`);
            }
            const prevBar = simLastBar.get(ev.zoneId)!;
            if (ev.confirmationBaseBarIndex < existing.createdBaseBarIndex) {
                throw new Error(`V5 Reducer Error: '${ev.eventType}' predates creation on '${ev.zoneId}'.`);
            }

            if (ev.eventType === 'RETESTED') {
                const prevSnap = simSnaps.get(ev.zoneId)!;
                if (ev.phlLegId !== existing.phlLegId || activeLegByTf[ev.zoneTimeframe] !== existing.phlLegId) {
                    throw new Error(`V5 Reducer Error: DTFX retest '${ev.zoneId}' crossed PHL boundary.`);
                }
                if (ev.confirmationBaseBarIndex <= prevBar || ev.retestCount !== existing.retestCountWithinLeg + 1) {
                    throw new Error(`V5 Reducer Error: invalid RETESTED bar/count sequence on '${ev.zoneId}'.`);
                }
                if (!Number.isSafeInteger(ev.confirmationTimestamp) || ev.confirmationTimestamp <= prevSnap.lastTimestamp) {
                    throw new Error(`V5 Reducer Error: RETESTED timestamp (${ev.confirmationTimestamp} <= ${prevSnap.lastTimestamp}) on '${ev.zoneId}'.`);
                }
                simRecords.set(ev.zoneId, Object.freeze({
                    ...existing,
                    retestCountWithinLeg: ev.retestCount,
                    firstRetestBaseBarIndex: existing.firstRetestBaseBarIndex ?? ev.confirmationBaseBarIndex
                }));
                simSnaps.set(ev.zoneId, {
                    ...prevSnap,
                    lastTimestamp: ev.confirmationTimestamp
                });
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
            } else if (ev.eventType === 'BROKEN') {
                const prevSnap = simSnaps.get(ev.zoneId)!;
                if (ev.phlLegId !== existing.phlLegId || activeLegByTf[ev.zoneTimeframe] !== existing.phlLegId) {
                    throw new Error(`V5 Reducer Error: DTFX break '${ev.zoneId}' crossed PHL boundary.`);
                }
                if (ev.confirmationBaseBarIndex <= prevBar || ev.confirmationBaseBarIndex <= existing.createdBaseBarIndex) {
                    throw new Error(`V5 Reducer Error: BROKEN bar (${ev.confirmationBaseBarIndex}) must strictly follow latest event (${prevBar}) on '${ev.zoneId}'.`);
                }
                if (!Number.isSafeInteger(ev.confirmationTimestamp) || ev.confirmationTimestamp <= prevSnap.lastTimestamp) {
                    throw new Error(`V5 Reducer Error: BROKEN timestamp (${ev.confirmationTimestamp} <= ${prevSnap.lastTimestamp}) on '${ev.zoneId}'.`);
                }
                simRecords.set(ev.zoneId, Object.freeze({
                    ...existing,
                    terminalBaseBarIndex: ev.confirmationBaseBarIndex,
                    terminalEventType: 'BROKEN',
                    reductionStatus: 'COMPLETED_BROKEN'
                }));
                simSnaps.set(ev.zoneId, {
                    ...prevSnap,
                    lastTimestamp: ev.confirmationTimestamp
                });
                simActiveIds.delete(ev.zoneId);
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                newlyTerminated.push(ev.zoneId);
            } else if (ev.eventType === 'MITIGATED') {
                const prevSnap = simSnaps.get(ev.zoneId)!;
                if (ev.phlLegId !== existing.phlLegId || activeLegByTf[ev.zoneTimeframe] !== existing.phlLegId) {
                    throw new Error(`V5 Reducer Error: DTFX MITIGATED '${ev.zoneId}' crossed PHL boundary.`);
                }
                if (ev.confirmationBaseBarIndex <= existing.createdBaseBarIndex || ev.confirmationBaseBarIndex < prevBar) {
                    throw new Error(`V5 Reducer Error: invalid MITIGATED bar (${ev.confirmationBaseBarIndex}) on '${ev.zoneId}'.`);
                }
                const sameBarMit = ev.confirmationBaseBarIndex === prevBar;
                if (!Number.isSafeInteger(ev.confirmationTimestamp) ||
                    (sameBarMit ? ev.confirmationTimestamp !== prevSnap.lastTimestamp : ev.confirmationTimestamp <= prevSnap.lastTimestamp)) {
                    throw new Error(`V5 Reducer Error: invalid MITIGATED timestamp (${ev.confirmationTimestamp}) on '${ev.zoneId}'.`);
                }
                const evMitDepth = (ev as Partial<V5DTFXLifecycleEvent>).bodyMitigationDepthRaw;
                const evMitPrice = (ev as Partial<V5DTFXLifecycleEvent>).bodyMitigationPrice;
                if (evMitPrice === null || evMitPrice === undefined ||
                    !Number.isFinite(evMitPrice) ||
                    evMitDepth === null || evMitDepth === undefined ||
                    !Number.isFinite(evMitDepth) ||
                    evMitDepth < V5_1_MITIGATION_THRESHOLD - 1e-12) {
                    throw new Error(`V5 Reducer Error: MITIGATED missing finite body evidence on '${ev.zoneId}'.`);
                }
                const evOpenPrice = (ev as Partial<V5DTFXLifecycleEvent>).eventOpenPrice;
                const evClosePrice = (ev as Partial<V5DTFXLifecycleEvent>).eventClosePrice;
                if (evOpenPrice === undefined || !Number.isFinite(evOpenPrice) || evOpenPrice <= 0 ||
                    evClosePrice === undefined || !Number.isFinite(evClosePrice) || evClosePrice <= 0) {
                    throw new Error(`V5 Reducer Error: MITIGATED missing valid candle open/close evidence on '${ev.zoneId}'.`);
                }
                const recomputed = evaluateV5BodyMitigation({
                    zoneDirection: prevSnap.zoneDirection,
                    zoneTop: prevSnap.zoneTop,
                    zoneBot: prevSnap.zoneBot,
                    fib05: prevSnap.fib05,
                    open: evOpenPrice,
                    close: evClosePrice
                });
                if (!recomputed.mitigated ||
                    Math.abs(recomputed.bodyExtreme - evMitPrice) > 1e-12 ||
                    Math.abs(recomputed.bodyDepthRaw - evMitDepth) > 1e-12) {
                    throw new Error(`V5 Reducer Error: MITIGATED evidence disagrees with candle (open=${evOpenPrice}, close=${evClosePrice}) on '${ev.zoneId}'.`);
                }

                simRecords.set(ev.zoneId, Object.freeze({
                    ...existing,
                    terminalBaseBarIndex: ev.confirmationBaseBarIndex,
                    terminalEventType: 'MITIGATED',
                    reductionStatus: 'COMPLETED_MITIGATED'
                }));
                simSnaps.set(ev.zoneId, {
                    ...prevSnap,
                    lastTimestamp: ev.confirmationTimestamp,
                    mitigatedBar: ev.confirmationBaseBarIndex,
                    mitigatedTimestamp: ev.confirmationTimestamp,
                    finalBodyDepthRaw: evMitDepth
                });
                simActiveIds.delete(ev.zoneId);
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                newlyTerminated.push(ev.zoneId);
            } else if (ev.eventType === 'LEG_ENDED') {
                const prevSnap = simSnaps.get(ev.zoneId)!;
                if (ev.phlLegId === null || ev.phlLegId !== existing.phlLegId) {
                    throw new Error(`V5 Reducer Error: LEG_ENDED phlLegId '${String(ev.phlLegId)}' !== original '${String(existing.phlLegId)}'.`);
                }
                if (activeLegByTf[ev.zoneTimeframe] === existing.phlLegId) {
                    throw new Error(`V5 Reducer Error: LEG_ENDED on '${ev.zoneId}' while leg '${existing.phlLegId}' is still active.`);
                }
                if (ev.confirmationBaseBarIndex <= prevBar) {
                    throw new Error(`V5 Reducer Error: LEG_ENDED bar (${ev.confirmationBaseBarIndex}) must strictly follow latest event (${prevBar}) on '${ev.zoneId}'.`);
                }
                if (!Number.isSafeInteger(ev.confirmationTimestamp) || ev.confirmationTimestamp <= prevSnap.lastTimestamp) {
                    throw new Error(`V5 Reducer Error: LEG_ENDED timestamp (${ev.confirmationTimestamp} <= ${prevSnap.lastTimestamp}) on '${ev.zoneId}'.`);
                }
                simRecords.set(ev.zoneId, Object.freeze({
                    ...existing,
                    terminalBaseBarIndex: ev.confirmationBaseBarIndex,
                    terminalEventType: 'LEG_ENDED',
                    reductionStatus: 'CENSORED_LEG_ENDED'
                }));
                simSnaps.set(ev.zoneId, {
                    ...prevSnap,
                    lastTimestamp: ev.confirmationTimestamp
                });
                simActiveIds.delete(ev.zoneId);
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                newlyTerminated.push(ev.zoneId);
            } else if (ev.eventType === 'GAP_RESET') {
                const prevSnap = simSnaps.get(ev.zoneId)!;
                if (ev.phlLegId !== existing.phlLegId) {
                    throw new Error(`V5 Reducer Error: GAP_RESET phlLegId mismatch on '${ev.zoneId}'.`);
                }
                if (activeLegByTf[ev.zoneTimeframe] !== null) {
                    throw new Error(
                        `V5 Reducer Error: GAP_RESET on '${ev.zoneId}' requires ${ev.zoneTimeframe} PHL leg reset to null (got '${activeLegByTf[ev.zoneTimeframe]}').`
                    );
                }
                if (ev.confirmationBaseBarIndex <= prevBar) {
                    throw new Error(`V5 Reducer Error: GAP_RESET bar (${ev.confirmationBaseBarIndex}) must strictly follow latest event (${prevBar}) on '${ev.zoneId}'.`);
                }
                if (!Number.isSafeInteger(ev.confirmationTimestamp) || ev.confirmationTimestamp <= prevSnap.lastTimestamp) {
                    throw new Error(`V5 Reducer Error: GAP_RESET timestamp (${ev.confirmationTimestamp} <= ${prevSnap.lastTimestamp}) on '${ev.zoneId}'.`);
                }
                simRecords.set(ev.zoneId, Object.freeze({
                    ...existing,
                    terminalBaseBarIndex: ev.confirmationBaseBarIndex,
                    terminalEventType: 'GAP_RESET',
                    reductionStatus: 'CENSORED_GAP_RESET'
                }));
                simSnaps.set(ev.zoneId, {
                    ...prevSnap,
                    lastTimestamp: ev.confirmationTimestamp
                });
                simActiveIds.delete(ev.zoneId);
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                newlyTerminated.push(ev.zoneId);
            } else if (ev.eventType === 'EVICTED') {
                const prevSnap = simSnaps.get(ev.zoneId)!;
                // EVICTED occurs on capacity overflow during active leg stepping (same-bar RETESTED -> EVICTED is permitted)
                if (ev.phlLegId === null || ev.phlLegId !== existing.phlLegId || activeLegByTf[ev.zoneTimeframe] !== existing.phlLegId) {
                    throw new Error(
                        `V5 Reducer Error: EVICTED cannot terminate zone '${ev.zoneId}' outside active leg '${String(activeLegByTf[ev.zoneTimeframe])}'.`
                    );
                }
                if (ev.confirmationBaseBarIndex < prevBar) {
                    throw new Error(`V5 Reducer Error: EVICTED bar (${ev.confirmationBaseBarIndex}) precedes latest event (${prevBar}) on '${ev.zoneId}'.`);
                }
                const sameBarEvict = ev.confirmationBaseBarIndex === prevBar;
                if (!Number.isSafeInteger(ev.confirmationTimestamp) ||
                    (sameBarEvict ? ev.confirmationTimestamp !== prevSnap.lastTimestamp : ev.confirmationTimestamp <= prevSnap.lastTimestamp)) {
                    throw new Error(`V5 Reducer Error: invalid EVICTED timestamp (${ev.confirmationTimestamp}) on '${ev.zoneId}'.`);
                }
                simRecords.set(ev.zoneId, Object.freeze({
                    ...existing,
                    terminalBaseBarIndex: ev.confirmationBaseBarIndex,
                    terminalEventType: 'EVICTED',
                    reductionStatus: 'CENSORED_EVICTED'
                }));
                simSnaps.set(ev.zoneId, {
                    ...prevSnap,
                    lastTimestamp: ev.confirmationTimestamp
                });
                simActiveIds.delete(ev.zoneId);
                simLastBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                newlyTerminated.push(ev.zoneId);
            } else {
                throw new Error(`V5 Reducer Error: unsupported DTFX eventType '${String(ev.eventType)}'.`);
            }
        }

        // Atomic commit
        this.records.clear();
        for (const [k, v] of simRecords) this.records.set(k, v);
        this.activeZoneIds.clear();
        for (const id of simActiveIds) this.activeZoneIds.add(id);
        this.lastEventBarByZoneId.clear();
        for (const [k, v] of simLastBar) this.lastEventBarByZoneId.set(k, v);
        this.zoneMetaSnapshotById.clear();
        for (const [k, v] of simSnaps) this.zoneMetaSnapshotById.set(k, v);
        this.undrainedTerminatedIds.push(...newlyTerminated);
    }

    public finalizeEndOfStream(lastBarIndex: number, lastTimestamp?: number): void {
        if (this.eosFinalized) return;
        if (!Number.isSafeInteger(lastBarIndex) || lastBarIndex < 0) {
            throw new Error(`V5 Reducer EOS Error: invalid lastBarIndex ${String(lastBarIndex)}.`);
        }
        for (const [zId, bar] of this.lastEventBarByZoneId.entries()) {
            if (bar > lastBarIndex) {
                throw new Error(`V5 Reducer EOS Error: zone '${zId}' has event bar ${bar} > lastBarIndex ${lastBarIndex}.`);
            }
        }
        for (const zId of this.activeZoneIds) {
            const snap = this.zoneMetaSnapshotById.get(zId);
            if (lastTimestamp !== undefined && snap) {
                if (!Number.isSafeInteger(lastTimestamp) || lastTimestamp < snap.lastTimestamp) {
                    throw new Error(`V5 Reducer EOS Error: lastTimestamp (${lastTimestamp} < ${snap.lastTimestamp}) on '${zId}'.`);
                }
            }
        }
        for (const zId of this.activeZoneIds) {
            const snap = this.zoneMetaSnapshotById.get(zId);
            if (lastTimestamp !== undefined && snap) {
                this.zoneMetaSnapshotById.set(zId, { ...snap, lastTimestamp });
            }
            const existing = this.records.get(zId)!;
            this.records.set(zId, Object.freeze({
                ...existing,
                terminalBaseBarIndex: lastBarIndex,
                terminalEventType: null,
                reductionStatus: 'CENSORED_END_OF_STREAM'
            }));
            this.undrainedTerminatedIds.push(zId);
        }
        this.activeZoneIds.clear();
        this.eosFinalized = true;
    }

    public getAllRecords(): readonly V5DtfxZoneReductionRecord[] {
        return Object.freeze(Array.from(this.records.values()));
    }

    public getSummary(): V5DtfxReducerSummary {
        let zonesCompletedBrokenBeforeBoundary = 0;
        let zonesCensoredByLegEnded = 0;
        let zonesCensoredByGapReset = 0;
        let zonesCensoredByEviction = 0;
        let zonesCensoredByEndOfStream = 0;
        let zonesWithRetestInteractionCount = 0;

        for (const r of this.records.values()) {
            if (r.reductionStatus === 'COMPLETED_MITIGATED') {
                throw new Error('V5.0 Reducer Error: getSummary() cannot be called on V5.1 data containing COMPLETED_MITIGATED; use getV51Summary().');
            }
            if (r.retestCountWithinLeg > 0) zonesWithRetestInteractionCount++;
            if (r.reductionStatus === 'COMPLETED_BROKEN') zonesCompletedBrokenBeforeBoundary++;
            else if (r.reductionStatus === 'CENSORED_LEG_ENDED') zonesCensoredByLegEnded++;
            else if (r.reductionStatus === 'CENSORED_GAP_RESET') zonesCensoredByGapReset++;
            else if (r.reductionStatus === 'CENSORED_EVICTED') zonesCensoredByEviction++;
            else if (r.reductionStatus === 'CENSORED_END_OF_STREAM') zonesCensoredByEndOfStream++;
        }

        return Object.freeze({
            totalZonesCreated: this.records.size,
            zonesCompletedBrokenBeforeBoundary,
            zonesCensoredByLegEnded,
            zonesCensoredByGapReset,
            zonesCensoredByEviction,
            zonesCensoredByEndOfStream,
            zonesWithRetestInteractionCount,
            crossLegLifecycleOrOutcomeCount: 0
        });
    }

    public getV51Summary(): V51DtfxReducerSummary {
        let zonesCompletedBrokenBeforeBoundary = 0;
        let zonesCompletedMitigated = 0;
        let zonesCensoredByLegEnded = 0;
        let zonesCensoredByGapReset = 0;
        let zonesCensoredByEviction = 0;
        let zonesCensoredByEndOfStream = 0;
        let zonesWithRetestInteractionCount = 0;

        for (const r of this.records.values()) {
            if (r.retestCountWithinLeg > 0) zonesWithRetestInteractionCount++;
            if (r.reductionStatus === 'COMPLETED_BROKEN') zonesCompletedBrokenBeforeBoundary++;
            else if (r.reductionStatus === 'COMPLETED_MITIGATED') zonesCompletedMitigated++;
            else if (r.reductionStatus === 'CENSORED_LEG_ENDED') zonesCensoredByLegEnded++;
            else if (r.reductionStatus === 'CENSORED_GAP_RESET') zonesCensoredByGapReset++;
            else if (r.reductionStatus === 'CENSORED_EVICTED') zonesCensoredByEviction++;
            else if (r.reductionStatus === 'CENSORED_END_OF_STREAM') zonesCensoredByEndOfStream++;
        }

        return Object.freeze({
            totalZonesCreated: this.records.size,
            zonesCompletedBrokenBeforeBoundary,
            zonesCompletedMitigated,
            zonesCensoredByLegEnded,
            zonesCensoredByGapReset,
            zonesCensoredByEviction,
            zonesCensoredByEndOfStream,
            zonesWithRetestInteractionCount,
            crossLegLifecycleOrOutcomeCount: 0
        });
    }

    private buildSummaryRecord(zId: string): V5DtfxZoneSummaryRecord {
        const r = this.records.get(zId);
        const snap = this.zoneMetaSnapshotById.get(zId);
        if (!r || !snap || r.terminalBaseBarIndex === null) {
            throw new Error(`V5.1 Summary Error: zone '${zId}' was not finalized.`);
        }
        const isMit = r.terminalEventType === 'MITIGATED';
        const termReason: V5DtfxZoneSummaryRecord['termination_reason'] =
            r.terminalEventType === 'MITIGATED' ? 'MITIGATED' :
            r.terminalEventType === 'BROKEN' ? 'BROKEN' :
            r.terminalEventType === 'LEG_ENDED' ? 'LEG_ENDED' :
            r.terminalEventType === 'GAP_RESET' ? 'GAP_RESET' :
            r.terminalEventType === 'EVICTED' ? 'EVICTED' : 'END_OF_STREAM';

        // For UNMITIGATED zones terminated before any surviving post-creation bar elapsed, 0 indicates zero surviving pre-terminal body penetration.
        const unmitDepth = snap.lastSurvivingBodyDepthRaw ?? 0;

        const rec: V5DtfxZoneSummaryRecord = Object.freeze({
            zoneId: r.zoneId,
            symbol: snap.symbol,
            phlLegId: r.phlLegId,
            zoneTimeframe: r.zoneTimeframe,
            zoneSide: r.zoneSide,
            zoneDirection: snap.zoneDirection,
            zoneTop: snap.zoneTop,
            zoneBot: snap.zoneBot,
            fib05: snap.fib05,
            createdBaseBarIndex: r.createdBaseBarIndex,
            createdConfirmationTimestamp: snap.createdConfirmationTimestamp,
            terminalBaseBarIndex: r.terminalBaseBarIndex,
            terminalTimestamp: snap.lastTimestamp,
            retestCountWithinLeg: r.retestCountWithinLeg,
            mitigation_status: isMit ? 'MITIGATED' : 'UNMITIGATED',
            is_mitigated: isMit,
            mitigated_base_bar_index: isMit ? snap.mitigatedBar : null,
            mitigated_timestamp: isMit ? snap.mitigatedTimestamp : null,
            mitigation_depth_raw: isMit ? snap.finalBodyDepthRaw! : unmitDepth,
            mitigation_threshold: V5_1_MITIGATION_THRESHOLD,
            termination_reason: termReason
        });
        validateV5DtfxZoneSummaryRecord(rec);
        return rec;
    }

    public drainTerminatedV51ZoneSummaries(): readonly V5DtfxZoneSummaryRecord[] {
        if (this.undrainedTerminatedIds.length === 0) return Object.freeze([]);
        const out = this.undrainedTerminatedIds.map(zId => this.buildSummaryRecord(zId));
        this.undrainedTerminatedIds.length = 0;
        return Object.freeze(out);
    }

    public getV51ZoneSummaries(): readonly V5DtfxZoneSummaryRecord[] {
        const out: V5DtfxZoneSummaryRecord[] = [];
        for (const zId of this.records.keys()) {
            out.push(this.buildSummaryRecord(zId));
        }
        return Object.freeze(out);
    }
}

// =========================================================================
// 2. PHL-Boundary-Censored Multi-Horizon Outcome Tracker
// =========================================================================
interface PendingV5Candidate {
    readonly candidate: V5PhlRetestCandidateRecord;
    readonly symbol: string;
    readonly timeframe: string;
    readonly tierA: V5TierAConfirmationBaseline;
    readonly structural: V5CausalStructuralSnapshot;
    readonly atrValid: boolean;
    readonly mitigatedDemandAtConf: number;
    readonly mitigatedSupplyAtConf: number;
    readonly entryBar: number;
    readonly horizonEnd60: number;
    readonly horizonEnd120: number;
    readonly horizonEnd180: number;
    initialized: boolean;
    entryTime: number;
    entryPrice: number;
    stopPrice: number;
    targetPrice: number;
    risk: number;
    resolvedBarrier: boolean;
    barrierExitPrice: number;
    barrierKind: 'hard_stop' | 'full_target';
    barrierHitBar: number;
    snap60?: V5HorizonSnapshot;
    snap120?: V5HorizonSnapshot;
    snap180?: V5HorizonSnapshot;
}

function makeCompletedHorizonSnap(
    isBull: boolean,
    resolvedBarrier: boolean,
    barrierExitPrice: number,
    barrierKind: 'hard_stop' | 'full_target',
    resolvedBarIndex: number,
    barClose: number,
    entryPrice: number,
    risk: number
): V5HorizonSnapshot {
    const exitPrice = resolvedBarrier ? barrierExitPrice : barClose;
    const grossR = isBull ? (exitPrice - entryPrice) / risk : (entryPrice - exitPrice) / risk;
    const netR = grossR - V5_TRADE_COST_R;
    const outcome: V5HorizonOutcomeClass = resolvedBarrier
        ? barrierKind
        : netR > 0
            ? 'timeout_net_gain'
            : 'timeout_net_loss';
    return Object.freeze({
        outcome,
        exitPrice,
        netR,
        resolvedBarIndex,
        censored: false,
        censorReason: 'NONE'
    });
}

function makeCensoredHorizonSnap(censorBarIndex: number, reason: V5CensorReason): V5HorizonSnapshot {
    return Object.freeze({
        outcome: 'censored',
        exitPrice: null,
        netR: null,
        resolvedBarIndex: censorBarIndex,
        censored: true,
        censorReason: reason
    });
}

function buildOutcomeRow(
    done: PendingV5Candidate,
    phlLegTerminalBarIndex: number | null,
    phlLegTerminalReason: V5CandidateOutcomeRow['phl_leg_terminal_reason'],
    observationCutoffBarIndex: number
): V51CandidateOutcomeRow {
    const s60 = done.snap60!;
    const s120 = done.snap120!;
    const s180 = done.snap180!;
    const { tierA, structural } = done;

    return Object.freeze({
        tierA_observation_id: tierA.tierAObservationId,
        tierA_atr_14: tierA.atr14,
        tierA_exhaustion_14: tierA.exhaustion14,
        tierA_exhaustion_14_valid: tierA.exhaustion14Valid ? 1 : 0,
        tierA_exhaustion_20: tierA.exhaustion20,
        tierA_exhaustion_20_valid: tierA.exhaustion20Valid ? 1 : 0,
        tierA_vcs_ratio_360: tierA.vcsRatio360,
        tierA_vcs_zscore_360: tierA.vcsZScore360,
        tierA_vcs_regime_360: tierA.vcsRegime360,
        tierA_vcs_valid: tierA.vcsValid ? 1 : 0,
        tierA_vam_center_dist_atr: tierA.vamCenterDistAtr,
        tierA_vam_slope_3_atr: tierA.vamSlope3Atr,
        tierA_vam_efficiency: tierA.vamEfficiency,
        tierA_vam_adx_14: tierA.vamAdx14,
        tierA_vam_di_spread_14: tierA.vamDiSpread14,
        tierA_vam_rsi_14: tierA.vamRsi14,
        tierA_vam_trend: tierA.vamTrend,
        tierA_vam_valid: tierA.vamValid ? 1 : 0,
        tierA_sma_20_dist_atr: tierA.sma20DistAtr,
        tierA_sma_50_dist_atr: tierA.sma50DistAtr,
        tierA_sma_200_dist_atr: tierA.sma200DistAtr,
        tierA_sma_20_above_50: tierA.sma20Above50,
        tierA_sma_50_above_200: tierA.sma50Above200,
        tierA_sma_valid: tierA.smaValid ? 1 : 0,
        tierA_macd_line_atr: tierA.macdLineAtr,
        tierA_macd_signal_atr: tierA.macdSignalAtr,
        tierA_macd_hist_atr: tierA.macdHistAtr,
        tierA_macd_valid: tierA.macdValid ? 1 : 0,
        tierA_bb_width_20: tierA.bbWidth20,
        tierA_bb_pctb_20: tierA.bbPctB20,
        tierA_bb_valid: tierA.bbValid ? 1 : 0,
        tierA_context_3m_available: tierA.context3mAvailable ? 1 : 0,
        tierA_context_3m_status: tierA.context3mStatus,
        tierA_context_5m_available: tierA.context5mAvailable ? 1 : 0,
        tierA_context_5m_status: tierA.context5mStatus,

        v5_event_id: done.candidate.eventId,
        v5_phl_zone_id: structural.phlZoneId,
        v5_phl_retest_episode_id: structural.phlRetestEpisodeId,
        v5_phl_timeframe: structural.phlZoneTimeframe,
        v5_phl_zone_side: structural.phlZoneSide,
        v5_phl_direction: structural.phlDirection,
        v5_phl_zone_top: structural.phlZoneTop,
        v5_phl_zone_bot: structural.phlZoneBot,
        v5_phl_zone_width_atr: structural.phlZoneWidthAtr,
        v5_phl_retest_count: structural.phlRetestCount,
        v5_phl_zone_age_base_bars: structural.phlZoneAgeBaseBars,
        v5_phl_zone_age_native_bars: structural.phlZoneAgeNativeBars,
        v5_touch_depth_norm_raw: structural.touchDepthNormRaw,
        v5_touch_depth_norm_clamped: structural.touchDepthNormClamped,
        v5_close_depth_norm_raw: structural.closeDepthNormRaw,
        v5_close_depth_norm_clamped: structural.closeDepthNormClamped,
        v5_entry_confirmation: structural.entryConfirmation ? 1 : 0,
        v5_entry_confirmation_score: structural.entryConfirmationScore,
        v5_confirmation_bar_index: done.candidate.confirmationBarIndex,
        v5_confirmation_timestamp: done.candidate.confirmationTimestamp,
        v5_active_demand_count: structural.activeDemandCount,
        v5_active_supply_count: structural.activeSupplyCount,
        v5_historical_demand_break_count: structural.historicalDemandBreakCount,
        v5_historical_supply_break_count: structural.historicalSupplyBreakCount,
        v5_historical_dtfx_leg_ended_count: structural.historicalDtfxLegEndedCount,
        v5_best_overlap_phl_to_ds_ratio: structural.bestOverlapPhlToDsRatio,
        v5_best_overlap_ds_zone_id: structural.bestOverlapDsZoneId ?? '',
        v5_best_overlap_ds_timeframe: structural.bestOverlapDsTimeframe ?? '',
        v5_best_overlap_ds_retest_count: structural.bestOverlapDsRetestCount ?? 0,
        v5_aligned_active_ds_count: structural.alignedActiveDsCount,
        v5_opposed_active_ds_count: structural.opposedActiveDsCount,
        v5_aligned_active_ds_tf_mask: structural.alignedActiveDsTfMask,
        v5_historical_mitigated_demand_count: done.mitigatedDemandAtConf,
        v5_historical_mitigated_supply_count: done.mitigatedSupplyAtConf,

        symbol: done.symbol,
        timeframe: done.timeframe,
        event_role: 'TRADE_CANDIDATE' as const,
        outcome_eligible: true as const,
        entry_bar_index: done.entryBar,
        entry_time: done.entryTime,
        entry_price: done.entryPrice,
        atr_at_confirmation: tierA.atr14,
        stop_price: done.stopPrice,
        target_price: done.targetPrice,
        phl_leg_terminal_bar_index: phlLegTerminalBarIndex,
        phl_leg_terminal_reason: phlLegTerminalReason,
        observation_cutoff_bar_index: observationCutoffBarIndex,

        exit_price_60: s60.exitPrice,
        net_r_60: s60.netR,
        outcome_60: s60.outcome,
        resolved_bar_index_60: s60.resolvedBarIndex,
        censored_60: s60.censored ? 1 : 0,
        censor_reason_60: s60.censorReason,

        exit_price_120: s120.exitPrice,
        net_r_120: s120.netR,
        outcome_120: s120.outcome,
        resolved_bar_index_120: s120.resolvedBarIndex,
        censored_120: s120.censored ? 1 : 0,
        censor_reason_120: s120.censorReason,

        exit_price_180: s180.exitPrice,
        net_r_180: s180.netR,
        outcome_180: s180.outcome,
        resolved_bar_index_180: s180.resolvedBarIndex,
        censored_180: s180.censored ? 1 : 0,
        censor_reason_180: s180.censorReason
    });
}

export class V5PhlBoundaryOutcomeTracker {
    private readonly pending: PendingV5Candidate[] = [];
    private readonly seenEventIds = new Set<string>();
    private totalCandidates = 0;
    private excludedMissingNextOpen = 0;
    private excludedUnwarmedAtr = 0;
    private eligibleRows = 0;
    private completedAll = 0;
    private partiallyCensored = 0;
    private fullyCensored = 0;
    private crossLegCount = 0;
    private readonly countsByTimeframe: Record<V5ZoneTimeframe, number> = { '1m': 0, '3m': 0, '5m': 0 };

    private recordFinalizedRow(row: V51CandidateOutcomeRow, out: V51CandidateOutcomeRow[]): void {
        if (!Number.isSafeInteger(row.entry_bar_index) || row.entry_bar_index < 0 ||
            !Number.isSafeInteger(row.observation_cutoff_bar_index) || row.observation_cutoff_bar_index < 0) {
            this.crossLegCount++;
            throw new Error(`V5 Outcome Index Error: invalid entry/cutoff bar index on '${row.v5_event_id}'.`);
        }
        if (row.observation_cutoff_bar_index < row.entry_bar_index) {
            this.crossLegCount++;
            throw new Error(`V5 Outcome Error: observation_cutoff_bar_index < entry_bar_index on '${row.v5_event_id}'.`);
        }
        if (row.resolved_bar_index_60 > row.observation_cutoff_bar_index ||
            row.resolved_bar_index_120 > row.observation_cutoff_bar_index ||
            row.resolved_bar_index_180 > row.observation_cutoff_bar_index) {
            this.crossLegCount++;
            throw new Error(`V5 Outcome Cutoff Error on '${row.v5_event_id}'.`);
        }
        if (row.phl_leg_terminal_reason === 'NONE') {
            if (row.phl_leg_terminal_bar_index !== null) {
                this.crossLegCount++;
                throw new Error(`V5 Outcome Terminal Error: NONE reason requires null phl_leg_terminal_bar_index on '${row.v5_event_id}'.`);
            }
        } else {
            if (row.phl_leg_terminal_bar_index === null ||
                !Number.isSafeInteger(row.phl_leg_terminal_bar_index) ||
                row.phl_leg_terminal_bar_index < 0 ||
                row.phl_leg_terminal_bar_index < row.entry_bar_index) {
                this.crossLegCount++;
                throw new Error(`V5 Outcome Terminal Error: invalid phl_leg_terminal_bar_index on '${row.v5_event_id}'.`);
            }
            if (row.phl_leg_terminal_reason === 'GAP_RESET') {
                if (row.observation_cutoff_bar_index >= row.phl_leg_terminal_bar_index) {
                    this.crossLegCount++;
                    throw new Error(`V5 Outcome Gap Error: GAP_RESET cutoff must precede gap bar on '${row.v5_event_id}'.`);
                }
            } else if (row.observation_cutoff_bar_index > row.phl_leg_terminal_bar_index) {
                this.crossLegCount++;
                throw new Error(`V5 Outcome Cross-Leg Error on '${row.v5_event_id}'.`);
            }
        }

        const cSum = row.censored_60 + row.censored_120 + row.censored_180;
        if (cSum === 0) this.completedAll++;
        else if (cSum === 3) this.fullyCensored++;
        else this.partiallyCensored++;

        this.eligibleRows++;
        this.countsByTimeframe[row.v5_phl_timeframe]++;
        out.push(row);
    }

    public censorActiveTimeframeOnGap(
        tf: V5ZoneTimeframe,
        preGapBarIndex: number,
        gapBarIndex: number
    ): readonly V51CandidateOutcomeRow[] {
        const finalized: V51CandidateOutcomeRow[] = [];
        for (let idx = 0; idx < this.pending.length; idx++) {
            const p = this.pending[idx];
            if (p.candidate.zoneTimeframe !== tf) continue;
            this.pending.splice(idx, 1);
            idx--;

            if (!p.initialized) {
                if (!p.atrValid) this.excludedUnwarmedAtr++;
                else this.excludedMissingNextOpen++;
                continue;
            }
            if (!p.snap60) p.snap60 = makeCensoredHorizonSnap(preGapBarIndex, 'GAP_RESET');
            if (!p.snap120) p.snap120 = makeCensoredHorizonSnap(preGapBarIndex, 'GAP_RESET');
            if (!p.snap180) p.snap180 = makeCensoredHorizonSnap(preGapBarIndex, 'GAP_RESET');
            this.recordFinalizedRow(buildOutcomeRow(p, gapBarIndex, 'GAP_RESET', preGapBarIndex), finalized);
        }
        return Object.freeze(finalized);
    }

    public stepBar(
        barIndex: number,
        candle: { readonly time: number; readonly open: number; readonly high: number; readonly low: number; readonly close: number }
    ): readonly V51CandidateOutcomeRow[] {
        const finalized: V51CandidateOutcomeRow[] = [];
        for (let idx = 0; idx < this.pending.length; idx++) {
            const ev = this.pending[idx];
            const isBull = ev.candidate.direction === 'bull';

            if (ev.entryBar === barIndex) {
                if (!ev.atrValid) {
                    this.excludedUnwarmedAtr++;
                    this.pending.splice(idx, 1);
                    idx--;
                    continue;
                }
                ev.initialized = true;
                ev.entryTime = candle.time;
                ev.entryPrice = candle.open;
                const stopDist = ev.tierA.atr14 * V5_STOP_ATR_MULT;
                const targetDist = stopDist * V5_TARGET_R_MULT;
                ev.stopPrice = isBull ? ev.entryPrice - stopDist : ev.entryPrice + stopDist;
                ev.targetPrice = isBull ? ev.entryPrice + targetDist : ev.entryPrice - targetDist;
                ev.risk = stopDist;
            }

            if (ev.initialized) {
                if (!ev.resolvedBarrier) {
                    if (isBull) {
                        if (candle.open <= ev.stopPrice) { ev.barrierExitPrice = candle.open; ev.barrierKind = 'hard_stop'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                        else if (candle.open >= ev.targetPrice) { ev.barrierExitPrice = candle.open; ev.barrierKind = 'full_target'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                        else if (candle.low <= ev.stopPrice) { ev.barrierExitPrice = ev.stopPrice; ev.barrierKind = 'hard_stop'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                        else if (candle.high >= ev.targetPrice) { ev.barrierExitPrice = ev.targetPrice; ev.barrierKind = 'full_target'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                    } else {
                        if (candle.open >= ev.stopPrice) { ev.barrierExitPrice = candle.open; ev.barrierKind = 'hard_stop'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                        else if (candle.open <= ev.targetPrice) { ev.barrierExitPrice = candle.open; ev.barrierKind = 'full_target'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                        else if (candle.high >= ev.stopPrice) { ev.barrierExitPrice = ev.stopPrice; ev.barrierKind = 'hard_stop'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                        else if (candle.low <= ev.targetPrice) { ev.barrierExitPrice = ev.targetPrice; ev.barrierKind = 'full_target'; ev.resolvedBarrier = true; ev.barrierHitBar = barIndex; }
                    }
                }

                const hResBar = ev.resolvedBarrier ? ev.barrierHitBar : barIndex;
                if (barIndex === ev.horizonEnd60) {
                    ev.snap60 = makeCompletedHorizonSnap(isBull, ev.resolvedBarrier, ev.barrierExitPrice, ev.barrierKind, hResBar, candle.close, ev.entryPrice, ev.risk);
                }
                if (barIndex === ev.horizonEnd120) {
                    ev.snap120 = makeCompletedHorizonSnap(isBull, ev.resolvedBarrier, ev.barrierExitPrice, ev.barrierKind, hResBar, candle.close, ev.entryPrice, ev.risk);
                }
                if (barIndex === ev.horizonEnd180) {
                    ev.snap180 = makeCompletedHorizonSnap(isBull, ev.resolvedBarrier, ev.barrierExitPrice, ev.barrierKind, hResBar, candle.close, ev.entryPrice, ev.risk);
                    this.pending.splice(idx, 1);
                    idx--;
                    this.recordFinalizedRow(buildOutcomeRow(ev, null, 'NONE', barIndex), finalized);
                }
            }
        }
        return Object.freeze(finalized);
    }

    public censorZoneAtPhlBoundary(
        phlZoneId: string,
        boundaryBarIndex: number,
        reason: 'PHL_LEG_BROKEN' | 'PHL_LEG_SUPERSEDED'
    ): readonly V51CandidateOutcomeRow[] {
        const finalized: V51CandidateOutcomeRow[] = [];
        for (let idx = 0; idx < this.pending.length; idx++) {
            const ev = this.pending[idx];
            if (ev.candidate.phlZoneId !== phlZoneId) continue;

            this.pending.splice(idx, 1);
            idx--;

            if (!ev.initialized) {
                if (!ev.atrValid) this.excludedUnwarmedAtr++;
                else this.excludedMissingNextOpen++;
                continue;
            }

            const isBull = ev.candidate.direction === 'bull';
            const fillBarrierOrCensor = (existing: V5HorizonSnapshot | undefined): V5HorizonSnapshot => {
                if (existing) return existing;
                if (ev.resolvedBarrier) {
                    // Barrier completed BEFORE/AT boundary -> remains valid!
                    return makeCompletedHorizonSnap(isBull, true, ev.barrierExitPrice, ev.barrierKind, ev.barrierHitBar, ev.barrierExitPrice, ev.entryPrice, ev.risk);
                }
                // Unfinished at boundary -> explicitly censored, NOT labelled a failure
                return makeCensoredHorizonSnap(boundaryBarIndex, reason);
            };

            ev.snap60 = fillBarrierOrCensor(ev.snap60);
            ev.snap120 = fillBarrierOrCensor(ev.snap120);
            ev.snap180 = fillBarrierOrCensor(ev.snap180);

            this.recordFinalizedRow(buildOutcomeRow(ev, boundaryBarIndex, reason, boundaryBarIndex), finalized);
        }
        return Object.freeze(finalized);
    }

    public enqueueCandidate(
        candidate: V5PhlRetestCandidateRecord,
        symbol: string,
        timeframe: string,
        tierA: V5TierAConfirmationBaseline,
        structural: V5CausalStructuralSnapshot,
        atrValid: boolean,
        mitigatedDemandAtConf = 0,
        mitigatedSupplyAtConf = 0
    ): void {
        if (this.seenEventIds.has(candidate.eventId)) {
            throw new Error(`V5 Outcome Error: duplicate candidate eventId '${candidate.eventId}'.`);
        }
        this.seenEventIds.add(candidate.eventId);
        this.totalCandidates++;
        const entryBar = candidate.confirmationBarIndex + 1;
        this.pending.push({
            candidate,
            symbol,
            timeframe,
            tierA: Object.freeze({ ...tierA }),
            structural: Object.freeze({ ...structural }),
            atrValid,
            mitigatedDemandAtConf,
            mitigatedSupplyAtConf,
            entryBar,
            horizonEnd60: entryBar + 60 - 1,
            horizonEnd120: entryBar + 120 - 1,
            horizonEnd180: entryBar + V5_MAX_HORIZON_BARS - 1,
            initialized: false,
            entryTime: 0,
            entryPrice: 0,
            stopPrice: 0,
            targetPrice: 0,
            risk: 0,
            resolvedBarrier: false,
            barrierExitPrice: 0,
            barrierKind: 'hard_stop',
            barrierHitBar: -1
        });
    }

    public finalizeEmptyAccounting(): V5CandidateOutcomeAccounting {
        return Object.freeze({
            totalCandidateEvents: this.totalCandidates,
            excludedMissingNextOpen: this.excludedMissingNextOpen,
            excludedUnwarmedAtr: this.excludedUnwarmedAtr,
            eligibleCandidateRows: this.eligibleRows,
            candidatesCompletedAllHorizons: this.completedAll,
            candidatesPartiallyCensored: this.partiallyCensored,
            candidatesFullyCensored: this.fullyCensored,
            crossLegOutcomeCount: this.crossLegCount,
            countsByTimeframe: Object.freeze({ ...this.countsByTimeframe })
        });
    }

    public finalizeEndOfStream(lastBarIndex: number): {
        readonly remainingRows: readonly V51CandidateOutcomeRow[];
        readonly accounting: V5CandidateOutcomeAccounting;
    } {
        if (!Number.isSafeInteger(lastBarIndex) || lastBarIndex < 0) {
            throw new Error(`V5 Outcome EOS Error: invalid lastBarIndex ${String(lastBarIndex)}.`);
        }
        const finalized: V51CandidateOutcomeRow[] = [];
        for (const ev of this.pending) {
            if (ev.candidate.confirmationBarIndex > lastBarIndex) {
                throw new Error(`V5 Outcome EOS Error: candidate '${ev.candidate.eventId}' exceeds lastBarIndex ${lastBarIndex}.`);
            }
            if (ev.entryBar > lastBarIndex) {
                this.excludedMissingNextOpen++;
                continue;
            }
            if (!ev.atrValid) {
                this.excludedUnwarmedAtr++;
                continue;
            }
            const isBull = ev.candidate.direction === 'bull';
            const fillOrCensor = (existing: V5HorizonSnapshot | undefined): V5HorizonSnapshot => {
                if (existing) return existing;
                if (ev.resolvedBarrier) {
                    return makeCompletedHorizonSnap(isBull, true, ev.barrierExitPrice, ev.barrierKind, ev.barrierHitBar, ev.barrierExitPrice, ev.entryPrice, ev.risk);
                }
                return makeCensoredHorizonSnap(lastBarIndex, 'END_OF_STREAM');
            };
            ev.snap60 = fillOrCensor(ev.snap60);
            ev.snap120 = fillOrCensor(ev.snap120);
            ev.snap180 = fillOrCensor(ev.snap180);
            this.recordFinalizedRow(buildOutcomeRow(ev, null, 'NONE', lastBarIndex), finalized);
        }
        this.pending.length = 0;

        return {
            remainingRows: Object.freeze(finalized),
            accounting: this.finalizeEmptyAccounting()
        };
    }
}

export interface V5PipelineConfig {
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly requireContiguous: boolean;
    readonly enableBodyFib05Mitigation?: boolean;
    readonly featureConfig: ValidatedML1FeatureConfigV6;
    readonly mtfConfig: ValidatedV4MTFGlobalConfig | null;
    readonly phlTimeframes: readonly V5ZoneTimeframe[];
    readonly phlConfigs: readonly PHLV4Config[];
    readonly dtfxTimeframes: readonly V5ZoneTimeframe[];
    readonly dtfxConfigs: readonly DTFXStrictCBCConfig[];
    readonly integrityPolicy: IntegrityPolicy;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
}

export interface V5PipelineBarStepOutput {
    readonly acceptedBarIndex: number;
    readonly observationId: string;
    readonly sourceTimestamp: number;
    readonly observationTimestamp: number;
    readonly candle: ML1Candle;
    readonly dataQuality: DataQualityStatus;
    readonly observation: ML1Observation;
    readonly context3m: V4MTFTimeframeContext | null;
    readonly htf3mDiagnostic: V4HTFIncompleteDiagnostic | null;
    readonly context5m: V4MTFTimeframeContext | null;
    readonly htf5mDiagnostic: V4HTFIncompleteDiagnostic | null;
    readonly phlLegContexts: V5PHLMultiLegContext;
    readonly lifecycleEvents: readonly (V5PHLLifecycleEvent | V5DTFXLifecycleEvent)[];
    readonly v51LifecycleEvents?: readonly V51ZoneLifecycleRecord[];
    readonly terminatedZoneSummaries: readonly V5DtfxZoneSummaryRecord[];
    readonly newCandidates: readonly V5PhlRetestCandidateRecord[];
    readonly completedOutcomeRows: readonly V51CandidateOutcomeRow[];
    readonly v51CompletedOutcomeRows?: readonly V51CandidateOutcomeRow[];
}

export function createV5PipelineConfig(params: {
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly include3m5mMtf?: boolean;
    readonly timeframes?: readonly V5ZoneTimeframe[];
    readonly requireContiguous?: boolean;
    readonly enableBodyFib05Mitigation?: boolean;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
}): V5PipelineConfig {
    const { symbol, interval, intervalMs } = params;
    if (interval !== '1m' || intervalMs !== 60_000) {
        throw new Error(`V5PipelineConfig Error: requires '1m' (60000ms) base feed, got '${interval}' (${intervalMs}ms).`);
    }

    const timeframes = Object.freeze([...(params.timeframes ?? V5_PHL_TIMEFRAMES)]);
    const featureConfig = validateML1ConfigV6({
        ...ML1_CONFIG_D,
        symbol,
        timeframe: interval,
        expectedIntervalMs: intervalMs,
        gapDiscontinuityThresholdMs: Math.max(ML1_CONFIG_D.gapDiscontinuityThresholdMs, intervalMs * 5),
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

    const enable3m5mMtf = params.include3m5mMtf ?? true;
    const mtfConfig: ValidatedV4MTFGlobalConfig | null = enable3m5mMtf
        ? validateV4MTFConfig({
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
          })
        : null;

    const phlConfigs = Object.freeze(createDefaultV5PHLMultiConfigs(symbol, interval, intervalMs, timeframes, {
        largeCandleSplit: '0.40% (Synth3)'
    }));
    const dtfxConfigs = Object.freeze(createDefaultV5DTFXStrictCBCMultiConfigs(symbol, interval, intervalMs, timeframes, {
        largeCandleSplit: '0.40% (Synth3)'
    }));
    const requireContiguous = params.requireContiguous ?? true;

    return Object.freeze({
        symbol,
        interval,
        intervalMs,
        requireContiguous,
        enableBodyFib05Mitigation: params.enableBodyFib05Mitigation ?? false,
        featureConfig,
        mtfConfig,
        phlTimeframes: timeframes,
        phlConfigs,
        dtfxTimeframes: timeframes,
        dtfxConfigs,
        integrityPolicy: Object.freeze({
            rejectInvalidSource: true,
            rejectInvalidOhlcv: true,
            rejectDuplicateTimestamp: true,
            rejectOutOfOrder: true,
            requireMinimumUptimeFraction: requireContiguous ? 1.0 : undefined
        }),
        sourceTimestampBounds: params.sourceTimestampBounds
    });
}

export function createV51PipelineConfig(params: {
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly include3m5mMtf?: boolean;
    readonly timeframes?: readonly V5ZoneTimeframe[];
    readonly requireContiguous?: boolean;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
}): V5PipelineConfig {
    return createV5PipelineConfig({
        ...params,
        enableBodyFib05Mitigation: true
    });
}

const TF_RANK: Readonly<Record<V5ZoneTimeframe, number>> = { '1m': 1, '3m': 2, '5m': 3 };
const TF_BIT: Readonly<Record<V5ZoneTimeframe, number>> = { '1m': 1, '3m': 2, '5m': 4 };

export function buildV5CausalStructuralSnapshot(params: {
    readonly candidate: V5PhlRetestCandidateRecord;
    readonly phlState: V5PHLMultiState;
    readonly dtfxState: V5DTFXStrictCBCMultiState;
    readonly barIndex: number;
    readonly atr14: number | null;
}): V5CausalStructuralSnapshot {
    const { candidate, phlState, dtfxState, barIndex, atr14 } = params;
    const phlViews = getV5PHLActiveZoneViews(phlState, barIndex, [candidate.zoneTimeframe]);
    const phlView = phlViews.find(v => v.zone.zoneId === candidate.phlZoneId);
    if (!phlView) {
        throw new Error(`V5 Snapshot Error: candidate phlZoneId '${candidate.phlZoneId}' is not ACTIVE on bar ${barIndex}.`);
    }

    const activeDsViews = getV5DTFXActiveZoneViews(dtfxState, barIndex, V5_DTFX_STRICTCBC_TIMEFRAMES);
    let activeDemandCount = 0;
    let activeSupplyCount = 0;
    let alignedActiveDsCount = 0;
    let opposedActiveDsCount = 0;
    let alignedActiveDsTfMask = 0;

    let bestZone: V5DTFXActiveZoneView | null = null;
    let bestRatio = 0;

    for (const dsView of activeDsViews) {
        if (dsView.meta.zoneSide === 'DEMAND') activeDemandCount++;
        else activeSupplyCount++;

        const ratio = computeV5PhlDsOverlapRatio(
            phlView.zone.zoneTop,
            phlView.zone.zoneBot,
            dsView.meta.zoneTop,
            dsView.meta.zoneBot
        );
        if (ratio <= 0) continue;

        if (isV5PhlDsAligned(candidate.zoneSide, dsView.meta.zoneSide)) {
            alignedActiveDsCount++;
            alignedActiveDsTfMask |= TF_BIT[dsView.meta.zoneTimeframe];

            const better =
                bestZone === null ||
                ratio > bestRatio ||
                (ratio === bestRatio && TF_RANK[dsView.meta.zoneTimeframe] > TF_RANK[bestZone.meta.zoneTimeframe]) ||
                (ratio === bestRatio && TF_RANK[dsView.meta.zoneTimeframe] === TF_RANK[bestZone.meta.zoneTimeframe] &&
                    dsView.meta.createdConfirmationTimestamp > bestZone.meta.createdConfirmationTimestamp) ||
                (ratio === bestRatio && TF_RANK[dsView.meta.zoneTimeframe] === TF_RANK[bestZone.meta.zoneTimeframe] &&
                    dsView.meta.createdConfirmationTimestamp === bestZone.meta.createdConfirmationTimestamp &&
                    dsView.meta.v5ZoneId < bestZone.meta.v5ZoneId);

            if (better) {
                bestZone = dsView;
                bestRatio = ratio;
            }
        } else {
            opposedActiveDsCount++;
        }
    }

    const historicalDemandBreakCount =
        dtfxState['1m'].historicalDemandBreakCount +
        dtfxState['3m'].historicalDemandBreakCount +
        dtfxState['5m'].historicalDemandBreakCount;
    const historicalSupplyBreakCount =
        dtfxState['1m'].historicalSupplyBreakCount +
        dtfxState['3m'].historicalSupplyBreakCount +
        dtfxState['5m'].historicalSupplyBreakCount;
    const historicalDtfxLegEndedCount =
        dtfxState['1m'].historicalLegEndedCount +
        dtfxState['3m'].historicalLegEndedCount +
        dtfxState['5m'].historicalLegEndedCount;

    const atrValid = atr14 !== null && Number.isFinite(atr14) && atr14 > 0;
    const phlZoneWidthAtr = atrValid ? (phlView.zone.zoneTop - phlView.zone.zoneBot) / atr14! : null;

    return Object.freeze({
        phlZoneId: candidate.phlZoneId,
        phlRetestEpisodeId: candidate.phlRetestEpisodeId,
        phlZoneTimeframe: candidate.zoneTimeframe,
        phlZoneSide: candidate.zoneSide,
        phlDirection: candidate.direction,
        phlZoneTop: phlView.zone.zoneTop,
        phlZoneBot: phlView.zone.zoneBot,
        phlZoneWidthAtr,
        phlRetestCount: candidate.retestCount,
        phlZoneAgeBaseBars: phlView.zoneAgeBaseBars,
        phlZoneAgeNativeBars: phlView.zoneAgeHtfBars,
        touchDepthNormRaw: candidate.touchDepthNormRaw,
        touchDepthNormClamped: candidate.touchDepthNormClamped,
        closeDepthNormRaw: candidate.closeDepthNormRaw,
        closeDepthNormClamped: candidate.closeDepthNormClamped,
        entryConfirmation: candidate.entryConfirmation,
        entryConfirmationScore: candidate.entryConfirmationScore,
        entryConfirmationTimestamp: candidate.entryConfirmationTimestamp,
        activeDemandCount,
        activeSupplyCount,
        historicalDemandBreakCount,
        historicalSupplyBreakCount,
        historicalDtfxLegEndedCount,
        bestOverlapPhlToDsRatio: bestRatio,
        bestOverlapDsZoneId: bestZone ? bestZone.meta.v5ZoneId : null,
        bestOverlapDsTimeframe: bestZone ? bestZone.meta.zoneTimeframe : null,
        bestOverlapDsRetestCount: bestZone ? bestZone.retestCount : null,
        alignedActiveDsCount,
        opposedActiveDsCount,
        alignedActiveDsTfMask
    });
}

export class V5PipelineRunner {
    public readonly config: V5PipelineConfig;
    private stats: BackboneStats = createInitialBackboneStats();
    private featureState: ML1FeatureStateV6;
    private mtfState: V4MTFState | null;
    private phlState: V5PHLMultiState = createInitialV5PHLMultiState();
    private dtfxState: V5DTFXStrictCBCMultiState = createInitialV5DTFXStrictCBCMultiState();
    private readonly dtfxReducer = new V5DtfxZoneLifecycleReducer();
    private readonly outcomeTracker = new V5PhlBoundaryOutcomeTracker();
    private readonly v51LifeAccum = new V51IncrementalLifecycleAccumulator();
    private finalizationStarted = false;
    private finalized = false;

    private acceptedCount = 0;
    private featureBarOffset = 0;
    private prevWarmupTs = -1;
    private gridAnchor: number | null;
    private prevAcceptedTs = -1;

    public constructor(config: V5PipelineConfig) {
        this.config = config;
        this.featureState = createInitialML1FeatureStateV6(config.featureConfig);
        this.mtfState = config.mtfConfig ? createInitialV4MTFState(config.mtfConfig) : null;
        if (this.mtfState !== null && config.mtfConfig !== null) {
            validateV4MTFState(this.mtfState, config.mtfConfig);
        }
        this.gridAnchor = config.sourceTimestampBounds?.startTimestamp ?? null;
    }

    public getStats(): BackboneStats {
        return this.stats;
    }

    public getAcceptedCount(): number {
        return this.acceptedCount;
    }

    public getDtfxReducer(): V5DtfxZoneLifecycleReducer {
        return this.dtfxReducer;
    }

    public getPendingCandidateCount(): number {
        return (this.outcomeTracker as unknown as { pending: readonly unknown[] }).pending.length;
    }

    public getActiveSnapshotCounts(barIndex: number) {
        const dsViews = getV5DTFXActiveZoneViews(this.dtfxState, barIndex, this.config.dtfxTimeframes);
        const phlViews = getV5PHLActiveZoneViews(this.phlState, barIndex, this.config.phlTimeframes);
        return Object.freeze({
            activeDemandCount: dsViews.filter(v => v.meta.zoneSide === 'DEMAND').length,
            activeSupplyCount: dsViews.filter(v => v.meta.zoneSide === 'SUPPLY').length,
            activePhlZoneCount: phlViews.length
        });
    }

    public getHistoricalMitigatedCounts(): { readonly demand: number; readonly supply: number; readonly total: number } {
        let demand = 0;
        let supply = 0;
        for (const tf of this.config.dtfxTimeframes) {
            const st = this.dtfxState[tf];
            if (!st) {
                throw new Error(`V5 Pipeline Error: missing DTFX state for configured timeframe '${tf}'.`);
            }
            demand += st.historicalMitigatedDemandCount;
            supply += st.historicalMitigatedSupplyCount;
        }
        return Object.freeze({ demand, supply, total: demand + supply });
    }

    public getV51LifecycleAccounting(): { readonly count: number; readonly summary: V51ZoneLifecycleAccountingSummary } {
        return Object.freeze({
            count: this.v51LifeAccum.getCount(),
            summary: this.v51LifeAccum.getSummary()
        });
    }

    public toV51CandidateRow(row: V51CandidateOutcomeRow): V51CandidateOutcomeRow {
        return row;
    }

    public toV51CandidateOutcomeRow(row: V51CandidateOutcomeRow): V51CandidateOutcomeRow {
        return row;
    }

    /**
     * Advances ONLY causal Tier A (ML1FeatureEngineV6) and 3m/5m MTF aggregation
     * for Holdout warmup—never steps teachers, outcomes, or accepted export stats.
     *
     * Index & Closure Contract:
     * - `isBarClosed = true`: every warmup candle represents a closed historical 1m bar.
     * - `this.featureBarOffset`: tracks total processed warmup candles and is passed
     *   sequentially to both 1m features and 3m/5m MTF aggregation (`0 .. warmupCount - 1`),
     *   after which `stepCandle()` continues cleanly from `this.featureBarOffset + barIndex`.
     */
    public warmupCandle(rawCandle: ML1Candle): void {
        if (this.acceptedCount > 0 || this.finalizationStarted || this.finalized) {
            throw new Error('V5 Pipeline Warmup Error: warmupCandle() must be called before stepCandle().');
        }
        if (!Number.isSafeInteger(rawCandle.time) || rawCandle.time < 1e12 || !validateCandleOhlcv(rawCandle)) {
            throw new Error('V5 Pipeline Warmup Error: invalid candle OHLCV or timestamp.');
        }
        if (this.prevWarmupTs !== -1) {
            const dt = rawCandle.time - this.prevWarmupTs;
            if (dt <= 0) throw new Error('V5 Pipeline Warmup Error: non-ascending warmup timestamp.');
            if (dt % this.config.intervalMs !== 0) {
                throw new Error('V5 Pipeline Warmup Error: off-grid warmup candle.');
            }
            if (this.config.requireContiguous && dt !== this.config.intervalMs) {
                throw new Error('V5 Pipeline Warmup Error: non-contiguous warmup candle.');
            }
        }
        this.prevWarmupTs = rawCandle.time;
        const isBarClosed = true;
        const candle: ML1Candle = Object.freeze({
            time: rawCandle.time, open: rawCandle.open, high: rawCandle.high,
            low: rawCandle.low, close: rawCandle.close, volume: rawCandle.volume, isSynthetic: false as const
        });
        const featStep = stepML1FeaturesV6(candle, this.featureBarOffset, this.featureState, this.config.featureConfig);
        this.featureState = featStep.nextState;
        if (this.mtfState !== null && this.config.mtfConfig !== null) {
            this.mtfState = stepV4MTFCombined(
                candle,
                isBarClosed,
                this.mtfState,
                this.config.mtfConfig,
                this.featureBarOffset,
                { skipDeepValidation: true }
            ).nextState;
        }
        this.featureBarOffset++;
    }

    public getWarmupCandleCount(): number {
        return this.featureBarOffset;
    }

    public stepCandle(rawCandle: ML1Candle): V5PipelineBarStepOutput {
        if (this.finalizationStarted || this.finalized) {
            throw new Error('V5 Pipeline Error: cannot call stepCandle() after finalize() has started.');
        }
        const barIndex = this.acceptedCount;
        const { symbol, interval, intervalMs } = this.config;

        if (!Number.isSafeInteger(rawCandle.time) || rawCandle.time < 1e12 || !validateCandleOhlcv(rawCandle)) {
            throw new Error(`V5 Source Integrity Error: invalid OHLCV or timestamp at bar ${barIndex}.`);
        }
        if (this.prevWarmupTs !== -1 && rawCandle.time <= this.prevWarmupTs) {
            throw new Error(`V5 Source Integrity Error: candle timestamp (${rawCandle.time}) does not follow warmup end (${this.prevWarmupTs}).`);
        }
        if (this.prevAcceptedTs === -1 && this.prevWarmupTs !== -1) {
            const warmupToStartDelta = rawCandle.time - this.prevWarmupTs;
            if (warmupToStartDelta % intervalMs !== 0) {
                throw new Error(`V5 Source Integrity Error: off-grid transition from warmup to bar ${barIndex}.`);
            }
            if (this.config.requireContiguous && warmupToStartDelta !== intervalMs) {
                throw new Error(`V5 Source Integrity Error: non-contiguous transition from warmup to bar ${barIndex}.`);
            }
        }
        const anchor = this.gridAnchor ?? rawCandle.time;
        this.gridAnchor = anchor;
        const isOnGrid = (rawCandle.time - anchor) % intervalMs === 0;
        const bounds = this.config.sourceTimestampBounds;
        const isWithinRange = bounds === undefined || (rawCandle.time >= bounds.startTimestamp && rawCandle.time <= bounds.endTimestamp);
        if (!isOnGrid || !isWithinRange) {
            throw new Error(`V5 Source Integrity Error: off-grid or out-of-range candle at bar ${barIndex}.`);
        }
        if (this.prevAcceptedTs !== -1) {
            const deltaMs = rawCandle.time - this.prevAcceptedTs;
            if (deltaMs <= 0) throw new Error(`V5 Source Integrity Error: duplicate or out-of-order candle at bar ${barIndex}.`);
            if (this.config.requireContiguous && deltaMs !== intervalMs) {
                throw new Error(`V5 Source Integrity Error: non-contiguous candle at bar ${barIndex}.`);
            }
        }
        this.prevAcceptedTs = rawCandle.time;

        const candle: ML1Candle = Object.freeze({
            time: rawCandle.time,
            open: rawCandle.open,
            high: rawCandle.high,
            low: rawCandle.low,
            close: rawCandle.close,
            volume: rawCandle.volume,
            isSynthetic: false as const
        });

        // 1. Step 1m Tier A (ML1_CONFIG_D)
        const featStep = stepML1FeaturesV6(candle, this.featureBarOffset + barIndex, this.featureState, this.config.featureConfig);
        this.featureState = featStep.nextState;
        const obs = featStep.observation;
        const dataQuality = extractDataQuality(obs);

        const backboneStep = processSourceObservation(
            this.stats,
            candle.time,
            dataQuality,
            true,
            this.config.integrityPolicy,
            intervalMs,
            { isUniqueSource: true, isCandidateUniqueAccepted: true },
            { gridAnchor: anchor, isOnGrid, isWithinRange }
        );
        this.stats = backboneStep.nextStats;
        const observationId = generateObservationId(symbol, interval, candle.time, V5_DATASET_VERSION);
        const isDiscontinuity = obs.features['IsDiscontinuity'] === 1;

        // 2. Step 3m & 5m MTF Context (completed buckets only)
        let context3m: V4MTFTimeframeContext | null = null;
        let htf3mDiagnostic: V4HTFIncompleteDiagnostic | null = null;
        let context5m: V4MTFTimeframeContext | null = null;
        let htf5mDiagnostic: V4HTFIncompleteDiagnostic | null = null;
        if (this.mtfState !== null && this.config.mtfConfig !== null) {
            const combined = stepV4MTFCombined(
                candle,
                true,
                this.mtfState,
                this.config.mtfConfig,
                this.featureBarOffset + barIndex,
                { skipDeepValidation: true }
            );
            this.mtfState = combined.nextState;
            htf3mDiagnostic = this.mtfState.state3m.aggregation.lastDiagnostic;
            htf5mDiagnostic = this.mtfState.state5m.aggregation.lastDiagnostic;
            const aligned = alignV4MTFContext(
                backboneStep.observationTimestamp,
                symbol,
                this.mtfState,
                this.config.mtfConfig,
                { skipDeepValidation: true }
            );
            context3m = aligned.context3m;
            context5m = aligned.context5m;
        }

        const atr14 = obs.features['ATR_14'];
        const atrValid = obs.validity['ATR_14'] === true && Number.isFinite(atr14) && atr14 > 0;
        const atrForTeachers = atrValid ? atr14 : null;

        // 3. Censor prior-gap unfinished PHL outcomes BEFORE evaluating post-gap candle OHLC
        const completedOutcomeRows: V51CandidateOutcomeRow[] = [];
        for (const cfg of this.config.phlConfigs) {
            if (classifyV5PHLDiscontinuity(candle, this.phlState[cfg.phlTimeframe].phlV4State, cfg, isDiscontinuity).effectiveDiscontinuity) {
                completedOutcomeRows.push(...this.outcomeTracker.censorActiveTimeframeOnGap(cfg.phlTimeframe, Math.max(0, barIndex - 1), barIndex));
            }
        }

        // Advance PHL outcomes on barIndex (outcomes completed <= boundary remain valid)
        completedOutcomeRows.push(...this.outcomeTracker.stepBar(barIndex, candle));

        // 4. Step PHL (1m, 3m, 5m)
        const phlRes = stepPHLV5Multi(candle, barIndex, this.phlState, this.config.phlConfigs, isDiscontinuity, atrForTeachers);
        this.phlState = phlRes.nextState;

        // Censor any unfinished PHL candidates whose zone just terminated via BROKEN or SUPERSEDED on barIndex
        for (const pev of phlRes.lifecycleEvents) {
            if (pev.eventType === 'BROKEN' || pev.eventType === 'SUPERSEDED') {
                completedOutcomeRows.push(
                    ...this.outcomeTracker.censorZoneAtPhlBoundary(
                        pev.zoneId,
                        barIndex,
                        pev.eventType === 'BROKEN' ? 'PHL_LEG_BROKEN' : 'PHL_LEG_SUPERSEDED'
                    )
                );
            }
        }

        // 5. Step DTFX (1m, 3m, 5m) coupled to authoritative PHL leg contexts (Decision 3C + LEG_ENDED)
        const enableMitigation = this.config.enableBodyFib05Mitigation === true;
        const dtfxRes = stepDTFXStrictCBCV5Multi(
            candle,
            barIndex,
            this.dtfxState,
            this.config.dtfxConfigs,
            isDiscontinuity,
            atrForTeachers,
            phlRes.legContexts,
            { enableBodyFib05Mitigation: enableMitigation }
        );
        this.dtfxState = dtfxRes.nextState;

        // 6. Update DTFX lifecycle reducer in per-timeframe causal phase order (timeframes are independent: LEG_ENDED -> BROKEN/GAP_RESET -> CREATED -> RETESTED -> MITIGATED -> EVICTED)
        const causalDtfxEvents = [...dtfxRes.lifecycleEvents].sort(compareV5DtfxLifecycleEvents);
        this.dtfxReducer.applyEvents(causalDtfxEvents, {
            '1m': phlRes.legContexts['1m'].currentPhlLegId,
            '3m': phlRes.legContexts['3m'].currentPhlLegId,
            '5m': phlRes.legContexts['5m'].currentPhlLegId
        });

        if (enableMitigation) {
            const survivingViews = getV5DTFXActiveZoneViews(this.dtfxState, barIndex, this.config.dtfxTimeframes);
            for (const view of survivingViews) {
                if (barIndex > view.meta.createdBaseBarIndex) {
                    const mit = evaluateV5BodyMitigation({
                        zoneDirection: view.meta.zoneDirection,
                        zoneTop: view.meta.zoneTop,
                        zoneBot: view.meta.zoneBot,
                        fib05: view.meta.fib05,
                        open: candle.open,
                        close: candle.close
                    });
                    this.dtfxReducer.recordSurvivingBarBodyDepth(view.meta.v5ZoneId, mit.bodyDepthRaw, barIndex, candle.time);
                }
            }
        }

        // 7. Build Tier A baseline + causal structural snapshot (AFTER same-bar terminal transitions) & enqueue PHL candidates
        if (phlRes.retestCandidates.length > 0) {
            const tierASnapshot: V5TierAConfirmationBaseline = Object.freeze({
                tierAObservationId: observationId,
                atr14: atrValid ? atr14 : 0,
                exhaustion14: obs.features['Exhaustion_14'] ?? 0,
                exhaustion14Valid: obs.validity['Exhaustion_14'] === true,
                exhaustion20: obs.features['Exhaustion_20'] ?? 0,
                exhaustion20Valid: obs.validity['Exhaustion_20'] === true,
                vcsRatio360: obs.features['VolumeCandleSize_Ratio_360'] ?? 0,
                vcsZScore360: obs.features['VolumeCandleSize_ZScore_360'] ?? 0,
                vcsRegime360: obs.features['VolumeCandleSize_Regime_360'] ?? 0,
                vcsValid: obs.validity['VolumeCandleSize_Ratio_360'] === true,
                vamCenterDistAtr: obs.features['VAM_Center_Dist_ATR'] ?? 0,
                vamSlope3Atr: obs.features['VAM_Slope_3_ATR'] ?? 0,
                vamEfficiency: obs.features['VAM_Efficiency'] ?? 0,
                vamAdx14: obs.features['VAM_ADX_14'] ?? 0,
                vamDiSpread14: obs.features['VAM_DI_Spread_14'] ?? 0,
                vamRsi14: obs.features['VAM_RSI_14'] ?? 0,
                vamTrend: obs.features['VAM_Trend'] ?? 0,
                vamValid: obs.validity['VAM_Signal'] === true,
                sma20DistAtr: obs.features['SMA_20_Distance'] ?? 0,
                sma50DistAtr: obs.features['SMA_50_Distance'] ?? 0,
                sma200DistAtr: obs.features['SMA_200_Distance'] ?? 0,
                sma20Above50: obs.features['SMA_20_Above_SMA_50'] ?? 0,
                sma50Above200: obs.features['SMA_50_Above_SMA_200'] ?? 0,
                smaValid:
                    obs.validity['SMA_20_Distance'] === true &&
                    obs.validity['SMA_50_Distance'] === true &&
                    obs.validity['SMA_200_Distance'] === true,
                macdLineAtr: obs.features['MACD_Line_ATR'] ?? 0,
                macdSignalAtr: obs.features['MACD_Signal_ATR'] ?? 0,
                macdHistAtr: obs.features['MACD_Hist_ATR'] ?? 0,
                macdValid: obs.validity['MACD_Signal_ATR'] === true,
                bbWidth20: obs.features['BB_Width_20'] ?? 0,
                bbPctB20: obs.features['BB_PctB_20'] ?? 0,
                bbValid: obs.validity['BB_Width_20'] === true,
                context3mAvailable: context3m?.isAvailable === true,
                context3mStatus: context3m?.availabilityStatus ?? 'UNAVAILABLE',
                context5mAvailable: context5m?.isAvailable === true,
                context5mStatus: context5m?.availabilityStatus ?? 'UNAVAILABLE'
            });

            const mitCounts = enableMitigation
                ? this.getHistoricalMitigatedCounts()
                : { demand: 0, supply: 0, total: 0 };
            for (const cand of phlRes.retestCandidates) {
                const structural = buildV5CausalStructuralSnapshot({
                    candidate: cand,
                    phlState: this.phlState,
                    dtfxState: this.dtfxState,
                    barIndex,
                    atr14: atrForTeachers
                });
                assertV5RepresentationZeroTierCLeakage([
                    ...Object.keys(tierASnapshot),
                    ...Object.keys(structural)
                ]);
                this.outcomeTracker.enqueueCandidate(
                    cand,
                    symbol,
                    interval,
                    tierASnapshot,
                    structural,
                    atrValid,
                    mitCounts.demand,
                    mitCounts.supply
                );
            }
        }

        const lifecycleEvents = [...phlRes.lifecycleEvents, ...(enableMitigation ? causalDtfxEvents : dtfxRes.lifecycleEvents)];
        let v51LifecycleEvents: readonly V51ZoneLifecycleRecord[] | undefined;
        let v51CompletedOutcomeRows: readonly V51CandidateOutcomeRow[] | undefined;
        if (enableMitigation) {
            const converted = lifecycleEvents.map(ev => {
                const v51Rec = toV51LifecycleRecord(ev);
                this.v51LifeAccum.push(v51Rec);
                return v51Rec;
            });
            v51LifecycleEvents = Object.freeze(converted);
            v51CompletedOutcomeRows = Object.freeze(completedOutcomeRows);
        }
        const terminatedZoneSummaries = enableMitigation
            ? this.dtfxReducer.drainTerminatedV51ZoneSummaries()
            : Object.freeze([]);
        this.acceptedCount++;

        return {
            acceptedBarIndex: barIndex,
            observationId,
            sourceTimestamp: candle.time,
            observationTimestamp: backboneStep.observationTimestamp,
            candle,
            dataQuality,
            observation: obs,
            context3m,
            htf3mDiagnostic,
            context5m,
            htf5mDiagnostic,
            phlLegContexts: phlRes.legContexts,
            lifecycleEvents: Object.freeze(lifecycleEvents),
            ...(enableMitigation ? { v51LifecycleEvents, v51CompletedOutcomeRows } : {}),
            terminatedZoneSummaries,
            newCandidates: phlRes.retestCandidates,
            completedOutcomeRows: Object.freeze(completedOutcomeRows)
        };
    }

    public finalize(): {
        readonly trailingOutcomeRows: readonly V51CandidateOutcomeRow[];
        readonly v51TrailingOutcomeRows?: readonly V51CandidateOutcomeRow[];
        readonly trailingZoneSummaries: readonly V5DtfxZoneSummaryRecord[];
        readonly candidateAccounting: V5CandidateOutcomeAccounting;
        readonly dtfxReducerSummary: V5DtfxReducerSummary;
        readonly dtfxReductionRecords: readonly V5DtfxZoneReductionRecord[];
        readonly dtfxV51Summary?: V51DtfxReducerSummary;
        readonly dtfxZoneSummaries?: readonly V5DtfxZoneSummaryRecord[];
        readonly v51LifeAccounting?: V51ZoneLifecycleAccountingSummary;
    } {
        if (this.finalizationStarted || this.finalized) {
            throw new Error('V5 Pipeline Error: finalize() has already started or completed.');
        }
        this.finalizationStarted = true;
        const enableMitigation = this.config.enableBodyFib05Mitigation === true;
        if (this.acceptedCount === 0) {
            if (enableMitigation) {
                const trailingZoneSummaries = this.dtfxReducer.drainTerminatedV51ZoneSummaries();
                const dtfxV51Summary = this.dtfxReducer.getV51Summary();
                const dtfxZoneSummaries = this.dtfxReducer.getV51ZoneSummaries();
                const lifeAcct = this.getV51LifecycleAccounting().summary;
                if (dtfxV51Summary.zonesCompletedMitigated !== lifeAcct.dtfxMitigatedCount ||
                    dtfxZoneSummaries.filter(s => s.is_mitigated).length !== lifeAcct.dtfxMitigatedCount ||
                    dtfxZoneSummaries.length !== dtfxV51Summary.totalZonesCreated ||
                    this.getHistoricalMitigatedCounts().total !== lifeAcct.dtfxMitigatedCount) {
                    throw new Error('V5.1 Finalize Reconciliation Error: empty stream mitigation accounting mismatch.');
                }
                this.finalized = true;
                return Object.freeze({
                    trailingOutcomeRows: Object.freeze([]),
                    v51TrailingOutcomeRows: Object.freeze([]),
                    trailingZoneSummaries,
                    candidateAccounting: this.outcomeTracker.finalizeEmptyAccounting(),
                    dtfxReducerSummary: dtfxV51Summary,
                    dtfxReductionRecords: this.dtfxReducer.getAllRecords(),
                    dtfxV51Summary,
                    dtfxZoneSummaries,
                    v51LifeAccounting: lifeAcct
                });
            }
            this.finalized = true;
            return Object.freeze({
                trailingOutcomeRows: Object.freeze([]),
                trailingZoneSummaries: Object.freeze([]),
                candidateAccounting: this.outcomeTracker.finalizeEmptyAccounting(),
                dtfxReducerSummary: this.dtfxReducer.getSummary(),
                dtfxReductionRecords: this.dtfxReducer.getAllRecords()
            });
        }
        const lastBarIndex = this.acceptedCount - 1;
        this.dtfxReducer.finalizeEndOfStream(lastBarIndex, enableMitigation ? this.prevAcceptedTs : undefined);
        const outFin = this.outcomeTracker.finalizeEndOfStream(lastBarIndex);

        if (enableMitigation) {
            const trailingZoneSummaries = this.dtfxReducer.drainTerminatedV51ZoneSummaries();
            const dtfxV51Summary = this.dtfxReducer.getV51Summary();
            const dtfxZoneSummaries = this.dtfxReducer.getV51ZoneSummaries();
            const lifeAcct = this.getV51LifecycleAccounting().summary;
            if (dtfxV51Summary.zonesCompletedMitigated !== lifeAcct.dtfxMitigatedCount ||
                dtfxZoneSummaries.filter(s => s.is_mitigated).length !== lifeAcct.dtfxMitigatedCount ||
                dtfxZoneSummaries.length !== dtfxV51Summary.totalZonesCreated ||
                this.getHistoricalMitigatedCounts().total !== lifeAcct.dtfxMitigatedCount) {
                throw new Error(
                    `V5.1 Finalize Reconciliation Error: mitigation counts disagree (summary=${dtfxV51Summary.zonesCompletedMitigated}, lifecycle=${lifeAcct.dtfxMitigatedCount}, teacher=${this.getHistoricalMitigatedCounts().total}).`
                );
            }
            const v51TrailingOutcomeRows = outFin.remainingRows;
            this.finalized = true;
            return Object.freeze({
                trailingOutcomeRows: outFin.remainingRows,
                v51TrailingOutcomeRows,
                trailingZoneSummaries,
                candidateAccounting: outFin.accounting,
                dtfxReducerSummary: dtfxV51Summary,
                dtfxReductionRecords: this.dtfxReducer.getAllRecords(),
                dtfxV51Summary,
                dtfxZoneSummaries,
                v51LifeAccounting: lifeAcct
            });
        }

        this.finalized = true;
        return Object.freeze({
            trailingOutcomeRows: outFin.remainingRows,
            trailingZoneSummaries: Object.freeze([]),
            candidateAccounting: outFin.accounting,
            dtfxReducerSummary: this.dtfxReducer.getSummary(),
            dtfxReductionRecords: this.dtfxReducer.getAllRecords()
        });
    }
}
