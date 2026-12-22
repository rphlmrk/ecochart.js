import type { ML1Candle } from '../ML1FeatureTypes';
import {
    cloneStrictCbcDtfxStandaloneState,
    createInitialStrictCbcDtfxStandaloneState,
    resetStrictCbcDtfxLegScope,
    splitLarge5mCandleInto3Synth,
    stepStrictCbcDtfxSubBar,
    stepStrictCBCWithReset,
    type ChronosLargeCandleSplitMode,
    type StrictCbcDtfxStandaloneState,
    type StrictCBCCandle,
    type StrictCBCState,
    type StrictZigZagPivot
} from './StrictCBCCore';
import {
    buildV5DtfxRetestEpisodeId,
    buildV5ZoneId,
    buildV5ZoneLifecycleId,
    computeV5DepthMetrics,
    evaluateV5BodyMitigation,
    validateV5ZoneLifecycleRecord,
    type V5Direction,
    type V5DTFXLifecycleEventType,
    type V5ZoneActivityState,
    type V5ZoneTimeframe,
    type V5ZoneLifecycleRecord
} from '../pipeline/V5OutcomeContracts';
import type { V5PHLLegContext, V5PHLMultiLegContext } from './ProtectedHighsLowsTeacher';

export type DTFXStrictCBCTimeframe = '1m' | '3m' | '5m' | '15m';

export type DTFXStrictCBCEventType =
    | 'DTFX_CBC_DEMAND_CREATED'
    | 'DTFX_CBC_SUPPLY_CREATED'
    | 'DTFX_CBC_DEMAND_RETEST'
    | 'DTFX_CBC_SUPPLY_RETEST';

export const DTFX_STRICTCBC_TIMEFRAME_MS: Readonly<Record<DTFXStrictCBCTimeframe, number>> = {
    '1m': 60_000,
    '3m': 180_000,
    '5m': 300_000,
    '15m': 900_000
};

export interface DTFXStrictCBCStructuralContext {
    readonly zoneTimeframe: DTFXStrictCBCTimeframe;
    readonly zoneId: number;
    readonly zoneStatus: 'CREATED' | 'RETESTED';
    readonly isChoch: boolean;
    readonly retestCount: number;
    readonly zoneCreatedSourceBarIndex: number;
    readonly zoneCreatedConfirmationBarIndex: number;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly fib03: number;
    readonly fib05: number;
    readonly fib07: number;
    readonly atr14Valid: boolean;
    readonly zoneWidthAtr: number | null;
    readonly fib05DistAtr: number | null;
}

export interface DTFXStrictCBCTeacherEvent {
    readonly strategyId: 'DTFX_STRICTCBC';
    readonly strategyVersion: 'DTFX_STRICTCBC_v1';
    readonly symbol: string;
    readonly timeframe: string;
    readonly eventType: DTFXStrictCBCEventType;
    readonly eventDirection: 'bull' | 'bear';
    readonly eventDiscriminator: string;
    readonly sourceBarIndex: number;
    readonly sourceTimestamp: number;
    readonly confirmationBarIndex: number;
    readonly confirmationTimestamp: number;
    readonly zoneTimeframe: DTFXStrictCBCTimeframe;
    readonly structuralContext: DTFXStrictCBCStructuralContext;
}

export interface DTFXStrictCBCConfig {
    readonly symbol: string;
    readonly baseTimeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneTimeframe: DTFXStrictCBCTimeframe;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
    readonly maxActiveZones: number;
    readonly maxRetestsPerZone: number;
    readonly emitRetests: boolean;
    readonly largeCandleSplit: ChronosLargeCandleSplitMode;
}

export interface DTFXStrictCBCActiveZone {
    readonly zoneId: number;
    readonly direction: 'bull' | 'bear';
    readonly isChoch: boolean;
    readonly createdSourceBarIndex: number;
    readonly createdSourceTimestamp: number;
    readonly createdConfirmationBarIndex: number;
    readonly createdConfirmationTimestamp: number;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly fib03: number;
    readonly fib05: number;
    readonly fib07: number;
    readonly retestCount: number;
    readonly wasOutsideSinceLastEvent: boolean;
    readonly lastRetestBarIndex: number;
}

interface FormingHtfBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly peakChartTime: number;
    readonly troughChartBar: number;
    readonly troughChartTime: number;
    readonly lastCandleTime: number;
    readonly barCount: number;
    readonly isCorrupt: boolean;
}

interface ChartAnchor {
    readonly bar: number;
    readonly time: number;
}

interface PivotBound {
    readonly price: number;
    readonly bar: number;
    readonly time: number;
}

export interface DTFXStrictCBCState {
    readonly cbcState: StrictCBCState | null;
    readonly prevPivot: StrictZigZagPivot | null;
    readonly htfBarIndex: number;
    readonly formingBucket: FormingHtfBucket | null;
    readonly phaseHighChart: ChartAnchor | null;
    readonly phaseLowChart: ChartAnchor | null;
    readonly dir: 1 | -1 | 0;
    readonly tDir: 1 | -1 | 0;
    readonly t: PivotBound | null;
    readonly b: PivotBound | null;
    readonly bosUpCheck: boolean;
    readonly bosDownCheck: boolean;
    readonly prevHtfClose: number | null;
    readonly nextZoneId: number;
    readonly activeZones: readonly DTFXStrictCBCActiveZone[];
    readonly lastProcessedTimestamp: number | null;
    readonly lastProcessedBarIndex: number | null;
}

function parseTimeframeToMs(tf: string): number {
    const match = /^([1-9]\d*)(m|h|d)$/.exec(tf.trim());
    if (!match) {
        throw new Error(`Unsupported baseTimeframe format '${tf}'. Expected e.g. '1m', '3m', '5m', '15m', '1h'.`);
    }
    const count = Number(match[1]);
    const unitMs = match[2] === 'm' ? 60_000 : match[2] === 'h' ? 3_600_000 : 86_400_000;
    return count * unitMs;
}

export function createDefaultDTFXStrictCBCConfig(
    symbol: string,
    baseTimeframe: string,
    baseIntervalMs: number,
    zoneTimeframe: DTFXStrictCBCTimeframe,
    options?: {
        maxActiveZones?: number;
        maxRetestsPerZone?: number;
        emitRetests?: boolean;
        largeCandleSplit?: ChronosLargeCandleSplitMode;
    }
): DTFXStrictCBCConfig {
    if (typeof symbol !== 'string' || symbol.trim().length === 0) {
        throw new Error('symbol must be a non-empty string.');
    }
    if (typeof baseTimeframe !== 'string' || baseTimeframe.trim().length === 0) {
        throw new Error('baseTimeframe must be a non-empty string.');
    }
    if (!Number.isSafeInteger(baseIntervalMs) || baseIntervalMs <= 0) {
        throw new Error(`Invalid baseIntervalMs: ${baseIntervalMs}`);
    }
    const parsedBaseMs = parseTimeframeToMs(baseTimeframe);
    if (parsedBaseMs !== baseIntervalMs) {
        throw new Error(
            `Config Error: baseTimeframe '${baseTimeframe}' (${parsedBaseMs}ms) does not match baseIntervalMs (${baseIntervalMs}ms).`
        );
    }

    const zoneIntervalMs = DTFX_STRICTCBC_TIMEFRAME_MS[zoneTimeframe];
    if (!zoneIntervalMs) {
        throw new Error(`Unsupported zoneTimeframe: ${String(zoneTimeframe)}`);
    }
    if (zoneIntervalMs < baseIntervalMs || zoneIntervalMs % baseIntervalMs !== 0) {
        throw new Error(
            `zoneTimeframe (${zoneTimeframe}=${zoneIntervalMs}ms) must be an integer multiple of baseIntervalMs (${baseIntervalMs}ms).`
        );
    }

    const maxActiveZones = options?.maxActiveZones ?? 20;
    const maxRetestsPerZone = options?.maxRetestsPerZone ?? 3;
    if (!Number.isSafeInteger(maxActiveZones) || maxActiveZones < 1) {
        throw new Error(`maxActiveZones must be a positive integer, got ${maxActiveZones}`);
    }
    if (!Number.isSafeInteger(maxRetestsPerZone) || maxRetestsPerZone < 0) {
        throw new Error(`maxRetestsPerZone must be a non-negative integer, got ${maxRetestsPerZone}`);
    }

    return {
        symbol,
        baseTimeframe,
        baseIntervalMs,
        zoneTimeframe,
        zoneIntervalMs,
        expectedBarsPerBucket: zoneIntervalMs / baseIntervalMs,
        maxActiveZones,
        maxRetestsPerZone,
        emitRetests: options?.emitRetests ?? true,
        largeCandleSplit: options?.largeCandleSplit ?? 'Off'
    };
}

export function createInitialDTFXStrictCBCState(): DTFXStrictCBCState {
    return {
        cbcState: null,
        prevPivot: null,
        htfBarIndex: 0,
        formingBucket: null,
        phaseHighChart: null,
        phaseLowChart: null,
        dir: 0,
        tDir: 0,
        t: null,
        b: null,
        bosUpCheck: false,
        bosDownCheck: false,
        prevHtfClose: null,
        nextZoneId: 1,
        activeZones: [],
        lastProcessedTimestamp: null,
        lastProcessedBarIndex: null
    };
}

function validateInputBoundary(
    candle: ML1Candle,
    barIndex: number,
    state: DTFXStrictCBCState,
    config: DTFXStrictCBCConfig
): void {
    if (!Number.isSafeInteger(barIndex) || barIndex < 0) {
        throw new Error(`Chronology Error: barIndex must be a non-negative safe integer, got ${barIndex}`);
    }
    if (state.lastProcessedBarIndex === null) {
        if (barIndex !== 0) {
            throw new Error(`Chronology Error: initial barIndex must be 0, got ${barIndex}`);
        }
    } else if (barIndex !== state.lastProcessedBarIndex + 1) {
        throw new Error(
            `Chronology Error: barIndex must increment by 1 (expected ${state.lastProcessedBarIndex + 1}, got ${barIndex})`
        );
    }

    if (!Number.isSafeInteger(candle.time) || candle.time <= 0) {
        throw new Error(`Chronology Error: invalid candle timestamp ${candle.time}`);
    }
    if (candle.time % config.baseIntervalMs !== 0) {
        throw new Error(
            `Grid Error: candle timestamp ${candle.time} is not aligned to baseIntervalMs=${config.baseIntervalMs}`
        );
    }
    if (state.lastProcessedTimestamp !== null && candle.time <= state.lastProcessedTimestamp) {
        throw new Error(
            `Chronology Error: out-of-order or duplicate timestamp ${candle.time} <= ${state.lastProcessedTimestamp}`
        );
    }

    if (
        !Number.isFinite(candle.open) || candle.open <= 0 ||
        !Number.isFinite(candle.high) || candle.high <= 0 ||
        !Number.isFinite(candle.low) || candle.low <= 0 ||
        !Number.isFinite(candle.close) || candle.close <= 0 ||
        !Number.isFinite(candle.volume) || candle.volume < 0 ||
        candle.high < candle.low ||
        candle.high < Math.max(candle.open, candle.close) ||
        candle.low > Math.min(candle.open, candle.close)
    ) {
        throw new Error(`OHLCV Error: invalid candle geometry at barIndex=${barIndex}, time=${candle.time}`);
    }
}

