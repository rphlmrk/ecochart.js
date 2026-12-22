import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5
} from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';
import {
    createV51PipelineConfig,
    V5DtfxZoneLifecycleReducer,
    V5PipelineRunner
} from '../indicators/mlr1/pipeline/V5PipelineEngine';
import {
    evaluateV5BodyMitigation,
    summarizeV51ZoneLifecycleAccounting,
    toV51LifecycleRecord,
    validateV51LifecycleRecord,
    validateV5DtfxZoneSummaryRecord
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseAV51MitigationFailed] ${msg}`);
}

function makeStrictCbcMitigationCandles(startTime: number, dt = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let price = 150;
    for (let i = 0; i < 1200; i++) {
        const macro = Math.floor(i / 600) % 2 === 0 ? 1 : -1;
        const medium = (i % 200) < 120 ? macro : -0.8 * macro;
        const micro = (i % 25) < 14 ? medium : -0.85 * medium;
        const open = price;
        const stepSize = 0.35 + (i % 5) * 0.08;
        const close = Math.max(30, open + micro * stepSize);
        let candle: ML1Candle = {
            time: startTime + i * dt,
            open,
            high: Math.max(open, close) + 0.4,
            low: Math.min(open, close) - 0.4,
            close,
            volume: 100 + (i % 7) * 15,
            isSynthetic: false
        };
        if (i % 45 === 15) {
            const high = Math.max(candle.high, candle.open * 1.0075);
            candle = {
                ...candle,
                high,
                close: Math.max(candle.open, Math.min(high - 0.1, candle.open * 1.0055))
            };
        }
        out.push(candle);
        price = close;
    }
    return out;
}

export function runPhaseAV51MitigationAcceptanceTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Starting Stage B Part 1 (V5.1 Teacher & Reducer Mitigation)');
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
    const cfg1 = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, ['1m'])[0];
    const leg1 = { currentPhlLegId: 'LEG_1', previousPhlLegId: null, phlLegBoundaryTriggered: true, boundaryEventType: 'CREATED' as const };
    const stayLeg1 = { currentPhlLegId: 'LEG_1', previousPhlLegId: 'LEG_1', phlLegBoundaryTriggered: false, boundaryEventType: null };
    const leg2 = { currentPhlLegId: 'LEG_2', previousPhlLegId: 'LEG_1', phlLegBoundaryTriggered: true, boundaryEventType: 'CREATED' as const };

    runTest('1. Demand wick-only, exact fib05, crossing fib05, RETESTED+MITIGATED & same-bar RETESTED surviving depth', () => {
        // Demand [98, 105], fib05 = 101.5
        const bars: Array<[number, number, number, number]> = [
            [100, 102, 99, 101],          // 0
            [101, 105, 100, 104],         // 1
            [104, 105, 102, 103],         // 2
            [103, 104, 98, 99],           // 3
            [99, 106, 98.5, 105.5],       // 4: CREATED DEMAND [98, 105], fib05=101.5
            [106.0, 107.0, 105.5, 106.5], // 5: outside above 105
            [106.0, 106.2, 100.5, 103.0], // 6: R1 wick-only past fib05 (body min=103 > 101.5) -> survives!
            [106.0, 108.0, 105.5, 107.0], // 7: ENTIRELY above 105 (low=105.5 > 105 -> outsideNow=true)
            [106.0, 106.2, 101.0, 101.5], // 8: R2 + exact body min=101.5 === fib05 -> RETESTED(R2) then MITIGATED!
            [101.5, 106.0, 99.0, 100.0]   // 9: subsequent bar -> 0 events
        ];
        let st = createInitialV5DTFXStrictCBCState();
        let zoneId = '';
        const redSameBar = new V5DtfxZoneLifecycleReducer();

        for (let i = 0; i < bars.length; i++) {
            const [o, h, l, c] = bars[i];
            assert(l <= o && o <= h && l <= c && c <= h, `Invalid OHLC at bar ${i}`);
            const res = stepDTFXStrictCBCV5(
                { time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false },
                i, st, cfg1, false, 1.5, i === 0 ? leg1 : stayLeg1, { enableBodyFib05Mitigation: true }
            );
            st = res.nextState;
            redSameBar.applyEvents(res.lifecycleEvents, { '1m': 'LEG_1', '3m': null, '5m': null });

            if (i === 4) zoneId = res.lifecycleEvents[0].zoneId;
            if (i === 6) {
                assert(res.lifecycleEvents.some(e => e.eventType === 'RETESTED' && e.retestCount === 1) &&
                    !res.lifecycleEvents.some(e => e.eventType === 'MITIGATED') && st.activeZones.length === 1,
                    'Demand wick-only at bar 6 must emit R1 and stay ACTIVE');
                const bar6Depth = evaluateV5BodyMitigation({
                    zoneDirection: 'bull', zoneTop: 105, zoneBot: 98, fib05: 101.5, open: o, close: c
                }).bodyDepthRaw;
                redSameBar.recordSurvivingBarBodyDepth(zoneId, bar6Depth, i, t0 + i * dt);

                for (const [badBar, badTs, lbl] of [
                    [i, t0 + i * dt, 'duplicate barIndex'],
                    [i + 1, t0 + i * dt, 'same timestamp with different barIndex'],
                    [i + 1, t0 + (i - 1) * dt, 'timestamp regression']
                ] as const) {
                    let threw = false;
                    try { redSameBar.recordSurvivingBarBodyDepth(zoneId, bar6Depth, badBar, badTs); } catch { threw = true; }
                    assert(threw, `recordSurvivingBarBodyDepth must reject ${lbl}`);
                }
            }
            if (i === 8) {
                const types = res.lifecycleEvents.filter(e => e.zoneId === zoneId).map(e => e.eventType);
                assert(types.join(',') === 'RETESTED,MITIGATED' && st.activeZones.every(z => z.v5ZoneId !== zoneId),
                    `Bar 8 must emit RETESTED,MITIGATED (got ${types.join(',')})`);
            }
            if (i === 9) assert(!res.lifecycleEvents.some(e => e.zoneId === zoneId), 'No event after MITIGATED');
        }

        // Separate Demand body crossing beyond fib05 (open below fib05=101.5, closing back above at 104.0!)
        let stCross = createInitialV5DTFXStrictCBCState();
        let crossMit = false;
        for (let i = 0; i < 6; i++) {
            const [o, h, l, c] = i === 5 ? [100.5, 104.5, 100.2, 104.0] : bars[i];
            const res = stepDTFXStrictCBCV5(
                { time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false },
                i, stCross, cfg1, false, 1.5, i === 0 ? leg1 : stayLeg1, { enableBodyFib05Mitigation: true }
            );
            stCross = res.nextState;
            if (i === 5) {
                const m = res.lifecycleEvents.find(e => e.eventType === 'MITIGATED');
                crossMit = m !== undefined && m.bodyMitigationPrice === 100.5 && m.bodyMitigationDepthRaw! > 0.5;
            }
        }
        assert(crossMit, 'Demand body crossing beyond fib05 (closing back above) must mitigate');
    });

    runTest('2. Supply wick-only stays ACTIVE; exact & body-crossing fib05 (closing back below) MITIGATE & stop', () => {
        // Supply [100, 107], fib05 = 103.5
        const bars: Array<[number, number, number, number]> = [
            [105, 106, 104, 104.5],     // 0
            [104.5, 105, 100, 101],     // 1: low=100
            [101, 103, 100.5, 102],     // 2
            [102, 107, 101.5, 106],     // 3: high=107
            [106, 106.5, 99, 99.5],     // 4: CREATED SUPPLY [100, 107], fib05=103.5
            [99.0, 99.5, 98.0, 98.5],   // 5: outside below 100
            [98.5, 104.5, 98.0, 102.0], // 6: wick=104.5 > fib05=103.5, body max=102 < 103.5 -> RETESTED(R1) only!
            [99.0, 99.5, 97.5, 98.5],   // 7: exits completely below 100
            [104.5, 105.0, 101.0, 101.5], // 8: body open=104.5 > 103.5 (even closing back at 101.5!) -> RETESTED(R2) + MITIGATED!
            [101.5, 106.5, 101.0, 106.0]  // 9: subsequent bar -> 0 events for mitigated zone!
        ];
        let st = createInitialV5DTFXStrictCBCState();
        let zoneId = '';
        for (let i = 0; i < bars.length; i++) {
            const [o, h, l, c] = bars[i];
            const res = stepDTFXStrictCBCV5(
                { time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false },
                i, st, cfg1, false, 1.5, i === 0 ? leg1 : stayLeg1, { enableBodyFib05Mitigation: true }
            );
            st = res.nextState;
            if (i === 4) zoneId = res.lifecycleEvents.find(e => e.zoneSide === 'SUPPLY')!.zoneId;
            if (i === 6) {
                assert(res.lifecycleEvents.some(e => e.zoneId === zoneId && e.eventType === 'RETESTED') &&
                    !res.lifecycleEvents.some(e => e.zoneId === zoneId && e.eventType === 'MITIGATED'),
                    'Supply wick-only past fib05 must NOT mitigate');
            }
            if (i === 8) {
                const mit = res.lifecycleEvents.find(e => e.zoneId === zoneId && e.eventType === 'MITIGATED');
                assert(mit !== undefined && mit.bodyMitigationPrice === 104.5 && mit.bodyMitigationDepthRaw! > 0.5 &&
                    st.activeZones.every(z => z.v5ZoneId !== zoneId),
                    'Supply body crossing fib05 (closing back below) must mitigate & stop');
            }
            if (i === 9) assert(!res.lifecycleEvents.some(e => e.zoneId === zoneId), 'No event allowed after Supply MITIGATED');
        }
        assert(st.historicalMitigatedSupplyCount === 1 && st.historicalSupplyBreakCount === 0, 'Expected 1 Supply MITIGATED');
    });

    runTest('3. Same-bar BROKEN precedence wins over MITIGATED & GAP_RESET preserves historical mitigation counts', () => {
        const bars: Array<[number, number, number, number]> = [
            [100, 102, 99, 101], [101, 105, 100, 104], [104, 105, 102, 103], [103, 104, 98, 99],
            [99, 106, 98.5, 105.5],
            [105.5, 106.0, 97.0, 97.5] // Bar 5: close=97.5 < 98 -> BROKEN wins over MITIGATED!
        ];
        let st = createInitialV5DTFXStrictCBCState();
        let bar5Types: string[] = [];
        for (let i = 0; i < bars.length; i++) {
            const [o, h, l, c] = bars[i];
            const res = stepDTFXStrictCBCV5(
                { time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false },
                i, st, cfg1, false, 1.5, i === 0 ? leg1 : stayLeg1, { enableBodyFib05Mitigation: true }
            );
            st = res.nextState;
            if (i === 5) bar5Types = res.lifecycleEvents.map(e => e.eventType);
        }
        assert(bar5Types.includes('BROKEN') && !bar5Types.includes('MITIGATED') &&
            st.historicalDemandBreakCount === 1 && st.historicalMitigatedDemandCount === 0,
            'BROKEN must win over MITIGATED on invalidating close');

        // GAP_RESET preserves historicalMitigated counts
        const stWithHist = { ...st, historicalMitigatedDemandCount: 2, historicalMitigatedSupplyCount: 1 };
        const gapRes = stepDTFXStrictCBCV5(
            { time: t0 + 10 * dt, open: 100, high: 101, low: 99, close: 100, volume: 100, isSynthetic: false },
            6, stWithHist, cfg1, true, 1.5,
            { currentPhlLegId: null, previousPhlLegId: 'LEG_1', phlLegBoundaryTriggered: true, boundaryEventType: 'GAP_RESET' },
            { enableBodyFib05Mitigation: true }
        );
        assert(gapRes.nextState.historicalMitigatedDemandCount === 2 && gapRes.nextState.historicalMitigatedSupplyCount === 1,
            'GAP_RESET must preserve historical mitigation counters');
    });

    runTest('4. Deterministic LEG_ENDED without carry-forward; MITIGATED Z1 receives no LEG_ENDED; 3m increments once', () => {
        // Verified sequence: Z1 created bar 4, Z1 MITIGATED bar 6, Z2 created bar 7 (stays unmitigated), LEG_2 begins bar 9!
        const bars: Array<[number, number, number, number]> = [
            [100, 102, 99, 101],        // 0
            [101, 105, 100, 104],       // 1
            [104, 105, 102, 103],       // 2
            [103, 104, 98, 99],         // 3
            [99, 106, 98.5, 105.5],     // 4: CREATED Z1 [98, 105], fib05=101.5
            [106.0, 107.0, 105.5, 106.5], // 5
            [106.5, 107.0, 101.0, 101.5], // 6: Bearish flip (t=107, phaseLow=101.0) + Z1 MITIGATED!
            [101.5, 108.0, 101.2, 107.5], // 7: Bullish flip & bosUp above 107 -> CREATED Z2 [101.0, 107.0], fib05=104.0
            [107.5, 108.5, 107.2, 108.0], // 8: Z2 stays ACTIVE & UNMITIGATED
            [108.0, 108.5, 107.5, 108.0]  // 9: LEG_2 starts -> Z2 LEG_ENDED only!
        ];
        let st = createInitialV5DTFXStrictCBCState();
        let z1Id = '';
        let z2Id = '';
        const z1EventsAfter6: string[] = [];
        let bar9Events: readonly any[] = [];

        for (let i = 0; i < bars.length; i++) {
            const [o, h, l, c] = bars[i];
            const ctx = i === 0 ? leg1 : i === 9 ? leg2 : stayLeg1;
            const res = stepDTFXStrictCBCV5(
                { time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false },
                i, st, cfg1, false, 1.5, ctx, { enableBodyFib05Mitigation: true }
            );
            st = res.nextState;
            if (i === 4) {
                const created4 = res.lifecycleEvents.filter(e => e.eventType === 'CREATED');
                assert(created4.length === 1, `Bar 4 must emit exactly 1 CREATED event (got ${created4.length})`);
                z1Id = created4[0].zoneId;
            }
            if (i === 6) {
                assert(res.lifecycleEvents.some(e => e.zoneId === z1Id && e.eventType === 'MITIGATED'), 'Bar 6 must mitigate Z1');
            }
            if (i >= 7) {
                for (const ev of res.lifecycleEvents) {
                    if (ev.zoneId === z1Id) z1EventsAfter6.push(ev.eventType);
                }
            }
            if (i === 7) {
                const created7 = res.lifecycleEvents.filter(e => e.eventType === 'CREATED');
                assert(created7.length === 1 && created7[0].zoneTop === 107 && created7[0].zoneBot === 101,
                    'Expected exactly one CREATED event (Z2 [101, 107]) at bar 7');
                z2Id = created7[0].zoneId;
                assert(!res.lifecycleEvents.some(e => e.zoneId === z2Id && e.eventType === 'MITIGATED'),
                    'Newly created Z2 must not be mitigated on its creation candle');
                assert(!res.lifecycleEvents.some(e => e.zoneId === z2Id && (e.eventType === 'RETESTED' || e.eventType === 'BROKEN')),
                    'Bar 7 must emit 0 RETESTED/BROKEN events for Z2');
            }
            if (i === 8) {
                assert(!res.lifecycleEvents.some(e => e.zoneId === z2Id && (e.eventType === 'RETESTED' || e.eventType === 'BROKEN' || e.eventType === 'MITIGATED')),
                    'Z2 must stay clean before bar 9 LEG_ENDED');
            }
            if (i === 9) bar9Events = res.lifecycleEvents;
        }
        assert(z1EventsAfter6.length === 0, 'Mitigated Z1 must never emit any later event');
        const legEndedIds = bar9Events.filter(e => e.eventType === 'LEG_ENDED').map(e => e.zoneId);
        assert(legEndedIds.length === 1 && legEndedIds[0] === z2Id && !legEndedIds.includes(z1Id) &&
            st.activeZones.length === 0 && st.currentPhlLegId === 'LEG_2',
            'Bar 9 must emit LEG_ENDED for Z2 only and leave LEG_2 empty');

        // 3m config increments 3m mitigation counter strictly once per mitigated 3m zone (not once per 1m bar)
        const cfg3 = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, ['3m'])[0];
        const wave = makeStrictCbcMitigationCandles(t0, dt);
        const runner3m = new V5PipelineRunner(createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, timeframes: ['3m'] }));
        let evMit3m = 0;
        for (const c of wave) {
            const s = runner3m.stepCandle(c);
            evMit3m += s.v51LifecycleEvents!.filter(e => e.zoneTimeframe === '3m' && e.eventType === 'MITIGATED').length;
        }
        const fin3m = runner3m.finalize();
        assert(evMit3m > 0 && runner3m.getHistoricalMitigatedCounts().total === evMit3m &&
            fin3m.dtfxV51Summary!.zonesCompletedMitigated === evMit3m,
            '3m mitigation counter must equal exact 3m MITIGATED event count');
        void cfg3;
    });

    runTest('5. Reducer rejects forged candle/body evidence, tests canonical bridge, 0 sentinel & V51Runner wave', () => {
        const red = new V5DtfxZoneLifecycleReducer();
        const mkEv = (type: 'CREATED' | 'MITIGATED', bar: number, o: number, c: number, bodyP: number | null, bodyD: number | null): any => ({
            lifecycleId: `Z1:${type}:${bar}`, zoneId: 'Z1', symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC',
            zoneTimeframe: '1m', zoneSide: 'DEMAND', zoneDirection: 'bull', eventType: type,
            eventDirection: type === 'CREATED' ? 'bull' : null, zoneActivity: type === 'CREATED' ? 'ACTIVE' : 'MITIGATED',
            eventRole: 'ZONE_LIFECYCLE', outcomeEligible: false, retestCount: 0, retestEpisodeId: null,
            zoneTop: 110, zoneBot: 100, createdSourceTimestamp: t0, createdConfirmationTimestamp: t0,
            confirmationTimestamp: t0 + bar * dt, createdBaseBarIndex: 0, confirmationBaseBarIndex: bar,
            createdNativeBarIndex: 0, confirmationNativeBarIndex: bar, zoneAgeBaseBars: bar, zoneAgeNativeBars: bar,
            touchDepthNormRaw: null, touchDepthNormClamped: null, closeDepthNormRaw: 0.6, closeDepthNormClamped: 0.6,
            atr14Valid: true, zoneWidthAtr: 5, supersededByZoneId: null, phlLegId: 'LEG_1',
            eventOpenPrice: o, eventClosePrice: c, bodyMitigationPrice: bodyP, bodyMitigationDepthRaw: bodyD
        });
        red.applyEvents([mkEv('CREATED', 0, 108, 111, null, null)], { '1m': 'LEG_1', '3m': null, '5m': null });

        // Reject forged / missing / NaN / undefined body mitigation evidence using fresh isolated reducers
        for (const [badMit, label] of [
            [mkEv('MITIGATED', 2, 104, 108, null, 0.6), 'null bodyMitigationPrice'],
            [mkEv('MITIGATED', 2, 104, 108, undefined as any, 0.6), 'undefined bodyMitigationPrice'],
            [mkEv('MITIGATED', 2, 104, 108, Number.NaN, 0.6), 'NaN bodyMitigationPrice'],
            [mkEv('MITIGATED', 2, 104, 108, 104, null), 'null bodyMitigationDepthRaw'],
            [mkEv('MITIGATED', 2, 104, 108, 104, undefined as any), 'undefined bodyMitigationDepthRaw'],
            [mkEv('MITIGATED', 2, 104, 108, 104, Number.NaN), 'NaN bodyMitigationDepthRaw'],
            [mkEv('MITIGATED', 2, 106, 108, 106, 0.4), 'candle did not reach fib05'],
            [mkEv('MITIGATED', 2, 107, 108, 104, 0.6), 'forged bodyMitigationPrice vs actual candle (107,108)']
        ] as const) {
            const isolated = new V5DtfxZoneLifecycleReducer();
            isolated.applyEvents([mkEv('CREATED', 0, 108, 111, null, null)], { '1m': 'LEG_1', '3m': null, '5m': null });
            let threw = false;
            try { isolated.applyEvents([badMit], { '1m': 'LEG_1', '3m': null, '5m': null }); } catch { threw = true; }
            assert(threw, `Reducer must reject MITIGATED (${label})`);
        }
        void red;

        // Negative checks on validateV51LifecycleRecord
        const validCreatedV51 = {
            ...mkEv('CREATED', 0, 108, 111, null, null),
            mitigationStatus: 'UNMITIGATED' as const,
            isMitigated: false,
            mitigatedBaseBarIndex: null,
            mitigatedTimestamp: null,
            mitigationDepthRaw: null,
            bodyMitigationPrice: null,
            mitigationThreshold: 0.5 as const
        };
        const validMitigatedV51 = {
            ...mkEv('MITIGATED', 2, 104, 108, 104, 0.6),
            mitigationStatus: 'MITIGATED' as const,
            isMitigated: true,
            mitigatedBaseBarIndex: 2,
            mitigatedTimestamp: t0 + 2 * dt,
            mitigationDepthRaw: 0.6,
            bodyMitigationPrice: 104,
            mitigationThreshold: 0.5 as const
        };
        validateV51LifecycleRecord(validCreatedV51);
        validateV51LifecycleRecord(validMitigatedV51);
        for (const [badRec, lbl] of [
            [{ ...validCreatedV51, isMitigated: true }, 'CREATED with isMitigated=true'],
            [{ ...validCreatedV51, mitigationDepthRaw: 0.1 }, 'CREATED with non-null mitigationDepthRaw'],
            [{ ...validMitigatedV51, bodyMitigationPrice: Number.NaN }, 'MITIGATED with NaN bodyMitigationPrice'],
            [{ ...validMitigatedV51, mitigationDepthRaw: 0.4 }, 'MITIGATED with depth < 0.5'],
            [{ ...validMitigatedV51, mitigationThreshold: 0.7 as any }, 'invalid mitigationThreshold']
        ] as const) {
            let threw = false;
            try { validateV51LifecycleRecord(badRec); } catch { threw = true; }
            assert(threw, `validateV51LifecycleRecord must reject ${lbl}`);
        }

        // Immediate termination before any surviving bar -> explicit 0.0 unmitigated depth sentinel
        const redImmediate = new V5DtfxZoneLifecycleReducer();
        redImmediate.applyEvents([mkEv('CREATED', 0, 108, 111, null, null)], { '1m': 'LEG_1', '3m': null, '5m': null });
        redImmediate.applyEvents([{
            ...mkEv('CREATED', 1, 110, 111, null, null),
            lifecycleId: 'Z1:LEG_ENDED:1', eventType: 'LEG_ENDED', eventDirection: null, zoneActivity: 'LEG_ENDED'
        }], { '1m': 'LEG_2', '3m': null, '5m': null });
        redImmediate.finalizeEndOfStream(1, t0 + dt);
        const immSum = redImmediate.getV51ZoneSummaries()[0];
        assert(immSum.mitigation_status === 'UNMITIGATED' && immSum.mitigation_depth_raw === 0,
            'Immediate unmitigated termination must record explicit 0.0 depth sentinel');

        // End-to-end V51 V5PipelineRunner wave test checking canonical Stage A bridge fields
        const wave = makeStrictCbcMitigationCandles(t0, dt);
        const runner = new V5PipelineRunner(createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt }));
        const allV51Life = [];
        let prevMitTotal = 0;

        for (let i = 0; i < wave.length; i++) {
            const step = runner.stepCandle(wave[i]);
            const v51Bar = step.v51LifecycleEvents!;
            allV51Life.push(...v51Bar);

            for (const r of v51Bar) {
                if (r.eventType === 'MITIGATED') {
                    assert(r.isMitigated && r.mitigationStatus === 'MITIGATED' &&
                        r.mitigatedBaseBarIndex === i && r.mitigatedTimestamp === wave[i].time &&
                        r.bodyMitigationPrice !== null && r.mitigationDepthRaw !== null && r.mitigationDepthRaw >= 0.5 - 1e-12,
                        'MITIGATED canonical Stage A fields mismatch');
                } else {
                    assert(!r.isMitigated && r.mitigationStatus === 'UNMITIGATED' &&
                        r.mitigatedBaseBarIndex === null && r.mitigatedTimestamp === null &&
                        r.bodyMitigationPrice === null && r.mitigationDepthRaw === null &&
                        r.mitigationThreshold === 0.5,
                        'Non-mitigated canonical Stage A fields must remain UNMITIGATED/null');
                }
            }
            const curMit = runner.getHistoricalMitigatedCounts().total;
            assert(curMit === prevMitTotal + v51Bar.filter(e => e.eventType === 'MITIGATED').length, 'Causal mitigation counter mismatch');
            prevMitTotal = curMit;
        }

        const fin = runner.finalize();
        const summaries = fin.dtfxZoneSummaries!;
        const v51Sum = fin.dtfxV51Summary!;
        const lifeAcct = summarizeV51ZoneLifecycleAccounting(allV51Life);
        assert(summaries.length === v51Sum.totalZonesCreated && v51Sum.zonesCompletedMitigated === lifeAcct.dtfxMitigatedCount &&
            lifeAcct.dtfxMitigatedCount > 0 && v51Sum.zonesCensoredByLegEnded > 0 &&
            v51Sum.crossLegLifecycleOrOutcomeCount === 0 && fin.candidateAccounting.crossLegOutcomeCount === 0,
            'V5.1 summary, lifecycle, and teacher reconciliation failed');
        for (const s of summaries) validateV5DtfxZoneSummaryRecord(s);
    });

    runTest('6. Direct validateV51LifecycleRecord negative checks (MITIGATED & non-MITIGATED)', () => {
        const wave = makeStrictCbcMitigationCandles(t0, dt);
        const runner = new V5PipelineRunner(createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt }));
        let createdSample: ReturnType<typeof toV51LifecycleRecord> | null = null;
        let mitigatedSample: ReturnType<typeof toV51LifecycleRecord> | null = null;

        for (const c of wave) {
            const step = runner.stepCandle(c);
            for (const r of step.v51LifecycleEvents!) {
                if (!createdSample && r.eventType === 'CREATED') createdSample = r;
                if (!mitigatedSample && r.eventType === 'MITIGATED') mitigatedSample = r;
            }
            if (createdSample && mitigatedSample) break;
        }
        assert(createdSample !== null && mitigatedSample !== null, 'Expected real CREATED and MITIGATED V51ZoneLifecycleRecords');

        const mustThrow = (label: string, rec: any) => {
            let threw = false;
            try { validateV51LifecycleRecord(rec); } catch { threw = true; }
            assert(threw, `validateV51LifecycleRecord must reject ${label}`);
        };

        // Invalid MITIGATED cases
        mustThrow('MITIGATED with wrong threshold', { ...mitigatedSample, mitigationThreshold: 0.49 });
        mustThrow('MITIGATED with outcomeEligible=true', { ...mitigatedSample, outcomeEligible: true });
        mustThrow('MITIGATED with non-null eventDirection', { ...mitigatedSample, eventDirection: 'bull' });
        mustThrow('MITIGATED with UNMITIGATED status', { ...mitigatedSample, mitigationStatus: 'UNMITIGATED' });
        mustThrow('MITIGATED with isMitigated=false', { ...mitigatedSample, isMitigated: false });
        mustThrow('MITIGATED with mismatched mitigatedBaseBarIndex', { ...mitigatedSample, mitigatedBaseBarIndex: mitigatedSample.confirmationBaseBarIndex - 1 });
        mustThrow('MITIGATED with mismatched mitigatedTimestamp', { ...mitigatedSample, mitigatedTimestamp: mitigatedSample.confirmationTimestamp - dt });
        mustThrow('MITIGATED with depth < 0.5', { ...mitigatedSample, mitigationDepthRaw: 0.499 });
        mustThrow('MITIGATED with non-positive bodyMitigationPrice', { ...mitigatedSample, bodyMitigationPrice: 0 });

        // Invalid non-MITIGATED cases
        mustThrow('CREATED with MITIGATED status', { ...createdSample, mitigationStatus: 'MITIGATED' });
        mustThrow('CREATED with isMitigated=true', { ...createdSample, isMitigated: true });
        mustThrow('CREATED with non-null mitigation fields', { ...createdSample, bodyMitigationPrice: 100 });
    });

    console.log(`\nStage B Part 1 (V5.1 Teacher & Reducer Mitigation) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
