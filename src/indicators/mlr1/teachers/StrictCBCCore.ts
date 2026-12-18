import type { V5PHLLifecycleEvent } from './ProtectedHighsLowsTeacher';

export const STRICT_CBC_ZIGZAG_TEACHER_VERSION = 'StrictCBCZigZag_v1';

export interface StrictZigZagPivot {
    id: number;
    barIndex: number;
    time: number;
    price: number;
    type: 'high' | 'low';
    label: 'HH' | 'LH' | 'HL' | 'LL';
    confirmedBarIndex: number;
}

export interface StrictZigZagLeg {
    from: StrictZigZagPivot;
    to: StrictZigZagPivot;
    direction: 'up' | 'down';
}

/**
 * Lightweight candle interface for the pure state machine
 */
export interface StrictCBCCandle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
}

/**
 * Full internal state required to causally step the Strict CBC state machine
 */
export interface StrictCBCState {
    anchorHigh: number;
    anchorLow: number;
    isBullish: boolean;
    phaseHigh: number;
    phaseHighIdx: number;
    phaseHighTime: number;
    phaseLow: number;
    phaseLowIdx: number;
    phaseLowTime: number;
    lastHighPrice: number | null;
    lastLowPrice: number | null;
    nextPivotId: number;
}

/**
 * Milestone 1: Point-in-Time Teacher Snapshot per candle.
 * Guaranteed zero forward lookahead or historical backfilling.
 */
export interface StrictCBCCandleTeacher {
    barIndex: number;
    timestamp: number;
    trend: 1 | -1;

    anchorHigh: number;
    anchorLow: number;

    candidateType: 'high' | 'low';
    candidatePrice: number;
    candidateBarIndex: number;
    candidateAgeBars: number;

    confirmedPivotEvent: 1 | -1 | 0;
    confirmedPivotId: number;                           // 0 if none
    confirmedPivotPrice: number;                        // 0 if none
    confirmedPivotBarIndex: number;                     // -1 if none
    confirmedPivotConfirmedBarIndex: number;            // -1 if none
    confirmedPivotLabel: 'HH' | 'LH' | 'HL' | 'LL' | 'NONE';
    confirmedPivotLagBars: number;                      // 0 if none
}

/**
 * Factory for initial state on bar 0
 */
export function createInitialStrictCBCState(candle0: StrictCBCCandle): StrictCBCState {
    return {
        anchorHigh: candle0.high,
        anchorLow: candle0.low,
        isBullish: true,
        phaseHigh: candle0.high,
        phaseHighIdx: 0,
        phaseHighTime: candle0.time,
        phaseLow: candle0.low,
        phaseLowIdx: 0,
        phaseLowTime: candle0.time,
        lastHighPrice: null,
        lastLowPrice: null,
        nextPivotId: 1
    };
}

/**
 * Pure Single-Bar Transition Function:
 * Preserves the exact order of operations:
 * 1. Checks flip condition against existing anchors.
 * 2. Updates phase extreme (allowing flip candle's own extreme to be confirmed).
 * 3. Confirms pivot and resets opposite phase on flip.
 * 4. Advances anchors on continuation or flip.
 * 5. Returns post-transition point-in-time candidate snapshot.
 */
