import { DataStore } from './data/DataStore';
import { BinanceClient } from './network/BinanceClient';
import { ChartRenderer, type ResampledHtfBar } from './renderer/ChartRenderer';
import { themeManager } from './theme/ThemeManager';
import { colorPicker } from './ui/ColorPicker';
import { IndicatorManager } from './indicators/IndicatorManager';
import {
    PeriodSeparatorIndicator,
    MarketSessionsIndicator
} from './indicators/plugins';

import { DrawingManager, type ToolType } from './tools/DrawingManager';
import { IndicatorRegistry, type SavedIndicatorState } from './indicators/IndicatorRegistry';
import { PriceAxisRenderer } from './renderer/PriceAxisRenderer';
import { TimeAxisRenderer } from './renderer/TimeAxisRenderer';
import { favoritesManager } from './data/FavoritesManager';
import { DataWorkerClient } from './workers/DataWorkerClient';
import { TimeframeResampler } from './data/TimeframeResampler';
import { INDICATOR_CATALOG } from './indicators/IndicatorCatalog';
export { alertManager } from './alerts/AlertManager';
import { AlertUI } from './alerts/AlertUI';
export { INDICATOR_CATALOG };

export async function runAllChronosV5VerificationSuites(
    suitesOverride?: ReadonlyArray<readonly [string, () => boolean | Promise<boolean>]>
): Promise<boolean> {
    const [{ runSequentialVerificationSuites }, suites] = await Promise.all([
        import('./data/VerificationRunner'),
        suitesOverride
            ? Promise.resolve(suitesOverride)
            : Promise.resolve([
                ['Shared ML1_CONFIG_D features', async () => (await import('./test/phase1-v6-acceptance')).runPhase1V6AcceptanceTests()],
                ['Shared 3m/5m MTF', async () => (await import('./test/phase2-v4-mtf-acceptance')).runPhase2V4MTFAcceptanceTests()],
                ['Shared PHL/DTFX teachers', async () => (await import('./test/phase3-v4-teachers-acceptance')).runPhase3V4TeachersAcceptanceTests()],
                ['V5 Phase A', async () => (await import('./test/phaseA-v5-dtfx-acceptance')).runPhaseAV5DtfxAcceptanceTests()],
                ['V5 Phase B', async () => (await import('./test/phaseB-v5-phl-acceptance')).runPhaseBV5PhlAcceptanceTests()],
                ['V5 Step 3A', async () => (await import('./test/phaseD-v5-pipeline-censoring-acceptance')).runPhaseDV5Step3AAcceptanceTests()],
                ['V5.1 Stage A', async () => (await import('./test/phaseE-v51-stageA-contract-acceptance')).runPhaseEV51StageAContractAcceptanceTests()],
                ['V5.1 Stage B Part 1', async () => (await import('./test/phaseA-v51-mitigation-acceptance')).runPhaseAV51MitigationAcceptanceTests()],
                ['V5.1 Stage B Part 2', async () => (await import('./test/phaseE-v51-export-acceptance')).runPhaseEV51ExportAcceptanceTests()],
                ['V5.1 Stage C (Chart)', async () => (await import('./test/phaseC-v5-chart-acceptance')).runPhaseCV5ChartAcceptanceTests()],
                ['V5.1 Stage D (Integration)', async () => (await import('./test/phaseF-v51-integration-acceptance')).runPhaseFV51IntegrationAcceptanceTests()],
                ['V5.1 Phase G (Catalog Companion Split)', async () => (await import('./test/phaseG-catalog-split-export-acceptance')).runPhaseGCatalogSplitExportAcceptanceTests()],
                ['Strict CBC Wave', async () => {
                    (await import('./test/strict-cbc-wave-acceptance')).runStrictCBCWaveAcceptanceTests();
                    return true;
                }]
            ] as ReadonlyArray<readonly [string, () => boolean | Promise<boolean>]>)
    ]);
    const res = await runSequentialVerificationSuites(suites);
    return res.allPassed;
}

async function runFastVerificationSuites(
    suitesOverride?: ReadonlyArray<readonly [string, () => boolean | Promise<boolean>]>
): Promise<boolean> {
    const [{ runSequentialVerificationSuites }, suites] = await Promise.all([
        import('./data/VerificationRunner'),
        suitesOverride
            ? Promise.resolve(suitesOverride)
            : Promise.resolve([
                ['Teacher Contract (8 Gates)', async () => (await import('./test/teacher-contract-verifier')).runTeacherContractVerificationTests()],
                ['Chronos V5.2 System', async () => (await import('./test/chronos-v52-system-acceptance')).runChronosV52SystemAcceptanceTests()],
                ['V5 Phase C Chart', async () => (await import('./test/phaseC-v5-chart-acceptance')).runPhaseCV5ChartAcceptanceTests()],
                ['Shared ML1_CONFIG_D features', async () => (await import('./test/phase1-v6-acceptance')).runPhase1V6AcceptanceTests()],
                ['Shared 3m/5m MTF', async () => (await import('./test/phase2-v4-mtf-acceptance')).runPhase2V4MTFAcceptanceTests()],
                ['Shared PHL/DTFX teachers', async () => (await import('./test/phase3-v4-teachers-acceptance')).runPhase3V4TeachersAcceptanceTests()],
                ['V5 Phase A', async () => (await import('./test/phaseA-v5-dtfx-acceptance')).runPhaseAV5DtfxAcceptanceTests()],
                ['V5 Phase B', async () => (await import('./test/phaseB-v5-phl-acceptance')).runPhaseBV5PhlAcceptanceTests()],
                ['V5 Step 3A', async () => (await import('./test/phaseD-v5-pipeline-censoring-acceptance')).runPhaseDV5Step3AAcceptanceTests()],
                ['V5.1 Stage A', async () => (await import('./test/phaseE-v51-stageA-contract-acceptance')).runPhaseEV51StageAContractAcceptanceTests()],
                ['V5.1 Stage B Part 1', async () => (await import('./test/phaseA-v51-mitigation-acceptance')).runPhaseAV51MitigationAcceptanceTests()],
                ['V5.1 Phase G (Catalog Companion Split)', async () => (await import('./test/phaseG-catalog-split-export-acceptance')).runPhaseGCatalogSplitExportAcceptanceTests()],
                ['Strict CBC Wave', async () => {
                    (await import('./test/strict-cbc-wave-acceptance')).runStrictCBCWaveAcceptanceTests();
                    return true;
                }]
            ] as ReadonlyArray<readonly [string, () => boolean | Promise<boolean>]>)
    ]);
    const totalStarted = performance.now();
    const timedSuites = suites.map(([name, run]) => [
        name,
        async () => {
            const suiteStarted = performance.now();
            try {
                return await run();
            } finally {
                console.log(`[FastVerificationTiming] ${name}: ${(performance.now() - suiteStarted).toFixed(2)} ms`);
            }
        }
    ] as const);
    const res = await runSequentialVerificationSuites(timedSuites);
    console.log(`[FastVerificationTiming] Total: ${(performance.now() - totalStarted).toFixed(2)} ms`);
    return res.allPassed;
}

export interface SavedPaneState {
    symbol: string;
    timeframe: string;
    chartMode: string;
    isAutoScale: boolean;
    minPrice?: number;
    maxPrice?: number;
    candleHtfTimeframe?: string;
    candleHtfCustomMins?: number;
    autoPeekOnClose?: boolean;
    autoPeekCadence?: string;
    autoPeekCustomValue?: number;
    htfOverlayDurationSec?: number;
    showHtfWicks?: boolean;
    htfCandleOpacity?: number;
    showHtfOverlayHud?: boolean;
    indicators: SavedIndicatorState[];
}

export interface SavedWorkspaceState {
    version: number;
    layout: string;
    activePaneIndex: number;
    targetFPS?: number;
    toolbarDockMode?: 'free' | 'top';
    toolbarVisibility?: 'autohide' | 'always';
    toolbarCustomPos?: { left: number; top: number } | null;
    topBarDisplayMode?: 'change' | 'none';
    isAutoHideNav?: boolean;
    isCrosshairSyncEnabled?: boolean;
    showPaintFpsHud?: boolean;
    logPaintFps?: boolean;
    dataLimits?: Record<string, number>;
    sessionConfig?: any;
    clockConfig?: any;
    separatorConfig?: any;
    favoriteSymbols?: string[];
    onlySaveFavorites?: boolean;
    panes: SavedPaneState[];
}

export class EcoChart {
    public dataStore: DataStore;
    public renderer: ChartRenderer;
    public network: BinanceClient;
    public indicatorManager: IndicatorManager;
    public drawingManager: DrawingManager;
    public isDirty = true;
    public isCrosshairDirty = false;
    public canvas: HTMLCanvasElement; // Backward-compatible alias to chartCanvas
    public chartCanvas!: HTMLCanvasElement;
    public priceCanvas!: HTMLCanvasElement;
    public timeCanvas!: HTMLCanvasElement;
    public cornerBox!: HTMLDivElement;
    public overlayLayer!: HTMLDivElement;
    public priceAxisRenderer!: PriceAxisRenderer;
    public timeAxisRenderer!: TimeAxisRenderer;
    public container: HTMLElement;
    public isRunning = true;
    private themeUnsubscribe: (() => void) | null = null;
    private resizeObserver: ResizeObserver | null = null; // <-- ADDED
    private watchdogTimer: any = null;                   // <-- ADDED
    public requestRender: () => void = () => { };

    private static nextPaneSeq = 1;
    public readonly paneId: string;
    private switchGen = 0;
    public isPendingRestore = false;
    private onIndicatorReady: ((e: Event) => void) | null = null;
    private onKeyDown: ((e: KeyboardEvent) => void) | null = null;
    private lastThemeIsDark: boolean = true;
    private lastWatchdogRecovery = 0;

    // Per-Pane Controls & Legend
    public autoBtn: HTMLButtonElement | null = null;
    public resetBtn: HTMLElement | null = null;
    public navBar: HTMLDivElement | null = null;
    public legendContainer: HTMLDivElement | null = null;
    public paneDrawingToolbar: HTMLDivElement | null = null; // <-- PER-PANE TOOLBAR
    private legendValNodes = new Map<string, HTMLElement>(); // <-- CACHE FOR FAST CROSSHAIR

    // On-Canvas HTF Overlay State & Controls
    public htfOverlayControl: HTMLDivElement | null = null;
    public isHtfOverlayActive = false;
    private htfOverlayTimer: any = null;
    public htfOverlaySecondsRemaining = 0;
    public htfOverlayDurationSec = 30; // 5s to 120s (2m)
    public candleHtfTimeframe: string = 'Off';
    public candleHtfCustomMins: number = 60;
    public autoPeekOnClose: boolean = false;
    public autoPeekCadence: string = 'off'; // 'off' | '1m' | 'custom_m' | '1h' | 'custom_h' | 'htf_close'
    public autoPeekCustomValue: number = 5;
    public showHtfWicks: boolean = true;
    public htfCandleOpacity: number = 0.85;
    public showHtfOverlayHud: boolean = true;
    private lastClosedAutoPeekBucket: number = 0;
    private lastAutoPeekTriggeredBucket: number = 0;

    // Interaction State
    private isDraggingChart = false;
    private isDraggingPriceAxis = false;
    private isDraggingTimeAxis = false;
    private timeAxisAnchorX = 0;
    private timeAxisWorldX = 0;
    private lastMouseX = 0;
    private lastMouseY = 0;
    private isLockedToEdge = true;

    // Mobile Multi-Touch State
    private activeTouches = new Map<number, { x: number; y: number }>();
    private initialPinchDist = 0;
    private initialPinchZoom = 1;

    // Mobile Crosshair State
    private longPressTimeout: any = null;
    private isMobileCrosshairActive = false;
    private touchStartX = 0;
    private touchStartY = 0;
    private touchStartTime = 0;

    // Mobile Touch Drawing State
    public touchDrawingBar: HTMLDivElement | null = null;
    private isTouchDrawingMoved = false;
    private crosshairStartX = 0;
    private crosshairStartY = 0;

    // Active Symbol & Timeframe State
    public currentSymbol = 'BTCUSDT';
    public currentInterval = '1m';
    public currentChangePct = 0;

    constructor(target: string | HTMLElement) {
        const el = typeof target === 'string' ? document.getElementById(target) : target;
        if (!el) throw new Error("Container element not found");
        this.container = el;
        this.container.innerHTML = "";

        // 1. Cell (1, 1): Main Viewport Chart Canvas
        this.chartCanvas = document.createElement('canvas');
        this.chartCanvas.className = 'chart-canvas';
        this.canvas = this.chartCanvas; // Maintain backward compatibility for renderer
        this.container.appendChild(this.chartCanvas);

        // 2. Cell (1, 2): Right Price Axis Canvas (60px)
        this.priceCanvas = document.createElement('canvas');
        this.priceCanvas.className = 'price-axis-canvas';
        this.container.appendChild(this.priceCanvas);

        // 3. Cell (2, 1): Bottom Time Axis Canvas (24px)
        this.timeCanvas = document.createElement('canvas');
        this.timeCanvas.className = 'time-axis-canvas';
        this.container.appendChild(this.timeCanvas);

        // 4. Cell (2, 2): Bottom-Right Corner Box (Houses AUTO button)
        this.cornerBox = document.createElement('div');
        this.cornerBox.className = 'pane-corner-box';
        this.container.appendChild(this.cornerBox);

        // 5. Cell (1, 1): Overlay Container for Legend, Nav Bar, and Toolbar
        this.overlayLayer = document.createElement('div');
        this.overlayLayer.className = 'pane-overlay-layer';
        this.container.appendChild(this.overlayLayer);

        this.paneId = `pane_${EcoChart.nextPaneSeq++}`;
        this.dataStore = new DataStore();
        this.renderer = new ChartRenderer(this.dataStore);
        this.network = new BinanceClient(this.dataStore);
        this.indicatorManager = new IndicatorManager();
        this.indicatorManager.paneId = this.paneId;
        this.indicatorManager.currentInterval = this.currentInterval;
        this.indicatorManager.currentSymbol = this.currentSymbol;
        this.drawingManager = new DrawingManager();
        this.renderer.indicatorManager = this.indicatorManager; // Link reference

        // Initialize dedicated axis renderers
        this.priceAxisRenderer = new PriceAxisRenderer(this.priceCanvas, this.renderer);
        this.timeAxisRenderer = new TimeAxisRenderer(this.timeCanvas, this.renderer);

        // Build per-pane Auto button and Navigation Bar
        this.createPaneControls();

        // Store observer reference for cleanup
        let lastObservedW = 0;
        let lastObservedH = 0;

        this.resizeObserver = new ResizeObserver(() => {
            const chartRect = this.chartCanvas.getBoundingClientRect();
            const newW = Math.round(chartRect.width);
            const newH = Math.round(chartRect.height);

            // Ignore subpixel jitters on Android WebView (prevents infinite 30 FPS loop)
            if (Math.abs(newW - lastObservedW) < 1 && Math.abs(newH - lastObservedH) < 1) {
                return;
            }

            if (newW > 0 && newH > 0) {
                lastObservedW = newW;
                lastObservedH = newH;
                if (this.renderer.app && this.renderer.app.renderer) {
                    this.renderer.resize(newW, newH);
                    this.isDirty = true;
                    this.priceAxisRenderer.render();
                    this.timeAxisRenderer.render();
                }
            }
        });
        this.resizeObserver.observe(this.container);

        // Listen for Web Worker math completions (scoped to this pane when detail.paneId is provided)
        this.onIndicatorReady = (e: Event) => {
            if (!this.isRunning) return;
            const detailPaneId = (e as CustomEvent)?.detail?.paneId;
            if (detailPaneId && detailPaneId !== this.paneId) return;
            this.renderer.forceNextRender = true;
            this.isDirty = true;
        };
        window.addEventListener('ecochart-indicator-ready', this.onIndicatorReady);

        // Initialize the tracking variable
        this.lastThemeIsDark = themeManager.getTheme().isDark;

        this.themeUnsubscribe = themeManager.subscribe((theme) => {
            this.renderer.applyTheme(theme);
            const accent = themeManager.getResolvedAccentColor();

            if (this.autoBtn) {
                this.autoBtn.style.color = this.renderer.isAutoScale ? accent : 'var(--chart-text, #787B86)';
            }
            if (this.resetBtn) {
                this.resetBtn.style.color = accent;
            }

            //// ---> 2. CHECK FOR LIGHT/DARK TRANSITION <---
            if (theme.isDark !== this.lastThemeIsDark) {
                this.lastThemeIsDark = theme.isDark;
                const drawingsChanged = this.drawingManager.adaptDrawingsToTheme(theme.isDark);
                if (drawingsChanged) {
                    WorkspaceManager.triggerAutoSave();
                }
            }

            this.updateLegend();
            this.renderer.forceNextRender = true;
            this.isDirty = true;
        });

        this.setupInteractions();
    }

    public showNavBar() {
        if (this.navBar) {
            this.navBar.style.opacity = '1';
            this.navBar.style.pointerEvents = 'auto';
            this.navBar.style.transform = 'translateX(-50%) translateY(0)';
        }
    }

    public hideNavBar() {
        if (this.navBar) {
            this.navBar.style.opacity = '0';
            this.navBar.style.pointerEvents = 'none';
            this.navBar.style.transform = 'translateX(-50%) translateY(6px)';
        }
    }

    public handleWakeup() {
        this.renderer.forceNextRender = true;
        this.isDirty = true;
        this.priceAxisRenderer.render();
        this.timeAxisRenderer.render();
        this.network.handleWakeup();
    }

    private createPaneControls() {
        const accent = themeManager.getResolvedAccentColor();

        // 1. Interactive On-Chart Legend (Top-Left of this pane)
        this.legendContainer = document.createElement('div');
        this.legendContainer.className = 'chart-legend';
        this.legendContainer.style.opacity = '0.15';
        this.legendContainer.style.transition = 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1)';
        this.overlayLayer.appendChild(this.legendContainer);

