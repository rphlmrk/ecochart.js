import type { BaseIndicator } from './Indicator';
import type { DataStore } from '../data/DataStore';
import type { ChartRenderer } from '../renderer/ChartRenderer';
import { Graphics } from 'pixi.js';

export class IndicatorManager {
    public activeIndicators: BaseIndicator[] = [];

    public paneId?: string;
    public currentInterval?: string;

    public addIndicator(indicator: BaseIndicator) {
        (indicator as any).currentSymbol = this.currentSymbol;
        indicator.paneId = this.paneId;
        indicator.currentInterval = this.currentInterval;
        this.activeIndicators.push(indicator);
    }

    public removeIndicator(id: string, renderer?: ChartRenderer) {
        const ind = this.activeIndicators.find(i => i.id === id);
        if (ind && typeof (ind as any).destroy === 'function') {
            (ind as any).destroy(renderer);
        }
        this.activeIndicators = this.activeIndicators.filter(i => i.id !== id);
    }

    public clearAll(renderer?: ChartRenderer) {
        for (const ind of this.activeIndicators) {
            if (typeof (ind as any).destroy === 'function') {
                (ind as any).destroy(renderer);
            }
        }
        this.activeIndicators = [];
    }

    // Calculates total stacked height for all active, visible oscillators
    public getTotalOscillatorHeight(): number {
        const count = this.activeIndicators.filter(i => i.isOscillator && i.visible).length;
        return count * 80; // 80px per panel
    }

    public hasOscillators(): boolean {
        return this.getTotalOscillatorHeight() > 0;
    }

    public getActiveOscillator(): BaseIndicator | undefined {
        return this.activeIndicators.find(i => i.isOscillator && i.visible);
    }

    public resetAll() {
        for (const ind of this.activeIndicators) {
            if (typeof ind.reset === 'function') {
                ind.reset();
            }
        }
    }

    public currentSymbol = 'BTCUSDT';

    public update(dataStore: DataStore, isClosed: boolean = true) {
        const tf = this.currentInterval || dataStore.interval;
        for (const ind of this.activeIndicators) {
            (ind as any).currentSymbol = this.currentSymbol;
            ind.paneId = this.paneId;
            ind.currentInterval = tf;
            // ALWAYS calculate the math so it's ready if toggled visible
            ind.update(dataStore, isClosed);
        }
    }

    public render(
        renderer: ChartRenderer,
        mainGraphics: Graphics,
        oscGraphics: Graphics,
        sessionBoxGraphics?: Graphics,
        strictCbcGraphics?: Graphics
    ) {
        if (!(renderer as any).isRenderDirty) return; // 🛑 ECO-MODE: Skip rebuilding indicators if chart is idle

        const totalOscH = this.getTotalOscillatorHeight();
        const screenH = renderer.app.screen.height - renderer.timeAxisHeight;
        const mainChartHeight = screenH - totalOscH;
        const chartWidth = renderer.app.screen.width - renderer.priceAxisWidth;

        let currentOscY = mainChartHeight;

        const targetSessionG = sessionBoxGraphics || renderer.sessionBoxGraphics || mainGraphics;
        const targetPullbackG = strictCbcGraphics || renderer.strictCbcGraphics || mainGraphics;

        for (const ind of this.activeIndicators) {
            if (!ind.visible) {
                // Hide any pooled text containers (fixes stuck ZigZag numbers)
                if ((ind as any).labelContainer) {
                    (ind as any).labelContainer.visible = false;
                }
                continue;
            }

            if (ind.isOscillator) {
                const layout = {
                    mainChartHeight,
                    oscY: currentOscY,
                    oscHeight: 80,
                    chartWidth
                };
                ind.render(renderer, layout, oscGraphics);
                currentOscY += 80; // Stack downwards
            } else {
                const layout = {
                    mainChartHeight,
                    oscY: 0,
                    oscHeight: 0,
                    chartWidth
                };

                // Route to appropriate layer:
                // 1. Session box (Lowest content layer)
                // 2. Pullback zone (Strict CBC / Market Structure Pullback Zones - behind candles, above sessions)
                // 3. Foreground indicators (Above candlesticks)
                let targetG = mainGraphics;
                if ((ind as any).layerType === 'session' || ind.id === 'MARKET_SESSIONS') {
                    targetG = targetSessionG;
                } else if (
                    (ind as any).layerType === 'pullback_zone' ||
                    ind.id === 'STRICT_CBC_ZIGZAG'
                ) {
                    targetG = targetPullbackG;
                }

                ind.render(renderer, layout, targetG);
            }
        }
    }
}