#!/bin/bash
set -euo pipefail

# Tauri signs sidecars itself. Sign these resources before it seals the app.
# Use a regular file so a failed search cannot be mistaken for an empty loop
# by the version of Bash that ships with macOS.
list=$(mktemp)
trap 'rm -f "$list"' EXIT
for runtime in speaker-runtime uhm-runtime chrome-headless-shell; do
  find "$1/$runtime" -type f \( -name '*.dylib' -o -name '*.node' \) -print0 > "$list"
  [[ -s "$list" ]] || { echo "::error::No native libraries found in $runtime"; exit 1; }
  while IFS= read -r -d '' binary; do
    codesign --force --timestamp --options runtime --sign "$APPLE_SIGNING_IDENTITY" "$binary" </dev/null
    codesign --verify --strict -R="anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$APPLE_TEAM_ID\"" "$binary"
    codesign -dvv "$binary" 2>&1 | grep '^Timestamp=' >/dev/null || {
      echo "::error::Missing secure timestamp on $binary"
      exit 1
    }
    echo "Verified $binary"
  done < "$list"
done
