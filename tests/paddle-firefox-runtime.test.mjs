import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const models = [
    { key: 'detector', path: 'detection/det.onnx' },
    { key: 'recognizer', path: 'recognition/rec.onnx', outputClasses: 18710 },
];
const compilation = new Map();
const flush = () => new Promise(resolve => setImmediate(resolve));

function load(filename, imports, globals = {}) {
    if (!compilation.has(filename)) {
        const source = new URL(`../src/background/ocr/${filename}.ts`, import.meta.url);
        compilation.set(filename, ts.transpileModule(readFileSync(source, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText);
    }
    const context = vm.createContext({ exports: {}, Float32Array, console: { warn() {}, debug() {} },
        require(name) { assert.ok(name in imports, name); return imports[name]; }, ...globals });
    vm.runInContext(compilation.get(filename), context);
    return context.exports;
}

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

// Exercise both real supervisors. Only the extension worker boundary is simulated.
function harness() {
    const workers = [], commands = [], pending = [];
    const timers = new Map();
    let timerId = 0;
    class Worker {
        constructor() {
            this.models = new Set();
            this.count = 0;
            this.terminated = false;
            workers.push(this);
        }
        terminate() { this.terminated = true; }
        loseDevice() {
            this.onmessage({ data: { type: 'fatal', error: { kind: 'device-lost', message: 'device lost' } } });
        }
        postMessage(request) {
            assert.equal(this.terminated, false, 'worker received a command after termination');
            if (request.type === 'init') this.provider = request.provider;
            commands.push({ worker: this, request });
            const i = pending.findIndex(g => g.provider === this.provider && g.operation === (request.key ?? request.type));
            const gate = i >= 0 ? pending.splice(i, 1)[0] : undefined;
            gate?.started.resolve(this);
            void (gate?.done.promise ?? Promise.resolve()).then(injected => {
                const { id } = request;
                if (injected?.error) {
                    this.onmessage({ data: { type: 'error', id, error: injected.error } });
                    return;
                }
                let reply;
                if (request.type === 'init') {
                    for (const { key } of request.models) this.models.add(key);
                    reply = { type: 'initialized', id };
                } else {
                    this.count++;
                    const output = injected?.output ?? (request.key === 'detector'
                        ? { type: 'float32', dims: [1, 1, 2, 2], data: new Float32Array(4) }
                        : { type: 'float32', dims: [1, 1, 2], ctcClasses: 18710, data: new Float32Array([0, 1]) });
                    reply = { type: 'result', id, output };
                }
                reply.diagnostics = { provider: this.provider, sessionKeys: [...this.models], successfulInferences: this.count };
                if (this.provider === 'webgpu') reply.diagnostics.adapter = { isFallbackAdapter: false };
                this.onmessage({ data: reply });
            });
        }
    }
    const globals = {
        Worker, __NAMIDA_PADDLE_ONNX_DISABLE_WASM_FALLBACK__: false,
        setTimeout(callback, ms) { const id = ++timerId; timers.set(id, { callback, ms }); return id; },
        clearTimeout(id) { timers.delete(id); },
    };
    const extension = { runtime: { getURL: path => 'moz-extension://test/' + path } };
    const underlying = load('PaddleOnnxRuntime', { 'webextension-polyfill': extension }, globals);
    const { PaddleFirefoxRuntime } = load('PaddleFirefoxRuntime', {
        './PaddleOnnxRuntime': underlying, './PaddleOnnxModelContract': load('PaddleOnnxModelContract', {}),
    }, globals);
    const runtime = new PaddleFirefoxRuntime();
    return {
        runtime, workers, commands, timers,
        hold(provider, operation) {
            const gate = { provider, operation, started: deferred(), done: deferred() };
            pending.push(gate);
            return gate;
        },
        initialize: () => runtime.initialize(models),
        recognize: operation => runtime.withRecognition(models, operation),
        run(model) {
            const input = { dims: [1, 3, 2, 2], data: new Float32Array(12).fill(0.25) };
            return runtime.run(model.key, model.path, input);
        },
        realProviders() {
            return commands.filter(({ request }) => request.input?.data[0] === 0.25).map(({ worker }) => worker.provider);
        },
    };
}

test('a whole snip and its Canvas retry finish on WASM, then a warm GPU takes the next snip', async () => {
    const h = harness();
    assert.equal(h.runtime.getStatus().provider, null);
    assert.equal(h.workers.length, 0);
    const compile = h.hold('webgpu', 'recognizer');
    await h.initialize();
    await compile.started.promise;
    await h.initialize();
    assert.equal(h.workers.length, 2, 'repeated preloads reuse both workers');
    assert.equal(h.runtime.getStatus().provider, 'wasm');
    assert.equal(h.runtime.getStatus().gpuWarming, true);
    const startupGeneration = h.runtime.getStatus().generation;
    await h.recognize(() => h.run(models[0]));
    assert.deepEqual(h.realProviders(), ['wasm']);
    const start = deferred(), resume = deferred();
    const snip = h.recognize(async () => {
        await h.run(models[0]);
        start.resolve();
        await resume.promise;
        await h.run(models[1]);
        for (const model of models) await h.run(model);
    });
    await start.promise;
    compile.done.resolve();
    await flush();
    const cpu = h.workers.find(w => w.provider === 'wasm');
    assert.equal(cpu.terminated, false);
    resume.resolve();
    await snip;
    await h.recognize(() => h.run(models[0]));
    assert.deepEqual(h.realProviders(), ['wasm', 'wasm', 'wasm', 'wasm', 'wasm', 'webgpu']);
    assert.equal(h.runtime.getStatus().provider, 'webgpu');
    assert.ok(h.runtime.getStatus().generation > startupGeneration);
    assert.equal(h.runtime.getStatus().lastRecognitionProvider, 'webgpu');
    assert.equal(cpu.terminated, true);
    assert.equal(h.timers.size, 0);
});

test('failed background compilation preserves the usable CPU and an explicit retry can promote a fresh GPU', async () => {
    const h = harness();
    const compile = h.hold('webgpu', 'detector');
    await h.initialize();
    const failedWorker = await compile.started.promise;
    compile.done.resolve({ error: { kind: 'provider', message: 'shader compile failed' } });
    await flush();
    assert.equal(failedWorker.terminated, true);
    assert.equal(h.runtime.getStatus().provider, 'wasm');
    assert.match(h.runtime.getStatus().fallbackReason, /shader compile failed/);
    await h.initialize();
    await h.recognize(() => h.run(models[1]));
    assert.deepEqual(h.realProviders(), ['wasm']);
    assert.equal(h.workers.length, 2, 'accepted CPU requests do not keep probing a failed GPU');
    await h.runtime.retryGpu();
    await flush();
    await h.recognize(() => h.run(models[1]));
    assert.deepEqual(h.realProviders(), ['wasm', 'webgpu']);
    assert.equal(h.runtime.getStatus().fallbackReason, undefined);
});

test('an invalid GPU warmup output never passes the readiness check', async () => {
    const h = harness();
    const compile = h.hold('webgpu', 'recognizer');
    await h.initialize();
    const gpu = await compile.started.promise;
    compile.done.resolve({ output: { type: 'float32', dims: [1, 1, 2], data: new Float32Array(2) } });
    await flush();
    assert.equal(gpu.terminated, true);
    assert.equal(h.runtime.getStatus().provider, 'wasm');
    assert.match(h.runtime.getStatus().fallbackReason, /recogniz|class/i);
    await h.recognize(() => h.run(models[0]));
    assert.deepEqual(h.realProviders(), ['wasm']);
});

test('snips stay on WASM until the GPU has warmed both aligned and partial recognition tiles', async () => {
    const h = harness();
    const aligned = h.hold('webgpu', 'recognizer');
    const partial = h.hold('webgpu', 'recognizer');
    await h.initialize();
    const gpu = await aligned.started.promise;
    aligned.done.resolve();
    assert.equal(await partial.started.promise, gpu);
    await h.recognize(() => h.run(models[0]));
    assert.deepEqual(h.realProviders(), ['wasm']);
    const gpuCommands = h.commands.filter(c => c.worker === gpu).map(c => c.request);
    const initializations = gpuCommands.filter(c => c.type === 'init');
    assert.equal(initializations.length, 1);
    assert.deepEqual(Array.from(initializations[0].models, m => m.key), ['detector', 'recognizer']);
    assert.deepEqual(gpuCommands.filter(c => c.key === 'detector').map(c => Array.from(c.input.dims)),
        [[1, 3, 64, 128]]);
    assert.deepEqual(gpuCommands.filter(c => c.key === 'recognizer').map(c => Array.from(c.input.dims)),
        [[1, 3, 48, 320], [1, 3, 48, 331]]);
    assert.equal(h.runtime.getStatus().gpuWarming, true);
    partial.done.resolve();
    await flush();
    await h.recognize(() => h.run(models[1]));
    assert.deepEqual(h.realProviders(), ['wasm', 'webgpu']);
});

for (const action of ['disable', 'terminate']) {
    test(`${action} cancels an unfinished GPU warmup and ignores its subsequent reply`, async () => {
        const h = harness();
        const compile = h.hold('webgpu', 'recognizer');
        await h.initialize();
        const staleGpu = await compile.started.promise;
        if (action === 'disable') await h.runtime.setGpuEnabled(false);
        else await h.runtime.terminate();
        assert.equal(staleGpu.terminated, true);
        assert.ok(!h.runtime.getStatus().gpuWarming);
        compile.done.resolve();
        await flush();
        assert.notEqual(h.runtime.getStatus().provider, 'webgpu');
        assert.equal(h.runtime.getStatus().fallbackReason, undefined);
        assert.equal(h.timers.size, 0);
        if (action === 'disable') {
            await assert.rejects(h.runtime.retryGpu(), /enable gpu/i);
            await h.initialize();
            await h.recognize(() => h.run(models[0]));
            assert.deepEqual(h.realProviders(), ['wasm']);
            assert.equal(h.workers.filter(w => w.provider === 'webgpu').length, 1);
        } else {
            assert.ok(h.workers.every(w => w.terminated));
            assert.equal(h.runtime.getStatus().provider, null);
        }
    });
}

test('GPU-off snips initialize just one WASM worker', async () => {
    const h = harness();
    await h.runtime.setGpuEnabled(false);
    await h.initialize();
    await h.recognize(() => h.run(models[1]));
    assert.deepEqual(h.workers.map(w => w.provider), ['wasm']);
    assert.deepEqual(h.realProviders(), ['wasm']);
});

test('a direct snip starts warmup without a preload, and a timed-out warmup keeps serving the same CPU', async () => {
    const h = harness();
    const compile = h.hold('webgpu', 'detector');
    await h.recognize(() => h.run(models[0]));
    const gpu = await compile.started.promise;
    assert.deepEqual(h.realProviders(), ['wasm']);
    const [timer] = h.timers.values();
    assert.equal(timer?.ms, 120_000, 'background shader compilation has its own bounded deadline');
    timer.callback();
    await flush();
    compile.done.resolve();
    await flush();
    assert.equal(gpu.terminated, true);
    assert.equal(h.runtime.getStatus().gpuWarming, false);
    assert.match(h.runtime.getStatus().fallbackReason, /timed out/i);
    await h.recognize(() => h.run(models[1]));
    assert.deepEqual(h.realProviders(), ['wasm', 'wasm']);
    assert.equal(h.workers.length, 2);
});

test('device loss after warmup while a CPU snip is pinned cannot promote the lost device', async () => {
    const h = harness();
    const compile = h.hold('webgpu', 'recognizer');
    await h.initialize();
    const gpu = await compile.started.promise;
    const pinned = deferred(), resume = deferred();
    const snip = h.recognize(async () => {
        await h.run(models[0]);
        pinned.resolve();
        await resume.promise;
        await h.run(models[1]);
    });
    await pinned.promise;
    compile.done.resolve();
    await flush();
    gpu.loseDevice();
    resume.resolve();
    await snip;
    await h.recognize(() => h.run(models[0]));
    assert.deepEqual(h.realProviders(), ['wasm', 'wasm', 'wasm']);
    assert.equal(h.runtime.getStatus().provider, 'wasm');
    assert.equal(h.workers.length, 2);
    assert.match(h.runtime.getStatus().fallbackReason, /device lost/);
});

test('a failed real GPU inference after handoff is replayed on fresh WASM, then future snips stay there', async () => {
    const h = harness();
    await h.initialize();
    await flush();
    assert.equal(h.runtime.getStatus().provider, 'webgpu');
    const startupCpu = h.workers.find(w => w.provider === 'wasm');
    assert.equal(startupCpu.terminated, true);
    const failure = h.hold('webgpu', 'detector');
    const snip = h.recognize(async () => {
        await h.run(models[0]);
        await h.run(models[1]);
    });
    const gpu = await failure.started.promise;
    failure.done.resolve({ error: { kind: 'provider', message: 'real GPU dispatch failed' } });
    await snip;
    assert.deepEqual(h.realProviders(), ['webgpu', 'wasm', 'wasm']);
    assert.equal(gpu.terminated, true);
    assert.equal(h.runtime.getStatus().provider, 'wasm');
    assert.equal(h.runtime.getStatus().lastRecognitionProvider, 'wasm');
    assert.match(h.runtime.getStatus().fallbackReason, /real GPU dispatch failed/);
    await h.initialize();
    await h.recognize(() => h.run(models[0]));
    assert.deepEqual(h.realProviders(), ['webgpu', 'wasm', 'wasm', 'wasm']);
    assert.equal(h.workers.length, 3);
    assert.equal(h.workers.filter(w => !w.terminated).length, 1);
    assert.equal(h.timers.size, 0);
});
