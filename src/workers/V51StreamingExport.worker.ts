import { exportV51ToFolderOrOpfs, type StreamingSink } from '../data/StreamingDatasetExporter';

type StartMessage = {
    readonly type: 'START';
    readonly rawBuffer: ArrayBuffer;
    readonly warmupBuffer?: ArrayBuffer;
    readonly request: {
        readonly symbol: string;
        readonly interval: string;
        readonly intervalMs: number;
        readonly timeframes?: readonly ('1m' | '3m' | '5m')[];
        readonly include3m5mMtf?: boolean;
        readonly requireContiguous?: boolean;
        readonly sourceTimestampBounds?: { readonly startTimestamp: number; readonly endTimestamp: number };
        readonly buildTimestamp?: number;
        readonly chunkSizeBytes?: number;
        readonly yieldIntervalCandles?: number;
        readonly requireFullAudit?: boolean;
        readonly splitName?: 'single' | 'discovery' | 'holdout';
        readonly companionTeachers?: readonly {
            readonly type: string;
            readonly params?: Readonly<Record<string, unknown>>;
        }[];
        readonly companionWarmupMode?: 'COLD_TEACHER_ISOLATED' | 'WARMED_SUPPRESSED';
    };
};

type WorkerMessage =
    | StartMessage
    | { readonly type: 'CANCEL' }
    | { readonly type: 'SINK_RESULT'; readonly id: number; readonly value?: unknown; readonly error?: { readonly name: string; readonly message: string } };

type WorkerScope = {
    onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null;
    postMessage(message: unknown, transfer?: Transferable[]): void;
};

const scope = self as unknown as WorkerScope;
let nextRequestId = 0;
let controller: AbortController | null = null;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

function requestSink(operation: string, fileName: string, data?: Uint8Array): Promise<unknown> {
    const id = nextRequestId++;
    const promise = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
    const message = { type: 'SINK', id, operation, fileName, data };
    if (data) scope.postMessage(message, [data.buffer]);
    else scope.postMessage(message);
    return promise;
}

scope.onmessage = event => {
    const message = event.data;
    if (message.type === 'SINK_RESULT') {
        const callback = pending.get(message.id);
        if (!callback) return;
        pending.delete(message.id);
        if (message.error) {
            const error = new Error(message.error.message);
            error.name = message.error.name;
            callback.reject(error);
        } else {
            callback.resolve(message.value);
        }
        return;
    }

    if (message.type === 'CANCEL') {
        controller?.abort();
        return;
    }
    if (message.type !== 'START') return;

    controller = new AbortController();
    const sink: StreamingSink = {
        openFile: async fileName => { await requestSink('openFile', fileName); },
        writeChunk: async (fileName, data) => { await requestSink('writeChunk', fileName, data); },
        closeFile: async fileName => { await requestSink('closeFile', fileName); },
        readFile: async fileName => await requestSink('readFile', fileName) as string,
        deleteFile: async fileName => { await requestSink('deleteFile', fileName); }
    };

    void exportV51ToFolderOrOpfs({
        ...message.request,
        rawCandleBuffer: new Float64Array(message.rawBuffer),
        warmupCandleBuffer: message.warmupBuffer
            ? new Float64Array(message.warmupBuffer)
            : undefined,
        sink,
        signal: controller.signal,
        onProgress: (processed, total) => scope.postMessage({ type: 'PROGRESS', processed, total })
    }).then(result => {
        scope.postMessage({ type: 'RESULT', result });
    }).catch(error => {
        scope.postMessage({
            type: 'ERROR',
            error: {
                name: error instanceof Error ? error.name : 'Error',
                message: error instanceof Error ? error.message : String(error)
            }
        });
    }).finally(() => {
        for (const callback of pending.values()) callback.reject(new Error('Export worker stopped before completing sink operation.'));
        pending.clear();
        controller = null;
    });
};
