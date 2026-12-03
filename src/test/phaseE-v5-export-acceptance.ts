import JSZip from 'jszip';
import { buildV5ExportArtifacts, createVerifiedV5DatasetArchive } from '../data/AIExporter';
import { exportV5ToFolderOrOpfs, type StreamingSink } from '../data/StreamingDatasetExporter';
import { V5ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import { createV5PipelineConfig } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import { createML1ZipExportRequest } from '../indicators/mlr1/integration/ML1IntegrationTypes';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import { resolveAiExportVersion } from '../index';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV5Part2Failed] ${msg}`);
}

class InMemoryTestStreamingSink implements StreamingSink {
    private readonly chunks = new Map<string, Uint8Array[]>();
    public readonly files = new Map<string, string>();
    public readonly chunkByteSizes = new Map<string, number[]>();
    public readonly opened = new Set<string>();
    public readonly closed = new Set<string>();
    private readonly decoder = new TextDecoder();
    private readonly readable: boolean;
    private readonly failAfterChunks?: { fileName: string; afterCount: number };

    public constructor(opts?: { readable?: boolean; failAfterChunks?: { fileName: string; afterCount: number } }) {
        this.readable = opts?.readable ?? true;
        this.failAfterChunks = opts?.failAfterChunks;
    }

    public async openFile(fileName: string): Promise<void> {
        this.chunks.set(fileName, []);
        this.chunkByteSizes.set(fileName, []);
        this.opened.add(fileName);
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
            const content = this.files.get(fileName);
            if (content === undefined) throw new Error(`File not found in sink: ${fileName}`);
            return content;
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
    console.log('🧪 Starting Step 3B Part 2 (V5 Export & Streaming) Suite');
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

    await runTest('1. Batch buildV5ExportArtifacts + explicit 5-entry ZIP verification + ML1IntegrationTypes V5', async () => {
        const buf = toFloat64Buffer(wave);
        const batch = await buildV5ExportArtifacts({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, buildTimestamp: 1_700_000_000_000
        });
        assert(batch.auditResult.passed && batch.manifest.datasetVersion === 5, 'Batch V5 export audit failed');

        const zipReq = createML1ZipExportRequest(batch.manifest, 'MODEL_INPUTS');
        assert(zipReq.datasetRef.datasetVersion === 5, 'ML1IntegrationTypes must accept V5 manifest');

        const zipBytes = await createVerifiedV5DatasetArchive({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, buildTimestamp: 1_700_000_000_000
        });
        const reopened = await JSZip.loadAsync(zipBytes);
        const expectedEntries: Array<[string, string]> = [
            [batch.fileNames.continuousFileName, batch.continuousCsv],
            [batch.fileNames.lifecycleFileName, batch.lifecycleCsv],
            [batch.fileNames.representationFileName, batch.representationCsv],
            [batch.fileNames.strategyEventsFileName, batch.strategyEventsCsv],
            [batch.fileNames.manifestFileName, batch.manifestJson]
        ];
        for (const [name, expectedContent] of expectedEntries) {
            const entry = reopened.file(name);
            assert(entry !== null, `Missing ZIP entry '${name}'`);
            assert(await entry.async('string') === expectedContent, `ZIP byte mismatch on '${name}'`);
        }
    });

    await runTest('2. Contiguous 1500-bar Batch vs Streaming (513-byte mid-line chunks) parity & full streamed audit', async () => {
        const buf = toFloat64Buffer(wave);
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const batch = await buildV5ExportArtifacts({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            requireContiguous: true, buildTimestamp: 1_700_000_000_000
        });

        const sink = new InMemoryTestStreamingSink({ readable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf,
            symbol: 'SOLUSDT',
            interval: '1m',
            intervalMs: dt,
            sink,
            requireContiguous: true,
            chunkSizeBytes: 513, // odd byte boundary guarantees mid-line record splitting across chunks
            yieldIntervalCandles: 123,
            buildTimestamp: 1_700_000_000_000
        });

        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', `Expected full streaming audit pass, got ${streamRes.auditStatus}`);
        const contSizes = sink.chunkByteSizes.get(batch.fileNames.continuousFileName)!;
        assert(contSizes.length > 5 && contSizes.every(sz => sz <= 513) && contSizes.slice(0, -1).every(sz => sz === 513),
            'Streaming writer must emit exact <= 513-byte chunks (mid-line splits)');

        assert(sink.files.get(batch.fileNames.continuousFileName) === batch.continuousCsv, 'Streaming Continuous byte mismatch');
        assert(sink.files.get(batch.fileNames.lifecycleFileName) === batch.lifecycleCsv, 'Streaming Lifecycle byte mismatch');
        assert(sink.files.get(batch.fileNames.representationFileName) === batch.representationCsv, 'Streaming Representation byte mismatch');
        assert(sink.files.get(batch.fileNames.strategyEventsFileName) === batch.strategyEventsCsv, 'Streaming StrategyEvents byte mismatch');
        assert(sink.files.get(batch.fileNames.manifestFileName) === batch.manifestJson, 'Streaming Manifest JSON mismatch');
        assert(JSON.stringify(streamRes.fileChecksums) === JSON.stringify(batch.fileChecksums), 'Streaming SHA-256 mismatch');

        const explicitStreamAudit = await V5ArtifactAuditor.audit({
            manifestJson: sink.files.get(batch.fileNames.manifestFileName)!,
            continuousCsv: sink.files.get(batch.fileNames.continuousFileName)!,
            lifecycleCsv: sink.files.get(batch.fileNames.lifecycleFileName)!,
            representationCsv: sink.files.get(batch.fileNames.representationFileName)!,
            strategyEventsCsv: sink.files.get(batch.fileNames.strategyEventsFileName)!,
            rawCandles: wave,
            pipelineConfig: cfg
        });
        assert(explicitStreamAudit.passed, `Explicit streamed audit failed: ${explicitStreamAudit.remarks.join('; ')}`);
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
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            sink, requireContiguous: false, chunkSizeBytes: 1024, yieldIntervalCandles: 150, buildTimestamp: 1_700_000_000_000
        });

        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Gapped streaming audit must pass');
        assert(JSON.stringify(streamRes.fileChecksums) === JSON.stringify(batch.fileChecksums), 'Gapped checksum mismatch');
        assert(sink.files.get(batch.fileNames.continuousFileName) === batch.continuousCsv &&
            sink.files.get(batch.fileNames.lifecycleFileName) === batch.lifecycleCsv &&
            sink.files.get(batch.fileNames.representationFileName) === batch.representationCsv &&
            sink.files.get(batch.fileNames.strategyEventsFileName) === batch.strategyEventsCsv &&
            sink.files.get(batch.fileNames.manifestFileName) === batch.manifestJson,
            'Gapped Streaming vs Batch byte mismatch');

        const streamAudit = await V5ArtifactAuditor.audit({
            manifestJson: sink.files.get(batch.fileNames.manifestFileName)!,
            continuousCsv: sink.files.get(batch.fileNames.continuousFileName)!,
            lifecycleCsv: sink.files.get(batch.fileNames.lifecycleFileName)!,
            representationCsv: sink.files.get(batch.fileNames.representationFileName)!,
            strategyEventsCsv: sink.files.get(batch.fileNames.strategyEventsFileName)!,
            rawCandles: gapped,
            pipelineConfig: cfg
        });
        assert(streamAudit.passed, `Gapped streamed audit failed: ${streamAudit.remarks.join('; ')}`);
    });

    await runTest('4. Write-only sink distinguishes checksum validation from full audit & rejects requireFullAudit=true', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 300));
        const writeOnly = new InMemoryTestStreamingSink({ readable: false });
        const res = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            sink: writeOnly, requireContiguous: false, buildTimestamp: 1_700_000_000_000
        });
        assert(res.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY', 'Write-only sink must not claim full artifact audit');

        let threw = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: new InMemoryTestStreamingSink({ readable: false }),
                requireContiguous: false,
                requireFullAudit: true
            });
        } catch { threw = true; }
        assert(threw, 'requireFullAudit=true must reject write-only sink');
    });

    await runTest('5. Streaming writeChunk failure closes all opened files & never writes Manifest.json', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 400));
        const failingSink = new InMemoryTestStreamingSink({
            readable: true,
            failAfterChunks: { fileName: 'MLR1_SOLUSDT_1m_V5_Continuous_Observations.csv', afterCount: 3 }
        });
        let threw = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: failingSink, chunkSizeBytes: 512, yieldIntervalCandles: 100
            });
        } catch { threw = true; }
        assert(threw, 'Failing sink must throw');
        assert(failingSink.opened.size > 0 && Array.from(failingSink.opened).every(f => failingSink.closed.has(f)),
            'Every opened file handle must be closed on failure');
        assert(!failingSink.files.has('MLR1_SOLUSDT_1m_V5_Manifest.json'),
            'Partial failed export must never write Manifest.json');
    });

    await runTest('6. UI version selector routing (V5 default, V4 preserved, invalid falls back to V5)', async () => {
        assert(resolveAiExportVersion('5') === 5, 'Explicit 5 must route to V5');
        assert(resolveAiExportVersion('4') === 4, 'Explicit 4 must route to V4');
        assert(resolveAiExportVersion(undefined) === 5 && resolveAiExportVersion(null) === 5 && resolveAiExportVersion('99') === 5,
            'Missing/invalid selector value must default safely to V5');
        if (typeof document !== 'undefined') {
            const sel = document.getElementById('select-ai-dataset-version') as HTMLSelectElement | null;
            const mtfChk = document.getElementById('check-ai-v4-3m5m-mtf');
            const dtfxChks = document.querySelectorAll('.ai-v4-dtfx-tf');
            if (sel) {
                assert(resolveAiExportVersion(sel.value) === 5, 'DOM default must resolve to V5');
                assert(mtfChk !== null && dtfxChks.length === 3, 'V4 DOM controls must remain intact');
            }
        }
    });

    console.log(`\nStep 3B Part 2 (V5 Export & Streaming) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
