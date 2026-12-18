import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const compiled = ts.transpileModule(readFileSync(new URL('../src/paddle-worker/worker.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const contract = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/background/ocr/PaddleOnnxModelContract.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: contract, Float32Array });

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

async function flush() {
    await new Promise(setImmediate);
}

function tensor(data = new Float32Array([0.25, 0.75]), dims = [1, 1, 1, 2], type = 'float32') {
    return { type, data, dims, disposals: 0, dispose() { this.disposals += 1; this.data.fill(0); } };
}

function input(height = 2, width = 2) {
    return { data: new Float32Array(3 * height * width).fill(0.5), dims: [1, 3, height, width] };
}

function session(overrides = {}) {
    return {
        inputNames: ['x'], outputNames: ['output'],
        inputMetadata: [{ name: 'x', isTensor: true, type: 'float32', shape: ['batch', 3, 'height', 'width'] }],
        releases: 0, async release() { this.releases += 1; },
        async run() { return { output: tensor() }; },
        ...overrides,
    };
}

function harness({
    gpu = true, adapter = { info: { vendor: 'example', architecture: 'test', isFallbackAdapter: false } },
    origin = 'chrome-extension://local', online = true, warmPipelines,
} = {}) {
    const posted = [], creations = [], fetched = [], inputs = [], createPlans = [], fetchPlans = [], xhrRequests = [], xhrPlans = [];
    const lost = deferred();
    const device = { lost: lost.promise };
    let requestId = 0, adapterRequests = 0;
    const scope = {
        location: { href: `${origin}/paddle-worker.js` },
        navigator: gpu ? { gpu: { async requestAdapter(options) { adapterRequests += 1; assert.equal(options.powerPreference, 'high-performance'); return adapter; } } } : {},
        onmessage: null,
        async fetch(url) {
            fetched.push(url);
            return fetchPlans.length ? fetchPlans.shift()(url) : { ok: true, async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; } };
        },
        postMessage(message, transfer = []) {
            posted.push({ message: structuredClone(message, { transfer }), transfers: transfer.length });
        },
    };
    scope.navigator.onLine = online;
    const ort = {
        env: { wasm: {}, webgpu: { device } },
        Tensor: class {
            constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; this.disposals = 0; inputs.push(this); }
            dispose() { this.disposals += 1; }
        },
        InferenceSession: {
            async create(bytes, options) {
                creations.push({ bytes, options });
                return createPlans.length ? createPlans.shift()(bytes, options) : session();
            },
        },
    };
    const context = vm.createContext({
        exports: {}, URL, Float32Array, Uint8Array, ArrayBuffer, Error,
        require(name) {
            assert.equal(name, '../background/ocr/PaddleOnnxModelContract');
            return contract;
        },
        XMLHttpRequest: class {
            status = 200;
            response = new Uint8Array([4, 5, 6]).buffer;
            open(method, url) { assert.equal(method, 'GET'); xhrRequests.push(url); }
            send() {
                assert.equal(this.responseType, 'arraybuffer');
                queueMicrotask(() => xhrPlans.length ? xhrPlans.shift()(this) : this.onload());
            }
        },
    });
    vm.runInContext(compiled, context);
    context.exports.installPaddleWorker(scope, ort, warmPipelines);
    function send(request) {
        const id = ++requestId;
        scope.onmessage({ data: { ...request, id } });
        return id;
    }
    const initialize = (provider = 'wasm', models = []) => send({
        type: 'init', provider, models,
        runtimeBaseUrl: `${origin}/libs/onnxruntime/`, modelBaseUrl: `${origin}/libs/paddleocr/`,
    });
    const run = (overrides = {}) => send({ type: 'run', key: 'detector', modelPath: 'detection/model.onnx', input: input(), ...overrides });
    function response(id) {
        const found = posted.find(item => item.message.id === id);
        assert.ok(found, `Expected worker response ${id}; got ${JSON.stringify(posted)}`);
        return found.message;
    }
    return { scope, ort, posted, creations, fetched, inputs, createPlans, fetchPlans, xhrRequests, xhrPlans,
        lost, device, send, initialize, run, response,
        get adapterRequests() { return adapterRequests; } };
}

test('Firefox Work Offline falls back to a packaged model read and caches the resulting session', async () => {
    const h = harness({ origin: 'moz-extension://local', online: false });
    h.fetchPlans.push(() => { throw new TypeError('NetworkError when attempting to fetch resource.'); });
    const init = h.initialize('wasm', [{ key: 'detector', path: 'detection/model.onnx' }]);
    const run = h.run();
    await flush();
    assert.equal(h.response(init).type, 'initialized');
    assert.equal(h.response(run).type, 'result');
    assert.deepEqual(h.xhrRequests, ['moz-extension://local/libs/paddleocr/detection/model.onnx']);
    assert.deepEqual(h.fetched, h.xhrRequests);
    assert.deepEqual(h.creations.map(({ bytes }) => [...bytes]), [[4, 5, 6]]);
});

test('an unreadable Firefox offline model still reports a model load failure and can retry', async () => {
    const h = harness({ origin: 'moz-extension://local', online: false });
    h.fetchPlans.push(...Array.from({ length: 2 }, () => () => { throw new TypeError('Offline'); }));
    h.xhrPlans.push(request => { request.status = 404; request.onload(); });
    h.initialize();
    const first = h.run();
    const second = h.run();
    await flush();
    assert.equal(h.response(first).error.kind, 'model');
    assert.match(h.response(first).error.message, /HTTP 404/);
    assert.equal(h.response(second).type, 'result');
    assert.equal(h.creations.length, 1);
});

test('model fetch failures in Chromium or online Firefox keep their original error', async () => {
    for (const options of [{ online: false }, { origin: 'moz-extension://local' }]) {
        const h = harness(options);
        h.fetchPlans.push(() => { throw new TypeError('Original fetch error'); });
        h.initialize();
        const run = h.run();
        await flush();
        assert.equal(h.response(run).error.kind, 'model');
        assert.match(h.response(run).error.message, /Original fetch error/);
        assert.deepEqual(h.xhrRequests, []);
    }
});

test('Chromium configures extension-local JSEP assets and one WASM thread without touching WebGPU', async () => {
    const h = harness();
    const id = h.initialize();
    await flush();
    assert.equal(h.response(id).type, 'initialized');
    assert.equal(h.response(id).diagnostics.provider, 'wasm');
    assert.equal(h.ort.env.wasm.proxy, false);
    assert.equal(h.ort.env.wasm.numThreads, 1);
    assert.equal(h.ort.env.wasm.wasmPaths.mjs, 'chrome-extension://local/libs/onnxruntime/ort-wasm-simd-threaded.jsep.mjs');
    assert.equal(h.ort.env.wasm.wasmPaths.wasm, 'chrome-extension://local/libs/onnxruntime/ort-wasm-simd-threaded.jsep.wasm');
    assert.equal(h.adapterRequests, 0);
    assert.equal(h.creations.length, 0);
});

const firefoxModels = [
    { key: 'detector', path: 'detection/model.onnx' },
    { key: 'recognizer', path: 'recognition/model.onnx' },
];

for (const provider of ['wasm', 'webgpu']) {
    test(`Firefox ${provider} overlaps offline reads but serializes ORT startup and reuses both sessions`, async () => {
        const h = harness({ origin: 'moz-extension://local', online: false });
        const detector = deferred();
        h.fetchPlans.push(...firefoxModels.map(() => () => { throw new TypeError('Offline'); }));
        h.createPlans.push(() => detector.promise);
        const init = h.initialize(provider, firefoxModels);
        const repeat = h.initialize(provider, firefoxModels);
        await flush();
        const prefix = 'moz-extension://local/libs/onnxruntime/ort-wasm-simd-threaded' + (provider === 'webgpu' ? '.jsep' : '');
        assert.equal(h.ort.env.wasm.wasmPaths.mjs, prefix + '.mjs');
        assert.equal(h.ort.env.wasm.wasmPaths.wasm, prefix + '.wasm');
        assert.equal(h.adapterRequests, provider === 'webgpu' ? 1 : 0);
        assert.deepEqual(h.xhrRequests, firefoxModels.map(m => 'moz-extension://local/libs/paddleocr/' + m.path));
        assert.equal(h.creations.length, 1);
        assert.equal(h.posted.length, 0);
        detector.resolve(session());
        await flush();
        for (const id of [init, repeat]) assert.deepEqual(h.response(id).diagnostics.sessionKeys, ['detector', 'recognizer']);
        assert.equal(h.creations.length, 2);
        assert.equal(h.fetched.length, 2);
    });
}

test('an early Firefox recognizer read failure drains detector creation before retrying only the missing session', async () => {
    const h = harness({ origin: 'moz-extension://local' });
    const detector = deferred();
    h.createPlans.push(() => detector.promise);
    h.fetchPlans.push(() => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) }),
        () => { throw new TypeError('unreadable recognizer'); });
    const init = h.initialize('wasm', firefoxModels);
    const retry = h.initialize('wasm', firefoxModels);
    await flush();
    assert.equal(h.posted.length, 0);
    assert.equal(h.fetched.length, 2);
    detector.resolve(session());
    await flush();
    assert.equal(h.response(init).error.kind, 'model');
    assert.match(h.response(init).error.message, /unreadable recognizer/);
    assert.deepEqual(h.response(retry).diagnostics.sessionKeys, ['detector', 'recognizer']);
    assert.equal(h.fetched.length, 3);
    assert.equal(h.fetched[2], h.fetched[1]);
    assert.equal(h.creations.length, 2);
});