export function stepStrictCBC(
    candle: StrictCBCCandle,
    barIndex: number,
    state: StrictCBCState
): {
    nextState: StrictCBCState;
    teacher: StrictCBCCandleTeacher;
    confirmedPivot: StrictZigZagPivot | null;
} {
    if (barIndex === 0) {
        const initialState = createInitialStrictCBCState(candle);
        return {
            nextState: initialState,
            teacher: {
                barIndex: 0,
                timestamp: candle.time,
                trend: 1,
                anchorHigh: candle.high,
                anchorLow: candle.low,
                candidateType: 'high',
                candidatePrice: candle.high,
                candidateBarIndex: 0,
                candidateAgeBars: 0,
                confirmedPivotEvent: 0,
                confirmedPivotId: 0,
                confirmedPivotPrice: 0,
                confirmedPivotBarIndex: -1,
                confirmedPivotConfirmedBarIndex: -1,
                confirmedPivotLabel: 'NONE',
                confirmedPivotLagBars: 0
            },
            confirmedPivot: null
        };
    }

    const isBuy = candle.close > candle.open;
    const isSell = candle.close < candle.open;

    const bearishFlip = state.isBullish && isSell && (candle.close < state.anchorLow);
    const bullishFlip = !state.isBullish && isBuy && (candle.close > state.anchorHigh);

    let phaseHigh = state.phaseHigh;
    let phaseHighIdx = state.phaseHighIdx;
    let phaseHighTime = state.phaseHighTime;

    let phaseLow = state.phaseLow;
    let phaseLowIdx = state.phaseLowIdx;
    let phaseLowTime = state.phaseLowTime;

    // Preserved sequence: update active extreme prior to processing flip
    if (state.isBullish) {
        if (candle.high > phaseHigh) {
            phaseHigh = candle.high;
            phaseHighIdx = barIndex;
            phaseHighTime = candle.time;
        }
    } else {
        if (candle.low < phaseLow) {
            phaseLow = candle.low;
            phaseLowIdx = barIndex;
            phaseLowTime = candle.time;
        }
    }

    let isBullish = state.isBullish;
    let lastHighPrice = state.lastHighPrice;
    let lastLowPrice = state.lastLowPrice;
    let nextPivotId = state.nextPivotId;

    let confirmedPivot: StrictZigZagPivot | null = null;
    let confirmedPivotEvent: 1 | -1 | 0 = 0;
    let confirmedPivotId = 0;
    let confirmedPivotPrice = 0;
    let confirmedPivotBarIndex = -1;
    let confirmedPivotConfirmedBarIndex = -1;
    let confirmedPivotLabel: 'HH' | 'LH' | 'HL' | 'LL' | 'NONE' = 'NONE';
    let confirmedPivotLagBars = 0;

    if (bearishFlip) {
        isBullish = false;
        const label: 'HH' | 'LH' = (lastHighPrice === null || phaseHigh >= lastHighPrice) ? 'HH' : 'LH';
        lastHighPrice = phaseHigh;

        confirmedPivot = {
            id: nextPivotId++,
            barIndex: phaseHighIdx,
            time: phaseHighTime,
            price: phaseHigh,
            type: 'high',
            label,
            confirmedBarIndex: barIndex
        };

        confirmedPivotEvent = 1;
        confirmedPivotId = confirmedPivot.id;
        confirmedPivotPrice = phaseHigh;
        confirmedPivotBarIndex = phaseHighIdx;
        confirmedPivotConfirmedBarIndex = barIndex;
        confirmedPivotLabel = label;
        confirmedPivotLagBars = barIndex - phaseHighIdx;

        // Post-transition contraction phase begins immediately on this candle's low
        phaseLow = candle.low;
        phaseLowIdx = barIndex;
        phaseLowTime = candle.time;
    } else if (bullishFlip) {
        isBullish = true;
        const label: 'LL' | 'HL' = (lastLowPrice === null || phaseLow <= lastLowPrice) ? 'LL' : 'HL';
        lastLowPrice = phaseLow;

        confirmedPivot = {
            id: nextPivotId++,
            barIndex: phaseLowIdx,
            time: phaseLowTime,
            price: phaseLow,
            type: 'low',
            label,
            confirmedBarIndex: barIndex
        };

        confirmedPivotEvent = -1;
        confirmedPivotId = confirmedPivot.id;
        confirmedPivotPrice = phaseLow;
        confirmedPivotBarIndex = phaseLowIdx;
        confirmedPivotConfirmedBarIndex = barIndex;
        confirmedPivotLabel = label;
        confirmedPivotLagBars = barIndex - phaseLowIdx;

        // Post-transition expansion phase begins immediately on this candle's high
        phaseHigh = candle.high;
        phaseHighIdx = barIndex;
        phaseHighTime = candle.time;
    }

    let anchorHigh = state.anchorHigh;
    let anchorLow = state.anchorLow;
    const validContinuation = (isBullish && candle.close > anchorHigh) || (!isBullish && candle.close < anchorLow);
    if (validContinuation || bearishFlip || bullishFlip) {
        anchorHigh = candle.high;
        anchorLow = candle.low;
    }

    const candidateType: 'high' | 'low' = isBullish ? 'high' : 'low';
    const candidatePrice = isBullish ? phaseHigh : phaseLow;
    const candidateBarIndex = isBullish ? phaseHighIdx : phaseLowIdx;
    const candidateAgeBars = barIndex - candidateBarIndex;

    const nextState: StrictCBCState = {
        anchorHigh,
        anchorLow,
        isBullish,
        phaseHigh,
        phaseHighIdx,
        phaseHighTime,
        phaseLow,
        phaseLowIdx,
        phaseLowTime,
        lastHighPrice,
        lastLowPrice,
        nextPivotId
    };

    const teacher: StrictCBCCandleTeacher = {
        barIndex,
        timestamp: candle.time,
        trend: isBullish ? 1 : -1,
        anchorHigh,
        anchorLow,
        candidateType,
        candidatePrice,
        candidateBarIndex,
        candidateAgeBars,
        confirmedPivotEvent,
        confirmedPivotId,
        confirmedPivotPrice,
        confirmedPivotBarIndex,
        confirmedPivotConfirmedBarIndex,
        confirmedPivotLabel,
        confirmedPivotLagBars
    };

    return { nextState, teacher, confirmedPivot };
}

