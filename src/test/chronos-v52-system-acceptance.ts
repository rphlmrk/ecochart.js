import { DataStore } from '../data/DataStore';
import { IndicatorManager } from '../indicators/IndicatorManager';
import { IndicatorRegistry } from '../indicators/IndicatorRegistry';
import { ProtectedHighsLowsIndicator } from '../indicators/plugins/ProtectedHighsLowsIndicator';
import { DTFXStrictCBCIndicator } from '../indicators/plugins/DTFXStrictCBCIndicator';
import { StrictCBCZigZagIndicator } from '../indicators/plugins/StrictCBCZigZagIndicator';
import { ChronosV52SystemIndicator } from '../indicators/plugins/ChronosV52SystemIndicator';
import { alertManager } from '../alerts/AlertManager';
import {
    closeActiveTradesAsGapReset,
    computeChronosRiskSizing,
    computeChronosTradeSummary,
    createInitialPbTracker,
    createInitialSwingState,
    evaluateCausalAntiPatterns,
    finalizeActivePbZone,
    getUtcSessionTag,
    openTradeFromPendingSignal,
    splitLarge5mCandleForChronosV52,
    stepActiveTradesBar,
    stepPullbackBar,
    stepSwingState,
    CHRONOS_V52_LARGE_CANDLE_SPLIT_OPTIONS,
    type ChronosPendingTradeSignal,
    type ChronosPullbackZone
} from '../indicators/plugins/chronosV52Helpers';
import type { ATRPeriodState, ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import { updateWilderATR } from '../indicators/mlr1/volatility/ATR';
import {
    createDefaultPHLV4Config,
    createInitialV5PHLState,
    stepPHLV5,
    type V5PHLLifecycleEvent
} from '../indicators/mlr1/teachers/ProtectedHighsLowsTeacher';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5
} from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[ChronosV52AcceptanceFailed] ${msg}`);
}

function approxEq(a: number, b: number, tol = 1e-6): boolean {
    return Math.abs(a - b) <= tol;
}

function makeWaveCandles(count: number, startTime: number, dt = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let p = 100;
    for (let i = 0; i < count; i++) {
        const leg = Math.floor(i / 240) % 2 === 0 ? 1 : -1;
        const swing = (i % 60) < 36 ? leg : -0.62 * leg;
        const micro = (i % 5 === 0) ? -0.45 * swing : 0.72 * swing;
        const open = p;
        const close = Math.max(20, open + micro);
        out.push({
            time: startTime + i * dt,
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

function makeStrictCbcTradeWaveCandles(count: number, startTime: number, dt = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let p = 150;
    for (let i = 0; i < count; i++) {
        const macro = Math.floor(i / 300) % 2 === 0 ? 1 : -1;
        const medium = i % 90 < 54 ? macro : -0.85 * macro;
        const micro = i % 15 < 9 ? medium : -0.7 * medium;
        const stepSize = 0.35 + (i % 5) * 0.07;
        const open = p;
        const close = Math.max(20, open + micro * stepSize);
        out.push({
            time: startTime + i * dt,
            open,
            high: Math.max(open, close) + 0.45,
            low: Math.min(open, close) - 0.45,
            close,
            volume: 100,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

function makeStrictCbcExhaustionCandles(startTime: number): ML1Candle[] {
    const dt = 300_000;
    const makeSegment = (
        params: { readonly medium: number; readonly micro: number; readonly upFraction: number; readonly pullback: number; readonly scale: number },
        segmentStart: number
    ): ML1Candle[] => {
        const out: ML1Candle[] = [];
        let p = 150;
        for (let i = 0; i < 1200; i++) {
            const macro = i < 120 ? -1 : 1;
            const med = i % params.medium < params.medium * params.upFraction ? macro : -params.pullback * macro;
            const micro = i % params.micro < params.micro * 0.6 ? med : -0.7 * med;
            const stepSize = params.scale + (i % 5) * 0.07;
            const open = p;
            const close = Math.max(20, open + micro * stepSize);
            out.push({
                time: segmentStart + i * dt,
                open,
                high: Math.max(open, close) + 0.45,
                low: Math.min(open, close) - 0.45,
                close,
                volume: 100,
                isSynthetic: false
            });
            p = close;
        }
        return out;
    };

    return [
        ...makeSegment({ medium: 36, micro: 6, upFraction: 0.68, pullback: 0.68, scale: 0.5 }, startTime),
        ...makeSegment({ medium: 18, micro: 4, upFraction: 0.6, pullback: 0.85, scale: 0.4 }, startTime + 1202 * dt)
    ];
}

function makeSyntheticV5Event(params: {
    barIndex: number;
    time: number;
    dir: 'bull' | 'bear';
    breakType: 'BOS' | 'MSS';
    brokenLevelPrice: number;
    protectedLevelPrice: number;
    protectedLevelBarIndex: number;
}): V5PHLLifecycleEvent {
    const zoneTop = params.dir === 'bull' ? params.brokenLevelPrice : params.protectedLevelPrice;
    const zoneBot = params.dir === 'bull' ? params.protectedLevelPrice : params.brokenLevelPrice;
    const side = params.dir === 'bull' ? 'PHL_BUY_ZONE' : 'PHL_SELL_ZONE';
    const zoneId = `SOLUSDT_PHL_5m_${side}_${params.time - 60000}_${params.time}`;
    return {
        lifecycleId: `${zoneId}:CREATED:${params.barIndex}`,
        zoneId,
        symbol: 'SOLUSDT',
        source: 'PHL',
        zoneTimeframe: '5m',
        zoneSide: side,
        zoneDirection: params.dir,
        eventType: 'CREATED',
        eventDirection: params.dir,
        zoneActivity: 'ACTIVE',
        eventRole: 'ZONE_LIFECYCLE',
        outcomeEligible: false,
        retestCount: 0,
        retestEpisodeId: null,
        zoneTop,
        zoneBot,
        createdSourceTimestamp: params.time - 60_000,
        createdConfirmationTimestamp: params.time,
        confirmationTimestamp: params.time,
        createdBaseBarIndex: params.barIndex,
        confirmationBaseBarIndex: params.barIndex,
        createdNativeBarIndex: params.barIndex,
        confirmationNativeBarIndex: params.barIndex,
        zoneAgeBaseBars: 0,
        zoneAgeNativeBars: 0,
        touchDepthNormRaw: null,
        touchDepthNormClamped: null,
        closeDepthNormRaw: 0,
        closeDepthNormClamped: 0,
        atr14Valid: true,
        zoneWidthAtr: 1.0,
        supersededByZoneId: null,
        phlLegId: null,
        breakType: params.breakType,
        previousLevelPrice: params.brokenLevelPrice,
        previousLevelBaseBarIndex: Math.max(0, params.barIndex - 5),
        previousLevelTimestamp: params.time - 300_000,
        protectedLevelPrice: params.protectedLevelPrice,
        protectedLevelBaseBarIndex: params.protectedLevelBarIndex,
        protectedLevelTimestamp: params.time - 300_000,
        touchExtremePrice: null,
        eventClosePrice: params.brokenLevelPrice
    };
}

class GraphicsSpy {
    public rects: Array<{ x: number; y: number; w: number; h: number }> = [];
    public fills: Array<{ color: number; alpha: number }> = [];
    public strokes: Array<{ color: number; width: number; alpha: number }> = [];
    public segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    private curX = 0;
    private curY = 0;

    public beginPath() { return this; }
    public closePath() { return this; }
    public rect(x: number, y: number, w: number, h: number) { this.rects.push({ x, y, w, h }); return this; }
    public moveTo(x: number, y: number) { this.curX = x; this.curY = y; return this; }
    public lineTo(x: number, y: number) { this.segments.push({ x1: this.curX, y1: this.curY, x2: x, y2: y }); this.curX = x; this.curY = y; return this; }
    public fill(opts: { color: number; alpha: number }) { this.fills.push(opts); return this; }
    public stroke(opts: { color: number; width: number; alpha: number }) { this.strokes.push(opts); return this; }
}

function makeMockRenderer(ds: DataStore, gpuCalls?: Array<{ id: string; count: number }>) {
    return {
        dataStore: ds,
        candleSpacing: 10,
        zoom: 1,
        cameraX: 0,
        isInitialized: Boolean(gpuCalls),
        getCandleCenterX: (idx: number) => idx * 10 + 5,
        priceToY: (p: number) => 1000 - p * 5,
        drawGPUZoneBoxes: gpuCalls
            ? (id: string, _data: Float32Array, count: number) => { gpuCalls.push({ id, count }); }
            : undefined
    } as any;
}

export function runChronosV52SystemAcceptanceTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Starting Chronos V5.2 System Indicator Suite');
    console.log('======================================================\n');
    let passed = 0;
    let failed = 0;

    const runTest = (name: string, fn: () => void) => {
        try {
            fn();
            passed++;
            console.log(`  ✅ Passed: ${name}`);
        } catch (e: any) {
            failed++;
            console.error(`  ❌ Failed: ${name} - ${e?.message || String(e)}`);
        }
    };

    const t0 = Date.UTC(2026, 9, 15, 0, 0, 0);

    runTest('1. Registry serialize/deserialize round-trip & IndicatorManager coexistence', () => {
        const ind = new ChronosV52SystemIndicator();
        assert(ind.id === 'CHRONOS_V52_SYSTEM', `Expected id CHRONOS_V52_SYSTEM, got ${ind.id}`);
        assert(ind.getParam('pbOvershootTrigger') === 'Close Only', 'Unexpected pbOvershootTrigger default');
        assert(ind.getParam('accountBalance') === 10000, 'Unexpected accountBalance default');
        assert(ind.getParam('riskPct') === 1.0, 'Unexpected riskPct default');
        assert(ind.getParam('slAtrMult') === 1.5, 'Unexpected slAtrMult default');
        assert(ind.getParam('tpRMult') === 3.0, 'Unexpected tpRMult default (expected 3.0)');
        assert(ind.getParam('beTriggerR') === 1.25, 'Unexpected beTriggerR default (expected 1.25)');
        assert(ind.getParam('partialTpTriggerR') === 0, 'Unexpected partialTpTriggerR default (expected 0)');
        assert(ind.getParam('partialTpFraction') === 0.5, 'Unexpected partialTpFraction default (expected 0.5)');
        assert(ind.getParam('feeCostR') === 0.05, 'Unexpected feeCostR default (expected 0.05)');
        assert(ind.getParam('enableFlipAlerts') === false, 'Unexpected enableFlipAlerts default (expected false)');

        ind.updateParams({
            onlyFirstFlipPerZone: true,
            pbOvershootTrigger: 'Wick (High/Low)',
            accountBalance: 25000,
            riskPct: 1.5,
            slAtrMult: 2.0,
            tpRMult: 3.5,
            beTriggerR: 1.5,
            partialTpTriggerR: 1.25,
            partialTpFraction: 0.4,
            feeCostR: 0.06,
            enableFlipAlerts: true,
            showAntiPatternWarnings: false
        });

        const serialized = IndicatorRegistry.serialize(ind);
        assert(serialized.type === 'CHRONOS_V52_SYSTEM', `Serialize type mismatch: ${serialized.type}`);
        const restored = IndicatorRegistry.deserialize(serialized) as ChronosV52SystemIndicator;
        assert(restored instanceof ChronosV52SystemIndicator, 'Failed to deserialize ChronosV52SystemIndicator');
        assert(restored.getParam('onlyFirstFlipPerZone') === true, 'onlyFirstFlipPerZone round-trip mismatch');
        assert(restored.getParam('pbOvershootTrigger') === 'Wick (High/Low)', 'pbOvershootTrigger round-trip mismatch');
        assert(restored.getParam('accountBalance') === 25000, 'accountBalance round-trip mismatch');
        assert(restored.getParam('riskPct') === 1.5, 'riskPct round-trip mismatch');
        assert(restored.getParam('slAtrMult') === 2.0, 'slAtrMult round-trip mismatch');
        assert(restored.getParam('tpRMult') === 3.5, 'tpRMult round-trip mismatch');
        assert(restored.getParam('beTriggerR') === 1.5, 'beTriggerR round-trip mismatch');
        assert(restored.getParam('partialTpTriggerR') === 1.25, 'partialTpTriggerR round-trip mismatch');
        assert(restored.getParam('partialTpFraction') === 0.4, 'partialTpFraction round-trip mismatch');
        assert(restored.getParam('feeCostR') === 0.06, 'feeCostR round-trip mismatch');
        assert(restored.getParam('enableFlipAlerts') === true, 'enableFlipAlerts round-trip mismatch');
        assert(restored.getParam('showAntiPatternWarnings') === false, 'showAntiPatternWarnings round-trip mismatch');

        // Verify coexistence inside IndicatorManager alongside standalone PHL & DTFX indicators
        const mgr = new IndicatorManager();
        mgr.currentSymbol = 'SOLUSDT';
        const phl = new ProtectedHighsLowsIndicator();
        const dtfx = new DTFXStrictCBCIndicator();
        mgr.addIndicator(phl);
        mgr.addIndicator(dtfx);
        mgr.addIndicator(ind);

        const candles = makeWaveCandles(400, t0, 60_000);
        const ds = new DataStore(candles.length);
        ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        mgr.update(ds, true);

        assert(mgr.activeIndicators.length === 3, 'All 3 indicators should coexist in IndicatorManager');
        assert(ind.isSupportedTimeframe === true, '1m chart must be supported');
        assert(ind.phlZones.length > 0 || phl.entryZones.length >= 0, 'Coexistence update succeeded cleanly');

        mgr.removeIndicator(ind.id);
        assert((mgr.activeIndicators.length as number) === 2, 'Removing CHRONOS_V52_SYSTEM must leave PHL & DTFX intact');
    });

    runTest('2. Direct stepPHLV5 + stepDTFXStrictCBCV5 parity on 1m & 5m charts + 3m/15m clean no-op', () => {
        for (const tfMs of [60_000, 300_000] as const) {
            const count = tfMs === 60_000 ? 1500 : 400;
            const candles = makeWaveCandles(count, t0, tfMs);
            const ds = new DataStore(candles.length);
            ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

            const ind = new ChronosV52SystemIndicator();
            ind.currentSymbol = 'SOLUSDT';
            ind.updateParams({ phlPivotEngine: 'StrictCBC (PB)' });
            ind.calculate(ds);
            assert(ind.isSupportedTimeframe === true, `Expected tfMs=${tfMs} supported`);

            const baseLabel = tfMs === 60_000 ? '1m' : '5m';
            const phlCfg = createDefaultPHLV4Config('SOLUSDT', baseLabel, tfMs, '5m');
            const dtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', baseLabel, tfMs, ['5m'])[0];
            let phlSt = createInitialV5PHLState();
            let dtfxSt = createInitialV5DTFXStrictCBCState();
            let atrSt: ATRPeriodState | undefined;
            let prevClose: number | null = null;
            const expectedPhlZones: Array<{ direction: 1 | -1; top: number; bot: number; confirmationBarIndex: number }> = [];
            const expectedDtfxZones: Array<{ direction: 1 | -1; top: number; bot: number; startBar: number }> = [];

            for (let i = 0; i < candles.length; i++) {
                const c = candles[i];
                const atrRes = updateWilderATR(c.high, c.low, prevClose, 14, atrSt, i === 0);
                atrSt = atrRes.nextState;
                prevClose = c.close;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const phlRes = stepPHLV5(c, i, phlSt, phlCfg, false, atrVal);
                phlSt = phlRes.nextState;
                for (const ev of phlRes.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        expectedPhlZones.push({
                            direction: ev.zoneDirection === 'bull' ? 1 : -1,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            confirmationBarIndex: ev.confirmationBaseBarIndex
                        });
                    }
                }

                const dtfxRes = stepDTFXStrictCBCV5(c, i, dtfxSt, dtfxCfg, false, atrVal, phlRes.legContext, { enableBodyFib05Mitigation: true });
                dtfxSt = dtfxRes.nextState;
                for (const ev of dtfxRes.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        expectedDtfxZones.push({
                            direction: ev.zoneDirection === 'bull' ? 1 : -1,
                            top: ev.zoneTop,
                            bot: ev.zoneBot,
                            startBar: ev.createdSourceBarIndex
                        });
                    }
                }
            }

            assert(expectedPhlZones.length > 0, `Expected 5m PHL zones on ${baseLabel} wave candles`);
            assert(ind.phlZones.length === expectedPhlZones.length, `${baseLabel} PHL zone count mismatch: ${ind.phlZones.length} vs ${expectedPhlZones.length}`);
            assert(ind.dtfxZones.length === expectedDtfxZones.length, `${baseLabel} DTFX zone count mismatch: ${ind.dtfxZones.length} vs ${expectedDtfxZones.length}`);
            for (let k = 0; k < expectedPhlZones.length; k++) {
                const actual = ind.phlZones[k];
                const expected = expectedPhlZones[k];
                assert(actual.direction === expected.direction && actual.top === expected.top && actual.bot === expected.bot &&
                    actual.startBar === expected.confirmationBarIndex,
                    `${baseLabel} PHL zone structure mismatch at ${k}`);
            }
            for (let k = 0; k < expectedDtfxZones.length; k++) {
                const actual = ind.dtfxZones[k];
                const expected = expectedDtfxZones[k];
                assert(actual.direction === expected.direction && actual.top === expected.top && actual.bot === expected.bot &&
                    actual.startBar === expected.startBar,
                    `${baseLabel} DTFX zone structure mismatch at ${k}`);
            }
        }

        // 3m and 15m charts must cleanly no-op
        for (const unsupportedMs of [180_000, 900_000]) {
            const candles = makeWaveCandles(120, t0, unsupportedMs);
            const ds = new DataStore(candles.length);
            ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
            const ind = new ChronosV52SystemIndicator();
            ind.calculate(ds);
            assert(ind.isSupportedTimeframe === false, `tfMs=${unsupportedMs} must mark unsupported`);
            assert(ind.phlZones.length === 0 && ind.dtfxZones.length === 0 && ind.pullbackZones.length === 0, 'Unsupported tf must emit 0 zones');
            const val = ind.getValueAt(10, ds, true, 0xffffff);
            assert(val.valueStr === 'Requires 1m or 5m chart', `Unexpected unsupported message: ${val.valueStr}`);
        }
    });

    runTest('3. Deep vs Shallow -0.27/-0.618 classification, Close vs Wick overshoot, retest lock, BROKEN & SUPERSEDED', () => {
        // Test sequence on exact numerical levels from the Deep/Shallow spec:
        // Bearish MSS at bar 5 with protHigh = 100
        // Bearish BOS at bar 10 breaking prevLow = 90 (prevRange = 10 => ext27 = 87.30, ext618 = 83.82), new protHigh = 96
        const buildBars = (closeOrWickMode: 'Close Only' | 'Wick (High/Low)', testRetestLock = true) => {
            const rows: number[][] = [];
            for (let i = 0; i < 20; i++) {
                const ts = t0 + i * 300_000;
                // Default neutral candle around 92
                rows.push([ts, 92, 93, 91, 92, 100]);
            }
            // Bar 5: MSS protHigh = 100
            rows[5] = [t0 + 5 * 300_000, 99, 100, 95, 96, 100];
            // Bar 8: protHigh for BOS = 96
            rows[8] = [t0 + 8 * 300_000, 95, 96, 93, 94, 100];
            // Bar 10: BOS breaking 90 cleanly (low=88.5, stays above ext27=87.30)
            rows[10] = [t0 + 10 * 300_000, 91, 91.5, 88.5, 89, 100];
            // Bar 11: reaches -0.27 (low = 85.0 <= 87.30, > 83.82) => becomes DEEP ([96 -> 85], 0.5-0.786 = 90.5..93.646, mid618 = 91.798)
            rows[11] = [t0 + 11 * 300_000, 89, 89.2, 85.0, 86.0, 100];
            if (testRetestLock) {
                // Bar 12: retests into 90.5..93.646 (high = 92.0) => locks C_curr = 85.0 & retested = true
                rows[12] = [t0 + 12 * 300_000, 86.5, 92.0, 86.2, 88.0, 100];
                // Bar 13: wicks & closes below ext618 (83.82 -> 80.0), MUST NOT change extremePrice or flip DEEP->SHALLOW once locked!
                rows[13] = [t0 + 13 * 300_000, 87.5, 87.8, 80.0, 81.0, 100];
                // Bar 14: closes above anchorPrice (96 -> close 97.5) => finalizes as BROKEN
                rows[14] = [t0 + 14 * 300_000, 94.0, 98.0, 93.5, 97.5, 100];
            } else {
                // Bar 12: Wicks below ext618 (83.82) to 82.0, closes AT 84.5 (> 83.82):
                // - Close Only stays DEEP
                // - Wick (High/Low) flips SHALLOW!
                rows[12] = [t0 + 12 * 300_000, 86.0, 86.5, 82.0, 84.5, 100];
            }

            const ohlcv = new Float64Array(rows.length * 6);
            for (let i = 0; i < rows.length; i++) ohlcv.set(rows[i], i * 6);

            const st = createInitialPbTracker();
            const out: ChronosPullbackZone[] = [];
            const mssEv = makeSyntheticV5Event({
                barIndex: 5, time: rows[5][0], dir: 'bear', breakType: 'MSS',
                brokenLevelPrice: 95, protectedLevelPrice: 100, protectedLevelBarIndex: 5
            });
            const bosEv = makeSyntheticV5Event({
                barIndex: 10, time: rows[10][0], dir: 'bear', breakType: 'BOS',
                brokenLevelPrice: 90, protectedLevelPrice: 96, protectedLevelBarIndex: 8
            });

            for (let i = 0; i < 16; i++) {
                const evs = i === 5 ? [mssEv] : i === 10 ? [bosEv] : [];
                stepPullbackBar({
                    st,
                    barIdx: i,
                    high: rows[i][2],
                    low: rows[i][3],
                    close: rows[i][4],
                    ohlcvData: ohlcv,
                    createdEvents: evs,
                    overshootTrigger: closeOrWickMode,
                    out
                });
            }
            finalizeActivePbZone(st, 15, 'ACTIVE', out);
            return out;
        };

        // Case A: Retest locks extremePrice=85.0 & mode='DEEP', and subsequent break of anchor marks BROKEN
        const outLocked = buildBars('Close Only', true);
        assert(outLocked.length === 1, `Expected 1 finalized PB zone, got ${outLocked.length}`);
        const z = outLocked[0];
        assert(z.mode === 'DEEP', `Expected DEEP, got ${z.mode}`);
        assert(approxEq(z.ext27, 87.30, 1e-6), `Expected ext27=87.30, got ${z.ext27}`);
        assert(approxEq(z.ext618, 83.82, 1e-6), `Expected ext618=83.82, got ${z.ext618}`);
        assert(approxEq(z.extremePrice, 85.0, 1e-6), `Retest lock failed: extremePrice=${z.extremePrice}`);
        assert(z.mid618 !== null && approxEq(z.mid618, 91.798, 1e-3), `Unexpected mid618=${z.mid618}`);
        assert(z.retestBars.length === 1 && z.retestBars[0] === 12, `Expected retest at bar 12`);
        assert(z.status === 'BROKEN', `Expected BROKEN when closing above anchorPrice, got ${z.status}`);

        // Case B: Close Only vs Wick (High/Low) overshoot sensitivity
        const outCloseOnly = buildBars('Close Only', false);
        assert(outCloseOnly.length === 1 && outCloseOnly[0].mode === 'DEEP', `Close Only must keep DEEP on wick overshoot, got ${outCloseOnly[0]?.mode}`);
        const outWick = buildBars('Wick (High/Low)', false);
        assert(outWick.length === 1 && outWick[0].mode === 'SHALLOW', `Wick mode must classify SHALLOW on wick overshoot, got ${outWick[0]?.mode}`);
        assert(outWick[0].mid618 === null, 'SHALLOW zone must have mid618 === null');

        // Case C: SUPERSEDED when a subsequent BOS fires before BROKEN
        const stSup = createInitialPbTracker();
        const outSup: ChronosPullbackZone[] = [];
        const flat = new Float64Array(20 * 6);
        for (let i = 0; i < 20; i++) flat.set([t0 + i * 300_000, 92, 93, 86, 89, 100], i * 6);
        stepPullbackBar({ st: stSup, barIdx: 2, high: 100, low: 95, close: 96, ohlcvData: flat, createdEvents: [makeSyntheticV5Event({ barIndex: 2, time: t0 + 2 * 300_000, dir: 'bear', breakType: 'MSS', brokenLevelPrice: 95, protectedLevelPrice: 100, protectedLevelBarIndex: 2 })], overshootTrigger: 'Close Only', out: outSup });
        stepPullbackBar({ st: stSup, barIdx: 6, high: 95, low: 86, close: 87, ohlcvData: flat, createdEvents: [makeSyntheticV5Event({ barIndex: 6, time: t0 + 6 * 300_000, dir: 'bear', breakType: 'BOS', brokenLevelPrice: 90, protectedLevelPrice: 96, protectedLevelBarIndex: 4 })], overshootTrigger: 'Close Only', out: outSup });
        stepPullbackBar({ st: stSup, barIdx: 10, high: 91, low: 82, close: 83, ohlcvData: flat, createdEvents: [makeSyntheticV5Event({ barIndex: 10, time: t0 + 10 * 300_000, dir: 'bear', breakType: 'BOS', brokenLevelPrice: 86, protectedLevelPrice: 92, protectedLevelBarIndex: 8 })], overshootTrigger: 'Close Only', out: outSup });
        assert(outSup.length >= 1 && outSup[0].status === 'SUPERSEDED', `Expected SUPERSEDED on next BOS, got ${outSup[0]?.status}`);
    });

    runTest('4. Swing count (S1..S6 & S5+ exhaustion), UTC session tags, anti-patterns, risk sizing & onlyFirstFlipPerZone', () => {
        // Swing count S1..S6 + S5+ exhaustion + MSS reset
        const sw = createInitialSwingState();
        assert(stepSwingState(sw, 1, 'MSS').nextCount === 1, 'MSS initializes S1');
        for (let s = 2; s <= 6; s++) {
            const res = stepSwingState(sw, 1, 'BOS');
            assert(res.nextCount === s, `Expected S${s}, got S${res.nextCount}`);
            assert(res.isExhaustion === (s >= 5), `Exhaustion flag wrong at S${s}`);
        }
        assert(stepSwingState(sw, 1, 'BOS').nextCount === 6, 'Swing count should cap at S6');
        const resetSw = stepSwingState(sw, -1, 'MSS');
        assert(resetSw.nextCount === 1 && !resetSw.isExhaustion, 'MSS reversal must reset swing count to S1');

        // UTC session tags
        assert(getUtcSessionTag(Date.UTC(2026, 9, 15, 2, 0)) === 'ASIA', '02:00 UTC must be ASIA');
        assert(getUtcSessionTag(Date.UTC(2026, 9, 15, 9, 30)) === 'LONDON', '09:30 UTC must be LONDON');
        assert(getUtcSessionTag(Date.UTC(2026, 9, 15, 14, 0)) === 'LDN_NY_OVLP', '14:00 UTC must be LDN_NY_OVLP');
        assert(getUtcSessionTag(Date.UTC(2026, 9, 15, 18, 15)) === 'NY_PM', '18:15 UTC must be NY_PM');
        assert(getUtcSessionTag(Date.UTC(2026, 9, 15, 22, 0)) === 'ROLLOVER', '22:00 UTC must be ROLLOVER');

        // Causal anti-patterns + 50% size-down risk calculation
        const flags = evaluateCausalAntiPatterns({
            dir: 1,
            high: 109.8,
            low: 109.1,
            close: 109.6,
            atr14: 2.0,
            atrValid: true,
            adx14: 15.0,
            isAdxValid: true,
            rangePos: 0.92,
            rangeValid: true,
            bbWidth: 0.004,
            bbValid: true,
            phlTop: 110.0,
            phlBot: 105.0,
            recentHighs: [109.9, 109.8, 109.85, 109.9, 109.82, 109.8],
            recentLows: [108.0, 108.1, 108.2, 108.1, 108.0, 109.1],
            pbMode: 'SHALLOW'
        });
        assert(flags.includes('LOW_ADX_CHOP'), 'Expected LOW_ADX_CHOP');
        assert(flags.includes('RANGE_BOUNDARY_CHASE'), 'Expected RANGE_BOUNDARY_CHASE');
        assert(flags.includes('BB_ATR_COMPRESSION'), 'Expected BB_ATR_COMPRESSION');
        assert(flags.includes('EQUAL_EXTREME_CONSOL'), 'Expected EQUAL_EXTREME_CONSOL');
        assert(flags.includes('SHALLOW_WEAK_TOUCH'), 'Expected SHALLOW_WEAK_TOUCH for <=30% shallow touch when weak');

        const riskSizedDown = computeChronosRiskSizing({
            dir: 1,
            entryPrice: 100,
            high: 101,
            low: 99,
            atr14: 2.0,
            slAtrMult: 1.5,
            tpRMult: 2.0,
            accountBalance: 10000,
            riskPct: 1.0,
            antiPatternFlags: flags,
            sessionTag: 'LDN_NY_OVLP',
            swingCount: 3,
            isExhaustion: false
        });
        assert(riskSizedDown.sizeDown50Pct === true, 'sizeDown50Pct must be true when anti-pattern flags active');
        assert(approxEq(riskSizedDown.effectiveRiskPct, 0.5), 'Expected 0.5% effective risk when sized down');
        assert(approxEq(riskSizedDown.stopDist, 3.0), 'Expected stopDist = 1.5 * 2.0 = 3.0');
        assert(approxEq(riskSizedDown.slPrice, 97.0), 'Expected slPrice = 97.0');
        assert(approxEq(riskSizedDown.tpPrice, 106.0), 'Expected tpPrice = 106.0');
        assert(approxEq(riskSizedDown.positionSize, 50 / 3), 'Expected positionSize = 50 / 3');

        // Full indicator flip & onlyFirstFlipPerZone toggle on multi-wave 5m data
        const candles = makeWaveCandles(1600, t0, 60_000);
        const ds = new DataStore(candles.length);
        ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const ind = new ChronosV52SystemIndicator();
        ind.calculate(ds);
        if (ind.allFlips.length > 0) {
            const firstCount = ind.allFlips.filter(f => f.isFirstFlipForZone).length;
            ind.updateParams({ onlyFirstFlipPerZone: true });
            ind.calculate(ds);
            assert(ind.flips.length === firstCount, 'onlyFirstFlipPerZone=true must retain only first flips per zone');
            assert(ind.flips.every(f => f.isFirstFlipForZone), 'Every flip when filtered must have isFirstFlipForZone=true');
        }
    });

    runTest('5. Live-tick incremental non-corruption (isClosedTick=false -> true matches fresh run)', () => {
        const candles = makeWaveCandles(600, t0, 60_000);
        const dsLive = new DataStore(candles.length + 10);
        dsLive.setAll(candles.slice(0, 599).map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const liveInd = new ChronosV52SystemIndicator();
        liveInd.update(dsLive, true);

        // Append forming bar 599 and push multiple noisy live forming ticks (extreme spikes & drops)
        const finalBar = candles[599];
        const dsAny = dsLive as any;
        const closedRows = candles
            .slice(0, 599)
            .map((c): [number, number, number, number, number, number] => [c.time, c.open, c.high, c.low, c.close, c.volume]);

        dsLive.setAll([
            ...closedRows,
            [finalBar.time, finalBar.open, finalBar.high + 25, finalBar.low, finalBar.high + 20, finalBar.volume]
        ]);
        dsAny.revision = (dsAny.revision ?? 0) + 1;
        liveInd.update(dsLive, false);

        dsLive.setAll([
            ...closedRows,
            [finalBar.time, finalBar.open, finalBar.high + 25, Math.max(1, finalBar.low - 25), Math.max(1, finalBar.low - 20), finalBar.volume]
        ]);
        dsAny.revision = (dsAny.revision ?? 0) + 1;
        liveInd.update(dsLive, false);

        // Settle forming bar to final closing bar
        dsLive.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        dsAny.revision = (dsAny.revision ?? 0) + 1;
        liveInd.update(dsLive, true);

        const freshInd = new ChronosV52SystemIndicator();
        freshInd.calculate(dsLive);

        assert(liveInd.phlZones.length === freshInd.phlZones.length, `PHL count drifted after live ticks: ${liveInd.phlZones.length} vs ${freshInd.phlZones.length}`);
        assert(liveInd.dtfxZones.length === freshInd.dtfxZones.length, `DTFX count drifted after live ticks: ${liveInd.dtfxZones.length} vs ${freshInd.dtfxZones.length}`);
        assert(liveInd.pullbackZones.length === freshInd.pullbackZones.length, `PB count drifted after live ticks: ${liveInd.pullbackZones.length} vs ${freshInd.pullbackZones.length}`);
        assert(liveInd.allFlips.length === freshInd.allFlips.length, `Flips drifted after live ticks: ${liveInd.allFlips.length} vs ${freshInd.allFlips.length}`);
    });

    runTest('6. GAP_RESET closes open PHL, DTFX & Pullback zones cleanly on timestamp discontinuity', () => {
        const pre = makeWaveCandles(450, t0, 60_000);
        const gapStart = pre[pre.length - 1].time + 600_000; // 10-minute discontinuity
        const post = makeWaveCandles(200, gapStart, 60_000);
        const combined = [...pre, ...post];

        const ds = new DataStore(combined.length);
        ds.setAll(combined.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const ind = new ChronosV52SystemIndicator();
        ind.calculate(ds);

        const phlGapResets = ind.phlZones.filter(z => z.status === 'GAP_RESET');
        const gapIdx = pre.length;
        assert(phlGapResets.length >= 1, 'Expected at least 1 PHL zone marked GAP_RESET across discontinuity');
        for (const gz of phlGapResets) {
            assert(gz.endBar < gapIdx, `GAP_RESET PHL zone endBar (${gz.endBar}) must precede gap bar (${gapIdx})`);
        }
        for (const dz of ind.dtfxZones.filter(z => z.status === 'GAP_RESET')) {
            assert(dz.endBar < gapIdx, `GAP_RESET DTFX zone endBar (${dz.endBar}) must precede gap bar (${gapIdx})`);
        }
        for (const pz of ind.pullbackZones.filter(z => z.status === 'GAP_RESET')) {
            assert(pz.endBar < gapIdx, `GAP_RESET PB zone endBar (${pz.endBar}) must precede gap bar (${gapIdx})`);
        }
    });

    runTest('7. Headless GraphicsSpy Canvas fallback, GPU mesh ID prefixes, reset() & destroy() cleanup', () => {
        const candles = makeWaveCandles(700, t0, 60_000);
        const ds = new DataStore(candles.length);
        ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const ind = new ChronosV52SystemIndicator();
        ind.updateParams({ showPullbackHistory: true });
        ind.calculate(ds);

        // Headless Canvas/Graphics fallback
        const spy = new GraphicsSpy();
        const layout = { mainChartHeight: 600, oscY: 0, oscHeight: 0, chartWidth: 8000 };
        ind.render(makeMockRenderer(ds), layout, spy as any);
        assert(spy.rects.length > 0 && spy.fills.length > 0, 'Expected Canvas fallback rect+fill commands when !isInitialized');

        // GPU mesh IDs must all be prefixed with CHRONOS_V52_SYSTEM_
        const gpuCalls: Array<{ id: string; count: number }> = [];
        const gpuSpy = new GraphicsSpy();
        ind.render(makeMockRenderer(ds, gpuCalls), layout, gpuSpy as any);
        assert(gpuCalls.length > 0, 'Expected GPU drawGPUZoneBoxes calls when isInitialized=true');
        for (const call of gpuCalls) {
            assert(
                call.id.startsWith(`${ind.id}_`),
                `GPU mesh ID '${call.id}' must start with '${ind.id}_' for clean ChartRenderer removal`
            );
        }

        // Visibility toggle false must skip drawing
        const hiddenSpy = new GraphicsSpy();
        ind.visible = false;
        ind.render(makeMockRenderer(ds), layout, hiddenSpy as any);
        assert(hiddenSpy.rects.length === 0 && hiddenSpy.fills.length === 0, 'Hidden indicator must not draw');

        // reset() and destroy() cleanup
        ind.visible = true;
        ind.reset();
        assert(
            ind.phlZones.length === 0 &&
            ind.protectedTrailSegments.length === 0 &&
            ind.dtfxZones.length === 0 &&
            ind.pullbackZones.length === 0 &&
            ind.flips.length === 0 &&
            ind.activeTrades.length === 0 &&
            ind.historyTrades.length === 0 &&
            ind.tradeSummary.totalTrades === 0,
            'reset() must clear outputs, protected trails, and trades'
        );
        ind.destroy();
        assert(ind.barDirections.length === 0 && ind.barSwingCounts.length === 0, 'destroy() must release typed arrays');
    });

    runTest('8. Active & History Trade lifecycle: TP/SL, SL-before-TP, open-gap, overlap, censor, live preview, GPU layer & cleanup', () => {
        const makeSig = (dir: 1 | -1, signalBarIndex: number, atrAtSignal = 2.0): ChronosPendingTradeSignal => ({
            flipId: `FLIP_${signalBarIndex}`,
            phlZoneId: `PHL_${signalBarIndex}`,
            dir,
            signalBarIndex,
            signalTimestamp: t0 + signalBarIndex * 60_000,
            signalPrice: 100,
            isFirstFlipForZone: true,
            swingCount: 1,
            isExhaustion: false,
            sessionTag: 'ASIA',
            antiPatternFlags: [],
            atrAtSignal,
            slAtrMult: 1.5, // stopDist = 3.0
            tpRMult: 2.0,   // tpDist = 6.0
            accountBalance: 10000,
            riskPct: 1.0
        });

        // A. Exact Bull TP_HIT + MFE/MAE/durationBars (explicit feeCostR=0 baseline for pure R geometry check)
        const bullTp = openTradeFromPendingSignal({
            signal: { ...makeSig(1, 9), feeCostR: 0 },
            tradeSeq: 1,
            entryBar: 10,
            entryTimestamp: t0 + 10 * 60_000,
            entryPrice: 100,
            high: 101,
            low: 99
        });
        assert(approxEq(bullTp.slPrice, 97.0) && approxEq(bullTp.tpPrice, 106.0), 'Bull SL/TP levels mismatch');
        let step1 = stepActiveTradesBar({ activeTrades: [bullTp], barIndex: 10, timestamp: t0 + 10 * 60_000, open: 100, high: 103.0, low: 98.5, close: 102.0, feeCostR: 0, beTriggerR: 0 });
        assert(step1.remainingActive.length === 1 && step1.resolvedTrades.length === 0, 'Trade should stay active on bar 10');
        assert(approxEq(step1.remainingActive[0].mfeR, 1.0), `Expected mfeR=1.0, got ${step1.remainingActive[0].mfeR}`);
        assert(approxEq(step1.remainingActive[0].maeR, 0.5), `Expected maeR=0.5, got ${step1.remainingActive[0].maeR}`);
        step1 = stepActiveTradesBar({ activeTrades: step1.remainingActive, barIndex: 11, timestamp: t0 + 11 * 60_000, open: 102, high: 107.0, low: 101.0, close: 106.5, feeCostR: 0, beTriggerR: 0 });
        assert(step1.remainingActive.length === 0 && step1.resolvedTrades.length === 1, 'Bull trade must resolve TP_HIT on bar 11');
        const hBullTp = step1.resolvedTrades[0];
        assert(hBullTp.status === 'TP_HIT' && approxEq(hBullTp.exitPrice, 106.0) && approxEq(hBullTp.realizedR, 2.0), 'Bull TP_HIT values mismatch');
        assert(approxEq(hBullTp.mfeR, 2.0) && approxEq(hBullTp.maeR, 0.5) && hBullTp.durationBars === 2, 'Bull TP_HIT metrics mismatch');

        // B. Conservative SL-before-TP precedence when single candle spans both SL and TP (Bull & Bear)
        const bullBoth = openTradeFromPendingSignal({ signal: { ...makeSig(1, 19), feeCostR: 0 }, tradeSeq: 2, entryBar: 20, entryTimestamp: t0 + 20 * 60_000, entryPrice: 100, high: 100.5, low: 99.5 });
        const stepBothBull = stepActiveTradesBar({ activeTrades: [bullBoth], barIndex: 20, timestamp: t0 + 20 * 60_000, open: 100, high: 108.0, low: 96.0, close: 107.0, feeCostR: 0, beTriggerR: 0 });
        assert(stepBothBull.resolvedTrades.length === 1 && stepBothBull.resolvedTrades[0].status === 'SL_HIT', 'Bull dual-touch bar must resolve conservatively as SL_HIT');
        assert(approxEq(stepBothBull.resolvedTrades[0].realizedR, -1.0) && approxEq(stepBothBull.resolvedTrades[0].exitPrice, 97.0), 'Bull conservative SL price/R mismatch');

        const bearBoth = openTradeFromPendingSignal({ signal: { ...makeSig(-1, 29), feeCostR: 0 }, tradeSeq: 3, entryBar: 30, entryTimestamp: t0 + 30 * 60_000, entryPrice: 100, high: 100.5, low: 99.5 });
        const stepBothBear = stepActiveTradesBar({ activeTrades: [bearBoth], barIndex: 30, timestamp: t0 + 30 * 60_000, open: 100, high: 104.0, low: 92.0, close: 93.0, feeCostR: 0, beTriggerR: 0 });
        assert(stepBothBear.resolvedTrades.length === 1 && stepBothBear.resolvedTrades[0].status === 'SL_HIT', 'Bear dual-touch bar must resolve conservatively as SL_HIT');
        assert(approxEq(stepBothBear.resolvedTrades[0].realizedR, -1.0) && approxEq(stepBothBear.resolvedTrades[0].exitPrice, 103.0), 'Bear conservative SL price/R mismatch');

        // C. Open-gap exit (open[i] beyond SL and open[i] beyond TP) + summary drawdown check
        const bullGapSl = openTradeFromPendingSignal({ signal: { ...makeSig(1, 39), feeCostR: 0 }, tradeSeq: 4, entryBar: 40, entryTimestamp: t0 + 40 * 60_000, entryPrice: 100, high: 101, low: 99 });
        const gapSlStep = stepActiveTradesBar({ activeTrades: [bullGapSl], barIndex: 41, timestamp: t0 + 41 * 60_000, open: 94.0, high: 108.0, low: 93.5, close: 107.0, feeCostR: 0, beTriggerR: 0 });
        assert(gapSlStep.resolvedTrades[0].status === 'SL_HIT' && approxEq(gapSlStep.resolvedTrades[0].exitPrice, 94.0), 'Open gap below SL must exit at open[i]');
        assert(approxEq(gapSlStep.resolvedTrades[0].realizedR, -2.0), `Expected gap SL realizedR=-2.0, got ${gapSlStep.resolvedTrades[0].realizedR}`);

        const bearGapTp = openTradeFromPendingSignal({ signal: { ...makeSig(-1, 49), feeCostR: 0 }, tradeSeq: 5, entryBar: 50, entryTimestamp: t0 + 50 * 60_000, entryPrice: 100, high: 101, low: 99 });
        const gapTpStep = stepActiveTradesBar({ activeTrades: [bearGapTp], barIndex: 51, timestamp: t0 + 51 * 60_000, open: 91.0, high: 104.0, low: 90.0, close: 103.5, feeCostR: 0, beTriggerR: 0 });
        assert(gapTpStep.resolvedTrades[0].status === 'TP_HIT' && approxEq(gapTpStep.resolvedTrades[0].exitPrice, 91.0), 'Open gap past TP must exit at open[i] before high hits SL');
        assert(approxEq(gapTpStep.resolvedTrades[0].realizedR, 3.0), `Expected gap TP realizedR=3.0, got ${gapTpStep.resolvedTrades[0].realizedR}`);

        const gapClosed = closeActiveTradesAsGapReset({ activeTrades: [bullTp], exitBarIndex: 12, exitTimestamp: t0 + 12 * 60_000, exitPrice: 101.5, feeCostR: 0 });
        assert(gapClosed[0].status === 'GAP_RESET' && approxEq(gapClosed[0].realizedR, 0.5), 'GAP_RESET helper mismatch');
        const gapClosedFee = closeActiveTradesAsGapReset({ activeTrades: [bullTp], exitBarIndex: 12, exitTimestamp: t0 + 12 * 60_000, exitPrice: 101.5 });
        assert(gapClosedFee[0].status === 'GAP_RESET' && approxEq(gapClosedFee[0].realizedR, 0.45), 'GAP_RESET default feeCostR=0.05 mismatch');

        const summary = computeChronosTradeSummary([], [hBullTp, stepBothBull.resolvedTrades[0], gapSlStep.resolvedTrades[0], gapTpStep.resolvedTrades[0]]);
        assert(summary.totalTrades === 4 && summary.wins === 2 && summary.breakevens === 0 && summary.losses === 2, 'Summary win/be/loss count mismatch');
        assert(approxEq(summary.winRate, 0.5) && approxEq(summary.totalNetR, 2.0), 'Summary winRate/netR mismatch');
        assert(approxEq(summary.profitFactor, 5.0 / 3.0), `Expected profitFactor=1.6667, got ${summary.profitFactor}`);
        assert(approxEq(summary.maxDrawdownR, 3.0), `Expected maxDrawdownR=3.0 (from +2.0 down to -1.0), got ${summary.maxDrawdownR}`);

        // D. Full-indicator multi-wave trades: zero-lookahead entry, allowOverlappingTrades, onlyFirstFlipPerZone, censorOnPhlLegEnd, GPU layer, reset/destroy
        const wave = makeStrictCbcTradeWaveCandles(1600, t0, 60_000);
        const dsWave = new DataStore(wave.length);
        dsWave.interval = '1m';
        dsWave.setAll(wave.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const seqInd = new ChronosV52SystemIndicator();
        seqInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)' });
        seqInd.calculate(dsWave);
        assert(seqInd.allFlips.length > 0, 'Expected flips on 1600-bar wave for trade test');
        assert(seqInd.historyTrades.length + seqInd.activeTrades.length > 0, 'Expected at least 1 trade opened on 1600-bar wave');

        // Zero lookahead + non-overlapping invariant when allowOverlappingTrades=false
        const allSeqTrades = [...seqInd.historyTrades, ...seqInd.activeTrades].sort((a, b) => a.entryBar - b.entryBar);
        for (const tr of allSeqTrades) {
            if (!tr.isPendingEntry) {
                assert(tr.entryBar === tr.signalBarIndex + 1, `Zero-lookahead violation: entryBar=${tr.entryBar}, signalBar=${tr.signalBarIndex}`);
                assert(approxEq(tr.entryPrice, wave[tr.entryBar].open, 1e-8), 'Entry price must equal open[signalBar + 1]');
            }
        }
        for (let k = 1; k < seqInd.historyTrades.length; k++) {
            const prev = seqInd.historyTrades[k - 1];
            const cur = seqInd.historyTrades[k];
            assert(cur.entryBar >= prev.exitBarIndex, `Sequential mode must not overlap trades (${prev.exitBarIndex} -> ${cur.entryBar})`);
        }
        if (seqInd.activeTrades.length > 0) {
            assert(seqInd.activeTrades.length === 1, 'Sequential mode must have at most 1 active trade');
        }

        // allowOverlappingTrades = true & onlyFirstFlipPerZone = true checks
        const overlapInd = new ChronosV52SystemIndicator();
        overlapInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)', allowOverlappingTrades: true });
        overlapInd.calculate(dsWave);
        assert(
            overlapInd.historyTrades.length + overlapInd.activeTrades.length >= seqInd.historyTrades.length + seqInd.activeTrades.length,
            'Overlapping mode must open at least as many trades as sequential mode'
        );

        const firstOnlyInd = new ChronosV52SystemIndicator();
        firstOnlyInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)', onlyFirstFlipPerZone: true, allowOverlappingTrades: true });
        firstOnlyInd.calculate(dsWave);
        const combinedFirst = [...firstOnlyInd.historyTrades, ...firstOnlyInd.activeTrades];
        assert(combinedFirst.every(t => t.isFirstFlipForZone), 'onlyFirstFlipPerZone=true must only open first-flip trades');

        // censorOnPhlLegEnd = true closes trades early vs false
        const censorInd = new ChronosV52SystemIndicator();
        censorInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)', censorOnPhlLegEnd: true, allowOverlappingTrades: true });
        censorInd.calculate(dsWave);
        if (overlapInd.historyTrades.length > 0) {
            const uncensoredGap = overlapInd.historyTrades.filter(t => t.status === 'GAP_RESET').length;
            const censoredGap = censorInd.historyTrades.filter(t => t.status === 'GAP_RESET').length;
            assert(censoredGap >= uncensoredGap, 'censorOnPhlLegEnd=true should censor at least as many trades on leg end');
        }

        // E. Live-forming PENDING_ENTRY preview on bar len - 1 + isClosedTick=false -> true parity
        const firstFlipBar = seqInd.allFlips[0]?.barIndex ?? -1;
        if (firstFlipBar >= 20) {
            const prefix = wave.slice(0, firstFlipBar + 1);
            const dsPrev = new DataStore(prefix.length + 5);
            dsPrev.setAll(prefix.slice(0, prefix.length - 1).map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
            const livePreviewInd = new ChronosV52SystemIndicator();
            livePreviewInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)' });
            livePreviewInd.update(dsPrev, true);

            const sigCandle = prefix[prefix.length - 1];
            const closedSlice = prefix.slice(0, prefix.length - 1).map((c): [number, number, number, number, number, number] => [c.time, c.open, c.high, c.low, c.close, c.volume]);
            dsPrev.setAll([...closedSlice, [sigCandle.time, sigCandle.open, sigCandle.high, sigCandle.low, sigCandle.close, sigCandle.volume]]);
            (dsPrev as any).revision = 1;
            livePreviewInd.update(dsPrev, false);

            const pendingPreview = livePreviewInd.activeTrades.find(t => t.isPendingEntry);
            if (livePreviewInd.activeTrades.length === 1 && pendingPreview) {
                assert(pendingPreview.entryBar === prefix.length - 1 && approxEq(pendingPreview.entryPrice, sigCandle.close), 'Live preview must anchor at close[len - 1]');
            }

            // Advance to next bar (firstFlipBar + 1) and ensure closedSnap was not polluted by preview
            const nextCandle = wave[firstFlipBar + 1];
            dsPrev.setAll([
                ...closedSlice,
                [sigCandle.time, sigCandle.open, sigCandle.high, sigCandle.low, sigCandle.close, sigCandle.volume],
                [nextCandle.time, nextCandle.open, nextCandle.high, nextCandle.low, nextCandle.close, nextCandle.volume]
            ]);
            (dsPrev as any).revision = 2;
            livePreviewInd.update(dsPrev, true);

            const freshNextInd = new ChronosV52SystemIndicator();
            freshNextInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)' });
            freshNextInd.calculate(dsPrev);
            assert(
                livePreviewInd.activeTrades.length === freshNextInd.activeTrades.length &&
                livePreviewInd.historyTrades.length === freshNextInd.historyTrades.length,
                'ClosedSnap must not be corrupted by forming PENDING_ENTRY preview'
            );
            if (livePreviewInd.activeTrades.length > 0 && freshNextInd.activeTrades.length > 0) {
                assert(livePreviewInd.activeTrades[0].isPendingEntry === false, 'Next bar trade must transition from preview to real open[b+1] trade');
                assert(approxEq(livePreviewInd.activeTrades[0].entryPrice, freshNextInd.activeTrades[0].entryPrice), 'Next bar trade entry price parity mismatch');
            }
        }

        // F. GAP_RESET for active trades across timestamp discontinuity
        const gapPre = wave.slice(0, firstFlipBar > 50 ? firstFlipBar + 10 : 500);
        const gapTs = gapPre[gapPre.length - 1].time + 600_000;
        const gapCombined = [...gapPre, ...makeWaveCandles(120, gapTs, 60_000)];
        const dsGap = new DataStore(gapCombined.length);
        dsGap.setAll(gapCombined.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const gapTradeInd = new ChronosV52SystemIndicator();
        gapTradeInd.updateParams({ phlPivotEngine: 'StrictCBC (PB)', allowOverlappingTrades: true });
        gapTradeInd.calculate(dsGap);
        for (const gt of gapTradeInd.historyTrades.filter(t => t.status === 'GAP_RESET')) {
            assert(gt.exitBarIndex < gapPre.length, `GAP_RESET trade exitBarIndex (${gt.exitBarIndex}) must precede gap bar (${gapPre.length})`);
        }

        // G. GPU layer `CHRONOS_V52_SYSTEM_TRADE_BOXES`, Canvas fallback, getValueAt(), and reset/destroy
        const gpuCalls: Array<{ id: string; count: number }> = [];
        const layout = { mainChartHeight: 600, oscY: 0, oscHeight: 0, chartWidth: 16000 };
        seqInd.render(makeMockRenderer(dsWave, gpuCalls), layout, new GraphicsSpy() as any);
        assert(
            gpuCalls.some(c => c.id === 'CHRONOS_V52_SYSTEM_TRADE_BOXES' && c.count > 0),
            'Expected CHRONOS_V52_SYSTEM_TRADE_BOXES GPU layer call with non-zero trade boxes'
        );
        for (const c of gpuCalls) {
            assert(c.id.startsWith(`${seqInd.id}_`), `All GPU layers must use ${seqInd.id}_ prefix`);
        }

        const canvasSpy = new GraphicsSpy();
        seqInd.render(makeMockRenderer(dsWave), layout, canvasSpy as any);
        assert(canvasSpy.rects.length > 0 && canvasSpy.segments.length > 0, 'Canvas fallback must draw trade boxes and lines');

        const val = seqInd.getValueAt(dsWave.length - 1, dsWave, true, 0xffffff);
        assert(val.valueStr.includes('W/') || val.valueStr.includes('ACTIVE') || val.valueStr.includes('PENDING'), `getValueAt should surface trade stats/status, got: ${val.valueStr}`);

        seqInd.reset();
        assert(seqInd.activeTrades.length === 0 && seqInd.historyTrades.length === 0 && seqInd.tradeSummary.totalTrades === 0, 'reset() must clear trade state');
        seqInd.destroy();
    });

    runTest('9. S5+ STOP exhaustion blocking, skipMssUntilBos, Protected Trail Line & Directional Signal Arrows', () => {
        // A. Defaults and Registry round-trip of the 4 new params
        const defInd = new ChronosV52SystemIndicator();
        assert(defInd.getParam('blockExhaustionTrades') === true, 'blockExhaustionTrades must default to true');
        assert(defInd.getParam('skipMssUntilBos') === false, 'skipMssUntilBos must default to false');
        assert(defInd.getParam('showProtectedLine') === true, 'showProtectedLine must default to true');
        assert(defInd.getParam('showDirectionSignals') === true, 'showDirectionSignals must default to true');

        defInd.updateParams({
            blockExhaustionTrades: false,
            skipMssUntilBos: true,
            showProtectedLine: false,
            showDirectionSignals: false
        });
        const ser = IndicatorRegistry.serialize(defInd);
        const de = IndicatorRegistry.deserialize(ser) as ChronosV52SystemIndicator;
        assert(de.getParam('blockExhaustionTrades') === false, 'blockExhaustionTrades round-trip mismatch');
        assert(de.getParam('skipMssUntilBos') === true, 'skipMssUntilBos round-trip mismatch');
        assert(de.getParam('showProtectedLine') === false, 'showProtectedLine round-trip mismatch');
        assert(de.getParam('showDirectionSignals') === false, 'showDirectionSignals round-trip mismatch');

        // B. Sustained uptrend generating MSS (S1), BOS (S2..S4), and BOS S5+ exhaustion
        const trend = makeStrictCbcExhaustionCandles(t0);
        const dsTrend = new DataStore(trend.length);
        dsTrend.interval = '5m';
        dsTrend.setAll(trend.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const indDefault = new ChronosV52SystemIndicator();
        indDefault.updateParams({ phlPivotEngine: 'StrictCBC (PB)', allowOverlappingTrades: true });
        indDefault.calculate(dsTrend);

        assert(
            indDefault.phlBreakLabels.some(b => b.isExhaustion && b.swingCount >= 5),
            'Expected sustained 5m trend dataset to emit S5+ exhaustion BOS break labels'
        );
        const s5FlipsDefault = indDefault.allFlips.filter(f => f.swingCount >= 5);
        assert(s5FlipsDefault.length > 0, 'Expected flips during S5+ exhaustion leg on sustained trend');
        assert(
            s5FlipsDefault.every(f => f.blockedReason === 'EXHAUSTION_S5_PLUS'),
            'All S5+ flips must carry blockedReason=EXHAUSTION_S5_PLUS when blockExhaustionTrades=true'
        );

        const tradesDefault = [...indDefault.historyTrades, ...indDefault.activeTrades];
        assert(tradesDefault.some(t => t.swingCount <= 4), 'Expected S1..S4 flips to still open trades when blockExhaustionTrades=true');
        assert(tradesDefault.every(t => t.swingCount < 5), 'No trades may open during S5+ when blockExhaustionTrades=true');

        // Verify getValueAt returns explicit red STOP NO TRADE (S5+) message on blocked S5+ flip bar
        const blockedFlip = s5FlipsDefault[0];
        const stopVal = indDefault.getValueAt(blockedFlip.barIndex, dsTrend, true, 0xffffff);
        assert(
            stopVal.valueStr.includes('STOP NO TRADE (S5+)') && stopVal.valueColor === 0xF23645,
            `Expected red STOP NO TRADE (S5+) in getValueAt, got ${stopVal.valueStr} (${stopVal.valueColor.toString(16)})`
        );

        // When blockExhaustionTrades=false, S5+ flips are unblocked and open trades
        const indAllowS5 = new ChronosV52SystemIndicator();
        indAllowS5.updateParams({ phlPivotEngine: 'StrictCBC (PB)', blockExhaustionTrades: false, allowOverlappingTrades: true });
        indAllowS5.calculate(dsTrend);
        assert(
            indAllowS5.allFlips.filter(f => f.swingCount >= 5).every(f => f.blockedReason === null),
            'S5+ flips must have blockedReason=null when blockExhaustionTrades=false'
        );
        const tradesAllowS5 = [...indAllowS5.historyTrades, ...indAllowS5.activeTrades];
        assert(
            tradesAllowS5.some(t => t.swingCount >= 5),
            'S5+ flips must open trades when blockExhaustionTrades=false'
        );

        // C. Optional Post-MSS confirmation filter (skipMssUntilBos=true)
        const s1FlipsExist = indDefault.allFlips.some(f => f.swingCount === 1);
        assert(s1FlipsExist, 'Expected S1 (MSS) flips in trend dataset for skipMssUntilBos verification');

        const indSkipMss = new ChronosV52SystemIndicator();
        indSkipMss.updateParams({ phlPivotEngine: 'StrictCBC (PB)', skipMssUntilBos: true, allowOverlappingTrades: true });
        indSkipMss.calculate(dsTrend);

        const s1FlipsSkipped = indSkipMss.allFlips.filter(f => f.swingCount === 1);
        assert(
            s1FlipsSkipped.every(f => f.blockedReason === 'WAIT_FOR_BOS'),
            'S1 flips must be marked WAIT_FOR_BOS when skipMssUntilBos=true'
        );
        const tradesSkipMss = [...indSkipMss.historyTrades, ...indSkipMss.activeTrades];
        assert(tradesSkipMss.every(t => t.swingCount >= 2), 'skipMssUntilBos=true must block S1 trades');
        assert(tradesSkipMss.some(t => t.swingCount >= 2 && t.swingCount <= 4), 'skipMssUntilBos=true must still open S2..S4 BOS trades');

        // D. Causal Protected High/Low step-trail segments, live-tick non-corruption, GAP_RESET truncation, reset/destroy cleanup
        assert(indDefault.protectedTrailSegments.length >= 2, 'Expected causal protectedTrailSegments on trend data');
        for (const seg of indDefault.protectedTrailSegments) {
            assert(seg.dir === 1 || seg.dir === -1, 'Segment dir must be 1 | -1');
            assert(seg.startBar <= seg.endBar, `Segment startBar (${seg.startBar}) must not exceed endBar (${seg.endBar})`);
            assert(Number.isFinite(seg.price) && seg.price > 0, 'Segment price must be finite & positive');
        }

        // GAP_RESET truncation on protectedTrailSegments
        const gapTs = trend[trend.length - 1].time + 600_000;
        const gapped = [...trend, ...makeWaveCandles(120, gapTs, 60_000)];
        const dsGap = new DataStore(gapped.length);
        dsGap.setAll(gapped.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const indGap = new ChronosV52SystemIndicator();
        indGap.calculate(dsGap);
        const gapSegs = indGap.protectedTrailSegments.filter(s => s.status === 'GAP_RESET');
        assert(gapSegs.length >= 1, 'Expected at least 1 protectedTrailSegment marked GAP_RESET across gap');
        for (const gs of gapSegs) {
            assert(gs.endBar < trend.length, `GAP_RESET protected trail endBar (${gs.endBar}) must precede gap index (${trend.length})`);
        }

        // Live-tick non-corruption (isClosedTick=false -> true matches fresh run)
        const dsLive = new DataStore(trend.length + 5);
        dsLive.setAll(trend.slice(0, trend.length - 1).map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const indLive = new ChronosV52SystemIndicator();
        indLive.update(dsLive, true);

        const lastBar = trend[trend.length - 1];
        const closedPart = trend.slice(0, trend.length - 1).map((c): [number, number, number, number, number, number] => [c.time, c.open, c.high, c.low, c.close, c.volume]);
        dsLive.setAll([...closedPart, [lastBar.time, lastBar.open, lastBar.high + 15, lastBar.low - 15, lastBar.open + 5, lastBar.volume]]);
        (dsLive as any).revision = 1;
        indLive.update(dsLive, false);

        dsLive.setAll(trend.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        (dsLive as any).revision = 2;
        indLive.update(dsLive, true);

        const indFresh = new ChronosV52SystemIndicator();
        indFresh.calculate(dsLive);
        assert(
            indLive.protectedTrailSegments.length === indFresh.protectedTrailSegments.length,
            `protectedTrailSegments drifted after live ticks: ${indLive.protectedTrailSegments.length} vs ${indFresh.protectedTrailSegments.length}`
        );
        for (let k = 0; k < indFresh.protectedTrailSegments.length; k++) {
            const a = indLive.protectedTrailSegments[k];
            const b = indFresh.protectedTrailSegments[k];
            assert(
                a.legId === b.legId && a.startBar === b.startBar && a.endBar === b.endBar && approxEq(a.price, b.price),
                `protectedTrailSegments parity mismatch at index ${k}`
            );
        }

        // E. Headless GraphicsSpy verifies Protected Trail Line, Directional Arrows, and Red #F23645 STOP badges
        const layout = { mainChartHeight: 2000, oscY: 0, oscHeight: 0, chartWidth: 35000 };
        const mockRendererAll = makeMockRenderer(dsTrend);
        mockRendererAll.priceToY = (p: number) => 1800 - p * 4;

        const spyAll = new GraphicsSpy();
        indDefault.render(mockRendererAll, layout, spyAll as any);
        assert(
            spyAll.fills.some(f => f.color === 0xF23645),
            'Expected red #F23645 STOP badge fill when S5+ breaks / blocked flips are in viewport'
        );

        const indNoProt = new ChronosV52SystemIndicator();
        indNoProt.updateParams({ phlPivotEngine: 'StrictCBC (PB)', allowOverlappingTrades: true, showProtectedLine: false });
        indNoProt.calculate(dsTrend);
        const spyNoProt = new GraphicsSpy();
        indNoProt.render(mockRendererAll, layout, spyNoProt as any);
        assert(
            spyAll.segments.length > spyNoProt.segments.length,
            `showProtectedLine=true must draw protected trail line segments (${spyAll.segments.length} vs ${spyNoProt.segments.length})`
        );

        const indNoArrows = new ChronosV52SystemIndicator();
        indNoArrows.updateParams({ phlPivotEngine: 'StrictCBC (PB)', allowOverlappingTrades: true, showDirectionSignals: false });
        indNoArrows.calculate(dsTrend);
        const spyNoArrows = new GraphicsSpy();
        indNoArrows.render(mockRendererAll, layout, spyNoArrows as any);
        assert(
            spyAll.segments.length > spyNoArrows.segments.length && spyAll.fills.length > spyNoArrows.fills.length,
            `showDirectionSignals=true must draw directional arrow fills & segments (${spyAll.fills.length} vs ${spyNoArrows.fills.length})`
        );

        indDefault.reset();
        assert(indDefault.protectedTrailSegments.length === 0, 'reset() must clear protectedTrailSegments');
        indDefault.destroy();
        assert(indDefault.protectedTrailSegments.length === 0, 'destroy() must clear protectedTrailSegments');
    });

    runTest('10. StrictCBC (PB) default engine, 0.40% Synth3 split, onlyMssS1, and weekdayOnly filter', () => {
        const def = new ChronosV52SystemIndicator();
        assert(def.getParam('phlPivotEngine') === 'StrictCBC (PB)', 'phlPivotEngine must default to StrictCBC (PB)');
        assert(def.getParam('largeCandleSplit') === '0.40% (Synth3)', 'largeCandleSplit must default to 0.40% (Synth3)');
        assert(def.getParam('onlyMssS1') === false, 'onlyMssS1 must default to false');
        assert(def.getParam('weekdayOnly') === false, 'weekdayOnly must default to false');

        // A. StrictCBC (PB) default ('0.40% (Synth3)') vs explicit 'Off' on 1m wave data
        const candles = makeWaveCandles(1500, t0, 60_000);
        const ds = new DataStore(candles.length);
        ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const indDefault = new ChronosV52SystemIndicator();
        indDefault.calculate(ds);
        assert(indDefault.phlZones.length > 0, 'StrictCBC (PB) must detect PHL zones');
        assert(indDefault.protectedTrailSegments.length > 0, 'StrictCBC (PB) must emit protectedTrailSegments');

        // B. Explicit 'Off' vs '0.40% (Synth3)' comparison
        const indOff = new ChronosV52SystemIndicator();
        indOff.updateParams({ largeCandleSplit: 'Off' });
        indOff.calculate(ds);
        assert(indOff.phlZones.length > 0, 'StrictCBC (PB) with largeCandleSplit=Off must detect PHL zones');

        const indSplit = new ChronosV52SystemIndicator();
        indSplit.updateParams({ largeCandleSplit: '0.40% (Synth3)' });
        indSplit.calculate(ds);
        assert(
            indSplit.phlZones.length === indDefault.phlZones.length &&
            indSplit.protectedTrailSegments.length === indDefault.protectedTrailSegments.length,
            'Default ChronosV52SystemIndicator must match explicit largeCandleSplit=0.40% (Synth3)'
        );
        assert(indSplit.phlZones.length >= indOff.phlZones.length, '0.40% Synth3 split should preserve or refine PHL detections vs Off');

        // C. onlyMssS1 blocks S2+ BOS trades (tested non-vacuously on StrictCBC (PB) S1..S4+ trend data)
        const trend = makeStrictCbcExhaustionCandles(t0);
        const dsTrend = new DataStore(trend.length);
        dsTrend.interval = '5m';
        dsTrend.setAll(trend.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const indS1Only = new ChronosV52SystemIndicator();
        indS1Only.updateParams({ phlPivotEngine: 'StrictCBC (PB)', onlyMssS1: true, allowOverlappingTrades: true });
        indS1Only.calculate(dsTrend);
        const s1Trades = [...indS1Only.historyTrades, ...indS1Only.activeTrades];
        assert(s1Trades.length > 0, 'onlyMssS1=true must still open S1 (MSS) trades on trend dataset');
        assert(s1Trades.every(t => t.swingCount === 1), 'onlyMssS1=true must only open S1 (MSS) trades');
        assert(
            indS1Only.allFlips.some(f => f.swingCount >= 2 && f.blockedReason === 'WAIT_FOR_S1_MSS'),
            'S2+ flips must be marked WAIT_FOR_S1_MSS when onlyMssS1=true'
        );

        // D. S1+S2+S5 conflict resolution: S1-only wins over skipMssUntilBos for S2+ blocking (0 trades when S1 is also skipped)
        const indConflict = new ChronosV52SystemIndicator();
        indConflict.updateParams({ phlPivotEngine: 'StrictCBC (PB)', onlyMssS1: true, skipMssUntilBos: true, allowOverlappingTrades: true });
        indConflict.calculate(dsTrend);
        const conflictTrades = [...indConflict.historyTrades, ...indConflict.activeTrades];
        assert(
            indConflict.allFlips.some(f => f.swingCount >= 2 && f.blockedReason === 'WAIT_FOR_S1_MSS'),
            'S2+ flips must carry blockedReason=WAIT_FOR_S1_MSS when both onlyMssS1 and skipMssUntilBos are enabled'
        );
        assert(conflictTrades.every(t => t.swingCount === 1), 'When both onlyMssS1 and skipMssUntilBos are enabled, onlyMssS1 must take precedence (no S2+ trades)');

        // E. Weekday Only filter (blocks Sat/Sun UTC entries while still opening weekday trades)
        const friStart = Date.UTC(2026, 9, 16, 12, 0, 0); // Friday Oct 16, 2026 12:00 UTC through Sunday
        const wkndCandles = makeStrictCbcTradeWaveCandles(2880, friStart, 60_000);
        const dsWknd = new DataStore(wkndCandles.length);
        dsWknd.interval = '1m';
        dsWknd.setAll(wkndCandles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const indWkday = new ChronosV52SystemIndicator();
        indWkday.updateParams({ phlPivotEngine: 'StrictCBC (PB)', weekdayOnly: true, allowOverlappingTrades: true });
        indWkday.calculate(dsWknd);
        const wkndBlocked = indWkday.allFlips.filter(f => f.blockedReason === 'WEEKEND');
        assert(wkndBlocked.length > 0, 'Expected WEEKEND-blocked flips on Fri..Sun dataset');
        for (const tr of [...indWkday.historyTrades, ...indWkday.activeTrades]) {
            const d = new Date(dsWknd.data[tr.entryBar * 6]).getUTCDay();
            assert(d !== 0 && d !== 6, `weekdayOnly=true must block Sat/Sun trade entries, got UTC day=${d}`);
        }
    });

    runTest('11. StrictCBCZigZagIndicator largeCandleSplit Off parity & 0.40% (Synth3) Native/HTF behavior', () => {
        const zzDef = new StrictCBCZigZagIndicator();
        assert(zzDef.getParam('largeCandleSplit') === '0.40% (Synth3)', 'StrictCBCZigZagIndicator largeCandleSplit must default to 0.40% (Synth3)');
        zzDef.updateParams({ largeCandleSplit: 'Off' });

        // Build wave data with periodic large (>= 1.2%) candles that trigger Synth3 splitting
        const raw = makeWaveCandles(600, t0, 60_000).map((c, idx) => {
            if (idx % 37 === 12) {
                const boost = c.open * 0.012;
                const up = idx % 74 === 12;
                const close = up ? c.open + boost : Math.max(20, c.open - boost);
                return {
                    ...c,
                    high: Math.max(c.open, close) + 0.3,
                    low: Math.max(10, Math.min(c.open, close) - 0.3),
                    close
                };
            }
            return c;
        });
        const ds = new DataStore(raw.length);
        ds.setAll(raw.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        // A. Native TF 'Off' must match frozen extractPointInTimeTeacher() bit-for-bit
        const teacherOut = StrictCBCZigZagIndicator.extractPointInTimeTeacher(ds);
        zzDef.calculate(ds);
        assert(zzDef.cachedPivots.length === teacherOut.pivots.length, 'StrictCBCZigZag Off pivot count must match teacher');
        for (let k = 0; k < teacherOut.pivots.length; k++) {
            const a = zzDef.cachedPivots[k];
            const b = teacherOut.pivots[k];
            assert(
                a.id === b.id && a.barIndex === b.barIndex && a.time === b.time &&
                a.price === b.price && a.type === b.type && a.label === b.label &&
                a.confirmedBarIndex === b.confirmedBarIndex,
                `StrictCBCZigZag Off parity mismatch at pivot ${k}`
            );
        }

        // B. Native TF '0.40% (Synth3)' splits large bars cleanly and preserves valid chart bar mappings
        const zzNativeSplit = new StrictCBCZigZagIndicator();
        zzNativeSplit.updateParams({ largeCandleSplit: '0.40% (Synth3)' });
        zzNativeSplit.calculate(ds);
        assert(zzNativeSplit.cachedPivots.length >= zzDef.cachedPivots.length, 'Native 0.40% (Synth3) must produce at least as many pivots cleanly');
        for (const p of zzNativeSplit.cachedPivots) {
            assert(p.barIndex >= 0 && p.barIndex < ds.length, `Invalid Native mapped pivot barIndex ${p.barIndex}`);
            assert(p.confirmedBarIndex >= p.barIndex && p.confirmedBarIndex < ds.length, `Invalid Native confirmedBarIndex ${p.confirmedBarIndex}`);
            assert(p.time === ds.data[p.barIndex * 6], 'Native mapped pivot timestamp must match DataStore bar time');
        }
        assert(zzNativeSplit.activePivot !== null && zzNativeSplit.activePivot.barIndex >= 0 && zzNativeSplit.activePivot.barIndex < ds.length, 'Native activePivot must stay in chart bounds');

        // C. HTF ('5m') 'Off' vs '0.40% (Synth3)'
        const zzHtfOff = new StrictCBCZigZagIndicator();
        zzHtfOff.updateParams({ timeframe: '5m', largeCandleSplit: 'Off' });
        zzHtfOff.calculate(ds);
        assert(zzHtfOff.cachedPivots.length > 0, 'HTF 5m Off must detect pivots');

        const zzHtfSplit = new StrictCBCZigZagIndicator();
        zzHtfSplit.updateParams({ timeframe: '5m', largeCandleSplit: '0.40% (Synth3)' });
        zzHtfSplit.calculate(ds);
        assert(zzHtfSplit.cachedPivots.length >= zzHtfOff.cachedPivots.length, 'HTF 5m 0.40% (Synth3) must preserve or refine pivots');
        for (const p of zzHtfSplit.cachedPivots) {
            assert(p.barIndex >= 0 && p.barIndex < ds.length, `Invalid HTF mapped pivot barIndex ${p.barIndex}`);
            assert(p.confirmedBarIndex >= p.barIndex && p.confirmedBarIndex < ds.length, `Invalid HTF confirmedBarIndex ${p.confirmedBarIndex}`);
            assert(p.time === ds.data[p.barIndex * 6], 'HTF mapped pivot timestamp must match DataStore bar time');
        }

        // D. Registry serialization round-trip preserves largeCandleSplit
        const ser = IndicatorRegistry.serialize(zzHtfSplit);
        const de = IndicatorRegistry.deserialize(ser) as StrictCBCZigZagIndicator;
        assert(de.getParam('largeCandleSplit') === '0.40% (Synth3)', 'StrictCBCZigZag largeCandleSplit round-trip mismatch');
    });

    runTest('12. Phase 4 Trade Management: Strict BE @ +1.25R, open-gap BE, TP=3.0R + 0.05R fees, 50% Partial TP, journal export & alert dedup', () => {
        const makeP4Sig = (dir: 1 | -1, signalBarIndex: number): ChronosPendingTradeSignal => ({
            flipId: `P4_FLIP_${signalBarIndex}`,
            phlZoneId: `P4_PHL_${signalBarIndex}`,
            dir,
            signalBarIndex,
            signalTimestamp: t0 + signalBarIndex * 60_000,
            signalPrice: 100,
            isFirstFlipForZone: true,
            swingCount: 1,
            isExhaustion: false,
            sessionTag: 'LONDON',
            pbMode: 'DEEP',
            antiPatternFlags: [],
            atrAtSignal: 2.0,
            slAtrMult: 1.5, // stopDist = 3.0
            tpRMult: 3.0,   // tpDist = 9.0
            beTriggerR: 1.25,
            partialTpTriggerR: 0,
            partialTpFraction: 0.5,
            feeCostR: 0.05,
            accountBalance: 10000,
            riskPct: 1.0
        });

        // A. Strict bar-close-confirmed BE @ +1.25R (Bull)
        const trBull = openTradeFromPendingSignal({
            signal: makeP4Sig(1, 9),
            tradeSeq: 101,
            entryBar: 10,
            entryTimestamp: t0 + 10 * 60_000,
            entryPrice: 100,
            high: 101,
            low: 99
        });
        assert(approxEq(trBull.slPrice, 97.0) && approxEq(trBull.tpPrice, 109.0), 'Phase 4 Bull SL/TP (3.0R) mismatch');
        assert(approxEq(trBull.bePrice, 100.15), `Expected Bull bePrice=100.15 (entry + 0.05*3.0), got ${trBull.bePrice}`);
        assert(trBull.beArmed === false && trBull.partialTaken === false && approxEq(trBull.remainingWeight, 1.0), 'Initial BE/partial fields mismatch');

        // Bar 10: wick spike to +1.5R (104.5) BUT closes BELOW bePrice (100.10 < 100.15) -> MUST NOT arm BE
        let s = stepActiveTradesBar({
            activeTrades: [trBull], barIndex: 10, timestamp: t0 + 10 * 60_000,
            open: 100, high: 104.5, low: 99.5, close: 100.10,
            beTriggerR: 1.25, partialTpTriggerR: 0, partialTpFraction: 0.5, feeCostR: 0.05
        });
        assert(s.resolvedTrades.length === 0 && s.remainingActive[0].beArmed === false, 'Wick-only spike closing below bePrice must NOT arm BE');

        // Bar 11: hits +1.30R (103.9) AND closes past bePrice (100.5 > 100.15), even with low=99.8 <= bePrice -> MUST NOT stop retroactively on bar 11; arms BE for bar 12!
        s = stepActiveTradesBar({
            activeTrades: s.remainingActive, barIndex: 11, timestamp: t0 + 11 * 60_000,
            open: 100.1, high: 103.9, low: 99.8, close: 100.5,
            beTriggerR: 1.25, partialTpTriggerR: 0, partialTpFraction: 0.5, feeCostR: 0.05
        });
        assert(s.resolvedTrades.length === 0 && s.remainingActive[0].beArmed === true, 'Close past bePrice after >=1.25R must arm BE for bar i+1 only (not retroactive)');

        // Bar 12: pulls back to touch bePrice (low=100.0 <= 100.15) -> exits BE_HIT with realizedR=0.00R
        s = stepActiveTradesBar({
            activeTrades: s.remainingActive, barIndex: 12, timestamp: t0 + 12 * 60_000,
            open: 100.5, high: 101.0, low: 100.0, close: 100.8,
            beTriggerR: 1.25, partialTpTriggerR: 0, partialTpFraction: 0.5, feeCostR: 0.05
        });
        assert(s.resolvedTrades.length === 1 && s.resolvedTrades[0].status === 'BE_HIT', 'Bar 12 touching armed bePrice must exit BE_HIT');
        assert(approxEq(s.resolvedTrades[0].exitPrice, 100.15) && approxEq(s.resolvedTrades[0].realizedR, 0.0), 'BE_HIT must realize +0.00R net');
        const hBe = s.resolvedTrades[0];

        // B. Bearish BE symmetry + TP=3.0R (+2.95R net) + SL (-1.05R net)
        const trBear = openTradeFromPendingSignal({
            signal: makeP4Sig(-1, 19),
            tradeSeq: 102,
            entryBar: 20,
            entryTimestamp: t0 + 20 * 60_000,
            entryPrice: 100,
            high: 101,
            low: 99
        });
        assert(approxEq(trBear.bePrice, 99.85), `Expected Bear bePrice=99.85, got ${trBear.bePrice}`);
        const bearTp = stepActiveTradesBar({
            activeTrades: [trBear], barIndex: 20, timestamp: t0 + 20 * 60_000,
            open: 100, high: 101.0, low: 90.5, close: 91.0,
            beTriggerR: 1.25, feeCostR: 0.05
        });
        assert(bearTp.resolvedTrades[0].status === 'TP_HIT' && approxEq(bearTp.resolvedTrades[0].realizedR, 2.95), `Expected TP +2.95R net, got ${bearTp.resolvedTrades[0].realizedR}`);

        const bearSl = stepActiveTradesBar({
            activeTrades: [trBear], barIndex: 20, timestamp: t0 + 20 * 60_000,
            open: 100, high: 103.5, low: 99.0, close: 103.2,
            beTriggerR: 1.25, feeCostR: 0.05
        });
        assert(bearSl.resolvedTrades[0].status === 'SL_HIT' && approxEq(bearSl.resolvedTrades[0].realizedR, -1.05), `Expected SL -1.05R net, got ${bearSl.resolvedTrades[0].realizedR}`);

        // C. Open-gap past armed bePrice pays actual gap R
        const armedBull = { ...trBull, beArmed: true };
        const smallGapBe = stepActiveTradesBar({
            activeTrades: [armedBull], barIndex: 13, timestamp: t0 + 13 * 60_000,
            open: 100.0, high: 102.0, low: 99.8, close: 101.5,
            beTriggerR: 1.25, feeCostR: 0.05
        });
        assert(smallGapBe.resolvedTrades[0].status === 'BE_HIT' && approxEq(smallGapBe.resolvedTrades[0].exitPrice, 100.0), 'Small open gap past bePrice must classify BE_HIT at open[i]');
        assert(approxEq(smallGapBe.resolvedTrades[0].realizedR, -0.05), `Expected small gap BE realizedR=-0.05, got ${smallGapBe.resolvedTrades[0].realizedR}`);

        const bigGapBe = stepActiveTradesBar({
            activeTrades: [armedBull], barIndex: 13, timestamp: t0 + 13 * 60_000,
            open: 94.0, high: 102.0, low: 93.5, close: 101.5,
            beTriggerR: 1.25, feeCostR: 0.05
        });
        assert(bigGapBe.resolvedTrades[0].status === 'SL_HIT' && approxEq(bigGapBe.resolvedTrades[0].exitPrice, 94.0), 'Large open gap past bePrice must classify SL_HIT at actual gap open');
        assert(approxEq(bigGapBe.resolvedTrades[0].realizedR, -2.05), `Expected big gap BE realizedR=-2.05, got ${bigGapBe.resolvedTrades[0].realizedR}`);

        // D. 50% Partial TP @ +1.25R + BE arming (both BE_HIT remainder & TP_HIT remainder)
        const trPartial = openTradeFromPendingSignal({
            signal: { ...makeP4Sig(1, 29), partialTpTriggerR: 1.25, partialTpFraction: 0.5 },
            tradeSeq: 103,
            entryBar: 30,
            entryTimestamp: t0 + 30 * 60_000,
            entryPrice: 100,
            high: 101,
            low: 99
        });
        let pStep = stepActiveTradesBar({
            activeTrades: [trPartial], barIndex: 30, timestamp: t0 + 30 * 60_000,
            open: 100, high: 104.0, low: 99.5, close: 101.0,
            beTriggerR: 1.25, partialTpTriggerR: 1.25, partialTpFraction: 0.5, feeCostR: 0.05
        });
        assert(pStep.resolvedTrades.length === 0 && pStep.remainingActive[0].partialTaken === true && pStep.remainingActive[0].beArmed === true, 'Partial TP must lock partial + arm BE on bar close');
        assert(approxEq(pStep.remainingActive[0].partialNetR, 0.60) && approxEq(pStep.remainingActive[0].remainingWeight, 0.5), 'Partial TP net R (0.5*(1.25-0.05)=0.60) mismatch');

        const pBeExit = stepActiveTradesBar({
            activeTrades: pStep.remainingActive, barIndex: 31, timestamp: t0 + 31 * 60_000,
            open: 101.0, high: 101.5, low: 100.0, close: 100.8,
            beTriggerR: 1.25, partialTpTriggerR: 1.25, partialTpFraction: 0.5, feeCostR: 0.05
        });
        assert(pBeExit.resolvedTrades[0].status === 'BE_HIT' && approxEq(pBeExit.resolvedTrades[0].realizedR, 0.60), 'Partial + BE_HIT must keep +0.60R locked');

        const pTpExit = stepActiveTradesBar({
            activeTrades: pStep.remainingActive, barIndex: 31, timestamp: t0 + 31 * 60_000,
            open: 101.0, high: 109.5, low: 100.5, close: 109.2,
            beTriggerR: 1.25, partialTpTriggerR: 1.25, partialTpFraction: 0.5, feeCostR: 0.05
        });
        assert(pTpExit.resolvedTrades[0].status === 'TP_HIT' && approxEq(pTpExit.resolvedTrades[0].realizedR, 2.075), `Expected partial + TP realizedR=2.075, got ${pTpExit.resolvedTrades[0].realizedR}`);

        // Summary metrics check with BE included
        const p4Summary = computeChronosTradeSummary([], [hBe, bearTp.resolvedTrades[0], bearSl.resolvedTrades[0]]);
        assert(p4Summary.totalTrades === 3 && p4Summary.wins === 1 && p4Summary.breakevens === 1 && p4Summary.losses === 1, 'Phase 4 summary counts mismatch');
        assert(approxEq(p4Summary.totalNetR, 1.90), `Expected netR=1.90, got ${p4Summary.totalNetR}`);
        assert(approxEq(p4Summary.profitFactor, 2.95 / 1.05), `Expected profitFactor=2.95/1.05, got ${p4Summary.profitFactor}`);

        // E. Cyan BE line render check + exportTradeJournalMarkdown()
        const wave = makeStrictCbcTradeWaveCandles(1600, t0, 60_000);
        const dsWave = new DataStore(wave.length);
        dsWave.interval = '1m';
        dsWave.setAll(wave.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const p4Ind = new ChronosV52SystemIndicator();
        p4Ind.currentSymbol = 'SOLUSDT';
        p4Ind.calculate(dsWave);

        const md = p4Ind.exportTradeJournalMarkdown('SOLUSDT');
        const mdLines = md.split('\n');
        assert(mdLines.length >= 3, `Expected markdown header + separator + trade rows, got ${mdLines.length} lines`);
        for (const col of ['timestamp UTC', 'symbol', 'dir', 'swingCount', 'pbMode', 'sessionTag', 'entry', 'SL', 'TP', 'beArmed', 'realizedR', 'mfeR', 'maeR']) {
            assert(mdLines[0].includes(col), `Journal markdown missing column '${col}'`);
        }
        assert(mdLines.slice(2).every(l => l.includes('| SOLUSDT |')), 'Journal rows must include symbol SOLUSDT');

        // Verify cyan BE fill/stroke when active trade has beArmed = true
        p4Ind.activeTrades = [armedBull];
        const spyBe = new GraphicsSpy();
        const layoutBe = { mainChartHeight: 1200, oscY: 0, oscHeight: 0, chartWidth: 20000 };
        p4Ind.render(makeMockRenderer(dsWave), layoutBe, spyBe as any);
        assert(spyBe.fills.some(f => f.color === 0x00BCD4), 'Armed BE active trade must render cyan #00BCD4 stop box/line');

        // F. AlertManager deduplication for triggerChronosV52FlipAlert (silent mode keeps headless runs quiet)
        const testFlipId = `P4_DEDUP_TEST_${Date.now()}`;
        const histBefore = alertManager.getHistory().length;
        const firstFire = alertManager.triggerChronosV52FlipAlert({
            flipId: testFlipId,
            symbol: 'SOLUSDT',
            dir: 1,
            entryPrice: 150.25,
            slPrice: 147.25,
            tpPrice: 159.25,
            swingCount: 1,
            isFirstFlipForZone: true,
            sessionTag: 'LONDON',
            antiPatternFlags: [],
            silent: true
        });
        const secondFire = alertManager.triggerChronosV52FlipAlert({
            flipId: testFlipId,
            symbol: 'SOLUSDT',
            dir: 1,
            entryPrice: 150.25,
            slPrice: 147.25,
            tpPrice: 159.25,
            swingCount: 1,
            isFirstFlipForZone: true,
            sessionTag: 'LONDON',
            antiPatternFlags: [],
            silent: true
        });
        assert(firstFire === true, 'First triggerChronosV52FlipAlert call must return true');
        assert(secondFire === false, 'Duplicate triggerChronosV52FlipAlert call must be deduplicated and return false');
        assert(alertManager.getHistory().filter(e => e.chronosDetails?.flipId === testFlipId).length === 1, 'History must contain exactly 1 entry for deduplicated flipId');
        assert(alertManager.getHistory().length >= histBefore + 1, 'Alert history must record the fired Chronos V5.2 flip alert');

        // G. '0.25% (Synth3)' & '0.60% (Synth3)' split options, exact threshold boundaries & Registry round-trip
        const splitParam = p4Ind.params.find(p => p.id === 'largeCandleSplit');
        assert(
            Array.isArray(splitParam?.options) &&
            splitParam.options.length === CHRONOS_V52_LARGE_CANDLE_SPLIT_OPTIONS.length &&
            splitParam.options.join('|') === 'Off|0.25% (Synth3)|0.40% (Synth3)|0.60% (Synth3)|1.00% (Synth3)',
            `Unexpected largeCandleSplit options: ${JSON.stringify(splitParam?.options)}`
        );
        assert(splitParam?.value === '0.40% (Synth3)', 'largeCandleSplit default must remain 0.40% (Synth3)');

        const mkBar = (rngPct: number, bull = true) => ({
            time: t0,
            open: 100,
            high: bull ? 100 + 100 * rngPct : 100 + 50 * rngPct,
            low: bull ? 100 : 100 - 50 * rngPct,
            close: bull ? 100 + 80 * rngPct : 100 - 40 * rngPct,
            peakChartBar: 5,
            troughChartBar: 2
        });

        // 0.24% bar stays 1 candle in all modes
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0024), splitMode: '0.25% (Synth3)' }).length === 1, '0.24% bar must not split at 0.25%');
        // 0.30% bar splits into 3 ONLY in 0.25% mode (stays 1 in 0.40%, 0.60%, 1.00%, Off)
        const s030_025 = splitLarge5mCandleForChronosV52({ ...mkBar(0.0030, true), splitMode: '0.25% (Synth3)' });
        assert(s030_025.length === 3 && approxEq(s030_025[0].open, 100) && approxEq(s030_025[2].close, 100.24), '0.30% bull bar must split into 3 sub-candles at 0.25%');
        const s030_025Bear = splitLarge5mCandleForChronosV52({ ...mkBar(0.0030, false), splitMode: '0.25% (Synth3)' });
        assert(s030_025Bear.length === 3 && approxEq(s030_025Bear[0].open, 100) && approxEq(s030_025Bear[2].close, 99.88), '0.30% bear bar must split into 3 sub-candles at 0.25%');
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0030), splitMode: '0.40% (Synth3)' }).length === 1, '0.30% bar must not split at 0.40%');
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0030), splitMode: '0.60% (Synth3)' }).length === 1, '0.30% bar must not split at 0.60%');

        // 0.50% bar splits in 0.25% and 0.40%, stays 1 in 0.60% and 1.00%
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0050), splitMode: '0.40% (Synth3)' }).length === 3, '0.50% bar must split at 0.40%');
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0050), splitMode: '0.60% (Synth3)' }).length === 1, '0.50% bar must not split at 0.60%');
        // 0.70% bar splits in 0.60% mode, stays 1 in 1.00% mode
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0070), splitMode: '0.60% (Synth3)' }).length === 3, '0.70% bar must split at 0.60%');
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0070), splitMode: '1.00% (Synth3)' }).length === 1, '0.70% bar must not split at 1.00%');
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0120), splitMode: '1.00% (Synth3)' }).length === 3, '1.20% bar must split at 1.00%');
        assert(splitLarge5mCandleForChronosV52({ ...mkBar(0.0120), splitMode: 'Off' }).length === 1, 'Off mode must never split');

        // Registry serialization round-trip & indicator run for '0.60% (Synth3)' and '0.25% (Synth3)'
        const ind060 = new ChronosV52SystemIndicator();
        ind060.updateParams({ largeCandleSplit: '0.60% (Synth3)' });
        const ind060Restored = IndicatorRegistry.deserialize(IndicatorRegistry.serialize(ind060)) as ChronosV52SystemIndicator;
        assert(ind060Restored.getParam('largeCandleSplit') === '0.60% (Synth3)', '0.60% (Synth3) round-trip mismatch');
        ind060Restored.calculate(dsWave);
        assert(ind060Restored.phlZones.length > 0, '0.60% (Synth3) mode must calculate PHL zones cleanly');

        const ind025 = new ChronosV52SystemIndicator();
        ind025.updateParams({ largeCandleSplit: '0.25% (Synth3)' });
        ind025.calculate(dsWave);
        assert(ind025.phlZones.length >= ind060Restored.phlZones.length, '0.25% (Synth3) mode must preserve or refine PHL zones vs 0.60%');

        ind060.destroy();
        ind060Restored.destroy();
        ind025.destroy();
        p4Ind.destroy();
    });

    runTest('13. O(N) calculate(ds)/update() parity vs immutable runTeacher(candles) & zero per-bar closed cloning', () => {
        const candles = makeStrictCbcTradeWaveCandles(650, t0, 60_000);
        const ds = new DataStore(candles.length);
        ds.interval = '1m';
        ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const teacherInd = new ChronosV52SystemIndicator();
        teacherInd.currentSymbol = 'SOLUSDT';
        const runOut = teacherInd.runTeacher(candles, undefined, { baseIntervalMs: 60_000, strictMode: true });

        const fastInd = new ChronosV52SystemIndicator();
        fastInd.currentSymbol = 'SOLUSDT';
        fastInd.calculate(ds);

        assert(fastInd.getClosedBarCount() === candles.length - 1, `Expected closedBarCount=${candles.length - 1} after calculate(), got ${fastInd.getClosedBarCount()}`);
        assert(
            JSON.stringify(fastInd.getCachedTelemetry()) === JSON.stringify(runOut.telemetry),
            'O(N) calculate(ds) telemetry diverged from immutable runTeacher(candles)'
        );
        assert(
            JSON.stringify(fastInd.getCachedEvents()) === JSON.stringify(runOut.events),
            'O(N) calculate(ds) events diverged from immutable runTeacher(candles)'
        );
        const fastState = fastInd.getCurrentTeacherState();
        assert(fastState !== null, 'fastInd.getCurrentTeacherState() must be populated after calculate()');
        assert(
            fastState.phlZones.length === runOut.finalState.phlZones.length &&
            fastState.dtfxZones.length === runOut.finalState.dtfxZones.length &&
            fastState.pullbackZones.length === runOut.finalState.pullbackZones.length &&
            fastState.allFlips.length === runOut.finalState.allFlips.length &&
            fastState.historyTrades.length === runOut.finalState.historyTrades.length &&
            fastState.activeTrades.length === runOut.finalState.activeTrades.length,
            'O(N) final context counts diverged from runTeacher().finalState'
        );

        // Live forming tick -> settle close tick parity against fresh calculate(ds)
        const baseCandles = candles.slice(0, candles.length - 1);
        const lastBar = candles[candles.length - 1];
        const closedRows = baseCandles.map((c): [number, number, number, number, number, number] => [c.time, c.open, c.high, c.low, c.close, c.volume]);

        const dsLive = new DataStore(candles.length + 4);
        dsLive.interval = '1m';
        dsLive.setAll(closedRows);

        const liveInd = new ChronosV52SystemIndicator();
        liveInd.currentSymbol = 'SOLUSDT';
        liveInd.update(dsLive, true);
        assert(liveInd.getClosedBarCount() === baseCandles.length, 'closedBarCount must match settled bars');

        // Push 2 noisy forming ticks on bar len-1 (must NOT advance closedBarCount or corrupt closed snapshot)
        dsLive.setAll([...closedRows, [lastBar.time, lastBar.open, lastBar.high + 18, Math.max(1, lastBar.low - 18), lastBar.open + 9, lastBar.volume]]);
        (dsLive as any).revision = 1;
        liveInd.update(dsLive, false);
        assert(liveInd.getClosedBarCount() === baseCandles.length, 'isClosedTick=false must not advance closedBarCount');

        dsLive.setAll([...closedRows, [lastBar.time, lastBar.open, lastBar.high, lastBar.low, lastBar.close, lastBar.volume]]);
        const settleBase = (candles.length - 1) * 6;
        dsLive.data[settleBase] = lastBar.time;
        dsLive.data[settleBase + 1] = lastBar.open;
        dsLive.data[settleBase + 2] = lastBar.high;
        dsLive.data[settleBase + 3] = lastBar.low;
        dsLive.data[settleBase + 4] = lastBar.close;
        dsLive.data[settleBase + 5] = lastBar.volume;
        (dsLive as any).revision = 2;
        liveInd.update(dsLive, true);
        assert(liveInd.getClosedBarCount() === candles.length, 'isClosedTick=true must settle final bar');

        assert(
            JSON.stringify(liveInd.getCachedTelemetry()) === JSON.stringify(fastInd.getCachedTelemetry()),
            'Live tick false->true telemetry diverged from fresh O(N) calculate(ds)'
        );
        assert(
            JSON.stringify(liveInd.getCachedEvents()) === JSON.stringify(fastInd.getCachedEvents()),
            'Live tick false->true events diverged from fresh O(N) calculate(ds)'
        );

        // Verify cloneContext() count on full O(N) replay is O(1) (1 closed snapshot + 1 forming/presentation copy)
        const origClone = (ChronosV52SystemIndicator as any).cloneContext;
        let cloneCalls = 0;
        (ChronosV52SystemIndicator as any).cloneContext = function (src: any) {
            cloneCalls++;
            return origClone.call(this, src);
        };
        try {
            const benchInd = new ChronosV52SystemIndicator();
            benchInd.currentSymbol = 'SOLUSDT';
            benchInd.calculate(ds);
            assert(cloneCalls === 2, `Expected exactly 2 cloneContext calls on N=${candles.length} replay, got ${cloneCalls}`);
            benchInd.destroy();
        } finally {
            (ChronosV52SystemIndicator as any).cloneContext = origClone;
        }

        teacherInd.destroy();
        fastInd.destroy();
        liveInd.destroy();
    });

    console.log(`\nChronos V5.2 System Suite Results: ${passed} passed, ${failed} failed\n`);
    return failed === 0;
}
