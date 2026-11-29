import { runtime } from "webextension-polyfill";
import { NamidaMessageAction, type FuriganaToken } from "../interfaces/message";

export enum FuriganaType {
    None,
    Hiragana,
    Katakana,
}

export class FuriganaHandler {
    public static async generateFuriganaFromContent(input: string): Promise<FuriganaToken[]> {
        return await runtime.sendMessage({ action: NamidaMessageAction.GenerateFurigana, data: input });
    }

    public static toKatakana(hiragana: string): string {
        return hiragana.replace(/[\u3041-\u3096]/g, ch =>
            String.fromCharCode(ch.charCodeAt(0) + 0x60)
        );
    }

    public static toHiragana(katakana: string): string {
        return katakana.replace(/[\u30A1-\u30F6]/g, ch =>
            String.fromCharCode(ch.charCodeAt(0) - 0x60)
        );
    }

    public static isAllKana(text: string): boolean {
        return /^[\u3040-\u309F\u30A0-\u30FF]+$/.test(text);
    }
}