/**
 * Pure discontinuity-aware StrictCBC wrapper.
 * Resets anchor/phase state and prevPivot on discontinuity while keeping nextPivotId strictly monotonic.
 */
export function stepStrictCBCWithReset(
    candle: StrictCBCCandle,
    barIndex: number,
    previousState: StrictCBCState | null,
    previousPivot: StrictZigZagPivot | null,
    isDiscontinuity: boolean
): {
    readonly nextState: StrictCBCState;
    readonly confirmedPivot: StrictZigZagPivot | null;
    readonly prevPivotForEvent: StrictZigZagPivot | null;
    readonly nextPrevPivot: StrictZigZagPivot | null;
} {
    if (barIndex === 0 || previousState === null || isDiscontinuity) {
        const nextPivotId = previousState ? previousState.nextPivotId : 1;
        const resetState: StrictCBCState = {
            ...createInitialStrictCBCState(candle),
            phaseHighIdx: barIndex,
            phaseLowIdx: barIndex,
            nextPivotId
        };
        return {
            nextState: resetState,
            confirmedPivot: null,
            prevPivotForEvent: null,
            nextPrevPivot: null
        };
    }

    const stepRes = stepStrictCBC(candle, barIndex, previousState);
    return {
        nextState: stepRes.nextState,
        confirmedPivot: stepRes.confirmedPivot,
        prevPivotForEvent: previousPivot,
        nextPrevPivot: stepRes.confirmedPivot ?? previousPivot
    };
}

// =========================================================================
// Pure StrictCBC-PHL (PB=True) & Decision 3C DTFX Sub-Candle Engine
// =========================================================================

export type ChronosLargeCandleSplitMode = 'Off' | '0.40% (Synth3)' | '1.00% (Synth3)';

export interface StrictCbcSubCandle {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
}

export interface StrictCbcFormingBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly barCount: number;
}

export interface StrictCbcPhlLegActive {
    readonly zoneId: string;
    readonly dir: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly startBar: number;
    readonly swingCount: number;
    readonly wasOutsideSinceLastEvent: boolean;
    readonly lastRetestBar: number;
}

export interface StrictCbcPhlEngineState {
    phlCbcState: StrictCBCState | null;
    phlPrevPivot: StrictZigZagPivot | null;
    phlSubIdx: number;
    phlPhaseHighBar: number;
    phlPhaseLowBar: number;
    bull: boolean | null;
    ph: { price: number; barIndex: number } | null;
    pl: { price: number; barIndex: number } | null;
    pbFromHigh: { price: number | null; valid: boolean };
    pbFromLow: { price: number | null; valid: boolean };
    lastHigh: { price: number; barIndex: number } | null;
    lastLow: { price: number; barIndex: number } | null;
    trackHigh: { price: number; barIndex: number } | null;
    trackLow: { price: number; barIndex: number } | null;
    activePhl: StrictCbcPhlLegActive | null;
    zoneSeq: number;

    dtfxCbcState: StrictCBCState | null;
    dtfxPrevPivot: StrictZigZagPivot | null;
    dtfxSubIdx: number;
    dtfxPhaseHighBar: number;
    dtfxPhaseLowBar: number;
    dtfxZoneSeq: number;
    legT: { price: number; barIndex: number } | null;
    legB: { price: number; barIndex: number } | null;
    legDir: 1 | -1 | 0;
    legTDir: 1 | -1 | 0;
    legBosUpCheck: boolean;
    legBosDownCheck: boolean;
    legPhaseHigh: number | null;
    legPhaseLow: number | null;
    prevSubClose: number | null;

    formingBucket: StrictCbcFormingBucket | null;
}

export function createInitialStrictCbcPhlState(): StrictCbcPhlEngineState {
    return {
        phlCbcState: null,
        phlPrevPivot: null,
        phlSubIdx: 0,
        phlPhaseHighBar: 0,
        phlPhaseLowBar: 0,
        bull: null,
        ph: null,
        pl: null,
        pbFromHigh: { price: null, valid: false },
        pbFromLow: { price: null, valid: false },
        lastHigh: null,
        lastLow: null,
        trackHigh: null,
        trackLow: null,
        activePhl: null,
        zoneSeq: 0,
        dtfxCbcState: null,
        dtfxPrevPivot: null,
        dtfxSubIdx: 0,
        dtfxPhaseHighBar: 0,
        dtfxPhaseLowBar: 0,
        dtfxZoneSeq: 0,
        legT: null,
        legB: null,
        legDir: 0,
        legTDir: 0,
        legBosUpCheck: false,
        legBosDownCheck: false,
        legPhaseHigh: null,
        legPhaseLow: null,
        prevSubClose: null,
        formingBucket: null
    };
}

