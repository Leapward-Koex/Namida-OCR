import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const sourceDirectory = new URL('../src/background/ocr/', import.meta.url);
const compilationCache = new Map();

function loadModule(filename, imports = {}, globals = {}) {
    if (!compilationCache.has(filename)) {
        compilationCache.set(filename, ts.transpileModule(readFileSync(new URL(filename, sourceDirectory), 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
        }).outputText);
    }
    const context = vm.createContext({
        exports: {}, Float32Array, Uint8ClampedArray, Uint8Array,
        require(name) {
            assert.ok(name in imports, `Unexpected dependency ${name}: the Paddle pipeline must not use shared script-biased scoring or Tesseract inference`);
            return imports[name];
        },
        ...globals,
    });
    vm.runInContext(compilationCache.get(filename), context);
    return context.exports;
}

const modelPipeline = loadModule('PaddleModelPipeline.ts');
const contracts = loadModule('PaddleOnnxModelContract.ts');
const readingOrder = loadModule('PaddleReadingOrder.ts');
const retryPolicy = loadModule('PaddleCanvasRetry.ts', { './PaddleReadingOrder': readingOrder });
const PSM = { AUTO: '3', SINGLE_BLOCK: '6', SINGLE_BLOCK_VERT_TEXT: '5' };

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

async function flush() {
    for (let count = 0; count < 40; count += 1) await Promise.resolve();
}

function pixels(width = 64, height = 32, rgb = [255, 0, 64]) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let offset = 0; offset < data.length; offset += 4) data.set([...rgb, 255], offset);
    return { width, height, data };
}

function box(x = 5, y = 2, width = 40, height = 12, score = 0.9) {
    return { score, points: [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }] };
}

function plain(value) { return JSON.parse(JSON.stringify(value)); }

