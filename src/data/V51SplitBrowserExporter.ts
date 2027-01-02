import type { RawSourceTimestampBounds } from '../indicators/mlr1/dataset/ObservationBackbone';
import { getV51FileNames } from '../indicators/mlr1/pipeline/V5CsvSerializer';
import type {
    CompanionTeacherSelection,
    CompanionWarmupMode
} from './CatalogTeacherStreamRunner';
import {
    runCatalogTeacherStreamExport,
    type CatalogTeacherStreamResult
} from './CatalogTeacherStreamRunner';
import {
    StreamingDatasetExporter,
    exportV51SplitToSinks,
    type StreamingSink
} from './StreamingDatasetExporter';

function makeCatalogDirectorySink(folderHandle: any, locationKey: string): StreamingSink {
    const writableMap = new Map<string, any>();
    return {
        getLocationKey: () => locationKey,
        openFile: async fileName => {
            const fileHandle = await folderHandle.getFileHandle(fileName, { create: true });
            writableMap.set(fileName, await fileHandle.createWritable());
        },
        writeChunk: async (fileName, data) => {
            const writable = writableMap.get(fileName);
            if (!writable) throw new Error(`Catalog Teacher Sink Error: '${fileName}' is not open.`);
            await writable.write(data);
        },
        closeFile: async fileName => {
            const writable = writableMap.get(fileName);
            if (!writable) return;
            writableMap.delete(fileName);
            await writable.close();
        },
        deleteFile: async fileName => {
            const writable = writableMap.get(fileName);
            if (writable) {
                writableMap.delete(fileName);
                try { await writable.abort(); } catch { }
            }
            try {
                await folderHandle.removeEntry(fileName);
            } catch (error: any) {
                if (error?.name !== 'NotFoundError') throw error;
            }
        }
    };
}

async function getCatalogExportParent(rootDirHandle: any): Promise<{
    readonly parentHandle: any;
    readonly destinationType: 'directory_picker' | 'opfs';
}> {
    if (rootDirHandle != null) {
        return { parentHandle: rootDirHandle, destinationType: 'directory_picker' };
    }
    if (!StreamingDatasetExporter.isOpfsSupported()) {
        throw new Error('Neither File System Access API nor OPFS is supported.');
    }
    return { parentHandle: await navigator.storage.getDirectory(), destinationType: 'opfs' };
}

async function assertDirectoryAbsent(parentHandle: any, directoryName: string): Promise<void> {
    try {
        await parentHandle.getDirectoryHandle(directoryName);
        throw new Error(`Catalog Teacher Export Error: destination folder '${directoryName}' already exists.`);
    } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
    }
}

