// SPDX-License-Identifier: Apache-2.0 AND BSD-3-Clause
// Contour tracing, convex hulls and integer polygon rasterization follow OpenCV.
// Copyright (C) 2000 Intel Corporation; Copyright (C) 2009 Willow Garage Inc.;
// Copyright (C) 2013 OpenCV Foundation; Copyright (C) 2015 Itseez Inc.
// See third-party/PaddleGeometry-NOTICE.txt for sources and license information.
import ClipperLib from 'clipper-lib';

export type DbPoint = { x: number; y: number };
/** Clockwise image-coordinate order: top left, top right, bottom right, bottom left. */
export type DbQuad = [DbPoint, DbPoint, DbPoint, DbPoint];
export type DbDetection = { points: DbQuad; score: number };
export type DbBox = DbDetection;
export type DbPostProcessOptions = {
    threshold?: number;
    boxThreshold?: number;
    unclipRatio?: number;
    maxCandidates?: number;
    paddedSource?: { width: number; height: number };
};
export type DbOptions = DbPostProcessOptions;
export type DbRectangle = { points: DbQuad; shortSide: number };

/**
 * PaddleX DBPostProcess's quad/fast path. There is no dilation or language/layout
 * heuristic here: RETR_LIST contours -> minimum rectangle -> polygon mean ->
 * Clipper round offset -> minimum rectangle -> source coordinates.
 *
 * Clipper uses the same integer coordinate convention as Pyclipper. Rectangle
 * calculations preserve OpenCV's hull order and float32 rotating-caliper ties.
 * Platform floating-point differences can still change a boundary pixel;
 * reference fixtures measure the supported geometry and score behavior.
 */
export function postProcessDb(
    probabilities: ArrayLike<number>, mapWidth: number, mapHeight: number,
    imageWidth: number, imageHeight: number, options: DbPostProcessOptions = {},
): DbDetection[] {
    for (const [name, value] of Object.entries({ mapWidth, mapHeight, imageWidth, imageHeight })) {
        if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
    }
    if (probabilities.length !== mapWidth * mapHeight) throw new Error('Probability map size does not match its dimensions.');
    // Undo the resize in padded coordinates, then clip to the actual snip.
    // Mapping a 32×32 padded detector plane directly to a 16×16 snip halves
    // both coordinates, cropping the top-left quarter of the original glyph.
    const projectionWidth = options.paddedSource?.width ?? imageWidth;
    const projectionHeight = options.paddedSource?.height ?? imageHeight;
    if (!Number.isSafeInteger(projectionWidth) || projectionWidth < imageWidth
        || !Number.isSafeInteger(projectionHeight) || projectionHeight < imageHeight) {
        throw new Error('Padded source dimensions must be integers covering the source image.');
    }
    const { threshold = 0.3, boxThreshold = 0.6, unclipRatio = 1.4, maxCandidates = 1000 } = options;
    for (const [name, value] of Object.entries({ threshold, boxThreshold })) {
        if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`${name} must be between 0 and 1.`);
    }
    if (!Number.isFinite(unclipRatio) || unclipRatio < 0) throw new Error('unclipRatio must be finite and nonnegative.');
    if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 0) throw new Error('maxCandidates must be a nonnegative integer.');
    // Threshold directly into the zero-bordered image used for tracing.
    const stride = mapWidth + 2;
    const image = new Int8Array(stride * (mapHeight + 2));
    let index = 0, hasForeground = false;
    for (let y = 1; y <= mapHeight; y += 1) {
        const row = y * stride + 1;
        for (let x = 0; x < mapWidth; x += 1, index += 1) {
            const value = probabilities[index];
            if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`Invalid probability at index ${index}.`);
            if (value > threshold) {
                image[row + x] = 1;
                hasForeground = true;
            }
        }
    }
    if (!maxCandidates || !hasForeground) return [];
    const contours = traceDbContours(image, mapWidth, mapHeight, maxCandidates);
    const detections: DbDetection[] = [];
    for (const contour of contours) {
        const rectangle = minimumAreaRectangle(contour);
        if (!rectangle || rectangle.shortSide < 3) continue;
        const score = scoreDbQuad(probabilities, mapWidth, mapHeight, rectangle.points);
        if (score < boxThreshold) continue;
        const expanded = unclipDbQuad(rectangle.points, unclipRatio);
        const box = minimumAreaRectangle(expanded);
        if (!box || box.shortSide < 5) continue;
        const points = box.points.map(({ x, y }) => ({
            x: Math.max(0, Math.min(imageWidth, roundToEven(x * projectionWidth / mapWidth))),
            y: Math.max(0, Math.min(imageHeight, roundToEven(y * projectionHeight / mapHeight))),
        })) as DbQuad;
        // DB's size checks are in probability-map pixels. Scaling/rounding to
        // a tiny source can still collapse a valid box to a point or line.
        // Reject only an unusable source crop; do not add the classic PaddleOCR
        // wrapper's separate three-source-pixel threshold to this PaddleX path.
        if (!hasUsableSourceCrop(points)) continue;
        detections.push({ points, score });
    }
    return detections;
}

