// Replace Tesseract 5's defaults before webpack bundles either side of the
// worker. Explicit paths alone leave unused remote loaders in the package.
const defaults = new Map([
    [require.resolve('tesseract.js/src/worker/browser/defaultOptions.js'), [
        'workerPath: `https://cdn.jsdelivr.net/npm/tesseract.js@v${version}/dist/worker.min.js`',
        "workerPath: '/libs/tesseract-worker/worker.min.js', workerBlobURL: false",
    ]],
    [require.resolve('tesseract.js/src/worker-script/browser/getCore.js'), [
        'const corePathImport = corePath || `https://cdn.jsdelivr.net/npm/tesseract.js-core@v${coreVersion.substring(1)}`;',
        "const corePathImport = corePath || '/libs/tesseract-core';",
    ]],
    [require.resolve('tesseract.js/src/worker-script/index.js'), [
        'const langPathDownload = langPath || (lstmOnly ? `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int` : `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`);',
        "const langPathDownload = langPath || '/libs/tesseract-lang';",
    ]],
]);

module.exports = function localTesseractLoader(source) {
    const [original, local] = defaults.get(this.resourcePath);
    // Require a deliberate review if a Tesseract update changes its loaders.
    if (!source.includes(original) || source.indexOf(original) !== source.lastIndexOf(original)) {
        throw new Error(`Expected exactly one Tesseract default in ${this.resourcePath}`);
    }
    return source.replace(original, local);
};

module.exports.matches = resource => defaults.has(resource);
