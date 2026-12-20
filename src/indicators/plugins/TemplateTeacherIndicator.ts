import type { Graphics } from 'pixi.js';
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

export interface TemplateTeacherConfig {
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
    readonly fastPeriod: number;
    readonly slowPeriod: number;
}

interface TemplateFormingBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly barCount: number;
}

export interface TemplateTeacherState {
    readonly unbrokenRun: number;
    readonly prevTimestamp: number | null;
    readonly formingBucket: TemplateFormingBucket | null;
    readonly htfCount: number;
    readonly fastSum: number;
    readonly slowSum: number;
    readonly fastEma: number | null;
    readonly slowEma: number | null;
    readonly prevDiff: number | null;
    readonly eventSeq: number;
}

export interface TemplateTeacherTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly fastEma: number | null;
    readonly slowEma: number | null;
    readonly spread: number | null;
    readonly unbrokenRun: number;
    readonly signal: 1 | -1 | 0;
}

/**
 * Minimal 1-file reference CausalTeacherIndicator.
 * Serves as both a live EcoChart indicator plugin AND a headless causal teacher.
 */
export class TemplateTeacherIndicator extends CausalTeacherIndicator<
    TemplateTeacherConfig,
    TemplateTeacherState,
    TemplateTeacherTelemetry
