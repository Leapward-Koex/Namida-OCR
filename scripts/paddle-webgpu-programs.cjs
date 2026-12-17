const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { compileFunction } = require('node:vm');

// Build-time only. Use the installed JSEP emitters so the warmup shaders match
// the WGSL that ORT will send to the same device, down to the whitespace.
// ORT exposes no public shader generation API. On an upgrade, check the recipes
// and pipeline descriptors against a fresh Chromium server-model capture.
function createJsepLoader() {
    const root = path.resolve(path.dirname(require.resolve('onnxruntime-web')), '..');
    const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (version !== '1.24.3') {
        throw new Error('Paddle WebGPU recipes require onnxruntime-web 1.24.3. '
            + 'Found ' + version + '. Revalidate JSEP shader generation before upgrading.');
    }

    // Resolve JSEP's relative TS imports locally without modifying Node's
    // module hooks or writing generated JS to the dependency directory.
    const ts = require('typescript');
    const cache = new Map();
    function load(file) {
        const filename = file + '.ts';
        if (cache.has(filename)) return cache.get(filename);
        const source = readFileSync(filename, 'utf8').replace(/\r\n?/g, '\n');
        const { outputText } = ts.transpileModule(source, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
        });
        const exports = {};
        cache.set(filename, exports);
        const localRequire = name => name.startsWith('.')
            ? load(path.resolve(path.dirname(filename), name))
            : createRequire(filename)(name);
        compileFunction(outputText, ['exports', 'require'], { filename })(exports, localRequire);
        return exports;
    }
    return file => load(path.join(root, 'lib/wasm/jsep/webgpu', file));
}

// Synthetic tensor metadata selects JSEP's code paths. The actual snip sizes
// are supplied by ORT as uniforms during inference. No model data is needed.
function matrixPrograms(load, tensor) {
    const { createMatmulProgramInfo } = load('ops/3rd-party/matmul_packed_webgpu');
    const { createConv2DMatMulProgramInfo } = load('ops/3rd-party/conv2d_mm_webgpu');
    const { createConvTranspose2DProgramInfo } = load('ops/3rd-party/conv_backprop_webgpu');
    const { parseInternalActivationAttributes } = load('ops/fuse-utils');

    // Omitted activation means no bias. An empty string selects bias alone.
    function matmul(a, b, activation) {
        const inputs = [tensor(a), tensor(b)];
        const columns = b.at(-1);
        if (activation !== undefined) inputs.push(tensor([columns]));
        const attrs = parseInternalActivationAttributes({ activation });
        const output = [...a.slice(0, -1), columns];
        return createMatmulProgramInfo(inputs, attrs, output, undefined, true);
    }

    function conv(side, activation, channels = 32) {
        const inputs = [tensor([1, side, side, channels]), tensor([3, 3, channels, 32])];
        const hasBias = activation !== undefined;
        if (hasBias) inputs.push(tensor([32]));
        const attrs = {
            format: 'NHWC', activation: activation ?? '',
            pads: [1, 1, 1, 1], strides: [1, 1], dilations: [1, 1],
        };
        return createConv2DMatMulProgramInfo(inputs, attrs, [1, side, side, 32],
            side * side, 32, 9 * channels, hasBias, false);
    }

    function convTranspose(channels) {
        const inputs = [tensor([1, 8, 8, 32]), tensor([2, 2, 32, channels])];
        return createConvTranspose2DProgramInfo(inputs, {
            format: 'NHWC', group: 1, strides: [2, 2], kernelShape: [channels, 2, 2, 32],
            dilations: [1, 1], pads: [0, 0, 0, 0], outputShape: [1, 16, 16, channels],
        });
    }

    return [
        // Three-channel input, packed channels, and one vs four rows per thread.
        conv(8, 'Relu', 3), conv(8, 'Relu'),
        matmul([1, 32, 32], [1, 32, 32], 'Relu'),
        matmul([1, 1, 32], [1, 32, 32], 'Relu'),
        matmul([1, 1, 32], [1, 32, 32], 'HardSigmoid'),
        matmul([1, 32, 32], [1, 32, 32], ''),
        matmul([1, 32, 32], [1, 32, 32]),
        // Aligned (8x8) and partial (6x6) tiles, then both detector channel counts.
        conv(8, ''), conv(8), conv(6), conv(6, ''), conv(6, 'Relu'),
        convTranspose(32), convTranspose(1),
        // Recognition projections, attention and CTC, including scalar tails.
        matmul([1, 32, 32], [32, 32]),
        matmul([1, 2, 32, 32], [1, 2, 32, 32]),
        matmul([1, 32, 32], [32, 18710]),
        matmul([1, 2, 32, 32], [1, 2, 32, 33]),
    ];
}

