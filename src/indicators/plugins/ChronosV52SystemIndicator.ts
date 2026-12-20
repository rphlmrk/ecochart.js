import { BitmapText, Container, Graphics } from 'pixi.js';
import { parseColor, parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { StrokeEngine } from '../../renderer/StrokeEngine';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import {
    CausalTeacherIndicator,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherExportSpec,
    type CausalTeacherStepResult
} from '../CausalTeacherIndicator';
import type { ATRPeriodState, BollingerBandState, ML1Candle, RollingRangePeriodState, VAMState } from '../mlr1/ML1FeatureTypes';
import { updateWilderATR } from '../mlr1/volatility/ATR';
import { updateRollingRange } from '../mlr1/volatility/RollingRange';
import { updateBollingerBands } from '../mlr1/volatility/BollingerBands';
import { stepVolatilityAdjustedMean } from '../mlr1/trend/VolatilityAdjustedMean';
import {
    classifyV5PHLDiscontinuity,
    createDefaultPHLV4Config,
    createInitialV5PHLState,
    stepPHLV5,
    type PHLV4Config,
    type V5PHLLifecycleEvent,
    type V5PHLState
} from '../mlr1/teachers/ProtectedHighsLowsTeacher';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5,
    type DTFXStrictCBCConfig,
    type V5DTFXStrictCBCState
} from '../mlr1/teachers/DTFXStrictCBCTeacher';
import {
    cloneStrictCbcPhlState,
    createInitialStrictCbcPhlState,
    splitLarge5mCandleInto3Synth,
    stepStrictCbcSingleSubBar,
    type ChronosLargeCandleSplitMode,
    type StrictCbcPhlEngineState
} from '../mlr1/teachers/StrictCBCCore';
import {
    clonePbTracker,
    cloneSwingState,
    closeActiveTradesAsGapReset,
    computeChronosRiskSizing,
    computeChronosTradeSummary,
    createEmptyTradeSummary,
    createInitialPbTracker,
    createInitialSwingState,
    evaluateCausalAntiPatterns,
    finalizeActivePbZone,
    formatSwingTag,
    getUtcSessionTag,
    openTradeFromPendingSignal,
    stepActiveTradesBar,
    stepPullbackBar,
    stepSwingState,
    type ChronosActiveTrade,
    type ChronosAntiPatternFlag,
    type ChronosDtfxZoneRecord,
    type ChronosFlipBlockedReason,
    type ChronosFlipEvent,
    type ChronosHistoryTrade,
    type ChronosPbMode,
    type ChronosPendingTradeSignal,
    type ChronosPhlPivotEngine,
    type ChronosPhlZoneRecord,
    type ChronosProtectedTrailSegment,
    type ChronosPullbackZone,
    type ChronosRiskSnapshot,
    type ChronosSessionTag,
    type ChronosSwingState,
    type ChronosTradeSummary,
    type ChronosZoneStatus,
    type PullbackTrackerState
} from './chronosV52Helpers';
import { evaluateV5BodyMitigation } from '../mlr1/pipeline/V5OutcomeContracts';

export interface ChronosPhlBreakLabel {
    readonly barIndex: number;
    readonly sourceBarIndex: number;
    readonly price: number;
    readonly dir: 1 | -1;
    readonly breakType: 'BOS' | 'MSS';
    readonly swingCount: number;
    readonly isExhaustion: boolean;
}

interface MutablePhlZone {
    zoneId: string;
    direction: 1 | -1;
    top: number;
    bot: number;
    startBar: number;
    endBar: number;
    status: ChronosZoneStatus;
    retestBars: number[];
}

interface MutableDtfxZone {
    zoneId: string;
    phlLegId: string | null;
    direction: 1 | -1;
    top: number;
    bot: number;
    fib05: number;
    isChoch: boolean;
    startBar: number;
    endBar: number;
    status: 'ACTIVE' | 'BROKEN' | 'MITIGATED' | 'LEG_ENDED' | 'GAP_RESET';
    retestBars: number[];
}

interface MutableProtectedTrailSegment {
    legId: string;
    dir: 1 | -1;
    price: number;
    startBar: number;
    endBar: number;
    status: ChronosZoneStatus;
}

export interface ChronosV52Config {
    readonly symbol: string;
    readonly baseIntervalMs: number;
    readonly baseTfLabel: string;
    readonly phlPivotEngine: ChronosPhlPivotEngine;
    readonly largeCandleSplit: ChronosLargeCandleSplitMode;
    readonly pbOvershootTrigger: string;
    readonly accountBalance: number;
    readonly riskPct: number;
    readonly slAtrMult: number;
    readonly tpRMult: number;
    readonly onlyFirstFlipPerZone: boolean;
    readonly onlyMssS1: boolean;
    readonly weekdayOnly: boolean;
    readonly allowOverlappingTrades: boolean;
    readonly censorOnPhlLegEnd: boolean;
    readonly blockExhaustionTrades: boolean;
    readonly skipMssUntilBos: boolean;
    readonly phlCfg: PHLV4Config;
    readonly dtfxCfg: DTFXStrictCBCConfig;
}

export interface ChronosV52BarTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly direction: 1 | -1 | 0;
    readonly swingCount: number;
    readonly antiPatternCount: number;
    readonly atr14: number | null;
    readonly sessionTag: ChronosSessionTag;
    readonly pbMode: ChronosPbMode | 'NONE';
    readonly activeTradesCount: number;
    readonly flipsOnBarCount: number;
    readonly blockedFlipsOnBarCount: number;
}

export interface StepEngineContext {
    phlState: V5PHLState;
    dtfxState: V5DTFXStrictCBCState;
    pbState: PullbackTrackerState;
    swingState: ChronosSwingState;
    atrState: ATRPeriodState | undefined;
    vamState: VAMState | undefined;
    rangeState: RollingRangePeriodState | undefined;
    bbState: BollingerBandState | undefined;
    prevClose: number | null;
    prevTime: number;
    teacherBarIdx: number;
    runStartBar: number;
    activePhlMap: Map<string, MutablePhlZone>;
    phlZones: MutablePhlZone[];
    activeProtTrailMap: Map<string, MutableProtectedTrailSegment>;
    protectedTrailSegments: MutableProtectedTrailSegment[];
    activeDtfxMap: Map<string, MutableDtfxZone>;
    dtfxZones: MutableDtfxZone[];
    pullbackZones: ChronosPullbackZone[];
    phlBreakLabels: ChronosPhlBreakLabel[];
    phlFlipCounts: Map<string, number>;
    allFlips: ChronosFlipEvent[];
    recentHighs: number[];
    recentLows: number[];
    pbBars: Map<number, { readonly high: number; readonly low: number; readonly close: number }>;
    latestAtr14: number | null;
    latestAtrValid: boolean;
    latestAdx14: number;
    latestAdxValid: boolean;
    latestRangePos: number;
    latestRangeValid: boolean;
    latestBbWidth: number;
    latestBbValid: boolean;
    latestSessionTag: ChronosSessionTag;
    pendingTradeSignals: ChronosPendingTradeSignal[];
    activeTrades: ChronosActiveTrade[];
    historyTrades: ChronosHistoryTrade[];
    tradeSeq: number;
    eventSeq: number;
    strictCbcPhl: StrictCbcPhlEngineState;
}

export class ChronosV52SystemIndicator extends CausalTeacherIndicator<
    ChronosV52Config,
    StepEngineContext,
    ChronosV52BarTelemetry
