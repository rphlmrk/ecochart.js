import { DataStore } from '../data/DataStore';
import {
    exportV51SplitToSinks,
    exportV51ToFolderOrOpfs,
    viewCandleBufferByTimestampRange,
    type StreamingSink
} from '../data/StreamingDatasetExporter';
import { DTFXStrictCBCIndicator } from '../indicators/plugins/DTFXStrictCBCIndicator';
import { ProtectedHighsLowsIndicator } from '../indicators/plugins/ProtectedHighsLowsIndicator';
import {
    createDefaultV5PHLMultiConfigs,
    createInitialV5PHLState,
    stepPHLV5
} from '../indicators/mlr1/teachers/ProtectedHighsLowsTeacher';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCState,
    stepDTFXStrictCBCV5
} from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';
import { createV51PipelineConfig, V5PipelineRunner } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import { updateWilderATR } from '../indicators/mlr1/volatility/ATR';
import { parseCsvDocumentCRLF } from '../indicators/mlr1/pipeline/V3ArtifactAuditor';
import { createML1ZipExportRequest, validateML1ExportRequest } from '../indicators/mlr1/integration/ML1IntegrationTypes';
import {
    V5_1_LIFECYCLE_SCHEMA_VERSION,
    V5_1_MITIGATION_THRESHOLD,
    V5_1_MODEL_INPUT_SCHEMA_VERSION,
    V5_1_REPRESENTATION_SCHEMA_VERSION,
    V5_1_TEACHER_VERSION,
    V5_1_ZONE_SUMMARY_SCHEMA_VERSION
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import type { ATRPeriodState, ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import type { V5ZoneTimeframe } from '../indicators/mlr1/pipeline/V5OutcomeContracts';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseFV51IntegrationFailed] ${msg}`);
}

function requiredColumn(header: readonly string[], name: string): number {
    const idx = header.indexOf(name);
    if (idx < 0) throw new Error(`[PhaseFV51IntegrationFailed] Missing required CSV column '${name}'.`);
    return idx;
}

class MemoryAuditSink implements StreamingSink {
    private readonly chunks = new Map<string, Uint8Array[]>();
    public readonly files = new Map<string, string>();
    private readonly openNow = new Set<string>();
    private readonly decoder = new TextDecoder();
    private readonly failAfterFile?: string;
    private readonly locationKey: string;
    public deleteFile?: (name: string) => Promise<void>;

    public constructor(opts?: { failAfterFile?: string; locationKey?: string; deletable?: boolean }) {
        this.failAfterFile = opts?.failAfterFile;
        this.locationKey = opts?.locationKey ?? `mem_${Math.random().toString(36).slice(2)}`;
        if (opts?.deletable ?? true) {
            this.deleteFile = async (name: string) => {
                this.files.delete(name);
                this.chunks.delete(name);
            };
        }
    }

    public getLocationKey(): string { return this.locationKey; }
    public async openFile(name: string): Promise<void> { this.chunks.set(name, []); this.openNow.add(name); }
    public async writeChunk(name: string, data: Uint8Array): Promise<void> {
        if (this.failAfterFile === name) throw new Error(`Simulated write failure on '${name}'`);
        this.chunks.get(name)!.push(new Uint8Array(data));
    }
    public async closeFile(name: string): Promise<void> {
        this.openNow.delete(name);
        const arr = this.chunks.get(name) ?? [];
        const merged = new Uint8Array(arr.reduce((s, c) => s + c.length, 0));
        let off = 0;
        for (const c of arr) { merged.set(c, off); off += c.length; }
        this.files.set(name, this.decoder.decode(merged));
    }
    public async readFile(name: string): Promise<string> {
        if (this.openNow.has(name)) throw new Error(`Cannot read open file '${name}'`);
        const v = this.files.get(name);
        if (v === undefined) throw new Error(`Missing '${name}'`);
        return v;
    }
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

function toFloat64Buffer(candles: readonly ML1Candle[]): Float64Array {
    const buf = new Float64Array(candles.length * 6);
    for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        buf.set([c.time, c.open, c.high, c.low, c.close, c.volume], i * 6);
    }
    return buf;
}

async function verifyTeacherChartArtifactParity(candles: readonly ML1Candle[], requireContiguous: boolean, dt: number): Promise<void> {
    const sink = new MemoryAuditSink();
    const res = await exportV51ToFolderOrOpfs({
        rawCandleBuffer: toFloat64Buffer(candles),
        symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink,
        requireContiguous, requireFullAudit: true, buildTimestamp: 1_700_000_000_000
    });
    assert(res.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Exported V5.1 full audit must pass');

    const lifeRows = parseCsvDocumentCRLF(sink.files.get(res.fileNames.lifecycleFileName)!);
    const lHdr = lifeRows[0];
    const lCol = (name: string) => requiredColumn(lHdr, name);
    const sumRows = parseCsvDocumentCRLF(sink.files.get(res.fileNames.dtfxZoneSummaryFileName)!);
    const sHdr = sumRows[0];
    const sCol = (name: string) => requiredColumn(sHdr, name);

    for (let r = 1; r < lifeRows.length; r++) assert(lifeRows[r].length === lHdr.length, `Lifecycle row ${r} width mismatch`);
    for (let r = 1; r < sumRows.length; r++) assert(sumRows[r].length === sHdr.length, `Summary row ${r} width mismatch`);

    const ds = new DataStore(candles.length);
    ds.setAll(candles.map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

    const normChartId = (id: string | null | undefined): string | null =>
        id ? id.replace(/^CHART_/, 'SOLUSDT_') : null;

    for (const tf of ['1m', '3m', '5m'] as const satisfies readonly V5ZoneTimeframe[]) {
        const phlCfg = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, [tf])[0];
        const dtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, [tf])[0];
        let pSt = createInitialV5PHLState();
        let dSt = createInitialV5DTFXStrictCBCState();
        let atrSt: ATRPeriodState | undefined;
        let prevC: number | null = null;

        const teacherPhlById = new Map<string, any>();
        const teacherDtfxById = new Map<string, any>();
        const teacherLifeIds = new Set<string>();

        for (let i = 0; i < candles.length; i++) {
            const c = candles[i];
            const isDisc = i > 0 && c.time !== candles[i - 1].time + dt;
            const atrR = updateWilderATR(c.high, c.low, prevC, 14, atrSt, isDisc || i === 0);
            atrSt = atrR.nextState; prevC = c.close;
            const atrVal = atrR.isValid && atrR.atrValue > 0 ? atrR.atrValue : null;

            const pStep = stepPHLV5(c, i, pSt, phlCfg, isDisc, atrVal);
            pSt = pStep.nextState;
            for (const ev of pStep.lifecycleEvents) {
                teacherLifeIds.add(ev.lifecycleId);
                if (ev.eventType === 'CREATED') {
                    teacherPhlById.set(ev.zoneId, { zoneId: ev.zoneId, dir: ev.zoneDirection === 'bull' ? 1 : -1, top: ev.zoneTop, bot: ev.zoneBot, startBar: i, endBar: candles.length - 1, status: 'ACTIVE', retests: [] as number[] });
                } else if (ev.eventType === 'RETESTED') {
                    const ez = teacherPhlById.get(ev.zoneId); assert(ez !== undefined, `Teacher PHL RETESTED missing CREATED ${ev.zoneId}`);
                    ez.retests.push(i);
                } else if (ev.eventType === 'BROKEN' || ev.eventType === 'SUPERSEDED' || ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                    const ez = teacherPhlById.get(ev.zoneId); assert(ez !== undefined, `Teacher PHL terminal missing CREATED ${ev.zoneId}`);
                    ez.status = ev.eventType; ez.endBar = i;
                }
            }

            const dStep = stepDTFXStrictCBCV5(c, i, dSt, dtfxCfg, isDisc, atrVal, pStep.legContext, { enableBodyFib05Mitigation: true });
            dSt = dStep.nextState;
            for (const ev of dStep.lifecycleEvents) {
                teacherLifeIds.add(ev.lifecycleId);
                if (ev.eventType === 'CREATED') {
                    teacherDtfxById.set(ev.zoneId, {
                        zoneId: ev.zoneId, phlLegId: ev.phlLegId, dir: ev.zoneDirection === 'bull' ? 1 : -1,
                        top: ev.zoneTop, bot: ev.zoneBot, fib05: ev.fib05, createdBar: i, createdTs: c.time,
                        termBar: candles.length - 1, termTs: candles[candles.length - 1].time,
                        rightBar: candles.length - 1, termReason: 'END_OF_STREAM',
                        isMitigated: false, mitBar: null as number | null, mitTs: null as number | null,
                        mitDepth: null as number | null, retests: [] as number[]
                    });
                } else if (ev.eventType === 'RETESTED') {
                    const dz = teacherDtfxById.get(ev.zoneId); assert(dz !== undefined, `Teacher DTFX RETESTED missing CREATED ${ev.zoneId}`);
                    dz.retests.push(i);
                } else if (ev.eventType === 'BROKEN') {
                    const dz = teacherDtfxById.get(ev.zoneId); assert(dz !== undefined, `Teacher DTFX BROKEN missing CREATED ${ev.zoneId}`);
                    dz.termReason = 'BROKEN'; dz.termBar = i; dz.termTs = c.time; dz.rightBar = i;
                } else if (ev.eventType === 'MITIGATED') {
                    const dz = teacherDtfxById.get(ev.zoneId); assert(dz !== undefined, `Teacher DTFX MITIGATED missing CREATED ${ev.zoneId}`);
                    dz.termReason = 'MITIGATED'; dz.termBar = i; dz.termTs = c.time; dz.rightBar = i;
                    dz.isMitigated = true; dz.mitBar = i; dz.mitTs = c.time; dz.mitDepth = ev.bodyMitigationDepthRaw!;
                } else if (ev.eventType === 'LEG_ENDED' || ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                    const dz = teacherDtfxById.get(ev.zoneId); assert(dz !== undefined, `Teacher DTFX ${ev.eventType} missing CREATED ${ev.zoneId}`);
                    dz.termReason = ev.eventType; dz.termBar = i; dz.termTs = c.time;
                    dz.rightBar = Math.max(ev.createdSourceBarIndex, i - 1);
                }
            }
        }

        // Verify ALL exported lifecycle rows for tf match teacherLifeIds 1:1
        const csvTfLifeRows = lifeRows.slice(1).filter(r => r[lCol('zoneTimeframe')] === tf);
        const csvLifeIdSet = new Set<string>();
        for (const r of csvTfLifeRows) {
            const lid = r[lCol('lifecycleId')];
            assert(!csvLifeIdSet.has(lid), `Duplicate CSV lifecycleId ${lid}`);
            csvLifeIdSet.add(lid);
        }
        assert(csvLifeIdSet.size === teacherLifeIds.size && [...teacherLifeIds].every(id => csvLifeIdSet.has(id)),
            `${tf} CSV lifecycleId set != independent teacher lifecycleId set`);

        // PHL Chart <-> Teacher <-> CSV
        const phlInd = new ProtectedHighsLowsIndicator();
        phlInd.currentSymbol = 'SOLUSDT';
        phlInd.updateParams({ timeframe: tf === '1m' ? 'Current' : tf, pivotStrength: 8, showEntryZones: true });
        phlInd.calculate(ds);
        const chartPhlById = new Map<string, (typeof phlInd.entryZones)[number]>();
        for (const cz of phlInd.entryZones) {
            assert(!chartPhlById.has(cz.zoneId), `Duplicate PHL chart zoneId ${cz.zoneId}`);
            chartPhlById.set(cz.zoneId, cz);
        }
        assert(chartPhlById.size === teacherPhlById.size && chartPhlById.size > 0, `${tf} PHL count mismatch`);
        for (const [zId, tz] of teacherPhlById.entries()) {
            const cz = chartPhlById.get(zId);
            assert(cz !== undefined && cz.direction === tz.dir && cz.top === tz.top && cz.bot === tz.bot &&
                cz.startBar === tz.startBar && cz.endBar === tz.endBar && cz.status === tz.status &&
                JSON.stringify(cz.retestBars) === JSON.stringify(tz.retests), `${tf} PHL Chart != Teacher on ${zId}`);
        }

        // DTFX Chart <-> Teacher <-> Complete 21-field Summary CSV
        const dtfxInd = new DTFXStrictCBCIndicator();
        dtfxInd.updateParams({
            timeframe: tf === '1m' ? 'Current' : tf, dispAll: true,
            v5ExtendUntilBroken: true, v5EnableBodyMitigation: true,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs', v5PhlPivotStrength: 8
        });
        dtfxInd.calculate(ds);

        const chartDtfxById = new Map<string, (typeof dtfxInd.cachedZones)[number]>();
        for (const cz of dtfxInd.cachedZones) {
            const normZId = normChartId(cz.v5ZoneId);
            assert(normZId !== null && !chartDtfxById.has(normZId), `Duplicate/missing DTFX chart v5ZoneId`);
            chartDtfxById.set(normZId, cz);
        }

        const csvSummaryById = new Map<string, string[]>();
        for (const r of sumRows.slice(1).filter(x => x[sCol('zoneTimeframe')] === tf)) {
            const zId = r[sCol('zoneId')];
            assert(!csvSummaryById.has(zId), `Duplicate Summary zoneId ${zId}`);
            csvSummaryById.set(zId, r);
        }

        assert(chartDtfxById.size === teacherDtfxById.size && chartDtfxById.size === csvSummaryById.size && chartDtfxById.size > 0,
            `${tf} DTFX 3-way zone count mismatch`);

        for (const [zId, tz] of teacherDtfxById.entries()) {
            const cz = chartDtfxById.get(zId); const sr = csvSummaryById.get(zId);
            assert(cz !== undefined && sr !== undefined, `${tf} DTFX missing zoneId ${zId}`);

            const rawTermBar = sr[sCol('terminalBaseBarIndex')];
            const termBar = rawTermBar === '' ? null : Number(rawTermBar);
            const rawTermTs = sr[sCol('terminalTimestamp')];
            const termTs = rawTermTs === '' ? null : Number(rawTermTs);
            const termReason = sr[sCol('termination_reason')];
            assert(termBar !== null && termTs !== null && termTs === candles[termBar].time,
                `Summary terminal bar/timestamp mismatch on ${zId}`);

            const expRightBar = (termReason === 'LEG_ENDED' || termReason === 'GAP_RESET' || termReason === 'EVICTED')
                ? Math.max(cz.leftBar, termBar - 1) : termBar;

            assert(cz.rightBar === expRightBar && cz.rightBar === tz.rightBar &&
                cz.direction === tz.dir && cz.top === tz.top && cz.bottom === tz.bot &&
                normChartId(cz.phlLegId) === tz.phlLegId &&
                normChartId(cz.phlLegId) === (sr[sCol('phlLegId')] === '' ? null : sr[sCol('phlLegId')]) &&
                Number(sr[sCol('zoneTop')]) === tz.top && Number(sr[sCol('zoneBot')]) === tz.bot &&
                Math.abs(Number(sr[sCol('fib05')]) - tz.fib05) <= 1e-12 &&
                Number(sr[sCol('createdBaseBarIndex')]) === tz.createdBar &&
                Number(sr[sCol('createdConfirmationTimestamp')]) === tz.createdTs &&
                termBar === tz.termBar && termTs === tz.termTs && termReason === tz.termReason &&
                Number(sr[sCol('retestCountWithinLeg')]) === tz.retests.length &&
                sr[sCol('zoneDirection')] === (tz.dir === 1 ? 'bull' : 'bear') &&
                sr[sCol('zoneSide')] === (tz.dir === 1 ? 'DEMAND' : 'SUPPLY') &&
                sr[sCol('mitigation_status')] === (tz.isMitigated ? 'MITIGATED' : 'UNMITIGATED') &&
                sr[sCol('is_mitigated')] === String(tz.isMitigated) &&
                (sr[sCol('mitigated_base_bar_index')] === '' ? null : Number(sr[sCol('mitigated_base_bar_index')])) === tz.mitBar &&
                (sr[sCol('mitigated_timestamp')] === '' ? null : Number(sr[sCol('mitigated_timestamp')])) === tz.mitTs &&
                Number(sr[sCol('mitigation_threshold')]) === V5_1_MITIGATION_THRESHOLD &&
                Boolean(cz.isBroken) === (termReason === 'BROKEN') &&
                Boolean(cz.isMitigated) === (termReason === 'MITIGATED') &&
                Boolean(cz.isLegEnded) === (termReason === 'LEG_ENDED') &&
                JSON.stringify(cz.retestBars ?? []) === JSON.stringify(tz.retests),
                `${tf} DTFX full Teacher-Chart-Artifact parity mismatch on ${zId}`);
            if (tz.isMitigated) {
                assert(Math.abs(Number(sr[sCol('mitigation_depth_raw')]) - tz.mitDepth!) <= 1e-12, `Summary mitigation depth mismatch on ${zId}`);
            } else {
                assert(Number(sr[sCol('mitigation_depth_raw')]) < 0.5, `Unmitigated depth >= 0.5 on ${zId}`);
            }
        }
    }
}

export async function runPhaseFV51IntegrationAcceptanceTests(): Promise<boolean> {
    console.log('\n======================================================');
    console.log('🧪 Starting Stage D (V5.1 Integration & Split Export)');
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
    const wave = makeWaveCandles(1600, t0, dt);

    await runTest('F1. Contiguous independent teacher-chart-artifact parity (1m/3m/5m)', async () => {
        await verifyTeacherChartArtifactParity(wave.slice(0, 1500), true, dt);
    });

    await runTest('F2. Gapped (2-bar gap @ 800) independent teacher-chart-artifact parity (1m/3m/5m)', async () => {
        const gapped = [...wave.slice(0, 800), ...wave.slice(802, 1500)];
        await verifyTeacherChartArtifactParity(gapped, false, dt);
    });

    await runTest('F3. Zero-copy subarray view & chronological/OHLCV/identical-location/warmup pre-validation', async () => {
        const buf = toFloat64Buffer(wave);
        const view = viewCandleBufferByTimestampRange(buf, wave[0].time, wave[999].time, dt, true);
        assert(view.buffer === buf.buffer && view.byteLength === 1000 * 6 * 8, 'Split view must be zero-copy subarray');

        // Reject malformed warmupCandleBuffer, invalid maxWarmupCandles, out-of-order, and same-location sinks
        const badWarmup = new Float64Array([1, 2, 3]);
        for (const fn of [
            () => viewCandleBufferByTimestampRange(toFloat64Buffer([wave[0], wave[2], wave[1], wave[3]]), wave[0].time, wave[3].time, dt, false),
            () => exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time,
                discoverySink: new MemoryAuditSink({ locationKey: 'SAME' }), holdoutSink: new MemoryAuditSink({ locationKey: 'SAME' })
            }),
            () => exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time,
                discoverySink: new MemoryAuditSink(), holdoutSink: new MemoryAuditSink(), maxWarmupCandles: Number.NaN
            }),
            () => exportV51ToFolderOrOpfs({
                rawCandleBuffer: buf.subarray(6000), warmupCandleBuffer: badWarmup, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: new MemoryAuditSink()
            })
        ]) {
            let threw = false;
            try { await fn(); } catch { threw = true; }
            assert(threw, 'Invalid split/warmup configuration must reject');
        }
    });

    await runTest('F4. Discovery/Holdout complete ID isolation (observations, lifecycle, zones, summary, candidates & events)', async () => {
        const splitTs = wave[999].time;
        const discSink = new MemoryAuditSink();
        const holdSink = new MemoryAuditSink();
        const split = await exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(wave.slice(0, 1500)),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: splitTs, discoverySink: discSink, holdoutSink: holdSink,
            holdoutWarmupMode: 'COLD_START', requireContiguous: true, requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });

        const assertDisjointNamedCol = (csvA: string, csvB: string, colName: string) => {
            const rA = parseCsvDocumentCRLF(csvA), rB = parseCsvDocumentCRLF(csvB);
            const iA = requiredColumn(rA[0], colName), iB = requiredColumn(rB[0], colName);
            const sA = new Set(rA.slice(1).map(r => r[iA]));
            for (const r of rB.slice(1)) assert(!sA.has(r[iB]), `ID collision across splits (${colName}): ${r[iB]}`);
        };

        const dCont = discSink.files.get(split.discovery.fileNames.continuousFileName)!;
        const hCont = holdSink.files.get(split.holdout.fileNames.continuousFileName)!;
        assertDisjointNamedCol(dCont, hCont, 'observation_id');

        const dLife = discSink.files.get(split.discovery.fileNames.lifecycleFileName)!;
        const hLife = holdSink.files.get(split.holdout.fileNames.lifecycleFileName)!;
        assertDisjointNamedCol(dLife, hLife, 'lifecycleId');
        assertDisjointNamedCol(dLife, hLife, 'zoneId');

        const dSum = discSink.files.get(split.discovery.fileNames.dtfxZoneSummaryFileName)!;
        const hSum = holdSink.files.get(split.holdout.fileNames.dtfxZoneSummaryFileName)!;
        assertDisjointNamedCol(dSum, hSum, 'zoneId');

        const dEv = discSink.files.get(split.discovery.fileNames.strategyEventsFileName)!;
        const hEv = holdSink.files.get(split.holdout.fileNames.strategyEventsFileName)!;
        assertDisjointNamedCol(dEv, hEv, 'v5_event_id');
        assertDisjointNamedCol(dEv, hEv, 'v5_phl_retest_episode_id');
    });

    await runTest('F5. Complete Manifest consistency, schema versions, row counts & ML1 compatibility (no ZIP)', async () => {
        const discSink = new MemoryAuditSink();
        const holdSink = new MemoryAuditSink();
        const split = await exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(wave.slice(0, 1500)),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: wave[999].time, discoverySink: discSink, holdoutSink: holdSink,
            holdoutWarmupMode: 'COLD_START', requireContiguous: true, requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });
        for (const [part, expCount, sink] of [[split.discovery, 1000, discSink], [split.holdout, 500, holdSink]] as const) {
            const man = part.manifest;
            assert(man.representationSchemaVersion === V5_1_REPRESENTATION_SCHEMA_VERSION &&
                man.modelInputSchemaVersion === V5_1_MODEL_INPUT_SCHEMA_VERSION &&
                man.lifecycleSchemaVersion === V5_1_LIFECYCLE_SCHEMA_VERSION &&
                man.zoneSummarySchemaVersion === V5_1_ZONE_SUMMARY_SCHEMA_VERSION &&
                man.teacherVersion === V5_1_TEACHER_VERSION &&
                part.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED' &&
                man.exportAccounting.actualFileRowCounts[part.fileNames.continuousFileName] === expCount,
                'Manifest version/count/audit mismatch');
            for (const fName of Object.values(part.fileNames).filter(n => n.endsWith('.csv'))) {
                const rows = parseCsvDocumentCRLF(sink.files.get(fName)!);
                assert(man.exportAccounting.actualFileRowCounts[fName] === rows.length - 1, `Actual CSV count mismatch on ${fName}`);
            }
            validateML1ExportRequest(createML1ZipExportRequest(man, 'MODEL_INPUTS'));
            validateML1ExportRequest(createML1ZipExportRequest(man, 'STRUCTURAL_TEACHER'));
            validateML1ExportRequest(createML1ZipExportRequest(man, 'FORWARD_OUTCOMES'));
        }
    });

    await runTest('F6. Non-aligned (idx 1102) & gapped Feature/MTF-warmed Holdout matches continuous reference (1e-12)', async () => {
        // Full-stream reference (0..1599) and exact warmup+holdout window reference (52..1599)
        const refCfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const fullRefRun = new V5PipelineRunner(refCfg);
        const fullRefByTime = new Map<number, ReturnType<V5PipelineRunner['stepCandle']>>();
        for (let i = 0; i < wave.length; i++) fullRefByTime.set(wave[i].time, fullRefRun.stepCandle(wave[i]));
        fullRefRun.finalize();

        const winRefRun = new V5PipelineRunner(refCfg);
        const winRefByTime = new Map<number, ReturnType<V5PipelineRunner['stepCandle']>>();
        for (let i = 1102 - 1050; i < wave.length; i++) winRefByTime.set(wave[i].time, winRefRun.stepCandle(wave[i]));
        winRefRun.finalize();

        // Split at index 1101 (so Holdout starts at index 1102: NOT divisible by 3 or 5!) with 1050 warmup bars
        const discSink = new MemoryAuditSink();
        const holdSink = new MemoryAuditSink();
        const split = await exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(wave),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: wave[1101].time,
            discoverySink: discSink, holdoutSink: holdSink,
            holdoutWarmupMode: 'CAUSALLY_WARMED', maxWarmupCandles: 1050,
            requireContiguous: true, requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });
        assert(split.warmupContract === 'FEATURE_MTF_ONLY' && split.warmupCandleCount === 1050 &&
            split.holdout.manifest.v5PipelineSettings?.warmupMode === 'FEATURE_MTF_ONLY',
            'Expected FEATURE_MTF_ONLY contract metadata');

        const hCont = parseCsvDocumentCRLF(holdSink.files.get(split.holdout.fileNames.continuousFileName)!);
        const hHdr = hCont[0];
        const tsCol = requiredColumn(hHdr, 'source_timestamp');
        const atrCol = requiredColumn(hHdr, 'ATR_14');
        const sma200Col = requiredColumn(hHdr, 'SMA_200_Distance');
        const macdCol = requiredColumn(hHdr, 'MACD_Line_ATR');
        const c3Col = requiredColumn(hHdr, 'context3m');
        const c5Col = requiredColumn(hHdr, 'context5m');

        // Compare first 12 Holdout rows' Tier A features & complete 3m/5m MTF JSONs against continuous reference
        for (let r = 1; r <= 12; r++) {
            const row = hCont[r];
            const ts = Number(row[tsCol]);
            const fullRef = fullRefByTime.get(ts)!;
            const winRef = winRefByTime.get(ts)!;
            assert(Math.abs(Number(row[atrCol]) - fullRef.observation.features['ATR_14']) <= 1e-12 &&
                Math.abs(Number(row[sma200Col]) - fullRef.observation.features['SMA_200_Distance']) <= 1e-12 &&
                Math.abs(Number(row[macdCol]) - fullRef.observation.features['MACD_Line_ATR']) <= 1e-12,
                `Holdout warmed Tier A mismatch vs full stream at row ${r}`);
            assert(row[c3Col] === JSON.stringify(winRef.context3m) && row[c5Col] === JSON.stringify(winRef.context5m),
                `Holdout warmed 3m/5m MTF mismatch vs window-continuous stream at row ${r}`);
            const parsed3 = JSON.parse(row[c3Col]);
            const parsed5 = JSON.parse(row[c5Col]);
            assert(JSON.stringify(parsed3.lastCompletedCandle) === JSON.stringify(fullRef.context3m?.lastCompletedCandle) &&
                JSON.stringify(parsed5.lastCompletedCandle) === JSON.stringify(fullRef.context5m?.lastCompletedCandle),
                `Holdout warmed 3m/5m completed candle alignment mismatch vs full stream at row ${r}`);
        }

        // Gapped warmup window fixture (2-bar gap at bar 800 inside warmup window -> Holdout still passes full audit!)
        const gappedWave = [...wave.slice(0, 800), ...wave.slice(802, 1600)];
        const gDisc = new MemoryAuditSink(), gHold = new MemoryAuditSink();
        const gSplit = await exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(gappedWave),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: wave[1101].time,
            discoverySink: gDisc, holdoutSink: gHold,
            holdoutWarmupMode: 'CAUSALLY_WARMED', maxWarmupCandles: 1050,
            requireContiguous: false, requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });
        assert(gSplit.holdout.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Gapped warmup Holdout must pass full audit');
    });

    await runTest('F7. Split failure cleanup: Discovery failure, Holdout failure & non-deletable rejection leave zero partial files', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 1500));
        // 7a. Partial Discovery failure -> both sinks empty
        const failDisc = new MemoryAuditSink({ failAfterFile: 'MLR1_SOLUSDT_1m_V5_StrategyEvents.csv' });
        const cleanHold = new MemoryAuditSink();
        let t1 = false;
        try {
            await exportV51SplitToSinks({ rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time, discoverySink: failDisc, holdoutSink: cleanHold });
        } catch { t1 = true; }
        assert(t1 && failDisc.files.size === 0 && cleanHold.files.size === 0, 'Discovery failure must leave zero partial files');

        // 7b. Partial Holdout failure -> BOTH Discovery and partial Holdout cleaned up!
        const cleanDisc = new MemoryAuditSink();
        const failHold = new MemoryAuditSink({ failAfterFile: 'MLR1_SOLUSDT_1m_V5_StrategyEvents.csv' });
        let t2 = false;
        try {
            await exportV51SplitToSinks({ rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time, discoverySink: cleanDisc, holdoutSink: failHold });
        } catch { t2 = true; }
        assert(t2 && cleanDisc.files.size === 0 && failHold.files.size === 0, 'Holdout failure must clean up BOTH Discovery and Holdout files');

        // 7c. Reject non-deletable sink upfront before writing anything
        const nonDel = new MemoryAuditSink({ deletable: false });
        let t3 = false;
        try {
            await exportV51SplitToSinks({ rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time, discoverySink: nonDel, holdoutSink: new MemoryAuditSink() });
        } catch { t3 = true; }
        assert(t3 && nonDel.files.size === 0, 'Non-deletable sink must be rejected upfront');
    });

    console.log(`\nStage D (V5.1 Integration & Split Export) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
