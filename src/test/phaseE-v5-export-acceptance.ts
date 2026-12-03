import { buildV5ExportArtifacts } from '../data/AIExporter';
import { exportV5ToFolderOrOpfs, type StreamingSink } from '../data/StreamingDatasetExporter';
import { V5ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import { createV5PipelineConfig } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import { createML1ZipExportRequest } from '../indicators/mlr1/integration/ML1IntegrationTypes';
import { resolveAiExportVersion } from '../data/AIExportVersion';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV5Part2Failed] ${msg}`);
}

class InMemoryTestStreamingSink implements StreamingSink {
    private readonly chunks = new Map<string, Uint8Array[]>();
    public readonly files = new Map<string, string>();
    public readonly chunkByteSizes = new Map<string, number[]>();
    public readonly openOrder: string[] = [];
    public readonly closeOrder: string[] = [];
    public readonly opened = new Set<string>();
    public readonly closed = new Set<string>();
    public readonly deleted = new Set<string>();
    private readonly decoder = new TextDecoder();
    private readonly readable: boolean;
    private readonly deletable: boolean;
    private readonly failAfterChunks?: { fileName: string; afterCount: number };

    public constructor(opts?: { readable?: boolean; deletable?: boolean; failAfterChunks?: { fileName: string; afterCount: number } }) {
        this.readable = opts?.readable ?? true;
        this.deletable = opts?.deletable ?? true;
        this.failAfterChunks = opts?.failAfterChunks;
    }

    public async openFile(fileName: string): Promise<void> {
        this.chunks.set(fileName, []);
        this.chunkByteSizes.set(fileName, []);
        this.opened.add(fileName);
        this.openOrder.push(fileName);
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
        this.closed.add(fileName);
        this.closeOrder.push(fileName);
        const arr = this.chunks.get(fileName)!;
        const total = arr.reduce((s, c) => s + c.length, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of arr) { merged.set(c, off); off += c.length; }
        this.files.set(fileName, this.decoder.decode(merged));
    }

    public get readFile(): ((fileName: string) => Promise<string>) | undefined {
        if (!this.readable) return undefined;
        return async (fileName: string) => {
            if (!this.closed.has(fileName)) throw new Error(`Cannot read unclosed file '${fileName}'`);
            const content = this.files.get(fileName);
            if (content === undefined) throw new Error(`File not found in sink: ${fileName}`);
            return content;
        };
    }

    public get deleteFile(): ((fileName: string) => Promise<void>) | undefined {
        if (!this.deletable) return undefined;
        return async (fileName: string) => {
            this.deleted.add(fileName);
            this.files.delete(fileName);
            this.chunks.delete(fileName);
        };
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

export async function runPhaseEV5ExportAcceptanceTests(): Promise<boolean> {
    console.log('\n======================================================');
    console.log('🧪 Starting Step 3B Part 2 (V5 Streaming Export) Suite');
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

    await runTest('1. V5 streaming export creates all 5 files (no ZIP), writes Manifest strictly LAST & passes ML1IntegrationTypes', async () => {
        const buf = toFloat64Buffer(wave);
        const sink = new InMemoryTestStreamingSink({ readable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink, buildTimestamp: 1_700_000_000_000
        });
        assert(streamRes.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY',
            'Default production streaming must use bounded-memory checksum/manifest validation (not full read-back)');
        assert(sink.files.size === 5, 'Expected 5 streamed files (4 CSVs + Manifest)');
        assert(sink.openOrder[sink.openOrder.length - 1] === streamRes.fileNames.manifestFileName,
            'Manifest.json must be opened strictly AFTER all 4 CSVs');
        assert(sink.closeOrder.slice(0, 4).every(f => f !== streamRes.fileNames.manifestFileName),
            'All 4 CSVs must close before Manifest.json opens/closes');

        const req = createML1ZipExportRequest(streamRes.manifest, 'MODEL_INPUTS');
        assert(req.datasetRef.datasetVersion === 5, 'ML1IntegrationTypes must accept streamed V5 manifest');
    });

    await runTest('2. Contiguous 1500-bar Batch vs Streaming parity, mid-line chunk-split proof & explicit full audit', async () => {
        const buf = toFloat64Buffer(wave);
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const batch = await buildV5ExportArtifacts({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            requireContiguous: true, buildTimestamp: 1_700_000_000_000
        });

        const sink = new InMemoryTestStreamingSink({ readable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink,
            requireContiguous: true, chunkSizeBytes: 513, yieldIntervalCandles: 123,
            requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });
        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Expected FULL_ARTIFACT_AUDIT_PASSED');

        // Mathematical proof that at least one chunk boundary split a CSV row mid-line
        const contSizes = sink.chunkByteSizes.get(batch.fileNames.continuousFileName)!;
        assert(contSizes.length > 5 && contSizes.slice(0, -1).every(sz => sz === 513), 'Chunks must be exact 513 bytes');
        const contBytes = new TextEncoder().encode(batch.continuousCsv);
        const lineBoundaryOffsets = new Set<number>();
        for (let b = 0; b < contBytes.length - 1; b++) {
            if (contBytes[b] === 13 && contBytes[b + 1] === 10) {
                lineBoundaryOffsets.add(b);
                lineBoundaryOffsets.add(b + 2);
            }
        }
        let sawMidLineSplit = false;
        let cum = 0;
        for (let c = 0; c < contSizes.length - 1; c++) {
            cum += contSizes[c];
            if (!lineBoundaryOffsets.has(cum)) { sawMidLineSplit = true; break; }
        }
        assert(sawMidLineSplit, 'Expected at least one chunk boundary strictly inside a CSV row');

        assert(sink.files.get(batch.fileNames.continuousFileName) === batch.continuousCsv, 'Continuous byte mismatch');
        assert(sink.files.get(batch.fileNames.lifecycleFileName) === batch.lifecycleCsv, 'Lifecycle byte mismatch');
        assert(sink.files.get(batch.fileNames.representationFileName) === batch.representationCsv, 'Representation byte mismatch');
        assert(sink.files.get(batch.fileNames.strategyEventsFileName) === batch.strategyEventsCsv, 'StrategyEvents byte mismatch');
        assert(sink.files.get(batch.fileNames.manifestFileName) === batch.manifestJson, 'Manifest JSON mismatch');
        assert(JSON.stringify(streamRes.fileChecksums) === JSON.stringify(batch.fileChecksums), 'SHA-256 mismatch');

        const explicitAudit = await V5ArtifactAuditor.audit({
            manifestJson: sink.files.get(batch.fileNames.manifestFileName)!,
            continuousCsv: sink.files.get(batch.fileNames.continuousFileName)!,
            lifecycleCsv: sink.files.get(batch.fileNames.lifecycleFileName)!,
            representationCsv: sink.files.get(batch.fileNames.representationFileName)!,
            strategyEventsCsv: sink.files.get(batch.fileNames.strategyEventsFileName)!,
            rawCandles: wave, pipelineConfig: cfg
        });
        assert(explicitAudit.passed, `Explicit streamed audit failed: ${explicitAudit.remarks.join('; ')}`);
    });

    await runTest('3. Gapped (requireContiguous=false) Batch vs Streaming parity, checksum parity & full streamed audit', async () => {
        const gapped = [...wave.slice(0, 800), ...wave.slice(802, 1500)];
        const buf = toFloat64Buffer(gapped);
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const batch = await buildV5ExportArtifacts({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            requireContiguous: false, buildTimestamp: 1_700_000_000_000
        });
        assert(batch.manifest.missingDataStats.missingIntervalCount === 2 && batch.auditResult.passed, 'Gapped batch audit failed');

        const sink = new InMemoryTestStreamingSink({ readable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink,
            requireContiguous: false, chunkSizeBytes: 1024, yieldIntervalCandles: 150,
            requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });

        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Gapped streamed audit must pass');
        assert(JSON.stringify(streamRes.fileChecksums) === JSON.stringify(batch.fileChecksums), 'Gapped checksum mismatch');
        assert(sink.files.get(batch.fileNames.continuousFileName) === batch.continuousCsv &&
            sink.files.get(batch.fileNames.lifecycleFileName) === batch.lifecycleCsv &&
            sink.files.get(batch.fileNames.representationFileName) === batch.representationCsv &&
            sink.files.get(batch.fileNames.strategyEventsFileName) === batch.strategyEventsCsv &&
            sink.files.get(batch.fileNames.manifestFileName) === batch.manifestJson,
            'Gapped Streaming vs Batch byte mismatch');

        const explicitAudit = await V5ArtifactAuditor.audit({
            manifestJson: sink.files.get(batch.fileNames.manifestFileName)!,
            continuousCsv: sink.files.get(batch.fileNames.continuousFileName)!,
            lifecycleCsv: sink.files.get(batch.fileNames.lifecycleFileName)!,
            representationCsv: sink.files.get(batch.fileNames.representationFileName)!,
            strategyEventsCsv: sink.files.get(batch.fileNames.strategyEventsFileName)!,
            rawCandles: gapped, pipelineConfig: cfg
        });
        assert(explicitAudit.passed, `Gapped explicit audit failed: ${explicitAudit.remarks.join('; ')}`);
    });

    await runTest('4. Write-only sink reports checksum-only status & rejects requireFullAudit=true', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 300));
        const writeOnly = new InMemoryTestStreamingSink({ readable: false });
        const res = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            sink: writeOnly, requireContiguous: false, buildTimestamp: 1_700_000_000_000
        });
        assert(res.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY', 'Write-only sink must report checksum/manifest validation only');

        let threw = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: new InMemoryTestStreamingSink({ readable: false }),
                requireContiguous: false, requireFullAudit: true
            });
        } catch { threw = true; }
        assert(threw, 'requireFullAudit=true must reject write-only sink');
    });

    await runTest('5. Failure during CSV OR Manifest write closes handles & deletes partial manifest/CSVs', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 400));
        // 5a. Mid-CSV failure
        const failCsvSink = new InMemoryTestStreamingSink({
            readable: true, deletable: true,
            failAfterChunks: { fileName: 'MLR1_SOLUSDT_1m_V5_Continuous_Observations.csv', afterCount: 3 }
        });
        let threwCsv = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: failCsvSink, chunkSizeBytes: 512, yieldIntervalCandles: 100
            });
        } catch { threwCsv = true; }
        assert(threwCsv && Array.from(failCsvSink.opened).every(f => failCsvSink.closed.has(f) && failCsvSink.deleted.has(f)) &&
            !failCsvSink.files.has('MLR1_SOLUSDT_1m_V5_Manifest.json'),
            'Mid-CSV failure must close and delete all partial files without Manifest');

        // 5b. Failure DURING Manifest.json writeChunk
        const failManifestSink = new InMemoryTestStreamingSink({
            readable: true, deletable: true,
            failAfterChunks: { fileName: 'MLR1_SOLUSDT_1m_V5_Manifest.json', afterCount: 1 }
        });
        let threwMan = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: failManifestSink, chunkSizeBytes: 512, yieldIntervalCandles: 100
            });
        } catch { threwMan = true; }
        assert(threwMan && failManifestSink.closed.has('MLR1_SOLUSDT_1m_V5_Manifest.json') &&
            failManifestSink.deleted.has('MLR1_SOLUSDT_1m_V5_Manifest.json') &&
            !failManifestSink.files.has('MLR1_SOLUSDT_1m_V5_Manifest.json'),
            'Manifest write failure must close and delete partial Manifest.json');
    });

    await runTest('6. Pure AIExportVersion routing (V5 default, V4 preserved, zero index.ts import)', async () => {
        assert(resolveAiExportVersion('5') === 5, '5 must route to V5');
        assert(resolveAiExportVersion('4') === 4, '4 must route to V4');
        assert(resolveAiExportVersion(undefined) === 5 && resolveAiExportVersion(null) === 5 && resolveAiExportVersion('invalid') === 5,
            'Missing/invalid values must route to V5');
        if (typeof document !== 'undefined') {
            const sel = document.getElementById('select-ai-dataset-version') as HTMLSelectElement | null;
            const mtfChk = document.getElementById('check-ai-v4-3m5m-mtf');
            const dtfxChks = document.querySelectorAll('.ai-v4-dtfx-tf');
            if (sel) {
                assert(resolveAiExportVersion(sel.value) === 5 && mtfChk !== null && dtfxChks.length === 3,
                    'UI DOM controls mismatch');
            }
        }
    });

    console.log(`\nStep 3B Part 2 (V5 Streaming Export) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
