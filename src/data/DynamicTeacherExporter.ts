import { IncrementalSha256, type StreamingSink } from './StreamingDatasetExporter';
import { serializeCsvRecord } from '../indicators/mlr1/pipeline/CsvRecords';
import {
    CausalTeacherIndicator,
    stableSerializeState,
    validateCausalTeacherBarBoundary,
    validateTeacherExportSpec,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type TeacherExportRole,
    type TeacherTelemetryColumnDef
} from '../indicators/CausalTeacherIndicator';
import { getIndicatorCatalogEntry } from '../indicators/IndicatorCatalog';
import type { BaseIndicator } from '../indicators/Indicator';
import { TIER_C_V5_1_QUARANTINE_LIST } from '../indicators/mlr1/pipeline/V5OutcomeContracts';

const QUARANTINE_EXACT_LOWER = new Set(TIER_C_V5_1_QUARANTINE_LIST.map(k => k.toLowerCase()));
const QUARANTINE_NO_UNDERSCORE = new Set(
    TIER_C_V5_1_QUARANTINE_LIST.map(k => k.toLowerCase().replace(/_/g, ''))
);

function isQuarantinedKey(key: string): boolean {
    const lower = key.toLowerCase();
    const stripped = lower.replace(/^tiera_|^v5_/, '');
    const noUnderscore = lower.replace(/_/g, '');
    return (
        QUARANTINE_EXACT_LOWER.has(lower) ||
        QUARANTINE_EXACT_LOWER.has(stripped) ||
        QUARANTINE_NO_UNDERSCORE.has(noUnderscore)
    );
}

export function assertZeroTierCLeakageRecursive(
    value: unknown,
    path: string,
    seen = new WeakSet<object>()
): void {
    if (value === null || typeof value !== 'object') return;
    const obj = value as object;
    if (seen.has(obj) || ArrayBuffer.isView(obj)) return;
    seen.add(obj);

    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i++) {
            assertZeroTierCLeakageRecursive(obj[i], `${path}[${i}]`, seen);
        }
        return;
    }

    if (obj instanceof Map) {
        for (const [k, v] of obj.entries()) {
            if (typeof k === 'string' && isQuarantinedKey(k)) {
                throw new Error(`Tier-C Leakage Detected at '${path}[${k}]'`);
            }
            assertZeroTierCLeakageRecursive(k, `${path}.<key>`, seen);
            assertZeroTierCLeakageRecursive(v, `${path}[${String(k)}]`, seen);
        }
        return;
    }

    if (obj instanceof Set) {
        let idx = 0;
        for (const v of obj.values()) {
            assertZeroTierCLeakageRecursive(v, `${path}{${idx++}}`, seen);
        }
        return;
    }

    for (const [key, val] of Object.entries(obj)) {
        if (isQuarantinedKey(key)) {
            throw new Error(`Tier-C Leakage Detected at '${path}.${key}'`);
        }
        assertZeroTierCLeakageRecursive(val, `${path}.${key}`, seen);
    }
}

function readValidatedBarIndex(
    raw: unknown,
    fallback: number,
    label: string,
    barIdx: number
): number {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
        throw new Error(`Dynamic Teacher Export Error: invalid ${label} (${String(raw)}) at bar ${barIdx}.`);
    }
    return raw;
}

export interface DynamicTeacherExportRequest<TConfig, TState, TTelemetry> {
    readonly indicator: CausalTeacherIndicator<TConfig, TState, TTelemetry> | string;
    readonly rawCandleBuffer: Float64Array;
    readonly symbol: string;
    readonly timeframe: string;
    readonly intervalMs: number;
    readonly sink: StreamingSink;
    readonly signal?: AbortSignal;
    readonly onProgress?: (processed: number, total: number) => void;
    readonly buildTimestamp?: number;
}

export interface DynamicTeacherExportResult {
    readonly manifest: DynamicTeacherManifest;
    readonly manifestJson: string;
    readonly fileNames: DynamicTeacherFileNames;
    readonly fileChecksums: Readonly<Record<string, string>>;
}

export interface DynamicTeacherFileNames {
    readonly observations: string;
    readonly events: string;
    readonly manifest: string;
}

