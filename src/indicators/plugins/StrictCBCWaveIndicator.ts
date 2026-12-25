import { BitmapText, Container, Graphics } from 'pixi.js';
import type { DataStore } from '../../data/DataStore';
import type { ChartRenderer } from '../../renderer/ChartRenderer';
import { TimeframeResampler } from '../../data/TimeframeResampler';
import { parseColor, parseColorAndAlpha, type IndicatorLayout } from '../Indicator';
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

export type StrictCBCWaveMode = 'TREND_BULL' | 'TREND_BEAR' | 'RANGE_BULL' | 'RANGE_BEAR';

export type StrictCBCSweepLabelMode =
    | 'Continue + Prefix (U, S V, W)'
    | 'Off';

export type StrictCBCMacroExtZone = 'NONE' | 'SUB' | 'DEEP' | 'SHALLOW';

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
    readonly extRatio?: number | null;
    readonly extZone?: StrictCBCMacroExtZone;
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
    readonly prevTimestamp: number | null;
    readonly formingBucket: StrictCBCWaveFormingBucket | null;
    readonly eventSeq: number;
    readonly waveState: StrictCBCWaveLabelerState;
}

export interface StrictCBCWaveTelemetry {
    readonly barIndex: number;
    readonly timestamp: number;
    readonly waveMode: StrictCBCWaveMode;
    readonly waveLabel: string;
    readonly inRange: boolean;
    readonly rangeTop: number | null;
    readonly rangeBot: number | null;
    readonly prevLegFib50: number | null;
    readonly fib50StartSnapshot: { readonly barIndex: number } | null;
    readonly fib50RefLabel: string;
    readonly macroExtRatio: number | null;
    readonly macroExtZone: StrictCBCMacroExtZone;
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

const DEFAULT_HIGH_DIAMOND_COLOR = 0x2196f3; // blue
const DEFAULT_LOW_DIAMOND_COLOR = 0x00bcd4;  // cyan fill w/ black outline

const EXT_ZONE_NONE = 0;
const EXT_ZONE_SUB = 1;
const EXT_ZONE_DEEP = 2;
const EXT_ZONE_SHALLOW = 3;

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
            return `(${ratioStr})`;
        case 'Zone Only':
            return `(${shortZone})`;
        case 'Ratio + Zone':
        default:
            return `(${ratioStr} ${shortZone})`;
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
        rangeFlipBrokenPrice: null
    };
}

/**
 * Pure causal 4-state wave labeler step driven strictly by a confirmed StrictZigZagPivot.
 * Never mutates `prev` or previously emitted wave nodes.
 */
