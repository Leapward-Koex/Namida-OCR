import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

function compile(file) {
    return ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
}
const overlayCode = compile('../src/content/SnippingOverlay.ts');
const screenshotCode = compile('../src/content/ScreenshotHandler.ts');
const contentCode = compile('../src/content/index.ts');
const floatingWindowCode = compile('../src/content/FloatingWindowHandler.ts');
const actions = { SnipPage: 0, CaptureFullScreen: 1, PreloadOcr: 13 };
const quietConsole = { debug() {}, error() {}, warn() {} };

async function flush() {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

test('settings default to Paddle, honor saved engines, and apply upscaling by backend', async () => {
    const stored = {};
    const upscale = { None: 0, Canvas: 1, TensorFlow: 2 };
    const context = vm.createContext({
        exports: {}, __NAMIDA_OCR_MODEL__: 'jpn_vert', __NAMIDA_OCR_BACKEND__: 'paddleonnx',
        require: name => name === './UpscaleMethod' ? { UpscaleMethod: upscale } : {},
        chrome: { runtime: {}, storage: { sync: { get(keys, callback) {
            if (typeof keys === 'string') {
                assert.equal(keys, 'OcrBackend');
            } else {
                assert.deepEqual(Array.from(keys), ['OcrBackend', 'UpscalingMode', 'ShowRecognizedTextPopup']);
            }
            callback(stored);
        } } } },
    });
    vm.runInContext(compile('../src/interfaces/Storage.ts'), context);
    for (const [engine, expectedBackend] of [
        [undefined, 'paddleonnx'],
        ['tesseract', 'tesseract'],
        ['paddleonnx', 'paddleonnx'],
        ['retired-engine', 'paddleonnx'],
    ]) {
        if (engine !== undefined) stored.OcrBackend = engine;
        assert.equal(await context.exports.Settings.getOcrBackend(), expectedBackend);
        for (const [mode, manual] of [[undefined, 1], ['old-setting', 1], ['none', 0], ['canvas', 1], ['tensorflow', 2]]) {
            stored.UpscalingMode = mode;
            const settings = await context.exports.Settings.getCaptureSettings();
            assert.equal(settings.backend, expectedBackend);
            assert.equal(settings.upscale, expectedBackend === 'paddleonnx' ? 0 : manual);
            assert.equal(settings.showRecognizedTextPopup, true);
        }
    }
    stored.ShowRecognizedTextPopup = false;
    assert.equal((await context.exports.Settings.getCaptureSettings()).showRecognizedTextPopup, false);
});

test('cancels without capture and removes the overlay before completing a later selection', () => {
    const attached = new Set();
    const elements = [];
    const document = {
        body: { appendChild(element) { attached.add(element); }, removeChild(element) { attached.delete(element); } },
        createElement() {
            const element = {
                style: {}, listeners: new Map(),
                setAttribute() {}, appendChild() {},
                addEventListener(type, callback) { this.listeners.set(type, callback); },
                removeEventListener(type) { this.listeners.delete(type); },
                getBoundingClientRect() {
                    return { left: 100, top: 80, width: 204, height: 104 };
                },
            };
            elements.push(element);
            return element;
        },
    };
    const window = Object.assign(new EventTarget(), { devicePixelRatio: 2 });
    const context = vm.createContext({ exports: {}, document, window, HTMLIFrameElement: class {} });
    vm.runInContext(overlayCode, context);
    let result;
    const overlay = new context.exports.SnipOverlay((selection) => {
        assert.equal(attached.size, 0, 'The screenshot callback must never see the selection overlay attached.');
        result = JSON.parse(JSON.stringify(selection));
    });
    overlay.show();
    const root = elements[0];
    const escape = () => Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
    root.listeners.get('mousedown')({ preventDefault() {}, clientX: 20, clientY: 10 });
    assert.equal(window.dispatchEvent(escape()), false);
    assert.equal(attached.size, 0);
    assert.equal(root.listeners.size, 0);
    assert.equal(result, undefined, 'Escape must not request a screenshot.');

    overlay.show();
    root.listeners.get('mouseup')({});
    assert.equal(result, undefined, 'Releasing a cancelled drag must not complete a new snip.');
    root.listeners.get('mousedown')({ preventDefault() {}, clientX: 100, clientY: 80 });
    root.listeners.get('mousemove')({ clientX: 300, clientY: 180 });
    root.listeners.get('mouseup')({});
    assert.deepEqual(result, { left: 200, top: 160, width: 408, height: 208 });
    assert.equal(root.listeners.size, 0);
    assert.equal(window.dispatchEvent(escape()), true, 'Escape belongs to the page after a completed snip.');
});

async function checkCapture(origin, backend, expectedReadback) {
    const frames = [];
    const requests = [];
    const readbackOptions = [];
    const context = vm.createContext({
        exports: {}, console: quietConsole,
        require(name) {
            if (name === 'webextension-polyfill') return { runtime: {
                getURL: path => origin + '/' + path,
                async sendMessage(message) { requests.push(message); return 'data:image/png;base64,screen'; },
            } };
            if (name === '../interfaces/message') return { NamidaMessageAction: actions };
            if (name === '../interfaces/UpscaleMethod') return { UpscaleMethod: { None: 0, Canvas: 1, TensorFlow: 2 } };
            if (name === '../background/Upscaler') return { Upscaler: {} };
            throw new Error(`Unexpected import ${name}`);
        },
        requestAnimationFrame(callback) { frames.push(callback); },
        Image: class {
            width = 800; height = 600;
            set src(value) { queueMicrotask(() => this.onload()); }
        },
        document: {
            createElement() {
                return {
                    width: 0, height: 0, toDataURL: () => 'data:image/png;base64,crop',
                    getContext(type, options) {
                        assert.equal(type, '2d');
                        readbackOptions.push(options?.willReadFrequently);
                        return { drawImage() {} };
                    },
                };
            },
        },
    });
    vm.runInContext(screenshotCode, context);
    const capture = new context.exports.ScreenshotHandler({ left: 1, top: 2, width: 3, height: 4 });
    const result = capture.captureAndCrop(context.exports.UpscaleMethod.None, backend);
    assert.equal(requests.length, 0);
    assert.equal(frames.length, 1);
    frames.shift()(0);
    await flush();
    assert.equal(requests.length, 0);
    assert.equal(frames.length, 1);
    frames.shift()(16);
    assert.equal(await result, 'data:image/png;base64,crop');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].action, actions.CaptureFullScreen);
    assert.deepEqual(readbackOptions, [expectedReadback, expectedReadback]);
}

