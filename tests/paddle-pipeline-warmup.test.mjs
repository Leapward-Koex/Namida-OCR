import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const compiled = ts.transpileModule(readFileSync(new URL('../src/paddle-worker/warmPaddlePipelines.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const url = 'chrome-extension://local/libs/paddleocr/webgpu-programs.json';
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness(options = {}) {
    const programs = Array.from({ length: 11 }, (_, i) => ({ label: 'K' + i, code: '\nbody' + i }));
    const calls = [], scopes = [], requests = [];
    let timer, active = 0, peak = 0;
    const device = {
        features: new Set(['subgroups', 'shader-f16']),
        pushErrorScope(name) { scopes.push(name); },
        async popErrorScope() { scopes.pop(); return null; },
        createShaderModule(descriptor) { return descriptor; },
        async createComputePipelineAsync(descriptor) {
            calls.push(descriptor);
            peak = Math.max(++active, peak);
            try { await (options.compile || tick)(); } finally { active--; }
        },
    };
    const context = vm.createContext({
        exports: {}, AbortController, performance: { now: () => 0 },
        navigator: { userAgent: 'Windows NT', hardwareConcurrency: 8, deviceMemory: 8, ...options.navigator },
        setTimeout(resolve, delay) { timer = { resolve, delay }; return 1; },
        clearTimeout() { timer = undefined; },
        async fetch(path, { signal }) {
            requests.push({ path, signal });
            return options.fetch ? options.fetch() : { ok: true, json: () => programs };
        },
    });
    vm.runInContext(compiled, context);
    return { device, programs, calls, requests, scopes, get timer() { return timer; }, get peak() { return peak; },
        run: () => context.exports.warmPaddlePipelines(device, url) };
}

test('bounded compilation reproduces the JSEP pipeline descriptor without submitting work', async () => {
    const h = harness();
    await h.run();
    assert.deepEqual(h.requests.map(r => r.path), [url]);
    assert.equal(h.peak, 4);
    assert.deepEqual(structuredClone(h.calls), h.programs.map(({ label, code }) => ({
        layout: 'auto', label, compute: { entryPoint: 'main', module: { label, code: 'enable f16;\nenable subgroups;' + code } },
    })));
    assert.deepEqual(h.scopes, []);
    assert.equal(h.timer, undefined);
});

test('skip unsupported or resource-constrained hosts before reading any hint data', async () => {
    for (const navigator of [{ userAgent: 'Linux' }, { hardwareConcurrency: 4 }, { deviceMemory: 4 }, { deviceMemory: undefined }, {}]) {
        const h = harness({ navigator });
        if (!Object.keys(navigator).length) h.device.createComputePipelineAsync = undefined;
        await h.run();
        assert.deepEqual(h.requests, []);
        assert.deepEqual(h.calls, []);
    }
});

test('an absent or invalid bundle and compiler rejections leave no open scopes or timers', async () => {
    for (const options of [
        { fetch: () => ({ ok: false }) }, { fetch: () => { throw new Error('unreadable'); } },
        { fetch: () => ({ ok: true, json: () => ({}) }) },
        { compile: () => Promise.reject(new Error('unsupported')) },
    ]) {
        const h = harness(options);
        await h.run();
        assert.ok(h.calls.length <= 4);
        assert.deepEqual(h.scopes, []);
        assert.equal(h.timer, undefined);
    }
});

test('deadline releases OCR and prevents late reads or compilations from issuing more GPU work', async () => {
    for (const stage of ['fetch', 'compile']) {
        let resume;
        const blocked = new Promise(resolve => { resume = resolve; });
        const h = harness({ [stage]: () => blocked });
        const pending = h.run();
        await tick();
        assert.equal(h.timer.delay, 1250);
        const expected = stage === 'fetch' ? 0 : 4;
        assert.equal(h.calls.length, expected);
        h.timer.resolve();
        await pending;
        assert.deepEqual(h.scopes, []);
        assert.ok(h.requests[0].signal.aborted);
        resume({ ok: true, json: () => h.programs });
        await tick();
        assert.equal(h.calls.length, expected);
        assert.deepEqual(h.scopes, []);
    }
});
