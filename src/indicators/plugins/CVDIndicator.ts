import { BitmapText, Container, Graphics } from 'pixi.js';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import { parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
import {
    CausalTeacherIndicator,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherExportSpec,
    type CausalTeacherStepResult
} from '../CausalTeacherIndicator';
import {
    createInitialCVDProxyState,
    stepCVDProxy,
    type CVDProxyState
} from '../mlr1/volume/CVDProxy';

export type CVDDisplayMode =
    | 'Ratio 20m (-1..+1)'
    | 'Ratio 60m (-1..+1)'
    | 'Cumulative Delta'
    | 'Bar Delta';

export interface CVDIndicatorConfig {
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
}

interface CVDFormingBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
    readonly barCount: number;
}

export interface CVDIndicatorState {
    readonly unbrokenRun: number;
    readonly prevTimestamp: number | null;
    readonly formingBucket: CVDFormingBucket | null;
    readonly cvdState: CVDProxyState;
    readonly lastBarDelta: number;
    readonly lastCumulativeDelta: number;
    readonly lastRatio5: number | null;
    readonly lastRatio20: number | null;
    readonly lastRatio30: number | null;
    readonly lastRatio60: number | null;
    readonly lastDiv30Dir: 1 | -1 | 0;
    readonly lastDiv60Dir: 1 | -1 | 0;
    readonly eventSeq: number;
}

export interface CVDIndicatorTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly barDelta: number;
    readonly cumulativeDelta: number;
    readonly cvdRatio5: number | null;
    readonly cvdRatio20: number | null;
    readonly cvdRatio30: number | null;
    readonly cvdRatio60: number | null;
    readonly cvdDiv30Dir: 1 | -1 | 0;
    readonly cvdDiv60Dir: 1 | -1 | 0;
    readonly isDiscontinuity: boolean;
}

/**
 * Standalone Causal Teacher & Oscillator Indicator for OHLCV CVD Proxy.
 * Matches the 8-gate anti-leakage contract across Current & HTF timeframes.
 */
export class CVDIndicator extends CausalTeacherIndicator<
    CVDIndicatorConfig,
    CVDIndicatorState,
    CVDIndicatorTelemetry
