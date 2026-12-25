import type { V5PHLLifecycleEvent } from '../mlr1/teachers/ProtectedHighsLowsTeacher';
import {
    splitLarge5mCandleInto3Synth as coreSplitLarge5mCandleInto3Synth,
    type StrictCbcSubCandle
} from '../mlr1/teachers/StrictCBCCore';
export {
    cloneStrictCbcPhlState,
    createInitialStrictCbcPhlState,
    splitLarge5mCandleInto3Synth,
    stepStrictCbcSingleSubBar,
    type ChronosLargeCandleSplitMode,
    type StrictCbcFormingBucket,
    type StrictCbcPhlEngineState,
    type StrictCbcPhlLegActive,
    type StrictCbcSubCandle
} from '../mlr1/teachers/StrictCBCCore';

export type ChronosV52LargeCandleSplitMode =
    | 'Off'
    | '0.25% (Synth3)'
    | '0.40% (Synth3)'
    | '0.60% (Synth3)'
    | '1.00% (Synth3)';

export const CHRONOS_V52_LARGE_CANDLE_SPLIT_OPTIONS: readonly ChronosV52LargeCandleSplitMode[] = [
    'Off',
    '0.25% (Synth3)',
    '0.40% (Synth3)',
    '0.60% (Synth3)',
    '1.00% (Synth3)'
];

export type ChronosPbMode = 'PENDING' | 'DEEP' | 'SHALLOW';
export type ChronosZoneStatus = 'ACTIVE' | 'BROKEN' | 'SUPERSEDED' | 'GAP_RESET';
export type ChronosSessionTag = 'ASIA' | 'LONDON' | 'LDN_NY_OVLP' | 'NY_PM' | 'ROLLOVER';
export type ChronosAntiPatternFlag =
    | 'LOW_ADX_CHOP'
    | 'RANGE_BOUNDARY_CHASE'
    | 'BB_ATR_COMPRESSION'
    | 'EQUAL_EXTREME_CONSOL'
    | 'SHALLOW_WEAK_TOUCH';

export interface ChronosPullbackZone {
    readonly dir: 1 | -1;
    readonly mode: ChronosPbMode;
    readonly anchorPrice: number;       // A_curr (protected high/low)
    readonly anchorBar: number;
    readonly extremePrice: number;      // C_curr (locked once retested)
    readonly top: number;
    readonly bot: number;
    readonly mid618: number | null;     // 0.618 line when mode === 'DEEP'
    readonly ext27: number;             // Prior leg -0.27 target
    readonly ext618: number;            // Prior leg -0.618 target
    readonly startBar: number;          // Confirmation bar of the BOS
    readonly endBar: number;
    readonly status: ChronosZoneStatus;
    readonly retestBars: readonly number[];
}

export interface PullbackActiveState {
    dir: 1 | -1;
    mode: ChronosPbMode;
    anchorPrice: number;
    anchorBar: number;
    extremePrice: number;
    ext27: number;
    ext618: number;
    reached27: boolean;
    overshot618: boolean;
    top: number;
    bot: number;
    mid618: number | null;
    startBar: number;
    retested: boolean;
    retestBars: number[];
}

export interface PullbackTrackerState {
    priorBullProt: { price: number; barIndex: number } | null;
    priorBearProt: { price: number; barIndex: number } | null;
    active: PullbackActiveState | null;
}

export interface ChronosSwingState {
    dir: 1 | -1 | 0;
    count: number;
}

export interface ChronosRiskSnapshot {
    readonly dir: 1 | -1;
    readonly entryPrice: number;
    readonly slPrice: number;
    readonly tpPrice: number;
    readonly stopDist: number;
    readonly atr14: number;
    readonly accountBalance: number;
    readonly riskPct: number;
    readonly effectiveRiskPct: number;
    readonly riskAmount: number;
    readonly positionSize: number;
    readonly sizeDown50Pct: boolean;
    readonly antiPatternFlags: readonly ChronosAntiPatternFlag[];
    readonly sessionTag: ChronosSessionTag;
    readonly swingCount: number;
    readonly isExhaustion: boolean;
}

export interface ChronosPhlZoneRecord {
    readonly zoneId: string;
    readonly direction: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly startBar: number;
    readonly endBar: number;
    readonly status: ChronosZoneStatus;
    readonly retestBars: readonly number[];
}

export interface ChronosDtfxZoneRecord {
    readonly zoneId: string;
    readonly phlLegId: string | null;
    readonly direction: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly fib05: number;
    readonly isChoch: boolean;
    readonly startBar: number;
    readonly endBar: number;
    readonly status: 'ACTIVE' | 'BROKEN' | 'MITIGATED' | 'LEG_ENDED' | 'GAP_RESET';
    readonly retestBars: readonly number[];
}

export type ChronosFlipBlockedReason =
    | 'EXHAUSTION_S5_PLUS'
    | 'WAIT_FOR_BOS'
    | 'WAIT_FOR_S1_MSS'
    | 'WEEKEND'
    | null;

export interface ChronosProtectedTrailSegment {
    readonly legId: string;
    readonly dir: 1 | -1;
    readonly price: number;
    readonly startBar: number;
    readonly endBar: number;
    readonly status: ChronosZoneStatus;
}

