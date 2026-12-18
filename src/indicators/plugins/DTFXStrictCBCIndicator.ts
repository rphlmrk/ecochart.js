import { Graphics } from 'pixi.js';
import { parseColor, parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import {
    CausalTeacherIndicator,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherStepResult
} from '../CausalTeacherIndicator';
import {
    cloneStrictCbcDtfxStandaloneState,
    cloneStrictCbcPhlStandaloneState,
    createInitialStrictCbcDtfxStandaloneState,
    createInitialStrictCbcPhlStandaloneState,
    resetStrictCbcDtfxLegScope,
    splitLarge5mCandleInto3Synth,
    stepStrictCBCWithReset,
    stepStrictCbcDtfxSubBar,
    stepStrictCbcPhlSubBar,
    type ChronosLargeCandleSplitMode,
    type StrictCBCState,
    type StrictCbcDtfxStandaloneState,
    type StrictCbcPhlStandaloneState,
    type StrictZigZagPivot
} from '../mlr1/teachers/StrictCBCCore';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5,
    type DTFXStrictCBCConfig,
    type DTFXStrictCBCTimeframe,
    type V5DTFXStrictCBCState
} from '../mlr1/teachers/DTFXStrictCBCTeacher';
import {
    createDefaultPHLConfig,
    createDefaultPHLV4Config,
    createInitialPHLState,
    createInitialV5PHLState,
    stepPHL,
    stepPHLV5,
    type PHLState,
    type V5PHLLegContext,
    type V5PHLState
} from '../mlr1/teachers/ProtectedHighsLowsTeacher';
import { updateWilderATR } from '../mlr1/volatility/ATR';
import type { ATRPeriodState } from '../mlr1/ML1FeatureTypes';
import { evaluateV5BodyMitigation, type V5ZoneTimeframe } from '../mlr1/pipeline/V5OutcomeContracts';
import type { PhlPivotEngineMode } from './ProtectedHighsLowsIndicator';

export type DTFXStrictCBCLineStyle = '___' | '- - -' | '. . .';

export interface DTFXStrictCBCFibLine {
    slot: 1 | 2 | 3 | 4 | 5;
    enabled: boolean;
    price: number;
    style: DTFXStrictCBCLineStyle;
    color: string;
}

export interface DTFXStrictCBCZone {
    id: number;
    direction: 1 | -1; // 1 = Bullish, -1 = Bearish
    leftBar: number;
    rightBar: number;
    createdBar?: number;
    top: number;
    bottom: number;
    fibStartBar: number;
    fibEndBar: number;
    fibs: DTFXStrictCBCFibLine[];
    isBroken?: boolean;
    brokenBar?: number;
    retestBars?: number[];
    phlLegId?: string | null;
    v5ZoneId?: string;
    isLegEnded?: boolean;
    legEndedBar?: number;
    isMitigated?: boolean;
    mitigatedBar?: number;
    isGapReset?: boolean;
    gapResetBar?: number;
}

interface PivotBound {
    readonly price: number;
    readonly barIndex: number;
}

interface FibSlotConfig {
    readonly slot: 1 | 2 | 3 | 4 | 5;
    readonly enabled: boolean;
    readonly level: number;
    readonly style: DTFXStrictCBCLineStyle;
    readonly bullColor: string;
    readonly bearColor: string;
}

export interface DTFXChartConfig {
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
    readonly isHTF: boolean;
    readonly v5PhlPivotEngine: PhlPivotEngineMode;
    readonly largeCandleSplit: ChronosLargeCandleSplitMode;
    readonly zoneDispNum: number;
    readonly dispAll: boolean;
    readonly zoneFilter: string;
    readonly noOverlap: boolean;
    readonly v5ExtendUntilBroken: boolean;
    readonly v5EnableBodyMitigation: boolean;
    readonly v5PhlBoundingTf: string;
    readonly v5PhlLegHistoryMode: string;
    readonly v5PhlPivotStrength: number;
    readonly fibConfigs: readonly FibSlotConfig[];
}

interface DtfxHtfBucket {
    readonly bucketStart: number;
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

interface DtfxStateZone {
    readonly zoneId: string;
    readonly phlLegId: string | null;
    readonly dir: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly fib05: number;
    readonly startBar: number; // sourceBar (leftBar)
    readonly barIndex: number; // createdBar
    readonly isChoch: boolean;
    readonly wasOutsideSinceLastEvent: boolean;
    readonly lastRetestBar: number;
}

export interface DTFXChartState {
    readonly prevTimestamp: number | null;
    readonly prevChartClose: number | null;
    readonly chartAtr14State: ATRPeriodState | undefined;
    readonly eventSeq: number;
    readonly zoneSeq: number;

    // Continuous pivot & V4 tracker (Strength=8 + Off)
    readonly pivCbcState: StrictCBCState | null;
    readonly pivPrevPivot: StrictZigZagPivot | null;
    readonly pivDir: 1 | -1 | 0;
    readonly pivTDir: 1 | -1 | 0;
    readonly pivT: PivotBound | null;
    readonly pivB: PivotBound | null;
    readonly pivBosUpCheck: boolean;
    readonly pivBosDownCheck: boolean;
    readonly pivPrevClose: number | null;
    readonly pivBucket: DtfxHtfBucket | null;
    readonly pivSubIdx: number;
    readonly pivHtfBarAnchors: ReadonlyArray<readonly [number, { readonly peak: number; readonly trough: number; readonly peakTime: number; readonly troughTime: number }]>;

    // Strength=8 + Off V5.1 Teacher path (1m -> 1m/3m/5m exact)
    readonly v5DtfxState: V5DTFXStrictCBCState;
    readonly v5PhlState: V5PHLState;
    readonly v5PhlAtrState: ATRPeriodState | undefined;
    readonly v5PhlPrevClose: number | null;
    readonly v5Idx: number;
    readonly v5BarOffset: number;
    readonly v5LatestPhlLegId: string | null;
    readonly v5ActiveZoneIds: readonly string[];

    // Strength=8 + Off Fallback V5 path (non-1m or >5m)
    readonly fbPhlState: PHLState;
    readonly fbPhlAcceptedIdx: number;
    readonly fbPhlPrevLegId: string | null;
    readonly fbPhlCurrLegId: string | null;
    readonly fbNextLegSeq: number;
    readonly fbDtfxState: V5DTFXStrictCBCState;
    readonly fbAtrState: ATRPeriodState | undefined;
    readonly fbPrevClose: number | null;

    // StrictCBC (PB) / Synth3 unified path
    readonly cbcPhlState: StrictCbcPhlStandaloneState;
    readonly cbcDtfxState: StrictCbcDtfxStandaloneState;
    readonly cbcPhlBucket: DtfxHtfBucket | null;
    readonly cbcDtfxBucket: DtfxHtfBucket | null;
    readonly cbcActiveZones: readonly DtfxStateZone[];
    readonly cbcLatestPhlLegId: string | null;
    readonly cbcActivePhlStartBar: number | null;
    readonly cbcV5PhlState: V5PHLState;
    readonly cbcV5PhlIdx: number;
    readonly cbcV5PhlAtrState: ATRPeriodState | undefined;
    readonly cbcV5PhlPrevClose: number | null;
    readonly cbcFbPhlState: PHLState;
    readonly cbcFbPhlIdx: number;
    readonly cbcFbNextLegSeq: number;
}

interface DtfxPivotOp {
    readonly pivotId: number;
    readonly barIndex: number;
    readonly confirmedBarIndex: number;
    readonly time: number;
    readonly price: number;
    readonly type: 'high' | 'low';
    readonly label: 'HH' | 'HL' | 'LH' | 'LL';
    readonly id: number;
}

interface DtfxZoneOp {
    readonly kind: 'CREATED' | 'RETESTED' | 'BROKEN' | 'MITIGATED' | 'LEG_ENDED' | 'EVICTED' | 'GAP_RESET' | 'GAP_RESET_ALL';
    readonly zoneId: string;
    readonly phlLegId: string | null;
    readonly dir: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly startBar: number; // leftBar / sourceBar
    readonly barIndex: number; // current event barIndex
    readonly endBar: number;   // visual rightBar on termination
    readonly isChoch: boolean;
}

interface DtfxV4ZoneOp {
    readonly dir: 1 | -1;
    readonly startBar: number; // leftBar
    readonly barIndex: number; // createdBar
    readonly top: number;
    readonly bot: number;
}

export interface DTFXChartTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly trend: 1 | -1 | 0;
    readonly phlLegId: string | null;
    readonly pivotOps: readonly DtfxPivotOp[];
    readonly trendFillRange: { readonly startBar: number; readonly endBar: number; readonly trend: 1 | -1 | 0 } | null;
    readonly zoneOps: readonly DtfxZoneOp[];
    readonly v4ZoneOps: readonly DtfxV4ZoneOp[];
    readonly v4FibExtendBar: number | null;
}

/**
 * DTFX Algo Zones (StrictCBC Pivot Engine)
 */
export class DTFXStrictCBCIndicator extends CausalTeacherIndicator<
    DTFXChartConfig,
    DTFXChartState,
    DTFXChartTelemetry
