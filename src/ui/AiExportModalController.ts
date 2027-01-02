import { INDICATOR_CATALOG, type IndicatorCatalogEntry } from '../indicators/IndicatorCatalog';
import type { CompanionTeacherSelection, CompanionWarmupMode } from '../data/CatalogTeacherStreamRunner';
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
    const dynamicTeacherSelectRow = document.getElementById('ai-dynamic-teacher-select-row');
    const teacherSplitCheck = document.getElementById('check-ai-teacher-split') as HTMLInputElement | null;
    const splitSettings = document.getElementById('ai-split-settings');
    const mtfSettings = document.getElementById('ai-export-mtf-row');
    const companionSection = document.getElementById('ai-companion-teachers-section');
    const companionList = document.getElementById('ai-companion-teachers-list');
    const companionTitle = document.getElementById('ai-companion-teachers-title');
    const btnCompanionAll = document.getElementById('btn-ai-companion-all');
    const btnCompanionNone = document.getElementById('btn-ai-companion-none');
    const syncChartParamsCheck = document.getElementById('check-ai-sync-chart-params') as HTMLInputElement | null;
    const companionWarmupSelect = document.getElementById('select-ai-companion-warmup') as HTMLSelectElement | null;
    const companionWarmupRow = document.getElementById('ai-companion-warmup-row');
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

    const technicalTeacherEntries = INDICATOR_CATALOG.filter(
        entry => entry.showInPicker && entry.category === 'TECHNICAL' && entry.isCausalTeacher === true && entry.exportSource !== 'NONE'
    );
    const userTeacherEntries = INDICATOR_CATALOG.filter(
        entry => entry.showInPicker && entry.category === 'USER_TEACHER' && entry.isCausalTeacher === true && entry.exportSource !== 'NONE'
    );
    const dynamicTeacherEntries = [...technicalTeacherEntries, ...userTeacherEntries];
    if (dynamicTeacherSelect) {
        dynamicTeacherSelect.replaceChildren();
        for (const entry of dynamicTeacherEntries) {
            const option = document.createElement('option');
            option.value = entry.type;
            option.textContent = `${entry.name} [${entry.category === 'TECHNICAL' ? 'Technical' : 'User'}]`;
            dynamicTeacherSelect.appendChild(option);
        }
    }

    const findMatchingActiveIndicator = (entry: IndicatorCatalogEntry): any | null => {
        const activeIndicators: unknown = ctx.getActiveChart()?.indicatorManager?.activeIndicators;
        if (!Array.isArray(activeIndicators)) return null;
        let firstMatch: any | null = null;
        for (const ind of activeIndicators) {
            if (!ind || typeof ind !== 'object') continue;
            if (!entry.matches(ind as any)) continue;
            if ((ind as any).visible !== false) return ind;
            if (!firstMatch) firstMatch = ind;
        }
        return firstMatch;
    };

    const serializeIndicatorParams = (indicator: any): Readonly<Record<string, unknown>> | undefined => {
        if (!indicator || !Array.isArray(indicator.params)) return undefined;
        const out: Record<string, unknown> = {};
        for (const p of indicator.params) {
            if (!p || typeof p.id !== 'string') continue;
            const val = p.value;
            if (val === null || typeof val === 'string' || typeof val === 'boolean') {
                out[p.id] = val;
            } else if (typeof val === 'number' && Number.isFinite(val)) {
                out[p.id] = val;
            }
        }
        return Object.keys(out).length > 0 ? out : undefined;
    };

    const companionCheckboxes = new Map<string, HTMLInputElement>();
    const companionSyncBadges = new Map<string, HTMLSpanElement>();
    let includeTechnicalRow: HTMLLabelElement | null = null;
    let includeTechnicalCheck: HTMLInputElement | null = null;
    let technicalSectionEl: HTMLDivElement | null = null;

    const createTeacherCheckboxCard = (entry: IndicatorCatalogEntry): HTMLLabelElement => {
        const label = document.createElement('label');
        label.style.display = 'flex';
        label.style.alignItems = 'flex-start';
        label.style.gap = '6px';
        label.style.padding = '5px 7px';
        label.style.borderRadius = '4px';
        label.style.border = '1px solid var(--chart-grid, #363A45)';
        label.style.background = 'rgba(19, 23, 34, 0.55)';
        label.style.cursor = 'pointer';
        label.style.fontSize = '11px';
        label.style.color = 'var(--chart-text, #D1D4DC)';

        const input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'ai-companion-teacher-check';
        input.dataset.teacherType = entry.type;
        input.dataset.category = entry.category;
        input.value = entry.type;
        input.style.cursor = 'pointer';
        input.style.marginTop = '2px';
        input.style.accentColor = 'var(--chart-accent, #2962FF)';
        companionCheckboxes.set(entry.type, input);

        const textWrap = document.createElement('span');
        textWrap.style.display = 'flex';
        textWrap.style.flexDirection = 'column';
        textWrap.style.minWidth = '0';
        textWrap.style.lineHeight = '1.25';

        const nameSpan = document.createElement('span');
        nameSpan.textContent = entry.name;
        nameSpan.style.fontWeight = '600';
        nameSpan.style.whiteSpace = 'nowrap';
        nameSpan.style.overflow = 'hidden';
        nameSpan.style.textOverflow = 'ellipsis';

        const metaRow = document.createElement('span');
        metaRow.style.display = 'flex';
        metaRow.style.alignItems = 'center';
        metaRow.style.gap = '4px';

        const typeSpan = document.createElement('span');
        typeSpan.textContent = entry.type;
        typeSpan.style.fontSize = '9px';
        typeSpan.style.fontFamily = 'monospace';
        typeSpan.style.color = '#787B86';

        const syncBadge = document.createElement('span');
        syncBadge.textContent = 'chart';
        syncBadge.style.display = 'none';
        syncBadge.style.fontSize = '8px';
        syncBadge.style.fontWeight = '700';
        syncBadge.style.textTransform = 'uppercase';
        syncBadge.style.padding = '0 4px';
        syncBadge.style.borderRadius = '3px';
        syncBadge.style.color = '#64B5F6';
        syncBadge.style.background = 'rgba(41, 98, 255, 0.22)';
        companionSyncBadges.set(entry.type, syncBadge);

        metaRow.appendChild(typeSpan);
        metaRow.appendChild(syncBadge);
        textWrap.appendChild(nameSpan);
        textWrap.appendChild(metaRow);
        label.appendChild(input);
        label.appendChild(textWrap);
        return label;
    };

    if (companionList) {
        companionList.replaceChildren();

        // Subsection 1: Technical Indicators (ML1_CONFIG_D toggle + Technical Causal Teachers)
        technicalSectionEl = document.createElement('div');
        technicalSectionEl.id = 'ai-tech-indicators-section';
        technicalSectionEl.style.display = 'flex';
        technicalSectionEl.style.flexDirection = 'column';
        technicalSectionEl.style.gap = '5px';

        const techHeader = document.createElement('div');
        techHeader.textContent = 'Technical Indicators';
        techHeader.style.fontSize = '9px';
        techHeader.style.fontWeight = '700';
        techHeader.style.color = '#8A93A5';
        techHeader.style.textTransform = 'uppercase';
        techHeader.style.letterSpacing = '0.4px';
        technicalSectionEl.appendChild(techHeader);

        includeTechnicalRow = document.createElement('label');
        includeTechnicalRow.id = 'ai-include-technical-ml1-row';
        includeTechnicalRow.style.display = 'none';
        includeTechnicalRow.style.alignItems = 'flex-start';
        includeTechnicalRow.style.gap = '6px';
        includeTechnicalRow.style.padding = '6px 8px';
        includeTechnicalRow.style.borderRadius = '4px';
        includeTechnicalRow.style.border = '1px solid rgba(41, 98, 255, 0.45)';
        includeTechnicalRow.style.background = 'rgba(41, 98, 255, 0.12)';
        includeTechnicalRow.style.cursor = 'pointer';
        includeTechnicalRow.style.fontSize = '11px';
        includeTechnicalRow.style.color = 'var(--chart-text, #D1D4DC)';

        includeTechnicalCheck = document.createElement('input');
        includeTechnicalCheck.type = 'checkbox';
        includeTechnicalCheck.id = 'check-ai-include-technical-ml1';
        includeTechnicalCheck.checked = false;
        includeTechnicalCheck.style.cursor = 'pointer';
        includeTechnicalCheck.style.marginTop = '2px';
        includeTechnicalCheck.style.accentColor = 'var(--chart-accent, #2962FF)';

        const techCheckText = document.createElement('span');
        techCheckText.style.display = 'flex';
        techCheckText.style.flexDirection = 'column';
        techCheckText.style.lineHeight = '1.25';

        const techTitle = document.createElement('span');
        techTitle.textContent = 'Include 150 ML1_CONFIG_D Technical Indicators';
        techTitle.style.fontWeight = '600';

        const techMeta = document.createElement('span');
        techMeta.textContent = 'TECH_ML1_CONFIG_D_Observations.csv (1m only, 6 OHLCV + 150 features + 150 valid masks)';
        techMeta.style.fontSize = '9px';
        techMeta.style.color = '#9AA3B5';

        techCheckText.appendChild(techTitle);
        techCheckText.appendChild(techMeta);
        includeTechnicalRow.appendChild(includeTechnicalCheck);
        includeTechnicalRow.appendChild(techCheckText);
        technicalSectionEl.appendChild(includeTechnicalRow);

        const techGrid = document.createElement('div');
        techGrid.style.display = 'grid';
        techGrid.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
        techGrid.style.gap = '6px';
        for (const entry of technicalTeacherEntries) {
            techGrid.appendChild(createTeacherCheckboxCard(entry));
        }
        if (technicalTeacherEntries.length > 0) {
            technicalSectionEl.appendChild(techGrid);
        }
        companionList.appendChild(technicalSectionEl);

        // Subsection 2: User / Strategy Teachers
        const userSectionEl = document.createElement('div');
        userSectionEl.id = 'ai-user-teachers-section';
        userSectionEl.style.display = 'flex';
        userSectionEl.style.flexDirection = 'column';
        userSectionEl.style.gap = '5px';

        const userHeader = document.createElement('div');
        userHeader.textContent = 'User / Strategy Teachers';
        userHeader.style.fontSize = '9px';
        userHeader.style.fontWeight = '700';
        userHeader.style.color = '#8A93A5';
        userHeader.style.textTransform = 'uppercase';
        userHeader.style.letterSpacing = '0.4px';
        userSectionEl.appendChild(userHeader);

        const userGrid = document.createElement('div');
        userGrid.style.display = 'grid';
        userGrid.style.gridTemplateColumns = 'repeat(2, minmax(0, 1fr))';
        userGrid.style.gap = '6px';
        for (const entry of userTeacherEntries) {
            userGrid.appendChild(createTeacherCheckboxCard(entry));
        }
        userSectionEl.appendChild(userGrid);
        companionList.appendChild(userSectionEl);
    }

    const refreshCompanionSyncBadges = () => {
        const shouldSync = syncChartParamsCheck?.checked ?? true;
        for (const entry of dynamicTeacherEntries) {
            const badge = companionSyncBadges.get(entry.type);
            if (!badge) continue;
            badge.style.display = shouldSync && findMatchingActiveIndicator(entry) ? 'inline-block' : 'none';
        }
    };

    const getSelectedCompanionTeachers = (): CompanionTeacherSelection[] => {
        const shouldSync = syncChartParamsCheck?.checked ?? true;
        const selected: CompanionTeacherSelection[] = [];
        for (const entry of dynamicTeacherEntries) {
            const checkbox = companionCheckboxes.get(entry.type);
            if (!checkbox?.checked) continue;
            const matched = shouldSync ? findMatchingActiveIndicator(entry) : null;
            const params = matched ? serializeIndicatorParams(matched) : undefined;
            selected.push(params ? { type: entry.type, params } : { type: entry.type });
        }
        return selected;
    };

    const getSingleTeacherFallback = (): CompanionTeacherSelection | undefined => {
        const type = dynamicTeacherSelect?.value;
        const entry = dynamicTeacherEntries.find(candidate => candidate.type === type);
        if (!entry) return undefined;
        const shouldSync = syncChartParamsCheck?.checked ?? true;
        const matched = shouldSync ? findMatchingActiveIndicator(entry) : null;
        const params = matched ? serializeIndicatorParams(matched) : undefined;
        return params ? { type: entry.type, params } : { type: entry.type };
    };

    const getSelectedCompanionWarmupMode = (): CompanionWarmupMode => {
        return companionWarmupSelect?.value === 'COLD_TEACHER_ISOLATED'
            ? 'COLD_TEACHER_ISOLATED'
            : 'WARMED_SUPPRESSED';
    };

    btnCompanionAll?.addEventListener('click', () => {
        for (const cb of companionCheckboxes.values()) cb.checked = true;
        if ((exportModeSelect?.value ?? 'split') === 'teacher' && includeTechnicalCheck) {
            includeTechnicalCheck.checked = true;
        }
        updateExportModeControls();
    });
    btnCompanionNone?.addEventListener('click', () => {
        for (const cb of companionCheckboxes.values()) cb.checked = false;
        if (includeTechnicalCheck) includeTechnicalCheck.checked = false;
        updateExportModeControls();
    });
    syncChartParamsCheck?.addEventListener('change', refreshCompanionSyncBadges);

    const updateExportModeControls = () => {
        const mode = exportModeSelect?.value ?? 'split';
        const splitMode = mode === 'split';
        const dynamicMode = mode === 'teacher';
        const teacherSplitMode = dynamicMode && (teacherSplitCheck?.checked ?? false);
        const splitControlsVisible = splitMode || teacherSplitMode;
        const hasCompanionSelection = Array.from(companionCheckboxes.values()).some(cb => cb.checked);
        const hasTechnicalSelection = dynamicMode && (includeTechnicalCheck?.checked ?? false);
        const hasAnyTeacherModeSelection = hasCompanionSelection || hasTechnicalSelection;
        const manualSplit = (splitStrategySelect?.value ?? 'auto') === 'manual';
        if (splitSettings) splitSettings.style.display = splitControlsVisible ? 'grid' : 'none';
        if (dynamicTeacherContainer) dynamicTeacherContainer.style.display = dynamicMode ? 'block' : 'none';
        if (dynamicTeacherSelectRow) dynamicTeacherSelectRow.style.display = dynamicMode && !hasAnyTeacherModeSelection ? 'block' : 'none';
        if (includeTechnicalRow) includeTechnicalRow.style.display = dynamicMode ? 'flex' : 'none';
        if (technicalSectionEl) {
            technicalSectionEl.style.display = (dynamicMode || technicalTeacherEntries.length > 0) ? 'flex' : 'none';
        }
        if (mtfSettings) mtfSettings.style.display = dynamicMode ? 'none' : 'flex';
        if (companionSection) companionSection.style.display = 'flex';
        if (companionTitle) companionTitle.textContent = dynamicMode ? 'Catalog Indicators & Teachers' : 'Companion Catalog Teachers';
        if (companionWarmupRow) {
            companionWarmupRow.style.opacity = splitControlsVisible ? '1' : '0.5';
        }
        if (companionWarmupSelect) {
            companionWarmupSelect.disabled = !splitControlsVisible;
        }
        if (v51PackageSection) v51PackageSection.style.display = dynamicMode ? 'none' : 'block';
        if (splitDateInput) splitDateInput.style.display = splitControlsVisible && manualSplit ? 'block' : 'none';
        if (autoSplitNote) autoSplitNote.style.display = splitControlsVisible && !manualSplit ? 'block' : 'none';
        if (exportStartLabel) {
            exportStartLabel.textContent = dynamicMode
                ? teacherSplitMode ? 'Export Teacher Discovery + Holdout' : 'Export Catalog Teachers'
                : splitMode ? 'Export Discovery + Holdout' : 'Export Single V5.1 Folder';
        }
    };
    for (const checkbox of companionCheckboxes.values()) {
        checkbox.addEventListener('change', updateExportModeControls);
    }
    includeTechnicalCheck?.addEventListener('change', updateExportModeControls);
    exportModeSelect?.addEventListener('change', updateExportModeControls);
    splitStrategySelect?.addEventListener('change', updateExportModeControls);
    teacherSplitCheck?.addEventListener('change', updateExportModeControls);
    updateExportModeControls();
    refreshCompanionSyncBadges();

    const resolveSplitIndex = (buffer: Float64Array, splitStrategy: string): number => {
        const candleCount = buffer.length / 6;
        const firstTimestamp = buffer[0];
        const lastTimestamp = buffer[(candleCount - 1) * 6];
        if (splitStrategy === 'manual') {
            const splitEnd = Date.parse(`${splitDateInput?.value ?? ''}T23:59:59.999Z`);
            if (!Number.isSafeInteger(splitEnd)) throw new Error('Invalid Split Date (UTC).');
            let low = 0;
            let high = candleCount;
            while (low < high) {
                const mid = Math.floor((low + high) / 2);
                if (buffer[mid * 6] <= splitEnd) low = mid + 1;
                else high = mid;
            }
            return low - 1;
        }
        if (lastTimestamp - firstTimestamp > 45 * 86_400_000) {
            const holdoutStartTarget = lastTimestamp - 30 * 86_400_000;
            let low = 0;
            let high = candleCount;
            while (low < high) {
                const mid = Math.floor((low + high) / 2);
                if (buffer[mid * 6] <= holdoutStartTarget) low = mid + 1;
                else high = mid;
            }
            return low - 1;
        }
        return Math.floor(candleCount * 0.75) - 1;
    };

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
        refreshCompanionSyncBadges();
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
        const teacherSplitEnabled = exportMode === 'teacher' && (teacherSplitCheck?.checked ?? false);
        const splitEnabled = exportMode === 'split' || teacherSplitEnabled;
        if (splitEnabled && splitStrategy === 'manual' && !splitDateInput?.value) {
            alert('Select a Split Date (UTC) or choose Auto-Split.');
            return;
        }
        const include3m5mMtf =
            (document.getElementById('check-ai-3m5m-mtf') as HTMLInputElement | null)?.checked ?? true;
        // Strict Contiguous lives in #ai-export-mtf-row (hidden in teacher mode), so force false in teacher mode.
        const requireContiguous = exportMode === 'teacher'
            ? false
            : ((document.getElementById('check-ai-strict-contiguous') as HTMLInputElement | null)?.checked ?? false);
        const includeTechnicalFeatures = exportMode === 'teacher' && (includeTechnicalCheck?.checked ?? false);
        if (includeTechnicalFeatures && exportInterval !== '1m') {
            alert('ML1_CONFIG_D Technical Indicators (150 features) require a 1m base chart.');
            return;
        }
        const selectedCompanionTeachers = getSelectedCompanionTeachers();
        const teacherSelections = selectedCompanionTeachers.length > 0 || includeTechnicalFeatures
            ? selectedCompanionTeachers
            : [getSingleTeacherFallback()].filter((selection): selection is CompanionTeacherSelection => selection !== undefined);
        const companionTeachers = exportMode === 'teacher' ? teacherSelections : selectedCompanionTeachers;
        const companionWarmupMode = getSelectedCompanionWarmupMode();
        const companionSuffix = companionTeachers.length > 0
            ? ` + ${companionTeachers.length} companion teacher${companionTeachers.length === 1 ? '' : 's'}`
            : '';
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
                if (teacherSelections.length === 0 && !includeTechnicalFeatures) {
                    throw new Error('Choose a catalog CausalTeacherIndicator or enable ML1_CONFIG_D Technical Indicators.');
                }
                const techSuffix = includeTechnicalFeatures ? ' + ML1_CONFIG_D' : '';
                if (teacherSplitEnabled) {
                    const candleCount = rawCandleBuffer.length / 6;
                    if (candleCount < 2) throw new Error('Teacher split export requires at least two candles.');
                    const splitIndex = resolveSplitIndex(rawCandleBuffer, splitStrategy);
                    if (splitIndex < 0 || splitIndex >= candleCount - 1) {
                        throw new Error('Split Date must leave at least one candle in Discovery and Holdout.');
                    }
                    const splitTimestampInclusive = rawCandleBuffer[splitIndex * 6];
                    if (loadingTitle) loadingTitle.textContent = `Streaming ${teacherSelections.length} Catalog Teacher(s)${techSuffix} (Discovery + Holdout)`;
                    const { exportCatalogTeachersSplitToFolderOrOpfs } = await import('../data/V51SplitBrowserExporter');
                    const teacherSplit = await exportCatalogTeachersSplitToFolderOrOpfs({
                        rawCandleBuffer,
                        symbol: exportSymbol,
                        interval: exportInterval,
                        intervalMs,
                        splitTimestampInclusive,
                        rootDirHandle: selectedDirHandle ?? undefined,
                        companionTeachers: teacherSelections,
                        companionWarmupMode,
                        includeTechnicalFeatures,
                        signal: exportAbortController.signal,
                        buildTimestamp: Date.now(),
                        onProgress: onExportProgress
                    });
                    if (loadingDetail) {
                        loadingDetail.textContent = teacherSplit.destinationType === 'opfs'
                            ? `Catalog teacher files${techSuffix} downloaded as Discovery__* and Holdout__*. Holdout warm-up: ${teacherSplit.warmupCandleCount} bars (${companionWarmupMode}).`
                            : `Exported '${teacherSplit.discoveryFolderName}' and '${teacherSplit.holdoutFolderName}'${techSuffix}. Holdout warm-up: ${teacherSplit.warmupCandleCount} bars (${companionWarmupMode}).`;
                    }
                    console.info('Catalog teacher split export complete:', teacherSplit);
                } else {
                    if (loadingTitle) loadingTitle.textContent = `Streaming ${teacherSelections.length} Catalog Teacher(s)${techSuffix}`;
                    const { exportCatalogTeachersToFolderOrOpfs } = await import('../data/V51SplitBrowserExporter');
                    const teacherResult = await exportCatalogTeachersToFolderOrOpfs({
                        rawCandleBuffer,
                        symbol: exportSymbol,
                        interval: exportInterval,
                        intervalMs,
                        rootDirHandle: selectedDirHandle ?? undefined,
                        companionTeachers: teacherSelections,
                        companionWarmupMode,
                        includeTechnicalFeatures,
                        signal: exportAbortController.signal,
                        onProgress: onExportProgress
                    });
                    const teacherCount = teacherResult.result.manifest.teachers.length;
                    const observationCount = teacherResult.result.manifest.teachers.reduce((sum, teacher) => sum + teacher.candleCount, 0);
                    const eventCount = teacherResult.result.manifest.teachers.reduce((sum, teacher) => sum + teacher.eventCount, 0);
                    if (loadingDetail) {
                        loadingDetail.textContent = `Exported ${teacherCount} catalog teacher(s)${techSuffix}: ${observationCount.toLocaleString()} observations and ${eventCount.toLocaleString()} events to '${teacherResult.folderName}'.`;
                    }
                    console.info('Catalog teacher export complete:', teacherResult);
                }
            } else if (exportMode === 'split') {
                const candleCount = rawCandleBuffer.length / 6;
                if (candleCount < 2) throw new Error('Split export requires at least two candles.');
                const splitIndex = resolveSplitIndex(rawCandleBuffer, splitStrategy);
                if (splitIndex < 0 || splitIndex >= candleCount - 1) {
                    throw new Error('Split Date must leave at least one candle in Discovery and Holdout.');
                }
                const splitTimestampInclusive = rawCandleBuffer[splitIndex * 6];
                if (loadingTitle) {
                    loadingTitle.textContent = `Streaming V5.1${companionSuffix} (Discovery + Holdout)`;
                }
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
                    rootDirHandle: selectedDirHandle ?? undefined,
                    sourceTimestampBounds: sourceBounds,
                    companionTeachers: companionTeachers.length > 0 ? companionTeachers : undefined,
                    companionWarmupMode,
                    signal: exportAbortController.signal,
                    buildTimestamp: Date.now(),
                    onProgress: (pct, detail) => onExportProgress(
                        pct,
                        companionTeachers.length > 0 ? `V5.1${companionSuffix} • ${detail}` : detail
                    )
                });
                if (loadingDetail) {
                    const compCount = splitResult.result.holdout.companionExport?.manifest.teachers.length ?? 0;
                    const compNote = compCount > 0 ? ` Companions: ${compCount} (${companionWarmupMode}).` : '';
                    loadingDetail.textContent = splitResult.destinationType === 'opfs'
                        ? `Folder picker unavailable; Discovery__* & Holdout__* downloaded to browser Downloads (use Chrome/Edge folder picker for sub-folders). Holdout warm-up: ${splitResult.result.warmupCandleCount} candles (${splitResult.result.warmupContract}).${compNote}`
                        : `Exported '${splitResult.discoveryFolderName}' & '${splitResult.holdoutFolderName}'. Holdout warm-up: ${splitResult.result.warmupCandleCount} candles (${splitResult.result.warmupContract}).${compNote}`;
                }
                console.info('V5.1 split export complete:', splitResult);
            } else {
                if (loadingTitle) {
                    loadingTitle.textContent = `Streaming V5.1${companionSuffix} Single Folder`;
                }
                const { exportV51BrowserToFolderOrOpfs } = await import('../data/StreamingDatasetExporter');
                const streamResult = await exportV51BrowserToFolderOrOpfs({
                    rawCandleBuffer,
                    symbol: exportSymbol,
                    interval: exportInterval,
                    intervalMs,
                    include3m5mMtf,
                    timeframes: ['1m', '3m', '5m'] as const,
                    requireContiguous,
                    rootDirHandle: selectedDirHandle ?? undefined,
                    sourceTimestampBounds: sourceBounds,
                    companionTeachers: companionTeachers.length > 0 ? companionTeachers : undefined,
                    companionWarmupMode,
                    signal: exportAbortController.signal,
                    onProgress: (pct, detail) => onExportProgress(
                        pct,
                        companionTeachers.length > 0 ? `V5.1${companionSuffix} • ${detail}` : detail
                    )
                });
                if (loadingDetail) {
                    const compCount = streamResult.companionExport?.manifest.teachers.length ?? 0;
                    const compNote = compCount > 0 ? ` + ${compCount} companion teacher(s)` : '';
                    loadingDetail.textContent = `V5.1${compNote} exported ${streamResult.telemetry.totalEvents} candidates in ${streamResult.telemetry.durationMs}ms.`;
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
