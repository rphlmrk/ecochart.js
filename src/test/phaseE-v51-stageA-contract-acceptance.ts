import {
    assertV51RepresentationZeroTierCLeakage,
    buildV5DtfxRetestEpisodeId,
    buildV5ZoneId,
    buildV5ZoneLifecycleId,
    evaluateV5BodyMitigation,
    isV51Manifest,
    summarizeV51ZoneLifecycleAccounting,
    V5_1_LIFECYCLE_SCHEMA_VERSION,
    V5_1_MITIGATION_THRESHOLD,
    V5_1_MODEL_INPUT_SCHEMA_VERSION,
    V5_1_REPRESENTATION_SCHEMA_VERSION,
    V5_1_TEACHER_VERSION,
    V5_1_ZONE_SUMMARY_SCHEMA_VERSION,
    validateV51ManifestCompatibility,
    validateV5DtfxZoneSummaryRecord,
    validateV5ZoneLifecycleRecord,
    type V5DtfxZoneSummaryRecord,
    type V5ZoneLifecycleRecord
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import type { DatasetManifest } from '../indicators/mlr1/dataset/DatasetManifest';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV51StageAFailed] ${msg}`);
}

export function runPhaseEV51StageAContractAcceptanceTests(): boolean {
    console.log('\n======================================================');
    console.log('🧪 Starting Stage A (V5.1 Mitigation Contracts) Suite');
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

    runTest('1. Demand OHLC body-fib05 mitigation: explicit wick-only stays UNMITIGATED; exact & crossing bodies MITIGATE', () => {
        // Demand [100, 110], fib05 = 105
        const fixtures = [
            { label: 'Demand wick-only', o: 107, h: 108, l: 103, c: 106, expMit: false, expExt: 106, expDepth: 0.4 },
            { label: 'Demand exact body', o: 105, h: 108, l: 104, c: 108, expMit: true, expExt: 105, expDepth: 0.5 },
            { label: 'Demand body crossing', o: 103, h: 108, l: 102, c: 107, expMit: true, expExt: 103, expDepth: 0.7 }
        ];
        for (const f of fixtures) {
            assert(f.l <= f.o && f.o <= f.h && f.l <= f.c && f.c <= f.h, `${f.label}: invalid OHLC`);
            if (!f.expMit) assert(f.l < 105, `${f.label}: wick must cross fib05=105`);
            const res = evaluateV5BodyMitigation({ zoneDirection: 'bull', zoneTop: 110, zoneBot: 100, fib05: 105, open: f.o, close: f.c });
            assert(res.mitigated === f.expMit && res.bodyExtreme === f.expExt && Math.abs(res.bodyDepthRaw - f.expDepth) < 1e-12,
                `${f.label} failed`);
        }
    });

    runTest('2. Supply OHLC body-fib05 mitigation: explicit wick-only stays UNMITIGATED; exact & crossing bodies MITIGATE', () => {
        // Supply [100, 110], fib05 = 105
        const fixtures = [
            { label: 'Supply wick-only', o: 103, h: 107, l: 102, c: 104, expMit: false, expExt: 104, expDepth: 0.4 },
            { label: 'Supply exact body', o: 105, h: 106, l: 102, c: 102, expMit: true, expExt: 105, expDepth: 0.5 },
            { label: 'Supply body crossing', o: 107, h: 108, l: 103, c: 103, expMit: true, expExt: 107, expDepth: 0.7 }
        ];
        for (const f of fixtures) {
            assert(f.l <= f.o && f.o <= f.h && f.l <= f.c && f.c <= f.h, `${f.label}: invalid OHLC`);
            if (!f.expMit) assert(f.h > 105, `${f.label}: wick must cross fib05=105`);
            const res = evaluateV5BodyMitigation({ zoneDirection: 'bear', zoneTop: 110, zoneBot: 100, fib05: 105, open: f.o, close: f.c });
            assert(res.mitigated === f.expMit && res.bodyExtreme === f.expExt && Math.abs(res.bodyDepthRaw - f.expDepth) < 1e-12,
                `${f.label} failed`);
        }

        // Input validation guards
        for (const badArgs of [
            { zoneDirection: 'sideways' as any, zoneTop: 110, zoneBot: 100, fib05: 105, open: 105, close: 106 },
            { zoneDirection: 'bull' as const, zoneTop: 110, zoneBot: 100, fib05: 104, open: 105, close: 106 },
            { zoneDirection: 'bull' as const, zoneTop: 110, zoneBot: 100, fib05: Number.NaN, open: 105, close: 106 }
        ]) {
            let threw = false;
            try { evaluateV5BodyMitigation(badArgs); } catch { threw = true; }
            assert(threw, 'evaluateV5BodyMitigation must reject invalid direction or non-midpoint/NaN fib05');
        }
    });

    runTest('3. Lifecycle CREATED -> RETESTED -> MITIGATED sequence, retestEpisodeId semantics & MITIGATED guards', () => {
        const zId = buildV5ZoneId({
            symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '5m', side: 'DEMAND',
            createdSourceTimestamp: t0, createdConfirmationTimestamp: t0 + 5 * dt
        });
        const createdRec: V5ZoneLifecycleRecord = {
            lifecycleId: buildV5ZoneLifecycleId(zId, 'CREATED', 5),
            zoneId: zId, symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', zoneTimeframe: '5m',
            zoneSide: 'DEMAND', zoneDirection: 'bull', eventType: 'CREATED', eventDirection: 'bull',
            zoneActivity: 'ACTIVE', eventRole: 'ZONE_LIFECYCLE', outcomeEligible: false,
            retestCount: 0, retestEpisodeId: null, zoneTop: 110, zoneBot: 100,
            createdSourceTimestamp: t0, createdConfirmationTimestamp: t0 + 5 * dt, confirmationTimestamp: t0 + 5 * dt,
            createdBaseBarIndex: 5, confirmationBaseBarIndex: 5, createdNativeBarIndex: 1, confirmationNativeBarIndex: 1,
            zoneAgeBaseBars: 0, zoneAgeNativeBars: 0, touchDepthNormRaw: null, touchDepthNormClamped: null,
            closeDepthNormRaw: -0.1, closeDepthNormClamped: 0, atr14Valid: true, zoneWidthAtr: 5, supersededByZoneId: null,
            phlLegId: 'PHL_LEG_1'
        };
        const epId = buildV5DtfxRetestEpisodeId(zId, 1, t0 + 9 * dt);
        const retestedRec: V5ZoneLifecycleRecord = {
            ...createdRec,
            lifecycleId: buildV5ZoneLifecycleId(zId, 'RETESTED', 9, 1),
            eventType: 'RETESTED', eventDirection: 'bull', zoneActivity: 'ACTIVE',
            retestCount: 1, retestEpisodeId: epId,
            confirmationTimestamp: t0 + 9 * dt, confirmationBaseBarIndex: 9, confirmationNativeBarIndex: 1,
            zoneAgeBaseBars: 4, zoneAgeNativeBars: 0, touchDepthNormRaw: 0.3, touchDepthNormClamped: 0.3,
            closeDepthNormRaw: 0.2, closeDepthNormClamped: 0.2
        };
        const mitigatedRec: V5ZoneLifecycleRecord = {
            ...createdRec,
            lifecycleId: buildV5ZoneLifecycleId(zId, 'MITIGATED', 12),
            eventType: 'MITIGATED', eventDirection: null, zoneActivity: 'MITIGATED',
            retestCount: 1, retestEpisodeId: null,
            confirmationTimestamp: t0 + 12 * dt, confirmationBaseBarIndex: 12, confirmationNativeBarIndex: 2,
            zoneAgeBaseBars: 7, zoneAgeNativeBars: 1, closeDepthNormRaw: 0.6, closeDepthNormClamped: 0.6
        };
        validateV5ZoneLifecycleRecord(createdRec);
        validateV5ZoneLifecycleRecord(retestedRec);
        validateV5ZoneLifecycleRecord(mitigatedRec);

        const sum = summarizeV51ZoneLifecycleAccounting([createdRec, retestedRec, mitigatedRec]);
        assert(sum.dtfxCreatedCount === 1 && sum.dtfxRetestedCount === 1 && sum.dtfxMitigatedCount === 1,
            'CREATED -> RETESTED -> MITIGATED accounting mismatch');

        const expectReject = (bad: any, label: string) => {
            let threw = false;
            try { validateV5ZoneLifecycleRecord(bad); } catch { threw = true; }
            assert(threw, `${label}: must reject`);
        };
        expectReject({ ...mitigatedRec, retestEpisodeId: epId }, 'MITIGATED with non-null retestEpisodeId');
        expectReject({ ...mitigatedRec, eventDirection: 'bear' }, 'MITIGATED with non-null eventDirection');
        expectReject({ ...mitigatedRec, outcomeEligible: true }, 'MITIGATED with outcomeEligible=true');
        expectReject({ ...mitigatedRec, zoneActivity: 'ACTIVE' }, 'MITIGATED with zoneActivity=ACTIVE');
        expectReject({ ...mitigatedRec, confirmationBaseBarIndex: 5, confirmationTimestamp: t0 + 5 * dt, zoneAgeBaseBars: 0, zoneAgeNativeBars: 0, confirmationNativeBarIndex: 1 }, 'MITIGATED on creation bar');
        expectReject({ ...mitigatedRec, source: 'PHL', zoneSide: 'PHL_BUY_ZONE', phlLegId: null }, 'PHL MITIGATED');
    });

    runTest('4. V5DtfxZoneSummaryRecord guards (scale-aware fib05, UNMITIGATED <0.5, NaN, enum, phlLegId) & quarantine', () => {
        const validMit: V5DtfxZoneSummaryRecord = {
            zoneId: 'SOLUSDT_DTFX_STRICTCBC_5m_DEMAND_1000_2000', symbol: 'SOLUSDT', phlLegId: 'LEG_1',
            zoneTimeframe: '5m', zoneSide: 'DEMAND', zoneDirection: 'bull', zoneTop: 110, zoneBot: 100, fib05: 105,
            createdBaseBarIndex: 5, createdConfirmationTimestamp: t0 + 5 * dt,
            terminalBaseBarIndex: 12, terminalTimestamp: t0 + 12 * dt, retestCountWithinLeg: 1,
            mitigation_status: 'MITIGATED', is_mitigated: true,
            mitigated_base_bar_index: 12, mitigated_timestamp: t0 + 12 * dt,
            mitigation_depth_raw: 0.65, mitigation_threshold: V5_1_MITIGATION_THRESHOLD, termination_reason: 'MITIGATED'
        };
        const validUnmit: V5DtfxZoneSummaryRecord = {
            ...validMit,
            mitigation_status: 'UNMITIGATED', is_mitigated: false,
            mitigated_base_bar_index: null, mitigated_timestamp: null,
            mitigation_depth_raw: 0.35, termination_reason: 'LEG_ENDED'
        };
        const highScaleValid: V5DtfxZoneSummaryRecord = {
            ...validMit, zoneTop: 90100, zoneBot: 90000, fib05: 90050 + 1e-9 // within 1e-12 * 90050 = ~9e-8 relative tolerance
        };
        validateV5DtfxZoneSummaryRecord(validMit);
        validateV5DtfxZoneSummaryRecord(validUnmit);
        validateV5DtfxZoneSummaryRecord(highScaleValid);

        for (const bad of [
            { ...validMit, mitigation_depth_raw: 0.45 },
            { ...validMit, fib05: Number.NaN },
            { ...validMit, phlLegId: '   ' },
            { ...validMit, termination_reason: 'UNKNOWN' as any },
            { ...validMit, terminalBaseBarIndex: 13 },
            { ...validUnmit, mitigation_depth_raw: 0.5 },
            { ...validUnmit, mitigation_depth_raw: 0.65 },
            { ...validUnmit, mitigated_base_bar_index: 12 },
            { ...validUnmit, termination_reason: 'MITIGATED' as const }
        ]) {
            let threw = false;
            try { validateV5DtfxZoneSummaryRecord(bad); } catch { threw = true; }
            assert(threw, 'Invalid V5DtfxZoneSummaryRecord must reject');
        }

        assertV51RepresentationZeroTierCLeakage(['v5_historical_mitigated_demand_count', 'v5_historical_mitigated_supply_count']);
        for (const leakedCol of ['mitigation_status', 'mitigated_base_bar_index', 'termination_reason']) {
            let threw = false;
            try { assertV51RepresentationZeroTierCLeakage([leakedCol]); } catch { threw = true; }
            assert(threw, `Representation quarantine must reject '${leakedCol}'`);
        }
    });

    runTest('5. V5.1 manifest compatibility checks all mixed-version, config, accounting & row-count cases', () => {
        const legacyV5 = {
            datasetVersion: 5,
            representationSchemaVersion: 'MLR1_REPRESENTATION_V5',
            modelInputSchemaVersion: 'MLR1_MODEL_INPUT_V5',
            teacherVersion: 'CHRONOS_V5_PHL_ENTRY_ZONES_AND_DTFX_DS_v1'
        } as unknown as DatasetManifest;
        assert(!isV51Manifest(legacyV5), 'Legacy V5.0 manifest must not trigger V5.1 requirements');

        const validV51 = {
            datasetVersion: 5,
            representationSchemaVersion: V5_1_REPRESENTATION_SCHEMA_VERSION,
            modelInputSchemaVersion: V5_1_MODEL_INPUT_SCHEMA_VERSION,
            lifecycleSchemaVersion: V5_1_LIFECYCLE_SCHEMA_VERSION,
            zoneSummarySchemaVersion: V5_1_ZONE_SUMMARY_SCHEMA_VERSION,
            teacherVersion: V5_1_TEACHER_VERSION,
            v51MitigationConfig: {
                mitigationThreshold: 0.5,
                triggerRule: 'BODY_FIB05',
                rollingLegWindow: 2,
                dtfxZoneSummaryFileRowCount: 4
            },
            zoneLifecycleAccounting: { dtfxMitigatedCount: 2 },
            v5OutcomeAndCensoringAccounting: { dtfxReducerSummary: { zonesCompletedMitigated: 2 } }
        } as unknown as DatasetManifest;

        assert(isV51Manifest(validV51), 'Expected V5.1 detection');
        validateV51ManifestCompatibility(validV51, 4);

        const expectCompatReject = (patch: (m: any) => void, actualSummaryRows = 4, label = '') => {
            const m = JSON.parse(JSON.stringify(validV51));
            patch(m);
            let threw = false;
            try { validateV51ManifestCompatibility(m, actualSummaryRows); } catch { threw = true; }
            assert(threw, `Invalid V5.1 manifest (${label}) must reject`);
        };
        expectCompatReject(m => { delete m.v51MitigationConfig; }, 4, 'missing v51MitigationConfig');
        expectCompatReject(m => { m.lifecycleSchemaVersion = 'WRONG'; }, 4, 'wrong lifecycleSchemaVersion');
        expectCompatReject(m => { m.representationSchemaVersion = 'MLR1_REPRESENTATION_V5'; }, 4, 'wrong representationSchemaVersion');
        expectCompatReject(m => { m.modelInputSchemaVersion = 'MLR1_MODEL_INPUT_V5'; }, 4, 'wrong modelInputSchemaVersion');
        expectCompatReject(m => { m.zoneSummarySchemaVersion = 'WRONG'; }, 4, 'wrong zoneSummarySchemaVersion');
        expectCompatReject(m => { m.teacherVersion = 'CHRONOS_V5_PHL_ENTRY_ZONES_AND_DTFX_DS_v1'; }, 4, 'wrong teacherVersion');
        expectCompatReject(m => { m.v51MitigationConfig.mitigationThreshold = 0.618; }, 4, 'wrong mitigationThreshold');
        expectCompatReject(m => { m.v51MitigationConfig.triggerRule = 'WICK_FIB05'; }, 4, 'wrong triggerRule');
        expectCompatReject(m => { m.v51MitigationConfig.rollingLegWindow = 3; }, 4, 'wrong rollingLegWindow');
        expectCompatReject(m => { delete m.zoneLifecycleAccounting.dtfxMitigatedCount; }, 4, 'missing dtfxMitigatedCount');
        expectCompatReject(m => { delete m.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCompletedMitigated; }, 4, 'missing zonesCompletedMitigated');
        expectCompatReject(m => { m.zoneLifecycleAccounting.dtfxMitigatedCount = 1; }, 4, 'dtfxMitigatedCount mismatch');
        expectCompatReject(() => {}, 5, 'actual summary row count mismatch');
    });

    console.log(`\nStage A (V5.1 Mitigation Contracts) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