export interface ChronosFlipEvent {
    readonly flipId: string;
    readonly barIndex: number;
    readonly timestamp: number;
    readonly dir: 1 | -1;
    readonly isFirstFlipForZone: boolean;
    readonly flipIndexInZone: number;
    readonly phlZoneId: string;
    readonly dtfxZoneId: string;
    readonly entryPrice: number;
    readonly zoneTop: number;
    readonly zoneBot: number;
    readonly swingCount: number;
    readonly isExhaustion: boolean;
    readonly blockedReason: ChronosFlipBlockedReason;
    readonly sessionTag: ChronosSessionTag;
    readonly antiPatternFlags: readonly ChronosAntiPatternFlag[];
    readonly hasAntiPatternWarning: boolean;
    readonly risk: ChronosRiskSnapshot;
}

export type ChronosTradeStatus = 'ACTIVE' | 'TP_HIT' | 'BE_HIT' | 'SL_HIT' | 'GAP_RESET';

export interface ChronosPendingTradeSignal {
    readonly flipId: string;
    readonly phlZoneId: string;
    readonly dir: 1 | -1;
    readonly signalBarIndex: number;
    readonly signalTimestamp: number;
    readonly signalPrice: number;
    readonly isFirstFlipForZone: boolean;
    readonly swingCount: number;
    readonly isExhaustion: boolean;
    readonly sessionTag: ChronosSessionTag;
    readonly pbMode?: ChronosPbMode | 'NONE';
    readonly antiPatternFlags: readonly ChronosAntiPatternFlag[];
    readonly atrAtSignal: number;
    readonly slAtrMult: number;
    readonly tpRMult: number;
    readonly beTriggerR?: number;
    readonly partialTpTriggerR?: number;
    readonly partialTpFraction?: number;
    readonly feeCostR?: number;
    readonly accountBalance: number;
    readonly riskPct: number;
}

export interface ChronosTradeBase {
    readonly tradeId: string;
    readonly flipId: string;
    readonly phlZoneId: string;
    readonly dir: 1 | -1;
    readonly isFirstFlipForZone: boolean;
    readonly signalBarIndex: number;
    readonly entryBar: number;
    readonly entryTimestamp: number;
    readonly entryPrice: number;
    readonly slPrice: number;
    readonly tpPrice: number;
    readonly stopDist: number;
    readonly atrAtSignal: number;
    readonly tpRMult: number;
    readonly beArmed: boolean;
    readonly bePrice: number;
    readonly partialTaken: boolean;
    readonly partialNetR: number;
    readonly remainingWeight: number;
    readonly isPendingEntry: boolean;
    readonly swingCount: number;
    readonly pbMode: ChronosPbMode | 'NONE';
    readonly sessionTag: ChronosSessionTag;
    readonly antiPatternFlags: readonly ChronosAntiPatternFlag[];
    readonly risk: ChronosRiskSnapshot;
    /** Maximum Favorable Excursion in R-multiples (>= 0). */
    readonly mfeR: number;
    /** Maximum Adverse Excursion magnitude in R-multiples (>= 0). */
    readonly maeR: number;
    readonly durationBars: number;
}

export interface ChronosActiveTrade extends ChronosTradeBase {
    readonly status: 'ACTIVE';
    readonly exitPrice: null;
    readonly exitBarIndex: null;
    readonly exitTimestamp: null;
    readonly realizedR: null;
    readonly liveR: number;
}

export interface ChronosHistoryTrade extends ChronosTradeBase {
    readonly status: 'TP_HIT' | 'BE_HIT' | 'SL_HIT' | 'GAP_RESET';
    readonly exitPrice: number;
    readonly exitBarIndex: number;
    readonly exitTimestamp: number;
    readonly realizedR: number;
}

export interface ChronosTradeSummary {
    readonly totalTrades: number;
    readonly wins: number;
    readonly breakevens: number;
    readonly losses: number;
    readonly winRate: number;
    readonly profitFactor: number;
    readonly totalNetR: number;
    readonly activeCount: number;
    /** Peak-to-trough closed-trade drawdown magnitude in R-multiples (>= 0). */
    readonly maxDrawdownR: number;
}

export function createInitialPbTracker(): PullbackTrackerState {
    return { priorBullProt: null, priorBearProt: null, active: null };
}

export function clonePbTracker(st: PullbackTrackerState): PullbackTrackerState {
    return {
        priorBullProt: st.priorBullProt ? { ...st.priorBullProt } : null,
        priorBearProt: st.priorBearProt ? { ...st.priorBearProt } : null,
        active: st.active ? { ...st.active, retestBars: [...st.active.retestBars] } : null
    };
}

export function computePullbackBounds(
    dir: 1 | -1,
    mode: ChronosPbMode,
    anchorPrice: number,
    extremePrice: number
): { top: number; bot: number; mid618: number | null } {
    const range = Math.abs(extremePrice - anchorPrice);
    const fib = (r: number) => (dir === 1 ? extremePrice - r * range : extremePrice + r * range);

    if (mode === 'SHALLOW') {
        const p382 = fib(0.382);
        const p500 = fib(0.5);
        return { top: Math.max(p382, p500), bot: Math.min(p382, p500), mid618: null };
    }
    const p500 = fib(0.5);
    const p618 = fib(0.618);
    const p786 = fib(0.786);
    return { top: Math.max(p500, p786), bot: Math.min(p500, p786), mid618: p618 };
}

export function finalizeActivePbZone(
    st: PullbackTrackerState,
    endBar: number,
    status: ChronosZoneStatus,
    out: ChronosPullbackZone[]
): void {
    const a = st.active;
    if (!a) return;
    if (a.mode !== 'PENDING') {
        out.push({
            dir: a.dir,
            mode: a.mode,
            anchorPrice: a.anchorPrice,
            anchorBar: a.anchorBar,
            extremePrice: a.extremePrice,
            top: a.top,
            bot: a.bot,
            mid618: a.mid618,
            ext27: a.ext27,
            ext618: a.ext618,
            startBar: a.startBar,
            endBar: Math.max(a.startBar, endBar),
            status,
            retestBars: [...a.retestBars]
        });
    }
    st.active = null;
}

