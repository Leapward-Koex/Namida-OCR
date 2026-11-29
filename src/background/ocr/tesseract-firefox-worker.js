// Gecko can reject a worker fetch before opening a bundled model in Work Offline.
// Tesseract's worker accepts a Response and reads the uncompressed bytes as usual.
const fetchResource = self.fetch.bind(self);
self.fetch = async (resource, options) => {
    try {
        return await fetchResource(resource, options);
    } catch (error) {
        if (self.navigator.onLine !== false || typeof resource !== 'string' || options !== undefined) throw error;
        const url = new URL(resource, self.location.href);
        if (url.protocol !== 'moz-extension:' || url.host !== self.location.host
            || !/^\/libs\/tesseract-lang\/[A-Za-z0-9_-]+\.traineddata$/.test(url.pathname)) throw error;

        return new Promise((resolve, reject) => {
            const request = new XMLHttpRequest();
            request.open('GET', url.href);
            request.responseType = 'arraybuffer';
            request.onload = () => {
                if (request.status === 200 && request.response instanceof ArrayBuffer) {
                    resolve(new Response(request.response));
                } else {
                    reject(new Error(`Failed to read ${url.pathname} (status ${request.status})`));
                }
            };
            request.onerror = request.onabort = () => reject(new Error(`Failed to read ${url.pathname}`));
            request.send();
        });
    }
};

importScripts('./tesseract.min.js');
