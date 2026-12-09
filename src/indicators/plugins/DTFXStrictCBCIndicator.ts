import { BaseIndicator, parseColorAndAlpha, parseColor, type IndicatorLayout } from '../Indicator';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import { stepStrictCBCWithReset } from '../mlr1/teachers/StrategyEventTypes';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5,
    type DTFXStrictCBCConfig,
    type DTFXStrictCBCTimeframe
} from '../mlr1/teachers/DTFXStrictCBCTeacher';
import {
    createDefaultPHLConfig,
    createDefaultPHLV4Config,
    createInitialPHLState,
    createInitialV5PHLState,
    stepPHL,
    stepPHLV5,
    type V5PHLLegContext,
    type V5PHLState
} from '../mlr1/teachers/ProtectedHighsLowsTeacher';
import { updateWilderATR } from '../mlr1/volatility/ATR';
import type { ATRPeriodState } from '../mlr1/ML1FeatureTypes';
import type { V5ZoneTimeframe } from '../mlr1/pipeline/V5OutcomeContracts';
import {
    type StrictCBCCandle,
    type StrictCBCState,
    type StrictZigZagPivot
} from './StrictCBCZigZagIndicator';
import { Graphics } from 'pixi.js';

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
    price: number;
    bar: number;
}

interface FibSlotConfig {
    slot: 1 | 2 | 3 | 4 | 5;
    enabled: boolean;
    level: number;
    style: DTFXStrictCBCLineStyle;
    bullColor: string;
    bearColor: string;
}

/**
 * DTFX Algo Zones (StrictCBC Pivot Engine)
 *
 * Ports LuxAlgo's DTFX Algo Zones to the EcoChart engine using
 * StrictCBCZigZagIndicator's causal Strict CBC state machine for swing pivots:
 * - Swing Highs confirmed on Bearish CBC Flips (close < anchorLow)
 * - Swing Lows confirmed on Bullish CBC Flips (close > anchorHigh)
 * - BOS / CHoCH -> Market Structure Shift (MSS) Zone creation
 * - 5 configurable Fib levels with solid/dashed/dotted styles & clean overlap trimming
 * - Native & Higher Timeframe (HTF) support + batched PixiJS GPU rendering
 */
export class DTFXStrictCBCIndicator extends BaseIndicator {
    public cachedPivots: StrictZigZagPivot[] = [];
    public cachedZones: DTFXStrictCBCZone[] = [];

    private lastCalculatedLength = -1;
    private lastStateHash = '';
    private gpuZoneData = new Float32Array(0);
    private gpuZoneCount = 0;
    private gpuZoneKey = '';

    // Incremental closed-bar V5 cache (keyed by immutable bit-exact closed-bar prefix snapshot, not ds.revision)
    private v5CacheKey = '';
    private v5ClosedCount = 0;
    private v5ClosedPrefixSnapshot: Float64Array | null = null;
    private lastBuildDataSnapshot: Float64Array | null = null;
    private buildDataEpoch = 0;
    private v5ClosedState = createInitialV5DTFXStrictCBCState();
    private v5ClosedPhlState: V5PHLState = createInitialV5PHLState();
    private v5ClosedPhlAtrState: ATRPeriodState | undefined;
    private v5ClosedPhlPrevClose: number | null = null;
    private v5ClosedLatestPhlLegId: string | null = null;
    private v5ClosedLegHistory: string[] = [];
    private v5ClosedIdx = 0;
    private v5ClosedPrevTime = -1;
    private v5ClosedNextId = 1;
    private v5ClosedActiveIds = new Map<string, DTFXStrictCBCZone>();
    private v5ClosedZones: DTFXStrictCBCZone[] = [];
    private v5ClosedBarMap = new Map<number, number>();

    // Per-bar telemetry buffers for crosshair inspection
    public pivotTypes: Int8Array = new Int8Array(20000);  // 1 = High, -1 = Low, 0 = None
    public pivotPrices: Float64Array = new Float64Array(20000);
    public trends: Int8Array = new Int8Array(20000);       // 1 = Bullish MSS, -1 = Bearish MSS, 0 = Neutral

    constructor() {
        super('DTFX_STRICTCBC_ZONES', 'DTFX Algo Zones (StrictCBC)');
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            // Timeframe (Strict CBC pivot resolution)
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
                options: ['Current', '1m', '3m', '5m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w', 'Custom HTF']
            },
            { id: 'customTfMins', name: 'Custom HTF Minutes', type: 'number', value: 60, min: 1, max: 43200, step: 1 },

            // Structure / Swing Points
            { id: 'showPivots', name: 'Show Swing Points', type: 'boolean', value: true },
            { id: 'pivotRadius', name: 'Swing Dot Radius', type: 'number', value: 3.5, min: 1, max: 10, step: 0.5 },
            { id: 'structureColor', name: 'Swing Point Color', type: 'color', value: '#787B86' },

            // Zones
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

            // Fib 1
            { id: 'f1Tog', name: 'Fib 1 Enabled', type: 'boolean', value: false },
            { id: 'f1Lvl', name: 'Fib 1 Level', type: 'number', value: 0, min: -5, max: 5, step: 0.05 },
            { id: 'f1Style', name: 'Fib 1 Style', type: 'select', value: '. . .', options: ['___', '- - -', '. . .'] },
            { id: 'f1BullColor', name: 'Fib 1 Bull Color', type: 'color', value: '#089981' },
            { id: 'f1BearColor', name: 'Fib 1 Bear Color', type: 'color', value: '#F23645' },

            // Fib 2
            { id: 'f2Tog', name: 'Fib 2 Enabled', type: 'boolean', value: true },
            { id: 'f2Lvl', name: 'Fib 2 Level', type: 'number', value: 0.3, min: -5, max: 5, step: 0.05 },
            { id: 'f2Style', name: 'Fib 2 Style', type: 'select', value: '- - -', options: ['___', '- - -', '. . .'] },
            { id: 'f2BullColor', name: 'Fib 2 Bull Color', type: 'color', value: '#089981' },
            { id: 'f2BearColor', name: 'Fib 2 Bear Color', type: 'color', value: '#F23645' },

            // Fib 3
            { id: 'f3Tog', name: 'Fib 3 Enabled', type: 'boolean', value: true },
            { id: 'f3Lvl', name: 'Fib 3 Level', type: 'number', value: 0.5, min: -5, max: 5, step: 0.05 },
            { id: 'f3Style', name: 'Fib 3 Style', type: 'select', value: '___', options: ['___', '- - -', '. . .'] },
            { id: 'f3BullColor', name: 'Fib 3 Bull Color', type: 'color', value: '#089981' },
            { id: 'f3BearColor', name: 'Fib 3 Bear Color', type: 'color', value: '#F23645' },

            // Fib 4
            { id: 'f4Tog', name: 'Fib 4 Enabled', type: 'boolean', value: true },
            { id: 'f4Lvl', name: 'Fib 4 Level', type: 'number', value: 0.7, min: -5, max: 5, step: 0.05 },
            { id: 'f4Style', name: 'Fib 4 Style', type: 'select', value: '- - -', options: ['___', '- - -', '. . .'] },
            { id: 'f4BullColor', name: 'Fib 4 Bull Color', type: 'color', value: '#089981' },
            { id: 'f4BearColor', name: 'Fib 4 Bear Color', type: 'color', value: '#F23645' },