test('a failed Firefox detector prevents recognizer creation and a second path must still be local', async () => {
    const h = harness({ origin: 'moz-extension://local' });
    h.createPlans.push(() => { throw new Error('invalid protobuf'); });
    const failed = h.initialize('webgpu', firefoxModels);
    await flush();
    assert.equal(h.response(failed).error.kind, 'model');
    assert.match(h.response(failed).error.message, /detector/);
    assert.equal(h.creations.length, 1);
    const remote = h.initialize('webgpu', [firefoxModels[0], { key: 'recognizer', path: 'https://cdn.invalid/model.onnx' }]);
    await flush();
    assert.equal(h.response(remote).error.kind, 'input');
    assert.equal(h.fetched.length, 3);
    assert.ok(h.fetched.every(url => url.startsWith('moz-extension://local/libs/paddleocr/')));
});

test('repeated matching initialization adds cached models and rejects contradictory providers', async () => {
    const h = harness();
    h.initialize('webgpu', [{ key: 'detector', path: 'detection/model.onnx' }]);
    const repeat = h.initialize('webgpu', [
        { key: 'detector', path: 'detection/model.onnx' }, { key: 'recognizer', path: 'recognition/model.onnx' },
    ]);
    const changed = h.initialize('wasm');
    await flush();
    assert.equal(h.response(repeat).type, 'initialized');
    assert.deepEqual(h.response(repeat).diagnostics.sessionKeys, ['detector', 'recognizer']);
    assert.equal(h.creations.length, 2);
    assert.equal(h.adapterRequests, 1);
    assert.equal(h.creations[0].options.executionProviders[0].name, 'webgpu');
    assert.equal(h.ort.env.webgpu.adapter.info.vendor, 'example');
    assert.equal(h.response(changed).error.kind, 'input');
});

