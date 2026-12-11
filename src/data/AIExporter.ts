
import type { DatasetManifest, IntegrityAuditResults } from '../indicators/mlr1/dataset/DatasetManifest';
import type { RawSourceAccountingReport, RawSourceTimestampBounds } from '../indicators/mlr1/dataset/ObservationBackbone';
import { ML1_CONFIG_D } from '../indicators/mlr1/ML1FeatureConfigs';
import { createInitialML1FeatureStateV6, stepML1FeaturesV6, validateML1ConfigV6 } from '../indicators/mlr1/ML1FeatureEngine';
import type { ML1Candle, ML1Observation } from '../indicators/mlr1/ML1FeatureTypes';
import {
    createDefaultV5DTFXStrictCBCMultiConfigs,
    createInitialV5DTFXStrictCBCMultiState,
    stepDTFXStrictCBCV5Multi,
    V5_DTFX_STRICTCBC_TIMEFRAMES,
    type V5DTFXLifecycleEvent
} from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';
import {
    auditV5LifecycleArtifacts,
    buildV5LifecycleDatasetManifest,
    getV5LifecycleFileNames,
    serializeV5ZoneLifecycleCsv
} from '../indicators/mlr1/pipeline/V5LifecycleArtifact';
import { createV51PipelineConfig, createV5PipelineConfig, V5PipelineRunner } from '../indicators/mlr1/pipeline/V5PipelineEngine';
import {
    buildV51StreamingDatasetManifest,
    buildV5ContinuousHeader,
    buildV5DatasetManifest,
    buildV5RepresentationHeader,
    buildV5StrategyEventHeader,
    formatV5ContinuousRow,
    formatV5RepresentationRow,
    formatV5StrategyEventRow,
    getV51FileNames,
    getV5Canonical1mFeatureKeys,
    getV5FileNames,
    MTFV5SerializerCache,
    serializeV51DtfxZoneSummaryCsv,
    serializeV51RepresentationCsv,
    serializeV51StrategyEventsCsv,
    serializeV51ZoneLifecycleCsv,
    validateV5DatasetManifest,
    type V51FileNames
} from '../indicators/mlr1/pipeline/V5CsvSerializer';
import { V51ArtifactAuditor, V5ArtifactAuditor } from '../indicators/mlr1/pipeline/V5ArtifactAuditor';
import {
    V51IncrementalLifecycleAccumulator,
    validateV51ManifestCompatibilityFromCsv,
    type V51CandidateOutcomeRow,
    type V51ZoneLifecycleRecord,
    type V5CandidateOutcomeRow,
    type V5DtfxZoneSummaryRecord,
    type V5ZoneLifecycleRecord,
    type V5ZoneTimeframe
} from '../indicators/mlr1/pipeline/V5OutcomeContracts';

export class SourceIntegrityError extends Error {
    public readonly sourceReport: RawSourceAccountingReport;

    public constructor(sourceReport: RawSourceAccountingReport) {
        const { stats, rejectedRows, uptime } = sourceReport;
        super(
            `Source integrity rejected ${rejectedRows.length} of ${stats.sourceRowCount} raw candles; ` +
            `uptime=${uptime.usableObservationFraction}, missingIntervals=${stats.missingIntervalCount}, ` +
            `duplicates=${stats.duplicateTimestampCount}, outOfOrder=${stats.outOfOrderCount}, ` +
            `invalidOhlcv=${stats.invalidOhlcvCount}, offGrid=${stats.offGridTimestampCount}, ` +
            `outOfRange=${stats.outOfRangeTimestampCount}.`
        );
        this.sourceReport = sourceReport;
        this.name = 'SourceIntegrityError';
    }
}