        // 2. Auto-fit button permanently docked in the 60x24 corner box
        this.autoBtn = document.createElement('button');
        this.autoBtn.textContent = 'AUTO';
        this.autoBtn.title = 'Auto-fit scale';
        this.autoBtn.style.cssText = `
            background: transparent;
            color: ${this.renderer.isAutoScale ? accent : 'var(--chart-text, #787B86)'};
            border: none; border-radius: 3px;
            font-size: 11px; font-weight: 700; padding: 2px 6px; cursor: pointer;
            user-select: none; text-transform: uppercase; width: 100%; height: 100%;
            display: flex; align-items: center; justify-content: center;
        `;
        this.autoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            WorkspaceManager.setActiveChart(this);
            this.toggleAutoScale();
        });
        this.cornerBox.appendChild(this.autoBtn);

        // 3. Floating navigation bar for this pane
        this.navBar = document.createElement('div');
        this.navBar.className = 'pane-nav-bar';
        this.navBar.style.cssText = `
            position: absolute; bottom: 12px; left: 50%; transform: translateX(-50%);
            display: flex; gap: 4px; z-index: 5; user-select: none;
            background: var(--chart-panel-bg, #1e222d);
            border: 1px solid var(--chart-grid, #2A2E39);
            border-radius: 6px; padding: 3px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.4);
            transition: opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), transform 0.2s cubic-bezier(0.4, 0, 0.2, 1);
        `;

        this.navBar.innerHTML = `
            <button class="nav-btn nav-btn-out" title="Zoom Out">−</button>
            <button class="nav-btn nav-btn-in" title="Zoom In">+</button>
            <button class="nav-btn nav-btn-left" title="Scroll Left">‹</button>
            <button class="nav-btn nav-btn-right" title="Scroll Right">›</button>
            <button class="nav-btn nav-btn-reset" title="Reset / Jump to Live" style="color: ${accent};">↺</button>
        `;

        this.navBar.addEventListener('click', (e) => {
            e.stopPropagation();
            WorkspaceManager.setActiveChart(this);
        });

        this.navBar.querySelector('.nav-btn-out')?.addEventListener('click', () => this.zoomAtCenter(0.8));
        this.navBar.querySelector('.nav-btn-in')?.addEventListener('click', () => this.zoomAtCenter(1.25));
        this.navBar.querySelector('.nav-btn-left')?.addEventListener('click', () => this.scrollHorizontal(-250));
        this.navBar.querySelector('.nav-btn-right')?.addEventListener('click', () => this.scrollHorizontal(250));
        this.navBar.querySelector('.nav-btn-reset')?.addEventListener('click', () => this.jumpToLive());

        this.resetBtn = this.navBar.querySelector('.nav-btn-reset');
        this.overlayLayer.appendChild(this.navBar);

        // Hide initially if auto-hide is enabled
        // 4. Per-Pane Docked Drawing Toolbar (Top Center)
        this.paneDrawingToolbar = document.createElement('div');
        this.paneDrawingToolbar.className = 'pane-drawing-toolbar';
        this.paneDrawingToolbar.style.cssText = `
            position: absolute; top: 10px; left: 50%; transform: translateX(-50%);
            display: ${WorkspaceManager.toolbarDockMode === 'top' ? 'flex' : 'none'}; flex-direction: row; gap: 4px; z-index: 5; user-select: none;
            background: var(--chart-panel-bg, #1e222d); border: 1px solid var(--chart-grid, #363A45);
            border-radius: 6px; padding: 4px; box-shadow: 0 4px 12px rgba(0,0,0,0.4);
            opacity: ${WorkspaceManager.toolbarVisibility === 'always' ? '1' : '0.15'}; transition: opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1);
        `;

        // Simplified robust flat UI for per-pane docks
        this.paneDrawingToolbar.innerHTML = `
            <button class="dt-btn active" data-action="cursor" title="Cursor">🖱️</button>
            <div style="width: 1px; background: var(--chart-grid, #2A2E39); margin: 2px 0;"></div>
            <button class="dt-btn" data-action="trendline" title="Trendline">📉</button>
            <button class="dt-btn" data-action="hray" title="Horizontal Ray">➖</button>
            <button class="dt-btn" data-action="vline" title="Vertical Line">⏸</button>
            <button class="dt-btn" data-action="rect" title="Rectangle">▭</button>
            <button class="dt-btn" data-action="fib" title="Fibonacci">📏</button>
            <button class="dt-btn" data-action="prange" title="Price Range">↕️</button>
            <button class="dt-btn" data-action="text" title="Text Tool" style="font-weight: bold; font-family: serif;">T</button>
            <div style="width: 1px; background: var(--chart-grid, #2A2E39); margin: 2px 0;"></div>
            <button class="dt-btn active" data-action="magnet" title="Magnet Mode">🧲</button>
            <button class="dt-btn" data-action="hide" title="Toggle Drawings">👁️</button>
            <button class="dt-btn" data-action="trash" title="Clear Drawings">🗑️</button>
        `;

        // Prevent canvas panning when clicking tools
        this.paneDrawingToolbar.addEventListener('pointerdown', (e) => e.stopPropagation());
        this.paneDrawingToolbar.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });

        this.paneDrawingToolbar.querySelectorAll('.dt-btn').forEach((b) => {
            const btn = b as HTMLElement;
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                WorkspaceManager.setActiveChart(this);
                const action = btn.dataset.action;

                if (action === 'cursor') this.cancelDrawingTool();
                else if (['trendline', 'hray', 'vline', 'rect', 'fib', 'prange', 'text'].includes(action!)) {
                    this.startDrawingTool(action as any);
                } else if (action === 'magnet') {
                    this.drawingManager.isMagnetEnabled = !this.drawingManager.isMagnetEnabled;
                    this.renderer.isMagnetEnabled = this.drawingManager.isMagnetEnabled;
                    btn.classList.toggle('active', this.drawingManager.isMagnetEnabled);
                } else if (action === 'hide') {
                    this.drawingManager.isVisible = !this.drawingManager.isVisible;
                    this.isDirty = true;
                    btn.classList.toggle('active', !this.drawingManager.isVisible);
                } else if (action === 'trash') {
                    if (await WorkspaceManager.confirmAction('Clear Drawings', 'Are you sure you want to remove all drawings from this chart?')) {
                        this.drawingManager.drawings = [];
                        this.drawingManager.currentDrawing = null;
                        this.isDirty = true;
                        WorkspaceManager.triggerAutoSave();
                    }
                }

                // Visually toggle active drawing tool
                if (['cursor', 'trendline', 'hray', 'vline', 'rect', 'fib', 'prange', 'text'].includes(action!)) {
                    this.paneDrawingToolbar!.querySelectorAll('.dt-btn[data-action]').forEach(other => {
                        if (['cursor', 'trendline', 'hray', 'vline', 'rect', 'fib', 'prange', 'text'].includes((other as HTMLElement).dataset.action!)) {
                            other.classList.remove('active');
                        }
                    });
                    btn.classList.add('active');
                }
            });
        });

        this.overlayLayer.appendChild(this.paneDrawingToolbar);

        // 5. On-Canvas HTF Overlay Control (Top-Right of this pane)
        this.createHtfOverlayControl();

        if (WorkspaceManager.isAutoHideNav) this.hideNavBar();

        // Proximity detection: Show Nav Bar, Legend, and Per-Pane Dock
        this.container.addEventListener('pointermove', (e) => {
            const rect = this.container.getBoundingClientRect();
            const distFromBottom = rect.bottom - e.clientY;
            const distFromTop = e.clientY - rect.top;
            const distFromLeft = e.clientX - rect.left;
            const distFromCenterX = Math.abs(e.clientX - (rect.left + rect.width / 2));

            if (this.navBar && WorkspaceManager.isAutoHideNav) {
                if (distFromBottom >= 0 && distFromBottom <= 120 && distFromCenterX <= 180) this.showNavBar();
                else this.hideNavBar();
            }

            if (this.legendContainer) {
                if (distFromTop >= 0 && distFromTop <= 180 && distFromLeft >= 0 && distFromLeft <= 300) this.legendContainer.style.opacity = '1';
                else this.legendContainer.style.opacity = '0.15';
            }

            if (this.paneDrawingToolbar && WorkspaceManager.toolbarDockMode === 'top') {
                if (WorkspaceManager.toolbarVisibility === 'always') {
                    this.paneDrawingToolbar.style.opacity = '1';
                } else if (distFromTop >= 0 && distFromTop <= 60 && distFromCenterX <= 220) {
                    this.paneDrawingToolbar.style.opacity = '1';
                } else {
                    this.paneDrawingToolbar.style.opacity = '0.15';
                }
            }
        });

        this.container.addEventListener('pointerleave', () => {
            if (WorkspaceManager.isAutoHideNav) this.hideNavBar();
            if (this.legendContainer) this.legendContainer.style.opacity = '0.15';
            if (this.paneDrawingToolbar) {
                this.paneDrawingToolbar.style.opacity = WorkspaceManager.toolbarVisibility === 'always' ? '1' : '0.15';
            }
        });
    }

    public destroy() {
        this.isRunning = false;
        this.switchGen++;

        // Clean up global listeners to prevent destroyed-pane retention and cross-pane fanout
        if (this.onIndicatorReady) {
            window.removeEventListener('ecochart-indicator-ready', this.onIndicatorReady);
            this.onIndicatorReady = null;
        }
        if (this.onKeyDown) {
            document.removeEventListener('keydown', this.onKeyDown);
            this.onKeyDown = null;
        }

        // Clean up intervals and observers to allow JS Garbage Collection
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }

        if (this.themeUnsubscribe) {
            this.themeUnsubscribe();
            this.themeUnsubscribe = null;
        }

        try {
            this.network.disconnect();
        } catch (err) {
            console.warn('Network disconnect warning:', err);
        }

        // STOP HTF OVERLAY BEFORE DESTROYING THE RENDERER
        this.stopHtfOverlay(false);

        // Destroy all indicators cleanly while renderer is still alive so GPU meshes/containers detach
        try {
            this.indicatorManager.clearAll(this.renderer);
        } catch (err) {
            console.warn('Indicator cleanup warning:', err);
        }

        try {
            this.renderer.destroy();
        } catch (err) {
            console.warn('Renderer destroy warning:', err);
        }

        this.htfOverlayControl?.remove();
        this.autoBtn?.remove();
        this.navBar?.remove();
        this.legendContainer?.remove();
        this.paneDrawingToolbar?.remove();
        this.touchDrawingBar?.remove();
        this.cornerBox?.remove();
        this.overlayLayer?.remove();
        this.chartCanvas?.remove();
        this.priceCanvas?.remove();
        this.timeCanvas?.remove();
    }

    public startDrawingTool(tool: ToolType) {
        this.drawingManager.startTool(tool);
        this.renderer.isCrosshairVisible = true;
        if (this.renderer.crosshairX <= 0 || this.renderer.crosshairY <= 0) {
            this.renderer.crosshairX = Math.round((this.chartCanvas.clientWidth - this.renderer.priceAxisWidth) * 0.5);
            this.renderer.crosshairY = Math.round((this.chartCanvas.clientHeight - this.renderer.timeAxisHeight) * 0.5);
        }
        this.isCrosshairDirty = true;
        this.showTouchDrawingBar();
        this.renderer.forceNextRender = true;
        this.isDirty = true;
    }

    public cancelDrawingTool() {
        this.drawingManager.activeToolType = null;
        this.drawingManager.currentDrawing = null;
        this.hideTouchDrawingBar();
        document.querySelectorAll('.dt-btn').forEach(b => b.classList.remove('active'));
        document.getElementById('tool-cursor')?.classList.add('active');
        if (this.paneDrawingToolbar) {
            this.paneDrawingToolbar.querySelectorAll('.dt-btn[data-action]').forEach(b => b.classList.remove('active'));
            this.paneDrawingToolbar.querySelector('[data-action="cursor"]')?.classList.add('active');
        }
        this.renderer.forceNextRender = true;
        this.isDirty = true;
    }

    public showTouchDrawingBar() {
        if (!this.touchDrawingBar) {
            this.touchDrawingBar = document.createElement('div');
            this.touchDrawingBar.className = 'touch-drawing-bar';
            this.touchDrawingBar.style.cssText = `
                position: absolute; bottom: 20px; left: 50%; transform: translateX(-50%);
                display: flex; align-items: center; gap: 8px; z-index: 15; user-select: none;
                background: var(--chart-panel-bg, #1e222d); border: 1px solid var(--chart-accent, #2962FF);
                border-radius: 24px; padding: 6px 14px; box-shadow: 0 8px 24px rgba(0,0,0,0.6);
                font-family: inherit; font-size: 12px; color: var(--chart-text, #D1D4DC);
                white-space: nowrap; pointer-events: auto;
            `;
            this.touchDrawingBar.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });
            this.touchDrawingBar.addEventListener('pointerdown', (e) => e.stopPropagation());
            this.overlayLayer.appendChild(this.touchDrawingBar);
        }

        const toolNames: Record<string, string> = {
            trendline: 'Trendline', rect: 'Rectangle', fib: 'Fibonacci', prange: 'Price Range',
            vline: 'Vertical Line', hray: 'Horizontal Ray', text: 'Text Tool'
        };
        const toolName = toolNames[this.drawingManager.activeToolType || ''] || 'Drawing';
        const isPoint1Placed = this.drawingManager.currentDrawing && this.drawingManager.currentDrawing.points.length > 0;

        this.touchDrawingBar.innerHTML = `
            <span style="font-weight: 600; color: var(--chart-accent, #2962FF); display: flex; align-items: center; gap: 4px;">
                <span>✛</span> ${toolName}
            </span>
            <span style="color: var(--chart-text, #787B86); font-size: 11px;">
                ${isPoint1Placed ? 'Move crosshair & tap Point 2' : 'Move crosshair & tap Point 1'}
            </span>
            <button class="tdb-set-btn" style="
                background: var(--chart-accent, #2962FF); color: #fff; border: none; border-radius: 14px;
                padding: 4px 12px; font-size: 11px; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 4px;
            ">
                ${isPoint1Placed ? '✓ Confirm Point 2' : '📍 Set Point 1'}
            </button>
            <button class="tdb-cancel-btn" style="
                background: transparent; color: var(--chart-text, #787B86); border: none; border-radius: 50%;
                width: 22px; height: 22px; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 13px;
            " title="Cancel">✕</button>
        `;

        this.touchDrawingBar.querySelector('.tdb-set-btn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.confirmTouchDrawingPoint();
        });

        this.touchDrawingBar.querySelector('.tdb-cancel-btn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.cancelDrawingTool();
        });

        this.touchDrawingBar.style.display = 'flex';
    }

    public updateTouchDrawingBar() {
        if (!this.drawingManager.activeToolType) return;
        this.showTouchDrawingBar();
    }

    public hideTouchDrawingBar() {
        if (this.touchDrawingBar) {
            this.touchDrawingBar.style.display = 'none';
        }
    }

    public confirmTouchDrawingPoint() {
        if (!this.drawingManager.activeToolType) return;

        // Use the current crosshair position (which is already magnet-snapped if magnet is active)
        const finished = this.drawingManager.onPointerDown(this.renderer, this.renderer.crosshairX, this.renderer.crosshairY, false);
        if (finished) {
            const finishedDrawing = this.drawingManager.drawings[this.drawingManager.drawings.length - 1];
            if (finishedDrawing) {
                this.drawingManager.saveDrawing(finishedDrawing);
                if (finishedDrawing.constructor.name === 'TextDrawing') {
                    WorkspaceManager.openTextEditor(finishedDrawing as any);
                }
            }
            this.hideTouchDrawingBar();

            document.querySelectorAll('.dt-btn').forEach(b => b.classList.remove('active'));
            document.getElementById('tool-cursor')?.classList.add('active');

            if (this.paneDrawingToolbar) {
                this.paneDrawingToolbar.querySelectorAll('.dt-btn[data-action]').forEach(b => b.classList.remove('active'));
                this.paneDrawingToolbar.querySelector('[data-action="cursor"]')?.classList.add('active');
            }
        } else {
            // First point placed, update hint and button for next point!
            this.updateTouchDrawingBar();
        }
        this.renderer.forceNextRender = true;
        this.isDirty = true;
        this.priceAxisRenderer.render();
        this.timeAxisRenderer.render();
    }

    public themeManager = themeManager;

    // Moves the AUTO button to always stay docked to the bottom of the main price axis
    public updateControlsLayout() {
        const oscHeight = this.indicatorManager.getTotalOscillatorHeight();
        const bottomOffset = this.renderer.timeAxisHeight + oscHeight + 4;
        if (this.autoBtn) {
            this.autoBtn.style.bottom = `${bottomOffset}px`;
        }
    }

    // Re-renders the on-chart top-left legend for this specific pane
    public updateLegend() {
        if (!this.legendContainer) return;
        this.legendContainer.innerHTML = '';

        this.indicatorManager.activeIndicators.forEach((ind) => {
            if (ind instanceof PeriodSeparatorIndicator || ind instanceof MarketSessionsIndicator) return;

            const item = document.createElement('div');
            item.className = `legend-item ${ind.visible ? '' : 'dimmed'}`;

            // Color dot (reads primary color param if available)
            const colorParam = ind.params.find(p => p.type === 'color');
            const dotColor = colorParam ? colorParam.value : 'var(--chart-accent, #2962FF)';

            const dot = document.createElement('span');
            dot.style.cssText = `width: 7px; height: 7px; border-radius: 50%; background: ${dotColor}; display: inline-block;`;
            item.appendChild(dot);

            // Title
            const title = document.createElement('span');
            title.textContent = ind.name;
            title.style.cssText = 'font-weight: 600;';
            item.appendChild(title);

            // Live / Historical Value
            const data = ind.getValueAt(this.renderer.getHoverIndex(), this.dataStore, this.renderer.isDarkTheme, this.renderer.axisTextColor);
            const valSpan = document.createElement('span');
            valSpan.className = 'legend-val';
            valSpan.textContent = data.valueStr;
            valSpan.style.color = '#' + data.valueColor.toString(16).padStart(6, '0');
            item.appendChild(valSpan);

            // Save to cache for instant access during crosshair movement
            this.legendValNodes.set(ind.id, valSpan);

            // 👁 / ⊘ Visibility Toggle Button
            const eyeBtn = document.createElement('button');
            eyeBtn.className = 'legend-btn';
            eyeBtn.innerHTML = ind.visible ? '👁' : '⊘';
            eyeBtn.title = ind.visible ? 'Hide' : 'Show';
            eyeBtn.onclick = (e) => {
                e.stopPropagation();
                ind.visible = !ind.visible;
                this.renderer.forceNextRender = true; // Bypass Eco-Mode throttle
                this.indicatorManager.update(this.dataStore);
                this.updateControlsLayout();
                this.updateLegend();
                this.isDirty = true;
                WorkspaceManager.triggerAutoSave();
            };
            item.appendChild(eyeBtn);

            // ⚙️ Settings Button (Opens modal directly into settings for this indicator)
            const settingsBtn = document.createElement('button');
            settingsBtn.className = 'legend-btn';
            settingsBtn.innerHTML = '⚙️';
            settingsBtn.title = 'Settings';
            settingsBtn.onclick = (e) => {
                e.stopPropagation();
                WorkspaceManager.openIndicatorSettings(this, ind);
            };
            item.appendChild(settingsBtn);

            // ✕ Remove Button
            const removeBtn = document.createElement('button');
            removeBtn.className = 'legend-btn btn-remove';
            removeBtn.innerHTML = '✕';
            removeBtn.title = 'Remove';
            removeBtn.onclick = (e) => {
                e.stopPropagation();
                this.renderer.removeIndicatorMesh(ind.id); // <-- Free GPU buffer
                this.indicatorManager.removeIndicator(ind.id);
                this.indicatorManager.update(this.dataStore);
                this.updateControlsLayout();
                this.updateLegend();
                this.isDirty = true;
                WorkspaceManager.triggerAutoSave();
            };
            item.appendChild(removeBtn);

            this.legendContainer!.appendChild(item);
        });

        // Synchronize on-canvas HTF overlay control with active indicators
        this.updateHtfOverlayControl();
    }

    /**
     * Fast-path: updates numbers in top-left legend on crosshair move without DOM rebuilds
     */
    public updateLegendValues() {
        if (!this.legendContainer) return;
        const targetIdx = this.renderer.getHoverIndex();

        this.indicatorManager.activeIndicators.forEach((ind) => {
            const valSpan = this.legendValNodes.get(ind.id);
            if (valSpan) {
                const data = ind.getValueAt(targetIdx, this.dataStore, this.renderer.isDarkTheme, this.renderer.axisTextColor);
                if (valSpan.textContent !== data.valueStr) { // Only update DOM if changed
                    valSpan.textContent = data.valueStr;
                    valSpan.style.color = '#' + data.valueColor.toString(16).padStart(6, '0');
                }
            }
        });
    }

    public createHtfOverlayControl() {
        if (this.htfOverlayControl) return;

        this.htfOverlayControl = document.createElement('div');
        this.htfOverlayControl.className = 'pane-htf-overlay-control';
        this.htfOverlayControl.style.cssText = `
            position: absolute; top: 10px; right: 10px;
            display: none; align-items: center; gap: 8px; z-index: 10; user-select: none;
            background: var(--chart-panel-bg, rgba(22, 26, 37, 0.92));
            backdrop-filter: blur(8px);
            border: 1px solid var(--chart-grid, #2A2E39);
            border-radius: 8px; padding: 5px 9px;
            box-shadow: 0 4px 16px rgba(0,0,0,0.45);
            font-family: inherit; font-size: 11px; color: var(--chart-text, #D1D4DC);
            pointer-events: auto; transition: all 0.2s ease;
        `;

        this.htfOverlayControl.addEventListener('pointerdown', (e) => e.stopPropagation());
        this.htfOverlayControl.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });

        this.overlayLayer.appendChild(this.htfOverlayControl);
        this.updateHtfOverlayControl();
    }

    public getEffectiveHtfMs(): number {
        if (this.candleHtfTimeframe !== 'Off') {
            if (this.candleHtfTimeframe === 'Custom') {
                return Math.max(60000, this.candleHtfCustomMins * 60000);
            }
            return TimeframeResampler.parseMs(this.candleHtfTimeframe.toLowerCase());
        }
        return 0;
    }

    public getResampledHtfBars(): ResampledHtfBar[] {
        const effectiveMs = this.getEffectiveHtfMs();
        const chartTfMs = this.renderer.parseIntervalMs(this.currentInterval);
        if (effectiveMs <= chartTfMs || this.dataStore.length === 0) return [];

        const exactSpanBars = effectiveMs / chartTfMs;
        const expectedBarsPerBucket = Math.max(1, Math.round(exactSpanBars));
        const data = this.dataStore.data;
        const len = this.dataStore.length;
        const bars: ResampledHtfBar[] = [];

        let currBucketTime = -1;
        let currBar: ResampledHtfBar | null = null;

        for (let i = 0; i < len; i++) {
            const base = i * 6;
            const t = data[base];
            const o = data[base + 1];
            const h = data[base + 2];
            const l = data[base + 3];
            const c = data[base + 4];

            const bTime = TimeframeResampler.getBucketStart(t, effectiveMs);
            if (bTime !== currBucketTime) {
                currBucketTime = bTime;
                currBar = {
                    time: bTime,
                    open: o,
                    high: h,
                    low: l,
                    close: c,
                    firstChartBar: i,
                    lastChartBar: i,
                    expectedBars: expectedBarsPerBucket,
                    exactSpanBars: exactSpanBars,
                    durationMs: effectiveMs,
                    isForming: false
                };
                bars.push(currBar);
            } else if (currBar) {
                currBar.lastChartBar = i;
                currBar.close = c;
                if (h > currBar.high) currBar.high = h;
                if (l < currBar.low) currBar.low = l;
            }
        }

        if (bars.length > 0) {
            bars[bars.length - 1].isForming = true;
        }

        return bars;
    }

    public setCandleHtfTimeframe(tf: string, customMins?: number) {
        this.candleHtfTimeframe = tf;
        if (customMins !== undefined) this.candleHtfCustomMins = customMins;

        if (tf === 'Off') {
            if (this.isHtfOverlayActive) {
                this.stopHtfOverlay(false);
            }
            this.autoPeekCadence = 'off';
            this.autoPeekOnClose = false;
        } else {
            // Check if current autoPeekCadence is compatible with the new HTF
            const available = this.getAvailableAutoPeekOptions();
            const exists = available.some(o => o.value === this.autoPeekCadence);
            if (!exists && this.autoPeekCadence !== 'off') {
                this.autoPeekCadence = '1m';
            }
            this.autoPeekOnClose = this.autoPeekCadence !== 'off';
        }

        // Reset bucket tracking on timeframe change
        this.lastClosedAutoPeekBucket = 0;
        this.lastAutoPeekTriggeredBucket = 0;

        this.updateHtfOverlayControl();
        this.renderer.forceNextRender = true;
        this.renderer.isHistoricalDirty = true;
        this.isDirty = true;
    }

    public getAvailableAutoPeekOptions(): { value: string; label: string }[] {
        const htfMs = this.getEffectiveHtfMs();
        const chartTfMs = this.renderer.parseIntervalMs(this.currentInterval);
        const htfLabel = this.candleHtfTimeframe === 'Custom' ? `${this.candleHtfCustomMins}m` : this.candleHtfTimeframe;

        const options: { value: string; label: string }[] = [
            { value: 'off', label: 'Auto: Off' }
        ];

        if (htfMs <= chartTfMs || this.candleHtfTimeframe === 'Off') {
            return options;
        }

        // 1. Every 1 Minute close (unique requested feature)
        if (htfMs > 60000) {
            options.push({ value: '1m', label: 'Every 1m Close' });
        }

        // 2. Custom minutes
        options.push({ value: 'custom_m', label: 'Custom Minutes' });

        // 3. Intermediate standard intervals that make sense for this HTF
        if (htfMs >= 15 * 60000 && htfMs > 3 * 60000) {
            options.push({ value: '3m', label: 'Every 3m Close' });
        }
        if (htfMs >= 15 * 60000 && htfMs > 5 * 60000) {
            options.push({ value: '5m', label: 'Every 5m Close' });
        }
        if (htfMs >= 60 * 60000 && htfMs > 15 * 60000) {
            options.push({ value: '15m', label: 'Every 15m Close' });
        }
        if (htfMs >= 60 * 60000 && htfMs > 30 * 60000) {
            options.push({ value: '30m', label: 'Every 30m Close' });
        }

        // 4. Hourly options if HTF is >= 2 hours
        if (htfMs > 3600000) {
            options.push({ value: '1h', label: 'Every 1h Close' });
        }
        if (htfMs >= 4 * 3600000) {
            options.push({ value: 'custom_h', label: 'Custom Hours' });
        }

        // 5. On HTF close itself
        options.push({ value: 'htf_close', label: `On HTF Close (${htfLabel})` });

        return options;
    }

    public getAutoPeekCadenceMs(): number {
        if (this.autoPeekCadence === 'off') return 0;
        if (this.autoPeekCadence === '1m') return 60000;
        if (this.autoPeekCadence === '3m') return 3 * 60000;
        if (this.autoPeekCadence === '5m') return 5 * 60000;
        if (this.autoPeekCadence === '15m') return 15 * 60000;
        if (this.autoPeekCadence === '30m') return 30 * 60000;
        if (this.autoPeekCadence === '1h') return 3600000;
        if (this.autoPeekCadence === 'custom_m') return Math.max(1, this.autoPeekCustomValue) * 60000;
        if (this.autoPeekCadence === 'custom_h') return Math.max(1, this.autoPeekCustomValue) * 3600000;
        if (this.autoPeekCadence === 'htf_close') return this.getEffectiveHtfMs();
        return 60000;
    }

    public checkAutoPeekOnClose(timeMs: number): void {
        if (this.autoPeekCadence === 'off') return;

        const cadenceMs = this.getAutoPeekCadenceMs();
        if (cadenceMs <= 0 || this.dataStore.length === 0) return;

        const htfMs = this.getEffectiveHtfMs();
        const chartTfMs = this.renderer.parseIntervalMs(this.currentInterval);
        if (htfMs <= chartTfMs) return;

        const bucketStart = TimeframeResampler.getBucketStart(timeMs, cadenceMs);
        if (this.lastClosedAutoPeekBucket === 0) {
            this.lastClosedAutoPeekBucket = bucketStart;
            return;
        }

        if (bucketStart > this.lastClosedAutoPeekBucket) {
            const closedPeriod = this.lastClosedAutoPeekBucket;
            this.lastClosedAutoPeekBucket = bucketStart;

            if (this.lastAutoPeekTriggeredBucket !== closedPeriod) {
                this.lastAutoPeekTriggeredBucket = closedPeriod;
                console.log(`[EcoChart] Auto-peek triggered (${this.autoPeekCadence}, ${cadenceMs / 1000}s cadence) on close at ${new Date(closedPeriod).toISOString()}`);
                this.startHtfOverlay(this.htfOverlayDurationSec);
            }
        }
    }

    public updateHtfOverlayControl() {
        if (!this.htfOverlayControl) return;

        const chartTfMs = this.renderer.parseIntervalMs(this.currentInterval);
        const effectiveMs = this.getEffectiveHtfMs();

        // If on-canvas HUD is disabled in settings, or no HTF is selected, hide the control
        if (!this.showHtfOverlayHud || this.candleHtfTimeframe === 'Off' || effectiveMs <= chartTfMs) {
            if (this.candleHtfTimeframe === 'Off' || effectiveMs <= chartTfMs) {
                if (this.isHtfOverlayActive) {
                    this.stopHtfOverlay(false);
                }
            }
            this.htfOverlayControl.style.display = 'none';
            return;
        }

        // Build available timeframes for direct switching from the HUD
        const availableTfs = ['1m', '3m', '5m', '15m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '3d', '1w'];
        let tfOptionsHtml = '';
        for (const tf of availableTfs) {
            const tfMs = TimeframeResampler.parseMs(tf);
            if (tfMs > chartTfMs) {
                const isSel = this.candleHtfTimeframe === tf ? 'selected' : '';
                tfOptionsHtml += `<option value="${tf}" ${isSel}>${tf}</option>`;
            }
        }
        const customSel = this.candleHtfTimeframe === 'Custom' ? 'selected' : '';
        tfOptionsHtml += `<option value="Custom" ${customSel}>Custom (${this.candleHtfCustomMins}m)</option>`;

        this.htfOverlayControl.style.display = 'flex';

        if (this.isHtfOverlayActive) {
            // Active overlay state: show countdown & Exit button
            const mins = Math.floor(this.htfOverlaySecondsRemaining / 60);
            const secs = this.htfOverlaySecondsRemaining % 60;
            const timeStr = `${mins}:${secs.toString().padStart(2, '0')}`;

            this.htfOverlayControl.style.borderColor = 'var(--chart-accent, #2962FF)';
            this.htfOverlayControl.style.boxShadow = '0 0 14px rgba(41, 98, 255, 0.45)';

            this.htfOverlayControl.innerHTML = `
                <div style="display: flex; align-items: center; gap: 6px;">
                    <span style="display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #00E676; box-shadow: 0 0 8px #00E676;"></span>
                    <span style="font-weight: 700; color: #fff;">HTF</span>
                    <select class="htf-hud-tf-select" style="
                        background: var(--chart-bg, #131722); color: #00E676;
                        border: 1px solid rgba(0, 230, 118, 0.4); border-radius: 4px;
                        padding: 1px 4px; font-size: 10px; font-weight: 700; cursor: pointer; outline: none;
                    " title="Switch Higher Timeframe">
                        ${tfOptionsHtml}
                    </select>
                    <span style="font-size: 11px; font-family: monospace; font-weight: 700; color: #00E676; background: rgba(0, 230, 118, 0.15); padding: 1px 6px; border-radius: 4px;">${timeStr}</span>
                </div>
                <span style="color: var(--chart-text, #787B86); font-size: 10px;">Candles Hidden</span>
                <button class="htf-btn-exit" style="
                    background: rgba(239, 83, 80, 0.15); color: #EF5350; border: 1px solid #EF5350;
                    border-radius: 4px; padding: 2px 8px; font-size: 11px; font-weight: 600; cursor: pointer;
                " title="Restore Current Candlesticks">Exit</button>
            `;

            this.htfOverlayControl.querySelector('.htf-btn-exit')?.addEventListener('click', (e) => {
                e.stopPropagation();
                this.stopHtfOverlay(false);
            });

            this.htfOverlayControl.querySelector('.htf-hud-tf-select')?.addEventListener('change', (e) => {
                e.stopPropagation();
                const newTf = (e.target as HTMLSelectElement).value;
                this.setCandleHtfTimeframe(newTf, this.candleHtfCustomMins);
                const settingsTfSel = document.getElementById('select-candle-htf-timeframe') as HTMLSelectElement | null;
                if (settingsTfSel) settingsTfSel.value = newTf;
                WorkspaceManager.triggerAutoSave();
            });
        } else {
            // Idle state: Clean Header + Timeframe Selector + Auto-Peek Option + Duration Selector + Peek Button
            this.htfOverlayControl.style.borderColor = 'var(--chart-grid, #2A2E39)';
            this.htfOverlayControl.style.boxShadow = '0 4px 16px rgba(0,0,0,0.45)';

            const durationOptions = [
                { sec: 5, label: '5s' },
                { sec: 10, label: '10s' },
                { sec: 15, label: '15s' },
                { sec: 20, label: '20s' },
                { sec: 30, label: '30s' },
                { sec: 45, label: '45s' },
                { sec: 60, label: '1m' },
                { sec: 90, label: '90s' },
                { sec: 120, label: '2m' }
            ];

            let durOptionsHtml = '';
            for (const opt of durationOptions) {
                const sel = opt.sec === this.htfOverlayDurationSec ? 'selected' : '';
                durOptionsHtml += `<option value="${opt.sec}" ${sel}>${opt.label}</option>`;
            }

            const autoPeekOptions = this.getAvailableAutoPeekOptions();
            let autoOptionsHtml = '';
            for (const opt of autoPeekOptions) {
                const sel = opt.value === this.autoPeekCadence ? 'selected' : '';
                autoOptionsHtml += `<option value="${opt.value}" ${sel}>${opt.label}</option>`;
            }

            const isAutoActive = this.autoPeekCadence !== 'off';
            const isCustomSelected = this.autoPeekCadence === 'custom_m' || this.autoPeekCadence === 'custom_h';
            const customUnit = this.autoPeekCadence === 'custom_h' ? 'h' : 'm';
            const customInputHtml = isCustomSelected
                ? `<input type="number" class="htf-hud-custom-val" value="${this.autoPeekCustomValue}" min="1" max="1440" style="width: 34px; background: var(--chart-bg, #131722); color: var(--chart-text, #D1D4DC); border: 1px solid var(--chart-grid, #363A45); border-radius: 3px; padding: 1px 2px; font-size: 10px; text-align: center; outline: none;" title="Custom interval in ${customUnit}"><span style="font-size: 10px; color: #787B86;">${customUnit}</span>`
                : '';

            this.htfOverlayControl.innerHTML = `
                <div style="display: flex; align-items: center; gap: 5px;">
                    <span style="font-weight: 700; color: var(--chart-accent, #2962FF); letter-spacing: 0.3px;">HTF</span>
                    <select class="htf-hud-tf-select" style="
                        background: var(--chart-bg, #131722); color: var(--chart-accent, #2962FF);
                        border: 1px solid var(--chart-grid, #363A45); border-radius: 4px;
                        padding: 1px 4px; font-size: 10px; font-weight: 700; cursor: pointer; outline: none;
                    " title="Switch Higher Timeframe">
                        ${tfOptionsHtml}
                    </select>
                </div>
                <div style="display: flex; align-items: center; gap: 4px; border-left: 1px solid var(--chart-grid, #2A2E39); padding-left: 6px;">
                    <span style="color: ${isAutoActive ? '#00E676' : 'var(--chart-text, #787B86)'}; font-size: 10px; font-weight: 600; display: flex; align-items: center; gap: 3px;">
                        ${isAutoActive ? '<span style="width: 6px; height: 6px; border-radius: 50%; background: #00E676; box-shadow: 0 0 5px #00E676;"></span>' : ''}
                        Auto:
                    </span>
                    <select class="htf-hud-autopeek-select" style="
                        background: var(--chart-bg, #131722); color: ${isAutoActive ? '#00E676' : 'var(--chart-text, #D1D4DC)'};
                        border: 1px solid ${isAutoActive ? 'rgba(0, 230, 118, 0.5)' : 'var(--chart-grid, #363A45)'}; border-radius: 4px;
                        padding: 1px 4px; font-size: 10px; cursor: pointer; outline: none;
                    " title="Auto-Peek cadence depending on selected HTF">
                        ${autoOptionsHtml}
                    </select>
                    ${customInputHtml}
                </div>
                <div style="display: flex; align-items: center; gap: 4px; border-left: 1px solid var(--chart-grid, #2A2E39); padding-left: 6px;">
                    <select class="htf-duration-select" style="
                        background: var(--chart-bg, #131722); color: var(--chart-text, #D1D4DC);
                        border: 1px solid var(--chart-grid, #363A45); border-radius: 4px;
                        padding: 1px 4px; font-size: 10px; cursor: pointer; outline: none;
                    " title="Select Overlay Duration (5s to 2m)">
                        ${durOptionsHtml}
                    </select>
                    <button class="htf-btn-overlay" style="
                        background: var(--chart-accent, #2962FF); color: #fff; border: none;
                        border-radius: 4px; padding: 2px 9px; font-size: 10px; font-weight: 600; cursor: pointer; display: flex; align-items: center; gap: 3px;
                    " title="Peek HTF overlay and hide current candlesticks"><span>⚡</span><span>Peek</span></button>
                </div>
            `;

            const tfSel = this.htfOverlayControl.querySelector('.htf-hud-tf-select') as HTMLSelectElement | null;
            const autoSel = this.htfOverlayControl.querySelector('.htf-hud-autopeek-select') as HTMLSelectElement | null;
            const customValInput = this.htfOverlayControl.querySelector('.htf-hud-custom-val') as HTMLInputElement | null;
            const sel = this.htfOverlayControl.querySelector('.htf-duration-select') as HTMLSelectElement | null;
            const btn = this.htfOverlayControl.querySelector('.htf-btn-overlay') as HTMLButtonElement | null;

            tfSel?.addEventListener('change', (e) => {
                e.stopPropagation();
                const newTf = (e.target as HTMLSelectElement).value;
                this.setCandleHtfTimeframe(newTf, this.candleHtfCustomMins);
                const settingsTfSel = document.getElementById('select-candle-htf-timeframe') as HTMLSelectElement | null;
                if (settingsTfSel) settingsTfSel.value = newTf;
                WorkspaceManager.triggerAutoSave();
            });

            autoSel?.addEventListener('change', (e) => {
                e.stopPropagation();
                const newCadence = (e.target as HTMLSelectElement).value;
                this.autoPeekCadence = newCadence;
                this.autoPeekOnClose = newCadence !== 'off';
                this.lastClosedAutoPeekBucket = 0;
                this.lastAutoPeekTriggeredBucket = 0;
                this.updateHtfOverlayControl();
                WorkspaceManager.syncModalInputs();
                WorkspaceManager.triggerAutoSave();
            });

            customValInput?.addEventListener('input', (e) => {
                e.stopPropagation();
                const val = parseInt((e.target as HTMLInputElement).value, 10) || 5;
                this.autoPeekCustomValue = Math.max(1, Math.min(1440, val));
                this.lastClosedAutoPeekBucket = 0;
                this.lastAutoPeekTriggeredBucket = 0;
                WorkspaceManager.syncModalInputs();
                WorkspaceManager.triggerAutoSave();
            });

            sel?.addEventListener('change', (e) => {
                e.stopPropagation();
                const newDur = parseInt((e.target as HTMLSelectElement).value, 10) || 30;
                this.htfOverlayDurationSec = Math.max(5, Math.min(120, newDur));
                const settingsDurSel = document.getElementById('select-candle-peek-duration') as HTMLSelectElement | null;
                if (settingsDurSel) settingsDurSel.value = String(this.htfOverlayDurationSec);
                WorkspaceManager.triggerAutoSave();
            });

            btn?.addEventListener('click', (e) => {
                e.stopPropagation();
                const dur = sel ? parseInt(sel.value, 10) : this.htfOverlayDurationSec;
                this.startHtfOverlay(dur);
            });
        }
    }

    public startHtfOverlay(durationSec?: number) {
        const dur = durationSec || this.htfOverlayDurationSec || 30;
        this.htfOverlayDurationSec = Math.max(5, Math.min(120, dur));
        this.htfOverlaySecondsRemaining = this.htfOverlayDurationSec;
        this.isHtfOverlayActive = true;

        // Synchronize HTF state with renderer for PriceAxisRenderer countdown display
        this.renderer.isHtfOverlayActive = true;
        this.renderer.htfOverlayTfLabel = this.candleHtfTimeframe === 'Custom' ? `${this.candleHtfCustomMins}m` : this.candleHtfTimeframe;
        this.renderer.htfEffectiveMs = this.getEffectiveHtfMs();

        // 1. Hide current candlesticks
        this.renderer.hideCandles = true;
        this.renderer.forceNextRender = true;
        this.renderer.isHistoricalDirty = true;
        this.isDirty = true;

        // 2. Clear existing timer if any
        if (this.htfOverlayTimer) clearInterval(this.htfOverlayTimer);

        // 3. Start countdown
        this.htfOverlayTimer = setInterval(() => {
            this.htfOverlaySecondsRemaining--;
            if (this.htfOverlaySecondsRemaining <= 0) {
                this.stopHtfOverlay(true);
            } else {
                this.updateHtfOverlayControl();
                this.priceAxisRenderer.updateCountdownOnly();
            }
        }, 1000);

        this.priceAxisRenderer.render();
        this.updateHtfOverlayControl();
    }

    public stopHtfOverlay(_showNotice = false) {
        if (this.htfOverlayTimer) {
            clearInterval(this.htfOverlayTimer);
            this.htfOverlayTimer = null;
        }

        this.isHtfOverlayActive = false;
        this.renderer.isHtfOverlayActive = false;
        this.renderer.htfEffectiveMs = 0;
        this.renderer.hideCandles = false;
        this.renderer.clearHtfOverlay();
        this.renderer.forceNextRender = true;
        this.renderer.isHistoricalDirty = true;
        this.isDirty = true;

        this.priceAxisRenderer.render();
        this.updateHtfOverlayControl();
    }

    private setupInteractions() {
        // --- AXIS DETECTION & PANNING (Desktop / Mouse Only) ---
        this.canvas.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'touch') return; // Let touch listeners handle mobile
            const rect = this.canvas.getBoundingClientRect();
            const x = e.clientX - rect.left;
            const y = e.clientY - rect.top;

            if (this.drawingManager.activeToolType) {
                // Pass e.shiftKey so the final click snaps to straight lines
                const finished = this.drawingManager.onPointerDown(this.renderer, x, y, e.shiftKey);
                if (finished) {
                    const finishedDrawing = this.drawingManager.drawings[this.drawingManager.drawings.length - 1];

                    if (finishedDrawing) this.drawingManager.saveDrawing(finishedDrawing);

                    // If we just placed a Text tool, open the editor modal immediately!
                    if (finishedDrawing && finishedDrawing.constructor.name === 'TextDrawing') {
                        WorkspaceManager.openTextEditor(finishedDrawing as any);
                    }
                    this.hideTouchDrawingBar();

                    document.querySelectorAll('.dt-btn').forEach(b => b.classList.remove('active'));
                    document.getElementById('tool-cursor')?.classList.add('active');

                    if (this.paneDrawingToolbar) {
                        this.paneDrawingToolbar.querySelectorAll('.dt-btn[data-action]').forEach(b => b.classList.remove('active'));
                        this.paneDrawingToolbar.querySelector('[data-action="cursor"]')?.classList.add('active');
                    }
                } else {
                    this.updateTouchDrawingBar();
                }
                this.isDirty = true;
                return;
            }

            // Phase 3 & 4: Selection Hit Test (Desktop)
            const hitResult = this.drawingManager.trySelect(this.renderer, x, y);
            if (hitResult) {
                const hitDrawing = hitResult.drawing;
                this.drawingManager.drawings.forEach(d => d.state = 'idle');
                hitDrawing.state = 'selected';
                this.drawingManager.selectedDrawing = hitDrawing;

                // If they grabbed a circle handle, start dragging!
                if (hitResult.part === 'handle_0') { this.drawingManager.draggingHandle = 0; return; }
                if (hitResult.part === 'handle_1') { this.drawingManager.draggingHandle = 1; return; }
                this.isDirty = true;

                // If clicking a Text tool, open Text Modal instead of ColorPicker!
                if (hitDrawing.constructor.name === 'TextDrawing') {
                    WorkspaceManager.openTextEditor(hitDrawing as any);
                    return;
                }

                // Spawn a tiny invisible anchor for the ColorPicker at mouse coordinates
                const anchor = document.createElement('div');
                anchor.style.position = 'absolute';
                anchor.style.left = `${e.clientX}px`;
                anchor.style.top = `${e.clientY}px`;
                document.body.appendChild(anchor);

                colorPicker.open({
                    anchorElement: anchor,
                    initialColor: '#' + hitDrawing.color.toString(16).padStart(6, '0'),
                    initialOpacity: hitDrawing.alpha,
                    initialThickness: hitDrawing.width,
                    initialStyle: hitDrawing.style,
                    showOpacity: true,
                    showStrokeOptions: true,
                    onDelete: () => {
                        this.drawingManager.deleteDrawing(hitDrawing.id); // Delete from DB
                        this.drawingManager.drawings = this.drawingManager.drawings.filter(d => d !== hitDrawing);
                        this.drawingManager.selectedDrawing = null;
                        this.isDirty = true;
                        WorkspaceManager.triggerAutoSave();
                    },
                    onChange: (res) => {
                        hitDrawing.color = parseInt(res.color.replace('#', ''), 16);
                        hitDrawing.alpha = res.opacity;
                        hitDrawing.width = res.thickness || hitDrawing.width;
                        hitDrawing.style = res.style || hitDrawing.style;
                        this.isDirty = true;

                        this.drawingManager.saveDrawing(hitDrawing);

                        WorkspaceManager.triggerAutoSave();
                    }
                });

                setTimeout(() => anchor.remove(), 100); // cleanup DOM
                return; // Stop panning
            } else {
                // Missed! Clear selection and close color picker if open
                this.drawingManager.drawings.forEach(d => d.state = 'idle');
                this.drawingManager.selectedDrawing = null;
                colorPicker.close();
                this.isDirty = true;
            }

            this.isDraggingChart = true;
            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            this.canvas.setPointerCapture(e.pointerId);
        });

        // Dedicated Price Axis Drag Listener (Desktop)
        this.priceCanvas.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'touch') return;
            this.isDraggingPriceAxis = true;
            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            WorkspaceManager.setActiveChart(this);
            this.priceCanvas.setPointerCapture(e.pointerId);
        });

        // Mobile Touch Engine for Price Axis
        let priceTouchStartY = 0;
        this.priceCanvas.addEventListener('touchstart', (e) => {
            e.preventDefault();
            e.stopPropagation();
            WorkspaceManager.setActiveChart(this);
            if (e.touches.length === 1) {
                this.isDraggingPriceAxis = true;
                priceTouchStartY = e.touches[0].clientY;
            }
        }, { passive: false });

        this.priceCanvas.addEventListener('touchmove', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!this.isDraggingPriceAxis || e.touches.length === 0) return;
            const clientY = e.touches[0].clientY;
            const deltaY = clientY - priceTouchStartY;
            priceTouchStartY = clientY;

            this.renderer.isAutoScale = false;
            if (this.autoBtn) this.autoBtn.style.color = 'var(--chart-text, #787B86)';

            const canvasHeight = this.chartCanvas.clientHeight || 600;
            const priceRange = this.renderer.currentMaxPrice - this.renderer.currentMinPrice;
            const stretchFactor = deltaY * (priceRange / canvasHeight) * 2;
            const nextMin = this.renderer.currentMinPrice - stretchFactor;
            const nextMax = this.renderer.currentMaxPrice + stretchFactor;
            if (nextMax - nextMin > 0.000001) {
                this.renderer.currentMinPrice = nextMin;
                this.renderer.currentMaxPrice = nextMax;
            }
            this.renderer.forceNextRender = true;
            this.isDirty = true;
            this.priceAxisRenderer.render();
        }, { passive: false });

        const endPriceTouch = (e: TouchEvent) => {
            e.preventDefault();
            this.isDraggingPriceAxis = false;
        };
        this.priceCanvas.addEventListener('touchend', endPriceTouch);
        this.priceCanvas.addEventListener('touchcancel', endPriceTouch);

        // Dedicated Time Axis Drag Listener (Desktop)
        this.timeCanvas.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'touch') return;
            this.isDraggingTimeAxis = true;
            const chartRect = this.chartCanvas.getBoundingClientRect();
            const localX = e.clientX - chartRect.left;
            this.timeAxisAnchorX = localX;
            this.timeAxisWorldX = (localX + this.renderer.cameraX) / this.renderer.zoom;
            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            WorkspaceManager.setActiveChart(this);
            this.timeCanvas.setPointerCapture(e.pointerId);
        });

        // Mobile Touch Engine for Time Axis
        let timeTouchStartX = 0;
        this.timeCanvas.addEventListener('touchstart', (e) => {
            e.preventDefault();
            e.stopPropagation();
            WorkspaceManager.setActiveChart(this);
            if (e.touches.length === 1) {
                this.isDraggingTimeAxis = true;
                const chartRect = this.chartCanvas.getBoundingClientRect();
                const localX = e.touches[0].clientX - chartRect.left;
                this.timeAxisAnchorX = localX;
                this.timeAxisWorldX = (localX + this.renderer.cameraX) / this.renderer.zoom;
                timeTouchStartX = e.touches[0].clientX;
            }
        }, { passive: false });

        this.timeCanvas.addEventListener('touchmove', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!this.isDraggingTimeAxis || e.touches.length === 0) return;
            const clientX = e.touches[0].clientX;
            const deltaX = clientX - timeTouchStartX;
            timeTouchStartX = clientX;

            this.isLockedToEdge = false;
            const zoomMultiplier = 1 + (deltaX * 0.005);
            this.renderer.zoom = Math.max(0.1, Math.min(this.renderer.zoom * zoomMultiplier, 50));
            this.renderer.cameraX = (this.timeAxisWorldX * this.renderer.zoom) - this.timeAxisAnchorX;
            this.renderer.forceNextRender = true;
            this.isDirty = true;
            this.timeAxisRenderer.render();
        }, { passive: false });

        const endTimeTouch = (e: TouchEvent) => {
            e.preventDefault();
            this.isDraggingTimeAxis = false;
        };
        this.timeCanvas.addEventListener('touchend', endTimeTouch);
        this.timeCanvas.addEventListener('touchcancel', endTimeTouch);

        const handlePointerMove = (e: PointerEvent) => {
            if (e.pointerType === 'touch') return; // Prevent double-speed drag & thumb crosshair
            const rect = this.canvas.getBoundingClientRect();
            this.renderer.crosshairX = e.clientX - rect.left;
            this.renderer.crosshairY = e.clientY - rect.top;
            this.renderer.isCrosshairVisible = true;
            this.isCrosshairDirty = true; // Mark crosshair dirty only (does not redraw candles)
            this.updateLegendValues();

            if (this.drawingManager.activeToolType) {
                // 1. Pass e.shiftKey for New Drawings
                this.drawingManager.onPointerMove(this.renderer, this.renderer.crosshairX, this.renderer.crosshairY, e.shiftKey);
                this.isDirty = true;
                this.renderer.forceNextRender = true; // <-- FIX: Bypass Eco-Mode throttle for smooth drawing
            } else if (this.drawingManager.selectedDrawing && this.drawingManager.draggingHandle !== null) {
                // MODIFING EXISTING DRAWING
                let { time, price } = this.drawingManager.isMagnetEnabled
                    ? this.renderer.getMagnetPoint(this.renderer.crosshairX, this.renderer.crosshairY)
                    : { time: this.renderer.xToTime(this.renderer.crosshairX), price: this.renderer.yToPrice(this.renderer.crosshairY) };

                // 2. Add Shift-Key constraint for MODIFING existing drawings
                if (e.shiftKey && this.drawingManager.selectedDrawing.toolType === 'trendline') {
                    const anchorIdx = this.drawingManager.draggingHandle === 0 ? 1 : 0;
                    const anchorPt = this.drawingManager.selectedDrawing.points[anchorIdx];

                    const startX = this.renderer.timeToX(anchorPt.time);
                    const startY = this.renderer.priceToY(anchorPt.price);
                    let curX = this.renderer.timeToX(time);
                    let curY = this.renderer.priceToY(price);

                    const dx = curX - startX;
                    const dy = curY - startY;
                    const angle = Math.abs(Math.atan2(dy, dx) * 180 / Math.PI);

                    if (angle < 22.5 || angle > 157.5) curY = startY;
                    else if (angle > 67.5 && angle < 112.5) curX = startX;
                    else {
                        const dist = Math.max(Math.abs(dx), Math.abs(dy));
                        curX = startX + Math.sign(dx) * dist;
                        curY = startY + Math.sign(dy) * dist;
                    }

                    time = this.renderer.xToTime(curX);
                    price = this.renderer.yToPrice(curY);
                }

                this.drawingManager.selectedDrawing.points[this.drawingManager.draggingHandle] = { time, price };
                this.isDirty = true;
                this.renderer.forceNextRender = true; // <-- FIX: Bypass Eco-Mode throttle for smooth dragging
                return; // Stop chart from panning
            }

            // Broadcast exact timestamp to other panes
            if (WorkspaceManager.isCrosshairSyncEnabled) {
                const hoverTime = this.renderer.xToTime(this.renderer.crosshairX);
                WorkspaceManager.broadcastCrosshair(hoverTime, this);
            }

            const deltaX = e.clientX - this.lastMouseX;
            const deltaY = e.clientY - this.lastMouseY;

            this.canvas.style.cursor = 'crosshair';

            if (this.isDraggingChart) {
                if (deltaX !== 0) {
                    this.renderer.cameraX -= deltaX;
                    this.isLockedToEdge = false;
                }
                if (!this.renderer.isAutoScale && deltaY !== 0) {
                    this.renderer.cameraY += deltaY;
                }
            } else if (this.isDraggingPriceAxis) {
                this.renderer.isAutoScale = false;
                if (this.autoBtn) this.autoBtn.style.color = 'var(--chart-text, #787B86)';
                const canvasHeight = this.chartCanvas.clientHeight || 600;
                const priceRange = this.renderer.currentMaxPrice - this.renderer.currentMinPrice;
                const stretchFactor = deltaY * (priceRange / canvasHeight) * 2;
                const nextMin = this.renderer.currentMinPrice - stretchFactor;
                const nextMax = this.renderer.currentMaxPrice + stretchFactor;
                if (nextMax - nextMin > 0.000001) {
                    this.renderer.currentMinPrice = nextMin;
                    this.renderer.currentMaxPrice = nextMax;
                }
                this.renderer.forceNextRender = true;
            } else if (this.isDraggingTimeAxis) {
                this.isLockedToEdge = false; // Prevent WebSocket ticks from snapping back
                const zoomMultiplier = 1 + (deltaX * 0.005);
                this.renderer.zoom = Math.max(0.1, Math.min(this.renderer.zoom * zoomMultiplier, 50));
                this.renderer.cameraX = (this.timeAxisWorldX * this.renderer.zoom) - this.timeAxisAnchorX;
                this.renderer.forceNextRender = true;
            }

            if (this.isDraggingChart || this.isDraggingPriceAxis || this.isDraggingTimeAxis) {
                this.lastMouseX = e.clientX;
                this.lastMouseY = e.clientY;
                this.isDirty = true; // Only redraw full chart when actively panning/zooming
            }
        };

        this.canvas.addEventListener('pointermove', handlePointerMove);
        this.priceCanvas.addEventListener('pointermove', handlePointerMove);
        this.timeCanvas.addEventListener('pointermove', handlePointerMove);

        this.canvas.addEventListener('pointerleave', () => {
            this.renderer.isCrosshairVisible = false;
            this.isCrosshairDirty = true;
            this.updateLegendValues(); // Snaps numbers back to live values
            if (WorkspaceManager.isCrosshairSyncEnabled) {
                WorkspaceManager.broadcastCrosshair(null, this);
            }
        });

        const stopDragging = (e: PointerEvent) => {
            if (e.pointerType === 'touch') return;

            // Save modified drawing to DB and reset handle
            if (this.drawingManager.draggingHandle !== null && this.drawingManager.selectedDrawing) {
                this.drawingManager.saveDrawing(this.drawingManager.selectedDrawing);
                this.drawingManager.draggingHandle = null;
            }

            this.isDraggingChart = false;
            this.isDraggingPriceAxis = false;
            this.isDraggingTimeAxis = false;
            try { this.canvas.releasePointerCapture(e.pointerId); } catch { }
            try { this.priceCanvas.releasePointerCapture(e.pointerId); } catch { }
            try { this.timeCanvas.releasePointerCapture(e.pointerId); } catch { }
        };
        this.canvas.addEventListener('pointerup', stopDragging);
        this.canvas.addEventListener('pointercancel', stopDragging);
        this.priceCanvas.addEventListener('pointerup', stopDragging);
        this.priceCanvas.addEventListener('pointercancel', stopDragging);
        this.timeCanvas.addEventListener('pointerup', stopDragging);
        this.timeCanvas.addEventListener('pointercancel', stopDragging);

        this.canvas.addEventListener('dblclick', () => {
            // Re-enables auto-scaling without moving the timeline
            this.toggleAutoScale(true);
        });

        this.canvas.addEventListener('wheel', (e) => {
            e.preventDefault();
            const rect = this.canvas.getBoundingClientRect();
            const mouseX = e.clientX - rect.left;
            const mouseY = e.clientY - rect.top;

            // Define our hit zones
            const chartWidth = this.renderer.app.screen.width - this.renderer.priceAxisWidth;
            const chartHeight = this.renderer.app.screen.height - this.renderer.timeAxisHeight;

            const isHoveringPrice = mouseX > chartWidth;
            const isHoveringTime = mouseY > chartHeight;
            const isHoveringMain = !isHoveringPrice && !isHoveringTime;

            const zoomFactor = Math.pow(1.05, -Math.sign(e.deltaY));

            // 1. Time Axis (X) Zoom: Only if hovering Time Axis OR Main Chart
            if (isHoveringTime || isHoveringMain) {
                const worldBaseX = (mouseX + this.renderer.cameraX) / this.renderer.zoom;
                this.renderer.zoom *= zoomFactor;
                this.renderer.zoom = Math.max(0.1, Math.min(this.renderer.zoom, 50));
                this.renderer.cameraX = (worldBaseX * this.renderer.zoom) - mouseX;
                this.isLockedToEdge = false;
            }

            // 2. Price Axis (Y) Zoom: Only if hovering Price Axis OR (Main Chart + Manual Mode)
            if (isHoveringPrice || (isHoveringMain && !this.renderer.isAutoScale)) {
                // If scrolling specifically on the price axis, force manual mode
                if (isHoveringPrice) {
                    this.renderer.isAutoScale = false;
                    const btnAuto = document.getElementById('btn-auto-fit');
                    if (btnAuto) btnAuto.style.color = 'var(--chart-text, #787B86)';
                }

                const currentRange = this.renderer.currentMaxPrice - this.renderer.currentMinPrice;
                const localY = mouseY - this.renderer.cameraY;
                const normY = (chartHeight - localY) / chartHeight;
                const priceAtMouse = this.renderer.currentMinPrice + (normY * currentRange);

                const newRange = currentRange / zoomFactor;

                this.renderer.currentMinPrice = priceAtMouse - (normY * newRange);
                this.renderer.currentMaxPrice = priceAtMouse + ((1 - normY) * newRange);
            }

            this.isDirty = true;
        }, { passive: false });

        // Keyboard Delete for Drawings (bound reference for clean teardown in destroy())
        if (this.onKeyDown) {
            document.removeEventListener('keydown', this.onKeyDown);
        }
        this.onKeyDown = (e: KeyboardEvent) => {
            if (!this.isRunning) return;
            if (WorkspaceManager.getActiveChart() !== this) return; // Only process on active pane
            if (e.key === 'Delete' || e.key === 'Backspace') {
                if (this.drawingManager.selectedDrawing) {
                    this.drawingManager.drawings = this.drawingManager.drawings.filter(d => d !== this.drawingManager.selectedDrawing);
                    this.drawingManager.selectedDrawing = null;
                    colorPicker.close();
                    this.isDirty = true;
                    WorkspaceManager.triggerAutoSave();
                }
            }
        };
        document.addEventListener('keydown', this.onKeyDown);

        // ==========================================================
        // 📱 MOBILE MULTI-TOUCH ENGINE (Pinch-to-Zoom & Long-Press Crosshair)
        // ==========================================================
        this.canvas.addEventListener('touchstart', (e) => {
            e.preventDefault();
            WorkspaceManager.setActiveChart(this);
            const rect = this.canvas.getBoundingClientRect();

            for (let i = 0; i < e.changedTouches.length; i++) {
                const t = e.changedTouches[i];
                this.activeTouches.set(t.identifier, { x: t.clientX - rect.left, y: t.clientY - rect.top });
            }

            if (this.activeTouches.size === 2) {
                // Cancel crosshair & timers on pinch
                if (this.longPressTimeout) clearTimeout(this.longPressTimeout);
                this.isMobileCrosshairActive = false;
                this.renderer.isCrosshairVisible = false;
                this.isCrosshairDirty = true;

                this.isDraggingChart = false;
                this.isDraggingPriceAxis = false;
                this.isDraggingTimeAxis = false;

                const points = Array.from(this.activeTouches.values());
                const dist = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
                if (dist > 5) {
                    this.initialPinchDist = dist;
                    this.initialPinchZoom = this.renderer.zoom;
                }
            } else if (this.activeTouches.size === 1) {
                const t = e.touches[0];
                const x = t.clientX - rect.left;
                const y = t.clientY - rect.top;

                this.touchStartX = x;
                this.touchStartY = y;
                this.touchStartTime = Date.now();

                // Mobile Touch Drawing: Do NOT jump to the touch location! Use and preserve crosshair location!
                if (this.drawingManager.activeToolType) {
                    this.isTouchDrawingMoved = false;
                    const chartWidth = this.canvas.clientWidth - this.renderer.priceAxisWidth;
                    const chartHeight = this.canvas.clientHeight - this.renderer.timeAxisHeight;
                    if (this.renderer.crosshairX <= 0 || this.renderer.crosshairX >= chartWidth) {
                        this.renderer.crosshairX = Math.round(chartWidth * 0.5);
                    }
                    if (this.renderer.crosshairY <= 0 || this.renderer.crosshairY >= chartHeight) {
                        this.renderer.crosshairY = Math.round(chartHeight * 0.5);
                    }
                    this.crosshairStartX = this.renderer.crosshairX;
                    this.crosshairStartY = this.renderer.crosshairY;
                    this.renderer.isCrosshairVisible = true;
                    this.isCrosshairDirty = true;
                    this.updateLegendValues();
                    this.priceAxisRenderer.render();
                    this.timeAxisRenderer.render();

                    // If Point 1 has already been entered, update preview from Point 1 to crosshair
                    if (this.drawingManager.currentDrawing && this.drawingManager.currentDrawing.points.length > 0) {
                        this.drawingManager.onPointerMove(this.renderer, this.renderer.crosshairX, this.renderer.crosshairY);
                    }
                    this.renderer.forceNextRender = true;
                    this.isDirty = true;
                    return; // Stop here, do not pan chart or jump crosshair
                }

                // Phase 3 & 4: Selection Hit Test (Mobile)
                const hitResult = this.drawingManager.trySelect(this.renderer, x, y);
                if (hitResult) {
                    const hitDrawing = hitResult.drawing;
                    this.drawingManager.drawings.forEach(d => d.state = 'idle');
                    hitDrawing.state = 'selected';
                    this.drawingManager.selectedDrawing = hitDrawing;

                    if (hitResult.part === 'handle_0') { this.drawingManager.draggingHandle = 0; return; }
                    if (hitResult.part === 'handle_1') { this.drawingManager.draggingHandle = 1; return; }
                    this.isDirty = true;

                    // If clicking a Text tool, open Text Modal instead of ColorPicker!
                    if (hitDrawing.constructor.name === 'TextDrawing') {
                        WorkspaceManager.openTextEditor(hitDrawing as any);
                        return;
                    }

                    const anchor = document.createElement('div');
                    anchor.style.position = 'absolute';
                    anchor.style.left = `${t.clientX}px`;
                    anchor.style.top = `${t.clientY}px`;
                    document.body.appendChild(anchor);

                    colorPicker.open({
                        anchorElement: anchor,
                        initialColor: '#' + hitDrawing.color.toString(16).padStart(6, '0'),
                        initialOpacity: hitDrawing.alpha,
                        initialThickness: hitDrawing.width,
                        initialStyle: hitDrawing.style,
                        showOpacity: true,
                        showStrokeOptions: true,
                        onDelete: () => {
                            this.drawingManager.deleteDrawing(hitDrawing.id);
                            this.drawingManager.drawings = this.drawingManager.drawings.filter(d => d !== hitDrawing);
                            this.drawingManager.selectedDrawing = null;
                            this.isDirty = true;
                            WorkspaceManager.triggerAutoSave();
                        },
                        onChange: (res) => {
                            hitDrawing.color = parseInt(res.color.replace('#', ''), 16);
                            hitDrawing.alpha = res.opacity;
                            hitDrawing.width = res.thickness || hitDrawing.width;
                            hitDrawing.style = res.style || hitDrawing.style;
                            this.isDirty = true;

                            this.drawingManager.saveDrawing(hitDrawing);

                            WorkspaceManager.triggerAutoSave();
                        }
                    });

                    setTimeout(() => anchor.remove(), 100);
                    return; // Stop chart interactions
                } else {
                    this.drawingManager.drawings.forEach(d => d.state = 'idle');
                    this.drawingManager.selectedDrawing = null;
                    colorPicker.close();
                    this.isDirty = true;
                }

                if (this.isMobileCrosshairActive) {
                    // Crosshair is already active. Snap it to new touch location immediately.
                    this.renderer.crosshairX = x;
                    this.renderer.crosshairY = y;
                    this.isCrosshairDirty = true;
                    this.isDraggingChart = false;
                } else {
                    this.isDraggingChart = true;

                    // Start Long-Press Timer (400ms) to activate mobile crosshair
                    this.longPressTimeout = setTimeout(() => {
                        this.isMobileCrosshairActive = true;
                        this.renderer.isCrosshairVisible = true;
                        this.renderer.crosshairX = this.touchStartX;
                        this.renderer.crosshairY = this.touchStartY;
                        this.isCrosshairDirty = true;
                        this.isDraggingChart = false; // Stop panning
                    }, 400);

                    this.renderer.isCrosshairVisible = false;
                    this.isCrosshairDirty = true;
                }

                this.lastMouseX = t.clientX;
                this.lastMouseY = t.clientY;
            }
        }, { passive: false });

        this.canvas.addEventListener('touchmove', (e) => {
            e.preventDefault();
            const rect = this.canvas.getBoundingClientRect();

            for (let i = 0; i < e.changedTouches.length; i++) {
                const t = e.changedTouches[i];
                this.activeTouches.set(t.identifier, { x: t.clientX - rect.left, y: t.clientY - rect.top });
            }

            // Case A: 2-Finger Pinch-to-Zoom
            if (this.activeTouches.size === 2) {
                const points = Array.from(this.activeTouches.values());
                const currentDist = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);

                if (this.initialPinchDist > 5) {
                    const pinchCenterX = (points[0].x + points[1].x) / 2;
                    const worldBaseX = (pinchCenterX + this.renderer.cameraX) / this.renderer.zoom;
                    const scaleFactor = currentDist / this.initialPinchDist;
                    const newZoom = Math.max(0.1, Math.min(this.initialPinchZoom * scaleFactor, 50));

                    this.renderer.zoom = newZoom;
                    this.renderer.cameraX = (worldBaseX * this.renderer.zoom) - pinchCenterX;
                    this.isLockedToEdge = false;
                    this.isDirty = true;
                }

                // Case B: 1-Finger Interactions
            } else if (this.activeTouches.size === 1) {
                const t = e.touches[0];
                const x = t.clientX - rect.left;
                const y = t.clientY - rect.top;

                // Mobile Touch Drawing: Moving scrolls/positions the crosshair across the screen relative to crosshair location
                if (this.drawingManager.activeToolType) {
                    const deltaX = x - this.touchStartX;
                    const deltaY = y - this.touchStartY;
                    if (Math.hypot(deltaX, deltaY) > 8) {
                        this.isTouchDrawingMoved = true;
                    }
                    const chartWidth = this.canvas.clientWidth - this.renderer.priceAxisWidth;
                    const chartHeight = this.canvas.clientHeight - this.renderer.timeAxisHeight;
                    const targetX = Math.max(0, Math.min(chartWidth, this.crosshairStartX + deltaX));
                    const targetY = Math.max(0, Math.min(chartHeight, this.crosshairStartY + deltaY));

                    this.renderer.crosshairX = targetX;
                    this.renderer.crosshairY = targetY;
                    this.renderer.isCrosshairVisible = true;
                    this.isCrosshairDirty = true;
                    this.updateLegendValues();
                    this.priceAxisRenderer.render();
                    this.timeAxisRenderer.render();

                    // If Point 1 has already been entered, update preview line/box to follow crosshair
                    if (this.drawingManager.currentDrawing && this.drawingManager.currentDrawing.points.length > 0) {
                        this.drawingManager.onPointerMove(this.renderer, targetX, targetY);
                    }
                    this.renderer.forceNextRender = true;
                    this.isDirty = true;
                    return; // Stop here, do not pan chart
                }

                // ---> NEW: Mobile Drawing Handle Drag Support <---
                if (this.drawingManager.selectedDrawing && this.drawingManager.draggingHandle !== null) {
                    let { time, price } = this.drawingManager.isMagnetEnabled
                        ? this.renderer.getMagnetPoint(x, y)
                        : { time: this.renderer.xToTime(x), price: this.renderer.yToPrice(y) };

                    this.drawingManager.selectedDrawing.points[this.drawingManager.draggingHandle] = { time, price };
                    this.isDirty = true;
                    this.renderer.forceNextRender = true; // <-- FIX: Smooth mobile dragging
                    return; // Stop here, do not pan chart
                }

                // Cancel long-press if the user slides their finger (they want to pan, not crosshair)
                if (!this.isMobileCrosshairActive && this.longPressTimeout) {
                    if (Math.hypot(x - this.touchStartX, y - this.touchStartY) > 10) {
                        clearTimeout(this.longPressTimeout);
                        this.longPressTimeout = null;
                    }
                }

                if (this.isMobileCrosshairActive) {
                    // Update Crosshair instead of panning chart
                    this.renderer.crosshairX = x;
                    this.renderer.crosshairY = y;
                    this.isCrosshairDirty = true;
                    this.updateLegendValues();

                    // Broadcast exact timestamp to other panes
                    if (WorkspaceManager.isCrosshairSyncEnabled) {
                        const hoverTime = this.renderer.xToTime(x);
                        WorkspaceManager.broadcastCrosshair(hoverTime, this);
                    }
                } else {
                    // Normal Drag Panning
                    const deltaX = t.clientX - this.lastMouseX;
                    const deltaY = t.clientY - this.lastMouseY;

                    if (this.isDraggingChart) {
                        if (deltaX !== 0) {
                            this.renderer.cameraX -= deltaX;
                            this.isLockedToEdge = false;
                        }
                        if (!this.renderer.isAutoScale && deltaY !== 0) {
                            this.renderer.cameraY += deltaY;
                        }
                    } else if (this.isDraggingPriceAxis) {
                        this.renderer.isAutoScale = false;
                        const screenH = this.renderer.app?.screen?.height || this.canvas.clientHeight || 600;
                        const chartHeight = screenH - this.renderer.timeAxisHeight;
                        const priceRange = this.renderer.currentMaxPrice - this.renderer.currentMinPrice;
                        const stretchFactor = deltaY * (priceRange / chartHeight) * 2;
                        this.renderer.currentMaxPrice += stretchFactor;
                        this.renderer.currentMinPrice -= stretchFactor;
                    } else if (this.isDraggingTimeAxis) {
                        const zoomMultiplier = 1 + (deltaX * 0.005);
                        this.renderer.zoom = Math.max(0.1, Math.min(this.renderer.zoom * zoomMultiplier, 50));
                        this.renderer.cameraX = (this.timeAxisWorldX * this.renderer.zoom) - this.timeAxisAnchorX;
                        this.isLockedToEdge = false;
                    }
                    this.isDirty = true;
                }

                this.lastMouseX = t.clientX;
                this.lastMouseY = t.clientY;
            }
        }, { passive: false });

        let lastMobileTapTime = 0;
        const endTouch = (e: TouchEvent) => {
            const now = Date.now();
            const duration = now - this.touchStartTime;

            // Mobile Touch Drawing: Tap confirms point at current crosshair position
            if (this.drawingManager.activeToolType && this.activeTouches.size === 1) {
                const t = e.changedTouches[0];
                const rect = this.canvas.getBoundingClientRect();
                const x = t.clientX - rect.left;
                const y = t.clientY - rect.top;
                const dist = Math.hypot(x - this.touchStartX, y - this.touchStartY);

                if (!this.isTouchDrawingMoved && dist < 15 && duration < 500) {
                    this.confirmTouchDrawingPoint();
                } else {
                    // Finger moved and lifted: crosshair stays locked at this position for next action
                    this.crosshairStartX = this.renderer.crosshairX;
                    this.crosshairStartY = this.renderer.crosshairY;
                    this.renderer.isCrosshairVisible = true;
                    this.isCrosshairDirty = true;
                    this.renderer.forceNextRender = true;
                    this.isDirty = true;
                }

                for (let i = 0; i < e.changedTouches.length; i++) {
                    this.activeTouches.delete(e.changedTouches[i].identifier);
                }
                return;
            }

            // Mobile Double-Tap to Reset AutoScale
            if (this.activeTouches.size === 1 && duration < 250) {
                if (now - lastMobileTapTime < 300) {
                    this.toggleAutoScale(true);
                }
                lastMobileTapTime = now;
            }

            // Dismiss crosshair if the user does a quick tap anywhere while it's active
            if (this.activeTouches.size === 1 && this.isMobileCrosshairActive) {
                const t = e.changedTouches[0];
                const rect = this.canvas.getBoundingClientRect();
                const x = t.clientX - rect.left;
                const y = t.clientY - rect.top;
                const dist = Math.hypot(x - this.touchStartX, y - this.touchStartY);

                if (dist < 15 && duration < 300) {
                    this.isMobileCrosshairActive = false;
                    this.renderer.isCrosshairVisible = false;
                    this.isCrosshairDirty = true;
                    if (WorkspaceManager.isCrosshairSyncEnabled) {
                        WorkspaceManager.broadcastCrosshair(null, this);
                    }
                }
            }

            if (this.longPressTimeout) {
                clearTimeout(this.longPressTimeout);
                this.longPressTimeout = null;
            }

            // Save modified drawing to DB and reset handle
            if (this.drawingManager.draggingHandle !== null && this.drawingManager.selectedDrawing) {
                this.drawingManager.saveDrawing(this.drawingManager.selectedDrawing);
                this.drawingManager.draggingHandle = null;
            }

            for (let i = 0; i < e.changedTouches.length; i++) {
                this.activeTouches.delete(e.changedTouches[i].identifier);
            }

            if (this.activeTouches.size < 2) {
                this.initialPinchDist = 0;
            }

            if (this.activeTouches.size === 1 && e.touches.length > 0) {
                this.lastMouseX = e.touches[0].clientX;
                this.lastMouseY = e.touches[0].clientY;
                this.isDraggingChart = false;
                this.isDraggingPriceAxis = false;
                this.isDraggingTimeAxis = false;
            } else if (this.activeTouches.size === 0) {
                this.activeTouches.clear();
                this.isDraggingChart = false;
                this.isDraggingPriceAxis = false;
                this.isDraggingTimeAxis = false;
            }
        };

        this.canvas.addEventListener('touchend', endTouch);
        this.canvas.addEventListener('touchcancel', endTouch);

        // When clicking inside this chart, make it the focused pane
        this.canvas.addEventListener('pointerdown', () => {
            WorkspaceManager.setActiveChart(this);
        });
    }

    public toggleAutoScale(forceState?: boolean) {
        this.renderer.isAutoScale = forceState !== undefined ? forceState : !this.renderer.isAutoScale;
        if (this.renderer.isAutoScale) {
            this.renderer.cameraY = 0;
        }
        this.isDirty = true;
        if (this.autoBtn) {
            this.autoBtn.style.color = this.renderer.isAutoScale
                ? themeManager.getResolvedAccentColor()
                : 'var(--chart-text, #787B86)';
        }
        WorkspaceManager.syncTopBar();
        WorkspaceManager.triggerAutoSave();
    }

    public zoomAtCenter(factor: number) {
        const screenWidth = this.renderer.app?.screen?.width || this.canvas.clientWidth;
        const chartWidth = screenWidth - this.renderer.priceAxisWidth;
        const centerX = chartWidth / 2;
        const worldBaseX = (centerX + this.renderer.cameraX) / this.renderer.zoom;

        this.renderer.zoom = Math.max(0.1, Math.min(this.renderer.zoom * factor, 50));
        this.renderer.cameraX = (worldBaseX * this.renderer.zoom) - centerX;
        this.isLockedToEdge = false;
        this.isDirty = true;
    }

    public scrollHorizontal(pixels: number) {
        this.renderer.cameraX += pixels;
        this.isLockedToEdge = false;
        this.isDirty = true;
    }

    public jumpToLive() {
        this.renderer.isAutoScale = true;
        this.renderer.cameraY = 0;
        this.isLockedToEdge = true;

        const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
        const maxScroll = (this.dataStore.length * actualSpacing) - this.canvas.clientWidth;
        this.renderer.cameraX = maxScroll + 150;
        this.isDirty = true;
        if (this.autoBtn) {
            this.autoBtn.style.color = themeManager.getResolvedAccentColor();
        }
        WorkspaceManager.syncTopBar();
    }

    public serialize(): SavedPaneState {
        const hasValidManualScale =
            !this.renderer.isAutoScale &&
            Number.isFinite(this.renderer.currentMinPrice) &&
            Number.isFinite(this.renderer.currentMaxPrice) &&
            this.renderer.currentMaxPrice > this.renderer.currentMinPrice;
        return {
            symbol: this.currentSymbol,
            timeframe: this.currentInterval,
            chartMode: this.renderer.chartMode,
            isAutoScale: this.renderer.isAutoScale,
            ...(hasValidManualScale
                ? { minPrice: this.renderer.currentMinPrice, maxPrice: this.renderer.currentMaxPrice }
                : {}),
            candleHtfTimeframe: this.candleHtfTimeframe,
            candleHtfCustomMins: this.candleHtfCustomMins,
            autoPeekOnClose: this.autoPeekCadence !== 'off',
            autoPeekCadence: this.autoPeekCadence,
            autoPeekCustomValue: this.autoPeekCustomValue,
            htfOverlayDurationSec: this.htfOverlayDurationSec,
            showHtfWicks: this.showHtfWicks,
            htfCandleOpacity: this.htfCandleOpacity,
            showHtfOverlayHud: this.showHtfOverlayHud,
            indicators: this.indicatorManager.activeIndicators.map(i => IndicatorRegistry.serialize(i))
        };
    }

    public async deserialize(state: SavedPaneState) {
        const myGen = ++this.switchGen;
        this.isPendingRestore = true;
        try {
            this.currentSymbol = state.symbol || 'BTCUSDT';
            this.currentInterval = state.timeframe || '1m';
            this.renderer.currentSymbol = this.currentSymbol;
            this.renderer.currentInterval = this.currentInterval;
            this.indicatorManager.currentSymbol = this.currentSymbol;
            this.indicatorManager.currentInterval = this.currentInterval;
            this.indicatorManager.paneId = this.paneId;

            if (state.candleHtfTimeframe !== undefined) this.candleHtfTimeframe = state.candleHtfTimeframe;
            if (state.candleHtfCustomMins !== undefined) this.candleHtfCustomMins = state.candleHtfCustomMins;
            if (state.autoPeekCadence !== undefined) {
                this.autoPeekCadence = state.autoPeekCadence;
            } else if (state.autoPeekOnClose !== undefined) {
                this.autoPeekCadence = state.autoPeekOnClose ? 'htf_close' : 'off';
            }
            if (state.autoPeekCustomValue !== undefined) this.autoPeekCustomValue = state.autoPeekCustomValue;
            this.autoPeekOnClose = this.autoPeekCadence !== 'off';
            if (state.htfOverlayDurationSec !== undefined) this.htfOverlayDurationSec = state.htfOverlayDurationSec;
            if (state.showHtfWicks !== undefined) this.showHtfWicks = state.showHtfWicks;
            if (state.htfCandleOpacity !== undefined) this.htfCandleOpacity = state.htfCandleOpacity;
            if (state.showHtfOverlayHud !== undefined) this.showHtfOverlayHud = state.showHtfOverlayHud;

            await this.drawingManager.loadDrawings(this.currentSymbol);
            if (!this.isRunning || myGen !== this.switchGen) return;

            this.renderer.chartMode = (state.chartMode as any) || 'candles';
            const savedAutoScale = state.isAutoScale ?? true;
            const hasValidSavedBounds =
                typeof state.minPrice === 'number' &&
                typeof state.maxPrice === 'number' &&
                Number.isFinite(state.minPrice) &&
                Number.isFinite(state.maxPrice) &&
                state.maxPrice > state.minPrice;
            if (!savedAutoScale && hasValidSavedBounds) {
                this.renderer.isAutoScale = false;
                this.renderer.currentMinPrice = state.minPrice!;
                this.renderer.currentMaxPrice = state.maxPrice!;
            } else {
                this.renderer.isAutoScale = true;
            }

            this.indicatorManager.clearAll(this.renderer);
            if (state.indicators) {
                state.indicators.forEach(indState => {
                    const ind = IndicatorRegistry.deserialize(indState);
                    if (ind) this.indicatorManager.addIndicator(ind);
                });
            }

            await this.startLiveBinance(this.currentSymbol, this.currentInterval, true, myGen);
            if (!this.isRunning || myGen !== this.switchGen) return;

            this.updateLegend();
            this.updateControlsLayout();
            this.updateHtfOverlayControl();
        } finally {
            if (myGen === this.switchGen) {
                this.isPendingRestore = false;
            }
        }
        if (!this.isRunning || myGen !== this.switchGen) return;
        WorkspaceManager.syncSessions(this);
        WorkspaceManager.syncSeparators(this);
        WorkspaceManager.syncClock(this);
    }

    public async switchTimeframe(newInterval: string) {
        const myGen = ++this.switchGen;
        this.currentInterval = newInterval;
        this.dataStore.interval = newInterval;
        this.renderer.currentInterval = newInterval;
        this.renderer.currentSymbol = this.currentSymbol;
        this.indicatorManager.currentSymbol = this.currentSymbol;
        this.indicatorManager.currentInterval = newInterval;
        this.indicatorManager.paneId = this.paneId;
        this.network.disconnect();
        this.dataStore.clear();
        this.indicatorManager.resetAll();
        this.isDirty = true;
        this.priceAxisRenderer.render();

        await this.network.connect(this.currentSymbol, this.currentInterval, (prependedCount = 0, isClosed = true) => {
            if (!this.isRunning || myGen !== this.switchGen) return;
            if (prependedCount > 0) {
                if (!this.isLockedToEdge) {
                    const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
                    this.renderer.cameraX += prependedCount * actualSpacing;
                }
                this.indicatorManager.resetAll();
                this.renderer.isHistoricalDirty = true;
                this.renderer.isSessionDirty = true;
            }
            this.indicatorManager.update(this.dataStore, isClosed); // Run Math Engine
            if (this.dataStore.length > 0) {
                const lastBase = (this.dataStore.length - 1) * 6;
                this.checkAutoPeekOnClose(this.dataStore.data[lastBase]);
            }
            this.renderer.forceNextRender = true;
            this.renderer.isSessionDirty = true;
            this.isDirty = true;
            if (this.isLockedToEdge) {
                const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
                const maxScroll = (this.dataStore.length * actualSpacing) - this.canvas.clientWidth;
                this.renderer.cameraX = maxScroll + 150;
            }
        }, (pct: number) => {
            if (!this.isRunning || myGen !== this.switchGen) return;
            // ---> NEW ON TICKER CALLBACK <---
            this.currentChangePct = pct;
            if (WorkspaceManager.getActiveChart() === this) {
                WorkspaceManager.syncTopBar();
            }
        });
        if (!this.isRunning || myGen !== this.switchGen) return;
        this.jumpToLive();
        this.updateHtfOverlayControl();
        WorkspaceManager.triggerAutoSave();
    }

    public async switchSymbol(newSymbol: string) {
        const myGen = ++this.switchGen;
        this.currentSymbol = newSymbol;
        this.dataStore.interval = this.currentInterval;
        this.renderer.currentSymbol = newSymbol;
        this.renderer.currentInterval = this.currentInterval;
        this.indicatorManager.currentSymbol = newSymbol;
        this.indicatorManager.currentInterval = this.currentInterval;
        this.indicatorManager.paneId = this.paneId;
        this.drawingManager.loadDrawings(newSymbol); // Load DB drawings!
        this.network.disconnect();
        this.dataStore.clear();
        this.indicatorManager.resetAll();
        this.isDirty = true;
        this.priceAxisRenderer.render();

        await this.network.connect(this.currentSymbol, this.currentInterval, (prependedCount = 0, isClosed = true) => {
            if (!this.isRunning || myGen !== this.switchGen) return;
            if (prependedCount > 0) {
                if (!this.isLockedToEdge) {
                    const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
                    this.renderer.cameraX += prependedCount * actualSpacing;
                }
                this.indicatorManager.resetAll();
                this.renderer.isHistoricalDirty = true;
                this.renderer.isSessionDirty = true;
            }
            this.indicatorManager.update(this.dataStore, isClosed); // Run Math Engine
            this.isDirty = true;
            this.priceAxisRenderer.render();
            if (this.isLockedToEdge) {
                const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
                const maxScroll = (this.dataStore.length * actualSpacing) - this.canvas.clientWidth;
                this.renderer.cameraX = maxScroll + 150;
            }
        }, (pct: number) => {
            if (!this.isRunning || myGen !== this.switchGen) return;
            // ---> NEW ON TICKER CALLBACK <---
            this.currentChangePct = pct;
            if (WorkspaceManager.getActiveChart() === this) {
                WorkspaceManager.syncTopBar();
            }
        });
        if (!this.isRunning || myGen !== this.switchGen) return;
        this.jumpToLive();
        this.updateHtfOverlayControl();
        WorkspaceManager.triggerAutoSave();
    }

    public async startLiveBinance(symbol: string, interval: string, skipLoadDrawings = false, expectedGen?: number) {
        const myGen = expectedGen ?? ++this.switchGen;
        this.currentSymbol = symbol;
        this.renderer.currentSymbol = symbol;
        this.indicatorManager.currentSymbol = symbol;
        this.indicatorManager.currentInterval = interval;
        this.indicatorManager.paneId = this.paneId;
        this.currentInterval = interval;
        this.renderer.currentInterval = interval;

        if (!skipLoadDrawings) {
            await this.drawingManager.loadDrawings(symbol);
            if (!this.isRunning || myGen !== this.switchGen) return;
        }

        await this.renderer.init(this.canvas);
        if (!this.isRunning || myGen !== this.switchGen) return;

        // Immediate layout sync so axes render immediately on startup
        const initRect = this.chartCanvas.getBoundingClientRect();
        if (initRect.width > 0 && initRect.height > 0) {
            this.renderer.resize(initRect.width, initRect.height);
        }
        this.priceAxisRenderer.render();
        this.timeAxisRenderer.render();

        await this.network.connect(symbol, interval, (prependedCount = 0, isClosed = true) => {
            if (!this.isRunning || myGen !== this.switchGen) return;
            if (prependedCount > 0) {
                if (!this.isLockedToEdge) {
                    const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
                    this.renderer.cameraX += prependedCount * actualSpacing;
                }
                this.indicatorManager.resetAll();
                this.renderer.isHistoricalDirty = true;
                this.renderer.isSessionDirty = true;
            }
            // Propagate live unclosed tick state to indicator pipeline
            this.indicatorManager.update(this.dataStore, isClosed);
            if (this.dataStore.length > 0) {
                const lastBase = (this.dataStore.length - 1) * 6;
                this.checkAutoPeekOnClose(this.dataStore.data[lastBase]);
            }
            this.renderer.forceNextRender = true;
            this.renderer.isSessionDirty = true;
            this.isDirty = true;
            if (this.isLockedToEdge) {
                const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
                const maxScroll = (this.dataStore.length * actualSpacing) - this.canvas.clientWidth;
                this.renderer.cameraX = maxScroll + 150;
            }
        }, (pct: number) => {
            if (!this.isRunning || myGen !== this.switchGen) return;
            // ---> NEW ON TICKER CALLBACK <---
            this.currentChangePct = pct;
            if (WorkspaceManager.getActiveChart() === this) {
                WorkspaceManager.syncTopBar();
            }
        });
        if (!this.isRunning || myGen !== this.switchGen) return;

        this.renderer.currentInterval = this.currentInterval;
        const actualSpacing = this.renderer.candleSpacing * this.renderer.zoom;
        const initialMaxScroll = (this.dataStore.length * actualSpacing) - this.canvas.clientWidth;
        this.renderer.cameraX = initialMaxScroll + 150;

        this.watchdogTimer = setInterval(() => {
            if (this.isRunning) {
                // Only mark WebGL chart dirty if theme actually changed
                const themeChanged = themeManager.evaluateDynamicTheme();
                if (themeChanged) {
                    this.isDirty = true;
                }

                // 🕒 Watchdog: Detect 00:00 countdown hang (overdue by 3+ seconds)
                if (this.dataStore.length > 0) {
                    const lastBase = (this.dataStore.length - 1) * 6;
                    const lastTime = this.dataStore.data[lastBase];
                    const intervalMs = this.renderer.parseIntervalMs(this.currentInterval);
                    const remainingMs = (lastTime + intervalMs) - BinanceClient.getServerTime();

                    if (remainingMs <= -3000) {
                        const now = Date.now();
                        // 5s cooldown between recovery attempts
                        if (now - this.lastWatchdogRecovery > 5000) {
                            this.lastWatchdogRecovery = now;
                            this.network.handleWatchdogRecovery();
                        }
                    }

                    // Check if HTF candle boundary was crossed in real time
                    this.checkAutoPeekOnClose(BinanceClient.getServerTime());
                }

                // Isolated partial update: Only repaints the countdown pill and clock badges
                this.priceAxisRenderer.updateCountdownOnly();
                this.timeAxisRenderer.updateClocksOnly();
            }
        }, 1000);

        let lastFrameTime = performance.now();
        let actualDrawCount = 0;
        let lastFpsLog = performance.now();

        // On-screen HUD for mobile & desktop (pane-scoped class, no duplicate DOM IDs)
        let hud = this.container.querySelector('.engine-hud') as HTMLElement;
        if (!hud) {
            hud = document.createElement('div');
            hud.className = 'engine-hud';
            hud.style.cssText = 'position: absolute; top: 42px; right: 70px; z-index: 999; background: rgba(0,0,0,0.7); color: #00F5D4; font-family: monospace; font-size: 11px; padding: 2px 6px; border-radius: 4px; pointer-events: none; border: 1px solid rgba(0,245,212,0.3);';
            hud.textContent = 'Paint: 0.0 FPS';
            this.container.appendChild(hud);
        }
        hud.style.display = WorkspaceManager.showPaintFpsHud ? 'block' : 'none';
        let lastSecTick = 0;

        const loop = (now: number) => {
            if (!this.isRunning) return;
            const frameInterval = 1000 / WorkspaceManager.targetFPS;
            const elapsed = now - lastFrameTime;

            if (elapsed >= frameInterval) {
                lastFrameTime = now - (elapsed % frameInterval);

                // Live 1-second tick: refresh lightweight axis/clock countdowns ONLY
                // (avoid unconditionally forcing isHistoricalDirty = true across all panes & heavy indicators)
                if (now - lastSecTick >= 1000) {
                    lastSecTick = now;
                    this.priceAxisRenderer.updateCountdownOnly();
                    this.timeAxisRenderer.updateClocksOnly();
                }

                if (this.isDirty) {
                    // Update stacked oscillator height and dock AUTO button
                    const oscHeight = this.indicatorManager.getTotalOscillatorHeight();
                    this.renderer.oscHeight = oscHeight;
                    this.renderer.indicatorOscContainer.visible = oscHeight > 0;
                    this.updateControlsLayout();

                    const activeOsc = this.indicatorManager.getActiveOscillator();
                    this.renderer.activeOscillatorScale = activeOsc?.oscillatorScale;

                    // 1. Evaluate dirty state and calculate positions
                    this.renderer.renderFrame();

                    // 2. Only submit GPU draw call if something visible actually changed
                    if (this.renderer.isRenderDirty) {
                        // Only rebuild indicators, drawings & time axis if camera moved, candle closed, OR live price changed
                        if (this.renderer.isHistoricalDirty || this.renderer.isLivePriceDirty) {
                            this.renderer.sessionBoxGraphics?.clear();
                            this.renderer.strictCbcGraphics?.clear();
                            this.renderer.indicatorMainGraphics.clear();
                            this.renderer.indicatorOscGraphics.clear();
                            this.renderer.hideAllIndicatorMeshes();
                            this.indicatorManager.render(
                                this.renderer,
                                this.renderer.indicatorMainGraphics,
                                this.renderer.indicatorOscGraphics,
                                this.renderer.sessionBoxGraphics,
                                this.renderer.strictCbcGraphics
                            );

                            if (this.isHtfOverlayActive) {
                                const htfBars = this.getResampledHtfBars();
                                const effectiveMs = this.getEffectiveHtfMs();
                                const chartTfMs = this.renderer.parseIntervalMs(this.currentInterval);
                                this.renderer.renderHtfOverlayCandles(htfBars, this.showHtfWicks, this.htfCandleOpacity, effectiveMs, chartTfMs);
                            } else {
                                this.renderer.clearHtfOverlay();
                            }

                            this.drawingManager.render(this.renderer, this.renderer.drawingGraphics);
                            this.timeAxisRenderer.render();
                        }

                        this.renderer.renderCrosshair();
                        this.priceAxisRenderer.render();

                        this.renderer.render(); // 🎯 Refreshes WebGL canvas on pan/drag
                        actualDrawCount++;
                    } else {
                        // Main canvas is idle in history: update only the price axis badge
                        this.priceAxisRenderer.updateCountdownOnly();
                    }

                    this.isDirty = false;
                    this.isCrosshairDirty = false;
                }

                else if (this.isCrosshairDirty) {
                    this.renderer.renderCrosshair();
                    this.priceAxisRenderer.render();
                    this.timeAxisRenderer.render();

                    this.isCrosshairDirty = false;
                    this.renderer.render(); // 🎯 Submit frame for crosshair move
                }
                // Update live paint rate on-screen and in console every 1 second
                if (now - lastFpsLog >= 1000) {
                    const trueFps = (actualDrawCount / ((now - lastFpsLog) / 1000)).toFixed(1);
                    if (hud && WorkspaceManager.showPaintFpsHud) {
                        hud.textContent = `Paint: ${trueFps} FPS`;
                    }
                    if (WorkspaceManager.logPaintFps) {
                        console.log(`[Engine] True Canvas Paint Rate: ${trueFps} FPS`);
                    }
                    actualDrawCount = 0;
                    lastFpsLog = now;
                }
            }
            requestAnimationFrame(loop);
        };
        requestAnimationFrame(loop);
    }
}

