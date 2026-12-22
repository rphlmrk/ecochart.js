import { INDICATOR_CATALOG } from '../indicators/IndicatorCatalog';
import { colorPicker } from './ColorPicker';

export interface IndicatorsModalContext {
    getActiveChart: () => any | null;
    triggerAutoSave: () => void;
}

export interface IndicatorsModalController {
    openListModal: () => void;
    openSettingsModal: (indicator: any) => void;
}

let cachedController: IndicatorsModalController | null = null;

export function initIndicatorsModal(ctx: IndicatorsModalContext): IndicatorsModalController {
    if (cachedController) return cachedController;

    const modalIndicators = document.getElementById('indicators-modal') as HTMLDialogElement | null;
    const btnCloseIndicators = document.getElementById('btn-close-indicators');
    const btnIndBack = document.getElementById('btn-ind-back');
    const indModalTitle = document.getElementById('ind-modal-title');
    const indicatorsList = document.getElementById('indicators-list');
    const indSettingsView = document.getElementById('indicators-settings-view');
    const indSettingsFields = document.getElementById('indicators-settings-fields');
    const btnIndSettingsApply = document.getElementById('btn-ind-settings-apply');

    const availableIndicators = INDICATOR_CATALOG.filter(entry => entry.showInPicker);

    const showListView = () => {
        if (btnIndBack) btnIndBack.style.display = 'none';
        if (indModalTitle) indModalTitle.textContent = 'Indicators';
        if (indicatorsList) indicatorsList.style.display = 'block';
        if (indSettingsView) indSettingsView.style.display = 'none';
        renderCatalogList();
    };

    const showSettingsView = (indicator: any) => {
        const activeChart = ctx.getActiveChart();
        if (!activeChart || !indSettingsFields) return;
        if (btnIndBack) btnIndBack.style.display = 'inline-block';
        if (indModalTitle) indModalTitle.textContent = `${indicator.name} Settings`;
        if (indicatorsList) indicatorsList.style.display = 'none';
        if (indSettingsView) indSettingsView.style.display = 'flex';

        indSettingsFields.innerHTML = '';

        indicator.params.forEach((param: any) => {
            const row = document.createElement('div');
            row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px;';

            const label = document.createElement('label');
            label.textContent = param.name;
            label.style.color = 'var(--chart-text, #D1D4DC)';
            row.appendChild(label);

            if (param.type === 'number') {
                const input = document.createElement('input');
                input.type = 'number';
                input.value = String(param.value);
                if (param.min !== undefined) input.min = String(param.min);
                if (param.max !== undefined) input.max = String(param.max);
                if (param.step !== undefined) input.step = String(param.step);
                input.style.cssText = 'background: var(--chart-panel-bg, #1e222d); color: var(--chart-text, #D1D4DC); border: 1px solid var(--chart-grid, #434651); border-radius: 4px; padding: 4px 8px; width: 75px; font-size: 12px; outline: none; text-align: right;';

                input.oninput = () => {
                    const chart = ctx.getActiveChart();
                    const num = parseFloat(input.value);
                    if (!isNaN(num) && chart) {
                        indicator.updateParams({ [param.id]: num });
                        if (param.id === 'htfOverlayDurationSec') {
                            chart.htfOverlayDurationSec = Math.max(20, Math.min(120, num));
                            chart.updateHtfOverlayControl();
                        }
                        chart.renderer.forceNextRender = true;
                        chart.indicatorManager.update(chart.dataStore);
                        chart.updateLegend();
                        chart.updateHtfOverlayControl();
                        chart.isDirty = true;
                        if (indModalTitle) indModalTitle.textContent = `${indicator.name} Settings`;
                        ctx.triggerAutoSave();
                    }
                };
                row.appendChild(input);
            } else if (param.type === 'color') {
                const swatch = document.createElement('button');
                swatch.type = 'button';
                swatch.style.cssText = `width: 26px; height: 26px; border-radius: 4px; border: 1px solid var(--chart-grid, #434651); background: ${param.value}; cursor: pointer; padding: 0;`;

                swatch.onclick = (e) => {
                    e.stopPropagation();
                    let initColor = String(param.value);
                    let initOpacity = 1;
                    if (initColor.length >= 9) {
                        initOpacity = parseInt(initColor.slice(7, 9), 16) / 255;
                        initColor = initColor.slice(0, 7);
                    }

                    colorPicker.open({
                        anchorElement: swatch,
                        initialColor: initColor,
                        initialOpacity: initOpacity,
                        showOpacity: true,
                        onChange: (res) => {
                            const chart = ctx.getActiveChart();
                            const aHex = Math.round(res.opacity * 255).toString(16).padStart(2, '0');
                            const fullHex = `${res.color.slice(0, 7)}${aHex}`.toUpperCase();

                            swatch.style.backgroundColor = fullHex;
                            indicator.updateParams({ [param.id]: fullHex });

                            if (chart) {
                                chart.indicatorManager.update(chart.dataStore);
                                chart.renderer.forceNextRender = true;
                                chart.updateLegend();
                                chart.isDirty = true;
                                ctx.triggerAutoSave();
                            }
                        }
                    });
                };
                row.appendChild(swatch);
            } else if (param.type === 'boolean') {
                const check = document.createElement('input');
                check.type = 'checkbox';
                check.checked = Boolean(param.value);
                check.style.cssText = 'cursor: pointer; width: 16px; height: 16px; accent-color: var(--chart-accent, #2962FF);';

                check.onchange = () => {
                    const chart = ctx.getActiveChart();
                    if (!chart) return;
                    indicator.updateParams({ [param.id]: check.checked });
                    if (param.id === 'checkHtfBox') {
                        if (check.checked) {
                            const dur = typeof indicator.getParam === 'function' ? indicator.getParam('htfOverlayDurationSec', 30) : 30;
                            chart.startHtfOverlay(dur);
                        } else {
                            chart.stopHtfOverlay(false);
                        }
                    }
                    if (param.id === 'autoPeekOnClose') {
                        chart.autoPeekOnClose = check.checked;
                    }
                    if (param.id === 'showHtfWicks') {
                        chart.showHtfWicks = check.checked;
                    }
                    chart.renderer.forceNextRender = true;
                    chart.renderer.isHistoricalDirty = true;
                    chart.indicatorManager.update(chart.dataStore);
                    chart.updateLegend();
                    chart.updateHtfOverlayControl();
                    chart.isDirty = true;
                    ctx.triggerAutoSave();
                };
                row.appendChild(check);
            } else if (param.type === 'select') {
                const select = document.createElement('select');
                select.style.cssText = 'background: var(--chart-panel-bg, #1e222d); color: var(--chart-text, #D1D4DC); border: 1px solid var(--chart-grid, #434651); border-radius: 4px; padding: 4px 8px; font-size: 12px; outline: none; cursor: pointer;';

                let options: string[] = param.options || [];
                if (param.id === 'timeframe' && typeof indicator.getTimeframeOptions === 'function') {
                    const currentInterval = activeChart.currentInterval || '1m';
                    options = indicator.getTimeframeOptions(currentInterval);
                }
                if (param.id === 'timeframe' && !options.includes(String(param.value))) {
                    param.value = 'Current';
                    indicator.updateParams({ [param.id]: 'Current' });
                }

                options.forEach((opt: string) => {
                    const optEl = document.createElement('option');
                    optEl.value = opt;
                    optEl.textContent = opt === 'Current' ? 'Current (Chart Timeframe)' : opt;
                    optEl.selected = String(param.value) === opt;
                    select.appendChild(optEl);
                });

                select.onchange = () => {
                    const chart = ctx.getActiveChart();
                    if (!chart) return;
                    indicator.updateParams({ [param.id]: select.value });
                    if (param.id === 'timeframe') {
                        chart.candleHtfTimeframe = select.value === 'Current' ? 'Off' : (select.value === 'Custom HTF' ? 'Custom' : select.value);
                    }
                    chart.renderer.forceNextRender = true;
                    chart.indicatorManager.update(chart.dataStore);
                    chart.updateLegend();
                    chart.updateHtfOverlayControl();
                    chart.isDirty = true;
                    if (indModalTitle) indModalTitle.textContent = `${indicator.name} Settings`;
                    ctx.triggerAutoSave();
                };
                row.appendChild(select);
            }

            indSettingsFields.appendChild(row);
        });
    };

    const renderCatalogList = () => {
        const activeChart = ctx.getActiveChart();
        if (!indicatorsList || !activeChart) return;
        indicatorsList.innerHTML = '';

        availableIndicators.forEach(cat => {
            const activeInstance = activeChart.indicatorManager.activeIndicators.find(cat.matches);
            const isActive = activeInstance !== undefined;

            const row = document.createElement('div');
            row.className = 'symbol-item';
            row.style.cssText = 'display: flex; align-items: center; justify-content: space-between; padding: 8px 16px; cursor: pointer;';

            const nameSpan = document.createElement('span');
            nameSpan.style.cssText = `font-weight: 600; color: ${isActive ? 'var(--chart-accent, #2962FF)' : 'var(--chart-text, #D1D4DC)'};`;
            nameSpan.textContent = isActive ? activeInstance.name : cat.name;
            row.appendChild(nameSpan);

            const actions = document.createElement('div');
            actions.style.cssText = 'display: flex; align-items: center; gap: 8px;';

            if (isActive) {
                const gearBtn = document.createElement('button');
                gearBtn.innerHTML = '⚙️';
                gearBtn.title = 'Settings';
                gearBtn.style.cssText = 'background: transparent; border: none; font-size: 13px; cursor: pointer; padding: 2px 4px; border-radius: 3px;';
                gearBtn.onclick = (e) => {
                    e.stopPropagation();
                    showSettingsView(activeInstance);
                };
                actions.appendChild(gearBtn);
            }

            const toggleBtn = document.createElement('button');
            toggleBtn.textContent = isActive ? 'Remove' : 'Add';
            toggleBtn.style.cssText = `background: ${isActive ? 'rgba(239, 83, 80, 0.15)' : 'rgba(41, 98, 255, 0.15)'}; color: ${isActive ? '#EF5350' : 'var(--chart-accent, #2962FF)'}; border: 1px solid ${isActive ? '#EF5350' : 'var(--chart-accent, #2962FF)'}; border-radius: 4px; padding: 3px 8px; font-size: 11px; font-weight: 600; cursor: pointer;`;

            toggleBtn.onclick = (e) => {
                e.stopPropagation();
                const chart = ctx.getActiveChart();
                if (!chart) return;
                chart.renderer.forceNextRender = true;
                if (isActive) {
                    chart.renderer.removeIndicatorMesh(activeInstance.id);
                    chart.indicatorManager.removeIndicator(activeInstance.id);
                    chart.renderer.indicatorMainGraphics.clear();
                    chart.renderer.indicatorOscGraphics.clear();
                } else {
                    const newInd = cat.factory();
                    newInd.updateParams({});
                    chart.indicatorManager.addIndicator(newInd);
                }
                chart.indicatorManager.update(chart.dataStore);
                chart.updateLegend();
                chart.updateControlsLayout();
                chart.isDirty = true;
                renderCatalogList();
                ctx.triggerAutoSave();
            };

            actions.appendChild(toggleBtn);
            row.appendChild(actions);
            indicatorsList.appendChild(row);
        });
    };

    btnIndBack?.addEventListener('click', () => {
        colorPicker.close();
        showListView();
    });

    btnIndSettingsApply?.addEventListener('click', () => {
        colorPicker.close();
        showListView();
    });

    btnCloseIndicators?.addEventListener('click', () => {
        colorPicker.close();
        modalIndicators?.close();
    });

    const openListModal = () => {
        showListView();
        if (modalIndicators && !modalIndicators.open) {
            modalIndicators.showModal();
        }
    };

    const openSettingsModal = (indicator: any) => {
        showSettingsView(indicator);
        if (modalIndicators && !modalIndicators.open) {
            modalIndicators.showModal();
        }
    };

    cachedController = { openListModal, openSettingsModal };
    return cachedController;
}
