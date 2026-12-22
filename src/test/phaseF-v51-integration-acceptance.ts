import { DataStore } from '../data/DataStore';
import {
    exportV51SplitToSinks,
    exportV51ToFolderOrOpfs,
    viewCandleBufferByTimestampRange,
    type StreamingSink
} from '../data/StreamingDatasetExporter';
import { runSequentialVerificationSuites } from '../data/VerificationRunner';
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
import { createInitialML1FeatureStateV6, stepML1FeaturesV6 } from '../indicators/mlr1/ML1FeatureEngine';
import { parseCsvDocumentCRLF } from '../indicators/mlr1/pipeline/CsvRecords';
import { V5_1_ZONE_LIFECYCLE_COLUMNS } from '../indicators/mlr1/pipeline/V5CsvSerializer';
import { createML1ZipExportRequest, validateML1ExportRequest } from '../indicators/mlr1/integration/ML1IntegrationTypes';
import {
    toV51LifecycleRecord,
    V5_1_LIFECYCLE_SCHEMA_VERSION,
    V5_1_MITIGATION_THRESHOLD,
    V5_1_MODEL_INPUT_SCHEMA_VERSION,
    V5_1_REPRESENTATION_SCHEMA_VERSION,
    V5_2_TEACHER_VERSION,
    V5_1_ZONE_SUMMARY_SCHEMA_VERSION,
    validateV51ManifestCompatibility
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import type { V51ZoneLifecycleRecord, V5ZoneTimeframe } from '../indicators/mlr1/pipeline/V5OutcomeContracts';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseFV51IntegrationFailed] ${msg}`);
}

function requiredColumn(header: readonly string[], name: string): number {
    const idx = header.indexOf(name);
    if (idx < 0) throw new Error(`[PhaseFV51IntegrationFailed] Missing required CSV column '${name}'.`);
    return idx;
}

class MemoryAuditSink implements StreamingSink {
    private static readonly activeSinks = new Set<MemoryAuditSink>();
    private readonly chunks = new Map<string, Uint8Array[]>();
    public readonly files = new Map<string, string>();
    private readonly openNow = new Set<string>();
    private readonly decoder = new TextDecoder();
    private readonly failAfterFile?: string;
    private readonly failDeleteFile?: string;
    private readonly locationKey?: string;
    public deleteFile?: (name: string) => Promise<void>;
    public getLocationKey?: () => string;

    public constructor(opts?: {
        failAfterFile?: string;
        failDeleteFile?: string;
        locationKey?: string;
        omitLocationKey?: boolean;
        deletable?: boolean;
    }) {
        MemoryAuditSink.activeSinks.add(this);
        this.failAfterFile = opts?.failAfterFile;
        this.failDeleteFile = opts?.failDeleteFile;
        if (!opts?.omitLocationKey) {
            this.locationKey = opts?.locationKey ?? `mem_${Math.random().toString(36).slice(2)}`;
            this.getLocationKey = () => this.locationKey!;
        }
        if (opts?.deletable ?? true) {
            this.deleteFile = async (name: string) => {
                if (this.failDeleteFile === name) {
                    throw new Error(`Simulated delete failure on '${name}'`);
                }
                this.files.delete(name);
                this.chunks.delete(name);
            };
        }
    }

    public clearBuffers(): void {
        this.files.clear();
        this.chunks.clear();
        this.openNow.clear();
        MemoryAuditSink.activeSinks.delete(this);
    }

    public static clearAllBuffers(): void {
        for (const sink of MemoryAuditSink.activeSinks) sink.clearBuffers();
        MemoryAuditSink.activeSinks.clear();
    }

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
        this.chunks.delete(name);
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

function parseNullableNum(cell: string): number | null {
    return cell === '' ? null : Number(cell);
}

async function verifyTeacherChartArtifactParity(
    candles: readonly ML1Candle[],
    requireContiguous: boolean,
    dt: number,
    requireFullAudit = true
): Promise<void> {
    const sink = new MemoryAuditSink();
    try {
    const res = await exportV51ToFolderOrOpfs({
        rawCandleBuffer: toFloat64Buffer(candles),
        symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink,
        requireContiguous, requireFullAudit, buildTimestamp: 1_700_000_000_000
    });
    assert(
        requireFullAudit
            ? res.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED'
            : res.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY',
        'Exported V5.1 audit status must match the requested verification mode'
    );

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

    const refFeatureCfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous }).featureConfig;
    for (const tf of ['1m', '3m', '5m'] as const satisfies readonly V5ZoneTimeframe[]) {
        const phlCfg = createDefaultV5PHLMultiConfigs('SOLUSDT', '1m', dt, [tf])[0];
        const dtfxCfg = createDefaultV5DTFXStrictCBCMultiConfigs('SOLUSDT', '1m', dt, [tf])[0];
        let pSt = createInitialV5PHLState();
        let dSt = createInitialV5DTFXStrictCBCState();
        let featSt = createInitialML1FeatureStateV6(refFeatureCfg);

        const teacherPhlById = new Map<string, any>();
        const teacherDtfxById = new Map<string, any>();
        const teacherLifeById = new Map<string, V51ZoneLifecycleRecord>();

        for (let i = 0; i < candles.length; i++) {
            const c = candles[i];
            const featStep = stepML1FeaturesV6(c, i, featSt, refFeatureCfg);
            featSt = featStep.nextState;
            const isDisc = featStep.observation.features['IsDiscontinuity'] === 1;
            const atr14 = featStep.observation.features['ATR_14'];
            const atrVal = featStep.observation.validity['ATR_14'] === true && Number.isFinite(atr14) && atr14 > 0 ? atr14 : null;

            const pStep = stepPHLV5(c, i, pSt, phlCfg, isDisc, atrVal);
            pSt = pStep.nextState;
            for (const ev of pStep.lifecycleEvents) {
                const v51Ev = toV51LifecycleRecord(ev);
                assert(!teacherLifeById.has(v51Ev.lifecycleId), `Duplicate teacher PHL lifecycleId ${v51Ev.lifecycleId}`);
                teacherLifeById.set(v51Ev.lifecycleId, v51Ev);
                switch (ev.eventType) {
                    case 'CREATED':
                        teacherPhlById.set(ev.zoneId, { zoneId: ev.zoneId, dir: ev.zoneDirection === 'bull' ? 1 : -1, top: ev.zoneTop, bot: ev.zoneBot, startBar: i, endBar: candles.length - 1, status: 'ACTIVE', retests: [] as number[] });
                        break;
                    case 'RETESTED': {
                        const ez = teacherPhlById.get(ev.zoneId); assert(ez !== undefined, `Teacher PHL RETESTED missing CREATED ${ev.zoneId}`);
                        ez.retests.push(i);
                        break;
                    }
                    case 'BROKEN':
                    case 'SUPERSEDED':
                    case 'GAP_RESET':
                    case 'EVICTED': {
                        const ez = teacherPhlById.get(ev.zoneId); assert(ez !== undefined, `Teacher PHL terminal missing CREATED ${ev.zoneId}`);
                        ez.status = ev.eventType; ez.endBar = ev.eventType === 'GAP_RESET' ? Math.max(ez.startBar, i - 1) : i;
                        break;
                    }
                    case 'LEG_ENDED':
                    case 'MITIGATED':
                        throw new Error(`PHL cannot emit '${ev.eventType}'`);
                    default: {
                        const _exhaustive: never = ev.eventType;
                        throw new Error(`Unhandled PHL eventType '${String(_exhaustive)}'`);
                    }
                }
            }

            const dStep = stepDTFXStrictCBCV5(c, i, dSt, dtfxCfg, isDisc, atrVal, pStep.legContext, { enableBodyFib05Mitigation: true });
            dSt = dStep.nextState;
            for (const ev of dStep.lifecycleEvents) {
                const v51Ev = toV51LifecycleRecord(ev);
                assert(!teacherLifeById.has(v51Ev.lifecycleId), `Duplicate teacher DTFX lifecycleId ${v51Ev.lifecycleId}`);
                teacherLifeById.set(v51Ev.lifecycleId, v51Ev);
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
                    assert(Number.isFinite(c.open) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close) && dz.top > dz.bot,
                        `Invalid OHLC or zone bounds on DTFX MITIGATED ${ev.zoneId}`);
                    const bodyExt = ev.zoneDirection === 'bull' ? Math.min(c.open, c.close) : Math.max(c.open, c.close);
                    const indMitigated = ev.zoneDirection === 'bull' ? bodyExt <= dz.fib05 : bodyExt >= dz.fib05;
                    const indDepth = ev.zoneDirection === 'bull'
                        ? (dz.top - bodyExt) / (dz.top - dz.bot)
                        : (bodyExt - dz.bot) / (dz.top - dz.bot);
                    assert(indMitigated && indDepth >= 0.5 - 1e-12, `Independent mitigation formula failed at bar ${i}`);
                    assert(ev.bodyMitigationPrice !== null && Math.abs(ev.bodyMitigationPrice - bodyExt) <= 1e-12,
                        `bodyMitigationPrice mismatch vs independent bodyExt at bar ${i}`);
                    assert(ev.bodyMitigationDepthRaw !== null && Math.abs(ev.bodyMitigationDepthRaw - indDepth) <= 1e-12,
                        `bodyMitigationDepthRaw mismatch vs independent indDepth at bar ${i}`);
                    dz.termReason = 'MITIGATED'; dz.termBar = i; dz.termTs = c.time; dz.rightBar = i;
                    dz.isMitigated = true; dz.mitBar = i; dz.mitTs = c.time; dz.mitDepth = indDepth;
                } else if (ev.eventType === 'LEG_ENDED' || ev.eventType === 'GAP_RESET' || ev.eventType === 'EVICTED') {
                    const dz = teacherDtfxById.get(ev.zoneId); assert(dz !== undefined, `Teacher DTFX ${ev.eventType} missing CREATED ${ev.zoneId}`);
                    dz.termReason = ev.eventType; dz.termBar = i; dz.termTs = c.time;
                    dz.rightBar = Math.max(ev.createdSourceBarIndex, i - 1);
                }
            }
        }

        // Field-by-field verification of ALL 40 exported lifecycle columns for tf against independent teacherLifeById
        assert(V5_1_ZONE_LIFECYCLE_COLUMNS.length === 40, `Expected 40 V5.1 lifecycle columns, got ${V5_1_ZONE_LIFECYCLE_COLUMNS.length}`);
        assert(new Set(V5_1_ZONE_LIFECYCLE_COLUMNS).size === 40, 'V5_1_ZONE_LIFECYCLE_COLUMNS must have 40 unique columns');
        const floatCols = new Set(['zoneTop', 'zoneBot', 'closeDepthNormRaw', 'closeDepthNormClamped', 'mitigationThreshold']);
        const nullableFloatCols = new Set(['touchDepthNormRaw', 'touchDepthNormClamped', 'zoneWidthAtr', 'mitigationDepthRaw', 'bodyMitigationPrice']);
        const boolCols = new Set(['outcomeEligible', 'atr14Valid', 'isMitigated']);
        const intCols = new Set(['retestCount', 'createdSourceTimestamp', 'createdConfirmationTimestamp', 'confirmationTimestamp', 'createdBaseBarIndex', 'confirmationBaseBarIndex', 'createdNativeBarIndex', 'confirmationNativeBarIndex', 'zoneAgeBaseBars', 'zoneAgeNativeBars']);
        const nullableIntCols = new Set(['mitigatedBaseBarIndex', 'mitigatedTimestamp']);
        const nullableStrCols = new Set(['eventDirection', 'retestEpisodeId', 'supersededByZoneId', 'phlLegId']);

        const csvTfLifeRows = lifeRows.slice(1).filter(r => r[lCol('zoneTimeframe')] === tf);
        const csvLifeIdSet = new Set<string>();
        for (const r of csvTfLifeRows) {
            const lid = r[lCol('lifecycleId')];
            assert(!csvLifeIdSet.has(lid), `Duplicate CSV lifecycleId ${lid}`);
            csvLifeIdSet.add(lid);
            const exp = teacherLifeById.get(lid);
            assert(exp !== undefined, `${tf} CSV lifecycle row ${lid} missing in independent teacher`);
            for (const col of V5_1_ZONE_LIFECYCLE_COLUMNS) {
                const raw = r[lCol(col)];
                const expVal = (exp as any)[col];
                if (floatCols.has(col)) {
                    assert(raw !== '' && Number.isFinite(Number(raw)) && typeof expVal === 'number' && Number.isFinite(expVal) && Math.abs(Number(raw) - expVal) <= 1e-12, `${col} float mismatch on ${lid}`);
                } else if (nullableFloatCols.has(col)) {
                    if (raw === '') assert(expVal === null, `${col} expected null on ${lid}`);
                    else assert(expVal !== null && Number.isFinite(Number(raw)) && Number.isFinite(expVal) && Math.abs(Number(raw) - expVal) <= 1e-12, `${col} nullable-float mismatch on ${lid}`);
                } else if (boolCols.has(col)) {
                    assert((raw === 'true' || raw === 'false') && raw === String(expVal), `${col} bool mismatch on ${lid}`);
                } else if (intCols.has(col)) {
                    assert(raw !== '' && Number.isSafeInteger(Number(raw)) && Number(raw) === expVal, `${col} int mismatch on ${lid}`);
                } else if (nullableIntCols.has(col)) {
                    if (raw === '') assert(expVal === null, `${col} expected null on ${lid}`);
                    else assert(Number.isSafeInteger(Number(raw)) && Number(raw) === expVal, `${col} nullable-int mismatch on ${lid}`);
                } else if (nullableStrCols.has(col)) {
                    assert((raw === '' ? null : raw) === expVal, `${col} nullable-str mismatch on ${lid}`);
                } else {
                    assert(raw !== '' && raw === String(expVal), `${col} str mismatch on ${lid}`);
                }
            }
        }
        assert(csvLifeIdSet.size === teacherLifeById.size,
            `${tf} CSV lifecycle count (${csvLifeIdSet.size}) != independent teacher count (${teacherLifeById.size})`);

        // PHL Chart <-> Teacher <-> CSV
        const phlInd = new ProtectedHighsLowsIndicator();
        phlInd.currentSymbol = 'SOLUSDT';
        phlInd.updateParams({ timeframe: tf === '1m' ? 'Current' : tf, phlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)', showEntryZones: true });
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

        // DTFX Chart <-> Teacher <-> Complete 21-field Summary CSV (covering both active END_OF_STREAM and terminated zones)
        const dtfxInd = new DTFXStrictCBCIndicator();
        dtfxInd.updateParams({
            timeframe: tf === '1m' ? 'Current' : tf, dispAll: true,
            v5PhlPivotEngine: 'StrictCBC (PB)', largeCandleSplit: '0.40% (Synth3)',
            v5ExtendUntilBroken: true, v5EnableBodyMitigation: true,
            v5PhlBoundingTf: 'Matched', v5PhlLegHistoryMode: 'All Legs'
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

        let sawActiveEos = false;
        let sawTerminated = false;
        let sawGapReset = false;

        for (const [zId, tz] of teacherDtfxById.entries()) {
            const cz = chartDtfxById.get(zId); const sr = csvSummaryById.get(zId);
            assert(cz !== undefined && sr !== undefined, `${tf} DTFX missing zoneId ${zId}`);

            const termBar = parseNullableNum(sr[sCol('terminalBaseBarIndex')]);
            const termTs = parseNullableNum(sr[sCol('terminalTimestamp')]);
            const termReason = sr[sCol('termination_reason')];
            assert(termBar !== null && termTs !== null && termTs === candles[termBar].time,
                `Summary terminal bar/timestamp mismatch on ${zId}`);

            if (termReason === 'END_OF_STREAM') {
                sawActiveEos = true;
                assert(termBar === candles.length - 1 && cz.rightBar === candles.length - 1 &&
                    !cz.isBroken && !cz.isMitigated && !cz.isLegEnded,
                    `${tf} END_OF_STREAM zone ${zId} must extend to stream end without terminal flags`);
            } else {
                sawTerminated = true;
                if (termReason === 'GAP_RESET') sawGapReset = true;
            }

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
                parseNullableNum(sr[sCol('mitigated_base_bar_index')]) === tz.mitBar &&
                parseNullableNum(sr[sCol('mitigated_timestamp')]) === tz.mitTs &&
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
        assert(sawTerminated && (sawActiveEos || tzAny(teacherDtfxById)), `${tf} expected terminated DTFX zones`);
        if (!requireContiguous && tf === '1m') {
            assert(sawGapReset, 'Gapped run expected GAP_RESET DTFX summary rows on 1m');
        }
    }
    } finally {
        sink.clearBuffers();
    }
}

function tzAny(map: Map<string, any>): boolean {
    return map.size > 0;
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
        await verifyTeacherChartArtifactParity(wave.slice(0, 1500), true, dt, false);
    });

    await runTest('F2. Gapped (2-bar gap @ 540) independent teacher-chart-artifact parity (1m/3m/5m)', async () => {
        const gapped = [...wave.slice(0, 540), ...wave.slice(542, 1500)];
        await verifyTeacherChartArtifactParity(gapped, false, dt, false);
    });

    await runTest('F3. Zero-copy subarray view & chronological/locationKey/holdoutWarmupMode/warmup pre-validation', async () => {
        try {
        const buf = toFloat64Buffer(wave);
        const view = viewCandleBufferByTimestampRange(buf, wave[0].time, wave[999].time, dt, true);
        assert(view.buffer === buf.buffer && view.byteLength === 1000 * 6 * 8, 'Split view must be zero-copy subarray');

        const badWarmup = new Float64Array([1, 2, 3]);
        for (const fn of [
            () => viewCandleBufferByTimestampRange(toFloat64Buffer([wave[0], wave[2], wave[1], wave[3]]), wave[0].time, wave[3].time, dt, false),
            () => exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time,
                discoverySink: new MemoryAuditSink({ omitLocationKey: true }), holdoutSink: new MemoryAuditSink()
            }),
            () => exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time,
                discoverySink: new MemoryAuditSink({ locationKey: '   ' }), holdoutSink: new MemoryAuditSink()
            }),
            () => exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time,
                discoverySink: new MemoryAuditSink({ locationKey: 'SAME' }), holdoutSink: new MemoryAuditSink({ locationKey: 'SAME' })
            }),
            () => exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, splitTimestampInclusive: wave[999].time,
                discoverySink: new MemoryAuditSink(), holdoutSink: new MemoryAuditSink(),
                holdoutWarmupMode: 'INVALID_MODE' as any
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
        } finally {
            MemoryAuditSink.clearAllBuffers();
        }
    });

    const coldStartDiscSink = new MemoryAuditSink();
    const coldStartHoldSink = new MemoryAuditSink();
    let coldStartSplitPromise: ReturnType<typeof exportV51SplitToSinks> | null = null;
    const getColdStartSplit = () => {
        if (!coldStartSplitPromise) {
            coldStartSplitPromise = exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(wave.slice(0, 1500)),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: wave[999].time,
            discoverySink: coldStartDiscSink,
            holdoutSink: coldStartHoldSink,
            holdoutWarmupMode: 'COLD_START', requireContiguous: true, requireFullAudit: true, buildTimestamp: 1_700_000_000_000
            });
        }
        return coldStartSplitPromise;
    };

    await runTest('F4. Discovery/Holdout complete ID isolation (observations, lifecycle, zones, summary, candidates & events)', async () => {
        const split = await getColdStartSplit();

        const assertDisjointNamedCol = (csvA: string, csvB: string, colName: string) => {
            const rA = parseCsvDocumentCRLF(csvA), rB = parseCsvDocumentCRLF(csvB);
            const iA = requiredColumn(rA[0], colName), iB = requiredColumn(rB[0], colName);
            const sA = new Set(rA.slice(1).map(r => r[iA]));
            for (const r of rB.slice(1)) assert(!sA.has(r[iB]), `ID collision across splits (${colName}): ${r[iB]}`);
        };

        const dCont = coldStartDiscSink.files.get(split.discovery.fileNames.continuousFileName)!;
        const hCont = coldStartHoldSink.files.get(split.holdout.fileNames.continuousFileName)!;
        assertDisjointNamedCol(dCont, hCont, 'observation_id');

        const dLife = coldStartDiscSink.files.get(split.discovery.fileNames.lifecycleFileName)!;
        const hLife = coldStartHoldSink.files.get(split.holdout.fileNames.lifecycleFileName)!;
        assertDisjointNamedCol(dLife, hLife, 'lifecycleId');
        assertDisjointNamedCol(dLife, hLife, 'zoneId');

        const dSum = coldStartDiscSink.files.get(split.discovery.fileNames.dtfxZoneSummaryFileName)!;
        const hSum = coldStartHoldSink.files.get(split.holdout.fileNames.dtfxZoneSummaryFileName)!;
        assertDisjointNamedCol(dSum, hSum, 'zoneId');

        const dEv = coldStartDiscSink.files.get(split.discovery.fileNames.strategyEventsFileName)!;
        const hEv = coldStartHoldSink.files.get(split.holdout.fileNames.strategyEventsFileName)!;
        assertDisjointNamedCol(dEv, hEv, 'v5_event_id');
        assertDisjointNamedCol(dEv, hEv, 'v5_phl_retest_episode_id');
        assertDisjointNamedCol(dEv, hEv, 'v5_phl_zone_id');

        const dRep = coldStartDiscSink.files.get(split.discovery.fileNames.representationFileName)!;
        const hRep = coldStartHoldSink.files.get(split.holdout.fileNames.representationFileName)!;
        assertDisjointNamedCol(dRep, hRep, 'v5_event_id');
        assertDisjointNamedCol(dRep, hRep, 'v5_phl_retest_episode_id');
        assertDisjointNamedCol(dRep, hRep, 'v5_phl_zone_id');
    });

    await runTest('F5. Manifest consistency, paired warmup invariants, schema versions, row counts & ML1 compatibility', async () => {
        const split = await getColdStartSplit();
        assert(split.warmupContract === 'NONE' && split.warmupCandleCount === 0 &&
            split.holdout.manifest.v5PipelineSettings?.warmupCandleCount === 0 &&
            split.holdout.manifest.v5PipelineSettings?.warmupMode === 'NONE',
            'COLD_START must persist warmupCandleCount=0 and warmupMode=NONE');

        for (const [part, expCount, sink, expectedStartTs, expectedEndTs] of [
            [split.discovery, 1000, coldStartDiscSink, wave[0].time, wave[999].time],
            [split.holdout, 500, coldStartHoldSink, wave[1000].time, wave[1499].time]
        ] as const) {
            const man = part.manifest;
            const expectedCsvFiles = [
                part.fileNames.continuousFileName,
                part.fileNames.lifecycleFileName,
                part.fileNames.dtfxZoneSummaryFileName,
                part.fileNames.representationFileName,
                part.fileNames.strategyEventsFileName
            ];
            const actualCountKeys = Object.keys(man.exportAccounting.actualFileRowCounts);
            assert(man.symbol === 'SOLUSDT' &&
                man.timeframe === '1m' &&
                man.startTimestamp === expectedStartTs &&
                man.endTimestamp === expectedEndTs &&
                man.buildConfig.sourceIntervalMs === dt &&
                man.buildConfig.dateRange.startTimestamp === expectedStartTs &&
                man.buildConfig.dateRange.endTimestamp === expectedEndTs &&
                actualCountKeys.length === 5 &&
                expectedCsvFiles.every(f => Object.prototype.hasOwnProperty.call(man.exportAccounting.actualFileRowCounts, f)) &&
                man.representationSchemaVersion === V5_1_REPRESENTATION_SCHEMA_VERSION &&
                man.modelInputSchemaVersion === V5_1_MODEL_INPUT_SCHEMA_VERSION &&
                man.lifecycleSchemaVersion === V5_1_LIFECYCLE_SCHEMA_VERSION &&
                man.zoneSummarySchemaVersion === V5_1_ZONE_SUMMARY_SCHEMA_VERSION &&
                man.teacherVersion === V5_2_TEACHER_VERSION &&
                part.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED' &&
                man.exportAccounting.actualFileRowCounts[part.fileNames.continuousFileName] === expCount,
                'Manifest version/config/dateRange/count/audit mismatch');
            validateV51ManifestCompatibility(man, part.dtfxZoneSummaryCount);
            for (const fName of Object.values(part.fileNames).filter(n => n.endsWith('.csv'))) {
                const rows = parseCsvDocumentCRLF(sink.files.get(fName)!);
                assert(man.exportAccounting.actualFileRowCounts[fName] === rows.length - 1, `Actual CSV count mismatch on ${fName}`);
                if (fName === part.fileNames.continuousFileName) {
                    const tsIdx = requiredColumn(rows[0], 'source_timestamp');
                    assert(Number(rows[1][tsIdx]) === man.buildConfig.dateRange.startTimestamp &&
                        Number(rows[rows.length - 1][tsIdx]) === man.buildConfig.dateRange.endTimestamp,
                        'Manifest dateRange must match first/last source_timestamp in Continuous_Observations.csv');
                }
            }
            validateML1ExportRequest(createML1ZipExportRequest(man, 'MODEL_INPUTS'));
            validateML1ExportRequest(createML1ZipExportRequest(man, 'STRUCTURAL_TEACHER'));
            validateML1ExportRequest(createML1ZipExportRequest(man, 'FORWARD_OUTCOMES'));
        }

        // Enforce paired warmupCandleCount <-> warmupMode invariant on V5.1 manifests
        const warmupPatches: Array<(m: any) => void> = [
            m => { m.v5PipelineSettings.warmupCandleCount = 0; delete m.v5PipelineSettings.warmupMode; },
            m => { delete m.v5PipelineSettings.warmupCandleCount; m.v5PipelineSettings.warmupMode = 'NONE'; },
            m => { m.v5PipelineSettings.warmupCandleCount = 0; m.v5PipelineSettings.warmupMode = 'FEATURE_MTF_ONLY'; },
            m => { m.v5PipelineSettings.warmupCandleCount = 15; m.v5PipelineSettings.warmupMode = 'NONE'; },
            m => { m.v5PipelineSettings.warmupCandleCount = 15; m.v5PipelineSettings.warmupMode = 'INVALID_MODE'; },
            m => { m.v5PipelineSettings.warmupCandleCount = -1; m.v5PipelineSettings.warmupMode = 'NONE'; }
        ];
        for (const badPatch of warmupPatches) {
            const badV51 = JSON.parse(JSON.stringify(split.holdout.manifest));
            badPatch(badV51);
            let threwV51 = false;
            try { validateV51ManifestCompatibility(badV51, split.holdout.dtfxZoneSummaryCount); } catch { threwV51 = true; }
            assert(threwV51, 'validateV51ManifestCompatibility must reject unpaired or mismatched warmup settings');
        }
    });
    coldStartSplitPromise = null;
    coldStartDiscSink.clearBuffers();
    coldStartHoldSink.clearBuffers();

    await runTest('F6. 15m-aligned forward MTF warmup (idx 1101) & gapped Feature/MTF-warmed Holdout matches continuous reference (1e-12)', async () => {
        try {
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

        // 1102 - 1050 = 52 -> aligns FORWARD inside [52..1101] to 15m UTC boundary idx 60 -> 1042 warmup bars (<= 1050)
        const warmStartIdx = 1102 - split.warmupCandleCount;
        assert(split.warmupContract === 'FEATURE_MTF_ONLY' &&
            split.warmupCandleCount === 1042 &&
            split.warmupCandleCount <= 1050 &&
            warmStartIdx === 60 &&
            wave[warmStartIdx].time % 900_000 === 0 &&
            split.holdout.manifest.v5PipelineSettings?.warmupCandleCount === split.warmupCandleCount &&
            split.holdout.manifest.v5PipelineSettings?.warmupMode === 'FEATURE_MTF_ONLY',
            'Expected 15m forward-aligned FEATURE_MTF_ONLY warmup metadata (1042 <= 1050)');

        const refCfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const fullRefRun = new V5PipelineRunner(refCfg);
        const fullRefByTime = new Map<number, ReturnType<V5PipelineRunner['stepCandle']>>();
        for (let i = 0; i < wave.length; i++) {
            const step = fullRefRun.stepCandle(wave[i]);
            if (i >= 1102 && i <= 1116) fullRefByTime.set(wave[i].time, step);
        }
        fullRefRun.finalize();

        const winRefRun = new V5PipelineRunner(refCfg);
        const winRefByTime = new Map<number, ReturnType<V5PipelineRunner['stepCandle']>>();
        for (let i = warmStartIdx; i < wave.length; i++) {
            const step = winRefRun.stepCandle(wave[i]);
            if (i >= 1102 && i <= 1116) winRefByTime.set(wave[i].time, step);
        }
        winRefRun.finalize();

        const hCont = parseCsvDocumentCRLF(holdSink.files.get(split.holdout.fileNames.continuousFileName)!);
        const hHdr = hCont[0];
        const tsCol = requiredColumn(hHdr, 'source_timestamp');
        const atrCol = requiredColumn(hHdr, 'ATR_14');
        const sma200Col = requiredColumn(hHdr, 'SMA_200_Distance');
        const macdCol = requiredColumn(hHdr, 'MACD_Line_ATR');
        const c3Col = requiredColumn(hHdr, 'context3m');
        const c5Col = requiredColumn(hHdr, 'context5m');

        // Compare first 15 Holdout rows across full 15m boundary cycle
        for (let r = 1; r <= 15; r++) {
            const row = hCont[r];
            const ts = Number(row[tsCol]);
            const fullRef = fullRefByTime.get(ts)!;
            const winRef = winRefByTime.get(ts)!;
            assert(Math.abs(Number(row[atrCol]) - fullRef.observation.features['ATR_14']) <= 1e-12 &&
                Math.abs(Number(row[sma200Col]) - fullRef.observation.features['SMA_200_Distance']) <= 1e-12 &&
                Math.abs(Number(row[macdCol]) - fullRef.observation.features['MACD_Line_ATR']) <= 1e-12,
                `Holdout warmed Tier A mismatch vs full stream at row ${r}`);
            assert(row[c3Col] === JSON.stringify(winRef.context3m) && row[c5Col] === JSON.stringify(winRef.context5m),
                `Holdout warmed 3m/5m MTF mismatch vs aligned continuous stream at row ${r}`);
            const parsed3 = JSON.parse(row[c3Col]);
            const parsed5 = JSON.parse(row[c5Col]);
            assert(JSON.stringify(parsed3.lastCompletedCandle) === JSON.stringify(fullRef.context3m?.lastCompletedCandle) &&
                JSON.stringify(parsed5.lastCompletedCandle) === JSON.stringify(fullRef.context5m?.lastCompletedCandle),
                `Holdout warmed 3m/5m completed candle alignment mismatch vs full stream at row ${r}`);
        }

        // Explicit maxWarmupCandles: 0 with CAUSALLY_WARMED -> 0 warmup & warmupMode=NONE
        const zDisc = new MemoryAuditSink(), zHold = new MemoryAuditSink();
        const zSplit = await exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(wave),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: wave[1101].time,
            discoverySink: zDisc, holdoutSink: zHold,
            holdoutWarmupMode: 'CAUSALLY_WARMED', maxWarmupCandles: 0,
            requireContiguous: true, requireFullAudit: false, buildTimestamp: 1_700_000_000_000
        });
        assert(zSplit.warmupCandleCount === 0 && zSplit.warmupContract === 'NONE' &&
            zSplit.holdout.manifest.v5PipelineSettings?.warmupCandleCount === 0 &&
            zSplit.holdout.manifest.v5PipelineSettings?.warmupMode === 'NONE',
            'maxWarmupCandles=0 with CAUSALLY_WARMED must produce 0 warmup and warmupMode=NONE');

        // Explicit maxWarmupCandles: 5 mid-block with no 900_000ms boundary in [1097..1101] -> 0 warmup
        const midDisc = new MemoryAuditSink(), midHold = new MemoryAuditSink();
        const midSplit = await exportV51SplitToSinks({
            rawCandleBuffer: toFloat64Buffer(wave),
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            splitTimestampInclusive: wave[1101].time,
            discoverySink: midDisc, holdoutSink: midHold,
            holdoutWarmupMode: 'CAUSALLY_WARMED', maxWarmupCandles: 5,
            requireContiguous: true, requireFullAudit: false, buildTimestamp: 1_700_000_000_000
        });
        assert(midSplit.warmupCandleCount === 0 && midSplit.warmupContract === 'NONE' &&
            midSplit.holdout.manifest.v5PipelineSettings?.warmupCandleCount === 0 &&
            midSplit.holdout.manifest.v5PipelineSettings?.warmupMode === 'NONE',
            'maxWarmupCandles=5 with no 900_000ms boundary inside window must produce 0 warmup');

        // Gapped warmup window fixture (2-bar gap at bar 800 inside warmup window -> Holdout passes full audit)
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
        } finally {
            MemoryAuditSink.clearAllBuffers();
        }
    });

    await runTest('F7. Split cleanup, AggregateError rollback, onBeforeCommit failure, & suite/warmup isolation', async () => {
        try {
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

        // 7d. Async post-export validation failure via onBeforeCommit -> ALL 12 files (6 Discovery + 6 Holdout) deleted!
        const postDisc = new MemoryAuditSink();
        const postHold = new MemoryAuditSink();
        assert(postDisc.files.size === 0 && postHold.files.size === 0, 'Pre-export sinks must be empty');
        let postThrew = false;
        try {
            await exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                splitTimestampInclusive: wave[999].time, discoverySink: postDisc, holdoutSink: postHold,
                onBeforeCommit: async () => {
                    assert(postDisc.files.size === 6 && postHold.files.size === 6,
                        `Expected 6 discovery + 6 holdout files before commit, got ${postDisc.files.size}+${postHold.files.size}`);
                    throw new Error('Async post-export validation failed');
                }
            });
        } catch {
            postThrew = true;
        }
        assert(postThrew && postDisc.files.size === 0 && postHold.files.size === 0,
            'Async onBeforeCommit failure after both exports complete must delete all 12 files across both sinks');

        // 7e. Deletion failure during rollback throws AggregateError containing primary + all cleanup errors
        // and continues deleting all remaining Discovery files after the 1st deleteFile throws
        const delFailDisc = new MemoryAuditSink({ failDeleteFile: 'MLR1_SOLUSDT_1m_V5_Manifest.json' });
        const failHold2 = new MemoryAuditSink({
            failAfterFile: 'MLR1_SOLUSDT_1m_V5_StrategyEvents.csv',
            failDeleteFile: 'MLR1_SOLUSDT_1m_V5_Manifest.json'
        });
        let aggErr: unknown = null;
        try {
            await exportV51SplitToSinks({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                splitTimestampInclusive: wave[999].time, discoverySink: delFailDisc, holdoutSink: failHold2
            });
        } catch (err) {
            aggErr = err;
        }
        assert(aggErr instanceof AggregateError && aggErr.errors.length === 3,
            `Expected AggregateError with 3 errors (1 export + 2 delete failures), got ${aggErr instanceof AggregateError ? aggErr.errors.length : String(aggErr)}`);
        assert(delFailDisc.files.size === 1 && delFailDisc.files.has('MLR1_SOLUSDT_1m_V5_Manifest.json') && failHold2.files.size === 0,
            'Rollback must continue deleting all remaining 5 Discovery files after 1st deleteFile throws');

        // 7f. Runner exception isolation: failed warmupCandle or post-step warmupCandle leaves runner count/state intact,
        // and runSequentialVerificationSuites isolates suite exceptions
        const isoCfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const isoRunner = new V5PipelineRunner(isoCfg);
        isoRunner.warmupCandle(wave[0]);
        let badWarmThrew = false;
        try {
            isoRunner.warmupCandle({ ...wave[1], high: wave[1].low - 1 });
        } catch {
            badWarmThrew = true;
        }
        assert(badWarmThrew && isoRunner.getWarmupCandleCount() === 1 && isoRunner.getAcceptedCount() === 0,
            'Invalid warmupCandle must reject without incrementing warmup count');

        isoRunner.stepCandle(wave[1]);
        let lateWarmThrew = false;
        try {
            isoRunner.warmupCandle(wave[2]);
        } catch {
            lateWarmThrew = true;
        }
        assert(lateWarmThrew && isoRunner.getWarmupCandleCount() === 1 && isoRunner.getAcceptedCount() === 1,
            'warmupCandle after stepCandle must reject without corrupting state');
        isoRunner.stepCandle(wave[2]);
        const isoFin = isoRunner.finalize();
        assert(isoFin.candidateAccounting !== undefined && isoRunner.getAcceptedCount() === 2,
            'Runner must finalize cleanly after rejected warmup errors');

        let ranSecond = false;
        const seqRes = await runSequentialVerificationSuites([
            ['ThrowSuite', async () => { throw new Error('boom'); }],
            ['NextSuite', async () => { ranSecond = true; return true; }]
        ]);
        assert(seqRes.allPassed === false && seqRes.results.length === 2 &&
            !seqRes.results[0].passed && seqRes.results[1].passed && ranSecond,
            'runSequentialVerificationSuites must catch exceptions and continue running subsequent suites');
        } finally {
            MemoryAuditSink.clearAllBuffers();
        }
    });

    console.log(`\nStage D (V5.1 Integration & Split Export) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