// =========================================================================
// 🚀 WORKSPACE & MULTI-PANE MANAGER
// =========================================================================
export class WorkspaceManager {
    private static charts: EcoChart[] = [];
    private static activeChart: EcoChart | null = null;
    public static isAutoHideNav = true;
    public static isCrosshairSyncEnabled = true;
    public static showPaintFpsHud = true;
    public static logPaintFps = true;
    public static targetFPS = 60;
    public static showIndicatorSettingsFn: ((ind: any) => void) | null = null; // <-- Bridge to settings view

    public static updateHudVisibility() {
        document.querySelectorAll('.engine-hud').forEach(el => {
            (el as HTMLElement).style.display = this.showPaintFpsHud ? 'block' : 'none';
        });
    }

    public static currentLayout = '1';
    private static saveTimeout: any = null;
    public static toolbarDockMode: 'free' | 'top' = 'free';
    public static toolbarVisibility: 'autohide' | 'always' = 'autohide';
    public static toolbarCustomPos: { left: number; top: number } | null = null;
    public static topBarDisplayMode: 'change' | 'none' = 'change';
    public static syncModalInputs: () => void = () => {};

    // Global Timeframe Download Limits (Stored in days, -1 = Infinity)
    public static dataLimits: Record<string, number> = {
        'limit_1m_3m': 7,
        'limit_4m_8m': 7,
        'limit_9m_12m': 30,
        'limit_15m': 90,
        'limit_30m_45m': 180,
        'limit_1h_3h': 365,
        'limit_4h_6h': 730,
        'limit_7h_12h': 1460,
        'limit_13h_1d': 1825,
        'limit_1w_1M': 3650
    };

