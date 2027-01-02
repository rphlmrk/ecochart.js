import { BitmapText, Container, Graphics } from 'pixi.js';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import { parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
import {
    CausalTeacherIndicator,
    type CausalTeacherBar,
    type CausalTeacherEvent,
    type CausalTeacherExportSpec,
    type CausalTeacherStepResult
} from '../CausalTeacherIndicator';
import {
    splitLarge5mCandleInto3Synth,
    stepStrictCBC,
    stepStrictCBCWithReset,
    type ChronosLargeCandleSplitMode,
    type StrictCBCCandle,
    type StrictCBCState,
    type StrictZigZagLeg,
    type StrictZigZagPivot
} from '../mlr1/teachers/StrictCBCCore';
import { updateWilderATR } from '../mlr1/volatility/ATR';
import { updateVolumeCandleSize } from '../mlr1/volume/VolumeCandleSize';
import { createInitialCVDProxyState, stepCVDProxy, type CVDProxyState } from '../mlr1/volume/CVDProxy';
import { updateExhaustionCCI } from '../mlr1/momentum/Exhaustion';
import type { ATRPeriodState, ExhaustionPeriodState, VolumeCandleSizeState } from '../mlr1/ML1FeatureTypes';
import { alertManager } from '../../alerts/AlertManager';

export type StrictCBCWaveMode = 'TREND_BULL' | 'TREND_BEAR' | 'RANGE_BULL' | 'RANGE_BEAR';

export type StrictCBCSweepLabelMode =
    | 'Continue + Prefix (U, S V, W)'
    | 'Off';

export type StrictCBCMacroExtZone = 'NONE' | 'SUB' | 'DEEP' | 'SHALLOW';

export type StrictCBCRangeResolutionState =
    | 'NONE'
    | 'PENDING_SWEEP_OR_CONT'
    | 'CONFIRMED_SWEEP'
    | 'CONFIRMED_CONT';

export type StrictCBCWaveExitMode =
    | 'Fixed 3.0R + BE@1.25R'
    | 'Inverse Pivot + 1.5xATR SL';

export type StrictCBCWaveSessionFilter =
    | 'GOLDEN (10-16 UTC)'
    | 'LDN+OVLP (07-16 UTC)'
    | 'All 24h';

export type StrictCBCWaveCvdFilterMode =
    | 'Unchased 20m <= 0 (PF 1.97)'
    | 'Absorb Div 30m (PF 2.14)'
    | 'Absorb Div 60m (PF 1.95)'
    | 'Off';

export type StrictCBCWaveExhaustFilterMode =
    | '<= 85 (PF 1.93, +306R)'
    | '<= 0 (PF 1.95)'
    | 'Off';

export const DEFAULT_STRICT_CBC_INDICATOR_FILTER_PRESET = 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)' as const;

export type StrictCBCWaveIndicatorFilterPreset =
    | 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)'
    | 'VCS>=0.85 (Base P3, PF 1.76)'
    | 'VCS>=0.85 + CVD20<=0 (PF 1.97)'
    | 'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)'
    | 'VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)'
    | 'VCS>=0.85 + Absorb Div 30m (PF 2.14)'
    | 'Off';

export const STRICT_CBC_INDICATOR_FILTER_PRESET_OPTIONS: readonly StrictCBCWaveIndicatorFilterPreset[] = [
    'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)',
    'VCS>=0.85 (Base P3, PF 1.76)',
    'VCS>=0.85 + CVD20<=0 (PF 1.97)',
    'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)',
    'VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)',
    'VCS>=0.85 + Absorb Div 30m (PF 2.14)',
    'Off'
];

export interface StrictCBCResolved1mFilters {
    readonly minVcsRatio360: number;
    readonly maxDirEff10: number;
    readonly exhaustFilterMode: StrictCBCWaveExhaustFilterMode;
    readonly cvdFilterMode: StrictCBCWaveCvdFilterMode;
}

export const STRICT_CBC_INDICATOR_FILTER_PRESETS: Readonly<Record<StrictCBCWaveIndicatorFilterPreset, StrictCBCResolved1mFilters>> = {
    'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)': {
        minVcsRatio360: 0.85,
        maxDirEff10: 0,
        exhaustFilterMode: '<= 85 (PF 1.93, +306R)',
        cvdFilterMode: 'Off'
    },
    'VCS>=0.85 (Base P3, PF 1.76)': {
        minVcsRatio360: 0.85,
        maxDirEff10: 0,
        exhaustFilterMode: 'Off',
        cvdFilterMode: 'Off'
    },
    'VCS>=0.85 + CVD20<=0 (PF 1.97)': {
        minVcsRatio360: 0.85,
        maxDirEff10: 0,
        exhaustFilterMode: 'Off',
        cvdFilterMode: 'Unchased 20m <= 0 (PF 1.97)'
    },
    'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)': {
        minVcsRatio360: 0.85,
        maxDirEff10: 0,
        exhaustFilterMode: '<= 85 (PF 1.93, +306R)',
        cvdFilterMode: 'Unchased 20m <= 0 (PF 1.97)'
    },
    'VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)': {
        minVcsRatio360: 0.85,
        maxDirEff10: 0.50,
        exhaustFilterMode: '<= 85 (PF 1.93, +306R)',
        cvdFilterMode: 'Off'
    },
    'VCS>=0.85 + Absorb Div 30m (PF 2.14)': {
        minVcsRatio360: 0.85,
        maxDirEff10: 0,
        exhaustFilterMode: 'Off',
        cvdFilterMode: 'Absorb Div 30m (PF 2.14)'
    },
    'Off': {
        minVcsRatio360: 0,
        maxDirEff10: 0,
        exhaustFilterMode: 'Off',
        cvdFilterMode: 'Off'
    }
};

export function resolveStrictCBCIndicatorFilterPreset(raw: unknown): StrictCBCWaveIndicatorFilterPreset {
    if (typeof raw === 'string' && Object.prototype.hasOwnProperty.call(STRICT_CBC_INDICATOR_FILTER_PRESETS, raw)) {
        return raw as StrictCBCWaveIndicatorFilterPreset;
    }
    return DEFAULT_STRICT_CBC_INDICATOR_FILTER_PRESET;
}

export function migrateLegacyIndicatorFilterPreset(params: Record<string, any>): StrictCBCWaveIndicatorFilterPreset | null {
    const hasLegacy =
        params.minVcsRatio360 !== undefined ||
        params.maxDirEff10 !== undefined ||
        params.exhaustFilterMode !== undefined ||
        params.cvdFilterMode !== undefined ||
        params.requireUnchasedCvd20 !== undefined ||
        params.maxDirExhaust14 !== undefined;
    if (!hasLegacy) return null;

    const vcs = typeof params.minVcsRatio360 === 'number' && Number.isFinite(params.minVcsRatio360)
        ? params.minVcsRatio360
        : 0;
    const de = typeof params.maxDirEff10 === 'number' && Number.isFinite(params.maxDirEff10)
        ? params.maxDirEff10
        : 0;
    const ex: StrictCBCWaveExhaustFilterMode =
        params.exhaustFilterMode === '<= 85 (PF 1.93, +306R)' || params.exhaustFilterMode === '<= 0 (PF 1.95)' || params.exhaustFilterMode === 'Off'
            ? params.exhaustFilterMode
            : (typeof params.maxDirExhaust14 === 'number' && Number.isFinite(params.maxDirExhaust14) && params.maxDirExhaust14 > 0
                ? '<= 85 (PF 1.93, +306R)'
                : 'Off');
    const cvd: StrictCBCWaveCvdFilterMode =
        params.cvdFilterMode === 'Unchased 20m <= 0 (PF 1.97)' ||
        params.cvdFilterMode === 'Absorb Div 30m (PF 2.14)' ||
        params.cvdFilterMode === 'Absorb Div 60m (PF 1.95)' ||
        params.cvdFilterMode === 'Off'
            ? params.cvdFilterMode
            : (params.requireUnchasedCvd20 === true ? 'Unchased 20m <= 0 (PF 1.97)' : 'Off');

    if (vcs <= 0 && de <= 0 && ex === 'Off' && cvd === 'Off') return 'Off';
    if (cvd === 'Absorb Div 30m (PF 2.14)') return 'VCS>=0.85 + Absorb Div 30m (PF 2.14)';
    if (ex !== 'Off' && cvd === 'Unchased 20m <= 0 (PF 1.97)') return 'VCS>=0.85 + EX14<=85 + CVD20<=0 (Sniper)';
    if (ex !== 'Off' && de > 0) return 'VCS>=0.85 + EX14<=85 + DE10<=0.50 (Low DD)';
    if (ex !== 'Off') return 'VCS>=0.85 + EX14<=85 (PF 1.93, +306R)';
    if (cvd === 'Unchased 20m <= 0 (PF 1.97)') return 'VCS>=0.85 + CVD20<=0 (PF 1.97)';
    if (vcs > 0) return 'VCS>=0.85 (Base P3, PF 1.76)';
    return 'Off';
}

export type StrictCBCWaveTradeStatus =
    | 'ACTIVE'
    | 'TP_HIT'
    | 'BE_HIT'
    | 'SL_HIT'
    | 'INV_PIVOT_EXIT'
    | 'GAP_RESET';

export type StrictCBCDecisionBadgeMode =
    | 'Right-Side Offset'
    | 'Always in Range'
    | 'Hide on Micro (a,b..)'
    | 'Legend Only'
    | 'Off';

export type StrictCBCWaveEvKind =
    | 'MAC_BRK'
    | 'MAC_MSS'
    | 'MAC_SWEEP'
    | 'MIC_BRK'
    | 'MIC_FLIP'
    | 'MIC_SWEEP';

export type StrictCBCFailedExtremeKind = 'MAC_HL' | 'MAC_LH' | 'MIC_HL' | 'MIC_LH';

export interface StrictCBCWaveNode {
    readonly id: number;
    readonly barIndex: number;
    readonly time: number;
    readonly price: number;
    readonly type: 'high' | 'low';
    readonly confirmedBarIndex: number;
    readonly mode: StrictCBCWaveMode;
    readonly label: string;
    readonly isFlipOrBreak: boolean;
    readonly isSweepEvent?: boolean;
    readonly isMacroSweep?: boolean;
    readonly macroSweepDir?: 1 | -1 | null;
    readonly microAligned?: boolean;
    readonly rangeResolutionState?: StrictCBCRangeResolutionState;
    readonly microPivotCount?: number;
    readonly microFlipCount?: number;
    readonly extRatio?: number | null;
    readonly extZone?: StrictCBCMacroExtZone;
    readonly evKind?: StrictCBCWaveEvKind | null;
    readonly bodyClosedPastRef?: boolean | null;
    readonly isWickRejection?: boolean;
    readonly wickRevPct?: number | null;
    readonly failedExtremeKind?: StrictCBCFailedExtremeKind | null;
    readonly failedExtremeBouncePct?: number | null;
    readonly failedExtremeTargetPx?: number | null;
}

export type StrictCBCWaveSetupKind = 'MACRO_SWEEP' | 'E_PLUS_WICK_FADE' | 'MIC_FLIP_BODY';

export interface StrictCBCWaveTradeConfig {
    readonly exitMode: StrictCBCWaveExitMode;
    readonly slAtrMult: number;
    readonly tpRMult: number;
    readonly beTriggerR: number;
    readonly feeCostR: number;
    readonly minSlPct?: number;
    readonly roundTripFeePct?: number;
    readonly accountBalance: number;
    readonly riskPct: number;
    readonly sweepSessionFilter: StrictCBCWaveSessionFilter;
    readonly onlyZeroMicroFlips: boolean;
    readonly onlyMicroAligned: boolean;
    readonly indicatorFilterPreset?: StrictCBCWaveIndicatorFilterPreset;
    readonly minVcsRatio360?: number;
    readonly maxDirEff10?: number;
    readonly exhaustFilterMode?: StrictCBCWaveExhaustFilterMode;
    readonly cvdFilterMode?: StrictCBCWaveCvdFilterMode;
    readonly maxDirExhaust14?: number;
    readonly requireUnchasedCvd20?: boolean;
    readonly enableEPlusWickFade?: boolean;
    readonly enableMicFlipBody?: boolean;
}

export interface StrictCBCWaveActiveTrade {
    readonly id: string;
    readonly sweepId: string;
    readonly setupKind: StrictCBCWaveSetupKind;
    readonly dir: 1 | -1;
    readonly waveLabel: string;
    readonly signalBar: number;
    readonly signalTime: number;
    readonly entryBar: number;
    readonly entryTime: number;
    readonly entryPrice: number;
    readonly slPrice: number;
    readonly tpPrice: number;
    readonly bePrice: number;
    readonly stopDist: number;
    readonly slPct?: number;
    readonly feeR?: number;
    readonly atr14: number;
    readonly beArmed: boolean;
    readonly beArmedBar: number;
    readonly isPendingEntry: boolean;
    readonly sessionTag: 'GOLDEN' | 'LDN' | 'OFF';
    readonly isGolden: boolean;
    readonly microAligned: boolean;
    readonly vcsRatio360: number | null;
    readonly dirEff10: number | null;
    readonly dirExhaust14: number | null;
    readonly dirCvd20: number | null;
    readonly qualityScore: number;
    readonly microPivotCount: number;
    readonly microFlipCount: number;
    readonly extRatio: number | null;
    readonly extZone: StrictCBCMacroExtZone;
    readonly unrealizedR: number;
    readonly mfeR: number;
    readonly maeR: number;
}

export interface StrictCBCWaveHistoryTrade {
    readonly id: string;
    readonly sweepId: string;
    readonly setupKind: StrictCBCWaveSetupKind;
    readonly dir: 1 | -1;
    readonly waveLabel: string;
    readonly signalBar: number;
    readonly signalTime: number;
    readonly entryBar: number;
    readonly entryTime: number;
    readonly entryPrice: number;
    readonly exitBarIndex: number;
    readonly exitTime: number;
    readonly exitPrice: number;
    readonly slPrice: number;
    readonly tpPrice: number;
    readonly bePrice: number;
    readonly stopDist: number;
    readonly slPct?: number;
    readonly feeR?: number;
    readonly atr14: number;
    readonly beArmed: boolean;
    readonly status: Exclude<StrictCBCWaveTradeStatus, 'ACTIVE'>;
    readonly grossR: number;
    readonly realizedR: number;
    readonly pnlDollars: number;
    readonly sessionTag: 'GOLDEN' | 'LDN' | 'OFF';
    readonly isGolden: boolean;
    readonly microAligned: boolean;
    readonly vcsRatio360: number | null;
    readonly dirEff10: number | null;
    readonly dirExhaust14: number | null;
    readonly dirCvd20: number | null;
    readonly qualityScore: number;
    readonly microPivotCount: number;
    readonly microFlipCount: number;
    readonly extRatio: number | null;
    readonly extZone: StrictCBCMacroExtZone;
    readonly mfeR: number;
    readonly maeR: number;
}

export interface StrictCBCWaveTradeSummary {
    readonly totalTrades: number;
    readonly wins: number;
    readonly breakevens: number;
    readonly losses: number;
    readonly winRate: number;
    readonly profitFactor: number;
    readonly totalNetR: number;
    readonly activeCount: number;
    readonly maxDrawdownR: number;
    readonly filteredBy1mIndicatorsCount?: number;
    readonly filteredByMinSlCount?: number;
}

export interface StrictCBCMacroRefAnnotation {
    readonly id: number;
    readonly barIndex: number;
    readonly time: number;
    readonly price: number;
    readonly type: 'high' | 'low';
    readonly label: string;
    readonly mode: StrictCBCWaveMode;
    readonly confirmedBarIndex: number;
    readonly isSweep?: boolean;
    readonly extRatio?: number | null;
    readonly extZone?: StrictCBCMacroExtZone;
}

export interface StrictCBCRangeSegment {
    readonly startBar: number;
    readonly endBar: number;
    readonly rangeTop: number;
    readonly rangeBot: number;
    readonly active: boolean;
}

interface WaveNodeRef {
    readonly id: number;
    readonly barIndex: number;
    readonly time: number;
    readonly price: number;
    readonly type: 'high' | 'low';
    readonly label?: string;
}

export interface StrictCBCWaveLabelerState {
    readonly initialized: boolean;
    readonly mode: StrictCBCWaveMode;
    readonly bullLetterIdx: number;
    readonly bearLetterIdx: number;
    readonly rangeBullIdx: number;
    readonly rangeBearIdx: number;
    readonly prevMacroHigh: number | null;
    readonly prevMacroLow: number | null;
    readonly lastMacroHigh: number | null;
    readonly lastMacroLow: number | null;
    readonly lastMacroExtRatio: number | null;
    readonly lastMacroExtZone: StrictCBCMacroExtZone;
    readonly lastSwingHigh: number | null;
    readonly lastSwingLow: number | null;
    readonly lastSwingHighNode: WaveNodeRef | null;
    readonly lastSwingLowNode: WaveNodeRef | null;
    readonly inRange: boolean;
    readonly rangeActiveAfterBreak: boolean;
    readonly rangeOriginBreakDir: 'bull' | 'bear' | null;
    readonly rangeTop: number | null;
    readonly rangeBot: number | null;
    readonly rangeMacroRefHigh: number | null;
    readonly rangeMacroRefLow: number | null;
    readonly lastRangeHigh: number | null;
    readonly lastRangeLow: number | null;
    readonly lastRangeHighNode: WaveNodeRef | null;
    readonly lastRangeLowNode: WaveNodeRef | null;
    readonly rangeHighFailed: boolean;
    readonly rangeLowFailed: boolean;
    readonly prevPivot: WaveNodeRef | null;
    readonly lastPivot: WaveNodeRef | null;
    readonly prevLegFib50: number | null;
    readonly fibPivCount: number;
    readonly fib50StartBar: number | null;
    readonly fib50RefLabel: string;
    readonly lastWaveLabel: string;
    readonly rangeOriginNode: WaveNodeRef | null;
    readonly preSweepBullIdx: number;
    readonly preSweepBearIdx: number;
    readonly rangeSweepOriginNode: WaveNodeRef | null;
    readonly preRangeSweepBullIdx: number;
    readonly preRangeSweepBearIdx: number;
    readonly rangeFlipBrokenPrice: number | null;
    readonly rangeResolutionState: StrictCBCRangeResolutionState;
    readonly microPivotCount: number;
    readonly microFlipCount: number;
    readonly failedTargetBar: number | null;
    readonly failedTargetPx: number | null;
    readonly failedSweepKind: 'MAC_HL' | 'MAC_LH' | null;
    readonly failedExtremeBar: number | null;
    readonly failedExtremePx: number | null;
    readonly failedPriorExtremePx: number | null;
    readonly failedCloseAlerted: boolean;
    readonly prevWasFailedExtreme: boolean;
    readonly twoWaySweepProb: number | null;
}

export interface StrictCBC2WayLogisticInput {
    readonly rngAtr: number;
    readonly de10: number;
    readonly cvd20Dir: number;
    readonly ex14Dir: number;
    readonly bodyCls: number;
    readonly prevFail: number;
}

export interface StrictCBC2WayContext {
    readonly is1m: boolean;
    readonly atr14: number;
    readonly dirEff10: number | null;
    readonly exhaust14: number | null;
    readonly rawCvd20Ratio: number | null;
}

export const STRICT_CBC_2WAY_MODEL = {
    intercept: -0.151767,
    rngAtr:   { mean: 11.435141,   std: 6.629272,  weight: -0.683633 },
    de10:     { mean: 0.365081,    std: 0.226279,  weight:  0.204746 },
    cvd20Dir: { mean: -0.026644,   std: 0.20085,   weight: -0.186393 },
    ex14Dir:  { mean: -111.683544, std: 69.79955,  weight: -0.170931 },
    bodyCls:  { mean: 0.718525,    std: 0.449719,  weight: -0.155331 },
    prevFail: { mean: 0.502878,    std: 0.499992,  weight:  0.113404 }
} as const;

export function computeStrictCBC2WaySweepProb(input: StrictCBC2WayLogisticInput): number | null {
    const { rngAtr, de10, cvd20Dir, ex14Dir, bodyCls, prevFail } = input;
    if (
        !Number.isFinite(rngAtr) ||
        !Number.isFinite(de10) ||
        !Number.isFinite(cvd20Dir) ||
        !Number.isFinite(ex14Dir) ||
        !Number.isFinite(bodyCls) ||
        !Number.isFinite(prevFail)
    ) {
        return null;
    }
    const m = STRICT_CBC_2WAY_MODEL;
    const z =
        m.intercept +
        m.rngAtr.weight * ((rngAtr - m.rngAtr.mean) / m.rngAtr.std) +
        m.de10.weight * ((de10 - m.de10.mean) / m.de10.std) +
        m.cvd20Dir.weight * ((cvd20Dir - m.cvd20Dir.mean) / m.cvd20Dir.std) +
        m.ex14Dir.weight * ((ex14Dir - m.ex14Dir.mean) / m.ex14Dir.std) +
        m.bodyCls.weight * ((bodyCls - m.bodyCls.mean) / m.bodyCls.std) +
        m.prevFail.weight * ((prevFail - m.prevFail.mean) / m.prevFail.std);
    if (!Number.isFinite(z)) return null;
    if (z >= 40) return 1;
    if (z <= -40) return 0;
    return 1 / (1 + Math.exp(-z));
}

function formatTwoWayDecisionBadge(
    prob: number | null,
    mc: number,
    flips: number
): { readonly text: string; readonly tone: 'SWP' | 'CNT' | 'NEUTRAL' } {
    if (prob !== null && Number.isFinite(prob)) {
        if (prob >= 0.58) {
            return { text: `2-WAY ↕ ${Math.round(prob * 100)}% SWP · mc=${mc} f=${flips}`, tone: 'SWP' };
        }
        if (prob <= 0.42) {
            return { text: `2-WAY ↕ ${Math.round((1 - prob) * 100)}% CNT · mc=${mc} f=${flips}`, tone: 'CNT' };
        }
        return { text: `2-WAY ↕ ${Math.round(prob * 100)}/${Math.round((1 - prob) * 100)} · mc=${mc} f=${flips}`, tone: 'NEUTRAL' };
    }
    return { text: `2-WAY ↕ 48/52 · mc=${mc} f=${flips}`, tone: 'NEUTRAL' };
}

export interface StrictCBCFailedCloseBreak {
    readonly id: string;
    readonly kind: 'CLOSE_BELOW_HL' | 'CLOSE_ABOVE_LH';
    readonly barIndex: number;
    readonly timestamp: number;
    readonly closePrice: number;
    readonly brokenExtremePx: number;
    readonly targetExtremePx: number | null;
    readonly pctGolden: number; // 82 for HL_DOWN, 79 for LH_UP
    readonly pct24h: number;    // 73 for HL_DOWN, 72 for LH_UP
}

export interface StrictCBCWaveConfig {
    readonly symbol: string;
    readonly timeframe: string;
    readonly baseIntervalMs: number;
    readonly zoneIntervalMs: number;
    readonly expectedBarsPerBucket: number;
    readonly isHTF: boolean;
    readonly largeCandleSplit: ChronosLargeCandleSplitMode;
    readonly sweepLabelMode: StrictCBCSweepLabelMode;
}

interface StrictCBCWaveFormingBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly peakTime: number;
    readonly troughTime: number;
    readonly barCount: number;
}

export interface StrictCBCWaveTeacherState {
    readonly cbcState: StrictCBCState | null;
    readonly prevPivot: StrictZigZagPivot | null;
    readonly subIdx: number;
    readonly resetPending: boolean;
    readonly phaseHighChartBar: number;
    readonly phaseLowChartBar: number;
    readonly phaseHighTime: number;
    readonly phaseLowTime: number;
    readonly phaseHighClose: number;
    readonly phaseLowClose: number;
    readonly prevTimestamp: number | null;
    readonly formingBucket: StrictCBCWaveFormingBucket | null;
    readonly eventSeq: number;
    readonly waveState: StrictCBCWaveLabelerState;
    readonly atrState: ATRPeriodState | null;
    readonly vcsState: VolumeCandleSizeState | null;
    readonly exhaustState: ExhaustionPeriodState | null;
    readonly cvdProxyState: CVDProxyState | null;
    readonly closeHistory: readonly number[];
    readonly prevClose: number | null;
    readonly m1CbcState: StrictCBCState | null;
    readonly m1PrevPivot: StrictZigZagPivot | null;
    readonly m1SubIdx: number;
    readonly m1ResetPending: boolean;
    readonly m1PhaseHighClose: number;
    readonly m1PhaseLowClose: number;
    readonly m1WaveState: StrictCBCWaveLabelerState;
    readonly m1LegPivots: number;
    readonly m1LegMssFlips: number;
    readonly m1LegMacSweepsBull: number;
    readonly m1LegMacSweepsBear: number;
    readonly m1LegMicSweeps: number;
    readonly m1LegHlCount: number;
    readonly m1LegLhCount: number;
    readonly m1LegBrkTotal: number;
    readonly m1LegBrkBody: number;
}

export interface StrictCBCWaveTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly waveMode: StrictCBCWaveMode;
    readonly waveLabel: string;
    readonly inRange: boolean;
    readonly rangeResolutionState: StrictCBCRangeResolutionState;
    readonly twoWaySweepProb?: number | null;
    readonly microPivotCount: number;
    readonly microFlipCount: number;
    readonly atr14: number;
    readonly vcsRatio360?: number | null;
    readonly dirEff10?: number | null;
    readonly exhaust14?: number | null;
    readonly rawCvd20Ratio?: number | null;
    readonly cvdDiv30Dir?: 1 | -1 | 0 | null;
    readonly cvdDiv60Dir?: 1 | -1 | 0 | null;
    readonly m1Mode?: StrictCBCWaveMode | null;
    readonly m1InRange?: boolean | null;
    readonly m1LegPivots?: number | null;
    readonly m1LegMssFlips?: number | null;
    readonly m1LegMacSweepsBull?: number | null;
    readonly m1LegMacSweepsBear?: number | null;
    readonly m1LegMicSweeps?: number | null;
    readonly m1LegHlCount?: number | null;
    readonly m1LegLhCount?: number | null;
    readonly m1LegBodyCloseRatio?: number | null;
    readonly rangeTop: number | null;
    readonly rangeBot: number | null;
    readonly prevLegFib50: number | null;
    readonly fib50StartSnapshot: { readonly barIndex: number } | null;
    readonly fib50RefLabel: string;
    readonly macroExtRatio: number | null;
    readonly macroExtZone: StrictCBCMacroExtZone;
    readonly evKind?: StrictCBCWaveEvKind | null;
    readonly bodyClosedPastRef?: boolean | null;
    readonly isWickRejection?: boolean;
    readonly wickRevPct?: number | null;
    readonly failedExtremeKind?: StrictCBCFailedExtremeKind | null;
    readonly failedExtremeBouncePct?: number | null;
    readonly failedExtremeTargetPx?: number | null;
    readonly failedTargetSnapshot?: { readonly barIndex: number } | null;
    readonly failedTargetPx?: number | null;
    readonly failedSweepKind?: 'MAC_HL' | 'MAC_LH' | null;
    readonly failedCloseBreakOnBar?: StrictCBCFailedCloseBreak | null;
    readonly failedExtremeSnapshot?: { readonly barIndex: number } | null;
    readonly failedExtremePx?: number | null;
    readonly failedPriorExtremePx?: number | null;
    readonly failedCloseAlerted?: boolean;
    readonly confirmedWaveEvent: string;
    readonly isSweepEvent: boolean;
    readonly confirmedPivotsOnBar: readonly StrictZigZagPivot[];
    readonly waveNodesOnBar: readonly StrictCBCWaveNode[];
    readonly macroRefAnnotationsOnBar: readonly StrictCBCMacroRefAnnotation[];
    readonly activePivotSnapshot: {
        readonly barIndex: number;
        readonly price: number;
        readonly type: 'high' | 'low';
    } | null;
}

const WAVE_MODE_NONE = 0;
const WAVE_MODE_TREND_BULL = 1;
const WAVE_MODE_TREND_BEAR = 2;
const WAVE_MODE_RANGE_BULL = 3;
const WAVE_MODE_RANGE_BEAR = 4;

const EXT_ZONE_NONE = 0;
const EXT_ZONE_SUB = 1;
const EXT_ZONE_DEEP = 2;
const EXT_ZONE_SHALLOW = 3;

const RES_STATE_NONE = 0;
const RES_STATE_PENDING = 1;
const RES_STATE_CONFIRMED_SWEEP = 2;
const RES_STATE_CONFIRMED_CONT = 3;

const FAILED_EXT_NONE = 0;
const FAILED_EXT_MAC_HL = 1;
const FAILED_EXT_MAC_LH = 2;
const FAILED_EXT_MIC_HL = 3;
const FAILED_EXT_MIC_LH = 4;

const CLOSE_BREAK_NONE = 0;
const CLOSE_BREAK_BELOW_HL = 1;
const CLOSE_BREAK_ABOVE_LH = 2;

function encodeFailedExtremeKind(kind: StrictCBCFailedExtremeKind | null | undefined): number {
    switch (kind) {
        case 'MAC_HL': return FAILED_EXT_MAC_HL;
        case 'MAC_LH': return FAILED_EXT_MAC_LH;
        case 'MIC_HL': return FAILED_EXT_MIC_HL;
        case 'MIC_LH': return FAILED_EXT_MIC_LH;
        default: return FAILED_EXT_NONE;
    }
}

function decodeFailedExtremeKind(code: number): StrictCBCFailedExtremeKind | null {
    switch (code) {
        case FAILED_EXT_MAC_HL: return 'MAC_HL';
        case FAILED_EXT_MAC_LH: return 'MAC_LH';
        case FAILED_EXT_MIC_HL: return 'MIC_HL';
        case FAILED_EXT_MIC_LH: return 'MIC_LH';
        default: return null;
    }
}

const ATR_PERIOD = 14;
const VCS_PERIOD = 360;
const EXHAUST_PERIOD = 14;
const DIR_EFF_PERIOD = 10;

export function computeDirectionalEfficiency10(closes: readonly number[]): number | null {
    if (closes.length < DIR_EFF_PERIOD + 1) return null;
    const start = closes.length - (DIR_EFF_PERIOD + 1);
    const net = Math.abs(closes[closes.length - 1] - closes[start]);
    let path = 0;
    for (let k = start + 1; k < closes.length; k++) {
        const diff = Math.abs(closes[k] - closes[k - 1]);
        if (!Number.isFinite(diff)) return null;
        path += diff;
    }
    if (!Number.isFinite(net) || !Number.isFinite(path)) return null;
    if (path === 0) return 0;
    const ratio = net / path;
    return Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : null;
}

function encodeRangeResolutionState(state: StrictCBCRangeResolutionState): number {
    switch (state) {
        case 'PENDING_SWEEP_OR_CONT': return RES_STATE_PENDING;
        case 'CONFIRMED_SWEEP': return RES_STATE_CONFIRMED_SWEEP;
        case 'CONFIRMED_CONT': return RES_STATE_CONFIRMED_CONT;
        case 'NONE':
        default:
            return RES_STATE_NONE;
    }
}

function decodeRangeResolutionState(code: number): StrictCBCRangeResolutionState {
    switch (code) {
        case RES_STATE_PENDING: return 'PENDING_SWEEP_OR_CONT';
        case RES_STATE_CONFIRMED_SWEEP: return 'CONFIRMED_SWEEP';
        case RES_STATE_CONFIRMED_CONT: return 'CONFIRMED_CONT';
        default: return 'NONE';
    }
}

export function getUtcSessionTag(timestampMs: number): 'GOLDEN' | 'LDN' | 'OFF' {
    const hr = new Date(timestampMs).getUTCHours();
    if (hr >= 10 && hr < 16) return 'GOLDEN';
    if (hr >= 7 && hr < 10) return 'LDN';
    return 'OFF';
}

export function passesSweepSessionFilter(
    timestampMs: number,
    filter: StrictCBCWaveSessionFilter
): boolean {
    if (filter === 'All 24h') return true;
    const hr = new Date(timestampMs).getUTCHours();
    if (filter === 'GOLDEN (10-16 UTC)') return hr >= 10 && hr < 16;
    // 'LDN+OVLP (07-16 UTC)'
    return hr >= 7 && hr < 16;
}

export type StrictCBCGoldenHighlightRule =
    | 'Golden 1 & 2 (Session + VCS>=0.85)'
    | 'Golden 1 Only (10-16U + VCS)'
    | 'Golden 2 Only (07-16U + VCS + E5a)'
    | 'Session Time Only (10-16U)';

export type StrictCBCGoldenTier = 'NONE' | 'G1' | 'G2';

export function classifyStrictCBCGoldenTier(
    trade: {
        readonly sessionTag: 'GOLDEN' | 'LDN' | 'OFF';
        readonly vcsRatio360: number | null;
        readonly microAligned: boolean;
    },
    rule: StrictCBCGoldenHighlightRule = 'Golden 1 & 2 (Session + VCS>=0.85)'
): StrictCBCGoldenTier {
    if (rule === 'Session Time Only (10-16U)') {
        return trade.sessionTag === 'GOLDEN' ? 'G1' : 'NONE';
    }
    const vcsPass = trade.vcsRatio360 === null ? true : trade.vcsRatio360 >= 0.85;
    const isGolden1 = trade.sessionTag === 'GOLDEN' && vcsPass;
    const isGolden2 = (trade.sessionTag === 'GOLDEN' || trade.sessionTag === 'LDN') && vcsPass && Boolean(trade.microAligned);

    if (rule === 'Golden 1 Only (10-16U + VCS)') {
        return isGolden1 ? 'G1' : 'NONE';
    }
    if (rule === 'Golden 2 Only (07-16U + VCS + E5a)') {
        return isGolden2 ? 'G2' : 'NONE';
    }
    if (isGolden2) return 'G2';
    if (isGolden1) return 'G1';
    return 'NONE';
}

interface PendingMacroSweepSignal {
    readonly sweepId: string;
    readonly setupKind: StrictCBCWaveSetupKind;
    readonly dir: 1 | -1;
    readonly waveLabel: string;
    readonly signalBar: number;
    readonly signalTime: number;
    readonly atr14: number;
    readonly sessionTag: 'GOLDEN' | 'LDN' | 'OFF';
    readonly isGolden: boolean;
    readonly microAligned: boolean;
    readonly vcsRatio360: number | null;
    readonly dirEff10: number | null;
    readonly dirExhaust14: number | null;
    readonly dirCvd20: number | null;
    readonly qualityScore: number;
    readonly microPivotCount: number;
    readonly microFlipCount: number;
    readonly extRatio: number | null;
    readonly extZone: StrictCBCMacroExtZone;
}

interface OpenMacroSweepTrade {
    id: string;
    sweepId: string;
    setupKind: StrictCBCWaveSetupKind;
    dir: 1 | -1;
    waveLabel: string;
    signalBar: number;
    signalTime: number;
    entryBar: number;
    entryTime: number;
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    bePrice: number;
    stopDist: number;
    slPct: number;
    feeR: number;
    atr14: number;
    beArmed: boolean;
    beArmedBar: number;
    pendingInvExit: boolean;
    sessionTag: 'GOLDEN' | 'LDN' | 'OFF';
    isGolden: boolean;
    microAligned: boolean;
    vcsRatio360: number | null;
    dirEff10: number | null;
    dirExhaust14: number | null;
    dirCvd20: number | null;
    qualityScore: number;
    microPivotCount: number;
    microFlipCount: number;
    extRatio: number | null;
    extZone: StrictCBCMacroExtZone;
    mfeR: number;
    maeR: number;
}

