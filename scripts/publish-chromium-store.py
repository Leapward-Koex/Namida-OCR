"""Submit an already verified Chromium ZIP to an existing browser store listing."""

import argparse
import http.client
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import quote, urlsplit
from uuid import UUID, uuid4


CHROME_HOST = "chromewebstore.googleapis.com"
CHROME_ITEM_ID = "fdcjeigdfljhiinbagbmlhekkbgcdnfc"
EDGE_HOST = "api.addons.microsoftedge.microsoft.com"
POLL_SECONDS = 5
POLL_TIMEOUT = 300


class PublishError(Exception):
    pass


class HTTPStatusError(PublishError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def credential(name):
    value = os.environ.get(name, "")
    if not re.fullmatch(r"[!-~]+", value):
        raise PublishError(f"{name} is missing or contains invalid characters.")
    return value


def report(message):
    print(message, flush=True)
    if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(summary).open("a", encoding="utf-8") as file:
            file.write(f"- {message}\n")


def safe_code(value):
    if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", value):
        return value
    return "unrecognized response"


def chrome_permission_guidance(error):
    details = error.get("details")
    reasons = {
        detail.get("reason") for detail in details
        if isinstance(detail, dict) and detail.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo"
        and isinstance(detail.get("reason"), str)
    } if isinstance(details, list) else set()
    if "SERVICE_DISABLED" in reasons:
        return " Enable the Chrome Web Store API in the service account's Google Cloud project."
    if "ACCESS_TOKEN_SCOPE_INSUFFICIENT" in reasons:
        return " The Google access token needs the Chrome Web Store OAuth scope."
    return " Verify the Chrome publisher ID and the service account linked to that publisher."


def request(host, method, path, headers, *, operation, body=None, archive=None, expected=200):
    headers = {"Accept": "application/json", **headers}
    connection = http.client.HTTPSConnection(host, timeout=300 if archive else 30)
    try:
        if archive:
            with archive.open("rb") as package:
                headers["Content-Type"] = "application/zip"
                headers["Content-Length"] = str(os.fstat(package.fileno()).st_size)
                connection.request(method, path, body=package, headers=headers)
        else:
            connection.request(method, path, body=body, headers=headers)
        with connection.getresponse() as response:
            status = response.status
            location = response.getheader("Location")
            try:
                # API responses are metadata, even for large uploads.
                result = json.loads(response.read(1024 * 1024))
            except (ValueError, UnicodeError):
                result = {}
    except (OSError, http.client.HTTPException) as exc:
        guidance = " Check the store dashboard before retrying." if method == "POST" else ""
        raise PublishError(f"{operation} did not confirm its result.{guidance}") from exc
    finally:
        connection.close()
    if not isinstance(result, dict):
        result = {}
    if status != expected:
        error = result.get("error")
        code = error.get("status") if isinstance(error, dict) else result.get("errorCode")
        guidance = " Check the store dashboard before retrying." if method == "POST" else ""
        if host == CHROME_HOST and status == 403:
            guidance = chrome_permission_guidance(error if isinstance(error, dict) else {})
        raise HTTPStatusError(status, f"{operation} returned HTTP {status} ({safe_code(code)}).{guidance}")
    return result, location


def wait_for_status(fetch, pending, description):
    deadline = time.monotonic() + POLL_TIMEOUT
    while time.monotonic() < deadline:
        state = fetch()
        if state != pending:
            return state
        time.sleep(POLL_SECONDS)
    raise PublishError(f"Timed out waiting for {description}. Check the store dashboard before retrying.")


def version_parts(version):
    if not isinstance(version, str) or not re.fullmatch(r"\d{1,5}(?:\.\d{1,5}){0,3}", version):
        raise PublishError("Unexpected version in Chromium store data.")
    return tuple(int(part) for part in (version.split(".") + ["0"] * 4)[:4])


def chrome_revision(revision, version):
    if not isinstance(revision, dict):
        raise PublishError("Chrome returned invalid revision data.")
    state = revision.get("state")
    requested = version_parts(version)
    channels = revision.get("distributionChannels", [])
    if not isinstance(channels, list) or any(not isinstance(channel, dict) for channel in channels):
        raise PublishError("Chrome returned invalid channel data.")
    versions = [version_parts(channel.get("crxVersion")) for channel in channels]
    if any(existing > requested for existing in versions):
        raise PublishError("Chrome already has a newer revision. Select a newer tested build.")
    return state, requested in versions


def chrome_target():
    publisher = quote(credential("CHROME_PUBLISHER_ID"), safe="")
    headers = {"Authorization": f"Bearer {credential('CHROME_ACCESS_TOKEN')}"}
    item_path = f"/v2/publishers/{publisher}/items/{CHROME_ITEM_ID}"
    return item_path, headers


def fetch_chrome_status(item_path, headers):
    status, _ = request(CHROME_HOST, "GET", f"{item_path}:fetchStatus", headers,
                        operation="Chrome status lookup")
    if status.get("itemId") != CHROME_ITEM_ID:
        raise PublishError("Chrome status lookup did not identify Namida's listing.")
    return status


def check_chrome_auth():
    fetch_chrome_status(*chrome_target())
    return "Chrome authenticated and read the Namida OCR listing."


def publish_chrome(archive, version):
    item_path, headers = chrome_target()
    status = fetch_chrome_status(item_path, headers)
    if status.get("takenDown"):
        raise PublishError("The Chrome listing is taken down. Check the Developer Dashboard.")
    published, same_published = chrome_revision(status.get("publishedItemRevisionStatus", {}), version)
    submitted, same_submitted = chrome_revision(status.get("submittedItemRevisionStatus", {}), version)
    if same_published and published == "PUBLISHED":
        return f"Chrome {version} is already live."
    if same_submitted and submitted == "PENDING_REVIEW":
        return f"Chrome {version} is already pending review."
    if submitted in {"PENDING_REVIEW", "STAGED"} or same_published or same_submitted:
        raise PublishError("Chrome already has a published or submitted revision that conflicts with this release. "
                           "Check the Developer Dashboard.")
    if status.get("lastAsyncUploadState") == "IN_PROGRESS":
        raise PublishError("Chrome is already processing an upload. Check the Developer Dashboard before retrying.")

    upload, _ = request(CHROME_HOST, "POST", f"/upload{item_path}:upload", headers,
                        operation="Chrome package upload", archive=archive)
    if upload.get("itemId") != CHROME_ITEM_ID:
        raise PublishError("Chrome upload response did not identify Namida's listing.")
    state = upload.get("uploadState")
    if state == "IN_PROGRESS":
        state = wait_for_status(lambda: fetch_chrome_status(item_path, headers).get("lastAsyncUploadState"),
                                "IN_PROGRESS", "Chrome package validation")
    elif state == "SUCCEEDED" and upload.get("crxVersion") != version:
        raise PublishError("Chrome reported an unexpected version after uploading. Check the Developer Dashboard.")
    if state != "SUCCEEDED":
        raise PublishError(f"Chrome package upload did not succeed ({safe_code(state)}).")

    result, _ = request(CHROME_HOST, "POST", f"{item_path}:publish",
                        {**headers, "Content-Type": "application/json"},
                        operation="Chrome submission", body=b'{"publishType":"DEFAULT_PUBLISH"}')
    state = result.get("state")
    if result.get("itemId") != CHROME_ITEM_ID or state not in {"PENDING_REVIEW", "PUBLISHED"}:
        raise PublishError(f"Chrome returned an unexpected submission result ({safe_code(state)}). "
                           "Check the Developer Dashboard.")
    if state == "PUBLISHED":
        return f"Chrome {version} is live."
    return f"Chrome accepted {version} for review and will publish it on approval."


def edge_operation(path, headers, operation, *, archive=None, notes=None):
    _, location = request(EDGE_HOST, "POST", path, headers, operation=operation, expected=202,
                          archive=archive, body=notes)
    # Send credentials only to the fixed API host, even if Location is a URL.
    operation_id = urlsplit(location or "").path.rstrip("/").rsplit("/", 1)[-1]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", operation_id):
        raise PublishError(f"{operation} was accepted without a valid operation ID. Check Partner Center.")
    print(f"{operation} operation ID: {operation_id}", flush=True)

    def fetch_status():
        result, _ = request(EDGE_HOST, "GET", f"{path}/operations/{operation_id}", headers, operation=operation)
        if result.get("status") == "Failed":
            raise PublishError(f"{operation} failed ({safe_code(result.get('errorCode'))}). "
                               "Check the draft and certification status in Partner Center before retrying.")
        return result.get("status")

    if wait_for_status(fetch_status, "InProgress", operation) != "Succeeded":
        raise PublishError(f"{operation} returned an unexpected result. Check Partner Center.")


def edge_target():
    try:
        product = UUID(credential("EDGE_PRODUCT_ID"))
    except ValueError as exc:
        raise PublishError("EDGE_PRODUCT_ID must be the Partner Center product GUID.") from exc
    headers = {
        "Authorization": f"ApiKey {credential('EDGE_API_KEY')}",
        "X-ClientID": credential("EDGE_CLIENT_ID"),
    }
    return f"/v1/products/{product}/submissions", headers


def edge_auth_status(path, headers):
    try:
        request(EDGE_HOST, "GET", path, headers, operation="Edge authentication check")
    except HTTPStatusError as error:
        return error.status
    return 200


def check_edge_auth():
    submissions, headers = edge_target()
    # A fresh operation ID allows a read-only comparison without querying an actual submission.
    operation = f"{submissions}/draft/package/operations/{uuid4()}"
    # Keep the v1.1 authentication scheme and client ID in both requests.
    control_status = edge_auth_status(operation, {**headers, "Authorization": f"ApiKey {uuid4()}"})
    authenticated_status = edge_auth_status(operation, headers)
    if control_status in {401, 403} and authenticated_status == 404:
        return "Edge accepted the credentials at the authentication layer. Product access remains unverified."
    if authenticated_status in {401, 403}:
        raise PublishError(f"Edge denied the authenticated request (HTTP {authenticated_status}).")
    raise PublishError(f"Edge authentication check was inconclusive (HTTP {control_status} with a synthetic key, "
                       f"HTTP {authenticated_status} with the configured key).")


def publish_edge(archive, version, notes):
    submissions, headers = edge_target()
    edge_operation(f"{submissions}/draft/package", headers, "Edge package upload", archive=archive)
    edge_operation(submissions, {**headers, "Content-Type": "text/plain; charset=utf-8"},
                   "Edge submission", notes=notes)
    return f"Edge accepted {version} for certification and will publish it on approval."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("store", choices=("chrome", "edge"))
    parser.add_argument("--check-auth", action="store_true", help="Check access using a read-only request.")
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--version")
    parser.add_argument("--notes", type=Path, help="Release notes file for Edge publishing.")
    args = parser.parse_args()
    publish_args = (args.archive, args.version, args.notes)
    if args.check_auth:
        if any(publish_args):
            parser.error("--check-auth cannot be combined with publishing arguments.")
    elif not args.archive or not args.version:
        parser.error("--archive and --version are required for publishing.")
    elif args.store == "edge" and not args.notes:
        parser.error("--notes is required for Edge publishing.")

    try:
        if args.check_auth:
            outcome = check_chrome_auth() if args.store == "chrome" else check_edge_auth()
        else:
            version_parts(args.version)
            if not args.archive.is_file():
                raise PublishError("The verified ZIP is required.")
            if args.store == "chrome":
                outcome = publish_chrome(args.archive, args.version)
            else:
                if not args.notes.is_file():
                    raise PublishError("The release notes file is required for Edge publishing.")
                outcome = publish_edge(args.archive, args.version, args.notes.read_bytes())
    except PublishError as error:
        action = "authentication" if args.check_auth else "promotion"
        report(f"{args.store.capitalize()} could not confirm {action}. {error}")
        return 1
    report(outcome)
    return 0


if __name__ == "__main__":
    sys.exit(main())
