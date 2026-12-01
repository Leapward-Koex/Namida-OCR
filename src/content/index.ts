import { runtime, storage } from "webextension-polyfill";
import { NamidaMessage, NamidaMessageAction } from "../interfaces/message";
import { SelectionRect, SnipOverlay } from "./SnippingOverlay";
import { SaveHandler } from "./SaveHandler";
import { TesseractOcrHandler } from "../background/TesseractOcrHandler";
import { ScreenshotHandler } from "./ScreenshotHandler";
import { DEFAULT_SHOW_RECOGNIZED_TEXT_POPUP, Settings, StorageKey } from "../interfaces/Storage";
import { ClipboardHandler } from "./ClipboardHandler";
import { FloatingWindow } from "./FloatingWindowHandler";
import { TextProcessorHandler } from "./TextProcessorHandler";
import { FuriganaHandler, FuriganaType } from "../background/FuriganaHandler";

console.debug('Content script loaded');

// SnippingTool Class
class SnippingTool {
    private static logTag = `[${SnippingTool.name}]`;
    private overlay: SnipOverlay;
    private saveHandler: SaveHandler;
    private ocr: TesseractOcrHandler;
    private popupDisableGeneration = 0;

    constructor() {
        this.saveHandler = new SaveHandler();
        this.ocr = new TesseractOcrHandler();
        this.overlay = new SnipOverlay(this.onSelectionComplete.bind(this));
        storage.onChanged.addListener((changes, areaName) => {
            if (areaName === 'sync' && changes[StorageKey.ShowRecognizedTextPopup]?.newValue === false) {
                this.popupDisableGeneration += 1;
                FloatingWindow.removeWindow();
            }
        });
    }

    public setupMessageListener() {
        runtime.onMessage.addListener((message) => {
            if ((message as NamidaMessage).action === NamidaMessageAction.SnipPage) {
                console.debug(SnippingTool.logTag, "Going to show overlay over content")
                this.overlay.show();
                // Load Paddle while the user selects a region. Selection and
                // capture must not wait for initialization or fail with it.
                void runtime.sendMessage({ action: NamidaMessageAction.PreloadOcr }).catch((error) => {
                    console.warn(SnippingTool.logTag, 'OCR preload failed; the scan can retry initialization', error);
                });
            }
            return undefined;
        });
    }

    private async onSelectionComplete(selection: SelectionRect) {
        const screenshotHandler = new ScreenshotHandler(selection);
        const popupDisableGeneration = this.popupDisableGeneration;
        let showRecognizedTextPopup = DEFAULT_SHOW_RECOGNIZED_TEXT_POPUP;
        const canShowPopup = () => showRecognizedTextPopup && popupDisableGeneration === this.popupDisableGeneration;
        try {
            console.debug(SnippingTool.logTag, "Capturing screen");
            const captureSettings = await Settings.getCaptureSettings();
            const { backend: ocrBackend, upscale } = captureSettings;
            showRecognizedTextPopup = captureSettings.showRecognizedTextPopup;

            const restoreWindow = FloatingWindow.hideForCapture();
            let croppedDataURL: string;
            try {
                croppedDataURL = await screenshotHandler.captureAndCrop(upscale, ocrBackend);
            } finally {
                restoreWindow();
            }
            if (canShowPopup() && ocrBackend === 'paddleonnx') {
                FloatingWindow.showStatus("Scanning text...");
            }
            const recognizedText = await this.ocr.recognizeFromContent(croppedDataURL, ocrBackend);
            // Paddle's multilingual dictionary includes meaningful spaces. Keep
            // model output intact; Tesseract retains its existing Japanese cleanup.
            const outputText = ocrBackend === 'paddleonnx'
                ? recognizedText
                : TextProcessorHandler.removeSpaces(recognizedText);
            void ClipboardHandler.copyText(outputText);
            if (canShowPopup()) {
                const resultId = FloatingWindow.showResult(outputText);
                if (outputText) {
                    void this.addFurigana(outputText, resultId);
                }
            }
            if (await Settings.getSaveOcrCrop()) {
                console.debug(SnippingTool.logTag, "Saving Image");
                this.saveHandler.downloadImage(croppedDataURL, 'snippet.png');
            }
        } catch (error) {
            console.error(SnippingTool.logTag, 'Failed when creating selection and performing OCR', error);
            if (canShowPopup()) FloatingWindow.showFailure();
        }
    }

    private async addFurigana(text: string, resultId: number): Promise<void> {
        try {
            const type = await Settings.getFuriganaType();
            if (type === FuriganaType.None) return;
            const tokens = await FuriganaHandler.generateFuriganaFromContent(text);
            FloatingWindow.addFurigana(resultId, tokens, type);
        } catch (error) {
            console.warn(SnippingTool.logTag, 'Failed to add furigana', error);
        }
    }
}

const snippingTool = new SnippingTool();
snippingTool.setupMessageListener();