export interface DynamicTeacherManifest {
    readonly teacherId: string;
    readonly schemaVersion: string;
    readonly role: TeacherExportRole;
    readonly symbol: string;
    readonly timeframe: string;
    readonly candleCount: number;
    readonly eventCount: number;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
    readonly exportSchema: readonly {
        readonly name: string;
        readonly type: string;
        readonly nullable: boolean;
    }[];
    readonly fileChecksums: Readonly<Record<string, string>>;
    readonly buildTimestamp: number;
}

export interface DynamicTeacherBrowserExportResult extends DynamicTeacherExportResult {
    readonly destinationType: 'directory_picker' | 'opfs';
    readonly folderName: string;
}

function assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new DOMException('Export aborted.', 'AbortError');
    }
}

function safeFilePart(value: string, label: string): string {
    const safe = value.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    if (!safe) throw new Error(`Dynamic Teacher Export Error: ${label} cannot be empty.`);
    return safe;
}

function validateCell<TTelemetry>(
    column: TeacherTelemetryColumnDef<TTelemetry>,
    telemetry: TTelemetry
): string {
    const value = column.extract(telemetry);
    if (value === null) {
        if (!column.nullable) {
            throw new Error(`Dynamic Teacher Export Error: '${column.name}' returned null but is not nullable.`);
        }
        return '';
    }
    if (typeof value !== column.type || (column.type === 'number' && !Number.isFinite(value as number))) {
        throw new Error(`Dynamic Teacher Export Error: invalid '${column.name}' value for type ${column.type}.`);
    }
    return String(value);
}

function getEventPayload(event: CausalTeacherEvent): Record<string, unknown> {
    const {
        eventId: _eventId,
        eventType: _eventType,
        direction: _direction,
        sourceBarIndex: _sourceBarIndex,
        sourceTimestamp: _sourceTimestamp,
        confirmationBarIndex: _confirmationBarIndex,
        confirmationTimestamp: _confirmationTimestamp,
        ...payload
    } = event;
    return payload;
}

async function writeHashedChunk(
    sink: StreamingSink,
    fileName: string,
    hash: IncrementalSha256,
    encoder: TextEncoder,
    text: string
): Promise<void> {
    const bytes = encoder.encode(text);
    hash.update(bytes);
    await sink.writeChunk(fileName, bytes);
}

