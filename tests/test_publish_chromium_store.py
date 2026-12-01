from contextlib import redirect_stderr
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "publish-chromium-store.py"
SPEC = importlib.util.spec_from_file_location("publish_chromium_store", SCRIPT)
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)


class ChromiumPublishingTest(unittest.TestCase):
    version = "2.0.100"
    archive = Path("namida-ocr-chromium-2.0.100.zip")

    def setUp(self):
        credentials = patch.dict("os.environ", {
            "CHROME_PUBLISHER_ID": "publisher-id",
            "CHROME_ACCESS_TOKEN": "synthetic-token",
            "EDGE_PRODUCT_ID": "d34f98f5-f9b7-42b1-bebb-98707202b21b",
            "EDGE_CLIENT_ID": "client-id",
            "EDGE_API_KEY": "synthetic-key",
        })
        credentials.start()
        self.addCleanup(credentials.stop)
        sleeping = patch.object(publisher.time, "sleep")
        sleeping.start()
        self.addCleanup(sleeping.stop)

    def test_chrome_waits_for_validation_and_submits_the_tested_zip(self):
        item = {"itemId": publisher.CHROME_ITEM_ID}
        with patch.object(publisher, "request", side_effect=[
            (item, None),
            ({**item, "uploadState": "IN_PROGRESS"}, None),
            ({**item, "lastAsyncUploadState": "IN_PROGRESS"}, None),
            ({**item, "lastAsyncUploadState": "SUCCEEDED"}, None),
            ({**item, "state": "PENDING_REVIEW"}, None),
        ]) as request:
            self.assertIn("accepted", publisher.publish_chrome(self.archive, self.version))
        calls = request.call_args_list
        self.assertEqual([call.args[1] for call in calls], ["GET", "POST", "GET", "GET", "POST"])
        self.assertEqual(calls[1].kwargs["archive"], self.archive)
        self.assertEqual(json.loads(calls[-1].kwargs["body"]), {"publishType": "DEFAULT_PUBLISH"})

    def test_chrome_does_not_resubmit_a_version_already_pending_review(self):
        status = {
            "itemId": publisher.CHROME_ITEM_ID,
            "submittedItemRevisionStatus": {
                "state": "PENDING_REVIEW",
                "distributionChannels": [{"crxVersion": self.version}],
            },
        }
        with patch.object(publisher, "request", return_value=(status, None)) as request:
            self.assertIn("already pending review", publisher.publish_chrome(self.archive, self.version))
        request.assert_called_once()

    def test_chrome_does_not_publish_an_upload_with_a_different_version(self):
        item = {"itemId": publisher.CHROME_ITEM_ID}
        with patch.object(publisher, "request", side_effect=[
            (item, None),
            ({**item, "uploadState": "SUCCEEDED", "crxVersion": "2.0.99"}, None),
        ]) as request:
            with self.assertRaisesRegex(publisher.PublishError, "unexpected version"):
                publisher.publish_chrome(self.archive, self.version)
        self.assertEqual(request.call_count, 2)

    def test_chrome_cli_accepts_publishing_without_a_notes_file(self):
        arguments = ['publish-chromium-store.py', 'chrome', '--archive', str(self.archive), '--version', self.version]
        with (
            patch('sys.argv', arguments),
            patch.object(Path, 'is_file', return_value=True),
            patch.object(publisher, 'publish_chrome', return_value='accepted') as publish,
            patch.object(publisher, 'report'),
        ):
            self.assertEqual(publisher.main(), 0)
        publish.assert_called_once_with(self.archive, self.version)

    def test_edge_cli_requires_a_notes_file(self):
        arguments = ['publish-chromium-store.py', 'edge', '--archive', str(self.archive), '--version', self.version]
        with patch('sys.argv', arguments), redirect_stderr(io.StringIO()) as output:
            with self.assertRaises(SystemExit) as error:
                publisher.main()
        self.assertEqual(error.exception.code, 2)
        self.assertIn('--notes is required for Edge publishing', output.getvalue())

    def test_chrome_auth_check_only_reads_namida_status(self):
        with (
            patch('sys.argv', ['publish-chromium-store.py', 'chrome', '--check-auth']),
            patch.object(publisher, "request", return_value=({"itemId": publisher.CHROME_ITEM_ID}, None)) as request,
            patch.object(publisher, "report") as report,
        ):
            self.assertEqual(publisher.main(), 0)
        request.assert_called_once_with(
            publisher.CHROME_HOST, "GET", f"/v2/publishers/publisher-id/items/{publisher.CHROME_ITEM_ID}:fetchStatus",
            {"Authorization": "Bearer synthetic-token"}, operation="Chrome status lookup",
        )
        self.assertIn("authenticated", report.call_args.args[0])

    def test_chrome_auth_check_refuses_a_different_listing(self):
        with patch.object(publisher, "request", return_value=({"itemId": "different"}, None)):
            with self.assertRaisesRegex(publisher.PublishError, "did not identify Namida"):
                publisher.check_chrome_auth()

    def test_chrome_permission_diagnostics_classify_known_causes(self):
        for reason, guidance in [
            ("SERVICE_DISABLED", "Enable the Chrome Web Store API"),
            ("ACCESS_TOKEN_SCOPE_INSUFFICIENT", "needs the Chrome Web Store OAuth scope"),
            ("other-detail", "Verify the Chrome publisher ID"),
        ]:
            with self.subTest(reason=reason):
                result = publisher.chrome_permission_guidance({"details": [
                    {"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": reason}
                ]})
                self.assertIn(guidance, result)
                self.assertNotIn(reason, result)

    def test_edge_uses_separate_upload_and_submission_operation_ids(self):
        notes = b"Notes for testers.\n\nSecond paragraph.\n"
        with patch.object(publisher, "request", side_effect=[
            ({}, "https://elsewhere.example/upload-id"),
            ({"status": "InProgress"}, None),
            ({"status": "Succeeded"}, None),
            ({}, "submit-id"),
            ({"status": "Succeeded"}, None),
        ]) as request:
            self.assertIn("accepted", publisher.publish_edge(self.archive, self.version, notes))
        calls = request.call_args_list
        self.assertTrue(all(call.args[0] == publisher.EDGE_HOST for call in calls))
        self.assertEqual(calls[0].kwargs["archive"], self.archive)
        self.assertTrue(calls[2].args[2].endswith("/draft/package/operations/upload-id"))
        self.assertEqual(calls[3].kwargs["body"], notes)
        self.assertTrue(calls[4].args[2].endswith("/submissions/operations/submit-id"))

    def test_edge_does_not_submit_after_a_failed_upload(self):
        with patch.object(publisher, "request", side_effect=[
            ({}, "upload-id"),
            ({"status": "Failed", "errorCode": "InvalidPackage"}, None),
        ]) as request:
            with self.assertRaisesRegex(publisher.PublishError, "InvalidPackage"):
                publisher.publish_edge(self.archive, self.version, b"Notes for testers.")
        self.assertEqual(request.call_count, 2)

    def test_edge_auth_check_only_compares_two_reads(self):
        responses = [publisher.HTTPStatusError(status, "fixture") for status in (401, 404)]
        with patch.object(publisher, "request", side_effect=responses) as request:
            self.assertIn("Product access remains unverified", publisher.check_edge_auth())
        control, authenticated = [call.args for call in request.call_args_list]
        self.assertTrue(control[2].startswith(
            "/v1/products/d34f98f5-f9b7-42b1-bebb-98707202b21b/submissions/draft/package/operations/"))
        self.assertEqual(control[:3], authenticated[:3])
        self.assertEqual(control[:2], (publisher.EDGE_HOST, "GET"))
        self.assertEqual(control[3]["X-ClientID"], authenticated[3]["X-ClientID"])
        self.assertRegex(control[3]["Authorization"], r"^ApiKey [a-f0-9-]{36}$")
        self.assertEqual(authenticated[3], {"Authorization": "ApiKey synthetic-key", "X-ClientID": "client-id"})

    def test_edge_auth_check_refuses_denied_and_ambiguous_responses(self):
        for statuses, message in [
            ((401, 401), "denied.*401"),
            ((401, 403), "denied.*403"),
            ((404, 404), "inconclusive.*404 with a synthetic key.*404 with the configured key"),
        ]:
            with self.subTest(statuses=statuses), patch.object(
                publisher, "request", side_effect=[publisher.HTTPStatusError(code, "fixture") for code in statuses]
            ):
                with self.assertRaisesRegex(publisher.PublishError, message):
                    publisher.check_edge_auth()


if __name__ == "__main__":
    unittest.main()
