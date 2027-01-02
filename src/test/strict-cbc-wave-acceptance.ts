import { DataStore } from '../data/DataStore';
import { alertManager } from '../alerts/AlertManager';
import {
    STRICT_CBC_2WAY_MODEL,
    StrictCBCWaveIndicator,
    classifyStrictCBCGoldenTier,
    computeDirectionalEfficiency10,
    computeMacroSweepTradeSummary,
    computeStrictCBC2WaySweepProb,
    createInitialWaveLabelerState,
    exportMacroSweepJournalMarkdown,
    getUtcSessionTag,
    passesSweepSessionFilter,
    stepMacroSweepTrades,
    stepStrictCBCWaveLabeler,
    type StrictCBCWaveNode,
    type StrictCBCWaveTelemetry,
    type StrictCBCWaveTradeConfig
} from '../indicators/plugins/StrictCBCWaveIndicator';
import type { StrictZigZagPivot } from '../indicators/mlr1/teachers/StrictCBCCore';
import { createInitialCVDProxyState, stepCVDProxy } from '../indicators/mlr1/volume/CVDProxy';

function assert(cond: boolean, msg: string): void {
    if (!cond) {
        throw new Error(`ASSERTION FAILED: ${msg}`);
    }
}

function approxEq(a: number, b: number, eps = 1e-6, msg = ''): void {
    if (Math.abs(a - b) > eps) {
        throw new Error(`ASSERTION FAILED: ${msg} (got ${a}, expected ${b})`);
    }
}

function makePivot(id: number, barIndex: number, type: 'high' | 'low', price: number): StrictZigZagPivot {
    return {
        id,
        barIndex,
        time: Date.UTC(2026, 0, 1, 10, 0, 0) + barIndex * 60_000,
        price,
        type,
        label: type === 'high' ? 'HH' : 'LL',
        confirmedBarIndex: barIndex + 1
    };
}

function makeTelemetry(overrides: Partial<StrictCBCWaveTelemetry> & { barIndex: number; timestamp: number }): StrictCBCWaveTelemetry {
    return {
        waveMode: 'TREND_BULL',
        waveLabel: 'A',
        inRange: false,
        rangeResolutionState: 'NONE',
        microPivotCount: 0,
        microFlipCount: 0,
        atr14: 10,
        rangeTop: null,
        rangeBot: null,
        prevLegFib50: null,
        fib50StartSnapshot: null,
        fib50RefLabel: '',
        macroExtRatio: null,
        macroExtZone: 'NONE',
        confirmedWaveEvent: '',
        isSweepEvent: false,
        confirmedPivotsOnBar: [],
        waveNodesOnBar: [],
        macroRefAnnotationsOnBar: [],
        activePivotSnapshot: null,
        ...overrides
    };
}

function makeMacroSweepNode(
    id: number,
    barIndex: number,
    timestamp: number,
    price: number,
    dir: 1 | -1,
    microPivotCount: number,
    microFlipCount: number,
    microAligned = true
): StrictCBCWaveNode {
    return {
        id,
        barIndex,
        time: timestamp,
        price,
        type: dir === 1 ? 'high' : 'low',
        confirmedBarIndex: barIndex,
        mode: dir === 1 ? 'TREND_BULL' : 'TREND_BEAR',
        label: dir === 1 ? 'E' : '-E',
        isFlipOrBreak: true,
        isSweepEvent: true,
        isMacroSweep: true,
        macroSweepDir: dir,
        microAligned,
        rangeResolutionState: 'CONFIRMED_SWEEP',
        microPivotCount,
        microFlipCount,
        extRatio: 0.45,
        extZone: 'DEEP'
    };
}

function packOhlc(bars: Array<[number, number, number, number, number]>): Float64Array {
    const out = new Float64Array(bars.length * 6);
    for (let i = 0; i < bars.length; i++) {
        const [t, o, h, l, c] = bars[i];
        out[i * 6] = t;
        out[i * 6 + 1] = o;
        out[i * 6 + 2] = h;
        out[i * 6 + 3] = l;
        out[i * 6 + 4] = c;
        out[i * 6 + 5] = 100;
    }
    return out;
}

const DEFAULT_CFG: StrictCBCWaveTradeConfig = {
    exitMode: 'Fixed 3.0R + BE@1.25R',
    slAtrMult: 1.5,
    tpRMult: 3.0,
    beTriggerR: 1.25,
    feeCostR: 0.05,
    accountBalance: 10000,
    riskPct: 1.0,
    sweepSessionFilter: 'LDN+OVLP (07-16 UTC)',
    onlyZeroMicroFlips: false,
    onlyMicroAligned: true
};