export class AIExporter {
    public static countCsvDataRows(csv: string): number {
        if (typeof csv !== 'string' || csv.length === 0) {
            throw new Error('CSV Row Count Error: CSV content must be a non-empty string.');
        }
        let inQuotedField = false;
        let recordCount = 1;
        for (let i = 0; i < csv.length; i++) {
            const character = csv[i];
            if (character === '"') {
                if (inQuotedField && csv[i + 1] === '"') {
                    i++;
                } else {
                    inQuotedField = !inQuotedField;
                }
            } else if (!inQuotedField && character === '\r') {
                if (csv[i + 1] !== '\n') {
                    throw new Error('CSV Row Count Error: CSV must use CRLF record separators.');
                }
                recordCount++;
                i++;
            } else if (!inQuotedField && character === '\n') {
                throw new Error('CSV Row Count Error: CSV contains an unpaired line feed.');
            }
        }
        if (inQuotedField) {
            throw new Error('CSV Row Count Error: CSV contains an unterminated quoted field.');
        }
        return recordCount - 1;
    }

    public static assertCandleBufferWithinBounds(
        candleBuffer: Float64Array,
        bounds: RawSourceTimestampBounds
    ): void {
        if (!(candleBuffer instanceof Float64Array) || candleBuffer.length % 6 !== 0 ||
            !Number.isSafeInteger(bounds.startTimestamp) ||
            !Number.isSafeInteger(bounds.endTimestamp) ||
            bounds.startTimestamp < 0 ||
            bounds.endTimestamp < bounds.startTimestamp) {
            throw new Error('Custom date validation requires a valid candle buffer and ordered timestamp bounds.');
        }
        for (let offset = 0; offset < candleBuffer.length; offset += 6) {
            const timestamp = candleBuffer[offset];
            if (!Number.isSafeInteger(timestamp) ||
                timestamp < bounds.startTimestamp || timestamp > bounds.endTimestamp) {
                throw new Error(
                    `Fetched candle timestamp ${timestamp} falls outside custom date bounds ` +
                    `[${bounds.startTimestamp}, ${bounds.endTimestamp}].`
                );
            }
        }
    }

    public static assertCandleBufferMatchesExactRange(
        candleBuffer: Float64Array,
        intervalMs: number,
        expectedStartTimestamp: number,
        expectedEndTimestamp: number,
        expectedCandleCount: number
    ): void {
        if (!(candleBuffer instanceof Float64Array) ||
            !Number.isSafeInteger(intervalMs) || intervalMs <= 0 ||
            !Number.isSafeInteger(expectedStartTimestamp) || expectedStartTimestamp < 0 ||
            !Number.isSafeInteger(expectedEndTimestamp) || expectedEndTimestamp < expectedStartTimestamp ||
            !Number.isSafeInteger(expectedCandleCount) || expectedCandleCount <= 0 ||
            expectedEndTimestamp - expectedStartTimestamp !== (expectedCandleCount - 1) * intervalMs ||
            candleBuffer.length !== expectedCandleCount * 6) {
            throw new Error(
                `Historical range integrity error: expected ${expectedCandleCount} candles from ` +
                `${expectedStartTimestamp} to ${expectedEndTimestamp} at ${intervalMs}ms intervals.`
            );
        }
        for (let index = 0; index < expectedCandleCount; index++) {
            const timestamp = candleBuffer[index * 6];
            const expectedTimestamp = expectedStartTimestamp + index * intervalMs;
            if (timestamp !== expectedTimestamp) {
                throw new Error(
                    `Historical range integrity error at candle ${index}: expected ${expectedTimestamp}, got ${timestamp}.`
                );
            }
        }
    }

}