function computeZoneFibs(top: number, bot: number, direction: 'bull' | 'bear') {
    const rng = direction === 'bull' ? (top - bot) : (bot - top);
    const anchor = direction === 'bull' ? bot : top;
    return {
        fib03: anchor + rng * 0.3,
        fib05: anchor + rng * 0.5,
        fib07: anchor + rng * 0.7
    };
}

function computeAtrMetrics(
    zoneTop: number,
    zoneBot: number,
    fib05: number,
    closePrice: number,
    atr14: number | null
): { atr14Valid: boolean; zoneWidthAtr: number | null; fib05DistAtr: number | null } {
    const atr14Valid = atr14 !== null && Number.isFinite(atr14) && atr14 > 0;
    if (!atr14Valid) {
        return { atr14Valid: false, zoneWidthAtr: null, fib05DistAtr: null };
    }
    return {
        atr14Valid: true,
        zoneWidthAtr: Math.abs(zoneTop - zoneBot) / atr14,
        fib05DistAtr: Math.abs(closePrice - fib05) / atr14
    };
}

function makeZoneEvent(
    config: DTFXStrictCBCConfig,
    zone: DTFXStrictCBCActiveZone,
    status: 'CREATED' | 'RETESTED',
    confirmationBarIndex: number,
    confirmationTimestamp: number,
    closePrice: number,
    atr14: number | null
): DTFXStrictCBCTeacherEvent {
    const eventType: DTFXStrictCBCEventType =
        zone.direction === 'bull'
            ? (status === 'CREATED' ? 'DTFX_CBC_DEMAND_CREATED' : 'DTFX_CBC_DEMAND_RETEST')
            : (status === 'CREATED' ? 'DTFX_CBC_SUPPLY_CREATED' : 'DTFX_CBC_SUPPLY_RETEST');

    const { atr14Valid, zoneWidthAtr, fib05DistAtr } = computeAtrMetrics(
        zone.zoneTop,
        zone.zoneBot,
        zone.fib05,
        closePrice,
        atr14
    );

    // Globally unique across symbol, base timeframe, zone timeframe, direction, and immutable UTC timestamps
    const discSuffix = status === 'CREATED' ? 'C' : `R${zone.retestCount}`;
    const eventDiscriminator = [
        config.symbol,
        config.baseTimeframe,
        config.zoneTimeframe,
        zone.direction,
        zone.createdSourceTimestamp,
        zone.createdConfirmationTimestamp,
        discSuffix
    ].join(':');

    return {
        strategyId: 'DTFX_STRICTCBC',
        strategyVersion: 'DTFX_STRICTCBC_v1',
        symbol: config.symbol,
        timeframe: config.baseTimeframe,
        eventType,
        eventDirection: zone.direction,
        eventDiscriminator,
        sourceBarIndex: zone.createdSourceBarIndex,
        sourceTimestamp: zone.createdSourceTimestamp,
        confirmationBarIndex,
        confirmationTimestamp,
        zoneTimeframe: config.zoneTimeframe,
        structuralContext: {
            zoneTimeframe: config.zoneTimeframe,
            zoneId: zone.zoneId,
            zoneStatus: status,
            isChoch: zone.isChoch,
            retestCount: zone.retestCount,
            zoneCreatedSourceBarIndex: zone.createdSourceBarIndex,
            zoneCreatedConfirmationBarIndex: zone.createdConfirmationBarIndex,
            zoneTop: zone.zoneTop,
            zoneBot: zone.zoneBot,
            fib03: zone.fib03,
            fib05: zone.fib05,
            fib07: zone.fib07,
            atr14Valid,
            zoneWidthAtr,
            fib05DistAtr
        }
    };
}

function stepCompletedHtfBucket(
    completedBucket: FormingHtfBucket,
    confirmChartBarIndex: number,
    confirmChartTimestamp: number,
    atr14: number | null,
    config: DTFXStrictCBCConfig,
    prevState: {
        cbcState: StrictCBCState | null;
        prevPivot: StrictZigZagPivot | null;
        htfBarIndex: number;
        phaseHighChart: ChartAnchor | null;
        phaseLowChart: ChartAnchor | null;
        dir: 1 | -1 | 0;
        tDir: 1 | -1 | 0;
        t: PivotBound | null;
        b: PivotBound | null;
        bosUpCheck: boolean;
        bosDownCheck: boolean;
        prevHtfClose: number | null;
        nextZoneId: number;
        activeZones: DTFXStrictCBCActiveZone[];
    }
): {
    nextState: DTFXStrictCBCState;
    createdEvents: DTFXStrictCBCTeacherEvent[];
    confirmedPivot: StrictZigZagPivot | null;
} {
    const htfCandle: StrictCBCCandle = {
        time: completedBucket.bucketStart,
        open: completedBucket.open,
        high: completedBucket.high,
        low: completedBucket.low,
        close: completedBucket.close
    };

    const htfIdx = prevState.htfBarIndex;
    const isFreshInit = prevState.cbcState === null;
    const cbcStep = stepStrictCBCWithReset(htfCandle, htfIdx, prevState.cbcState, prevState.prevPivot, isFreshInit);
    const cbcState = cbcStep.nextState;

    let phaseHighChart: ChartAnchor = prevState.phaseHighChart ?? {
        bar: completedBucket.peakChartBar,
        time: completedBucket.peakChartTime
    };
    let phaseLowChart: ChartAnchor = prevState.phaseLowChart ?? {
        bar: completedBucket.troughChartBar,
        time: completedBucket.troughChartTime
    };

    let dir = prevState.dir;
    let tDir = prevState.tDir;
    let t = prevState.t;
    let b = prevState.b;
    let bosUpCheck = prevState.bosUpCheck;
    let bosDownCheck = prevState.bosDownCheck;
    let nextZoneId = prevState.nextZoneId;
    const activeZones = [...prevState.activeZones];
    const createdEvents: DTFXStrictCBCTeacherEvent[] = [];

    const rawPivot = cbcStep.confirmedPivot;
    let mappedPivot: StrictZigZagPivot | null = null;

    if (rawPivot) {
        if (rawPivot.type === 'high') {
            const pivotBar = rawPivot.barIndex === htfIdx ? completedBucket.peakChartBar : phaseHighChart.bar;
            const pivotTime = rawPivot.barIndex === htfIdx ? completedBucket.peakChartTime : phaseHighChart.time;
            mappedPivot = {
                ...rawPivot,
                barIndex: pivotBar,
                time: pivotTime,
                confirmedBarIndex: confirmChartBarIndex
            };
            t = { price: rawPivot.price, bar: pivotBar, time: pivotTime };
            bosUpCheck = true;
            dir = -1;
            phaseLowChart = { bar: completedBucket.troughChartBar, time: completedBucket.troughChartTime };
        } else {
            const pivotBar = rawPivot.barIndex === htfIdx ? completedBucket.troughChartBar : phaseLowChart.bar;
            const pivotTime = rawPivot.barIndex === htfIdx ? completedBucket.troughChartTime : phaseLowChart.time;
            mappedPivot = {
                ...rawPivot,
                barIndex: pivotBar,
                time: pivotTime,
                confirmedBarIndex: confirmChartBarIndex
            };
            b = { price: rawPivot.price, bar: pivotBar, time: pivotTime };
            bosDownCheck = true;
            dir = 1;
            phaseHighChart = { bar: completedBucket.peakChartBar, time: completedBucket.peakChartTime };
        }
    } else {
        if (cbcState.phaseHighIdx === htfIdx) {
            phaseHighChart = { bar: completedBucket.peakChartBar, time: completedBucket.peakChartTime };
        }
        if (cbcState.phaseLowIdx === htfIdx) {
            phaseLowChart = { bar: completedBucket.troughChartBar, time: completedBucket.troughChartTime };
        }
    }

    if (htfIdx > 0 && prevState.prevHtfClose !== null) {
        const prevClose = prevState.prevHtfClose;
        const currClose = completedBucket.close;

        const crossoverUp = t !== null && prevClose <= t.price && currClose > t.price;
        const crossunderDown = b !== null && prevClose >= b.price && currClose < b.price;

        const chochUp = crossoverUp && tDir <= 0;
        const chochDown = crossunderDown && tDir >= 0;

        if (chochUp) tDir = 1;
        if (chochDown) tDir = -1;

        const bosUp = crossoverUp && bosUpCheck && tDir >= 0;
        const bosDown = crossunderDown && bosDownCheck && tDir <= 0;

        if ((bosUp || chochUp) && t !== null) {
            bosUpCheck = false;
            const zoneTop = t.price;
            const zoneBot = dir === -1 ? cbcState.phaseLow : (b !== null ? b.price : cbcState.phaseLow);
            if (zoneTop > zoneBot) {
                const { fib03, fib05, fib07 } = computeZoneFibs(zoneTop, zoneBot, 'bull');
                const newZone: DTFXStrictCBCActiveZone = {
                    zoneId: nextZoneId++,
                    direction: 'bull',
                    isChoch: chochUp,
                    createdSourceBarIndex: t.bar,
                    createdSourceTimestamp: t.time,
                    createdConfirmationBarIndex: confirmChartBarIndex,
                    createdConfirmationTimestamp: confirmChartTimestamp,
                    zoneTop,
                    zoneBot,
                    fib03,
                    fib05,
                    fib07,
                    retestCount: 0,
                    wasOutsideSinceLastEvent: completedBucket.close > zoneTop,
                    lastRetestBarIndex: -1
                };
                activeZones.push(newZone);
                while (activeZones.length > config.maxActiveZones) {
                    activeZones.shift();
                }
                createdEvents.push(
                    makeZoneEvent(
                        config,
                        newZone,
                        'CREATED',
                        confirmChartBarIndex,
                        confirmChartTimestamp,
                        completedBucket.close,
                        atr14
                    )
                );
            }
        }

        if ((bosDown || chochDown) && b !== null) {
            bosDownCheck = false;
            const zoneTop = dir === 1 ? cbcState.phaseHigh : (t !== null ? t.price : cbcState.phaseHigh);
            const zoneBot = b.price;
            if (zoneTop > zoneBot) {
                const { fib03, fib05, fib07 } = computeZoneFibs(zoneTop, zoneBot, 'bear');
                const newZone: DTFXStrictCBCActiveZone = {
                    zoneId: nextZoneId++,
                    direction: 'bear',
                    isChoch: chochDown,
                    createdSourceBarIndex: b.bar,
                    createdSourceTimestamp: b.time,
                    createdConfirmationBarIndex: confirmChartBarIndex,
                    createdConfirmationTimestamp: confirmChartTimestamp,
                    zoneTop,
                    zoneBot,
                    fib03,
                    fib05,
                    fib07,
                    retestCount: 0,
                    wasOutsideSinceLastEvent: completedBucket.close < zoneBot,
                    lastRetestBarIndex: -1
                };
                activeZones.push(newZone);
                while (activeZones.length > config.maxActiveZones) {
                    activeZones.shift();
                }
                createdEvents.push(
                    makeZoneEvent(
                        config,
                        newZone,
                        'CREATED',
                        confirmChartBarIndex,
                        confirmChartTimestamp,
                        completedBucket.close,
                        atr14
                    )
                );
            }
        }
    }

    return {
        nextState: {
            cbcState,
            prevPivot: rawPivot ?? prevState.prevPivot,
            htfBarIndex: htfIdx + 1,
            formingBucket: null,
            phaseHighChart,
            phaseLowChart,
            dir,
            tDir,
            t,
            b,
            bosUpCheck,
            bosDownCheck,
            prevHtfClose: completedBucket.close,
            nextZoneId,
            activeZones,
            lastProcessedTimestamp: confirmChartTimestamp,
            lastProcessedBarIndex: confirmChartBarIndex
        },
        createdEvents,
        confirmedPivot: mappedPivot
    };
}

