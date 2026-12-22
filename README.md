# Namida OCR

**Namida OCR** is a local OCR browser extension for **Chrome**, **Firefox**, and **Edge**. It enables you to take a “snip” (screenshot) of any part of your current tab and recognize text using bundled OCR assets. PaddleOCR is the default engine and uses a local PP-OCRv6 detector and recognizer. You can switch to Tesseract in the popup and choose Canvas or ESRGAN upscaling. Namida supports Japanese horizontal and vertical text and copies the result to your clipboard for use with dictionaries such as [Yomitan](https://github.com/yomidevs/yomitan) or translation tools. It can also speak recognized text using your browser’s text-to-speech capabilities.


***
<p align="center">
<a href="https://chromewebstore.google.com/detail/namida-ocr/fdcjeigdfljhiinbagbmlhekkbgcdnfc"><img style="height: 70px" src="https://github.com/user-attachments/assets/fc961f30-87a3-4962-856b-5dcfc6df189f" alt="Get Namida ORC for Chrome"></a>
<a href="https://addons.mozilla.org/firefox/addon/namida-ocr/"><img style="height: 70px" src="https://github.com/user-attachments/assets/e1c41eb3-5563-431b-9461-c8a839df92b4" alt="Get Namida ORC for Firefox"></a>
<a href="https://microsoftedge.microsoft.com/addons/detail/namida-ocr/idbijkhnllhjdnjmkkfjeicnalemfhnk"><img style="height: 70px" src="https://github.com/user-attachments/assets/4ee20820-86e1-432c-9cd4-47784ffa2cea" alt="Get Namida ORC for Microsoft Edge"></a>
</p>

***

## Features

- **Local OCR**  
  All OCR processing runs locally in your browser using bundled assets. PaddleOCR uses ONNX models with `onnxruntime-web`. The alternative engine uses [Tesseract.js](https://github.com/naptha/tesseract.js).

- **Snip & Upscale**  
  Press **Alt + Q** on Windows or **Option + Q** on Mac to select a region. Tesseract uses the upscaling mode you choose. PaddleOCR starts at the captured resolution and can retry a tiny crop once with Canvas if the first scan looks incomplete or returns no text.

- **Japanese Vertical Text Support**  
  Namida OCR includes trained data for Japanese vertical text recognition, making it ideal for reading manga, visual novels, or other sources with vertical text layout.

- **Clipboard Copy**  
  Upon successful OCR, the recognized text is automatically copied to your clipboard so you can quickly paste it into a dictionary or translation tool.

- **Furigana**  
  Display Hiragana or Katakana readings using the bundled Kuromoji dictionary. When the popup is enabled, recognized text appears immediately and readings are added as they become available. The extension skips dictionary loading and tokenization when the popup is disabled or Furigana is set to None.

- **Text-to-Speech (TTS)**  
  Namida OCR includes the option to speak the recognized text aloud using your browser’s TTS engine.  
  - **Chrome**: High-quality remote Japanese voices are included by default.  
  - **Firefox & Edge (Windows)**: Requires a Japanese language pack with TTS installed.  
  - **Edge**: Can also use high-quality **“natural”** voices if available via the Windows language pack.

- **Privacy-Friendly**  
  No internet connection is required during OCR, upscaling, or text-to-speech. Everything is handled using local models bundled with the extension.
  Tesseract and PaddleOCR can load their bundled models on a fresh Firefox install in **Work Offline** mode.

## Usage

1. **Activate Snip Mode**  
   Press **Alt + Q** on windows or **Option + Q** on mac on any web page. A snipping overlay will appear.

2. **Select the Region**  
   Click and drag to highlight the area you want to scan. Press **Escape** before or during the drag to cancel without taking a screenshot.

3. **Upscale & OCR**  
   Your selected OCR engine reads the region locally. PaddleOCR handles upscaling automatically.

4. **Copy to Clipboard**  
   The recognized text is automatically copied to your clipboard. You can then paste it into any dictionary, translation app, or text editor.

5. **Speak the Text** *(Optional)*  
   If enabled in settings, you can speak the recognized text aloud using your browser’s TTS capabilities. Simply click the "Speak" button in the recognition window.

## Settings

- **Show scan results on the page** is enabled by default. Turn it off to copy recognized text to the clipboard without showing the floating window.

- **Furigana**
  - **None** – Display no additional kana above kanji
  - **Hiragana** – Displays hiragana above kanji
  - **Katakana** – Displays katakana above kanji

- **Enlarge image before scanning** offers Off, Standard (4×), and AI (2×) in Tesseract. PaddleOCR handles upscaling automatically. Switching back to Tesseract restores your saved choice.

- **OCR engine**
  - **Tesseract** – Faster, but usually less accurate.
  - **PaddleOCR** – Slower, but usually more accurate.
  - New installs and upgrades with no saved engine choice use PaddleOCR. A saved engine choice carries over on upgrade.
  - Starting a snip with PaddleOCR selected preloads its local runtime and both models while you select a region. The scan reuses those sessions; a quick selection may still need to wait for loading to finish. Preloading does not block selection, and a failed preload leaves normal scan initialization available.
  - Tesseract also exposes a **Text direction** setting in the popup, which switches between `jpn` and `jpn_vert`.
  - Tesseract page segmentation is now chosen automatically from that text direction: vertical uses single-block vertical and horizontal uses single-block.
  - **Use GPU acceleration** can speed up PaddleOCR. PaddleOCR uses the CPU if the GPU is unavailable. If that happens, the popup offers **Retry GPU** and shows the reason under **GPU details**.

- **Supported Languages**  
  - Japanese horizontal and vertical text (`jpn` / `jpn_vert` for Tesseract).
  - PaddleOCR's shared recognition dictionary also preserves mixed Latin text, digits, punctuation, and spaces.

- **Show Speak button** adds a read-aloud control to scan results when a Japanese voice is available.

- **Japanese voice** selects the voice for reading results aloud. Available voices depend on your browser and system settings.
    - **Chrome**: Includes high-quality remote Japanese voices.  
    - **Firefox & Edge**: Requires a Japanese language pack with TTS support installed.  
    - **Edge (Windows)**: Can use advanced **"natural"** voices from the Windows language pack.

## Notes

- For the best experience with TTS on Firefox or Edge, ensure your system has a Japanese language pack with text-to-speech capabilities installed. On Edge, you can access **natural** voices through the Windows settings.
- Namida OCR is ideal for users looking to OCR Japanese text, including vertical text layouts commonly found in manga, visual novels, or other Japanese media.
- All processing is performed locally within the browser, ensuring privacy and offline functionality.

## Development

### Automatic builds and releases

The build workflow runs unit, dictionary and Chromium integration tests, then tests the production ZIPs in Google Chrome, Microsoft Edge and Firefox. Pull requests to `master` run these checks. On `master`, publication waits for all three browsers to pass and verifies that the ZIPs being attached have the same SHA-256 hashes as the packages tested. The GitHub prerelease is tagged `build-<run number>` and includes both packages, checksums and changes since the preceding build. Only the release job has repository write permission. You can also dispatch the workflow manually.

Versions are automatic build counters, not semantic versions. For workflow run `N`, the extension version is `2.floor(N / 65536).(N % 65536)`; for example, run 42 is `2.0.42` and run 65536 is `2.1.0`. The leading `2` makes these versions newer than the previous `1.x` releases. Splitting the counter keeps every component within [Chrome's version limits](https://developer.chrome.com/docs/extensions/reference/manifest/version). Keep this workflow's run counter continuous; if replacing it with a new counter, advance the leading epoch before publishing.

The popup and manifest `version_name` display `Build 42.1 (abcdef012345)`, including the run attempt and source commit. Every package contains `build-info.json` with the complete commit, run ID, attempt, timestamp, browser and model variant. Numbered builds reject modified or mismatched checkouts. Reruns retain the numeric version and release tag, while the metadata identifies the attempt; successful artifacts can be reused in a partial matrix rerun. Stale reruns do not overwrite releases after `master` moves on.

Local builds need no environment setup: they use numeric version `2.0.0` and show their commit plus a modified-checkout marker. `--env build_number=<numeric version>` remains available for local packaging. CI sets `NAMIDA_BUILD_SEQUENCE` and `NAMIDA_BUILD_ATTEMPT`; manual numeric overrides are rejected there. The npm package version is not used as the extension release version.

ZIPs have `manifest.json` at their root. Chromium packages serve Chrome and Edge, and Firefox retains its smaller detector bundle. Chromium can load the extracted directory in developer mode. The Firefox ZIP requires temporary loading or Mozilla signing for normal installation. CI also attaches `browser-regression.json` with the tested ZIP hashes for store promotion.

Tesseract loads uncompressed `libs/tesseract-lang/jpn.traineddata` and `jpn_vert.traineddata` with `gzip: false` on all browsers because Edge Add-ons rejects `.gz` files. The release ZIP still compresses these assets for distribution.

Webpack builds the Tesseract worker from the installed source. [The Tesseract loader](scripts/local-tesseract-loader.cjs) replaces the library's worker, core and language CDN defaults with bundled paths. [The UpscalerJS loader](src/background/LocalUpscalerModel.ts) accepts only the bundled x2 model. Production builds and the package verifier scan scripts, HTML, stylesheets and JSON for remote URLs, including unused defaults in lazy chunks. When upgrading a dependency, review changes to the loaders and any new URLs. [The URL list](scripts/offline-assets.cjs) covers informational links such as help pages and library credits.

Run `npm run test:build` and `python -m unittest discover -s tests -p test_release_archives.py` to check version ordering and release packaging guards. After a default production build, `node scripts/verify-extension-build.cjs dist chrome` (or `firefox`) checks the generated identity and bundle.

### Publish a tested build to the browser stores

In GitHub Actions, open **Publish to browser stores**, select **Run workflow** on `master`, and enter a tested prerelease tag such as `build-72`. The default target **all** submits updates to the three existing listings. Enter up to 3,000 characters in **release_notes** when publishing to Firefox or Edge. Firefox uses the text for public English version notes, and Edge uses it for certification notes. Chrome-only runs can leave the field blank.

To supply multiple lines from a file, use `gh workflow run publish-stores.yml --ref master -f build=build-72 -F release_notes=@release-notes.txt`. GitHub prerelease descriptions continue to show the generated build changelog. [GitHub workflow inputs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)

Select **verify_only** to check the packages and prepare the Firefox review source without authenticating to the stores or submitting updates. Check-only runs can leave **release_notes** blank.

Select **configuration_only** to check that the selected target's variables and secrets are available to CI and that the Chrome identifiers and Edge product ID have the expected formats. Leave the build tag blank for this check. It takes precedence over **verify_only** and ends before any store authentication.

Select **authentication_only** with a tested build tag to check the selected stores' credentials using read-only requests. Leave **configuration_only** and **verify_only** unchecked to exercise authentication. The check confirms whether Chrome and Firefox allow authenticated reads for Namida's listings. Edge requires a previous API operation for a successful status lookup, so this check can distinguish an authentication failure from a missing operation. It cannot confirm Edge product access or certification. [Microsoft Edge API reference](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/addons-api-reference#error-codes)

The workflow verifies the successful build run, the release checksums, and the exact ZIP that passed each browser regression. Older prereleases are eligible while their original test artifacts are available. If the artifacts have expired, select a newer build that carries the browser evidence in its release assets. Firefox also receives a source archive from the tested commit and build instructions.

#### One-time credential setup

Open the `Production` GitHub environment under **Settings → Environments**, and restrict its deployment branches to `master`. Add the following environment variables and secrets. [GitHub environment setup](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)

| Store | Environment variables | Environment secrets |
| --- | --- | --- |
| Chrome Web Store | `CHROME_PUBLISHER_ID`, `CHROME_SERVICE_ACCOUNT`, `CHROME_WORKLOAD_IDENTITY_PROVIDER` | None |
| Microsoft Edge Add-ons | `EDGE_PRODUCT_ID`, `EDGE_CLIENT_ID` | `EDGE_API_KEY` |
| Firefox Add-ons | None | `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` |

- **Chrome.** Enable the Chrome Web Store API and IAM Service Account Credentials API in the Google Cloud project. Add the service account email in the Chrome Web Store Developer Dashboard and copy the publisher ID from **Publisher → Settings**. Use that email as `CHROME_SERVICE_ACCOUNT` and the GitHub OIDC provider's full resource name as `CHROME_WORKLOAD_IDENTITY_PROVIDER` (`projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL/providers/PROVIDER`). Give the provider's repository principal `roles/iam.workloadIdentityUser` on the service account. [Chrome service account setup](https://developer.chrome.com/docs/webstore/service-accounts) · [Workload Identity Federation setup](https://github.com/google-github-actions/auth#workload-identity-federation-through-a-service-account)
- **Edge.** Open **Publish API** in Partner Center and obtain the v1.1 client ID and API key. Set `EDGE_PRODUCT_ID` to the GUID for Namida OCR in Partner Center. [Microsoft credential setup](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/using-addons-api)
- **Firefox.** Generate the JWT issuer and secret in the Mozilla Add-ons Developer Hub using an account that can update the existing Namida OCR listing. [Mozilla API credentials](https://addons.mozilla.org/developers/addon/api/key/)

For Chrome federation, use issuer `https://token.actions.githubusercontent.com`. Map `google.subject=assertion.sub`, `attribute.repository_id=assertion.repository_id`, `attribute.ref=assertion.ref`, and `attribute.workflow_ref=assertion.workflow_ref`. Use this provider condition for Namida. [GitHub OIDC claims](https://docs.github.com/en/actions/reference/security/oidc)

```text
assertion.repository_id == '909502687' &&
assertion.ref == 'refs/heads/master' &&
assertion.workflow_ref == 'Leapward-Koex/Namida-OCR/.github/workflows/publish-stores.yml@refs/heads/master'
```

Grant the service account binding to `principalSet://iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL/attribute.repository_id/909502687`.

#### Store results and retries

The Actions summary shows the verified hashes and each store's submission result. Review and publication happen on each store's own timeline. The Edge API confirms submission for certification. Check Partner Center for the certification outcome and resolve any existing Edge draft before running the workflow, because the API submits the current draft and any listing edits it contains. [Edge publishing API](https://learn.microsoft.com/en-us/microsoft-edge/extensions/update/api/addons-api-reference)

If one store fails, check its dashboard for an existing draft or submission, then dispatch the same tested tag with that store as the target if another attempt is needed. Compare the ZIP hashes with the first attempt. Build reruns retain the numeric version and may replace GitHub release assets, so use a new numbered build for a package that changed after submission.

### Run the release regression suite locally

GitHub Actions runs each browser in its own virtual display. To reproduce locally, use Windows with an interactive desktop, or Linux with X11, a window manager and `xdotool`. Install the target desktop browsers, Node.js and Python 3.11 or newer. Run these commands from the repository root with your Python environment active.

```sh
npm ci
python -m pip install -r tests/release/requirements.txt
npm run test:release
```

The runner builds the two production packages in a temporary directory. It starts clean browser profiles one at a time, sends the real Alt+Q shortcut, drags over known Japanese text, and checks the floating result, furigana and plain-text paste. The clipboard check replaces the clipboard on the test desktop.

The checks cover a first snip with PaddleOCR and its default acceleration, both Tesseract directions, a snip with the bundled AI upscaler, PaddleOCR with CPU explicitly selected, a blank selection, and saved settings. A proxy blocks external HTTP and HTTPS requests. The test fixture is served on loopback. Firefox installs the packaged add-on in Work Offline mode.

Use `npm run test:release -- --browser edge` for a single browser. To reproduce a CI failure with its exact package, run `python tests/release/run.py --browser edge --archive path/to/chromium.zip` (use the Firefox ZIP for Firefox). The runner uses installed drivers or Selenium Manager. To select specific executables, set the matching environment variables, such as `NAMIDA_EDGE_BINARY` and `NAMIDA_EDGE_DRIVER`.

Each browser writes a `summary.json` with the checks, browser version and archive hash. On a scenario failure it also captures a screenshot and available browser messages. Find these under `test-results/release/` locally or in the workflow's `browser-regression-*` artifacts.

### Runtime and testing

- The default OCR backend is `paddleonnx`. If the synced `OcrBackend` value is absent or no longer supported, the extension uses the build default. Changing the engine in the popup saves the new choice.
- Tesseract keeps the original recognition as its baseline. Uncertain results get one local retry with a small white border and reduced image size for larger crops; a retry replaces the original only when confidence, text score, Japanese-character ratio, and text retention checks agree. Confident results use a single pass.
- Tesseract worker requests and Chromium offscreen creation are serialized to handle simultaneous snips safely. `node --test tests/tesseract-backend.test.mjs` checks worker/retry behavior; `tests/tesseract.spec.ts` checks concurrent horizontal OCR and vertical model loading with networking disabled.
- The OCR runtime and backend implementations live under `src/background/ocr/`.
- The popup switches between `paddleonnx` and `tesseract`. Both engines are bundled. Choose the default at build time with `NAMIDA_OCR_BACKEND` or `webpack --env ocr_backend=...`.
- `paddleonnx` uses bundled local assets under `models/paddleocr/` plus matching `onnxruntime-web` JSEP/WASM assets in a dedicated extension worker. Each GPU inference checks for validation, memory and internal errors before accepting the result. WebGPU device loss, provider errors and timeouts terminate the entire worker before retrying once in a fresh CPU worker. This keeps hung ORT state out of the retry. WebNN is excluded because the bundled dynamic models are not validated for that provider.
- On Windows, Chrome and Edge with the default server bundle can warm the WebGPU compiler cache while you select a region. This runs once after the detector loads, on the same device that runs OCR. It requires at least eight logical processors and a browser memory estimate of at least 8 GiB. Up to four programs compile concurrently, with a 1.25 second time budget. In-flight jobs can finish later. No extra model, inference or GPU worker is needed. Cache reuse and memory cost vary with the GPU and driver.
- Chromium server builds generate `libs/paddleocr/webgpu-programs.json` locally from the pinned ONNX Runtime Web 1.24.3 package. [The generator](scripts/paddle-webgpu-programs.cjs) uses internal JSEP APIs. When updating ORT or the models, compare the generated programs to a fresh detector and recognizer capture including wide lines, then recheck [the shader fingerprint](tests/paddle-webgpu-programs.test.mjs). Run `npm run test:paddle:unit` and measure fresh profiles, subsequent snips and peak memory separately.
- Firefox starts with the smaller bundled WASM runtime for CPU snips. With GPU support enabled, a separate worker then warms WebGPU using JSEP. Both workers briefly hold the bundled models. Each worker reads the detector and recognizer together from the extension package and creates their sessions one at a time. Capture uses CPU-backed canvases so that copying and encoding a crop can proceed during shader compilation.
- The Firefox GPU worker first runs a small detector input and two recognition widths to prepare kernels for both aligned and partial tiles. Firefox then switches between snips and releases the startup CPU worker. Full graph optimizations and the default tensor layout favor warm throughput. Other crop shapes can still require additional GPU pipelines.
- Chromium and Edge host OCR in the offscreen document. Firefox uses its background document. Each inference worker owns its ONNX Runtime instance. CPU inference runs on a single WASM thread inside the worker. GPU initialization allows 20 seconds per requested model, foreground GPU runs allow 15 seconds, and CPU commands allow 120 seconds before the supervisor terminates the worker.
- AI upscaling loads its local model only on the first AI request. Canvas/None and opening settings do not initialize it. Input/output tensors are disposed after each AI request; model weights remain cached for reuse.
- Paddle source bundles keep their generated `manifest.json`, but builds publish it as `libs/paddleocr/paddleocr-manifest.json` so Chrome Web Store packages contain only the root extension `manifest.json`.
- Chromium builds package the PP-OCRv6 `medium_det` + `medium_rec` bundle by default, while Firefox builds package the smaller PP-OCRv6 `small_det` + `medium_rec` `mobile_det_server_rec` mixed bundle by default to stay under Firefox add-on size limits.
- Override the packaged Paddle bundle with `NAMIDA_PADDLE_ONNX_MODEL_VARIANT=<bundle-name>` or `webpack --env paddleonnx_model_variant=<bundle-name>` when you need a non-default browser/model combination such as `server`, `mobile`, `mobile_det_server_rec`, or `server_det_mobile_rec`.
- Set `NAMIDA_PADDLE_ONNX_DISABLE_WASM_FALLBACK=1` or pass `--env paddleonnx_disable_wasm_fallback=true` to make WebGPU failures fatal for no-fallback testing. Failed workers are still discarded. This disables Namida's CPU retry; it does not prohibit ORT from placing individual graph operations on the CPU.
- `npm run prepare:paddleocr-onnx` regenerates the default `server` bundle, `npm run prepare:paddleocr-onnx:firefox` regenerates the Firefox mixed bundle, and `npm run prepare:paddleocr-onnx:mobile` regenerates the compact override. [prepare-paddleocr-onnx.py](prepare-paddleocr-onnx.py) uses pinned repository revisions and verifies ONNX/export-YAML hashes from [sources.json](models/paddleocr/sources.json), preserves `inference.yml`, and extracts the dictionary and model settings. These downloads are development preparation; extension use remains offline.
- `npm run test:e2e` runs the Chromium Playwright OCR suite with PaddleOCR by default. `npm run test:e2e:tesseract` and `npm run test:e2e:paddleonnx` select a specific backend.
- `npm run test:e2e:paddleonnx:no-fallback` runs the Chromium Playwright OCR suite against `paddleonnx` with CPU retry disabled so WebGPU failures are surfaced directly.
- `npm run test:e2e:compare-backends` runs the Chromium Playwright OCR dataset against `tesseract` and `paddleonnx` and writes `test-results/ocr-backend-comparison.json`.
- `.github/workflows/ocr-performance.yml` checks relevant pushes and pull requests against a distinct baseline commit. Both Paddle builds run with the same fixtures, browser, CPU/WASM provider, and five workers; any individual-case or cohort regression fails the job. Before/after artifacts are retained. A separate job publishes [reports/ocr-performance.md](reports/ocr-performance.md) only after successful checks on `master`; benchmark and PR jobs have read-only permissions.
- Playwright runs in this repo should use at least 5 workers. The local runner wrappers clamp lower worker counts up to `5`.
- The `paddleonnx` backend uses a bundled multilingual recognition model after text detection, with no Tesseract fallback.

### PaddleOCR implementation

Each pass follows the pinned PaddleX detector/recognizer pipeline with BGR image preparation, DB quadrilateral extraction, cubic perspective rectification with tall-line rotation, one recognition pass per region, and greedy CTC decoding. Recognition uses height 48, a base width of 320 expanded up to 3200, and zero padding after normalization. Confidence comes directly from model probabilities. The selected result preserves decoded characters, punctuation, and spaces.

The worker validates each recognition probability before transferring the highest-scoring class and its probability for each timestep. The receiving context checks the original class count against the dictionary and collapses repeats and blanks. This reduces the transferred recognition data from 18,710 floats to two per timestep while preserving token positions and confidence.

PaddleOCR first reads the captured pixels. A crop with a short side of at most 48 pixels and a long side of at most 512 pixels qualifies for one 4× Canvas retry when recognition is empty or a detected line was dropped. In a strip at least three times as long as it is wide (in either orientation), fragments along the same row or column and unusually few characters for a detected line also qualify. The retry must add non-whitespace characters and retain at least 75% of the original non-whitespace characters in order to replace the first result.

The detector uses the pinned standalone PaddleX PP-OCRv6 policy of `960/max`, stride 32, with a separate 1536-pixel browser ceiling for overrides. Bundled export settings supply threshold `0.2`, box score `0.45`, unclip ratio `1.4`, and at most 3000 contour candidates. Reading order is a separate geometry-based policy: horizontal rows or Japanese columns from right to left. Optional document-orientation and layout models are not bundled.

When a snip's width and height add up to less than 64 pixels, the detector pads the bottom and right to at least 32 pixels per side. The extension maps detections back to that padded size before clipping them to the captured area. This keeps the recognizer crop aligned with the original glyph.

DB rectangles preserve OpenCV's integer convex-hull order, including duplicate-point and equal-area ties. A different hull start can change float32 coordinates and the integer polygon used to accept or reject text. Independent OpenCV fixtures cover hull order, rectangles, scoring, and threshold acceptance.

| Module | Responsibility |
| --- | --- |
| [PaddleOnnxOcrBackend.ts](src/background/ocr/PaddleOnnxOcrBackend.ts) | Pipeline orchestration and debug records |
| [PaddleModelPipeline.ts](src/background/ocr/PaddleModelPipeline.ts) | BGR tensors, resize and padding rules, CTC decoding |
| [PaddleDbPostProcess.ts](src/background/ocr/PaddleDbPostProcess.ts) | Contours, polygon scores, unclip, quadrilaterals |
| [PaddleCropGeometry.ts](src/background/ocr/PaddleCropGeometry.ts) | Cubic perspective crops and vertical rotation |
| [PaddleReadingOrder.ts](src/background/ocr/PaddleReadingOrder.ts) | Ordering detected regions |
| [PaddleOnnxRuntime.ts](src/background/ocr/PaddleOnnxRuntime.ts) | Worker supervision, provider fallback, timeouts and local diagnostics |
| [paddle-worker/worker.ts](src/paddle-worker/worker.ts) | Isolated ORT sessions, hardware adapter selection, device-loss observation and tensor cleanup |
| [PaddleOnnxModelContract.ts](src/background/ocr/PaddleOnnxModelContract.ts) | Model output validation, CTC class selection and dictionary cardinality |

Dictionary preparation preserves YAML apostrophe escaping and the appended space class: 18,708 exported characters plus space and CTC blank match 18,710 model classes. Geometry uses bundled `clipper-lib`; source attributions and redistribution terms in [PaddleGeometry-NOTICE.txt](third-party/PaddleGeometry-NOTICE.txt) accompany extension builds. Export YAML remains alongside the local model assets.

### Checking OCR regressions

Run `npm run test:paddle:unit` for model preparation/decoding, geometry, layout, backend/runtime, capture-flow, scoring, and accuracy-gate tests. Dictionary checks use Python 3: `python -m unittest discover -s tests -p test_paddle_dictionary.py`.

The [recorded performance report](reports/ocr-performance.md) is maintained by CI. For changes, supply `--baseline <before-summary.json>` to `npm run test:ocr:regression -- --actual <after-summary.json>` using a controlled run of the current implementation. The gate checks every baseline case, exact matches, and aggregate scores for the original 20 and general 10 cases separately; additions cannot offset losses. Raw text validates recorded scores, and changed labels, input hashes, or provider/model metadata invalidate the comparison. A green Playwright run alone does not establish non-regression.

JSON summaries retain the historical whitespace-insensitive metric and add `spacingSensitive` accuracy and exact matches. This second metric preserves inline whitespace, removes Japanese layout line breaks, and replaces line breaks between Latin letters/numbers with one space. `rawExactMatch` is diagnostic. Legacy JSON with raw text gains these checks automatically; the default Markdown baseline remains limited to its historical metric and rounded precision.

CI resolves the PR merge base or previous pushed commit, verifies that existing case declarations and fixture bytes are unchanged, and builds both revisions. `node scripts/run-ocr-dataset.mjs --build-dir <extension-dir> --results-subdir <name>` runs a prepared Paddle build with deterministic fixtures and CPU/WASM, preserving results under `test-results/<name>/`. The candidate test harness exercises both builds. Missing or unusable baselines fail the job rather than silently using the candidate as its own baseline.

Screen capture removes the selection overlay, hides existing floating UI, and waits two animation frames before requesting a screenshot. OCR status appears after capture; hidden UI is restored even on failure. [capture.spec.ts](tests/capture.spec.ts) compares real browser-capture pixels across successive snips without running OCR. Inspect captured inputs whenever a snip-mode score changes.

For deterministic backend inputs, set `NAMIDA_TEST_OCR_INPUT_MODE=fixture`. The 30-case dataset retains all 20 original labels and adds [10 synthetic general-text cases](tests/fixtures/GENERAL-OCR-PROVENANCE.md) covering mixed scripts, digits, apostrophes, long lines, color, dark backgrounds, rotation, and multiple lines/columns. Fixed images use each case's configured upscaling; this mode bypasses screen capture. Each `result.input` records its mode and PNG SHA-256, and `--results-subdir` preserves inputs in `ocr-fixture-inputs/`. Compare matching modes and hashes in the same browser environment and exercise the capture tests separately.

Set `NAMIDA_TEST_PADDLE_GPU_ENABLED=0` to run this dataset on CPU and assert WASM execution. On a GPU test host, `NAMIDA_TEST_REQUIRE_WEBGPU=1` makes the dataset require WebGPU sessions and the acceleration integration tests require observed hardware compute dispatches. These are separate test lanes; successful CPU fallback does not count as GPU coverage. The fault tests patch disposable extension copies only. Use `NAMIDA_TEST_EXPECT_STRICT_GPU=1` with the no-fallback build to exercise strict timeout recovery in `tests/paddle-acceleration.spec.ts`.

```powershell
$env:NAMIDA_TEST_OCR_INPUT_MODE = 'fixture'
npm run test:e2e:paddleonnx -- --workers 5 --results-subdir onnx-fixture-before
# After making the change:
npm run test:e2e:paddleonnx -- --workers 5 --results-subdir onnx-fixture-after
npm run test:ocr:regression -- --baseline test-results/onnx-fixture-before/ocr-accuracy-summary.json --actual test-results/onnx-fixture-after/ocr-accuracy-summary.json
Remove-Item Env:NAMIDA_TEST_OCR_INPUT_MODE
```