test('pipeline warmup runs once on the actual device before inference with or without preload', async () => {
    const models = [{ key: 'detector', path: 'detection/model.onnx' }, { key: 'recognizer', path: 'recognition/model.onnx' }];
    for (const preload of [true, false]) {
        const gate = deferred();
        const calls = [];
        const h = harness({ warmPipelines: async (device, url) => {
            calls.push([device, url, h.creations.length]);
            await gate.promise;
        } });
        const init = h.initialize('webgpu', preload ? models : models.slice(0, 1));
        const run = h.run();
        const repeat = h.initialize('webgpu', models);
        await flush();
        assert.deepEqual(calls, [[h.device, 'chrome-extension://local/libs/paddleocr/webgpu-programs.json', 1]]);
        assert.equal(h.fetched.length, preload ? 2 : 1);
        assert.equal(h.creations.length, 1);
        assert.equal(h.inputs.length, 0);
        gate.resolve();
        await flush();
        assert.equal(h.response(init).diagnostics.successfulInferences, 0);
        assert.equal(h.response(run).type, 'result');
        assert.equal(h.response(repeat).diagnostics.successfulInferences, 1);
        assert.equal(calls.length, 1);
        assert.equal(h.creations.length, 2);
    }
});

test('CPU initialization skips optional GPU pipeline preparation', async () => {
    const h = harness({ warmPipelines: async () => assert.fail('unexpected CPU warmup') });
    const init = h.initialize('wasm', [{ key: 'detector', path: 'detection/model.onnx' }]);
    await flush();
    assert.equal(h.response(init).type, 'initialized');
});

