export type AlertCondition = 
    | 'cross' 
    | 'cross_up' 
    | 'cross_down' 
    | 'greater' 
    | 'less'
    | 'pullback_any_break'
    | 'pullback_micro_break'
    | 'pullback_micro_break_up'
    | 'pullback_micro_break_down'
    | 'pullback_macro_break'
    | 'pullback_macro_break_up'
    | 'pullback_macro_break_down'
    | 'ema_sma_any_cross'
    | 'ema_sma_bull_cross'
    | 'ema_sma_bear_cross'
    | 'chronos_v52_bull_flip'
    | 'chronos_v52_bear_flip'
    | 'strict_cbc_wave_bull_sweep'
    | 'strict_cbc_wave_bear_sweep';

export type AlertFrequency = 'once' | 'every_time';

export type AlertStatus = 'active' | 'triggered' | 'paused';

export type AlertSourceType = 'price' | 'indicator';

export interface IndicatorAlertConfig {
    indicatorId: string;
    indicatorName: string;
    boxType?: 'micro' | 'macro' | 'both';
    breakoutDirection?: 'any' | 'up' | 'down';
    useWicks?: boolean;
    boxLevels?: {
        microTop?: number;
        microBottom?: number;
        macroTop?: number;
        macroBottom?: number;
    };
    outputChannel?: string;
    compareWith?: 'price' | 'indicator' | 'constant';
    compareIndicatorId?: string;
    constantValue?: number;
}

export interface PriceAlert {
    id: string;
    name: string;
    symbol: string;
    source: AlertSourceType;
    condition: AlertCondition;
    targetPrice: number; // For price alerts, or current boundary for indicator alerts
    indicatorConfig?: IndicatorAlertConfig;
    frequency: AlertFrequency;
    cooldownMinutes: number; // For 'every_time' frequency
    lastTriggeredAt?: number;
    status: AlertStatus;
    createdAt: number;
    soundEnabled: boolean;
    color: string;
    note?: string;
}

export interface TriggerEvent {
    id: string;
    alertId: string;
    symbol: string;
    targetPrice: number;
    triggeredPrice: number;
    timestamp: number;
    condition: AlertCondition;
    name: string;
    note?: string;
    boxDetails?: {
        boxType: 'micro' | 'macro';
        direction: 'up' | 'down';
        top: number;
        bottom: number;
    };
    crossDetails?: {
        direction: 'bull' | 'bear';
        fastName: string;
        slowName: string;
    };
    chronosDetails?: {
        flipId: string;
        direction: 'bull' | 'bear';
        swingCount: number;
        isFirstFlipForZone: boolean;
        sessionTag: string;
        slPrice: number;
        tpPrice: number;
        antiPatternFlags: readonly string[];
    };
    waveSweepDetails?: {
        sweepId: string;
        direction: 'bull' | 'bear';
        waveLabel: string;
        sessionTag: string;
        microPivotCount: number;
        microFlipCount: number;
        slPrice: number;
        tpPrice: number;
        isGolden?: boolean;
        vcsRatio360?: number | null;
    };
}
