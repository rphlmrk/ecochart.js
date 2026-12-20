import type { Graphics } from 'pixi.js';
import type { DataStore } from '../data/DataStore';
import type { ChartRenderer } from '../renderer/ChartRenderer';
import { TimeframeResampler } from '../data/TimeframeResampler';
import { BaseIndicator, type IndicatorLayout } from './Indicator';
import { TIER_C_V5_1_QUARANTINE_LIST } from './mlr1/pipeline/V5OutcomeContracts';

export interface CausalTeacherBar {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
    readonly isSynthetic?: boolean;
}

export interface CausalTeacherEvent {
    readonly eventId?: string;
    readonly eventType: string;
    readonly direction?: 'bull' | 'bear';
    readonly sourceBarIndex: number;
    readonly sourceTimestamp?: number;
    readonly confirmationBarIndex: number;
    readonly confirmationTimestamp: number;
    readonly structuralContext?: Readonly<Record<string, unknown>>;
    readonly [key: string]: unknown;
}

export interface CausalTeacherStepResult<TState, TTelemetry> {
    readonly nextState: TState;
    readonly telemetry: TTelemetry;
    readonly events?: readonly CausalTeacherEvent[];
}

export interface CausalTeacherRunOptions {
    readonly baseIntervalMs?: number;
    readonly gapThresholdMs?: number;
    readonly strictMode?: boolean;
}

export interface CausalTeacherRunOutput<TState, TTelemetry> {
    readonly finalState: TState;
    readonly telemetry: readonly TTelemetry[];
    readonly events: readonly CausalTeacherEvent[];
}

export type TeacherExportRole = 'PRIMARY_SETUP' | 'SECONDARY_CONTEXT' | 'TELEMETRY_ONLY';

export interface TeacherTelemetryColumnDef<TTelemetry> {
    readonly name: string;
    readonly type: 'number' | 'boolean' | 'string';
    readonly nullable?: boolean;
    readonly extract: (telemetry: TTelemetry) => number | boolean | string | null;
}

export interface CausalTeacherExportSpec<TTelemetry = unknown> {
    readonly exportId: string;
    readonly schemaVersion: string;
    readonly role: TeacherExportRole;
    readonly columns: readonly TeacherTelemetryColumnDef<TTelemetry>[];
    readonly extractEvents?: (
        events: readonly CausalTeacherEvent[],
        barIndex: number,
        candle: CausalTeacherBar
    ) => readonly Record<string, unknown>[];
}

export function validateTeacherExportSpec<TTelemetry>(
    spec: CausalTeacherExportSpec<TTelemetry>
): void {
    if (!spec || typeof spec !== 'object') {
        throw new Error('Teacher Export Spec Error: spec must be an object.');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(spec.exportId)) {
        throw new Error(`Teacher Export Spec Error: invalid exportId '${String(spec.exportId)}'.`);
    }
    if (typeof spec.schemaVersion !== 'string' || spec.schemaVersion.trim().length === 0) {
        throw new Error('Teacher Export Spec Error: schemaVersion must be a non-empty string.');
    }
    if (!['PRIMARY_SETUP', 'SECONDARY_CONTEXT', 'TELEMETRY_ONLY'].includes(spec.role)) {
        throw new Error(`Teacher Export Spec Error: unsupported role '${String(spec.role)}'.`);
    }
    if (!Array.isArray(spec.columns)) {
        throw new Error('Teacher Export Spec Error: columns must be an array.');
    }

    const names = new Set<string>();
    const quarantined = new Set(
        TIER_C_V5_1_QUARANTINE_LIST.map(name => name.toLowerCase().replace(/_/g, ''))
    );
    for (const column of spec.columns) {
        if (!column || typeof column.name !== 'string' || column.name.trim().length === 0) {
            throw new Error('Teacher Export Spec Error: every column needs a non-empty name.');
        }
        if (names.has(column.name)) {
            throw new Error(`Teacher Export Spec Error: duplicate column '${column.name}'.`);
        }
        names.add(column.name);
        if (quarantined.has(column.name.toLowerCase().replace(/_/g, ''))) {
            throw new Error(`Teacher Export Spec Error: Tier-C column '${column.name}' is quarantined.`);
        }
        if (!['number', 'boolean', 'string'].includes(column.type) ||
            typeof column.extract !== 'function') {
            throw new Error(`Teacher Export Spec Error: invalid column definition '${column.name}'.`);
        }
    }
}