function hasUsableSourceCrop(points: DbQuad): boolean {
    const rectangle = minimumAreaRectangle(points);
    if (!rectangle) return false;
    const edgeLength = (a: DbPoint, b: DbPoint): number => {
        // Same float32 edge norm and integer crop dimensions as CropByPolys.
        const f = Math.fround, dx = f(a.x - b.x), dy = f(a.y - b.y);
        return f(Math.sqrt(f(f(dx * dx) + f(dy * dy))));
    };
    const [a, b, c, d] = rectangle.points;
    return Math.trunc(Math.max(edgeLength(a, b), edgeLength(c, d))) > 0
        && Math.trunc(Math.max(edgeLength(a, d), edgeLength(b, c))) > 0;
}

/** RETR_LIST / CHAIN_APPROX_SIMPLE border following, including hole contours. */
export function findDbContours(bitmap: ArrayLike<number>, width: number, height: number): DbPoint[][] {
    const stride = width + 2;
    const image = new Int8Array(stride * (height + 2));
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) image[(y + 1) * stride + x + 1] = bitmap[y * width + x] ? 1 : 0;
    }
    return traceDbContours(image, width, height, Infinity);
}

function traceDbContours(image: Int8Array, width: number, height: number, maxCandidates: number): DbPoint[][] {
    const stride = width + 2;
    const directions = [1, 1 - stride, -stride, -1 - stride, -1, stride - 1, stride, stride + 1];
    const dx = [1, 1, 0, -1, -1, -1, 0, 1];
    const dy = [0, -1, -1, -1, 0, 1, 1, 1];
    const contours: DbPoint[][] = [];
    let nextContour = 0;
    for (let y = 1; y <= height; y += 1) {
        let previous = 0;
        for (let x = 1; x <= width + 1; x += 1) {
            const index = y * stride + x;
            let pixel = image[index];
            if (pixel === previous) continue;
            const outer = previous === 0 && pixel === 1;
            const hole = pixel === 0 && previous >= 1;
            if (outer || hole) {
                const start = index - (hole ? 1 : 0);
                const endDirection = hole ? 0 : 4;
                let direction = endDirection;
                let first: number;
                do {
                    direction = (direction - 1) & 7;
                    first = start + directions[direction];
                } while (!image[first] && direction !== endDirection);
                const points: DbPoint[] = [];
                let px = x - (hole ? 1 : 0) - 1;
                let py = y - 1;
                if (direction === endDirection) {
                    image[start] = -126;
                    points.push({ x: px, y: py });
                } else {
                    let current = start;
                    let previousDirection = direction ^ 4;
                    do {
                        const searchStart = direction;
                        let next: number;
                        do {
                            direction = (direction + 1) & 7;
                            next = current + directions[direction];
                        } while (!image[next]);
                        // OpenCV marks pixels on the right boundary to avoid
                        // discovering the same border again during the row scan.
                        if (direction > 0 && direction - 1 < searchStart) image[current] = -126;
                        else if (image[current] === 1) image[current] = 2;
                        if (direction !== previousDirection) points.push({ x: px, y: py });
                        previousDirection = direction;
                        px += dx[direction];
                        py += dy[direction];
                        if (next === start && current === first) break;
                        current = next;
                        direction = (direction + 4) & 7;
                    } while (true);
                }
                // RETR_LIST puts later discoveries first. Retain just the last
                // maxCandidates contours, including holes and tiny contours.
                contours[nextContour++] = points;
                if (nextContour === maxCandidates) nextContour = 0;
                pixel = image[index];
            }
            previous = pixel;
        }
    }
    if (nextContour && nextContour < contours.length) {
        return contours.slice(nextContour).concat(contours.slice(0, nextContour)).reverse();
    }
    return contours.reverse();
}