export function cloneStrictCbcPhlState(src: StrictCbcPhlEngineState): StrictCbcPhlEngineState {
    return {
        phlCbcState: src.phlCbcState ? { ...src.phlCbcState } : null,
        phlPrevPivot: src.phlPrevPivot ? { ...src.phlPrevPivot } : null,
        phlSubIdx: src.phlSubIdx,
        phlPhaseHighBar: src.phlPhaseHighBar,
        phlPhaseLowBar: src.phlPhaseLowBar,
        bull: src.bull,
        ph: src.ph ? { ...src.ph } : null,
        pl: src.pl ? { ...src.pl } : null,
        pbFromHigh: { ...src.pbFromHigh },
        pbFromLow: { ...src.pbFromLow },
        lastHigh: src.lastHigh ? { ...src.lastHigh } : null,
        lastLow: src.lastLow ? { ...src.lastLow } : null,
        trackHigh: src.trackHigh ? { ...src.trackHigh } : null,
        trackLow: src.trackLow ? { ...src.trackLow } : null,
        activePhl: src.activePhl ? { ...src.activePhl } : null,
        zoneSeq: src.zoneSeq,
        dtfxCbcState: src.dtfxCbcState ? { ...src.dtfxCbcState } : null,
        dtfxPrevPivot: src.dtfxPrevPivot ? { ...src.dtfxPrevPivot } : null,
        dtfxSubIdx: src.dtfxSubIdx,
        dtfxPhaseHighBar: src.dtfxPhaseHighBar,
        dtfxPhaseLowBar: src.dtfxPhaseLowBar,
        dtfxZoneSeq: src.dtfxZoneSeq,
        legT: src.legT ? { ...src.legT } : null,
        legB: src.legB ? { ...src.legB } : null,
        legDir: src.legDir,
        legTDir: src.legTDir,
        legBosUpCheck: src.legBosUpCheck,
        legBosDownCheck: src.legBosDownCheck,
        legPhaseHigh: src.legPhaseHigh,
        legPhaseLow: src.legPhaseLow,
        prevSubClose: src.prevSubClose,
        formingBucket: src.formingBucket ? { ...src.formingBucket } : null
    };
}

export function splitLarge5mCandleInto3Synth(params: {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly splitMode: ChronosLargeCandleSplitMode;
}): readonly StrictCbcSubCandle[] {
    const { time, open, high, low, close, peakChartBar, troughChartBar, splitMode } = params;
    const minPct = splitMode === '0.40% (Synth3)' ? 0.0040 : splitMode === '1.00% (Synth3)' ? 0.0100 : Infinity;
    const rngPct = open > 0 ? (high - low) / open : 0;

    if (rngPct < minPct) {
        return [{ time, open, high, low, close, peakChartBar, troughChartBar }];
    }

    if (close >= open) {
        const step = (close - open) / 3;
        const m1 = open + step;
        const m2 = open + 2 * step;
        return [
            { time, open, high: Math.max(open, m1), low, close: m1, peakChartBar, troughChartBar },
            { time, open: m1, high: Math.max(m1, m2), low: Math.min(m1, m2), close: m2, peakChartBar, troughChartBar },
            { time, open: m2, high, low: Math.min(m2, close), close, peakChartBar, troughChartBar }
        ];
    }

    const step = (open - close) / 3;
    const m1 = open - step;
    const m2 = open - 2 * step;
    return [
        { time, open, high, low: Math.min(open, m1), close: m1, peakChartBar, troughChartBar },
        { time, open: m1, high: Math.max(m1, m2), low: Math.min(m1, m2), close: m2, peakChartBar, troughChartBar },
        { time, open: m2, high: Math.max(m2, close), low, close, peakChartBar, troughChartBar }
    ];
}