/**
 * Pure causal streaming step for DTFX (StrictCBC) on a grid-aligned base feed.
 * Gap / Continuity Contract:
 *   - Enforces internal consecutive base-timestamp continuity (`candle.time === lastProcessedTimestamp + baseIntervalMs`)
 *     independently of `isDiscontinuity`.
 *   - Any missing candle (at a bucket boundary, inside a bucket, or in 1m mode) clears `activeZones`,
 *     resets StrictCBC/MSS state, and seeds a new bucket ONLY if the candle sits at a bucket start.
 */
export function stepDTFXStrictCBC(
    candle: ML1Candle,
    barIndex: number,
    state: DTFXStrictCBCState,
    config: DTFXStrictCBCConfig,
    isDiscontinuity: boolean,
    atr14: number | null
): {
    readonly nextState: DTFXStrictCBCState;
    readonly events: readonly DTFXStrictCBCTeacherEvent[];
    readonly confirmedPivot: StrictZigZagPivot | null;
} {
    validateInputBoundary(candle, barIndex, state, config);

    const bucketStart = Math.floor(candle.time / config.zoneIntervalMs) * config.zoneIntervalMs;

    // 1. Internal Base-Grid Continuity + Explicit Discontinuity Check (BEFORE any retest evaluation)
    const hasMissingBaseCandle =
        state.lastProcessedTimestamp !== null &&
        candle.time !== state.lastProcessedTimestamp + config.baseIntervalMs;
    const effectiveDiscontinuity = isDiscontinuity || hasMissingBaseCandle;

    if (effectiveDiscontinuity) {
        const clean = createInitialDTFXStrictCBCState();
        if (config.expectedBarsPerBucket === 1) {
            const singleBucket: FormingHtfBucket = {
                bucketStart: candle.time,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                peakChartBar: barIndex,
                peakChartTime: candle.time,
                troughChartBar: barIndex,
                troughChartTime: candle.time,
                lastCandleTime: candle.time,
                barCount: 1,
                isCorrupt: false
            };
            const stepped = stepCompletedHtfBucket(singleBucket, barIndex, candle.time, atr14, config, {
                cbcState: null,
                prevPivot: null,
                htfBarIndex: 0,
                phaseHighChart: null,
                phaseLowChart: null,
                dir: 0,
                tDir: 0,
                t: null,
                b: null,
                bosUpCheck: false,
                bosDownCheck: false,
                prevHtfClose: null,
                nextZoneId: state.nextZoneId,
                activeZones: []
            });
            return { nextState: stepped.nextState, events: [], confirmedPivot: null };
        }

        // HTF mode: seed a new bucket ONLY if this post-gap candle starts cleanly on a bucket boundary
        const startsOnBucket = candle.time === bucketStart;
        return {
            nextState: {
                ...clean,
                nextZoneId: state.nextZoneId,
                lastProcessedTimestamp: candle.time,
                lastProcessedBarIndex: barIndex,
                formingBucket: startsOnBucket
                    ? {
                        bucketStart,
                        open: candle.open,
                        high: candle.high,
                        low: candle.low,
                        close: candle.close,
                        peakChartBar: barIndex,
                        peakChartTime: candle.time,
                        troughChartBar: barIndex,
                        troughChartTime: candle.time,
                        lastCandleTime: candle.time,
                        barCount: 1,
                        isCorrupt: false
                    }
                    : null
            },
            events: [],
            confirmedPivot: null
        };
    }

    // 2. Defense-in-Depth Corrupt/Abandoned Bucket Check
    let cbcState = state.cbcState;
    let prevPivot = state.prevPivot;
    let htfBarIndex = state.htfBarIndex;
    let phaseHighChart = state.phaseHighChart;
    let phaseLowChart = state.phaseLowChart;
    let dir = state.dir;
    let tDir = state.tDir;
    let t = state.t;
    let b = state.b;
    let bosUpCheck = state.bosUpCheck;
    let bosDownCheck = state.bosDownCheck;
    let prevHtfClose = state.prevHtfClose;
    let activeBucket = state.formingBucket;
    let activeZonesSource: readonly DTFXStrictCBCActiveZone[] = state.activeZones;

    if (activeBucket !== null && bucketStart > activeBucket.bucketStart) {
        cbcState = null;
        prevPivot = null;
        htfBarIndex = 0;
        phaseHighChart = null;
        phaseLowChart = null;
        dir = 0;
        tDir = 0;
        t = null;
        b = null;
        bosUpCheck = false;
        bosDownCheck = false;
        prevHtfClose = null;
        activeZonesSource = [];
        activeBucket = null;
    }

    // 3. Causal 1m Retests & Invalidation on Surviving Active Zones
    const emittedEvents: DTFXStrictCBCTeacherEvent[] = [];
    const updatedZones: DTFXStrictCBCActiveZone[] = [];

    for (const z of activeZonesSource) {
        if (z.direction === 'bull') {
            if (candle.close < z.zoneBot) continue;
            const touchedZone = candle.low <= z.zoneTop;
            const outsideNow = candle.low > z.zoneTop;

            if (
                config.emitRetests &&
                touchedZone &&
                z.wasOutsideSinceLastEvent &&
                z.retestCount < config.maxRetestsPerZone &&
                barIndex > z.createdConfirmationBarIndex &&
                barIndex > z.lastRetestBarIndex
            ) {
                const nextZone: DTFXStrictCBCActiveZone = {
                    ...z,
                    retestCount: z.retestCount + 1,
                    wasOutsideSinceLastEvent: false,
                    lastRetestBarIndex: barIndex
                };
                emittedEvents.push(makeZoneEvent(config, nextZone, 'RETESTED', barIndex, candle.time, candle.close, atr14));
                updatedZones.push(nextZone);
            } else {
                updatedZones.push({
                    ...z,
                    wasOutsideSinceLastEvent: z.wasOutsideSinceLastEvent || outsideNow
                });
            }
        } else {
            if (candle.close > z.zoneTop) continue;
            const touchedZone = candle.high >= z.zoneBot;
            const outsideNow = candle.high < z.zoneBot;

            if (
                config.emitRetests &&
                touchedZone &&
                z.wasOutsideSinceLastEvent &&
                z.retestCount < config.maxRetestsPerZone &&
                barIndex > z.createdConfirmationBarIndex &&
                barIndex > z.lastRetestBarIndex
            ) {
                const nextZone: DTFXStrictCBCActiveZone = {
                    ...z,
                    retestCount: z.retestCount + 1,
                    wasOutsideSinceLastEvent: false,
                    lastRetestBarIndex: barIndex
                };
                emittedEvents.push(makeZoneEvent(config, nextZone, 'RETESTED', barIndex, candle.time, candle.close, atr14));
                updatedZones.push(nextZone);
            } else {
                updatedZones.push({
                    ...z,
                    wasOutsideSinceLastEvent: z.wasOutsideSinceLastEvent || outsideNow
                });
            }
        }
    }

    // 4. Accumulate HTF Bucket
    if (activeBucket === null) {
        if (candle.time === bucketStart) {
            activeBucket = {
                bucketStart,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                peakChartBar: barIndex,
                peakChartTime: candle.time,
                troughChartBar: barIndex,
                troughChartTime: candle.time,
                lastCandleTime: candle.time,
                barCount: 1,
                isCorrupt: false
            };
        }
    } else if (bucketStart === activeBucket.bucketStart && !activeBucket.isCorrupt) {
        const newHigh = candle.high > activeBucket.high;
        const newLow = candle.low < activeBucket.low;
        activeBucket = {
            ...activeBucket,
            high: newHigh ? candle.high : activeBucket.high,
            low: newLow ? candle.low : activeBucket.low,
            close: candle.close,
            peakChartBar: newHigh ? barIndex : activeBucket.peakChartBar,
            peakChartTime: newHigh ? candle.time : activeBucket.peakChartTime,
            troughChartBar: newLow ? barIndex : activeBucket.troughChartBar,
            troughChartTime: newLow ? candle.time : activeBucket.troughChartTime,
            lastCandleTime: candle.time,
            barCount: activeBucket.barCount + 1
        };
    }

    const expectedCloseTime = bucketStart + config.zoneIntervalMs - config.baseIntervalMs;
    const isBucketComplete =
        activeBucket !== null &&
        !activeBucket.isCorrupt &&
        activeBucket.barCount === config.expectedBarsPerBucket &&
        candle.time === expectedCloseTime;

    if (!isBucketComplete) {
        return {
            nextState: {
                cbcState,
                prevPivot,
                htfBarIndex,
                formingBucket: activeBucket,
                phaseHighChart,
                phaseLowChart,
                dir,
                tDir,
                t,
                b,
                bosUpCheck,
                bosDownCheck,
                prevHtfClose,
                nextZoneId: state.nextZoneId,
                activeZones: updatedZones,
                lastProcessedTimestamp: candle.time,
                lastProcessedBarIndex: barIndex
            },
            events: emittedEvents,
            confirmedPivot: null
        };
    }

    // 5. Completed HTF Bucket -> Step Canonical StrictCBC & DTFX MSS Zone Creation
    const stepped = stepCompletedHtfBucket(activeBucket!, barIndex, candle.time, atr14, config, {
        cbcState,
        prevPivot,
        htfBarIndex,
        phaseHighChart,
        phaseLowChart,
        dir,
        tDir,
        t,
        b,
        bosUpCheck,
        bosDownCheck,
        prevHtfClose,
        nextZoneId: state.nextZoneId,
        activeZones: updatedZones
    });

    return {
        nextState: stepped.nextState,
        events: [...emittedEvents, ...stepped.createdEvents],
        confirmedPivot: stepped.confirmedPivot
    };
}

