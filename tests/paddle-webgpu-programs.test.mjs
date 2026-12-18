import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { generatePaddlePrograms } from '../scripts/paddle-webgpu-programs.cjs';

test('Paddle programs match the Chromium JSEP 1.24.3 detector and recognizer shaders', () => {
    const programs = generatePaddlePrograms(['shader-f16', 'subgroups']);
    assert.equal(programs.length, 70);
    assert.equal(new Set(programs.map(p => p.code)).size, programs.length);
    const counts = {};
    for (const { label } of programs) counts[label] = (counts[label] ?? 0) + 1;
    assert.deepEqual(counts, {
        Add: 10, AveragePool: 1, Concat: 2, Conv2DMatMul: 7, ConvTranspose2D: 2, Div: 3,
        Erf: 1, 'GroupedConv-Vectorize': 8, MatMul: 9, MaxPool: 1, Mul: 7, Pow: 1,
        ReduceMeanShared: 1, Relu: 1, Resize: 1, Sigmoid: 1, Slice: 1, Softmax: 3,
        Sqrt: 1, Sub: 2, Transpose: 4, TransposeCopy: 1, TransposeShared: 2,
    });

    // Reference from Chromium GPUDevice.createShaderModule during PP-OCRv6
    // server inference, including wider recognition crops. To revalidate an
    // ORT upgrade, deduplicate an independent capture by WGSL, sort by source
    // and hash the UTF-8 JSON array of {label, code} with no whitespace changes.
    const sorted = programs.slice().sort((a, b) => a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
    const digest = createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
    assert.equal(digest, 'e990d8c51d6ad959eb8e0c9720658917069a48c1ddef679f72df75b0af7825bf');
});

test('Paddle shader generation is repeatable and prioritizes matrix pipelines', () => {
    const programs = generatePaddlePrograms();
    assert.deepEqual(generatePaddlePrograms(), programs);
    const heavy = new Set(['MatMul', 'Conv2DMatMul', 'ConvTranspose2D']);
    for (const [i, { label, code }] of programs.entries()) {
        assert.equal(heavy.has(label), i < 18);
        assert.ok(code.startsWith('\n'));
        assert.ok(!code.includes('\r'));
    }
});

test('prepending the device directives reconstructs JSEP source for every feature combination', () => {
    const programs = generatePaddlePrograms();
    for (const [features, prefix] of [
        [[], ''],
        [['shader-f16'], 'enable f16;'],
        [['subgroups'], 'enable subgroups;'],
        [['subgroups', 'shader-f16'], 'enable f16;\nenable subgroups;'],
    ]) {
        const expected = programs.map(({ label, code }) => ({ label, code: prefix + code }));
        assert.deepEqual(generatePaddlePrograms(features), expected, JSON.stringify(features));
    }
});