/** OpenCV convexHull(clockwise=false, returnPoints=true) for integer DB paths. */
export function convexDbHull(points: readonly DbPoint[]): DbPoint[] {
    if (!points.length) return [];
    // Keep duplicate indices: OpenCV breaks coordinate ties by input address,
    // then uses those indices to choose the hull's cyclic starting vertex.
    const sorted = points.map((point, index) => ({ ...point, index }))
        .sort((a, b) => a.x - b.x || a.y - b.y || a.index - b.index);
    const last = sorted.length - 1;
    if (sorted[0].x === sorted[last].x && sorted[0].y === sorted[last].y) return [points[0]];
    let minY = 0, maxY = 0;
    for (let i = 1; i <= last; i += 1) {
        if (sorted[i].y < sorted[minY].y) minY = i;
        if (sorted[i].y > sorted[maxY].y) maxY = i;
    }
    const sklansky = (start: number, end: number, ySign: number, convexitySign: number): number[] => {
        if (start === end || (sorted[start].x === sorted[end].x && sorted[start].y === sorted[end].y)) return [start];
        const step = end > start ? 1 : -1, afterEnd = end + step;
        let previous = start, current = start + step, next = current + step;
        const stack = [previous, current, next];
        let size = 3;
        while (next !== afterEnd) {
            const by = sorted[next].y - sorted[current].y;
            if (Math.sign(by) !== ySign) {
                const ax = sorted[current].x - sorted[previous].x;
                const ay = sorted[current].y - sorted[previous].y;
                const bx = sorted[next].x - sorted[current].x;
                if (Math.sign(ay * bx - ax * by) === convexitySign && (ax !== 0 || ay !== 0)) {
                    previous = current;
                    current = next;
                    next += step;
                    stack[size++] = next;
                } else if (previous === start) {
                    current = next;
                    stack[1] = current;
                    next += step;
                    stack[2] = next;
                } else {
                    stack[size - 2] = next;
                    current = previous;
                    previous = stack[size - 4];
                    size -= 1;
                }
            } else {
                next += step;
                stack[size - 1] = next;
            }
        }
        return stack.slice(0, size - 1);
    };
    // Counterclockwise output swaps the two upper stacks, but not the lower.
    const topLeft = sklansky(last, maxY, -1, -1);
    const topRight = sklansky(0, maxY, -1, 1);
    const hull = topLeft.slice(0, -1).concat(topRight.slice(1).reverse());
    const stop = topRight.length > 2 ? topRight[1] : topLeft.length > 2 ? topLeft[topLeft.length - 2] : -1;
    let bottomLeft = sklansky(0, minY, 1, -1), bottomRight = sklansky(last, minY, 1, 1);
    if (stop >= 0) {
        const check = bottomLeft.length > 2 ? bottomLeft[1]
            : bottomLeft.length + bottomRight.length > 2 ? bottomRight[2 - bottomLeft.length] : -1;
        if (check === stop || (check >= 0 && sorted[check].x === sorted[stop].x && sorted[check].y === sorted[stop].y)) {
            bottomLeft = bottomLeft.slice(0, 2);
            bottomRight = bottomRight.slice(0, 2);
        }
    }
    hull.push(...bottomLeft.slice(0, -1), ...bottomRight.slice(1).reverse());
    const indices = hull.map((index) => sorted[index].index);
    // Match OpenCV's optional monotonic-index rotation. An arbitrary rotation
    // changes which equal-area rectangle wins and can cross the DB score gate
    // after float32 coordinates are truncated to the integer polygon mask.
    if (indices.length >= 3) {
        let min = 0, max = 0, increases = 0;
        for (let i = 1; i < indices.length; i += 1) {
            increases += Number(indices[i - 1] < indices[i]);
            if (increases > 1 && increases <= i - 2) break;
            if (indices[i] < indices[min]) min = i;
            if (indices[i] > indices[max]) max = i;
        }
        const distance = Math.abs(max - min);
        if ((distance === 1 || distance === indices.length - 1) && (increases <= 1 || increases >= indices.length - 2)) {
            const ascending = (max + 1) % indices.length === min;
            const start = ascending ? min : max;
            const shifted = indices.slice(start).concat(indices.slice(0, start));
            if (start > 0 && shifted.slice(1).every((index, i) => ascending === (shifted[i] < index))) {
                return shifted.map((index) => points[index]);
            }
        }
    }
    return indices.map((index) => points[index]);
}