test('an unreadable recognizer drains compilation before servicing the next command', async () => {
    const gate = deferred();
    const h = harness({ warmPipelines: () => gate.promise });
    h.fetchPlans.push(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(2) }),
        async () => ({ ok: false, status: 404 }));
    const init = h.initialize('webgpu', [
        { key: 'detector', path: 'detection/model.onnx' }, { key: 'recognizer', path: 'recognition/model.onnx' },
    ]);
    const run = h.run();
    await flush();
    assert.equal(h.fetched.length, 2);
    assert.equal(h.posted.length, 0);
    assert.equal(h.inputs.length, 0);
    gate.resolve();
    await flush();
    assert.equal(h.response(init).error.kind, 'model');
    assert.equal(h.response(run).type, 'result');
    assert.equal(h.creations.length, 1);
});

test('optional compilation failure preserves the detector unless its device was lost', async () => {
    for (const loseDevice of [false, true]) {
        const h = harness({ warmPipelines: async () => {
            if (loseDevice) h.lost.resolve({ reason: 'destroyed' });
            throw new Error('pipeline rejected');
        } });
        const detector = session();
        h.createPlans.push(() => detector);
        const init = h.initialize('webgpu', [{ key: 'detector', path: 'detection/model.onnx' }]);
        const run = h.run();
        await flush();
        if (loseDevice) {
            assert.equal(h.response(init).error.kind, 'device-lost');
            assert.equal(h.response(run).error.kind, 'device-lost');
            assert.equal(h.posted.filter(r => r.message.type === 'fatal').length, 1);
        } else {
            assert.equal(h.response(init).type, 'initialized');
            assert.equal(h.response(run).type, 'result');
            assert.equal(detector.releases, 0);
        }
    }
});

test('both models use full graph optimizations and the default provider layout in every browser', async () => {
    for (const origin of ['moz-extension://local', 'chrome-extension://local']) {
        for (const provider of ['webgpu', 'wasm']) {
            const h = harness({ origin });
            const id = h.initialize(provider, [
                { key: 'detector', path: 'detection/model.onnx' },
                { key: 'recognizer', path: 'recognition/model.onnx' },
            ]);
            await flush();
            assert.equal(h.response(id).type, 'initialized');
            assert.equal(h.creations.length, 2);
            for (const { options } of h.creations) {
                assert.equal(options.executionProviders[0].name, provider);
                assert.equal(options.executionProviders[0].preferredLayout, undefined);
                assert.equal(options.graphOptimizationLevel, 'all');
            }
        }
    }
});

