import { runtime } from 'webextension-polyfill';
import { NamidaMessageAction } from '../interfaces/message';
import type { OcrBackendKind } from '../interfaces/Storage';

export class TesseractOcrHandler {
    public async recognizeFromContent(dataUrl: string, backend: OcrBackendKind): Promise<string> {
        const text = await runtime.sendMessage({
            action: NamidaMessageAction.RecognizeImage,
            data: dataUrl,
            backend,
        });
        return text as string;
    }
}
