#!/bin/bash
set -euo pipefail

# Import into a runner-only keychain so the native add-ons can be signed before
# Tauri copies them into Resources and seals the application.
for var in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
  [[ -n "${!var:-}" ]] || { echo "::error::Set $var in the release environment to publish macOS installers."; exit 1; }
done
[[ "$APPLE_SIGNING_IDENTITY" == "Developer ID Application: "* ]] || { echo "::error::A Developer ID Application identity is required."; exit 1; }
# A different team or bundle ID would make macOS ask again for previously granted permissions.
[[ "$APPLE_TEAM_ID" == "7QD2M4T98P" ]] || { echo "::error::Unexpected Apple team for Scarlet."; exit 1; }
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::Missing or invalid release revision."; exit 1; }
plutil -insert ScarletSourceRevision -string "$GITHUB_SHA" apps/desktop/src-tauri/Info.plist
plutil -insert ScarletStableRelease -bool true apps/desktop/src-tauri/Info.plist

work=$(mktemp -d)
keychain="$work/release.keychain-db"
keypass=$(openssl rand -hex 32)
previous=()
while IFS= read -r line; do previous+=("$line"); done < <(security list-keychains -d user | sed -E 's/^[[:space:]]*"//;s/"$//')
cleanup() {
  security list-keychains -d user -s "${previous[@]}" || true
  security delete-keychain "$keychain" || true
  rm -rf "$work"
}
trap cleanup EXIT
security create-keychain -p "$keypass" "$keychain"
security set-keychain-settings -lut 21600 "$keychain"
security unlock-keychain -p "$keypass" "$keychain"
printf '%s' "$APPLE_CERTIFICATE" | /usr/bin/base64 -D > "$work/certificate.p12"
security import "$work/certificate.p12" -k "$keychain" -P "$APPLE_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
security set-key-partition-list -S apple-tool:,apple: -s -k "$keypass" "$keychain"
security list-keychains -d user -s "$keychain" "${previous[@]}"
unset APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD

bash .github/scripts/sign-macos-libraries.sh apps/desktop/src-tauri/binaries

# The headless browser renders motion graphics. It runs its own renderer processes, which compile JavaScript.
# With a same-named parent and a resources/ directory, codesign treats this executable as
# a legacy bundle and rejects its data files. Sign it alone, then package it in scarlet-browser/.
source_chrome=apps/desktop/src-tauri/binaries/chrome-headless-shell/chrome-headless-shell
chrome="$work/chrome-headless-shell"
cp -p "$source_chrome" "$chrome"
codesign --force --timestamp --options runtime --entitlements apps/desktop/src-tauri/ChromeEntitlements.plist \
  --sign "$APPLE_SIGNING_IDENTITY" "$chrome"
codesign --verify --strict --verbose=2 "$chrome"
cp -p "$chrome" "$source_chrome"

# The installer build already ran the bundle hook (FFmpeg and headless browser checks, licence notices) with no
# secrets. Skip it here, so no build tool or dependency script runs while the signing identity and Apple ID can be read.
# Tauri calls xcrun to submit the app. Limit the retry helper to this command and the DMG below.
mkdir "$work/tools"
install -m 700 .github/scripts/notarize.py "$work/tools/xcrun"
PATH="$work/tools:$PATH" pnpm --filter @scarlet/desktop exec tauri bundle --target "$1" --bundles app,dmg --config '{"build":{"beforeBundleCommand":""}}'
app="$BUNDLE/macos/Scarlet.app"
[[ $(plutil -extract ScarletSourceRevision raw -o - "$app/Contents/Info.plist") == "$GITHUB_SHA" &&
   $(plutil -extract ScarletStableRelease raw -expect bool -o - "$app/Contents/Info.plist") == true ]] || {
  echo "::error::The signed app does not identify this stable release."; exit 1;
}
codesign --verify --deep --strict --verbose=2 "$app"
codesign --verify --strict -R="anchor apple generic and certificate leaf[subject.OU] = \"$APPLE_TEAM_ID\"" "$app/Contents/Resources/scarlet-browser/chrome-headless-shell"
developer_id="anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$APPLE_TEAM_ID\""
codesign --verify -R='identifier "com.forwardfuture.scarlet" and '"$developer_id" "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose=2 "$app"

images=("$BUNDLE"/dmg/*.dmg)
[[ ${#images[@]} -eq 1 && -f "${images[0]}" ]]
dmg="${images[0]}"
codesign --verify --strict -R="$developer_id" "$dmg"
"$work/tools/xcrun" notarytool submit "$dmg" --output-format json --wait --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID"
xcrun stapler staple "$dmg"
xcrun stapler validate "$dmg"
