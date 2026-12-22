import { themeManager } from '../theme/ThemeManager';
import { THEME_PRESETS } from '../theme/presets';
import { colorPicker } from './ColorPicker';
import type { ChartTheme, LineStyle, AccentSource } from '../theme/types';
import { favoritesManager } from '../data/FavoritesManager';

export interface SettingsModalContext {
    getCharts: () => any[];
    getActiveChart: () => any | null;
    ensureSessionConfig: () => void;
    getSessionConfig: () => any;
    getClockConfig: () => any;
    getSeparatorConfig: () => any;
    getDataLimits: () => Record<string, number>;
    getTargetFPS: () => number;
    setTargetFPS: (fps: number) => void;
    getToolbarDockMode: () => 'free' | 'top';
    setToolbarDockMode: (mode: 'free' | 'top') => void;
    getToolbarVisibility: () => 'autohide' | 'always';
    setToolbarVisibility: (mode: 'autohide' | 'always') => void;
    clearToolbarCustomPos: () => void;
    getTopBarDisplayMode: () => 'change' | 'none';
    setTopBarDisplayMode: (mode: 'change' | 'none') => void;
    getIsAutoHideNav: () => boolean;
    setIsAutoHideNav: (v: boolean) => void;
    getIsCrosshairSyncEnabled: () => boolean;
    setIsCrosshairSyncEnabled: (v: boolean) => void;
    getShowPaintFpsHud: () => boolean;
    setShowPaintFpsHud: (v: boolean) => void;
    getLogPaintFps: () => boolean;
    setLogPaintFps: (v: boolean) => void;
    syncSessions: () => void;
    syncClock: () => void;
    syncSeparators: () => void;
    syncTopBar: () => void;
    updateToolbarDock: () => void;
    updateToolbarVisibility: () => void;
    autoCenterToolbar: (force?: boolean) => void;
    updateHudVisibility: () => void;
    broadcastCrosshair: (timeMs: number | null, source: any) => void;
    saveWorkspace: () => void;
    triggerAutoSave: () => void;
    confirmAction: (title: string, message: string) => Promise<boolean>;
}

export interface SettingsModalController {
    syncModalInputs: () => void;
    openSettings: (tab?: 'workspace') => void;
}

let cachedController: SettingsModalController | null = null;

