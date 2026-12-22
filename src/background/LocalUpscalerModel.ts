import type { LoadModel } from 'upscaler';
import { runtime } from 'webextension-polyfill';

// Webpack replaces UpscalerJS's browser loader to exclude its package CDN resolvers.
export const loadModel: LoadModel<typeof import('@tensorflow/tfjs')> = async (tf, definition) => {
    const modelDefinition = await definition;
    const path = runtime.getURL('libs/tensorflow/x2/model.json');
    if (modelDefinition?.path !== path || modelDefinition.scale !== 2
        || (modelDefinition.modelType ?? 'layers') !== 'layers') {
        throw new Error('UpscalerJS requires the bundled x2 model.');
    }
    const model = await tf.loadLayersModel(path);
    return { model, modelDefinition };
};
