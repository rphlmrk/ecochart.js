import type {
    HTFAggregationState,
    MTFCandle,
    HTFIncompleteDiagnostic,
    HTFWindowCompleteness,
    MTFState,
    V4HTFAggregationState,
    V4MTFCandle,
    V4HTFIncompleteDiagnostic,
    V4MTFState
} from './MTFTypes';
import type {
    MTFTimeframeConfig,
    ValidatedMTFGlobalConfig,
    V4MTFTimeframeConfig,
    ValidatedV4MTFGlobalConfig
} from './MTFConfig';
import type { ML1Candle } from '../ML1FeatureTypes';
import {
    createInitialMTFState,
    createInitialV4MTFState,
    getUTCWindowBoundaries,
    isSourceTimestampInWindow,
    validateV4MTFState
} from './MTFState';

export interface HTFAggregationStepResult {
    readonly nextState: HTFAggregationState;
    readonly completedCandle: MTFCandle | null;
    readonly diagnostic: HTFIncompleteDiagnostic | null;
    readonly diagnostics: readonly HTFIncompleteDiagnostic[];
}

export interface MTFAggregatorStepResult {
    readonly nextState: MTFState;
    readonly completed15m: MTFCandle | null;
    readonly diagnostic15m: HTFIncompleteDiagnostic | null;
    readonly diagnostics15m: readonly HTFIncompleteDiagnostic[];
    readonly completed1h: MTFCandle | null;
    readonly diagnostic1h: HTFIncompleteDiagnostic | null;
    readonly diagnostics1h: readonly HTFIncompleteDiagnostic[];
}

/**
 * Pure Single-Timeframe Aggregation Step.
 * Tracks observed stream chronology and timestamps, diagnoses every closed or
 * skipped window, and executes REJECT_AND_RESET for incomplete windows.
 */
export interface GenericHTFAggregationState<TF extends string> {
    readonly currentWindowOpen: number | null;
    readonly currentWindowClose: number | null;
    readonly sourceCandles: readonly ML1Candle[];
    readonly sourceTimestamps: readonly number[];
    readonly observedTimestamps: readonly number[];
    readonly actualSourceCount: number;
    readonly runningOpen: number | null;
    readonly runningHigh: number | null;
    readonly runningLow: number | null;
    readonly runningClose: number | null;
    readonly runningVolume: number;
    readonly duplicateCount: number;
    readonly invalidSourceCount: number;
    readonly lastObservedSourceTimestamp: number | null;
    readonly lastAcceptedSourceTimestamp: number | null;
    readonly lastCompletedCandle: {
        readonly timeframe: TF;
        readonly openTimestamp: number;
        readonly closeTimestamp: number;
        readonly open: number;
        readonly high: number;
        readonly low: number;
        readonly close: number;
        readonly volume: number;
        readonly sourceObservationCount: number;
        readonly completeness: 'COMPLETE';
    } | null;
    readonly lastDiagnostic: {
        readonly timeframe: TF;
        readonly openTimestamp: number;
        readonly closeTimestamp: number;
        readonly expectedSourceCount: number;
        readonly actualSourceCount: number;
        readonly missingTimestamps: readonly number[];
        readonly duplicateCount: number;
        readonly invalidSourceCount: number;
        readonly completeness: HTFWindowCompleteness;
    } | null;
}

export function stepHTFAggregation(
    candle: ML1Candle,
    isSourceValid: boolean,
    previousState: HTFAggregationState,
    config: MTFTimeframeConfig
): HTFAggregationStepResult {
    return stepHTFAggregationGeneric(candle, isSourceValid, previousState, config);
}

