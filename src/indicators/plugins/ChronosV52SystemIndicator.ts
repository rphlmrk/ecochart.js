import { BitmapText, Container, Graphics } from 'pixi.js';
import { BaseIndicator, parseColor, parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { StrokeEngine } from '../../renderer/StrokeEngine';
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
    clonePbTracker,
    cloneSwingState,
    computeChronosRiskSizing,
    createInitialPbTracker,
    createInitialSwingState,
    evaluateCausalAntiPatterns,
    finalizeActivePbZone,
    formatSwingTag,
    getUtcSessionTag,
    stepPullbackBar,
    stepSwingState,
    type ChronosAntiPatternFlag,
    type ChronosDtfxZoneRecord,
    type ChronosFlipEvent,
    type ChronosPhlZoneRecord,
    type ChronosPullbackZone,
    type ChronosRiskSnapshot,
    type ChronosSessionTag,
    type ChronosSwingState,
    type ChronosZoneStatus,
    type PullbackTrackerState
} from './chronosV52Helpers';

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

interface StepEngineContext {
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
    activePhlMap: Map<string, MutablePhlZone>;
    phlZones: MutablePhlZone[];
    activeDtfxMap: Map<string, MutableDtfxZone>;
    dtfxZones: MutableDtfxZone[];
    pullbackZones: ChronosPullbackZone[];
    phlBreakLabels: ChronosPhlBreakLabel[];
    phlFlipCounts: Map<string, number>;
    allFlips: ChronosFlipEvent[];
    recentHighs: number[];
    recentLows: number[];
    latestAtr14: number | null;
    latestAtrValid: boolean;
    latestAdx14: number;
    latestAdxValid: boolean;
    latestRangePos: number;
    latestRangeValid: boolean;
    latestBbWidth: number;
    latestBbValid: boolean;
    latestSessionTag: ChronosSessionTag;
}

export class ChronosV52SystemIndicator extends BaseIndicator {
    public currentSymbol = 'SOLUSDT';
    public isSupportedTimeframe = true;

    public phlZones: ChronosPhlZoneRecord[] = [];
    public dtfxZones: ChronosDtfxZoneRecord[] = [];
    public pullbackZones: ChronosPullbackZone[] = [];
    public phlBreakLabels: ChronosPhlBreakLabel[] = [];
    public allFlips: ChronosFlipEvent[] = [];
    public flips: ChronosFlipEvent[] = [];
    public latestRisk: ChronosRiskSnapshot | null = null;
    public latestSessionTag: ChronosSessionTag = 'ASIA';
    public latestAntiPatternFlags: readonly ChronosAntiPatternFlag[] = [];
    public latestAtr14: number | null = null;

    public barDirections = new Int8Array(20000);
    public barSwingCounts = new Uint8Array(20000);
    public barAntiPatternCounts = new Uint8Array(20000);

    private lastCalculatedLength = -1;
    private lastStateHash = '';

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

    // Label pools nested under labelContainer so IndicatorManager hides all labels cleanly
    private labelContainer: Container | null = null;
    private pbLabelContainer: Container | null = null;
    private labelPool: BitmapText[] = [];
    private pbLabelPool: BitmapText[] = [];

    // Incremental closed-bar snapshot (0..len-2)
    private closedCacheKey = '';
    private closedCount = 0;
    private closedLastTs = -1;
    private closedLastClose = -1;
    private closedSnap: StepEngineContext | null = null;

