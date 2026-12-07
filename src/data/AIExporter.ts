// =========================================================================
// 🔒 V3 RESEARCH CONTRACT: EXPLICIT FEATURE / OUTCOME SEPARATION
// =========================================================================
import JSZip from 'jszip';
import type { DatasetManifest, IntegrityAuditResults } from '../indicators/mlr1/dataset/DatasetManifest';
import type { RawSourceAccountingReport, RawSourceTimestampBounds } from '../indicators/mlr1/dataset/ObservationBackbone';
import {
    V3_DATASET_VERSION,
    type V3StrategyEventRow
} from '../indicators/mlr1/pipeline/MultiHorizonOutcomeEngine';
import {
    createV3PipelineConfig,
    V3_15M_ONLY_MTF_VERSION,
    V3PipelineRunner
} from '../indicators/mlr1/pipeline/V3PipelineEngine';
import {
    buildV3ContinuousHeader,
    buildV3DatasetManifest,
    buildV3RepresentationHeader,
    buildV3StrategyEventHeader,
    formatV3ContinuousRow,
    formatV3RepresentationRow,
    formatV3StrategyEventRow,
    getV3FileNames,
    MTF15mSerializerCache,
    V3_EXP_DTFX_TEACHER_VERSION,
    V3_TEACHER_VERSION
} from '../indicators/mlr1/pipeline/V3CsvSerializer';
import { parseCsvDocumentCRLF, V3ArtifactAuditor } from '../indicators/mlr1/pipeline/V3ArtifactAuditor';
import type { DTFXStrictCBCTimeframe, V4DTFXStrictCBCTimeframe } from '../indicators/mlr1/teachers/DTFXStrictCBCTeacher';
import type { PHLTimeframe } from '../indicators/mlr1/teachers/ProtectedHighsLowsTeacher';
import type { V4StrategyEventRow } from '../indicators/mlr1/pipeline/V4OutcomeContracts';
import { createV4PipelineConfig, V4_3M5M_MTF_VERSION, V4PipelineRunner } from '../indicators/mlr1/pipeline/V4PipelineEngine';
import {
    buildV4ContinuousHeader,
    buildV4DatasetManifest,
    validateV4DatasetManifest,
    buildV4RepresentationHeader,
    buildV4StrategyEventHeader,
    formatV4ContinuousRow,
    formatV4RepresentationRow,
    formatV4StrategyEventRow,
    getV4FileNames,
    MTFV4SerializerCache
} from '../indicators/mlr1/pipeline/V4CsvSerializer';
import { V4ArtifactAuditor } from '../indicators/mlr1/pipeline/V4ArtifactAuditor';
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

    // =========================================================================
    // V3 Multi-Teacher Batch Export & Archive Verification (Shared V3Pipeline)
    // =========================================================================

    private static async sha256Utf8(text: string): Promise<string> {
        const bytes = new TextEncoder().encode(text);
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    /** rawCandleBuffer must contain strictly accepted, validated candles (0..N-1 = acceptedBarIndex). Use accountRawSourceRows() upstream when filtering dirty raw feeds. */
    public static async buildV3ExportArtifacts(params: {
        rawCandleBuffer: Float64Array;
        symbol: string;
        interval: string;
        intervalMs: number;
        include15mMtf?: boolean;
        experimentalDtfxCbcTimeframes?: readonly DTFXStrictCBCTimeframe[];
        buildTimestamp?: number;
        requireContiguous?: boolean;
        sourceTimestampBounds?: RawSourceTimestampBounds;
        onProgress?: (detail: string) => void;
    }) {
        const { rawCandleBuffer, symbol, interval, intervalMs } = params;
        if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
            throw new Error(`Unsupported chart interval for V3 export: ${interval}`);
        }
        if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length === 0 || rawCandleBuffer.length % 6 !== 0) {
            throw new Error('Historical fetch returned empty or malformed data buffer (length not divisible by 6).');
        }

        const rawCandleCount = rawCandleBuffer.length / 6;
        const config = createV3PipelineConfig({
            symbol,
            interval,
            intervalMs,
            include15mMtf: params.include15mMtf,
            experimentalDtfxCbcTimeframes: params.experimentalDtfxCbcTimeframes,
            requireContiguous: params.requireContiguous ?? true,
            sourceTimestampBounds: params.sourceTimestampBounds
        });
        const runner = new V3PipelineRunner(config);
        const include15mMtf = config.mtf15mConfig !== null;
        const includeExperimentalDtfxCbc = config.experimentalDtfxCbcTimeframes.length > 0;
        const mtfCache = new MTF15mSerializerCache();

        let featureKeys: string[] | null = null;
        const continuousLines: string[] = [];
        const representationLines: string[] = [buildV3RepresentationHeader()];
        const strategyEventLines: string[] = [buildV3StrategyEventHeader()];
        const strategyEventRows: V3StrategyEventRow[] = [];

        params.onProgress?.(`Running shared V3 pipeline on ${rawCandleCount.toLocaleString()} candles...`);
        for (let i = 0; i < rawCandleCount; i++) {
            const off = i * 6;
            const stepOut = runner.stepCandle({
                time: rawCandleBuffer[off],
                open: rawCandleBuffer[off + 1],
                high: rawCandleBuffer[off + 2],
                low: rawCandleBuffer[off + 3],
                close: rawCandleBuffer[off + 4],
                volume: rawCandleBuffer[off + 5],
                isSynthetic: false as const
            });

            if (featureKeys === null) {
                featureKeys = Object.keys(stepOut.observation.features).sort();
                continuousLines.push(buildV3ContinuousHeader(featureKeys, include15mMtf));
            }
            continuousLines.push(formatV3ContinuousRow(stepOut, featureKeys, mtfCache, include15mMtf));

            for (const row of stepOut.completedOutcomeRows) {
                strategyEventRows.push(row);
                strategyEventLines.push(formatV3StrategyEventRow(row));
                representationLines.push(formatV3RepresentationRow(row).csvLine);
            }
        }

        const fin = runner.finalize();
        if (runner.getAcceptedCount() !== rawCandleCount || runner.getStats().rejectedObservationCount !== 0) {
            throw new Error(
                `V3 Batch Contract Error: rawCandleBuffer must contain strictly accepted candles (accepted=${runner.getAcceptedCount()}, raw=${rawCandleCount}).`
            );
        }
        if (strategyEventRows.length === 0) {
            throw new Error('V3 Export Error: no eligible confirmed events with complete 180-bar horizons.');
        }

        const continuousCsv = continuousLines.join('\r\n');
        const representationCsv = representationLines.join('\r\n');
        const strategyEventsCsv = strategyEventLines.join('\r\n');

        params.onProgress?.('Running V3 serialized CSV, zero-leakage & 180-bar replay audits...');
        const auditResult = DatasetAuditor.runV3CausalityAudit({
            rawCandleBuffer,
            intervalMs,
            expectedContinuousRows: rawCandleCount,
            expectedEventRows: strategyEventRows.length,
            continuousCsv,
            representationCsv,
            strategyEventsCsv,
            include15mMtf,
            includeExperimentalDtfxCbc,
            is1mBase: interval === '1m'
        });
        if (!auditResult.passed) {
            throw new Error(`V3 Pre-flight audit failed: ${auditResult.remarks.join('; ')}`);
        }

        const verifiedFileChecksums = Object.freeze({
            continuousSha256: await this.sha256Utf8(continuousCsv),
            representationSha256: await this.sha256Utf8(representationCsv),
            strategyEventsSha256: await this.sha256Utf8(strategyEventsCsv)
        });

        const fileNames = getV3FileNames(symbol, interval);
        const manifest = buildV3DatasetManifest({
            runner,
            config,
            totalRawCandles: rawCandleCount,
            startTimestamp: rawCandleBuffer[0],
            endTimestamp: rawCandleBuffer[(rawCandleCount - 1) * 6],
            outcomeAccounting: fin.outcomeAccounting,
            continuousRowCount: rawCandleCount,
            representationRowCount: strategyEventRows.length,
            strategyEventRowCount: strategyEventRows.length,
            auditResults: auditResult,
            fileChecksums: verifiedFileChecksums,
            buildTimestamp: params.buildTimestamp
        });

        return {
            manifest,
            continuousCsv,
            representationCsv,
            strategyEventsCsv,
            continuousFileName: fileNames.continuousFileName,
            representationFileName: fileNames.representationFileName,
            strategyEventsFileName: fileNames.strategyEventsFileName,
            manifestFileName: fileNames.manifestFileName,
            strategyEventRows,
            outcomeAccounting: fin.outcomeAccounting,
            auditResult,
            verifiedFileChecksums
        };
    }

    public static async createVerifiedV3DatasetArchive(
        artifacts: {
            manifest: DatasetManifest;
            continuousCsv: string;
            representationCsv: string;
            strategyEventsCsv: string;
            continuousFileName: string;
            representationFileName: string;
            strategyEventsFileName: string;
            manifestFileName: string;
            verifiedFileChecksums: {
                readonly continuousSha256: string;
                readonly representationSha256: string;
                readonly strategyEventsSha256: string;
            };
        },
        rawCandleBuffer: Float64Array
    ): Promise<Uint8Array> {
        if (artifacts.manifest.datasetVersion !== V3_DATASET_VERSION ||
            !artifacts.manifest.auditResults.passed) {
            throw new Error('V3 Archive Error: manifest must be a validated V3 dataset.');
        }
        const expectedNames = getV3FileNames(artifacts.manifest.symbol, artifacts.manifest.timeframe);
        if (artifacts.continuousFileName !== expectedNames.continuousFileName ||
            artifacts.representationFileName !== expectedNames.representationFileName ||
            artifacts.strategyEventsFileName !== expectedNames.strategyEventsFileName ||
            artifacts.manifestFileName !== expectedNames.manifestFileName) {
            throw new Error('V3 Archive Error: file names do not match V3 contract.');
        }

        // Bind audit to exact current bytes before archive creation (defeats stale-audit tampering)
        const actualContHash = await this.sha256Utf8(artifacts.continuousCsv);
        const actualRepHash = await this.sha256Utf8(artifacts.representationCsv);
        const actualEvHash = await this.sha256Utf8(artifacts.strategyEventsCsv);
        if (actualContHash !== artifacts.verifiedFileChecksums.continuousSha256 ||
            actualRepHash !== artifacts.verifiedFileChecksums.representationSha256 ||
            actualEvHash !== artifacts.verifiedFileChecksums.strategyEventsSha256) {
            throw new Error('V3 Archive Error: CSV contents do not match audited SHA-256 checksums.');
        }

        const remarks = artifacts.manifest.auditResults.remarks;
        if (!remarks.includes(`SHA-256 ${artifacts.continuousFileName}: ${actualContHash}`) ||
            !remarks.includes(`SHA-256 ${artifacts.representationFileName}: ${actualRepHash}`) ||
            !remarks.includes(`SHA-256 ${artifacts.strategyEventsFileName}: ${actualEvHash}`)) {
            throw new Error('V3 Archive Error: manifest SHA-256 remarks do not match audited CSV bytes.');
        }

        // Independently verify exact CSV bytes entering ZIP against the raw source candles
        const manifestIncludes15m = artifacts.manifest.featureVersion.includes(V3_15M_ONLY_MTF_VERSION);
        let manifestIncludesExpDtfx = false;
        if (artifacts.manifest.teacherVersion === V3_TEACHER_VERSION) {
            if (artifacts.manifest.experimentalTeachers !== undefined) {
                throw new Error(
                    'V3 Archive Error: frozen V3_TEACHER_VERSION manifest cannot contain experimentalTeachers metadata.'
                );
            }
            manifestIncludesExpDtfx = false;
        } else if (artifacts.manifest.teacherVersion === V3_EXP_DTFX_TEACHER_VERSION) {
            const dtfxMeta = artifacts.manifest.experimentalTeachers?.dtfxStrictCbc;
            const validTfs = new Set(['1m', '3m', '5m', '15m']);
            if (!dtfxMeta ||
                dtfxMeta.enabled !== true ||
                dtfxMeta.version !== 'DTFX_STRICTCBC_v1' ||
                dtfxMeta.baseTimeframe !== '1m' ||
                artifacts.manifest.timeframe !== '1m' ||
                !Array.isArray(dtfxMeta.zoneTimeframes) ||
                dtfxMeta.zoneTimeframes.length === 0 ||
                dtfxMeta.zoneTimeframes.some(tf => !validTfs.has(tf)) ||
                new Set(dtfxMeta.zoneTimeframes).size !== dtfxMeta.zoneTimeframes.length ||
                !remarks.includes(`Experimental DTFX_STRICTCBC Timeframes: ${dtfxMeta.zoneTimeframes.join(',')}`)) {
                throw new Error(
                    'V3 Archive Error: V3_EXP_DTFX_TEACHER_VERSION manifest requires valid non-empty zoneTimeframes metadata.'
                );
            }
            manifestIncludesExpDtfx = true;
        } else {
            throw new Error(
                `V3 Archive Error: unsupported manifest teacherVersion '${artifacts.manifest.teacherVersion}'.`
            );
        }
        const reAudit = DatasetAuditor.runV3CausalityAudit({
            rawCandleBuffer,
            intervalMs: artifacts.manifest.buildConfig.sourceIntervalMs,
            expectedContinuousRows: artifacts.manifest.acceptedObservationCount,
            expectedEventRows: artifacts.manifest.exportAccounting.tierBConfirmedTeacherEventCount,
            continuousCsv: artifacts.continuousCsv,
            representationCsv: artifacts.representationCsv,
            strategyEventsCsv: artifacts.strategyEventsCsv,
            include15mMtf: manifestIncludes15m,
            includeExperimentalDtfxCbc: manifestIncludesExpDtfx,
            is1mBase: artifacts.manifest.timeframe === '1m'
        });
        if (!reAudit.passed) {
            throw new Error(`V3 Archive Error: CSV bytes failed pre-ZIP audit (${reAudit.remarks.join('; ')}).`);
        }

        const entries = [
            { name: artifacts.manifestFileName, content: JSON.stringify(artifacts.manifest, null, 2) },
            { name: artifacts.continuousFileName, content: artifacts.continuousCsv },
            { name: artifacts.representationFileName, content: artifacts.representationCsv },
            { name: artifacts.strategyEventsFileName, content: artifacts.strategyEventsCsv }
        ];
        const expectedCounts = artifacts.manifest.exportAccounting.actualFileRowCounts;
        for (const [name, csv] of [
            [artifacts.continuousFileName, artifacts.continuousCsv],
            [artifacts.representationFileName, artifacts.representationCsv],
            [artifacts.strategyEventsFileName, artifacts.strategyEventsCsv]
        ] as const) {
            if (this.countCsvDataRows(csv) !== expectedCounts[name]) {
                throw new Error(`V3 Archive Error: CSV row count mismatch on '${name}'.`);
            }
        }

        const fixedDate = new Date(artifacts.manifest.buildTimestamp);
        const zip = new JSZip();
        for (const entry of entries) {
            zip.file(entry.name, entry.content, { date: fixedDate });
        }
        const bytes = await zip.generateAsync({ type: 'uint8array' });

        const reopened = await JSZip.loadAsync(bytes);
        const actualNames = Object.keys(reopened.files).filter(n => !reopened.files[n].dir).sort();
        const wantNames = entries.map(e => e.name).sort();
        if (actualNames.length !== wantNames.length || actualNames.some((n, i) => n !== wantNames[i])) {
            throw new Error('V3 Archive Verification Error: archive entries mismatch.');
        }
        for (const entry of entries) {
            const content = await reopened.file(entry.name)!.async('string');
            if (content !== entry.content) {
                throw new Error(`V3 Archive Verification Error: byte mismatch on '${entry.name}'.`);
            }
        }
        return bytes;
    }
}

