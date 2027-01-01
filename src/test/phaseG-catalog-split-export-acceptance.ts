import {
    getCatalogTeacherCsvFileNames,
    getCatalogTeachersManifestFileName,
    runCatalogTeacherStreamExport,
    type CatalogTeachersManifest,
    type CompanionTeacherSelection
} from '../data/CatalogTeacherStreamRunner';
import { exportDynamicTeacherToSinks } from '../data/DynamicTeacherExporter';
import {
    exportV51SplitToSinks,
    IncrementalSha256,
    type StreamingSink
} from '../data/StreamingDatasetExporter';
import { getIndicatorCatalogEntry } from '../indicators/IndicatorCatalog';
import { CausalTeacherIndicator } from '../indicators/CausalTeacherIndicator';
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

        console.log(`\nPhase G Acceptance Total: ${passed}/5 passed, 0 failed.\n`);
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