    constructor() {
        super('CHRONOS_V52_SYSTEM', 'Chronos V5.2 System [5m]');
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            { id: 'onlyFirstFlipPerZone', name: 'Only First Flip per PHL Zone', type: 'boolean', value: false },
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

    protected override onParamsUpdated(): void {
        this.lastCalculatedLength = -1;
        this.lastStateHash = '';
        this.gpuPhlKey = '';
        this.gpuDtfxKey = '';
        this.gpuPbKey = '';
    }

    private invalidateClosedCache(): void {
        this.closedCacheKey = '';
        this.closedCount = 0;
        this.closedLastTs = -1;
        this.closedLastClose = -1;
        this.closedSnap = null;
    }

    private clearOutputs(): void {
        this.phlZones = [];
        this.dtfxZones = [];
        this.pullbackZones = [];
        this.phlBreakLabels = [];
        this.allFlips = [];
        this.flips = [];
        this.latestRisk = null;
        this.latestAntiPatternFlags = [];
        this.latestAtr14 = null;
        this.gpuPhlCount = 0;
        this.gpuDtfxCount = 0;
        this.gpuPbCount = 0;
        this.gpuPhlKey = '';
        this.gpuDtfxKey = '';
        this.gpuPbKey = '';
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

    public override reset(): void {
        this.lastCalculatedLength = -1;
        this.lastStateHash = '';
        this.isSupportedTimeframe = true;
        this.latestSessionTag = 'ASIA';
        this.clearOutputs();
        this.invalidateClosedCache();
        this.barDirections.fill(0);
        this.barSwingCounts.fill(0);
        this.barAntiPatternCounts.fill(0);
        this.hideLabels();
        super.reset();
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
            activePhlMap: new Map(),
            phlZones: [],
            activeDtfxMap: new Map(),
            dtfxZones: [],
            pullbackZones: [],
            phlBreakLabels: [],
            phlFlipCounts: new Map(),
            allFlips: [],
            recentHighs: [],
            recentLows: [],
            latestAtr14: null,
            latestAtrValid: false,
            latestAdx14: 0,
            latestAdxValid: false,
            latestRangePos: 0.5,
            latestRangeValid: false,
            latestBbWidth: 0,
            latestBbValid: false,
            latestSessionTag: 'ASIA'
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
        const phlZones = src.phlZones.map(z => phlCloneMap.get(z) ?? z);

        const activeDtfxMap = new Map<string, MutableDtfxZone>();
        const dtfxCloneMap = new Map<MutableDtfxZone, MutableDtfxZone>();
        for (const [k, v] of src.activeDtfxMap.entries()) {
            const c: MutableDtfxZone = { ...v, retestBars: [...v.retestBars] };
            activeDtfxMap.set(k, c);
            dtfxCloneMap.set(v, c);
        }
        const dtfxZones = src.dtfxZones.map(z => dtfxCloneMap.get(z) ?? z);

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
            activePhlMap,
            phlZones,
            activeDtfxMap,
            dtfxZones,
            pullbackZones: src.pullbackZones.map(p => ({ ...p, retestBars: [...p.retestBars] })),
            phlBreakLabels: [...src.phlBreakLabels],
            phlFlipCounts: new Map(src.phlFlipCounts),
            allFlips: [...src.allFlips],
            recentHighs: [...src.recentHighs],
            recentLows: [...src.recentLows],
            latestAtr14: src.latestAtr14,
            latestAtrValid: src.latestAtrValid,
            latestAdx14: src.latestAdx14,
            latestAdxValid: src.latestAdxValid,
            latestRangePos: src.latestRangePos,
            latestRangeValid: src.latestRangeValid,
            latestBbWidth: src.latestBbWidth,
            latestBbValid: src.latestBbValid,
            latestSessionTag: src.latestSessionTag
        };
    }

    private stepSingleBar(
        i: number,
        ctx: StepEngineContext,
        ds: DataStore,
        chartTfMs: number,
        phlCfg: PHLV4Config,
        dtfxCfg: DTFXStrictCBCConfig,
        pbOvershootTrigger: string,
        accountBalance: number,
        riskPct: number,
        slAtrMult: number,
        tpRMult: number
    ): void {
        const base = i * 6;
        const t = ds.data[base];
        const o = ds.data[base + 1];
        const h = ds.data[base + 2];
        const l = ds.data[base + 3];
        const c = ds.data[base + 4];
        const v = ds.data[base + 5];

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
            for (const az of ctx.activePhlMap.values()) {
                az.status = 'GAP_RESET';
                az.endBar = Math.max(az.startBar, endIdx);
            }
            ctx.activePhlMap.clear();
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
            ctx.atrState = undefined;
            ctx.vamState = undefined;
            ctx.rangeState = undefined;
            ctx.bbState = undefined;
            ctx.prevClose = null;
            ctx.prevTime = -1;
            ctx.teacherBarIdx = 0;
            ctx.recentHighs = [];
            ctx.recentLows = [];
            this.barDirections[i] = 0;
            this.barSwingCounts[i] = 0;
            this.barAntiPatternCounts[i] = 0;
            return;
        }

        const candle: ML1Candle = {
            time: t,
            open: o,
            high: h,
            low: l,
            close: c,
            volume: v,
            isSynthetic: false
        };

        const isDisc = ctx.prevTime !== -1 && t !== ctx.prevTime + chartTfMs;
        const resetFeatureRun = isDisc || ctx.teacherBarIdx === 0;

        const atrRes = updateWilderATR(h, l, ctx.prevClose, 14, ctx.atrState, resetFeatureRun);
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

        ctx.recentHighs.push(h);
        if (ctx.recentHighs.length > 16) ctx.recentHighs.shift();
        ctx.recentLows.push(l);
        if (ctx.recentLows.length > 16) ctx.recentLows.shift();

        ctx.latestAtr14 = atrVal;
        ctx.latestAtrValid = atrVal !== null;
        ctx.latestAdx14 = vamRes.adx14;
        ctx.latestAdxValid = vamRes.isAdxValid;
        ctx.latestRangePos = rangeRes.closePosition;
        ctx.latestRangeValid = rangeRes.isValid;
        ctx.latestBbWidth = bbRes.bbWidth;
        ctx.latestBbValid = bbRes.isWidthValid;
        ctx.latestSessionTag = getUtcSessionTag(t);

        const discCheck = classifyV5PHLDiscontinuity(candle, ctx.phlState.phlV4State, phlCfg, isDisc);
        const phlStep = stepPHLV5(
            candle,
            ctx.teacherBarIdx,
            ctx.phlState,
            phlCfg,
            isDisc,
            atrVal
        );
        ctx.phlState = phlStep.nextState;

        if (discCheck.effectiveDiscontinuity || phlStep.legContext.boundaryEventType === 'GAP_RESET') {
            finalizeActivePbZone(ctx.pbState, Math.max(0, i - 1), 'GAP_RESET', ctx.pullbackZones);
            ctx.pbState = createInitialPbTracker();
            ctx.swingState = createInitialSwingState();
            ctx.phlFlipCounts.clear();
        }

        const phlCreatedEvents = [];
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

                const sw = stepSwingState(ctx.swingState, dir, ev.breakType);
                ctx.phlBreakLabels.push({
                    barIndex: i,
                    sourceBarIndex: Number.isSafeInteger(ev.previousLevelBaseBarIndex) ? ev.previousLevelBaseBarIndex : i,
                    price: ev.previousLevelPrice,
                    dir,
                    breakType: ev.breakType,
                    swingCount: sw.nextCount,
                    isExhaustion: sw.isExhaustion
                });
                phlCreatedEvents.push(ev);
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
            }
        }

        if (!discCheck.effectiveDiscontinuity) {
            stepPullbackBar({
                st: ctx.pbState,
                barIdx: i,
                high: h,
                low: l,
                close: c,
                ohlcvData: ds.data,
                createdEvents: phlCreatedEvents,
                overshootTrigger: pbOvershootTrigger,
                out: ctx.pullbackZones
            });
        }

        const dtfxStep = stepDTFXStrictCBCV5(
            candle,
            ctx.teacherBarIdx,
            ctx.dtfxState,
            dtfxCfg,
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

                // Check 5m -> 5m flip: DTFX CREATED matching active 5m PHL direction while bar price overlaps active PHL zone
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
                    const risk = computeChronosRiskSizing({
                        dir,
                        entryPrice: c,
                        high: h,
                        low: l,
                        atr14: atrVal,
                        slAtrMult,
                        tpRMult,
                        accountBalance,
                        riskPct,
                        antiPatternFlags: antiFlags,
                        sessionTag: ctx.latestSessionTag,
                        swingCount,
                        isExhaustion
                    });

                    ctx.allFlips.push({
                        flipId: `${activePhl.zoneId}::${ev.zoneId}::${i}`,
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
                        sessionTag: ctx.latestSessionTag,
                        antiPatternFlags: antiFlags,
                        hasAntiPatternWarning: antiFlags.length > 0,
                        risk
                    });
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
        this.barDirections[i] = dirState;
        this.barSwingCounts[i] = ctx.swingState.dir === dirState ? ctx.swingState.count : 0;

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
            this.barAntiPatternCounts[i] = barFlags.length;
        } else {
            this.barAntiPatternCounts[i] = 0;
        }
    }

    public calculate(ds: DataStore): void {
        const len = ds.length;
        if (len === 0) {
            this.clearOutputs();
            this.invalidateClosedCache();
            this.lastCalculatedLength = 0;
            this.lastStateHash = '';
            return;
        }

        this.ensureCapacity(len);

        let chartTfMs = 60_000;
        if (len >= 2) {
            let minDt = Infinity;
            for (let k = 1; k < Math.min(len, 16); k++) {
                const delta = ds.data[k * 6] - ds.data[(k - 1) * 6];
                if (delta > 0 && delta < minDt) minDt = delta;
            }
            if (Number.isFinite(minDt)) chartTfMs = minDt;
        }

        const onlyFirstFlipPerZone = this.getParam<boolean>('onlyFirstFlipPerZone', false);
        const pbOvershootTrigger = this.getParam<string>('pbOvershootTrigger', 'Close Only');
        const accountBalance = this.getParam<number>('accountBalance', 10000);
        const riskPct = this.getParam<number>('riskPct', 1.0);
        const slAtrMult = this.getParam<number>('slAtrMult', 1.5);
        const tpRMult = this.getParam<number>('tpRMult', 2.0);
        const showPhlZones = this.getParam<boolean>('showPhlZones', true);
        const showDtfxZones = this.getParam<boolean>('showDtfxZones', true);
        const showPullbackZones = this.getParam<boolean>('showPullbackZones', true);
        const showPullbackHistory = this.getParam<boolean>('showPullbackHistory', false);
        const showFibTargets = this.getParam<boolean>('showFibTargets', true);
        const showSwingCounts = this.getParam<boolean>('showSwingCounts', true);
        const showAntiPatternWarnings = this.getParam<boolean>('showAntiPatternWarnings', true);

        const lastBase = (len - 1) * 6;
        const rev = (ds as any).revision ?? 0;
        const hash = [
            this.currentSymbol,
            chartTfMs,
            onlyFirstFlipPerZone,
            pbOvershootTrigger,
            accountBalance,
            riskPct,
            slAtrMult,
            tpRMult,
            showPhlZones,
            showDtfxZones,
            showPullbackZones,
            showPullbackHistory,
            showFibTargets,
            showSwingCounts,
            showAntiPatternWarnings,
            len,
            rev,
            ds.data[0],
            ds.data[lastBase],
            ds.data[lastBase + 1],
            ds.data[lastBase + 2],
            ds.data[lastBase + 3],
            ds.data[lastBase + 4]
        ].join(':');

        if (this.lastStateHash === hash && this.lastCalculatedLength === len) {
            return;
        }

        // Only 1m and 5m charts supported; clean no-op on 3m or >= 15m
        if (chartTfMs !== 60_000 && chartTfMs !== 300_000) {
            this.isSupportedTimeframe = false;
            this.clearOutputs();
            this.invalidateClosedCache();
            this.barDirections.fill(0, 0, len);
            this.barSwingCounts.fill(0, 0, len);
            this.barAntiPatternCounts.fill(0, 0, len);
            this.lastCalculatedLength = len;
            this.lastStateHash = hash;
            return;
        }

        this.isSupportedTimeframe = true;

        const baseTfLabel = chartTfMs === 60_000 ? '1m' : '5m';
        const sym = (typeof this.currentSymbol === 'string' && this.currentSymbol.trim().length > 0)
            ? this.currentSymbol.trim()
            : 'SOLUSDT';

        const phlCfg = createDefaultPHLV4Config(sym, baseTfLabel, chartTfMs, '5m');
        const dtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs(sym, baseTfLabel, chartTfMs, ['5m'])[0];

        const cacheKey = `${sym}:${chartTfMs}:${pbOvershootTrigger}:${accountBalance}:${riskPct}:${slAtrMult}:${tpRMult}:${ds.data[0]}`;
        const closedTarget = len - 1;
        const closedLastTs = closedTarget > 0 ? ds.data[(closedTarget - 1) * 6] : -1;
        const closedLastClose = closedTarget > 0 ? ds.data[(closedTarget - 1) * 6 + 4] : -1;

        const canReuseClosed =
            this.closedCacheKey === cacheKey &&
            this.closedSnap !== null &&
            (this.closedCount === closedTarget || (this.closedCount === closedTarget - 1 && closedTarget > 0)) &&
            (this.closedCount === 0 || (
                ds.data[(this.closedCount - 1) * 6] === this.closedLastTs &&
                ds.data[(this.closedCount - 1) * 6 + 4] === this.closedLastClose
            ));

        let closedCtx: StepEngineContext;
        let startClosedIdx = 0;

        if (!canReuseClosed) {
            this.barDirections.fill(0, 0, len);
            this.barSwingCounts.fill(0, 0, len);
            this.barAntiPatternCounts.fill(0, 0, len);
            closedCtx = ChronosV52SystemIndicator.createInitialContext();
            this.closedCacheKey = cacheKey;
            this.closedCount = 0;
            this.closedLastTs = -1;
            this.closedLastClose = -1;
            this.closedSnap = null;
        } else {
            closedCtx = this.closedSnap!;
            startClosedIdx = this.closedCount;
        }

        if (startClosedIdx < closedTarget) {
            for (let i = startClosedIdx; i < closedTarget; i++) {
                this.stepSingleBar(
                    i,
                    closedCtx,
                    ds,
                    chartTfMs,
                    phlCfg,
                    dtfxCfg,
                    pbOvershootTrigger,
                    accountBalance,
                    riskPct,
                    slAtrMult,
                    tpRMult
                );
            }
            this.closedCount = closedTarget;
            this.closedLastTs = closedLastTs;
            this.closedLastClose = closedLastClose;
            this.closedSnap = closedCtx;
        }

        // Never mutate closedCtx on forming bar len - 1
        const liveCtx = ChronosV52SystemIndicator.cloneContext(closedCtx);
        this.stepSingleBar(
            len - 1,
            liveCtx,
            ds,
            chartTfMs,
            phlCfg,
            dtfxCfg,
            pbOvershootTrigger,
            accountBalance,
            riskPct,
            slAtrMult,
            tpRMult
        );

        for (const az of liveCtx.activePhlMap.values()) {
            az.endBar = len - 1;
        }
        for (const dz of liveCtx.activeDtfxMap.values()) {
            dz.endBar = len - 1;
        }
        finalizeActivePbZone(liveCtx.pbState, len - 1, 'ACTIVE', liveCtx.pullbackZones);

        this.phlZones = liveCtx.phlZones;
        this.dtfxZones = liveCtx.dtfxZones;
        this.pullbackZones = liveCtx.pullbackZones;
        this.phlBreakLabels = liveCtx.phlBreakLabels;
        this.allFlips = liveCtx.allFlips;
        this.flips = onlyFirstFlipPerZone
            ? liveCtx.allFlips.filter(f => f.isFirstFlipForZone)
            : liveCtx.allFlips;
        this.latestSessionTag = liveCtx.latestSessionTag;
        this.latestAtr14 = liveCtx.latestAtr14;

        // Compute live/latest anti-patterns & risk snapshot
        const lastH = ds.data[lastBase + 2];
        const lastL = ds.data[lastBase + 3];
        const lastC = ds.data[lastBase + 4];
        const lastActivePhl = liveCtx.phlState.activeZones[0] ?? null;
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
                    slAtrMult,
                    tpRMult,
                    accountBalance,
                    riskPct,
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
                    slAtrMult,
                    tpRMult,
                    accountBalance,
                    riskPct,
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
        this.lastCalculatedLength = len;
        this.lastStateHash = hash;
    }

    public override update(ds: DataStore, _isClosedTick: boolean): void {
        if (this.lastCalculatedLength !== -1 && (ds.length > this.lastCalculatedLength + 2 || ds.length <= this.lastCalculatedLength)) {
            this.lastCalculatedLength = -1;
        }
        this.calculate(ds);
        this.lastCalculatedIdx = ds.length - 1;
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

    public render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0 || !this.isSupportedTimeframe) {
            this.hideLabels();
            return;
        }
        if (this.lastCalculatedLength !== r.dataStore.length) {
            this.calculate(r.dataStore);
            if (!this.isSupportedTimeframe) {
                this.hideLabels();
                return;
            }
        }

        const bullClr = parseColorAndAlpha(this.getParam<string>('bullColor', '#089981'), 1.0);
        const bearClr = parseColorAndAlpha(this.getParam<string>('bearColor', '#F23645'), 1.0);
        const deepClr = parseColorAndAlpha(this.getParam<string>('deepPbColor', '#2962FF'), 1.0);
        const shallowClr = parseColorAndAlpha(this.getParam<string>('shallowPbColor', '#FF9800'), 1.0);
        const pbAlpha = Math.max(0.02, Math.min(0.6, this.getParam<number>('pbZoneAlpha', 0.14)));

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

        const bR = ((bullClr.color >> 16) & 0xff) / 255;
        const bG = ((bullClr.color >> 8) & 0xff) / 255;
        const bB = (bullClr.color & 0xff) / 255;
        const rR = ((bearClr.color >> 16) & 0xff) / 255;
        const rG = ((bearClr.color >> 8) & 0xff) / 255;
        const rB = (bearClr.color & 0xff) / 255;

        // 1. 5m PHL Zones
        if (showPhlZones && this.phlZones.length > 0) {
            if (useGpu) {
                const phlKey = `${this.lastStateHash}:${bullClr.color}:${bearClr.color}:${this.phlZones.length}`;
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
                const dtfxKey = `${this.lastStateHash}:${bullClr.color}:${bearClr.color}:${this.dtfxZones.length}`;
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
                const pbGpuKey = `${this.lastStateHash}:${deepClr.color}:${shallowClr.color}:${showPullbackHistory}:${pbAlpha}:${this.pullbackZones.length}`;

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

        // 4. Viewport-culled Swing Count labels & 5m -> 5m Flip badges + SL/TP lines
        let mainLblIdx = 0;

        // BOS/MSS lines & Swing Counts (S1..S6)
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

            if (showSwingCounts && canDrawLabels && this.labelContainer) {
                const lbl = this.allocLabel(this.labelPool, this.labelContainer, mainLblIdx, 0.5, bl.dir === 1 ? 1 : 0);
                lbl.text = `${bl.breakType} ${formatSwingTag(bl.swingCount)}`;
                lbl.tint = bl.isExhaustion ? 0xFF9800 : clr;
                lbl.alpha = 0.95;
                lbl.x = Math.max(20, Math.min(layout.chartWidth - 20, (x1 + x2) * 0.5));
                lbl.y = bl.dir === 1 ? Math.max(12, y - 3) : Math.min(layout.mainChartHeight - 12, y + 3);
                lbl.visible = true;
                mainLblIdx++;
            }
        }

        // 5m -> 5m Flip diamond badges + First Flip A+ / Repeat Flip / Anti-Pattern labels
        if (this.flips.length > 0) {
            g.beginPath();
            let hasBullDiamonds = false;
            for (const fl of this.flips) {
                if (fl.dir !== 1 || fl.barIndex < visStart || fl.barIndex > visEnd) continue;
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
                if (fl.dir !== -1 || fl.barIndex < visStart || fl.barIndex > visEnd) continue;
                const fx = r.getCandleCenterX(fl.barIndex);
                const fy = r.priceToY(fl.entryPrice);
                if (fy < 0 || fy > layout.mainChartHeight) continue;
                const rad = fl.isFirstFlipForZone ? 5.5 : 3.5;
                g.moveTo(fx, fy - rad).lineTo(fx + rad, fy).lineTo(fx, fy + rad).lineTo(fx - rad, fy).closePath();
                hasBearDiamonds = true;
            }
            if (hasBearDiamonds) g.fill({ color: bearClr.color, alpha: 0.95 });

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
                    lbl.text = `${badge} ${formatSwingTag(fl.swingCount)} ${fl.sessionTag}${warnTxt}`;
                    lbl.tint = fl.hasAntiPatternWarning && showAntiPatternWarnings
                        ? 0xFFB300
                        : (fl.dir === 1 ? bullClr.color : bearClr.color);
                    lbl.alpha = fl.isFirstFlipForZone ? 1.0 : 0.78;
                    lbl.x = fx;
                    lbl.y = fl.dir === 1 ? Math.min(layout.mainChartHeight - 12, fy + 8) : Math.max(12, fy - 8);
                    lbl.visible = true;
                    mainLblIdx++;
                }
            }
        }

        // Latest Risk SL / TP guide lines on the rightmost visible edge
        if (this.latestRisk) {
            const xStart = Math.max(0, r.getCandleCenterX(Math.max(0, r.dataStore.length - 12)));
            const xEnd = Math.min(layout.chartWidth, r.getCandleCenterX(r.dataStore.length - 1) + sp * 4);
            const ySl = r.priceToY(this.latestRisk.slPrice);
            const yTp = r.priceToY(this.latestRisk.tpPrice);
            if (ySl >= 0 && ySl <= layout.mainChartHeight) {
                StrokeEngine.drawLine(g, xStart, ySl, xEnd, ySl, { color: bearClr.color, width: 1, alpha: 0.75, style: 'dashed', dashLength: 3, gapLength: 3 });
            }
            if (yTp >= 0 && yTp <= layout.mainChartHeight) {
                StrokeEngine.drawLine(g, xStart, yTp, xEnd, yTp, { color: bullClr.color, width: 1, alpha: 0.75, style: 'dashed', dashLength: 3, gapLength: 3 });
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

        if (flipAtBar) {
            const tag = flipAtBar.isFirstFlipForZone ? 'A+ 1st Flip' : `Repeat Flip #${flipAtBar.flipIndexInZone}`;
            const sizeStr = `Qty:${flipAtBar.risk.positionSize.toFixed(2)}${flipAtBar.risk.sizeDown50Pct ? ' (50%)' : ''}`;
            return {
                label: this.name,
                valueStr: `${tag}${swTag} ${flipAtBar.sessionTag} ${sizeStr}`,
                valueColor: flipAtBar.dir === 1 ? bullClr : bearClr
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
            valueStr: `${dirLabel}${swTag}${pbStr} ${this.latestSessionTag}${warnStr}${riskStr}`,
            valueColor: dir === 1 ? bullClr : dir === -1 ? bearClr : defaultTextClr
        };
    }

    public destroy(): void {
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
        this.invalidateClosedCache();
        this.barDirections = new Int8Array(0);
        this.barSwingCounts = new Uint8Array(0);
        this.barAntiPatternCounts = new Uint8Array(0);
        this.gpuPhlData = new Float32Array(0);
        this.gpuDtfxData = new Float32Array(0);
        this.gpuPbData = new Float32Array(0);
    }
}
