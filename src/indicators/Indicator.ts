import { Graphics } from 'pixi.js';
import type { ChartRenderer } from '../renderer/ChartRenderer';
import type { DataStore } from '../data/DataStore';
import { ThemeManager } from '../theme/ThemeManager';

export function parseColor(val: string | number): number {
    if (typeof val === 'number') return val;
    if (typeof val === 'string') return ThemeManager.hexToInt(val);
    return 0xffffff;
}

export function parseColorAndAlpha(val: string | number, defaultAlpha = 1.0): { color: number, alpha: number } {
    if (typeof val === 'number') return { color: val, alpha: defaultAlpha };
    if (typeof val === 'string') {
        const clean = val.replace('#', '');
        const color = parseInt(clean.slice(0, 6), 16) || 0;
        let alpha = defaultAlpha;
        if (clean.length >= 8) {
            alpha = parseInt(clean.slice(6, 8), 16) / 255;
        }
        return { color, alpha };
    }
    return { color: 0xffffff, alpha: defaultAlpha };
}

export type ParamType = 'number' | 'color' | 'boolean' | 'select' | 'string';

export interface OscillatorScale {
    min: number;              // Lower bound (e.g. -150)
    max: number;              // Upper bound (e.g. +150)
    steps?: number[];         // Target ticks to draw (e.g. [80, 0, -80])
    format?: (val: number) => string;
}

export interface ParamDef {
    id: string;
    name: string;
    type: ParamType;
    value: any;
    options?: string[]; // Used when type === 'select'
    min?: number;
    max?: number;
    step?: number;
}

export interface IndicatorLayout {
    mainChartHeight: number;
    oscY: number;
    oscHeight: number;
    chartWidth: number;
}

export abstract class BaseIndicator {
    public id: string;
    public name: string;
    public isOscillator: boolean;
    public visible = true;                     // <-- NEW: Toggle visibility without clearing calculations
    public layerType?: 'session' | 'pullback_zone' | 'main' | 'oscillator'; // Layer positioning: session (back), pullback_zone (mid), main (front), oscillator (sub-panel)
    public oscillatorScale?: OscillatorScale;  // <-- NEW: Custom scale definition for sub-panels
    public values: Float64Array;
    public params: ParamDef[] = [];
    protected lastCalculatedIdx = -1;
    public revision = 0;
    public paneId?: string;
    public currentInterval?: string;

    // Core State Machine variables
    public isCalculating = false;
    protected state: any = {};
    protected confirmedState: any = {};

    constructor(id: string, name: string, isOscillator = false) {
        this.id = id;
        this.name = name;
        this.isOscillator = isOscillator;
        this.values = new Float64Array(20000); // Pre-allocated buffer to eliminate GC spikes
    }

    /**
     * Safely reads a parameter value by ID with optional fallback
     */
    public getParam<T = any>(id: string, fallback?: T): T {
        const param = this.params.find(p => p.id === id);
        return param !== undefined ? param.value : (fallback as T);
    }

    public setParam(id: string, val: any): void {
        const p = this.params.find(param => param.id === id);
        if (p) {
            p.value = val;
            this.lastCalculatedIdx = -1;
            this.revision++;
        }
    }

    /**
     * Applies new parameter values from the UI, triggers onParamsUpdated,
     * and resets calculation indices so the math engine recalculates fresh.
     */
    public updateParams(newValues: Record<string, any>) {
        let hasChanges = false;
        for (const param of this.params) {
            if (newValues[param.id] !== undefined && newValues[param.id] !== param.value) {
                param.value = newValues[param.id];
                hasChanges = true;
            }
        }

        if (hasChanges) {
            this.onParamsUpdated();
            this.lastCalculatedIdx = -1; // Invalidate cache to force math recalculation
            this.revision++;
        }
    }

    /**
     * Optional hook for subclasses to update titles or IDs when params change
     */
    protected onParamsUpdated(): void { }

    /**
     * Retrieves the formatted title and numerical value at a specific candle index.
     */
    public getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number): { label: string; valueStr: string; valueColor: number } {
        const val = (idx >= 0 && idx < ds.length) ? this.values[idx] : 0;
        return {
            label: this.name,
            valueStr: val.toFixed(2),
            valueColor: defaultTextClr
        };
    }

    public reset() {
        this.lastCalculatedIdx = -1;
        this.values.fill(0);
        this.state = {};
        this.confirmedState = {};
        this.revision++;
        this.setup();
    }

    protected cloneState(state: any): any {
        if (!state) return {};
        if (typeof structuredClone === 'function') {
            return structuredClone(state);
        }
        return JSON.parse(JSON.stringify(state));
    }

    public update(ds: DataStore, isClosedTick: boolean) {
        if (ds.length === 0) {
            this.lastCalculatedIdx = -1;
            return;
        }

        if (ds.length > this.values.length) {
            const newArr = new Float64Array(this.values.length * 2);
            newArr.set(this.values);
            this.values = newArr;
        }

        if (this.calculate !== BaseIndicator.prototype.calculate) {
            const wasInitial = this.lastCalculatedIdx === -1;
            const promise = this.calculate(ds) as any;
            if (promise && typeof promise.then === 'function') {
                promise.then(() => {
                    if (wasInitial && this.lastCalculatedIdx !== -1) {
                        this.revision++;
                    }
                });
            }
            return;
        }

        // 1. Initial historical load or if dataset was shrunk/reset
        if (this.lastCalculatedIdx === -1 || this.lastCalculatedIdx >= ds.length) {
            this.setup();
            for (let i = 0; i < ds.length; i++) {
                const isClosed = (i < ds.length - 1) || isClosedTick;
                this.next(i, isClosed, ds);
                if (isClosed) {
                    this.confirmedState = this.cloneState(this.state);
                    this.lastCalculatedIdx = i;
                }
            }
            this.revision++;
            return;
        }

        // 2. Incremental updates: loop from last confirmed index + 1 to live forming bar
        let startIdx = this.lastCalculatedIdx + 1;
        if (startIdx < 0) startIdx = 0;

        // Restore state from last officially closed candle
        this.state = this.cloneState(this.confirmedState);

        for (let i = startIdx; i < ds.length; i++) {
            const isClosed = (i < ds.length - 1) || isClosedTick;
            this.next(i, isClosed, ds);
            if (isClosed) {
                this.confirmedState = this.cloneState(this.state);
                this.lastCalculatedIdx = i;
            }
        }
    }

    // New Architecture Methods
    protected setup(): void { }
    protected next(_index: number, _isClosed: boolean, _ds: DataStore): void { }

    // Legacy fallback
    protected calculate(_ds: DataStore): void { }
    public abstract render(renderer: ChartRenderer, layout: IndicatorLayout, graphics: Graphics): void;
}
