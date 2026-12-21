import { expect, test } from './extension.fixtures';
import { NamidaMessageAction, type FuriganaToken } from '../src/interfaces/message';

const text = '<b> 日本語  \n\nかな';
const tokens: FuriganaToken[] = [
    { surface: '<b> ', reading: null },
    { surface: '日本語', reading: 'ニホンゴ' },
    { surface: '  \n\n', reading: null },
    { surface: 'かな', reading: 'カナ' },
];

test('copies OCR with the popup on or off and applies readings only to the active result', async ({ page, context, serviceWorker, extensionId }) => {
    await serviceWorker.evaluate(() => chrome.storage.sync.set({
        OcrBackend: 'paddleonnx', UpscalingMode: 'none', FuriganaType: 'none',
        SaveOcrCrop: false, ShowSpeakButton: false, WindowTimeout: '-1',
    }));
    const cdp = await context.newCDPSession(page);
    const executionContexts: Array<{ id: number; origin: string }> = [];
    cdp.on('Runtime.executionContextCreated', ({ context }) => executionContexts.push(context));
    await cdp.send('Runtime.enable');
    await page.goto('/ocr-page.html');
    // Sites can target the overlay's descendants directly, including ruby and rt.
    await page.addStyleTag({ content: 'body, body * { font-family: serif !important; }' });
    await page.bringToFront();
    const contentContext = () => executionContexts.find((entry) => entry.origin === `chrome-extension://${extensionId}`);
    await expect.poll(contentContext).toBeDefined();
    const inContent = async (expression: string) => {
        const reply = await cdp.send('Runtime.evaluate', {
            contextId: contentContext()!.id, expression, returnByValue: true,
        });
        expect(reply.exceptionDetails).toBeUndefined();
        return reply.result.value;
    };
    await inContent(`(${installProbe.toString()})(${JSON.stringify({
        capture: NamidaMessageAction.CaptureFullScreen, recognize: NamidaMessageAction.RecognizeImage,
        furigana: NamidaMessageAction.GenerateFurigana, preload: NamidaMessageAction.PreloadOcr, text,
    })})`);

    const floatingWindow = page.getByTestId('namida-floating-window');
    const result = page.getByTestId('namida-floating-window-text');
    const progress = () => inContent('globalThis.furiganaProbe.progress()');
    const replyWithReadings = () => inContent(`globalThis.furiganaProbe.reply(${JSON.stringify(tokens)})`);
    const snip = async (mode: 'none' | 'hiragana' | 'katakana') => {
        await serviceWorker.evaluate(type => chrome.storage.sync.set({ FuriganaType: type }), mode);
        await serviceWorker.evaluate(async action => {
            const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
            if (!tab.id) throw new Error('Furigana test has no active tab.');
            await chrome.tabs.sendMessage(tab.id, { action });
        }, NamidaMessageAction.SnipPage);
        await expect(page.getByTestId('namida-snip-overlay')).toBeVisible();
        await page.mouse.move(10, 10);
        await page.mouse.down();
        await page.mouse.move(100, 100);
        await page.mouse.up();
    };

    await snip('none');
    await expect.poll(progress).toEqual({ copies: [text], requested: [] });
    expect(await result.textContent()).toBe(text);
    await expect(result.locator('ruby,b')).toHaveCount(0);
    const family = await result.evaluate(element => getComputedStyle(element).fontFamily);
    expect(family).toMatch(/^system-ui, .*sans-serif$/);
    await expect(page.locator('#fixture-copy')).toHaveCSS('font-family', 'serif');

    await snip('hiragana');
    // The tokenizer response is still held. The base text and clipboard are ready.
    await expect.poll(progress).toEqual({ copies: [text, text], requested: [text] });
    expect(await result.textContent()).toBe(text);
    await expect(result.locator('rt')).toHaveCount(0);
    await replyWithReadings();
    await expect(result.locator('rt')).toHaveText('にほんご');
    await expect(result.locator('ruby')).toHaveAttribute('lang', 'ja');
    const fonts = (elements: Element[]) => [...new Set(elements.map(element => getComputedStyle(element).fontFamily))];
    expect(await floatingWindow.locator('*').evaluateAll(fonts)).toEqual([family]);
    expect(await result.evaluate(element => {
        const copy = element.cloneNode(true) as HTMLElement;
        copy.querySelectorAll('rt').forEach(reading => reading.remove());
        return copy.textContent;
    })).toBe(text);
    await expect(result.locator('b')).toHaveCount(0);

    await snip('katakana');
    await expect.poll(progress).toEqual({ copies: [text, text, text], requested: [text, text] });
    await page.getByTestId('namida-floating-window').getByRole('button', { name: '×' }).click();
    await expect(result).toHaveCount(0);

    // Same text in another result still has a distinct identity.
    await snip('katakana');
    await expect.poll(progress).toEqual({ copies: [text, text, text, text], requested: [text, text, text] });
    await replyWithReadings();
    expect(await result.textContent()).toBe(text);
    await expect(result.locator('rt')).toHaveCount(0);
    await replyWithReadings();
    await expect(result.locator('rt')).toHaveText('ニホンゴ');

    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/ui/popup.html`);
    await expect(popup.locator('#furigana-example')).toHaveAttribute('lang', 'ja');
    await expect(popup.locator('#furigana-example rt').first()).toBeVisible();
    expect(await popup.locator('body, h1, label, input, button, select, option, ruby, rt').evaluateAll(fonts)).toEqual([family]);
    const showPopup = popup.getByRole('checkbox', { name: 'Show scan results on the page' });
    await expect(showPopup).toBeChecked();
    await showPopup.uncheck();
    await expect(floatingWindow).toHaveCount(0);

    await popup.reload();
    await expect(popup.locator('#ocr-backend')).toHaveValue('paddleonnx');
    await expect(showPopup).not.toBeChecked();
    await page.bringToFront();
    await snip('katakana');
    await expect.poll(progress).toEqual({ copies: [text, text, text, text, text], requested: [text, text, text] });
    await expect(floatingWindow).toHaveCount(0);
    await cdp.detach();
});

test('tokenizes using bundled dictionary assets with network access disabled', async ({ context, page, extensionId }) => {
    await context.setOffline(true);
    await page.goto(`chrome-extension://${extensionId}/ui/popup.html`);
    const results = await page.evaluate(async action => {
        const generate = (data: string): Promise<FuriganaToken[]> => chrome.runtime.sendMessage({ action, data });
        return Promise.all([generate('大人気の俳優'), generate('大人気の俳優に大人気ないと言った。')]);
    }, NamidaMessageAction.GenerateFurigana);
    expect(results[0]).toEqual([
        { surface: '大人気', reading: 'ダイニンキ' }, { surface: 'の', reading: 'ノ' }, { surface: '俳優', reading: 'ハイユウ' },
    ]);
    expect(results[1].map(token => token.surface).join('')).toBe('大人気の俳優に大人気ないと言った。');
    expect(results[1].filter(token => token.surface === '大人気').map(token => token.reading)).toEqual(['ダイニンキ', 'オトナゲ']);
});

