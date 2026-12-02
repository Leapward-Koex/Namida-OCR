import type { PaddleAccelerationStatus } from '../background/ocr/PaddleWorkerProtocol';

export function describePaddleAcceleration(status: PaddleAccelerationStatus | null, gpuEnabled: boolean) {
    if (!status) {
        return { text: '', retryAvailable: false, detail: '' };
    }
    const preferenceChanged = status.requestedGpu !== gpuEnabled;
    const retryAvailable = !preferenceChanged && gpuEnabled && !!status.fallbackReason;
    let text = '';
    if (status.state === 'failed') {
        text = 'Could not scan text.';
    } else if (status.state === 'initializing') {
        text = 'Preparing to scan…';
    } else if (status.provider === 'webgpu') {
        text = status.successfulInferences > 0 ? 'Using GPU.' : 'GPU ready.';
    } else if (status.provider === 'wasm') {
        text = status.fallbackReason ? 'GPU unavailable. Using CPU.' : 'Using CPU.';
    }
    if (preferenceChanged) text = `${text} GPU setting applies on the next scan.`.trimStart();
    return { text, retryAvailable, detail: status.fallbackReason ?? status.lastError ?? '' };
}