function harness({ origin = 'chrome-extension://local', disableWasmFallback = false } = {}) {
    const manifest = JSON.parse(readFileSync(new URL('../models/paddleocr/server/manifest.json', import.meta.url)));
    manifest.detector.limit_side_len = 32;
    manifest.detector.max_side_len = 64;
    const dictionary = ['A', '日', '臺', ' '];
    manifest.recognizer.output_classes = dictionary.length + 1;
    const h = {
        manifest, dictionary, events: [], fetches: [], inputs: [], outputs: [], geometryCalls: [], cropCalls: [],
        detectorPlans: [], recognizerPlans: [], initializations: [],
        detections: [box()], image: pixels(), crop: { ...pixels(32, 16), rotated: false },
        fetchFailures: [],
        status: { requestedGpu: true, state: 'ready', provider: 'webgpu', generation: 1,
            sessionKeys: [], successfulInferences: 0, wasmFallbackDisabled: false },
    };

    h.output = (dims, data = new Float32Array(dims.reduce((product, value) => product * value, 1))) => {
        const output = { type: 'float32', dims, data };
        h.outputs.push(output);
        return output;
    };
    h.recognizedOutput = (text = 'A 日', confidence = 0.9) => {
        // Separate repeated letters with blank, exactly as a CTC path can encode them.
        const classes = dictionary.length + 1;
        const indices = Array.from(text).flatMap(character => [dictionary.indexOf(character) + 1, 0]);
        if (indices.length === 0) indices.push(0);
        const data = new Float32Array(indices.length * classes);
        indices.forEach((selected, timestep) => {
            for (let index = 0; index < classes; index += 1) data[timestep * classes + index] = index === selected ? confidence : (1 - confidence) / (classes - 1);
        });
        return contracts.compactCtcOutput(h.output([1, indices.length, classes], data));
    };

    class FakeRuntime {
        async withRecognition(models, recognize) {
            assert.deepEqual(plain(models), [
                { key: 'detector', path: manifest.detector.model_path },
                { key: 'recognizer', path: manifest.recognizer.model_path, outputClasses: manifest.recognizer.output_classes },
            ]);
            h.events.push(`begin:${this.constructor.name}`);
            try { return await recognize(); }
            finally { h.events.push('end'); }
        }
        async initialize(models) {
            h.initializations.push(plain(models));
            for (const { key, path } of models) {
                h.events.push(`initialize:${key}`);
                assert.equal(path, manifest[key].model_path);
                if (!h.status.sessionKeys.includes(key)) h.status.sessionKeys.push(key);
            }
        }
        async run(key, path, input) {
            assert.equal(path, manifest[key].model_path);
            h.inputs.push(input);
            h.events.push(`inference:${key}`);
            h.status.state = 'running';
            const plan = h[`${key}Plans`].shift();
            const result = await (plan ? plan(input) : key === 'detector'
                ? h.output([1, 1, 4, 8], new Float32Array(32).fill(0.9)) : h.recognizedOutput());
            h.status.successfulInferences += 1;
            h.status.state = 'ready';
            return result;
        }
        getStatus() { return plain(h.status); }
        async retryGpu() { h.events.push('retryGpu'); h.status.generation += 1; }
        async setGpuEnabled(enabled) { h.events.push(`gpu:${enabled}`); h.status.requestedGpu = enabled; }
        async terminate() { h.events.push('terminate'); h.status.sessionKeys = []; }
    }

    const backendModule = loadModule('PaddleOnnxOcrBackend.ts', {
        'webextension-polyfill': { runtime: { getURL: path => `${origin}/${path}` } },
        'tesseract.js': { PSM },
        './PaddleOnnxRuntime': { PaddleOnnxRuntime: FakeRuntime },
        './PaddleFirefoxRuntime': { PaddleFirefoxRuntime: class FirefoxRuntime extends FakeRuntime {} },
        './PaddleOnnxModelContract': contracts,
        './PaddleModelPipeline': modelPipeline,
        './PaddleDbPostProcess': {
            postProcessDb(...args) {
                h.geometryCalls.push(args);
                assert.ok(h.outputs.some(output => output.data === args[0]), 'DB receives the worker output buffer');
                return h.detections;
            },
        },
        './PaddleCropGeometry': { rectifyTextLine(image, points) { h.cropCalls.push({ image, points }); return h.crop; } },
        './PaddleImage': {
            async decodePaddleImage(url) { h.events.push(`decode:${url}`); return h.image; },
            upscalePaddleImage(image) { h.events.push('upscale'); return pixels(image.width * 4, image.height * 4); },
            async encodePaddleImage() { h.events.push('encode'); return 'data:image/png;base64,crop'; },
        },
        './PaddleReadingOrder': readingOrder,
        './PaddleCanvasRetry': retryPolicy,
    }, {
        __NAMIDA_PADDLE_ONNX_DISABLE_WASM_FALLBACK__: disableWasmFallback,
        console: { debug() {}, warn() {} }, performance: { now: () => 100 },
        async fetch(url) {
            h.fetches.push(url);
            const failure = h.fetchFailures.shift();
            if (failure) return { ok: false, status: failure };
            return {
                ok: true,
                async json() { return manifest; },
                async text() { return `${dictionary.join('\n')}\n`; },
            };
        },
    });
    h.backend = new backendModule.PaddleOnnxOcrBackend();
    h.createBackend = () => new backendModule.PaddleOnnxOcrBackend();
    return h;
}

test('only the normal Firefox build uses the Firefox startup policy, including a first snip without preload', async () => {
    for (const [origin, strict, runtimeName] of [
        ['moz-extension://local', false, 'FirefoxRuntime'],
        ['moz-extension://local', true, 'FakeRuntime'],
        ['chrome-extension://local', false, 'FakeRuntime'],
    ]) {
        const h = harness({ origin, disableWasmFallback: strict });
        h.backend.setDebugEnabled(true);
        h.detections = [];
        await h.backend.recognize('data:image/png;base64,tiny', PSM.AUTO);
        assert.deepEqual(h.events.filter(s => s.startsWith('begin:') || s === 'end'), [`begin:${runtimeName}`, 'end']);
        assert.equal(h.events.filter(s => s === 'inference:detector').length, 2);
        assert.ok(h.events.indexOf(`begin:${runtimeName}`) < h.events.indexOf('inference:detector'));
        assert.ok(h.events.lastIndexOf('inference:detector') < h.events.indexOf('end'));
    }
});