export function stepStrictCBCWaveLabeler(
    prev: StrictCBCWaveLabelerState,
    piv: StrictZigZagPivot,
    sweepLabelMode: StrictCBCSweepLabelMode = 'Continue + Prefix (U, S V, W)'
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

    let label = '';
    let isFlipOrBreak = false;
    let isSweepEvent = false;
    let nodeExtRatio: number | null = null;
    let nodeExtZone: StrictCBCMacroExtZone = 'NONE';
    let macroRef: StrictCBCMacroRefAnnotation | null = null;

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
        // 4) Range Breakout -> Genuine Continuation OR Macro Sweep (Rule A)
        if (piv.type === 'low' && piv.price < rangeBot) {
            const wasBullOriginSweep = rangeOriginBreakDir === 'bull';
            inRange = false;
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
            clearRangeState();
        } else if (piv.type === 'high' && piv.price > rangeTop) {
            const wasBearOriginSweep = rangeOriginBreakDir === 'bear';
            inRange = false;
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
            clearRangeState();
        } else if (rangeActiveAfterBreak) {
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
            if (piv.type === 'high') {
                if (lastRangeHigh === null || piv.price > lastRangeHigh) {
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
                    mode = 'RANGE_BEAR';
                    isFlipOrBreak = true;

                    if (rangeSweepOriginNode !== null) {
                        isSweepEvent = true;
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
        } else {
            // RANGE_BEAR (symmetric mirror of RANGE_BULL)
            if (piv.type === 'low') {
                if (lastRangeLow === null || piv.price < lastRangeLow) {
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
                    mode = 'RANGE_BULL';
                    isFlipOrBreak = true;

                    if (rangeSweepOriginNode !== null) {
                        isSweepEvent = true;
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
        }
    } else if (mode === 'TREND_BULL') {
        // 1) TREND_BULL (A, B, C, D, E, F...)
        if (piv.type === 'high') {
            label = formatStrictCBCWaveLabel('TREND_BULL', bullLetterIdx);
            bullLetterIdx += 1;
            if (lastMacroHigh === null || piv.price > lastMacroHigh) {
                if (lastMacroHigh !== null) {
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
            }
            lastSwingHigh = piv.price;
            lastSwingHighNode = nodeRef;
        } else {
            if (lastMacroLow !== null && piv.price < lastMacroLow) {
                // Bearish MSS (-A < E)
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
        // 2) TREND_BEAR (-A, -B, -C, -D...)
        if (piv.type === 'low') {
            label = formatStrictCBCWaveLabel('TREND_BEAR', bearLetterIdx);
            bearLetterIdx += 1;
            if (lastMacroLow === null || piv.price < lastMacroLow) {
                if (lastMacroLow !== null) {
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
            }
            lastSwingLow = piv.price;
            lastSwingLowNode = nodeRef;
        } else {
            if (lastMacroHigh !== null && piv.price > lastMacroHigh) {
                // Bullish MSS (A > prevMacroHigh)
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
        extRatio: nodeExtRatio,
        extZone: nodeExtZone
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
        rangeFlipBrokenPrice
    };

    return { nextState, node, macroRef };
}

function drawDashedHorizontalLine(
    g: Graphics,
    x1: number,
    x2: number,
    y: number,
    dash = 6,
    gap = 4
): boolean {
    const start = Math.min(x1, x2);
    const end = Math.max(x1, x2);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(y) || end <= start) {
        return false;
    }
    const step = dash + gap;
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
    private activeFib50: { price: number; startBar: number; label: string } | null = null;

    // Pooled BitmapText container so IndicatorManager hides all labels cleanly on toggle
    private labelContainer: Container | null = null;
    private labelPool: BitmapText[] = [];

    private runtimeBaseIntervalMs: number | null = null;
    private lastSyncedLength = -1;
    private lastSyncedRev = -1;

    // Lazy 0-length per-bar typed arrays for zero-allocation crosshair inspection
    private waveModeCodes: Int8Array = new Int8Array(0);
    private inRangeFlags: Int8Array = new Int8Array(0);
    private isSweepFlags: Int8Array = new Int8Array(0);
    private rangeTops: Float64Array = new Float64Array(0);
    private rangeBots: Float64Array = new Float64Array(0);
    private prevLegFib50s: Float64Array = new Float64Array(0);
    private macroExtRatios: Float64Array = new Float64Array(0);
    private macroExtZoneCodes: Int8Array = new Int8Array(0);
    private waveLabelsByBar: string[] = [];

    constructor() {
        super('STRICT_CBC_WAVE', 'Strict CBC Wave');
        this.currentSymbol = 'BTCUSDT';
        this.isOscillator = false;
        this.layerType = 'main';

        this.params = [
            {
                id: 'timeframe',
                name: 'Timeframe',
                type: 'select',
                value: 'Current',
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
            { id: 'showConfirmDiamonds', name: 'Show Confirm Diamonds', type: 'boolean', value: true },
            { id: 'showMacroExtensions', name: 'Show Macro Extensions', type: 'boolean', value: true },
            {
                id: 'macroExtFormat',
                name: 'Macro Extension Format',
                type: 'select',
                value: 'Ratio + Zone',
                options: ['Ratio + Zone', 'Ratio Only', 'Zone Only']
            },
            { id: 'bullTrendColor', name: 'Bull Trend Color (A,B,C)', type: 'color', value: '#B8860B' },
            { id: 'bearTrendColor', name: 'Bear Trend Color (-A,-B,-C)', type: 'color', value: '#9C27B0' },
            { id: 'rangeBullColor', name: 'Range Bull Color (a,b,c)', type: 'color', value: '#2E7D32' },
            { id: 'rangeBearColor', name: 'Range Bear Color (-a,-b,-c)', type: 'color', value: '#607D8B' },
            { id: 'sweepColor', name: 'Sweep Annotation Color', type: 'color', value: '#FF6D00' },
            { id: 'labelFontSize', name: 'Label Font Size', type: 'number', value: 16, min: 10, max: 28, step: 1 }
        ];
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
                { name: 'range_top', type: 'number', nullable: true, extract: t => t.rangeTop },
                { name: 'range_bot', type: 'number', nullable: true, extract: t => t.rangeBot },
                { name: 'prev_leg_fib50', type: 'number', nullable: true, extract: t => t.prevLegFib50 },
                { name: 'fib50_start_bar', type: 'number', nullable: true, extract: t => t.fib50StartSnapshot?.barIndex ?? null },
                { name: 'fib50_ref_label', type: 'string', extract: t => t.fib50RefLabel },
                { name: 'macro_ext_ratio', type: 'number', nullable: true, extract: t => t.macroExtRatio },
                { name: 'macro_ext_zone', type: 'string', extract: t => t.macroExtZone },
                { name: 'is_sweep_event', type: 'boolean', extract: t => t.isSweepEvent },
                { name: 'confirmed_wave_event', type: 'string', extract: t => t.confirmedWaveEvent },
                { name: 'pivot_bar_index', type: 'number', nullable: true, extract: t => t.confirmedPivotsOnBar.length > 0 ? t.confirmedPivotsOnBar[t.confirmedPivotsOnBar.length - 1].barIndex : null },
                { name: 'pivot_price', type: 'number', nullable: true, extract: t => t.confirmedPivotsOnBar.length > 0 ? t.confirmedPivotsOnBar[t.confirmedPivotsOnBar.length - 1].price : null },
                { name: 'pivot_type', type: 'string', nullable: true, extract: t => t.confirmedPivotsOnBar.length > 0 ? t.confirmedPivotsOnBar[t.confirmedPivotsOnBar.length - 1].type : null }
            ]
        };
    }

    public getEffectiveTfMs(chartTfMs: number): number {
        const mode = this.getParam<string>('timeframe', 'Current');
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
        this.activePivot = null;
        this.activeFib50 = null;
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        const tf = this.getParam<string>('timeframe', 'Current');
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
        const tf = this.getParam<string>('timeframe', 'Current');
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
            prevTimestamp: null,
            formingBucket: null,
            eventSeq: 0,
            waveState: createInitialWaveLabelerState()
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
        seq: number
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
                extRatio: node.extRatio ?? null,
                extZone: node.extZone ?? 'NONE',
                prevLegFib50: waveState.prevLegFib50,
                fib50RefLabel: waveState.fib50RefLabel,
                inRange: waveState.inRange,
                rangeTop: waveState.rangeTop,
                rangeBot: waveState.rangeBot,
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

        const cbcCandleBase: StrictCBCCandle = {
            time: candle.time,
            open: candle.open,
            high: candle.high,
            low: candle.low,
            close: candle.close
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

                if (confirmedPivot) {
                    const waveRes = stepStrictCBCWaveLabeler(baseWaveState, confirmedPivot, config.sweepLabelMode);
                    nextWaveState = waveRes.nextState;
                    waveNodesOnBar.push(waveRes.node);
                    if (waveRes.macroRef) macroRefAnnotationsOnBar.push(waveRes.macroRef);
                    nextEventSeq += 1;
                    events.push(this.buildWaveEvent(waveRes.node, nextWaveState, barIndex, candle.time, config, nextEventSeq));
                }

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
                        prevTimestamp: candle.time,
                        formingBucket: null,
                        eventSeq: nextEventSeq,
                        waveState: nextWaveState
                    },
                    telemetry: {
                        barIndex,
                        timestamp: candle.time,
                        waveMode: nextWaveState.mode,
                        waveLabel: nextWaveState.lastWaveLabel,
                        inRange: nextWaveState.inRange,
                        rangeTop: nextWaveState.rangeTop,
                        rangeBot: nextWaveState.rangeBot,
                        prevLegFib50: nextWaveState.prevLegFib50,
                        fib50StartSnapshot: nextWaveState.fib50StartBar !== null
                            ? { barIndex: nextWaveState.fib50StartBar }
                            : null,
                        fib50RefLabel: nextWaveState.fib50RefLabel,
                        macroExtRatio: nextWaveState.lastMacroExtRatio,
                        macroExtZone: nextWaveState.lastMacroExtZone,
                        confirmedWaveEvent: waveNodesOnBar.length > 0
                            ? waveNodesOnBar[waveNodesOnBar.length - 1].label
                            : '',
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
            let phBar = resetActive ? barIndex : prevState.phaseHighChartBar;
            let plBar = resetActive ? barIndex : prevState.phaseLowChartBar;
            let phTime = resetActive ? candle.time : prevState.phaseHighTime;
            let plTime = resetActive ? candle.time : prevState.phaseLowTime;
            let nextEventSeq = prevState.eventSeq;
            let waveState = (resetActive || prevState.resetPending)
                ? createInitialWaveLabelerState()
                : prevState.waveState;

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

                if (st.phaseHighIdx === subIdx) {
                    phBar = barIndex;
                    phTime = candle.time;
                }
                if (st.phaseLowIdx === subIdx) {
                    plBar = barIndex;
                    plTime = candle.time;
                }

                if (stepResult.confirmedPivot) {
                    const rawPiv = stepResult.confirmedPivot;
                    const mappedBarIdx = rawPiv.barIndex === subIdx
                        ? barIndex
                        : (rawPiv.type === 'high' ? phBar : plBar);
                    const mappedTime = rawPiv.barIndex === subIdx
                        ? candle.time
                        : (rawPiv.type === 'high' ? phTime : plTime);
                    const mappedPivot: StrictZigZagPivot = {
                        ...rawPiv,
                        barIndex: mappedBarIdx,
                        time: mappedTime,
                        confirmedBarIndex: barIndex
                    };
                    pPivot = rawPiv;
                    confirmedPivotsOnBar.push(mappedPivot);

                    const waveRes = stepStrictCBCWaveLabeler(waveState, mappedPivot, config.sweepLabelMode);
                    waveState = waveRes.nextState;
                    waveNodesOnBar.push(waveRes.node);
                    if (waveRes.macroRef) macroRefAnnotationsOnBar.push(waveRes.macroRef);

                    nextEventSeq += 1;
                    events.push(this.buildWaveEvent(waveRes.node, waveState, barIndex, candle.time, config, nextEventSeq));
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
                    prevTimestamp: candle.time,
                    formingBucket: null,
                    eventSeq: nextEventSeq,
                    waveState
                },
                telemetry: {
                    barIndex,
                    timestamp: candle.time,
                    waveMode: waveState.mode,
                    waveLabel: waveState.lastWaveLabel,
                    inRange: waveState.inRange,
                    rangeTop: waveState.rangeTop,
                    rangeBot: waveState.rangeBot,
                    prevLegFib50: waveState.prevLegFib50,
                    fib50StartSnapshot: waveState.fib50StartBar !== null
                        ? { barIndex: waveState.fib50StartBar }
                        : null,
                    fib50RefLabel: waveState.fib50RefLabel,
                    macroExtRatio: waveState.lastMacroExtRatio,
                    macroExtZone: waveState.lastMacroExtZone,
                    confirmedWaveEvent: waveNodesOnBar.length > 0
                        ? waveNodesOnBar[waveNodesOnBar.length - 1].label
                        : '',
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
                    prevTimestamp: candle.time,
                    formingBucket,
                    eventSeq: nextEventSeq,
                    waveState
                },
                telemetry: {
                    barIndex,
                    timestamp: candle.time,
                    waveMode: waveState.mode,
                    waveLabel: waveState.lastWaveLabel,
                    inRange: waveState.inRange,
                    rangeTop: waveState.rangeTop,
                    rangeBot: waveState.rangeBot,
                    prevLegFib50: waveState.prevLegFib50,
                    fib50StartSnapshot: waveState.fib50StartBar !== null
                        ? { barIndex: waveState.fib50StartBar }
                        : null,
                    fib50RefLabel: waveState.fib50RefLabel,
                    macroExtRatio: waveState.lastMacroExtRatio,
                    macroExtZone: waveState.lastMacroExtZone,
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

            const preFlipHighBar = cbcState.phaseHighIdx === subIdx ? completed.peakChartBar : phBar;
            const preFlipHighTime = cbcState.phaseHighIdx === subIdx ? completed.peakTime : phTime;
            const preFlipLowBar = cbcState.phaseLowIdx === subIdx ? completed.troughChartBar : plBar;
            const preFlipLowTime = cbcState.phaseLowIdx === subIdx ? completed.troughTime : plTime;

            if (cbcState.phaseHighIdx === subIdx) {
                phBar = completed.peakChartBar;
                phTime = completed.peakTime;
            }
            if (cbcState.phaseLowIdx === subIdx) {
                plBar = completed.troughChartBar;
                plTime = completed.troughTime;
            }

            if (stepRes.confirmedPivot) {
                const rawPiv = stepRes.confirmedPivot;
                const mappedBarIdx = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completed.peakChartBar : preFlipHighBar)
                    : (rawPiv.barIndex === subIdx ? completed.troughChartBar : preFlipLowBar);
                const mappedTime = rawPiv.type === 'high'
                    ? (rawPiv.barIndex === subIdx ? completed.peakTime : preFlipHighTime)
                    : (rawPiv.barIndex === subIdx ? completed.troughTime : preFlipLowTime);
                const mappedPivot: StrictZigZagPivot = {
                    ...rawPiv,
                    barIndex: mappedBarIdx,
                    time: mappedTime,
                    confirmedBarIndex: barIndex
                };
                prevPivot = rawPiv;
                confirmedPivotsOnBar.push(mappedPivot);

                const waveRes = stepStrictCBCWaveLabeler(waveState, mappedPivot, config.sweepLabelMode);
                waveState = waveRes.nextState;
                waveNodesOnBar.push(waveRes.node);
                if (waveRes.macroRef) macroRefAnnotationsOnBar.push(waveRes.macroRef);

                nextEventSeq += 1;
                events.push(this.buildWaveEvent(waveRes.node, waveState, barIndex, candle.time, config, nextEventSeq));
            }

            subIdx += 1;
        }

        const activeSnap = cbcState
            ? (cbcState.isBullish
                ? { barIndex: phBar, price: cbcState.phaseHigh, type: 'high' as const }
                : { barIndex: plBar, price: cbcState.phaseLow, type: 'low' as const })
            : null;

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
                prevTimestamp: candle.time,
                formingBucket: null,
                eventSeq: nextEventSeq,
                waveState
            },
            telemetry: {
                barIndex,
                timestamp: candle.time,
                waveMode: waveState.mode,
                waveLabel: waveState.lastWaveLabel,
                inRange: waveState.inRange,
                rangeTop: waveState.rangeTop,
                rangeBot: waveState.rangeBot,
                prevLegFib50: waveState.prevLegFib50,
                fib50StartSnapshot: waveState.fib50StartBar !== null
                    ? { barIndex: waveState.fib50StartBar }
                    : null,
                fib50RefLabel: waveState.fib50RefLabel,
                macroExtRatio: waveState.lastMacroExtRatio,
                macroExtZone: waveState.lastMacroExtZone,
                confirmedWaveEvent: waveNodesOnBar.length > 0
                    ? waveNodesOnBar[waveNodesOnBar.length - 1].label
                    : '',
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
        this.rangeTops = resize(this.rangeTops, Float64Array);
        this.rangeBots = resize(this.rangeBots, Float64Array);
        this.prevLegFib50s = resize(this.prevLegFib50s, Float64Array);
        this.macroExtRatios = resize(this.macroExtRatios, Float64Array);
        this.macroExtZoneCodes = resize(this.macroExtZoneCodes, Int8Array);
    }

    private syncChartArraysFromTelemetry(ds: DataStore): void {
        const len = ds.length;
        this.ensureTelemetryCapacity(len);

        const rows = this.getCachedTelemetry();
        this.waveModeCodes.fill(WAVE_MODE_NONE);
        this.inRangeFlags.fill(0);
        this.isSweepFlags.fill(0);
        this.rangeTops.fill(NaN);
        this.rangeBots.fill(NaN);
        this.prevLegFib50s.fill(NaN);
        this.macroExtRatios.fill(NaN);
        this.macroExtZoneCodes.fill(EXT_ZONE_NONE);
        this.waveLabelsByBar = new Array(len).fill('');

        const pivots: StrictZigZagPivot[] = [];
        const waveNodes: StrictCBCWaveNode[] = [];
        const macroRefs: StrictCBCMacroRefAnnotation[] = [];
        const ranges: StrictCBCRangeSegment[] = [];

        let openRange: { startBar: number; rangeTop: number; rangeBot: number } | null = null;
        let lastHighBar = 0;
        let lastLowBar = 0;

        for (let i = 0; i < rows.length && i < len; i++) {
            const r = rows[i];
            this.waveModeCodes[i] = encodeWaveMode(r.waveMode);
            this.inRangeFlags[i] = r.inRange ? 1 : 0;
            this.isSweepFlags[i] = r.isSweepEvent ? 1 : 0;
            this.rangeTops[i] = r.rangeTop !== null ? r.rangeTop : NaN;
            this.rangeBots[i] = r.rangeBot !== null ? r.rangeBot : NaN;
            this.prevLegFib50s[i] = r.prevLegFib50 !== null ? r.prevLegFib50 : NaN;
            this.macroExtRatios[i] = r.macroExtRatio !== null ? r.macroExtRatio : NaN;
            this.macroExtZoneCodes[i] = encodeExtZone(r.macroExtZone);
            this.waveLabelsByBar[i] = r.waveLabel;

            for (let p = 0; p < r.confirmedPivotsOnBar.length; p++) {
                const piv = r.confirmedPivotsOnBar[p];
                pivots.push(piv);
                if (piv.type === 'high') lastHighBar = piv.barIndex;
                else lastLowBar = piv.barIndex;
            }
            for (let w = 0; w < r.waveNodesOnBar.length; w++) {
                waveNodes.push(r.waveNodesOnBar[w]);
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
        this.lastSyncedLength = len;
        this.lastSyncedRev = (ds as any).revision ?? 0;
    }

    public override calculate(ds: DataStore): void {
        if (ds.length > 0) {
            this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        }
        super.calculate(ds);
        this.syncChartArraysFromTelemetry(ds);
    }

    public override update(ds: DataStore, isClosedTick: boolean): void {
        if (ds.length > 0) {
            this.runtimeBaseIntervalMs = this.detectDataStoreIntervalMs(ds);
        }
        super.update(ds, isClosedTick);
        this.syncChartArraysFromTelemetry(ds);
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
        lbl.visible = true;
        return lbl;
    }

    private getModeColor(mode: StrictCBCWaveMode): number {
        switch (mode) {
            case 'TREND_BULL': return parseColor(this.getParam<string>('bullTrendColor', '#B8860B'));
            case 'TREND_BEAR': return parseColor(this.getParam<string>('bearTrendColor', '#9C27B0'));
            case 'RANGE_BULL': return parseColor(this.getParam<string>('rangeBullColor', '#2E7D32'));
            case 'RANGE_BEAR': return parseColor(this.getParam<string>('rangeBearColor', '#607D8B'));
        }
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

        const showWaveLabels = this.getParam<boolean>('showWaveLabels', true);
        const showMacroRefLabels = this.getParam<boolean>('showMacroRefLabels', true);
        const showRangeLines = this.getParam<boolean>('showRangeLines', true);
        const showFib50 = this.getParam<boolean>('showFib50', true);
        const showConfirmDiamonds = this.getParam<boolean>('showConfirmDiamonds', true);
        const showMacroExtensions = this.getParam<boolean>('showMacroExtensions', true);
        const macroExtFormat = this.getParam<string>('macroExtFormat', 'Ratio + Zone');
        const rawRenderSweep = this.getParam<string>('sweepLabelMode', 'Continue + Prefix (U, S V, W)');
        const sweepLabelMode: StrictCBCSweepLabelMode = rawRenderSweep === 'Off'
            ? 'Off'
            : 'Continue + Prefix (U, S V, W)';
        const labelFontSize = Math.min(28, Math.max(10, Math.round(this.getParam<number>('labelFontSize', 16))));

        const bullTrend = parseColorAndAlpha(this.getParam<string>('bullTrendColor', '#B8860B'), 1.0);
        const bearTrend = parseColorAndAlpha(this.getParam<string>('bearTrendColor', '#9C27B0'), 1.0);
        const rangeBull = parseColorAndAlpha(this.getParam<string>('rangeBullColor', '#2E7D32'), 1.0);
        const rangeBear = parseColorAndAlpha(this.getParam<string>('rangeBearColor', '#607D8B'), 1.0);
        const sweepClr = parseColorAndAlpha(this.getParam<string>('sweepColor', '#FF6D00'), 1.0);

        const modeColorMap: Record<StrictCBCWaveMode, { color: number; alpha: number }> = {
            TREND_BULL: bullTrend,
            TREND_BEAR: bearTrend,
            RANGE_BULL: rangeBull,
            RANGE_BEAR: rangeBear
        };

        const screenW = layout.chartWidth;
        const minX = -60;
        const maxX = screenW + 60;

        // 1) Viewport-culled ZigZag legs grouped by destination wave mode color
        for (const mode of ['TREND_BULL', 'TREND_BEAR', 'RANGE_BULL', 'RANGE_BEAR'] as const) {
            const clr = modeColorMap[mode];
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
                g.stroke({ color: clr.color, width: 2, alpha: clr.alpha });
            }
        }

        // Active unconfirmed developing leg
        if (this.activePivot && pivots.length > 0) {
            const lastPivot = pivots[pivots.length - 1];
            const lastNode = waveNodes[waveNodes.length - 1];
            const x1 = r.getCandleCenterX(lastPivot.barIndex);
            const x2 = r.getCandleCenterX(this.activePivot.barIndex);
            if (!(Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX)) {
                const activeClr = lastNode ? modeColorMap[lastNode.mode] : bullTrend;
                g.beginPath();
                g.moveTo(x1, r.priceToY(lastPivot.price)).lineTo(x2, r.priceToY(this.activePivot.price));
                g.stroke({ color: activeClr.color, width: 1.5, alpha: 0.55 });
            }
        }

        // 2) Dashed rangeTop / rangeBot boundary lines
        if (showRangeLines && this.cachedRanges.length > 0) {
            g.beginPath();
            let hasHist = false;
            for (let i = 0; i < this.cachedRanges.length; i++) {
                const seg = this.cachedRanges[i];
                if (seg.active) continue;
                const x1 = Math.max(minX, r.getCandleCenterX(seg.startBar));
                const x2 = Math.min(maxX, r.getCandleCenterX(seg.endBar));
                if (x2 <= x1) continue;
                hasHist = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeTop), 6, 4) || hasHist;
                hasHist = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeBot), 6, 4) || hasHist;
            }
            if (hasHist) {
                g.stroke({ color: 0x78909c, width: 1, alpha: 0.55 });
            }

            g.beginPath();
            let hasActive = false;
            for (let i = 0; i < this.cachedRanges.length; i++) {
                const seg = this.cachedRanges[i];
                if (!seg.active) continue;
                const x1 = Math.max(minX, r.getCandleCenterX(seg.startBar));
                const x2 = Math.min(maxX, r.getCandleCenterX(seg.endBar) + 20);
                if (x2 <= x1) continue;
                hasActive = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeTop), 6, 4) || hasActive;
                hasActive = drawDashedHorizontalLine(g, x1, x2, r.priceToY(seg.rangeBot), 6, 4) || hasActive;
            }
            if (hasActive) {
                g.stroke({ color: 0x546e7a, width: 1.5, alpha: 0.9 });
            }
        }

        // 3) Active locked 50% midpoint line (locks on -C to -A,-B; holds through -D; moves on -E to -C,-D)
        let fibLabelAnchor: { x: number; y: number; price: number; text: string } | null = null;
        if (showFib50 && this.activeFib50) {
            const fib50 = this.activeFib50.price;
            const lastBarIdx = Math.max(this.activeFib50.startBar, r.dataStore.length - 1);
            const x1 = Math.max(minX, r.getCandleCenterX(this.activeFib50.startBar));
            const x2 = Math.min(maxX, r.getCandleCenterX(lastBarIdx) + 24);
            const y50 = r.priceToY(fib50);
            if (x2 > x1) {
                g.beginPath();
                if (drawDashedHorizontalLine(g, x1, x2, y50, 4, 3)) {
                    g.stroke({ color: 0xff9800, width: 1.5, alpha: 0.9 });
                }
                fibLabelAnchor = { x: x2, y: y50, price: fib50, text: this.activeFib50.label };
            }
        }

        // 4) Confirmation diamonds (blue above high confirm bar, cyan/black below low confirm bar)
        if (showConfirmDiamonds) {
            const dsLen = r.dataStore.length;
            g.beginPath();
            let hasHigh = false;
            for (let i = 0; i < pivots.length; i++) {
                const p = pivots[i];
                if (p.type !== 'high' || p.confirmedBarIndex < 0 || p.confirmedBarIndex >= dsLen) continue;
                const cx = r.getCandleCenterX(p.confirmedBarIndex);
                if (cx < minX || cx > maxX) continue;
                const cy = r.priceToY(r.dataStore.data[p.confirmedBarIndex * 6 + 2]) - 10;
                g.moveTo(cx, cy - 4.5).lineTo(cx + 4.5, cy).lineTo(cx, cy + 4.5).lineTo(cx - 4.5, cy).closePath();
                hasHigh = true;
            }
            if (hasHigh) {
                g.fill({ color: DEFAULT_HIGH_DIAMOND_COLOR, alpha: 0.95 });
            }

            g.beginPath();
            let hasLow = false;
            for (let i = 0; i < pivots.length; i++) {
                const p = pivots[i];
                if (p.type !== 'low' || p.confirmedBarIndex < 0 || p.confirmedBarIndex >= dsLen) continue;
                const cx = r.getCandleCenterX(p.confirmedBarIndex);
                if (cx < minX || cx > maxX) continue;
                const cy = r.priceToY(r.dataStore.data[p.confirmedBarIndex * 6 + 3]) + 10;
                g.moveTo(cx, cy - 4.5).lineTo(cx + 4.5, cy).lineTo(cx, cy + 4.5).lineTo(cx - 4.5, cy).closePath();
                hasLow = true;
            }
            if (hasLow) {
                g.fill({ color: DEFAULT_LOW_DIAMOND_COLOR, alpha: 0.95 });
                g.stroke({ color: 0x000000, width: 1, alpha: 0.85 });
            }
        }

        // 5) Pooled BitmapText labels under labelContainer
        const wantsLabels = showWaveLabels || showMacroRefLabels || sweepLabelMode !== 'Off' || fibLabelAnchor !== null;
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

        const replacedBySweepId = new Map<number, StrictCBCMacroRefAnnotation>();
        if (sweepLabelMode !== 'Off') {
            for (let i = 0; i < this.cachedMacroRefAnnotations.length; i++) {
                const ref = this.cachedMacroRefAnnotations[i];
                if (ref.isSweep) replacedBySweepId.set(ref.id, ref);
            }
        }

        if (showWaveLabels) {
            for (let i = 0; i < waveNodes.length; i++) {
                const n = waveNodes[i];
                const px = r.getCandleCenterX(n.barIndex);
                if (px < minX || px > maxX) continue;
                const py = r.priceToY(n.price);
                const isHigh = n.type === 'high';
                const sweepRep = replacedBySweepId.get(n.id);
                const lbl = this.allocLabel(lblIdx++, labelFontSize, 0.5, isHigh ? 1 : 0);
                if (sweepRep) {
                    lbl.text = sweepRep.label;
                } else if (showMacroExtensions && (n.mode === 'TREND_BULL' || n.mode === 'TREND_BEAR')) {
                    const extSuffix = formatMacroExtSuffix(n.extRatio, n.extZone, macroExtFormat);
                    lbl.text = extSuffix ? `${n.label} ${extSuffix}` : n.label;
                } else {
                    lbl.text = n.label;
                }
                lbl.tint = sweepRep ? sweepClr.color : modeColorMap[n.mode].color;
                lbl.x = px;
                lbl.y = isHigh ? py - 8 : py + 8;
            }
        }

        if (this.cachedMacroRefAnnotations.length > 0 && (showMacroRefLabels || sweepLabelMode !== 'Off')) {
            const macroFontSize = Math.min(28, labelFontSize + 2);
            const baseYOffset = labelFontSize + 12;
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
                const yOffset = baseYOffset + stackCount * (macroFontSize + 4);
                const lbl = this.allocLabel(lblIdx++, macroFontSize, 0.5, isHigh ? 1 : 0);
                lbl.text = ref.label;
                lbl.tint = isSweep ? sweepClr.color : modeColorMap[ref.mode].color;
                lbl.x = px;
                lbl.y = isHigh ? py - yOffset : py + yOffset;
            }
        }

        if (fibLabelAnchor) {
            const lbl = this.allocLabel(lblIdx++, Math.max(10, Math.min(14, labelFontSize - 3)), 0, 0.5);
            const p = fibLabelAnchor.price;
            lbl.text = `${fibLabelAnchor.text} (${p >= 10 ? p.toFixed(2) : p.toPrecision(5)})`;
            lbl.tint = 0xff9800;
            lbl.x = fibLabelAnchor.x + 4;
            lbl.y = fibLabelAnchor.y;
        }

        for (let i = lblIdx; i < this.labelPool.length; i++) {
            this.labelPool[i].visible = false;
        }
    }

    public override getValueAt(idx: number, ds: DataStore, _isDark: boolean, defaultTextClr: number) {
        if (idx < 0 || idx >= ds.length || idx >= this.waveLabelsByBar.length) {
            return { label: this.name, valueStr: '—', valueColor: defaultTextClr };
        }

        const fmt = (p: number) => {
            if (!Number.isFinite(p) || p === 0) return '—';
            return p >= 10 ? p.toFixed(2) : p.toPrecision(5);
        };

        const mode = decodeWaveMode(this.waveModeCodes[idx]);
        const waveLabel = this.waveLabelsByBar[idx] || '—';
        const inRange = this.inRangeFlags[idx] === 1;
        const isSweep = this.isSweepFlags[idx] === 1;
        const rTop = this.rangeTops[idx];
        const rBot = this.rangeBots[idx];
        const fib50 = this.prevLegFib50s[idx];
        const extRatio = this.macroExtRatios[idx];
        const extZone = decodeExtZone(this.macroExtZoneCodes[idx]);

        const modeText = mode ?? 'INIT';
        const parts: string[] = [`${waveLabel} (${modeText})`];
        if (isSweep) {
            parts.push('SWEEP');
        }
        if (inRange && Number.isFinite(rBot) && Number.isFinite(rTop)) {
            parts.push(`[${fmt(rBot)} ↔ ${fmt(rTop)}]`);
        }
        if (Number.isFinite(fib50)) {
            parts.push(`50%: ${fmt(fib50)}`);
        }
        if (Number.isFinite(extRatio) && extRatio > 0 && extZone !== 'NONE') {
            parts.push(`Ext: ${extRatio.toFixed(2)} ${extZone}`);
        }

        return {
            label: this.name,
            valueStr: parts.join(' | '),
            valueColor: isSweep
                ? parseColor(this.getParam<string>('sweepColor', '#FF6D00'))
                : (mode ? this.getModeColor(mode) : defaultTextClr)
        };
    }

    public override reset(): void {
        this.cachedPivots = [];
        this.cachedLegs = [];
        this.cachedWaveNodes = [];
        this.cachedMacroRefAnnotations = [];
        this.cachedRanges = [];
        this.activePivot = null;
        this.activeFib50 = null;
        this.lastSyncedLength = -1;
        this.lastSyncedRev = -1;
        this.waveModeCodes.fill(WAVE_MODE_NONE);
        this.inRangeFlags.fill(0);
        this.isSweepFlags.fill(0);
        this.rangeTops.fill(NaN);
        this.rangeBots.fill(NaN);
        this.prevLegFib50s.fill(NaN);
        this.macroExtRatios.fill(NaN);
        this.macroExtZoneCodes.fill(EXT_ZONE_NONE);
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
        this.activePivot = null;
        this.activeFib50 = null;
        this.waveModeCodes = new Int8Array(0);
        this.inRangeFlags = new Int8Array(0);
        this.isSweepFlags = new Int8Array(0);
        this.rangeTops = new Float64Array(0);
        this.rangeBots = new Float64Array(0);
        this.prevLegFib50s = new Float64Array(0);
        this.macroExtRatios = new Float64Array(0);
        this.macroExtZoneCodes = new Int8Array(0);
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