export function stepPullbackBar(params: {
    st: PullbackTrackerState;
    barIdx: number;
    high: number;
    low: number;
    close: number;
    ohlcvData?: Float64Array;
    barLookup?: (barIdx: number) => { readonly high: number; readonly low: number; readonly close: number } | undefined;
    createdEvents: readonly V5PHLLifecycleEvent[];
    overshootTrigger: string;
    out: ChronosPullbackZone[];
}): void {
    const { st, barIdx, high, low, close, ohlcvData, barLookup, createdEvents, overshootTrigger, out } = params;
    const useClose = overshootTrigger === 'Close Only';

    // 1. Update active pullback leg before any new structure break on this bar
    if (st.active && createdEvents.length === 0) {
        const a = st.active;

        // Structural invalidation: close past anchorPrice
        const broken = a.dir === 1 ? close < a.anchorPrice : close > a.anchorPrice;
        if (broken) {
            finalizeActivePbZone(st, barIdx, 'BROKEN', out);
        } else {
            // Update running extreme only while not yet retested
            if (!a.retested) {
                const newExt = a.dir === 1 ? Math.max(a.extremePrice, high) : Math.min(a.extremePrice, low);
                if (newExt !== a.extremePrice) {
                    a.extremePrice = newExt;
                }
            }

            // Evaluate -0.27 reached & -0.618 overshot
            const hit27 = a.dir === 1 ? high >= a.ext27 : low <= a.ext27;
            const over618 = a.dir === 1
                ? (useClose ? close > a.ext618 : high > a.ext618)
                : (useClose ? close < a.ext618 : low < a.ext618);

            if (hit27) a.reached27 = true;
            if (over618 && !a.retested) a.overshot618 = true;

            const nextMode: ChronosPbMode = a.overshot618 ? 'SHALLOW' : (a.reached27 ? 'DEEP' : 'PENDING');
            if (!a.retested || nextMode !== a.mode) {
                a.mode = nextMode;
                const b = computePullbackBounds(a.dir, a.mode, a.anchorPrice, a.extremePrice);
                a.top = b.top;
                a.bot = b.bot;
                a.mid618 = b.mid618;
            }

            // Detect entry/retest into the pullback pocket (only once classified DEEP or SHALLOW)
            if (a.mode !== 'PENDING' && a.top > a.bot) {
                const touched = high >= a.bot && low <= a.top;
                if (touched && (a.retestBars.length === 0 || a.retestBars[a.retestBars.length - 1] < barIdx)) {
                    a.retested = true;
                    a.retestBars.push(barIdx);
                }
            }
        }
    }

    // 2. Process BOS / MSS CREATED events on this bar
    for (const ev of createdEvents) {
        if (ev.eventType !== 'CREATED') continue;
        const dir: 1 | -1 = ev.zoneDirection === 'bull' ? 1 : -1;
        const breakType = ev.breakType;
        const brokenPrice = ev.previousLevelPrice;
        const protPrice = ev.protectedLevelPrice;
        const protBar = Number.isSafeInteger(ev.protectedLevelBaseBarIndex)
            ? ev.protectedLevelBaseBarIndex
            : barIdx;

        const prevAnchorBroken = st.active !== null && (
            st.active.dir === 1 ? close < st.active.anchorPrice : close > st.active.anchorPrice
        );
        finalizeActivePbZone(st, barIdx, prevAnchorBroken ? 'BROKEN' : 'SUPERSEDED', out);

        if (!Number.isFinite(protPrice) || protPrice <= 0) {
            if (dir === 1) st.priorBullProt = null;
            else st.priorBearProt = null;
            continue;
        }

        // Flip trend memory on MSS
        if (breakType === 'MSS') {
            if (dir === 1) {
                st.priorBearProt = null;
                st.priorBullProt = { price: protPrice, barIndex: protBar };
            } else {
                st.priorBullProt = null;
                st.priorBearProt = { price: protPrice, barIndex: protBar };
            }
            continue;
        }

        // BOS: evaluate against previous same-direction leg [priorProt.price, brokenPrice]
        const prevProt = dir === 1 ? st.priorBullProt : st.priorBearProt;
        if (prevProt && ((dir === 1 && brokenPrice > prevProt.price) || (dir === -1 && prevProt.price > brokenPrice))) {
            const prevRange = Math.abs(brokenPrice - prevProt.price);
            const ext27 = dir === 1 ? brokenPrice + 0.27 * prevRange : brokenPrice - 0.27 * prevRange;
            const ext618 = dir === 1 ? brokenPrice + 0.618 * prevRange : brokenPrice - 0.618 * prevRange;

            // Scan causal bars [Math.min(protBar, barIdx) .. barIdx]
            let extremePrice = dir === 1 ? high : low;
            let reached27 = false;
            let overshot618 = false;
            const scanStart = Math.max(0, Math.min(protBar, barIdx));
            const maxBar = barLookup
                ? barIdx
                : Math.min(barIdx, ohlcvData ? Math.floor(ohlcvData.length / 6) - 1 : -1);
            for (let k = scanStart; k <= maxBar; k++) {
                let kh: number;
                let kl: number;
                let kc: number;
                if (barLookup) {
                    const row = barLookup(k);
                    if (!row) continue;
                    kh = row.high;
                    kl = row.low;
                    kc = row.close;
                } else if (ohlcvData) {
                    kh = ohlcvData[k * 6 + 2];
                    kl = ohlcvData[k * 6 + 3];
                    kc = ohlcvData[k * 6 + 4];
                } else {
                    continue;
                }
                if (dir === 1) {
                    if (kh > extremePrice) extremePrice = kh;
                    if (kh >= ext27) reached27 = true;
                    if (useClose ? kc > ext618 : kh > ext618) overshot618 = true;
                } else {
                    if (kl < extremePrice) extremePrice = kl;
                    if (kl <= ext27) reached27 = true;
                    if (useClose ? kc < ext618 : kl < ext618) overshot618 = true;
                }
            }

            const mode: ChronosPbMode = overshot618 ? 'SHALLOW' : (reached27 ? 'DEEP' : 'PENDING');
            const bounds = computePullbackBounds(dir, mode, protPrice, extremePrice);

            st.active = {
                dir,
                mode,
                anchorPrice: protPrice,
                anchorBar: protBar,
                extremePrice,
                ext27,
                ext618,
                reached27,
                overshot618,
                top: bounds.top,
                bot: bounds.bot,
                mid618: bounds.mid618,
                startBar: barIdx,
                retested: false,
                retestBars: []
            };
        }

        // Advance same-direction prior anchor for the next BOS
        if (dir === 1) st.priorBullProt = { price: protPrice, barIndex: protBar };
        else st.priorBearProt = { price: protPrice, barIndex: protBar };
    }
}

