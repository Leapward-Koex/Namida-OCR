import { assertDetectionTensor, assertRecognitionClassCount } from './PaddleOnnxModelContract';
import { PaddleOnnxRuntime } from './PaddleOnnxRuntime';
import type {
    PaddleAccelerationStatus, PaddleExecutionProvider, PaddleModelInput, PaddleModelOutput, PaddleWorkerModel,
} from './PaddleWorkerProtocol';

/** The backend queue owns each entire snip and all foreground lifecycle changes.
 * Only the isolated GPU warmup runs concurrently with it. */
export class PaddleFirefoxRuntime {
    private active = new PaddleOnnxRuntime(false);
    private candidate: { runtime: PaddleOnnxRuntime; ready: boolean } | null = null;
    private requestedGpu = true;
    private promoted = false;
    private recognitionInProgress = false;
    private generationOffset = 0;
    private warmupFailure?: string;
    private lastRecognitionProvider?: PaddleExecutionProvider;
    private models: PaddleWorkerModel[] = [];

    public getStatus(): PaddleAccelerationStatus {
        const status = this.active.getStatus();
        return {
            ...status, requestedGpu: this.requestedGpu, gpuWarming: this.candidate !== null,
            generation: this.generationOffset + status.generation,
            lastRecognitionProvider: this.lastRecognitionProvider,
            fallbackReason: this.warmupFailure ?? status.fallbackReason,
        };
    }

    public async initialize(models: PaddleWorkerModel[]): Promise<void> {
        await this.active.initialize(models);
        this.models = models;
        this.startWarmup();
    }

    public async withRecognition<T>(models: PaddleWorkerModel[], operation: () => Promise<T>): Promise<T> {
        this.recognitionInProgress = true;
        try {
            // Direct OCR requests can arrive without a preceding snip-mode preload.
            await this.initialize(models);
            const result = await operation();
            this.lastRecognitionProvider = this.active.getStatus().provider ?? undefined;
            return result;
        } finally {
            this.recognitionInProgress = false;
            this.promoteWhenReady();
        }
    }

    public run(key: string, path: string, input: PaddleModelInput): Promise<PaddleModelOutput> {
        return this.active.run(key, path, input);
    }

    public async setGpuEnabled(enabled: boolean): Promise<void> {
        if (this.requestedGpu === enabled) return;
        this.requestedGpu = enabled;
        this.cancelCandidate();
        await this.active.setGpuEnabled(false);
        this.promoted = false;
        this.warmupFailure = undefined;
        this.lastRecognitionProvider = undefined;
    }

    public async retryGpu(): Promise<void> {
        if (!this.requestedGpu) throw new Error('Enable GPU acceleration before retrying it.');
        this.cancelCandidate();
        this.promoted = false;
        this.warmupFailure = undefined;
        await this.active.setGpuEnabled(false);
        if (this.models.length) await this.initialize(this.models);
    }

    public async terminate(): Promise<void> {
        this.cancelCandidate();
        await this.active.terminate();
        await this.active.setGpuEnabled(false);
        this.promoted = false;
        this.models = [];
        this.warmupFailure = undefined;
        this.lastRecognitionProvider = undefined;
    }

    private startWarmup(): void {
        if (!this.requestedGpu || this.candidate || this.promoted || this.warmupFailure) return;
        const detector = this.models.find(model => model.key === 'detector');
        const recognizer = this.models.find(model => model.key === 'recognizer');
        if (!detector || !recognizer) return;

        const gpu = new PaddleOnnxRuntime();
        this.candidate = { runtime: gpu, ready: false };
        // At width 320 the recognizer's downsampled widths fit vectorized GPU kernels.
        // Width 331 also exercises partial tiles after downsampling. Warm both on the
        // same sessions so the first longer line can reuse those pipelines.
        const probes = [
            // A small map also reaches the detector's small-matrix kernels.
            { model: detector, inputs: [zeros(64, 128)], validate: assertDetectionTensor },
            { model: recognizer, inputs: [zeros(48, 320), zeros(48, 331)], validate: (out: PaddleModelOutput) =>
                assertRecognitionClassCount(out, recognizer.outputClasses!) },
        ];
        void gpu.warmup(probes).then(() => {
            if (this.candidate?.runtime !== gpu) return;
            this.candidate.ready = true;
            this.promoteWhenReady();
        }, error => {
            if (this.candidate?.runtime === gpu) this.failWarmup(error);
        });
    }

    private promoteWhenReady(): void {
        const candidate = this.candidate;
        if (!candidate?.ready || this.recognitionInProgress) return;
        const status = candidate.runtime.getStatus();
        // Device loss can invalidate a warmed worker while a foreground snip finishes.
        if (status.provider !== 'webgpu' || status.state !== 'ready') {
            this.failWarmup(status.lastError ?? 'WebGPU became unavailable before handoff.');
            return;
        }
        const previous = this.active;
        this.generationOffset += previous.getStatus().generation;
        this.active = candidate.runtime;
        this.candidate = null;
        this.promoted = true;
        void previous.terminate();
    }

    private failWarmup(error: unknown): void {
        this.warmupFailure = error instanceof Error ? error.message : String(error);
        this.cancelCandidate();
        console.warn('[PaddleFirefoxRuntime] WebGPU warmup failed; continuing OCR on WASM', this.warmupFailure);
    }

    private cancelCandidate(): void {
        const candidate = this.candidate;
        this.candidate = null;
        candidate?.runtime.cancelWarmup();
    }
}

function zeros(height: number, width: number): PaddleModelInput {
    return { dims: [1, 3, height, width], data: new Float32Array(3 * height * width) };
}
