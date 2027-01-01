import type { RawSourceTimestampBounds } from '../indicators/mlr1/dataset/ObservationBackbone';
import { getV51FileNames } from '../indicators/mlr1/pipeline/V5CsvSerializer';
import type {
    CompanionTeacherSelection,
    CompanionWarmupMode
} from './CatalogTeacherStreamRunner';
import {
    StreamingDatasetExporter,
    exportV51SplitToSinks,
    type StreamingSink
} from './StreamingDatasetExporter';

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