function stepHTFAggregationGeneric<TF extends string>(
    candle: ML1Candle,
    isSourceValid: boolean,
    previousState: GenericHTFAggregationState<TF>,
    config: { readonly timeframe: TF; readonly durationMs: number; readonly gapPolicy: 'REJECT_AND_RESET' }
): {
    readonly nextState: GenericHTFAggregationState<TF>;
    readonly completedCandle: GenericHTFAggregationState<TF>['lastCompletedCandle'];
    readonly diagnostic: GenericHTFAggregationState<TF>['lastDiagnostic'];
    readonly diagnostics: readonly NonNullable<GenericHTFAggregationState<TF>['lastDiagnostic']>[];
} {
    const durationMs = config.durationMs;
    const expectedCount = Math.round(durationMs / 60_000);

    let completedCandle: GenericHTFAggregationState<TF>['lastCompletedCandle'] = null;
    const emittedDiagnostics: NonNullable<GenericHTFAggregationState<TF>['lastDiagnostic']>[] = [];
    let lastCompleted = previousState.lastCompletedCandle;
    let lastDiag = previousState.lastDiagnostic;

    const currentWinOpen = previousState.currentWindowOpen;
    const currentWinClose = previousState.currentWindowClose;
    const lastObserved = previousState.lastObservedSourceTimestamp;

    if (lastObserved !== null && candle.time <= lastObserved) {
        if (previousState.observedTimestamps.includes(candle.time)) {
            return {
                nextState: Object.freeze({
                    ...previousState,
                    duplicateCount: previousState.duplicateCount + 1
                }),
                completedCandle: null,
                diagnostic: null,
                diagnostics: Object.freeze([])
            };
        }
        return {
            nextState: Object.freeze({
                ...previousState,
                invalidSourceCount: previousState.invalidSourceCount + 1
            }),
            completedCandle: null,
            diagnostic: null,
            diagnostics: Object.freeze([])
        };
    }

    // Close the active window only when the incoming record reaches/passes its exclusive end.
    const isWindowClosed = currentWinOpen !== null &&
        currentWinClose !== null &&
        candle.time >= currentWinClose;

    if (isWindowClosed) {
        const expectedTimestamps: number[] = [];
        for (let t = currentWinOpen; t < currentWinClose!; t += 60_000) {
            expectedTimestamps.push(t);
        }

        const recordedSet = new Set(previousState.sourceTimestamps);
        const missingTimestamps = expectedTimestamps.filter(t => !recordedSet.has(t));

        const isExactCount = previousState.actualSourceCount === expectedCount;
        const noMissing = missingTimestamps.length === 0;
        const noDuplicates = previousState.duplicateCount === 0;
        const noInvalids = previousState.invalidSourceCount === 0;

        const isWindowComplete = isExactCount &&
            noMissing &&
            noDuplicates &&
            noInvalids &&
            previousState.runningOpen !== null;

        if (isWindowComplete) {
            completedCandle = Object.freeze({
                timeframe: config.timeframe,
                openTimestamp: currentWinOpen,
                closeTimestamp: currentWinClose,
                open: previousState.runningOpen,
                high: previousState.runningHigh!,
                low: previousState.runningLow!,
                close: previousState.runningClose!,
                volume: previousState.runningVolume,
                sourceObservationCount: previousState.actualSourceCount,
                completeness: 'COMPLETE'
            });
            lastCompleted = completedCandle;
        } else {
            // Window failed completeness: classify cause and execute REJECT_AND_RESET
            let failureReason: HTFWindowCompleteness = 'INCOMPLETE_MISSING';
            if (!noInvalids) {
                failureReason = 'INCOMPLETE_INVALID';
            } else if (!noDuplicates) {
                failureReason = 'INCOMPLETE_DUPLICATE';
            }

            const activeDiagnostic = Object.freeze({
                timeframe: config.timeframe,
                openTimestamp: currentWinOpen,
                closeTimestamp: currentWinClose,
                expectedSourceCount: expectedCount,
                actualSourceCount: previousState.actualSourceCount,
                missingTimestamps: Object.freeze(missingTimestamps),
                duplicateCount: previousState.duplicateCount,
                invalidSourceCount: previousState.invalidSourceCount,
                completeness: failureReason
            });

            emittedDiagnostics.push(activeDiagnostic);
            lastDiag = activeDiagnostic;
            lastCompleted = null;
        }
    }

    const targetBounds = getUTCWindowBoundaries(candle.time, durationMs);
    const targetWinOpen = targetBounds.openTimestamp;
    const targetWinClose = targetBounds.closeTimestamp;

    if (currentWinClose !== null && targetWinOpen > currentWinClose) {
        for (let skipOpen = currentWinClose; skipOpen < targetWinOpen; skipOpen += durationMs) {
            const skipClose = skipOpen + durationMs;
            const skippedTimestamps: number[] = [];
            for (let t = skipOpen; t < skipClose; t += 60_000) {
                skippedTimestamps.push(t);
            }
            const skippedDiagnostic: NonNullable<GenericHTFAggregationState<TF>['lastDiagnostic']> = Object.freeze({
                timeframe: config.timeframe,
                openTimestamp: skipOpen,
                closeTimestamp: skipClose,
                expectedSourceCount: expectedCount,
                actualSourceCount: 0,
                missingTimestamps: Object.freeze(skippedTimestamps),
                duplicateCount: 0,
                invalidSourceCount: 0,
                completeness: 'INCOMPLETE_MISSING'
            });
            emittedDiagnostics.push(skippedDiagnostic);
            lastDiag = skippedDiagnostic;
        }
        lastCompleted = null;
    }

    const isNewWindow = isWindowClosed || currentWinOpen === null || currentWinOpen !== targetWinOpen;
    const sourceSnapshot: ML1Candle = Object.freeze({ ...candle });
    const latestDiagnostic = emittedDiagnostics.length > 0
        ? emittedDiagnostics[emittedDiagnostics.length - 1]
        : null;

    if (isNewWindow) {
        if (!isSourceValid) {
            const nextState: GenericHTFAggregationState<TF> = Object.freeze({
                currentWindowOpen: targetWinOpen,
                currentWindowClose: targetWinClose,
                sourceCandles: Object.freeze([]),
                sourceTimestamps: Object.freeze([]),
                observedTimestamps: Object.freeze([candle.time]),
                actualSourceCount: 0,
                runningOpen: null,
                runningHigh: null,
                runningLow: null,
                runningClose: null,
                runningVolume: 0,
                duplicateCount: 0,
                invalidSourceCount: 1,
                lastObservedSourceTimestamp: candle.time,
                lastAcceptedSourceTimestamp: null,
                lastCompletedCandle: lastCompleted,
                lastDiagnostic: lastDiag
            });
            return {
                nextState,
                completedCandle,
                diagnostic: latestDiagnostic,
                diagnostics: Object.freeze(emittedDiagnostics)
            };
        }

        const nextState: GenericHTFAggregationState<TF> = Object.freeze({
            currentWindowOpen: targetWinOpen,
            currentWindowClose: targetWinClose,
            sourceCandles: Object.freeze([sourceSnapshot]),
            sourceTimestamps: Object.freeze([candle.time]),
            observedTimestamps: Object.freeze([candle.time]),
            actualSourceCount: 1,
            runningOpen: candle.open,
            runningHigh: candle.high,
            runningLow: candle.low,
            runningClose: candle.close,
            runningVolume: candle.volume,
            duplicateCount: 0,
            invalidSourceCount: 0,
            lastObservedSourceTimestamp: candle.time,
            lastAcceptedSourceTimestamp: candle.time,
            lastCompletedCandle: lastCompleted,
            lastDiagnostic: lastDiag
        });
        return {
            nextState,
            completedCandle,
            diagnostic: latestDiagnostic,
            diagnostics: Object.freeze(emittedDiagnostics)
        };
    }

    const isInside = currentWinOpen !== null &&
        currentWinClose !== null &&
        isSourceTimestampInWindow(candle.time, currentWinOpen, currentWinClose);

    if (!isSourceValid) {
        const nextState: GenericHTFAggregationState<TF> = Object.freeze({
            ...previousState,
            observedTimestamps: Object.freeze([...previousState.observedTimestamps, candle.time]),
            invalidSourceCount: previousState.invalidSourceCount + 1,
            lastObservedSourceTimestamp: candle.time,
            lastCompletedCandle: lastCompleted,
            lastDiagnostic: lastDiag
        });
        return {
            nextState,
            completedCandle,
            diagnostic: latestDiagnostic,
            diagnostics: Object.freeze(emittedDiagnostics)
        };
    }

    if (!isInside) {
        const nextState: GenericHTFAggregationState<TF> = Object.freeze({
            ...previousState,
            observedTimestamps: Object.freeze([...previousState.observedTimestamps, candle.time]),
            invalidSourceCount: previousState.invalidSourceCount + 1,
            lastObservedSourceTimestamp: candle.time,
            lastCompletedCandle: lastCompleted,
            lastDiagnostic: lastDiag
        });
        return {
            nextState,
            completedCandle,
            diagnostic: latestDiagnostic,
            diagnostics: Object.freeze(emittedDiagnostics)
        };
    }

    const rOpen = previousState.runningOpen === null ? candle.open : previousState.runningOpen;
    const rHigh = previousState.runningHigh === null ? candle.high : Math.max(previousState.runningHigh, candle.high);
    const rLow = previousState.runningLow === null ? candle.low : Math.min(previousState.runningLow, candle.low);
    const rClose = candle.close;
    const rVol = previousState.runningVolume + candle.volume;

    const nextState: GenericHTFAggregationState<TF> = Object.freeze({
        ...previousState,
        sourceCandles: Object.freeze([...previousState.sourceCandles, sourceSnapshot]),
        sourceTimestamps: Object.freeze([...previousState.sourceTimestamps, candle.time]),
        observedTimestamps: Object.freeze([...previousState.observedTimestamps, candle.time]),
        actualSourceCount: previousState.actualSourceCount + 1,
        runningOpen: rOpen,
        runningHigh: rHigh,
        runningLow: rLow,
        runningClose: rClose,
        runningVolume: rVol,
        lastObservedSourceTimestamp: candle.time,
        lastAcceptedSourceTimestamp: candle.time,
        lastCompletedCandle: lastCompleted,
        lastDiagnostic: lastDiag
    });

    return {
        nextState,
        completedCandle,
        diagnostic: latestDiagnostic,
        diagnostics: Object.freeze(emittedDiagnostics)
    };
}

