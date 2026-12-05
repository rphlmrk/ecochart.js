import type { DatasetManifest } from '../indicators/mlr1/dataset/DatasetManifest';
import {
    MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION,
    MLR1_V5_1_REPRESENTATION_SCHEMA_VERSION,
    MLR1_V5_MODEL_INPUT_SCHEMA_VERSION,
    MLR1_V5_REPRESENTATION_SCHEMA_VERSION
} from '../indicators/mlr1/dataset/DatasetSchema';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import {
    createML1ZipExportRequest,
    validateML1ExportRequest,
    validateML1ExportRequestAgainstManifest
} from '../indicators/mlr1/integration/ML1IntegrationTypes';
import { buildV4ExportArtifacts, buildV51ExportArtifacts, buildV5ExportArtifacts } from '../data/AIExporter';
import {
    exportV51ToFolderOrOpfs,
    exportV5ToFolderOrOpfs,
    type StreamingSink
} from '../data/StreamingDatasetExporter';
import { resolveAiExportVersion } from '../data/AIExportVersion';
import { parseCsvDocumentCRLF, serializeCsvRecord } from '../indicators/mlr1/pipeline/V3ArtifactAuditor';
import { V51ArtifactAuditor, V5ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import {
    assertUniqueColumns,
    formatV51RepresentationRow,
    getV51FileNames,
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
    type V51CandidateOutcomeRow,
    type V51RepresentationRow,
    type V5ZoneLifecycleRecord
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';
import {
    createV51PipelineConfig,
    V5DtfxZoneLifecycleReducer,
    V5PipelineRunner
} from '../indicators/mlr1/pipeline/V5PipelineEngine';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV51ExportFailed] ${msg}`);
}

class InMemoryV51TestSink implements StreamingSink {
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
        }
    };

    const t0 = Date.UTC(2026, 9, 15, 0, 0, 0);
    const dt = 60_000;
    const wave = makeWaveCandles(1500, t0, dt);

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
        const gapped = [...wave.slice(0, 700), ...wave.slice(702, 1500)];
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
        const cfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const batch = await buildV51ExportArtifacts({
            rawCandleBuffer: buf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: true,
            buildTimestamp: 1_700_000_000_000
        });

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

        const explicit = await V51ArtifactAuditor.audit({
            manifestJson: sink.files.get(batch.fileNames.manifestFileName)!,
            continuousCsv: sink.files.get(batch.fileNames.continuousFileName)!,
            lifecycleCsv: sink.files.get(batch.fileNames.lifecycleFileName)!,
            dtfxZoneSummaryCsv: sink.files.get(batch.fileNames.dtfxZoneSummaryFileName)!,
            representationCsv: sink.files.get(batch.fileNames.representationFileName)!,
            strategyEventsCsv: sink.files.get(batch.fileNames.strategyEventsFileName)!,
            rawCandles: wave,
            pipelineConfig: cfg
        });
        assert(explicit.passed, `Explicit V5.1 audit failed: ${explicit.remarks.join('; ')}`);
    });

    await runTest('9. Gapped (requireContiguous=false) V5.1 Batch vs Streaming parity & GAP_RESET preservation', async () => {
        const gapped = [...wave.slice(0, 800), ...wave.slice(802, 1500)];
        const buf = toFloat64Buffer(gapped);
        const cfg = createV51PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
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

        const explicit = await V51ArtifactAuditor.audit({
            manifestJson: batch.manifestJson,
            continuousCsv: batch.continuousCsv,
            lifecycleCsv: batch.lifecycleCsv,
            dtfxZoneSummaryCsv: batch.dtfxZoneSummaryCsv,
            representationCsv: batch.representationCsv,
            strategyEventsCsv: batch.strategyEventsCsv,
            rawCandles: gapped,
            pipelineConfig: cfg,
            allowGaps: true
        });
        assert(explicit.passed, `Explicit gapped audit failed: ${explicit.remarks.join('; ')}`);
    });

    await runTest('10. V51ArtifactAuditor rejects wick-only & delayed MITIGATED tampering even with recomputed SHA-256s', async () => {
        const batch = await buildV51ExportArtifacts({
            rawCandleBuffer: toFloat64Buffer(wave),
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: true,
            buildTimestamp: 1_700_000_000_000
        });

        // 10a: Wick-only or non-mitigated bar forged as MITIGATED
        const sumRows = parseCsvDocumentCRLF(batch.dtfxZoneSummaryCsv);
        const sHdr = sumRows[0];
        const colIdx = (name: string) => sHdr.indexOf(name);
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

        const lifeRows = parseCsvDocumentCRLF(batch.lifecycleCsv);
        const lHdr = lifeRows[0];
        const lCol = (name: string) => lHdr.indexOf(name);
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
            rawCandles: wave
        });
        assert(!auditRes.passed, 'Auditor MUST reject forged MITIGATED event on non-body-mitigated candle even with valid checksums & manifest totals');

        // 10b: Delayed MITIGATED (shift an authentic MITIGATED zone to a later bar that ALSO satisfies body-fib05 without breaking)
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
            for (let later = mBar + 1; later < Math.min(wave.length, mBar + 30); later++) {
                const cLater = wave[later];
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
        const delayedTs = wave[delayedBar].time;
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
            rawCandles: wave
        });
        assert(!resDelayed.passed, 'Auditor MUST reject delayed MITIGATED event where an earlier bar already body-mitigated');
    });

    await runTest('11. V51ArtifactAuditor rejects tampered DtfxZoneSummary, StrategyEvents outcomes, causal counts & omitted lifecycle events', async () => {
        const batch = await buildV51ExportArtifacts({
            rawCandleBuffer: toFloat64Buffer(wave),
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: true,
            buildTimestamp: 1_700_000_000_000
        });

        // 11a: Tamper mitigation_depth_raw on DtfxZoneSummary row + recompute SHA-256
        const sumRows = parseCsvDocumentCRLF(batch.dtfxZoneSummaryCsv);
        const sHdr = sumRows[0];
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
            rawCandles: wave
        });
        assert(!resSum.passed, 'Auditor MUST reject tampered DtfxZoneSummary mitigation_depth_raw with updated SHA-256');

        // 11b: Tamper v5_historical_mitigated_demand_count in BOTH Representation + StrategyEvents + recompute SHA-256s
        const repRows = parseCsvDocumentCRLF(batch.representationCsv);
        const evRows = parseCsvDocumentCRLF(batch.strategyEventsCsv);
        assert(repRows.length > 1 && evRows.length > 1, 'Expected candidate rows');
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
            rawCandles: wave
        });
        assert(!resRep.passed, 'Auditor MUST reject tampered causal mitigation count even when SHA-256s are recomputed');

        // 11c: Tamper DtfxZoneSummary zoneTop & fib05 + recompute SHA-256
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
            rawCandles: wave
        });
        assert(!resGeom.passed, 'Auditor MUST reject tampered DtfxZoneSummary geometry with updated SHA-256');

        // 11d: Tamper StrategyEvents net_r_60 outcome on an uncensored row + recompute SHA-256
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
            rawCandles: wave
        });
        assert(!resOut.passed, 'Auditor MUST reject tampered StrategyEvents net_r_60 even with recomputed SHA-256');

        // 11e: Drop a DTFX RETESTED lifecycle event consistently from Lifecycle + Manifest + recompute SHA-256 -> Behavioral replay catches omission
        const lifeRows = parseCsvDocumentCRLF(batch.lifecycleCsv);
        const lEventIdx = lifeRows[0].indexOf('eventType');
        const lSourceIdx = lifeRows[0].indexOf('source');
        const dropIdx = lifeRows.findIndex((r, idx) => idx > 0 && r[lSourceIdx] === 'DTFX_STRICTCBC' && r[lEventIdx] === 'RETESTED');
        if (dropIdx > 0) {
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
                rawCandles: wave
            });
            assert(!resOmit.passed, 'Behavioral teacher replay MUST catch omitted DTFX RETESTED lifecycle event even with updated manifest counts & SHA-256');
        }

        // 11f: Alter a PHL lifecycle field (zoneTop) + recompute SHA-256 -> full all-field behavioral replay must reject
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
            rawCandles: wave
        });
        assert(!resPhlLife.passed, 'Auditor MUST reject altered PHL lifecycle zoneTop even with recomputed SHA-256');

        // 11g: Alter tierA_sma_20_dist_atr in BOTH Representation & StrategyEvents + recompute SHA-256s -> full V5PipelineRunner replay must reject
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
            rawCandles: wave
        });
        assert(!resSma.passed, 'Auditor MUST reject altered tierA_sma_20_dist_atr in BOTH Representation & StrategyEvents even with recomputed SHA-256s');

        // 11h: Alter dtfxReducerSummary.zonesWithRetestInteractionCount while leaving zoneLifecycleAccounting untouched -> must reject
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
            rawCandles: wave
        });
        assert(!resRetest.passed, 'Auditor MUST reject altered dtfxReducerSummary.zonesWithRetestInteractionCount while zoneLifecycleAccounting is untouched');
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

    await runTest('13. ML1IntegrationTypes accepts clean V5.0 & V5.1, rejects mixed schemas, and UI routes V5 -> V5.1 streaming', async () => {
        const subBuf = toFloat64Buffer(wave.slice(0, 350));
        const v50 = await buildV5ExportArtifacts({
            rawCandleBuffer: subBuf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: false,
            buildTimestamp: 1_700_000_000_000
        });
        const v51 = await buildV51ExportArtifacts({
            rawCandleBuffer: subBuf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: false,
            buildTimestamp: 1_700_000_000_000
        });

        const req50 = createML1ZipExportRequest(v50.manifest, 'MODEL_INPUTS');
        const req51 = createML1ZipExportRequest(v51.manifest, 'MODEL_INPUTS');
        validateML1ExportRequest(req50);
        validateML1ExportRequest(req51);
        validateML1ExportRequestAgainstManifest(req50, v50.manifest);
        validateML1ExportRequestAgainstManifest(req51, v51.manifest);
        assert(
            req50.schemaVersion === MLR1_V5_MODEL_INPUT_SCHEMA_VERSION &&
            req51.schemaVersion === MLR1_V5_1_MODEL_INPUT_SCHEMA_VERSION,
            'Schema versions must match V5.0 and V5.1 respectively'
        );

        // Mixed V5.0 / V5.1 manifest schema pair must throw
        const mixedManifest: DatasetManifest = {
            ...v51.manifest,
            representationSchemaVersion: MLR1_V5_REPRESENTATION_SCHEMA_VERSION,
            buildConfig: {
                ...v51.manifest.buildConfig,
                representationSchemaVersion: MLR1_V5_REPRESENTATION_SCHEMA_VERSION
            }
        };
        let mixedThrew = false;
        try {
            createML1ZipExportRequest(mixedManifest, 'MODEL_INPUTS');
        } catch {
            mixedThrew = true;
        }
        assert(mixedThrew, 'Mixed V5.0/V5.1 schema pair must be rejected by createML1ZipExportRequest');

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
        assert(resolveAiExportVersion('5') === 5 && resolveAiExportVersion('4') === 4, 'AIExportVersion routing check');
    });

    await runTest('14. Regression guard: V5.0 batch/streaming & V4 batch artifacts remain intact and pass audits', async () => {
        const subWave = wave.slice(0, 400);
        const subBuf = toFloat64Buffer(subWave);
        const v50Batch = await buildV5ExportArtifacts({
            rawCandleBuffer: subBuf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            requireContiguous: false,
            buildTimestamp: 1_700_000_000_000
        });
        assert(v50Batch.auditResult.passed, 'V5.0 batch regression failed');

        const v50Sink = new InMemoryV51TestSink({ readable: true, deletable: true });
        const v50Stream = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: subBuf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            sink: v50Sink,
            requireContiguous: false,
            requireFullAudit: true,
            buildTimestamp: 1_700_000_000_000
        });
        assert(v50Stream.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED' && v50Sink.files.size === 5,
            'V5.0 streaming regression must still produce 5 files & pass audit');

        const v50Explicit = await V5ArtifactAuditor.audit({
            manifestJson: v50Batch.manifestJson,
            continuousCsv: v50Batch.continuousCsv,
            lifecycleCsv: v50Batch.lifecycleCsv,
            representationCsv: v50Batch.representationCsv,
            strategyEventsCsv: v50Batch.strategyEventsCsv,
            rawCandles: subWave
        });
        assert(v50Explicit.passed, 'V5.0 auditor regression failed');

        const v4Batch = await buildV4ExportArtifacts({
            rawCandleBuffer: subBuf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            buildTimestamp: 1_700_000_000_000
        });
        assert(v4Batch.manifest.datasetVersion === 4 && v4Batch.auditResult.passed, 'V4 batch regression failed');
    });

    console.log(`\nStage B Part 2 (V5.1 Export & Audit) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
