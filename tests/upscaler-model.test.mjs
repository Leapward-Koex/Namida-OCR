import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../src/background/LocalUpscalerModel.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});

for (const origin of ['chrome-extension://local', 'moz-extension://local']) {
    test(`UpscalerJS accepts only the bundled model at ${origin}`, async () => {
        const context = {
            exports: {},
            require(name) {
                assert.equal(name, 'webextension-polyfill');
                return { runtime: { getURL: path => `${origin}/${path}` } };
            },
        };
        vm.runInNewContext(outputText, context);
        const { loadModel } = context.exports;
        const path = `${origin}/libs/tensorflow/x2/model.json`;
        const requests = [];
        const model = {};
        const tf = { async loadLayersModel(url) { requests.push(url); return model; } };
        const definition = { path, scale: 2 };
        const loaded = await loadModel(tf, Promise.resolve(definition));
        assert.equal(loaded.model, model);
        assert.deepEqual(loaded.modelDefinition, definition);

        for (const invalid of [
            { scale: 2, _internals: { name: 'unused', version: '1', path: 'model.json' } },
            { ...definition, path: 'https://example.com/model.json' },
            { ...definition, path: path.replace('://local/', '://other/') },
            { ...definition, modelType: 'graph' },
            { ...definition, scale: 4 },
        ]) {
            await assert.rejects(loadModel(tf, Promise.resolve(invalid)), /bundled x2 model/);
        }

        tf.loadLayersModel = async url => { requests.push(url); throw new Error('missing local model'); };
        await assert.rejects(loadModel(tf, Promise.resolve(definition)), /missing local model/);
        assert.deepEqual(requests, [path, path]);
    });
}