// =========================================================================
// Multi-Timeframe Coordinator (1m, 3m, 5m, 15m selectable independently)
// =========================================================================

export type DTFXStrictCBCMultiState = Readonly<Record<DTFXStrictCBCTimeframe, DTFXStrictCBCState>>;

export function createDefaultDTFXStrictCBCMultiConfigs(
    symbol: string,
    baseTimeframe: string,
    baseIntervalMs: number,
    timeframes: readonly DTFXStrictCBCTimeframe[],
    options?: { maxActiveZones?: number; maxRetestsPerZone?: number; emitRetests?: boolean; largeCandleSplit?: ChronosLargeCandleSplitMode }
): DTFXStrictCBCConfig[] {
    const uniqueTfs = Array.from(new Set(timeframes));
    return uniqueTfs.map(tf =>
        createDefaultDTFXStrictCBCConfig(symbol, baseTimeframe, baseIntervalMs, tf, options)
    );
}

export function createInitialDTFXStrictCBCMultiState(): DTFXStrictCBCMultiState {
    return {
        '1m': createInitialDTFXStrictCBCState(),
        '3m': createInitialDTFXStrictCBCState(),
        '5m': createInitialDTFXStrictCBCState(),
        '15m': createInitialDTFXStrictCBCState()
    };
}

export function stepDTFXStrictCBCMulti(
    candle: ML1Candle,
    barIndex: number,
    state: DTFXStrictCBCMultiState,
    configs: readonly DTFXStrictCBCConfig[],
    isDiscontinuity: boolean,
    atr14: number | null
): {
    readonly nextState: DTFXStrictCBCMultiState;
    readonly events: readonly DTFXStrictCBCTeacherEvent[];
} {
    const mutableState: Record<DTFXStrictCBCTimeframe, DTFXStrictCBCState> = { ...state };
    const allEvents: DTFXStrictCBCTeacherEvent[] = [];

    for (const cfg of configs) {
        const res = stepDTFXStrictCBC(
            candle,
            barIndex,
            mutableState[cfg.zoneTimeframe],
            cfg,
            isDiscontinuity,
            atr14
        );
        mutableState[cfg.zoneTimeframe] = res.nextState;
        allEvents.push(...res.events);
    }

    allEvents.sort((a, b) =>
        a.confirmationBarIndex - b.confirmationBarIndex ||
        a.eventType.localeCompare(b.eventType) ||
        a.eventDiscriminator.localeCompare(b.eventDiscriminator)
    );

    return { nextState: mutableState, events: allEvents };
}

// =========================================================================
// V4 Contract (1m, 3m, 5m Only — 15m Excluded)
// =========================================================================
export type V4DTFXStrictCBCTimeframe = '1m' | '3m' | '5m';

export const V4_DTFX_STRICTCBC_TIMEFRAMES: readonly V4DTFXStrictCBCTimeframe[] = Object.freeze([
    '1m',
    '3m',
    '5m'
]);

export function createDefaultV4DTFXStrictCBCMultiConfigs(
    symbol: string,
    baseTimeframe: string,
    baseIntervalMs: number,
    timeframes: readonly V4DTFXStrictCBCTimeframe[] = V4_DTFX_STRICTCBC_TIMEFRAMES,
    options?: { maxActiveZones?: number; maxRetestsPerZone?: number; emitRetests?: boolean }
): DTFXStrictCBCConfig[] {
    if (!Array.isArray(timeframes) || timeframes.length === 0) {
        throw new Error('V4 DTFXStrictCBC Config Error: timeframes must be a non-empty array of 1m/3m/5m.');
    }
    const allowed = new Set<string>(V4_DTFX_STRICTCBC_TIMEFRAMES);
    const seen = new Set<string>();
    for (const tf of timeframes) {
        if (!allowed.has(tf)) {
            throw new Error(`V4 DTFXStrictCBC Config Error: unsupported timeframe '${String(tf)}' (15m excluded in V4).`);
        }
        if (seen.has(tf)) {
            throw new Error(`V4 DTFXStrictCBC Config Error: duplicate timeframe '${tf}'.`);
        }
        seen.add(tf);
    }
    return createDefaultDTFXStrictCBCMultiConfigs(symbol, baseTimeframe, baseIntervalMs, timeframes, options);
}

// =========================================================================
// V5 Lifecycle Extension (Preserves V4 Logic; Captures Breaks, Evictions & Gaps)
// =========================================================================

export interface V5DTFXZoneMeta {
    readonly v5ZoneId: string;
    readonly numericZoneId: number;
    readonly symbol: string;
    readonly phlLegId: string | null;
    readonly zoneTimeframe: V5ZoneTimeframe;
    readonly zoneSide: 'DEMAND' | 'SUPPLY';
    readonly zoneDirection: V5Direction;
    readonly isChoch: boolean;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly fib03: number;
    readonly fib05: number;
    readonly fib07: number;
    readonly createdSourceBarIndex: number;
    readonly createdSourceTimestamp: number;
    readonly createdBaseBarIndex: number;
    readonly createdConfirmationTimestamp: number;
    readonly createdNativeBarIndex: number;
    readonly v5RetestCount: number;
    readonly v5WasOutsideSinceLastEvent: boolean;
    readonly v5LastRetestBaseBarIndex: number;
}

export interface V5DTFXLegPivotBound {
    readonly price: number;
    readonly bar: number;
    readonly time: number;
    readonly extremumPhlLegId: string | null;
    readonly confirmationPhlLegId: string | null;
}

export interface V5DTFXFormingBucket3C {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly peakChartTime: number;
    readonly peakPhlLegId: string | null;
    readonly troughChartBar: number;
    readonly troughChartTime: number;
    readonly troughPhlLegId: string | null;
    readonly lastCandleTime: number;
    readonly barCount: number;
}

export interface V5DTFXActiveZone3C {
    readonly meta: V5DTFXZoneMeta;
}

export interface V5DTFXLifecycleEvent extends V5ZoneLifecycleRecord {
    readonly source: 'DTFX_STRICTCBC';
    readonly zoneSide: 'DEMAND' | 'SUPPLY';
    readonly eventType: V5DTFXLifecycleEventType;
    readonly isChoch: boolean;
    readonly fib03: number;
    readonly fib05: number;
    readonly fib07: number;
    readonly createdSourceBarIndex: number;
    readonly touchExtremePrice: number | null;
    readonly eventClosePrice: number;
    readonly eventOpenPrice?: number;
    readonly bodyMitigationPrice: number | null;
    readonly bodyMitigationDepthRaw: number | null;
}

export interface V5DTFXActiveZoneView {
    readonly meta: V5DTFXZoneMeta;
    readonly retestCount: number;
    readonly wasOutsideSinceLastEvent: boolean;
    readonly zoneAgeBaseBars: number;
    readonly zoneAgeHtfBars: number;
}

export interface V5DTFXStrictCBCState {
    readonly strictDtfxState: StrictCbcDtfxStandaloneState;
    // Continuous StrictCBC swing detector (never reset by PHL leg transitions)
    readonly strictCbcState: StrictCBCState | null;
    readonly strictPrevPivot: StrictZigZagPivot | null;
    readonly strictSubIndex: number;
    readonly htfBarIndex: number;
    readonly formingBucket: V5DTFXFormingBucket3C | null;
    readonly phaseHighChart: ChartAnchor | null;
    readonly phaseLowChart: ChartAnchor | null;
    readonly phaseHighPhlLegId: string | null;
    readonly phaseLowPhlLegId: string | null;
    readonly prevHtfClose: number | null;
    readonly lastProcessedTimestamp: number | null;
    readonly lastProcessedBarIndex: number | null;

    // Leg-scoped DTFX MSS & active zones (Decision 3C)
    readonly isLegCoupled: boolean;
    readonly currentPhlLegId: string | null;
    readonly currentPhlLegStartBar: number | null;
    readonly legT: V5DTFXLegPivotBound | null;
    readonly legB: V5DTFXLegPivotBound | null;
    readonly legDir: 1 | -1 | 0;
    readonly legTDir: 1 | -1 | 0;
    readonly legBosUpCheck: boolean;
    readonly legBosDownCheck: boolean;
    readonly legPhaseHigh: number | null;
    readonly legPhaseLow: number | null;
    readonly nextNumericZoneId: number;
    readonly activeZones: readonly V5DTFXZoneMeta[];

    // Cumulative historical accounting
    readonly historicalDemandBreakCount: number;
    readonly historicalSupplyBreakCount: number;
    readonly historicalLegEndedCount: number;
    readonly historicalMitigatedDemandCount: number;
    readonly historicalMitigatedSupplyCount: number;
    // Canonical compatibility mirror (for tests inspecting cbcState.activeZones)
    readonly cbcState: DTFXStrictCBCState;
}

export type V5DTFXStrictCBCMultiState = Readonly<Record<V5ZoneTimeframe, V5DTFXStrictCBCState>>;

export const V5_DTFX_STRICTCBC_TIMEFRAMES: readonly V5ZoneTimeframe[] = Object.freeze(['1m', '3m', '5m']);

export function createDefaultV5DTFXStrictCBCMultiConfigs(
    symbol: string,
    baseTimeframe: string,
    baseIntervalMs: number,
    timeframes: readonly V5ZoneTimeframe[] = V5_DTFX_STRICTCBC_TIMEFRAMES,
    options?: { maxActiveZones?: number; largeCandleSplit?: ChronosLargeCandleSplitMode }
): DTFXStrictCBCConfig[] {
    if (!Array.isArray(timeframes) || timeframes.length === 0) {
        throw new Error('V5 DTFX Config Error: timeframes must be a non-empty array of 1m/3m/5m.');
    }
    const allowed = new Set<string>(V5_DTFX_STRICTCBC_TIMEFRAMES);
    const seen = new Set<string>();
    for (const tf of timeframes) {
        if (!allowed.has(tf)) throw new Error(`V5 DTFX Config Error: unsupported timeframe '${String(tf)}'.`);
        if (seen.has(tf)) throw new Error(`V5 DTFX Config Error: duplicate timeframe '${tf}'.`);
        seen.add(tf);
    }
    const maxActiveZones = options?.maxActiveZones ?? 100;
    if (!Number.isSafeInteger(maxActiveZones) || maxActiveZones < 1) {
        throw new Error(`V5 DTFX Config Error: maxActiveZones must be >= 1, got ${maxActiveZones}.`);
    }
    return createDefaultDTFXStrictCBCMultiConfigs(symbol, baseTimeframe, baseIntervalMs, timeframes, {
        maxActiveZones,
        maxRetestsPerZone: Number.MAX_SAFE_INTEGER,
        emitRetests: true,
        largeCandleSplit: options?.largeCandleSplit ?? '0.40% (Synth3)'
    });
}

