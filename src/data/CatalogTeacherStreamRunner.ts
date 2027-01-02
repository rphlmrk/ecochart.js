import { IncrementalSha256, type StreamingSink } from './StreamingDatasetExporter';
import { assertZeroTierCLeakageRecursive } from './DynamicTeacherExporter';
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
import { getIndicatorCatalogEntry, type IndicatorCategory } from '../indicators/IndicatorCatalog';
import { ML1_CONFIG_D, ML1_CONFIG_D_VERSION } from '../indicators/mlr1/ML1FeatureConfigs';
import {
    createInitialML1FeatureStateV6,
    stepML1FeaturesV6,
    validateML1ConfigV6
} from '../indicators/mlr1/ML1FeatureEngine';
import type { ML1Candle } from '../indicators/mlr1/ML1FeatureTypes';
import type { BaseIndicator } from '../indicators/Indicator';

const DEFAULT_SLAB_BYTES = 2 * 1024 * 1024;
const MAX_IN_FLIGHT_WRITES = 2;
const DEFAULT_YIELD_EVERY = 2000;
const RESERVED_OBSERVATION_COLUMNS = new Set([
    'source_timestamp',
    'open',
    'high',
    'low',
    'close',
    'volume'
]);

export interface CompanionTeacherSelection {
    readonly type: string;
    readonly params?: Readonly<Record<string, unknown>>;
}

export type CompanionWarmupMode = 'COLD_TEACHER_ISOLATED' | 'WARMED_SUPPRESSED';

export type CompanionSplitName = 'single' | 'discovery' | 'holdout';

export interface CompanionTeacherFileNames {
    readonly exportId: string;
    readonly observations: string;
    readonly events: string;
}

export interface CompanionTeacherManifestEntry {
    readonly type: string;
    readonly name: string;
    readonly category: IndicatorCategory;
    readonly exportId: string;
    readonly schemaVersion: string;
    readonly role: TeacherExportRole;
    readonly params: Readonly<Record<string, unknown>>;
    readonly candleCount: number;
    readonly eventCount: number;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
}

export interface CatalogTeachersManifest {
    readonly symbol: string;
    readonly timeframe: string;
    readonly splitName: CompanionSplitName;
    readonly companionWarmupMode: CompanionWarmupMode;
    readonly warmupCandleCount: number;
    readonly linkedV51ManifestSha256: string | null;
    readonly holdoutEventIdPrefix: 'HOLD_' | null;
    readonly includedCategories: readonly IndicatorCategory[];
    readonly includesTechnicalFeatures: boolean;
    readonly technicalFeatureConfigVersion: string | null;
    readonly teachers: readonly CompanionTeacherManifestEntry[];
    readonly fileChecksums: Readonly<Record<string, string>>;
    readonly buildTimestamp: number;
}

export interface CatalogTeacherStreamRequest {
    readonly sink: StreamingSink;
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly candleBuffer: Float64Array;
    readonly warmupBuffer?: Float64Array;
    readonly splitName: CompanionSplitName;
    readonly splitStartTimestamp: number;
    readonly companionTeachers: readonly CompanionTeacherSelection[];
    readonly companionWarmupMode?: CompanionWarmupMode;
    readonly includeTechnicalFeatures?: boolean;
    readonly linkedV51ManifestSha256: string | null;
    readonly chunkSizeBytes?: number;
    readonly yieldIntervalCandles?: number;
    readonly buildTimestamp?: number;
    readonly signal?: AbortSignal;
    readonly onProgress?: (processed: number, total: number, detail: string) => void;
}

export interface CatalogTeacherStreamResult {
    readonly manifest: CatalogTeachersManifest;
    readonly manifestJson: string;
    readonly manifestFileName: string;
    readonly teacherFiles: readonly CompanionTeacherFileNames[];
    readonly technicalFileName: string | null;
    readonly fileNames: readonly string[];
    readonly fileChecksums: Readonly<Record<string, string>>;
}

function safeFilePart(value: string, label: string): string {
    const safe = value.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    if (!safe) {
        throw new Error(`Catalog Teacher Export Error: ${label} cannot be empty.`);
    }
    return safe;
}

export function getCatalogTeachersManifestFileName(symbol: string, timeframe: string): string {
    return `MLR1_${safeFilePart(symbol, 'symbol')}_${safeFilePart(timeframe, 'timeframe')}_CatalogTeachers_Manifest.json`;
}

export function getCatalogTechnicalCsvFileName(symbol: string, timeframe: string): string {
    return `MLR1_${safeFilePart(symbol, 'symbol')}_${safeFilePart(timeframe, 'timeframe')}_TECH_ML1_CONFIG_D_Observations.csv`;
}