async function exportWithTeacher<TConfig, TState, TTelemetry>(
    indicator: CausalTeacherIndicator<TConfig, TState, TTelemetry>,
    request: DynamicTeacherExportRequest<TConfig, TState, TTelemetry>
): Promise<DynamicTeacherExportResult> {
    const { rawCandleBuffer, symbol, timeframe, intervalMs, sink, signal } = request;
    if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length === 0 || rawCandleBuffer.length % 6 !== 0) {
        throw new Error('Dynamic Teacher Export Error: malformed or empty candle buffer.');
    }
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
        throw new Error('Dynamic Teacher Export Error: intervalMs must be a positive safe integer.');
    }
    if (typeof sink.deleteFile !== 'function') {
        throw new Error('Dynamic Teacher Export Error: sink.deleteFile is required for transactional cleanup.');
    }
    const candleCount = rawCandleBuffer.length / 6;
    const candles: CausalTeacherBar[] = new Array(candleCount);
    let previousTimestamp: number | null = null;
    for (let i = 0; i < candleCount; i++) {
        const offset = i * 6;
        const candle: CausalTeacherBar = {
            time: rawCandleBuffer[offset],
            open: rawCandleBuffer[offset + 1],
            high: rawCandleBuffer[offset + 2],
            low: rawCandleBuffer[offset + 3],
            close: rawCandleBuffer[offset + 4],
            volume: rawCandleBuffer[offset + 5]
        };
        validateCausalTeacherBarBoundary(candle, i, previousTimestamp, intervalMs);
        candles[i] = candle;
        previousTimestamp = candle.time;
    }

    const spec = indicator.getExportSpec();
    validateTeacherExportSpec(spec);
    const reserved = new Set(['source_timestamp', 'open', 'high', 'low', 'close', 'volume']);
    for (const column of spec.columns) {
        if (reserved.has(column.name)) {
            throw new Error(`Dynamic Teacher Export Error: '${column.name}' conflicts with a reserved output column.`);
        }
    }

    const teacherId = safeFilePart(spec.exportId, 'exportId');
    const filePrefix = `MLR1_${safeFilePart(symbol, 'symbol')}_${safeFilePart(timeframe, 'timeframe')}_TEACHER_${teacherId}`;
    const fileNames: DynamicTeacherFileNames = {
        observations: `${filePrefix}_Observations.csv`,
        events: `${filePrefix}_Events.csv`,
        manifest: `${filePrefix}_Manifest.json`
    };
    const run = indicator.runTeacher(candles, undefined, { baseIntervalMs: intervalMs });
    if (run.telemetry.length !== candleCount) {
        throw new Error(`Dynamic Teacher Export Error: expected ${candleCount} telemetry rows, received ${run.telemetry.length}.`);
    }
    for (const event of run.events) {
        if (!Number.isSafeInteger(event.confirmationBarIndex) ||
            event.confirmationBarIndex < 0 ||
            event.confirmationBarIndex >= candleCount ||
            !Number.isSafeInteger(event.sourceBarIndex) ||
            event.sourceBarIndex < 0 ||
            event.sourceBarIndex > event.confirmationBarIndex) {
            throw new Error('Dynamic Teacher Export Error: teacher produced an invalid event index.');
        }
    }

    const encoder = new TextEncoder();
    const observationHash = new IncrementalSha256();
    const eventHash = new IncrementalSha256();
    const opened = new Set<string>();
    const observationsHeader = [
        'source_timestamp', 'open', 'high', 'low', 'close', 'volume',
        ...spec.columns.map(column => column.name)
    ];
    const eventsHeader = [
        'event_index', 'source_bar_index', 'confirmation_bar_index', 'confirmation_timestamp',
        'event_type', 'direction', 'payload_json'
    ];
    const eventsByConfirmationBar: CausalTeacherEvent[][] = Array.from({ length: candleCount }, () => []);
    for (const event of run.events) eventsByConfirmationBar[event.confirmationBarIndex].push(event);
    let eventIndex = 0;
    const observationBatch: string[] = [];
    const eventBatch: string[] = [];
    const flushObservations = async () => {
        if (observationBatch.length === 0) return;
        await writeHashedChunk(
            sink,
            fileNames.observations,
            observationHash,
            encoder,
            observationBatch.join('')
        );
        observationBatch.length = 0;
    };
    const flushEvents = async () => {
        if (eventBatch.length === 0) return;
        await writeHashedChunk(sink, fileNames.events, eventHash, encoder, eventBatch.join(''));
        eventBatch.length = 0;
    };
    try {
        assertNotAborted(signal);
        opened.add(fileNames.observations);
        await sink.openFile(fileNames.observations);
        await writeHashedChunk(sink, fileNames.observations, observationHash, encoder, `${serializeCsvRecord(observationsHeader)}\r\n`);
        opened.add(fileNames.events);
        await sink.openFile(fileNames.events);
        await writeHashedChunk(sink, fileNames.events, eventHash, encoder, `${serializeCsvRecord(eventsHeader)}\r\n`);

        for (let i = 0; i < candleCount; i++) {
            assertNotAborted(signal);
            const candle = candles[i];
            const baseCells = [
                String(candle.time), String(candle.open), String(candle.high),
                String(candle.low), String(candle.close), String(candle.volume)
            ];
            const telemetryCells = spec.columns.map(column => validateCell(column, run.telemetry[i]));
            observationBatch.push(`${serializeCsvRecord([...baseCells, ...telemetryCells])}\r\n`);
            if (observationBatch.length >= 500) await flushObservations();

            const barEvents = eventsByConfirmationBar[i];
            const extracted = spec.extractEvents?.(barEvents, i, candle);
            if (extracted !== undefined) {
                if (!Array.isArray(extracted)) {
                    throw new Error(`Dynamic Teacher Export Error: extractEvents must return an array at bar ${i}.`);
                }
                assertZeroTierCLeakageRecursive(extracted, `extractEvents[bar=${i}]`);
            }
            const eventRows = extracted ?? barEvents.map(getEventPayload);
            const isOneToOne = extracted === undefined || eventRows.length === barEvents.length;
            for (let j = 0; j < eventRows.length; j++) {
                const payload = eventRows[j];
                if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
                    throw new Error(`Dynamic Teacher Export Error: extractEvents[${j}] at bar ${i} must be an object.`);
                }
                assertZeroTierCLeakageRecursive(payload, `eventPayload[bar=${i}, row=${j}]`);
                const event = isOneToOne ? barEvents[j] : undefined;
                const sourceBarIndex = readValidatedBarIndex(
                    event !== undefined ? event.sourceBarIndex : payload.sourceBarIndex,
                    i,
                    'sourceBarIndex',
                    i
                );
                if (sourceBarIndex < 0 || sourceBarIndex > i) {
                    throw new Error(
                        `Dynamic Teacher Export Error: sourceBarIndex ${sourceBarIndex} out of bounds [0, ${i}] at bar ${i}.`
                    );
                }
                const confirmationBarIndex = readValidatedBarIndex(
                    event !== undefined ? event.confirmationBarIndex : payload.confirmationBarIndex,
                    i,
                    'confirmationBarIndex',
                    i
                );
                if (confirmationBarIndex !== i) {
                    throw new Error(
                        `Dynamic Teacher Export Error: confirmationBarIndex ${confirmationBarIndex} does not match bar ${i}.`
                    );
                }
                const confirmationTimestamp = readValidatedBarIndex(
                    event !== undefined ? event.confirmationTimestamp : payload.confirmationTimestamp,
                    candle.time,
                    'confirmationTimestamp',
                    i
                );
                const row = [
                    String(eventIndex++),
                    String(sourceBarIndex),
                    String(confirmationBarIndex),
                    String(confirmationTimestamp),
                    String(event !== undefined ? event.eventType : (payload.eventType ?? 'TEACHER_EVENT')),
                    String(event !== undefined ? (event.direction ?? '') : (payload.direction ?? '')),
                    stableSerializeState(payload)
                ];
                eventBatch.push(`${serializeCsvRecord(row)}\r\n`);
                if (eventBatch.length >= 500) await flushEvents();
            }
            if (i % 250 === 0 || i === candleCount - 1) {
                request.onProgress?.(i + 1, candleCount);
            }
        }

        await flushObservations();
        await flushEvents();
        await sink.closeFile(fileNames.observations);
        await sink.closeFile(fileNames.events);
        assertNotAborted(signal);

        const fileChecksums = Object.freeze({
            [fileNames.observations]: observationHash.digestHex(),
            [fileNames.events]: eventHash.digestHex()
        });
        const manifest: DynamicTeacherManifest = Object.freeze({
            teacherId: spec.exportId,
            schemaVersion: spec.schemaVersion,
            role: spec.role,
            symbol,
            timeframe,
            candleCount,
            eventCount: eventIndex,
            startTimestamp: candles[0].time,
            endTimestamp: candles[candleCount - 1].time,
            exportSchema: Object.freeze(spec.columns.map(column => Object.freeze({
                name: column.name,
                type: column.type,
                nullable: column.nullable ?? false
            }))),
            fileChecksums,
            buildTimestamp: request.buildTimestamp ?? Date.now()
        });
        const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
        assertNotAborted(signal);
        opened.add(fileNames.manifest);
        await sink.openFile(fileNames.manifest);
        await sink.writeChunk(fileNames.manifest, encoder.encode(manifestJson));
        await sink.closeFile(fileNames.manifest);
        return Object.freeze({ manifest, manifestJson, fileNames: Object.freeze(fileNames), fileChecksums });
    } catch (error) {
        const cleanupErrors: unknown[] = [];
        for (const fileName of opened) {
            if (!sink.deleteFile) continue;
            try {
                await sink.deleteFile(fileName);
            } catch (cleanupError) {
                cleanupErrors.push(cleanupError);
            }
        }
        if (cleanupErrors.length > 0) {
            throw new AggregateError([error, ...cleanupErrors], 'Dynamic Teacher Export failed and rollback was incomplete.');
        }
        throw error;
    }
}