export function createInitialV5DTFXStrictCBCState(): V5DTFXStrictCBCState {
    return Object.freeze({
        strictDtfxState: createInitialStrictCbcDtfxStandaloneState(),
        strictCbcState: null,
        strictPrevPivot: null,
        strictSubIndex: 0,
        htfBarIndex: 0,
        formingBucket: null,
        phaseHighChart: null,
        phaseLowChart: null,
        phaseHighPhlLegId: null,
        phaseLowPhlLegId: null,
        prevHtfClose: null,
        lastProcessedTimestamp: null,
        lastProcessedBarIndex: null,
        isLegCoupled: false,
        currentPhlLegId: null,
        currentPhlLegStartBar: null,
        legT: null,
        legB: null,
        legDir: 0,
        legTDir: 0,
        legBosUpCheck: false,
        legBosDownCheck: false,
        legPhaseHigh: null,
        legPhaseLow: null,
        nextNumericZoneId: 1,
        activeZones: Object.freeze([]),
        historicalDemandBreakCount: 0,
        historicalSupplyBreakCount: 0,
        historicalLegEndedCount: 0,
        historicalMitigatedDemandCount: 0,
        historicalMitigatedSupplyCount: 0,
        cbcState: createInitialDTFXStrictCBCState()
    });
}

export function createInitialV5DTFXStrictCBCMultiState(): V5DTFXStrictCBCMultiState {
    return Object.freeze({
        '1m': createInitialV5DTFXStrictCBCState(),
        '3m': createInitialV5DTFXStrictCBCState(),
        '5m': createInitialV5DTFXStrictCBCState()
    });
}

export function classifyV5DTFXDiscontinuity(
    candle: ML1Candle,
    prevCbc: DTFXStrictCBCState,
    config: DTFXStrictCBCConfig,
    isDiscontinuity: boolean
): {
    readonly effectiveDiscontinuity: boolean;
    readonly explicitDiscontinuity: boolean;
    readonly hasMissingBaseCandle: boolean;
    readonly isGenuineIncompleteBucket: boolean;
} {
    const validTs = Number.isSafeInteger(candle?.time) && candle.time > 0 && candle.time % config.baseIntervalMs === 0;
    const bucketStart = validTs ? Math.floor(candle.time / config.zoneIntervalMs) * config.zoneIntervalMs : 0;
    const hasMissingBaseCandle =
        validTs &&
        prevCbc.lastProcessedTimestamp !== null &&
        candle.time > prevCbc.lastProcessedTimestamp &&
        candle.time !== prevCbc.lastProcessedTimestamp + config.baseIntervalMs;
    const isGenuineIncompleteBucket =
        validTs &&
        prevCbc.formingBucket !== null &&
        bucketStart > prevCbc.formingBucket.bucketStart &&
        prevCbc.formingBucket.lastCandleTime <
            prevCbc.formingBucket.bucketStart + config.zoneIntervalMs - config.baseIntervalMs;
    return Object.freeze({
        effectiveDiscontinuity: isDiscontinuity || hasMissingBaseCandle || isGenuineIncompleteBucket,
        explicitDiscontinuity: isDiscontinuity,
        hasMissingBaseCandle,
        isGenuineIncompleteBucket
    });
}

export function assertV5DTFXStrictCBCStateConsistency(
    state: V5DTFXStrictCBCState,
    config: DTFXStrictCBCConfig
): void {
    if (!Array.isArray(state.activeZones as unknown)) {
        throw new Error('V5 DTFX Consistency Error: activeZones must be an array.');
    }
    if (typeof state.isLegCoupled !== 'boolean') {
        throw new Error('V5 DTFX Consistency Error: isLegCoupled must be a boolean.');
    }
    if (!state.isLegCoupled && state.currentPhlLegId !== null) {
        throw new Error('V5 DTFX Consistency Error: uncoupled state must keep currentPhlLegId null.');
    }
    if (state.isLegCoupled && state.currentPhlLegId === null && state.activeZones.length > 0) {
        throw new Error('V5 DTFX Consistency Error: coupled null currentPhlLegId cannot retain active zones.');
    }

    const seenV5Ids = new Set<string>();
    for (const meta of state.activeZones) {
        if (meta.symbol !== config.symbol || meta.zoneTimeframe !== config.zoneTimeframe) {
            throw new Error(`V5 DTFX Consistency Error: zone ${meta.v5ZoneId} symbol/tf mismatch.`);
        }
        if (!Number.isFinite(meta.zoneTop) || !Number.isFinite(meta.zoneBot) || meta.zoneTop <= meta.zoneBot) {
            throw new Error(`V5 DTFX Consistency Error: zone ${meta.v5ZoneId} invalid bounds.`);
        }
        if (state.isLegCoupled) {
            if (meta.phlLegId === null || meta.phlLegId !== state.currentPhlLegId) {
                throw new Error(
                    `V5 DTFX Consistency Error: coupled active zone ${meta.v5ZoneId} phlLegId '${String(meta.phlLegId)}' !== '${String(state.currentPhlLegId)}'.`
                );
            }
        } else if (meta.phlLegId !== null) {
            throw new Error(`V5 DTFX Consistency Error: uncoupled zone ${meta.v5ZoneId} must have phlLegId=null.`);
        }
        if (seenV5Ids.has(meta.v5ZoneId)) {
            throw new Error(`V5 DTFX Consistency Error: duplicate v5ZoneId '${meta.v5ZoneId}'.`);
        }
        seenV5Ids.add(meta.v5ZoneId);
    }

    if (state.isLegCoupled) {
        if (state.legT !== null &&
            (state.currentPhlLegId === null || state.legT.extremumPhlLegId !== state.currentPhlLegId || state.legT.confirmationPhlLegId !== state.currentPhlLegId)) {
            throw new Error('V5 DTFX Consistency Error: legT pivot crosses PHL leg boundary.');
        }
        if (state.legB !== null &&
            (state.currentPhlLegId === null || state.legB.extremumPhlLegId !== state.currentPhlLegId || state.legB.confirmationPhlLegId !== state.currentPhlLegId)) {
            throw new Error('V5 DTFX Consistency Error: legB pivot crosses PHL leg boundary.');
        }
    }
}

function buildV5DTFXLifecycleEvent(params: {
    readonly meta: V5DTFXZoneMeta;
    readonly eventType: V5DTFXLifecycleEventType;
    readonly zoneActivity: V5ZoneActivityState;
    readonly eventDirection: V5Direction | null;
    readonly retestCount: number;
    readonly barIndex: number;
    readonly completedNativeCount: number;
    readonly candle: ML1Candle;
    readonly atr14: number | null;
    readonly touchExtremePrice: number | null;
    readonly bodyMitigationPrice?: number | null;
    readonly bodyMitigationDepthRaw?: number | null;
    readonly phlLegIdOverride?: string | null;
}): V5DTFXLifecycleEvent {
    const {
        meta, eventType, zoneActivity, eventDirection, retestCount,
        barIndex, completedNativeCount, candle, atr14, touchExtremePrice, phlLegIdOverride
    } = params;

    const atr14Valid = atr14 !== null && Number.isFinite(atr14) && atr14 > 0;
    const zoneWidthAtr = atr14Valid ? (meta.zoneTop - meta.zoneBot) / atr14! : null;
    const closeDepth = computeV5DepthMetrics(meta.zoneTop, meta.zoneBot, candle.close, meta.zoneDirection);
    const touchDepth = touchExtremePrice !== null
        ? computeV5DepthMetrics(meta.zoneTop, meta.zoneBot, touchExtremePrice, meta.zoneDirection)
        : null;

    const confirmationNativeBarIndex = Math.max(meta.createdNativeBarIndex, completedNativeCount - 1);
    const retestEpisodeId = eventType === 'RETESTED'
        ? buildV5DtfxRetestEpisodeId(meta.v5ZoneId, retestCount, candle.time)
        : null;
    const lifecycleId = buildV5ZoneLifecycleId(meta.v5ZoneId, eventType, barIndex, retestCount);
    const resolvedLegId = phlLegIdOverride !== undefined ? phlLegIdOverride : meta.phlLegId;

    const record: V5DTFXLifecycleEvent = Object.freeze({
        lifecycleId,
        zoneId: meta.v5ZoneId,
        symbol: meta.symbol,
        source: 'DTFX_STRICTCBC' as const,
        zoneTimeframe: meta.zoneTimeframe,
        zoneSide: meta.zoneSide,
        zoneDirection: meta.zoneDirection,
        eventType,
        eventDirection,
        zoneActivity,
        eventRole: 'ZONE_LIFECYCLE' as const,
        outcomeEligible: false as const,
        retestCount,
        retestEpisodeId,
        zoneTop: meta.zoneTop,
        zoneBot: meta.zoneBot,
        createdSourceTimestamp: meta.createdSourceTimestamp,
        createdConfirmationTimestamp: meta.createdConfirmationTimestamp,
        confirmationTimestamp: candle.time,
        createdBaseBarIndex: meta.createdBaseBarIndex,
        confirmationBaseBarIndex: barIndex,
        createdNativeBarIndex: meta.createdNativeBarIndex,
        confirmationNativeBarIndex,
        zoneAgeBaseBars: barIndex - meta.createdBaseBarIndex,
        zoneAgeNativeBars: confirmationNativeBarIndex - meta.createdNativeBarIndex,
        touchDepthNormRaw: touchDepth ? touchDepth.raw : null,
        touchDepthNormClamped: touchDepth ? touchDepth.clamped : null,
        closeDepthNormRaw: closeDepth.raw,
        closeDepthNormClamped: closeDepth.clamped,
        atr14Valid,
        zoneWidthAtr,
        supersededByZoneId: null,
        phlLegId: resolvedLegId,
        isChoch: meta.isChoch,
        fib03: meta.fib03,
        fib05: meta.fib05,
        fib07: meta.fib07,
        createdSourceBarIndex: meta.createdSourceBarIndex,
        touchExtremePrice,
        eventClosePrice: candle.close,
        eventOpenPrice: candle.open,
        bodyMitigationPrice: params.bodyMitigationPrice ?? null,
        bodyMitigationDepthRaw: params.bodyMitigationDepthRaw ?? null
    });

    validateV5ZoneLifecycleRecord(record);
    return record;
}

