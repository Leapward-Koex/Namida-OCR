import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const nodeRequire = createRequire(import.meta.url);
function loadModule(name) {
    const source = readFileSync(new URL(`../src/background/ocr/${name}.ts`, import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
    const context = vm.createContext({ exports: {}, Uint8Array, Uint8ClampedArray, Float32Array, Int8Array, console,
        require(name) { return name.startsWith('./') ? loadModule(name.slice(2)) : nodeRequire(name); } });
    vm.runInContext(compiled, context);
    return context.exports;
}
const geometry = loadModule('PaddleDbPostProcess');
const reference = JSON.parse(readFileSync(new URL('./fixtures/paddle-geometry-reference.json', import.meta.url), 'utf8'));
const hullReference = JSON.parse(readFileSync(new URL('./fixtures/paddle-hull-reference.json', import.meta.url), 'utf8'));
const pointObjects = (points) => points.map(([x, y]) => ({ x, y }));
const pointPairs = (points) => JSON.parse(JSON.stringify(points.map(({ x, y }) => [x, y])));

test('convex hulls retain OpenCV cyclic order for permutations, duplicates and collinear edges', () => {
    assert.deepEqual(pointPairs(geometry.convexDbHull([])), []);
    for (const fixture of hullReference.hulls) {
        const points = pointObjects(fixture.points);
        assert.deepEqual(pointPairs(geometry.convexDbHull(points)), fixture.hull, fixture.name);
        const rectangle = geometry.minimumAreaRectangle(points);
        if (!fixture.rectangle) {
            assert.equal(rectangle, null, fixture.name);
            continue;
        }
        assert.ok(rectangle, fixture.name);
        const expected = fixture.rectangle;
        for (const [index, point] of rectangle.points.entries()) {
            assert.ok(Math.abs(point.x - expected.points[index][0]) < 1e-4, `${fixture.name}: box ${index} x`);
            assert.ok(Math.abs(point.y - expected.points[index][1]) < 1e-4, `${fixture.name}: box ${index} y`);
        }
        assert.ok(Math.abs(rectangle.shortSide - expected.shortSide) < 1e-4, `${fixture.name}: short side`);
    }
});

test('equal-area hull ordering preserves a region just above the bundled DB score threshold', () => {
    const fixture = hullReference.scoreBoundary;
    const probabilities = new Float32Array(fixture.width * fixture.height);
    for (const [y, start, end] of fixture.rowRuns) {
        probabilities.fill(fixture.probability, y * fixture.width + start, y * fixture.width + end);
    }
    const contours = geometry.findDbContours(probabilities.map((value) => Number(value > fixture.options.threshold)), fixture.width, fixture.height);
    assert.equal(contours.length, 1);
    assert.deepEqual(pointPairs(contours[0]), fixture.contour);
    assert.deepEqual(pointPairs(geometry.convexDbHull(contours[0])), fixture.hull);
    const rectangle = geometry.minimumAreaRectangle(contours[0]);
    // These exact float32 extents decide which integer pixels enter the mask.
    assert.deepEqual(pointPairs(rectangle.points), fixture.rectangle.points);
    const score = geometry.scoreDbQuad(probabilities, fixture.width, fixture.height, rectangle.points);
    assert.ok(Math.abs(score - fixture.score) < 1e-12);
    assert.ok(score > fixture.options.boxThreshold);
    const detections = geometry.postProcessDb(probabilities, fixture.width, fixture.height, fixture.width, fixture.height, fixture.options);
    assert.equal(detections.length, 1);
    assert.deepEqual(pointPairs(detections[0].points), fixture.detections[0].points);
    assert.ok(Math.abs(detections[0].score - fixture.detections[0].score) < 1e-12);
    assert.equal(geometry.postProcessDb(probabilities, fixture.width, fixture.height, fixture.width, fixture.height,
        { ...fixture.options, boxThreshold: .46 }).length, 0);
});

test('retrieves all external and hole contours in OpenCV RETR_LIST order on 50 seeded maps', () => {
    for (const fixture of reference.contours) {
        const actual = geometry.findDbContours(fixture.bitmap, fixture.width, fixture.height).map(pointPairs);
        assert.deepEqual(JSON.parse(JSON.stringify(actual)), fixture.contours, fixture.name);
    }
});

test('DB limits contours in reverse discovery order before rejecting tiny regions', () => {
    const width = 48, height = 160;
    const map = new Float32Array(width * height);
    for (let row = 0; row < 7; row += 1) {
        for (let y = row * 20 + 7; y < row * 20 + 17; y += 1) {
            map.fill(.9, y * width + 10, y * width + 31);
        }
    }
    // The last pixel is an eighth contour. It consumes the first candidate
    // but is too small to produce a detection.
    map[map.length - 1] = 1;
    for (let maxCandidates = 0; maxCandidates <= 9; maxCandidates += 1) {
        const boxes = geometry.postProcessDb(map, width, height, width, height, { maxCandidates });
        assert.deepEqual(Array.from(boxes, box => box.points[0].y),
            [123, 103, 83, 63, 43, 23, 3].slice(0, Math.max(0, maxCandidates - 1)), `limit ${maxCandidates}`);
    }
});

test('polygon scores use OpenCV LINE_8 edge filling including half-slope pixels', () => {
    for (const [index, fixture] of reference.polygons.entries()) {
        const actual = geometry.fillIntegerPolygon(pointObjects(fixture.points), fixture.width, fixture.height);
        assert.deepEqual([...actual], fixture.mask, `polygon ${index}`);
    }
});

test('round expansion uses the same quantized offset polygons as Pyclipper', () => {
    for (const fixture of reference.offsets) {
        const actual = geometry.unclipDbQuad(pointObjects(fixture.points), fixture.ratio);
        assert.deepEqual(pointPairs(actual), fixture.expanded);
    }
});

test('DB detections match OpenCV/Pyclipper geometry and polygon scores', () => {
    for (const fixture of reference.db) {
        const actual = geometry.postProcessDb(fixture.probabilities, fixture.width, fixture.height, fixture.imageWidth, fixture.imageHeight, fixture.options);
        assert.equal(actual.length, fixture.detections.length, `${fixture.name}: count`);
        for (const [index, detection] of actual.entries()) {
            const expected = fixture.detections[index];
            assert.deepEqual(pointPairs(detection.points), expected.points, `${fixture.name} box ${index}`);
            assert.ok(Math.abs(detection.score - expected.score) < 1e-7, `${fixture.name} score ${detection.score} vs ${expected.score}`);
        }
    }
});

test('tiny detections undo the padded resize, clip at the snip edges and discard padding-only regions', () => {
    const map = new Float32Array(32 * 32);
    for (let y = 4; y <= 19; y += 1) map.fill(.99, y * 32 + 4, y * 32 + 20);
    const detect = (width, height) => geometry.postProcessDb(map, 32, 32, width, height, {
        paddedSource: { width: Math.max(width, 32), height: Math.max(height, 32) },
        unclipRatio: 0,
    });
    assert.deepEqual(pointPairs(detect(16, 16)[0].points), [[4, 4], [16, 4], [16, 16], [4, 16]]);
    // A 40×14 crop became 40×32 before the detector's 32×32 stride resize.
    assert.deepEqual(pointPairs(detect(40, 14)[0].points), [[5, 4], [24, 4], [24, 14], [5, 14]]);
    assert.equal(detect(3, 16).length, 0);
    assert.equal(detect(16, 3).length, 0);
});

test('source-coordinate rounding drops collapsed crops without filtering usable small text', () => {
    const width = 32, height = 64;
    const probabilities = new Float32Array(width * height);
    for (let y = 8; y <= 20; y += 1) {
        for (let x = 2; x <= 8; x += 1) probabilities[y * width + x] = .99;
    }
    // The region easily passes DB's minimum-size checks in the probability map.
    assert.equal(geometry.postProcessDb(probabilities, width, height, width, height).length, 1);
    // Both x coordinates round to zero on this source, so no line can be warped.
    assert.equal(geometry.postProcessDb(probabilities, width, height, 1, 50).length, 0);
    // A genuine one-pixel-wide source crop remains usable. This is deliberately
    // not the classic PaddleOCR wrapper's additional <=3-pixel filtering rule.
    const narrow = geometry.postProcessDb(probabilities, width, height, 2, 50);
    assert.equal(narrow.length, 1);
    const image = { width: 2, height: 50, data: new Uint8ClampedArray(2 * 50 * 4) };
    const crop = crops.rectifyTextLine(image, narrow[0].points);
    assert.ok(crop.width >= 1 && crop.height >= 1);
});

test('invalid maps/configuration fail before contour processing', () => {
    const run = (data, width = 2, height = 2, options = {}) => geometry.postProcessDb(data, width, height, width, height, options);
    assert.throws(() => run([.5]), /size does not match/);
    assert.throws(() => run([], 0), /positive integer/);
    assert.throws(() => run([0, NaN, 0, 0]), /Invalid probability/);
    assert.throws(() => run([0, 0, 0, 0], 2, 2, { threshold: -1 }), /between 0 and 1/);
    assert.throws(() => run([0, 0, 0, 0], 2, 2, { maxCandidates: 1.5 }), /nonnegative integer/);
    assert.throws(() => run([0, 0, 0, 0], 2, 2, { unclipRatio: Infinity }), /finite and nonnegative/);
    assert.throws(() => run([0, 0, 0, 0], 2, 2, { paddedSource: { width: 1, height: 32 } }), /covering/);
    assert.equal(run([0, 0, 0, 0]).length, 0);
});

const crops = loadModule('PaddleCropGeometry');
const sourceImage = { ...reference.cropImage, data: new Uint8ClampedArray(reference.cropImage.data) };
test('integer samples copy exact RGBA channels with border replication and CCW rotation', () => {
    const a = [0, 255, 0, 1], b = [255, 0, 255, 0], c = [11, 22, 33, 44], d = [55, 66, 77, 88];
    const image = { width: 2, height: 2, data: new Uint8Array([...a, ...b, ...c, ...d]) };
    const wide = crops.warpTextQuad(image, pointObjects([[-1, 0], [3, 0], [3, 2], [-1, 2]]));
    assert.equal(wide.rotated, false);
    assert.deepEqual([...wide.data], [a, a, b, b, c, c, d, d].flat());
    const tall = crops.warpTextQuad(image, pointObjects([[0, -1], [2, -1], [2, 3], [0, 3]]));
    assert.equal(tall.rotated, true);
    assert.deepEqual([...tall.data], [b, b, d, d, a, a, c, c].flat());
});

test('cubic perspective crops match OpenCV BORDER_REPLICATE and CCW rotation', () => {
    for (const fixture of reference.crops) {
        const actual = crops.warpTextQuad(sourceImage, pointObjects(fixture.quad));
        const expected = fixture.direct;
        assert.equal(actual.width, expected.width, `${fixture.name}: width`);
        assert.equal(actual.height, expected.height, `${fixture.name}: height`);
        assert.equal(actual.rotated, expected.rotated, `${fixture.name}: rotation`);
        const errors = [...actual.data].map((value, i) => Math.abs(value - expected.data[i]));
        assert.ok(Math.max(...errors) <= 1, `${fixture.name}: max error ${Math.max(...errors)}`);
        assert.ok(errors.reduce((sum, value) => sum + value, 0) / errors.length < .02, `${fixture.name}: mean error`);
    }
});

test('rounded detector quadrilaterals are refitted before line rectification', () => {
    for (const fixture of reference.crops) {
        const actual = crops.rectifyTextLine(sourceImage, pointObjects(fixture.quad));
        const expected = fixture.refitted;
        assert.equal(actual.width, expected.width, `${fixture.name}: width`);
        assert.equal(actual.height, expected.height, `${fixture.name}: height`);
        assert.equal(actual.rotated, expected.rotated, `${fixture.name}: rotation`);
        const errors = [...actual.data].map((value, i) => Math.abs(value - expected.data[i]));
        assert.ok(Math.max(...errors) <= 1, `${fixture.name}: max error ${Math.max(...errors)}`);
        assert.ok(errors.reduce((sum, value) => sum + value, 0) / errors.length < .02, `${fixture.name}: mean error`);
    }
});

test('invalid and degenerate crops fail with a geometry error', () => {
    assert.throws(() => crops.rectifyTextLine(sourceImage, pointObjects([[1, 1], [2, 2], [3, 3], [4, 4]])), /degenerate/);
    assert.throws(() => crops.warpTextQuad(sourceImage, pointObjects([[NaN, 1], [2, 2], [3, 3], [4, 4]])), /four finite points/);
    assert.throws(() => crops.warpTextQuad({ ...sourceImage, data: [] }, pointObjects([[1, 1], [8, 1], [8, 8], [1, 8]])), /Invalid RGBA/);
});