    public static sessionConfig = {
        enabled: true,
        showOnAxis: true,
        showOnChart: false,
        showRanges: true,
        axisOpacity: 40,
        // Timezone
        timezoneOffset: 0,
        exchangeTimezone: true,
        // Ranges Settings
        rangeTransparency: 80,
        rangeOutline: true,
        rangeLabel: true,
        showEndTime: true,
        showMean: false,
        // Opening & Session Transition
        highlightOpen: true,
        openWindowDuration: 15,
        showOpeningRange: true,
        showPreOpenZone: true,
        endOnNextOpen: true,
        showOpenBellLine: true,
        // Session A
        sessionA: {
            enabled: true,
            name: 'New York',
            hours: '1300-2200',
            range: true,
            color: '#EF5350'
        },
        // Session B
        sessionB: {
            enabled: true,
            name: 'London',
            hours: '0700-1600',
            range: true,
            color: '#2962FF'
        },
        // Session C
        sessionC: {
            enabled: true,
            name: 'Tokyo',
            hours: '0000-0900',
            range: true,
            color: '#FBC02D'
        },
        // Session D
        sessionD: {
            enabled: false,
            name: 'Sydney',
            hours: '2100-0600',
            range: true,
            color: '#AB47BC'
        },
        asiaColor: '#FBC02D80',
        londonColor: '#2962FF80',
        nyColor: '#EF535080'
    };

