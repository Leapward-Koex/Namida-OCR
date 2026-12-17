# AGENTS.md

## Project Identity

Namida OCR is a browser extension only. It is not a web app, desktop app, or SaaS product.

The extension captures a region of the active tab, optionally upscales it, runs OCR locally with bundled OCR assets, copies the recognized Japanese text, and can add furigana or use browser text-to-speech.

Core constraint: keep this project offline-first and serverless. Do not introduce backend services, hosted APIs, telemetry pipelines, auth flows, or any requirement for a project-owned server. Production behavior should come from bundled extension assets and browser-provided capabilities only.

## Browser Support

- Chrome: build with `npm run build:chrome`. Chromium uses the Manifest V3 service worker plus the `offscreen` document flow defined in `manifests/manifest.chrome.json`.
- Edge: Edge support comes from the Chromium build. There is no separate Edge manifest today, so Edge should be treated as a Chromium target that uses the Chrome build output. The popup already has Edge-specific shortcut handling in `src/ui/index.ts`.
- Firefox: build with `npm run build:firefox`. Firefox uses `manifests/manifest.firefox.json`, background scripts, and does not use the Chromium `offscreen` permission/document flow.

When changing permissions, background execution, popup behavior, or shortcut flows, keep Chrome, Edge, and Firefox aligned. If you introduce a Chromium-only API, provide a Firefox-safe path.

## Key Runtime Files

- `src/background/index.ts`: background orchestration, keyboard shortcut handling, OCR/furigana routing, and Chromium offscreen bootstrap.
- `src/background/FuriganaTokenizer.ts`: lazy Kuromoji initialization and word readings in the Firefox background page or Chromium offscreen document.
- `src/background/ocr/OcrService.ts`: OCR backend selection and lifecycle management for offscreen/background OCR.
- `src/background/ocr/TesseractOcrBackend.ts`: bundled Tesseract worker creation and OCR cleanup/scoring behavior.
- `src/background/ocr/ScribeOcrBackend.ts`: experimental `scribe.js-ocr` backend wired for local extension assets only.
- `src/background/ocr/PaddleOnnxOcrBackend.ts`: orchestrates the local PP-OCRv6 detector, rectified text regions, recognizer, and debug records.
- `src/background/ocr/PaddleModelPipeline.ts`: BGR tensor preparation, detector/recognizer resize and padding, and greedy CTC decoding of the winning classes and probabilities.
- `src/background/ocr/PaddleDbPostProcess.ts`: reference DB contours, polygon scoring, Clipper unclip, and quadrilateral output.
- `src/background/ocr/PaddleCropGeometry.ts`: cubic perspective rectification and counterclockwise rotation of tall text lines.
- `src/background/ocr/PaddleReadingOrder.ts`: geometry-based horizontal row or Japanese vertical column ordering, independent of recognized text.
- `src/background/ocr/PaddleImage.ts`: local bitmap decoding and debug-image encoding.
- `src/background/ocr/PaddleOnnxRuntime.ts`: supervises the isolated extension worker, serializes commands, enforces deadlines, and retries provider failures once in a fresh CPU worker. Never reuse a timed-out ORT realm for fallback.
- `src/paddle-worker/worker.ts`: owns the local ONNX Runtime instance, model/session cache, hardware WebGPU adapter, device-loss listener, per-inference GPU error scopes, tensor disposal and output transfer. Treat validation, out-of-memory and internal GPU errors as provider failures even if inference resolves. Automatic providers are WebGPU and WASM. WebNN is excluded for the bundled dynamic models.
- Chromium server builds generate local WGSL hints with `scripts/paddle-webgpu-programs.cjs` from pinned ONNX Runtime Web 1.24.3. Revalidate the private JSEP recipes and independent shader fingerprint for runtime/model upgrades. Preserve `third-party/PaddleWebGPU-NOTICE.txt`. On Windows with at least eight logical processors and 8 GiB reported memory, `src/paddle-worker/warmPaddlePipelines.ts` primes the detector's actual device once with at most four concurrent compilations and a 1.25 s budget. Overlap the recognizer file read only. Finish the bounded warmup before the next session creation or inference. Keep it best-effort, with no extra dispatches or models. Compare direct and preloaded first results, wider follow-up lines, warm throughput and memory in fresh browser profiles. Firefox and CPU execution skip these hints.
- Firefox WASM workers load the bundled plain `ort-wasm-simd-threaded` module and binary. WebGPU and Chromium workers use the matching JSEP pair. In each Firefox worker, overlap the two local model reads but serialize ORT session creation, draining both reads before completing a failed command. Check both runtime pairs in a fresh packaged Firefox install with Work Offline enabled.
- Firefox serves snips with WASM while a second worker warms WebGPU on a small detector tensor and two recognizer widths covering aligned and partial tiles. `PaddleFirefoxRuntime.ts` hands off between whole snips after all three probes succeed and releases the startup WASM worker. Keep full graph optimizations and the default layout for warm throughput. CPU-only settings skip GPU warmup. Strict GPU builds go directly to WebGPU. Measure the first visible result, time to handoff, first wider GPU snip, and steady-state latency separately. Firefox background initialization can start before snip-mode preload.
- For Firefox Paddle snips, request `willReadFrequently` on both 2D capture canvases. Drawing from a GPU-backed source or reading a GPU-backed crop as PNG can stall for the duration of shader compilation. Verify startup with successive live captures as well as fixed-image OCR.
- `src/background/ocr/PaddleOnnxModelContract.ts`: validates model shapes, buffer lengths and dictionary cardinality. The worker validates all raw recognition probabilities and transfers only the first maximum class and its probability per timestep, with the original class count. Check the pairs and class count before decoding or promoting a warmed GPU. Malformed outputs are integration errors.
- `src/offscreen/index.ts`: Chromium offscreen document entrypoint for OCR and furigana work when the background context cannot host workers directly.
- `src/content/index.ts`: content-side snipping, OCR flow, clipboard, overlay, and floating window behavior.
- `src/ui/index.ts`: popup settings UI, browser-specific shortcut UX, and speech voice availability messaging.
- `webpack.config.js`: browser-specific manifest merge plus local bundling of OCR language data and runtime assets, including browser-specific PaddleOCR bundle selection.

