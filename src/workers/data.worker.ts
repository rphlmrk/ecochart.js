// src/workers/data.worker.ts
import { db } from '../data/db';
import { TimeframeResampler } from '../data/TimeframeResampler';

// Isolated Background Rate Limiter
let rateLimitUntil = 0;
const MIN_REQUEST_INTERVAL_MS = 120;
const requestQueue: Array<() => Promise<void>> = [];
let isProcessingQueue = false;

async function safeFetch(url: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const execute = async () => {
            const now = Date.now();
            if (now < rateLimitUntil) {
                await new Promise(r => setTimeout(r, rateLimitUntil - now));
            }
            try {
                const res = await fetch(url);
                if (res.status === 429 || res.status === 418) {
                    const retryAfter = res.headers.get('Retry-After');
                    const cooldownSec = retryAfter ? parseInt(retryAfter, 10) : 60;
                    rateLimitUntil = Date.now() + (cooldownSec * 1000);
                    throw new Error(`Rate limited. Retry after ${cooldownSec}s.`);
                }
                const data = await res.json();
                resolve(data);
            } catch (err) {
                reject(err);
            } finally {
                await new Promise(r => setTimeout(r, MIN_REQUEST_INTERVAL_MS));
                isProcessingQueue = false;
                processQueue();
            }
        };
        requestQueue.push(execute);
        if (!isProcessingQueue) processQueue();
    });
}

function processQueue() {
    if (isProcessingQueue || requestQueue.length === 0) return;
    isProcessingQueue = true;
    const nextTask = requestQueue.shift();
    if (nextTask) nextTask();
}

const MAX_RETENTION_DAYS = 45;
const MAX_RETENTION_MS = MAX_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const MAX_BARS_PER_SERIES = 65_000;
const PRUNE_BATCH_SIZE = 5_000;

async function pruneExpiredCandles(symbol: string, interval: string, beforeTime: number): Promise<void> {
    if (!(beforeTime > 0)) return;
    while (true) {
        const keys = await db.candles
            .where('[symbol+interval+time]')
            .between([symbol, interval, -Infinity], [symbol, interval, beforeTime], true, false)
            .limit(PRUNE_BATCH_SIZE)
            .primaryKeys();
        if (keys.length === 0) break;
        await db.candles.bulkDelete(keys);
        if (keys.length < PRUNE_BATCH_SIZE) break;
    }
}

async function pruneExcessBarCount(symbol: string, interval: string, maxBars: number): Promise<void> {
    const count = await db.candles
        .where('[symbol+interval+time]')
        .between([symbol, interval, -Infinity], [symbol, interval, Infinity], true, true)
        .count();
    let excess = count - maxBars;
    while (excess > 0) {
        const batch = Math.min(excess, PRUNE_BATCH_SIZE);
        const keys = await db.candles
            .where('[symbol+interval+time]')
            .between([symbol, interval, -Infinity], [symbol, interval, Infinity], true, true)
            .limit(batch)
            .primaryKeys();
        if (keys.length === 0) break;
        await db.candles.bulkDelete(keys);
        excess -= keys.length;
        if (keys.length < batch) break;
    }
}