test('null, absent, and software adapters fail before model loading', async () => {
    for (const options of [{ gpu: false }, { adapter: null }, { adapter: { isFallbackAdapter: true } },
        { adapter: { info: { isFallbackAdapter: true } } }, { adapter: { info: { description: 'Google SwiftShader' } } }]) {
        const h = harness(options);
        const id = h.initialize('webgpu', [{ key: 'detector', path: 'detection/model.onnx' }]);
        await flush();
        assert.equal(h.response(id).error.kind, 'provider');
        assert.equal(h.fetched.length, 0);
    }
});

test('rejects remote assets, another extension, path traversal, and mismatched cached model keys', async () => {
    const h = harness();
    const remote = h.send({ type: 'init', provider: 'wasm', runtimeBaseUrl: 'https://cdn.invalid/', modelBaseUrl: 'chrome-extension://local/libs/paddleocr/' });
    h.initialize();
    const ids = ['https://cdn.invalid/model.onnx', 'chrome-extension://another/libs/paddleocr/model.onnx', '../model.onnx',
        'detection/%2f..%2fmodel.onnx', 'model.onnx?remote=true'].map(modelPath => h.run({ modelPath }));
    const valid = h.run();
    const conflict = h.run({ modelPath: 'recognition/model.onnx' });
    await flush();
    for (const id of [remote, ...ids, conflict]) assert.equal(h.response(id).error.kind, 'input');
    assert.equal(h.response(valid).type, 'result');
    assert.deepEqual(h.fetched, ['chrome-extension://local/libs/paddleocr/detection/model.onnx']);
});

test('accepts full extension-local model URLs and copies output before disposing every tensor', async () => {
    const h = harness();
    const first = tensor(), second = tensor(new Float32Array([0.1]), [1]);
    h.createPlans.push(() => session({ async run(feeds) {
        assert.equal(feeds.x, h.inputs[0]);
        return { output: first, auxiliary: second, sameTensorAlias: second };
    } }));
    h.initialize();
    const id = h.run({ modelPath: 'chrome-extension://local/libs/paddleocr/detection/model.onnx' });
    await flush();
    const result = h.response(id);
    assert.equal(result.type, 'result');
    assert.deepEqual([...result.output.data], [0.25, 0.75]);
    assert.deepEqual(result.output.dims, [1, 1, 1, 2]);
    assert.equal(result.output.type, 'float32');
    assert.equal(first.disposals, 1);
    assert.equal(second.disposals, 1);
    assert.equal(h.inputs[0].disposals, 1);
    assert.deepEqual([...first.data], [0, 0]);
    assert.equal(h.posted.find(item => item.message.id === id).transfers, 1);
    assert.equal(result.diagnostics.successfulInferences, 1);
});

test('recognizer transfers independent CTC pairs and rejects malformed softmax results even on GPU', async () => {
    const h = harness();
    const first = tensor(new Float32Array([0, 1, 0, 0.25, 0, 0.75]), [1, 2, 3]);
    const bad = tensor(new Float32Array([1, NaN, 0]), [1, 1, 3]);
    const outputs = [first, bad];
    h.createPlans.push(() => session({ async run() { return { output: outputs.shift() }; } }));
    h.initialize('webgpu');
    const options = { key: 'recognizer', modelPath: 'recognition/model.onnx' };
    const id = h.run(options), failed = h.run(options);
    await flush();
    const result = h.response(id);
    assert.deepEqual(result.output.dims, [1, 2, 2]);
    assert.equal(result.output.ctcClasses, 3);
    assert.deepEqual([...result.output.data], [1, 1, 2, 0.75]);
    assert.equal(h.posted.find(item => item.message.id === id).transfers, 1);
    assert.equal(h.response(failed).error.kind, 'model');
    assert.equal(h.response(failed).diagnostics.successfulInferences, 1);
    assert.equal(first.disposals, 1);
    assert.equal(bad.disposals, 1);
});