test('waits two frames before capture and requests CPU readback on both Firefox Paddle canvases', async () => {
    await checkCapture('moz-extension://local', 'paddleonnx', true);
    await checkCapture('moz-extension://local', 'tesseract', undefined);
    await checkCapture('chrome-extension://local', 'paddleonnx', undefined);
});

function loadFloatingWindow(globals = {}) {
    const context = vm.createContext({
        exports: {},
        require(name) {
            if (name === '../interfaces/Storage') return { Settings: {} };
            if (name === '../background/FuriganaHandler') return {};
            if (name === './SpeechHandler') return { SpeechSynthesisHandler: class {} };
            if (name === './TTSWrapper') return { TTSWrapper: {} };
            throw new Error(`Unexpected import ${name}`);
        },
        ...globals,
    });
    vm.runInContext(floatingWindowCode, context);
    return context.exports.FloatingWindow;
}

test('hideForCapture restores the exact previous visibility and handles an absent window', () => {
    const FloatingWindow = loadFloatingWindow();
    FloatingWindow.hideForCapture()();
    for (const previousVisibility of ['', 'visible', 'hidden']) {
        const element = { style: { visibility: previousVisibility } };
        FloatingWindow.floatingMessageEl = element;
        const restore = FloatingWindow.hideForCapture();
        assert.equal(element.style.visibility, 'hidden');
        restore();
        assert.equal(element.style.visibility, previousVisibility);
    }
});

