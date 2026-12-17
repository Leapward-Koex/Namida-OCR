import { readFile } from 'node:fs/promises';
import { expect, test } from './extension.fixtures';
import { NamidaMessageAction } from '../src/interfaces/message';

test('Paddle maps padded detector coordinates back to a whole 16px glyph', async ({ page, context, serviceWorker, extensionId }) => {
    const variant = process.env.NAMIDA_TEST_PADDLE_ONNX_MODEL_VARIANT || 'server';
    test.skip(process.env.NAMIDA_TEST_OCR_BACKEND !== 'paddleonnx' || variant !== 'server',
        'Pinned Chromium medium detector and recognizer');
    await context.route(/^https?:\/\//, route => route.abort());
    await serviceWorker.evaluate(() => chrome.storage.sync.set({
        OcrBackend: 'paddleonnx', OcrDebugArtifacts: true, PaddleOnnxGpuEnabled: true,
    }));
    // Synthetic fixture, centered black 犬 on white, Windows System.Drawing
    // DrawString with Yu Gothic Regular 12px and AntiAliasGridFit.
    const png = await readFile('tests/fixtures/images/paddle-tiny-inu.png');
    await page.goto(`chrome-extension://${extensionId}/ui/popup.html`);
    const result = await page.evaluate(async ({ recognize, debug, data }) => {
        const text = await chrome.runtime.sendMessage({ action: recognize, data });
        const snapshot = await chrome.runtime.sendMessage({ action: debug });
        return { text, runs: snapshot.pipeline.detectorRuns, box: snapshot.detectedGroups[0]?.box };
    }, {
        recognize: NamidaMessageAction.RecognizeImage, debug: NamidaMessageAction.GetLastOcrDebugSnapshot,
        data: 'data:image/png;base64,' + png.toString('base64'),
    });
    expect(result.runs).toBe(1);
    expect(result.box.width).toBeGreaterThan(8);
    expect(result.box.height).toBeGreaterThan(8);
    expect(result.text).toBe('犬');
});

test('Paddle returns empty text for blank light and dark images without recognition retries', async ({ page, context, serviceWorker, extensionId }) => {
    test.skip(process.env.NAMIDA_TEST_OCR_BACKEND !== 'paddleonnx', 'Paddle-specific integration contract');
    await context.route(/^https?:\/\//, route => route.abort());
    await serviceWorker.evaluate(async () => {
        await chrome.storage.sync.clear();
        await chrome.storage.sync.set({ OcrBackend: 'paddleonnx', OcrDebugArtifacts: true, PaddleOnnxGpuEnabled: true });
    });
    await page.goto(`chrome-extension://${extensionId}/ui/popup.html`);
    const result = await page.evaluate(async ({ recognize, debug }) => {
        const images = ['#fff', '#222'].map(color => {
            const canvas = document.createElement('canvas');
            canvas.width = 240; canvas.height = 120;
            const context = canvas.getContext('2d')!;
            context.fillStyle = color; context.fillRect(0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/png');
        });
        const texts = await Promise.all(images.map(data => chrome.runtime.sendMessage({ action: recognize, data })));
        const snapshot = await chrome.runtime.sendMessage({ action: debug });
        return { texts, snapshot };
    }, { recognize: NamidaMessageAction.RecognizeImage, debug: NamidaMessageAction.GetLastOcrDebugSnapshot });
    expect(result.texts).toEqual(['', '']);
    expect(result.snapshot.pipeline.detectorRuns).toBe(1);
    expect(result.snapshot.pipeline.recognitionRuns).toBe(0);
    expect(result.snapshot.pipeline.recovery).toEqual([]);
});