    public static ensureSessionConfig() {
        if (!this.sessionConfig) {
            this.sessionConfig = {} as any;
        }
        const sc = this.sessionConfig as any;
        if (sc.enabled === undefined) sc.enabled = true;
        if (sc.showOnAxis === undefined) sc.showOnAxis = true;
        if (sc.showOnChart === undefined) sc.showOnChart = false;
        if (sc.showRanges === undefined) sc.showRanges = true;
        if (sc.axisOpacity === undefined) sc.axisOpacity = 40;
        if (sc.timezoneOffset === undefined) sc.timezoneOffset = 0;
        if (sc.exchangeTimezone === undefined) sc.exchangeTimezone = true;
        if (sc.rangeTransparency === undefined) sc.rangeTransparency = 80;
        if (sc.rangeOutline === undefined) sc.rangeOutline = true;
        if (sc.rangeLabel === undefined) sc.rangeLabel = true;
        if (sc.showEndTime === undefined) sc.showEndTime = true;
        if (sc.showMean === undefined) sc.showMean = false;
        if (sc.highlightOpen === undefined) sc.highlightOpen = true;
        if (sc.openWindowDuration === undefined) sc.openWindowDuration = 15;
        if (sc.showOpeningRange === undefined) sc.showOpeningRange = true;
        if (sc.showPreOpenZone === undefined) sc.showPreOpenZone = true;
        if (sc.endOnNextOpen === undefined) sc.endOnNextOpen = true;
        if (sc.showOpenBellLine === undefined) sc.showOpenBellLine = true;

        if (!sc.sessionA) {
            sc.sessionA = {
                enabled: true,
                name: 'New York',
                hours: '1300-2200',
                range: true,
                color: sc.nyColor || '#EF5350'
            };
        } else {
            if (sc.sessionA.enabled === undefined) sc.sessionA.enabled = true;
            if (!sc.sessionA.name) sc.sessionA.name = 'New York';
            if (!sc.sessionA.hours) sc.sessionA.hours = '1300-2200';
            if (sc.sessionA.range === undefined) sc.sessionA.range = true;
            if (!sc.sessionA.color) sc.sessionA.color = '#EF5350';
        }

        if (!sc.sessionB) {
            sc.sessionB = {
                enabled: true,
                name: 'London',
                hours: '0700-1600',
                range: true,
                color: sc.londonColor || '#2962FF'
            };
        } else {
            if (sc.sessionB.enabled === undefined) sc.sessionB.enabled = true;
            if (!sc.sessionB.name) sc.sessionB.name = 'London';
            if (!sc.sessionB.hours) sc.sessionB.hours = '0700-1600';
            if (sc.sessionB.range === undefined) sc.sessionB.range = true;
            if (!sc.sessionB.color) sc.sessionB.color = '#2962FF';
        }

        if (!sc.sessionC) {
            sc.sessionC = {
                enabled: true,
                name: 'Tokyo',
                hours: '0000-0900',
                range: true,
                color: sc.asiaColor || '#FBC02D'
            };
        } else {
            if (sc.sessionC.enabled === undefined) sc.sessionC.enabled = true;
            if (!sc.sessionC.name) sc.sessionC.name = 'Tokyo';
            if (!sc.sessionC.hours) sc.sessionC.hours = '0000-0900';
            if (sc.sessionC.range === undefined) sc.sessionC.range = true;
            if (!sc.sessionC.color) sc.sessionC.color = '#FBC02D';
        }

        if (!sc.sessionD) {
            sc.sessionD = {
                enabled: false,
                name: 'Sydney',
                hours: '2100-0600',
                range: true,
                color: '#AB47BC'
            };
        } else {
            if (sc.sessionD.enabled === undefined) sc.sessionD.enabled = false;
            if (!sc.sessionD.name) sc.sessionD.name = 'Sydney';
            if (!sc.sessionD.hours) sc.sessionD.hours = '2100-0600';
            if (sc.sessionD.range === undefined) sc.sessionD.range = true;
            if (!sc.sessionD.color) sc.sessionD.color = '#AB47BC';
        }
    }

