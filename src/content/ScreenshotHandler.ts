import { runtime } from "webextension-polyfill";
import { NamidaMessageAction } from "../interfaces/message";
import { SelectionRect } from "./SnippingOverlay";
import { Upscaler } from "../background/Upscaler";
import { UpscaleMethod } from "../interfaces/UpscaleMethod";
import type { OcrBackendKind } from "../interfaces/Storage";

export { UpscaleMethod } from "../interfaces/UpscaleMethod";
export class ScreenshotHandler {
    private static logTag = `[${ScreenshotHandler.name}]`;
    constructor(private selection: SelectionRect) { }

    public async captureAndCrop(upscaleMethod: UpscaleMethod = UpscaleMethod.TensorFlow, backend?: OcrBackendKind): Promise<string> {
        try {
            console.debug(ScreenshotHandler.logTag, 'Capturing Screen')
            // The selection overlay was just removed. Two frames allow a paint
            // without it before the browser captures the composited tab.
            await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            const base64Image: string = await runtime.sendMessage({ action: NamidaMessageAction.CaptureFullScreen }) as string;
            if (!base64Image) {
                throw new Error("Failed to get screenshot of current tab")
            }
            console.debug(ScreenshotHandler.logTag, 'Captured Screen')

            console.debug(ScreenshotHandler.logTag, 'Cropping to selection')
            const screenshotImg = await this.loadImage(base64Image);
            // Gecko can queue canvas copies and PNG readback behind a compiling WebGPU graph.
            // Keep both ends of the capture copy on the CPU for Firefox Paddle snips.
            const canvasOptions = backend === 'paddleonnx' && runtime.getURL('').startsWith('moz-extension:')
                ? { willReadFrequently: true } : undefined;
            const fullCanvas = this.drawImageOnCanvas(screenshotImg, canvasOptions);
            const croppedCanvas = this.cropCanvas(fullCanvas, this.selection, canvasOptions);
            console.debug(ScreenshotHandler.logTag, 'Cropped to selection')

            if (upscaleMethod === UpscaleMethod.None) {
                return croppedCanvas.toDataURL('image/png');
            }
            else if (upscaleMethod === UpscaleMethod.Canvas) {
                console.debug(ScreenshotHandler.logTag, 'Upscaling using canvas')
                const dataUrl = Upscaler.upscaleCanvas(croppedCanvas, 4);
                console.debug(ScreenshotHandler.logTag, 'Upscaled using canvas')
                return dataUrl;
            }
            else {
                console.debug(ScreenshotHandler.logTag, 'Upscaling using tensorflow')
                const dataUrl = await Upscaler.upscaleImageWithAIFromContent(croppedCanvas);
                console.debug(ScreenshotHandler.logTag, 'Upscaled using tensorflow')
                return dataUrl
            }
        } catch (error) {
            console.error(ScreenshotHandler.logTag, 'Snipping failed:', error);
            throw error;
        }
    }

    private loadImage(src: string): Promise<HTMLImageElement> {
        return new Promise((resolve, reject) => {
            const img = new Image();
            img.crossOrigin = "anonymous";
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = src;
        });
    }

    private drawImageOnCanvas(img: HTMLImageElement, options?: CanvasRenderingContext2DSettings): HTMLCanvasElement {
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;

        const ctx = canvas.getContext('2d', options);
        if (!ctx) throw new Error('Unable to get canvas context');

        ctx.drawImage(img, 0, 0);
        return canvas;
    }

    private cropCanvas(canvas: HTMLCanvasElement, rect: SelectionRect, options?: CanvasRenderingContext2DSettings): HTMLCanvasElement {
        const croppedCanvas = document.createElement('canvas');
        croppedCanvas.width = rect.width;
        croppedCanvas.height = rect.height;

        const croppedCtx = croppedCanvas.getContext('2d', options);
        if (!croppedCtx) throw new Error('Unable to get cropped canvas context');

        croppedCtx.drawImage(
            canvas,
            rect.left,
            rect.top,
            rect.width,
            rect.height,
            0,
            0,
            rect.width,
            rect.height
        );

        return croppedCanvas;
    }
}
