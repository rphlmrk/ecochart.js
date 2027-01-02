import {
    MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION,
    MLR1_V5_1_REPRESENTATION_SCHEMA_VERSION
} from '../indicators/mlr1/dataset/DatasetSchema';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import {
    createML1ZipExportRequest,
    validateML1ExportRequest,
    validateML1ExportRequestAgainstManifest
} from '../indicators/mlr1/integration/ML1IntegrationTypes';
import { buildV51ExportArtifacts, type V51ExportArtifacts } from '../data/AIExporter';
import { exportDynamicTeacherBrowserToFolderOrOpfs } from '../data/DynamicTeacherExporter';
import {
    exportV51ToFolderOrOpfs,
    type StreamingSink
} from '../data/StreamingDatasetExporter';
import { parseCsvDocumentCRLF, serializeCsvRecord } from '../indicators/mlr1/pipeline/CsvRecords';
import { V51ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import {
    assertUniqueColumns,
    buildV51StreamingDatasetManifest,
    buildV5ContinuousHeader,
    formatV51RepresentationRow,
    formatV5ContinuousRow,
    getV51FileNames,
    getV5Canonical1mFeatureKeys,
    MTFV5SerializerCache,
    serializeV51DtfxZoneSummaryCsv,
    serializeV51RepresentationCsv,
    serializeV51StrategyEventsCsv,
    serializeV51ZoneLifecycleCsv,
    V5_1_REPRESENTATION_COLUMNS,
    V5_1_STRATEGY_EVENT_COLUMNS
} from '../indicators/mlr1/pipeline/V5CsvSerializer';
import {
    assertV51RepresentationZeroTierCLeakage,
    buildV5ZoneId,
    buildV5ZoneLifecycleId,
    evaluateV5BodyMitigation,
    toV51LifecycleRecord,
    V51IncrementalLifecycleAccumulator,
    validateV51ManifestCompatibilityFromCsv,
    type V51CandidateOutcomeRow,
    type V51RepresentationRow,
    type V51ZoneLifecycleRecord,
    type V5DtfxZoneSummaryRecord,
    type V5ZoneLifecycleRecord
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import {
    createV51PipelineConfig,
    V5DtfxZoneLifecycleReducer,
    V5PipelineRunner,
    type V5PipelineConfig
} from '../indicators/mlr1/pipeline/V5PipelineEngine';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV51ExportFailed] ${msg}`);
}

class InMemoryV51TestSink implements StreamingSink {
    private static readonly activeSinks = new Set<InMemoryV51TestSink>();
    private readonly chunks = new Map<string, Uint8Array[]>();
    public readonly files = new Map<string, string>();
    public readonly chunkByteSizes = new Map<string, number[]>();
    public readonly lifecycleLog: string[] = [];
    public readonly openNow = new Set<string>();
    public readonly opened = new Set<string>();
    public readonly closed = new Set<string>();
    public readonly deleted = new Set<string>();
    public readAttempts = 0;
    private readonly decoder = new TextDecoder();
    private readonly failAfterChunks?: { fileName: string; afterCount: number };

    public readFile?: (fileName: string) => Promise<string>;
    public deleteFile?: (fileName: string) => Promise<void>;

    public constructor(opts?: { readable?: boolean; deletable?: boolean; failAfterChunks?: { fileName: string; afterCount: number } }) {
        InMemoryV51TestSink.activeSinks.add(this);
        this.failAfterChunks = opts?.failAfterChunks;
        if (opts?.readable ?? true) {
            this.readFile = async (fileName: string) => {
                this.readAttempts++;
                if (this.openNow.has(fileName) || !this.closed.has(fileName)) {
                    throw new Error(`Cannot read unclosed file '${fileName}'`);
                }

                const content = this.files.get(fileName);
                if (content === undefined) throw new Error(`File not found in sink: ${fileName}`);
                return content;
            };
        }
        if (opts?.deletable ?? true) {
            this.deleteFile = async (fileName: string) => {
                this.deleted.add(fileName);
                this.files.delete(fileName);
                this.chunks.delete(fileName);
            };
        }
    }

    public clearBuffers(): void {
        this.files.clear();
        this.chunkByteSizes.clear();
        this.chunks.clear();
        this.lifecycleLog.length = 0;
        this.openNow.clear();
        this.opened.clear();
        this.closed.clear();
        this.deleted.clear();
        InMemoryV51TestSink.activeSinks.delete(this);
    }

    public static clearAllBuffers(): void {
        for (const sink of InMemoryV51TestSink.activeSinks) sink.clearBuffers();
        InMemoryV51TestSink.activeSinks.clear();
    }

    public async openFile(fileName: string): Promise<void> {
        this.chunks.set(fileName, []);
        this.chunkByteSizes.set(fileName, []);
        this.openNow.add(fileName);
        this.opened.add(fileName);
        this.lifecycleLog.push(`OPEN:${fileName}`);
    }

    public async writeChunk(fileName: string, data: Uint8Array): Promise<void> {
        const sizes = this.chunkByteSizes.get(fileName)!;
        sizes.push(data.byteLength);
        if (this.failAfterChunks && fileName === this.failAfterChunks.fileName && sizes.length >= this.failAfterChunks.afterCount) {
            throw new Error(`Simulated sink write failure on '${fileName}' chunk ${sizes.length}`);
        }
        this.chunks.get(fileName)!.push(new Uint8Array(data));
    }

    public async closeFile(fileName: string): Promise<void> {
        this.openNow.delete(fileName);
        this.closed.add(fileName);
        this.lifecycleLog.push(`CLOSE:${fileName}`);
        const arr = this.chunks.get(fileName) ?? [];
        const total = arr.reduce((s, c) => s + c.length, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of arr) {
            merged.set(c, off);
            off += c.length;
        }
        this.files.set(fileName, this.decoder.decode(merged));
        this.chunks.delete(fileName);
    }
}

class MemoryOpfsDirectory {
    public readonly directories = new Map<string, MemoryOpfsDirectory>();
    public readonly files = new Map<string, { bytes: Uint8Array }>();

    public async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryOpfsDirectory> {
        const existing = this.directories.get(name);
        if (existing) return existing;
        if (!options?.create) throw new DOMException('Missing directory', 'NotFoundError');
        const created = new MemoryOpfsDirectory();
        this.directories.set(name, created);
        return created;
    }

    public async getFileHandle(name: string, options?: { create?: boolean }) {
        let file = this.files.get(name);
        if (!file && options?.create) {
            file = { bytes: new Uint8Array() };
            this.files.set(name, file);
        }
        if (!file) throw new DOMException('Missing file', 'NotFoundError');
        return {
            createWritable: async () => {
                const chunks: Uint8Array[] = [];
                return {
                    write: async (data: ArrayBuffer | Uint8Array) => {
                        chunks.push(data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0)));
                    },
                    close: async () => {
                        const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
                        const merged = new Uint8Array(length);
                        let offset = 0;
                        for (const chunk of chunks) {
                            merged.set(chunk, offset);
                            offset += chunk.length;
                        }
                        file!.bytes = merged;
                    },
                    abort: async () => { chunks.length = 0; }
                };
            },
            getFile: async () => {
                const bytes = file!.bytes;
                const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
                return new File([buffer], name);
            }
        };
    }

    public async removeEntry(name: string, _options?: { recursive?: boolean }): Promise<void> {
        if (this.directories.delete(name) || this.files.delete(name)) return;
        throw new DOMException('Missing entry', 'NotFoundError');
    }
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

function makeStrictCbcPostRetestCandles(count: number, startTime: number, dt: number): ML1Candle[] {
    const out: ML1Candle[] = [];
    let price = 150;
    for (let i = 0; i < count; i++) {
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

function toFloat64Buffer(candles: readonly ML1Candle[]): Float64Array {
    const buf = new Float64Array(candles.length * 6);
    for (let i = 0; i < candles.length; i++) {
        const c = candles[i];
        buf.set([c.time, c.open, c.high, c.low, c.close, c.volume], i * 6);
    }
    return buf;
}

async function sha256HexUtf8(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function buildCustomV51Artifacts(candles: readonly ML1Candle[], config: V5PipelineConfig) {
    const include3m5mMtf = config.mtfConfig !== null;
    const runner = new V5PipelineRunner(config);
    const mtfCache = new MTFV5SerializerCache();
    const featureKeys = getV5Canonical1mFeatureKeys();
    const contLines: string[] = [buildV5ContinuousHeader(featureKeys, include3m5mMtf)];
    const lifecycleRecords: V51ZoneLifecycleRecord[] = [];
    const lifeAccum = new V51IncrementalLifecycleAccumulator();
    const dtfxZoneSummaries: V5DtfxZoneSummaryRecord[] = [];
    const candidateRows: V51CandidateOutcomeRow[] = [];

    for (const c of candles) {
        const step = runner.stepCandle(c);
        contLines.push(formatV5ContinuousRow(step, featureKeys, mtfCache, include3m5mMtf));
        for (const le of (step.v51LifecycleEvents ?? [])) {
            lifeAccum.push(le);
            lifecycleRecords.push(le);
        }
        if (step.terminatedZoneSummaries.length > 0) {
            dtfxZoneSummaries.push(...step.terminatedZoneSummaries);
        }
        const rows = step.v51CompletedOutcomeRows ?? step.completedOutcomeRows;
        if (rows.length > 0) candidateRows.push(...rows);
    }
    const fin = runner.finalize();
    const trailing = fin.v51TrailingOutcomeRows ?? fin.trailingOutcomeRows;
    if (trailing.length > 0) candidateRows.push(...trailing);
    if (fin.trailingZoneSummaries.length > 0) dtfxZoneSummaries.push(...fin.trailingZoneSummaries);

    const continuousCsv = contLines.join('\r\n');
    const lifecycleCsv = serializeV51ZoneLifecycleCsv(lifecycleRecords);
    const dtfxZoneSummaryCsv = serializeV51DtfxZoneSummaryCsv(dtfxZoneSummaries);
    const representationCsv = serializeV51RepresentationCsv(candidateRows);
    const strategyEventsCsv = serializeV51StrategyEventsCsv(candidateRows);
    const fileNames = getV51FileNames(config.symbol, config.interval);

    const [cSha, lSha, sSha, rSha, eSha] = await Promise.all([
        sha256HexUtf8(continuousCsv),
        sha256HexUtf8(lifecycleCsv),
        sha256HexUtf8(dtfxZoneSummaryCsv),
        sha256HexUtf8(representationCsv),
        sha256HexUtf8(strategyEventsCsv)
    ]);
    const manifest = buildV51StreamingDatasetManifest({
        symbol: config.symbol,
        timeframe: config.interval,
        intervalMs: config.intervalMs,
        include3m5mMtf,
        requireContiguous: config.requireContiguous,
        startTimestamp: candles[0].time,
        endTimestamp: candles[candles.length - 1].time,
        stats: runner.getStats(),
        integrityPolicy: config.integrityPolicy,
        continuousRowCount: runner.getAcceptedCount(),
        lifecycleCount: lifecycleRecords.length,
        zoneLifecycleAccounting: lifeAccum.getSummary(),
        dtfxZoneSummaryCount: dtfxZoneSummaries.length,
        candidateRowCount: candidateRows.length,
        candidateAccounting: fin.candidateAccounting,
        dtfxReducerSummary: fin.dtfxV51Summary!,
        fileChecksums: {
            [fileNames.continuousFileName]: cSha,
            [fileNames.lifecycleFileName]: lSha,
            [fileNames.dtfxZoneSummaryFileName]: sSha,
            [fileNames.representationFileName]: rSha,
            [fileNames.strategyEventsFileName]: eSha
        },
        sourceTimestampBounds: config.sourceTimestampBounds,
        buildTimestamp: 1_700_000_000_000
    });
    validateV51ManifestCompatibilityFromCsv(manifest, dtfxZoneSummaryCsv);
    return {
        manifest,
        manifestJson: JSON.stringify(manifest, null, 2),
        fileNames,
        continuousCsv,
        lifecycleCsv,
        dtfxZoneSummaryCsv,
        representationCsv,
        strategyEventsCsv,
        lifecycleRecords,
        dtfxZoneSummaries
    };
}

function makeSyntheticDtfxCreated(params: {
    zoneId: string;
    bar: number;
    ts: number;
    phlLegId: string;
    side?: 'DEMAND' | 'SUPPLY';
}): V5ZoneLifecycleRecord {
    const side = params.side ?? 'DEMAND';
    return Object.freeze({
        lifecycleId: buildV5ZoneLifecycleId(params.zoneId, 'CREATED', params.bar),
        zoneId: params.zoneId,
        symbol: 'SOLUSDT',
        source: 'DTFX_STRICTCBC',
        zoneTimeframe: '1m',
        zoneSide: side,
        zoneDirection: side === 'DEMAND' ? 'bull' : 'bear',
        eventType: 'CREATED',
        eventDirection: side === 'DEMAND' ? 'bull' : 'bear',
        zoneActivity: 'ACTIVE',
        eventRole: 'ZONE_LIFECYCLE',
        outcomeEligible: false,
        retestCount: 0,
        retestEpisodeId: null,
        zoneTop: 105,
        zoneBot: 98,
        createdSourceTimestamp: params.ts,
        createdConfirmationTimestamp: params.ts,
        confirmationTimestamp: params.ts,
        createdBaseBarIndex: params.bar,
        confirmationBaseBarIndex: params.bar,
        createdNativeBarIndex: params.bar,
        confirmationNativeBarIndex: params.bar,
        zoneAgeBaseBars: 0,
        zoneAgeNativeBars: 0,
        touchDepthNormRaw: null,
        touchDepthNormClamped: null,
        closeDepthNormRaw: null,
        closeDepthNormClamped: null,
        atr14Valid: true,
        zoneWidthAtr: 3.5,
        supersededByZoneId: null,
        phlLegId: params.phlLegId
    });
}

function makeSampleV51RepRow(overrides?: Partial<V51RepresentationRow>): V51RepresentationRow {
    return {
        tierA_observation_id: 'OBS_SOLUSDT_1m_100',
        tierA_atr_14: 1.5,
        tierA_exhaustion_14: 0.2,
        tierA_exhaustion_14_valid: 1,
        tierA_exhaustion_20: 0.25,
        tierA_exhaustion_20_valid: 1,
        tierA_vcs_ratio_360: 1.1,
        tierA_vcs_zscore_360: 0.3,
        tierA_vcs_regime_360: 1,
        tierA_vcs_valid: 1,
        tierA_vam_center_dist_atr: 0.4,
        tierA_vam_slope_3_atr: 0.1,
        tierA_vam_efficiency: 0.6,
        tierA_vam_adx_14: 22,
        tierA_vam_di_spread_14: 4,
        tierA_vam_rsi_14: 55,
        tierA_vam_trend: 1,
        tierA_vam_valid: 1,
        tierA_sma_20_dist_atr: 0.5,
        tierA_sma_50_dist_atr: 0.8,
        tierA_sma_200_dist_atr: 1.2,
        tierA_sma_20_above_50: 1,
        tierA_sma_50_above_200: 1,
        tierA_sma_valid: 1,
        tierA_macd_line_atr: 0.2,
        tierA_macd_signal_atr: 0.15,
        tierA_macd_hist_atr: 0.05,
        tierA_macd_valid: 1,
        tierA_bb_width_20: 0.04,
        tierA_bb_pctb_20: 0.7,
        tierA_bb_valid: 1,
        tierA_context_3m_available: 1,
        tierA_context_3m_status: 'READY',
        tierA_context_5m_available: 1,
        tierA_context_5m_status: 'READY',
        v5_event_id: 'EV_SOLUSDT_1m_100',
        v5_phl_zone_id: 'Z_PHL_1',
        v5_phl_retest_episode_id: 'EP_PHL_1',
        v5_phl_timeframe: '1m',
        v5_phl_zone_side: 'PHL_BUY_ZONE',
        v5_phl_direction: 'bull',
        v5_phl_zone_top: 105,
        v5_phl_zone_bot: 98,
        v5_phl_zone_width_atr: 3.5,
        v5_phl_retest_count: 1,
        v5_phl_zone_age_base_bars: 5,
        v5_phl_zone_age_native_bars: 5,
        v5_touch_depth_norm_raw: 0.2,
        v5_touch_depth_norm_clamped: 0.2,
        v5_close_depth_norm_raw: 0.1,
        v5_close_depth_norm_clamped: 0.1,
        v5_entry_confirmation: 1,
        v5_entry_confirmation_score: 0.9,
        v5_confirmation_bar_index: 100,
        v5_confirmation_timestamp: 1700000060000,
        v5_active_demand_count: 1,
        v5_active_supply_count: 0,
        v5_historical_demand_break_count: 0,
        v5_historical_supply_break_count: 0,
        v5_historical_dtfx_leg_ended_count: 0,
        v5_best_overlap_phl_to_ds_ratio: 0,
        v5_best_overlap_ds_zone_id: 'NONE',
        v5_best_overlap_ds_timeframe: 'NONE',
        v5_best_overlap_ds_retest_count: 0,
        v5_aligned_active_ds_count: 1,
        v5_opposed_active_ds_count: 0,
        v5_aligned_active_ds_tf_mask: 1,
        v5_historical_mitigated_demand_count: 0,
        v5_historical_mitigated_supply_count: 0,
        ...overrides
    };
}

export async function runPhaseEV51ExportAcceptanceTests(): Promise<boolean> {
    console.log('\n======================================================');
    console.log('🧪 Starting Stage B Part 2 (V5.1 Export & Audit) Suite');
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
        } finally {
            InMemoryV51TestSink.clearAllBuffers();
        }
    };

    const t0 = Date.UTC(2026, 9, 15, 0, 0, 0);
    const dt = 60_000;
    const wave = makeWaveCandles(1500, t0, dt);
    const mitigationCandle = wave[43];
    const mitigationClose = 114.10001;
    wave[43] = {
        ...mitigationCandle,
        high: Math.max(mitigationCandle.high, mitigationCandle.open, mitigationClose),
        low: Math.min(mitigationCandle.low, mitigationCandle.open, mitigationClose),
        close: mitigationClose
    };
    let baselineArtifactPromise: Promise<V51ExportArtifacts> | null = null;
    const getBaselineArtifact = (): Promise<V51ExportArtifacts> => {
        if (!baselineArtifactPromise) {
            baselineArtifactPromise = buildV51ExportArtifacts({
                rawCandleBuffer: toFloat64Buffer(wave),
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                requireContiguous: true,
                buildTimestamp: 1_700_000_000_000
            });
        }
        return baselineArtifactPromise;
    };

    const subWave500 = wave.slice(0, 500);
    let smallArtifactPromise: Promise<V51ExportArtifacts> | null = null;
    const getSmallArtifact = (): Promise<V51ExportArtifacts> => {
        if (!smallArtifactPromise) {
            smallArtifactPromise = buildV51ExportArtifacts({
                rawCandleBuffer: toFloat64Buffer(subWave500),
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                requireContiguous: true,
                buildTimestamp: 1_700_000_000_000
            });
        }
        return smallArtifactPromise;
    };

    try {
    await runTest('1. drainTerminatedV51ZoneSummaries drains each terminated zone once and union === getV51ZoneSummaries()', async () => {
        const cfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const runner = new V5PipelineRunner(cfg);
        const drainedAll = [];
        const seenIds = new Set<string>();

        for (let i = 0; i < 900; i++) {
            const step = runner.stepCandle(wave[i]);
            for (const z of step.terminatedZoneSummaries) {
                assert(!seenIds.has(z.zoneId), `Duplicate drained zoneId '${z.zoneId}' during step`);
                seenIds.add(z.zoneId);
                drainedAll.push(z);
            }
            const emptyAgain = runner.getDtfxReducer().drainTerminatedV51ZoneSummaries();
            assert(emptyAgain.length === 0, 'Consecutive drain without new terminals must return empty');
        }

        const fin = runner.finalize();
        for (const z of fin.trailingZoneSummaries) {
            assert(!seenIds.has(z.zoneId), `Duplicate drained zoneId '${z.zoneId}' at finalize`);
            seenIds.add(z.zoneId);
            drainedAll.push(z);
        }
        assert(runner.getDtfxReducer().drainTerminatedV51ZoneSummaries().length === 0, 'Post-finalize drain must be empty');

        const full = [...(fin.dtfxZoneSummaries ?? [])].sort((a, b) => a.zoneId.localeCompare(b.zoneId));
        const drainedSorted = [...drainedAll].sort((a, b) => a.zoneId.localeCompare(b.zoneId));
        assert(drainedSorted.length > 0 && drainedSorted.length === full.length, 'Drained count must equal full summary count');
        assert(JSON.stringify(drainedSorted) === JSON.stringify(full), 'Sorted drained union must match getV51ZoneSummaries()');
    });

    await runTest('2. Mixed terminal reasons (BROKEN, MITIGATED, LEG_ENDED, GAP_RESET, EVICTED, END_OF_STREAM) reconcile exactly', async () => {
        // 2a: Standard gapped export produces BROKEN, MITIGATED, LEG_ENDED, GAP_RESET, END_OF_STREAM
        const gapped = [...wave.slice(0, 790), ...wave.slice(792, 1500)];
        const batchGapped = await buildV51ExportArtifacts({
            rawCandleBuffer: toFloat64Buffer(gapped),
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: false,
            buildTimestamp: 1_700_000_000_000
        });
        const red = batchGapped.manifest.v5OutcomeAndCensoringAccounting!.dtfxReducerSummary as any;
        const parsedSum = parseCsvDocumentCRLF(batchGapped.dtfxZoneSummaryCsv);
        const sumHdr = parsedSum[0];
        const reasonIdx = sumHdr.indexOf('termination_reason');
        const counts = new Map<string, number>();
        for (let r = 1; r < parsedSum.length; r++) {
            const k = parsedSum[r][reasonIdx];
            counts.set(k, (counts.get(k) ?? 0) + 1);
        }
        const sumTotal =
            red.zonesCompletedBrokenBeforeBoundary +
            red.zonesCompletedMitigated +
            red.zonesCensoredByLegEnded +
            red.zonesCensoredByGapReset +
            red.zonesCensoredByEviction +
            red.zonesCensoredByEndOfStream;
        assert(red.totalZonesCreated === sumTotal && sumTotal === parsedSum.length - 1, 'Reducer summary sum must match CSV row count');
        assert(red.zonesCompletedMitigated > 0 && (counts.get('MITIGATED') ?? 0) === red.zonesCompletedMitigated, 'Must have MITIGATED zones');
        assert((counts.get('BROKEN') ?? 0) === red.zonesCompletedBrokenBeforeBoundary, 'BROKEN count mismatch');
        assert((counts.get('LEG_ENDED') ?? 0) === red.zonesCensoredByLegEnded, 'LEG_ENDED count mismatch');
        assert((counts.get('GAP_RESET') ?? 0) === red.zonesCensoredByGapReset && red.zonesCensoredByGapReset > 0, 'Must have GAP_RESET zones');
        assert((counts.get('END_OF_STREAM') ?? 0) === red.zonesCensoredByEndOfStream, 'END_OF_STREAM count mismatch');

        // 2b: Force EVICTED via tight maxActiveZones = 1 in a direct V5PipelineRunner run
        const baseCfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const tightDtfxConfigs = baseCfg.dtfxConfigs.map(c => Object.freeze({ ...c, maxActiveZones: 1 }));
        const tightCfg = Object.freeze({ ...baseCfg, dtfxConfigs: Object.freeze(tightDtfxConfigs) });
        const tightRunner = new V5PipelineRunner(tightCfg);
        for (const c of gapped) tightRunner.stepCandle(c);
        const tightFin = tightRunner.finalize();
        const tightSum = tightFin.dtfxV51Summary!;
        assert(tightSum.zonesCensoredByEviction > 0, 'Tight maxActiveZones=1 must produce EVICTED zones');
        assert(
            tightSum.totalZonesCreated ===
            tightSum.zonesCompletedBrokenBeforeBoundary +
            tightSum.zonesCompletedMitigated +
            tightSum.zonesCensoredByLegEnded +
            tightSum.zonesCensoredByGapReset +
            tightSum.zonesCensoredByEviction +
            tightSum.zonesCensoredByEndOfStream,
            'All 6 terminal buckets must sum to totalZonesCreated when EVICTED occurs'
        );
    });

    await runTest('3. Atomic reducer applyEvents rollback on bad event preserves prior state and summary counts', async () => {
        const reducer = new V5DtfxZoneLifecycleReducer();
        const z1 = buildV5ZoneId({ symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '1m', side: 'DEMAND', createdSourceTimestamp: t0 + 10 * dt, createdConfirmationTimestamp: t0 + 10 * dt });
        const z2 = buildV5ZoneId({ symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '1m', side: 'SUPPLY', createdSourceTimestamp: t0 + 12 * dt, createdConfirmationTimestamp: t0 + 12 * dt });
        const ev1 = makeSyntheticDtfxCreated({ zoneId: z1, bar: 10, ts: t0 + 10 * dt, phlLegId: 'LEG_1' });
        reducer.applyEvents([ev1], { '1m': 'LEG_1', '3m': null, '5m': null });
        const snapSummaryBefore = reducer.getV51Summary();

        const validEv2 = makeSyntheticDtfxCreated({ zoneId: z2, bar: 12, ts: t0 + 12 * dt, phlLegId: 'LEG_1', side: 'SUPPLY' });
        const badCrossLeg = makeSyntheticDtfxCreated({ zoneId: 'BAD_Z', bar: 12, ts: t0 + 12 * dt, phlLegId: 'LEG_WRONG' });

        let threw = false;
        try {
            reducer.applyEvents([validEv2, badCrossLeg], { '1m': 'LEG_1', '3m': null, '5m': null });
        } catch {
            threw = true;
        }
        assert(threw, 'Expected atomic applyEvents failure on cross-leg CREATED');
        const snapSummaryAfter = reducer.getV51Summary();
        assert(JSON.stringify(snapSummaryAfter) === JSON.stringify(snapSummaryBefore), 'Summary must remain untouched after rollback');
        assert(reducer.getAllRecords().length === 1 && reducer.getAllRecords()[0].zoneId === z1, 'Partial z2 must not be committed');

        // Confirm valid z2 still succeeds afterwards
        reducer.applyEvents([validEv2], { '1m': 'LEG_1', '3m': null, '5m': null });
        assert(reducer.getV51Summary().totalZonesCreated === 2, 'Subsequent clean applyEvents must succeed');
    });

    await runTest('4. V51IncrementalLifecycleAccumulator transactional push rollback preserves counts and state', async () => {
        const accum = new V51IncrementalLifecycleAccumulator();
        const z1 = buildV5ZoneId({ symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '1m', side: 'DEMAND', createdSourceTimestamp: t0 + 5 * dt, createdConfirmationTimestamp: t0 + 5 * dt });
        const created1 = toV51LifecycleRecord(makeSyntheticDtfxCreated({ zoneId: z1, bar: 5, ts: t0 + 5 * dt, phlLegId: 'LEG_1' }));
        accum.push(created1);

        const broken1 = toV51LifecycleRecord({
            ...created1,
            lifecycleId: buildV5ZoneLifecycleId(z1, 'BROKEN', 7),
            eventType: 'BROKEN',
            eventDirection: 'bear',
            zoneActivity: 'BROKEN',
            confirmationBaseBarIndex: 7,
            confirmationNativeBarIndex: 7,
            confirmationTimestamp: t0 + 7 * dt,
            zoneAgeBaseBars: 2,
            zoneAgeNativeBars: 2
        });
        accum.push(broken1);
        assert(accum.getCount() === 2 && accum.getSummary().dtfxBrokenCount === 1, 'Expected 2 events with 1 BROKEN');

        const snapshotSummary = JSON.stringify(accum.getSummary());
        const snapshotCount = accum.getCount();

        // Post-terminal push must throw & roll back cleanly
        let postTermThrew = false;
        try {
            accum.push(toV51LifecycleRecord({
                ...created1,
                lifecycleId: buildV5ZoneLifecycleId(z1, 'RETESTED', 8, 1),
                eventType: 'RETESTED',
                zoneActivity: 'ACTIVE',
                retestCount: 1,
                retestEpisodeId: 'EP_1',
                confirmationBaseBarIndex: 8,
                confirmationNativeBarIndex: 8,
                confirmationTimestamp: t0 + 8 * dt,
                zoneAgeBaseBars: 3,
                zoneAgeNativeBars: 3,
                touchDepthNormRaw: 0.2,
                touchDepthNormClamped: 0.2,
                closeDepthNormRaw: 0.1,
                closeDepthNormClamped: 0.1
            }));
        } catch {
            postTermThrew = true;
        }
        assert(postTermThrew && accum.getCount() === snapshotCount && JSON.stringify(accum.getSummary()) === snapshotSummary,
            'Post-terminal rejection must not mutate accumulator');

        // Duplicate CREATED must throw & roll back
        let dupCreatedThrew = false;
        try { accum.push(created1); } catch { dupCreatedThrew = true; }
        assert(dupCreatedThrew && accum.getCount() === snapshotCount, 'Duplicate CREATED must not mutate accumulator');

        // Duplicate retestEpisodeId across different zones must throw & roll back cleanly
        const z2 = buildV5ZoneId({ symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '1m', side: 'DEMAND', createdSourceTimestamp: t0 + 10 * dt, createdConfirmationTimestamp: t0 + 10 * dt });
        const created2 = toV51LifecycleRecord(makeSyntheticDtfxCreated({ zoneId: z2, bar: 10, ts: t0 + 10 * dt, phlLegId: 'LEG_1' }));
        accum.push(created2);

        const z3 = buildV5ZoneId({ symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '1m', side: 'SUPPLY', createdSourceTimestamp: t0 + 10 * dt, createdConfirmationTimestamp: t0 + 10 * dt });
        const created3 = toV51LifecycleRecord(makeSyntheticDtfxCreated({ zoneId: z3, bar: 10, ts: t0 + 10 * dt, phlLegId: 'LEG_1', side: 'SUPPLY' }));
        accum.push(created3);

        const retestZ2 = toV51LifecycleRecord({
            ...created2,
            lifecycleId: buildV5ZoneLifecycleId(z2, 'RETESTED', 11, 1),
            eventType: 'RETESTED',
            zoneActivity: 'ACTIVE',
            retestCount: 1,
            retestEpisodeId: 'EP_SHARED_DUP',
            confirmationBaseBarIndex: 11,
            confirmationNativeBarIndex: 11,
            confirmationTimestamp: t0 + 11 * dt,
            zoneAgeBaseBars: 1,
            zoneAgeNativeBars: 1,
            touchDepthNormRaw: 0.25,
            touchDepthNormClamped: 0.25,
            closeDepthNormRaw: 0.1,
            closeDepthNormClamped: 0.1
        });
        accum.push(retestZ2);

        const beforeDupEpSummary = JSON.stringify(accum.getSummary());
        const beforeDupEpCount = accum.getCount();
        let dupEpThrew = false;
        try {
            accum.push(toV51LifecycleRecord({
                ...created3,
                lifecycleId: buildV5ZoneLifecycleId(z3, 'RETESTED', 11, 1),
                eventType: 'RETESTED',
                zoneActivity: 'ACTIVE',
                retestCount: 1,
                retestEpisodeId: 'EP_SHARED_DUP',
                confirmationBaseBarIndex: 11,
                confirmationNativeBarIndex: 11,
                confirmationTimestamp: t0 + 11 * dt,
                zoneAgeBaseBars: 1,
                zoneAgeNativeBars: 1,
                touchDepthNormRaw: 0.2,
                touchDepthNormClamped: 0.2,
                closeDepthNormRaw: 0.1,
                closeDepthNormClamped: 0.1
            }));
        } catch {
            dupEpThrew = true;
        }
        assert(
            dupEpThrew &&
            accum.getCount() === beforeDupEpCount &&
            JSON.stringify(accum.getSummary()) === beforeDupEpSummary,
            'Duplicate retestEpisodeId must throw and roll back accumulator state'
        );

        // Whitespace-only retestEpisodeId on RETESTED must throw & roll back cleanly
        let blankEpThrew = false;
        try {
            accum.push(toV51LifecycleRecord({
                ...created3,
                lifecycleId: buildV5ZoneLifecycleId(z3, 'RETESTED', 11, 1),
                eventType: 'RETESTED',
                zoneActivity: 'ACTIVE',
                retestCount: 1,
                retestEpisodeId: '   ',
                confirmationBaseBarIndex: 11,
                confirmationNativeBarIndex: 11,
                confirmationTimestamp: t0 + 11 * dt,
                zoneAgeBaseBars: 1,
                zoneAgeNativeBars: 1,
                touchDepthNormRaw: 0.2,
                touchDepthNormClamped: 0.2,
                closeDepthNormRaw: 0.1,
                closeDepthNormClamped: 0.1
            }));
        } catch {
            blankEpThrew = true;
        }
        assert(
            blankEpThrew &&
            accum.getCount() === beforeDupEpCount &&
            JSON.stringify(accum.getSummary()) === beforeDupEpSummary,
            'Whitespace-only retestEpisodeId must throw and roll back accumulator state'
        );

        // Bar & timestamp regression on active zone z2 must throw & roll back
        let regThrew = false;
        try {
            accum.push(toV51LifecycleRecord({
                ...created2,
                lifecycleId: buildV5ZoneLifecycleId(z2, 'BROKEN', 12),
                eventType: 'BROKEN',
                eventDirection: 'bear',
                zoneActivity: 'BROKEN',
                confirmationBaseBarIndex: 12,
                confirmationNativeBarIndex: 12,
                confirmationTimestamp: t0 + 9 * dt, // timestamp regression!
                zoneAgeBaseBars: 2,
                zoneAgeNativeBars: 2
            }));
        } catch {
            regThrew = true;
        }
        assert(regThrew && accum.getCount() === beforeDupEpCount && accum.getSummary().dtfxBrokenCount === 1,
            'Timestamp regression error must roll back cleanly');

        // Valid terminal on z2 still works cleanly afterward
        accum.push(toV51LifecycleRecord({
            ...created2,
            lifecycleId: buildV5ZoneLifecycleId(z2, 'BROKEN', 12),
            eventType: 'BROKEN',
            eventDirection: 'bear',
            zoneActivity: 'BROKEN',
            confirmationBaseBarIndex: 12,
            confirmationNativeBarIndex: 12,
            confirmationTimestamp: t0 + 12 * dt,
            zoneAgeBaseBars: 2,
            zoneAgeNativeBars: 2
        }));
        assert(accum.getCount() === beforeDupEpCount + 1 && accum.getSummary().dtfxBrokenCount === 2, 'Accumulator must continue cleanly after rejected pushes');
    });

    await runTest('5. EOS idempotency (finalizeEndOfStream twice) and double-finalize / post-finalize guards', async () => {
        const reducer = new V5DtfxZoneLifecycleReducer();
        const z1 = buildV5ZoneId({ symbol: 'SOLUSDT', source: 'DTFX_STRICTCBC', timeframe: '1m', side: 'DEMAND', createdSourceTimestamp: t0 + 2 * dt, createdConfirmationTimestamp: t0 + 2 * dt });
        reducer.applyEvents([makeSyntheticDtfxCreated({ zoneId: z1, bar: 2, ts: t0 + 2 * dt, phlLegId: 'LEG_1' })], { '1m': 'LEG_1', '3m': null, '5m': null });
        reducer.finalizeEndOfStream(10, t0 + 10 * dt);
        const firstDrain = reducer.drainTerminatedV51ZoneSummaries();
        reducer.finalizeEndOfStream(10, t0 + 10 * dt);
        const secondDrain = reducer.drainTerminatedV51ZoneSummaries();
        assert(firstDrain.length === 1 && secondDrain.length === 0, 'Calling finalizeEndOfStream twice must not duplicate EOS summaries');

        let postEosReducerThrew = false;
        try {
            reducer.applyEvents([], { '1m': 'LEG_1', '3m': null, '5m': null });
        } catch {
            postEosReducerThrew = true;
        }
        assert(postEosReducerThrew, 'Reducer applyEvents must throw after EOS');

        const cfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt });
        const runner = new V5PipelineRunner(cfg);
        runner.stepCandle(wave[0]);
        runner.finalize();
        let stepAfterFinThrew = false;
        try {
            runner.stepCandle(wave[1]);
        } catch {
            stepAfterFinThrew = true;
        }
        assert(stepAfterFinThrew, 'V5PipelineRunner.stepCandle after finalize() must throw');

        let secondFinalizeThrew = false;
        try {
            runner.finalize();
        } catch {
            secondFinalizeThrew = true;
        }
        assert(secondFinalizeThrew, 'V5PipelineRunner.finalize() called twice must throw');

        // Force an error inside finalize() -> finalizationStarted must remain true and block subsequent finalize()/stepCandle() calls
        const failRunner = new V5PipelineRunner(cfg);
        failRunner.stepCandle(wave[0]);
        (failRunner.getDtfxReducer() as any).finalizeEndOfStream = () => {
            throw new Error('Simulated failure inside finalize()');
        };
        let midFinThrew = false;
        try {
            failRunner.finalize();
        } catch {
            midFinThrew = true;
        }
        assert(midFinThrew, 'Simulated error inside finalize() must propagate');

        let secondFinAfterThrow = false;
        try {
            failRunner.finalize();
        } catch {
            secondFinAfterThrow = true;
        }
        assert(secondFinAfterThrow, 'Calling finalize() a second time after a failed finalize() must be permanently blocked');

        let stepAfterFailedFinThrew = false;
        try {
            failRunner.stepCandle(wave[1]);
        } catch {
            stepAfterFailedFinThrew = true;
        }
        assert(stepAfterFailedFinThrew, 'Calling stepCandle() after a failed finalize() must also be permanently blocked');
    });

    await runTest('6. Candidate mitigation causality, pending candidate cleanup & zero future leakage', async () => {
        const cfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const runner = new V5PipelineRunner(cfg);
        const stepMitDemandByBar = new Map<number, number>();
        const stepMitSupplyByBar = new Map<number, number>();
        const allRows = [];

        for (let i = 0; i < wave.length; i++) {
            const step = runner.stepCandle(wave[i]);
            const counts = runner.getHistoricalMitigatedCounts();
            stepMitDemandByBar.set(i, counts.demand);
            stepMitSupplyByBar.set(i, counts.supply);
            allRows.push(...(step.v51CompletedOutcomeRows ?? []));
        }
        const fin = runner.finalize();
        allRows.push(...(fin.v51TrailingOutcomeRows ?? []));

        assert(runner.getPendingCandidateCount() === 0, 'Pending candidate queue must drain to 0 at finalize()');
        assert(allRows.length > 0 && fin.candidateAccounting.excludedUnwarmedAtr >= 0, 'Must emit eligible candidate rows');
        for (const r of allRows) {
            const expectedD = stepMitDemandByBar.get(r.v5_confirmation_bar_index);
            const expectedS = stepMitSupplyByBar.get(r.v5_confirmation_bar_index);
            assert(
                r.v5_historical_mitigated_demand_count === expectedD &&
                r.v5_historical_mitigated_supply_count === expectedS,
                `Candidate ${r.v5_event_id} mitigated counts (${r.v5_historical_mitigated_demand_count}/${r.v5_historical_mitigated_supply_count}) !== causal bar counts (${expectedD}/${expectedS})`
            );
        }
        // Check that later candidates see strictly >= earlier candidates and bounded by EOS total
        const totalD = stepMitDemandByBar.get(wave.length - 1)!;
        const totalS = stepMitSupplyByBar.get(wave.length - 1)!;
        const sortedByBar = [...allRows].sort((a, b) => a.v5_confirmation_bar_index - b.v5_confirmation_bar_index);
        assert(
            sortedByBar[0].v5_historical_mitigated_demand_count <= sortedByBar[sortedByBar.length - 1].v5_historical_mitigated_demand_count &&
            sortedByBar[sortedByBar.length - 1].v5_historical_mitigated_demand_count <= totalD &&
            sortedByBar[sortedByBar.length - 1].v5_historical_mitigated_supply_count <= totalS,
            'Causal mitigated counts must be monotonically bounded by EOS totals'
        );
    });

    await runTest('7. Serializer invariants: assertUniqueColumns, zero Tier C leakage & mitigation count validation', async () => {
        let dupThrew = false;
        try {
            assertUniqueColumns(['a', 'b', 'a'], 'testCols');
        } catch {
            dupThrew = true;
        }
        assert(dupThrew, 'assertUniqueColumns must reject duplicate column names');

        assertV51RepresentationZeroTierCLeakage(V5_1_REPRESENTATION_COLUMNS as readonly string[]);
        for (const c of V5_1_REPRESENTATION_COLUMNS) {
            assert(
                V5_1_STRATEGY_EVENT_COLUMNS.includes(c as keyof V51CandidateOutcomeRow),
                `Missing V5.1 representation column '${String(c)}' in strategy event columns`
            );
        }

        for (const badCounts of [
            { v5_historical_mitigated_demand_count: -1, v5_historical_mitigated_supply_count: 0 },
            { v5_historical_mitigated_demand_count: NaN, v5_historical_mitigated_supply_count: 0 },
            { v5_historical_mitigated_demand_count: 0, v5_historical_mitigated_supply_count: Infinity },
            { v5_historical_mitigated_demand_count: 1.5, v5_historical_mitigated_supply_count: 0 }
        ]) {
            let badThrew = false;
            try {
                formatV51RepresentationRow(makeSampleV51RepRow(badCounts));
            } catch {
                badThrew = true;
            }
            assert(badThrew, `Expected rejection on invalid mitigation count ${JSON.stringify(badCounts)}`);
        }
    });

    await runTest('8. Contiguous 1500-bar V5.1 Batch vs Streaming 6-file parity, mid-line chunks, Manifest LAST & full audit', async () => {
        const buf = toFloat64Buffer(wave);
        const batch = await getBaselineArtifact();

        // Default requireFullAudit=false never reads CSVs back
        const defaultSink = new InMemoryV51TestSink({ readable: true, deletable: true });
        const defaultRes = await exportV51ToFolderOrOpfs({
            rawCandleBuffer: buf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            sink: defaultSink,
            requireContiguous: true,
            buildTimestamp: 1_700_000_000_000
        });
        assert(defaultRes.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY' && defaultSink.readAttempts === 0,
            'Default V5.1 streaming must avoid read-back into memory');
        assert(defaultSink.files.size === 6, 'Default V5.1 streaming must write 6 files (5 CSVs + Manifest)');

        // Full audit parity run with custom chunk & yield settings
        const sink = new InMemoryV51TestSink({ readable: true, deletable: true });
        const streamRes = await exportV51ToFolderOrOpfs({
            rawCandleBuffer: buf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            sink,
            requireContiguous: true,
            chunkSizeBytes: 513,
            yieldIntervalCandles: 123,
            requireFullAudit: true,
            buildTimestamp: 1_700_000_000_000
        });
        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Expected FULL_ARTIFACT_AUDIT_PASSED');
        assert(sink.files.size === 6, 'Expected exactly 6 files (no ZIP)');

        const manOpenIdx = sink.lifecycleLog.indexOf(`OPEN:${streamRes.fileNames.manifestFileName}`);
        for (const csvName of [
            streamRes.fileNames.continuousFileName,
            streamRes.fileNames.lifecycleFileName,
            streamRes.fileNames.dtfxZoneSummaryFileName,
            streamRes.fileNames.representationFileName,
            streamRes.fileNames.strategyEventsFileName
        ]) {
            const closeIdx = sink.lifecycleLog.indexOf(`CLOSE:${csvName}`);
            assert(closeIdx >= 0 && manOpenIdx > closeIdx, `${csvName} must close BEFORE Manifest.json opens`);
        }

        const contSizes = sink.chunkByteSizes.get(batch.fileNames.continuousFileName)!;
        assert(contSizes.length > 5 && contSizes.every(s => s <= 513) && contSizes.slice(0, -1).every(s => s === 513),
            'Continuous chunks must obey exact 513-byte chunkSizeBytes limit');
        const contBytes = new TextEncoder().encode(batch.continuousCsv);
        const lineBoundaryOffsets = new Set<number>();
        for (let b = 0; b < contBytes.length - 1; b++) {
            if (contBytes[b] === 13 && contBytes[b + 1] === 10) {
                lineBoundaryOffsets.add(b);
                lineBoundaryOffsets.add(b + 1);
                lineBoundaryOffsets.add(b + 2);
            }
        }
        let sawMidRow = false;
        let cum = 0;
        for (let c = 0; c < contSizes.length - 1; c++) {
            cum += contSizes[c];
            if (!lineBoundaryOffsets.has(cum)) {
                sawMidRow = true;
                break;
            }
        }
        assert(sawMidRow, 'Expected mid-row chunk split in continuous CSV');

        assert(sink.files.get(batch.fileNames.continuousFileName) === batch.continuousCsv, 'Continuous CSV parity mismatch');
        assert(sink.files.get(batch.fileNames.lifecycleFileName) === batch.lifecycleCsv, 'Lifecycle CSV parity mismatch');
        assert(sink.files.get(batch.fileNames.dtfxZoneSummaryFileName) === batch.dtfxZoneSummaryCsv, 'DtfxZoneSummary CSV parity mismatch');
        assert(sink.files.get(batch.fileNames.representationFileName) === batch.representationCsv, 'Representation CSV parity mismatch');
        assert(sink.files.get(batch.fileNames.strategyEventsFileName) === batch.strategyEventsCsv, 'StrategyEvents CSV parity mismatch');
        assert(sink.files.get(batch.fileNames.manifestFileName) === batch.manifestJson, 'Manifest JSON parity mismatch');
        assert(JSON.stringify(streamRes.fileChecksums) === JSON.stringify(batch.fileChecksums), 'SHA-256 parity mismatch');

    });

    await runTest('9. Gapped (requireContiguous=false) V5.1 Batch vs Streaming parity & GAP_RESET preservation', async () => {
        const gapped = [...wave.slice(0, 790), ...wave.slice(792, 1500)];
        const buf = toFloat64Buffer(gapped);
        const batch = await buildV51ExportArtifacts({
            rawCandleBuffer: buf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: false,
            buildTimestamp: 1_700_000_000_000
        });
        assert(batch.manifest.missingDataStats.missingIntervalCount === 2 &&
            (batch.manifest.v5OutcomeAndCensoringAccounting!.dtfxReducerSummary as any).zonesCensoredByGapReset > 0 &&
            batch.auditResult.passed, 'Gapped V5.1 batch must record gaps & GAP_RESET zones');

        const sink = new InMemoryV51TestSink({ readable: true, deletable: true });
        const streamRes = await exportV51ToFolderOrOpfs({
            rawCandleBuffer: buf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            sink,
            requireContiguous: false,
            chunkSizeBytes: 1024,
            yieldIntervalCandles: 150,
            requireFullAudit: true,
            buildTimestamp: 1_700_000_000_000
        });
        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Gapped V5.1 stream audit must pass');
        assert(sink.files.get(batch.fileNames.dtfxZoneSummaryFileName) === batch.dtfxZoneSummaryCsv, 'Gapped DtfxZoneSummary mismatch');
        assert(sink.files.get(batch.fileNames.lifecycleFileName) === batch.lifecycleCsv, 'Gapped Lifecycle mismatch');
        assert(sink.files.get(batch.fileNames.manifestFileName) === batch.manifestJson, 'Gapped Manifest mismatch');
        assert(JSON.stringify(streamRes.fileChecksums) === JSON.stringify(batch.fileChecksums), 'Gapped SHA-256 mismatch');

    });

    // Release full 1500-bar baseline artifact immediately after parity Tests 8 & 9
    baselineArtifactPromise = null;

    await runTest('10. V51ArtifactAuditor rejects wick-only & delayed MITIGATED tampering even with recomputed SHA-256s', async () => {
        const batch = await getSmallArtifact();
        const sumRows = parseCsvDocumentCRLF(batch.dtfxZoneSummaryCsv);
        const sHdr = sumRows[0];
        const colIdx = (name: string) => sHdr.indexOf(name);
        const lifeRows = parseCsvDocumentCRLF(batch.lifecycleCsv);
        const lHdr = lifeRows[0];
        const lCol = (name: string) => lHdr.indexOf(name);

        // 10a: Wick-only or non-mitigated bar forged as MITIGATED (isolated scope for GC)
        await (async () => {
            let targetRowIdx = -1;
            for (let r = 1; r < sumRows.length; r++) {
                const reason = sumRows[r][colIdx('termination_reason')];
                const crBar = Number(sumRows[r][colIdx('createdBaseBarIndex')]);
                const termBar = Number(sumRows[r][colIdx('terminalBaseBarIndex')]);
                if ((reason === 'LEG_ENDED' || reason === 'END_OF_STREAM') && termBar > crBar) {
                    targetRowIdx = r;
                    break;
                }
            }
            assert(targetRowIdx >= 1, 'Expected an unmitigated zone spanning at least 1 surviving bar');
            const zId = sumRows[targetRowIdx][colIdx('zoneId')];
            const termReasonOrig = sumRows[targetRowIdx][colIdx('termination_reason')];

            const mutatedSumRows = sumRows.map((row, idx) => idx === targetRowIdx ? [...row] : row);
            const targetSumRow = mutatedSumRows[targetRowIdx];
            const termBar = Number(targetSumRow[colIdx('terminalBaseBarIndex')]);
            const termTs = Number(targetSumRow[colIdx('terminalTimestamp')]);
            const fib05 = Number(targetSumRow[colIdx('fib05')]);
            targetSumRow[colIdx('mitigation_status')] = 'MITIGATED';
            targetSumRow[colIdx('is_mitigated')] = 'true';
            targetSumRow[colIdx('mitigated_base_bar_index')] = String(termBar);
            targetSumRow[colIdx('mitigated_timestamp')] = String(termTs);
            targetSumRow[colIdx('termination_reason')] = 'MITIGATED';
            targetSumRow[colIdx('mitigation_depth_raw')] = '0.5';
            const tamperedSummaryCsv = mutatedSumRows.map(r => serializeCsvRecord(r)).join('\r\n');

            const mutatedLifeRows = lifeRows.map(r => [...r]);
            if (termReasonOrig === 'LEG_ENDED') {
                const leIdx = mutatedLifeRows.findIndex((r, idx) => idx > 0 && r[lCol('zoneId')] === zId && r[lCol('eventType')] === 'LEG_ENDED');
                assert(leIdx > 0, 'Expected LEG_ENDED lifecycle row for target zone');
                const lr = mutatedLifeRows[leIdx];
                lr[lCol('lifecycleId')] = lr[lCol('lifecycleId')].replace(':LEG_ENDED:', ':MITIGATED:');
                lr[lCol('eventType')] = 'MITIGATED';
                lr[lCol('eventDirection')] = '';
                lr[lCol('zoneActivity')] = 'MITIGATED';
                lr[lCol('mitigationStatus')] = 'MITIGATED';
                lr[lCol('isMitigated')] = 'true';
                lr[lCol('mitigatedBaseBarIndex')] = String(termBar);
                lr[lCol('mitigatedTimestamp')] = String(termTs);
                lr[lCol('mitigationDepthRaw')] = '0.5';
                lr[lCol('bodyMitigationPrice')] = String(fib05);
            } else {
                const crIdx = mutatedLifeRows.findIndex((r, idx) => idx > 0 && r[lCol('zoneId')] === zId && r[lCol('eventType')] === 'CREATED');
                assert(crIdx > 0, 'Expected CREATED row');
                const template = [...mutatedLifeRows[crIdx]];
                const crBar = Number(template[lCol('createdBaseBarIndex')]);
                const tfStr = template[lCol('zoneTimeframe')];
                const tfBars = tfStr === '1m' ? 1 : tfStr === '3m' ? 3 : 5;
                template[lCol('lifecycleId')] = buildV5ZoneLifecycleId(zId, 'MITIGATED', termBar);
                template[lCol('eventType')] = 'MITIGATED';
                template[lCol('eventDirection')] = '';
                template[lCol('zoneActivity')] = 'MITIGATED';
                template[lCol('confirmationBaseBarIndex')] = String(termBar);
                template[lCol('confirmationTimestamp')] = String(termTs);
                template[lCol('confirmationNativeBarIndex')] = String(Math.floor(termBar / tfBars));
                template[lCol('zoneAgeBaseBars')] = String(termBar - crBar);
                template[lCol('zoneAgeNativeBars')] = String(Math.floor(termBar / tfBars) - Number(template[lCol('createdNativeBarIndex')]));
                template[lCol('mitigationStatus')] = 'MITIGATED';
                template[lCol('isMitigated')] = 'true';
                template[lCol('mitigatedBaseBarIndex')] = String(termBar);
                template[lCol('mitigatedTimestamp')] = String(termTs);
                template[lCol('mitigationDepthRaw')] = '0.5';
                template[lCol('bodyMitigationPrice')] = String(fib05);
                mutatedLifeRows.push(template);
            }
            const tamperedLifecycleCsv = mutatedLifeRows.map(r => serializeCsvRecord(r)).join('\r\n');

            const manObj = JSON.parse(batch.manifestJson) as any;
            manObj.zoneLifecycleAccounting.dtfxMitigatedCount += 1;
            manObj.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCompletedMitigated += 1;
            if (termReasonOrig === 'LEG_ENDED') {
                const tf = targetSumRow[colIdx('zoneTimeframe')];
                manObj.zoneLifecycleAccounting.dtfxLegEndedCount -= 1;
                manObj.zoneLifecycleAccounting.dtfxLegEndedByTimeframe[tf] -= 1;
                manObj.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCensoredByLegEnded -= 1;
            } else {
                manObj.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCensoredByEndOfStream -= 1;
                const totalLife = mutatedLifeRows.length - 1;
                manObj.exportAccounting.tierBConfirmedTeacherEventCount = totalLife;
                manObj.exportAccounting.actualFileRowCounts[batch.fileNames.lifecycleFileName] = totalLife;
            }
            manObj.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(tamperedLifecycleCsv);
            manObj.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(tamperedSummaryCsv);

            const auditRes = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manObj, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: tamperedLifecycleCsv,
                dtfxZoneSummaryCsv: tamperedSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!auditRes.passed, 'Auditor MUST reject forged MITIGATED event on non-body-mitigated candle even with valid checksums & manifest totals');
        })();

        // 10b: Delayed MITIGATED (isolated scope for GC)
        await (async () => {
            let delayedZoneId = '';
            let delayedBar = -1;
            let delayedEval: { bodyExtreme: number; bodyDepthRaw: number } | null = null;
            let delayedSumIdx = -1;
            for (let r = 1; r < sumRows.length; r++) {
                if (sumRows[r][colIdx('termination_reason')] !== 'MITIGATED') continue;
                const mBar = Number(sumRows[r][colIdx('mitigated_base_bar_index')]);
                const dir = sumRows[r][colIdx('zoneDirection')] as 'bull' | 'bear';
                const zTop = Number(sumRows[r][colIdx('zoneTop')]);
                const zBot = Number(sumRows[r][colIdx('zoneBot')]);
                const zFib = Number(sumRows[r][colIdx('fib05')]);
                for (let later = mBar + 1; later < subWave500.length; later++) {
                    const cLater = subWave500[later];
                    const brokeLater = dir === 'bull' ? cLater.close < zBot : cLater.close > zTop;
                    if (brokeLater) break;
                    const evalLater = evaluateV5BodyMitigation({
                        zoneDirection: dir,
                        zoneTop: zTop,
                        zoneBot: zBot,
                        fib05: zFib,
                        open: cLater.open,
                        close: cLater.close
                    });
                    if (evalLater.mitigated) {
                        delayedZoneId = sumRows[r][colIdx('zoneId')];
                        delayedBar = later;
                        delayedEval = { bodyExtreme: evalLater.bodyExtreme, bodyDepthRaw: evalLater.bodyDepthRaw };
                        delayedSumIdx = r;
                        break;
                    }
                }
                if (delayedBar >= 0) break;
            }
            assert(delayedBar >= 0 && delayedEval !== null && delayedSumIdx > 0,
                'Expected at least one MITIGATED zone with a subsequent valid non-breaking body-fib05 bar for delayed-mitigation check');

            const delayedSumRows = sumRows.map((row, idx) => idx === delayedSumIdx ? [...row] : row);
            const dsRow = delayedSumRows[delayedSumIdx];
            const delayedTs = subWave500[delayedBar].time;
            dsRow[colIdx('terminalBaseBarIndex')] = String(delayedBar);
            dsRow[colIdx('terminalTimestamp')] = String(delayedTs);
            dsRow[colIdx('mitigated_base_bar_index')] = String(delayedBar);
            dsRow[colIdx('mitigated_timestamp')] = String(delayedTs);
            dsRow[colIdx('mitigation_depth_raw')] = String(delayedEval!.bodyDepthRaw);
            const delayedSumCsv = delayedSumRows.map(r => serializeCsvRecord(r)).join('\r\n');

            const delayedLifeRows = lifeRows.map(r => [...r]);
            const dLifeIdx = delayedLifeRows.findIndex((r, idx) => idx > 0 && r[lCol('zoneId')] === delayedZoneId && r[lCol('eventType')] === 'MITIGATED');
            assert(dLifeIdx > 0, 'Expected MITIGATED lifecycle row for delayed zone');
            const dlRow = delayedLifeRows[dLifeIdx];
            const dCrBar = Number(dlRow[lCol('createdBaseBarIndex')]);
            const dTfStr = dlRow[lCol('zoneTimeframe')];
            const dTfBars = dTfStr === '1m' ? 1 : dTfStr === '3m' ? 3 : 5;
            dlRow[lCol('lifecycleId')] = buildV5ZoneLifecycleId(delayedZoneId, 'MITIGATED', delayedBar);
            dlRow[lCol('confirmationBaseBarIndex')] = String(delayedBar);
            dlRow[lCol('confirmationTimestamp')] = String(delayedTs);
            dlRow[lCol('confirmationNativeBarIndex')] = String(Math.floor(delayedBar / dTfBars));
            dlRow[lCol('zoneAgeBaseBars')] = String(delayedBar - dCrBar);
            dlRow[lCol('zoneAgeNativeBars')] = String(Math.floor(delayedBar / dTfBars) - Number(dlRow[lCol('createdNativeBarIndex')]));
            dlRow[lCol('mitigatedBaseBarIndex')] = String(delayedBar);
            dlRow[lCol('mitigatedTimestamp')] = String(delayedTs);
            dlRow[lCol('mitigationDepthRaw')] = String(delayedEval!.bodyDepthRaw);
            dlRow[lCol('bodyMitigationPrice')] = String(delayedEval!.bodyExtreme);
            const delayedLifeCsv = delayedLifeRows.map(r => serializeCsvRecord(r)).join('\r\n');

            const manDelayed = JSON.parse(batch.manifestJson) as any;
            manDelayed.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(delayedLifeCsv);
            manDelayed.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(delayedSumCsv);
            const resDelayed = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manDelayed, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: delayedLifeCsv,
                dtfxZoneSummaryCsv: delayedSumCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!resDelayed.passed, 'Auditor MUST reject delayed MITIGATED event where an earlier bar already body-mitigated');
        })();
    });

    await runTest('11. V51ArtifactAuditor rejects tampered DtfxZoneSummary, StrategyEvents outcomes, causal counts & omitted lifecycle events', async () => {
        const batch = await getSmallArtifact();
        const sumRows = parseCsvDocumentCRLF(batch.dtfxZoneSummaryCsv);
        const sHdr = sumRows[0];
        const repRows = parseCsvDocumentCRLF(batch.representationCsv);
        const evRows = parseCsvDocumentCRLF(batch.strategyEventsCsv);
        const lifeRows = parseCsvDocumentCRLF(batch.lifecycleCsv);
        assert(repRows.length > 1 && evRows.length > 1, 'Expected candidate rows');
        const lEventIdx = lifeRows[0].indexOf('eventType');
        const lSourceIdx = lifeRows[0].indexOf('source');

        // 11a: Tamper mitigation_depth_raw on DtfxZoneSummary row + recompute SHA-256
        await (async () => {
            const depthIdx = sHdr.indexOf('mitigation_depth_raw');
            const mutatedSum = sumRows.map((r, idx) => idx === 1 ? [...r] : r);
            mutatedSum[1][depthIdx] = String(Number(mutatedSum[1][depthIdx]) + 0.01);
            const forgedSumCsv = mutatedSum.map(r => serializeCsvRecord(r)).join('\r\n');
            const manSum = JSON.parse(batch.manifestJson) as any;
            manSum.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(forgedSumCsv);
            const resSum = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manSum, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: forgedSumCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!resSum.passed, 'Auditor MUST reject tampered DtfxZoneSummary mitigation_depth_raw with updated SHA-256');
        })();

        // 11b: Tamper v5_historical_mitigated_demand_count in BOTH Representation + StrategyEvents + recompute SHA-256s
        await (async () => {
            const repCol = repRows[0].indexOf('v5_historical_mitigated_demand_count');
            const evCol = evRows[0].indexOf('v5_historical_mitigated_demand_count');
            const forgedRep = repRows.map((r, idx) => idx === 1 ? [...r] : r);
            const forgedEv = evRows.map((r, idx) => idx === 1 ? [...r] : r);
            forgedRep[1][repCol] = String(Number(forgedRep[1][repCol]) + 1);
            forgedEv[1][evCol] = String(Number(forgedEv[1][evCol]) + 1);
            const forgedRepCsv = forgedRep.map(r => serializeCsvRecord(r)).join('\r\n');
            const forgedEvCsv = forgedEv.map(r => serializeCsvRecord(r)).join('\r\n');
            const manRep = JSON.parse(batch.manifestJson) as any;
            manRep.fileChecksums[batch.fileNames.representationFileName] = await sha256HexUtf8(forgedRepCsv);
            manRep.fileChecksums[batch.fileNames.strategyEventsFileName] = await sha256HexUtf8(forgedEvCsv);
            const resRep = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manRep, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: forgedRepCsv,
                strategyEventsCsv: forgedEvCsv,
                rawCandles: subWave500
            });
            assert(!resRep.passed, 'Auditor MUST reject tampered causal mitigation count even when SHA-256s are recomputed');
        })();

        // 11c: Tamper DtfxZoneSummary zoneTop & fib05 + recompute SHA-256
        await (async () => {
            const topIdx = sHdr.indexOf('zoneTop');
            const fibIdx = sHdr.indexOf('fib05');
            const forgedGeom = sumRows.map((r, idx) => idx === 1 ? [...r] : r);
            const newTop = Number(forgedGeom[1][topIdx]) + 0.02;
            const bot = Number(forgedGeom[1][sHdr.indexOf('zoneBot')]);
            forgedGeom[1][topIdx] = String(newTop);
            forgedGeom[1][fibIdx] = String((newTop + bot) * 0.5);
            const forgedGeomCsv = forgedGeom.map(r => serializeCsvRecord(r)).join('\r\n');
            const manGeom = JSON.parse(batch.manifestJson) as any;
            manGeom.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(forgedGeomCsv);
            const resGeom = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manGeom, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: forgedGeomCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!resGeom.passed, 'Auditor MUST reject tampered DtfxZoneSummary geometry with updated SHA-256');
        })();

        // 11d: Tamper StrategyEvents net_r_60 outcome on an uncensored row + recompute SHA-256
        await (async () => {
            const cens60Idx = evRows[0].indexOf('censored_60');
            const netR60Idx = evRows[0].indexOf('net_r_60');
            const uncensRowIdx = evRows.findIndex((r, idx) => idx > 0 && r[cens60Idx] === '0');
            assert(uncensRowIdx > 0, 'Expected at least one uncensored H60 candidate row');
            const forgedOutEv = evRows.map((r, idx) => idx === uncensRowIdx ? [...r] : r);
            forgedOutEv[uncensRowIdx][netR60Idx] = String(Number(forgedOutEv[uncensRowIdx][netR60Idx]) + 0.5);
            const forgedOutEvCsv = forgedOutEv.map(r => serializeCsvRecord(r)).join('\r\n');
            const manOut = JSON.parse(batch.manifestJson) as any;
            manOut.fileChecksums[batch.fileNames.strategyEventsFileName] = await sha256HexUtf8(forgedOutEvCsv);
            const resOut = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manOut, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: forgedOutEvCsv,
                rawCandles: subWave500
            });
            assert(!resOut.passed, 'Auditor MUST reject tampered StrategyEvents net_r_60 even with recomputed SHA-256');
        })();

        // 11e: Drop a DTFX RETESTED lifecycle event consistently from Lifecycle + Manifest + recompute SHA-256 -> Behavioral replay catches omission
        await (async () => {
            const dropIdx = lifeRows.findIndex((r, idx) => idx > 0 && r[lSourceIdx] === 'DTFX_STRICTCBC' && r[lEventIdx] === 'RETESTED');
            assert(dropIdx > 0, 'Expected at least one DTFX RETESTED lifecycle row');
            const omittedLifeRows = lifeRows.filter((_, idx) => idx !== dropIdx);
            const omittedLifeCsv = omittedLifeRows.map(r => serializeCsvRecord(r)).join('\r\n');
            const manOmit = JSON.parse(batch.manifestJson) as any;
            manOmit.zoneLifecycleAccounting.dtfxRetestedCount -= 1;
            manOmit.exportAccounting.tierBConfirmedTeacherEventCount -= 1;
            manOmit.exportAccounting.actualFileRowCounts[batch.fileNames.lifecycleFileName] -= 1;
            manOmit.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(omittedLifeCsv);
            const resOmit = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manOmit, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: omittedLifeCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!resOmit.passed, 'Behavioral teacher replay MUST catch omitted DTFX RETESTED lifecycle event even with updated manifest counts & SHA-256');
        })();

        // 11f: Alter a PHL lifecycle field (zoneTop) + recompute SHA-256 -> full all-field behavioral replay must reject
        await (async () => {
            const phlRowIdx = lifeRows.findIndex((r, idx) => idx > 0 && r[lSourceIdx] === 'PHL');
            assert(phlRowIdx > 0, 'Expected at least one PHL lifecycle row');
            const lTopIdx = lifeRows[0].indexOf('zoneTop');
            const forgedPhlLifeRows = lifeRows.map((r, idx) => idx === phlRowIdx ? [...r] : r);
            forgedPhlLifeRows[phlRowIdx][lTopIdx] = String(Number(forgedPhlLifeRows[phlRowIdx][lTopIdx]) + 0.01);
            const forgedPhlLifeCsv = forgedPhlLifeRows.map(r => serializeCsvRecord(r)).join('\r\n');
            const manPhlLife = JSON.parse(batch.manifestJson) as any;
            manPhlLife.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(forgedPhlLifeCsv);
            const resPhlLife = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manPhlLife, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: forgedPhlLifeCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!resPhlLife.passed, 'Auditor MUST reject altered PHL lifecycle zoneTop even with recomputed SHA-256');
        })();

        // 11g: Alter tierA_sma_20_dist_atr in BOTH Representation & StrategyEvents + recompute SHA-256s -> full V5PipelineRunner replay must reject
        await (async () => {
            const repSmaIdx = repRows[0].indexOf('tierA_sma_20_dist_atr');
            const evSmaIdx = evRows[0].indexOf('tierA_sma_20_dist_atr');
            assert(repSmaIdx >= 0 && evSmaIdx >= 0, 'Expected tierA_sma_20_dist_atr column');
            const forgedSmaRep = repRows.map((r, idx) => idx === 1 ? [...r] : r);
            const forgedSmaEv = evRows.map((r, idx) => idx === 1 ? [...r] : r);
            forgedSmaRep[1][repSmaIdx] = String(Number(forgedSmaRep[1][repSmaIdx]) + 0.25);
            forgedSmaEv[1][evSmaIdx] = String(Number(forgedSmaEv[1][evSmaIdx]) + 0.25);
            const forgedSmaRepCsv = forgedSmaRep.map(r => serializeCsvRecord(r)).join('\r\n');
            const forgedSmaEvCsv = forgedSmaEv.map(r => serializeCsvRecord(r)).join('\r\n');
            const manSma = JSON.parse(batch.manifestJson) as any;
            manSma.fileChecksums[batch.fileNames.representationFileName] = await sha256HexUtf8(forgedSmaRepCsv);
            manSma.fileChecksums[batch.fileNames.strategyEventsFileName] = await sha256HexUtf8(forgedSmaEvCsv);
            const resSma = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manSma, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: forgedSmaRepCsv,
                strategyEventsCsv: forgedSmaEvCsv,
                rawCandles: subWave500
            });
            assert(!resSma.passed, 'Auditor MUST reject altered tierA_sma_20_dist_atr in BOTH Representation & StrategyEvents even with recomputed SHA-256s');
        })();

        // 11h: Alter dtfxReducerSummary.zonesWithRetestInteractionCount while leaving zoneLifecycleAccounting untouched -> must reject
        await (async () => {
            const manRetest = JSON.parse(batch.manifestJson) as any;
            const origRetested = manRetest.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesWithRetestInteractionCount;
            const totalCreated = manRetest.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.totalZonesCreated;
            manRetest.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesWithRetestInteractionCount =
                origRetested > 0 ? origRetested - 1 : Math.min(totalCreated, origRetested + 1);
            const resRetest = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manRetest, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave500
            });
            assert(!resRetest.passed, 'Auditor MUST reject altered dtfxReducerSummary.zonesWithRetestInteractionCount while zoneLifecycleAccounting is untouched');
        })();
    });

    await runTest('12. Sink preflight checks & failure cleanup deletes all partial files (CSVs, Manifest & Abort)', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 400));
        for (const badSink of [
            new InMemoryV51TestSink({ readable: false, deletable: true }),
            new InMemoryV51TestSink({ readable: true, deletable: false })
        ]) {
            let threw = false;
            try {
                await exportV51ToFolderOrOpfs({
                    rawCandleBuffer: buf,
                    symbol: 'SOLUSDT',
                    interval: '1m',
                    intervalMs: dt,
                    sink: badSink,
                    requireContiguous: false,
                    requireFullAudit: true
                });
            } catch {
                threw = true;
            }
            assert(threw && badSink.opened.size === 0, 'requireFullAudit=true must reject before opening any file if readFile/deleteFile missing');
        }

        // Mid-CSV write failure cleans all created files
        const failCsvSink = new InMemoryV51TestSink({
            readable: true,
            deletable: true,
            failAfterChunks: { fileName: 'MLR1_SOLUSDT_1m_V5_Continuous_Observations.csv', afterCount: 3 }
        });
        let csvThrew = false;
        try {
            await exportV51ToFolderOrOpfs({
                rawCandleBuffer: buf,
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                sink: failCsvSink,
                chunkSizeBytes: 512,
                yieldIntervalCandles: 100
            });
        } catch {
            csvThrew = true;
        }
        assert(
            csvThrew &&
            failCsvSink.openNow.size === 0 &&
            Array.from(failCsvSink.opened).every(f => failCsvSink.closed.has(f) && failCsvSink.deleted.has(f)) &&
            failCsvSink.files.size === 0,
            'Mid-CSV failure must close and delete all created files'
        );

        // Manifest write failure cleans up ALL 6 files (all 5 CSVs + Manifest)
        const expectedV51FileNames = getV51FileNames('SOLUSDT', '1m');
        const failManifestSink = new InMemoryV51TestSink({
            readable: true,
            deletable: true,
            failAfterChunks: { fileName: expectedV51FileNames.manifestFileName, afterCount: 1 }
        });
        let manThrew = false;
        try {
            await exportV51ToFolderOrOpfs({
                rawCandleBuffer: buf,
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                sink: failManifestSink,
                chunkSizeBytes: 512,
                yieldIntervalCandles: 100
            });
        } catch {
            manThrew = true;
        }
        assert(
            manThrew &&
            failManifestSink.opened.size === 6 &&
            failManifestSink.openNow.size === 0 &&
            Array.from(failManifestSink.opened).every(f => failManifestSink.closed.has(f) && failManifestSink.deleted.has(f)) &&
            failManifestSink.files.size === 0,
            'Manifest write failure must close and delete all 6 files'
        );

        // AbortSignal cancellation cleans up all partial files
        const abortCtrl = new AbortController();
        const abortSink = new InMemoryV51TestSink({ readable: true, deletable: true });
        let abortThrew = false;
        try {
            await exportV51ToFolderOrOpfs({
                rawCandleBuffer: toFloat64Buffer(wave.slice(0, 600)),
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                sink: abortSink,
                chunkSizeBytes: 512,
                yieldIntervalCandles: 100,
                signal: abortCtrl.signal,
                onProgress: () => abortCtrl.abort()
            });
        } catch {
            abortThrew = true;
        }
        assert(
            abortThrew &&
            abortSink.openNow.size === 0 &&
            Array.from(abortSink.opened).every(f => abortSink.deleted.has(f)) &&
            abortSink.files.size === 0,
            'AbortSignal cancellation must delete all partial files'
        );
    });

    await runTest('12b. Dynamic Teacher null directory handle uses OPFS and returns the OPFS destination', async () => {
        if (typeof document === 'undefined' || typeof navigator === 'undefined' || !navigator.storage) return;
        const root = new MemoryOpfsDirectory();
        const storage = navigator.storage;
        const originalGetDirectory = Object.getOwnPropertyDescriptor(storage, 'getDirectory');
        const originalAnchorClick = HTMLAnchorElement.prototype.click;
        let folderName = '';
        try {
            Object.defineProperty(storage, 'getDirectory', {
                configurable: true,
                value: async () => root
            });
            HTMLAnchorElement.prototype.click = function () { };
            const result = await exportDynamicTeacherBrowserToFolderOrOpfs({
                indicator: 'CVD_PROXY',
                rawCandleBuffer: toFloat64Buffer(wave.slice(0, 240)),
                symbol: 'SOLUSDT',
                timeframe: '1m',
                intervalMs: dt,
                rootDirHandle: null,
                folderName: 'null-root-opfs-teacher-export',
                buildTimestamp: 1_800_000_000_000
            });
            folderName = result.folderName;
            assert(result.destinationType === 'opfs', `null rootDirHandle must report OPFS, got '${result.destinationType}'`);
            assert(root.directories.get(folderName)?.files.size === 3, 'OPFS teacher export must create its three files before download handoff');
            await root.removeEntry(folderName, { recursive: true });
        } finally {
            HTMLAnchorElement.prototype.click = originalAnchorClick;
            if (originalGetDirectory) {
                Object.defineProperty(storage, 'getDirectory', originalGetDirectory);
            } else {
                Reflect.deleteProperty(storage, 'getDirectory');
            }
            if (folderName && root.directories.has(folderName)) {
                await root.removeEntry(folderName, { recursive: true });
            }
        }
    });

    await runTest('13. ML1IntegrationTypes accepts clean V5.1, rejects mismatched schemas, and UI routes V5.1 streaming', async () => {
        const subBuf = toFloat64Buffer(wave.slice(0, 350));
        const v51 = await buildV51ExportArtifacts({
            rawCandleBuffer: subBuf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: false,
            buildTimestamp: 1_700_000_000_000
        });

        const req51 = createML1ZipExportRequest(v51.manifest, 'MODEL_INPUTS');
        validateML1ExportRequest(req51);
        validateML1ExportRequestAgainstManifest(req51, v51.manifest);
        assert(
            req51.schemaVersion === MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION,
            'Schema version must match V5.1'
        );

        let crossThrew = false;
        try {
            validateML1ExportRequestAgainstManifest(
                { ...req51, schemaVersion: MLR1_V5_1_REPRESENTATION_SCHEMA_VERSION },
                v51.manifest
            );
        } catch {
            crossThrew = true;
        }
        assert(crossThrew, 'Mismatched schemaVersion vs MODEL_INPUTS profile must fail validation');
        if (typeof document !== 'undefined') {
            const mode = document.getElementById('select-ai-export-mode') as HTMLSelectElement | null;
            const strategy = document.getElementById('select-ai-split-strategy') as HTMLSelectElement | null;
            const strictContiguous = document.getElementById('check-ai-strict-contiguous') as HTMLInputElement | null;
            assert(mode?.value === 'split' && strategy?.value === 'auto', 'V5.1 split export must be the UI default');
            assert(strictContiguous?.checked === false, 'Strict Contiguous must default off');
            assert(!document.getElementById('select-ai-dataset-version'), 'Legacy version selector must be absent');
        }
    });

    await runTest('15. Post-retest wasOutside contract (creation breakout + R1, wick penetration rejection, subsequent full-outside R2 pass)', async () => {
        const zoneSeed = makeStrictCbcPostRetestCandles(240, t0, dt);
        const seedRunner = new V5PipelineRunner(createV51PipelineConfig({
            symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, timeframes: ['5m']
        }));
        let seedZone: { zoneId: string; createdBar: number; direction: 'bull' | 'bear'; top: number; bot: number } | null = null;
        for (const candle of zoneSeed) {
            const step = seedRunner.stepCandle(candle);
            const created = step.v51LifecycleEvents?.find(e =>
                e.source === 'DTFX_STRICTCBC' && e.zoneTimeframe === '5m' && e.eventType === 'CREATED'
            );
            if (created) {
                seedZone = {
                    zoneId: created.zoneId,
                    createdBar: created.confirmationBaseBarIndex,
                    direction: created.zoneDirection,
                    top: created.zoneTop,
                    bot: created.zoneBot
                };
                break;
            }
        }
        assert(seedZone !== null, 'StrictCBC seed must create a 5m DTFX zone');

        const zoneBar = seedZone.createdBar;
        const firstRetestBar = zoneBar + 1;
        const wickPenetrationBar = zoneBar + 2;
        const fullOutsideBar = zoneBar + 3;
        const secondRetestBar = zoneBar + 40;
        const subWave = zoneSeed.slice(0, secondRetestBar + 1).map(c => ({ ...c }));
        const touchCandle = () => seedZone.direction === 'bull'
            ? { open: seedZone.top + 0.4, high: seedZone.top + 0.5, low: seedZone.top - 0.1, close: seedZone.top + 0.2 }
            : { open: seedZone.bot - 0.4, high: seedZone.bot + 0.1, low: seedZone.bot - 0.5, close: seedZone.bot - 0.2 };
        const wickCandle = () => seedZone.direction === 'bull'
            ? { open: seedZone.top + 0.4, high: seedZone.top + 0.5, low: seedZone.top - 0.15, close: seedZone.top + 0.1 }
            : { open: seedZone.bot - 0.4, high: seedZone.bot + 0.15, low: seedZone.bot - 0.5, close: seedZone.bot - 0.1 };
        const outsideCandle = () => seedZone.direction === 'bull'
            ? { open: seedZone.top + 0.4, high: seedZone.top + 0.5, low: seedZone.top + 0.1, close: seedZone.top + 0.2 }
            : { open: seedZone.bot - 0.4, high: seedZone.bot - 0.1, low: seedZone.bot - 0.5, close: seedZone.bot - 0.2 };
        const setFixtureBarIn = (candles: ML1Candle[], barIndex: number, values: ReturnType<typeof touchCandle>) => {
            candles[barIndex] = { ...candles[barIndex], ...values };
        };
        setFixtureBarIn(subWave, firstRetestBar, touchCandle());
        setFixtureBarIn(subWave, wickPenetrationBar, wickCandle());
        setFixtureBarIn(subWave, fullOutsideBar, outsideCandle());
        for (let i = fullOutsideBar + 1; i < secondRetestBar; i++) setFixtureBarIn(subWave, i, outsideCandle());
        setFixtureBarIn(subWave, secondRetestBar, touchCandle());

        const posArt = await buildV51ExportArtifacts({
            rawCandleBuffer: toFloat64Buffer(subWave),
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: true,
            buildTimestamp: 1_700_000_000_000
        });
        assert(posArt.auditResult.passed, 'Baseline slice with creation breakout + R1 + full-outside R2 must pass audit');

        const lifeRowsPos = parseCsvDocumentCRLF(posArt.lifecycleCsv);
        const lH = lifeRowsPos[0];
        const lC = (n: string) => lH.indexOf(n);
        const createdRow = lifeRowsPos.find((r, i) => i > 0 && r[lC('zoneId')] === seedZone.zoneId && r[lC('eventType')] === 'CREATED');
        assert(createdRow !== undefined, 'Expected the seeded 5m StrictCBC DTFX zone in export lifecycle');
        const zId = createdRow![lC('zoneId')];
        const zTop = Number(createdRow![lC('zoneTop')]);
        const zBot = Number(createdRow![lC('zoneBot')]);
        const zFib = (zTop + zBot) * 0.5;
        assert(seedZone.direction === 'bull' ? subWave[zoneBar].close > zTop : subWave[zoneBar].close < zBot,
            'Zone creation candle must close outside its DTFX boundary');
        assert(seedZone.direction === 'bull'
            ? subWave[wickPenetrationBar].close > zTop && subWave[wickPenetrationBar].low <= zTop
            : subWave[wickPenetrationBar].close < zBot && subWave[wickPenetrationBar].high >= zBot,
            'Post-R1 wick candle must penetrate the zone while closing outside');
        assert(seedZone.direction === 'bull' ? subWave[fullOutsideBar].low > zTop : subWave[fullOutsideBar].high < zBot,
            'Full-outside candle must move strictly outside the DTFX boundary');

        const zRetests = lifeRowsPos
            .filter((r, i) => i > 0 && r[lC('zoneId')] === zId && r[lC('eventType')] === 'RETESTED')
            .map(r => Number(r[lC('confirmationBaseBarIndex')]));
        assert(zRetests[0] === firstRetestBar && zRetests[1] === secondRetestBar,
            `Expected R1@${firstRetestBar} and R2@${secondRetestBar}, got [${zRetests.join(',')}]`);

        // Negative: wick-penetration bars never fully leave the zone, so a later touch cannot count as R2.
        const wickWave = subWave.map(c => ({ ...c }));
        setFixtureBarIn(wickWave, fullOutsideBar, wickCandle());
        for (let i = fullOutsideBar + 1; i < secondRetestBar; i++) setFixtureBarIn(wickWave, i, touchCandle());
        const negativeCandle = wickWave[fullOutsideBar];
        assert(seedZone.direction === 'bull'
            ? negativeCandle.close > zBot && negativeCandle.open > zFib && negativeCandle.close > zFib
            : negativeCandle.close < zTop && negativeCandle.open < zFib && negativeCandle.close < zFib,
            'Modified full-outside bar must remain on the safe side of fib05 and the opposite zone boundary');
        const wickArt = await buildV51ExportArtifacts({
            rawCandleBuffer: toFloat64Buffer(wickWave),
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: true,
            buildTimestamp: 1_700_000_000_000
        });
        assert(wickArt.auditResult.passed, 'Unforged wickWave artifact must pass');

        const wLife = parseCsvDocumentCRLF(wickArt.lifecycleCsv);
        const wlH = wLife[0];
        const wlC = (n: string) => wlH.indexOf(n);
        const r1Row = wLife.find((r, i) => i > 0 && r[wlC('zoneId')] === zId && r[wlC('eventType')] === 'RETESTED' &&
            r[wlC('confirmationBaseBarIndex')] === String(firstRetestBar));
        assert(r1Row !== undefined, `Expected R1@${firstRetestBar} on wickWave`);
        const forgedR2 = [...r1Row!];
        forgedR2[wlC('lifecycleId')] = buildV5ZoneLifecycleId(zId, 'RETESTED', secondRetestBar, 2);
        forgedR2[wlC('retestCount')] = '2';
        forgedR2[wlC('retestEpisodeId')] = `${zId}:R2:${secondRetestBar}`;
        forgedR2[wlC('confirmationBaseBarIndex')] = String(secondRetestBar);
        forgedR2[wlC('confirmationTimestamp')] = String(wickWave[secondRetestBar].time);
        forgedR2[wlC('confirmationNativeBarIndex')] = String(Math.floor(secondRetestBar / 5));
        forgedR2[wlC('zoneAgeBaseBars')] = String(secondRetestBar - zoneBar);
        forgedR2[wlC('zoneAgeNativeBars')] = String(Math.floor(secondRetestBar / 5) - Number(forgedR2[wlC('createdNativeBarIndex')]))

        const forgedLifeCsv = [...wLife, forgedR2].map(r => serializeCsvRecord(r)).join('\r\n');
        const wSum = parseCsvDocumentCRLF(wickArt.dtfxZoneSummaryCsv);
        const wsIdx = wSum.findIndex((r, i) => i > 0 && r[wSum[0].indexOf('zoneId')] === zId);
        assert(wsIdx > 0, 'Expected summary row for zone');
        const forgedSum = wSum.map((r, i) => i === wsIdx ? [...r] : r);
        forgedSum[wsIdx][wSum[0].indexOf('retestCountWithinLeg')] = '2';
        const forgedSumCsv = forgedSum.map(r => serializeCsvRecord(r)).join('\r\n');

        const manWick = JSON.parse(wickArt.manifestJson) as any;
        manWick.zoneLifecycleAccounting.dtfxRetestedCount += 1;
        manWick.exportAccounting.tierBConfirmedTeacherEventCount += 1;
        manWick.exportAccounting.actualFileRowCounts[wickArt.fileNames.lifecycleFileName] += 1;
        manWick.fileChecksums[wickArt.fileNames.lifecycleFileName] = await sha256HexUtf8(forgedLifeCsv);
        manWick.fileChecksums[wickArt.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(forgedSumCsv);

        const resWick = await V51ArtifactAuditor.audit({
            manifestJson: JSON.stringify(manWick, null, 2),
            continuousCsv: wickArt.continuousCsv,
            lifecycleCsv: forgedLifeCsv,
            dtfxZoneSummaryCsv: forgedSumCsv,
            representationCsv: wickArt.representationCsv,
            strategyEventsCsv: wickArt.strategyEventsCsv,
            rawCandles: wickWave
        });
        assert(!resWick.passed, 'Auditor MUST reject post-retest wick-penetration RETESTED when low <= zoneTop did not re-arm wasOutside');
    });

    await runTest('16. Negative audit matrix: invalid geometry/bounds, earlier break/mitigation, empty/dup retestEpisodeId, missing GAP_RESET/LEG_ENDED, mixed per-TF maxActiveZones, omitted candidate, EVICTED conflict', async () => {
        const subWave = subWave500;
        const batch = await getSmallArtifact();
        const lifeRows = parseCsvDocumentCRLF(batch.lifecycleCsv);
        const sumRows = parseCsvDocumentCRLF(batch.dtfxZoneSummaryCsv);
        const repRows = parseCsvDocumentCRLF(batch.representationCsv);
        const evRows = parseCsvDocumentCRLF(batch.strategyEventsCsv);
        const lH = lifeRows[0];
        const lC = (n: string) => lH.indexOf(n);
        const sH = sumRows[0];
        const sC = (n: string) => sH.indexOf(n);
        const dtfxSumIdx = 1;

        // 16a-1: Invalid zone geometry (zoneTop <= zoneBot)
        await (async () => {
            const geomBot = Number(sumRows[dtfxSumIdx][sC('zoneBot')]);
            const badGeomSum = sumRows.map((r, i) => i === dtfxSumIdx ? [...r] : r);
            badGeomSum[dtfxSumIdx][sC('zoneTop')] = String(geomBot - 0.5);
            badGeomSum[dtfxSumIdx][sC('fib05')] = String(geomBot - 0.25);
            const badGeomSumCsv = badGeomSum.map(r => serializeCsvRecord(r)).join('\r\n');
            const manGeom = JSON.parse(batch.manifestJson) as any;
            manGeom.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(badGeomSumCsv);
            const resGeom = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manGeom, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: badGeomSumCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave
            });
            assert(!resGeom.passed, 'Auditor MUST fail closed on zoneTop <= zoneBot');
        })();

        // 16a-2: Out-of-range createdBaseBarIndex >= rawCandles.length
        await (async () => {
            const badBoundSum = sumRows.map((r, i) => i === dtfxSumIdx ? [...r] : r);
            badBoundSum[dtfxSumIdx][sC('createdBaseBarIndex')] = String(subWave.length);
            const badBoundSumCsv = badBoundSum.map(r => serializeCsvRecord(r)).join('\r\n');
            const manBound = JSON.parse(batch.manifestJson) as any;
            manBound.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(badBoundSumCsv);
            const resBound = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manBound, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: badBoundSumCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave
            });
            assert(!resBound.passed, 'Auditor MUST fail closed on createdBaseBarIndex >= rawCandles.length');
        })();

        // 16b: Earlier unrecorded break before LEG_ENDED
        const earlyExit16b = await (async () => {
            const breakWave = subWave.slice(0, 470).map((c, idx) => {
                if (idx === 450) return { ...c, open: 107.0, high: 107.2, low: 105.5, close: 106.0 };
                if (idx > 450) return { ...c, open: 106.0, high: 106.5, low: 105.8, close: 106.2 };
                return c;
            });
            const breakArt = await buildV51ExportArtifacts({
                rawCandleBuffer: toFloat64Buffer(breakWave),
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                requireContiguous: true,
                buildTimestamp: 1_700_000_000_000
            });
            assert(breakArt.auditResult.passed, 'Baseline breakWave artifact must pass');
            const brLifeRows = parseCsvDocumentCRLF(breakArt.lifecycleCsv);
            const brSumRows = parseCsvDocumentCRLF(breakArt.dtfxZoneSummaryCsv);
            const brLH = brLifeRows[0];
            const brLC = (n: string) => brLH.indexOf(n);
            const brSH = brSumRows[0];
            const brSC = (n: string) => brSH.indexOf(n);
            const brokenLifeIdx = brLifeRows.findIndex((r, i) =>
                i > 0 && r[brLC('source')] === 'DTFX_STRICTCBC' && r[brLC('eventType')] === 'BROKEN' &&
                Number(r[brLC('confirmationBaseBarIndex')]) + 1 < breakWave.length
            );
            if (brokenLifeIdx <= 0) {
                const terminalIdx = brLifeRows.findIndex((r, i) =>
                    i > 0 && r[brLC('source')] === 'DTFX_STRICTCBC' &&
                    ['MITIGATED', 'LEG_ENDED', 'GAP_RESET'].includes(r[brLC('eventType')]));
                assert(terminalIdx > 0, 'Expected a terminal DTFX row before end of breakWave');
                return true;
            }
            const brRow = brLifeRows[brokenLifeIdx];
            const brZId = brRow[brLC('zoneId')];
            const brBar = Number(brRow[brLC('confirmationBaseBarIndex')]);
            const nextBar = brBar + 1;
            const brTf = brRow[brLC('zoneTimeframe')];
            const brTfBars = brTf === '1m' ? 1 : brTf === '3m' ? 3 : 5;
            const forgedLateLeLife = brLifeRows.map((r, i) => i === brokenLifeIdx ? [...r] : r);
            const mutBr = forgedLateLeLife[brokenLifeIdx];
            mutBr[brLC('lifecycleId')] = buildV5ZoneLifecycleId(brZId, 'LEG_ENDED', nextBar);
            mutBr[brLC('eventType')] = 'LEG_ENDED';
            mutBr[brLC('eventDirection')] = '';
            mutBr[brLC('zoneActivity')] = 'LEG_ENDED';
            mutBr[brLC('confirmationBaseBarIndex')] = String(nextBar);
            mutBr[brLC('confirmationTimestamp')] = String(breakWave[nextBar].time);
            mutBr[brLC('confirmationNativeBarIndex')] = String(Math.floor(nextBar / brTfBars));
            mutBr[brLC('zoneAgeBaseBars')] = String(nextBar - Number(mutBr[brLC('createdBaseBarIndex')]));
            mutBr[brLC('zoneAgeNativeBars')] = String(Math.floor(nextBar / brTfBars) - Number(mutBr[brLC('createdNativeBarIndex')]));
            const forgedLateLeSum = brSumRows.map(r => r[brSC('zoneId')] === brZId ? [...r] : r);
            const brSumIdx = forgedLateLeSum.findIndex((r, i) => i > 0 && r[brSC('zoneId')] === brZId);
            forgedLateLeSum[brSumIdx][brSC('termination_reason')] = 'LEG_ENDED';
            forgedLateLeSum[brSumIdx][brSC('terminalBaseBarIndex')] = String(nextBar);
            forgedLateLeSum[brSumIdx][brSC('terminalTimestamp')] = String(breakWave[nextBar].time);
            const fLateLeLifeCsv = forgedLateLeLife.map(r => serializeCsvRecord(r)).join('\r\n');
            const fLateLeSumCsv = forgedLateLeSum.map(r => serializeCsvRecord(r)).join('\r\n');
            const manLateLe = JSON.parse(breakArt.manifestJson) as any;
            manLateLe.zoneLifecycleAccounting.dtfxBrokenCount -= 1;
            manLateLe.zoneLifecycleAccounting.dtfxLegEndedCount += 1;
            manLateLe.zoneLifecycleAccounting.dtfxLegEndedByTimeframe[brTf] += 1;
            manLateLe.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary -= 1;
            manLateLe.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCensoredByLegEnded += 1;
            manLateLe.fileChecksums[breakArt.fileNames.lifecycleFileName] = await sha256HexUtf8(fLateLeLifeCsv);
            manLateLe.fileChecksums[breakArt.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(fLateLeSumCsv);
            const resEarlierBr = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manLateLe, null, 2),
                continuousCsv: breakArt.continuousCsv,
                lifecycleCsv: fLateLeLifeCsv,
                dtfxZoneSummaryCsv: fLateLeSumCsv,
                representationCsv: breakArt.representationCsv,
                strategyEventsCsv: breakArt.strategyEventsCsv,
                rawCandles: breakWave
            });
            assert(!resEarlierBr.passed, 'Auditor MUST reject LEG_ENDED preceded by unrecorded close-break');
            return false;
        })();
        if (earlyExit16b) return;

        // 16c: Earlier unrecorded mitigation before LEG_ENDED
        await (async () => {
            const mitLifeIdx = lifeRows.findIndex((r, i) =>
                i > 0 && r[lC('source')] === 'DTFX_STRICTCBC' && r[lC('eventType')] === 'MITIGATED' &&
                Number(r[lC('confirmationBaseBarIndex')]) + 1 < subWave.length
            );
            assert(mitLifeIdx > 0, 'Expected a DTFX MITIGATED row before end of slice');
            const mitRow = lifeRows[mitLifeIdx];
            const mitZId = mitRow[lC('zoneId')];
            const mitBar = Number(mitRow[lC('confirmationBaseBarIndex')]);
            const postMitBar = mitBar + 1;
            const mitTf = mitRow[lC('zoneTimeframe')];
            const mitTfBars = mitTf === '1m' ? 1 : mitTf === '3m' ? 3 : 5;
            const forgedMitAsLeLife = lifeRows.map((r, i) => i === mitLifeIdx ? [...r] : r);
            const mutMit = forgedMitAsLeLife[mitLifeIdx];
            mutMit[lC('lifecycleId')] = buildV5ZoneLifecycleId(mitZId, 'LEG_ENDED', postMitBar);
            mutMit[lC('eventType')] = 'LEG_ENDED';
            mutMit[lC('eventDirection')] = '';
            mutMit[lC('zoneActivity')] = 'LEG_ENDED';
            mutMit[lC('confirmationBaseBarIndex')] = String(postMitBar);
            mutMit[lC('confirmationTimestamp')] = String(subWave[postMitBar].time);
            mutMit[lC('confirmationNativeBarIndex')] = String(Math.floor(postMitBar / mitTfBars));
            mutMit[lC('zoneAgeBaseBars')] = String(postMitBar - Number(mutMit[lC('createdBaseBarIndex')]));
            mutMit[lC('zoneAgeNativeBars')] = String(Math.floor(postMitBar / mitTfBars) - Number(mutMit[lC('createdNativeBarIndex')]));
            mutMit[lC('mitigationStatus')] = 'UNMITIGATED';
            mutMit[lC('isMitigated')] = 'false';
            mutMit[lC('mitigatedBaseBarIndex')] = '';
            mutMit[lC('mitigatedTimestamp')] = '';
            mutMit[lC('mitigationDepthRaw')] = '';
            mutMit[lC('bodyMitigationPrice')] = '';
            const forgedMitAsLeSum = sumRows.map(r => r[sC('zoneId')] === mitZId ? [...r] : r);
            const mitSumIdx = forgedMitAsLeSum.findIndex((r, i) => i > 0 && r[sC('zoneId')] === mitZId);
            forgedMitAsLeSum[mitSumIdx][sC('termination_reason')] = 'LEG_ENDED';
            forgedMitAsLeSum[mitSumIdx][sC('terminalBaseBarIndex')] = String(postMitBar);
            forgedMitAsLeSum[mitSumIdx][sC('terminalTimestamp')] = String(subWave[postMitBar].time);
            forgedMitAsLeSum[mitSumIdx][sC('mitigation_status')] = 'UNMITIGATED';
            forgedMitAsLeSum[mitSumIdx][sC('is_mitigated')] = 'false';
            forgedMitAsLeSum[mitSumIdx][sC('mitigated_base_bar_index')] = '';
            forgedMitAsLeSum[mitSumIdx][sC('mitigated_timestamp')] = '';
            forgedMitAsLeSum[mitSumIdx][sC('mitigation_depth_raw')] = '0';
            const fMitLeLifeCsv = forgedMitAsLeLife.map(r => serializeCsvRecord(r)).join('\r\n');
            const fMitLeSumCsv = forgedMitAsLeSum.map(r => serializeCsvRecord(r)).join('\r\n');
            const manMitLe = JSON.parse(batch.manifestJson) as any;
            manMitLe.zoneLifecycleAccounting.dtfxMitigatedCount -= 1;
            manMitLe.zoneLifecycleAccounting.dtfxLegEndedCount += 1;
            manMitLe.zoneLifecycleAccounting.dtfxLegEndedByTimeframe[mitTf] += 1;
            manMitLe.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCompletedMitigated -= 1;
            manMitLe.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCensoredByLegEnded += 1;
            manMitLe.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(fMitLeLifeCsv);
            manMitLe.fileChecksums[batch.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(fMitLeSumCsv);
            const resEarlierMit = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manMitLe, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: fMitLeLifeCsv,
                dtfxZoneSummaryCsv: fMitLeSumCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave
            });
            assert(!resEarlierMit.passed, 'Auditor MUST reject LEG_ENDED preceded by unrecorded body-fib05 mitigation');
        })();

        // 16d: Empty PHL retestEpisodeId
        await (async () => {
            const phlRetIdx = lifeRows.findIndex((r, i) => i > 0 && r[lC('source')] === 'PHL' && r[lC('eventType')] === 'RETESTED');
            assert(phlRetIdx > 0, 'Expected a PHL RETESTED row');
            const emptyPhlEpRows = lifeRows.map((r, i) => i === phlRetIdx ? [...r] : r);
            emptyPhlEpRows[phlRetIdx][lC('retestEpisodeId')] = '';
            const emptyPhlEpCsv = emptyPhlEpRows.map(r => serializeCsvRecord(r)).join('\r\n');
            const manEmptyPhl = JSON.parse(batch.manifestJson) as any;
            manEmptyPhl.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(emptyPhlEpCsv);
            const resEmptyPhl = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manEmptyPhl, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: emptyPhlEpCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave
            });
            assert(!resEmptyPhl.passed, 'Auditor MUST reject empty PHL retestEpisodeId');
        })();

        // 16e: Duplicate DTFX retestEpisodeId
        await (async () => {
            const dtfxRetIdxs = lifeRows
                .map((r, i) => ({ r, i }))
                .filter(({ r, i }) => i > 0 && r[lC('source')] === 'DTFX_STRICTCBC' && r[lC('eventType')] === 'RETESTED')
                .map(x => x.i);
            assert(dtfxRetIdxs.length >= 2, 'Expected >= 2 DTFX RETESTED rows');
            const dupDtfxRows = lifeRows.map((r, i) => i === dtfxRetIdxs[1] ? [...r] : r);
            dupDtfxRows[dtfxRetIdxs[1]][lC('retestEpisodeId')] = dupDtfxRows[dtfxRetIdxs[0]][lC('retestEpisodeId')];
            const dupDtfxCsv = dupDtfxRows.map(r => serializeCsvRecord(r)).join('\r\n');
            const manDupDtfx = JSON.parse(batch.manifestJson) as any;
            manDupDtfx.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(dupDtfxCsv);
            const resDupDtfx = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manDupDtfx, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: dupDtfxCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave
            });
            assert(!resDupDtfx.passed, 'Auditor MUST reject duplicate DTFX retestEpisodeId');
        })();

        // 16f: Missing GAP_RESET
        await (async () => {
            const gapped = [...wave.slice(0, 700), ...wave.slice(702, 900)];
            const gapArt = await buildV51ExportArtifacts({
                rawCandleBuffer: toFloat64Buffer(gapped),
                symbol: 'SOLUSDT',
                interval: '1m',
                intervalMs: dt,
                requireContiguous: false,
                buildTimestamp: 1_700_000_000_000
            });
            const gapLife = parseCsvDocumentCRLF(gapArt.lifecycleCsv);
            const glC = (n: string) => gapLife[0].indexOf(n);
            const gapDropIdx = gapLife.findIndex((r, i) => i > 0 && r[glC('source')] === 'DTFX_STRICTCBC' && r[glC('eventType')] === 'GAP_RESET');
            assert(gapDropIdx > 0, 'Expected DTFX GAP_RESET row in gapped artifact');
            const noGapLifeCsv = gapLife.filter((_, i) => i !== gapDropIdx).map(r => serializeCsvRecord(r)).join('\r\n');
            const manNoGap = JSON.parse(gapArt.manifestJson) as any;
            manNoGap.zoneLifecycleAccounting.dtfxGapResetCount -= 1;
            manNoGap.exportAccounting.tierBConfirmedTeacherEventCount -= 1;
            manNoGap.exportAccounting.actualFileRowCounts[gapArt.fileNames.lifecycleFileName] -= 1;
            manNoGap.fileChecksums[gapArt.fileNames.lifecycleFileName] = await sha256HexUtf8(noGapLifeCsv);
            const resNoGap = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manNoGap, null, 2),
                continuousCsv: gapArt.continuousCsv,
                lifecycleCsv: noGapLifeCsv,
                dtfxZoneSummaryCsv: gapArt.dtfxZoneSummaryCsv,
                representationCsv: gapArt.representationCsv,
                strategyEventsCsv: gapArt.strategyEventsCsv,
                rawCandles: gapped
            });
            assert(!resNoGap.passed, 'Auditor MUST reject missing DTFX GAP_RESET event');
        })();

        // 16g: Missing LEG_ENDED
        await (async () => {
            const leDropIdx = lifeRows.findIndex((r, i) => i > 0 && r[lC('source')] === 'DTFX_STRICTCBC' && r[lC('eventType')] === 'LEG_ENDED');
            assert(leDropIdx > 0, 'Expected DTFX LEG_ENDED row');
            const leTf = lifeRows[leDropIdx][lC('zoneTimeframe')];
            const noLeLifeCsv = lifeRows.filter((_, i) => i !== leDropIdx).map(r => serializeCsvRecord(r)).join('\r\n');
            const manNoLe = JSON.parse(batch.manifestJson) as any;
            manNoLe.zoneLifecycleAccounting.dtfxLegEndedCount -= 1;
            manNoLe.zoneLifecycleAccounting.dtfxLegEndedByTimeframe[leTf] -= 1;
            manNoLe.exportAccounting.tierBConfirmedTeacherEventCount -= 1;
            manNoLe.exportAccounting.actualFileRowCounts[batch.fileNames.lifecycleFileName] -= 1;
            manNoLe.fileChecksums[batch.fileNames.lifecycleFileName] = await sha256HexUtf8(noLeLifeCsv);
            const resNoLe = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manNoLe, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: noLeLifeCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: batch.representationCsv,
                strategyEventsCsv: batch.strategyEventsCsv,
                rawCandles: subWave
            });
            assert(!resNoLe.passed, 'Auditor MUST reject missing DTFX LEG_ENDED event');
        })();

        // 16i: Omitted eligible candidate
        await (async () => {
            assert(repRows.length > 2 && evRows.length > 2, 'Expected >= 2 candidate rows to drop one');
            const droppedTf = evRows[1][evRows[0].indexOf('v5_phl_timeframe')];
            const c60 = evRows[1][evRows[0].indexOf('censored_60')] === '1' ? 1 : 0;
            const c120 = evRows[1][evRows[0].indexOf('censored_120')] === '1' ? 1 : 0;
            const c180 = evRows[1][evRows[0].indexOf('censored_180')] === '1' ? 1 : 0;
            const cTot = c60 + c120 + c180;
            const omitRepCsv = repRows.filter((_, i) => i !== 1).map(r => serializeCsvRecord(r)).join('\r\n');
            const omitEvCsv = evRows.filter((_, i) => i !== 1).map(r => serializeCsvRecord(r)).join('\r\n');
            const manOmitCand = JSON.parse(batch.manifestJson) as any;
            manOmitCand.v5OutcomeAndCensoringAccounting.candidateAccounting.eligibleCandidateRows -= 1;
            manOmitCand.v5OutcomeAndCensoringAccounting.candidateAccounting.totalCandidateEvents -= 1;
            manOmitCand.v5OutcomeAndCensoringAccounting.candidateAccounting.countsByTimeframe[droppedTf] -= 1;
            if (cTot === 0) manOmitCand.v5OutcomeAndCensoringAccounting.candidateAccounting.candidatesCompletedAllHorizons -= 1;
            else if (cTot === 3) manOmitCand.v5OutcomeAndCensoringAccounting.candidateAccounting.candidatesFullyCensored -= 1;
            else manOmitCand.v5OutcomeAndCensoringAccounting.candidateAccounting.candidatesPartiallyCensored -= 1;
            manOmitCand.exportAccounting.tierAEventRepresentationRowCount -= 1;
            manOmitCand.exportAccounting.tierCOutcomeRowCount -= 1;
            manOmitCand.exportAccounting.actualFileRowCounts[batch.fileNames.representationFileName] -= 1;
            manOmitCand.exportAccounting.actualFileRowCounts[batch.fileNames.strategyEventsFileName] -= 1;
            manOmitCand.fileChecksums[batch.fileNames.representationFileName] = await sha256HexUtf8(omitRepCsv);
            manOmitCand.fileChecksums[batch.fileNames.strategyEventsFileName] = await sha256HexUtf8(omitEvCsv);
            const resOmitCand = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manOmitCand, null, 2),
                continuousCsv: batch.continuousCsv,
                lifecycleCsv: batch.lifecycleCsv,
                dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
                representationCsv: omitRepCsv,
                strategyEventsCsv: omitEvCsv,
                rawCandles: subWave
            });
            assert(!resOmitCand.passed, 'Auditor MUST reject omitted eligible PHL candidate');
        })();

        // 16h + 16j: Mixed per-TF maxActiveZones (1m=1 / 5m=2) passing, invalid 1m eviction rejection, and same-bar EVICTED conflict
        await (async () => {
            const baseCfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
            const mixed1m1_5m2 = Object.freeze({
                ...baseCfg,
                dtfxConfigs: baseCfg.dtfxConfigs.map(c => Object.freeze({ ...c, maxActiveZones: c.zoneTimeframe === '1m' ? 1 : 2 }))
            });
            await (async () => {
                const stairWave: ML1Candle[] = [];
                let sp = 100;
                for (let i = 0; i < 300; i++) {
                    let st = 0;
                    if (i < 12) st = 1.0;
                    else if (i < 26) st = -1.2;
                    else if (i < 44) st = 1.4;
                    else st = ((i - 44) % 10) < 5 ? 0.9 : -0.45;
                    const open = sp;
                    const close = Math.max(20, open + st);
                    stairWave.push({ time: t0 + i * dt, open, high: Math.max(open, close) + 0.2, low: Math.min(open, close) - 0.2, close, volume: 120, isSynthetic: false });
                    sp = close;
                }
                const mixedArt1m = await buildCustomV51Artifacts(stairWave, mixed1m1_5m2);
                const mixedAudit1m = await V51ArtifactAuditor.audit({
                    manifestJson: mixedArt1m.manifestJson,
                    continuousCsv: mixedArt1m.continuousCsv,
                    lifecycleCsv: mixedArt1m.lifecycleCsv,
                    dtfxZoneSummaryCsv: mixedArt1m.dtfxZoneSummaryCsv,
                    representationCsv: mixedArt1m.representationCsv,
                    strategyEventsCsv: mixedArt1m.strategyEventsCsv,
                    rawCandles: stairWave,
                    pipelineConfig: mixed1m1_5m2
                });
                assert(mixedAudit1m.passed && (mixedArt1m.manifest.zoneLifecycleAccounting?.dtfxEvictedCount ?? 0) > 0,
                    'Mixed per-TF config (1m=1, 5m=2) must pass audit with 1m EVICTED zones');

                const cfg1mIs2 = Object.freeze({
                    ...baseCfg,
                    dtfxConfigs: baseCfg.dtfxConfigs.map(c => Object.freeze({ ...c, maxActiveZones: 2 }))
                });
                const resInvalid1mEvict = await V51ArtifactAuditor.audit({
                    manifestJson: mixedArt1m.manifestJson,
                    continuousCsv: mixedArt1m.continuousCsv,
                    lifecycleCsv: mixedArt1m.lifecycleCsv,
                    dtfxZoneSummaryCsv: mixedArt1m.dtfxZoneSummaryCsv,
                    representationCsv: mixedArt1m.representationCsv,
                    strategyEventsCsv: mixedArt1m.strategyEventsCsv,
                    rawCandles: stairWave,
                    pipelineConfig: cfg1mIs2
                });
                assert(!resInvalid1mEvict.passed, 'Auditor MUST reject invalid 1m EVICTED events when 1m maxActiveZones=2');
            })();

            const mixedArt5m = await buildCustomV51Artifacts(subWave, mixed1m1_5m2);
            const mixedAudit5m = await V51ArtifactAuditor.audit({
                manifestJson: mixedArt5m.manifestJson,
                continuousCsv: mixedArt5m.continuousCsv,
                lifecycleCsv: mixedArt5m.lifecycleCsv,
                dtfxZoneSummaryCsv: mixedArt5m.dtfxZoneSummaryCsv,
                representationCsv: mixedArt5m.representationCsv,
                strategyEventsCsv: mixedArt5m.strategyEventsCsv,
                rawCandles: subWave,
                pipelineConfig: mixed1m1_5m2
            });
            assert(mixedAudit5m.passed && (mixedArt5m.manifest.zoneLifecycleAccounting?.dtfxEvictedCount ?? 0) > 0,
                'Mixed per-TF config (1m=1, 5m=2) must also pass audit with 3m/5m EVICTED zones');

            // 16j: Same-bar BROKEN/MITIGATED conflicting with EVICTED
            const mLifeRows = parseCsvDocumentCRLF(mixedArt5m.lifecycleCsv);
            const mSumRows = parseCsvDocumentCRLF(mixedArt5m.dtfxZoneSummaryCsv);
            const mlC = (n: string) => mLifeRows[0].indexOf(n);
            const msC = (n: string) => mSumRows[0].indexOf(n);
            const conflictTargetIdx = mLifeRows.findIndex((r, i) =>
                i > 0 && r[mlC('source')] === 'DTFX_STRICTCBC' && (r[mlC('eventType')] === 'BROKEN' || r[mlC('eventType')] === 'MITIGATED')
            );
            assert(conflictTargetIdx > 0, 'Expected DTFX BROKEN/MITIGATED row in mixedArt5m');
            const cRow = mLifeRows[conflictTargetIdx];
            const origEvent = cRow[mlC('eventType')];
            const cZId = cRow[mlC('zoneId')];
            const cBar = Number(cRow[mlC('confirmationBaseBarIndex')]);
            const forgedConflictLife = mLifeRows.map((r, i) => i === conflictTargetIdx ? [...r] : r);
            forgedConflictLife[conflictTargetIdx][mlC('lifecycleId')] = buildV5ZoneLifecycleId(cZId, 'EVICTED', cBar);
            forgedConflictLife[conflictTargetIdx][mlC('eventType')] = 'EVICTED';
            forgedConflictLife[conflictTargetIdx][mlC('eventDirection')] = '';
            forgedConflictLife[conflictTargetIdx][mlC('zoneActivity')] = 'EVICTED';
            forgedConflictLife[conflictTargetIdx][mlC('mitigationStatus')] = 'UNMITIGATED';
            forgedConflictLife[conflictTargetIdx][mlC('isMitigated')] = 'false';
            forgedConflictLife[conflictTargetIdx][mlC('mitigatedBaseBarIndex')] = '';
            forgedConflictLife[conflictTargetIdx][mlC('mitigatedTimestamp')] = '';
            forgedConflictLife[conflictTargetIdx][mlC('mitigationDepthRaw')] = '';
            forgedConflictLife[conflictTargetIdx][mlC('bodyMitigationPrice')] = '';
            const forgedConflictSum = mSumRows.map(r => r[msC('zoneId')] === cZId ? [...r] : r);
            const csIdx = forgedConflictSum.findIndex((r, i) => i > 0 && r[msC('zoneId')] === cZId);
            forgedConflictSum[csIdx][msC('termination_reason')] = 'EVICTED';
            forgedConflictSum[csIdx][msC('mitigation_status')] = 'UNMITIGATED';
            forgedConflictSum[csIdx][msC('is_mitigated')] = 'false';
            forgedConflictSum[csIdx][msC('mitigated_base_bar_index')] = '';
            forgedConflictSum[csIdx][msC('mitigated_timestamp')] = '';
            forgedConflictSum[csIdx][msC('mitigation_depth_raw')] = '0';
            const fConfLifeCsv = forgedConflictLife.map(r => serializeCsvRecord(r)).join('\r\n');
            const fConfSumCsv = forgedConflictSum.map(r => serializeCsvRecord(r)).join('\r\n');
            const manConf = JSON.parse(mixedArt5m.manifestJson) as any;
            if (origEvent === 'BROKEN') {
                manConf.zoneLifecycleAccounting.dtfxBrokenCount -= 1;
                manConf.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCompletedBrokenBeforeBoundary -= 1;
            } else {
                manConf.zoneLifecycleAccounting.dtfxMitigatedCount -= 1;
                manConf.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCompletedMitigated -= 1;
            }
            manConf.zoneLifecycleAccounting.dtfxEvictedCount += 1;
            manConf.v5OutcomeAndCensoringAccounting.dtfxReducerSummary.zonesCensoredByEviction += 1;
            manConf.fileChecksums[mixedArt5m.fileNames.lifecycleFileName] = await sha256HexUtf8(fConfLifeCsv);
            manConf.fileChecksums[mixedArt5m.fileNames.dtfxZoneSummaryFileName] = await sha256HexUtf8(fConfSumCsv);
            const resConflict = await V51ArtifactAuditor.audit({
                manifestJson: JSON.stringify(manConf, null, 2),
                continuousCsv: mixedArt5m.continuousCsv,
                lifecycleCsv: fConfLifeCsv,
                dtfxZoneSummaryCsv: fConfSumCsv,
                representationCsv: mixedArt5m.representationCsv,
                strategyEventsCsv: mixedArt5m.strategyEventsCsv,
                rawCandles: subWave,
                pipelineConfig: mixed1m1_5m2
            });
            assert(!resConflict.passed, 'Auditor MUST reject EVICTED when candle bar broke or mitigated the zone');
        })();
    });

    smallArtifactPromise = null;
    console.log(`\nStage B Part 2 (V5.1 Export & Audit) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
    } finally {
        baselineArtifactPromise = null;
        smallArtifactPromise = null;
        InMemoryV51TestSink.clearAllBuffers();
    }
}