/**
 * Steps the unified MTF Aggregator, advancing 15m and 1h with complete independence.
 * Enforces unified 1m clock monotonicity and rejects bar-index regressions.
 */
export function stepMTFAggregation(
    candle: ML1Candle,
    isSourceValid: boolean,
    previousMTFState: MTFState,
    config: ValidatedMTFGlobalConfig,
    barIndex?: number
): MTFAggregatorStepResult {
    const isBackwardsOrDuplicate = previousMTFState.last1mTimestamp !== null &&
        candle.time <= previousMTFState.last1mTimestamp;
    const previousBarIndex = previousMTFState.last1mBarIndex;
    const isBarIndexInvalid = barIndex !== undefined &&
        (!Number.isSafeInteger(barIndex) || barIndex < 0);
    const isBarIndexNonIncreasing = barIndex !== undefined &&
        previousBarIndex !== null &&
        !isBarIndexInvalid &&
        barIndex <= previousBarIndex;
    const isBarIndexRejected = isBarIndexInvalid || isBarIndexNonIncreasing;
    const effectiveSourceValid = isSourceValid && !isBarIndexRejected;

    const res15m = stepHTFAggregation(
        candle,
        effectiveSourceValid,
        previousMTFState.state15m.aggregation,
        config.config15m
    );

    const res1h = stepHTFAggregation(
        candle,
        effectiveSourceValid,
        previousMTFState.state1h.aggregation,
        config.config1h
    );

    const prev15mIdx = previousMTFState.state15m.lastCompletedBarIndex;
    const next15mIdx = res15m.completedCandle ? (prev15mIdx !== null ? prev15mIdx + 1 : 0) : prev15mIdx;

    const prev1hIdx = previousMTFState.state1h.lastCompletedBarIndex;
    const next1hIdx = res1h.completedCandle ? (prev1hIdx !== null ? prev1hIdx + 1 : 0) : prev1hIdx;

    const next1mTimestamp = isBackwardsOrDuplicate
        ? previousMTFState.last1mTimestamp
        : candle.time;
    const nextBarIndex = isBackwardsOrDuplicate || isBarIndexRejected
        ? previousBarIndex
        : (barIndex !== undefined ? barIndex : previousBarIndex);
    const nextState: MTFState = Object.freeze({
        stateVersion: previousMTFState.stateVersion,
        last1mBarIndex: nextBarIndex,
        last1mTimestamp: next1mTimestamp,
        state15m: Object.freeze({
            ...previousMTFState.state15m,
            aggregation: res15m.nextState,
            lastCompletedBarIndex: next15mIdx
        }),
        state1h: Object.freeze({
            ...previousMTFState.state1h,
            aggregation: res1h.nextState,
            lastCompletedBarIndex: next1hIdx
        })
    });

    return {
        nextState,
        completed15m: res15m.completedCandle,
        diagnostic15m: res15m.diagnostic,
        diagnostics15m: res15m.diagnostics,
        completed1h: res1h.completedCandle,
        diagnostic1h: res1h.diagnostic,
        diagnostics1h: res1h.diagnostics
    };
}