export function computeMacroSweepTradeSummary(
    activeTrades: readonly StrictCBCWaveActiveTrade[],
    historyTrades: readonly StrictCBCWaveHistoryTrade[],
    filteredBy1mIndicatorsCount = 0,
    filteredByMinSlCount = 0
): StrictCBCWaveTradeSummary {
    const totalTrades = historyTrades.length;
    let wins = 0;
    let breakevens = 0;
    let losses = 0;
    let grossWinR = 0;
    let grossLossR = 0;
    let totalNetR = 0;
    let peakR = 0;
    let maxDrawdownR = 0;

    for (let i = 0; i < historyTrades.length; i++) {
        const t = historyTrades[i];
        totalNetR += t.realizedR;
        if (totalNetR > peakR) peakR = totalNetR;
        const dd = peakR - totalNetR;
        if (dd > maxDrawdownR) maxDrawdownR = dd;

        if (t.status === 'BE_HIT') {
            breakevens += 1;
        } else if (t.realizedR > 0) {
            wins += 1;
            grossWinR += t.realizedR;
        } else if (t.realizedR < 0) {
            losses += 1;
            grossLossR += Math.abs(t.realizedR);
        } else {
            breakevens += 1;
        }
    }

    const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
    const profitFactor = grossLossR > 0 ? grossWinR / grossLossR : (grossWinR > 0 ? Infinity : 0);

    return {
        totalTrades,
        wins,
        breakevens,
        losses,
        winRate,
        profitFactor,
        totalNetR,
        activeCount: activeTrades.length,
        maxDrawdownR,
        filteredBy1mIndicatorsCount,
        filteredByMinSlCount
    };
}

export function stepMacroSweepTrades(
    data: ArrayLike<number>,
    telemetryRows: readonly StrictCBCWaveTelemetry[],
    baseIntervalMs: number,
    config: StrictCBCWaveTradeConfig
): {
    readonly activeTrades: StrictCBCWaveActiveTrade[];
    readonly historyTrades: StrictCBCWaveHistoryTrade[];
    readonly summary: StrictCBCWaveTradeSummary;
} {
    const barCount = Math.min(Math.floor(data.length / 6), telemetryRows.length);
    const activeTrades: StrictCBCWaveActiveTrade[] = [];
    const historyTrades: StrictCBCWaveHistoryTrade[] = [];

    if (barCount <= 0) {
        return {
            activeTrades,
            historyTrades,
            summary: computeMacroSweepTradeSummary(activeTrades, historyTrades)
        };
    }

    const slAtrMult = Math.max(0.1, Number.isFinite(config.slAtrMult) ? config.slAtrMult : 1.5);
    const tpRMult = Math.max(0.1, Number.isFinite(config.tpRMult) ? config.tpRMult : 3.0);
    const beTriggerR = Math.max(0, Number.isFinite(config.beTriggerR) ? config.beTriggerR : 1.25);
    const feeCostR = Math.max(0, Number.isFinite(config.feeCostR) ? config.feeCostR : 0.05);
    const minSlPct = Math.max(0, Number.isFinite(config.minSlPct ?? 0) ? (config.minSlPct ?? 0) : 0);
    const roundTripFeePct = Math.max(0, Number.isFinite(config.roundTripFeePct ?? 0) ? (config.roundTripFeePct ?? 0) : 0);
    const minVcsRatio360 = Math.max(0, Number.isFinite(config.minVcsRatio360 ?? 0) ? (config.minVcsRatio360 ?? 0) : 0);
    const maxDirEff10 = Math.max(0, Number.isFinite(config.maxDirEff10 ?? 0) ? (config.maxDirEff10 ?? 0) : 0);
    const legacyMaxDirExhaust14 = Math.max(0, Number.isFinite(config.maxDirExhaust14 ?? 0) ? (config.maxDirExhaust14 ?? 0) : 0);
    const exhaustFilterMode: StrictCBCWaveExhaustFilterMode | 'LEGACY_NUM' = config.exhaustFilterMode !== undefined
        ? config.exhaustFilterMode
        : (legacyMaxDirExhaust14 > 0 ? 'LEGACY_NUM' : 'Off');
    const cvdFilterMode: StrictCBCWaveCvdFilterMode = config.cvdFilterMode !== undefined
        ? config.cvdFilterMode
        : (config.requireUnchasedCvd20 ? 'Unchased 20m <= 0 (PF 1.97)' : 'Off');
    const riskDollars = Math.max(0, (config.accountBalance || 10000) * ((config.riskPct || 1.0) / 100));
    const isFixedMode = config.exitMode === 'Fixed 3.0R + BE@1.25R';

    let openTrade: OpenMacroSweepTrade | null = null;
    let pendingSignal: PendingMacroSweepSignal | null = null;
    let tradeSeq = 0;
    let filteredBy1mIndicatorsCount = 0;
    let filteredByMinSlCount = 0;

    const finalizeTrade = (
        trade: OpenMacroSweepTrade,
        exitBarIndex: number,
        exitTime: number,
        exitPrice: number,
        status: Exclude<StrictCBCWaveTradeStatus, 'ACTIVE'>
    ) => {
        const grossR = trade.dir === 1
            ? (exitPrice - trade.entryPrice) / trade.stopDist
            : (trade.entryPrice - exitPrice) / trade.stopDist;
        const realizedR = grossR - trade.feeR;
        historyTrades.push({
            id: trade.id,
            sweepId: trade.sweepId,
            setupKind: trade.setupKind,
            dir: trade.dir,
            waveLabel: trade.waveLabel,
            signalBar: trade.signalBar,
            signalTime: trade.signalTime,
            entryBar: trade.entryBar,
            entryTime: trade.entryTime,
            entryPrice: trade.entryPrice,
            exitBarIndex,
            exitTime,
            exitPrice,
            slPrice: trade.slPrice,
            tpPrice: trade.tpPrice,
            bePrice: trade.bePrice,
            stopDist: trade.stopDist,
            slPct: trade.slPct,
            feeR: trade.feeR,
            atr14: trade.atr14,
            beArmed: trade.beArmed,
            status,
            grossR,
            realizedR,
            pnlDollars: realizedR * riskDollars,
            sessionTag: trade.sessionTag,
            isGolden: trade.isGolden,
            microAligned: trade.microAligned,
            vcsRatio360: trade.vcsRatio360,
            dirEff10: trade.dirEff10,
            dirExhaust14: trade.dirExhaust14,
            dirCvd20: trade.dirCvd20,
            qualityScore: trade.qualityScore,
            microPivotCount: trade.microPivotCount,
            microFlipCount: trade.microFlipCount,
            extRatio: trade.extRatio,
            extZone: trade.extZone,
            mfeR: trade.mfeR,
            maeR: trade.maeR
        });
    };

    for (let i = 0; i < barCount; i++) {
        const off = i * 6;
        const time = data[off];
        const openPx = data[off + 1];
        const highPx = data[off + 2];
        const lowPx = data[off + 3];
        const closePx = data[off + 4];
        const row = telemetryRows[i];

        const hasGap = i > 0 && baseIntervalMs > 0 && (time - data[(i - 1) * 6]) > baseIntervalMs;
        if (hasGap) {
            if (openTrade !== null) {
                const prevOff = (i - 1) * 6;
                finalizeTrade(openTrade, i - 1, data[prevOff], data[prevOff + 4], 'GAP_RESET');
                openTrade = null;
            }
            pendingSignal = null;
        }

        // Open queued E3_DIAMOND_F entry at bar i open (next bar after confirmation)
        if (openTrade === null && pendingSignal !== null) {
            const stopDist = pendingSignal.atr14 * slAtrMult;
            if (Number.isFinite(openPx) && Number.isFinite(stopDist) && stopDist > 0) {
                const slPct = openPx > 0 ? (stopDist / openPx) * 100 : 0;
                if (minSlPct > 0 && slPct < minSlPct) {
                    filteredByMinSlCount += 1;
                } else {
                    const tradeFeeR = roundTripFeePct > 0 && openPx > 0
                        ? ((roundTripFeePct / 100) * openPx) / stopDist
                        : feeCostR;
                    tradeSeq += 1;
                    const dir = pendingSignal.dir;
                    openTrade = {
                        id: `msw_${tradeSeq}_${pendingSignal.signalBar}`,
                        sweepId: pendingSignal.sweepId,
                        setupKind: pendingSignal.setupKind,
                        dir,
                        waveLabel: pendingSignal.waveLabel,
                        signalBar: pendingSignal.signalBar,
                        signalTime: pendingSignal.signalTime,
                        entryBar: i,
                        entryTime: time,
                        entryPrice: openPx,
                        slPrice: dir === 1 ? openPx - stopDist : openPx + stopDist,
                        tpPrice: dir === 1 ? openPx + stopDist * tpRMult : openPx - stopDist * tpRMult,
                        bePrice: dir === 1 ? openPx + stopDist * tradeFeeR : openPx - stopDist * tradeFeeR,
                        stopDist,
                        slPct,
                        feeR: tradeFeeR,
                        atr14: pendingSignal.atr14,
                        beArmed: false,
                        beArmedBar: -1,
                        pendingInvExit: false,
                        sessionTag: pendingSignal.sessionTag,
                        isGolden: pendingSignal.isGolden,
                        microAligned: pendingSignal.microAligned,
                        vcsRatio360: pendingSignal.vcsRatio360,
                        dirEff10: pendingSignal.dirEff10,
                        dirExhaust14: pendingSignal.dirExhaust14,
                        dirCvd20: pendingSignal.dirCvd20,
                        qualityScore: pendingSignal.qualityScore,
                        microPivotCount: pendingSignal.microPivotCount,
                        microFlipCount: pendingSignal.microFlipCount,
                        extRatio: pendingSignal.extRatio,
                        extZone: pendingSignal.extZone,
                        mfeR: 0,
                        maeR: 0
                    };
                }
            }
            pendingSignal = null;
        }

        // Manage active trade causally on bar i
        if (openTrade !== null) {
            const t = openTrade;
            const favPx = t.dir === 1 ? highPx - t.entryPrice : t.entryPrice - lowPx;
            const advPx = t.dir === 1 ? lowPx - t.entryPrice : t.entryPrice - highPx;
            const barMfeR = favPx / t.stopDist;
            const barMaeR = advPx / t.stopDist;
            if (barMfeR > t.mfeR) t.mfeR = barMfeR;
            if (barMaeR < t.maeR) t.maeR = barMaeR;

            if (isFixedMode) {
                const activeStop = t.beArmed ? t.bePrice : t.slPrice;
                const stopStatus: Exclude<StrictCBCWaveTradeStatus, 'ACTIVE'> = t.beArmed ? 'BE_HIT' : 'SL_HIT';

                // 1) Open-gap precedence
                if (t.dir === 1) {
                    if (openPx <= activeStop) {
                        finalizeTrade(t, i, time, openPx, stopStatus);
                        openTrade = null;
                    } else if (openPx >= t.tpPrice) {
                        finalizeTrade(t, i, time, openPx, 'TP_HIT');
                        openTrade = null;
                    }
                } else {
                    if (openPx >= activeStop) {
                        finalizeTrade(t, i, time, openPx, stopStatus);
                        openTrade = null;
                    } else if (openPx <= t.tpPrice) {
                        finalizeTrade(t, i, time, openPx, 'TP_HIT');
                        openTrade = null;
                    }
                }

                // 2) Intrabar SL/BE before TP
                if (openTrade !== null) {
                    if (t.dir === 1) {
                        if (lowPx <= activeStop) {
                            finalizeTrade(t, i, time, activeStop, stopStatus);
                            openTrade = null;
                        } else if (highPx >= t.tpPrice) {
                            finalizeTrade(t, i, time, t.tpPrice, 'TP_HIT');
                            openTrade = null;
                        }
                    } else {
                        if (highPx >= activeStop) {
                            finalizeTrade(t, i, time, activeStop, stopStatus);
                            openTrade = null;
                        } else if (lowPx <= t.tpPrice) {
                            finalizeTrade(t, i, time, t.tpPrice, 'TP_HIT');
                            openTrade = null;
                        }
                    }
                }

                // 3) End-of-bar STRICT close-confirmed BE arming (effective from bar i + 1)
                if (openTrade !== null && !t.beArmed && beTriggerR > 0) {
                    const closeR = t.dir === 1
                        ? (closePx - t.entryPrice) / t.stopDist
                        : (t.entryPrice - closePx) / t.stopDist;
                    if (closeR >= beTriggerR) {
                        t.beArmed = true;
                        t.beArmedBar = i;
                    }
                }
            } else {
                // 'Inverse Pivot + 1.5xATR SL' mode
                if (t.pendingInvExit) {
                    finalizeTrade(t, i, time, openPx, 'INV_PIVOT_EXIT');
                    openTrade = null;
                } else if (
                    (t.dir === 1 && openPx <= t.slPrice) ||
                    (t.dir === -1 && openPx >= t.slPrice)
                ) {
                    finalizeTrade(t, i, time, openPx, 'SL_HIT');
                    openTrade = null;
                } else if (
                    (t.dir === 1 && lowPx <= t.slPrice) ||
                    (t.dir === -1 && highPx >= t.slPrice)
                ) {
                    finalizeTrade(t, i, time, t.slPrice, 'SL_HIT');
                    openTrade = null;
                } else {
                    // Check for opposite confirmed StrictCBC pivot to exit at next bar open
                    const targetOppType = t.dir === 1 ? 'high' : 'low';
                    for (let p = 0; p < row.confirmedPivotsOnBar.length; p++) {
                        if (row.confirmedPivotsOnBar[p].type === targetOppType) {
                            t.pendingInvExit = true;
                            break;
                        }
                    }
                }
            }
        }

        // Queue new confirmed Portfolio #3 signal if flat and no signal pending
        if (openTrade === null && pendingSignal === null && row.waveNodesOnBar.length > 0) {
            const enableEPlusWickFade = Boolean(config.enableEPlusWickFade);
            const enableMicFlipBody = Boolean(config.enableMicFlipBody);
            for (let w = row.waveNodesOnBar.length - 1; w >= 0; w--) {
                const n = row.waveNodesOnBar[w];
                const isMacroSweep = Boolean(n.isMacroSweep && (n.macroSweepDir === 1 || n.macroSweepDir === -1));
                const isEPlusWickFade =
                    enableEPlusWickFade &&
                    n.evKind === 'MAC_BRK' &&
                    n.bodyClosedPastRef === false &&
                    n.label.replace(/^-/, '').toUpperCase() !== 'C';
                const isMicFlipBody =
                    enableMicFlipBody &&
                    n.evKind === 'MIC_FLIP' &&
                    n.bodyClosedPastRef === true;

                if (!isMacroSweep && !isEPlusWickFade && !isMicFlipBody) continue;

                const flips = n.microFlipCount ?? row.microFlipCount;
                const mc = n.microPivotCount ?? row.microPivotCount;
                if (row.atr14 <= 0 || !Number.isFinite(row.atr14)) break;
                if (!passesSweepSessionFilter(row.timestamp, config.sweepSessionFilter)) break;
                const vcsVal = row.vcsRatio360 ?? null;
                const dirEffVal = row.dirEff10 ?? null;
                // Do NOT silently reject trades on non-1m charts where vcsRatio360 is null
                if (
                    (minVcsRatio360 > 0 && vcsVal !== null && vcsVal < minVcsRatio360) ||
                    (maxDirEff10 > 0 && dirEffVal !== null && dirEffVal > maxDirEff10)
                ) {
                    const blockedByMacroStruct =
                        isMacroSweep &&
                        ((config.onlyZeroMicroFlips && flips !== 0) || (config.onlyMicroAligned && !n.microAligned));
                    if (!blockedByMacroStruct) {
                        filteredBy1mIndicatorsCount += 1;
                    }
                    break;
                }
                const sessionTag = getUtcSessionTag(row.timestamp);

                let setupKind: StrictCBCWaveSetupKind | null = null;
                let dir: 1 | -1 | null = null;

                if (isMacroSweep) {
                    if (config.onlyZeroMicroFlips && flips !== 0) break;
                    if (config.onlyMicroAligned && !n.microAligned) break;
                    setupKind = 'MACRO_SWEEP';
                    dir = n.macroSweepDir as 1 | -1;
                } else if (isEPlusWickFade) {
                    setupKind = 'E_PLUS_WICK_FADE';
                    dir = n.type === 'low' ? 1 : -1;
                } else if (isMicFlipBody) {
                    setupKind = 'MIC_FLIP_BODY';
                    dir = n.type === 'high' ? 1 : -1;
                }

                if (setupKind === null || dir === null) continue;

                const dirExhaust14 = row.exhaust14 !== undefined && row.exhaust14 !== null && Number.isFinite(row.exhaust14)
                    ? dir * row.exhaust14
                    : null;
                const dirCvd20 = row.rawCvd20Ratio !== undefined && row.rawCvd20Ratio !== null && Number.isFinite(row.rawCvd20Ratio)
                    ? dir * row.rawCvd20Ratio
                    : null;
                const cvdDiv30Dir = row.cvdDiv30Dir !== undefined && row.cvdDiv30Dir !== null ? row.cvdDiv30Dir : null;
                const cvdDiv60Dir = row.cvdDiv60Dir !== undefined && row.cvdDiv60Dir !== null ? row.cvdDiv60Dir : null;
                // Do NOT silently reject trades on non-1m charts where exhaust14 / CVD fields are null
                if (
                    (exhaustFilterMode === '<= 85 (PF 1.93, +306R)' && dirExhaust14 !== null && dirExhaust14 > 85) ||
                    (exhaustFilterMode === '<= 0 (PF 1.95)' && dirExhaust14 !== null && dirExhaust14 > 0) ||
                    (exhaustFilterMode === 'LEGACY_NUM' && dirExhaust14 !== null && dirExhaust14 > legacyMaxDirExhaust14) ||
                    (cvdFilterMode === 'Unchased 20m <= 0 (PF 1.97)' && dirCvd20 !== null && dirCvd20 > 0) ||
                    (cvdFilterMode === 'Absorb Div 30m (PF 2.14)' && cvdDiv30Dir !== null && cvdDiv30Dir !== dir) ||
                    (cvdFilterMode === 'Absorb Div 60m (PF 1.95)' && cvdDiv60Dir !== null && cvdDiv60Dir !== dir)
                ) {
                    filteredBy1mIndicatorsCount += 1;
                    continue;
                }

                const qualityScore =
                    (vcsVal === null || vcsVal >= 0.85 ? 1 : 0) +
                    (dirExhaust14 !== null && dirExhaust14 <= 85 ? 1 : 0) +
                    (dirCvd20 !== null && dirCvd20 <= 0 ? 1 : 0);

                pendingSignal = {
                    sweepId: `${setupKind}_${row.timestamp}_${n.id}_${dir}`,
                    setupKind,
                    dir,
                    waveLabel: n.label,
                    signalBar: i,
                    signalTime: row.timestamp,
                    atr14: row.atr14,
                    sessionTag,
                    isGolden: sessionTag === 'GOLDEN',
                    microAligned: Boolean(n.microAligned),
                    vcsRatio360: vcsVal,
                    dirEff10: dirEffVal,
                    dirExhaust14,
                    dirCvd20,
                    qualityScore,
                    microPivotCount: mc,
                    microFlipCount: flips,
                    extRatio: n.extRatio ?? row.macroExtRatio ?? null,
                    extZone: n.extZone ?? row.macroExtZone ?? 'NONE'
                };
                break;
            }
        }
    }

    const lastIdx = barCount - 1;
    const lastClose = data[lastIdx * 6 + 4];
    const lastTime = data[lastIdx * 6];

    if (openTrade !== null) {
        const unrealizedR = openTrade.dir === 1
            ? (lastClose - openTrade.entryPrice) / openTrade.stopDist
            : (openTrade.entryPrice - lastClose) / openTrade.stopDist;
        activeTrades.push({
            id: openTrade.id,
            sweepId: openTrade.sweepId,
            setupKind: openTrade.setupKind,
            dir: openTrade.dir,
            waveLabel: openTrade.waveLabel,
            signalBar: openTrade.signalBar,
            signalTime: openTrade.signalTime,
            entryBar: openTrade.entryBar,
            entryTime: openTrade.entryTime,
            entryPrice: openTrade.entryPrice,
            slPrice: openTrade.slPrice,
            tpPrice: openTrade.tpPrice,
            bePrice: openTrade.bePrice,
            stopDist: openTrade.stopDist,
            slPct: openTrade.slPct,
            feeR: openTrade.feeR,
            atr14: openTrade.atr14,
            beArmed: openTrade.beArmed,
            beArmedBar: openTrade.beArmedBar,
            isPendingEntry: false,
            sessionTag: openTrade.sessionTag,
            isGolden: openTrade.isGolden,
            microAligned: openTrade.microAligned,
            vcsRatio360: openTrade.vcsRatio360,
            dirEff10: openTrade.dirEff10,
            dirExhaust14: openTrade.dirExhaust14,
            dirCvd20: openTrade.dirCvd20,
            qualityScore: openTrade.qualityScore,
            microPivotCount: openTrade.microPivotCount,
            microFlipCount: openTrade.microFlipCount,
            extRatio: openTrade.extRatio,
            extZone: openTrade.extZone,
            unrealizedR,
            mfeR: openTrade.mfeR,
            maeR: openTrade.maeR
        });
    } else if (pendingSignal !== null) {
        const stopDist = pendingSignal.atr14 * slAtrMult;
        if (Number.isFinite(lastClose) && Number.isFinite(stopDist) && stopDist > 0) {
            const slPct = lastClose > 0 ? (stopDist / lastClose) * 100 : 0;
            if (!(minSlPct > 0 && slPct < minSlPct)) {
                const tradeFeeR = roundTripFeePct > 0 && lastClose > 0
                    ? ((roundTripFeePct / 100) * lastClose) / stopDist
                    : feeCostR;
                const dir = pendingSignal.dir;
                activeTrades.push({
                    id: `pending_${pendingSignal.signalBar}`,
                    sweepId: pendingSignal.sweepId,
                    setupKind: pendingSignal.setupKind,
                    dir,
                    waveLabel: pendingSignal.waveLabel,
                    signalBar: pendingSignal.signalBar,
                    signalTime: pendingSignal.signalTime,
                    entryBar: lastIdx,
                    entryTime: lastTime,
                    entryPrice: lastClose,
                    slPrice: dir === 1 ? lastClose - stopDist : lastClose + stopDist,
                    tpPrice: dir === 1 ? lastClose + stopDist * tpRMult : lastClose - stopDist * tpRMult,
                    bePrice: dir === 1 ? lastClose + stopDist * tradeFeeR : lastClose - stopDist * tradeFeeR,
                    stopDist,
                    slPct,
                    feeR: tradeFeeR,
                    atr14: pendingSignal.atr14,
                    beArmed: false,
                    beArmedBar: -1,
                    isPendingEntry: true,
                    sessionTag: pendingSignal.sessionTag,
                    isGolden: pendingSignal.isGolden,
                    microAligned: pendingSignal.microAligned,
                    vcsRatio360: pendingSignal.vcsRatio360,
                    dirEff10: pendingSignal.dirEff10,
                    dirExhaust14: pendingSignal.dirExhaust14,
                    dirCvd20: pendingSignal.dirCvd20,
                    qualityScore: pendingSignal.qualityScore,
                    microPivotCount: pendingSignal.microPivotCount,
                    microFlipCount: pendingSignal.microFlipCount,
                    extRatio: pendingSignal.extRatio,
                    extZone: pendingSignal.extZone,
                    unrealizedR: 0,
                    mfeR: 0,
                    maeR: 0
                });
            }
        }
    }

    return {
        activeTrades,
        historyTrades,
        summary: computeMacroSweepTradeSummary(activeTrades, historyTrades, filteredBy1mIndicatorsCount, filteredByMinSlCount)
    };
}

export function exportMacroSweepJournalMarkdown(
    symbol: string,
    activeTrades: readonly StrictCBCWaveActiveTrade[],
    historyTrades: readonly StrictCBCWaveHistoryTrade[],
    summary: StrictCBCWaveTradeSummary,
    config: StrictCBCWaveTradeConfig
): string {
    const pfStr = Number.isFinite(summary.profitFactor) ? summary.profitFactor.toFixed(2) : '∞';
    const fmtPx = (p: number) => (Number.isFinite(p) ? (p >= 10 ? p.toFixed(2) : p.toPrecision(5)) : '—');
    const fmtTime = (ms: number) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '—');
    const fmtOpt = (v: number | null) => (v !== null && Number.isFinite(v) ? v.toFixed(2) : 'N/A');
    const fmtSess = (t: { setupKind?: StrictCBCWaveSetupKind; isGolden: boolean; sessionTag: 'GOLDEN' | 'LDN' | 'OFF'; vcsRatio360: number | null; microAligned?: boolean }) => {
        if (t.setupKind === 'E_PLUS_WICK_FADE') return `${t.sessionTag} EW★`;
        if (t.setupKind === 'MIC_FLIP_BODY') return `${t.sessionTag} MF★`;
        const tier = classifyStrictCBCGoldenTier(
            { sessionTag: t.sessionTag, vcsRatio360: t.vcsRatio360, microAligned: Boolean(t.microAligned) },
            'Golden 1 & 2 (Session + VCS>=0.85)'
        );
        if (tier === 'G2') return `${t.sessionTag} G2★★`;
        if (tier === 'G1') return `${t.sessionTag} G1★`;
        return t.sessionTag;
    };
    const minVcs = config.minVcsRatio360 ?? 0;
    const maxDe = config.maxDirEff10 ?? 0;
    const exModeLabel = config.exhaustFilterMode !== undefined
        ? config.exhaustFilterMode
        : ((config.maxDirExhaust14 ?? 0) > 0 ? `<= ${(config.maxDirExhaust14 ?? 0).toFixed(0)}` : 'Off');
    const cvdModeLabel = config.cvdFilterMode !== undefined
        ? config.cvdFilterMode
        : (config.requireUnchasedCvd20 ? 'Unchased 20m <= 0 (PF 1.97)' : 'Off');
    const presetLabel = config.indicatorFilterPreset ?? (
        minVcs <= 0 && maxDe <= 0 && exModeLabel === 'Off' && cvdModeLabel === 'Off' ? 'Off' : 'Custom'
    );
    const fmtEx14 = (v: number | null | undefined) => (v !== undefined && v !== null && Number.isFinite(v) ? v.toFixed(0) : 'N/A');
    const fmtCvd = (v: number | null | undefined) => (v !== undefined && v !== null && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}` : 'N/A');
    const fmtQ = (q: number | undefined) => `${q ?? 0}/3`;
    const fmtSlPct = (t: { slPct?: number; stopDist: number; entryPrice: number }) => {
        const pct = t.slPct !== undefined && Number.isFinite(t.slPct)
            ? t.slPct
            : (t.entryPrice > 0 ? (t.stopDist / t.entryPrice) * 100 : 0);
        return pct > 0 ? `${pct.toFixed(2)}%` : 'N/A';
    };
    const minSlPctVal = config.minSlPct ?? 0;
    const rtFeePctVal = config.roundTripFeePct ?? 0;
    const feeLabel = rtFeePctVal > 0 ? `RT Fee=${rtFeePctVal.toFixed(2)}%` : `Fee=${config.feeCostR}R`;

    const lines: string[] = [
        `# Strict CBC Wave MACRO_SWEEP Trade Journal — ${symbol}`,
        '',
        `**Exit Mode:** ${config.exitMode} | **Session:** ${config.sweepSessionFilter} | **Only 0-Flip:** ${config.onlyZeroMicroFlips ? 'Yes' : 'No'} | **Only Micro-Aligned (E5a):** ${config.onlyMicroAligned ? 'Yes' : 'No'} | **1m Filter Preset:** ${presetLabel} | **Min VCS360 (1m):** ${minVcs > 0 ? minVcs.toFixed(2) : 'Off'} | **Max DE10:** ${maxDe > 0 ? maxDe.toFixed(2) : 'Off'} | **EX14 (1m):** ${exModeLabel} | **CVD (1m):** ${cvdModeLabel}`,
        `**Risk Params:** SL=${config.slAtrMult}xATR14 | Min SL%=${minSlPctVal > 0 ? `${minSlPctVal.toFixed(2)}%` : 'Off'} | TP=${config.tpRMult}R | BE@${config.beTriggerR}R (Close) | ${feeLabel} | Bal=$${config.accountBalance} | Risk=${config.riskPct}%`,
        '',
        '## Summary',
        '| Metric | Value |',
        '| --- | --- |',
        `| Total Closed Trades | ${summary.totalTrades} |`,
        `| Wins / BE / Losses | ${summary.wins} / ${summary.breakevens} / ${summary.losses} |`,
        `| Win Rate | ${summary.winRate.toFixed(1)}% |`,
        `| Profit Factor | ${pfStr} |`,
        `| Total Net R | ${summary.totalNetR >= 0 ? '+' : ''}${summary.totalNetR.toFixed(2)}R |`,
        `| Max Drawdown R | -${summary.maxDrawdownR.toFixed(2)}R |`,
        `| Active / Pending | ${summary.activeCount} |`
    ];
    if ((summary.filteredByMinSlCount ?? 0) > 0) {
        lines.push(`| Skipped (SL < Min %) | ${summary.filteredByMinSlCount} |`);
    }
    lines.push('');

    if (activeTrades.length > 0) {
        lines.push('## Active & Pending Trades');
        lines.push('| State | Side | Wave | Session | Q | VCS360 | EX14 | CVD20 | DE10 | mc/flips | Entry Time | Entry | SL | SL% | TP | BE | uR |');
        lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
        for (const t of activeTrades) {
            lines.push(
                `| ${t.isPendingEntry ? 'PEND' : 'LIVE'} | ${t.dir === 1 ? 'LONG' : 'SHORT'} | ${t.waveLabel} | ${fmtSess(t)} | ${fmtQ(t.qualityScore)} | ${fmtOpt(t.vcsRatio360)} | ${fmtEx14(t.dirExhaust14)} | ${fmtCvd(t.dirCvd20)} | ${fmtOpt(t.dirEff10)} | ${t.microPivotCount}/${t.microFlipCount} | ${fmtTime(t.entryTime)} | ${fmtPx(t.entryPrice)} | ${fmtPx(t.slPrice)} | ${fmtSlPct(t)} | ${fmtPx(t.tpPrice)} | ${t.beArmed ? 'ARMED' : '—'} | ${t.unrealizedR >= 0 ? '+' : ''}${t.unrealizedR.toFixed(2)}R |`
            );
        }
        lines.push('');
    }

    lines.push('## Closed Trade History');
    if (historyTrades.length === 0) {
        lines.push('_No closed MACRO_SWEEP trades under current filters._');
    } else {
        lines.push('| # | Side | Wave | Status | Session | Q | VCS360 | EX14 | CVD20 | DE10 | mc/flips | Entry Time | Exit Time | Entry | SL% | Exit | Net R | PnL ($) |');
        lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
        historyTrades.forEach((t, idx) => {
            lines.push(
                `| ${idx + 1} | ${t.dir === 1 ? 'LONG' : 'SHORT'} | ${t.waveLabel} | ${t.status} | ${fmtSess(t)} | ${fmtQ(t.qualityScore)} | ${fmtOpt(t.vcsRatio360)} | ${fmtEx14(t.dirExhaust14)} | ${fmtCvd(t.dirCvd20)} | ${fmtOpt(t.dirEff10)} | ${t.microPivotCount}/${t.microFlipCount} | ${fmtTime(t.entryTime)} | ${fmtTime(t.exitTime)} | ${fmtPx(t.entryPrice)} | ${fmtSlPct(t)} | ${fmtPx(t.exitPrice)} | ${t.realizedR >= 0 ? '+' : ''}${t.realizedR.toFixed(2)}R | ${t.pnlDollars >= 0 ? '+' : ''}$${t.pnlDollars.toFixed(2)} |`
            );
        });
    }

    return lines.join('\n');
}

function classifyMacroExtZone(extRatio: number | null): StrictCBCMacroExtZone {
    if (extRatio === null || !Number.isFinite(extRatio) || extRatio <= 0) return 'NONE';
    if (extRatio < 0.27) return 'SUB';
    if (extRatio <= 0.618) return 'DEEP';
    return 'SHALLOW';
}

function encodeExtZone(zone: StrictCBCMacroExtZone): number {
    switch (zone) {
        case 'SUB': return EXT_ZONE_SUB;
        case 'DEEP': return EXT_ZONE_DEEP;
        case 'SHALLOW': return EXT_ZONE_SHALLOW;
        case 'NONE':
        default:
            return EXT_ZONE_NONE;
    }
}

function decodeExtZone(code: number): StrictCBCMacroExtZone {
    switch (code) {
        case EXT_ZONE_SUB: return 'SUB';
        case EXT_ZONE_DEEP: return 'DEEP';
        case EXT_ZONE_SHALLOW: return 'SHALLOW';
        default: return 'NONE';
    }
}

function formatMacroExtSuffix(
    extRatio: number | null | undefined,
    extZone: StrictCBCMacroExtZone | undefined,
    format: string
): string {
    if (extRatio === null || extRatio === undefined || !Number.isFinite(extRatio) || extRatio <= 0) {
        return '';
    }
    const zone = extZone && extZone !== 'NONE' ? extZone : classifyMacroExtZone(extRatio);
    const shortZone = zone === 'SHALLOW' ? 'SHAL' : zone;
    const ratioStr = extRatio.toFixed(2);
    switch (format) {
        case 'Ratio Only':
            return ratioStr;
        case 'Zone Only':
            return shortZone;
        case 'Ratio + Zone':
        default:
            return `${ratioStr} ${shortZone}`;
    }
}

function encodeWaveMode(mode: StrictCBCWaveMode): number {
    switch (mode) {
        case 'TREND_BULL': return WAVE_MODE_TREND_BULL;
        case 'TREND_BEAR': return WAVE_MODE_TREND_BEAR;
        case 'RANGE_BULL': return WAVE_MODE_RANGE_BULL;
        case 'RANGE_BEAR': return WAVE_MODE_RANGE_BEAR;
    }
}

function decodeWaveMode(code: number): StrictCBCWaveMode | null {
    switch (code) {
        case WAVE_MODE_TREND_BULL: return 'TREND_BULL';
        case WAVE_MODE_TREND_BEAR: return 'TREND_BEAR';
        case WAVE_MODE_RANGE_BULL: return 'RANGE_BULL';
        case WAVE_MODE_RANGE_BEAR: return 'RANGE_BEAR';
        default: return null;
    }
}

