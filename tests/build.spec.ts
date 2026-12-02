import { test, expect } from './extension.fixtures';

test('popup identifies its bundled build without starting OCR, offline', async ({ context, page, extensionId, serviceWorker }) => {
    await context.setOffline(true);
    await page.goto(`chrome-extension://${extensionId}/ui/popup.html`);
    const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
    await expect(page.locator('#build-version')).toHaveText(manifest.version_name!);
    await expect(page.locator('#build-version')).toHaveAttribute('title', `Extension version ${manifest.version}`);
    const info = await page.evaluate(async () => (await fetch('../build-info.json')).json());
    expect(info.version).toBe(manifest.version);
    expect(info.versionName).toBe(manifest.version_name);
    expect(info.commit).toMatch(/^[a-f0-9]{40}$/);
    expect(info.browser).toBe('chrome');
    const usesPaddle = info.ocrBackend === 'paddleonnx';
    await expect(page.getByLabel('OCR engine')).toHaveValue(usesPaddle ? 'paddleonnx' : 'tesseract');
    await expect(page.locator(usesPaddle ? '#paddle-settings' : '#tesseract-settings')).toBeVisible();
    expect(await serviceWorker.evaluate(() => chrome.storage.sync.get('OcrBackend'))).toEqual({});
    expect(await serviceWorker.evaluate(() => chrome.offscreen.hasDocument())).toBe(false);
});

test('popup updates its speech controls when a Japanese voice becomes available', async ({ page, extensionId }) => {
    await page.addInitScript(() => {
        Object.defineProperty(window.speechSynthesis, 'getVoices', {
            configurable: true,
            value: () => [],
        });
    });
    await page.goto(`chrome-extension://${extensionId}/ui/popup.html`);

    const guidance = page.locator('#speech-status');
    const voiceSelect = page.getByLabel('Japanese voice');
    const preview = page.getByRole('button', { name: 'Preview voice', includeHidden: true });
    await expect(guidance).toBeVisible();
    await expect(guidance).toContainText('Install a Japanese language pack');
    await expect(voiceSelect).toBeHidden();
    await expect(preview).toBeHidden();

    await page.evaluate(() => {
        Object.defineProperty(window.speechSynthesis, 'getVoices', {
            value: () => [{ voiceURI: 'test-ja-JP', name: 'Test Japanese voice', lang: 'ja-JP' }],
        });
        window.speechSynthesis.dispatchEvent(new Event('voiceschanged'));
    });

    await expect(voiceSelect).toBeVisible();
    await expect(voiceSelect.locator('option')).toHaveText(['Test Japanese voice']);
    await expect(voiceSelect).toHaveValue('test-ja-JP');
    await expect(preview).toBeVisible();
    await expect(guidance).toBeHidden();
});
