import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import loader from '../scripts/local-tesseract-loader.cjs';
import { isRuntimeAsset, verifyOfflineAsset } from '../scripts/offline-assets.cjs';

const require = createRequire(import.meta.url);

test('Tesseract worker, WASM core and language defaults use bundled paths', () => {
    for (const [file, expected] of [
        ['worker/browser/defaultOptions.js', '/libs/tesseract-worker/worker.min.js'],
        ['worker-script/browser/getCore.js', '/libs/tesseract-core'],
        ['worker-script/index.js', '/libs/tesseract-lang'],
    ]) {
        const resourcePath = require.resolve(`tesseract.js/src/${file}`);
        assert.ok(loader.matches(resourcePath));
        const source = readFileSync(resourcePath, 'utf8');
        const transform = input => loader.call({ resourcePath }, input);
        const bundled = transform(source);
        assert.ok(bundled.includes(expected));
        assert.doesNotMatch(bundled, /cdn\.jsdelivr\.net/);
        assert.throws(() => transform(bundled), /Expected exactly one/);
        assert.throws(() => transform(source + source), /Expected exactly one/);
    }
});

test('package scan catches the upstream prebuilt worker and new remote defaults', () => {
    const upstream = readFileSync(require.resolve('tesseract.js/dist/worker.min.js'));
    assert.throws(() => verifyOfflineAsset('worker.min.js', upstream), /cdn\.jsdelivr\.net/);
    for (const [file, contents] of [
        ['background/index.js', 'const fallback = `https://unpkg.com/${name}@${version}`;'],
        ['ui/index.js', 'const host = "cdn.jsdelivr.net";'],
        ['worker.js', 'importScripts("https://" + host + "/core.js");'],
        ['libs/worker.mjs', 'importScripts("//example.org/core.wasm.js");'],
        ['ui/popup.html', '<script src="https://other.example/worker.js"></script>'],
        ['libs/model.json', String.raw`{"path":"https:\/\/other.example\/model.bin"}`],
        ['ui/styles.css', '@import url(http://other.example/font.css);'],
    ]) {
        assert.ok(isRuntimeAsset(file));
        assert.throws(() => verifyOfflineAsset(file, contents), /Unexpected remote URL/);
    }
});

test('package scan accepts local assets and reviewed informational URLs', () => {
    verifyOfflineAsset('worker.js', 'importScripts("./tesseract.min.js")');
    verifyOfflineAsset('background/index.js', 'fetch("chrome-extension://id/libs/model.json")');
    verifyOfflineAsset('background/index.js', 'fetch("moz-extension://id/libs/model.json")');
    verifyOfflineAsset('content/index.js', '"https://upscalerjs.com/documentation/troubleshooting#padding"');
    assert.throws(() => verifyOfflineAsset('worker.js', '"https://upscalerjs.com/download/code.js"'), /Unexpected remote URL/);
});