## Offline and No-Server Rules

- OCR, upscaling, and furigana generation are expected to run locally from the extension bundle.
- Build the compact Kuromoji dictionary from the installed IPADIC assets using `scripts/compact-kuromoji-dictionary.cjs`. Keep the `.dat.zg` filenames and bundled license notices. Preserve the vocabulary, readings, and costs that determine token selection. Load it only when both the recognized text popup and furigana are enabled, using browser-native gzip decompression where available. Plain clipboard text and the floating result must be available while readings load.
- Keep traineddata, WASM, and model assets bundled locally. Do not switch this project to CDN downloads or server-backed OCR.
- Package Tesseract language data as uncompressed `libs/tesseract-lang/*.traineddata` for every browser to avoid Edge Add-ons rejecting `.gz` assets. If a source model is gzipped, decompress it during the build. Keep both Tesseract and experimental Scribe worker options at `gzip: false`.
- Firefox's Tesseract worker retries a failed Work Offline fetch of its own bundled language data through XMLHttpRequest. Exercise this on a fresh packaged install so cached models cannot mask a loading failure.
- Any `scribe.js-ocr` integration must continue to use extension-local language/model assets. Do not rely on its CDN fallback.
- Any `paddleonnx` integration must continue to use extension-local ONNX, dictionary, manifest, and ONNX Runtime JSEP/WASM assets. Do not rely on remote model fetches or runtime downloads.
- Keep Paddle's Firefox Work Offline fallback for bundled models. Gecko can reject worker `fetch()` before reaching a local `moz-extension:` resource. The worker uses XMLHttpRequest for the same validated model URL when this happens. Verify changes to the loading path with a fresh, packaged Firefox XPI installed after enabling Work Offline.
- Keep both committed PaddleOCR bundles local to the repo when Chromium/server and Firefox/mobile packaging are supported, but only copy the browser-appropriate bundle into `dist/` at build time.
- Keep the built PaddleOCR metadata file named `libs/paddleocr/paddleocr-manifest.json`; Chrome Web Store uploads must not include nested `manifest.json` files beyond the root extension manifest.
- Keep pinned model revisions and ONNX/export-YAML SHA-256 hashes in `models/paddleocr/sources.json`. Preparation verifies these assets and preserves `inference.yml` beside each model. Update the lock deliberately when changing model sources.
- Preserve bundled `clipper-lib` and `third-party/` attribution/license notices when packaging the reference geometry implementation.
- Do not add any extension feature that requires calling an application server to function.
- Browser/system capabilities such as clipboard access or speech synthesis are acceptable. They are not a substitute for adding project servers.
- The only HTTP server in this repo is `tests/serve-fixtures.mjs`, which exists solely to serve local Playwright fixtures during tests. It is not part of product architecture.