async function downloadCatalogFiles(
    folderHandle: any,
    fileNames: readonly string[],
    prefix: string
): Promise<void> {
    if (typeof document === 'undefined') {
        throw new Error('Catalog Teacher OPFS export requires a DOM for browser download fallback.');
    }
    for (const fileName of fileNames) {
        const fileHandle = await folderHandle.getFileHandle(fileName);
        const file = await fileHandle.getFile();
        const url = URL.createObjectURL(file);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${prefix}${fileName}`;
        document.body.appendChild(anchor);
        anchor.click();
        setTimeout(() => {
            anchor.remove();
            URL.revokeObjectURL(url);
        }, 1500);
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

export interface CatalogTeachersBrowserExportResult {
    readonly result: CatalogTeacherStreamResult;
    readonly destinationType: 'directory_picker' | 'opfs';
    readonly folderName: string;
}

export async function exportCatalogTeachersToFolderOrOpfs(params: {
    readonly rawCandleBuffer: Float64Array;
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly rootDirHandle?: any;
    readonly folderName?: string;
    readonly companionTeachers: readonly CompanionTeacherSelection[];
    readonly companionWarmupMode?: CompanionWarmupMode;
    readonly includeTechnicalFeatures?: boolean;
    readonly signal?: AbortSignal;
    readonly buildTimestamp?: number;
    readonly onProgress?: (pct: number, detail: string) => void;
}): Promise<CatalogTeachersBrowserExportResult> {
    const executionId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const folderName = params.folderName ?? `MLR1_${params.symbol}_${params.interval}_Teachers_${executionId}`;
    const { parentHandle, destinationType } = await getCatalogExportParent(params.rootDirHandle);
    await assertDirectoryAbsent(parentHandle, folderName);
    const folderHandle = await parentHandle.getDirectoryHandle(folderName, { create: true });
    const sink = makeCatalogDirectorySink(folderHandle, `${destinationType}:${folderName}`);
    try {
        const result = await runCatalogTeacherStreamExport({
            sink,
            symbol: params.symbol,
            timeframe: params.interval,
            baseIntervalMs: params.intervalMs,
            candleBuffer: params.rawCandleBuffer,
            splitName: 'single',
            splitStartTimestamp: params.rawCandleBuffer[0],
            companionTeachers: params.companionTeachers,
            companionWarmupMode: params.companionWarmupMode,
            includeTechnicalFeatures: params.includeTechnicalFeatures,
            linkedV51ManifestSha256: null,
            signal: params.signal,
            buildTimestamp: params.buildTimestamp,
            onProgress: (processed, total, detail) => {
                params.onProgress?.(Math.floor(processed / Math.max(1, total) * 100), detail);
            }
        });
        if (destinationType === 'opfs') {
            await downloadCatalogFiles(folderHandle, result.fileNames, '');
            setTimeout(() => {
                void parentHandle.removeEntry(folderName, { recursive: true }).catch(() => { });
            }, 10_000);
        }
        return Object.freeze({ result, destinationType, folderName });
    } catch (error) {
        await parentHandle.removeEntry(folderName, { recursive: true }).catch(() => { });
        throw error;
    }
}

export interface CatalogTeachersSplitBrowserExportResult {
    readonly discovery: CatalogTeacherStreamResult;
    readonly holdout: CatalogTeacherStreamResult;
    readonly destinationType: 'directory_picker' | 'opfs';
    readonly discoveryFolderName: string;
    readonly holdoutFolderName: string;
    readonly warmupCandleCount: number;
}

export async function exportCatalogTeachersSplitToFolderOrOpfs(params: {
    readonly rawCandleBuffer: Float64Array;
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly splitTimestampInclusive: number;
    readonly rootDirHandle?: any;
    readonly discoveryFolderName?: string;
    readonly holdoutFolderName?: string;
    readonly maxWarmupCandles?: number;
    readonly companionTeachers: readonly CompanionTeacherSelection[];
    readonly companionWarmupMode?: CompanionWarmupMode;
    readonly includeTechnicalFeatures?: boolean;
    readonly signal?: AbortSignal;
    readonly buildTimestamp?: number;
    readonly onProgress?: (pct: number, detail: string) => void;
}): Promise<CatalogTeachersSplitBrowserExportResult> {
    const { rawCandleBuffer, intervalMs } = params;
    if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length < 12 || rawCandleBuffer.length % 6 !== 0) {
        throw new Error('Catalog Teacher Split Error: malformed or empty candle buffer.');
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
        throw new Error('Catalog Teacher Split Error: intervalMs must be a positive safe integer.');
    }
    const total = rawCandleBuffer.length / 6;
    let discoveryEndIndex = -1;
    for (let i = 0; i < total; i++) {
        if (rawCandleBuffer[i * 6] <= params.splitTimestampInclusive) discoveryEndIndex = i;
    }
    if (discoveryEndIndex < 0 || discoveryEndIndex >= total - 1) {
        throw new Error('Catalog Teacher Split Error: split timestamp must leave at least one bar in Discovery and Holdout.');
    }
    const maxWarmupCandles = params.maxWarmupCandles ?? 1050;
    if (!Number.isSafeInteger(maxWarmupCandles) || maxWarmupCandles < 0 || maxWarmupCandles > 1050) {
        throw new Error('Catalog Teacher Split Error: maxWarmupCandles must be an integer from 0 through 1050.');
    }
    const warmupMode = params.companionWarmupMode ?? 'WARMED_SUPPRESSED';
    const holdoutStartIndex = discoveryEndIndex + 1;
    let warmupStartIndex = holdoutStartIndex;
    if (warmupMode === 'WARMED_SUPPRESSED' && maxWarmupCandles > 0) {
        warmupStartIndex = Math.max(0, holdoutStartIndex - maxWarmupCandles);
        while (warmupStartIndex < holdoutStartIndex &&
            rawCandleBuffer[warmupStartIndex * 6] % 900_000 !== 0) {
            warmupStartIndex++;
        }
    }
    const warmupCandleCount = warmupMode === 'WARMED_SUPPRESSED'
        ? holdoutStartIndex - warmupStartIndex
        : 0;
    const discoveryBuffer = rawCandleBuffer.subarray(0, (discoveryEndIndex + 1) * 6);
    const holdoutBuffer = rawCandleBuffer.subarray(holdoutStartIndex * 6);
    const warmupBuffer = warmupCandleCount > 0
        ? rawCandleBuffer.subarray(warmupStartIndex * 6, holdoutStartIndex * 6)
        : undefined;
    const executionId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const discoveryFolderName = params.discoveryFolderName ?? `MLR1_${params.symbol}_${params.interval}_Teachers_Discovery_${executionId}`;
    const holdoutFolderName = params.holdoutFolderName ?? `MLR1_${params.symbol}_${params.interval}_Teachers_Holdout_${executionId}`;
    const { parentHandle, destinationType } = await getCatalogExportParent(params.rootDirHandle);
    await assertDirectoryAbsent(parentHandle, discoveryFolderName);
    await assertDirectoryAbsent(parentHandle, holdoutFolderName);
    const includeTechnicalFeatures = params.includeTechnicalFeatures === true;
    try {
        const discoveryHandle = await parentHandle.getDirectoryHandle(discoveryFolderName, { create: true });
        const holdoutHandle = await parentHandle.getDirectoryHandle(holdoutFolderName, { create: true });
        const discoverySink = makeCatalogDirectorySink(discoveryHandle, `${destinationType}:${discoveryFolderName}`);
        const holdoutSink = makeCatalogDirectorySink(holdoutHandle, `${destinationType}:${holdoutFolderName}`);
        const discovery = await runCatalogTeacherStreamExport({
            sink: discoverySink,
            symbol: params.symbol,
            timeframe: params.interval,
            baseIntervalMs: intervalMs,
            candleBuffer: discoveryBuffer,
            splitName: 'discovery',
            splitStartTimestamp: discoveryBuffer[0],
            companionTeachers: params.companionTeachers,
            companionWarmupMode: 'COLD_TEACHER_ISOLATED',
            includeTechnicalFeatures,
            linkedV51ManifestSha256: null,
            signal: params.signal,
            buildTimestamp: params.buildTimestamp,
            onProgress: (processed, totalWork, detail) => params.onProgress?.(
                Math.floor(processed / Math.max(1, totalWork) * 50),
                `Discovery: ${detail}`
            )
        });
        const holdout = await runCatalogTeacherStreamExport({
            sink: holdoutSink,
            symbol: params.symbol,
            timeframe: params.interval,
            baseIntervalMs: intervalMs,
            candleBuffer: holdoutBuffer,
            warmupBuffer,
            splitName: 'holdout',
            splitStartTimestamp: holdoutBuffer[0],
            companionTeachers: params.companionTeachers,
            companionWarmupMode: warmupMode,
            includeTechnicalFeatures,
            linkedV51ManifestSha256: null,
            signal: params.signal,
            buildTimestamp: params.buildTimestamp,
            onProgress: (processed, totalWork, detail) => params.onProgress?.(
                50 + Math.floor(processed / Math.max(1, totalWork) * 50),
                `Holdout: ${detail}`
            )
        });
        if (destinationType === 'opfs') {
            await downloadCatalogFiles(discoveryHandle, discovery.fileNames, 'Discovery__');
            await downloadCatalogFiles(holdoutHandle, holdout.fileNames, 'Holdout__');
            setTimeout(() => {
                void parentHandle.removeEntry(discoveryFolderName, { recursive: true }).catch(() => { });
                void parentHandle.removeEntry(holdoutFolderName, { recursive: true }).catch(() => { });
            }, 10_000);
        }
        return Object.freeze({
            discovery,
            holdout,
            destinationType,
            discoveryFolderName,
            holdoutFolderName,
            warmupCandleCount
        });
    } catch (error) {
        await Promise.all([
            parentHandle.removeEntry(discoveryFolderName, { recursive: true }).catch(() => { }),
            parentHandle.removeEntry(holdoutFolderName, { recursive: true }).catch(() => { })
        ]);
        throw error;
    }
}

export async function exportV51SplitToFolderOrOpfs(params: {
    readonly rawCandleBuffer: Float64Array;
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly splitTimestampInclusive: number;
    readonly rootDirHandle?: any;
    readonly discoveryFolderName?: string;
    readonly holdoutFolderName?: string;
    readonly holdoutWarmupMode?: 'CAUSALLY_WARMED' | 'COLD_START';
    readonly maxWarmupCandles?: number;
    readonly include3m5mMtf?: boolean;
    readonly requireContiguous?: boolean;
    readonly requireFullAudit?: boolean;
    readonly requirePositiveWarmup?: boolean;
    readonly buildTimestamp?: number;
    readonly onProgress?: (pct: number, detail: string) => void;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
    readonly companionTeachers?: readonly CompanionTeacherSelection[];
    readonly companionWarmupMode?: CompanionWarmupMode;
    readonly signal?: AbortSignal;
}): Promise<{
    readonly result: Awaited<ReturnType<typeof exportV51SplitToSinks>>;
    readonly destinationType: 'directory_picker' | 'opfs';
    readonly discoveryFolderName: string;
    readonly holdoutFolderName: string;
}> {
    const requirePositiveWarmup = params.requirePositiveWarmup ?? true;
    const executionId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const discoveryFolderName = params.discoveryFolderName ?? `MLR1_${params.symbol}_${params.interval}_V5_1_Discovery_${executionId}`;
    const holdoutFolderName = params.holdoutFolderName ?? `MLR1_${params.symbol}_${params.interval}_V5_1_Holdout_${executionId}`;

    let parentHandle: any;
    let destinationType: 'directory_picker' | 'opfs';
    if (params.rootDirHandle) {
        parentHandle = params.rootDirHandle;
        destinationType = 'directory_picker';
    } else if (StreamingDatasetExporter.isOpfsSupported()) {
        parentHandle = await navigator.storage.getDirectory();
        destinationType = 'opfs';
    } else {
        throw new Error('Neither File System Access API nor OPFS is supported.');
    }

    const discoveryHandle = await parentHandle.getDirectoryHandle(discoveryFolderName, { create: true });
    const holdoutHandle = await parentHandle.getDirectoryHandle(holdoutFolderName, { create: true });

    const makeSink = (folderHandle: any, locationKey: string): StreamingSink => {
        const writableMap = new Map<string, any>();
        return {
            getLocationKey: () => locationKey,
            openFile: async (fileName: string) => {
                const fileHandle = await folderHandle.getFileHandle(fileName, { create: true });
                writableMap.set(fileName, await fileHandle.createWritable());
            },
            writeChunk: async (fileName: string, data: Uint8Array) => {
                const writable = writableMap.get(fileName);
                if (!writable) throw new Error(`V5.1 Sink Error: '${fileName}' is not open.`);
                await writable.write(data);
            },
            closeFile: async (fileName: string) => {
                const writable = writableMap.get(fileName);
                if (!writable) return;
                try {
                    await writable.close();
                } catch (closeErr) {
                    try { await writable.abort(); } catch { }
                    throw closeErr;
                } finally {
                    writableMap.delete(fileName);
                }
            },
            readFile: async (fileName: string) => {
                const fileHandle = await folderHandle.getFileHandle(fileName);
                return await (await fileHandle.getFile()).text();
            },
            deleteFile: async (fileName: string) => {
                const writable = writableMap.get(fileName);
                if (writable) {
                    writableMap.delete(fileName);
                    try { await writable.abort(); } catch { }
                }
                try {
                    await folderHandle.removeEntry(fileName);
                } catch (e: any) {
                    if (e?.name !== 'NotFoundError') throw e;
                }
            },
            isSameDirectory: async (other: StreamingSink) => {
                return typeof other.getLocationKey === 'function' &&
                    other.getLocationKey() === locationKey;
            }
        } as StreamingSink;
    };

    const discoverySink = makeSink(
        discoveryHandle,
        `${destinationType}:${discoveryFolderName}`
    );
    const holdoutSink = makeSink(
        holdoutHandle,
        `${destinationType}:${holdoutFolderName}`
    );

    const includeMtf = params.include3m5mMtf ?? true;
    const warmupMode = params.holdoutWarmupMode ?? 'CAUSALLY_WARMED';
    const maxWarmup = params.maxWarmupCandles ?? 1050;
    let discoveryEndIndex = -1;
    for (let i = 0; i < params.rawCandleBuffer.length / 6; i++) {
        const ts = params.rawCandleBuffer[i * 6];
        if (ts <= params.splitTimestampInclusive) discoveryEndIndex = i;
    }
    if (discoveryEndIndex < 0) {
        throw new Error('V5.1 Production Holdout Guard: splitTimestamp has no Discovery candle.');
    }
    let warmStartIndex = discoveryEndIndex + 1;
    if (warmupMode === 'CAUSALLY_WARMED' && maxWarmup > 0) {
        warmStartIndex = Math.max(0, discoveryEndIndex + 1 - maxWarmup);
        if (includeMtf) {
            let alignedIndex = warmStartIndex;
            while (alignedIndex <= discoveryEndIndex &&
                params.rawCandleBuffer[alignedIndex * 6] % 900_000 !== 0) {
                alignedIndex++;
            }
            warmStartIndex = alignedIndex <= discoveryEndIndex ? alignedIndex : discoveryEndIndex + 1;
        }
    }
    const warmupCandleCount = warmupMode === 'CAUSALLY_WARMED' && maxWarmup > 0
        ? Math.max(0, discoveryEndIndex + 1 - warmStartIndex)
        : 0;
    const warmupContract = warmupCandleCount > 0 ? 'FEATURE_MTF_ONLY' : 'NONE';

    let result: Awaited<ReturnType<typeof exportV51SplitToSinks>>;
    try {
        const { exportV51ToFolderOrOpfsInWorker } = await import('../workers/V51StreamingExportWorkerClient');
        result = await exportV51SplitToSinks({
            rawCandleBuffer: params.rawCandleBuffer,
            symbol: params.symbol,
            interval: params.interval,
            intervalMs: params.intervalMs,
            splitTimestampInclusive: params.splitTimestampInclusive,
            discoverySink,
            holdoutSink,
            holdoutWarmupMode: params.holdoutWarmupMode,
            maxWarmupCandles: params.maxWarmupCandles,
            include3m5mMtf: params.include3m5mMtf,
            requireContiguous: params.requireContiguous,
            requireFullAudit: params.requireFullAudit,
            buildTimestamp: params.buildTimestamp,
            onProgress: params.onProgress,
            sourceTimestampBounds: params.sourceTimestampBounds,
            companionTeachers: params.companionTeachers,
            companionWarmupMode: params.companionWarmupMode,
            signal: params.signal,
            runExport: typeof Worker === 'undefined' ? undefined : exportV51ToFolderOrOpfsInWorker,
            onBeforeCommit: requirePositiveWarmup
                ? async () => {
                    if (warmupContract !== 'FEATURE_MTF_ONLY' ||
                        warmupCandleCount <= 0 ||
                        warmupCandleCount > 1050) {
                        throw new Error(
                            'V5.1 Production Holdout Guard: positive warm-up must be FEATURE_MTF_ONLY and contain 1..1050 candles.'
                        );
                    }
                    const warmupStartTimestamp = params.rawCandleBuffer[warmStartIndex * 6];
                    if (includeMtf && warmupStartTimestamp % 900_000 !== 0) {
                        throw new Error(
                            'V5.1 Production Holdout Guard: warm-up start is not aligned to a 900_000 ms UTC boundary.'
                        );
                    }
                }
                : undefined
        });

        if (destinationType === 'opfs') {
            if (typeof document === 'undefined') {
                throw new Error('V5.1 Split Export requires Chrome/Edge folder picker (DOM unavailable for browser download fallback).');
            }
            const fileNames = getV51FileNames(params.symbol, params.interval);
            const orderedNames = [
                fileNames.manifestFileName,
                fileNames.continuousFileName,
                fileNames.lifecycleFileName,
                fileNames.dtfxZoneSummaryFileName,
                fileNames.representationFileName,
                fileNames.strategyEventsFileName
            ];
            const splitTargets: ReadonlyArray<readonly ['Discovery' | 'Holdout', any, readonly string[]]> = [
                [
                    'Discovery',
                    discoveryHandle,
                    result.discovery.companionExport ? result.discovery.companionExport.fileNames : []
                ],
                [
                    'Holdout',
                    holdoutHandle,
                    result.holdout.companionExport ? result.holdout.companionExport.fileNames : []
                ]
            ];
            for (const [splitTag, folderHandle, companionFiles] of splitTargets) {
                for (const name of [...orderedNames, ...companionFiles]) {
                    const fileHandle = await folderHandle.getFileHandle(name);
                    const diskFile: File = await fileHandle.getFile();
                    const url = URL.createObjectURL(diskFile);
                    const anchor = document.createElement('a');
                    anchor.href = url;
                    anchor.download = `${splitTag}__${name}`;
                    document.body.appendChild(anchor);
                    anchor.click();
                    setTimeout(() => {
                        if (anchor.parentNode) document.body.removeChild(anchor);
                        URL.revokeObjectURL(url);
                    }, 1500);
                    await new Promise(resolve => setTimeout(resolve, 250));
                }
            }
            setTimeout(() => {
                if (typeof parentHandle?.removeEntry === 'function') {
                    parentHandle.removeEntry(discoveryFolderName, { recursive: true }).catch(() => { });
                    parentHandle.removeEntry(holdoutFolderName, { recursive: true }).catch(() => { });
                }
            }, 10_000);
        }
    } catch (err) {
        if (typeof parentHandle?.removeEntry === 'function') {
            await parentHandle.removeEntry(discoveryFolderName, { recursive: true }).catch(() => { });
            await parentHandle.removeEntry(holdoutFolderName, { recursive: true }).catch(() => { });
        }
        throw err;
    }

    return Object.freeze({
        result,
        destinationType,
        discoveryFolderName,
        holdoutFolderName
    });
}