export function getUtcSessionTag(timestampMs: number): ChronosSessionTag {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'ROLLOVER';
    const hour = new Date(timestampMs).getUTCHours();
    if (hour >= 0 && hour < 8) return 'ASIA';
    if (hour >= 8 && hour < 13) return 'LONDON';
    if (hour >= 13 && hour < 17) return 'LDN_NY_OVLP';
    if (hour >= 17 && hour < 21) return 'NY_PM';
    return 'ROLLOVER';
}

export function createInitialSwingState(): ChronosSwingState {
    return { dir: 0, count: 0 };
}

export function cloneSwingState(st: ChronosSwingState): ChronosSwingState {
    return { dir: st.dir, count: st.count };
}

export function stepSwingState(
    st: ChronosSwingState,
    dir: 1 | -1,
    breakType: 'BOS' | 'MSS'
): { nextCount: number; isExhaustion: boolean } {
    if (breakType === 'MSS' || st.dir !== dir || st.count <= 0) {
        st.dir = dir;
        st.count = 1;
    } else {
        st.count = Math.min(6, st.count + 1);
    }
    return {
        nextCount: st.count,
        isExhaustion: st.count >= 5
    };
}

export function formatSwingTag(count: number): string {
    if (count <= 0) return '';
    const clamped = Math.min(6, count);
    return count >= 5 ? `S${clamped}!` : `S${clamped}`;
}

export function evaluateCausalAntiPatterns(params: {
    readonly dir: 1 | -1;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly atr14: number | null;
    readonly atrValid: boolean;
    readonly adx14: number;
    readonly isAdxValid: boolean;
    readonly rangePos: number;
    readonly rangeValid: boolean;
    readonly bbWidth: number;
    readonly bbValid: boolean;
    readonly phlTop: number | null;
    readonly phlBot: number | null;
    readonly recentHighs: readonly number[];
    readonly recentLows: readonly number[];
    readonly pbMode: ChronosPbMode | null;
}): readonly ChronosAntiPatternFlag[] {
    const flags: ChronosAntiPatternFlag[] = [];
    const {
        dir, high, low, close, atr14, atrValid,
        adx14, isAdxValid, rangePos, rangeValid, bbWidth, bbValid,
        phlTop, phlBot, recentHighs, recentLows, pbMode
    } = params;

    const isWeakAdx = isAdxValid && adx14 < 20;
    if (isWeakAdx) {
        flags.push('LOW_ADX_CHOP');
    }

    if (rangeValid && ((dir === 1 && rangePos >= 0.85) || (dir === -1 && rangePos <= 0.15))) {
        flags.push('RANGE_BOUNDARY_CHASE');
    }

    let isCompressed = false;
    if (bbValid && atrValid && atr14 !== null && atr14 > 0 && close > 0) {
        const atrPct = atr14 / close;
        const bbToAtr = atrPct > 0 ? bbWidth / atrPct : 999;
        if (bbWidth < 0.005 || bbToAtr < 2.2) {
            isCompressed = true;
            flags.push('BB_ATR_COMPRESSION');
        }
    }

    if (atrValid && atr14 !== null && atr14 > 0) {
        const tol = atr14 * 0.15;
        const arr = dir === 1 ? recentHighs : recentLows;
        if (arr.length >= 6) {
            const target = dir === 1 ? Math.max(...arr) : Math.min(...arr);
            let nearCount = 0;
            for (let i = 0; i < arr.length; i++) {
                if (Math.abs(arr[i] - target) <= tol) nearCount++;
            }
            const curNearExtreme = dir === 1 ? (target - high) <= tol : (low - target) <= tol;
            if (nearCount >= 3 && curNearExtreme && (isWeakAdx || isCompressed)) {
                flags.push('EQUAL_EXTREME_CONSOL');
            }
        }
    }

    // Skip <= 30% shallow zone touch when trend/volatility regime is weak
    if (phlTop !== null && phlBot !== null && phlTop > phlBot && (isWeakAdx || isCompressed || pbMode === 'SHALLOW')) {
        const span = phlTop - phlBot;
        const touchDepth = dir === 1 ? (phlTop - low) / span : (high - phlBot) / span;
        if (touchDepth >= 0 && touchDepth <= 0.30 && (isWeakAdx || isCompressed)) {
            flags.push('SHALLOW_WEAK_TOUCH');
        }
    }

    return flags;
}

