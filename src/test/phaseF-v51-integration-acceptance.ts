import { DataStore } from '../data/DataStore';
import { DTFXStrictCBCIndicator } from '../indicators/plugins/DTFXStrictCBCIndicator';
import { ProtectedHighsLowsIndicator } from '../indicators/plugins/ProtectedHighsLowsIndicator';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import {
    exportV51SplitToSinks,
    exportV51ToFolderOrOpfs,
    type StreamingSink,
    type V51StreamingExportResult
} from '../data/StreamingDatasetExporter';
import { parseCsvDocumentCRLF } from '../indicators/mlr1/pipeline/V3ArtifactAuditor';
import {
    V5_1_REPRESENTATION_COLUMNS,
    V5_1_STRATEGY_EVENT_COLUMNS,
    V5_1_ZONE_LIFECYCLE_COLUMNS
} from '../indicators/mlr1/pipeline/V5CsvSerializer';
import {
    assertV51RepresentationZeroTierCLeakage,
    V5_1_DTFX_ZONE_SUMMARY_COLUMNS,
    type V5ZoneTimeframe
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import { createV51PipelineConfig, V5PipelineRunner } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import {
    createML1ZipExportRequest,
    validateML1ExportRequest,
    validateML1ExportRequestAgainstManifest
} from '../indicators/mlr1/integration/ML1IntegrationTypes';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseFV51IntegrationFailed] ${msg}`);
}

export class MemoryAuditSink implements StreamingSink {
    private readonly chunks = new Map<string, Uint8Array[]>();
    private readonly openSet = new Set<string>();
    public readonly files = new Map<string, string>();
    private readonly decoder = new TextDecoder();

    public async openFile(fileName: string): Promise<void> {
        this.chunks.set(fileName, []);
        this.openSet.add(fileName);
    }

    public async writeChunk(fileName: string, data: Uint8Array): Promise<void> {
        if (!this.openSet.has(fileName)) {
            throw new Error(`MemoryAuditSink Error: '${fileName}' is not open.`);
        }
        this.chunks.get(fileName)!.push(new Uint8Array(data));
    }

    public async closeFile(fileName: string): Promise<void> {
        this.openSet.delete(fileName);
        const parts = this.chunks.get(fileName) ?? [];
        const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const p of parts) {
            merged.set(p, offset);
            offset += p.byteLength;
        }
        this.files.set(fileName, this.decoder.decode(merged));
    }

    public async readFile(fileName: string): Promise<string> {
        if (this.openSet.has(fileName)) {
            throw new Error(`MemoryAuditSink Error: cannot read unclosed '${fileName}'.`);
        }
        const content = this.files.get(fileName);
        if (content === undefined) {
            throw new Error(`MemoryAuditSink Error: missing '${fileName}'.`);
        }
        return content;
    }

    public async deleteFile(fileName: string): Promise<void> {
        this.openSet.delete(fileName);
        this.chunks.delete(fileName);
        this.files.delete(fileName);
    }
}

function makeIntegrationCandles(count: number, startTime: number, dt = 60_000): ML1Candle[] {
    const out: ML1Candle[] = [];
    let p = 150;
    for (let i = 0; i < count; i++) {
        const macro = Math.floor(i / 450) % 2 === 0 ? 1 : -1;
        const med = (i % 150) < 90 ? macro : -0.8 * macro;
        const micro = (i % 25) < 15 ? med : -0.6 * med;
        const open = p;
        const stepSize = 0.4 + (i % 5) * 0.09;
        const close = Math.max(30, open + micro * stepSize);
        out.push({
            time: startTime + i * dt,
            open,
            high: Math.max(open, close) + 0.45,
            low: Math.min(open, close) - 0.45,
            close,
            volume: 100 + (i % 9) * 18,
            isSynthetic: false
        });
        p = close;
    }
    return out;
}

function candlesToFloat64Buffer(candles: readonly ML1Candle[]): Float64Array {
    const buf = new Float64Array(candles.length * 6);
    for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        buf.set([c.time, c.open, c.high, c.low, c.close, c.volume], i * 6);
    }
    return buf;
}

function colIndex(header: readonly string[], name: string): number {
    const idx = header.indexOf(name);
    assert(idx >= 0, `Missing expected CSV column '${name}'`);
    return idx;
}

async function verifyTeacherChartExportParity(params: {
    readonly rawCandles: readonly ML1Candle[];
    readonly symbol: string;
    readonly requireContiguous: boolean;
    readonly label: string;
}): Promise<{
    readonly result: V51StreamingExportResult;
    readonly sink: MemoryAuditSink;
}> {
    const { rawCandles, symbol, requireContiguous, label } = params;
    const dt = 60_000;
    const rawCandleBuffer = candlesToFloat64Buffer(rawCandles);
    const sink = new MemoryAuditSink();

    const result = await exportV51ToFolderOrOpfs({
        rawCandleBuffer,
        symbol,
        interval: '1m',
        intervalMs: dt,
        sink,
        include3m5mMtf: true,
        requireContiguous,
        requireFullAudit: true,
        buildTimestamp: 1_700_000_000_000
    });

    assert(result.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', `${label}: expected FULL_ARTIFACT_AUDIT_PASSED, got ${result.auditStatus}`);
    assert(result.totalCandles === rawCandles.length, `${label}: totalCandles mismatch`);

    const contCsv = await sink.readFile(result.fileNames.continuousFileName);
    const lifeCsv = await sink.readFile(result.fileNames.lifecycleFileName);
    const sumCsv = await sink.readFile(result.fileNames.dtfxZoneSummaryFileName);
    const repCsv = await sink.readFile(result.fileNames.representationFileName);
    const evCsv = await sink.readFile(result.fileNames.strategyEventsFileName);

    const contRows = parseCsvDocumentCRLF(contCsv);
    const lifeRows = parseCsvDocumentCRLF(lifeCsv);
    const sumRows = parseCsvDocumentCRLF(sumCsv);
    const repRows = parseCsvDocumentCRLF(repCsv);
    const evRows = parseCsvDocumentCRLF(evCsv);

    // 1. Validate headers & zero Tier C leakage on Representation
    assert(lifeRows[0].join(',') === V5_1_ZONE_LIFECYCLE_COLUMNS.join(','), `${label}: lifecycle header mismatch`);
    assert(sumRows[0].join(',') === V5_1_DTFX_ZONE_SUMMARY_COLUMNS.join(','), `${label}: dtfxZoneSummary header mismatch`);
    assert(repRows[0].join(',') === V5_1_REPRESENTATION_COLUMNS.join(','), `${label}: representation header mismatch`);
    assert(evRows[0].join(',') === V5_1_STRATEGY_EVENT_COLUMNS.join(','), `${label}: strategyEvents header mismatch`);
    assertV51RepresentationZeroTierCLeakage(repRows[0]);

    // 2. Step authoritative V5PipelineRunner bar-by-bar and compare Continuous, Lifecycle, Summary & Candidates 1:1
    const cfg = createV51PipelineConfig({
        symbol,
        interval: '1m',
        intervalMs: dt,
        include3m5mMtf: true,
        requireContiguous
    });
    const runner = new V5PipelineRunner(cfg);
    const teacherLife: Array<{
        lifecycleId: string;
        zoneId: string;
        source: string;
        zoneTimeframe: V5ZoneTimeframe;
        eventType: string;
        confirmationBaseBarIndex: number;
    }> = [];
    const teacherCands: any[] = [];

    assert(contRows.length === rawCandles.length + 1, `${label}: continuous CSV row count mismatch`);
    const cTsIdx = colIndex(contRows[0], 'source_timestamp');
    const cObsIdx = colIndex(contRows[0], 'observation_id');
    const cCloseIdx = colIndex(contRows[0], 'close');
    const cQualIdx = colIndex(contRows[0], 'data_quality');

    for (let i = 0; i < rawCandles.length; i++) {
        const step = runner.stepCandle(rawCandles[i]);
        const csvRow = contRows[i + 1];
        assert(Number(csvRow[cTsIdx]) === step.sourceTimestamp, `${label}: continuous timestamp mismatch @ bar ${i}`);
        assert(csvRow[cObsIdx] === step.observationId, `${label}: continuous observationId mismatch @ bar ${i}`);
        assert(Number(csvRow[cCloseIdx]) === step.candle.close, `${label}: continuous close mismatch @ bar ${i}`);
        assert(csvRow[cQualIdx] === JSON.stringify(step.dataQuality), `${label}: continuous data_quality mismatch @ bar ${i}`);

        for (const le of (step.v51LifecycleEvents ?? [])) {
            teacherLife.push({
                lifecycleId: le.lifecycleId,
                zoneId: le.zoneId,
                source: le.source,
                zoneTimeframe: le.zoneTimeframe,
                eventType: le.eventType,
                confirmationBaseBarIndex: le.confirmationBaseBarIndex
            });
        }
        for (const cand of (step.v51CompletedOutcomeRows ?? [])) {
            teacherCands.push(cand);
        }
    }
    const fin = runner.finalize();
    for (const cand of (fin.v51TrailingOutcomeRows ?? [])) {
        teacherCands.push(cand);
    }

    // Lifecycle 1:1 parity
    assert(lifeRows.length - 1 === teacherLife.length, `${label}: lifecycle row count mismatch (${lifeRows.length - 1} vs ${teacherLife.length})`);
    const lIdIdx = colIndex(lifeRows[0], 'lifecycleId');
    const lZidIdx = colIndex(lifeRows[0], 'zoneId');
    const lSrcIdx = colIndex(lifeRows[0], 'source');
    const lTfIdx = colIndex(lifeRows[0], 'zoneTimeframe');
    const lEvIdx = colIndex(lifeRows[0], 'eventType');
    const lDirIdx = colIndex(lifeRows[0], 'zoneDirection');
    const lTopIdx = colIndex(lifeRows[0], 'zoneTop');
    const lBotIdx = colIndex(lifeRows[0], 'zoneBot');
    const lBarIdx = colIndex(lifeRows[0], 'confirmationBaseBarIndex');
    const lPhlLegIdx = colIndex(lifeRows[0], 'phlLegId');

    for (let k = 0; k < teacherLife.length; k++) {
        const r = lifeRows[k + 1];
        const t = teacherLife[k];
        assert(
            r[lIdIdx] === t.lifecycleId &&
            r[lZidIdx] === t.zoneId &&
            r[lSrcIdx] === t.source &&
            r[lTfIdx] === t.zoneTimeframe &&
            r[lEvIdx] === t.eventType &&
            Number(r[lBarIdx]) === t.confirmationBaseBarIndex,
            `${label}: lifecycle CSV vs teacher mismatch at row ${k}`
        );
    }

    // Candidate Representation & StrategyEvents 1:1 parity
    assert(repRows.length - 1 === teacherCands.length && evRows.length - 1 === teacherCands.length,
        `${label}: candidate row count mismatch`);
    const rEvIdIdx = colIndex(repRows[0], 'v5_event_id');
    const rZidIdx = colIndex(repRows[0], 'v5_phl_zone_id');
    const sEvIdIdx = colIndex(evRows[0], 'v5_event_id');
    const sBarIdx = colIndex(evRows[0], 'entry_bar_index');
    const sEntryIdx = colIndex(evRows[0], 'entry_price');
    for (let k = 0; k < teacherCands.length; k++) {
        assert(
            repRows[k + 1][rEvIdIdx] === teacherCands[k].v5_event_id &&
            repRows[k + 1][rZidIdx] === teacherCands[k].v5_phl_zone_id &&
            evRows[k + 1][sEvIdIdx] === teacherCands[k].v5_event_id &&
            Number(evRows[k + 1][sBarIdx]) === teacherCands[k].entry_bar_index &&
            Number(evRows[k + 1][sEntryIdx]) === teacherCands[k].entry_price,
            `${label}: candidate CSV vs teacher mismatch at row ${k}`
        );
    }

    // 3. Chart Indicator Parity across 1m, 3m, 5m vs Exported Lifecycle & DTFX Summary CSVs
    const ds = new DataStore(rawCandles.length);
    ds.setAll(rawCandles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

    const sumZidIdx = colIndex(sumRows[0], 'zoneId');
    const sumPhlLegIdx = colIndex(sumRows[0], 'phlLegId');
    const sumTfIdx = colIndex(sumRows[0], 'zoneTimeframe');
    const sumDirIdx = colIndex(sumRows[0], 'zoneDirection');
    const sumTopIdx = colIndex(sumRows[0], 'zoneTop');
    const sumBotIdx = colIndex(sumRows[0], 'zoneBot');
    const sumCreatedIdx = colIndex(sumRows[0], 'createdBaseBarIndex');
    const sumTermBarIdx = colIndex(sumRows[0], 'terminalBaseBarIndex');
    const sumRetIdx = colIndex(sumRows[0], 'retestCountWithinLeg');
    const sumIsMitIdx = colIndex(sumRows[0], 'is_mitigated');
    const sumMitBarIdx = colIndex(sumRows[0], 'mitigated_base_bar_index');
    const sumTermReasonIdx = colIndex(sumRows[0], 'termination_reason');

    for (const tf of ['1m', '3m', '5m'] as const) {
        // --- 3A: ProtectedHighsLowsIndicator parity ---
        const phlInd = new ProtectedHighsLowsIndicator();
        phlInd.currentSymbol = symbol;
        phlInd.updateParams({
            timeframe: tf === '1m' ? 'Current' : tf,
            pivotStrength: 8,
            useValidPullbacks: true,
            extraValidPullbacks: false,
            showEntryZones: true
        });
        phlInd.calculate(ds);

        interface ReconstructedPhlZone {
            zoneId: string;
            direction: 1 | -1;
            top: number;
            bot: number;
            startBar: number;
            endBar: number;
            status: 'ACTIVE' | 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET';
            retestBars: number[];
        }
        const phlActive = new Map<string, ReconstructedPhlZone>();
        const phlExpected: ReconstructedPhlZone[] = [];

        for (let r = 1; r < lifeRows.length; r++) {
            const row = lifeRows[r];
            if (row[lSrcIdx] !== 'PHL' || row[lTfIdx] !== tf) continue;
            const evType = row[lEvIdx];
            const zid = row[lZidIdx];
            const barIdx = Number(row[lBarIdx]);

            if (evType === 'CREATED') {
                const pz: ReconstructedPhlZone = {
                    zoneId: zid,
                    direction: row[lDirIdx] === 'bull' ? 1 : -1,
                    top: Number(row[lTopIdx]),
                    bot: Number(row[lBotIdx]),
                    startBar: barIdx,
                    endBar: barIdx,
                    status: 'ACTIVE',
                    retestBars: []
                };
                phlActive.set(zid, pz);
                phlExpected.push(pz);
            } else if (evType === 'RETESTED') {
                const pz = phlActive.get(zid);
                assert(pz !== undefined, `${label} [${tf}]: PHL RETESTED on inactive zone ${zid}`);
                pz.retestBars.push(barIdx);
            } else if (evType === 'BROKEN' || evType === 'SUPERSEDED' || evType === 'GAP_RESET') {
                const pz = phlActive.get(zid);
                assert(pz !== undefined, `${label} [${tf}]: PHL ${evType} on inactive zone ${zid}`);
                pz.status = evType;
                pz.endBar = barIdx;
                phlActive.delete(zid);
            }
        }
        for (const pz of phlActive.values()) {
            pz.endBar = rawCandles.length - 1;
        }

        assert(phlExpected.length > 0, `${label} [${tf}]: expected non-empty PHL zones`);
        assert(phlInd.entryZones.length === phlExpected.length,
            `${label} [${tf}]: PHL chart zone count (${phlInd.entryZones.length}) !== export (${phlExpected.length})`);

        for (let k = 0; k < phlExpected.length; k++) {
            const cz = phlInd.entryZones[k];
            const ez = phlExpected[k];
            assert(
                cz.zoneId === ez.zoneId &&
                cz.direction === ez.direction &&
                cz.top === ez.top &&
                cz.bot === ez.bot &&
                cz.startBar === ez.startBar &&
                cz.endBar === ez.endBar &&
                cz.status === ez.status &&
                JSON.stringify(cz.retestBars) === JSON.stringify(ez.retestBars),
                `${label} [${tf}]: PHL chart vs exported lifecycle mismatch at zone ${k} (${cz.zoneId} vs ${ez.zoneId})`
            );
        }

        // --- 3B: DTFXStrictCBCIndicator parity ---
        const dtfxInd = new DTFXStrictCBCIndicator();
        dtfxInd.updateParams({
            timeframe: tf === '1m' ? 'Current' : tf,
            dispAll: true,
            v5ExtendUntilBroken: true,
            v5EnableBodyMitigation: true,
            v5PhlBoundingTf: 'Matched',
            v5PhlLegHistoryMode: 'All Legs',
            v5PhlPivotStrength: 8
        });
        dtfxInd.calculate(ds);

        interface ReconstructedDtfxZone {
            zoneId: string;
            phlLegId: string | null;
            direction: 1 | -1;
            top: number;
            bottom: number;
            createdBar: number;
            rightBar: number;
            isBroken: boolean;
            brokenBar?: number;
            isMitigated: boolean;
            mitigatedBar?: number;
            isLegEnded: boolean;
            legEndedBar?: number;
            retestBars: number[];
            terminationReason: string;
            terminalBaseBar: number;
        }
        const dtfxActive = new Map<string, ReconstructedDtfxZone>();
        const dtfxExpected: ReconstructedDtfxZone[] = [];
        const dtfxById = new Map<string, ReconstructedDtfxZone>();

        for (let r = 1; r < lifeRows.length; r++) {
            const row = lifeRows[r];
            if (row[lSrcIdx] !== 'DTFX_STRICTCBC' || row[lTfIdx] !== tf) continue;
            const evType = row[lEvIdx];
            const zid = row[lZidIdx];
            const barIdx = Number(row[lBarIdx]);

            if (evType === 'CREATED') {
                const dz: ReconstructedDtfxZone = {
                    zoneId: zid,
                    phlLegId: row[lPhlLegIdx] === '' ? null : row[lPhlLegIdx],
                    direction: row[lDirIdx] === 'bull' ? 1 : -1,
                    top: Number(row[lTopIdx]),
                    bottom: Number(row[lBotIdx]),
                    createdBar: barIdx,
                    rightBar: barIdx,
                    isBroken: false,
                    isMitigated: false,
                    isLegEnded: false,
                    retestBars: [],
                    terminationReason: 'END_OF_STREAM',
                    terminalBaseBar: rawCandles.length - 1
                };
                dtfxActive.set(zid, dz);
                dtfxExpected.push(dz);
                dtfxById.set(zid, dz);
            } else if (evType === 'RETESTED') {
                const dz = dtfxActive.get(zid);
                assert(dz !== undefined, `${label} [${tf}]: DTFX RETESTED on inactive zone ${zid}`);
                dz.retestBars.push(barIdx);
            } else if (evType === 'BROKEN') {
                const dz = dtfxActive.get(zid);
                assert(dz !== undefined, `${label} [${tf}]: DTFX BROKEN on inactive zone ${zid}`);
                dz.isBroken = true;
                dz.brokenBar = barIdx;
                dz.rightBar = barIdx;
                dz.terminationReason = 'BROKEN';
                dz.terminalBaseBar = barIdx;
                dtfxActive.delete(zid);
            } else if (evType === 'MITIGATED') {
                const dz = dtfxActive.get(zid);
                assert(dz !== undefined, `${label} [${tf}]: DTFX MITIGATED on inactive zone ${zid}`);
                dz.isMitigated = true;
                dz.mitigatedBar = barIdx;
                dz.rightBar = barIdx;
                dz.terminationReason = 'MITIGATED';
                dz.terminalBaseBar = barIdx;
                dtfxActive.delete(zid);
            } else if (evType === 'LEG_ENDED') {
                const dz = dtfxActive.get(zid);
                assert(dz !== undefined, `${label} [${tf}]: DTFX LEG_ENDED on inactive zone ${zid}`);
                dz.isLegEnded = true;
                dz.legEndedBar = barIdx;
                dz.rightBar = -1; // Resolved after chart zone leftBar check below
                dz.terminationReason = 'LEG_ENDED';
                dz.terminalBaseBar = barIdx;
                dtfxActive.delete(zid);
            } else if (evType === 'GAP_RESET' || evType === 'EVICTED') {
                const dz = dtfxActive.get(zid);
                assert(dz !== undefined, `${label} [${tf}]: DTFX ${evType} on inactive zone ${zid}`);
                dz.rightBar = -1;
                dz.terminationReason = evType;
                dz.terminalBaseBar = barIdx;
                dtfxActive.delete(zid);
            }
        }
        for (const dz of dtfxActive.values()) {
            dz.rightBar = rawCandles.length - 1;
        }

        // Cross-check reconstructed DTFX zones against exported DTFX_ZoneSummary.csv
        const tfSumRows = sumRows.slice(1).filter(r => r[sumTfIdx] === tf);
        assert(tfSumRows.length === dtfxExpected.length,
            `${label} [${tf}]: DTFX_ZoneSummary row count (${tfSumRows.length}) !== lifecycle zone count (${dtfxExpected.length})`);

        for (const sRow of tfSumRows) {
            const dz = dtfxById.get(sRow[sumZidIdx]);
            assert(dz !== undefined, `${label} [${tf}]: DTFX_ZoneSummary unknown zoneId ${sRow[sumZidIdx]}`);
            assert(
                (sRow[sumPhlLegIdx] === '' ? null : sRow[sumPhlLegIdx]) === dz.phlLegId &&
                (sRow[sumDirIdx] === 'bull' ? 1 : -1) === dz.direction &&
                Number(sRow[sumTopIdx]) === dz.top &&
                Number(sRow[sumBotIdx]) === dz.bottom &&
                Number(sRow[sumCreatedIdx]) === dz.createdBar &&
                Number(sRow[sumTermBarIdx]) === dz.terminalBaseBar &&
                Number(sRow[sumRetIdx]) === dz.retestBars.length &&
                sRow[sumTermReasonIdx] === dz.terminationReason &&
                (sRow[sumIsMitIdx] === 'true') === dz.isMitigated &&
                (dz.mitigatedBar !== undefined ? Number(sRow[sumMitBarIdx]) === dz.mitigatedBar : sRow[sumMitBarIdx] === ''),
                `${label} [${tf}]: DTFX_ZoneSummary vs lifecycle mismatch on ${dz.zoneId}`
            );
        }

        assert(dtfxExpected.length > 0, `${label} [${tf}]: expected non-empty DTFX zones`);
        assert(dtfxInd.cachedZones.length === dtfxExpected.length,
            `${label} [${tf}]: DTFX chart zone count (${dtfxInd.cachedZones.length}) !== export (${dtfxExpected.length})`);

        const normChartId = (id: string | null | undefined) =>
            id ? id.replace(/^CHART_/, `${symbol}_`) : null;

        for (let k = 0; k < dtfxExpected.length; k++) {
            const cz = dtfxInd.cachedZones[k];
            const ez = dtfxExpected[k];
            const expectedRightBar =
                (ez.terminationReason === 'LEG_ENDED' || ez.terminationReason === 'GAP_RESET' || ez.terminationReason === 'EVICTED')
                    ? Math.max(cz.leftBar, ez.terminalBaseBar - 1)
                    : ez.rightBar;

            assert(
                normChartId(cz.v5ZoneId) === ez.zoneId &&
                normChartId(cz.phlLegId) === ez.phlLegId &&
                cz.direction === ez.direction &&
                cz.top === ez.top &&
                cz.bottom === ez.bottom &&
                cz.createdBar === ez.createdBar &&
                cz.rightBar === expectedRightBar &&
                Boolean(cz.isBroken) === ez.isBroken &&
                cz.brokenBar === ez.brokenBar &&
                Boolean(cz.isMitigated) === ez.isMitigated &&
                cz.mitigatedBar === ez.mitigatedBar &&
                Boolean(cz.isLegEnded) === ez.isLegEnded &&
                cz.legEndedBar === ez.legEndedBar &&
                JSON.stringify(cz.retestBars ?? []) === JSON.stringify(ez.retestBars),
                `${label} [${tf}]: DTFX chart vs export mismatch at zone ${k} (${cz.v5ZoneId} vs ${ez.zoneId})`
            );
        }
    }

    return { result, sink };
}

export async function runPhaseFV51IntegrationAcceptanceTests(): Promise<boolean> {
    console.log('\n======================================================');
    console.log('🧪 Starting Stage D (V5.1 Teacher↔Chart↔Export Parity & Split) Suite');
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

    const t0 = Date.UTC(2026, 10, 1, 0, 0, 0);
    const dt = 60_000;
    const contiguousCandles = makeIntegrationCandles(1500, t0, dt);

    await runTest('1. Contiguous 1500-bar 1:1 parity across Teacher ↔ Chart Indicators (PHL + DTFX 1m/3m/5m) ↔ Exported V5.1 CSVs', async () => {
        const { result, sink } = await verifyTeacherChartExportParity({
            rawCandles: contiguousCandles,
            symbol: 'SOLUSDT',
            requireContiguous: true,
            label: 'Contiguous-1500'
        });
        assert(result.lifecycleCount > 0 && result.dtfxZoneSummaryCount > 0 && result.candidateCount > 0,
            'Expected non-zero lifecycle, DTFX summary, and candidate rows on contiguous dataset');
        const sumCsv = await sink.readFile(result.fileNames.dtfxZoneSummaryFileName);
        const sumRows = parseCsvDocumentCRLF(sumCsv);
        const trIdx = colIndex(sumRows[0], 'termination_reason');
        const reasons = new Set(sumRows.slice(1).map(r => r[trIdx]));
        assert(reasons.has('MITIGATED') || reasons.has('BROKEN'), 'Expected MITIGATED/BROKEN in summary');
        assert(reasons.has('LEG_ENDED'), 'Expected LEG_ENDED in summary');
    });

    await runTest('2. Gapped 1500-bar stream (2-bar gap @ active-zone bar) 1:1 GAP_RESET parity across Teacher ↔ Chart Indicators ↔ Exported V5.1 CSVs', async () => {
        const probeRunner = new V5PipelineRunner(createV51PipelineConfig({
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            include3m5mMtf: true,
            requireContiguous: true
        }));
        const probePhl = new Set<string>();
        const probeDtfx = new Set<string>();
        let gapBar = -1;
        for (let i = 0; i < 1000; i++) {
            const st = probeRunner.stepCandle(contiguousCandles[i]);
            for (const ev of (st.v51LifecycleEvents ?? [])) {
                if (ev.source === 'PHL') {
                    if (ev.eventType === 'CREATED') probePhl.add(ev.zoneId);
                    else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED' || ev.eventType === 'GAP_RESET') probePhl.delete(ev.zoneId);
                } else {
                    if (ev.eventType === 'CREATED') probeDtfx.add(ev.zoneId);
                    else if (ev.eventType !== 'RETESTED') probeDtfx.delete(ev.zoneId);
                }
            }
            if (i >= 500 && probePhl.size > 0 && probeDtfx.size > 0) {
                gapBar = i + 1;
                break;
            }
        }
        assert(gapBar > 500, 'Expected a bar >= 500 where both PHL and DTFX_STRICTCBC have active zones');

        const gappedCandles = [...contiguousCandles.slice(0, gapBar), ...contiguousCandles.slice(gapBar + 2)];
        const { result, sink } = await verifyTeacherChartExportParity({
            rawCandles: gappedCandles,
            symbol: 'SOLUSDT',
            requireContiguous: false,
            label: `Gapped-1500@${gapBar}`
        });
        const lifeRows = parseCsvDocumentCRLF(await sink.readFile(result.fileNames.lifecycleFileName));
        const evIdx = colIndex(lifeRows[0], 'eventType');
        const srcIdx = colIndex(lifeRows[0], 'source');
        const hasPhlGap = lifeRows.slice(1).some(r => r[srcIdx] === 'PHL' && r[evIdx] === 'GAP_RESET');
        const hasDtfxGap = lifeRows.slice(1).some(r => r[srcIdx] === 'DTFX_STRICTCBC' && r[evIdx] === 'GAP_RESET');
        assert(hasPhlGap && hasDtfxGap, 'Expected both PHL and DTFX_STRICTCBC GAP_RESET events in gapped export');
    });

    await runTest('3. Production Discovery/Holdout split isolation (exportV51SplitToSinks) & ML1IntegrationTypes contract validation', async () => {
        const rawCandleBuffer = candlesToFloat64Buffer(contiguousCandles);
        const splitTimestampInclusive = contiguousCandles[999].time;
        const discoverySink = new MemoryAuditSink();
        const holdoutSink = new MemoryAuditSink();

        const { discovery, holdout } = await exportV51SplitToSinks({
            rawCandleBuffer,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            splitTimestampInclusive,
            discoverySink,
            holdoutSink,
            include3m5mMtf: true,
            requireContiguous: true,
            requireFullAudit: true,
            buildTimestamp: 1_700_000_000_000
        });

        assert(discovery.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Discovery split audit failed');
        assert(holdout.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Holdout split audit failed');
        assert(discovery.totalCandles === 1000 && holdout.totalCandles === 500,
            `Unexpected split candle counts: discovery=${discovery.totalCandles}, holdout=${holdout.totalCandles}`);
        assert(discovery.manifest.endTimestamp === splitTimestampInclusive,
            'Discovery manifest endTimestamp must equal splitTimestampInclusive');
        assert(holdout.manifest.startTimestamp === contiguousCandles[1000].time,
            'Holdout manifest startTimestamp must strictly follow splitTimestampInclusive');
        assert(discovery.manifest.endTimestamp < holdout.manifest.startTimestamp,
            'Discovery and Holdout timestamp ranges must not overlap');

        // Verify zero timestamp/event leakage between Discovery and Holdout CSVs
        const discCont = parseCsvDocumentCRLF(await discoverySink.readFile(discovery.fileNames.continuousFileName));
        const holdCont = parseCsvDocumentCRLF(await holdoutSink.readFile(holdout.fileNames.continuousFileName));
        const dTsIdx = colIndex(discCont[0], 'source_timestamp');
        const hTsIdx = colIndex(holdCont[0], 'source_timestamp');
        assert(discCont.slice(1).every(r => Number(r[dTsIdx]) <= splitTimestampInclusive),
            'Discovery continuous CSV exceeded split boundary');
        assert(holdCont.slice(1).every(r => Number(r[hTsIdx]) > splitTimestampInclusive),
            'Holdout continuous CSV leaked pre-split timestamps');

        const discEv = parseCsvDocumentCRLF(await discoverySink.readFile(discovery.fileNames.strategyEventsFileName));
        const holdEv = parseCsvDocumentCRLF(await holdoutSink.readFile(holdout.fileNames.strategyEventsFileName));
        const dIdCol = colIndex(discEv[0], 'v5_event_id');
        const hIdCol = colIndex(holdEv[0], 'v5_event_id');
        const dEntryTimeCol = colIndex(discEv[0], 'entry_time');
        const hEntryTimeCol = colIndex(holdEv[0], 'entry_time');
        assert(discEv.slice(1).every(r => Number(r[dEntryTimeCol]) <= splitTimestampInclusive),
            'Discovery strategyEvents leaked post-split timestamp');
        assert(holdEv.slice(1).every(r => Number(r[hEntryTimeCol]) > splitTimestampInclusive),
            'Holdout strategyEvents leaked discovery timestamp');
        const discEventIds = new Set(discEv.slice(1).map(r => r[dIdCol]));
        assert(holdEv.slice(1).every(r => !discEventIds.has(r[hIdCol])),
            'Discovery and Holdout event IDs must be strictly disjoint');

        // ML1IntegrationTypes contract validation for both manifests + cross-manifest rejection
        for (const profile of ['MODEL_INPUTS', 'STRUCTURAL_TEACHER', 'FORWARD_OUTCOMES'] as const) {
            const discReq = createML1ZipExportRequest(discovery.manifest, profile);
            const holdReq = createML1ZipExportRequest(holdout.manifest, profile);
            validateML1ExportRequest(discReq);
            validateML1ExportRequest(holdReq);
            validateML1ExportRequestAgainstManifest(discReq, discovery.manifest);
            validateML1ExportRequestAgainstManifest(holdReq, holdout.manifest);

            let crossRejected = false;
            try {
                validateML1ExportRequestAgainstManifest(discReq, holdout.manifest);
            } catch {
                crossRejected = true;
            }
            assert(crossRejected, `Cross-split request validation must fail for ${profile}`);
        }
    });

    console.log(`\nStage D (V5.1 Integration & Split) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