function otherPrograms(load, tensor, compute) {
    // Each operator asks the compute context to build one program. The shape
    // descriptions cover broadcasting, packing and rank variations in PP-OCRv6.
    const context = inputs => ({ inputs, compute: program => compute(program, inputs) });
    const run = (op, shapes, attrs) => op(context(shapes.map(tensor)), attrs);
    const { erf, relu, sigmoid, sqrt } = load('ops/unary-op');
    for (const op of [erf, relu, sigmoid, sqrt]) run(op, [[8]]);

    const { mul, div, add, sub, pow } = load('ops/binary-op');
    const image = [1, 4, 4, 8];
    const packed = [1, 4, 8];
    const unpacked = [1, 5, 5];
    for (const op of [mul, add]) {
        run(op, [image, image]);
        run(op, [packed, packed]);
        run(op, [image, []]);
        run(op, [image, [1, 1, 1, 8]]);
        run(op, [packed, [1, 4, 1]]);
    }
    run(div, [image, []]);
    run(add, [image, [1, 1, 1, 1]]);
    run(mul, [image, [1]]);
    run(add, [packed, []]);
    run(pow, [packed, []]);
    run(add, [packed, [8]]);
    run(add, [unpacked, [5]]);
    for (const op of [sub, div]) run(op, [packed, [1, 1, 8]]);
    for (const op of [sub, div, mul, add]) run(op, [unpacked, [1, 5, 1]]);
    const { softmax } = load('ops/softmax');
    for (const width of [32, 18710, 33]) run(softmax, [[1, 8, width]], { axis: -1 });

    // JSEP specializes depthwise kernels by filter size, output packing and stride.
    const { createGroupedConvVectorizeProgramInfo } = load('ops/conv-grouped');
    for (const [height, width, outputs, stride] of [
        [3, 3, 4, 1], [3, 3, 4, 2], [3, 3, 2, 2], [3, 3, 2, 1],
        [9, 9, 4, 1], [9, 9, 2, 1], [1, 7, 4, 1], [1, 7, 1, 1],
    ]) {
        const input = tensor([1, height + 3 * stride, width + (outputs - 1) * stride, 8]);
        const inputs = [input, tensor([height, width, 1, 8]), tensor([8])];
        const attrs = { strides: [stride, stride], pads: [0, 0, 0, 0], activation: '' };
        compute(createGroupedConvVectorizeProgramInfo(inputs, attrs, [1, 4, outputs, 8]));
    }

    const { transpose } = load('ops/transpose');
    for (const perm of [[2, 3, 1, 0], [2, 3, 0, 1], [2, 0, 3, 1, 4], [0, 2, 1, 3]]) {
        run(transpose, [perm.map(() => 4)], { perm });
    }
    // Multi-dimensional dispatch, single-dimensional dispatch, and a copy.
    for (const width of [32, 8, 1]) run(transpose, [[32, width]], { perm: [1, 0] });
    const { concat } = load('ops/concat');
    run(concat, [image, image], { axis: 3 });
    run(concat, [image, image, image, image], { axis: 1 });
    run(load('ops/slice').slice, [[1, 2, 3, 4, 5]], { axes: [2], starts: [0], ends: [1] });
    run(load('ops/reduce-shared').reduceMeanShared, [packed], { axes: [2], keepDims: true });

    const { maxPool, averagePool } = load('ops/pool');
    const pool = {
        format: 'NHWC', kernelShape: [3, 3], strides: [1, 1], autoPad: 'NOTSET', ceilMode: 0,
    };
    run(maxPool, [image], { ...pool, pads: [1, 1, 1, 1], dilations: [1, 1], storageOrder: 0 });
    run(averagePool, [image], { ...pool, pads: [0, 0, 0, 0], countIncludePad: false });

    // Resize reads its opset and scale tensor when it selects the WGSL source.
    const scales = { ...tensor([4]), getFloat32Array: () => [1, 2, 2, 1] };
    const resizeContext = context([tensor(image), tensor([]), scales]);
    resizeContext.customDataBuffer = new Uint32Array([13]);
    load('ops/resize').resize(resizeContext, {
        axes: [], antialias: 0, mode: 'nearest', nearestMode: 'floor',
        coordinateTransformMode: 'asymmetric', extrapolationValue: 0,
    });
}

let jsep;
function generatePaddlePrograms(features = []) {
    const load = jsep ??= createJsepLoader();
    const { ProgramManager } = load('program-manager');
    const { DataType } = load('../../wasm-common');
    const tensor = dims => ({ dataType: DataType.float, dims });
    const programs = [];

    // Capture the descriptors JSEP would submit. No WebGPU device is needed.
    // With no features, preserve the initial newline after the empty directive
    // list so the worker can prepend the actual device's enable directives.
    const device = {
        features: new Set(features),
        limits: { maxComputeWorkgroupsPerDimension: 65535 },
        createShaderModule: ({ label, code }) => ({ label, code }),
        createComputePipeline({ layout, compute }) {
            if (layout !== 'auto' || compute.entryPoint !== 'main' || compute.constants) {
                throw new Error('Unsupported JSEP compute pipeline descriptor');
            }
            programs.push(compute.module);
        },
    };
    const manager = new ProgramManager({ device });
    function compute(program, inputs) {
        const { dispatchGroup, outputs } = program.getRunData(inputs);
        manager.build(program, manager.normalizeDispatchGroupSize(dispatchGroup));
        return outputs;
    }
    // Schedule the most expensive families first.
    for (const program of matrixPrograms(load, tensor)) compute(program);
    otherPrograms(load, tensor, compute);
    return programs;
}

module.exports = { generatePaddlePrograms };
