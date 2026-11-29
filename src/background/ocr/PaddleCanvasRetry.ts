import type { DbBox } from './PaddleDbPostProcess';
import type { CtcResult, RgbaImage } from './PaddleModelPipeline';
import { regionBounds } from './PaddleReadingOrder';

export type PaddleLine = { box: DbBox; result: CtcResult };

export function canvasRetryReason(image: RgbaImage, lines: PaddleLine[], detected: number): 'empty' | 'incomplete' | undefined {
    const short = Math.min(image.width, image.height);
    const long = Math.max(image.width, image.height);
    // One recognizer input height across, with a cap on the cost of a second pass.
    if (short > 48 || long > 512) return;
    if (!lines.some(line => line.result.text.trim())) return 'empty';
    if (lines.length < detected) return 'incomplete';
    if (long < 3 * short) return;

    // In a thin strip, a single row/column can be detected as several pieces.
    // Distinct parallel rows/columns have separate positions on the short axis.
    const vertical = image.height > image.width;
    const spans = lines.map(({ box }) => {
        const b = regionBounds(box);
        return vertical ? { start: b.left, end: b.right } : { start: b.top, end: b.bottom };
    });
    for (let i = 1; i < spans.length; i++) {
        const span = spans[i];
        for (let j = 0; j < i; j++) {
            const other = spans[j];
            const overlap = Math.min(other.end, span.end) - Math.max(other.start, span.start);
            const narrower = Math.min(other.end - other.start, span.end - span.start);
            if (overlap >= narrower / 2) return 'incomplete';
        }
    }
    // A long detected line that emitted very few characters can also be truncated.
    if (lines.some(({ box, result }) => {
        const b = regionBounds(box);
        const length = vertical ? b.height : b.width;
        const thickness = vertical ? b.width : b.height;
        return thickness > 0 && length > 2 * thickness * Array.from(result.text.trim()).length;
    })) return 'incomplete';
}

export function canvasAddsText(native: string, canvas: string): boolean {
    const original = Array.from(native.replace(/\s/gu, ''));
    const retry = Array.from(canvas.replace(/\s/gu, ''));
    if (retry.length <= original.length) return false;
    if (!original.length) return true;

    // Count original characters still present in order. Insertions in the middle
    // and corrections to a few broken glyphs are common on a successful retry.
    const common = new Uint32Array(retry.length + 1);
    for (const character of original) {
        let diagonal = 0;
        for (let j = 1; j <= retry.length; j++) {
            const above = common[j];
            common[j] = character === retry[j - 1] ? diagonal + 1 : Math.max(above, common[j - 1]);
            diagonal = above;
        }
    }
    return common[retry.length] >= original.length * 0.75;
}
