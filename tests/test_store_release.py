"""Verify promotion against local release fixtures with GitHub calls mocked."""

import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import test_release_archives


PREPARE = runpy.run_path(Path(__file__).resolve().parents[1] / "scripts" / "prepare-store-release.py")


class StoreReleaseTests(unittest.TestCase):
    repository = "owner/Namida"
    commit = "a" * 40

    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.assets = self.directory / "released"
        self.assets.mkdir()
        test_release_archives.ReleaseArchiveTests().write_archives(self.assets)
        names = {asset: f"namida-ocr-{asset}-2.0.42.zip" for asset in ("chromium", "firefox")}
        digests = {asset: hashlib.sha256((self.assets / name).read_bytes()).hexdigest()
                   for asset, name in names.items()}
        (self.assets / "SHA256SUMS").write_text("\n".join(f"{digests[asset]}  {name}" for asset, name in names.items()))
        self.results = [{"browser": browser, "status": "passed", "archiveSha256": digests[asset]}
                        for browser, asset in PREPARE["BROWSER_ASSETS"].items()]
        self.run = {
            "path": ".github/workflows/webpack.yml", "head_branch": "master", "head_sha": self.commit,
            "run_number": 42, "conclusion": "success", "event": "push",
            "head_repository": {"full_name": self.repository},
        }
        self.download_dir = self.directory / "download"
        self.output = self.directory / "output"
        self.summary = self.directory / "summary"
        self.enterContext(patch.dict(os.environ, GITHUB_OUTPUT=str(self.output), GITHUB_STEP_SUMMARY=str(self.summary)))
        self.enterContext(patch.object(subprocess, "check_output", side_effect=self.read_command))
        self.real_run = subprocess.run
        self.enterContext(patch.object(subprocess, "run", side_effect=self.run_command))

    def read_command(self, args, **kwargs):
        if args[:2] == ("git", "rev-parse"):
            return self.commit
        if args[-1].endswith("/actions/runs/77"):
            return json.dumps(self.run)
        if args[-1].endswith("/releases/tags/build-42"):
            bot = {"login": "github-actions[bot]"}
            return json.dumps({"prerelease": True, "draft": False, "author": bot,
                               "body": "- Internal CI change (`abcd123`)\n\n### Downloads",
                               "assets": [{"name": path.name, "state": "uploaded", "uploader": bot}
                                          for path in self.assets.iterdir()]})
        self.fail(f"Unexpected command {args}")

    def run_command(self, args, **kwargs):
        if args[:2] == ["git", "merge-base"]:
            return
        if args[:3] == ["gh", "release", "download"]:
            for name in (args[index + 1] for index, value in enumerate(args) if value == "--pattern"):
                shutil.copyfile(self.assets / name, self.download_dir / name)
            return
        if args[:3] == ["gh", "run", "download"]:
            for result in self.results:
                directory = self.download_dir / "browser-results" / f"browser-regression-{result['browser']}"
                directory.mkdir(parents=True)
                (directory / "summary.json").write_text(json.dumps(result))
            return
        if args[0] == sys.executable:
            return self.real_run(args, **kwargs)
        self.fail(f"Unexpected command {args}")

    def promote(self, release_notes=None):
        PREPARE["prepare"]("build-42", self.download_dir, self.repository, self.commit, release_notes=release_notes)

    def write_evidence(self):
        (self.assets / PREPARE["REGRESSION_ASSET"]).write_text(json.dumps(self.results))

    def test_accepts_exact_zip_with_release_evidence(self):
        self.write_evidence()
        self.promote()
        self.assertEqual(sorted(p.name for p in (self.download_dir / "archives").iterdir()),
                         ["namida-ocr-chromium-2.0.42.zip", "namida-ocr-firefox-2.0.42.zip"])
        self.assertIn("version=2.0.42", self.output.read_text())
        self.assertFalse((self.download_dir / "notes.txt").exists())

    def test_preserves_manual_notes_and_ignores_prerelease_changelog(self):
        self.write_evidence()
        notes = "Hide the result popup in Settings.\n\n- Keep copying Japanese text 日本語.\n"
        self.promote(notes)
        self.assertEqual((self.download_dir / "notes.txt").read_bytes(), notes.encode("utf-8"))

    def test_rejects_blank_and_oversized_notes_before_download(self):
        for notes, error in [(" \n\t", "Enter release_notes"), ("a" * 3001, "at most 3,000")]:
            with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                self.promote(notes)
        self.assertFalse(self.download_dir.exists())
        self.assertFalse(self.output.exists())

    def test_accepts_older_release_with_retained_test_results(self):
        self.promote()
        self.assertIn("All three browser checks passed.", self.summary.read_text())

    def test_rejects_edge_result_for_different_bytes(self):
        self.results[1]["archiveSha256"] = "0" * 64
        self.write_evidence()
        with self.assertRaisesRegex(ValueError, "edge regression"):
            self.promote()
        self.assertFalse(self.output.exists())

    def test_rejects_run_from_another_workflow(self):
        self.run["path"] = ".github/workflows/other.yml"
        self.write_evidence()
        with self.assertRaisesRegex(ValueError, "successful master build workflow run"):
            self.promote()
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
