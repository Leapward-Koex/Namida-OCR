import type { PaddleModelOutput } from './PaddleWorkerProtocol';

type TensorData = { type: string; dims: readonly number[]; readonly data: unknown };
type Float32TensorData = TensorData & { type: 'float32'; readonly data: Float32Array };

/** The bundled DB detector emits one float32 probability map per image. */
export function assertDetectionTensor(tensor: TensorData | undefined): asserts tensor is Float32TensorData {
    assertFloat32Tensor(tensor, 'detector', 4);
    if (tensor.dims[0] !== 1 || tensor.dims[1] !== 1) {
        throw contractError('detector', `expected shape [1, 1, H, W], received [${tensor.dims.join(', ')}]`);
    }
}

/** Run in the worker while ORT still owns the full softmax tensor. Greedy CTC
 * needs just the first maximum and its probability at each timestep. */
export function compactCtcOutput(tensor: TensorData | undefined): PaddleModelOutput {
    assertFloat32Tensor(tensor, 'recognizer', 3);
    const [batch, steps, classes] = tensor.dims;
    // Float32 represents all class indices exactly up to this bound.
    if (batch !== 1 || classes < 2 || classes > 2 ** 24) {
        throw contractError('recognizer', `expected shape [1, T, classes] with a blank and vocabulary, received [${tensor.dims}]`);
    }
    const pairs = new Float32Array(2 * steps);
    const probabilities = tensor.data;
    for (let step = 0; step < steps; step++) {
        const offset = step * classes;
        let best = 0;
        let confidence = -Infinity;
        for (let index = 0; index < classes; index++) {
            const probability = probabilities[offset + index];
            if (!(probability >= -1e-6 && probability <= 1 + 1e-6)) {
                throw contractError('recognizer', 'CTC output must contain probabilities, not logits or non-finite values');
            }
            if (probability > confidence) {
                best = index;
                confidence = probability;
            }
        }
        pairs[step * 2] = best;
        pairs[step * 2 + 1] = confidence;
    }
    return { type: 'float32', dims: [1, steps, 2], ctcClasses: classes, data: pairs };
}

/** Verify the original vocabulary size even if the absent class never won. */
export function assertCtcOutput(output: PaddleModelOutput, expectedClasses: number): void {
    assertFloat32Tensor(output, 'recognizer', 3);
    if (output.dims[0] !== 1 || output.dims[2] !== 2 || output.ctcClasses !== expectedClasses) {
        throw contractError(
            'recognizer',
            `expected [1, T, 2] pairs from ${expectedClasses - 1} dictionary entries plus CTC blank, `
                + `received [${output.dims}] from ${output.ctcClasses} classes`,
        );
    }
    for (let i = 0; i < output.data.length; i += 2) {
        const index = output.data[i], confidence = output.data[i + 1];
        if (!Number.isInteger(index) || index < 0 || index >= expectedClasses
            || !(confidence >= -1e-6 && confidence <= 1 + 1e-6)) {
            throw contractError('recognizer', 'invalid CTC class or probability');
        }
    }
}

function assertFloat32Tensor(
    tensor: TensorData | undefined,
    model: string,
    rank: number,
): asserts tensor is Float32TensorData {
    if (!tensor) {
        throw contractError(model, 'the model did not return its output tensor');
    }
    if (tensor.type !== 'float32') {
        throw contractError(model, `expected float32 output, received ${tensor.type}`);
    }
    if (tensor.dims.length !== rank || !tensor.dims.every((dimension) => Number.isSafeInteger(dimension) && dimension > 0)) {
        throw contractError(model, `expected ${rank} positive safe-integer dimensions, received [${tensor.dims.join(', ')}]`);
    }
    const expectedLength = tensor.dims.reduce((length, dimension) => length * dimension, 1);
    if (!Number.isSafeInteger(expectedLength)) {
        throw contractError(model, `output dimensions exceed the safe element-count range: [${tensor.dims.join(', ')}]`);
    }
    let data: unknown;
    try {
        data = tensor.data;
    } catch {
        throw contractError(model, 'output data is not accessible on the CPU');
    }
    if (!(data instanceof Float32Array)) {
        throw contractError(model, 'expected output data backed by Float32Array');
    }
    if (data.length !== expectedLength) {
        throw contractError(model, `shape requires ${expectedLength} values, received ${data.length}`);
    }
}

function contractError(model: string, detail: string): Error {
    return new Error(`PaddleOCR ${model} model contract mismatch: ${detail}. Check the bundled model and dictionary integration.`);
}