let cachedMl1ConfigDKeys: readonly string[] | null = null;
function getMl1ConfigDFeatureKeys(): readonly string[] {
    if (cachedMl1ConfigDKeys) return cachedMl1ConfigDKeys;
    const probe = stepML1FeaturesV6(
        { time: 0, open: 100, high: 101, low: 99, close: 100, volume: 100, isSynthetic: false },
        0,
        createInitialML1FeatureStateV6(ML1_CONFIG_D),
        ML1_CONFIG_D
    );
    const keys = Object.keys(probe.observation.features).sort();
    if (keys.length !== 150) {
        throw new Error(`Catalog Teacher Export Error: expected 150 canonical ML1_CONFIG_D features, got ${keys.length}.`);
    }
    cachedMl1ConfigDKeys = Object.freeze(keys);
    return cachedMl1ConfigDKeys;
}

export function getCatalogTeacherCsvFileNames(
    symbol: string,
    timeframe: string,
    exportId: string
): CompanionTeacherFileNames {
    const safeExportId = safeFilePart(exportId, 'exportId');
    const prefix = `MLR1_${safeFilePart(symbol, 'symbol')}_${safeFilePart(timeframe, 'timeframe')}_TEACHER_${safeExportId}`;
    return Object.freeze({
        exportId,
        observations: `${prefix}_Observations.csv`,
        events: `${prefix}_Events.csv`
    });
}

function assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const error = signal.reason instanceof Error
            ? signal.reason
            : new Error('Catalog Teacher Export cancelled by user.');
        error.name = 'AbortError';
        throw error;
    }
}

function validateCell<TTelemetry>(
    column: TeacherTelemetryColumnDef<TTelemetry>,
    telemetry: TTelemetry
): string {
    const value = column.extract(telemetry);
    if (value === null) {
        if (!column.nullable) {
            throw new Error(`Catalog Teacher Export Error: '${column.name}' returned null but is not nullable.`);
        }
        return '';
    }
    if (typeof value !== column.type || (column.type === 'number' && !Number.isFinite(value as number))) {
        throw new Error(`Catalog Teacher Export Error: invalid '${column.name}' value for type ${column.type}.`);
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

function readValidatedBarIndex(
    raw: unknown,
    fallback: number,
    label: string,
    barIdx: number
): number {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
        throw new Error(`Catalog Teacher Export Error: invalid ${label} (${String(raw)}) at bar ${barIdx}.`);
    }
    return raw;
}

function readCandleAt(buffer: Float64Array, index: number): CausalTeacherBar {
    const off = index * 6;
    return {
        time: buffer[off],
        open: buffer[off + 1],
        high: buffer[off + 2],
        low: buffer[off + 3],
        close: buffer[off + 4],
        volume: buffer[off + 5]
    };
}

function normalizeSelectedTeachers(
    selections: readonly CompanionTeacherSelection[]
): CompanionTeacherSelection[] {
    if (!Array.isArray(selections)) {
        throw new Error('Catalog Teacher Export Error: companionTeachers must be an array.');
    }
    const seenTypes = new Set<string>();
    const out: CompanionTeacherSelection[] = [];
    for (const sel of selections) {
        if (!sel || typeof sel.type !== 'string' || sel.type.trim().length === 0) {
            throw new Error('Catalog Teacher Export Error: every companion teacher requires a non-empty catalog type.');
        }
        const key = sel.type.trim();
        if (seenTypes.has(key)) {
            throw new Error(`Catalog Teacher Export Error: duplicate companion teacher selection '${key}'.`);
        }
        seenTypes.add(key);
        out.push({
            type: key,
            params: sel.params ? { ...sel.params } : undefined
        });
    }
    return out;
}

function snapshotIndicatorParams(indicator: BaseIndicator): Readonly<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const p of indicator.params) {
        out[p.id] = p.value;
    }
    return Object.freeze(out);
}

interface ByteStreamWriter {
    appendText(text: string): Promise<void>;
    close(): Promise<string>;
    drain(): Promise<void>;
}

