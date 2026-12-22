// The production bundles include documentation links in diagnostics, shader
// credits and the popup's language pack help. Review new URLs individually.
const informationalUrls = new Set([
    'https://arxiv.org/abs/1706.02515',
    'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API',
    'https://github.com/tensorflow/tfjs-node',
    'https://github.com/tensorflow/tfjs/issues',
    'https://github.com/tensorflow/tfjs/issues/1735',
    'https://github.com/tensorflow/tfjs/issues/5447',
    'https://github.com/thekevinscott/upscalerjs',
    'https://support.microsoft.com/en-us/windows/language-packs-for-windows-a5094319-a92d-18de-5b53-1cfc697cfca8',
    'https://upscalerjs.com/documentation/troubleshooting',
    'https://web.dev/cross-origin-isolation-guide/',
    'https://www.shadertoy.com/view/4djSRW',
]);

function isRuntimeAsset(name) {
    return /\.(?:[cm]?js|html?|css|json)$/i.test(name);
}

function verifyOfflineAsset(name, source) {
    // Scan the final bytes, including copied libraries, inline templates and
    // lazy chunks. Match escaped slashes and protocol-relative URLs as well.
    const text = source.toString().replaceAll('\\/', '/');
    // Also catch a separate scheme or package host used to assemble a URL.
    const urls = /(?:https?:\/\/|\/\/(?=[\w-]+\.))[^\s"'`#<>)}\]\\]*|\b(?:jsdelivr\.net|unpkg\.com)\b/gi;
    for (const [url] of text.matchAll(urls)) {
        if (!informationalUrls.has(url)) {
            throw new Error(`Unexpected remote URL in ${name}: ${url.slice(0, 160)}`);
        }
    }
}

module.exports = { isRuntimeAsset, verifyOfflineAsset };