> {
    private runtimeBaseIntervalMs: number | null = null;
    private labelContainer: Container | null = null;
    private labelPool: BitmapText[] = [];

    constructor() {
        super('CVD_PROXY', 'CVD (OHLCV Proxy)', true);
        this.isOscillator = true;
        this.layerType = 'oscillator';
        this.oscillatorScale = { min: -1, max: 1, steps: [1, 0.5, 0, -0.5, -1] };

        this.params = [
            {
                id: 'displayMode',
                name: 'Display Mode',
                type: 'select',
                value: 'Ratio 20m (-1..+1)',
                options: [
                    'Ratio 20m (-1..+1)',
                    'Ratio 60m (-1..+1)',
                    'Cumulative Delta',
                    'Bar Delta'
                ]
            },
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
                options: ['Current', '1m', '3m', '5m', '15m']
            },
            { id: 'showDivergenceMarkers', name: 'Show Divergence Markers (30m/60m)', type: 'boolean', value: true },
            { id: 'bullColor', name: 'Bullish Color', type: 'color', value: '#0D9488' },
            { id: 'bearColor', name: 'Bearish Color', type: 'color', value: '#E11D48' },
            { id: 'zeroLineColor', name: 'Zero Line Color', type: 'color', value: '#64748B' }
        ];
    }

    public override getExportSpec(): CausalTeacherExportSpec<CVDIndicatorTelemetry> {
        return {
            exportId: 'CVD_PROXY',
            schemaVersion: '1.0.0',
            role: 'TELEMETRY_ONLY',
            columns: [
                { name: 'bar_index', type: 'number', extract: t => t.barIndex },
                { name: 'timestamp', type: 'number', extract: t => t.timestamp },
                { name: 'bar_delta', type: 'number', extract: t => t.barDelta },
                { name: 'cum_delta', type: 'number', extract: t => t.cumulativeDelta },
                { name: 'cvd_ratio_5', type: 'number', nullable: true, extract: t => t.cvdRatio5 },
                { name: 'cvd_ratio_20', type: 'number', nullable: true, extract: t => t.cvdRatio20 },
                { name: 'cvd_ratio_30', type: 'number', nullable: true, extract: t => t.cvdRatio30 },
                { name: 'cvd_ratio_60', type: 'number', nullable: true, extract: t => t.cvdRatio60 },
                { name: 'cvd_div30_dir', type: 'number', extract: t => t.cvdDiv30Dir },
                { name: 'cvd_div60_dir', type: 'number', extract: t => t.cvdDiv60Dir }
            ]
        };
    }

    private detectDataStoreIntervalMs(ds: DataStore): number {
        const len = ds.length;
        if (len >= 2) {
            let minDt = Infinity;
            const limit = Math.min(len, 128);
            for (let i = 1; i < limit; i++) {
                const dt = ds.data[i * 6] - ds.data[(i - 1) * 6];
                if (Number.isFinite(dt) && dt > 0 && dt < minDt) minDt = dt;
            }
            if (Number.isFinite(minDt)) return minDt;
        }
        const parsed = TimeframeResampler.parseMs((ds.interval || '1m').toLowerCase());
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 60_000;
    }

    public override calculate(ds: DataStore): void {
        if (ds.length > 0) this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        super.calculate(ds);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        if (ds.length > 0) this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        super.update(ds, isClosedTick);
    }

    public override createConfig(): CVDIndicatorConfig {
        const tf = this.getParam<string>('timeframe', 'Current');
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? 60_000;
        const parsedMs = tf === 'Current' ? baseIntervalMs : TimeframeResampler.parseMs(tf.toLowerCase());
        const zoneIntervalMs = parsedMs > baseIntervalMs && parsedMs % baseIntervalMs === 0 ? parsedMs : baseIntervalMs;

        return {
            symbol: this.currentSymbol || 'SOLUSDT',
            timeframe: tf,
            baseIntervalMs,
            zoneIntervalMs,
            expectedBarsPerBucket: zoneIntervalMs / baseIntervalMs
        };
    }

    public override createInitialTeacherState(_config: CVDIndicatorConfig): CVDIndicatorState {
        return {
            unbrokenRun: 0,
            prevTimestamp: null,
            formingBucket: null,
            cvdState: createInitialCVDProxyState(),
            lastBarDelta: 0,
            lastCumulativeDelta: 0,
            lastRatio5: null,
            lastRatio20: null,
            lastRatio30: null,
            lastRatio60: null,
            lastDiv30Dir: 0,
            lastDiv60Dir: 0,
            eventSeq: 0
        };
    }

    private getActiveModeValue(t: CVDIndicatorTelemetry): number | null {
        const mode = this.getParam<string>('displayMode', 'Ratio 20m (-1..+1)');
        if (mode === 'Ratio 60m (-1..+1)') return t.cvdRatio60;
        if (mode === 'Cumulative Delta') return t.cumulativeDelta;
        if (mode === 'Bar Delta') return t.barDelta;
        return t.cvdRatio20;
    }

    protected override mapTelemetryToBarValue(telemetry: CVDIndicatorTelemetry): number {
        const v = this.getActiveModeValue(telemetry);
        return v !== null && Number.isFinite(v) ? v : 0;
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: CVDIndicatorState,
        config: CVDIndicatorConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<CVDIndicatorState, CVDIndicatorTelemetry> {
        const hasMissingBaseBar =
            prevState.prevTimestamp !== null &&
            candle.time !== prevState.prevTimestamp + config.baseIntervalMs;
        const resetActive = barIndex === 0 || isDiscontinuity || hasMissingBaseBar;

        const baseState: CVDIndicatorState = resetActive
            ? {
                ...this.createInitialTeacherState(config),
                eventSeq: prevState.eventSeq
            }
            : prevState;

        const nextUnbrokenRun = baseState.unbrokenRun + 1;
        const bucketStart = Math.floor(candle.time / config.zoneIntervalMs) * config.zoneIntervalMs;

        let activeBucket = baseState.formingBucket;
        if (config.expectedBarsPerBucket === 1) {
            activeBucket = {
                bucketStart: candle.time,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                volume: candle.volume,
                barCount: 1
            };
        } else {
            if (activeBucket !== null && bucketStart > activeBucket.bucketStart) {
                activeBucket = null;
            }
            if (activeBucket === null) {
                // Reject partial opening bucket: only start when aligned to bucketStart
                if (candle.time === bucketStart) {
                    activeBucket = {
                        bucketStart,
                        open: candle.open,
                        high: candle.high,
                        low: candle.low,
                        close: candle.close,
                        volume: candle.volume,
                        barCount: 1
                    };
                }
            } else if (bucketStart === activeBucket.bucketStart) {
                activeBucket = {
                    bucketStart,
                    open: activeBucket.open,
                    high: Math.max(activeBucket.high, candle.high),
                    low: Math.min(activeBucket.low, candle.low),
                    close: candle.close,
                    volume: activeBucket.volume + candle.volume,
                    barCount: activeBucket.barCount + 1
                };
            }
        }

        const expectedCloseTime = bucketStart + config.zoneIntervalMs - config.baseIntervalMs;
        const isBucketComplete =
            activeBucket !== null &&
            activeBucket.barCount === config.expectedBarsPerBucket &&
            candle.time === expectedCloseTime;

        if (!isBucketComplete) {
            const telemetry: CVDIndicatorTelemetry = {
                barIndex,
                timestamp: candle.time,
                barDelta: baseState.lastBarDelta,
                cumulativeDelta: baseState.lastCumulativeDelta,
                cvdRatio5: baseState.lastRatio5,
                cvdRatio20: baseState.lastRatio20,
                cvdRatio30: baseState.lastRatio30,
                cvdRatio60: baseState.lastRatio60,
                cvdDiv30Dir: 0,
                cvdDiv60Dir: 0,
                isDiscontinuity: resetActive
            };
            return {
                nextState: {
                    ...baseState,
                    unbrokenRun: nextUnbrokenRun,
                    prevTimestamp: candle.time,
                    formingBucket: activeBucket
                },
                telemetry,
                events: []
            };
        }

        const b = activeBucket!;
        const cvdRes = stepCVDProxy(b.high, b.low, b.close, b.volume, baseState.cvdState, resetActive);

        let nextEventSeq = baseState.eventSeq;
        const events: CausalTeacherEvent[] = [];

        if (!isDiscontinuity) {
            if (cvdRes.div30Dir !== 0 && cvdRes.div30Dir !== baseState.lastDiv30Dir) {
                nextEventSeq++;
                events.push({
                    eventId: `${this.id}_${config.symbol}_${config.timeframe}_${candle.time}_${nextEventSeq}`,
                    eventType: cvdRes.div30Dir === 1 ? 'CVD_BULL_DIV_30' : 'CVD_BEAR_DIV_30',
                    direction: cvdRes.div30Dir === 1 ? 'bull' : 'bear',
                    sourceBarIndex: barIndex,
                    sourceTimestamp: candle.time,
                    confirmationBarIndex: barIndex,
                    confirmationTimestamp: candle.time,
                    structuralContext: {
                        window: 30,
                        cvdRatio30: cvdRes.cvdRatio30,
                        cumulativeDelta: cvdRes.cumulativeDelta,
                        timeframe: config.timeframe
                    }
                });
            }
            if (cvdRes.div60Dir !== 0 && cvdRes.div60Dir !== baseState.lastDiv60Dir) {
                nextEventSeq++;
                events.push({
                    eventId: `${this.id}_${config.symbol}_${config.timeframe}_${candle.time}_${nextEventSeq}`,
                    eventType: cvdRes.div60Dir === 1 ? 'CVD_BULL_DIV_60' : 'CVD_BEAR_DIV_60',
                    direction: cvdRes.div60Dir === 1 ? 'bull' : 'bear',
                    sourceBarIndex: barIndex,
                    sourceTimestamp: candle.time,
                    confirmationBarIndex: barIndex,
                    confirmationTimestamp: candle.time,
                    structuralContext: {
                        window: 60,
                        cvdRatio60: cvdRes.cvdRatio60,
                        cumulativeDelta: cvdRes.cumulativeDelta,
                        timeframe: config.timeframe
                    }
                });
            }
        }

        const telemetry: CVDIndicatorTelemetry = {
            barIndex,
            timestamp: candle.time,
            barDelta: cvdRes.barDelta,
            cumulativeDelta: cvdRes.cumulativeDelta,
            cvdRatio5: cvdRes.cvdRatio5,
            cvdRatio20: cvdRes.cvdRatio20,
            cvdRatio30: cvdRes.cvdRatio30,
            cvdRatio60: cvdRes.cvdRatio60,
            cvdDiv30Dir: cvdRes.div30Dir,
            cvdDiv60Dir: cvdRes.div60Dir,
            isDiscontinuity: resetActive
        };

        return {
            nextState: {
                unbrokenRun: nextUnbrokenRun,
                prevTimestamp: candle.time,
                formingBucket: null,
                cvdState: cvdRes.nextState,
                lastBarDelta: cvdRes.barDelta,
                lastCumulativeDelta: cvdRes.cumulativeDelta,
                lastRatio5: cvdRes.cvdRatio5,
                lastRatio20: cvdRes.cvdRatio20,
                lastRatio30: cvdRes.cvdRatio30,
                lastRatio60: cvdRes.cvdRatio60,
                lastDiv30Dir: cvdRes.div30Dir,
                lastDiv60Dir: cvdRes.div60Dir,
                eventSeq: nextEventSeq
            },
            telemetry,
            events
        };
    }

    private resolveThemeColor(
        paramId: string,
        defaultHex: string,
        lightHex: string,
        darkHex: string,
        isDark: boolean,
        defaultAlpha = 1.0
    ): { color: number; alpha: number } {
        const raw = this.getParam<string>(paramId, defaultHex);
        const norm = (raw || '').trim().toUpperCase();
        if (!norm || norm === defaultHex.toUpperCase()) {
            return parseColorAndAlpha(isDark ? darkHex : lightHex, defaultAlpha);
        }
        return parseColorAndAlpha(raw, defaultAlpha);
    }

    private hideLabels(): void {
        if (this.labelContainer) {
            this.labelContainer.visible = false;
        }
        for (let i = 0; i < this.labelPool.length; i++) {
            this.labelPool[i].visible = false;
        }
    }

    private allocLabel(idx: number, fontSize: number, anchorX: number, anchorY: number): BitmapText {
        const container = this.labelContainer!;
        let lbl: BitmapText;
        if (idx < this.labelPool.length) {
            lbl = this.labelPool[idx];
        } else {
            lbl = new BitmapText({ text: '', style: { fontFamily: 'ChartFont', fontSize } });
            this.labelPool.push(lbl);
            container.addChild(lbl);
        }
        lbl.style.fontSize = fontSize;
        lbl.anchor.set(anchorX, anchorY);
        lbl.alpha = 1.0;
        lbl.visible = true;
        return lbl;
    }

    private formatCompact(val: number): string {
        const abs = Math.abs(val);
        const sign = val > 0 ? '+' : val < 0 ? '-' : '';
        if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
        if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K`;
        return `${sign}${abs.toFixed(1)}`;
    }

    public override getValueAt(idx: number, ds: DataStore, isDark: boolean, defaultTextClr: number) {
        const rows = this.getCachedTelemetry();
        if (idx < 0 || idx >= ds.length || idx >= rows.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }
        const row = rows[idx];
        const bullClr = this.resolveThemeColor('bullColor', '#0D9488', '#0D9488', '#2DD4BF', isDark).color;
        const bearClr = this.resolveThemeColor('bearColor', '#E11D48', '#E11D48', '#FB7185', isDark).color;
        const mode = this.getParam<string>('displayMode', 'Ratio 20m (-1..+1)');
        const activeVal = this.getActiveModeValue(row);
        const parts: string[] = [];

        if (mode === 'Cumulative Delta') {
            parts.push(`CD: ${this.formatCompact(row.cumulativeDelta)}`);
        } else if (mode === 'Bar Delta') {
            parts.push(`Δ: ${this.formatCompact(row.barDelta)}`);
        } else if (mode === 'Ratio 60m (-1..+1)') {
            parts.push(row.cvdRatio60 !== null ? `R60: ${row.cvdRatio60 >= 0 ? '+' : ''}${row.cvdRatio60.toFixed(2)}` : 'R60: Warmup');
        } else {
            parts.push(row.cvdRatio20 !== null ? `R20: ${row.cvdRatio20 >= 0 ? '+' : ''}${row.cvdRatio20.toFixed(2)}` : 'R20: Warmup');
        }

        if (mode !== 'Ratio 60m (-1..+1)' && row.cvdRatio60 !== null) {
            parts.push(`R60: ${row.cvdRatio60 >= 0 ? '+' : ''}${row.cvdRatio60.toFixed(2)}`);
        }
        if (mode !== 'Cumulative Delta') {
            parts.push(`CD: ${this.formatCompact(row.cumulativeDelta)}`);
        }
        if (row.cvdDiv30Dir === 1) parts.push('▲ DIV30');
        else if (row.cvdDiv30Dir === -1) parts.push('▼ DIV30');
        if (row.cvdDiv60Dir === 1) parts.push('▲ DIV60');
        else if (row.cvdDiv60Dir === -1) parts.push('▼ DIV60');

        return {
            label: this.name,
            valueStr: parts.join(' | '),
            valueColor: activeVal === null ? defaultTextClr : (activeVal > 0 ? bullClr : activeVal < 0 ? bearClr : defaultTextClr)
        };
    }

    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0 || layout.oscHeight <= 0) {
            this.hideLabels();
            return;
        }
        const rows = this.getCachedTelemetry();
        if (rows.length === 0) {
            this.hideLabels();
            return;
        }

        const isDark = r.isDarkTheme;
        const bull = this.resolveThemeColor('bullColor', '#0D9488', '#0D9488', '#2DD4BF', isDark, 0.9);
        const bear = this.resolveThemeColor('bearColor', '#E11D48', '#E11D48', '#FB7185', isDark, 0.9);
        const zero = this.resolveThemeColor('zeroLineColor', '#64748B', '#64748B', '#94A3B8', isDark, 0.55);

        const mode = this.getParam<string>('displayMode', 'Ratio 20m (-1..+1)');
        const showDiv = this.getParam<boolean>('showDivergenceMarkers', true);

        const sp = r.candleSpacing * r.zoom;
        const visStart = Math.max(0, Math.floor(r.cameraX / sp) - 1);
        const visEnd = Math.min(rows.length - 1, Math.floor((r.cameraX + layout.chartWidth) / sp) + 1);
        const padTop = 8;
        const padBot = 6;
        const usableH = Math.max(1, layout.oscHeight - padTop - padBot);
        const barW = Math.max(1, sp * 0.72);

        const isRatioMode = mode === 'Ratio 20m (-1..+1)' || mode === 'Ratio 60m (-1..+1)';
        let minVal = -1;
        let maxVal = 1;

        if (mode === 'Cumulative Delta') {
            let lo = Infinity;
            let hi = -Infinity;
            for (let i = visStart; i <= visEnd; i++) {
                const v = rows[i].cumulativeDelta;
                if (!Number.isFinite(v)) continue;
                if (v < lo) lo = v;
                if (v > hi) hi = v;
            }
            if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
                minVal = -1;
                maxVal = 1;
            } else if (Math.abs(hi - lo) < 1e-9) {
                minVal = lo - 1;
                maxVal = hi + 1;
            } else {
                const pad = (hi - lo) * 0.1;
                minVal = lo - pad;
                maxVal = hi + pad;
            }
            this.oscillatorScale = { min: minVal, max: maxVal, steps: [maxVal, (minVal + maxVal) * 0.5, minVal] };
        } else if (mode === 'Bar Delta') {
            let maxAbs = 0;
            for (let i = visStart; i <= visEnd; i++) {
                const a = Math.abs(rows[i].barDelta);
                if (Number.isFinite(a) && a > maxAbs) maxAbs = a;
            }
            if (maxAbs < 1e-9) maxAbs = 1;
            minVal = -maxAbs * 1.1;
            maxVal = maxAbs * 1.1;
            this.oscillatorScale = { min: minVal, max: maxVal, steps: [maxVal, 0, minVal] };
        } else {
            minVal = -1;
            maxVal = 1;
            this.oscillatorScale = { min: -1, max: 1, steps: [1, 0.5, 0, -0.5, -1] };
        }

        const span = Math.max(1e-9, maxVal - minVal);
        const toY = (val: number) => {
            const norm = Math.max(0, Math.min(1, (val - minVal) / span));
            return layout.oscY + padTop + usableH - norm * usableH;
        };
        const yZero = toY(0);

        // Reference lines
        if (isRatioMode) {
            g.beginPath();
            for (const lvl of [0.5, -0.5]) {
                const y = toY(lvl);
                g.moveTo(0, y).lineTo(layout.chartWidth, y);
            }
            g.stroke({ color: zero.color, width: 1, alpha: zero.alpha * 0.45 });
        }
        if (minVal <= 0 && maxVal >= 0) {
            g.beginPath();
            g.moveTo(0, yZero).lineTo(layout.chartWidth, yZero);
            g.stroke({ color: zero.color, width: 1, alpha: zero.alpha });
        }

        if (mode === 'Cumulative Delta') {
            // Area fill split cleanly on discontinuities
            const lastV = rows[visEnd]?.cumulativeDelta ?? 0;
            const lineClr = lastV >= 0 ? bull : bear;

            g.beginPath();
            let segStart = -1;
            let lastX = 0;
            for (let i = visStart; i <= visEnd; i++) {
                const row = rows[i];
                if (row.isDiscontinuity && segStart !== -1) {
                    g.lineTo(lastX, Math.min(layout.oscY + layout.oscHeight - 2, Math.max(layout.oscY + padTop, yZero)));
                    g.lineTo(segStart, Math.min(layout.oscY + layout.oscHeight - 2, Math.max(layout.oscY + padTop, yZero)));
                    g.closePath();
                    segStart = -1;
                }
                const x = r.getCandleCenterX(i);
                const y = toY(row.cumulativeDelta);
                if (segStart === -1) {
                    g.moveTo(x, y);
                    segStart = x;
                } else {
                    g.lineTo(x, y);
                }
                lastX = x;
            }
            if (segStart !== -1) {
                const baseClampY = Math.min(layout.oscY + layout.oscHeight - 2, Math.max(layout.oscY + padTop, yZero));
                g.lineTo(lastX, baseClampY);
                g.lineTo(segStart, baseClampY);
                g.closePath();
                g.fill({ color: lineClr.color, alpha: 0.12 });
            }

            g.beginPath();
            let started = false;
            for (let i = visStart; i <= visEnd; i++) {
                const row = rows[i];
                if (row.isDiscontinuity) started = false;
                const x = r.getCandleCenterX(i);
                const y = toY(row.cumulativeDelta);
                if (!started) {
                    g.moveTo(x, y);
                    started = true;
                } else {
                    g.lineTo(x, y);
                }
            }
            g.stroke({ color: lineClr.color, width: 1.75, alpha: lineClr.alpha });
        } else {
            // Histogram bars (Ratio 20m, Ratio 60m, or Bar Delta)
            for (const [isPos, style] of [[true, bull], [false, bear]] as const) {
                g.beginPath();
                let hasBars = false;
                for (let i = visStart; i <= visEnd; i++) {
                    const row = rows[i];
                    const v = mode === 'Ratio 60m (-1..+1)'
                        ? row.cvdRatio60
                        : mode === 'Bar Delta'
                            ? row.barDelta
                            : row.cvdRatio20;
                    if (v === null || !Number.isFinite(v) || v === 0) continue;
                    if (isPos ? v < 0 : v > 0) continue;
                    const cx = r.getCandleCenterX(i);
                    const yVal = toY(v);
                    const yTop = Math.min(yVal, yZero);
                    const h = Math.max(1, Math.abs(yZero - yVal));
                    g.rect(cx - barW * 0.5, yTop, barW, h);
                    hasBars = true;
                }
                if (hasBars) g.fill({ color: style.color, alpha: style.alpha * 0.85 });
            }
        }

        // Subtle 30m / 60m absorption divergence markers & pooled BitmapText labels
        let labelCount = 0;
        const canDrawLabels = showDiv && Boolean((r as any).isInitialized && (r as any).indicatorOscContainer);
        if (canDrawLabels) {
            if (!this.labelContainer) {
                this.labelContainer = new Container();
            }
            if (this.labelContainer.parent !== r.indicatorOscContainer) {
                if (this.labelContainer.parent) {
                    this.labelContainer.parent.removeChild(this.labelContainer);
                }
                r.indicatorOscContainer.addChild(this.labelContainer);
            }
            this.labelContainer.visible = true;
        } else {
            this.hideLabels();
        }

        if (showDiv) {
            let lastBullLblX = -999;
            let lastBearLblX = -999;
            let lastBullDir: 1 | -1 | 0 = 0;
            let lastBearDir: 1 | -1 | 0 = 0;

            g.beginPath();
            let hasBullTri = false;
            for (let i = visStart; i <= visEnd; i++) {
                const row = rows[i];
                const divDir = row.cvdDiv30Dir !== 0 ? row.cvdDiv30Dir : row.cvdDiv60Dir;
                if (divDir === 1 && lastBullDir !== 1) {
                    const cx = r.getCandleCenterX(i);
                    const y = layout.oscY + layout.oscHeight - 7;
                    g.moveTo(cx, y - 5).lineTo(cx - 3.5, y + 1).lineTo(cx + 3.5, y + 1).closePath();
                    hasBullTri = true;
                    if (canDrawLabels && cx - lastBullLblX >= 46) {
                        const lbl = this.allocLabel(labelCount++, 9, 0.5, 1);
                        lbl.text = '▲ DIV';
                        lbl.tint = bull.color;
                        lbl.x = cx;
                        lbl.y = y - 6;
                        lastBullLblX = cx;
                    }
                }
                lastBullDir = divDir === 1 ? 1 : 0;
            }
            if (hasBullTri) g.fill({ color: bull.color, alpha: 0.95 });

            g.beginPath();
            let hasBearTri = false;
            for (let i = visStart; i <= visEnd; i++) {
                const row = rows[i];
                const divDir = row.cvdDiv30Dir !== 0 ? row.cvdDiv30Dir : row.cvdDiv60Dir;
                if (divDir === -1 && lastBearDir !== -1) {
                    const cx = r.getCandleCenterX(i);
                    const y = layout.oscY + 12;
                    g.moveTo(cx, y + 5).lineTo(cx - 3.5, y - 1).lineTo(cx + 3.5, y - 1).closePath();
                    hasBearTri = true;
                    if (canDrawLabels && cx - lastBearLblX >= 46) {
                        const lbl = this.allocLabel(labelCount++, 9, 0.5, 0);
                        lbl.text = '▼ DIV';
                        lbl.tint = bear.color;
                        lbl.x = cx;
                        lbl.y = y + 6;
                        lastBearLblX = cx;
                    }
                }
                lastBearDir = divDir === -1 ? -1 : 0;
            }
            if (hasBearTri) g.fill({ color: bear.color, alpha: 0.95 });
        }

        for (let i = labelCount; i < this.labelPool.length; i++) {
            this.labelPool[i].visible = false;
        }
    }

    protected override onResetTeacher(): void {
        this.hideLabels();
    }

    public override destroy(): void {
        if (this.labelContainer) {
            if (this.labelContainer.parent) {
                this.labelContainer.parent.removeChild(this.labelContainer);
            }
            this.labelContainer.destroy({ children: true });
            this.labelContainer = null;
        }
        this.labelPool = [];
        super.destroy();
    }
}