## Build and Test Commands

- `npm run build:chrome`
- `npm run build:firefox`
- `npm run test:build`: validates automatic browser version ordering, local/CI identity, and package verification. `python -m unittest discover -s tests -p test_release_archives.py` checks release ZIP identity and layout.
- `npm run prepare:paddleocr-onnx`: downloads the official PP-OCRv6 medium detector/recognizer ONNX repos, extracts the recognition dictionary from `inference.yml`, and refreshes the committed Chromium/server PaddleOCR bundle metadata.
- `npm run prepare:paddleocr-onnx:firefox`: downloads the official PP-OCRv6 small detector plus medium recognizer ONNX repos, extracts the recognition dictionary from `inference.yml`, and refreshes the committed Firefox default mixed PaddleOCR bundle metadata.
- `npm run prepare:paddleocr-onnx:mobile`: downloads the compact PP-OCRv6 tiny detector plus small recognizer ONNX repos, extracts the recognition dictionary from `inference.yml`, and refreshes the compact override PaddleOCR bundle metadata.
- `npm run test:e2e`: builds the Chromium extension with PaddleOCR by default and runs the Playwright suite.
- `npm run test:e2e:tesseract`: runs the Chromium Playwright OCR suite with the bundled `tesseract` backend.
- `npm run test:e2e:scribejs`: runs the Chromium Playwright OCR suite with the experimental `scribejs` backend.
- `npm run test:e2e:paddleonnx`: runs the Chromium Playwright OCR suite with the bundled `paddleonnx` backend.
- `npm run test:e2e:paddleonnx:no-fallback`: disables Namida's CPU retry so WebGPU failures surface directly. It does not disable CPU operator placement inside an ORT WebGPU session. Failed workers must still be terminated.
- `npm run test:e2e:compare-backends`: builds and runs the Playwright OCR dataset against `tesseract`, experimental `scribejs`, and `paddleonnx`, then writes a comparison summary to `test-results/`.
- `npm run test:e2e:compare-models`: runs the OCR dataset with Tesseract against the bundled `jpn*` models and writes comparison output to `test-results/`.
- `npm run test:paddle:unit`: runs preparation/CTC, geometry, reading-order, backend/runtime, capture-flow, scoring, and accuracy-gate tests without loading OCR models.
- `npm run test:ocr:regression -- --actual <summary.json>`: runs `node scripts/check-ocr-regression.mjs` against `reports/ocr-performance.md` by default. Use `--baseline <before-summary.json>` for a controlled before/after comparison. It checks each baseline case, exact matches, and aggregate scores, including original/general cohorts. JSON with raw text additionally checks spacing-sensitive accuracy; extra cases cannot offset a regression. Changed labels, input hashes, or provider/model metadata invalidate comparisons.
- `node scripts/run-ocr-dataset.mjs --build-dir <extension-dir> --results-subdir <name>`: runs a prepared Chromium Paddle build with fixed fixture input, CPU/WASM, and five workers, preserving comparison artifacts under `test-results/<name>/`.
- `python -m unittest discover -s tests -p test_paddle_dictionary.py`: validates dictionary extraction and the committed PP-OCRv6 vocabulary. Use a Python 3 interpreter.

When running Playwright from this repo, always use at least 5 workers/runners so failures surface quickly. The local runner wrappers clamp lower worker values up to `5`.

The default OCR backend is `paddleonnx`. Apply the build-time default when `OcrBackend` is absent from synced storage so existing profiles with no saved choice use the current default on upgrade. Save `OcrBackend` when the user switches engines in the popup. Normal builds offer bundled `paddleonnx` and `tesseract`, and `NAMIDA_OCR_BACKEND` or `--env ocr_backend=...` can change the build-time default.

