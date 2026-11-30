import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import {
    createV5PipelineConfig,
    V5DtfxZoneLifecycleReducer,
    V5PhlBoundaryOutcomeTracker,
    V5PipelineRunner
} from '../indicators/mlr1/pipeline/V5PipelineEngine';
import {
    assertV5RepresentationZeroTierCLeakage,
    type V5CausalStructuralSnapshot,
    type V5PhlRetestCandidateRecord,
    type V5TierAConfirmationBaseline
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import type { V5DTFXLifecycleEvent } from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseDV5Step3AFailed] ${msg}`);
}

function makeWaveCandles(count: number, startTime: number, dt = 60_000): ML1Candle[] {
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

function makeDummyTierA(obsId: string, atr = 2.0): V5TierAConfirmationBaseline {
    return {
        tierAObservationId: obsId, atr14: atr,
        exhaustion14: 0, exhaustion14Valid: true, exhaustion20: 0, exhaustion20Valid: true,
        vcsRatio360: 1, vcsZScore360: 0, vcsRegime360: 0, vcsValid: true,
        vamCenterDistAtr: 0, vamSlope3Atr: 0, vamEfficiency: 0.5, vamAdx14: 25,
        vamDiSpread14: 5, vamRsi14: 55, vamTrend: 1, vamValid: true,
        sma20DistAtr: 0, sma50DistAtr: 0, sma200DistAtr: 0, sma20Above50: 1, sma50Above200: 1, smaValid: true,
        macdLineAtr: 0, macdSignalAtr: 0, macdHistAtr: 0, macdValid: true,
        bbWidth20: 0.02, bbPctB20: 0.5, bbValid: true,
        context3mAvailable: true, context3mStatus: 'AVAILABLE_VALID',
        context5mAvailable: true, context5mStatus: 'AVAILABLE_VALID'
    };
}

function makeDummyStructural(phlZoneId: string, epId: string, ts: number): V5CausalStructuralSnapshot {
    return {
        phlZoneId, phlRetestEpisodeId: epId, phlZoneTimeframe: '5m', phlZoneSide: 'PHL_BUY_ZONE',
        phlDirection: 'bull', phlZoneTop: 105, phlZoneBot: 95, phlZoneWidthAtr: 5,
        phlRetestCount: 1, phlZoneAgeBaseBars: 10, phlZoneAgeNativeBars: 2,
        touchDepthNormRaw: 0.5, touchDepthNormClamped: 0.5, closeDepthNormRaw: 0.4, closeDepthNormClamped: 0.4,
        entryConfirmation: true, entryConfirmationScore: 0.8, entryConfirmationTimestamp: ts,
        activeDemandCount: 0, activeSupplyCount: 0, historicalDemandBreakCount: 0, historicalSupplyBreakCount: 0,
        historicalDtfxLegEndedCount: 0, bestOverlapPhlToDsRatio: 0, bestOverlapDsZoneId: null,
        bestOverlapDsTimeframe: null, bestOverlapDsRetestCount: null,
        alignedActiveDsCount: 0, opposedActiveDsCount: 0, alignedActiveDsTfMask: 0
    };
}

export function runPhaseDV5Step3AAcceptanceTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Starting Step 3A (V5 Reducer & Censoring) Acceptance');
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

    runTest('1. DTFX Reducer: end-of-stream censoring (0/1/multi-retest), LEG_ENDED identity/temporal checks & batch atomicity', () => {
        const reducer = new V5DtfxZoneLifecycleReducer();
        const mkDtfx = (zoneId: string, phlLegId: string, eventType: V5DTFXLifecycleEvent['eventType'], bar: number, retestCount = 0, createdBar = bar): V5DTFXLifecycleEvent => ({
            lifecycleId: `${zoneId}:${eventType}:${bar}`,
            zoneId, symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', zoneTimeframe: '5m',
            zoneSide: 'DEMAND', zoneDirection: 'bull', eventType,
            eventDirection: eventType === 'BROKEN' ? 'bear' : (eventType === 'CREATED' || eventType === 'RETESTED') ? 'bull' : null,
            zoneActivity: eventType === 'CREATED' || eventType === 'RETESTED' ? 'ACTIVE' : eventType,
            eventRole: 'ZONE_LIFECYCLE', outcomeEligible: false, retestCount,
            retestEpisodeId: eventType === 'RETESTED' ? `${zoneId}:DS_EP${retestCount}:${t0 + bar * dt}` : null,
            zoneTop: 105, zoneBot: 100, createdSourceTimestamp: t0, createdConfirmationTimestamp: t0 + createdBar * dt,
            confirmationTimestamp: t0 + bar * dt, createdBaseBarIndex: createdBar, confirmationBaseBarIndex: bar,
            createdNativeBarIndex: Math.floor(createdBar / 5), confirmationNativeBarIndex: Math.floor(bar / 5),
            zoneAgeBaseBars: bar - createdBar, zoneAgeNativeBars: Math.floor(bar / 5) - Math.floor(createdBar / 5),
            touchDepthNormRaw: null, touchDepthNormClamped: null, closeDepthNormRaw: 0.2, closeDepthNormClamped: 0.2,
            atr14Valid: true, zoneWidthAtr: 2.5, supersededByZoneId: null, phlLegId,
            isChoch: false, fib03: 103.5, fib05: 102.5, fib07: 101.5, createdSourceBarIndex: 2,
            touchExtremePrice: null, eventClosePrice: 104
        });

        // LEG_1: Z_A (retested -> LEG_ENDED), Z_B (0 retests -> LEG_ENDED)
        // LEG_2: Z_C (BROKEN), Z_EOS_0 (active 0 retests), Z_EOS_1 (active 1 retest), Z_EOS_M (active 3 retests)
        reducer.applyEvents([mkDtfx('Z_A', 'LEG_1', 'CREATED', 5), mkDtfx('Z_B', 'LEG_1', 'CREATED', 10)], { '1m': null, '3m': null, '5m': 'LEG_1' });
        reducer.applyEvents([mkDtfx('Z_A', 'LEG_1', 'RETESTED', 12, 1, 5)], { '1m': null, '3m': null, '5m': 'LEG_1' });
        reducer.applyEvents([
            mkDtfx('Z_A', 'LEG_1', 'LEG_ENDED', 20, 1, 5),
            mkDtfx('Z_B', 'LEG_1', 'LEG_ENDED', 20, 0, 10),
            mkDtfx('Z_C', 'LEG_2', 'CREATED', 20),
            mkDtfx('Z_EOS_0', 'LEG_2', 'CREATED', 20),
            mkDtfx('Z_EOS_1', 'LEG_2', 'CREATED', 20),
            mkDtfx('Z_EOS_M', 'LEG_2', 'CREATED', 20)
        ], { '1m': null, '3m': null, '5m': 'LEG_2' });
        reducer.applyEvents([
            mkDtfx('Z_C', 'LEG_2', 'BROKEN', 25, 0, 20),
            mkDtfx('Z_EOS_1', 'LEG_2', 'RETESTED', 26, 1, 20),
            mkDtfx('Z_EOS_M', 'LEG_2', 'RETESTED', 26, 1, 20)
        ], { '1m': null, '3m': null, '5m': 'LEG_2' });
        reducer.applyEvents([mkDtfx('Z_EOS_M', 'LEG_2', 'RETESTED', 28, 2, 20)], { '1m': null, '3m': null, '5m': 'LEG_2' });
        reducer.applyEvents([mkDtfx('Z_EOS_M', 'LEG_2', 'RETESTED', 30, 3, 20)], { '1m': null, '3m': null, '5m': 'LEG_2' });

        // Negative atomicity & LEG_ENDED checks before finalize
        const snapBefore = JSON.stringify(reducer.getAllRecords());
        const expectRejectAtomic = (evs: V5DTFXLifecycleEvent[], activeLeg: string | null, label: string) => {
            let threw = false;
            try { reducer.applyEvents(evs, { '1m': null, '3m': null, '5m': activeLeg }); } catch { threw = true; }
            assert(threw && JSON.stringify(reducer.getAllRecords()) === snapBefore, `${label}: must reject atomically`);
        };
        // Valid Z_TEMP + invalid LEG_ENDED in same batch -> Z_TEMP must NOT commit!
        expectRejectAtomic([mkDtfx('Z_TEMP', 'LEG_2', 'CREATED', 31), mkDtfx('Z_EOS_0', 'WRONG_LEG', 'LEG_ENDED', 31, 0, 20)], 'LEG_3', 'batch atomicity + mismatched LEG_ENDED phlLegId');
        expectRejectAtomic([mkDtfx('Z_EOS_0', 'LEG_2', 'LEG_ENDED', 31, 0, 20)], 'LEG_2', 'LEG_ENDED while original leg still active');
        expectRejectAtomic([mkDtfx('Z_EOS_M', 'LEG_2', 'LEG_ENDED', 29, 3, 20)], 'LEG_3', 'LEG_ENDED predating latest accepted retest (29 < 30)');

        reducer.finalizeEndOfStream(35);
        const sum = reducer.getSummary();
        assert(sum.totalZonesCreated === 6 &&
            sum.zonesCompletedBrokenBeforeBoundary === 1 &&
            sum.zonesCompletedRetestedBeforeBoundary === 1 &&
            sum.zonesCensoredByLegEnded === 1 &&
            sum.zonesCensoredByEndOfStream === 3 &&
            sum.crossLegLifecycleOrOutcomeCount === 0,
            `All 3 EOS active zones (0, 1, 3 retests) must be CENSORED_END_OF_STREAM (got ${JSON.stringify(sum)})`);

        const eosM = reducer.getAllRecords().find(r => r.zoneId === 'Z_EOS_M')!;
        assert(eosM.reductionStatus === 'CENSORED_END_OF_STREAM' && eosM.terminalEventType === null && eosM.retestCountWithinLeg === 3,
            'Z_EOS_M must preserve retestCountWithinLeg=3 while classified CENSORED_END_OF_STREAM');
    });

    runTest('2. Per-horizon PHL partial censoring (H60, H120, H180), SL/TP, same-bar boundary vs GAP_RESET & pre-entry exclusion', () => {
        const mkCand = (id: string, bar: number, zoneId: string): V5PhlRetestCandidateRecord => ({
            eventId: id, phlZoneId: zoneId, phlRetestEpisodeId: `${zoneId}:EP1:${t0 + bar * dt}`,
            zoneTimeframe: '5m', zoneSide: 'PHL_BUY_ZONE', direction: 'bull',
            eventRole: 'TRADE_CANDIDATE', outcomeEligible: true, retestCount: 1,
            confirmationBarIndex: bar, confirmationTimestamp: t0 + bar * dt,
            touchDepthNormRaw: 0.5, touchDepthNormClamped: 0.5, closeDepthNormRaw: 0.4, closeDepthNormClamped: 0.4,
            entryConfirmation: true, entryConfirmationScore: 0.8, entryConfirmationTimestamp: t0 + bar * dt
        });

        // Sub-run 1: Calm candles for active-leg H180, partial H60/H120 censoring, and pre-entry exclusion
        const trackerCalm = new V5PhlBoundaryOutcomeTracker();
        const cFull = mkCand('C_FULL', 0, 'Z_ACTIVE');
        trackerCalm.enqueueCandidate(cFull, 'SOLUSDT', '1m', makeDummyTierA('OBS_0', 2), makeDummyStructural('Z_ACTIVE', cFull.phlRetestEpisodeId, t0), true);
        const cPart60 = mkCand('C_P60', 1, 'Z_P60');
        trackerCalm.enqueueCandidate(cPart60, 'SOLUSDT', '1m', makeDummyTierA('OBS_1', 2), makeDummyStructural('Z_P60', cPart60.phlRetestEpisodeId, t0 + dt), true);
        const cPart120 = mkCand('C_P120', 2, 'Z_P120');
        trackerCalm.enqueueCandidate(cPart120, 'SOLUSDT', '1m', makeDummyTierA('OBS_2', 2), makeDummyStructural('Z_P120', cPart120.phlRetestEpisodeId, t0 + 2 * dt), true);
        const cPre = mkCand('C_PRE', 24, 'Z_PRE_ENTRY');
        trackerCalm.enqueueCandidate(cPre, 'SOLUSDT', '1m', makeDummyTierA('OBS_24', 2), makeDummyStructural('Z_PRE_ENTRY', cPre.phlRetestEpisodeId, t0 + 24 * dt), true);

        const calmRows: any[] = [];
        for (let b = 1; b <= 185; b++) {
            calmRows.push(...trackerCalm.stepBar(b, { time: t0 + b * dt, open: 100, high: 101.0, low: 99.0, close: 100.5 }));
            if (b === 24) calmRows.push(...trackerCalm.censorZoneAtPhlBoundary('Z_PRE_ENTRY', 24, 'PHL_LEG_BROKEN'));
            if (b === 80) calmRows.push(...trackerCalm.censorZoneAtPhlBoundary('Z_P60', 80, 'PHL_LEG_SUPERSEDED'));
            if (b === 140) calmRows.push(...trackerCalm.censorZoneAtPhlBoundary('Z_P120', 140, 'PHL_LEG_BROKEN'));
        }
        const finCalm = trackerCalm.finalizeEndOfStream(186);
        const calmById = new Map(calmRows.map(r => [r.v5_event_id, r]));
        assert(!calmById.has('C_PRE') && finCalm.accounting.excludedMissingNextOpen === 1, 'Boundary before entry must exclude candidate');

        const rFull = calmById.get('C_FULL')!;
        assert(rFull.phl_leg_terminal_bar_index === null && rFull.phl_leg_terminal_reason === 'NONE' &&
            rFull.observation_cutoff_bar_index === 180 && rFull.censored_180 === 0 && rFull.outcome_60 === 'timeout_net_gain',
            'Active-leg H180 completion must have null phl_leg_terminal_bar_index');

        const rP60 = calmById.get('C_P60')!;
        assert(rP60.censored_60 === 0 && rP60.outcome_60 === 'timeout_net_gain' && rP60.resolved_bar_index_60 === 61 &&
            rP60.censored_120 === 1 && rP60.outcome_120 === 'censored' && rP60.censor_reason_120 === 'PHL_LEG_SUPERSEDED' && rP60.net_r_120 === null &&
            rP60.censored_180 === 1 && rP60.outcome_180 === 'censored' && rP60.resolved_bar_index_180 === 80 &&
            rP60.phl_leg_terminal_bar_index === 80 && rP60.observation_cutoff_bar_index === 80,
            'H60 complete + H120/H180 censored failed');

        const rP120 = calmById.get('C_P120')!;
        assert(rP120.censored_60 === 0 && rP120.censored_120 === 0 && rP120.censored_180 === 1 &&
            rP120.outcome_180 === 'censored' && rP120.censor_reason_180 === 'PHL_LEG_BROKEN' &&
            rP120.phl_leg_terminal_bar_index === 140 && rP120.observation_cutoff_bar_index === 140,
            'H60+H120 complete + H180 censored failed');

        // Sub-run 2: SL hit at bar 12 before boundary at bar 25
        const trackerSl = new V5PhlBoundaryOutcomeTracker();
        const cSl = mkCand('C_SL', 3, 'Z_SL');
        trackerSl.enqueueCandidate(cSl, 'SOLUSDT', '1m', makeDummyTierA('OBS_3', 2), makeDummyStructural('Z_SL', cSl.phlRetestEpisodeId, t0 + 3 * dt), true);
        const slRows: any[] = [];
        for (let b = 4; b <= 25; b++) {
            const l = b === 12 ? 96.5 : 99.0;
            slRows.push(...trackerSl.stepBar(b, { time: t0 + b * dt, open: 100, high: 101.0, low: l, close: 100.5 }));
            if (b === 25) slRows.push(...trackerSl.censorZoneAtPhlBoundary('Z_SL', 25, 'PHL_LEG_BROKEN'));
        }
        trackerSl.finalizeEndOfStream(26);
        const rSl = slRows.find(r => r.v5_event_id === 'C_SL')!;
        assert(rSl.outcome_60 === 'hard_stop' && rSl.outcome_120 === 'hard_stop' && rSl.outcome_180 === 'hard_stop' &&
            rSl.resolved_bar_index_60 === 12 && rSl.censored_180 === 0 && Math.abs(rSl.net_r_60 - (-1.05)) < 1e-12,
            'Stop before boundary failed');

        // Sub-run 3: TP hit ON EXACT SAME BAR 25 as PHL_LEG_SUPERSEDED
        const trackerTp = new V5PhlBoundaryOutcomeTracker();
        const cSameBarTp = mkCand('C_SAME_TP', 4, 'Z_SAME_TP');
        trackerTp.enqueueCandidate(cSameBarTp, 'SOLUSDT', '1m', makeDummyTierA('OBS_4', 2), makeDummyStructural('Z_SAME_TP', cSameBarTp.phlRetestEpisodeId, t0 + 4 * dt), true);
        const tpRows: any[] = [];
        for (let b = 5; b <= 25; b++) {
            const h = b === 25 ? 106.5 : 101.0;
            tpRows.push(...trackerTp.stepBar(b, { time: t0 + b * dt, open: 100, high: h, low: 99.0, close: 100.5 }));
            if (b === 25) tpRows.push(...trackerTp.censorZoneAtPhlBoundary('Z_SAME_TP', 25, 'PHL_LEG_SUPERSEDED'));
        }
        trackerTp.finalizeEndOfStream(26);
        const rSameTp = tpRows.find(r => r.v5_event_id === 'C_SAME_TP')!;
        assert(rSameTp.outcome_60 === 'full_target' && rSameTp.resolved_bar_index_60 === 25 && rSameTp.censored_60 === 0,
            'Same-bar boundary barrier hit must remain valid');

        // Sub-run 4: GAP_RESET at bar 20 (with SL-breaching candle at bar 20) -> censored at bar 19 BEFORE evaluating bar 20
        const trackerGap = new V5PhlBoundaryOutcomeTracker();
        const cGap = mkCand('C_GAP', 5, 'Z_GAP');
        trackerGap.enqueueCandidate(cGap, 'SOLUSDT', '1m', makeDummyTierA('OBS_5', 2), makeDummyStructural('Z_GAP', cGap.phlRetestEpisodeId, t0 + 5 * dt), true);
        const gapRows: any[] = [];
        for (let b = 6; b <= 25; b++) {
            if (b === 20) {
                gapRows.push(...trackerGap.censorActiveTimeframeOnGap('5m', 19, 20));
            }
            const l = b === 20 ? 90.0 : 99.0;
            gapRows.push(...trackerGap.stepBar(b, { time: t0 + b * dt, open: 100, high: 101.0, low: l, close: 100.5 }));
        }
        trackerGap.finalizeEndOfStream(26);
        const rGap = gapRows.find(r => r.v5_event_id === 'C_GAP')!;
        assert(rGap.censored_60 === 1 && rGap.outcome_60 === 'censored' && rGap.censor_reason_60 === 'GAP_RESET' &&
            rGap.resolved_bar_index_60 === 19 && rGap.phl_leg_terminal_bar_index === 20 && rGap.observation_cutoff_bar_index === 19,
            'GAP_RESET must censor at bar 19 without inspecting post-gap bar 20');
    });

    runTest('3. End-to-end V5PipelineRunner (wave + gap): zero cross-leg outcomes, zero-overlap PHL & snapshot causality', () => {
        const wave = makeWaveCandles(3000, t0, dt);
        const gapped = [...wave.slice(0, 1600), ...wave.slice(1602, 3000)];
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const runner = new V5PipelineRunner(cfg);

        const allOutcomes = [];
        const createdDtfxAtBar = new Map<string, number>();
        const terminatedDtfxAtBar = new Map<string, number>();
        let sawZeroOverlapPhl = false;
        let sawAlignedOverlapPhl = false;

        for (let i = 0; i < gapped.length; i++) {
            const step = runner.stepCandle(gapped[i]);
            allOutcomes.push(...step.completedOutcomeRows);
            for (const ev of step.lifecycleEvents) {
                if (ev.source !== 'DTFX_STRICTCBC') continue;
                if (ev.eventType === 'CREATED') {
                    createdDtfxAtBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                } else if (ev.eventType === 'BROKEN' || ev.eventType === 'LEG_ENDED' || ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                    terminatedDtfxAtBar.set(ev.zoneId, ev.confirmationBaseBarIndex);
                }
            }
            const snap = runner.getActiveSnapshotCounts(i);
            assert(snap.activeDemandCount >= 0 && snap.activeSupplyCount >= 0, 'Invalid active counts');
        }

        const fin = runner.finalize();
        allOutcomes.push(...fin.trailingOutcomeRows);
        for (const r of allOutcomes) {
            if (r.v5_aligned_active_ds_count === 0) sawZeroOverlapPhl = true;
            if (r.v5_aligned_active_ds_count > 0) sawAlignedOverlapPhl = true;
            if (r.v5_best_overlap_ds_zone_id) {
                const createdBar = createdDtfxAtBar.get(r.v5_best_overlap_ds_zone_id);
                const terminatedBar = terminatedDtfxAtBar.get(r.v5_best_overlap_ds_zone_id);
                assert(createdBar !== undefined && createdBar <= r.v5_confirmation_bar_index,
                    'Snapshot referenced future/uncreated DTFX zone');
                assert(terminatedBar === undefined || terminatedBar > r.v5_confirmation_bar_index,
                    'Terminated DTFX zone leaked into snapshot');
            }
            assert(r.resolved_bar_index_60 <= r.observation_cutoff_bar_index &&
                r.resolved_bar_index_120 <= r.observation_cutoff_bar_index &&
                r.resolved_bar_index_180 <= r.observation_cutoff_bar_index,
                'Outcome exceeded observation_cutoff_bar_index');
        }
        assert(allOutcomes.length > 0 && sawZeroOverlapPhl && sawAlignedOverlapPhl,
            'Expected both zero-overlap and aligned-overlap PHL outcome rows');
        assert(fin.candidateAccounting.crossLegOutcomeCount === 0 &&
            fin.dtfxReducerSummary.crossLegLifecycleOrOutcomeCount === 0 &&
            fin.dtfxReducerSummary.zonesCensoredByLegEnded > 0,
            'Expected zero cross-leg outcomes and positive LEG_ENDED censoring');

        assertV5RepresentationZeroTierCLeakage(Object.keys(allOutcomes[0]).filter(k => k.startsWith('tierA_') || k.startsWith('v5_')));
    });

    console.log(`\nStep 3A (V5 Reducer & Censoring) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