test('nested capture restorers are idempotent and keep existing or newly created UI hidden until all captures finish', () => {
    const FloatingWindow = loadFloatingWindow({
        document: {
            body: { appendChild() {} },
            createElement() { return { style: { visibility: '', setProperty() {} }, setAttribute() {}, appendChild() {}, addEventListener() {} }; },
        },
    });
    for (const restoreOrder of [[0, 1], [1, 0]]) {
        const element = { style: { visibility: 'visible' } };
        FloatingWindow.floatingMessageEl = element;
        const restore = [FloatingWindow.hideForCapture(), FloatingWindow.hideForCapture()];
        assert.equal(element.style.visibility, 'hidden');
        restore[restoreOrder[0]]();
        restore[restoreOrder[0]]();
        assert.equal(element.style.visibility, 'hidden', 'Finishing one capture twice must not reveal another capture\'s UI.');
        restore[restoreOrder[1]]();
        assert.equal(element.style.visibility, 'visible');
        restore[0]();
        restore[1]();
        const nextCapture = FloatingWindow.hideForCapture();
        assert.equal(element.style.visibility, 'hidden', 'Duplicate restorers must not corrupt the depth of a later capture.');
        nextCapture();
        assert.equal(element.style.visibility, 'visible');
    }
    FloatingWindow.floatingMessageEl = null;
    const first = FloatingWindow.hideForCapture();
    const second = FloatingWindow.hideForCapture();
    FloatingWindow.ensureWindow();
    const newlyCreated = FloatingWindow.floatingMessageEl;
    assert.equal(newlyCreated.style.visibility, 'hidden');
    first();
    assert.equal(newlyCreated.style.visibility, 'hidden');
    second();
    assert.equal(newlyCreated.style.visibility, '');
});