async function createByteStreamWriter(params: {
    readonly sink: StreamingSink;
    readonly fileName: string;
    readonly chunkLimit: number;
    readonly encoder: TextEncoder;
    readonly openFiles: Set<string>;
    readonly createdFiles: Set<string>;
    readonly drainWriters: Array<() => Promise<void>>;
}): Promise<ByteStreamWriter> {
    const { sink, fileName, chunkLimit, encoder, openFiles, createdFiles, drainWriters } = params;
    await sink.openFile(fileName);
    openFiles.add(fileName);
    createdFiles.add(fileName);

    const sha = new IncrementalSha256();
    let activeSlab = new Uint8Array(chunkLimit);
    let activeBytes = 0;
    const pendingWrites: Array<Promise<void>> = [];
    let writeError: unknown;
    let closed = false;

    const awaitOldestWrite = async () => {
        const oldest = pendingWrites.shift();
        if (oldest) await oldest;
        if (writeError !== undefined) throw writeError;
    };

    const drainWrites = async () => {
        while (pendingWrites.length > 0) await awaitOldestWrite();
        if (writeError !== undefined) throw writeError;
    };

    const emitSlab = async () => {
        if (activeBytes === 0) return;
        if (pendingWrites.length >= MAX_IN_FLIGHT_WRITES) await awaitOldestWrite();

        const bytes = activeSlab.subarray(0, activeBytes);
        sha.update(bytes);
        const write = Promise.resolve().then(() => sink.writeChunk(fileName, bytes));
        void write.catch(error => {
            if (writeError === undefined) writeError = error;
        });
        pendingWrites.push(write);
        activeSlab = new Uint8Array(chunkLimit);
        activeBytes = 0;
    };

    const appendText = async (text: string) => {
        const encoded = encoder.encode(text);
        let offset = 0;
        while (offset < encoded.byteLength) {
            const take = Math.min(chunkLimit - activeBytes, encoded.byteLength - offset);
            activeSlab.set(encoded.subarray(offset, offset + take), activeBytes);
            activeBytes += take;
            offset += take;
            if (activeBytes === chunkLimit) await emitSlab();
        }
    };

    const writer: ByteStreamWriter = {
        appendText,
        close: async (): Promise<string> => {
            if (!closed) {
                await emitSlab();
                await drainWrites();
                await sink.closeFile(fileName);
                openFiles.delete(fileName);
                closed = true;
            }
            return sha.digestHex();
        },
        drain: drainWrites
    };
    drainWriters.push(writer.drain);
    return writer;
}

function getGapThresholdMs<TConfig, TState, TTelemetry>(
    indicator: CausalTeacherIndicator<TConfig, TState, TTelemetry>,
    config: TConfig,
    baseIntervalMs: number
): number {
    const cfgAny = config as Record<string, unknown> | null;
    if (cfgAny && typeof cfgAny.gapDiscontinuityThresholdMs === 'number' && Number.isFinite(cfgAny.gapDiscontinuityThresholdMs)) {
        return cfgAny.gapDiscontinuityThresholdMs;
    }
    const protectedGetter = (indicator as unknown as {
        getGapThresholdMs?: (intervalMs: number, cfg: TConfig) => number;
    }).getGapThresholdMs;
    if (typeof protectedGetter === 'function') {
        return protectedGetter.call(indicator, baseIntervalMs, config);
    }
    return baseIntervalMs * 2;
}