export function computeChronosRiskSizing(params: {
    readonly dir: 1 | -1;
    readonly entryPrice: number;
    readonly high: number;
    readonly low: number;
    readonly atr14: number | null;
    readonly slAtrMult: number;
    readonly tpRMult: number;
    readonly accountBalance: number;
    readonly riskPct: number;
    readonly antiPatternFlags: readonly ChronosAntiPatternFlag[];
    readonly sessionTag: ChronosSessionTag;
    readonly swingCount: number;
    readonly isExhaustion: boolean;
}): ChronosRiskSnapshot {
    const safeBalance = Number.isFinite(params.accountBalance) && params.accountBalance > 0 ? params.accountBalance : 10000;
    const safeRiskPct = Number.isFinite(params.riskPct) && params.riskPct > 0 ? params.riskPct : 1.0;
    const safeSlMult = Number.isFinite(params.slAtrMult) && params.slAtrMult > 0 ? params.slAtrMult : 1.5;
    const safeTpMult = Number.isFinite(params.tpRMult) && params.tpRMult > 0 ? params.tpRMult : 3.0;

    const effAtr = params.atr14 !== null && Number.isFinite(params.atr14) && params.atr14 > 0
        ? params.atr14
        : Math.max(1e-6, params.high - params.low, params.entryPrice * 0.002);

    const stopDist = effAtr * safeSlMult;
    const slPrice = params.dir === 1
        ? Math.max(1e-8, params.entryPrice - stopDist)
        : params.entryPrice + stopDist;
    const tpPrice = params.dir === 1
        ? params.entryPrice + stopDist * safeTpMult
        : Math.max(1e-8, params.entryPrice - stopDist * safeTpMult);

    const sizeDown50Pct = params.antiPatternFlags.length > 0;
    const effectiveRiskPct = sizeDown50Pct ? safeRiskPct * 0.5 : safeRiskPct;
    const riskAmount = safeBalance * (effectiveRiskPct / 100);
    const positionSize = stopDist > 0 ? riskAmount / stopDist : 0;

    return {
        dir: params.dir,
        entryPrice: params.entryPrice,
        slPrice,
        tpPrice,
        stopDist,
        atr14: effAtr,
        accountBalance: safeBalance,
        riskPct: safeRiskPct,
        effectiveRiskPct,
        riskAmount,
        positionSize,
        sizeDown50Pct,
        antiPatternFlags: [...params.antiPatternFlags],
        sessionTag: params.sessionTag,
        swingCount: params.swingCount,
        isExhaustion: params.isExhaustion
    };
}

export function createEmptyTradeSummary(): ChronosTradeSummary {
    return {
        totalTrades: 0,
        wins: 0,
        breakevens: 0,
        losses: 0,
        winRate: 0,
        profitFactor: 0,
        totalNetR: 0,
        activeCount: 0,
        maxDrawdownR: 0
    };
}

export function computeTradeR(
    dir: 1 | -1,
    entryPrice: number,
    price: number,
    stopDist: number
): number {
    if (!Number.isFinite(stopDist) || stopDist <= 0) return 0;
    return dir === 1
        ? (price - entryPrice) / stopDist
        : (entryPrice - price) / stopDist;
}

export function openTradeFromPendingSignal(params: {
    readonly signal: ChronosPendingTradeSignal;
    readonly tradeSeq: number;
    readonly entryBar: number;
    readonly entryTimestamp: number;
    readonly entryPrice: number;
    readonly high: number;
    readonly low: number;
    readonly isPendingEntry?: boolean;
}): ChronosActiveTrade {
    const { signal, tradeSeq, entryBar, entryTimestamp, entryPrice, high, low } = params;
    const isPendingEntry = params.isPendingEntry === true;
    const safeSlMult = Number.isFinite(signal.slAtrMult) && signal.slAtrMult > 0 ? signal.slAtrMult : 1.5;
    const safeTpMult = Number.isFinite(signal.tpRMult) && signal.tpRMult > 0 ? signal.tpRMult : 3.0;
    const safeFeeCostR = signal.feeCostR !== undefined && Number.isFinite(signal.feeCostR) && signal.feeCostR >= 0
        ? signal.feeCostR
        : 0.05;
    const risk = computeChronosRiskSizing({
        dir: signal.dir,
        entryPrice,
        high,
        low,
        atr14: signal.atrAtSignal,
        slAtrMult: safeSlMult,
        tpRMult: safeTpMult,
        accountBalance: signal.accountBalance,
        riskPct: signal.riskPct,
        antiPatternFlags: signal.antiPatternFlags,
        sessionTag: signal.sessionTag,
        swingCount: signal.swingCount,
        isExhaustion: signal.isExhaustion
    });
    const bePrice = signal.dir === 1
        ? entryPrice + safeFeeCostR * risk.stopDist
        : Math.max(1e-8, entryPrice - safeFeeCostR * risk.stopDist);

    return {
        tradeId: `CHRONOS_V52_TR_${tradeSeq}_${entryBar}`,
        flipId: signal.flipId,
        phlZoneId: signal.phlZoneId,
        dir: signal.dir,
        isFirstFlipForZone: signal.isFirstFlipForZone,
        signalBarIndex: signal.signalBarIndex,
        entryBar,
        entryTimestamp,
        entryPrice,
        slPrice: risk.slPrice,
        tpPrice: risk.tpPrice,
        stopDist: risk.stopDist,
        atrAtSignal: risk.atr14,
        tpRMult: safeTpMult,
        beArmed: false,
        bePrice,
        partialTaken: false,
        partialNetR: 0,
        remainingWeight: 1.0,
        isPendingEntry,
        swingCount: signal.swingCount,
        pbMode: signal.pbMode ?? 'NONE',
        sessionTag: signal.sessionTag,
        antiPatternFlags: [...signal.antiPatternFlags],
        risk,
        status: 'ACTIVE',
        exitPrice: null,
        exitBarIndex: null,
        exitTimestamp: null,
        realizedR: null,
        liveR: 0,
        mfeR: 0,
        maeR: 0,
        durationBars: isPendingEntry ? 0 : 1
    };
}