> {
    private runtimeBaseIntervalMs: number | null = null;

    constructor() {
        super('TEMPLATE_TEACHER', 'Template Causal Teacher');
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
                options: ['Current', '3m', '5m', '15m']
            },
            { id: 'fastPeriod', name: 'Fast EMA Period', type: 'number', value: 5, min: 2, max: 50, step: 1 },
            { id: 'slowPeriod', name: 'Slow EMA Period', type: 'number', value: 12, min: 3, max: 100, step: 1 },
            { id: 'bullColor', name: 'Bull Color', type: 'color', value: '#26A69A' },
            { id: 'bearColor', name: 'Bear Color', type: 'color', value: '#EF5350' }
        ];
    }

    public override getExportSpec(): CausalTeacherExportSpec<TemplateTeacherTelemetry> {
        return {
            exportId: 'TEMPLATE_TEACHER',
            schemaVersion: '1.0.0',
            role: 'TELEMETRY_ONLY',
            columns: [
                { name: 'bar_index', type: 'number', extract: t => t.barIndex },
                { name: 'timestamp', type: 'number', extract: t => t.timestamp },
                { name: 'fast_ema', type: 'number', nullable: true, extract: t => t.fastEma },
                { name: 'slow_ema', type: 'number', nullable: true, extract: t => t.slowEma },
                { name: 'spread', type: 'number', nullable: true, extract: t => t.spread },
                { name: 'unbroken_run', type: 'number', extract: t => t.unbrokenRun },
                { name: 'signal', type: 'number', extract: t => t.signal }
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

    public override createConfig(): TemplateTeacherConfig {
        const tf = this.getParam<string>('timeframe', 'Current');
        const fastPeriod = Math.max(2, Math.floor(this.getParam<number>('fastPeriod', 5)));
        const slowPeriod = Math.max(fastPeriod + 1, Math.floor(this.getParam<number>('slowPeriod', 12)));
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? 60_000;
        const parsedMs = tf === 'Current' ? baseIntervalMs : TimeframeResampler.parseMs(tf.toLowerCase());
        const zoneIntervalMs = parsedMs > baseIntervalMs && parsedMs % baseIntervalMs === 0 ? parsedMs : baseIntervalMs;

        return {
            symbol: this.currentSymbol || 'SOLUSDT',
            timeframe: tf,
            baseIntervalMs,
            zoneIntervalMs,
            expectedBarsPerBucket: zoneIntervalMs / baseIntervalMs,
            fastPeriod,
            slowPeriod
        };
    }

    public override createInitialTeacherState(_config: TemplateTeacherConfig): TemplateTeacherState {
        return {
            unbrokenRun: 0,
            prevTimestamp: null,
            formingBucket: null,
            htfCount: 0,
            fastSum: 0,
            slowSum: 0,
            fastEma: null,
            slowEma: null,
            prevDiff: null,
            eventSeq: 0
        };
    }

    protected override mapTelemetryToBarValue(telemetry: TemplateTeacherTelemetry): number {
        return telemetry.fastEma ?? 0;
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: TemplateTeacherState,
        config: TemplateTeacherConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<TemplateTeacherState, TemplateTeacherTelemetry> {
        const hasMissingBaseBar =
            prevState.prevTimestamp !== null &&
            candle.time !== prevState.prevTimestamp + config.baseIntervalMs;
        const resetActive = barIndex === 0 || isDiscontinuity || hasMissingBaseBar;

        const baseState: TemplateTeacherState = resetActive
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
                barCount: 1
            };
        } else {
            if (activeBucket !== null && bucketStart > activeBucket.bucketStart) {
                // Previous HTF bucket closed or abandoned mid-bucket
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
            const telemetry: TemplateTeacherTelemetry = {
                barIndex,
                timestamp: candle.time,
                fastEma: baseState.fastEma,
                slowEma: baseState.slowEma,
                spread: baseState.fastEma !== null && baseState.slowEma !== null
                    ? baseState.fastEma - baseState.slowEma
                    : null,
                unbrokenRun: nextUnbrokenRun,
                signal: 0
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

        const closeVal = activeBucket!.close;
        const nextHtfCount = baseState.htfCount + 1;

        let nextFastSum = baseState.fastSum + closeVal;
        let nextFastEma = baseState.fastEma;
        if (nextHtfCount === config.fastPeriod) {
            nextFastEma = nextFastSum / config.fastPeriod;
        } else if (nextHtfCount > config.fastPeriod && nextFastEma !== null) {
            const kFast = 2 / (config.fastPeriod + 1);
            nextFastEma = closeVal * kFast + nextFastEma * (1 - kFast);
        }

        let nextSlowSum = baseState.slowSum + closeVal;
        let nextSlowEma = baseState.slowEma;
        if (nextHtfCount === config.slowPeriod) {
            nextSlowEma = nextSlowSum / config.slowPeriod;
        } else if (nextHtfCount > config.slowPeriod && nextSlowEma !== null) {
            const kSlow = 2 / (config.slowPeriod + 1);
            nextSlowEma = closeVal * kSlow + nextSlowEma * (1 - kSlow);
        }

        const diff = nextFastEma !== null && nextSlowEma !== null ? nextFastEma - nextSlowEma : null;
        let signal: 1 | -1 | 0 = 0;
        let nextEventSeq = baseState.eventSeq;
        const events: CausalTeacherEvent[] = [];

        // Emit zero events on explicit discontinuity bar
        if (!isDiscontinuity && baseState.prevDiff !== null && diff !== null) {
            if (baseState.prevDiff <= 0 && diff > 0) {
                signal = 1;
            } else if (baseState.prevDiff >= 0 && diff < 0) {
                signal = -1;
            }

            if (signal !== 0) {
                nextEventSeq++;
                events.push({
                    eventId: `${this.id}_${config.symbol}_${config.timeframe}_${candle.time}_${nextEventSeq}`,
                    eventType: signal === 1 ? 'TEMPLATE_BULL_CROSS' : 'TEMPLATE_BEAR_CROSS',
                    direction: signal === 1 ? 'bull' : 'bear',
                    sourceBarIndex: barIndex,
                    sourceTimestamp: candle.time,
                    confirmationBarIndex: barIndex,
                    confirmationTimestamp: candle.time,
                    structuralContext: {
                        fastEma: nextFastEma,
                        slowEma: nextSlowEma,
                        spread: diff,
                        unbrokenRun: nextUnbrokenRun,
                        timeframe: config.timeframe
                    }
                });
            }
        }

        const telemetry: TemplateTeacherTelemetry = {
            barIndex,
            timestamp: candle.time,
            fastEma: nextFastEma,
            slowEma: nextSlowEma,
            spread: diff,
            unbrokenRun: nextUnbrokenRun,
            signal
        };

        return {
            nextState: {
                unbrokenRun: nextUnbrokenRun,
                prevTimestamp: candle.time,
                formingBucket: null,
                htfCount: nextHtfCount,
                fastSum: nextFastSum,
                slowSum: nextSlowSum,
                fastEma: nextFastEma,
                slowEma: nextSlowEma,
                prevDiff: diff,
                eventSeq: nextEventSeq
            },
            telemetry,
            events
        };
    }

    public override getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number) {
        const rows = this.getCachedTelemetry();
        if (idx < 0 || idx >= ds.length || idx >= rows.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }
        const row = rows[idx];
        const fastStr = row.fastEma !== null ? row.fastEma.toFixed(2) : '—';
        const slowStr = row.slowEma !== null ? row.slowEma.toFixed(2) : '—';
        const bullClr = parseColorAndAlpha(this.getParam('bullColor', '#26A69A'), 1).color;
        const bearClr = parseColorAndAlpha(this.getParam('bearColor', '#EF5350'), 1).color;
        return {
            label: this.name,
            valueStr: `${fastStr} / ${slowStr}`,
            valueColor: row.spread === null ? defaultTextClr : (row.spread >= 0 ? bullClr : bearClr)
        };
    }

    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) return;

        const rows = this.getCachedTelemetry();
        if (rows.length === 0) return;

        const bullClr = parseColorAndAlpha(this.getParam('bullColor', '#26A69A'), 0.9);
        const bearClr = parseColorAndAlpha(this.getParam('bearColor', '#EF5350'), 0.9);
        const minX = -20;
        const maxX = layout.chartWidth + 20;

        // Draw Fast EMA line
        g.beginPath();
        let startedFast = false;
        for (let i = 0; i < rows.length; i++) {
            const val = rows[i].fastEma;
            if (val === null) {
                startedFast = false;
                continue;
            }
            const x = r.getCandleCenterX(i);
            if (x < minX || x > maxX) {
                startedFast = false;
                continue;
            }
            const y = r.priceToY(val);
            if (!startedFast) {
                g.moveTo(x, y);
                startedFast = true;
            } else {
                g.lineTo(x, y);
            }
        }
        g.stroke({ color: bullClr.color, width: 1.5, alpha: bullClr.alpha });

        // Draw Slow EMA line
        g.beginPath();
        let startedSlow = false;
        for (let i = 0; i < rows.length; i++) {
            const val = rows[i].slowEma;
            if (val === null) {
                startedSlow = false;
                continue;
            }
            const x = r.getCandleCenterX(i);
            if (x < minX || x > maxX) {
                startedSlow = false;
                continue;
            }
            const y = r.priceToY(val);
            if (!startedSlow) {
                g.moveTo(x, y);
                startedSlow = true;
            } else {
                g.lineTo(x, y);
            }
        }
        g.stroke({ color: bearClr.color, width: 1.5, alpha: bearClr.alpha });

        // Draw crossover dots
        for (const ev of this.getCachedEvents()) {
            const cx = r.getCandleCenterX(ev.confirmationBarIndex);
            if (cx < minX || cx > maxX) continue;
            const row = rows[ev.confirmationBarIndex];
            if (!row || row.fastEma === null) continue;
            const cy = r.priceToY(row.fastEma);
            const clr = ev.direction === 'bull' ? bullClr : bearClr;
            g.beginPath();
            g.circle(cx, cy, 4);
            g.fill({ color: clr.color, alpha: 1 });
        }
    }
}
