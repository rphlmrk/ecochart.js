import type { PriceAlert, TriggerEvent, AlertCondition, AlertFrequency } from './types';
import { AlertToastManager } from './AlertToast';
import { CapacitorNotificationService } from './CapacitorNotificationService';
import { ForegroundServiceManager } from './ForegroundServiceManager';
import { AlarmOverlay } from './AlarmOverlay';

export class AlertManager {
    private static instance: AlertManager;
    private alerts: PriceAlert[] = [];
    private history: TriggerEvent[] = [];
    private lastPrices = new Map<string, number>();
    private triggeredChronosFlipIds = new Set<string>();
    private triggeredWaveSweepIds = new Set<string>();
    private subscribers = new Set<() => void>();

    private constructor() {
        this.load();
        this.requestNotificationPermission();
    }

    public static getInstance(): AlertManager {
        if (!AlertManager.instance) {
            AlertManager.instance = new AlertManager();
        }
        return AlertManager.instance;
    }

    private load(): void {
        if (typeof localStorage !== 'undefined') {
            try {
                const rawAlerts = localStorage.getItem('ecochart_alerts_v1');
                if (rawAlerts) {
                    this.alerts = JSON.parse(rawAlerts);
                }
                const rawHistory = localStorage.getItem('ecochart_alert_history_v1');
                if (rawHistory) {
                    this.history = JSON.parse(rawHistory);
                }
            } catch (e) {
                console.warn('[AlertManager] Failed to load alerts from storage:', e);
            }
        }

        // Seed default educational alerts if empty so the user immediately sees how it works!
        if (this.alerts.length === 0) {
            this.alerts = [
                {
                    id: 'alert_sample_btc_100k',
                    name: 'BTC $100,000 Milestone',
                    symbol: 'BTCUSDT',
                    source: 'price',
                    condition: 'cross_up',
                    targetPrice: 100000,
                    frequency: 'once',
                    cooldownMinutes: 5,
                    status: 'active',
                    createdAt: Date.now() - 3600000,
                    soundEnabled: true,
                    color: '#FF9800',
                    note: 'Key psychological resistance level'
                },
                {
                    id: 'alert_sample_eth_3k',
                    name: 'ETH $3,000 Support Level',
                    symbol: 'ETHUSDT',
                    source: 'price',
                    condition: 'cross_down',
                    targetPrice: 3000,
                    frequency: 'every_time',
                    cooldownMinutes: 15,
                    status: 'active',
                    createdAt: Date.now() - 1800000,
                    soundEnabled: true,
                    color: '#2962FF',
                    note: 'Major daily support bounce test'
                },
            ];
            this.save();
        }
    }

    private save(): void {
        if (typeof localStorage !== 'undefined') {
            try {
                localStorage.setItem('ecochart_alerts_v1', JSON.stringify(this.alerts));
                localStorage.setItem('ecochart_alert_history_v1', JSON.stringify(this.history.slice(0, 100)));
            } catch (e) {
                console.warn('[AlertManager] Failed to save alerts:', e);
            }
        }
        this.notifySubscribers();
    }

