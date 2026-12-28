import { Graphics } from 'pixi.js';
import type { LineStyle } from '../theme/types';

export interface StrokeOptions {
    width?: number;
    color?: number;
    alpha?: number;
    style?: LineStyle;
    dashLength?: number;
    gapLength?: number;
}

export interface ViewportBounds {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

const MAX_DASH_SEGMENTS = 1000;

/**
 * Liang-Barsky line segment clipper against an axis-aligned rectangle.
 * Returns null if the segment is non-finite or lies completely outside bounds.
 */
function clipSegmentToBounds(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    bounds: ViewportBounds
): [number, number, number, number] | null {
    if (
        !Number.isFinite(x1) || !Number.isFinite(y1) ||
        !Number.isFinite(x2) || !Number.isFinite(y2) ||
        !Number.isFinite(bounds.minX) || !Number.isFinite(bounds.minY) ||
        !Number.isFinite(bounds.maxX) || !Number.isFinite(bounds.maxY)
    ) {
        return null;
    }

    const dx = x2 - x1;
    const dy = y2 - y1;
    let t0 = 0;
    let t1 = 1;

    const checks: Array<[number, number]> = [
        [-dx, x1 - bounds.minX],
        [dx, bounds.maxX - x1],
        [-dy, y1 - bounds.minY],
        [dy, bounds.maxY - y1]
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

export class StrokeEngine {
    public static readonly MAX_DASH_SEGMENTS = MAX_DASH_SEGMENTS;

    /**
     * Adds dashed or dotted line segments to an existing Pixi Graphics path without calling stroke().
     * This allows batching tens or hundreds of lines into a single GPU stroke draw call.
     */
    public static addDashedLinePath(
        g: Graphics,
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        style: LineStyle = 'solid',
        dashLength?: number,
        gapLength?: number,
        bounds?: ViewportBounds
    ): void {
        if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
            return;
        }

        let sx1 = x1;
        let sy1 = y1;
        let sx2 = x2;
        let sy2 = y2;
        if (bounds) {
            const clipped = clipSegmentToBounds(x1, y1, x2, y2, bounds);
            if (!clipped) return;
            [sx1, sy1, sx2, sy2] = clipped;
        }

        if (style === 'solid') {
            g.moveTo(sx1, sy1).lineTo(sx2, sy2);
            return;
        }

        const dx = sx2 - sx1;
        const dy = sy2 - sy1;
        const length = Math.hypot(dx, dy);
        if (!Number.isFinite(length) || length <= 0) return;

        const dashLen = dashLength ?? (style === 'dotted' ? 2 : 6);
        const gapLen = gapLength ?? (style === 'dotted' ? 3 : 4);
        const cycle = dashLen + gapLen;

        if (!Number.isFinite(cycle) || cycle <= 0 || dashLen <= 0 || length / cycle > MAX_DASH_SEGMENTS) {
            g.moveTo(sx1, sy1).lineTo(sx2, sy2);
            return;
        }

        const ux = dx / length;
        const uy = dy / length;
        let current = 0;

        while (current < length) {
            const segStart = current;
            const segEnd = Math.min(current + dashLen, length);

            const sx = sx1 + ux * segStart;
            const sy = sy1 + uy * segStart;
            const ex = sx1 + ux * segEnd;
            const ey = sy1 + uy * segEnd;

            g.moveTo(sx, sy).lineTo(ex, ey);
            current += cycle;
        }
    }

    /**
     * Draws multiple vertical lines with the specified style in a SINGLE batched WebGL stroke.
     * Eliminates dozens of redundant draw calls for grid and period separator lines.
     */
    public static drawVerticalLines(
        g: Graphics,
        xList: number[],
        y1: number,
        y2: number,
        options: StrokeOptions = {}
    ): void {
        if (xList.length === 0 || !Number.isFinite(y1) || !Number.isFinite(y2)) return;

        const width = options.width ?? 1;
        const color = options.color ?? 0xffffff;
        const alpha = options.alpha ?? 1;
        const style = options.style ?? 'solid';
        const dashLen = options.dashLength ?? (style === 'dotted' ? 2 : 6);
        const gapLen = options.gapLength ?? (style === 'dotted' ? 3 : 4);

        const minY = Math.min(y1, y2);
        const maxY = Math.max(y1, y2);
        const span = maxY - minY;
        if (span <= 0) return;

        const cycle = dashLen + gapLen;
        const useSolid = style === 'solid' || !Number.isFinite(cycle) || cycle <= 0 || dashLen <= 0 || span / cycle > MAX_DASH_SEGMENTS;
        let hasAny = false;

        if (useSolid) {
            for (let i = 0; i < xList.length; i++) {
                const x = xList[i];
                if (!Number.isFinite(x)) continue;
                g.moveTo(x, minY).lineTo(x, maxY);
                hasAny = true;
            }
        } else {
            for (let i = 0; i < xList.length; i++) {
                const x = xList[i];
                if (!Number.isFinite(x)) continue;
                let curY = minY;
                while (curY < maxY) {
                    const segEnd = Math.min(curY + dashLen, maxY);
                    g.moveTo(x, curY).lineTo(x, segEnd);
                    curY += cycle;
                }
                hasAny = true;
            }
        }

        if (!hasAny) return;
        g.stroke({
            color,
            width,
            alpha,
            cap: 'butt'
        });
    }

    /**
     * Draws multiple horizontal lines with the specified style in a SINGLE batched WebGL stroke.
     */
    public static drawHorizontalLines(
        g: Graphics,
        yList: number[],
        x1: number,
        x2: number,
        options: StrokeOptions = {}
    ): void {
        if (yList.length === 0 || !Number.isFinite(x1) || !Number.isFinite(x2)) return;

        const width = options.width ?? 1;
        const color = options.color ?? 0xffffff;
        const alpha = options.alpha ?? 1;
        const style = options.style ?? 'solid';
        const dashLen = options.dashLength ?? (style === 'dotted' ? 2 : 6);
        const gapLen = options.gapLength ?? (style === 'dotted' ? 3 : 4);

        const minX = Math.min(x1, x2);
        const maxX = Math.max(x1, x2);
        const span = maxX - minX;
        if (span <= 0) return;

        const cycle = dashLen + gapLen;
        const useSolid = style === 'solid' || !Number.isFinite(cycle) || cycle <= 0 || dashLen <= 0 || span / cycle > MAX_DASH_SEGMENTS;
        let hasAny = false;

        if (useSolid) {
            for (let i = 0; i < yList.length; i++) {
                const y = yList[i];
                if (!Number.isFinite(y)) continue;
                g.moveTo(minX, y).lineTo(maxX, y);
                hasAny = true;
            }
        } else {
            for (let i = 0; i < yList.length; i++) {
                const y = yList[i];
                if (!Number.isFinite(y)) continue;
                let curX = minX;
                while (curX < maxX) {
                    const segEnd = Math.min(curX + dashLen, maxX);
                    g.moveTo(curX, y).lineTo(segEnd, y);
                    curX += cycle;
                }
                hasAny = true;
            }
        }

        if (!hasAny) return;
        g.stroke({
            color,
            width,
            alpha,
            cap: 'butt'
        });
    }

    /**
     * Draws a line with the specified style (solid, dashed, dotted) on a PixiJS Graphics object.
     * Uses crisp butt caps and batched paths for high performance.
     */
    public static drawLine(
        g: Graphics,
        x1: number,
        y1: number,
        x2: number,
        y2: number,
        options: StrokeOptions = {}
    ): void {
        const width = options.width ?? 1;
        const color = options.color ?? 0xffffff;
        const alpha = options.alpha ?? 1;
        const style = options.style ?? 'solid';

        if (style === 'solid') {
            g.moveTo(x1, y1).lineTo(x2, y2).stroke({ color, width, alpha });
            return;
        }

        const dashLen = options.dashLength ?? (style === 'dotted' ? 2 : 6);
        const gapLen = options.gapLength ?? (style === 'dotted' ? 3 : 4);

        StrokeEngine.addDashedLinePath(g, x1, y1, x2, y2, style, dashLen, gapLen);

        g.stroke({
            color,
            width,
            alpha,
            cap: 'butt'
        });
    }
}