export async function buildV5DtfxLifecycleExportArtifacts(params: {
    readonly rawCandleBuffer: Float64Array;
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly timeframes?: readonly ('1m' | '3m' | '5m')[];
    readonly buildTimestamp?: number;
}) {
    const { rawCandleBuffer, symbol, interval, intervalMs } = params;
    if (interval !== '1m' || intervalMs !== 60_000) {
        throw new Error(`V5 Lifecycle Export Error: requires 1m (60000ms) base interval, got '${interval}' (${intervalMs}ms).`);
    }
    if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length === 0 || rawCandleBuffer.length % 6 !== 0) {
        throw new Error('V5 Lifecycle Export Error: malformed or empty candle buffer.');
    }

    const totalCandles = rawCandleBuffer.length / 6;
    const featCfg = validateML1ConfigV6({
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
    let featState = createInitialML1FeatureStateV6(featCfg);

    const dtfxConfigs = createDefaultV5DTFXStrictCBCMultiConfigs(
        symbol,
        interval,
        intervalMs,
        params.timeframes ?? V5_DTFX_STRICTCBC_TIMEFRAMES
    );
    let dtfxState = createInitialV5DTFXStrictCBCMultiState();

    const candles: ML1Candle[] = [];
    const observations: ML1Observation[] = [];
    const timeline: number[] = [];
    const lifecycleRecords: V5DTFXLifecycleEvent[] = [];

    for (let i = 0; i < totalCandles; i++) {
        const off = i * 6;
        const candle: ML1Candle = {
            time: rawCandleBuffer[off],
            open: rawCandleBuffer[off + 1],
            high: rawCandleBuffer[off + 2],
            low: rawCandleBuffer[off + 3],
            close: rawCandleBuffer[off + 4],
            volume: rawCandleBuffer[off + 5],
            isSynthetic: false
        };
        candles.push(candle);
        timeline.push(candle.time);

        const featStep = stepML1FeaturesV6(candle, i, featState, featCfg);
        featState = featStep.nextState;
        observations.push(featStep.observation);

        const isDisc = featStep.observation.features['IsDiscontinuity'] === 1;
        const atr = featStep.observation.validity['ATR_14'] && featStep.observation.features['ATR_14'] > 0
            ? featStep.observation.features['ATR_14']
            : null;

        const dtfxStep = stepDTFXStrictCBCV5Multi(candle, i, dtfxState, dtfxConfigs, isDisc, atr);
        dtfxState = dtfxStep.nextState;
        lifecycleRecords.push(...dtfxStep.lifecycleEvents);
    }

    const lifecycleCsv = serializeV5ZoneLifecycleCsv(lifecycleRecords);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lifecycleCsv));
    const lifecycleSha256 = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');

    const manifest = buildV5LifecycleDatasetManifest({
        symbol,
        timeframe: interval,
        intervalMs,
        candles,
        observations,
        lifecycleRecords,
        lifecycleSha256,
        buildTimestamp: params.buildTimestamp
    });
    const manifestJson = JSON.stringify(manifest, null, 2);
    const fileNames = getV5LifecycleFileNames(symbol, interval);

    const auditResult = await auditV5LifecycleArtifacts({
        lifecycleCsv,
        manifestJson,
        continuousBaseTimestamps: timeline
    });
    if (!auditResult.passed) {
        throw new Error(`V5 Lifecycle Export Audit Failed: ${auditResult.remarks.join('; ')}`);
    }

    return {
        manifest,
        manifestJson,
        lifecycleCsv,
        lifecycleFileName: fileNames.lifecycleFileName,
        manifestFileName: fileNames.manifestFileName,
        lifecycleRecords,
        timeline,
        auditResult,
        lifecycleSha256
    };
}

// =========================================================================
// V5 Batch Test Oracle (For Parity Testing Only — Production V5 Uses Streaming)
// =========================================================================

export interface V5ExportOptions {
    readonly rawCandleBuffer: Float64Array;
    readonly symbol: string;
    readonly interval: string;
    readonly intervalMs: number;
    readonly timeframes?: readonly V5ZoneTimeframe[];
    readonly include3m5mMtf?: boolean;
    readonly requireContiguous?: boolean;
    readonly sourceTimestampBounds?: RawSourceTimestampBounds;
    readonly buildTimestamp?: number;
}

export interface V5ExportArtifacts {
    readonly manifest: DatasetManifest;
    readonly manifestJson: string;
    readonly continuousCsv: string;
    readonly lifecycleCsv: string;
    readonly representationCsv: string;
    readonly strategyEventsCsv: string;
    readonly fileNames: ReturnType<typeof getV5FileNames>;
    readonly fileChecksums: Readonly<Record<string, string>>;
    readonly auditResult: IntegrityAuditResults;
}