/**
 * Batch processing helper for testing batch-wrapper-versus-streaming equivalence.
 */
export function processMTFAggregationBatch(
    candles: { candle: ML1Candle; isSourceValid?: boolean }[],
    config: ValidatedMTFGlobalConfig,
    initialState?: MTFState
): {
    finalState: MTFState;
    completed15mCandles: MTFCandle[];
    completed1hCandles: MTFCandle[];
    diagnostics15m: HTFIncompleteDiagnostic[];
    diagnostics1h: HTFIncompleteDiagnostic[];
} {
    let state = initialState ?? createInitialMTFState();

    const completed15mCandles: MTFCandle[] = [];
    const completed1hCandles: MTFCandle[] = [];
    const diagnostics15m: HTFIncompleteDiagnostic[] = [];
    const diagnostics1h: HTFIncompleteDiagnostic[] = [];

    for (let i = 0; i < candles.length; i++) {
        const item = candles[i];
        const valid = item.isSourceValid ?? true;
        const res = stepMTFAggregation(item.candle, valid, state, config);
        state = res.nextState;

        if (res.completed15m) completed15mCandles.push(res.completed15m);
        diagnostics15m.push(...res.diagnostics15m);
        if (res.completed1h) completed1hCandles.push(res.completed1h);
        diagnostics1h.push(...res.diagnostics1h);
    }

    return {
        finalState: state,
        completed15mCandles,
        completed1hCandles,
        diagnostics15m,
        diagnostics1h
    };
}