export function initSettingsModal(ctx: SettingsModalContext): SettingsModalController {
    if (cachedController) return cachedController;

    const modalSettings = document.getElementById('settings-modal') as HTMLDialogElement | null;
    const btnCloseSettings = document.getElementById('btn-close-settings');
    const btnModalCloseX = document.getElementById('btn-modal-close-x');

    // Modal Tabs
    const modalTabs = document.querySelectorAll('.modal-tab-btn');
    const activateTab = (target: string | undefined) => {
        if (!target) return;
        modalTabs.forEach((t) => {
            t.classList.remove('active-tab');
            (t as HTMLElement).style.background = 'transparent';
            (t as HTMLElement).style.color = 'var(--chart-text, #787B86)';
        });
        const targetBtn = document.querySelector(`.modal-tab-btn[data-tab="${target}"]`) as HTMLElement | null;
        if (targetBtn) {
            targetBtn.classList.add('active-tab');
            targetBtn.style.background = 'var(--chart-grid, #2A2E39)';
            targetBtn.style.color = 'var(--chart-accent, #2962FF)';
        }
        document.querySelectorAll('.modal-tab-content').forEach((c) => {
            (c as HTMLElement).style.display = 'none';
        });
        const activeContent = document.getElementById(`tab-content-${target}`);
        if (activeContent) activeContent.style.display = 'block';
    };

    modalTabs.forEach((tab) => {
        tab.addEventListener('click', () => {
            activateTab((tab as HTMLElement).dataset.tab);
        });
    });

    // Theme Presets Grid
    const presetGrid = document.getElementById('preset-grid');
    if (presetGrid) {
        presetGrid.innerHTML = '';
        Object.values(THEME_PRESETS).forEach((p) => {
            const card = document.createElement('button');
            card.type = 'button';
            card.dataset.themeId = p.id;
            card.style.cssText = 'background:var(--chart-bg, #1e222d);border:1px solid var(--chart-grid, #363a45);border-radius:4px;padding:6px 10px;display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--chart-text, #D1D4DC);font-size:12px;text-align:left;transition:border-color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;';
            card.innerHTML = `
                <span style="width:12px;height:12px;border-radius:2px;background:${p.bullBody};border:1px solid rgba(128,128,128,0.3);display:inline-block;flex-shrink:0;"></span>
                <span style="width:12px;height:12px;border-radius:2px;background:${p.bearBody};border:1px solid rgba(128,128,128,0.3);display:inline-block;flex-shrink:0;"></span>
                <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${p.name}</span>
            `;
            card.onclick = () => {
                // Clicking a preset manually switches mode back to manual
                themeManager.setDynamicConfig({ mode: 'manual' });
                themeManager.setThemeById(p.id);
                syncModalInputs();
            };
            presetGrid.appendChild(card);
        });
    }

    // Symbol Cache Clear & Status
    const btnClearSymbolCache = document.getElementById('btn-clear-symbol-cache');
    const labelSymbolCache = document.getElementById('label-symbol-cache-status');

    const updateSymbolCacheLabel = () => {
        if (!labelSymbolCache) return;
        const cached = localStorage.getItem('ecochart_binance_symbols_v1');
        if (cached) {
            try {
                const parsed = JSON.parse(cached);
                const count = Array.isArray(parsed.symbols) ? parsed.symbols.length : 0;
                labelSymbolCache.textContent = `${count} pairs cached`;
                labelSymbolCache.style.color = 'var(--chart-bull, #26A69A)';
            } catch {
                labelSymbolCache.textContent = 'Invalid cache';
            }
        } else {
            labelSymbolCache.textContent = 'Not cached (Fetches live)';
            labelSymbolCache.style.color = '#787B86';
        }
    };

    btnClearSymbolCache?.addEventListener('click', async () => {
        if (await ctx.confirmAction('Clear Symbol Cache', 'Remove stored USDT trading pairs? They will be freshly downloaded on next search.')) {
            localStorage.removeItem('ecochart_binance_symbols_v1');
            updateSymbolCacheLabel();
        }
    });

    const syncModalInputs = () => {
        updateSymbolCacheLabel();

        // Sync Dynamic Theme Controls (Options A - D)
        const dynCfg = themeManager.getDynamicConfig();
        const selDynMode = document.getElementById('select-dynamic-theme-mode') as HTMLSelectElement | null;
        const boxDynOpts = document.getElementById('dynamic-theme-options');
        const rowDayTheme = document.getElementById('row-day-theme');
        const rowNightTheme = document.getElementById('row-night-theme');
        const rowHours = document.getElementById('row-schedule-hours');
        const selDayTheme = document.getElementById('select-day-theme') as HTMLSelectElement | null;
        const selNightTheme = document.getElementById('select-night-theme') as HTMLSelectElement | null;
        const inputDayHour = document.getElementById('input-day-start-hour') as HTMLInputElement | null;
        const inputNightHour = document.getElementById('input-night-start-hour') as HTMLInputElement | null;

        if (selDynMode) selDynMode.value = dynCfg.mode;
        if (selDayTheme) selDayTheme.value = dynCfg.dayThemeId;
        if (selNightTheme) selNightTheme.value = dynCfg.nightThemeId;
        if (inputDayHour) inputDayHour.value = String(dynCfg.dayStartHour);
        if (inputNightHour) inputNightHour.value = String(dynCfg.nightStartHour);

        if (boxDynOpts) {
            if (dynCfg.mode === 'manual' || dynCfg.mode === 'session') {
                boxDynOpts.style.display = 'none';
            } else {
                boxDynOpts.style.display = 'flex';
                if (rowDayTheme) rowDayTheme.style.display = 'flex';
                if (rowNightTheme) rowNightTheme.style.display = 'flex';
                if (rowHours) rowHours.style.display = (dynCfg.mode === 'schedule' || dynCfg.mode === 'solar-session') ? 'flex' : 'none';
            }
        }

        // Sync Data Limit Dropdowns
        const dataLimits = ctx.getDataLimits();
        Object.keys(dataLimits).forEach(key => {
            const el = document.getElementById(key) as HTMLSelectElement | null;
            if (el) el.value = String(dataLimits[key]);
        });

        const selDock = document.getElementById('select-toolbar-dock') as HTMLSelectElement | null;
        if (selDock) selDock.value = ctx.getToolbarDockMode();

        const selVisibility = document.getElementById('select-toolbar-visibility') as HTMLSelectElement | null;
        if (selVisibility) selVisibility.value = ctx.getToolbarVisibility();

        const checkAutoToolbar = document.getElementById('check-autohide-toolbar') as HTMLInputElement | null;
        if (checkAutoToolbar) checkAutoToolbar.checked = (ctx.getToolbarVisibility() === 'autohide');

        const selTopBar = document.getElementById('select-topbar-display') as HTMLSelectElement | null;
        if (selTopBar) selTopBar.value = ctx.getTopBarDisplayMode();

        const selectFPS = document.getElementById('select-fps-limit') as HTMLSelectElement | null;
        if (selectFPS) selectFPS.value = ctx.getTargetFPS().toString();

        // Sync Selective Persistence Checkbox
        const checkOnlyFavs = document.getElementById('check-only-save-favorites') as HTMLInputElement | null;
        if (checkOnlyFavs) checkOnlyFavs.checked = favoritesManager.onlySaveFavorites;

        const checkAutoHide = document.getElementById('check-autohide-nav') as HTMLInputElement | null;
        if (checkAutoHide) checkAutoHide.checked = ctx.getIsAutoHideNav();

        const checkSync = document.getElementById('check-sync-crosshair') as HTMLInputElement | null;
        if (checkSync) checkSync.checked = ctx.getIsCrosshairSyncEnabled();

        const current = themeManager.getTheme();
        if (presetGrid) {
            presetGrid.querySelectorAll<HTMLButtonElement>('button[data-theme-id]').forEach((card) => {
                const isActive = card.dataset.themeId === current.id;
                card.setAttribute('aria-pressed', isActive ? 'true' : 'false');
                card.style.background = 'var(--chart-bg, #1e222d)';
                card.style.color = 'var(--chart-text, #D1D4DC)';
                card.style.borderColor = isActive ? 'var(--chart-accent, #2962FF)' : 'var(--chart-grid, #363a45)';
                card.style.boxShadow = isActive ? '0 0 0 1px var(--chart-accent, #2962FF) inset' : 'none';
                card.style.fontWeight = isActive ? '700' : '400';
            });
        }

        const setSwatch = (id: string, color: string) => {
            const el = document.getElementById(id);
            if (el) {
                el.dataset.color = color;
                el.style.backgroundColor = color;
            }
        };

        // Sync Session Toggles & Swatches
        ctx.ensureSessionConfig();
        const sc = ctx.getSessionConfig();
        const syncCheck = (id: string, val: boolean) => {
            const el = document.getElementById(id) as HTMLInputElement | null;
            if (el) el.checked = !!val;
        };
        const syncVal = (id: string, val: any) => {
            const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null;
            if (el) el.value = String(val ?? '');
        };

        syncCheck('check-sessions-enabled', sc.enabled);
        syncCheck('check-sessions-ranges', sc.showRanges ?? true);
        syncCheck('check-sessions-axis', sc.showOnAxis);

        const rangeAxisOp = document.getElementById('input-sess-axis-opacity') as HTMLInputElement | null;
        const labelAxisOp = document.getElementById('label-sess-axis-opacity');
        if (rangeAxisOp) rangeAxisOp.value = String(sc.axisOpacity ?? 40);
        if (labelAxisOp) labelAxisOp.textContent = `${sc.axisOpacity ?? 40}%`;

        // Sessions A, B, C, D
        syncCheck('check-sess-a-enabled', sc.sessionA.enabled);
        syncCheck('check-sess-a-range', sc.sessionA.range);
        syncVal('input-sess-a-name', sc.sessionA.name);
        syncVal('input-sess-a-hours', sc.sessionA.hours);
        setSwatch('input-sess-a-color', sc.sessionA.color);

        syncCheck('check-sess-b-enabled', sc.sessionB.enabled);
        syncCheck('check-sess-b-range', sc.sessionB.range);
        syncVal('input-sess-b-name', sc.sessionB.name);
        syncVal('input-sess-b-hours', sc.sessionB.hours);
        setSwatch('input-sess-b-color', sc.sessionB.color);

        syncCheck('check-sess-c-enabled', sc.sessionC.enabled);
        syncCheck('check-sess-c-range', sc.sessionC.range);
        syncVal('input-sess-c-name', sc.sessionC.name);
        syncVal('input-sess-c-hours', sc.sessionC.hours);
        setSwatch('input-sess-c-color', sc.sessionC.color);

        syncCheck('check-sess-d-enabled', sc.sessionD.enabled);
        syncCheck('check-sess-d-range', sc.sessionD.range);
        syncVal('input-sess-d-name', sc.sessionD.name);
        syncVal('input-sess-d-hours', sc.sessionD.hours);
        setSwatch('input-sess-d-color', sc.sessionD.color);

        // Timezone
        syncCheck('check-sess-exchange-tz', sc.exchangeTimezone ?? true);
        syncVal('select-sess-tz-offset', sc.timezoneOffset ?? 0);

        // Ranges Settings
        syncVal('input-sess-range-transparency', sc.rangeTransparency ?? 80);
        syncCheck('check-sess-range-outline', sc.rangeOutline ?? true);
        syncCheck('check-sess-range-label', sc.rangeLabel ?? true);
        syncCheck('check-sess-end-time', sc.showEndTime ?? true);
        syncCheck('check-sess-range-mean', sc.showMean ?? false);

        // Opening & Breakout (ORB) Settings
        syncCheck('check-sess-highlight-open', sc.highlightOpen ?? true);
        syncVal('select-sess-open-window', sc.openWindowDuration ?? 15);
        syncCheck('check-sess-orb-lines', sc.showOpeningRange ?? true);
        syncCheck('check-sess-pre-open', sc.showPreOpenZone ?? true);
        syncCheck('check-sess-end-on-next-open', sc.endOnNextOpen ?? true);
        syncCheck('check-sess-open-bell-line', sc.showOpenBellLine ?? true);

        setSwatch('input-bull-body', current.bullBody);
        setSwatch('input-bear-body', current.bearBody);
        setSwatch('input-bull-wick', current.bullWick);
        setSwatch('input-bear-wick', current.bearWick);
        setSwatch('input-bg-color', current.background);
        setSwatch('input-grid-color', current.gridLines);
        setSwatch('input-custom-accent', current.accentColor);

        const radioBull = document.getElementById('accent-src-bull') as HTMLInputElement | null;
        const radioCustom = document.getElementById('accent-src-custom') as HTMLInputElement | null;
        if (radioBull && radioCustom) {
            radioBull.checked = current.accentSource === 'bull';
            radioCustom.checked = current.accentSource === 'custom';
        }

        const activeChart = ctx.getActiveChart();
        const selCrosshair = document.getElementById('select-crosshair-style') as HTMLSelectElement | null;
        const selPrice = document.getElementById('select-live-price-style') as HTMLSelectElement | null;
        const selLineWidth = document.getElementById('select-main-line-width') as HTMLSelectElement | null;
        if (activeChart) {
            if (selCrosshair) selCrosshair.value = activeChart.renderer.crosshairStyle;
            if (selPrice) selPrice.value = activeChart.renderer.livePriceStyle;
            if (selLineWidth) selLineWidth.value = activeChart.renderer.mainLineWidth.toString();
        }

        // Sync Clock Controls
        const clockCfg = ctx.getClockConfig();
        const chkClock = document.getElementById('check-clock-enabled') as HTMLInputElement | null;
        if (chkClock) chkClock.checked = clockCfg.enabled;
        const selClock1 = document.getElementById('select-clock-primary') as HTMLSelectElement | null;
        if (selClock1) selClock1.value = clockCfg.primaryTz;
        const selClock2 = document.getElementById('select-clock-secondary') as HTMLSelectElement | null;
        if (selClock2) selClock2.value = clockCfg.secondaryTz;

        // Sync Period & Day of Week Separator Controls
        const sepCfg = ctx.getSeparatorConfig();
        const chkSepEnabled = document.getElementById('check-separator-enabled') as HTMLInputElement | null;
        if (chkSepEnabled) chkSepEnabled.checked = sepCfg.enabled;
        const chkSepDow = document.getElementById('check-separator-dow') as HTMLInputElement | null;
        if (chkSepDow) chkSepDow.checked = sepCfg.showDOW;
        const selSepDowPos = document.getElementById('select-separator-dow-position') as HTMLSelectElement | null;
        if (selSepDowPos) selSepDowPos.value = sepCfg.dowPosition || 'Bottom';
        const inpSepDowOffset = document.getElementById('input-separator-dow-offset') as HTMLInputElement | null;
        if (inpSepDowOffset) inpSepDowOffset.value = String(sepCfg.dowVerticalOffset);
        setSwatch('input-separator-dow-color', sepCfg.dowColor);

        const chkSepDay = document.getElementById('check-separator-day') as HTMLInputElement | null;
        if (chkSepDay) chkSepDay.checked = sepCfg.showDay;
        const selSepDayStyle = document.getElementById('select-separator-day-style') as HTMLSelectElement | null;
        if (selSepDayStyle) selSepDayStyle.value = sepCfg.lineStyle;
        setSwatch('input-separator-day-color', sepCfg.lineColor);

        const chkSep4H = document.getElementById('check-separator-4h') as HTMLInputElement | null;
        if (chkSep4H) chkSep4H.checked = sepCfg.show4H;
        const selSep4HStyle = document.getElementById('select-separator-4h-style') as HTMLSelectElement | null;
        if (selSep4HStyle) selSep4HStyle.value = sepCfg.lineStyle4H;
        setSwatch('input-separator-4h-color', sepCfg.lineColor4H);

        const chkSep1H = document.getElementById('check-separator-1h') as HTMLInputElement | null;
        if (chkSep1H) chkSep1H.checked = sepCfg.show1H;
        const selSep1HStyle = document.getElementById('select-separator-1h-style') as HTMLSelectElement | null;
        if (selSep1HStyle) selSep1HStyle.value = sepCfg.lineStyle1H;
        setSwatch('input-separator-1h-color', sepCfg.lineColor1H);

        const chkSepFuture = document.getElementById('check-separator-future') as HTMLInputElement | null;
        if (chkSepFuture) chkSepFuture.checked = sepCfg.showFuture;

        // Sync Candle Tab HTF & Auto-Peek Controls
        if (activeChart) {
            const c = activeChart;
            const activeTf = c.candleHtfTimeframe;
            const activeCustomMins = c.candleHtfCustomMins;
            const peekDur = c.htfOverlayDurationSec;
            const showWicks = c.showHtfWicks;
            const opacity = Math.round(c.htfCandleOpacity * 100);
            const showHud = c.showHtfOverlayHud;

            syncVal('select-candle-htf-timeframe', activeTf);
            const rowCustom = document.getElementById('row-candle-htf-custom');
            if (rowCustom) rowCustom.style.display = activeTf === 'Custom' ? 'flex' : 'none';
            syncVal('input-candle-htf-custom-mins', activeCustomMins);

            const selAutoPeekCadence = document.getElementById('select-candle-auto-peek-cadence') as HTMLSelectElement | null;
            if (selAutoPeekCadence) {
                const availableOpts = c.getAvailableAutoPeekOptions();
                selAutoPeekCadence.innerHTML = availableOpts.map((o: any) => `<option value="${o.value}">${o.label}</option>`).join('');
                selAutoPeekCadence.value = c.autoPeekCadence;
            }
            const rowAutoPeekCustom = document.getElementById('row-candle-autopeek-custom');
            if (rowAutoPeekCustom) {
                const isCust = c.autoPeekCadence === 'custom_m' || c.autoPeekCadence === 'custom_h';
                rowAutoPeekCustom.style.display = isCust ? 'flex' : 'none';
                const unitLbl = document.getElementById('label-candle-autopeek-unit');
                if (unitLbl) unitLbl.textContent = c.autoPeekCadence === 'custom_h' ? 'hours' : 'mins';
            }
            syncVal('input-candle-autopeek-custom-val', c.autoPeekCustomValue);
            syncVal('select-candle-peek-duration', peekDur);
            syncCheck('check-candle-htf-wicks', showWicks);
            syncCheck('check-candle-show-htf-hud', showHud);
            syncVal('range-candle-htf-opacity', opacity);
            const lblOp = document.getElementById('label-candle-htf-opacity');
            if (lblOp) lblOp.textContent = `${opacity}%`;
        }
    };

    const bindSwatch = (btnId: string, themeKey: keyof ChartTheme, showOpacity = true) => {
        const btn = document.getElementById(btnId);
        if (!btn) return;
        btn.addEventListener('click', () => {
            const currentColor = btn.dataset.color || '#26A69A';
            colorPicker.open({
                anchorElement: btn,
                initialColor: currentColor,
                showOpacity,
                showStrokeOptions: false,
                onChange: (res) => {
                    const aHex = Math.round(res.opacity * 255).toString(16).padStart(2, '0');
                    const fullHex = `${res.color.slice(0, 7)}${aHex}`.toUpperCase();
                    btn.dataset.color = fullHex;
                    btn.style.backgroundColor = fullHex;
                    themeManager.updateColor(themeKey, fullHex);
                }
            });
        });
    };

    bindSwatch('input-bg-color', 'background', false);
    bindSwatch('input-bull-body', 'bullBody', true);
    bindSwatch('input-bear-body', 'bearBody', true);
    bindSwatch('input-bull-wick', 'bullWick', true);
    bindSwatch('input-bear-wick', 'bearWick', true);
    bindSwatch('input-custom-accent', 'accentColor', false);

    // Bind Session Controls
    const bindSessBool = (id: string, setter: (val: boolean) => void) => {
        const el = document.getElementById(id) as HTMLInputElement | null;
        if (!el) return;
        el.addEventListener('change', () => {
            ctx.ensureSessionConfig();
            setter(el.checked);
            ctx.syncSessions();
            ctx.saveWorkspace();
        });
    };

    const bindSessText = (id: string, setter: (val: string) => void) => {
        const el = document.getElementById(id) as HTMLInputElement | null;
        if (!el) return;
        el.addEventListener('input', () => {
            ctx.ensureSessionConfig();
            setter(el.value);
            ctx.syncSessions();
            ctx.saveWorkspace();
        });
    };

    const bindSessNum = (id: string, setter: (val: number) => void) => {
        const el = document.getElementById(id) as HTMLInputElement | null;
        if (!el) return;
        const handler = () => {
            ctx.ensureSessionConfig();
            setter(parseFloat(el.value) || 0);
            ctx.syncSessions();
            ctx.saveWorkspace();
        };
        el.addEventListener('input', handler);
        el.addEventListener('change', handler);
    };

    const bindSessSwatch = (btnId: string, getter: () => string, setter: (hex: string) => void) => {
        const btn = document.getElementById(btnId);
        if (!btn) return;
        btn.addEventListener('click', () => {
            ctx.ensureSessionConfig();
            const currentHex = btn.dataset.color || getter() || '#FFFFFF';
            colorPicker.open({
                anchorElement: btn,
                initialColor: currentHex,
                showOpacity: true,
                showStrokeOptions: false,
                onChange: (res) => {
                    const aHex = Math.round(res.opacity * 255).toString(16).padStart(2, '0');
                    const fullHex = `${res.color.slice(0, 7)}${aHex}`.toUpperCase();
                    btn.dataset.color = fullHex;
                    btn.style.backgroundColor = fullHex;
                    ctx.ensureSessionConfig();
                    setter(fullHex);
                    ctx.syncSessions();
                    ctx.saveWorkspace();
                }
            });
        });
    };

    bindSessBool('check-sessions-enabled', (v) => ctx.getSessionConfig().enabled = v);
    bindSessBool('check-sessions-ranges', (v) => ctx.getSessionConfig().showRanges = v);
    bindSessBool('check-sessions-axis', (v) => ctx.getSessionConfig().showOnAxis = v);

    const rangeAxisOp = document.getElementById('input-sess-axis-opacity') as HTMLInputElement | null;
    const labelAxisOp = document.getElementById('label-sess-axis-opacity');
    if (rangeAxisOp) {
        rangeAxisOp.addEventListener('input', (e) => {
            const val = parseInt((e.target as HTMLInputElement).value, 10) || 0;
            ctx.ensureSessionConfig();
            ctx.getSessionConfig().axisOpacity = val;
            if (labelAxisOp) labelAxisOp.textContent = `${val}%`;
            ctx.syncSessions();
            ctx.saveWorkspace();
        });
    }

    bindSessBool('check-sess-a-enabled', (v) => ctx.getSessionConfig().sessionA.enabled = v);
    bindSessBool('check-sess-a-range', (v) => ctx.getSessionConfig().sessionA.range = v);
    bindSessText('input-sess-a-name', (v) => ctx.getSessionConfig().sessionA.name = v);
    bindSessText('input-sess-a-hours', (v) => ctx.getSessionConfig().sessionA.hours = v);
    bindSessSwatch('input-sess-a-color', () => ctx.getSessionConfig().sessionA.color, (c) => {
        ctx.getSessionConfig().sessionA.color = c;
    });

    bindSessBool('check-sess-b-enabled', (v) => ctx.getSessionConfig().sessionB.enabled = v);
    bindSessBool('check-sess-b-range', (v) => ctx.getSessionConfig().sessionB.range = v);
    bindSessText('input-sess-b-name', (v) => ctx.getSessionConfig().sessionB.name = v);
    bindSessText('input-sess-b-hours', (v) => ctx.getSessionConfig().sessionB.hours = v);
    bindSessSwatch('input-sess-b-color', () => ctx.getSessionConfig().sessionB.color, (c) => {
        ctx.getSessionConfig().sessionB.color = c;
    });

    bindSessBool('check-sess-c-enabled', (v) => ctx.getSessionConfig().sessionC.enabled = v);
    bindSessBool('check-sess-c-range', (v) => ctx.getSessionConfig().sessionC.range = v);
    bindSessText('input-sess-c-name', (v) => ctx.getSessionConfig().sessionC.name = v);
    bindSessText('input-sess-c-hours', (v) => ctx.getSessionConfig().sessionC.hours = v);
    bindSessSwatch('input-sess-c-color', () => ctx.getSessionConfig().sessionC.color, (c) => {
        ctx.getSessionConfig().sessionC.color = c;
    });

    bindSessBool('check-sess-d-enabled', (v) => ctx.getSessionConfig().sessionD.enabled = v);
    bindSessBool('check-sess-d-range', (v) => ctx.getSessionConfig().sessionD.range = v);
    bindSessText('input-sess-d-name', (v) => ctx.getSessionConfig().sessionD.name = v);
    bindSessText('input-sess-d-hours', (v) => ctx.getSessionConfig().sessionD.hours = v);
    bindSessSwatch('input-sess-d-color', () => ctx.getSessionConfig().sessionD.color, (c) => {
        ctx.getSessionConfig().sessionD.color = c;
    });

    bindSessBool('check-sess-exchange-tz', (v) => {
        ctx.getSessionConfig().exchangeTimezone = v;
        const selOffset = document.getElementById('select-sess-tz-offset') as HTMLSelectElement | null;
        if (selOffset) selOffset.style.opacity = v ? '0.6' : '1.0';
    });
    document.getElementById('select-sess-tz-offset')?.addEventListener('change', (e) => {
        ctx.ensureSessionConfig();
        ctx.getSessionConfig().timezoneOffset = parseInt((e.target as HTMLSelectElement).value, 10) || 0;
        const chkExchange = document.getElementById('check-sess-exchange-tz') as HTMLInputElement | null;
        if (chkExchange && chkExchange.checked) {
            chkExchange.checked = false;
            ctx.getSessionConfig().exchangeTimezone = false;
        }
        const selOffset = document.getElementById('select-sess-tz-offset') as HTMLSelectElement | null;
        if (selOffset) selOffset.style.opacity = '1.0';
        ctx.syncSessions();
        ctx.saveWorkspace();
    });

    // Ranges Settings
    bindSessNum('input-sess-range-transparency', (v) => ctx.getSessionConfig().rangeTransparency = v);
    bindSessBool('check-sess-range-outline', (v) => ctx.getSessionConfig().rangeOutline = v);
    bindSessBool('check-sess-range-label', (v) => ctx.getSessionConfig().rangeLabel = v);
    bindSessBool('check-sess-end-time', (v) => ctx.getSessionConfig().showEndTime = v);
    bindSessBool('check-sess-range-mean', (v) => ctx.getSessionConfig().showMean = v);

    // Opening & Breakout (ORB) Controls
    bindSessBool('check-sess-highlight-open', (v) => ctx.getSessionConfig().highlightOpen = v);
    document.getElementById('select-sess-open-window')?.addEventListener('change', (e) => {
        ctx.ensureSessionConfig();
        ctx.getSessionConfig().openWindowDuration = parseInt((e.target as HTMLSelectElement).value, 10) || 15;
        ctx.syncSessions();
        ctx.saveWorkspace();
    });
    bindSessBool('check-sess-orb-lines', (v) => ctx.getSessionConfig().showOpeningRange = v);
    bindSessBool('check-sess-pre-open', (v) => ctx.getSessionConfig().showPreOpenZone = v);
    bindSessBool('check-sess-end-on-next-open', (v) => ctx.getSessionConfig().endOnNextOpen = v);
    bindSessBool('check-sess-open-bell-line', (v) => ctx.getSessionConfig().showOpenBellLine = v);

    // Bind Clock Controls
    document.getElementById('check-clock-enabled')?.addEventListener('change', (e) => {
        ctx.getClockConfig().enabled = (e.target as HTMLInputElement).checked;
        ctx.syncClock();
        ctx.saveWorkspace();
    });
    document.getElementById('select-clock-primary')?.addEventListener('change', (e) => {
        ctx.getClockConfig().primaryTz = (e.target as HTMLSelectElement).value;
        ctx.syncClock();
        ctx.saveWorkspace();
    });
    document.getElementById('select-clock-secondary')?.addEventListener('change', (e) => {
        ctx.getClockConfig().secondaryTz = (e.target as HTMLSelectElement).value;
        ctx.syncClock();
        ctx.saveWorkspace();
    });

    // Bind Period & Day of Week Separator Controls
    const bindSepCheck = (id: string, key: string) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            ctx.getSeparatorConfig()[key] = (e.target as HTMLInputElement).checked;
            ctx.syncSeparators();
            ctx.saveWorkspace();
        });
    };
    bindSepCheck('check-separator-enabled', 'enabled');
    bindSepCheck('check-separator-dow', 'showDOW');
    bindSepCheck('check-separator-day', 'showDay');
    bindSepCheck('check-separator-4h', 'show4H');
    bindSepCheck('check-separator-1h', 'show1H');
    bindSepCheck('check-separator-future', 'showFuture');

    const bindSepNumber = (id: string, key: string, minVal = 0) => {
        document.getElementById(id)?.addEventListener('input', (e) => {
            const val = parseFloat((e.target as HTMLInputElement).value);
            if (!isNaN(val)) {
                ctx.getSeparatorConfig()[key] = Math.max(minVal, val);
                ctx.syncSeparators();
                ctx.saveWorkspace();
            }
        });
    };
    bindSepNumber('input-separator-dow-offset', 'dowVerticalOffset', 0);

    const bindSepSelect = (id: string, key: string) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            ctx.getSeparatorConfig()[key] = (e.target as HTMLSelectElement).value;
            ctx.syncSeparators();
            ctx.saveWorkspace();
        });
    };
    bindSepSelect('select-separator-dow-position', 'dowPosition');
    bindSepSelect('select-separator-day-style', 'lineStyle');
    bindSepSelect('select-separator-4h-style', 'lineStyle4H');
    bindSepSelect('select-separator-1h-style', 'lineStyle1H');

    const bindSepSwatch = (btnId: string, configKey: string) => {
        const btn = document.getElementById(btnId);
        if (!btn) return;
        btn.addEventListener('click', () => {
            const currentHex = ctx.getSeparatorConfig()[configKey] || '#FFFFFF';
            colorPicker.open({
                anchorElement: btn,
                initialColor: currentHex,
                showOpacity: true,
                onChange: (res) => {
                    const aHex = Math.round(res.opacity * 255).toString(16).padStart(2, '0');
                    const fullHex = `${res.color.slice(0, 7)}${aHex}`.toUpperCase();
                    btn.dataset.color = fullHex;
                    btn.style.backgroundColor = fullHex;
                    ctx.getSeparatorConfig()[configKey] = fullHex;
                    ctx.syncSeparators();
                    ctx.saveWorkspace();
                }
            });
        });
    };
    bindSepSwatch('input-separator-dow-color', 'dowColor');
    bindSepSwatch('input-separator-day-color', 'lineColor');
    bindSepSwatch('input-separator-4h-color', 'lineColor4H');
    bindSepSwatch('input-separator-1h-color', 'lineColor1H');

    // Bind Data Limit Dropdowns
    document.querySelectorAll('.data-limit-select').forEach(select => {
        select.addEventListener('change', (e) => {
            const el = e.target as HTMLSelectElement;
            ctx.getDataLimits()[el.id] = parseInt(el.value, 10);
            ctx.triggerAutoSave();
        });
    });

    // Advanced Grid Swatch
    const btnGrid = document.getElementById('input-grid-color');
    if (btnGrid) {
        btnGrid.addEventListener('click', () => {
            const current = themeManager.getTheme();
            colorPicker.open({
                anchorElement: btnGrid,
                initialColor: btnGrid.dataset.color || current.gridLines,
                initialThickness: current.gridThickness || 1,
                initialStyle: current.gridStyle || 'solid',
                showOpacity: true,
                showStrokeOptions: true,
                onChange: (res) => {
                    const aHex = Math.round(res.opacity * 255).toString(16).padStart(2, '0');
                    const fullHex = `${res.color.slice(0, 7)}${aHex}`.toUpperCase();
                    btnGrid.dataset.color = fullHex;
                    btnGrid.style.backgroundColor = fullHex;
                    themeManager.updateColor('gridLines', fullHex);
                    if (res.thickness) themeManager.updateColor('gridThickness' as any, res.thickness as any);
                    if (res.style) themeManager.updateColor('gridStyle' as any, res.style as any);
                    ctx.getCharts().forEach((c) => { c.isDirty = true; });
                }
            });
        });
    }

    const selectCrosshair = document.getElementById('select-crosshair-style') as HTMLSelectElement | null;
    selectCrosshair?.addEventListener('change', (e) => {
        const style = (e.target as HTMLSelectElement).value as LineStyle;
        ctx.getCharts().forEach((c) => {
            c.renderer.crosshairStyle = style;
            c.isDirty = true;
        });
        themeManager.updateColor('crosshairLineStyle', style as any);
    });

    const selectLivePrice = document.getElementById('select-live-price-style') as HTMLSelectElement | null;
    selectLivePrice?.addEventListener('change', (e) => {
        const style = (e.target as HTMLSelectElement).value as LineStyle;
        ctx.getCharts().forEach((c) => {
            c.renderer.livePriceStyle = style;
            c.isDirty = true;
        });
        themeManager.updateColor('livePriceLineStyle', style as any);
    });

    const selectMainLineWidth = document.getElementById('select-main-line-width') as HTMLSelectElement | null;
    selectMainLineWidth?.addEventListener('change', (e) => {
        const width = parseInt((e.target as HTMLSelectElement).value, 10);
        ctx.getCharts().forEach((c) => {
            c.renderer.mainLineWidth = width;
            c.isDirty = true;
        });
    });

    // Dynamic Theme Mode Listeners (Options A - D)
    document.getElementById('select-dynamic-theme-mode')?.addEventListener('change', (e) => {
        const mode = (e.target as HTMLSelectElement).value as any;
        themeManager.setDynamicConfig({ mode });
        syncModalInputs();
    });
    document.getElementById('select-day-theme')?.addEventListener('change', (e) => {
        const dayThemeId = (e.target as HTMLSelectElement).value;
        themeManager.setDynamicConfig({ dayThemeId });
        syncModalInputs();
    });
    document.getElementById('select-night-theme')?.addEventListener('change', (e) => {
        const nightThemeId = (e.target as HTMLSelectElement).value;
        themeManager.setDynamicConfig({ nightThemeId });
        syncModalInputs();
    });
    document.getElementById('input-day-start-hour')?.addEventListener('change', (e) => {
        const val = parseInt((e.target as HTMLInputElement).value, 10);
        if (!isNaN(val) && val >= 0 && val <= 23) {
            themeManager.setDynamicConfig({ dayStartHour: val });
            syncModalInputs();
        }
    });
    document.getElementById('input-night-start-hour')?.addEventListener('change', (e) => {
        const val = parseInt((e.target as HTMLInputElement).value, 10);
        if (!isNaN(val) && val >= 0 && val <= 23) {
            themeManager.setDynamicConfig({ nightStartHour: val });
            syncModalInputs();
        }
    });
    document.querySelectorAll('input[name="accent-source"]').forEach((radio) => {
        radio.addEventListener('change', (e) => {
            const src = (e.target as HTMLInputElement).value as AccentSource;
            themeManager.setAccentSource(src);
        });
    });

    // FPS Limit Listener
    const selectFPS = document.getElementById('select-fps-limit') as HTMLSelectElement | null;
    selectFPS?.addEventListener('change', (e) => {
        const newFps = parseInt((e.target as HTMLSelectElement).value, 10);
        if (newFps > 0) {
            ctx.setTargetFPS(newFps);
            ctx.triggerAutoSave();
        }
    });

    // Toolbar Dock Selector
    const selectDock = document.getElementById('select-toolbar-dock') as HTMLSelectElement | null;
    selectDock?.addEventListener('change', (e) => {
        ctx.setToolbarDockMode((e.target as HTMLSelectElement).value as 'free' | 'top');
        ctx.updateToolbarDock();
        ctx.triggerAutoSave();
    });

    // Auto Center Toolbar button
    const btnCenterToolbar = document.getElementById('btn-center-toolbar');
    btnCenterToolbar?.addEventListener('click', () => {
        ctx.clearToolbarCustomPos();
        ctx.autoCenterToolbar(true);
        ctx.triggerAutoSave();
        const originalText = btnCenterToolbar.textContent;
        btnCenterToolbar.textContent = '✓ Centered!';
        setTimeout(() => { btnCenterToolbar.textContent = originalText; }, 1200);
    });

    // Toolbar Visibility (Auto Hide vs Always Visible)
    const selectVis = document.getElementById('select-toolbar-visibility') as HTMLSelectElement | null;
    const checkAutoToolbar = document.getElementById('check-autohide-toolbar') as HTMLInputElement | null;
    const setToolbarVisibilityMode = (mode: 'autohide' | 'always') => {
        ctx.setToolbarVisibility(mode);
        if (selectVis) selectVis.value = mode;
        if (checkAutoToolbar) checkAutoToolbar.checked = (mode === 'autohide');
        ctx.updateToolbarVisibility();
        ctx.triggerAutoSave();
    };
    selectVis?.addEventListener('change', (e) => {
        setToolbarVisibilityMode((e.target as HTMLSelectElement).value as 'autohide' | 'always');
    });
    checkAutoToolbar?.addEventListener('change', (e) => {
        setToolbarVisibilityMode((e.target as HTMLInputElement).checked ? 'autohide' : 'always');
    });

    const selectTopBar = document.getElementById('select-topbar-display') as HTMLSelectElement | null;
    selectTopBar?.addEventListener('change', (e) => {
        ctx.setTopBarDisplayMode((e.target as HTMLSelectElement).value as 'change' | 'none');
        ctx.syncTopBar();
        ctx.triggerAutoSave();
    });

    document.getElementById('check-paint-hud')?.addEventListener('change', (e) => {
        ctx.setShowPaintFpsHud((e.target as HTMLInputElement).checked);
        ctx.updateHudVisibility();
        ctx.triggerAutoSave();
    });
    document.getElementById('check-paint-log')?.addEventListener('change', (e) => {
        ctx.setLogPaintFps((e.target as HTMLInputElement).checked);
        ctx.triggerAutoSave();
    });

    // Bind Candle Tab HTF & Auto-Peek Controls
    const selCandleHtf = document.getElementById('select-candle-htf-timeframe') as HTMLSelectElement | null;
    const rowCandleHtfCustom = document.getElementById('row-candle-htf-custom');
    const inpCandleCustomMins = document.getElementById('input-candle-htf-custom-mins') as HTMLInputElement | null;
    const selCandleAutoPeekCadence = document.getElementById('select-candle-auto-peek-cadence') as HTMLSelectElement | null;
    const rowCandleAutoPeekCustom = document.getElementById('row-candle-autopeek-custom');
    const inpCandleAutoPeekCustomVal = document.getElementById('input-candle-autopeek-custom-val') as HTMLInputElement | null;
    const lblCandleAutoPeekUnit = document.getElementById('label-candle-autopeek-unit');
    const selCandlePeekDur = document.getElementById('select-candle-peek-duration') as HTMLSelectElement | null;
    const chkCandleWicks = document.getElementById('check-candle-htf-wicks') as HTMLInputElement | null;
    const chkCandleShowHtfHud = document.getElementById('check-candle-show-htf-hud') as HTMLInputElement | null;
    const rangeCandleOpacity = document.getElementById('range-candle-htf-opacity') as HTMLInputElement | null;
    const lblCandleOpacity = document.getElementById('label-candle-htf-opacity');
    const btnCandlePeekNow = document.getElementById('btn-candle-peek-now');

    selCandleHtf?.addEventListener('change', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        const val = selCandleHtf.value;
        if (rowCandleHtfCustom) rowCandleHtfCustom.style.display = val === 'Custom' ? 'flex' : 'none';
        const customMins = inpCandleCustomMins ? parseInt(inpCandleCustomMins.value, 10) || 60 : 60;
        chart.setCandleHtfTimeframe(val, customMins);
        syncModalInputs();
        ctx.triggerAutoSave();
    });
    inpCandleCustomMins?.addEventListener('input', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        const mins = parseInt(inpCandleCustomMins.value, 10) || 60;
        chart.candleHtfCustomMins = mins;
        if (chart.candleHtfTimeframe === 'Custom') {
            chart.setCandleHtfTimeframe('Custom', mins);
        }
        syncModalInputs();
        ctx.triggerAutoSave();
    });
    selCandleAutoPeekCadence?.addEventListener('change', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        const cadence = selCandleAutoPeekCadence.value;
        chart.autoPeekCadence = cadence;
        chart.autoPeekOnClose = cadence !== 'off';
        if (rowCandleAutoPeekCustom) {
            const isCust = cadence === 'custom_m' || cadence === 'custom_h';
            rowCandleAutoPeekCustom.style.display = isCust ? 'flex' : 'none';
            if (lblCandleAutoPeekUnit) lblCandleAutoPeekUnit.textContent = cadence === 'custom_h' ? 'hours' : 'mins';
        }
        chart.updateHtfOverlayControl();
        ctx.triggerAutoSave();
    });
    inpCandleAutoPeekCustomVal?.addEventListener('input', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        const val = parseInt(inpCandleAutoPeekCustomVal.value, 10) || 5;
        chart.autoPeekCustomValue = Math.max(1, Math.min(1440, val));
        chart.updateHtfOverlayControl();
        ctx.triggerAutoSave();
    });
    selCandlePeekDur?.addEventListener('change', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        const dur = parseInt(selCandlePeekDur.value, 10) || 30;
        chart.htfOverlayDurationSec = Math.max(5, Math.min(120, dur));
        chart.updateHtfOverlayControl();
        ctx.triggerAutoSave();
    });
    chkCandleWicks?.addEventListener('change', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        chart.showHtfWicks = chkCandleWicks.checked;
        chart.renderer.forceNextRender = true;
        chart.renderer.isHistoricalDirty = true;
        chart.isDirty = true;
        ctx.triggerAutoSave();
    });
    chkCandleShowHtfHud?.addEventListener('change', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        chart.showHtfOverlayHud = chkCandleShowHtfHud.checked;
        chart.updateHtfOverlayControl();
        ctx.triggerAutoSave();
    });
    rangeCandleOpacity?.addEventListener('input', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        const val = parseInt(rangeCandleOpacity.value, 10) || 85;
        if (lblCandleOpacity) lblCandleOpacity.textContent = `${val}%`;
        chart.htfCandleOpacity = val / 100;
        chart.renderer.forceNextRender = true;
        chart.renderer.isHistoricalDirty = true;
        chart.isDirty = true;
        ctx.triggerAutoSave();
    });
    btnCandlePeekNow?.addEventListener('click', () => {
        const chart = ctx.getActiveChart();
        if (!chart) return;
        if (modalSettings) modalSettings.close();
        chart.startHtfOverlay(chart.htfOverlayDurationSec);
    });

    // Workspace Reset
    document.getElementById('btn-reset-workspace')?.addEventListener('click', async () => {
        if (await ctx.confirmAction('Reset Workspace', 'Are you sure you want to reset your workspace? All custom layouts and indicators will be lost forever.')) {
            localStorage.removeItem('ecochart_workspace_v1');
            window.location.reload();
        }
    });

    // Workspace Export
    document.getElementById('btn-export-workspace')?.addEventListener('click', () => {
        ctx.saveWorkspace();
        const raw = localStorage.getItem('ecochart_workspace_v1');
        if (raw) {
            const blob = new Blob([raw], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `ecochart_workspace_${new Date().toISOString().slice(0, 10)}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        } else {
            alert('No workspace data found to export.');
        }
    });

    // Workspace Import
    const btnImportWorkspace = document.getElementById('btn-import-workspace');
    const inputImportWorkspace = document.getElementById('input-import-workspace') as HTMLInputElement | null;
    btnImportWorkspace?.addEventListener('click', () => {
        inputImportWorkspace?.click();
    });
    inputImportWorkspace?.addEventListener('change', (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                const content = event.target?.result as string;
                const json = JSON.parse(content);
                if (json && json.version && json.panes) {
                    localStorage.setItem('ecochart_workspace_v1', content);
                    window.location.reload();
                } else {
                    alert('Invalid workspace file format.');
                }
            } catch {
                alert('Failed to parse JSON file.');
            }
            inputImportWorkspace.value = '';
        };
        reader.readAsText(file);
    });

    const closeSettings = () => {
        const checkNav = document.getElementById('check-show-nav') as HTMLInputElement | null;
        const checkAutoHide = document.getElementById('check-autohide-nav') as HTMLInputElement | null;

        if (checkAutoHide) {
            ctx.setIsAutoHideNav(checkAutoHide.checked);
            ctx.getCharts().forEach((c) => {
                if (!ctx.getIsAutoHideNav()) {
                    c.showNavBar();
                } else {
                    c.hideNavBar();
                }
            });
        }
        if (checkNav) {
            document.querySelectorAll('.pane-nav-bar').forEach((bar) => {
                (bar as HTMLElement).style.display = checkNav.checked ? 'flex' : 'none';
            });
        }
        const checkSync = document.getElementById('check-sync-crosshair') as HTMLInputElement | null;
        if (checkSync) {
            ctx.setIsCrosshairSyncEnabled(checkSync.checked);
            if (!ctx.getIsCrosshairSyncEnabled()) {
                ctx.broadcastCrosshair(null, null as any);
            }
        }
        const selVis = document.getElementById('select-toolbar-visibility') as HTMLSelectElement | null;
        if (selVis) {
            ctx.setToolbarVisibility(selVis.value as 'autohide' | 'always');
            ctx.updateToolbarVisibility();
        }
        colorPicker.close();
        modalSettings?.close();
        ctx.saveWorkspace();
    };
    btnCloseSettings?.addEventListener('click', closeSettings);
    btnModalCloseX?.addEventListener('click', closeSettings);

    const openSettings = (tab?: 'workspace') => {
        syncModalInputs();
        if (tab === 'workspace') {
            activateTab('workspace');
        } else {
            const fpsEl = document.getElementById('select-fps-limit') as HTMLSelectElement | null;
            if (fpsEl) fpsEl.value = ctx.getTargetFPS().toString();
            const checkSync = document.getElementById('check-sync-crosshair') as HTMLInputElement | null;
            if (checkSync) checkSync.checked = ctx.getIsCrosshairSyncEnabled();
            const checkPaintHud = document.getElementById('check-paint-hud') as HTMLInputElement | null;
            if (checkPaintHud) checkPaintHud.checked = ctx.getShowPaintFpsHud();
            const checkPaintLog = document.getElementById('check-paint-log') as HTMLInputElement | null;
            if (checkPaintLog) checkPaintLog.checked = ctx.getLogPaintFps();
        }
        if (modalSettings && !modalSettings.open) {
            modalSettings.showModal();
        }
    };

    cachedController = { syncModalInputs, openSettings };
    return cachedController;
}