function indexToExcelLetters(index: number, lowercase: boolean): string {
    let n = Math.max(0, Math.floor(index));
    let out = '';
    do {
        out = String.fromCharCode(65 + (n % 26)) + out;
        n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return lowercase ? out.toLowerCase() : out;
}

export function formatStrictCBCWaveLabel(mode: StrictCBCWaveMode, letterIdx: number): string {
    const isRange = mode === 'RANGE_BULL' || mode === 'RANGE_BEAR';
    const isBear = mode === 'TREND_BEAR' || mode === 'RANGE_BEAR';
    const letters = indexToExcelLetters(letterIdx, isRange);
    return isBear ? `-${letters}` : letters;
}

export function createInitialWaveLabelerState(): StrictCBCWaveLabelerState {
    return {
        initialized: false,
        mode: 'TREND_BULL',
        bullLetterIdx: 0,
        bearLetterIdx: 0,
        rangeBullIdx: 0,
        rangeBearIdx: 0,
        prevMacroHigh: null,
        prevMacroLow: null,
        lastMacroHigh: null,
        lastMacroLow: null,
        lastMacroExtRatio: null,
        lastMacroExtZone: 'NONE',
        lastSwingHigh: null,
        lastSwingLow: null,
        lastSwingHighNode: null,
        lastSwingLowNode: null,
        inRange: false,
        rangeActiveAfterBreak: false,
        rangeOriginBreakDir: null,
        rangeTop: null,
        rangeBot: null,
        rangeMacroRefHigh: null,
        rangeMacroRefLow: null,
        lastRangeHigh: null,
        lastRangeLow: null,
        lastRangeHighNode: null,
        lastRangeLowNode: null,
        rangeHighFailed: false,
        rangeLowFailed: false,
        prevPivot: null,
        lastPivot: null,
        prevLegFib50: null,
        fibPivCount: 0,
        fib50StartBar: null,
        fib50RefLabel: '',
        lastWaveLabel: '',
        rangeOriginNode: null,
        preSweepBullIdx: 0,
        preSweepBearIdx: 0,
        rangeSweepOriginNode: null,
        preRangeSweepBullIdx: 0,
        preRangeSweepBearIdx: 0,
        rangeFlipBrokenPrice: null,
        rangeResolutionState: 'NONE',
        microPivotCount: 0,
        microFlipCount: 0,
        failedTargetBar: null,
        failedTargetPx: null,
        failedSweepKind: null,
        failedExtremeBar: null,
        failedExtremePx: null,
        failedPriorExtremePx: null,
        failedCloseAlerted: false,
        prevWasFailedExtreme: false,
        twoWaySweepProb: null
    };
}

/**
 * Pure causal 4-state wave labeler step driven strictly by a confirmed StrictZigZagPivot.
 * Never mutates `prev` or previously emitted wave nodes.
 */
function getWickRevPct(evKind: StrictCBCWaveEvKind): number | null {
    switch (evKind) {
        case 'MIC_BRK': return 77;
        case 'MAC_BRK': return 66;
        case 'MAC_MSS': return 65;
        case 'MIC_SWEEP': return 62;
        case 'MIC_FLIP': return 60;
        case 'MAC_SWEEP':
        default:
            return null;
    }
}

function evalFailedCloseBreak(
    waveState: StrictCBCWaveLabelerState,
    barIndex: number,
    timestamp: number,
    closePx: number
): StrictCBCFailedCloseBreak | null {
    if (
        waveState.failedSweepKind === null ||
        waveState.failedExtremePx === null ||
        waveState.failedCloseAlerted ||
        !Number.isFinite(closePx) ||
        !Number.isFinite(waveState.failedExtremePx)
    ) {
        return null;
    }
    if (waveState.failedSweepKind === 'MAC_HL' && closePx < waveState.failedExtremePx) {
        return {
            id: `CLOSE_BELOW_HL_${timestamp}_${waveState.failedExtremePx.toFixed(6)}`,
            kind: 'CLOSE_BELOW_HL',
            barIndex,
            timestamp,
            closePrice: closePx,
            brokenExtremePx: waveState.failedExtremePx,
            targetExtremePx: waveState.failedPriorExtremePx,
            pctGolden: 82,
            pct24h: 73
        };
    }
    if (waveState.failedSweepKind === 'MAC_LH' && closePx > waveState.failedExtremePx) {
        return {
            id: `CLOSE_ABOVE_LH_${timestamp}_${waveState.failedExtremePx.toFixed(6)}`,
            kind: 'CLOSE_ABOVE_LH',
            barIndex,
            timestamp,
            closePrice: closePx,
            brokenExtremePx: waveState.failedExtremePx,
            targetExtremePx: waveState.failedPriorExtremePx,
            pctGolden: 79,
            pct24h: 72
        };
    }
    return null;
}

export function stepStrictCBCWaveLabeler(
    prev: StrictCBCWaveLabelerState,
    piv: StrictZigZagPivot,
    sweepLabelMode: StrictCBCSweepLabelMode = 'Continue + Prefix (U, S V, W)',
    pivotClose?: number,
    twoWayCtx?: StrictCBC2WayContext
): {
    readonly nextState: StrictCBCWaveLabelerState;
    readonly node: StrictCBCWaveNode;
    readonly macroRef: StrictCBCMacroRefAnnotation | null;
} {
    const nodeRef: WaveNodeRef = {
        id: piv.id,
        barIndex: piv.barIndex,
        time: piv.time,
        price: piv.price,
        type: piv.type
    };

    let nextPrevLegFib50 = prev.prevLegFib50;
    let nextFib50StartBar = prev.fib50StartBar;
    let nextFib50RefLabel = prev.fib50RefLabel;

    let mode = prev.mode;
    let bullLetterIdx = prev.bullLetterIdx;
    let bearLetterIdx = prev.bearLetterIdx;
    let rangeBullIdx = prev.rangeBullIdx;
    let rangeBearIdx = prev.rangeBearIdx;

    let prevMacroHigh = prev.prevMacroHigh;
    let prevMacroLow = prev.prevMacroLow;
    let lastMacroHigh = prev.lastMacroHigh;
    let lastMacroLow = prev.lastMacroLow;
    let lastMacroExtRatio = prev.lastMacroExtRatio;
    let lastMacroExtZone: StrictCBCMacroExtZone = prev.lastMacroExtZone;
    let lastSwingHigh = prev.lastSwingHigh;
    let lastSwingLow = prev.lastSwingLow;
    let lastSwingHighNode = prev.lastSwingHighNode;
    let lastSwingLowNode = prev.lastSwingLowNode;

    let inRange = prev.inRange;
    let rangeActiveAfterBreak = prev.rangeActiveAfterBreak;
    let rangeOriginBreakDir = prev.rangeOriginBreakDir;
    let rangeTop = prev.rangeTop;
    let rangeBot = prev.rangeBot;
    let rangeMacroRefHigh = prev.rangeMacroRefHigh;
    let rangeMacroRefLow = prev.rangeMacroRefLow;
    let lastRangeHigh = prev.lastRangeHigh;
    let lastRangeLow = prev.lastRangeLow;
    let lastRangeHighNode = prev.lastRangeHighNode;
    let lastRangeLowNode = prev.lastRangeLowNode;
    let rangeHighFailed = prev.rangeHighFailed;
    let rangeLowFailed = prev.rangeLowFailed;

    let rangeOriginNode = prev.rangeOriginNode;
    let preSweepBullIdx = prev.preSweepBullIdx;
    let preSweepBearIdx = prev.preSweepBearIdx;
    let rangeSweepOriginNode = prev.rangeSweepOriginNode;
    let preRangeSweepBullIdx = prev.preRangeSweepBullIdx;
    let preRangeSweepBearIdx = prev.preRangeSweepBearIdx;
    let rangeFlipBrokenPrice = prev.rangeFlipBrokenPrice;
    let rangeResolutionState: StrictCBCRangeResolutionState = prev.rangeResolutionState;
    let microPivotCount = prev.microPivotCount;
    let microFlipCount = prev.microFlipCount;

    let label = '';
    let isFlipOrBreak = false;
    let isSweepEvent = false;
    let isMacroSweep = false;
    let macroSweepDir: 1 | -1 | null = null;
    let microAligned = false;
    let nodeMicroPivotCount = prev.microPivotCount;
    let nodeMicroFlipCount = prev.microFlipCount;
    let nodeExtRatio: number | null = null;
    let nodeExtZone: StrictCBCMacroExtZone = 'NONE';
    let macroRef: StrictCBCMacroRefAnnotation | null = null;
    let evKind: StrictCBCWaveEvKind | null = null;
    let evRefPx: number | null = null;
    let evDir: 1 | -1 | null = null;
    let failedExtremeKind: StrictCBCFailedExtremeKind | null = null;
    let failedExtremeBouncePct: number | null = null;
    let failedExtremeTargetPx: number | null = null;
    let failedTargetBar: number | null = prev.failedTargetBar;
    let failedTargetPx: number | null = prev.failedTargetPx;
    let failedSweepKind: 'MAC_HL' | 'MAC_LH' | null = prev.failedSweepKind;
    let failedExtremeBar: number | null = prev.failedExtremeBar;
    let failedExtremePx: number | null = prev.failedExtremePx;
    let failedPriorExtremePx: number | null = prev.failedPriorExtremePx;
    let failedCloseAlerted: boolean = prev.failedCloseAlerted;
    let prevWasFailedExtreme: boolean = prev.prevWasFailedExtreme ?? false;
    let twoWaySweepProb: number | null = prev.twoWaySweepProb ?? null;
    let mssOpenedPrevFail = false;

    const clearRangeState = () => {
        rangeTop = null;
        rangeBot = null;
        rangeMacroRefHigh = null;
        rangeMacroRefLow = null;
        lastRangeHigh = null;
        lastRangeLow = null;
        lastRangeHighNode = null;
        lastRangeLowNode = null;
        rangeHighFailed = false;
        rangeLowFailed = false;
        rangeOriginNode = null;
        rangeSweepOriginNode = null;
        preRangeSweepBullIdx = 0;
        preRangeSweepBearIdx = 0;
        rangeFlipBrokenPrice = null;
    };

    if (!prev.initialized) {
        if (piv.type === 'low') {
            mode = 'TREND_BULL';
            label = formatStrictCBCWaveLabel('TREND_BULL', 0);
            bullLetterIdx = 1;
            lastMacroLow = piv.price;
            lastSwingLow = piv.price;
            lastSwingLowNode = nodeRef;
        } else {
            mode = 'TREND_BEAR';
            label = formatStrictCBCWaveLabel('TREND_BEAR', 0);
            bearLetterIdx = 1;
            lastMacroHigh = piv.price;
            lastSwingHigh = piv.price;
            lastSwingHighNode = nodeRef;
        }
    } else if (inRange && rangeTop !== null && rangeBot !== null) {
        failedSweepKind = null;
        failedTargetBar = null;
        failedTargetPx = null;
        failedExtremeBar = null;
        failedExtremePx = null;
        failedPriorExtremePx = null;
        failedCloseAlerted = false;
        // 4) Range Breakout -> Genuine Continuation OR Macro Sweep (Rule A)
        if (piv.type === 'low' && piv.price < rangeBot) {
            const wasBullOriginSweep = rangeOriginBreakDir === 'bull';
            evKind = wasBullOriginSweep ? 'MAC_SWEEP' : 'MAC_BRK';
            evRefPx = rangeBot;
            evDir = -1;
            inRange = false;
            prevWasFailedExtreme = false;
            twoWaySweepProb = null;
            rangeActiveAfterBreak = false;
            rangeOriginBreakDir = null;
            mode = 'TREND_BEAR';
            isFlipOrBreak = true;

            const refHigh = wasBullOriginSweep
                ? rangeTop
                : (lastRangeHighNode?.price ?? lastRangeHigh ?? rangeTop);
            const priorRange = Math.abs(refHigh - rangeBot);
            const rawExt = priorRange > 0 ? (rangeBot - piv.price) / priorRange : 0;
            if (priorRange > 0 && Number.isFinite(rawExt) && rawExt > 0) {
                nodeExtRatio = rawExt;
                nodeExtZone = classifyMacroExtZone(rawExt);
                lastMacroExtRatio = rawExt;
                lastMacroExtZone = nodeExtZone;
            }

            if (wasBullOriginSweep) {
                isSweepEvent = true;
                isMacroSweep = true;
                macroSweepDir = -1;
                microAligned = prev.mode === 'RANGE_BEAR';
                if (sweepLabelMode !== 'Off') {
                    bearLetterIdx = preSweepBearIdx;
                    const sweptLabel = `S ${formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx)}`;
                    bearLetterIdx += 1;
                    if (rangeOriginNode !== null) {
                        macroRef = {
                            id: rangeOriginNode.id,
                            barIndex: rangeOriginNode.barIndex,
                            time: rangeOriginNode.time,
                            price: rangeOriginNode.price,
                            type: rangeOriginNode.type,
                            label: sweptLabel,
                            mode: 'TREND_BEAR',
                            confirmedBarIndex: piv.confirmedBarIndex,
                            isSweep: true
                        };
                    }
                    label = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
                    bearLetterIdx += 1;
                } else {
                    bearLetterIdx = 0;
                    label = formatStrictCBCWaveLabel('TREND_BEAR', 0);
                    bearLetterIdx = 1;
                }
            } else {
                if (lastRangeHighNode !== null) {
                    const macroBLabel = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
                    macroRef = {
                        id: lastRangeHighNode.id,
                        barIndex: lastRangeHighNode.barIndex,
                        time: lastRangeHighNode.time,
                        price: lastRangeHighNode.price,
                        type: lastRangeHighNode.type,
                        label: macroBLabel,
                        mode: 'TREND_BEAR',
                        confirmedBarIndex: piv.confirmedBarIndex,
                        isSweep: false,
                        extRatio: nodeExtRatio,
                        extZone: nodeExtZone
                    };
                    bearLetterIdx += 1;
                }
                label = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
                bearLetterIdx += 1;
            }

            prevMacroLow = lastMacroLow;
            lastMacroLow = piv.price;
            prevMacroHigh = lastMacroHigh;
            lastMacroHigh = rangeMacroRefHigh ?? rangeTop;
            lastSwingLow = piv.price;
            lastSwingLowNode = nodeRef;
            nodeMicroPivotCount = microPivotCount;
            nodeMicroFlipCount = microFlipCount;
            rangeResolutionState = wasBullOriginSweep ? 'CONFIRMED_SWEEP' : 'CONFIRMED_CONT';
            microPivotCount = 0;
            microFlipCount = 0;
            clearRangeState();
        } else if (piv.type === 'high' && piv.price > rangeTop) {
            const wasBearOriginSweep = rangeOriginBreakDir === 'bear';
            evKind = wasBearOriginSweep ? 'MAC_SWEEP' : 'MAC_BRK';
            evRefPx = rangeTop;
            evDir = 1;
            inRange = false;
            prevWasFailedExtreme = false;
            twoWaySweepProb = null;
            rangeActiveAfterBreak = false;
            rangeOriginBreakDir = null;
            mode = 'TREND_BULL';
            isFlipOrBreak = true;

            const refLow = wasBearOriginSweep
                ? rangeBot
                : (lastRangeLowNode?.price ?? lastRangeLow ?? rangeBot);
            const priorRange = Math.abs(rangeTop - refLow);
            const rawExt = priorRange > 0 ? (piv.price - rangeTop) / priorRange : 0;
            if (priorRange > 0 && Number.isFinite(rawExt) && rawExt > 0) {
                nodeExtRatio = rawExt;
                nodeExtZone = classifyMacroExtZone(rawExt);
                lastMacroExtRatio = rawExt;
                lastMacroExtZone = nodeExtZone;
            }

            if (wasBearOriginSweep) {
                isSweepEvent = true;
                isMacroSweep = true;
                macroSweepDir = 1;
                microAligned = prev.mode === 'RANGE_BULL';
                if (sweepLabelMode !== 'Off') {
                    bullLetterIdx = preSweepBullIdx;
                    const sweptLabel = `S ${formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx)}`;
                    bullLetterIdx += 1;
                    if (rangeOriginNode !== null) {
                        macroRef = {
                            id: rangeOriginNode.id,
                            barIndex: rangeOriginNode.barIndex,
                            time: rangeOriginNode.time,
                            price: rangeOriginNode.price,
                            type: rangeOriginNode.type,
                            label: sweptLabel,
                            mode: 'TREND_BULL',
                            confirmedBarIndex: piv.confirmedBarIndex,
                            isSweep: true
                        };
                    }
                    label = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
                    bullLetterIdx += 1;
                } else {
                    bullLetterIdx = 0;
                    label = formatStrictCBCWaveLabel('TREND_BULL', 0);
                    bullLetterIdx = 1;
                }
            } else {
                if (lastRangeLowNode !== null) {
                    const macroBLabel = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
                    macroRef = {
                        id: lastRangeLowNode.id,
                        barIndex: lastRangeLowNode.barIndex,
                        time: lastRangeLowNode.time,
                        price: lastRangeLowNode.price,
                        type: lastRangeLowNode.type,
                        label: macroBLabel,
                        mode: 'TREND_BULL',
                        confirmedBarIndex: piv.confirmedBarIndex,
                        isSweep: false,
                        extRatio: nodeExtRatio,
                        extZone: nodeExtZone
                    };
                    bullLetterIdx += 1;
                }
                label = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
                bullLetterIdx += 1;
            }

            prevMacroHigh = lastMacroHigh;
            lastMacroHigh = piv.price;
            prevMacroLow = lastMacroLow;
            lastMacroLow = rangeMacroRefLow ?? rangeBot;
            lastSwingHigh = piv.price;
            lastSwingHighNode = nodeRef;
            nodeMicroPivotCount = microPivotCount;
            nodeMicroFlipCount = microFlipCount;
            rangeResolutionState = wasBearOriginSweep ? 'CONFIRMED_SWEEP' : 'CONFIRMED_CONT';
            microPivotCount = 0;
            microFlipCount = 0;
            clearRangeState();
        } else if (rangeActiveAfterBreak) {
            rangeResolutionState = 'PENDING_SWEEP_OR_CONT';
            microPivotCount += 1;
            nodeMicroPivotCount = microPivotCount;
            nodeMicroFlipCount = microFlipCount;
            // 3) First internal bounce inside active range after -A or A
            if (rangeOriginBreakDir === 'bear' && piv.type === 'high') {
                mode = 'RANGE_BULL';
                rangeBullIdx = 0;
                label = formatStrictCBCWaveLabel('RANGE_BULL', 0);
                rangeBullIdx = 1;
                lastRangeHigh = piv.price;
                lastRangeHighNode = nodeRef;
                rangeMacroRefHigh = piv.price;
                rangeActiveAfterBreak = false;
                rangeHighFailed = false;
                rangeSweepOriginNode = null;
                rangeFlipBrokenPrice = null;
                isFlipOrBreak = true;
            } else if (rangeOriginBreakDir === 'bull' && piv.type === 'low') {
                mode = 'RANGE_BEAR';
                rangeBearIdx = 0;
                label = formatStrictCBCWaveLabel('RANGE_BEAR', 0);
                rangeBearIdx = 1;
                lastRangeLow = piv.price;
                lastRangeLowNode = nodeRef;
                rangeMacroRefLow = piv.price;
                rangeActiveAfterBreak = false;
                rangeLowFailed = false;
                rangeSweepOriginNode = null;
                rangeFlipBrokenPrice = null;
                isFlipOrBreak = true;
            } else if (rangeOriginBreakDir === 'bear') {
                mode = 'TREND_BEAR';
                label = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
                bearLetterIdx += 1;
            } else {
                mode = 'TREND_BULL';
                label = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
                bullLetterIdx += 1;
            }

            if (piv.type === 'high') {
                lastSwingHigh = piv.price;
                lastSwingHighNode = nodeRef;
            } else {
                lastSwingLow = piv.price;
                lastSwingLowNode = nodeRef;
            }
        } else if (mode === 'RANGE_BULL') {
            rangeResolutionState = 'PENDING_SWEEP_OR_CONT';
            microPivotCount += 1;
            if (piv.type === 'high') {
                if (lastRangeHigh === null || piv.price > lastRangeHigh) {
                    if (lastRangeHigh !== null) {
                        evKind = 'MIC_BRK';
                        evRefPx = lastRangeHigh;
                        evDir = 1;
                    }
                    label = formatStrictCBCWaveLabel('RANGE_BULL', rangeBullIdx);
                    rangeBullIdx += 1;
                    lastRangeHigh = piv.price;
                    lastRangeHighNode = nodeRef;
                    rangeMacroRefHigh = rangeMacroRefHigh === null
                        ? piv.price
                        : Math.max(rangeMacroRefHigh, piv.price);
                    rangeHighFailed = false;
                    // Confirmed extension to c+ clears prior internal sweep candidate
                    if (rangeBullIdx >= 3) {
                        rangeSweepOriginNode = null;
                        rangeFlipBrokenPrice = null;
                    }
                } else {
                    // Failed high (e.g., e <= c): continue RANGE_BULL, preserve lastRangeHighNode for -B
                    if (lastRangeHigh !== null && piv.price <= lastRangeHigh && lastRangeLow !== null) {
                        failedExtremeKind = 'MIC_LH';
                        failedExtremeBouncePct = 80;
                        failedExtremeTargetPx = lastRangeLow;
                    }
                    label = formatStrictCBCWaveLabel('RANGE_BULL', rangeBullIdx);
                    rangeBullIdx += 1;
                    lastRangeHigh = piv.price;
                    rangeHighFailed = true;
                }
                lastSwingHigh = piv.price;
                lastSwingHighNode = nodeRef;
            } else {
                const brokeLastLow = lastRangeLow !== null && piv.price < lastRangeLow;
                const brokeSweepRef = rangeSweepOriginNode !== null && rangeFlipBrokenPrice !== null && piv.price < rangeFlipBrokenPrice;
                if (brokeLastLow || brokeSweepRef) {
                    // Internal Bearish Flip (still >= rangeBot) -> Rule B check for 's a'
                    microFlipCount += 1;
                    mode = 'RANGE_BEAR';
                    isFlipOrBreak = true;

                    if (rangeSweepOriginNode !== null) {
                        isSweepEvent = true;
                        evKind = 'MIC_SWEEP';
                        evRefPx = brokeSweepRef && rangeFlipBrokenPrice !== null ? rangeFlipBrokenPrice : lastRangeLow;
                        evDir = -1;
                        if (sweepLabelMode !== 'Off') {
                            rangeBearIdx = preRangeSweepBearIdx;
                            const sweptLabel = `s ${formatStrictCBCWaveLabel('RANGE_BEAR', rangeBearIdx)}`;
                            rangeBearIdx += 1;
                            macroRef = {
                                id: rangeSweepOriginNode.id,
                                barIndex: rangeSweepOriginNode.barIndex,
                                time: rangeSweepOriginNode.time,
                                price: rangeSweepOriginNode.price,
                                type: rangeSweepOriginNode.type,
                                label: sweptLabel,
                                mode: 'RANGE_BEAR',
                                confirmedBarIndex: piv.confirmedBarIndex,
                                isSweep: true
                            };
                            label = formatStrictCBCWaveLabel('RANGE_BEAR', rangeBearIdx);
                            rangeBearIdx += 1;
                        } else {
                            rangeBearIdx = 0;
                            label = formatStrictCBCWaveLabel('RANGE_BEAR', 0);
                            rangeBearIdx = 1;
                        }
                        rangeSweepOriginNode = null;
                        rangeFlipBrokenPrice = null;
                    } else {
                        evKind = 'MIC_FLIP';
                        evRefPx = lastRangeLow;
                        evDir = -1;
                        preRangeSweepBullIdx = rangeBullIdx;
                        rangeSweepOriginNode = nodeRef;
                        rangeFlipBrokenPrice = lastRangeHigh;
                        rangeBearIdx = 0;
                        label = formatStrictCBCWaveLabel('RANGE_BEAR', 0);
                        rangeBearIdx = 1;
                    }

                    lastRangeLow = piv.price;
                    lastRangeLowNode = nodeRef;
                    rangeMacroRefLow = rangeMacroRefLow === null
                        ? piv.price
                        : Math.min(rangeMacroRefLow, piv.price);
                    rangeLowFailed = false;
                } else {
                    label = formatStrictCBCWaveLabel('RANGE_BULL', rangeBullIdx);
                    rangeBullIdx += 1;
                    lastRangeLow = piv.price;
                    if (lastRangeLowNode === null) {
                        lastRangeLowNode = nodeRef;
                    }
                    if (rangeMacroRefLow === null || piv.price < rangeMacroRefLow) {
                        rangeMacroRefLow = piv.price;
                    }
                }
                lastSwingLow = piv.price;
                lastSwingLowNode = nodeRef;
            }
            nodeMicroPivotCount = microPivotCount;
            nodeMicroFlipCount = microFlipCount;
        } else {
            // RANGE_BEAR (symmetric mirror of RANGE_BULL)
            rangeResolutionState = 'PENDING_SWEEP_OR_CONT';
            microPivotCount += 1;
            if (piv.type === 'low') {
                if (lastRangeLow === null || piv.price < lastRangeLow) {
                    if (lastRangeLow !== null) {
                        evKind = 'MIC_BRK';
                        evRefPx = lastRangeLow;
                        evDir = -1;
                    }
                    label = formatStrictCBCWaveLabel('RANGE_BEAR', rangeBearIdx);
                    rangeBearIdx += 1;
                    lastRangeLow = piv.price;
                    lastRangeLowNode = nodeRef;
                    rangeMacroRefLow = rangeMacroRefLow === null
                        ? piv.price
                        : Math.min(rangeMacroRefLow, piv.price);
                    rangeLowFailed = false;
                    // Confirmed extension to -c+ clears prior internal sweep candidate
                    if (rangeBearIdx >= 3) {
                        rangeSweepOriginNode = null;
                        rangeFlipBrokenPrice = null;
                    }
                } else {
                    // Failed low: continue RANGE_BEAR, preserve lastRangeLowNode for B
                    if (lastRangeLow !== null && piv.price >= lastRangeLow && lastRangeHigh !== null) {
                        failedExtremeKind = 'MIC_HL';
                        failedExtremeBouncePct = 84;
                        failedExtremeTargetPx = lastRangeHigh;
                    }
                    label = formatStrictCBCWaveLabel('RANGE_BEAR', rangeBearIdx);
                    rangeBearIdx += 1;
                    lastRangeLow = piv.price;
                    rangeLowFailed = true;
                }
                lastSwingLow = piv.price;
                lastSwingLowNode = nodeRef;
            } else {
                const brokeLastHigh = lastRangeHigh !== null && piv.price > lastRangeHigh;
                const brokeSweepRef = rangeSweepOriginNode !== null && rangeFlipBrokenPrice !== null && piv.price > rangeFlipBrokenPrice;
                if (brokeLastHigh || brokeSweepRef) {
                    // Internal Bullish Flip (still <= rangeTop) -> Rule B check for 's-a'
                    microFlipCount += 1;
                    mode = 'RANGE_BULL';
                    isFlipOrBreak = true;

                    if (rangeSweepOriginNode !== null) {
                        isSweepEvent = true;
                        evKind = 'MIC_SWEEP';
                        evRefPx = brokeSweepRef && rangeFlipBrokenPrice !== null ? rangeFlipBrokenPrice : lastRangeHigh;
                        evDir = 1;
                        if (sweepLabelMode !== 'Off') {
                            rangeBullIdx = preRangeSweepBullIdx;
                            const sweptLabel = `s ${formatStrictCBCWaveLabel('RANGE_BULL', rangeBullIdx)}`;
                            rangeBullIdx += 1;
                            macroRef = {
                                id: rangeSweepOriginNode.id,
                                barIndex: rangeSweepOriginNode.barIndex,
                                time: rangeSweepOriginNode.time,
                                price: rangeSweepOriginNode.price,
                                type: rangeSweepOriginNode.type,
                                label: sweptLabel,
                                mode: 'RANGE_BULL',
                                confirmedBarIndex: piv.confirmedBarIndex,
                                isSweep: true
                            };
                            label = formatStrictCBCWaveLabel('RANGE_BULL', rangeBullIdx);
                            rangeBullIdx += 1;
                        } else {
                            rangeBullIdx = 0;
                            label = formatStrictCBCWaveLabel('RANGE_BULL', 0);
                            rangeBullIdx = 1;
                        }
                        rangeSweepOriginNode = null;
                        rangeFlipBrokenPrice = null;
                    } else {
                        evKind = 'MIC_FLIP';
                        evRefPx = lastRangeHigh;
                        evDir = 1;
                        preRangeSweepBearIdx = rangeBearIdx;
                        rangeSweepOriginNode = nodeRef;
                        rangeFlipBrokenPrice = lastRangeLow;
                        rangeBullIdx = 0;
                        label = formatStrictCBCWaveLabel('RANGE_BULL', 0);
                        rangeBullIdx = 1;
                    }

                    lastRangeHigh = piv.price;
                    lastRangeHighNode = nodeRef;
                    rangeMacroRefHigh = rangeMacroRefHigh === null
                        ? piv.price
                        : Math.max(rangeMacroRefHigh, piv.price);
                    rangeHighFailed = false;
                } else {
                    label = formatStrictCBCWaveLabel('RANGE_BEAR', rangeBearIdx);
                    rangeBearIdx += 1;
                    lastRangeHigh = piv.price;
                    if (lastRangeHighNode === null) {
                        lastRangeHighNode = nodeRef;
                    }
                    if (rangeMacroRefHigh === null || piv.price > rangeMacroRefHigh) {
                        rangeMacroRefHigh = piv.price;
                    }
                }
                lastSwingHigh = piv.price;
                lastSwingHighNode = nodeRef;
            }
            nodeMicroPivotCount = microPivotCount;
            nodeMicroFlipCount = microFlipCount;
        }
    } else if (mode === 'TREND_BULL') {
        if (rangeResolutionState === 'CONFIRMED_SWEEP' || rangeResolutionState === 'CONFIRMED_CONT') {
            rangeResolutionState = 'NONE';
        }
        nodeMicroPivotCount = 0;
        nodeMicroFlipCount = 0;
        // 1) TREND_BULL (A, B, C, D, E, F...)
        if (piv.type === 'high') {
            label = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
            bullLetterIdx += 1;
            if (lastMacroHigh === null || piv.price > lastMacroHigh) {
                if (lastMacroHigh !== null) {
                    evKind = 'MAC_BRK';
                    evRefPx = lastMacroHigh;
                    evDir = 1;
                    const refLow = lastMacroLow;
                    if (refLow !== null && lastMacroHigh > refLow) {
                        const priorLegRange = lastMacroHigh - refLow;
                        const rawExt = (piv.price - lastMacroHigh) / priorLegRange;
                        if (priorLegRange > 0 && Number.isFinite(rawExt) && rawExt > 0) {
                            nodeExtRatio = rawExt;
                            nodeExtZone = classifyMacroExtZone(rawExt);
                            lastMacroExtRatio = rawExt;
                            lastMacroExtZone = nodeExtZone;
                        }
                    }
                }
                prevMacroHigh = lastMacroHigh;
                lastMacroHigh = piv.price;
                failedSweepKind = null;
                failedTargetBar = null;
                failedTargetPx = null;
                failedExtremeBar = null;
                failedExtremePx = null;
                failedPriorExtremePx = null;
                failedCloseAlerted = false;
                prevWasFailedExtreme = false;
            } else if (lastMacroHigh !== null && piv.price <= lastMacroHigh && lastMacroLow !== null) {
                failedExtremeKind = 'MAC_LH';
                failedExtremeBouncePct = 67;
                failedExtremeTargetPx = lastMacroLow;
                failedSweepKind = 'MAC_LH';
                failedTargetBar = lastSwingLowNode?.barIndex ?? null;
                failedTargetPx = lastMacroLow;
                failedExtremeBar = piv.barIndex;
                failedExtremePx = piv.price;
                failedPriorExtremePx = lastMacroHigh;
                failedCloseAlerted = false;
                prevWasFailedExtreme = true;
            }
            lastSwingHigh = piv.price;
            lastSwingHighNode = nodeRef;
        } else {
            if (lastMacroLow !== null && piv.price < lastMacroLow) {
                // Bearish MSS (-A < E)
                evKind = 'MAC_MSS';
                evRefPx = lastMacroLow;
                evDir = -1;
                mssOpenedPrevFail = prevWasFailedExtreme;
                prevWasFailedExtreme = false;
                failedSweepKind = null;
                failedTargetBar = null;
                failedTargetPx = null;
                failedExtremeBar = null;
                failedExtremePx = null;
                failedPriorExtremePx = null;
                failedCloseAlerted = false;
                preSweepBullIdx = bullLetterIdx;
                rangeOriginNode = nodeRef;

                mode = 'TREND_BEAR';
                bearLetterIdx = 0;
                label = formatStrictCBCWaveLabel('TREND_BEAR', 0);
                bearLetterIdx = 1;

                rangeTop = lastSwingHigh ?? piv.price;
                rangeBot = piv.price;
                inRange = true;
                rangeActiveAfterBreak = true;
                rangeOriginBreakDir = 'bear';
                rangeMacroRefHigh = null;
                rangeMacroRefLow = null;
                lastRangeHigh = null;
                lastRangeLow = null;
                lastRangeHighNode = null;
                lastRangeLowNode = null;
                rangeHighFailed = false;
                rangeLowFailed = false;
                rangeSweepOriginNode = null;
                preRangeSweepBullIdx = 0;
                preRangeSweepBearIdx = 0;
                rangeFlipBrokenPrice = null;
                rangeResolutionState = 'PENDING_SWEEP_OR_CONT';
                microPivotCount = 0;
                microFlipCount = 0;
                nodeMicroPivotCount = 0;
                nodeMicroFlipCount = 0;

                prevMacroLow = lastMacroLow;
                lastMacroLow = piv.price;
                prevMacroHigh = lastMacroHigh;
                lastMacroHigh = lastSwingHigh ?? lastMacroHigh;
                lastSwingLow = piv.price;
                lastSwingLowNode = nodeRef;
                isFlipOrBreak = true;
            } else {
                label = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
                bullLetterIdx += 1;
                prevMacroLow = lastMacroLow;
                lastMacroLow = piv.price;
                lastSwingLow = piv.price;
                lastSwingLowNode = nodeRef;
            }
        }
    } else {
        if (rangeResolutionState === 'CONFIRMED_SWEEP' || rangeResolutionState === 'CONFIRMED_CONT') {
            rangeResolutionState = 'NONE';
        }
        nodeMicroPivotCount = 0;
        nodeMicroFlipCount = 0;
        // 2) TREND_BEAR (-A, -B, -C, -D...)
        if (piv.type === 'low') {
            label = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
            bearLetterIdx += 1;
            if (lastMacroLow === null || piv.price < lastMacroLow) {
                if (lastMacroLow !== null) {
                    evKind = 'MAC_BRK';
                    evRefPx = lastMacroLow;
                    evDir = -1;
                    const refHigh = lastMacroHigh;
                    if (refHigh !== null && refHigh > lastMacroLow) {
                        const priorLegRange = refHigh - lastMacroLow;
                        const rawExt = (lastMacroLow - piv.price) / priorLegRange;
                        if (priorLegRange > 0 && Number.isFinite(rawExt) && rawExt > 0) {
                            nodeExtRatio = rawExt;
                            nodeExtZone = classifyMacroExtZone(rawExt);
                            lastMacroExtRatio = rawExt;
                            lastMacroExtZone = nodeExtZone;
                        }
                    }
                }
                prevMacroLow = lastMacroLow;
                lastMacroLow = piv.price;
                failedSweepKind = null;
                failedTargetBar = null;
                failedTargetPx = null;
                failedExtremeBar = null;
                failedExtremePx = null;
                failedPriorExtremePx = null;
                failedCloseAlerted = false;
                prevWasFailedExtreme = false;
            } else if (lastMacroLow !== null && piv.price >= lastMacroLow && lastMacroHigh !== null) {
                failedExtremeKind = 'MAC_HL';
                failedExtremeBouncePct = 64;
                failedExtremeTargetPx = lastMacroHigh;
                failedSweepKind = 'MAC_HL';
                failedTargetBar = lastSwingHighNode?.barIndex ?? null;
                failedTargetPx = lastMacroHigh;
                failedExtremeBar = piv.barIndex;
                failedExtremePx = piv.price;
                failedPriorExtremePx = lastMacroLow;
                failedCloseAlerted = false;
                prevWasFailedExtreme = true;
            }
            lastSwingLow = piv.price;
            lastSwingLowNode = nodeRef;
        } else {
            if (lastMacroHigh !== null && piv.price > lastMacroHigh) {
                // Bullish MSS (A > prevMacroHigh)
                evKind = 'MAC_MSS';
                evRefPx = lastMacroHigh;
                evDir = 1;
                mssOpenedPrevFail = prevWasFailedExtreme;
                prevWasFailedExtreme = false;
                failedSweepKind = null;
                failedTargetBar = null;
                failedTargetPx = null;
                failedExtremeBar = null;
                failedExtremePx = null;
                failedPriorExtremePx = null;
                failedCloseAlerted = false;
                preSweepBearIdx = bearLetterIdx;
                rangeOriginNode = nodeRef;

                mode = 'TREND_BULL';
                bullLetterIdx = 0;
                label = formatStrictCBCWaveLabel('TREND_BULL', 0);
                bullLetterIdx = 1;

                rangeBot = lastSwingLow ?? piv.price;
                rangeTop = piv.price;
                inRange = true;
                rangeActiveAfterBreak = true;
                rangeOriginBreakDir = 'bull';
                rangeMacroRefHigh = null;
                rangeMacroRefLow = null;
                lastRangeHigh = null;
                lastRangeLow = null;
                lastRangeHighNode = null;
                lastRangeLowNode = null;
                rangeHighFailed = false;
                rangeLowFailed = false;
                rangeSweepOriginNode = null;
                preRangeSweepBullIdx = 0;
                preRangeSweepBearIdx = 0;
                rangeFlipBrokenPrice = null;
                rangeResolutionState = 'PENDING_SWEEP_OR_CONT';
                microPivotCount = 0;
                microFlipCount = 0;
                nodeMicroPivotCount = 0;
                nodeMicroFlipCount = 0;

                prevMacroHigh = lastMacroHigh;
                lastMacroHigh = piv.price;
                prevMacroLow = lastMacroLow;
                lastMacroLow = lastSwingLow ?? lastMacroLow;
                lastSwingHigh = piv.price;
                lastSwingHighNode = nodeRef;
                isFlipOrBreak = true;
            } else {
                label = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
                bearLetterIdx += 1;
                prevMacroHigh = lastMacroHigh;
                lastMacroHigh = piv.price;
                lastSwingHigh = piv.price;
                lastSwingHighNode = nodeRef;
            }
        }
    }

    const finalNodeRef: WaveNodeRef = { ...nodeRef, label };
    const nextFibPivCount = isFlipOrBreak ? 1 : prev.fibPivCount + 1;

    // Lock 50% only on 3rd, 5th, 7th... pivot of a sequence (e.g. -C, -E, -G),
    // anchoring to the preceding pivot pair (-A,-B; -C,-D; -E,-F) and holding on -D, -F, -H.
    if (
        nextFibPivCount >= 3 &&
        nextFibPivCount % 2 === 1 &&
        prev.prevPivot !== null &&
        prev.lastPivot !== null
    ) {
        const pA = prev.prevPivot;
        const pB = prev.lastPivot;
        nextPrevLegFib50 = (pA.price + pB.price) * 0.5;
        nextFib50StartBar = pA.barIndex;
        const labelA = pA.label ?? '';
        const labelB = pB.label ?? '';
        nextFib50RefLabel = labelA && labelB ? `50% ${labelA},${labelB}` : '50%';
    }

    const hasValidPivotClose = pivotClose !== undefined && Number.isFinite(pivotClose);
    let bodyClosedPastRef: boolean | null = null;
    if (evKind !== null && evRefPx !== null && evDir !== null && hasValidPivotClose) {
        bodyClosedPastRef = evDir === 1 ? (pivotClose as number) > evRefPx : (pivotClose as number) < evRefPx;
    }
    const isWickRejection = bodyClosedPastRef === false && evKind !== null && evKind !== 'MAC_SWEEP';
    const wickRevPct: number | null = isWickRejection && evKind !== null ? getWickRevPct(evKind) : null;

    if (evKind === 'MAC_MSS' && inRange && rangeTop !== null && rangeBot !== null && evDir !== null) {
        if (
            twoWayCtx &&
            twoWayCtx.is1m &&
            twoWayCtx.atr14 > 0 && Number.isFinite(twoWayCtx.atr14) &&
            twoWayCtx.dirEff10 !== null && Number.isFinite(twoWayCtx.dirEff10) &&
            twoWayCtx.exhaust14 !== null && Number.isFinite(twoWayCtx.exhaust14) &&
            twoWayCtx.rawCvd20Ratio !== null && Number.isFinite(twoWayCtx.rawCvd20Ratio)
        ) {
            twoWaySweepProb = computeStrictCBC2WaySweepProb({
                rngAtr: Math.abs(rangeTop - rangeBot) / twoWayCtx.atr14,
                de10: twoWayCtx.dirEff10,
                cvd20Dir: evDir * twoWayCtx.rawCvd20Ratio,
                ex14Dir: evDir * twoWayCtx.exhaust14,
                bodyCls: bodyClosedPastRef ? 1 : 0,
                prevFail: mssOpenedPrevFail ? 1 : 0
            });
        } else {
            twoWaySweepProb = null;
        }
    } else if (!inRange) {
        twoWaySweepProb = null;
    }

    const node: StrictCBCWaveNode = {
        id: piv.id,
        barIndex: piv.barIndex,
        time: piv.time,
        price: piv.price,
        type: piv.type,
        confirmedBarIndex: piv.confirmedBarIndex,
        mode,
        label,
        isFlipOrBreak,
        isSweepEvent,
        isMacroSweep,
        macroSweepDir,
        microAligned,
        rangeResolutionState,
        microPivotCount: nodeMicroPivotCount,
        microFlipCount: nodeMicroFlipCount,
        extRatio: nodeExtRatio,
        extZone: nodeExtZone,
        evKind,
        bodyClosedPastRef,
        isWickRejection,
        wickRevPct,
        failedExtremeKind,
        failedExtremeBouncePct,
        failedExtremeTargetPx
    };

    const nextState: StrictCBCWaveLabelerState = {
        initialized: true,
        mode,
        bullLetterIdx,
        bearLetterIdx,
        rangeBullIdx,
        rangeBearIdx,
        prevMacroHigh,
        prevMacroLow,
        lastMacroHigh,
        lastMacroLow,
        lastMacroExtRatio,
        lastMacroExtZone,
        lastSwingHigh,
        lastSwingLow,
        lastSwingHighNode,
        lastSwingLowNode,
        inRange,
        rangeActiveAfterBreak,
        rangeOriginBreakDir,
        rangeTop,
        rangeBot,
        rangeMacroRefHigh,
        rangeMacroRefLow,
        lastRangeHigh,
        lastRangeLow,
        lastRangeHighNode,
        lastRangeLowNode,
        rangeHighFailed,
        rangeLowFailed,
        prevPivot: prev.lastPivot,
        lastPivot: finalNodeRef,
        prevLegFib50: nextPrevLegFib50,
        fibPivCount: nextFibPivCount,
        fib50StartBar: nextFib50StartBar,
        fib50RefLabel: nextFib50RefLabel,
        lastWaveLabel: label,
        rangeOriginNode,
        preSweepBullIdx,
        preSweepBearIdx,
        rangeSweepOriginNode,
        preRangeSweepBullIdx,
        preRangeSweepBearIdx,
        rangeFlipBrokenPrice,
        rangeResolutionState,
        microPivotCount,
        microFlipCount,
        failedTargetBar,
        failedTargetPx,
        failedSweepKind,
        failedExtremeBar,
        failedExtremePx,
        failedPriorExtremePx,
        failedCloseAlerted,
        prevWasFailedExtreme,
        twoWaySweepProb
    };

    return { nextState, node, macroRef };
}

function clipSegmentToViewport(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number
): [number, number, number, number] | null {
    if (
        !Number.isFinite(x1) || !Number.isFinite(y1) ||
        !Number.isFinite(x2) || !Number.isFinite(y2) ||
        !Number.isFinite(minX) || !Number.isFinite(minY) ||
        !Number.isFinite(maxX) || !Number.isFinite(maxY)
    ) {
        return null;
    }
    const dx = x2 - x1;
    const dy = y2 - y1;
    let t0 = 0;
    let t1 = 1;
    const checks: Array<[number, number]> = [
        [-dx, x1 - minX],
        [dx, maxX - x1],
        [-dy, y1 - minY],
        [dy, maxY - y1]
    ];
    for (let i = 0; i < 4; i++) {
        const [p, q] = checks[i];
        if (p === 0) {
            if (q < 0) return null;
        } else {
            const r = q / p;
            if (p < 0) {
                if (r > t1) return null;
                if (r > t0) t0 = r;
            } else {
                if (r < t0) return null;
                if (r < t1) t1 = r;
            }
        }
    }
    return [x1 + t0 * dx, y1 + t0 * dy, x1 + t1 * dx, y1 + t1 * dy];
}

function drawDashedHorizontalLine(
    g: Graphics,
    x1: number,
    x2: number,
    y: number,
    dash = 6,
    gap = 4,
    chartH?: number
): boolean {
    const start = Math.min(x1, x2);
    const end = Math.max(x1, x2);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(y) || end <= start) {
        return false;
    }
    if (chartH !== undefined && (y < -20 || y > chartH + 20)) {
        return false;
    }
    const step = dash + gap;
    if (!Number.isFinite(step) || step <= 0 || dash <= 0 || (end - start) / step > 1000) {
        g.moveTo(start, y).lineTo(end, y);
        return true;
    }
    let drawn = false;
    for (let x = start; x < end; x += step) {
        const segEnd = Math.min(end, x + dash);
        g.moveTo(x, y).lineTo(segEnd, y);
        drawn = true;
    }
    return drawn;
}