Firefox builds should package the smaller PP-OCRv6 `mobile_det_server_rec` mixed PaddleOCR bundle (`small_det` + `medium_rec`) by default to stay within Firefox add-on size limits. Chromium builds should continue to package the PP-OCRv6 `server` bundle (`medium_det` + `medium_rec`) by default unless `NAMIDA_PADDLE_ONNX_MODEL_VARIANT` / `--env paddleonnx_model_variant=...` explicitly overrides that selection.

Playwright exercises the Chromium extension harness. The separate release suite (`npm run test:release`) runs the unmodified packaged extension in Google Chrome, Microsoft Edge and Firefox. It uses a headed browser with a native Alt+Q shortcut to exercise the shipped activeTab permission. Keep the external-network restriction, Firefox Work Offline installation, exact OCR and clipboard assertions, and the per-browser ZIP digest checks. See the README for local prerequisites and testing a single archive.

## OCR Test Expectations

- The recognized text popup is enabled by default. When disabled, OCR still copies successful results to the clipboard and skips the floating progress, result, and error states.
- The default Tesseract OCR model is `jpn_vert`.
- The optional `scribejs` backend is experimental. Treat timeouts or missing OCR output as runtime integration failures first, not as OCR-quality regressions.
- The `paddleonnx` backend runs pure PaddleOCR ONNX inference with no Tesseract fallback. Investigate startup/session failures and unexpected missing regions or empty output on known-text fixtures as integration issues first. A blank image should return no text.
- Chromium/server and Firefox/mobile PaddleOCR bundles may have different package sizes, startup time, and OCR accuracy characteristics. Evaluate regressions against the bundle that the target browser actually ships.
- The popup presents `tesseract` as the faster/lower-accuracy option and `paddleonnx` as the slower/higher-accuracy option. Tesseract-only and Paddle-only controls should stay scoped to the matching backend in the popup.
- Tesseract popup settings include a text-direction selector that maps to bundled `jpn` vs `jpn_vert` model selection. Keep that mapping local to the bundled extension assets.
- Tesseract page segmentation is not user-configurable in the popup. It should be derived automatically from the selected text direction/model: `jpn_vert` uses single-block vertical and `jpn` uses single-block.
- Tesseract retains the original OCR candidate and makes at most one resize/white-border retry for empty or low-confidence results. Preserve its conservative confidence, score, Japanese-ratio, and text-retention guards; unconditional preprocessing regresses existing samples. Keep these heuristics scoped to Tesseract.
- Tesseract queues entire recognition requests, including preprocessing/retries, per cached worker. Termination must drain accepted work. Chromium offscreen document checks/creation also share a promise to support simultaneous first requests.
- Use bitmap decoding for Tesseract retry preparation: `Image.decode()` can stall in Chromium's hidden offscreen document. Keep preprocessing local and retain the original result if it fails.
- The OCR dataset has 30 cases: 20 unchanged original manga/Japanese cases and 10 known-label synthetic general-text cases. The latter cover mixed Japanese/Latin/digits, apostrophes, long lines, colors, dark backgrounds, rotation, and multiple rows/columns; their provenance is in `tests/fixtures/GENERAL-OCR-PROVENANCE.md`.
- Do not assume every OCR case will be an exact text match, and do not treat every OCR miss as a pure application bug.
- Some E2E or model-comparison runs may remain non-perfect because OCR quality is a model limitation, not necessarily a regression in extension code.
- When assessing OCR changes, look at the generated summaries in `test-results/` and compare accuracy/regression trends instead of expecting perfect recognition.
- PP-OCRv6 dictionaries contain 18,708 exported entries plus an appended space, with CTC blank supplied separately by the decoder: 18,710 output classes in total. Preserve YAML apostrophe escaping when regenerating dictionaries; a quoted apostrophe must decode to one character.
- Preserve decoded Paddle characters, punctuation, and spaces. Its CTC confidence is the mean of emitted model probabilities, including spaces; do not apply softmax again, Japanese-only scoring, or Tesseract text cleanup.

## Paddle Reference Pipeline

