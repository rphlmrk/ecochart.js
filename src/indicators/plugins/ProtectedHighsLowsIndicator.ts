import { BitmapText, Container, Graphics } from 'pixi.js';
import { parseColor, parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import { StrokeEngine } from '../../renderer/StrokeEngine';
import {
    CausalTeacherIndicator,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherExportSpec,
    type CausalTeacherStepResult
} from '../CausalTeacherIndicator';
import {
    createDefaultPHLConfig,
    createDefaultPHLV4Config,
    createInitialPHLState,
    createInitialV5PHLState,
    stepPHL,
    stepPHLV5,
    type PHLConfig,
    type PHLState,
    type V5PHLState
} from '../mlr1/teachers/ProtectedHighsLowsTeacher';
import {
    cloneStrictCbcPhlStandaloneState,
    createInitialStrictCbcPhlStandaloneState,
    splitLarge5mCandleInto3Synth,
    stepStrictCbcPhlSubBar,
    type ChronosLargeCandleSplitMode,
    type StrictCbcPhlStandaloneState
} from '../mlr1/teachers/StrictCBCCore';
import type { V5ZoneTimeframe } from '../mlr1/pipeline/V5OutcomeContracts';
import { updateWilderATR } from '../mlr1/volatility/ATR';
import type { ATRPeriodState } from '../mlr1/ML1FeatureTypes';
import type { StrategyEvent, StrategyEventType } from '../mlr1/teachers/StrategyEventTypes';

export type PhlPivotEngineMode = 'StrictCBC (PB)' | 'Strength=8';

export interface PHLV5ChartEntryZone {
    readonly zoneId: string;
    readonly direction: 1 | -1; // 1 = PHL_BUY_ZONE, -1 = PHL_SELL_ZONE
    readonly top: number;
    readonly bot: number;
    readonly startBar: number;
    readonly endBar: number;
    readonly status: 'ACTIVE' | 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET';
    readonly retestBars: readonly number[];
}

export interface PHLConfirmedPivotMarker {
    readonly barIndex: number;
    readonly confirmedBarIndex: number;
    readonly price: number;
    readonly type: 'high' | 'low';
}

export interface PHLTargetSegment {
    readonly startBar: number;
    readonly endBar: number;
    readonly price: number;
    readonly entryPrice: number;
    readonly stepNum: number;
    readonly dir: 1 | -1;
    readonly hit: boolean;
}

export interface PHLChartConfig {
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
    readonly isHTF: boolean;
    readonly phlPivotEngine: PhlPivotEngineMode;
    readonly largeCandleSplit: ChronosLargeCandleSplitMode;
    readonly pivotStrength: number;
    readonly useValidPullbacks: boolean;
    readonly extraValidPullbacks: boolean;
    readonly targetReset: string;
    readonly targetTrigger: string;
    readonly targetAtrLen: number;
    readonly targetStepMult: number;
    readonly showEntryZones: boolean;
}

interface PHLChartHtfBucket {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
    readonly firstChartBar: number;
    readonly lastChartBar: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly peakChartTime: number;
    readonly troughChartTime: number;
    readonly barCount: number;
    readonly isCorrupt: boolean;
}

interface PHLActiveTargetState {
    readonly startBar: number;
    readonly price: number;
    readonly anchorPrice: number;
    readonly stepNum: number;
    readonly dir: 1 | -1;
}

interface PHLChartStateZone {
    readonly zoneId: string;
    readonly dir: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly startBar: number;
}

export interface PHLChartState {
    readonly prevTimestamp: number | null;
    readonly prevChartClose: number | null;
    readonly chartAtr14State: ATRPeriodState | undefined;
    readonly chartTargetAtrState: ATRPeriodState | undefined;
    readonly htfAtrState: ATRPeriodState | undefined;
    readonly prevHtfClose: number | null;
    readonly prevBucketTime: number;
    readonly curTrailPrice: number;
    readonly curTrailDir: 1 | -1 | 0;
    readonly bullDir: 1 | -1 | 0;
    readonly eventSeq: number;
    readonly activeTarget: PHLActiveTargetState | null;

    // Strength=8 V4 state
    readonly v4PhlState: PHLState;
    readonly v4AcceptedIdx: number;
    readonly htfIdx: number;
    readonly htfBarAnchors: ReadonlyArray<readonly [number, { readonly peak: number; readonly trough: number }]>;
    readonly htfBucket: PHLChartHtfBucket | null;

    // Strength=8 V5 entry-zone state
    readonly v5PhlState: V5PHLState;
    readonly v5Idx: number;
    readonly v5PrevClose: number | null;
    readonly v5AtrState: ATRPeriodState | undefined;
    readonly v5ActiveZones: readonly PHLChartStateZone[];

    // StrictCBC (PB) state
    readonly cbcPhlState: StrictCbcPhlStandaloneState;
    readonly cbcBucket: PHLChartHtfBucket | null;
    readonly cbcActiveZones: readonly PHLChartStateZone[];
}

interface PHLStrategyOp {
    readonly eventType: StrategyEventType;
    readonly eventDirection: 'bull' | 'bear';
    readonly sourceBarIndex: number;
    readonly sourceTimestamp: number;
    readonly confirmationBarIndex: number;
    readonly confirmationTimestamp: number;
    readonly breakType: 'BOS' | 'MSS';
    readonly brokenLevelPrice: number;
    readonly hasProtectedLevel: boolean;
    readonly protectedLevelPrice: number | null;
    readonly barIndex: number | null; // Protected pivot chart bar index (POST_GAP_INDEX_KEYS compatible)
    readonly protectedLevelTimestamp: number | null;
    readonly atr14Valid: boolean;
    readonly distToProtectedAtr: number | null;
    readonly pbFromLowValid: boolean;
    readonly pbFromHighValid: boolean;
    readonly swingCount: number;
    readonly isExhaustion: boolean;
}

interface PHLTargetOp {
    readonly kind: 'SET_ACTIVE' | 'CLOSE_ACTIVE';
    readonly startBar: number;
    readonly endBar: number;
    readonly price: number;
    readonly anchorPrice: number;
    readonly stepNum: number;
    readonly dir: 1 | -1;
    readonly hit: boolean;
}

interface PHLV5ZoneOp {
    readonly kind: 'CREATED' | 'RETESTED' | 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET' | 'GAP_RESET_ALL';
    readonly zoneId: string;
    readonly dir: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly barIndex: number;
}

export interface PHLChartTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly bullState: 1 | -1 | 0;
    readonly trailPrice: number;
    readonly trailDir: 1 | -1 | 0;
    readonly pivotOps: readonly PHLConfirmedPivotMarker[];
    readonly strategyOps: readonly PHLStrategyOp[];
    readonly targetOps: readonly PHLTargetOp[];
    readonly v5ZoneOps: readonly PHLV5ZoneOp[];
}

export class ProtectedHighsLowsIndicator extends CausalTeacherIndicator<
    PHLChartConfig,
    PHLChartState,
    PHLChartTelemetry
