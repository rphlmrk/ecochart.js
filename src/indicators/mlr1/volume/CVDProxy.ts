export interface CVDProxyState {
    readonly cumulativeDelta: number;
    readonly deltaHistory: readonly number[];
    readonly volHistory: readonly number[];
    readonly closeHistory: readonly number[];
    readonly unbrokenRun: number;
}

export interface CVDProxyStepResult {
    readonly nextState: CVDProxyState;
    readonly barDelta: number;
    readonly cumulativeDelta: number;
    readonly cvdRatio5: number | null;
    readonly cvdRatio20: number | null;
    readonly cvdRatio30: number | null;
    readonly cvdRatio60: number | null;
    readonly div30Dir: 1 | -1 | 0;
    readonly div60Dir: 1 | -1 | 0;
    readonly unbrokenRun: number;
}

export type CVDProxyWindow = 5 | 20 | 30 | 60;

const CVD_MAX_WINDOW = 60;
const CVD_CLOSE_HISTORY_LEN = CVD_MAX_WINDOW + 1;
const MIN_VOL_SUM = 1e-12;

export function createInitialCVDProxyState(): CVDProxyState {
    return Object.freeze({
        cumulativeDelta: 0,
        deltaHistory: Object.freeze([]),
        volHistory: Object.freeze([]),
        closeHistory: Object.freeze([]),
        unbrokenRun: 0
    });
}

/**
 * Exact causal OHLCV bar-delta proxy:
 *   rng = high - low
 *   delta = rng > 0 && Number.isFinite(volume) ? volume * ((2 * close - high - low) / rng) : 0
 */
export function computeOhlcvBarDelta(
    high: number,
    low: number,
    close: number,
    volume: number
): { barDelta: number; safeVolume: number } {
    const safeVolume = Number.isFinite(volume) && volume >= 0 ? volume : 0;
    const rng = high - low;
    const rawDelta = rng > 0 && Number.isFinite(volume) && Number.isFinite(close) && Number.isFinite(high) && Number.isFinite(low)
        ? volume * ((2 * close - high - low) / rng)
        : 0;
    return {
        barDelta: Number.isFinite(rawDelta) ? rawDelta : 0,
        safeVolume
    };
}

function computeWindowSums(
    deltaHistory: readonly number[],
    volHistory: readonly number[],
    win: number
): { deltaSum: number; volSum: number } | null {
    if (deltaHistory.length < win || volHistory.length < win) return null;
    const dStart = deltaHistory.length - win;
    const vStart = volHistory.length - win;
    let deltaSum = 0;
    let volSum = 0;
    for (let i = 0; i < win; i++) {
        deltaSum += deltaHistory[dStart + i];
        volSum += volHistory[vStart + i];
    }
    if (!Number.isFinite(deltaSum) || !Number.isFinite(volSum) || volSum <= MIN_VOL_SUM) {
        return null;
    }
    return { deltaSum, volSum };
}

function computeRatioFromSums(sums: { deltaSum: number; volSum: number } | null): number | null {
    if (sums === null) return null;
    const ratio = sums.deltaSum / sums.volSum;
    if (!Number.isFinite(ratio)) return null;
    return Math.max(-1, Math.min(1, ratio));
}

function computeAbsorptionDivergence(
    closeHistory: readonly number[],
    sums: { deltaSum: number; volSum: number } | null,
    win: 30 | 60
): 1 | -1 | 0 {
    if (sums === null || closeHistory.length < win + 1) return 0;
    const closeNow = closeHistory[closeHistory.length - 1];
    const closePrev = closeHistory[closeHistory.length - 1 - win];
    if (!Number.isFinite(closeNow) || !Number.isFinite(closePrev)) return 0;

    // Bullish absorption: price fell over `win` bars while CVD rose
    if (closeNow < closePrev && sums.deltaSum > 0) return 1;
    // Bearish absorption: price rose over `win` bars while CVD fell
    if (closeNow > closePrev && sums.deltaSum < 0) return -1;
    return 0;
}

export function getCvdRatioFromState(state: CVDProxyState, win: CVDProxyWindow): number | null {
    return computeRatioFromSums(computeWindowSums(state.deltaHistory, state.volHistory, win));
}

export function stepCVDProxy(
    high: number,
    low: number,
    close: number,
    volume: number,
    prevState: CVDProxyState | null | undefined,
    isDiscontinuity: boolean
): CVDProxyStepResult {
    const baseState = isDiscontinuity || !prevState ? createInitialCVDProxyState() : prevState;
    const { barDelta, safeVolume } = computeOhlcvBarDelta(high, low, close, volume);
    const nextCumDelta = Number.isFinite(baseState.cumulativeDelta + barDelta)
        ? baseState.cumulativeDelta + barDelta
        : baseState.cumulativeDelta;

    const nextDeltaHistory = Object.freeze([...baseState.deltaHistory, barDelta].slice(-CVD_MAX_WINDOW));
    const nextVolHistory = Object.freeze([...baseState.volHistory, safeVolume].slice(-CVD_MAX_WINDOW));
    const nextCloseHistory = Number.isFinite(close)
        ? Object.freeze([...baseState.closeHistory, close].slice(-CVD_CLOSE_HISTORY_LEN))
        : Object.freeze([...baseState.closeHistory].slice(-CVD_CLOSE_HISTORY_LEN));
    const nextUnbrokenRun = baseState.unbrokenRun + 1;

    const sums5 = computeWindowSums(nextDeltaHistory, nextVolHistory, 5);
    const sums20 = computeWindowSums(nextDeltaHistory, nextVolHistory, 20);
    const sums30 = computeWindowSums(nextDeltaHistory, nextVolHistory, 30);
    const sums60 = computeWindowSums(nextDeltaHistory, nextVolHistory, 60);

    const nextState: CVDProxyState = Object.freeze({
        cumulativeDelta: nextCumDelta,
        deltaHistory: nextDeltaHistory,
        volHistory: nextVolHistory,
        closeHistory: nextCloseHistory,
        unbrokenRun: nextUnbrokenRun
    });

    return {
        nextState,
        barDelta,
        cumulativeDelta: nextCumDelta,
        cvdRatio5: computeRatioFromSums(sums5),
        cvdRatio20: computeRatioFromSums(sums20),
        cvdRatio30: computeRatioFromSums(sums30),
        cvdRatio60: computeRatioFromSums(sums60),
        div30Dir: computeAbsorptionDivergence(nextCloseHistory, sums30, 30),
        div60Dir: computeAbsorptionDivergence(nextCloseHistory, sums60, 60),
        unbrokenRun: nextUnbrokenRun
    };
}
