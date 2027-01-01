import type {
    V51StreamingExportResult,
    V5StreamingExportRequest
} from '../data/StreamingDatasetExporter';

const MAX_IN_FLIGHT_BYTES = 192 * 1024 * 1024;

class InFlightWriteBudget {
    private activeBytes = 0;
    private readonly waiters: Array<() => void> = [];

    public async acquire(bytes: number): Promise<void> {
        if (bytes > MAX_IN_FLIGHT_BYTES) throw new Error('V5.1 Worker Error: chunk exceeds global in-flight memory budget.');
        while (this.activeBytes + bytes > MAX_IN_FLIGHT_BYTES) {
            await new Promise<void>(resolve => this.waiters.push(resolve));
        }
        this.activeBytes += bytes;
    }

    public release(bytes: number): void {
        this.activeBytes -= bytes;
        this.waiters.shift()?.();
    }
}

const inFlightWriteBudget = new InFlightWriteBudget();

function makeError(error: { readonly name?: string; readonly message?: string }): Error {
    const result = new Error(error.message ?? 'V5.1 export worker failed.');
    result.name = error.name ?? 'Error';
    return result;
}

function copyBuffer(data: Float64Array): ArrayBuffer {
    return data.slice().buffer;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const error = new Error('V5.1 Export cancelled by user.');
        error.name = 'AbortError';
        throw error;
    }
}

async function exportOnMainThread(request: V5StreamingExportRequest): Promise<V51StreamingExportResult> {
    const { exportV51ToFolderOrOpfs } = await import('../data/StreamingDatasetExporter');
    return exportV51ToFolderOrOpfs(request);
}

export async function exportV51ToFolderOrOpfsInWorker(
    request: V5StreamingExportRequest
): Promise<V51StreamingExportResult> {
    if (typeof Worker === 'undefined') return exportOnMainThread(request);
    throwIfAborted(request.signal);

    const worker = new Worker(new URL('./V51StreamingExport.worker.ts', import.meta.url), { type: 'module' });
    const openedFiles = new Set<string>();
    const createdFiles = new Set<string>();
    const activeSinkOperations = new Set<Promise<void>>();
    let settled = false;
    let cancelled = false;

    return new Promise<V51StreamingExportResult>((resolve, reject) => {
        const settle = (error?: Error, result?: V51StreamingExportResult) => {
            if (settled) return;
            settled = true;
            request.signal?.removeEventListener('abort', handleAbort);
            worker.terminate();
            if (error) reject(error);
            else resolve(result!);
        };

        const handleAbort = () => {
            cancelled = true;
            worker.postMessage({ type: 'CANCEL' });
        };
        request.signal?.addEventListener('abort', handleAbort, { once: true });

        const sinkOperation = async (message: {
            readonly id: number;
            readonly operation: string;
            readonly fileName: string;
            readonly data?: Uint8Array;
        }) => {
            let value: unknown;
            let bytes = 0;
            try {
                switch (message.operation) {
                    case 'openFile':
                        await request.sink.openFile(message.fileName);
                        openedFiles.add(message.fileName);
                        createdFiles.add(message.fileName);
                        break;
                    case 'writeChunk':
                        if (!message.data) throw new Error('V5.1 Worker Error: writeChunk request has no bytes.');
                        bytes = message.data.byteLength;
                        await inFlightWriteBudget.acquire(bytes);
                        try {
                            await request.sink.writeChunk(message.fileName, message.data);
                        } finally {
                            inFlightWriteBudget.release(bytes);
                        }
                        break;
                    case 'closeFile':
                        await request.sink.closeFile(message.fileName);
                        openedFiles.delete(message.fileName);
                        break;
                    case 'readFile':
                        if (!request.sink.readFile) throw new Error('V5.1 Worker Error: sink does not support readFile().');
                        value = await request.sink.readFile(message.fileName);
                        break;
                    case 'deleteFile':
                        if (!request.sink.deleteFile) throw new Error('V5.1 Worker Error: sink does not support deleteFile().');
                        await request.sink.deleteFile(message.fileName);
                        openedFiles.delete(message.fileName);
                        createdFiles.delete(message.fileName);
                        break;
                    default:
                        throw new Error(`V5.1 Worker Error: unsupported sink operation '${message.operation}'.`);
                }
                worker.postMessage({ type: 'SINK_RESULT', id: message.id, value });
            } catch (error) {
                worker.postMessage({
                    type: 'SINK_RESULT',
                    id: message.id,
                    error: {
                        name: error instanceof Error ? error.name : 'Error',
                        message: error instanceof Error ? error.message : String(error)
                    }
                });
            }
        };

        worker.onmessage = event => {
            const message = event.data;
            if (message.type === 'SINK') {
                const operation = sinkOperation(message);
                activeSinkOperations.add(operation);
                void operation.then(
                    () => activeSinkOperations.delete(operation),
                    () => activeSinkOperations.delete(operation)
                );
            } else if (message.type === 'PROGRESS') {
                request.onProgress?.(message.processed, message.total);
            } else if (message.type === 'RESULT') {
                settle(undefined, message.result as V51StreamingExportResult);
            } else if (message.type === 'ERROR') {
                settle(makeError(message.error));
            }
        };

        worker.onerror = event => {
            event.preventDefault();
            settle(new Error(event.message || 'V5.1 export worker crashed.'));
        };

        const { sink: _sink, signal: _signal, onProgress: _onProgress, rawCandleBuffer, warmupCandleBuffer, ...workerRequest } = request;
        const requestedChunkSize = Math.max(256, Math.floor(workerRequest.chunkSizeBytes ?? 2 * 1024 * 1024));
        const boundedWorkerRequest = {
            ...workerRequest,
            chunkSizeBytes: Math.min(requestedChunkSize, 2 * 1024 * 1024),
            companionTeachers: workerRequest.companionTeachers?.map(sel => ({
                type: sel.type,
                ...(sel.params ? { params: { ...sel.params } } : {})
            }))
        };
        const rawBuffer = copyBuffer(rawCandleBuffer);
        const warmupBuffer = warmupCandleBuffer ? copyBuffer(warmupCandleBuffer) : undefined;
        worker.postMessage({
            type: 'START',
            rawBuffer,
            warmupBuffer,
            request: boundedWorkerRequest
        }, warmupBuffer ? [rawBuffer, warmupBuffer] : [rawBuffer]);
    }).catch(async error => {
        await Promise.allSettled(activeSinkOperations);
        const cleanupErrors: unknown[] = [];
        for (const fileName of openedFiles) {
            try { await request.sink.closeFile(fileName); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
        }
        if (request.sink.deleteFile) {
            for (const fileName of createdFiles) {
                try {
                    await request.sink.deleteFile(fileName);
                    createdFiles.delete(fileName);
                } catch (cleanupError) {
                    cleanupErrors.push(cleanupError);
                }
            }
        }
        if (cancelled || request.signal?.aborted) {
            const cancelledError = new Error('V5.1 Export cancelled by user.');
            cancelledError.name = 'AbortError';
            error = cancelledError;
        }
        if (cleanupErrors.length > 0) {
            throw new AggregateError([error, ...cleanupErrors], 'V5.1 Worker Error: export failed and cleanup encountered errors.');
        }
        throw error;
    });
}