test('serializes commands through actual inference settlement and does not dispose in-flight input', async () => {
    const h = harness();
    const pending = deferred();
    let runs = 0;
    h.createPlans.push(() => session({ async run() { runs += 1; return runs === 1 ? pending.promise : { output: tensor() }; } }));
    h.initialize();
    const first = h.run(), second = h.run();
    await flush();
    assert.equal(runs, 1);
    assert.equal(h.inputs.length, 1);
    assert.equal(h.inputs[0].disposals, 0);
    assert.equal(h.posted.some(item => item.message.id === first), false);
    pending.resolve({ output: tensor() });
    await flush();
    assert.equal(h.response(first).type, 'result');
    assert.equal(h.response(second).type, 'result');
    assert.equal(runs, 2);
    assert.equal(h.inputs[0].disposals, 1);
    assert.equal(h.response(second).diagnostics.successfulInferences, 2);
    assert.equal(h.creations.length, 1);
});

test('malformed and incompatible inputs are input errors without poisoning later requests', async () => {
    const h = harness();
    const beforeInit = h.run();
    h.initialize();
    const malformed = [undefined, { data: new Uint8Array(12), dims: [1, 3, 2, 2] },
        { data: new Float32Array(12), dims: [1, 3, 1, 1] }, { data: new Float32Array(12), dims: [1, 3, -2, -2] }]
        .map(value => h.run({ input: value }));
    h.createPlans.push(() => session({ inputMetadata: [{ name: 'x', isTensor: true, type: 'float32', shape: [1, 3, 48, 'width'] }] }));
    const wrongHeight = h.run();
    const valid = h.run({ input: input(48, 2) });
    await flush();
    for (const id of [beforeInit, ...malformed, wrongHeight]) assert.equal(h.response(id).error.kind, 'input');
    assert.equal(h.response(valid).type, 'result');
    assert.equal(h.inputs.length, 1);
});

test('missing and malformed models are model errors while WebGPU initialization failures are provider errors', async () => {
    const missing = harness();
    missing.fetchPlans.push(async () => ({ ok: false, status: 404 }));
    missing.initialize('webgpu');
    const missingId = missing.run();
    await flush();
    assert.equal(missing.response(missingId).error.kind, 'model');
    assert.equal(missing.creations.length, 0);
    for (const [message, expectedKind] of [['Failed to load model because protobuf parsing failed', 'model'], ['GPUDevice creation failed', 'provider']]) {
        const h = harness();
        h.createPlans.push(() => { throw new Error(message); });
        h.initialize('webgpu');
        const id = h.run();
        await flush();
        assert.equal(h.response(id).error.kind, expectedKind);
    }
});

test('run failure preserves input/provider distinction and releases inputs before later requests', async () => {
    const h = harness();
    let runs = 0;
    h.createPlans.push(() => session({ async run() {
        runs += 1;
        if (runs === 1) throw new Error('Invalid dimensions for input: x');
        if (runs === 2) throw new Error('GPU validation error: command buffer');
        return { output: tensor() };
    } }));
    h.initialize('webgpu');
    const badInput = h.run(), providerFailure = h.run(), valid = h.run();
    await flush();
    assert.equal(h.response(badInput).error.kind, 'input');
    assert.equal(h.response(providerFailure).error.kind, 'provider');
    assert.equal(h.response(valid).type, 'result');
    assert.equal(h.response(valid).diagnostics.successfulInferences, 1);
    assert.ok(h.inputs.every(value => value.disposals === 1));
});

test('GPU errors reported after a successful ORT run discard its output and preserve tensor cleanup', async () => {
    for (const filter of ['validation', 'out-of-memory', 'internal']) {
        const h = harness();
        const scopes = [];
        const pending = deferred();
        h.device.pushErrorScope = name => scopes.push(name);
        h.device.popErrorScope = async () => scopes.pop() === filter ? pending.promise : null;
        const output = tensor();
        h.createPlans.push(() => session({ async run() { return { output }; } }));
        h.initialize('webgpu');
        const id = h.run();
        await flush();
        assert.equal(h.posted.some(item => item.message.id === id), false, 'wait for GPU errors before publishing output');
        pending.resolve({ message: 'invalid GPU result' });
        await flush();
        const reply = h.response(id);
        assert.equal(reply.error.kind, 'provider');
        assert.match(reply.error.message, new RegExp(filter));
        assert.match(reply.error.message, /invalid GPU result/);
        assert.equal(reply.diagnostics.successfulInferences, 0);
        assert.equal(output.disposals, 1);
        assert.equal(h.inputs[0].disposals, 1);
        assert.deepEqual(scopes, []);
    }
});