/**
 * Production standalone causal visualizer for the 4-state StrictCBC Wave Labeling engine.
 * Reuses StrictCBCCore directly with zero mutation to core or frozen teacher files.
 */
export class StrictCBCWaveIndicator extends CausalTeacherIndicator<
    StrictCBCWaveConfig,
    StrictCBCWaveTeacherState,
    StrictCBCWaveTelemetry
> {
    public cachedPivots: StrictZigZagPivot[] = [];
    public cachedLegs: StrictZigZagLeg[] = [];
    public cachedWaveNodes: StrictCBCWaveNode[] = [];
    public cachedMacroRefAnnotations: StrictCBCMacroRefAnnotation[] = [];
    public cachedRanges: StrictCBCRangeSegment[] = [];
    public activePivot: { barIndex: number; price: number; type: 'high' | 'low' } | null = null;
    public activeTrades: StrictCBCWaveActiveTrade[] = [];
    public historyTrades: StrictCBCWaveHistoryTrade[] = [];
    public tradeSummary: StrictCBCWaveTradeSummary = computeMacroSweepTradeSummary([], []);
    public cachedFailedCloseBreaks: StrictCBCFailedCloseBreak[] = [];
    public activeFailedWatch: {
        kind: 'MAC_HL' | 'MAC_LH';
        targetBar: number;
        targetPx: number;
        breakPct: number;
        sweepPct: number;
    } | null = null;
    public activeFailedExtremeLine: {
        kind: 'MAC_HL' | 'MAC_LH';
        failedBar: number;
        failedPx: number;
        priorExtremePx: number | null;
        alerted: boolean;
    } | null = null;
    private activeFib50: { price: number; startBar: number; label: string } | null = null;
    private activeRangeMeta: {
        startBar: number;
        endBar: number;
        rangeTop: number;
        rangeBot: number;
        microPivotCount: number;
        microFlipCount: number;
        twoWaySweepProb: number | null;
    } | null = null;

    // Pooled BitmapText container so IndicatorManager hides all labels cleanly on toggle
    private labelContainer: Container | null = null;
    private labelPool: BitmapText[] = [];

    // GPU trade bracket box buffer (isolated under `${this.id}_TRADE_BOXES`)
    private gpuTradeData: Float32Array = new Float32Array(0);
    private gpuTradeCount = 0;
    private gpuTradeKey = '';

    // Live alert deduplication sets (only populated inside update(ds, true))
    private lastAlertedSweepKeys = new Set<string>();
    private lastAlertedWickWarnIds = new Set<number>();
    private lastAlertedFailedExtIds = new Set<number>();
    private lastAlertedCloseBreakIds = new Set<string>();

    private runtimeBaseIntervalMs: number | null = null;
    private lastSyncedLength = -1;
    private lastSyncedRev = -1;

    // Lazy 0-length per-bar typed arrays for zero-allocation crosshair inspection
    private waveModeCodes: Int8Array = new Int8Array(0);
    private inRangeFlags: Int8Array = new Int8Array(0);
    private isSweepFlags: Int8Array = new Int8Array(0);
    private rangeResolutionCodes: Int8Array = new Int8Array(0);
    private microPivotCounts: Int32Array = new Int32Array(0);
    private microFlipCounts: Int32Array = new Int32Array(0);
    private rangeTops: Float64Array = new Float64Array(0);
    private rangeBots: Float64Array = new Float64Array(0);
    private prevLegFib50s: Float64Array = new Float64Array(0);
    private macroExtRatios: Float64Array = new Float64Array(0);
    private macroExtZoneCodes: Int8Array = new Int8Array(0);
    private vcsRatio360s: Float64Array = new Float64Array(0);
    private dirEff10s: Float64Array = new Float64Array(0);
    private exhaust14s: Float64Array = new Float64Array(0);
    private rawCvd20Ratios: Float64Array = new Float64Array(0);
    private isWickRejectionFlags: Int8Array = new Int8Array(0);
    private wickRevPcts: Int16Array = new Int16Array(0);
    private failedExtremeKindCodes: Int8Array = new Int8Array(0);
    private failedExtremeBouncePcts: Int16Array = new Int16Array(0);
    private failedExtremeTargetPrices: Float64Array = new Float64Array(0);
    private failedCloseBreakCodes: Int8Array = new Int8Array(0);
    private twoWaySweepProbs: Float64Array = new Float64Array(0);
    private waveLabelsByBar: string[] = [];

    constructor() {
        super('STRICT_CBC_WAVE', 'Strict CBC Wave [5m]');
        this.currentSymbol = 'BTCUSDT';
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: '5m',
                options: ['Current', '1m', '3m', '5m', '15m', '1h', 'Custom HTF']
            },
            { id: 'customTfMins', name: 'Custom HTF Minutes', type: 'number', value: 60, min: 1, max: 43200, step: 1 },
            {
                id: 'largeCandleSplit',
                name: 'Large Candle Split (Synth3)',
                type: 'select',
                value: '0.40% (Synth3)',
                options: ['Off', '0.40% (Synth3)', '1.00% (Synth3)']
            },
            {
                id: 'sweepLabelMode',
                name: 'Sweep Label Mode',
                type: 'select',
                value: 'Continue + Prefix (U, S V, W)',
                options: ['Continue + Prefix (U, S V, W)', 'Off']
            },
            { id: 'showWaveLabels', name: 'Show Wave Labels', type: 'boolean', value: true },
            { id: 'showMacroRefLabels', name: 'Show Macro Ref Labels (-B / B)', type: 'boolean', value: true },
            { id: 'showRangeLines', name: 'Show Range Lines', type: 'boolean', value: true },
            { id: 'showFib50', name: 'Show 50% Prev Pivot Level', type: 'boolean', value: true },
            { id: 'showConfirmDiamonds', name: 'Show Confirm Diamonds', type: 'boolean', value: false },
            { id: 'showMacroExtensions', name: 'Show Macro Extensions', type: 'boolean', value: true },
            {
                id: 'macroExtFormat',
                name: 'Macro Extension Format',
                type: 'select',
                value: 'Ratio Only',
                options: ['Ratio + Zone', 'Ratio Only', 'Zone Only']
            },
            { id: 'bullTrendColor', name: 'Bull Trend Color (A,B,C)', type: 'color', value: '#9A6700' },
            { id: 'bearTrendColor', name: 'Bear Trend Color (-A,-B,-C)', type: 'color', value: '#7E22CE' },
            { id: 'rangeBullColor', name: 'Range Bull Color (a,b,c)', type: 'color', value: '#15803D' },
            { id: 'rangeBearColor', name: 'Range Bear Color (-a,-b,-c)', type: 'color', value: '#475569' },
            { id: 'sweepColor', name: 'Sweep Annotation Color', type: 'color', value: '#C2410C' },
            { id: 'macroFontSize', name: 'Macro Label Font Size', type: 'number', value: 13, min: 9, max: 28, step: 1 },
            { id: 'microFontSize', name: 'Micro Label Font Size', type: 'number', value: 11, min: 8, max: 24, step: 1 },
            { id: 'fib50FontSize', name: 'Fib 50% Label Font Size', type: 'number', value: 10, min: 8, max: 20, step: 1 },
            { id: 'tradeFontSize', name: 'Trade & Badge Font Size', type: 'number', value: 10, min: 8, max: 20, step: 1 },
            {
                id: 'decisionBadgeMode',
                name: '2-Way Decision Badge Mode',
                type: 'select',
                value: 'Right-Side Offset',
                options: ['Right-Side Offset', 'Always in Range', 'Hide on Micro (a,b..)', 'Legend Only', 'Off']
            },
            { id: 'showActiveTrades', name: 'Show Active Trades', type: 'boolean', value: true },
            { id: 'showHistoryTrades', name: 'Show History Trades', type: 'boolean', value: true },
            { id: 'highlightGoldenTrades', name: 'Highlight Golden Trades (10-16U)', type: 'boolean', value: true },
            { id: 'goldenTradeColor', name: 'Golden 1 Trade Color (P1)', type: 'color', value: '#D97706' },
            { id: 'goldenSniperColor', name: 'Golden 2 Sniper Color (P2/P4)', type: 'color', value: '#B45309' },
            { id: 'enableEPlusWickFade', name: 'Enable E+ Wick Fade Entries (EW★)', type: 'boolean', value: true },
            { id: 'enableMicFlipBody', name: 'Enable Micro Flip Body Entries (MF★)', type: 'boolean', value: true },
            { id: 'ePlusFadeColor', name: 'E+ Wick Fade Color (EW★)', type: 'color', value: '#4338CA' },
            { id: 'micFlipColor', name: 'Micro Flip Body Color (MF★)', type: 'color', value: '#A21CAF' },
            {
                id: 'goldenHighlightRule',
                name: 'Golden Highlight Rule',
                type: 'select',
                value: 'Golden 1 & 2 (Session + VCS>=0.85)',
                options: [
                    'Golden 1 & 2 (Session + VCS>=0.85)',
                    'Golden 1 Only (10-16U + VCS)',
                    'Golden 2 Only (07-16U + VCS + E5a)',
                    'Session Time Only (10-16U)'
                ]
            },
            {
                id: 'sweepSessionFilter',
                name: 'Sweep Session Filter',
                type: 'select',
                value: 'GOLDEN (10-16 UTC)',
                options: ['GOLDEN (10-16 UTC)', 'LDN+OVLP (07-16 UTC)', 'All 24h']
            },
            { id: 'onlyZeroMicroFlips', name: 'Only 0 Micro Flips', type: 'boolean', value: false },
            { id: 'onlyMicroAligned', name: 'Only Micro-Aligned Sweeps (E5a)', type: 'boolean', value: false },
            {
                id: 'indicatorFilterPreset',
                name: '1m Indicator Filter Preset',
                type: 'select',
                value: DEFAULT_STRICT_CBC_INDICATOR_FILTER_PRESET,
                options: [...STRICT_CBC_INDICATOR_FILTER_PRESET_OPTIONS]
            },
            {
                id: 'exitMode',
                name: 'Exit Mode',
                type: 'select',
                value: 'Fixed 3.0R + BE@1.25R',
                options: ['Fixed 3.0R + BE@1.25R', 'Inverse Pivot + 1.5xATR SL']
            },
            { id: 'slAtrMult', name: 'SL ATR14 Multiplier', type: 'number', value: 1.5, min: 0.2, max: 10, step: 0.1 },
            { id: 'tpRMult', name: 'TP R-Multiple', type: 'number', value: 3.0, min: 0.5, max: 20, step: 0.25 },
            { id: 'beTriggerR', name: 'BE Trigger R (Close)', type: 'number', value: 1.25, min: 0, max: 10, step: 0.05 },
            { id: 'feeCostR', name: 'Fee Cost (R)', type: 'number', value: 0.05, min: 0, max: 1, step: 0.01 },
            { id: 'minSlPct', name: 'Min SL % (Skip Quiet, 0=Off)', type: 'number', value: 0.20, min: 0, max: 2.0, step: 0.05 },
            { id: 'roundTripFeePct', name: 'Est. Round-Trip Fee (%)', type: 'number', value: 0.04, min: 0, max: 0.5, step: 0.01 },
            { id: 'accountBalance', name: 'Account Balance ($)', type: 'number', value: 10000, min: 100, max: 100000000, step: 100 },
            { id: 'riskPct', name: 'Risk Per Trade (%)', type: 'number', value: 1.0, min: 0.05, max: 20, step: 0.05 },
            { id: 'showWickRevWarnings', name: 'Show Wick Rev Warnings', type: 'boolean', value: true },
            { id: 'wickWarningMinPct', name: 'Wick Warning Min %', type: 'number', value: 60, min: 50, max: 90, step: 1 },
            { id: 'showFailedExtremeWarnings', name: 'Show Failed-Extreme Warnings (HL/LH)', type: 'boolean', value: true },
            { id: 'showSweepWatchLine', name: 'Show -D/D Sweep Watch Line', type: 'boolean', value: true },
            { id: 'showFailedCloseBreakBadges', name: 'Show Instant -E/E Close-Break Badges', type: 'boolean', value: true },
            { id: 'enableSweepAlerts', name: 'Enable Live Sweep Alerts', type: 'boolean', value: false }
        ];
    }

    public override updateParams(newValues: Record<string, any>): void {
        if (!newValues || typeof newValues !== 'object') return;
        const migrated: Record<string, any> = { ...newValues };
        if (migrated.indicatorFilterPreset === undefined) {
            const legacyPreset = migrateLegacyIndicatorFilterPreset(migrated);
            if (legacyPreset !== null) {
                migrated.indicatorFilterPreset = legacyPreset;
            }
        } else {
            migrated.indicatorFilterPreset = resolveStrictCBCIndicatorFilterPreset(migrated.indicatorFilterPreset);
        }
        delete migrated.minVcsRatio360;
        delete migrated.maxDirEff10;
        delete migrated.exhaustFilterMode;
        delete migrated.cvdFilterMode;
        delete migrated.requireUnchasedCvd20;
        delete migrated.maxDirExhaust14;
        super.updateParams(migrated);
    }

    public getTradeConfig(): StrictCBCWaveTradeConfig {
        const rawSession = this.getParam<string>('sweepSessionFilter', 'GOLDEN (10-16 UTC)');
        const sweepSessionFilter: StrictCBCWaveSessionFilter = rawSession === 'LDN+OVLP (07-16 UTC)' || rawSession === 'All 24h'
            ? rawSession
            : 'GOLDEN (10-16 UTC)';
        const rawExit = this.getParam<string>('exitMode', 'Fixed 3.0R + BE@1.25R');
        const exitMode: StrictCBCWaveExitMode = rawExit === 'Inverse Pivot + 1.5xATR SL'
            ? 'Inverse Pivot + 1.5xATR SL'
            : 'Fixed 3.0R + BE@1.25R';

        const indicatorFilterPreset = resolveStrictCBCIndicatorFilterPreset(
            this.getParam<string>('indicatorFilterPreset', DEFAULT_STRICT_CBC_INDICATOR_FILTER_PRESET)
        );
        const resolved = STRICT_CBC_INDICATOR_FILTER_PRESETS[indicatorFilterPreset];

        return {
            exitMode,
            slAtrMult: this.getParam<number>('slAtrMult', 1.5),
            tpRMult: this.getParam<number>('tpRMult', 3.0),
            beTriggerR: this.getParam<number>('beTriggerR', 1.25),
            feeCostR: this.getParam<number>('feeCostR', 0.05),
            minSlPct: this.getParam<number>('minSlPct', 0.20),
            roundTripFeePct: this.getParam<number>('roundTripFeePct', 0.04),
            accountBalance: this.getParam<number>('accountBalance', 10000),
            riskPct: this.getParam<number>('riskPct', 1.0),
            sweepSessionFilter,
            onlyZeroMicroFlips: this.getParam<boolean>('onlyZeroMicroFlips', false),
            onlyMicroAligned: this.getParam<boolean>('onlyMicroAligned', false),
            indicatorFilterPreset,
            minVcsRatio360: resolved.minVcsRatio360,
            maxDirEff10: resolved.maxDirEff10,
            exhaustFilterMode: resolved.exhaustFilterMode,
            cvdFilterMode: resolved.cvdFilterMode,
            enableEPlusWickFade: this.getParam<boolean>('enableEPlusWickFade', true),
            enableMicFlipBody: this.getParam<boolean>('enableMicFlipBody', true)
        };
    }

    public getGoldenHighlightRule(): StrictCBCGoldenHighlightRule {
        const raw = this.getParam<string>('goldenHighlightRule', 'Golden 1 & 2 (Session + VCS>=0.85)');
        if (
            raw === 'Golden 1 Only (10-16U + VCS)' ||
            raw === 'Golden 2 Only (07-16U + VCS + E5a)' ||
            raw === 'Session Time Only (10-16U)'
        ) {
            return raw;
        }
        return 'Golden 1 & 2 (Session + VCS>=0.85)';
    }

    public exportTradeJournalMarkdown(symbol?: string): string {
        const sym = symbol || this.currentSymbol || 'BTCUSDT';
        return exportMacroSweepJournalMarkdown(
            sym,
            this.activeTrades,
            this.historyTrades,
            this.tradeSummary,
            this.getTradeConfig()
        );
    }

    public override getExportSpec(): CausalTeacherExportSpec<StrictCBCWaveTelemetry> {
        return {
            exportId: 'STRICT_CBC_WAVE',
            schemaVersion: '1.0.0',
            role: 'SECONDARY_CONTEXT',
            columns: [
                { name: 'bar_index', type: 'number', extract: t => t.barIndex },
                { name: 'timestamp', type: 'number', extract: t => t.timestamp },
                { name: 'wave_mode', type: 'string', extract: t => t.waveMode },
                { name: 'wave_label', type: 'string', extract: t => t.waveLabel },
                { name: 'in_range', type: 'boolean', extract: t => t.inRange },
                { name: 'range_resolution_state', type: 'string', extract: t => t.rangeResolutionState },
                { name: 'micro_pivot_count', type: 'number', extract: t => t.microPivotCount },
                { name: 'micro_flip_count', type: 'number', extract: t => t.microFlipCount },
                { name: 'micro_aligned', type: 'boolean', extract: t => t.waveNodesOnBar.some(n => Boolean(n.isMacroSweep && n.microAligned)) },
                { name: 'range_top', type: 'number', nullable: true, extract: t => t.rangeTop },
                { name: 'range_bot', type: 'number', nullable: true, extract: t => t.rangeBot },
                { name: 'prev_leg_fib50', type: 'number', nullable: true, extract: t => t.prevLegFib50 },
                { name: 'fib50_start_bar', type: 'number', nullable: true, extract: t => t.fib50StartSnapshot?.barIndex ?? null },
                { name: 'fib50_ref_label', type: 'string', extract: t => t.fib50RefLabel },
                { name: 'macro_ext_ratio', type: 'number', nullable: true, extract: t => t.macroExtRatio },
                { name: 'macro_ext_zone', type: 'string', extract: t => t.macroExtZone },
                { name: 'ev_kind', type: 'string', nullable: true, extract: t => t.evKind ?? null },
                { name: 'body_closed_past_ref', type: 'boolean', nullable: true, extract: t => t.bodyClosedPastRef ?? null },
                { name: 'is_wick_rejection', type: 'boolean', extract: t => Boolean(t.isWickRejection) },
                { name: 'failed_extreme_kind', type: 'string', nullable: true, extract: t => t.failedExtremeKind ?? null },
                { name: 'failed_extreme_bounce_pct', type: 'number', nullable: true, extract: t => t.failedExtremeBouncePct ?? null },
                { name: 'failed_close_break_kind', type: 'string', nullable: true, extract: t => t.failedCloseBreakOnBar?.kind ?? null },
                { name: 'vcs_ratio_360', type: 'number', nullable: true, extract: t => t.vcsRatio360 ?? null },
                { name: 'dir_eff_10', type: 'number', nullable: true, extract: t => t.dirEff10 ?? null },
                { name: 'exhaust_14', type: 'number', nullable: true, extract: t => t.exhaust14 ?? null },
                { name: 'cvd_20m_ratio', type: 'number', nullable: true, extract: t => t.rawCvd20Ratio ?? null },
                { name: 'cvd_div30_dir', type: 'number', nullable: true, extract: t => t.cvdDiv30Dir ?? null },
                { name: 'cvd_div60_dir', type: 'number', nullable: true, extract: t => t.cvdDiv60Dir ?? null },
                { name: 'is_sweep_event', type: 'boolean', extract: t => t.isSweepEvent },
                { name: 'confirmed_wave_event', type: 'string', extract: t => t.confirmedWaveEvent },
                { name: 'pivot_bar_index', type: 'number', nullable: true, extract: t => t.confirmedPivotsOnBar.length > 0 ? t.confirmedPivotsOnBar[t.confirmedPivotsOnBar.length - 1].barIndex : null },
                { name: 'pivot_price', type: 'number', nullable: true, extract: t => t.confirmedPivotsOnBar.length > 0 ? t.confirmedPivotsOnBar[t.confirmedPivotsOnBar.length - 1].price : null },
                { name: 'pivot_type', type: 'string', nullable: true, extract: t => t.confirmedPivotsOnBar.length > 0 ? t.confirmedPivotsOnBar[t.confirmedPivotsOnBar.length - 1].type : null },
                { name: 'atr_14', type: 'number', nullable: true, extract: t => t.atr14 > 0 ? t.atr14 : null },
                { name: 'm1_mode', type: 'string', nullable: true, extract: t => t.m1Mode ?? null },
                { name: 'm1_in_range', type: 'boolean', nullable: true, extract: t => t.m1InRange ?? null },
                { name: 'm1_leg_pivots', type: 'number', nullable: true, extract: t => t.m1LegPivots ?? null },
                { name: 'm1_leg_mss_flips', type: 'number', nullable: true, extract: t => t.m1LegMssFlips ?? null },
                { name: 'm1_leg_mac_sweeps_bull', type: 'number', nullable: true, extract: t => t.m1LegMacSweepsBull ?? null },
                { name: 'm1_leg_mac_sweeps_bear', type: 'number', nullable: true, extract: t => t.m1LegMacSweepsBear ?? null },
                { name: 'm1_leg_mic_sweeps', type: 'number', nullable: true, extract: t => t.m1LegMicSweeps ?? null },
                { name: 'm1_leg_hl_count', type: 'number', nullable: true, extract: t => t.m1LegHlCount ?? null },
                { name: 'm1_leg_lh_count', type: 'number', nullable: true, extract: t => t.m1LegLhCount ?? null },
                { name: 'm1_leg_body_close_ratio', type: 'number', nullable: true, extract: t => t.m1LegBodyCloseRatio ?? null },
                { name: 'two_way_sweep_prob', type: 'number', nullable: true, extract: t => t.twoWaySweepProb ?? null }
            ]
        };
    }

    public getEffectiveTfMs(chartTfMs: number): number {
        const mode = this.getParam<string>('timeframe', '5m');
        if (mode === 'Current') return chartTfMs;
        if (mode === 'Custom' || mode === 'Custom HTF') {
            const mins = Math.max(1, this.getParam<number>('customTfMins', 60));
            return Math.max(mins * 60 * 1000, chartTfMs);
        }
        const parsedMs = TimeframeResampler.parseMs(mode.toLowerCase());
        return parsedMs <= chartTfMs ? chartTfMs : parsedMs;
    }

    protected override onParamsUpdated(): void {
        super.onParamsUpdated();
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.cachedWaveNodes = [];
        this.cachedMacroRefAnnotations = [];
        this.cachedRanges = [];
        this.cachedFailedCloseBreaks = [];
        this.activePivot = null;
        this.activeFailedWatch = null;
        this.activeFailedExtremeLine = null;
        this.activeFib50 = null;
        this.activeRangeMeta = null;
        this.activeTrades = [];
        this.historyTrades = [];
        this.tradeSummary = computeMacroSweepTradeSummary([], []);
        this.gpuTradeCount = 0;
        this.gpuTradeKey = '';
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        const tf = this.getParam<string>('timeframe', '5m');
        this.name = tf === 'Current'
            ? 'Strict CBC Wave'
            : `Strict CBC Wave [${tf}]`;
    }

    protected override onStateHashKey(): string {
        const baseMs = this.runtimeBaseIntervalMs ?? 60_000;
        const tfMs = this.getEffectiveTfMs(baseMs);
        const split = this.getParam<string>('largeCandleSplit', '0.40% (Synth3)');
        const sweepMode = this.getParam<string>('sweepLabelMode', 'Continue + Prefix (U, S V, W)');
        return `base=${baseMs}|tf=${tfMs}|split=${split}|sweep=${sweepMode}`;
    }

    public override createConfig(): StrictCBCWaveConfig {
        const tf = this.getParam<string>('timeframe', '5m');
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? 60_000;
        const zoneIntervalMs = this.getEffectiveTfMs(baseIntervalMs);
        const isHTF = zoneIntervalMs > baseIntervalMs;
        const largeCandleSplit = this.getParam<ChronosLargeCandleSplitMode>('largeCandleSplit', '0.40% (Synth3)');
        const rawSweepMode = this.getParam<string>('sweepLabelMode', 'Continue + Prefix (U, S V, W)');
        const sweepLabelMode: StrictCBCSweepLabelMode = rawSweepMode === 'Off'
            ? 'Off'
            : 'Continue + Prefix (U, S V, W)';
        return {
            symbol: this.currentSymbol || 'BTCUSDT',
            timeframe: tf,
            baseIntervalMs,
            zoneIntervalMs,
            expectedBarsPerBucket: Math.max(1, Math.round(zoneIntervalMs / baseIntervalMs)),
            isHTF,
            largeCandleSplit,
            sweepLabelMode
        };
    }

    public override createInitialTeacherState(_config: StrictCBCWaveConfig): StrictCBCWaveTeacherState {
        return {
            cbcState: null,
            prevPivot: null,
            subIdx: 0,
            resetPending: true,
            phaseHighChartBar: 0,
            phaseLowChartBar: 0,
            phaseHighTime: 0,
            phaseLowTime: 0,
            phaseHighClose: NaN,
            phaseLowClose: NaN,
            prevTimestamp: null,
            formingBucket: null,
            eventSeq: 0,
            waveState: createInitialWaveLabelerState(),
            atrState: null,
            vcsState: null,
            exhaustState: null,
            cvdProxyState: createInitialCVDProxyState(),
            closeHistory: Object.freeze([]),
            prevClose: null,
            m1CbcState: null,
            m1PrevPivot: null,
            m1SubIdx: 0,
            m1ResetPending: true,
            m1PhaseHighClose: NaN,
            m1PhaseLowClose: NaN,
            m1WaveState: createInitialWaveLabelerState(),
            m1LegPivots: 0,
            m1LegMssFlips: 0,
            m1LegMacSweepsBull: 0,
            m1LegMacSweepsBear: 0,
            m1LegMicSweeps: 0,
            m1LegHlCount: 0,
            m1LegLhCount: 0,
            m1LegBrkTotal: 0,
            m1LegBrkBody: 0
        };
    }

    protected override mapTelemetryToBarValue(telemetry: StrictCBCWaveTelemetry): number {
        return telemetry.prevLegFib50 ?? 0;
    }

    private buildWaveEvent(
        node: StrictCBCWaveNode,
        waveState: StrictCBCWaveLabelerState,
        confirmationBarIndex: number,
        confirmationTimestamp: number,
        config: StrictCBCWaveConfig,
        seq: number,
        atr14: number,
        m1Context: {
            readonly m1Mode: StrictCBCWaveMode | null;
            readonly m1InRange: boolean | null;
            readonly m1LegPivots: number | null;
            readonly m1LegMssFlips: number | null;
            readonly m1LegMacSweepsBull: number | null;
            readonly m1LegMacSweepsBear: number | null;
            readonly m1LegMicSweeps: number | null;
            readonly m1LegHlCount: number | null;
            readonly m1LegLhCount: number | null;
            readonly m1LegBodyCloseRatio: number | null;
        }
    ): CausalTeacherEvent {
        return {
            eventId: `${this.id}_${config.symbol}_${config.timeframe}_${confirmationTimestamp}_${seq}`,
            eventType: `WAVE_${node.mode}_${node.isFlipOrBreak ? 'SHIFT' : 'CONT'}`,
            direction: node.type === 'high' ? 'bear' : 'bull',
            sourceBarIndex: node.barIndex,
            sourceTimestamp: node.time,
            confirmationBarIndex,
            confirmationTimestamp,
            structuralContext: {
                pivotId: node.id,
                pivotPrice: node.price,
                pivotType: node.type,
                waveMode: node.mode,
                waveLabel: node.label,
                isSweepEvent: Boolean(node.isSweepEvent),
                isMacroSweep: Boolean(node.isMacroSweep),
                macroSweepDir: node.macroSweepDir ?? null,
                microAligned: Boolean(node.microAligned),
                rangeResolutionState: node.rangeResolutionState ?? waveState.rangeResolutionState,
                microPivotCount: node.microPivotCount ?? waveState.microPivotCount,
                microFlipCount: node.microFlipCount ?? waveState.microFlipCount,
                extRatio: node.extRatio ?? null,
                extZone: node.extZone ?? 'NONE',
                evKind: node.evKind ?? null,
                bodyClosedPastRef: node.bodyClosedPastRef ?? null,
                isWickRejection: Boolean(node.isWickRejection),
                wickRevPct: node.wickRevPct ?? null,
                failedExtremeKind: node.failedExtremeKind ?? null,
                failedExtremeBouncePct: node.failedExtremeBouncePct ?? null,
                failedExtremeTargetPx: node.failedExtremeTargetPx ?? null,
                prevLegFib50: waveState.prevLegFib50,
                fib50RefLabel: waveState.fib50RefLabel,
                inRange: waveState.inRange,
                rangeTop: waveState.rangeTop,
                rangeBot: waveState.rangeBot,
                twoWaySweepProb: waveState.twoWaySweepProb,
                atr14: atr14 > 0 ? atr14 : null,
                m1Mode: m1Context.m1Mode,
                m1InRange: m1Context.m1InRange,
                m1LegPivots: m1Context.m1LegPivots,
                m1LegMssFlips: m1Context.m1LegMssFlips,
                m1LegMacSweepsBull: m1Context.m1LegMacSweepsBull,
                m1LegMacSweepsBear: m1Context.m1LegMacSweepsBear,
                m1LegMicSweeps: m1Context.m1LegMicSweeps,
                m1LegHlCount: m1Context.m1LegHlCount,
                m1LegLhCount: m1Context.m1LegLhCount,
                m1LegBodyCloseRatio: m1Context.m1LegBodyCloseRatio,
                timeframe: config.timeframe,
                largeCandleSplit: config.largeCandleSplit,
                sweepLabelMode: config.sweepLabelMode
            }
        };
    }

    public override stepBar(
        candle: CausalTeacherBar,
        barIndex: number,
        prevState: StrictCBCWaveTeacherState,
        config: StrictCBCWaveConfig,
        isDiscontinuity: boolean
    ): CausalTeacherStepResult<StrictCBCWaveTeacherState, StrictCBCWaveTelemetry> {
        const hasMissingBaseBar =
            prevState.prevTimestamp !== null &&
            candle.time !== prevState.prevTimestamp + config.baseIntervalMs;
        const resetActive = barIndex === 0 || isDiscontinuity || hasMissingBaseBar;

        const atrRes = updateWilderATR(
            candle.high,
            candle.low,
            resetActive ? null : prevState.prevClose,
            ATR_PERIOD,
            resetActive ? undefined : (prevState.atrState ?? undefined),
            resetActive
        );
        const nextAtrState: ATRPeriodState = atrRes.nextState;
        const atr14 = atrRes.isValid ? atrRes.atrValue : 0;
        const nextPrevClose = Number.isFinite(candle.close) ? candle.close : null;

        // VolumeCandleSize_Ratio_360 strictly on 1m base timeframe (matches VolumeCandleSizeIndicator.ts & ML1_CONFIG_D)
        let nextVcsState: VolumeCandleSizeState | null = null;
        let vcsRatio360: number | null = null;
        if (config.baseIntervalMs === 60_000) {
            const vcsRes = updateVolumeCandleSize(
                candle.high,
                candle.low,
                candle.volume,
                VCS_PERIOD,
                resetActive ? undefined : (prevState.vcsState ?? undefined),
                resetActive
            );
            nextVcsState = vcsRes.nextState;
            vcsRatio360 = vcsRes.isRatioValid && Number.isFinite(vcsRes.ratio) ? vcsRes.ratio : null;
        }

        // Causal Exhaustion_14 (CCI_14) and shared OHLCV CVD Proxy strictly on 1m base timeframe
        let nextExhaustState: ExhaustionPeriodState | null = null;
        let exhaust14: number | null = null;
        let nextCvdProxyState: CVDProxyState | null = null;
        let rawCvd20Ratio: number | null = null;
        let cvdDiv30Dir: 1 | -1 | 0 | null = null;
        let cvdDiv60Dir: 1 | -1 | 0 | null = null;
        if (config.baseIntervalMs === 60_000) {
            const exRes = updateExhaustionCCI(
                candle.high,
                candle.low,
                candle.close,
                EXHAUST_PERIOD,
                resetActive ? undefined : (prevState.exhaustState ?? undefined),
                resetActive
            );
            nextExhaustState = exRes.nextState;
            exhaust14 = exRes.isValid && Number.isFinite(exRes.cciValue) ? exRes.cciValue : null;

            const cvdRes = stepCVDProxy(
                candle.high,
                candle.low,
                candle.close,
                candle.volume,
                resetActive ? null : prevState.cvdProxyState,
                resetActive
            );
            nextCvdProxyState = cvdRes.nextState;
            rawCvd20Ratio = cvdRes.cvdRatio20;
            cvdDiv30Dir = cvdRes.unbrokenRun >= 31 ? cvdRes.div30Dir : null;
            cvdDiv60Dir = cvdRes.unbrokenRun >= 61 ? cvdRes.div60Dir : null;
        }

        // Causal DirectionalEfficiency_10 on any timeframe (null during warmup / gap)
        const baseCloses = resetActive ? [] : prevState.closeHistory;
        const nextCloseHistory: readonly number[] = Number.isFinite(candle.close)
            ? Object.freeze([...baseCloses, candle.close].slice(-(DIR_EFF_PERIOD + 1)))
            : Object.freeze([]);
        const dirEff10 = computeDirectionalEfficiency10(nextCloseHistory);

        const cbcCandleBase: StrictCBCCandle = {
            time: candle.time,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close
        };

        const trackM1 = config.isHTF && config.baseIntervalMs === 60_000;
        let nextM1CbcState: StrictCBCState | null = null;
        let nextM1PrevPivot: StrictZigZagPivot | null = null;
        let nextM1SubIdx = 0;
        let nextM1ResetPending = true;
        let nextM1PhaseHighClose = NaN;
        let nextM1PhaseLowClose = NaN;
        let nextM1WaveState: StrictCBCWaveLabelerState = prevState.m1WaveState;
        let m1LegPivots = 0;
        let m1LegMssFlips = 0;
        let m1LegMacSweepsBull = 0;
        let m1LegMacSweepsBear = 0;
        let m1LegMicSweeps = 0;
        let m1LegHlCount = 0;
        let m1LegLhCount = 0;
        let m1LegBrkTotal = 0;
        let m1LegBrkBody = 0;

        if (trackM1) {
            const m1UseReset = resetActive || prevState.m1CbcState == null || prevState.m1ResetPending !== false;
            const m1Step: {
                readonly nextState: StrictCBCState;
                readonly confirmedPivot: StrictZigZagPivot | null;
            } = m1UseReset
                ? stepStrictCBCWithReset(
                    cbcCandleBase,
                    barIndex,
                    prevState.m1CbcState ?? null,
                    prevState.m1PrevPivot ?? null,
                    isDiscontinuity || hasMissingBaseBar
                )
                : stepStrictCBC(cbcCandleBase, barIndex, prevState.m1CbcState!);

            nextM1CbcState = m1Step.nextState;
            const m1ConfirmedPivot = m1Step.confirmedPivot;
            nextM1PrevPivot = m1ConfirmedPivot
                ? m1ConfirmedPivot
                : (m1UseReset ? null : (prevState.m1PrevPivot ?? null));
            nextM1SubIdx = barIndex + 1;
            nextM1ResetPending = false;

            const m1Close = Number.isFinite(candle.close) ? candle.close : NaN;
            const m1PreFlipHighClose = (!m1UseReset && prevState.m1CbcState!.isBullish && candle.high > prevState.m1CbcState!.phaseHigh)
                ? m1Close
                : (m1UseReset ? m1Close : prevState.m1PhaseHighClose);
            const m1PreFlipLowClose = (!m1UseReset && !prevState.m1CbcState!.isBullish && candle.low < prevState.m1CbcState!.phaseLow)
                ? m1Close
                : (m1UseReset ? m1Close : prevState.m1PhaseLowClose);
            nextM1PhaseHighClose = nextM1CbcState.phaseHighIdx === barIndex
                ? m1Close
                : (m1UseReset ? m1Close : prevState.m1PhaseHighClose);
            nextM1PhaseLowClose = nextM1CbcState.phaseLowIdx === barIndex
                ? m1Close
                : (m1UseReset ? m1Close : prevState.m1PhaseLowClose);

            nextM1WaveState = m1UseReset || !prevState.m1WaveState ? createInitialWaveLabelerState() : prevState.m1WaveState;
            if (!resetActive) {
                m1LegPivots = prevState.m1LegPivots ?? 0;
                m1LegMssFlips = prevState.m1LegMssFlips ?? 0;
                m1LegMacSweepsBull = prevState.m1LegMacSweepsBull ?? 0;
                m1LegMacSweepsBear = prevState.m1LegMacSweepsBear ?? 0;
                m1LegMicSweeps = prevState.m1LegMicSweeps ?? 0;
                m1LegHlCount = prevState.m1LegHlCount ?? 0;
                m1LegLhCount = prevState.m1LegLhCount ?? 0;
                m1LegBrkTotal = prevState.m1LegBrkTotal ?? 0;
                m1LegBrkBody = prevState.m1LegBrkBody ?? 0;
            }
            if (m1ConfirmedPivot) {
                const m1PivotClose = m1ConfirmedPivot.type === 'high' ? m1PreFlipHighClose : m1PreFlipLowClose;
                const m1WaveRes = stepStrictCBCWaveLabeler(nextM1WaveState, m1ConfirmedPivot, config.sweepLabelMode, m1PivotClose);
                nextM1WaveState = m1WaveRes.nextState;
                const n = m1WaveRes.node;
                m1LegPivots += 1;
                if (n.evKind === 'MAC_MSS') {
                    m1LegMssFlips += 1;
                } else if (n.evKind === 'MAC_SWEEP') {
                    if (n.macroSweepDir === 1 || (n.macroSweepDir == null && n.type === 'high')) {
                        m1LegMacSweepsBull += 1;
                    } else {
                        m1LegMacSweepsBear += 1;
                    }
                } else if (n.evKind === 'MIC_SWEEP') {
                    m1LegMicSweeps += 1;
                }
                if (n.failedExtremeKind === 'MAC_HL') {
                    m1LegHlCount += 1;
                } else if (n.failedExtremeKind === 'MAC_LH') {
                    m1LegLhCount += 1;
                }
                if (n.evKind === 'MAC_BRK' || n.evKind === 'MIC_BRK') {
                    m1LegBrkTotal += 1;
                    if (n.bodyClosedPastRef === true) m1LegBrkBody += 1;
                }
            }
        }

        const m1Telemetry = trackM1 ? {
            m1Mode: nextM1WaveState.mode,
            m1InRange: nextM1WaveState.inRange,
            m1LegPivots,
            m1LegMssFlips,
            m1LegMacSweepsBull,
            m1LegMacSweepsBear,
            m1LegMicSweeps,
            m1LegHlCount,
            m1LegLhCount,
            m1LegBodyCloseRatio: m1LegBrkTotal > 0 ? m1LegBrkBody / m1LegBrkTotal : null
        } : {
            m1Mode: null,
            m1InRange: null,
            m1LegPivots: null,
            m1LegMssFlips: null,
            m1LegMacSweepsBull: null,
            m1LegMacSweepsBear: null,
            m1LegMicSweeps: null,
            m1LegHlCount: null,
            m1LegLhCount: null,
            m1LegBodyCloseRatio: null
        };

        const emptyM1StateFields = {
            m1CbcState: null,
            m1PrevPivot: null,
            m1SubIdx: 0,
            m1ResetPending: true,
            m1PhaseHighClose: NaN,
            m1PhaseLowClose: NaN,
            m1WaveState: prevState.m1WaveState,
            m1LegPivots: 0,
            m1LegMssFlips: 0,
            m1LegMacSweepsBull: 0,
            m1LegMacSweepsBear: 0,
            m1LegMicSweeps: 0,
            m1LegHlCount: 0,
            m1LegLhCount: 0,
            m1LegBrkTotal: 0,
            m1LegBrkBody: 0
        };

        // ---------------------------------------------------------------------
        // MODE 1: Native Chart Timeframe
        // ---------------------------------------------------------------------
        if (!config.isHTF) {
            if (config.largeCandleSplit === 'Off') {
                const useReset = resetActive || prevState.cbcState === null || prevState.resetPending;
                const baseWaveState = useReset ? createInitialWaveLabelerState() : prevState.waveState;

                const stepResult: {
                    readonly nextState: StrictCBCState;
                    readonly confirmedPivot: StrictZigZagPivot | null;
                } = useReset
                    ? stepStrictCBCWithReset(
                        cbcCandleBase,
                        barIndex,
                        prevState.cbcState,
                        prevState.prevPivot,
                        isDiscontinuity || hasMissingBaseBar
                    )
                    : stepStrictCBC(cbcCandleBase, barIndex, prevState.cbcState!);

                const nextCbcState = stepResult.nextState;
                const confirmedPivot = stepResult.confirmedPivot;
                const nextPrevPivot = confirmedPivot
                    ? confirmedPivot
                    : (useReset ? null : prevState.prevPivot);

                let nextWaveState = baseWaveState;
                let nextEventSeq = prevState.eventSeq;
                const events: CausalTeacherEvent[] = [];
                const waveNodesOnBar: StrictCBCWaveNode[] = [];
                const macroRefAnnotationsOnBar: StrictCBCMacroRefAnnotation[] = [];

                const candleClose = Number.isFinite(candle.close) ? candle.close : NaN;
                const failedCloseBreakOnBar = !useReset
                    ? evalFailedCloseBreak(nextWaveState, barIndex, candle.time, candleClose)
                    : null;
                if (failedCloseBreakOnBar) {
                    nextWaveState = { ...nextWaveState, failedCloseAlerted: true };
                }
                const preFlipHighClose = (!useReset && prevState.cbcState!.isBullish && candle.high > prevState.cbcState!.phaseHigh)
                    ? candleClose
                    : (useReset ? candleClose : prevState.phaseHighClose);
                const preFlipLowClose = (!useReset && !prevState.cbcState!.isBullish && candle.low < prevState.cbcState!.phaseLow)
                    ? candleClose
                    : (useReset ? candleClose : prevState.phaseLowClose);
                const nextPhaseHighClose = nextCbcState.phaseHighIdx === barIndex
                    ? candleClose
                    : (useReset ? candleClose : prevState.phaseHighClose);
                const nextPhaseLowClose = nextCbcState.phaseLowIdx === barIndex
                    ? candleClose
                    : (useReset ? candleClose : prevState.phaseLowClose);

                if (confirmedPivot) {
                    const pivotClose = confirmedPivot.type === 'high' ? preFlipHighClose : preFlipLowClose;
                    const waveRes = stepStrictCBCWaveLabeler(nextWaveState, confirmedPivot, config.sweepLabelMode, pivotClose, {
                        is1m: config.baseIntervalMs === 60_000,
                        atr14,
                        dirEff10,
                        exhaust14,
                        rawCvd20Ratio
                    });
                    nextWaveState = waveRes.nextState;
                    waveNodesOnBar.push(waveRes.node);
                    if (waveRes.macroRef) macroRefAnnotationsOnBar.push(waveRes.macroRef);
                    nextEventSeq += 1;
                    events.push(this.buildWaveEvent(waveRes.node, nextWaveState, barIndex, candle.time, config, nextEventSeq, atr14, m1Telemetry));
                }

                const lastNode = waveNodesOnBar.length > 0 ? waveNodesOnBar[waveNodesOnBar.length - 1] : null;
                const activeSnap = nextCbcState.isBullish
                    ? { barIndex: nextCbcState.phaseHighIdx, price: nextCbcState.phaseHigh, type: 'high' as const }
                    : { barIndex: nextCbcState.phaseLowIdx, price: nextCbcState.phaseLow, type: 'low' as const };

                return {
                    nextState: {
                        cbcState: nextCbcState,
                        prevPivot: nextPrevPivot,
                        subIdx: barIndex + 1,
                        resetPending: false,
                        phaseHighChartBar: nextCbcState.phaseHighIdx,
                        phaseLowChartBar: nextCbcState.phaseLowIdx,
                        phaseHighTime: nextCbcState.phaseHighTime,
                        phaseLowTime: nextCbcState.phaseLowTime,
                        phaseHighClose: nextPhaseHighClose,
                        phaseLowClose: nextPhaseLowClose,
                        prevTimestamp: candle.time,
                        formingBucket: null,
                        eventSeq: nextEventSeq,
                        waveState: nextWaveState,
                        atrState: nextAtrState,
                        vcsState: nextVcsState,
                        exhaustState: nextExhaustState,
                        cvdProxyState: nextCvdProxyState,
                        closeHistory: nextCloseHistory,
                        prevClose: nextPrevClose,
                        ...emptyM1StateFields
                    },
                    telemetry: {
                        barIndex,
                        timestamp: candle.time,
                        waveMode: nextWaveState.mode,
                        waveLabel: nextWaveState.lastWaveLabel,
                        inRange: nextWaveState.inRange,
                        rangeResolutionState: nextWaveState.rangeResolutionState,
                        twoWaySweepProb: nextWaveState.twoWaySweepProb,
                        microPivotCount: nextWaveState.microPivotCount,
                        microFlipCount: nextWaveState.microFlipCount,
                        atr14,
                        vcsRatio360,
                        dirEff10,
                        exhaust14,
                        rawCvd20Ratio,
                        cvdDiv30Dir,
                        cvdDiv60Dir,
                        ...m1Telemetry,
                        rangeTop: nextWaveState.rangeTop,
                        rangeBot: nextWaveState.rangeBot,
                        prevLegFib50: nextWaveState.prevLegFib50,
                        fib50StartSnapshot: nextWaveState.fib50StartBar !== null
                            ? { barIndex: nextWaveState.fib50StartBar }
                            : null,
                        fib50RefLabel: nextWaveState.fib50RefLabel,
                        macroExtRatio: nextWaveState.lastMacroExtRatio,
                        macroExtZone: nextWaveState.lastMacroExtZone,
                        evKind: lastNode?.evKind ?? null,
                        bodyClosedPastRef: lastNode?.bodyClosedPastRef ?? null,
                        isWickRejection: Boolean(lastNode?.isWickRejection),
                        wickRevPct: lastNode?.wickRevPct ?? null,
                        failedExtremeKind: lastNode?.failedExtremeKind ?? null,
                        failedExtremeBouncePct: lastNode?.failedExtremeBouncePct ?? null,
                        failedExtremeTargetPx: lastNode?.failedExtremeTargetPx ?? null,
                        failedTargetSnapshot: nextWaveState.failedTargetBar !== null
                            ? { barIndex: nextWaveState.failedTargetBar }
                            : null,
                        failedTargetPx: nextWaveState.failedTargetPx,
                        failedSweepKind: nextWaveState.failedSweepKind,
                        failedCloseBreakOnBar,
                        failedExtremeSnapshot: nextWaveState.failedExtremeBar !== null
                            ? { barIndex: nextWaveState.failedExtremeBar }
                            : null,
                        failedExtremePx: nextWaveState.failedExtremePx,
                        failedPriorExtremePx: nextWaveState.failedPriorExtremePx,
                        failedCloseAlerted: nextWaveState.failedCloseAlerted,
                        confirmedWaveEvent: lastNode ? lastNode.label : '',
                        isSweepEvent: waveNodesOnBar.some(n => Boolean(n.isSweepEvent)),
                        confirmedPivotsOnBar: confirmedPivot ? [confirmedPivot] : [],
                        waveNodesOnBar,
                        macroRefAnnotationsOnBar,
                        activePivotSnapshot: activeSnap
                    },
                    events
                };
            }

            // Native TF with largeCandleSplit ('0.40% (Synth3)' | '1.00% (Synth3)')
            const subCandles = splitLarge5mCandleInto3Synth({
                time: candle.time,
                open: candle.open,
                high: candle.high,
                low: candle.low,
                close: candle.close,
                peakChartBar: barIndex,
                troughChartBar: barIndex,
                splitMode: config.largeCandleSplit
            });

            let st = prevState.cbcState;
            let pPivot = resetActive ? null : prevState.prevPivot;
            let subIdx = resetActive ? 0 : prevState.subIdx;
            const candleClose = Number.isFinite(candle.close) ? candle.close : NaN;
            let phBar = resetActive ? barIndex : prevState.phaseHighChartBar;
            let plBar = resetActive ? barIndex : prevState.phaseLowChartBar;
            let phTime = resetActive ? candle.time : prevState.phaseHighTime;
            let plTime = resetActive ? candle.time : prevState.phaseLowTime;
            let phClose = resetActive ? candleClose : prevState.phaseHighClose;
            let plClose = resetActive ? candleClose : prevState.phaseLowClose;
            let nextEventSeq = prevState.eventSeq;
            let waveState = (resetActive || prevState.resetPending)
                ? createInitialWaveLabelerState()
                : prevState.waveState;

            const failedCloseBreakOnBar = (!resetActive && !prevState.resetPending)
                ? evalFailedCloseBreak(waveState, barIndex, candle.time, candleClose)
                : null;
            if (failedCloseBreakOnBar) {
                waveState = { ...waveState, failedCloseAlerted: true };
            }

            const confirmedPivotsOnBar: StrictZigZagPivot[] = [];
            const waveNodesOnBar: StrictCBCWaveNode[] = [];
            const macroRefAnnotationsOnBar: StrictCBCMacroRefAnnotation[] = [];
            const events: CausalTeacherEvent[] = [];

            for (let s = 0; s < subCandles.length; s++) {
                const sc = subCandles[s];
                const subCandle: StrictCBCCandle = {
                    time: sc.time,
                    open: sc.open,
                    high: sc.high,
                    low: sc.low,
                    close: sc.close
                };
                const subDisc = (resetActive || prevState.resetPending) && s === 0;
                const useReset = subIdx === 0 || subDisc || st === null;

                const stepResult: {
                    readonly nextState: StrictCBCState;
                    readonly confirmedPivot: StrictZigZagPivot | null;
                } = useReset
                    ? stepStrictCBCWithReset(subCandle, subIdx, st, pPivot, subDisc)
                    : stepStrictCBC(subCandle, subIdx, st!);

                st = stepResult.nextState;

                const preFlipHighClose = st.phaseHighIdx === subIdx ? candleClose : phClose;
                const preFlipLowClose = st.phaseLowIdx === subIdx ? candleClose : plClose;

                if (st.phaseHighIdx === subIdx) {
                    phBar = barIndex;
                    phTime = candle.time;
                    phClose = candleClose;
                }
                if (st.phaseLowIdx === subIdx) {
                    plBar = barIndex;
                    plTime = candle.time;
                    plClose = candleClose;
                }

                if (stepResult.confirmedPivot) {
                    const rawPiv = stepResult.confirmedPivot;
                    const mappedBarIdx = rawPiv.barIndex === subIdx
                        ? barIndex
                        : (rawPiv.type === 'high' ? phBar : plBar);
                    const mappedTime = rawPiv.barIndex === subIdx
                        ? candle.time
                        : (rawPiv.type === 'high' ? phTime : plTime);
                    const pivotClose = rawPiv.type === 'high'
                        ? (rawPiv.barIndex === subIdx ? candleClose : preFlipHighClose)
                        : (rawPiv.barIndex === subIdx ? candleClose : preFlipLowClose);
                    const mappedPivot: StrictZigZagPivot = {
                        ...rawPiv,
                        barIndex: mappedBarIdx,
                        time: mappedTime,
                        confirmedBarIndex: barIndex
                    };
                    pPivot = rawPiv;
                    confirmedPivotsOnBar.push(mappedPivot);

                    const waveRes = stepStrictCBCWaveLabeler(waveState, mappedPivot, config.sweepLabelMode, pivotClose, {
                        is1m: config.baseIntervalMs === 60_000,
                        atr14,
                        dirEff10,
                        exhaust14,
                        rawCvd20Ratio
                    });
                    waveState = waveRes.nextState;
                    waveNodesOnBar.push(waveRes.node);
                    if (waveRes.macroRef) macroRefAnnotationsOnBar.push(waveRes.macroRef);

                    nextEventSeq += 1;
                    events.push(this.buildWaveEvent(waveRes.node, waveState, barIndex, candle.time, config, nextEventSeq, atr14, m1Telemetry));
                } else if (subDisc) {
                    pPivot = null;
                }

                subIdx += 1;
            }

            const activeSnap = st
                ? (st.isBullish
                    ? { barIndex: phBar, price: st.phaseHigh, type: 'high' as const }
                    : { barIndex: plBar, price: st.phaseLow, type: 'low' as const })
                : null;

            const lastNode = waveNodesOnBar.length > 0 ? waveNodesOnBar[waveNodesOnBar.length - 1] : null;
            return {
                nextState: {
                    cbcState: st,
                    prevPivot: pPivot,
                    subIdx,
                    resetPending: false,
                    phaseHighChartBar: phBar,
                    phaseLowChartBar: plBar,
                    phaseHighTime: phTime,
                    phaseLowTime: plTime,
                    phaseHighClose: phClose,
                    phaseLowClose: plClose,
                    prevTimestamp: candle.time,
                    formingBucket: null,
                    eventSeq: nextEventSeq,
                    waveState,
                    atrState: nextAtrState,
                    vcsState: nextVcsState,
                    exhaustState: nextExhaustState,
                    cvdProxyState: nextCvdProxyState,
                    closeHistory: nextCloseHistory,
                    prevClose: nextPrevClose,
                    ...emptyM1StateFields
                },
                telemetry: {
                    barIndex,
                    timestamp: candle.time,
                    waveMode: waveState.mode,
                    waveLabel: waveState.lastWaveLabel,
                    inRange: waveState.inRange,
                    rangeResolutionState: waveState.rangeResolutionState,
                    twoWaySweepProb: waveState.twoWaySweepProb,
                    microPivotCount: waveState.microPivotCount,
                    microFlipCount: waveState.microFlipCount,
                    atr14,
                    vcsRatio360,
                    dirEff10,
                    exhaust14,
                    rawCvd20Ratio,
                    cvdDiv30Dir,
                    cvdDiv60Dir,
                    ...m1Telemetry,
                    rangeTop: waveState.rangeTop,
                    rangeBot: waveState.rangeBot,
                    prevLegFib50: waveState.prevLegFib50,
                    fib50StartSnapshot: waveState.fib50StartBar !== null
                        ? { barIndex: waveState.fib50StartBar }
                        : null,
                    fib50RefLabel: waveState.fib50RefLabel,
                    macroExtRatio: waveState.lastMacroExtRatio,
                    macroExtZone: waveState.lastMacroExtZone,
                    evKind: lastNode?.evKind ?? null,
                    bodyClosedPastRef: lastNode?.bodyClosedPastRef ?? null,
                    isWickRejection: Boolean(lastNode?.isWickRejection),
                    wickRevPct: lastNode?.wickRevPct ?? null,
                    failedExtremeKind: lastNode?.failedExtremeKind ?? null,
                    failedExtremeBouncePct: lastNode?.failedExtremeBouncePct ?? null,
                    failedExtremeTargetPx: lastNode?.failedExtremeTargetPx ?? null,
                    failedTargetSnapshot: waveState.failedTargetBar !== null
                        ? { barIndex: waveState.failedTargetBar }
                        : null,
                    failedTargetPx: waveState.failedTargetPx,
                    failedSweepKind: waveState.failedSweepKind,
                    failedCloseBreakOnBar,
                    failedExtremeSnapshot: waveState.failedExtremeBar !== null
                        ? { barIndex: waveState.failedExtremeBar }
                        : null,
                    failedExtremePx: waveState.failedExtremePx,
                    failedPriorExtremePx: waveState.failedPriorExtremePx,
                    failedCloseAlerted: waveState.failedCloseAlerted,
                    confirmedWaveEvent: lastNode ? lastNode.label : '',
                    isSweepEvent: waveNodesOnBar.some(n => Boolean(n.isSweepEvent)),
                    confirmedPivotsOnBar,
                    waveNodesOnBar,
                    macroRefAnnotationsOnBar,
                    activePivotSnapshot: activeSnap
                },
                events
            };
        }

        // ---------------------------------------------------------------------
        // MODE 2: Higher Timeframe (HTF Bucket-Close Strict CBC)
        // ---------------------------------------------------------------------
        let cbcState = prevState.cbcState;
        let prevPivot = resetActive ? null : prevState.prevPivot;
        let subIdx = resetActive ? 0 : prevState.subIdx;
        let resetPending = resetActive || prevState.resetPending;
        let phBar = prevState.phaseHighChartBar;
        let plBar = prevState.phaseLowChartBar;
        let phTime = prevState.phaseHighTime;
        let plTime = prevState.phaseLowTime;
        let phClose = prevState.phaseHighClose;
        let plClose = prevState.phaseLowClose;
        let nextEventSeq = prevState.eventSeq;
        let waveState = resetPending ? createInitialWaveLabelerState() : prevState.waveState;

        const bucketStart = Math.floor(candle.time / config.zoneIntervalMs) * config.zoneIntervalMs;
        let formingBucket = resetActive ? null : prevState.formingBucket;

        if (formingBucket !== null && bucketStart > formingBucket.bucketStart) {
            formingBucket = null;
            prevPivot = null;
            subIdx = 0;
            resetPending = true;
            waveState = createInitialWaveLabelerState();
        }

        if (formingBucket === null) {
            if (candle.time === bucketStart) {
                formingBucket = {
                    bucketStart,
                    open: candle.open,
                    high: candle.high,
                    low: candle.low,
                    close: candle.close,
                    peakChartBar: barIndex,
                    troughChartBar: barIndex,
                    peakTime: candle.time,
                    troughTime: candle.time,
                    barCount: 1
                };
            }
        } else if (bucketStart === formingBucket.bucketStart) {
            const newHigh = candle.high > formingBucket.high;
            const newLow = candle.low < formingBucket.low;
            formingBucket = {
                bucketStart,
                open: formingBucket.open,
                high: newHigh ? candle.high : formingBucket.high,
                low: newLow ? candle.low : formingBucket.low,
                close: candle.close,
                peakChartBar: newHigh ? barIndex : formingBucket.peakChartBar,
                troughChartBar: newLow ? barIndex : formingBucket.troughChartBar,
                peakTime: newHigh ? candle.time : formingBucket.peakTime,
                troughTime: newLow ? candle.time : formingBucket.troughTime,
                barCount: formingBucket.barCount + 1
            };
        }

        const expectedCloseTime = bucketStart + config.zoneIntervalMs - config.baseIntervalMs;
        const isBucketComplete =
            formingBucket !== null &&
            formingBucket.barCount === config.expectedBarsPerBucket &&
            candle.time === expectedCloseTime;

        if (!isBucketComplete) {
            const activeSnap = (!resetPending && cbcState)
                ? (cbcState.isBullish
                    ? { barIndex: phBar, price: cbcState.phaseHigh, type: 'high' as const }
                    : { barIndex: plBar, price: cbcState.phaseLow, type: 'low' as const })
                : null;
            return {
                nextState: {
                    cbcState: resetPending ? (cbcState ? { ...cbcState } : null) : cbcState,
                    prevPivot: resetPending ? null : prevPivot,
                    subIdx: resetPending ? 0 : subIdx,
                    resetPending,
                    phaseHighChartBar: resetPending ? barIndex : phBar,
                    phaseLowChartBar: resetPending ? barIndex : plBar,
                    phaseHighTime: resetPending ? candle.time : phTime,
                    phaseLowTime: resetPending ? candle.time : plTime,
                    phaseHighClose: resetPending ? (Number.isFinite(candle.close) ? candle.close : NaN) : phClose,
                    phaseLowClose: resetPending ? (Number.isFinite(candle.close) ? candle.close : NaN) : plClose,
                    prevTimestamp: candle.time,
                    formingBucket,
                    eventSeq: nextEventSeq,
                    waveState,
                    atrState: nextAtrState,
                    vcsState: nextVcsState,
                    exhaustState: nextExhaustState,
                    cvdProxyState: nextCvdProxyState,
                    closeHistory: nextCloseHistory,
                    prevClose: nextPrevClose,
                    m1CbcState: nextM1CbcState,
                    m1PrevPivot: nextM1PrevPivot,
                    m1SubIdx: nextM1SubIdx,
                    m1ResetPending: nextM1ResetPending,
                    m1PhaseHighClose: nextM1PhaseHighClose,
                    m1PhaseLowClose: nextM1PhaseLowClose,
                    m1WaveState: nextM1WaveState,
                    m1LegPivots,
                    m1LegMssFlips,
                    m1LegMacSweepsBull,
                    m1LegMacSweepsBear,
                    m1LegMicSweeps,
                    m1LegHlCount,
                    m1LegLhCount,
                    m1LegBrkTotal,
                    m1LegBrkBody
                },
                telemetry: {
                    barIndex,
                    timestamp: candle.time,
                    waveMode: waveState.mode,
                    waveLabel: waveState.lastWaveLabel,
                    inRange: waveState.inRange,
                    rangeResolutionState: waveState.rangeResolutionState,
                    twoWaySweepProb: waveState.twoWaySweepProb,
                    microPivotCount: waveState.microPivotCount,
                    microFlipCount: waveState.microFlipCount,
                    atr14,
                    vcsRatio360,
                    dirEff10,
                    exhaust14,
                    rawCvd20Ratio,
                    cvdDiv30Dir,
                    cvdDiv60Dir,
                    ...m1Telemetry,
                    rangeTop: waveState.rangeTop,
                    rangeBot: waveState.rangeBot,
                    prevLegFib50: waveState.prevLegFib50,
                    fib50StartSnapshot: waveState.fib50StartBar !== null
                        ? { barIndex: waveState.fib50StartBar }
                        : null,
                    fib50RefLabel: waveState.fib50RefLabel,
                    macroExtRatio: waveState.lastMacroExtRatio,
                    macroExtZone: waveState.lastMacroExtZone,
                    evKind: null,
                    bodyClosedPastRef: null,
                    isWickRejection: false,
                    wickRevPct: null,
                    failedExtremeKind: null,
                    failedExtremeBouncePct: null,
                    failedExtremeTargetPx: null,
                    failedTargetSnapshot: waveState.failedTargetBar !== null
                        ? { barIndex: waveState.failedTargetBar }
                        : null,
                    failedTargetPx: waveState.failedTargetPx,
                    failedSweepKind: waveState.failedSweepKind,
                    failedCloseBreakOnBar: null,
                    failedExtremeSnapshot: waveState.failedExtremeBar !== null
                        ? { barIndex: waveState.failedExtremeBar }
                        : null,
                    failedExtremePx: waveState.failedExtremePx,
                    failedPriorExtremePx: waveState.failedPriorExtremePx,
                    failedCloseAlerted: waveState.failedCloseAlerted,
                    confirmedWaveEvent: '',
                    isSweepEvent: false,
                    confirmedPivotsOnBar: [],
                    waveNodesOnBar: [],
                    macroRefAnnotationsOnBar: [],
                    activePivotSnapshot: activeSnap
                },
                events: []
            };
        }

        const completed = formingBucket!;
        const subCandles = splitLarge5mCandleInto3Synth({
            time: completed.bucketStart,
            open: completed.open,
            high: completed.high,
            low: completed.low,
            close: completed.close,
            peakChartBar: completed.peakChartBar,
            troughChartBar: completed.troughChartBar,
            splitMode: config.largeCandleSplit
        });

        const completedCloseForBreak = Number.isFinite(completed.close) ? completed.close : NaN;
        const failedCloseBreakOnBar = !resetPending
            ? evalFailedCloseBreak(waveState, barIndex, candle.time, completedCloseForBreak)
            : null;
        if (failedCloseBreakOnBar) {
            waveState = { ...waveState, failedCloseAlerted: true };
        }

        const confirmedPivotsOnBar: StrictZigZagPivot[] = [];
        const waveNodesOnBar: StrictCBCWaveNode[] = [];
        const macroRefAnnotationsOnBar: StrictCBCMacroRefAnnotation[] = [];
        const events: CausalTeacherEvent[] = [];

        for (let s = 0; s < subCandles.length; s++) {
            const sc = subCandles[s];
            const subCandle: StrictCBCCandle = {
                time: sc.time,
                open: sc.open,
                high: sc.high,
                low: sc.low,
                close: sc.close
            };
            const isFirstSub = (subIdx === 0 || resetPending || cbcState === null) && s === 0;
            const stepRes: {
                readonly nextState: StrictCBCState;
                readonly confirmedPivot: StrictZigZagPivot | null;
            } = (subIdx === 0 || isFirstSub || cbcState === null)
                ? stepStrictCBCWithReset(subCandle, subIdx, cbcState, prevPivot, isFirstSub)
                : stepStrictCBC(subCandle, subIdx, cbcState);

            cbcState = stepRes.nextState;
            resetPending = false;

            const completedClose = Number.isFinite(completed.close) ? completed.close : NaN;
            const preFlipHighBar = cbcState.phaseHighIdx === subIdx ? completed.peakChartBar : phBar;
            const preFlipHighTime = cbcState.phaseHighIdx === subIdx ? completed.peakTime : phTime;
            const preFlipHighClose = cbcState.phaseHighIdx === subIdx ? completedClose : phClose;
            const preFlipLowBar = cbcState.phaseLowIdx === subIdx ? completed.troughChartBar : plBar;
            const preFlipLowTime = cbcState.phaseLowIdx === subIdx ? completed.troughTime : plTime;
            const preFlipLowClose = cbcState.phaseLowIdx === subIdx ? completedClose : plClose;

            if (cbcState.phaseHighIdx === subIdx) {
                phBar = completed.peakChartBar;
                phTime = completed.peakTime;
                phClose = completedClose;
            }
            if (cbcState.phaseLowIdx === subIdx) {
                plBar = completed.troughChartBar;
                plTime = completed.troughTime;
                plClose = completedClose;
            }

            if (stepRes.confirmedPivot) {
                const rawPiv = stepRes.confirmedPivot;
                const mappedBarIdx = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completed.peakChartBar : preFlipHighBar)
                    : (rawPiv.barIndex === subIdx ? completed.troughChartBar : preFlipLowBar);
                const mappedTime = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completed.peakTime : preFlipHighTime)
                    : (rawPiv.barIndex === subIdx ? completed.troughTime : preFlipLowTime);
                const pivotClose = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completedClose : preFlipHighClose)
                    : (rawPiv.barIndex === subIdx ? completedClose : preFlipLowClose);
                const mappedPivot: StrictZigZagPivot = {
                    ...rawPiv,
                    barIndex: mappedBarIdx,
                    time: mappedTime,
                    confirmedBarIndex: barIndex
                };
                prevPivot = rawPiv;
                confirmedPivotsOnBar.push(mappedPivot);

                const waveRes = stepStrictCBCWaveLabeler(waveState, mappedPivot, config.sweepLabelMode, pivotClose, {
                    is1m: config.baseIntervalMs === 60_000,
                    atr14,
                    dirEff10,
                    exhaust14,
                    rawCvd20Ratio
                });
                waveState = waveRes.nextState;
                waveNodesOnBar.push(waveRes.node);
                if (waveRes.macroRef) macroRefAnnotationsOnBar.push(waveRes.macroRef);

                nextEventSeq += 1;
                events.push(this.buildWaveEvent(waveRes.node, waveState, barIndex, candle.time, config, nextEventSeq, atr14, m1Telemetry));
            }

            subIdx += 1;
        }

        const activeSnap = cbcState
            ? (cbcState.isBullish
                ? { barIndex: phBar, price: cbcState.phaseHigh, type: 'high' as const }
                : { barIndex: plBar, price: cbcState.phaseLow, type: 'low' as const })
            : null;

        const lastNode = waveNodesOnBar.length > 0 ? waveNodesOnBar[waveNodesOnBar.length - 1] : null;
        return {
            nextState: {
                cbcState,
                prevPivot,
                subIdx,
                resetPending: false,
                phaseHighChartBar: phBar,
                phaseLowChartBar: plBar,
                phaseHighTime: phTime,
                phaseLowTime: plTime,
                phaseHighClose: phClose,
                phaseLowClose: plClose,
                prevTimestamp: candle.time,
                formingBucket: null,
                eventSeq: nextEventSeq,
                waveState,
                atrState: nextAtrState,
                vcsState: nextVcsState,
                exhaustState: nextExhaustState,
                cvdProxyState: nextCvdProxyState,
                closeHistory: nextCloseHistory,
                prevClose: nextPrevClose,
                m1CbcState: nextM1CbcState,
                m1PrevPivot: nextM1PrevPivot,
                m1SubIdx: nextM1SubIdx,
                m1ResetPending: nextM1ResetPending,
                m1PhaseHighClose: nextM1PhaseHighClose,
                m1PhaseLowClose: nextM1PhaseLowClose,
                m1WaveState: nextM1WaveState,
                m1LegPivots: confirmedPivotsOnBar.length > 0 ? 0 : m1LegPivots,
                m1LegMssFlips: confirmedPivotsOnBar.length > 0 ? 0 : m1LegMssFlips,
                m1LegMacSweepsBull: confirmedPivotsOnBar.length > 0 ? 0 : m1LegMacSweepsBull,
                m1LegMacSweepsBear: confirmedPivotsOnBar.length > 0 ? 0 : m1LegMacSweepsBear,
                m1LegMicSweeps: confirmedPivotsOnBar.length > 0 ? 0 : m1LegMicSweeps,
                m1LegHlCount: confirmedPivotsOnBar.length > 0 ? 0 : m1LegHlCount,
                m1LegLhCount: confirmedPivotsOnBar.length > 0 ? 0 : m1LegLhCount,
                m1LegBrkTotal: confirmedPivotsOnBar.length > 0 ? 0 : m1LegBrkTotal,
                m1LegBrkBody: confirmedPivotsOnBar.length > 0 ? 0 : m1LegBrkBody
            },
            telemetry: {
                barIndex,
                timestamp: candle.time,
                waveMode: waveState.mode,
                waveLabel: waveState.lastWaveLabel,
                inRange: waveState.inRange,
                rangeResolutionState: waveState.rangeResolutionState,
                twoWaySweepProb: waveState.twoWaySweepProb,
                microPivotCount: waveState.microPivotCount,
                microFlipCount: waveState.microFlipCount,
                atr14,
                vcsRatio360,
                dirEff10,
                exhaust14,
                rawCvd20Ratio,
                cvdDiv30Dir,
                cvdDiv60Dir,
                ...m1Telemetry,
                rangeTop: waveState.rangeTop,
                rangeBot: waveState.rangeBot,
                prevLegFib50: waveState.prevLegFib50,
                fib50StartSnapshot: waveState.fib50StartBar !== null
                    ? { barIndex: waveState.fib50StartBar }
                    : null,
                fib50RefLabel: waveState.fib50RefLabel,
                macroExtRatio: waveState.lastMacroExtRatio,
                macroExtZone: waveState.lastMacroExtZone,
                evKind: lastNode?.evKind ?? null,
                bodyClosedPastRef: lastNode?.bodyClosedPastRef ?? null,
                isWickRejection: Boolean(lastNode?.isWickRejection),
                wickRevPct: lastNode?.wickRevPct ?? null,
                failedExtremeKind: lastNode?.failedExtremeKind ?? null,
                failedExtremeBouncePct: lastNode?.failedExtremeBouncePct ?? null,
                failedExtremeTargetPx: lastNode?.failedExtremeTargetPx ?? null,
                failedTargetSnapshot: waveState.failedTargetBar !== null
                    ? { barIndex: waveState.failedTargetBar }
                    : null,
                failedTargetPx: waveState.failedTargetPx,
                failedSweepKind: waveState.failedSweepKind,
                failedCloseBreakOnBar,
                failedExtremeSnapshot: waveState.failedExtremeBar !== null
                    ? { barIndex: waveState.failedExtremeBar }
                    : null,
                failedExtremePx: waveState.failedExtremePx,
                failedPriorExtremePx: waveState.failedPriorExtremePx,
                failedCloseAlerted: waveState.failedCloseAlerted,
                confirmedWaveEvent: lastNode ? lastNode.label : '',
                isSweepEvent: waveNodesOnBar.some(n => Boolean(n.isSweepEvent)),
                confirmedPivotsOnBar,
                waveNodesOnBar,
                macroRefAnnotationsOnBar,
                activePivotSnapshot: activeSnap
            },
            events
        };
    }

    private detectDataStoreIntervalMs(ds: DataStore): number {
        const len = ds.length;
        if (len >= 2) {
            let minDt = Infinity;
            const limit = Math.min(len, 128);
            for (let i = 1; i < limit; i++) {
                const dt = ds.data[i * 6] - ds.data[(i - 1) * 6];
                if (Number.isFinite(dt) && dt > 0 && dt < minDt) {
                    minDt = dt;
                }
            }
            if (Number.isFinite(minDt)) return minDt;
        }
        const parsed = TimeframeResampler.parseMs((ds.interval || '1m').toLowerCase());
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 60_000;
    }

    private ensureTelemetryCapacity(requiredLength: number): void {
        if (requiredLength <= this.waveModeCodes.length) return;
        const cap = Math.max(requiredLength, 256);
        const resize = <T extends ArrayBufferView>(arr: any, TypedArray: new (len: number) => T): T => {
            const next = new TypedArray(cap);
            (next as any).set(arr);
            return next;
        };
        this.waveModeCodes = resize(this.waveModeCodes, Int8Array);
        this.inRangeFlags = resize(this.inRangeFlags, Int8Array);
        this.isSweepFlags = resize(this.isSweepFlags, Int8Array);
        this.rangeResolutionCodes = resize(this.rangeResolutionCodes, Int8Array);
        this.microPivotCounts = resize(this.microPivotCounts, Int32Array);
        this.microFlipCounts = resize(this.microFlipCounts, Int32Array);
        this.rangeTops = resize(this.rangeTops, Float64Array);
        this.rangeBots = resize(this.rangeBots, Float64Array);
        this.prevLegFib50s = resize(this.prevLegFib50s, Float64Array);
        this.macroExtRatios = resize(this.macroExtRatios, Float64Array);
        this.macroExtZoneCodes = resize(this.macroExtZoneCodes, Int8Array);
        this.vcsRatio360s = resize(this.vcsRatio360s, Float64Array);
        this.dirEff10s = resize(this.dirEff10s, Float64Array);
        this.exhaust14s = resize(this.exhaust14s, Float64Array);
        this.rawCvd20Ratios = resize(this.rawCvd20Ratios, Float64Array);
        this.isWickRejectionFlags = resize(this.isWickRejectionFlags, Int8Array);
        this.wickRevPcts = resize(this.wickRevPcts, Int16Array);
        this.failedExtremeKindCodes = resize(this.failedExtremeKindCodes, Int8Array);
        this.failedExtremeBouncePcts = resize(this.failedExtremeBouncePcts, Int16Array);
        this.failedExtremeTargetPrices = resize(this.failedExtremeTargetPrices, Float64Array);
        this.failedCloseBreakCodes = resize(this.failedCloseBreakCodes, Int8Array);
        this.twoWaySweepProbs = resize(this.twoWaySweepProbs, Float64Array);
    }

    private syncChartArraysFromTelemetry(ds: DataStore): void {
        const len = ds.length;
        this.ensureTelemetryCapacity(len);

        const rows = this.getCachedTelemetry();
        this.waveModeCodes.fill(WAVE_MODE_NONE);
        this.inRangeFlags.fill(0);
        this.isSweepFlags.fill(0);
        this.rangeResolutionCodes.fill(RES_STATE_NONE);
        this.microPivotCounts.fill(0);
        this.microFlipCounts.fill(0);
        this.rangeTops.fill(NaN);
        this.rangeBots.fill(NaN);
        this.prevLegFib50s.fill(NaN);
        this.macroExtRatios.fill(NaN);
        this.macroExtZoneCodes.fill(EXT_ZONE_NONE);
        this.vcsRatio360s.fill(NaN);
        this.dirEff10s.fill(NaN);
        this.exhaust14s.fill(NaN);
        this.rawCvd20Ratios.fill(NaN);
        this.isWickRejectionFlags.fill(0);
        this.wickRevPcts.fill(0);
        this.failedExtremeKindCodes.fill(FAILED_EXT_NONE);
        this.failedExtremeBouncePcts.fill(0);
        this.failedExtremeTargetPrices.fill(NaN);
        this.failedCloseBreakCodes.fill(CLOSE_BREAK_NONE);
        this.twoWaySweepProbs.fill(NaN);
        this.waveLabelsByBar = new Array(len).fill('');

        const pivots: StrictZigZagPivot[] = [];
        const waveNodes: StrictCBCWaveNode[] = [];
        const macroRefs: StrictCBCMacroRefAnnotation[] = [];
        const ranges: StrictCBCRangeSegment[] = [];
        const closeBreaks: StrictCBCFailedCloseBreak[] = [];

        let openRange: { startBar: number; rangeTop: number; rangeBot: number } | null = null;
        let lastHighBar = 0;
        let lastLowBar = 0;

        for (let i = 0; i < rows.length && i < len; i++) {
            const r = rows[i];
            this.waveModeCodes[i] = encodeWaveMode(r.waveMode);
            this.inRangeFlags[i] = r.inRange ? 1 : 0;
            this.isSweepFlags[i] = r.isSweepEvent ? 1 : 0;
            this.rangeResolutionCodes[i] = encodeRangeResolutionState(r.rangeResolutionState);
            this.microPivotCounts[i] = r.microPivotCount;
            this.microFlipCounts[i] = r.microFlipCount;
            this.rangeTops[i] = r.rangeTop !== null ? r.rangeTop : NaN;
            this.rangeBots[i] = r.rangeBot !== null ? r.rangeBot : NaN;
            this.prevLegFib50s[i] = r.prevLegFib50 !== null ? r.prevLegFib50 : NaN;
            this.macroExtRatios[i] = r.macroExtRatio !== null ? r.macroExtRatio : NaN;
            this.macroExtZoneCodes[i] = encodeExtZone(r.macroExtZone);
            this.vcsRatio360s[i] = r.vcsRatio360 !== undefined && r.vcsRatio360 !== null ? r.vcsRatio360 : NaN;
            this.dirEff10s[i] = r.dirEff10 !== undefined && r.dirEff10 !== null ? r.dirEff10 : NaN;
            this.exhaust14s[i] = r.exhaust14 !== undefined && r.exhaust14 !== null ? r.exhaust14 : NaN;
            this.rawCvd20Ratios[i] = r.rawCvd20Ratio !== undefined && r.rawCvd20Ratio !== null ? r.rawCvd20Ratio : NaN;
            this.twoWaySweepProbs[i] = r.twoWaySweepProb !== undefined && r.twoWaySweepProb !== null && Number.isFinite(r.twoWaySweepProb)
                ? r.twoWaySweepProb
                : NaN;
            this.waveLabelsByBar[i] = r.waveLabel;

            for (let p = 0; p < r.confirmedPivotsOnBar.length; p++) {
                const piv = r.confirmedPivotsOnBar[p];
                pivots.push(piv);
                if (piv.type === 'high') lastHighBar = piv.barIndex;
                else lastLowBar = piv.barIndex;
            }
            let barWickRej = 0;
            let barWickPct = 0;
            let barFailedExtCode = FAILED_EXT_NONE;
            let barFailedExtPct = 0;
            let barFailedExtTarget = NaN;
            for (let w = 0; w < r.waveNodesOnBar.length; w++) {
                const wn = r.waveNodesOnBar[w];
                waveNodes.push(wn);
                if (wn.isWickRejection && (wn.wickRevPct ?? 0) >= barWickPct) {
                    barWickRej = wn.type === 'high' ? 1 : -1;
                    barWickPct = wn.wickRevPct ?? 0;
                }
                const feCode = encodeFailedExtremeKind(wn.failedExtremeKind);
                if (feCode !== FAILED_EXT_NONE) {
                    // Prefer macro HL/LH if multiple wave nodes share the same bar
                    const isNewMacro = feCode === FAILED_EXT_MAC_HL || feCode === FAILED_EXT_MAC_LH;
                    const isPrevMacro = barFailedExtCode === FAILED_EXT_MAC_HL || barFailedExtCode === FAILED_EXT_MAC_LH;
                    if (barFailedExtCode === FAILED_EXT_NONE || isNewMacro || !isPrevMacro) {
                        barFailedExtCode = feCode;
                        barFailedExtPct = wn.failedExtremeBouncePct ?? 0;
                        barFailedExtTarget = wn.failedExtremeTargetPx ?? NaN;
                    }
                }
            }
            this.isWickRejectionFlags[i] = barWickRej;
            this.wickRevPcts[i] = barWickPct;
            this.failedExtremeKindCodes[i] = barFailedExtCode;
            this.failedExtremeBouncePcts[i] = barFailedExtPct;
            this.failedExtremeTargetPrices[i] = barFailedExtTarget;
            if (r.failedCloseBreakOnBar) {
                closeBreaks.push(r.failedCloseBreakOnBar);
                this.failedCloseBreakCodes[i] = r.failedCloseBreakOnBar.kind === 'CLOSE_BELOW_HL'
                    ? CLOSE_BREAK_BELOW_HL
                    : CLOSE_BREAK_ABOVE_LH;
            }
            for (let m = 0; m < r.macroRefAnnotationsOnBar.length; m++) {
                macroRefs.push(r.macroRefAnnotationsOnBar[m]);
            }

            // Reconstruct dashed range boundary spans causally from telemetry transitions
            if (r.inRange && r.rangeTop !== null && r.rangeBot !== null) {
                if (openRange === null) {
                    const lastNode = r.waveNodesOnBar[r.waveNodesOnBar.length - 1];
                    const startBar = lastNode
                        ? Math.min(lastNode.barIndex, lastNode.type === 'low' ? lastHighBar : lastLowBar)
                        : i;
                    openRange = {
                        startBar: Math.max(0, startBar),
                        rangeTop: r.rangeTop,
                        rangeBot: r.rangeBot
                    };
                } else if (openRange.rangeTop !== r.rangeTop || openRange.rangeBot !== r.rangeBot) {
                    ranges.push({
                        startBar: openRange.startBar,
                        endBar: Math.max(openRange.startBar, i),
                        rangeTop: openRange.rangeTop,
                        rangeBot: openRange.rangeBot,
                        active: false
                    });
                    openRange = {
                        startBar: i,
                        rangeTop: r.rangeTop,
                        rangeBot: r.rangeBot
                    };
                }
            } else if (openRange !== null) {
                const breakoutNode = r.waveNodesOnBar[r.waveNodesOnBar.length - 1];
                ranges.push({
                    startBar: openRange.startBar,
                    endBar: Math.max(openRange.startBar, breakoutNode ? breakoutNode.barIndex : i),
                    rangeTop: openRange.rangeTop,
                    rangeBot: openRange.rangeBot,
                    active: false
                });
                openRange = null;
            }
        }

        if (openRange !== null && len > 0) {
            ranges.push({
                startBar: openRange.startBar,
                endBar: len - 1,
                rangeTop: openRange.rangeTop,
                rangeBot: openRange.rangeBot,
                active: true
            });
        }

        const legs: StrictZigZagLeg[] = [];
        for (let k = 1; k < pivots.length; k++) {
            const prev = pivots[k - 1];
            const curr = pivots[k];
            legs.push({
                from: prev,
                to: curr,
                direction: curr.price >= prev.price ? 'up' : 'down'
            });
        }

        this.cachedPivots = pivots;
        this.cachedLegs = legs;
        this.cachedWaveNodes = waveNodes;
        this.cachedMacroRefAnnotations = macroRefs;
        this.cachedRanges = ranges;
        this.cachedFailedCloseBreaks = closeBreaks;

        const lastRow = rows.length > 0 ? rows[rows.length - 1] : null;
        this.activePivot = lastRow?.activePivotSnapshot && len > 0
            ? {
                barIndex: Math.min(len - 1, Math.max(0, lastRow.activePivotSnapshot.barIndex)),
                price: lastRow.activePivotSnapshot.price,
                type: lastRow.activePivotSnapshot.type
            }
            : null;
        this.activeFib50 = lastRow && lastRow.prevLegFib50 !== null && lastRow.fib50StartSnapshot !== null && len > 0
            ? {
                price: lastRow.prevLegFib50,
                startBar: Math.min(len - 1, Math.max(0, lastRow.fib50StartSnapshot.barIndex)),
                label: lastRow.fib50RefLabel || '50%'
            }
            : null;
        this.activeRangeMeta = openRange !== null && lastRow !== null && len > 0
            ? {
                startBar: openRange.startBar,
                endBar: len - 1,
                rangeTop: openRange.rangeTop,
                rangeBot: openRange.rangeBot,
                microPivotCount: lastRow.microPivotCount,
                microFlipCount: lastRow.microFlipCount,
                twoWaySweepProb: lastRow.twoWaySweepProb !== undefined && lastRow.twoWaySweepProb !== null && Number.isFinite(lastRow.twoWaySweepProb)
                    ? lastRow.twoWaySweepProb
                    : null
            }
            : null;
        this.activeFailedWatch =
            lastRow &&
            (lastRow.failedSweepKind === 'MAC_HL' || lastRow.failedSweepKind === 'MAC_LH') &&
            lastRow.failedTargetSnapshot !== undefined &&
            lastRow.failedTargetSnapshot !== null &&
            lastRow.failedTargetPx !== undefined &&
            lastRow.failedTargetPx !== null &&
            Number.isFinite(lastRow.failedTargetPx) &&
            len > 0
                ? {
                    kind: lastRow.failedSweepKind,
                    targetBar: Math.min(len - 1, Math.max(0, lastRow.failedTargetSnapshot.barIndex)),
                    targetPx: lastRow.failedTargetPx,
                    breakPct: lastRow.failedSweepKind === 'MAC_HL' ? 64 : 67,
                    sweepPct: lastRow.failedSweepKind === 'MAC_HL' ? 54 : 53
                }
                : null;
        this.activeFailedExtremeLine =
            lastRow &&
            (lastRow.failedSweepKind === 'MAC_HL' || lastRow.failedSweepKind === 'MAC_LH') &&
            lastRow.failedExtremeSnapshot !== undefined &&
            lastRow.failedExtremeSnapshot !== null &&
            lastRow.failedExtremePx !== undefined &&
            lastRow.failedExtremePx !== null &&
            Number.isFinite(lastRow.failedExtremePx) &&
            len > 0
                ? {
                    kind: lastRow.failedSweepKind,
                    failedBar: Math.min(len - 1, Math.max(0, lastRow.failedExtremeSnapshot.barIndex)),
                    failedPx: lastRow.failedExtremePx,
                    priorExtremePx: lastRow.failedPriorExtremePx ?? null,
                    alerted: Boolean(lastRow.failedCloseAlerted)
                }
                : null;

        // Recompute causal MACRO_SWEEP Active/History trades purely from OHLC + telemetry
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? this.detectDataStoreIntervalMs(ds);
        const tradeRes = stepMacroSweepTrades(ds.data, rows, baseIntervalMs, this.getTradeConfig());
        this.activeTrades = tradeRes.activeTrades;
        this.historyTrades = tradeRes.historyTrades;
        this.tradeSummary = tradeRes.summary;
        this.gpuTradeCount = 0;
        this.gpuTradeKey = '';

        this.lastSyncedLength = len;
        this.lastSyncedRev = (ds as any).revision ?? 0;
    }

    private recordAlertedSweepKey(sweepId: string): void {
        this.lastAlertedSweepKeys.add(sweepId);
        if (this.lastAlertedSweepKeys.size > 500) {
            const oldest = this.lastAlertedSweepKeys.values().next().value;
            if (oldest !== undefined) this.lastAlertedSweepKeys.delete(oldest);
        }
    }

    private recordAlertedWickWarnId(nodeId: number): void {
        this.lastAlertedWickWarnIds.add(nodeId);
        if (this.lastAlertedWickWarnIds.size > 500) {
            const oldest = this.lastAlertedWickWarnIds.values().next().value;
            if (oldest !== undefined) this.lastAlertedWickWarnIds.delete(oldest);
        }
    }

    private recordAlertedFailedExtId(nodeId: number): void {
        this.lastAlertedFailedExtIds.add(nodeId);
        if (this.lastAlertedFailedExtIds.size > 500) {
            const oldest = this.lastAlertedFailedExtIds.values().next().value;
            if (oldest !== undefined) this.lastAlertedFailedExtIds.delete(oldest);
        }
    }

    private recordAlertedCloseBreakId(id: string): void {
        this.lastAlertedCloseBreakIds.add(id);
        if (this.lastAlertedCloseBreakIds.size > 500) {
            const oldest = this.lastAlertedCloseBreakIds.values().next().value;
            if (oldest !== undefined) this.lastAlertedCloseBreakIds.delete(oldest);
        }
    }

    public override calculate(ds: DataStore): void {
        if (ds.length > 0) {
            this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        }
        super.calculate(ds);
        this.syncChartArraysFromTelemetry(ds);

        // Seed dedup sets with all existing historical/active trades & warnings so refresh never re-alerts old bars
        for (let i = 0; i < this.historyTrades.length; i++) {
            this.recordAlertedSweepKey(this.historyTrades[i].sweepId);
        }
        for (let i = 0; i < this.activeTrades.length; i++) {
            this.recordAlertedSweepKey(this.activeTrades[i].sweepId);
        }
        for (let i = 0; i < this.cachedWaveNodes.length; i++) {
            const wn = this.cachedWaveNodes[i];
            if (wn.isWickRejection) {
                this.recordAlertedWickWarnId(wn.id);
            }
            if (wn.failedExtremeKind === 'MAC_HL' || wn.failedExtremeKind === 'MAC_LH') {
                this.recordAlertedFailedExtId(wn.id);
            }
        }
        for (let i = 0; i < this.cachedFailedCloseBreaks.length; i++) {
            this.recordAlertedCloseBreakId(this.cachedFailedCloseBreaks[i].id);
        }
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        if (ds.length > 0) {
            this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        }
        super.update(ds, isClosedTick);
        this.syncChartArraysFromTelemetry(ds);

        // Trigger live AlertManager notification when a non-pending trade actually ENTERS on the current bar
        if (!this.getParam<boolean>('enableSweepAlerts', false)) return;
        const lastBarIdx = ds.length - 1;
        if (lastBarIdx < 0) return;

        const alertTf = this.currentInterval || ds.interval || undefined;
        const alertPaneId = this.paneId;

        const goldenRule = this.getGoldenHighlightRule();
        for (let i = 0; i < this.activeTrades.length; i++) {
            const t = this.activeTrades[i];
            if (t.isPendingEntry || t.entryBar !== lastBarIdx) continue;
            if (this.lastAlertedSweepKeys.has(t.sweepId)) continue;

            const tier = t.setupKind === 'MACRO_SWEEP'
                ? classifyStrictCBCGoldenTier(t, goldenRule)
                : 'NONE';
            const tierPrefix = t.setupKind === 'E_PLUS_WICK_FADE'
                ? '[EW★ FADE] '
                : t.setupKind === 'MIC_FLIP_BODY'
                    ? '[MF★ FLIP] '
                    : tier === 'G2'
                        ? '[G2★★ SNIPER] '
                        : tier === 'G1'
                            ? '[G1★ GOLDEN] '
                            : '';

            this.recordAlertedSweepKey(t.sweepId);
            alertManager.triggerStrictCBCWaveSweepAlert({
                sweepId: t.sweepId,
                symbol: this.currentSymbol || 'BTCUSDT',
                dir: t.dir,
                waveLabel: `${tierPrefix}[Q${t.qualityScore}/3] ${t.waveLabel}`,
                entryPrice: t.entryPrice,
                slPrice: t.slPrice,
                tpPrice: t.tpPrice,
                sessionTag: t.sessionTag,
                microPivotCount: t.microPivotCount,
                microFlipCount: t.microFlipCount,
                isGolden: t.setupKind === 'MACRO_SWEEP' && tier !== 'NONE',
                vcsRatio360: t.vcsRatio360,
                timeframe: alertTf,
                paneId: alertPaneId
            });
        }

        // Non-blocking warning-only toast if a macro failed-extreme pivot (MAC_HL / MAC_LH) confirms on live bar
        const showFailedExtremeWarnings = this.getParam<boolean>('showFailedExtremeWarnings', true);
        if (showFailedExtremeWarnings) {
            for (let i = this.cachedWaveNodes.length - 1; i >= 0; i--) {
                const n = this.cachedWaveNodes[i];
                if (n.confirmedBarIndex < lastBarIdx) break;
                if (n.confirmedBarIndex !== lastBarIdx) continue;
                if (n.failedExtremeKind !== 'MAC_HL' && n.failedExtremeKind !== 'MAC_LH') continue;
                if (this.lastAlertedFailedExtIds.has(n.id)) continue;

                this.recordAlertedFailedExtId(n.id);
                alertManager.triggerStrictCBCWaveFailedExtremeWarning({
                    nodeId: n.id,
                    symbol: this.currentSymbol || 'BTCUSDT',
                    kind: n.failedExtremeKind,
                    waveLabel: n.label,
                    bouncePct: n.failedExtremeBouncePct ?? (n.failedExtremeKind === 'MAC_HL' ? 64 : 67),
                    targetPx: n.failedExtremeTargetPx ?? null,
                    price: n.price,
                    timeframe: alertTf,
                    paneId: alertPaneId
                });
            }
        }

        // Non-blocking warning-only toast when a candle closes below -E or above E on the live bar
        const showFailedCloseBreakBadges = this.getParam<boolean>('showFailedCloseBreakBadges', true);
        if (showFailedCloseBreakBadges) {
            for (let i = this.cachedFailedCloseBreaks.length - 1; i >= 0; i--) {
                const cb = this.cachedFailedCloseBreaks[i];
                if (cb.barIndex < lastBarIdx) break;
                if (cb.barIndex !== lastBarIdx) continue;
                if (this.lastAlertedCloseBreakIds.has(cb.id)) continue;

                this.recordAlertedCloseBreakId(cb.id);
                alertManager.triggerStrictCBCWaveCloseBreakAlert({
                    id: cb.id,
                    symbol: this.currentSymbol || 'BTCUSDT',
                    kind: cb.kind,
                    closePrice: cb.closePrice,
                    brokenExtremePx: cb.brokenExtremePx,
                    targetExtremePx: cb.targetExtremePx,
                    pctGolden: cb.pctGolden,
                    pct24h: cb.pct24h,
                    timeframe: alertTf,
                    paneId: alertPaneId
                });
            }
        }

        // Non-blocking warning-only toast if an open trade encounters a same-direction MAC_BRK / MIC_BRK wick rejection
        const showWickRevWarnings = this.getParam<boolean>('showWickRevWarnings', true);
        if (!showWickRevWarnings) return;
        const wickWarningMinPct = this.getParam<number>('wickWarningMinPct', 60);
        const openTrade = this.activeTrades.find(t => !t.isPendingEntry);
        if (!openTrade) return;

        for (let i = this.cachedWaveNodes.length - 1; i >= 0; i--) {
            const n = this.cachedWaveNodes[i];
            if (n.confirmedBarIndex < lastBarIdx) break;
            if (n.confirmedBarIndex !== lastBarIdx) continue;
            if (!n.isWickRejection) continue;
            if (n.evKind !== 'MAC_BRK' && n.evKind !== 'MIC_BRK') continue;
            const pct = n.wickRevPct ?? 0;
            if (pct < wickWarningMinPct) continue;
            const isSameDir = (openTrade.dir === 1 && n.type === 'high') || (openTrade.dir === -1 && n.type === 'low');
            if (!isSameDir) continue;
            if (this.lastAlertedWickWarnIds.has(n.id)) continue;

            this.recordAlertedWickWarnId(n.id);
            alertManager.triggerStrictCBCWaveWickWarning({
                nodeId: n.id,
                symbol: this.currentSymbol || 'BTCUSDT',
                dir: openTrade.dir,
                waveLabel: n.label,
                evKind: n.evKind,
                wickRevPct: pct,
                price: n.price,
                pivotType: n.type,
                timeframe: alertTf,
                paneId: alertPaneId
            });
        }
    }

    private hideLabels(): void {
        if (this.labelContainer) {
            this.labelContainer.visible = false;
        }
        for (let i = 0; i < this.labelPool.length; i++) {
            this.labelPool[i].visible = false;
        }
    }

    private allocLabel(idx: number, fontSize: number, anchorX: number, anchorY: number): BitmapText {
        const container = this.labelContainer!;
        let lbl: BitmapText;
        if (idx < this.labelPool.length) {
            lbl = this.labelPool[idx];
        } else {
            lbl = new BitmapText({ text: '', style: { fontFamily: 'ChartFont', fontSize } });
            this.labelPool.push(lbl);
            container.addChild(lbl);
        }
        lbl.style.fontSize = fontSize;
        lbl.anchor.set(anchorX, anchorY);
        lbl.alpha = 1.0;
        lbl.visible = true;
        return lbl;
    }

    private resolveThemeColor(
        paramId: string,
        defaultHex: string,
        legacyHex: string,
        lightHex: string,
        darkHex: string,
        isDark: boolean,
        defaultAlpha = 1.0
    ): { color: number; alpha: number } {
        const raw = this.getParam<string>(paramId, defaultHex);
        const norm = (raw || '').trim().toUpperCase();
        if (!norm || norm === defaultHex.toUpperCase() || norm === legacyHex.toUpperCase()) {
            return parseColorAndAlpha(isDark ? darkHex : lightHex, defaultAlpha);
        }
        return parseColorAndAlpha(raw, defaultAlpha);
    }

    private getThemePalette(isDark: boolean) {
        return {
            TREND_BULL: this.resolveThemeColor('bullTrendColor', '#9A6700', '#B8860B', '#9A6700', '#E3B341', isDark, 1.0),
            TREND_BEAR: this.resolveThemeColor('bearTrendColor', '#7E22CE', '#9C27B0', '#7E22CE', '#C084FC', isDark, 1.0),
            RANGE_BULL: this.resolveThemeColor('rangeBullColor', '#15803D', '#2E7D32', '#15803D', '#4ADE80', isDark, 0.85),
            RANGE_BEAR: this.resolveThemeColor('rangeBearColor', '#475569', '#607D8B', '#475569', '#94A3B8', isDark, 0.85),
            SWEEP: this.resolveThemeColor('sweepColor', '#C2410C', '#FF6D00', '#C2410C', '#FB923C', isDark, 1.0),
            GOLDEN: this.resolveThemeColor('goldenTradeColor', '#D97706', '#D97706', '#D97706', '#F59E0B', isDark, 1.0),
            GOLDEN_SNIPER: this.resolveThemeColor('goldenSniperColor', '#B45309', '#B45309', '#B45309', '#FDE047', isDark, 1.0),
            E_PLUS_FADE: this.resolveThemeColor('ePlusFadeColor', '#4338CA', '#4338CA', '#4338CA', '#818CF8', isDark, 1.0),
            MIC_FLIP: this.resolveThemeColor('micFlipColor', '#A21CAF', '#A21CAF', '#A21CAF', '#E879F9', isDark, 1.0),
            TP: isDark ? 0x2dd4bf : 0x0f766e,
            SL: isDark ? 0xf87171 : 0xb91c1c,
            BE: isDark ? 0x38bdf8 : 0x0369a1,
            PENDING: isDark ? 0xfbbf24 : 0xb45309,
            INV: isDark ? 0xfbbf24 : 0xb45309,
            GAP: isDark ? 0x94a3b8 : 0x64748b,
            FIB50: isDark ? 0xfbbf24 : 0xb45309,
            RANGE_LINE: isDark ? 0x94a3b8 : 0x64748b,
            ENTRY_LINE: isDark ? 0xe2e8f0 : 0x334155,
            DIAMOND_HIGH: isDark ? 0x60a5fa : 0x1d4ed8,
            DIAMOND_LOW: isDark ? 0x22d3ee : 0x0e7490,
            DIAMOND_STROKE: isDark ? 0x0f172a : 0x1e293b
        };
    }

    public override render(r: ChartRenderer, layout: IndicatorLayout, g: Graphics): void {
        if (!this.visible || r.dataStore.length === 0) {
            this.hideLabels();
            return;
        }

        const dsRev = (r.dataStore as any).revision ?? 0;
        if (
            this.lastSyncedLength !== r.dataStore.length ||
            this.lastSyncedRev !== dsRev ||
            this.getCachedTelemetry().length !== r.dataStore.length
        ) {
            this.calculate(r.dataStore);
        }

        const pivots = this.cachedPivots;
        const legs = this.cachedLegs;
        const waveNodes = this.cachedWaveNodes;
        if (pivots.length === 0) {
            this.hideLabels();
            return;
        }

        const isDark = Boolean((r as any).isDarkTheme ?? (r as any).isDark ?? false);
        const palette = this.getThemePalette(isDark);

        const showWaveLabels = this.getParam<boolean>('showWaveLabels', true);
        const showMacroRefLabels = this.getParam<boolean>('showMacroRefLabels', true);
        const showRangeLines = this.getParam<boolean>('showRangeLines', true);
        const showFib50 = this.getParam<boolean>('showFib50', true);
        const showConfirmDiamonds = this.getParam<boolean>('showConfirmDiamonds', false);
        const showMacroExtensions = this.getParam<boolean>('showMacroExtensions', true);
        const showWickRevWarnings = this.getParam<boolean>('showWickRevWarnings', true);
        const wickWarningMinPct = this.getParam<number>('wickWarningMinPct', 60);
        const showFailedExtremeWarnings = this.getParam<boolean>('showFailedExtremeWarnings', true);
        const showSweepWatchLine = this.getParam<boolean>('showSweepWatchLine', true);
        const showFailedCloseBreakBadges = this.getParam<boolean>('showFailedCloseBreakBadges', true);
        const macroExtFormat = this.getParam<string>('macroExtFormat', 'Ratio Only');
        const rawRenderSweep = this.getParam<string>('sweepLabelMode', 'Continue + Prefix (U, S V, W)');
        const sweepLabelMode: StrictCBCSweepLabelMode = rawRenderSweep === 'Off'
            ? 'Off'
            : 'Continue + Prefix (U, S V, W)';
        const legacyLabelSizeRaw = this.params.find(p => p.id === 'labelFontSize')?.value;
        const legacyLabelSize = typeof legacyLabelSizeRaw === 'number' && Number.isFinite(legacyLabelSizeRaw)
            ? legacyLabelSizeRaw
            : null;
        const macroFontSize = Math.min(28, Math.max(9, Math.round(
            this.getParam<number>('macroFontSize', legacyLabelSize ?? 13)
        )));
        const microFontSize = Math.min(24, Math.max(8, Math.round(
            this.getParam<number>('microFontSize', legacyLabelSize !== null ? Math.max(8, legacyLabelSize - 2) : 11)
        )));
        const fib50FontSize = Math.min(20, Math.max(8, Math.round(
            this.getParam<number>('fib50FontSize', legacyLabelSize !== null ? Math.max(8, Math.min(12, legacyLabelSize - 2)) : 10)
        )));
        const tradeFontSize = Math.min(20, Math.max(8, Math.round(
            this.getParam<number>('tradeFontSize', legacyLabelSize !== null ? Math.max(8, Math.min(12, legacyLabelSize - 2)) : 10)
        )));
        const extFontSize = Math.max(8, macroFontSize - 3);
        const decisionBadgeMode = this.getParam<StrictCBCDecisionBadgeMode>('decisionBadgeMode', 'Right-Side Offset');

        const modeColorMap: Record<StrictCBCWaveMode, { color: number; alpha: number }> = {
            TREND_BULL: palette.TREND_BULL,
            TREND_BEAR: palette.TREND_BEAR,
            RANGE_BULL: palette.RANGE_BULL,
            RANGE_BEAR: palette.RANGE_BEAR
        };
        const sweepClr = palette.SWEEP;

        const barSpacing = r.dataStore.length >= 2
            ? Math.abs(r.getCandleCenterX(1) - r.getCandleCenterX(0))
            : 8;
        const showMicroLabels = barSpacing >= 5;
        const drawDiamonds = showConfirmDiamonds && barSpacing >= 5;
        const drawExtSubLabels = showMacroExtensions && barSpacing >= 3;
        const drawHistoryTags = barSpacing >= 3;

        const screenW = layout.chartWidth;
        const chartH = layout.mainChartHeight;
        const minX = -60;
        const maxX = screenW + 60;

        // 1) Viewport-culled ZigZag legs grouped by destination wave mode color
        for (const mode of ['TREND_BULL', 'TREND_BEAR', 'RANGE_BULL', 'RANGE_BEAR'] as const) {
            const clr = modeColorMap[mode];
            const isMacroMode = mode === 'TREND_BULL' || mode === 'TREND_BEAR';
            g.beginPath();
            let hasSeg = false;
            for (let i = 0; i < legs.length; i++) {
                const toNode = waveNodes[i + 1];
                if (!toNode || toNode.mode !== mode) continue;
                const leg = legs[i];
                const x1 = r.getCandleCenterX(leg.from.barIndex);
                const x2 = r.getCandleCenterX(leg.to.barIndex);
                if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX) continue;
                g.moveTo(x1, r.priceToY(leg.from.price)).lineTo(x2, r.priceToY(leg.to.price));
                hasSeg = true;
            }
            if (hasSeg) {
                g.stroke({
                    color: clr.color,
                    width: isMacroMode ? 1.5 : 1.25,
                    alpha: isMacroMode ? 0.9 * clr.alpha : 0.65 * clr.alpha
                });
            }
        }

        // Active unconfirmed developing leg
        if (this.activePivot && pivots.length > 0) {
            const lastPivot = pivots[pivots.length - 1];
            const lastNode = waveNodes[waveNodes.length - 1];
            const x1 = r.getCandleCenterX(lastPivot.barIndex);
            const x2 = r.getCandleCenterX(this.activePivot.barIndex);
            if (!(Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX)) {
                const activeClr = lastNode ? modeColorMap[lastNode.mode] : palette.TREND_BULL;
                g.beginPath();
                g.moveTo(x1, r.priceToY(lastPivot.price)).lineTo(x2, r.priceToY(this.activePivot.price));
                g.stroke({ color: activeClr.color, width: 1.0, alpha: 0.45 });
            }
        }

        // 2) Minimalist dashed rangeTop / rangeBot boundary lines
        if (showRangeLines && this.cachedRanges.length > 0) {
            g.beginPath();
            let hasHist = false;
            for (let i = 0; i < this.cachedRanges.length; i++) {
                const seg = this.cachedRanges[i];
                if (seg.active) continue;
                const x1 = Math.max(minX, r.getCandleCenterX(seg.startBar));
                const x2 = Math.min(maxX, r.getCandleCenterX(seg.endBar));
                if (x2 <= x1) continue;
                hasHist = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeTop), 5, 4, chartH) || hasHist;
                hasHist = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeBot), 5, 4, chartH) || hasHist;
            }
            if (hasHist) {
                g.stroke({ color: palette.RANGE_LINE, width: 1.0, alpha: 0.28 });
            }

            g.beginPath();
            let hasActive = false;
            const activeRangeEndBar = Math.max(0, r.dataStore.length - 1) + 10;
            for (let i = 0; i < this.cachedRanges.length; i++) {
                const seg = this.cachedRanges[i];
                if (!seg.active) continue;
                const x1 = Math.max(minX, r.getCandleCenterX(seg.startBar));
                const x2 = Math.min(screenW - 8, r.getCandleCenterX(Math.max(seg.endBar, activeRangeEndBar)));
                if (x2 <= x1) continue;
                hasActive = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeTop), 5, 4, chartH) || hasActive;
                hasActive = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeBot), 5, 4, chartH) || hasActive;
            }
            if (hasActive) {
                g.stroke({ color: palette.RANGE_LINE, width: 1.2, alpha: 0.65 });
            }
        }

        // 3) Active locked 50% midpoint line
        let fibLabelAnchor: { x: number; y: number; price: number; text: string } | null = null;
        if (showFib50 && this.activeFib50) {
            const fib50 = this.activeFib50.price;
            const lastBarIdx = Math.max(this.activeFib50.startBar, r.dataStore.length - 1);
            const x1 = Math.max(minX, r.getCandleCenterX(this.activeFib50.startBar));
            const x2 = Math.min(maxX, r.getCandleCenterX(lastBarIdx) + 18);
            const y50 = r.priceToY(fib50);
            if (x2 > x1) {
                g.beginPath();
                if (drawDashedHorizontalLine(g, x1, x2, y50, 4, 3, chartH)) {
                    g.stroke({ color: palette.FIB50, width: 1.0, alpha: 0.72 });
                }
                fibLabelAnchor = { x: x2, y: y50, price: fib50, text: this.activeFib50.label };
            }
        }

        // 3b) Active dashed Sweep-Watch line on -D / D when MAC_HL (-E >= -C) or MAC_LH (E <= C) is active
        let sweepWatchAnchor: { x: number; y: number; text: string } | null = null;
        if (showFailedExtremeWarnings && showSweepWatchLine && this.activeFailedWatch) {
            const fw = this.activeFailedWatch;
            const ySw = r.priceToY(fw.targetPx);
            if (Number.isFinite(ySw) && ySw >= -20 && ySw <= chartH + 20) {
                const x1 = Math.max(minX, r.getCandleCenterX(fw.targetBar));
                const endBar = Math.max(fw.targetBar, r.dataStore.length - 1 + 8);
                const x2 = Math.min(screenW - 8, r.getCandleCenterX(endBar));
                if (x2 > x1) {
                    g.beginPath();
                    if (drawDashedHorizontalLine(g, x1, x2, ySw, 4, 3, chartH)) {
                        g.stroke({ color: palette.SWEEP.color, width: 1.1, alpha: 0.75 });
                    }
                    const watchText = fw.kind === 'MAC_HL'
                        ? `▲ S ${fw.breakPct}% (${fw.sweepPct}% swp)`
                        : `▼ S ${fw.breakPct}% (${fw.sweepPct}% swp)`;
                    sweepWatchAnchor = { x: x2, y: ySw, text: watchText };
                }
            }
        }

        // 3c) Subtle dashed instant close-break watch line at -E / E until a candle closes past it
        let closeBreakWatchAnchor: { x: number; y: number; text: string } | null = null;
        if (
            showFailedExtremeWarnings &&
            showSweepWatchLine &&
            this.activeFailedWatch &&
            this.activeFailedExtremeLine &&
            !this.activeFailedExtremeLine.alerted
        ) {
            const el = this.activeFailedExtremeLine;
            const yEl = r.priceToY(el.failedPx);
            if (Number.isFinite(yEl) && yEl >= -20 && yEl <= chartH + 20) {
                const x1 = Math.max(minX, r.getCandleCenterX(el.failedBar));
                const endBar = Math.max(el.failedBar, r.dataStore.length - 1 + 8);
                const x2 = Math.min(screenW - 8, r.getCandleCenterX(endBar));
                if (x2 > x1) {
                    g.beginPath();
                    if (drawDashedHorizontalLine(g, x1, x2, yEl, 3, 3, chartH)) {
                        g.stroke({ color: palette.PENDING, width: 1.0, alpha: 0.65 });
                    }
                    const watchText = el.kind === 'MAC_HL'
                        ? '▼ Cls<-E 73%/82%→-C'
                        : '▲ Cls>E 72%/79%→C';
                    closeBreakWatchAnchor = { x: x2, y: yEl, text: watchText };
                }
            }
        }

        // 4) Smaller confirmation diamonds (default OFF, zoom-culled when barSpacing < 5)
        if (drawDiamonds) {
            const dsLen = r.dataStore.length;
            const rad = 2.8;
            g.beginPath();
            let hasHigh = false;
            for (let i = 0; i < pivots.length; i++) {
                const p = pivots[i];
                if (p.type !== 'high' || p.confirmedBarIndex < 0 || p.confirmedBarIndex >= dsLen) continue;
                const cx = r.getCandleCenterX(p.confirmedBarIndex);
                if (cx < minX || cx > maxX) continue;
                const cy = r.priceToY(r.dataStore.data[p.confirmedBarIndex * 6 + 2]) - 6;
                g.moveTo(cx, cy - rad).lineTo(cx + rad, cy).lineTo(cx, cy + rad).lineTo(cx - rad, cy).closePath();
                hasHigh = true;
            }
            if (hasHigh) {
                g.fill({ color: palette.DIAMOND_HIGH, alpha: 0.75 });
                g.stroke({ color: palette.DIAMOND_STROKE, width: 0.8, alpha: 0.6 });
            }

            g.beginPath();
            let hasLow = false;
            for (let i = 0; i < pivots.length; i++) {
                const p = pivots[i];
                if (p.type !== 'low' || p.confirmedBarIndex < 0 || p.confirmedBarIndex >= dsLen) continue;
                const cx = r.getCandleCenterX(p.confirmedBarIndex);
                if (cx < minX || cx > maxX) continue;
                const cy = r.priceToY(r.dataStore.data[p.confirmedBarIndex * 6 + 3]) + 6;
                g.moveTo(cx, cy - rad).lineTo(cx + rad, cy).lineTo(cx, cy + rad).lineTo(cx - rad, cy).closePath();
                hasLow = true;
            }
            if (hasLow) {
                g.fill({ color: palette.DIAMOND_LOW, alpha: 0.75 });
                g.stroke({ color: palette.DIAMOND_STROKE, width: 0.8, alpha: 0.6 });
            }
        }

        // 5) Active & History MACRO_SWEEP Trade Brackets (Golden 1 / Golden 2 Sniper highlight + dimmed non-qualifying)
        const showActiveTrades = this.getParam<boolean>('showActiveTrades', true);
        const showHistoryTrades = this.getParam<boolean>('showHistoryTrades', true);
        const highlightGolden = this.getParam<boolean>('highlightGoldenTrades', true);
        const goldenRule = this.getGoldenHighlightRule();
        const rawSessionFilter = this.getParam<string>('sweepSessionFilter', 'GOLDEN (10-16 UTC)');
        const tpClrHex = palette.TP;
        const slClrHex = palette.SL;
        const beClrHex = palette.BE;
        const goldenClrHex = palette.GOLDEN.color;
        const goldenSniperClrHex = palette.GOLDEN_SNIPER.color;
        const ePlusFadeClrHex = palette.E_PLUS_FADE.color;
        const micFlipClrHex = palette.MIC_FLIP.color;
        const invAmberClr = palette.INV;
        const getEffectiveTier = (t: { setupKind: StrictCBCWaveSetupKind; sessionTag: 'GOLDEN' | 'LDN' | 'OFF'; vcsRatio360: number | null; microAligned: boolean }): StrictCBCGoldenTier =>
            highlightGolden && t.setupKind === 'MACRO_SWEEP' ? classifyStrictCBCGoldenTier(t, goldenRule) : 'NONE';
        const getTradeAlphaScale = (t: { setupKind: StrictCBCWaveSetupKind; sessionTag: 'GOLDEN' | 'LDN' | 'OFF'; vcsRatio360: number | null }, tier: StrictCBCGoldenTier): number => {
            if (!highlightGolden) return 1.0;
            if (t.setupKind === 'E_PLUS_WICK_FADE' || t.setupKind === 'MIC_FLIP_BODY') {
                const vcsOk = t.vcsRatio360 === null ? true : t.vcsRatio360 >= 0.85;
                return t.sessionTag === 'GOLDEN' && vcsOk ? 1.0 : 0.50;
            }
            return tier === 'NONE' ? 0.50 : 1.0;
        };
        const dsLenRender = r.dataStore.length;
        const activeRightBar = Math.max(0, dsLenRender - 1) + 6;
        const useGpu = typeof (r as any).drawGPUZoneBoxes === 'function';

        if (useGpu && (showActiveTrades || showHistoryTrades) && (this.activeTrades.length > 0 || this.historyTrades.length > 0)) {
            const boxCount = (showHistoryTrades ? this.historyTrades.length * 2 : 0) + (showActiveTrades ? this.activeTrades.length * 2 : 0);
            const neededFloats = boxCount * 12;
            if (neededFloats > this.gpuTradeData.length) {
                this.gpuTradeData = new Float32Array(Math.max(neededFloats, 2048));
            }
            const key = `${this.lastSyncedLength}_${this.lastSyncedRev}_${isDark ? 1 : 0}_${showActiveTrades ? 1 : 0}_${showHistoryTrades ? 1 : 0}_${highlightGolden ? 1 : 0}_${goldenRule}_${goldenClrHex}_${goldenSniperClrHex}_${ePlusFadeClrHex}_${micFlipClrHex}_${rawSessionFilter}_${this.activeTrades.length}_${this.historyTrades.length}_${activeRightBar}`;
            if (key !== this.gpuTradeKey) {
                const toRGB = (hex: number) => [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255] as const;
                const [bR, bG, bB] = toRGB(tpClrHex);
                const [rR, rG, rB] = toRGB(slClrHex);
                const [cR, cG, cB] = toRGB(beClrHex);
                const [g1R, g1G, g1B] = toRGB(goldenClrHex);
                const [g2R, g2G, g2B] = toRGB(goldenSniperClrHex);
                const [ewR, ewG, ewB] = toRGB(ePlusFadeClrHex);
                const [mfR, mfG, mfB] = toRGB(micFlipClrHex);
                let idx = 0;

                if (showHistoryTrades) {
                    for (let i = 0; i < this.historyTrades.length; i++) {
                        const ht = this.historyTrades[i];
                        const isEw = ht.setupKind === 'E_PLUS_WICK_FADE';
                        const isMf = ht.setupKind === 'MIC_FLIP_BODY';
                        const isPort3 = isEw || isMf;
                        const tier = getEffectiveTier(ht);
                        const isG1 = tier === 'G1';
                        const isG2 = tier === 'G2';
                        const alphaScale = getTradeAlphaScale(ht, tier);
                        const tpHit = ht.status === 'TP_HIT';
                        const offTp = idx * 12;
                        this.gpuTradeData[offTp] = ht.entryBar;
                        this.gpuTradeData[offTp + 1] = ht.exitBarIndex;
                        this.gpuTradeData[offTp + 2] = Math.max(ht.entryPrice, ht.tpPrice);
                        this.gpuTradeData[offTp + 3] = Math.min(ht.entryPrice, ht.tpPrice);
                        this.gpuTradeData[offTp + 4] = isEw ? ewR : isMf ? mfR : isG2 ? g2R : isG1 ? g1R : bR;
                        this.gpuTradeData[offTp + 5] = isEw ? ewG : isMf ? mfG : isG2 ? g2G : isG1 ? g1G : bG;
                        this.gpuTradeData[offTp + 6] = isEw ? ewB : isMf ? mfB : isG2 ? g2B : isG1 ? g1B : bB;
                        this.gpuTradeData[offTp + 7] = (tpHit ? (isPort3 ? 0.07 : isG2 ? 0.08 : isG1 ? 0.06 : 0.08) : (isPort3 ? 0.03 : isG2 ? 0.035 : isG1 ? 0.025 : 0.03)) * alphaScale;
                        this.gpuTradeData[offTp + 8] = (isPort3 ? 0.42 : (tpHit ? (isG2 ? 0.45 : isG1 ? 0.35 : 0.35) : (isG2 ? 0.28 : isG1 ? 0.22 : 0.20))) * alphaScale;
                        this.gpuTradeData[offTp + 9] = isG2 ? 1.4 : isG1 || isPort3 ? 1.15 : 1.0;
                        this.gpuTradeData[offTp + 10] = 1.0;
                        this.gpuTradeData[offTp + 11] = 0;
                        idx++;

                        const stopPx = ht.beArmed ? ht.bePrice : ht.slPrice;
                        const isBe = ht.status === 'BE_HIT';
                        const slHit = ht.status === 'SL_HIT';
                        const offSl = idx * 12;
                        this.gpuTradeData[offSl] = ht.entryBar;
                        this.gpuTradeData[offSl + 1] = ht.exitBarIndex;
                        this.gpuTradeData[offSl + 2] = Math.max(ht.entryPrice, stopPx);
                        this.gpuTradeData[offSl + 3] = Math.min(ht.entryPrice, stopPx);
                        this.gpuTradeData[offSl + 4] = isBe ? cR : rR;
                        this.gpuTradeData[offSl + 5] = isBe ? cG : rG;
                        this.gpuTradeData[offSl + 6] = isBe ? cB : rB;
                        this.gpuTradeData[offSl + 7] = ((slHit || isBe) ? 0.05 : 0.02) * alphaScale;
                        this.gpuTradeData[offSl + 8] = ((slHit || isBe) ? (isG2 ? 0.38 : isG1 || isPort3 ? 0.30 : 0.30) : (isG2 ? 0.22 : 0.18)) * alphaScale;
                        this.gpuTradeData[offSl + 9] = isG2 ? 1.3 : 1.0;
                        this.gpuTradeData[offSl + 10] = 1.0;
                        this.gpuTradeData[offSl + 11] = 0;
                        idx++;
                    }
                }

                if (showActiveTrades) {
                    for (let i = 0; i < this.activeTrades.length; i++) {
                        const at = this.activeTrades[i];
                        const isEw = at.setupKind === 'E_PLUS_WICK_FADE';
                        const isMf = at.setupKind === 'MIC_FLIP_BODY';
                        const isPort3 = isEw || isMf;
                        const tier = getEffectiveTier(at);
                        const isG1 = tier === 'G1';
                        const isG2 = tier === 'G2';
                        const isGold = isG1 || isG2;
                        const alphaScale = getTradeAlphaScale(at, tier);
                        const fillA = (at.isPendingEntry ? 0.04 : (isPort3 ? 0.07 : isG2 ? 0.09 : isG1 ? 0.07 : 0.07)) * alphaScale;
                        const borderA = (isPort3 ? 0.42 : isG2 ? 0.45 : isG1 ? 0.35 : 0.35) * alphaScale;
                        const dashed = at.isPendingEntry ? 1.0 : 0.0;
                        const offTp = idx * 12;
                        this.gpuTradeData[offTp] = at.entryBar;
                        this.gpuTradeData[offTp + 1] = activeRightBar;
                        this.gpuTradeData[offTp + 2] = Math.max(at.entryPrice, at.tpPrice);
                        this.gpuTradeData[offTp + 3] = Math.min(at.entryPrice, at.tpPrice);
                        this.gpuTradeData[offTp + 4] = isEw ? ewR : isMf ? mfR : isG2 ? g2R : isG1 ? g1R : bR;
                        this.gpuTradeData[offTp + 5] = isEw ? ewG : isMf ? mfG : isG2 ? g2G : isG1 ? g1G : bG;
                        this.gpuTradeData[offTp + 6] = isEw ? ewB : isMf ? mfB : isG2 ? g2B : isG1 ? g1B : bB;
                        this.gpuTradeData[offTp + 7] = fillA;
                        this.gpuTradeData[offTp + 8] = borderA;
                        this.gpuTradeData[offTp + 9] = isG2 ? 1.4 : isG1 || isPort3 ? 1.15 : 1.0;
                        this.gpuTradeData[offTp + 10] = dashed;
                        this.gpuTradeData[offTp + 11] = 0;
                        idx++;

                        const stopPx = at.beArmed ? at.bePrice : at.slPrice;
                        const offSl = idx * 12;
                        this.gpuTradeData[offSl] = at.entryBar;
                        this.gpuTradeData[offSl + 1] = activeRightBar;
                        this.gpuTradeData[offSl + 2] = Math.max(at.entryPrice, stopPx);
                        this.gpuTradeData[offSl + 3] = Math.min(at.entryPrice, stopPx);
                        this.gpuTradeData[offSl + 4] = at.beArmed ? cR : rR;
                        this.gpuTradeData[offSl + 5] = at.beArmed ? cG : rG;
                        this.gpuTradeData[offSl + 6] = at.beArmed ? cB : rB;
                        this.gpuTradeData[offSl + 7] = (at.isPendingEntry ? 0.02 : 0.05) * alphaScale;
                        this.gpuTradeData[offSl + 8] = (isG2 ? 0.38 : isGold || isPort3 ? 0.30 : 0.30) * alphaScale;
                        this.gpuTradeData[offSl + 9] = isG2 ? 1.3 : 1.0;
                        this.gpuTradeData[offSl + 10] = dashed;
                        this.gpuTradeData[offSl + 11] = 0;
                        idx++;
                    }
                }

                this.gpuTradeCount = idx;
                this.gpuTradeKey = key;
            }
            (r as any).drawGPUZoneBoxes(`${this.id}_TRADE_BOXES`, this.gpuTradeData, this.gpuTradeCount, this.gpuTradeKey, layout);
        }

        // Graphics fallback boxes + subtle dashed connectors for History Trades
        if (showHistoryTrades && this.historyTrades.length > 0) {
            for (let i = 0; i < this.historyTrades.length; i++) {
                const ht = this.historyTrades[i];
                const xEntry = r.getCandleCenterX(ht.entryBar);
                const xExit = r.getCandleCenterX(ht.exitBarIndex);
                if (Math.max(xEntry, xExit) < minX || Math.min(xEntry, xExit) > maxX) continue;
                const yEntry = r.priceToY(ht.entryPrice);
                const yExit = r.priceToY(ht.exitPrice);
                const isEw = ht.setupKind === 'E_PLUS_WICK_FADE';
                const isMf = ht.setupKind === 'MIC_FLIP_BODY';
                const isPort3 = isEw || isMf;
                const tier = getEffectiveTier(ht);
                const isG2 = tier === 'G2';
                const isG1 = tier === 'G1';
                const isGold = isG1 || isG2;
                const setupClr = isEw ? ePlusFadeClrHex : isMf ? micFlipClrHex : (isG2 ? goldenSniperClrHex : goldenClrHex);
                const alphaScale = getTradeAlphaScale(ht, tier);

                if (!useGpu) {
                    const yTp = r.priceToY(ht.tpPrice);
                    const ySl = r.priceToY(ht.beArmed ? ht.bePrice : ht.slPrice);
                    const boxX = Math.min(xEntry, xExit);
                    const boxW = Math.max(2, Math.abs(xExit - xEntry));
                    const tpHit = ht.status === 'TP_HIT';
                    const slHit = ht.status === 'SL_HIT';
                    const isBe = ht.status === 'BE_HIT';
                    const tpBoxClr = (isGold || isPort3) ? setupClr : tpClrHex;

                    g.beginPath();
                    g.rect(boxX, Math.min(yEntry, yTp), boxW, Math.max(1, Math.abs(yTp - yEntry)));
                    g.fill({ color: tpBoxClr, alpha: (tpHit ? (isPort3 ? 0.07 : isG2 ? 0.08 : isG1 ? 0.06 : 0.08) : (isPort3 ? 0.03 : isG2 ? 0.035 : isG1 ? 0.025 : 0.03)) * alphaScale });
                    g.stroke({ color: tpBoxClr, width: isG2 ? 1.4 : isG1 || isPort3 ? 1.15 : 1.0, alpha: (isPort3 ? 0.42 : (tpHit ? (isG2 ? 0.45 : isG1 ? 0.35 : 0.35) : (isG2 ? 0.28 : isG1 ? 0.22 : 0.20))) * alphaScale });

                    const slBoxClr = isBe ? beClrHex : slClrHex;
                    g.beginPath();
                    g.rect(boxX, Math.min(yEntry, ySl), boxW, Math.max(1, Math.abs(ySl - yEntry)));
                    g.fill({ color: slBoxClr, alpha: ((slHit || isBe) ? 0.05 : 0.02) * alphaScale });
                    g.stroke({ color: slBoxClr, width: isG2 ? 1.3 : 1.0, alpha: ((slHit || isBe) ? (isG2 ? 0.38 : isG1 || isPort3 ? 0.30 : 0.30) : (isG2 ? 0.22 : 0.18)) * alphaScale });
                }

                const connClr = isPort3
                    ? setupClr
                    : isGold && ht.status === 'TP_HIT'
                        ? setupClr
                        : ht.status === 'TP_HIT'
                            ? tpClrHex
                            : ht.status === 'SL_HIT'
                                ? slClrHex
                                : ht.status === 'BE_HIT'
                                    ? beClrHex
                                    : isGold
                                        ? setupClr
                                        : ht.status === 'INV_PIVOT_EXIT'
                                            ? invAmberClr
                                            : palette.GAP;
                const clipped = clipSegmentToViewport(xEntry, yEntry, xExit, yExit, minX, -40, maxX, chartH + 40);
                if (clipped) {
                    const [cx1, cy1, cx2, cy2] = clipped;
                    const dist = Math.hypot(cx2 - cx1, cy2 - cy1);
                    if (Number.isFinite(dist) && dist > 0) {
                        const rawSteps = Math.max(1, Math.floor(dist / 6));
                        g.beginPath();
                        if (rawSteps > 400) {
                            g.moveTo(cx1, cy1).lineTo(cx2, cy2);
                        } else {
                            for (let s = 0; s < rawSteps; s += 2) {
                                const t0 = s / rawSteps;
                                const t1 = Math.min(1, (s + 1) / rawSteps);
                                g.moveTo(cx1 + (cx2 - cx1) * t0, cy1 + (cy2 - cy1) * t0)
                                    .lineTo(cx1 + (cx2 - cx1) * t1, cy1 + (cy2 - cy1) * t1);
                            }
                        }
                        g.stroke({ color: connClr, width: isG2 ? 1.4 : isG1 || isPort3 ? 1.15 : 1.0, alpha: (isPort3 ? 0.58 : isG2 ? 0.60 : isG1 ? 0.48 : 0.55) * alphaScale });
                    }
                }
            }
        }

        // Graphics fallback boxes + entry/BE lines for Active Trades
        if (showActiveTrades && this.activeTrades.length > 0) {
            for (let i = 0; i < this.activeTrades.length; i++) {
                const at = this.activeTrades[i];
                const x1 = Math.max(minX, r.getCandleCenterX(at.entryBar));
                const x2 = Math.min(maxX, r.getCandleCenterX(activeRightBar));
                if (x2 <= x1) continue;
                const yEntry = r.priceToY(at.entryPrice);
                const yTp = r.priceToY(at.tpPrice);
                const ySl = r.priceToY(at.beArmed ? at.bePrice : at.slPrice);
                const isEw = at.setupKind === 'E_PLUS_WICK_FADE';
                const isMf = at.setupKind === 'MIC_FLIP_BODY';
                const isPort3 = isEw || isMf;
                const tier = getEffectiveTier(at);
                const isG2 = tier === 'G2';
                const isG1 = tier === 'G1';
                const isGold = isG1 || isG2;
                const setupClr = isEw ? ePlusFadeClrHex : isMf ? micFlipClrHex : (isG2 ? goldenSniperClrHex : goldenClrHex);
                const alphaScale = getTradeAlphaScale(at, tier);

                if (!useGpu) {
                    const fillA = (at.isPendingEntry ? 0.04 : (isPort3 ? 0.07 : isG2 ? 0.09 : isG1 ? 0.07 : 0.07)) * alphaScale;
                    const tpBoxClr = (isGold || isPort3) ? setupClr : tpClrHex;
                    g.beginPath();
                    g.rect(x1, Math.min(yEntry, yTp), x2 - x1, Math.max(1, Math.abs(yTp - yEntry)));
                    g.fill({ color: tpBoxClr, alpha: fillA });
                    g.stroke({ color: tpBoxClr, width: isG2 ? 1.4 : isG1 || isPort3 ? 1.15 : 1.0, alpha: (isPort3 ? 0.42 : isG2 ? 0.45 : isG1 ? 0.35 : 0.35) * alphaScale });

                    const slBoxClr = at.beArmed ? beClrHex : slClrHex;
                    g.beginPath();
                    g.rect(x1, Math.min(yEntry, ySl), x2 - x1, Math.max(1, Math.abs(ySl - yEntry)));
                    g.fill({ color: slBoxClr, alpha: (at.isPendingEntry ? 0.02 : 0.05) * alphaScale });
                    g.stroke({ color: slBoxClr, width: isG2 ? 1.3 : 1.0, alpha: (isG2 ? 0.38 : isG1 || isPort3 ? 0.30 : 0.30) * alphaScale });
                }

                g.beginPath();
                if (drawDashedHorizontalLine(g, x1, x2, yEntry, 4, 3, chartH)) {
                    g.stroke({ color: (isGold || isPort3) ? setupClr : palette.ENTRY_LINE, width: isG2 ? 1.4 : isG1 || isPort3 ? 1.15 : 1.0, alpha: (isPort3 ? 0.58 : isG2 ? 0.72 : isG1 ? 0.62 : 0.72) * alphaScale });
                }
                if (at.beArmed) {
                    g.beginPath();
                    if (drawDashedHorizontalLine(g, x1, x2, ySl, 4, 2, chartH)) {
                        g.stroke({ color: beClrHex, width: 1.25, alpha: 0.85 * alphaScale });
                    }
                }
            }
        }

        // 6) Pooled BitmapText labels under labelContainer with bounding-box de-collision
        const wantsLabels =
            showWaveLabels ||
            showMacroRefLabels ||
            sweepLabelMode !== 'Off' ||
            (showWickRevWarnings && barSpacing >= 5 && this.cachedWaveNodes.some(n => Boolean(n.isWickRejection))) ||
            (showFailedExtremeWarnings && barSpacing >= 5 && this.cachedWaveNodes.some(n => Boolean(n.failedExtremeKind))) ||
            (showFailedCloseBreakBadges && barSpacing >= 5 && this.cachedFailedCloseBreaks.length > 0) ||
            fibLabelAnchor !== null ||
            sweepWatchAnchor !== null ||
            closeBreakWatchAnchor !== null ||
            this.activeRangeMeta !== null ||
            (showActiveTrades && this.activeTrades.length > 0) ||
            (showHistoryTrades && this.historyTrades.length > 0);
        const canDrawLabels = wantsLabels && Boolean((r as any).isInitialized && (r as any).indicatorMainContainer);
        if (!canDrawLabels) {
            this.hideLabels();
            return;
        }

        if (!this.labelContainer) {
            this.labelContainer = new Container();
        }
        if (this.labelContainer.parent !== r.indicatorMainContainer) {
            if (this.labelContainer.parent) {
                this.labelContainer.parent.removeChild(this.labelContainer);
            }
            r.indicatorMainContainer.addChild(this.labelContainer);
        }
        this.labelContainer.visible = true;

        let lblIdx = 0;
        const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
        const makeRect = (
            text: string,
            fontSize: number,
            x: number,
            y: number,
            anchorX: number,
            anchorY: number
        ) => {
            const w = Math.max(8, text.length * fontSize * 0.58);
            const h = fontSize * 1.15;
            const x1 = x - w * anchorX;
            const y1 = y - h * anchorY;
            return { x1, y1, x2: x1 + w, y2: y1 + h };
        };
        const overlapsAny = (rect: { x1: number; y1: number; x2: number; y2: number }, pad = 2) => {
            for (let b = 0; b < placedBoxes.length; b++) {
                const o = placedBoxes[b];
                if (
                    rect.x1 - pad < o.x2 &&
                    rect.x2 + pad > o.x1 &&
                    rect.y1 - pad < o.y2 &&
                    rect.y2 + pad > o.y1
                ) {
                    return true;
                }
            }
            return false;
        };
        const tryPlaceLabel = (
            text: string,
            fontSize: number,
            color: number,
            alpha: number,
            x: number,
            y: number,
            anchorX: number,
            anchorY: number,
            force: boolean
        ): boolean => {
            const rect = makeRect(text, fontSize, x, y, anchorX, anchorY);
            if (!force && overlapsAny(rect)) return false;
            const lbl = this.allocLabel(lblIdx++, fontSize, anchorX, anchorY);
            lbl.text = text;
            lbl.tint = color;
            lbl.alpha = alpha;
            lbl.x = x;
            lbl.y = y;
            placedBoxes.push(rect);
            return true;
        };

        const replacedBySweepId = new Map<number, StrictCBCMacroRefAnnotation>();
        if (sweepLabelMode !== 'Off') {
            for (let i = 0; i < this.cachedMacroRefAnnotations.length; i++) {
                const ref = this.cachedMacroRefAnnotations[i];
                if (ref.isSweep) replacedBySweepId.set(ref.id, ref);
            }
        }

        const baseWavePad = drawDiamonds ? 14 : 7;
        const extDrawnByNodeId = new Set<number>();

        // 6a) Primary macro wave labels & swept origins (highest visual priority)
        if (showWaveLabels) {
            for (let i = 0; i < waveNodes.length; i++) {
                const n = waveNodes[i];
                const isMicro = n.mode === 'RANGE_BULL' || n.mode === 'RANGE_BEAR';
                if (isMicro) continue;
                const px = r.getCandleCenterX(n.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(n.price);
                const isHigh = n.type === 'high';
                const sweepRep = replacedBySweepId.get(n.id);
                const mainText = sweepRep ? sweepRep.label : n.label;
                const mainColor = sweepRep ? sweepClr.color : modeColorMap[n.mode].color;
                const mainY = isHigh ? py - baseWavePad : py + baseWavePad;
                tryPlaceLabel(mainText, macroFontSize, mainColor, 1.0, px, mainY, 0.5, isHigh ? 1 : 0, true);
            }

            // 6b) Compact second-line macro extension sub-labels (de-collided)
            if (drawExtSubLabels) {
                for (let i = 0; i < waveNodes.length; i++) {
                    const n = waveNodes[i];
                    if (n.mode !== 'TREND_BULL' && n.mode !== 'TREND_BEAR') continue;
                    if (replacedBySweepId.has(n.id)) continue;
                    const extSuffix = formatMacroExtSuffix(n.extRatio, n.extZone, macroExtFormat);
                    if (!extSuffix) continue;
                    const px = r.getCandleCenterX(n.barIndex);
                    if (px < minX || px > maxX) continue;
                    const py = r.priceToY(n.price);
                    const isHigh = n.type === 'high';
                    const mainY = isHigh ? py - baseWavePad : py + baseWavePad;
                    const subY = isHigh ? mainY - macroFontSize - 1 : mainY + macroFontSize + 1;
                    if (tryPlaceLabel(extSuffix, extFontSize, modeColorMap[n.mode].color, 0.72, px, subY, 0.5, isHigh ? 1 : 0, false)) {
                        extDrawnByNodeId.add(n.id);
                    }
                }
            }

            // 6c) Smaller lowercase micro range labels (zoom-culled when barSpacing < 5, de-collided)
            if (showMicroLabels) {
                for (let i = 0; i < waveNodes.length; i++) {
                    const n = waveNodes[i];
                    const isMicro = n.mode === 'RANGE_BULL' || n.mode === 'RANGE_BEAR';
                    if (!isMicro) continue;
                    const px = r.getCandleCenterX(n.barIndex);
                    if (px < minX || px > maxX) continue;
                    const py = r.priceToY(n.price);
                    const isHigh = n.type === 'high';
                    const sweepRep = replacedBySweepId.get(n.id);
                    const mainText = sweepRep ? sweepRep.label : n.label;
                    const mainColor = sweepRep ? sweepClr.color : modeColorMap[n.mode].color;
                    const mainY = isHigh ? py - (baseWavePad - 1) : py + (baseWavePad - 1);
                    tryPlaceLabel(mainText, microFontSize, mainColor, sweepRep ? 0.95 : 0.85, px, mainY, 0.5, isHigh ? 1 : 0, Boolean(sweepRep));
                }
            }
        }

        // 6d) Secondary macroRef labels (-B / B) offset cleanly above/below wave label
        if (this.cachedMacroRefAnnotations.length > 0 && (showMacroRefLabels || sweepLabelMode !== 'Off')) {
            const refFontSize = Math.max(9, macroFontSize);
            const stackedByNodeId = new Map<number, number>();
            for (let i = 0; i < this.cachedMacroRefAnnotations.length; i++) {
                const ref = this.cachedMacroRefAnnotations[i];
                const isSweep = Boolean(ref.isSweep);
                if (isSweep && sweepLabelMode !== 'Off' && showWaveLabels) continue;
                if (isSweep ? sweepLabelMode === 'Off' : !showMacroRefLabels) continue;
                const px = r.getCandleCenterX(ref.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(ref.price);
                const isHigh = ref.type === 'high';
                const stackCount = stackedByNodeId.get(ref.id) ?? 0;
                stackedByNodeId.set(ref.id, stackCount + 1);
                const extShift = extDrawnByNodeId.has(ref.id) ? extFontSize + 2 : 0;
                const yOffset = baseWavePad + macroFontSize + 5 + extShift + stackCount * (refFontSize + 3);
                const y = isHigh ? py - yOffset : py + yOffset;
                tryPlaceLabel(
                    ref.label,
                    refFontSize,
                    isSweep ? sweepClr.color : modeColorMap[ref.mode].color,
                    isSweep ? 0.95 : 0.85,
                    px,
                    y,
                    0.5,
                    isHigh ? 1 : 0,
                    isSweep
                );
            }
        }

        // 6d-bis) Warning-only wick-rejection & failed-extreme tags (de-collided, zoom-culled when barSpacing < 5, never on MAC_SWEEP)
        if ((showWickRevWarnings || showFailedExtremeWarnings) && barSpacing >= 5) {
            const warnFontSize = Math.max(9, Math.min(macroFontSize - 1, microFontSize));
            const warnColor = palette.PENDING;
            for (let i = 0; i < waveNodes.length; i++) {
                const n = waveNodes[i];
                const px = r.getCandleCenterX(n.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(n.price);
                const isHigh = n.type === 'high';
                const isMicro = n.mode === 'RANGE_BULL' || n.mode === 'RANGE_BEAR';
                const labelH = isMicro ? microFontSize : macroFontSize;
                const extShift = extDrawnByNodeId.has(n.id) ? extFontSize + 2 : 0;
                const warnOffset = baseWavePad + labelH + 3 + extShift;
                let warnY = isHigh ? py - warnOffset : py + warnOffset;

                if (showWickRevWarnings && n.isWickRejection) {
                    const pct = n.wickRevPct ?? 0;
                    if (pct >= wickWarningMinPct) {
                        const warnArrow = isHigh ? '▼' : '▲';
                        const warnText = `${warnArrow} ⚠${pct}%`;
                        if (!tryPlaceLabel(warnText, warnFontSize, warnColor, 0.95, px, warnY, 0.5, isHigh ? 1 : 0, false)) {
                            const altY = isHigh ? warnY - (warnFontSize + 3) : warnY + (warnFontSize + 3);
                            tryPlaceLabel(warnText, warnFontSize, warnColor, 0.95, px, altY, 0.5, isHigh ? 1 : 0, false);
                        }
                        warnY = isHigh ? warnY - (warnFontSize + 3) : warnY + (warnFontSize + 3);
                    }
                }

                if (showFailedExtremeWarnings && n.failedExtremeKind) {
                    const fePct = n.failedExtremeBouncePct ?? 0;
                    const feTag =
                        n.failedExtremeKind === 'MAC_HL'
                            ? `▲ ⚠HL ${fePct}%`
                            : n.failedExtremeKind === 'MAC_LH'
                                ? `▼ ⚠LH ${fePct}%`
                                : n.failedExtremeKind === 'MIC_HL'
                                    ? `▲ ⚠hl ${fePct}%`
                                    : `▼ ⚠lh ${fePct}%`;
                    if (!tryPlaceLabel(feTag, warnFontSize, warnColor, 0.95, px, warnY, 0.5, isHigh ? 1 : 0, false)) {
                        const altY = isHigh ? warnY - (warnFontSize + 3) : warnY + (warnFontSize + 3);
                        tryPlaceLabel(feTag, warnFontSize, warnColor, 0.95, px, altY, 0.5, isHigh ? 1 : 0, false);
                    }
                }
            }
        }

        // 6e) 2-WAY ↕ decision badge (Right-Side Offset keeps it right of live candles away from micro letters & price scale)
        if (this.activeRangeMeta) {
            const rm = this.activeRangeMeta;
            const showChartDecisionBadge =
                decisionBadgeMode === 'Right-Side Offset' ||
                decisionBadgeMode === 'Always in Range' ||
                (decisionBadgeMode === 'Hide on Micro (a,b..)' && rm.microPivotCount === 0);
            if (showChartDecisionBadge) {
                const badge = formatTwoWayDecisionBadge(rm.twoWaySweepProb, rm.microPivotCount, rm.microFlipCount);
                const badgeText = badge.text;
                const badgeColor = badge.tone === 'SWP'
                    ? palette.SWEEP.color
                    : badge.tone === 'CNT'
                        ? palette.TREND_BEAR.color
                        : palette.PENDING;
                const estW = badgeText.length * tradeFontSize * 0.58;
                const yTop = r.priceToY(rm.rangeTop);
                const yBot = r.priceToY(rm.rangeBot);
                const minY = tradeFontSize + 4;
                const maxY = chartH - 10;

                if (decisionBadgeMode === 'Right-Side Offset') {
                    const liveRightX = r.getCandleCenterX(Math.max(0, r.dataStore.length - 1)) + 14;
                    const fitsRight = liveRightX + estW <= screenW - 8;
                    const xBadge = fitsRight ? liveRightX : Math.max(estW + 8, screenW - 8);
                    const anchorX = fitsRight ? 0 : 1;
                    const yMid = Math.max(minY, Math.min(maxY, (yTop + yBot) * 0.5));
                    const yTopClamp = Math.max(minY, Math.min(maxY, yTop - 6));
                    if (!tryPlaceLabel(badgeText, tradeFontSize, badgeColor, 0.95, xBadge, yMid, anchorX, 0.5, false)) {
                        if (!tryPlaceLabel(badgeText, tradeFontSize, badgeColor, 0.95, xBadge, yTopClamp, anchorX, 1, false)) {
                            const yBotClamp = Math.max(minY, Math.min(maxY, yBot + tradeFontSize + 6));
                            tryPlaceLabel(badgeText, tradeFontSize, badgeColor, 0.95, xBadge, yBotClamp, anchorX, 0, false);
                        }
                    }
                } else {
                    const xBadge = Math.min(screenW - 8, Math.max(estW + 8, r.getCandleCenterX(rm.endBar) + 16));
                    const baseY = Math.max(minY, Math.min(maxY, yTop - 6));
                    if (!tryPlaceLabel(badgeText, tradeFontSize, badgeColor, 0.95, xBadge, baseY, 1, 1, false)) {
                        const altY = Math.max(minY, Math.min(maxY, yBot + tradeFontSize + 6));
                        tryPlaceLabel(badgeText, tradeFontSize, badgeColor, 0.95, xBadge, altY, 1, 0, false);
                    }
                }
            }
        }

        const formatSetupBadge = (
            t: { setupKind: StrictCBCWaveSetupKind },
            tier: StrictCBCGoldenTier
        ): { prefix: string; color: number | null } => {
            if (t.setupKind === 'E_PLUS_WICK_FADE') {
                return { prefix: 'EW★ ', color: ePlusFadeClrHex };
            }
            if (t.setupKind === 'MIC_FLIP_BODY') {
                return { prefix: 'MF★ ', color: micFlipClrHex };
            }
            if (!highlightGolden || tier === 'NONE') {
                return { prefix: '', color: null };
            }
            return {
                prefix: tier === 'G2' ? 'G2★★ ' : 'G1★ ',
                color: tier === 'G2' ? goldenSniperClrHex : goldenClrHex
            };
        };

        // 6f) Active trade badge right-aligned cleanly inside chart bounds + left-edge R:R labels
        if (showActiveTrades && this.activeTrades.length > 0) {
            for (let i = 0; i < this.activeTrades.length; i++) {
                const at = this.activeTrades[i];
                const tier = getEffectiveTier(at);
                const badge = formatSetupBadge(at, tier);
                const alphaScale = getTradeAlphaScale(at, tier);
                const xEntry = r.getCandleCenterX(at.entryBar);
                const xRightRaw = r.getCandleCenterX(activeRightBar);
                const xRight = Math.min(screenW - 8, xRightRaw);
                const yEntryRaw = r.priceToY(at.entryPrice);
                const yEntry = Math.max(10, Math.min(chartH - 10, yEntryRaw));
                const side = at.dir === 1 ? 'LONG' : 'SHORT';
                const uSign = at.unrealizedR >= 0 ? '+' : '';
                const tag = at.isPendingEntry
                    ? `${badge.prefix}PEND ${side}`
                    : `${badge.prefix}LIVE ${side} ${uSign}${at.unrealizedR.toFixed(1)}R${at.beArmed ? ' (BE)' : ''}`;
                const clr = badge.color !== null
                    ? badge.color
                    : at.beArmed
                        ? beClrHex
                        : (at.dir === 1 ? tpClrHex : slClrHex);
                tryPlaceLabel(tag, tradeFontSize, clr, 0.95 * alphaScale, xRight, yEntry - 2, 1, 1, true);

                // Left-edge R:R labels on active trade rectangle box
                if (barSpacing >= 3) {
                    const yTp = r.priceToY(at.tpPrice);
                    const ySl = r.priceToY(at.beArmed ? at.bePrice : at.slPrice);
                    const xLeft = Math.max(4, Math.min(xEntry, xRightRaw) + 3);
                    if (xLeft < screenW - 12 && Math.max(xEntry, xRightRaw) > 4) {
                        const tpR = at.stopDist > 0 ? Math.abs(at.tpPrice - at.entryPrice) / at.stopDist : 0;
                        const tpLabel = `TP +${tpR.toFixed(1)}R`;
                        const slLabel = at.beArmed ? 'BE' : 'SL -1.0R';
                        const tpClr = badge.color !== null ? badge.color : tpClrHex;
                        const slClr = at.beArmed ? beClrHex : slClrHex;
                        if (Math.abs(yTp - yEntryRaw) >= tradeFontSize + 2) {
                            const tpY = at.dir === 1 ? Math.max(2, yTp + 2) : Math.min(chartH - 2, yTp - 2);
                            tryPlaceLabel(tpLabel, tradeFontSize, tpClr, 0.92 * alphaScale, xLeft, tpY, 0, at.dir === 1 ? 0 : 1, false);
                        }
                        if (Math.abs(ySl - yEntryRaw) >= tradeFontSize + 2) {
                            const slY = at.dir === 1 ? Math.min(chartH - 2, ySl - 2) : Math.max(2, ySl + 2);
                            tryPlaceLabel(slLabel, tradeFontSize, slClr, 0.92 * alphaScale, xLeft, slY, 0, at.dir === 1 ? 1 : 0, false);
                        }
                    }
                }
            }
        }

        // 6g) Locked 50% fib label (uses dedicated fib50FontSize, de-collided)
        if (fibLabelAnchor) {
            const p = fibLabelAnchor.price;
            const text = `${fibLabelAnchor.text} ${p >= 10 ? p.toFixed(2) : p.toPrecision(5)}`;
            const x = Math.min(screenW - 8, fibLabelAnchor.x + 4);
            const estW = text.length * fib50FontSize * 0.58;
            const anchorX = x + estW > screenW - 6 ? 1 : 0;
            const finalX = anchorX === 1 ? screenW - 8 : x;
            tryPlaceLabel(text, fib50FontSize, palette.FIB50, 0.85, finalX, fibLabelAnchor.y, anchorX, 0.5, false);
        }

        // 6g-bis) Active -D/D Sweep-Watch label at right end of dashed line
        if (sweepWatchAnchor) {
            const text = sweepWatchAnchor.text;
            const estW = text.length * fib50FontSize * 0.58;
            const x = Math.min(screenW - 8, sweepWatchAnchor.x);
            const anchorX = x + estW > screenW - 6 ? 1 : 0;
            const finalX = anchorX === 1 ? screenW - 8 : x;
            tryPlaceLabel(text, fib50FontSize, palette.SWEEP.color, 0.92, finalX, sweepWatchAnchor.y, anchorX, 0.5, false);
        }

        // 6g-ter) Active -E/E instant close-break watch label
        if (closeBreakWatchAnchor) {
            const text = closeBreakWatchAnchor.text;
            const estW = text.length * fib50FontSize * 0.58;
            const x = Math.min(screenW - 8, closeBreakWatchAnchor.x);
            const anchorX = x + estW > screenW - 6 ? 1 : 0;
            const finalX = anchorX === 1 ? screenW - 8 : x;
            tryPlaceLabel(text, fib50FontSize, palette.PENDING, 0.88, finalX, closeBreakWatchAnchor.y, anchorX, 0.5, false);
        }

        // 6g-quater) Instant -E/E close-break badges (barSpacing >= 5, Y-culled, de-collided)
        if (showFailedCloseBreakBadges && barSpacing >= 5 && this.cachedFailedCloseBreaks.length > 0) {
            const dsLen = r.dataStore.length;
            const dsData = r.dataStore.data;
            for (let i = 0; i < this.cachedFailedCloseBreaks.length; i++) {
                const cb = this.cachedFailedCloseBreaks[i];
                if (cb.barIndex < 0 || cb.barIndex >= dsLen) continue;
                const cx = r.getCandleCenterX(cb.barIndex);
                if (cx < minX || cx > maxX) continue;
                const isDown = cb.kind === 'CLOSE_BELOW_HL';
                const anchorPx = isDown ? dsData[cb.barIndex * 6 + 3] : dsData[cb.barIndex * 6 + 2];
                const yRaw = r.priceToY(anchorPx);
                if (!Number.isFinite(yRaw) || yRaw < -20 || yRaw > chartH + 20) continue;
                const y = isDown ? yRaw + 16 : yRaw - 16;
                const badgeText = isDown ? `▼ Cls<-E ${cb.pctGolden}%` : `▲ Cls>E ${cb.pctGolden}%`;
                tryPlaceLabel(badgeText, microFontSize, isDown ? slClrHex : tpClrHex, 0.96, cx, y, 0.5, isDown ? 0 : 1, false);
            }
        }

        // 6h) History trade left-edge R:R labels (single clean label pair with G1★ / G2★★ tier prefix)
        if (showHistoryTrades && drawHistoryTags && this.historyTrades.length > 0) {
            for (let i = 0; i < this.historyTrades.length; i++) {
                const ht = this.historyTrades[i];
                const xEntry = r.getCandleCenterX(ht.entryBar);
                const xExit = r.getCandleCenterX(ht.exitBarIndex);
                if (Math.max(xEntry, xExit) < minX || Math.min(xEntry, xExit) > maxX) continue;
                const tier = getEffectiveTier(ht);
                const badge = formatSetupBadge(ht, tier);
                const alphaScale = getTradeAlphaScale(ht, tier);
                const yEntry = r.priceToY(ht.entryPrice);
                const yTp = r.priceToY(ht.tpPrice);
                const ySl = r.priceToY(ht.beArmed ? ht.bePrice : ht.slPrice);

                // Single clean left-edge label pair (Long: TP top-left, SL/BE bottom-left; Short: inverted)
                const xLeft = Math.max(4, Math.min(xEntry, xExit) + 3);
                if (xLeft < screenW - 12) {
                    const gPrefix = badge.prefix;
                    const tpR = ht.stopDist > 0 ? Math.abs(ht.tpPrice - ht.entryPrice) / ht.stopDist : 0;
                    const sign = ht.realizedR >= 0 ? '+' : '';
                    const tpLabel = ht.status === 'TP_HIT'
                        ? `${gPrefix}TP ${sign}${ht.realizedR.toFixed(2)}R`
                        : `${ht.setupKind !== 'MACRO_SWEEP' ? gPrefix : ''}TP +${tpR.toFixed(1)}R`;
                    const slLabel = ht.status === 'BE_HIT'
                        ? (Math.abs(ht.realizedR) < 0.005 ? `${gPrefix}BE` : `${gPrefix}BE ${sign}${ht.realizedR.toFixed(2)}R`)
                        : ht.status === 'SL_HIT'
                            ? `${gPrefix}SL ${sign}${ht.realizedR.toFixed(2)}R`
                            : ht.status === 'INV_PIVOT_EXIT'
                                ? `${gPrefix}INV ${sign}${ht.realizedR.toFixed(1)}R`
                                : ht.status === 'GAP_RESET'
                                    ? `${gPrefix}GAP ${sign}${ht.realizedR.toFixed(1)}R`
                                    : (ht.beArmed ? 'BE' : 'SL -1.0R');
                    const tpClr = badge.color !== null ? badge.color : tpClrHex;
                    const slClr = ht.status === 'BE_HIT' || (ht.beArmed && ht.status === 'TP_HIT')
                        ? beClrHex
                        : ht.status === 'INV_PIVOT_EXIT'
                            ? invAmberClr
                            : ht.status === 'GAP_RESET'
                                ? palette.GAP
                                : slClrHex;
                    if (Math.abs(yTp - yEntry) >= tradeFontSize + 2) {
                        const tpY = ht.dir === 1 ? Math.max(2, yTp + 2) : Math.min(chartH - 2, yTp - 2);
                        tryPlaceLabel(tpLabel, tradeFontSize, tpClr, 0.92 * alphaScale, xLeft, tpY, 0, ht.dir === 1 ? 0 : 1, false);
                    }
                    if (Math.abs(ySl - yEntry) >= tradeFontSize + 2) {
                        const slY = ht.dir === 1 ? Math.min(chartH - 2, ySl - 2) : Math.max(2, ySl + 2);
                        tryPlaceLabel(slLabel, tradeFontSize, slClr, 0.92 * alphaScale, xLeft, slY, 0, ht.dir === 1 ? 1 : 0, false);
                    }
                }
            }
        }

        for (let i = lblIdx; i < this.labelPool.length; i++) {
            this.labelPool[i].visible = false;
        }
    }

    public override getValueAt(idx: number, ds: DataStore, isDark: boolean, defaultTextClr: number) {
        if (idx < 0 || idx >= ds.length || idx >= this.waveLabelsByBar.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }

        const fmt = (p: number) => {
            if (!Number.isFinite(p) || p === 0) return '—';
            return p >= 1000
                ? p.toLocaleString('en-US', { maximumFractionDigits: 0 })
                : (p >= 10 ? p.toFixed(2) : p.toPrecision(5));
        };

        const palette = this.getThemePalette(isDark);
        const mode = decodeWaveMode(this.waveModeCodes[idx]);
        const waveLabel = this.waveLabelsByBar[idx] || '—';
        const inRange = this.inRangeFlags[idx] === 1;
        const isSweep = this.isSweepFlags[idx] === 1;
        const resState = decodeRangeResolutionState(this.rangeResolutionCodes[idx]);
        const mc = this.microPivotCounts[idx] || 0;
        const flips = this.microFlipCounts[idx] || 0;
        const fib50 = this.prevLegFib50s[idx];
        const extRatio = this.macroExtRatios[idx];
        const extZone = decodeExtZone(this.macroExtZoneCodes[idx]);

        const shortMode = mode === 'TREND_BULL'
            ? 'BULL'
            : mode === 'TREND_BEAR'
                ? 'BEAR'
                : mode === 'RANGE_BULL'
                    ? 'rBULL'
                    : mode === 'RANGE_BEAR'
                        ? 'rBEAR'
                        : 'INIT';
        const decisionBadgeMode = this.getParam<StrictCBCDecisionBadgeMode>('decisionBadgeMode', 'Right-Side Offset');
        const baseIntervalMs = this.runtimeBaseIntervalMs ?? this.detectDataStoreIntervalMs(ds);
        const vcs = this.vcsRatio360s[idx];
        const parts: string[] = [`${waveLabel} (${shortMode})`];
        const rawTwoWayProb = this.twoWaySweepProbs[idx];
        const twoWayProb = Number.isFinite(rawTwoWayProb) ? rawTwoWayProb : null;
        let twoWayBadgeTone: 'SWP' | 'CNT' | 'NEUTRAL' | null = null;
        if (inRange) {
            if (decisionBadgeMode !== 'Off') {
                const badge = formatTwoWayDecisionBadge(twoWayProb, mc, flips);
                twoWayBadgeTone = badge.tone;
                parts.push(badge.text);
            }
        } else if (resState === 'CONFIRMED_SWEEP') {
            parts.push('SWEEP');
        } else if (resState === 'CONFIRMED_CONT') {
            parts.push('CONT');
        } else if (isSweep) {
            parts.push('SWEEP');
        }
        if (Number.isFinite(fib50)) {
            parts.push(`50%: ${fmt(fib50)}`);
        }
        if (Number.isFinite(extRatio) && extRatio > 0 && extZone !== 'NONE' && !inRange) {
            parts.push(`Ext ${extRatio.toFixed(2)}`);
        }
        const tradeCfg = this.getTradeConfig();
        const filterPreset = tradeCfg.indicatorFilterPreset ?? 'Off';
        const hasActive1mFilter = filterPreset !== 'Off';
        if (baseIntervalMs !== 60_000) {
            parts.push(hasActive1mFilter ? `1m Filters: BYPASSED (${filterPreset})` : 'VCS: N/A (1m only)');
            parts.push('EX14/CVD20: N/A (1m only)');
        } else {
            if (Number.isFinite(vcs)) {
                parts.push(`VCS: ${vcs.toFixed(2)}`);
            }
            const ex14 = this.exhaust14s[idx];
            if (Number.isFinite(ex14)) {
                parts.push(`EX14: ${ex14.toFixed(0)}`);
            }
            const cvd20 = this.rawCvd20Ratios[idx];
            if (Number.isFinite(cvd20)) {
                parts.push(`CVD20: ${cvd20 >= 0 ? '+' : ''}${cvd20.toFixed(2)}`);
            }
        }
        const showWickRevWarnings = this.getParam<boolean>('showWickRevWarnings', true);
        const wickWarningMinPct = this.getParam<number>('wickWarningMinPct', 60);
        const wickFlag = this.isWickRejectionFlags[idx];
        const isWickRej = wickFlag !== 0;
        const wickPct = this.wickRevPcts[idx] || 0;
        const showWickLegend = showWickRevWarnings && isWickRej && wickPct >= wickWarningMinPct;
        if (showWickLegend) {
            const wickArrow = wickFlag === -1 ? '▲' : '▼';
            parts.push(`${wickArrow} ⚠ WICK REJ (~${wickPct}% REV)`);
        }
        const showFailedExtremeWarnings = this.getParam<boolean>('showFailedExtremeWarnings', true);
        const failedExtKind = decodeFailedExtremeKind(this.failedExtremeKindCodes[idx]);
        const failedExtPct = this.failedExtremeBouncePcts[idx] || 0;
        const showFailedExtLegend = showFailedExtremeWarnings && failedExtKind !== null;
        if (showFailedExtLegend) {
            if (failedExtKind === 'MAC_HL') {
                parts.push(`▲ ⚠ HL ${failedExtPct}%→-D (54% S)`);
            } else if (failedExtKind === 'MAC_LH') {
                parts.push(`▼ ⚠ LH ${failedExtPct}%→D (53% S)`);
            } else if (failedExtKind === 'MIC_HL') {
                parts.push(`▲ ⚠ mHL ${failedExtPct}%→-d (~50% S)`);
            } else if (failedExtKind === 'MIC_LH') {
                parts.push(`▼ ⚠ mLH ${failedExtPct}%→d (~50% S)`);
            }
        }
        const showFailedCloseBreakBadges = this.getParam<boolean>('showFailedCloseBreakBadges', true);
        const closeBreakCode = this.failedCloseBreakCodes[idx] || CLOSE_BREAK_NONE;
        const showCloseBreakLegend = showFailedCloseBreakBadges && closeBreakCode !== CLOSE_BREAK_NONE;
        if (showCloseBreakLegend) {
            if (closeBreakCode === CLOSE_BREAK_BELOW_HL) {
                parts.push('▼ 5m Cls<-E 73%/82%→-C');
            } else if (closeBreakCode === CLOSE_BREAK_ABOVE_LH) {
                parts.push('▲ 5m Cls>E 72%/79%→C (C_TGT)');
            }
        }
        const filteredBy1mCount = baseIntervalMs === 60_000 ? (this.tradeSummary.filteredBy1mIndicatorsCount ?? 0) : 0;
        const filteredByMinSlCount = this.tradeSummary.filteredByMinSlCount ?? 0;
        if (this.tradeSummary.totalTrades > 0 || this.activeTrades.length > 0 || filteredBy1mCount > 0 || filteredByMinSlCount > 0) {
            const netSign = this.tradeSummary.totalNetR >= 0 ? '+' : '';
            const fltSuffix = filteredBy1mCount > 0 ? ` · flt:${filteredBy1mCount}` : '';
            const slSkipSuffix = filteredByMinSlCount > 0 ? ` · sl<:${filteredByMinSlCount}` : '';
            let activeSlSuffix = '';
            if (this.activeTrades.length > 0) {
                const a = this.activeTrades[0];
                const aSlPct = a.slPct !== undefined && Number.isFinite(a.slPct)
                    ? a.slPct
                    : (a.entryPrice > 0 ? (a.stopDist / a.entryPrice) * 100 : 0);
                if (aSlPct > 0) activeSlSuffix = ` · sl:${aSlPct.toFixed(2)}%`;
            }
            parts.push(`${this.tradeSummary.totalTrades}T (${netSign}${this.tradeSummary.totalNetR.toFixed(2)}R)${activeSlSuffix}${fltSuffix}${slSkipSuffix}`);
        }

        const inRangeColor = twoWayBadgeTone === 'SWP'
            ? palette.SWEEP.color
            : twoWayBadgeTone === 'CNT'
                ? palette.TREND_BEAR.color
                : palette.PENDING;

        return {
            label: this.name,
            valueStr: parts.join(' | '),
            valueColor: isSweep || resState === 'CONFIRMED_SWEEP'
                ? palette.SWEEP.color
                : inRange
                    ? inRangeColor
                    : (showWickLegend || showFailedExtLegend || showCloseBreakLegend)
                        ? palette.PENDING
                        : (mode ? palette[mode].color : defaultTextClr)
        };
    }

    public override reset(): void {
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.cachedWaveNodes = [];
        this.cachedMacroRefAnnotations = [];
        this.cachedRanges = [];
        this.cachedFailedCloseBreaks = [];
        this.activePivot = null;
        this.activeFailedWatch = null;
        this.activeFailedExtremeLine = null;
        this.activeFib50 = null;
        this.activeRangeMeta = null;
        this.activeTrades = [];
        this.historyTrades = [];
        this.tradeSummary = computeMacroSweepTradeSummary([], []);
        this.gpuTradeCount = 0;
        this.gpuTradeKey = '';
        this.runtimeBaseIntervalMs = null;
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        this.waveModeCodes.fill(WAVE_MODE_NONE);
        this.inRangeFlags.fill(0);
        this.isSweepFlags.fill(0);
        this.rangeResolutionCodes.fill(RES_STATE_NONE);
        this.microPivotCounts.fill(0);
        this.microFlipCounts.fill(0);
        this.rangeTops.fill(NaN);
        this.rangeBots.fill(NaN);
        this.prevLegFib50s.fill(NaN);
        this.macroExtRatios.fill(NaN);
        this.macroExtZoneCodes.fill(EXT_ZONE_NONE);
        this.vcsRatio360s.fill(NaN);
        this.dirEff10s.fill(NaN);
        this.exhaust14s.fill(NaN);
        this.rawCvd20Ratios.fill(NaN);
        this.isWickRejectionFlags.fill(0);
        this.wickRevPcts.fill(0);
        this.failedExtremeKindCodes.fill(FAILED_EXT_NONE);
        this.failedExtremeBouncePcts.fill(0);
        this.failedExtremeTargetPrices.fill(NaN);
        this.failedCloseBreakCodes.fill(CLOSE_BREAK_NONE);
        this.twoWaySweepProbs.fill(NaN);
        this.waveLabelsByBar = [];
        this.hideLabels();
        super.reset();
    }

    public override destroy(): void {
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.cachedWaveNodes = [];
        this.cachedMacroRefAnnotations = [];
        this.cachedRanges = [];
        this.cachedFailedCloseBreaks = [];
        this.activePivot = null;
        this.activeFailedWatch = null;
        this.activeFailedExtremeLine = null;
        this.activeFib50 = null;
        this.activeRangeMeta = null;
        this.activeTrades = [];
        this.historyTrades = [];
        this.tradeSummary = computeMacroSweepTradeSummary([], []);
        this.gpuTradeData = new Float32Array(0);
        this.gpuTradeCount = 0;
        this.gpuTradeKey = '';
        this.lastAlertedSweepKeys.clear();
        this.lastAlertedWickWarnIds.clear();
        this.lastAlertedFailedExtIds.clear();
        this.lastAlertedCloseBreakIds.clear();
        this.waveModeCodes = new Int8Array(0);
        this.inRangeFlags = new Int8Array(0);
        this.isSweepFlags = new Int8Array(0);
        this.rangeResolutionCodes = new Int8Array(0);
        this.microPivotCounts = new Int32Array(0);
        this.microFlipCounts = new Int32Array(0);
        this.rangeTops = new Float64Array(0);
        this.rangeBots = new Float64Array(0);
        this.prevLegFib50s = new Float64Array(0);
        this.macroExtRatios = new Float64Array(0);
        this.macroExtZoneCodes = new Int8Array(0);
        this.vcsRatio360s = new Float64Array(0);
        this.dirEff10s = new Float64Array(0);
        this.exhaust14s = new Float64Array(0);
        this.rawCvd20Ratios = new Float64Array(0);
        this.isWickRejectionFlags = new Int8Array(0);
        this.wickRevPcts = new Int16Array(0);
        this.failedExtremeKindCodes = new Int8Array(0);
        this.failedExtremeBouncePcts = new Int16Array(0);
        this.failedExtremeTargetPrices = new Float64Array(0);
        this.failedCloseBreakCodes = new Int8Array(0);
        this.twoWaySweepProbs = new Float64Array(0);
        this.waveLabelsByBar = [];
        if (this.labelContainer) {
            if (this.labelContainer.parent) {
                this.labelContainer.parent.removeChild(this.labelContainer);
            }
            this.labelContainer.destroy({ children: true });
            this.labelContainer = null;
        }
        this.labelPool = [];
        super.destroy();
    }
}
