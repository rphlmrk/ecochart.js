import { DataStore } from '../data/DataStore';
import { alertManager } from '../alerts/AlertManager';
import {
    StrictCBCWaveIndicator,
    computeMacroSweepTradeSummary,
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
            silent: true
        });
        assert(first === true, 'First triggerStrictCBCWaveSweepAlert returns true');
        assert(second === false, 'Duplicate triggerStrictCBCWaveSweepAlert returns false');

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

    console.log('STRICT_CBC_WAVE_ACCEPTANCE_PASSED (8/8 suites)');
}