// =========================================================================
// V4 MTF Aggregator (3m & 5m Half-Open UTC Windows + REJECT_AND_RESET)
// =========================================================================
export interface V4HTFAggregationStepResult {
    readonly nextState: V4HTFAggregationState;
    readonly completedCandle: V4MTFCandle | null;
    readonly diagnostic: V4HTFIncompleteDiagnostic | null;
    readonly diagnostics: readonly V4HTFIncompleteDiagnostic[];
}

export interface V4MTFAggregatorStepResult {
    readonly nextState: V4MTFState;
    readonly completed3m: V4MTFCandle | null;
    readonly diagnostic3m: V4HTFIncompleteDiagnostic | null;
    readonly diagnostics3m: readonly V4HTFIncompleteDiagnostic[];
    readonly completed5m: V4MTFCandle | null;
    readonly diagnostic5m: V4HTFIncompleteDiagnostic | null;
    readonly diagnostics5m: readonly V4HTFIncompleteDiagnostic[];
}

export function stepV4HTFAggregation(
    candle: ML1Candle,
    isSourceValid: boolean,
    previousState: V4HTFAggregationState,
    config: V4MTFTimeframeConfig
): V4HTFAggregationStepResult {
    return stepHTFAggregationGeneric(candle, isSourceValid, previousState, config);
}