            // Fib 5
            { id: 'f5Tog', name: 'Fib 5 Enabled', type: 'boolean', value: false },
            { id: 'f5Lvl', name: 'Fib 5 Level', type: 'number', value: 1, min: -5, max: 5, step: 0.05 },
            { id: 'f5Style', name: 'Fib 5 Style', type: 'select', value: '. . .', options: ['___', '- - -', '. . .'] },
            { id: 'f5BullColor', name: 'Fib 5 Bull Color', type: 'color', value: '#089981' },
            { id: 'f5BearColor', name: 'Fib 5 Bear Color', type: 'color', value: '#F23645' }
        ];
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

    protected override onParamsUpdated(): void {
        this.lastCalculatedLength = -1;
        this.lastStateHash = '';
        this.cachedPivots = [];
        this.cachedZones = [];
        this.v5CacheKey = '';
        this.v5ClosedCount = 0;
        this.v5ClosedPrefixSnapshot = null;
        this.lastBuildDataSnapshot = null;
        this.v5ClosedState = createInitialV5DTFXStrictCBCState();
        this.v5ClosedPhlState = createInitialV5PHLState();
        this.v5ClosedPhlAtrState = undefined;
        this.v5ClosedPhlPrevClose = null;
        this.v5ClosedLatestPhlLegId = null;
        this.v5ClosedIdx = 0;
        this.v5ClosedPrevTime = -1;
        this.v5ClosedNextId = 1;
        this.v5ClosedZones = [];
        this.v5ClosedActiveIds.clear();
        this.v5ClosedBarMap.clear();
        this.v5ClosedLegHistory = [];
        this.gpuZoneKey = '';
        const tf = this.getParam<string>('timeframe', 'Current');
        this.name = tf === 'Current' ? 'DTFX Algo Zones (StrictCBC)' : `DTFX Algo Zones (StrictCBC) [${tf}]`;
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

    public override reset(): void {
        this.cachedPivots = [];
        this.cachedZones = [];
        this.lastCalculatedLength = -1;
        this.lastStateHash = '';
        this.v5CacheKey = '';
        this.v5ClosedCount = 0;
        this.v5ClosedPrefixSnapshot = null;
        this.lastBuildDataSnapshot = null;
        this.v5ClosedState = createInitialV5DTFXStrictCBCState();
        this.v5ClosedPhlState = createInitialV5PHLState();
        this.v5ClosedPhlAtrState = undefined;
        this.v5ClosedPhlPrevClose = null;
        this.v5ClosedLatestPhlLegId = null;
        this.v5ClosedIdx = 0;
        this.v5ClosedPrevTime = -1;
        this.v5ClosedNextId = 1;
        this.v5ClosedZones = [];
        this.v5ClosedActiveIds.clear();
        this.v5ClosedBarMap.clear();
        this.v5ClosedLegHistory = [];
        this.gpuZoneKey = '';
        this.pivotTypes.fill(0);
        this.pivotPrices.fill(0);
        this.trends.fill(0);
        super.reset();
    }

    public calculate(ds: DataStore): void {
        this.ensureTelemetryCapacity(ds.length);
        this.buildZones(ds);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        this.ensureTelemetryCapacity(ds.length);
        this.buildZones(ds);
        super.update(ds, isClosedTick);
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

    private computeFibs(top: number, bot: number, dir: 1 | -1, configs: FibSlotConfig[]): DTFXStrictCBCFibLine[] {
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

    private applyZonePostProcess(
        zones: DTFXStrictCBCZone[],
        noOverlap: boolean,
        dispAll: boolean,
        zoneDispNum: number,
        v5ExtendUntilBroken: boolean
    ): void {
        if (!dispAll) {
            while (zones.length > zoneDispNum) {
                zones.shift();
            }
        }
        if (noOverlap && !v5ExtendUntilBroken && zones.length > 1) {
            const lastZone = zones[zones.length - 2];
            const liveZone = zones[zones.length - 1];
            if (lastZone.fibEndBar > liveZone.fibStartBar) {
                const boundary = Math.max(liveZone.leftBar, lastZone.rightBar);
                lastZone.fibEndBar = boundary;
                liveZone.fibStartBar = boundary;
            }
        }
    }

    private isClosedPrefixBitExact(data: Float64Array, closedCount: number): boolean {
        const snap = this.v5ClosedPrefixSnapshot;
        const expectedLen = closedCount * 6;
        if (closedCount === 0) return snap === null || snap.length === 0;
        if (!snap || snap.length !== expectedLen || data.length < expectedLen) return false;
        for (let k = 0; k < expectedLen; k++) {
            if (!Object.is(data[k], snap[k])) return false;
        }
        return true;
    }

    private computeV5DtfxZones(
        ds: DataStore,
        chartTfMs: number,
        tfMs: number,
        zoneFilter: string,
        fibConfigs: FibSlotConfig[],
        dispAll: boolean,
        zoneDispNum: number,
        fallbackZones: DTFXStrictCBCZone[]
    ): DTFXStrictCBCZone[] {
        const len = ds.length;
        if (len === 0) return [];

        const enableMitigation = this.getParam<boolean>('v5EnableBodyMitigation', true);
        const boundingSetting = this.getParam<string>('v5PhlBoundingTf', 'Matched');
        const legHistoryMode = this.getParam<string>('v5PhlLegHistoryMode', 'Current + Prev Leg');
        const phlPivotStrength = Math.max(1, Math.floor(this.getParam<number>('v5PhlPivotStrength', 8)));

        if (chartTfMs === 60_000 && (tfMs === 60_000 || tfMs === 180_000 || tfMs === 300_000)) {
            const zoneTf: V5ZoneTimeframe = tfMs === 60_000 ? '1m' : tfMs === 180_000 ? '3m' : '5m';
            const phlTf: V5ZoneTimeframe | null = boundingSetting === 'Off'
                ? null
                : boundingSetting === 'Matched'
                    ? zoneTf
                    : (boundingSetting === '1m' || boundingSetting === '3m' || boundingSetting === '5m')
                        ? boundingSetting
                        : zoneTf;

            const cfg = createDefaultV5DTFXStrictCBCMultiConfigs('CHART', '1m', 60_000, [zoneTf])[0];
            const phlCfg = phlTf !== null
                ? createDefaultPHLV4Config('CHART', '1m', 60_000, phlTf, {
                    pivotStrength: phlPivotStrength,
                    useValidPullbacks: true,
                    extraValidPullbacks: false
                })
                : null;

            const fibSig = fibConfigs.map(f => `${f.enabled ? 1 : 0}:${f.level}:${f.style}:${f.bullColor}:${f.bearColor}`).join('|');
            const cacheKey = `${tfMs}:${zoneFilter}:${enableMitigation}:${phlTf ?? 'OFF'}:${phlPivotStrength}:${fibSig}`;
            const closedTarget = len - 1;

            const cloneZone = (z: DTFXStrictCBCZone): DTFXStrictCBCZone => ({
                ...z,
                retestBars: z.retestBars ? [...z.retestBars] : []
            });

            const stepOneBar = (
                i: number,
                st: {
                    v5State: ReturnType<typeof createInitialV5DTFXStrictCBCState>;
                    phlState: V5PHLState;
                    phlAtrState: ATRPeriodState | undefined;
                    phlPrevClose: number | null;
                    latestPhlLegId: string | null;
                    v5Idx: number;
                    prevTime: number;
                    nextId: number;
                    activeById: Map<string, DTFXStrictCBCZone>;
                    outZones: DTFXStrictCBCZone[];
                    v5ToChartBar: Map<number, number>;
                    legHistory: string[];
                }
            ) => {
                const base = i * 6;
                const t = ds.data[base], o = ds.data[base + 1], h = ds.data[base + 2];
                const l = ds.data[base + 3], c = ds.data[base + 4], v = ds.data[base + 5];
                const validOhlcv = Number.isSafeInteger(t) && t > 0 && t % 60_000 === 0 &&
                    Number.isFinite(o) && o > 0 && Number.isFinite(h) && h > 0 &&
                    Number.isFinite(l) && l > 0 && Number.isFinite(c) && c > 0 &&
                    Number.isFinite(v) && v >= 0 && h >= l && h >= Math.max(o, c) && l <= Math.min(o, c);

                if (!validOhlcv || (st.prevTime !== -1 && t <= st.prevTime)) {
                    for (const az of st.activeById.values()) {
                        az.rightBar = Math.max(az.leftBar, i - 1);
                        az.fibEndBar = az.rightBar;
                    }
                    st.activeById.clear();
                    st.v5State = createInitialV5DTFXStrictCBCState();
                    st.phlState = createInitialV5PHLState();
                    st.phlAtrState = undefined;
                    st.phlPrevClose = null;
                    st.latestPhlLegId = null;
                    st.v5Idx = 0;
                    st.v5ToChartBar.clear();
                    return;
                }

                const isDisc = st.prevTime !== -1 && t !== st.prevTime + 60_000;
                // Note: stepPHLV5 takes 1m ATR_14 and internally maintains native HTF ATR for 3m/5m PHL
                const atrRes = updateWilderATR(h, l, st.phlPrevClose, 14, st.phlAtrState, isDisc || st.v5Idx === 0);
                st.phlAtrState = atrRes.nextState;
                st.phlPrevClose = c;
                st.prevTime = t;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const candle = { time: t, open: o, high: h, low: l, close: c, volume: v, isSynthetic: false as const };
                st.v5ToChartBar.set(st.v5Idx, i);

                let legCtx = undefined;
                if (phlCfg !== null) {
                    const phlStep = stepPHLV5(candle, st.v5Idx, st.phlState, phlCfg, isDisc, atrVal);
                    st.phlState = phlStep.nextState;
                    legCtx = phlStep.legContext;
                    st.latestPhlLegId = legCtx.currentPhlLegId;
                    if (legCtx.currentPhlLegId !== null &&
                        st.legHistory[st.legHistory.length - 1] !== legCtx.currentPhlLegId) {
                        st.legHistory.push(legCtx.currentPhlLegId);
                    }
                } else {
                    st.latestPhlLegId = null;
                }

                const res = stepDTFXStrictCBCV5(
                    candle,
                    st.v5Idx,
                    st.v5State,
                    cfg,
                    isDisc,
                    atrVal,
                    legCtx,
                    { enableBodyFib05Mitigation: enableMitigation }
                );
                st.v5State = res.nextState;
                st.v5Idx++;

                for (const ev of res.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        const dir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                        if ((zoneFilter === 'Bullish Only' && dir === -1) || (zoneFilter === 'Bearish Only' && dir === 1)) {
                            continue;
                        }
                        const srcChartBar = st.v5ToChartBar.get(ev.createdSourceBarIndex) ?? i;
                        const z: DTFXStrictCBCZone = {
                            id: st.nextId++,
                            direction: dir,
                            leftBar: srcChartBar,
                            rightBar: i,
                            createdBar: i,
                            top: ev.zoneTop,
                            bottom: ev.zoneBot,
                            fibStartBar: srcChartBar,
                            fibEndBar: i,
                            fibs: this.computeFibs(ev.zoneTop, ev.zoneBot, dir, fibConfigs),
                            isBroken: false,
                            brokenBar: undefined,
                            retestBars: [],
                            phlLegId: ev.phlLegId,
                            v5ZoneId: ev.zoneId,
                            isLegEnded: false,
                            legEndedBar: undefined,
                            isMitigated: false,
                            mitigatedBar: undefined
                        };
                        st.activeById.set(ev.zoneId, z);
                        st.outZones.push(z);
                    } else if (ev.eventType === 'RETESTED') {
                        st.activeById.get(ev.zoneId)?.retestBars!.push(i);
                    } else if (ev.eventType === 'BROKEN') {
                        const z = st.activeById.get(ev.zoneId);
                        if (z) {
                            z.isBroken = true;
                            z.isLegEnded = false;
                            z.isMitigated = false;
                            z.brokenBar = i;
                            z.rightBar = i;
                            z.fibEndBar = i;
                            st.activeById.delete(ev.zoneId);
                        }
                    } else if (ev.eventType === 'MITIGATED') {
                        const z = st.activeById.get(ev.zoneId);
                        if (z) {
                            z.isBroken = false;
                            z.isLegEnded = false;
                            z.isMitigated = true;
                            z.mitigatedBar = i;
                            z.rightBar = i;
                            z.fibEndBar = i;
                            st.activeById.delete(ev.zoneId);
                        }
                    } else if (ev.eventType === 'LEG_ENDED') {
                        // Visual non-overlapping boundary i - 1; causal LEG_ENDED confirmation bar i
                        const z = st.activeById.get(ev.zoneId);
                        if (z) {
                            z.isBroken = false;
                            z.isLegEnded = true;
                            z.isMitigated = false;
                            z.legEndedBar = i;
                            z.rightBar = Math.max(z.leftBar, i - 1);
                            z.fibEndBar = z.rightBar;
                            st.activeById.delete(ev.zoneId);
                        }
                    } else if (ev.eventType === 'EVICTED' || ev.eventType === 'GAP_RESET') {
                        const z = st.activeById.get(ev.zoneId);
                        if (z) {
                            z.isBroken = false;
                            if (ev.eventType === 'GAP_RESET') {
                                z.isGapReset = true;
                                z.gapResetBar = i;
                                st.legHistory.length = 0;
                            }
                            z.rightBar = Math.max(z.leftBar, i - 1);
                            z.fibEndBar = z.rightBar;
                            st.activeById.delete(ev.zoneId);
                        }
                    }
                }
            };

            // Exact numeric-value comparison of the closed OHLCV prefix (Object.is across closedCount * 6 finite values)
            const canReuseClosed = this.v5CacheKey === cacheKey &&
                (this.v5ClosedCount === closedTarget || (this.v5ClosedCount === closedTarget - 1 && closedTarget > 0)) &&
                (this.v5ClosedCount === 0 ||
                    this.isClosedPrefixBitExact(ds.data, this.v5ClosedCount));

            let startClosedIdx = 0;
            if (!canReuseClosed) {
                this.v5CacheKey = cacheKey;
                this.v5ClosedCount = 0;
                this.v5ClosedPrefixSnapshot = null;
                this.v5ClosedState = createInitialV5DTFXStrictCBCState();
                this.v5ClosedPhlState = createInitialV5PHLState();
                this.v5ClosedPhlAtrState = undefined;
                this.v5ClosedPhlPrevClose = null;
                this.v5ClosedLatestPhlLegId = null;
                this.v5ClosedIdx = 0;
                this.v5ClosedPrevTime = -1;
                this.v5ClosedNextId = 1;
                this.v5ClosedActiveIds.clear();
                this.v5ClosedZones = [];
                this.v5ClosedBarMap.clear();
                this.v5ClosedLegHistory = [];
            } else {
                startClosedIdx = this.v5ClosedCount;
            }

            if (startClosedIdx < closedTarget) {
                const closedCtx = {
                    v5State: this.v5ClosedState,
                    phlState: this.v5ClosedPhlState,
                    phlAtrState: this.v5ClosedPhlAtrState,
                    phlPrevClose: this.v5ClosedPhlPrevClose,
                    latestPhlLegId: this.v5ClosedLatestPhlLegId,
                    v5Idx: this.v5ClosedIdx,
                    prevTime: this.v5ClosedPrevTime,
                    nextId: this.v5ClosedNextId,
                    activeById: this.v5ClosedActiveIds,
                    outZones: this.v5ClosedZones,
                    v5ToChartBar: this.v5ClosedBarMap,
                    legHistory: this.v5ClosedLegHistory
                };
                for (let i = startClosedIdx; i < closedTarget; i++) {
                    stepOneBar(i, closedCtx);
                }
                this.v5ClosedState = closedCtx.v5State;
                this.v5ClosedPhlState = closedCtx.phlState;
                this.v5ClosedPhlAtrState = closedCtx.phlAtrState;
                this.v5ClosedPhlPrevClose = closedCtx.phlPrevClose;
                this.v5ClosedLatestPhlLegId = closedCtx.latestPhlLegId;
                this.v5ClosedIdx = closedCtx.v5Idx;
                this.v5ClosedPrevTime = closedCtx.prevTime;
                this.v5ClosedNextId = closedCtx.nextId;
                this.v5ClosedCount = closedTarget;
                this.v5ClosedPrefixSnapshot = closedTarget > 0 ? ds.data.slice(0, closedTarget * 6) : null;
            }

            const liveActiveMap = new Map<string, DTFXStrictCBCZone>();
            const activeOldToClone = new Map<DTFXStrictCBCZone, DTFXStrictCBCZone>();
            for (const [zid, az] of this.v5ClosedActiveIds.entries()) {
                const c = cloneZone(az);
                liveActiveMap.set(zid, c);
                activeOldToClone.set(az, c);
            }
            const finalZones = this.v5ClosedZones.map(z => activeOldToClone.get(z) ?? z);
            const liveCtx = {
                v5State: this.v5ClosedState,
                phlState: this.v5ClosedPhlState,
                phlAtrState: this.v5ClosedPhlAtrState,
                phlPrevClose: this.v5ClosedPhlPrevClose,
                latestPhlLegId: this.v5ClosedLatestPhlLegId,
                v5Idx: this.v5ClosedIdx,
                prevTime: this.v5ClosedPrevTime,
                nextId: this.v5ClosedNextId,
                activeById: liveActiveMap,
                outZones: finalZones,
                v5ToChartBar: new Map(this.v5ClosedBarMap),
                legHistory: [...this.v5ClosedLegHistory]
            };
            stepOneBar(len - 1, liveCtx);

            for (const az of liveCtx.activeById.values()) {
                az.isBroken = false;
                az.rightBar = len - 1;
                az.fibEndBar = len - 1;
            }

            let filteredZones = finalZones;
            if (phlTf !== null && legHistoryMode !== 'All Legs') {
                const currentLeg = liveCtx.latestPhlLegId;
                const hist = liveCtx.legHistory;
                const allowedLegs = new Set<string>();
                if (legHistoryMode === 'Current Leg Only') {
                    if (currentLeg !== null) allowedLegs.add(currentLeg);
                } else {
                    // Rolling 2-leg window: [Previous PHL leg, Current PHL leg]
                    if (currentLeg !== null) {
                        allowedLegs.add(currentLeg);
                        if (hist.length >= 2 && hist[hist.length - 1] === currentLeg) {
                            allowedLegs.add(hist[hist.length - 2]);
                        } else if (hist.length >= 1 && hist[hist.length - 1] !== currentLeg) {
                            allowedLegs.add(hist[hist.length - 1]);
                        }
                    } else {
                        for (const legId of hist.slice(-2)) {
                            allowedLegs.add(legId);
                        }
                    }
                }
                filteredZones = finalZones.filter(z => z.phlLegId !== null && z.phlLegId !== undefined && allowedLegs.has(z.phlLegId));
            }

            if (dispAll) return filteredZones;
            if (zoneDispNum <= 0) return [];
            return filteredZones.slice(-zoneDispNum);
        }

        // Fallback for Custom HTF or non-1m chart timeframes (uncoupled V5 visual lifecycle)
        return this.applyFallbackV5Lifecycles(fallbackZones, ds, chartTfMs, dispAll, zoneDispNum);
    }

    public static createFallbackChartPhlConfig(chartTfMs: number, pivotStrength: number) {
        return {
            ...createDefaultPHLConfig('CHART', `${Math.round(chartTfMs / 60_000)}m`, chartTfMs),
            pivotStrength: Math.max(1, Math.floor(pivotStrength)),
            useValidPullbacks: true,
            extraValidPullbacks: false
        };
    }

    private applyFallbackV5Lifecycles(
        _fallbackZones: DTFXStrictCBCZone[],
        ds: DataStore,
        chartTfMs: number,
        dispAll: boolean,
        zoneDispNum: number
    ): DTFXStrictCBCZone[] {
        const len = ds.length;
        if (len === 0) return [];

        const enableMitigation = this.getParam<boolean>('v5EnableBodyMitigation', true);
        const boundingSetting = this.getParam<string>('v5PhlBoundingTf', 'Matched');
        const legHistoryMode = this.getParam<string>('v5PhlLegHistoryMode', 'Current + Prev Leg');
        const phlPivotStrength = Math.max(1, Math.floor(this.getParam<number>('v5PhlPivotStrength', 8)));
        const usePhlBounding = boundingSetting !== 'Off';

        // Concern A: exact V5ZoneTimeframe for 1m/3m/5m; >5m chart exploration reuses '5m' schema tag
        // since V5ZoneTimeframe is strictly '1m' | '3m' | '5m'.
        const zoneTf: DTFXStrictCBCTimeframe =
            chartTfMs === 60_000 ? '1m' :
            chartTfMs === 180_000 ? '3m' :
            '5m';

        const dtfxCfg: DTFXStrictCBCConfig = {
            symbol: 'CHART',
            baseTimeframe: `${Math.round(chartTfMs / 60_000)}m`,
            baseIntervalMs: chartTfMs,
            zoneTimeframe: zoneTf,
            zoneIntervalMs: chartTfMs,
            expectedBarsPerBucket: 1,
            maxActiveZones: 50,
            maxRetestsPerZone: 50,
            emitRetests: true
        };

        const phlCfg = usePhlBounding
            ? DTFXStrictCBCIndicator.createFallbackChartPhlConfig(chartTfMs, phlPivotStrength)
            : null;
        let phlState = createInitialPHLState();
        let dtfxState = createInitialV5DTFXStrictCBCState();
        let atrState: ATRPeriodState | undefined;
        let prevClose: number | null = null;
        let acceptedPhlIdx = 0;
        let currentPhlLegId: string | null = usePhlBounding ? null : '__UNBOUNDED__';
        let previousPhlLegId: string | null = null;
        let nextPhlLegSeq = 1;
        const legHistory: string[] = [];
        let prevTime: number | null = null;

        const zonesById = new Map<string, DTFXStrictCBCZone>();
        const emittedZones: DTFXStrictCBCZone[] = [];
        let nextZoneId = 1;
        let dbgTeacherSteps = 0;
        let dbgBoundaryTriggeredCalls = 0;
        let dbgNonNullLegCalls = 0;
        let dbgTeacherCreatedEvents = 0;
        const dbgLifecycleCounts: Record<string, number> = {};
        const dbgFirst5Created: Array<{ bar: number; zoneId: string; phlLegId: string | null }> = [];
        const dbgFirst3Boundaries: Array<any> = [];

        for (let i = 0; i < len; i++) {
            const base = i * 6;
            const tTime = ds.data[base];
            const o = ds.data[base + 1];
            const h = ds.data[base + 2];
            const l = ds.data[base + 3];
            const c = ds.data[base + 4];
            const v = ds.data[base + 5];

            const isDisc = prevTime !== null && (tTime <= prevTime || tTime - prevTime > chartTfMs);
            const ar = updateWilderATR(h, l, prevClose, 14, atrState, i === 0 || isDisc);
            atrState = ar.nextState;
            prevClose = c;

            const candle = { time: tTime, open: o, high: h, low: l, close: c, volume: v, isSynthetic: false };

            let phlLegBoundaryTriggered = false;
            let boundaryEventType: V5PHLLegContext['boundaryEventType'] = null;

            if (isDisc) {
                if (usePhlBounding) {
                    phlState = createInitialPHLState();
                    acceptedPhlIdx = 0;
                    previousPhlLegId = currentPhlLegId ?? previousPhlLegId;
                    currentPhlLegId = null;
                    legHistory.length = 0;
                    phlLegBoundaryTriggered = true;
                    boundaryEventType = 'GAP_RESET';
                }
            } else if (phlCfg !== null) {
                const phlStep = stepPHL(
                    candle,
                    acceptedPhlIdx,
                    phlState,
                    phlCfg,
                    false,
                    ar.isValid && ar.atrValue > 0 ? ar.atrValue : null,
                    null
                );
                phlState = phlStep.nextState;
                acceptedPhlIdx++;

                for (const phlEv of phlStep.events) {
                    const evType = phlEv.eventType as string;
                    const isBreakOnly = evType === 'PHL_PL_BROKEN' || evType === 'PHL_PH_BROKEN';
                    const isNewLeg = evType === 'PHL_BOS_BULL' || evType === 'PHL_MSS_BULL' ||
                        evType === 'PHL_BOS_BEAR' || evType === 'PHL_MSS_BEAR';

                    if (isBreakOnly || isNewLeg) {
                        phlLegBoundaryTriggered = true;
                        boundaryEventType = isNewLeg ? 'CREATED' : 'BROKEN';
                        // Concern B: preserve previousPhlLegId across null intervals matching stepPHLV5
                        previousPhlLegId = currentPhlLegId ?? previousPhlLegId;
                        if (isNewLeg) {
                            currentPhlLegId = `CHART_PHL_${chartTfMs}_LEG_${nextPhlLegSeq++}_${i}`;
                            legHistory.push(currentPhlLegId);
                        } else {
                            currentPhlLegId = null;
                        }
                    }
                }
            }
            prevTime = tTime;

            const phlLegContext: V5PHLLegContext | undefined = usePhlBounding
                ? {
                    currentPhlLegId,
                    previousPhlLegId,
                    phlLegBoundaryTriggered,
                    boundaryEventType
                }
                : undefined;

            const stepRes = stepDTFXStrictCBCV5(
                candle,
                i,
                dtfxState,
                dtfxCfg,
                isDisc,
                ar.isValid && ar.atrValue > 0 ? ar.atrValue : null,
                phlLegContext,
                { enableBodyFib05Mitigation: enableMitigation }
            );
            dtfxState = stepRes.nextState;
            dbgTeacherSteps++;
            if (phlLegContext?.phlLegBoundaryTriggered) {
                dbgBoundaryTriggeredCalls++;
                if (dbgFirst3Boundaries.length < 3) dbgFirst3Boundaries.push({ bar: i, ...phlLegContext });
            }
            if (phlLegContext?.currentPhlLegId !== null && phlLegContext?.currentPhlLegId !== undefined) dbgNonNullLegCalls++;

            for (const ev of stepRes.lifecycleEvents) {
                dbgLifecycleCounts[ev.eventType] = (dbgLifecycleCounts[ev.eventType] ?? 0) + 1;
                if (ev.eventType === 'CREATED') {
                    dbgTeacherCreatedEvents++;
                    if (dbgFirst5Created.length < 5) {
                        dbgFirst5Created.push({ bar: i, zoneId: ev.zoneId, phlLegId: ev.phlLegId ?? currentPhlLegId });
                    }
                }
                if (ev.eventType === 'CREATED') {
                    const dir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
                    const z: DTFXStrictCBCZone = {
                        id: nextZoneId++,
                        direction: dir,
                        top: ev.zoneTop,
                        bottom: ev.zoneBot,
                        leftBar: ev.createdSourceBarIndex,
                        rightBar: i,
                        fibStartBar: ev.createdSourceBarIndex,
                        fibEndBar: i,
                        fibs: [],
                        isBroken: false,
                        createdBar: i,
                        isLegEnded: false,
                        isMitigated: false,
                        isGapReset: false,
                        phlLegId: ev.phlLegId ?? currentPhlLegId,
                        v5ZoneId: ev.zoneId,
                        retestBars: []
                    };
                    zonesById.set(ev.zoneId, z);
                    emittedZones.push(z);
                } else {
                    const z = zonesById.get(ev.zoneId);
                    if (!z) continue;
                    if (ev.eventType === 'RETESTED') {
                        if (!z.retestBars) z.retestBars = [];
                        z.retestBars.push(i);
                    } else if (ev.eventType === 'BROKEN') {
                        z.isBroken = true;
                        z.brokenBar = i;
                        z.rightBar = i;
                        z.fibEndBar = i;
                    } else if (ev.eventType === 'MITIGATED') {
                        z.isMitigated = true;
                        z.mitigatedBar = i;
                        z.rightBar = i;
                        z.fibEndBar = i;
                    } else if (ev.eventType === 'LEG_ENDED') {
                        z.isBroken = false;
                        z.isLegEnded = true;
                        z.legEndedBar = i;
                        z.rightBar = Math.max(z.leftBar, i - 1);
                        z.fibEndBar = z.rightBar;
                    } else if (ev.eventType === 'GAP_RESET') {
                        z.isGapReset = true;
                        z.gapResetBar = i;
                        z.rightBar = Math.max(z.leftBar, i - 1);
                        z.fibEndBar = z.rightBar;
                    }
                }
            }
        }

        for (const az of dtfxState.activeZones) {
            const z = zonesById.get(az.v5ZoneId);
            if (z && !z.isBroken && !z.isLegEnded && !z.isMitigated && !z.isGapReset) {
                z.rightBar = len - 1;
                z.fibEndBar = len - 1;
            }
        }

        let filtered = emittedZones;
        if (usePhlBounding && legHistoryMode !== 'All Legs') {
            const allowedLegs = new Set<string>();
            if (legHistoryMode === 'Current Leg Only') {
                if (currentPhlLegId !== null) allowedLegs.add(currentPhlLegId);
            } else {
                if (currentPhlLegId !== null) {
                    allowedLegs.add(currentPhlLegId);
                    if (legHistory.length >= 2 && legHistory[legHistory.length - 1] === currentPhlLegId) {
                        allowedLegs.add(legHistory[legHistory.length - 2]);
                    } else if (legHistory.length >= 1 && legHistory[legHistory.length - 1] !== currentPhlLegId) {
                        allowedLegs.add(legHistory[legHistory.length - 1]);
                    }
                } else {
                    for (const legId of legHistory.slice(-2)) {
                        allowedLegs.add(legId);
                    }
                }
            }
            filtered = emittedZones.filter(z => z.phlLegId !== null && z.phlLegId !== undefined && allowedLegs.has(z.phlLegId));
        }

        const returnedZones = dispAll ? filtered : (zoneDispNum <= 0 ? [] : filtered.slice(-zoneDispNum));
        if (chartTfMs === 180_000 && len === 900 && legHistoryMode === 'All Legs') {
            console.log('[UNIFIED_DIAG_3M]', JSON.stringify({
                dtfxCfg: {
                    symbol: dtfxCfg.symbol,
                    baseTimeframe: dtfxCfg.baseTimeframe,
                    baseIntervalMs: dtfxCfg.baseIntervalMs,
                    zoneTimeframe: dtfxCfg.zoneTimeframe,
                    zoneIntervalMs: dtfxCfg.zoneIntervalMs,
                    expectedBarsPerBucket: dtfxCfg.expectedBarsPerBucket
                },
                teacherSteps: dbgTeacherSteps,
                boundaryTriggeredCalls: dbgBoundaryTriggeredCalls,
                nonNullLegCalls: dbgNonNullLegCalls,
                teacherCreatedEvents: dbgTeacherCreatedEvents,
                lifecycleCounts: dbgLifecycleCounts,
                mappedCreatedZones: emittedZones.length,
                accumulatedZones: emittedZones.length,
                removedByZoneFilter: 0,
                removedByLegFilter: emittedZones.length - filtered.length,
                removedByDisplayLimit: filtered.length - returnedZones.length,
                returnedZones: returnedZones.length,
                first5Created: dbgFirst5Created.length > 0 ? dbgFirst5Created : dbgFirst3Boundaries
            }));
        }
        return returnedZones;
        if (dispAll) return filtered;
        if (zoneDispNum <= 0) return [];
        return filtered.slice(-zoneDispNum);
    }

    private buildZones(ds: DataStore): void {
        const len = ds.length;
        if (len === 0) {
            this.cachedPivots = [];
            this.cachedZones = [];
            this.lastCalculatedLength = 0;
            this.lastStateHash = '';
            this.lastBuildDataSnapshot = null;
            return;
        }

        const chartTfMs = (len >= 2 && ds.data[6] > ds.data[0]) ? (ds.data[6] - ds.data[0]) : 60000;
        const tfMs = this.getEffectiveTfMs(chartTfMs);
        const isHTF = tfMs > chartTfMs;

        const zoneDispNum = Math.max(0, Math.floor(this.getParam<number>('zoneDispNum', 1)));
        const dispAll = this.getParam<boolean>('dispAll', true);
        const zoneFilter = this.getParam<string>('zoneFilter', 'Both');
        const noOverlap = this.getParam<boolean>('noOverlap', true);
        const v5ExtendUntilBroken = this.getParam<boolean>('v5ExtendUntilBroken', true);
        const v5EnableBodyMitigation = this.getParam<boolean>('v5EnableBodyMitigation', true);
        const v5PhlBoundingTf = this.getParam<string>('v5PhlBoundingTf', 'Matched');
        const v5PhlLegHistoryMode = this.getParam<string>('v5PhlLegHistoryMode', 'Current + Prev Leg');
        const v5PhlPivotStrength = Math.max(1, Math.floor(this.getParam<number>('v5PhlPivotStrength', 8)));
        const fibConfigs = this.getFibConfigs();
        const fibSig = fibConfigs
            .map((f) => `${f.enabled ? 1 : 0}:${f.level}:${f.style}:${f.bullColor}:${f.bearColor}`)
            .join('|');

        const baseLast = (len - 1) * 6;
        const dsRevision = (ds as any).revision ?? 0;
        const requiredFloats = len * 6;
        let isDataBitExact = this.lastBuildDataSnapshot !== null &&
            this.lastBuildDataSnapshot.length === requiredFloats &&
            ds.data.length >= requiredFloats;
        if (isDataBitExact) {
            const snap = this.lastBuildDataSnapshot!;
            for (let k = 0; k < requiredFloats; k++) {
                if (!Object.is(ds.data[k], snap[k])) {
                    isDataBitExact = false;
                    break;
                }
            }
        }
        if (!isDataBitExact) {
            this.buildDataEpoch++;
            this.lastBuildDataSnapshot = ds.data.slice(0, requiredFloats);
        }
        const stateHash = `${tfMs}:${isHTF}:${len}:${dsRevision}:${this.buildDataEpoch}:${ds.data[0]}:${ds.data[baseLast]}:${ds.data[baseLast + 1]}:${ds.data[baseLast + 2]}:${ds.data[baseLast + 3]}:${ds.data[baseLast + 4]}:${zoneDispNum}:${dispAll}:${zoneFilter}:${noOverlap}:${v5ExtendUntilBroken}:${v5EnableBodyMitigation}:${v5PhlBoundingTf}:${v5PhlLegHistoryMode}:${v5PhlPivotStrength}:${fibSig}`;

        if (this.lastStateHash === stateHash && this.lastCalculatedLength === len) {
            return;
        }

        this.pivotTypes.fill(0);
        this.pivotPrices.fill(0);
        this.trends.fill(0);

        const data = ds.data;
        const pivots: StrictZigZagPivot[] = [];
        const zones: DTFXStrictCBCZone[] = [];
        let nextZoneId = 1;

        // =====================================================================
        // MODE 1: Native Chart Timeframe (Strict CBC via stepStrictCBC)
        // =====================================================================
        if (!isHTF) {
            const discThresholdMs = Math.max(300_000, chartTfMs * 5);
            let state: StrictCBCState | null = null;
            let prevPivot: StrictZigZagPivot | null = null;
            let prevTime = -1;
            let prevClose = data[4];

            // DTFX Structure State
            let dir: 1 | -1 | 0 = 0;
            let tDir: 1 | -1 | 0 = 0;
            let t: PivotBound | null = null;
            let b: PivotBound | null = null;
            let bosUpCheck = false;
            let bosDownCheck = false;

            for (let i = 0; i < len; i++) {
                const base = i * 6;
                const candle: StrictCBCCandle = {
                    time: data[base],
                    open: data[base + 1],
                    high: data[base + 2],
                    low: data[base + 3],
                    close: data[base + 4]
                };

                const isDiscontinuity = prevTime !== -1 && (candle.time - prevTime) >= discThresholdMs;
                prevTime = candle.time;

                const stepResult = stepStrictCBCWithReset(candle, i, state, prevPivot, isDiscontinuity);
                const currentState: StrictCBCState = stepResult.nextState;
                state = currentState;

                if (isDiscontinuity) {
                    prevPivot = null;
                    dir = 0;
                    tDir = 0;
                    t = null;
                    b = null;
                    bosUpCheck = false;
                    bosDownCheck = false;
                    prevClose = candle.close;
                    continue;
                }

                const confirmedPivot = stepResult.confirmedPivot;
                if (confirmedPivot) {
                    prevPivot = confirmedPivot;
                    pivots.push(confirmedPivot);
                    this.pivotTypes[confirmedPivot.barIndex] = confirmedPivot.type === 'high' ? 1 : -1;
                    this.pivotPrices[confirmedPivot.barIndex] = confirmedPivot.price;

                    if (confirmedPivot.type === 'high') {
                        t = { price: confirmedPivot.price, bar: confirmedPivot.barIndex };
                        bosUpCheck = true;
                        dir = -1;
                    } else {
                        b = { price: confirmedPivot.price, bar: confirmedPivot.barIndex };
                        bosDownCheck = true;
                        dir = 1;
                    }
                }

                if (i > 0) {
                    const crossoverUp = t !== null && prevClose <= t.price && candle.close > t.price;
                    const crossunderDown = b !== null && prevClose >= b.price && candle.close < b.price;

                    const chochUp = crossoverUp && tDir <= 0;
                    const chochDown = crossunderDown && tDir >= 0;

                    if (chochUp) tDir = 1;
                    if (chochDown) tDir = -1;

                    const bosUp = crossoverUp && bosUpCheck && tDir >= 0;
                    const bosDown = crossunderDown && bosDownCheck && tDir <= 0;

                    const mssUp = bosUp || chochUp;
                    const mssDown = bosDown || chochDown;

                    if (mssUp && t !== null) {
                        bosUpCheck = false;
                        if (zoneFilter !== 'Bearish Only') {
                            const topPrice = t.price;
                            const botPrice = dir === -1
                                ? currentState.phaseLow
                                : (b !== null ? b.price : currentState.phaseLow);

                            zones.push({
                                id: nextZoneId++,
                                direction: 1,
                                leftBar: t.bar,
                                rightBar: i,
                                createdBar: i,
                                top: topPrice,
                                bottom: botPrice,
                                fibStartBar: t.bar,
                                fibEndBar: i,
                                fibs: this.computeFibs(topPrice, botPrice, 1, fibConfigs)
                            });
                            this.applyZonePostProcess(zones, noOverlap && !v5ExtendUntilBroken, dispAll, zoneDispNum, v5ExtendUntilBroken);
                        }
                    }

                    if (mssDown && b !== null) {
                        bosDownCheck = false;
                        if (zoneFilter !== 'Bullish Only') {
                            const topPrice = dir === 1
                                ? currentState.phaseHigh
                                : (t !== null ? t.price : currentState.phaseHigh);
                            const botPrice = b.price;

                            zones.push({
                                id: nextZoneId++,
                                direction: -1,
                                leftBar: b.bar,
                                rightBar: i,
                                createdBar: i,
                                top: topPrice,
                                bottom: botPrice,
                                fibStartBar: b.bar,
                                fibEndBar: i,
                                fibs: this.computeFibs(topPrice, botPrice, -1, fibConfigs)
                            });
                            this.applyZonePostProcess(zones, noOverlap && !v5ExtendUntilBroken, dispAll, zoneDispNum, v5ExtendUntilBroken);
                        }
                    }
                }

                // Extend active zone's Fib lines to the current bar
                if (zones.length > 0) {
                    zones[zones.length - 1].fibEndBar = i;
                }

                this.trends[i] = tDir;
                prevClose = candle.close;
            }

            this.cachedPivots = pivots;
            this.cachedZones = v5ExtendUntilBroken
                ? this.computeV5DtfxZones(ds, chartTfMs, tfMs, zoneFilter, fibConfigs, dispAll, zoneDispNum, zones)
                : zones;
            this.lastCalculatedLength = len;
            this.lastStateHash = stateHash;
            return;
        }

        // =====================================================================
        // MODE 2: Higher Timeframe (HTF Resampled Strict CBC)
        // =====================================================================
        interface HtfBar {
            time: number;
            open: number;
            high: number;
            low: number;
            close: number;
            firstChartBar: number;
            lastChartBar: number;
            peakChartBar: number;
            troughChartBar: number;
            hasGap: boolean;
        }

        const rawDiscThresholdMs = Math.max(300_000, chartTfMs * 5);
        const htfBars: HtfBar[] = [];
        let currBucketTime = -1;
        let currHtfBar: HtfBar | null = null;
        let prevRawTime = -1;

        for (let i = 0; i < len; i++) {
            const base = i * 6;
            const tTime = data[base];
            const o = data[base + 1];
            const h = data[base + 2];
            const l = data[base + 3];
            const c = data[base + 4];

            const isRawGap = prevRawTime !== -1 && (tTime - prevRawTime) >= rawDiscThresholdMs;
            prevRawTime = tTime;

            const bTime = TimeframeResampler.getBucketStart(tTime, tfMs);
            if (bTime !== currBucketTime) {
                currBucketTime = bTime;
                currHtfBar = {
                    time: bTime,
                    open: o,
                    high: h,
                    low: l,
                    close: c,
                    firstChartBar: i,
                    lastChartBar: i,
                    peakChartBar: i,
                    troughChartBar: i,
                    hasGap: isRawGap
                };
                htfBars.push(currHtfBar);
            } else if (currHtfBar) {
                if (isRawGap) currHtfBar.hasGap = true;
                currHtfBar.lastChartBar = i;
                currHtfBar.close = c;
                if (h > currHtfBar.high) {
                    currHtfBar.high = h;
                    currHtfBar.peakChartBar = i;
                }
                if (l < currHtfBar.low) {
                    currHtfBar.low = l;
                    currHtfBar.troughChartBar = i;
                }
            }
        }

        if (htfBars.length === 0) {
            this.cachedPivots = [];
            this.cachedZones = [];
            this.lastCalculatedLength = len;
            this.lastStateHash = stateHash;
            return;
        }

        const lastHtfBar = htfBars[htfBars.length - 1];
        const isLastHtfClosed = (data[lastHtfBar.lastChartBar * 6] + chartTfMs) >= (lastHtfBar.time + tfMs);
        const closedHtfLen = isLastHtfClosed ? htfBars.length : htfBars.length - 1;

        const htfDiscThresholdMs = Math.max(300_000, tfMs * 5);
        let htfState: StrictCBCState | null = null;
        let htfPrevPivot: StrictZigZagPivot | null = null;
        let prevHtfTime = -1;

        let dir: 1 | -1 | 0 = 0;
        let tDir: 1 | -1 | 0 = 0;
        let t: PivotBound | null = null;
        let b: PivotBound | null = null;
        let bosUpCheck = false;
        let bosDownCheck = false;
        let prevClose = htfBars[0].close;

        for (let idx = 0; idx < closedHtfLen; idx++) {
            const bar = htfBars[idx];
            const isHtfDiscontinuity = bar.hasGap || (prevHtfTime !== -1 && (bar.time - prevHtfTime) >= htfDiscThresholdMs);
            prevHtfTime = bar.time;

            const htfCandle: StrictCBCCandle = {
                time: bar.time,
                open: bar.open,
                high: bar.high,
                low: bar.low,
                close: bar.close
            };

            const stepResult = stepStrictCBCWithReset(htfCandle, idx, htfState, htfPrevPivot, isHtfDiscontinuity);
            const currentHtfState: StrictCBCState = stepResult.nextState;
            htfState = currentHtfState;

            if (isHtfDiscontinuity) {
                htfPrevPivot = null;
                dir = 0;
                tDir = 0;
                t = null;
                b = null;
                bosUpCheck = false;
                bosDownCheck = false;
                prevClose = bar.close;
                continue;
            }

            const rawHtfPivot = stepResult.confirmedPivot;
            if (rawHtfPivot) {
                const srcBar = htfBars[rawHtfPivot.barIndex];
                const chartBarIdx = rawHtfPivot.type === 'high' ? srcBar.peakChartBar : srcBar.troughChartBar;
                const mappedPivot: StrictZigZagPivot = {
                    ...rawHtfPivot,
                    barIndex: chartBarIdx,
                    time: data[chartBarIdx * 6],
                    confirmedBarIndex: bar.lastChartBar
                };
                htfPrevPivot = rawHtfPivot;
                pivots.push(mappedPivot);
                this.pivotTypes[chartBarIdx] = mappedPivot.type === 'high' ? 1 : -1;
                this.pivotPrices[chartBarIdx] = mappedPivot.price;

                if (mappedPivot.type === 'high') {
                    t = { price: mappedPivot.price, bar: chartBarIdx };
                    bosUpCheck = true;
                    dir = -1;
                } else {
                    b = { price: mappedPivot.price, bar: chartBarIdx };
                    bosDownCheck = true;
                    dir = 1;
                }
            }

            if (idx > 0) {
                const crossoverUp = t !== null && prevClose <= t.price && bar.close > t.price;
                const crossunderDown = b !== null && prevClose >= b.price && bar.close < b.price;

                const chochUp = crossoverUp && tDir <= 0;
                const chochDown = crossunderDown && tDir >= 0;

                if (chochUp) tDir = 1;
                if (chochDown) tDir = -1;

                const bosUp = crossoverUp && bosUpCheck && tDir >= 0;
                const bosDown = crossunderDown && bosDownCheck && tDir <= 0;

                if ((bosUp || chochUp) && t !== null) {
                    bosUpCheck = false;
                    if (zoneFilter !== 'Bearish Only') {
                        const topPrice = t.price;
                        const botPrice = dir === -1 ? currentHtfState.phaseLow : (b !== null ? b.price : currentHtfState.phaseLow);
                        zones.push({
                            id: nextZoneId++,
                            direction: 1,
                            leftBar: t.bar,
                            rightBar: bar.lastChartBar,
                            createdBar: bar.lastChartBar,
                            top: topPrice,
                            bottom: botPrice,
                            fibStartBar: t.bar,
                            fibEndBar: bar.lastChartBar,
                            fibs: this.computeFibs(topPrice, botPrice, 1, fibConfigs)
                        });
                        this.applyZonePostProcess(zones, noOverlap && !v5ExtendUntilBroken, dispAll, zoneDispNum, v5ExtendUntilBroken);
                    }
                }

                if ((bosDown || chochDown) && b !== null) {
                    bosDownCheck = false;
                    if (zoneFilter !== 'Bullish Only') {
                        const topPrice = dir === 1 ? currentHtfState.phaseHigh : (t !== null ? t.price : currentHtfState.phaseHigh);
                        const botPrice = b.price;
                        zones.push({
                            id: nextZoneId++,
                            direction: -1,
                            leftBar: b.bar,
                            rightBar: bar.lastChartBar,
                            createdBar: bar.lastChartBar,
                            top: topPrice,
                            bottom: botPrice,
                            fibStartBar: b.bar,
                            fibEndBar: bar.lastChartBar,
                            fibs: this.computeFibs(topPrice, botPrice, -1, fibConfigs)
                        });
                        this.applyZonePostProcess(zones, noOverlap && !v5ExtendUntilBroken, dispAll, zoneDispNum, v5ExtendUntilBroken);
                    }
                }
            }

            if (zones.length > 0) {
                zones[zones.length - 1].fibEndBar = bar.lastChartBar;
            }

            const lBar = Math.min(len - 1, bar.lastChartBar);
            for (let k = bar.firstChartBar; k <= lBar; k++) {
                this.trends[k] = tDir;
            }
            prevClose = bar.close;
        }

        if (!isLastHtfClosed && htfBars.length > 0) {
            const unclosed = htfBars[htfBars.length - 1];
            const lBar = Math.min(len - 1, unclosed.lastChartBar);
            for (let k = unclosed.firstChartBar; k <= lBar; k++) {
                this.trends[k] = tDir;
            }
            if (zones.length > 0) {
                zones[zones.length - 1].fibEndBar = lBar;
            }
        }

        this.cachedPivots = pivots;
        this.cachedZones = v5ExtendUntilBroken
            ? this.computeV5DtfxZones(ds, chartTfMs, tfMs, zoneFilter, fibConfigs, dispAll, zoneDispNum, zones)
            : zones;
        this.lastCalculatedLength = len;
        this.lastStateHash = stateHash;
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

    public render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) return;

        if (this.lastCalculatedLength !== r.dataStore.length) {
            this.buildZones(r.dataStore);
        }

        const screenW = layout.chartWidth;
        const minX = -40;
        const maxX = screenW + 40;

        // --- 1. RENDER ZONES (Batched Bullish & Bearish Boxes) ---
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
            const gpuKey = `${this.lastStateHash}:${bullClr.color}:${bearClr.color}:${defaultZoneAlpha}:${v5Extend}:${v5ShowBreaks}:${v5ShowRetests}:${v5EnableMit}:${v5ShowMitMarkers}:${this.getParam('v5PhlBoundingTf', 'Matched')}:${this.getParam('v5PhlLegHistoryMode', 'Current + Prev Leg')}:${this.getParam('v5PhlPivotStrength', 8)}`;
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
                    this.gpuZoneData[off + 8] = 0; // no extra box border (fibs draw borders)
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

        // --- 2. RENDER FIB LINES (Batched by Color) ---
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

        // --- 3. RENDER STRICT CBC SWING POINTS ---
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

    public destroy(): void {
        this.cachedPivots = [];
        this.cachedZones = [];
    }
}