export function stepActiveTradesBar(params: {
    readonly activeTrades: readonly ChronosActiveTrade[];
    readonly barIndex: number;
    readonly timestamp: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly beTriggerR?: number;
    readonly partialTpTriggerR?: number;
    readonly partialTpFraction?: number;
    readonly feeCostR?: number;
}): { remainingActive: ChronosActiveTrade[]; resolvedTrades: ChronosHistoryTrade[] } {
    const { activeTrades, barIndex, timestamp, open, high, low, close } = params;
    const beTriggerR = params.beTriggerR !== undefined && Number.isFinite(params.beTriggerR)
        ? Math.max(0, params.beTriggerR)
        : 1.25;
    const partialTpTriggerR = params.partialTpTriggerR !== undefined && Number.isFinite(params.partialTpTriggerR)
        ? Math.max(0, params.partialTpTriggerR)
        : 0;
    const partialTpFraction = params.partialTpFraction !== undefined && Number.isFinite(params.partialTpFraction)
        ? Math.max(0.1, Math.min(0.9, params.partialTpFraction))
        : 0.5;
    const feeCostR = params.feeCostR !== undefined && Number.isFinite(params.feeCostR) && params.feeCostR >= 0
        ? params.feeCostR
        : 0.05;

    const remainingActive: ChronosActiveTrade[] = [];
    const resolvedTrades: ChronosHistoryTrade[] = [];

    for (const tr of activeTrades) {
        if (barIndex < tr.entryBar) {
            remainingActive.push(tr);
            continue;
        }

        const durationBars = Math.max(1, barIndex - tr.entryBar + 1);
        const isBull = tr.dir === 1;

        // 1) Active protective stop: BE price once armed on a prior bar close, else original SL
        const curSl = tr.beArmed ? tr.bePrice : tr.slPrice;

        let exitStatus: 'TP_HIT' | 'BE_HIT' | 'SL_HIT' | null = null;
        let exitPrice = 0;
        let realizedR = 0;
        let gapR = 0;
        let isOpenGapExit = false;

        // 2) Open-gap check on open[i] (SL/BE checked before TP)
        if (isBull) {
            if (open <= curSl) {
                gapR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                exitPrice = open;
                realizedR = tr.partialNetR + tr.remainingWeight * (gapR - feeCostR);
                exitStatus = tr.beArmed && Math.abs(gapR - feeCostR) <= 0.15 ? 'BE_HIT' : 'SL_HIT';
                isOpenGapExit = true;
            } else if (open >= tr.tpPrice) {
                gapR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                exitPrice = open;
                realizedR = tr.partialNetR + tr.remainingWeight * (gapR - feeCostR);
                exitStatus = 'TP_HIT';
                isOpenGapExit = true;
            } else if (low <= curSl) {
                // 3) Intrabar conservative check (SL/BE BEFORE TP)
                if (tr.beArmed) {
                    exitStatus = 'BE_HIT';
                    exitPrice = tr.bePrice;
                    realizedR = tr.partialNetR;
                } else {
                    exitStatus = 'SL_HIT';
                    exitPrice = tr.slPrice;
                    realizedR = tr.partialNetR + tr.remainingWeight * (-1.0 - feeCostR);
                }
            } else if (high >= tr.tpPrice) {
                exitStatus = 'TP_HIT';
                exitPrice = tr.tpPrice;
                realizedR = tr.partialNetR + tr.remainingWeight * (tr.tpRMult - feeCostR);
            }
        } else {
            if (open >= curSl) {
                gapR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                exitPrice = open;
                realizedR = tr.partialNetR + tr.remainingWeight * (gapR - feeCostR);
                exitStatus = tr.beArmed && Math.abs(gapR - feeCostR) <= 0.15 ? 'BE_HIT' : 'SL_HIT';
                isOpenGapExit = true;
            } else if (open <= tr.tpPrice) {
                gapR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                exitPrice = open;
                realizedR = tr.partialNetR + tr.remainingWeight * (gapR - feeCostR);
                exitStatus = 'TP_HIT';
                isOpenGapExit = true;
            } else if (high >= curSl) {
                if (tr.beArmed) {
                    exitStatus = 'BE_HIT';
                    exitPrice = tr.bePrice;
                    realizedR = tr.partialNetR;
                } else {
                    exitStatus = 'SL_HIT';
                    exitPrice = tr.slPrice;
                    realizedR = tr.partialNetR + tr.remainingWeight * (-1.0 - feeCostR);
                }
            } else if (low <= tr.tpPrice) {
                exitStatus = 'TP_HIT';
                exitPrice = tr.tpPrice;
                realizedR = tr.partialNetR + tr.remainingWeight * (tr.tpRMult - feeCostR);
            }
        }

        if (exitStatus !== null) {
            let nextMfeR = tr.mfeR;
            let nextMaeR = tr.maeR;

            if (isOpenGapExit) {
                if (exitStatus === 'TP_HIT') {
                    nextMfeR = Math.max(nextMfeR, Math.max(0, gapR));
                } else {
                    nextMaeR = Math.max(nextMaeR, Math.max(0, -gapR));
                }
            } else if (exitStatus === 'SL_HIT') {
                // Conservative SL exit: do not credit post-stop favorable wick
                nextMaeR = Math.max(nextMaeR, 1.0);
            } else if (exitStatus === 'TP_HIT') {
                // Intrabar TP hit (SL/BE was NOT touched on this bar)
                const barAdvR = isBull
                    ? (tr.entryPrice - low) / tr.stopDist
                    : (high - tr.entryPrice) / tr.stopDist;
                nextMfeR = Math.max(nextMfeR, Math.max(0, tr.tpRMult));
                nextMaeR = Math.max(nextMaeR, Math.max(0, barAdvR));
            } else {
                // BE_HIT exit at bePrice
                nextMfeR = Math.max(nextMfeR, Math.max(0, feeCostR));
            }

            resolvedTrades.push({
                tradeId: tr.tradeId,
                flipId: tr.flipId,
                phlZoneId: tr.phlZoneId,
                dir: tr.dir,
                isFirstFlipForZone: tr.isFirstFlipForZone,
                signalBarIndex: tr.signalBarIndex,
                entryBar: tr.entryBar,
                entryTimestamp: tr.entryTimestamp,
                entryPrice: tr.entryPrice,
                slPrice: tr.slPrice,
                tpPrice: tr.tpPrice,
                stopDist: tr.stopDist,
                atrAtSignal: tr.atrAtSignal,
                tpRMult: tr.tpRMult,
                beArmed: tr.beArmed,
                bePrice: tr.bePrice,
                partialTaken: tr.partialTaken,
                partialNetR: tr.partialNetR,
                remainingWeight: tr.remainingWeight,
                isPendingEntry: false,
                swingCount: tr.swingCount,
                pbMode: tr.pbMode,
                sessionTag: tr.sessionTag,
                antiPatternFlags: tr.antiPatternFlags,
                risk: tr.risk,
                status: exitStatus,
                exitPrice,
                exitBarIndex: barIndex,
                exitTimestamp: timestamp,
                realizedR,
                mfeR: nextMfeR,
                maeR: nextMaeR,
                durationBars
            });
        } else {
            // 4) End-of-bar BE / Partial TP arming (effective for bar i + 1 ONLY — never retroactive on bar i)
            const favR = isBull
                ? (high - tr.entryPrice) / tr.stopDist
                : (tr.entryPrice - low) / tr.stopDist;
            const barAdvR = isBull
                ? (tr.entryPrice - low) / tr.stopDist
                : (high - tr.entryPrice) / tr.stopDist;
            const closePastBe = isBull ? close > tr.bePrice : close < tr.bePrice;

            let nextBeArmed = tr.beArmed;
            let nextPartialTaken = tr.partialTaken;
            let nextPartialNetR = tr.partialNetR;
            let nextRemainingWeight = tr.remainingWeight;

            if (partialTpTriggerR > 0 && !nextPartialTaken && favR >= partialTpTriggerR && closePastBe) {
                nextPartialTaken = true;
                nextPartialNetR = partialTpFraction * (partialTpTriggerR - feeCostR);
                nextRemainingWeight = 1.0 - partialTpFraction;
                nextBeArmed = true;
            } else if (beTriggerR > 0 && !nextBeArmed && favR >= beTriggerR && closePastBe) {
                nextBeArmed = true;
            }

            const remLiveR = computeTradeR(tr.dir, tr.entryPrice, close, tr.stopDist);
            const liveR = nextPartialNetR + nextRemainingWeight * (remLiveR - feeCostR);

            remainingActive.push({
                ...tr,
                beArmed: nextBeArmed,
                partialTaken: nextPartialTaken,
                partialNetR: nextPartialNetR,
                remainingWeight: nextRemainingWeight,
                isPendingEntry: false,
                liveR,
                mfeR: Math.max(tr.mfeR, Math.max(0, favR)),
                maeR: Math.max(tr.maeR, Math.max(0, barAdvR)),
                durationBars
            });
        }
    }

    return { remainingActive, resolvedTrades };
}