export function runStrictCBCWaveAcceptanceTests(): void {
    const baseMs = 60_000;
    const tGolden = Date.UTC(2026, 0, 2, 12, 0, 0);
    const tLdn = Date.UTC(2026, 0, 2, 8, 0, 0);
    const tAsia = Date.UTC(2026, 0, 2, 3, 0, 0);

    // 1. Range resolution state awareness: PENDING_SWEEP_OR_CONT -> CONFIRMED_SWEEP vs CONFIRMED_CONT + micro counts
    {
        let st = createInitialWaveLabelerState();
        // Establish TREND_BULL: low A=100, high B=120, low C=110, high D=130
        st = stepStrictCBCWaveLabeler(st, makePivot(1, 0, 'low', 100)).nextState;
        st = stepStrictCBCWaveLabeler(st, makePivot(2, 2, 'high', 120)).nextState;
        st = stepStrictCBCWaveLabeler(st, makePivot(3, 4, 'low', 110)).nextState;
        st = stepStrictCBCWaveLabeler(st, makePivot(4, 6, 'high', 130)).nextState;
        assert(st.rangeResolutionState === 'NONE', 'Should start NONE outside range');

        // Bearish MSS -A = 105 (< 110) enters PENDING_SWEEP_OR_CONT
        let res = stepStrictCBCWaveLabeler(st, makePivot(5, 8, 'low', 105));
        st = res.nextState;
        assert(st.inRange === true, 'MSS should enter range');
        assert(st.rangeResolutionState === 'PENDING_SWEEP_OR_CONT', 'MSS should set PENDING_SWEEP_OR_CONT');
        assert(st.microPivotCount === 0 && st.microFlipCount === 0, 'Micro counts reset on range entry');

        // First internal bounce a=120 inside range
        res = stepStrictCBCWaveLabeler(st, makePivot(6, 10, 'high', 120));
        st = res.nextState;
        assert(st.rangeResolutionState === 'PENDING_SWEEP_OR_CONT', 'Internal bounce remains PENDING');
        assert(st.microPivotCount === 1 && st.microFlipCount === 0, 'First internal pivot increments mc to 1');

        // Internal lower low b=112
        res = stepStrictCBCWaveLabeler(st, makePivot(7, 12, 'low', 112));
        st = res.nextState;
        assert(st.microPivotCount === 2 && st.microFlipCount === 0, 'Higher low inside RANGE_BULL has 0 flips');

        // Internal higher high c=125
        res = stepStrictCBCWaveLabeler(st, makePivot(8, 14, 'high', 125));
        st = res.nextState;
        assert(st.microPivotCount === 3 && st.microFlipCount === 0, 'Third internal pivot mc=3 flips=0');

        // Internal flip below b=112 (still >= 105 rangeBot) -> microFlipCount becomes 1
        res = stepStrictCBCWaveLabeler(st, makePivot(9, 16, 'low', 109));
        st = res.nextState;
        assert(st.microFlipCount === 1, `Expected microFlipCount=1 on internal flip, got ${st.microFlipCount}`);

        // Macro Bull Sweep: break above rangeTop=130 -> CONFIRMED_SWEEP, isMacroSweep=true, macroSweepDir=1
        res = stepStrictCBCWaveLabeler(st, makePivot(10, 18, 'high', 135));
        st = res.nextState;
        assert(res.node.rangeResolutionState === 'CONFIRMED_SWEEP', 'Break above rangeTop after bear MSS = CONFIRMED_SWEEP');
        assert(res.node.isMacroSweep === true && res.node.macroSweepDir === 1, 'Bull macro sweep flags set');
        assert(res.node.microAligned === false, 'Bull sweep from RANGE_BEAR prev.mode is NOT micro-aligned');
        assert(res.node.microPivotCount === 4 && res.node.microFlipCount === 1, 'Node captures resolved micro counts');
        assert(st.microPivotCount === 0 && st.microFlipCount === 0, 'State resets micro counts after breakout');

        // Next continuation pivot clears CONFIRMED_SWEEP back to NONE
        res = stepStrictCBCWaveLabeler(st, makePivot(11, 20, 'low', 122));
        st = res.nextState;
        assert(st.rangeResolutionState === 'NONE', 'Non-range trend continuation clears resolution state to NONE');

        // Test CONFIRMED_CONT path: bearish MSS -A = 115 (< 122), bounce a=128, then break BELOW 115 -> CONFIRMED_CONT
        res = stepStrictCBCWaveLabeler(st, makePivot(12, 22, 'low', 115));
        st = res.nextState;
        assert(st.rangeResolutionState === 'PENDING_SWEEP_OR_CONT', 'Second MSS enters PENDING');
        res = stepStrictCBCWaveLabeler(st, makePivot(13, 24, 'high', 128));
        st = res.nextState;
        res = stepStrictCBCWaveLabeler(st, makePivot(14, 26, 'low', 108));
        st = res.nextState;
        assert(res.node.rangeResolutionState === 'CONFIRMED_CONT', 'Break below rangeBot after bear MSS = CONFIRMED_CONT');
        assert(res.node.isMacroSweep === false, 'Continuation breakout is NOT a macro sweep');
    }

    // 2. Session filter + UTC tags
    {
        assert(getUtcSessionTag(tGolden) === 'GOLDEN', '12:00 UTC is GOLDEN');
        assert(getUtcSessionTag(tLdn) === 'LDN', '08:00 UTC is LDN');
        assert(getUtcSessionTag(tAsia) === 'OFF', '03:00 UTC is OFF');
        assert(passesSweepSessionFilter(tGolden, 'GOLDEN (10-16 UTC)') === true, 'GOLDEN passes GOLDEN');
        assert(passesSweepSessionFilter(tLdn, 'GOLDEN (10-16 UTC)') === false, 'LDN fails GOLDEN');
        assert(passesSweepSessionFilter(tLdn, 'LDN+OVLP (07-16 UTC)') === true, 'LDN passes LDN+OVLP');
        assert(passesSweepSessionFilter(tAsia, 'LDN+OVLP (07-16 UTC)') === false, 'OFF fails LDN+OVLP');
        assert(passesSweepSessionFilter(tAsia, 'All 24h') === true, 'OFF passes All 24h');
    }

    // 3. onlyZeroMicroFlips + session filtering + next-bar-open entry
    {
        const bars = packOhlc([
            [tGolden, 100, 102, 99, 101],          // 0: signal (flips=1 -> rejected when onlyZeroMicroFlips=true)
            [tGolden + baseMs, 105, 106, 104, 105],// 1: would enter here if flips=1 allowed
            [tAsia, 100, 101, 99, 100],            // 2: signal in OFF session -> rejected by LDN+OVLP
            [tAsia + baseMs, 101, 102, 100, 101]   // 3
        ]);
        const telem = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 102, 1, 2, 1)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs }),
            makeTelemetry({ barIndex: 2, timestamp: tAsia, waveNodesOnBar: [makeMacroSweepNode(2, 2, tAsia, 101, 1, 2, 0)] }),
            makeTelemetry({ barIndex: 3, timestamp: tAsia + baseMs })
        ];
        const filtered = stepMacroSweepTrades(bars, telem, baseMs, { ...DEFAULT_CFG, onlyZeroMicroFlips: true });
        assert(filtered.activeTrades.length === 0 && filtered.historyTrades.length === 0, 'Both trades should be filtered out');

        const allowed = stepMacroSweepTrades(bars, telem, baseMs, { ...DEFAULT_CFG, onlyZeroMicroFlips: false });
        assert(allowed.activeTrades.length === 1, 'Flips=1 trade allowed when onlyZeroMicroFlips=false');
        assert(allowed.activeTrades[0].entryBar === 1, 'Entry opens at bar i + 1');
        approxEq(allowed.activeTrades[0].entryPrice, 105, 1e-9, 'Entry fills at open[i + 1]');
        approxEq(allowed.activeTrades[0].stopDist, 15, 1e-9, 'SL distance = ATR14 * 1.5 = 15');

        // E5a_MICRO_DIR (onlyMicroAligned) blocks unaligned macro sweeps when true, allows when false
        const unalignedTelem = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 102, 1, 2, 0, false)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs })
        ];
        const e5aBlocked = stepMacroSweepTrades(bars.slice(0, 12), unalignedTelem, baseMs, { ...DEFAULT_CFG, onlyMicroAligned: true });
        assert(e5aBlocked.activeTrades.length === 0 && e5aBlocked.historyTrades.length === 0, 'onlyMicroAligned=true blocks unaligned sweep');
        const e5aAllowed = stepMacroSweepTrades(bars.slice(0, 12), unalignedTelem, baseMs, { ...DEFAULT_CFG, onlyMicroAligned: false });
        assert(e5aAllowed.activeTrades.length === 1, 'onlyMicroAligned=false allows unaligned sweep');
    }

    // 4. Wick-only vs STRICT close-confirmed BE arming + BE exit
    {
        // Signal bar 0 (atr=10 -> stopDist=15 -> SL=85, BE@1.25R=118.75, TP@3.0R=145)
        const barsWick = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 120, 99, 110],      // 1: wick hits 120 (>118.75) but closes 110 (<118.75) -> BE MUST NOT arm!
            [tGolden + 2 * baseMs, 108, 110, 84, 86]    // 2: drops to 84 -> should hit SL (NOT BE!)
        ]);
        const telemWick = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs }),
            makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs })
        ];
        const rWick = stepMacroSweepTrades(barsWick, telemWick, baseMs, DEFAULT_CFG);
        assert(rWick.historyTrades.length === 1, 'Wick test should close 1 trade');
        assert(rWick.historyTrades[0].status === 'SL_HIT', `Wick-only must NOT arm BE; got ${rWick.historyTrades[0].status}`);
        assert(rWick.historyTrades[0].beArmed === false, 'beArmed must remain false on wick-only touch');

        // Close-confirmed BE arming
        const barsClose = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 121, 99, 119],      // 1: closes 119 (>= 118.75) -> BE arms for bar 2!
            [tGolden + 2 * baseMs, 115, 116, 99, 102]   // 2: pulls back through 100 -> BE_HIT!
        ]);
        const rClose = stepMacroSweepTrades(barsClose, telemWick, baseMs, DEFAULT_CFG);
        assert(rClose.historyTrades.length === 1, 'Close-BE test should close 1 trade');
        assert(rClose.historyTrades[0].status === 'BE_HIT', `Close-confirmed should exit BE_HIT; got ${rClose.historyTrades[0].status}`);
        approxEq(rClose.historyTrades[0].exitPrice, 100.75, 1e-9, 'BE exits at fee-adjusted breakeven price');
        approxEq(rClose.historyTrades[0].realizedR, 0, 1e-9, 'BE net R is true 0.00R after feeCostR');

        // Verify cumulative peakR in maxDrawdownR (e.g. +2R, +2R -> peak=4R, then -1R -> dd=1R, -1R -> dd=2R)
        const baseT = rClose.historyTrades[0];
        const ddSummary = computeMacroSweepTradeSummary([], [
            { ...baseT, status: 'TP_HIT', realizedR: 2 },
            { ...baseT, status: 'TP_HIT', realizedR: 2 },
            { ...baseT, status: 'SL_HIT', realizedR: -1 },
            { ...baseT, status: 'SL_HIT', realizedR: -1 }
        ]);
        approxEq(ddSummary.maxDrawdownR, 2, 1e-9, 'maxDrawdownR uses cumulative equity peak');
    }

    // 5. Open-gap precedence + intrabar SL-before-TP
    {
        // Open-gap SL below stopPx
        const barsGap = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 105, 98, 102],
            [tGolden + 2 * baseMs, 80, 150, 79, 148] // Gaps open at 80 <= SL(85), fills at open 80
        ]);
        const telemGap = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs }),
            makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs })
        ];
        const rGap = stepMacroSweepTrades(barsGap, telemGap, baseMs, DEFAULT_CFG);
        assert(rGap.historyTrades[0].status === 'SL_HIT', 'Open gap below SL exits SL_HIT');
        approxEq(rGap.historyTrades[0].exitPrice, 80, 1e-9, 'Open gap fills at open price 80');

        // Intrabar SL-before-TP on ambiguous wide bar
        const barsAmb = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 150, 80, 140] // Both SL(85) and TP(145) hit intrabar -> SL wins
        ]);
        const rAmb = stepMacroSweepTrades(barsAmb, telemGap.slice(0, 2), baseMs, DEFAULT_CFG);
        assert(rAmb.historyTrades[0].status === 'SL_HIT', 'Intrabar tie resolves SL-before-TP');
        approxEq(rAmb.historyTrades[0].exitPrice, 85, 1e-9, 'Intrabar SL fills at stop price 85');
    }

    // 6. Inverse Pivot + 1.5xATR SL exit mode
    {
        const barsInv = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 112, 99, 110],
            [tGolden + 2 * baseMs, 110, 120, 109, 118], // Opposite HIGH pivot confirms here
            [tGolden + 3 * baseMs, 117, 119, 115, 116]  // Exits at open=117
        ]);
        const telemInv = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs }),
            makeTelemetry({
                barIndex: 2,
                timestamp: tGolden + 2 * baseMs,
                confirmedPivotsOnBar: [makePivot(99, 1, 'high', 120)]
            }),
            makeTelemetry({ barIndex: 3, timestamp: tGolden + 3 * baseMs })
        ];
        const rInv = stepMacroSweepTrades(barsInv, telemInv, baseMs, {
            ...DEFAULT_CFG,
            exitMode: 'Inverse Pivot + 1.5xATR SL'
        });
        assert(rInv.historyTrades.length === 1, 'Inverse pivot exits 1 trade');
        assert(rInv.historyTrades[0].status === 'INV_PIVOT_EXIT', `Expected INV_PIVOT_EXIT, got ${rInv.historyTrades[0].status}`);
        approxEq(rInv.historyTrades[0].exitPrice, 117, 1e-9, 'Inverse pivot exits at open[oppConfirmBar + 1]');
        assert(rInv.historyTrades[0].exitBarIndex === 3, 'Exit bar is oppConfirmBar + 1');

        // Export journal markdown sanity check
        const md = exportMacroSweepJournalMarkdown('BTCUSDT', rInv.activeTrades, rInv.historyTrades, rInv.summary, {
            ...DEFAULT_CFG,
            exitMode: 'Inverse Pivot + 1.5xATR SL'
        });
        assert(md.includes('BTCUSDT') && md.includes('INV_PIVOT_EXIT') && md.includes('Summary'), 'Journal markdown contains header, summary, and trade row');
    }

    // 7. GAP_RESET closes open trades cleanly
    {
        const barsDisc = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 105, 99, 104],
            [tGolden + 10 * baseMs, 130, 131, 129, 130] // Gap > baseMs -> closes at prevClose=104
        ]);
        const telemDisc = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs }),
            makeTelemetry({ barIndex: 2, timestamp: tGolden + 10 * baseMs })
        ];
        const rDisc = stepMacroSweepTrades(barsDisc, telemDisc, baseMs, DEFAULT_CFG);
        assert(rDisc.historyTrades.length === 1, 'GAP_RESET closes open trade');
        assert(rDisc.historyTrades[0].status === 'GAP_RESET', 'Status must be GAP_RESET');
        approxEq(rDisc.historyTrades[0].exitPrice, 104, 1e-9, 'GAP_RESET fills at pre-gap close');
    }

    // 8. AlertManager deduplication & silent behavior during calculate(ds)
    {
        const testId = `accept_sweep_${Date.now()}`;
        const first = alertManager.triggerStrictCBCWaveSweepAlert({
            sweepId: testId,
            symbol: 'BTCUSDT',
            dir: 1,
            waveLabel: 'E',
            entryPrice: 50000,
            slPrice: 49500,
            tpPrice: 51500,
            sessionTag: 'GOLDEN',
            microPivotCount: 3,
            microFlipCount: 0,
            isGolden: true,
            vcsRatio360: 1.12,
            silent: true
        });
        const second = alertManager.triggerStrictCBCWaveSweepAlert({
            sweepId: testId,
            symbol: 'BTCUSDT',
            dir: 1,
            waveLabel: 'E',
            entryPrice: 50000,
            slPrice: 49500,
            tpPrice: 51500,
            sessionTag: 'GOLDEN',
            microPivotCount: 3,
            microFlipCount: 0,
            isGolden: true,
            vcsRatio360: 1.12,
            silent: true
        });
        assert(first === true, 'First triggerStrictCBCWaveSweepAlert returns true');
        assert(second === false, 'Duplicate triggerStrictCBCWaveSweepAlert returns false');
        const latestAlert = alertManager.getHistory()[0];
        assert(latestAlert.name.includes('LIVE ENTRY') && latestAlert.name.includes('G★'), 'Golden VCS>=0.85 alert includes LIVE ENTRY and G★');
        assert(latestAlert.waveSweepDetails?.isGolden === true, 'waveSweepDetails.isGolden stored');
        approxEq(latestAlert.waveSweepDetails?.vcsRatio360 ?? 0, 1.12, 1e-9, 'waveSweepDetails.vcsRatio360 stored');

        // Confirm calculate(ds) does NOT emit alerts even with enableSweepAlerts=true
        const ind = new StrictCBCWaveIndicator();
        ind.setParam('enableSweepAlerts', true);
        const ds = new DataStore();
        const histLenBefore = alertManager.getHistory().length;
        const candles: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 40; i++) {
            const p = 100 + Math.sin(i * 0.6) * 5;
            candles.push([
                tGolden + i * baseMs,
                p - 0.5,
                p + 1.5,
                p - 1.5,
                p + 0.5,
                10
            ]);
        }
        ds.interval = '1m';
        ds.setAll(candles);
        ind.calculate(ds);
        assert(alertManager.getHistory().length === histLenBefore, 'calculate(ds) must never trigger live alerts');
        const md = ind.exportTradeJournalMarkdown('BTCUSDT');
        assert(md.includes('Strict CBC Wave MACRO_SWEEP Trade Journal'), 'Indicator journal method returns valid markdown');
        ind.destroy();
    }

    // 9. 1m-only VCS_360 guard, DirEff_10, 4 font params, 2-WAY ↕ legend, and live entry alert seeding
    {
        // DirEff_10 unit checks
        assert(computeDirectionalEfficiency10([100, 101, 102]) === null, 'DirEff_10 null during warmup (<11)');
        const straightUp = Array.from({ length: 11 }, (_, i) => 100 + i * 2);
        approxEq(computeDirectionalEfficiency10(straightUp) ?? -1, 1.0, 1e-9, 'Linear trend has DirEff_10 = 1.0');
        const flat = Array.from({ length: 11 }, () => 100);
        approxEq(computeDirectionalEfficiency10(flat) ?? -1, 0.0, 1e-9, 'Flat series has DirEff_10 = 0.0');

        // Trade filter: missing vcsRatio360 (non-1m) must NOT silently reject trade when minVcsRatio360 > 0
        const barsF = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 102, 99, 101]
        ]);
        const telemNullVcs = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: null, dirEff10: 0.4, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: null, dirEff10: 0.4 })
        ];
        const passNullVcs = stepMacroSweepTrades(barsF, telemNullVcs, baseMs, { ...DEFAULT_CFG, minVcsRatio360: 0.85, maxDirEff10: 0.50 });
        assert(passNullVcs.activeTrades.length === 1, 'Non-1m null vcsRatio360 must NOT be rejected by minVcsRatio360');

        // Low vcsRatio360 on 1m IS rejected by minVcsRatio360
        const telemLowVcs = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 0.60, dirEff10: 0.30, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 0.60, dirEff10: 0.30 })
        ];
        const rejectLowVcs = stepMacroSweepTrades(barsF, telemLowVcs, baseMs, { ...DEFAULT_CFG, minVcsRatio360: 0.85 });
        assert(rejectLowVcs.activeTrades.length === 0 && rejectLowVcs.historyTrades.length === 0, '1m vcsRatio360 < minVcsRatio360 must be rejected');

        // High dirEff10 IS rejected by maxDirEff10
        const telemHighDe = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.2, dirEff10: 0.72, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.2, dirEff10: 0.72 })
        ];
        const rejectHighDe = stepMacroSweepTrades(barsF, telemHighDe, baseMs, { ...DEFAULT_CFG, maxDirEff10: 0.50 });
        assert(rejectHighDe.activeTrades.length === 0 && rejectHighDe.historyTrades.length === 0, 'dirEff10 > maxDirEff10 must be rejected');

        // 1m vs 5m VCS_360 guard directly via stepBar() + locked production defaults check
        const ind = new StrictCBCWaveIndicator();
        assert(ind.getParam<string>('timeframe', '') === '5m', 'timeframe default 5m');
        assert(ind.getParam<string>('largeCandleSplit', '') === '0.40% (Synth3)', 'largeCandleSplit default');
        assert(ind.getParam<string>('sweepLabelMode', '') === 'Continue + Prefix (U, S V, W)', 'sweepLabelMode default');
        assert(ind.getParam<string>('sweepSessionFilter', '') === 'GOLDEN (10-16 UTC)', 'sweepSessionFilter default GOLDEN');
        assert(ind.getParam<boolean>('onlyMicroAligned', true) === false, 'onlyMicroAligned default false (E3_ALL)');
        assert(ind.getParam<boolean>('onlyZeroMicroFlips', true) === false, 'onlyZeroMicroFlips default false');
        assert(
            ind.getParam<string>('indicatorFilterPreset', '') === 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)',
            'indicatorFilterPreset default'
        );
        const presetParam = ind.params.find(p => p.id === 'indicatorFilterPreset');
        assert(
            presetParam !== undefined &&
            Array.isArray(presetParam.options) &&
            presetParam.options.length === 7 &&
            presetParam.options.includes('Off') &&
            presetParam.options.includes('VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)') &&
            presetParam.options.includes('VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)') &&
            presetParam.options.includes('VCS>=0.85 + Absorb Div 30m (PF 2.14)'),
            'indicatorFilterPreset options match spec'
        );
        assert(!ind.params.some(p => p.id === 'minVcsRatio360' || p.id === 'maxDirEff10' || p.id === 'exhaustFilterMode' || p.id === 'cvdFilterMode'), 'Legacy 4 filter params must be removed from this.params');
        const defaultTradeCfg = ind.getTradeConfig();
        approxEq(defaultTradeCfg.minVcsRatio360 ?? 0, 0.85, 1e-9, 'default preset minVcsRatio360 0.85');
        approxEq(defaultTradeCfg.maxDirEff10 ?? 1, 0.0, 1e-9, 'default preset maxDirEff10 0.0');
        assert(defaultTradeCfg.exhaustFilterMode === '<= 85 (PF 1.93, +306R)', 'default preset exhaustFilterMode <= 85');
        assert(defaultTradeCfg.cvdFilterMode === 'Off', 'default preset cvdFilterMode Off');
        assert(ind.getParam<string>('exitMode', '') === 'Fixed 3.0R + BE@1.25R', 'exitMode default');
        approxEq(ind.getParam<number>('slAtrMult', 0), 1.5, 1e-9, 'slAtrMult default 1.5');
        approxEq(ind.getParam<number>('tpRMult', 0), 3.0, 1e-9, 'tpRMult default 3.0');
        approxEq(ind.getParam<number>('beTriggerR', 0), 1.25, 1e-9, 'beTriggerR default 1.25');
        approxEq(ind.getParam<number>('feeCostR', 0), 0.05, 1e-9, 'feeCostR default 0.05');
        assert(ind.getParam<boolean>('highlightGoldenTrades', false) === true, 'highlightGoldenTrades default true');
        assert(ind.getParam<string>('goldenTradeColor', '') === '#D97706', 'goldenTradeColor default #D97706');
        assert(ind.getParam<string>('goldenSniperColor', '') === '#B45309', 'goldenSniperColor default #B45309');
        assert(ind.getParam<string>('goldenHighlightRule', '') === 'Golden 1 & 2 (Session + VCS>=0.85)', 'goldenHighlightRule default');
        assert(ind.getParam<boolean>('showConfirmDiamonds', true) === false, 'showConfirmDiamonds default false');
        assert(ind.getParam<string>('macroExtFormat', '') === 'Ratio Only', 'macroExtFormat default Ratio Only');
        assert(ind.getParam<boolean>('enableSweepAlerts', true) === false, 'enableSweepAlerts default false');
        assert(ind.getParam<number>('macroFontSize', 0) === 13, 'macroFontSize default 13');
        assert(ind.getParam<number>('microFontSize', 0) === 11, 'microFontSize default 11');
        assert(ind.getParam<number>('fib50FontSize', 0) === 10, 'fib50FontSize default 10');
        assert(ind.getParam<number>('tradeFontSize', 0) === 10, 'tradeFontSize default 10');
        assert(ind.getParam<string>('decisionBadgeMode', '') === 'Right-Side Offset', 'decisionBadgeMode default');
        const badgeParam = ind.params.find(p => p.id === 'decisionBadgeMode');
        assert(
            badgeParam !== undefined &&
            Array.isArray(badgeParam.options) &&
            badgeParam.options.join('|') === 'Right-Side Offset|Always in Range|Hide on Micro (a,b..)|Legend Only|Off',
            'decisionBadgeMode options match spec'
        );

        // Non-1m stepBar must keep vcsRatio360 === null even after 365 bars
        const cfg5m = { ...ind.createConfig(), baseIntervalMs: 300_000, zoneIntervalMs: 300_000, expectedBarsPerBucket: 1, isHTF: false };
        let st5 = ind.createInitialTeacherState(cfg5m);
        let last5Vcs: number | null | undefined = undefined;
        let last5De: number | null | undefined = undefined;
        for (let i = 0; i < 365; i++) {
            const p = 100 + i * 0.5;
            const res = ind.stepBar({ time: tGolden + i * 300_000, open: p, high: p + 1, low: p - 1, close: p + 0.5, volume: 100 }, i, st5, cfg5m, false);
            st5 = res.nextState;
            last5Vcs = res.telemetry.vcsRatio360;
            last5De = res.telemetry.dirEff10;
        }
        assert(last5Vcs === null, 'Non-1m stepBar must keep vcsRatio360 === null');
        assert(last5De !== null && last5De !== undefined && last5De > 0.9, 'Non-1m stepBar still computes dirEff10');

        // 1m stepBar computes finite vcsRatio360 after 360 unbroken bars
        const cfg1m = { ...ind.createConfig(), baseIntervalMs: 60_000, zoneIntervalMs: 60_000, expectedBarsPerBucket: 1, isHTF: false };
        let st1 = ind.createInitialTeacherState(cfg1m);
        let vcsAt359: number | null | undefined = undefined;
        let vcsAt360: number | null | undefined = undefined;
        for (let i = 0; i < 362; i++) {
            const p = 100 + Math.sin(i * 0.2) * 2;
            const res = ind.stepBar({ time: tGolden + i * 60_000, open: p, high: p + 1, low: p - 1, close: p + 0.2, volume: 100 + (i === 360 ? 50 : 0) }, i, st1, cfg1m, false);
            st1 = res.nextState;
            if (i === 359) vcsAt359 = res.telemetry.vcsRatio360;
            if (i === 360) vcsAt360 = res.telemetry.vcsRatio360;
        }
        assert(vcsAt359 === null, '1m vcsRatio360 is null before 360 unbroken prior bars');
        assert(vcsAt360 !== null && vcsAt360 !== undefined && vcsAt360 > 1.0, `1m vcsRatio360 should be valid > 1.0 at bar 360; got ${vcsAt360}`);

        // Verify 2-WAY ↕ wording (never PENDING 48/52) when inRange + VCS: N/A (1m only) on non-1m
        const dsRange = new DataStore();
        const rangeBars: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 20; i++) {
            rangeBars.push([tGolden + i * baseMs, 100, 102, 98, 100, 100]);
        }
        dsRange.interval = '1m';
        dsRange.setAll(rangeBars);
        ind.calculate(dsRange);
        (ind as any).inRangeFlags[19] = 1;
        const val = ind.getValueAt(19, dsRange, false, 0x334155);
        assert(val.valueStr.includes('2-WAY ↕ 48/52') && !val.valueStr.includes('PENDING 48/52'), `Legend must use 2-WAY ↕ 48/52; got ${val.valueStr}`);
        assert(!val.valueStr.includes('N/A (1m only)'), `1m legend must not show N/A (1m only); got ${val.valueStr}`);

        const ds5m = new DataStore();
        ds5m.interval = '5m';
        ds5m.setAll(rangeBars.map((b, i) => [tGolden + i * 300_000, b[1], b[2], b[3], b[4], b[5]]));
        ind.calculate(ds5m);
        const val5 = ind.getValueAt(19, ds5m, false, 0x334155);
        assert(val5.valueStr.includes('1m Filters: BYPASSED (VCS>=0.85 + EX14<=85 (PF 1.93, +306R))'), `Non-1m legend with active 1m filters must show 1m Filters: BYPASSED with preset; got ${val5.valueStr}`);
        ind.updateParams({ indicatorFilterPreset: 'Off' });
        const offCfg = ind.getTradeConfig();
        assert(
            offCfg.minVcsRatio360 === 0 && offCfg.maxDirEff10 === 0 && offCfg.exhaustFilterMode === 'Off' && offCfg.cvdFilterMode === 'Off',
            'indicatorFilterPreset Off must resolve all 4 internal filters to 0 / Off'
        );
        const val5Off = ind.getValueAt(19, ds5m, false, 0x334155);
        assert(val5Off.valueStr.includes('VCS: N/A (1m only)'), `Non-1m legend with 1m filters Off must show VCS: N/A (1m only); got ${val5Off.valueStr}`);
        ind.updateParams({ indicatorFilterPreset: 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)' });
        dsRange.interval = '1m';
        ind.calculate(dsRange);

        // Verify calculate(ds) seeds dedup set and update(ds, false) does NOT re-alert seeded trades
        ind.setParam('enableSweepAlerts', true);
        const seededId = `seeded_${Date.now()}`;
        (ind as any).recordAlertedSweepKey(seededId);
        assert((ind as any).lastAlertedSweepKeys.has(seededId), 'recordAlertedSweepKey stores sweepId');
        const oldHistLen = alertManager.getHistory().length;
        (ind as any).activeTrades = [{
            id: 't1', sweepId: seededId, setupKind: 'MACRO_SWEEP', dir: 1, waveLabel: 'E',
            signalBar: 18, signalTime: rangeBars[18][0], entryBar: 19, entryTime: rangeBars[19][0],
            entryPrice: 100, slPrice: 95, tpPrice: 115, bePrice: 100.25, stopDist: 5, atr14: 3.33,
            beArmed: false, beArmedBar: -1, isPendingEntry: false, sessionTag: 'GOLDEN',
            isGolden: true, microAligned: true, vcsRatio360: 1.1, dirEff10: 0.3, microPivotCount: 1, microFlipCount: 0,
            extRatio: 0.5, extZone: 'DEEP', unrealizedR: 0, mfeR: 0, maeR: 0,
            dirExhaust14: null, dirCvd20: null, qualityScore: 1
        }];
        ind.calculate(dsRange);
        ind.update(dsRange, true);
        assert(alertManager.getHistory().length === oldHistLen, 'Seeded trade must not fire alert on update()');

        ind.destroy();
    }

    // 10. Golden Rule 1 (G1★) vs Golden Rule 2 Sniper (G2★★) classification & microAligned propagation
    {
        const defaultRule = 'Golden 1 & 2 (Session + VCS>=0.85)' as const;

        // G1★: 10-16U (GOLDEN) + VCS >= 0.85, unaligned
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.90, microAligned: false }, defaultRule) === 'G1',
            '10-16U + VCS>=0.85 (unaligned) must be G1★'
        );
        // G2★★: 10-16U (GOLDEN) + VCS >= 0.85 + E5a micro-aligned
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.90, microAligned: true }, defaultRule) === 'G2',
            '10-16U + VCS>=0.85 + E5a must be G2★★'
        );
        // G2★★: 07-10U (LDN) + VCS >= 0.85 + E5a micro-aligned
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'LDN', vcsRatio360: 0.85, microAligned: true }, defaultRule) === 'G2',
            '07-10U + VCS>=0.85 + E5a must be G2★★'
        );
        // LDN without E5a is NOT Golden
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'LDN', vcsRatio360: 1.20, microAligned: false }, defaultRule) === 'NONE',
            '07-10U without E5a must be NONE'
        );
        // 10-16U with VCS = 0.50 on 1m MUST NOT be Golden under default rule
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.50, microAligned: false }, defaultRule) === 'NONE',
            '10-16U with VCS=0.50 on 1m must NOT be Golden (unaligned)'
        );
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.50, microAligned: true }, defaultRule) === 'NONE',
            '10-16U with VCS=0.50 on 1m must NOT be Golden (aligned)'
        );
        // Non-1m (vcsRatio360 === null) treats vcsPass = true
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: null, microAligned: false }, defaultRule) === 'G1',
            'Non-1m null VCS in 10-16U (unaligned) highlights as G1★'
        );
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'LDN', vcsRatio360: null, microAligned: true }, defaultRule) === 'G2',
            'Non-1m null VCS in 07-10U (aligned) highlights as G2★★'
        );
        // OFF session is never Golden even with high VCS + E5a
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'OFF', vcsRatio360: 2.0, microAligned: true }, defaultRule) === 'NONE',
            'OFF session is always NONE'
        );
        // Alternate rules
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.90, microAligned: true }, 'Golden 1 Only (10-16U + VCS)') === 'G1',
            'Golden 1 Only maps aligned 10-16U + VCS to G1'
        );
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'LDN', vcsRatio360: 0.90, microAligned: true }, 'Golden 1 Only (10-16U + VCS)') === 'NONE',
            'Golden 1 Only excludes LDN'
        );
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.90, microAligned: false }, 'Golden 2 Only (07-16U + VCS + E5a)') === 'NONE',
            'Golden 2 Only excludes unaligned GOLDEN'
        );
        assert(
            classifyStrictCBCGoldenTier({ sessionTag: 'GOLDEN', vcsRatio360: 0.50, microAligned: false }, 'Session Time Only (10-16U)') === 'G1',
            'Session Time Only highlights 10-16U regardless of VCS'
        );

        // Verify microAligned propagates from StrictCBCWaveNode -> ActiveTrade & HistoryTrade & journal markdown
        const barsProp = packOhlc([
            [tGolden, 100, 101, 99, 100],          // 0: aligned signal -> G2★★
            [tGolden + baseMs, 100, 150, 99, 148], // 1: TP hit closes trade 1
            [tLdn, 100, 101, 99, 100],             // 2: unaligned LDN signal -> NONE
            [tLdn + baseMs, 100, 102, 99, 101]     // 3: active trade 2
        ]);
        const telemProp = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0, true)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [makeMacroSweepNode(2, 2, tLdn, 101, 1, 1, 0, false)] }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const propRes = stepMacroSweepTrades(barsProp, telemProp, baseMs, {
            ...DEFAULT_CFG,
            sweepSessionFilter: 'All 24h',
            onlyMicroAligned: false,
            minVcsRatio360: 0
        });
        assert(propRes.historyTrades.length === 1 && propRes.historyTrades[0].microAligned === true, 'historyTrades[0].microAligned must be true');
        assert(propRes.activeTrades.length === 1 && propRes.activeTrades[0].microAligned === false, 'activeTrades[0].microAligned must be false');
        const mdProp = exportMacroSweepJournalMarkdown('BTCUSDT', propRes.activeTrades, propRes.historyTrades, propRes.summary, {
            ...DEFAULT_CFG,
            sweepSessionFilter: 'All 24h',
            onlyMicroAligned: false,
            minVcsRatio360: 0
        });
        assert(mdProp.includes('GOLDEN G2★★'), 'Journal markdown marks aligned GOLDEN VCS>=0.85 trade as GOLDEN G2★★');
    }

    // 11. Warning-only wick-rejection classification (56-77% REV), MAC_SWEEP exclusion, legend display & zero trade impact
    {
        // a) Bearish MAC_BRK (-C < -A) WICK_ONLY: pivotClose >= -A -> evKind='MAC_BRK', bodyClosedPastRef=false, isWickRejection=true, wickRevPct=66
        let stBear = createInitialWaveLabelerState();
        stBear = stepStrictCBCWaveLabeler(stBear, makePivot(1, 0, 'high', 120), undefined, 118).nextState; // -A = 120
        stBear = stepStrictCBCWaveLabeler(stBear, makePivot(2, 2, 'low', 100), undefined, 102).nextState;  // -B = 100 (Wait: first low sets lastMacroLow = 100)
        stBear = stepStrictCBCWaveLabeler(stBear, makePivot(3, 4, 'high', 115), undefined, 112).nextState; // -B = 115
        const bearWickRes = stepStrictCBCWaveLabeler(stBear, makePivot(4, 6, 'low', 95), undefined, 100);  // -C = 95 < 100, close=100 >= 100
        assert(bearWickRes.node.evKind === 'MAC_BRK', `Expected MAC_BRK on -C break, got ${bearWickRes.node.evKind}`);
        assert(bearWickRes.node.bodyClosedPastRef === false, '-C with close=100 >= 100 must set bodyClosedPastRef=false');
        assert(bearWickRes.node.isWickRejection === true, '-C WICK_ONLY must set isWickRejection=true');
        assert(bearWickRes.node.wickRevPct === 66, `Expected wickRevPct=66 for MAC_BRK, got ${bearWickRes.node.wickRevPct}`);

        // b) Bullish MAC_BRK (C > A) BODY_CLOSE: pivotClose > A -> bodyClosedPastRef=true, isWickRejection=false, wickRevPct=null
        let stBull = createInitialWaveLabelerState();
        stBull = stepStrictCBCWaveLabeler(stBull, makePivot(1, 0, 'low', 100), undefined, 102).nextState;  // A = 100
        stBull = stepStrictCBCWaveLabeler(stBull, makePivot(2, 2, 'high', 120), undefined, 118).nextState; // B = 120
        stBull = stepStrictCBCWaveLabeler(stBull, makePivot(3, 4, 'low', 110), undefined, 112).nextState;  // C = 110 (pullback)
        const bullBodyRes = stepStrictCBCWaveLabeler(stBull, makePivot(4, 6, 'high', 128), undefined, 125);// D = 128 > 120, close=125 > 120
        assert(bullBodyRes.node.evKind === 'MAC_BRK', `Expected MAC_BRK on bull break, got ${bullBodyRes.node.evKind}`);
        assert(bullBodyRes.node.bodyClosedPastRef === true, 'Bull break with close=125 > 120 must set bodyClosedPastRef=true');
        assert(bullBodyRes.node.isWickRejection === false, 'BODY_CLOSE must set isWickRejection=false');
        assert(bullBodyRes.node.wickRevPct === null, 'BODY_CLOSE must set wickRevPct=null');

        // c) MAC_MSS WICK_ONLY -> 65%
        const mssWickRes = stepStrictCBCWaveLabeler(bullBodyRes.nextState, makePivot(5, 8, 'low', 104), undefined, 112); // -A = 104 < 110, close=112 >= 110
        assert(mssWickRes.node.evKind === 'MAC_MSS', `Expected MAC_MSS, got ${mssWickRes.node.evKind}`);
        assert(mssWickRes.node.bodyClosedPastRef === false, 'MAC_MSS WICK_ONLY bodyClosedPastRef=false');
        assert(mssWickRes.node.isWickRejection === true && mssWickRes.node.wickRevPct === 65, 'MAC_MSS WICK_ONLY must be 65%');

        // d) MIC_BRK WICK_ONLY -> 77%, MIC_FLIP WICK_ONLY -> 60%, MIC_SWEEP WICK_ONLY -> 62%
        let stMic = mssWickRes.nextState;
        stMic = stepStrictCBCWaveLabeler(stMic, makePivot(6, 10, 'high', 120), undefined, 119).nextState; // a = 120
        stMic = stepStrictCBCWaveLabeler(stMic, makePivot(7, 12, 'low', 112), undefined, 113).nextState;  // b = 112
        const micBrkRes = stepStrictCBCWaveLabeler(stMic, makePivot(8, 14, 'high', 125), undefined, 119); // c = 125 > 120, close=119 <= 120
        assert(micBrkRes.node.evKind === 'MIC_BRK', `Expected MIC_BRK, got ${micBrkRes.node.evKind}`);
        assert(micBrkRes.node.isWickRejection === true && micBrkRes.node.wickRevPct === 77, 'MIC_BRK WICK_ONLY must be 77%');

        const micFlipRes = stepStrictCBCWaveLabeler(micBrkRes.nextState, makePivot(9, 16, 'low', 109), undefined, 114); // flip < 112, close=114 >= 112
        assert(micFlipRes.node.evKind === 'MIC_FLIP', `Expected MIC_FLIP, got ${micFlipRes.node.evKind}`);
        assert(micFlipRes.node.isWickRejection === true && micFlipRes.node.wickRevPct === 60, 'MIC_FLIP WICK_ONLY must be 60%');

        const micSweepRes = stepStrictCBCWaveLabeler(micFlipRes.nextState, makePivot(10, 18, 'high', 127), undefined, 123); // s a > 125, close=123 <= 125
        assert(micSweepRes.node.evKind === 'MIC_SWEEP', `Expected MIC_SWEEP, got ${micSweepRes.node.evKind}`);
        assert(micSweepRes.node.isWickRejection === true && micSweepRes.node.wickRevPct === 62, 'MIC_SWEEP WICK_ONLY must be 62%');

        // e) MAC_SWEEP WICK_ONLY -> bodyClosedPastRef=false, isWickRejection=false, wickRevPct=null (NEVER warned!)
        const macSweepWickRes = stepStrictCBCWaveLabeler(micSweepRes.nextState, makePivot(11, 20, 'high', 135), undefined, 126); // > rangeTop(128), close=126 <= 128
        assert(macSweepWickRes.node.evKind === 'MAC_SWEEP', `Expected MAC_SWEEP, got ${macSweepWickRes.node.evKind}`);
        assert(macSweepWickRes.node.bodyClosedPastRef === false, 'MAC_SWEEP WICK_ONLY must set bodyClosedPastRef=false');
        assert(macSweepWickRes.node.isWickRejection === false, 'MAC_SWEEP must NEVER set isWickRejection=true');
        assert(macSweepWickRes.node.wickRevPct === null, 'MAC_SWEEP must NEVER set wickRevPct');

        // f) Params defaults, getValueAt() legend warning, and zero impact on trade outcomes & Golden tiers
        const ind = new StrictCBCWaveIndicator();
        assert(ind.getParam<boolean>('showWickRevWarnings', false) === true, 'showWickRevWarnings default true');
        assert(ind.getParam<number>('wickWarningMinPct', 0) === 60, 'wickWarningMinPct default 60');

        const dsWarn = new DataStore();
        const warnBars: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 20; i++) {
            warnBars.push([tGolden + i * baseMs, 100, 102, 98, 100, 100]);
        }
        dsWarn.interval = '1m';
        dsWarn.setAll(warnBars);
        ind.calculate(dsWarn);
        (ind as any).isWickRejectionFlags[19] = 1;
        (ind as any).wickRevPcts[19] = 66;
        const valWarn = ind.getValueAt(19, dsWarn, false, 0x334155);
        assert(valWarn.valueStr.includes('▼ ⚠ WICK REJ (~66% REV)'), `Legend missing high wick warning arrow; got ${valWarn.valueStr}`);
        (ind as any).isWickRejectionFlags[19] = -1;
        const valWarnLow = ind.getValueAt(19, dsWarn, false, 0x334155);
        assert(valWarnLow.valueStr.includes('▲ ⚠ WICK REJ (~66% REV)'), `Legend missing low wick warning arrow; got ${valWarnLow.valueStr}`);
        (ind as any).isWickRejectionFlags[19] = 1;
        ind.setParam('wickWarningMinPct', 70);
        const valSuppressed = ind.getValueAt(19, dsWarn, false, 0x334155);
        assert(!valSuppressed.valueStr.includes('WICK REJ'), 'wickWarningMinPct=70 suppresses 66% warning');

        // Trade outputs & Golden (G1★ / G2★★) counts are identical with or without wick rejection metadata
        const barsSame = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 150, 99, 148],
            [tLdn, 100, 101, 99, 100],
            [tLdn + baseMs, 100, 102, 99, 101]
        ]);
        const nodeBaseA = makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0, true);
        const nodeBaseB = makeMacroSweepNode(2, 2, tLdn, 101, 1, 1, 0, false);
        const telemPlain = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [nodeBaseA] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [nodeBaseB] }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const telemWithWick = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [{ ...nodeBaseA, evKind: 'MAC_SWEEP', bodyClosedPastRef: false, isWickRejection: false, wickRevPct: null }] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [{ ...nodeBaseB, evKind: 'MAC_SWEEP', bodyClosedPastRef: false, isWickRejection: true, wickRevPct: 77 }] }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const tradeCfgAll = { ...DEFAULT_CFG, sweepSessionFilter: 'All 24h' as const, onlyMicroAligned: false, minVcsRatio360: 0 };
        const resPlain = stepMacroSweepTrades(barsSame, telemPlain, baseMs, tradeCfgAll);
        const resWick = stepMacroSweepTrades(barsSame, telemWithWick, baseMs, tradeCfgAll);
        assert(JSON.stringify(resPlain) === JSON.stringify(resWick), 'Trade outputs and Golden classifications must be 100% identical regardless of wick-rejection fields');

        // Verify non-blocking AlertManager warning dedup (silent=true so tests don't spawn toasts)
        const warnId = 900000 + Math.floor(Math.random() * 10000);
        const w1 = alertManager.triggerStrictCBCWaveWickWarning({
            nodeId: warnId, symbol: 'BTCUSDT', dir: 1, waveLabel: 'C', evKind: 'MAC_BRK', wickRevPct: 66, price: 50000, silent: true
        });
        const w2 = alertManager.triggerStrictCBCWaveWickWarning({
            nodeId: warnId, symbol: 'BTCUSDT', dir: 1, waveLabel: 'C', evKind: 'MAC_BRK', wickRevPct: 66, price: 50000, silent: true
        });
        assert(w1 === true && w2 === false, 'triggerStrictCBCWaveWickWarning deduplicates per nodeId');
        ind.destroy();
    }

    // 12. Warning-only Failed-Extreme pivots (MAC_HL 64%/54% S, MAC_LH 67%/53% S, MIC_HL 84%, MIC_LH 80%), ▲/▼ arrows, Sweep-Watch line & zero trade impact
    {
        // a) TREND_BEAR MAC_HL (-E >= -C): bounce=64, target=lastMacroHigh (-D), isWickRejection=false, failedTargetBar/Px/Kind set & cleared
        let stBearFe = createInitialWaveLabelerState();
        stBearFe = stepStrictCBCWaveLabeler(stBearFe, makePivot(1, 0, 'high', 120), undefined, 118).nextState; // -A = 120
        stBearFe = stepStrictCBCWaveLabeler(stBearFe, makePivot(2, 2, 'low', 100), undefined, 102).nextState;  // -B = 100
        stBearFe = stepStrictCBCWaveLabeler(stBearFe, makePivot(3, 4, 'high', 115), undefined, 112).nextState; // -C = 115
        stBearFe = stepStrictCBCWaveLabeler(stBearFe, makePivot(4, 6, 'low', 95), undefined, 94).nextState;    // -D = 95 (< 100)
        stBearFe = stepStrictCBCWaveLabeler(stBearFe, makePivot(5, 8, 'high', 110), undefined, 108).nextState; // -D high = 110 (bar 8, lastMacroHigh = 110)
        const macHlRes = stepStrictCBCWaveLabeler(stBearFe, makePivot(6, 10, 'low', 98), undefined, 99);       // -E = 98 >= 95
        assert(macHlRes.node.failedExtremeKind === 'MAC_HL', `Expected MAC_HL, got ${macHlRes.node.failedExtremeKind}`);
        assert(macHlRes.node.failedExtremeBouncePct === 64, `Expected bouncePct=64, got ${macHlRes.node.failedExtremeBouncePct}`);
        assert(macHlRes.node.failedExtremeTargetPx === 110, `Expected targetPx=110 (-D), got ${macHlRes.node.failedExtremeTargetPx}`);
        assert(macHlRes.node.isWickRejection === false, 'MAC_HL must leave isWickRejection=false');
        assert(
            macHlRes.nextState.failedSweepKind === 'MAC_HL' &&
            macHlRes.nextState.failedTargetBar === 8 &&
            macHlRes.nextState.failedTargetPx === 110,
            'MAC_HL must arm failedSweepKind/failedTargetBar/failedTargetPx on -D'
        );
        // Clearing test 1: breaking -D (Bullish MSS opens inRange) clears activeFailedWatch
        const clearOnD = stepStrictCBCWaveLabeler(macHlRes.nextState, makePivot(7, 12, 'high', 114), undefined, 115);
        assert(
            clearOnD.nextState.failedSweepKind === null && clearOnD.nextState.failedTargetBar === null && clearOnD.nextState.failedTargetPx === null,
            'Breaking -D (MSS) must clear failedTargetBar/Px/Kind'
        );
        // Clearing test 2: breaking below -E (MAC_BRK continuation) clears activeFailedWatch
        const clearOnE = stepStrictCBCWaveLabeler(macHlRes.nextState, makePivot(8, 12, 'low', 92), undefined, 91);
        assert(
            clearOnE.nextState.failedSweepKind === null && clearOnE.nextState.failedTargetBar === null && clearOnE.nextState.failedTargetPx === null,
            'Breaking below -E (MAC_BRK) must clear failedTargetBar/Px/Kind'
        );

        // b) TREND_BULL MAC_LH (E <= C): bounce=67, target=lastMacroLow (D), isWickRejection=false
        let stBullFe = createInitialWaveLabelerState();
        stBullFe = stepStrictCBCWaveLabeler(stBullFe, makePivot(1, 0, 'low', 100), undefined, 102).nextState;  // A = 100
        stBullFe = stepStrictCBCWaveLabeler(stBullFe, makePivot(2, 2, 'high', 120), undefined, 118).nextState; // B = 120
        stBullFe = stepStrictCBCWaveLabeler(stBullFe, makePivot(3, 4, 'low', 110), undefined, 112).nextState;  // C = 110
        stBullFe = stepStrictCBCWaveLabeler(stBullFe, makePivot(4, 6, 'high', 128), undefined, 129).nextState; // D = 128 (> 120)
        stBullFe = stepStrictCBCWaveLabeler(stBullFe, makePivot(5, 8, 'low', 116), undefined, 118).nextState;  // lastMacroLow = 116 (bar 8)
        const macLhRes = stepStrictCBCWaveLabeler(stBullFe, makePivot(6, 10, 'high', 124), undefined, 122);    // E = 124 <= 128
        assert(macLhRes.node.failedExtremeKind === 'MAC_LH', `Expected MAC_LH, got ${macLhRes.node.failedExtremeKind}`);
        assert(macLhRes.node.failedExtremeBouncePct === 67, `Expected bouncePct=67, got ${macLhRes.node.failedExtremeBouncePct}`);
        assert(macLhRes.node.failedExtremeTargetPx === 116, `Expected targetPx=116 (D), got ${macLhRes.node.failedExtremeTargetPx}`);
        assert(macLhRes.node.isWickRejection === false, 'MAC_LH must leave isWickRejection=false');
        assert(
            macLhRes.nextState.failedSweepKind === 'MAC_LH' &&
            macLhRes.nextState.failedTargetBar === 8 &&
            macLhRes.nextState.failedTargetPx === 116,
            'MAC_LH must arm failedSweepKind/failedTargetBar/failedTargetPx on D'
        );

        // c) RANGE_BULL MIC_LH (e <= c): bounce=80, target=lastRangeLow
        let stRangeBull = stepStrictCBCWaveLabeler(stBullFe, makePivot(7, 12, 'low', 105), undefined, 104).nextState; // Bearish MSS (-A < 110) -> inRange [105, 128]
        stRangeBull = stepStrictCBCWaveLabeler(stRangeBull, makePivot(8, 14, 'high', 120), undefined, 119).nextState; // a = 120 (RANGE_BULL)
        stRangeBull = stepStrictCBCWaveLabeler(stRangeBull, makePivot(9, 16, 'low', 112), undefined, 113).nextState;  // b = 112 (lastRangeLow = 112)
        stRangeBull = stepStrictCBCWaveLabeler(stRangeBull, makePivot(10, 18, 'high', 124), undefined, 125).nextState;// c = 124 (> 120, lastRangeHigh = 124)
        stRangeBull = stepStrictCBCWaveLabeler(stRangeBull, makePivot(11, 20, 'low', 115), undefined, 116).nextState; // d = 115 (lastRangeLow = 115)
        const micLhRes = stepStrictCBCWaveLabeler(stRangeBull, makePivot(12, 22, 'high', 122), undefined, 121);       // e = 122 <= 124
        assert(micLhRes.node.failedExtremeKind === 'MIC_LH', `Expected MIC_LH, got ${micLhRes.node.failedExtremeKind}`);
        assert(micLhRes.node.failedExtremeBouncePct === 80, `Expected bouncePct=80, got ${micLhRes.node.failedExtremeBouncePct}`);
        assert(micLhRes.node.failedExtremeTargetPx === 115, `Expected targetPx=115, got ${micLhRes.node.failedExtremeTargetPx}`);
        assert(micLhRes.node.isWickRejection === false, 'MIC_LH must leave isWickRejection=false');

        // d) RANGE_BEAR MIC_HL (-e >= -c): bounce=84, target=lastRangeHigh
        let stRangeBear = stepStrictCBCWaveLabeler(micLhRes.nextState, makePivot(13, 24, 'low', 110), undefined, 109).nextState; // flip < 115 -> RANGE_BEAR (lastRangeLow = 110, lastRangeHigh = 122)
        stRangeBear = stepStrictCBCWaveLabeler(stRangeBear, makePivot(14, 26, 'high', 119), undefined, 118).nextState;           // lastRangeHigh = 119
        const micHlRes = stepStrictCBCWaveLabeler(stRangeBear, makePivot(15, 28, 'low', 113), undefined, 114);                   // -e = 113 >= 110
        assert(micHlRes.node.failedExtremeKind === 'MIC_HL', `Expected MIC_HL, got ${micHlRes.node.failedExtremeKind}`);
        assert(micHlRes.node.failedExtremeBouncePct === 84, `Expected bouncePct=84, got ${micHlRes.node.failedExtremeBouncePct}`);
        assert(micHlRes.node.failedExtremeTargetPx === 119, `Expected targetPx=119, got ${micHlRes.node.failedExtremeTargetPx}`);
        assert(micHlRes.node.isWickRejection === false, 'MIC_HL must leave isWickRejection=false');

        // e) Param defaults, getValueAt() legend strings with ▲/▼ arrows & toggle suppression
        const indFe = new StrictCBCWaveIndicator();
        assert(indFe.getParam<boolean>('showFailedExtremeWarnings', false) === true, 'showFailedExtremeWarnings default true');
        assert(indFe.getParam<boolean>('showSweepWatchLine', false) === true, 'showSweepWatchLine default true');
        const dsFe = new DataStore();
        const feBars: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 10; i++) {
            feBars.push([tGolden + i * baseMs, 100, 102, 98, 100, 100]);
        }
        dsFe.interval = '1m';
        dsFe.setAll(feBars);
        indFe.calculate(dsFe);
        (indFe as any).failedExtremeKindCodes[9] = 1; // MAC_HL
        (indFe as any).failedExtremeBouncePcts[9] = 64;
        assert(indFe.getValueAt(9, dsFe, false, 0x334155).valueStr.includes('▲ ⚠ HL 64%→-D (54% S)'), 'Legend missing MAC_HL warning');
        (indFe as any).failedExtremeKindCodes[9] = 2; // MAC_LH
        (indFe as any).failedExtremeBouncePcts[9] = 67;
        assert(indFe.getValueAt(9, dsFe, false, 0x334155).valueStr.includes('▼ ⚠ LH 67%→D (53% S)'), 'Legend missing MAC_LH warning');
        (indFe as any).failedExtremeKindCodes[9] = 3; // MIC_HL
        (indFe as any).failedExtremeBouncePcts[9] = 84;
        assert(indFe.getValueAt(9, dsFe, false, 0x334155).valueStr.includes('▲ ⚠ mHL 84%→-d (~50% S)'), 'Legend missing MIC_HL warning');
        (indFe as any).failedExtremeKindCodes[9] = 4; // MIC_LH
        (indFe as any).failedExtremeBouncePcts[9] = 80;
        assert(indFe.getValueAt(9, dsFe, false, 0x334155).valueStr.includes('▼ ⚠ mLH 80%→d (~50% S)'), 'Legend missing MIC_LH warning');
        indFe.setParam('showFailedExtremeWarnings', false);
        assert(!indFe.getValueAt(9, dsFe, false, 0x334155).valueStr.includes('S)'), 'showFailedExtremeWarnings=false suppresses legend');

        // activeFailedWatch populated from telemetry and cleared on reset()
        (indFe as any).getCachedTelemetry = () => [
            makeTelemetry({ barIndex: 9, timestamp: tGolden + 9 * baseMs, failedSweepKind: 'MAC_HL', failedTargetSnapshot: { barIndex: 6 }, failedTargetPx: 110 })
        ];
        (indFe as any).syncChartArraysFromTelemetry(dsFe);
        assert(
            indFe.activeFailedWatch !== null &&
            indFe.activeFailedWatch.kind === 'MAC_HL' &&
            indFe.activeFailedWatch.targetBar === 6 &&
            indFe.activeFailedWatch.targetPx === 110 &&
            indFe.activeFailedWatch.breakPct === 64 &&
            indFe.activeFailedWatch.sweepPct === 54,
            'activeFailedWatch must expose 64%/54% MAC_HL watch metadata'
        );
        indFe.reset();
        assert(indFe.activeFailedWatch === null, 'reset() must clear activeFailedWatch');

        // f) Zero impact on trade outcomes & G1★ / G2★★ Golden tiers
        const barsFe = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 150, 99, 148],
            [tLdn, 100, 101, 99, 100],
            [tLdn + baseMs, 100, 102, 99, 101]
        ]);
        const nodeFeA = makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0, true);
        const nodeFeB = makeMacroSweepNode(2, 2, tLdn, 101, 1, 1, 0, false);
        const telemFePlain = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [nodeFeA] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [nodeFeB] }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const telemFeAnnotated = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [{ ...nodeFeA, failedExtremeKind: 'MAC_HL', failedExtremeBouncePct: 64, failedExtremeTargetPx: 110 }] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [{ ...nodeFeB, failedExtremeKind: 'MAC_LH', failedExtremeBouncePct: 67, failedExtremeTargetPx: 95 }] }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const cfgFe = { ...DEFAULT_CFG, sweepSessionFilter: 'All 24h' as const, onlyMicroAligned: false, minVcsRatio360: 0 };
        const resFePlain = stepMacroSweepTrades(barsFe, telemFePlain, baseMs, cfgFe);
        const resFeAnnotated = stepMacroSweepTrades(barsFe, telemFeAnnotated, baseMs, cfgFe);
        assert(JSON.stringify(resFePlain) === JSON.stringify(resFeAnnotated), 'Trade outputs and Golden tiers must be 100% identical with failed-extreme fields');

        // g) Non-blocking AlertManager warning dedup (silent=true)
        const feWarnId = 950000 + Math.floor(Math.random() * 10000);
        const fe1 = alertManager.triggerStrictCBCWaveFailedExtremeWarning({
            nodeId: feWarnId, symbol: 'BTCUSDT', kind: 'MAC_HL', waveLabel: '-E', bouncePct: 64, targetPx: 51000, price: 49500, silent: true
        });
        const fe2 = alertManager.triggerStrictCBCWaveFailedExtremeWarning({
            nodeId: feWarnId, symbol: 'BTCUSDT', kind: 'MAC_HL', waveLabel: '-E', bouncePct: 64, targetPx: 51000, price: 49500, silent: true
        });
        assert(fe1 === true && fe2 === false, 'triggerStrictCBCWaveFailedExtremeWarning deduplicates per nodeId');
        indFe.destroy();
    }

    // =========================================================================
    // 13. Instant Causal -E / E Candle-Close Break Badge, Watch Line & Alert
    // =========================================================================
    {
        const tCb0 = Date.UTC(2026, 10, 10, 12, 0, 0);
        const indCb = new StrictCBCWaveIndicator();
        indCb.setParam('timeframe', '5m');
        indCb.setParam('largeCandleSplit', 'Off');

        // Helper: verify export column exists
        const exportCols = indCb.getExportSpec().columns;
        const cbCol = exportCols.find(c => c.name === 'failed_close_break_kind');
        assert(Boolean(cbCol && cbCol.nullable === true), 'Export spec must include nullable failed_close_break_kind column');
        assert(indCb.getParam<boolean>('showFailedCloseBreakBadges', false) === true, 'showFailedCloseBreakBadges default must be true');

        // a) MAC_HL (-E >= -C): first 5m bucket closing < -E fires CLOSE_BELOW_HL (82%/73%) BEFORE -G confirms, strictly once
        let stBearCb = createInitialWaveLabelerState();
        stBearCb = stepStrictCBCWaveLabeler(stBearCb, makePivot(1, 0, 'high', 120), undefined, 119).nextState; // -A
        stBearCb = stepStrictCBCWaveLabeler(stBearCb, makePivot(2, 2, 'low', 100), undefined, 99).nextState;   // -B (-C_prev = 100)
        stBearCb = stepStrictCBCWaveLabeler(stBearCb, makePivot(3, 4, 'high', 110), undefined, 109).nextState; // -C_high
        stBearCb = stepStrictCBCWaveLabeler(stBearCb, makePivot(4, 6, 'low', 90), undefined, 89).nextState;    // -C = 90
        stBearCb = stepStrictCBCWaveLabeler(stBearCb, makePivot(5, 8, 'high', 102), undefined, 101).nextState; // -D = 102
        const macHlCb = stepStrictCBCWaveLabeler(stBearCb, makePivot(6, 10, 'low', 94), undefined, 95);        // -E = 94 >= 90
        assert(macHlCb.node.failedExtremeKind === 'MAC_HL', 'Expected MAC_HL arming');
        assert(
            macHlCb.nextState.failedExtremeBar === 10 &&
            macHlCb.nextState.failedExtremePx === 94 &&
            macHlCb.nextState.failedPriorExtremePx === 90 &&
            macHlCb.nextState.failedCloseAlerted === false,
            'MAC_HL must save -E bar/px, -C priorExtremePx, and failedCloseAlerted=false'
        );

        const cfg5m = {
            symbol: 'BTCUSDT',
            timeframe: '5m',
            baseIntervalMs: 60_000,
            zoneIntervalMs: 5 * 60_000,
            expectedBarsPerBucket: 5,
            isHTF: true,
            largeCandleSplit: 'Off' as const,
            sweepLabelMode: 'Continue + Prefix (U, S V, W)' as const
        };
        const mkSeedState = (ws: typeof macHlCb.nextState) => ({
            cbcState: {
                isBullish: true,
                phaseHigh: 102,
                phaseHighIdx: 1,
                phaseHighTime: tCb0,
                phaseLow: 94,
                phaseLowIdx: 0,
                phaseLowTime: tCb0,
                lastConfirmedHigh: 102,
                lastConfirmedLow: 94,
                pivotSeq: 6
            },
            prevPivot: makePivot(6, 10, 'low', 94),
            subIdx: 2,
            resetPending: false,
            phaseHighChartBar: 8,
            phaseLowChartBar: 10,
            phaseHighTime: tCb0 + 8 * 60_000,
            phaseLowTime: tCb0 + 10 * 60_000,
            phaseHighClose: 101,
            phaseLowClose: 95,
            prevTimestamp: tCb0 + 9 * 60_000,
            formingBucket: null,
            eventSeq: 6,
            waveState: ws,
            atrState: null,
            vcsState: null,
            closeHistory: [],
            prevClose: 96,
            exhaustState: null,
            cvdProxyState: null,
            m1CbcState: null,
            m1PrevPivot: null,
            m1SubIdx: 0,
            m1ResetPending: true,
            m1PhaseHighClose: NaN,
            m1PhaseLowClose: NaN,
            m1WaveState: createInitialWaveLabelerState(),
            m1LegPivots: 0,
            m1LegMssFlips: 0,
            m1LegMacSweepsBull: 0,
            m1LegMacSweepsBear: 0,
            m1LegMicSweeps: 0,
            m1LegHlCount: 0,
            m1LegLhCount: 0,
            m1LegBrkTotal: 0,
            m1LegBrkBody: 0
        });

        // Feed 5 x 1m bars (12:10..12:14) forming a 5m bucket closing at 93.5 (< -E = 94) WITHOUT forming a new -G low pivot
        let curState: any = mkSeedState(macHlCb.nextState);
        const htfCloses: Array<number> = [95.0, 94.8, 94.4, 94.1, 93.5];
        let firedOnBar: number | null = null;
        let firedBreak: any = null;
        for (let i = 0; i < 5; i++) {
            const c = htfCloses[i];
            const res = (indCb as any).stepBar(
                { time: tCb0 + (10 + i) * 60_000, open: 95, high: 95.5, low: 93.4, close: c, volume: 100 },
                10 + i,
                curState,
                cfg5m
            );
            curState = res.nextState;
            if (i < 4) {
                assert(res.telemetry.failedCloseBreakOnBar === null, `Forming bar ${i} must NOT fire HTF close-break`);
            } else {
                firedOnBar = 10 + i;
                firedBreak = res.telemetry.failedCloseBreakOnBar;
                assert(res.telemetry.failedCloseAlerted === true, 'failedCloseAlerted must flip to true on close-break bar');
                assert(cbCol!.extract(res.telemetry) === 'CLOSE_BELOW_HL', 'Export column must emit CLOSE_BELOW_HL');
            }
        }
        assert(firedBreak !== null && firedOnBar === 14, 'First 5m bucket closing < -E must fire immediately on bucket close');
        assert(
            firedBreak.kind === 'CLOSE_BELOW_HL' &&
            firedBreak.pctGolden === 82 &&
            firedBreak.pct24h === 73 &&
            firedBreak.brokenExtremePx === 94 &&
            firedBreak.targetExtremePx === 90 &&
            firedBreak.closePrice === 93.5 &&
            !firedBreak.id.includes('_14_'),
            'CLOSE_BELOW_HL metadata must match spec and avoid barIndex in id'
        );

        // Second 5m bucket (12:15..12:19) staying < -E (close 93.0) must NOT fire again
        for (let i = 0; i < 5; i++) {
            const res2 = (indCb as any).stepBar(
                { time: tCb0 + (15 + i) * 60_000, open: 93.5, high: 93.8, low: 92.8, close: 93.0, volume: 100 },
                15 + i,
                curState,
                cfg5m
            );
            curState = res2.nextState;
            assert(res2.telemetry.failedCloseBreakOnBar === null, 'Second 5m bucket staying < -E must NOT re-fire close-break');
        }

        // b) Mirror MAC_LH (E <= C): first 5m bucket closing > E fires CLOSE_ABOVE_LH (79%/72%) strictly once
        let stBullCb = createInitialWaveLabelerState();
        stBullCb = stepStrictCBCWaveLabeler(stBullCb, makePivot(1, 0, 'low', 100), undefined, 101).nextState;  // A
        stBullCb = stepStrictCBCWaveLabeler(stBullCb, makePivot(2, 2, 'high', 120), undefined, 121).nextState; // B
        stBullCb = stepStrictCBCWaveLabeler(stBullCb, makePivot(3, 4, 'low', 110), undefined, 109).nextState;  // C_low
        stBullCb = stepStrictCBCWaveLabeler(stBullCb, makePivot(4, 6, 'high', 130), undefined, 131).nextState; // C = 130
        stBullCb = stepStrictCBCWaveLabeler(stBullCb, makePivot(5, 8, 'low', 118), undefined, 117).nextState;  // D = 118
        const macLhCb = stepStrictCBCWaveLabeler(stBullCb, makePivot(6, 10, 'high', 125), undefined, 124);     // E = 125 <= 130
        assert(macLhCb.node.failedExtremeKind === 'MAC_LH', 'Expected MAC_LH arming');
        assert(
            macLhCb.nextState.failedExtremeBar === 10 &&
            macLhCb.nextState.failedExtremePx === 125 &&
            macLhCb.nextState.failedPriorExtremePx === 130 &&
            macLhCb.nextState.failedCloseAlerted === false,
            'MAC_LH must save E bar/px, C priorExtremePx, and failedCloseAlerted=false'
        );

        let curBullState: any = mkSeedState(macLhCb.nextState);
        curBullState.cbcState = { ...curBullState.cbcState, isBullish: false, phaseHigh: 125, phaseLow: 118 };
        curBullState.prevPivot = makePivot(6, 10, 'high', 125);
        let bullFired: any = null;
        for (let i = 0; i < 5; i++) {
            const c = i < 4 ? 124.2 : 126.0; // > E = 125 on close
            const res = (indCb as any).stepBar(
                { time: tCb0 + (10 + i) * 60_000, open: 124, high: 126.2, low: 123.8, close: c, volume: 100 },
                10 + i,
                curBullState,
                cfg5m
            );
            curBullState = res.nextState;
            if (i === 4) bullFired = res.telemetry.failedCloseBreakOnBar;
        }
        assert(
            bullFired !== null &&
            bullFired.kind === 'CLOSE_ABOVE_LH' &&
            bullFired.pctGolden === 79 &&
            bullFired.pct24h === 72 &&
            bullFired.brokenExtremePx === 125 &&
            bullFired.targetExtremePx === 130 &&
            bullFired.closePrice === 126.0,
            'First 5m bucket closing > E must emit CLOSE_ABOVE_LH (79%/72%)'
        );
        for (let i = 0; i < 5; i++) {
            const res2 = (indCb as any).stepBar(
                { time: tCb0 + (15 + i) * 60_000, open: 126, high: 127, low: 125.5, close: 126.5, volume: 100 },
                15 + i,
                curBullState,
                cfg5m
            );
            curBullState = res2.nextState;
            assert(res2.telemetry.failedCloseBreakOnBar === null, 'Second 5m bucket staying > E must NOT re-fire close-break');
        }

        // c) Legend, activeFailedExtremeLine, calculate() seeding, reset(), and AlertManager dedup
        const dsCb = new DataStore();
        const cbBars: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 12; i++) {
            cbBars.push([tCb0 + i * 60_000, 100, 102, 98, 100, 100]);
        }
        dsCb.interval = '1m';
        dsCb.setAll(cbBars);
        indCb.calculate(dsCb);
        (indCb as any).failedCloseBreakCodes[11] = 1;
        assert(
            indCb.getValueAt(11, dsCb, false, 0x334155).valueStr.includes('▼ 5m Cls<-E 73%/82%→-C'),
            'Legend missing CLOSE_BELOW_HL text'
        );
        (indCb as any).failedCloseBreakCodes[11] = 2;
        assert(
            indCb.getValueAt(11, dsCb, false, 0x334155).valueStr.includes('▲ 5m Cls>E 72%/79%→C (C_TGT)'),
            'Legend missing CLOSE_ABOVE_LH text'
        );
        indCb.setParam('showFailedCloseBreakBadges', false);
        assert(
            !indCb.getValueAt(11, dsCb, false, 0x334155).valueStr.includes('Cls>E'),
            'showFailedCloseBreakBadges=false must suppress legend'
        );
        indCb.setParam('showFailedCloseBreakBadges', true);

        // Seeding via calculate() records historical cb.id so live refresh won't re-alert
        (indCb as any).getCachedTelemetry = () => [
            makeTelemetry({
                barIndex: 11,
                timestamp: tCb0 + 11 * 60_000,
                failedSweepKind: 'MAC_HL',
                failedTargetSnapshot: { barIndex: 8 },
                failedTargetPx: 102,
                failedExtremeSnapshot: { barIndex: 10 },
                failedExtremePx: 94,
                failedPriorExtremePx: 90,
                failedCloseAlerted: true,
                failedCloseBreakOnBar: firedBreak
            })
        ];
        (indCb as any).syncChartArraysFromTelemetry(dsCb);
        assert(indCb.cachedFailedCloseBreaks.length === 1, 'cachedFailedCloseBreaks must populate from telemetry');
        assert(
            indCb.activeFailedExtremeLine !== null &&
            indCb.activeFailedExtremeLine.failedPx === 94 &&
            indCb.activeFailedExtremeLine.alerted === true,
            'activeFailedExtremeLine must track -E price and alerted flag'
        );
        // Simulate calculate() seeding
        for (const cb of indCb.cachedFailedCloseBreaks) {
            (indCb as any).recordAlertedCloseBreakId(cb.id);
        }
        assert((indCb as any).lastAlertedCloseBreakIds.has(firedBreak.id), 'calculate() seeding must record historical close-break id');

        // AlertManager non-blocking dedup (silent=true)
        const testCbId = `CLOSE_BELOW_HL_${Date.now()}_94.000000`;
        const a1 = alertManager.triggerStrictCBCWaveCloseBreakAlert({
            id: testCbId,
            symbol: 'BTCUSDT',
            kind: 'CLOSE_BELOW_HL',
            closePrice: 93.5,
            brokenExtremePx: 94,
            targetExtremePx: 90,
            pctGolden: 82,
            pct24h: 73,
            silent: true
        });
        const a2 = alertManager.triggerStrictCBCWaveCloseBreakAlert({
            id: testCbId,
            symbol: 'BTCUSDT',
            kind: 'CLOSE_BELOW_HL',
            closePrice: 93.2,
            brokenExtremePx: 94,
            targetExtremePx: 90,
            pctGolden: 82,
            pct24h: 73,
            silent: true
        });
        assert(a1 === true && a2 === false, 'triggerStrictCBCWaveCloseBreakAlert must deduplicate per symbol+id');

        // d) Zero impact on trade outcomes & G1★ / G2★★ Golden tiers
        const barsCb = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 150, 99, 148],
            [tLdn, 100, 101, 99, 100],
            [tLdn + baseMs, 100, 102, 99, 101]
        ]);
        const nodeCbA = makeMacroSweepNode(1, 0, tGolden, 101, 1, 1, 0, true);
        const nodeCbB = makeMacroSweepNode(2, 2, tLdn, 101, 1, 1, 0, false);
        const telemCbPlain = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [nodeCbA] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [nodeCbB] }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const telemCbWithBreak = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [nodeCbA], failedCloseBreakOnBar: firedBreak }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 2, timestamp: tLdn, vcsRatio360: 1.0, waveNodesOnBar: [nodeCbB], failedCloseBreakOnBar: bullFired }),
            makeTelemetry({ barIndex: 3, timestamp: tLdn + baseMs, vcsRatio360: 1.0 })
        ];
        const cfgCb = { ...DEFAULT_CFG, sweepSessionFilter: 'All 24h' as const, onlyMicroAligned: false, minVcsRatio360: 0 };
        assert(
            JSON.stringify(stepMacroSweepTrades(barsCb, telemCbPlain, baseMs, cfgCb)) ===
            JSON.stringify(stepMacroSweepTrades(barsCb, telemCbWithBreak, baseMs, cfgCb)),
            'G1★/G2★★ and stepMacroSweepTrades() outputs must be 100% unchanged with failedCloseBreakOnBar'
        );

        indCb.reset();
        assert(indCb.cachedFailedCloseBreaks.length === 0 && indCb.activeFailedExtremeLine === null, 'reset() must clear close-break caches');
        indCb.destroy();
    }

    // =========================================================================
    // 14. Portfolio #3 Entries (EW★ E_PLUS_WICK_FADE & MF★ MIC_FLIP_BODY) & Theme Colors
    // =========================================================================
    {
        const makeP3Node = (
            id: number,
            barIndex: number,
            timestamp: number,
            type: 'high' | 'low',
            label: string,
            evKind: StrictCBCWaveNode['evKind'],
            bodyClosedPastRef: boolean | null,
            price = 100
        ): StrictCBCWaveNode => ({
            id,
            barIndex,
            time: timestamp,
            price,
            type,
            confirmedBarIndex: barIndex,
            label,
            mode: 'TREND_BULL',
            isFlipOrBreak: true,
            isSweepEvent: false,
            isMacroSweep: false,
            macroSweepDir: null,
            microAligned: false,
            microPivotCount: 1,
            microFlipCount: 0,
            extRatio: 0.4,
            extZone: 'DEEP',
            evKind,
            bodyClosedPastRef,
            isWickRejection: evKind === 'MAC_BRK' && bodyClosedPastRef === false,
            wickRevPct: evKind === 'MAC_BRK' && bodyClosedPastRef === false ? 66 : null
        });

        const cfgP3: StrictCBCWaveTradeConfig = {
            ...DEFAULT_CFG,
            sweepSessionFilter: 'GOLDEN (10-16 UTC)',
            onlyZeroMicroFlips: false,
            onlyMicroAligned: false,
            minVcsRatio360: 0.85,
            enableEPlusWickFade: true,
            enableMicFlipBody: true
        };

        // a) -E wick-only below -C in GOLDEN (VCS >= 0.85) fires LONG E_PLUS_WICK_FADE (EW★)
        const barsEwLong = packOhlc([
            [tGolden, 100, 101, 98, 100],
            [tGolden + baseMs, 100, 102, 99, 101],
            [tGolden + 2 * baseMs, 101, 102, 100, 101]
        ]);
        const resEwLong = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(101, 0, tGolden, 'low', '-E', 'MAC_BRK', false, 98)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(
            resEwLong.activeTrades.length === 1 &&
            resEwLong.activeTrades[0].setupKind === 'E_PLUS_WICK_FADE' &&
            resEwLong.activeTrades[0].dir === 1 &&
            resEwLong.activeTrades[0].sweepId.startsWith('E_PLUS_WICK_FADE_'),
            'Expected LONG E_PLUS_WICK_FADE on -E wick-only below -C'
        );

        // b) -C wick-only below -A must NOT fire E_PLUS_WICK_FADE
        const resMinusC = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(102, 0, tGolden, 'low', '-C', 'MAC_BRK', false, 98)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(resMinusC.activeTrades.length === 0 && resMinusC.historyTrades.length === 0, '-C wick-only must NOT fire E_PLUS_WICK_FADE');

        // Also C wick-only above A must NOT fire
        const resPlusC = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(103, 0, tGolden, 'high', 'C', 'MAC_BRK', false, 102)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(resPlusC.activeTrades.length === 0 && resPlusC.historyTrades.length === 0, 'C wick-only must NOT fire E_PLUS_WICK_FADE');

        // c) E wick-only above C in GOLDEN (VCS >= 0.85) fires SHORT E_PLUS_WICK_FADE (EW★)
        const resEwShort = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 0.90, waveNodesOnBar: [makeP3Node(104, 0, tGolden, 'high', 'E', 'MAC_BRK', false, 102)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 0.90 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 0.90 })
            ],
            baseMs,
            cfgP3
        );
        assert(
            resEwShort.activeTrades.length === 1 &&
            resEwShort.activeTrades[0].setupKind === 'E_PLUS_WICK_FADE' &&
            resEwShort.activeTrades[0].dir === -1,
            'Expected SHORT E_PLUS_WICK_FADE on E wick-only above C'
        );

        // d) MIC_FLIP with bodyClosedPastRef === true fires MF★ in flip direction; false does NOT fire
        const resMfLong = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(105, 0, tGolden, 'high', 'c', 'MIC_FLIP', true, 101)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(
            resMfLong.activeTrades.length === 1 &&
            resMfLong.activeTrades[0].setupKind === 'MIC_FLIP_BODY' &&
            resMfLong.activeTrades[0].dir === 1 &&
            resMfLong.activeTrades[0].sweepId.startsWith('MIC_FLIP_BODY_'),
            'Expected LONG MIC_FLIP_BODY on high flip with body close'
        );
        const resMfShort = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(106, 0, tGolden, 'low', '-c', 'MIC_FLIP', true, 99)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(
            resMfShort.activeTrades.length === 1 &&
            resMfShort.activeTrades[0].setupKind === 'MIC_FLIP_BODY' &&
            resMfShort.activeTrades[0].dir === -1,
            'Expected SHORT MIC_FLIP_BODY on low flip with body close'
        );
        const resMfWick = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(107, 0, tGolden, 'high', 'c', 'MIC_FLIP', false, 101)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0 }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(resMfWick.activeTrades.length === 0 && resMfWick.historyTrades.length === 0, 'MIC_FLIP wick-only must NOT fire MF★');

        // e) Excluded setups: MAC_-C_BODY and LH_UP_CTGT must NOT trade
        const resExcluded = stepMacroSweepTrades(
            barsEwLong,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(108, 0, tGolden, 'low', '-C', 'MAC_BRK', true, 98)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0, waveNodesOnBar: [{ ...makeP3Node(109, 1, tGolden + baseMs, 'high', 'E', null, null, 102), failedExtremeKind: 'MAC_LH', failedExtremeBouncePct: 67, failedExtremeTargetPx: 95 }] }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 })
            ],
            baseMs,
            cfgP3
        );
        assert(resExcluded.activeTrades.length === 0 && resExcluded.historyTrades.length === 0, 'MAC_-C_BODY and LH_UP_CTGT must NOT trade');

        // f) Disabling both toggles reproduces 100% identical G1★ / G2★★ trades
        const barsMix = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 102, 99, 101],
            [tGolden + 2 * baseMs, 101, 102, 100, 101],
            [tGolden + 3 * baseMs, 101, 103, 100, 102]
        ]);
        const telemMix = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeP3Node(110, 0, tGolden, 'low', '-E', 'MAC_BRK', false, 98)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0, waveNodesOnBar: [makeMacroSweepNode(111, 1, tGolden + baseMs, 101, 1, 1, 0, true)] }),
            makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 3, timestamp: tGolden + 3 * baseMs, vcsRatio360: 1.0 })
        ];
        const cfgDisabled = { ...cfgP3, enableEPlusWickFade: false, enableMicFlipBody: false };
        const cfgLegacy = { ...DEFAULT_CFG, sweepSessionFilter: 'GOLDEN (10-16 UTC)' as const, onlyZeroMicroFlips: false, onlyMicroAligned: false, minVcsRatio360: 0.85 };
        assert(
            JSON.stringify(stepMacroSweepTrades(barsMix, telemMix, baseMs, cfgDisabled)) ===
            JSON.stringify(stepMacroSweepTrades(barsMix, telemMix, baseMs, cfgLegacy)),
            'Disabling EW★ and MF★ must produce 100% identical G1★/G2★★ trades'
        );

        // g) Journal includes EW★ and MF★ setup tags
        const mdEw = exportMacroSweepJournalMarkdown('BTCUSDT', resEwLong.activeTrades, resEwLong.historyTrades, resEwLong.summary, cfgP3);
        const mdMf = exportMacroSweepJournalMarkdown('BTCUSDT', resMfLong.activeTrades, resMfLong.historyTrades, resMfLong.summary, cfgP3);
        assert(mdEw.includes('EW★'), 'Journal markdown must show EW★ tag');
        assert(mdMf.includes('MF★'), 'Journal markdown must show MF★ tag');

        // h) Light vs Dark theme palette resolves distinct non-gold colors (#4338CA/#818CF8 and #A21CAF/#E879F9)
        const indP3 = new StrictCBCWaveIndicator();
        assert(indP3.getParam<boolean>('enableEPlusWickFade', false) === true, 'enableEPlusWickFade default true');
        assert(indP3.getParam<boolean>('enableMicFlipBody', false) === true, 'enableMicFlipBody default true');
        const lightPal = (indP3 as any).getThemePalette(false);
        const darkPal = (indP3 as any).getThemePalette(true);
        assert(lightPal.E_PLUS_FADE.color === 0x4338CA && darkPal.E_PLUS_FADE.color === 0x818CF8, 'E_PLUS_FADE theme colors must be #4338CA (light) / #818CF8 (dark)');
        assert(lightPal.MIC_FLIP.color === 0xA21CAF && darkPal.MIC_FLIP.color === 0xE879F9, 'MIC_FLIP theme colors must be #A21CAF (light) / #E879F9 (dark)');
        assert(
            lightPal.E_PLUS_FADE.color !== lightPal.GOLDEN.color &&
            lightPal.E_PLUS_FADE.color !== lightPal.GOLDEN_SNIPER.color &&
            lightPal.MIC_FLIP.color !== lightPal.GOLDEN.color &&
            lightPal.MIC_FLIP.color !== lightPal.GOLDEN_SNIPER.color &&
            lightPal.E_PLUS_FADE.color !== lightPal.MIC_FLIP.color,
            'Portfolio #3 colors must be distinct from each other and from Gold'
        );
        indP3.destroy();
    }

    // =========================================================================
    // 15. Optional Causal Exhaustion_14 & CVD Filter Dropdowns, CVDProxy Math, 1m-Only Safety & Q:X/3
    // =========================================================================
    {
        const indQ = new StrictCBCWaveIndicator();
        assert(
            indQ.getParam<string>('indicatorFilterPreset', '') === 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)',
            'indicatorFilterPreset default must be VCS>=0.85 + EX14<=85 (PF 1.93, +306R)'
        );

        // All 7 presets resolve to exact internal filters
        const expectedPresets: Array<{
            preset: string;
            vcs: number;
            de: number;
            ex: string;
            cvd: string;
        }> = [
            { preset: 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)', vcs: 0.85, de: 0, ex: '<= 85 (PF 1.93, +306R)', cvd: 'Off' },
            { preset: 'VCS>=0.85 (Base P3, PF 1.76)', vcs: 0.85, de: 0, ex: 'Off', cvd: 'Off' },
            { preset: 'VCS>=0.85 + CVD20<=0 (PF 1.97)', vcs: 0.85, de: 0, ex: 'Off', cvd: 'Unchased 20m <= 0 (PF 1.97)' },
            { preset: 'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)', vcs: 0.85, de: 0, ex: '<= 85 (PF 1.93, +306R)', cvd: 'Unchased 20m <= 0 (PF 1.97)' },
            { preset: 'VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)', vcs: 0.85, de: 0.50, ex: '<= 85 (PF 1.93, +306R)', cvd: 'Off' },
            { preset: 'VCS>=0.85 + Absorb Div 30m (PF 2.14)', vcs: 0.85, de: 0, ex: 'Off', cvd: 'Absorb Div 30m (PF 2.14)' },
            { preset: 'Off', vcs: 0, de: 0, ex: 'Off', cvd: 'Off' }
        ];
        for (const row of expectedPresets) {
            indQ.updateParams({ indicatorFilterPreset: row.preset });
            const c = indQ.getTradeConfig();
            assert(
                c.indicatorFilterPreset === row.preset &&
                c.minVcsRatio360 === row.vcs &&
                c.maxDirEff10 === row.de &&
                c.exhaustFilterMode === row.ex &&
                c.cvdFilterMode === row.cvd,
                `Preset ${row.preset} resolved incorrectly: ${JSON.stringify(c)}`
            );
        }

        // Legacy saved workspace migration via updateParams()
        indQ.updateParams({ requireUnchasedCvd20: false, maxDirExhaust14: 0 });
        assert(indQ.getParam<string>('indicatorFilterPreset', '') === 'Off', 'Legacy requireUnchasedCvd20=false + maxDirExhaust14=0 migrates to Off');
        assert(indQ.getTradeConfig().cvdFilterMode === 'Off' && indQ.getTradeConfig().exhaustFilterMode === 'Off' && indQ.getTradeConfig().minVcsRatio360 === 0, 'Migrated Off clears all filters');
        indQ.updateParams({ requireUnchasedCvd20: true, maxDirExhaust14: 85 });
        assert(indQ.getParam<string>('indicatorFilterPreset', '') === 'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)', 'Legacy requireUnchasedCvd20=true + maxDirExhaust14=85 migrates to Sniper');
        assert(indQ.getTradeConfig().cvdFilterMode === 'Unchased 20m <= 0 (PF 1.97)', 'Legacy requireUnchasedCvd20=true resolves CVD20<=0');
        assert(indQ.getTradeConfig().exhaustFilterMode === '<= 85 (PF 1.93, +306R)', 'Legacy maxDirExhaust14=85 resolves <= 85');
        indQ.updateParams({ minVcsRatio360: 0.85, maxDirEff10: 0.50, exhaustFilterMode: '<= 85 (PF 1.93, +306R)', cvdFilterMode: 'Off' });
        assert(indQ.getParam<string>('indicatorFilterPreset', '') === 'VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)', 'Legacy 4-field Low DD migrates cleanly');
        indQ.updateParams({ minVcsRatio360: 0.85, maxDirEff10: 0, exhaustFilterMode: 'Off', cvdFilterMode: 'Absorb Div 30m (PF 2.14)' });
        assert(indQ.getParam<string>('indicatorFilterPreset', '') === 'VCS>=0.85 + Absorb Div 30m (PF 2.14)', 'Legacy 4-field Absorb Div 30m migrates cleanly');
        indQ.updateParams({ minVcsRatio360: 0, maxDirEff10: 0, exhaustFilterMode: 'Off', cvdFilterMode: 'Off' });
        assert(indQ.getParam<string>('indicatorFilterPreset', '') === 'Off', 'Legacy 4-field Off migrates cleanly');
        assert(indQ.getParam<any>('minVcsRatio360', undefined) === undefined && indQ.getParam<any>('cvdFilterMode', undefined) === undefined, 'Legacy keys must not linger after migration');
        // Explicit indicatorFilterPreset wins over stale legacy keys
        indQ.updateParams({ indicatorFilterPreset: 'Off', minVcsRatio360: 0.85, requireUnchasedCvd20: true, maxDirExhaust14: 85 });
        assert(indQ.getParam<string>('indicatorFilterPreset', '') === 'Off' && indQ.getTradeConfig().minVcsRatio360 === 0, 'Explicit Off must not be overridden by stale legacy keys');

        // Export spec includes nullable exhaust_14, cvd_20m_ratio, cvd_div30_dir, cvd_div60_dir
        const colsQ = indQ.getExportSpec().columns;
        const exCol = colsQ.find(c => c.name === 'exhaust_14');
        const cvdCol = colsQ.find(c => c.name === 'cvd_20m_ratio');
        const div30Col = colsQ.find(c => c.name === 'cvd_div30_dir');
        const div60Col = colsQ.find(c => c.name === 'cvd_div60_dir');
        assert(Boolean(exCol && exCol.nullable === true), 'Export spec must include nullable exhaust_14');
        assert(Boolean(cvdCol && cvdCol.nullable === true), 'Export spec must include nullable cvd_20m_ratio');
        assert(Boolean(div30Col && div30Col.nullable === true), 'Export spec must include nullable cvd_div30_dir');
        assert(Boolean(div60Col && div60Col.nullable === true), 'Export spec must include nullable cvd_div60_dir');

        // Direct CVDProxy unit checks (exact delta, ratios, 30/60 absorption divergence, gap reset)
        let cvdSt = createInitialCVDProxyState();
        // Bullish absorption over 30 bars: price drifts DOWN while close finishes at top of wick (positive delta)
        let lastDiv30: 1 | -1 | 0 = 0;
        let lastR5: number | null = null;
        let lastR20: number | null = null;
        let lastR30: number | null = null;
        let lastR60: number | null = null;
        for (let i = 0; i < 61; i++) {
            const c = 100 - i * 0.1;
            const res = stepCVDProxy(c + 0.05, c - 1.0, c, 100, cvdSt, false);
            cvdSt = res.nextState;
            lastDiv30 = res.div30Dir;
            lastR5 = res.cvdRatio5;
            lastR20 = res.cvdRatio20;
            lastR30 = res.cvdRatio30;
            lastR60 = res.cvdRatio60;
            if (i === 59) assert(res.div60Dir === 0, 'div60Dir requires 61 closes (60-bar delta)');
            if (i === 60) assert(res.div60Dir === 1, `Expected bull div60Dir=1 when price fell and CVD rose; got ${res.div60Dir}`);
        }
        assert(lastDiv30 === 1, `Expected bull div30Dir=1; got ${lastDiv30}`);
        assert(lastR5 !== null && lastR20 !== null && lastR30 !== null && lastR60 !== null, 'All CVD ratios 5/20/30/60 valid after 60 bars');
        assert(lastR20! > 0.8 && lastR60! > 0.8, 'Close near high produces high positive CVD ratio');
        const cvdReset = stepCVDProxy(101, 99, 100, 100, cvdSt, true);
        assert(cvdReset.cvdRatio5 === null && cvdReset.cumulativeDelta === 0 && cvdReset.div30Dir === 0, 'CVDProxy discontinuity resets cleanly');

        // Non-1m stepBar keeps exhaust14, rawCvd20Ratio, cvdDiv30Dir, cvdDiv60Dir === null
        const cfgQ5m = { ...indQ.createConfig(), baseIntervalMs: 300_000, zoneIntervalMs: 300_000, expectedBarsPerBucket: 1, isHTF: false };
        let stQ5 = indQ.createInitialTeacherState(cfgQ5m);
        for (let i = 0; i < 30; i++) {
            const p = 100 + i * 0.5;
            const res = indQ.stepBar({ time: tGolden + i * 300_000, open: p, high: p + 1, low: p - 1, close: p + 0.5, volume: 100 }, i, stQ5, cfgQ5m, false);
            stQ5 = res.nextState;
            assert(res.telemetry.exhaust14 === null, 'Non-1m stepBar must keep exhaust14 === null');
            assert(res.telemetry.rawCvd20Ratio === null, 'Non-1m stepBar must keep rawCvd20Ratio === null');
            assert(res.telemetry.cvdDiv30Dir === null, 'Non-1m stepBar must keep cvdDiv30Dir === null');
            assert(res.telemetry.cvdDiv60Dir === null, 'Non-1m stepBar must keep cvdDiv60Dir === null');
        }

        // 1m stepBar computes finite exhaust14 and rawCvd20Ratio after warmup, and resets to null on gap
        const cfgQ1m = { ...indQ.createConfig(), baseIntervalMs: 60_000, zoneIntervalMs: 60_000, expectedBarsPerBucket: 1, isHTF: false };
        let stQ1 = indQ.createInitialTeacherState(cfgQ1m);
        let exAt12: number | null | undefined = undefined;
        let exAt14: number | null | undefined = undefined;
        let cvdAt18: number | null | undefined = undefined;
        let cvdAt20: number | null | undefined = undefined;
        for (let i = 0; i < 25; i++) {
            const p = 100 + i * 0.6;
            const res = indQ.stepBar({ time: tGolden + i * 60_000, open: p, high: p + 1.2, low: p - 0.8, close: p + 0.8, volume: 100 + i }, i, stQ1, cfgQ1m, false);
            stQ1 = res.nextState;
            if (i === 12) exAt12 = res.telemetry.exhaust14;
            if (i === 14) exAt14 = res.telemetry.exhaust14;
            if (i === 18) cvdAt18 = res.telemetry.rawCvd20Ratio;
            if (i === 20) cvdAt20 = res.telemetry.rawCvd20Ratio;
        }
        assert(exAt12 === null, '1m exhaust14 must be null during warmup (<14 bars)');
        assert(exAt14 !== null && exAt14 !== undefined && Number.isFinite(exAt14) && exAt14 >= -300 && exAt14 <= 300, `1m exhaust14 must be finite after warmup; got ${exAt14}`);
        assert(cvdAt18 === null, '1m rawCvd20Ratio must be null before 20 contiguous bars');
        assert(cvdAt20 !== null && cvdAt20 !== undefined && Number.isFinite(cvdAt20) && cvdAt20 > 0 && cvdAt20 <= 1, `1m rawCvd20Ratio must be in (0,1] on bullish bars; got ${cvdAt20}`);
        const gapRes = indQ.stepBar({ time: tGolden + 60 * 60_000, open: 120, high: 121, low: 119, close: 120, volume: 100 }, 25, stQ1, cfgQ1m, false);
        assert(
            gapRes.telemetry.exhaust14 === null &&
            gapRes.telemetry.rawCvd20Ratio === null &&
            gapRes.telemetry.cvdDiv30Dir === null &&
            gapRes.telemetry.cvdDiv60Dir === null,
            'Gap reset must reset exhaust14, rawCvd20Ratio, cvdDiv30Dir, cvdDiv60Dir to null'
        );

        // Helper for trade filter tests
        const makeNodeQ = (id: number, barIndex: number, timestamp: number, dir: 1 | -1, type: 'high' | 'low', label: string, evKind: StrictCBCWaveNode['evKind'], bodyClosedPastRef: boolean | null, isMacroSweep: boolean): StrictCBCWaveNode => ({
            id,
            barIndex,
            time: timestamp,
            price: dir === 1 ? 99 : 101,
            type,
            confirmedBarIndex: barIndex,
            label,
            mode: 'TREND_BULL',
            isFlipOrBreak: true,
            isSweepEvent: isMacroSweep,
            isMacroSweep,
            macroSweepDir: isMacroSweep ? dir : null,
            microAligned: true,
            microPivotCount: 1,
            microFlipCount: 0,
            extRatio: 0.4,
            extZone: 'DEEP',
            evKind,
            bodyClosedPastRef,
            isWickRejection: evKind === 'MAC_BRK' && bodyClosedPastRef === false,
            wickRevPct: evKind === 'MAC_BRK' && bodyClosedPastRef === false ? 66 : null
        });

        const barsQ = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 102, 99, 101],
            [tGolden + 2 * baseMs, 101, 102, 100, 101]
        ]);
        const cfgQOff: StrictCBCWaveTradeConfig = {
            ...DEFAULT_CFG,
            sweepSessionFilter: 'All 24h',
            onlyZeroMicroFlips: false,
            onlyMicroAligned: false,
            minVcsRatio360: 0,
            enableEPlusWickFade: true,
            enableMicFlipBody: true,
            exhaustFilterMode: 'Off',
            cvdFilterMode: 'Off'
        };

        // 'Off' keeps all Portfolio #3 (G1★ / G2★★ / EW★ / MF★) trade outcomes 100% identical
        const barsP3All = packOhlc([
            [tGolden, 100, 101, 99, 100],
            [tGolden + baseMs, 100, 102, 99, 101],
            [tGolden + 2 * baseMs, 101, 102, 100, 101],
            [tGolden + 3 * baseMs, 101, 103, 100, 102],
            [tGolden + 4 * baseMs, 102, 103, 101, 102]
        ]);
        const telemNoEx = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, waveNodesOnBar: [makeNodeQ(201, 0, tGolden, 1, 'low', '-E', 'MAC_BRK', false, false)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0, waveNodesOnBar: [makeNodeQ(202, 1, tGolden + baseMs, 1, 'high', 'c', 'MIC_FLIP', true, false)] }),
            makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0, waveNodesOnBar: [makeNodeQ(203, 2, tGolden + 2 * baseMs, 1, 'low', 'S -E', 'MAC_SWEEP', false, true)] }),
            makeTelemetry({ barIndex: 3, timestamp: tGolden + 3 * baseMs, vcsRatio360: 1.0 }),
            makeTelemetry({ barIndex: 4, timestamp: tGolden + 4 * baseMs, vcsRatio360: 1.0 })
        ];
        const telemExtremeEx = telemNoEx.map((t, i) => ({
            ...t,
            exhaust14: i === 0 ? 150 : i === 1 ? -150 : 200,
            rawCvd20Ratio: i === 0 ? 0.5 : i === 1 ? 0.4 : 0.8
        }));
        const resOffPlain = stepMacroSweepTrades(barsP3All, telemNoEx, baseMs, cfgQOff);
        const resOffExtreme = stepMacroSweepTrades(barsP3All, telemExtremeEx, baseMs, cfgQOff);
        assert(resOffPlain.activeTrades.length === resOffExtreme.activeTrades.length, 'Off mode must keep activeTrades count identical');
        assert(
            JSON.stringify(resOffPlain.activeTrades.map(t => ({ id: t.sweepId, setup: t.setupKind, dir: t.dir, entry: t.entryPrice, sl: t.slPrice, tp: t.tpPrice }))) ===
            JSON.stringify(resOffExtreme.activeTrades.map(t => ({ id: t.sweepId, setup: t.setupKind, dir: t.dir, entry: t.entryPrice, sl: t.slPrice, tp: t.tpPrice }))),
            'Off mode must leave all Portfolio #3 trade entries/outcomes 100% identical'
        );

        const runSingle = (
            dir: 1 | -1,
            exhaust14: number | null,
            rawCvd20Ratio: number | null,
            cfg: StrictCBCWaveTradeConfig,
            setup: 'MACRO_SWEEP' | 'E_PLUS_WICK_FADE' | 'MIC_FLIP_BODY' = 'MACRO_SWEEP',
            cvdDiv30Dir: 1 | -1 | 0 | null = null,
            cvdDiv60Dir: 1 | -1 | 0 | null = null
        ) => {
            const node = setup === 'MACRO_SWEEP'
                ? makeNodeQ(300, 0, tGolden, dir, dir === 1 ? 'low' : 'high', dir === 1 ? 'S -E' : 'S E', 'MAC_SWEEP', false, true)
                : setup === 'E_PLUS_WICK_FADE'
                    ? makeNodeQ(301, 0, tGolden, dir, dir === 1 ? 'low' : 'high', dir === 1 ? '-E' : 'E', 'MAC_BRK', false, false)
                    : makeNodeQ(302, 0, tGolden, dir, dir === 1 ? 'high' : 'low', dir === 1 ? 'c' : '-c', 'MIC_FLIP', true, false);
            return stepMacroSweepTrades(
                barsQ,
                [
                    makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: 1.0, exhaust14, rawCvd20Ratio, cvdDiv30Dir, cvdDiv60Dir, waveNodesOnBar: [node] }),
                    makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: 1.0, exhaust14, rawCvd20Ratio, cvdDiv30Dir, cvdDiv60Dir }),
                    makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: 1.0, exhaust14, rawCvd20Ratio, cvdDiv30Dir, cvdDiv60Dir })
                ],
                baseMs,
                cfg
            );
        };

        // exhaustFilterMode dropdown: <= 85 (PF 1.93, +306R) & <= 0 (PF 1.95)
        const cfgEx85: StrictCBCWaveTradeConfig = { ...cfgQOff, exhaustFilterMode: '<= 85 (PF 1.93, +306R)' };
        const cfgEx0: StrictCBCWaveTradeConfig = { ...cfgQOff, exhaustFilterMode: '<= 0 (PF 1.95)' };
        assert(runSingle(1, 120, 0, cfgEx85).activeTrades.length === 0, '<= 85 must block LONG with exhaust14=120');
        assert(runSingle(1, 50, 0, cfgEx85).activeTrades.length === 1, '<= 85 must allow LONG with exhaust14=50');
        assert(runSingle(-1, -120, 0, cfgEx85).activeTrades.length === 0, '<= 85 must block SHORT with exhaust14=-120');
        assert(runSingle(-1, -50, 0, cfgEx85).activeTrades.length === 1, '<= 85 must allow SHORT with exhaust14=-50');
        assert(runSingle(1, 120, 0, cfgEx85, 'E_PLUS_WICK_FADE').activeTrades.length === 0, '<= 85 must block EW★ LONG with exhaust14=120');
        assert(runSingle(1, 120, 0, cfgEx85, 'MIC_FLIP_BODY').activeTrades.length === 0, '<= 85 must block MF★ LONG with exhaust14=120');
        assert(runSingle(1, 10, 0, cfgEx0).activeTrades.length === 0, '<= 0 must block LONG with exhaust14=10');
        assert(runSingle(1, -5, 0, cfgEx0).activeTrades.length === 1, '<= 0 must allow LONG with exhaust14=-5');

        // cvdFilterMode dropdown: Unchased 20m <= 0, Absorb Div 30m, Absorb Div 60m
        const cfgCvd20: StrictCBCWaveTradeConfig = { ...cfgQOff, cvdFilterMode: 'Unchased 20m <= 0 (PF 1.97)' };
        const cfgCvd30: StrictCBCWaveTradeConfig = { ...cfgQOff, cvdFilterMode: 'Absorb Div 30m (PF 2.14)' };
        const cfgCvd60: StrictCBCWaveTradeConfig = { ...cfgQOff, cvdFilterMode: 'Absorb Div 60m (PF 1.95)' };
        assert(runSingle(1, 0, 0.25, cfgCvd20).activeTrades.length === 0, 'Unchased 20m must block LONG with +0.25');
        assert(runSingle(1, 0, -0.10, cfgCvd20).activeTrades.length === 1, 'Unchased 20m must allow LONG with -0.10');
        assert(runSingle(-1, 0, -0.25, cfgCvd20).activeTrades.length === 0, 'Unchased 20m must block SHORT with -0.25');
        assert(runSingle(-1, 0, 0.10, cfgCvd20).activeTrades.length === 1, 'Unchased 20m must allow SHORT with +0.10');
        assert(runSingle(1, 0, 0.25, cfgCvd20, 'E_PLUS_WICK_FADE').activeTrades.length === 0, 'Unchased 20m must block EW★ LONG with +0.25');
        assert(runSingle(1, 0, 0.25, cfgCvd20, 'MIC_FLIP_BODY').activeTrades.length === 0, 'Unchased 20m must block MF★ LONG with +0.25');
        assert(runSingle(1, 0, 0, cfgCvd30, 'MACRO_SWEEP', 0, 0).activeTrades.length === 0, 'Absorb Div 30m must block LONG with div30=0');
        assert(runSingle(1, 0, 0, cfgCvd30, 'MACRO_SWEEP', 1, 0).activeTrades.length === 1, 'Absorb Div 30m must allow LONG with div30=1');
        assert(runSingle(-1, 0, 0, cfgCvd30, 'MACRO_SWEEP', -1, 0).activeTrades.length === 1, 'Absorb Div 30m must allow SHORT with div30=-1');
        assert(runSingle(-1, 0, 0, cfgCvd60, 'MACRO_SWEEP', 0, 1).activeTrades.length === 0, 'Absorb Div 60m must block SHORT with div60=1');
        assert(runSingle(-1, 0, 0, cfgCvd60, 'MACRO_SWEEP', 0, -1).activeTrades.length === 1, 'Absorb Div 60m must allow SHORT with div60=-1');

        // Non-1m null safety guard with best default dropdowns ON
        const cfgBestDefaults: StrictCBCWaveTradeConfig = {
            ...cfgQOff,
            exhaustFilterMode: '<= 85 (PF 1.93, +306R)',
            cvdFilterMode: 'Unchased 20m <= 0 (PF 1.97)'
        };
        const resNon1m = stepMacroSweepTrades(
            barsQ,
            [
                makeTelemetry({ barIndex: 0, timestamp: tGolden, vcsRatio360: null, exhaust14: null, rawCvd20Ratio: null, cvdDiv30Dir: null, cvdDiv60Dir: null, waveNodesOnBar: [makeNodeQ(310, 0, tGolden, 1, 'low', 'S -E', 'MAC_SWEEP', false, true)] }),
                makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, vcsRatio360: null, exhaust14: null, rawCvd20Ratio: null, cvdDiv30Dir: null, cvdDiv60Dir: null }),
                makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, vcsRatio360: null, exhaust14: null, rawCvd20Ratio: null, cvdDiv30Dir: null, cvdDiv60Dir: null })
            ],
            300_000,
            cfgBestDefaults
        );
        assert(resNon1m.activeTrades.length === 1, 'Non-1m null exhaust14/CVD fields must NOT silently reject trades');
        assert(resNon1m.activeTrades[0].qualityScore === 1, `Non-1m null VCS(+1) + null EX(+0) + null CVD(+0) => Q=1; got ${resNon1m.activeTrades[0].qualityScore}`);

        // qualityScore 3/3 & journal output
        const resQ3 = runSingle(1, 50, -0.10, cfgQOff);
        assert(resQ3.activeTrades[0].qualityScore === 3, `Expected Q=3 for VCS>=0.85, dirEx<=85, dirCvd<=0; got ${resQ3.activeTrades[0].qualityScore}`);
        assert(resQ3.activeTrades[0].dirExhaust14 === 50 && resQ3.activeTrades[0].dirCvd20 === -0.10, 'ActiveTrade must store dirExhaust14 and dirCvd20');
        const mdQ = exportMacroSweepJournalMarkdown('BTCUSDT', resQ3.activeTrades, resQ3.historyTrades, resQ3.summary, {
            ...cfgBestDefaults,
            indicatorFilterPreset: 'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)'
        });
        assert(mdQ.includes('EX14') && mdQ.includes('CVD20') && mdQ.includes('3/3') && mdQ.includes('1m Filter Preset:** VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)') && mdQ.includes('Unchased 20m <= 0 (PF 1.97)'), 'Journal markdown must show EX14, CVD20, Q (3/3), preset, and filter mode labels');

        // getValueAt() legend check on 5m vs 1m (25 contiguous bars)
        const dsQ5 = new DataStore();
        dsQ5.interval = '5m';
        const bars25_5m: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 25; i++) {
            const p = 100 + i * 0.5;
            bars25_5m.push([tGolden + i * 300_000, p, p + 1, p - 1, p + 0.4, 100 + i]);
        }
        dsQ5.setAll(bars25_5m);
        indQ.calculate(dsQ5);
        const leg5 = indQ.getValueAt(24, dsQ5, false, 0x334155).valueStr;
        assert(leg5.includes('EX14/CVD20: N/A (1m only)'), `5m legend must show EX14/CVD20: N/A (1m only); got ${leg5}`);

        const dsQ1 = new DataStore();
        dsQ1.interval = '1m';
        const bars25_1m: Array<[number, number, number, number, number, number]> = [];
        for (let i = 0; i < 25; i++) {
            const p = 100 + i * 0.5;
            bars25_1m.push([tGolden + i * 60_000, p, p + 1, p - 1, p + 0.4, 100 + i]);
        }
        dsQ1.setAll(bars25_1m);
        indQ.calculate(dsQ1);
        const leg1 = indQ.getValueAt(24, dsQ1, false, 0x334155).valueStr;
        assert(leg1.includes('EX14:') && leg1.includes('CVD20:'), `1m legend after warmup must show EX14: and CVD20:; got ${leg1}`);

        indQ.destroy();
    }

    // 16. atr_14 & causal 1m-inside-5m (m1_*) export columns, counter reset, gap reset, and native-mode nulls
    {
        const indM1 = new StrictCBCWaveIndicator();
        indM1.setParam('timeframe', '5m');
        indM1.setParam('largeCandleSplit', 'Off');

        const spec = indM1.getExportSpec();
        assert(spec.columns.length === 45, `Expected 45 export columns (33 + 11 + two_way_sweep_prob), got ${spec.columns.length}`);
        const reserved = new Set(['source_timestamp', 'open', 'high', 'low', 'close', 'volume']);
        for (const col of spec.columns) {
            assert(!reserved.has(col.name), `Export column '${col.name}' must not collide with reserved OHLCV columns`);
        }
        const expectedAdded = [
            'atr_14',
            'm1_mode',
            'm1_in_range',
            'm1_leg_pivots',
            'm1_leg_mss_flips',
            'm1_leg_mac_sweeps_bull',
            'm1_leg_mac_sweeps_bear',
            'm1_leg_mic_sweeps',
            'm1_leg_hl_count',
            'm1_leg_lh_count',
            'm1_leg_body_close_ratio',
            'two_way_sweep_prob'
        ];
        for (const name of expectedAdded) {
            const col = spec.columns.find(c => c.name === name);
            assert(Boolean(col && col.nullable === true), `Export spec must include nullable column '${name}'`);
        }
        const atrCol = spec.columns.find(c => c.name === 'atr_14')!;
        assert(atrCol.extract(makeTelemetry({ barIndex: 0, timestamp: tGolden, atr14: 0 })) === null, 'atr_14 returns null when atr14 <= 0');
        approxEq(atrCol.extract(makeTelemetry({ barIndex: 0, timestamp: tGolden, atr14: 12.5 })) as number, 12.5, 1e-9, 'atr_14 returns finite positive atr14');

        // 1m base + 5m HTF: populate causally, verify pivot reset & event structuralContext mirror
        const cfgHtf = {
            symbol: 'BTCUSDT',
            timeframe: '5m',
            baseIntervalMs: 60_000,
            zoneIntervalMs: 300_000,
            expectedBarsPerBucket: 5,
            isHTF: true,
            largeCandleSplit: 'Off' as const,
            sweepLabelMode: 'Continue + Prefix (U, S V, W)' as const
        };
        let stHtf = indM1.createInitialTeacherState(cfgHtf);
        const start16 = Date.UTC(2026, 0, 5, 10, 0, 0);
        let sawPositiveM1Pivots = false;
        let sawEventWithM1 = false;
        let sawPost5mPivotReset = false;
        let prev5mPivotBar = false;
        let prevM1LegPivots = 0;
        let prevBarEventPivots = 0;

        for (let i = 0; i < 160; i++) {
            // Fast 1m oscillations inside slower 5m swings to trigger both 1m pivots and 5m pivots
            const macro = Math.sin(i * 0.14) * 20;
            const micro = Math.sin(i * 1.45) * 4;
            const open = 100 + macro + micro;
            const close = open + (i % 2 === 0 ? 1.8 : -1.8);
            const high = Math.max(open, close) + 1.2;
            const low = Math.min(open, close) - 1.2;
            const step = indM1.stepBar(
                { time: start16 + i * 60_000, open, high, low, close, volume: 100 + (i % 5) * 10 },
                i,
                stHtf,
                cfgHtf,
                false
            );
            stHtf = step.nextState;
            const t = step.telemetry;

            assert(t.m1Mode === 'TREND_BULL' || t.m1Mode === 'TREND_BEAR' || t.m1Mode === 'RANGE_BULL' || t.m1Mode === 'RANGE_BEAR',
                `HTF 1m+5m must populate m1Mode at bar ${i}`);
            assert(typeof t.m1InRange === 'boolean', `HTF 1m+5m must populate boolean m1InRange at bar ${i}`);
            assert(typeof t.m1LegPivots === 'number' && t.m1LegPivots >= 0, `m1LegPivots must be non-negative number at bar ${i}`);
            if ((t.m1LegPivots ?? 0) > 0) sawPositiveM1Pivots = true;
            if (prev5mPivotBar && prevBarEventPivots > 0 && (t.m1LegPivots ?? 0) <= 1) {
                sawPost5mPivotReset = true;
            }
            const stepEvents = step.events ?? [];
            if (stepEvents.length > 0) {
                const ctx = stepEvents[0].structuralContext as Record<string, unknown>;
                assert(ctx.m1LegPivots === t.m1LegPivots, 'buildWaveEvent structuralContext.m1LegPivots must match telemetry snapshot');
                assert(ctx.m1Mode === t.m1Mode, 'buildWaveEvent structuralContext.m1Mode must match telemetry snapshot');
                assert(ctx.atr14 === (t.atr14 > 0 ? t.atr14 : null), 'buildWaveEvent structuralContext.atr14 must match atr_14');
                sawEventWithM1 = true;
                prev5mPivotBar = true;
                prevBarEventPivots = t.m1LegPivots ?? 0;
            } else {
                prev5mPivotBar = false;
                prevBarEventPivots = 0;
            }
            prevM1LegPivots = t.m1LegPivots ?? 0;
        }
        assert(sawPositiveM1Pivots, '1m+5m HTF must accumulate positive m1LegPivots');
        assert(sawEventWithM1, '1m+5m HTF must emit at least one 5m wave event with m1_* structuralContext');
        assert(sawPost5mPivotReset, 'm1 per-leg counters must reset after a 5m pivot confirms');

        // Gap reset clears m1_* accumulators back to 0 cleanly
        assert(prevM1LegPivots >= 0, 'sanity check');
        const gapBar = indM1.stepBar(
            { time: start16 + 170 * 60_000, open: 105, high: 106, low: 104, close: 105, volume: 100 },
            160,
            stHtf,
            cfgHtf,
            false
        );
        assert(
            gapBar.telemetry.m1LegPivots === 0 &&
            gapBar.telemetry.m1LegMssFlips === 0 &&
            gapBar.telemetry.m1LegMacSweepsBull === 0 &&
            gapBar.telemetry.m1LegMacSweepsBear === 0 &&
            gapBar.telemetry.m1LegMicSweeps === 0 &&
            gapBar.telemetry.m1LegHlCount === 0 &&
            gapBar.telemetry.m1LegLhCount === 0 &&
            gapBar.telemetry.m1LegBodyCloseRatio === null,
            'Timestamp gap must reset all m1_* leg counters to 0 / null'
        );

        // Native 5m (!isHTF) keeps all 10 m1_* fields strictly null
        const cfgNative5m = {
            symbol: 'BTCUSDT',
            timeframe: '5m',
            baseIntervalMs: 300_000,
            zoneIntervalMs: 300_000,
            expectedBarsPerBucket: 1,
            isHTF: false,
            largeCandleSplit: 'Off' as const,
            sweepLabelMode: 'Continue + Prefix (U, S V, W)' as const
        };
        let stN5 = indM1.createInitialTeacherState(cfgNative5m);
        for (let i = 0; i < 20; i++) {
            const p = 100 + Math.sin(i * 0.7) * 5;
            const resN5 = indM1.stepBar(
                { time: start16 + i * 300_000, open: p, high: p + 2, low: p - 2, close: p + 0.5, volume: 100 },
                i,
                stN5,
                cfgNative5m,
                false
            );
            stN5 = resN5.nextState;
            const tn = resN5.telemetry;
            assert(
                tn.m1Mode === null &&
                tn.m1InRange === null &&
                tn.m1LegPivots === null &&
                tn.m1LegMssFlips === null &&
                tn.m1LegMacSweepsBull === null &&
                tn.m1LegMacSweepsBear === null &&
                tn.m1LegMicSweeps === null &&
                tn.m1LegHlCount === null &&
                tn.m1LegLhCount === null &&
                tn.m1LegBodyCloseRatio === null,
                `Native 5m (!isHTF) must keep all 10 m1_* fields null at bar ${i}`
            );
        }

        indM1.destroy();
    }

    // 17. minSlPct stop-size guard, roundTripFeePct real-fee BE math, pending preview guard, legacy fallback, journal & legend SL%
    {
        const indCfg = new StrictCBCWaveIndicator();
        const defaultTradeCfg = indCfg.getTradeConfig();
        approxEq(defaultTradeCfg.minSlPct ?? -1, 0.20, 1e-9, 'Default minSlPct must be 0.20');
        approxEq(defaultTradeCfg.roundTripFeePct ?? -1, 0.04, 1e-9, 'Default roundTripFeePct must be 0.04');
        assert(indCfg.getExportSpec().columns.length === 45, 'getExportSpec().columns must contain 45 columns including two_way_sweep_prob');

        // 17a: minSlPct = 0.20 skips 0.14% SL (filteredByMinSlCount === 1) and takes 0.28% SL with exact 0.04% RT fee-in-R
        const openPx = 100_000;
        const quietAtr = (140 / 1.5);   // slAtrMult=1.5 => stopDist=140 => 0.14% SL
        const validAtr = (280 / 1.5);   // slAtrMult=1.5 => stopDist=280 => 0.28% SL
        const bars17 = packOhlc([
            [tGolden,              openPx, openPx + 10,  openPx - 10,  openPx],        // bar 0: quiet signal (0.14% SL)
            [tGolden + baseMs,     openPx, openPx + 10,  openPx - 10,  openPx],        // bar 1: quiet open skipped
            [tGolden + 2 * baseMs, openPx, openPx + 10,  openPx - 10,  openPx],        // bar 2: valid signal (0.28% SL)
            [tGolden + 3 * baseMs, openPx, openPx + 420, openPx - 20,  openPx + 360],  // bar 3: entry @ 100000, close=+1.286R arms BE
            [tGolden + 4 * baseMs, openPx + 200, openPx + 220, openPx, openPx + 20]    // bar 4: retraces to BE_HIT
        ]);
        const tel17 = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, atr14: quietAtr, waveNodesOnBar: [makeMacroSweepNode(101, 0, tGolden, openPx, 1, 1, 0, true)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, atr14: quietAtr }),
            makeTelemetry({ barIndex: 2, timestamp: tGolden + 2 * baseMs, atr14: validAtr, waveNodesOnBar: [makeMacroSweepNode(102, 2, tGolden + 2 * baseMs, openPx, 1, 1, 0, true)] }),
            makeTelemetry({ barIndex: 3, timestamp: tGolden + 3 * baseMs, atr14: validAtr }),
            makeTelemetry({ barIndex: 4, timestamp: tGolden + 4 * baseMs, atr14: validAtr })
        ];
        const cfgRealFee: StrictCBCWaveTradeConfig = {
            ...DEFAULT_CFG,
            minSlPct: 0.20,
            roundTripFeePct: 0.04,
            slAtrMult: 1.5,
            tpRMult: 3.0,
            beTriggerR: 1.25,
            feeCostR: 0.05
        };
        const res17 = stepMacroSweepTrades(bars17, tel17, baseMs, cfgRealFee);
        assert(res17.summary.filteredByMinSlCount === 1, `Expected filteredByMinSlCount === 1, got ${res17.summary.filteredByMinSlCount}`);
        assert(res17.historyTrades.length === 1, `Expected exactly 1 taken trade, got ${res17.historyTrades.length}`);
        const tr17 = res17.historyTrades[0];
        const expectedFeeR = (0.0004 * openPx) / 280;
        const expectedBePrice = openPx + 280 * expectedFeeR;
        approxEq(tr17.slPct ?? -1, 0.28, 1e-9, 'Taken trade slPct must be 0.28%');
        approxEq(tr17.feeR ?? -1, expectedFeeR, 1e-9, 'Taken trade feeR must equal (0.0004 * openPx) / stopDist');
        approxEq(tr17.bePrice, expectedBePrice, 1e-6, 'bePrice must sit at entry + stopDist * tradeFeeR');
        assert(tr17.status === 'BE_HIT', `Expected BE_HIT, got ${tr17.status}`);
        approxEq(tr17.realizedR, 0.0, 1e-9, 'BE_HIT with roundTripFeePct must yield exact 0.00R net');

        // 17b: minSlPct = 0 & roundTripFeePct = 0 preserve exact legacy fixed feeCostR behavior
        const cfgLegacy: StrictCBCWaveTradeConfig = {
            ...DEFAULT_CFG,
            minSlPct: 0,
            roundTripFeePct: 0,
            slAtrMult: 1.5,
            tpRMult: 3.0,
            beTriggerR: 1.25,
            feeCostR: 0.05
        };
        const barsLegacy = packOhlc([
            [tGolden,              openPx, openPx + 10,  openPx - 10, openPx],
            [tGolden + baseMs,     openPx, openPx + 500, openPx - 10, openPx + 450] // hits TP @ +3.0R on 0.14% SL (stopDist=140, tp=100420)
        ]);
        const telLegacy = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, atr14: quietAtr, waveNodesOnBar: [makeMacroSweepNode(103, 0, tGolden, openPx, 1, 1, 0, true)] }),
            makeTelemetry({ barIndex: 1, timestamp: tGolden + baseMs, atr14: quietAtr })
        ];
        const resLegacy = stepMacroSweepTrades(barsLegacy, telLegacy, baseMs, cfgLegacy);
        assert(resLegacy.summary.filteredByMinSlCount === 0, 'minSlPct=0 must not skip quiet entries');
        assert(resLegacy.historyTrades.length === 1, 'Legacy config must take quiet 0.14% SL entry');
        const trLeg = resLegacy.historyTrades[0];
        approxEq(trLeg.feeR ?? -1, 0.05, 1e-9, 'roundTripFeePct=0 must fall back to fixed feeCostR');
        approxEq(trLeg.bePrice, openPx + 140 * 0.05, 1e-6, 'Legacy bePrice must use fixed feeCostR');
        assert(trLeg.status === 'TP_HIT', `Expected TP_HIT, got ${trLeg.status}`);
        approxEq(trLeg.realizedR, 3.0 - 0.05, 1e-9, 'Legacy TP_HIT realizedR must equal tpRMult - feeCostR');

        // 17c: pendingSignal preview on last bar honors minSlPct (no fake PEND box on quiet bar)
        const barsPendQuiet = packOhlc([[tGolden, openPx, openPx + 5, openPx - 5, openPx]]);
        const telPendQuiet = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, atr14: quietAtr, waveNodesOnBar: [makeMacroSweepNode(104, 0, tGolden, openPx, 1, 1, 0, true)] })
        ];
        const resPendQuiet = stepMacroSweepTrades(barsPendQuiet, telPendQuiet, baseMs, cfgRealFee);
        assert(resPendQuiet.activeTrades.length === 0, 'Quiet pending signal (< minSlPct) must not emit PEND preview box');

        const telPendValid = [
            makeTelemetry({ barIndex: 0, timestamp: tGolden, atr14: validAtr, waveNodesOnBar: [makeMacroSweepNode(105, 0, tGolden, openPx, 1, 1, 0, true)] })
        ];
        const resPendValid = stepMacroSweepTrades(barsPendQuiet, telPendValid, baseMs, cfgRealFee);
        assert(resPendValid.activeTrades.length === 1 && resPendValid.activeTrades[0].isPendingEntry, 'Valid pending signal (>= minSlPct) must emit PEND preview box');
        approxEq(resPendValid.activeTrades[0].slPct ?? -1, 0.28, 1e-9, 'PEND preview slPct must be 0.28%');
        approxEq(resPendValid.activeTrades[0].feeR ?? -1, expectedFeeR, 1e-9, 'PEND preview feeR must use roundTripFeePct');

        // 17d: Journal markdown shows SL%, Min SL%, RT Fee%, and skipped count
        const journalMd = exportMacroSweepJournalMarkdown('BTCUSDT', resPendValid.activeTrades, res17.historyTrades, res17.summary, cfgRealFee);
        assert(journalMd.includes('Min SL%=0.20%'), 'Journal must show Min SL%=0.20%');
        assert(journalMd.includes('RT Fee=0.04%'), 'Journal must show RT Fee=0.04%');
        assert(journalMd.includes('| Skipped (SL < Min %) | 1 |'), 'Journal must show skipped min-SL count');
        assert(journalMd.includes('| SL% |') && journalMd.includes('0.28%'), 'Journal tables must display SL% column and 0.28%');

        // 17e: getValueAt() shows sl<: and active sl: when present
        const ds17 = new DataStore();
        ds17.interval = '1m';
        ds17.setAll([[tGolden, openPx, openPx + 5, openPx - 5, openPx, 100]]);
        indCfg.calculate(ds17);
        indCfg.tradeSummary = res17.summary;
        indCfg.activeTrades = resPendValid.activeTrades;
        const legendVal = indCfg.getValueAt(0, ds17, false, 0x334155);
        assert(legendVal.valueStr.includes('sl<:1'), `Expected getValueAt to include sl<:1, got ${legendVal.valueStr}`);
        assert(legendVal.valueStr.includes('sl:0.28%'), `Expected getValueAt to include sl:0.28%, got ${legendVal.valueStr}`);
        indCfg.destroy();
    }

    // 18. 6-feature L2 Logistic 2-WAY Sweep-vs-Cont predictor, labeler lifecycle, export column, and badge display/fallback
    {
        // 18a: Exact Discovery-trained constants & sigmoid math
        approxEq(STRICT_CBC_2WAY_MODEL.intercept, -0.151767, 1e-9, 'intercept');
        approxEq(STRICT_CBC_2WAY_MODEL.rngAtr.mean, 11.435141, 1e-9, 'rngAtr.mean');
        approxEq(STRICT_CBC_2WAY_MODEL.rngAtr.std, 6.629272, 1e-9, 'rngAtr.std');
        approxEq(STRICT_CBC_2WAY_MODEL.rngAtr.weight, -0.683633, 1e-9, 'rngAtr.weight');
        approxEq(STRICT_CBC_2WAY_MODEL.de10.weight, 0.204746, 1e-9, 'de10.weight');
        approxEq(STRICT_CBC_2WAY_MODEL.cvd20Dir.weight, -0.186393, 1e-9, 'cvd20Dir.weight');
        approxEq(STRICT_CBC_2WAY_MODEL.ex14Dir.weight, -0.170931, 1e-9, 'ex14Dir.weight');
        approxEq(STRICT_CBC_2WAY_MODEL.bodyCls.weight, -0.155331, 1e-9, 'bodyCls.weight');
        approxEq(STRICT_CBC_2WAY_MODEL.prevFail.weight, 0.113404, 1e-9, 'prevFail.weight');

        const pMean = computeStrictCBC2WaySweepProb({
            rngAtr: STRICT_CBC_2WAY_MODEL.rngAtr.mean,
            de10: STRICT_CBC_2WAY_MODEL.de10.mean,
            cvd20Dir: STRICT_CBC_2WAY_MODEL.cvd20Dir.mean,
            ex14Dir: STRICT_CBC_2WAY_MODEL.ex14Dir.mean,
            bodyCls: STRICT_CBC_2WAY_MODEL.bodyCls.mean,
            prevFail: STRICT_CBC_2WAY_MODEL.prevFail.mean
        });
        const expectedAtMean = 1 / (1 + Math.exp(0.151767));
        assert(pMean !== null, 'pMean must be non-null');
        approxEq(pMean!, expectedAtMean, 1e-9, 'Probability at feature means must equal sigmoid(intercept)');

        const pSwp = computeStrictCBC2WaySweepProb({
            rngAtr: 3.0,
            de10: 0.85,
            cvd20Dir: -0.45,
            ex14Dir: -220,
            bodyCls: 0,
            prevFail: 1
        });
        assert(pSwp !== null && pSwp >= 0.58 && pSwp <= 1, `High-sweep input must yield p >= 0.58, got ${pSwp}`);

        const pCnt = computeStrictCBC2WaySweepProb({
            rngAtr: 28.0,
            de10: 0.05,
            cvd20Dir: 0.45,
            ex14Dir: 40,
            bodyCls: 1,
            prevFail: 0
        });
        assert(pCnt !== null && pCnt <= 0.42 && pCnt >= 0, `High-cont input must yield p <= 0.42, got ${pCnt}`);

        assert(
            computeStrictCBC2WaySweepProb({
                rngAtr: Number.NaN,
                de10: 0.3,
                cvd20Dir: 0,
                ex14Dir: -100,
                bodyCls: 1,
                prevFail: 0
            }) === null,
            'Non-finite inputs must return null'
        );

        // 18b: Labeler prevWasFailedExtreme lifecycle + MSS snapshot (1m) vs non-1m / missing indicator fallback
        let st18 = createInitialWaveLabelerState();
        st18 = stepStrictCBCWaveLabeler(st18, makePivot(1, 0, 'low', 100)).nextState;
        st18 = stepStrictCBCWaveLabeler(st18, makePivot(2, 2, 'high', 120)).nextState;
        st18 = stepStrictCBCWaveLabeler(st18, makePivot(3, 4, 'low', 110)).nextState;
        assert(st18.prevWasFailedExtreme === false, 'Starts with prevWasFailedExtreme=false');
        // MAC_LH sets prevWasFailedExtreme = true
        st18 = stepStrictCBCWaveLabeler(st18, makePivot(4, 6, 'high', 118)).nextState;
        assert(st18.prevWasFailedExtreme === true, 'MAC_LH must set prevWasFailedExtreme=true');
        // Bearish MSS (-A < 110) with 1m context snapshots prevFail=1, bodyCls=0 (pivotClose 111 >= 110), rngAtr=|118-106|/2=6
        const mssCtx = { is1m: true, atr14: 2.0, dirEff10: 0.55, exhaust14: 120, rawCvd20Ratio: 0.25 };
        const mssStep = stepStrictCBCWaveLabeler(st18, makePivot(5, 8, 'low', 106), 'Continue + Prefix (U, S V, W)', 111, mssCtx);
        st18 = mssStep.nextState;
        const expectedMssProb = computeStrictCBC2WaySweepProb({
            rngAtr: Math.abs(118 - 106) / 2.0,
            de10: 0.55,
            cvd20Dir: -1 * 0.25,
            ex14Dir: -1 * 120,
            bodyCls: 0,
            prevFail: 1
        });
        assert(st18.inRange === true, 'Bearish MSS enters range');
        assert(st18.prevWasFailedExtreme === false, 'MSS clears prevWasFailedExtreme after snapshotting');
        assert(st18.twoWaySweepProb !== null && expectedMssProb !== null, '1m MSS must compute non-null twoWaySweepProb');
        approxEq(st18.twoWaySweepProb!, expectedMssProb!, 1e-12, 'Labeler twoWaySweepProb must match direct logistic call');

        // Stays locked across internal micro bounce
        const bounceStep = stepStrictCBCWaveLabeler(st18, makePivot(6, 10, 'high', 112), 'Continue + Prefix (U, S V, W)', 112, { ...mssCtx, dirEff10: 0.1 });
        approxEq(bounceStep.nextState.twoWaySweepProb ?? -1, expectedMssProb!, 1e-12, 'twoWaySweepProb must remain locked inside range');

        // Clears to null on range exit
        const exitStep = stepStrictCBCWaveLabeler(bounceStep.nextState, makePivot(7, 12, 'low', 100), 'Continue + Prefix (U, S V, W)', 99, mssCtx);
        assert(exitStep.nextState.inRange === false && exitStep.nextState.twoWaySweepProb === null, 'Range exit must clear twoWaySweepProb to null');

        // MAC_BRK clears prevWasFailedExtreme
        let stBrk = createInitialWaveLabelerState();
        stBrk = stepStrictCBCWaveLabeler(stBrk, makePivot(11, 0, 'low', 100)).nextState;
        stBrk = stepStrictCBCWaveLabeler(stBrk, makePivot(12, 2, 'high', 120)).nextState;
        stBrk = stepStrictCBCWaveLabeler(stBrk, makePivot(13, 4, 'low', 110)).nextState;
        stBrk = stepStrictCBCWaveLabeler(stBrk, makePivot(14, 6, 'high', 118)).nextState; // MAC_LH -> true
        assert(stBrk.prevWasFailedExtreme === true, 'MAC_LH sets prevWasFailedExtreme=true');
        stBrk = stepStrictCBCWaveLabeler(stBrk, makePivot(15, 8, 'high', 125)).nextState; // MAC_BRK -> false
        assert(stBrk.prevWasFailedExtreme === false, 'MAC_BRK must clear prevWasFailedExtreme=false');

        // Non-1m chart & missing causal indicators strictly yield null
        let stNon1m = createInitialWaveLabelerState();
        stNon1m = stepStrictCBCWaveLabeler(stNon1m, makePivot(21, 0, 'low', 100)).nextState;
        stNon1m = stepStrictCBCWaveLabeler(stNon1m, makePivot(22, 2, 'high', 120)).nextState;
        stNon1m = stepStrictCBCWaveLabeler(stNon1m, makePivot(23, 4, 'low', 110)).nextState;
        const non1mMss = stepStrictCBCWaveLabeler(stNon1m, makePivot(24, 6, 'low', 105), 'Continue + Prefix (U, S V, W)', 104, { ...mssCtx, is1m: false });
        assert(non1mMss.nextState.twoWaySweepProb === null, 'Non-1m MSS must keep twoWaySweepProb null');
        const missingCvdMss = stepStrictCBCWaveLabeler(stNon1m, makePivot(25, 6, 'low', 105), 'Continue + Prefix (U, S V, W)', 104, { ...mssCtx, rawCvd20Ratio: null });
        assert(missingCvdMss.nextState.twoWaySweepProb === null, 'Missing rawCvd20Ratio must keep twoWaySweepProb null');

        // 18c: Export spec column & 2-WAY ↕ display strings/tints in getValueAt()
        const ind18 = new StrictCBCWaveIndicator();
        const probCol = ind18.getExportSpec().columns.find(c => c.name === 'two_way_sweep_prob');
        assert(probCol !== undefined && probCol.nullable === true && probCol.type === 'number', 'two_way_sweep_prob column must be registered as nullable number');
        const sampleTel = makeTelemetry({ barIndex: 0, timestamp: tGolden, twoWaySweepProb: 0.65 });
        approxEq(probCol!.extract(sampleTel) as number, 0.65, 1e-12, 'two_way_sweep_prob extractor must return telemetry probability');

        const ds18 = new DataStore();
        ds18.interval = '1m';
        ds18.setAll([[tGolden, 100, 102, 98, 100, 100]]);
        ind18.calculate(ds18);
        const pal = (ind18 as any).getThemePalette(false);
        (ind18 as any).inRangeFlags[0] = 1;
        (ind18 as any).microPivotCounts[0] = 2;
        (ind18 as any).microFlipCounts[0] = 1;

        (ind18 as any).twoWaySweepProbs[0] = 0.65;
        const vSwp = ind18.getValueAt(0, ds18, false, 0x334155);
        assert(vSwp.valueStr.includes('2-WAY ↕ 65% SWP · mc=2 f=1'), `Expected SWP badge, got ${vSwp.valueStr}`);
        assert(vSwp.valueColor === pal.SWEEP.color, 'SWP badge must use SWEEP orange tint');

        (ind18 as any).twoWaySweepProbs[0] = 0.35;
        const vCnt = ind18.getValueAt(0, ds18, false, 0x334155);
        assert(vCnt.valueStr.includes('2-WAY ↕ 65% CNT · mc=2 f=1'), `Expected CNT badge, got ${vCnt.valueStr}`);
        assert(vCnt.valueColor === pal.TREND_BEAR.color, 'CNT badge must use TREND_BEAR purple tint');

        (ind18 as any).twoWaySweepProbs[0] = 0.50;
        const vNeu = ind18.getValueAt(0, ds18, false, 0x334155);
        assert(vNeu.valueStr.includes('2-WAY ↕ 50/50 · mc=2 f=1'), `Expected neutral split badge, got ${vNeu.valueStr}`);
        assert(vNeu.valueColor === pal.PENDING, 'Neutral badge must use PENDING tint');

        (ind18 as any).twoWaySweepProbs[0] = NaN;
        const vFb = ind18.getValueAt(0, ds18, false, 0x334155);
        assert(vFb.valueStr.includes('2-WAY ↕ 48/52 · mc=2 f=1'), `Expected non-1m fallback badge, got ${vFb.valueStr}`);
        assert(vFb.valueColor === pal.PENDING, 'Fallback badge must use PENDING tint');
        ind18.destroy();
    }

    console.log('STRICT_CBC_WAVE_ACCEPTANCE_PASSED (18/18 suites)');
}