- The normal path is one BGR detector pass, DB quadrilaterals, cubic perspective crops, rotation when crop height/width is at least 1.5, one BGR recognition pass per region, greedy CTC, then line assembly. It has no grayscale/binarized retries, whole-selection fallback, projection splits, character substitutions, or language penalties.
- Always capture Paddle snips at native resolution. Offer manual scaling only for Tesseract and preserve its stored preference. A tiny Paddle crop (short side ≤48 and long side ≤512 captured pixels) can retry the same source once with high-quality 4× Canvas when empty or apparently incomplete. Keep the bounded retry inside the same queued Paddle request. Only select a retry that adds text and retains at least 75% of the native non-whitespace characters in order.
- Detector preprocessing follows pinned PaddleX standalone PP-OCRv6 `960/max` with stride 32. The separate 1536-pixel ceiling bounds explicit browser-policy overrides. Bundled export DB settings are threshold `0.2`, box score `0.45`, unclip ratio `1.4`, and 3000 contour candidates. Fast polygon scoring and no dilation follow the pinned PaddleX defaults.
- When source width plus height is below 64 pixels, the detector pads the bottom and right to at least 32 pixels per side. Project boxes back through the padded dimensions before clipping to the original snip. Apply the contour cap in reverse discovery order before size and score filtering.
- Preserve OpenCV's integer convex-hull order and equal-area rectangle ties: float32 coordinates are truncated when building polygon score masks, so an arbitrary hull rotation can change threshold acceptance. Keep the independent hull/rectangle and boundary-score reference fixtures.
- Recognition uses height 48, base width 320 expanding to 3200, and zero padding after normalization. Overlong lines are resized completely to the 3200-pixel cap; they are not silently truncated. Width clamping is recorded in debug data.
- Japanese right-to-left column ordering is an application layout policy in `PaddleReadingOrder.ts`, inferred from detected geometry when the background requests `PSM.AUTO`. Optional document/orientation/layout models are not bundled; mixed-orientation pages remain a limitation.

## Paddle ONNX Reliability Workflow

- Keep `reports/ocr-performance.md` as the CI-maintained performance baseline. Use a preserved current-build run for controlled comparisons; do not rewrite recorded scores or labels to make a run pass.
- The OCR Performance workflow compares distinct baseline/candidate builds using the candidate harness, identical fixture bytes, CPU/WASM, and five workers. It rejects removed/changed baseline case declarations and fixture bytes before running. Benchmark and PR jobs stay read-only; a separate successful `master` job may publish the report. Preserve before/after artifacts and fail closed when a baseline is unavailable.
- Keep historical whitespace-insensitive scores stable. Schema-v2 JSON also records spacing-sensitive scores: preserve inline spaces/tabs, remove Japanese layout line breaks, and insert one space at line breaks between Latin letters/numbers. Raw exact match is diagnostic. Require recorded scores and aggregates to agree with raw text; do not drop missing metrics to pass a comparison.
- When improving one `paddleonnx` OCR case, do not rerun the whole ONNX suite on every edit. Rebuild once, then run only the target case until it reaches the task's target pass rate. After the focused case is stable, run the full ONNX suite and confirm that the other cases did not regress.
- If fixing a regression introduced by a `paddleonnx` change, rerun the full suite after the focused case recovers. Compare every case and both the original-20 and general-10 cohorts against matching current-baseline inputs.
- For this workflow, define "pass" up front for the task. In practice that usually means either exact match or hitting a chosen `characterAccuracy` threshold for the case. Playwright records metrics rather than enforcing absolute per-case Paddle thresholds; use generated JSON for focused pass-rate tracking and run the before/after accuracy gate for non-regression. CI runs this gate explicitly.
- Keep Playwright at `5` workers or more even for filtered runs. The local wrappers clamp worker counts up to `5`, and direct Playwright invocations should do the same.
- Preserve before/after data when useful with `--results-subdir ...` on the wrapper runs so you can compare summaries instead of relying on memory.
- Verify the OCR input before attributing a score change to the model. Hide the selection and floating UI, wait two animation frames before capture, restore UI in `finally`, then show OCR status. Preserve the nested/idempotent hide handling. `tests/capture.spec.ts` compares actual browser pixels over successive snips without OCR; `tests/capture-flow.test.mjs` covers ordering and failure restoration.
- Set `NAMIDA_TEST_OCR_INPUT_MODE=fixture` for deterministic input preparation: all 30 cases use fixed images, each case's configured upscaling, and the existing scoring format, bypassing capture. Each result records its mode and PNG SHA-256 in `result.input`. Compare matching modes and hashes from the same browser environment; exercise capture mode separately. Playwright success alone is not an accuracy gate, and a combined average can hide cohort or individual-case losses.