export async function runCatalogTeacherStreamExport(
    request: CatalogTeacherStreamRequest
): Promise<CatalogTeacherStreamResult> {
    const {
        sink,
        symbol,
        timeframe,
        baseIntervalMs,
        candleBuffer,
        warmupBuffer,
        splitName,
        splitStartTimestamp,
        linkedV51ManifestSha256,
        signal
    } = request;

    if (typeof sink.deleteFile !== 'function') {
        throw new Error('Catalog Teacher Export Error: sink.deleteFile is required for transactional rollback.');
    }
    if (!Number.isSafeInteger(baseIntervalMs) || baseIntervalMs <= 0) {
        throw new Error(`Catalog Teacher Export Error: invalid baseIntervalMs '${String(baseIntervalMs)}'.`);
    }
    if (!(candleBuffer instanceof Float64Array) || candleBuffer.length === 0 || candleBuffer.length % 6 !== 0) {
        throw new Error('Catalog Teacher Export Error: malformed or empty candleBuffer.');
    }
    if (warmupBuffer !== undefined && (!(warmupBuffer instanceof Float64Array) || warmupBuffer.length % 6 !== 0)) {
        throw new Error('Catalog Teacher Export Error: malformed warmupBuffer.');
    }
    if (linkedV51ManifestSha256 !== null &&
        (typeof linkedV51ManifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(linkedV51ManifestSha256))) {
        throw new Error('Catalog Teacher Export Error: linkedV51ManifestSha256 must be null or a 64-char lowercase hex SHA-256.');
    }
    if (!Number.isSafeInteger(splitStartTimestamp) || splitStartTimestamp <= 0) {
        throw new Error(`Catalog Teacher Export Error: invalid splitStartTimestamp '${String(splitStartTimestamp)}'.`);
    }

    const warmupMode: CompanionWarmupMode = request.companionWarmupMode ?? 'COLD_TEACHER_ISOLATED';
    if (warmupMode !== 'COLD_TEACHER_ISOLATED' && warmupMode !== 'WARMED_SUPPRESSED') {
        throw new Error(`Catalog Teacher Export Error: unsupported companionWarmupMode '${String(warmupMode)}'.`);
    }

    const includeTechnicalFeatures = request.includeTechnicalFeatures === true;
    const selections = normalizeSelectedTeachers(request.companionTeachers);
    if (selections.length === 0 && !includeTechnicalFeatures) {
        throw new Error('Catalog Teacher Export Error: companionTeachers must be non-empty unless includeTechnicalFeatures is true.');
    }
    if (includeTechnicalFeatures && timeframe !== '1m') {
        throw new Error(`Catalog Teacher Export Error: includeTechnicalFeatures (ML1_CONFIG_D, 150 features) requires a 1m timeframe, got '${timeframe}'.`);
    }

    const candleCount = candleBuffer.length / 6;
    const rawWarmupCount = warmupBuffer ? warmupBuffer.length / 6 : 0;
    const shouldApplyWarmup = warmupMode === 'WARMED_SUPPRESSED' && rawWarmupCount > 0;
    const effectiveWarmupCount = shouldApplyWarmup ? rawWarmupCount : 0;
    const applyHoldoutPrefix = splitName === 'holdout';

    if (shouldApplyWarmup && warmupBuffer) {
        let prevWarmTs: number | null = null;
        for (let w = 0; w < rawWarmupCount; w++) {
            const wc = readCandleAt(warmupBuffer, w);
            validateCausalTeacherBarBoundary(wc, w, prevWarmTs, baseIntervalMs);
            prevWarmTs = wc.time;
        }
        const firstSplitCandle = readCandleAt(candleBuffer, 0);
        if (prevWarmTs !== null && prevWarmTs >= firstSplitCandle.time) {
            throw new Error('Catalog Teacher Export Error: warmupBuffer overlaps or follows candleBuffer.');
        }
        if (firstSplitCandle.time < splitStartTimestamp) {
            throw new Error('Catalog Teacher Export Error: candleBuffer starts before splitStartTimestamp.');
        }
    }

    const chunkLimit = Math.max(256, Math.floor(request.chunkSizeBytes ?? DEFAULT_SLAB_BYTES));
    const yieldEvery = Math.max(100, Math.floor(request.yieldIntervalCandles ?? DEFAULT_YIELD_EVERY));
    const encoder = new TextEncoder();
    const manifestFileName = getCatalogTeachersManifestFileName(symbol, timeframe);

    // Pre-instantiate metadata validation pass to fail fast on duplicate exportIds before opening files
    const seenExportIds = new Set<string>();
    const validatedMeta: Array<{
        readonly selection: CompanionTeacherSelection;
        readonly exportId: string;
        readonly fileNames: CompanionTeacherFileNames;
    }> = [];

    for (const sel of selections) {
        const entry = getIndicatorCatalogEntry(sel.type);
        if (!entry) {
            throw new Error(`Catalog Teacher Export Error: unknown catalog indicator type '${sel.type}'.`);
        }
        const probe = entry.factory();
        if (!(probe instanceof CausalTeacherIndicator)) {
            throw new Error(`Catalog Teacher Export Error: catalog type '${sel.type}' is not a CausalTeacherIndicator.`);
        }
        try {
            probe.currentSymbol = symbol;
            if (typeof (probe as unknown as { setSymbol?: (s: string) => void }).setSymbol === 'function') {
                (probe as unknown as { setSymbol: (s: string) => void }).setSymbol(symbol);
            }
            if (sel.params) {
                probe.updateParams({ ...sel.params });
            }
            const spec = probe.getExportSpec();
            validateTeacherExportSpec(spec);
            for (const col of spec.columns) {
                if (RESERVED_OBSERVATION_COLUMNS.has(col.name)) {
                    throw new Error(
                        `Catalog Teacher Export Error: '${sel.type}' column '${col.name}' conflicts with reserved OHLCV column.`
                    );
                }
            }
            if (seenExportIds.has(spec.exportId)) {
                throw new Error(`Catalog Teacher Export Error: duplicate exportId '${spec.exportId}' across selected teachers.`);
            }
            seenExportIds.add(spec.exportId);
            validatedMeta.push({
                selection: sel,
                exportId: spec.exportId,
                fileNames: getCatalogTeacherCsvFileNames(symbol, timeframe, spec.exportId)
            });
        } finally {
            probe.destroy();
        }
    }

    const openFiles = new Set<string>();
    const createdFiles = new Set<string>();
    const drainWriters: Array<() => Promise<void>> = [];
    const fileChecksums: Record<string, string> = {};
    const teacherEntries: CompanionTeacherManifestEntry[] = [];
    const teacherFiles: CompanionTeacherFileNames[] = [];
    const allFileNames: string[] = [];

    const totalWorkUnits = (selections.length + (includeTechnicalFeatures ? 1 : 0)) * candleCount;
    let completedWorkUnits = 0;

    try {
        for (const meta of validatedMeta) {
            assertNotAborted(signal);
            const entry = getIndicatorCatalogEntry(meta.selection.type)!;
            const indicator = entry.factory() as CausalTeacherIndicator<unknown, unknown, unknown>;
            try {
                indicator.currentSymbol = symbol;
                if (typeof (indicator as unknown as { setSymbol?: (s: string) => void }).setSymbol === 'function') {
                    (indicator as unknown as { setSymbol: (s: string) => void }).setSymbol(symbol);
                }
                if (meta.selection.params) {
                    indicator.updateParams({ ...meta.selection.params });
                }

                const spec = indicator.getExportSpec();
                validateTeacherExportSpec(spec);
                const paramsSnapshot = snapshotIndicatorParams(indicator);
                const config = indicator.createConfig();
                const gapThresholdMs = getGapThresholdMs(indicator, config, baseIntervalMs);

                const obsHeader = [
                    'source_timestamp', 'open', 'high', 'low', 'close', 'volume',
                    ...spec.columns.map(col => col.name)
                ];
                const evHeader = [
                    'event_index', 'source_bar_index', 'confirmation_bar_index', 'confirmation_timestamp',
                    'event_type', 'direction', 'payload_json'
                ];

                const obsWriter = await createByteStreamWriter({
                    sink,
                    fileName: meta.fileNames.observations,
                    chunkLimit,
                    encoder,
                    openFiles,
                    createdFiles,
                    drainWriters
                });
                const evWriter = await createByteStreamWriter({
                    sink,
                    fileName: meta.fileNames.events,
                    chunkLimit,
                    encoder,
                    openFiles,
                    createdFiles,
                    drainWriters
                });

                await obsWriter.appendText(`${serializeCsvRecord(obsHeader)}\r\n`);
                await evWriter.appendText(`${serializeCsvRecord(evHeader)}\r\n`);

                let state = indicator.createInitialTeacherState(config);
                let prevTime: number | null = null;
                let globalBarIndex = 0;

                // Optional warmup phase (WARMED_SUPPRESSED): advance state ONLY, suppress all CSV rows & events
                if (shouldApplyWarmup && warmupBuffer) {
                    for (let w = 0; w < rawWarmupCount; w++) {
                        assertNotAborted(signal);
                        const wc = readCandleAt(warmupBuffer, w);
                        validateCausalTeacherBarBoundary(wc, globalBarIndex, prevTime, baseIntervalMs);
                        const delta = prevTime !== null ? (wc.time - prevTime) : baseIntervalMs;
                        const isDiscontinuity = prevTime !== null && (delta > baseIntervalMs || delta >= gapThresholdMs);
                        const stepRes = indicator.stepBar(wc, globalBarIndex, state, config, isDiscontinuity);
                        state = stepRes.nextState;
                        prevTime = wc.time;
                        globalBarIndex++;
                        if ((w + 1) % yieldEvery === 0) {
                            await new Promise(resolve => setTimeout(resolve, 0));
                        }
                    }
                }

                let eventIndex = 0;
                let emittedCandleCount = 0;
                let firstTimestamp = 0;
                let lastTimestamp = 0;

                for (let i = 0; i < candleCount; i++) {
                    assertNotAborted(signal);
                    const candle = readCandleAt(candleBuffer, i);
                    validateCausalTeacherBarBoundary(candle, globalBarIndex, prevTime, baseIntervalMs);

                    const delta = prevTime !== null ? (candle.time - prevTime) : baseIntervalMs;
                    const isDiscontinuity = prevTime !== null && (delta > baseIntervalMs || delta >= gapThresholdMs);
                    const stepRes = indicator.stepBar(candle, globalBarIndex, state, config, isDiscontinuity);
                    state = stepRes.nextState;

                    const barEventsRaw = stepRes.events ?? [];
                    // Validate causal confirmation bar index strictly equals current bar (O(1) streaming contract)
                    const barEvents: CausalTeacherEvent[] = [];
                    for (let e = 0; e < barEventsRaw.length; e++) {
                        const ev = barEventsRaw[e];
                        if (!Number.isSafeInteger(ev.confirmationBarIndex) ||
                            ev.confirmationBarIndex !== globalBarIndex ||
                            !Number.isSafeInteger(ev.sourceBarIndex) ||
                            ev.sourceBarIndex < 0 ||
                            ev.sourceBarIndex > ev.confirmationBarIndex) {
                            throw new Error(
                                `Catalog Teacher Export Error: '${spec.exportId}' emitted invalid event index ` +
                                `(source=${String(ev.sourceBarIndex)}, confirm=${String(ev.confirmationBarIndex)}, bar=${globalBarIndex}).`
                            );
                        }
                        if (shouldApplyWarmup) {
                            // Suppress any event confirming before splitStart or originating inside warmup bars
                            if (ev.confirmationTimestamp < splitStartTimestamp) continue;
                            if (ev.sourceBarIndex < effectiveWarmupCount) continue;
                            if (ev.sourceTimestamp !== undefined && ev.sourceTimestamp < splitStartTimestamp) continue;
                        }
                        barEvents.push(ev);
                    }

                    // Emit observation row (never pre-splitStartTimestamp)
                    if (!shouldApplyWarmup || candle.time >= splitStartTimestamp) {
                        const baseCells = [
                            String(candle.time),
                            String(candle.open),
                            String(candle.high),
                            String(candle.low),
                            String(candle.close),
                            String(candle.volume)
                        ];
                        const telemetryCells = spec.columns.map(col => validateCell(col, stepRes.telemetry));
                        await obsWriter.appendText(`${serializeCsvRecord([...baseCells, ...telemetryCells])}\r\n`);
                        if (emittedCandleCount === 0) firstTimestamp = candle.time;
                        lastTimestamp = candle.time;
                        emittedCandleCount++;

                        const extracted = spec.extractEvents?.(barEvents, globalBarIndex, candle);
                        if (extracted !== undefined) {
                            if (!Array.isArray(extracted)) {
                                throw new Error(
                                    `Catalog Teacher Export Error: '${spec.exportId}' extractEvents must return an array at bar ${globalBarIndex}.`
                                );
                            }
                            assertZeroTierCLeakageRecursive(extracted, `extractEvents[${spec.exportId},bar=${globalBarIndex}]`);
                        }

                        const eventRows = extracted ?? barEvents.map(getEventPayload);
                        const isOneToOne = extracted === undefined || eventRows.length === barEvents.length;

                        for (let j = 0; j < eventRows.length; j++) {
                            const rawPayload = eventRows[j];
                            if (rawPayload === null || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
                                throw new Error(
                                    `Catalog Teacher Export Error: '${spec.exportId}' extractEvents[${j}] at bar ${globalBarIndex} must be an object.`
                                );
                            }
                            assertZeroTierCLeakageRecursive(rawPayload, `eventPayload[${spec.exportId},bar=${globalBarIndex},row=${j}]`);

                            const event = isOneToOne ? barEvents[j] : undefined;
                            const rawSourceBarIndex = readValidatedBarIndex(
                                event !== undefined ? event.sourceBarIndex : rawPayload.sourceBarIndex,
                                globalBarIndex,
                                'sourceBarIndex',
                                globalBarIndex
                            );
                            if (rawSourceBarIndex < effectiveWarmupCount || rawSourceBarIndex > globalBarIndex) {
                                throw new Error(
                                    `Catalog Teacher Export Error: '${spec.exportId}' sourceBarIndex ${rawSourceBarIndex} ` +
                                    `out of split bounds [${effectiveWarmupCount}, ${globalBarIndex}].`
                                );
                            }
                            const rawConfirmBarIndex = readValidatedBarIndex(
                                event !== undefined ? event.confirmationBarIndex : rawPayload.confirmationBarIndex,
                                globalBarIndex,
                                'confirmationBarIndex',
                                globalBarIndex
                            );
                            if (rawConfirmBarIndex !== globalBarIndex) {
                                throw new Error(
                                    `Catalog Teacher Export Error: '${spec.exportId}' confirmationBarIndex ${rawConfirmBarIndex} ` +
                                    `does not match bar ${globalBarIndex}.`
                                );
                            }
                            const confirmTs = readValidatedBarIndex(
                                event !== undefined ? event.confirmationTimestamp : rawPayload.confirmationTimestamp,
                                candle.time,
                                'confirmationTimestamp',
                                globalBarIndex
                            );
                            if (confirmTs < splitStartTimestamp) {
                                throw new Error(
                                    `Catalog Teacher Export Error: '${spec.exportId}' leaked pre-split confirmationTimestamp ${confirmTs}.`
                                );
                            }

                            const emittedSourceBarIndex = rawSourceBarIndex - effectiveWarmupCount;
                            const emittedConfirmBarIndex = rawConfirmBarIndex - effectiveWarmupCount;

                            let payloadToSerialize: Record<string, unknown> = rawPayload;
                            if (applyHoldoutPrefix) {
                                const rawEventId = typeof event?.eventId === 'string' && event.eventId.length > 0
                                    ? event.eventId
                                    : (typeof rawPayload.eventId === 'string' && rawPayload.eventId.length > 0
                                        ? rawPayload.eventId
                                        : undefined);
                                if (rawEventId !== undefined) {
                                    const prefixedId = rawEventId.startsWith('HOLD_') ? rawEventId : `HOLD_${rawEventId}`;
                                    payloadToSerialize = { ...rawPayload, eventId: prefixedId };
                                }
                            }

                            const row = [
                                String(eventIndex++),
                                String(emittedSourceBarIndex),
                                String(emittedConfirmBarIndex),
                                String(confirmTs),
                                String(event !== undefined ? event.eventType : (rawPayload.eventType ?? 'TEACHER_EVENT')),
                                String(event !== undefined ? (event.direction ?? '') : (rawPayload.direction ?? '')),
                                stableSerializeState(payloadToSerialize)
                            ];
                            await evWriter.appendText(`${serializeCsvRecord(row)}\r\n`);
                        }
                    }

                    prevTime = candle.time;
                    globalBarIndex++;
                    completedWorkUnits++;
                    if ((i + 1) % yieldEvery === 0) {
                        request.onProgress?.(
                            completedWorkUnits,
                            totalWorkUnits,
                            `Companion ${spec.exportId}: ${i + 1} / ${candleCount} candles`
                        );
                        await new Promise(resolve => setTimeout(resolve, 0));
                    }
                }

                const obsSha = await obsWriter.close();
                const evSha = await evWriter.close();
                fileChecksums[meta.fileNames.observations] = obsSha;
                fileChecksums[meta.fileNames.events] = evSha;
                teacherFiles.push(meta.fileNames);
                allFileNames.push(meta.fileNames.observations, meta.fileNames.events);

                teacherEntries.push(Object.freeze({
                    type: meta.selection.type,
                    name: indicator.name,
                    category: entry.category,
                    exportId: spec.exportId,
                    schemaVersion: spec.schemaVersion,
                    role: spec.role,
                    params: paramsSnapshot,
                    candleCount: emittedCandleCount,
                    eventCount: eventIndex,
                    startTimestamp: firstTimestamp,
                    endTimestamp: lastTimestamp
                }));
            } finally {
                indicator.destroy();
            }
        }

        let technicalFileName: string | null = null;
        if (includeTechnicalFeatures) {
            assertNotAborted(signal);
            const featureKeys = getMl1ConfigDFeatureKeys();
            const techConfig = validateML1ConfigV6({
                ...ML1_CONFIG_D,
                symbol,
                timeframe,
                expectedIntervalMs: baseIntervalMs,
                gapDiscontinuityThresholdMs: Math.max(ML1_CONFIG_D.gapDiscontinuityThresholdMs, baseIntervalMs * 5),
                emaPeriods: [...ML1_CONFIG_D.emaPeriods],
                atrPeriods: [...ML1_CONFIG_D.atrPeriods],
                rollingRangePeriods: [...ML1_CONFIG_D.rollingRangePeriods],
                momentumPeriods: [...ML1_CONFIG_D.momentumPeriods],
                volumeSmaPeriods: [...ML1_CONFIG_D.volumeSmaPeriods],
                cciPeriods: [...ML1_CONFIG_D.cciPeriods],
                volumeCandleSizePeriods: [...ML1_CONFIG_D.volumeCandleSizePeriods],
                smaPeriods: [...ML1_CONFIG_D.smaPeriods]
            });

            technicalFileName = getCatalogTechnicalCsvFileName(symbol, timeframe);
            const techHeader = [
                'source_timestamp', 'open', 'high', 'low', 'close', 'volume',
                ...featureKeys,
                ...featureKeys.map(k => `valid_${k}`)
            ];
            const techWriter = await createByteStreamWriter({
                sink,
                fileName: technicalFileName,
                chunkLimit,
                encoder,
                openFiles,
                createdFiles,
                drainWriters
            });
            await techWriter.appendText(`${serializeCsvRecord(techHeader)}\r\n`);

            let techState = createInitialML1FeatureStateV6(techConfig);
            let techBarIndex = 0;

            if (shouldApplyWarmup && warmupBuffer) {
                for (let w = 0; w < rawWarmupCount; w++) {
                    assertNotAborted(signal);
                    const wc = readCandleAt(warmupBuffer, w);
                    const mlCandle: ML1Candle = {
                        time: wc.time,
                        open: wc.open,
                        high: wc.high,
                        low: wc.low,
                        close: wc.close,
                        volume: wc.volume,
                        isSynthetic: false
                    };
                    techState = stepML1FeaturesV6(mlCandle, techBarIndex, techState, techConfig).nextState;
                    techBarIndex++;
                    if ((w + 1) % yieldEvery === 0) {
                        await new Promise(resolve => setTimeout(resolve, 0));
                    }
                }
            }

            for (let i = 0; i < candleCount; i++) {
                assertNotAborted(signal);
                const candle = readCandleAt(candleBuffer, i);
                const mlCandle: ML1Candle = {
                    time: candle.time,
                    open: candle.open,
                    high: candle.high,
                    low: candle.low,
                    close: candle.close,
                    volume: candle.volume,
                    isSynthetic: false
                };
                const stepOut = stepML1FeaturesV6(mlCandle, techBarIndex, techState, techConfig);
                techState = stepOut.nextState;

                if (!shouldApplyWarmup || candle.time >= splitStartTimestamp) {
                    const row: string[] = [
                        String(candle.time),
                        String(candle.open),
                        String(candle.high),
                        String(candle.low),
                        String(candle.close),
                        String(candle.volume)
                    ];
                    for (let k = 0; k < featureKeys.length; k++) {
                        const key = featureKeys[k];
                        const value = stepOut.observation.features[key];
                        if (!Number.isFinite(value)) {
                            throw new Error(`Catalog Teacher Export Error: non-finite ML1_CONFIG_D feature '${key}' at bar ${techBarIndex}.`);
                        }
                        row.push(String(value));
                    }
                    for (let k = 0; k < featureKeys.length; k++) {
                        const key = featureKeys[k];
                        const valid = stepOut.observation.validity[key];
                        if (typeof valid !== 'boolean') {
                            throw new Error(`Catalog Teacher Export Error: non-boolean ML1_CONFIG_D validity '${key}' at bar ${techBarIndex}.`);
                        }
                        row.push(String(valid));
                    }
                    await techWriter.appendText(`${serializeCsvRecord(row)}\r\n`);
                }

                techBarIndex++;
                completedWorkUnits++;
                if ((i + 1) % yieldEvery === 0) {
                    request.onProgress?.(
                        completedWorkUnits,
                        totalWorkUnits,
                        `Technical ML1_CONFIG_D: ${i + 1} / ${candleCount} candles`
                    );
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
            }

            const techSha = await techWriter.close();
            fileChecksums[technicalFileName] = techSha;
            allFileNames.push(technicalFileName);
        }

        assertNotAborted(signal);

        const categorySet = new Set<IndicatorCategory>();
        if (includeTechnicalFeatures) categorySet.add('TECHNICAL');
        for (const teacher of teacherEntries) {
            categorySet.add(teacher.category);
        }
        const includedCategories = Object.freeze(Array.from(categorySet));

        const manifest: CatalogTeachersManifest = Object.freeze({
            symbol,
            timeframe,
            splitName,
            companionWarmupMode: warmupMode,
            warmupCandleCount: effectiveWarmupCount,
            linkedV51ManifestSha256,
            holdoutEventIdPrefix: applyHoldoutPrefix ? 'HOLD_' : null,
            includedCategories,
            includesTechnicalFeatures: includeTechnicalFeatures,
            technicalFeatureConfigVersion: includeTechnicalFeatures ? ML1_CONFIG_D_VERSION : null,
            teachers: Object.freeze(teacherEntries),
            fileChecksums: Object.freeze({ ...fileChecksums }),
            buildTimestamp: request.buildTimestamp ?? Date.now()
        });
        const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;

        // Write companion manifest strictly LAST after all companion CSVs are closed & hashed
        const manifestWriter = await createByteStreamWriter({
            sink,
            fileName: manifestFileName,
            chunkLimit,
            encoder,
            openFiles,
            createdFiles,
            drainWriters
        });
        await manifestWriter.appendText(manifestJson);
        await manifestWriter.close();
        allFileNames.push(manifestFileName);

        const doneSummary = includeTechnicalFeatures
            ? `Companion export complete (${teacherEntries.length} teacher(s) + ML1_CONFIG_D)`
            : `Companion export complete (${teacherEntries.length} teacher(s))`;
        request.onProgress?.(totalWorkUnits, totalWorkUnits, doneSummary);

        return Object.freeze({
            manifest,
            manifestJson,
            manifestFileName,
            teacherFiles: Object.freeze(teacherFiles),
            technicalFileName,
            fileNames: Object.freeze(allFileNames),
            fileChecksums: Object.freeze({ ...fileChecksums })
        });
    } catch (error) {
        await Promise.allSettled(drainWriters.map(drain => drain()));
        for (const f of Array.from(openFiles)) {
            try { await sink.closeFile(f); } catch { }
        }
        const cleanupErrors: unknown[] = [];
        if (createdFiles.has(manifestFileName)) {
            try { await sink.deleteFile(manifestFileName); } catch (e) { cleanupErrors.push(e); }
        }
        for (const f of Array.from(createdFiles)) {
            if (f !== manifestFileName) {
                try { await sink.deleteFile(f); } catch (e) { cleanupErrors.push(e); }
            }
        }
        if (cleanupErrors.length > 0) {
            throw new AggregateError([error, ...cleanupErrors], 'Catalog Teacher Export failed and rollback was incomplete.');
        }
        throw error;
    }
}