// Runs in the extension content script's isolated world.
function installProbe({ capture, recognize, furigana, preload, text }: { capture: number; recognize: number; furigana: number; preload: number; text: string }) {
    const copies: string[] = [];
    const requested: string[] = [];
    const pending: Array<(tokens: FuriganaToken[]) => void> = [];
    Object.assign(globalThis, { furiganaProbe: {
        progress: () => ({ copies, requested }),
        reply: (tokens: FuriganaToken[]) => pending.shift()!(tokens),
    } });
    navigator.clipboard.writeText = async value => { copies.push(value); };
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 120;
    const screenshot = canvas.toDataURL('image/png');
    const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = ((...args: unknown[]) => {
        const message = args.find(arg => typeof arg === 'object' && arg !== null && 'action' in arg) as { action: number; data: string } | undefined;
        const callback = args.at(-1);
        const respond = (value: unknown) => {
            if (typeof callback !== 'function') return Promise.resolve(value);
            queueMicrotask(() => callback(value));
        };
        if (message?.action === capture) return respond(screenshot);
        if (message?.action === recognize) return respond(text);
        if (message?.action === preload) return respond(undefined);
        if (message?.action === furigana) {
            requested.push(message.data);
            if (typeof callback !== 'function') return new Promise(resolve => pending.push(resolve));
            pending.push(value => { void respond(value); });
            return;
        }
        return Reflect.apply(sendMessage, chrome.runtime, args);
    }) as typeof chrome.runtime.sendMessage;
}
