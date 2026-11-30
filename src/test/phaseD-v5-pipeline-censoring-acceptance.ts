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

function makeDummyStructural(phlZoneId: string, epId: string, _bar: number, ts: number): V5CausalStructuralSnapshot {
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

    runTest('1. DTFX Lifecycle Reducer: LEG_ENDED is censored/completed (never BROKEN), zero cross-leg transitions', () => {
        const reducer = new V5DtfxZoneLifecycleReducer();
        const mkDtfx = (zoneId: string, phlLegId: string, eventType: V5DTFXLifecycleEvent['eventType'], bar: number, retestCount = 0): V5DTFXLifecycleEvent => ({
            lifecycleId: `${zoneId}:${eventType}:${bar}`,
            zoneId, symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', zoneTimeframe: '5m',
            zoneSide: 'DEMAND', zoneDirection: 'bull', eventType,
            eventDirection: eventType === 'BROKEN' ? 'bear' : (eventType === 'CREATED' || eventType === 'RETESTED') ? 'bull' : null,
            zoneActivity: eventType === 'CREATED' || eventType === 'RETESTED' ? 'ACTIVE' : eventType,
            eventRole: 'ZONE_LIFECYCLE', outcomeEligible: false, retestCount,
            retestEpisodeId: eventType === 'RETESTED' ? `${zoneId}:DS_EP${retestCount}:${t0 + bar * dt}` : null,
            zoneTop: 105, zoneBot: 100, createdSourceTimestamp: t0, createdConfirmationTimestamp: t0 + 5 * dt,
            confirmationTimestamp: t0 + bar * dt, createdBaseBarIndex: 5, confirmationBaseBarIndex: bar,
            createdNativeBarIndex: 1, confirmationNativeBarIndex: Math.floor(bar / 5),
            zoneAgeBaseBars: bar - 5, zoneAgeNativeBars: Math.floor(bar / 5) - 1,
            touchDepthNormRaw: null, touchDepthNormClamped: null, closeDepthNormRaw: 0.2, closeDepthNormClamped: 0.2,
            atr14Valid: true, zoneWidthAtr: 2.5, supersededByZoneId: null, phlLegId,
            isChoch: false, fib03: 103.5, fib05: 102.5, fib07: 101.5, createdSourceBarIndex: 2,
            touchExtremePrice: null, eventClosePrice: 104
        });

        // Zone A: CREATED in LEG_1, RETESTED in LEG_1, LEG_ENDED at bar 20 -> COMPLETED_RETESTED_BEFORE_LEG_END
        // Zone B: CREATED in LEG_1, no retest, LEG_ENDED at bar 20 -> CENSORED_LEG_ENDED
        // Zone C: CREATED in LEG_2, BROKEN in LEG_2 -> COMPLETED_BROKEN
        reducer.applyEvents([mkDtfx('Z_A', 'LEG_1', 'CREATED', 5), mkDtfx('Z_B', 'LEG_1', 'CREATED', 10)], { '1m': null, '3m': null, '5m': 'LEG_1' });
        reducer.applyEvents([mkDtfx('Z_A', 'LEG_1', 'RETESTED', 12, 1)], { '1m': null, '3m': null, '5m': 'LEG_1' });
        reducer.applyEvents([
            mkDtfx('Z_A', 'LEG_1', 'LEG_ENDED', 20, 1),
            mkDtfx('Z_B', 'LEG_1', 'LEG_ENDED', 20, 0),
            mkDtfx('Z_C', 'LEG_2', 'CREATED', 20, 0)
        ], { '1m': null, '3m': null, '5m': 'LEG_2' });
        reducer.applyEvents([mkDtfx('Z_C', 'LEG_2', 'BROKEN', 25, 0)], { '1m': null, '3m': null, '5m': 'LEG_2' });
        reducer.finalizeEndOfStream(30);

        const sum = reducer.getSummary();
        assert(sum.totalZonesCreated === 3 &&
            sum.zonesCompletedBrokenBeforeBoundary === 1 &&
            sum.zonesCompletedRetestedBeforeBoundary === 1 &&
            sum.zonesCensoredByLegEnded === 1 &&
            sum.crossLegLifecycleOrOutcomeCount === 0,
            `Unexpected reducer summary: ${JSON.stringify(sum)}`);

        // Cross-leg retest after LEG_ENDED must be rejected
        let crossThrew = false;
        try {
            reducer.applyEvents([mkDtfx('Z_A', 'LEG_1', 'RETESTED', 22, 2)], { '1m': null, '3m': null, '5m': 'LEG_2' });
        } catch { crossThrew = true; }
        assert(crossThrew, 'Reducer must reject post-LEG_ENDED cross-leg event');
    });

    runTest('2. PHL Outcome Censoring: completed-before-boundary stays valid; unfinished at boundary is CENSORED (not failure)', () => {
        const tracker = new V5PhlBoundaryOutcomeTracker();
        const mkCand = (id: string, bar: number, zoneId: string): V5PhlRetestCandidateRecord => ({
            eventId: id, phlZoneId: zoneId, phlRetestEpisodeId: `${zoneId}:EP1:${t0 + bar * dt}`,
            zoneTimeframe: '5m', zoneSide: 'PHL_BUY_ZONE', direction: 'bull',
            eventRole: 'TRADE_CANDIDATE', outcomeEligible: true, retestCount: 1,
            confirmationBarIndex: bar, confirmationTimestamp: t0 + bar * dt,
            touchDepthNormRaw: 0.5, touchDepthNormClamped: 0.5, closeDepthNormRaw: 0.4, closeDepthNormClamped: 0.4,
            entryConfirmation: true, entryConfirmationScore: 0.8, entryConfirmationTimestamp: t0 + bar * dt
        });

        // Candidate 1 (Z_HIT): confirms bar 0, enters bar 1 at open=100 (SL=97, TP=106), hits TP=106 at bar 15, Z_HIT superseded at bar 25 -> COMPLETED full_target!
        const c1 = mkCand('CAND_1', 0, 'Z_HIT');
        tracker.enqueueCandidate(c1, 'SOLUSDT', '1m', makeDummyTierA('OBS_0', 2), makeDummyStructural('Z_HIT', c1.phlRetestEpisodeId, 0, t0), true);

        // Candidate 2 (Z_CENS): confirms bar 2, enters bar 3 at open=100 with atr=5 (SL=92.5, TP=115), never hits SL/TP, Z_CENS BROKEN at bar 25 -> CENSORED on all 3 horizons!
        const c2 = mkCand('CAND_2', 2, 'Z_CENS');
        tracker.enqueueCandidate(c2, 'SOLUSDT', '1m', makeDummyTierA('OBS_2', 5), makeDummyStructural('Z_CENS', c2.phlRetestEpisodeId, 2, t0 + 2 * dt), true);

        const rows: any[] = [];
        for (let b = 1; b <= 25; b++) {
            const h = b === 15 ? 106.5 : 101;
            const l = 99;
            rows.push(...tracker.stepBar(b, { time: t0 + b * dt, open: 100, high: h, low: l, close: 100.5 }));
            if (b === 25) {
                rows.push(...tracker.censorZoneAtPhlBoundary('Z_HIT', 25, 'PHL_LEG_SUPERSEDED'));
                rows.push(...tracker.censorZoneAtPhlBoundary('Z_CENS', 25, 'PHL_LEG_BROKEN'));
            }
        }
        const fin = tracker.finalizeEndOfStream(26);
        assert(rows.length === 2 && fin.remainingRows.length === 0, 'Expected 2 finalized rows');

        const rHit = rows.find(r => r.v5_event_id === 'CAND_1')!;
        const rCens = rows.find(r => r.v5_event_id === 'CAND_2')!;
        assert(rHit.outcome_60 === 'full_target' && rHit.outcome_120 === 'full_target' && rHit.outcome_180 === 'full_target' &&
            rHit.resolved_bar_index_60 === 15 && rHit.censored_60 === 0 && rHit.net_r_60 === 1.95,
            'Completed-before-boundary barrier hit must remain valid');
        assert(rCens.outcome_60 === 'censored' && rCens.outcome_120 === 'censored' && rCens.outcome_180 === 'censored' &&
            rCens.censored_60 === 1 && rCens.censor_reason_60 === 'PHL_LEG_BROKEN' &&
            rCens.exit_price_60 === null && rCens.net_r_60 === null && rCens.resolved_bar_index_60 === 25,
            'Unfinished observation at PHL boundary must be explicitly censored (never hard_stop or timeout_net_loss)');
        assert(fin.accounting.crossLegOutcomeCount === 0 &&
            fin.accounting.candidatesCompletedAllHorizons === 1 &&
            fin.accounting.candidatesFullyCensored === 1,
            'Accounting mismatch');
    });

    runTest('3. End-to-end V5PipelineRunner (wave + gap): zero cross-leg outcomes, zero-overlap PHL preserved & snapshot excludes ended zones', () => {
        const wave = makeWaveCandles(3000, t0, dt);
        const gapped = [...wave.slice(0, 1600), ...wave.slice(1602, 3000)];
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const runner = new V5PipelineRunner(cfg);

        const allOutcomes = [];
        const allLifecycle = [];
        const createdDtfxAtBar = new Map<string, number>();
        const terminatedDtfxAtBar = new Map<string, number>();
        let sawZeroOverlapPhl = false;
        let sawAlignedOverlapPhl = false;

        for (let i = 0; i < gapped.length; i++) {
            const step = runner.stepCandle(gapped[i]);
            allLifecycle.push(...step.lifecycleEvents);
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
            assert(r.resolved_bar_index_60 <= r.phl_leg_terminal_bar_index &&
                r.resolved_bar_index_120 <= r.phl_leg_terminal_bar_index &&
                r.resolved_bar_index_180 <= r.phl_leg_terminal_bar_index,
                'Cross-leg outcome detected in V5PipelineRunner');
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