async function computeCsvSha256Hex(text: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function buildV5ExportArtifacts(options: V5ExportOptions): Promise<V5ExportArtifacts> {
    const { rawCandleBuffer, symbol, interval, intervalMs } = options;
    if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length === 0 || rawCandleBuffer.length % 6 !== 0) {
        throw new Error('V5 Export Error: malformed or empty candle buffer.');
    }

    const include3m5mMtf = options.include3m5mMtf ?? true;
    const requireContiguous = options.requireContiguous ?? true;
    const config = createV5PipelineConfig({
        symbol,
        interval,
        intervalMs,
        include3m5mMtf,
        timeframes: options.timeframes,
        requireContiguous,
        sourceTimestampBounds: options.sourceTimestampBounds
    });
    const runner = new V5PipelineRunner(config);
    const mtfCache = new MTFV5SerializerCache();
    const featureKeys = getV5Canonical1mFeatureKeys();
    const totalCandles = rawCandleBuffer.length / 6;
    const rawCandles: ML1Candle[] = [];

    const contLines: string[] = [buildV5ContinuousHeader(featureKeys, include3m5mMtf)];
    const repLines: string[] = [buildV5RepresentationHeader()];
    const evLines: string[] = [buildV5StrategyEventHeader()];
    const lifecycleRecords: V5ZoneLifecycleRecord[] = [];
    const candidateRows: V5CandidateOutcomeRow[] = [];

    let startTimestamp = 0;
    let endTimestamp = 0;

    for (let i = 0; i < totalCandles; i++) {
        const off = i * 6;
        const candle: ML1Candle = {
            time: rawCandleBuffer[off],
            open: rawCandleBuffer[off + 1],
            high: rawCandleBuffer[off + 2],
            low: rawCandleBuffer[off + 3],
            close: rawCandleBuffer[off + 4],
            volume: rawCandleBuffer[off + 5],
            isSynthetic: false
        };
        rawCandles.push(candle);

        const step = runner.stepCandle(candle);
        if (i === 0) {
            startTimestamp = step.sourceTimestamp;
        }
        endTimestamp = step.sourceTimestamp;

        contLines.push(formatV5ContinuousRow(step, featureKeys, mtfCache, include3m5mMtf));
        lifecycleRecords.push(...step.lifecycleEvents);

        for (const row of step.completedOutcomeRows) {
            candidateRows.push(row);
            repLines.push(formatV5RepresentationRow(row).csvLine);
            evLines.push(formatV5StrategyEventRow(row));
        }
    }

    const fin = runner.finalize();
    for (const row of fin.trailingOutcomeRows) {
        candidateRows.push(row);
        repLines.push(formatV5RepresentationRow(row).csvLine);
        evLines.push(formatV5StrategyEventRow(row));
    }

    const continuousCsv = contLines.join('\r\n');
    const lifecycleCsv = serializeV5ZoneLifecycleCsv(lifecycleRecords);
    const representationCsv = repLines.join('\r\n');
    const strategyEventsCsv = evLines.join('\r\n');
    const fileNames = getV5FileNames(symbol, interval);

    const continuousSha256 = await computeCsvSha256Hex(continuousCsv);
    const lifecycleSha256 = await computeCsvSha256Hex(lifecycleCsv);
    const representationSha256 = await computeCsvSha256Hex(representationCsv);
    const strategyEventsSha256 = await computeCsvSha256Hex(strategyEventsCsv);

    const fileChecksums: Record<string, string> = {
        [fileNames.continuousFileName]: continuousSha256,
        [fileNames.lifecycleFileName]: lifecycleSha256,
        [fileNames.representationFileName]: representationSha256,
        [fileNames.strategyEventsFileName]: strategyEventsSha256
    };

    const passAuditStub: IntegrityAuditResults = {
        passed: true,
        chronologyValid: true,
        identityUnique: true,
        inputOutcomeSeparationValid: true,
        remarks: []
    };

    const manifest = buildV5DatasetManifest({
        runner,
        config,
        totalRawCandles: totalCandles,
        startTimestamp,
        endTimestamp,
        candidateAccounting: fin.candidateAccounting,
        dtfxReducerSummary: fin.dtfxReducerSummary,
        lifecycleRecords,
        continuousRowCount: runner.getAcceptedCount(),
        representationRowCount: candidateRows.length,
        strategyEventRowCount: candidateRows.length,
        auditResults: passAuditStub,
        fileChecksums: {
            continuousSha256,
            representationSha256,
            strategyEventsSha256,
            lifecycleSha256
        },
        buildTimestamp: options.buildTimestamp
    });
    validateV5DatasetManifest(manifest, lifecycleRecords);
    const manifestJson = JSON.stringify(manifest, null, 2);

    const auditResult = await V5ArtifactAuditor.audit({
        manifestJson,
        continuousCsv,
        lifecycleCsv,
        representationCsv,
        strategyEventsCsv,
        rawCandles,
        pipelineConfig: config
    });
    if (!auditResult.passed) {
        throw new Error(`V5 Export Audit Failed: ${auditResult.remarks.join('; ')}`);
    }

    return {
        manifest,
        manifestJson,
        continuousCsv,
        lifecycleCsv,
        representationCsv,
        strategyEventsCsv,
        fileNames,
        fileChecksums,
        auditResult
    };
}