test('runs one detector and one recognizer per detected line using real BGR/CTC contracts', async () => {
    const h = harness();
    h.detections = [box(5, 17), box(5, 2)];
    h.recognizerPlans.push(() => h.recognizedOutput('A 日'), () => h.recognizedOutput('臺 A'));
    assert.equal(await h.backend.recognize('data:image/png;base64,source', PSM.AUTO), 'A 日\n臺 A');
    assert.equal(h.events.filter(event => event === 'inference:detector').length, 1);
    assert.equal(h.events.filter(event => event === 'inference:recognizer').length, 2);
    assert.equal(h.geometryCalls.length, 1);
    const [, mapWidth, mapHeight, sourceWidth, sourceHeight, options] = h.geometryCalls[0];
    assert.deepEqual([mapWidth, mapHeight, sourceWidth, sourceHeight], [8, 4, 64, 32]);
    assert.deepEqual(plain(options), { threshold: 0.2, boxThreshold: 0.45, unclipRatio: 1.4, maxCandidates: 3000 });
    assert.equal(h.cropCalls[0].points, h.detections[1].points);
    assert.equal(h.inputs[1].dims[3], 320);
    assert.equal(h.inputs[1].data[0], Math.fround(64 / 127.5 - 1));
    assert.equal(h.inputs[1].data[96], 0, 'recognition padding must be normalized zero');
    assert.ok(!h.events.includes('encode'), 'debug image encoding is optional');
    assert.ok(h.fetches.every(url => url.startsWith('chrome-extension://local/libs/paddleocr/')));
});

test('detector passes padded and original bounds separately for tiny snips', async () => {
    const h = harness();
    h.image = pixels(40, 14);
    h.detections = [box(5, 4, 19, 10)];
    await h.backend.recognize('data:image/png;base64,tiny', PSM.AUTO);
    const [, , , width, height, options] = h.geometryCalls[0];
    assert.deepEqual([width, height], [40, 14]);
    assert.deepEqual(plain(options.paddedSource), { width: 40, height: 32 });
    assert.equal(h.cropCalls[0].image, h.image);
});

test('an ordinary blank crop returns empty text after one detector pass', async () => {
    const h = harness();
    h.image = pixels(96, 64);
    h.detections = [];
    h.backend.setDebugEnabled(true);
    assert.equal(await h.backend.recognize('data:image/png;base64,blank', PSM.AUTO), '');
    assert.equal(h.inputs.length, 1);
    assert.equal(h.cropCalls.length, 0);
    assert.equal(h.events.filter(event => event === 'inference:recognizer').length, 0);
    const snapshot = h.backend.getLastDebugSnapshot();
    assert.equal(snapshot.pipeline.detectorRuns, 1);
    assert.equal(snapshot.pipeline.recognitionRuns, 0);
    assert.deepEqual(plain(snapshot.pipeline.recovery), []);
    assert.equal(snapshot.candidates.selected, null);
    assert.equal(snapshot.fullCrop, null);
    assert.deepEqual(plain(snapshot.projectedGroups), []);
});

