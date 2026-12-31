import { Graphics } from 'pixi.js';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import { parseColorAndAlpha, parseColor, type IndicatorLayout } from '../Indicator';
import {
    CausalTeacherIndicator,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherExportSpec,
    type CausalTeacherStepResult
} from '../CausalTeacherIndicator';
import {
    createInitialStrictCBCState,
    splitLarge5mCandleInto3Synth,
    stepStrictCBC,
    stepStrictCBCWithReset,
    STRICT_CBC_ZIGZAG_TEACHER_VERSION,
    type ChronosLargeCandleSplitMode,
    type StrictCBCCandle,
    type StrictCBCCandleTeacher,
    type StrictCBCState,
    type StrictZigZagLeg,
    type StrictZigZagPivot
} from '../mlr1/teachers/StrictCBCCore';

export {
    createInitialStrictCBCState,
    stepStrictCBC,
    stepStrictCBCWithReset,
    STRICT_CBC_ZIGZAG_TEACHER_VERSION,
    type StrictCBCCandle,
    type StrictCBCCandleTeacher,
    type StrictCBCState,
    type StrictZigZagLeg,
    type StrictZigZagPivot
};

export interface ConfirmedCBCEvent {
    eventId: string;
    symbol: string;
    timeframe: string;
    pivotBarIndex: number;
    confirmedBarIndex: number;
    pivotPrice: number;
    pivotType: 'high' | 'low';
    pivotLabel: 'HH' | 'LH' | 'HL' | 'LL';
    legDirection: 'up' | 'down';
    confirmationTimeMs: number;
    pivotTimeMs: number;
}

export interface StrictCBCZigZagConfig {
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
    readonly isHTF: boolean;
    readonly largeCandleSplit: ChronosLargeCandleSplitMode;
}

interface StrictCBCFormingBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly peakTime: number;
    readonly troughTime: number;
    readonly barCount: number;
}

export interface StrictCBCZigZagTeacherState {
    readonly cbcState: StrictCBCState | null;
    readonly prevPivot: StrictZigZagPivot | null;
    readonly subIdx: number;
    readonly resetPending: boolean;
    readonly phaseHighChartBar: number;
    readonly phaseLowChartBar: number;
    readonly phaseHighTime: number;
    readonly phaseLowTime: number;
    readonly prevTimestamp: number | null;
    readonly formingBucket: StrictCBCFormingBucket | null;
    readonly eventSeq: number;
}

export interface StrictCBCZigZagTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly trend: 1 | -1 | 0;
    readonly anchorHigh: number;
    readonly anchorLow: number;
    readonly candidateType: 'high' | 'low' | 'NONE';
    readonly candidatePrice: number;
    readonly candidateBarIndex: number;
    readonly candidateAgeBars: number;
    readonly confirmedPivotEvent: 1 | -1 | 0;
    readonly confirmedPivotPrice: number;
    readonly confirmedPivotLagBars: number;
    readonly confirmedPivotsOnBar: readonly StrictZigZagPivot[];
    readonly activePivotSnapshot: {
        readonly barIndex: number;
        readonly price: number;
        readonly type: 'high' | 'low';
    } | null;
}

/**
 * Strict CBC ZigZag Indicator (Unified CausalTeacherIndicator Module)
 *
 * High-performance, hardware-accelerated structural ZigZag:
 * - Swing High confirmed when a Bearish CBC Flip triggers (close < anchorLow)
 * - Swing Low confirmed when a Bullish CBC Flip triggers (close > anchorHigh)
 * - Automatic Market Structure classification (HH, LH, HL, LL)
 * - Multi-Timeframe Projection (Native Chart TF or Resampled HTF)
 * - Real-time active developing leg (showing the current unconfirmed swing)
 * - Single pure causal state machine shared identically between headless training and live chart rendering
 */
export class StrictCBCZigZagIndicator extends CausalTeacherIndicator<
    StrictCBCZigZagConfig,
    StrictCBCZigZagTeacherState,
    StrictCBCZigZagTelemetry
