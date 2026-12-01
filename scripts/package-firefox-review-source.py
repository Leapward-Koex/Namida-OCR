"""Package the source used by a tested Firefox ZIP for Mozilla's reviewers."""
import argparse
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


README = """# Reproduce the submitted Firefox extension

Source commit `{commit}`

Extension version `{version}`

The release build used GitHub's Ubuntu x86_64 runner and Node.js 22.x with
its bundled npm. Use Ubuntu and install [Node.js 22](https://nodejs.org/)
with npm. Run these commands in the extracted source directory.

```sh
npm ci --include=dev
node build-firefox-review.cjs
```

Compare the files in `dist/` with the extracted extension ZIP. Webpack builds
the extension from `src/`, the lockfile's dependencies, the included language
data, and the included PaddleOCR bundle.

The script runs the production Firefox build with the submitted OCR settings
and restores its version, timestamp, and CI identity from
`submission-build-info.json`. It also restores the original build directory
in the local file URL that webpack emits for ONNX Runtime's `import.meta.url`.
"""

REVIEW_BUILD = """const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync, realpathSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

const { browser, ocrBackend, ocrModel, paddleOcrModelVariant, ...buildInfo } =
    require('./submission-build-info.json');
require('./scripts/build-info.cjs').createBuildInfo = () => buildInfo;

if (require.main === module) {
    execFileSync(process.execPath, [
        '--require', __filename, './node_modules/webpack-cli/bin/cli.js', '--mode', 'production',
        '--env', `browser=${browser}`, '--env', `ocr_backend=${ocrBackend}`,
        '--env', `ocr_model=${ocrModel}`, '--env', `paddleonnx_model_variant=${paddleOcrModelVariant}`,
        '--env', 'paddleonnx_disable_wasm_fallback=false',
    ], { cwd: __dirname, stdio: 'inherit' });

    const submittedOrtUrl = require('./submission-ort-url.json');
    if (submittedOrtUrl) {
        const workerPath = `${__dirname}/dist/paddle-worker/index.js`;
        const currentOrtPath = realpathSync(`${__dirname}/node_modules/onnxruntime-web/dist/ort.bundle.min.mjs`);
        const builtUrl = JSON.stringify(pathToFileURL(currentOrtPath).href);
        const worker = readFileSync(workerPath, 'utf8');
        if (!worker.includes(builtUrl)) throw new Error('Expected the bundled ONNX Runtime build URL.');
        writeFileSync(workerPath, worker.replaceAll(builtUrl, JSON.stringify(submittedOrtUrl)));
    }
}
"""

ORT_URL_PATTERN = rb'"(file://[^"\\\r\n]+/node_modules/onnxruntime-web/dist/ort\.bundle\.min\.mjs)"'


def package_source(commit, output, firefox_archive):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("Expected a full tested commit SHA.")
    if output.resolve() == firefox_archive.resolve():
        raise ValueError("The review source and tested archive need separate paths.")

    with ZipFile(firefox_archive) as archive:
        identity = archive.read("build-info.json")
        info = json.loads(identity)
        worker = archive.read("paddle-worker/index.js")

    ort_urls = set(re.findall(ORT_URL_PATTERN, worker))
    if len(ort_urls) > 1:
        raise ValueError("The worker contains conflicting ONNX Runtime build URLs.")
    ort_url = next(iter(ort_urls)).decode("ascii") if ort_urls else None

    if info["commit"] != commit or info["dirty"] is not False or info["browser"] != "firefox":
        raise ValueError("The tested Firefox package does not match the source commit.")

    backend, model, variant = (info[key] for key in ("ocrBackend", "ocrModel", "paddleOcrModelVariant"))
    if not all(re.fullmatch(r"[a-z0-9_]+", value) for value in (backend, model, variant)):
        raise ValueError("Invalid Firefox build settings in the tested package.")

    output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=output.parent) as temporary:
        source_zip = Path(temporary) / "source.zip"
        subprocess.run([
            "git", "-c", "core.autocrlf=false", "archive", "--format=zip", "--output", str(source_zip), commit, "--",
            ".gitattributes", ".github/workflows/webpack.yml", "LICENSE", "README.md", "assets/", "lang/",
            "manifests/", f"models/paddleocr/{variant}/", "models/paddleocr/sources.json",
            "package.json", "package-lock.json", "scripts/", "src/", "third-party/", "tsconfig.json",
            "webpack.config.js",
        ], check=True)

        with ZipFile(source_zip, "a") as archive:
            readme = README.format(commit=commit, version=info["version"])
            timestamp = archive.getinfo("README.md").date_time
            for filename, content in {
                "README-firefox-review.md": readme,
                "build-firefox-review.cjs": REVIEW_BUILD,
                "submission-build-info.json": identity,
                "submission-ort-url.json": json.dumps(ort_url) + "\n",
            }.items():
                archive.writestr(ZipInfo(filename, timestamp), content, compress_type=ZIP_DEFLATED)

        if source_zip.stat().st_size > 200_000_000:
            raise ValueError("The review source archive exceeds Mozilla's 200 MB upload limit.")
        source_zip.replace(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit")
    parser.add_argument("output", type=Path)
    parser.add_argument("firefox_archive", type=Path)
    args = parser.parse_args()
    package_source(args.commit, args.output, args.firefox_archive)