PowerShell example for controlled backend comparison (run the `before` sweep before editing):

```powershell
$env:NAMIDA_TEST_OCR_INPUT_MODE = 'fixture'
npm run test:e2e:paddleonnx -- --workers 5 --results-subdir onnx-fixture-before
# Apply the change, then rebuild and run the same cases through the wrapper.
npm run test:e2e:paddleonnx -- --workers 5 --results-subdir onnx-fixture-after
npm run test:ocr:regression -- --baseline test-results/onnx-fixture-before/ocr-accuracy-summary.json --actual test-results/onnx-fixture-after/ocr-accuracy-summary.json
Remove-Item Env:NAMIDA_TEST_OCR_INPUT_MODE
```

PowerShell example for a focused single-case pass-rate loop:

```powershell
node .\node_modules\webpack-cli\bin\cli.js --env browser=chrome --env ocr_backend=paddleonnx --env ocr_model=jpn_vert --env paddleonnx_model_variant=server --mode production

$env:NAMIDA_TEST_OCR_BACKEND = 'paddleonnx'
$env:NAMIDA_TEST_OCR_MODEL = 'jpn_vert'
$env:NAMIDA_TEST_OCR_INPUT_MODE = 'fixture'
$env:PLAYWRIGHT_WORKERS = '5'

$case = 'case-008-ore-otoko-no-ko-damon'
$targetAccuracy = 0.80
$runs = 10
$passes = 0

for ($i = 1; $i -le $runs; $i++) {
    node .\node_modules\@playwright\test\cli.js test .\tests\extension.spec.ts --project chromium-extension --workers 5 --grep "recognizes $case"
    $result = Get-Content ".\test-results\ocr-case-results\$case.json" | ConvertFrom-Json
    if ($result.characterAccuracy -ge $targetAccuracy) {
        $passes += 1
    }
}

"{0}/{1} runs met target ({2:P1})" -f $passes, $runs, ($passes / $runs)
```

After the focused case meets the target pass rate, run the full regression sweep:

```powershell
npm run test:e2e:paddleonnx -- --workers 5 --results-subdir onnx-full-after
Remove-Item Env:NAMIDA_TEST_OCR_INPUT_MODE
```