// =========================================================================
// V5.1 Batch Test Oracle (Body-fib05 Mitigation + 5 CSVs + Manifest)
// =========================================================================

export interface V51ExportArtifacts {
    readonly manifest: DatasetManifest;
    readonly manifestJson: string;
    readonly continuousCsv: string;
    readonly lifecycleCsv: string;
    readonly dtfxZoneSummaryCsv: string;
    readonly representationCsv: string;
    readonly strategyEventsCsv: string;
    readonly fileNames: V51FileNames;
    readonly fileChecksums: Readonly<Record<string, string>>;
    readonly auditResult: IntegrityAuditResults;
}

export async function buildV51ExportArtifacts(options: V5ExportOptions): Promise<V51ExportArtifacts> {
    const { rawCandleBuffer, symbol, interval, intervalMs } = options;
    if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length === 0 || rawCandleBuffer.length % 6 !== 0) {
        throw new Error('V5.1 Export Error: malformed or empty candle buffer.');
    }

    const include3m5mMtf = options.include3m5mMtf ?? true;
    const requireContiguous = options.requireContiguous ?? true;
    const config = createV51PipelineConfig({
        symbol,
        interval,
        intervalMs,
        include3m5mMtf,
        timeframes: options.timeframes,
        requireContiguous,
        sourceTimestampBounds: options.sourceTimestampBounds
    });
    const runner = new V5PipelineRunner(config);
    const mtfCache = new MTFV5SerializerCache();
    const featureKeys = getV5Canonical1mFeatureKeys();
    const totalCandles = rawCandleBuffer.length / 6;
    const rawCandles: ML1Candle[] = [];

    const contLines: string[] = [buildV5ContinuousHeader(featureKeys, include3m5mMtf)];
    const lifecycleRecords: V51ZoneLifecycleRecord[] = [];
    const lifeAccum = new V51IncrementalLifecycleAccumulator();
    const dtfxZoneSummaries: V5DtfxZoneSummaryRecord[] = [];
    const candidateRows: V51CandidateOutcomeRow[] = [];

    let startTimestamp = 0;
    let endTimestamp = 0;

    for (let i = 0; i < totalCandles; i++) {
        const off = i * 6;
        const candle: ML1Candle = {
            time: rawCandleBuffer[off],
            open: rawCandleBuffer[off + 1],
            high: rawCandleBuffer[off + 2],
            low: rawCandleBuffer[off + 3],
            close: rawCandleBuffer[off + 4],
            volume: rawCandleBuffer[off + 5],
            isSynthetic: false
        };
        rawCandles.push(candle);

        const step = runner.stepCandle(candle);
        if (i === 0) {
            startTimestamp = step.sourceTimestamp;
        }
        endTimestamp = step.sourceTimestamp;

        contLines.push(formatV5ContinuousRow(step, featureKeys, mtfCache, include3m5mMtf));
        for (const le of (step.v51LifecycleEvents ?? [])) {
            lifeAccum.push(le);
            lifecycleRecords.push(le);
        }
        if (step.terminatedZoneSummaries.length > 0) {
            dtfxZoneSummaries.push(...step.terminatedZoneSummaries);
        }
        const stepRows = step.v51CompletedOutcomeRows ?? step.completedOutcomeRows;
        if (stepRows.length > 0) {
            candidateRows.push(...stepRows);
        }
    }

    const fin = runner.finalize();
    const trailingRows = fin.v51TrailingOutcomeRows ?? fin.trailingOutcomeRows;
    if (trailingRows.length > 0) {
        candidateRows.push(...trailingRows);
    }
    if (fin.trailingZoneSummaries.length > 0) {
        dtfxZoneSummaries.push(...fin.trailingZoneSummaries);
    }

    const continuousCsv = contLines.join('\r\n');
    const lifecycleCsv = serializeV51ZoneLifecycleCsv(lifecycleRecords);
    const dtfxZoneSummaryCsv = serializeV51DtfxZoneSummaryCsv(dtfxZoneSummaries);
    const representationCsv = serializeV51RepresentationCsv(candidateRows);
    const strategyEventsCsv = serializeV51StrategyEventsCsv(candidateRows);
    const fileNames = getV51FileNames(symbol, interval);

    const [continuousSha256, lifecycleSha256, dtfxZoneSummarySha256, representationSha256, strategyEventsSha256] =
        await Promise.all([
            computeCsvSha256Hex(continuousCsv),
            computeCsvSha256Hex(lifecycleCsv),
            computeCsvSha256Hex(dtfxZoneSummaryCsv),
            computeCsvSha256Hex(representationCsv),
            computeCsvSha256Hex(strategyEventsCsv)
        ]);

    const fileChecksums: Record<string, string> = {
        [fileNames.continuousFileName]: continuousSha256,
        [fileNames.lifecycleFileName]: lifecycleSha256,
        [fileNames.dtfxZoneSummaryFileName]: dtfxZoneSummarySha256,
        [fileNames.representationFileName]: representationSha256,
        [fileNames.strategyEventsFileName]: strategyEventsSha256
    };

    const dtfxReducerSummary = fin.dtfxV51Summary;
    if (!dtfxReducerSummary) {
        throw new Error('V5.1 Export Error: missing dtfxV51Summary from V5PipelineRunner.finalize().');
    }

    const manifest = buildV51StreamingDatasetManifest({
        symbol,
        timeframe: interval,
        intervalMs,
        include3m5mMtf,
        requireContiguous,
        warmupCandleCount: runner.getWarmupCandleCount(),
        startTimestamp,
        endTimestamp,
        stats: runner.getStats(),
        integrityPolicy: config.integrityPolicy,
        continuousRowCount: runner.getAcceptedCount(),
        lifecycleCount: lifecycleRecords.length,
        zoneLifecycleAccounting: lifeAccum.getSummary(),
        dtfxZoneSummaryCount: dtfxZoneSummaries.length,
        candidateRowCount: candidateRows.length,
        candidateAccounting: fin.candidateAccounting,
        dtfxReducerSummary,
        fileChecksums,
        sourceTimestampBounds: config.sourceTimestampBounds,
        buildTimestamp: options.buildTimestamp
    });
    validateV51ManifestCompatibilityFromCsv(manifest, dtfxZoneSummaryCsv);
    const manifestJson = JSON.stringify(manifest, null, 2);

    const auditResult = await V51ArtifactAuditor.audit({
        manifestJson,
        continuousCsv,
        lifecycleCsv,
        dtfxZoneSummaryCsv,
        representationCsv,
        strategyEventsCsv,
        rawCandles,
        pipelineConfig: config
    });
    if (!auditResult.passed) {
        throw new Error(`V5.1 Export Audit Failed: ${auditResult.remarks.join('; ')}`);
    }

    return {
        manifest,
        manifestJson,
        continuousCsv,
        lifecycleCsv,
        dtfxZoneSummaryCsv,
        representationCsv,
        strategyEventsCsv,
        fileNames,
        fileChecksums,
        auditResult
    };
}

