import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { readOcrCases } from '../scripts/check-ocr-dataset-compatibility.mjs';

const require = createRequire(import.meta.url);
const { compactKuromojiDictionary, KUROMOJI_DICTIONARY_DIRECTORY, KUROMOJI_DICTIONARY_FILES } =
    require('../scripts/compact-kuromoji-dictionary.cjs');
const DictionaryLoader = require('@leapward-koex/kuromoji/src/loader/DictionaryLoader');
const Tokenizer = require('@leapward-koex/kuromoji/src/Tokenizer');

const fileNameOptions = {
    base: 'base.dat.zg',
    check: 'check.dat.zg',
    cc: 'cc.dat.zg',
    tid: 'tid.dat.zg',
    tidMap: 'tid_map.dat.zg',
    tidPos: 'tid_pos.dat.zg',
    unk: 'unk.dat.zg',
    unkMap: 'unk_map.dat.zg',
    unkPos: 'unk_pos.dat.zg',
    unkChar: 'unk_char.dat.zg',
    unkCompat: 'unk_compat.dat.zg',
    unkInvoke: 'unk_invoke.dat.zg',
};

function loadTokenizer(assets) {
    const loader = new DictionaryLoader('dictionary', fileNameOptions);
    loader.loadArrayBuffer = (file, callback) => {
        const buffer = assets.get(path.basename(file));
        callback(null, Uint8Array.from(buffer).buffer);
    };
    return new Promise((resolve, reject) => {
        loader.load((error, dictionary) => {
            if (error) reject(error);
            else resolve(new Tokenizer(dictionary));
        });
    });
}

function inflate(assets) {
    return new Map([...assets].map(([name, content]) => [name, gunzipSync(content)]));
}

function totalBytes(assets) {
    return [...assets.values()].reduce((sum, asset) => sum + asset.length, 0);
}

function readFeatureFields(records, features, tokenId) {
    const start = records.readUInt32LE(tokenId + 6);
    const end = features.indexOf(0, start);
    assert.ok(end >= start, `Token ${tokenId} must reference a terminated feature record`);
    return features.toString('utf8', start, end).split(',');
}

function readings(tokenizer, text) {
    return tokenizer.tokenize(text).map(({ surface_form, reading, word_id, word_type, word_position }) =>
        ({ surface: surface_form, reading: reading ?? null, word_id, word_type, word_position }));
}

test('the generated Kuromoji dictionary stays compact and preserves contextual readings', async (t) => {
    const compact = compactKuromojiDictionary();
    const original = new Map(KUROMOJI_DICTIONARY_FILES.map(name =>
        [name, readFileSync(path.join(KUROMOJI_DICTIONARY_DIRECTORY, name))]));
    const packed = inflate(compact);
    const stock = inflate(original);

    await t.test('ships all required files with substantially less data to inflate', () => {
        assert.deepEqual([...compact.keys()].sort(), Object.values(fileNameOptions).sort());
        assert.ok(totalBytes(compact) < totalBytes(original));
        assert.ok(totalBytes(packed) < totalBytes(stock) / 2);
        assert.equal(packed.get(fileNameOptions.unkInvoke).length, 153);
    });

    const originalTokenizer = await loadTokenizer(stock);
    const compactTokenizer = await loadTokenizer(packed);

    await t.test('keeps the costs, surface text, and readings of every known token record', () => {
        for (const key of ['base', 'check', 'tidMap', 'unk', 'unkMap', 'unkPos', 'unkInvoke']) {
            const name = fileNameOptions[key];
            const unchanged = stock.get(name).subarray(0, packed.get(name).length);
            assert.ok(packed.get(name).equals(unchanged), `Lookup data in ${name}`);
        }
        for (const key of ['cc', 'unkChar', 'unkCompat']) {
            const name = fileNameOptions[key];
            assert.ok(packed.get(name).equals(stock.get(name)), `Lookup data in ${name}`);
        }

        const originalRecords = stock.get(fileNameOptions.tid);
        const originalFeatures = stock.get(fileNameOptions.tidPos);
        const compactRecords = packed.get(fileNameOptions.tid);
        const compactFeatures = packed.get(fileNameOptions.tidPos);
        const tokenCount = Object.values(originalTokenizer.token_info_dictionary.target_map)
            .reduce((count, tokenIds) => count + tokenIds.length, 0);
        assert.equal(compactRecords.length, tokenCount * 10);

        for (let tokenId = 0; tokenId < compactRecords.length; tokenId += 10) {
            const originalFields = readFeatureFields(originalRecords, originalFeatures, tokenId);
            const compactFields = readFeatureFields(compactRecords, compactFeatures, tokenId);
            assert.equal(compactFields[0], originalFields[0], `Surface for token ${tokenId}`);
            assert.equal(compactFields[8], originalFields[8], `Reading for token ${tokenId}`);
            assert.ok(compactRecords.subarray(tokenId, tokenId + 6).equals(
                originalRecords.subarray(tokenId, tokenId + 6)), `Context IDs and word cost for token ${tokenId}`);
            assert.ok(compactFields.slice(1, 8).every(field => field === ''), `Unused features for token ${tokenId}`);
            assert.ok(compactFields.length <= 9, `Unused fields after the reading for token ${tokenId}`);
        }
    });

    await t.test('preserves segmentation and readings on OCR labels, homographs, and unknown characters', () => {
        const fixtures = readOcrCases(readFileSync(new URL('./ocr-cases.ts', import.meta.url), 'utf8'));
        const additional = [
            '',
            '大人気の俳優に大人気ないと言った。',
            '生物を研究する。生物は冷蔵庫へ。',
            '五月一日に日本橋へ行った。',
            '食べられなかった。',
            'けいさっ\n警察にも\nせんせい\n先生にも',
            '𠮷野さん。𪚥麤䲜 🐈‍⬛',
            'がぎぐ あゝ ＡＢＣ ２',
            '\n\n  <b>& ABC 123\t駅\r\n',
            '。！？、…。/',
        ];
        for (const text of [...fixtures.map(({ expectedText }) => expectedText), ...additional]) {
            assert.deepEqual(readings(compactTokenizer, text), readings(originalTokenizer, text), text);
        }
        const homographs = readings(compactTokenizer, additional[1]).filter(token => token.surface === '大人気');
        assert.deepEqual(homographs.map(token => token.reading), ['ダイニンキ', 'オトナゲ']);
    });
});