- The main focused-run artifacts are `test-results/ocr-case-results/<case>.json` and `test-results/ocr-debug/<case>/`.
- `tests/extension.spec.ts` always enables `OcrDebugArtifacts` for the OCR dataset and persists `snapshot.json` plus PNG crops/attempt images under `test-results/ocr-debug/<case>/`.
- Schema-v2 `snapshot.json` records detector/recognizer parameters, tensor shapes, run counts, inferred direction, and region quadrilaterals. `candidates.detected` and `candidates.selected` describe assembled lines; `fullCrop`/`projected` are null and `projectedGroups` is empty by design.
- `working-crop.png` is the input image before detector resizing. Each detected-group PNG is the rectified line actually recognized. Its single attempt records rotation, input shape/content width, width clamping, decoded tokens and probabilities, and acceptance.
- A successful Canvas replacement uses the scaled image for `working-crop.png` and preserves the original snip in `source-crop.png` for input hashing. The snapshot describes the selected pass's groups and detector shape. Its run counts include both passes and `recovery` records the retry reason and outcome.
- Missing or merged regions require inspecting `PaddleModelPipeline.ts` detector resizing and `PaddleDbPostProcess.ts` thresholds/contours/unclip. Wrong crop geometry belongs in `PaddleCropGeometry.ts`; wrong line ordering belongs in `PaddleReadingOrder.ts`.
- A wrong line with correct geometry requires inspecting recognition tensor preparation, `compactCtcOutput()` in `PaddleOnnxModelContract.ts`, `decodeCtcWinners()` in `PaddleModelPipeline.ts`, the dictionary, and token probabilities. There is no candidate-ranking or projection recovery path to tune.
- If runs vary because of runtime/provider behavior instead of OCR quality, inspect `snapshot.pipeline.acceleration` and the popup GPU status. They report requested GPU preference, current provider, adapter details when exposed, completed inference count, runtime generation and fallback reason. Provider names do not prove every operator ran on the GPU. Search logs for `Restarting OCR in a fresh CPU worker`.
- `tests/paddle-acceleration.spec.ts` exercises the built Chromium extension with test-only GPU faults. Set `NAMIDA_TEST_REQUIRE_WEBGPU=1` on a GPU test host to require real hardware execution instead of skipping unavailable hardware. Always use at least five configured workers. `tests/upscaler.spec.ts` checks repeated offline AI requests with the bundled model.
- Set `NAMIDA_TEST_PADDLE_GPU_ENABLED=0` for a CPU-only dataset run; it asserts WASM provider selection. Do not combine it with `NAMIDA_TEST_REQUIRE_WEBGPU=1`. Compare CPU/GPU results with matching fixture hashes. For the strict timeout test, combine the no-fallback build with `NAMIDA_TEST_EXPECT_STRICT_GPU=1`.
- Keep runtime settings, backend selection, inference and the returned debug snapshot in one service queue operation. Reading acceleration status must not initialize a model or create an offscreen document. GPU retry joins the same lifecycle queue; changing GPU preference or terminating the backend clears the fallback state.
- Entering snip mode requests best-effort Paddle preloading without waiting before selection/capture. Only preload when Paddle is selected; use the normal service initialization queue and cached sessions with current GPU settings. Route Chromium through the shared offscreen bootstrap and Firefox directly through the background service. Preload failure must not block a later scan.
- Upscaler libraries/model initialize only on AI requests. Keep the settings enum in `src/interfaces/UpscaleMethod.ts` free of model imports and dispose caller-owned TensorFlow tensors after asynchronous inference/data reads.

## Change Guidance

- `.github/workflows/webpack.yml` builds Chrome/Edge and Firefox ZIPs and publishes automatic `build-<run number>` GitHub prereleases from `master` only after all three release browser checks pass on those ZIPs. Keep PR jobs read-only and preserve the stale-rerun, archive-identity and tested-hash guards. Attach the passing browser regression hashes to the prerelease for store promotion.
- `.github/workflows/publish-stores.yml` promotes a selected CI prerelease to the existing Chrome, Edge, and Firefox listings. Keep store submissions manual-dispatch-only on `master`, verify the tested ZIP hashes before authenticating to the stores, keep the verification-only and configuration-only paths free of store calls, and give authentication-only checks read-only store requests. Require manually supplied notes for Edge or Firefox submissions. Store credentials belong in the `Production` GitHub environment. Attach buildable same-commit source for Firefox review and allow targeting one store when recovering from a partial submission.
- `scripts/build-info.cjs` maps the workflow counter to `2.<high 16 bits>.<low 16 bits>` and embeds commit/run/attempt metadata. Do not reset the workflow counter without advancing the version epoch. Numeric versions stay constant across reruns; each artifact records its actual attempt. Local builds use `2.0.0` plus source identity and a dirty marker. Do not manually bump package.json for extension releases.
- Keep task-specific research, audit notes, probe results, and agent artifacts out of commits. Store temporary results in ignored `test-results/` or `.tmp/`; the CI-maintained `reports/ocr-performance.md` remains tracked. Retain reusable tests, fixture provenance, and required third-party notices.
- Preserve the browser-extension-only architecture.
- Preserve offline behavior and the no-server product boundary.
- Keep Chrome/Edge and Firefox differences explicit in manifests and runtime code.
- Flag `scribe.js-ocr` changes as licensing-sensitive. The npm package is AGPL-3.0, so do not assume it is shippable under the current project license without an explicit licensing decision.
- Flag `paddleonnx` model and runtime asset changes when they materially affect extension package size, startup time, or browser compatibility.
- If a change affects browser support, packaging, or OCR expectations, update this file along with the README or related docs.
