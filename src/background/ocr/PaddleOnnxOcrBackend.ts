import { runtime } from 'webextension-polyfill';
import type { PaddleAccelerationStatus, PaddleModelOutput } from './PaddleWorkerProtocol';
import { PSM } from 'tesseract.js';
import type { OcrBackend } from './OcrBackend';
import { PaddleOnnxRuntime } from './PaddleOnnxRuntime';
import { PaddleFirefoxRuntime } from './PaddleFirefoxRuntime';
import { assertDetectionTensor, assertCtcOutput } from './PaddleOnnxModelContract';
import {
    prepareDetectorInput, prepareRecognizerInput, decodeCtcWinners,
    type PaddleModelManifest, type CtcResult, type PreparedModelInput, type RgbaImage,
} from './PaddleModelPipeline';
import { postProcessDb, type DbBox } from './PaddleDbPostProcess';
import { rectifyTextLine } from './PaddleCropGeometry';
import { decodePaddleImage, encodePaddleImage, upscalePaddleImage } from './PaddleImage';
import { canvasAddsText, canvasRetryReason, type PaddleLine } from './PaddleCanvasRetry';
import { orderTextRegions, regionBounds } from './PaddleReadingOrder';
import type { OcrDebugCandidateSnapshot, OcrDebugCropSnapshot, OcrDebugSnapshot } from './OcrDebugSnapshot';

const MANIFEST_PATH = 'libs/paddleocr/paddleocr-manifest.json';

function bundledModels(manifest: PaddleModelManifest) {
    return [
        { key: 'detector', path: manifest.detector.model_path },
        { key: 'recognizer', path: manifest.recognizer.model_path, outputClasses: manifest.recognizer.output_classes },
    ];
}

/** Local PP-OCRv6: detector -> DB quadrilaterals -> rectified lines -> greedy CTC.
 * Optional upstream document/orientation models are not part of the bundled pair.
 * Layout and recovery must not silently change the model's input/output contract.
 */
export class PaddleOnnxOcrBackend implements OcrBackend {
    private static readonly onnx = !__NAMIDA_PADDLE_ONNX_DISABLE_WASM_FALLBACK__
        && runtime.getURL('').startsWith('moz-extension:') ? new PaddleFirefoxRuntime() : new PaddleOnnxRuntime();
    private static manifestPromise: Promise<PaddleModelManifest> | null = null;
    private static dictionaryPromise: Promise<string[]> | null = null;
    private static queue: Promise<void> = Promise.resolve();
    private debugEnabled = false;
    private lastDebugSnapshot: OcrDebugSnapshot | null = null;

    public init(): Promise<void> {
        return PaddleOnnxOcrBackend.enqueue(async () => {
            const manifest = await this.getManifest();
            await Promise.all([
                this.getDictionary(),
                PaddleOnnxOcrBackend.onnx.initialize(bundledModels(manifest)),
            ]);
        });
    }

    public setDebugEnabled(enabled: boolean): void {
        this.debugEnabled = enabled;
        if (!enabled) this.lastDebugSnapshot = null;
    }

    public setGpuEnabled(enabled: boolean): Promise<void> {
        return PaddleOnnxOcrBackend.enqueue(() => PaddleOnnxOcrBackend.onnx.setGpuEnabled(enabled));
    }

    public getLastDebugSnapshot(): OcrDebugSnapshot | null { return this.lastDebugSnapshot; }

    public getAccelerationStatus(): PaddleAccelerationStatus { return PaddleOnnxOcrBackend.onnx.getStatus(); }

    public retryGpu(): Promise<void> {
        return PaddleOnnxOcrBackend.enqueue(() => PaddleOnnxOcrBackend.onnx.retryGpu());
    }

    public terminate(): Promise<void> {
        return PaddleOnnxOcrBackend.enqueue(() => PaddleOnnxOcrBackend.onnx.terminate());
    }

    public recognize(dataUrl: string, pageSegMode: PSM): Promise<string> {
        // One request owns both shared sessions through its complete pipeline.
        return PaddleOnnxOcrBackend.enqueue(async () => {
            this.lastDebugSnapshot = null;
            const startedAt = performance.now();
            const manifest = await this.getManifest();
            return PaddleOnnxOcrBackend.onnx.withRecognition(bundledModels(manifest),
                () => this.recognizeImage(dataUrl, pageSegMode, manifest, startedAt));
        });
    }