> {
    public cachedEvents: StrategyEvent[] = [];
    public confirmedPivots: PHLConfirmedPivotMarker[] = [];
    public targetSegments: PHLTargetSegment[] = [];
    public entryZones: PHLV5ChartEntryZone[] = [];
    public trailPrices = new Float64Array(20000);
    public trailDirs = new Int8Array(20000);
    public bullStates = new Int8Array(20000);
    public discontinuityBreaks = new Uint8Array(20000);

    private runtimeBaseIntervalMs: number | null = null;
    private lastCalculatedLength = -1;
    private lastSyncedRenderKey = '';
    private labelContainer: Container | null = null;
    private labelPool: BitmapText[] = [];
    private gpuZoneData = new Float32Array(0);
    private gpuZoneCount = 0;
    private gpuZoneKey = '';

    constructor() {
        super('PHL_BOS_MSS', 'Protected Highs/Lows');
        this.currentSymbol = 'SOLUSDT';
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
                options: ['Current', '3m', '5m', 'Custom HTF']
            },
            { id: 'customTfMins', name: 'Custom HTF Minutes', type: 'number', value: 5, min: 1, max: 43200, step: 1 },
            {
                id: 'phlPivotEngine',
                name: 'PHL Pivot Engine',
                type: 'select',
                value: 'StrictCBC (PB)',
                options: ['StrictCBC (PB)', 'Strength=8']
            },
            {
                id: 'largeCandleSplit',
                name: 'Large Candle Split (Synth3)',
                type: 'select',
                value: '0.40% (Synth3)',
                options: ['Off', '0.40% (Synth3)', '1.00% (Synth3)']
            },
            { id: 'pivotStrength', name: 'Pivot Strength (Default: 8)', type: 'number', value: 8, min: 1, max: 50, step: 1 },
            { id: 'useValidPullbacks', name: 'Use Valid Pullback Criteria', type: 'boolean', value: true },
            { id: 'extraValidPullbacks', name: 'Specific Pullback Candle', type: 'boolean', value: false },
            { id: 'bullColor', name: 'Bullish BOS/MSS Color', type: 'color', value: '#089981' },
            { id: 'bearColor', name: 'Bearish BOS/MSS Color', type: 'color', value: '#F23645' },
            { id: 'showPhl', name: 'Show Protected Triangles (▲ / ▼)', type: 'boolean', value: true },
            { id: 'plColor', name: 'Protected Low Color', type: 'color', value: '#2962FF' },
            { id: 'phColor', name: 'Protected High Color', type: 'color', value: '#F23645' },
            { id: 'trailPhl', name: 'Show Protected Trail', type: 'boolean', value: true },
            { id: 'showTargets', name: 'Show ATR Targets', type: 'boolean', value: true },
            { id: 'showTargetHistory', name: 'Show Target History', type: 'boolean', value: true },
            { id: 'targetReset', name: 'Reset Targets On', type: 'select', value: 'MSS & BOS', options: ['MSS & BOS', 'MSS Only'] },
            { id: 'targetTrigger', name: 'Target Hit Trigger', type: 'select', value: 'Close Only', options: ['Close Only', 'Wick (High/Low)'] },
            { id: 'targetAtrLen', name: 'Target ATR Length', type: 'number', value: 14, min: 2, max: 100, step: 1 },
            { id: 'targetStepMult', name: 'Target Step (ATR Mult)', type: 'number', value: 2.0, min: 0.1, max: 10, step: 0.1 },
            { id: 'showEntryZones', name: 'V5: Show PHL Buy/Sell Entry Zones', type: 'boolean', value: true },
            { id: 'showEntryZoneHistory', name: 'V5: Show Historical Broken/Superseded Zones', type: 'boolean', value: true },
            { id: 'showZoneRetests', name: 'V5: Show PHL Zone Retest Markers', type: 'boolean', value: true },
            { id: 'entryZoneAlpha', name: 'V5: Entry Zone Fill Opacity', type: 'number', value: 0.14, min: 0.02, max: 0.6, step: 0.02 }
        ];
    }

    public override getExportSpec(): CausalTeacherExportSpec<PHLChartTelemetry> {
        return {
            exportId: 'PHL_BOS_MSS',
            schemaVersion: '1.0.0',
            role: 'PRIMARY_SETUP',
            columns: [
                { name: 'bar_index', type: 'number', extract: t => t.barIndex },
                { name: 'timestamp', type: 'number', extract: t => t.timestamp },
                { name: 'bull_state', type: 'number', extract: t => t.bullState },
                { name: 'trail_price', type: 'number', extract: t => t.trailPrice },
                { name: 'trail_direction', type: 'number', extract: t => t.trailDir },
                { name: 'pivot_op_count', type: 'number', extract: t => t.pivotOps.length },
                { name: 'strategy_op_count', type: 'number', extract: t => t.strategyOps.length },
                { name: 'target_op_count', type: 'number', extract: t => t.targetOps.length },
                { name: 'v5_zone_op_count', type: 'number', extract: t => t.v5ZoneOps.length }
            ]
        };
    }

    public static getTimeframeOptions(currentInterval: string): string[] {
        const ALL = ['1m', '3m', '5m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w'];
        const currentMs = TimeframeResampler.parseMs(currentInterval);
        const filtered = ALL.filter(tf => {
            const ms = TimeframeResampler.parseMs(tf);
            return ms > currentMs && ms % currentMs === 0;
        });
        return ['Current', ...filtered, 'Custom HTF'];
    }

    public getTimeframeOptions(currentInterval: string): string[] {
        return ProtectedHighsLowsIndicator.getTimeframeOptions(currentInterval);
    }

    public getEffectiveTfMs(chartTfMs: number): number {
        const mode = this.getParam<string>('timeframe', 'Current');
        if (mode === 'Current') return chartTfMs;
        if (mode === 'Custom' || mode === 'Custom HTF') {
            const rawMins = this.getParam<number>('customTfMins', 5);
            if (!Number.isSafeInteger(rawMins) || rawMins < 1 || rawMins > 43200) {
                return chartTfMs;
            }
            const customMs = rawMins * 60_000;
            if (customMs <= chartTfMs || customMs % chartTfMs !== 0) {
                return chartTfMs;
            }
            return customMs;
        }
        const parsedMs = TimeframeResampler.parseMs(mode.toLowerCase());
        if (parsedMs <= chartTfMs || parsedMs % chartTfMs !== 0) return chartTfMs;
        return parsedMs;
    }

    private inferBaseIntervalMs(ds: DataStore): number {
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

    private syncRuntimeBaseInterval(ds: DataStore): void {
        const nextMs = this.inferBaseIntervalMs(ds);
        if (this.runtimeBaseIntervalMs !== nextMs) {
            this.runtimeBaseIntervalMs = nextMs;
        }
    }

    public override createConfig(): PHLChartConfig {
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? 60_000;
        const zoneIntervalMs = this.getEffectiveTfMs(baseIntervalMs);
        const rawEngine = this.getParam<string>('phlPivotEngine', 'StrictCBC (PB)');
        const phlPivotEngine: PhlPivotEngineMode = rawEngine === 'Strength=8' ? 'Strength=8' : 'StrictCBC (PB)';
        const rawSplit = this.getParam<string>('largeCandleSplit', '0.40% (Synth3)');
        const largeCandleSplit: ChronosLargeCandleSplitMode =
            rawSplit === 'Off' || rawSplit === '1.00% (Synth3)' ? rawSplit : '0.40% (Synth3)';

        return {
            symbol: this.currentSymbol,
            timeframe: this.getParam<string>('timeframe', 'Current'),
            baseIntervalMs,
            zoneIntervalMs,
            expectedBarsPerBucket: Math.max(1, Math.round(zoneIntervalMs / baseIntervalMs)),
            isHTF: zoneIntervalMs > baseIntervalMs,
            phlPivotEngine,
            largeCandleSplit,
            pivotStrength: Math.max(1, Math.round(this.getParam<number>('pivotStrength', 8))),
            useValidPullbacks: this.getParam<boolean>('useValidPullbacks', true),
            extraValidPullbacks: this.getParam<boolean>('extraValidPullbacks', false),
            targetReset: this.getParam<string>('targetReset', 'MSS & BOS'),
            targetTrigger: this.getParam<string>('targetTrigger', 'Close Only'),
            targetAtrLen: Math.max(2, Math.round(this.getParam<number>('targetAtrLen', 14))),
            targetStepMult: Math.max(0.1, this.getParam<number>('targetStepMult', 2.0)),
            showEntryZones: this.getParam<boolean>('showEntryZones', true)
        };
    }

    protected override onStateHashKey(): string {
        const baseMs = this.runtimeBaseIntervalMs ?? 60_000;
        const tfMs = this.getEffectiveTfMs(baseMs);
        return [
            this.currentSymbol,
            baseMs,
            tfMs,
            this.getParam<string>('phlPivotEngine', 'StrictCBC (PB)'),
            this.getParam<string>('largeCandleSplit', '0.40% (Synth3)'),
            this.getParam<boolean>('showEntryZones', true)
        ].join(':');
    }

    public override createInitialTeacherState(_config: PHLChartConfig): PHLChartState {
        return {
            prevTimestamp: null,
            prevChartClose: null,
            chartAtr14State: undefined,
            chartTargetAtrState: undefined,
            htfAtrState: undefined,
            prevHtfClose: null,
            prevBucketTime: -1,
            curTrailPrice: 0,
            curTrailDir: 0,
            bullDir: 0,
            eventSeq: 0,
            activeTarget: null,
            v4PhlState: createInitialPHLState(),
            v4AcceptedIdx: 0,
            htfIdx: 0,
            htfBarAnchors: [],
            htfBucket: null,
            v5PhlState: createInitialV5PHLState(),
            v5Idx: 0,
            v5PrevClose: null,
            v5AtrState: undefined,
            v5ActiveZones: [],
            cbcPhlState: createInitialStrictCbcPhlStandaloneState(0),
            cbcBucket: null,
            cbcActiveZones: []
        };
    }

    protected override mapTelemetryToBarValue(telemetry: PHLChartTelemetry): number {
        return telemetry.trailPrice;
    }

    protected override onParamsUpdated(): void {
        super.onParamsUpdated();
        this.clearChartCaches();
        const tf = this.getParam<string>('timeframe', 'Current');
        this.name = tf === 'Current' ? 'Protected Highs/Lows' : `Protected Highs/Lows [${tf}]`;
    }

    protected override onResetTeacher(): void {
        this.clearChartCaches();
    }

    private clearChartCaches(): void {
        this.lastCalculatedLength = -1;
        this.lastSyncedRenderKey = '';
        this.cachedEvents = [];
        this.confirmedPivots = [];
        this.targetSegments = [];
        this.entryZones = [];
        this.gpuZoneKey = '';
        this.trailPrices.fill(0);
        this.trailDirs.fill(0);
        this.bullStates.fill(0);
        this.discontinuityBreaks.fill(0);
        this.hideLabels();
    }

    private ensureCapacity(len: number): void {
        if (len <= this.trailPrices.length) return;
        const cap = Math.max(len * 2, 20000);
        this.trailPrices = new Float64Array(cap);
        this.trailDirs = new Int8Array(cap);
        this.bullStates = new Int8Array(cap);
        this.discontinuityBreaks = new Uint8Array(cap);
    }

    private hideLabels(): void {
        for (const lbl of this.labelPool) {
            lbl.visible = false;
        }
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: PHLChartState,
        config: PHLChartConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<PHLChartState, PHLChartTelemetry> {
        const t = candle.time;
        const o = candle.open;
        const h = candle.high;
        const l = candle.low;
        const c = candle.close;
        const v = candle.volume;
        const baseMs = config.baseIntervalMs;
        const tfMs = config.zoneIntervalMs;

        const validOhlcv =
            Number.isSafeInteger(t) && t > 0 &&
            Number.isFinite(o) && o > 0 &&
            Number.isFinite(h) && h > 0 &&
            Number.isFinite(l) && l > 0 &&
            Number.isFinite(c) && c > 0 &&
            Number.isFinite(v) && v >= 0 &&
            h >= l && h >= Math.max(o, c) && l <= Math.min(o, c);

        const pivotOps: PHLConfirmedPivotMarker[] = [];
        const strategyOps: PHLStrategyOp[] = [];
        const targetOps: PHLTargetOp[] = [];
        const v5ZoneOps: PHLV5ZoneOp[] = [];
        const teacherEvents: CausalTeacherEvent[] = [];

        if (config.phlPivotEngine === 'Strength=8') {
            return this.stepBarStrength8(
                candle, barIndex, prevState, config, isDiscontinuity, validOhlcv,
                pivotOps, strategyOps, targetOps, v5ZoneOps, teacherEvents
            );
        }

        // =====================================================================
        // Engine 1 (Default): StrictCBC (PB=True) + Large Candle Split (Synth3)
        // =====================================================================
        let prevTimestamp = prevState.prevTimestamp;
        let prevChartClose = prevState.prevChartClose;
        let chartAtr14State = prevState.chartAtr14State;
        let chartTargetAtrState = prevState.chartTargetAtrState;
        let htfAtrState = prevState.htfAtrState;
        let prevHtfClose = prevState.prevHtfClose;
        let prevBucketTime = prevState.prevBucketTime;
        let curTrailPrice = prevState.curTrailPrice;
        let curTrailDir = prevState.curTrailDir;
        let bullDir = prevState.bullDir;
        let eventSeq = prevState.eventSeq;
        let activeTarget = prevState.activeTarget ? { ...prevState.activeTarget } : null;
        let cbcPhlState = cloneStrictCbcPhlStandaloneState(prevState.cbcPhlState);
        let cbcBucket = prevState.cbcBucket ? { ...prevState.cbcBucket } : null;
        let cbcActiveZones = prevState.cbcActiveZones.map(z => ({ ...z }));

        const timeBackwardOrInvalid = !validOhlcv || (prevTimestamp !== null && t <= prevTimestamp);
        const missingBaseBar = prevTimestamp !== null && t !== prevTimestamp + baseMs;
        const resetRequested = barIndex === 0 || isDiscontinuity || missingBaseBar || timeBackwardOrInvalid;

        const pushCbcGapResetEvent = (endBarVal: number, isCorrupt = false) => {
            eventSeq++;
            teacherEvents.push({
                eventId: `PHL_GAP_${eventSeq}`,
                eventType: 'GAP_RESET',
                direction: 'bull',
                sourceBarIndex: barIndex,
                sourceTimestamp: t,
                confirmationBarIndex: barIndex,
                confirmationTimestamp: t,
                structuralContext: { isCorrupt, zoneEndBar: endBarVal }
            });
        };

        if (timeBackwardOrInvalid) {
            if (cbcBucket !== null) {
                cbcBucket = { ...cbcBucket, isCorrupt: true };
            }
            activeTarget = null;
            cbcActiveZones = [];
            cbcPhlState = createInitialStrictCbcPhlStandaloneState(cbcPhlState.zoneSeq);
            prevChartClose = null;
            chartAtr14State = undefined;
            chartTargetAtrState = undefined;
            htfAtrState = undefined;
            prevHtfClose = null;
            prevBucketTime = -1;
            curTrailPrice = 0;
            curTrailDir = 0;
            bullDir = 0;
            pushCbcGapResetEvent(Math.max(0, barIndex - 1), true);

            return {
                nextState: {
                    ...prevState,
                    prevTimestamp,
                    prevChartClose: null,
                    chartAtr14State: undefined,
                    chartTargetAtrState: undefined,
                    htfAtrState,
                    prevHtfClose,
                    prevBucketTime,
                    curTrailPrice: 0,
                    curTrailDir: 0,
                    bullDir: 0,
                    eventSeq,
                    activeTarget: null,
                    cbcPhlState,
                    cbcBucket,
                    cbcActiveZones: []
                },
                telemetry: {
                    barIndex,
                    timestamp: t,
                    bullState: 0,
                    trailPrice: 0,
                    trailDir: 0,
                    pivotOps,
                    strategyOps,
                    targetOps,
                    v5ZoneOps
                },
                events: teacherEvents
            };
        }

        const discFlag = isDiscontinuity || missingBaseBar;
        if (discFlag) {
            curTrailPrice = 0;
            curTrailDir = 0;
            bullDir = 0;
            prevChartClose = null;
            chartAtr14State = undefined;
            chartTargetAtrState = undefined;
            htfAtrState = undefined;
            prevHtfClose = null;
            prevBucketTime = -1;
            cbcBucket = null;
            activeTarget = null;
            cbcActiveZones = [];
            cbcPhlState = createInitialStrictCbcPhlStandaloneState(cbcPhlState.zoneSeq);
            pushCbcGapResetEvent(Math.max(0, barIndex - 1), false);
        }

        const atr14Res = updateWilderATR(h, l, prevChartClose, 14, chartAtr14State, resetRequested);
        chartAtr14State = atr14Res.nextState;
        const tAtrRes = config.targetAtrLen === 14
            ? atr14Res
            : updateWilderATR(h, l, prevChartClose, config.targetAtrLen, chartTargetAtrState, resetRequested);
        if (config.targetAtrLen !== 14) {
            chartTargetAtrState = tAtrRes.nextState;
        }
        prevChartClose = c;
        prevTimestamp = t;

        const chartAtr14Val = atr14Res.isValid && atr14Res.atrValue > 0 ? atr14Res.atrValue : null;
        const chartStepAtr = (tAtrRes.isValid && tAtrRes.atrValue > 0 ? tAtrRes.atrValue : null) ?? (h - l);
        const zoneTfLabel: V5ZoneTimeframe =
            tfMs === 60_000 ? '1m' : tfMs === 180_000 ? '3m' : '5m';

        const applySubBarStep = (
            completedTime: number,
            completedOpen: number,
            completedHigh: number,
            completedLow: number,
            completedClose: number,
            peakChartBar: number,
            troughChartBar: number,
            peakChartTime: number,
            troughChartTime: number,
            atrVal: number | null,
            stepAtr: number
        ) => {
            const subCandles = splitLarge5mCandleInto3Synth({
                time: completedTime,
                open: completedOpen,
                high: completedHigh,
                low: completedLow,
                close: completedClose,
                peakChartBar,
                troughChartBar,
                peakChartTime,
                troughChartTime,
                splitMode: config.largeCandleSplit
            });

            const atr14Valid = atrVal !== null;
            for (const sub of subCandles) {
                const subRes = stepStrictCbcPhlSubBar({
                    st: cbcPhlState,
                    sub,
                    chartBarIdx: barIndex,
                    chartTimeMs: t,
                    chartClose: c,
                    zoneTfLabel,
                    useValidPullbacks: config.useValidPullbacks,
                    symbol: config.symbol
                });

                if (subRes.phlTerminated) {
                    const term = subRes.phlTerminated;
                    const idx = cbcActiveZones.findIndex(z => z.zoneId === term.zoneId);
                    if (idx !== -1) {
                        const existing = cbcActiveZones[idx];
                        cbcActiveZones.splice(idx, 1);
                        if (config.showEntryZones) {
                            v5ZoneOps.push({
                                kind: term.status,
                                zoneId: term.zoneId,
                                dir: existing.dir,
                                top: existing.top,
                                bot: existing.bot,
                                barIndex
                            });
                        }
                    }
                }

                if (subRes.phlCreatedInfo) {
                    const info = subRes.phlCreatedInfo;
                    const isBull = info.dir === 1;
                    const evType: StrategyEventType = isBull
                        ? (info.breakType === 'BOS' ? 'PHL_BOS_BULL' : 'PHL_MSS_BULL')
                        : (info.breakType === 'BOS' ? 'PHL_BOS_BEAR' : 'PHL_MSS_BEAR');
                    const distProtAtr = atrVal !== null
                        ? (isBull ? (completedClose - info.protPrice) / atrVal : (info.protPrice - completedClose) / atrVal)
                        : null;

                    strategyOps.push({
                        eventType: evType,
                        eventDirection: isBull ? 'bull' : 'bear',
                        sourceBarIndex: info.sourceBar,
                        sourceTimestamp: info.sourceTime,
                        confirmationBarIndex: barIndex,
                        confirmationTimestamp: t,
                        breakType: info.breakType,
                        brokenLevelPrice: info.brokenPrice,
                        hasProtectedLevel: true,
                        protectedLevelPrice: info.protPrice,
                        barIndex: info.protBar,
                        protectedLevelTimestamp: info.protTime,
                        atr14Valid,
                        distToProtectedAtr: distProtAtr !== null && Number.isFinite(distProtAtr) ? distProtAtr : null,
                        pbFromLowValid: cbcPhlState.pbFromLow.valid,
                        pbFromHighValid: cbcPhlState.pbFromHigh.valid,
                        swingCount: info.swingCount,
                        isExhaustion: info.isExhaustion
                    });

                    eventSeq++;
                    teacherEvents.push({
                        eventId: `PHL_${eventSeq}`,
                        eventType: evType,
                        direction: isBull ? 'bull' : 'bear',
                        sourceBarIndex: info.sourceBar,
                        sourceTimestamp: info.sourceTime,
                        confirmationBarIndex: barIndex,
                        confirmationTimestamp: t,
                        structuralContext: {
                            breakType: info.breakType,
                            brokenLevelPrice: info.brokenPrice,
                            hasProtectedLevel: true,
                            protectedLevelPrice: info.protPrice,
                            barIndex: info.protBar,
                            protectedLevelTimestamp: info.protTime,
                            atr14Valid,
                            distToProtectedAtr: distProtAtr !== null && Number.isFinite(distProtAtr) ? distProtAtr : null
                        }
                    });

                    pivotOps.push({
                        barIndex: info.protBar,
                        confirmedBarIndex: barIndex,
                        price: info.protPrice,
                        type: isBull ? 'low' : 'high'
                    });

                    curTrailPrice = info.protPrice;
                    curTrailDir = info.dir;
                    bullDir = info.dir;

                    if (config.targetReset === 'MSS & BOS' || info.breakType === 'MSS' || !activeTarget) {
                        if (activeTarget) {
                            targetOps.push({
                                kind: 'CLOSE_ACTIVE',
                                startBar: activeTarget.startBar,
                                endBar: barIndex,
                                price: activeTarget.price,
                                anchorPrice: activeTarget.anchorPrice,
                                stepNum: activeTarget.stepNum,
                                dir: activeTarget.dir,
                                hit: false
                            });
                        }
                        const targetPrice = info.brokenPrice + info.dir * stepAtr * config.targetStepMult;
                        if (Number.isFinite(targetPrice) && targetPrice > 0) {
                            activeTarget = {
                                startBar: barIndex,
                                price: targetPrice,
                                anchorPrice: info.brokenPrice,
                                stepNum: 1,
                                dir: info.dir
                            };
                            targetOps.push({
                                kind: 'SET_ACTIVE',
                                startBar: barIndex,
                                endBar: barIndex,
                                price: targetPrice,
                                anchorPrice: info.brokenPrice,
                                stepNum: 1,
                                dir: info.dir,
                                hit: false
                            });
                        }
                    }

                    if (config.showEntryZones) {
                        cbcActiveZones.push({
                            zoneId: info.zoneId,
                            dir: info.dir,
                            top: info.top,
                            bot: info.bot,
                            startBar: barIndex
                        });
                        v5ZoneOps.push({
                            kind: 'CREATED',
                            zoneId: info.zoneId,
                            dir: info.dir,
                            top: info.top,
                            bot: info.bot,
                            barIndex
                        });
                    }
                }
            }
        };

        // 1m / Chart-bar retest check BEFORE stepping HTF or current bar (matches ChronosV52/V5_TIMEFRAME_EVALUATION_CONTRACT)
        if (config.showEntryZones && cbcPhlState.activePhl !== null && !discFlag) {
            const ap = cbcPhlState.activePhl;
            if (barIndex > ap.startBar) {
                const wouldBreakOnCurrentClose = !config.isHTF &&
                    ((ap.dir === 1 && c < ap.bot) || (ap.dir === -1 && c > ap.top));
                const touched = h >= ap.bot && l <= ap.top;
                const outsideNow = ap.dir === 1 ? l > ap.top : h < ap.bot;
                if (!wouldBreakOnCurrentClose && touched && ap.wasOutsideSinceLastEvent && barIndex > ap.lastRetestBar) {
                    v5ZoneOps.push({
                        kind: 'RETESTED',
                        zoneId: ap.zoneId,
                        dir: ap.dir,
                        top: ap.top,
                        bot: ap.bot,
                        barIndex
                    });
                    cbcPhlState.activePhl = { ...ap, wasOutsideSinceLastEvent: false, lastRetestBar: barIndex };
                } else if (outsideNow && !ap.wasOutsideSinceLastEvent) {
                    cbcPhlState.activePhl = { ...ap, wasOutsideSinceLastEvent: true };
                }
            }
        }

        if (!config.isHTF) {
            const prevEventsLen = strategyOps.length;
            applySubBarStep(t, o, h, l, c, barIndex, barIndex, t, t, chartAtr14Val, chartStepAtr);
            if (strategyOps.length === prevEventsLen && activeTarget && barIndex > activeTarget.startBar) {
                const hit = config.targetTrigger === 'Wick (High/Low)'
                    ? (activeTarget.dir === 1 ? h >= activeTarget.price : l <= activeTarget.price)
                    : (activeTarget.dir === 1 ? c >= activeTarget.price : c <= activeTarget.price);
                if (hit) {
                    targetOps.push({
                        kind: 'CLOSE_ACTIVE',
                        startBar: activeTarget.startBar,
                        endBar: barIndex,
                        price: activeTarget.price,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: true
                    });
                    const nextPrice = activeTarget.price + activeTarget.dir * chartStepAtr * config.targetStepMult;
                    activeTarget = {
                        startBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum + 1,
                        dir: activeTarget.dir
                    };
                    targetOps.push({
                        kind: 'SET_ACTIVE',
                        startBar: barIndex,
                        endBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: false
                    });
                }
            }
        } else {
            // HTF bucket aggregation for StrictCBC (PB)
            const bStart = TimeframeResampler.getBucketStart(t, tfMs);
            if (cbcBucket !== null && bStart !== cbcBucket.time) {
                // Incomplete prior bucket flushed by newer bucket -> reset HTF engine & targets
                const flushedLastBar = cbcBucket.lastChartBar;
                htfAtrState = undefined;
                prevHtfClose = null;
                prevBucketTime = -1;
                curTrailPrice = 0;
                curTrailDir = 0;
                bullDir = 0;
                activeTarget = null;
                cbcActiveZones = [];
                cbcPhlState = createInitialStrictCbcPhlStandaloneState(cbcPhlState.zoneSeq);
                cbcBucket = null;
                pushCbcGapResetEvent(Math.max(0, flushedLastBar), false);
            }

            if (cbcBucket === null) {
                if (t === bStart) {
                    cbcBucket = {
                        time: bStart,
                        open: o,
                        high: h,
                        low: l,
                        close: c,
                        volume: v,
                        firstChartBar: barIndex,
                        lastChartBar: barIndex,
                        peakChartBar: barIndex,
                        troughChartBar: barIndex,
                        peakChartTime: t,
                        troughChartTime: t,
                        barCount: 1,
                        isCorrupt: false
                    };
                }
            } else {
                const newHigh = h > cbcBucket.high;
                const newLow = l < cbcBucket.low;
                cbcBucket = {
                    time: cbcBucket.time,
                    open: cbcBucket.open,
                    high: newHigh ? h : cbcBucket.high,
                    low: newLow ? l : cbcBucket.low,
                    close: c,
                    volume: cbcBucket.volume + v,
                    firstChartBar: cbcBucket.firstChartBar,
                    lastChartBar: barIndex,
                    peakChartBar: newHigh ? barIndex : cbcBucket.peakChartBar,
                    troughChartBar: newLow ? barIndex : cbcBucket.troughChartBar,
                    peakChartTime: newHigh ? t : cbcBucket.peakChartTime,
                    troughChartTime: newLow ? t : cbcBucket.troughChartTime,
                    barCount: cbcBucket.barCount + 1,
                    isCorrupt: cbcBucket.isCorrupt
                };
            }

            if (
                cbcBucket !== null &&
                !cbcBucket.isCorrupt &&
                cbcBucket.barCount === config.expectedBarsPerBucket &&
                t === bStart + tfMs - baseMs
            ) {
                const completed = cbcBucket;
                cbcBucket = null;

                const isHtfReset = prevBucketTime === -1;
                prevBucketTime = completed.time;
                const hAtrRes = updateWilderATR(completed.high, completed.low, prevHtfClose, 14, htfAtrState, isHtfReset);
                htfAtrState = hAtrRes.nextState;
                prevHtfClose = completed.close;
                const hAtrVal = hAtrRes.isValid && hAtrRes.atrValue > 0 ? hAtrRes.atrValue : null;
                const hStepAtr = hAtrVal ?? (completed.high - completed.low);

                applySubBarStep(
                    completed.time,
                    completed.open,
                    completed.high,
                    completed.low,
                    completed.close,
                    completed.peakChartBar,
                    completed.troughChartBar,
                    completed.peakChartTime,
                    completed.troughChartTime,
                    hAtrVal,
                    hStepAtr
                );
            } else if (activeTarget && barIndex > activeTarget.startBar) {
                const hit = config.targetTrigger === 'Wick (High/Low)'
                    ? (activeTarget.dir === 1 ? h >= activeTarget.price : l <= activeTarget.price)
                    : (activeTarget.dir === 1 ? c >= activeTarget.price : c <= activeTarget.price);
                if (hit) {
                    targetOps.push({
                        kind: 'CLOSE_ACTIVE',
                        startBar: activeTarget.startBar,
                        endBar: barIndex,
                        price: activeTarget.price,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: true
                    });
                    const nextPrice = activeTarget.price + activeTarget.dir * chartStepAtr * config.targetStepMult;
                    activeTarget = {
                        startBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum + 1,
                        dir: activeTarget.dir
                    };
                    targetOps.push({
                        kind: 'SET_ACTIVE',
                        startBar: barIndex,
                        endBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: false
                    });
                }
            }
        }

        if (cbcPhlState.bull !== null) {
            bullDir = cbcPhlState.bull ? 1 : -1;
        }

        const nextState: PHLChartState = {
            ...prevState,
            prevTimestamp,
            prevChartClose,
            chartAtr14State,
            chartTargetAtrState,
            htfAtrState,
            prevHtfClose,
            prevBucketTime,
            curTrailPrice,
            curTrailDir,
            bullDir,
            eventSeq,
            activeTarget,
            cbcPhlState,
            cbcBucket,
            cbcActiveZones
        };

        return {
            nextState,
            telemetry: {
                barIndex,
                timestamp: t,
                bullState: bullDir,
                trailPrice: curTrailPrice,
                trailDir: curTrailDir,
                pivotOps,
                strategyOps,
                targetOps,
                v5ZoneOps
            },
            events: teacherEvents
        };
    }

    // =========================================================================
    // Engine 2: Exact Frozen Strength=8 Teacher Path (V4 & V5.1 Parity)
    // =========================================================================
    private stepBarStrength8(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: PHLChartState,
        config: PHLChartConfig,
        isDiscontinuity: boolean,
        validOhlcv: boolean,
        pivotOps: PHLConfirmedPivotMarker[],
        strategyOps: PHLStrategyOp[],
        targetOps: PHLTargetOp[],
        v5ZoneOps: PHLV5ZoneOp[],
        teacherEvents: CausalTeacherEvent[]
    ): CausalTeacherStepResult<PHLChartState, PHLChartTelemetry> {
        const t = candle.time;
        const o = candle.open;
        const h = candle.high;
        const l = candle.low;
        const c = candle.close;
        const v = candle.volume;
        const baseMs = config.baseIntervalMs;
        const tfMs = config.zoneIntervalMs;
        const discThresholdMs = Math.max(300_000, tfMs * 5);

        let prevTimestamp = prevState.prevTimestamp;
        let prevChartClose = prevState.prevChartClose;
        let chartAtr14State = prevState.chartAtr14State;
        let chartTargetAtrState = prevState.chartTargetAtrState;
        let htfAtrState = prevState.htfAtrState;
        let prevHtfClose = prevState.prevHtfClose;
        let prevBucketTime = prevState.prevBucketTime;
        let curTrailPrice = prevState.curTrailPrice;
        let curTrailDir = prevState.curTrailDir;
        let bullDir = prevState.bullDir;
        let eventSeq = prevState.eventSeq;
        let activeTarget = prevState.activeTarget ? { ...prevState.activeTarget } : null;

        let v4PhlState = prevState.v4PhlState;
        let v4AcceptedIdx = prevState.v4AcceptedIdx;
        let htfIdx = prevState.htfIdx;
        let htfAnchorMap = new Map<number, { peak: number; trough: number }>(prevState.htfBarAnchors);
        let htfBucket = prevState.htfBucket ? { ...prevState.htfBucket } : null;

        let v5PhlState = prevState.v5PhlState;
        let v5Idx = prevState.v5Idx;
        let v5PrevClose = prevState.v5PrevClose;
        let v5AtrState = prevState.v5AtrState;
        let v5ActiveZones = prevState.v5ActiveZones.map(z => ({ ...z }));

        let emittedGapResetEvent = false;
        const pushStrength8GapResetEvent = (endBarVal: number, isCorrupt = false) => {
            if (emittedGapResetEvent) return;
            emittedGapResetEvent = true;
            eventSeq++;
            teacherEvents.push({
                eventId: `PHL_GAP_${eventSeq}`,
                eventType: 'GAP_RESET',
                direction: 'bull',
                sourceBarIndex: barIndex,
                sourceTimestamp: t,
                confirmationBarIndex: barIndex,
                confirmationTimestamp: t,
                structuralContext: { isCorrupt, zoneEndBar: endBarVal }
            });
        };

        // --- A. Exact V5.1 Entry Zones (`stepPHLV5` untouched) ---
        const v5Enabled =
            config.showEntryZones &&
            baseMs === 60_000 &&
            (tfMs === 60_000 || tfMs === 180_000 || tfMs === 300_000);

        if (v5Enabled) {
            const v5ValidOhlcv =
                validOhlcv &&
                t % 60_000 === 0;
            const v5Backward = prevTimestamp !== null && t <= prevTimestamp;

            if (!v5ValidOhlcv || v5Backward) {
                v5ActiveZones = [];
                v5PhlState = createInitialV5PHLState();
                v5Idx = 0;
                v5AtrState = undefined;
                v5PrevClose = null;
                pushStrength8GapResetEvent(Math.max(0, barIndex - 1), true);
            } else {
                const v5Disc = isDiscontinuity || (prevTimestamp !== null && t !== prevTimestamp + 60_000);
                if (v5Disc) {
                    v5AtrState = undefined;
                    v5PrevClose = null;
                    pushStrength8GapResetEvent(barIndex, false);
                }
                const v5AtrRes = updateWilderATR(h, l, v5PrevClose, 14, v5AtrState, v5Disc || v5Idx === 0);
                v5AtrState = v5AtrRes.nextState;
                v5PrevClose = c;
                const v5AtrVal = v5AtrRes.isValid && v5AtrRes.atrValue > 0 ? v5AtrRes.atrValue : null;
                const zoneTf: V5ZoneTimeframe = tfMs === 60_000 ? '1m' : tfMs === 180_000 ? '3m' : '5m';
                const v5Cfg = createDefaultPHLV4Config(config.symbol, '1m', 60_000, zoneTf, {
                    pivotStrength: config.pivotStrength,
                    useValidPullbacks: config.useValidPullbacks,
                    extraValidPullbacks: config.extraValidPullbacks
                });

                const v5Step = stepPHLV5(
                    { time: t, open: o, high: h, low: l, close: c, volume: v, isSynthetic: false },
                    v5Idx,
                    v5PhlState,
                    v5Cfg,
                    v5Disc,
                    v5AtrVal
                );
                v5PhlState = v5Step.nextState;
                v5Idx++;

                for (const ev of v5Step.lifecycleEvents) {
                    const evDir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                    if (ev.eventType === 'CREATED') {
                        v5ActiveZones.push({
                            zoneId: ev.zoneId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: barIndex
                        });
                        v5ZoneOps.push({
                            kind: 'CREATED',
                            zoneId: ev.zoneId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            barIndex
                        });
                    } else if (ev.eventType === 'RETESTED') {
                        v5ZoneOps.push({
                            kind: 'RETESTED',
                            zoneId: ev.zoneId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            barIndex
                        });
                    } else if (ev.eventType === 'GAP_RESET') {
                        v5ActiveZones = v5ActiveZones.filter(z => z.zoneId !== ev.zoneId);
                        pushStrength8GapResetEvent(barIndex, false);
                    } else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED') {
                        v5ActiveZones = v5ActiveZones.filter(z => z.zoneId !== ev.zoneId);
                        v5ZoneOps.push({
                            kind: ev.eventType,
                            zoneId: ev.zoneId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            barIndex
                        });
                    }
                }
            }
        }

        // --- B. Exact V4 Structural Events / Targets / Trail (`stepPHL` untouched) ---
        const badOrderOrOhlcv = !validOhlcv || (prevTimestamp !== null && t <= prevTimestamp);

        if (config.isHTF) {
            const resetAllHtf = (resetEndBar: number) => {
                v4PhlState = createInitialPHLState();
                htfAtrState = undefined;
                prevHtfClose = null;
                htfIdx = 0;
                htfAnchorMap.clear();
                curTrailPrice = 0;
                curTrailDir = 0;
                bullDir = 0;
                activeTarget = null;
                pushStrength8GapResetEvent(Math.max(0, resetEndBar), badOrderOrOhlcv);
            };

            if (badOrderOrOhlcv) {
                if (htfBucket !== null) htfBucket = { ...htfBucket, isCorrupt: true };
                prevChartClose = null;
                chartAtr14State = undefined;
                chartTargetAtrState = undefined;
                resetAllHtf(barIndex - 1);
                return {
                    nextState: {
                        ...prevState,
                        prevTimestamp,
                        prevChartClose: null,
                        chartAtr14State: undefined,
                        chartTargetAtrState: undefined,
                        htfAtrState,
                        prevHtfClose,
                        prevBucketTime,
                        curTrailPrice: 0,
                        curTrailDir: 0,
                        bullDir: 0,
                        eventSeq,
                        activeTarget: null,
                        v4PhlState,
                        v4AcceptedIdx,
                        htfIdx,
                        htfBarAnchors: [],
                        htfBucket,
                        v5PhlState,
                        v5Idx,
                        v5PrevClose,
                        v5AtrState,
                        v5ActiveZones
                    },
                    telemetry: {
                        barIndex,
                        timestamp: t,
                        bullState: 0,
                        trailPrice: 0,
                        trailDir: 0,
                        pivotOps,
                        strategyOps,
                        targetOps,
                        v5ZoneOps
                    },
                    events: teacherEvents
                };
            }

            const missingRaw = isDiscontinuity || (prevTimestamp !== null && t !== prevTimestamp + baseMs);
            if (missingRaw) {
                prevChartClose = null;
                chartAtr14State = undefined;
                chartTargetAtrState = undefined;
            }
            prevTimestamp = t;
            const tAtrRes = updateWilderATR(h, l, prevChartClose, config.targetAtrLen, chartTargetAtrState, missingRaw);
            chartTargetAtrState = tAtrRes.nextState;
            prevChartClose = c;
            const chartStepAtr = (tAtrRes.isValid && tAtrRes.atrValue > 0 ? tAtrRes.atrValue : null) ?? (h - l);

            const htfCfg: PHLConfig = {
                ...createDefaultPHLConfig(config.symbol, `${Math.round(tfMs / 60_000)}m`, tfMs),
                pivotStrength: config.pivotStrength,
                useValidPullbacks: config.useValidPullbacks,
                extraValidPullbacks: config.extraValidPullbacks
            };

            const flushBucket = (b: PHLChartHtfBucket) => {
                const isComplete = !b.isCorrupt &&
                    b.barCount === config.expectedBarsPerBucket &&
                    b.peakChartTime >= 0 &&
                    (t === b.time + tfMs - baseMs || b.lastChartBar !== barIndex);
                if (!isComplete || b.barCount !== config.expectedBarsPerBucket) {
                    resetAllHtf(b.lastChartBar);
                    return;
                }
                const isHtfDisc = prevBucketTime !== -1 && (b.time - prevBucketTime) >= discThresholdMs;
                if (isHtfDisc) {
                    resetAllHtf(b.firstChartBar - 1);
                }
                prevBucketTime = b.time;
                htfAnchorMap.set(htfIdx, { peak: b.peakChartBar, trough: b.troughChartBar });

                const isResetStep = isHtfDisc || htfIdx === 0;
                const atrRes = updateWilderATR(b.high, b.low, prevHtfClose, 14, htfAtrState, isResetStep);
                htfAtrState = atrRes.nextState;
                prevHtfClose = b.close;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const step = stepPHL(
                    { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume },
                    htfIdx,
                    v4PhlState,
                    htfCfg,
                    isResetStep,
                    atrVal,
                    null
                );
                v4PhlState = step.nextState;
                htfIdx++;

                if (step.events.length > 0) {
                    const atr14Valid = atrVal !== null;
                    for (const ev of step.events) {
                        const isBullEv = ev.eventDirection === 'bull';
                        const dir: 1 | -1 = isBullEv ? 1 : -1;
                        const srcA = htfAnchorMap.get(ev.sourceBarIndex);
                        const mappedSrcBar = srcA ? (isBullEv ? srcA.peak : srcA.trough) : b.firstChartBar;
                        const mappedSrcTime = isBullEv && srcA?.peak === b.peakChartBar ? b.peakChartTime
                            : (!isBullEv && srcA?.trough === b.troughChartBar ? b.troughChartTime : ev.sourceTimestamp);

                        const protSlot = isBullEv ? step.activeProtectedLow : step.activeProtectedHigh;
                        const pa = protSlot ? htfAnchorMap.get(protSlot.barIndex) : undefined;
                        const protBar = protSlot ? (pa ? (isBullEv ? pa.trough : pa.peak) : b.lastChartBar) : null;
                        const protTime = protSlot ? protSlot.time : null;
                        const distProtAtr = protSlot && atr14Valid
                            ? (isBullEv ? (b.close - protSlot.price) / atrVal! : (protSlot.price - b.close) / atrVal!)
                            : null;
                        const breakType = (ev.structuralContext['breakType'] === 'MSS' ? 'MSS' : 'BOS') as 'BOS' | 'MSS';
                        const brokenPrice = Number(ev.structuralContext['brokenLevelPrice']);

                        strategyOps.push({
                            eventType: ev.eventType,
                            eventDirection: ev.eventDirection,
                            sourceBarIndex: mappedSrcBar,
                            sourceTimestamp: mappedSrcTime,
                            confirmationBarIndex: b.lastChartBar,
                            confirmationTimestamp: t,
                            breakType,
                            brokenLevelPrice: brokenPrice,
                            hasProtectedLevel: protSlot !== null,
                            protectedLevelPrice: protSlot ? protSlot.price : null,
                            barIndex: protBar,
                            protectedLevelTimestamp: protTime,
                            atr14Valid,
                            distToProtectedAtr: distProtAtr,
                            pbFromLowValid: Boolean(ev.structuralContext['pbFromLowValid']),
                            pbFromHighValid: Boolean(ev.structuralContext['pbFromHighValid']),
                            swingCount: 1,
                            isExhaustion: false
                        });

                        eventSeq++;
                        teacherEvents.push({
                            eventId: `PHL_${eventSeq}`,
                            eventType: ev.eventType,
                            direction: ev.eventDirection,
                            sourceBarIndex: mappedSrcBar,
                            sourceTimestamp: mappedSrcTime,
                            confirmationBarIndex: b.lastChartBar,
                            confirmationTimestamp: t,
                            structuralContext: {
                                breakType,
                                brokenLevelPrice: brokenPrice,
                                hasProtectedLevel: protSlot !== null,
                                protectedLevelPrice: protSlot ? protSlot.price : null,
                                barIndex: protBar,
                                protectedLevelTimestamp: protTime,
                                atr14Valid,
                                distToProtectedAtr: distProtAtr
                            }
                        });

                        if (protSlot && protBar !== null) {
                            pivotOps.push({
                                barIndex: protBar,
                                confirmedBarIndex: b.lastChartBar,
                                price: protSlot.price,
                                type: isBullEv ? 'low' : 'high'
                            });
                            curTrailPrice = protSlot.price;
                            curTrailDir = dir;
                        }

                        if (config.targetReset === 'MSS & BOS' || breakType === 'MSS' || !activeTarget) {
                            if (activeTarget) {
                                targetOps.push({
                                    kind: 'CLOSE_ACTIVE',
                                    startBar: activeTarget.startBar,
                                    endBar: b.lastChartBar,
                                    price: activeTarget.price,
                                    anchorPrice: activeTarget.anchorPrice,
                                    stepNum: activeTarget.stepNum,
                                    dir: activeTarget.dir,
                                    hit: false
                                });
                            }
                            const stepAtr = atrVal ?? (b.high - b.low);
                            const nextPrice = brokenPrice + dir * stepAtr * config.targetStepMult;
                            activeTarget = {
                                startBar: b.lastChartBar,
                                price: nextPrice,
                                anchorPrice: brokenPrice,
                                stepNum: 1,
                                dir
                            };
                            targetOps.push({
                                kind: 'SET_ACTIVE',
                                startBar: b.lastChartBar,
                                endBar: b.lastChartBar,
                                price: nextPrice,
                                anchorPrice: brokenPrice,
                                stepNum: 1,
                                dir,
                                hit: false
                            });
                        }
                    }
                }

                // Prune old anchors
                const keepMin: number[] = [];
                if (v4PhlState.window.length > 0) keepMin.push(v4PhlState.window[0].barIndex);
                if (v4PhlState.ph) keepMin.push(v4PhlState.ph.barIndex);
                if (v4PhlState.pl) keepMin.push(v4PhlState.pl.barIndex);
                if (v4PhlState.trackHighIdx !== null) keepMin.push(v4PhlState.trackHighIdx);
                if (v4PhlState.trackLowIdx !== null) keepMin.push(v4PhlState.trackLowIdx);
                if (v4PhlState.lastHighIdx !== null) keepMin.push(v4PhlState.lastHighIdx);
                if (v4PhlState.lastLowIdx !== null) keepMin.push(v4PhlState.lastLowIdx);
                const minKeep = keepMin.length > 0 ? Math.min(...keepMin) : htfIdx;
                for (const k of Array.from(htfAnchorMap.keys())) {
                    if (k < minKeep) htfAnchorMap.delete(k);
                }
            };

            const bStart = TimeframeResampler.getBucketStart(t, tfMs);
            if (htfBucket !== null && bStart !== htfBucket.time) {
                resetAllHtf(htfBucket.lastChartBar);
                htfBucket = null;
            }
            if (missingRaw) {
                resetAllHtf(barIndex - 1);
                htfBucket = t === bStart
                    ? {
                        time: bStart, open: o, high: h, low: l, close: c, volume: v,
                        firstChartBar: barIndex, lastChartBar: barIndex,
                        peakChartBar: barIndex, troughChartBar: barIndex,
                        peakChartTime: t, troughChartTime: t,
                        barCount: 1, isCorrupt: false
                    }
                    : null;
            } else if (htfBucket === null) {
                if (t === bStart) {
                    htfBucket = {
                        time: bStart, open: o, high: h, low: l, close: c, volume: v,
                        firstChartBar: barIndex, lastChartBar: barIndex,
                        peakChartBar: barIndex, troughChartBar: barIndex,
                        peakChartTime: t, troughChartTime: t,
                        barCount: 1, isCorrupt: false
                    };
                }
            } else {
                const newHigh = h > htfBucket.high;
                const newLow = l < htfBucket.low;
                htfBucket = {
                    time: htfBucket.time,
                    open: htfBucket.open,
                    high: newHigh ? h : htfBucket.high,
                    low: newLow ? l : htfBucket.low,
                    close: c,
                    volume: htfBucket.volume + v,
                    firstChartBar: htfBucket.firstChartBar,
                    lastChartBar: barIndex,
                    peakChartBar: newHigh ? barIndex : htfBucket.peakChartBar,
                    troughChartBar: newLow ? barIndex : htfBucket.troughChartBar,
                    peakChartTime: newHigh ? t : htfBucket.peakChartTime,
                    troughChartTime: newLow ? t : htfBucket.troughChartTime,
                    barCount: htfBucket.barCount + 1,
                    isCorrupt: htfBucket.isCorrupt
                };
            }

            if (htfBucket !== null && htfBucket.barCount === config.expectedBarsPerBucket && t === bStart + tfMs - baseMs) {
                flushBucket(htfBucket);
                htfBucket = null;
            } else if (activeTarget && barIndex > activeTarget.startBar) {
                const hit = config.targetTrigger === 'Wick (High/Low)'
                    ? (activeTarget.dir === 1 ? h >= activeTarget.price : l <= activeTarget.price)
                    : (activeTarget.dir === 1 ? c >= activeTarget.price : c <= activeTarget.price);
                if (hit) {
                    targetOps.push({
                        kind: 'CLOSE_ACTIVE',
                        startBar: activeTarget.startBar,
                        endBar: barIndex,
                        price: activeTarget.price,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: true
                    });
                    const nextPrice = activeTarget.price + activeTarget.dir * chartStepAtr * config.targetStepMult;
                    activeTarget = {
                        startBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum + 1,
                        dir: activeTarget.dir
                    };
                    targetOps.push({
                        kind: 'SET_ACTIVE',
                        startBar: barIndex,
                        endBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: false
                    });
                }
            }

            bullDir = v4PhlState.bull === true ? 1 : v4PhlState.bull === false ? -1 : 0;

            return {
                nextState: {
                    ...prevState,
                    prevTimestamp,
                    prevChartClose,
                    chartAtr14State,
                    chartTargetAtrState,
                    htfAtrState,
                    prevHtfClose,
                    prevBucketTime,
                    curTrailPrice,
                    curTrailDir,
                    bullDir,
                    eventSeq,
                    activeTarget,
                    v4PhlState,
                    v4AcceptedIdx,
                    htfIdx,
                    htfBarAnchors: Array.from(htfAnchorMap.entries()),
                    htfBucket,
                    v5PhlState,
                    v5Idx,
                    v5PrevClose,
                    v5AtrState,
                    v5ActiveZones
                },
                telemetry: {
                    barIndex,
                    timestamp: t,
                    bullState: bullDir,
                    trailPrice: curTrailPrice,
                    trailDir: curTrailDir,
                    pivotOps,
                    strategyOps,
                    targetOps,
                    v5ZoneOps
                },
                events: teacherEvents
            };
        }

        // --- C. Native Current Chart Timeframe V4 (`stepPHL` untouched) ---
        if (!badOrderOrOhlcv) {
            const disc = isDiscontinuity || (prevTimestamp !== null && (t - prevTimestamp) >= discThresholdMs);
            if (disc) {
                prevChartClose = null;
                chartAtr14State = undefined;
                chartTargetAtrState = undefined;
                curTrailPrice = 0;
                curTrailDir = 0;
                activeTarget = null;
                pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
            }
            prevTimestamp = t;

            const atrRes = updateWilderATR(h, l, prevChartClose, 14, chartAtr14State, disc);
            chartAtr14State = atrRes.nextState;
            const targetAtrRes = config.targetAtrLen === 14
                ? atrRes
                : updateWilderATR(h, l, prevChartClose, config.targetAtrLen, chartTargetAtrState, disc);
            if (config.targetAtrLen !== 14) chartTargetAtrState = targetAtrRes.nextState;
            prevChartClose = c;

            const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;
            const stepAtr = (targetAtrRes.isValid && targetAtrRes.atrValue > 0 ? targetAtrRes.atrValue : null) ?? (h - l);
            const baseCfg = createDefaultPHLConfig(config.symbol, `${Math.round(baseMs / 60_000)}m`, baseMs);
            const phlCfg: PHLConfig = {
                ...baseCfg,
                pivotStrength: config.pivotStrength,
                useValidPullbacks: config.useValidPullbacks,
                extraValidPullbacks: config.extraValidPullbacks
            };

            const step = stepPHL({ time: t, open: o, high: h, low: l, close: c, volume: v }, v4AcceptedIdx, v4PhlState, phlCfg, disc, atrVal, null);
            v4PhlState = step.nextState;
            v4AcceptedIdx++;

            if (step.events.length > 0) {
                const atr14Valid = atrVal !== null;
                for (const ev of step.events) {
                    const isBullEv = ev.eventDirection === 'bull';
                    const dir: 1 | -1 = isBullEv ? 1 : -1;
                    const ctx = ev.structuralContext;
                    const breakType = (ctx['breakType'] === 'MSS' ? 'MSS' : 'BOS') as 'BOS' | 'MSS';
                    const brokenPrice = Number(ctx['brokenLevelPrice']);
                    const hasProt = Boolean(ctx['hasProtectedLevel']);
                    const stepSlot = isBullEv ? step.activeProtectedLow : step.activeProtectedHigh;
                    const rawProtPrice = ctx['protectedLevelPrice'];
                    const evProtPrice = hasProt && typeof rawProtPrice === 'number' && Number.isFinite(rawProtPrice) && rawProtPrice > 0
                        ? rawProtPrice
                        : null;
                    const rawOptBar = (ctx as Record<string, unknown>)['protectedLevelBarIndex'];
                    const rawOptTime = (ctx as Record<string, unknown>)['protectedLevelTimestamp'];
                    let protBar: number | null = hasProt && typeof rawOptBar === 'number' ? rawOptBar : null;
                    let protTime: number | null = hasProt && typeof rawOptTime === 'number' ? rawOptTime : null;
                    if (hasProt && evProtPrice !== null && stepSlot !== null && stepSlot.price === evProtPrice) {
                        protBar = protBar ?? stepSlot.barIndex;
                        protTime = protTime ?? stepSlot.time;
                    }
                    const distProtAtr = hasProt && evProtPrice !== null && atr14Valid
                        ? (isBullEv ? (c - evProtPrice) / atrVal! : (evProtPrice - c) / atrVal!)
                        : null;

                    strategyOps.push({
                        eventType: ev.eventType,
                        eventDirection: ev.eventDirection,
                        sourceBarIndex: ev.sourceBarIndex,
                        sourceTimestamp: ev.sourceTimestamp,
                        confirmationBarIndex: barIndex,
                        confirmationTimestamp: t,
                        breakType,
                        brokenLevelPrice: brokenPrice,
                        hasProtectedLevel: hasProt,
                        protectedLevelPrice: evProtPrice,
                        barIndex: protBar,
                        protectedLevelTimestamp: protTime,
                        atr14Valid,
                        distToProtectedAtr: distProtAtr,
                        pbFromLowValid: Boolean(ctx['pbFromLowValid']),
                        pbFromHighValid: Boolean(ctx['pbFromHighValid']),
                        swingCount: 1,
                        isExhaustion: false
                    });

                    eventSeq++;
                    teacherEvents.push({
                        eventId: `PHL_${eventSeq}`,
                        eventType: ev.eventType,
                        direction: ev.eventDirection,
                        sourceBarIndex: ev.sourceBarIndex,
                        sourceTimestamp: ev.sourceTimestamp,
                        confirmationBarIndex: barIndex,
                        confirmationTimestamp: t,
                        structuralContext: {
                            breakType,
                            brokenLevelPrice: brokenPrice,
                            hasProtectedLevel: hasProt,
                            protectedLevelPrice: evProtPrice,
                            barIndex: protBar,
                            protectedLevelTimestamp: protTime,
                            atr14Valid,
                            distToProtectedAtr: distProtAtr
                        }
                    });

                    if (hasProt && evProtPrice !== null && protBar !== null) {
                        pivotOps.push({
                            barIndex: protBar,
                            confirmedBarIndex: barIndex,
                            price: evProtPrice,
                            type: isBullEv ? 'low' : 'high'
                        });
                        curTrailPrice = evProtPrice;
                        curTrailDir = dir;
                    }

                    if (config.targetReset === 'MSS & BOS' || breakType === 'MSS' || !activeTarget) {
                        if (activeTarget) {
                            targetOps.push({
                                kind: 'CLOSE_ACTIVE',
                                startBar: activeTarget.startBar,
                                endBar: barIndex,
                                price: activeTarget.price,
                                anchorPrice: activeTarget.anchorPrice,
                                stepNum: activeTarget.stepNum,
                                dir: activeTarget.dir,
                                hit: false
                            });
                        }
                        const targetPrice = brokenPrice + dir * stepAtr * config.targetStepMult;
                        activeTarget = {
                            startBar: barIndex,
                            price: targetPrice,
                            anchorPrice: brokenPrice,
                            stepNum: 1,
                            dir
                        };
                        targetOps.push({
                            kind: 'SET_ACTIVE',
                            startBar: barIndex,
                            endBar: barIndex,
                            price: targetPrice,
                            anchorPrice: brokenPrice,
                            stepNum: 1,
                            dir,
                            hit: false
                        });
                    }
                }
            } else if (activeTarget && barIndex > activeTarget.startBar) {
                const hit = config.targetTrigger === 'Wick (High/Low)'
                    ? (activeTarget.dir === 1 ? h >= activeTarget.price : l <= activeTarget.price)
                    : (activeTarget.dir === 1 ? c >= activeTarget.price : c <= activeTarget.price);
                if (hit) {
                    targetOps.push({
                        kind: 'CLOSE_ACTIVE',
                        startBar: activeTarget.startBar,
                        endBar: barIndex,
                        price: activeTarget.price,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: true
                    });
                    const nextPrice = activeTarget.price + activeTarget.dir * stepAtr * config.targetStepMult;
                    activeTarget = {
                        startBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum + 1,
                        dir: activeTarget.dir
                    };
                    targetOps.push({
                        kind: 'SET_ACTIVE',
                        startBar: barIndex,
                        endBar: barIndex,
                        price: nextPrice,
                        anchorPrice: activeTarget.anchorPrice,
                        stepNum: activeTarget.stepNum,
                        dir: activeTarget.dir,
                        hit: false
                    });
                }
            }

            bullDir = v4PhlState.bull === true ? 1 : v4PhlState.bull === false ? -1 : 0;
        } else {
            prevChartClose = null;
            chartAtr14State = undefined;
            chartTargetAtrState = undefined;
            bullDir = 0;
            curTrailPrice = 0;
            curTrailDir = 0;
            activeTarget = null;
            v4PhlState = createInitialPHLState();
            v4AcceptedIdx = 0;
            pushStrength8GapResetEvent(Math.max(0, barIndex - 1), true);
        }

        return {
            nextState: {
                ...prevState,
                prevTimestamp,
                prevChartClose,
                chartAtr14State,
                chartTargetAtrState,
                htfAtrState,
                prevHtfClose,
                prevBucketTime,
                curTrailPrice,
                curTrailDir,
                bullDir,
                eventSeq,
                activeTarget,
                v4PhlState,
                v4AcceptedIdx,
                htfIdx,
                htfBarAnchors: Array.from(htfAnchorMap.entries()),
                htfBucket,
                v5PhlState,
                v5Idx,
                v5PrevClose,
                v5AtrState,
                v5ActiveZones
            },
            telemetry: {
                barIndex,
                timestamp: t,
                bullState: bullDir,
                trailPrice: curTrailPrice,
                trailDir: curTrailDir,
                pivotOps,
                strategyOps,
                targetOps,
                v5ZoneOps
            },
            events: teacherEvents
        };
    }

    private syncOutputsFromDataStore(ds: DataStore): void {
        const len = ds.length;
        if (len === 0) {
            this.clearChartCaches();
            this.lastCalculatedLength = 0;
            return;
        }

        const renderKey = `${this.revision}:${this.getLastRenderKey()}`;
        if (this.lastSyncedRenderKey === renderKey && this.lastCalculatedLength === len) {
            return;
        }

        this.ensureCapacity(len);
        this.trailPrices.fill(0, 0, len);
        this.trailDirs.fill(0, 0, len);
        this.bullStates.fill(0, 0, len);
        this.discontinuityBreaks.fill(0, 0, len);

        const telemetry = this.getCachedTelemetry();
        const gapResetEndByBar = new Map<number, number>();
        for (const ev of this.getCachedEvents()) {
            if (ev.eventType === 'GAP_RESET') {
                const rawEnd = ev.structuralContext?.['zoneEndBar'];
                const endBar = typeof rawEnd === 'number' && Number.isFinite(rawEnd)
                    ? rawEnd
                    : Math.max(0, ev.confirmationBarIndex - 1);
                gapResetEndByBar.set(ev.confirmationBarIndex, endBar);
            }
        }
        const cfg = this.createConfig();
        const strategyEvents: StrategyEvent[] = [];
        const pivots: PHLConfirmedPivotMarker[] = [];
        const pivotDedup = new Set<string>();
        const closedTargets: PHLTargetSegment[] = [];
        let openTarget: PHLActiveTargetState | null = null;

        interface MutableChartZone {
            zoneId: string;
            direction: 1 | -1;
            top: number;
            bot: number;
            startBar: number;
            endBar: number;
            status: 'ACTIVE' | 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET';
            retestBars: number[];
        }
        const activeZones = new Map<string, MutableChartZone>();
        const allZones: MutableChartZone[] = [];

        const tfMs = cfg.zoneIntervalMs;
        const baseMs = cfg.baseIntervalMs;
        const tfLabel = cfg.isHTF ? `${Math.round(tfMs / 60_000)}m` : `${Math.round(baseMs / 60_000)}m`;
        let stratSeq = 0;

        for (let idx = 0; idx < telemetry.length; idx++) {
            const tm = telemetry[idx];
            const gapEndBar = gapResetEndByBar.get(tm.barIndex);
            if (gapEndBar !== undefined) {
                this.discontinuityBreaks[tm.barIndex] = 1;
                if (openTarget) {
                    closedTargets.push({
                        startBar: openTarget.startBar,
                        endBar: Math.max(openTarget.startBar, tm.barIndex - 1),
                        price: openTarget.price,
                        entryPrice: openTarget.anchorPrice,
                        stepNum: openTarget.stepNum,
                        dir: openTarget.dir,
                        hit: false
                    });
                    openTarget = null;
                }
                for (const az of activeZones.values()) {
                    az.status = 'GAP_RESET';
                    az.endBar = Math.max(az.startBar, gapEndBar);
                }
                activeZones.clear();
            }

            this.trailPrices[idx] = tm.trailPrice;
            this.trailDirs[idx] = tm.trailDir;
            this.bullStates[idx] = tm.bullState;

            for (const p of tm.pivotOps) {
                const pk = `${p.barIndex}|${p.confirmedBarIndex}|${p.type}`;
                if (!pivotDedup.has(pk)) {
                    pivotDedup.add(pk);
                    pivots.push(p);
                }
            }

            for (const op of tm.strategyOps) {
                stratSeq++;
                const confBar = op.confirmationBarIndex;
                const obsIdx = Math.min(len - 1, confBar);
                const obsTs = obsIdx * 6 < ds.data.length ? ds.data[obsIdx * 6] : op.confirmationTimestamp;
                const lag = Math.max(0, confBar - op.sourceBarIndex);
                const eventId = `PHL_${cfg.symbol}_${tfLabel}_${op.eventType}_${stratSeq}_${op.confirmationTimestamp}`;
                const disc = `${cfg.symbol}::PHL_BOS_MSS_v1::${tfLabel}::${op.eventType}::${op.confirmationTimestamp}::${stratSeq}`;
                strategyEvents.push({
                    eventId,
                    eventDiscriminator: disc,
                    strategyId: 'PHL_BOS_MSS',
                    strategyVersion: 'PHL_BOS_MSS_v1',
                    symbol: cfg.symbol,
                    timeframe: tfLabel,
                    eventType: op.eventType,
                    eventDirection: op.eventDirection,
                    sourceBarIndex: op.sourceBarIndex,
                    sourceTimestamp: op.sourceTimestamp,
                    confirmationBarIndex: confBar,
                    confirmationTimestamp: op.confirmationTimestamp,
                    confirmationLagBars: lag,
                    observationBarIndex: obsIdx,
                    observationTimestamp: obsTs,
                    entryBarIndex: confBar + 1,
                    entryTimestamp: confBar + 1 < len ? ds.data[(confBar + 1) * 6] : null,
                    structuralContext: {
                        breakType: op.breakType,
                        brokenLevelPrice: op.brokenLevelPrice,
                        hasProtectedLevel: op.hasProtectedLevel,
                        protectedLevelPrice: op.protectedLevelPrice as any,
                        protectedLevelBarIndex: op.barIndex as any,
                        protectedLevelTimestamp: op.protectedLevelTimestamp as any,
                        atr14Valid: op.atr14Valid,
                        distToProtectedAtr: op.distToProtectedAtr as any,
                        pbFromLowValid: op.pbFromLowValid,
                        pbFromHighValid: op.pbFromHighValid,
                        swingCount: op.swingCount,
                        isExhaustion: op.isExhaustion
                    }
                } as unknown as StrategyEvent);
            }

            for (const top of tm.targetOps) {
                if (top.kind === 'CLOSE_ACTIVE') {
                    closedTargets.push({
                        startBar: top.startBar,
                        endBar: top.endBar,
                        price: top.price,
                        entryPrice: top.anchorPrice,
                        stepNum: top.stepNum,
                        dir: top.dir,
                        hit: top.hit
                    });
                    openTarget = null;
                } else {
                    openTarget = {
                        startBar: top.startBar,
                        price: top.price,
                        anchorPrice: top.anchorPrice,
                        stepNum: top.stepNum,
                        dir: top.dir
                    };
                }
            }

            for (const zop of tm.v5ZoneOps) {
                if (zop.kind === 'GAP_RESET_ALL') {
                    for (const az of activeZones.values()) {
                        az.status = 'GAP_RESET';
                        az.endBar = Math.max(az.startBar, zop.barIndex);
                    }
                    activeZones.clear();
                } else if (zop.kind === 'CREATED') {
                    const mz: MutableChartZone = {
                        zoneId: zop.zoneId,
                        direction: zop.dir,
                        top: zop.top,
                        bot: zop.bot,
                        startBar: zop.barIndex,
                        endBar: zop.barIndex,
                        status: 'ACTIVE',
                        retestBars: []
                    };
                    activeZones.set(zop.zoneId, mz);
                    allZones.push(mz);
                } else if (zop.kind === 'RETESTED') {
                    activeZones.get(zop.zoneId)?.retestBars.push(zop.barIndex);
                } else {
                    const existing = activeZones.get(zop.zoneId);
                    if (existing) {
                        existing.status = zop.kind;
                        existing.endBar = zop.barIndex;
                        activeZones.delete(zop.zoneId);
                    }
                }
            }
        }

        if (openTarget) {
            closedTargets.push({
                startBar: openTarget.startBar,
                endBar: len - 1 + 10,
                price: openTarget.price,
                entryPrice: openTarget.anchorPrice,
                stepNum: openTarget.stepNum,
                dir: openTarget.dir,
                hit: false
            });
        }

        for (const az of activeZones.values()) {
            az.endBar = len - 1;
        }

        this.cachedEvents = strategyEvents;
        this.confirmedPivots = pivots;
        this.targetSegments = closedTargets;
        this.entryZones = cfg.showEntryZones ? allZones : [];
        this.lastCalculatedLength = len;
        this.lastSyncedRenderKey = renderKey;
    }

    public override calculate(ds: DataStore): void {
        this.syncRuntimeBaseInterval(ds);
        super.calculate(ds);
        this.syncOutputsFromDataStore(ds);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        this.syncRuntimeBaseInterval(ds);
        super.update(ds, isClosedTick);
        this.syncOutputsFromDataStore(ds);
    }

    public static applyBarEvents(params: {
        events: readonly StrategyEvent[];
        activeProtectedLow: { barIndex: number; price: number; time: number } | null;
        activeProtectedHigh: { barIndex: number; price: number; time: number } | null;
        confirmationBar: number;
        closePrice: number;
        atrVal: number | null;
        stepAtr: number;
        targetReset: string;
        targetStepMult: number;
        cachedEvents: StrategyEvent[];
        confirmedPivots: PHLConfirmedPivotMarker[];
        targetSegments: PHLTargetSegment[];
        activeTarget: { startBar: number; price: number; entryPrice: number; stepNum: number; dir: 1 | -1 } | null;
        curTrailPrice: number;
        curTrailDir: 1 | -1 | 0;
    }): {
        activeTarget: { startBar: number; price: number; entryPrice: number; stepNum: number; dir: 1 | -1 } | null;
        curTrailPrice: number;
        curTrailDir: 1 | -1 | 0;
    } {
        if (!Array.isArray(params.events) ||
            !Array.isArray(params.cachedEvents) ||
            !Array.isArray(params.confirmedPivots) ||
            !Array.isArray(params.targetSegments)) {
            throw new Error('PHL Indicator Error: events and output arrays must be arrays.');
        }
        for (const [name, arr] of [
            ['cachedEvents', params.cachedEvents],
            ['confirmedPivots', params.confirmedPivots],
            ['targetSegments', params.targetSegments]
        ] as const) {
            const lengthDesc = Object.getOwnPropertyDescriptor(arr, 'length');
            if (Object.isFrozen(arr) || Object.isSealed(arr) || !Object.isExtensible(arr) || !lengthDesc?.writable) {
                throw new Error(`PHL Indicator Error: output array '${name}' must be an ordinary mutable extensible array with writable length.`);
            }
        }
        if (params.targetReset !== 'MSS & BOS' && params.targetReset !== 'MSS Only') {
            throw new Error(`PHL Indicator Error: invalid targetReset '${String(params.targetReset)}'.`);
        }
        if (typeof params.curTrailPrice !== 'number' || !Number.isFinite(params.curTrailPrice) || params.curTrailPrice < 0) {
            throw new Error(`PHL Indicator Error: invalid curTrailPrice '${String(params.curTrailPrice)}'.`);
        }
        if (params.curTrailDir !== -1 && params.curTrailDir !== 0 && params.curTrailDir !== 1) {
            throw new Error(`PHL Indicator Error: invalid curTrailDir '${String(params.curTrailDir)}'.`);
        }
        if (!Number.isSafeInteger(params.confirmationBar) || params.confirmationBar < 0) {
            throw new Error(`PHL Indicator Error: invalid confirmationBar '${String(params.confirmationBar)}'.`);
        }
        if (typeof params.closePrice !== 'number' || !Number.isFinite(params.closePrice) || params.closePrice <= 0) {
            throw new Error(`PHL Indicator Error: invalid closePrice '${String(params.closePrice)}'.`);
        }
        if (params.atrVal !== null && (typeof params.atrVal !== 'number' || !Number.isFinite(params.atrVal) || params.atrVal <= 0)) {
            throw new Error(`PHL Indicator Error: atrVal must be null or finite positive, got '${String(params.atrVal)}'.`);
        }
        if (typeof params.stepAtr !== 'number' || !Number.isFinite(params.stepAtr) || params.stepAtr <= 0 ||
            typeof params.targetStepMult !== 'number' || !Number.isFinite(params.targetStepMult) || params.targetStepMult <= 0) {
            throw new Error('PHL Indicator Error: stepAtr and targetStepMult must be finite positive numbers.');
        }

        let simActiveTarget: { startBar: number; price: number; entryPrice: number; stepNum: number; dir: 1 | -1 } | null = null;
        if (params.activeTarget !== null) {
            const at = params.activeTarget;
            if (!at || typeof at !== 'object' ||
                !Number.isSafeInteger(at.startBar) || at.startBar < 0 || at.startBar > params.confirmationBar ||
                (at.dir !== 1 && at.dir !== -1) ||
                typeof at.price !== 'number' || !Number.isFinite(at.price) || at.price <= 0 ||
                typeof at.entryPrice !== 'number' || !Number.isFinite(at.entryPrice) || at.entryPrice <= 0 ||
                !Number.isSafeInteger(at.stepNum) || at.stepNum < 1) {
                throw new Error('PHL Indicator Error: invalid activeTarget.');
            }
            simActiveTarget = {
                startBar: at.startBar,
                price: at.price,
                entryPrice: at.entryPrice,
                stepNum: at.stepNum,
                dir: at.dir
            };
        }

        for (const [label, slot] of [
            ['activeProtectedLow', params.activeProtectedLow],
            ['activeProtectedHigh', params.activeProtectedHigh]
        ] as const) {
            if (slot !== null) {
                if (!slot || typeof slot !== 'object' ||
                    !Number.isSafeInteger(slot.barIndex) || slot.barIndex < 0 || slot.barIndex > params.confirmationBar ||
                    typeof slot.price !== 'number' || !Number.isFinite(slot.price) || slot.price <= 0 ||
                    !Number.isSafeInteger(slot.time) || slot.time <= 0) {
                    throw new Error(`PHL Indicator Error: invalid ${label}.`);
                }
            }
        }

        const atr14Valid = params.atrVal !== null;
        const knownPivotPriceByKey = new Map<string, number>();
        for (const p of params.confirmedPivots) {
            if (!p || typeof p !== 'object' ||
                !Number.isSafeInteger(p.barIndex) || p.barIndex < 0 ||
                !Number.isSafeInteger(p.confirmedBarIndex) || p.confirmedBarIndex < p.barIndex ||
                p.confirmedBarIndex > params.confirmationBar ||
                (p.type !== 'high' && p.type !== 'low') ||
                typeof p.price !== 'number' || !Number.isFinite(p.price) || p.price <= 0) {
                throw new Error('PHL Indicator Error: malformed or out-of-order existing entry in confirmedPivots.');
            }
            const k = `${p.barIndex}|${p.confirmedBarIndex}|${p.type}`;
            const prevPrice = knownPivotPriceByKey.get(k);
            if (prevPrice !== undefined && prevPrice !== p.price) {
                throw new Error(`PHL Indicator Error: contradictory duplicate pivot key '${k}' in confirmedPivots.`);
            }
            knownPivotPriceByKey.set(k, p.price);
        }

        const preparedCachedEvents: StrategyEvent[] = [];
        const preparedPivots: PHLConfirmedPivotMarker[] = [];
        const preparedClosedTargets: PHLTargetSegment[] = [];
        let simTrailPrice = params.curTrailPrice;
        let simTrailDir: 1 | -1 | 0 = params.curTrailDir;

        for (const ev of params.events) {
            if (!ev || (ev.eventDirection !== 'bull' && ev.eventDirection !== 'bear')) {
                throw new Error(`PHL Indicator Error: unsupported eventDirection '${String((ev as any)?.eventDirection)}'.`);
            }
            const ctx = ev.structuralContext;
            if (!ctx || typeof ctx !== 'object') {
                throw new Error('PHL Indicator Error: missing event structuralContext.');
            }
            const breakType = ctx['breakType'];
            if (breakType !== 'BOS' && breakType !== 'MSS') {
                throw new Error(`PHL Indicator Error: invalid breakType '${String(breakType)}'.`);
            }
            const brokenPrice = ctx['brokenLevelPrice'];
            if (typeof brokenPrice !== 'number' || !Number.isFinite(brokenPrice) || brokenPrice <= 0) {
                throw new Error(`PHL Indicator Error: invalid brokenLevelPrice '${String(brokenPrice)}'.`);
            }
            const hasProt = ctx['hasProtectedLevel'];
            if (typeof hasProt !== 'boolean') {
                throw new Error(`PHL Indicator Error: hasProtectedLevel must be boolean, got '${String(hasProt)}'.`);
            }

            const isBullEv = ev.eventDirection === 'bull';
            const dir: 1 | -1 = isBullEv ? 1 : -1;
            const targetPrice = brokenPrice + dir * params.stepAtr * params.targetStepMult;
            if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
                throw new Error('PHL Indicator Error: calculated target price must be finite and positive.');
            }

            const rawProtPrice = ctx['protectedLevelPrice'];
            const rawOptBar = (ctx as Record<string, unknown>)['protectedLevelBarIndex'];
            const rawOptTime = (ctx as Record<string, unknown>)['protectedLevelTimestamp'];

            let evProtPrice: number | null = null;
            let protBar: number | null = null;
            let protTime: number | null = null;

            if (hasProt) {
                if (typeof rawProtPrice !== 'number' || !Number.isFinite(rawProtPrice) || rawProtPrice <= 0) {
                    throw new Error(`PHL Indicator Error: invalid protectedLevelPrice '${String(rawProtPrice)}'.`);
                }
                evProtPrice = rawProtPrice;

                if (rawOptBar !== undefined && rawOptBar !== null) {
                    if (typeof rawOptBar !== 'number' || !Number.isSafeInteger(rawOptBar) || rawOptBar < 0 || rawOptBar > params.confirmationBar) {
                        throw new Error(`PHL Indicator Error: invalid protectedLevelBarIndex '${String(rawOptBar)}'.`);
                    }
                    protBar = rawOptBar;
                }
                if (rawOptTime !== undefined && rawOptTime !== null) {
                    if (typeof rawOptTime !== 'number' || !Number.isSafeInteger(rawOptTime) || rawOptTime <= 0) {
                        throw new Error(`PHL Indicator Error: invalid protectedLevelTimestamp '${String(rawOptTime)}'.`);
                    }
                    protTime = rawOptTime;
                }

                if (protBar === null || protTime === null) {
                    const stepSlot = isBullEv ? params.activeProtectedLow : params.activeProtectedHigh;
                    if (stepSlot !== null &&
                        stepSlot.price === evProtPrice &&
                        (protBar === null || protBar === stepSlot.barIndex) &&
                        (protTime === null || protTime === stepSlot.time)) {
                        protBar = protBar ?? stepSlot.barIndex;
                        protTime = protTime ?? stepSlot.time;
                    }
                }
            } else {
                if ((rawProtPrice !== undefined && rawProtPrice !== null && rawProtPrice !== 0) ||
                    (rawOptBar !== undefined && rawOptBar !== null) ||
                    (rawOptTime !== undefined && rawOptTime !== null)) {
                    throw new Error('PHL Indicator Error: hasProtectedLevel=false cannot carry non-zero protected-level metadata.');
                }
            }

            const distProtAtr =
                hasProt && evProtPrice !== null && atr14Valid
                    ? (isBullEv ? (params.closePrice - evProtPrice) / params.atrVal! : (evProtPrice - params.closePrice) / params.atrVal!)
                    : null;
            if (distProtAtr !== null && !Number.isFinite(distProtAtr)) {
                throw new Error('PHL Indicator Error: computed distToProtectedAtr is non-finite.');
            }

            preparedCachedEvents.push({
                ...ev,
                structuralContext: {
                    ...ctx,
                    hasProtectedLevel: hasProt,
                    protectedLevelPrice: evProtPrice as any,
                    protectedLevelBarIndex: protBar as any,
                    protectedLevelTimestamp: protTime as any,
                    atr14Valid,
                    distToProtectedAtr: distProtAtr as any
                }
            });

            if (hasProt && evProtPrice !== null && protBar !== null) {
                const pType: 'high' | 'low' = isBullEv ? 'low' : 'high';
                const pKey = `${protBar}|${params.confirmationBar}|${pType}`;
                const knownPrice = knownPivotPriceByKey.get(pKey);
                if (knownPrice !== undefined) {
                    if (knownPrice !== evProtPrice) {
                        throw new Error('PHL Indicator Error: conflicting pivot price for matching deduplication key.');
                    }
                } else {
                    knownPivotPriceByKey.set(pKey, evProtPrice);
                    preparedPivots.push({
                        barIndex: protBar,
                        confirmedBarIndex: params.confirmationBar,
                        price: evProtPrice,
                        type: pType
                    });
                }
                simTrailPrice = evProtPrice;
                simTrailDir = dir;
            }

            if (params.targetReset === 'MSS & BOS' || breakType === 'MSS' || !simActiveTarget) {
                if (simActiveTarget) {
                    preparedClosedTargets.push({ ...simActiveTarget, endBar: params.confirmationBar, hit: false });
                }
                simActiveTarget = {
                    startBar: params.confirmationBar,
                    price: targetPrice,
                    entryPrice: brokenPrice,
                    stepNum: 1,
                    dir
                };
            }
        }

        const origCachedLen = params.cachedEvents.length;
        const origPivotsLen = params.confirmedPivots.length;
        const origTargetsLen = params.targetSegments.length;

        try {
            for (const item of preparedCachedEvents) {
                params.cachedEvents.push(item);
            }
            for (const item of preparedPivots) {
                params.confirmedPivots.push(item);
            }
            for (const item of preparedClosedTargets) {
                params.targetSegments.push(item);
            }
        } catch (commitErr) {
            params.cachedEvents.length = origCachedLen;
            params.confirmedPivots.length = origPivotsLen;
            params.targetSegments.length = origTargetsLen;
            throw commitErr;
        }

        return { activeTarget: simActiveTarget, curTrailPrice: simTrailPrice, curTrailDir: simTrailDir };
    }

    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) {
            this.hideLabels();
            return;
        }
        if (this.lastCalculatedLength !== r.dataStore.length) this.calculate(r.dataStore);

        const bullClr = parseColorAndAlpha(this.getParam<string>('bullColor', '#089981'), 1.0);
        const bearClr = parseColorAndAlpha(this.getParam<string>('bearColor', '#F23645'), 1.0);
        const plClr = parseColorAndAlpha(this.getParam<string>('plColor', '#2962FF'), 1.0);
        const phClr = parseColorAndAlpha(this.getParam<string>('phColor', '#F23645'), 1.0);
        const showPhl = this.getParam<boolean>('showPhl', true);
        const showTrail = this.getParam<boolean>('trailPhl', true);
        const showTargets = this.getParam<boolean>('showTargets', true);
        const showTargetHistory = this.getParam<boolean>('showTargetHistory', true);

        const sp = r.candleSpacing * r.zoom;
        const visStart = Math.max(0, Math.floor(r.cameraX / sp) - 2);
        const visEnd = Math.min(r.dataStore.length - 1, Math.floor((r.cameraX + layout.chartWidth) / sp) + 2);

        // 0. V5 PHL Directional Buy/Sell Entry Zones
        if (this.getParam<boolean>('showEntryZones', true) && this.entryZones.length > 0) {
            const showHistZones = this.getParam<boolean>('showEntryZoneHistory', true);
            const showZoneRetests = this.getParam<boolean>('showZoneRetests', true);
            const zoneAlpha = Math.max(0.02, Math.min(0.6, this.getParam<number>('entryZoneAlpha', 0.14)));
            const useGpu = Boolean((r as any).isInitialized && typeof (r as any).drawGPUZoneBoxes === 'function');

            if (useGpu) {
                const bR = ((bullClr.color >> 16) & 0xff) / 255, bG = ((bullClr.color >> 8) & 0xff) / 255, bB = (bullClr.color & 0xff) / 255;
                const rR = ((bearClr.color >> 16) & 0xff) / 255, rG = ((bearClr.color >> 8) & 0xff) / 255, rB = (bearClr.color & 0xff) / 255;
                const gpuKey = `${this.getLastRenderKey()}:${bullClr.color}:${bearClr.color}:${showHistZones}:${zoneAlpha}:${this.entryZones.length}`;
                if (this.gpuZoneKey !== gpuKey) {
                    if (this.gpuZoneData.length < this.entryZones.length * 12) {
                        this.gpuZoneData = new Float32Array(Math.max(256, this.entryZones.length * 2) * 12);
                    }
                    let idx = 0;
                    for (const ez of this.entryZones) {
                        if (!showHistZones && ez.status !== 'ACTIVE') continue;
                        const isBull = ez.direction === 1;
                        const isActive = ez.status === 'ACTIVE';
                        const off = idx * 12;
                        this.gpuZoneData[off] = ez.startBar;
                        this.gpuZoneData[off + 1] = ez.endBar;
                        this.gpuZoneData[off + 2] = ez.top;
                        this.gpuZoneData[off + 3] = ez.bot;
                        this.gpuZoneData[off + 4] = isBull ? bR : rR;
                        this.gpuZoneData[off + 5] = isBull ? bG : rG;
                        this.gpuZoneData[off + 6] = isBull ? bB : rB;
                        this.gpuZoneData[off + 7] = isActive ? zoneAlpha : zoneAlpha * 0.45;
                        this.gpuZoneData[off + 8] = isActive ? 0.85 : 0.45;
                        this.gpuZoneData[off + 9] = isActive ? 1.5 : 1.0;
                        this.gpuZoneData[off + 10] = isActive ? 0.0 : 1.0;
                        this.gpuZoneData[off + 11] = 0;
                        idx++;
                    }
                    this.gpuZoneCount = idx;
                    this.gpuZoneKey = gpuKey;
                }
                (r as any).drawGPUZoneBoxes(this.id + '_PHL_ZONES', this.gpuZoneData, this.gpuZoneCount, this.gpuZoneKey, layout);
            }

            for (const [dir, clr] of [[1, bullClr.color], [-1, bearClr.color]] as const) {
                if (!useGpu) {
                    for (const ez of this.entryZones) {
                        if (ez.direction !== dir || (!showHistZones && ez.status !== 'ACTIVE')) continue;
                        const x1 = r.getCandleCenterX(ez.startBar), x2 = r.getCandleCenterX(ez.endBar);
                        if (x2 < -20 || x1 > layout.chartWidth + 20) continue;
                        const yTop = r.priceToY(ez.top), yBot = r.priceToY(ez.bot);
                        const isActive = ez.status === 'ACTIVE';

                        g.beginPath();
                        g.rect(Math.min(x1, x2), Math.min(yTop, yBot), Math.max(2, Math.abs(x2 - x1)), Math.max(1, Math.abs(yBot - yTop)));
                        g.fill({ color: clr, alpha: isActive ? zoneAlpha : zoneAlpha * 0.45 });

                        const lineStyle = isActive ? 'solid' : 'dashed';
                        StrokeEngine.drawLine(g, x1, yTop, x2, yTop, { color: clr, width: isActive ? 1.5 : 1, alpha: isActive ? 0.85 : 0.45, style: lineStyle, dashLength: 4, gapLength: 3 });
                        StrokeEngine.drawLine(g, x1, yBot, x2, yBot, { color: clr, width: isActive ? 1.5 : 1, alpha: isActive ? 0.85 : 0.45, style: lineStyle, dashLength: 4, gapLength: 3 });
                    }
                }

                if (showHistZones) {
                    g.beginPath();
                    let hasBreaks = false;
                    for (const ez of this.entryZones) {
                        if (ez.direction !== dir || ez.status !== 'BROKEN') continue;
                        const bx = r.getCandleCenterX(ez.endBar);
                        if (bx < -20 || bx > layout.chartWidth + 20) continue;
                        const by = r.priceToY(dir === 1 ? ez.bot : ez.top);
                        g.moveTo(bx - 4, by - 4).lineTo(bx + 4, by + 4);
                        g.moveTo(bx - 4, by + 4).lineTo(bx + 4, by - 4);
                        hasBreaks = true;
                    }
                    if (hasBreaks) g.stroke({ color: clr, width: 1.5, alpha: 0.9 });
                }

                if (showZoneRetests) {
                    g.beginPath();
                    let hasRetests = false;
                    for (const ez of this.entryZones) {
                        if (ez.direction !== dir || (!showHistZones && ez.status !== 'ACTIVE') || ez.retestBars.length === 0) continue;
                        if (ez.endBar < visStart || ez.startBar > visEnd) continue;
                        for (const rb of ez.retestBars) {
                            const rx = r.getCandleCenterX(rb);
                            if (rx < -20 || rx > layout.chartWidth + 20) continue;
                            const ry = r.priceToY(dir === 1 ? r.dataStore.data[rb * 6 + 3] : r.dataStore.data[rb * 6 + 2]);
                            g.moveTo(rx, ry - 4).lineTo(rx + 4, ry).lineTo(rx, ry + 4).lineTo(rx - 4, ry).closePath();
                            hasRetests = true;
                        }
                    }
                    if (hasRetests) g.fill({ color: clr, alpha: 0.95 });
                }
            }
        }

        // 1. Unified Protected Trail
        if (showTrail) {
            for (const [dir, clr] of [[1, plClr], [-1, phClr]] as const) {
                g.beginPath();
                let hasSeg = false;
                for (let i = visStart; i < visEnd; i++) {
                    if (this.trailPrices[i] <= 0 || this.trailPrices[i + 1] <= 0) continue;
                    if (this.discontinuityBreaks[i + 1] === 1 || this.trailDirs[i + 1] !== dir) continue;
                    g.moveTo(r.getCandleCenterX(i), r.priceToY(this.trailPrices[i]))
                        .lineTo(r.getCandleCenterX(i + 1), r.priceToY(this.trailPrices[i + 1]));
                    hasSeg = true;
                }
                if (hasSeg) g.stroke({ color: clr.color, width: 2, alpha: 0.9 });
            }
        }

        const appendDashedH = (xStart: number, xEnd: number, y: number, dash: number, gap: number) => {
            const minX = Math.max(-20, Math.min(xStart, xEnd));
            const maxX = Math.min(layout.chartWidth + 20, Math.max(xStart, xEnd));
            if (maxX <= minX) return;
            const step = dash + gap;
            for (let x = minX; x < maxX; x += step) {
                g.moveTo(x, y).lineTo(Math.min(x + dash, maxX), y);
            }
        };

        // 2. BOS / MSS Dashed Break Lines + Diamonds
        for (const [isBullDir, clr] of [[true, bullClr.color], [false, bearClr.color]] as const) {
            g.beginPath();
            let hasLines = false;
            for (const ev of this.cachedEvents) {
                if ((ev.eventDirection === 'bull') !== isBullDir) continue;
                const x1 = r.getCandleCenterX(ev.sourceBarIndex);
                const x2 = r.getCandleCenterX(ev.confirmationBarIndex);
                if (Math.max(x1, x2) < -20 || Math.min(x1, x2) > layout.chartWidth + 20) continue;
                const y = r.priceToY(Number(ev.structuralContext['brokenLevelPrice']));
                if (y < 0 || y > layout.mainChartHeight) continue;
                appendDashedH(x1, x2, y, 4, 3);
                hasLines = true;
            }
            if (hasLines) g.stroke({ color: clr, width: 1.5, alpha: 0.9 });

            g.beginPath();
            let hasDiamonds = false;
            for (const ev of this.cachedEvents) {
                if ((ev.eventDirection === 'bull') !== isBullDir) continue;
                const x1 = r.getCandleCenterX(ev.sourceBarIndex);
                const x2 = r.getCandleCenterX(ev.confirmationBarIndex);
                if (Math.max(x1, x2) < -20 || Math.min(x1, x2) > layout.chartWidth + 20) continue;
                const y = r.priceToY(Number(ev.structuralContext['brokenLevelPrice']));
                if (y < 0 || y > layout.mainChartHeight) continue;
                const mx = (x1 + x2) * 0.5;
                const rSize = ev.structuralContext['breakType'] === 'MSS' ? 4.5 : 3;
                g.moveTo(mx, y - rSize).lineTo(mx + rSize, y).lineTo(mx, y + rSize).lineTo(mx - rSize, y).closePath();
                hasDiamonds = true;
            }
            if (hasDiamonds) g.fill({ color: clr, alpha: 0.95 });
        }

        // Protected Highs / Lows Triangles (▲ / ▼)
        if (showPhl) {
            g.beginPath();
            let hasPh = false;
            for (const p of this.confirmedPivots) {
                if (p.type !== 'high') continue;
                const x = r.getCandleCenterX(p.barIndex);
                if (x < -20 || x > layout.chartWidth + 20) continue;
                const y = r.priceToY(p.price) - 6;
                g.moveTo(x, y + 5).lineTo(x - 4, y - 3).lineTo(x + 4, y - 3).closePath();
                hasPh = true;
            }
            if (hasPh) g.fill({ color: phClr.color, alpha: 0.9 });

            g.beginPath();
            let hasPl = false;
            for (const p of this.confirmedPivots) {
                if (p.type !== 'low') continue;
                const x = r.getCandleCenterX(p.barIndex);
                if (x < -20 || x > layout.chartWidth + 20) continue;
                const y = r.priceToY(p.price) + 6;
                g.moveTo(x, y - 5).lineTo(x - 4, y + 3).lineTo(x + 4, y + 3).closePath();
                hasPl = true;
            }
            if (hasPl) g.fill({ color: plClr.color, alpha: 0.9 });
        }

        // 3. ATR Targets
        if (!showTargets) {
            this.hideLabels();
        } else {
            for (const [dir, clr] of [[1, bullClr.color], [-1, bearClr.color]] as const) {
                for (const isHit of [false, true] as const) {
                    if (isHit && !showTargetHistory) continue;
                    g.beginPath();
                    let hasTgt = false;
                    for (const tgt of this.targetSegments) {
                        if (tgt.dir !== dir || tgt.hit !== isHit) continue;
                        const x1 = r.getCandleCenterX(tgt.startBar);
                        const x2 = r.getCandleCenterX(tgt.endBar);
                        if (Math.max(x1, x2) < -20 || Math.min(x1, x2) > layout.chartWidth + 20) continue;
                        const y = r.priceToY(tgt.price);
                        if (y < 0 || y > layout.mainChartHeight) continue;
                        if (isHit) {
                            appendDashedH(x1, x2, y, 4, 3);
                        } else {
                            g.moveTo(x1, y).lineTo(x2, y);
                        }
                        hasTgt = true;
                    }
                    if (hasTgt) {
                        g.stroke({
                            color: clr,
                            width: isHit ? 1 : 2,
                            alpha: isHit ? 0.55 : 0.95
                        });
                    }
                }
            }

            const fmtPrice = (p: number): string =>
                p >= 1000 ? p.toFixed(2) : p >= 10 ? p.toFixed(3) : p >= 1 ? p.toFixed(4) : p.toFixed(5);

            let labelIdx = 0;
            const canDrawLabels = !!(r.isInitialized && r.indicatorMainContainer);
            if (canDrawLabels) {
                if (!this.labelContainer) this.labelContainer = new Container();
                if (this.labelContainer.parent !== r.indicatorMainContainer) {
                    if (this.labelContainer.parent) this.labelContainer.parent.removeChild(this.labelContainer);
                    r.indicatorMainContainer.addChild(this.labelContainer);
                }
                this.labelContainer.visible = true;
            }

            if (canDrawLabels && this.labelContainer) {
                for (const tgt of this.targetSegments) {
                    if (tgt.hit && !showTargetHistory) continue;
                    const x1 = r.getCandleCenterX(tgt.startBar);
                    const x2 = r.getCandleCenterX(tgt.endBar);
                    if (Math.max(x1, x2) < -20 || Math.min(x1, x2) > layout.chartWidth + 20) continue;
                    const y = r.priceToY(tgt.price);
                    if (y < 0 || y > layout.mainChartHeight) continue;

                    const clr = tgt.dir === 1 ? bullClr.color : bearClr.color;
                    const pct = tgt.entryPrice > 0 ? ((tgt.price - tgt.entryPrice) / tgt.entryPrice) * 100 : 0;
                    const sign = pct >= 0 ? '+' : '';
                    const txt = `TP${tgt.stepNum}: ${fmtPrice(tgt.price)} (${sign}${pct.toFixed(2)}%)`;
                    let lbl: BitmapText;
                    if (labelIdx < this.labelPool.length) {
                        lbl = this.labelPool[labelIdx];
                    } else {
                        lbl = new BitmapText({ text: '', style: { fontFamily: 'ChartFont', fontSize: 10 } });
                        lbl.anchor.set(1, 1);
                        this.labelPool.push(lbl);
                        this.labelContainer.addChild(lbl);
                    }
                    lbl.text = txt;
                    lbl.tint = clr;
                    lbl.alpha = tgt.hit ? 0.65 : 1.0;
                    lbl.x = Math.min(x2, layout.chartWidth - 4);
                    lbl.y = Math.max(12, y - 2);
                    lbl.visible = true;
                    labelIdx++;
                }
            }

            for (let k = labelIdx; k < this.labelPool.length; k++) {
                this.labelPool[k].visible = false;
            }
        }
    }

    public override getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number) {
        if (idx < 0 || idx >= ds.length) return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        const st = this.bullStates[idx];
        const bullClr = parseColor(this.getParam('bullColor', '#089981'));
        const bearClr = parseColor(this.getParam('bearColor', '#F23645'));
        const evAtBar = this.cachedEvents.find(e => e.confirmationBarIndex === idx);
        if (evAtBar) {
            return { label: this.name, valueStr: evAtBar.eventType, valueColor: evAtBar.eventDirection === 'bull' ? bullClr : bearClr };
        }
        return {
            label: this.name,
            valueStr: st === 1 ? 'Bullish Structure' : st === -1 ? 'Bearish Structure' : 'Neutral',
            valueColor: st === 1 ? bullClr : st === -1 ? bearClr : defaultTextClr
        };
    }

    public override destroy(): void {
        if (this.labelContainer) {
            this.labelContainer.destroy({ children: true });
            this.labelContainer = null;
        }
        this.labelPool = [];
        this.cachedEvents = [];
        this.confirmedPivots = [];
        this.targetSegments = [];
        this.entryZones = [];
        this.trailPrices = new Float64Array(0);
        this.trailDirs = new Int8Array(0);
        this.bullStates = new Int8Array(0);
        this.discontinuityBreaks = new Uint8Array(0);
        super.destroy();
    }
}
