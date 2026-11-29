import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import {
    buildV5PHLLegContext,
    buildV5ZoneLifecycleId,
    createDefaultV5PHLMultiConfigs,
    createInitialV5PHLMultiState,
    createInitialV5PHLState,
    getV5PHLActiveZoneViews,
    stepPHLV5,
    stepPHLV5Multi
} from '../indicators/mlr1/teachers/ProtectedHighsLowsTeacher';
import { buildCompletedNativeIndexTimeline } from '../indicators/mlr1/pipeline/V5LifecycleArtifact';
import { buildV5ZoneId, validateV5ZoneLifecycleRecord } from '../indicators/mlr1/pipeline/V5OutcomeContracts';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseBV5PhlFailed] ${msg}`);
}

function makeWaveCandles(count: number, startTime: number, intervalMs = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let p = 100;
    for (let i = 0; i < count; i++) {
        const leg = Math.floor(i / 180) % 2 === 0 ? 1 : -1;
        const swing = (i % 60) < 35 ? leg : -0.65 * leg;
        const micro = (i % 5 === 0) ? -0.4 * swing : 0.65 * swing;
        const open = p;
        const close = Math.max(20, open + micro);
        out.push({
            time: startTime + i * intervalMs,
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

export function runPhaseBV5PhlAcceptanceTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Starting Phase B (V5 PHL Entry Zones) Acceptance Suite');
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
    const wave = makeWaveCandles(1500, t0, dt);

    runTest('1. Frozen buy/sell boundaries, 1m retest episodes, uncapped counts, raw/clamped depth & linked candidates', () => {
        // pivotStrength=1, useValidPullbacks=false deterministic 1m buy zone -> 4 retests -> BROKEN
        const cfg1 = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, ['1m'], {
            pivotStrength: 1,
            useValidPullbacks: false
        })[0];
        const seq: Array<[number, number, number, number]> = [
            [100, 102, 99, 101],           // Bar 0
            [101, 105, 100, 104],          // Bar 1: PH=105
            [104, 104.5, 101, 102],        // Bar 2: confirms PH=105
            [102, 102.5, 98, 99],          // Bar 3: PL=98
            [99, 103, 98.5, 102.5],        // Bar 4: confirms PL=98 (trackLow=98)
            [102.5, 106.5, 102, 106.0],    // Bar 5: PHL_MSS_BULL breaks 105 -> PHL_BUY_ZONE [98, 105] CREATED!
            // Ep 1 (2 bars inside = 1 episode, 1 candidate)
            [106.0, 106.2, 101.0, 102.0],  // Bar 6: R1
            [102.0, 103.5, 101.5, 103.0],  // Bar 7: Stays inside (0 events, 0 candidates)
            // Exit above 105
            [105.5, 106.2, 105.2, 105.8],  // Bar 8: Exits above 105 (below new ph if any? no new ph broken)
            // Ep 2: deep wick below zoneBot=98 (low=97.0) with close=99.0 >= 98 -> raw depth > 1, clamped = 1, NOT broken!
            [105.6, 105.8, 97.0, 99.0],    // Bar 9: R2 (raw > 1)
            [105.5, 106.2, 105.2, 105.8],  // Bar 10: Exits
            [105.6, 105.8, 101.0, 102.0],  // Bar 11: R3
            [105.5, 106.2, 105.2, 105.8],  // Bar 12: Exits
            [105.6, 105.8, 101.0, 102.0],  // Bar 13: R4
            [97.5, 97.8, 96.0, 96.5]       // Bar 14: close 96.5 < 98 -> BROKEN (even if MSS_BEAR fires, BROKEN wins!)
        ];

        let st = createInitialV5PHLState();
        let buyZoneId = '';
        const retests = [];
        const candidates = [];
        const broken = [];
        const superseded = [];

        for (let i = 0; i < seq.length; i++) {
            const [o, h, l, c] = seq[i];
            assert(l <= o && o <= h && l <= c && c <= h, `Invalid OHLCV at bar ${i}`);
            const res = stepPHLV5({ time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false }, i, st, cfg1, false, 1.5);
            st = res.nextState;

            if (i === 5) {
                const cr = res.lifecycleEvents.filter(e => e.eventType === 'CREATED');
                assert(cr.length === 1 && cr[0].zoneSide === 'PHL_BUY_ZONE' && cr[0].zoneTop === 105 && cr[0].zoneBot === 98,
                    'Bar 5 must create frozen PHL_BUY_ZONE [98, 105]');
                buyZoneId = cr[0].zoneId;
            }
            if (i === 7) assert(res.lifecycleEvents.length === 0 && res.retestCandidates.length === 0, 'Consecutive inside bar must emit 0 events');
            if (i >= 6 && i <= 13) {
                const az = st.activeZones.find(z => z.zoneId === buyZoneId);
                assert(az !== undefined && az.zoneTop === 105 && az.zoneBot === 98, `Frozen bounds shifted at bar ${i}`);
            }
            if (i === 9) {
                assert(res.retestCandidates.length === 1 &&
                    res.retestCandidates[0].touchDepthNormRaw > 1.0 &&
                    res.retestCandidates[0].touchDepthNormClamped === 1.0,
                    'Deep wick must preserve raw depth > 1 while clamping to 1');
            }
            for (const le of res.lifecycleEvents) {
                if (le.eventType === 'RETESTED' && le.zoneId === buyZoneId) retests.push(le);
                if (le.eventType === 'BROKEN' && le.zoneId === buyZoneId) broken.push(le);
                if (le.eventType === 'SUPERSEDED' && le.zoneId === buyZoneId) superseded.push(le);
            }
            candidates.push(...res.retestCandidates.filter(cand => cand.phlZoneId === buyZoneId));
        }
        assert(retests.length === 4 && retests.map(r => r.retestCount).join(',') === '1,2,3,4', 'Expected 4 distinct PHL retests');
        assert(candidates.length === 4, 'Expected exactly 1 candidate per distinct PHL retest episode');
        for (let k = 0; k < 4; k++) {
            assert(candidates[k].phlRetestEpisodeId === retests[k].retestEpisodeId &&
                candidates[k].retestCount === retests[k].retestCount &&
                candidates[k].outcomeEligible === true,
                'Candidate-to-retest episode link mismatch');
        }
        assert(broken.length === 1 && superseded.length === 0 && broken[0].eventDirection === 'bear' && broken[0].retestCount === 4,
            'Protected boundary break must produce BROKEN (bear, retestCount=4) and never SUPERSEDED');
        assert(!st.activeZones.some(z => z.zoneId === buyZoneId), 'Broken PHL zone must leave active state');
    });

    runTest('2. 5m PHL zone survives mid-bucket 1m close breach when 5m closes back inside, & breaks strictly on 5m close', () => {
        const cfg5 = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, ['5m'], {
            pivotStrength: 1,
            useValidPullbacks: false
        })[0];
        // Build 4 completed 5m buckets (bars 0..19) creating 5m PHL_BUY_ZONE [98, 105] at bar 19
        const bars: Array<[number, number, number, number]> = [
            // B0 (0..4): up to 102
            [100, 101, 99.5, 100.5], [100.5, 101.5, 100, 101], [101, 102, 100.5, 101.5], [101.5, 102, 101, 101.8], [101.8, 102, 101, 101.8],
            // B1 (5..9): PH=105
            [101.8, 103, 101.5, 102.5], [102.5, 104, 102, 103.5], [103.5, 105, 103, 104.5], [104.5, 105, 103.5, 104.2], [104.2, 104.8, 103.5, 104.0],
            // B2 (10..14): confirms PH=105
            [104.0, 104.2, 102.5, 103.0], [103.0, 103.5, 101.5, 102.0], [102.0, 102.5, 101.0, 101.5], [101.5, 102.0, 100.5, 101.0], [101.0, 101.5, 100.5, 101.0],
            // B3 (15..19): PL=98
            [101.0, 101.2, 99.5, 100.0], [100.0, 100.5, 98.5, 99.0], [99.0, 99.5, 98.0, 98.5], [98.5, 99.5, 98.2, 99.0], [99.0, 99.5, 98.5, 99.2],
            // B4 (20..24): confirms PL=98
            [99.2, 101, 99, 100.5], [100.5, 102, 100, 101.5], [101.5, 103, 101, 102.5], [102.5, 104, 102, 103.5], [103.5, 104.5, 103, 104.0],
            // B5 (25..29): breaks 105 -> creates 5m PHL_BUY_ZONE [98, 105] at bar 29!
            [104.0, 105, 103.5, 104.5], [104.5, 105.5, 104, 105.2], [105.2, 106, 105, 105.8], [105.8, 106.5, 105.2, 106.0], [106.0, 106.5, 105.5, 106.2],
            // B6 (30..34): mid-bucket 1m closes BELOW 98 at bar 31 (close=97.0!), then recovers to 100.0 at bar 34 (5m close >= 98!)
            [106.2, 106.3, 103.0, 104.0], // Bar 30: 1m RETESTED (R1)
            [104.0, 104.2, 96.5, 97.0],   // Bar 31: mid-bucket 1m close < 98 -> MUST NOT BREAK 5m zone!
            [97.0, 99.0, 96.8, 98.5],
            [98.5, 100.0, 98.0, 99.5],
            [99.5, 100.5, 99.0, 100.0],    // Bar 34: 5m closes at 100.0 >= 98 -> zone MUST SURVIVE!
            // B7 (35..39): 5m bucket closes below 98 at bar 39 -> MUST BREAK strictly at bar 39!
            [100.0, 100.2, 98.5, 99.0],
            [99.0, 99.2, 97.5, 98.0],
            [98.0, 98.2, 96.5, 97.0],
            [97.0, 97.5, 96.0, 96.5],
            [96.5, 96.8, 95.5, 96.0]       // Bar 39: 5m closes at 96.0 < 98 -> BROKEN!
        ];

        let st = createInitialV5PHLState();
        let saw5mCreated = false;
        let sawMidBucketRetest = false;
        let saw5mBrokenAt39 = false;
        for (let i = 0; i < bars.length; i++) {
            const [o, h, l, c] = bars[i];
            const res = stepPHLV5({ time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false }, i, st, cfg5, false, 1.5);
            st = res.nextState;
            if (i === 29) {
                saw5mCreated = res.lifecycleEvents.some(e => e.eventType === 'CREATED' && e.zoneBot === 98 && e.zoneTop === 105);
            }
            if (i === 30) {
                sawMidBucketRetest = res.lifecycleEvents.some(e => e.eventType === 'RETESTED' && e.confirmationNativeBarIndex === 5);
            }
            if (i >= 30 && i <= 38) {
                assert(!res.lifecycleEvents.some(e => e.eventType === 'BROKEN'), `5m PHL zone prematurely broken on unfinished bar ${i}`);
                assert(st.activeZones.length === 1, `5m PHL zone must survive through bar ${i}`);
            }
            if (i === 39) {
                saw5mBrokenAt39 = res.lifecycleEvents.some(e => e.eventType === 'BROKEN' && e.eventDirection === 'bear' && e.retestCount === 1);
                assert(!st.activeZones.some(z => z.zoneSide === 'PHL_BUY_ZONE'), '5m PHL buy zone must clear at bar 39');
            }
        }
        assert(saw5mCreated && sawMidBucketRetest && saw5mBrokenAt39, 'Expected 5m creation, mid-bucket retest & own-TF close break');
    });

    runTest('3. Multi-TF (1m/3m/5m ps=8), active-zone and structural-state isolation, preflight atomicity & corrupted-state rejection', () => {
        const cfgs = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt);
        let st = createInitialV5PHLMultiState();
        const allLifecycle = [];
        const allCandidates = [];

        let saw1mIsolation = false;
        let saw3mCreateIsolation = false;
        let saw3mSupersedeIsolation = false;
        let saw5mCreateIsolation = false;
        let saw5mSupersedeIsolation = false;

        for (let i = 0; i < wave.length; i++) {
            const prevZones1m = JSON.stringify(st['1m'].activeZones);
            const prevZones3m = JSON.stringify(st['3m'].activeZones);
            const prevZones5m = JSON.stringify(st['5m'].activeZones);
            const prevPhl3m = JSON.stringify(st['3m'].phlV4State.phlState);
            const prevPhl5m = JSON.stringify(st['5m'].phlV4State.phlState);
            const prevWasOut1m = st['1m'].activeZones[0]?.wasOutsideSinceLastEvent;
            const prevWasOut3m = st['3m'].activeZones[0]?.wasOutsideSinceLastEvent;
            const prevWasOut5m = st['5m'].activeZones[0]?.wasOutsideSinceLastEvent;

            const res = stepPHLV5Multi(wave[i], i, st, cfgs, false, 1.5);
            st = res.nextState;
            allLifecycle.push(...res.lifecycleEvents);
            allCandidates.push(...res.retestCandidates);

            for (const tf of ['1m', '3m', '5m'] as const) {
                assert(st[tf].activeZones.length <= 1, `${tf} must have <= 1 active PHL zone under supersession`);
            }

            const ev1m = res.lifecycleEvents.filter(e => e.zoneTimeframe === '1m');
            const ev3m = res.lifecycleEvents.filter(e => e.zoneTimeframe === '3m');
            const ev5m = res.lifecycleEvents.filter(e => e.zoneTimeframe === '5m');

            const is3mSilentUnchanged = ev3m.length === 0 && (i + 1) % 3 !== 0 &&
                st['3m'].activeZones.length > 0 && st['3m'].activeZones[0].wasOutsideSinceLastEvent === prevWasOut3m;
            const is5mSilentUnchanged = ev5m.length === 0 && (i + 1) % 5 !== 0 &&
                st['5m'].activeZones.length > 0 && st['5m'].activeZones[0].wasOutsideSinceLastEvent === prevWasOut5m;
            const is1mSilentUnchanged = ev1m.length === 0 &&
                st['1m'].activeZones.length > 0 && st['1m'].activeZones[0].wasOutsideSinceLastEvent === prevWasOut1m;

            if (ev1m.some(e => e.eventType === 'CREATED' || e.eventType === 'SUPERSEDED') && is3mSilentUnchanged && is5mSilentUnchanged) {
                assert(JSON.stringify(st['3m'].activeZones) === prevZones3m && JSON.stringify(st['3m'].phlV4State.phlState) === prevPhl3m,
                    '1m zone event altered 3m active or structural state');
                assert(JSON.stringify(st['5m'].activeZones) === prevZones5m && JSON.stringify(st['5m'].phlV4State.phlState) === prevPhl5m,
                    '1m zone event altered 5m active or structural state');
                saw1mIsolation = true;
            }
            if (ev3m.some(e => e.eventType === 'CREATED') && is1mSilentUnchanged && is5mSilentUnchanged) {
                assert(JSON.stringify(st['1m'].activeZones) === prevZones1m, '3m creation altered 1m activeZones');
                assert(JSON.stringify(st['5m'].activeZones) === prevZones5m && JSON.stringify(st['5m'].phlV4State.phlState) === prevPhl5m,
                    '3m creation altered 5m active/structural state');
                saw3mCreateIsolation = true;
            }
            if (ev3m.some(e => e.eventType === 'SUPERSEDED') && is1mSilentUnchanged && is5mSilentUnchanged) {
                assert(JSON.stringify(st['1m'].activeZones) === prevZones1m, '3m supersession altered 1m activeZones');
                assert(JSON.stringify(st['5m'].activeZones) === prevZones5m && JSON.stringify(st['5m'].phlV4State.phlState) === prevPhl5m,
                    '3m supersession altered 5m active/structural state');
                saw3mSupersedeIsolation = true;
            }
            if (ev5m.some(e => e.eventType === 'CREATED') && is1mSilentUnchanged && is3mSilentUnchanged) {
                assert(JSON.stringify(st['1m'].activeZones) === prevZones1m, '5m creation altered 1m activeZones');
                assert(JSON.stringify(st['3m'].activeZones) === prevZones3m && JSON.stringify(st['3m'].phlV4State.phlState) === prevPhl3m,
                    '5m creation altered 3m active/structural state');
                saw5mCreateIsolation = true;
            }
            if (ev5m.some(e => e.eventType === 'SUPERSEDED') && is1mSilentUnchanged && is3mSilentUnchanged) {
                assert(JSON.stringify(st['1m'].activeZones) === prevZones1m, '5m supersession altered 1m activeZones');
                assert(JSON.stringify(st['3m'].activeZones) === prevZones3m && JSON.stringify(st['3m'].phlV4State.phlState) === prevPhl3m,
                    '5m supersession altered 3m active/structural state');
                saw5mSupersedeIsolation = true;
            }
        }

        const has5mSupersede = allLifecycle.some(e => e.zoneTimeframe === '5m' && e.eventType === 'SUPERSEDED');
        assert(saw1mIsolation && saw3mCreateIsolation && saw3mSupersedeIsolation && saw5mCreateIsolation && (!has5mSupersede || saw5mSupersedeIsolation),
            `Expected full cross-TF isolation flags (got 1m=${saw1mIsolation}, 3mC=${saw3mCreateIsolation}, 3mS=${saw3mSupersedeIsolation}, 5mC=${saw5mCreateIsolation}, 5mS=${saw5mSupersedeIsolation}, has5mSupersede=${has5mSupersede})`);
        assert(allLifecycle.some(e => e.zoneSide === 'PHL_BUY_ZONE' && e.eventType === 'CREATED'), 'Expected PHL_BUY_ZONE');
        assert(allLifecycle.some(e => e.zoneSide === 'PHL_SELL_ZONE' && e.eventType === 'CREATED'), 'Expected PHL_SELL_ZONE');
        assert(allLifecycle.some(e => e.eventType === 'BROKEN'), 'Expected BROKEN');
        assert(allLifecycle.some(e => e.eventType === 'SUPERSEDED' && e.eventDirection === null && e.supersededByZoneId !== null),
            'Expected valid SUPERSEDED');

        const brokenIds = new Set(allLifecycle.filter(e => e.eventType === 'BROKEN').map(e => e.zoneId));
        const supersededIds = new Set(allLifecycle.filter(e => e.eventType === 'SUPERSEDED').map(e => e.zoneId));
        for (const id of brokenIds) assert(!supersededIds.has(id), `Zone ${id} emitted both BROKEN and SUPERSEDED`);
        assert(allCandidates.length === allLifecycle.filter(e => e.eventType === 'RETESTED').length,
            '1 candidate per PHL RETESTED episode invariant');

        // Preflight & state corruption checks (must throw before stepping any timeframe)
        const snapBefore = JSON.stringify(st);
        const mixedCfgs = [cfgs[0], { ...cfgs[1], symbol: 'BTCUSDT' }];
        let mixedThrew = false;
        try { stepPHLV5Multi(wave[wave.length - 1], wave.length, st, mixedCfgs, false, 1.5); } catch { mixedThrew = true; }
        assert(mixedThrew && JSON.stringify(st) === snapBefore, 'Mixed symbol preflight must throw atomically');

        const badBaseCfgs = [cfgs[0], { ...cfgs[1], baseTimeframe: '3m', baseIntervalMs: 180_000 }];
        let baseThrew = false;
        try { stepPHLV5Multi(wave[wave.length - 1], wave.length, st, badBaseCfgs, false, 1.5); } catch { baseThrew = true; }
        assert(baseThrew, 'Non-1m base config must be rejected by preflight');

        let badOhlcvThrew = false;
        try { stepPHLV5Multi({ ...wave[wave.length - 1], high: 1, low: 500 }, wave.length, st, cfgs, false, 1.5); } catch { badOhlcvThrew = true; }
        assert(badOhlcvThrew, 'Invalid OHLCV candle must be rejected in preflight');

        const zTarget = st['1m'].activeZones[0] ?? st['3m'].activeZones[0] ?? st['5m'].activeZones[0];
        assert(zTarget !== undefined, 'Expected active zone for corruption test');
        const tfKey = zTarget.zoneTimeframe;
        for (const badZone of [
            { ...zTarget, zoneSide: zTarget.zoneDirection === 'bull' ? 'PHL_SELL_ZONE' : 'PHL_BUY_ZONE' },
            { ...zTarget, zoneTop: zTarget.zoneTop + 1 },
            { ...zTarget, zoneId: 'FAKE_ZONE_ID' },
            { ...zTarget, protectedLevelTimestamp: zTarget.createdConfirmationTimestamp + dt },
            { ...zTarget, protectedLevelBaseBarIndex: zTarget.createdBaseBarIndex + 1 },
            { ...zTarget, retestCount: 1, lastRetestBaseBarIndex: (st[tfKey].phlV4State.lastProcessedBarIndex ?? 0) + 10 }
        ]) {
            const badSt = { ...st, [tfKey]: { ...st[tfKey], activeZones: [badZone] } };
            let corruptThrew = false;
            try { stepPHLV5Multi(wave[wave.length - 1], wave.length, badSt as any, cfgs, false, 1.5); } catch { corruptThrew = true; }
            assert(corruptThrew, 'Corrupted active zone state must throw on preflight');
        }
    });

    runTest('4. Mid-bucket GAP_RESET, post-gap 1m/3m/5m native-index restart parity & JSON checkpoint parity', () => {
        const cfgs = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt);
        const gapped = [...wave.slice(0, 600), ...wave.slice(602, 1300)];
        let gSt = createInitialV5PHLMultiState();
        const gLifecycle = [];
        const gTimeline: number[] = [];

        for (let i = 0; i < gapped.length; i++) {
            gTimeline.push(gapped[i].time);
            const res = stepPHLV5Multi(gapped[i], i, gSt, cfgs, false, 1.5);
            gSt = res.nextState;
            gLifecycle.push(...res.lifecycleEvents);
        }

        const resets = gLifecycle.filter(e => e.eventType === 'GAP_RESET' && e.confirmationBaseBarIndex === 600);
        assert(resets.length >= 1 && resets.every(r => r.eventDirection === null && r.zoneActivity === 'GAP_RESET'),
            'Expected GAP_RESET on gap bar 600');

        const expectedByTf = {
            '1m': buildCompletedNativeIndexTimeline(gTimeline, 60_000, 60_000, true),
            '3m': buildCompletedNativeIndexTimeline(gTimeline, 180_000, 60_000, true),
            '5m': buildCompletedNativeIndexTimeline(gTimeline, 300_000, 60_000, true)
        };
        for (const tf of ['1m', '3m', '5m'] as const) {
            const postGap = gLifecycle.filter(e => e.zoneTimeframe === tf && e.eventType !== 'GAP_RESET' && e.confirmationBaseBarIndex >= 600);
            assert(postGap.some(e => e.eventType === 'CREATED'), `Expected post-gap ${tf} CREATED`);
            for (const ev of postGap) {
                assert(ev.createdNativeBarIndex === expectedByTf[tf][ev.createdBaseBarIndex], `${tf} post-gap createdNativeBarIndex mismatch`);
                assert(ev.confirmationNativeBarIndex === expectedByTf[tf][ev.confirmationBaseBarIndex], `${tf} post-gap confirmationNativeBarIndex mismatch`);
            }
        }

        // Checkpoint parity (full state + lifecycle + candidates)
        let stFull = createInitialV5PHLMultiState();
        const tailLife = [];
        const tailCand = [];
        let cpIdx = -1;
        let cpJson = '';
        for (let i = 0; i < 1100; i++) {
            const res = stepPHLV5Multi(wave[i], i, stFull, cfgs, false, 1.5);
            stFull = res.nextState;
            if (cpIdx === -1 && i > 400) {
                const views = getV5PHLActiveZoneViews(stFull, i);
                if (views.length >= 2 && views.some(v => v.zone.retestCount > 0)) {
                    cpIdx = i;
                    cpJson = JSON.stringify(stFull);
                }
            }
            if (cpIdx !== -1 && i > cpIdx) {
                tailLife.push(...res.lifecycleEvents);
                tailCand.push(...res.retestCandidates);
            }
        }
        assert(cpIdx > 0, 'Expected checkpoint with active PHL zones and nonzero retests');
        let stRest = JSON.parse(cpJson);
        const restLife = [];
        const restCand = [];
        for (let i = cpIdx + 1; i < 1100; i++) {
            const res = stepPHLV5Multi(wave[i], i, stRest, cfgs, false, 1.5);
            stRest = res.nextState;
            restLife.push(...res.lifecycleEvents);
            restCand.push(...res.retestCandidates);
        }
        assert(JSON.stringify(restLife) === JSON.stringify(tailLife) &&
            JSON.stringify(restCand) === JSON.stringify(tailCand) &&
            JSON.stringify(stRest) === JSON.stringify(stFull),
            'PHL V5 checkpoint parity mismatch');
    });

    runTest('5. Step 1 V5PHLLegContext: CREATED, RETESTED, BROKEN/SUPERSEDED-only, GAP_RESET (1m/3m/5m), isolation & determinism', () => {
        // 5a. Deterministic BROKEN WITHOUT replacement (bar 5 CREATED, bar 6 BROKEN only)
        const cfg1Pull = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, ['1m'], {
            pivotStrength: 1,
            useValidPullbacks: true
        })[0];
        const noReplSeq: Array<[number, number, number, number]> = [
            [100, 101, 99, 100.5],     // 0
            [100.5, 105, 100, 104],    // 1: PH=105
            [104, 104.5, 102, 102.5],  // 2: confirms PH=105 (pbFromHigh=102, trackHigh=null)
            [102.5, 103, 98, 99],      // 3: PL=98, validates pbFromHigh
            [99, 101, 98.5, 100.5],    // 4: confirms PL=98 -> trackLow=98, trackHigh still null
            [100.5, 106.5, 100, 106],  // 5: PHL_MSS_BULL -> CREATED Z1 [98, 105]
            [106, 106.6, 96.5, 97.0]   // 6: close < 98 -> BROKEN Z1 with NO replacement CREATED
        ];
        let stNoRepl = createInitialV5PHLState();
        let z1Id = '';
        let bar5EvId = '';
        for (let i = 0; i < noReplSeq.length; i++) {
            const [o, h, l, c] = noReplSeq[i];
            const res = stepPHLV5({ time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false }, i, stNoRepl, cfg1Pull, false, 1.5);
            stNoRepl = res.nextState;
            if (i < 5) {
                assert(res.lifecycleEvents.length === 0 &&
                    res.legContext.currentPhlLegId === null && res.legContext.previousPhlLegId === null &&
                    !res.legContext.phlLegBoundaryTriggered && res.legContext.boundaryEventType === null,
                    `Bar ${i} idle legContext mismatch`);
            } else if (i === 5) {
                assert(res.lifecycleEvents.length === 1 && res.lifecycleEvents[0].eventType === 'CREATED', 'Bar 5 must emit CREATED only');
                bar5EvId = res.lifecycleEvents[0].zoneId;
                assert(res.legContext.currentPhlLegId === bar5EvId && res.legContext.previousPhlLegId === null &&
                    res.legContext.phlLegBoundaryTriggered && res.legContext.boundaryEventType === 'CREATED',
                    'Bar 5 CREATED legContext mismatch');
                z1Id = bar5EvId;
            } else if (i === 6) {
                assert(res.lifecycleEvents.length === 1 && res.lifecycleEvents[0].eventType === 'BROKEN' &&
                    res.lifecycleEvents[0].zoneId === z1Id, 'Bar 6 must emit BROKEN only for z1Id');
                assert(res.legContext.currentPhlLegId === null && res.legContext.previousPhlLegId === z1Id &&
                    res.legContext.phlLegBoundaryTriggered && res.legContext.boundaryEventType === 'BROKEN',
                    'Bar 6 BROKEN-without-replacement must yield currentPhlLegId=null and previousPhlLegId=z1Id');
            }
        }

        // Helper unit tests using strict typed V5PHLLifecycleEvent (stepPHLV5 emits SUPERSEDED only paired with CREATED by design)
        type PHLLifecycleEv = ReturnType<typeof stepPHLV5>['lifecycleEvents'][number];
        let bar5CreatedEvent: PHLLifecycleEv | null = null;
        let bar5ActiveZone: ReturnType<typeof stepPHLV5>['nextState']['activeZones'][number] | null = null;
        {
            let tmpSt = createInitialV5PHLState();
            for (let i = 0; i <= 5; i++) {
                const [o, h, l, c] = noReplSeq[i];
                const r = stepPHLV5({ time: t0 + i * dt, open: o, high: h, low: l, close: c, volume: 100, isSynthetic: false }, i, tmpSt, cfg1Pull, false, 1.5);
                tmpSt = r.nextState;
                if (i === 5) {
                    bar5CreatedEvent = r.lifecycleEvents[0] ?? null;
                    bar5ActiveZone = tmpSt.activeZones[0] ?? null;
                }
            }
        }
        if (bar5CreatedEvent === null || bar5ActiveZone === null) {
            throw new Error('Expected typed CREATED event and active zone for z1Id.');
        }
        assert(
            bar5CreatedEvent.eventType === 'CREATED' &&
            bar5CreatedEvent.zoneId === z1Id &&
            bar5ActiveZone.zoneId === z1Id,
            'Expected typed CREATED event and active zone for z1Id.'
        );

        const z2Ts = bar5CreatedEvent.confirmationTimestamp + dt;
        const z2Id = buildV5ZoneId({
            symbol: 'SOLUSDT',
            source: 'PHL',
            timeframe: '1m',
            side: 'PHL_BUY_ZONE',
            createdSourceTimestamp: bar5CreatedEvent.createdSourceTimestamp,
            createdConfirmationTimestamp: z2Ts
        });
        const z2ActiveZone = {
            ...bar5ActiveZone,
            zoneId: z2Id,
            createdBaseBarIndex: 6,
            createdConfirmationTimestamp: z2Ts,
            createdNativeBarIndex: 6
        };
        const z2CreatedEvent: PHLLifecycleEv = {
            ...bar5CreatedEvent,
            zoneId: z2Id,
            lifecycleId: buildV5ZoneLifecycleId(z2Id, 'CREATED', 6),
            confirmationBaseBarIndex: 6,
            createdBaseBarIndex: 6,
            confirmationNativeBarIndex: 6,
            createdNativeBarIndex: 6,
            confirmationTimestamp: z2Ts,
            createdConfirmationTimestamp: z2Ts
        };
        validateV5ZoneLifecycleRecord(z2CreatedEvent);

        const supOnlyRecord: PHLLifecycleEv = {
            ...bar5CreatedEvent,
            lifecycleId: buildV5ZoneLifecycleId(z1Id, 'SUPERSEDED', 6),
            eventType: 'SUPERSEDED',
            zoneActivity: 'SUPERSEDED',
            eventDirection: null,
            supersededByZoneId: z2Id
        };
        validateV5ZoneLifecycleRecord(supOnlyRecord);
        const supOnlyCtx = buildV5PHLLegContext(z1Id, [], [supOnlyRecord], false);
        assert(supOnlyCtx.currentPhlLegId === null && supOnlyCtx.previousPhlLegId === z1Id &&
            supOnlyCtx.phlLegBoundaryTriggered && supOnlyCtx.boundaryEventType === 'SUPERSEDED',
            'Helper unit test: SUPERSEDED-only must produce null current leg');

        const brokenRecord: PHLLifecycleEv = {
            ...bar5CreatedEvent,
            lifecycleId: buildV5ZoneLifecycleId(z1Id, 'BROKEN', 6),
            eventType: 'BROKEN',
            zoneActivity: 'BROKEN',
            eventDirection: 'bear'
        };
        const gapRecord: PHLLifecycleEv = {
            ...bar5CreatedEvent,
            lifecycleId: buildV5ZoneLifecycleId(z1Id, 'GAP_RESET', 6),
            eventType: 'GAP_RESET',
            zoneActivity: 'GAP_RESET',
            eventDirection: null
        };
        const retestRecord: PHLLifecycleEv = {
            ...bar5CreatedEvent,
            lifecycleId: buildV5ZoneLifecycleId(z1Id, 'RETESTED', 6, 1),
            eventType: 'RETESTED',
            zoneActivity: 'ACTIVE',
            retestCount: 1,
            retestEpisodeId: `${z1Id}:EP1:${bar5CreatedEvent.confirmationTimestamp}`
        };
        validateV5ZoneLifecycleRecord(brokenRecord);
        validateV5ZoneLifecycleRecord(gapRecord);
        validateV5ZoneLifecycleRecord(retestRecord);

        // Positive replacement tests: Z1 -> Z2 with BROKEN+CREATED and SUPERSEDED+CREATED
        const posBrokenRepl = buildV5PHLLegContext(z1Id, [z2ActiveZone], [brokenRecord, z2CreatedEvent], false);
        assert(posBrokenRepl.currentPhlLegId === z2Id && posBrokenRepl.previousPhlLegId === z1Id &&
            posBrokenRepl.phlLegBoundaryTriggered && posBrokenRepl.boundaryEventType === 'CREATED',
            'Positive Z1->Z2 BROKEN+CREATED replacement failed');

        const posSupRepl = buildV5PHLLegContext(z1Id, [z2ActiveZone], [supOnlyRecord, z2CreatedEvent], false);
        assert(posSupRepl.currentPhlLegId === z2Id && posSupRepl.previousPhlLegId === z1Id &&
            posSupRepl.phlLegBoundaryTriggered && posSupRepl.boundaryEventType === 'CREATED',
            'Positive Z1->Z2 SUPERSEDED+CREATED replacement failed');

        // Helper negative rejection checks
        const expectHelperReject = (fn: () => unknown, label: string) => {
            let threw = false;
            try { fn(); } catch { threw = true; }
            assert(threw, `${label}: buildV5PHLLegContext must reject`);
        };
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [], false), 'unannounced active leg disappearance');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [{ ...brokenRecord, zoneId: 'WRONG_ZONE_ID' }], false), 'BROKEN mismatching prev leg');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [{ ...supOnlyRecord, zoneId: 'WRONG_ZONE_ID' }], false), 'SUPERSEDED mismatching prev leg');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [{ ...gapRecord, zoneId: 'WRONG_ZONE_ID' }], true), 'GAP_RESET mismatching prev leg');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [gapRecord, gapRecord], true), 'duplicate GAP_RESET events');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [gapRecord, bar5CreatedEvent], true), 'GAP_RESET + CREATED coexistence');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [], [brokenRecord, supOnlyRecord], false), 'BROKEN + SUPERSEDED coexistence');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [z2ActiveZone], [z2CreatedEvent], false), 'distinct replacement Z2 CREATED without BROKEN/SUPERSEDED');
        expectHelperReject(() => buildV5PHLLegContext(z1Id, [bar5ActiveZone], [retestRecord, bar5CreatedEvent], false), 'RETESTED + CREATED coexistence');

        let multiZoneThrew = false;
        try {
            buildV5PHLLegContext(z1Id, [bar5ActiveZone, { ...bar5ActiveZone, zoneId: 'B' }], [], false);
        } catch {
            multiZoneThrew = true;
        }
        assert(multiZoneThrew, 'buildV5PHLLegContext must reject > 1 active zone');

        // 5b. Multi-TF wave verifying CREATED, RETESTED, BROKEN+CREATED, SUPERSEDED+CREATED, cross-TF legContext isolation, 1m/3m/5m GAP_RESET & determinism
        const multiCfgs = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt);
        const runPass = () => {
            let st = createInitialV5PHLMultiState();
            const trace: Array<{ bar: number; tf: string; ctx: ReturnType<typeof stepPHLV5>['legContext']; life: PHLLifecycleEv[] }> = [];
            let sawCreated = false;
            let sawRetestNonBoundary = false;
            let sawBrokenWithRepl = false;
            let sawSupersededWithRepl = false;
            let sawCrossTfIsolation = false;
            let gapSeedState: typeof st | null = null;
            let gapSeedBar = -1;

            for (let i = 0; i < wave.length; i++) {
                const prevIds = {
                    '1m': st['1m'].activeZones[0]?.zoneId ?? null,
                    '3m': st['3m'].activeZones[0]?.zoneId ?? null,
                    '5m': st['5m'].activeZones[0]?.zoneId ?? null
                };
                const res = stepPHLV5Multi(wave[i], i, st, multiCfgs, false, 1.5);
                st = res.nextState;

                if (gapSeedState === null && i >= 200 &&
                    st['1m'].activeZones[0] && st['3m'].activeZones[0] && st['5m'].activeZones[0]) {
                    gapSeedState = st;
                    gapSeedBar = i;
                }

                for (const tf of ['1m', '3m', '5m'] as const) {
                    const lc = res.legContexts[tf];
                    const tfEvents = res.lifecycleEvents.filter(e => e.zoneTimeframe === tf);
                    trace.push({ bar: i, tf, ctx: lc, life: tfEvents });

                    const createdEv = tfEvents.find(e => e.eventType === 'CREATED');
                    const brokenEv = tfEvents.find(e => e.eventType === 'BROKEN');
                    const supEv = tfEvents.find(e => e.eventType === 'SUPERSEDED');

                    if (createdEv && !brokenEv && !supEv) {
                        assert(lc.currentPhlLegId === createdEv.zoneId && lc.previousPhlLegId === prevIds[tf] &&
                            lc.phlLegBoundaryTriggered && lc.boundaryEventType === 'CREATED',
                            `${tf} CREATED legContext mismatch`);
                        sawCreated = true;
                    }
                    if (tfEvents.some(e => e.eventType === 'RETESTED') && !lc.phlLegBoundaryTriggered) {
                        assert(lc.currentPhlLegId !== null && lc.currentPhlLegId === lc.previousPhlLegId && lc.boundaryEventType === null,
                            `${tf} RETESTED must not trigger a leg boundary`);
                        sawRetestNonBoundary = true;
                    }
                    if (brokenEv && createdEv) {
                        assert(lc.phlLegBoundaryTriggered && lc.boundaryEventType === 'CREATED' &&
                            lc.previousPhlLegId === brokenEv.zoneId && lc.currentPhlLegId === createdEv.zoneId &&
                            lc.previousPhlLegId !== lc.currentPhlLegId,
                            `${tf} BROKEN+CREATED same-bar legContext mismatch`);
                        sawBrokenWithRepl = true;
                    }
                    if (supEv && createdEv) {
                        assert(lc.phlLegBoundaryTriggered && lc.boundaryEventType === 'CREATED' &&
                            lc.previousPhlLegId === supEv.zoneId && lc.currentPhlLegId === createdEv.zoneId &&
                            lc.previousPhlLegId !== lc.currentPhlLegId,
                            `${tf} SUPERSEDED+CREATED legContext mismatch`);
                        sawSupersededWithRepl = true;
                    }
                    if (brokenEv && !createdEv) {
                        assert(lc.phlLegBoundaryTriggered && lc.boundaryEventType === 'BROKEN' &&
                            lc.previousPhlLegId === brokenEv.zoneId && lc.currentPhlLegId === null,
                            `${tf} BROKEN-only legContext mismatch`);
                    }
                }

                // Cross-TF legContext isolation: 1m boundary must not alter silent 3m or 5m legContexts
                if (res.legContexts['1m'].phlLegBoundaryTriggered &&
                    res.lifecycleEvents.filter(e => e.zoneTimeframe === '3m').length === 0 &&
                    res.lifecycleEvents.filter(e => e.zoneTimeframe === '5m').length === 0) {
                    assert(!res.legContexts['3m'].phlLegBoundaryTriggered && res.legContexts['3m'].currentPhlLegId === prevIds['3m'] &&
                        !res.legContexts['5m'].phlLegBoundaryTriggered && res.legContexts['5m'].currentPhlLegId === prevIds['5m'],
                        '1m transition altered 3m or 5m legContext');
                    sawCrossTfIsolation = true;
                }
            }
            assert(sawCreated && sawRetestNonBoundary && sawBrokenWithRepl && sawSupersededWithRepl && sawCrossTfIsolation,
                'Expected CREATED, RETESTED, BROKEN+CREATED, SUPERSEDED+CREATED & cross-TF isolation coverage');
            assert(gapSeedState !== null, 'Expected bar where 1m, 3m and 5m all hold active PHL zones');
            const z1m = gapSeedState['1m'].activeZones[0]!;
            const z3m = gapSeedState['3m'].activeZones[0]!;
            const z5m = gapSeedState['5m'].activeZones[0]!;
            assert(z1m.zoneTimeframe === '1m' && z3m.zoneTimeframe === '3m' && z5m.zoneTimeframe === '5m' &&
                new Set([z1m.zoneId, z3m.zoneId, z5m.zoneId]).size === 3,
                '3-TF gap seed must contain 3 distinct active zones across 1m, 3m, and 5m');
            console.log(`    ↳ 3-TF gap seed verified @ bar ${gapSeedBar}: 1m=${z1m.zoneId}, 3m=${z3m.zoneId}, 5m=${z5m.zoneId}`);

            // GAP_RESET check across ALL 3 timeframes (with active legs AND with no active legs)
            const prevGapIds = {
                '1m': gapSeedState['1m'].activeZones[0]!.zoneId,
                '3m': gapSeedState['3m'].activeZones[0]!.zoneId,
                '5m': gapSeedState['5m'].activeZones[0]!.zoneId
            };
            const gapCandle = { ...wave[gapSeedBar + 1], time: wave[gapSeedBar + 1].time };
            const gapRes = stepPHLV5Multi(gapCandle, gapSeedBar + 1, gapSeedState, multiCfgs, true, 1.5);
            for (const tf of ['1m', '3m', '5m'] as const) {
                const gc = gapRes.legContexts[tf];
                assert(gc.previousPhlLegId === prevGapIds[tf] && gc.currentPhlLegId === null &&
                    gc.phlLegBoundaryTriggered && gc.boundaryEventType === 'GAP_RESET',
                    `${tf} GAP_RESET with active leg mismatch`);
            }

            // Second gap with NO prior active leg -> phlLegBoundaryTriggered MUST still be true (GAP_RESET)
            const secondGap = stepPHLV5Multi(
                { ...gapCandle, time: gapCandle.time + dt },
                gapSeedBar + 2,
                gapRes.nextState,
                multiCfgs,
                true,
                1.5
            );
            for (const tf of ['1m', '3m', '5m'] as const) {
                const sg = secondGap.legContexts[tf];
                assert(sg.previousPhlLegId === null && sg.currentPhlLegId === null &&
                    sg.phlLegBoundaryTriggered && sg.boundaryEventType === 'GAP_RESET',
                    `${tf} GAP_RESET without active leg must still set phlLegBoundaryTriggered=true`);
            }

            return trace;
        };

        const run1 = runPass();
        const run2 = runPass();
        assert(JSON.stringify(run1) === JSON.stringify(run2), 'V5PHLLegContext and lifecycle must be 100% deterministic');
    });

    console.log(`\nPhase B (V5 PHL Entry Zones) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}