for (const [backend, captureFails, showRecognizedTextPopup, disableDuring] of [
    ['paddleonnx', false, true],
    ['paddleonnx', true, true],
    ['tesseract', false, true],
    ['tesseract', true, true],
    ['paddleonnx', false, false],
    ['paddleonnx', true, false],
    ['paddleonnx', false, true, 'capture'],
    ['paddleonnx', true, true, 'capture'],
    ['paddleonnx', false, true, 'recognition'],
]) {
    const popupMode = disableDuring ? `disabled during ${disableDuring}` : showRecognizedTextPopup ? 'on' : 'off';
    test(`preserves ${backend} capture ${captureFails ? 'failure' : 'success'} with the popup ${popupMode}`, async () => {
        const events = [];
        let snipListener;
        let settingsListener;
        let rejectPreload;
        const preload = new Promise((_, reject) => { rejectPreload = reject; });
        let selectionCallback;
        let completeCapture;
        let completeRecognition;
        let shownText;
        let copiedText;
        let furiganaTypeRead = false;
        let furigana;
        let popupAttached = showRecognizedTextPopup;
        let popupHiddenForCapture = false;
        const captured = new Promise((resolve) => { completeCapture = resolve; });
        const recognized = new Promise((resolve) => { completeRecognition = resolve; });
        const popupKey = 'ShowRecognizedTextPopup';
        const modules = {
            'webextension-polyfill': {
                runtime: {
                    onMessage: { addListener(callback) { snipListener = callback; } },
                    sendMessage(message) { assert.equal(message.action, actions.PreloadOcr); events.push('preload'); return preload; },
                },
                storage: { onChanged: { addListener(callback) { settingsListener = callback; } } },
            },
            '../interfaces/message': { NamidaMessageAction: actions },
            './SnippingOverlay': { SnipOverlay: class {
                constructor(callback) { selectionCallback = callback; }
                show() { events.push('overlay'); }
            } },
            './SaveHandler': { SaveHandler: class {} },
            '../background/TesseractOcrHandler': { TesseractOcrHandler: class { async recognizeFromContent(data, engine) {
                assert.equal(data, 'crop');
                assert.equal(engine, backend);
                events.push('recognize');
                return recognized;
            } } },
            './ScreenshotHandler': { ScreenshotHandler: class { async captureAndCrop(method, engine) {
                assert.equal(method, backend === 'paddleonnx' ? 0 : 2);
                assert.equal(engine, backend);
                events.push('capture-start');
                assert.ok(!popupAttached || popupHiddenForCapture);
                await captured;
                assert.ok(!popupAttached || popupHiddenForCapture);
                events.push('capture-end');
                if (captureFails) throw new Error('Capture failed');
                return 'crop';
            } } },
            '../interfaces/Storage': {
                DEFAULT_SHOW_RECOGNIZED_TEXT_POPUP: true,
                StorageKey: { ShowRecognizedTextPopup: popupKey },
                Settings: {
                    async getCaptureSettings() { return { backend, upscale: backend === 'paddleonnx' ? 0 : 2, showRecognizedTextPopup }; },
                    async getSaveOcrCrop() { return false; },
                    async getFuriganaType() { furiganaTypeRead = true; return 1; },
                },
            },
            './ClipboardHandler': { ClipboardHandler: { copyText(text) { copiedText = text; } } },
            './FloatingWindowHandler': { FloatingWindow: class {
                static showResult(text) { popupAttached = true; shownText = text; events.push('result'); return 1; }
                static removeWindow() { popupAttached = false; events.push('dismiss'); }
                static hideForCapture() {
                    events.push('hide');
                    popupHiddenForCapture = true;
                    return () => { popupHiddenForCapture = false; events.push('restore'); };
                }
                static showStatus() { assert.equal(popupHiddenForCapture, false); popupAttached = true; events.push('status'); }
                static showFailure() { assert.equal(popupHiddenForCapture, false); popupAttached = true; events.push('failure'); }
                static addFurigana(resultId, tokens, type) { furigana = { resultId, tokens, type }; }
            } },
            './TextProcessorHandler': { TextProcessorHandler: { removeSpaces(text) { return text.replace(/ /g, ''); } } },
            '../background/FuriganaHandler': {
                FuriganaType: { None: 0, Hiragana: 1 },
                FuriganaHandler: { async generateFuriganaFromContent(text) { return [{ surface: text }]; } },
            },
        };
        const context = vm.createContext({ exports: {}, console: quietConsole, require(name) { assert.ok(name in modules, name); return modules[name]; } });
        vm.runInContext(contentCode, context);
        assert.deepEqual(events, [], 'Loading a page must not trigger preloading.');
        assert.equal(snipListener({ action: actions.SnipPage }), undefined, 'Snipping must not await preload.');
        assert.deepEqual(events, ['overlay', 'preload']);
        events.length = 0;
        const result = selectionCallback({ left: 0, top: 0, width: 20, height: 20 });
        const captureEvents = ['hide', 'capture-start'];
        const disableAndReenablePopup = () => {
            const disabled = { [popupKey]: { oldValue: true, newValue: false } };
            settingsListener(disabled, 'local');
            assert.equal(popupAttached, true, 'Only the synced setting controls the popup.');
            settingsListener(disabled, 'sync');
            captureEvents.push('dismiss');
            assert.equal(popupAttached, false, 'Disabling the setting immediately dismisses the existing popup.');
            settingsListener({ [popupKey]: { oldValue: false, newValue: true } }, 'sync');
            assert.equal(popupAttached, false, 'Re-enabling the setting does not reopen the old popup.');
            assert.deepEqual(events, captureEvents);
        };
        await flush();
        assert.deepEqual(events, captureEvents, 'Status must not appear while screenshot capture is pending.');
        rejectPreload(new Error('Preload unavailable'));
        await flush();
        assert.deepEqual(events, captureEvents, 'A rejected preload must not fail the selection/capture.');
        if (disableDuring === 'capture') disableAndReenablePopup();
        completeCapture();
        await flush();
        captureEvents.push('capture-end', 'restore');
        const expectResult = showRecognizedTextPopup && !disableDuring;
        if (captureFails) {
            await result;
            if (expectResult) captureEvents.push('failure');
            assert.deepEqual(events, captureEvents);
            assert.equal(popupAttached, expectResult);
            assert.equal(shownText, undefined);
            assert.equal(copiedText, undefined);
            assert.equal(furiganaTypeRead, false);
            return;
        }
        if (backend === 'paddleonnx' && showRecognizedTextPopup && disableDuring !== 'capture') captureEvents.push('status');
        captureEvents.push('recognize');
        assert.deepEqual(events, captureEvents);
        if (disableDuring === 'recognition') disableAndReenablePopup();
        completeRecognition('日本語 OCR 2026');
        await result;
        await flush();
        if (expectResult) captureEvents.push('result');
        const outputText = backend === 'paddleonnx' ? '日本語 OCR 2026' : '日本語OCR2026';
        assert.deepEqual(events, captureEvents);
        assert.equal(popupAttached, expectResult);
        assert.equal(copiedText, outputText);
        assert.equal(shownText, expectResult ? outputText : undefined);
        assert.equal(furiganaTypeRead, expectResult);
        assert.deepEqual(furigana, expectResult ? { resultId: 1, tokens: [{ surface: outputText }], type: 1 } : undefined);
    });
}