test('debug records quadrilaterals and calibrated confidence with raw multilingual text/spaces', async () => {
    const h = harness();
    h.backend.setDebugEnabled(true);
    h.crop.rotated = true;
    h.recognizerPlans.push(() => h.recognizedOutput(' 臺 A ', 0.8));
    const text = await h.backend.recognize('data:image/png;base64,colored', PSM.AUTO);
    assert.equal(text, ' 臺 A ');
    const snapshot = h.backend.getLastDebugSnapshot();
    assert.equal(snapshot.workingImageDataUrl, 'data:image/png;base64,colored');
    assert.equal(snapshot.schemaVersion, 2);
    assert.equal(snapshot.pipeline.acceleration.lastRecognitionProvider, 'webgpu');
    assert.equal(snapshot.candidates.selected.text, text);
    assert.ok(Math.abs(snapshot.candidates.selected.confidence - 80) < 1e-4);
    assert.equal(snapshot.candidates.fullCrop, null);
    assert.equal(snapshot.candidates.projected, null);
    const group = snapshot.detectedGroups[0];
    assert.equal(group.box.points, h.detections[0].points);
    assert.equal(group.box.averageScore, 0.9);
    assert.equal(group.attempts.length, 1);
    assert.equal(group.attempts[0].rotated, true);
    assert.equal(group.attempts[0].tokens[0].text, ' ');
    assert.ok(Math.abs(group.attempts[0].tokens[0].confidence - 0.8) < 1e-6);
    assert.deepEqual(plain(group.attempts[0].inputShape), [1, 3, 48, 320]);
    assert.equal(snapshot.pipeline.acceleration.provider, 'webgpu');
    assert.equal(snapshot.pipeline.acceleration.successfulInferences, 2);
    h.backend.setDebugEnabled(false);
    assert.equal(h.backend.getLastDebugSnapshot(), null);
});

test('a tiny empty crop gets exactly one Canvas retry, including when both passes are empty', async () => {
    for (const recovered of [false, true]) {
        const h = harness();
        h.detections = [];
        h.backend.setDebugEnabled(true);
        h.detectorPlans.push(() => h.output([1, 1, 4, 8]), () => {
            if (recovered) h.detections = [box()];
            return h.output([1, 1, 4, 8]);
        });
        const source = 'data:image/png;base64,source';
        assert.equal(await h.backend.recognize(source, PSM.AUTO), recovered ? 'A 日' : '');
        assert.equal(h.events.filter(event => event === 'upscale').length, 1);
        assert.equal(h.events.filter(event => event.startsWith('decode:')).length, 1);
        const snapshot = h.backend.getLastDebugSnapshot();
        assert.equal(snapshot.pipeline.detectorRuns, 2);
        assert.equal(snapshot.pipeline.recognitionRuns, recovered ? 1 : 0);
        assert.equal(snapshot.sourceImageDataUrl, recovered ? source : undefined);
        assert.equal(snapshot.workingImageDataUrl, recovered ? 'data:image/png;base64,crop' : source);
    }
});

test('a fragmented tiny strip keeps its original result unless the retry retains text and adds characters', async () => {
    for (const [alternative, expected] of [['A臺日', 'A臺日'], ['臺臺臺', 'A\n日'], ['', 'A\n日'], [null, 'A\n日']]) {
        const h = harness();
        h.image = pixels(32, 180);
        h.detections = [box(4, 2, 15, 35), box(4, 60, 15, 30)];
        h.detectorPlans.push(() => h.output([1, 1, 4, 8]), () => {
            if (alternative === null) throw new Error('retry failed');
            h.detections = [box(16, 8, 60, 352)];
            return h.output([1, 1, 4, 8]);
        });
        h.recognizerPlans.push(() => h.recognizedOutput('A'), () => h.recognizedOutput('日'), () => h.recognizedOutput(alternative));
        assert.equal(await h.backend.recognize('data:image/png;base64,strip', PSM.AUTO), expected);
        assert.equal(h.events.filter(event => event === 'upscale').length, 1);
        assert.equal(h.events.filter(event => event === 'inference:detector').length, 2);
        assert.ok(!h.events.includes('encode'), 'no debug PNG encoding during normal use');
    }
});