self.onmessage = async (e) => {
    const { id, type, payload } = e.data;

    // Add this line to prove where it's running!
    console.log(`[Background Worker] Handling: ${type}`);

    try {
        if (type === 'LOAD_HISTORY') {
            const { symbol, baseInterval, interval, cutoffTime, limitMs } = payload;
            const normSymbol = symbol.toUpperCase();
            const disableCap = typeof limitMs === 'number' && limitMs < 0;
            const requestedCutoff = typeof cutoffTime === 'number' && Number.isFinite(cutoffTime) && cutoffTime > 0 ? cutoffTime : 0;
            const retentionCutoff = disableCap ? 0 : Math.max(0, Date.now() - MAX_RETENTION_MS);
            const effectiveCutoff = Math.max(requestedCutoff, retentionCutoff);

            // Auto-Prune: Await batched deletion of expired candles and enforce per-series bar cap
            if (effectiveCutoff > 0) {
                await pruneExpiredCandles(normSymbol, baseInterval, effectiveCutoff).catch(() => { });
            }
            if (!disableCap) {
                await pruneExcessBarCount(normSymbol, baseInterval, MAX_BARS_PER_SERIES).catch(() => { });
            }

            const queryStart = effectiveCutoff > 0 ? effectiveCutoff : -Infinity;
            const records = await db.candles
                .where('[symbol+interval+time]')
                .between([normSymbol, baseInterval, queryStart], [normSymbol, baseInterval, Infinity], true, true)
                .toArray();

            const isNative = TimeframeResampler.isNative(interval);
            let flatArray: Float64Array;

            if (isNative && baseInterval === interval) {
                // Stream Dexie CandleRecord[] directly into Float64Array without intermediate tuple arrays
                const count = records.length;
                flatArray = new Float64Array(count * 6);
                for (let i = 0; i < count; i++) {
                    const r = records[i];
                    const base = i * 6;
                    flatArray[base] = r.time;
                    flatArray[base + 1] = r.o;
                    flatArray[base + 2] = r.h;
                    flatArray[base + 3] = r.l;
                    flatArray[base + 4] = r.c;
                    flatArray[base + 5] = r.v;
                }
            } else {
                const rawFormat = new Array<[number, number, number, number, number, number]>(records.length);
                for (let i = 0; i < records.length; i++) {
                    const r = records[i];
                    rawFormat[i] = [r.time, r.o, r.h, r.l, r.c, r.v];
                }
                const finalCandles = isNative ? rawFormat : TimeframeResampler.resampleHistory(rawFormat, interval);
                flatArray = new Float64Array(finalCandles.length * 6);
                for (let i = 0; i < finalCandles.length; i++) {
                    const c = finalCandles[i];
                    const base = i * 6;
                    flatArray[base] = c[0];
                    flatArray[base + 1] = c[1];
                    flatArray[base + 2] = c[2];
                    flatArray[base + 3] = c[3];
                    flatArray[base + 4] = c[4];
                    flatArray[base + 5] = c[5];
                }
            }

            (self as any).postMessage({ id, result: flatArray }, [flatArray.buffer]);
        }
        else if (type === 'FETCH_CHUNK') {
            const { symbol, baseInterval, startTime, endTime, persist = true } = payload;
            const normSymbol = symbol.toUpperCase();
            let url = `https://api.binance.com/api/v3/klines?symbol=${normSymbol}&interval=${baseInterval}&limit=1000`;
            if (startTime) url += `&startTime=${startTime}`;
            if (endTime) url += `&endTime=${endTime}`;

            const data = await safeFetch(url);
            if (!Array.isArray(data) || data.length === 0) {
                self.postMessage({ id, result: 0 });
                return;
            }

            // Only write to IndexedDB if persistence is enabled for this symbol
            if (persist) {
                const records = data.map((k: any) => ({
                    id: `${normSymbol}_${baseInterval}_${k[0]}`,
                    symbol: normSymbol,
                    interval: baseInterval,
                    time: k[0], o: parseFloat(k[1]), h: parseFloat(k[2]), l: parseFloat(k[3]), c: parseFloat(k[4]), v: parseFloat(k[5])
                }));
                await db.candles.bulkPut(records);
            }
            self.postMessage({ id, result: data[0][0] });
        }
        else if (type === 'FETCH_GAP') {
            const { symbol, baseInterval, interval, startTime, endTime, persist = true } = payload;
            const normSymbol = symbol.toUpperCase();
            const isNative = TimeframeResampler.isNative(interval);
            let url = `https://api.binance.com/api/v3/klines?symbol=${normSymbol}&interval=${baseInterval}&limit=1000`;
            if (startTime) url += `&startTime=${startTime}`;
            if (endTime) url += `&endTime=${endTime}`;

            const data = await safeFetch(url);
            if (!Array.isArray(data) || data.length === 0) {
                self.postMessage({ id, result: new Float64Array(0) });
                return;
            }

            // Only write to IndexedDB if persistence is enabled for this symbol
            if (persist) {
                const records = data.map((k: any) => ({
                    id: `${normSymbol}_${baseInterval}_${k[0]}`,
                    symbol: normSymbol,
                    interval: baseInterval,
                    time: k[0], o: parseFloat(k[1]), h: parseFloat(k[2]), l: parseFloat(k[3]), c: parseFloat(k[4]), v: parseFloat(k[5])
                }));
                await db.candles.bulkPut(records);
            }

            let flatArray: Float64Array;
            if (isNative && baseInterval === interval) {
                flatArray = new Float64Array(data.length * 6);
                for (let i = 0; i < data.length; i++) {
                    const k = data[i];
                    const base = i * 6;
                    flatArray[base] = k[0];
                    flatArray[base + 1] = parseFloat(k[1]);
                    flatArray[base + 2] = parseFloat(k[2]);
                    flatArray[base + 3] = parseFloat(k[3]);
                    flatArray[base + 4] = parseFloat(k[4]);
                    flatArray[base + 5] = parseFloat(k[5]);
                }
            } else {
                const rawFormat = data.map((k: any) => [
                    k[0], parseFloat(k[1]), parseFloat(k[2]), parseFloat(k[3]), parseFloat(k[4]), parseFloat(k[5])
                ] as [number, number, number, number, number, number]);

                const finalCandles = isNative ? rawFormat : TimeframeResampler.resampleHistory(rawFormat, interval);

                flatArray = new Float64Array(finalCandles.length * 6);
                for (let i = 0; i < finalCandles.length; i++) {
                    const c = finalCandles[i];
                    const base = i * 6;
                    flatArray[base] = c[0];
                    flatArray[base + 1] = c[1];
                    flatArray[base + 2] = c[2];
                    flatArray[base + 3] = c[3];
                    flatArray[base + 4] = c[4];
                    flatArray[base + 5] = c[5];
                }
            }

            // Always returns data into RAM so charts render seamlessly
            (self as any).postMessage({ id, result: flatArray }, [flatArray.buffer]);
        }
        else if (type === 'SAVE_CANDLE') {
            const persist = payload.persist ?? true;
            const record = payload.record || payload;
            if (persist && record && record.id) {
                await db.candles.put(record);
            }
        }
        else if (type === 'PRUNE_NON_FAVORITES') {
            // Multi-Pane Safe: Purge only candles not in favorites AND not in any open pane
            const { favorites = [], activeSymbols = [] } = payload;
            const protectedSet = new Set([...favorites, ...activeSymbols].map((s: string) => s.toUpperCase()));
            await db.candles.filter(r => !protectedSet.has(r.symbol.toUpperCase())).delete();
            // Note: db.drawings is never touched!
            self.postMessage({ id, result: true });
        }
    } catch (err: any) {
        self.postMessage({ id, error: err.message });
    }
};