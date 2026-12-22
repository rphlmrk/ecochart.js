import { INDICATOR_CATALOG } from '../indicators/IndicatorCatalog';
import { BackgroundDataMiner } from '../data/BackgroundDataMiner';
import { TimeframeResampler } from '../data/TimeframeResampler';

export interface AiExportModalContext {
    getActiveChart: () => any | null;
    getCharts: () => any[];
    runAllVerificationSuites: () => Promise<boolean>;
}

export interface AiExportModalController {
    openModal: (fromTopbar?: boolean) => void;
    triggerStartExport: () => Promise<void>;
    triggerAudit: () => Promise<void>;
}

const auditBoundButtons = new WeakSet<HTMLElement>();
let cachedController: AiExportModalController | null = null;

export function initAiExportModal(ctx: AiExportModalContext): AiExportModalController {
    if (cachedController) return cachedController;

    let activeExportAbortController: AbortController | null = null;
    let isMiningActive = false;

    const btnTopbarAiExport = document.getElementById('btn-topbar-ai-export');
    const modalAiExport = document.getElementById('ai-export-modal') as HTMLDialogElement | null;
    const btnAiExportClose = document.getElementById('btn-ai-export-close');
    const btnAiExportCancel = document.getElementById('btn-ai-export-cancel');
    const loadingOverlay = document.getElementById('ai-export-loading-overlay') as HTMLElement | null;
    const aiSubtitle = document.getElementById('ai-export-subtitle');

    const customDateBox = document.getElementById('ai-custom-date-container');
    const customStartDate = document.getElementById('ai-custom-start-date') as HTMLInputElement | null;
    const customEndDate = document.getElementById('ai-custom-end-date') as HTMLInputElement | null;
    const exportModeSelect = document.getElementById('select-ai-export-mode') as HTMLSelectElement | null;
    const dynamicTeacherSelect = document.getElementById('select-ai-dynamic-teacher') as HTMLSelectElement | null;
    const dynamicTeacherContainer = document.getElementById('ai-dynamic-teacher-container');
    const splitSettings = document.getElementById('ai-split-settings');
    const mtfSettings = document.getElementById('ai-export-mtf-row');
    const v51PackageSection = document.getElementById('ai-v51-package-section');
    const splitStrategySelect = document.getElementById('select-ai-split-strategy') as HTMLSelectElement | null;
    const splitDateInput = document.getElementById('ai-split-date') as HTMLInputElement | null;
    const autoSplitNote = document.getElementById('ai-split-auto-note');
    const exportStartLabel = document.getElementById('btn-ai-export-start');
    const btnAiExportAbort = document.getElementById('btn-ai-export-abort');
    const btnAiExportAudit = document.getElementById('btn-ai-export-audit');
    const progressFill = document.getElementById('ai-export-progress-fill');
    const progressPct = document.getElementById('ai-export-progress-pct');
    const progressCount = document.getElementById('ai-export-progress-count');
    const progressEta = document.getElementById('ai-export-progress-eta');
    const loadingTitle = document.getElementById('ai-export-loading-title');
    const loadingDetail = document.getElementById('ai-export-loading-detail');

    btnAiExportClose?.addEventListener('click', () => modalAiExport?.close());
    btnAiExportCancel?.addEventListener('click', () => modalAiExport?.close());

    const dynamicTeacherEntries = INDICATOR_CATALOG.filter(entry => entry.showInPicker && entry.isCausalTeacher === true);
    if (dynamicTeacherSelect) {
        dynamicTeacherSelect.replaceChildren();
        for (const entry of dynamicTeacherEntries) {
            const option = document.createElement('option');
            option.value = entry.type;
            option.textContent = entry.name;
            dynamicTeacherSelect.appendChild(option);
        }
    }

    const updateExportModeControls = () => {
        const mode = exportModeSelect?.value ?? 'split';
        const splitMode = mode === 'split';
        const dynamicMode = mode === 'teacher';
        const manualSplit = (splitStrategySelect?.value ?? 'auto') === 'manual';
        if (splitSettings) splitSettings.style.display = splitMode ? 'grid' : 'none';
        if (dynamicTeacherContainer) dynamicTeacherContainer.style.display = dynamicMode ? 'block' : 'none';
        if (mtfSettings) mtfSettings.style.display = dynamicMode ? 'none' : 'flex';
        if (v51PackageSection) v51PackageSection.style.display = dynamicMode ? 'none' : 'block';
        if (splitDateInput) splitDateInput.style.display = splitMode && manualSplit ? 'block' : 'none';
        if (autoSplitNote) autoSplitNote.style.display = splitMode && !manualSplit ? 'block' : 'none';
        if (exportStartLabel) {
            exportStartLabel.textContent = dynamicMode
                ? 'Export Dynamic Teacher'
                : splitMode ? 'Export Discovery + Holdout' : 'Export Single V5.1 Folder';
        }
    };
    exportModeSelect?.addEventListener('change', updateExportModeControls);
    splitStrategySelect?.addEventListener('change', updateExportModeControls);
    updateExportModeControls();

    // Initialize default dates (today & 30 days prior)
    const nowIso = new Date().toISOString().split('T')[0];
    const monthAgoIso = new Date(Date.now() - 30 * 86_400_000).toISOString().split('T')[0];
    if (customEndDate && !customEndDate.value) customEndDate.value = nowIso;
    if (customStartDate && !customStartDate.value) customStartDate.value = monthAgoIso;

    // UI: Handle Range Tabs with Custom Date Toggle
    document.querySelectorAll('.ai-range-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            document.querySelectorAll('.ai-range-btn').forEach(b => {
                (b as HTMLElement).style.background = 'transparent';
                (b as HTMLElement).style.color = '#787B86';
                b.classList.remove('active');
            });
            const target = e.currentTarget as HTMLElement;
            target.classList.add('active');
            target.style.background = 'var(--chart-bg, #131722)';
            target.style.color = '#EF5350';

            const isCustom = target.dataset.val === 'custom';
            if (customDateBox) customDateBox.style.display = isCustom ? 'grid' : 'none';
        });
    });

    const resetTopbarButton = () => {
        isMiningActive = false;
        if (btnTopbarAiExport) {
            btnTopbarAiExport.innerHTML = `<span>🧠</span><span class="desktop-only">AI Export</span>`;
            btnTopbarAiExport.title = 'Export ML-R1 Dataset Package (.zip)';
            btnTopbarAiExport.style.borderColor = 'var(--chart-accent, #2962FF)';
            btnTopbarAiExport.style.color = 'var(--chart-accent, #2962FF)';
        }
    };

    const setTopbarMiningState = (pct: number) => {
        isMiningActive = true;
        if (btnTopbarAiExport) {
            btnTopbarAiExport.innerHTML = `
              <span style="display:inline-block;width:12px;height:12px;border:2px solid rgba(239,83,80,0.3);border-top-color:#EF5350;border-radius:50%;animation:spin 0.8s linear infinite;"></span>
              <span style="font-size:11px;font-family:monospace;font-weight:800;color:#EF5350;margin-left:2px;">${pct}%</span>
            `;
            btnTopbarAiExport.title = `Mining Binance data in background (${pct}%)... Click to view details / cancel`;
            btnTopbarAiExport.style.borderColor = '#EF5350';
            btnTopbarAiExport.style.color = '#EF5350';
        }
    };

    btnAiExportAbort?.addEventListener('click', () => {
        BackgroundDataMiner.abort();
        activeExportAbortController?.abort();
        resetTopbarButton();
        if (loadingOverlay) loadingOverlay.style.display = 'none';
    });

    const openModal = (fromTopbar = false) => {
        const activeChart = ctx.getActiveChart();
        if (aiSubtitle && activeChart) {
            aiSubtitle.textContent = `${activeChart.currentSymbol} • ${activeChart.currentInterval} • Ground truth signal outcomes & range detection`;
        }
        if (modalAiExport && !modalAiExport.open) {
            modalAiExport.showModal();
        }
        if (fromTopbar && isMiningActive && modalAiExport && loadingOverlay) {
            loadingOverlay.style.display = 'flex';
        }
    };

    const triggerAudit = async () => {
        if (loadingOverlay) loadingOverlay.style.display = 'flex';
        if (loadingTitle) loadingTitle.textContent = 'Running V5.1 Verification...';
        if (loadingDetail) loadingDetail.textContent = 'Executing shared feature, MTF, teacher, chart, and V5.1 export suites.';
        try {
            const suitesPassed = await ctx.runAllVerificationSuites();
            if (!suitesPassed) {
                throw new Error('One or more V5.1 verification suites failed.');
            }
            if (loadingDetail) loadingDetail.textContent = 'V5.1 verification passed.';
            console.info('V5.1 verification: all suites passed.');
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error('[AI Export] Test suite execution error:', error);
            if (loadingDetail) loadingDetail.textContent = `Verification failed: ${message}`;
            alert(`V5.1 verification failed: ${message}`);
        } finally {
            setTimeout(() => {
                if (loadingOverlay) loadingOverlay.style.display = 'none';
            }, 1400);
        }
    };

    if (btnAiExportAudit && !auditBoundButtons.has(btnAiExportAudit)) {
        auditBoundButtons.add(btnAiExportAudit);
    }

    const triggerStartExport = async () => {
        const chart = ctx.getActiveChart() || ctx.getCharts()[0];
        if (!chart) return;
        const exportSymbol = chart.currentSymbol;
        const exportInterval = chart.currentInterval;

        const activeRange = document.querySelector('.ai-range-btn.active') as HTMLElement | null;
        const rangeKey = activeRange?.dataset.val || '1m';

        let durationMs = BackgroundDataMiner.rangeToMs(rangeKey);
        const intervalMs = TimeframeResampler.parseMs(exportInterval);
        let customStartMs: number | undefined;
        let customEndMs: number | undefined;

        if (rangeKey === 'custom') {
            if (!customStartDate?.value || !customEndDate?.value) {
                alert('Please select both a Start Date and an End Date.');
                return;
            }
            customStartMs = new Date(`${customStartDate.value}T00:00:00Z`).getTime();
            const exclusiveEndMs = new Date(`${customEndDate.value}T00:00:00Z`).getTime() + 86_400_000;

            if (isNaN(customStartMs) || isNaN(exclusiveEndMs) || customStartMs >= exclusiveEndMs) {
                alert('Invalid custom date range. The start date must precede the end date.');
                return;
            }
            durationMs = exclusiveEndMs - customStartMs;
            customEndMs = exclusiveEndMs - intervalMs;
        }
        if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
            alert(`Unsupported chart interval for export: ${exportInterval}`);
            return;
        }
        const selectedExportMode = exportModeSelect?.value ?? 'split';
        const exportMode = selectedExportMode === 'single' || selectedExportMode === 'teacher'
            ? selectedExportMode
            : 'split';
        if (exportMode !== 'teacher' && exportInterval !== '1m') {
            alert('V5.1 Dataset export requires a 1m base chart.');
            return;
        }
        const splitStrategy = splitStrategySelect?.value ?? 'auto';
        if (exportMode === 'split' && splitStrategy === 'manual' && !splitDateInput?.value) {
            alert('Select a Split Date (UTC) or choose Auto-Split.');
            return;
        }
        const include3m5mMtf =
            (document.getElementById('check-ai-3m5m-mtf') as HTMLInputElement | null)?.checked ?? true;
        const requireContiguous =
            (document.getElementById('check-ai-strict-contiguous') as HTMLInputElement | null)?.checked ?? false;
        const expectedCandleCount = Math.max(1, Math.ceil(durationMs / intervalMs));
        const expectedEndOpenTimestamp = Math.floor(Date.now() / intervalMs) * intervalMs - intervalMs;
        const expectedStartOpenTimestamp =
            expectedEndOpenTimestamp - (expectedCandleCount - 1) * intervalMs;
        const fetchStartTimestamp = customStartMs ?? expectedStartOpenTimestamp;
        const fetchEndTimestamp = customEndMs ?? expectedEndOpenTimestamp;

        const { StreamingDatasetExporter } = await import('../data/StreamingDatasetExporter');
        let selectedDirHandle: any = null;
        try {
            selectedDirHandle = await StreamingDatasetExporter.promptDirectoryHandle();
        } catch (pickerErr: any) {
            if (pickerErr?.name === 'AbortError') return;
            console.warn('Directory picker unavailable, falling back to OPFS:', pickerErr);
        }

        const exportAbortController = new AbortController();
        activeExportAbortController = exportAbortController;

        modalAiExport?.close();
        setTopbarMiningState(0);

        if (loadingOverlay) loadingOverlay.style.display = 'flex';
        if (loadingTitle) loadingTitle.textContent = `Mining Binance History (${rangeKey.toUpperCase()})...`;
        if (progressFill) progressFill.style.width = '0%';
        if (progressPct) progressPct.textContent = '0%';
        if (progressCount) progressCount.textContent = 'Batch 0 / 0';
        if (progressEta) progressEta.textContent = 'ETA: --s';

        try {
            let rawCandleBuffer: Float64Array | null = await BackgroundDataMiner.mineHistoricalCandles(
                exportSymbol,
                exportInterval,
                durationMs,
                (p) => {
                    setTopbarMiningState(p.percent);
                    if (progressFill) progressFill.style.width = `${p.percent}%`;
                    if (progressPct) progressPct.textContent = `${p.percent}%`;
                    if (progressCount) progressCount.textContent = `Batch ${p.currentBatch} / ${p.totalBatches}`;
                    if (progressEta) progressEta.textContent = `ETA: ${p.etaSeconds}s`;
                    if (loadingDetail) loadingDetail.textContent = `${p.candlesFetched.toLocaleString()} candles fetched (${p.statusText})`;
                },
                fetchStartTimestamp,
                fetchEndTimestamp
            );

            if (rawCandleBuffer.length === 0) {
                alert('No candle history found on Binance for this range.');
                if (loadingOverlay) loadingOverlay.style.display = 'none';
                return;
            }

            const { AIExporter } = await import('../data/AIExporter');
            if (customStartMs !== undefined && customEndMs !== undefined) {
                AIExporter.assertCandleBufferWithinBounds(rawCandleBuffer, {
                    startTimestamp: customStartMs,
                    endTimestamp: customEndMs
                });
            } else {
                if (requireContiguous) {
                    AIExporter.assertCandleBufferMatchesExactRange(
                        rawCandleBuffer,
                        intervalMs,
                        expectedStartOpenTimestamp,
                        expectedEndOpenTimestamp,
                        expectedCandleCount
                    );
                } else {
                    AIExporter.assertCandleBufferWithinBounds(rawCandleBuffer, {
                        startTimestamp: expectedStartOpenTimestamp,
                        endTimestamp: expectedEndOpenTimestamp
                    });
                }
            }
            const sourceBounds = customStartMs !== undefined && customEndMs !== undefined
                ? { startTimestamp: customStartMs, endTimestamp: customEndMs }
                : undefined;
            if (!selectedDirHandle && !StreamingDatasetExporter.isOpfsSupported()) {
                rawCandleBuffer = null;
                throw new Error('Export needs a folder picker or OPFS support in this browser.');
            }
            const onExportProgress = (pct: number, detail: string) => {
                if (progressFill) progressFill.style.width = `${pct}%`;
                if (progressPct) progressPct.textContent = `${pct}%`;
                if (loadingDetail) loadingDetail.textContent = detail;
            };

            if (exportMode === 'teacher') {
                const teacherType = dynamicTeacherSelect?.value;
                if (!teacherType || !dynamicTeacherEntries.some(entry => entry.type === teacherType)) {
                    throw new Error('Choose a catalog CausalTeacherIndicator to export.');
                }
                if (loadingTitle) loadingTitle.textContent = 'Streaming Dynamic Teacher Export';
                const { exportDynamicTeacherBrowserToFolderOrOpfs } = await import('../data/DynamicTeacherExporter');
                const dynamicResult = await exportDynamicTeacherBrowserToFolderOrOpfs({
                    indicator: teacherType,
                    rawCandleBuffer,
                    symbol: exportSymbol,
                    timeframe: exportInterval,
                    intervalMs,
                    rootDirHandle: selectedDirHandle,
                    signal: exportAbortController.signal,
                    onProgress: (processed, total) => onExportProgress(
                        Math.floor(processed / total * 100),
                        `Exported ${processed.toLocaleString()} / ${total.toLocaleString()} teacher observations`
                    )
                });
                if (loadingDetail) {
                    loadingDetail.textContent = `Exported ${dynamicResult.manifest.candleCount.toLocaleString()} observations and ${dynamicResult.manifest.eventCount.toLocaleString()} events to '${dynamicResult.folderName}'.`;
                }
                console.info('Dynamic teacher export complete:', dynamicResult);
            } else if (exportMode === 'split') {
                const candleCount = rawCandleBuffer.length / 6;
                if (candleCount < 2) throw new Error('Split export requires at least two candles.');
                const firstTimestamp = rawCandleBuffer[0];
                const lastTimestamp = rawCandleBuffer[(candleCount - 1) * 6];
                let splitIndex: number;
                if (splitStrategy === 'manual') {
                    const splitEnd = Date.parse(`${splitDateInput!.value}T23:59:59.999Z`);
                    if (!Number.isSafeInteger(splitEnd)) throw new Error('Invalid Split Date (UTC).');
                    let low = 0;
                    let high = candleCount;
                    while (low < high) {
                        const mid = Math.floor((low + high) / 2);
                        if (rawCandleBuffer[mid * 6] <= splitEnd) low = mid + 1;
                        else high = mid;
                    }
                    splitIndex = low - 1;
                } else if (lastTimestamp - firstTimestamp > 45 * 86_400_000) {
                    const holdoutStartTarget = lastTimestamp - 30 * 86_400_000;
                    let low = 0;
                    let high = candleCount;
                    while (low < high) {
                        const mid = Math.floor((low + high) / 2);
                        if (rawCandleBuffer[mid * 6] <= holdoutStartTarget) low = mid + 1;
                        else high = mid;
                    }
                    splitIndex = low - 1;
                } else {
                    splitIndex = Math.floor(candleCount * 0.75) - 1;
                }
                if (splitIndex < 0 || splitIndex >= candleCount - 1) {
                    throw new Error('Split Date must leave at least one candle in Discovery and Holdout.');
                }
                const splitTimestampInclusive = rawCandleBuffer[splitIndex * 6];
                if (loadingTitle) loadingTitle.textContent = 'Streaming V5.1 Discovery + Holdout';
                const { exportV51SplitToFolderOrOpfs } = await import('../data/V51SplitBrowserExporter');
                const splitResult = await exportV51SplitToFolderOrOpfs({
                    rawCandleBuffer,
                    symbol: exportSymbol,
                    interval: exportInterval,
                    intervalMs,
                    splitTimestampInclusive,
                    include3m5mMtf,
                    requireContiguous,
                    requirePositiveWarmup: true,
                    rootDirHandle: selectedDirHandle,
                    sourceTimestampBounds: sourceBounds,
                    signal: exportAbortController.signal,
                    buildTimestamp: Date.now(),
                    onProgress: onExportProgress
                });
                if (loadingDetail) {
                    loadingDetail.textContent = splitResult.destinationType === 'opfs'
                        ? `Folder picker unavailable; Discovery__* & Holdout__* downloaded to browser Downloads (use Chrome/Edge folder picker for sub-folders). Holdout warm-up: ${splitResult.result.warmupCandleCount} candles (${splitResult.result.warmupContract}).`
                        : `Exported '${splitResult.discoveryFolderName}' & '${splitResult.holdoutFolderName}'. Holdout warm-up: ${splitResult.result.warmupCandleCount} candles (${splitResult.result.warmupContract}).`;
                }
                console.info('V5.1 split export complete:', splitResult);
            } else {
                if (loadingTitle) loadingTitle.textContent = 'Streaming V5.1 Single Folder';
                const { exportV51BrowserToFolderOrOpfs } = await import('../data/StreamingDatasetExporter');
                const streamResult = await exportV51BrowserToFolderOrOpfs({
                    rawCandleBuffer,
                    symbol: exportSymbol,
                    interval: exportInterval,
                    intervalMs,
                    include3m5mMtf,
                    timeframes: ['1m', '3m', '5m'] as const,
                    requireContiguous,
                    rootDirHandle: selectedDirHandle,
                    sourceTimestampBounds: sourceBounds,
                    signal: exportAbortController.signal,
                    onProgress: onExportProgress
                });
                if (loadingDetail) {
                    loadingDetail.textContent = `V5.1 exported ${streamResult.telemetry.totalEvents} candidates in ${streamResult.telemetry.durationMs}ms.`;
                }
                console.info('V5.1 single-folder export complete:', streamResult);
            }
            rawCandleBuffer = null;
            resetTopbarButton();
            setTimeout(() => {
                if (loadingOverlay) loadingOverlay.style.display = 'none';
                modalAiExport?.close();
            }, 1600);
        } catch (err: any) {
            console.error('Mining error:', err);
            resetTopbarButton();
            if (err.message !== 'Mining cancelled by user.') {
                alert(`Mining stopped: ${err.message}`);
            }
            if (loadingOverlay) loadingOverlay.style.display = 'none';
        } finally {
            if (activeExportAbortController === exportAbortController) {
                activeExportAbortController = null;
            }
        }
    };

    cachedController = { openModal, triggerStartExport, triggerAudit };
    return cachedController;
}
