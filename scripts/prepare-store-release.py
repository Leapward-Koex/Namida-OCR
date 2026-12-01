"""Download a CI prerelease and verify the ZIPs against its browser test results."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile


BROWSER_ASSETS = {"chrome": "chromium", "edge": "chromium", "firefox": "firefox"}
REGRESSION_ASSET = "browser-regression.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_command(*args):
    return subprocess.check_output(args, encoding="utf-8").strip()


def release_version(tag):
    require(re.fullmatch(r"build-[1-9][0-9]{0,9}", tag), "Enter a build-<run number> tag.")
    number = int(tag.removeprefix("build-"))
    require(number <= 0xFFFFFFFF, "Build number is out of range.")
    high, low = divmod(number, 65536)
    return number, f"2.{high}.{low}"


def verify_build_run(run, repository, commit, number):
    expected = {
        "path": ".github/workflows/webpack.yml",
        "head_branch": "master",
        "head_sha": commit,
        "run_number": number,
        "conclusion": "success",
    }
    require(all(run.get(key) == value for key, value in expected.items())
            and run.get("event") in {"push", "workflow_dispatch"}
            and (run.get("head_repository") or {}).get("full_name") == repository,
            "The packages must come from a successful master build workflow run in this repository.")


def verify_regression(results, digests):
    require(isinstance(results, list) and len(results) == len(BROWSER_ASSETS),
            "Expected one regression result per browser.")
    for browser, asset in BROWSER_ASSETS.items():
        matching = [item for item in results if item["browser"] == browser]
        require(len(matching) == 1 and matching[0]["status"] == "passed"
                and matching[0]["archiveSha256"] == digests[asset],
                f"The {browser} regression did not pass on this exact ZIP.")


def prepare(tag, directory, repository, master_commit, *, release_notes=None):
    if release_notes is not None:
        require(release_notes.strip(), "Enter release_notes for Edge and Firefox submissions.")
        require(len(release_notes) <= 3000, "Release notes must be at most 3,000 characters.")

    number, version = release_version(tag)
    commit = read_command("git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}")
    subprocess.run(["git", "merge-base", "--is-ancestor", commit, master_commit], check=True)
    release = json.loads(read_command("gh", "api", f"repos/{repository}/releases/tags/{tag}"))
    require(release["prerelease"] and not release["draft"]
            and release["author"]["login"] == "github-actions[bot]",
            "Select a published GitHub Actions build prerelease.")

    filenames = {asset: f"namida-ocr-{asset}-{version}.zip" for asset in ("chromium", "firefox")}
    selected_assets = {*filenames.values(), "SHA256SUMS"}
    assets = {asset["name"]: asset for asset in release["assets"]}
    if REGRESSION_ASSET in assets:
        selected_assets.add(REGRESSION_ASSET)
    for name in sorted(selected_assets):
        asset = assets.get(name)
        require(asset and asset["state"] == "uploaded" and asset["uploader"]["login"] == "github-actions[bot]",
                f"Missing CI release asset: {name}")

    directory.mkdir(parents=True, exist_ok=True)
    subprocess.run(["gh", "release", "download", tag, "--repo", repository, "--dir", str(directory),
                    *[arg for name in sorted(selected_assets) for arg in ("--pattern", name)]], check=True)
    digest_map = {}
    run_ids = set()
    for asset, filename in filenames.items():
        with (directory / filename).open("rb") as file:
            digest_map[asset] = hashlib.file_digest(file, "sha256").hexdigest()
        with zipfile.ZipFile(directory / filename) as archive:
            info = json.loads(archive.read("build-info.json"))
        require(info["sequence"] == number and info["tag"] == tag, f"Incorrect build tag in {filename}")
        run_ids.add(info["runId"])
    require(len(run_ids) == 1, "The ZIPs must come from the same build workflow run.")
    run_id = run_ids.pop()
    require(isinstance(run_id, str) and re.fullmatch(r"[1-9][0-9]*", run_id), "Invalid build workflow run ID.")
    run = json.loads(read_command("gh", "api", f"repos/{repository}/actions/runs/{run_id}"))
    verify_build_run(run, repository, commit, number)

    checksum_lines = (directory / "SHA256SUMS").read_text(encoding="utf-8").splitlines()
    expected_checksums = [f"{digest_map[asset]}  {filename}" for asset, filename in filenames.items()]
    require(sorted(checksum_lines) == sorted(expected_checksums), "The ZIPs do not match SHA256SUMS.")

    if REGRESSION_ASSET in assets:
        results = json.loads((directory / REGRESSION_ASSET).read_text(encoding="utf-8"))
    else:
        # Earlier prereleases can be promoted while their original test results are retained.
        result_directory = directory / "browser-results"
        try:
            subprocess.run(["gh", "run", "download", run_id, "--repo", repository,
                            "--pattern", "browser-regression-*", "--dir", str(result_directory)], check=True)
            results = [json.loads((result_directory / f"browser-regression-{browser}" / "summary.json")
                                  .read_text(encoding="utf-8")) for browser in BROWSER_ASSETS]
        except (OSError, subprocess.CalledProcessError) as error:
            raise ValueError("Original browser test evidence is unavailable. Select a newer tested build.") from error
    verify_regression(results, digest_map)

    # The shared verifier expects a directory containing only the two browser ZIPs.
    archive_directory = directory / "archives"
    archive_directory.mkdir()
    for filename in filenames.values():
        (directory / filename).rename(archive_directory / filename)
    subprocess.run([sys.executable, str(Path(__file__).with_name("verify-release-archives.py")),
                    str(archive_directory), version, commit],
                   env={**os.environ, "GITHUB_RUN_ID": run_id}, check=True)

    release_url = f"https://github.com/{repository}/releases/tag/{tag}"
    if release_notes is not None:
        (directory / "notes.txt").write_text(release_notes, encoding="utf-8", newline="")

    with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
        print(f"version={version}\ncommit={commit}", file=output)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        print(f"## Verified [{tag}]({release_url})\n\n"
              f"Extension version `{version}` from build run `{run_id}`. All three browser checks passed.\n\n"
              f"- Chromium SHA-256 `{digest_map['chromium']}`\n"
              f"- Firefox SHA-256 `{digest_map['firefox']}`\n", file=summary)


if __name__ == "__main__":
    try:
        release_notes = None
        if os.environ.get("REQUIRE_RELEASE_NOTES") == "true":
            event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
            release_notes = event.get("inputs", {}).get("release_notes", "")
            require(isinstance(release_notes, str), "Enter release_notes as text.")
        prepare(sys.argv[1], Path(sys.argv[2]), os.environ["GITHUB_REPOSITORY"], os.environ["GITHUB_SHA"],
                release_notes=release_notes)
    except (KeyError, OSError, ValueError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(f"Store release verification failed: {error}")