export class DatasetAuditor {
    public static runV3CausalityAudit(params: {
        readonly rawCandleBuffer: Float64Array;
        readonly intervalMs: number;
        readonly expectedContinuousRows: number;
        readonly expectedEventRows: number;
        readonly continuousCsv: string;
        readonly representationCsv: string;
        readonly strategyEventsCsv: string;
        readonly include15mMtf: boolean;
        readonly includeExperimentalDtfxCbc?: boolean;
        readonly is1mBase: boolean;
    }): IntegrityAuditResults {
        const auditor = new V3ArtifactAuditor({
            intervalMs: params.intervalMs,
            include15mMtf: params.include15mMtf,
            includeExperimentalDtfxCbc: params.includeExperimentalDtfxCbc,
            is1mBase: params.is1mBase,
            batchRawBuffer: params.rawCandleBuffer
        });

        let contRecords: string[][];
        let repRecords: string[][];
        let evRecords: string[][];
        try {
            contRecords = parseCsvDocumentCRLF(params.continuousCsv);
            repRecords = parseCsvDocumentCRLF(params.representationCsv);
            evRecords = parseCsvDocumentCRLF(params.strategyEventsCsv);
        } catch (e: any) {
            return Object.freeze({
                passed: false,
                chronologyValid: false,
                identityUnique: false,
                inputOutcomeSeparationValid: false,
                remarks: Object.freeze([`CSV Document Parse Error: ${e?.message}`])
            });
        }

        auditor.validateContinuousHeader(contRecords[0] ?? []);
        for (let i = 1; i < contRecords.length; i++) {
            auditor.validateContinuousCells(contRecords[i]);
        }

        auditor.validateRepresentationHeader(repRecords[0] ?? []);
        auditor.validateStrategyEventsHeader(evRecords[0] ?? []);

        const eventCount = Math.max(repRecords.length, evRecords.length) - 1;
        for (let i = 1; i <= eventCount; i++) {
            auditor.validateSerializedEventCells(
                repRecords[i] ?? [],
                evRecords[i] ?? []
            );
        }

        return auditor.finalizeAudit(params.expectedContinuousRows, params.expectedEventRows);
    }