export function stepDTFXStrictCBCV5(
    candle: ML1Candle,
    barIndex: number,
    state: V5DTFXStrictCBCState,
    config: DTFXStrictCBCConfig,
    isDiscontinuity: boolean,
    atr14: number | null,
    phlLegContext?: V5PHLLegContext,
    options?: { readonly enableBodyFib05Mitigation?: boolean }
): {
    readonly nextState: V5DTFXStrictCBCState;
    readonly lifecycleEvents: readonly V5DTFXLifecycleEvent[];
} {
    if (config.zoneTimeframe === '15m') {
        throw new Error('V5 DTFX Error: 15m timeframe is excluded in V5.');
    }
    if (!config.emitRetests) {
        throw new Error('V5 DTFX Error: config.emitRetests must be true in V5.');
    }
    assertV5DTFXStrictCBCStateConsistency(state, config);

    const prevCbc = state.cbcState;
    const { effectiveDiscontinuity } = classifyV5DTFXDiscontinuity(candle, prevCbc, config, isDiscontinuity);

    // Canonical input & chronology validation via stepDTFXStrictCBC (without relying on its un-scoped zones)
    const canonStep = stepDTFXStrictCBC(candle, barIndex, prevCbc, config, effectiveDiscontinuity, atr14);
    const zoneTf = config.zoneTimeframe as V5ZoneTimeframe;

    const isLegCoupled = phlLegContext !== undefined;
    if (state.lastProcessedBarIndex !== null && state.isLegCoupled !== isLegCoupled) {
        throw new Error('V5 DTFX Mode Error: cannot switch between PHL-coupled and uncoupled modes mid-stream.');
    }
    const boundaryTriggered = isLegCoupled ? phlLegContext!.phlLegBoundaryTriggered : false;
    const targetLegId: string | null = isLegCoupled ? phlLegContext!.currentPhlLegId : null;
    const nextLegStartBar = boundaryTriggered
        ? targetLegId === null ? null : (phlLegContext?.currentPhlLegStartBar ?? barIndex)
        : state.currentPhlLegStartBar;
    const canOperateInLeg = false;

    const lifecycleEvents: V5DTFXLifecycleEvent[] = [];
    const enableMitigation = options?.enableBodyFib05Mitigation === true;
    let demandBreaks = state.historicalDemandBreakCount;
    let supplyBreaks = state.historicalSupplyBreakCount;
    let legEndedCount = state.historicalLegEndedCount;
    let mitigatedDemandCount = state.historicalMitigatedDemandCount;
    let mitigatedSupplyCount = state.historicalMitigatedSupplyCount;

    // 1. Discontinuity / gap reset: emit GAP_RESET before clearing continuous StrictCBC & leg state
    if (effectiveDiscontinuity || (isLegCoupled && phlLegContext!.boundaryEventType === 'GAP_RESET')) {
        for (const prevZ of state.activeZones) {
            lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                meta: prevZ,
                eventType: 'GAP_RESET',
                zoneActivity: 'GAP_RESET',
                eventDirection: null,
                retestCount: prevZ.v5RetestCount,
                barIndex,
                completedNativeCount: state.htfBarIndex,
                candle,
                atr14,
                touchExtremePrice: null
            }));
        }
        const resetBase = createInitialV5DTFXStrictCBCState();
        const resetForming: V5DTFXFormingBucket3C | null = canonStep.nextState.formingBucket
            ? Object.freeze({
                bucketStart: canonStep.nextState.formingBucket.bucketStart,
                open: canonStep.nextState.formingBucket.open,
                high: canonStep.nextState.formingBucket.high,
                low: canonStep.nextState.formingBucket.low,
                close: canonStep.nextState.formingBucket.close,
                peakChartBar: canonStep.nextState.formingBucket.peakChartBar,
                peakChartTime: canonStep.nextState.formingBucket.peakChartTime,
                peakPhlLegId: targetLegId,
                troughChartBar: canonStep.nextState.formingBucket.troughChartBar,
                troughChartTime: canonStep.nextState.formingBucket.troughChartTime,
                troughPhlLegId: targetLegId,
                lastCandleTime: canonStep.nextState.formingBucket.lastCandleTime,
                barCount: canonStep.nextState.formingBucket.barCount
            })
            : null;
        const resetState: V5DTFXStrictCBCState = Object.freeze({
            ...resetBase,
            strictCbcState: canonStep.nextState.cbcState,
            strictPrevPivot: canonStep.nextState.prevPivot,
            strictSubIndex: 0,
            htfBarIndex: canonStep.nextState.htfBarIndex,
            formingBucket: resetForming,
            prevHtfClose: canonStep.nextState.prevHtfClose,
            lastProcessedTimestamp: candle.time,
            lastProcessedBarIndex: barIndex,
            isLegCoupled,
            currentPhlLegId: isLegCoupled ? phlLegContext!.currentPhlLegId : null,
            currentPhlLegStartBar: nextLegStartBar,
            nextNumericZoneId: state.nextNumericZoneId,
            historicalDemandBreakCount: demandBreaks,
            historicalSupplyBreakCount: supplyBreaks,
            historicalLegEndedCount: legEndedCount,
            historicalMitigatedDemandCount: mitigatedDemandCount,
            historicalMitigatedSupplyCount: mitigatedSupplyCount,
            cbcState: canonStep.nextState
        });
        assertV5DTFXStrictCBCStateConsistency(resetState, config);
        return { nextState: resetState, lifecycleEvents: Object.freeze(lifecycleEvents) };
    }

    // 2. PHL Leg Boundary Termination (Critical Ordering Rule: terminate old leg BEFORE stepping new leg!)
    const deferredLegEndedZones: V5DTFXZoneMeta[] = [];
    let activeForBar: readonly V5DTFXZoneMeta[] = state.activeZones;
    let legT = state.legT;
    let legB = state.legB;
    let legDir = state.legDir;
    let legTDir = state.legTDir;
    let legBosUpCheck = state.legBosUpCheck;
    let legBosDownCheck = state.legBosDownCheck;
    let legPhaseHigh = state.legPhaseHigh;
    let legPhaseLow = state.legPhaseLow;

    if (boundaryTriggered) {
        for (const z of state.activeZones) {
            deferredLegEndedZones.push(z);
            legEndedCount++;
        }
        activeForBar = [];
        legT = null;
        legB = null;
        legDir = 0;
        legTDir = 0;
        legBosUpCheck = false;
        legBosDownCheck = false;
        legPhaseHigh = null;
        legPhaseLow = null;
    }

    // 3. 1m Breaks, Retests & Body-fib05 Mitigation on surviving active zones within current PHL leg
    const survivingZones: V5DTFXZoneMeta[] = [];
    for (const meta of activeForBar) {
        const brokeOnBar = meta.zoneDirection === 'bull'
            ? candle.close < meta.zoneBot
            : candle.close > meta.zoneTop;

        if (brokeOnBar) {
            if (meta.zoneDirection === 'bull') demandBreaks++;
            else supplyBreaks++;

            lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                meta,
                eventType: 'BROKEN',
                zoneActivity: 'BROKEN',
                eventDirection: meta.zoneDirection === 'bull' ? 'bear' : 'bull',
                retestCount: meta.v5RetestCount,
                barIndex,
                completedNativeCount: canonStep.nextState.htfBarIndex,
                candle,
                atr14,
                touchExtremePrice: null
            }));
            continue;
        }

        const touchedZone = candle.high >= meta.zoneBot && candle.low <= meta.zoneTop;
        const outsideNow = meta.zoneDirection === 'bull'
            ? candle.low > meta.zoneTop
            : candle.high < meta.zoneBot;
        const v5RetestTriggered =
            touchedZone &&
            meta.v5WasOutsideSinceLastEvent &&
            barIndex > meta.createdBaseBarIndex &&
            barIndex > meta.v5LastRetestBaseBarIndex;

        let updatedMeta: V5DTFXZoneMeta;
        if (v5RetestTriggered) {
            const nextCount = meta.v5RetestCount + 1;
            updatedMeta = Object.freeze({
                ...meta,
                v5RetestCount: nextCount,
                v5WasOutsideSinceLastEvent: false,
                v5LastRetestBaseBarIndex: barIndex
            });

            const touchExtreme = meta.zoneDirection === 'bull' ? candle.low : candle.high;
            lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                meta: updatedMeta,
                eventType: 'RETESTED',
                zoneActivity: 'ACTIVE',
                eventDirection: updatedMeta.zoneDirection,
                retestCount: nextCount,
                barIndex,
                completedNativeCount: canonStep.nextState.htfBarIndex,
                candle,
                atr14,
                touchExtremePrice: touchExtreme
            }));
        } else {
            updatedMeta = Object.freeze({
                ...meta,
                v5WasOutsideSinceLastEvent: meta.v5WasOutsideSinceLastEvent || outsideNow
            });
        }

        if (enableMitigation && barIndex > updatedMeta.createdBaseBarIndex) {
            const mit = evaluateV5BodyMitigation({
                zoneDirection: updatedMeta.zoneDirection,
                zoneTop: updatedMeta.zoneTop,
                zoneBot: updatedMeta.zoneBot,
                fib05: updatedMeta.fib05,
                open: candle.open,
                close: candle.close
            });
            if (mit.mitigated) {
                if (updatedMeta.zoneDirection === 'bull') mitigatedDemandCount++;
                else mitigatedSupplyCount++;

                lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                    meta: updatedMeta,
                    eventType: 'MITIGATED',
                    zoneActivity: 'MITIGATED',
                    eventDirection: null,
                    retestCount: updatedMeta.v5RetestCount,
                    barIndex,
                    completedNativeCount: canonStep.nextState.htfBarIndex,
                    candle,
                    atr14,
                    touchExtremePrice: null,
                    bodyMitigationPrice: mit.bodyExtreme,
                    bodyMitigationDepthRaw: mit.bodyDepthRaw
                }));
                continue; // Stop active extension immediately on mitigation candle
            }
        }

        survivingZones.push(updatedMeta);
    }

    // 4. Accumulate HTF bucket with exact per-extremum PHL leg IDs
    const bucketStart = Math.floor(candle.time / config.zoneIntervalMs) * config.zoneIntervalMs;
    let activeBucket = state.formingBucket;
    if (activeBucket === null) {
        if (candle.time === bucketStart) {
            activeBucket = Object.freeze({
                bucketStart,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                peakChartBar: barIndex,
                peakChartTime: candle.time,
                peakPhlLegId: targetLegId,
                troughChartBar: barIndex,
                troughChartTime: candle.time,
                troughPhlLegId: targetLegId,
                lastCandleTime: candle.time,
                barCount: 1
            });
        }
    } else if (bucketStart === activeBucket.bucketStart) {
        const newHigh = candle.high > activeBucket.high;
        const newLow = candle.low < activeBucket.low;
        activeBucket = Object.freeze({
            ...activeBucket,
            high: newHigh ? candle.high : activeBucket.high,
            low: newLow ? candle.low : activeBucket.low,
            close: candle.close,
            peakChartBar: newHigh ? barIndex : activeBucket.peakChartBar,
            peakChartTime: newHigh ? candle.time : activeBucket.peakChartTime,
            peakPhlLegId: newHigh ? targetLegId : activeBucket.peakPhlLegId,
            troughChartBar: newLow ? barIndex : activeBucket.troughChartBar,
            troughChartTime: newLow ? candle.time : activeBucket.troughChartTime,
            troughPhlLegId: newLow ? targetLegId : activeBucket.troughPhlLegId,
            lastCandleTime: candle.time,
            barCount: activeBucket.barCount + 1
        });
    }

    const expectedCloseTime = bucketStart + config.zoneIntervalMs - config.baseIntervalMs;
    const isBucketComplete =
        activeBucket !== null &&
        activeBucket.barCount === config.expectedBarsPerBucket &&
        candle.time === expectedCloseTime;

    let strictCbcState = state.strictCbcState;
    let strictPrevPivot = state.strictPrevPivot;
    let strictSubIndex = state.strictSubIndex;
    let htfBarIndex = state.htfBarIndex;
    let phaseHighChart = state.phaseHighChart;
    let phaseLowChart = state.phaseLowChart;
    let phaseHighPhlLegId = state.phaseHighPhlLegId;
    let phaseLowPhlLegId = state.phaseLowPhlLegId;
    let prevHtfClose = state.prevHtfClose;
    let nextNumericZoneId = state.nextNumericZoneId;
    const finalActiveZones = [...survivingZones];
    let strictDtfxState = cloneStrictCbcDtfxStandaloneState(state.strictDtfxState);
    if (boundaryTriggered) resetStrictCbcDtfxLegScope(strictDtfxState);
    const strictCoreCreations: Array<{
        readonly created: NonNullable<ReturnType<typeof stepStrictCbcDtfxSubBar>['dtfxCreated']>;
        readonly sourceTimestamp: number;
        readonly close: number;
    }> = [];

    // 5. Completed Native Bucket -> Step Continuous StrictCBC Detector & Enforce 3C Leg-Scoped Pivot Pairing
    if (isBucketComplete && activeBucket !== null) {
        const strictSubs = splitLarge5mCandleInto3Synth({
            time: activeBucket.bucketStart,
            open: activeBucket.open,
            high: activeBucket.high,
            low: activeBucket.low,
            close: activeBucket.close,
            peakChartBar: activeBucket.peakChartBar,
            troughChartBar: activeBucket.troughChartBar,
            peakChartTime: activeBucket.peakChartTime,
            troughChartTime: activeBucket.troughChartTime,
            splitMode: config.largeCandleSplit
        });
        const strictCreatedIds = new Set<string>();
        for (const sub of strictSubs) {
            const result = stepStrictCbcDtfxSubBar({
                st: strictDtfxState,
                sub,
                chartBarIdx: barIndex,
                chartTimeMs: candle.time,
                symbol: config.symbol,
                isBounded: isLegCoupled,
                activePhlLegId: targetLegId,
                activePhlStartBar: nextLegStartBar,
                zoneTfLabel: zoneTf
            });
            if (result.confirmedPivot && isLegCoupled && targetLegId !== null &&
                nextLegStartBar !== null && result.confirmedPivot.barIndex >= nextLegStartBar) {
                const admittedPivot: V5DTFXLegPivotBound = {
                    price: result.confirmedPivot.price,
                    bar: result.confirmedPivot.barIndex,
                    time: result.confirmedPivot.time,
                    extremumPhlLegId: targetLegId,
                    confirmationPhlLegId: targetLegId
                };
                if (result.confirmedPivot.type === 'high') legT = admittedPivot;
                else legB = admittedPivot;
            }
            if (result.dtfxCreated) {
                if (strictCreatedIds.has(result.dtfxCreated.zoneId)) continue;
                strictCreatedIds.add(result.dtfxCreated.zoneId);
                strictCoreCreations.push({
                    created: result.dtfxCreated,
                    sourceTimestamp: result.dtfxCreated.sourceTimestamp,
                    close: sub.close
                });
            }
        }

        const htfCandle: StrictCBCCandle = {
            time: activeBucket.bucketStart,
            open: activeBucket.open,
            high: activeBucket.high,
            low: activeBucket.low,
            close: activeBucket.close
        };
        const htfIdx = htfBarIndex;
        const firstSubIndex = strictSubIndex;
        let latestPivot: StrictZigZagPivot | null = null;
        const subs = splitLarge5mCandleInto3Synth({
            time: activeBucket.bucketStart,
            open: activeBucket.open,
            high: activeBucket.high,
            low: activeBucket.low,
            close: activeBucket.close,
            peakChartBar: activeBucket.peakChartBar,
            troughChartBar: activeBucket.troughChartBar,
            peakChartTime: activeBucket.peakChartTime,
            troughChartTime: activeBucket.troughChartTime,
            splitMode: config.largeCandleSplit
        });
        for (const sub of subs) {
            const subCandle: StrictCBCCandle = {
                time: sub.time,
                open: sub.open,
                high: sub.high,
                low: sub.low,
                close: sub.close
            };
            const subIndex = strictSubIndex;
            const cbcStep = stepStrictCBCWithReset(
                subCandle,
                subIndex,
                strictCbcState,
                strictPrevPivot,
                strictCbcState === null
            );
            strictCbcState = cbcStep.nextState;
            strictSubIndex++;
            if (cbcStep.confirmedPivot) {
                strictPrevPivot = cbcStep.confirmedPivot;
                latestPivot = cbcStep.confirmedPivot;
            }
            if (phaseHighChart === null || strictCbcState.phaseHighIdx === subIndex) {
                phaseHighChart = { bar: sub.peakChartBar, time: sub.peakChartTime ?? sub.time };
                phaseHighPhlLegId = activeBucket.peakPhlLegId;
            }
            if (phaseLowChart === null || strictCbcState.phaseLowIdx === subIndex) {
                phaseLowChart = { bar: sub.troughChartBar, time: sub.troughChartTime ?? sub.time };
                phaseLowPhlLegId = activeBucket.troughPhlLegId;
            }
        }
        htfBarIndex = htfIdx + 1;

        if (canOperateInLeg) {
            legPhaseHigh = legPhaseHigh === null ? htfCandle.high : Math.max(legPhaseHigh, htfCandle.high);
            legPhaseLow = legPhaseLow === null ? htfCandle.low : Math.min(legPhaseLow, htfCandle.low);
        }

        const rawPivot = latestPivot;
        if (rawPivot) {
            if (rawPivot.type === 'high') {
                const isCurrBucket = rawPivot.barIndex >= firstSubIndex;
                const pBar = isCurrBucket ? activeBucket.peakChartBar : phaseHighChart!.bar;
                const pTime = isCurrBucket ? activeBucket.peakChartTime : phaseHighChart!.time;
                const extremumLeg = isCurrBucket ? activeBucket.peakPhlLegId : phaseHighPhlLegId;

                if (canOperateInLeg && (!isLegCoupled || extremumLeg === targetLegId)) {
                    legT = {
                        price: rawPivot.price,
                        bar: pBar,
                        time: pTime,
                        extremumPhlLegId: isLegCoupled ? extremumLeg : null,
                        confirmationPhlLegId: isLegCoupled ? targetLegId : null
                    };
                    legBosUpCheck = true;
                    legDir = -1;
                }
                phaseLowChart = { bar: activeBucket.troughChartBar, time: activeBucket.troughChartTime };
                phaseLowPhlLegId = activeBucket.troughPhlLegId;
            } else {
                const isCurrBucket = rawPivot.barIndex >= firstSubIndex;
                const pBar = isCurrBucket ? activeBucket.troughChartBar : phaseLowChart!.bar;
                const pTime = isCurrBucket ? activeBucket.troughChartTime : phaseLowChart!.time;
                const extremumLeg = isCurrBucket ? activeBucket.troughPhlLegId : phaseLowPhlLegId;

                if (canOperateInLeg && (!isLegCoupled || extremumLeg === targetLegId)) {
                    legB = {
                        price: rawPivot.price,
                        bar: pBar,
                        time: pTime,
                        extremumPhlLegId: isLegCoupled ? extremumLeg : null,
                        confirmationPhlLegId: isLegCoupled ? targetLegId : null
                    };
                    legBosDownCheck = true;
                    legDir = 1;
                }
                phaseHighChart = { bar: activeBucket.peakChartBar, time: activeBucket.peakChartTime };
                phaseHighPhlLegId = activeBucket.peakPhlLegId;
            }
        }

        if (htfIdx > 0 && prevHtfClose !== null && canOperateInLeg) {
            const crossoverUp = legT !== null && prevHtfClose <= legT.price && activeBucket.close > legT.price;
            const crossunderDown = legB !== null && prevHtfClose >= legB.price && activeBucket.close < legB.price;

            const chochUp = crossoverUp && legTDir <= 0;
            const chochDown = crossunderDown && legTDir >= 0;
            if (chochUp) legTDir = 1;
            if (chochDown) legTDir = -1;

            const bosUp = crossoverUp && legBosUpCheck && legTDir >= 0;
            const bosDown = crossunderDown && legBosDownCheck && legTDir <= 0;

            const registerZone = (zoneDirection: V5Direction, isChoch: boolean, srcBar: number, srcTs: number, zoneTop: number, zoneBot: number) => {
                if (zoneTop <= zoneBot) return;
                const zoneSide: 'DEMAND' | 'SUPPLY' = zoneDirection === 'bull' ? 'DEMAND' : 'SUPPLY';
                const rng = zoneDirection === 'bull' ? (zoneTop - zoneBot) : (zoneBot - zoneTop);
                const anchor = zoneDirection === 'bull' ? zoneBot : zoneTop;
                const v5ZoneId = buildV5ZoneId({
                    symbol: config.symbol,
                    source: 'DTFX_STRICTCBC',
                    timeframe: zoneTf,
                    side: zoneSide,
                    createdSourceTimestamp: srcTs,
                    createdConfirmationTimestamp: candle.time
                });
                const newMeta: V5DTFXZoneMeta = Object.freeze({
                    v5ZoneId,
                    numericZoneId: nextNumericZoneId++,
                    symbol: config.symbol,
                    phlLegId: isLegCoupled ? targetLegId : null,
                    zoneTimeframe: zoneTf,
                    zoneSide,
                    zoneDirection,
                    isChoch,
                    zoneTop,
                    zoneBot,
                    fib03: anchor + rng * 0.3,
                    fib05: anchor + rng * 0.5,
                    fib07: anchor + rng * 0.7,
                    createdSourceBarIndex: srcBar,
                    createdSourceTimestamp: srcTs,
                    createdBaseBarIndex: barIndex,
                    createdConfirmationTimestamp: candle.time,
                    createdNativeBarIndex: htfIdx,
                    v5RetestCount: 0,
                    v5WasOutsideSinceLastEvent: zoneDirection === 'bull'
                        ? activeBucket!.close > zoneTop
                        : activeBucket!.close < zoneBot,
                    v5LastRetestBaseBarIndex: -1
                });

                lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                    meta: newMeta,
                    eventType: 'CREATED',
                    zoneActivity: 'ACTIVE',
                    eventDirection: zoneDirection,
                    retestCount: 0,
                    barIndex,
                    completedNativeCount: htfBarIndex,
                    candle,
                    atr14,
                    touchExtremePrice: null
                }));

                finalActiveZones.push(newMeta);
                while (finalActiveZones.length > config.maxActiveZones) {
                    const evicted = finalActiveZones.shift()!;
                    lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                        meta: evicted,
                        eventType: 'EVICTED',
                        zoneActivity: 'EVICTED',
                        eventDirection: null,
                        retestCount: evicted.v5RetestCount,
                        barIndex,
                        completedNativeCount: htfBarIndex,
                        candle,
                        atr14,
                        touchExtremePrice: null
                    }));
                }
            };

            if ((bosUp || chochUp) && legT !== null) {
                legBosUpCheck = false;
                const zoneBot = legDir === -1 ? (legPhaseLow ?? activeBucket.low) : (legB !== null ? legB.price : (legPhaseLow ?? activeBucket.low));
                registerZone('bull', chochUp, legT.bar, legT.time, legT.price, zoneBot);
            }
            if ((bosDown || chochDown) && legB !== null) {
                legBosDownCheck = false;
                const zoneTop = legDir === 1 ? (legPhaseHigh ?? activeBucket.high) : (legT !== null ? legT.price : (legPhaseHigh ?? activeBucket.high));
                registerZone('bear', chochDown, legB.bar, legB.time, zoneTop, legB.price);
            }
        }

        for (const { created, sourceTimestamp, close } of strictCoreCreations) {
            if (finalActiveZones.some(z => z.v5ZoneId === created.zoneId)) continue;
            const zoneDirection: V5Direction = created.dir === 1 ? 'bull' : 'bear';
            const zoneSide: 'DEMAND' | 'SUPPLY' = zoneDirection === 'bull' ? 'DEMAND' : 'SUPPLY';
            const range = created.top - created.bot;
            const anchor = zoneDirection === 'bull' ? created.bot : created.top;
            const meta: V5DTFXZoneMeta = Object.freeze({
                v5ZoneId: created.zoneId,
                numericZoneId: nextNumericZoneId++,
                symbol: config.symbol,
                phlLegId: created.phlLegId,
                zoneTimeframe: zoneTf,
                zoneSide,
                zoneDirection,
                isChoch: created.isChoch,
                zoneTop: created.top,
                zoneBot: created.bot,
                fib03: anchor + range * 0.3,
                fib05: created.fib05,
                fib07: anchor + range * 0.7,
                createdSourceBarIndex: created.startBar,
                createdSourceTimestamp: sourceTimestamp,
                createdBaseBarIndex: barIndex,
                createdConfirmationTimestamp: candle.time,
                createdNativeBarIndex: htfIdx,
                v5RetestCount: 0,
                v5WasOutsideSinceLastEvent: zoneDirection === 'bull'
                    ? close > created.top
                    : close < created.bot,
                v5LastRetestBaseBarIndex: -1
            });
            lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                meta,
                eventType: 'CREATED',
                zoneActivity: 'ACTIVE',
                eventDirection: zoneDirection,
                retestCount: 0,
                barIndex,
                completedNativeCount: htfBarIndex,
                candle,
                atr14,
                touchExtremePrice: null
            }));
            finalActiveZones.push(meta);
            while (finalActiveZones.length > config.maxActiveZones) {
                const evicted = finalActiveZones.shift()!;
                lifecycleEvents.push(buildV5DTFXLifecycleEvent({
                    meta: evicted,
                    eventType: 'EVICTED',
                    zoneActivity: 'EVICTED',
                    eventDirection: null,
                    retestCount: evicted.v5RetestCount,
                    barIndex,
                    completedNativeCount: htfBarIndex,
                    candle,
                    atr14,
                    touchExtremePrice: null
                }));
            }
        }

        prevHtfClose = activeBucket.close;
        activeBucket = null;
    }

    // 6. Emit deferred LEG_ENDED transitions (uses final htfBarIndex so native index matches completed timeline)
    for (const endedZ of deferredLegEndedZones) {
        lifecycleEvents.unshift(buildV5DTFXLifecycleEvent({
            meta: endedZ,
            eventType: 'LEG_ENDED',
            zoneActivity: 'LEG_ENDED',
            eventDirection: null,
            retestCount: endedZ.v5RetestCount,
            barIndex,
            completedNativeCount: htfBarIndex,
            candle,
            atr14,
            touchExtremePrice: null,
            phlLegIdOverride: endedZ.phlLegId ?? phlLegContext?.previousPhlLegId ?? null
        }));
    }

    // Mirror active zones into canonStep.nextState so legacy V5 tests inspecting state.cbcState.activeZones stay compatible
    const mirroredActive: DTFXStrictCBCActiveZone[] = finalActiveZones.map(m => Object.freeze({
        zoneId: m.numericZoneId,
        direction: m.zoneDirection,
        isChoch: m.isChoch,
        createdSourceBarIndex: m.createdSourceBarIndex,
        createdSourceTimestamp: m.createdSourceTimestamp,
        createdConfirmationBarIndex: m.createdBaseBarIndex,
        createdConfirmationTimestamp: m.createdConfirmationTimestamp,
        zoneTop: m.zoneTop,
        zoneBot: m.zoneBot,
        fib03: m.fib03,
        fib05: m.fib05,
        fib07: m.fib07,
        retestCount: Math.min(m.v5RetestCount, config.maxRetestsPerZone),
        wasOutsideSinceLastEvent: m.v5WasOutsideSinceLastEvent,
        lastRetestBarIndex: m.v5LastRetestBaseBarIndex
    }));

    const nextCbcCompat: DTFXStrictCBCState = Object.freeze({
        ...canonStep.nextState,
        activeZones: Object.freeze(mirroredActive)
    });

    const nextState: V5DTFXStrictCBCState = Object.freeze({
        strictDtfxState,
        strictCbcState,
        strictPrevPivot,
        strictSubIndex,
        htfBarIndex,
        formingBucket: activeBucket,
        phaseHighChart,
        phaseLowChart,
        phaseHighPhlLegId,
        phaseLowPhlLegId,
        prevHtfClose,
        lastProcessedTimestamp: candle.time,
        lastProcessedBarIndex: barIndex,
        isLegCoupled,
        currentPhlLegId: targetLegId,
        currentPhlLegStartBar: nextLegStartBar,
        legT,
        legB,
        legDir,
        legTDir,
        legBosUpCheck,
        legBosDownCheck,
        legPhaseHigh,
        legPhaseLow,
        nextNumericZoneId,
        activeZones: Object.freeze(finalActiveZones),
        historicalDemandBreakCount: demandBreaks,
        historicalSupplyBreakCount: supplyBreaks,
        historicalLegEndedCount: legEndedCount,
        historicalMitigatedDemandCount: mitigatedDemandCount,
        historicalMitigatedSupplyCount: mitigatedSupplyCount,
        cbcState: nextCbcCompat
    });
    assertV5DTFXStrictCBCStateConsistency(nextState, config);

    return {
        nextState,
        lifecycleEvents: Object.freeze(lifecycleEvents)
    };
}