    public requestNotificationPermission(): void {
        if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
            try {
                Notification.requestPermission().catch(() => {});
            } catch {}
        }
    }

    public subscribe(callback: () => void): () => void {
        this.subscribers.add(callback);
        return () => this.subscribers.delete(callback);
    }

    private notifySubscribers(): void {
        for (const cb of this.subscribers) {
            try {
                cb();
            } catch (err) {
                console.error('[AlertManager] Subscriber error:', err);
            }
        }
        if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
            window.dispatchEvent(new CustomEvent('ecochart-alerts-updated'));
        }
    }

    public getAlerts(): PriceAlert[] {
        return [...this.alerts];
    }

    public getAlertsForSymbol(symbol: string): PriceAlert[] {
        const norm = symbol.toUpperCase();
        return this.alerts.filter(a => a.symbol.toUpperCase() === norm);
    }

    public getActiveAlertsForSymbol(symbol: string): PriceAlert[] {
        const norm = symbol.toUpperCase();
        return this.alerts.filter(a => a.symbol.toUpperCase() === norm && a.status === 'active');
    }

    public getHistory(): TriggerEvent[] {
        return [...this.history];
    }

    public getActiveCount(): number {
        return this.alerts.filter(a => a.status === 'active').length;
    }

    public addAlert(data: {
        name: string;
        symbol: string;
        source?: import('./types').AlertSourceType;
        condition: AlertCondition;
        targetPrice: number;
        indicatorConfig?: import('./types').IndicatorAlertConfig;
        frequency: AlertFrequency;
        cooldownMinutes?: number;
        soundEnabled?: boolean;
        color?: string;
        note?: string;
    }): PriceAlert {
        const source = data.source || (data.condition.startsWith('pullback_') ? 'indicator' : 'price');
        const newAlert: PriceAlert = {
            id: 'alert_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
            name: data.name || `${data.symbol} Alert`,
            symbol: data.symbol.toUpperCase(),
            source,
            condition: data.condition,
            targetPrice: data.targetPrice,
            indicatorConfig: data.indicatorConfig,
            frequency: data.frequency,
            cooldownMinutes: data.cooldownMinutes ?? 5,
            status: 'active',
            createdAt: Date.now(),
            soundEnabled: data.soundEnabled ?? true,
            color: data.color || (data.condition.startsWith('pullback_') ? (data.condition.includes('macro') ? '#EF5350' : '#2962FF') : '#FF9800'),
            note: data.note || ''
        };

        this.alerts.unshift(newAlert);
        this.save();
        return newAlert;
    }

    public updateAlert(id: string, updates: Partial<PriceAlert>): void {
        const idx = this.alerts.findIndex(a => a.id === id);
        if (idx !== -1) {
            this.alerts[idx] = { ...this.alerts[idx], ...updates };
            this.save();
        }
    }

    public deleteAlert(id: string): void {
        this.alerts = this.alerts.filter(a => a.id !== id);
        this.save();
    }

    public toggleAlertStatus(id: string): void {
        const alert = this.alerts.find(a => a.id === id);
        if (alert) {
            alert.status = alert.status === 'active' ? 'paused' : 'active';
            this.save();
        }
    }

    public rearmAlert(id: string): void {
        const alert = this.alerts.find(a => a.id === id);
        if (alert) {
            alert.status = 'active';
            alert.lastTriggeredAt = undefined;
            this.save();
        }
    }

    public clearTriggered(): void {
        this.alerts = this.alerts.filter(a => a.status !== 'triggered');
        this.save();
    }

    public clearHistory(): void {
        this.history = [];
        this.save();
    }

    /**
     * Core Real-Time Alert Evaluation Engine.
     * Evaluates incoming real-time price ticks from Binance WebSockets or rest feeds against active alerts.
     */
    public checkPrice(symbol: string, currentPrice: number, high?: number, low?: number): void {
        if (!currentPrice || isNaN(currentPrice) || currentPrice <= 0) return;

        const normSymbol = symbol.toUpperCase();
        const prevPrice = this.lastPrices.get(normSymbol);
        this.lastPrices.set(normSymbol, currentPrice);

        // If we don't have a previous price yet, record it and wait for next tick to detect crossing
        if (prevPrice === undefined) {
            return;
        }

        const now = Date.now();
        const activeAlerts = this.alerts.filter(a => a.symbol.toUpperCase() === normSymbol && a.status === 'active');

        // Sync Foreground Service status with live price & pullback box boundaries
        if (ForegroundServiceManager.isServiceActive()) {
            const pb = this.getPullbackStatus(normSymbol);
            const pbInfo = pb?.microBox ? `Micro: $${pb.microBox.bottom.toFixed(0)}-$${pb.microBox.top.toFixed(0)}` : '';
            ForegroundServiceManager.updateServiceStatus(
                normSymbol,
                `$${currentPrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${pbInfo ? '• ' + pbInfo : '• Monitoring breakouts'}`
            );
        }

        for (const alert of activeAlerts) {
            // Check cooldown for repeating alerts
            if (alert.frequency === 'every_time' && alert.lastTriggeredAt) {
                const cooldownMs = (alert.cooldownMinutes || 1) * 60 * 1000;
                if (now - alert.lastTriggeredAt < cooldownMs) {
                    continue; // In cooldown
                }
            }

            let triggered = false;
            const target = alert.targetPrice;
            const barHigh = high !== undefined ? high : Math.max(prevPrice, currentPrice);
            const barLow = low !== undefined ? low : Math.min(prevPrice, currentPrice);

            switch (alert.condition) {
                case 'cross':
                    // Crossed either upwards or downwards
                    if ((prevPrice <= target && currentPrice >= target) ||
                        (prevPrice >= target && currentPrice <= target) ||
                        (barLow <= target && barHigh >= target)) {
                        triggered = true;
                    }
                    break;

                case 'cross_up':
                    // Was below target, now crossed strictly above
                    if (prevPrice <= target && (currentPrice > target || barHigh > target)) {
                        triggered = true;
                    }
                    break;

                case 'cross_down':
                    // Was above target, now crossed strictly below
                    if (prevPrice >= target && (currentPrice < target || barLow < target)) {
                        triggered = true;
                    }
                    break;

                case 'greater':
                    if (currentPrice >= target) {
                        triggered = true;
                    }
                    break;

                case 'less':
                    if (currentPrice <= target) {
                        triggered = true;
                    }
                    break;
            }

            if (triggered) {
                this.triggerAlert(alert, currentPrice);
            }
        }
    }

    private triggerAlert(alert: PriceAlert, price: number): void {
        const now = Date.now();
        alert.lastTriggeredAt = now;

        if (alert.frequency === 'once') {
            alert.status = 'triggered';
        }

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: alert.id,
            symbol: alert.symbol,
            targetPrice: alert.targetPrice,
            triggeredPrice: price,
            timestamp: now,
            condition: alert.condition,
            name: alert.name,
            note: alert.note
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }

        this.save();

        // 1. Play continuous alarm sound & display persistent alarm modal until closed
        if (alert.soundEnabled) {
            AlarmOverlay.triggerAlarm(triggerEvent);
        } else {
            // Even if muted, show toast
            AlertToastManager.show(triggerEvent, (sym) => {
                window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
            });
        }

        // 3. Native Capacitor Android & Web Push Notification
        CapacitorNotificationService.send(
            `🔔 EcoChart Alert: ${alert.symbol}`,
            `${alert.name} triggered! Price is $${price.toLocaleString()} (Target: $${alert.targetPrice.toLocaleString()})`,
            { symbol: alert.symbol, alertId: alert.id }
        );

        ForegroundServiceManager.updateServiceStatus(
            alert.symbol,
            `ALERT: ${alert.name} at $${price.toLocaleString()}`
        );

        window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
    }

    /**
     * Phase 3 Indicator Alert: Triggered when price breaks out of Micro or Macro Pullback Zones
     */
    public triggerPullbackBreakout(
        symbol: string,
        boxType: 'micro' | 'macro',
        direction: 'up' | 'down',
        price: number,
        top: number,
        bottom: number,
        timeframe?: string,
        paneId?: string
    ): void {
        const normSymbol = symbol.toUpperCase();
        const scopeLabel = timeframe ? ` [${timeframe}]` : '';
        const now = Date.now();

        // Check if there are user-configured indicator alerts for this symbol
        const matchingAlerts = this.alerts.filter(a => {
            if (a.symbol.toUpperCase() !== normSymbol || a.status !== 'active') return false;
            if (a.source !== 'indicator') return false;

            // Check cooldown for repeating alert
            if (a.frequency === 'every_time' && a.lastTriggeredAt) {
                const cooldownMs = (a.cooldownMinutes || 1) * 60 * 1000;
                if (now - a.lastTriggeredAt < cooldownMs) {
                    return false;
                }
            }

            if (a.condition === 'pullback_any_break') return true;

            if (boxType === 'micro') {
                if (a.condition === 'pullback_micro_break') return true;
                if (direction === 'up' && a.condition === 'pullback_micro_break_up') return true;
                if (direction === 'down' && a.condition === 'pullback_micro_break_down') return true;
            } else if (boxType === 'macro') {
                if (a.condition === 'pullback_macro_break') return true;
                if (direction === 'up' && a.condition === 'pullback_macro_break_up') return true;
                if (direction === 'down' && a.condition === 'pullback_macro_break_down') return true;
            }
            return false;
        });

        for (const alert of matchingAlerts) {
            alert.lastTriggeredAt = now;
            if (alert.frequency === 'once') {
                alert.status = 'triggered';
            }
        }

        const boxLabel = boxType === 'micro' ? 'Micro Structure Box' : 'Macro Structure Box';
        const dirLabel = direction === 'up' ? 'Breakout UP ▲' : 'Breakdown DOWN ▼';
        const customName = matchingAlerts[0]?.name;
        const eventName = customName || `${boxLabel} ${dirLabel}`;
        const conditionType = boxType === 'micro'
            ? (direction === 'up' ? 'pullback_micro_break_up' : 'pullback_micro_break_down')
            : (direction === 'up' ? 'pullback_macro_break_up' : 'pullback_macro_break_down');

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: matchingAlerts[0]?.id || `pullback_${boxType}_${timeframe || 'any'}_${paneId || 'global'}_${now}`,
            symbol: normSymbol,
            targetPrice: direction === 'up' ? top : bottom,
            triggeredPrice: price,
            timestamp: now,
            condition: conditionType as any,
            name: matchingAlerts[0]?.name || `${eventName}${scopeLabel}`,
            note: matchingAlerts[0]?.note || `Exited [${bottom.toFixed(2)} - ${top.toFixed(2)}] box${scopeLabel}`,
            boxDetails: {
                boxType,
                direction,
                top,
                bottom
            }
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }

        this.save();

        // 1. Play continuous alarm sound & display persistent alarm modal until closed
        const shouldPlaySound = matchingAlerts.length > 0
            ? matchingAlerts.some(a => a.soundEnabled)
            : true;
        if (shouldPlaySound) {
            AlarmOverlay.triggerAlarm(triggerEvent);
        } else {
            AlertToastManager.show(triggerEvent, (sym) => {
                window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
            });
        }

        // 3. Native Capacitor Android & Web Push Notification
        CapacitorNotificationService.send(
            `📦 ${normSymbol} Pullback ${dirLabel}`,
            `${boxLabel} ${direction.toUpperCase()} at $${price.toLocaleString()} (Box: $${bottom.toFixed(2)} - $${top.toFixed(2)})`,
            { symbol: normSymbol, boxType, direction, price }
        );

        ForegroundServiceManager.updateServiceStatus(
            normSymbol,
            `PULLBACK: ${boxLabel} ${direction.toUpperCase()} at $${price.toLocaleString()} (Box: $${bottom.toFixed(1)}-$${top.toFixed(1)})`
        );

        window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
    }

    /**
     * EMA / SMA Cross Alert: Triggered when Fast EMA crosses Slow SMA
     */
    public triggerCrossAlert(
        symbol: string,
        direction: 'bull' | 'bear',
        fastName: string,
        slowName: string,
        price: number,
        soundEnabled: boolean = true,
        note?: string,
        timeframe?: string,
        paneId?: string
    ): void {
        const normSymbol = symbol.toUpperCase();
        const scopeLabel = timeframe ? ` [${timeframe}]` : '';
        const now = Date.now();
        const dirLabel = direction === 'bull' ? 'Golden Cross (Bullish ▲)' : 'Death Cross (Bearish ▼)';
        const conditionType: AlertCondition = direction === 'bull' ? 'ema_sma_bull_cross' : 'ema_sma_bear_cross';
        const eventName = `${fastName} / ${slowName} ${dirLabel}${scopeLabel}`;

        // Check if there are active user-configured indicator alerts for this symbol
        const matchingAlerts = this.alerts.filter(a => {
            if (a.symbol.toUpperCase() !== normSymbol || a.status !== 'active') return false;
            if (a.frequency === 'every_time' && a.lastTriggeredAt) {
                const cooldownMs = (a.cooldownMinutes || 1) * 60 * 1000;
                if (now - a.lastTriggeredAt < cooldownMs) return false;
            }
            if (a.condition === 'ema_sma_any_cross') return true;
            if (direction === 'bull' && a.condition === 'ema_sma_bull_cross') return true;
            if (direction === 'bear' && a.condition === 'ema_sma_bear_cross') return true;
            return false;
        });

        for (const alert of matchingAlerts) {
            alert.lastTriggeredAt = now;
            if (alert.frequency === 'once') {
                alert.status = 'triggered';
            }
        }

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: matchingAlerts[0]?.id || `cross_${direction}_${timeframe || 'any'}_${paneId || 'global'}_${now}`,
            symbol: normSymbol,
            targetPrice: price,
            triggeredPrice: price,
            timestamp: now,
            condition: conditionType,
            name: matchingAlerts[0]?.name || eventName,
            note: note || `${fastName} crossed ${direction === 'bull' ? 'above' : 'below'} ${slowName}`,
            crossDetails: {
                direction,
                fastName,
                slowName
            }
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }
        this.save();

        const shouldPlaySound = matchingAlerts.length > 0
            ? matchingAlerts.some(a => a.soundEnabled)
            : soundEnabled;

        if (shouldPlaySound) {
            AlarmOverlay.triggerAlarm(triggerEvent);
        } else {
            AlertToastManager.show(triggerEvent, (sym) => {
                window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
            });
        }

        // Native Capacitor Android & Web Push Notification
        CapacitorNotificationService.send(
            `🔀 ${normSymbol} ${eventName}`,
            `${fastName} crossed ${direction === 'bull' ? 'ABOVE' : 'BELOW'} ${slowName} at $${price.toLocaleString()}`,
            { symbol: normSymbol, direction, price }
        );

        ForegroundServiceManager.updateServiceStatus(
            normSymbol,
            `CROSS: ${dirLabel} at $${price.toLocaleString()}`
        );

        window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
    }

    /**
     * Chronos V5.2 Live Flip Alert (deduplicated per symbol + flipId).
     * Returns true if the alert fired, false if deduplicated.
     */
    public triggerChronosV52FlipAlert(params: {
        readonly flipId: string;
        readonly symbol: string;
        readonly dir: 1 | -1;
        readonly entryPrice: number;
        readonly slPrice: number;
        readonly tpPrice: number;
        readonly swingCount: number;
        readonly isFirstFlipForZone: boolean;
        readonly sessionTag: string;
        readonly antiPatternFlags?: readonly string[];
        readonly soundEnabled?: boolean;
        readonly silent?: boolean;
        readonly timeframe?: string;
        readonly paneId?: string;
    }): boolean {
        const normSymbol = (params.symbol || 'SOLUSDT').toUpperCase();
        const scope = (params.timeframe || params.paneId || 'default').toLowerCase();
        const dedupKey = `${normSymbol}::${scope}::${params.flipId}`;
        if (this.triggeredChronosFlipIds.has(dedupKey)) {
            return false;
        }
        this.triggeredChronosFlipIds.add(dedupKey);
        if (this.triggeredChronosFlipIds.size > 500) {
            const oldest = this.triggeredChronosFlipIds.values().next().value;
            if (oldest !== undefined) this.triggeredChronosFlipIds.delete(oldest);
        }

        const now = Date.now();
        const isBull = params.dir === 1;
        const direction: 'bull' | 'bear' = isBull ? 'bull' : 'bear';
        const condition: AlertCondition = isBull ? 'chronos_v52_bull_flip' : 'chronos_v52_bear_flip';
        const badge = params.isFirstFlipForZone ? 'A+ 1st Flip' : 'Repeat Flip';
        const sideLabel = isBull ? 'LONG ▲' : 'SHORT ▼';
        const flags = params.antiPatternFlags ? [...params.antiPatternFlags] : [];
        const warnSuffix = flags.length > 0 ? ` [!50% ${flags[0]}]` : '';

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: `chronos_v52_${params.flipId}`,
            symbol: normSymbol,
            targetPrice: params.entryPrice,
            triggeredPrice: params.entryPrice,
            timestamp: now,
            condition,
            name: `Chronos V5.2 ${sideLabel} (${badge} S${params.swingCount})`,
            note: `${params.sessionTag}${warnSuffix} | SL: ${params.slPrice.toFixed(4)} | TP: ${params.tpPrice.toFixed(4)}`,
            chronosDetails: {
                flipId: params.flipId,
                direction,
                swingCount: params.swingCount,
                isFirstFlipForZone: params.isFirstFlipForZone,
                sessionTag: params.sessionTag,
                slPrice: params.slPrice,
                tpPrice: params.tpPrice,
                antiPatternFlags: flags
            }
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }
        this.save();

        if (!params.silent) {
            const soundEnabled = params.soundEnabled ?? true;
            if (soundEnabled) {
                AlarmOverlay.triggerAlarm(triggerEvent);
            } else {
                AlertToastManager.show(triggerEvent, (sym) => {
                    window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
                });
            }

            CapacitorNotificationService.send(
                `⚡ ${normSymbol} Chronos V5.2 ${sideLabel}`,
                `${badge} S${params.swingCount} ${params.sessionTag} @ $${params.entryPrice.toLocaleString()} (SL $${params.slPrice.toFixed(4)} / TP $${params.tpPrice.toFixed(4)})${warnSuffix}`,
                { symbol: normSymbol, flipId: params.flipId, direction, entryPrice: params.entryPrice }
            );

            ForegroundServiceManager.updateServiceStatus(
                normSymbol,
                `CHRONOS V5.2: ${sideLabel} S${params.swingCount} @ $${params.entryPrice.toLocaleString()}`
            );

            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
            }
        }

        return true;
    }

    /**
     * Strict CBC Wave Confirmed Macro Sweep Alert (deduplicated per symbol + sweepId).
     * Returns true if the alert fired, false if deduplicated.
     */
    public triggerStrictCBCWaveSweepAlert(params: {
        readonly sweepId: string;
        readonly symbol: string;
        readonly dir: 1 | -1;
        readonly waveLabel: string;
        readonly entryPrice: number;
        readonly slPrice: number;
        readonly tpPrice: number;
        readonly sessionTag: string;
        readonly microPivotCount: number;
        readonly microFlipCount: number;
        readonly isGolden?: boolean;
        readonly vcsRatio360?: number | null;
        readonly soundEnabled?: boolean;
        readonly silent?: boolean;
        readonly timeframe?: string;
        readonly paneId?: string;
    }): boolean {
        const normSymbol = (params.symbol || 'BTCUSDT').toUpperCase();
        const scope = (params.timeframe || params.paneId || 'default').toLowerCase();
        const dedupKey = `${normSymbol}::${scope}::${params.sweepId}`;
        if (this.triggeredWaveSweepIds.has(dedupKey)) {
            return false;
        }
        this.triggeredWaveSweepIds.add(dedupKey);
        if (this.triggeredWaveSweepIds.size > 500) {
            const oldest = this.triggeredWaveSweepIds.values().next().value;
            if (oldest !== undefined) this.triggeredWaveSweepIds.delete(oldest);
        }

        const now = Date.now();
        const isBull = params.dir === 1;
        const direction: 'bull' | 'bear' = isBull ? 'bull' : 'bear';
        const condition: AlertCondition = isBull ? 'strict_cbc_wave_bull_sweep' : 'strict_cbc_wave_bear_sweep';
        const sideLabel = isBull ? 'LONG ▲' : 'SHORT ▼';
        const isGolden = params.isGolden ?? params.sessionTag === 'GOLDEN';
        const hasVcs = params.vcsRatio360 !== undefined && params.vcsRatio360 !== null && Number.isFinite(params.vcsRatio360);
        const goldenTag = isGolden ? (hasVcs && (params.vcsRatio360 as number) >= 0.85 ? ' G★' : ' G') : '';
        const vcsNote = hasVcs ? ` | VCS360=${(params.vcsRatio360 as number).toFixed(2)}` : '';

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: `strict_cbc_wave_${params.sweepId}`,
            symbol: normSymbol,
            targetPrice: params.entryPrice,
            triggeredPrice: params.entryPrice,
            timestamp: now,
            condition,
            name: `Strict CBC Wave LIVE ENTRY ${sideLabel}${goldenTag} (${params.waveLabel})`,
            note: `${params.sessionTag}${vcsNote} | mc=${params.microPivotCount} flips=${params.microFlipCount} | SL: ${params.slPrice.toFixed(4)} | TP: ${params.tpPrice.toFixed(4)}`,
            waveSweepDetails: {
                sweepId: params.sweepId,
                direction,
                waveLabel: params.waveLabel,
                sessionTag: params.sessionTag,
                microPivotCount: params.microPivotCount,
                microFlipCount: params.microFlipCount,
                slPrice: params.slPrice,
                tpPrice: params.tpPrice,
                isGolden,
                vcsRatio360: hasVcs ? (params.vcsRatio360 as number) : null
            }
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }
        this.save();

        if (!params.silent) {
            const soundEnabled = params.soundEnabled ?? true;
            if (soundEnabled) {
                AlarmOverlay.triggerAlarm(triggerEvent);
            } else {
                AlertToastManager.show(triggerEvent, (sym) => {
                    window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
                });
            }

            CapacitorNotificationService.send(
                `⚡ ${normSymbol} LIVE ENTRY ${sideLabel}${goldenTag}`,
                `${params.waveLabel} ${params.sessionTag}${vcsNote} (mc=${params.microPivotCount} flips=${params.microFlipCount}) @ $${params.entryPrice.toLocaleString()}`,
                { symbol: normSymbol, sweepId: params.sweepId, direction, entryPrice: params.entryPrice, isGolden, vcsRatio360: hasVcs ? params.vcsRatio360 : null }
            );

            ForegroundServiceManager.updateServiceStatus(
                normSymbol,
                `LIVE ENTRY${goldenTag}: ${sideLabel} ${params.waveLabel} @ $${params.entryPrice.toLocaleString()}`
            );

            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
            }
        }

        return true;
    }

    /**
     * Non-blocking warning-only toast when a same-direction MAC_BRK / MIC_BRK wick rejection
     * prints while a Strict CBC Wave trade is open (deduplicated per symbol + nodeId).
     */
    public triggerStrictCBCWaveWickWarning(params: {
        readonly nodeId: number;
        readonly symbol: string;
        readonly dir: 1 | -1;
        readonly waveLabel: string;
        readonly evKind: string;
        readonly wickRevPct: number;
        readonly price: number;
        readonly pivotType?: 'high' | 'low';
        readonly silent?: boolean;
        readonly timeframe?: string;
        readonly paneId?: string;
    }): boolean {
        const normSymbol = (params.symbol || 'BTCUSDT').toUpperCase();
        const scope = (params.timeframe || params.paneId || 'default').toLowerCase();
        const dedupKey = `${normSymbol}::${scope}::wick_warn_${params.nodeId}`;
        if (this.triggeredWaveSweepIds.has(dedupKey)) {
            return false;
        }
        this.triggeredWaveSweepIds.add(dedupKey);
        if (this.triggeredWaveSweepIds.size > 500) {
            const oldest = this.triggeredWaveSweepIds.values().next().value;
            if (oldest !== undefined) this.triggeredWaveSweepIds.delete(oldest);
        }

        const now = Date.now();
        const isBull = params.dir === 1;
        const condition: AlertCondition = isBull ? 'strict_cbc_wave_bull_sweep' : 'strict_cbc_wave_bear_sweep';
        const sideLabel = isBull ? 'LONG' : 'SHORT';
        const dirArrow = params.pivotType === 'low' ? '▲' : params.pivotType === 'high' ? '▼' : (isBull ? '▼' : '▲');

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: `strict_cbc_wave_wick_${params.nodeId}`,
            symbol: normSymbol,
            targetPrice: params.price,
            triggeredPrice: params.price,
            timestamp: now,
            condition,
            name: `Strict CBC Wave ${dirArrow} ⚠ WICK REJ (~${params.wickRevPct}% REV) ${sideLabel} (${params.waveLabel})`,
            note: `WARNING ONLY (${params.evKind}) on open ${sideLabel} @ ${params.price.toFixed(4)} — no auto-exit`
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }
        this.save();

        if (!params.silent) {
            AlertToastManager.show(triggerEvent, (sym) => {
                window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
            });
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
            }
        }

        return true;
    }

    /**
     * Non-blocking warning-only toast when a macro failed-extreme pivot (MAC_HL / MAC_LH)
     * confirms (deduplicated per symbol + nodeId, never triggers AlarmOverlay).
     */
    public triggerStrictCBCWaveFailedExtremeWarning(params: {
        readonly nodeId: number;
        readonly symbol: string;
        readonly kind: 'MAC_HL' | 'MAC_LH';
        readonly waveLabel: string;
        readonly bouncePct: number;
        readonly targetPx: number | null;
        readonly price: number;
        readonly silent?: boolean;
        readonly timeframe?: string;
        readonly paneId?: string;
    }): boolean {
        const normSymbol = (params.symbol || 'BTCUSDT').toUpperCase();
        const scope = (params.timeframe || params.paneId || 'default').toLowerCase();
        const dedupKey = `${normSymbol}::${scope}::failed_ext_${params.nodeId}`;
        if (this.triggeredWaveSweepIds.has(dedupKey)) {
            return false;
        }
        this.triggeredWaveSweepIds.add(dedupKey);
        if (this.triggeredWaveSweepIds.size > 500) {
            const oldest = this.triggeredWaveSweepIds.values().next().value;
            if (oldest !== undefined) this.triggeredWaveSweepIds.delete(oldest);
        }

        const now = Date.now();
        const isHL = params.kind === 'MAC_HL';
        const condition: AlertCondition = isHL ? 'strict_cbc_wave_bull_sweep' : 'strict_cbc_wave_bear_sweep';
        const dirArrow = isHL ? '▲' : '▼';
        const kindLabel = isHL ? 'HL' : 'LH';
        const targetLabel = isHL ? '-D' : 'D';
        const sweepPct = isHL ? 54 : 53;
        const targetStr = params.targetPx !== null && Number.isFinite(params.targetPx)
            ? params.targetPx.toFixed(4)
            : 'N/A';

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: `strict_cbc_wave_failed_ext_${params.nodeId}`,
            symbol: normSymbol,
            targetPrice: params.targetPx ?? params.price,
            triggeredPrice: params.price,
            timestamp: now,
            condition,
            name: `Strict CBC Wave ${dirArrow} ⚠ ${kindLabel} ${params.bouncePct}%→${targetLabel} (${sweepPct}% S)`,
            note: `WARNING ONLY (${params.waveLabel} @ ${params.price.toFixed(4)}) -> target ${targetLabel} (${targetStr}), ${sweepPct}% sweep risk (watch for MACRO_SWEEP)`
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }
        this.save();

        if (!params.silent) {
            AlertToastManager.show(triggerEvent, (sym) => {
                window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
            });
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
            }
        }

        return true;
    }

    /**
     * Non-blocking warning-only toast when a candle closes below a bearish Higher Low (-E)
     * or above a bullish Lower High (E) (deduplicated per symbol + break id, never triggers AlarmOverlay).
     */
    public triggerStrictCBCWaveCloseBreakAlert(params: {
        readonly id: string;
        readonly symbol: string;
        readonly kind: 'CLOSE_BELOW_HL' | 'CLOSE_ABOVE_LH';
        readonly closePrice: number;
        readonly brokenExtremePx: number;
        readonly targetExtremePx: number | null;
        readonly pctGolden: number;
        readonly pct24h: number;
        readonly silent?: boolean;
        readonly timeframe?: string;
        readonly paneId?: string;
    }): boolean {
        const normSymbol = (params.symbol || 'BTCUSDT').toUpperCase();
        const scope = (params.timeframe || params.paneId || 'default').toLowerCase();
        const dedupKey = `${normSymbol}::${scope}::close_brk_${params.id}`;
        if (this.triggeredWaveSweepIds.has(dedupKey)) {
            return false;
        }
        this.triggeredWaveSweepIds.add(dedupKey);
        if (this.triggeredWaveSweepIds.size > 500) {
            const oldest = this.triggeredWaveSweepIds.values().next().value;
            if (oldest !== undefined) this.triggeredWaveSweepIds.delete(oldest);
        }

        const now = Date.now();
        const isDown = params.kind === 'CLOSE_BELOW_HL';
        const condition: AlertCondition = isDown ? 'strict_cbc_wave_bear_sweep' : 'strict_cbc_wave_bull_sweep';
        const dirArrow = isDown ? '▼' : '▲';
        const shortLabel = isDown ? 'Cls<-E' : 'Cls>E';
        const brokenLabel = isDown ? '-E' : 'E';
        const targetLabel = isDown ? '-C' : 'C';
        const targetStr = params.targetExtremePx !== null && Number.isFinite(params.targetExtremePx)
            ? params.targetExtremePx.toFixed(4)
            : 'N/A';

        const triggerEvent: TriggerEvent = {
            id: 'trig_' + now + '_' + Math.random().toString(36).substring(2, 6),
            alertId: `strict_cbc_wave_close_brk_${params.id}`,
            symbol: normSymbol,
            targetPrice: params.targetExtremePx ?? params.brokenExtremePx,
            triggeredPrice: params.closePrice,
            timestamp: now,
            condition,
            name: `${normSymbol} ${dirArrow} ${shortLabel} ${params.pct24h}%/${params.pctGolden}%→${targetLabel}`,
            note: `Instant close break (${dirArrow} ${params.closePrice.toFixed(4)} vs ${brokenLabel} ${params.brokenExtremePx.toFixed(4)}) -> target ${targetLabel} (${targetStr})`
        };

        this.history.unshift(triggerEvent);
        if (this.history.length > 200) {
            this.history = this.history.slice(0, 200);
        }
        this.save();

        if (!params.silent) {
            AlertToastManager.show(triggerEvent, (sym) => {
                window.dispatchEvent(new CustomEvent('ecochart-switch-symbol', { detail: sym }));
            });
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('ecochart-alert-triggered', { detail: triggerEvent }));
            }
        }

        return true;
    }

    /**
     * Retrieves currently active pullback structure ranges from active chart indicator.
     */
    public getPullbackStatus(symbol?: string, timeframe?: string): {
        microBox: { top: number; bottom: number } | null;
        macroBox: { top: number; bottom: number } | null;
    } {
        try {
            const wm = (window as any).WorkspaceManager;
            const active = wm?.getActiveChart?.() || null;
            const allCharts = Array.isArray(wm?.charts) ? wm.charts : (active ? [active] : []);
            // Prefer the active pane first so split-view queries resolve to the user's focused pane
            const charts = active
                ? [active, ...allCharts.filter((c: any) => c && c !== active)]
                : allCharts;
            const normSym = symbol ? symbol.toUpperCase() : null;
            const normTf = timeframe ? timeframe.toLowerCase() : null;
            for (const chart of charts) {
                if (!chart) continue;
                if (normSym && chart.currentSymbol?.toUpperCase() !== normSym) continue;
                if (normTf && chart.currentInterval?.toLowerCase() !== normTf) continue;
                const inds = chart.indicatorManager?.activeIndicators || [];
                for (const ind of inds) {
                    if (ind.name?.includes('Pullback')) {
                        if (typeof ind.getPullbackStatus === 'function') {
                            return ind.getPullbackStatus();
                        }
                    }
                }
            }
        } catch (e) {
            console.warn('[AlertManager] Could not read pullback status:', e);
        }
        return { microBox: null, macroBox: null };
    }
}

export const alertManager = AlertManager.getInstance();
