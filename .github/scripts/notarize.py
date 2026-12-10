#!/usr/bin/python3 -I
"""Let the Mac release resume Apple's review without uploading the package again."""

import json
import os
import re
import subprocess
import sys
import time
from uuid import UUID

XCRUN = "/usr/bin/xcrun"
NETWORK_ERROR = re.compile(r"NSURLErrorDomain Code=-(?:1001|1003|1004|1005|1006|1009)\b|(?:HTTP|statusCode:) +(502|503|504)\b")


def notarize(args):
    # Only intercept the JSON submit-and-wait command used for the app and DMG.
    if args[:2] != ["notarytool", "submit"] or args[3:6] != ["--output-format", "json", "--wait"]:
        os.execv(XCRUN, [XCRUN, *args])

    # Never retry the upload. Keep the submission ID even if a subsequent status request fails.
    auth = args[6:]
    submitted = subprocess.run([XCRUN, *args[:5], *auth], capture_output=True, text=True)
    if submitted.returncode:
        sys.exit(f"Apple submission failed (exit {submitted.returncode}).")
    submission = str(UUID(json.loads(submitted.stdout)["id"]))
    wait = [XCRUN, "notarytool", "wait", submission, "--output-format", "json", *auth]
    for attempt in range(8):
        result = subprocess.run(wait, capture_output=True, text=True)
        if not result.returncode:
            break
        if attempt == 7 or not NETWORK_ERROR.search(result.stderr):
            sys.exit(f"Apple review {submission} could not be read (exit {result.returncode}).")
        print(f"Connection interrupted. Resuming Apple review {submission}.", file=sys.stderr)
        time.sleep(min(15 * 2**attempt, 120))

    review = json.loads(result.stdout)
    if str(UUID(review["id"])) != submission:
        sys.exit("Apple returned a different submission ID.")
    if review["status"] != "Accepted":
        subprocess.run([XCRUN, "notarytool", "log", submission, *auth], stdout=sys.stderr)
        sys.exit(f"Apple did not accept submission {submission}.")
    # Tauri consumes this JSON and staples the app before packaging the disk image.
    print(json.dumps({"id": submission, "status": review["status"], "message": review.get("message", review["status"])}))


if __name__ == "__main__":
    notarize(sys.argv[1:])
