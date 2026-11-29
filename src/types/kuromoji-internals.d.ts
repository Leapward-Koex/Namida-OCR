declare module "@leapward-koex/kuromoji/src/Tokenizer" {
    import type { DynamicDictionaries, IpadicFeatures, Tokenizer } from "@leapward-koex/kuromoji";

    const KuromojiTokenizer: new (dictionaries: DynamicDictionaries) => Tokenizer<IpadicFeatures>;
    export default KuromojiTokenizer;
}

declare module "@leapward-koex/kuromoji/src/loader/DictionaryLoader" {
    import type { DynamicDictionaries, TokenizerBuilderOption } from "@leapward-koex/kuromoji";

    export default class DictionaryLoader {
        constructor(dictionaryPath: string, files: NonNullable<TokenizerBuilderOption["fileNameOptions"]>);
        load(callback: (error: Error | null, dictionaries: DynamicDictionaries) => void): void;
        loadArrayBuffer(url: string, callback: (error: Error | null, buffer: ArrayBuffer | null) => void): void;
    }
}
