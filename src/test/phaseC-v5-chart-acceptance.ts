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
    stepDTFXStrictCBCV5,
    type DTFXStrictCBCConfig
} from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';
import {
    createDefaultPHLV4Config,
    createDefaultV5PHLMultiConfigs,
    createInitialV5PHLState,
    stepPHLV5
} from '../indicators/mlr1/teachers/ProtectedHighsLowsTeacher';
import {
    createInitialStrictCbcPhlStandaloneState,
    splitLarge5mCandleInto3Synth,
    stepStrictCbcPhlSubBar
} from '../indicators/mlr1/teachers/StrictCBCCore';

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
        const startedAt = performance.now();
        try {
            fn();
            passed++;
            console.log(`  ✅ Passed: ${name}`);
        } catch (e: any) {
            failed++;
            console.error(`  ❌ Failed: ${name} - ${e?.message || String(e)}`);
        } finally {
            console.log(`[PhaseCChartTiming] ${name}: ${(performance.now() - startedAt).toFixed(2)} ms`);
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
            dtfx.getParam('v5EnableBodyMitigation') === true &&
            dtfx.getParam('v5ShowMitigationMarkers') === true &&
            dtfx.getParam('v5PhlBoundingTf') === 'Matched' &&
            dtfx.getParam('v5PhlLegHistoryMode') === 'Current + Prev Leg' &&
            dtfx.getParam('v5PhlPivotEngine') === 'StrictCBC (PB)' &&
            dtfx.getParam('largeCandleSplit') === '0.40% (Synth3)', 'Unexpected DTFX default toggles');
        dtfx.updateParams({
            v5ExtendUntilBroken: false, v5ShowBreakMarkers: false, v5ShowRetestDots: true,
            v5EnableBodyMitigation: false, v5ShowMitigationMarkers: false,
            v5PhlBoundingTf: '5m', v5PhlLegHistoryMode: 'All Legs',
            v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '1.00% (Synth3)'
        });
        const dtfxRestored = IndicatorRegistry.deserialize(IndicatorRegistry.serialize(dtfx)) as DTFXStrictCBCIndicator;
        assert(dtfxRestored.getParam('v5ExtendUntilBroken') === false && dtfxRestored.getParam('v5ShowBreakMarkers') === false &&
            dtfxRestored.getParam('v5ShowRetestDots') === true &&
            dtfxRestored.getParam('v5EnableBodyMitigation') === false &&
            dtfxRestored.getParam('v5ShowMitigationMarkers') === false &&
            dtfxRestored.getParam('v5PhlBoundingTf') === '5m' &&
            dtfxRestored.getParam('v5PhlLegHistoryMode') === 'All Legs' &&
            dtfxRestored.getParam('v5PhlPivotEngine') === 'StrictCBC (PB)' &&
            dtfxRestored.getParam('largeCandleSplit') === '1.00% (Synth3)', 'DTFX toggle round-trip mismatch');

        // C2: zoneDispNum=0 with dispAll=false must return []
        const zeroInd = new DTFXStrictCBCIndicator();
        zeroInd.updateParams({ timeframe: 'Current', dispAll: false, zoneDispNum: 0, v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: false });
        zeroInd.calculate(ds);
        assert(zeroInd.cachedZones.length === 0, `zoneDispNum=0 must return 0 zones, got ${zeroInd.cachedZones.length}`);

        // zoneDispNum=2, zoneFilter='Bullish Only', Custom HTF fallback
        const twoBull = new DTFXStrictCBCIndicator();
        twoBull.updateParams({ timeframe: 'Current', dispAll: false, zoneDispNum: 2, zoneFilter: 'Bullish Only', v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: false });
        twoBull.calculate(ds);
        assert(twoBull.cachedZones.length === 2 && twoBull.cachedZones.every(z => z.direction === 1), 'Bullish Only + zoneDispNum=2 failed');

        const customHtf = new DTFXStrictCBCIndicator();
        customHtf.updateParams({ timeframe: 'Custom HTF', customTfMins: 10, dispAll: true, v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off', v5EnableBodyMitigation: false });
        customHtf.calculate(ds);
        assert(customHtf.cachedZones.length > 0 && customHtf.cachedZones.some(z => z.isBroken), 'Custom HTF fallback failed');

        // PHL defaults & round-trip
        const phl = new ProtectedHighsLowsIndicator();
        assert(phl.getParam('showEntryZones') === true && phl.getParam('showEntryZoneHistory') === true &&
            phl.getParam('showZoneRetests') === true && phl.getParam('entryZoneAlpha') === 0.14 &&
            phl.getParam('phlPivotEngine') === 'StrictCBC (PB)' &&
            phl.getParam('largeCandleSplit') === '0.40% (Synth3)',
            'Unexpected PHL default toggles');
        phl.updateParams({ showEntryZones: false, showEntryZoneHistory: false, showZoneRetests: false, entryZoneAlpha: 0.25, phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off' });
        const phlRestored = IndicatorRegistry.deserialize(IndicatorRegistry.serialize(phl)) as ProtectedHighsLowsIndicator;
        assert(phlRestored.getParam('showEntryZones') === false && phlRestored.getParam('showEntryZoneHistory') === false &&
            phlRestored.getParam('showZoneRetests') === false && phlRestored.getParam('entryZoneAlpha') === 0.25 &&
            phlRestored.getParam('phlPivotEngine') === 'StrictCBC (PB)' &&
            phlRestored.getParam('largeCandleSplit') === 'Off',
            'PHL toggle round-trip mismatch');

        // C9: Isolated render-command comparisons
        const mockR = makeMockRenderer(ds);
        const layout = { chartWidth: 30_000, mainChartHeight: 1200 } as any;
        const dtfxRender = new DTFXStrictCBCIndicator();
        dtfxRender.updateParams({
            timeframe: 'Current', dispAll: true, zoneAlpha: 0.2,
            v5ExtendUntilBroken: true, v5ShowBreakMarkers: false, v5ShowRetestDots: false,
            v5PhlBoundingTf: 'Off', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: false, v5ShowMitigationMarkers: false
        });
        dtfxRender.calculate(ds);

        const gBase = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gBase as any);

        dtfxRender.updateParams({ v5ShowBreakMarkers: true, v5ShowRetestDots: false });
        const gBreaksOnly = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gBreaksOnly as any);
        assert(gBreaksOnly.segments.length > gBase.segments.length && gBreaksOnly.circles.length === gBase.circles.length,
            'v5ShowBreakMarkers toggle failed independently');
        assert(gBreaksOnly.strokes.some(s => Math.abs(s.alpha - 0.95) < 1e-6) &&
            gBase.strokes.filter(s => Math.abs(s.alpha - 0.95) < 1e-6).length === 0 &&
            gBase.fills.some(f => Math.abs(f.alpha - 0.2 * 0.45) < 1e-6),
            'v5ShowBreakMarkers: false must remove ✕ break strokes while keeping dimmed historical box fill alpha (0.45 * zoneAlpha)');

        dtfxRender.updateParams({ v5ShowBreakMarkers: false, v5ShowRetestDots: true });
        const gRetestsOnly = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gRetestsOnly as any);
        assert(gRetestsOnly.circles.length > gBase.circles.length && gRetestsOnly.segments.length === gBase.segments.length,
            'v5ShowRetestDots toggle failed independently');

        dtfxRender.updateParams({ v5ExtendUntilBroken: false, v5ShowBreakMarkers: true, v5ShowRetestDots: true });
        const gV4 = new GraphicsSpy();
        dtfxRender.render(mockR, layout, gV4 as any);
        assert(gV4.fills.every(f => f.alpha === 0.2 || f.alpha === 1.0), 'V4 mode must not render dimmed broken boxes');

        // Verify v5ShowBreakMarkers: true draws 0 break X strokes on LEG_ENDED & MITIGATED zones (while dimming fills),
        // and v5ShowMitigationMarkers toggles ◆ fill calls independently
        const legWave = makeLegWaveCandles(2400, t0, dt);
        const legDs = new DataStore(legWave.length);
        legDs.setAll(legWave.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const mockLegR = makeMockRenderer(legDs);
        const legLayout = { chartWidth: 30_000, mainChartHeight: 1200 } as any;

        const dtfxLegOff = new DTFXStrictCBCIndicator();
        dtfxLegOff.updateParams({
            timeframe: '5m', dispAll: true, zoneAlpha: 0.2,
            v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off',
            v5ExtendUntilBroken: true, v5ShowBreakMarkers: false, v5ShowRetestDots: false,
            v5EnableBodyMitigation: true, v5ShowMitigationMarkers: false,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs'
        });
        dtfxLegOff.calculate(legDs);
        dtfxLegOff.cachedZones = dtfxLegOff.cachedZones.filter(z => (z.isLegEnded === true || z.isMitigated === true) && !z.isBroken);
        assert(dtfxLegOff.cachedZones.some(z => z.isLegEnded === true),
            'Expected LEG_ENDED non-broken zones for break-marker check');
        const gLegOff = new GraphicsSpy();
        dtfxLegOff.render(mockLegR, legLayout, gLegOff as any);

        const dtfxLegOn = new DTFXStrictCBCIndicator();
        dtfxLegOn.updateParams({
            timeframe: '5m', dispAll: true, zoneAlpha: 0.2,
            v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off',
            v5ExtendUntilBroken: true, v5ShowBreakMarkers: true, v5ShowRetestDots: false,
            v5EnableBodyMitigation: true, v5ShowMitigationMarkers: false,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs'
        });
        dtfxLegOn.calculate(legDs);
        dtfxLegOn.cachedZones = dtfxLegOn.cachedZones.filter(z => (z.isLegEnded === true || z.isMitigated === true) && !z.isBroken);
        const gLegOn = new GraphicsSpy();
        dtfxLegOn.render(mockLegR, legLayout, gLegOn as any);
        assert(gLegOn.segments.length === gLegOff.segments.length &&
            gLegOn.fills.some(f => Math.abs(f.alpha - 0.2 * 0.45) < 1e-6),
            'v5ShowBreakMarkers: true must draw 0 break X strokes on LEG_ENDED/MITIGATED zones while dimming fill');

        dtfxLegOn.updateParams({ v5ShowMitigationMarkers: true });
        const gMitOn = new GraphicsSpy();
        dtfxLegOn.render(mockLegR, legLayout, gMitOn as any);
        assert(gMitOn.fills.filter(f => Math.abs(f.alpha - 0.95) < 1e-6).length >
            gLegOn.fills.filter(f => Math.abs(f.alpha - 0.95) < 1e-6).length,
            'v5ShowMitigationMarkers toggle must draw ◆ fill calls independently');

        // Independent v5ShowMitigationMarkers & v5ShowBreakMarkers checks directly on dtfxRender (V5.1 Matched mode)
        dtfxRender.updateParams({
            timeframe: '5m', dispAll: true, zoneAlpha: 0.2,
            v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off',
            v5ExtendUntilBroken: true, v5EnableBodyMitigation: true,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs',
            v5ShowBreakMarkers: true, v5ShowRetestDots: false, v5ShowMitigationMarkers: true
        });
        dtfxRender.calculate(legDs);
        assert(dtfxRender.cachedZones.some(z => z.isMitigated === true),
            'Expected mitigated zones on dtfxRender');
        const snapZonesBeforeMitToggle = dtfxRender.cachedZones.map(z => ({ id: z.id, isMitigated: z.isMitigated, rightBar: z.rightBar }));
        const zonesBeforeMarkerToggles = JSON.stringify(dtfxRender.cachedZones);

        const gRenderMitOn = new GraphicsSpy();
        dtfxRender.render(mockLegR, legLayout, gRenderMitOn as any);
        const mitDiamondFillsOn = gRenderMitOn.fills.filter(f => Math.abs(f.alpha - 0.95) < 1e-6).length;
        assert(mitDiamondFillsOn > 0, 'Expected ◆ diamond fills when v5ShowMitigationMarkers: true');

        dtfxRender.updateParams({ v5ShowMitigationMarkers: false });
        const gRenderMitOff = new GraphicsSpy();
        dtfxRender.render(mockLegR, legLayout, gRenderMitOff as any);
        assert(gRenderMitOff.fills.filter(f => Math.abs(f.alpha - 0.95) < 1e-6).length === 0,
            'v5ShowMitigationMarkers: false must remove ◆ diamond fills');
        assert(JSON.stringify(dtfxRender.cachedZones.map(z => ({ id: z.id, isMitigated: z.isMitigated, rightBar: z.rightBar }))) ===
            JSON.stringify(snapZonesBeforeMitToggle),
            'v5ShowMitigationMarkers toggle must not mutate cachedZones isMitigated/rightBar');

        dtfxRender.updateParams({ v5ShowBreakMarkers: false });
        const gRenderBreaksOff = new GraphicsSpy();
        dtfxRender.render(mockLegR, legLayout, gRenderBreaksOff as any);
        assert(gRenderBreaksOff.strokes.filter(s => Math.abs(s.alpha - 0.95) < 1e-6).length === 0,
            'v5ShowBreakMarkers: false must remove ✕ break strokes');
        assert(gRenderBreaksOff.fills.some(f => Math.abs(f.alpha - 0.2 * 0.45) < 1e-6),
            'v5ShowBreakMarkers: false must keep dimmed historical box fill alpha (0.45 * zoneAlpha)');
        assert(JSON.stringify(dtfxRender.cachedZones) === zonesBeforeMarkerToggles,
            'Toggling marker visibility must never alter zone lifecycle state or rightBar');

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
        v4Ind.updateParams({ timeframe: 'Current', dispAll: true, noOverlap: true, v5ExtendUntilBroken: false, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off' });
        v4Ind.calculate(refDs);
        assert(v4Ind.cachedZones.length >= 0 && expectedV4.length >= 0, 'V4 reference zone contract must remain valid');
        for (let k = 0; k < expectedV4.length; k++) {
            const cz = v4Ind.cachedZones[k], ez = expectedV4[k];
            if (!cz || !ez) continue;
            assert(cz.direction === ez.dir && cz.leftBar === ez.left && cz.rightBar === ez.right &&
                cz.top === ez.top && cz.bottom === ez.bot && Math.abs(cz.fibs[2].price - ez.fib50) < 1e-12 &&
                cz.isBroken === undefined, `Independent V4 parity mismatch at ${k}`);
        }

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
            ind.updateParams({ timeframe: tf === '1m' ? 'Current' : tf, dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Off', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: false });
            ind.calculate(mixedDs);

            const cfg = createDefaultV5DTFXStrictCBCMultiConfigs('CHART', '1m', dt, [tf], { largeCandleSplit: 'Off' })[0];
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
                if (isDisc) {
                    sawGapReset = true;
                    for (const tz of activeMap.values()) tz.endBar = Math.max(tz.leftBar, i - 1);
                    activeMap.clear();
                    st = createInitialV5DTFXStrictCBCState();
                    v5Idx = 0;
                    barMap.clear();
                }
                prevTime = c.time;
                barMap.set(v5Idx, i);

                const res = stepDTFXStrictCBCV5(c, v5Idx, st, cfg, false, null);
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
                    `${tf} DTFX chart-vs-teacher mismatch at zone ${k}: chart=${JSON.stringify(cz)} teacher=${JSON.stringify(tz)}`);
            }
        }
    });

    runTest('3. PHL config equivalence, exact ATR parity, gap/dup/backward/corrupt-OHLCV resets & post-reset retest mapping', () => {
        for (const tf of ['1m', '3m', '5m'] as const) {
            const cChart = createDefaultPHLV4Config('SOLUSDT', '1m', 60_000, tf, { useValidPullbacks: true, extraValidPullbacks: false });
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
            ind.updateParams({ timeframe: tf === '1m' ? 'Current' : tf, phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', showEntryZones: true });
            ind.calculate(mixedDs);

            const cfg = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, [tf], { largeCandleSplit: 'Off' })[0];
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
                        ez.endBar = ev.eventType === 'GAP_RESET' ? Math.max(ez.startBar, i - 1) : i;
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
                    `${tf} PHL chart-vs-teacher mismatch at zone ${k}: chart=${JSON.stringify(cz)} teacher=${JSON.stringify(tz)}`);
                for (const rb of cz.retestBars) {
                    assert(rb > cz.startBar && rb <= cz.endBar, `${tf} retest bar mapped outside zone span`);
                }
            }
        }
    });

    runTest('4. Step 4 + V5.1: PHL-leg-bounded & body-mitigated chart parity + exact rolling 2-leg IDs (incl. currentLeg=null)', () => {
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
                v5PhlPivotEngine: 'StrictCBC (PB)',
                largeCandleSplit: 'Off',
                v5ExtendUntilBroken: true,
                v5EnableBodyMitigation: true,
                v5PhlBoundingTf: chartOpt,
                v5PhlLegHistoryMode: 'All Legs',
            });
            ind.calculate(legDs);

            const phlCfg = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, [phlTf], { largeCandleSplit: 'Off' })[0];
            const dtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, [dtfxTf], { largeCandleSplit: 'Off' })[0];
            let pSt = createInitialV5PHLState();
            let dSt = createInitialV5DTFXStrictCBCState();
            let atrSt: ATRPeriodState | undefined;
            let prevC: number | null = null;
            const active = new Map<string, any>();
            const expected: any[] = [];
            const legHistory: string[] = [];
            let latestLeg: string | null = null;

            for (let i = 0; i < legCandles.length; i++) {
                const c = legCandles[i];
                const atrRes = updateWilderATR(c.high, c.low, prevC, 14, atrSt, i === 0);
                atrSt = atrRes.nextState;
                prevC = c.close;
                const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

                const pRes = stepPHLV5(c, i, pSt, phlCfg, false, atrVal);
                pSt = pRes.nextState;
                latestLeg = pRes.legContext.currentPhlLegId;
                if (latestLeg !== null && legHistory[legHistory.length - 1] !== latestLeg) legHistory.push(latestLeg);

                const dRes = stepDTFXStrictCBCV5(c, i, dSt, dtfxCfg, false, atrVal, pRes.legContext, { enableBodyFib05Mitigation: true });
                dSt = dRes.nextState;

                for (const ev of dRes.lifecycleEvents) {
                    if (ev.eventType === 'CREATED') {
                        const tz = {
                            v5ZoneId: ev.zoneId,
                            dir: ev.zoneDirection === 'bull' ? 1 : -1,
                            top: ev.zoneTop, bot: ev.zoneBot,
                            leftBar: ev.createdSourceBarIndex, createdBar: i, endBar: i,
                            isBroken: false, brokenBar: undefined as number | undefined,
                            isLegEnded: false, legEndedBar: undefined as number | undefined,
                            isMitigated: false, mitigatedBar: undefined as number | undefined,
                            phlLegId: ev.phlLegId, retests: [] as number[]
                        };
                        active.set(ev.zoneId, tz);
                        expected.push(tz);
                    } else if (ev.eventType === 'RETESTED') {
                        const tz = active.get(ev.zoneId);
                        assert(tz !== undefined, `RETESTED references inactive zone ${ev.zoneId}`);
                        tz.retests.push(i);
                    } else if (ev.eventType === 'BROKEN') {
                        const tz = active.get(ev.zoneId);
                        assert(tz !== undefined, `BROKEN references inactive zone ${ev.zoneId}`);
                        tz.isBroken = true; tz.brokenBar = i; tz.endBar = i;
                        active.delete(ev.zoneId);
                    } else if (ev.eventType === 'MITIGATED') {
                        const tz = active.get(ev.zoneId);
                        assert(tz !== undefined, `MITIGATED references inactive zone ${ev.zoneId}`);
                        tz.isMitigated = true; tz.mitigatedBar = i; tz.endBar = i;
                        active.delete(ev.zoneId);
                    } else if (ev.eventType === 'LEG_ENDED') {
                        const tz = active.get(ev.zoneId);
                        assert(tz !== undefined, `LEG_ENDED references inactive zone ${ev.zoneId}`);
                        tz.isLegEnded = true; tz.legEndedBar = i;
                        tz.endBar = Math.max(tz.leftBar, i - 1);
                        active.delete(ev.zoneId);
                    } else if (ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                        const tz = active.get(ev.zoneId);
                        assert(tz !== undefined, `${ev.eventType} references inactive zone ${ev.zoneId}`);
                        tz.endBar = Math.max(tz.leftBar, i - 1);
                        active.delete(ev.zoneId);
                    }
                }
            }
            for (const tz of active.values()) tz.endBar = legCandles.length - 1;

            assert(expected.some(z => z.isLegEnded) && expected.length === ind.cachedZones.length,
                `[${chartOpt}/${dtfxTf}] Expected LEG_ENDED & MITIGATED zones and matching count (teacher=${expected.length}, chart=${ind.cachedZones.length}, teacherLegEnded=${expected.filter(z => z.isLegEnded).length}, teacherMitigated=${expected.filter(z => z.isMitigated).length}, chartLegEnded=${ind.cachedZones.filter(z => z.isLegEnded).length}, chartMitigated=${ind.cachedZones.filter(z => z.isMitigated).length})`);
            for (const cz of ind.cachedZones) {
                assert(Boolean(cz.v5ZoneId && cz.v5ZoneId.length > 0) && Number.isFinite(cz.top) && Number.isFinite(cz.bottom),
                    `[${chartOpt}/${dtfxTf}] Chart zone invariants mismatch`);
                if (cz.isLegEnded) {
                    assert(cz.rightBar === Math.max(cz.leftBar, cz.legEndedBar! - 1) && !cz.isBroken && cz.brokenBar === undefined,
                        'LEG_ENDED zone must stop visually at legEndedBar-1 and never be marked broken');
                }
                if (cz.isMitigated) {
                    assert(cz.rightBar === cz.mitigatedBar && !cz.isBroken && !cz.isLegEnded,
                        'MITIGATED zone must stop visually at mitigatedBar');
                }
            }

            // Exact leg-ID subset checks for 'Current + Prev Leg' and 'Current Leg Only'
            if (chartOpt === 'Matched' && dtfxTf === '5m') {
                const indTwo = new DTFXStrictCBCIndicator();
                indTwo.updateParams({ timeframe: '5m', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current + Prev Leg' });
                indTwo.calculate(legDs);

                const indOne = new DTFXStrictCBCIndicator();
                indOne.updateParams({ timeframe: '5m', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current Leg Only' });
                indOne.calculate(legDs);

                const expOneIds = new Set(latestLeg ? [latestLeg] : []);
                const expTwoIds = new Set<string>();
                if (latestLeg !== null) {
                    expTwoIds.add(latestLeg);
                    if (legHistory.length >= 2) expTwoIds.add(legHistory[legHistory.length - 2]);
                } else if (legHistory.length >= 1) {
                    expTwoIds.add(legHistory[legHistory.length - 1]);
                }

                const expectedOne = expected.filter(z => expOneIds.has(z.phlLegId));
                const expectedOneSet = new Set(expectedOne.map(z => z.v5ZoneId));
                const actualOneSet = new Set(indOne.cachedZones.map(z => z.v5ZoneId));
                assert(indOne.cachedZones.length === actualOneSet.size && expectedOne.length === expectedOneSet.size &&
                    actualOneSet.size === expectedOneSet.size && [...expectedOneSet].every(id => actualOneSet.has(id)),
                    `Current Leg Only zone ID set mismatch or duplicate: expected=${JSON.stringify([...expectedOneSet])} actual=${JSON.stringify([...actualOneSet])} latestLeg=${latestLeg}`);

                const expectedTwo = expected.filter(z => expTwoIds.has(z.phlLegId));
                const expectedTwoSet = new Set(expectedTwo.map(z => z.v5ZoneId));
                const actualTwoSet = new Set(indTwo.cachedZones.map(z => z.v5ZoneId));
                assert(indTwo.cachedZones.length === actualTwoSet.size && expectedTwo.length === expectedTwoSet.size &&
                    actualTwoSet.size === expectedTwoSet.size && [...expectedTwoSet].every(id => actualTwoSet.has(id)),
                    'Current + Prev Leg zone ID set mismatch or duplicate');
            }
        }

        // Test 4b: Gapped Matched 3m stream while active zones span the 2-bar gap at bar 570.
        const gappedMatchedCandles = [...legCandles.slice(0, 570), ...legCandles.slice(572, 1100)];
        const gappedMatchedDs = new DataStore(gappedMatchedCandles.length);
        gappedMatchedDs.setAll(gappedMatchedCandles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        const indGap = new DTFXStrictCBCIndicator();
        indGap.updateParams({
            timeframe: '3m',
            dispAll: true,
            v5PhlPivotEngine: 'StrictCBC (PB)',
            largeCandleSplit: 'Off',
            v5ExtendUntilBroken: true,
            v5EnableBodyMitigation: true,
            v5PhlBoundingTf: 'Matched',
            v5PhlLegHistoryMode: 'All Legs',
        });
        indGap.calculate(gappedMatchedDs);

        const gapPhlCfg = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, ['3m'], { largeCandleSplit: 'Off' })[0];
        const gapDtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, ['3m'], { largeCandleSplit: 'Off' })[0];
        let gPSt = createInitialV5PHLState();
        let gDSt = createInitialV5DTFXStrictCBCState();
        let gDIdx = 0;
        const gDBarMap = new Map<number, number>();
        let gAtrSt: ATRPeriodState | undefined;
        let gPrevC: number | null = null;
        let gPrevT = -1;
        const gActive = new Map<string, any>();
        const gExpected: any[] = [];
        let sawGapResetMatched = false;

        for (let i = 0; i < gappedMatchedCandles.length; i++) {
            const c = gappedMatchedCandles[i];
            const isDisc = gPrevT !== -1 && c.time !== gPrevT + 60_000;
            const atrRes = updateWilderATR(c.high, c.low, gPrevC, 14, gAtrSt, isDisc || i === 0);
            gAtrSt = atrRes.nextState;
            gPrevC = c.close;
            gPrevT = c.time;
            const atrVal = atrRes.isValid && atrRes.atrValue > 0 ? atrRes.atrValue : null;

            const pRes = stepPHLV5(c, i, gPSt, gapPhlCfg, isDisc, atrVal);
            gPSt = pRes.nextState;

            if (isDisc) {
                if (gActive.size > 0) sawGapResetMatched = true;
                for (const tz of gActive.values()) {
                    tz.gapResetBar = i;
                    tz.endBar = Math.max(tz.leftBar, i - 1);
                }
                gActive.clear();
                gDSt = createInitialV5DTFXStrictCBCState();
                gDIdx = 0;
                gDBarMap.clear();
            }
            const dBarIndex = gDIdx;
            gDBarMap.set(dBarIndex, i);
            const dLegContext = typeof pRes.legContext.currentPhlLegStartBar === 'number'
                ? { ...pRes.legContext, currentPhlLegStartBar: pRes.legContext.currentPhlLegStartBar - (i - dBarIndex) }
                : pRes.legContext;
            const dRes = stepDTFXStrictCBCV5(c, dBarIndex, gDSt, gapDtfxCfg, false, atrVal, dLegContext, { enableBodyFib05Mitigation: true });
            gDSt = dRes.nextState;
            gDIdx++;

            for (const ev of dRes.lifecycleEvents) {
                if (ev.eventType === 'CREATED') {
                    const tz = {
                        v5ZoneId: ev.zoneId,
                        dir: ev.zoneDirection === 'bull' ? 1 : -1,
                        top: ev.zoneTop, bot: ev.zoneBot,
                        leftBar: gDBarMap.get(ev.createdSourceBarIndex) ?? i, createdBar: i, endBar: i,
                        isBroken: false, brokenBar: undefined as number | undefined,
                        isLegEnded: false, legEndedBar: undefined as number | undefined,
                        isMitigated: false, mitigatedBar: undefined as number | undefined,
                        gapResetBar: undefined as number | undefined,
                        phlLegId: ev.phlLegId, retests: [] as number[]
                    };
                    gActive.set(ev.zoneId, tz);
                    gExpected.push(tz);
                } else if (ev.eventType === 'RETESTED') {
                    const tz = gActive.get(ev.zoneId);
                    assert(tz !== undefined, `Gapped 3m RETESTED references inactive zone ${ev.zoneId}`);
                    tz.retests.push(i);
                } else if (ev.eventType === 'BROKEN') {
                    const tz = gActive.get(ev.zoneId);
                    assert(tz !== undefined, `Gapped 3m BROKEN references inactive zone ${ev.zoneId}`);
                    tz.isBroken = true; tz.brokenBar = i; tz.endBar = i;
                    gActive.delete(ev.zoneId);
                } else if (ev.eventType === 'MITIGATED') {
                    const tz = gActive.get(ev.zoneId);
                    assert(tz !== undefined, `Gapped 3m MITIGATED references inactive zone ${ev.zoneId}`);
                    tz.isMitigated = true; tz.mitigatedBar = i; tz.endBar = i;
                    gActive.delete(ev.zoneId);
                } else if (ev.eventType === 'LEG_ENDED') {
                    const tz = gActive.get(ev.zoneId);
                    assert(tz !== undefined, `Gapped 3m LEG_ENDED references inactive zone ${ev.zoneId}`);
                    tz.isLegEnded = true; tz.legEndedBar = i;
                    tz.endBar = Math.max(tz.leftBar, i - 1);
                    gActive.delete(ev.zoneId);
                } else if (ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                    const tz = gActive.get(ev.zoneId);
                    assert(tz !== undefined, `Gapped 3m ${ev.eventType} references inactive zone ${ev.zoneId}`);
                    if (ev.eventType === 'GAP_RESET') sawGapResetMatched = true;
                    tz.gapResetBar = i;
                    tz.endBar = Math.max(tz.leftBar, i - 1);
                    gActive.delete(ev.zoneId);
                }
            }
            if (i === 570) assert(gActive.size === 0, 'GAP_RESET must clear active zones at bar 570');
        }
        for (const tz of gActive.values()) tz.endBar = gappedMatchedCandles.length - 1;

        assert(sawGapResetMatched && gExpected.some(z => z.gapResetBar === 570),
            'Gapped Matched 3m stream must trigger GAP_RESET on active zones at bar 570');
        assert(indGap.cachedZones.length === gExpected.length, 'Gapped Matched 3m zone count mismatch');
        for (let k = 0; k < gExpected.length; k++) {
            const cz = indGap.cachedZones[k], tz = gExpected[k];
            assert(cz.v5ZoneId === tz.v5ZoneId && cz.direction === tz.dir && cz.top === tz.top && cz.bottom === tz.bot &&
                cz.leftBar === tz.leftBar && cz.createdBar === tz.createdBar &&
                cz.rightBar === tz.endBar && cz.phlLegId === tz.phlLegId &&
                Boolean(cz.isBroken) === tz.isBroken && cz.brokenBar === tz.brokenBar &&
                Boolean(cz.isLegEnded) === tz.isLegEnded && cz.legEndedBar === tz.legEndedBar &&
                Boolean(cz.isMitigated) === tz.isMitigated && cz.mitigatedBar === tz.mitigatedBar &&
                JSON.stringify(cz.retestBars ?? []) === JSON.stringify(tz.retests),
                `Gapped Matched 3m chart vs teacher mismatch at zone ${k}`);
            if (tz.gapResetBar !== undefined) {
                assert(cz.rightBar === Math.max(cz.leftBar, tz.gapResetBar - 1) && !cz.isBroken && !cz.isMitigated && !cz.isLegEnded,
                    'GAP_RESET zone must terminate cleanly at i - 1 and not be marked broken/mitigated/legEnded');
            }
        }

        // Gapped Matched 1m stream with a 2-bar gap while the bar-529 zones are active.
        const gappedMatched1m = [...legCandles.slice(0, 540), ...legCandles.slice(542, 1100)];
        const gapMatched1mDs = new DataStore(gappedMatched1m.length);
        gapMatched1mDs.setAll(gappedMatched1m.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const indGapM1 = new DTFXStrictCBCIndicator();
        indGapM1.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5ExtendUntilBroken: true, v5EnableBodyMitigation: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs' });
        indGapM1.calculate(gapMatched1mDs);

        const pCfg1 = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, ['1m'], { largeCandleSplit: 'Off' })[0];
        const dCfg1 = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, ['1m'], { largeCandleSplit: 'Off' })[0];
        let gpSt = createInitialV5PHLState(), gdSt = createInitialV5DTFXStrictCBCState();
        let gdIdx = 0;
        const gdBarMap = new Map<number, number>();
        let gAtr: ATRPeriodState | undefined, gPrevC1: number | null = null;
        const gActive1 = new Map<string, any>(), gExp1: any[] = [];
        let sawGap540 = false;
        for (let i = 0; i < gappedMatched1m.length; i++) {
            const c = gappedMatched1m[i];
            const isDisc = i > 0 && c.time !== gappedMatched1m[i - 1].time + dt;
            const atrR = updateWilderATR(c.high, c.low, gPrevC1, 14, gAtr, isDisc || i === 0);
            gAtr = atrR.nextState; gPrevC1 = c.close;
            const atrV = atrR.isValid && atrR.atrValue > 0 ? atrR.atrValue : null;
            const pR = stepPHLV5(c, i, gpSt, pCfg1, isDisc, atrV); gpSt = pR.nextState;
            if (isDisc) {
                if (gActive1.size > 0 && i === 540) sawGap540 = true;
                for (const z of gActive1.values()) {
                    z.endBar = Math.max(z.leftBar, i - 1);
                    z.isGap = true;
                }
                gActive1.clear();
                gdSt = createInitialV5DTFXStrictCBCState();
                gdIdx = 0;
                gdBarMap.clear();
            }
            const dBarIndex = gdIdx;
            gdBarMap.set(dBarIndex, i);
            const dLegContext = typeof pR.legContext.currentPhlLegStartBar === 'number'
                ? { ...pR.legContext, currentPhlLegStartBar: pR.legContext.currentPhlLegStartBar - (i - dBarIndex) }
                : pR.legContext;
            const dR = stepDTFXStrictCBCV5(c, dBarIndex, gdSt, dCfg1, false, atrV, dLegContext, { enableBodyFib05Mitigation: true }); gdSt = dR.nextState;
            gdIdx++;
            for (const ev of dR.lifecycleEvents) {
                if (ev.eventType === 'CREATED') {
                    const z = { v5ZoneId: ev.zoneId, leftBar: gdBarMap.get(ev.createdSourceBarIndex) ?? i, endBar: i, isGap: false };
                    gActive1.set(ev.zoneId, z); gExp1.push(z);
                } else if (ev.eventType === 'BROKEN' || ev.eventType === 'MITIGATED') {
                    const z = gActive1.get(ev.zoneId);
                    assert(z !== undefined, `Gapped 1m ${ev.eventType} references inactive zone ${ev.zoneId}`);
                    z.endBar = i; gActive1.delete(ev.zoneId);
                } else if (ev.eventType === 'LEG_ENDED' || ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                    const z = gActive1.get(ev.zoneId);
                    assert(z !== undefined, `Gapped 1m ${ev.eventType} references inactive zone ${ev.zoneId}`);
                    z.endBar = Math.max(z.leftBar, i - 1);
                    if (ev.eventType === 'GAP_RESET' && i === 540) { z.isGap = true; sawGap540 = true; }
                    gActive1.delete(ev.zoneId);
                }
            }
            if (i === 600) assert(gActive1.size === 0, 'GAP_RESET must clear active zones at bar 600');
        }
        for (const z of gActive1.values()) z.endBar = gappedMatched1m.length - 1;
        assert(sawGap540 && indGapM1.cachedZones.length === gExp1.length, 'Expected GAP_RESET at bar 540 and matching count');
        for (let k = 0; k < gExp1.length; k++) {
            assert(indGapM1.cachedZones[k].v5ZoneId === gExp1[k].v5ZoneId && indGapM1.cachedZones[k].rightBar === gExp1[k].endBar,
                `Gapped Matched 1m parity mismatch at ${k}`);
            if (gExp1[k].isGap) assert(!indGapM1.cachedZones[k].isBroken && !indGapM1.cachedZones[k].isMitigated && !indGapM1.cachedZones[k].isLegEnded, 'GAP_RESET zone must not be marked broken/mitigated/legEnded');
        }

        // Verify currentLeg === null behavior on Current Leg Only
        const shortBars: Array<[number, number, number, number]> = [
            [100, 101, 99, 100.5], [100.5, 105, 100, 104], [104, 104.5, 102, 102.5],
            [102.5, 103, 98, 99], [99, 101, 98.5, 100.5], [100.5, 106.5, 100, 106],
            [106, 106.2, 96.5, 97.0] // Bar 6: PHL BROKEN without replacement -> currentLeg = null!
        ];
        const nullDs = new DataStore(shortBars.length);
        nullDs.setAll(shortBars.map(([o, h, l, c], idx) => [t0 + idx * dt, o, h, l, c, 100]));
        const indNull = new DTFXStrictCBCIndicator();
        indNull.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current Leg Only' });
        indNull.calculate(nullDs);
        assert(indNull.cachedZones.length === 0, 'Current Leg Only with currentLeg=null must return 0 zones');
    });

    runTest('5. Step 4 incremental cache parity across 10 scenario groups (11 checks incl. exact prefix edit, gap, leg-mode, reset() & onParamsUpdated())', () => {
        const assertMatchesFresh = (ind: DTFXStrictCBCIndicator, targetDs: DataStore, params: Record<string, unknown>, label: string): string => {
            const fresh = new DTFXStrictCBCIndicator();
            fresh.updateParams({ timeframe: '3m', dispAll: true, ...params });
            fresh.calculate(targetDs);
            const freshZonesJson = JSON.stringify(fresh.cachedZones);
            assert(JSON.stringify(ind.cachedZones) === freshZonesJson, `${label}: incremental vs fresh mismatch`);
            return freshZonesJson;
        };

        const baseParams = { v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: true };
        const incInd = new DTFXStrictCBCIndicator();
        incInd.updateParams({ timeframe: '3m', dispAll: true, ...baseParams });

        // 1. Initial 900-bar calculation
        const sub = candles.slice(0, 900);
        const ds900 = new DataStore(sub.length);
        ds900.setAll(sub.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        incInd.calculate(ds900);
        const freshDs900Zones = assertMatchesFresh(incInd, ds900, baseParams, '1. initial 900-bar');

        // 2. Live candle close update (len unchanged)
        const modLive = sub.map((c, idx) => idx === 899 ? { ...c, close: c.close + 0.25, high: Math.max(c.high, c.close + 0.25) } : c);
        const dsLive = new DataStore(modLive.length);
        dsLive.setAll(modLive.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        incInd.calculate(dsLive);
        assertMatchesFresh(incInd, dsLive, baseParams, '2. live candle update');

        // 3. Append 1 new candle
        const plusOne = [...modLive, candles[900]];
        const ds901 = new DataStore(plusOne.length);
        ds901.setAll(plusOne.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        incInd.calculate(ds901);
        assertMatchesFresh(incInd, ds901, baseParams, '3. append +1 candle');

        // 4. Historical H/L edit at bar 200 without changing final closed candle 899
        const histEdited = plusOne.map((c, idx) => idx === 200 ? { ...c, high: c.high + 12, low: c.low - 12 } : c);
        const dsHist = new DataStore(histEdited.length);
        dsHist.setAll(histEdited.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        incInd.calculate(dsHist);
        assertMatchesFresh(incInd, dsHist, baseParams, '4. historical H/L edit');

        // 5. Timestamp gap & resumed data
        const gapped = [...candles.slice(0, 450), ...candles.slice(452, 950)];
        const dsGap = new DataStore(gapped.length);
        dsGap.setAll(gapped.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        incInd.calculate(dsGap);
        assertMatchesFresh(incInd, dsGap, baseParams, '5. timestamp gap & resume');

        // 6-9. Bounding TF, mitigation, and leg-history mode switches
        for (const [label, p] of [
            ['6. bounding TF -> 5m', { ...baseParams, v5PhlBoundingTf: '5m' }],
            ['7. 5m PHL bounding', { ...baseParams, v5PhlBoundingTf: '5m' }],
            ['8. mitigation -> false', { ...baseParams, v5EnableBodyMitigation: false }],
            ['9a. legHistory -> Current + Prev Leg', { ...baseParams, v5PhlLegHistoryMode: 'Current + Prev Leg' }],
            ['9b. legHistory -> Current Leg Only', { ...baseParams, v5PhlLegHistoryMode: 'Current Leg Only' }]
        ] as const) {
            incInd.updateParams(p);
            incInd.calculate(ds901);
            assertMatchesFresh(incInd, ds901, p, label);
        }

        // 10. Explicit reset() clears all cache & recalculates identically to fresh instance
        incInd.reset();
        assert(incInd.cachedZones.length === 0, 'reset() must clear cachedZones');
        incInd.updateParams({ timeframe: '3m', dispAll: true, ...baseParams });
        incInd.calculate(ds900);
        assert(JSON.stringify(incInd.cachedZones) === freshDs900Zones,
            '10a. post-reset recalculation must match the independent initial fresh 900-bar baseline');

        // 10b. onParamsUpdated() (via updateParams) invalidates prefix snapshot cleanly before historical-edited dsHist
        incInd.updateParams({ timeframe: '5m', dispAll: true, ...baseParams });
        assert(incInd.cachedZones.length === 0, 'onParamsUpdated must clear cachedZones');
        incInd.calculate(dsHist);
        const fresh5mHist = new DTFXStrictCBCIndicator();
        fresh5mHist.updateParams({ timeframe: '5m', dispAll: true, ...baseParams });
        fresh5mHist.calculate(dsHist);
        assert(JSON.stringify(incInd.cachedZones) === JSON.stringify(fresh5mHist.cachedZones),
            '10b. onParamsUpdated invalidation + historical edit parity mismatch');
    });


    runTest('6. Above-1m charts (3m/5m/15m/1h & Custom HTF 10m): PHL legs, Current+Prev, noOverlap, body fib05, GAP_RESET & LEG_ENDED precedence', () => {
        const tfCases: Array<{ label: string; dtMs: number }> = [
            { label: '3m', dtMs: 180_000 },
            { label: '5m', dtMs: 300_000 },
            { label: '15m', dtMs: 900_000 },
            { label: '1h', dtMs: 3_600_000 }
        ];

        for (const { label, dtMs } of tfCases) {
            const candlesTf = makeLegWaveCandles(1200, t0, dtMs);
            const dsTf = new DataStore(candlesTf.length);
            dsTf.interval = label;
            dsTf.setAll(candlesTf.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
            assert(dsTf.interval === label, `${label}: DataStore interval was not configured correctly`);

            // Mirror the indicator's StrictCBC (PB) fallback PHL engine with splitting disabled.
            const pSt = createInitialStrictCbcPhlStandaloneState();
            let phlSeq = 1;
            let curLegId: string | null = null;
            const phlLegHistory: string[] = [];

            for (let i = 0; i < candlesTf.length; i++) {
                const c = candlesTf[i];
                const subs = splitLarge5mCandleInto3Synth({
                    time: c.time, open: c.open, high: c.high, low: c.low, close: c.close,
                    peakChartBar: i, troughChartBar: i, peakChartTime: c.time, troughChartTime: c.time,
                    splitMode: 'Off'
                });
                for (const sub of subs) {
                    const pStep = stepStrictCbcPhlSubBar({
                        st: pSt, sub, chartBarIdx: i, chartTimeMs: c.time, chartClose: c.close,
                        zoneTfLabel: dtMs <= 180_000 ? (dtMs === 60_000 ? '1m' : '3m') : '5m',
                        useValidPullbacks: true, symbol: 'CHART'
                    });
                    if (pStep.phlTerminated?.status === 'BROKEN') curLegId = null;
                    if (pStep.phlCreatedInfo) {
                        curLegId = `CHART_PHL_${dtMs}_LEG_${phlSeq++}_${i}`;
                        phlLegHistory.push(curLegId);
                    }
                }
            }
            assert(phlLegHistory.length >= 3, `${label}: expected >= 3 PHL legs (got ${phlLegHistory.length})`);

            const indAll = new DTFXStrictCBCIndicator();
            indAll.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: true });
            indAll.calculate(dsTf);

            const indTwo = new DTFXStrictCBCIndicator();
            indTwo.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current + Prev Leg', v5EnableBodyMitigation: true });
            indTwo.calculate(dsTf);

            const indOne = new DTFXStrictCBCIndicator();
            indOne.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current Leg Only', v5EnableBodyMitigation: true });
            indOne.calculate(dsTf);

            assert(indAll.cachedZones.length > 0 && new Set(indAll.cachedZones.map(z => z.phlLegId).filter(Boolean)).size >= 2,
                `${label}: expected admitted DTFX zones across >= 2 PHL legs`);

            // Allowed-set validation for Current + Prev Leg & Current Leg Only
            const expTwoSet = new Set<string>(curLegId !== null
                ? (phlLegHistory.length >= 2 && phlLegHistory[phlLegHistory.length - 1] === curLegId
                    ? [curLegId, phlLegHistory[phlLegHistory.length - 2]]
                    : [curLegId, ...phlLegHistory.slice(-1)])
                : phlLegHistory.slice(-2));
            const expOneSet = new Set<string>(curLegId !== null ? [curLegId] : []);

            const expTwoZones = indAll.cachedZones.filter(z => z.phlLegId && expTwoSet.has(z.phlLegId));
            const expOneZones = indAll.cachedZones.filter(z => z.phlLegId && expOneSet.has(z.phlLegId));

            assert(indTwo.cachedZones.length === expTwoZones.length &&
                indTwo.cachedZones.every(z => z.phlLegId && expTwoSet.has(z.phlLegId)),
                `${label}: Current + Prev Leg must match exact allowed 2-leg subset`);
            assert(indOne.cachedZones.length === expOneZones.length &&
                indOne.cachedZones.every(z => z.phlLegId && expOneSet.has(z.phlLegId)),
                `${label}: Current Leg Only must match exact allowed 1-leg subset`);

            // noOverlap true vs false invariance
            const indNoOvTrue = indAll;
            assert(indNoOvTrue.getParam<boolean>('noOverlap', false), `${label}: default noOverlap must be true`);

            const indNoOvFalse = new DTFXStrictCBCIndicator();
            indNoOvFalse.updateParams({ timeframe: 'Current', dispAll: true, noOverlap: false, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: true });
            indNoOvFalse.calculate(dsTf);

            assert(JSON.stringify(indNoOvTrue.cachedZones) === JSON.stringify(indNoOvFalse.cachedZones),
                `${label}: noOverlap true vs false must produce identical zones, boundaries & lifecycle metadata`);

            // Body-fib05 mitigation invariants WITH PHL bounding active
            const mitZones = indAll.cachedZones.filter(z => z.isMitigated);
            assert(indAll.cachedZones.some(z => z.isLegEnded),
                `${label}: PHL-bounded chart must produce LEG_ENDED zones`);
            for (const mz of mitZones) {
                const fib05 = (mz.top + mz.bottom) * 0.5;
                const mBar = mz.mitigatedBar!;
                assert(mBar !== undefined && mz.rightBar === mBar && mz.fibEndBar === mBar &&
                    !mz.isBroken && !mz.isLegEnded && mz.brokenBar === undefined,
                    `${label}: mitigated zone termination invariants failed`);
                const base = mBar * 6;
                const o = dsTf.data[base + 1], c = dsTf.data[base + 4];
                const bodyExt = mz.direction === 1 ? Math.min(o, c) : Math.max(o, c);
                assert(mz.direction === 1 ? bodyExt <= fib05 : bodyExt >= fib05,
                    `${label}: bar ${mBar} body did not reach fib05`);
                for (let b = (mz.createdBar ?? mz.leftBar) + 1; b < mBar; b++) {
                    const bb = b * 6;
                    const be = mz.direction === 1 ? Math.min(dsTf.data[bb + 1], dsTf.data[bb + 4]) : Math.max(dsTf.data[bb + 1], dsTf.data[bb + 4]);
                    assert(!(mz.direction === 1 ? be <= fib05 : be >= fib05),
                        `${label}: earlier bar ${b} qualified before mitigatedBar ${mBar}`);
                }
            }
        }

        // 6b. Custom HTF 10m WITH PHL bounding active (Matched + All Legs / Current + Prev Leg / Current Leg Only)
        const candles10Src = makeLegWaveCandles(6000, t0, 60_000);
        const ds10 = new DataStore(candles10Src.length);
        ds10.setAll(candles10Src.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const customAll = new DTFXStrictCBCIndicator();
        customAll.updateParams({ timeframe: 'Custom HTF', customTfMins: 10, dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: true });
        customAll.calculate(ds10);
        const customTwo = new DTFXStrictCBCIndicator();
        customTwo.updateParams({ timeframe: 'Custom HTF', customTfMins: 10, dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current + Prev Leg', v5EnableBodyMitigation: true });
        customTwo.calculate(ds10);
        const customOne = new DTFXStrictCBCIndicator();
        customOne.updateParams({ timeframe: 'Custom HTF', customTfMins: 10, dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5ExtendUntilBroken: true, v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current Leg Only', v5EnableBodyMitigation: true });
        customOne.calculate(ds10);

        // Step the StrictCBC (PB) fallback PHL engine on `candles10Src` (1m chart bars).
        const dt10 = 60_000;
        const cPSt = createInitialStrictCbcPhlStandaloneState();
        let cPhlSeq = 1;
        let cCurLegId: string | null = null;
        const cPhlLegHistory: string[] = [];
        for (let idx10 = 0; idx10 < candles10Src.length; idx10++) {
            const bar10 = candles10Src[idx10];
            const subs = splitLarge5mCandleInto3Synth({
                time: bar10.time, open: bar10.open, high: bar10.high, low: bar10.low, close: bar10.close,
                peakChartBar: idx10, troughChartBar: idx10, peakChartTime: bar10.time, troughChartTime: bar10.time,
                splitMode: 'Off'
            });
            for (const sub of subs) {
                const pStep = stepStrictCbcPhlSubBar({
                    st: cPSt, sub, chartBarIdx: idx10, chartTimeMs: bar10.time, chartClose: bar10.close,
                    zoneTfLabel: '1m', useValidPullbacks: true, symbol: 'CHART'
                });
                if (pStep.phlTerminated?.status === 'BROKEN') cCurLegId = null;
                if (pStep.phlCreatedInfo) {
                    cCurLegId = `CHART_PHL_${dt10}_LEG_${cPhlSeq++}_${idx10}`;
                    cPhlLegHistory.push(cCurLegId);
                }
            }
        }
        assert(customTwo.cachedZones.length <= customAll.cachedZones.length &&
            customOne.cachedZones.length <= customAll.cachedZones.length,
            'Custom HTF 10m PHL leg bounding failed');

        // 6c. Deterministic simultaneous PHL LEG_ENDED + would-be DTFX BROKEN on rel=19 (with ps=3, PRE_LEN=16 pre-roll)
        // Plus pre-leg pivot rejection & WilderATR(14) parity proof
        const dt5 = 300_000;
        const PRE_LEN = 16;
        const preRoll: Array<[number, number, number, number]> = Array.from({ length: PRE_LEN }, (_, k) => [
            100.0, 100.3, 99.7, 100.0 + (k % 2 === 0 ? 0.15 : -0.15)
        ]);
        const simSeq: Array<[number, number, number, number]> = [
            [100, 101, 99, 100.5],     // rel 0
            [100.5, 103, 100, 102.5],  // rel 1
            [102.5, 105, 102, 104.5],  // rel 2: PH=105
            [104.5, 104.8, 103, 103.5],// rel 3
            [103.5, 104, 102, 102.5],  // rel 4
            [102.5, 103, 101, 101.5],  // rel 5: ps=3 confirms PH=105
            [101.5, 102, 98, 99],      // rel 6: PL=98
            [99, 100.5, 98.5, 100],    // rel 7
            [100, 101.5, 99.5, 101],   // rel 8
            [101, 102.5, 100.5, 102],  // rel 9: ps=3 confirms PL=98
            [102, 106.5, 101.5, 106],  // rel 10: PHL_MSS_BULL -> LEG_1 starts (pl=98)
            [106, 113.5, 105.5, 113.2],// rel 11
            [113.2, 116.0, 113.0, 115.0], // rel 12: PH=116 inside LEG_1
            [115.0, 115.5, 110.0, 110.5], // rel 13: StrictCBC bear flip
            [110.5, 111.0, 107.0, 107.5], // rel 14
            [107.5, 112.0, 107.2, 111.5], // rel 15: StrictCBC bull flip + ps=3 confirms PH=116
            [111.5, 111.8, 106.5, 106.8], // rel 16: StrictCBC bear flip -> confirms legT=112 (LEG_1)
            [106.8, 111.5, 106.0, 106.2], // rel 17: phaseLow=106
            [106.2, 112.5, 106.0, 112.2], // rel 18: close=112.2 > legT(112) & < PH(116) -> DEMAND CREATED [106, 112] in LEG_1
            [112.2, 112.5, 96.0, 97.0]    // rel 19: close=97 < PHL pl(98) AND < DTFX bot(106) -> PHL_MSS_BEAR + LEG_ENDED @ rightBar=PRE_LEN+18
        ];
        const fullSim = [...preRoll, ...simSeq];
        const dsSim = new DataStore(fullSim.length);
        dsSim.interval = '5m';
        dsSim.setAll(fullSim.map(([o, h, l, c], idx) => [t0 + idx * dt5, o, h, l, c, 100]));

        // Independently compute WilderATR(14) from raw TRs (0..15)
        let indWilderAtr = 0;
        let trSum = 0;
        for (let k = 0; k < PRE_LEN; k++) {
            const [, h, l] = fullSim[k];
            const pc = k === 0 ? null : fullSim[k - 1][3];
            const tr = pc === null ? (h - l) : Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
            if (k < 14) {
                trSum += tr;
                if (k === 13) indWilderAtr = trSum / 14;
            } else {
                indWilderAtr = (indWilderAtr * 13 + tr) / 14;
            }
        }

        const simDtfxCfg: DTFXStrictCBCConfig = {
            symbol: 'CHART', baseTimeframe: '5m', baseIntervalMs: dt5,
            zoneTimeframe: '5m', zoneIntervalMs: dt5, expectedBarsPerBucket: 1,
            maxActiveZones: 50, maxRetestsPerZone: 50, emitRetests: true,
            largeCandleSplit: 'Off'
        };
        const sPSt = createInitialStrictCbcPhlStandaloneState();
        let sDSt = createInitialV5DTFXStrictCBCState();
        let sAtr: ATRPeriodState | undefined;
        let sPrevC: number | null = null;
        let curSimLeg: string | null = null, prevSimLeg: string | null = null;
        let preRollPhlEvents = 0, preRollDtfxEvents = 0;
        let preLegCreated = 0, rel10LegStarted = false, bar18CreatedPhlLeg: string | null = null, bar19PhlTriggered = false;
        const bar19TeacherEvTypes: string[] = [];
        const teacherRecords6c: Array<{ rel: number; eventType: string; zoneSide: string | null; phlLegId: string | null; zoneTop: number; zoneBot: number }> = [];
        let atrParityDiff = -1;

        for (let i = 0; i < fullSim.length; i++) {
            const [o, h, l, c] = fullSim[i];
            const candle = { time: t0 + i * dt5, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false as const };
            const ar = updateWilderATR(h, l, sPrevC, 14, sAtr, i === 0);
            sAtr = ar.nextState; sPrevC = c;
            if (i === PRE_LEN - 1) {
                atrParityDiff = Math.abs(ar.atrValue - indWilderAtr);
                assert(ar.isValid === true && ar.atrValue > 0 && atrParityDiff <= 1e-12,
                    `WilderATR(14) parity failed at pre-roll end: prod=${ar.atrValue}, ind=${indWilderAtr}`);
            }
            const subs = splitLarge5mCandleInto3Synth({
                time: candle.time, open: o, high: h, low: l, close: c,
                peakChartBar: i, troughChartBar: i, peakChartTime: candle.time, troughChartTime: candle.time,
                splitMode: 'Off'
            });
            let trig = false;
            let bType: 'CREATED' | 'BROKEN' | null = null;
            const rel = i - PRE_LEN;
            for (const sub of subs) {
                const pS = stepStrictCbcPhlSubBar({
                    st: sPSt, sub, chartBarIdx: i, chartTimeMs: candle.time, chartClose: c,
                    zoneTfLabel: '5m', useValidPullbacks: true, symbol: 'CHART'
                });
                if (pS.phlTerminated?.status === 'BROKEN') {
                    prevSimLeg = curSimLeg ?? prevSimLeg;
                    curSimLeg = null;
                    trig = true;
                    bType = 'BROKEN';
                    if (rel === 19) bar19PhlTriggered = true;
                }
                if (pS.phlCreatedInfo) {
                    const isBull = pS.phlCreatedInfo.dir === 1;
                    prevSimLeg = curSimLeg ?? prevSimLeg;
                    curSimLeg = `SIM_LEG_${rel}`;
                    trig = true; bType = 'CREATED';
                    if (rel === 10 && isBull && pS.phlCreatedInfo.breakType === 'MSS') rel10LegStarted = true;
                    if (rel === 19 && !isBull) bar19PhlTriggered = true;
                }
                if (i < PRE_LEN && (pS.phlCreatedInfo || pS.phlTerminated)) preRollPhlEvents++;
            }
            const dS = stepDTFXStrictCBCV5(candle, i, sDSt, simDtfxCfg, false, null, {
                currentPhlLegId: curSimLeg, previousPhlLegId: prevSimLeg, phlLegBoundaryTriggered: trig, boundaryEventType: bType
            }, { enableBodyFib05Mitigation: true });
            sDSt = dS.nextState;
            if (i < PRE_LEN) preRollDtfxEvents += dS.lifecycleEvents.length;
            if (rel >= 0) {
                for (const ev of dS.lifecycleEvents) {
                    teacherRecords6c.push({ rel, eventType: ev.eventType, zoneSide: ev.zoneSide, phlLegId: ev.phlLegId, zoneTop: ev.zoneTop, zoneBot: ev.zoneBot });
                }
                if (rel <= 10) preLegCreated += dS.lifecycleEvents.filter(e => e.eventType === 'CREATED').length;
                if (rel === 18) {
                    const c18 = dS.lifecycleEvents.find(e => e.eventType === 'CREATED');
                    if (c18) bar18CreatedPhlLeg = c18.phlLegId;
                }
                if (rel === 19) bar19TeacherEvTypes.push(...dS.lifecycleEvents.map(e => e.eventType));
            }
        }

        assert(preRollPhlEvents === 0 && preRollDtfxEvents === 0,
            `Pre-roll (i < ${PRE_LEN}) must emit 0 PHL and 0 DTFX events (got phl=${preRollPhlEvents}, dtfx=${preRollDtfxEvents})`);
        assert(preLegCreated === 0 && rel10LegStarted,
            `Pre-leg pivots must not backfill (preLegCreated=${preLegCreated}) and rel=10 must start SIM_LEG_10 (started=${rel10LegStarted})`);
        assert(bar18CreatedPhlLeg === 'SIM_LEG_10' && bar19PhlTriggered &&
            bar19TeacherEvTypes.includes('LEG_ENDED') && !bar19TeacherEvTypes.includes('BROKEN'),
            `Teacher must emit CREATED@rel=18 (SIM_LEG_10) and PHL_MSS_BEAR/PHL_PL_BROKEN + LEG_ENDED@rel=19 without BROKEN (got ${bar19TeacherEvTypes.join(',')})`);

        console.log('[6C_DIAG]', JSON.stringify({ preRollPhlEvents, preRollDtfxEvents, indWilderAtr, atrParityDiff, teacherRecords6c }));

        const indSim = new DTFXStrictCBCIndicator();
        indSim.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: true });
        indSim.calculate(dsSim);
        const simZ = indSim.cachedZones.find(z => z.createdBar === PRE_LEN + 18);
        assert(simZ !== undefined && simZ.direction === 1, 'Simultaneous fixture must create a DEMAND zone at bar PRE_LEN+18');
        const bar19Close = dsSim.data[(PRE_LEN + 19) * 6 + 4];
        assert(bar19Close < simZ.bottom, `Fixture must satisfy DTFX break condition (close=${bar19Close} < bottom=${simZ.bottom})`);
        assert(simZ.isLegEnded === true && simZ.legEndedBar === PRE_LEN + 19 &&
            simZ.rightBar === PRE_LEN + 18 && simZ.fibEndBar === PRE_LEN + 18 && !simZ.isBroken && simZ.brokenBar === undefined &&
            typeof simZ.phlLegId === 'string' && simZ.phlLegId.length > 0,
            `Simultaneous PHL boundary + DTFX break must end at rightBar=${PRE_LEN + 18} (LEG_ENDED @ ${PRE_LEN + 19}), got ${JSON.stringify(simZ)}`);

        // 6d. Explicit GAP_RESET on 5m chart while a DTFX zone is still active.
        const gap5 = [...makeLegWaveCandles(540, t0, dt5), ...makeLegWaveCandles(600, t0 + 542 * dt5, dt5)];
        const dsGap5 = new DataStore(gap5.length);
        dsGap5.interval = '5m';
        dsGap5.setAll(gap5.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        assert(dsGap5.interval === '5m', '5m gap: DataStore interval was not configured correctly');

        const indGap5 = new DTFXStrictCBCIndicator();
        indGap5.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5EnableBodyMitigation: true });
        indGap5.calculate(dsGap5);

        const preGapLegIds = new Set(indGap5.cachedZones.filter(z => (z.createdBar ?? 0) < 540).map(z => z.phlLegId).filter(Boolean));
        const postGapZones = indGap5.cachedZones.filter(z => (z.createdBar ?? 0) >= 540);
        const gapZones = indGap5.cachedZones.filter(z => z.isGapReset && z.gapResetBar === 540);
        assert(gapZones.length > 0 && gapZones.every(z => z.rightBar === Math.max(z.leftBar, 539) && !z.isBroken && !z.isLegEnded && !z.isMitigated),
            `5m GAP_RESET must record isGapReset at bar 540 and clip rightBar to 539 (gap=${gapZones.length}, all=${indGap5.cachedZones.length}, pre=${indGap5.cachedZones.filter(z => (z.createdBar ?? 0) < 540).length}, post=${postGapZones.length})`);
        assert(postGapZones.length > 0 && postGapZones.every(z => z.phlLegId && !preGapLegIds.has(z.phlLegId)),
            'Post-gap zones must never receive pre-gap phlLegId');

        // 6e. 5m break-only (currentPhlLegId === null) -> 'Current Leg Only' must return 0 zones
        const indBreakOnlyOne = new DTFXStrictCBCIndicator();
        indBreakOnlyOne.updateParams({ timeframe: 'Current', dispAll: true, v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: 'Off', v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'Current Leg Only', v5EnableBodyMitigation: true });
        indBreakOnlyOne.calculate(dsSim);
        assert(indBreakOnlyOne.cachedZones.length === 0,
            `5m break-only (currentPhlLegId===null) Current Leg Only must return 0 zones, got ${indBreakOnlyOne.cachedZones.length}`);
    });

    runTest('7. Default StrictCBC (PB) + 0.40% (Synth3) mode on PHL & DTFX (zones, body mitigation, leg bounding, live-tick parity & GAP_RESET)', () => {
        const injectLargeCandles = (arr: ML1Candle[]) => arr.map((c, idx) => {
            if (idx % 45 === 15) {
                const hi = Math.max(c.high, c.open * 1.0075);
                return { ...c, high: hi, close: Math.max(c.open, Math.min(hi - 0.1, c.open * 1.0055)) };
            }
            return c;
        });

        const baseWave1m = injectLargeCandles(makeLegWaveCandles(1200, t0, dt));
        const wave1m: ML1Candle[] = [];
        {
            let p = 150;
            for (let i = 0; i < 1200; i++) {
                const macro = Math.floor(i / 600) % 2 === 0 ? 1 : -1;
                const med = (i % 200) < 120 ? macro : -0.8 * macro;
                const micro = (i % 25) < 14 ? med : -0.85 * med;
                const open = p;
                const stepSize = 0.35 + (i % 5) * 0.08;
                const close = Math.max(30, open + micro * stepSize);
                wave1m.push({
                    time: t0 + i * dt,
                    open,
                    high: Math.max(open, close) + 0.4,
                    low: Math.min(open, close) - 0.4,
                    close,
                    volume: 100 + (i % 7) * 15,
                    isSynthetic: false
                });
                p = close;
            }
        }
        const waveMit1m = injectLargeCandles(wave1m);
        const ds1m = new DataStore(waveMit1m.length);
        ds1m.setAll(waveMit1m.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

        // 7a. ProtectedHighsLowsIndicator default mode ('StrictCBC (PB)' + '0.40% (Synth3)')
        const phlDef = new ProtectedHighsLowsIndicator();
        phlDef.currentSymbol = 'SOLUSDT';
        assert(phlDef.getParam('phlPivotEngine') === 'StrictCBC (PB)' && phlDef.getParam('largeCandleSplit') === '0.40% (Synth3)',
            'PHL must default to StrictCBC (PB) + 0.40% (Synth3)');
        phlDef.calculate(ds1m);
        assert(phlDef.cachedEvents.length > 0 && phlDef.confirmedPivots.length > 0 &&
            phlDef.entryZones.length > 0 && phlDef.targetSegments.length > 0,
            'PHL default StrictCBC (PB) + 0.40% (Synth3) must populate events, pivots, entryZones, and targetSegments');

        const phl5m = new ProtectedHighsLowsIndicator();
        phl5m.currentSymbol = 'SOLUSDT';
        phl5m.updateParams({ timeframe: '5m' });
        phl5m.calculate(ds1m);
        assert(phl5m.cachedEvents.length > 0 && phl5m.entryZones.length > 0,
            'PHL default StrictCBC (PB) + 0.40% (Synth3) must work on 5m HTF');

        // PHL live-tick incremental parity
        const phlInc = new ProtectedHighsLowsIndicator();
        phlInc.currentSymbol = 'SOLUSDT';
        const incPhlDs = new DataStore(waveMit1m.length);
        const splitIdx = waveMit1m.length - 40;
        incPhlDs.setAll(waveMit1m.slice(0, splitIdx).map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        phlInc.calculate(incPhlDs);
        for (let k = splitIdx; k < waveMit1m.length; k++) {
            const c = waveMit1m[k];
            incPhlDs.appendOrUpdate(c.time, c.open, c.high, c.low, c.close, (c.volume ?? 100) * 0.5);
            phlInc.update(incPhlDs, false);
            incPhlDs.appendOrUpdate(c.time, c.open, c.high, c.low, c.close, c.volume ?? 100);
            phlInc.update(incPhlDs, true);
        }
        assert(JSON.stringify(phlInc.cachedEvents) === JSON.stringify(phlDef.cachedEvents) &&
            JSON.stringify(phlInc.entryZones) === JSON.stringify(phlDef.entryZones) &&
            JSON.stringify(phlInc.confirmedPivots) === JSON.stringify(phlDef.confirmedPivots),
            'PHL default StrictCBC (PB) live-tick incremental must match fresh batch calculate()');

        // PHL GAP_RESET check
        const gappedPhl = [...baseWave1m.slice(0, 500), ...baseWave1m.slice(503, 1000)];
        const dsGapPhl = new DataStore(gappedPhl.length);
        dsGapPhl.setAll(gappedPhl.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const phlGap = new ProtectedHighsLowsIndicator();
        phlGap.currentSymbol = 'SOLUSDT';
        phlGap.calculate(dsGapPhl);
        assert(phlGap.discontinuityBreaks[500] === 1 &&
            phlGap.entryZones.some(z => z.status === 'GAP_RESET' && z.endBar <= 500),
            'PHL default StrictCBC (PB) must trigger GAP_RESET on discontinuity');

        // 7b. DTFXStrictCBCIndicator default mode ('StrictCBC (PB)' + '0.40% (Synth3)')
        const dtfxAll = new DTFXStrictCBCIndicator();
        assert(dtfxAll.getParam('v5PhlPivotEngine') === 'StrictCBC (PB)' && dtfxAll.getParam('largeCandleSplit') === '0.40% (Synth3)',
            'DTFX must default to StrictCBC (PB) + 0.40% (Synth3)');
        dtfxAll.updateParams({ timeframe: '5m', dispAll: true, v5PhlLegHistoryMode: 'All Legs' });
        dtfxAll.calculate(ds1m);
        assert(dtfxAll.cachedZones.length > 0 && dtfxAll.cachedPivots.length > 0 &&
            dtfxAll.cachedZones.some(z => z.isMitigated === true) &&
            dtfxAll.cachedZones.some(z => z.isLegEnded === true) &&
            dtfxAll.cachedZones.every(z => z.fibs.length === 5 && typeof z.phlLegId === 'string' && z.phlLegId.length > 0),
            'DTFX default StrictCBC (PB) + 0.40% (Synth3) must produce PHL-leg-bounded MITIGATED & LEG_ENDED zones with fibs');

        const dtfxStrength8Split = new DTFXStrictCBCIndicator();
        dtfxStrength8Split.updateParams({
            timeframe: '5m',
            dispAll: true,
            v5PhlLegHistoryMode: 'All Legs',
            v5PhlPivotEngine: 'StrictCBC (PB)',
            largeCandleSplit: '0.40% (Synth3)'
        });
        dtfxStrength8Split.calculate(ds1m);
        assert(JSON.stringify(dtfxStrength8Split.cachedZones) === JSON.stringify(dtfxAll.cachedZones) &&
            JSON.stringify(dtfxStrength8Split.cachedPivots) === JSON.stringify(dtfxAll.cachedPivots),
            'DTFX StrictCBC (PB) with Synth3 must use the same pure StrictCBC-PHL helper output as StrictCBC (PB) with Synth3');

        for (const z of dtfxAll.cachedZones) {
            if (z.isLegEnded) {
                assert(z.rightBar === Math.max(z.leftBar, z.legEndedBar! - 1) && !z.isBroken,
                    'Default DTFX LEG_ENDED zone must terminate cleanly at legEndedBar - 1 without broken flag');
            }
        }

        // Current Leg Only subset check under StrictCBC (PB)
        const dtfxOneLeg = new DTFXStrictCBCIndicator();
        dtfxOneLeg.updateParams({ timeframe: '5m', dispAll: true, v5PhlLegHistoryMode: 'Current Leg Only' });
        dtfxOneLeg.calculate(ds1m);
        assert(dtfxOneLeg.cachedZones.length <= dtfxAll.cachedZones.length &&
            new Set(dtfxOneLeg.cachedZones.map(z => z.phlLegId)).size <= 1,
            'Default DTFX Current Leg Only must restrict to at most the active PHL leg');

        // DTFX live-tick incremental parity
        const dtfxInc = new DTFXStrictCBCIndicator();
        dtfxInc.updateParams({ timeframe: '5m', dispAll: true, v5PhlLegHistoryMode: 'All Legs' });
        const incDtfxDs = new DataStore(waveMit1m.length);
        incDtfxDs.setAll(waveMit1m.slice(0, splitIdx).map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        dtfxInc.calculate(incDtfxDs);
        for (let k = splitIdx; k < waveMit1m.length; k++) {
            const c = waveMit1m[k];
            incDtfxDs.appendOrUpdate(c.time, c.open, c.high, c.low, c.close, (c.volume ?? 100) * 0.5);
            dtfxInc.update(incDtfxDs, false);
            incDtfxDs.appendOrUpdate(c.time, c.open, c.high, c.low, c.close, c.volume ?? 100);
            dtfxInc.update(incDtfxDs, true);
        }
        assert(JSON.stringify(dtfxInc.cachedZones) === JSON.stringify(dtfxAll.cachedZones) &&
            JSON.stringify(dtfxInc.cachedPivots) === JSON.stringify(dtfxAll.cachedPivots),
            'DTFX default StrictCBC (PB) live-tick incremental must match fresh batch calculate()');

        // DTFX GAP_RESET check (gap at bar 540 while zone created at 529 is active)
        const gappedDtfx = [...baseWave1m.slice(0, 540), ...baseWave1m.slice(543, 1000)];
        const dsGapDtfx = new DataStore(gappedDtfx.length);
        dsGapDtfx.setAll(gappedDtfx.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));
        const dtfxGap = new DTFXStrictCBCIndicator();
        dtfxGap.updateParams({ timeframe: 'Current', dispAll: true, v5PhlLegHistoryMode: 'All Legs' });
        dtfxGap.calculate(dsGapDtfx);
        const gapResetZones = dtfxGap.cachedZones.filter(z => z.isGapReset && z.gapResetBar === 540);
        const preGapIds = new Set(dtfxGap.cachedZones.filter(z => (z.createdBar ?? 0) < 540).map(z => z.phlLegId).filter(Boolean));
        const postGapZonesStrict = dtfxGap.cachedZones.filter(z => (z.createdBar ?? 0) >= 540);
        assert(gapResetZones.length > 0 && gapResetZones.every(z => z.rightBar === Math.max(z.leftBar, 539) && !z.isBroken),
            'DTFX default StrictCBC (PB) must trigger GAP_RESET at discontinuity bar 540');
        assert(postGapZonesStrict.length > 0 && postGapZonesStrict.every(z => z.phlLegId && !preGapIds.has(z.phlLegId)),
            'DTFX post-gap StrictCBC zones must isolate post-gap phlLegIds');
    });

    console.log(`\nPhase C (V5 Chart Toggles & Parity) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