test('eligibility uses physical crop bounds, parallel line positions, and sparse recognition', () => {
    const line = (b, text) => ({ box: b, result: { text } });
    const columns = [line(box(2, 5, 12, 24), 'あい'), line(box(25, 7, 12, 24), 'うえ')];
    for (const [width, height] of [[48, 512], [512, 48]]) {
        assert.equal(retryPolicy.canvasRetryReason({ width, height }, [], 0), 'empty');
    }
    for (const [width, height] of [[49, 512], [48, 513], [300, 300]]) {
        assert.equal(retryPolicy.canvasRetryReason({ width, height }, [], 0), undefined);
    }
    assert.equal(retryPolicy.canvasRetryReason({ width: 40, height: 180 }, columns, 2), undefined);
    assert.equal(retryPolicy.canvasRetryReason({ width: 40, height: 180 }, columns, 3), 'incomplete');
    assert.equal(retryPolicy.canvasRetryReason({ width: 180, height: 40 }, [line(box(2, 5, 120, 10), 'AB')], 1), 'incomplete');
    assert.equal(retryPolicy.canvasRetryReason({ width: 180, height: 40 }, [line(box(2, 5, 10, 12), 'A')], 1), undefined);
    assert.equal(retryPolicy.canvasAddsText('テトさん結\nしよう', 'テトさん結婚しよう'), true);
    assert.equal(retryPolicy.canvasAddsText('大事な\nのは\nコハ', '大事なのはコンテンツだろ？'), true);
    assert.equal(retryPolicy.canvasAddsText('A\n日', 'A 日'), false);
    assert.equal(retryPolicy.canvasAddsText('𠮷𠮷', '𠮷𠮷野'), true);
});

test('a failed retry records the attempted model runs and preserves a usable native result', async () => {
    const h = harness();
    h.backend.setDebugEnabled(true);
    h.image = pixels(32, 180);
    h.detections = [box(4, 2, 15, 35), box(4, 60, 15, 30)];
    h.recognizerPlans.push(() => h.recognizedOutput('A'), () => h.recognizedOutput('日'),
        () => h.recognizedOutput('A'), () => { throw new Error('retry inference failed'); });
    assert.equal(await h.backend.recognize('data:image/png;base64,source', PSM.AUTO), 'A\n日');
    const { pipeline } = h.backend.getLastDebugSnapshot();
    assert.equal(pipeline.detectorRuns, 2);
    assert.equal(pipeline.recognitionRuns, 4);
    assert.deepEqual(plain(pipeline.recovery), ['canvas-4x:incomplete:failed']);
});

test('a retry inference error surfaces if native OCR yielded no text', async () => {
    const h = harness();
    h.detections = [];
    h.detectorPlans.push(() => h.output([1, 1, 4, 8]), () => { throw new Error('retry detector failed'); });
    await assert.rejects(h.backend.recognize('data:image/png;base64,source', PSM.AUTO), /retry detector failed/);
    assert.equal(h.events.filter(event => event === 'upscale').length, 1);
});

test('recognition threshold rejects a line in an ordinary crop after one attempt', async () => {
    const h = harness();
    h.image = pixels(96, 64);
    h.manifest.recognizer.score_threshold = 0.95;
    h.backend.setDebugEnabled(true);
    assert.equal(await h.backend.recognize('data:image/png;base64,low-confidence', PSM.AUTO), '');
    const snapshot = h.backend.getLastDebugSnapshot();
    assert.equal(snapshot.pipeline.recognitionRuns, 1);
    assert.equal(snapshot.detectedGroups[0].selectedCandidate, null);
    assert.equal(snapshot.detectedGroups[0].attempts[0].selected, false);
});

test('explicit horizontal/vertical segmentation affects ordering but never adds recognizer attempts', async () => {
    for (const [mode, firstX] of [[PSM.SINGLE_BLOCK, 5], [PSM.SINGLE_BLOCK_VERT_TEXT, 35]]) {
        const h = harness();
        h.detections = [box(5, 2, 10, 20), box(35, 2, 10, 20)];
        await h.backend.recognize('data:image/png;base64,directions', mode);
        assert.equal(h.cropCalls[0].points[0].x, firstX);
        assert.equal(h.inputs.length, 3);
    }
});