export function deepFreezeValue<T>(value: T, seen = new WeakSet<object>()): T {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const obj = value as unknown as object;
    if (seen.has(obj)) return value;
    if (ArrayBuffer.isView(obj)) return value;
    seen.add(obj);

    if (obj instanceof Map) {
        for (const [k, v] of obj.entries()) {
            deepFreezeValue(k, seen);
            deepFreezeValue(v, seen);
        }
        const throwFrozen = () => {
            throw new TypeError('Cannot mutate frozen Map/Set inside stepBar');
        };
        Object.defineProperties(obj, {
            set: { value: throwFrozen, configurable: false, writable: false },
            delete: { value: throwFrozen, configurable: false, writable: false },
            clear: { value: throwFrozen, configurable: false, writable: false }
        });
        return Object.freeze(value);
    }

    if (obj instanceof Set) {
        for (const v of obj.values()) {
            deepFreezeValue(v, seen);
        }
        const throwFrozen = () => {
            throw new TypeError('Cannot mutate frozen Map/Set inside stepBar');
        };
        Object.defineProperties(obj, {
            add: { value: throwFrozen, configurable: false, writable: false },
            delete: { value: throwFrozen, configurable: false, writable: false },
            clear: { value: throwFrozen, configurable: false, writable: false }
        });
        return Object.freeze(value);
    }

    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
            deepFreezeValue(obj[i], seen);
        }
    } else {
        for (const key of Object.keys(obj)) {
            deepFreezeValue((obj as Record<string, unknown>)[key], seen);
        }
    }
    return Object.freeze(value);
}

function stableNormalizeValue(value: unknown, ancestors: WeakSet<object>): unknown {
    if (value === undefined) return { __t: 'undefined' };
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number') {
        if (Number.isNaN(value)) return { __t: 'NaN' };
        if (!Number.isFinite(value)) return { __t: value > 0 ? 'Inf' : '-Inf' };
        if (Object.is(value, -0)) return 0;
        return value;
    }
    if (typeof value === 'bigint') return { __t: 'bigint', v: value.toString() };
    if (typeof value !== 'object') return String(value);

    const obj = value as object;
    if (ancestors.has(obj)) return { __t: 'Circular' };
    ancestors.add(obj);

    try {
        if (obj instanceof Date) {
            return { __t: 'Date', v: obj.getTime() };
        }
        if (ArrayBuffer.isView(obj)) {
            const arr = Array.from(obj as unknown as ArrayLike<number | bigint>, x =>
                typeof x === 'bigint' ? x.toString() : stableNormalizeValue(x, ancestors)
            );
            return { __t: obj.constructor.name, v: arr };
        }
        if (obj instanceof Map) {
            const entries: unknown[] = [];
            for (const [k, v] of obj.entries()) {
                entries.push([stableNormalizeValue(k, ancestors), stableNormalizeValue(v, ancestors)]);
            }
            return { __t: 'Map', entries };
        }
        if (obj instanceof Set) {
            const values: unknown[] = [];
            for (const v of obj.values()) {
                values.push(stableNormalizeValue(v, ancestors));
            }
            return { __t: 'Set', values };
        }
        if (Array.isArray(obj)) {
            const out: unknown[] = new Array(obj.length);
            for (let i = 0; i < obj.length; i++) {
                out[i] = stableNormalizeValue(obj[i], ancestors);
            }
            return out;
        }
        const rec = obj as Record<string, unknown>;
        const keys = Object.keys(rec).sort();
        const out: Record<string, unknown> = {};
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            out[k] = stableNormalizeValue(rec[k], ancestors);
        }
        return out;
    } finally {
        ancestors.delete(obj);
    }
}

export function stableSerializeState(value: unknown): string {
    return JSON.stringify(stableNormalizeValue(value, new WeakSet<object>()));
}

