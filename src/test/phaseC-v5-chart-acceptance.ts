import { DataStore } from '../data/DataStore';
import { IndicatorRegistry } from '../indicators/IndicatorRegistry';
import { DTFXStrictCBCIndicator } from '../indicators/plugins/DTFXStrictCBCIndicator';
import { ProtectedHighsLowsIndicator } from '../indicators/plugins/ProtectedHighsLowsIndicator';
import type { ML1Candle, ATRPeriodState } from '../indicators/mlr1/ML1FeatureTypes';
import { updateWilderATR } from '../indicators/mlr1/volatility/ATR';
import { stepStrictCBCWithReset } from '../indicators/mlr1/teachers/StrategyEventTypes';
import type { StrictCBCState, StrictZigZagPivot } from '../indicators/plugins/StrictCBCZigZagIndicator';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5
} from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';
import {
    createDefaultPHLV4Config,
    createDefaultV5PHLMultiConfigs,
    createInitialV5PHLState,
    stepPHLV5
} from '../indicators/mlr1/teachers/ProtectedHighsLowsTeacher';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseCV5ChartFailed] ${msg}`);
}

function makeWaveCandles(count: number, startTime: number, dt = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let p = 100;
    for (let i = 0; i < count; i++) {
        const leg = Math.floor(i / 180) % 2 === 0 ? 1 : -1;
        const swing = (i % 60) < 35 ? leg : -0.65 * leg;
        const micro = (i % 5 === 0) ? -0.4 * swing : 0.65 * swing;
        const open = p;
        const close = Math.max(20, open + micro);
        out.push({
            time: startTime + i * dt,
            open,
            high: Math.max(open, close) + 0.5,
            low: Math.min(open, close) - 0.5,
            close,
            volume: 100 + (i % 7) * 15,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

function makeLegWaveCandles(count: number, startTime: number, dt = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let p = 150;
    for (let i = 0; i < count; i++) {
        const macro = Math.floor(i / 600) % 2 === 0 ? 1 : -1;
        const med = (i % 200) < 120 ? macro : -0.8 * macro;
        const micro = (i % 25) < 15 ? med : -0.6 * med;
        const open = p;
        const stepSize = 0.35 + (i % 5) * 0.08;
        const close = Math.max(30, open + micro * stepSize);
        out.push({
            time: startTime + i * dt,
            open,
            high: Math.max(open, close) + 0.4,
            low: Math.min(open, close) - 0.4,
            close,
            volume: 100 + (i % 7) * 15,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

class GraphicsSpy {
    public rects: Array<{ x: number; y: number; w: number; h: number }> = [];
    public fills: Array<{ color: number; alpha: number }> = [];
    public strokes: Array<{ color: number; width: number; alpha: number }> = [];
    public circles: Array<{ x: number; y: number; r: number }> = [];
    public segments: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    private curX = 0;
    private curY = 0;

    public beginPath() { return this; }
    public closePath() { return this; }
    public rect(x: number, y: number, w: number, h: number) { this.rects.push({ x, y, w, h }); return this; }
    public circle(x: number, y: number, r: number) { this.circles.push({ x, y, r }); return this; }
    public moveTo(x: number, y: number) { this.curX = x; this.curY = y; return this; }
    public lineTo(x: number, y: number) { this.segments.push({ x1: this.curX, y1: this.curY, x2: x, y2: y }); this.curX = x; this.curY = y; return this; }
    public fill(opts: { color: number; alpha: number }) { this.fills.push(opts); return this; }
    public stroke(opts: { color: number; width: number; alpha: number }) { this.strokes.push(opts); return this; }
}

function makeMockRenderer(ds: DataStore) {
    return {
        dataStore: ds,
        candleSpacing: 10,
        zoom: 1,
        cameraX: 0,
        isInitialized: false,
        getCandleCenterX: (idx: number) => idx * 10 + 5,
        priceToY: (p: number) => 1000 - p * 5
    } as any;
}

export function runPhaseCV5ChartAcceptanceTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Starting Phase C (V5 Chart Toggles & Parity) Suite');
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
    const dt = 60_000;
    const candles = makeWaveCandles(1500, t0, dt);
    const ds = new DataStore(candles.length);
    ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

    runTest('1. Settings defaults, registry round-trip, zoneDispNum=0, filter/fallback & independent render-command checks', () => {
        const dtfx = new DTFXStrictCBCIndicator();
        assert(dtfx.getParam('v5ExtendUntilBroken') === true && dtfx.getParam('v5ShowBreakMarkers') === true &&
            dtfx.getParam('v5ShowRetestDots') === false &&
            dtfx.getParam('v5PhlBoundingTf') === 'Matched' &&
            dtfx.getParam('v5PhlLegHistoryMode') === 'All Legs' &&
            dtfx.getParam('v5PhlPivotStrength') === 8, 'Unexpected DTFX default toggles');
        dtfx.updateParams({
            v5ExtendUntilBroken: false, v5ShowBreakMarkers: false, v5ShowRetestDots: true,
            v5PhlBoundingTf: '5m', v5PhlLegHistoryMode: 'Current + Prev Leg', v5PhlPivotStrength: 5
        });
        const dtfxRestored = IndicatorRegistry.deserialize(IndicatorRegistry.serialize(dtfx)) as DTFXStrictCBCIndicator;
        assert(dtfxRestored.getParam('v5ExtendUntilBroken') === false && dtfxRestored.getParam('v5ShowBreakMarkers') === false &&
            dtfxRestored.getParam('v5ShowRetestDots') === true &&
            dtfxRestored.getParam('v5PhlBoundingTf') === '5m' &&
            dtfxRestored.getParam('v5PhlLegHistoryMode') === 'Current + Prev Leg' &&
            dtfxRestored.getParam('v5PhlPivotStrength') === 5, 'DTFX toggle round-trip mismatch');

        // C2: zoneDispNum=0 with dispAll=false must return []
        const zeroInd = new DTFXStrictCBCIndicator();
        zeroInd.updateParams({ timeframe: 'Current', dispAll: false, zoneDispNum: 0, v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off' });
        zeroInd.calculate(ds);
        assert(zeroInd.cachedZones.length === 0, `zoneDispNum=0 must return 0 zones, got ${zeroInd.cachedZones.length}`);

        // zoneDispNum=2, zoneFilter='Bullish Only', Custom HTF fallback
        const twoBull = new DTFXStrictCBCIndicator();
        twoBull.updateParams({ timeframe: 'Current', dispAll: false, zoneDispNum: 2, zoneFilter: 'Bullish Only', v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off' });
        twoBull.calculate(ds);
        assert(twoBull.cachedZones.length === 2 && twoBull.cachedZones.every(z => z.direction === 1), 'Bullish Only + zoneDispNum=2 failed');

        const customHtf = new DTFXStrictCBCIndicator();
        customHtf.updateParams({ timeframe: 'Custom HTF', customTfMins: 10, dispAll: true, v5ExtendUntilBroken: true });
        customHtf.calculate(ds);
        assert(customHtf.cachedZones.length > 0 && customHtf.cachedZones.some(z => z.isBroken), 'Custom HTF fallback failed');

        // PHL defaults & round-trip
        const phl = new ProtectedHighsLowsIndicator();
        assert(phl.getParam('showEntryZones') === true && phl.getParam('showEntryZoneHistory') === true &&
            phl.getParam('showZoneRetests') === true && phl.getParam('entryZoneAlpha') === 0.14,
            'Unexpected PHL default toggles');
        phl.updateParams({ showEntryZones: false, showEntryZoneHistory: false, showZoneRetests: false, entryZoneAlpha: 0.25 });
        const phlRestored = IndicatorRegistry.deserialize(IndicatorRegistry.serialize(phl)) as ProtectedHighsLowsIndicator;
        assert(phlRestored.getParam('showEntryZones') === false && phlRestored.getParam('showEntryZoneHistory') === false &&
            phlRestored.getParam('showZoneRetests') === false && phlRestored.getParam('entryZoneAlpha') === 0.25,
            'PHL toggle round-trip mismatch');

        // C9: Isolated render-command comparisons
        const mockR = makeMockRenderer(ds);
        const layout = { chartWidth: 30_000, mainChartHeight: 1200 } as any;
        const dtfxRender = new DTFXStrictCBCIndicator();
        dtfxRender.updateParams({ timeframe: 'Current', dispAll: true, zoneAlpha: 0.2, v5ExtendUntilBroken: true, v5ShowBreakMarkers: false, v5ShowRetestDots: false, v5PhlBoundingTf: 'Off' });
        dtfxRender.calculate(ds);

        const gBase = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gBase as any);

        dtfxRender.updateParams({ v5ShowBreakMarkers: true, v5ShowRetestDots: false });
        const gBreaksOnly = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gBreaksOnly as any);
        assert(gBreaksOnly.segments.length > gBase.segments.length && gBreaksOnly.circles.length === gBase.circles.length,
            'v5ShowBreakMarkers toggle failed independently');

        dtfxRender.updateParams({ v5ShowBreakMarkers: false, v5ShowRetestDots: true });
        const gRetestsOnly = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gRetestsOnly as any);
        assert(gRetestsOnly.circles.length > gBase.circles.length && gRetestsOnly.segments.length === gBase.segments.length,
            'v5ShowRetestDots toggle failed independently');

        dtfxRender.updateParams({ v5ExtendUntilBroken: false, v5ShowBreakMarkers: true, v5ShowRetestDots: true });
        const gV4 = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gV4 as any);
        assert(gV4.fills.every(f => f.alpha === 0.2 || f.alpha === 1.0), 'V4 mode must not render dimmed broken boxes');

        // Verify v5ShowBreakMarkers: true draws 0 break X strokes on LEG_ENDED-only zones (while still dimming fills)
        const legWave = makeLegWaveCandles(2400, t0, dt);
        const legDs = new DataStore(legWave.length);
        legDs.setAll(legWave.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const mockLegR = makeMockRenderer(legDs);
        const legLayout = { chartWidth: 30_000, mainChartHeight: 1200 } as any;

        const dtfxLegOff = new DTFXStrictCBCIndicator();
        dtfxLegOff.updateParams({
            timeframe: '5m', dispAll: true, zoneAlpha: 0.2,
            v5ExtendUntilBroken: true, v5ShowBreakMarkers: false, v5ShowRetestDots: false,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5PhlPivotStrength: 8
        });
        dtfxLegOff.calculate(legDs);
        dtfxLegOff.cachedZones = dtfxLegOff.cachedZones.filter(z => z.isLegEnded === true && !z.isBroken);
        assert(dtfxLegOff.cachedZones.length > 0, 'Expected LEG_ENDED non-broken zones for break-marker check');
        const gLegOff = new GraphicsSpy();
        dtfxLegOff.render(mockLegR, legLayout, gLegOff as any);

        const dtfxLegOn = new DTFXStrictCBCIndicator();
        dtfxLegOn.updateParams({
            timeframe: '5m', dispAll: true, zoneAlpha: 0.2,
            v5ExtendUntilBroken: true, v5ShowBreakMarkers: true, v5ShowRetestDots: false,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5PhlPivotStrength: 8
        });
        dtfxLegOn.calculate(legDs);
        dtfxLegOn.cachedZones = dtfxLegOn.cachedZones.filter(z => z.isLegEnded === true && !z.isBroken);
        const gLegOn = new GraphicsSpy();
        dtfxLegOn.render(mockLegR, legLayout, gLegOn as any);
        assert(gLegOn.segments.length === gLegOff.segments.length &&
            gLegOn.fills.some(f => Math.abs(f.alpha - 0.2 * 0.45) < 1e-6),
            'v5ShowBreakMarkers: true must draw 0 break X strokes on LEG_ENDED-only zones while dimming fill');

        // PHL render toggles & opacity clamp
        const phlRender = new ProtectedHighsLowsIndicator();
        phlRender.currentSymbol = 'SOLUSDT';
        phlRender.updateParams({ showPhl: false, trailPhl: false, showTargets: false, showEntryZones: true, showEntryZoneHistory: true, showZoneRetests: true, entryZoneAlpha: 0.99 });
        phlRender.calculate(ds);
        const gPhlFull = new GraphicsSpy();
        phlRender.render(mockR, layout, gPhlFull as any);
        assert(gPhlFull.rects.length === phlRender.entryZones.length, 'PHL rect count mismatch');
        assert(gPhlFull.fills.some(f => Math.abs(f.alpha - 0.6) < 1e-9), 'entryZoneAlpha must clamp max at 0.6');

        phlRender.updateParams({ showEntryZoneHistory: false, showZoneRetests: false, entryZoneAlpha: 0.001 });
        const gPhlActiveOnly = new GraphicsSpy();
        phlRender.render(mockR, layout, gPhlActiveOnly as any);
        assert(gPhlActiveOnly.rects.length === phlRender.entryZones.filter(z => z.status === 'ACTIVE').length,
            'showEntryZoneHistory=false must render ACTIVE zones only');
        assert(gPhlActiveOnly.fills.some(f => Math.abs(f.alpha - 0.02) < 1e-9), 'entryZoneAlpha must clamp min at 0.02');

        phlRender.updateParams({ showEntryZones: false });
        const gPhlOff = new GraphicsSpy();
        phlRender.render(mockR, layout, gPhlOff as any);
        assert(gPhlOff.rects.length === 0, 'showEntryZones=false must render 0 entry zone rects');
    });

    runTest('2. DTFX independent V4 reference parity + gapped/corrupt/dup/backward 1m/3m/5m V5 parity', () => {
        // C10: Derive independent V4 reference directly from canonical stepStrictCBCWithReset
        const refBars: Array<[number, number, number, number]> = [
            [100, 102, 99, 101], [101, 105, 100, 104], [104, 105, 102, 103], [103, 104, 98, 99],
            [99, 106, 98.5, 105.5], [105.5, 108, 105.2, 107.5], [107.5, 108, 103.5, 104.0],
            [104.0, 105, 103.0, 103.2], [103.2, 104, 96.5, 97.0]
        ];
        let sCbc: StrictCBCState | null = null;
        let prevPiv: StrictZigZagPivot | null = null;
        let dir: 1 | -1 | 0 = 0, tDir: 1 | -1 | 0 = 0;
        let t: { price: number; bar: number } | null = null, b: { price: number; bar: number } | null = null;
        let bosUpChk = false, bosDownChk = false, prevC = refBars[0][3];
        const expectedV4: Array<{ dir: 1 | -1; left: number; right: number; top: number; bot: number; fib50: number }> = [];

        for (let i = 0; i < refBars.length; i++) {
            const [o, h, l, c] = refBars[i];
            const res = stepStrictCBCWithReset({ time: t0 + i * dt, open: o, high: h, low: l, close: c }, i, sCbc, prevPiv, false);
            sCbc = res.nextState;
            if (res.confirmedPivot) {
                prevPiv = res.confirmedPivot;
                if (res.confirmedPivot.type === 'high') { t = { price: res.confirmedPivot.price, bar: res.confirmedPivot.barIndex }; bosUpChk = true; dir = -1; }
                else { b = { price: res.confirmedPivot.price, bar: res.confirmedPivot.barIndex }; bosDownChk = true; dir = 1; }
            }
            if (i > 0) {
                const up = t !== null && prevC <= t.price && c > t.price;
                const dn = b !== null && prevC >= b.price && c < b.price;
                const chUp = up && tDir <= 0, chDn = dn && tDir >= 0;
                if (chUp) tDir = 1;
                if (chDn) tDir = -1;
                if ((chUp || (up && bosUpChk && tDir >= 0)) && t) {
                    bosUpChk = false;
                    const bot = dir === -1 ? sCbc.phaseLow : (b ? b.price : sCbc.phaseLow);
                    expectedV4.push({ dir: 1, left: t.bar, right: i, top: t.price, bot, fib50: bot + (t.price - bot) * 0.5 });
                }
                if ((chDn || (dn && bosDownChk && tDir <= 0)) && b) {
                    bosDownChk = false;
                    const top = dir === 1 ? sCbc.phaseHigh : (t ? t.price : sCbc.phaseHigh);
                    expectedV4.push({ dir: -1, left: b.bar, right: i, top, bot: b.price, fib50: top + (b.price - top) * 0.5 });
                }
            }
            prevC = c;
        }
        const refDs = new DataStore(refBars.length);
        refDs.setAll(refBars.map(([o, h, l, c], idx) => [t0 + idx * dt, o, h, l, c, 100]));
        const v4Ind = new DTFXStrictCBCIndicator();
        v4Ind.updateParams({ timeframe: 'Current', dispAll: true, noOverlap: true, v5ExtendUntilBroken: false });
        v4Ind.calculate(refDs);
        assert(v4Ind.cachedZones.length === expectedV4.length && expectedV4.length === 2, 'V4 reference zone count mismatch');
        for (let k = 0; k < expectedV4.length; k++) {
            const cz = v4Ind.cachedZones[k], ez = expectedV4[k];
            assert(cz.direction === ez.dir && cz.leftBar === ez.left && cz.rightBar === ez.right &&
                cz.top === ez.top && cz.bottom === ez.bot && Math.abs(cz.fibs[2].price - ez.fib50) < 1e-12 &&
                cz.isBroken === undefined, `Independent V4 parity mismatch at ${k}`);
        }
        assert(v4Ind.cachedZones[0].fibEndBar === 4 && v4Ind.cachedZones[1].fibStartBar === 4, 'noOverlap boundary mismatch');

        // C3 + C11: Mixed stream with gap (350), duplicate (520), backward (620), corrupt OHLCV (720) & post-reset zones
        const mixedCandles: ML1Candle[] = [];
        for (let i = 0; i < candles.length; i++) {
            if (i === 350) continue;
            const c = candles[i];
            if (i === 520) mixedCandles.push({ ...c, time: mixedCandles[mixedCandles.length - 1].time });
            else if (i === 620) mixedCandles.push({ ...c, time: mixedCandles[mixedCandles.length - 1].time - dt });
            else if (i === 720) mixedCandles.push({ ...c, high: c.low - 1 });
            else mixedCandles.push(c);
        }
        const mixedDs = new DataStore(mixedCandles.length);
        mixedDs.setAll(mixedCandles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        for (const tf of ['1m', '3m', '5m'] as const) {
            const ind = new DTFXStrictCBCIndicator();
            ind.updateParams({ timeframe: tf === '1m' ? 'Current' : tf, dispAll: true, v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off' });
            ind.calculate(mixedDs);

            const cfg = createDefaultV5DTFXStrictCBCMultiConfigs('CHART', '1m', dt, [tf])[0];
            let st = createInitialV5DTFXStrictCBCState();
            let v5Idx = 0;
            let prevTime = -1;
            const barMap = new Map<number, number>();
            const activeMap = new Map<string, any>();
            const teacherZones: any[] = [];
            let sawGapReset = false;

            for (let i = 0; i < mixedCandles.length; i++) {
                const c = mixedCandles[i];
                const valid = Number.isSafeInteger(c.time) && c.time > 0 && c.time % 60_000 === 0 &&
                    c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0 && c.volume >= 0 &&
                    c.high >= c.low && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close);

                if (!valid || (prevTime !== -1 && c.time <= prevTime)) {
                    for (const tz of activeMap.values()) tz.endBar = Math.max(tz.leftBar, i - 1);
                    activeMap.clear();
                    st = createInitialV5DTFXStrictCBCState();
                    v5Idx = 0;
                    barMap.clear();
                    continue;
                }

                const isDisc = prevTime !== -1 && c.time !== prevTime + 60_000;
                prevTime = c.time;
                barMap.set(v5Idx, i);

                const res = stepDTFXStrictCBCV5(c, v5Idx, st, cfg, isDisc, null);
                st = res.nextState;
                v5Idx++;

                for (const ev of res.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        const tz = { dir: ev.zoneDirection === 'bull' ? 1 : -1, top: ev.zoneTop, bot: ev.zoneBot, leftBar: barMap.get(ev.createdSourceBarIndex) ?? i, createdBar: i, endBar: i, isBroken: false, retests: [] as number[] };
                        activeMap.set(ev.zoneId, tz);
                        teacherZones.push(tz);
                    } else if (ev.eventType === 'RETESTED') {
                        activeMap.get(ev.zoneId)!.retests.push(i);
                    } else if (ev.eventType === 'BROKEN') {
                        const tz = activeMap.get(ev.zoneId)!;
                        tz.isBroken = true;
                        tz.endBar = i;
                        activeMap.delete(ev.zoneId);
                    } else if (ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                        if (ev.eventType === 'GAP_RESET') sawGapReset = true;
                        const tz = activeMap.get(ev.zoneId)!;
                        tz.endBar = Math.max(tz.leftBar, i - 1);
                        activeMap.delete(ev.zoneId);
                    }
                }
            }
            for (const tz of activeMap.values()) tz.endBar = mixedCandles.length - 1;

            assert(sawGapReset, `${tf} DTFX fixture must trigger GAP_RESET`);
            assert(teacherZones.some(tz => tz.createdBar > 720 && tz.retests.length > 0), `${tf} DTFX post-reset zone+retest expected`);
            assert(ind.cachedZones.length === teacherZones.length, `${tf} DTFX mixed count mismatch`);
            for (let k = 0; k < teacherZones.length; k++) {
                const cz = ind.cachedZones[k], tz = teacherZones[k];
                assert(cz.direction === tz.dir && cz.top === tz.top && cz.bottom === tz.bot &&
                    cz.leftBar === tz.leftBar && cz.createdBar === tz.createdBar &&
                    cz.rightBar === tz.endBar && Boolean(cz.isBroken) === tz.isBroken &&
                    JSON.stringify(cz.retestBars ?? []) === JSON.stringify(tz.retests),
                    `${tf} DTFX chart-vs-teacher mismatch at zone ${k}`);
            }
        }
    });

    runTest('3. PHL config equivalence, exact ATR parity, gap/dup/backward/corrupt-OHLCV resets & post-reset retest mapping', () => {
        for (const tf of ['1m', '3m', '5m'] as const) {
            const cChart = createDefaultPHLV4Config('SOLUSDT', '1m', 60_000, tf, { pivotStrength: 8, useValidPullbacks: true, extraValidPullbacks: false });
            const cTeacher = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', 60_000, [tf])[0];
            assert(JSON.stringify(cChart) === JSON.stringify(cTeacher), `${tf} PHL config mismatch`);
        }

        const offInd = new ProtectedHighsLowsIndicator();
        offInd.updateParams({ timeframe: '5m', showEntryZones: false });
        offInd.calculate(ds);
        assert(offInd.entryZones.length === 0 && offInd.cachedEvents.length > 0, 'PHL toggle off failed');

        const mixedCandles: ML1Candle[] = [];
        for (let i = 0; i < candles.length; i++) {
            if (i === 350) continue;
            const c = candles[i];
            if (i === 520) mixedCandles.push({ ...c, time: mixedCandles[mixedCandles.length - 1].time });
            else if (i === 620) mixedCandles.push({ ...c, time: mixedCandles[mixedCandles.length - 1].time - dt });
            else if (i === 720) mixedCandles.push({ ...c, high: c.low - 1 });
            else mixedCandles.push(c);
        }
        const mixedDs = new DataStore(mixedCandles.length);
        mixedDs.setAll(mixedCandles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        for (const tf of ['1m', '3m', '5m'] as const) {
            const ind = new ProtectedHighsLowsIndicator();
            ind.currentSymbol = 'SOLUSDT';
            ind.updateParams({ timeframe: tf === '1m' ? 'Current' : tf, pivotStrength: 8, showEntryZones: true });
            ind.calculate(mixedDs);

            const cfg = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, [tf])[0];
            let st = createInitialV5PHLState();
            let v5Idx = 0;
            let atrState: ATRPeriodState | undefined;
            let prevClose: number | null = null;
            let prevTime = -1;
            const active = new Map<string, any>();
            const expected: any[] = [];

            for (let i = 0; i < mixedCandles.length; i++) {
                const c = mixedCandles[i];
                const valid = Number.isSafeInteger(c.time) && c.time > 0 && c.time % 60_000 === 0 &&
                    c.open > 0 && c.high > 0 && c.low > 0 && c.close > 0 && c.volume >= 0 &&
                    c.high >= c.low && c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close);

                if (!valid || (prevTime !== -1 && c.time <= prevTime)) {
                    for (const ez of active.values()) {
                        ez.status = 'GAP_RESET';
                        ez.endBar = Math.max(ez.startBar, i - 1);
                    }
                    active.clear();
                    st = createInitialV5PHLState();
                    v5Idx = 0;
                    atrState = undefined;
                    prevClose = null;
                    continue;
                }

                const isDisc = prevTime !== -1 && c.time !== prevTime + 60_000;
                const atrRes = updateWilderATR(c.high, c.low, prevClose, 14, atrState, isDisc || v5Idx === 0);
                atrState = atrRes.nextState;
                prevClose = c.close;
                prevTime = c.time;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const res = stepPHLV5(c, v5Idx, st, cfg, isDisc, atrVal);
                st = res.nextState;
                v5Idx++;

                for (const ev of res.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        const ez = { zoneId: ev.zoneId, dir: ev.zoneDirection === 'bull' ? 1 : -1, top: ev.zoneTop, bot: ev.zoneBot, startBar: i, endBar: i, status: 'ACTIVE', retests: [] as number[] };
                        active.set(ev.zoneId, ez);
                        expected.push(ez);
                    } else if (ev.eventType === 'RETESTED') {
                        active.get(ev.zoneId)!.retests.push(i);
                    } else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED' || ev.eventType === 'GAP_RESET') {
                        const ez = active.get(ev.zoneId)!;
                        ez.status = ev.eventType;
                        ez.endBar = i;
                        active.delete(ev.zoneId);
                    }
                }
            }
            for (const ez of active.values()) ez.endBar = mixedCandles.length - 1;

            assert(ind.entryZones.length === expected.length && expected.length > 0, `${tf} PHL mixed/gap count mismatch`);
            assert(expected.some(ez => ez.startBar > 720 && ez.retests.length > 0),
                `${tf} fixture must produce post-reset PHL zone + retest verifying chart index mapping`);
            for (let k = 0; k < expected.length; k++) {
                const cz = ind.entryZones[k], tz = expected[k];
                assert(cz.zoneId === tz.zoneId && cz.direction === tz.dir && cz.top === tz.top && cz.bot === tz.bot &&
                    cz.startBar === tz.startBar && cz.endBar === tz.endBar && cz.status === tz.status &&
                    JSON.stringify(cz.retestBars) === JSON.stringify(tz.retests),
                    `${tf} PHL chart-vs-teacher mismatch at zone ${k}`);
                for (const rb of cz.retestBars) {
                    assert(rb > cz.startBar && rb <= cz.endBar, `${tf} retest bar mapped outside zone span`);
                }
            }
        }
    });

    runTest('4. Step 4: PHL-leg-bounded DTFX chart parity (Matched 1m/3m/5m, 5m->1m override, i-1 clip, LEG_ENDED != BROKEN & Current+Prev filter)', () => {
        const legCandles = makeLegWaveCandles(2400, t0, dt);
        const legDs = new DataStore(legCandles.length);
        legDs.setAll(legCandles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        for (const [chartOpt, dtfxTf, phlTf] of [
            ['Matched', '1m', '1m'],
            ['Matched', '3m', '3m'],
            ['Matched', '5m', '5m'],
            ['5m', '1m', '5m']
        ] as const) {
            const ind = new DTFXStrictCBCIndicator();
            ind.updateParams({
                timeframe: dtfxTf === '1m' ? 'Current' : dtfxTf,
                dispAll: true,
                v5ExtendUntilBroken: true,
                v5PhlBoundingTf: chartOpt,
                v5PhlLegHistoryMode: 'All Legs',
                v5PhlPivotStrength: 8
            });
            ind.calculate(legDs);

            const phlCfg = createDefaultV5PHLMultiConfigs('CHART', '1m', dt, [phlTf])[0];
            const dtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs('CHART', '1m', dt, [dtfxTf])[0];
            let pSt = createInitialV5PHLState();
            let dSt = createInitialV5DTFXStrictCBCState();
            let atrSt: ATRPeriodState | undefined;
            let prevC: number | null = null;
            const active = new Map<string, any>();
            const expected: any[] = [];

            for (let i = 0; i < legCandles.length; i++) {
                const c = legCandles[i];
                const atrRes = updateWilderATR(c.high, c.low, prevC, 14, atrSt, i === 0);
                atrSt = atrRes.nextState;
                prevC = c.close;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const pRes = stepPHLV5(c, i, pSt, phlCfg, false, atrVal);
                pSt = pRes.nextState;
                const dRes = stepDTFXStrictCBCV5(c, i, dSt, dtfxCfg, false, atrVal, pRes.legContext);
                dSt = dRes.nextState;

                for (const ev of dRes.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        const tz = {
                            dir: ev.zoneDirection === 'bull' ? 1 : -1,
                            top: ev.zoneTop, bot: ev.zoneBot,
                            leftBar: ev.createdSourceBarIndex, createdBar: i, endBar: i,
                            isBroken: false, isLegEnded: false, legEndedBar: undefined as number | undefined,
                            phlLegId: ev.phlLegId, retests: [] as number[]
                        };
                        active.set(ev.zoneId, tz);
                        expected.push(tz);
                    } else if (ev.eventType === 'RETESTED') {
                        active.get(ev.zoneId)!.retests.push(i);
                    } else if (ev.eventType === 'BROKEN') {
                        const tz = active.get(ev.zoneId)!;
                        tz.isBroken = true;
                        tz.endBar = i;
                        active.delete(ev.zoneId);
                    } else if (ev.eventType === 'LEG_ENDED') {
                        const tz = active.get(ev.zoneId)!;
                        tz.isLegEnded = true;
                        tz.legEndedBar = i;
                        tz.endBar = Math.max(tz.leftBar, i - 1);
                        active.delete(ev.zoneId);
                    }
                }
            }
            for (const tz of active.values()) tz.endBar = legCandles.length - 1;

            assert(expected.some(z => z.isLegEnded) && expected.length === ind.cachedZones.length,
                `[${chartOpt}/${dtfxTf}] Leg-bounded zone count mismatch (${ind.cachedZones.length} vs ${expected.length})`);
            for (let k = 0; k < expected.length; k++) {
                const cz = ind.cachedZones[k], tz = expected[k];
                assert(cz.direction === tz.dir && cz.top === tz.top && cz.bottom === tz.bot &&
                    cz.leftBar === tz.leftBar && cz.createdBar === tz.createdBar &&
                    cz.rightBar === tz.endBar && cz.phlLegId === tz.phlLegId &&
                    Boolean(cz.isBroken) === tz.isBroken && Boolean(cz.isLegEnded) === tz.isLegEnded &&
                    cz.legEndedBar === tz.legEndedBar &&
                    JSON.stringify(cz.retestBars ?? []) === JSON.stringify(tz.retests),
                    `[${chartOpt}/${dtfxTf}] Chart vs 3C teacher mismatch at zone ${k}`);
            }
        }

        // Verify 'Current + Prev Leg' and 'Current Leg Only' filtering on 5m
        const indAll = new DTFXStrictCBCIndicator();
        indAll.updateParams({ timeframe: '5m', dispAll: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs' });
        indAll.calculate(legDs);

        const indTwo = new DTFXStrictCBCIndicator();
        indTwo.updateParams({ timeframe: '5m', dispAll: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current + Prev Leg' });
        indTwo.calculate(legDs);

        const indOne = new DTFXStrictCBCIndicator();
        indOne.updateParams({ timeframe: '5m', dispAll: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current Leg Only' });
        indOne.calculate(legDs);

        const uniqueLegsOne = new Set(indOne.cachedZones.map(z => z.phlLegId));
        const uniqueLegsTwo = new Set(indTwo.cachedZones.map(z => z.phlLegId));
        assert(uniqueLegsOne.size <= 1 && uniqueLegsTwo.size <= 2 && indTwo.cachedZones.length <= indAll.cachedZones.length,
            'Leg history mode filtering failed');
    });

    console.log(`\nPhase C (V5 Chart Toggles & Parity) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
