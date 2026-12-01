"""Check access to AMO or promote a verified Firefox ZIP to Namida's listing."""

import argparse
import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import quote
import uuid
import zipfile


AMO_API = 'https://addons.mozilla.org/api/v5'
ADDON_ID = 'namidaOCR@leadwardkoex.com'
ADDON = f'/addons/addon/{quote(ADDON_ID, safe="")}'
VERSIONS = f'{ADDON}/versions/'
UPLOADS = '/addons/upload/'
PROFILE = '/accounts/profile/'
MAX_ARCHIVE_SIZE = 200_000_000
MAX_NOTES_LENGTH = 3_000
VERSION_PATTERN = r'[0-9]+(?:\.[0-9]+){1,3}'
AUTH_ERROR_HINTS = {
    'Unknown JWT iss (issuer).': 'AMO does not recognize the issuer. Check AMO_JWT_ISSUER in Production.',
    'Invalid API Key.': 'AMO does not recognize the issuer. Check AMO_JWT_ISSUER in Production.',
    'Error decoding signature.': 'AMO could not verify the signature. Check that AMO_JWT_SECRET matches the issuer.',
    'User has not read developer agreement.': 'Accept the current AMO Developer Agreement using the API account.',
    'JWT iat (issued at time) is invalid. Make sure your system clock is synchronized with something like TLSdate.':
        'AMO rejected the token issue time. Check the runner clock.',
    'Signature has expired.': 'AMO reported that the authentication token expired.',
    'JWT exp (expiration) is too long.': 'AMO rejected the authentication token lifetime.',
    'User account is disabled.': 'AMO reports that the API account is disabled.',
}


def base64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b'=')


def create_token(issuer, secret):
    issued_at = int(time.time())
    payload = {'iss': issuer, 'jti': uuid.uuid4().hex, 'iat': issued_at, 'exp': issued_at + 300}
    unsigned = b'.'.join([base64url(b'{"alg":"HS256","typ":"JWT"}'), base64url(json.dumps(payload).encode())])
    signature = base64url(hmac.digest(secret.encode(), unsigned, 'sha256'))
    return b'.'.join([unsigned, signature]).decode('ascii')


def file_form(field, path):
    escaped = str(path.resolve()).replace('\\', '\\\\').replace('"', '\\"')
    return f'{field}=@"{escaped}"'


def auth_error_hint(raw_body):
    try:
        response = json.loads(raw_body)
    except ValueError:
        return ''
    detail = response.get('detail') if isinstance(response, dict) else None
    return AUTH_ERROR_HINTS.get(detail, '') if isinstance(detail, str) else ''


class Amo:
    def __init__(self, issuer, secret):
        self.issuer = issuer
        self.secret = secret

    def request(self, method, path, *options, allow_missing=False, response_type=dict, include_error_details=True):
        token = create_token(self.issuer, self.secret)
        # Read the authorization header through stdin so the JWT stays out of argv.
        command = [
            'curl', '--disable', '--silent', '--connect-timeout', '20', '--max-time', '240',
            '--header', '@-', '--write-out', '\n%{http_code}', '--request', method,
            *options, AMO_API + path,
        ]
        result = subprocess.run(command, input=f'Authorization: JWT {token}\n'.encode(), capture_output=True)
        if result.returncode:
            raise RuntimeError(f'AMO {method} {path} failed with curl exit code {result.returncode}')

        raw_body, _, raw_status = result.stdout.rpartition(b'\n')
        status = int(raw_status)
        if status == 404 and allow_missing:
            return None
        if not 200 <= status < 300:
            if not include_error_details:
                hint = auth_error_hint(raw_body) if status in {401, 403} else ''
                message = f'AMO {method} {path} returned HTTP {status}'
                raise RuntimeError(f'{message}. {hint}' if hint else message)
            detail = raw_body.decode('utf-8', errors='replace')
            for credential in (token, self.issuer, self.secret):
                detail = detail.replace(credential, '[redacted]')
            raise RuntimeError(f'AMO {method} {path} returned HTTP {status}: {" ".join(detail.split())[:1000]}')
        response = json.loads(raw_body)
        if not isinstance(response, response_type):
            raise RuntimeError(f'AMO {method} {path} returned an unexpected response')
        return response


def wait_for_validation(amo, upload, version):
    upload_id = upload.get('uuid')
    if not isinstance(upload_id, str) or not re.fullmatch(r'[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', upload_id):
        raise RuntimeError('AMO upload returned no valid upload ID')
    deadline = time.monotonic() + 240
    while upload.get('processed') is not True:
        if time.monotonic() >= deadline:
            raise RuntimeError(f'AMO validation timed out for upload {upload_id}')
        time.sleep(5)
        upload = amo.request('GET', UPLOADS + upload_id + '/')
    if upload.get('valid') is not True:
        raise RuntimeError(f'AMO rejected upload validation. See https://addons.mozilla.org/developers/upload/{upload_id}')
    if upload.get('version') != version or upload.get('channel') != 'listed' or upload.get('submitted') is not False:
        raise RuntimeError('AMO upload does not match the selected version and listed channel')
    return upload_id


def append_summary(message):
    if summary_path := os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(summary_path, 'a', encoding='utf-8') as summary_file:
            summary_file.write(f'- {message}\n')


