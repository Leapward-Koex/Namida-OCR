import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { gunzipSync } from 'fflate';
import ts from 'typescript';

const dictionaryBytes = gzipSync('test dictionary');
const code = ts.transpileModule(readFileSync(new URL('../src/background/FuriganaTokenizer.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function loadTokenizer({ fetchFile, onConstruct, useNative = true }) {
    class DictionaryLoader {
        constructor(path, files) {
            onConstruct?.();
            this.url = path + '/' + files.tidPos;
        }

        load(callback) {
            this.loadArrayBuffer(this.url, (error, contents) => {
                const dictionary = contents && new TextDecoder().decode(contents);
                callback(error, dictionary);
            });
        }
    }
    class Tokenizer {
        constructor(dictionary) {
            assert.equal(dictionary, 'test dictionary');
        }

        tokenize(surface) {
            return [{ surface_form: surface, reading: 'カンジ', pos: '名詞' }];
        }
    }
    const context = vm.createContext({
        exports: {}, Response,
        DecompressionStream: useNative ? DecompressionStream : undefined,
        fetch: fetchFile,
        require(name) {
            if (name.endsWith('/Tokenizer')) return Tokenizer;
            if (name.endsWith('/DictionaryLoader')) return DictionaryLoader;
            if (name === 'fflate') return {
                gunzipSync(data) {
                    assert.equal(useNative, false, 'native decompression takes precedence');
                    return gunzipSync(data);
                },
            };
            throw new Error(`Unexpected import: ${name}`);
        },
    });
    vm.runInContext(code, context);
    return context.exports.generateFurigana;
}

for (const [failure, message] of [
    [() => new Response(null, { status: 503 }), /HTTP 503/],
    [() => new Response('invalid gzip stream'), /Failed to decompress/],
]) {
    test(`a native dictionary load failure (${message}) rejects concurrent requests and permits retry`, async () => {
        let requests = 0;
        const generateFurigana = loadTokenizer({
            async fetchFile(url) {
                assert.equal(url, '/libs/kuromoji/tid_pos.dat.zg');
                return ++requests === 1 ? failure() : new Response(dictionaryBytes);
            },
        });
        assert.equal((await generateFurigana('')).length, 0);
        assert.equal(requests, 0);
        await Promise.all([
            assert.rejects(generateFurigana('漢字'), message),
            assert.rejects(generateFurigana('漢字'), message),
        ]);
        assert.equal(requests, 1);

        const [first, second] = await Promise.all([generateFurigana('漢字'), generateFurigana('字')]);
        assert.equal(JSON.stringify(first), JSON.stringify([{ surface: '漢字', reading: 'カンジ' }]));
        assert.equal(second[0].surface, '字');
        assert.equal(requests, 2);
    });
}

test('a synchronous dictionary builder failure is retryable on a browser without native decompression', async () => {
    let attempts = 0;
    const generateFurigana = loadTokenizer({
        useNative: false,
        async fetchFile() {
            return new Response(attempts === 2 ? 'invalid gzip stream' : dictionaryBytes);
        },
        onConstruct() {
            if (++attempts === 1) throw new Error('could not create loader');
        },
    });
    await assert.rejects(generateFurigana('漢字'), /could not create loader/);
    await assert.rejects(generateFurigana('漢字'), /Failed to decompress/);
    assert.equal((await generateFurigana('漢字'))[0].reading, 'カンジ');
    assert.equal(attempts, 3);
});