    private static enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const job = this.queue.then(operation);
        this.queue = job.then(() => undefined, () => undefined);
        return job;
    }

    private async recognizeImage(dataUrl: string, pageSegMode: PSM, manifest: PaddleModelManifest, startedAt: number): Promise<string> {
        const debug = this.debugEnabled;
        const [dictionary, image] = await Promise.all([this.getDictionary(), decodePaddleImage(dataUrl)]);
        const runs = { detectorRuns: 0, recognitionRuns: 0 };
        const native = await this.recognizePass(image, pageSegMode, manifest, dictionary, debug, runs);
        const reason = canvasRetryReason(image, native.lines, native.detected);
        let selected = native;
        let selectedImage = image;
        const recovery: string[] = [];
        if (reason) {
            try {
                const scaled = upscalePaddleImage(image);
                const retry = await this.recognizePass(scaled, pageSegMode, manifest, dictionary, debug, runs);
                if (canvasAddsText(native.text, retry.text)) {
                    selected = retry;
                    selectedImage = scaled;
                }
                recovery.push(`canvas-4x:${reason}:${selected === retry ? 'accepted' : 'kept-native'}`);
                console.debug('[PaddleOnnxOcrBackend] Canvas retry', recovery[0]);
            } catch (error) {
                if (!native.text.trim()) throw error;
                recovery.push(`canvas-4x:${reason}:failed`);
                console.warn('[PaddleOnnxOcrBackend] Canvas retry failed, keeping native text', error);
            }
        }
        if (debug && this.debugEnabled) {
            const tokens = selected.lines.flatMap(line => line.result.tokens);
            // This snapshot belongs to the completed snip, before a ready GPU can take over.
            const acceleration = this.getAccelerationStatus();
            acceleration.lastRecognitionProvider = acceleration.provider ?? undefined;
            const candidate = selected.text.length ? debugCandidate('detected-lines', {
                text: selected.text, tokens,
                confidence: tokens.reduce((sum, token) => sum + token.confidence, 0) / Math.max(1, tokens.length),
            }) : null;
            this.lastDebugSnapshot = {
                schemaVersion: 2, backend: 'paddleonnx', createdAt: new Date().toISOString(), pageSegMode,
                workingImageDataUrl: selected === native ? dataUrl : await encodePaddleImage(selectedImage),
                ...(selected === native ? {} : { sourceImageDataUrl: dataUrl }),
                candidates: { detected: candidate, selected: candidate, fullCrop: null, projected: null },
                detectedGroups: selected.debugGroups, projectedGroups: [], fullCrop: null,
                pipeline: {
                    modelVariant: manifest.variant, direction: selected.direction,
                    detectorInputShape: selected.detectorShape,
                    detectorParameters: { ...manifest.detector }, recognitionParameters: { ...manifest.recognizer },
                    ...runs, recovery, elapsedMs: performance.now() - startedAt,
                    acceleration,
                },
            };
        }
        return selected.text;
    }

    private async recognizePass(
        image: RgbaImage, pageSegMode: PSM, manifest: PaddleModelManifest, dictionary: string[],
        debug: boolean, runs: { detectorRuns: number; recognitionRuns: number },
    ) {
        const detectorInput = prepareDetectorInput(image, manifest.detector);
        runs.detectorRuns++;
        const boxes = await this.detect(detectorInput, manifest);
        const layout = orderTextRegions(boxes,
            pageSegMode === PSM.SINGLE_BLOCK_VERT_TEXT ? 'vertical'
                : pageSegMode === PSM.SINGLE_BLOCK ? 'horizontal' : undefined);
        const lines: PaddleLine[] = [];
        const debugGroups: OcrDebugCropSnapshot[] = [];

        for (const [index, box] of layout.regions.entries()) {
            const crop = rectifyTextLine(image, box.points);
            if (!crop.width || !crop.height) continue;
            const input = prepareRecognizerInput(crop, manifest.recognizer);
            runs.recognitionRuns++;
            const result = await this.recognizeLine(input, manifest, dictionary);
            const accepted = result.text.length > 0 && result.confidence >= manifest.recognizer.score_threshold;
            if (accepted) lines.push({ box, result });
            if (debug) {
                const id = `line-${index}`;
                const candidate = debugCandidate(id, result);
                const imageDataUrl = await encodePaddleImage(crop);
                debugGroups.push({
                    id, source: 'detector', imageDataUrl,
                    box: { ...regionBounds(box), averageScore: box.score, points: box.points },
                    selectedCandidate: accepted ? candidate : null,
                    attempts: [{
                        id, candidate, imageDataUrl, normalized: false, rotated: crop.rotated,
                        selected: accepted, tokens: result.tokens, inputShape: input.dims,
                        contentWidth: input.contentWidth, widthClamped: input.widthClamped,
                    }],
                });
            }
        }

        return {
            text: lines.map(line => line.result.text).join('\n'), lines, detected: boxes.length,
            direction: layout.direction, detectorShape: detectorInput.dims, debugGroups,
        };
    }

    private detect(input: PreparedModelInput, manifest: PaddleModelManifest): Promise<DbBox[]> {
        return this.runModel('detector', manifest.detector.model_path, input, output => {
            assertDetectionTensor(output);
            return postProcessDb(output.data as Float32Array, output.dims[3], output.dims[2],
                input.sourceWidth, input.sourceHeight, {
                    paddedSource: input.paddedSource,
                    threshold: manifest.detector.threshold,
                    boxThreshold: manifest.detector.box_score_threshold,
                    unclipRatio: manifest.detector.unclip_ratio,
                    maxCandidates: manifest.detector.max_candidates,
                });
        });
    }

    private recognizeLine(input: PreparedModelInput, manifest: PaddleModelManifest, dictionary: string[]): Promise<CtcResult> {
        return this.runModel('recognizer', manifest.recognizer.model_path, input, output => {
            assertCtcOutput(output, dictionary.length + 1);
            return decodeCtcWinners(output.data, dictionary);
        });
    }

    private async runModel<T>(key: string, modelPath: string, input: PreparedModelInput, read: (output: PaddleModelOutput) => T): Promise<T> {
        return read(await PaddleOnnxOcrBackend.onnx.run(key, modelPath, input));
    }

    private getManifest(): Promise<PaddleModelManifest> {
        return PaddleOnnxOcrBackend.manifestPromise ??= fetch(runtime.getURL(MANIFEST_PATH)).then(async response => {
            if (!response.ok) throw new Error(`Failed to load local PaddleOCR manifest: ${response.status}`);
            const manifest = await response.json() as PaddleModelManifest;
            if (manifest.model_version !== 'PP-OCRv6' || manifest.detector.channel_order !== 'BGR'
                || manifest.recognizer.channel_order !== 'BGR' || manifest.detector.use_dilation
                || manifest.detector.score_mode !== 'fast' || manifest.detector.min_box_size !== 3
                || manifest.recognizer.normalized_padding !== 0 || manifest.recognizer.output_activation !== 'softmax'
                || manifest.recognizer.blank_index !== 0 || manifest.recognizer.rotation_aspect_threshold !== 1.5
                || !Number.isFinite(manifest.recognizer.score_threshold)
                || manifest.recognizer.score_threshold < 0 || manifest.recognizer.score_threshold > 1) {
                throw new Error('The bundled PaddleOCR metadata does not match the supported PP-OCRv6 inference contract.');
            }
            return manifest;
        }).catch(error => { PaddleOnnxOcrBackend.manifestPromise = null; throw error; });
    }

    private getDictionary(): Promise<string[]> {
        return PaddleOnnxOcrBackend.dictionaryPromise ??= this.getManifest().then(async manifest => {
            const response = await fetch(runtime.getURL(`libs/paddleocr/${manifest.recognizer.dict_path}`));
            if (!response.ok) throw new Error(`Failed to load local PaddleOCR dictionary: ${response.status}`);
            // Remove only the file terminator. A literal space is a model class.
            const dictionary = (await response.text()).replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
            if (dictionary.some(token => !token.length) || dictionary.length + 1 !== manifest.recognizer.output_classes) {
                throw new Error('PaddleOCR dictionary does not match the declared CTC output classes.');
            }
            return dictionary;
        }).catch(error => { PaddleOnnxOcrBackend.dictionaryPromise = null; throw error; });
    }
}

function debugCandidate(id: string, result: CtcResult): OcrDebugCandidateSnapshot {
    return { id, text: result.text, confidence: result.confidence * 100 };
}

export { PaddleOnnxOcrBackend as ConfiguredOcrBackend };