export function stepV4MTFAggregation(
    candle: ML1Candle,
    isSourceValid: boolean,
    previousMTFState: V4MTFState,
    config: ValidatedV4MTFGlobalConfig,
    barIndex?: number,
    options: { readonly skipDeepValidation?: boolean } = {}
): V4MTFAggregatorStepResult {
    if (!options.skipDeepValidation) validateV4MTFState(previousMTFState, config);
    const isBackwardsOrDuplicate = previousMTFState.last1mTimestamp !== null &&
        candle.time <= previousMTFState.last1mTimestamp;
    const previousBarIndex = previousMTFState.last1mBarIndex;
    const isBarIndexInvalid = barIndex !== undefined &&
        (!Number.isSafeInteger(barIndex) || barIndex < 0);
    const isBarIndexNonIncreasing = barIndex !== undefined &&
        previousBarIndex !== null &&
        !isBarIndexInvalid &&
        barIndex <= previousBarIndex;
    const isBarIndexRejected = isBarIndexInvalid || isBarIndexNonIncreasing;
    const effectiveSourceValid = isSourceValid && !isBarIndexRejected && !isBackwardsOrDuplicate;

    const res3m = stepV4HTFAggregation(
        candle,
        effectiveSourceValid,
        previousMTFState.state3m.aggregation,
        config.config3m
    );
    const res5m = stepV4HTFAggregation(
        candle,
        effectiveSourceValid,
        previousMTFState.state5m.aggregation,
        config.config5m
    );

    const next1mTimestamp = isBackwardsOrDuplicate
        ? previousMTFState.last1mTimestamp
        : candle.time;
    const nextBarIndex = isBackwardsOrDuplicate || isBarIndexRejected
        ? previousBarIndex
        : (barIndex !== undefined ? barIndex : previousBarIndex);

    const nextState: V4MTFState = Object.freeze({
        stateVersion: 2 as const,
        last1mBarIndex: nextBarIndex,
        last1mTimestamp: next1mTimestamp,
        state3m: Object.freeze({
            ...previousMTFState.state3m,
            aggregation: res3m.nextState
        }),
        state5m: Object.freeze({
            ...previousMTFState.state5m,
            aggregation: res5m.nextState
        })
    });

    return {
        nextState,
        completed3m: res3m.completedCandle,
        diagnostic3m: res3m.diagnostic,
        diagnostics3m: res3m.diagnostics,
        completed5m: res5m.completedCandle,
        diagnostic5m: res5m.diagnostic,
        diagnostics5m: res5m.diagnostics
    };
}

export function processV4MTFAggregationBatch(
    candles: { candle: ML1Candle; isSourceValid?: boolean }[],
    config: ValidatedV4MTFGlobalConfig,
    initialState?: V4MTFState
): {
    finalState: V4MTFState;
    completed3mCandles: V4MTFCandle[];
    completed5mCandles: V4MTFCandle[];
    diagnostics3m: V4HTFIncompleteDiagnostic[];
    diagnostics5m: V4HTFIncompleteDiagnostic[];
} {
    let state = initialState ?? createInitialV4MTFState(config);
    const completed3mCandles: V4MTFCandle[] = [];
    const completed5mCandles: V4MTFCandle[] = [];
    const diagnostics3m: V4HTFIncompleteDiagnostic[] = [];
    const diagnostics5m: V4HTFIncompleteDiagnostic[] = [];

    for (let i = 0; i < candles.length; i++) {
        const item = candles[i];
        const valid = item.isSourceValid ?? true;
        const res = stepV4MTFAggregation(item.candle, valid, state, config);
        state = res.nextState;

        if (res.completed3m) completed3mCandles.push(res.completed3m);
        diagnostics3m.push(...res.diagnostics3m);
        if (res.completed5m) completed5mCandles.push(res.completed5m);
        diagnostics5m.push(...res.diagnostics5m);
    }

    return {
        finalState: state,
        completed3mCandles,
        completed5mCandles,
        diagnostics3m,
        diagnostics5m
    };
}