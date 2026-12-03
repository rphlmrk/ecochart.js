import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import { createV5PipelineConfig, V5PipelineRunner } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import {
    buildV5ContinuousHeader,
    buildV5DatasetManifest,
    formatV5ContinuousRow,
    getV5Canonical1mFeatureKeys,
    getV5FileNames,
    MTFV5SerializerCache,
    serializeV5RepresentationCsv,
    serializeV5StrategyEventsCsv,
    serializeV5ZoneLifecycleCsv,
    validateV5DatasetManifest
} from '../indicators/mlr1/pipeline/V5CsvSerializer';
import { V5ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import { buildCompletedNativeIndexTimeline } from '../indicators/mlr1/pipeline/V5LifecycleArtifact';
import { parseCsvDocumentCRLF, serializeCsvRecord } from '../indicators/mlr1/pipeline/V3ArtifactAuditor';
import { computeV5DepthMetrics, type V5CandidateOutcomeRow, type V5ZoneLifecycleRecord } from '../indicators/mlr1/pipeline/V5OutcomeContracts';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV5Part1Failed] ${msg}`);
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

async function sha256Hex(text: string): Promise<string> {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function mutateCsvCellSafe(csv: string, rowNum: number, colName: string, newValue: string): string {
    const rows = parseCsvDocumentCRLF(csv);
    const colIdx = rows[0].indexOf(colName);
    assert(colIdx >= 0, `Column '${colName}' missing`);
    rows[rowNum][colIdx] = newValue;
    return rows.map(r => serializeCsvRecord(r)).join('\r\n');
}

export async function runPhaseEV5Part1AuditAcceptanceTests(): Promise<boolean> {
    console.log('\n======================================================');
    console.log('🧪 Starting Step 3B Part 1 (Serializer & Auditor) Suite');
    console.log('======================================================\n');
    let passed = 0;
    let failed = 0;

    const runTest = async (name: string, fn: () => Promise<void>) => {
        try {
            await fn();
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
    const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt });
    const runner = new V5PipelineRunner(cfg);
    const mtfCache = new MTFV5SerializerCache();
    const featureKeys = getV5Canonical1mFeatureKeys();
    const lifecycleRecords: V5ZoneLifecycleRecord[] = [];
    const candidateRows: V5CandidateOutcomeRow[] = [];
    const contLines: string[] = [buildV5ContinuousHeader(featureKeys, true)];

    for (let i = 0; i < candles.length; i++) {
        const step = runner.stepCandle(candles[i]);
        contLines.push(formatV5ContinuousRow(step, featureKeys, mtfCache, true));
        lifecycleRecords.push(...step.lifecycleEvents);
        candidateRows.push(...step.completedOutcomeRows);
    }
    const fin = runner.finalize();
    candidateRows.push(...fin.trailingOutcomeRows);
    candidateRows.sort((a, b) => a.v5_confirmation_bar_index - b.v5_confirmation_bar_index || a.v5_event_id.localeCompare(b.v5_event_id));

    const continuousCsv = contLines.join('\r\n');
    const lifecycleCsv = serializeV5ZoneLifecycleCsv(lifecycleRecords);
    const representationCsv = serializeV5RepresentationCsv(candidateRows);
    const strategyEventsCsv = serializeV5StrategyEventsCsv(candidateRows);
    const fileNames = getV5FileNames('SOLUSDT', '1m');

    const checksums = {
        continuousSha256: await sha256Hex(continuousCsv),
        representationSha256: await sha256Hex(representationCsv),
        strategyEventsSha256: await sha256Hex(strategyEventsCsv),
        lifecycleSha256: await sha256Hex(lifecycleCsv)
    };
    const passAuditStub = {
        passed: true,
        chronologyValid: true,
        identityUnique: true,
        inputOutcomeSeparationValid: true,
        remarks: [] as string[]
    };

    const manifestObj = buildV5DatasetManifest({
        runner,
        config: cfg,
        totalRawCandles: candles.length,
        startTimestamp: candles[0].time,
        endTimestamp: candles[candles.length - 1].time,
        candidateAccounting: fin.candidateAccounting,
        dtfxReducerSummary: fin.dtfxReducerSummary,
        lifecycleRecords,
        continuousRowCount: candles.length,
        representationRowCount: candidateRows.length,
        strategyEventRowCount: candidateRows.length,
        auditResults: passAuditStub,
        fileChecksums: checksums,
        buildTimestamp: 1_700_000_000_000
    });
    const manifestJson = JSON.stringify(manifestObj, null, 2);

    const expectAuditRejectWithValidHashes = async (
        label: string,
        mut: { cont?: string; life?: string; rep?: string; ev?: string; manifestPatch?: (m: any) => void; customCfg?: typeof cfg }
    ) => {
        const cCsv = mut.cont ?? continuousCsv;
        const lCsv = mut.life ?? lifecycleCsv;
        const rCsv = mut.rep ?? representationCsv;
        const eCsv = mut.ev ?? strategyEventsCsv;
        const mObj = JSON.parse(manifestJson);
        mObj.fileChecksums[fileNames.continuousFileName] = await sha256Hex(cCsv);
        mObj.fileChecksums[fileNames.lifecycleFileName] = await sha256Hex(lCsv);
        mObj.fileChecksums[fileNames.representationFileName] = await sha256Hex(rCsv);
        mObj.fileChecksums[fileNames.strategyEventsFileName] = await sha256Hex(eCsv);
        if (mut.manifestPatch) mut.manifestPatch(mObj);
        const res = await V5ArtifactAuditor.audit({
            manifestJson: JSON.stringify(mObj, null, 2),
            continuousCsv: cCsv, lifecycleCsv: lCsv, representationCsv: rCsv, strategyEventsCsv: eCsv,
            rawCandles: candles, pipelineConfig: mut.customCfg ?? cfg
        });
        assert(!res.passed, `${label}: auditor must reject even when SHA-256 matches`);
    };

    await runTest('1. Clean V5 audit PASS, recursive deepFreeze, fixture coverage & <1e-12 precision', async () => {
        validateV5DatasetManifest(manifestObj, lifecycleRecords);
        const res = await V5ArtifactAuditor.audit({
            manifestJson, continuousCsv, lifecycleCsv, representationCsv, strategyEventsCsv,
            rawCandles: candles, pipelineConfig: cfg
        });
        assert(res.passed, `Clean V5 audit failed: ${res.remarks.join('; ')}`);
        assert(candidateRows.some(r => r.censored_60 === 0) && candidateRows.some(r => r.censored_60 === 1), 'Missing censored/uncensored mix');
        assert(candidateRows.some(r => r.phl_leg_terminal_reason !== 'NONE'), 'Missing PHL terminal event');
        assert(lifecycleRecords.some(r => r.source === 'DTFX_STRICTCBC' && r.eventType === 'LEG_ENDED'), 'Missing DTFX LEG_ENDED');

        assert(Object.isFrozen(manifestObj.buildConfig) &&
            Object.isFrozen(manifestObj.buildConfig.dateRange) &&
            Object.isFrozen(manifestObj.buildConfig.integrityPolicy) &&
            Object.isFrozen(manifestObj.exportAccounting) &&
            Object.isFrozen(manifestObj.v5PipelineSettings) &&
            Object.isFrozen(manifestObj.v5OutcomeAndCensoringAccounting!.candidateAccounting.countsByTimeframe),
            'Manifest not recursively frozen');
        let mutThrew = false;
        try { (manifestObj.v5OutcomeAndCensoringAccounting!.candidateAccounting.countsByTimeframe as any)['1m'] = 999999; } catch { mutThrew = true; }
        assert(mutThrew, 'Nested mutation must throw');

        const parsedEv = parseCsvDocumentCRLF(strategyEventsCsv);
        const netRIdx = parsedEv[0].indexOf('net_r_60');
        const uncens = candidateRows.findIndex(r => r.censored_60 === 0);
        assert(Math.abs(Number(parsedEv[uncens + 1][netRIdx]) - candidateRows[uncens].net_r_60!) < 1e-12, 'Precision drift >= 1e-12');
    });

    await runTest('2a. requireContiguous=false with zero gaps survives JSON round-trip & passes matching config', async () => {
        const nonContigCfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const mNonContig = buildV5DatasetManifest({
            runner,
            config: nonContigCfg,
            totalRawCandles: candles.length,
            startTimestamp: candles[0].time,
            endTimestamp: candles[candles.length - 1].time,
            candidateAccounting: fin.candidateAccounting,
            dtfxReducerSummary: fin.dtfxReducerSummary,
            lifecycleRecords,
            continuousRowCount: candles.length,
            representationRowCount: candidateRows.length,
            strategyEventRowCount: candidateRows.length,
            auditResults: passAuditStub,
            fileChecksums: checksums,
            buildTimestamp: 1_700_000_000_000
        });
        assert(mNonContig.missingDataStats.missingIntervalCount === 0, 'Expected zero missing intervals');
        const mJson = JSON.stringify(mNonContig, null, 2);
        assert(JSON.parse(mJson).v5PipelineSettings.requireContiguous === false, 'requireContiguous=false failed JSON round-trip');
        const passRes = await V5ArtifactAuditor.audit({
            manifestJson: mJson, continuousCsv, lifecycleCsv, representationCsv, strategyEventsCsv,
            rawCandles: candles, pipelineConfig: nonContigCfg
        });
        assert(passRes.passed, `Expected pass with matching requireContiguous=false: ${passRes.remarks.join('; ')}`);
    });

    await runTest('2b. Auditor rejects requireContiguous=true config against manifest with requireContiguous=false', async () => {
        const nonContigCfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const mNonContig = buildV5DatasetManifest({
            runner,
            config: nonContigCfg,
            totalRawCandles: candles.length,
            startTimestamp: candles[0].time,
            endTimestamp: candles[candles.length - 1].time,
            candidateAccounting: fin.candidateAccounting,
            dtfxReducerSummary: fin.dtfxReducerSummary,
            lifecycleRecords,
            continuousRowCount: candles.length,
            representationRowCount: candidateRows.length,
            strategyEventRowCount: candidateRows.length,
            auditResults: passAuditStub,
            fileChecksums: checksums,
            buildTimestamp: 1_700_000_000_000
        });
        const mismatchRes = await V5ArtifactAuditor.audit({
            manifestJson: JSON.stringify(mNonContig, null, 2),
            continuousCsv, lifecycleCsv, representationCsv, strategyEventsCsv,
            rawCandles: candles, pipelineConfig: cfg
        });
        assert(!mismatchRes.passed, 'Auditor must reject requireContiguous=true against manifest requireContiguous=false');
    });

    await runTest('3a. Builder rejects non-boolean requireContiguous runtime value', async () => {
        let threw = false;
        try {
            buildV5DatasetManifest({
                runner,
                config: { ...cfg, requireContiguous: 1 as unknown as boolean },
                totalRawCandles: candles.length,
                startTimestamp: candles[0].time,
                endTimestamp: candles[candles.length - 1].time,
                candidateAccounting: fin.candidateAccounting,
                dtfxReducerSummary: fin.dtfxReducerSummary,
                lifecycleRecords,
                continuousRowCount: candles.length,
                representationRowCount: candidateRows.length,
                strategyEventRowCount: candidateRows.length,
                auditResults: passAuditStub,
                fileChecksums: checksums
            });
        } catch { threw = true; }
        assert(threw, 'Builder must reject non-boolean requireContiguous');
    });

    await runTest('3b. Builder rejects invalid non-object mtfConfig runtime value', async () => {
        let threw = false;
        try {
            buildV5DatasetManifest({
                runner,
                config: { ...cfg, mtfConfig: 'true' as unknown as typeof cfg.mtfConfig },
                totalRawCandles: candles.length,
                startTimestamp: candles[0].time,
                endTimestamp: candles[candles.length - 1].time,
                candidateAccounting: fin.candidateAccounting,
                dtfxReducerSummary: fin.dtfxReducerSummary,
                lifecycleRecords,
                continuousRowCount: candles.length,
                representationRowCount: candidateRows.length,
                strategyEventRowCount: candidateRows.length,
                auditResults: passAuditStub,
                fileChecksums: checksums
            });
        } catch { threw = true; }
        assert(threw, 'Builder must reject invalid mtfConfig');
    });

    await runTest('4a. Builder rejects internally inconsistent dtfxReducerSummary', async () => {
        let threw = false;
        try {
            buildV5DatasetManifest({
                runner,
                config: cfg,
                totalRawCandles: candles.length,
                startTimestamp: candles[0].time,
                endTimestamp: candles[candles.length - 1].time,
                candidateAccounting: fin.candidateAccounting,
                dtfxReducerSummary: { ...fin.dtfxReducerSummary, zonesCensoredByEndOfStream: fin.dtfxReducerSummary.zonesCensoredByEndOfStream + 1 },
                lifecycleRecords,
                continuousRowCount: candles.length,
                representationRowCount: candidateRows.length,
                strategyEventRowCount: candidateRows.length,
                auditResults: passAuditStub,
                fileChecksums: checksums
            });
        } catch { threw = true; }
        assert(threw, 'Builder must reject inconsistent dtfxReducerSummary');
    });

    await runTest('4b. Builder rejects safe-integer overflow in dtfxReducerSummary', async () => {
        let threw = false;
        try {
            buildV5DatasetManifest({
                runner,
                config: cfg,
                totalRawCandles: candles.length,
                startTimestamp: candles[0].time,
                endTimestamp: candles[candles.length - 1].time,
                candidateAccounting: fin.candidateAccounting,
                dtfxReducerSummary: { ...fin.dtfxReducerSummary, totalZonesCreated: Number.MAX_SAFE_INTEGER, zonesCensoredByEndOfStream: Number.MAX_SAFE_INTEGER },
                lifecycleRecords,
                continuousRowCount: candles.length,
                representationRowCount: candidateRows.length,
                strategyEventRowCount: candidateRows.length,
                auditResults: passAuditStub,
                fileChecksums: checksums
            });
        } catch { threw = true; }
        assert(threw, 'Builder must reject overflow dtfxReducerSummary');
    });

    assert(
        manifestObj.v5OutcomeAndCensoringAccounting!.dtfxReducerSummary.zonesWithRetestInteractionCount > 0,
        'Precondition for Test 10: fixture must have zonesWithRetestInteractionCount > 0'
    );
    const manifestRejectCases: Array<[string, (m: any) => void]> = [
        ['5. Validator rejects negative candidate count', m => { m.v5OutcomeAndCensoringAccounting.candidateAccounting.excludedMissingNextOpen = -1; m.v5OutcomeAndCensoringAccounting.candidateAccounting.eligibleCandidateRows += 1; }],
        ['6. Validator rejects fractional candidate count', m => { m.v5OutcomeAndCensoringAccounting.candidateAccounting.eligibleCandidateRows = 1.5; }],
        ['7. Validator rejects safe-integer overflow in candidateAccounting', m => { m.v5OutcomeAndCensoringAccounting.candidateAccounting.excludedMissingNextOpen = Number.MAX_SAFE_INTEGER; m.v5OutcomeAndCensoringAccounting.candidateAccounting.eligibleCandidateRows = 1; }],
        ['8. Validator rejects extra countsByTimeframe key', m => { m.v5OutcomeAndCensoringAccounting.candidateAccounting.countsByTimeframe['15m'] = 0; }],
        ['9. Validator rejects extra dtfxReducerSummary key', m => { m.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.extra = 0; }],
        ['10. Validator rejects inconsistent dtfxRetestedCount vs zonesWithRetestInteractionCount', m => { m.zoneLifecycleAccounting.dtfxRetestedCount = 0; }],
        ['11. Validator rejects extra teacherTimeframes key', m => { m.teacherTimeframes.extra = ['1m']; }],
        ['12. Validator rejects duplicate teacherTimeframes entry', m => { m.teacherTimeframes.phl = ['1m', '1m', '5m']; }],
        ['13. Validator rejects malformed teacherTimeframes value', m => { m.teacherTimeframes.phl = ['1m', '3m', '15m']; }],
        ['14. Validator rejects extra fileChecksums key', m => { m.fileChecksums['EXTRA.csv'] = m.fileChecksums[fileNames.continuousFileName]; }],
        ['15. Validator rejects extra actualFileRowCounts key', m => { m.exportAccounting.actualFileRowCounts['EXTRA.csv'] = 0; }],
        ['16. Validator rejects raw !== accepted + rejected source sum', m => { m.exportAccounting.rawSourceCandleCount += 1; }],
        ['17a. Validator rejects Tier A / B / C exportAccounting mismatch', m => { m.exportAccounting.tierAContinuousObservationCount += 1; }],
        ['17b. Validator rejects negative zoneLifecycleAccounting.phlCreatedCount', m => { m.zoneLifecycleAccounting.phlCreatedCount = -1; }],
        ['17c. Validator rejects fractional zoneLifecycleAccounting.phlBrokenCount', m => { m.zoneLifecycleAccounting.phlBrokenCount = 1.5; }],
        ['17d. Validator rejects extra key in dtfxLegEndedByTimeframe', m => { m.zoneLifecycleAccounting.dtfxLegEndedByTimeframe['15m'] = 0; }],
        ['17e. Validator rejects dtfxLegEndedByTimeframe sum !== dtfxLegEndedCount', m => { m.zoneLifecycleAccounting.dtfxLegEndedByTimeframe['1m'] += 1; }]
    ];
    for (const [title, patch] of manifestRejectCases) {
        await runTest(title, async () => {
            const m = JSON.parse(manifestJson);
            patch(m);
            let threw = false;
            try { validateV5DatasetManifest(m); } catch { threw = true; }
            assert(threw, `${title} did not throw`);
        });
    }

    await runTest('18. Auditor rejects empty rawCandles', async () => {
        const res = await V5ArtifactAuditor.audit({ manifestJson, continuousCsv, lifecycleCsv, representationCsv, strategyEventsCsv, rawCandles: [] });
        assert(!res.passed, 'Empty rawCandles must reject');
    });

    await runTest('19. Auditor rejects mismatched pipelineConfig symbol', async () => {
        const wrongCfg = createV5PipelineConfig({ symbol: 'BTCUSDT', interval: '1m', intervalMs: dt });
        const res = await V5ArtifactAuditor.audit({ manifestJson, continuousCsv, lifecycleCsv, representationCsv, strategyEventsCsv, rawCandles: candles, pipelineConfig: wrongCfg });
        assert(!res.passed, 'Mismatched pipelineConfig must reject');
    });

    const uncensIdx = candidateRows.findIndex(r => r.censored_60 === 0);
    const censIdx = candidateRows.findIndex(r => r.censored_60 === 1);
    const termIdx = candidateRows.findIndex(r => r.phl_leg_terminal_reason !== 'NONE');
    assert(uncensIdx >= 0 && censIdx >= 0 && termIdx >= 0, 'Expected uncensored, censored, and terminated rows');

    await runTest('20. Auditor rejects changed exit_price_60 despite regenerated checksums', async () => {
        await expectAuditRejectWithValidHashes('changed exit_price_60', {
            ev: mutateCsvCellSafe(strategyEventsCsv, uncensIdx + 1, 'exit_price_60', String(candidateRows[uncensIdx].exit_price_60! + 0.25))
        });
    });

    await runTest('21. Auditor rejects changed net_r_60 despite regenerated checksums', async () => {
        await expectAuditRejectWithValidHashes('changed net_r_60', {
            ev: mutateCsvCellSafe(strategyEventsCsv, uncensIdx + 1, 'net_r_60', String(candidateRows[uncensIdx].net_r_60! + 0.1))
        });
    });

    await runTest('22. Auditor rejects changed phl_leg_terminal_bar_index', async () => {
        await expectAuditRejectWithValidHashes('changed phl_leg_terminal_bar_index', {
            ev: mutateCsvCellSafe(strategyEventsCsv, termIdx + 1, 'phl_leg_terminal_bar_index', String(candidateRows[termIdx].phl_leg_terminal_bar_index! + 1))
        });
    });

    await runTest('23. Auditor rejects changed phl_leg_terminal_reason', async () => {
        const altReason = candidateRows[termIdx].phl_leg_terminal_reason === 'PHL_LEG_BROKEN' ? 'PHL_LEG_SUPERSEDED' : 'PHL_LEG_BROKEN';
        await expectAuditRejectWithValidHashes('changed phl_leg_terminal_reason', {
            ev: mutateCsvCellSafe(strategyEventsCsv, termIdx + 1, 'phl_leg_terminal_reason', altReason)
        });
    });

    await runTest('24. Auditor rejects changed DTFX phlLegId', async () => {
        const lifeParsed = parseCsvDocumentCRLF(lifecycleCsv);
        const dtfxRowNum = lifeParsed.findIndex((r, idx) => idx > 0 && r[lifeParsed[0].indexOf('source')] === 'DTFX_STRICTCBC');
        assert(dtfxRowNum > 0, 'Expected DTFX row');
        await expectAuditRejectWithValidHashes('changed DTFX phlLegId', {
            life: mutateCsvCellSafe(lifecycleCsv, dtfxRowNum, 'phlLegId', 'WRONG_PHL_LEG_ID')
        });
    });

    // Build a shortened sub-fixture from candles[0..streamLen-1] containing completedNoneCand and its originating PHL zone
    const buildEvictBoundaryFixture = async (streamLen: number) => {
        const subCandles = candles.slice(0, streamLen);
        const subCfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt });
        const subRun = new V5PipelineRunner(subCfg);
        const subCache = new MTFV5SerializerCache();
        const subLife: V5ZoneLifecycleRecord[] = [];
        const subRows: V5CandidateOutcomeRow[] = [];
        const subCont: string[] = [buildV5ContinuousHeader(featureKeys, true)];
        for (let i = 0; i < subCandles.length; i++) {
            const st = subRun.stepCandle(subCandles[i]);
            subCont.push(formatV5ContinuousRow(st, featureKeys, subCache, true));
            subLife.push(...st.lifecycleEvents);
            subRows.push(...st.completedOutcomeRows);
        }
        const subFin = subRun.finalize();
        subRows.push(...subFin.trailingOutcomeRows);
        subRows.sort((a, b) => a.v5_confirmation_bar_index - b.v5_confirmation_bar_index || a.v5_event_id.localeCompare(b.v5_event_id));
        return { subCandles, subCfg, subRun, subFin, subLife, subRows, subContCsv: subCont.join('\r\n') };
    };

    const completedNoneCand =
        candidateRows.find(r => {
            if (r.phl_leg_terminal_reason !== 'NONE' || r.censored_180 !== 0) return false;
            const cut = r.observation_cutoff_bar_index;
            if (cut + 3 > candles.length) return false;
            return !lifecycleRecords.some(e =>
                e.zoneTimeframe === r.v5_phl_timeframe &&
                e.confirmationBaseBarIndex >= cut - 1 &&
                e.confirmationBaseBarIndex <= cut + 2
            );
        }) ??
        candidateRows.find(r => {
            if (r.phl_leg_terminal_reason !== 'NONE' || r.censored_180 !== 0) return false;
            const cut = r.observation_cutoff_bar_index;
            if (cut + 3 > candles.length) return false;
            return !lifecycleRecords.some(e =>
                ((e.source === 'PHL' && e.zoneTimeframe === r.v5_phl_timeframe) ||
                    (e.source === 'DTFX_STRICTCBC' && e.phlLegId === r.v5_phl_zone_id)) &&
                e.confirmationBaseBarIndex >= cut - 1 &&
                e.confirmationBaseBarIndex <= cut + 2
            );
        }) ??
        candidateRows.find(r => r.phl_leg_terminal_reason === 'NONE' && r.censored_180 === 0 && r.observation_cutoff_bar_index + 3 <= candles.length);
    assert(completedNoneCand !== undefined, 'Expected completed H180 candidate with terminal_reason=NONE');

    const injectPhlEvictedAtBar = async (evictBar: number, subLen: number, placeBeforeCreated = false) => {
        const sub = await buildEvictBoundaryFixture(subLen);
        const targetZoneId = completedNoneCand.v5_phl_zone_id;
        const subCandidate = sub.subRows.find(r => r.v5_event_id === completedNoneCand.v5_event_id);
        assert(subCandidate !== undefined, 'Sub-fixture must contain the target candidate outcome.');
        assert(
            subCandidate.v5_phl_zone_id === targetZoneId &&
            subCandidate.observation_cutoff_bar_index === completedNoneCand.observation_cutoff_bar_index,
            'Sub-fixture candidate zone/cutoff must match the target candidate.'
        );
        assert(
            subCandidate.phl_leg_terminal_reason === 'NONE' && subCandidate.censored_180 === 0,
            'Sub-fixture must contain the completed, uncensored H180 candidate.'
        );
        const targetCreated = sub.subLife.find(e => e.source === 'PHL' && e.zoneId === targetZoneId && e.eventType === 'CREATED');
        const targetRetest = sub.subLife.find(
            e => e.source === 'PHL' && e.zoneId === targetZoneId && e.eventType === 'RETESTED' && e.retestEpisodeId === subCandidate.v5_phl_retest_episode_id
        );
        assert(
            targetCreated !== undefined && targetRetest !== undefined &&
            targetCreated.zoneId === subCandidate.v5_phl_zone_id &&
            targetRetest.zoneId === subCandidate.v5_phl_zone_id,
            'Target CREATED, RETESTED episode, and candidate must share the same PHL zoneId.'
        );
        const allZoneRetests = sub.subLife.filter(e => e.source === 'PHL' && e.zoneId === targetZoneId && e.eventType === 'RETESTED');
        const latestRetestCount = allZoneRetests[allZoneRetests.length - 1]?.retestCount ?? targetRetest.retestCount;

        const tfMs = targetCreated.zoneTimeframe === '5m' ? 300_000 : targetCreated.zoneTimeframe === '3m' ? 180_000 : 60_000;
        const natTl = buildCompletedNativeIndexTimeline(sub.subCandles.map(c => c.time), tfMs, dt, false);
        const confNat = natTl[evictBar];
        const depth = computeV5DepthMetrics(targetCreated.zoneTop, targetCreated.zoneBot, sub.subCandles[evictBar].close, targetCreated.zoneDirection);

        // Read exact ATR at evictBar from Continuous CSV
        const contRows = parseCsvDocumentCRLF(sub.subContCsv);
        const atrValid = contRows[evictBar + 1][contRows[0].indexOf('valid_ATR_14')] === 'true';
        const atrVal = Number(contRows[evictBar + 1][contRows[0].indexOf('ATR_14')]);
        const validAtr = atrValid && atrVal > 0;

        const evictedRec: V5ZoneLifecycleRecord = {
            lifecycleId: `${targetZoneId}:EVICTED:${evictBar}`,
            zoneId: targetZoneId,
            symbol: 'SOLUSDT',
            source: 'PHL',
            zoneTimeframe: targetCreated.zoneTimeframe,
            zoneSide: targetCreated.zoneSide,
            zoneDirection: targetCreated.zoneDirection,
            eventType: 'EVICTED',
            eventDirection: null,
            zoneActivity: 'EVICTED',
            eventRole: 'ZONE_LIFECYCLE',
            outcomeEligible: false,
            retestCount: latestRetestCount,
            retestEpisodeId: null,
            zoneTop: targetCreated.zoneTop,
            zoneBot: targetCreated.zoneBot,
            createdSourceTimestamp: targetCreated.createdSourceTimestamp,
            createdConfirmationTimestamp: targetCreated.createdConfirmationTimestamp,
            confirmationTimestamp: sub.subCandles[evictBar].time,
            createdBaseBarIndex: targetCreated.createdBaseBarIndex,
            confirmationBaseBarIndex: evictBar,
            createdNativeBarIndex: targetCreated.createdNativeBarIndex,
            confirmationNativeBarIndex: confNat,
            zoneAgeBaseBars: evictBar - targetCreated.createdBaseBarIndex,
            zoneAgeNativeBars: confNat - targetCreated.createdNativeBarIndex,
            touchDepthNormRaw: null,
            touchDepthNormClamped: null,
            closeDepthNormRaw: depth.raw,
            closeDepthNormClamped: depth.clamped,
            atr14Valid: validAtr,
            zoneWidthAtr: validAtr ? (targetCreated.zoneTop - targetCreated.zoneBot) / atrVal : null,
            supersededByZoneId: null,
            phlLegId: null
        };

        // Build clean lifecycle list (preserving other records up to subLen, placing EVICTED before CREATED if testing row-order independence)
        const baseLife = sub.subLife.filter(r => !(r.source === 'PHL' && r.zoneId === targetZoneId && (r.eventType === 'BROKEN' || r.eventType === 'SUPERSEDED')));
        const finalLife = placeBeforeCreated ? [evictedRec, ...baseLife] : [...baseLife, evictedRec];

        const lCsv = serializeV5ZoneLifecycleCsv(finalLife);
        const rCsv = serializeV5RepresentationCsv(sub.subRows);
        const eCsv = serializeV5StrategyEventsCsv(sub.subRows);
        const mObj = buildV5DatasetManifest({
            runner: sub.subRun,
            config: sub.subCfg,
            totalRawCandles: sub.subCandles.length,
            startTimestamp: sub.subCandles[0].time,
            endTimestamp: sub.subCandles[sub.subCandles.length - 1].time,
            candidateAccounting: sub.subFin.candidateAccounting,
            dtfxReducerSummary: sub.subFin.dtfxReducerSummary,
            lifecycleRecords: finalLife,
            continuousRowCount: sub.subCandles.length,
            representationRowCount: sub.subRows.length,
            strategyEventRowCount: sub.subRows.length,
            auditResults: passAuditStub,
            fileChecksums: {
                continuousSha256: await sha256Hex(sub.subContCsv),
                representationSha256: await sha256Hex(rCsv),
                strategyEventsSha256: await sha256Hex(eCsv),
                lifecycleSha256: await sha256Hex(lCsv)
            },
            buildTimestamp: 1_700_000_000_000
        });

        return V5ArtifactAuditor.audit({
            manifestJson: JSON.stringify(mObj, null, 2),
            continuousCsv: sub.subContCsv, lifecycleCsv: lCsv, representationCsv: rCsv, strategyEventsCsv: eCsv,
            rawCandles: sub.subCandles, pipelineConfig: sub.subCfg
        });
    };

    await runTest('25a. PHL EVICTED with candidate outcome cutoff < evictBar (and EVICTED row before CREATED) PASSES', async () => {
        const cutoff = completedNoneCand.observation_cutoff_bar_index;
        const res = await injectPhlEvictedAtBar(cutoff + 2, cutoff + 3, true);
        assert(res.passed, `Expected cutoff < evictBar to pass: ${res.remarks.join('; ')}`);
    });

    await runTest('25b. PHL EVICTED with candidate outcome cutoff === evictBar PASSES', async () => {
        const cutoff = completedNoneCand.observation_cutoff_bar_index;
        const res = await injectPhlEvictedAtBar(cutoff, cutoff + 1, false);
        assert(res.passed, `Expected cutoff === evictBar to pass: ${res.remarks.join('; ')}`);
    });

    await runTest('25c. PHL EVICTED with candidate outcome cutoff > evictBar REJECTS', async () => {
        const cutoff = completedNoneCand.observation_cutoff_bar_index;
        const res = await injectPhlEvictedAtBar(cutoff - 1, cutoff + 1, false);
        assert(!res.passed && res.remarks.some(r => r.includes('post-eviction outcomes')),
            `Expected cutoff > evictBar rejection, got: ${res.remarks.join('; ')}`);
    });

    await runTest('25d. PHL RETESTED on/after EVICTED bar rejected independently of CSV row order', async () => {
        const lifeParsed = parseCsvDocumentCRLF(lifecycleCsv);
        const hdr = lifeParsed[0];
        const termZones = new Set(
            lifeParsed
                .filter((r, idx) => idx > 0 && r[hdr.indexOf('source')] === 'PHL' && ['BROKEN', 'SUPERSEDED', 'GAP_RESET', 'EVICTED'].includes(r[hdr.indexOf('eventType')]))
                .map(r => r[hdr.indexOf('zoneId')])
        );
        const phlRetestRow = (
            lifeParsed.find((r, idx) => idx > 0 && r[hdr.indexOf('source')] === 'PHL' && r[hdr.indexOf('eventType')] === 'RETESTED' && !termZones.has(r[hdr.indexOf('zoneId')])) ??
            lifeParsed.find((r, idx) => idx > 0 && r[hdr.indexOf('source')] === 'PHL' && r[hdr.indexOf('eventType')] === 'RETESTED')
        )!;
        const rZoneId = phlRetestRow[hdr.indexOf('zoneId')];
        const rBar = Number(phlRetestRow[hdr.indexOf('confirmationBaseBarIndex')]);
        const eRow = [...phlRetestRow];
        eRow[hdr.indexOf('lifecycleId')] = `${rZoneId}:EVICTED:${rBar}`;
        eRow[hdr.indexOf('eventType')] = 'EVICTED';
        eRow[hdr.indexOf('zoneActivity')] = 'EVICTED';
        eRow[hdr.indexOf('eventDirection')] = '';
        eRow[hdr.indexOf('retestEpisodeId')] = '';
        const lCsv = [...lifeParsed, eRow].map(r => serializeCsvRecord(r)).join('\r\n');
        const mObj = JSON.parse(manifestJson);
        mObj.fileChecksums[fileNames.lifecycleFileName] = await sha256Hex(lCsv);
        mObj.exportAccounting.actualFileRowCounts[fileNames.lifecycleFileName] += 1;
        mObj.exportAccounting.tierBConfirmedTeacherEventCount += 1;
        mObj.zoneLifecycleAccounting.phlEvictedCount += 1;
        const res = await V5ArtifactAuditor.audit({
            manifestJson: JSON.stringify(mObj, null, 2),
            continuousCsv, lifecycleCsv: lCsv, representationCsv, strategyEventsCsv,
            rawCandles: candles, pipelineConfig: cfg
        });
        assert(!res.passed && res.remarks.some(r => r.includes('on/after EVICTED bar')),
            `Expected 'on/after EVICTED bar' rejection, got: ${res.remarks.join('; ')}`);
    });

    await runTest('25e. PHL EVICTED contradicting PHL_LEG_BROKEN candidate rejected', async () => {
        const lifeParsed = parseCsvDocumentCRLF(lifecycleCsv);
        const hdr = lifeParsed[0];
        const brokenCand = candidateRows.find(r => r.phl_leg_terminal_reason === 'PHL_LEG_BROKEN');
        assert(brokenCand !== undefined, 'Expected candidate with phl_leg_terminal_reason=PHL_LEG_BROKEN');
        const phlBrokenRow = lifeParsed.findIndex(
            (r, idx) => idx > 0 && r[hdr.indexOf('source')] === 'PHL' && r[hdr.indexOf('eventType')] === 'BROKEN' && r[hdr.indexOf('zoneId')] === brokenCand.v5_phl_zone_id
        );
        assert(phlBrokenRow > 0, 'Expected PHL BROKEN row');
        const badEvictRows = lifeParsed.map(r => [...r]);
        badEvictRows[phlBrokenRow][hdr.indexOf('eventType')] = 'EVICTED';
        badEvictRows[phlBrokenRow][hdr.indexOf('zoneActivity')] = 'EVICTED';
        badEvictRows[phlBrokenRow][hdr.indexOf('eventDirection')] = '';
        const lCsv = badEvictRows.map(r => serializeCsvRecord(r)).join('\r\n');
        const mObj = JSON.parse(manifestJson);
        mObj.fileChecksums[fileNames.lifecycleFileName] = await sha256Hex(lCsv);
        mObj.zoneLifecycleAccounting.phlBrokenCount -= 1;
        mObj.zoneLifecycleAccounting.phlEvictedCount += 1;
        const res = await V5ArtifactAuditor.audit({
            manifestJson: JSON.stringify(mObj, null, 2),
            continuousCsv, lifecycleCsv: lCsv, representationCsv, strategyEventsCsv,
            rawCandles: candles, pipelineConfig: cfg
        });
        assert(!res.passed && res.remarks.some(r => r.includes('cannot have post-eviction outcomes or be labelled PHL_LEG_BROKEN')),
            `Expected PHL_LEG_BROKEN contradiction rejection, got: ${res.remarks.join('; ')}`);
    });

    await runTest('26. Duplicate PHL retestEpisodeId (consistent manifest accounting) rejected specifically by duplicate check', async () => {
        const lifeParsed = parseCsvDocumentCRLF(lifecycleCsv);
        const srcIdx = lifeParsed[0].indexOf('source');
        const evIdx = lifeParsed[0].indexOf('eventType');
        const phlRetestRow = lifeParsed.findIndex((r, idx) => idx > 0 && r[srcIdx] === 'PHL' && r[evIdx] === 'RETESTED');
        assert(phlRetestRow > 0, 'Expected PHL RETESTED row');
        const dupEpCsv = [
            ...lifeParsed.slice(0, phlRetestRow + 1),
            lifeParsed[phlRetestRow].map((v, c) => c === lifeParsed[0].indexOf('lifecycleId') ? `${v}_DUP` : v),
            ...lifeParsed.slice(phlRetestRow + 1)
        ].map(r => serializeCsvRecord(r)).join('\r\n');

        // Keep manifest accounting 100% internally consistent (increment BOTH phlRetestedCount, totalCandidateEvents & excludedMissingNextOpen!)
        const mObj = JSON.parse(manifestJson);
        mObj.fileChecksums[fileNames.lifecycleFileName] = await sha256Hex(dupEpCsv);
        mObj.exportAccounting.actualFileRowCounts[fileNames.lifecycleFileName] += 1;
        mObj.exportAccounting.tierBConfirmedTeacherEventCount += 1;
        mObj.zoneLifecycleAccounting.phlRetestedCount += 1;
        mObj.v5OutcomeAndCensoringAccounting.candidateAccounting.totalCandidateEvents += 1;
        mObj.v5OutcomeAndCensoringAccounting.candidateAccounting.excludedMissingNextOpen += 1;
        validateV5DatasetManifest(mObj); // Proves manifest itself passes pre-check!

        const res = await V5ArtifactAuditor.audit({
            manifestJson: JSON.stringify(mObj, null, 2),
            continuousCsv, lifecycleCsv: dupEpCsv, representationCsv, strategyEventsCsv,
            rawCandles: candles, pipelineConfig: cfg
        });
        assert(!res.passed && res.remarks.some(r => r.includes('Duplicate or missing PHL retestEpisodeId')),
            `Expected specific duplicate-episode rejection, got: ${res.remarks.join('; ')}`);
    });

    await runTest('27. Duplicate PHL terminal record rejected', async () => {
        const lifeParsed = parseCsvDocumentCRLF(lifecycleCsv);
        const srcIdx = lifeParsed[0].indexOf('source');
        const evIdx = lifeParsed[0].indexOf('eventType');
        const phlBrokenRow = lifeParsed.findIndex((r, idx) => idx > 0 && r[srcIdx] === 'PHL' && r[evIdx] === 'BROKEN');
        assert(phlBrokenRow > 0, 'Expected PHL BROKEN row');
        const dupTermCsv = [
            ...lifeParsed.slice(0, phlBrokenRow + 1),
            lifeParsed[phlBrokenRow].map((v, c) => c === lifeParsed[0].indexOf('lifecycleId') ? `${v}_DUPTERM` : v),
            ...lifeParsed.slice(phlBrokenRow + 1)
        ].map(r => serializeCsvRecord(r)).join('\r\n');
        await expectAuditRejectWithValidHashes('duplicate PHL terminal record', {
            life: dupTermCsv,
            manifestPatch: m => {
                m.exportAccounting.actualFileRowCounts[fileNames.lifecycleFileName] += 1;
                m.exportAccounting.tierBConfirmedTeacherEventCount += 1;
                m.zoneLifecycleAccounting.phlBrokenCount += 1;
            }
        });
    });

    await runTest('28a. Continuous CSV row-count mismatch (artifact != manifest) rejected', async () => {
        const contParsed = parseCsvDocumentCRLF(continuousCsv);
        const truncCont = contParsed.slice(0, -1).map(r => serializeCsvRecord(r)).join('\r\n');
        await expectAuditRejectWithValidHashes('continuous artifact != manifest row count', { cont: truncCont });
    });

    await runTest('28b. Continuous CSV row-count mismatch (artifact == manifest != rawCandles) rejected', async () => {
        const contParsed = parseCsvDocumentCRLF(continuousCsv);
        const truncCont = contParsed.slice(0, -1).map(r => serializeCsvRecord(r)).join('\r\n');
        await expectAuditRejectWithValidHashes('continuous artifact == manifest != rawCandles', {
            cont: truncCont,
            manifestPatch: m => {
                m.exportAccounting.actualFileRowCounts[fileNames.continuousFileName] -= 1;
                m.exportAccounting.tierAContinuousObservationCount -= 1;
            }
        });
    });

    await runTest('29. Modified non-ATR continuous feature (SMA_20_Distance) rejected', async () => {
        const contParsed = parseCsvDocumentCRLF(continuousCsv);
        const smaVal = Number(contParsed[250][contParsed[0].indexOf('SMA_20_Distance')]);
        await expectAuditRejectWithValidHashes('modified SMA_20_Distance', {
            cont: mutateCsvCellSafe(continuousCsv, 250, 'SMA_20_Distance', String(smaVal + 0.05))
        });
    });

    await runTest('30. Modified continuous validity flag (valid_SMA_20_Distance) rejected', async () => {
        await expectAuditRejectWithValidHashes('modified valid_SMA_20_Distance', {
            cont: mutateCsvCellSafe(continuousCsv, 250, 'valid_SMA_20_Distance', 'false')
        });
    });

    await runTest('31. Modified context3m MTF metadata rejected', async () => {
        const contParsed = parseCsvDocumentCRLF(continuousCsv);
        const ctx3 = JSON.parse(contParsed[250][contParsed[0].indexOf('context3m')]);
        ctx3.isAvailable = !ctx3.isAvailable;
        await expectAuditRejectWithValidHashes('modified context3m metadata', {
            cont: mutateCsvCellSafe(continuousCsv, 250, 'context3m', JSON.stringify(ctx3))
        });
    });

    await runTest('32. Incorrect candidateAccounting despite valid CSV hashes rejected', async () => {
        await expectAuditRejectWithValidHashes('tampered candidateAccounting', {
            manifestPatch: m => {
                m.v5OutcomeAndCensoringAccounting.candidateAccounting.candidatesFullyCensored += 1;
                m.v5OutcomeAndCensoringAccounting.candidateAccounting.candidatesCompletedAllHorizons -= 1;
            }
        });
    });

    await runTest('33. Invalid boolean in censored_60 rejected', async () => {
        await expectAuditRejectWithValidHashes('boolean string in censored_60', {
            ev: mutateCsvCellSafe(strategyEventsCsv, uncensIdx + 1, 'censored_60', 'true')
        });
    });

    await runTest('34. Non-null exit_price_60 on censored row rejected', async () => {
        await expectAuditRejectWithValidHashes('non-null exit_price on censored row', {
            ev: mutateCsvCellSafe(strategyEventsCsv, censIdx + 1, 'exit_price_60', '100')
        });
    });

    await runTest('35. Garbage outcome_eligible rejected', async () => {
        await expectAuditRejectWithValidHashes('garbage outcome_eligible', {
            ev: mutateCsvCellSafe(strategyEventsCsv, uncensIdx + 1, 'outcome_eligible', 'garbage')
        });
    });

    await runTest('36. Reordered Representation columns rejected', async () => {
        const repRows = parseCsvDocumentCRLF(representationCsv);
        await expectAuditRejectWithValidHashes('reordered Representation columns', {
            rep: repRows.map(r => [r[1], r[0], ...r.slice(2)]).map(r => serializeCsvRecord(r)).join('\r\n')
        });
    });

    await runTest('37. Duplicated Representation column rejected', async () => {
        const repRows = parseCsvDocumentCRLF(representationCsv);
        await expectAuditRejectWithValidHashes('duplicated Representation column', {
            rep: [[repRows[0][0], repRows[0][0], ...repRows[0].slice(2)], ...repRows.slice(1)].map(r => serializeCsvRecord(r)).join('\r\n')
        });
    });

    await runTest('38. Reordered Continuous columns rejected', async () => {
        const contRows = parseCsvDocumentCRLF(continuousCsv);
        await expectAuditRejectWithValidHashes('reordered Continuous columns', {
            cont: contRows.map(r => [r[1], r[0], ...r.slice(2)]).map(r => serializeCsvRecord(r)).join('\r\n')
        });
    });

    console.log(`\nStep 3B Part 1 (Serializer & Auditor) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