    public static clockConfig = {
        enabled: true,
        primaryTz: 'America/New_York',
        secondaryTz: 'Europe/London'
    };

    public static getTzLabel(tz: string): string {
        const map: Record<string, string> = {
            'America/New_York': 'NYC',
            'Europe/London': 'LON',
            'Asia/Tokyo': 'TYO',
            'Asia/Hong_Kong': 'HKG',
            'Europe/Frankfurt': 'FRA',
            'UTC': 'UTC',
            'local': 'LOC'
        };
        return map[tz] || 'UTC';
    }

    public static syncClock(target?: EcoChart) {
        const targets = target ? [target] : this.charts.filter(c => !c.isPendingRestore);
        targets.forEach(c => {
            c.renderer.clockConfig = {
                enabled: this.clockConfig.enabled,
                primaryTz: this.clockConfig.primaryTz,
                primaryLabel: this.getTzLabel(this.clockConfig.primaryTz),
                secondaryTz: this.clockConfig.secondaryTz,
                secondaryLabel: this.getTzLabel(this.clockConfig.secondaryTz)
            };
            c.isDirty = true;
        });
    }

    public static syncSessions(target?: EcoChart) {
        this.ensureSessionConfig();
        const sc = this.sessionConfig;

        const parseSess = (hex: string) => {
            const clean = (hex || '#FFFFFF').replace('#', '');
            const color = parseInt(clean.slice(0, 6), 16) || 0;
            const alpha = clean.length >= 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 0.5;
            return { color, alpha };
        };

        const sessA = sc.sessionA;
        const sessB = sc.sessionB;
        const sessC = sc.sessionC;
        const sessD = sc.sessionD;

        // Separate subtle background colors for GPU mesh shading so changing the box range color ONLY changes the box!
        const bgA = (sessA as any).bgColor || sc.nyColor || '#EF535040';
        const bgB = (sessB as any).bgColor || sc.londonColor || '#2962FF40';
        const bgC = (sessC as any).bgColor || sc.asiaColor || '#FBC02D40';
        const bgD = (sessD as any).bgColor || '#AB47BC40';

        const sessionsForRenderer = [
            { enabled: sessA.enabled, hours: sessA.hours, ...parseSess(bgA) },
            { enabled: sessB.enabled, hours: sessB.hours, ...parseSess(bgB) },
            { enabled: sessC.enabled, hours: sessC.hours, ...parseSess(bgC) },
            { enabled: sessD.enabled, hours: sessD.hours, ...parseSess(bgD) }
        ];

        const targets = target ? [target] : this.charts.filter(c => !c.isPendingRestore);
        targets.forEach(c => {
            // 1. Sync GPU Session Mesh (Background Shading & Time Axis highlights)
            c.renderer.sessionConfig = {
                enabled: sc.enabled,
                showOnAxis: sc.showOnAxis,
                showOnChart: sc.showOnChart,
                axisOpacity: sc.axisOpacity ?? 40,
                timezoneOffset: sc.exchangeTimezone ? 0 : (sc.timezoneOffset || 0),
                sessions: sessionsForRenderer,
                endOnNextOpen: sc.endOnNextOpen ?? true
            };
            c.renderer.isSessionDirty = true;

            // 2. Sync Market Sessions Indicator (Range boxes, dotted outlines, labels, means, opening highlights)
            const indMgr = c.indicatorManager;
            let activeSessions = indMgr.activeIndicators.find(i => i instanceof MarketSessionsIndicator) as MarketSessionsIndicator | undefined;
            if (!sc.enabled || !sc.showRanges) {
                if (activeSessions) indMgr.removeIndicator(activeSessions.id, c.renderer);
            } else {
                if (!activeSessions) {
                    activeSessions = new MarketSessionsIndicator();
                    indMgr.addIndicator(activeSessions);
                }
                activeSessions.setParam('showRanges', sc.showRanges ?? true);
                activeSessions.setParam('exchangeTimezone', sc.exchangeTimezone ?? true);
                activeSessions.setParam('timezoneOffset', sc.timezoneOffset ?? 0);
                activeSessions.setParam('rangeTransparency', sc.rangeTransparency ?? 80);
                activeSessions.setParam('rangeOutline', sc.rangeOutline ?? true);
                activeSessions.setParam('rangeLabel', sc.rangeLabel ?? true);
                activeSessions.setParam('showEndTime', sc.showEndTime ?? true);
                activeSessions.setParam('showMean', sc.showMean ?? false);
                activeSessions.setParam('axisOpacity', sc.axisOpacity ?? 40);

                activeSessions.setParam('highlightOpen', sc.highlightOpen ?? true);
                activeSessions.setParam('openWindowDuration', sc.openWindowDuration ?? 15);
                activeSessions.setParam('showOpeningRange', sc.showOpeningRange ?? true);
                activeSessions.setParam('showPreOpenZone', sc.showPreOpenZone ?? true);
                activeSessions.setParam('endOnNextOpen', sc.endOnNextOpen ?? true);
                activeSessions.setParam('showOpenBellLine', sc.showOpenBellLine ?? true);

                activeSessions.setParam('showSessionA', sessA.enabled);
                activeSessions.setParam('sessionAName', sessA.name);
                activeSessions.setParam('sessionATime', sessA.hours);
                activeSessions.setParam('sessionARange', sessA.range);
                activeSessions.setParam('sessionAColor', sessA.color);

                activeSessions.setParam('showSessionB', sessB.enabled);
                activeSessions.setParam('sessionBName', sessB.name);
                activeSessions.setParam('sessionBTime', sessB.hours);
                activeSessions.setParam('sessionBRange', sessB.range);
                activeSessions.setParam('sessionBColor', sessB.color);

                activeSessions.setParam('showSessionC', sessC.enabled);
                activeSessions.setParam('sessionCName', sessC.name);
                activeSessions.setParam('sessionCTime', sessC.hours);
                activeSessions.setParam('sessionCRange', sessC.range);
                activeSessions.setParam('sessionCColor', sessC.color);

                activeSessions.setParam('showSessionD', sessD.enabled);
                activeSessions.setParam('sessionDName', sessD.name);
                activeSessions.setParam('sessionDTime', sessD.hours);
                activeSessions.setParam('sessionDRange', sessD.range);
                activeSessions.setParam('sessionDColor', sessD.color);

                activeSessions.update(c.dataStore, true);
            }

            c.renderer.forceNextRender = true;
            c.renderer.isHistoricalDirty = true;
            c.isDirty = true;
            c.timeAxisRenderer.render();
        });
    }

