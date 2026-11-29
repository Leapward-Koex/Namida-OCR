import type { IpadicFeatures, Tokenizer as KuromojiTokenizer, TokenizerBuilderOption } from "@leapward-koex/kuromoji";
import Tokenizer from "@leapward-koex/kuromoji/src/Tokenizer";
import DictionaryLoader from "@leapward-koex/kuromoji/src/loader/DictionaryLoader";
import { gunzipSync } from "fflate";
import type { FuriganaToken } from "../interfaces/message";

const dictionaryFiles: NonNullable<TokenizerBuilderOption["fileNameOptions"]> = {
    base: "base.dat.zg",
    check: "check.dat.zg",
    tid: "tid.dat.zg",
    tidPos: "tid_pos.dat.zg",
    tidMap: "tid_map.dat.zg",
    cc: "cc.dat.zg",
    unk: "unk.dat.zg",
    unkPos: "unk_pos.dat.zg",
    unkMap: "unk_map.dat.zg",
    unkChar: "unk_char.dat.zg",
    unkCompat: "unk_compat.dat.zg",
    unkInvoke: "unk_invoke.dat.zg",
};

let tokenizerPromise: Promise<KuromojiTokenizer<IpadicFeatures>> | undefined;

async function readDictionaryFile(url: string): Promise<ArrayBuffer> {
    const response = await fetch(url);
    if (!response.ok || !response.body) {
        throw new Error(`Failed to fetch the bundled Kuromoji dictionary file ${url}: HTTP ${response.status}`);
    }
    try {
        if (typeof DecompressionStream !== "undefined") {
            const inflated = response.body.pipeThrough(new DecompressionStream("gzip"));
            return await new Response(inflated).arrayBuffer();
        }
        // Firefox versions before 113 can still load the dictionary.
        return gunzipSync(new Uint8Array(await response.arrayBuffer())).buffer as ArrayBuffer;
    } catch (error) {
        throw new Error(`Failed to decompress the bundled Kuromoji dictionary file ${url}: ${String(error)}`);
    }
}

function loadTokenizer(): Promise<KuromojiTokenizer<IpadicFeatures>> {
    return new Promise((resolve, reject) => {
        const loader = new DictionaryLoader("/libs/kuromoji", dictionaryFiles);
        // Keep Kuromoji's binary dictionary parsing and provide the browser I/O.
        loader.loadArrayBuffer = (url, callback) => {
            void readDictionaryFile(url).then(data => callback(null, data)).catch(reject);
        };

        loader.load((error, dictionaries) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(new Tokenizer(dictionaries));
        });
    });
}

export async function generateFurigana(text: string): Promise<FuriganaToken[]> {
    if (!text) return [];
    tokenizerPromise ??= loadTokenizer().catch(error => {
        tokenizerPromise = undefined;
        throw error;
    });
    const tokenizer = await tokenizerPromise;
    return tokenizer.tokenize(text).map(token => ({
        surface: token.surface_form,
        reading: token.reading ?? null,
    }));
}