export function stepDTFXStrictCBCV5Multi(
    candle: ML1Candle,
    barIndex: number,
    state: V5DTFXStrictCBCMultiState,
    configs: readonly DTFXStrictCBCConfig[],
    isDiscontinuity: boolean,
    atr14: number | null,
    phlLegContexts?: V5PHLMultiLegContext,
    options?: { readonly enableBodyFib05Mitigation?: boolean }
): {
    readonly nextState: V5DTFXStrictCBCMultiState;
    readonly lifecycleEvents: readonly V5DTFXLifecycleEvent[];
} {
    if (!Array.isArray(configs as unknown) || configs.length === 0) {
        throw new Error('V5 DTFX Multi Error: configs must be non-empty.');
    }
    const baseSymbol = configs[0].symbol;
    const seenTfs = new Set<V5ZoneTimeframe>();
    const mutableState: Record<V5ZoneTimeframe, V5DTFXStrictCBCState> = { ...state };
    const allEvents: V5DTFXLifecycleEvent[] = [];

    for (const cfg of configs) {
        if (cfg.zoneTimeframe === '15m') throw new Error('V5 DTFX Multi Error: 15m timeframe is excluded in V5.');
        if (cfg.symbol !== baseSymbol) throw new Error(`V5 DTFX Multi Error: mixed symbols '${cfg.symbol}' vs '${baseSymbol}'.`);
        const tf = cfg.zoneTimeframe as V5ZoneTimeframe;
        if (seenTfs.has(tf)) throw new Error(`V5 DTFX Multi Error: duplicate timeframe '${tf}'.`);
        seenTfs.add(tf);
        const res = stepDTFXStrictCBCV5(
            candle,
            barIndex,
            mutableState[tf],
            cfg,
            isDiscontinuity,
            atr14,
            phlLegContexts ? phlLegContexts[tf] : undefined,
            options
        );
        mutableState[tf] = res.nextState;
        allEvents.push(...res.lifecycleEvents);
    }

    if (options?.enableBodyFib05Mitigation === true) {
        const phaseRank: Readonly<Record<string, number>> = {
            LEG_ENDED: 0,
            BROKEN: 1,
            GAP_RESET: 1,
            CREATED: 2,
            RETESTED: 3,
            MITIGATED: 4,
            EVICTED: 5
        };
        allEvents.sort((a, b) =>
            a.confirmationBaseBarIndex - b.confirmationBaseBarIndex ||
            a.zoneTimeframe.localeCompare(b.zoneTimeframe) ||
            (phaseRank[a.eventType] ?? 9) - (phaseRank[b.eventType] ?? 9) ||
            a.lifecycleId.localeCompare(b.lifecycleId)
        );
    } else {
        allEvents.sort((a, b) =>
            a.confirmationBaseBarIndex - b.confirmationBaseBarIndex ||
            a.zoneTimeframe.localeCompare(b.zoneTimeframe) ||
            a.eventType.localeCompare(b.eventType) ||
            a.lifecycleId.localeCompare(b.lifecycleId)
        );
    }

    return {
        nextState: Object.freeze(mutableState),
        lifecycleEvents: Object.freeze(allEvents)
    };
}

export function getV5DTFXActiveZoneViews(
    multiState: V5DTFXStrictCBCMultiState,
    currentBarIndex: number,
    timeframes: readonly V5ZoneTimeframe[] = V5_DTFX_STRICTCBC_TIMEFRAMES
): readonly V5DTFXActiveZoneView[] {
    const views: V5DTFXActiveZoneView[] = [];
    for (const tf of timeframes) {
        const tfState = multiState[tf];
        const currentNativeIdx = Math.max(0, tfState.htfBarIndex - 1);
        for (const meta of tfState.activeZones) {
            views.push(Object.freeze({
                meta,
                retestCount: meta.v5RetestCount,
                wasOutsideSinceLastEvent: meta.v5WasOutsideSinceLastEvent,
                zoneAgeBaseBars: currentBarIndex - meta.createdBaseBarIndex,
                zoneAgeHtfBars: currentNativeIdx - meta.createdNativeBarIndex
            }));
        }
    }
    return Object.freeze(views);
}