    public static runV4CausalityAudit(params: {
        readonly rawCandleBuffer: Float64Array;
        readonly expectedSymbol: string;
        readonly expectedTimeframe: string;
        readonly intervalMs: number;
        readonly expectedContinuousRows: number;
        readonly expectedEventRows: number;
        readonly continuousCsv: string;
        readonly representationCsv: string;
        readonly strategyEventsCsv: string;
        readonly include3m5mMtf: boolean;
    }): IntegrityAuditResults {
        return V4ArtifactAuditor.runBatchAudit(params);
    }
}

export async function buildV4ExportArtifacts(params: {
    rawCandleBuffer: Float64Array;
    symbol: string;
    interval: string;
    intervalMs: number;
    include3m5mMtf?: boolean;
    phlTimeframes?: readonly PHLTimeframe[];
    dtfxStrictCbcTimeframes?: readonly V4DTFXStrictCBCTimeframe[];
    buildTimestamp?: number;
    requireContiguous?: boolean;
    sourceTimestampBounds?: RawSourceTimestampBounds;
    onProgress?: (detail: string) => void;
}) {
    const { rawCandleBuffer, symbol, interval, intervalMs } = params;
    if (!(rawCandleBuffer instanceof Float64Array) || rawCandleBuffer.length === 0 || rawCandleBuffer.length % 6 !== 0) {
        throw new Error('V4 Export Error: malformed or empty candle buffer.');
    }

    const rawCandleCount = rawCandleBuffer.length / 6;
    const config = createV4PipelineConfig({
        symbol,
        interval,
        intervalMs,
        include3m5mMtf: params.include3m5mMtf,
        phlTimeframes: params.phlTimeframes,
        dtfxStrictCbcTimeframes: params.dtfxStrictCbcTimeframes,
        requireContiguous: params.requireContiguous ?? true,
        sourceTimestampBounds: params.sourceTimestampBounds
    });
    const runner = new V4PipelineRunner(config);
    const include3m5mMtf = config.mtfConfig !== null;
    const mtfCache = new MTFV4SerializerCache();

    let featureKeys: string[] | null = null;
    const continuousLines: string[] = [];
    const representationLines: string[] = [buildV4RepresentationHeader()];
    const strategyEventLines: string[] = [buildV4StrategyEventHeader()];
    const strategyEventRows: V4StrategyEventRow[] = [];

    params.onProgress?.(`Running V4 pipeline on ${rawCandleCount.toLocaleString()} candles...`);
    for (let i = 0; i < rawCandleCount; i++) {
        const off = i * 6;
        const stepOut = runner.stepCandle({
            time: rawCandleBuffer[off],
            open: rawCandleBuffer[off + 1],
            high: rawCandleBuffer[off + 2],
            low: rawCandleBuffer[off + 3],
            close: rawCandleBuffer[off + 4],
            volume: rawCandleBuffer[off + 5],
            isSynthetic: false as const
        });
        if (featureKeys === null) {
            featureKeys = Object.keys(stepOut.observation.features).sort();
            continuousLines.push(buildV4ContinuousHeader(featureKeys, include3m5mMtf));
        }
        continuousLines.push(formatV4ContinuousRow(stepOut, featureKeys, mtfCache, include3m5mMtf));
        for (const row of stepOut.completedOutcomeRows) {
            strategyEventRows.push(row);
            strategyEventLines.push(formatV4StrategyEventRow(row));
            representationLines.push(formatV4RepresentationRow(row).csvLine);
        }
    }

    const fin = runner.finalize();
    if (strategyEventRows.length === 0) {
        throw new Error('V4 Export Error: no eligible confirmed events with complete 180-bar horizons.');
    }

    const continuousCsv = continuousLines.join('\r\n');
    const representationCsv = representationLines.join('\r\n');
    const strategyEventsCsv = strategyEventLines.join('\r\n');

    params.onProgress?.('Running V4 zero-leakage & 180-bar replay audits...');
    const auditResult = DatasetAuditor.runV4CausalityAudit({
        rawCandleBuffer,
        expectedSymbol: symbol,
        expectedTimeframe: interval,
        intervalMs,
        expectedContinuousRows: rawCandleCount,
        expectedEventRows: strategyEventRows.length,
        continuousCsv,
        representationCsv,
        strategyEventsCsv,
        include3m5mMtf
    });
    if (!auditResult.passed) {
        throw new Error(`V4 Pre-flight audit failed: ${auditResult.remarks.join('; ')}`);
    }

    const sha = async (text: string) => {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    };
    const verifiedFileChecksums = Object.freeze({
        continuousSha256: await sha(continuousCsv),
        representationSha256: await sha(representationCsv),
        strategyEventsSha256: await sha(strategyEventsCsv)
    });

    const fileNames = getV4FileNames(symbol, interval);
    const manifest = buildV4DatasetManifest({
        runner,
        config,
        totalRawCandles: rawCandleCount,
        startTimestamp: rawCandleBuffer[0],
        endTimestamp: rawCandleBuffer[(rawCandleCount - 1) * 6],
        outcomeAccounting: fin.outcomeAccounting,
        continuousRowCount: rawCandleCount,
        representationRowCount: strategyEventRows.length,
        strategyEventRowCount: strategyEventRows.length,
        auditResults: auditResult,
        fileChecksums: verifiedFileChecksums,
        buildTimestamp: params.buildTimestamp
    });

    return {
        manifest,
        continuousCsv,
        representationCsv,
        strategyEventsCsv,
        continuousFileName: fileNames.continuousFileName,
        representationFileName: fileNames.representationFileName,
        strategyEventsFileName: fileNames.strategyEventsFileName,
        manifestFileName: fileNames.manifestFileName,
        strategyEventRows,
        outcomeAccounting: fin.outcomeAccounting,
        auditResult,
        verifiedFileChecksums
    };
}