def check_auth(amo):
    language = ('--header', 'Accept-Language: en-US')
    profile = amo.request('GET', PROFILE, *language, include_error_details=False)
    account_id = profile.get('id')
    if type(account_id) is not int or account_id <= 0:
        raise RuntimeError('AMO did not confirm an authenticated account')
    try:
        authors = amo.request('GET', f'{ADDON}/authors/', *language, response_type=list, include_error_details=False)
    except RuntimeError as error:
        raise RuntimeError(f'AMO authenticated the account. Namida listing check failed: {error}') from error
    if not authors:
        raise RuntimeError("AMO authenticated the account. It did not confirm access to Namida's author details")
    message = 'Firefox authenticated and read the protected Namida OCR listing details.'
    print(message, flush=True)
    append_summary(message)


def report_version(entry, version, action):
    version_id = entry.get('id')
    if type(version_id) is not int or version_id <= 0 or entry.get('version') != version or entry.get('channel') != 'listed':
        raise RuntimeError('AMO did not confirm the requested listed Firefox version')
    status = 'disabled' if entry.get('is_disabled') is True else (entry.get('file') or {}).get('status')
    summary = {
        'public': 'public on AMO',
        'unreviewed': 'awaiting AMO review',
        'disabled': 'disabled on AMO',
    }.get(status, 'check the AMO review status')
    edit_url = f'https://addons.mozilla.org/developers/addon/namida-ocr/versions/{version_id}'
    message = f'Firefox {version} {action}, {summary}. {edit_url}'
    print(message, flush=True)
    append_summary(message)
    if status == 'disabled':
        raise RuntimeError(f'Check the disabled Firefox version in the AMO developer dashboard. {edit_url}')
    return version_id


def publish(amo, archive, source, version, release_notes):
    if not release_notes.strip():
        raise ValueError('Provide release notes for Firefox publishing.')
    if len(release_notes) > MAX_NOTES_LENGTH:
        raise ValueError(f'Firefox release notes must be {MAX_NOTES_LENGTH} characters or fewer.')
    with archive.open('rb') as archive_file:
        archive_digest = hashlib.file_digest(archive_file, 'sha256').hexdigest()
    reviewer_notes = (f'Namida OCR {version}. See the build instructions in the attached source archive. '
                      f'Unsigned Firefox ZIP SHA-256: {archive_digest}')
    existing = amo.request('GET', f'{VERSIONS}{version}/', allow_missing=True)
    if existing is None:
        upload = amo.request('POST', UPLOADS, '--form', file_form('upload', archive), '--form-string', 'channel=listed')
        upload_id = wait_for_validation(amo, upload, version)
        # With no compatibility override, AMO keeps the desktop manifest defaults.
        # It accepts the scalar reviewer notes with the source file at creation.
        entry = amo.request('POST', VERSIONS, '--form', file_form('source', source),
                            '--form-string', f'upload={upload_id}', '--form-string', f'approval_notes={reviewer_notes}')
        action = 'submitted'
    else:
        entry = existing
        action = 'already submitted'

    # A GitHub rebuild may reuse the version number with a different ZIP.
    if entry.get('approval_notes') != reviewer_notes or not entry.get('source'):
        raise RuntimeError(f'Could not confirm the tested ZIP and attached source for Firefox {version} on AMO')
    version_id = report_version(entry, version, action)
    if not (entry.get('release_notes') or {}).get('en-US'):
        # Localized release notes require JSON and cannot be sent with the source file.
        amo.request('PATCH', f'{VERSIONS}{version_id}/', '--header', 'Content-Type: application/json',
                    '--data-binary', json.dumps({'release_notes': {'en-US': release_notes}}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check-auth', action='store_true', help='Check access using a read-only request.')
    parser.add_argument('--archive', type=Path)
    parser.add_argument('--source', type=Path)
    parser.add_argument('--version')
    parser.add_argument('--notes', type=Path)
    args = parser.parse_args()
    publish_args = (args.archive, args.source, args.version, args.notes)
    if args.check_auth:
        if any(publish_args):
            parser.error('--check-auth cannot be combined with publishing arguments.')
    elif not all(publish_args):
        parser.error('--archive, --source, --version and --notes are required for publishing.')

    try:
        issuer = os.environ.get('AMO_JWT_ISSUER')
        secret = os.environ.get('AMO_JWT_SECRET')
        if not issuer or not secret:
            raise ValueError('Set both AMO_JWT_ISSUER and AMO_JWT_SECRET')
        amo = Amo(issuer, secret)
        if args.check_auth:
            check_auth(amo)
            return
        if not re.fullmatch(VERSION_PATTERN, args.version):
            raise ValueError('Expected a dotted numeric Firefox version')
        for archive in (args.archive, args.source):
            if not archive.is_file() or not 0 < archive.stat().st_size <= MAX_ARCHIVE_SIZE:
                raise ValueError(f'AMO requires a nonempty archive no larger than 200 MB: {archive.name}')
        with zipfile.ZipFile(args.archive) as package:
            manifest = json.loads(package.read('manifest.json'))
        if manifest['browser_specific_settings']['gecko']['id'] != ADDON_ID or manifest['version'] != args.version:
            raise ValueError('Firefox ZIP does not match the Namida AMO listing and selected version')

        notes = args.notes.read_bytes().decode('utf-8')
        publish(amo, args.archive, args.source, args.version, notes)
    except (KeyError, OSError, RuntimeError, ValueError, zipfile.BadZipFile) as error:
        action = 'authentication check' if args.check_auth else 'publishing'
        append_summary(f'Firefox {action} failed. See the step log for details.')
        sys.exit(f'Firefox store {action} failed: {error}')


if __name__ == '__main__':
    main()