export function exportDynamicTeacherToSinks<TConfig, TState, TTelemetry>(
    request: DynamicTeacherExportRequest<TConfig, TState, TTelemetry>
): Promise<DynamicTeacherExportResult> {
    if (typeof request.indicator !== 'string') {
        return exportWithTeacher(request.indicator, request);
    }
    const entry = getIndicatorCatalogEntry(request.indicator);
    const candidate: BaseIndicator | undefined = entry?.factory();
    if (!(candidate instanceof CausalTeacherIndicator)) {
        throw new Error(`Dynamic Teacher Export Error: catalog type '${request.indicator}' is not a CausalTeacherIndicator.`);
    }
    return exportWithTeacher(candidate, request as DynamicTeacherExportRequest<unknown, unknown, unknown>);
}

export async function exportDynamicTeacherBrowserToFolderOrOpfs(
    request: Omit<DynamicTeacherExportRequest<never, never, never>, 'sink'> & {
        readonly rootDirHandle?: any;
        readonly folderName?: string;
    }
): Promise<DynamicTeacherBrowserExportResult> {
    const executionId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const folderName = request.folderName ?? `MLR1_${safeFilePart(request.symbol, 'symbol')}_${safeFilePart(request.timeframe, 'timeframe')}_Teacher_${executionId}`;
    const usingPicker = request.rootDirHandle !== undefined;
    const rootHandle = request.rootDirHandle ?? await navigator.storage.getDirectory();
    try {
        await rootHandle.getDirectoryHandle(folderName);
        throw new Error(`Dynamic Teacher Export Error: destination folder '${folderName}' already exists.`);
    } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
    }
    const folderHandle = await rootHandle.getDirectoryHandle(folderName, { create: true });
    const writers = new Map<string, FileSystemWritableFileStream>();
    const sink: StreamingSink = {
        openFile: async fileName => {
            const handle = await folderHandle.getFileHandle(fileName, { create: true });
            writers.set(fileName, await handle.createWritable());
        },
        writeChunk: async (fileName, bytes) => {
            const writer = writers.get(fileName);
            if (!writer) throw new Error(`Dynamic Teacher Sink Error: '${fileName}' is not open.`);
            const copy = new ArrayBuffer(bytes.byteLength);
            new Uint8Array(copy).set(bytes);
            await writer.write(copy);
        },
        closeFile: async fileName => {
            const writer = writers.get(fileName);
            if (!writer) return;
            writers.delete(fileName);
            await writer.close();
        },
        deleteFile: async fileName => {
            const writer = writers.get(fileName);
            if (writer) {
                writers.delete(fileName);
                await writer.abort();
            }
            try {
                await folderHandle.removeEntry(fileName);
            } catch (error) {
                if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
            }
        }
    };
    try {
        const result = await exportDynamicTeacherToSinks({
            ...request,
            sink
        } as DynamicTeacherExportRequest<unknown, unknown, unknown>);
        if (!usingPicker) {
            if (typeof document === 'undefined') {
                throw new Error('Dynamic Teacher Export requires a DOM for OPFS browser download fallback.');
            }
            for (const name of [result.fileNames.manifest, result.fileNames.observations, result.fileNames.events]) {
                const fileHandle = await folderHandle.getFileHandle(name);
                const diskFile = await fileHandle.getFile();
                const url = URL.createObjectURL(diskFile);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = name;
                document.body.appendChild(anchor);
                anchor.click();
                setTimeout(() => {
                    anchor.remove();
                    URL.revokeObjectURL(url);
                }, 1500);
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            setTimeout(() => {
                void rootHandle.removeEntry(folderName, { recursive: true }).catch((error: unknown) => {
                    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') {
                        console.error('Dynamic Teacher OPFS cleanup failed.', error);
                    }
                });
            }, 10_000);
        }
        return Object.freeze({
            ...result,
            destinationType: usingPicker ? 'directory_picker' : 'opfs',
            folderName
        });
    } catch (error) {
        try {
            await rootHandle.removeEntry(folderName, { recursive: true });
        } catch (cleanupError) {
            if (!(cleanupError instanceof DOMException) || cleanupError.name !== 'NotFoundError') {
                throw new AggregateError([error, cleanupError], 'Dynamic Teacher Export failed and folder cleanup was incomplete.');
            }
        }
        throw error;
    }
}
