import type { V5PHLLifecycleEvent } from '../mlr1/teachers/ProtectedHighsLowsTeacher';
import type { StrictCBCCandle, StrictCBCState, StrictZigZagPivot } from './StrictCBCZigZagIndicator';
import { stepStrictCBCWithReset } from '../mlr1/teachers/StrategyEventTypes';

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

export type ChronosTradeStatus = 'ACTIVE' | 'TP_HIT' | 'SL_HIT' | 'GAP_RESET';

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
    readonly antiPatternFlags: readonly ChronosAntiPatternFlag[];
    readonly atrAtSignal: number;
    readonly slAtrMult: number;
    readonly tpRMult: number;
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
    readonly isPendingEntry: boolean;
    readonly swingCount: number;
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
    readonly status: 'TP_HIT' | 'SL_HIT' | 'GAP_RESET';
    readonly exitPrice: number;
    readonly exitBarIndex: number;
    readonly exitTimestamp: number;
    readonly realizedR: number;
}

export interface ChronosTradeSummary {
    readonly totalTrades: number;
    readonly wins: number;
    readonly losses: number;
    readonly winRate: number;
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
    ohlcvData: Float64Array;
    createdEvents: readonly V5PHLLifecycleEvent[];
    overshootTrigger: string;
    out: ChronosPullbackZone[];
}): void {
    const { st, barIdx, high, low, close, ohlcvData, createdEvents, overshootTrigger, out } = params;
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
            const maxBar = Math.min(barIdx, Math.floor(ohlcvData.length / 6) - 1);
            for (let k = scanStart; k <= maxBar; k++) {
                const kh = ohlcvData[k * 6 + 2];
                const kl = ohlcvData[k * 6 + 3];
                const kc = ohlcvData[k * 6 + 4];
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
    const safeTpMult = Number.isFinite(params.tpRMult) && params.tpRMult > 0 ? params.tpRMult : 2.0;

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
        losses: 0,
        winRate: 0,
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
    const safeTpMult = Number.isFinite(signal.tpRMult) && signal.tpRMult > 0 ? signal.tpRMult : 2.0;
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
        isPendingEntry,
        swingCount: signal.swingCount,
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
}): { remainingActive: ChronosActiveTrade[]; resolvedTrades: ChronosHistoryTrade[] } {
    const { activeTrades, barIndex, timestamp, open, high, low, close } = params;
    const remainingActive: ChronosActiveTrade[] = [];
    const resolvedTrades: ChronosHistoryTrade[] = [];

    for (const tr of activeTrades) {
        if (barIndex < tr.entryBar) {
            remainingActive.push(tr);
            continue;
        }

        const durationBars = Math.max(1, barIndex - tr.entryBar + 1);
        const isBull = tr.dir === 1;

        let exitStatus: 'TP_HIT' | 'SL_HIT' | null = null;
        let exitPrice = 0;
        let realizedR = 0;
        let isOpenGapExit = false;

        // Precedence Step 2: Open-gap check on open[i] (SL checked before TP)
        if (isBull) {
            if (open <= tr.slPrice) {
                exitStatus = 'SL_HIT';
                exitPrice = open;
                realizedR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                isOpenGapExit = true;
            } else if (open >= tr.tpPrice) {
                exitStatus = 'TP_HIT';
                exitPrice = open;
                realizedR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                isOpenGapExit = true;
            } else if (low <= tr.slPrice) {
                // Precedence Step 3: Intrabar conservative barrier check (SL BEFORE TP)
                exitStatus = 'SL_HIT';
                exitPrice = tr.slPrice;
                realizedR = -1.0;
            } else if (high >= tr.tpPrice) {
                exitStatus = 'TP_HIT';
                exitPrice = tr.tpPrice;
                realizedR = tr.tpRMult;
            }
        } else {
            if (open >= tr.slPrice) {
                exitStatus = 'SL_HIT';
                exitPrice = open;
                realizedR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                isOpenGapExit = true;
            } else if (open <= tr.tpPrice) {
                exitStatus = 'TP_HIT';
                exitPrice = open;
                realizedR = computeTradeR(tr.dir, tr.entryPrice, open, tr.stopDist);
                isOpenGapExit = true;
            } else if (high >= tr.slPrice) {
                exitStatus = 'SL_HIT';
                exitPrice = tr.slPrice;
                realizedR = -1.0;
            } else if (low <= tr.tpPrice) {
                exitStatus = 'TP_HIT';
                exitPrice = tr.tpPrice;
                realizedR = tr.tpRMult;
            }
        }

        if (exitStatus !== null) {
            let nextMfeR = tr.mfeR;
            let nextMaeR = tr.maeR;

            if (isOpenGapExit) {
                if (exitStatus === 'SL_HIT') {
                    nextMaeR = Math.max(nextMaeR, Math.max(0, -realizedR));
                } else {
                    nextMfeR = Math.max(nextMfeR, Math.max(0, realizedR));
                }
            } else if (exitStatus === 'SL_HIT') {
                // Conservative SL exit: do not credit post-stop favorable wick
                nextMaeR = Math.max(nextMaeR, 1.0);
            } else {
                // Intrabar TP hit (SL was NOT touched on this bar)
                const barAdvR = isBull
                    ? (tr.entryPrice - low) / tr.stopDist
                    : (high - tr.entryPrice) / tr.stopDist;
                nextMfeR = Math.max(nextMfeR, Math.max(0, realizedR));
                nextMaeR = Math.max(nextMaeR, Math.max(0, barAdvR));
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
                isPendingEntry: false,
                swingCount: tr.swingCount,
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
            const barFavR = isBull
                ? (high - tr.entryPrice) / tr.stopDist
                : (tr.entryPrice - low) / tr.stopDist;
            const barAdvR = isBull
                ? (tr.entryPrice - low) / tr.stopDist
                : (high - tr.entryPrice) / tr.stopDist;
            const liveR = computeTradeR(tr.dir, tr.entryPrice, close, tr.stopDist);

            remainingActive.push({
                ...tr,
                isPendingEntry: false,
                liveR,
                mfeR: Math.max(tr.mfeR, Math.max(0, barFavR)),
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
}): ChronosHistoryTrade[] {
    const { activeTrades, exitBarIndex, exitTimestamp, exitPrice } = params;
    const out: ChronosHistoryTrade[] = [];
    for (const tr of activeTrades) {
        const px = exitPrice !== null && Number.isFinite(exitPrice) && exitPrice > 0
            ? exitPrice
            : tr.entryPrice;
        const realizedR = computeTradeR(tr.dir, tr.entryPrice, px, tr.stopDist);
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
            isPendingEntry: false,
            swingCount: tr.swingCount,
            sessionTag: tr.sessionTag,
            antiPatternFlags: tr.antiPatternFlags,
            risk: tr.risk,
            status: 'GAP_RESET',
            exitPrice: px,
            exitBarIndex: clampedBar,
            exitTimestamp: exitTimestamp > 0 ? exitTimestamp : tr.entryTimestamp,
            realizedR,
            mfeR: Math.max(tr.mfeR, Math.max(0, realizedR)),
            maeR: Math.max(tr.maeR, Math.max(0, -realizedR)),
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
    let losses = 0;
    let totalNetR = 0;
    let peakR = 0;
    let maxDrawdownR = 0;

    for (const tr of historyTrades) {
        if (tr.status === 'TP_HIT') wins++;
        else if (tr.status === 'SL_HIT') losses++;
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

    return {
        totalTrades: historyTrades.length,
        wins,
        losses,
        winRate,
        totalNetR,
        activeCount: activeTrades.length,
        maxDrawdownR
    };
}

export type ChronosPhlPivotEngine = 'StrictCBC (PB)' | 'Strength=8';
export type ChronosLargeCandleSplitMode = 'Off' | '0.40% (Synth3)' | '1.00% (Synth3)';

export interface StrictCbcSubCandle {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
}

export interface StrictCbcFormingBucket {
    readonly bucketStart: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly barCount: number;
}

export interface StrictCbcPhlLegActive {
    readonly zoneId: string;
    readonly dir: 1 | -1;
    readonly top: number;
    readonly bot: number;
    readonly startBar: number;
    readonly swingCount: number;
    readonly wasOutsideSinceLastEvent: boolean;
    readonly lastRetestBar: number;
}

export interface StrictCbcPhlEngineState {
    phlCbcState: StrictCBCState | null;
    phlPrevPivot: StrictZigZagPivot | null;
    phlSubIdx: number;
    phlPhaseHighBar: number;
    phlPhaseLowBar: number;
    bull: boolean | null;
    ph: { price: number; barIndex: number } | null;
    pl: { price: number; barIndex: number } | null;
    pbFromHigh: { price: number | null; valid: boolean };
    pbFromLow: { price: number | null; valid: boolean };
    lastHigh: { price: number; barIndex: number } | null;
    lastLow: { price: number; barIndex: number } | null;
    trackHigh: { price: number; barIndex: number } | null;
    trackLow: { price: number; barIndex: number } | null;
    activePhl: StrictCbcPhlLegActive | null;
    zoneSeq: number;

    dtfxCbcState: StrictCBCState | null;
    dtfxPrevPivot: StrictZigZagPivot | null;
    dtfxSubIdx: number;
    dtfxPhaseHighBar: number;
    dtfxPhaseLowBar: number;
    dtfxZoneSeq: number;
    legT: { price: number; barIndex: number } | null;
    legB: { price: number; barIndex: number } | null;
    legDir: 1 | -1 | 0;
    legTDir: 1 | -1 | 0;
    legBosUpCheck: boolean;
    legBosDownCheck: boolean;
    legPhaseHigh: number | null;
    legPhaseLow: number | null;
    prevSubClose: number | null;

    formingBucket: StrictCbcFormingBucket | null;
}

export function createInitialStrictCbcPhlState(): StrictCbcPhlEngineState {
    return {
        phlCbcState: null,
        phlPrevPivot: null,
        phlSubIdx: 0,
        phlPhaseHighBar: 0,
        phlPhaseLowBar: 0,
        bull: null,
        ph: null,
        pl: null,
        pbFromHigh: { price: null, valid: false },
        pbFromLow: { price: null, valid: false },
        lastHigh: null,
        lastLow: null,
        trackHigh: null,
        trackLow: null,
        activePhl: null,
        zoneSeq: 0,
        dtfxCbcState: null,
        dtfxPrevPivot: null,
        dtfxSubIdx: 0,
        dtfxPhaseHighBar: 0,
        dtfxPhaseLowBar: 0,
        dtfxZoneSeq: 0,
        legT: null,
        legB: null,
        legDir: 0,
        legTDir: 0,
        legBosUpCheck: false,
        legBosDownCheck: false,
        legPhaseHigh: null,
        legPhaseLow: null,
        prevSubClose: null,
        formingBucket: null
    };
}

export function cloneStrictCbcPhlState(src: StrictCbcPhlEngineState): StrictCbcPhlEngineState {
    return {
        phlCbcState: src.phlCbcState ? { ...src.phlCbcState } : null,
        phlPrevPivot: src.phlPrevPivot ? { ...src.phlPrevPivot } : null,
        phlSubIdx: src.phlSubIdx,
        phlPhaseHighBar: src.phlPhaseHighBar,
        phlPhaseLowBar: src.phlPhaseLowBar,
        bull: src.bull,
        ph: src.ph ? { ...src.ph } : null,
        pl: src.pl ? { ...src.pl } : null,
        pbFromHigh: { ...src.pbFromHigh },
        pbFromLow: { ...src.pbFromLow },
        lastHigh: src.lastHigh ? { ...src.lastHigh } : null,
        lastLow: src.lastLow ? { ...src.lastLow } : null,
        trackHigh: src.trackHigh ? { ...src.trackHigh } : null,
        trackLow: src.trackLow ? { ...src.trackLow } : null,
        activePhl: src.activePhl ? { ...src.activePhl } : null,
        zoneSeq: src.zoneSeq,
        dtfxCbcState: src.dtfxCbcState ? { ...src.dtfxCbcState } : null,
        dtfxPrevPivot: src.dtfxPrevPivot ? { ...src.dtfxPrevPivot } : null,
        dtfxSubIdx: src.dtfxSubIdx,
        dtfxPhaseHighBar: src.dtfxPhaseHighBar,
        dtfxPhaseLowBar: src.dtfxPhaseLowBar,
        dtfxZoneSeq: src.dtfxZoneSeq,
        legT: src.legT ? { ...src.legT } : null,
        legB: src.legB ? { ...src.legB } : null,
        legDir: src.legDir,
        legTDir: src.legTDir,
        legBosUpCheck: src.legBosUpCheck,
        legBosDownCheck: src.legBosDownCheck,
        legPhaseHigh: src.legPhaseHigh,
        legPhaseLow: src.legPhaseLow,
        prevSubClose: src.prevSubClose,
        formingBucket: src.formingBucket ? { ...src.formingBucket } : null
    };
}

export function splitLarge5mCandleInto3Synth(params: {
    readonly time: number;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly peakChartBar: number;
    readonly troughChartBar: number;
    readonly splitMode: ChronosLargeCandleSplitMode;
}): readonly StrictCbcSubCandle[] {
    const { time, open, high, low, close, peakChartBar, troughChartBar, splitMode } = params;
    const minPct = splitMode === '0.40% (Synth3)' ? 0.0040 : splitMode === '1.00% (Synth3)' ? 0.0100 : Infinity;
    const rngPct = open > 0 ? (high - low) / open : 0;

    if (rngPct < minPct) {
        return [{ time, open, high, low, close, peakChartBar, troughChartBar }];
    }

    if (close >= open) {
        const step = (close - open) / 3;
        const m1 = open + step;
        const m2 = open + 2 * step;
        return [
            { time, open, high: Math.max(open, m1), low, close: m1, peakChartBar, troughChartBar },
            { time, open: m1, high: Math.max(m1, m2), low: Math.min(m1, m2), close: m2, peakChartBar, troughChartBar },
            { time, open: m2, high, low: Math.min(m2, close), close, peakChartBar, troughChartBar }
        ];
    }

    const step = (open - close) / 3;
    const m1 = open - step;
    const m2 = open - 2 * step;
    return [
        { time, open, high, low: Math.min(open, m1), close: m1, peakChartBar, troughChartBar },
        { time, open: m1, high: Math.max(m1, m2), low: Math.min(m1, m2), close: m2, peakChartBar, troughChartBar },
        { time, open: m2, high: Math.max(m2, close), low, close, peakChartBar, troughChartBar }
    ];
}

export function stepStrictCbcSingleSubBar(params: {
    readonly st: StrictCbcPhlEngineState;
    readonly sub: StrictCbcSubCandle;
    readonly chartBarIdx: number;
    readonly chartTimeMs: number;
    readonly chartHigh: number;
    readonly chartLow: number;
    readonly chartClose: number;
}): {
    readonly phlCreatedEvent: V5PHLLifecycleEvent | null;
    readonly phlTerminated: { readonly zoneId: string; readonly status: 'BROKEN' | 'SUPERSEDED' } | null;
    readonly phlCreatedInfo: {
        readonly zoneId: string;
        readonly dir: 1 | -1;
        readonly top: number;
        readonly bot: number;
        readonly breakType: 'BOS' | 'MSS';
        readonly brokenPrice: number;
        readonly sourceBar: number;
        readonly protPrice: number;
        readonly protBar: number;
        readonly swingCount: number;
        readonly isExhaustion: boolean;
    } | null;
    readonly dtfxCreated: {
        readonly zoneId: string;
        readonly phlLegId: string;
        readonly dir: 1 | -1;
        readonly top: number;
        readonly bot: number;
        readonly fib05: number;
        readonly isChoch: boolean;
        readonly startBar: number;
    } | null;
    readonly flipTriggered: {
        readonly phlZoneId: string;
        readonly dtfxZoneId: string;
        readonly dir: 1 | -1;
        readonly zoneTop: number;
        readonly zoneBot: number;
        readonly swingCount: number;
    } | null;
} {
    const { st, sub, chartBarIdx, chartTimeMs, chartHigh, chartLow, chartClose } = params;
    const candle: StrictCBCCandle = {
        time: sub.time,
        open: sub.open,
        high: sub.high,
        low: sub.low,
        close: sub.close
    };

    // 1. Step StrictCBC for PHL pivots (with useValidPullbacks = true)
    const phlIdx = st.phlSubIdx;
    const phlCbcRes = stepStrictCBCWithReset(candle, phlIdx, st.phlCbcState, st.phlPrevPivot, phlIdx === 0);
    st.phlCbcState = phlCbcRes.nextState;
    if (phlCbcRes.confirmedPivot) st.phlPrevPivot = phlCbcRes.confirmedPivot;
    st.phlSubIdx = phlIdx + 1;

    if (st.phlCbcState.phaseHighIdx === phlIdx) st.phlPhaseHighBar = sub.peakChartBar;
    if (st.phlCbcState.phaseLowIdx === phlIdx) st.phlPhaseLowBar = sub.troughChartBar;

    const pivP = phlCbcRes.confirmedPivot;
    if (pivP) {
        if (pivP.type === 'low') {
            const pBar = pivP.barIndex === phlIdx ? sub.troughChartBar : st.phlPhaseLowBar;
            st.phlPhaseHighBar = sub.peakChartBar;
            if (st.pl === null) {
                st.pl = { price: pivP.price, barIndex: pBar };
                st.pbFromLow = { price: sub.high, valid: false };
                if (st.lastLow === null || pivP.price < st.lastLow.price) {
                    st.lastLow = { price: pivP.price, barIndex: pBar };
                }
            }
            const pbOk = st.pbFromHigh.valid;
            const replaceLow =
                st.trackLow === null ||
                pivP.price < st.trackLow.price ||
                (st.lastHigh !== null && (st.trackLow === null || st.lastHigh.barIndex >= st.trackLow.barIndex));
            if (replaceLow && pbOk) {
                st.trackLow = { price: pivP.price, barIndex: pBar };
            }
        } else {
            const pBar = pivP.barIndex === phlIdx ? sub.peakChartBar : st.phlPhaseHighBar;
            st.phlPhaseLowBar = sub.troughChartBar;
            if (st.ph === null) {
                st.ph = { price: pivP.price, barIndex: pBar };
                st.pbFromHigh = { price: sub.low, valid: false };
                if (st.lastHigh === null || pivP.price > st.lastHigh.price) {
                    st.lastHigh = { price: pivP.price, barIndex: pBar };
                }
            }
            const pbOk = st.pbFromLow.valid;
            const replaceHigh =
                st.trackHigh === null ||
                pivP.price > st.trackHigh.price ||
                (st.lastLow !== null && (st.trackHigh === null || st.lastLow.barIndex >= st.trackHigh.barIndex));
            if (replaceHigh && pbOk) {
                st.trackHigh = { price: pivP.price, barIndex: pBar };
            }
        }
    }

    if (st.pbFromHigh.price !== null && !st.pbFromHigh.valid && sub.close < st.pbFromHigh.price) {
        st.pbFromHigh.valid = true;
    }
    if (st.pbFromLow.price !== null && !st.pbFromLow.valid && sub.close > st.pbFromLow.price) {
        st.pbFromLow.valid = true;
    }

    let phlTerminated: { zoneId: string; status: 'BROKEN' | 'SUPERSEDED' } | null = null;
    if (st.activePhl !== null) {
        const broke = st.activePhl.dir === 1
            ? sub.close < st.activePhl.bot
            : sub.close > st.activePhl.top;
        if (broke) {
            phlTerminated = { zoneId: st.activePhl.zoneId, status: 'BROKEN' };
            st.activePhl = null;
            st.legT = null;
            st.legB = null;
            st.legDir = 0;
            st.legTDir = 0;
            st.legBosUpCheck = false;
            st.legBosDownCheck = false;
            st.legPhaseHigh = null;
            st.legPhaseLow = null;
        }
    }

    let phlCreatedEvent: V5PHLLifecycleEvent | null = null;
    let phlCreatedInfo: {
        zoneId: string;
        dir: 1 | -1;
        top: number;
        bot: number;
        breakType: 'BOS' | 'MSS';
        brokenPrice: number;
        sourceBar: number;
        protPrice: number;
        protBar: number;
        swingCount: number;
        isExhaustion: boolean;
    } | null = null;

    const phPre = st.ph;
    const plPre = st.pl;
    if (phPre !== null && sub.close > phPre.price) {
        const isBos = st.bull === true;
        st.bull = true;
        st.ph = null;
        st.pl = null;
        if (st.trackLow !== null) {
            st.pl = { ...st.trackLow };
            st.lastHigh = null;
            const zoneTop = phPre.price;
            const zoneBot = st.pl.price;
            if (zoneTop > zoneBot) {
                if (st.activePhl !== null) {
                    phlTerminated = { zoneId: st.activePhl.zoneId, status: 'SUPERSEDED' };
                }
                st.zoneSeq++;
                const zoneId = `CBC_PHL_5m_BULL_${st.zoneSeq}_${chartTimeMs}`;
                const swingCount = isBos && st.activePhl?.dir === 1
                    ? Math.min(6, st.activePhl.swingCount + 1)
                    : 1;
                const breakType: 'BOS' | 'MSS' = isBos ? 'BOS' : 'MSS';
                st.activePhl = {
                    zoneId,
                    dir: 1,
                    top: zoneTop,
                    bot: zoneBot,
                    startBar: chartBarIdx,
                    swingCount,
                    wasOutsideSinceLastEvent: chartClose > zoneTop,
                    lastRetestBar: -1
                };
                phlCreatedInfo = {
                    zoneId,
                    dir: 1,
                    top: zoneTop,
                    bot: zoneBot,
                    breakType,
                    brokenPrice: phPre.price,
                    sourceBar: phPre.barIndex,
                    protPrice: st.pl.price,
                    protBar: st.pl.barIndex,
                    swingCount,
                    isExhaustion: swingCount >= 5
                };
                phlCreatedEvent = {
                    lifecycleId: `${zoneId}:CREATED:${chartBarIdx}`,
                    zoneId,
                    symbol: 'SOLUSDT',
                    source: 'PHL',
                    zoneTimeframe: '5m',
                    zoneSide: 'PHL_BUY_ZONE',
                    zoneDirection: 'bull',
                    eventType: 'CREATED',
                    eventDirection: 'bull',
                    zoneActivity: 'ACTIVE',
                    eventRole: 'ZONE_LIFECYCLE',
                    outcomeEligible: false,
                    retestCount: 0,
                    retestEpisodeId: null,
                    zoneTop,
                    zoneBot,
                    createdSourceTimestamp: chartTimeMs,
                    createdConfirmationTimestamp: chartTimeMs,
                    confirmationTimestamp: chartTimeMs,
                    createdBaseBarIndex: chartBarIdx,
                    confirmationBaseBarIndex: chartBarIdx,
                    createdNativeBarIndex: phlIdx,
                    confirmationNativeBarIndex: phlIdx,
                    zoneAgeBaseBars: 0,
                    zoneAgeNativeBars: 0,
                    touchDepthNormRaw: null,
                    touchDepthNormClamped: null,
                    closeDepthNormRaw: 0,
                    closeDepthNormClamped: 0,
                    atr14Valid: true,
                    zoneWidthAtr: null,
                    supersededByZoneId: null,
                    phlLegId: null,
                    breakType,
                    previousLevelPrice: phPre.price,
                    previousLevelBaseBarIndex: phPre.barIndex,
                    previousLevelTimestamp: chartTimeMs,
                    protectedLevelPrice: st.pl.price,
                    protectedLevelBaseBarIndex: st.pl.barIndex,
                    protectedLevelTimestamp: chartTimeMs,
                    touchExtremePrice: null,
                    eventClosePrice: sub.close
                };
                st.legT = null;
                st.legB = null;
                st.legDir = 0;
                st.legTDir = 0;
                st.legBosUpCheck = false;
                st.legBosDownCheck = false;
                st.legPhaseHigh = null;
                st.legPhaseLow = null;
            }
        }
    } else if (plPre !== null && sub.close < plPre.price) {
        const isBos = st.bull === false;
        st.bull = false;
        st.ph = null;
        st.pl = null;
        if (st.trackHigh !== null) {
            st.ph = { ...st.trackHigh };
            st.lastLow = null;
            const zoneTop = st.ph.price;
            const zoneBot = plPre.price;
            if (zoneTop > zoneBot) {
                if (st.activePhl !== null) {
                    phlTerminated = { zoneId: st.activePhl.zoneId, status: 'SUPERSEDED' };
                }
                st.zoneSeq++;
                const zoneId = `CBC_PHL_5m_BEAR_${st.zoneSeq}_${chartTimeMs}`;
                const swingCount = isBos && st.activePhl?.dir === -1
                    ? Math.min(6, st.activePhl.swingCount + 1)
                    : 1;
                const breakType: 'BOS' | 'MSS' = isBos ? 'BOS' : 'MSS';
                st.activePhl = {
                    zoneId,
                    dir: -1,
                    top: zoneTop,
                    bot: zoneBot,
                    startBar: chartBarIdx,
                    swingCount,
                    wasOutsideSinceLastEvent: chartClose < zoneBot,
                    lastRetestBar: -1
                };
                phlCreatedInfo = {
                    zoneId,
                    dir: -1,
                    top: zoneTop,
                    bot: zoneBot,
                    breakType,
                    brokenPrice: plPre.price,
                    sourceBar: plPre.barIndex,
                    protPrice: st.ph.price,
                    protBar: st.ph.barIndex,
                    swingCount,
                    isExhaustion: swingCount >= 5
                };
                phlCreatedEvent = {
                    lifecycleId: `${zoneId}:CREATED:${chartBarIdx}`,
                    zoneId,
                    symbol: 'SOLUSDT',
                    source: 'PHL',
                    zoneTimeframe: '5m',
                    zoneSide: 'PHL_SELL_ZONE',
                    zoneDirection: 'bear',
                    eventType: 'CREATED',
                    eventDirection: 'bear',
                    zoneActivity: 'ACTIVE',
                    eventRole: 'ZONE_LIFECYCLE',
                    outcomeEligible: false,
                    retestCount: 0,
                    retestEpisodeId: null,
                    zoneTop,
                    zoneBot,
                    createdSourceTimestamp: chartTimeMs,
                    createdConfirmationTimestamp: chartTimeMs,
                    confirmationTimestamp: chartTimeMs,
                    createdBaseBarIndex: chartBarIdx,
                    confirmationBaseBarIndex: chartBarIdx,
                    createdNativeBarIndex: phlIdx,
                    confirmationNativeBarIndex: phlIdx,
                    zoneAgeBaseBars: 0,
                    zoneAgeNativeBars: 0,
                    touchDepthNormRaw: null,
                    touchDepthNormClamped: null,
                    closeDepthNormRaw: 0,
                    closeDepthNormClamped: 0,
                    atr14Valid: true,
                    zoneWidthAtr: null,
                    supersededByZoneId: null,
                    phlLegId: null,
                    breakType,
                    previousLevelPrice: plPre.price,
                    previousLevelBaseBarIndex: plPre.barIndex,
                    previousLevelTimestamp: chartTimeMs,
                    protectedLevelPrice: st.ph.price,
                    protectedLevelBaseBarIndex: st.ph.barIndex,
                    protectedLevelTimestamp: chartTimeMs,
                    touchExtremePrice: null,
                    eventClosePrice: sub.close
                };
                st.legT = null;
                st.legB = null;
                st.legDir = 0;
                st.legTDir = 0;
                st.legBosUpCheck = false;
                st.legBosDownCheck = false;
                st.legPhaseHigh = null;
                st.legPhaseLow = null;
            }
        }
    }

    // 2. Step continuous StrictCBC for leg-scoped 5m DTFX (Decision 3C)
    const dtfxIdx = st.dtfxSubIdx;
    const dtfxCbcRes = stepStrictCBCWithReset(candle, dtfxIdx, st.dtfxCbcState, st.dtfxPrevPivot, dtfxIdx === 0);
    st.dtfxCbcState = dtfxCbcRes.nextState;
    if (dtfxCbcRes.confirmedPivot) st.dtfxPrevPivot = dtfxCbcRes.confirmedPivot;
    st.dtfxSubIdx = dtfxIdx + 1;

    if (st.dtfxCbcState.phaseHighIdx === dtfxIdx) st.dtfxPhaseHighBar = sub.peakChartBar;
    if (st.dtfxCbcState.phaseLowIdx === dtfxIdx) st.dtfxPhaseLowBar = sub.troughChartBar;

    let dtfxCreated: {
        zoneId: string;
        phlLegId: string;
        dir: 1 | -1;
        top: number;
        bot: number;
        fib05: number;
        isChoch: boolean;
        startBar: number;
    } | null = null;
    let flipTriggered: {
        phlZoneId: string;
        dtfxZoneId: string;
        dir: 1 | -1;
        zoneTop: number;
        zoneBot: number;
        swingCount: number;
    } | null = null;

    const pivD = dtfxCbcRes.confirmedPivot;
    if (pivD) {
        if (pivD.type === 'high') {
            const dBar = pivD.barIndex === dtfxIdx ? sub.peakChartBar : st.dtfxPhaseHighBar;
            st.dtfxPhaseLowBar = sub.troughChartBar;
            if (st.activePhl !== null && dBar >= st.activePhl.startBar) {
                st.legT = { price: pivD.price, barIndex: dBar };
                st.legBosUpCheck = true;
                st.legDir = -1;
            }
        } else {
            const dBar = pivD.barIndex === dtfxIdx ? sub.troughChartBar : st.dtfxPhaseLowBar;
            st.dtfxPhaseHighBar = sub.peakChartBar;
            if (st.activePhl !== null && dBar >= st.activePhl.startBar) {
                st.legB = { price: pivD.price, barIndex: dBar };
                st.legBosDownCheck = true;
                st.legDir = 1;
            }
        }
    }

    if (st.activePhl !== null) {
        st.legPhaseHigh = st.legPhaseHigh === null ? sub.high : Math.max(st.legPhaseHigh, sub.high);
        st.legPhaseLow = st.legPhaseLow === null ? sub.low : Math.min(st.legPhaseLow, sub.low);

        if (dtfxIdx > 0 && st.prevSubClose !== null) {
            const xUp = st.legT !== null && st.prevSubClose <= st.legT.price && sub.close > st.legT.price;
            const xDn = st.legB !== null && st.prevSubClose >= st.legB.price && sub.close < st.legB.price;
            const cUp = xUp && st.legTDir <= 0;
            const cDn = xDn && st.legTDir >= 0;
            if (cUp) st.legTDir = 1;
            if (cDn) st.legTDir = -1;
            const bUp = xUp && st.legBosUpCheck && st.legTDir >= 0;
            const bDn = xDn && st.legBosDownCheck && st.legTDir <= 0;

            if ((bUp || cUp) && st.legT !== null) {
                st.legBosUpCheck = false;
                const zBot = st.legDir === -1 ? st.legPhaseLow : (st.legB !== null ? st.legB.price : st.legPhaseLow);
                if (zBot !== null && st.legT.price > zBot) {
                    st.dtfxZoneSeq++;
                    const dZoneId = `CBC_DTFX_5m_BULL_${st.dtfxZoneSeq}_${chartTimeMs}`;
                    const top = st.legT.price;
                    dtfxCreated = {
                        zoneId: dZoneId,
                        phlLegId: st.activePhl.zoneId,
                        dir: 1,
                        top,
                        bot: zBot,
                        fib05: zBot + (top - zBot) * 0.5,
                        isChoch: cUp,
                        startBar: st.legT.barIndex
                    };
                }
            } else if ((bDn || cDn) && st.legB !== null) {
                st.legBosDownCheck = false;
                const zTop = st.legDir === 1 ? st.legPhaseHigh : (st.legT !== null ? st.legT.price : st.legPhaseHigh);
                if (zTop !== null && zTop > st.legB.price) {
                    st.dtfxZoneSeq++;
                    const dZoneId = `CBC_DTFX_5m_BEAR_${st.dtfxZoneSeq}_${chartTimeMs}`;
                    const bot = st.legB.price;
                    dtfxCreated = {
                        zoneId: dZoneId,
                        phlLegId: st.activePhl.zoneId,
                        dir: -1,
                        top: zTop,
                        bot,
                        fib05: zTop - (zTop - bot) * 0.5,
                        isChoch: cDn,
                        startBar: st.legB.barIndex
                    };
                }
            }

            if (
                dtfxCreated !== null &&
                dtfxCreated.dir === st.activePhl.dir &&
                chartHigh >= st.activePhl.bot &&
                chartLow <= st.activePhl.top
            ) {
                flipTriggered = {
                    phlZoneId: st.activePhl.zoneId,
                    dtfxZoneId: dtfxCreated.zoneId,
                    dir: dtfxCreated.dir,
                    zoneTop: dtfxCreated.top,
                    zoneBot: dtfxCreated.bot,
                    swingCount: st.activePhl.swingCount
                };
            }
        }
    }

    st.prevSubClose = sub.close;
    return { phlCreatedEvent, phlTerminated, phlCreatedInfo, dtfxCreated, flipTriggered };
}
