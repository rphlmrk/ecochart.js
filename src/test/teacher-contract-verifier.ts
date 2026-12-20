import { DataStore } from '../data/DataStore';
import type { IndicatorLayout } from '../indicators/Indicator';
import { IndicatorRegistry } from '../indicators/IndicatorRegistry';
import {
    CausalTeacherIndicator,
    deepFreezeValue,
    stableSerializeState,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherRunOutput
} from '../indicators/CausalTeacherIndicator';
import { TIER_C_V5_1_QUARANTINE_LIST } from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import { TemplateTeacherIndicator } from '../indicators/plugins/TemplateTeacherIndicator';
import { StrictCBCZigZagIndicator } from '../indicators/plugins/StrictCBCZigZagIndicator';
import { ChronosV52SystemIndicator } from '../indicators/plugins/ChronosV52SystemIndicator';
import { ProtectedHighsLowsIndicator } from '../indicators/plugins/ProtectedHighsLowsIndicator';
import { DTFXStrictCBCIndicator } from '../indicators/plugins/DTFXStrictCBCIndicator';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[TeacherContractViolation] ${msg}`);
}

function expectThrows(fn: () => void, label: string): void {
    let threw = false;
    try {
        fn();
    } catch {
        threw = true;
    }
    assert(threw, `${label} must throw`);
}

const POST_GAP_INDEX_KEYS = new Set([
    'barIndex',
    'sourceBarIndex',
    'confirmationBarIndex',
    'confirmedBarIndex',
    'candidateBarIndex',
    'confirmedPivotBarIndex',
    'confirmedPivotConfirmedBarIndex',
    'startBar',
    'endBar',
    'anchorBar',
    'entryBar',
    'exitBarIndex',
    'signalBarIndex'
]);

const MONOTONIC_SEQUENCE_OR_ID_KEYS = new Set([
    'id',
    'eventId',
    'zoneId',
    'phlZoneId',
    'dtfxZoneId',
    'phlLegId',
    'lifecycleId',
    'flipId',
    'tradeId',
    'pivotId',
    'confirmedPivotId',
    'eventSeq',
    'zoneSeq',
    'dtfxZoneSeq',
    'tradeSeq',
    'nextPivotId'
]);

function normalizeForPostGapEquivalence(value: unknown, barOffset: number): unknown {
    if (value === null || value === undefined || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(item => normalizeForPostGapEquivalence(item, barOffset));
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    const out: Record<string, unknown> = {};
    for (const key of keys) {
        const val = rec[key];
        if (MONOTONIC_SEQUENCE_OR_ID_KEYS.has(key)) {
            out[key] = '<SEQ>';
        } else if (POST_GAP_INDEX_KEYS.has(key) && typeof val === 'number' && Number.isSafeInteger(val)) {
            out[key] = val >= barOffset ? val - barOffset : val;
        } else if (key === 'retestBars' && Array.isArray(val)) {
            out[key] = val.map(b => (typeof b === 'number' && Number.isSafeInteger(b) && b >= barOffset ? b - barOffset : b));
        } else {
            out[key] = normalizeForPostGapEquivalence(val, barOffset);
        }
    }
    return out;
}

export function makeDefaultContractCandles(
    count: number,
    startTimeMs = Date.UTC(2026, 9, 15, 0, 0, 0),
    intervalMs = 60_000
): CausalTeacherBar[] {
    const out: CausalTeacherBar[] = [];
    let p = 100;
    for (let i = 0; i < count; i++) {
        const cycle = Math.floor(i / 28) % 2 === 0 ? 1 : -1;
        const micro = i % 5 === 0 ? -0.45 * cycle : 0.72 * cycle;
        const open = p;
        const close = Math.max(20, open + micro);
        const high = Math.max(open, close) + 0.45;
        const low = Math.min(open, close) - 0.45;
        out.push({
            time: startTimeMs + i * intervalMs,
            open,
            high,
            low,
            close,
            volume: 120 + (i % 7) * 15,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

function toDataStore(candles: readonly CausalTeacherBar[], interval = '1m'): DataStore {
    const ds = new DataStore(Math.max(16, candles.length));
    ds.interval = interval;
    ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
    return ds;
}

export class GraphicsSpy {
    public rects: Array<{ x: number; y: number; w: number; h: number }> = [];
    public fills: Array<{ color: number; alpha: number }> = [];
    public strokes: Array<{ color: number; width: number; alpha: number }> = [];
    public circles: Array<{ x: number; y: number; r: number }> = [];
    public segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    private curX = 0;
    private curY = 0;

    public clear() {
        this.rects = [];
        this.fills = [];
        this.strokes = [];
        this.circles = [];
        this.segments = [];
        return this;
    }
    public beginPath() { return this; }
    public closePath() { return this; }
    public rect(x: number, y: number, w: number, h: number) { this.rects.push({ x, y, w, h }); return this; }
    public roundRect(x: number, y: number, w: number, h: number) { this.rects.push({ x, y, w, h }); return this; }
    public circle(x: number, y: number, r: number) { this.circles.push({ x, y, r }); return this; }
    public arc(x: number, y: number, r: number) { this.circles.push({ x, y, r }); return this; }
    public poly(_pts: number[]) { return this; }
    public moveTo(x: number, y: number) { this.curX = x; this.curY = y; return this; }
    public lineTo(x: number, y: number) {
        this.segments.push({ x1: this.curX, y1: this.curY, x2: x, y2: y });
        this.curX = x;
        this.curY = y;
        return this;
    }
    public fill(opts: { color: number; alpha: number }) { this.fills.push(opts); return this; }
    public stroke(opts: { color: number; width: number; alpha: number }) { this.strokes.push(opts); return this; }
    public setStrokeStyle(_opts: unknown) { return this; }
    public setFillStyle(_opts: unknown) { return this; }

    public getCommandCount(): number {
        return this.rects.length + this.circles.length + this.segments.length + this.fills.length + this.strokes.length;
    }
}

interface MockRendererSpy {
    dataStore: DataStore;
    candleSpacing: number;
    zoom: number;
    cameraX: number;
    isInitialized: boolean;
    app: { screen: { width: number; height: number } };
    indicatorMainContainer: { addChild: (_c: unknown) => void; removeChild: (_c: unknown) => void };
    gpuMeshCalls: string[];
    removedMeshPrefixes: string[];
    getCandleCenterX: (idx: number) => number;
    priceToY: (p: number) => number;
    drawGPUZoneBoxes: (meshId: string, ..._rest: unknown[]) => void;
    drawGPULine: (meshId: string, ..._rest: unknown[]) => void;
    removeIndicatorMesh: (meshIdPrefix: string) => void;
}

function makeMockRenderer(ds: DataStore): MockRendererSpy {
    const gpuMeshCalls: string[] = [];
    const removedMeshPrefixes: string[] = [];
    return {
        dataStore: ds,
        candleSpacing: 10,
        zoom: 1,
        cameraX: 0,
        isInitialized: false,
        app: { screen: { width: 1200, height: 800 } },
        indicatorMainContainer: { addChild: () => {}, removeChild: () => {} },
        gpuMeshCalls,
        removedMeshPrefixes,
        getCandleCenterX: (idx: number) => idx * 10 + 5,
        priceToY: (p: number) => 1000 - p * 5,
        drawGPUZoneBoxes: (meshId: string) => { gpuMeshCalls.push(meshId); },
        drawGPULine: (meshId: string) => { gpuMeshCalls.push(meshId); },
        removeIndicatorMesh: (meshIdPrefix: string) => { removedMeshPrefixes.push(meshIdPrefix); }
    };
}

const QUARANTINE_EXACT_LOWER = new Set(TIER_C_V5_1_QUARANTINE_LIST.map(k => k.toLowerCase()));
const QUARANTINE_NO_UNDERSCORE = new Set(
    TIER_C_V5_1_QUARANTINE_LIST.map(k => k.toLowerCase().replace(/_/g, ''))
);

function assertZeroTierCLeakageRecursive(
    value: unknown,
    path: string,
    seen = new WeakSet<object>()
): void {
    if (value === null || typeof value !== 'object') return;
    const obj = value as object;
    if (seen.has(obj) || ArrayBuffer.isView(obj)) return;
    seen.add(obj);

    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
            assertZeroTierCLeakageRecursive(obj[i], `${path}[${i}]`, seen);
        }
        return;
    }

    for (const [key, val] of Object.entries(obj)) {
        const lower = key.toLowerCase();
        const stripped = lower.replace(/^tiera_|^v5_/, '');
        const noUnderscore = lower.replace(/_/g, '');
        if (
            QUARANTINE_EXACT_LOWER.has(lower) ||
            QUARANTINE_EXACT_LOWER.has(stripped) ||
            QUARANTINE_NO_UNDERSCORE.has(noUnderscore)
        ) {
            throw new Error(`Tier-C Leakage Detected at '${path}.${key}'`);
        }
        assertZeroTierCLeakageRecursive(val, `${path}.${key}`, seen);
    }
}

export interface HtfContractConfig<TConfig> {
    readonly label: string;
    readonly tfMs: number;
    readonly params: Record<string, unknown>;
    readonly configOverride?: Partial<TConfig>;
    readonly allowIntrabarRetestEvents?: boolean;
}

export interface TeacherContractVerifyOptions<TConfig = unknown, TState = unknown, TTelemetry = unknown> {
    readonly createIndicator: () => CausalTeacherIndicator<TConfig, TState, TTelemetry>;
    readonly name?: string;
    readonly baseIntervalMs?: number;
    readonly baseTimeframeLabel?: string;
    readonly createCandles?: (count: number, startTimeMs: number, intervalMs: number) => readonly CausalTeacherBar[];
    readonly barCount?: number;
    readonly nativeParams?: Record<string, unknown>;
    readonly htfConfigs?: ReadonlyArray<HtfContractConfig<TConfig>>;
    readonly expectEvents?: boolean;
    readonly requireRegistryRoundTrip?: boolean;
    readonly throwOnFailure?: boolean;
    readonly assertStateInvariants?: (state: TState, barIndex: number) => void;
}

export interface GateVerificationResult {
    readonly gate: string;
    readonly passed: boolean;
    readonly details: string;
}

export interface TeacherContractVerifyResult {
    readonly name: string;
    readonly passed: boolean;
    readonly gateResults: readonly GateVerificationResult[];
}

export function verifyTeacherIndicatorContract<TConfig, TState, TTelemetry>(
    options: TeacherContractVerifyOptions<TConfig, TState, TTelemetry>
): TeacherContractVerifyResult {
    const name = options.name ?? 'CausalTeacherIndicator';
    const baseIntervalMs = options.baseIntervalMs ?? 60_000;
    const baseTfLabel = options.baseTimeframeLabel ?? '1m';
    const N = options.barCount ?? 180;
    const t0 = Date.UTC(2026, 9, 15, 0, 0, 0);
    const makeCandles = options.createCandles ?? makeDefaultContractCandles;
    const candles = makeCandles(N, t0, baseIntervalMs);
    const expectEvents = options.expectEvents ?? true;
    const requireRegistryRoundTrip = options.requireRegistryRoundTrip ?? true;

    const buildConfiguredIndicator = (params?: Record<string, unknown>) => {
        const ind = options.createIndicator();
        if (options.nativeParams) ind.updateParams(options.nativeParams);
        if (params) ind.updateParams(params);
        return ind;
    };

    const gateResults: GateVerificationResult[] = [];
    const gate1Result: { fullRun?: CausalTeacherRunOutput<TState, TTelemetry> } = {};
    const runGate = (gate: string, fn: () => string) => {
        try {
            const details = fn();
            gateResults.push({ gate, passed: true, details });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            gateResults.push({ gate, passed: false, details: msg });
        }
    };

    // -------------------------------------------------------------------------
    // Gate 1: Exhaustive Prefix-Invariance (k = 1..N)
    // -------------------------------------------------------------------------
    runGate('Gate 1: Exhaustive Prefix-Invariance (k=1..N)', () => {
        const fullInd = buildConfiguredIndicator();
        const fullRun = fullInd.runTeacher(candles, undefined, { baseIntervalMs, strictMode: true });
        gate1Result.fullRun = fullRun;
        assert(fullRun.telemetry.length === N, `Expected ${N} telemetry rows, got ${fullRun.telemetry.length}`);
        const fullTelJson = fullRun.telemetry.map(t => JSON.stringify(t));
        const fullEventJson = fullRun.events.map(e => JSON.stringify(e));
        const fullEventConfirmationIndices = fullRun.events.map(e => e.confirmationBarIndex);
        if (expectEvents) {
            assert(fullRun.events.length > 0, `${name}: expected at least 1 event on ${N}-bar test stream`);
        }

        for (const ev of fullRun.events) {
            assert(
                Number.isSafeInteger(ev.sourceBarIndex) &&
                ev.sourceBarIndex >= 0 &&
                ev.sourceBarIndex <= ev.confirmationBarIndex &&
                ev.confirmationBarIndex < N,
                `Invalid event bar indices: source=${ev.sourceBarIndex}, confirm=${ev.confirmationBarIndex}`
            );
            assert(
                ev.confirmationTimestamp === candles[ev.confirmationBarIndex].time,
                `Event confirmationTimestamp mismatch at bar ${ev.confirmationBarIndex}`
            );
        }

        for (let k = 1; k <= N; k++) {
            const prefixInd = buildConfiguredIndicator();
            const prefixRun = prefixInd.runTeacher(candles.slice(0, k), undefined, { baseIntervalMs, strictMode: false });
            assert(prefixRun.telemetry.length === k, `Prefix k=${k}: expected ${k} telemetry rows`);
            for (let j = 0; j < k; j++) {
                assert(
                    JSON.stringify(prefixRun.telemetry[j]) === fullTelJson[j],
                    `Lookahead detected in telemetry at prefix k=${k}, bar=${j}`
                );
            }
            const expectedPrefixEvents = fullEventJson.filter((_, index) => fullEventConfirmationIndices[index] < k);
            assert(
                JSON.stringify(prefixRun.events.map(e => JSON.stringify(e))) === JSON.stringify(expectedPrefixEvents),
                `Lookahead detected in events at prefix k=${k}`
            );
        }

        const chartInd = buildConfiguredIndicator();
        const dsFull = toDataStore(candles, baseTfLabel);
        chartInd.calculate(dsFull);
        assert(
            JSON.stringify(chartInd.getCachedTelemetry()) === JSON.stringify(fullRun.telemetry),
            'Chart calculate(ds) telemetry diverged from runTeacher()'
        );
        assert(
            JSON.stringify(chartInd.getCachedEvents()) === JSON.stringify(fullRun.events),
            'Chart calculate(ds) events diverged from runTeacher()'
        );

        return `Verified k=1..${N} prefixes (${fullRun.events.length} events)`;
    });

    // -------------------------------------------------------------------------
    // Gate 2: Live-Tick Non-Corruption (isClosedTick = false -> true)
    // -------------------------------------------------------------------------
    runGate('Gate 2: Live-Tick Non-Corruption (isClosedTick=false -> true)', () => {
        const M = Math.min(N, 80);
        assert(M >= 10, 'Need >= 10 bars for Gate 2');
        const subCandles = candles.slice(0, M);
        const cLast = subCandles[M - 1];

        // 2a. Wild intra-bar spikes with isClosedTick=false must not corrupt 0..M-2 closed cache
        const indLive = buildConfiguredIndicator();
        const dsLive = toDataStore(subCandles.slice(0, M - 1), baseTfLabel);
        indLive.calculate(dsLive);
        assert(indLive.getClosedBarCount() === M - 2, `Expected initial closedCount=${M - 2} after calculate(), got ${indLive.getClosedBarCount()}`);
        indLive.update(dsLive, true);
        assert(indLive.getClosedBarCount() === M - 1, `Expected closedCount=${M - 1} after close tick, got ${indLive.getClosedBarCount()}`);

        const closedTelSnapshot = JSON.stringify(indLive.getCachedTelemetry().slice(0, M - 1));
        const closedEvSnapshot = JSON.stringify(indLive.getCachedEvents().filter(e => e.confirmationBarIndex < M - 1));

        dsLive.appendOrUpdate(cLast.time, cLast.open, cLast.open + 55, Math.max(1, cLast.open - 1), cLast.open + 45, cLast.volume + 500);
        indLive.update(dsLive, false);
        assert(indLive.getClosedBarCount() === M - 1, 'isClosedTick=false must not advance closedBarCount');
        assert(
            JSON.stringify(indLive.getCachedTelemetry().slice(0, M - 1)) === closedTelSnapshot,
            'Live bull spike corrupted closed telemetry 0..M-2'
        );
        assert(
            JSON.stringify(indLive.getCachedEvents().filter(e => e.confirmationBarIndex < M - 1)) === closedEvSnapshot,
            'Live bull spike corrupted closed events 0..M-2'
        );

        dsLive.appendOrUpdate(cLast.time, cLast.open, cLast.open + 55, Math.max(1, cLast.open - 55), Math.max(1, cLast.open - 45), cLast.volume + 900);
        indLive.update(dsLive, false);
        assert(indLive.getClosedBarCount() === M - 1, 'Second live tick must not advance closedBarCount');
        assert(
            JSON.stringify(indLive.getCachedTelemetry().slice(0, M - 1)) === closedTelSnapshot,
            'Live bear spike corrupted closed telemetry 0..M-2'
        );

        // Overwrite forming bar M-1 back to true final candle in buffer & settle with isClosedTick=true
        const lastBase = (M - 1) * 6;
        dsLive.data[lastBase + 1] = cLast.open;
        dsLive.data[lastBase + 2] = cLast.high;
        dsLive.data[lastBase + 3] = cLast.low;
        dsLive.data[lastBase + 4] = cLast.close;
        dsLive.data[lastBase + 5] = cLast.volume;
        dsLive.revision++;
        indLive.update(dsLive, true);
        assert(indLive.getClosedBarCount() === M, `Close tick must settle closedBarCount=${M}, got ${indLive.getClosedBarCount()}`);

        // 2b. Clean forming tick inside true bar bounds -> settle isClosedTick=true -> exact parity vs batch
        const indSettle = buildConfiguredIndicator();
        const dsSettle = toDataStore(subCandles.slice(0, M - 1), baseTfLabel);
        indSettle.calculate(dsSettle);
        indSettle.update(dsSettle, true);
        dsSettle.appendOrUpdate(cLast.time, cLast.open, cLast.open, cLast.open, cLast.open, 1);
        indSettle.update(dsSettle, false);
        assert(indSettle.getClosedBarCount() === M - 1, 'Forming tick before close must keep closedBarCount=M-1');

        dsSettle.appendOrUpdate(cLast.time, cLast.open, cLast.high, cLast.low, cLast.close, cLast.volume);
        indSettle.update(dsSettle, true);
        assert(indSettle.getClosedBarCount() === M, `Close tick must settle closedBarCount=${M}`);

        const indBatch = buildConfiguredIndicator();
        const dsBatch = toDataStore(subCandles, baseTfLabel);
        indBatch.calculate(dsBatch);

        assert(
            JSON.stringify(indLive.getCachedTelemetry()) === JSON.stringify(indBatch.getCachedTelemetry()) &&
            JSON.stringify(indLive.getCachedEvents()) === JSON.stringify(indBatch.getCachedEvents()),
            'Settled indicator after wild forming ticks diverged from batch baseline'
        );
        assert(
            JSON.stringify(indSettle.getCachedTelemetry()) === JSON.stringify(indBatch.getCachedTelemetry()) &&
            JSON.stringify(indSettle.getCachedEvents()) === JSON.stringify(indBatch.getCachedEvents()),
            'Settled indicator after forming tick diverged from batch baseline'
        );

        return `Verified non-corruption & clean settlement across ${M} bars`;
    });

    // -------------------------------------------------------------------------
    // Gate 3: Discontinuity & Gap Reset
    // -------------------------------------------------------------------------
    runGate('Gate 3: Discontinuity & Gap Reset (Explicit, Missing 1m, HTF Gaps)', () => {
        const gapIdx = Math.floor(N / 2);

        // 3a. Explicit discontinuity via stepBarStrict + fresh post-gap equivalence
        const indExp = buildConfiguredIndicator();
        const cfg = indExp.createConfig();
        let st = indExp.createInitialTeacherState(cfg);
        let prevTime: number | null = null;
        let preGapStateSerialized = '';
        let postGapStateSerialized = '';
        const expTelemetry: TTelemetry[] = [];
        const expEvents: CausalTeacherEvent[] = [];

        for (let i = 0; i < N; i++) {
            const c = candles[i];
            if (i === gapIdx) {
                preGapStateSerialized = stableSerializeState(st);
            }
            const res = indExp.stepBarStrict({
                candle: c,
                barIndex: i,
                prevState: st,
                config: cfg,
                isDiscontinuity: i === gapIdx,
                expectedPrevBarIndex: i === 0 ? null : i - 1,
                expectedPrevTimestamp: prevTime,
                baseIntervalMs,
                strictImmutability: true
            });
            st = res.nextState;
            if (i === gapIdx) {
                postGapStateSerialized = stableSerializeState(st);
                assert(
                    postGapStateSerialized !== preGapStateSerialized,
                    `Explicit discontinuity at bar ${gapIdx} must reset/transition state (postGapState === preGapState)`
                );
            }
            options.assertStateInvariants?.(st, i);
            expTelemetry.push(res.telemetry);
            if (res.events) expEvents.push(...res.events);
            prevTime = c.time;
        }

        for (const ev of expEvents) {
            if (ev.confirmationBarIndex >= gapIdx) {
                assert(
                    ev.sourceBarIndex >= gapIdx,
                    `Post-discontinuity event referenced pre-gap bar ${ev.sourceBarIndex} < ${gapIdx}`
                );
            }
            if (ev.eventType === 'GAP_RESET') {
                assert(ev.confirmationBarIndex === gapIdx, 'GAP_RESET event emitted on non-gap bar');
            }
        }

        const freshExpInd = buildConfiguredIndicator();
        const freshExpRun = freshExpInd.runTeacher(candles.slice(gapIdx), undefined, {
            baseIntervalMs,
            strictMode: false
        });
        assert(
            JSON.stringify(normalizeForPostGapEquivalence(expTelemetry.slice(gapIdx), gapIdx)) ===
            JSON.stringify(normalizeForPostGapEquivalence(freshExpRun.telemetry, 0)),
            '3a: Post-discontinuity telemetry failed fresh post-gap runTeacher equivalence'
        );
        const expPostEvents = expEvents.filter(e => e.confirmationBarIndex >= gapIdx && e.eventType !== 'GAP_RESET');
        assert(
            JSON.stringify(normalizeForPostGapEquivalence(expPostEvents, gapIdx)) ===
            JSON.stringify(normalizeForPostGapEquivalence(freshExpRun.events, 0)),
            '3a: Post-discontinuity events failed fresh post-gap runTeacher equivalence'
        );

        // 3b. Missing 1m bar (implicit gap via missing timestamp) + fresh post-gap equivalence
        const dropIdx = Math.floor(N / 2);
        const gapped1m = candles.filter((_, i) => i !== dropIdx);
        const indMiss = buildConfiguredIndicator();
        const missRun = indMiss.runTeacher(gapped1m, undefined, { baseIntervalMs, strictMode: true });
        for (const ev of missRun.events) {
            if (ev.confirmationBarIndex >= dropIdx) {
                assert(
                    ev.sourceBarIndex >= dropIdx,
                    `Missing-1m post-gap event leaked pre-gap sourceBarIndex=${ev.sourceBarIndex}`
                );
            }
        }
        const indMissChart = buildConfiguredIndicator();
        indMissChart.calculate(toDataStore(gapped1m, baseTfLabel));
        assert(
            JSON.stringify(indMissChart.getCachedEvents()) === JSON.stringify(missRun.events),
            'Chart calculate() on gapped 1m stream diverged from runTeacher()'
        );

        const freshMissInd = buildConfiguredIndicator();
        const freshMissRun = freshMissInd.runTeacher(gapped1m.slice(dropIdx), undefined, {
            baseIntervalMs,
            strictMode: false
        });
        assert(
            JSON.stringify(normalizeForPostGapEquivalence(missRun.telemetry.slice(dropIdx), dropIdx)) ===
            JSON.stringify(normalizeForPostGapEquivalence(freshMissRun.telemetry, 0)),
            '3b: Post-missing-1m telemetry failed fresh post-gap runTeacher equivalence'
        );
        const missPostEvents = missRun.events.filter(e => e.confirmationBarIndex >= dropIdx && e.eventType !== 'GAP_RESET');
        assert(
            JSON.stringify(normalizeForPostGapEquivalence(missPostEvents, dropIdx)) ===
            JSON.stringify(normalizeForPostGapEquivalence(freshMissRun.events, 0)),
            '3b: Post-missing-1m events failed fresh post-gap runTeacher equivalence'
        );

        // 3c. HTF mid-bucket & boundary gaps + fresh post-gap equivalence
        let htfChecked = 0;
        if (options.htfConfigs) {
            for (const htfCfg of options.htfConfigs) {
                const stepsPerBucket = Math.round(htfCfg.tfMs / baseIntervalMs);
                assert(stepsPerBucket > 1, `HTF ${htfCfg.label} must span > 1 base bar`);
                const bucketAlignedIdx = Math.floor((N / 2) / stepsPerBucket) * stepsPerBucket;
                const dropFirst = bucketAlignedIdx;
                const dropMid = bucketAlignedIdx + Math.floor(stepsPerBucket / 2);
                const dropFinal = bucketAlignedIdx + stepsPerBucket - 1;

                for (const [posLabel, dIdx] of [
                    ['bucket-start', dropFirst],
                    ['mid-bucket', dropMid],
                    ['bucket-final', dropFinal]
                ] as const) {
                    const corruptHtf = candles.filter((_, i) => i !== dIdx);
                    const indHtfGap = buildConfiguredIndicator(htfCfg.params);
                    const runHtfGap = indHtfGap.runTeacher(corruptHtf, htfCfg.configOverride, {
                        baseIntervalMs,
                        strictMode: true
                    });
                    for (const ev of runHtfGap.events) {
                        if (ev.confirmationBarIndex >= dIdx) {
                            assert(
                                ev.sourceBarIndex >= dIdx,
                                `${htfCfg.label} (${posLabel}) post-gap event leaked pre-gap source ${ev.sourceBarIndex}`
                            );
                        }
                    }

                    const freshHtfInd = buildConfiguredIndicator(htfCfg.params);
                    const freshHtfRun = freshHtfInd.runTeacher(corruptHtf.slice(dIdx), htfCfg.configOverride, {
                        baseIntervalMs,
                        strictMode: false
                    });
                    assert(
                        JSON.stringify(normalizeForPostGapEquivalence(runHtfGap.telemetry.slice(dIdx), dIdx)) ===
                        JSON.stringify(normalizeForPostGapEquivalence(freshHtfRun.telemetry, 0)),
                        `3c: ${htfCfg.label} (${posLabel}) post-gap telemetry failed fresh post-gap runTeacher equivalence`
                    );
                    const htfPostEvents = runHtfGap.events.filter(
                        e => e.confirmationBarIndex >= dIdx && e.eventType !== 'GAP_RESET'
                    );
                    assert(
                        JSON.stringify(normalizeForPostGapEquivalence(htfPostEvents, dIdx)) ===
                        JSON.stringify(normalizeForPostGapEquivalence(freshHtfRun.events, 0)),
                        `3c: ${htfCfg.label} (${posLabel}) post-gap events failed fresh post-gap runTeacher equivalence`
                    );
                }
                htfChecked++;
            }
        }

        return `Verified explicit discontinuity, missing 1m bar, ${htfChecked} HTF gap config(s) & fresh post-gap equivalence`;
    });

    // -------------------------------------------------------------------------
    // Gate 4: HTF Bucket-Close Integrity
    // -------------------------------------------------------------------------
    runGate('Gate 4: HTF Bucket-Close Integrity', () => {
        if (!options.htfConfigs || options.htfConfigs.length === 0) {
            return 'SKIPPED (native-only indicator; no htfConfigs provided)';
        }

        for (const htfCfg of options.htfConfigs) {
            const stepsPerBucket = Math.round(htfCfg.tfMs / baseIntervalMs);
            const indHtf = buildConfiguredIndicator(htfCfg.params);
            const fullHtf = indHtf.runTeacher(candles, htfCfg.configOverride, { baseIntervalMs, strictMode: true });

            if (!htfCfg.allowIntrabarRetestEvents) {
                for (const ev of fullHtf.events) {
                    assert(
                        (ev.confirmationTimestamp + baseIntervalMs) % htfCfg.tfMs === 0,
                        `${htfCfg.label}: event confirmed before HTF bucket close at ts=${ev.confirmationTimestamp}`
                    );
                }
            }

            // Truncate inside a forming HTF bucket -> must emit zero HTF-close events for that incomplete bucket
            const partialEnd = Math.min(N - 1, stepsPerBucket * Math.max(4, Math.floor(N / (stepsPerBucket * 2))) - 1);
            const indPartial = buildConfiguredIndicator(htfCfg.params);
            const partialRun = indPartial.runTeacher(candles.slice(0, partialEnd), htfCfg.configOverride, {
                baseIntervalMs,
                strictMode: true
            });
            const trailingBucketStart = partialEnd - (stepsPerBucket - 1);
            for (const ev of partialRun.events) {
                if (!htfCfg.allowIntrabarRetestEvents || !ev.eventType.includes('RETEST')) {
                    assert(
                        ev.confirmationBarIndex < trailingBucketStart,
                        `${htfCfg.label}: emitted event from incomplete trailing bucket at bar ${ev.confirmationBarIndex}`
                    );
                }
            }

            // Partial opening bucket rejection: start stream mid-bucket at t0 + baseIntervalMs
            const midStartTs = t0 + baseIntervalMs;
            const midCandles = makeCandles(N, midStartTs, baseIntervalMs);
            const firstFullBucketStart = Math.ceil(midStartTs / htfCfg.tfMs) * htfCfg.tfMs;
            const firstFullBucketClose = firstFullBucketStart + htfCfg.tfMs - baseIntervalMs;

            const indMid = buildConfiguredIndicator(htfCfg.params);
            const midRun = indMid.runTeacher(midCandles, htfCfg.configOverride, { baseIntervalMs, strictMode: true });
            for (const ev of midRun.events) {
                assert(
                    ev.confirmationTimestamp >= firstFullBucketClose,
                    `${htfCfg.label}: leaked event from partial opening bucket at ts=${ev.confirmationTimestamp} < ${firstFullBucketClose}`
                );
            }
        }

        return `Verified ${options.htfConfigs.length} HTF config(s) for bucket-close & opening-bucket rejection`;
    });

    // -------------------------------------------------------------------------
    // Gate 5: Chronology & Boundary Rejection + prevState Immutability
    // -------------------------------------------------------------------------
    runGate('Gate 5: Chronology & Boundary Rejection + prevState Immutability', () => {
        const indB = buildConfiguredIndicator();
        const cfgB = indB.createConfig();

        // Duplicate timestamp
        expectThrows(
            () => indB.runTeacher([candles[0], { ...candles[1], time: candles[0].time }], undefined, { baseIntervalMs }),
            'Duplicate timestamp'
        );
        // Descending timestamp
        expectThrows(
            () => indB.runTeacher([candles[0], candles[1], { ...candles[2], time: candles[0].time }], undefined, { baseIntervalMs }),
            'Descending timestamp'
        );
        // Off-grid timestamp
        expectThrows(
            () => indB.runTeacher([{ ...candles[0], time: candles[0].time + 1000 }], undefined, { baseIntervalMs }),
            'Off-grid timestamp'
        );
        // Invalid OHLCV geometry
        expectThrows(
            () => indB.runTeacher([{ ...candles[0], high: candles[0].low - 1 }], undefined, { baseIntervalMs }),
            'Invalid OHLCV (high < low)'
        );
        expectThrows(
            () => indB.runTeacher([{ ...candles[0], close: 0 }], undefined, { baseIntervalMs }),
            'Invalid OHLCV (close <= 0)'
        );
        expectThrows(
            () => indB.runTeacher([{ ...candles[0], volume: -5 }], undefined, { baseIntervalMs }),
            'Invalid OHLCV (volume < 0)'
        );

        // Skipped barIndex & initial barIndex != 0
        const s0 = indB.createInitialTeacherState(cfgB);
        expectThrows(
            () => indB.stepBarStrict({
                candle: candles[0],
                barIndex: 1,
                prevState: s0,
                config: cfgB,
                isDiscontinuity: false,
                expectedPrevBarIndex: null,
                expectedPrevTimestamp: null,
                baseIntervalMs
            }),
            'Initial barIndex != 0'
        );

        const step0 = indB.stepBarStrict({
            candle: candles[0],
            barIndex: 0,
            prevState: s0,
            config: cfgB,
            isDiscontinuity: false,
            expectedPrevBarIndex: null,
            expectedPrevTimestamp: null,
            baseIntervalMs
        });
        expectThrows(
            () => indB.stepBarStrict({
                candle: candles[1],
                barIndex: 2,
                prevState: step0.nextState,
                config: cfgB,
                isDiscontinuity: false,
                expectedPrevBarIndex: 0,
                expectedPrevTimestamp: candles[0].time,
                baseIntervalMs
            }),
            'Skipped barIndex'
        );

        // Direct stepBar prevState immutability check with deepFreezeValue + stableSerializeState
        let directState = indB.createInitialTeacherState(cfgB);
        for (let i = 0; i < Math.min(30, N); i++) {
            const clonedPrev = (indB as unknown as { cloneTeacherState: (s: TState) => TState }).cloneTeacherState(directState);
            const frozenPrev = deepFreezeValue(clonedPrev);
            const prevSerialized = stableSerializeState(frozenPrev);
            const r = indB.stepBar(candles[i], i, frozenPrev, cfgB, false);
            assert(
                stableSerializeState(frozenPrev) === prevSerialized,
                `stepBar mutated frozen prevState at bar ${i}`
            );
            directState = r.nextState;
        }

        // Verify frozen Map/Set guards throw inside deepFreezeValue
        const frozenMap = deepFreezeValue(new Map([['k', { nested: 1 }]]));
        expectThrows(() => frozenMap.set('k2', { nested: 2 }), 'Frozen Map.set');
        expectThrows(() => frozenMap.delete('k'), 'Frozen Map.delete');
        expectThrows(() => frozenMap.clear(), 'Frozen Map.clear');
        const frozenSet = deepFreezeValue(new Set(['a']));
        expectThrows(() => frozenSet.add('b'), 'Frozen Set.add');
        expectThrows(() => frozenSet.delete('a'), 'Frozen Set.delete');
        expectThrows(() => frozenSet.clear(), 'Frozen Set.clear');

        return 'Rejected duplicate, descending, off-grid, skipped barIndex, invalid OHLCV & proved prevState immutability';
    });

    // -------------------------------------------------------------------------
    // Gate 6: Zero Tier-C Leakage
    // -------------------------------------------------------------------------
    runGate('Gate 6: Zero Tier-C Leakage', () => {
        const ind6 = buildConfiguredIndicator();
        const run6 = gate1Result.fullRun;
        assert(run6 !== undefined, 'Gate 1 full run must be available before Gate 6');
        assertZeroTierCLeakageRecursive(run6.finalState, 'finalState');
        assertZeroTierCLeakageRecursive(run6.telemetry, 'telemetry');
        assertZeroTierCLeakageRecursive(run6.events, 'events');

        ind6.calculate(toDataStore(candles, baseTfLabel));
        assertZeroTierCLeakageRecursive(ind6.getCachedTelemetry(), 'cachedTelemetry');
        assertZeroTierCLeakageRecursive(ind6.getCachedEvents(), 'cachedEvents');

        return `Zero matches against ${TIER_C_V5_1_QUARANTINE_LIST.length} quarantined Tier-C keys`;
    });

    // -------------------------------------------------------------------------
    // Gate 7: Headless Render (GraphicsSpy), GPU Mesh Isolation, Registry, reset, destroy
    // -------------------------------------------------------------------------
    runGate('Gate 7: Headless Render, GPU Prefix Isolation, Registry, reset & destroy', () => {
        const ds = toDataStore(candles, baseTfLabel);
        const ind = buildConfiguredIndicator();
        ind.calculate(ds);

        const spy = new GraphicsSpy();
        const renderer = makeMockRenderer(ds);
        const layout: IndicatorLayout = {
            mainChartHeight: 640,
            oscY: ind.isOscillator ? 640 : 0,
            oscHeight: ind.isOscillator ? 80 : 0,
            chartWidth: 1120
        };

        ind.visible = true;
        ind.render(renderer as any, layout, spy as any);
        assert(
            spy.getCommandCount() > 0 || renderer.gpuMeshCalls.length > 0,
            `${name}: visible render produced 0 GraphicsSpy commands and 0 GPU mesh calls`
        );

        // GPU mesh ${id}_ prefix isolation
        for (const meshId of renderer.gpuMeshCalls) {
            assert(
                meshId === ind.id || meshId.startsWith(`${ind.id}_`),
                `GPU mesh '${meshId}' violates '${ind.id}_' prefix isolation`
            );
        }

        // Dual-instance isolation
        const ind2 = buildConfiguredIndicator();
        ind2.id = `${ind.id}_SECOND`;
        ind2.calculate(ds);
        const renderer2 = makeMockRenderer(ds);
        ind2.render(renderer2 as any, layout, new GraphicsSpy() as any);
        for (const meshId of renderer2.gpuMeshCalls) {
            assert(
                meshId === ind2.id || meshId.startsWith(`${ind2.id}_`),
                `Second instance GPU mesh '${meshId}' leaked primary prefix`
            );
        }

        // Invisible render emits 0 commands
        ind.visible = false;
        const hiddenSpy = new GraphicsSpy();
        ind.render(renderer as any, layout, hiddenSpy as any);
        assert(hiddenSpy.getCommandCount() === 0, 'Invisible indicator must emit 0 GraphicsSpy draw commands');
        ind.visible = true;

        // Crosshair getValueAt sanity
        const cv = ind.getValueAt(ds.length - 1, ds, true, 0xffffff);
        assert(typeof cv.label === 'string' && typeof cv.valueStr === 'string', 'getValueAt must return valid telemetry');

        // IndicatorRegistry round-trip
        if (requireRegistryRoundTrip) {
            ind.visible = false;
            const serialized = IndicatorRegistry.serialize(ind);
            assert(serialized.type !== 'UNKNOWN', `${name} is not registered in IndicatorRegistry`);
            const restored = IndicatorRegistry.deserialize(serialized);
            assert(restored !== null, `IndicatorRegistry.deserialize failed for ${serialized.type}`);
            assert(restored.visible === false, 'Registry round-trip did not preserve visible=false');
            for (const p of ind.params) {
                assert(
                    restored.getParam(p.id) === p.value,
                    `Registry round-trip mismatch for param '${p.id}'`
                );
            }
        }

        // reset() & recalculate parity
        const preResetTel = JSON.stringify(ind.getCachedTelemetry());
        const preResetEv = JSON.stringify(ind.getCachedEvents());
        ind.reset();
        assert(ind.getClosedBarCount() === 0, 'reset() must clear closedBarCount');
        assert(ind.getCachedTelemetry().length === 0, 'reset() must clear cachedTelemetry');
        assert(ind.getCachedEvents().length === 0, 'reset() must clear cachedEvents');
        for (let i = 0; i < ds.length; i++) {
            assert(ind.values[i] === 0, `reset() must zero values[${i}]`);
        }

        ind.calculate(ds);
        assert(JSON.stringify(ind.getCachedTelemetry()) === preResetTel, 'Post-reset telemetry mismatch');
        assert(JSON.stringify(ind.getCachedEvents()) === preResetEv, 'Post-reset events mismatch');

        // destroy()
        ind.destroy();

        return 'Passed GraphicsSpy, GPU prefix check, Registry round-trip, reset() & destroy()';
    });

    const passed = gateResults.every(g => g.passed);
    if (!passed && options.throwOnFailure !== false) {
        const failedSummary = gateResults
            .filter(g => !g.passed)
            .map(g => `${g.gate}: ${g.details}`)
            .join(' | ');
        throw new Error(`[TeacherContractFailed:${name}] ${failedSummary}`);
    }

    return { name, passed, gateResults };
}

function makeChronosContractCandles(
    count: number,
    startTimeMs = Date.UTC(2026, 9, 15, 0, 0, 0),
    intervalMs = 60_000
): CausalTeacherBar[] {
    const out: CausalTeacherBar[] = [];
    let p = 100;
    for (let i = 0; i < count; i++) {
        const leg = Math.floor(i / 60) % 2 === 0 ? 1 : -1;
        const swing = (i % 30) < 18 ? leg : -0.68 * leg;
        const micro = (i % 5 === 0) ? -0.45 * swing : 0.72 * swing;
        const open = p;
        const close = Math.max(20, open + micro);
        out.push({
            time: startTimeMs + i * intervalMs,
            open,
            high: Math.max(open, close) + 0.55,
            low: Math.min(open, close) - 0.55,
            close,
            volume: 120 + (i % 9) * 15,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

function makeStrength8DtfxContractCandles(
    count: number,
    startTimeMs = Date.UTC(2026, 9, 15, 0, 0, 0),
    intervalMs = 60_000
): CausalTeacherBar[] {
    const out: CausalTeacherBar[] = [];
    let p = 100;
    for (let i = 0; i < count; i++) {
        const mod = i % 120;
        const leg = Math.floor(i / 120) % 2 === 0 ? 1 : -1;
        const delta =
            mod < 12 ? leg * 1.1 :
            mod < 24 ? -leg * 0.9 :
            mod < 48 ? leg * 1.0 :
            mod < 60 ? -leg * 0.7 :
            mod < 84 ? leg * 0.9 :
            mod < 96 ? -leg * 0.65 :
            leg * 0.9;
        const open = p;
        const close = Math.max(20, open + delta);
        out.push({
            time: startTimeMs + i * intervalMs,
            open,
            high: Math.max(open, close) + 0.45,
            low: Math.min(open, close) - 0.45,
            close,
            volume: 120 + (i % 9) * 15,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

export function runTeacherContractVerificationTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Running 7-Gate CausalTeacherIndicator Contract Suite');
    console.log('======================================================\n');

    for (const deletedType of [
        'ZZ123',
        'CBC_FLIP',
        'PULLBACK_ZONES',
        'MS_PULLBACK_ZONES',
        'MS_PULLBACK_DTDB',
        'PULLBACK_DTDB',
        'STRICT_CBC_PULLBACK',
        'STRICT_CBC_PULLBACK_ZONES'
    ]) {
        assert(
            IndicatorRegistry.deserialize({ type: deletedType, visible: true, params: {} }) === null,
            `Deleted indicator type '${deletedType}' must skip safely from old workspaces`
        );
    }

    const results: TeacherContractVerifyResult[] = [
        verifyTeacherIndicatorContract({
            name: 'TemplateTeacherIndicator',
            createIndicator: () => new TemplateTeacherIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 180,
            nativeParams: { timeframe: 'Current', fastPeriod: 5, slowPeriod: 12 },
            htfConfigs: [
                {
                    label: '3m',
                    tfMs: 180_000,
                    params: { timeframe: '3m', fastPeriod: 4, slowPeriod: 9 }
                },
                {
                    label: '5m',
                    tfMs: 300_000,
                    params: { timeframe: '5m', fastPeriod: 3, slowPeriod: 6 }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'StrictCBCZigZagIndicator (Off)',
            createIndicator: () => new StrictCBCZigZagIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 140,
            nativeParams: { timeframe: 'Current', largeCandleSplit: 'Off' },
            htfConfigs: [
                {
                    label: '3m',
                    tfMs: 180_000,
                    params: { timeframe: '3m', largeCandleSplit: 'Off' }
                },
                {
                    label: '5m',
                    tfMs: 300_000,
                    params: { timeframe: '5m', largeCandleSplit: 'Off' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'StrictCBCZigZagIndicator (0.40% Synth3)',
            createIndicator: () => new StrictCBCZigZagIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 140,
            nativeParams: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' },
            htfConfigs: [
                {
                    label: '5m',
                    tfMs: 300_000,
                    params: { timeframe: '5m', largeCandleSplit: '0.40% (Synth3)' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'ChronosV52SystemIndicator (StrictCBC PB + 0.40% Synth3)',
            createIndicator: () => new ChronosV52SystemIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 240,
            createCandles: makeChronosContractCandles,
            nativeParams: { phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' },
            htfConfigs: [
                {
                    label: '5m HTF',
                    tfMs: 300_000,
                    params: { phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'ProtectedHighsLowsIndicator (StrictCBC PB + 0.40% Synth3)',
            createIndicator: () => new ProtectedHighsLowsIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 240,
            createCandles: makeChronosContractCandles,
            nativeParams: { timeframe: 'Current', phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' },
            htfConfigs: [
                {
                    label: '3m',
                    tfMs: 180_000,
                    params: { timeframe: '3m', phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' }
                },
                {
                    label: '5m',
                    tfMs: 300_000,
                    params: { timeframe: '5m', phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'ProtectedHighsLowsIndicator (Strength=8 + Off)',
            createIndicator: () => new ProtectedHighsLowsIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 240,
            createCandles: makeChronosContractCandles,
            nativeParams: { timeframe: 'Current', phlPivotEngine: 'Strength=8', largeCandleSplit: 'Off' },
            htfConfigs: [
                {
                    label: '3m',
                    tfMs: 180_000,
                    params: { timeframe: '3m', phlPivotEngine: 'Strength=8', largeCandleSplit: 'Off' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'DTFXStrictCBCIndicator (StrictCBC PB + 0.40% Synth3)',
            createIndicator: () => new DTFXStrictCBCIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 240,
            createCandles: makeChronosContractCandles,
            nativeParams: { timeframe: 'Current', v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' },
            htfConfigs: [
                {
                    label: '3m',
                    tfMs: 180_000,
                    params: { timeframe: '3m', v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' }
                },
                {
                    label: '5m',
                    tfMs: 300_000,
                    params: { timeframe: '5m', v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        }),
        verifyTeacherIndicatorContract({
            name: 'DTFXStrictCBCIndicator (Strength=8 + Off)',
            createIndicator: () => new DTFXStrictCBCIndicator(),
            baseIntervalMs: 60_000,
            baseTimeframeLabel: '1m',
            barCount: 240,
            createCandles: makeStrength8DtfxContractCandles,
            nativeParams: { timeframe: 'Current', v5PhlPivotEngine: 'Strength=8', largeCandleSplit: 'Off' },
            htfConfigs: [
                {
                    label: '3m',
                    tfMs: 180_000,
                    params: { timeframe: '3m', v5PhlPivotEngine: 'Strength=8', largeCandleSplit: 'Off' }
                }
            ],
            expectEvents: true,
            requireRegistryRoundTrip: true,
            throwOnFailure: false
        })
    ];

    let totalPassed = 0;
    let totalFailed = 0;

    for (const res of results) {
        let indPassed = 0;
        let indFailed = 0;
        console.log(`--- Target: ${res.name} ---`);
        for (const g of res.gateResults) {
            if (g.passed) {
                indPassed++;
                totalPassed++;
                console.log(`  ✅ ${g.gate} — ${g.details}`);
            } else {
                indFailed++;
                totalFailed++;
                console.error(`  ❌ ${g.gate} — ${g.details}`);
            }
        }
        console.log(`  Summary (${res.name}): ${indPassed} passed, ${indFailed} failed.\n`);
    }

    console.log(`7-Gate Contract Verifier Total (${results.length} targets): ${totalPassed} passed, ${totalFailed} failed.\n`);
    return totalFailed === 0;
}

const nodeProcess = (globalThis as typeof globalThis & { process?: { argv?: string[]; exit?: (code?: number) => never } }).process;
const isDirectRun = nodeProcess?.argv?.[1]?.includes('teacher-contract-verifier') ?? false;
if (isDirectRun) {
    const ok = runTeacherContractVerificationTests();
    nodeProcess?.exit?.(ok ? 0 : 1);
}