> {
    // Cached pivot structures to eliminate render-loop CPU overhead
    public cachedPivots: StrictZigZagPivot[] = [];
    public cachedLegs: StrictZigZagLeg[] = [];
    public activePivot: { barIndex: number; price: number; type: 'high' | 'low' } | null = null;

    private notifiedPivots = new Set<string>();
    private runtimeBaseIntervalMs: number | null = null;
    private lastSyncedLength = -1;
    private lastSyncedRev = -1;

    // Per-bar telemetry buffers for zero-allocation crosshair inspection
    public pivotTypes: Int8Array = new Int8Array(0);  // 1 = High, -1 = Low, 0 = None
    public pivotPrices: Float64Array = new Float64Array(0);
    public trends: Int8Array = new Int8Array(0);       // 1 = Bullish Push, -1 = Bearish Pullback

    // Milestone 1: Point-in-Time Causal Candidate & Anchor Tracking (Zero Backfill)
    public candidateTypes: Int8Array = new Int8Array(0);       // 1 = High, -1 = Low
    public candidatePrices: Float64Array = new Float64Array(0);
    public candidateBarIndices: Int32Array = new Int32Array(0);
    public candidateAges: Int32Array = new Int32Array(0);
    public anchorHighs: Float64Array = new Float64Array(0);
    public anchorLows: Float64Array = new Float64Array(0);
    public confirmedEvents: Int8Array = new Int8Array(0);      // 1 = High, -1 = Low, 0 = None
    public confirmedPrices: Float64Array = new Float64Array(0);
    public confirmedLags: Int32Array = new Int32Array(0);

    constructor() {
        super('STRICT_CBC_ZIGZAG', 'Strict CBC ZigZag');
        this.currentSymbol = 'BTCUSDT';
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            // Timeframe selection
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
                options: ['Current', '1m', '3m', '5m', '15m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', 'Custom HTF']
            },
            { id: 'customTfMins', name: 'Custom HTF Minutes', type: 'number', value: 60, min: 1, max: 43200, step: 1 },
            { id: 'largeCandleSplit', name: 'Large Candle Split (Synth3)', type: 'select', value: '0.40% (Synth3)', options: ['Off', '0.40% (Synth3)', '1.00% (Synth3)'] },

            // ZigZag Leg Styling
            { id: 'upLegColor', name: 'Up Leg Color', type: 'color', value: '#26A69A' },
            { id: 'downLegColor', name: 'Down Leg Color', type: 'color', value: '#EF5350' },
            { id: 'lineWidth', name: 'Line Thickness', type: 'number', value: 2, min: 1, max: 6, step: 0.5 },
            { id: 'showActiveLeg', name: 'Show Developing Leg', type: 'boolean', value: true },

            // Pivot Markers Styling
            { id: 'showPivots', name: 'Show Pivot Markers', type: 'boolean', value: true },
            { id: 'showEventMarkers', name: 'Show Confirmed Event Markers', type: 'boolean', value: true },
            { id: 'highEventMarkerColor', name: 'High Event Marker Color', type: 'color', value: '#EF5350' },
            { id: 'lowEventMarkerColor', name: 'Low Event Marker Color', type: 'color', value: '#26A69A' },
            { id: 'pivotRadius', name: 'Pivot Dot Radius', type: 'number', value: 3.5, min: 1, max: 10, step: 0.5 },
            { id: 'highColor', name: 'High Pivot Color', type: 'color', value: '#EF5350' },
            { id: 'lowColor', name: 'Low Pivot Color', type: 'color', value: '#26A69A' }
        ];
    }

    public override getExportSpec(): CausalTeacherExportSpec<StrictCBCZigZagTelemetry> {
        return {
            exportId: 'STRICT_CBC_ZIGZAG',
            schemaVersion: '1.0.0',
            role: 'SECONDARY_CONTEXT',
            columns: [
                { name: 'bar_index', type: 'number', extract: t => t.barIndex },
                { name: 'timestamp', type: 'number', extract: t => t.timestamp },
                { name: 'trend', type: 'number', extract: t => t.trend },
                { name: 'anchor_high', type: 'number', extract: t => t.anchorHigh },
                { name: 'anchor_low', type: 'number', extract: t => t.anchorLow },
                { name: 'candidate_type', type: 'string', extract: t => t.candidateType },
                { name: 'candidate_price', type: 'number', extract: t => t.candidatePrice },
                { name: 'candidate_bar_index', type: 'number', extract: t => t.candidateBarIndex },
                { name: 'candidate_age_bars', type: 'number', extract: t => t.candidateAgeBars },
                { name: 'confirmed_pivot_event', type: 'number', extract: t => t.confirmedPivotEvent },
                { name: 'confirmed_pivot_price', type: 'number', extract: t => t.confirmedPivotPrice },
                { name: 'confirmed_pivot_lag_bars', type: 'number', extract: t => t.confirmedPivotLagBars }
            ]
        };
    }

    public static getTimeframeOptions(currentInterval: string): string[] {
        const ALL = ['1m', '3m', '5m', '15m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w'];
        const currentMs = TimeframeResampler.parseMs(currentInterval);
        const filtered = ALL.filter(tf => TimeframeResampler.parseMs(tf) > currentMs);
        return ['Current', ...filtered, 'Custom HTF'];
    }

    public getTimeframeOptions(currentInterval: string): string[] {
        return StrictCBCZigZagIndicator.getTimeframeOptions(currentInterval);
    }

    public getEffectiveTfMs(chartTfMs: number): number {
        const mode = this.getParam<string>('timeframe', 'Current');
        if (mode === 'Current') return chartTfMs;
        if (mode === 'Custom' || mode === 'Custom HTF') {
            const mins = Math.max(1, this.getParam<number>('customTfMins', 60));
            return Math.max(mins * 60 * 1000, chartTfMs);
        }
        const parsedMs = TimeframeResampler.parseMs(mode.toLowerCase());
        return parsedMs <= chartTfMs ? chartTfMs : parsedMs;
    }

    protected override onParamsUpdated(): void {
        super.onParamsUpdated();
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.activePivot = null;
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        const tf = this.getParam<string>('timeframe', 'Current');
        this.name = tf === 'Current' ? 'Strict CBC ZigZag' : `Strict CBC ZigZag [${tf}]`;
    }

    protected override onStateHashKey(): string {
        const baseMs = this.runtimeBaseIntervalMs ?? 60_000;
        const tfMs = this.getEffectiveTfMs(baseMs);
        return `base=${baseMs}|tf=${tfMs}|split=${this.getParam<string>('largeCandleSplit', '0.40% (Synth3)')}`;
    }

    public override createConfig(): StrictCBCZigZagConfig {
        const tf = this.getParam<string>('timeframe', 'Current');
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? 60_000;
        const zoneIntervalMs = this.getEffectiveTfMs(baseIntervalMs);
        const isHTF = zoneIntervalMs > baseIntervalMs;
        const largeCandleSplit = this.getParam<ChronosLargeCandleSplitMode>('largeCandleSplit', '0.40% (Synth3)');
        return {
            symbol: this.currentSymbol || 'BTCUSDT',
            timeframe: tf,
            baseIntervalMs,
            zoneIntervalMs,
            expectedBarsPerBucket: Math.max(1, Math.round(zoneIntervalMs / baseIntervalMs)),
            isHTF,
            largeCandleSplit
        };
    }

    public override createInitialTeacherState(_config: StrictCBCZigZagConfig): StrictCBCZigZagTeacherState {
        return {
            cbcState: null,
            prevPivot: null,
            subIdx: 0,
            resetPending: true,
            phaseHighChartBar: 0,
            phaseLowChartBar: 0,
            phaseHighTime: 0,
            phaseLowTime: 0,
            prevTimestamp: null,
            formingBucket: null,
            eventSeq: 0
        };
    }

    protected override mapTelemetryToBarValue(telemetry: StrictCBCZigZagTelemetry): number {
        return telemetry.candidatePrice;
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: StrictCBCZigZagTeacherState,
        config: StrictCBCZigZagConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<StrictCBCZigZagTeacherState, StrictCBCZigZagTelemetry> {
        const hasMissingBaseBar =
            prevState.prevTimestamp !== null &&
            candle.time !== prevState.prevTimestamp + config.baseIntervalMs;
        const resetActive = barIndex === 0 || isDiscontinuity || hasMissingBaseBar;

        const cbcCandleBase: StrictCBCCandle = {
            time: candle.time,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close
        };

        // ---------------------------------------------------------------------
        // MODE 1: Native Chart Timeframe
        // ---------------------------------------------------------------------
        if (!config.isHTF) {
            if (config.largeCandleSplit === 'Off') {
                const useReset = resetActive || prevState.cbcState === null || prevState.resetPending;
                const stepResult: {
                    nextState: StrictCBCState;
                    teacher: StrictCBCCandleTeacher;
                    confirmedPivot: StrictZigZagPivot | null;
                } = useReset
                    ? (() => {
                        const resetStep = stepStrictCBCWithReset(
                            cbcCandleBase,
                            barIndex,
                            prevState.cbcState,
                            prevState.prevPivot,
                            isDiscontinuity || hasMissingBaseBar
                        );
                        return {
                            nextState: resetStep.nextState,
                            confirmedPivot: resetStep.confirmedPivot,
                            teacher: {
                                barIndex,
                                timestamp: candle.time,
                                trend: resetStep.nextState.isBullish ? 1 as const : -1 as const,
                                anchorHigh: resetStep.nextState.anchorHigh,
                                anchorLow: resetStep.nextState.anchorLow,
                                candidateType: resetStep.nextState.isBullish ? 'high' as const : 'low' as const,
                                candidatePrice: resetStep.nextState.isBullish
                                    ? resetStep.nextState.phaseHigh
                                    : resetStep.nextState.phaseLow,
                                candidateBarIndex: resetStep.nextState.isBullish
                                    ? resetStep.nextState.phaseHighIdx
                                    : resetStep.nextState.phaseLowIdx,
                                candidateAgeBars: 0,
                                confirmedPivotEvent: 0 as const,
                                confirmedPivotId: 0,
                                confirmedPivotPrice: 0,
                                confirmedPivotBarIndex: -1,
                                confirmedPivotConfirmedBarIndex: -1,
                                confirmedPivotLabel: 'NONE' as const,
                                confirmedPivotLagBars: 0
                            }
                        };
                    })()
                    : stepStrictCBC(cbcCandleBase, barIndex, prevState.cbcState!);

                const nextCbcState = stepResult.nextState;
                const confirmedPivot = stepResult.confirmedPivot;
                const nextPrevPivot = confirmedPivot
                    ? confirmedPivot
                    : (useReset ? null : prevState.prevPivot);
                let nextEventSeq = prevState.eventSeq;
                const events: CausalTeacherEvent[] = [];

                if (confirmedPivot) {
                    nextEventSeq++;
                    events.push(this.buildPivotEvent(confirmedPivot, barIndex, candle.time, config, nextEventSeq));
                }

                const teacher = stepResult.teacher;
                const activeSnap = nextCbcState.isBullish
                    ? { barIndex: nextCbcState.phaseHighIdx, price: nextCbcState.phaseHigh, type: 'high' as const }
                    : { barIndex: nextCbcState.phaseLowIdx, price: nextCbcState.phaseLow, type: 'low' as const };

                return {
                    nextState: {
                        cbcState: nextCbcState,
                        prevPivot: nextPrevPivot,
                        subIdx: barIndex + 1,
                        resetPending: false,
                        phaseHighChartBar: nextCbcState.phaseHighIdx,
                        phaseLowChartBar: nextCbcState.phaseLowIdx,
                        phaseHighTime: nextCbcState.phaseHighTime,
                        phaseLowTime: nextCbcState.phaseLowTime,
                        prevTimestamp: candle.time,
                        formingBucket: null,
                        eventSeq: nextEventSeq
                    },
                    telemetry: {
                        barIndex,
                        timestamp: candle.time,
                        trend: teacher.trend,
                        anchorHigh: teacher.anchorHigh,
                        anchorLow: teacher.anchorLow,
                        candidateType: teacher.candidateType,
                        candidatePrice: teacher.candidatePrice,
                        candidateBarIndex: teacher.candidateBarIndex,
                        candidateAgeBars: teacher.candidateAgeBars,
                        confirmedPivotEvent: teacher.confirmedPivotEvent,
                        confirmedPivotPrice: teacher.confirmedPivotPrice,
                        confirmedPivotLagBars: teacher.confirmedPivotLagBars,
                        confirmedPivotsOnBar: confirmedPivot ? [confirmedPivot] : [],
                        activePivotSnapshot: activeSnap
                    },
                    events
                };
            }

            // Native TF with largeCandleSplit ('0.40% (Synth3)' | '1.00% (Synth3)')
            const subCandles = splitLarge5mCandleInto3Synth({
                time: candle.time,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                peakChartBar: barIndex,
                troughChartBar: barIndex,
                splitMode: config.largeCandleSplit
            });

            let st = prevState.cbcState;
            let pPivot = resetActive ? null : prevState.prevPivot;
            let subIdx = resetActive ? 0 : prevState.subIdx;
            let phBar = resetActive ? barIndex : prevState.phaseHighChartBar;
            let plBar = resetActive ? barIndex : prevState.phaseLowChartBar;
            let phTime = resetActive ? candle.time : prevState.phaseHighTime;
            let plTime = resetActive ? candle.time : prevState.phaseLowTime;
            let nextEventSeq = prevState.eventSeq;

            const confirmedPivotsOnBar: StrictZigZagPivot[] = [];
            const events: CausalTeacherEvent[] = [];
            let lastTeacher: StrictCBCCandleTeacher | null = null;
            let lastMappedCandBar = barIndex;

            for (let s = 0; s < subCandles.length; s++) {
                const sc = subCandles[s];
                const subCandle: StrictCBCCandle = {
                    time: sc.time,
                    open: sc.open,
                    high: sc.high,
                    low: sc.low,
                    close: sc.close
                };
                const subDisc = (resetActive || prevState.resetPending) && s === 0;
                const useReset = subIdx === 0 || subDisc || st === null;

                const stepResult: {
                    nextState: StrictCBCState;
                    teacher: StrictCBCCandleTeacher;
                    confirmedPivot: StrictZigZagPivot | null;
                } = useReset
                    ? (() => {
                        const resetStep = stepStrictCBCWithReset(subCandle, subIdx, st, pPivot, subDisc);
                        return {
                            nextState: resetStep.nextState,
                            confirmedPivot: resetStep.confirmedPivot,
                            teacher: {
                                barIndex: subIdx,
                                timestamp: subCandle.time,
                                trend: resetStep.nextState.isBullish ? 1 as const : -1 as const,
                                anchorHigh: resetStep.nextState.anchorHigh,
                                anchorLow: resetStep.nextState.anchorLow,
                                candidateType: resetStep.nextState.isBullish ? 'high' as const : 'low' as const,
                                candidatePrice: resetStep.nextState.isBullish
                                    ? resetStep.nextState.phaseHigh
                                    : resetStep.nextState.phaseLow,
                                candidateBarIndex: resetStep.nextState.isBullish
                                    ? resetStep.nextState.phaseHighIdx
                                    : resetStep.nextState.phaseLowIdx,
                                candidateAgeBars: 0,
                                confirmedPivotEvent: 0 as const,
                                confirmedPivotId: 0,
                                confirmedPivotPrice: 0,
                                confirmedPivotBarIndex: -1,
                                confirmedPivotConfirmedBarIndex: -1,
                                confirmedPivotLabel: 'NONE' as const,
                                confirmedPivotLagBars: 0
                            }
                        };
                    })()
                    : stepStrictCBC(subCandle, subIdx, st!);

                st = stepResult.nextState;
                lastTeacher = stepResult.teacher;

                if (st.phaseHighIdx === subIdx) {
                    phBar = barIndex;
                    phTime = candle.time;
                }
                if (st.phaseLowIdx === subIdx) {
                    plBar = barIndex;
                    plTime = candle.time;
                }

                if (stepResult.confirmedPivot) {
                    const rawPiv = stepResult.confirmedPivot;
                    const mappedBarIdx = rawPiv.barIndex === subIdx
                        ? barIndex
                        : (rawPiv.type === 'high' ? phBar : plBar);
                    const mappedTime = rawPiv.barIndex === subIdx
                        ? candle.time
                        : (rawPiv.type === 'high' ? phTime : plTime);
                    const mappedPivot: StrictZigZagPivot = {
                        ...rawPiv,
                        barIndex: mappedBarIdx,
                        time: mappedTime,
                        confirmedBarIndex: barIndex
                    };
                    pPivot = rawPiv;
                    confirmedPivotsOnBar.push(mappedPivot);
                    nextEventSeq++;
                    events.push(this.buildPivotEvent(mappedPivot, barIndex, candle.time, config, nextEventSeq));
                } else if (subDisc) {
                    pPivot = null;
                }

                lastMappedCandBar = st.isBullish ? phBar : plBar;
                subIdx++;
            }

            const lastConfirmed = confirmedPivotsOnBar.length > 0
                ? confirmedPivotsOnBar[confirmedPivotsOnBar.length - 1]
                : null;
            const activeSnap = st
                ? (st.isBullish
                    ? { barIndex: phBar, price: st.phaseHigh, type: 'high' as const }
                    : { barIndex: plBar, price: st.phaseLow, type: 'low' as const })
                : null;

            return {
                nextState: {
                    cbcState: st,
                    prevPivot: pPivot,
                    subIdx,
                    resetPending: false,
                    phaseHighChartBar: phBar,
                    phaseLowChartBar: plBar,
                    phaseHighTime: phTime,
                    phaseLowTime: plTime,
                    prevTimestamp: candle.time,
                    formingBucket: null,
                    eventSeq: nextEventSeq
                },
                telemetry: {
                    barIndex,
                    timestamp: candle.time,
                    trend: lastTeacher ? lastTeacher.trend : 0,
                    anchorHigh: lastTeacher ? lastTeacher.anchorHigh : candle.high,
                    anchorLow: lastTeacher ? lastTeacher.anchorLow : candle.low,
                    candidateType: lastTeacher ? lastTeacher.candidateType : 'NONE',
                    candidatePrice: lastTeacher ? lastTeacher.candidatePrice : 0,
                    candidateBarIndex: lastMappedCandBar,
                    candidateAgeBars: Math.max(0, barIndex - lastMappedCandBar),
                    confirmedPivotEvent: lastConfirmed ? (lastConfirmed.type === 'high' ? 1 : -1) : 0,
                    confirmedPivotPrice: lastConfirmed ? lastConfirmed.price : 0,
                    confirmedPivotLagBars: lastConfirmed ? Math.max(0, barIndex - lastConfirmed.barIndex) : 0,
                    confirmedPivotsOnBar,
                    activePivotSnapshot: activeSnap
                },
                events
            };
        }

        // ---------------------------------------------------------------------
        // MODE 2: Higher Timeframe (HTF Bucket-Close Strict CBC)
        // ---------------------------------------------------------------------
        let cbcState = prevState.cbcState;
        let prevPivot = resetActive ? null : prevState.prevPivot;
        let subIdx = resetActive ? 0 : prevState.subIdx;
        let resetPending = resetActive || prevState.resetPending;
        let phBar = prevState.phaseHighChartBar;
        let plBar = prevState.phaseLowChartBar;
        let phTime = prevState.phaseHighTime;
        let plTime = prevState.phaseLowTime;
        let nextEventSeq = prevState.eventSeq;

        const bucketStart = Math.floor(candle.time / config.zoneIntervalMs) * config.zoneIntervalMs;
        let formingBucket = resetActive ? null : prevState.formingBucket;

        if (formingBucket !== null && bucketStart > formingBucket.bucketStart) {
            // Incomplete previous bucket interrupted before close -> reset HTF CBC cleanly
            formingBucket = null;
            prevPivot = null;
            subIdx = 0;
            resetPending = true;
        }

        if (formingBucket === null) {
            // Reject partial opening bucket: only open when aligned cleanly to bucketStart
            if (candle.time === bucketStart) {
                formingBucket = {
                    bucketStart,
                    open: candle.open,
                    high: candle.high,
                    low: candle.low,
                    close: candle.close,
                    peakChartBar: barIndex,
                    troughChartBar: barIndex,
                    peakTime: candle.time,
                    troughTime: candle.time,
                    barCount: 1
                };
            }
        } else if (bucketStart === formingBucket.bucketStart) {
            const newHigh = candle.high > formingBucket.high;
            const newLow = candle.low < formingBucket.low;
            formingBucket = {
                bucketStart,
                open: formingBucket.open,
                high: newHigh ? candle.high : formingBucket.high,
                low: newLow ? candle.low : formingBucket.low,
                close: candle.close,
                peakChartBar: newHigh ? barIndex : formingBucket.peakChartBar,
                troughChartBar: newLow ? barIndex : formingBucket.troughChartBar,
                peakTime: newHigh ? candle.time : formingBucket.peakTime,
                troughTime: newLow ? candle.time : formingBucket.troughTime,
                barCount: formingBucket.barCount + 1
            };
        }

        const expectedCloseTime = bucketStart + config.zoneIntervalMs - config.baseIntervalMs;
        const isBucketComplete =
            formingBucket !== null &&
            formingBucket.barCount === config.expectedBarsPerBucket &&
            candle.time === expectedCloseTime;

        if (!isBucketComplete) {
            const activeSnap = (!resetPending && cbcState)
                ? (cbcState.isBullish
                    ? { barIndex: phBar, price: cbcState.phaseHigh, type: 'high' as const }
                    : { barIndex: plBar, price: cbcState.phaseLow, type: 'low' as const })
                : null;
            return {
                nextState: {
                    cbcState: resetPending ? (cbcState ? { ...cbcState } : null) : cbcState,
                    prevPivot: resetPending ? null : prevPivot,
                    subIdx: resetPending ? 0 : subIdx,
                    resetPending,
                    phaseHighChartBar: resetPending ? barIndex : phBar,
                    phaseLowChartBar: resetPending ? barIndex : plBar,
                    phaseHighTime: resetPending ? candle.time : phTime,
                    phaseLowTime: resetPending ? candle.time : plTime,
                    prevTimestamp: candle.time,
                    formingBucket,
                    eventSeq: nextEventSeq
                },
                telemetry: {
                    barIndex,
                    timestamp: candle.time,
                    trend: (!resetPending && cbcState) ? (cbcState.isBullish ? 1 : -1) : 0,
                    anchorHigh: (!resetPending && cbcState) ? cbcState.anchorHigh : 0,
                    anchorLow: (!resetPending && cbcState) ? cbcState.anchorLow : 0,
                    candidateType: 'NONE',
                    candidatePrice: 0,
                    candidateBarIndex: 0,
                    candidateAgeBars: 0,
                    confirmedPivotEvent: 0,
                    confirmedPivotPrice: 0,
                    confirmedPivotLagBars: 0,
                    confirmedPivotsOnBar: [],
                    activePivotSnapshot: activeSnap
                },
                events: []
            };
        }

        // Bucket is complete: evaluate completed HTF candle (with optional Synth3 split)
        const completed = formingBucket!;
        const subCandles = splitLarge5mCandleInto3Synth({
            time: completed.bucketStart,
            open: completed.open,
            high: completed.high,
            low: completed.low,
            close: completed.close,
            peakChartBar: completed.peakChartBar,
            troughChartBar: completed.troughChartBar,
            splitMode: config.largeCandleSplit
        });

        const confirmedPivotsOnBar: StrictZigZagPivot[] = [];
        const events: CausalTeacherEvent[] = [];

        for (let s = 0; s < subCandles.length; s++) {
            const sc = subCandles[s];
            const subCandle: StrictCBCCandle = {
                time: sc.time,
                open: sc.open,
                high: sc.high,
                low: sc.low,
                close: sc.close
            };
            const isFirstSub = (subIdx === 0 || resetPending || cbcState === null) && s === 0;
            const stepRes: {
                readonly nextState: StrictCBCState;
                readonly confirmedPivot: StrictZigZagPivot | null;
            } = (subIdx === 0 || isFirstSub || cbcState === null)
                ? stepStrictCBCWithReset(subCandle, subIdx, cbcState, prevPivot, isFirstSub)
                : stepStrictCBC(subCandle, subIdx, cbcState);

            cbcState = stepRes.nextState;
            resetPending = false;

            // Snapshot prior extreme bar/time before updating phase for post-flip opposite side
            const preFlipHighBar = cbcState.phaseHighIdx === subIdx ? completed.peakChartBar : phBar;
            const preFlipHighTime = cbcState.phaseHighIdx === subIdx ? completed.peakTime : phTime;
            const preFlipLowBar = cbcState.phaseLowIdx === subIdx ? completed.troughChartBar : plBar;
            const preFlipLowTime = cbcState.phaseLowIdx === subIdx ? completed.troughTime : plTime;

            if (cbcState.phaseHighIdx === subIdx) {
                phBar = completed.peakChartBar;
                phTime = completed.peakTime;
            }
            if (cbcState.phaseLowIdx === subIdx) {
                plBar = completed.troughChartBar;
                plTime = completed.troughTime;
            }

            if (stepRes.confirmedPivot) {
                const rawPiv = stepRes.confirmedPivot;
                const mappedBarIdx = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completed.peakChartBar : preFlipHighBar)
                    : (rawPiv.barIndex === subIdx ? completed.troughChartBar : preFlipLowBar);
                const mappedTime = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completed.peakTime : preFlipHighTime)
                    : (rawPiv.barIndex === subIdx ? completed.troughTime : preFlipLowTime);
                const mappedPivot: StrictZigZagPivot = {
                    ...rawPiv,
                    barIndex: mappedBarIdx,
                    time: mappedTime,
                    confirmedBarIndex: barIndex
                };
                prevPivot = rawPiv;
                confirmedPivotsOnBar.push(mappedPivot);
                nextEventSeq++;
                events.push(this.buildPivotEvent(mappedPivot, barIndex, candle.time, config, nextEventSeq));
            }

            subIdx++;
        }

        const activeSnap = cbcState
            ? (cbcState.isBullish
                ? { barIndex: phBar, price: cbcState.phaseHigh, type: 'high' as const }
                : { barIndex: plBar, price: cbcState.phaseLow, type: 'low' as const })
            : null;
        const lastConfirmed = confirmedPivotsOnBar.length > 0
            ? confirmedPivotsOnBar[confirmedPivotsOnBar.length - 1]
            : null;

        return {
            nextState: {
                cbcState,
                prevPivot,
                subIdx,
                resetPending: false,
                phaseHighChartBar: phBar,
                phaseLowChartBar: plBar,
                phaseHighTime: phTime,
                phaseLowTime: plTime,
                prevTimestamp: candle.time,
                formingBucket: null,
                eventSeq: nextEventSeq
            },
            telemetry: {
                barIndex,
                timestamp: candle.time,
                trend: cbcState ? (cbcState.isBullish ? 1 : -1) : 0,
                anchorHigh: 0,
                anchorLow: 0,
                candidateType: 'NONE',
                candidatePrice: 0,
                candidateBarIndex: 0,
                candidateAgeBars: 0,
                confirmedPivotEvent: lastConfirmed ? (lastConfirmed.type === 'high' ? 1 : -1) : 0,
                confirmedPivotPrice: lastConfirmed ? lastConfirmed.price : 0,
                confirmedPivotLagBars: lastConfirmed ? Math.max(0, barIndex - lastConfirmed.barIndex) : 0,
                confirmedPivotsOnBar,
                activePivotSnapshot: activeSnap
            },
            events
        };
    }

    private buildPivotEvent(
        pivot: StrictZigZagPivot,
        confirmationBarIndex: number,
        confirmationTimestamp: number,
        config: StrictCBCZigZagConfig,
        seq: number
    ): CausalTeacherEvent {
        const eventType = pivot.type === 'high'
            ? (pivot.label === 'HH' ? 'CBC_HIGH_HH' : 'CBC_HIGH_LH')
            : (pivot.label === 'HL' ? 'CBC_LOW_HL' : 'CBC_LOW_LL');
        return {
            eventId: `${this.id}_${config.symbol}_${config.timeframe}_${confirmationTimestamp}_${seq}`,
            eventType,
            direction: pivot.type === 'high' ? 'bear' : 'bull',
            sourceBarIndex: pivot.barIndex,
            sourceTimestamp: pivot.time,
            confirmationBarIndex,
            confirmationTimestamp,
            structuralContext: {
                pivotId: pivot.id,
                pivotPrice: pivot.price,
                pivotType: pivot.type,
                pivotLabel: pivot.label,
                timeframe: config.timeframe,
                largeCandleSplit: config.largeCandleSplit
            }
        };
    }

    private detectDataStoreIntervalMs(ds: DataStore): number {
        const len = ds.length;
        if (len >= 2) {
            let minDt = Infinity;
            const limit = Math.min(len, 128);
            for (let i = 1; i < limit; i++) {
                const dt = ds.data[i * 6] - ds.data[(i - 1) * 6];
                if (Number.isFinite(dt) && dt > 0 && dt < minDt) {
                    minDt = dt;
                }
            }
            if (Number.isFinite(minDt)) return minDt;
        }
        const parsed = TimeframeResampler.parseMs((ds.interval || '1m').toLowerCase());
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 60_000;
    }

    private ensureTelemetryCapacity(requiredLength: number): void {
        if (requiredLength <= this.pivotTypes.length) return;

        const cap = Math.max(requiredLength, 256);
        const resize = <T extends ArrayBufferView>(arr: any, TypedArray: new (len: number) => T): T => {
            const next = new TypedArray(cap);
            (next as any).set(arr);
            return next;
        };

        this.pivotTypes = resize(this.pivotTypes, Int8Array);
        this.pivotPrices = resize(this.pivotPrices, Float64Array);
        this.trends = resize(this.trends, Int8Array);
        this.candidateTypes = resize(this.candidateTypes, Int8Array);
        this.candidatePrices = resize(this.candidatePrices, Float64Array);
        this.candidateBarIndices = resize(this.candidateBarIndices, Int32Array);
        this.candidateAges = resize(this.candidateAges, Int32Array);
        this.anchorHighs = resize(this.anchorHighs, Float64Array);
        this.anchorLows = resize(this.anchorLows, Float64Array);
        this.confirmedEvents = resize(this.confirmedEvents, Int8Array);
        this.confirmedPrices = resize(this.confirmedPrices, Float64Array);
        this.confirmedLags = resize(this.confirmedLags, Int32Array);
    }

    private syncChartArraysFromTelemetry(ds: DataStore, isClosedTick: boolean): void {
        const len = ds.length;
        this.ensureTelemetryCapacity(len);

        const rows = this.getCachedTelemetry();
        this.pivotTypes.fill(0, 0, Math.max(len, this.pivotTypes.length));
        this.pivotPrices.fill(0, 0, Math.max(len, this.pivotPrices.length));
        this.trends.fill(0, 0, Math.max(len, this.trends.length));
        this.candidateTypes.fill(0, 0, Math.max(len, this.candidateTypes.length));
        this.candidatePrices.fill(0, 0, Math.max(len, this.candidatePrices.length));
        this.candidateBarIndices.fill(0, 0, Math.max(len, this.candidateBarIndices.length));
        this.candidateAges.fill(0, 0, Math.max(len, this.candidateAges.length));
        this.anchorHighs.fill(0, 0, Math.max(len, this.anchorHighs.length));
        this.anchorLows.fill(0, 0, Math.max(len, this.anchorLows.length));
        this.confirmedEvents.fill(0, 0, Math.max(len, this.confirmedEvents.length));
        this.confirmedPrices.fill(0, 0, Math.max(len, this.confirmedPrices.length));
        this.confirmedLags.fill(0, 0, Math.max(len, this.confirmedLags.length));

        const pivots: StrictZigZagPivot[] = [];
        for (let i = 0; i < rows.length && i < len; i++) {
            const r = rows[i];
            this.trends[i] = r.trend;
            this.anchorHighs[i] = r.anchorHigh;
            this.anchorLows[i] = r.anchorLow;
            this.candidateTypes[i] = r.candidateType === 'high' ? 1 : (r.candidateType === 'low' ? -1 : 0);
            this.candidatePrices[i] = r.candidatePrice;
            this.candidateBarIndices[i] = r.candidateBarIndex;
            this.candidateAges[i] = r.candidateAgeBars;
            this.confirmedEvents[i] = r.confirmedPivotEvent;
            this.confirmedPrices[i] = r.confirmedPivotPrice;
            this.confirmedLags[i] = r.confirmedPivotLagBars;

            for (let p = 0; p < r.confirmedPivotsOnBar.length; p++) {
                const piv = r.confirmedPivotsOnBar[p];
                pivots.push(piv);
                if (piv.barIndex >= 0 && piv.barIndex < len) {
                    this.pivotTypes[piv.barIndex] = piv.type === 'high' ? 1 : -1;
                    this.pivotPrices[piv.barIndex] = piv.price;
                }
                if (isClosedTick && i >= len - 2) {
                    this.emitMLR1Event(piv, true, r.timestamp);
                }
            }
        }

        const legs: StrictZigZagLeg[] = [];
        for (let k = 1; k < pivots.length; k++) {
            const prev = pivots[k - 1];
            const curr = pivots[k];
            legs.push({
                from: prev,
                to: curr,
                direction: curr.price >= prev.price ? 'up' : 'down'
            });
        }

        this.cachedPivots = pivots;
        this.cachedLegs = legs;
        const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
        this.activePivot = lastRow?.activePivotSnapshot
            ? {
                barIndex: Math.min(len - 1, Math.max(0, lastRow.activePivotSnapshot.barIndex)),
                price: lastRow.activePivotSnapshot.price,
                type: lastRow.activePivotSnapshot.type
            }
            : null;
        this.lastSyncedLength = len;
        this.lastSyncedRev = (ds as any).revision ?? 0;
    }

    public override reset(): void {
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.activePivot = null;
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        this.pivotTypes.fill(0);
        this.pivotPrices.fill(0);
        this.trends.fill(0);
        this.candidateTypes.fill(0);
        this.candidatePrices.fill(0);
        this.candidateBarIndices.fill(0);
        this.candidateAges.fill(0);
        this.anchorHighs.fill(0);
        this.anchorLows.fill(0);
        this.confirmedEvents.fill(0);
        this.confirmedPrices.fill(0);
        this.confirmedLags.fill(0);
        super.reset();
    }

    public override calculate(ds: DataStore): void {
        if (ds.length > 0) {
            this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        }
        super.calculate(ds);
        this.syncChartArraysFromTelemetry(ds, false);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        if (ds.length > 0) {
            this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        }
        super.update(ds, isClosedTick);
        this.syncChartArraysFromTelemetry(ds, isClosedTick);
    }

    public override destroy(): void {
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.activePivot = null;
        this.pivotTypes = new Int8Array(0);
        this.pivotPrices = new Float64Array(0);
        this.trends = new Int8Array(0);
        this.candidateTypes = new Int8Array(0);
        this.candidatePrices = new Float64Array(0);
        this.candidateBarIndices = new Int32Array(0);
        this.candidateAges = new Int32Array(0);
        this.anchorHighs = new Float64Array(0);
        this.anchorLows = new Float64Array(0);
        this.confirmedEvents = new Int8Array(0);
        this.confirmedPrices = new Float64Array(0);
        this.confirmedLags = new Int32Array(0);
        super.destroy();
    }

    private emitMLR1Event(pivot: StrictZigZagPivot, isClosedTick: boolean, confirmationTimeMs: number): void {
        if (!isClosedTick) return;
        if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;

        const sym = this.currentSymbol || 'BTCUSDT';
        const paramTf = this.getParam<string>('timeframe', 'Current');
        const tf = paramTf === 'Current' ? (this.currentInterval || 'Current') : paramTf;
        const indVersion = 'v1';

        const eventId = `MLR1_${sym}_${tf}_${indVersion}_${confirmationTimeMs}_${pivot.time}_${pivot.type}`;
        if (this.notifiedPivots.has(eventId)) return;

        this.notifiedPivots.add(eventId);
        if (this.notifiedPivots.size > 200) {
            const firstKey = this.notifiedPivots.values().next().value;
            if (firstKey) this.notifiedPivots.delete(firstKey);
        }

        const isHigh = pivot.type === 'high';

        window.dispatchEvent(new CustomEvent('ecochart-alert', {
            detail: {
                id: this.id,
                paneId: this.paneId,
                timeframe: tf,
                title: `${isHigh ? 'Swing High' : 'Swing Low'} Confirmed [${pivot.label}]`,
                message: `${sym} (${tf}): Confirmed ${pivot.label} at $${pivot.price.toFixed(2)}`
            }
        }));

        const mlEvent: ConfirmedCBCEvent = {
            eventId,
            symbol: sym,
            timeframe: tf,
            pivotBarIndex: pivot.barIndex,
            confirmedBarIndex: pivot.confirmedBarIndex,
            pivotPrice: pivot.price,
            pivotType: pivot.type,
            pivotLabel: pivot.label,
            legDirection: isHigh ? 'down' : 'up',
            confirmationTimeMs,
            pivotTimeMs: pivot.time
        };

        window.dispatchEvent(new CustomEvent('ecochart-ml-r1-event', {
            detail: { ...mlEvent, paneId: this.paneId }
        }));
    }

    /**
     * Hardware-accelerated GPU Rendering
     * Batched draw calls for lines, active developing swing, and pivot dots.
     */
    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) return;

        const dsRev = (r.dataStore as any).revision ?? 0;
        if (
            this.lastSyncedLength !== r.dataStore.length ||
            this.lastSyncedRev !== dsRev ||
            this.getCachedTelemetry().length !== r.dataStore.length
        ) {
            this.calculate(r.dataStore);
        }

        const pivots = this.cachedPivots;
        const legs = this.cachedLegs;
        if (pivots.length === 0) return;

        const lineWidth = Math.max(1, this.getParam<number>('lineWidth', 2));
        const upLegColor = parseColorAndAlpha(this.getParam<string>('upLegColor', '#26A69A'), 1.0);
        const downLegColor = parseColorAndAlpha(this.getParam<string>('downLegColor', '#EF5350'), 1.0);

        const showPivots = this.getParam<boolean>('showPivots', true);
        const showEventMarkers = this.getParam<boolean>('showEventMarkers', true);
        const highEventColor = parseColorAndAlpha(this.getParam<string>('highEventMarkerColor', '#EF5350'), 0.95);
        const lowEventColor = parseColorAndAlpha(this.getParam<string>('lowEventMarkerColor', '#26A69A'), 0.95);
        const pivotRadius = Math.max(1.5, this.getParam<number>('pivotRadius', 3.5));
        const highColor = parseColorAndAlpha(this.getParam<string>('highColor', '#EF5350'), 1.0);
        const lowColor = parseColorAndAlpha(this.getParam<string>('lowColor', '#26A69A'), 1.0);

        const showActiveLeg = this.getParam<boolean>('showActiveLeg', true);
        const screenW = layout.chartWidth;
        const minX = -40;
        const maxX = screenW + 40;

        // --- 1. RENDER CONFIRMED UP LEGS (Single Batch) ---
        g.beginPath();
        let hasUp = false;
        for (let i = 0; i < legs.length; i++) {
            const leg = legs[i];
            if (leg.direction !== 'up') continue;

            const x1 = r.getCandleCenterX(leg.from.barIndex);
            const x2 = r.getCandleCenterX(leg.to.barIndex);
            if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) continue;

            const y1 = r.priceToY(leg.from.price);
            const y2 = r.priceToY(leg.to.price);

            g.moveTo(x1, y1).lineTo(x2, y2);
            hasUp = true;
        }
        if (hasUp) {
            g.stroke({ color: upLegColor.color, width: lineWidth, alpha: upLegColor.alpha });
        }

        // --- 2. RENDER CONFIRMED DOWN LEGS (Single Batch) ---
        g.beginPath();
        let hasDown = false;
        for (let i = 0; i < legs.length; i++) {
            const leg = legs[i];
            if (leg.direction !== 'down') continue;

            const x1 = r.getCandleCenterX(leg.from.barIndex);
            const x2 = r.getCandleCenterX(leg.to.barIndex);
            if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) continue;

            const y1 = r.priceToY(leg.from.price);
            const y2 = r.priceToY(leg.to.price);

            g.moveTo(x1, y1).lineTo(x2, y2);
            hasDown = true;
        }
        if (hasDown) {
            g.stroke({ color: downLegColor.color, width: lineWidth, alpha: downLegColor.alpha });
        }

        // --- 3. RENDER ACTIVE UNCONFIRMED DEVELOPING LEG ---
        if (showActiveLeg && this.activePivot && pivots.length > 0) {
            const lastPivot = pivots[pivots.length - 1];
            const x1 = r.getCandleCenterX(lastPivot.barIndex);
            const y1 = r.priceToY(lastPivot.price);

            const x2 = r.getCandleCenterX(this.activePivot.barIndex);
            const y2 = r.priceToY(this.activePivot.price);

            if (!(Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX)) {
                const isUp = this.activePivot.price >= lastPivot.price;
                const activeColor = isUp ? upLegColor : downLegColor;

                g.beginPath();
                g.moveTo(x1, y1).lineTo(x2, y2);
                g.stroke({
                    color: activeColor.color,
                    width: Math.max(1, lineWidth - 0.5),
                    alpha: 0.65
                });
            }
        }

        // --- 4. RENDER PIVOT DOTS & RINGS ---
        if (showPivots) {
            g.beginPath();
            let hasHighDots = false;
            for (let i = 0; i < pivots.length; i++) {
                const p = pivots[i];
                if (p.type !== 'high') continue;
                const px = r.getCandleCenterX(p.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(p.price);

                g.circle(px, py, pivotRadius);
                hasHighDots = true;
            }
            if (hasHighDots) {
                g.fill({ color: highColor.color, alpha: highColor.alpha });
                g.stroke({ color: 0xffffff, width: 1, alpha: 0.85 });
            }

            g.beginPath();
            let hasLowDots = false;
            for (let i = 0; i < pivots.length; i++) {
                const p = pivots[i];
                if (p.type !== 'low') continue;
                const px = r.getCandleCenterX(p.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(p.price);

                g.circle(px, py, pivotRadius);
                hasLowDots = true;
            }
            if (hasLowDots) {
                g.fill({ color: lowColor.color, alpha: lowColor.alpha });
                g.stroke({ color: 0xffffff, width: 1, alpha: 0.85 });
            }
        }

        // --- 5. RENDER CONFIRMED EVENT MARKERS ON CONFIRMATION BAR ---
        if (showEventMarkers) {
            for (const [targetType, clr] of [['high', highEventColor], ['low', lowEventColor]] as const) {
                g.beginPath();
                let hasMarkers = false;
                for (let i = 0; i < pivots.length; i++) {
                    const p = pivots[i];
                    if (p.type !== targetType) continue;
                    const cx = r.getCandleCenterX(p.confirmedBarIndex);
                    if (cx < minX || cx > maxX) continue;
                    const cy = targetType === 'high'
                        ? r.priceToY(r.dataStore.data[p.confirmedBarIndex * 6 + 2]) - 8
                        : r.priceToY(r.dataStore.data[p.confirmedBarIndex * 6 + 3]) + 8;
                    g.moveTo(cx, cy - 4).lineTo(cx + 4, cy).lineTo(cx, cy + 4).lineTo(cx - 4, cy).closePath();
                    hasMarkers = true;
                }
                if (hasMarkers) g.fill({ color: clr.color, alpha: clr.alpha });
            }
        }
    }

    /**
     * Crosshair Telemetry Inspector: Reports market swing state, latest pivot, and HH/HL structure.
     */
    public override getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number) {
        if (idx < 0 || idx >= ds.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }

        const pType = this.pivotTypes[idx];
        const pPrice = this.pivotPrices[idx];
        const trend = this.trends[idx];

        const upClr = parseColor(this.getParam('upLegColor', '#26A69A'));
        const downClr = parseColor(this.getParam('downLegColor', '#EF5350'));

        const fmt = (p: number) => {
            if (isNaN(p) || !isFinite(p) || p === 0) return '—';
            return p >= 10 ? p.toFixed(2) : p.toPrecision(5);
        };

        let valueStr = '';
        let valueColor = defaultTextClr;

        if (pType === 1) {
            valueStr = `Swing High Pivot: $${fmt(pPrice)}`;
            valueColor = downClr;
        } else if (pType === -1) {
            valueStr = `Swing Low Pivot: $${fmt(pPrice)}`;
            valueColor = upClr;
        } else if (trend === 1) {
            valueStr = `Bullish Leg ↗ (Latest H: $${fmt(this.activePivot?.price || 0)})`;
            valueColor = upClr;
        } else if (trend === -1) {
            valueStr = `Bearish Leg ↘ (Latest L: $${fmt(this.activePivot?.price || 0)})`;
            valueColor = downClr;
        } else {
            valueStr = `Active Pivots: ${this.cachedPivots.length}`;
        }

        return {
            label: this.name,
            valueStr,
            valueColor
        };
    }

    /**
     * Milestone 1 Headless Teacher Engine (Issue 2 Fix):
     * Directly delegates every candle to stepStrictCBC().
     * Produces identical pivot IDs, bar indices, confirmation indices, and teacher snapshots.
     */
    public static extractPointInTimeTeacher(ds: { data: Float64Array; length: number }): {
        teachers: StrictCBCCandleTeacher[];
        pivots: StrictZigZagPivot[];
    } {
        const len = ds.length;
        const data = ds.data;
        const teachers: StrictCBCCandleTeacher[] = new Array(len);
        const pivots: StrictZigZagPivot[] = [];

        if (len === 0) return { teachers, pivots };

        const candle0: StrictCBCCandle = {
            time: data[0],
            open: data[1],
            high: data[2],
            low: data[3],
            close: data[4]
        };
        let state = createInitialStrictCBCState(candle0);

        for (let i = 0; i < len; i++) {
            const base = i * 6;
            const candle: StrictCBCCandle = {
                time: data[base],
                open: data[base + 1],
                high: data[base + 2],
                low: data[base + 3],
                close: data[base + 4]
            };

            const stepResult = stepStrictCBC(candle, i, state);
            state = stepResult.nextState;

            teachers[i] = stepResult.teacher;
            if (stepResult.confirmedPivot) {
                pivots.push(stepResult.confirmedPivot);
            }
        }

        return { teachers, pivots };
    }
}