export function closeActiveTradesAsGapReset(params: {
    readonly activeTrades: readonly ChronosActiveTrade[];
    readonly exitBarIndex: number;
    readonly exitTimestamp: number;
    readonly exitPrice: number | null;
    readonly feeCostR?: number;
}): ChronosHistoryTrade[] {
    const { activeTrades, exitBarIndex, exitTimestamp, exitPrice } = params;
    const feeCostR = params.feeCostR !== undefined && Number.isFinite(params.feeCostR) && params.feeCostR >= 0
        ? params.feeCostR
        : 0.05;
    const out: ChronosHistoryTrade[] = [];
    for (const tr of activeTrades) {
        const px = exitPrice !== null && Number.isFinite(exitPrice) && exitPrice > 0
            ? exitPrice
            : tr.entryPrice;
        const rawR = computeTradeR(tr.dir, tr.entryPrice, px, tr.stopDist);
        const realizedR = tr.partialNetR + tr.remainingWeight * (rawR - feeCostR);
        const clampedBar = Math.max(tr.entryBar, exitBarIndex);
        out.push({
            tradeId: tr.tradeId,
            flipId: tr.flipId,
            phlZoneId: tr.phlZoneId,
            dir: tr.dir,
            isFirstFlipForZone: tr.isFirstFlipForZone,
            signalBarIndex: tr.signalBarIndex,
            entryBar: tr.entryBar,
            entryTimestamp: tr.entryTimestamp,
            entryPrice: tr.entryPrice,
            slPrice: tr.slPrice,
            tpPrice: tr.tpPrice,
            stopDist: tr.stopDist,
            atrAtSignal: tr.atrAtSignal,
            tpRMult: tr.tpRMult,
            beArmed: tr.beArmed,
            bePrice: tr.bePrice,
            partialTaken: tr.partialTaken,
            partialNetR: tr.partialNetR,
            remainingWeight: tr.remainingWeight,
            isPendingEntry: false,
            swingCount: tr.swingCount,
            pbMode: tr.pbMode,
            sessionTag: tr.sessionTag,
            antiPatternFlags: tr.antiPatternFlags,
            risk: tr.risk,
            status: 'GAP_RESET',
            exitPrice: px,
            exitBarIndex: clampedBar,
            exitTimestamp: exitTimestamp > 0 ? exitTimestamp : tr.entryTimestamp,
            realizedR,
            mfeR: Math.max(tr.mfeR, Math.max(0, rawR)),
            maeR: Math.max(tr.maeR, Math.max(0, -rawR)),
            durationBars: Math.max(1, clampedBar - tr.entryBar + 1)
        });
    }
    return out;
}

