import { buildV5ExportArtifacts } from '../data/AIExporter';
import { exportV5ToFolderOrOpfs, type StreamingSink } from '../data/StreamingDatasetExporter';
import { V5ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import { createV5PipelineConfig } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import { createML1ZipExportRequest } from '../indicators/mlr1/integration/ML1IntegrationTypes';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';

function assert(condition: boolean, msg: string): asserts condition {
    if (!condition) throw new Error(`[PhaseEV5Part2Failed] ${msg}`);
}

class InMemoryTestStreamingSink implements StreamingSink {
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
        for (const c of arr) { merged.set(c, off); off += c.length; }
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

    await runTest('1. V5 streaming export writes 5 files (no ZIP), closes all 4 CSVs before Manifest opens & passes ML1IntegrationTypes', async () => {
        const buf = toFloat64Buffer(wave);
        const sink = new InMemoryTestStreamingSink({ readable: true, deletable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink, buildTimestamp: 1_700_000_000_000
        });
        assert(streamRes.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY',
            'Default streaming must use bounded-memory checksum/manifest validation');
        assert(sink.readAttempts === 0, 'Default streaming must not read CSV files back into RAM');
        assert(sink.files.size === 5, 'Expected 5 streamed files (4 CSVs + Manifest)');

        const manOpenIdx = sink.lifecycleLog.indexOf(`OPEN:${streamRes.fileNames.manifestFileName}`);
        for (const csvName of [
            streamRes.fileNames.continuousFileName,
            streamRes.fileNames.lifecycleFileName,
            streamRes.fileNames.representationFileName,
            streamRes.fileNames.strategyEventsFileName
        ]) {
            const csvCloseIdx = sink.lifecycleLog.indexOf(`CLOSE:${csvName}`);
            assert(csvCloseIdx >= 0 && manOpenIdx > csvCloseIdx, `${csvName} must close BEFORE Manifest.json opens`);
        }

        const req = createML1ZipExportRequest(streamRes.manifest, 'MODEL_INPUTS');
        assert(req.datasetRef.datasetVersion === 5, 'ML1IntegrationTypes must accept streamed V5 manifest');
    });

    await runTest('2. Contiguous 1500-bar Batch vs Streaming parity, mid-line (excl. CRLF) chunk proof, chunked Manifest & full audit', async () => {
        const buf = toFloat64Buffer(wave);
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: true });
        const batch = await buildV5ExportArtifacts({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            requireContiguous: true, buildTimestamp: 1_700_000_000_000
        });

        const sink = new InMemoryTestStreamingSink({ readable: true, deletable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink,
            requireContiguous: true, chunkSizeBytes: 513, yieldIntervalCandles: 123,
            requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });
        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Expected FULL_ARTIFACT_AUDIT_PASSED');

        const contSizes = sink.chunkByteSizes.get(batch.fileNames.continuousFileName)!;
        const manSizes = sink.chunkByteSizes.get(batch.fileNames.manifestFileName)!;
        assert(contSizes.length > 5 && contSizes.every(sz => sz <= 513) && contSizes.slice(0, -1).every(sz => sz === 513),
            'Continuous chunks must obey exact 513-byte limit');
        assert(manSizes.length >= 1 && manSizes.every(sz => sz <= 513), 'Manifest chunks must respect 513-byte limit');

        // Exact CRLF boundary set (b, b+1, b+2) so splitting inside \r\n is NOT miscounted as mid-row!
        const contBytes = new TextEncoder().encode(batch.continuousCsv);
        const lineBoundaryOffsets = new Set<number>();
        for (let b = 0; b < contBytes.length - 1; b++) {
            if (contBytes[b] === 13 && contBytes[b + 1] === 10) {
                lineBoundaryOffsets.add(b);
                lineBoundaryOffsets.add(b + 1);
                lineBoundaryOffsets.add(b + 2);
            }
        }
        let sawMidRowSplit = false;
        let cum = 0;
        for (let c = 0; c < contSizes.length - 1; c++) {
            cum += contSizes[c];
            if (!lineBoundaryOffsets.has(cum)) { sawMidRowSplit = true; break; }
        }
        assert(sawMidRowSplit, 'Expected at least one chunk boundary strictly inside a CSV row (not on \\r or \\n)');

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

    await runTest('3. Gapped (requireContiguous=false) Batch vs Streaming parity, manifest gap stats & full streamed audit', async () => {
        const gapped = [...wave.slice(0, 800), ...wave.slice(802, 1500)];
        const buf = toFloat64Buffer(gapped);
        const cfg = createV5PipelineConfig({ symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, requireContiguous: false });
        const batch = await buildV5ExportArtifacts({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            requireContiguous: false, buildTimestamp: 1_700_000_000_000
        });
        assert(batch.manifest.missingDataStats.missingIntervalCount === 2 &&
            batch.manifest.v5PipelineSettings?.requireContiguous === false &&
            batch.auditResult.passed, 'Gapped batch audit failed');

        const sink = new InMemoryTestStreamingSink({ readable: true, deletable: true });
        const streamRes = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt, sink,
            requireContiguous: false, chunkSizeBytes: 1024, yieldIntervalCandles: 150,
            requireFullAudit: true, buildTimestamp: 1_700_000_000_000
        });

        assert(streamRes.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Gapped streamed audit must pass');
        assert(streamRes.manifest.missingDataStats.missingIntervalCount === 2 &&
            streamRes.manifest.v5PipelineSettings?.requireContiguous === false &&
            streamRes.manifest.usableObservationFraction < 1.0,
            'Streamed manifest must accurately record gapped stats & non-contiguous policy');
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

    await runTest('4. Write-only/non-deletable sink checks: checksum-only default & requireFullAudit=true rejects both', async () => {
        const buf = toFloat64Buffer(wave.slice(0, 300));
        const writeOnly = new InMemoryTestStreamingSink({ readable: false, deletable: false });
        const res = await exportV5ToFolderOrOpfs({
            rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
            sink: writeOnly, requireContiguous: false, buildTimestamp: 1_700_000_000_000
        });
        assert(res.auditStatus === 'CHECKSUM_AND_MANIFEST_VALIDATED_ONLY' && writeOnly.readAttempts === 0,
            'Write-only sink must report checksum-only validation and never attempt readFile');

        for (const badSink of [
            new InMemoryTestStreamingSink({ readable: false, deletable: true }),
            new InMemoryTestStreamingSink({ readable: true, deletable: false })
        ]) {
            let threw = false;
            try {
                await exportV5ToFolderOrOpfs({
                    rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                    sink: badSink, requireContiguous: false, requireFullAudit: true
                });
            } catch { threw = true; }
            assert(threw && badSink.opened.size === 0, 'requireFullAudit=true must reject before opening any file if readFile or deleteFile missing');
        }
    });

    await runTest('5. Failure during CSV OR Manifest write closes handles, deletes partial files & handles non-deletable sinks cleanly', async () => {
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
            failCsvSink.files.size === 0, 'Mid-CSV failure must close and delete all partial files');

        // 5b. Failure DURING Manifest.json write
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
        assert(threwMan && Array.from(failManifestSink.opened).every(f => failManifestSink.closed.has(f) && failManifestSink.deleted.has(f)) &&
            failManifestSink.files.size === 0 && !failManifestSink.files.has('MLR1_SOLUSDT_1m_V5_Manifest.json'),
            'Manifest write failure must close and remove partial Manifest.json and CSVs');

        // 5c. Non-deletable sink best-effort handle closing without secondary crash
        const nonDelFailSink = new InMemoryTestStreamingSink({
            readable: false, deletable: false,
            failAfterChunks: { fileName: 'MLR1_SOLUSDT_1m_V5_Continuous_Observations.csv', afterCount: 2 }
        });
        let threwNonDel = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: nonDelFailSink, chunkSizeBytes: 512, yieldIntervalCandles: 100
            });
        } catch { threwNonDel = true; }
        assert(threwNonDel && Array.from(nonDelFailSink.opened).every(f => nonDelFailSink.closed.has(f)),
            'Non-deletable sink failure must still close every open file handle cleanly');

        // 5d. Failed requireFullAudit=true deletes ALL 5 generated files (manifest + 4 CSVs)
        const tamperReadSink = new InMemoryTestStreamingSink({ readable: true, deletable: true });
        const origRead = tamperReadSink.readFile!;
        let tamperedReadOccurred = false;
        tamperReadSink.readFile = async (f: string) => {
            const txt = await origRead(f);
            if (f.endsWith('_Continuous_Observations.csv')) {
                tamperedReadOccurred = true;
                return `${txt}CORRUPT`;
            }
            return txt;
        };
        let threwAudit = false;
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: tamperReadSink, chunkSizeBytes: 512, yieldIntervalCandles: 100, requireFullAudit: true
            });
        } catch { threwAudit = true; }
        assert(
            threwAudit &&
            tamperedReadOccurred &&
            tamperReadSink.opened.size === 5 &&
            tamperReadSink.closed.size === 5 &&
            tamperReadSink.openNow.size === 0 &&
            Array.from(tamperReadSink.opened).every(f => tamperReadSink.deleted.has(f)) &&
            tamperReadSink.files.size === 0,
            'Failed full audit must close and delete all 5 generated files'
        );

        // 5e. A single deleteFile failure during cleanup must not halt remaining deletions or mask the original error
        const partialDeleteFailSink = new InMemoryTestStreamingSink({
            readable: true, deletable: true,
            failAfterChunks: { fileName: 'MLR1_SOLUSDT_1m_V5_Manifest.json', afterCount: 1 }
        });
        const origDel = partialDeleteFailSink.deleteFile!;
        const deleteAttempted = new Set<string>();
        partialDeleteFailSink.deleteFile = async (f: string) => {
            deleteAttempted.add(f);
            if (f.endsWith('_Manifest.json')) throw new Error('Simulated deleteFile failure on manifest');
            return origDel(f);
        };
        let caughtMsg = '';
        try {
            await exportV5ToFolderOrOpfs({
                rawCandleBuffer: buf, symbol: 'SOLUSDT', interval: '1m', intervalMs: dt,
                sink: partialDeleteFailSink, chunkSizeBytes: 512, yieldIntervalCandles: 100
            });
        } catch (e: any) { caughtMsg = e?.message || String(e); }
        assert(
            caughtMsg.includes('Simulated sink write failure') &&
            deleteAttempted.size === 5 &&
            partialDeleteFailSink.deleted.size === 4,
            'Cleanup error must not mask original error or skip remaining file deletions'
        );
    });

    await runTest('6. V5.1 split export is the default UI mode', async () => {
        if (typeof document !== 'undefined') {
            const mode = document.getElementById('select-ai-export-mode') as HTMLSelectElement | null;
            const splitStrategy = document.getElementById('select-ai-split-strategy') as HTMLSelectElement | null;
            const splitDate = document.getElementById('ai-split-date');
            const strictContiguous = document.getElementById('check-ai-strict-contiguous') as HTMLInputElement | null;
            assert(!document.getElementById('select-ai-dataset-version'), 'Legacy dataset version selector must be absent');
            assert(!document.getElementById('check-ai-v4-3m5m-mtf') && !document.querySelector('.ai-v4-dtfx-tf'),
                'Legacy V4 controls must be absent');
            assert(mode?.value === 'split' && splitStrategy?.value === 'auto' && !!splitDate && strictContiguous?.checked === false,
                'V5.1 split mode, auto-split, manual date, or default gap handling is incorrect');
        }
    });

    console.log(`\nStep 3B Part 2 (V5 Streaming Export) Acceptance: ${passed} passed, ${failed} failed.\n`);
    return failed === 0;
}