> {
    public cachedPivots: StrictZigZagPivot[] = [];
    public cachedZones: DTFXStrictCBCZone[] = [];

    public pivotTypes: Int8Array = new Int8Array(20000);
    public pivotPrices: Float64Array = new Float64Array(20000);
    public trends: Int8Array = new Int8Array(20000);

    private runtimeBaseIntervalMs: number | null = null;
    private lastCalculatedLength = -1;
    private lastSyncedRenderKey = '';
    private gpuZoneData = new Float32Array(0);
    private gpuZoneCount = 0;
    private gpuZoneKey = '';

    constructor() {
        super('DTFX_STRICTCBC_ZONES', 'DTFX Algo Zones (StrictCBC)');
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
                options: ['Current', '1m', '3m', '5m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', 'Custom HTF']
            },
            { id: 'customTfMins', name: 'Custom HTF Minutes', type: 'number', value: 60, min: 1, max: 43200, step: 1 },
            {
                id: 'v5PhlPivotEngine',
                name: 'V5: PHL Pivot Engine',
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

            { id: 'showPivots', name: 'Show Swing Points', type: 'boolean', value: true },
            { id: 'pivotRadius', name: 'Swing Dot Radius', type: 'number', value: 3.5, min: 1, max: 10, step: 0.5 },
            { id: 'structureColor', name: 'Swing Point Color', type: 'color', value: '#787B86' },

            { id: 'zoneDispNum', name: 'Show Last', type: 'number', value: 1, min: 0, max: 200, step: 1 },
            { id: 'dispAll', name: 'Display All Zones', type: 'boolean', value: true },
            {
                id: 'zoneFilter',
                name: 'Zone Display',
                type: 'select',
                value: 'Both',
                options: ['Bullish Only', 'Bearish Only', 'Both']
            },
            { id: 'noOverlap', name: 'Clean-Up Level Overlap', type: 'boolean', value: true },
            { id: 'v5ExtendUntilBroken', name: 'V5: Extend Active Zones Until Broken', type: 'boolean', value: true },
            { id: 'v5ShowBreakMarkers', name: 'V5: Show Zone Break Markers', type: 'boolean', value: true },
            { id: 'v5ShowRetestDots', name: 'V5: Show Zone Retest Dots', type: 'boolean', value: false },
            { id: 'v5EnableBodyMitigation', name: 'V5.1: Stop Zones on 50% Body Mitigation', type: 'boolean', value: true },
            { id: 'v5ShowMitigationMarkers', name: 'V5.1: Show Mitigation Markers (◆)', type: 'boolean', value: true },
            { id: 'v5PhlBoundingTf', name: 'V5: PHL Leg Bounding', type: 'select', options: ['Matched', '1m', '3m', '5m', 'Off'], value: 'Matched' },
            { id: 'v5PhlLegHistoryMode', name: 'V5: PHL Leg Display', type: 'select', options: ['All Legs', 'Current + Prev Leg', 'Current Leg Only'], value: 'Current + Prev Leg' },
            { id: 'v5PhlPivotStrength', name: 'V5: PHL Leg Pivot Strength', type: 'number', value: 8, min: 1, max: 50, step: 1 },
            { id: 'bullZoneColor', name: 'Bullish Zone Color', type: 'color', value: '#089981' },
            { id: 'bearZoneColor', name: 'Bearish Zone Color', type: 'color', value: '#F23645' },
            { id: 'zoneAlpha', name: 'Zone Fill Opacity', type: 'number', value: 0.2, min: 0.05, max: 1.0, step: 0.05 },
            { id: 'fibLineWidth', name: 'Fib Line Thickness', type: 'number', value: 1, min: 1, max: 4, step: 0.5 },

            { id: 'f1Tog', name: 'Fib 1 Enabled', type: 'boolean', value: false },
            { id: 'f1Lvl', name: 'Fib 1 Level', type: 'number', value: 0, min: -5, max: 5, step: 0.05 },
            { id: 'f1Style', name: 'Fib 1 Style', type: 'select', value: '. . .', options: ['___', '- - -', '. . .'] },
            { id: 'f1BullColor', name: 'Fib 1 Bull Color', type: 'color', value: '#089981' },
            { id: 'f1BearColor', name: 'Fib 1 Bear Color', type: 'color', value: '#F23645' },

            { id: 'f2Tog', name: 'Fib 2 Enabled', type: 'boolean', value: true },
            { id: 'f2Lvl', name: 'Fib 2 Level', type: 'number', value: 0.3, min: -5, max: 5, step: 0.05 },
            { id: 'f2Style', name: 'Fib 2 Style', type: 'select', value: '- - -', options: ['___', '- - -', '. . .'] },
            { id: 'f2BullColor', name: 'Fib 2 Bull Color', type: 'color', value: '#089981' },
            { id: 'f2BearColor', name: 'Fib 2 Bear Color', type: 'color', value: '#F23645' },

            { id: 'f3Tog', name: 'Fib 3 Enabled', type: 'boolean', value: true },
            { id: 'f3Lvl', name: 'Fib 3 Level', type: 'number', value: 0.5, min: -5, max: 5, step: 0.05 },
            { id: 'f3Style', name: 'Fib 3 Style', type: 'select', value: '___', options: ['___', '- - -', '. . .'] },
            { id: 'f3BullColor', name: 'Fib 3 Bull Color', type: 'color', value: '#089981' },
            { id: 'f3BearColor', name: 'Fib 3 Bear Color', type: 'color', value: '#F23645' },

            { id: 'f4Tog', name: 'Fib 4 Enabled', type: 'boolean', value: true },
            { id: 'f4Lvl', name: 'Fib 4 Level', type: 'number', value: 0.7, min: -5, max: 5, step: 0.05 },
            { id: 'f4Style', name: 'Fib 4 Style', type: 'select', value: '- - -', options: ['___', '- - -', '. . .'] },
            { id: 'f4BullColor', name: 'Fib 4 Bull Color', type: 'color', value: '#089981' },
            { id: 'f4BearColor', name: 'Fib 4 Bear Color', type: 'color', value: '#F23645' },

            { id: 'f5Tog', name: 'Fib 5 Enabled', type: 'boolean', value: false },
            { id: 'f5Lvl', name: 'Fib 5 Level', type: 'number', value: 1, min: -5, max: 5, step: 0.05 },
            { id: 'f5Style', name: 'Fib 5 Style', type: 'select', value: '. . .', options: ['___', '- - -', '. . .'] },
            { id: 'f5BullColor', name: 'Fib 5 Bull Color', type: 'color', value: '#089981' },
            { id: 'f5BearColor', name: 'Fib 5 Bear Color', type: 'color', value: '#F23645' }
        ];
    }

    public static createFallbackChartPhlConfig(chartTfMs: number, pivotStrength: number) {
        return {
            ...createDefaultPHLConfig('CHART', `${Math.round(chartTfMs / 60_000)}m`, chartTfMs),
            pivotStrength: Math.max(1, Math.floor(pivotStrength)),
            useValidPullbacks: true,
            extraValidPullbacks: false
        };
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

    public getTimeframeOptions(chartInterval: string): string[] {
        const chartMs = TimeframeResampler.parseMs(chartInterval.toLowerCase());
        const allTfs = ['1m', '3m', '5m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w'];
        const validHtf = allTfs.filter((tf) => TimeframeResampler.parseMs(tf) > chartMs);
        return ['Current', ...validHtf, 'Custom HTF'];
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

    private getFibConfigs(): FibSlotConfig[] {
        return ([1, 2, 3, 4, 5] as const).map((slot) => ({
            slot,
            enabled: this.getParam<boolean>(`f${slot}Tog`, slot >= 2 && slot <= 4),
            level: this.getParam<number>(`f${slot}Lvl`, [0, 0.3, 0.5, 0.7, 1][slot - 1]),
            style: this.getParam<DTFXStrictCBCLineStyle>(`f${slot}Style`, ['. . .', '- - -', '___', '- - -', '. . .'][slot - 1] as DTFXStrictCBCLineStyle),
            bullColor: this.getParam<string>(`f${slot}BullColor`, '#089981'),
            bearColor: this.getParam<string>(`f${slot}BearColor`, '#F23645')
        }));
    }

    private computeFibs(top: number, bot: number, dir: 1 | -1, configs: readonly FibSlotConfig[]): DTFXStrictCBCFibLine[] {
        const rng = dir === 1 ? (top - bot) : (bot - top);
        const anchor = dir === 1 ? bot : top;
        return configs.map((cfg) => ({
            slot: cfg.slot,
            enabled: cfg.enabled,
            price: anchor + rng * cfg.level,
            style: cfg.style,
            color: dir === 1 ? cfg.bullColor : cfg.bearColor
        }));
    }

    public override createConfig(): DTFXChartConfig {
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? 60_000;
        const zoneIntervalMs = this.getEffectiveTfMs(baseIntervalMs);
        const rawEngine = this.getParam<string>('v5PhlPivotEngine', 'StrictCBC (PB)');
        const v5PhlPivotEngine: PhlPivotEngineMode = rawEngine === 'Strength=8' ? 'Strength=8' : 'StrictCBC (PB)';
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
            v5PhlPivotEngine,
            largeCandleSplit,
            zoneDispNum: Math.max(0, Math.floor(this.getParam<number>('zoneDispNum', 1))),
            dispAll: this.getParam<boolean>('dispAll', true),
            zoneFilter: this.getParam<string>('zoneFilter', 'Both'),
            noOverlap: this.getParam<boolean>('noOverlap', true),
            v5ExtendUntilBroken: this.getParam<boolean>('v5ExtendUntilBroken', true),
            v5EnableBodyMitigation: this.getParam<boolean>('v5EnableBodyMitigation', true),
            v5PhlBoundingTf: this.getParam<string>('v5PhlBoundingTf', 'Matched'),
            v5PhlLegHistoryMode: this.getParam<string>('v5PhlLegHistoryMode', 'Current + Prev Leg'),
            v5PhlPivotStrength: Math.max(1, Math.floor(this.getParam<number>('v5PhlPivotStrength', 8))),
            fibConfigs: this.getFibConfigs()
        };
    }

    protected override onStateHashKey(): string {
        const baseMs = this.runtimeBaseIntervalMs ?? 60_000;
        const tfMs = this.getEffectiveTfMs(baseMs);
        return [
            this.currentSymbol,
            baseMs,
            tfMs,
            this.getParam<string>('v5PhlPivotEngine', 'StrictCBC (PB)'),
            this.getParam<string>('largeCandleSplit', '0.40% (Synth3)'),
            this.getParam<string>('v5PhlBoundingTf', 'Matched'),
            this.getParam<string>('v5PhlLegHistoryMode', 'Current + Prev Leg'),
            this.getParam<boolean>('v5EnableBodyMitigation', true),
            this.getParam<boolean>('v5ExtendUntilBroken', true),
            this.getParam<string>('zoneFilter', 'Both')
        ].join(':');
    }

    public override createInitialTeacherState(_config: DTFXChartConfig): DTFXChartState {
        return {
            prevTimestamp: null,
            prevChartClose: null,
            chartAtr14State: undefined,
            eventSeq: 0,
            zoneSeq: 0,
            pivCbcState: null,
            pivPrevPivot: null,
            pivDir: 0,
            pivTDir: 0,
            pivT: null,
            pivB: null,
            pivBosUpCheck: false,
            pivBosDownCheck: false,
            pivPrevClose: null,
            pivBucket: null,
            pivSubIdx: 0,
            pivHtfBarAnchors: [],
            v5DtfxState: createInitialV5DTFXStrictCBCState(),
            v5PhlState: createInitialV5PHLState(),
            v5PhlAtrState: undefined,
            v5PhlPrevClose: null,
            v5Idx: 0,
            v5BarOffset: -1,
            v5LatestPhlLegId: null,
            v5ActiveZoneIds: [],
            fbPhlState: createInitialPHLState(),
            fbPhlAcceptedIdx: 0,
            fbPhlPrevLegId: null,
            fbPhlCurrLegId: null,
            fbNextLegSeq: 1,
            fbDtfxState: createInitialV5DTFXStrictCBCState(),
            fbAtrState: undefined,
            fbPrevClose: null,
            cbcPhlState: createInitialStrictCbcPhlStandaloneState(0),
            cbcDtfxState: createInitialStrictCbcDtfxStandaloneState(0),
            cbcPhlBucket: null,
            cbcDtfxBucket: null,
            cbcActiveZones: [],
            cbcLatestPhlLegId: null,
            cbcActivePhlStartBar: null,
            cbcV5PhlState: createInitialV5PHLState(),
            cbcV5PhlIdx: 0,
            cbcV5PhlAtrState: undefined,
            cbcV5PhlPrevClose: null,
            cbcFbPhlState: createInitialPHLState(),
            cbcFbPhlIdx: 0,
            cbcFbNextLegSeq: 1
        };
    }

    protected override mapTelemetryToBarValue(telemetry: DTFXChartTelemetry): number {
        return telemetry.trend;
    }

    protected override onParamsUpdated(): void {
        super.onParamsUpdated();
        this.clearChartCaches();
        const tf = this.getParam<string>('timeframe', 'Current');
        this.name = tf === 'Current' ? 'DTFX Algo Zones (StrictCBC)' : `DTFX Algo Zones (StrictCBC) [${tf}]`;
    }

    protected override onResetTeacher(): void {
        this.clearChartCaches();
    }

    private clearChartCaches(): void {
        this.cachedPivots = [];
        this.cachedZones = [];
        this.lastCalculatedLength = -1;
        this.lastSyncedRenderKey = '';
        this.gpuZoneKey = '';
        this.pivotTypes.fill(0);
        this.pivotPrices.fill(0);
        this.trends.fill(0);
    }

    private ensureTelemetryCapacity(requiredLength: number): void {
        if (requiredLength <= this.pivotTypes.length) return;
        const cap = Math.max(requiredLength * 2, 20000);
        const resize = <T extends ArrayBufferView>(arr: any, TypedArray: new (len: number) => T): T => {
            const next = new TypedArray(cap);
            (next as any).set(arr);
            return next;
        };
        this.pivotTypes = resize(this.pivotTypes, Int8Array);
        this.pivotPrices = resize(this.pivotPrices, Float64Array);
        this.trends = resize(this.trends, Int8Array);
    }

    private resolvePhlBoundingTfMs(config: DTFXChartConfig): number | null {
        const b = config.v5PhlBoundingTf;
        if (b === 'Off') return null;
        if (b === 'Matched') return config.zoneIntervalMs;
        const req = b === '1m' ? 60_000 : b === '3m' ? 180_000 : 300_000;
        if (req < config.baseIntervalMs) return config.baseIntervalMs;
        if (req % config.baseIntervalMs !== 0) return config.zoneIntervalMs;
        return req;
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: DTFXChartState,
        config: DTFXChartConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<DTFXChartState, DTFXChartTelemetry> {
        const useStrictCbcPath =
            config.v5PhlPivotEngine === 'StrictCBC (PB)' || config.largeCandleSplit !== 'Off';

        if (!useStrictCbcPath) {
            return this.stepBarStrength8Off(candle, barIndex, prevState, config, isDiscontinuity);
        }

        return this.stepBarStrictCbcEngine(candle, barIndex, prevState, config, isDiscontinuity);
    }

    // =========================================================================
    // Engine A (Default): StrictCBC (PB) / LargeCandleSplit (Synth3) + 3C + fib05
    // =========================================================================
    private stepBarStrictCbcEngine(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: DTFXChartState,
        config: DTFXChartConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<DTFXChartState, DTFXChartTelemetry> {
        const t = candle.time;
        const o = candle.open;
        const h = candle.high;
        const l = candle.low;
        const c = candle.close;
        const v = candle.volume;
        const baseMs = config.baseIntervalMs;
        const dtfxTfMs = config.zoneIntervalMs;
        const dtfxIsHTF = dtfxTfMs > baseMs;
        const dtfxExpectedPerBucket = Math.max(1, Math.round(dtfxTfMs / baseMs));
        const dtfxZoneLabel: V5ZoneTimeframe =
            dtfxTfMs <= 60_000 ? '1m' : dtfxTfMs <= 180_000 ? '3m' : '5m';

        const phlTfMs = this.resolvePhlBoundingTfMs(config);
        const isBounded = phlTfMs !== null;
        const phlIsHTF = phlTfMs !== null && phlTfMs > baseMs;
        const phlExpectedPerBucket = phlTfMs !== null ? Math.max(1, Math.round(phlTfMs / baseMs)) : 1;
        const phlZoneLabel: V5ZoneTimeframe =
            (phlTfMs ?? dtfxTfMs) <= 60_000 ? '1m' : (phlTfMs ?? dtfxTfMs) <= 180_000 ? '3m' : '5m';

        const validOhlcv =
            Number.isSafeInteger(t) && t > 0 &&
            Number.isFinite(o) && o > 0 &&
            Number.isFinite(h) && h > 0 &&
            Number.isFinite(l) && l > 0 &&
            Number.isFinite(c) && c > 0 &&
            Number.isFinite(v) && v >= 0 &&
            h >= l && h >= Math.max(o, c) && l <= Math.min(o, c);

        let prevTimestamp = prevState.prevTimestamp;
        let prevChartClose = prevState.prevChartClose;
        let chartAtr14State = prevState.chartAtr14State;
        let eventSeq = prevState.eventSeq;
        let zoneSeq = prevState.zoneSeq;

        let cbcPhlState = cloneStrictCbcPhlStandaloneState(prevState.cbcPhlState);
        let cbcDtfxState = cloneStrictCbcDtfxStandaloneState(prevState.cbcDtfxState);
        let cbcPhlBucket = prevState.cbcPhlBucket ? { ...prevState.cbcPhlBucket } : null;
        let cbcDtfxBucket = prevState.cbcDtfxBucket ? { ...prevState.cbcDtfxBucket } : null;
        let cbcActiveZones = prevState.cbcActiveZones.map(z => ({ ...z }));
        let latestPhlLegId = prevState.cbcLatestPhlLegId;
        let activePhlStartBar = prevState.cbcActivePhlStartBar;

        let cbcV5PhlState = prevState.cbcV5PhlState;
        let cbcV5PhlIdx = prevState.cbcV5PhlIdx;
        let cbcV5PhlAtrState = prevState.cbcV5PhlAtrState;
        let cbcV5PhlPrevClose = prevState.cbcV5PhlPrevClose;
        let cbcFbPhlState = prevState.cbcFbPhlState;
        let cbcFbPhlIdx = prevState.cbcFbPhlIdx;
        let cbcFbNextLegSeq = prevState.cbcFbNextLegSeq;

        const pivotOps: DtfxPivotOp[] = [];
        const zoneOps: DtfxZoneOp[] = [];
        const v4ZoneOps: DtfxV4ZoneOp[] = [];
        const teacherEvents: CausalTeacherEvent[] = [];
        let emittedGapResetEvent = false;
        const pushCbcGapResetEvent = (endBarVal: number, isCorrupt = false) => {
            if (emittedGapResetEvent) return;
            emittedGapResetEvent = true;
            eventSeq++;
            teacherEvents.push({
                eventId: `DTFX_GAP_${eventSeq}`,
                eventType: 'GAP_RESET',
                direction: 'bull',
                sourceBarIndex: barIndex,
                sourceTimestamp: t,
                confirmationBarIndex: barIndex,
                confirmationTimestamp: t,
                structuralContext: { isCorrupt, zoneEndBar: endBarVal }
            });
        };

        const timeBackwardOrInvalid = !validOhlcv || (prevTimestamp !== null && t <= prevTimestamp);
        const missingBaseBar = prevTimestamp !== null && t !== prevTimestamp + baseMs;
        const resetRequested = barIndex === 0 || isDiscontinuity || missingBaseBar || timeBackwardOrInvalid;

        if (timeBackwardOrInvalid) {
            cbcActiveZones = [];
            cbcPhlState = createInitialStrictCbcPhlStandaloneState(cbcPhlState.zoneSeq);
            cbcDtfxState = createInitialStrictCbcDtfxStandaloneState(cbcDtfxState.dtfxZoneSeq);
            cbcPhlBucket = cbcPhlBucket ? { ...cbcPhlBucket, isCorrupt: true } : null;
            cbcDtfxBucket = cbcDtfxBucket ? { ...cbcDtfxBucket, isCorrupt: true } : null;
            latestPhlLegId = null;
            activePhlStartBar = null;
            prevChartClose = null;
            chartAtr14State = undefined;
            cbcV5PhlState = createInitialV5PHLState();
            cbcV5PhlIdx = 0;
            cbcV5PhlAtrState = undefined;
            cbcV5PhlPrevClose = null;
            cbcFbPhlState = createInitialPHLState();
            cbcFbPhlIdx = 0;
            pushCbcGapResetEvent(Math.max(0, barIndex - 1), true);

            return {
                nextState: {
                    ...prevState,
                    prevTimestamp,
                    prevChartClose: null,
                    chartAtr14State: undefined,
                    eventSeq,
                    zoneSeq,
                    cbcPhlState,
                    cbcDtfxState,
                    cbcPhlBucket,
                    cbcDtfxBucket,
                    cbcActiveZones,
                    cbcLatestPhlLegId: latestPhlLegId,
                    cbcActivePhlStartBar: activePhlStartBar,
                    cbcV5PhlState,
                    cbcV5PhlIdx,
                    cbcV5PhlAtrState,
                    cbcV5PhlPrevClose,
                    cbcFbPhlState,
                    cbcFbPhlIdx,
                    cbcFbNextLegSeq
                },
                telemetry: {
                    barIndex,
                    timestamp: t,
                    trend: 0,
                    phlLegId: latestPhlLegId,
                    pivotOps,
                    trendFillRange: null,
                    zoneOps,
                    v4ZoneOps,
                    v4FibExtendBar: null
                },
                events: teacherEvents
            };
        }

        const discFlag = isDiscontinuity || missingBaseBar;
        if (discFlag) {
            cbcActiveZones = [];
            prevChartClose = null;
            chartAtr14State = undefined;
            cbcPhlState = createInitialStrictCbcPhlStandaloneState(cbcPhlState.zoneSeq);
            cbcDtfxState = createInitialStrictCbcDtfxStandaloneState(cbcDtfxState.dtfxZoneSeq);
            cbcPhlBucket = null;
            cbcDtfxBucket = null;
            latestPhlLegId = null;
            activePhlStartBar = null;
            cbcV5PhlState = createInitialV5PHLState();
            cbcV5PhlIdx = 0;
            cbcV5PhlAtrState = undefined;
            cbcV5PhlPrevClose = null;
            cbcFbPhlState = createInitialPHLState();
            cbcFbPhlIdx = 0;
            pushCbcGapResetEvent(Math.max(0, barIndex - 1), false);
        }

        const atrRes = updateWilderATR(h, l, prevChartClose, 14, chartAtr14State, resetRequested);
        chartAtr14State = atrRes.nextState;
        prevChartClose = c;
        prevTimestamp = t;
        const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

        // Check incomplete forming HTF buckets on non-discontinuity bar jumps
        if (phlIsHTF && cbcPhlBucket !== null && TimeframeResampler.getBucketStart(t, phlTfMs!) !== cbcPhlBucket.bucketStart) {
            const lastBar = cbcPhlBucket.lastChartBar;
            cbcPhlState = createInitialStrictCbcPhlStandaloneState(cbcPhlState.zoneSeq);
            cbcPhlBucket = null;
            latestPhlLegId = null;
            activePhlStartBar = null;
            resetStrictCbcDtfxLegScope(cbcDtfxState);
            pushCbcGapResetEvent(Math.max(0, lastBar), false);
        }
        if (dtfxIsHTF && cbcDtfxBucket !== null && TimeframeResampler.getBucketStart(t, dtfxTfMs) !== cbcDtfxBucket.bucketStart) {
            const lastBar = cbcDtfxBucket.lastChartBar;
            cbcActiveZones = [];
            cbcDtfxState = createInitialStrictCbcDtfxStandaloneState(cbcDtfxState.dtfxZoneSeq);
            cbcDtfxBucket = null;
            pushCbcGapResetEvent(Math.max(0, lastBar), false);
        }

        // ---------------------------------------------------------------------
        // Step 1: Update PHL Leg Context FIRST (Decision 3C precedence)
        // ---------------------------------------------------------------------
        let phlBoundaryTriggered = false;
        if (isBounded) {
            if (config.v5PhlPivotEngine === 'StrictCBC (PB)' || config.largeCandleSplit !== 'Off') {
                const runPhlSubs = (
                    bTime: number, bOpen: number, bHigh: number, bLow: number, bClose: number,
                    peakBar: number, troughBar: number, peakTime: number, troughTime: number
                ) => {
                    const subs = splitLarge5mCandleInto3Synth({
                        time: bTime,
                        open: bOpen,
                        high: bHigh,
                        low: bLow,
                        close: bClose,
                        peakChartBar: peakBar,
                        troughChartBar: troughBar,
                        peakChartTime: peakTime,
                        troughChartTime: troughTime,
                        splitMode: config.largeCandleSplit
                    });
                    for (const sub of subs) {
                        const res = stepStrictCbcPhlSubBar({
                            st: cbcPhlState,
                            sub,
                            chartBarIdx: barIndex,
                            chartTimeMs: t,
                            chartClose: c,
                            zoneTfLabel: phlZoneLabel,
                            useValidPullbacks: true,
                            symbol: config.symbol
                        });
                        if (res.phlTerminated || res.phlCreatedInfo) {
                            phlBoundaryTriggered = true;
                        }
                    }
                    latestPhlLegId = cbcPhlState.activePhl ? cbcPhlState.activePhl.zoneId : null;
                    activePhlStartBar = cbcPhlState.activePhl ? cbcPhlState.activePhl.startBar : null;
                };

                if (!phlIsHTF) {
                    runPhlSubs(t, o, h, l, c, barIndex, barIndex, t, t);
                } else {
                    const bStart = TimeframeResampler.getBucketStart(t, phlTfMs!);
                    if (cbcPhlBucket === null) {
                        if (t === bStart) {
                            cbcPhlBucket = {
                                bucketStart: bStart, open: o, high: h, low: l, close: c, volume: v,
                                firstChartBar: barIndex, lastChartBar: barIndex,
                                peakChartBar: barIndex, troughChartBar: barIndex,
                                peakChartTime: t, troughChartTime: t,
                                barCount: 1, isCorrupt: false
                            };
                        }
                    } else {
                        const newH = h > cbcPhlBucket.high;
                        const newL = l < cbcPhlBucket.low;
                        cbcPhlBucket = {
                            bucketStart: cbcPhlBucket.bucketStart,
                            open: cbcPhlBucket.open,
                            high: newH ? h : cbcPhlBucket.high,
                            low: newL ? l : cbcPhlBucket.low,
                            close: c,
                            volume: cbcPhlBucket.volume + v,
                            firstChartBar: cbcPhlBucket.firstChartBar,
                            lastChartBar: barIndex,
                            peakChartBar: newH ? barIndex : cbcPhlBucket.peakChartBar,
                            troughChartBar: newL ? barIndex : cbcPhlBucket.troughChartBar,
                            peakChartTime: newH ? t : cbcPhlBucket.peakChartTime,
                            troughChartTime: newL ? t : cbcPhlBucket.troughChartTime,
                            barCount: cbcPhlBucket.barCount + 1,
                            isCorrupt: cbcPhlBucket.isCorrupt
                        };
                    }
                    if (cbcPhlBucket !== null && cbcPhlBucket.barCount === phlExpectedPerBucket && t === bStart + phlTfMs! - baseMs) {
                        const done = cbcPhlBucket;
                        cbcPhlBucket = null;
                        runPhlSubs(done.bucketStart, done.open, done.high, done.low, done.close, done.peakChartBar, done.troughChartBar, done.peakChartTime, done.troughChartTime);
                    }
                }
            } else {
                // Strength=8 PHL coupled with LargeCandleSplit !== 'Off' on DTFX
                const canUseV5Phl = baseMs === 60_000 && (phlTfMs === 60_000 || phlTfMs === 180_000 || phlTfMs === 300_000);
                if (canUseV5Phl) {
                    const v5AtrRes = updateWilderATR(h, l, cbcV5PhlPrevClose, 14, cbcV5PhlAtrState, discFlag || cbcV5PhlIdx === 0);
                    cbcV5PhlAtrState = v5AtrRes.nextState;
                    cbcV5PhlPrevClose = c;
                    const v5AtrVal = v5AtrRes.isValid && v5AtrRes.atrValue > 0 ? v5AtrRes.atrValue : null;
                    const phlCfg = createDefaultPHLV4Config('CHART', '1m', 60_000, phlZoneLabel, {
                        pivotStrength: config.v5PhlPivotStrength,
                        useValidPullbacks: true,
                        extraValidPullbacks: false
                    });
                    const phlStep = stepPHLV5({ time: t, open: o, high: h, low: l, close: c, volume: v, isSynthetic: false }, cbcV5PhlIdx, cbcV5PhlState, phlCfg, discFlag, v5AtrVal);
                    cbcV5PhlState = phlStep.nextState;
                    cbcV5PhlIdx++;
                    phlBoundaryTriggered = phlStep.legContext.phlLegBoundaryTriggered;
                    latestPhlLegId = phlStep.legContext.currentPhlLegId;
                    if (phlBoundaryTriggered) {
                        activePhlStartBar = latestPhlLegId !== null ? barIndex : null;
                    }
                } else {
                    const fbPhlCfg = DTFXStrictCBCIndicator.createFallbackChartPhlConfig(baseMs, config.v5PhlPivotStrength);
                    const fbStep = stepPHL({ time: t, open: o, high: h, low: l, close: c, volume: v }, cbcFbPhlIdx, cbcFbPhlState, fbPhlCfg, discFlag, atrVal, null);
                    cbcFbPhlState = fbStep.nextState;
                    cbcFbPhlIdx++;
                    for (const phlEv of fbStep.events) {
                        const evType = phlEv.eventType as string;
                        const isBreakOnly = evType === 'PHL_PL_BROKEN' || evType === 'PHL_PH_BROKEN';
                        const isNewLeg = evType === 'PHL_BOS_BULL' || evType === 'PHL_MSS_BULL' ||
                            evType === 'PHL_BOS_BEAR' || evType === 'PHL_MSS_BEAR';
                        if (isBreakOnly || isNewLeg) {
                            phlBoundaryTriggered = true;
                            if (isNewLeg) {
                                latestPhlLegId = `CHART_PHL_${baseMs}_LEG_${cbcFbNextLegSeq++}_${barIndex}`;
                                activePhlStartBar = barIndex;
                            } else {
                                latestPhlLegId = null;
                                activePhlStartBar = null;
                            }
                        }
                    }
                }
            }
        } else {
            latestPhlLegId = null;
            activePhlStartBar = null;
        }

        // ---------------------------------------------------------------------
        // Step 2: PHL Leg Boundary Termination BEFORE 1m Break/Mitigation
        // ---------------------------------------------------------------------
        if (config.v5ExtendUntilBroken && isBounded && phlBoundaryTriggered) {
            if (cbcActiveZones.length > 0) {
                for (const az of cbcActiveZones) {
                    zoneOps.push({
                        kind: 'LEG_ENDED',
                        zoneId: az.zoneId,
                        phlLegId: az.phlLegId,
                        dir: az.dir,
                        top: az.top,
                        bot: az.bot,
                        startBar: az.startBar,
                        barIndex,
                        endBar: Math.max(az.startBar, barIndex - 1),
                        isChoch: az.isChoch
                    });
                }
                cbcActiveZones = [];
            }
            resetStrictCbcDtfxLegScope(cbcDtfxState);
        }

        // ---------------------------------------------------------------------
        // Step 3: Evaluate 1m / Chart-Bar Breaks, Retests, Body Mitigation
        // ---------------------------------------------------------------------
        if (config.v5ExtendUntilBroken && cbcActiveZones.length > 0) {
            const surviving: DtfxStateZone[] = [];
            for (const az of cbcActiveZones) {
                const broke = az.dir === 1 ? c < az.bot : c > az.top;
                if (broke) {
                    zoneOps.push({
                        kind: 'BROKEN',
                        zoneId: az.zoneId,
                        phlLegId: az.phlLegId,
                        dir: az.dir,
                        top: az.top,
                        bot: az.bot,
                        startBar: az.startBar,
                        barIndex,
                        endBar: barIndex,
                        isChoch: az.isChoch
                    });
                    continue;
                }

                let curZone = az;
                const touched = h >= curZone.bot && l <= curZone.top;
                const outsideNow = curZone.dir === 1 ? l > curZone.top : h < curZone.bot;
                if (touched && curZone.wasOutsideSinceLastEvent && barIndex > curZone.barIndex && barIndex > curZone.lastRetestBar) {
                    curZone = { ...curZone, wasOutsideSinceLastEvent: false, lastRetestBar: barIndex };
                    zoneOps.push({
                        kind: 'RETESTED',
                        zoneId: curZone.zoneId,
                        phlLegId: curZone.phlLegId,
                        dir: curZone.dir,
                        top: curZone.top,
                        bot: curZone.bot,
                        startBar: curZone.startBar,
                        barIndex,
                        endBar: barIndex,
                        isChoch: curZone.isChoch
                    });
                } else if (!curZone.wasOutsideSinceLastEvent && outsideNow) {
                    curZone = { ...curZone, wasOutsideSinceLastEvent: true };
                }

                if (config.v5EnableBodyMitigation && barIndex > curZone.barIndex) {
                    const mit = evaluateV5BodyMitigation({
                        zoneDirection: curZone.dir === 1 ? 'bull' : 'bear',
                        zoneTop: curZone.top,
                        zoneBot: curZone.bot,
                        fib05: curZone.fib05,
                        open: o,
                        close: c
                    });
                    if (mit.mitigated) {
                        zoneOps.push({
                            kind: 'MITIGATED',
                            zoneId: curZone.zoneId,
                            phlLegId: curZone.phlLegId,
                            dir: curZone.dir,
                            top: curZone.top,
                            bot: curZone.bot,
                            startBar: curZone.startBar,
                            barIndex,
                            endBar: barIndex,
                            isChoch: curZone.isChoch
                        });
                        continue;
                    }
                }

                surviving.push(curZone);
            }
            cbcActiveZones = surviving;
        }

        // ---------------------------------------------------------------------
        // Step 4: Step StrictCBC DTFX Sub-Bars (Native or Completed HTF Bucket)
        // ---------------------------------------------------------------------
        let trendFillRange: { readonly startBar: number; readonly endBar: number; readonly trend: 1 | -1 | 0 } | null = null;

        const runDtfxSubs = (
            bTime: number, bOpen: number, bHigh: number, bLow: number, bClose: number,
            peakBar: number, troughBar: number, peakTime: number, troughTime: number,
            fillStart: number, fillEnd: number
        ) => {
            const subs = splitLarge5mCandleInto3Synth({
                time: bTime,
                open: bOpen,
                high: bHigh,
                low: bLow,
                close: bClose,
                peakChartBar: peakBar,
                troughChartBar: troughBar,
                peakChartTime: peakTime,
                troughChartTime: troughTime,
                splitMode: config.largeCandleSplit
            });

            for (const sub of subs) {
                const dRes = stepStrictCbcDtfxSubBar({
                    st: cbcDtfxState,
                    sub,
                    chartBarIdx: barIndex,
                    chartTimeMs: t,
                    isBounded,
                    activePhlLegId: latestPhlLegId,
                    activePhlStartBar,
                    zoneTfLabel: dtfxZoneLabel
                });

                if (dRes.confirmedPivot) {
                    const p = dRes.confirmedPivot;
                    pivotOps.push({
                        pivotId: p.id,
                        id: p.id,
                        barIndex: p.barIndex,
                        confirmedBarIndex: p.confirmedBarIndex,
                        time: p.time,
                        price: p.price,
                        type: p.type,
                        label: p.label
                    });
                }

                if (dRes.dtfxCreated) {
                    const dc = dRes.dtfxCreated;
                    const passesFilter =
                        (config.zoneFilter !== 'Bearish Only' || dc.dir === -1) &&
                        (config.zoneFilter !== 'Bullish Only' || dc.dir === 1);

                    if (passesFilter) {
                        if (config.v5ExtendUntilBroken) {
                            zoneSeq++;
                            const stZone: DtfxStateZone = {
                                zoneId: dc.zoneId,
                                phlLegId: dc.phlLegId,
                                dir: dc.dir,
                                top: dc.top,
                                bot: dc.bot,
                                fib05: dc.fib05,
                                startBar: dc.startBar,
                                barIndex,
                                isChoch: dc.isChoch,
                                wasOutsideSinceLastEvent: dc.dir === 1 ? sub.close > dc.top : sub.close < dc.bot,
                                lastRetestBar: -1
                            };
                            cbcActiveZones.push(stZone);
                            zoneOps.push({
                                kind: 'CREATED',
                                zoneId: dc.zoneId,
                                phlLegId: dc.phlLegId,
                                dir: dc.dir,
                                top: dc.top,
                                bot: dc.bot,
                                startBar: dc.startBar,
                                barIndex,
                                endBar: barIndex,
                                isChoch: dc.isChoch
                            });
                            eventSeq++;
                            teacherEvents.push({
                                eventId: `DTFX_${eventSeq}`,
                                eventType: dc.isChoch
                                    ? (dc.dir === 1 ? 'DTFX_CHOCH_BULL' : 'DTFX_CHOCH_BEAR')
                                    : (dc.dir === 1 ? 'DTFX_BOS_BULL' : 'DTFX_BOS_BEAR'),
                                direction: dc.dir === 1 ? 'bull' : 'bear',
                                sourceBarIndex: dc.startBar,
                                sourceTimestamp: t,
                                confirmationBarIndex: barIndex,
                                confirmationTimestamp: t,
                                structuralContext: {
                                    zoneId: dc.zoneId,
                                    phlLegId: dc.phlLegId,
                                    zoneTop: dc.top,
                                    zoneBot: dc.bot,
                                    fib05: dc.fib05
                                }
                            });
                        } else {
                            v4ZoneOps.push({
                                dir: dc.dir,
                                startBar: dc.startBar,
                                barIndex,
                                top: dc.top,
                                bot: dc.bot
                            });
                        }
                    }
                }
            }

            trendFillRange = { startBar: fillStart, endBar: fillEnd, trend: cbcDtfxState.legTDir };
        };

        if (!dtfxIsHTF) {
            runDtfxSubs(t, o, h, l, c, barIndex, barIndex, t, t, barIndex, barIndex);
        } else {
            const bStart = TimeframeResampler.getBucketStart(t, dtfxTfMs);
            if (cbcDtfxBucket === null) {
                if (t === bStart) {
                    cbcDtfxBucket = {
                        bucketStart: bStart, open: o, high: h, low: l, close: c, volume: v,
                        firstChartBar: barIndex, lastChartBar: barIndex,
                        peakChartBar: barIndex, troughChartBar: barIndex,
                        peakChartTime: t, troughChartTime: t,
                        barCount: 1, isCorrupt: false
                    };
                }
            } else {
                const newH = h > cbcDtfxBucket.high;
                const newL = l < cbcDtfxBucket.low;
                cbcDtfxBucket = {
                    bucketStart: cbcDtfxBucket.bucketStart,
                    open: cbcDtfxBucket.open,
                    high: newH ? h : cbcDtfxBucket.high,
                    low: newL ? l : cbcDtfxBucket.low,
                    close: c,
                    volume: cbcDtfxBucket.volume + v,
                    firstChartBar: cbcDtfxBucket.firstChartBar,
                    lastChartBar: barIndex,
                    peakChartBar: newH ? barIndex : cbcDtfxBucket.peakChartBar,
                    troughChartBar: newL ? barIndex : cbcDtfxBucket.troughChartBar,
                    peakChartTime: newH ? t : cbcDtfxBucket.peakChartTime,
                    troughChartTime: newL ? t : cbcDtfxBucket.troughChartTime,
                    barCount: cbcDtfxBucket.barCount + 1,
                    isCorrupt: cbcDtfxBucket.isCorrupt
                };
            }

            if (cbcDtfxBucket !== null && cbcDtfxBucket.barCount === dtfxExpectedPerBucket && t === bStart + dtfxTfMs - baseMs) {
                const done = cbcDtfxBucket;
                cbcDtfxBucket = null;
                runDtfxSubs(done.bucketStart, done.open, done.high, done.low, done.close, done.peakChartBar, done.troughChartBar, done.peakChartTime, done.troughChartTime, done.firstChartBar, done.lastChartBar);
            } else {
                trendFillRange = { startBar: barIndex, endBar: barIndex, trend: cbcDtfxState.legTDir };
            }
        }

        const nextState: DTFXChartState = {
            ...prevState,
            prevTimestamp,
            prevChartClose,
            chartAtr14State,
            eventSeq,
            zoneSeq,
            cbcPhlState,
            cbcDtfxState,
            cbcPhlBucket,
            cbcDtfxBucket,
            cbcActiveZones,
            cbcLatestPhlLegId: latestPhlLegId,
            cbcActivePhlStartBar: activePhlStartBar,
            cbcV5PhlState,
            cbcV5PhlIdx,
            cbcV5PhlAtrState,
            cbcV5PhlPrevClose,
            cbcFbPhlState,
            cbcFbPhlIdx,
            cbcFbNextLegSeq
        };

        return {
            nextState,
            telemetry: {
                barIndex,
                timestamp: t,
                trend: cbcDtfxState.legTDir,
                phlLegId: latestPhlLegId,
                pivotOps,
                trendFillRange,
                zoneOps,
                v4ZoneOps,
                v4FibExtendBar: !config.v5ExtendUntilBroken ? barIndex : null
            },
            events: teacherEvents
        };
    }

    // =========================================================================
    // Engine B: Exact Frozen Strength=8 + Off Teacher Path (V4 & V5.1 Parity)
    // =========================================================================
    private stepBarStrength8Off(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: DTFXChartState,
        config: DTFXChartConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<DTFXChartState, DTFXChartTelemetry> {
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

        let prevTimestamp = prevState.prevTimestamp;
        let prevChartClose = prevState.prevChartClose;
        let chartAtr14State = prevState.chartAtr14State;
        let eventSeq = prevState.eventSeq;
        let zoneSeq = prevState.zoneSeq;

        let pivCbcState = prevState.pivCbcState;
        let pivPrevPivot = prevState.pivPrevPivot;
        let pivDir = prevState.pivDir;
        let pivTDir = prevState.pivTDir;
        let pivT = prevState.pivT;
        let pivB = prevState.pivB;
        let pivBosUpCheck = prevState.pivBosUpCheck;
        let pivBosDownCheck = prevState.pivBosDownCheck;
        let pivPrevClose = prevState.pivPrevClose;
        let pivBucket = prevState.pivBucket ? { ...prevState.pivBucket } : null;
        let pivSubIdx = prevState.pivSubIdx;
        const pivAnchors = new Map(prevState.pivHtfBarAnchors);

        let v5DtfxState = prevState.v5DtfxState;
        let v5PhlState = prevState.v5PhlState;
        let v5PhlAtrState = prevState.v5PhlAtrState;
        let v5PhlPrevClose = prevState.v5PhlPrevClose;
        let v5Idx = prevState.v5Idx;
        let v5BarOffset = prevState.v5BarOffset;
        let v5LatestPhlLegId = prevState.v5LatestPhlLegId;
        let v5ActiveZoneIds = [...prevState.v5ActiveZoneIds];

        let fbPhlState = prevState.fbPhlState;
        let fbPhlAcceptedIdx = prevState.fbPhlAcceptedIdx;
        let fbPhlPrevLegId = prevState.fbPhlPrevLegId;
        let fbPhlCurrLegId = prevState.fbPhlCurrLegId;
        let fbNextLegSeq = prevState.fbNextLegSeq;
        let fbDtfxState = prevState.fbDtfxState;
        let fbAtrState = prevState.fbAtrState;
        let fbPrevClose = prevState.fbPrevClose;

        const pivotOps: DtfxPivotOp[] = [];
        const zoneOps: DtfxZoneOp[] = [];
        const v4ZoneOps: DtfxV4ZoneOp[] = [];
        const teacherEvents: CausalTeacherEvent[] = [];
        let emittedGapResetEvent = false;
        const pushStrength8GapResetEvent = (endBarVal: number, isCorrupt = false) => {
            if (emittedGapResetEvent) return;
            emittedGapResetEvent = true;
            eventSeq++;
            teacherEvents.push({
                eventId: `DTFX_GAP_${eventSeq}`,
                eventType: 'GAP_RESET',
                direction: 'bull',
                sourceBarIndex: barIndex,
                sourceTimestamp: t,
                confirmationBarIndex: barIndex,
                confirmationTimestamp: t,
                structuralContext: { isCorrupt, zoneEndBar: endBarVal }
            });
        };
        let trendFillRange: { readonly startBar: number; readonly endBar: number; readonly trend: 1 | -1 | 0 } | null = null;

        // --- Part 1: StrictCBC Pivot & V4 Zone State Machine ---
        const badBarForV4 = !validOhlcv || (prevTimestamp !== null && t <= prevTimestamp);
        const rawGap = isDiscontinuity || (prevTimestamp !== null && t !== prevTimestamp + baseMs);

        if (!badBarForV4) {
            if (!config.isHTF) {
                const disc = isDiscontinuity || (prevTimestamp !== null && t !== prevTimestamp + baseMs);
                const sRes = stepStrictCBCWithReset({ time: t, open: o, high: h, low: l, close: c }, pivSubIdx, pivCbcState, pivPrevPivot, disc);
                pivCbcState = sRes.nextState;
                if (disc) {
                    pivPrevPivot = null;
                    pivDir = 0;
                    pivTDir = 0;
                    pivT = null;
                    pivB = null;
                    pivBosUpCheck = false;
                    pivBosDownCheck = false;
                    pivPrevClose = c;
                    pivSubIdx++;
                    pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
                } else {
                    if (sRes.confirmedPivot) {
                        const cp = sRes.confirmedPivot;
                        pivPrevPivot = cp;
                        const mappedChartBar = cp.barIndex - (pivSubIdx - barIndex);
                        const safeBar = mappedChartBar >= 0 && mappedChartBar <= barIndex ? mappedChartBar : barIndex;
                        pivotOps.push({
                            pivotId: cp.id,
                            id: cp.id,
                            barIndex: safeBar,
                            confirmedBarIndex: barIndex,
                            time: cp.time,
                            price: cp.price,
                            type: cp.type,
                            label: cp.label
                        });
                        if (cp.type === 'high') {
                            pivT = { price: cp.price, barIndex: safeBar };
                            pivBosUpCheck = true;
                            pivDir = -1;
                        } else {
                            pivB = { price: cp.price, barIndex: safeBar };
                            pivBosDownCheck = true;
                            pivDir = 1;
                        }
                    }

                    if (pivSubIdx > 0 && pivPrevClose !== null) {
                        const xUp = pivT !== null && pivPrevClose <= pivT.price && c > pivT.price;
                        const xDn = pivB !== null && pivPrevClose >= pivB.price && c < pivB.price;
                        const cUp = xUp && pivTDir <= 0;
                        const cDn = xDn && pivTDir >= 0;
                        if (cUp) pivTDir = 1;
                        if (cDn) pivTDir = -1;
                        const bUp = xUp && pivBosUpCheck && pivTDir >= 0;
                        const bDn = xDn && pivBosDownCheck && pivTDir <= 0;

                        if ((bUp || cUp) && pivT !== null) {
                            pivBosUpCheck = false;
                            if (config.zoneFilter !== 'Bearish Only') {
                                const botP = pivDir === -1 ? pivCbcState.phaseLow : (pivB !== null ? pivB.price : pivCbcState.phaseLow);
                                v4ZoneOps.push({ dir: 1, startBar: pivT.barIndex, barIndex, top: pivT.price, bot: botP });
                            }
                        }
                        if ((bDn || cDn) && pivB !== null) {
                            pivBosDownCheck = false;
                            if (config.zoneFilter !== 'Bullish Only') {
                                const topP = pivDir === 1 ? pivCbcState.phaseHigh : (pivT !== null ? pivT.price : pivCbcState.phaseHigh);
                                v4ZoneOps.push({ dir: -1, startBar: pivB.barIndex, barIndex, top: topP, bot: pivB.price });
                            }
                        }
                    }
                    pivPrevClose = c;
                    pivSubIdx++;
                }
                trendFillRange = { startBar: barIndex, endBar: barIndex, trend: pivTDir };
            } else {
                const bStart = TimeframeResampler.getBucketStart(t, tfMs);
                const flushHtfPivotBucket = (b: DtfxHtfBucket) => {
                    const isHtfDisc = b.isCorrupt || rawGap;
                    if (isHtfDisc) {
                        pivCbcState = null;
                        pivPrevPivot = null;
                        pivDir = 0;
                        pivTDir = 0;
                        pivT = null;
                        pivB = null;
                        pivBosUpCheck = false;
                        pivBosDownCheck = false;
                        pivPrevClose = null;
                        pivSubIdx = 0;
                        pivAnchors.clear();
                    }
                    pivAnchors.set(pivSubIdx, { peak: b.peakChartBar, trough: b.troughChartBar, peakTime: b.peakChartTime, troughTime: b.troughChartTime });
                    const sRes = stepStrictCBCWithReset({ time: b.bucketStart, open: b.open, high: b.high, low: b.low, close: b.close }, pivSubIdx, pivCbcState, pivPrevPivot, isHtfDisc || pivSubIdx === 0);
                    pivCbcState = sRes.nextState;

                    if (sRes.confirmedPivot) {
                        pivPrevPivot = sRes.confirmedPivot;
                        const srcAnchor = pivAnchors.get(sRes.confirmedPivot.barIndex);
                        const cBar = srcAnchor ? (sRes.confirmedPivot.type === 'high' ? srcAnchor.peak : srcAnchor.trough) : b.lastChartBar;
                        const cTime = srcAnchor ? (sRes.confirmedPivot.type === 'high' ? srcAnchor.peakTime : srcAnchor.troughTime) : t;
                        pivotOps.push({
                            pivotId: sRes.confirmedPivot.id,
                            id: sRes.confirmedPivot.id,
                            barIndex: cBar,
                            confirmedBarIndex: b.lastChartBar,
                            time: cTime,
                            price: sRes.confirmedPivot.price,
                            type: sRes.confirmedPivot.type,
                            label: sRes.confirmedPivot.label
                        });
                        if (sRes.confirmedPivot.type === 'high') {
                            pivT = { price: sRes.confirmedPivot.price, barIndex: cBar };
                            pivBosUpCheck = true;
                            pivDir = -1;
                        } else {
                            pivB = { price: sRes.confirmedPivot.price, barIndex: cBar };
                            pivBosDownCheck = true;
                            pivDir = 1;
                        }
                    }

                    if (pivSubIdx > 0 && pivPrevClose !== null) {
                        const xUp = pivT !== null && pivPrevClose <= pivT.price && b.close > pivT.price;
                        const xDn = pivB !== null && pivPrevClose >= pivB.price && b.close < pivB.price;
                        const cUp = xUp && pivTDir <= 0;
                        const cDn = xDn && pivTDir >= 0;
                        if (cUp) pivTDir = 1;
                        if (cDn) pivTDir = -1;
                        const bUp = xUp && pivBosUpCheck && pivTDir >= 0;
                        const bDn = xDn && pivBosDownCheck && pivTDir <= 0;

                        if ((bUp || cUp) && pivT !== null) {
                            pivBosUpCheck = false;
                            if (config.zoneFilter !== 'Bearish Only') {
                                const botP = pivDir === -1 ? pivCbcState.phaseLow : (pivB !== null ? pivB.price : pivCbcState.phaseLow);
                                v4ZoneOps.push({ dir: 1, startBar: pivT.barIndex, barIndex: b.lastChartBar, top: pivT.price, bot: botP });
                            }
                        }
                        if ((bDn || cDn) && pivB !== null) {
                            pivBosDownCheck = false;
                            if (config.zoneFilter !== 'Bullish Only') {
                                const topP = pivDir === 1 ? pivCbcState.phaseHigh : (pivT !== null ? pivT.price : pivCbcState.phaseHigh);
                                v4ZoneOps.push({ dir: -1, startBar: pivB.barIndex, barIndex: b.lastChartBar, top: topP, bot: pivB.price });
                            }
                        }
                    }
                    trendFillRange = { startBar: b.firstChartBar, endBar: b.lastChartBar, trend: pivTDir };
                    pivPrevClose = b.close;
                    pivSubIdx++;
                };

                if (pivBucket !== null && bStart !== pivBucket.bucketStart) {
                    const lastBar = pivBucket.lastChartBar;
                    pivCbcState = null;
                    pivPrevPivot = null;
                    pivDir = 0;
                    pivTDir = 0;
                    pivT = null;
                    pivB = null;
                    pivBosUpCheck = false;
                    pivBosDownCheck = false;
                    pivPrevClose = null;
                    pivSubIdx = 0;
                    pivAnchors.clear();
                    pivBucket = null;
                    pushStrength8GapResetEvent(Math.max(0, lastBar), false);
                }
                if (rawGap) {
                    pivCbcState = null;
                    pivPrevPivot = null;
                    pivDir = 0;
                    pivTDir = 0;
                    pivT = null;
                    pivB = null;
                    pivBosUpCheck = false;
                    pivBosDownCheck = false;
                    pivPrevClose = null;
                    pivSubIdx = 0;
                    pivAnchors.clear();
                    pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
                    pivBucket = t === bStart
                        ? {
                            bucketStart: bStart, open: o, high: h, low: l, close: c, volume: v,
                            firstChartBar: barIndex, lastChartBar: barIndex,
                            peakChartBar: barIndex, troughChartBar: barIndex,
                            peakChartTime: t, troughChartTime: t,
                            barCount: 1, isCorrupt: false
                        }
                        : null;
                } else if (pivBucket === null) {
                    if (t === bStart) {
                        pivBucket = {
                            bucketStart: bStart, open: o, high: h, low: l, close: c, volume: v,
                            firstChartBar: barIndex, lastChartBar: barIndex,
                            peakChartBar: barIndex, troughChartBar: barIndex,
                            peakChartTime: t, troughChartTime: t,
                            barCount: 1, isCorrupt: false
                        };
                    }
                } else {
                    const newH = h > pivBucket.high;
                    const newL = l < pivBucket.low;
                    pivBucket = {
                        bucketStart: pivBucket.bucketStart,
                        open: pivBucket.open,
                        high: newH ? h : pivBucket.high,
                        low: newL ? l : pivBucket.low,
                        close: c,
                        volume: pivBucket.volume + v,
                        firstChartBar: pivBucket.firstChartBar,
                        lastChartBar: barIndex,
                        peakChartBar: newH ? barIndex : pivBucket.peakChartBar,
                        troughChartBar: newL ? barIndex : pivBucket.troughChartBar,
                        peakChartTime: newH ? t : pivBucket.peakChartTime,
                        troughChartTime: newL ? t : pivBucket.troughChartTime,
                        barCount: pivBucket.barCount + 1,
                        isCorrupt: pivBucket.isCorrupt
                    };
                }

                if (pivBucket !== null && pivBucket.barCount === config.expectedBarsPerBucket && t === bStart + tfMs - baseMs) {
                    const done = pivBucket;
                    pivBucket = null;
                    flushHtfPivotBucket(done);
                } else {
                    trendFillRange = { startBar: barIndex, endBar: barIndex, trend: pivTDir };
                }
            }
        }

        // --- Part 2: V5 / V5.1 Teacher Lifecycle Evaluation (when v5ExtendUntilBroken) ---
        let outLegId: string | null = null;
        if (config.v5ExtendUntilBroken) {
            const canRunExactV5 =
                baseMs === 60_000 && (tfMs === 60_000 || tfMs === 180_000 || tfMs === 300_000);

            if (canRunExactV5) {
                const v5Valid =
                    validOhlcv && t % 60_000 === 0 && (prevTimestamp === null || t > prevTimestamp);
                if (!v5Valid) {
                    v5ActiveZoneIds = [];
                    v5DtfxState = createInitialV5DTFXStrictCBCState();
                    v5PhlState = createInitialV5PHLState();
                    v5PhlAtrState = undefined;
                    v5PhlPrevClose = null;
                    v5LatestPhlLegId = null;
                    v5Idx = 0;
                    v5BarOffset = -1;
                    pushStrength8GapResetEvent(Math.max(0, barIndex - 1), true);
                    return {
                        nextState: {
                            ...prevState,
                            prevTimestamp,
                            prevChartClose,
                            chartAtr14State,
                            eventSeq,
                            zoneSeq,
                            pivCbcState,
                            pivPrevPivot,
                            pivDir,
                            pivTDir,
                            pivT,
                            pivB,
                            pivBosUpCheck,
                            pivBosDownCheck,
                            pivPrevClose,
                            pivBucket,
                            pivSubIdx,
                            pivHtfBarAnchors: Array.from(pivAnchors.entries()),
                            v5DtfxState,
                            v5PhlState,
                            v5PhlAtrState,
                            v5PhlPrevClose,
                            v5Idx,
                            v5BarOffset,
                            v5LatestPhlLegId,
                            v5ActiveZoneIds
                        },
                        telemetry: {
                            barIndex,
                            timestamp: t,
                            trend: pivTDir,
                            phlLegId: v5LatestPhlLegId,
                            pivotOps,
                            trendFillRange,
                            zoneOps,
                            v4ZoneOps,
                            v4FibExtendBar: null
                        },
                        events: teacherEvents
                    };
                }

                const v5Disc = isDiscontinuity || (prevTimestamp !== null && t !== prevTimestamp + 60_000);
                if (v5Disc) {
                    v5PhlAtrState = undefined;
                    v5PhlPrevClose = null;
                    pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
                }
                const atrRes = updateWilderATR(h, l, v5PhlPrevClose, 14, v5PhlAtrState, v5Disc || v5Idx === 0);
                v5PhlAtrState = atrRes.nextState;
                v5PhlPrevClose = c;
                prevTimestamp = t;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const zoneTf: V5ZoneTimeframe = tfMs === 60_000 ? '1m' : tfMs === 180_000 ? '3m' : '5m';
                const phlTf: V5ZoneTimeframe | null = config.v5PhlBoundingTf === 'Off'
                    ? null
                    : config.v5PhlBoundingTf === 'Matched'
                        ? zoneTf
                        : (config.v5PhlBoundingTf === '1m' || config.v5PhlBoundingTf === '3m' || config.v5PhlBoundingTf === '5m')
                            ? config.v5PhlBoundingTf
                            : zoneTf;

                const cfg = createDefaultV5DTFXStrictCBCMultiConfigs('CHART', '1m', 60_000, [zoneTf])[0];
                const phlCfg = phlTf !== null
                    ? createDefaultPHLV4Config('CHART', '1m', 60_000, phlTf, {
                        pivotStrength: config.v5PhlPivotStrength,
                        useValidPullbacks: true,
                        extraValidPullbacks: false
                    })
                    : null;

                const v5Candle = { time: t, open: o, high: h, low: l, close: c, volume: v, isSynthetic: false as const };
                if (v5BarOffset === -1 || v5Idx === 0) {
                    v5BarOffset = barIndex - v5Idx;
                }

                let legCtx: V5PHLLegContext | undefined = undefined;
                if (phlCfg !== null) {
                    const phlStep = stepPHLV5(v5Candle, v5Idx, v5PhlState, phlCfg, v5Disc, atrVal);
                    v5PhlState = phlStep.nextState;
                    legCtx = phlStep.legContext;
                    v5LatestPhlLegId = legCtx.currentPhlLegId;
                    outLegId = v5LatestPhlLegId;
                } else {
                    v5LatestPhlLegId = null;
                    outLegId = null;
                }

                const res = stepDTFXStrictCBCV5(
                    v5Candle,
                    v5Idx,
                    v5DtfxState,
                    cfg,
                    v5Disc,
                    atrVal,
                    legCtx,
                    { enableBodyFib05Mitigation: config.v5EnableBodyMitigation }
                );
                v5DtfxState = res.nextState;
                v5Idx++;

                for (const ev of res.lifecycleEvents) {
                    const evDir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                    if (ev.eventType === 'CREATED') {
                        if ((config.zoneFilter === 'Bullish Only' && evDir === -1) ||
                            (config.zoneFilter === 'Bearish Only' && evDir === 1)) {
                            continue;
                        }
                        const srcChartBar = ev.createdSourceBarIndex + v5BarOffset;
                        zoneSeq++;
                        v5ActiveZoneIds.push(ev.zoneId);
                        zoneOps.push({
                            kind: 'CREATED',
                            zoneId: ev.zoneId,
                            phlLegId: ev.phlLegId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: srcChartBar,
                            barIndex,
                            endBar: barIndex,
                            isChoch: false
                        });
                        eventSeq++;
                        teacherEvents.push({
                            eventId: `DTFX_${eventSeq}`,
                            eventType: evDir === 1 ? 'DTFX_BOS_BULL' : 'DTFX_BOS_BEAR',
                            direction: evDir === 1 ? 'bull' : 'bear',
                            sourceBarIndex: srcChartBar,
                            sourceTimestamp: t,
                            confirmationBarIndex: barIndex,
                            confirmationTimestamp: t,
                            structuralContext: {
                                zoneId: ev.zoneId,
                                phlLegId: ev.phlLegId,
                                zoneTop: ev.zoneTop,
                                zoneBot: ev.zoneBot
                            }
                        });
                    } else if (ev.eventType === 'RETESTED') {
                        zoneOps.push({
                            kind: 'RETESTED',
                            zoneId: ev.zoneId,
                            phlLegId: ev.phlLegId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: barIndex,
                            barIndex,
                            endBar: barIndex,
                            isChoch: false
                        });
                    } else if (ev.eventType === 'BROKEN' || ev.eventType === 'MITIGATED') {
                        v5ActiveZoneIds = v5ActiveZoneIds.filter(id => id !== ev.zoneId);
                        zoneOps.push({
                            kind: ev.eventType,
                            zoneId: ev.zoneId,
                            phlLegId: ev.phlLegId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: barIndex,
                            barIndex,
                            endBar: barIndex,
                            isChoch: false
                        });
                    } else if (ev.eventType === 'GAP_RESET') {
                        v5ActiveZoneIds = v5ActiveZoneIds.filter(id => id !== ev.zoneId);
                        pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
                    } else if (ev.eventType === 'LEG_ENDED' || ev.eventType === 'EVICTED') {
                        v5ActiveZoneIds = v5ActiveZoneIds.filter(id => id !== ev.zoneId);
                        zoneOps.push({
                            kind: ev.eventType,
                            zoneId: ev.zoneId,
                            phlLegId: ev.phlLegId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: barIndex,
                            barIndex,
                            endBar: Math.max(0, barIndex - 1),
                            isChoch: false
                        });
                    }
                }
            } else {
                // Fallback V5 lifecycle path for non-1m chart timeframes or >5m HTF
                const usePhlBounding = config.v5PhlBoundingTf !== 'Off';
                const zoneTf: DTFXStrictCBCTimeframe =
                    baseMs === 60_000 ? '1m' : baseMs === 180_000 ? '3m' : '5m';
                const dtfxCfg: DTFXStrictCBCConfig = {
                    symbol: 'CHART',
                    baseTimeframe: `${Math.round(baseMs / 60_000)}m`,
                    baseIntervalMs: baseMs,
                    zoneTimeframe: zoneTf,
                    zoneIntervalMs: baseMs,
                    expectedBarsPerBucket: 1,
                    maxActiveZones: 50,
                    maxRetestsPerZone: 50,
                    emitRetests: true
                };
                const phlCfg = usePhlBounding
                    ? DTFXStrictCBCIndicator.createFallbackChartPhlConfig(baseMs, config.v5PhlPivotStrength)
                    : null;

                const isDisc = isDiscontinuity || (prevTimestamp !== null && (t <= prevTimestamp || t - prevTimestamp > baseMs));
                if (isDisc) {
                    fbAtrState = undefined;
                    fbPrevClose = null;
                    pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
                }
                const ar = updateWilderATR(h, l, fbPrevClose, 14, fbAtrState, barIndex === 0 || isDisc);
                fbAtrState = ar.nextState;
                fbPrevClose = c;
                prevTimestamp = t;

                const candleFb = { time: t, open: o, high: h, low: l, close: c, volume: v, isSynthetic: false as const };
                let phlLegBoundaryTriggered = false;
                let boundaryEventType: V5PHLLegContext['boundaryEventType'] = null;

                if (isDisc) {
                    if (usePhlBounding) {
                        fbPhlState = createInitialPHLState();
                        fbPhlAcceptedIdx = 0;
                        fbPhlPrevLegId = fbPhlCurrLegId ?? fbPhlPrevLegId;
                        fbPhlCurrLegId = null;
                        phlLegBoundaryTriggered = true;
                        boundaryEventType = 'GAP_RESET';
                    }
                } else if (phlCfg !== null) {
                    const phlStep = stepPHL(
                        candleFb,
                        fbPhlAcceptedIdx,
                        fbPhlState,
                        phlCfg,
                        false,
                        ar.isValid && ar.atrValue > 0 ? ar.atrValue : null,
                        null
                    );
                    fbPhlState = phlStep.nextState;
                    fbPhlAcceptedIdx++;
                    for (const phlEv of phlStep.events) {
                        const evType = phlEv.eventType as string;
                        const isBreakOnly = evType === 'PHL_PL_BROKEN' || evType === 'PHL_PH_BROKEN';
                        const isNewLeg = evType === 'PHL_BOS_BULL' || evType === 'PHL_MSS_BULL' ||
                            evType === 'PHL_BOS_BEAR' || evType === 'PHL_MSS_BEAR';
                        if (isBreakOnly || isNewLeg) {
                            phlLegBoundaryTriggered = true;
                            boundaryEventType = isNewLeg ? 'CREATED' : 'BROKEN';
                            fbPhlPrevLegId = fbPhlCurrLegId ?? fbPhlPrevLegId;
                            if (isNewLeg) {
                                fbPhlCurrLegId = `CHART_PHL_${baseMs}_LEG_${fbNextLegSeq++}_${barIndex}`;
                            } else {
                                fbPhlCurrLegId = null;
                            }
                        }
                    }
                }

                outLegId = usePhlBounding ? fbPhlCurrLegId : null;
                const phlLegContext: V5PHLLegContext | undefined = usePhlBounding
                    ? {
                        currentPhlLegId: fbPhlCurrLegId,
                        previousPhlLegId: fbPhlPrevLegId,
                        phlLegBoundaryTriggered,
                        boundaryEventType
                    }
                    : undefined;

                const stepRes = stepDTFXStrictCBCV5(
                    candleFb,
                    barIndex,
                    fbDtfxState,
                    dtfxCfg,
                    isDisc,
                    ar.isValid && ar.atrValue > 0 ? ar.atrValue : null,
                    phlLegContext,
                    { enableBodyFib05Mitigation: config.v5EnableBodyMitigation }
                );
                fbDtfxState = stepRes.nextState;

                for (const ev of stepRes.lifecycleEvents) {
                    const evDir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                    if (ev.eventType === 'CREATED') {
                        if ((config.zoneFilter === 'Bullish Only' && evDir === -1) ||
                            (config.zoneFilter === 'Bearish Only' && evDir === 1)) {
                            continue;
                        }
                        zoneSeq++;
                        zoneOps.push({
                            kind: 'CREATED',
                            zoneId: ev.zoneId,
                            phlLegId: ev.phlLegId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: ev.createdSourceBarIndex,
                            barIndex,
                            endBar: barIndex,
                            isChoch: false
                        });
                        eventSeq++;
                        teacherEvents.push({
                            eventId: `DTFX_${eventSeq}`,
                            eventType: evDir === 1 ? 'DTFX_BOS_BULL' : 'DTFX_BOS_BEAR',
                            direction: evDir === 1 ? 'bull' : 'bear',
                            sourceBarIndex: ev.createdSourceBarIndex,
                            sourceTimestamp: t,
                            confirmationBarIndex: barIndex,
                            confirmationTimestamp: t,
                            structuralContext: {
                                zoneId: ev.zoneId,
                                phlLegId: ev.phlLegId,
                                zoneTop: ev.zoneTop,
                                zoneBot: ev.zoneBot
                            }
                        });
                    } else if (ev.eventType === 'GAP_RESET') {
                        pushStrength8GapResetEvent(Math.max(0, barIndex - 1), false);
                    } else if (ev.eventType === 'RETESTED' || ev.eventType === 'BROKEN' || ev.eventType === 'MITIGATED' || ev.eventType === 'LEG_ENDED' || ev.eventType === 'EVICTED') {
                        zoneOps.push({
                            kind: ev.eventType,
                            zoneId: ev.zoneId,
                            phlLegId: ev.phlLegId,
                            dir: evDir,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: barIndex,
                            barIndex,
                            endBar: (ev.eventType === 'BROKEN' || ev.eventType === 'MITIGATED') ? barIndex : Math.max(0, barIndex - 1),
                            isChoch: false
                        });
                    }
                }
            }
        } else {
            prevTimestamp = t;
            outLegId = null;
        }

        const nextState: DTFXChartState = {
            ...prevState,
            prevTimestamp,
            prevChartClose,
            chartAtr14State,
            eventSeq,
            zoneSeq,
            pivCbcState,
            pivPrevPivot,
            pivDir,
            pivTDir,
            pivT,
            pivB,
            pivBosUpCheck,
            pivBosDownCheck,
            pivPrevClose,
            pivBucket,
            pivSubIdx,
            pivHtfBarAnchors: Array.from(pivAnchors.entries()),
            v5DtfxState,
            v5PhlState,
            v5PhlAtrState,
            v5PhlPrevClose,
            v5Idx,
            v5BarOffset,
            v5LatestPhlLegId,
            v5ActiveZoneIds,
            fbPhlState,
            fbPhlAcceptedIdx,
            fbPhlPrevLegId,
            fbPhlCurrLegId,
            fbNextLegSeq,
            fbDtfxState,
            fbAtrState,
            fbPrevClose
        };

        return {
            nextState,
            telemetry: {
                barIndex,
                timestamp: t,
                trend: pivTDir,
                phlLegId: outLegId,
                pivotOps,
                trendFillRange,
                zoneOps,
                v4ZoneOps,
                v4FibExtendBar: !config.v5ExtendUntilBroken ? barIndex : null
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

        this.ensureTelemetryCapacity(len);
        this.pivotTypes.fill(0, 0, len);
        this.pivotPrices.fill(0, 0, len);
        this.trends.fill(0, 0, len);

        const cfg = this.createConfig();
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
        const pivots: StrictZigZagPivot[] = [];

        const v5ActiveById = new Map<string, DTFXStrictCBCZone>();
        const v5AllZones: DTFXStrictCBCZone[] = [];
        const v4Zones: DTFXStrictCBCZone[] = [];
        const legHistory: string[] = [];
        let latestPhlLegId: string | null = null;
        let nextNumericId = 1;

        for (let i = 0; i < telemetry.length; i++) {
            const tm = telemetry[i];

            const gapEndBar = gapResetEndByBar.get(tm.barIndex);
            if (gapEndBar !== undefined) {
                legHistory.length = 0;
                latestPhlLegId = null;
                for (const az of v5ActiveById.values()) {
                    az.isBroken = false;
                    az.isGapReset = true;
                    az.gapResetBar = tm.barIndex;
                    az.rightBar = Math.max(az.leftBar, gapEndBar);
                    az.fibEndBar = az.rightBar;
                }
                v5ActiveById.clear();
            }
            if (tm.phlLegId !== null) {
                latestPhlLegId = tm.phlLegId;
                if (legHistory[legHistory.length - 1] !== tm.phlLegId) {
                    legHistory.push(tm.phlLegId);
                }
            } else if (cfg.v5PhlBoundingTf === 'Off') {
                latestPhlLegId = null;
            } else {
                // Keep legHistory intact while active leg is null between BROKEN -> CREATED
                latestPhlLegId = tm.phlLegId;
            }

            if (tm.trendFillRange) {
                const start = Math.max(0, tm.trendFillRange.startBar);
                const end = Math.min(len - 1, tm.trendFillRange.endBar);
                for (let k = start; k <= end; k++) {
                    this.trends[k] = tm.trendFillRange.trend;
                }
            } else {
                this.trends[i] = tm.trend;
            }

            for (const p of tm.pivotOps) {
                if (p.barIndex >= 0 && p.barIndex < len) {
                    this.pivotTypes[p.barIndex] = p.type === 'high' ? 1 : -1;
                    this.pivotPrices[p.barIndex] = p.price;
                }
                pivots.push({
                    id: p.pivotId,
                    type: p.type,
                    label: p.label,
                    price: p.price,
                    barIndex: p.barIndex,
                    confirmedBarIndex: p.confirmedBarIndex,
                    time: p.time
                });
            }

            if (cfg.v5ExtendUntilBroken) {
                for (const op of tm.zoneOps) {
                    if (op.kind === 'GAP_RESET_ALL') {
                        for (const az of v5ActiveById.values()) {
                            az.isBroken = false;
                            az.isGapReset = true;
                            az.gapResetBar = op.barIndex;
                            az.rightBar = Math.max(az.leftBar, op.endBar);
                            az.fibEndBar = az.rightBar;
                        }
                        v5ActiveById.clear();
                        legHistory.length = 0;
                    } else if (op.kind === 'CREATED') {
                        const z: DTFXStrictCBCZone = {
                            id: nextNumericId++,
                            direction: op.dir,
                            leftBar: op.startBar,
                            rightBar: op.barIndex,
                            createdBar: op.barIndex,
                            top: op.top,
                            bottom: op.bot,
                            fibStartBar: op.startBar,
                            fibEndBar: op.barIndex,
                            fibs: this.computeFibs(op.top, op.bot, op.dir, cfg.fibConfigs),
                            isBroken: false,
                            brokenBar: undefined,
                            retestBars: [],
                            phlLegId: op.phlLegId,
                            v5ZoneId: op.zoneId,
                            isLegEnded: false,
                            legEndedBar: undefined,
                            isMitigated: false,
                            mitigatedBar: undefined,
                            isGapReset: false
                        };
                        v5ActiveById.set(op.zoneId, z);
                        v5AllZones.push(z);
                    } else if (op.kind === 'RETESTED') {
                        const existing = v5ActiveById.get(op.zoneId);
                        if (existing) {
                            if (!existing.retestBars) existing.retestBars = [];
                            existing.retestBars.push(op.barIndex);
                        }
                    } else if (op.kind === 'BROKEN') {
                        const existing = v5ActiveById.get(op.zoneId);
                        if (existing) {
                            existing.isBroken = true;
                            existing.isLegEnded = false;
                            existing.isMitigated = false;
                            existing.brokenBar = op.barIndex;
                            existing.rightBar = op.barIndex;
                            existing.fibEndBar = op.barIndex;
                            v5ActiveById.delete(op.zoneId);
                        }
                    } else if (op.kind === 'MITIGATED') {
                        const existing = v5ActiveById.get(op.zoneId);
                        if (existing) {
                            existing.isBroken = false;
                            existing.isLegEnded = false;
                            existing.isMitigated = true;
                            existing.mitigatedBar = op.barIndex;
                            existing.rightBar = op.barIndex;
                            existing.fibEndBar = op.barIndex;
                            v5ActiveById.delete(op.zoneId);
                        }
                    } else if (op.kind === 'LEG_ENDED') {
                        const existing = v5ActiveById.get(op.zoneId);
                        if (existing) {
                            existing.isBroken = false;
                            existing.isLegEnded = true;
                            existing.isMitigated = false;
                            existing.legEndedBar = op.barIndex;
                            existing.rightBar = Math.max(existing.leftBar, op.barIndex - 1);
                            existing.fibEndBar = existing.rightBar;
                            v5ActiveById.delete(op.zoneId);
                        }
                    } else if (op.kind === 'EVICTED' || op.kind === 'GAP_RESET') {
                        const existing = v5ActiveById.get(op.zoneId);
                        if (existing) {
                            existing.isBroken = false;
                            if (op.kind === 'GAP_RESET') {
                                existing.isGapReset = true;
                                existing.gapResetBar = op.barIndex;
                                legHistory.length = 0;
                            }
                            existing.rightBar = Math.max(existing.leftBar, op.barIndex - 1);
                            existing.fibEndBar = existing.rightBar;
                            v5ActiveById.delete(op.zoneId);
                        }
                    }
                }
            } else {
                for (const vz of tm.v4ZoneOps) {
                    v4Zones.push({
                        id: nextNumericId++,
                        direction: vz.dir,
                        leftBar: vz.startBar,
                        rightBar: vz.barIndex,
                        createdBar: vz.barIndex,
                        top: vz.top,
                        bottom: vz.bot,
                        fibStartBar: vz.startBar,
                        fibEndBar: vz.barIndex,
                        fibs: this.computeFibs(vz.top, vz.bot, vz.dir, cfg.fibConfigs)
                    });
                    if (!cfg.dispAll) {
                        while (v4Zones.length > cfg.zoneDispNum) {
                            v4Zones.shift();
                        }
                    }
                    if (cfg.noOverlap && v4Zones.length > 1) {
                        const prevZ = v4Zones[v4Zones.length - 2];
                        const currZ = v4Zones[v4Zones.length - 1];
                        if (prevZ.fibEndBar > currZ.fibStartBar) {
                            const boundary = Math.max(currZ.leftBar, prevZ.rightBar);
                            prevZ.fibEndBar = boundary;
                            currZ.fibStartBar = boundary;
                        }
                    }
                }
                if (tm.v4FibExtendBar !== null && v4Zones.length > 0) {
                    v4Zones[v4Zones.length - 1].fibEndBar = tm.v4FibExtendBar;
                }
            }
        }

        if (cfg.v5ExtendUntilBroken) {
            for (const az of v5ActiveById.values()) {
                az.isBroken = false;
                az.rightBar = len - 1;
                az.fibEndBar = len - 1;
            }

            let filtered = v5AllZones;
            const usePhlFilter = cfg.v5PhlBoundingTf !== 'Off';
            if (usePhlFilter && cfg.v5PhlLegHistoryMode !== 'All Legs') {
                const allowedLegs = new Set<string>();
                if (cfg.v5PhlLegHistoryMode === 'Current Leg Only') {
                    if (latestPhlLegId !== null) allowedLegs.add(latestPhlLegId);
                } else {
                    if (latestPhlLegId !== null) {
                        allowedLegs.add(latestPhlLegId);
                        if (legHistory.length >= 2 && legHistory[legHistory.length - 1] === latestPhlLegId) {
                            allowedLegs.add(legHistory[legHistory.length - 2]);
                        } else if (legHistory.length >= 1 && legHistory[legHistory.length - 1] !== latestPhlLegId) {
                            allowedLegs.add(legHistory[legHistory.length - 1]);
                        }
                    } else {
                        for (const legId of legHistory.slice(-2)) {
                            allowedLegs.add(legId);
                        }
                    }
                }
                filtered = v5AllZones.filter(
                    z => z.phlLegId !== null && z.phlLegId !== undefined && allowedLegs.has(z.phlLegId)
                );
            }

            this.cachedZones = cfg.dispAll
                ? filtered
                : (cfg.zoneDispNum <= 0 ? [] : filtered.slice(-cfg.zoneDispNum));
        } else {
            this.cachedZones = v4Zones;
        }

        this.cachedPivots = pivots;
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

    private drawStyledHLine(
        g: Graphics,
        x1: number,
        x2: number,
        y: number,
        style: DTFXStrictCBCLineStyle,
        minX: number,
        maxX: number
    ): void {
        const startX = Math.max(Math.min(x1, x2), minX);
        const endX = Math.min(Math.max(x1, x2), maxX);
        if (endX <= startX) return;

        if (style === '___') {
            g.moveTo(startX, y).lineTo(endX, y);
            return;
        }

        const segLen = style === '- - -' ? 6 : 2;
        const gapLen = 4;
        const step = segLen + gapLen;

        for (let x = startX; x < endX; x += step) {
            const xEnd = Math.min(x + segLen, endX);
            g.moveTo(x, y).lineTo(xEnd, y);
        }
    }

    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) return;

        if (this.lastCalculatedLength !== r.dataStore.length) {
            this.calculate(r.dataStore);
        }

        const screenW = layout.chartWidth;
        const minX = -40;
        const maxX = screenW + 40;

        // --- 1. RENDER ZONES ---
        const defaultZoneAlpha = Math.max(0.05, Math.min(1, this.getParam<number>('zoneAlpha', 0.2)));
        const bullClr = parseColorAndAlpha(this.getParam<string>('bullZoneColor', '#089981'), defaultZoneAlpha);
        const bearClr = parseColorAndAlpha(this.getParam<string>('bearZoneColor', '#F23645'), defaultZoneAlpha);

        const v5Extend = this.getParam<boolean>('v5ExtendUntilBroken', true);
        const v5ShowBreaks = this.getParam<boolean>('v5ShowBreakMarkers', true);
        const v5ShowRetests = this.getParam<boolean>('v5ShowRetestDots', false);
        const v5EnableMit = this.getParam<boolean>('v5EnableBodyMitigation', true);
        const v5ShowMitMarkers = this.getParam<boolean>('v5ShowMitigationMarkers', true);
        const useGpu = Boolean((r as any).isInitialized && typeof (r as any).drawGPUZoneBoxes === 'function');

        if (useGpu && this.cachedZones.length > 0) {
            const bR = ((bullClr.color >> 16) & 0xff) / 255, bG = ((bullClr.color >> 8) & 0xff) / 255, bB = (bullClr.color & 0xff) / 255;
            const rR = ((bearClr.color >> 16) & 0xff) / 255, rG = ((bearClr.color >> 8) & 0xff) / 255, rB = (bearClr.color & 0xff) / 255;
            const gpuKey = `${this.getLastRenderKey()}:${bullClr.color}:${bearClr.color}:${defaultZoneAlpha}:${v5Extend}:${v5ShowBreaks}:${v5ShowRetests}:${v5EnableMit}:${v5ShowMitMarkers}`;
            if (this.gpuZoneKey !== gpuKey) {
                if (this.gpuZoneData.length < this.cachedZones.length * 12) {
                    this.gpuZoneData = new Float32Array(Math.max(256, this.cachedZones.length * 2) * 12);
                }
                let idx = 0;
                for (let i = 0; i < this.cachedZones.length; i++) {
                    const z = this.cachedZones[i];
                    const isBull = z.direction === 1;
                    const isBroken = v5Extend && (z.isBroken === true || z.isLegEnded === true || z.isMitigated === true || z.isGapReset === true);
                    const off = idx * 12;
                    this.gpuZoneData[off] = z.leftBar;
                    this.gpuZoneData[off + 1] = z.rightBar;
                    this.gpuZoneData[off + 2] = z.top;
                    this.gpuZoneData[off + 3] = z.bottom;
                    this.gpuZoneData[off + 4] = isBull ? bR : rR;
                    this.gpuZoneData[off + 5] = isBull ? bG : rG;
                    this.gpuZoneData[off + 6] = isBull ? bB : rB;
                    this.gpuZoneData[off + 7] = isBroken ? (isBull ? bullClr.alpha : bearClr.alpha) * 0.45 : (isBull ? bullClr.alpha : bearClr.alpha);
                    this.gpuZoneData[off + 8] = 0;
                    this.gpuZoneData[off + 9] = 0;
                    this.gpuZoneData[off + 10] = 0;
                    this.gpuZoneData[off + 11] = 0;
                    idx++;
                }
                this.gpuZoneCount = idx;
                this.gpuZoneKey = gpuKey;
            }
            (r as any).drawGPUZoneBoxes(this.id + '_DTFX_ZONES', this.gpuZoneData, this.gpuZoneCount, this.gpuZoneKey, layout);
        }

        for (const [targetDir, clr] of [[1, bullClr], [-1, bearClr]] as const) {
            if (!useGpu) {
                for (const brokenPass of [false, true] as const) {
                    g.beginPath();
                    let hasBoxes = false;
                    for (let i = 0; i < this.cachedZones.length; i++) {
                        const z = this.cachedZones[i];
                        if (z.direction !== targetDir) continue;
                        const isBroken = v5Extend && (z.isBroken === true || z.isLegEnded === true || z.isMitigated === true || z.isGapReset === true);
                        if (isBroken !== brokenPass) continue;

                        const x1 = r.getCandleCenterX(z.leftBar);
                        const x2 = r.getCandleCenterX(z.rightBar);
                        if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) continue;

                        const yTop = r.priceToY(z.top);
                        const yBot = r.priceToY(z.bottom);
                        g.rect(Math.min(x1, x2), Math.min(yTop, yBot), Math.max(1, Math.abs(x2 - x1)), Math.max(1, Math.abs(yBot - yTop)));
                        hasBoxes = true;
                    }
                    if (hasBoxes) {
                        g.fill({ color: clr.color, alpha: brokenPass ? clr.alpha * 0.45 : clr.alpha });
                    }
                }
            }

            if (v5Extend && v5ShowBreaks) {
                g.beginPath();
                let hasBreaks = false;
                for (const z of this.cachedZones) {
                    if (z.direction !== targetDir || !z.isBroken || z.brokenBar === undefined) continue;
                    const bx = r.getCandleCenterX(z.brokenBar);
                    if (bx < minX || bx > maxX) continue;
                    const by = r.priceToY(targetDir === 1 ? z.bottom : z.top);
                    g.moveTo(bx - 4, by - 4).lineTo(bx + 4, by + 4);
                    g.moveTo(bx - 4, by + 4).lineTo(bx + 4, by - 4);
                    hasBreaks = true;
                }
                if (hasBreaks) g.stroke({ color: clr.color, width: 1.5, alpha: 0.95 });
            }

            if (v5Extend && v5EnableMit && v5ShowMitMarkers) {
                g.beginPath();
                let hasMits = false;
                for (const z of this.cachedZones) {
                    if (z.direction !== targetDir || !z.isMitigated || z.mitigatedBar === undefined) continue;
                    const mx = r.getCandleCenterX(z.mitigatedBar);
                    if (mx < minX || mx > maxX) continue;
                    const my = r.priceToY((z.top + z.bottom) * 0.5);
                    g.moveTo(mx, my - 4).lineTo(mx + 4, my).lineTo(mx, my + 4).lineTo(mx - 4, my).closePath();
                    hasMits = true;
                }
                if (hasMits) g.fill({ color: clr.color, alpha: 0.95 });
            }

            if (v5Extend && v5ShowRetests) {
                g.beginPath();
                let hasRetests = false;
                for (const z of this.cachedZones) {
                    if (z.direction !== targetDir || !z.retestBars || z.retestBars.length === 0) continue;
                    for (const rb of z.retestBars) {
                        const rx = r.getCandleCenterX(rb);
                        if (rx < minX || rx > maxX) continue;
                        const rawPrice = targetDir === 1 ? r.dataStore.data[rb * 6 + 3] : r.dataStore.data[rb * 6 + 2];
                        g.circle(rx, r.priceToY(rawPrice), 3);
                        hasRetests = true;
                    }
                }
                if (hasRetests) g.fill({ color: clr.color, alpha: 0.95 });
            }
        }

        // --- 2. RENDER FIB LINES ---
        const fibLineWidth = Math.max(1, this.getParam<number>('fibLineWidth', 1));
        const fibPathsByColor = new Map<string, Array<{ x1: number; x2: number; y: number; style: DTFXStrictCBCLineStyle }>>();

        for (let i = 0; i < this.cachedZones.length; i++) {
            const z = this.cachedZones[i];
            const x1 = r.getCandleCenterX(z.fibStartBar);
            const x2 = r.getCandleCenterX(z.fibEndBar);
            if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) continue;
            if (Math.abs(x2 - x1) < 3) continue;

            for (let j = 0; j < z.fibs.length; j++) {
                const fib = z.fibs[j];
                if (!fib.enabled || !isFinite(fib.price)) continue;

                const y = r.priceToY(fib.price);
                let bucket = fibPathsByColor.get(fib.color);
                if (!bucket) {
                    bucket = [];
                    fibPathsByColor.set(fib.color, bucket);
                }
                bucket.push({ x1, x2, y, style: fib.style });
            }
        }

        for (const [colorHex, lines] of fibPathsByColor) {
            const parsed = parseColorAndAlpha(colorHex, 1.0);
            g.beginPath();
            for (let i = 0; i < lines.length; i++) {
                const ln = lines[i];
                this.drawStyledHLine(g, ln.x1, ln.x2, ln.y, ln.style, minX, maxX);
            }
            g.stroke({ color: parsed.color, width: fibLineWidth, alpha: parsed.alpha });
        }

        // --- 3. RENDER SWING POINTS ---
        const showPivots = this.getParam<boolean>('showPivots', true);
        if (showPivots && this.cachedPivots.length > 0) {
            const radius = Math.max(1.5, this.getParam<number>('pivotRadius', 3.5));
            const structClr = parseColorAndAlpha(this.getParam<string>('structureColor', '#787B86'), 1.0);

            g.beginPath();
            let hasDots = false;
            for (let i = 0; i < this.cachedPivots.length; i++) {
                const p = this.cachedPivots[i];
                const px = r.getCandleCenterX(p.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(p.price);

                g.circle(px, py, radius);
                hasDots = true;
            }
            if (hasDots) {
                g.fill({ color: structClr.color, alpha: structClr.alpha });
            }
        }
    }

    public override getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number) {
        if (idx < 0 || idx >= ds.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }

        const pType = this.pivotTypes[idx];
        const pPrice = this.pivotPrices[idx];
        const trend = this.trends[idx];

        const bullClr = parseColor(this.getParam('bullZoneColor', '#089981'));
        const bearClr = parseColor(this.getParam('bearZoneColor', '#F23645'));

        const fmt = (p: number) => {
            if (isNaN(p) || !isFinite(p) || p === 0) return '—';
            return p >= 10 ? p.toFixed(2) : p.toPrecision(5);
        };

        if (pType === 1) {
            return { label: this.name, valueStr: `Swing High: $${fmt(pPrice)}`, valueColor: bearClr };
        }
        if (pType === -1) {
            return { label: this.name, valueStr: `Swing Low: $${fmt(pPrice)}`, valueColor: bullClr };
        }
        if (trend === 1) {
            return { label: this.name, valueStr: `Bullish Structure (Zones: ${this.cachedZones.length})`, valueColor: bullClr };
        }
        if (trend === -1) {
            return { label: this.name, valueStr: `Bearish Structure (Zones: ${this.cachedZones.length})`, valueColor: bearClr };
        }
        return { label: this.name, valueStr: `Zones: ${this.cachedZones.length}`, valueColor: defaultTextClr };
    }

    public override destroy(): void {
        this.cachedPivots = [];
        this.cachedZones = [];
        this.pivotTypes = new Int8Array(0);
        this.pivotPrices = new Float64Array(0);
        this.trends = new Int8Array(0);
        super.destroy();
    }
}
