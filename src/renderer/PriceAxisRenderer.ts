import type { ChartRenderer } from './ChartRenderer';
import { BinanceClient } from '../network/BinanceClient';
import { alertManager } from '../alerts/AlertManager';
import { TimeframeResampler } from '../data/TimeframeResampler';

export class PriceAxisRenderer {
    private canvas: HTMLCanvasElement;
    private ctx: CanvasRenderingContext2D;
    private renderer: ChartRenderer;

    // Cache state for partial badge updates (0% CPU idle)
    private lastBadgeY = -1;
    private lastBadgeH = 34;
    private lastLiveColor = 0;
    private lastClosePriceStr = '';
    private lastCountdownStr = '';
    private lastHtfCountdownStr = '';
    private lastIsHtfActive = false;
    private lastWidth = 60;

    constructor(canvas: HTMLCanvasElement, renderer: ChartRenderer) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d')!;
        this.renderer = renderer;
    }

    private hexToCSS(hex: number): string {
        return '#' + (hex & 0xFFFFFF).toString(16).padStart(6, '0');
    }

    public render() {
        if (!this.renderer.app || !this.renderer.app.renderer) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const rect = this.canvas.getBoundingClientRect();
        const w = rect.width;
        const h = rect.height;

        if (w === 0 || h === 0) return;

        if (this.canvas.width !== Math.floor(w * dpr) || this.canvas.height !== Math.floor(h * dpr)) {
            this.canvas.width = Math.floor(w * dpr);
            this.canvas.height = Math.floor(h * dpr);
        }

        this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        // 1. Background Fill
        this.ctx.fillStyle = this.hexToCSS(this.renderer.axisBgColor);
        this.ctx.fillRect(0, 0, w, h);

        // 2. Left Border Line
        this.ctx.strokeStyle = this.hexToCSS(this.renderer.gridColor);
        this.ctx.lineWidth = 1;
        this.ctx.beginPath();
        this.ctx.moveTo(0.5, 0);
        this.ctx.lineTo(0.5, h);
        this.ctx.stroke();

        const oscHeight = this.renderer.oscHeight;
        const mainChartHeight = h - oscHeight;

        // 3. Price Scale Ticks & Numbers
        const range = this.renderer.currentMaxPrice - this.renderer.currentMinPrice || 1;
        let step = range / 8;
        const mag = Math.pow(10, Math.floor(Math.log10(step)));
        const norm = step / mag;
        if (norm < 1.5) step = 1 * mag;
        else if (norm < 3.5) step = 2.5 * mag;
        else if (norm < 7.5) step = 5 * mag;
        else step = 10 * mag;

        const visibleMax = this.renderer.yToPrice(0);
        const visibleMin = this.renderer.yToPrice(mainChartHeight);
        const maxVisible = Math.max(visibleMin, visibleMax);
        const minVisible = Math.min(visibleMin, visibleMax);
        if (Number.isFinite(step) && step > 0 && Number.isFinite(minVisible) && Number.isFinite(maxVisible)) {
            const firstPrice = Math.ceil(minVisible / step) * step;
            if (Number.isFinite(firstPrice)) {
                this.ctx.font = '11px sans-serif';
                this.ctx.textAlign = 'center'; // Center text horizontally
                this.ctx.textBaseline = 'middle';
                this.ctx.fillStyle = this.hexToCSS(this.renderer.axisTextColor);
                this.ctx.strokeStyle = this.hexToCSS(this.renderer.gridColor);

                let tickCount = 0;
                for (let p = firstPrice; p <= maxVisible && tickCount < 100; p += step, tickCount++) {
                    const y = Math.round(this.renderer.priceToY(p)) + 0.5;
                    if (!Number.isFinite(y) || y < 0 || y > mainChartHeight) continue;

                    this.ctx.beginPath();
                    this.ctx.moveTo(0, y);
                    this.ctx.lineTo(4, y);
                    this.ctx.stroke();

                    this.ctx.fillText(p.toFixed(2), w / 2, y);
                }
            }
        }

        // 4. Oscillator Scale (Sub-panel ticks)
        if (oscHeight > 0) {
            this.ctx.beginPath();
            this.ctx.moveTo(0, mainChartHeight + 0.5);
            this.ctx.lineTo(w, mainChartHeight + 0.5);
            this.ctx.stroke();

            if (this.renderer.activeOscillatorScale?.steps) {
                const { min, max, steps } = this.renderer.activeOscillatorScale;
                const oscRange = max - min || 1;

                for (const st of steps) {
                    const normVal = (st - min) / oscRange;
                    const y = Math.round(h - (normVal * oscHeight)) + 0.5;

                    this.ctx.beginPath();
                    this.ctx.moveTo(0, y);
                    this.ctx.lineTo(4, y);
                    this.ctx.stroke();

                    const lbl = this.renderer.activeOscillatorScale.format
                        ? this.renderer.activeOscillatorScale.format(st)
                        : (st > 0 ? `+${st}` : `${st}`);
                    this.ctx.fillText(lbl, w / 2, y);
                }
            }
        }

        // 5. Live Price Pill (Centered)
        const len = this.renderer.dataStore.length;
        if (len > 0) {
            const lastBase = (len - 1) * 6;
            const lastOpen = this.renderer.dataStore.data[lastBase + 1];
            const lastClose = this.renderer.dataStore.data[lastBase + 4];
            const lastTime = this.renderer.dataStore.data[lastBase];
            const liveY = this.renderer.priceToY(lastClose);

            if (liveY >= 0 && liveY <= mainChartHeight) {
                const isBull = lastClose >= lastOpen;
                const liveColor = isBull ? this.renderer.bullColor : this.renderer.bearColor;
                const isHtfActive = Boolean(this.renderer.isHtfOverlayActive && this.renderer.htfEffectiveMs > 0);
                const badgeH = isHtfActive ? 46 : 34;
                const badgeY = Math.max(0, Math.min(mainChartHeight - badgeH, liveY - (badgeH / 2)));

                this.ctx.fillStyle = this.hexToCSS(liveColor);
                this.ctx.fillRect(0, badgeY, w, badgeH);

                this.ctx.fillStyle = '#ffffff';
                this.ctx.font = 'bold 11px sans-serif';
                this.ctx.textAlign = 'center';
                this.ctx.textBaseline = 'middle';
                this.ctx.fillText(lastClose.toFixed(2), w / 2, badgeY + (isHtfActive ? 10 : 11));

                const serverTime = BinanceClient.getServerTime();
                const intervalMs = this.renderer.parseIntervalMs(this.renderer.currentInterval);
                const remainingMs = Math.max(0, (lastTime + intervalMs) - serverTime);
                const totalSecs = Math.floor(remainingMs / 1000);
                const hours = Math.floor(totalSecs / 3600);
                const mins = Math.floor((totalSecs % 3600) / 60);
                const secs = totalSecs % 60;
                let countdownStr = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
                if (hours > 0) countdownStr = `${hours}:${countdownStr}`;

                let htfCountdownStr = '';
                if (isHtfActive) {
                    // Line 2: Chart candle close countdown
                    this.ctx.font = '10px sans-serif';
                    this.ctx.fillText(`${this.renderer.currentInterval} ${countdownStr}`, w / 2, badgeY + 22);

                    // Line 3: HTF candle close countdown
                    const htfMs = this.renderer.htfEffectiveMs;
                    const htfBucket = TimeframeResampler.getBucketStart(serverTime, htfMs);
                    const htfRemainingMs = Math.max(0, (htfBucket + htfMs) - serverTime);
                    const totalHtfSecs = Math.floor(htfRemainingMs / 1000);
                    const htfHours = Math.floor(totalHtfSecs / 3600);
                    const htfMins = Math.floor((totalHtfSecs % 3600) / 60);
                    const htfSecs = totalHtfSecs % 60;
                    htfCountdownStr = `${htfMins.toString().padStart(2, '0')}:${htfSecs.toString().padStart(2, '0')}`;
                    if (htfHours > 0) htfCountdownStr = `${htfHours}:${htfCountdownStr}`;

                    const htfLabel = this.renderer.htfOverlayTfLabel || 'HTF';
                    this.ctx.font = 'bold 9px sans-serif';
                    this.ctx.fillText(`${htfLabel} ${htfCountdownStr}`, w / 2, badgeY + 34);
                } else {
                    this.ctx.font = '10px sans-serif';
                    this.ctx.fillText(countdownStr, w / 2, badgeY + 24);
                }

                // Cache coordinates for partial 1-second updates
                this.lastBadgeY = badgeY;
                this.lastBadgeH = badgeH;
                this.lastLiveColor = liveColor;
                this.lastClosePriceStr = lastClose.toFixed(2);
                this.lastCountdownStr = countdownStr;
                this.lastHtfCountdownStr = htfCountdownStr;
                this.lastIsHtfActive = isHtfActive;
                this.lastWidth = w;
            } else {
                this.lastBadgeY = -1;
            }
        }

        // 6. Crosshair Price Pill (Centered)
        if (this.renderer.isCrosshairVisible && this.renderer.crosshairY >= 0 && this.renderer.crosshairY <= h) {
            const cy = this.renderer.crosshairY;
            let text = '';
            let pctText = '';
            let diffPct = 0;

            if (cy <= mainChartHeight) {
                const hoverPrice = this.renderer.yToPrice(cy);
                text = hoverPrice.toFixed(2);

                if (len > 0) {
                    const lastClose = this.renderer.dataStore.data[(len - 1) * 6 + 4];
                    if (lastClose > 0) {
                        diffPct = ((hoverPrice - lastClose) / lastClose) * 100;
                        const sign = diffPct > 0 ? '+' : '';
                        pctText = `${sign}${diffPct.toFixed(2)}%`;
                    }
                }
            } else if (this.renderer.activeOscillatorScale) {
                const localY = cy - mainChartHeight;
                const normVal = (oscHeight - localY) / oscHeight;
                const { min, max } = this.renderer.activeOscillatorScale;
                const val = min + normVal * (max - min);
                text = (val > 0 ? '+' : '') + val.toFixed(1);
            }

            if (text) {
                // Dynamic High-Contrast Colors based on Crosshair Color
                const pillBgHex = this.renderer.crosshairColor;
                const pillBgCSS = this.hexToCSS(pillBgHex);
                const r = (pillBgHex >> 16) & 0xff;
                const g = (pillBgHex >> 8) & 0xff;
                const b = pillBgHex & 0xff;
                const bgLuminance = (0.299 * r + 0.587 * g + 0.114 * b);
                const textColorCSS = bgLuminance > 140 ? '#000000' : '#ffffff';

                if (pctText) {
                    let rawPctColor = diffPct >= 0 ? this.renderer.bullColor : this.renderer.bearColor;
                    const pr = (rawPctColor >> 16) & 0xff;
                    const pg = (rawPctColor >> 8) & 0xff;
                    const pb = rawPctColor & 0xff;
                    const pctLuminance = (0.299 * pr + 0.587 * pg + 0.114 * pb);

                    // If the percentage color clashes with the pill background, force it to match text color
                    let pctColor = this.hexToCSS(rawPctColor);
                    if (Math.abs(bgLuminance - pctLuminance) < 60) {
                        pctColor = textColorCSS;
                    }

                    // Two-line pill for main chart: Price on top, % diff from live price below
                    const pillH = 34;
                    const pillY = Math.max(0, Math.min(mainChartHeight - pillH, cy - 17));

                    this.ctx.fillStyle = pillBgCSS;
                    this.ctx.fillRect(0, pillY, w, pillH);

                    this.ctx.fillStyle = textColorCSS;
                    this.ctx.font = 'bold 11px sans-serif';
                    this.ctx.fillText(text, w / 2, pillY + 11);

                    this.ctx.fillStyle = pctColor;
                    this.ctx.font = '10px sans-serif';
                    this.ctx.fillText(pctText, w / 2, pillY + 24);
                } else {
                    // Single-line pill for bottom oscillator panels (CCI, etc.)
                    const pillH = 18;
                    const pillY = Math.max(0, Math.min(h - pillH, cy - 9));

                    this.ctx.fillStyle = pillBgCSS;
                    this.ctx.fillRect(0, pillY, w, pillH);

                    this.ctx.fillStyle = textColorCSS;
                    this.ctx.font = '11px sans-serif';
                    this.ctx.fillText(text, w / 2, pillY + 10);
                }
            }
        }

        // 7. Active Price Alert Axis Badges
        const activeAlerts = alertManager.getActiveAlertsForSymbol(this.renderer.currentSymbol);
        for (const alert of activeAlerts) {
            const alertY = this.renderer.priceToY(alert.targetPrice);
            if (alertY >= 0 && alertY <= mainChartHeight) {
                const pillH = 16;
                const pillY = Math.max(0, Math.min(mainChartHeight - pillH, alertY - 8));
                const alertColor = alert.color || '#FF9800';

                this.ctx.fillStyle = alertColor;
                this.ctx.fillRect(0, pillY, w, pillH);

                this.ctx.fillStyle = '#000000';
                this.ctx.font = 'bold 10px sans-serif';
                this.ctx.textAlign = 'center';
                this.ctx.textBaseline = 'middle';
                this.ctx.fillText(`🔔 ${alert.targetPrice.toFixed(2)}`, w / 2, pillY + 8);
            }
        }
    }

    /**
     * Partial Update: Only redraws the live price pill (60x34px or 60x46px when HTF is active)
     * Skips full canvas clearing, background fills, and scale calculations.
     */
    public updateCountdownOnly() {
        // If the live price badge is off-screen or no data, do nothing!
        if (this.lastBadgeY < 0 || this.renderer.dataStore.length === 0) {
            return;
        }

        const isHtfActive = Boolean(this.renderer.isHtfOverlayActive && this.renderer.htfEffectiveMs > 0);
        // If active state switched between HTF and normal, trigger full render to resize badge geometry
        if (isHtfActive !== this.lastIsHtfActive) {
            this.render();
            return;
        }

        const len = this.renderer.dataStore.length;
        const lastBase = (len - 1) * 6;
        const lastTime = this.renderer.dataStore.data[lastBase];
        const serverTime = BinanceClient.getServerTime();
        const intervalMs = this.renderer.parseIntervalMs(this.renderer.currentInterval);
        const remainingMs = Math.max(0, (lastTime + intervalMs) - serverTime);
        const totalSecs = Math.floor(remainingMs / 1000);
        const hours = Math.floor(totalSecs / 3600);
        const mins = Math.floor((totalSecs % 3600) / 60);
        const secs = totalSecs % 60;
        let countdownStr = `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        if (hours > 0) countdownStr = `${hours}:${countdownStr}`;

        let htfCountdownStr = '';
        if (isHtfActive) {
            const htfMs = this.renderer.htfEffectiveMs;
            const htfBucket = TimeframeResampler.getBucketStart(serverTime, htfMs);
            const htfRemainingMs = Math.max(0, (htfBucket + htfMs) - serverTime);
            const totalHtfSecs = Math.floor(htfRemainingMs / 1000);
            const htfHours = Math.floor(totalHtfSecs / 3600);
            const htfMins = Math.floor((totalHtfSecs % 3600) / 60);
            const htfSecs = totalHtfSecs % 60;
            htfCountdownStr = `${htfMins.toString().padStart(2, '0')}:${htfSecs.toString().padStart(2, '0')}`;
            if (htfHours > 0) htfCountdownStr = `${htfHours}:${htfCountdownStr}`;
        }

        if (countdownStr === this.lastCountdownStr && (!isHtfActive || htfCountdownStr === this.lastHtfCountdownStr)) {
            return; // Zero work if second didn't change
        }

        const w = this.lastWidth;

        // Repaint only the live badge rectangle
        this.ctx.fillStyle = this.hexToCSS(this.lastLiveColor);
        this.ctx.fillRect(0, this.lastBadgeY, w, this.lastBadgeH);

        this.ctx.fillStyle = '#ffffff';
        this.ctx.textAlign = 'center';
        this.ctx.textBaseline = 'middle';
        this.ctx.font = 'bold 11px sans-serif';
        this.ctx.fillText(this.lastClosePriceStr, w / 2, this.lastBadgeY + (isHtfActive ? 10 : 11));

        if (isHtfActive) {
            this.ctx.font = '10px sans-serif';
            this.ctx.fillText(`${this.renderer.currentInterval} ${countdownStr}`, w / 2, this.lastBadgeY + 22);

            const htfLabel = this.renderer.htfOverlayTfLabel || 'HTF';
            this.ctx.font = 'bold 9px sans-serif';
            this.ctx.fillText(`${htfLabel} ${htfCountdownStr}`, w / 2, this.lastBadgeY + 34);
        } else {
            this.ctx.font = '10px sans-serif';
            this.ctx.fillText(countdownStr, w / 2, this.lastBadgeY + 24);
        }

        this.lastCountdownStr = countdownStr;
        this.lastHtfCountdownStr = htfCountdownStr;
    }
}