function deepCloneFallback<T>(value: T, cloned = new WeakMap<object, unknown>()): T {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const obj = value as unknown as object;
    if (cloned.has(obj)) return cloned.get(obj) as T;

    if (obj instanceof Date) {
        return new Date(obj.getTime()) as unknown as T;
    }
    if (ArrayBuffer.isView(obj)) {
        const Ctor = obj.constructor as new (arr: ArrayBufferView) => ArrayBufferView;
        return new Ctor(obj) as unknown as T;
    }
    if (obj instanceof Map) {
        const copy = new Map<unknown, unknown>();
        cloned.set(obj, copy);
        for (const [k, v] of obj.entries()) {
            copy.set(deepCloneFallback(k, cloned), deepCloneFallback(v, cloned));
        }
        return copy as unknown as T;
    }
    if (obj instanceof Set) {
        const copy = new Set<unknown>();
        cloned.set(obj, copy);
        for (const v of obj.values()) {
            copy.add(deepCloneFallback(v, cloned));
        }
        return copy as unknown as T;
    }
    if (Array.isArray(obj)) {
        const copy: unknown[] = new Array(obj.length);
        cloned.set(obj, copy);
        for (let i = 0; i < obj.length; i++) {
            copy[i] = deepCloneFallback(obj[i], cloned);
        }
        return copy as unknown as T;
    }

    const out: Record<string, unknown> = {};
    cloned.set(obj, out);
    for (const k of Object.keys(obj)) {
        out[k] = deepCloneFallback((obj as Record<string, unknown>)[k], cloned);
    }
    return out as unknown as T;
}

function inferMinPositiveDeltaFromBars(candles: readonly CausalTeacherBar[]): number {
    let minDt = Infinity;
    const limit = Math.min(candles.length, 128);
    for (let i = 1; i < limit; i++) {
        const dt = candles[i].time - candles[i - 1].time;
        if (Number.isFinite(dt) && dt > 0 && dt < minDt) {
            minDt = dt;
        }
    }
    return Number.isFinite(minDt) ? minDt : 60_000;
}