export function stepStrictCbcSingleSubBar(params: {
    readonly st: StrictCbcPhlEngineState;
    readonly sub: StrictCbcSubCandle;
    readonly chartBarIdx: number;
    readonly chartTimeMs: number;
    readonly chartHigh: number;
    readonly chartLow: number;
    readonly chartClose: number;
    readonly symbol?: string;
}): {
    readonly phlCreatedEvent: V5PHLLifecycleEvent | null;
    readonly phlTerminated: { readonly zoneId: string; readonly status: 'BROKEN' | 'SUPERSEDED' } | null;
    readonly phlCreatedInfo: {
        readonly zoneId: string;
        readonly dir: 1 | -1;
        readonly top: number;
        readonly bot: number;
        readonly breakType: 'BOS' | 'MSS';
        readonly brokenPrice: number;
        readonly sourceBar: number;
        readonly protPrice: number;
        readonly protBar: number;
        readonly swingCount: number;
        readonly isExhaustion: boolean;
    } | null;
    readonly dtfxCreated: {
        readonly zoneId: string;
        readonly phlLegId: string;
        readonly dir: 1 | -1;
        readonly top: number;
        readonly bot: number;
        readonly fib05: number;
        readonly isChoch: boolean;
        readonly startBar: number;
    } | null;
    readonly flipTriggered: {
        readonly phlZoneId: string;
        readonly dtfxZoneId: string;
        readonly dir: 1 | -1;
        readonly zoneTop: number;
        readonly zoneBot: number;
        readonly swingCount: number;
    } | null;
} {
    const { st, sub, chartBarIdx, chartTimeMs, chartHigh, chartLow, chartClose } = params;
    const sym = (typeof params.symbol === 'string' && params.symbol.trim().length > 0)
        ? params.symbol.trim()
        : 'SOLUSDT';
    const candle: StrictCBCCandle = {
        time: sub.time,
        open: sub.open,
        high: sub.high,
        low: sub.low,
        close: sub.close
    };

    // 1. Step StrictCBC for PHL pivots (with useValidPullbacks = true)
    const phlIdx = st.phlSubIdx;
    const phlCbcRes = stepStrictCBCWithReset(candle, phlIdx, st.phlCbcState, st.phlPrevPivot, phlIdx === 0);
    st.phlCbcState = phlCbcRes.nextState;
    if (phlCbcRes.confirmedPivot) st.phlPrevPivot = phlCbcRes.confirmedPivot;
    st.phlSubIdx = phlIdx + 1;

    if (st.phlCbcState.phaseHighIdx === phlIdx) st.phlPhaseHighBar = sub.peakChartBar;
    if (st.phlCbcState.phaseLowIdx === phlIdx) st.phlPhaseLowBar = sub.troughChartBar;

    const pivP = phlCbcRes.confirmedPivot;
    if (pivP) {
        if (pivP.type === 'low') {
            const pBar = pivP.barIndex === phlIdx ? sub.troughChartBar : st.phlPhaseLowBar;
            st.phlPhaseHighBar = sub.peakChartBar;
            if (st.pl === null) {
                st.pl = { price: pivP.price, barIndex: pBar };
                st.pbFromLow = { price: sub.high, valid: false };
                if (st.lastLow === null || pivP.price < st.lastLow.price) {
                    st.lastLow = { price: pivP.price, barIndex: pBar };
                }
            }
            const pbOk = st.pbFromHigh.valid;
            const replaceLow =
                st.trackLow === null ||
                pivP.price < st.trackLow.price ||
                (st.lastHigh !== null && (st.trackLow === null || st.lastHigh.barIndex >= st.trackLow.barIndex));
            if (replaceLow && pbOk) {
                st.trackLow = { price: pivP.price, barIndex: pBar };
            }
        } else {
            const pBar = pivP.barIndex === phlIdx ? sub.peakChartBar : st.phlPhaseHighBar;
            st.phlPhaseLowBar = sub.troughChartBar;
            if (st.ph === null) {
                st.ph = { price: pivP.price, barIndex: pBar };
                st.pbFromHigh = { price: sub.low, valid: false };
                if (st.lastHigh === null || pivP.price > st.lastHigh.price) {
                    st.lastHigh = { price: pivP.price, barIndex: pBar };
                }
            }
            const pbOk = st.pbFromLow.valid;
            const replaceHigh =
                st.trackHigh === null ||
                pivP.price > st.trackHigh.price ||
                (st.lastLow !== null && (st.trackHigh === null || st.lastLow.barIndex >= st.trackHigh.barIndex));
            if (replaceHigh && pbOk) {
                st.trackHigh = { price: pivP.price, barIndex: pBar };
            }
        }
    }

    if (st.pbFromHigh.price !== null && !st.pbFromHigh.valid && sub.close < st.pbFromHigh.price) {
        st.pbFromHigh.valid = true;
    }
    if (st.pbFromLow.price !== null && !st.pbFromLow.valid && sub.close > st.pbFromLow.price) {
        st.pbFromLow.valid = true;
    }

    let phlTerminated: { zoneId: string; status: 'BROKEN' | 'SUPERSEDED' } | null = null;
    if (st.activePhl !== null) {
        const broke = st.activePhl.dir === 1
            ? sub.close < st.activePhl.bot
            : sub.close > st.activePhl.top;
        if (broke) {
            phlTerminated = { zoneId: st.activePhl.zoneId, status: 'BROKEN' };
            st.activePhl = null;
            st.legT = null;
            st.legB = null;
            st.legDir = 0;
            st.legTDir = 0;
            st.legBosUpCheck = false;
            st.legBosDownCheck = false;
            st.legPhaseHigh = null;
            st.legPhaseLow = null;
        }
    }

    let phlCreatedEvent: V5PHLLifecycleEvent | null = null;
    let phlCreatedInfo: {
        zoneId: string;
        dir: 1 | -1;
        top: number;
        bot: number;
        breakType: 'BOS' | 'MSS';
        brokenPrice: number;
        sourceBar: number;
        protPrice: number;
        protBar: number;
        swingCount: number;
        isExhaustion: boolean;
    } | null = null;

    const phPre = st.ph;
    const plPre = st.pl;
    if (phPre !== null && sub.close > phPre.price) {
        const isBos = st.bull === true;
        st.bull = true;
        st.ph = null;
        st.pl = null;
        if (st.trackLow !== null) {
            st.pl = { ...st.trackLow };
            st.lastHigh = null;
            const zoneTop = phPre.price;
            const zoneBot = st.pl.price;
            if (zoneTop > zoneBot) {
                if (st.activePhl !== null) {
                    phlTerminated = { zoneId: st.activePhl.zoneId, status: 'SUPERSEDED' };
                }
                st.zoneSeq++;
                const zoneId = `CBC_PHL_5m_BULL_${st.zoneSeq}_${chartTimeMs}`;
                const swingCount = isBos && st.activePhl?.dir === 1
                    ? Math.min(6, st.activePhl.swingCount + 1)
                    : 1;
                const breakType: 'BOS' | 'MSS' = isBos ? 'BOS' : 'MSS';
                st.activePhl = {
                    zoneId,
                    dir: 1,
                    top: zoneTop,
                    bot: zoneBot,
                    startBar: chartBarIdx,
                    swingCount,
                    wasOutsideSinceLastEvent: chartClose > zoneTop,
                    lastRetestBar: -1
                };
                phlCreatedInfo = {
                    zoneId,
                    dir: 1,
                    top: zoneTop,
                    bot: zoneBot,
                    breakType,
                    brokenPrice: phPre.price,
                    sourceBar: phPre.barIndex,
                    protPrice: st.pl.price,
                    protBar: st.pl.barIndex,
                    swingCount,
                    isExhaustion: swingCount >= 5
                };
                phlCreatedEvent = {
                    lifecycleId: `${zoneId}:CREATED:${chartBarIdx}`,
                    zoneId,
                    symbol: sym,
                    source: 'PHL',
                    zoneTimeframe: '5m',
                    zoneSide: 'PHL_BUY_ZONE',
                    zoneDirection: 'bull',
                    eventType: 'CREATED',
                    eventDirection: 'bull',
                    zoneActivity: 'ACTIVE',
                    eventRole: 'ZONE_LIFECYCLE',
                    outcomeEligible: false,
                    retestCount: 0,
                    retestEpisodeId: null,
                    zoneTop,
                    zoneBot,
                    createdSourceTimestamp: chartTimeMs,
                    createdConfirmationTimestamp: chartTimeMs,
                    confirmationTimestamp: chartTimeMs,
                    createdBaseBarIndex: chartBarIdx,
                    confirmationBaseBarIndex: chartBarIdx,
                    createdNativeBarIndex: phlIdx,
                    confirmationNativeBarIndex: phlIdx,
                    zoneAgeBaseBars: 0,
                    zoneAgeNativeBars: 0,
                    touchDepthNormRaw: null,
                    touchDepthNormClamped: null,
                    closeDepthNormRaw: 0,
                    closeDepthNormClamped: 0,
                    atr14Valid: true,
                    zoneWidthAtr: null,
                    supersededByZoneId: null,
                    phlLegId: null,
                    breakType,
                    previousLevelPrice: phPre.price,
                    previousLevelBaseBarIndex: phPre.barIndex,
                    previousLevelTimestamp: chartTimeMs,
                    protectedLevelPrice: st.pl.price,
                    protectedLevelBaseBarIndex: st.pl.barIndex,
                    protectedLevelTimestamp: chartTimeMs,
                    touchExtremePrice: null,
                    eventClosePrice: sub.close
                };
                st.legT = null;
                st.legB = null;
                st.legDir = 0;
                st.legTDir = 0;
                st.legBosUpCheck = false;
                st.legBosDownCheck = false;
                st.legPhaseHigh = null;
                st.legPhaseLow = null;
            }
        }
    } else if (plPre !== null && sub.close < plPre.price) {
        const isBos = st.bull === false;
        st.bull = false;
        st.ph = null;
        st.pl = null;
        if (st.trackHigh !== null) {
            st.ph = { ...st.trackHigh };
            st.lastLow = null;
            const zoneTop = st.ph.price;
            const zoneBot = plPre.price;
            if (zoneTop > zoneBot) {
                if (st.activePhl !== null) {
                    phlTerminated = { zoneId: st.activePhl.zoneId, status: 'SUPERSEDED' };
                }
                st.zoneSeq++;
                const zoneId = `CBC_PHL_5m_BEAR_${st.zoneSeq}_${chartTimeMs}`;
                const swingCount = isBos && st.activePhl?.dir === -1
                    ? Math.min(6, st.activePhl.swingCount + 1)
                    : 1;
                const breakType: 'BOS' | 'MSS' = isBos ? 'BOS' : 'MSS';
                st.activePhl = {
                    zoneId,
                    dir: -1,
                    top: zoneTop,
                    bot: zoneBot,
                    startBar: chartBarIdx,
                    swingCount,
                    wasOutsideSinceLastEvent: chartClose < zoneBot,
                    lastRetestBar: -1
                };
                phlCreatedInfo = {
                    zoneId,
                    dir: -1,
                    top: zoneTop,
                    bot: zoneBot,
                    breakType,
                    brokenPrice: plPre.price,
                    sourceBar: plPre.barIndex,
                    protPrice: st.ph.price,
                    protBar: st.ph.barIndex,
                    swingCount,
                    isExhaustion: swingCount >= 5
                };
                phlCreatedEvent = {
                    lifecycleId: `${zoneId}:CREATED:${chartBarIdx}`,
                    zoneId,
                    symbol: sym,
                    source: 'PHL',
                    zoneTimeframe: '5m',
                    zoneSide: 'PHL_SELL_ZONE',
                    zoneDirection: 'bear',
                    eventType: 'CREATED',
                    eventDirection: 'bear',
                    zoneActivity: 'ACTIVE',
                    eventRole: 'ZONE_LIFECYCLE',
                    outcomeEligible: false,
                    retestCount: 0,
                    retestEpisodeId: null,
                    zoneTop,
                    zoneBot,
                    createdSourceTimestamp: chartTimeMs,
                    createdConfirmationTimestamp: chartTimeMs,
                    confirmationTimestamp: chartTimeMs,
                    createdBaseBarIndex: chartBarIdx,
                    confirmationBaseBarIndex: chartBarIdx,
                    createdNativeBarIndex: phlIdx,
                    confirmationNativeBarIndex: phlIdx,
                    zoneAgeBaseBars: 0,
                    zoneAgeNativeBars: 0,
                    touchDepthNormRaw: null,
                    touchDepthNormClamped: null,
                    closeDepthNormRaw: 0,
                    closeDepthNormClamped: 0,
                    atr14Valid: true,
                    zoneWidthAtr: null,
                    supersededByZoneId: null,
                    phlLegId: null,
                    breakType,
                    previousLevelPrice: plPre.price,
                    previousLevelBaseBarIndex: plPre.barIndex,
                    previousLevelTimestamp: chartTimeMs,
                    protectedLevelPrice: st.ph.price,
                    protectedLevelBaseBarIndex: st.ph.barIndex,
                    protectedLevelTimestamp: chartTimeMs,
                    touchExtremePrice: null,
                    eventClosePrice: sub.close
                };
                st.legT = null;
                st.legB = null;
                st.legDir = 0;
                st.legTDir = 0;
                st.legBosUpCheck = false;
                st.legBosDownCheck = false;
                st.legPhaseHigh = null;
                st.legPhaseLow = null;
            }
        }
    }

    // 2. Step continuous StrictCBC for leg-scoped 5m DTFX (Decision 3C)
    const dtfxIdx = st.dtfxSubIdx;
    const dtfxCbcRes = stepStrictCBCWithReset(candle, dtfxIdx, st.dtfxCbcState, st.dtfxPrevPivot, dtfxIdx === 0);
    st.dtfxCbcState = dtfxCbcRes.nextState;
    if (dtfxCbcRes.confirmedPivot) st.dtfxPrevPivot = dtfxCbcRes.confirmedPivot;
    st.dtfxSubIdx = dtfxIdx + 1;

    if (st.dtfxCbcState.phaseHighIdx === dtfxIdx) st.dtfxPhaseHighBar = sub.peakChartBar;
    if (st.dtfxCbcState.phaseLowIdx === dtfxIdx) st.dtfxPhaseLowBar = sub.troughChartBar;

    let dtfxCreated: {
        zoneId: string;
        phlLegId: string;
        dir: 1 | -1;
        top: number;
        bot: number;
        fib05: number;
        isChoch: boolean;
        startBar: number;
    } | null = null;
    let flipTriggered: {
        phlZoneId: string;
        dtfxZoneId: string;
        dir: 1 | -1;
        zoneTop: number;
        zoneBot: number;
        swingCount: number;
    } | null = null;

    const pivD = dtfxCbcRes.confirmedPivot;
    if (pivD) {
        if (pivD.type === 'high') {
            const dBar = pivD.barIndex === dtfxIdx ? sub.peakChartBar : st.dtfxPhaseHighBar;
            st.dtfxPhaseLowBar = sub.troughChartBar;
            if (st.activePhl !== null && dBar >= st.activePhl.startBar) {
                st.legT = { price: pivD.price, barIndex: dBar };
                st.legBosUpCheck = true;
                st.legDir = -1;
            }
        } else {
            const dBar = pivD.barIndex === dtfxIdx ? sub.troughChartBar : st.dtfxPhaseLowBar;
            st.dtfxPhaseHighBar = sub.peakChartBar;
            if (st.activePhl !== null && dBar >= st.activePhl.startBar) {
                st.legB = { price: pivD.price, barIndex: dBar };
                st.legBosDownCheck = true;
                st.legDir = 1;
            }
        }
    }

    if (st.activePhl !== null) {
        st.legPhaseHigh = st.legPhaseHigh === null ? sub.high : Math.max(st.legPhaseHigh, sub.high);
        st.legPhaseLow = st.legPhaseLow === null ? sub.low : Math.min(st.legPhaseLow, sub.low);

        if (dtfxIdx > 0 && st.prevSubClose !== null) {
            const xUp = st.legT !== null && st.prevSubClose <= st.legT.price && sub.close > st.legT.price;
            const xDn = st.legB !== null && st.prevSubClose >= st.legB.price && sub.close < st.legB.price;
            const cUp = xUp && st.legTDir <= 0;
            const cDn = xDn && st.legTDir >= 0;
            if (cUp) st.legTDir = 1;
            if (cDn) st.legTDir = -1;
            const bUp = xUp && st.legBosUpCheck && st.legTDir >= 0;
            const bDn = xDn && st.legBosDownCheck && st.legTDir <= 0;

            if ((bUp || cUp) && st.legT !== null) {
                st.legBosUpCheck = false;
                const zBot = st.legDir === -1 ? st.legPhaseLow : (st.legB !== null ? st.legB.price : st.legPhaseLow);
                if (zBot !== null && st.legT.price > zBot) {
                    st.dtfxZoneSeq++;
                    const dZoneId = `CBC_DTFX_5m_BULL_${st.dtfxZoneSeq}_${chartTimeMs}`;
                    const top = st.legT.price;
                    dtfxCreated = {
                        zoneId: dZoneId,
                        phlLegId: st.activePhl.zoneId,
                        dir: 1,
                        top,
                        bot: zBot,
                        fib05: zBot + (top - zBot) * 0.5,
                        isChoch: cUp,
                        startBar: st.legT.barIndex
                    };
                }
            } else if ((bDn || cDn) && st.legB !== null) {
                st.legBosDownCheck = false;
                const zTop = st.legDir === 1 ? st.legPhaseHigh : (st.legT !== null ? st.legT.price : st.legPhaseHigh);
                if (zTop !== null && zTop > st.legB.price) {
                    st.dtfxZoneSeq++;
                    const dZoneId = `CBC_DTFX_5m_BEAR_${st.dtfxZoneSeq}_${chartTimeMs}`;
                    const bot = st.legB.price;
                    dtfxCreated = {
                        zoneId: dZoneId,
                        phlLegId: st.activePhl.zoneId,
                        dir: -1,
                        top: zTop,
                        bot,
                        fib05: zTop - (zTop - bot) * 0.5,
                        isChoch: cDn,
                        startBar: st.legB.barIndex
                    };
                }
            }

            if (
                dtfxCreated !== null &&
                dtfxCreated.dir === st.activePhl.dir &&
                chartHigh >= st.activePhl.bot &&
                chartLow <= st.activePhl.top
            ) {
                flipTriggered = {
                    phlZoneId: st.activePhl.zoneId,
                    dtfxZoneId: dtfxCreated.zoneId,
                    dir: dtfxCreated.dir,
                    zoneTop: dtfxCreated.top,
                    zoneBot: dtfxCreated.bot,
                    swingCount: st.activePhl.swingCount
                };
            }
        }
    }

    st.prevSubClose = sub.close;
    return { phlCreatedEvent, phlTerminated, phlCreatedInfo, dtfxCreated, flipTriggered };
}
