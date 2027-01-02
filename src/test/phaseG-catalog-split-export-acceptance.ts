import {
    getCatalogTeacherCsvFileNames,
    getCatalogTeachersManifestFileName,
    getCatalogTechnicalCsvFileName,
    runCatalogTeacherStreamExport,
    type CatalogTeachersManifest,
    type CompanionTeacherSelection
} from '../data/CatalogTeacherStreamRunner';
import {
    exportCatalogTeachersSplitToFolderOrOpfs,
    exportCatalogTeachersToFolderOrOpfs
} from '../data/V51SplitBrowserExporter';
import { exportDynamicTeacherToSinks } from '../data/DynamicTeacherExporter';
import {
    exportV51SplitToSinks,
    IncrementalSha256,
    type StreamingSink
} from '../data/StreamingDatasetExporter';
import { getIndicatorCatalogEntry, INDICATOR_CATALOG } from '../indicators/IndicatorCatalog';
import { CausalTeacherIndicator } from '../indicators/CausalTeacherIndicator';
import { ML1_CONFIG_D, ML1_CONFIG_D_VERSION } from '../indicators/mlr1/ML1FeatureConfigs';
import {
    createInitialML1FeatureStateV6,
    stepML1FeaturesV6,
    validateML1ConfigV6
} from '../indicators/mlr1/ML1FeatureEngine';
import { parseCsvDocumentCRLF } from '../indicators/mlr1/pipeline/CsvRecords';
import { getV51FileNames } from '../indicators/mlr1/pipeline/V5CsvSerializer';

function assert(condition: boolean, message: string): asserts condition {
    if (!condition) {
        throw new Error(`[PhaseGFailure] ${message}`);
    }
}

function sha256HexBytes(bytes: Uint8Array): string {
    const h = new IncrementalSha256();
    h.update(bytes);
    return h.digestHex();
}

function sha256HexString(text: string): string {
    return sha256HexBytes(new TextEncoder().encode(text));
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
    const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
    }
    return out;
}

function makeMemorySink(locationKey: string, opts?: {
    readonly failOnWriteMatch?: (fileName: string) => boolean;
}): {
    readonly sink: StreamingSink;
    readonly files: Map<string, Uint8Array>;
    readonly writeOrder: string[];
} {
    const chunks = new Map<string, Uint8Array[]>();
    const files = new Map<string, Uint8Array>();
    const openSet = new Set<string>();
    const writeOrder: string[] = [];

    const sink: StreamingSink = {
        getLocationKey: () => locationKey,
        openFile: async (fileName: string) => {
            openSet.add(fileName);
            chunks.set(fileName, []);
            writeOrder.push(`open:${fileName}`);
        },
        writeChunk: async (fileName: string, data: Uint8Array) => {
            if (opts?.failOnWriteMatch?.(fileName)) {
                throw new Error(`Injected write failure on '${fileName}'`);
            }
            const list = chunks.get(fileName);
            if (!list || !openSet.has(fileName)) {
                throw new Error(`MemorySink Error: '${fileName}' is not open.`);
            }
            list.push(data.slice());
        },
        closeFile: async (fileName: string) => {
            const list = chunks.get(fileName) ?? [];
            files.set(fileName, joinChunks(list));
            chunks.delete(fileName);
            openSet.delete(fileName);
            writeOrder.push(`close:${fileName}`);
        },
        readFile: async (fileName: string) => {
            const bytes = files.get(fileName);
            if (!bytes) throw new Error(`MemorySink Error: missing '${fileName}'.`);
            return new TextDecoder().decode(bytes);
        },
        deleteFile: async (fileName: string) => {
            chunks.delete(fileName);
            files.delete(fileName);
            openSet.delete(fileName);
        }
    };

    return { sink, files, writeOrder };
}

class MemoryBrowserDirectory {
    public readonly directories = new Map<string, MemoryBrowserDirectory>();
    public readonly files = new Map<string, { bytes: Uint8Array }>();
    public readonly name: string;
    private readonly failHoldoutSubstring: string | null;

    public constructor(name: string, failHoldoutSubstring: boolean | string = false) {
        this.name = name;
        this.failHoldoutSubstring = typeof failHoldoutSubstring === 'string'
            ? failHoldoutSubstring
            : (failHoldoutSubstring ? 'TEACHER_CVD_PROXY_Observations.csv' : null);
    }

    public async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryBrowserDirectory> {
        const existing = this.directories.get(name);
        if (existing) return existing;
        if (!options?.create) throw new DOMException('Missing directory', 'NotFoundError');
        const created = new MemoryBrowserDirectory(name, this.failHoldoutSubstring ?? false);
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
                    write: async (data: Uint8Array) => {
                        if (this.failHoldoutSubstring !== null && this.name.toLowerCase().includes('holdout') &&
                            name.includes(this.failHoldoutSubstring)) {
                            throw new Error('Injected teacher-only Holdout failure');
                        }
                        chunks.push(data.slice());
                    },
                    close: async () => { file!.bytes = joinChunks(chunks); },
                    abort: async () => { chunks.length = 0; }
                };
            }
        };
    }

    public async removeEntry(name: string): Promise<void> {
        if (this.directories.delete(name) || this.files.delete(name)) return;
        throw new DOMException('Missing entry', 'NotFoundError');
    }
}