    public static separatorConfig = {
        enabled: true,
        showDOW: true,
        dowPosition: 'Bottom',
        dowVerticalOffset: 28,
        dowColor: '#D1D4DC',
        showDay: true,
        lineColor: '#D2D2D380',
        lineStyle: 'Solid',
        show4H: true,
        lineColor4H: '#80808066',
        lineStyle4H: 'Dotted',
        show1H: false,
        lineColor1H: '#80808066',
        lineStyle1H: 'Dotted',
        showFuture: true
    };

    public static syncSeparators(target?: EcoChart) {
        const targets = target ? [target] : this.charts.filter(c => !c.isPendingRestore);
        targets.forEach(c => {
            const ind = c.indicatorManager.activeIndicators.find(i => i instanceof PeriodSeparatorIndicator) as PeriodSeparatorIndicator | undefined;
            if (ind) {
                ind.visible = this.separatorConfig.enabled;
                ind.updateParams({
                    showDOW: this.separatorConfig.showDOW,
                    dowPosition: this.separatorConfig.dowPosition,
                    dowVerticalOffset: this.separatorConfig.dowVerticalOffset,
                    dowColor: this.separatorConfig.dowColor,
                    showDay: this.separatorConfig.showDay,
                    lineColor: this.separatorConfig.lineColor,
                    lineStyle: this.separatorConfig.lineStyle,
                    show4H: this.separatorConfig.show4H,
                    lineColor4H: this.separatorConfig.lineColor4H,
                    lineStyle4H: this.separatorConfig.lineStyle4H,
                    show1H: this.separatorConfig.show1H,
                    lineColor1H: this.separatorConfig.lineColor1H,
                    lineStyle1H: this.separatorConfig.lineStyle1H,
                    showFuture: this.separatorConfig.showFuture
                });
                c.renderer.forceNextRender = true;
                c.renderer.isHistoricalDirty = true;
                c.isDirty = true;
            } else if (this.separatorConfig.enabled) {
                const newInd = new PeriodSeparatorIndicator();
                newInd.updateParams({ ...this.separatorConfig });
                c.indicatorManager.addIndicator(newInd);
                newInd.update(c.dataStore, true);
                c.renderer.forceNextRender = true;
                c.renderer.isHistoricalDirty = true;
                c.isDirty = true;
            }
        });
    }

    // CUSTOM DIALOG PROMISE
    public static async confirmAction(title: string, message: string): Promise<boolean> {
        return new Promise((resolve) => {
            const modal = document.getElementById('custom-confirm') as HTMLDialogElement;
            if (!modal) return resolve(window.confirm(message));

            document.getElementById('confirm-title')!.textContent = title;
            document.getElementById('confirm-msg')!.textContent = message;

            const btnCancel = document.getElementById('btn-confirm-cancel');
            const btnOk = document.getElementById('btn-confirm-ok');

            const cleanup = () => {
                btnCancel?.removeEventListener('click', onCancel);
                btnOk?.removeEventListener('click', onOk);
                modal.close();
            };

            const onCancel = () => { cleanup(); resolve(false); };
            const onOk = () => { cleanup(); resolve(true); };

            btnCancel?.addEventListener('click', onCancel);
            btnOk?.addEventListener('click', onOk);

            modal.showModal();
        });
    }


    // Open Text Tool Editor Modal
    public static currentEditingText: any = null;

    private static settingsModalPromise: Promise<import('./ui/SettingsModalController').SettingsModalController> | null = null;
    private static aiExportModalPromise: Promise<import('./ui/AiExportModalController').AiExportModalController> | null = null;
    private static symbolSearchModalPromise: Promise<import('./ui/SymbolSearchModalController').SymbolSearchModalController> | null = null;
    private static indicatorsModalPromise: Promise<import('./ui/IndicatorsModalController').IndicatorsModalController> | null = null;
    private static textAndTfModalsPromise: Promise<import('./ui/TextAndTimeframeModals').TextAndTimeframeModalsController> | null = null;

    public static loadSettingsModal() {
        if (!this.settingsModalPromise) {
            this.settingsModalPromise = import('./ui/SettingsModalController').then((m) => {
                const ctrl = m.initSettingsModal({
                    getCharts: () => this.charts,
                    getActiveChart: () => this.getActiveChart(),
                    ensureSessionConfig: () => this.ensureSessionConfig(),
                    getSessionConfig: () => this.sessionConfig,
                    getClockConfig: () => this.clockConfig,
                    getSeparatorConfig: () => this.separatorConfig,
                    getDataLimits: () => this.dataLimits,
                    getTargetFPS: () => this.targetFPS,
                    setTargetFPS: (fps) => { this.targetFPS = fps; },
                    getToolbarDockMode: () => this.toolbarDockMode,
                    setToolbarDockMode: (mode) => { this.toolbarDockMode = mode; },
                    getToolbarVisibility: () => this.toolbarVisibility,
                    setToolbarVisibility: (mode) => { this.toolbarVisibility = mode; },
                    clearToolbarCustomPos: () => { this.toolbarCustomPos = null; },
                    getTopBarDisplayMode: () => this.topBarDisplayMode,
                    setTopBarDisplayMode: (mode) => { this.topBarDisplayMode = mode; },
                    getIsAutoHideNav: () => this.isAutoHideNav,
                    setIsAutoHideNav: (v) => { this.isAutoHideNav = v; },
                    getIsCrosshairSyncEnabled: () => this.isCrosshairSyncEnabled,
                    setIsCrosshairSyncEnabled: (v) => { this.isCrosshairSyncEnabled = v; },
                    getShowPaintFpsHud: () => this.showPaintFpsHud,
                    setShowPaintFpsHud: (v) => { this.showPaintFpsHud = v; },
                    getLogPaintFps: () => this.logPaintFps,
                    setLogPaintFps: (v) => { this.logPaintFps = v; },
                    syncSessions: () => this.syncSessions(),
                    syncClock: () => this.syncClock(),
                    syncSeparators: () => this.syncSeparators(),
                    syncTopBar: () => this.syncTopBar(),
                    updateToolbarDock: () => this.updateToolbarDock(),
                    updateToolbarVisibility: () => this.updateToolbarVisibility(),
                    autoCenterToolbar: (force) => this.autoCenterToolbar(force),
                    updateHudVisibility: () => this.updateHudVisibility(),
                    broadcastCrosshair: (timeMs, source) => this.broadcastCrosshair(timeMs, source),
                    saveWorkspace: () => this.saveWorkspace(),
                    triggerAutoSave: () => this.triggerAutoSave(),
                    confirmAction: (title, message) => this.confirmAction(title, message)
                });
                this.syncModalInputs = ctrl.syncModalInputs;
                return ctrl;
            });
        }
        return this.settingsModalPromise;
    }

    public static loadAiExportModal() {
        if (!this.aiExportModalPromise) {
            this.aiExportModalPromise = import('./ui/AiExportModalController').then((m) =>
                m.initAiExportModal({
                    getActiveChart: () => this.activeChart,
                    getCharts: () => this.charts,
                    runAllVerificationSuites: () => runAllChronosV5VerificationSuites()
                })
            );
        }
        return this.aiExportModalPromise;
    }

    public static loadSymbolSearchModal() {
        if (!this.symbolSearchModalPromise) {
            this.symbolSearchModalPromise = import('./ui/SymbolSearchModalController').then((m) =>
                m.initSymbolSearchModal({
                    getActiveChart: () => this.activeChart,
                    syncTopBar: () => this.syncTopBar(),
                    triggerAutoSave: () => this.triggerAutoSave()
                })
            );
        }
        return this.symbolSearchModalPromise;
    }

    public static loadIndicatorsModal() {
        if (!this.indicatorsModalPromise) {
            this.indicatorsModalPromise = import('./ui/IndicatorsModalController').then((m) =>
                m.initIndicatorsModal({
                    getActiveChart: () => this.activeChart,
                    triggerAutoSave: () => this.triggerAutoSave()
                })
            );
        }
        return this.indicatorsModalPromise;
    }

    public static loadTextAndTimeframeModals() {
        if (!this.textAndTfModalsPromise) {
            this.textAndTfModalsPromise = import('./ui/TextAndTimeframeModals').then((m) =>
                m.initTextAndTimeframeModals({
                    getActiveChart: () => this.getActiveChart(),
                    syncTopBar: () => this.syncTopBar(),
                    triggerAutoSave: () => this.triggerAutoSave(),
                    onEditingTextChange: (td) => { this.currentEditingText = td; }
                })
            );
        }
        return this.textAndTfModalsPromise;
    }

    public static openTextEditor(textDrawing: any) {
        this.currentEditingText = textDrawing;
        void this.loadTextAndTimeframeModals().then((ctrl) => ctrl.openTextEditor(textDrawing));
    }

    public static updateToolbarDock() {
        const globalDt = document.getElementById('drawing-toolbar');
        if (this.toolbarDockMode === 'top') {
            if (globalDt) globalDt.style.display = 'none'; // Hide global floating toolbar
            this.charts.forEach(c => {
                if (c.paneDrawingToolbar) c.paneDrawingToolbar.style.display = 'flex'; // Show per-pane toolbars
            });
        } else {
            if (globalDt) {
                globalDt.style.display = 'flex'; // Show global floating toolbar
                this.autoCenterToolbar();
            }
            this.charts.forEach(c => {
                if (c.paneDrawingToolbar) c.paneDrawingToolbar.style.display = 'none'; // Hide per-pane toolbars
            });
        }
    }

    public static updateToolbarVisibility() {
        const globalDt = document.getElementById('drawing-toolbar');
        const targetOpacity = this.toolbarVisibility === 'always' ? '1' : '0.15';
        if (globalDt) {
            globalDt.style.opacity = targetOpacity;
        }
        this.charts.forEach(c => {
            if (c.paneDrawingToolbar) {
                c.paneDrawingToolbar.style.opacity = targetOpacity;
            }
        });
    }

    public static autoCenterToolbar(force = false) {
        const dt = document.getElementById('drawing-toolbar');
        if (!dt) return;
        if (this.toolbarDockMode === 'top') return;

        if (!force && this.toolbarCustomPos) {
            // Restore saved user position, bounded by current window
            const maxLeft = Math.max(0, window.innerWidth - (dt.offsetWidth || 40));
            const maxTop = Math.max(38, window.innerHeight - (dt.offsetHeight || 380));
            const left = Math.max(0, Math.min(maxLeft, this.toolbarCustomPos.left));
            const top = Math.max(38, Math.min(maxTop, this.toolbarCustomPos.top));
            dt.style.left = `${left}px`;
            dt.style.top = `${top}px`;
            dt.style.transform = 'none';
            return;
        }

        // Auto-center vertically on the vertical line (left edge)
        const topBarHeight = 38;
        const availableHeight = window.innerHeight - topBarHeight;
        const toolbarHeight = dt.offsetHeight || 380;
        const centeredTop = Math.max(topBarHeight + 8, Math.round(topBarHeight + (availableHeight - toolbarHeight) / 2));
        const leftPos = (this.toolbarCustomPos && !force) ? this.toolbarCustomPos.left : 16;

        dt.style.left = `${leftPos}px`;
        dt.style.top = `${centeredTop}px`;
        dt.style.transform = 'none';
    }

    public static saveWorkspace() {
        if (this.charts.length === 0) return;
        const state: SavedWorkspaceState = {
            version: 1,
            layout: this.currentLayout,
            activePaneIndex: this.activeChart ? this.charts.indexOf(this.activeChart) : 0,
            targetFPS: this.targetFPS,
            toolbarDockMode: this.toolbarDockMode,
            toolbarVisibility: this.toolbarVisibility,
            toolbarCustomPos: this.toolbarCustomPos,
            topBarDisplayMode: this.topBarDisplayMode,
            isAutoHideNav: this.isAutoHideNav,
            isCrosshairSyncEnabled: this.isCrosshairSyncEnabled,
            showPaintFpsHud: this.showPaintFpsHud,
            logPaintFps: this.logPaintFps,
            dataLimits: this.dataLimits,
            sessionConfig: this.sessionConfig,
            clockConfig: this.clockConfig,
            separatorConfig: this.separatorConfig,
            favoriteSymbols: favoritesManager.getFavorites(),
            onlySaveFavorites: favoritesManager.onlySaveFavorites,
            panes: this.charts.map(c => c.serialize())
        };
        try {
            localStorage.setItem('ecochart_workspace_v1', JSON.stringify(state));
        } catch (err) {
            console.warn('Failed to save workspace', err);
        }
    }

    public static triggerAutoSave() {
        if (this.saveTimeout) clearTimeout(this.saveTimeout);
        this.saveTimeout = setTimeout(() => this.saveWorkspace(), 500);
    }

    public static openIndicatorSettings(chart: EcoChart, indicator: any) {
        this.setActiveChart(chart);
        void this.loadIndicatorsModal().then((ctrl) => ctrl.openSettingsModal(indicator));
    }

    public static broadcastCrosshair(timeMs: number | null, source: EcoChart) {
        if (!this.isCrosshairSyncEnabled) return;
        for (const chart of this.charts) {
            if (chart !== source) {
                chart.renderer.syncHoverTimeMs = timeMs;
                chart.isCrosshairDirty = true;
            }
        }
    }

    public static init() {
        (window as any).WorkspaceManager = WorkspaceManager;
        this.setupGlobalControls();
        AlertUI.init();

        // Auto-run on boot disabled: Tests and historical audit reports are executed on demand.

        window.addEventListener('ecochart-alerts-updated', () => {
            this.charts.forEach(c => {
                c.renderer.forceNextRender = true;
                c.isDirty = true;
                c.priceAxisRenderer.render();
            });
        });

        window.addEventListener('ecochart-switch-symbol', (e: any) => {
            const sym = e.detail;
            if (sym && this.activeChart) {
                this.activeChart.switchSymbol(sym);
                this.syncTopBar();
            }
        });

        try {
            const raw = localStorage.getItem('ecochart_workspace_v1');
            if (raw) {
                const state = JSON.parse(raw) as SavedWorkspaceState;
                if (state.version === 1) {
                    // Restore global workspace preferences
                    if (state.targetFPS) this.targetFPS = state.targetFPS;
                    if (state.toolbarDockMode) this.toolbarDockMode = state.toolbarDockMode;
                    if (state.toolbarVisibility) this.toolbarVisibility = state.toolbarVisibility;
                    if (state.toolbarCustomPos !== undefined) this.toolbarCustomPos = state.toolbarCustomPos;
                    if (state.topBarDisplayMode) this.topBarDisplayMode = state.topBarDisplayMode;
                    if (state.isAutoHideNav !== undefined) this.isAutoHideNav = state.isAutoHideNav;
                    if (state.isCrosshairSyncEnabled !== undefined) this.isCrosshairSyncEnabled = state.isCrosshairSyncEnabled;
                    if (state.showPaintFpsHud !== undefined) this.showPaintFpsHud = state.showPaintFpsHud;
                    if (state.logPaintFps !== undefined) this.logPaintFps = state.logPaintFps;
                    if (state.sessionConfig) {
                        this.sessionConfig = {
                            ...this.sessionConfig,
                            ...state.sessionConfig,
                            sessionA: { ...this.sessionConfig.sessionA, ...(state.sessionConfig.sessionA || {}) },
                            sessionB: { ...this.sessionConfig.sessionB, ...(state.sessionConfig.sessionB || {}) },
                            sessionC: { ...this.sessionConfig.sessionC, ...(state.sessionConfig.sessionC || {}) },
                            sessionD: { ...this.sessionConfig.sessionD, ...(state.sessionConfig.sessionD || {}) }
                        };
                    }
                    this.ensureSessionConfig();
                    if (state.clockConfig) this.clockConfig = { ...this.clockConfig, ...state.clockConfig };
                    if (state.separatorConfig) this.separatorConfig = { ...this.separatorConfig, ...state.separatorConfig };

                    // Restore favorites from saved workspace
                    if (Array.isArray(state.favoriteSymbols)) {
                        favoritesManager.setFavorites(state.favoriteSymbols);
                    }
                    if (state.onlySaveFavorites !== undefined) {
                        favoritesManager.setOnlySaveFavorites(state.onlySaveFavorites);
                    }

                    this.updateToolbarDock();
                    this.updateToolbarVisibility();
                    this.autoCenterToolbar();

                    this.setLayout(state.layout, state.panes);
                    if (state.activePaneIndex >= 0 && state.activePaneIndex < this.charts.length) {
                        this.setActiveChart(this.charts[state.activePaneIndex]);
                    }
                    this.syncModalInputs();
                    return;
                }
            }
        } catch (err) {
            console.warn('Failed to load workspace', err);
        }

        // Multi-Pane Safe Storage Cleanup on startup
        if (favoritesManager.onlySaveFavorites) {
            DataWorkerClient.pruneNonFavorites(
                favoritesManager.getFavorites(),
                this.charts.map(c => c.currentSymbol)
            );
        }

        this.setLayout('1'); // Fallback if no save exists
        this.autoCenterToolbar();
    }

    public static getActiveChart(): EcoChart | null {
        return this.activeChart;
    }

    public static setActiveChart(chart: EcoChart) {
        if (this.activeChart === chart) return;
        this.activeChart = chart;

        document.querySelectorAll('.chart-pane').forEach((p) => p.classList.remove('active-pane'));
        chart.container.classList.add('active-pane');
        this.syncTopBar();
    }

    public static syncTopBar() {
        const chart = this.activeChart;
        if (!chart) return;

        const accent = themeManager.getResolvedAccentColor();

        // 0. Sync Top Bar Quick-Star Button
        const btnQuickStar = document.getElementById('btn-quick-star');
        if (btnQuickStar) {
            const isFav = favoritesManager.isFavorite(chart.currentSymbol);
            btnQuickStar.textContent = isFav ? '★' : '☆';
            btnQuickStar.style.color = isFav ? '#FFB703' : '#787B86';
        }

        // 1. Symbol Button Label & Browser Title (Telemetry)
        const symLabel = document.getElementById('btn-symbol')?.querySelector('span');
        if (symLabel) {
            if (this.topBarDisplayMode === 'change') {
                const sign = chart.currentChangePct >= 0 ? '+' : '';
                const color = chart.currentChangePct >= 0 ? 'var(--chart-bull, #26A69A)' : 'var(--chart-bear, #EF5350)';
                symLabel.innerHTML = `${chart.currentSymbol} <span style="color: ${color}; margin-left: 6px; font-size: 11px;">${sign}${chart.currentChangePct.toFixed(2)}%</span>`;
                document.title = `${chart.currentSymbol} ${sign}${chart.currentChangePct.toFixed(2)}% | EcoChart`;
            } else {
                symLabel.textContent = chart.currentSymbol;
                document.title = `EcoChart - ${chart.currentSymbol}`;
            }
        }

        // 2. Timeframe Active Button (Syncs both Desktop Pills and Mobile Dropdown Items)
        document.querySelectorAll('.tf-btn').forEach((b) => {
            const btn = b as HTMLElement;
            const isMatch = btn.dataset.tf === chart.currentInterval;
            btn.style.background = isMatch ? 'var(--chart-grid, #2A2E39)' : 'transparent';
            btn.style.color = isMatch ? accent : '#787B86';
        });

        // 2b. Sync Mobile Timeframe Dropdown Label
        const mobileTfLabel = document.getElementById('mobile-tf-label');
        if (mobileTfLabel) {
            mobileTfLabel.textContent = chart.currentInterval;
        }

        // 3. Chart Mode Active Button (Syncs both Desktop and Mobile Dropdown Items)
        document.querySelectorAll('.mode-btn').forEach((b) => {
            const btn = b as HTMLElement;
            const isMatch = btn.dataset.mode === chart.renderer.chartMode;
            btn.style.background = isMatch ? 'var(--chart-grid, #2A2E39)' : 'transparent';
            btn.style.color = isMatch ? accent : '#787B86';
        });

        // 3b. Sync Mobile Mode Dropdown Label
        const mobileModeLabel = document.getElementById('mobile-mode-label');
        if (mobileModeLabel) {
            const modeIcons: Record<string, string> = {
                candles: '🕯️',
                bars: '📊',
                line: '📈',
                area: '🏔️',
                heikinAshi: 'HA'
            };
            mobileModeLabel.textContent = modeIcons[chart.renderer.chartMode] || '🕯️';
        }

        // 4. Auto-Fit Button
        if (chart.autoBtn) {
            chart.autoBtn.style.color = chart.renderer.isAutoScale ? accent : 'var(--chart-text, #787B86)';
        }
    }

