import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'publish-firefox-store.py'
SPEC = importlib.util.spec_from_file_location('publish_firefox_store', SCRIPT)
publisher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publisher)


class FirefoxPublishingTest(unittest.TestCase):
    version = '2.0.100'
    upload_id = '0123456789abcdef0123456789abcdef'
    reviewer_notes = (
        'Namida OCR 2.0.100. See the build instructions in the attached source archive. '
        'Unsigned Firefox ZIP SHA-256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'
    )

    def setUp(self):
        self.archive = Mock(spec=Path)
        self.archive.open.return_value = io.BytesIO(b'test')
        self.archive.resolve.return_value = Path('tested firefox.zip')
        self.source = Path('source.zip')
        self.amo = Mock()
        self.upload = {
            'uuid': self.upload_id, 'channel': 'listed', 'version': self.version,
            'processed': True, 'valid': True, 'submitted': False,
        }
        self.entry = {
            'id': 741, 'version': self.version, 'channel': 'listed', 'file': {'status': 'unreviewed'},
            'approval_notes': self.reviewer_notes, 'source': 'attached', 'release_notes': None,
        }
        summary = patch.dict('os.environ', {'GITHUB_STEP_SUMMARY': ''})
        summary.start()
        self.addCleanup(summary.stop)

    def test_uploads_tested_zip_and_waits_for_validation_before_creating_version(self):
        notes = 'Update notes.\n\n  Second paragraph.\n'
        self.amo.request.side_effect = [None, {**self.upload, 'processed': False}, self.upload, self.entry, {}]
        with patch.object(publisher.time, 'sleep'), patch('builtins.print') as output:
            publisher.publish(self.amo, self.archive, self.source, self.version, notes)

        calls = self.amo.request.call_args_list
        self.assertEqual([call.args[0] for call in calls], ['GET', 'POST', 'GET', 'POST', 'PATCH'])
        self.assertIn('upload=@"tested firefox.zip"', calls[1].args)
        self.assertIn('channel=listed', calls[1].args)
        self.assertEqual(calls[2].args[1], f'{publisher.UPLOADS}{self.upload_id}/')
        self.assertIn(publisher.file_form('source', self.source), calls[3].args)
        self.assertIn(f'upload={self.upload_id}', calls[3].args)
        self.assertIn(f'approval_notes={self.reviewer_notes}', calls[3].args)
        self.assertEqual(json.loads(calls[4].args[-1]), {'release_notes': {'en-US': notes}})
        self.assertIn('awaiting AMO review', output.call_args.args[0])

    def test_rejects_missing_or_oversize_release_notes_before_contacting_amo(self):
        for notes, message in [
            (' \n ', 'Provide release notes'),
            ('x' * (publisher.MAX_NOTES_LENGTH + 1), '3000 characters or fewer'),
        ]:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                publisher.publish(self.amo, self.archive, self.source, self.version, notes)
        self.amo.request.assert_not_called()

    def test_retries_only_missing_release_notes_for_the_same_tested_zip(self):
        self.amo.request.side_effect = [self.entry, {}]
        with patch('builtins.print') as output:
            publisher.publish(self.amo, self.archive, self.source, self.version, 'Update notes.')

        calls = self.amo.request.call_args_list
        self.assertEqual([call.args[0] for call in calls], ['GET', 'PATCH'])
        self.assertTrue(calls[1].args[1].endswith('/versions/741/'))
        self.assertIn('already submitted', output.call_args.args[0])

    def test_preserves_existing_release_notes_for_the_same_tested_zip(self):
        self.amo.request.return_value = {**self.entry, 'release_notes': {'en-US': 'Existing notes.'}}
        with patch('builtins.print'):
            publisher.publish(self.amo, self.archive, self.source, self.version, 'Different notes.')
        self.amo.request.assert_called_once_with('GET', f'{publisher.VERSIONS}{self.version}/', allow_missing=True)

    def test_refuses_an_existing_version_from_a_different_zip(self):
        self.archive.open.return_value = io.BytesIO(b'other archive')
        self.amo.request.return_value = self.entry
        with self.assertRaisesRegex(RuntimeError, 'Could not confirm the tested ZIP'):
            publisher.publish(self.amo, self.archive, self.source, self.version, 'Update notes.')
        self.amo.request.assert_called_once()

    def test_does_not_create_version_if_validation_rejects_the_upload(self):
        self.amo.request.side_effect = [None, {**self.upload, 'valid': False}]
        with self.assertRaisesRegex(RuntimeError, 'AMO rejected upload validation'):
            publisher.publish(self.amo, self.archive, self.source, self.version, 'Update notes.')
        self.assertEqual([call.args[0] for call in self.amo.request.call_args_list], ['GET', 'POST'])

    def test_auth_check_reads_protected_author_details_without_logging_them(self):
        profile = Mock(returncode=0, stdout=b'{"id":42,"email":"account@example.test"}\n200')
        authors = Mock(returncode=0, stdout=b'[{"email":"author@example.test"}]\n200')
        with (
            patch('sys.argv', ['publish-firefox-store.py', '--check-auth']),
            patch.dict('os.environ', {'AMO_JWT_ISSUER': 'fixture-issuer', 'AMO_JWT_SECRET': 'fixture-secret'}),
            patch.object(publisher.subprocess, 'run', side_effect=[profile, authors]) as transport,
            patch('builtins.print') as output,
        ):
            publisher.main()
        paths = [publisher.PROFILE, publisher.ADDON + '/authors/']
        self.assertEqual(transport.call_count, len(paths))
        for call, path in zip(transport.call_args_list, paths):
            command = call.args[0]
            self.assertEqual(command[command.index('--request') + 1], 'GET')
            self.assertEqual(command[-1], publisher.AMO_API + path)
            self.assertTrue(call.kwargs['input'].startswith(b'Authorization: JWT '))
        self.assertIn('authenticated', output.call_args.args[0])
        self.assertNotIn('account@example.test', output.call_args.args[0])
        self.assertNotIn('author@example.test', output.call_args.args[0])

    def test_auth_check_reports_http_status_without_response_details(self):
        response = Mock(returncode=0, stdout=b'{"detail":"fixture contact information"}\n403')
        with patch.object(publisher.subprocess, 'run', return_value=response):
            with self.assertRaisesRegex(RuntimeError, 'returned HTTP 403$'):
                publisher.check_auth(publisher.Amo('fixture-issuer', 'fixture-secret'))

    def test_auth_check_reports_safe_hints_for_known_mozilla_errors(self):
        for detail, hint in [
            ('Unknown JWT iss (issuer).', 'Check AMO_JWT_ISSUER'),
            ('Error decoding signature.', 'Check that AMO_JWT_SECRET matches the issuer'),
            ('User has not read developer agreement.', 'Accept the current AMO Developer Agreement'),
            ('Signature has expired.', 'authentication token expired'),
        ]:
            with self.subTest(detail=detail):
                response = Mock(returncode=0, stdout=json.dumps({'detail': detail}).encode() + b'\n401')
                with patch.object(publisher.subprocess, 'run', return_value=response) as transport:
                    with self.assertRaisesRegex(RuntimeError, hint):
                        publisher.check_auth(publisher.Amo('fixture-issuer', 'fixture-secret'))
                transport.assert_called_once()

    def test_auth_check_distinguishes_valid_credentials_from_failed_listing_access(self):
        profile = Mock(returncode=0, stdout=b'{"id":42}\n200')
        authors = Mock(returncode=0, stdout=b'{"detail":"fixture contact information"}\n403')
        with patch.object(publisher.subprocess, 'run', side_effect=[profile, authors]):
            with self.assertRaisesRegex(RuntimeError, 'authenticated the account.*listing check failed.*HTTP 403$'):
                publisher.check_auth(publisher.Amo('fixture-issuer', 'fixture-secret'))


if __name__ == '__main__':
    unittest.main()