export async function createVerifiedV4DatasetArchive(
    artifacts: {
        manifest: DatasetManifest;
        continuousCsv: string;
        representationCsv: string;
        strategyEventsCsv: string;
        continuousFileName: string;
        representationFileName: string;
        strategyEventsFileName: string;
        manifestFileName: string;
        verifiedFileChecksums: {
            readonly continuousSha256: string;
            readonly representationSha256: string;
            readonly strategyEventsSha256: string;
        };
    },
    rawCandleBuffer: Float64Array
): Promise<Uint8Array> {
    validateV4DatasetManifest(artifacts.manifest);
    const expectedNames = getV4FileNames(artifacts.manifest.symbol, artifacts.manifest.timeframe);
    if (artifacts.continuousFileName !== expectedNames.continuousFileName ||
        artifacts.representationFileName !== expectedNames.representationFileName ||
        artifacts.strategyEventsFileName !== expectedNames.strategyEventsFileName ||
        artifacts.manifestFileName !== expectedNames.manifestFileName) {
        throw new Error('V4 Archive Error: file names do not match V4 contract.');
    }
    const sha = async (text: string) => {
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
    };
    const cH = await sha(artifacts.continuousCsv), rH = await sha(artifacts.representationCsv), eH = await sha(artifacts.strategyEventsCsv);
    if (cH !== artifacts.verifiedFileChecksums.continuousSha256 ||
        rH !== artifacts.verifiedFileChecksums.representationSha256 ||
        eH !== artifacts.verifiedFileChecksums.strategyEventsSha256) {
        throw new Error('V4 Archive Error: CSV contents do not match SHA-256 checksums.');
    }
    const include3m5mMtf = artifacts.manifest.featureVersion.includes(V4_3M5M_MTF_VERSION);
    const reAudit = DatasetAuditor.runV4CausalityAudit({
        rawCandleBuffer,
        expectedSymbol: artifacts.manifest.symbol,
        expectedTimeframe: artifacts.manifest.timeframe,
        intervalMs: artifacts.manifest.buildConfig.sourceIntervalMs,
        expectedContinuousRows: artifacts.manifest.acceptedObservationCount,
        expectedEventRows: artifacts.manifest.exportAccounting.tierCOutcomeRowCount,
        continuousCsv: artifacts.continuousCsv,
        representationCsv: artifacts.representationCsv,
        strategyEventsCsv: artifacts.strategyEventsCsv,
        include3m5mMtf
    });
    if (!reAudit.passed) throw new Error(`V4 Archive Error: pre-ZIP audit failed (${reAudit.remarks.join('; ')}).`);

    const entries = [
        { name: artifacts.manifestFileName, content: JSON.stringify(artifacts.manifest, null, 2) },
        { name: artifacts.continuousFileName, content: artifacts.continuousCsv },
        { name: artifacts.representationFileName, content: artifacts.representationCsv },
        { name: artifacts.strategyEventsFileName, content: artifacts.strategyEventsCsv }
    ];
    const fixedDate = new Date(artifacts.manifest.buildTimestamp);
    const zip = new JSZip();
    for (const entry of entries) zip.file(entry.name, entry.content, { date: fixedDate });
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    const reopened = await JSZip.loadAsync(bytes);
    for (const entry of entries) {
        if ((await reopened.file(entry.name)?.async('string')) !== entry.content) {
            throw new Error(`V4 Archive Verification Error: byte mismatch on '${entry.name}'.`);
        }
    }
    return bytes;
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