export function computeChronosTradeSummary(
    activeTrades: readonly ChronosActiveTrade[],
    historyTrades: readonly ChronosHistoryTrade[]
): ChronosTradeSummary {
    let wins = 0;
    let breakevens = 0;
    let losses = 0;
    let grossProfit = 0;
    let grossLoss = 0;
    let totalNetR = 0;
    let peakR = 0;
    let maxDrawdownR = 0;

    for (const tr of historyTrades) {
        if (tr.status === 'TP_HIT') wins++;
        else if (tr.status === 'BE_HIT') breakevens++;
        else if (tr.status === 'SL_HIT') losses++;

        if (tr.realizedR > 0) grossProfit += tr.realizedR;
        else if (tr.realizedR < 0) grossLoss += Math.abs(tr.realizedR);

        totalNetR += tr.realizedR;
        if (totalNetR > peakR) {
            peakR = totalNetR;
        }
        const dd = peakR - totalNetR;
        if (dd > maxDrawdownR) {
            maxDrawdownR = dd;
        }
    }

    const decided = wins + losses;
    const winRate = decided > 0 ? wins / decided : 0;
    const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : (grossProfit > 0 ? Infinity : 0);

    return {
        totalTrades: historyTrades.length,
        wins,
        breakevens,
        losses,
        winRate,
        profitFactor,
        totalNetR,
        activeCount: activeTrades.length,
        maxDrawdownR
    };
}

export function splitLarge5mCandleForChronosV52(params: {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly peakChartTime?: number;
    readonly troughChartTime?: number;
    readonly splitMode: ChronosV52LargeCandleSplitMode;
}): readonly StrictCbcSubCandle[] {
    const {
        time,
        open,
        high,
        low,
        close,
        peakChartBar,
        troughChartBar,
        peakChartTime = time,
        troughChartTime = time,
        splitMode
    } = params;

    if (splitMode === 'Off' || splitMode === '0.40% (Synth3)' || splitMode === '1.00% (Synth3)') {
        return coreSplitLarge5mCandleInto3Synth({
            time,
            open,
            high,
            low,
            close,
            peakChartBar,
            troughChartBar,
            peakChartTime,
            troughChartTime,
            splitMode
        });
    }

    const minPct = splitMode === '0.25% (Synth3)' ? 0.0025 : splitMode === '0.60% (Synth3)' ? 0.0060 : Infinity;
    const rngPct = open > 0 ? (high - low) / open : 0;

    if (rngPct < minPct) {
        return [{ time, open, high, low, close, peakChartBar, troughChartBar, peakChartTime, troughChartTime }];
    }

    // Reuse frozen StrictCBCCore 3-sub-candle split whenever range also clears 0.40%
    if (rngPct >= 0.0040) {
        return coreSplitLarge5mCandleInto3Synth({
            time,
            open,
            high,
            low,
            close,
            peakChartBar,
            troughChartBar,
            peakChartTime,
            troughChartTime,
            splitMode: '0.40% (Synth3)'
        });
    }

    // Exact causal 3-sub-candle split matching StrictCBCCore for 0.25% <= range < 0.40%
    if (close >= open) {
        const step = (close - open) / 3;
        const m1 = open + step;
        const m2 = open + 2 * step;
        return [
            { time, open, high: Math.max(open, m1), low, close: m1, peakChartBar, troughChartBar, peakChartTime, troughChartTime },
            { time, open: m1, high: Math.max(m1, m2), low: Math.min(m1, m2), close: m2, peakChartBar, troughChartBar, peakChartTime, troughChartTime },
            { time, open: m2, high, low: Math.min(m2, close), close, peakChartBar, troughChartBar, peakChartTime, troughChartTime }
        ];
    }

    const step = (open - close) / 3;
    const m1 = open - step;
    const m2 = open - 2 * step;
    return [
        { time, open, high, low: Math.min(open, m1), close: m1, peakChartBar, troughChartBar, peakChartTime, troughChartTime },
        { time, open: m1, high: Math.max(m1, m2), low: Math.min(m1, m2), close: m2, peakChartBar, troughChartBar, peakChartTime, troughChartTime },
        { time, open: m2, high: Math.max(m2, close), low, close, peakChartBar, troughChartBar, peakChartTime, troughChartTime }
    ];
}

export type ChronosPhlPivotEngine = 'StrictCBC (PB)';
// StrictCBC-PHL (PB=True), Decision 3C DTFX sub-candle engine, and splitLarge5mCandleInto3Synth
// live in ../mlr1/teachers/StrictCBCCore and are re-exported at top of file for compatibility.