test('GPU error scopes balance across rejected runs and stay off the WASM path', async () => {
    for (const provider of ['webgpu', 'wasm']) {
        const h = harness();
        let depth = 0;
        h.device.pushErrorScope = () => { depth++; };
        h.device.popErrorScope = async () => { depth--; return null; };
        const depths = [];
        h.createPlans.push(() => session({ async run() {
            depths.push(depth);
            if (depths.length === 1) throw new Error('Invalid dimensions for input: x');
            return { output: tensor() };
        } }));
        h.initialize(provider);
        const invalid = h.run(), valid = h.run();
        await flush();
        assert.equal(h.response(invalid).error.kind, 'input');
        assert.equal(h.response(valid).type, 'result');
        assert.deepEqual(depths, provider === 'webgpu' ? [3, 3] : [0, 0]);
        assert.equal(depth, 0);
    }
});

test('WASM engine startup failures remain provider errors rather than model corruption reports', async () => {
    const h = harness({ gpu: false });
    h.createPlans.push(() => { throw new Error('WebAssembly.instantiate(): memory allocation failed'); });
    h.initialize();
    const id = h.run();
    await flush();
    assert.equal(h.response(id).error.kind, 'provider');
    assert.match(h.response(id).error.message, /memory allocation/);
});

test('invalid output type is a model error with all output and input resources disposed', async () => {
    const h = harness();
    const output = tensor(new Float32Array([1]), [1], 'int32');
    h.createPlans.push(() => session({ async run() { return { output }; } }));
    h.initialize();
    const id = h.run();
    await flush();
    assert.equal(h.response(id).error.kind, 'model');
    assert.equal(output.disposals, 1);
    assert.equal(h.inputs[0].disposals, 1);
    assert.equal(h.response(id).diagnostics.successfulInferences, 0);
});

test('observes the actual ORT device, emits fatal loss immediately, and suppresses late inference success', async () => {
    const h = harness();
    const pending = deferred();
    const output = tensor();
    h.createPlans.push(() => session({ async run() { return pending.promise; } }));
    h.initialize('webgpu', [{ key: 'detector', path: 'detection/model.onnx' }]);
    const running = h.run();
    await flush();
    h.lost.resolve({ reason: 'destroyed', message: 'device removed' });
    await flush();
    const fatal = h.posted.find(item => item.message.type === 'fatal').message;
    assert.equal(fatal.error.kind, 'device-lost');
    assert.match(fatal.error.message, /device removed/);
    assert.equal(h.inputs[0].disposals, 0);
    pending.resolve({ output });
    const later = h.run();
    await flush();
    assert.equal(h.response(running).error.kind, 'device-lost');
    assert.equal(h.response(later).error.kind, 'device-lost');
    assert.equal(output.disposals, 1);
    assert.equal(h.inputs[0].disposals, 1);
    assert.equal(h.posted.filter(item => item.message.type === 'fatal').length, 1);
    assert.equal(h.creations.length, 1);
});

test('invalid model interfaces and missing ORT devices release sessions that cannot be cached', async () => {
    for (const missingDevice of [false, true]) {
        const h = harness();
        const created = session(missingDevice ? {} : { inputNames: ['first', 'second'] });
        if (missingDevice) h.ort.env.webgpu.device = undefined;
        h.createPlans.push(() => created);
        h.initialize('webgpu');
        const id = h.run();
        await flush();
        assert.equal(h.response(id).error.kind, missingDevice ? 'provider' : 'model');
        assert.equal(created.releases, 1);
        assert.deepEqual(h.response(id).diagnostics.sessionKeys, []);
    }
});