> {
    public isSupportedTimeframe = true;

    public phlZones: ChronosPhlZoneRecord[] = [];
    public protectedTrailSegments: readonly ChronosProtectedTrailSegment[] = [];
    public dtfxZones: ChronosDtfxZoneRecord[] = [];
    public pullbackZones: ChronosPullbackZone[] = [];
    public phlBreakLabels: ChronosPhlBreakLabel[] = [];
    public allFlips: ChronosFlipEvent[] = [];
    public flips: ChronosFlipEvent[] = [];
    public activeTrades: readonly ChronosActiveTrade[] = [];
    public historyTrades: readonly ChronosHistoryTrade[] = [];
    public tradeSummary: ChronosTradeSummary = createEmptyTradeSummary();
    public latestRisk: ChronosRiskSnapshot | null = null;
    public latestSessionTag: ChronosSessionTag = 'ASIA';
    public latestAntiPatternFlags: readonly ChronosAntiPatternFlag[] = [];
    public latestAtr14: number | null = null;

    public barDirections = new Int8Array(20000);
    public barSwingCounts = new Uint8Array(20000);
    public barAntiPatternCounts = new Uint8Array(20000);

    private runtimeChartTfMs: number | null = null;
    private lastSyncedLength = -1;
    private lastSyncedRev = -1;

    // GPU instanced buffers (all mesh IDs strictly prefixed with `${this.id}_`)
    private gpuPhlData = new Float32Array(0);
    private gpuPhlCount = 0;
    private gpuPhlKey = '';

    private gpuDtfxData = new Float32Array(0);
    private gpuDtfxCount = 0;
    private gpuDtfxKey = '';

    private gpuPbData = new Float32Array(0);
    private gpuPbCount = 0;
    private gpuPbKey = '';

    private gpuTradeData = new Float32Array(0);
    private gpuTradeCount = 0;
    private gpuTradeKey = '';

    // Label pools nested under labelContainer so IndicatorManager hides all labels cleanly
    private labelContainer: Container | null = null;
    private pbLabelContainer: Container | null = null;
    private labelPool: BitmapText[] = [];
    private pbLabelPool: BitmapText[] = [];

    constructor() {
        super('CHRONOS_V52_SYSTEM', 'Chronos V5.2 System [5m]');
        this.currentSymbol = 'SOLUSDT';
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            { id: 'phlPivotEngine', name: '5m PHL Pivot Engine', type: 'select', value: 'StrictCBC (PB)', options: ['StrictCBC (PB)', 'Strength=8'] },
            { id: 'largeCandleSplit', name: 'Large 5m Candle Split (Synth3)', type: 'select', value: '0.40% (Synth3)', options: ['Off', '0.40% (Synth3)', '1.00% (Synth3)'] },
            { id: 'onlyFirstFlipPerZone', name: 'Only First Flip per PHL Zone', type: 'boolean', value: false },
            { id: 'onlyMssS1', name: 'Only Trade S1 (MSS)', type: 'boolean', value: false },
            { id: 'weekdayOnly', name: 'Weekday Trades Only (Mon-Fri UTC)', type: 'boolean', value: false },
            { id: 'blockExhaustionTrades', name: 'Block Exhaustion Trades (S5+)', type: 'boolean', value: true },
            { id: 'skipMssUntilBos', name: 'Skip S1 (MSS) Until BOS Confirms', type: 'boolean', value: false },
            { id: 'showActiveTrades', name: 'Show Active Trades', type: 'boolean', value: true },
            { id: 'showHistoryTrades', name: 'Show History Trades', type: 'boolean', value: true },
            { id: 'allowOverlappingTrades', name: 'Allow Overlapping Trades', type: 'boolean', value: false },
            { id: 'censorOnPhlLegEnd', name: 'Close Active Trades on PHL Leg End', type: 'boolean', value: false },
            { id: 'showProtectedLine', name: 'Show Protected High/Low Line', type: 'boolean', value: true },
            { id: 'showDirectionSignals', name: 'Show Directional Signal Arrows', type: 'boolean', value: true },
            { id: 'showPhlZones', name: 'Show 5m PHL Zones', type: 'boolean', value: true },
            { id: 'showDtfxZones', name: 'Show 5m DTFX Zones', type: 'boolean', value: true },
            { id: 'showPullbackZones', name: 'Show Deep/Shallow Pullback Zones', type: 'boolean', value: true },
            { id: 'showPullbackHistory', name: 'Show Pullback Zone History', type: 'boolean', value: false },
            { id: 'showFibTargets', name: 'Show -0.27 / -0.618 Target Box', type: 'boolean', value: true },
            { id: 'pbOvershootTrigger', name: 'Fib Overshoot Trigger', type: 'select', value: 'Close Only', options: ['Close Only', 'Wick (High/Low)'] },
            { id: 'showSwingCounts', name: 'Show 5m Swing Counts (S1-S6)', type: 'boolean', value: true },
            { id: 'showAntiPatternWarnings', name: 'Show Anti-Pattern Warnings', type: 'boolean', value: true },
            { id: 'accountBalance', name: 'Account Balance ($)', type: 'number', value: 10000, min: 100, max: 10000000, step: 100 },
            { id: 'riskPct', name: 'Risk % per Trade', type: 'number', value: 1.0, min: 0.1, max: 10, step: 0.1 },
            { id: 'slAtrMult', name: 'SL ATR Multiplier', type: 'number', value: 1.5, min: 0.5, max: 5, step: 0.1 },
            { id: 'tpRMult', name: 'TP R-Multiple', type: 'number', value: 2.0, min: 0.5, max: 10, step: 0.1 },
            { id: 'deepPbColor', name: 'Deep Pullback Color (0.5-0.786)', type: 'color', value: '#2962FF' },
            { id: 'shallowPbColor', name: 'Shallow Pullback Color (0.382-0.5)', type: 'color', value: '#FF9800' },
            { id: 'pbZoneAlpha', name: 'Pullback Zone Opacity', type: 'number', value: 0.14, min: 0.02, max: 0.6, step: 0.02 },
            { id: 'bullColor', name: 'Bullish Color', type: 'color', value: '#089981' },
            { id: 'bearColor', name: 'Bearish Color', type: 'color', value: '#F23645' }
        ];
    }

    public override getExportSpec(): CausalTeacherExportSpec<ChronosV52BarTelemetry> {
        return {
            exportId: 'CHRONOS_V52_SYSTEM',
            schemaVersion: '1.0.0',
            role: 'PRIMARY_SETUP',
            columns: [
                { name: 'bar_index', type: 'number', extract: t => t.barIndex },
                { name: 'timestamp', type: 'number', extract: t => t.timestamp },
                { name: 'direction', type: 'number', extract: t => t.direction },
                { name: 'swing_count', type: 'number', extract: t => t.swingCount },
                { name: 'anti_pattern_count', type: 'number', extract: t => t.antiPatternCount },
                { name: 'atr14', type: 'number', nullable: true, extract: t => t.atr14 },
                { name: 'session_tag', type: 'string', extract: t => t.sessionTag },
                { name: 'pb_mode', type: 'string', extract: t => t.pbMode },
                { name: 'active_trades_count', type: 'number', extract: t => t.activeTradesCount },
                { name: 'flips_on_bar_count', type: 'number', extract: t => t.flipsOnBarCount },
                { name: 'blocked_flips_on_bar_count', type: 'number', extract: t => t.blockedFlipsOnBarCount }
            ]
        };
    }

    protected override onParamsUpdated(): void {
        super.onParamsUpdated();
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        this.gpuPhlKey = '';
        this.gpuDtfxKey = '';
        this.gpuPbKey = '';
        this.gpuTradeKey = '';
    }

    private clearOutputs(): void {
        this.phlZones = [];
        this.protectedTrailSegments = [];
        this.dtfxZones = [];
        this.pullbackZones = [];
        this.phlBreakLabels = [];
        this.allFlips = [];
        this.flips = [];
        this.activeTrades = [];
        this.historyTrades = [];
        this.tradeSummary = createEmptyTradeSummary();
        this.latestRisk = null;
        this.latestAntiPatternFlags = [];
        this.latestAtr14 = null;
        this.gpuPhlCount = 0;
        this.gpuDtfxCount = 0;
        this.gpuPbCount = 0;
        this.gpuTradeCount = 0;
        this.gpuPhlKey = '';
        this.gpuDtfxKey = '';
        this.gpuPbKey = '';
        this.gpuTradeKey = '';
    }

    private ensureCapacity(len: number): void {
        if (len <= this.barDirections.length) return;
        const cap = Math.max(len * 2, 20000);
        this.barDirections = new Int8Array(cap);
        this.barSwingCounts = new Uint8Array(cap);
        this.barAntiPatternCounts = new Uint8Array(cap);
    }

    private hideLabels(): void {
        for (const lbl of this.labelPool) lbl.visible = false;
        for (const lbl of this.pbLabelPool) lbl.visible = false;
        if (this.pbLabelContainer) this.pbLabelContainer.visible = false;
        if (this.labelContainer) this.labelContainer.visible = false;
    }

    protected override onResetTeacher(): void {
        this.isSupportedTimeframe = true;
        this.latestSessionTag = 'ASIA';
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        this.clearOutputs();
        this.barDirections.fill(0);
        this.barSwingCounts.fill(0);
        this.barAntiPatternCounts.fill(0);
        this.hideLabels();
    }

    protected override onStateHashKey(): string {
        return `tfMs=${this.runtimeChartTfMs ?? 60_000}`;
    }

    public override createConfig(): ChronosV52Config {
        const baseIntervalMs = this.runtimeChartTfMs ?? 60_000;
        const isSupported = baseIntervalMs === 60_000 || baseIntervalMs === 300_000;
        const baseTfLabel = baseIntervalMs === 300_000
            ? '5m'
            : baseIntervalMs === 60_000
                ? '1m'
                : `${Math.max(1, Math.round(baseIntervalMs / 60_000))}m`;
        const cfgIntervalMs = isSupported ? baseIntervalMs : 60_000;
        const cfgTfLabel = isSupported ? baseTfLabel : '1m';
        const sym = (typeof this.currentSymbol === 'string' && this.currentSymbol.trim().length > 0)
            ? this.currentSymbol.trim()
            : 'SOLUSDT';

        return {
            symbol: sym,
            baseIntervalMs,
            baseTfLabel,
            phlPivotEngine: this.getParam<ChronosPhlPivotEngine>('phlPivotEngine', 'StrictCBC (PB)'),
            largeCandleSplit: this.getParam<ChronosLargeCandleSplitMode>('largeCandleSplit', '0.40% (Synth3)'),
            pbOvershootTrigger: this.getParam<string>('pbOvershootTrigger', 'Close Only'),
            accountBalance: this.getParam<number>('accountBalance', 10000),
            riskPct: this.getParam<number>('riskPct', 1.0),
            slAtrMult: this.getParam<number>('slAtrMult', 1.5),
            tpRMult: this.getParam<number>('tpRMult', 2.0),
            onlyFirstFlipPerZone: this.getParam<boolean>('onlyFirstFlipPerZone', false),
            onlyMssS1: this.getParam<boolean>('onlyMssS1', false),
            weekdayOnly: this.getParam<boolean>('weekdayOnly', false),
            allowOverlappingTrades: this.getParam<boolean>('allowOverlappingTrades', false),
            censorOnPhlLegEnd: this.getParam<boolean>('censorOnPhlLegEnd', false),
            blockExhaustionTrades: this.getParam<boolean>('blockExhaustionTrades', true),
            skipMssUntilBos: this.getParam<boolean>('skipMssUntilBos', false),
            phlCfg: createDefaultPHLV4Config(sym, cfgTfLabel, cfgIntervalMs, '5m'),
            dtfxCfg: createDefaultV5DTFXStrictCBCMultiConfigs(sym, cfgTfLabel, cfgIntervalMs, ['5m'])[0]
        };
    }

    public override createInitialTeacherState(_config: ChronosV52Config): StepEngineContext {
        return ChronosV52SystemIndicator.createInitialContext();
    }

    protected override cloneTeacherState(state: StepEngineContext): StepEngineContext {
        return ChronosV52SystemIndicator.cloneContext(state);
    }

    protected override mapTelemetryToBarValue(telemetry: ChronosV52BarTelemetry): number {
        return telemetry.direction;
    }

    private static createInitialContext(): StepEngineContext {
        return {
            phlState: createInitialV5PHLState(),
            dtfxState: createInitialV5DTFXStrictCBCState(),
            pbState: createInitialPbTracker(),
            swingState: createInitialSwingState(),
            atrState: undefined,
            vamState: undefined,
            rangeState: undefined,
            bbState: undefined,
            prevClose: null,
            prevTime: -1,
            teacherBarIdx: 0,
            runStartBar: 0,
            activePhlMap: new Map(),
            phlZones: [],
            activeProtTrailMap: new Map(),
            protectedTrailSegments: [],
            activeDtfxMap: new Map(),
            dtfxZones: [],
            pullbackZones: [],
            phlBreakLabels: [],
            phlFlipCounts: new Map(),
            allFlips: [],
            recentHighs: [],
            recentLows: [],
            pbBars: new Map(),
            latestAtr14: null,
            latestAtrValid: false,
            latestAdx14: 0,
            latestAdxValid: false,
            latestRangePos: 0.5,
            latestRangeValid: false,
            latestBbWidth: 0,
            latestBbValid: false,
            latestSessionTag: 'ASIA',
            pendingTradeSignals: [],
            activeTrades: [],
            historyTrades: [],
            tradeSeq: 0,
            eventSeq: 0,
            strictCbcPhl: createInitialStrictCbcPhlState()
        };
    }

    private static cloneContext(src: StepEngineContext): StepEngineContext {
        const activePhlMap = new Map<string, MutablePhlZone>();
        const phlCloneMap = new Map<MutablePhlZone, MutablePhlZone>();
        for (const [k, v] of src.activePhlMap.entries()) {
            const c: MutablePhlZone = { ...v, retestBars: [...v.retestBars] };
            activePhlMap.set(k, c);
            phlCloneMap.set(v, c);
        }
        const phlZones = src.phlZones.map(z => phlCloneMap.get(z) ?? { ...z, retestBars: [...z.retestBars] });

        const activeProtTrailMap = new Map<string, MutableProtectedTrailSegment>();
        const protCloneMap = new Map<MutableProtectedTrailSegment, MutableProtectedTrailSegment>();
        for (const [k, v] of src.activeProtTrailMap.entries()) {
            const c: MutableProtectedTrailSegment = { ...v };
            activeProtTrailMap.set(k, c);
            protCloneMap.set(v, c);
        }
        const protectedTrailSegments = src.protectedTrailSegments.map(seg => protCloneMap.get(seg) ?? { ...seg });

        const activeDtfxMap = new Map<string, MutableDtfxZone>();
        const dtfxCloneMap = new Map<MutableDtfxZone, MutableDtfxZone>();
        for (const [k, v] of src.activeDtfxMap.entries()) {
            const c: MutableDtfxZone = { ...v, retestBars: [...v.retestBars] };
            activeDtfxMap.set(k, c);
            dtfxCloneMap.set(v, c);
        }
        const dtfxZones = src.dtfxZones.map(z => dtfxCloneMap.get(z) ?? { ...z, retestBars: [...z.retestBars] });

        return {
            phlState: src.phlState,
            dtfxState: src.dtfxState,
            pbState: clonePbTracker(src.pbState),
            swingState: cloneSwingState(src.swingState),
            atrState: src.atrState,
            vamState: src.vamState,
            rangeState: src.rangeState,
            bbState: src.bbState,
            prevClose: src.prevClose,
            prevTime: src.prevTime,
            teacherBarIdx: src.teacherBarIdx,
            runStartBar: src.runStartBar,
            activePhlMap,
            phlZones,
            activeProtTrailMap,
            protectedTrailSegments,
            activeDtfxMap,
            dtfxZones,
            pullbackZones: src.pullbackZones.map(p => ({ ...p, retestBars: [...p.retestBars] })),
            phlBreakLabels: [...src.phlBreakLabels],
            phlFlipCounts: new Map(src.phlFlipCounts),
            allFlips: [...src.allFlips],
            recentHighs: [...src.recentHighs],
            recentLows: [...src.recentLows],
            pbBars: new Map(src.pbBars),
            latestAtr14: src.latestAtr14,
            latestAtrValid: src.latestAtrValid,
            latestAdx14: src.latestAdx14,
            latestAdxValid: src.latestAdxValid,
            latestRangePos: src.latestRangePos,
            latestRangeValid: src.latestRangeValid,
            latestBbWidth: src.latestBbWidth,
            latestBbValid: src.latestBbValid,
            latestSessionTag: src.latestSessionTag,
            pendingTradeSignals: [...src.pendingTradeSignals],
            activeTrades: [...src.activeTrades],
            historyTrades: [...src.historyTrades],
            tradeSeq: src.tradeSeq,
            eventSeq: src.eventSeq,
            strictCbcPhl: cloneStrictCbcPhlState(src.strictCbcPhl)
        };
    }

    private static prunePbBars(ctx: StepEngineContext, currentBar: number): void {
        if (ctx.pbBars.size <= 320) return;
        const keepCandidates: number[] = [currentBar - 64];
        if (ctx.pbState.priorBullProt) keepCandidates.push(ctx.pbState.priorBullProt.barIndex);
        if (ctx.pbState.priorBearProt) keepCandidates.push(ctx.pbState.priorBearProt.barIndex);
        if (ctx.pbState.active) keepCandidates.push(ctx.pbState.active.anchorBar);
        const minKeep = Math.min(...keepCandidates) - 8;
        for (const barKey of ctx.pbBars.keys()) {
            if (barKey < minKeep) {
                ctx.pbBars.delete(barKey);
            }
        }
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: StepEngineContext,
        config: ChronosV52Config,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<StepEngineContext, ChronosV52BarTelemetry> {
        const ctx = ChronosV52SystemIndicator.cloneContext(prevState);
        const chartTfMs = config.baseIntervalMs;
        const t = candle.time;
        const o = candle.open;
        const h = candle.high;
        const l = candle.low;
        const c = candle.close;
        const v = candle.volume;
        const i = barIndex;

        // Only 1m and 5m charts supported; clean no-op on 3m or >= 15m
        if (chartTfMs !== 60_000 && chartTfMs !== 300_000) {
            ctx.prevTime = t;
            ctx.prevClose = c;
            return {
                nextState: ctx,
                telemetry: {
                    barIndex: i,
                    timestamp: t,
                    direction: 0,
                    swingCount: 0,
                    antiPatternCount: 0,
                    atr14: null,
                    sessionTag: getUtcSessionTag(t),
                    pbMode: 'NONE',
                    activeTradesCount: 0,
                    flipsOnBarCount: 0,
                    blockedFlipsOnBarCount: 0
                },
                events: []
            };
        }

        const validOhlcv =
            Number.isSafeInteger(t) && t > 0 && t % chartTfMs === 0 &&
            Number.isFinite(o) && o > 0 &&
            Number.isFinite(h) && h > 0 &&
            Number.isFinite(l) && l > 0 &&
            Number.isFinite(c) && c > 0 &&
            Number.isFinite(v) && v >= 0 &&
            h >= l && h >= Math.max(o, c) && l <= Math.min(o, c);

        if (!validOhlcv || (ctx.prevTime !== -1 && t <= ctx.prevTime)) {
            const endIdx = Math.max(0, i - 1);
            if (ctx.activeTrades.length > 0) {
                const closedOnGap = closeActiveTradesAsGapReset({
                    activeTrades: ctx.activeTrades,
                    exitBarIndex: endIdx,
                    exitTimestamp: ctx.prevTime > 0 ? ctx.prevTime : t,
                    exitPrice: ctx.prevClose
                });
                ctx.historyTrades.push(...closedOnGap);
                ctx.activeTrades = [];
            }
            ctx.pendingTradeSignals = [];
            for (const az of ctx.activePhlMap.values()) {
                az.status = 'GAP_RESET';
                az.endBar = Math.max(az.startBar, endIdx);
            }
            ctx.activePhlMap.clear();
            for (const seg of ctx.activeProtTrailMap.values()) {
                seg.status = 'GAP_RESET';
                seg.endBar = Math.max(seg.startBar, endIdx);
            }
            ctx.activeProtTrailMap.clear();
            for (const dz of ctx.activeDtfxMap.values()) {
                dz.status = 'GAP_RESET';
                dz.endBar = Math.max(dz.startBar, endIdx);
            }
            ctx.activeDtfxMap.clear();
            finalizeActivePbZone(ctx.pbState, endIdx, 'GAP_RESET', ctx.pullbackZones);
            ctx.pbState = createInitialPbTracker();
            ctx.swingState = createInitialSwingState();
            ctx.phlFlipCounts.clear();
            ctx.phlState = createInitialV5PHLState();
            ctx.dtfxState = createInitialV5DTFXStrictCBCState();
            ctx.strictCbcPhl = createInitialStrictCbcPhlState();
            ctx.atrState = undefined;
            ctx.vamState = undefined;
            ctx.rangeState = undefined;
            ctx.bbState = undefined;
            ctx.prevClose = null;
            ctx.prevTime = -1;
            ctx.teacherBarIdx = 0;
            ctx.runStartBar = i + 1;
            ctx.recentHighs = [];
            ctx.recentLows = [];
            ctx.pbBars.clear();
            return {
                nextState: ctx,
                telemetry: {
                    barIndex: i,
                    timestamp: t,
                    direction: 0,
                    swingCount: 0,
                    antiPatternCount: 0,
                    atr14: null,
                    sessionTag: getUtcSessionTag(t),
                    pbMode: 'NONE',
                    activeTradesCount: 0,
                    flipsOnBarCount: 0,
                    blockedFlipsOnBarCount: 0
                },
                events: []
            };
        }

        const mlCandle: ML1Candle = {
            time: t,
            open: o,
            high: h,
            low: l,
            close: c,
            volume: v,
            isSynthetic: false
        };

        const prevCloseBeforeBar = ctx.prevClose;
        const prevTimeBeforeBar = ctx.prevTime;
        const hasTimeGap = ctx.prevTime !== -1 && t !== ctx.prevTime + chartTfMs;
        const isDisc = ctx.prevTime !== -1 && (isDiscontinuity || hasTimeGap);
        const discCheck = classifyV5PHLDiscontinuity(mlCandle, ctx.phlState.phlV4State, config.phlCfg, isDisc);

        // Precedence Step 1: Discontinuity (GAP_RESET) closes active trades at i - 1 & cancels pending queued entries
        if (isDisc && discCheck.effectiveDiscontinuity) {
            if (ctx.activeTrades.length > 0) {
                const closedOnGap = closeActiveTradesAsGapReset({
                    activeTrades: ctx.activeTrades,
                    exitBarIndex: Math.max(0, i - 1),
                    exitTimestamp: prevTimeBeforeBar > 0 ? prevTimeBeforeBar : t,
                    exitPrice: prevCloseBeforeBar
                });
                ctx.historyTrades.push(...closedOnGap);
                ctx.activeTrades = [];
            }
            ctx.pendingTradeSignals = [];
        } else {
            if (ctx.pendingTradeSignals.length > 0) {
                for (const sig of ctx.pendingTradeSignals) {
                    if (!config.allowOverlappingTrades && ctx.activeTrades.length > 0) break;
                    ctx.tradeSeq++;
                    ctx.activeTrades.push(openTradeFromPendingSignal({
                        signal: sig,
                        tradeSeq: ctx.tradeSeq,
                        entryBar: i,
                        entryTimestamp: t,
                        entryPrice: o,
                        high: h,
                        low: l,
                        isPendingEntry: false
                    }));
                }
                ctx.pendingTradeSignals = [];
            }

            if (ctx.activeTrades.length > 0) {
                const stepTrades = stepActiveTradesBar({
                    activeTrades: ctx.activeTrades,
                    barIndex: i,
                    timestamp: t,
                    open: o,
                    high: h,
                    low: l,
                    close: c
                });
                ctx.activeTrades = stepTrades.remainingActive;
                if (stepTrades.resolvedTrades.length > 0) {
                    ctx.historyTrades.push(...stepTrades.resolvedTrades);
                }
            }
        }

        const resetFeatureRun = isDisc || ctx.teacherBarIdx === 0;

        const atrRes = updateWilderATR(h, l, resetFeatureRun ? null : ctx.prevClose, 14, ctx.atrState, resetFeatureRun);
        ctx.atrState = atrRes.nextState;
        const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

        const vamRes = stepVolatilityAdjustedMean(h, l, c, ctx.vamState, resetFeatureRun);
        ctx.vamState = vamRes.nextState;

        const rangeRes = updateRollingRange(h, l, c, 50, ctx.rangeState, resetFeatureRun);
        ctx.rangeState = rangeRes.nextState;

        const bbRes = updateBollingerBands(c, 20, 2.0, ctx.bbState, resetFeatureRun, isDisc);
        ctx.bbState = bbRes.nextState;

        ctx.prevClose = c;
        ctx.prevTime = t;

        if (resetFeatureRun) {
            ctx.recentHighs = [h];
            ctx.recentLows = [l];
            ctx.pbBars.clear();
        } else {
            ctx.recentHighs.push(h);
            if (ctx.recentHighs.length > 16) ctx.recentHighs.shift();
            ctx.recentLows.push(l);
            if (ctx.recentLows.length > 16) ctx.recentLows.shift();
        }
        ctx.pbBars.set(i, { high: h, low: l, close: c });
        ChronosV52SystemIndicator.prunePbBars(ctx, i);

        ctx.latestAtr14 = atrVal;
        ctx.latestAtrValid = atrVal !== null;
        ctx.latestAdx14 = vamRes.adx14;
        ctx.latestAdxValid = vamRes.isAdxValid;
        ctx.latestRangePos = rangeRes.closePosition;
        ctx.latestRangeValid = rangeRes.isValid;
        ctx.latestBbWidth = bbRes.bbWidth;
        ctx.latestBbValid = bbRes.isWidthValid;
        ctx.latestSessionTag = getUtcSessionTag(t);

        const resolveBlockedReason = (swingCount: number): ChronosFlipBlockedReason => {
            if (config.blockExhaustionTrades && swingCount >= 5) return 'EXHAUSTION_S5_PLUS';
            if (config.onlyMssS1 && swingCount !== 1) return 'WAIT_FOR_S1_MSS';
            if (config.skipMssUntilBos && swingCount === 1) return 'WAIT_FOR_BOS';
            if (config.weekdayOnly) {
                const utcDay = new Date(t).getUTCDay();
                if (utcDay === 0 || utcDay === 6) return 'WEEKEND';
            }
            return null;
        };

        const pbLookup = (barIdx: number) => ctx.pbBars.get(barIdx);
        const teacherEvents: CausalTeacherEvent[] = [];
        let flipsOnBar = 0;
        let blockedFlipsOnBar = 0;

        // =====================================================================
        // ENGINE BRANCH A: StrictCBC (PB) + Optional 0.40% / 1.00% Synth3 Split
        // =====================================================================
        if (config.phlPivotEngine === 'StrictCBC (PB)') {
            const scSt = ctx.strictCbcPhl;
            const bucketStart = Math.floor(t / 300_000) * 300_000;
            const incompleteBucket = scSt.formingBucket !== null && bucketStart > scSt.formingBucket.bucketStart;

            if (isDisc || incompleteBucket) {
                const gapEnd = Math.max(0, i - 1);
                for (const az of ctx.activePhlMap.values()) {
                    az.status = 'GAP_RESET';
                    az.endBar = Math.max(az.startBar, gapEnd);
                }
                ctx.activePhlMap.clear();
                for (const seg of ctx.activeProtTrailMap.values()) {
                    seg.status = 'GAP_RESET';
                    seg.endBar = Math.max(seg.startBar, gapEnd);
                }
                ctx.activeProtTrailMap.clear();
                for (const dz of ctx.activeDtfxMap.values()) {
                    dz.status = 'GAP_RESET';
                    dz.endBar = Math.max(dz.startBar, gapEnd);
                }
                ctx.activeDtfxMap.clear();
                finalizeActivePbZone(ctx.pbState, gapEnd, 'GAP_RESET', ctx.pullbackZones);
                ctx.pbState = createInitialPbTracker();
                ctx.swingState = createInitialSwingState();
                ctx.phlFlipCounts.clear();
                ctx.strictCbcPhl = createInitialStrictCbcPhlState();
                ctx.runStartBar = i;
                if (ctx.activeTrades.length > 0) {
                    ctx.historyTrades.push(...closeActiveTradesAsGapReset({
                        activeTrades: ctx.activeTrades,
                        exitBarIndex: gapEnd,
                        exitTimestamp: prevTimeBeforeBar > 0 ? prevTimeBeforeBar : t,
                        exitPrice: prevCloseBeforeBar
                    }));
                    ctx.activeTrades = [];
                }
                ctx.pendingTradeSignals = [];
            }

            const curSt = ctx.strictCbcPhl;

            // 1m lifecycle evaluation on active DTFX zones (BROKEN -> RETESTED -> BODY fib05 MITIGATED)
            for (const [zId, dz] of Array.from(ctx.activeDtfxMap.entries())) {
                const broke = dz.direction === 1 ? c < dz.bot : c > dz.top;
                if (broke) {
                    dz.status = 'BROKEN';
                    dz.endBar = i;
                    ctx.activeDtfxMap.delete(zId);
                    continue;
                }
                if (h >= dz.bot && l <= dz.top && i > dz.startBar) {
                    dz.retestBars.push(i);
                }
                if (i > dz.startBar) {
                    const mit = evaluateV5BodyMitigation({
                        zoneDirection: dz.direction === 1 ? 'bull' : 'bear',
                        zoneTop: dz.top,
                        zoneBot: dz.bot,
                        fib05: dz.fib05,
                        open: o,
                        close: c
                    });
                    if (mit.mitigated) {
                        dz.status = 'MITIGATED';
                        dz.endBar = i;
                        ctx.activeDtfxMap.delete(zId);
                    }
                }
            }

            // 1m retest tracking on active PHL zone
            if (curSt.activePhl !== null) {
                const ap = curSt.activePhl;
                if (i > ap.startBar) {
                    const touched = h >= ap.bot && l <= ap.top;
                    const outsideNow = ap.dir === 1 ? l > ap.top : h < ap.bot;
                    if (touched && ap.wasOutsideSinceLastEvent && i > ap.lastRetestBar) {
                        ctx.activePhlMap.get(ap.zoneId)?.retestBars.push(i);
                        curSt.activePhl = { ...ap, wasOutsideSinceLastEvent: false, lastRetestBar: i };
                    } else if (outsideNow && !ap.wasOutsideSinceLastEvent) {
                        curSt.activePhl = { ...ap, wasOutsideSinceLastEvent: true };
                    }
                }
            }

            // Accumulate 5m bucket (or step directly on 5m chart)
            let completedBar: {
                time: number;
                open: number;
                high: number;
                low: number;
                close: number;
                peakChartBar: number;
                troughChartBar: number;
            } | null = null;

            if (chartTfMs === 300_000) {
                completedBar = { time: t, open: o, high: h, low: l, close: c, peakChartBar: i, troughChartBar: i };
            } else {
                if (curSt.formingBucket === null) {
                    if (t === bucketStart) {
                        curSt.formingBucket = {
                            bucketStart,
                            open: o,
                            high: h,
                            low: l,
                            close: c,
                            peakChartBar: i,
                            troughChartBar: i,
                            barCount: 1
                        };
                    }
                } else if (bucketStart === curSt.formingBucket.bucketStart) {
                    const newH = h > curSt.formingBucket.high;
                    const newL = l < curSt.formingBucket.low;
                    curSt.formingBucket = {
                        bucketStart,
                        open: curSt.formingBucket.open,
                        high: newH ? h : curSt.formingBucket.high,
                        low: newL ? l : curSt.formingBucket.low,
                        close: c,
                        peakChartBar: newH ? i : curSt.formingBucket.peakChartBar,
                        troughChartBar: newL ? i : curSt.formingBucket.troughChartBar,
                        barCount: curSt.formingBucket.barCount + 1
                    };
                } else {
                    curSt.formingBucket = t === bucketStart
                        ? {
                            bucketStart,
                            open: o,
                            high: h,
                            low: l,
                            close: c,
                            peakChartBar: i,
                            troughChartBar: i,
                            barCount: 1
                        }
                        : null;
                }
                if (curSt.formingBucket !== null && curSt.formingBucket.barCount === 5 && t === bucketStart + 240_000) {
                    completedBar = {
                        time: curSt.formingBucket.bucketStart,
                        open: curSt.formingBucket.open,
                        high: curSt.formingBucket.high,
                        low: curSt.formingBucket.low,
                        close: curSt.formingBucket.close,
                        peakChartBar: curSt.formingBucket.peakChartBar,
                        troughChartBar: curSt.formingBucket.troughChartBar
                    };
                    curSt.formingBucket = null;
                }
            }

            if (completedBar !== null) {
                const subCandles = splitLarge5mCandleInto3Synth({
                    ...completedBar,
                    splitMode: config.largeCandleSplit
                });
                const subCreatedEvents: V5PHLLifecycleEvent[] = [];

                for (const sub of subCandles) {
                    const subRes = stepStrictCbcSingleSubBar({
                        st: curSt,
                        sub,
                        chartBarIdx: i,
                        chartTimeMs: t,
                        chartHigh: h,
                        chartLow: l,
                        chartClose: c,
                        symbol: config.dtfxCfg.symbol
                    });

                    if (subRes.phlTerminated !== null) {
                        const term = subRes.phlTerminated;
                        const existingPhl = ctx.activePhlMap.get(term.zoneId);
                        if (existingPhl) {
                            existingPhl.status = term.status;
                            existingPhl.endBar = i;
                            ctx.activePhlMap.delete(term.zoneId);
                        }
                        const existingTrail = ctx.activeProtTrailMap.get(term.zoneId);
                        if (existingTrail) {
                            existingTrail.status = term.status;
                            existingTrail.endBar = i;
                            ctx.activeProtTrailMap.delete(term.zoneId);
                        }
                        for (const [dId, dz] of Array.from(ctx.activeDtfxMap.entries())) {
                            if (dz.phlLegId === term.zoneId) {
                                dz.status = 'LEG_ENDED';
                                dz.endBar = Math.max(dz.startBar, i - 1);
                                ctx.activeDtfxMap.delete(dId);
                            }
                        }
                        if (config.censorOnPhlLegEnd && ctx.activeTrades.length > 0) {
                            const keep: ChronosActiveTrade[] = [];
                            const toCensor: ChronosActiveTrade[] = [];
                            for (const tr of ctx.activeTrades) {
                                if (tr.phlZoneId === term.zoneId) toCensor.push(tr);
                                else keep.push(tr);
                            }
                            if (toCensor.length > 0) {
                                ctx.historyTrades.push(...closeActiveTradesAsGapReset({
                                    activeTrades: toCensor,
                                    exitBarIndex: i,
                                    exitTimestamp: t,
                                    exitPrice: c
                                }));
                                ctx.activeTrades = keep;
                            }
                        }
                    }

                    if (subRes.phlCreatedInfo !== null && subRes.phlCreatedEvent !== null) {
                        const ci = subRes.phlCreatedInfo;
                        const mz: MutablePhlZone = {
                            zoneId: ci.zoneId,
                            direction: ci.dir,
                            top: ci.top,
                            bot: ci.bot,
                            startBar: i,
                            endBar: i,
                            status: 'ACTIVE',
                            retestBars: []
                        };
                        ctx.activePhlMap.set(ci.zoneId, mz);
                        ctx.phlZones.push(mz);

                        const protStartBar = Math.max(ctx.runStartBar, Math.min(i, ci.protBar));
                        const trailSeg: MutableProtectedTrailSegment = {
                            legId: ci.zoneId,
                            dir: ci.dir,
                            price: ci.protPrice,
                            startBar: protStartBar,
                            endBar: i,
                            status: 'ACTIVE'
                        };
                        ctx.activeProtTrailMap.set(ci.zoneId, trailSeg);
                        ctx.protectedTrailSegments.push(trailSeg);

                        stepSwingState(ctx.swingState, ci.dir, ci.breakType);
                        ctx.swingState.dir = ci.dir;
                        ctx.swingState.count = ci.swingCount;

                        const breakSrcBar = Math.max(ctx.runStartBar, Math.min(i, ci.sourceBar));
                        ctx.phlBreakLabels.push({
                            barIndex: i,
                            sourceBarIndex: breakSrcBar,
                            price: ci.brokenPrice,
                            dir: ci.dir,
                            breakType: ci.breakType,
                            swingCount: ci.swingCount,
                            isExhaustion: ci.isExhaustion
                        });

                        ctx.eventSeq++;
                        teacherEvents.push({
                            eventId: `${this.id}_${config.symbol}_PHL_CREATED_${t}_${ctx.eventSeq}`,
                            eventType: 'PHL_CREATED',
                            direction: ci.dir === 1 ? 'bull' : 'bear',
                            sourceBarIndex: protStartBar,
                            sourceTimestamp: t,
                            confirmationBarIndex: i,
                            confirmationTimestamp: t,
                            structuralContext: {
                                zoneId: ci.zoneId,
                                breakType: ci.breakType,
                                swingCount: ci.swingCount,
                                top: ci.top,
                                bot: ci.bot
                            }
                        });

                        subCreatedEvents.push({
                            ...subRes.phlCreatedEvent,
                            protectedLevelBaseBarIndex: protStartBar
                        });
                    }

                    if (subRes.dtfxCreated !== null) {
                        const dc = subRes.dtfxCreated;
                        const dtfxStart = Math.max(ctx.runStartBar, Math.min(i, dc.startBar));
                        const dz: MutableDtfxZone = {
                            zoneId: dc.zoneId,
                            phlLegId: dc.phlLegId,
                            direction: dc.dir,
                            top: dc.top,
                            bot: dc.bot,
                            fib05: dc.fib05,
                            isChoch: dc.isChoch,
                            startBar: dtfxStart,
                            endBar: i,
                            status: 'ACTIVE',
                            retestBars: []
                        };
                        ctx.activeDtfxMap.set(dc.zoneId, dz);
                        ctx.dtfxZones.push(dz);

                        ctx.eventSeq++;
                        teacherEvents.push({
                            eventId: `${this.id}_${config.symbol}_DTFX_CREATED_${t}_${ctx.eventSeq}`,
                            eventType: 'DTFX_CREATED',
                            direction: dc.dir === 1 ? 'bull' : 'bear',
                            sourceBarIndex: dtfxStart,
                            sourceTimestamp: t,
                            confirmationBarIndex: i,
                            confirmationTimestamp: t,
                            structuralContext: {
                                zoneId: dc.zoneId,
                                phlLegId: dc.phlLegId,
                                isChoch: dc.isChoch,
                                top: dc.top,
                                bot: dc.bot
                            }
                        });
                    }

                    if (subRes.flipTriggered !== null) {
                        const fl = subRes.flipTriggered;
                        const prevCnt = ctx.phlFlipCounts.get(fl.phlZoneId) ?? 0;
                        const flipIdxInZone = prevCnt + 1;
                        ctx.phlFlipCounts.set(fl.phlZoneId, flipIdxInZone);
                        const isFirstFlip = flipIdxInZone === 1;
                        const blockedReason = resolveBlockedReason(fl.swingCount);
                        const isExhaustion = fl.swingCount >= 5;

                        const antiFlags = evaluateCausalAntiPatterns({
                            dir: fl.dir,
                            high: h,
                            low: l,
                            close: c,
                            atr14: atrVal,
                            atrValid: atrVal !== null,
                            adx14: vamRes.adx14,
                            isAdxValid: vamRes.isAdxValid,
                            rangePos: rangeRes.closePosition,
                            rangeValid: rangeRes.isValid,
                            bbWidth: bbRes.bbWidth,
                            bbValid: bbRes.isWidthValid,
                            phlTop: curSt.activePhl?.top ?? null,
                            phlBot: curSt.activePhl?.bot ?? null,
                            recentHighs: ctx.recentHighs,
                            recentLows: ctx.recentLows,
                            pbMode: ctx.pbState.active ? ctx.pbState.active.mode : null
                        });

                        const risk = computeChronosRiskSizing({
                            dir: fl.dir,
                            entryPrice: c,
                            high: h,
                            low: l,
                            atr14: atrVal,
                            slAtrMult: config.slAtrMult,
                            tpRMult: config.tpRMult,
                            accountBalance: config.accountBalance,
                            riskPct: config.riskPct,
                            antiPatternFlags: antiFlags,
                            sessionTag: ctx.latestSessionTag,
                            swingCount: fl.swingCount,
                            isExhaustion
                        });

                        const flipId = `${fl.phlZoneId}::${fl.dtfxZoneId}::${i}`;
                        ctx.allFlips.push({
                            flipId,
                            barIndex: i,
                            timestamp: t,
                            dir: fl.dir,
                            isFirstFlipForZone: isFirstFlip,
                            flipIndexInZone: flipIdxInZone,
                            phlZoneId: fl.phlZoneId,
                            dtfxZoneId: fl.dtfxZoneId,
                            entryPrice: c,
                            zoneTop: fl.zoneTop,
                            zoneBot: fl.zoneBot,
                            swingCount: fl.swingCount,
                            isExhaustion,
                            blockedReason,
                            sessionTag: ctx.latestSessionTag,
                            antiPatternFlags: antiFlags,
                            hasAntiPatternWarning: antiFlags.length > 0,
                            risk
                        });

                        flipsOnBar++;
                        if (blockedReason !== null) blockedFlipsOnBar++;

                        ctx.eventSeq++;
                        teacherEvents.push({
                            eventId: `${this.id}_${config.symbol}_CHRONOS_FLIP_${t}_${ctx.eventSeq}`,
                            eventType: 'CHRONOS_FLIP',
                            direction: fl.dir === 1 ? 'bull' : 'bear',
                            sourceBarIndex: i,
                            sourceTimestamp: t,
                            confirmationBarIndex: i,
                            confirmationTimestamp: t,
                            structuralContext: {
                                flipId,
                                phlZoneId: fl.phlZoneId,
                                dtfxZoneId: fl.dtfxZoneId,
                                isFirstFlipForZone: isFirstFlip,
                                swingCount: fl.swingCount,
                                blockedReason
                            }
                        });

                        const passesExec = blockedReason === null && (!config.onlyFirstFlipPerZone || isFirstFlip);
                        const canOpenOverlap = config.allowOverlappingTrades || (ctx.activeTrades.length === 0 && ctx.pendingTradeSignals.length === 0);
                        if (passesExec && canOpenOverlap) {
                            ctx.pendingTradeSignals.push({
                                flipId,
                                phlZoneId: fl.phlZoneId,
                                dir: fl.dir,
                                signalBarIndex: i,
                                signalTimestamp: t,
                                signalPrice: c,
                                isFirstFlipForZone: isFirstFlip,
                                swingCount: fl.swingCount,
                                isExhaustion,
                                sessionTag: ctx.latestSessionTag,
                                antiPatternFlags: antiFlags,
                                atrAtSignal: risk.atr14,
                                slAtrMult: config.slAtrMult,
                                tpRMult: config.tpRMult,
                                accountBalance: config.accountBalance,
                                riskPct: config.riskPct
                            });
                        }
                    }
                }

                stepPullbackBar({
                    st: ctx.pbState,
                    barIdx: i,
                    high: h,
                    low: l,
                    close: c,
                    barLookup: pbLookup,
                    createdEvents: subCreatedEvents,
                    overshootTrigger: config.pbOvershootTrigger,
                    out: ctx.pullbackZones
                });
            } else {
                stepPullbackBar({
                    st: ctx.pbState,
                    barIdx: i,
                    high: h,
                    low: l,
                    close: c,
                    barLookup: pbLookup,
                    createdEvents: [],
                    overshootTrigger: config.pbOvershootTrigger,
                    out: ctx.pullbackZones
                });
            }

            ctx.teacherBarIdx++;
            const activePhlS = curSt.activePhl;
            const dirState: 1 | -1 | 0 = activePhlS ? activePhlS.dir : (curSt.bull === true ? 1 : curSt.bull === false ? -1 : 0);
            const swingCountVal = activePhlS ? activePhlS.swingCount : (ctx.swingState.dir === dirState ? ctx.swingState.count : 0);

            let antiCountVal = 0;
            if (dirState !== 0) {
                const barFlags = evaluateCausalAntiPatterns({
                    dir: dirState,
                    high: h,
                    low: l,
                    close: c,
                    atr14: atrVal,
                    atrValid: atrVal !== null,
                    adx14: vamRes.adx14,
                    isAdxValid: vamRes.isAdxValid,
                    rangePos: rangeRes.closePosition,
                    rangeValid: rangeRes.isValid,
                    bbWidth: bbRes.bbWidth,
                    bbValid: bbRes.isWidthValid,
                    phlTop: activePhlS ? activePhlS.top : null,
                    phlBot: activePhlS ? activePhlS.bot : null,
                    recentHighs: ctx.recentHighs,
                    recentLows: ctx.recentLows,
                    pbMode: ctx.pbState.active ? ctx.pbState.active.mode : null
                });
                antiCountVal = barFlags.length;
            }

            return {
                nextState: ctx,
                telemetry: {
                    barIndex: i,
                    timestamp: t,
                    direction: dirState,
                    swingCount: swingCountVal,
                    antiPatternCount: antiCountVal,
                    atr14: atrVal,
                    sessionTag: ctx.latestSessionTag,
                    pbMode: ctx.pbState.active ? ctx.pbState.active.mode : 'NONE',
                    activeTradesCount: ctx.activeTrades.length,
                    flipsOnBarCount: flipsOnBar,
                    blockedFlipsOnBarCount: blockedFlipsOnBar
                },
                events: teacherEvents
            };
        }

        // =====================================================================
        // ENGINE BRANCH B: Original Strength=8 Teacher Path
        // =====================================================================
        const phlStep = stepPHLV5(
            mlCandle,
            ctx.teacherBarIdx,
            ctx.phlState,
            config.phlCfg,
            isDisc,
            atrVal
        );
        ctx.phlState = phlStep.nextState;

        if (discCheck.effectiveDiscontinuity || phlStep.legContext.boundaryEventType === 'GAP_RESET') {
            const gapEndBar = Math.max(0, i - 1);
            finalizeActivePbZone(ctx.pbState, gapEndBar, 'GAP_RESET', ctx.pullbackZones);
            ctx.pbState = createInitialPbTracker();
            ctx.swingState = createInitialSwingState();
            ctx.phlFlipCounts.clear();
            for (const seg of ctx.activeProtTrailMap.values()) {
                seg.status = 'GAP_RESET';
                seg.endBar = Math.max(seg.startBar, gapEndBar);
            }
            ctx.activeProtTrailMap.clear();
            ctx.runStartBar = i;
            if (ctx.activeTrades.length > 0) {
                const closedOnGap = closeActiveTradesAsGapReset({
                    activeTrades: ctx.activeTrades,
                    exitBarIndex: gapEndBar,
                    exitTimestamp: prevTimeBeforeBar > 0 ? prevTimeBeforeBar : t,
                    exitPrice: prevCloseBeforeBar
                });
                ctx.historyTrades.push(...closedOnGap);
                ctx.activeTrades = [];
            }
            ctx.pendingTradeSignals = [];
        }

        const phlCreatedEvents: V5PHLLifecycleEvent[] = [];
        const endedPhlZoneIds = new Set<string>();
        const barShift = i - ctx.teacherBarIdx;
        for (const ev of phlStep.lifecycleEvents) {
            if (ev.eventType === 'CREATED') {
                const dir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                const mz: MutablePhlZone = {
                    zoneId: ev.zoneId,
                    direction: dir,
                    top: ev.zoneTop,
                    bot: ev.zoneBot,
                    startBar: i,
                    endBar: i,
                    status: 'ACTIVE',
                    retestBars: []
                };
                ctx.activePhlMap.set(ev.zoneId, mz);
                ctx.phlZones.push(mz);

                for (const lingering of ctx.activeProtTrailMap.values()) {
                    lingering.status = 'SUPERSEDED';
                    lingering.endBar = Math.max(lingering.startBar, i);
                }
                ctx.activeProtTrailMap.clear();

                let protStart = i;
                if (typeof ev.protectedLevelPrice === 'number' && Number.isFinite(ev.protectedLevelPrice) && ev.protectedLevelPrice > 0) {
                    protStart = Number.isSafeInteger(ev.protectedLevelBaseBarIndex)
                        ? Math.max(ctx.runStartBar, Math.min(i, (ev.protectedLevelBaseBarIndex as number) + barShift))
                        : i;
                    const trailSeg: MutableProtectedTrailSegment = {
                        legId: ev.zoneId,
                        dir,
                        price: ev.protectedLevelPrice,
                        startBar: protStart,
                        endBar: i,
                        status: 'ACTIVE'
                    };
                    ctx.activeProtTrailMap.set(ev.zoneId, trailSeg);
                    ctx.protectedTrailSegments.push(trailSeg);
                }

                const srcBar = Number.isSafeInteger(ev.previousLevelBaseBarIndex)
                    ? Math.max(ctx.runStartBar, Math.min(i, (ev.previousLevelBaseBarIndex as number) + barShift))
                    : i;
                const sw = stepSwingState(ctx.swingState, dir, ev.breakType);
                ctx.phlBreakLabels.push({
                    barIndex: i,
                    sourceBarIndex: srcBar,
                    price: ev.previousLevelPrice,
                    dir,
                    breakType: ev.breakType,
                    swingCount: sw.nextCount,
                    isExhaustion: sw.isExhaustion
                });
                ctx.eventSeq++;
                teacherEvents.push({
                    eventId: `${this.id}_${config.symbol}_PHL_CREATED_${t}_${ctx.eventSeq}`,
                    eventType: 'PHL_CREATED',
                    direction: ev.zoneDirection,
                    sourceBarIndex: protStart,
                    sourceTimestamp: t,
                    confirmationBarIndex: i,
                    confirmationTimestamp: t,
                    structuralContext: {
                        zoneId: ev.zoneId,
                        breakType: ev.breakType,
                        swingCount: sw.nextCount
                    }
                });
                phlCreatedEvents.push({
                    ...ev,
                    protectedLevelBaseBarIndex: protStart
                });
            } else if (ev.eventType === 'RETESTED') {
                ctx.activePhlMap.get(ev.zoneId)?.retestBars.push(i);
            } else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED' || ev.eventType === 'GAP_RESET') {
                const existing = ctx.activePhlMap.get(ev.zoneId);
                if (existing) {
                    existing.status = ev.eventType;
                    existing.endBar = ev.eventType === 'GAP_RESET'
                        ? Math.max(existing.startBar, i - 1)
                        : i;
                    ctx.activePhlMap.delete(ev.zoneId);
                }
                const existingTrail = ctx.activeProtTrailMap.get(ev.zoneId);
                if (existingTrail) {
                    existingTrail.status = ev.eventType;
                    existingTrail.endBar = ev.eventType === 'GAP_RESET'
                        ? Math.max(existingTrail.startBar, i - 1)
                        : i;
                    ctx.activeProtTrailMap.delete(ev.zoneId);
                }
                if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED') {
                    endedPhlZoneIds.add(ev.zoneId);
                }
            }
        }

        if (config.censorOnPhlLegEnd && endedPhlZoneIds.size > 0 && ctx.activeTrades.length > 0) {
            const keep: ChronosActiveTrade[] = [];
            const toCensor: ChronosActiveTrade[] = [];
            for (const tr of ctx.activeTrades) {
                if (endedPhlZoneIds.has(tr.phlZoneId)) toCensor.push(tr);
                else keep.push(tr);
            }
            if (toCensor.length > 0) {
                ctx.historyTrades.push(...closeActiveTradesAsGapReset({
                    activeTrades: toCensor,
                    exitBarIndex: i,
                    exitTimestamp: t,
                    exitPrice: c
                }));
                ctx.activeTrades = keep;
            }
        }

        if (!discCheck.effectiveDiscontinuity) {
            stepPullbackBar({
                st: ctx.pbState,
                barIdx: i,
                high: h,
                low: l,
                close: c,
                barLookup: pbLookup,
                createdEvents: phlCreatedEvents,
                overshootTrigger: config.pbOvershootTrigger,
                out: ctx.pullbackZones
            });
        }

        const dtfxStep = stepDTFXStrictCBCV5(
            mlCandle,
            ctx.teacherBarIdx,
            ctx.dtfxState,
            config.dtfxCfg,
            isDisc,
            atrVal,
            phlStep.legContext,
            { enableBodyFib05Mitigation: true }
        );
        ctx.dtfxState = dtfxStep.nextState;
        ctx.teacherBarIdx++;

        const activePhl = ctx.phlState.activeZones[0] ?? null;

        for (const ev of dtfxStep.lifecycleEvents) {
            if (ev.eventType === 'CREATED') {
                const dir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                const dz: MutableDtfxZone = {
                    zoneId: ev.zoneId,
                    phlLegId: ev.phlLegId,
                    direction: dir,
                    top: ev.zoneTop,
                    bot: ev.zoneBot,
                    fib05: ev.fib05,
                    isChoch: ev.isChoch,
                    startBar: i,
                    endBar: i,
                    status: 'ACTIVE',
                    retestBars: []
                };
                ctx.activeDtfxMap.set(ev.zoneId, dz);
                ctx.dtfxZones.push(dz);

                ctx.eventSeq++;
                teacherEvents.push({
                    eventId: `${this.id}_${config.symbol}_DTFX_CREATED_${t}_${ctx.eventSeq}`,
                    eventType: 'DTFX_CREATED',
                    direction: ev.zoneDirection,
                    sourceBarIndex: i,
                    sourceTimestamp: t,
                    confirmationBarIndex: i,
                    confirmationTimestamp: t,
                    structuralContext: {
                        zoneId: ev.zoneId,
                        phlLegId: ev.phlLegId,
                        isChoch: ev.isChoch
                    }
                });

                if (
                    activePhl !== null &&
                    ev.zoneDirection === activePhl.zoneDirection &&
                    h >= activePhl.zoneBot &&
                    l <= activePhl.zoneTop
                ) {
                    const prevFlipCount = ctx.phlFlipCounts.get(activePhl.zoneId) ?? 0;
                    const flipIndexInZone = prevFlipCount + 1;
                    ctx.phlFlipCounts.set(activePhl.zoneId, flipIndexInZone);
                    const isFirstFlipForZone = flipIndexInZone === 1;

                    const antiFlags = evaluateCausalAntiPatterns({
                        dir,
                        high: h,
                        low: l,
                        close: c,
                        atr14: atrVal,
                        atrValid: atrVal !== null,
                        adx14: vamRes.adx14,
                        isAdxValid: vamRes.isAdxValid,
                        rangePos: rangeRes.closePosition,
                        rangeValid: rangeRes.isValid,
                        bbWidth: bbRes.bbWidth,
                        bbValid: bbRes.isWidthValid,
                        phlTop: activePhl.zoneTop,
                        phlBot: activePhl.zoneBot,
                        recentHighs: ctx.recentHighs,
                        recentLows: ctx.recentLows,
                        pbMode: ctx.pbState.active ? ctx.pbState.active.mode : null
                    });

                    const swingCount = Math.max(1, ctx.swingState.count);
                    const isExhaustion = swingCount >= 5;
                    const blockedReason = resolveBlockedReason(swingCount);

                    const risk = computeChronosRiskSizing({
                        dir,
                        entryPrice: c,
                        high: h,
                        low: l,
                        atr14: atrVal,
                        slAtrMult: config.slAtrMult,
                        tpRMult: config.tpRMult,
                        accountBalance: config.accountBalance,
                        riskPct: config.riskPct,
                        antiPatternFlags: antiFlags,
                        sessionTag: ctx.latestSessionTag,
                        swingCount,
                        isExhaustion
                    });

                    const flipId = `${activePhl.zoneId}::${ev.zoneId}::${i}`;
                    ctx.allFlips.push({
                        flipId,
                        barIndex: i,
                        timestamp: t,
                        dir,
                        isFirstFlipForZone,
                        flipIndexInZone,
                        phlZoneId: activePhl.zoneId,
                        dtfxZoneId: ev.zoneId,
                        entryPrice: c,
                        zoneTop: ev.zoneTop,
                        zoneBot: ev.zoneBot,
                        swingCount,
                        isExhaustion,
                        blockedReason,
                        sessionTag: ctx.latestSessionTag,
                        antiPatternFlags: antiFlags,
                        hasAntiPatternWarning: antiFlags.length > 0,
                        risk
                    });

                    flipsOnBar++;
                    if (blockedReason !== null) blockedFlipsOnBar++;

                    ctx.eventSeq++;
                    teacherEvents.push({
                        eventId: `${this.id}_${config.symbol}_CHRONOS_FLIP_${t}_${ctx.eventSeq}`,
                        eventType: 'CHRONOS_FLIP',
                        direction: ev.zoneDirection,
                        sourceBarIndex: i,
                        sourceTimestamp: t,
                        confirmationBarIndex: i,
                        confirmationTimestamp: t,
                        structuralContext: {
                            flipId,
                            phlZoneId: activePhl.zoneId,
                            dtfxZoneId: ev.zoneId,
                            isFirstFlipForZone,
                            swingCount,
                            blockedReason
                        }
                    });

                    const passesExecutionFilters = blockedReason === null && (!config.onlyFirstFlipPerZone || isFirstFlipForZone);
                    const canOpenByOverlap = config.allowOverlappingTrades || (ctx.activeTrades.length === 0 && ctx.pendingTradeSignals.length === 0);
                    if (passesExecutionFilters && canOpenByOverlap) {
                        ctx.pendingTradeSignals.push({
                            flipId,
                            phlZoneId: activePhl.zoneId,
                            dir,
                            signalBarIndex: i,
                            signalTimestamp: t,
                            signalPrice: c,
                            isFirstFlipForZone,
                            swingCount,
                            isExhaustion,
                            sessionTag: ctx.latestSessionTag,
                            antiPatternFlags: antiFlags,
                            atrAtSignal: risk.atr14,
                            slAtrMult: config.slAtrMult,
                            tpRMult: config.tpRMult,
                            accountBalance: config.accountBalance,
                            riskPct: config.riskPct
                        });
                    }
                }
            } else if (ev.eventType === 'RETESTED') {
                ctx.activeDtfxMap.get(ev.zoneId)?.retestBars.push(i);
            } else {
                const existing = ctx.activeDtfxMap.get(ev.zoneId);
                if (existing) {
                    if (ev.eventType === 'BROKEN') {
                        existing.status = 'BROKEN';
                        existing.endBar = i;
                    } else if (ev.eventType === 'MITIGATED') {
                        existing.status = 'MITIGATED';
                        existing.endBar = i;
                    } else if (ev.eventType === 'LEG_ENDED') {
                        existing.status = 'LEG_ENDED';
                        existing.endBar = Math.max(existing.startBar, i - 1);
                    } else if (ev.eventType === 'GAP_RESET') {
                        existing.status = 'GAP_RESET';
                        existing.endBar = Math.max(existing.startBar, i - 1);
                    }
                    ctx.activeDtfxMap.delete(ev.zoneId);
                }
            }
        }

        const dirState: 1 | -1 | 0 =
            activePhl ? (activePhl.zoneDirection === 'bull' ? 1 : -1) :
            (ctx.phlState.phlV4State.phlState.bull === true ? 1 : ctx.phlState.phlV4State.phlState.bull === false ? -1 : 0);
        const swingCountVal = ctx.swingState.dir === dirState ? ctx.swingState.count : 0;

        let antiCountVal = 0;
        if (dirState !== 0) {
            const barFlags = evaluateCausalAntiPatterns({
                dir: dirState,
                high: h,
                low: l,
                close: c,
                atr14: atrVal,
                atrValid: atrVal !== null,
                adx14: vamRes.adx14,
                isAdxValid: vamRes.isAdxValid,
                rangePos: rangeRes.closePosition,
                rangeValid: rangeRes.isValid,
                bbWidth: bbRes.bbWidth,
                bbValid: bbRes.isWidthValid,
                phlTop: activePhl ? activePhl.zoneTop : null,
                phlBot: activePhl ? activePhl.zoneBot : null,
                recentHighs: ctx.recentHighs,
                recentLows: ctx.recentLows,
                pbMode: ctx.pbState.active ? ctx.pbState.active.mode : null
            });
            antiCountVal = barFlags.length;
        }

        return {
            nextState: ctx,
            telemetry: {
                barIndex: i,
                timestamp: t,
                direction: dirState,
                swingCount: swingCountVal,
                antiPatternCount: antiCountVal,
                atr14: atrVal,
                sessionTag: ctx.latestSessionTag,
                pbMode: ctx.pbState.active ? ctx.pbState.active.mode : 'NONE',
                activeTradesCount: ctx.activeTrades.length,
                flipsOnBarCount: flipsOnBar,
                blockedFlipsOnBarCount: blockedFlipsOnBar
            },
            events: teacherEvents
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

    private syncOutputsFromTeacherState(ds: DataStore): void {
        const len = ds.length;
        const rev = (ds as any).revision ?? 0;

        if (len === 0) {
            this.isSupportedTimeframe = true;
            this.clearOutputs();
            this.lastSyncedLength = 0;
            this.lastSyncedRev = rev;
            return;
        }

        const chartTfMs = this.runtimeChartTfMs ?? 60_000;
        if (chartTfMs !== 60_000 && chartTfMs !== 300_000) {
            this.isSupportedTimeframe = false;
            this.ensureCapacity(len);
            this.clearOutputs();
            this.barDirections.fill(0, 0, len);
            this.barSwingCounts.fill(0, 0, len);
            this.barAntiPatternCounts.fill(0, 0, len);
            this.lastSyncedLength = len;
            this.lastSyncedRev = rev;
            return;
        }

        this.isSupportedTimeframe = true;
        this.ensureCapacity(len);

        const rows = this.getCachedTelemetry();
        this.barDirections.fill(0, 0, len);
        this.barSwingCounts.fill(0, 0, len);
        this.barAntiPatternCounts.fill(0, 0, len);
        for (let i = 0; i < rows.length && i < len; i++) {
            const r = rows[i];
            this.barDirections[i] = r.direction;
            this.barSwingCounts[i] = r.swingCount;
            this.barAntiPatternCounts[i] = r.antiPatternCount;
        }

        const rawLive = this.getCurrentTeacherState();
        if (!rawLive) {
            this.clearOutputs();
            this.lastSyncedLength = len;
            this.lastSyncedRev = rev;
            return;
        }

        // Clone live state so PENDING_ENTRY preview & display endBar clamping never mutate cached teacher state
        const liveCtx = ChronosV52SystemIndicator.cloneContext(rawLive);
        const cfg = this.createConfig();
        const lastBase = (len - 1) * 6;
        const lastH = ds.data[lastBase + 2];
        const lastL = ds.data[lastBase + 3];
        const lastC = ds.data[lastBase + 4];

        // If a qualifying flip fired on the forming bar len - 1, show a live-forming PENDING_ENTRY preview on liveCtx only
        if (liveCtx.pendingTradeSignals.length > 0) {
            for (const sig of liveCtx.pendingTradeSignals) {
                if (!cfg.allowOverlappingTrades && liveCtx.activeTrades.length > 0) break;
                liveCtx.tradeSeq++;
                liveCtx.activeTrades.push(openTradeFromPendingSignal({
                    signal: sig,
                    tradeSeq: liveCtx.tradeSeq,
                    entryBar: len - 1,
                    entryTimestamp: ds.data[lastBase],
                    entryPrice: lastC,
                    high: lastH,
                    low: lastL,
                    isPendingEntry: true
                }));
            }
            liveCtx.pendingTradeSignals = [];
        }

        for (const az of liveCtx.activePhlMap.values()) {
            az.endBar = len - 1;
        }
        for (const seg of liveCtx.activeProtTrailMap.values()) {
            seg.endBar = len - 1;
        }
        for (const dz of liveCtx.activeDtfxMap.values()) {
            dz.endBar = len - 1;
        }
        finalizeActivePbZone(liveCtx.pbState, len - 1, 'ACTIVE', liveCtx.pullbackZones);

        this.phlZones = liveCtx.phlZones;
        this.protectedTrailSegments = liveCtx.protectedTrailSegments;
        this.dtfxZones = liveCtx.dtfxZones;
        this.pullbackZones = liveCtx.pullbackZones;
        this.phlBreakLabels = liveCtx.phlBreakLabels;
        this.allFlips = liveCtx.allFlips;
        this.flips = cfg.onlyFirstFlipPerZone
            ? liveCtx.allFlips.filter(f => f.isFirstFlipForZone)
            : liveCtx.allFlips;
        this.activeTrades = liveCtx.activeTrades;
        this.historyTrades = liveCtx.historyTrades;
        this.tradeSummary = computeChronosTradeSummary(this.activeTrades, this.historyTrades);
        this.latestSessionTag = liveCtx.latestSessionTag;
        this.latestAtr14 = liveCtx.latestAtr14;

        // Compute live/latest anti-patterns & risk snapshot
        const lastActivePhl = cfg.phlPivotEngine === 'StrictCBC (PB)'
            ? (liveCtx.strictCbcPhl.activePhl
                ? {
                    zoneDirection: liveCtx.strictCbcPhl.activePhl.dir === 1 ? 'bull' as const : 'bear' as const,
                    zoneTop: liveCtx.strictCbcPhl.activePhl.top,
                    zoneBot: liveCtx.strictCbcPhl.activePhl.bot
                }
                : null)
            : (liveCtx.phlState.activeZones[0] ?? null);
        const dirForRisk: 1 | -1 | 0 =
            lastActivePhl ? (lastActivePhl.zoneDirection === 'bull' ? 1 : -1) :
            this.flips.length > 0 ? this.flips[this.flips.length - 1].dir :
            (this.barDirections[len - 1] as 1 | -1 | 0);

        if (dirForRisk !== 0) {
            const activeAnti = evaluateCausalAntiPatterns({
                dir: dirForRisk,
                high: lastH,
                low: lastL,
                close: lastC,
                atr14: liveCtx.latestAtr14,
                atrValid: liveCtx.latestAtrValid,
                adx14: liveCtx.latestAdx14,
                isAdxValid: liveCtx.latestAdxValid,
                rangePos: liveCtx.latestRangePos,
                rangeValid: liveCtx.latestRangeValid,
                bbWidth: liveCtx.latestBbWidth,
                bbValid: liveCtx.latestBbValid,
                phlTop: lastActivePhl ? lastActivePhl.zoneTop : null,
                phlBot: lastActivePhl ? lastActivePhl.zoneBot : null,
                recentHighs: liveCtx.recentHighs,
                recentLows: liveCtx.recentLows,
                pbMode: liveCtx.pbState.active ? liveCtx.pbState.active.mode : null
            });
            this.latestAntiPatternFlags = activeAnti;

            if (this.flips.length > 0) {
                const latestFlip = this.flips[this.flips.length - 1];
                this.latestRisk = computeChronosRiskSizing({
                    dir: latestFlip.dir,
                    entryPrice: latestFlip.entryPrice,
                    high: lastH,
                    low: lastL,
                    atr14: liveCtx.latestAtr14,
                    slAtrMult: cfg.slAtrMult,
                    tpRMult: cfg.tpRMult,
                    accountBalance: cfg.accountBalance,
                    riskPct: cfg.riskPct,
                    antiPatternFlags: latestFlip.antiPatternFlags,
                    sessionTag: latestFlip.sessionTag,
                    swingCount: latestFlip.swingCount,
                    isExhaustion: latestFlip.isExhaustion
                });
            } else {
                this.latestRisk = computeChronosRiskSizing({
                    dir: dirForRisk,
                    entryPrice: lastC,
                    high: lastH,
                    low: lastL,
                    atr14: liveCtx.latestAtr14,
                    slAtrMult: cfg.slAtrMult,
                    tpRMult: cfg.tpRMult,
                    accountBalance: cfg.accountBalance,
                    riskPct: cfg.riskPct,
                    antiPatternFlags: activeAnti,
                    sessionTag: liveCtx.latestSessionTag,
                    swingCount: liveCtx.swingState.count,
                    isExhaustion: liveCtx.swingState.count >= 5
                });
            }
        } else {
            this.latestAntiPatternFlags = [];
            this.latestRisk = null;
        }

        this.gpuPhlKey = '';
        this.gpuDtfxKey = '';
        this.gpuPbKey = '';
        this.gpuTradeKey = '';
        this.lastSyncedLength = len;
        this.lastSyncedRev = rev;
    }

    public override calculate(ds: DataStore): void {
        if (ds.length > 0) {
            this.runtimeChartTfMs = this.detectDataStoreIntervalMs(ds);
        }
        super.calculate(ds);
        this.syncOutputsFromTeacherState(ds);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        if (ds.length > 0) {
            this.runtimeChartTfMs = this.detectDataStoreIntervalMs(ds);
        }
        super.update(ds, isClosedTick);
        this.syncOutputsFromTeacherState(ds);
    }

    private allocLabel(pool: BitmapText[], parent: Container, idx: number, anchorX = 1, anchorY = 1): BitmapText {
        if (idx < pool.length) {
            const existing = pool[idx];
            existing.anchor.set(anchorX, anchorY);
            return existing;
        }
        const lbl = new BitmapText({ text: '', style: { fontFamily: 'ChartFont', fontSize: 10 } });
        lbl.anchor.set(anchorX, anchorY);
        pool.push(lbl);
        parent.addChild(lbl);
        return lbl;
    }

    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) {
            this.hideLabels();
            return;
        }

        const dsRev = (r.dataStore as any).revision ?? 0;
        if (
            this.lastSyncedLength !== r.dataStore.length ||
            this.lastSyncedRev !== dsRev ||
            this.getCachedTelemetry().length !== r.dataStore.length
        ) {
            this.calculate(r.dataStore);
        }

        if (!this.isSupportedTimeframe) {
            this.hideLabels();
            return;
        }

        const bullClr = parseColorAndAlpha(this.getParam<string>('bullColor', '#089981'), 1.0);
        const bearClr = parseColorAndAlpha(this.getParam<string>('bearColor', '#F23645'), 1.0);
        const deepClr = parseColorAndAlpha(this.getParam<string>('deepPbColor', '#2962FF'), 1.0);
        const shallowClr = parseColorAndAlpha(this.getParam<string>('shallowPbColor', '#FF9800'), 1.0);
        const pbAlpha = Math.max(0.02, Math.min(0.6, this.getParam<number>('pbZoneAlpha', 0.14)));

        const showActiveTrades = this.getParam<boolean>('showActiveTrades', true);
        const showHistoryTrades = this.getParam<boolean>('showHistoryTrades', true);
        const showProtectedLine = this.getParam<boolean>('showProtectedLine', true);
        const showDirectionSignals = this.getParam<boolean>('showDirectionSignals', true);
        const showPhlZones = this.getParam<boolean>('showPhlZones', true);
        const showDtfxZones = this.getParam<boolean>('showDtfxZones', true);
        const showPullbackZones = this.getParam<boolean>('showPullbackZones', true);
        const showPullbackHistory = this.getParam<boolean>('showPullbackHistory', false);
        const showFibTargets = this.getParam<boolean>('showFibTargets', true);
        const showSwingCounts = this.getParam<boolean>('showSwingCounts', true);
        const showAntiPatternWarnings = this.getParam<boolean>('showAntiPatternWarnings', true);

        const sp = r.candleSpacing * r.zoom;
        const visStart = Math.max(0, Math.floor(r.cameraX / sp) - 2);
        const visEnd = Math.min(r.dataStore.length - 1, Math.floor((r.cameraX + layout.chartWidth) / sp) + 2);
        const useGpu = Boolean((r as any).isInitialized && typeof (r as any).drawGPUZoneBoxes === 'function');
        const renderStateKey = this.getLastRenderKey();

        const bR = ((bullClr.color >> 16) & 0xff) / 255;
        const bG = ((bullClr.color >> 8) & 0xff) / 255;
        const bB = (bullClr.color & 0xff) / 255;
        const rR = ((bearClr.color >> 16) & 0xff) / 255;
        const rG = ((bearClr.color >> 8) & 0xff) / 255;
        const rB = (bearClr.color & 0xff) / 255;

        // 1. 5m PHL Zones
        if (showPhlZones && this.phlZones.length > 0) {
            if (useGpu) {
                const phlKey = `${renderStateKey}:${bullClr.color}:${bearClr.color}:${this.phlZones.length}`;
                if (this.gpuPhlKey !== phlKey) {
                    if (this.gpuPhlData.length < this.phlZones.length * 12) {
                        this.gpuPhlData = new Float32Array(Math.max(128, this.phlZones.length * 2) * 12);
                    }
                    let idx = 0;
                    for (const pz of this.phlZones) {
                        const isBull = pz.direction === 1;
                        const isActive = pz.status === 'ACTIVE';
                        const off = idx * 12;
                        this.gpuPhlData[off] = pz.startBar;
                        this.gpuPhlData[off + 1] = pz.endBar;
                        this.gpuPhlData[off + 2] = pz.top;
                        this.gpuPhlData[off + 3] = pz.bot;
                        this.gpuPhlData[off + 4] = isBull ? bR : rR;
                        this.gpuPhlData[off + 5] = isBull ? bG : rG;
                        this.gpuPhlData[off + 6] = isBull ? bB : rB;
                        this.gpuPhlData[off + 7] = isActive ? 0.12 : 0.05;
                        this.gpuPhlData[off + 8] = isActive ? 0.8 : 0.35;
                        this.gpuPhlData[off + 9] = isActive ? 1.5 : 1.0;
                        this.gpuPhlData[off + 10] = isActive ? 0.0 : 1.0;
                        this.gpuPhlData[off + 11] = 0;
                        idx++;
                    }
                    this.gpuPhlCount = idx;
                    this.gpuPhlKey = phlKey;
                }
                (r as any).drawGPUZoneBoxes(`${this.id}_PHL_ZONES`, this.gpuPhlData, this.gpuPhlCount, this.gpuPhlKey, layout);
            } else {
                for (const pz of this.phlZones) {
                    if (pz.endBar < visStart || pz.startBar > visEnd) continue;
                    const x1 = r.getCandleCenterX(pz.startBar);
                    const x2 = r.getCandleCenterX(pz.endBar);
                    if (x2 < -20 || x1 > layout.chartWidth + 20) continue;
                    const yTop = r.priceToY(pz.top);
                    const yBot = r.priceToY(pz.bot);
                    const clr = pz.direction === 1 ? bullClr.color : bearClr.color;
                    const isActive = pz.status === 'ACTIVE';

                    g.beginPath();
                    g.rect(Math.min(x1, x2), Math.min(yTop, yBot), Math.max(2, Math.abs(x2 - x1)), Math.max(1, Math.abs(yBot - yTop)));
                    g.fill({ color: clr, alpha: isActive ? 0.12 : 0.05 });
                    const style = isActive ? 'solid' : 'dashed';
                    StrokeEngine.drawLine(g, x1, yTop, x2, yTop, { color: clr, width: isActive ? 1.5 : 1, alpha: isActive ? 0.8 : 0.35, style, dashLength: 4, gapLength: 3 });
                    StrokeEngine.drawLine(g, x1, yBot, x2, yBot, { color: clr, width: isActive ? 1.5 : 1, alpha: isActive ? 0.8 : 0.35, style, dashLength: 4, gapLength: 3 });
                }
            }
        }

        // 2. 5m DTFX StrictCBC Zones
        if (showDtfxZones && this.dtfxZones.length > 0) {
            if (useGpu) {
                const dtfxKey = `${renderStateKey}:${bullClr.color}:${bearClr.color}:${this.dtfxZones.length}`;
                if (this.gpuDtfxKey !== dtfxKey) {
                    if (this.gpuDtfxData.length < this.dtfxZones.length * 12) {
                        this.gpuDtfxData = new Float32Array(Math.max(256, this.dtfxZones.length * 2) * 12);
                    }
                    let idx = 0;
                    for (const dz of this.dtfxZones) {
                        const isBull = dz.direction === 1;
                        const isActive = dz.status === 'ACTIVE';
                        const off = idx * 12;
                        this.gpuDtfxData[off] = dz.startBar;
                        this.gpuDtfxData[off + 1] = dz.endBar;
                        this.gpuDtfxData[off + 2] = dz.top;
                        this.gpuDtfxData[off + 3] = dz.bot;
                        this.gpuDtfxData[off + 4] = isBull ? bR : rR;
                        this.gpuDtfxData[off + 5] = isBull ? bG : rG;
                        this.gpuDtfxData[off + 6] = isBull ? bB : rB;
                        this.gpuDtfxData[off + 7] = isActive ? 0.16 : 0.06;
                        this.gpuDtfxData[off + 8] = isActive ? 0.9 : 0.35;
                        this.gpuDtfxData[off + 9] = isActive ? 1.2 : 0.8;
                        this.gpuDtfxData[off + 10] = isActive ? 0.0 : 1.0;
                        this.gpuDtfxData[off + 11] = 0;
                        idx++;
                    }
                    this.gpuDtfxCount = idx;
                    this.gpuDtfxKey = dtfxKey;
                }
                (r as any).drawGPUZoneBoxes(`${this.id}_DTFX_ZONES`, this.gpuDtfxData, this.gpuDtfxCount, this.gpuDtfxKey, layout);
            } else {
                for (const dz of this.dtfxZones) {
                    if (dz.endBar < visStart || dz.startBar > visEnd) continue;
                    const x1 = r.getCandleCenterX(dz.startBar);
                    const x2 = r.getCandleCenterX(dz.endBar);
                    if (x2 < -20 || x1 > layout.chartWidth + 20) continue;
                    const yTop = r.priceToY(dz.top);
                    const yBot = r.priceToY(dz.bot);
                    const clr = dz.direction === 1 ? bullClr.color : bearClr.color;
                    const isActive = dz.status === 'ACTIVE';

                    g.beginPath();
                    g.rect(Math.min(x1, x2), Math.min(yTop, yBot), Math.max(2, Math.abs(x2 - x1)), Math.max(1, Math.abs(yBot - yTop)));
                    g.fill({ color: clr, alpha: isActive ? 0.16 : 0.06 });
                    StrokeEngine.drawLine(g, x1, yTop, x2, yTop, { color: clr, width: isActive ? 1.2 : 0.8, alpha: isActive ? 0.9 : 0.35, style: isActive ? 'solid' : 'dashed', dashLength: 3, gapLength: 3 });
                    StrokeEngine.drawLine(g, x1, yBot, x2, yBot, { color: clr, width: isActive ? 1.2 : 0.8, alpha: isActive ? 0.9 : 0.35, style: isActive ? 'solid' : 'dashed', dashLength: 3, gapLength: 3 });
                }
            }

            // Viewport-culled 0.5 fib mitigation lines for active DTFX zones
            for (const dz of this.dtfxZones) {
                if (dz.status !== 'ACTIVE' || dz.endBar < visStart || dz.startBar > visEnd) continue;
                const x1 = r.getCandleCenterX(dz.startBar);
                const x2 = r.getCandleCenterX(dz.endBar);
                if (x2 < -20 || x1 > layout.chartWidth + 20) continue;
                const yMid = r.priceToY(dz.fib05);
                if (yMid < 0 || yMid > layout.mainChartHeight) continue;
                const clr = dz.direction === 1 ? bullClr.color : bearClr.color;
                StrokeEngine.drawLine(g, x1, yMid, x2, yMid, { color: clr, width: 1, alpha: 0.55, style: 'dashed', dashLength: 3, gapLength: 3 });
            }
        }

        // Prepare pooled BitmapText containers
        const canDrawLabels = Boolean((r as any).isInitialized && (r as any).indicatorMainContainer);
        if (canDrawLabels) {
            if (!this.labelContainer) this.labelContainer = new Container();
            if (this.labelContainer.parent !== r.indicatorMainContainer) {
                if (this.labelContainer.parent) this.labelContainer.parent.removeChild(this.labelContainer);
                r.indicatorMainContainer.addChild(this.labelContainer);
            }
            if (!this.pbLabelContainer) this.pbLabelContainer = new Container();
            if (this.pbLabelContainer.parent !== this.labelContainer) {
                if (this.pbLabelContainer.parent) this.pbLabelContainer.parent.removeChild(this.pbLabelContainer);
                this.labelContainer.addChild(this.pbLabelContainer);
            }
            this.labelContainer.visible = true;
            this.pbLabelContainer.visible = true;
        }

        // 3. Deep vs Shallow Pullback Zones + 0.618 + -0.27/-0.618 target box
        let pbLblIdx = 0;
        if (showPullbackZones && this.pullbackZones.length > 0) {
            if (useGpu) {
                const dR = ((deepClr.color >> 16) & 0xff) / 255;
                const dG = ((deepClr.color >> 8) & 0xff) / 255;
                const dB = (deepClr.color & 0xff) / 255;
                const sR = ((shallowClr.color >> 16) & 0xff) / 255;
                const sG = ((shallowClr.color >> 8) & 0xff) / 255;
                const sB = (shallowClr.color & 0xff) / 255;
                const pbGpuKey = `${renderStateKey}:${deepClr.color}:${shallowClr.color}:${showPullbackHistory}:${pbAlpha}:${this.pullbackZones.length}`;

                if (this.gpuPbKey !== pbGpuKey) {
                    if (this.gpuPbData.length < this.pullbackZones.length * 12) {
                        this.gpuPbData = new Float32Array(Math.max(128, this.pullbackZones.length * 2) * 12);
                    }
                    let idx = 0;
                    for (const pz of this.pullbackZones) {
                        if (!showPullbackHistory && pz.status !== 'ACTIVE') continue;
                        const isDeep = pz.mode === 'DEEP';
                        const isActive = pz.status === 'ACTIVE';
                        const off = idx * 12;
                        this.gpuPbData[off] = pz.startBar;
                        this.gpuPbData[off + 1] = pz.endBar;
                        this.gpuPbData[off + 2] = pz.top;
                        this.gpuPbData[off + 3] = pz.bot;
                        this.gpuPbData[off + 4] = isDeep ? dR : sR;
                        this.gpuPbData[off + 5] = isDeep ? dG : sG;
                        this.gpuPbData[off + 6] = isDeep ? dB : sB;
                        this.gpuPbData[off + 7] = isActive ? pbAlpha : pbAlpha * 0.4;
                        this.gpuPbData[off + 8] = isActive ? 0.85 : 0.4;
                        this.gpuPbData[off + 9] = isActive ? 1.5 : 1.0;
                        this.gpuPbData[off + 10] = isActive ? 0.0 : 1.0;
                        this.gpuPbData[off + 11] = 0;
                        idx++;
                    }
                    this.gpuPbCount = idx;
                    this.gpuPbKey = pbGpuKey;
                }
                (r as any).drawGPUZoneBoxes(`${this.id}_PB_ZONES`, this.gpuPbData, this.gpuPbCount, this.gpuPbKey, layout);
            }

            for (const pz of this.pullbackZones) {
                if (!showPullbackHistory && pz.status !== 'ACTIVE') continue;
                if (pz.endBar < visStart || pz.startBar > visEnd) continue;
                const x1 = r.getCandleCenterX(pz.startBar);
                const x2 = r.getCandleCenterX(pz.endBar);
                if (x2 < -20 || x1 > layout.chartWidth + 20) continue;

                const isDeep = pz.mode === 'DEEP';
                const clr = isDeep ? deepClr.color : shallowClr.color;
                const isActive = pz.status === 'ACTIVE';
                const yTop = r.priceToY(pz.top);
                const yBot = r.priceToY(pz.bot);

                if (!useGpu) {
                    g.beginPath();
                    g.rect(Math.min(x1, x2), Math.min(yTop, yBot), Math.max(2, Math.abs(x2 - x1)), Math.max(1, Math.abs(yBot - yTop)));
                    g.fill({ color: clr, alpha: isActive ? pbAlpha : pbAlpha * 0.4 });
                    const style = isActive ? 'solid' : 'dashed';
                    StrokeEngine.drawLine(g, x1, yTop, x2, yTop, { color: clr, width: isActive ? 1.5 : 1, alpha: isActive ? 0.85 : 0.4, style, dashLength: 4, gapLength: 3 });
                    StrokeEngine.drawLine(g, x1, yBot, x2, yBot, { color: clr, width: isActive ? 1.5 : 1, alpha: isActive ? 0.85 : 0.4, style, dashLength: 4, gapLength: 3 });
                }

                if (pz.mid618 !== null) {
                    const y618 = r.priceToY(pz.mid618);
                    if (y618 >= 0 && y618 <= layout.mainChartHeight) {
                        StrokeEngine.drawLine(g, x1, y618, x2, y618, { color: clr, width: 1, alpha: isActive ? 0.75 : 0.35, style: 'dashed', dashLength: 3, gapLength: 3 });
                    }
                }

                if (showFibTargets && isActive) {
                    const y27 = r.priceToY(pz.ext27);
                    const y618 = r.priceToY(pz.ext618);
                    const tRight = Math.min(x2, x1 + sp * 12);
                    g.beginPath();
                    g.rect(x1, Math.min(y27, y618), Math.max(4, tRight - x1), Math.max(1, Math.abs(y618 - y27)));
                    g.fill({ color: 0x9E9E9E, alpha: 0.12 });
                    StrokeEngine.drawLine(g, x1, y27, tRight, y27, { color: 0x9E9E9E, width: 1, alpha: 0.5, style: 'dashed', dashLength: 3, gapLength: 3 });
                    StrokeEngine.drawLine(g, x1, y618, tRight, y618, { color: 0x9E9E9E, width: 1, alpha: 0.5, style: 'dashed', dashLength: 3, gapLength: 3 });
                }

                if (canDrawLabels && this.pbLabelContainer) {
                    const lbl = this.allocLabel(this.pbLabelPool, this.pbLabelContainer, pbLblIdx, 1, 1);
                    lbl.text = isDeep ? 'DEEP PB (0.50-0.786)' : 'SHALLOW PB (0.382-0.50)';
                    lbl.tint = clr;
                    lbl.alpha = isActive ? 0.95 : 0.55;
                    lbl.x = Math.min(x2, layout.chartWidth - 4);
                    lbl.y = Math.max(12, Math.min(yTop, yBot) - 2);
                    lbl.visible = true;
                    pbLblIdx++;
                }
            }
        }
        for (let k = pbLblIdx; k < this.pbLabelPool.length; k++) {
            this.pbLabelPool[k].visible = false;
        }

        // 4. Protected High/Low Step Line, BOS/MSS & Swing Count labels, Red S5+ STOP badges, Directional Arrows & 5m -> 5m Flips
        let mainLblIdx = 0;
        const stopRedClr = 0xF23645;

        const drawStopBadge = (cx: number, cy: number, rad = 6) => {
            const k = rad * 0.41421356; // tan(22.5 deg)
            g.beginPath();
            g.moveTo(cx - k, cy - rad)
                .lineTo(cx + k, cy - rad)
                .lineTo(cx + rad, cy - k)
                .lineTo(cx + rad, cy + k)
                .lineTo(cx + k, cy + rad)
                .lineTo(cx - k, cy + rad)
                .lineTo(cx - rad, cy + k)
                .lineTo(cx - rad, cy - k)
                .closePath();
            g.fill({ color: stopRedClr, alpha: 0.95 });

            const xr = rad * 0.48;
            g.beginPath();
            g.moveTo(cx - xr, cy - xr).lineTo(cx + xr, cy + xr);
            g.moveTo(cx + xr, cy - xr).lineTo(cx - xr, cy + xr);
            g.stroke({ color: 0xFFFFFF, width: 1.5, alpha: 0.98 });
        };

        const drawDirectionArrow = (cx: number, cy: number, dir: 1 | -1, size: number, clr: number) => {
            const halfW = size * 0.8;
            g.beginPath();
            if (dir === 1) {
                g.moveTo(cx, cy - size)
                    .lineTo(cx + halfW, cy + size * 0.65)
                    .lineTo(cx - halfW, cy + size * 0.65)
                    .closePath();
            } else {
                g.moveTo(cx, cy + size)
                    .lineTo(cx + halfW, cy - size * 0.65)
                    .lineTo(cx - halfW, cy - size * 0.65)
                    .closePath();
            }
            g.fill({ color: clr, alpha: 0.95 });
        };

        // 4a. Protected High / Protected Low causal step-trail line + ▲/▼ Direction Signal at the Protected Line candle
        if ((showProtectedLine || showDirectionSignals) && this.protectedTrailSegments.length > 0) {
            let prevDrawnSeg: ChronosProtectedTrailSegment | null = null;
            for (const seg of this.protectedTrailSegments) {
                if (seg.endBar < visStart || seg.startBar > visEnd) {
                    prevDrawnSeg = seg;
                    continue;
                }
                const x1 = r.getCandleCenterX(seg.startBar);
                const x2 = r.getCandleCenterX(seg.endBar);
                if (Math.max(x1, x2) < -20 || Math.min(x1, x2) > layout.chartWidth + 20) {
                    prevDrawnSeg = seg;
                    continue;
                }
                const y = r.priceToY(seg.price);
                if (y < 0 || y > layout.mainChartHeight) {
                    prevDrawnSeg = seg;
                    continue;
                }
                const clr = seg.dir === 1 ? bullClr.color : bearClr.color;
                const isActive = seg.status === 'ACTIVE';

                if (showProtectedLine) {
                    if (prevDrawnSeg && prevDrawnSeg.status !== 'GAP_RESET' && prevDrawnSeg.endBar >= visStart && prevDrawnSeg.endBar <= visEnd) {
                        const yPrev = r.priceToY(prevDrawnSeg.price);
                        const xStep = r.getCandleCenterX(prevDrawnSeg.endBar);
                        if (yPrev >= 0 && yPrev <= layout.mainChartHeight && Math.abs(x1 - xStep) <= sp * 1.5) {
                            StrokeEngine.drawLine(g, xStep, yPrev, xStep, y, {
                                color: clr,
                                width: 1.2,
                                alpha: isActive ? 0.65 : 0.3,
                                style: 'dashed',
                                dashLength: 2,
                                gapLength: 2
                            });
                        }
                    }

                    StrokeEngine.drawLine(g, x1, y, x2, y, {
                        color: clr,
                        width: isActive ? 2.0 : 1.3,
                        alpha: isActive ? 0.92 : 0.45,
                        style: isActive ? 'solid' : 'dashed',
                        dashLength: 4,
                        gapLength: 3
                    });
                }

                if (showDirectionSignals && seg.startBar >= visStart && seg.startBar <= visEnd && x1 >= -20 && x1 <= layout.chartWidth + 20) {
                    const arrowY = seg.dir === 1
                        ? Math.min(layout.mainChartHeight - 8, y + 6)
                        : Math.max(8, y - 6);
                    drawDirectionArrow(x1, arrowY, seg.dir, 5.5, clr);
                }

                prevDrawnSeg = seg;
            }
        }

        // 4b. BOS/MSS lines, Swing Counts (S1..S4, red S5+ STOP)
        for (const bl of this.phlBreakLabels) {
            if (bl.barIndex < visStart || bl.sourceBarIndex > visEnd) continue;
            const x1 = r.getCandleCenterX(bl.sourceBarIndex);
            const x2 = r.getCandleCenterX(bl.barIndex);
            if (Math.max(x1, x2) < -20 || Math.min(x1, x2) > layout.chartWidth + 20) continue;
            const y = r.priceToY(bl.price);
            if (y < 0 || y > layout.mainChartHeight) continue;
            const clr = bl.dir === 1 ? bullClr.color : bearClr.color;

            StrokeEngine.drawLine(g, x1, y, x2, y, {
                color: clr,
                width: bl.breakType === 'MSS' ? 1.5 : 1,
                alpha: 0.85,
                style: 'dashed',
                dashLength: 4,
                gapLength: 3
            });

            if (bl.isExhaustion) {
                const yStop = bl.dir === 1 ? Math.max(12, y - 9) : Math.min(layout.mainChartHeight - 12, y + 9);
                if (x2 >= -20 && x2 <= layout.chartWidth + 20) {
                    drawStopBadge(x2, yStop, 5.5);
                }
            }

            if (showSwingCounts && canDrawLabels && this.labelContainer) {
                const lbl = this.allocLabel(this.labelPool, this.labelContainer, mainLblIdx, 0.5, bl.dir === 1 ? 1 : 0);
                lbl.text = bl.isExhaustion
                    ? `${bl.breakType} ${formatSwingTag(bl.swingCount)} STOP NO TRADE (S5+)`
                    : `${bl.breakType} ${formatSwingTag(bl.swingCount)}`;
                lbl.tint = bl.isExhaustion ? stopRedClr : clr;
                lbl.alpha = 0.95;
                lbl.x = Math.max(20, Math.min(layout.chartWidth - 20, (x1 + x2) * 0.5));
                lbl.y = bl.dir === 1 ? Math.max(12, y - 3) : Math.min(layout.mainChartHeight - 12, y + 3);
                lbl.visible = true;
                mainLblIdx++;
            }
        }

        // 4c. 5m -> 5m Flip diamond badges, directional entry arrows, red S5+ STOP badges, and labels
        if (this.flips.length > 0) {
            g.beginPath();
            let hasBullDiamonds = false;
            for (const fl of this.flips) {
                if (fl.dir !== 1 || fl.blockedReason === 'EXHAUSTION_S5_PLUS' || fl.barIndex < visStart || fl.barIndex > visEnd) continue;
                const fx = r.getCandleCenterX(fl.barIndex);
                const fy = r.priceToY(fl.entryPrice);
                if (fy < 0 || fy > layout.mainChartHeight) continue;
                const rad = fl.isFirstFlipForZone ? 5.5 : 3.5;
                g.moveTo(fx, fy - rad).lineTo(fx + rad, fy).lineTo(fx, fy + rad).lineTo(fx - rad, fy).closePath();
                hasBullDiamonds = true;
            }
            if (hasBullDiamonds) g.fill({ color: bullClr.color, alpha: 0.95 });

            g.beginPath();
            let hasBearDiamonds = false;
            for (const fl of this.flips) {
                if (fl.dir !== -1 || fl.blockedReason === 'EXHAUSTION_S5_PLUS' || fl.barIndex < visStart || fl.barIndex > visEnd) continue;
                const fx = r.getCandleCenterX(fl.barIndex);
                const fy = r.priceToY(fl.entryPrice);
                if (fy < 0 || fy > layout.mainChartHeight) continue;
                const rad = fl.isFirstFlipForZone ? 5.5 : 3.5;
                g.moveTo(fx, fy - rad).lineTo(fx + rad, fy).lineTo(fx, fy + rad).lineTo(fx - rad, fy).closePath();
                hasBearDiamonds = true;
            }
            if (hasBearDiamonds) g.fill({ color: bearClr.color, alpha: 0.95 });

            for (const fl of this.flips) {
                if (fl.barIndex < visStart || fl.barIndex > visEnd) continue;
                const fx = r.getCandleCenterX(fl.barIndex);
                const fy = r.priceToY(fl.entryPrice);
                if (fx < -20 || fx > layout.chartWidth + 20 || fy < 0 || fy > layout.mainChartHeight) continue;

                if (fl.blockedReason === 'EXHAUSTION_S5_PLUS') {
                    drawStopBadge(fx, fy, 6.5);
                } else if (showDirectionSignals && fl.blockedReason === null) {
                    const clr = fl.dir === 1 ? bullClr.color : bearClr.color;
                    const arrowY = fl.dir === 1
                        ? Math.min(layout.mainChartHeight - 10, fy + 11)
                        : Math.max(10, fy - 11);
                    drawDirectionArrow(fx, arrowY, fl.dir, 5.0, clr);
                }
            }

            if (canDrawLabels && this.labelContainer) {
                for (const fl of this.flips) {
                    if (fl.barIndex < visStart || fl.barIndex > visEnd) continue;
                    const fx = r.getCandleCenterX(fl.barIndex);
                    const fy = r.priceToY(fl.entryPrice);
                    if (fx < -20 || fx > layout.chartWidth + 20 || fy < 0 || fy > layout.mainChartHeight) continue;

                    const badge = fl.isFirstFlipForZone ? 'A+ FLIP' : `RPT #${fl.flipIndexInZone}`;
                    const warnTxt = showAntiPatternWarnings && fl.hasAntiPatternWarning
                        ? ` [!50% ${fl.antiPatternFlags[0]}]`
                        : '';
                    const lbl = this.allocLabel(this.labelPool, this.labelContainer, mainLblIdx, 0.5, fl.dir === 1 ? 0 : 1);
                    if (fl.blockedReason === 'EXHAUSTION_S5_PLUS') {
                        lbl.text = `STOP NO TRADE (S5+) ${badge} ${fl.sessionTag}`;
                        lbl.tint = stopRedClr;
                        lbl.alpha = 1.0;
                    } else if (fl.blockedReason === 'WAIT_FOR_BOS' || fl.blockedReason === 'WAIT_FOR_S1_MSS' || fl.blockedReason === 'WEEKEND') {
                        const blk = fl.blockedReason === 'WAIT_FOR_BOS' ? 'WAIT BOS' : fl.blockedReason === 'WAIT_FOR_S1_MSS' ? 'S2+ SKIP' : 'WEEKEND';
                        lbl.text = `${badge} ${formatSwingTag(fl.swingCount)} [${blk}] ${fl.sessionTag}${warnTxt}`;
                        lbl.tint = fl.dir === 1 ? bullClr.color : bearClr.color;
                        lbl.alpha = 0.65;
                    } else {
                        lbl.text = `${badge} ${formatSwingTag(fl.swingCount)} ${fl.sessionTag}${warnTxt}`;
                        lbl.tint = fl.hasAntiPatternWarning && showAntiPatternWarnings
                            ? 0xFFB300
                            : (fl.dir === 1 ? bullClr.color : bearClr.color);
                        lbl.alpha = fl.isFirstFlipForZone ? 1.0 : 0.78;
                    }
                    lbl.x = fx;
                    lbl.y = fl.dir === 1 ? Math.min(layout.mainChartHeight - 12, fy + 18) : Math.max(12, fy - 18);
                    lbl.visible = true;
                    mainLblIdx++;
                }
            }
        }

        // 5. History Trades & Active Trades (GPU instanced box layer `${this.id}_TRADE_BOXES` + Canvas fallback)
        const activeRightBar = r.dataStore.length - 1 + 4;
        const histCount = showHistoryTrades ? this.historyTrades.length : 0;
        const actCount = showActiveTrades ? this.activeTrades.length : 0;
        const totalBoxCount = (histCount + actCount) * 2;

        if (useGpu) {
            if (totalBoxCount > 0 || this.gpuTradeCount > 0) {
                const tradeGpuKey = `${renderStateKey}:${bullClr.color}:${bearClr.color}:${showHistoryTrades}:${showActiveTrades}:${histCount}:${actCount}`;
                if (this.gpuTradeKey !== tradeGpuKey) {
                    if (this.gpuTradeData.length < totalBoxCount * 12) {
                        this.gpuTradeData = new Float32Array(Math.max(128, totalBoxCount * 2) * 12);
                    }
                    let idx = 0;

                    if (showHistoryTrades) {
                        for (const ht of this.historyTrades) {
                            const tpAlpha = ht.status === 'TP_HIT' ? 0.14 : 0.06;
                            const tpBorder = ht.status === 'TP_HIT' ? 0.55 : 0.25;
                            const offTp = idx * 12;
                            this.gpuTradeData[offTp] = ht.entryBar;
                            this.gpuTradeData[offTp + 1] = ht.exitBarIndex;
                            this.gpuTradeData[offTp + 2] = Math.max(ht.entryPrice, ht.tpPrice);
                            this.gpuTradeData[offTp + 3] = Math.min(ht.entryPrice, ht.tpPrice);
                            this.gpuTradeData[offTp + 4] = bR;
                            this.gpuTradeData[offTp + 5] = bG;
                            this.gpuTradeData[offTp + 6] = bB;
                            this.gpuTradeData[offTp + 7] = tpAlpha;
                            this.gpuTradeData[offTp + 8] = tpBorder;
                            this.gpuTradeData[offTp + 9] = 1.0;
                            this.gpuTradeData[offTp + 10] = 1.0;
                            this.gpuTradeData[offTp + 11] = 0;
                            idx++;

                            const slAlpha = ht.status === 'SL_HIT' ? 0.14 : 0.06;
                            const slBorder = ht.status === 'SL_HIT' ? 0.55 : 0.25;
                            const offSl = idx * 12;
                            this.gpuTradeData[offSl] = ht.entryBar;
                            this.gpuTradeData[offSl + 1] = ht.exitBarIndex;
                            this.gpuTradeData[offSl + 2] = Math.max(ht.entryPrice, ht.slPrice);
                            this.gpuTradeData[offSl + 3] = Math.min(ht.entryPrice, ht.slPrice);
                            this.gpuTradeData[offSl + 4] = rR;
                            this.gpuTradeData[offSl + 5] = rG;
                            this.gpuTradeData[offSl + 6] = rB;
                            this.gpuTradeData[offSl + 7] = slAlpha;
                            this.gpuTradeData[offSl + 8] = slBorder;
                            this.gpuTradeData[offSl + 9] = 1.0;
                            this.gpuTradeData[offSl + 10] = 1.0;
                            this.gpuTradeData[offSl + 11] = 0;
                            idx++;
                        }
                    }

                    if (showActiveTrades) {
                        for (const at of this.activeTrades) {
                            const fillA = at.isPendingEntry ? 0.12 : 0.18;
                            const dashed = at.isPendingEntry ? 1.0 : 0.0;
                            const offTp = idx * 12;
                            this.gpuTradeData[offTp] = at.entryBar;
                            this.gpuTradeData[offTp + 1] = activeRightBar;
                            this.gpuTradeData[offTp + 2] = Math.max(at.entryPrice, at.tpPrice);
                            this.gpuTradeData[offTp + 3] = Math.min(at.entryPrice, at.tpPrice);
                            this.gpuTradeData[offTp + 4] = bR;
                            this.gpuTradeData[offTp + 5] = bG;
                            this.gpuTradeData[offTp + 6] = bB;
                            this.gpuTradeData[offTp + 7] = fillA;
                            this.gpuTradeData[offTp + 8] = 0.85;
                            this.gpuTradeData[offTp + 9] = 1.2;
                            this.gpuTradeData[offTp + 10] = dashed;
                            this.gpuTradeData[offTp + 11] = 0;
                            idx++;

                            const offSl = idx * 12;
                            this.gpuTradeData[offSl] = at.entryBar;
                            this.gpuTradeData[offSl + 1] = activeRightBar;
                            this.gpuTradeData[offSl + 2] = Math.max(at.entryPrice, at.slPrice);
                            this.gpuTradeData[offSl + 3] = Math.min(at.entryPrice, at.slPrice);
                            this.gpuTradeData[offSl + 4] = rR;
                            this.gpuTradeData[offSl + 5] = rG;
                            this.gpuTradeData[offSl + 6] = rB;
                            this.gpuTradeData[offSl + 7] = fillA;
                            this.gpuTradeData[offSl + 8] = 0.85;
                            this.gpuTradeData[offSl + 9] = 1.2;
                            this.gpuTradeData[offSl + 10] = dashed;
                            this.gpuTradeData[offSl + 11] = 0;
                            idx++;
                        }
                    }

                    this.gpuTradeCount = idx;
                    this.gpuTradeKey = tradeGpuKey;
                }
                (r as any).drawGPUZoneBoxes(`${this.id}_TRADE_BOXES`, this.gpuTradeData, this.gpuTradeCount, this.gpuTradeKey, layout);
            }
        }

        // History Trades overlays (Canvas box fallback + diagonal connector + pooled outcome tag)
        if (showHistoryTrades && this.historyTrades.length > 0) {
            for (const ht of this.historyTrades) {
                if (ht.exitBarIndex < visStart || ht.entryBar > visEnd) continue;
                const xEntry = r.getCandleCenterX(ht.entryBar);
                const xExit = r.getCandleCenterX(ht.exitBarIndex);
                if (Math.max(xEntry, xExit) < -20 || Math.min(xEntry, xExit) > layout.chartWidth + 20) continue;

                const yEntry = r.priceToY(ht.entryPrice);
                const yTp = r.priceToY(ht.tpPrice);
                const ySl = r.priceToY(ht.slPrice);
                const yExit = r.priceToY(ht.exitPrice);

                if (!useGpu) {
                    const boxX = Math.min(xEntry, xExit);
                    const boxW = Math.max(2, Math.abs(xExit - xEntry));

                    g.beginPath();
                    g.rect(boxX, Math.min(yEntry, yTp), boxW, Math.max(1, Math.abs(yTp - yEntry)));
                    g.fill({ color: bullClr.color, alpha: ht.status === 'TP_HIT' ? 0.14 : 0.06 });
                    StrokeEngine.drawLine(g, xEntry, yTp, xExit, yTp, { color: bullClr.color, width: 1, alpha: ht.status === 'TP_HIT' ? 0.6 : 0.28, style: 'dashed', dashLength: 3, gapLength: 3 });

                    g.beginPath();
                    g.rect(boxX, Math.min(yEntry, ySl), boxW, Math.max(1, Math.abs(ySl - yEntry)));
                    g.fill({ color: bearClr.color, alpha: ht.status === 'SL_HIT' ? 0.14 : 0.06 });
                    StrokeEngine.drawLine(g, xEntry, ySl, xExit, ySl, { color: bearClr.color, width: 1, alpha: ht.status === 'SL_HIT' ? 0.6 : 0.28, style: 'dashed', dashLength: 3, gapLength: 3 });
                }

                const connClr = ht.status === 'TP_HIT'
                    ? bullClr.color
                    : ht.status === 'SL_HIT'
                        ? bearClr.color
                        : 0x9E9E9E;
                StrokeEngine.drawLine(g, xEntry, yEntry, xExit, yExit, {
                    color: connClr,
                    width: 1.2,
                    alpha: 0.85,
                    style: 'dashed',
                    dashLength: 3,
                    gapLength: 3
                });

                if (canDrawLabels && this.labelContainer) {
                    const sign = ht.realizedR >= 0 ? '+' : '';
                    const outcomeText = ht.status === 'TP_HIT'
                        ? `✓ TP ${sign}${ht.realizedR.toFixed(1)}R`
                        : ht.status === 'SL_HIT'
                            ? `✕ SL ${sign}${ht.realizedR.toFixed(1)}R`
                            : `GAP ${sign}${ht.realizedR.toFixed(1)}R`;
                    const lbl = this.allocLabel(this.labelPool, this.labelContainer, mainLblIdx, 0.5, ht.realizedR >= 0 ? 1 : 0);
                    lbl.text = outcomeText;
                    lbl.tint = connClr;
                    lbl.alpha = 0.95;
                    lbl.x = Math.max(20, Math.min(layout.chartWidth - 20, xExit));
                    lbl.y = ht.realizedR >= 0
                        ? Math.max(12, yExit - 4)
                        : Math.min(layout.mainChartHeight - 12, yExit + 4);
                    lbl.visible = true;
                    mainLblIdx++;
                }
            }
        }

        // Active Trades overlays (Canvas box fallback + entry line + pooled LIVE/PENDING label)
        if (showActiveTrades && this.activeTrades.length > 0) {
            for (const at of this.activeTrades) {
                if (activeRightBar < visStart || at.entryBar > visEnd) continue;
                const xEntry = r.getCandleCenterX(at.entryBar);
                const xEnd = r.getCandleCenterX(activeRightBar);
                if (xEnd < -20 || xEntry > layout.chartWidth + 20) continue;

                const yEntry = r.priceToY(at.entryPrice);
                const yTp = r.priceToY(at.tpPrice);
                const ySl = r.priceToY(at.slPrice);

                if (!useGpu) {
                    const boxX = Math.min(xEntry, xEnd);
                    const boxW = Math.max(4, Math.abs(xEnd - xEntry));
                    const fillA = at.isPendingEntry ? 0.12 : 0.18;
                    const borderStyle = at.isPendingEntry ? 'dashed' : 'solid';

                    g.beginPath();
                    g.rect(boxX, Math.min(yEntry, yTp), boxW, Math.max(1, Math.abs(yTp - yEntry)));
                    g.fill({ color: bullClr.color, alpha: fillA });
                    StrokeEngine.drawLine(g, xEntry, yTp, xEnd, yTp, { color: bullClr.color, width: 1.2, alpha: 0.85, style: borderStyle, dashLength: 3, gapLength: 3 });

                    g.beginPath();
                    g.rect(boxX, Math.min(yEntry, ySl), boxW, Math.max(1, Math.abs(ySl - yEntry)));
                    g.fill({ color: bearClr.color, alpha: fillA });
                    StrokeEngine.drawLine(g, xEntry, ySl, xEnd, ySl, { color: bearClr.color, width: 1.2, alpha: 0.85, style: borderStyle, dashLength: 3, gapLength: 3 });
                }

                if (yEntry >= 0 && yEntry <= layout.mainChartHeight) {
                    StrokeEngine.drawLine(g, xEntry, yEntry, xEnd, yEntry, {
                        color: 0xE0E0E0,
                        width: 1.2,
                        alpha: 0.9,
                        style: at.isPendingEntry ? 'dashed' : 'solid',
                        dashLength: 3,
                        gapLength: 3
                    });
                }

                if (canDrawLabels && this.labelContainer) {
                    const sideTxt = at.dir === 1 ? 'LONG' : 'SHORT';
                    const prefix = at.isPendingEntry ? 'PENDING' : 'ACTIVE';
                    const rSign = at.liveR >= 0 ? '+' : '';
                    const lbl = this.allocLabel(this.labelPool, this.labelContainer, mainLblIdx, 1, 1);
                    lbl.text = `${prefix} ${sideTxt} | Qty:${at.risk.positionSize.toFixed(2)} | ${rSign}${at.liveR.toFixed(2)}R`;
                    lbl.tint = at.liveR >= 0 ? bullClr.color : bearClr.color;
                    lbl.alpha = 1.0;
                    lbl.x = Math.min(layout.chartWidth - 6, xEnd);
                    lbl.y = Math.max(12, Math.min(layout.mainChartHeight - 12, yEntry - 4));
                    lbl.visible = true;
                    mainLblIdx++;
                }
            }
        }

        for (let k = mainLblIdx; k < this.labelPool.length; k++) {
            this.labelPool[k].visible = false;
        }
    }

    public override getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number) {
        if (!this.isSupportedTimeframe) {
            return { label: this.name, valueStr: 'Requires 1m or 5m chart', valueColor: defaultTextClr };
        }
        if (idx < 0 || idx >= ds.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }

        const bullClr = parseColor(this.getParam('bullColor', '#089981'));
        const bearClr = parseColor(this.getParam('bearColor', '#F23645'));
        const dir = this.barDirections[idx];
        const sw = this.barSwingCounts[idx];
        const swTag = sw > 0 ? ` ${formatSwingTag(sw)}` : '';
        const flipAtBar = this.flips.find(f => f.barIndex === idx);

        const { wins, losses, totalNetR, totalTrades } = this.tradeSummary;
        const netSign = totalNetR >= 0 ? '+' : '';
        const summaryStr = (totalTrades > 0 || this.activeTrades.length > 0)
            ? ` | ${wins}W/${losses}L | ${netSign}${totalNetR.toFixed(1)}R`
            : '';

        if (flipAtBar) {
            if (flipAtBar.blockedReason === 'EXHAUSTION_S5_PLUS') {
                return {
                    label: this.name,
                    valueStr: `STOP NO TRADE (S5+)${swTag} ${flipAtBar.sessionTag}${summaryStr}`,
                    valueColor: 0xF23645
                };
            }
            const tag = flipAtBar.isFirstFlipForZone ? 'A+ 1st Flip' : `Repeat Flip #${flipAtBar.flipIndexInZone}`;
            const waitTag = flipAtBar.blockedReason === 'WAIT_FOR_BOS'
                ? ' [WAIT BOS]'
                : flipAtBar.blockedReason === 'WAIT_FOR_S1_MSS'
                    ? ' [S2+ SKIP]'
                    : flipAtBar.blockedReason === 'WEEKEND'
                        ? ' [WEEKEND]'
                        : '';
            const sizeStr = `Qty:${flipAtBar.risk.positionSize.toFixed(2)}${flipAtBar.risk.sizeDown50Pct ? ' (50%)' : ''}`;
            return {
                label: this.name,
                valueStr: `${tag}${swTag}${waitTag} ${flipAtBar.sessionTag} ${sizeStr}${summaryStr}`,
                valueColor: flipAtBar.dir === 1 ? bullClr : bearClr
            };
        }

        const activeTrade = this.activeTrades.find(t => idx >= t.entryBar);
        if (activeTrade) {
            const sideTxt = activeTrade.dir === 1 ? 'LONG' : 'SHORT';
            const prefix = activeTrade.isPendingEntry ? 'PENDING' : 'ACTIVE';
            const rSign = activeTrade.liveR >= 0 ? '+' : '';
            return {
                label: this.name,
                valueStr: `${prefix} ${sideTxt} ${rSign}${activeTrade.liveR.toFixed(2)}R | Qty:${activeTrade.risk.positionSize.toFixed(2)}${summaryStr}`,
                valueColor: activeTrade.liveR >= 0 ? bullClr : bearClr
            };
        }

        const warnCount = this.barAntiPatternCounts[idx];
        const warnStr = warnCount > 0 ? ` [!${warnCount}]` : '';
        const pbActive = this.pullbackZones.find(p => idx >= p.startBar && idx <= p.endBar);
        const pbStr = pbActive ? ` ${pbActive.mode}` : '';
        const riskStr = (idx === ds.length - 1 && this.latestRisk)
            ? ` Qty:${this.latestRisk.positionSize.toFixed(2)}${this.latestRisk.sizeDown50Pct ? ' (50%)' : ''}`
            : '';

        const dirLabel = dir === 1 ? 'Bull 5m' : dir === -1 ? 'Bear 5m' : 'Neutral';
        return {
            label: this.name,
            valueStr: `${dirLabel}${swTag}${pbStr} ${this.latestSessionTag}${warnStr}${riskStr}${summaryStr}`,
            valueColor: dir === 1 ? bullClr : dir === -1 ? bearClr : defaultTextClr
        };
    }

    public override destroy(): void {
        if (this.pbLabelContainer) {
            this.pbLabelContainer.destroy({ children: true });
            this.pbLabelContainer = null;
        }
        if (this.labelContainer) {
            this.labelContainer.destroy({ children: true });
            this.labelContainer = null;
        }
        this.labelPool = [];
        this.pbLabelPool = [];
        this.clearOutputs();
        this.barDirections = new Int8Array(0);
        this.barSwingCounts = new Uint8Array(0);
        this.barAntiPatternCounts = new Uint8Array(0);
        this.gpuPhlData = new Float32Array(0);
        this.gpuDtfxData = new Float32Array(0);
        this.gpuPbData = new Float32Array(0);
        this.gpuTradeData = new Float32Array(0);
        super.destroy();
    }
}