/** Float32 rotating calipers, following OpenCV minAreaRect/boxPoints. */
export function minimumAreaRectangle(points: readonly DbPoint[]): DbRectangle | null {
    const hull = convexDbHull(points);
    if (hull.length < 3) return null;
    const f = Math.fround;
    const vectors: DbPoint[] = [];
    const inverseLengths: number[] = [];
    let left = 0, right = 0, top = 0, bottom = 0;
    for (let index = 0; index < hull.length; index += 1) {
        const a = hull[index], b = hull[(index + 1) % hull.length];
        if (a.x < hull[left].x) left = index;
        if (a.x > hull[right].x) right = index;
        if (a.y > hull[top].y) top = index;
        if (a.y < hull[bottom].y) bottom = index;
        const dx = f(b.x - a.x), dy = f(b.y - a.y);
        vectors.push({ x: dx, y: dy });
        inverseLengths.push(f(1 / Math.hypot(dx, dy)));
    }
    const sequence = [bottom, right, top, left];
    let bestArea = Infinity;
    let best = { a: 1, b: 0, width: 0, height: 0, left, bottom };
    for (let index = 0; index < hull.length; index += 1) {
        const v0 = vectors[sequence[0]], v1 = vectors[sequence[1]];
        const v2 = vectors[sequence[2]], v3 = vectors[sequence[3]];
        const rotated = [v0, { x: v1.y, y: -v1.x }, { x: -v2.x, y: -v2.y }, { x: -v3.y, y: v3.x }];
        let main = 0;
        for (let side = 1; side < 4; side += 1) {
            if (f(f(rotated[side].y * rotated[main].x) - f(rotated[side].x * rotated[main].y)) < 0) main = side;
        }
        const lead = vectors[sequence[main]], length = inverseLengths[sequence[main]];
        const leadX = f(lead.x * length), leadY = f(lead.y * length);
        const a = [leadX, leadY, -leadX, -leadY][main];
        const b = [leadY, -leadX, -leadY, leadX][main];
        sequence[main] = (sequence[main] + 1) % hull.length;
        const width = f(f(f(hull[sequence[1]].x - hull[sequence[3]].x) * a) + f(f(hull[sequence[1]].y - hull[sequence[3]].y) * b));
        const height = f(f(-f(hull[sequence[2]].x - hull[sequence[0]].x) * b) + f(f(hull[sequence[2]].y - hull[sequence[0]].y) * a));
        const area = f(width * height);
        if (area <= bestArea) { bestArea = area; best = { a, b, width, height, left: sequence[3], bottom: sequence[0] }; }
    }
    const { a, b } = best;
    const c1 = f(f(a * hull[best.left].x) + f(b * hull[best.left].y));
    const c2 = f(f(-b * hull[best.bottom].x) + f(a * hull[best.bottom].y));
    const inverse = f(1 / f(f(a * a) + f(b * b)));
    const originX = f(f(f(c1 * a) - f(c2 * b)) * inverse);
    const originY = f(f(f(a * c2) - f(-b * c1)) * inverse);
    const v1x = f(a * best.width), v1y = f(b * best.width);
    const v2x = f(-b * best.height), v2y = f(a * best.height);
    const centerX = f(originX + f(f(v1x + v2x) * 0.5));
    const centerY = f(originY + f(f(v1y + v2y) * 0.5));
    let width = f(Math.hypot(v2x, v2y)), height = f(Math.hypot(v1x, v1y));
    let angle = -90;
    if (v1x === 0 && v1y > 0) [width, height] = [height, width];
    else angle = f(-Math.atan2(v1x, v1y) * 180 / Math.PI);
    const sine = f(f(Math.sin(angle * Math.PI / 180)) * 0.5);
    const cosine = f(f(Math.cos(angle * Math.PI / 180)) * 0.5);
    const p0 = { x: f(f(centerX - f(sine * height)) - f(cosine * width)), y: f(f(centerY + f(cosine * height)) - f(sine * width)) };
    const p1 = { x: f(f(centerX + f(sine * height)) - f(cosine * width)), y: f(f(centerY - f(cosine * height)) - f(sine * width)) };
    return {
        points: orderDbQuad([p0, p1, { x: f(2 * centerX - p0.x), y: f(2 * centerY - p0.y) }, { x: f(2 * centerX - p1.x), y: f(2 * centerY - p1.y) }]),
        shortSide: Math.min(width, height),
    };
}