function makeSynthetic1mCandles(count: number, startTsMs: number): Float64Array {
    const intervalMs = 60_000;
    const buf = new Float64Array(count * 6);
    let price = 100.0;
    for (let i = 0; i < count; i++) {
        const leg = Math.floor(i / 45) % 2 === 0 ? 1 : -1;
        const swing = (i % 15) < 10 ? leg : -0.6 * leg;
        const micro = (i % 4 === 0) ? -0.35 * swing : 0.65 * swing;
        const open = price;
        const close = Math.max(20, open + micro);
        const high = Math.max(open, close) + 0.45 + (i % 3) * 0.08;
        const low = Math.min(open, close) - 0.45 - (i % 5) * 0.05;
        const volume = 150 + (i % 11) * 20;
        const off = i * 6;
        buf[off] = startTsMs + i * intervalMs;
        buf[off + 1] = open;
        buf[off + 2] = high;
        buf[off + 3] = low;
        buf[off + 4] = close;
        buf[off + 5] = volume;
        price = close;
    }
    return buf;
}

export async function runPhaseGCatalogSplitExportAcceptanceTests(): Promise<boolean> {
    console.log('\n======================================================');
    console.log('🧪 Running Phase G: Catalog Companion + V5.1 Split Export Acceptance');
    console.log('======================================================\n');

    const symbol = 'SOLUSDT';
    const interval = '1m';
    const intervalMs = 60_000;
    // Aligned to 900_000ms (15m UTC boundary)
    const startTs = Date.UTC(2026, 9, 15, 0, 0, 0);
    assert(startTs % 900_000 === 0, 'startTs must align to 900_000ms UTC');

    let passed = 0;
    const runTest = async (label: string, fn: () => Promise<void>) => {
        await fn();
        passed++;
        console.log(`  ✅ ${label}`);
    };

    try {
        // 1. Parity: CatalogTeacherStreamRunner vs standalone DynamicTeacherExporter (CRLF + SHA-256 + custom params)
        await runTest('1. Parity vs DynamicTeacherExporter (STRICT_CBC_WAVE + CVD_PROXY + custom params)', async () => {
            const candles = makeSynthetic1mCandles(240, startTs);
            const dummyV51Sha = sha256HexString('dummy-v51-manifest');
            const selections: readonly CompanionTeacherSelection[] = [
                { type: 'STRICT_CBC_WAVE', params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' } },
                { type: 'CVD_PROXY', params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: 'Current', showDivergenceMarkers: true } }
            ];

            const companionMem = makeMemorySink('mem:parity_companion');
            const companionRes = await runCatalogTeacherStreamExport({
                sink: companionMem.sink,
                symbol,
                timeframe: interval,
                baseIntervalMs: intervalMs,
                candleBuffer: candles,
                splitName: 'single',
                splitStartTimestamp: startTs,
                companionTeachers: selections,
                companionWarmupMode: 'COLD_TEACHER_ISOLATED',
                linkedV51ManifestSha256: dummyV51Sha,
                buildTimestamp: 1_800_000_000_000
            });

            for (const sel of selections) {
                const entry = getIndicatorCatalogEntry(sel.type)!;
                const ind = entry.factory() as CausalTeacherIndicator<unknown, unknown, unknown>;
                try {
                    ind.currentSymbol = symbol;
                    if (sel.params) ind.updateParams({ ...sel.params });
                    const dynamicMem = makeMemorySink(`mem:parity_dynamic_${sel.type}`);
                    const dynamicRes = await exportDynamicTeacherToSinks({
                        indicator: ind,
                        rawCandleBuffer: candles,
                        symbol,
                        timeframe: interval,
                        intervalMs,
                        sink: dynamicMem.sink,
                        buildTimestamp: 1_800_000_000_000
                    });

                    const companionFiles = getCatalogTeacherCsvFileNames(symbol, interval, dynamicRes.manifest.teacherId);
                    const cObsBytes = companionMem.files.get(companionFiles.observations)!;
                    const dObsBytes = dynamicMem.files.get(dynamicRes.fileNames.observations)!;
                    const cEvBytes = companionMem.files.get(companionFiles.events)!;
                    const dEvBytes = dynamicMem.files.get(dynamicRes.fileNames.events)!;

                    assert(cObsBytes.byteLength === dObsBytes.byteLength, `${sel.type}: observations byte length mismatch`);
                    assert(sha256HexBytes(cObsBytes) === sha256HexBytes(dObsBytes), `${sel.type}: observations SHA-256 mismatch`);
                    assert(companionRes.fileChecksums[companionFiles.observations] === dynamicRes.fileChecksums[dynamicRes.fileNames.observations],
                        `${sel.type}: observations manifest checksum mismatch`);
                    assert(sha256HexBytes(cEvBytes) === sha256HexBytes(dEvBytes), `${sel.type}: events SHA-256 mismatch`);
                    assert(companionRes.fileChecksums[companionFiles.events] === dynamicRes.fileChecksums[dynamicRes.fileNames.events],
                        `${sel.type}: events manifest checksum mismatch`);
                } finally {
                    ind.destroy();
                }
            }

            // Duplicate selection rejection
            let dupThrew = false;
            try {
                await runCatalogTeacherStreamExport({
                    sink: makeMemorySink('mem:dup').sink,
                    symbol,
                    timeframe: interval,
                    baseIntervalMs: intervalMs,
                    candleBuffer: candles,
                    splitName: 'single',
                    splitStartTimestamp: startTs,
                    companionTeachers: [{ type: 'CVD_PROXY' }, { type: 'CVD_PROXY' }],
                    linkedV51ManifestSha256: dummyV51Sha
                });
            } catch (err) {
                dupThrew = err instanceof Error && err.message.includes('duplicate companion teacher');
            }
            assert(dupThrew, 'Duplicate companion teacher selection must be rejected');

            // Manifest written strictly LAST
            const manifestName = getCatalogTeachersManifestFileName(symbol, interval);
            assert(companionMem.writeOrder.filter(op => op.startsWith('open:')).at(-1) === `open:${manifestName}`,
                'CatalogTeachers_Manifest.json must be opened strictly last');
        });

        // 2. Full Split Export (Discovery + Holdout) with Multiple Teachers + V51ArtifactAuditor + SHA-256 verification
        await runTest('2. Full Discovery + Holdout Split Export with V51ArtifactAuditor & SHA-256 links', async () => {
            // 600 bars total: 420 Discovery + 180 Holdout (plenty for 1m/3m/5m MTF + 900_000ms warmup alignment)
            const totalBars = 600;
            const splitIndex = 419; // inclusive (0..419 = 420 Discovery bars; 420..599 = 180 Holdout bars)
            const allCandles = makeSynthetic1mCandles(totalBars, startTs);
            const splitTsInclusive = allCandles[splitIndex * 6];
            const discMem = makeMemorySink('mem:split_full_discovery');
            const holdMem = makeMemorySink('mem:split_full_holdout');

            const companionTeachers: readonly CompanionTeacherSelection[] = [
                { type: 'STRICT_CBC_WAVE', params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' } },
                { type: 'CVD_PROXY', params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: 'Current' } }
            ];

            const splitRes = await exportV51SplitToSinks({
                rawCandleBuffer: allCandles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive: splitTsInclusive,
                discoverySink: discMem.sink,
                holdoutSink: holdMem.sink,
                holdoutWarmupMode: 'CAUSALLY_WARMED',
                maxWarmupCandles: 1050,
                include3m5mMtf: true,
                requireContiguous: true,
                requireFullAudit: true,
                companionTeachers,
                companionWarmupMode: 'COLD_TEACHER_ISOLATED',
                buildTimestamp: 1_800_000_000_000
            });

            assert(splitRes.discovery.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Discovery V5.1 audit must pass');
            assert(splitRes.holdout.auditStatus === 'FULL_ARTIFACT_AUDIT_PASSED', 'Holdout V5.1 audit must pass');
            assert(splitRes.warmupContract === 'FEATURE_MTF_ONLY' && splitRes.warmupCandleCount > 0,
                'Holdout V5.1 warmup must be positive FEATURE_MTF_ONLY');

            const v51Names = getV51FileNames(symbol, interval);
            const catManifestName = getCatalogTeachersManifestFileName(symbol, interval);

            for (const [label, mem, exp] of [
                ['Discovery', discMem, splitRes.discovery],
                ['Holdout', holdMem, splitRes.holdout]
            ] as const) {
                assert(exp.companionExport !== undefined, `${label}: missing companionExport`);
                const catManifestBytes = mem.files.get(catManifestName)!;
                const catManifest = JSON.parse(new TextDecoder().decode(catManifestBytes)) as CatalogTeachersManifest;
                const actualV51ManifestSha = sha256HexBytes(mem.files.get(v51Names.manifestFileName)!);
                assert(catManifest.linkedV51ManifestSha256 === actualV51ManifestSha,
                    `${label}: linkedV51ManifestSha256 mismatch`);
                assert(catManifest.teachers.length === 2, `${label}: expected 2 companion teachers`);
                for (const [fName, expectedSha] of Object.entries(catManifest.fileChecksums)) {
                    const bytes = mem.files.get(fName);
                    assert(bytes !== undefined, `${label}: missing companion file '${fName}'`);
                    assert(sha256HexBytes(bytes) === expectedSha, `${label}: SHA-256 mismatch on '${fName}'`);
                }
            }
        });

        // 3. Warmup Isolation (COLD_TEACHER_ISOLATED vs WARMED_SUPPRESSED)
        await runTest('3. Warmup Isolation (0 pre-holdout rows/events, 0 eventId collisions, rolling warmup active)', async () => {
            // 480 bars: 405 Discovery + 75 Holdout (405 >= 360 so VCS_360 and CVD_PROXY ratio60 are warmed!)
            const totalBars = 480;
            const splitIndex = 404;
            const allCandles = makeSynthetic1mCandles(totalBars, startTs);
            const splitTsInclusive = allCandles[splitIndex * 6];
            const holdoutStartTs = allCandles[(splitIndex + 1) * 6];

            const companionTeachers: readonly CompanionTeacherSelection[] = [
                { type: 'CVD_PROXY', params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: 'Current' } },
                { type: 'STRICT_CBC_WAVE', params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' } }
            ];

            const coldDisc = makeMemorySink('mem:cold_disc');
            const coldHold = makeMemorySink('mem:cold_hold');
            const coldRes = await exportV51SplitToSinks({
                rawCandleBuffer: allCandles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive: splitTsInclusive,
                discoverySink: coldDisc.sink,
                holdoutSink: coldHold.sink,
                holdoutWarmupMode: 'CAUSALLY_WARMED',
                maxWarmupCandles: 1050,
                include3m5mMtf: true,
                requireContiguous: true,
                companionTeachers,
                companionWarmupMode: 'COLD_TEACHER_ISOLATED'
            });

            const warmDisc = makeMemorySink('mem:warm_disc');
            const warmHold = makeMemorySink('mem:warm_hold');
            const warmRes = await exportV51SplitToSinks({
                rawCandleBuffer: allCandles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive: splitTsInclusive,
                discoverySink: warmDisc.sink,
                holdoutSink: warmHold.sink,
                holdoutWarmupMode: 'CAUSALLY_WARMED',
                maxWarmupCandles: 1050,
                include3m5mMtf: true,
                requireContiguous: true,
                companionTeachers,
                companionWarmupMode: 'WARMED_SUPPRESSED'
            });

            const cvdFiles = getCatalogTeacherCsvFileNames(symbol, interval, 'CVD_PROXY');
            const waveFiles = getCatalogTeacherCsvFileNames(symbol, interval, 'STRICT_CBC_WAVE');
            const catManifestName = getCatalogTeachersManifestFileName(symbol, interval);
            const warmHoldManifest = JSON.parse(new TextDecoder().decode(warmHold.files.get(catManifestName)!)) as CatalogTeachersManifest;
            assert(warmHoldManifest.holdoutEventIdPrefix === 'HOLD_', 'WARMED_SUPPRESSED Holdout manifest must record HOLD_ prefix');
            assert(warmHoldManifest.warmupCandleCount === warmRes.warmupCandleCount && warmHoldManifest.warmupCandleCount >= 360,
                `Expected >= 360 warmup bars for rolling warmup verification, got ${warmHoldManifest.warmupCandleCount}`);

            for (const [modeLabel, discMem, holdMem, res] of [
                ['COLD_TEACHER_ISOLATED', coldDisc, coldHold, coldRes],
                ['WARMED_SUPPRESSED', warmDisc, warmHold, warmRes]
            ] as const) {
                for (const files of [cvdFiles, waveFiles]) {
                    const obsRows = parseCsvDocumentCRLF(new TextDecoder().decode(holdMem.files.get(files.observations)!));
                    assert(obsRows.length - 1 === 75, `${modeLabel}/${files.exportId}: expected 75 Holdout obs rows, got ${obsRows.length - 1}`);
                    for (let r = 1; r < obsRows.length; r++) {
                        assert(Number(obsRows[r][0]) >= holdoutStartTs,
                            `${modeLabel}/${files.exportId}: leaked pre-holdout obs row at ${obsRows[r][0]}`);
                    }
                    const discEvRows = parseCsvDocumentCRLF(new TextDecoder().decode(discMem.files.get(files.events)!));
                    const holdEvRows = parseCsvDocumentCRLF(new TextDecoder().decode(holdMem.files.get(files.events)!));
                    const discIds = new Set<string>();
                    for (let r = 1; r < discEvRows.length; r++) {
                        const payload = JSON.parse(discEvRows[r][6]) as Record<string, unknown>;
                        if (typeof payload.eventId === 'string') discIds.add(payload.eventId);
                    }
                    for (let r = 1; r < holdEvRows.length; r++) {
                        const confirmTs = Number(holdEvRows[r][3]);
                        assert(confirmTs >= holdoutStartTs,
                            `${modeLabel}/${files.exportId}: leaked pre-holdout event at ${confirmTs}`);
                        const srcBar = Number(holdEvRows[r][1]);
                        const cfmBar = Number(holdEvRows[r][2]);
                        assert(srcBar >= 0 && srcBar <= cfmBar && cfmBar < 75,
                            `${modeLabel}/${files.exportId}: invalid rebased Holdout event indices ${srcBar}..${cfmBar}`);
                        const payload = JSON.parse(holdEvRows[r][6]) as Record<string, unknown>;
                        if (typeof payload.eventId === 'string') {
                            assert(!discIds.has(payload.eventId),
                                `${modeLabel}/${files.exportId}: Discovery/Holdout eventId collision '${payload.eventId}'`);
                            if (modeLabel === 'WARMED_SUPPRESSED') {
                                assert(payload.eventId.startsWith('HOLD_'),
                                    `WARMED_SUPPRESSED Holdout eventId must start with HOLD_, got '${payload.eventId}'`);
                            }
                        }
                    }
                }
                assert(res.holdout.companionExport !== undefined, `${modeLabel}: missing companionExport`);
            }

            // Confirm WARMED_SUPPRESSED warms CVD_PROXY cvd_ratio_20 / cvd_ratio_60 & STRICT_CBC_WAVE vcs_ratio_360 / exhaust_14 at Holdout bar 0
            const coldCvdObs = parseCsvDocumentCRLF(new TextDecoder().decode(coldHold.files.get(cvdFiles.observations)!));
            const warmCvdObs = parseCsvDocumentCRLF(new TextDecoder().decode(warmHold.files.get(cvdFiles.observations)!));
            const ratio20Idx = coldCvdObs[0].indexOf('cvd_ratio_20');
            const ratio60Idx = coldCvdObs[0].indexOf('cvd_ratio_60');
            assert(coldCvdObs[1][ratio20Idx] === '' && warmCvdObs[1][ratio20Idx] !== '',
                'CVD_PROXY cvd_ratio_20 must be null on cold bar 0 and warmed on WARMED_SUPPRESSED bar 0');
            assert(coldCvdObs[1][ratio60Idx] === '' && warmCvdObs[1][ratio60Idx] !== '',
                'CVD_PROXY cvd_ratio_60 must be null on cold bar 0 and warmed on WARMED_SUPPRESSED bar 0');

            const coldWaveObs = parseCsvDocumentCRLF(new TextDecoder().decode(coldHold.files.get(waveFiles.observations)!));
            const warmWaveObs = parseCsvDocumentCRLF(new TextDecoder().decode(warmHold.files.get(waveFiles.observations)!));
            const vcsIdx = coldWaveObs[0].indexOf('vcs_ratio_360');
            const ex14Idx = coldWaveObs[0].indexOf('exhaust_14');
            assert(coldWaveObs[1][vcsIdx] === '' && warmWaveObs[1][vcsIdx] !== '',
                'STRICT_CBC_WAVE vcs_ratio_360 must be null on cold bar 0 and warmed on WARMED_SUPPRESSED bar 0');
            assert(coldWaveObs[1][ex14Idx] === '' && warmWaveObs[1][ex14Idx] !== '',
                'STRICT_CBC_WAVE exhaust_14 must be null on cold bar 0 and warmed on WARMED_SUPPRESSED bar 0');
        });

        // 4. Rollback: Injected sink failure during companion write rolls back ALL V5.1 + companion files on BOTH splits
        await runTest('4. Transactional rollback across both Discovery and Holdout on companion write failure', async () => {
            const allCandles = makeSynthetic1mCandles(240, startTs);
            const splitTsInclusive = allCandles[149 * 6];
            const discMem = makeMemorySink('mem:rollback_disc');
            const holdMem = makeMemorySink('mem:rollback_hold', {
                failOnWriteMatch: fileName => fileName.includes('TEACHER_CVD_PROXY_Observations.csv')
            });

            let failed = false;
            try {
                await exportV51SplitToSinks({
                    rawCandleBuffer: allCandles,
                    symbol,
                    interval,
                    intervalMs,
                    splitTimestampInclusive: splitTsInclusive,
                    discoverySink: discMem.sink,
                    holdoutSink: holdMem.sink,
                    companionTeachers: [
                        { type: 'STRICT_CBC_WAVE' },
                        { type: 'CVD_PROXY' }
                    ],
                    companionWarmupMode: 'COLD_TEACHER_ISOLATED'
                });
            } catch (err) {
                failed = err instanceof Error && err.message.includes('Injected write failure');
            }
            assert(failed, 'Injected companion write failure must reject exportV51SplitToSinks');
            assert(discMem.files.size === 0, `Discovery sink not rolled back: remaining=${[...discMem.files.keys()].join(',')}`);
            assert(holdMem.files.size === 0, `Holdout sink not rolled back: remaining=${[...holdMem.files.keys()].join(',')}`);
        });

        // 5. Backward compatibility: omitting companionTeachers produces ZERO companion files
        await runTest('5. Backward compatibility: omitting companionTeachers emits only 6 canonical V5.1 files', async () => {
            const allCandles = makeSynthetic1mCandles(180, startTs);
            const splitTsInclusive = allCandles[119 * 6];
            const discMem = makeMemorySink('mem:compat_disc');
            const holdMem = makeMemorySink('mem:compat_hold');

            const splitRes = await exportV51SplitToSinks({
                rawCandleBuffer: allCandles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive: splitTsInclusive,
                discoverySink: discMem.sink,
                holdoutSink: holdMem.sink
            });

            assert(splitRes.discovery.companionExport === undefined, 'Discovery companionExport must be undefined');
            assert(splitRes.holdout.companionExport === undefined, 'Holdout companionExport must be undefined');
            assert(discMem.files.size === 6, `Discovery must contain exactly 6 V5.1 files, got ${discMem.files.size}`);
            assert(holdMem.files.size === 6, `Holdout must contain exactly 6 V5.1 files, got ${holdMem.files.size}`);
            for (const f of discMem.files.keys()) {
                assert(!f.includes('TEACHER_') && !f.includes('CatalogTeachers'), `Unexpected companion file '${f}'`);
            }
            for (const f of holdMem.files.keys()) {
                assert(!f.includes('TEACHER_') && !f.includes('CatalogTeachers'), `Unexpected companion file '${f}'`);
            }
        });

        await runTest('6. Teacher-only single and split exports omit V5.1 artifacts and preserve Holdout isolation', async () => {
            const candles = makeSynthetic1mCandles(600, startTs);
            const selections: readonly CompanionTeacherSelection[] = [
                { type: 'STRICT_CBC_WAVE', params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' } },
                { type: 'CVD_PROXY', params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: 'Current' } }
            ];
            const root = new MemoryBrowserDirectory('teacher-only-root');
            const single = await exportCatalogTeachersToFolderOrOpfs({
                rawCandleBuffer: candles,
                symbol,
                interval,
                intervalMs,
                rootDirHandle: root,
                folderName: 'teacher-single',
                companionTeachers: selections,
                companionWarmupMode: 'WARMED_SUPPRESSED',
                buildTimestamp: 1_800_000_000_000
            });
            const singleDir = root.directories.get(single.folderName)!;
            const singleManifest = JSON.parse(new TextDecoder().decode(
                singleDir.files.get(single.result.manifestFileName)!.bytes
            )) as CatalogTeachersManifest;
            assert(single.destinationType === 'directory_picker', 'teacher-only single export must use the supplied directory handle');
            assert(singleDir.files.size === 5, `teacher-only single export should write 4 CSVs + one catalog manifest, got ${singleDir.files.size}`);
            assert(singleManifest.linkedV51ManifestSha256 === null, 'teacher-only single manifest must not link to a V5.1 manifest');
            assert([...singleDir.files.keys()].every(name => name.includes('_TEACHER_') || name.endsWith('_CatalogTeachers_Manifest.json')),
                'teacher-only single export must not write V5.1 files');

            const splitIndex = 419;
            const split = await exportCatalogTeachersSplitToFolderOrOpfs({
                rawCandleBuffer: candles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive: candles[splitIndex * 6],
                rootDirHandle: root,
                discoveryFolderName: 'teacher-discovery',
                holdoutFolderName: 'teacher-holdout',
                maxWarmupCandles: 1050,
                companionTeachers: selections,
                companionWarmupMode: 'WARMED_SUPPRESSED',
                buildTimestamp: 1_800_000_000_000
            });
            const discoveryDir = root.directories.get(split.discoveryFolderName)!;
            const holdoutDir = root.directories.get(split.holdoutFolderName)!;
            assert(discoveryDir.files.size === 5 && holdoutDir.files.size === 5,
                'teacher-only split must write 2 teachers x 2 CSVs plus one manifest per split');
            assert([...discoveryDir.files.keys(), ...holdoutDir.files.keys()].every(name =>
                name.includes('_TEACHER_') || name.endsWith('_CatalogTeachers_Manifest.json')),
            'teacher-only split must write zero V5.1 CSVs or V5.1 manifests');
            assert(split.warmupCandleCount > 0 && split.warmupCandleCount <= 1050 &&
                candles[(splitIndex + 1 - split.warmupCandleCount) * 6] % 900_000 === 0,
            'teacher-only Holdout must use a bounded, positive warmup window');

            const holdoutManifest = split.holdout.manifest;
            assert(holdoutManifest.linkedV51ManifestSha256 === null, 'teacher-only Holdout manifest must have a null V5.1 link');
            assert(holdoutManifest.holdoutEventIdPrefix === 'HOLD_', 'teacher-only Holdout manifest must declare HOLD_ IDs');
            assert(holdoutManifest.companionWarmupMode === 'WARMED_SUPPRESSED', 'teacher-only Holdout manifest must record WARMED_SUPPRESSED');
            const holdoutStart = candles[(splitIndex + 1) * 6];
            const discoveryIds = new Set<string>();
            for (const files of split.discovery.teacherFiles) {
                const rows = parseCsvDocumentCRLF(new TextDecoder().decode(discoveryDir.files.get(files.events)!.bytes));
                for (const row of rows.slice(1)) {
                    const eventId = (JSON.parse(row[6]) as Record<string, unknown>).eventId;
                    if (typeof eventId === 'string') discoveryIds.add(eventId);
                }
            }
            for (const files of split.holdout.teacherFiles) {
                const obsRows = parseCsvDocumentCRLF(new TextDecoder().decode(holdoutDir.files.get(files.observations)!.bytes));
                const eventRows = parseCsvDocumentCRLF(new TextDecoder().decode(holdoutDir.files.get(files.events)!.bytes));
                assert(obsRows.slice(1).every(row => Number(row[0]) >= holdoutStart), `${files.exportId}: pre-Holdout observation leaked`);
                for (const row of eventRows.slice(1)) {
                    assert(Number(row[3]) >= holdoutStart, `${files.exportId}: pre-Holdout event leaked`);
                    const eventId = (JSON.parse(row[6]) as Record<string, unknown>).eventId;
                    if (typeof eventId === 'string') {
                        assert(eventId.startsWith('HOLD_'), `${files.exportId}: Holdout eventId lacks HOLD_ prefix`);
                        assert(!discoveryIds.has(eventId), `${files.exportId}: Discovery/Holdout eventId collision`);
                    }
                }
            }
            for (const [dir, manifest] of [
                [discoveryDir, split.discovery.manifest],
                [holdoutDir, split.holdout.manifest]
            ] as const) {
                for (const [fileName, checksum] of Object.entries(manifest.fileChecksums)) {
                    assert(sha256HexBytes(dir.files.get(fileName)!.bytes) === checksum, `${fileName}: catalog checksum mismatch`);
                }
            }
        });

        await runTest('7. Teacher-only split rolls back both directories after an injected Holdout error', async () => {
            const root = new MemoryBrowserDirectory('teacher-only-rollback-root', true);
            const candles = makeSynthetic1mCandles(240, startTs);
            let failedWithOriginalError = false;
            try {
                await exportCatalogTeachersSplitToFolderOrOpfs({
                    rawCandleBuffer: candles,
                    symbol,
                    interval,
                    intervalMs,
                    splitTimestampInclusive: candles[179 * 6],
                    rootDirHandle: root,
                    discoveryFolderName: 'rollback-discovery',
                    holdoutFolderName: 'rollback-holdout',
                    companionTeachers: [{ type: 'CVD_PROXY' }],
                    companionWarmupMode: 'WARMED_SUPPRESSED'
                });
            } catch (error) {
                failedWithOriginalError = error instanceof Error && error.message.includes('Injected teacher-only Holdout failure');
            }
            assert(failedWithOriginalError, 'teacher-only split must surface the injected Holdout failure');
            assert(root.directories.size === 0, 'teacher-only split failure must roll back both split directories');
        });

        await runTest('8. Strict contiguous custom bounds are split-scoped and the first worker error survives sibling cancellation', async () => {
            const candles = makeSynthetic1mCandles(240, startTs);
            const splitIndex = 179;
            const splitTimestampInclusive = candles[splitIndex * 6];
            const endTimestamp = candles[(candles.length / 6 - 1) * 6];
            const discMem = makeMemorySink('mem:strict_bounds_disc');
            const holdMem = makeMemorySink('mem:strict_bounds_hold');
            const strictRes = await exportV51SplitToSinks({
                rawCandleBuffer: candles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive,
                discoverySink: discMem.sink,
                holdoutSink: holdMem.sink,
                sourceTimestampBounds: { startTimestamp: startTs, endTimestamp },
                requireContiguous: true,
                requireFullAudit: true,
                buildTimestamp: 1_800_000_000_000
            });
            assert(strictRes.discovery.manifest.startTimestamp === startTs &&
                strictRes.discovery.manifest.endTimestamp === splitTimestampInclusive,
            'Discovery uptime bounds must end at splitTimestampInclusive');
            assert(strictRes.holdout.manifest.startTimestamp === splitTimestampInclusive + intervalMs &&
                strictRes.holdout.manifest.endTimestamp === endTimestamp,
            'Holdout uptime bounds must start at the first Holdout candle');

            const rootCause = new Error('Injected Discovery worker root failure');
            const failingDisc = makeMemorySink('mem:first-error_disc');
            const failingHold = makeMemorySink('mem:first-error_hold');
            let propagated: unknown;
            try {
                await exportV51SplitToSinks({
                    rawCandleBuffer: candles,
                    symbol,
                    interval,
                    intervalMs,
                    splitTimestampInclusive,
                    discoverySink: failingDisc.sink,
                    holdoutSink: failingHold.sink,
                    runExport: async request => {
                        if (request.splitName === 'discovery') throw rootCause;
                        return await new Promise((_, reject) => {
                            const cancel = () => {
                                const error = new Error('Sibling worker cancelled');
                                error.name = 'AbortError';
                                reject(error);
                            };
                            if (request.signal?.aborted) cancel();
                            else request.signal?.addEventListener('abort', cancel, { once: true });
                        });
                    }
                });
            } catch (error) {
                propagated = error;
            }
            assert(propagated === rootCause, 'split exporter must throw the first real worker failure, not sibling cancellation');
        });

        await runTest('9. Category taxonomy, manifest metadata, and teacher split export with ML1_CONFIG_D technical features', async () => {
            const validCategories = new Set(['TECHNICAL', 'USER_TEACHER', 'VISUAL']);
            assert(INDICATOR_CATALOG.length === 19, `Expected 19 catalog entries, got ${INDICATOR_CATALOG.length}`);
            for (const entry of INDICATOR_CATALOG) {
                assert(validCategories.has(entry.category),
                    `Catalog entry '${entry.type}' missing valid category: '${String(entry.category)}'`);
            }
            const techCount = INDICATOR_CATALOG.filter(e => e.category === 'TECHNICAL').length;
            const userCount = INDICATOR_CATALOG.filter(e => e.category === 'USER_TEACHER').length;
            const visualCount = INDICATOR_CATALOG.filter(e => e.category === 'VISUAL').length;
            assert(techCount === 11 && userCount === 6 && visualCount === 2,
                `Unexpected category distribution: TECHNICAL=${techCount}, USER_TEACHER=${userCount}, VISUAL=${visualCount}`);

            const candles = makeSynthetic1mCandles(600, startTs);
            const splitIndex = 419;
            const holdoutStart = candles[(splitIndex + 1) * 6];
            const techFileName = getCatalogTechnicalCsvFileName(symbol, interval);
            const root = new MemoryBrowserDirectory('teacher-tech-root');

            // 9a. Combined teacher split + ML1_CONFIG_D under WARMED_SUPPRESSED
            const split = await exportCatalogTeachersSplitToFolderOrOpfs({
                rawCandleBuffer: candles,
                symbol,
                interval,
                intervalMs,
                splitTimestampInclusive: candles[splitIndex * 6],
                rootDirHandle: root,
                discoveryFolderName: 'tech-discovery',
                holdoutFolderName: 'tech-holdout',
                maxWarmupCandles: 1050,
                companionTeachers: [
                    { type: 'STRICT_CBC_WAVE', params: { timeframe: 'Current', largeCandleSplit: '0.40% (Synth3)' } },
                    { type: 'CVD_PROXY', params: { displayMode: 'Ratio 20m (-1..+1)', timeframe: 'Current' } }
                ],
                companionWarmupMode: 'WARMED_SUPPRESSED',
                includeTechnicalFeatures: true,
                buildTimestamp: 1_800_000_000_000
            });

            const discDir = root.directories.get(split.discoveryFolderName)!;
            const holdDir = root.directories.get(split.holdoutFolderName)!;
            assert(discDir.files.size === 6 && holdDir.files.size === 6,
                `Expected 6 files per split (4 teacher CSVs + 1 tech CSV + 1 manifest), got disc=${discDir.files.size}, hold=${holdDir.files.size}`);
            assert(split.discovery.technicalFileName === techFileName && split.holdout.technicalFileName === techFileName,
                'technicalFileName mismatch');

            for (const [dir, manifest] of [
                [discDir, split.discovery.manifest],
                [holdDir, split.holdout.manifest]
            ] as const) {
                assert(manifest.linkedV51ManifestSha256 === null, 'teacher+tech manifest must keep linkedV51ManifestSha256 === null');
                assert(manifest.includesTechnicalFeatures === true, 'manifest must mark includesTechnicalFeatures === true');
                assert(manifest.technicalFeatureConfigVersion === ML1_CONFIG_D_VERSION,
                    `Expected technicalFeatureConfigVersion=${ML1_CONFIG_D_VERSION}, got ${String(manifest.technicalFeatureConfigVersion)}`);
                assert(manifest.includedCategories.includes('TECHNICAL') && manifest.includedCategories.includes('USER_TEACHER'),
                    `Expected both TECHNICAL and USER_TEACHER in includedCategories, got ${JSON.stringify(manifest.includedCategories)}`);
                const waveMeta = manifest.teachers.find(t => t.type === 'STRICT_CBC_WAVE');
                const cvdMeta = manifest.teachers.find(t => t.type === 'CVD_PROXY');
                assert(waveMeta?.category === 'USER_TEACHER', `STRICT_CBC_WAVE category mismatch: ${String(waveMeta?.category)}`);
                assert(cvdMeta?.category === 'TECHNICAL', `CVD_PROXY category mismatch: ${String(cvdMeta?.category)}`);
                for (const [fn, expected] of Object.entries(manifest.fileChecksums)) {
                    assert(sha256HexBytes(dir.files.get(fn)!.bytes) === expected, `${fn}: checksum mismatch`);
                }
            }

            // Verify 306 columns (6 OHLCV + 150 features + 150 valid masks), 0 pre-Holdout rows, warmed bar 0 & exact parity
            const holdTechRows = parseCsvDocumentCRLF(new TextDecoder().decode(holdDir.files.get(techFileName)!.bytes));
            const header = holdTechRows[0];
            assert(header.length === 306, `Expected 306 columns in ${techFileName}, got ${header.length}`);
            assert(holdTechRows.length === 1 + (600 - (splitIndex + 1)),
                `Expected ${600 - (splitIndex + 1)} Holdout tech rows, got ${holdTechRows.length - 1}`);
            assert(holdTechRows.slice(1).every(row => Number(row[0]) >= holdoutStart),
                'Holdout TECH_ML1_CONFIG_D CSV leaked pre-Holdout rows');

            const validAtr14Idx = header.indexOf('valid_ATR_14');
            const atr14Idx = header.indexOf('ATR_14');
            const ema200Idx = header.indexOf('EMA_200_Distance');
            assert(validAtr14Idx >= 0 && atr14Idx >= 0 && ema200Idx >= 0, 'Missing ATR_14/EMA_200 columns in tech CSV');
            assert(holdTechRows[1][validAtr14Idx] === 'true',
                `Holdout bar 0 must be warmed (valid_ATR_14 === 'true'), got '${holdTechRows[1][validAtr14Idx]}'`);

            // Direct ML1FeatureEngine parity on Holdout bar 0 using the exact same warmup start
            const warmupStartIdx = splitIndex + 1 - split.warmupCandleCount;
            const refCfg = validateML1ConfigV6({
                ...ML1_CONFIG_D,
                symbol,
                timeframe: interval,
                expectedIntervalMs: intervalMs,
                gapDiscontinuityThresholdMs: Math.max(ML1_CONFIG_D.gapDiscontinuityThresholdMs, intervalMs * 5),
                emaPeriods: [...ML1_CONFIG_D.emaPeriods],
                atrPeriods: [...ML1_CONFIG_D.atrPeriods],
                rollingRangePeriods: [...ML1_CONFIG_D.rollingRangePeriods],
                momentumPeriods: [...ML1_CONFIG_D.momentumPeriods],
                volumeSmaPeriods: [...ML1_CONFIG_D.volumeSmaPeriods],
                cciPeriods: [...ML1_CONFIG_D.cciPeriods],
                volumeCandleSizePeriods: [...ML1_CONFIG_D.volumeCandleSizePeriods],
                smaPeriods: [...ML1_CONFIG_D.smaPeriods]
            });
            let refState = createInitialML1FeatureStateV6(refCfg);
            let refHoldout0 = null;
            for (let i = warmupStartIdx; i <= splitIndex + 1; i++) {
                const off = i * 6;
                const step = stepML1FeaturesV6(
                    {
                        time: candles[off], open: candles[off + 1], high: candles[off + 2],
                        low: candles[off + 3], close: candles[off + 4], volume: candles[off + 5],
                        isSynthetic: false
                    },
                    i - warmupStartIdx,
                    refState,
                    refCfg
                );
                refState = step.nextState;
                if (i === splitIndex + 1) refHoldout0 = step.observation;
            }
            assert(refHoldout0 !== null, 'Reference ML1FeatureEngine step missing');
            assert(Number(holdTechRows[1][atr14Idx]) === refHoldout0!.features['ATR_14'],
                'TECH CSV ATR_14 does not match ML1FeatureEngine warmed parity');
            assert(Number(holdTechRows[1][ema200Idx]) === refHoldout0!.features['EMA_200_Distance'],
                'TECH CSV EMA_200_Distance does not match ML1FeatureEngine warmed parity');

            // 9b. Technical-only export (companionTeachers: [], includeTechnicalFeatures: true)
            const techOnly = await exportCatalogTeachersToFolderOrOpfs({
                rawCandleBuffer: candles,
                symbol,
                interval,
                intervalMs,
                rootDirHandle: root,
                folderName: 'tech-only-single',
                companionTeachers: [],
                includeTechnicalFeatures: true,
                buildTimestamp: 1_800_000_000_000
            });
            const techOnlyDir = root.directories.get(techOnly.folderName)!;
            assert(techOnlyDir.files.size === 2, `Expected 2 files in technical-only export, got ${techOnlyDir.files.size}`);
            assert(techOnly.result.manifest.includesTechnicalFeatures === true &&
                techOnly.result.manifest.teachers.length === 0 &&
                techOnly.result.manifest.includedCategories.length === 1 &&
                techOnly.result.manifest.includedCategories[0] === 'TECHNICAL',
                'Technical-only manifest mismatch');

            // 9c. Rollback both split folders if TECH_ML1_CONFIG_D_Observations.csv fails during Holdout
            const rollbackRoot = new MemoryBrowserDirectory('tech-rollback-root', 'TECH_ML1_CONFIG_D_Observations.csv');
            let rolledBackWithError = false;
            try {
                await exportCatalogTeachersSplitToFolderOrOpfs({
                    rawCandleBuffer: candles,
                    symbol,
                    interval,
                    intervalMs,
                    splitTimestampInclusive: candles[splitIndex * 6],
                    rootDirHandle: rollbackRoot,
                    discoveryFolderName: 'tech-rb-discovery',
                    holdoutFolderName: 'tech-rb-holdout',
                    companionTeachers: [{ type: 'CVD_PROXY' }],
                    companionWarmupMode: 'WARMED_SUPPRESSED',
                    includeTechnicalFeatures: true
                });
            } catch (error) {
                rolledBackWithError = error instanceof Error && error.message.includes('Injected teacher-only Holdout failure');
            }
            assert(rolledBackWithError, 'Expected injected Holdout TECH write failure to surface');
            assert(rollbackRoot.directories.size === 0, 'Holdout TECH write failure must roll back both split directories');
        });

        console.log(`\nPhase G Acceptance Total: ${passed}/9 passed, 0 failed.\n`);
        return true;
    } catch (err) {
        console.error('Phase G Acceptance FAILED:', err);
        return false;
    }
}

const nodeProcess = (globalThis as typeof globalThis & {
    process?: { argv?: string[]; exit?: (code?: number) => never };
}).process;
const isDirectRun = nodeProcess?.argv?.[1]?.includes('phaseG-catalog-split-export-acceptance') ?? false;
if (isDirectRun) {
    void runPhaseGCatalogSplitExportAcceptanceTests().then(
        ok => nodeProcess?.exit?.(ok ? 0 : 1),
        err => {
            console.error(err);
            nodeProcess?.exit?.(1);
        }
    );
}