function inferMinPositiveDeltaFromDataStore(ds: DataStore): number {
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

export function validateCausalTeacherBarBoundary(
    candle: CausalTeacherBar,
    barIndex: number,
    prevTimestamp: number | null,
    baseIntervalMs: number
): void {
    if (!Number.isSafeInteger(barIndex) || barIndex < 0) {
        throw new Error(`Chronology Error: barIndex must be a non-negative safe integer, got ${barIndex}.`);
    }
    if (!candle || typeof candle !== 'object') {
        throw new Error(`OHLCV Error: candle at barIndex=${barIndex} must be an object.`);
    }
    if (!Number.isSafeInteger(candle.time) || candle.time <= 0) {
        throw new Error(`Chronology Error: invalid candle timestamp ${String(candle.time)} at barIndex=${barIndex}.`);
    }
    if (!Number.isSafeInteger(baseIntervalMs) || baseIntervalMs <= 0) {
        throw new Error(`Config Error: baseIntervalMs must be a positive safe integer, got ${baseIntervalMs}.`);
    }
    if (candle.time % baseIntervalMs !== 0) {
        throw new Error(
            `Grid Error: candle timestamp ${candle.time} is not aligned to baseIntervalMs=${baseIntervalMs}.`
        );
    }
    if (prevTimestamp !== null && candle.time <= prevTimestamp) {
        throw new Error(
            `Chronology Error: out-of-order or duplicate timestamp ${candle.time} <= ${prevTimestamp} at barIndex=${barIndex}.`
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
        throw new Error(`OHLCV Error: invalid candle geometry at barIndex=${barIndex}, time=${candle.time}.`);
    }
}

/**
 * Unified single-module base class for causal indicators & ML teachers.
 * Subclasses write ONE module containing:
 *  - Pure causal state machine (`createConfig`, `createInitialTeacherState`, `stepBar`)
 *  - Chart rendering (`render`, `getValueAt`)
 *
 * Automatic closed-bar caching for `0..len-2` and non-mutating forming-bar cloning for `len-1`
 * guarantee live-tick parity and zero lookahead.
 */
export abstract class CausalTeacherIndicator<TConfig, TState, TTelemetry> extends BaseIndicator {
    public currentSymbol = 'SOLUSDT';

    // Closed-bar immutable cache (0 .. closedCount - 1)
    private closedConfigHash = '';
    private closedCount = 0;
    private closedState: TState | null = null;
    private closedPrevTime: number | null = null;
    private closedPrefixSnapshot: Float64Array | null = null;
    private closedTelemetry: TTelemetry[] = [];
    private closedEvents: CausalTeacherEvent[] = [];

    // Combined view including forming bar len-1 when !isClosedTick
    private liveState: TState | null = null;
    private cachedTelemetry: TTelemetry[] = [];
    private teacherCachedEvents: CausalTeacherEvent[] = [];
    private lastRenderKey = '';

    constructor(id: string, name: string, isOscillator = false) {
        super(id, name, isOscillator);
    }

    public getExportSpec(): CausalTeacherExportSpec<TTelemetry> {
        return {
            exportId: this.id,
            schemaVersion: '1.0.0',
            role: 'TELEMETRY_ONLY',
            columns: [
                {
                    name: 'bar_value',
                    type: 'number',
                    extract: telemetry => {
                        const barIndex = (telemetry as Record<string, unknown> | null)?.['barIndex'];
                        const value = this.mapTelemetryToBarValue(
                            telemetry,
                            typeof barIndex === 'number' && Number.isSafeInteger(barIndex) ? barIndex : 0
                        );
                        return Number.isFinite(value) ? value : 0;
                    }
                },
                {
                    name: 'telemetry_json',
                    type: 'string',
                    extract: telemetry => stableSerializeState(telemetry)
                }
            ]
        };
    }

    // -------------------------------------------------------------------------
    // Pure Causal Interface (Zero DataStore / ChartRenderer / PixiJS / window)
    // -------------------------------------------------------------------------

    public abstract createConfig(): TConfig;

    public abstract createInitialTeacherState(config: TConfig): TState;

    public abstract stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: TState,
        config: TConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<TState, TTelemetry>;

    protected cloneTeacherState(state: TState): TState {
        if (state === null || state === undefined || typeof state !== 'object') {
            return state;
        }
        if (typeof structuredClone === 'function') {
            try {
                return structuredClone(state);
            } catch {
                // Fallback for edge objects
            }
        }
        return deepCloneFallback(state);
    }

    protected onStateHashKey(): string {
        return '';
    }

    protected mapTelemetryToBarValue(_telemetry: TTelemetry, _barIndex: number): number {
        return 0;
    }

    protected getGapThresholdMs(baseIntervalMs: number, _config: TConfig): number {
        return baseIntervalMs * 2;
    }

    protected onResetTeacher(): void { }

    protected override onParamsUpdated(): void {
        this.invalidateClosedCache();
    }

    // -------------------------------------------------------------------------
    // Strict Boundary Execution & Built-in Headless Teacher Runner
    // -------------------------------------------------------------------------

    public stepBarStrict(params: {
        readonly candle: CausalTeacherBar;
        readonly barIndex: number;
        readonly prevState: TState;
        readonly config: TConfig;
        readonly isDiscontinuity: boolean;
        readonly expectedPrevBarIndex: number | null;
        readonly expectedPrevTimestamp: number | null;
        readonly baseIntervalMs: number;
        readonly strictImmutability?: boolean;
    }): CausalTeacherStepResult<TState, TTelemetry> {
        const {
            candle,
            barIndex,
            prevState,
            config,
            isDiscontinuity,
            expectedPrevBarIndex,
            expectedPrevTimestamp,
            baseIntervalMs,
            strictImmutability = true
        } = params;

        if (expectedPrevBarIndex === null) {
            if (barIndex !== 0) {
                throw new Error(`Chronology Error: initial barIndex must be 0, got ${barIndex}.`);
            }
        } else if (barIndex !== expectedPrevBarIndex + 1) {
            throw new Error(
                `Chronology Error: barIndex must increment by 1 (expected ${expectedPrevBarIndex + 1}, got ${barIndex}).`
            );
        }

        validateCausalTeacherBarBoundary(candle, barIndex, expectedPrevTimestamp, baseIntervalMs);

        let beforeSerialized: string | null = null;
        let stateInput = prevState;
        if (strictImmutability) {
            stateInput = deepFreezeValue(this.cloneTeacherState(prevState));
            try {
                beforeSerialized = stableSerializeState(stateInput);
            } catch {
                beforeSerialized = null;
            }
        }

        const result = this.stepBar(candle, barIndex, stateInput, config, isDiscontinuity);

        if (strictImmutability && beforeSerialized !== null) {
            const afterSerialized = stableSerializeState(stateInput);
            if (afterSerialized !== beforeSerialized) {
                throw new Error(`Immutability Error: stepBar mutated prevState at barIndex=${barIndex}.`);
            }
        }

        return result;
    }

    public runTeacher(
        candles: readonly CausalTeacherBar[],
        configOverride?: Partial<TConfig>,
        options?: CausalTeacherRunOptions
    ): CausalTeacherRunOutput<TState, TTelemetry> {
        if (!Array.isArray(candles)) {
            throw new Error('Input Error: candles must be an array.');
        }

        const baseConfig = this.createConfig();
        const config: TConfig = (
            configOverride &&
            baseConfig !== null &&
            typeof baseConfig === 'object' &&
            !Array.isArray(baseConfig)
        )
            ? { ...baseConfig, ...configOverride }
            : baseConfig;

        const cfgAny = config as Record<string, unknown> | null;
        const cfgInterval = cfgAny && typeof cfgAny.baseIntervalMs === 'number'
            ? cfgAny.baseIntervalMs
            : (cfgAny && typeof cfgAny.expectedIntervalMs === 'number' ? cfgAny.expectedIntervalMs : null);

        const baseIntervalMs = options?.baseIntervalMs ?? cfgInterval ?? inferMinPositiveDeltaFromBars(candles);
        if (!Number.isSafeInteger(baseIntervalMs) || baseIntervalMs <= 0) {
            throw new Error(`Config Error: invalid baseIntervalMs (${String(baseIntervalMs)}).`);
        }

        const cfgGap = cfgAny && typeof cfgAny.gapDiscontinuityThresholdMs === 'number'
            ? cfgAny.gapDiscontinuityThresholdMs
            : null;
        const gapThresholdMs = options?.gapThresholdMs ?? cfgGap ?? this.getGapThresholdMs(baseIntervalMs, config);
        const strictMode = options?.strictMode ?? true;

        let state = this.createInitialTeacherState(config);
        const telemetry: TTelemetry[] = [];
        const events: CausalTeacherEvent[] = [];
        let prevTime: number | null = null;

        for (let i = 0; i < candles.length; i++) {
            const candle = candles[i];
            const delta = prevTime !== null ? (candle.time - prevTime) : baseIntervalMs;
            const isDiscontinuity = prevTime !== null && (delta > baseIntervalMs || delta >= gapThresholdMs);

            const stepRes = this.stepBarStrict({
                candle,
                barIndex: i,
                prevState: state,
                config,
                isDiscontinuity,
                expectedPrevBarIndex: i === 0 ? null : i - 1,
                expectedPrevTimestamp: prevTime,
                baseIntervalMs,
                strictImmutability: strictMode
            });

            state = stepRes.nextState;
            telemetry.push(stepRes.telemetry);
            if (stepRes.events && stepRes.events.length > 0) {
                for (let e = 0; e < stepRes.events.length; e++) {
                    events.push(stepRes.events[e]);
                }
            }
            prevTime = candle.time;
        }

        return {
            finalState: state,
            telemetry,
            events
        };
    }

    // -------------------------------------------------------------------------
    // Chart Caching & Lifecycle (calculate / update / reset / destroy)
    // -------------------------------------------------------------------------

    private ensureValuesCapacity(requiredLen: number): void {
        if (requiredLen <= this.values.length) return;
        let cap = Math.max(this.values.length, 20000);
        while (cap < requiredLen) cap *= 2;
        const next = new Float64Array(cap);
        next.set(this.values);
        this.values = next;
    }

    private computeChartCacheHash(ds: DataStore, baseIntervalMs: number): string {
        const paramSig = this.params.map(p => `${p.id}=${String(p.value)}`).join('|');
        const extra = this.onStateHashKey();
        return `${this.id}::${this.currentSymbol}::${ds.interval}::${baseIntervalMs}::${paramSig}::${extra}`;
    }

    private invalidateClosedCache(): void {
        this.closedConfigHash = '';
        this.closedCount = 0;
        this.closedState = null;
        this.closedPrevTime = null;
        this.closedPrefixSnapshot = null;
        this.closedTelemetry = [];
        this.closedEvents = [];
        this.liveState = null;
        this.cachedTelemetry = [];
        this.teacherCachedEvents = [];
        this.lastCalculatedIdx = -1;
        this.lastRenderKey = '';
    }

    private isPrefixSnapshotValid(ds: DataStore, checkBars: number): boolean {
        if (checkBars === 0) return true;
        if (!this.closedPrefixSnapshot || this.closedPrefixSnapshot.length < checkBars * 6) {
            return false;
        }
        const totalFloats = checkBars * 6;
        const data = ds.data;
        const snap = this.closedPrefixSnapshot;
        for (let k = 0; k < totalFloats; k++) {
            if (data[k] !== snap[k]) return false;
        }
        return true;
    }

    private syncWithDataStore(ds: DataStore, isClosedTick: boolean): void {
        const len = ds.length;
        if (len === 0) {
            this.values.fill(0);
            this.invalidateClosedCache();
            this.revision++;
            return;
        }

        this.ensureValuesCapacity(len);

        const baseIntervalMs = inferMinPositiveDeltaFromDataStore(ds);
        const config = this.createConfig();
        const cfgAny = config as Record<string, unknown> | null;
        const cfgGap = cfgAny && typeof cfgAny.gapDiscontinuityThresholdMs === 'number'
            ? cfgAny.gapDiscontinuityThresholdMs
            : null;
        const gapThresholdMs = cfgGap ?? this.getGapThresholdMs(baseIntervalMs, config);
        const configHash = this.computeChartCacheHash(ds, baseIntervalMs);

        const targetClosedCount = isClosedTick ? len : Math.max(0, len - 1);

        // Validate whether existing closed cache can be incrementally reused
        const canReuseCache =
            this.closedConfigHash === configHash &&
            this.closedCount <= len &&
            (isClosedTick ? this.closedCount <= targetClosedCount : this.closedCount <= Math.max(1, len)) &&
            this.isPrefixSnapshotValid(ds, Math.min(this.closedCount, targetClosedCount));

        if (!canReuseCache) {
            this.invalidateClosedCache();
            this.closedConfigHash = configHash;
            this.closedState = this.createInitialTeacherState(config);
            this.closedPrevTime = null;
            this.closedCount = 0;
            this.closedTelemetry = [];
            this.closedEvents = [];
            this.values.fill(0, 0, len);
        } else if (!isClosedTick && this.closedCount === len) {
            // Previously settled bar len-1 was re-checked with isClosedTick=false
            const unchanged = this.isPrefixSnapshotValid(ds, len);
            if (unchanged) {
                this.lastRenderKey = `${configHash}:${len}:${ds.revision}:${isClosedTick ? 1 : 0}`;
                return;
            }
            // Bar len-1 mutated after close: rebuild cleanly up to len-1
            this.invalidateClosedCache();
            this.closedConfigHash = configHash;
            this.closedState = this.createInitialTeacherState(config);
            this.closedPrevTime = null;
            this.closedCount = 0;
            this.closedTelemetry = [];
            this.closedEvents = [];
            this.values.fill(0, 0, len);
        }

        const data = ds.data;
        if (this.closedState === null) {
            this.closedState = this.createInitialTeacherState(config);
        }

        // Advance closed-bar cache up to targetClosedCount (0..len-2 on live ticks, 0..len-1 on close tick)
        if (this.closedCount < targetClosedCount) {
            let st = this.closedState;
            let prevTime = this.closedPrevTime;

            for (let i = this.closedCount; i < targetClosedCount; i++) {
                const base = i * 6;
                const candle: CausalTeacherBar = {
                    time: data[base],
                    open: data[base + 1],
                    high: data[base + 2],
                    low: data[base + 3],
                    close: data[base + 4],
                    volume: data[base + 5]
                };
                const delta = prevTime !== null ? (candle.time - prevTime) : baseIntervalMs;
                const isDiscontinuity = prevTime !== null && (delta > baseIntervalMs || delta >= gapThresholdMs);

                // Contract verification enforces stepBar immutability, so chart replay needs no per-bar clone.
                const res = this.stepBar(candle, i, st, config, isDiscontinuity);
                st = res.nextState;
                this.closedTelemetry[i] = res.telemetry;
                this.values[i] = this.mapTelemetryToBarValue(res.telemetry, i);
                if (res.events && res.events.length > 0) {
                    for (let e = 0; e < res.events.length; e++) {
                        this.closedEvents.push(res.events[e]);
                    }
                }
                prevTime = candle.time;
            }

            this.closedState = this.cloneTeacherState(st);
            this.closedPrevTime = prevTime;
            this.closedCount = targetClosedCount;
            this.closedPrefixSnapshot = data.slice(0, targetClosedCount * 6);
        }

        // Forming bar len-1 (when !isClosedTick and len >= 1): clone closedState without mutating it
        if (!isClosedTick && len > targetClosedCount) {
            const formingIdx = len - 1;
            const base = formingIdx * 6;
            const formingCandle: CausalTeacherBar = {
                time: data[base],
                open: data[base + 1],
                high: data[base + 2],
                low: data[base + 3],
                close: data[base + 4],
                volume: data[base + 5]
            };
            const prevTime = this.closedPrevTime;
            const delta = prevTime !== null ? (formingCandle.time - prevTime) : baseIntervalMs;
            const isDiscontinuity = prevTime !== null && (delta > baseIntervalMs || delta >= gapThresholdMs);

            const clonedClosed = this.cloneTeacherState(this.closedState);
            const liveRes = this.stepBar(formingCandle, formingIdx, clonedClosed, config, isDiscontinuity);

            this.liveState = liveRes.nextState;
            this.cachedTelemetry = [...this.closedTelemetry.slice(0, targetClosedCount), liveRes.telemetry];
            this.teacherCachedEvents = liveRes.events && liveRes.events.length > 0
                ? [...this.closedEvents, ...liveRes.events]
                : [...this.closedEvents];
            this.values[formingIdx] = this.mapTelemetryToBarValue(liveRes.telemetry, formingIdx);
        } else {
            this.liveState = this.cloneTeacherState(this.closedState);
            this.cachedTelemetry = [...this.closedTelemetry];
            this.teacherCachedEvents = [...this.closedEvents];
        }

        this.lastCalculatedIdx = len - 1;
        this.lastRenderKey = `${configHash}:${len}:${ds.revision}:${isClosedTick ? 1 : 0}`;
        this.revision++;
    }

    public override calculate(ds: DataStore): void {
        this.syncWithDataStore(ds, false);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        this.syncWithDataStore(ds, isClosedTick);
    }

    public override reset(): void {
        this.invalidateClosedCache();
        super.reset();
        this.onResetTeacher();
    }

    public destroy(): void {
        this.invalidateClosedCache();
    }

    // -------------------------------------------------------------------------
    // Read-Only Introspection Getters
    // -------------------------------------------------------------------------

    public getCachedTelemetry(): readonly TTelemetry[] {
        return this.cachedTelemetry;
    }

    public getCachedEvents(): readonly CausalTeacherEvent[] {
        return this.teacherCachedEvents;
    }

    public getCurrentTeacherState(): Readonly<TState> | null {
        return this.liveState;
    }

    public getClosedBarCount(): number {
        return this.closedCount;
    }

    protected getLastRenderKey(): string {
        return this.lastRenderKey;
    }

    public abstract override render(renderer: ChartRenderer, layout: IndicatorLayout, graphics: Graphics): void;
}