export function orderDbQuad(points: DbQuad): DbQuad {
    const sorted = [...points].sort((a, b) => a.x - b.x);
    const left = sorted.slice(0, 2).sort((a, b) => a.y - b.y);
    const right = sorted.slice(2).sort((a, b) => a.y - b.y);
    return [left[0], right[0], right[1], left[1]];
}

export function unclipDbQuad(quad: DbQuad, ratio: number): DbPoint[] {
    let twiceArea = 0, perimeter = 0;
    for (let i = 0; i < quad.length; i += 1) {
        const a = quad[i], b = quad[(i + 1) % quad.length];
        twiceArea += a.x * b.y - b.x * a.y;
        perimeter += Math.hypot(a.x - b.x, a.y - b.y);
    }
    if (!perimeter) return [];
    // Pyclipper truncates float coordinates when converting the path to IntPoint.
    const path = quad.map(({ x, y }) => ({ X: Math.trunc(x), Y: Math.trunc(y) }));
    const offset = new ClipperLib.ClipperOffset();
    offset.AddPath(path, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
    const paths: ClipperLib.Paths = [];
    offset.Execute(paths, Math.abs(twiceArea) * 0.5 * ratio / perimeter);
    return paths.flat().map(({ X, Y }) => ({ x: X, y: Y }));
}

/** Mean over the integer-filled quadrilateral, including its background pixels. */
export function scoreDbQuad(probabilities: ArrayLike<number>, width: number, height: number, quad: DbQuad): number {
    const minX = Math.max(0, Math.min(width - 1, Math.floor(Math.min(...quad.map(({ x }) => x)))));
    const maxX = Math.max(0, Math.min(width - 1, Math.ceil(Math.max(...quad.map(({ x }) => x)))));
    const minY = Math.max(0, Math.min(height - 1, Math.floor(Math.min(...quad.map(({ y }) => y)))));
    const maxY = Math.max(0, Math.min(height - 1, Math.ceil(Math.max(...quad.map(({ y }) => y)))));
    const maskWidth = maxX - minX + 1, maskHeight = maxY - minY + 1;
    const polygon = quad.map(({ x, y }) => ({ x: Math.trunc(x - minX), y: Math.trunc(y - minY) }));
    const mask = fillIntegerPolygon(polygon, maskWidth, maskHeight);
    let total = 0, count = 0;
    for (let y = 0; y < maskHeight; y += 1) {
        for (let x = 0; x < maskWidth; x += 1) {
            if (!mask[y * maskWidth + x]) continue;
            total += probabilities[(y + minY) * width + x + minX];
            count += 1;
        }
    }
    return count ? total / count : 0;
}

/** OpenCV LINE_8 polygon filling: rasterized edges plus fixed-point scanlines. */
export function fillIntegerPolygon(points: readonly DbPoint[], width: number, height: number): Uint8Array {
    const mask = new Uint8Array(width * height);
    const fixedOne = 65536;
    const edges: { y0: number; y1: number; x: number; dx: number }[] = [];
    const put = (x: number, y: number) => { if (x >= 0 && x < width && y >= 0 && y < height) mask[y * width + x] = 1; };
    for (let i = 0; i < points.length; i += 1) {
        const originalA = points[i], originalB = points[(i + 1) % points.length];
        const clipped = clipIntegerLine(originalA, originalB, width, height);
        let a = clipped.a, b = clipped.b;
        // OpenCV LineIterator walks left-to-right, including half-slope ties.
        if (a.x > b.x) [a, b] = [b, a];
        const dx = b.x - a.x, dy = Math.abs(b.y - a.y), sy = b.y >= a.y ? 1 : -1;
        let x = a.x, y = a.y;
        if (clipped.visible && dx >= dy) {
            let error = dx - 2 * dy;
            for (let step = 0; step <= dx; step += 1) {
                put(x, y);
                if (error < 0) { y += sy; error += 2 * dx; }
                x += 1; error -= 2 * dy;
            }
        } else if (clipped.visible) {
            let error = dy - 2 * dx;
            for (let step = 0; step <= dy; step += 1) {
                put(x, y);
                if (error < 0) { x += 1; error += 2 * dy; }
                y += sy; error -= 2 * dx;
            }
        }
        if (originalA.y === originalB.y) continue;
        const clippedAy = clipped.a.y !== clipped.b.y ? clipped.a.y : originalA.y;
        const clippedBy = clipped.a.y !== clipped.b.y ? clipped.b.y : originalB.y;
        const edgeDelta = Math.trunc((clipped.b.x - clipped.a.x) * fixedOne / (clippedBy - clippedAy));
        edges.push(originalA.y < originalB.y
            ? { y0: originalA.y, y1: originalB.y, x: clipped.a.x * fixedOne + (originalA.y - clippedAy) * edgeDelta, dx: edgeDelta }
            : { y0: originalB.y, y1: originalA.y, x: clipped.b.x * fixedOne + (originalB.y - clippedBy) * edgeDelta, dx: edgeDelta });
    }
    for (let y = 0; y < height; y += 1) {
        const intersections = edges.filter((edge) => y >= edge.y0 && y < edge.y1)
            .map((edge) => edge.x + (y - edge.y0) * edge.dx).sort((a, b) => a - b);
        for (let i = 0; i + 1 < intersections.length; i += 2) {
            const x0 = Math.max(0, Math.ceil(intersections[i] / fixedOne));
            const x1 = Math.min(width - 1, Math.floor(intersections[i + 1] / fixedOne));
            if (x1 >= x0) mask.fill(1, y * width + x0, y * width + x1 + 1);
        }
    }
    return mask;
}

function clipIntegerLine(start: DbPoint, end: DbPoint, width: number, height: number): { a: DbPoint; b: DbPoint; visible: boolean } {
    const a = { ...start }, b = { ...end }, right = width - 1, bottom = height - 1;
    const flags = ({ x, y }: DbPoint) => Number(x < 0) + Number(x > right) * 2 + Number(y < 0) * 4 + Number(y > bottom) * 8;
    let first = flags(a), second = flags(b);
    if (!(first & second) && (first | second)) {
        if (first & 12) {
            const y = first < 8 ? 0 : bottom;
            a.x += Math.trunc((y - a.y) * (b.x - a.x) / (b.y - a.y));
            a.y = y; first = Number(a.x < 0) + Number(a.x > right) * 2;
        }
        if (second & 12) {
            const y = second < 8 ? 0 : bottom;
            b.x += Math.trunc((y - b.y) * (b.x - a.x) / (b.y - a.y));
            b.y = y; second = Number(b.x < 0) + Number(b.x > right) * 2;
        }
        if (!(first & second) && (first | second)) {
            if (first) {
                const x = first === 1 ? 0 : right;
                a.y += Math.trunc((x - a.x) * (b.y - a.y) / (b.x - a.x));
                a.x = x; first = 0;
            }
            if (second) {
                const x = second === 1 ? 0 : right;
                b.y += Math.trunc((x - b.x) * (b.y - a.y) / (b.x - a.x));
                b.x = x; second = 0;
            }
        }
    }
    return { a, b, visible: !(first | second) };
}

function roundToEven(value: number): number {
    const floor = Math.floor(value);
    return value - floor === 0.5 ? floor + (Math.abs(floor) % 2) : Math.round(value);
}
