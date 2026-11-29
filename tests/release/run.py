"""Exercise packaged Namida releases using the installed desktop browsers."""

import argparse
from contextlib import contextmanager
from hashlib import file_digest
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import traceback
from zipfile import ZipFile, ZIP_DEFLATED


ROOT = Path(__file__).resolve().parents[2]
BROWSERS = ("firefox", "chrome", "edge")


@contextmanager
def fixture_server():
    # Let the OS select the port so concurrent jobs never reuse someone else's server.
    with subprocess.Popen(
        ["node", "tests/serve-fixtures.mjs", "0"], cwd=ROOT,
        stdout=subprocess.PIPE, text=True, encoding="utf-8",
    ) as server:
        try:
            line = server.stdout.readline().strip()
            match = re.fullmatch(r"Fixture server listening on (http://127\.0\.0\.1:\d+)", line)
            if not match:
                raise RuntimeError(f"Fixture server failed to start: {line!r}")
            yield match[1]
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()


def build_archive(target, temporary):
    directory = temporary / target
    subprocess.run([
        "node", "node_modules/webpack-cli/bin/cli.js", "--env", f"browser={target}",
        "--mode", "production", "--output-path", str(directory),
    ], cwd=ROOT, check=True)
    subprocess.run(["node", "scripts/verify-extension-build.cjs", str(directory), target],
                   cwd=ROOT, check=True)
    archive = temporary / f"{target}.zip"
    with ZipFile(archive, "w", ZIP_DEFLATED, compresslevel=1) as package:
        for entry in sorted(directory.rglob("*")):
            if entry.is_file():
                package.write(entry, entry.relative_to(directory))
    return archive


def browser_messages(browser, driver):
    if browser == "firefox":
        with driver.context(driver.CONTEXT_CHROME):
            return driver.execute_script("""
                return Services.console.getMessageArray().slice(-80)
                    .map(entry => (entry.message ?? "").slice(0, 1000));
            """)
    return [entry["message"][:1000] for entry in driver.get_log("browser")[-80:]]


def test_browser(browser, archive, results, fixture_origin, launch_browser, run_scenarios):
    results.mkdir(parents=True, exist_ok=True)
    screenshot = results / "failure.png"
    screenshot.unlink(missing_ok=True)
    summary = {"browser": browser, "status": "running", "checks": []}
    summary_path = results / "summary.json"

    def save():
        summary_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    @contextmanager
    def check(name):
        step = {"name": name, "status": "running"}
        summary["checks"].append(step)
        save()
        print(f"[{browser}] {name}", flush=True)
        start = time.monotonic()
        try:
            yield step
            step["status"] = "passed"
        except Exception:
            step["status"] = "failed"
            raise
        finally:
            step["seconds"] = round(time.monotonic() - start, 2)
            save()

    save()
    try:
        with archive.open("rb") as file:
            summary["archiveSha256"] = file_digest(file, "sha256").hexdigest()
        with TemporaryDirectory(prefix="namida-release-") as temporary:
            directory = Path(temporary)
            with ZipFile(archive) as package:
                info = json.loads(package.read("build-info.json"))
                target = "firefox" if browser == "firefox" else "chrome"
                if info["browser"] != target:
                    raise ValueError(f"{browser} requires the {target} build, got {info['browser']}")
                summary["build"] = info
                if browser == "firefox":
                    # GeckoDriver installs the archive itself. Only its ID is needed here.
                    package.extract("manifest.json", directory)
                else:
                    package.extractall(directory)
            with launch_browser(browser, directory, archive=archive) as (driver, origin):
                summary["browserVersion"] = driver.capabilities["browserVersion"]
                try:
                    run_scenarios(driver, origin, fixture_origin, browser, check)
                    if not summary["checks"]:
                        raise RuntimeError("The browser did not run any release checks")
                except Exception:
                    # Preserve the original failure even when the browser itself has crashed.
                    try:
                        if driver.save_screenshot(str(screenshot)):
                            summary["screenshot"] = screenshot.name
                    except Exception as error:
                        summary["screenshotError"] = str(error)
                    try:
                        summary["browserConsole"] = browser_messages(browser, driver)
                    except Exception as error:
                        summary["consoleError"] = str(error)
                    raise
        summary["status"] = "passed"
    except Exception:
        summary.update(status="failed", error=traceback.format_exc())
        print(summary["error"], file=sys.stderr)
    finally:
        save()
    print(f"[{browser}] {summary['status']} — {summary_path}", flush=True)
    return summary["status"] == "passed"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", choices=(*BROWSERS, "all"), default="all")
    parser.add_argument("--archive", type=Path, help="Test an existing release ZIP in one browser")
    parser.add_argument("--results-dir", type=Path, default=ROOT / "test-results/release")
    args = parser.parse_args()
    if not __debug__:
        parser.error("The release checks require Python assertions. Disable optimized mode.")
    if args.archive and args.browser == "all":
        parser.error("--archive requires one --browser")
    if args.archive and not args.archive.is_file():
        parser.error(f"Archive does not exist: {args.archive}")
    try:
        from browser import launch_browser
        from scenarios import run_scenarios
    except ModuleNotFoundError as error:
        if error.name == "selenium":
            parser.exit(1, "Install test dependencies with python -m pip install -r tests/release/requirements.txt\n")
        raise

    browsers = BROWSERS if args.browser == "all" else (args.browser,)
    passed = True
    with TemporaryDirectory(prefix="namida-release-build-") as temporary, fixture_server() as origin:
        archives = {}
        for browser in browsers:
            target = "firefox" if browser == "firefox" else "chrome"
            if target not in archives:
                archives[target] = args.archive.resolve() if args.archive else build_archive(target, Path(temporary))
            results = args.results_dir / browser if args.browser == "all" else args.results_dir
            if not test_browser(browser, archives[target], results.resolve(), origin, launch_browser, run_scenarios):
                passed = False
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
