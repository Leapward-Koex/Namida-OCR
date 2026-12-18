import * as ort from 'onnxruntime-web';
import { installPaddleWorker, PaddleWorkerScope } from './worker';
import { warmPaddlePipelines } from './warmPaddlePipelines';

// This entry point intentionally owns a separate ORT module instance and GPU device.
installPaddleWorker(globalThis as unknown as PaddleWorkerScope, ort,
    __NAMIDA_PADDLE_WEBGPU_PROGRAMS__ ? warmPaddlePipelines : undefined);