    public static setLayout(layout: string, savedPanes?: SavedPaneState[]) {
        this.currentLayout = layout;
        const grid = document.getElementById('charts-grid');
        if (!grid) return;

        this.charts.forEach((c) => c.destroy());
        this.charts = [];
        grid.innerHTML = '';
        grid.className = `layout-${layout}`;

        const defaultConfigs = [
            { symbol: 'BTCUSDT', tf: '1m' },
            { symbol: 'ETHUSDT', tf: '5m' },
            { symbol: 'SOLUSDT', tf: '15m' },
            { symbol: 'BNBUSDT', tf: '1h' },
        ];

        let count = 1;
        if (layout === '2v' || layout === '2h') count = 2;
        if (layout === '3l' || layout === '3r') count = 3;
        if (layout === '4' || layout === '4v' || layout === '4h') count = 4;

        for (let i = 0; i < count; i++) {
            const pane = document.createElement('div');
            pane.className = 'chart-pane';
            pane.id = `chart-pane-${i}`;
            grid.appendChild(pane);

            const chart = new EcoChart(pane);

            if (savedPanes && savedPanes[i]) {
                chart.isPendingRestore = true;
                chart.deserialize(savedPanes[i]);
            } else {
                const cfg = defaultConfigs[i] || defaultConfigs[0];
                chart.startLiveBinance(cfg.symbol, cfg.tf);
            }

            this.charts.push(chart);
            if (i === 0) this.setActiveChart(chart);
        }

        this.syncSessions();
        this.syncClock();
        this.syncSeparators();
        this.triggerAutoSave();
    }

    private static setupGlobalControls() {
        const dt = document.getElementById('drawing-toolbar');
        const dtHandle = document.getElementById('dt-drag-handle');

        if (dt && dtHandle) {
            // Prevent canvas from stealing touch events from the toolbar on mobile
            dt.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: false });
            dt.addEventListener('pointerdown', (e) => e.stopPropagation());

            let isDragging = false;
            let startX = 0, startY = 0;
            let initialLeft = 0, initialTop = 0;
            let lastGripTapTime = 0;

            // 1. Draggable Engine (Smooth Dragging on Touch and Desktop)
            dtHandle.addEventListener('pointerdown', (e) => {
                if (WorkspaceManager.toolbarDockMode === 'top') return;

                startX = e.clientX;
                startY = e.clientY;
                initialLeft = dt.offsetLeft;
                initialTop = dt.offsetTop;
                isDragging = true;
                try { dtHandle.setPointerCapture(e.pointerId); } catch { }
                dtHandle.style.cursor = 'grabbing';
                dt.style.opacity = '1';
                if (navigator.vibrate) navigator.vibrate(25);
            });

            dtHandle.addEventListener('pointermove', (e) => {
                if (!isDragging) return;

                try { e.preventDefault(); } catch { } // Force touch devices to ignore native scroll gestures

                const dx = e.clientX - startX;
                const dy = e.clientY - startY;

                // Keep within screen bounds
                const newLeft = Math.max(0, Math.min(window.innerWidth - dt.offsetWidth, initialLeft + dx));
                const newTop = Math.max(38, Math.min(window.innerHeight - dt.offsetHeight, initialTop + dy)); // 38px avoids top bar

                dt.style.left = `${newLeft}px`;
                dt.style.top = `${newTop}px`;
                dt.style.transform = 'none';
            });

            const stopDrag = (e: PointerEvent) => {
                if (isDragging) {
                    isDragging = false;
                    try { dtHandle.releasePointerCapture(e.pointerId); } catch { }
                    dtHandle.style.cursor = 'grab';
                    dt.style.opacity = WorkspaceManager.toolbarVisibility === 'always' ? '1' : '1';

                    const movedDist = Math.hypot(dt.offsetLeft - initialLeft, dt.offsetTop - initialTop);
                    if (movedDist > 4) {
                        // User moved the toolbar: record and save their custom position
                        WorkspaceManager.toolbarCustomPos = {
                            left: dt.offsetLeft,
                            top: dt.offsetTop
                        };
                        WorkspaceManager.triggerAutoSave();
                    } else {
                        // Grip handle was tapped without dragging: detect double-tap to auto-center vertically
                        const now = Date.now();
                        if (now - lastGripTapTime < 350) {
                            WorkspaceManager.toolbarCustomPos = null;
                            WorkspaceManager.autoCenterToolbar(true);
                            WorkspaceManager.triggerAutoSave();
                            if (navigator.vibrate) navigator.vibrate(40);
                        }
                        lastGripTapTime = now;
                    }
                }
            };

            dtHandle.addEventListener('pointerup', stopDrag);
            dtHandle.addEventListener('pointercancel', stopDrag);

            // Double click explicitly on desktop
            dtHandle.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                WorkspaceManager.toolbarCustomPos = null;
                WorkspaceManager.autoCenterToolbar(true);
                WorkspaceManager.triggerAutoSave();
            });

            // 2. Proximity Fading (Global)
            document.addEventListener('pointermove', (e) => {
                if (WorkspaceManager.toolbarVisibility === 'always') {
                    dt.style.opacity = '1';
                    return;
                }
                const rect = dt.getBoundingClientRect();
                // Calculate distance from mouse to the bounding box of the toolbar
                const dist = Math.max(
                    0,
                    rect.left - e.clientX,
                    e.clientX - rect.right,
                    rect.top - e.clientY,
                    e.clientY - rect.bottom
                );

                // If mouse is within 60px of the toolbar, fully visible
                if (dist < 60) {
                    dt.style.opacity = '1';
                } else {
                    dt.style.opacity = '0.15';
                }
            });

            document.addEventListener('mouseleave', () => {
                if (WorkspaceManager.toolbarVisibility !== 'always') {
                    dt.style.opacity = '0.15';
                }
            });

            // 3. Tool Click Dispatcher & Menus
            const btnLinesMain = document.getElementById('tool-lines-main');
            const linesMenu = document.getElementById('lines-menu');
            const btnHide = document.getElementById('tool-hide');
            const hideMenu = document.getElementById('hide-menu');
            const btnTrash = document.getElementById('tool-trash');
            const trashMenu = document.getElementById('trash-menu');

            // Helper to close all floating menus on the toolbar
            const closeAllDTMenus = () => {
                if (linesMenu) linesMenu.style.display = 'none';
                if (hideMenu) hideMenu.style.display = 'none';
                if (trashMenu) trashMenu.style.display = 'none';
            };

            // Main Lines Button - Opens dropdown
            btnLinesMain?.addEventListener('click', (e) => {
                e.stopPropagation();
                const isOp = linesMenu?.style.display === 'flex';
                closeAllDTMenus();
                if (linesMenu) linesMenu.style.display = isOp ? 'none' : 'flex';
            });

            // Handle Sub-Tools (Trendline, V-Line, H-Ray) inside the dropdown
            document.querySelectorAll('.sub-tool-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const tool = (btn as HTMLElement).dataset.tool;
                    const icon = (btn as HTMLElement).dataset.icon;
                    if (this.activeChart && tool) {
                        this.activeChart.startDrawingTool(tool as any);

                        // Update Main Icon & Active State
                        if (btnLinesMain && icon) btnLinesMain.innerHTML = icon;
                        document.querySelectorAll('.dt-btn').forEach(b => b.classList.remove('active'));
                        btnLinesMain?.classList.add('active');
                    }
                    closeAllDTMenus();
                });
            });

            // Handle Top-Level Tools (Cursor, Rect, Fib, PRange)
            const topLevelTools = ['tool-cursor', 'tool-rect', 'tool-fib', 'tool-prange'];
            topLevelTools.forEach(id => {
                const el = document.getElementById(id);
                el?.addEventListener('click', (e) => {
                    e.stopPropagation();
                    closeAllDTMenus();
                    const tool = el.dataset.tool;
                    if (this.activeChart) {
                        if (tool === 'cursor') this.activeChart.cancelDrawingTool();
                        else this.activeChart.startDrawingTool(tool as any);
                    }
                    document.querySelectorAll('.dt-btn').forEach(b => b.classList.remove('active'));
                    el.classList.add('active');
                });
            });

            // Dynamic Hide Menu
            btnHide?.addEventListener('click', (e) => {
                e.stopPropagation();
                const isOp = hideMenu?.style.display === 'flex';
                closeAllDTMenus();
                if (hideMenu && !isOp && this.activeChart) {
                    hideMenu.style.display = 'flex';

                    // Update Text Dynamically based on state
                    const drawBtn = hideMenu.querySelector('[data-action="drawings"]');
                    const indBtn = hideMenu.querySelector('[data-action="indicators"]');

                    const drwVisible = this.activeChart.drawingManager.isVisible;
                    const anyIndVisible = this.activeChart.indicatorManager.activeIndicators.some(i => i.visible);

                    if (drawBtn) drawBtn.textContent = drwVisible ? "Hide Drawings" : "Show Drawings";
                    if (indBtn) indBtn.textContent = anyIndVisible ? "Hide Indicators" : "Show Indicators";
                }
            });

            // Trash Menu
            btnTrash?.addEventListener('click', (e) => {
                e.stopPropagation();
                const isOp = trashMenu?.style.display === 'flex';
                closeAllDTMenus();
                if (trashMenu && !isOp) trashMenu.style.display = 'flex';
            });

            // Close menus when clicking outside
            document.addEventListener('click', closeAllDTMenus);

            // Magnet Toggle Sync
            const btnMagnet = document.getElementById('tool-magnet');
            btnMagnet?.addEventListener('click', (e) => {
                e.stopPropagation();
                closeAllDTMenus();
                if (this.activeChart) {
                    const manager = this.activeChart.drawingManager;
                    manager.isMagnetEnabled = !manager.isMagnetEnabled;

                    // Sync state across all active panes
                    this.charts.forEach(chart => {
                        chart.drawingManager.isMagnetEnabled = manager.isMagnetEnabled;
                        chart.renderer.isMagnetEnabled = manager.isMagnetEnabled;
                    });

                    btnMagnet.classList.toggle('active', manager.isMagnetEnabled);
                }
            });

            document.querySelectorAll('.hide-opt-btn').forEach(btn => {
                btn.addEventListener('click', () => {
                    const action = (btn as HTMLElement).dataset.action;
                    if (this.activeChart) {
                        const cm = this.activeChart;
                        if (action === 'drawings' || action === 'all') {
                            cm.drawingManager.isVisible = !cm.drawingManager.isVisible;
                        }
                        if (action === 'indicators' || action === 'all') {
                            const anyVisible = cm.indicatorManager.activeIndicators.some(i => i.visible);
                            cm.indicatorManager.activeIndicators.forEach(i => i.visible = !anyVisible);
                            cm.updateLegend();
                            cm.updateControlsLayout();
                        }
                        cm.isDirty = true;
                        if (hideMenu) hideMenu.style.display = 'none';
                    }
                });
            });

            document.querySelectorAll('.trash-opt-btn').forEach(btn => {
                btn.addEventListener('click', async () => { // <-- MAKE ASYNC
                    const action = (btn as HTMLElement).dataset.action;
                    if (this.activeChart) {
                        const cm = this.activeChart;
                        if (action === 'drawings' || action === 'all') {
                            if (await WorkspaceManager.confirmAction('Remove Drawings', 'Delete all drawings from the active chart?')) {
                                cm.drawingManager.drawings = [];
                                cm.drawingManager.currentDrawing = null;
                            }
                        }
                        if (action === 'indicators' || action === 'all') {
                            if (await WorkspaceManager.confirmAction('Remove Indicators', 'Delete all indicators from the active chart?')) {
                                cm.indicatorManager.activeIndicators.forEach(i => cm.renderer.removeIndicatorMesh(i.id));
                                cm.indicatorManager.clearAll();
                                cm.updateLegend();
                                cm.updateControlsLayout();
                            }
                        }
                        cm.isDirty = true;
                        WorkspaceManager.triggerAutoSave();
                        if (trashMenu) trashMenu.style.display = 'none';
                    }
                });
            });
        }

        // Layout Menu Toggle
        const btnLayout = document.getElementById('btn-layout');
        const layoutMenu = document.getElementById('layout-menu');

        btnLayout?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (layoutMenu) {
                const isOpen = layoutMenu.style.display === 'flex';
                layoutMenu.style.display = isOpen ? 'none' : 'flex';
                if (mobileTfMenu) mobileTfMenu.style.display = 'none';
                if (mobileModeMenu) mobileModeMenu.style.display = 'none';
            }
        });

        layoutMenu?.addEventListener('click', (e) => {
            e.stopPropagation();
        });

        document.addEventListener('click', () => {
            if (layoutMenu) layoutMenu.style.display = 'none';
            if (mobileTfMenu) mobileTfMenu.style.display = 'none';
            if (mobileModeMenu) mobileModeMenu.style.display = 'none';
        });

        document.querySelectorAll('.layout-opt-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const lay = (btn as HTMLElement).dataset.layout || '1';
                this.setLayout(lay);
                if (layoutMenu) layoutMenu.style.display = 'none';
            });
        });

        // Timeframe Buttons
        document.querySelectorAll('.tf-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const tf = (btn as HTMLElement).dataset.tf;
                if (tf && this.activeChart && tf !== this.activeChart.currentInterval) {
                    this.activeChart.switchTimeframe(tf);
                    this.syncTopBar();
                }
            });
        });

        // Mode Buttons
        document.querySelectorAll('.mode-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const mode = (btn as HTMLElement).dataset.mode as any;
                if (mode && this.activeChart) {
                    this.activeChart.renderer.chartMode = mode;
                    this.activeChart.isDirty = true;
                    this.syncTopBar();
                    this.triggerAutoSave();
                }
            });
        });

        // Mobile Timeframe Dropdown
        const btnMobileTf = document.getElementById('btn-mobile-tf');
        const mobileTfMenu = document.getElementById('mobile-tf-menu');
        const btnMobileMode = document.getElementById('btn-mobile-mode');
        const mobileModeMenu = document.getElementById('mobile-mode-menu');

        btnMobileTf?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (mobileTfMenu) {
                const isOpen = mobileTfMenu.style.display === 'flex';
                mobileTfMenu.style.display = isOpen ? 'none' : 'flex';
                if (mobileModeMenu) mobileModeMenu.style.display = 'none';
                if (layoutMenu) layoutMenu.style.display = 'none';
            }
        });

        // Mobile Mode Dropdown
        btnMobileMode?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (mobileModeMenu) {
                const isOpen = mobileModeMenu.style.display === 'flex';
                mobileModeMenu.style.display = isOpen ? 'none' : 'flex';
                if (mobileTfMenu) mobileTfMenu.style.display = 'none';
                if (layoutMenu) layoutMenu.style.display = 'none';
            }
        });

        // Close dropdowns when clicking outside (already handled above, but extend here)

        // Close menus when an item is clicked
        mobileTfMenu?.querySelectorAll('.tf-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (mobileTfMenu) mobileTfMenu.style.display = 'none';
            });
        });

        mobileModeMenu?.querySelectorAll('.mode-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (mobileModeMenu) mobileModeMenu.style.display = 'none';
            });
        });


        // --- Lazy-Loaded Modal Controllers ---
        document.getElementById('btn-settings')?.addEventListener('click', () => {
            void WorkspaceManager.loadSettingsModal().then((ctrl) => ctrl.openSettings());
        });
        document.getElementById('btn-workspace-modal')?.addEventListener('click', () => {
            void WorkspaceManager.loadSettingsModal().then((ctrl) => ctrl.openSettings('workspace'));
        });

        document.getElementById('btn-open-ai-export-modal')?.addEventListener('click', () => {
            void WorkspaceManager.loadAiExportModal().then((ctrl) => ctrl.openModal(false));
        });
        document.getElementById('btn-topbar-ai-export')?.addEventListener('click', () => {
            void WorkspaceManager.loadAiExportModal().then((ctrl) => ctrl.openModal(true));
        });
        document.getElementById('btn-ai-export-start')?.addEventListener('click', () => {
            void WorkspaceManager.loadAiExportModal().then((ctrl) => ctrl.triggerStartExport());
        });
        document.getElementById('btn-ai-export-audit')?.addEventListener('click', () => {
            void WorkspaceManager.loadAiExportModal().then((ctrl) => ctrl.triggerAudit());
        });

        document.getElementById('btn-symbol')?.addEventListener('click', () => {
            void WorkspaceManager.loadSymbolSearchModal().then((ctrl) => ctrl.openModal());
        });

        document.getElementById('btn-indicators')?.addEventListener('click', () => {
            void WorkspaceManager.loadIndicatorsModal().then((ctrl) => ctrl.openListModal());
        });

        document.getElementById('btn-custom-tf')?.addEventListener('click', () => {
            void WorkspaceManager.loadTextAndTimeframeModals().then((ctrl) => ctrl.openCustomTfModal());
        });
        document.getElementById('btn-mobile-custom-tf')?.addEventListener('click', () => {
            if (mobileTfMenu) mobileTfMenu.style.display = 'none';
            void WorkspaceManager.loadTextAndTimeframeModals().then((ctrl) => ctrl.openCustomTfModal());
        });

        window.addEventListener('beforeunload', () => {
            WorkspaceManager.saveWorkspace();
        });

        window.addEventListener('resize', () => {
            WorkspaceManager.autoCenterToolbar(false);
        });

        // Global Toolbar 'tool-text' Click Listener
        document.getElementById('tool-text')?.addEventListener('click', (e) => {
            e.stopPropagation();
            if (WorkspaceManager.getActiveChart()) {
                WorkspaceManager.getActiveChart()!.drawingManager.startTool('text');
                document.querySelectorAll('.dt-btn').forEach(b => b.classList.remove('active'));
                (e.currentTarget as HTMLElement).classList.add('active');
            }
        });

        // Clean Mobile Sleep & Wakeup Detection (Single non-competing reconnect)
        let lastWakeupTrigger = 0;
        const triggerAggressiveWakeup = () => {
            const now = Date.now();
            if (now - lastWakeupTrigger < 2000) return; // Prevent duplicate rapid firings
            lastWakeupTrigger = now;

            WorkspaceManager.charts.forEach(c => c.handleWakeup());
        };

        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                triggerAggressiveWakeup();
            }
        });

        window.addEventListener('pageshow', triggerAggressiveWakeup);
        window.addEventListener('focus', triggerAggressiveWakeup);

        window.addEventListener('offline', () => {
            WorkspaceManager.charts.forEach(c => c.network.handleOffline());
        });

        window.addEventListener('online', triggerAggressiveWakeup);
        (window as any).runPhase1V6AcceptanceTests = async () => (await import('./test/phase1-v6-acceptance')).runPhase1V6AcceptanceTests();
        (window as any).runPhase2V4MTFAcceptanceTests = async () => (await import('./test/phase2-v4-mtf-acceptance')).runPhase2V4MTFAcceptanceTests();
        (window as any).runPhase3V4TeachersAcceptanceTests = async () => (await import('./test/phase3-v4-teachers-acceptance')).runPhase3V4TeachersAcceptanceTests();
        (window as any).runPhaseAV5DtfxAcceptanceTests = async () => (await import('./test/phaseA-v5-dtfx-acceptance')).runPhaseAV5DtfxAcceptanceTests();
        (window as any).runPhaseBV5PhlAcceptanceTests = async () => (await import('./test/phaseB-v5-phl-acceptance')).runPhaseBV5PhlAcceptanceTests();
        (window as any).runPhaseCV5ChartAcceptanceTests = async () => (await import('./test/phaseC-v5-chart-acceptance')).runPhaseCV5ChartAcceptanceTests();
        (window as any).runPhaseDV5Step3AAcceptanceTests = async () => (await import('./test/phaseD-v5-pipeline-censoring-acceptance')).runPhaseDV5Step3AAcceptanceTests();
        (window as any).runPhaseEV51StageAContractAcceptanceTests = async () => (await import('./test/phaseE-v51-stageA-contract-acceptance')).runPhaseEV51StageAContractAcceptanceTests();
        (window as any).runPhaseAV51MitigationAcceptanceTests = async () => (await import('./test/phaseA-v51-mitigation-acceptance')).runPhaseAV51MitigationAcceptanceTests();
        (window as any).runPhaseEV51ExportAcceptanceTests = async () => (await import('./test/phaseE-v51-export-acceptance')).runPhaseEV51ExportAcceptanceTests();
        (window as any).runPhaseFV51IntegrationAcceptanceTests = async () => (await import('./test/phaseF-v51-integration-acceptance')).runPhaseFV51IntegrationAcceptanceTests();
        (window as any).runPhaseGCatalogSplitExportAcceptanceTests = async () => (await import('./test/phaseG-catalog-split-export-acceptance')).runPhaseGCatalogSplitExportAcceptanceTests();
        (window as any).runStrictCBCWaveAcceptanceTests = async () => (await import('./test/strict-cbc-wave-acceptance')).runStrictCBCWaveAcceptanceTests();
        (window as any).runAllChronosV5VerificationSuites = runAllChronosV5VerificationSuites;
        (window as any).runFastVerificationSuites = runFastVerificationSuites;
        (window as any).runChronosV52SystemAcceptanceTests = async () => (await import('./test/chronos-v52-system-acceptance')).runChronosV52SystemAcceptanceTests();
        (window as any).runTeacherContractVerificationTests = async () => (await import('./test/teacher-contract-verifier')).runTeacherContractVerificationTests();
        (window as any).exportV51SplitToFolderOrOpfs = async (params: any) => (await import('./data/V51SplitBrowserExporter')).exportV51SplitToFolderOrOpfs(params);
    }
}