test('requests across instances complete in order before queued GPU changes and termination', async () => {
    const h = harness();
    const pending = deferred();
    h.detectorPlans.push(() => pending.promise);
    const first = h.backend.recognize('data:image/png;base64,first', PSM.AUTO);
    const second = h.createBackend().recognize('data:image/png;base64,second', PSM.AUTO);
    const gpu = h.backend.setGpuEnabled(false);
    const termination = h.backend.terminate();
    await flush();
    assert.equal(h.events.filter(event => event.startsWith('decode:')).length, 1);
    assert.ok(!h.events.includes('gpu:false'));
    assert.ok(!h.events.includes('terminate'));
    pending.resolve(h.output([1, 1, 4, 8]));
    assert.equal(await first, 'A 日');
    assert.equal(await second, 'A 日');
    await Promise.all([gpu, termination]);
    assert.ok(h.events.indexOf('gpu:false') > h.events.lastIndexOf('inference:recognizer'));
    assert.ok(h.events.indexOf('terminate') > h.events.indexOf('gpu:false'));
});

test('a failed worker inference does not poison subsequent queued requests', async () => {
    const h = harness();
    h.detectorPlans.push(async () => { throw new Error('inference failed'); });
    const failed = h.backend.recognize('data:image/png;base64,broken', PSM.AUTO);
    const next = h.backend.recognize('data:image/png;base64,valid', PSM.AUTO);
    await assert.rejects(failed, /inference failed/);
    assert.equal(await next, 'A 日');
});

test('malformed worker output fails explicitly before cropping and the next request still runs', async () => {
    const h = harness();
    h.detectorPlans.push(() => h.output([1, 2, 4, 8]));
    await assert.rejects(h.backend.recognize('data:image/png;base64,bad-shape', PSM.AUTO), /model contract mismatch/);
    assert.equal(h.cropCalls.length, 0);
    assert.equal(await h.backend.recognize('data:image/png;base64,valid', PSM.AUTO), 'A 日');
});

test('acceleration status is readable during OCR and retry waits for accepted requests', async () => {
    const h = harness();
    const inference = deferred();
    h.detectorPlans.push(() => inference.promise);
    const request = h.backend.recognize('data:image/png;base64,slow', PSM.AUTO);
    const retry = h.backend.retryGpu();
    await flush();
    const status = h.backend.getAccelerationStatus();
    assert.equal(status.state, 'running');
    assert.equal(status.provider, 'webgpu');
    assert.ok(!h.events.includes('retryGpu'));
    inference.resolve(h.output([1, 1, 4, 8]));
    assert.equal(await request, 'A 日');
    await retry;
    assert.ok(h.events.indexOf('retryGpu') > h.events.lastIndexOf('inference:recognizer'));
    assert.equal(h.backend.getAccelerationStatus().generation, 2);
    assert.equal(status.generation, 1, 'previous status is an independent snapshot');
});

test('failed local asset loading is retryable and init shares the subsequent cached assets', async () => {
    const h = harness();
    h.fetchFailures.push(503);
    await assert.rejects(h.backend.init(), /local PaddleOCR manifest: 503/);
    await h.backend.init();
    const fetchCount = h.fetches.length;
    await h.backend.init();
    assert.equal(h.fetches.length, fetchCount);
    assert.equal(h.inputs.length, 0);
    assert.deepEqual(h.initializations[0], [
        { key: 'detector', path: h.manifest.detector.model_path },
        { key: 'recognizer', path: h.manifest.recognizer.model_path, outputClasses: h.manifest.recognizer.output_classes },
    ]);
});

test('old RGB metadata is rejected before inference rather than silently using an incompatible contract', async () => {
    const h = harness();
    h.manifest.detector.channel_order = 'RGB';
    await assert.rejects(h.backend.recognize('data:image/png;base64,source', PSM.AUTO), /supported PP-OCRv6 inference contract/);
    assert.equal(h.inputs.length, 0);
});
