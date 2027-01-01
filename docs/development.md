# Developing Scarlet

Start with the [source build](../README.md#run-from-source). The Tauri app opens the editor, starts a local engine on loopback and runs the signed-in agent CLI. The engine stores project versions in SQLite. Each version describes a cut list of tracks, clips, captions and markers. When the agent changes that list, Scarlet compares versions and renders the affected ranges. [Editing principles](PLAN.md#principles)

## Repository layout

| Path | Responsibility |
| --- | --- |
| `apps/desktop` | Tauri window, engine startup, Rust agent host and installers |
| `apps/web` | Embedded React workspace for chat, playback, timeline review and export |
| `apps/server` | Project storage, ingest, transcription, render jobs and task history |
| `apps/agent` | Standalone TypeScript agent host for headless use |
| `packages/timeline` | Cut-list schema, editing operations, version diffs and OpenTimelineIO conversion |
| `packages/render` | FFmpeg media inspection, proxies, waveforms and cached renders |
| `packages/shared` | HTTP and WebSocket contracts and the typed `ScarletClient` |
| `packages/mcp` | Model Context Protocol tools and the prompt shared by the agent hosts |
| `skills` | Editable workflow guides seeded into the project library |

## Run and test

Run commands from the repository root. `pnpm desktop:dev` opens your local project library with live reload. `pnpm desktop:demo` opens an isolated sample interview in the native app. The renderer in `apps/web` runs inside that window.

| Command | What it checks |
| --- | --- |
| `pnpm build` | Compiles the workspace packages, engine and embedded renderer. The first build downloads and checks the pinned Go toolchain for task file access. Set `SCARLET_GO` to use an installed copy. |
| `pnpm typecheck` | Checks TypeScript across the workspace |
| `pnpm lint` | Runs the linter’s correctness rules over the TypeScript and JavaScript (`.oxlintrc.json` lists the rules still off and how to turn one on) |
| `pnpm test` | Runs workspace tests with Vitest |
| `pnpm desktop:test` | Runs the desktop app’s Rust tests |

The render tests need `ffmpeg` and `ffprobe` on `PATH`. A full run spreads the longest test files (`apps/web/src/pages/SimpleWorkspace.test.tsx`, `apps/web/src/pages/simple/Workspace.rail.test.tsx`, `apps/server/src/workspace.test.ts`, `apps/server/src/devices/linkedDevices.test.ts`, and `packages/render/src/{graphic,pictureClock,nativePlan,transitions,render}.test.ts`) over their `.part*.test` files so they don't hold one worker for minutes. Write tests in the long file as usual; naming it on the command line runs it whole. [How the parts work](../test/parts.ts) For a change to editing behavior, use the editing evaluations and keep real footage, transcripts and results outside the repository. For performance work, the editor benchmarks measure project opening, scrubbing, previews and export. [Editing evaluations](../evals/README.md) · [Editor benchmarks](editor-performance.md)

For headless integration work, `pnpm --filter @scarlet/server start` runs the API and render workers. See [Run Scarlet from the command line](headless.md) for Linux, macOS and Windows setup, authentication and script examples.

Run `scarlet-engine serve --headless --import-dir DIR` to start without a desktop app. The equivalent environment settings are `SCARLET_HEADLESS=1` and `SCARLET_IMPORT_DIR`. The engine listens only on 127.0.0.1, ignores `SCARLET_HOST`, and leaves linked computers and saved desktop folder watches inactive. Clients authenticate with the library’s owner-only `access-token` file. Desktop approvals remain unavailable. For unattended video export, start the headless engine with a separate `--export-dir DIR` or `SCARLET_EXPORT_DIR`, then run `scarlet-engine cli export --project ID --out movie.mp4`. Only new MP4 files in that directory are allowed. The MCP full-video approval rule stays in place.

Use absolute paths inside the chosen folder, including its subfolders. Each import makes a library copy. Parent references, symbolic links, Windows junctions and other reparse points, and files with multiple hard links are refused. Without a folder, imports by path are disabled. Uploads still work. On Linux and Windows the copy reads from the same open file handle that was checked. On macOS the file opens again by path, so keep the import folder and its parents unwritable by clients.

`docker compose up -d` starts the containerized engine. To connect an external agent (such as Antigravity, Cursor or Claude Desktop), configure `scarlet-engine mcp` (or `pnpm mcp`) as a stdio MCP server. With no flags, it connects to the running Scarlet desktop app and automatically follows the latest project, with `project_list` and `project_select` available to switch projects. For a headless or remote engine, set `SCARLET_SERVER` to the engine URL, `SCARLET_TOKEN` (or `--token-file PATH` for an owner-readable file) to the engine’s token, and optionally `SCARLET_PROJECT` (`latest` by default, or a specific project ID). Use HTTPS for remote engines, or an HTTP loopback address through a tunnel. The desktop app handles this connection for you. Both hosts include a Gemini runner through Antigravity CLI (`agy`), which also requires a working sandbox backend. Both also run Ollama, LM Studio, OpenRouter and custom endpoint models through Claude Code. Each reads `OLLAMA_HOST`, `LMSTUDIO_HOST`, `OPENROUTER_API_KEY`, or `SCARLET_CUSTOM_URL` and `SCARLET_CUSTOM_API_KEY` from the environment when **Settings → Models** (or the standalone host's config file, under `providers.custom` with `url` and `apiKey`) leaves it unset. Keep each custom key and its address together in the same place. An environment key can also serve a saved path on the same origin. Use HTTPS for keys outside loopback. Set the final address directly because model discovery does not follow redirects with a key. A custom endpoint must answer Anthropic's `POST /v1/messages` (with tool use) and list its models at `GET /v1/models` in Anthropic's or OpenAI's shape. Scarlet sends the key as `Authorization: Bearer <key>` to both, and a placeholder token when no key is set. Its runs follow the host's parallel limit rather than the one-at-a-time limit of a local GPU server.

Standalone clients can ask to change media preferences across projects with `settings_update`. Read `mediaChoices` in the `settings` section of `scarlet_status` for available values of `listening`, `watching`, `imageGeneration`, and `transcriptionProvider`. Send those fields separately from writing and review preferences. For example, `{"imageGeneration":"off"}` asks the local editor to turn off image generation. One approval applies only the displayed changes. Denial, timeout, disconnection, or a conflicting edit leaves the request unapplied. No credentials, paths, or folder permissions can be supplied.

Standalone clients can call `media_import` with up to 100 absolute local file paths in `paths`. Select a project first when several are open. The editor can allow one file or approve that exact folder for the project on this computer. Subfolders require separate approval. Use original paths without parent references or redirected folders. Approved imports can continue while the screen is locked. Revoke access in **Settings → Media**.

Set `wait` to `none` to return after registration, `ready` (default) to wait for import, or `transcribed` to wait for words. Results follow input order and include each available media ID, status, duration in seconds, and any failure reason. A repeated file reports `deduplicatedFrom`. Use `timeoutSeconds` for a shorter batch deadline. Continue unfinished items with `media_wait`, passing `mediaIds` and `until` set to `ready` or `transcribed`. Waiting never starts or retries transcription.

In a local project, **Media → Watch folder** adds new media from one or more folders to the open folder in Media. Existing files are skipped. Enable **Include subfolders** to watch nested folders too. Stopping a watch leaves imported media in the project. Watching is separate from granting an external client permission to import by path.

Standalone clients can list watched folders and recent results with `media_wait` and `{"watch":{}}`. Before copying a file, note the folder’s `id` and `latestAt`. Then call `media_wait` with `{"watch":{"folderId":"…","name":"Take.wav","after":123},"until":"ready"}`, replacing 123 with that `latestAt` in Unix milliseconds. This skips earlier takes with the same name. The result includes the media ID or the failure. Use `until: "transcribed"` for words and repeat the same request after a timeout. Clients cannot start or stop a watch.

Use `media_replace` to propose swapping every clip of a take. Give `mediaId` and either an existing `newMediaId` or an absolute local `path` with the same access rules as `media_import`. Use `align: "none"` for identical timing, or `align: "transcript"` to match words and adjust playback speed to fit the existing cuts. Both takes need final word timings for transcript matching. It can follow a one-word correction between unique phrases. Repeated or missing lines and unsupported trims stay on the original. Check `matched` for new ranges and speeds and `unmatched` for clip IDs and reasons. For long reports, pass back `nextCursor` as `reportCursor` with the same `mediaId` and `align` to read the next page without saving again. Only a match creates a proposal. Rejecting it leaves the timeline untouched and keeps any imported file in Media.

Use `export_report` to check finished video exports from the desktop app or the headless engine. It reads each file whole and lists every mix with the latest export of it as it stands now: duration, frames, size, black and frozen stretches, integrated LUFS and true peak, beside the mix's settings. A mix whose edit or settings changed since reads `not_exported`. Pass `renderId` for one export, including an older one. It never starts an export.

The desktop engine gives the native editor a separate, temporary credential at startup. YouTube sign-in, channel details and upload controls require that credential. Agent tools can compute chapters, report the number of active uploads and direct the editor to **Export → YouTube**.

### ElevenLabs narration

In **Settings → Connectors**, connect a key with access to [speech generation](https://elevenlabs.io/docs/api-reference/text-to-speech/convert), voices, models and any pronunciation dictionaries you plan to use. The account needs access to 48 kHz WAV. Choose a default voice and speech model or specify them for each take. Scarlet stores the key encrypted on this computer. The editor can separately allow local external MCP clients to use credits through the desktop session.

Call `narration_options` with `list` set to `voices`, `models` or `dictionaries`. Pass `nextCursor` back as `cursor` to continue. Each `narration_generate` call spends credits and adds a new numbered take to Media. It takes `text`, optional `name`, `voiceId`, `modelId`, `voiceSettings` and up to three ordered `pronunciationDictionaries`. Each dictionary uses `id` and a specific `version` or `latest`, resolved at generation time. The result includes the saved media ID, dictionary versions and whether transcription was queued under the editor’s import settings. Use `media_wait` with the returned ID to check progress. If the connection drops, check Media and ElevenLabs usage before requesting another take.

### Google Drive connector

Packaged builds can use Scarlet’s existing Google desktop app. Enable the [Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) and [Google Picker API](https://console.cloud.google.com/apis/library/picker.googleapis.com) and declare only [per-file Drive access](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) for imports. [Google’s desktop picker](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker) handles consent and file selection in the default browser. The Drive request must use `drive.file` alone. Google permits modifications within that grant, but Scarlet only reads metadata and downloads media. Keep YouTube authorization separate. For a separate desktop client in a development build, supply both `SCARLET_GOOGLE_DRIVE_CLIENT_ID` and `SCARLET_GOOGLE_DRIVE_CLIENT_SECRET` to the engine. Keep credentials outside the checkout. The desktop sign-in opens Google in the default browser and returns to a temporary loopback port.

Local desktop builds without a bundled client or an environment override can read Google's downloaded desktop client JSON from `Scarlet Development/google-drive-desktop.json` under the user configuration directory (`~/Library/Application Support` on macOS, `%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or `~/.config` on Linux). Keep the file private. Public release builds ignore this file.

Test with a private video accessible to the signed-in account. In **Settings → Connectors** on the project computer, connect Drive and select a file in Google’s picker. In **New project** or **Media**, select Google Drive. Verify search lists only shared files. Choose another file with **Choose in Google Drive**, check that both files can be selected, and add them. A pasted private link can filter the picker for a new grant. Verify that cancelling does not replace the connection or select anything. Previous full-Drive sign-ins require reconnection. Pause and resume the download and confirm playback. To repeat from a linked computer, first enable **Allow imports from linked computers** on the project computer, then choose it under **Work from**. No Drive desktop installation is needed. Disconnecting should leave the imported video playable.

### Ubuntu 24.04 x86-64

Install the native build dependencies and the codecs used for H.264/AAC playback in the editor.

```sh
sudo apt update
sudo apt install build-essential cmake curl file libssl-dev libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libxdo-dev ffmpeg bubblewrap socat \
  gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad \
  gstreamer1.0-libav gstreamer1.0-pulseaudio
```

Then follow [Run from source](../README.md#run-from-source). Scarlet uses Ubuntu’s FFmpeg and FFprobe. Preview and export require FFmpeg 5.1 or later. Ubuntu 24.04 supplies a compatible version, while Ubuntu 22.04’s default package is too old. If you have multiple installations, set `SCARLET_FFMPEG` and `SCARLET_FFPROBE` to the full paths of a matching pair before launching Scarlet. The package includes its engine and CPU builds of Whisper for baseline x86-64 and processors with AVX2, FMA, F16C, BMI2 and SSE4.2.

For a development build, download and unzip the `scarlet-desktop-x86_64-unknown-linux-gnu` artifact from a successful [Desktop run](https://github.com/Forward-Future/scarlet/actions/workflows/desktop.yml).

#### Verify and install Scarlet on Ubuntu

For a first install, open the [stable releases](https://github.com/Forward-Future/scarlet/releases). Choose a version and download its Ubuntu `.deb` and `latest.json` into the same empty folder. Keep both filenames unchanged. The manifest contains the package signature. The verification key below comes from [Scarlet’s stable updater configuration](../apps/desktop/src-tauri/tauri.stable.conf.json).

Install the verification tools with `sudo apt install minisign jq`. Open a Bash terminal in the download folder, paste this block and enter the version shown on the release page without the leading `v`. It checks a private copy of the package, including its signed filename and version, before asking Ubuntu to install that copy.

```bash
(
  set -euo pipefail
  read -rp 'Scarlet version (without v): ' version
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  deb="Scarlet-$version-Ubuntu-24.04-amd64.deb"
  key='RWQ43lfPxiy22w8s+3qyaYL09V7X53892/Bw9LCwdM54ZWRR/NUKNsMW'
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  cp "$deb" "$work/$deb"
  jq -er --arg v "$version" 'select(.version == $v) | .platforms["linux-x86_64-deb"].signature' latest.json \
    | base64 -d > "$work/signature"
  signed=$(minisign -V -Q -P "$key" -m "$work/$deb" -x "$work/signature")
  printf '%s\n' "$signed" | tr '\t' '\n' | grep -Fx "file:$deb"
  printf '%s\n' "$signed" | tr '\t' '\n' | grep -Fx "version:$version"
  sudo apt install "$work/$deb"
)
```

If a check fails, stop and download both files again from the same release. After installation, open **Scarlet** from the applications menu. Scarlet verifies subsequent updates automatically.

### Fedora x86-64

Stock Fedora ships `ffmpeg-free` without H.264/AAC encoders and omits `gstreamer1-libav`. Enable RPM Fusion (free and nonfree) first so Scarlet can play, preview, and export H.264/AAC video:

```sh
sudo dnf install \
  "https://mirrors.rpmfusion.org/free/fedora/rpmfusion-free-release-$(rpm -E %fedora).noarch.rpm" \
  "https://mirrors.rpmfusion.org/nonfree/fedora/rpmfusion-nonfree-release-$(rpm -E %fedora).noarch.rpm"
sudo dnf install --allowerasing \
  gcc gcc-c++ make cmake curl file openssl-devel webkit2gtk4.1-devel gtk3-devel \
  libappindicator-gtk3-devel librsvg2-devel libxdo-devel rpm-build ffmpeg bubblewrap socat \
  gstreamer1-plugins-base gstreamer1-plugins-good gstreamer1-plugins-bad-free gstreamer1-libav
```

Then follow [Run from source](../README.md#run-from-source). For packaging a release `.rpm` locally, use an upstream Node.js 24 tarball (Fedora's dynamically linked system `node` can fail Node SEA injection) and run `pnpm --filter @scarlet/desktop exec tauri build --target x86_64-unknown-linux-gnu --bundles rpm`.

#### Verify and install Scarlet on Fedora

For a first install, enable RPM Fusion above, then open the [stable releases](https://github.com/Forward-Future/scarlet/releases) and download the Fedora `.rpm` and `latest.json` into the same empty folder. Keep both filenames unchanged.

Install the verification tools with `sudo dnf install minisign jq`. Open a Bash terminal in the download folder, paste this block and enter the version shown on the release page without the leading `v`.

```bash
(
  set -euo pipefail
  read -rp 'Scarlet version (without v): ' version
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  rpm="Scarlet-$version-Fedora-x86_64.rpm"
  key='RWQ43lfPxiy22w8s+3qyaYL09V7X53892/Bw9LCwdM54ZWRR/NUKNsMW'
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  cp "$rpm" "$work/$rpm"
  jq -er --arg v "$version" 'select(.version == $v) | .platforms["linux-x86_64-rpm"].signature' latest.json \
    | base64 -d > "$work/signature"
  signed=$(minisign -V -Q -P "$key" -m "$work/$rpm" -x "$work/signature")
  printf '%s\n' "$signed" | tr '\t' '\n' | grep -Fx "file:$rpm"
  printf '%s\n' "$signed" | tr '\t' '\n' | grep -Fx "version:$version"
  sudo dnf install "$work/$rpm"
)
```

If a check fails, stop and download both files again from the same release. After installation, open **Scarlet** from the applications menu. Scarlet verifies subsequent updates automatically and installs them with `dnf`.

### Arch Linux (x86-64 and aarch64)

Arch and ARM64 Linux builds are community supported. The official Linux installers are for Ubuntu 24.04 x86-64 and Fedora x86-64. On Arch and Arch-based systems such as Omarchy, build Scarlet from source with the PKGBUILD in `apps/desktop/src-tauri/linux/arch`. It runs the same scripts as the Ubuntu package and installs that package's files, so pacman installs, updates and removes Scarlet. The app's own updater installs only `.deb` and `.rpm` packages and stays off on systems without apt or dnf.

```sh
sudo pacman -S --needed base-devel git nodejs-lts-jod pnpm rustup cmake
rustup default stable
rustup component add rust-docs
cd apps/desktop/src-tauri/linux/arch && makepkg -si
```

The build downloads a checksum-verified Node.js runtime for the engine. It leaves your system installation alone. The same package builds on aarch64, including Apple silicon under Asahi Linux. Transcription runs on ARMv8-A and uses the faster build only when every CPU core supports dot product and half-precision math. Chrome for Testing has no aarch64 Linux build, so on aarch64 the package depends on `chromium` and motion graphics render in it.

## Transcription

Bundled Whisper large-v3-turbo is the default local model. If you choose CrisperWhisper, bundled Whisper handles local speech until that installation is ready. You can also choose another local model in **Settings → General**. [Transcription model setup and adapter interface](transcription-models.md)

Scarlet’s bundled whisper.cpp runtime supports GGML models. In a source checkout, `node apps/desktop/scripts/build-whisper.mjs` builds the pinned runtime with CMake. Set `CMAKE_COMMAND` if CMake is installed outside `PATH`. Packaged apps include the runtime. The build adds a `--serve` mode to `whisper-cli` (`apps/desktop/scripts/whisper-serve.h`): the engine keeps one running with the model loaded and sends it one reading at a time, each read in a fresh state with the same options and the same JSON as a run of its own, and falls back to a run for each reading if the helper fails.

| First use | Models downloaded and cached |
| --- | --- |
| Bundled Whisper transcription, including a voice note | Multilingual Whisper large-v3-turbo (5-bit), 574 MB |
| Words said to Scarlet, where bundled Whisper runs on the CPU (not Apple silicon, no working GPU build) | Multilingual Whisper small (5-bit), 190 MB, fetched in the background: until it arrives the large model reads them |
| Analysis of a recording | English word timing, 378 MB for English speech, plus two speaker models totaling 46 MB |
| Filler-word detection in a dialogue pass | Filler-word model, 94 MB |

An English dialogue pass using bundled Whisper can download about 1.1 GB across those steps. Subsequent runs reuse the models. For cloud transcription, select **OpenAI Whisper (cloud)** and set `OPENAI_API_KEY` in the engine environment. Recording analysis still uses its local timing, speaker and filler-word models.

## Package a desktop build

Build on the target operating system and architecture. The desktop workflow uses Node.js 24, held at 24.23.0 on an Intel Mac: an engine built there with 24.24.0 doesn’t start. After `pnpm install --frozen-lockfile` and `pnpm build`, build the engine sidecar at the path Tauri expects, then build the installer. On Apple Silicon, run the following from the repository root.

```sh
pnpm --filter @scarlet/server build:sea -- --out ../desktop/src-tauri/binaries/scarlet-engine-aarch64-apple-darwin
pnpm desktop:build
```

On an Intel Mac, use the filename `scarlet-engine-x86_64-apple-darwin`. On Windows x64, use `scarlet-engine-x86_64-pc-windows-msvc.exe`. On Linux, use `scarlet-engine-x86_64-unknown-linux-gnu` or `scarlet-engine-aarch64-unknown-linux-gnu`. The same `pnpm desktop:build` command produces a Debian package. Local installers are written under `apps/desktop/src-tauri/target/release/bundle/` with the default Cargo target directory.

The installer includes the engine and `whisper-cli`. The Ubuntu package installs FFmpeg and FFprobe as dependencies. On macOS and Windows, install those tools separately before importing media. After installing the regular Mac app in Applications, run `bash /Applications/Scarlet.app/Contents/Resources/Install-Scarlet-FFmpeg-macOS.sh` to install both tools with checksum verification. On Windows, run `winget install --id Gyan.FFmpeg.Essentials --exact`. Restart Scarlet after installation. Source development and the local main updaters can use their own pinned copies. On Windows, install the Vulkan SDK to include GPU transcription. `VULKAN_SDK` points to the SDK and `node apps/desktop/scripts/build-speaker-gpu.mjs` builds the optional DirectML speaker runtime. Local builds can fall back to the CPU runtimes.

Every package includes Chrome for Testing's headless shell, which renders motion graphics the same way on every machine. `pnpm desktop:chrome` fetches the pinned, SHA-256-checked build for this machine (or `--target <triple>`) into `apps/desktop/src-tauri/binaries/chrome-headless-shell/`, and packaging fetches it when it is missing. The desktop shell gives the engine its path in `SCARLET_CHROME` unless that variable is already set. Without a fetched copy, a development engine uses an installed Chrome. The browser adds about 105 MB to each Mac disk image and about 290 MB to a Windows or Ubuntu installation. The Ubuntu package depends on the browser's libraries and installs an AppArmor profile so its sandbox can start.

The [Studio coordinator](release-queue.md) lands approved PRs individually and publishes changed main on the next free five-minute boundary. Manual packaging checks are independent. With `SCARLET_STABLE_RELEASES=true` and signing configured, the Desktop workflow publishes the signed Apple Silicon DMG, Intel DMG, Windows x64 setup executable, Windows x64 MSI, Ubuntu 24.04 x86-64 package and Fedora x86-64 package together after the platform checks pass. The Ubuntu and Fedora packages are built by `linux-desktop.yml`, which the Desktop workflow calls with the same version. The Mac release is notarized. [Stable releases](https://github.com/Forward-Future/scarlet/releases)

Early Access builds check for a newer published version of their edition on launch, every six hours while open, and when the connection returns. **Update Scarlet** opens **Settings → Updates**, where **Download** opens that version’s download page. **Check** or **Check all** checks the same feed on demand. Install the new DMG or Windows installer as usual. Ubuntu Preview builds, from before Ubuntu joined the stable release, check the downloads repository the same way; install the stable `.deb` over one once. Users on releases that predate the notification need to download the first notification-enabled version once.

To build an Early Access update, select **Actions → Desktop → Run workflow**, choose the release source branch and enter the numeric **Early Access version** (for example `0.1.4`). Use a new version above the last published Early Access installer. Leaving the field empty builds the regular app. The read-only Early Access run retains the existing app identity and produces verified artifacts for Apple Silicon, Intel and Windows x64. The Mac setup helper is in the Apple Silicon artifact. Publish both DMGs, the Windows setup executable and the helper as a prerelease in the downloads repository, disclose the ad hoc Mac signatures and unsigned Windows installer, and link that release from the matching `v<version>-early-access.1` source tag. [Early Access downloads](https://github.com/Forward-Future/scarlet-releases/releases)

The root package version sets the start of each release series. The patch number increases with the commit’s first-parent distance from the baseline. Reruns reuse the version. A release batch containing several commits can skip numbers. Run `pnpm release:version for-commit` in a full clone to see a commit’s installer version. To start a new series, run `pnpm release:version set X.Y.Z` and commit all version changes together.

Stable Scarlet on macOS, Windows, Ubuntu and Fedora checks the public update feed at startup and every five minutes while open. It downloads the right installer, app archive, `.deb` or `.rpm`, verifies its signature and version, then offers **Update Scarlet**. On macOS, quitting also installs a ready update silently. On Windows, Ubuntu and Fedora, only **Update Scarlet** installs it: Windows runs its installer window, and Ubuntu runs `apt-get install` (Fedora `dnf install`) on the verified package through `pkexec` (asking for the editor's password and bringing any new system packages the release needs), so closing Scarlet normally never pops up an installer or password prompt. Only the copy the package installed at `/usr/bin/scarlet-desktop` updates itself. Users on 0.1.20 or earlier need to install a release containing the updater once.

Set the encrypted `TAURI_SIGNING_PRIVATE_KEY` secret in the GitHub `release` environment, restricted to `main`. Its public half must match `apps/desktop/src-tauri/tauri.stable.conf.json`. Keep a secure backup. The publisher verifies all six update signatures with that pinned key before making a version visible.

With `SCARLET_BATCH_RELEASES=true`, the repository Actions variable `SCARLET_STABLE_RELEASES` selects the signing mode for each scheduled release.

- `false` or unset pauses the Studio queue. PR checks and manual test builds remain available.
- `macos-signed` signs both Mac apps and disk images with Apple Developer ID and requires successful notarization before publishing. Windows installers stay unsigned and the release page warns Windows users. The updater still verifies every platform.
- `true` also signs the Windows packages with Azure Artifact Signing. Both platforms must pass signing before publication.

Both publishing modes require Scarlet’s Developer ID Application identity from Apple team `7QD2M4T98P`. A different team or an ad hoc signature would break continuity of Mac privacy permissions. Add these secrets to the main-only `release` environment before switching modes. Set `APPLE_CERTIFICATE` (base64-encoded Developer ID Application P12), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD` (app-specific) and `APPLE_TEAM_ID`.

For `true`, also provision an Azure Artifact Signing public-trust profile, grant its app registration the Certificate Profile Signer role, and set the `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` secrets. Set `WINDOWS_SIGNING_ENDPOINT`, `WINDOWS_SIGNING_ACCOUNT` and `WINDOWS_SIGNING_PROFILE` as environment variables. A manual Desktop run on a branch checks packaging. [Desktop workflow](../.github/workflows/desktop.yml)

### WinGet

The [WinGet workflow](../.github/workflows/winget.yml) prepares `ForwardFuture.Scarlet` from the latest public stable release. It verifies both Windows x64 downloads, reads the MSI identity and declares `Gyan.FFmpeg.Essentials` as a dependency. Setup installs for the current user. The MSI installs for the machine. Early Access has a separate identity and stays outside this package.

Run **Actions → WinGet → Run workflow** to prepare a release without submitting it. Windows tests use WinGet to install the MSI on a clean machine and over an older copy. Local manifests can leave Setup waiting for a desktop prompt. The per-user test compares the WinGet download with the published Setup file, runs the same silent upgrade directly and checks that WinGet recognizes the result. Once listed, verify that WinGet discovers and upgrades both existing installations through the public catalog. After the Windows tests pass, download the `winget-<version>` artifact. For the [first submission](https://github.com/microsoft/winget-pkgs/blob/master/doc/FirstContribution.md), put the three files under `manifests/f/ForwardFuture/Scarlet/<version>/` in a fork of `microsoft/winget-pkgs`. Submit just that directory. Check that no one else has an open submission first.

After Microsoft accepts the package, set the release environment secret `WINGET_CREATE_GITHUB_TOKEN` to a [WinGetCreate publishing token](https://github.com/microsoft/winget-create/blob/main/doc/token.md) for a dedicated account and set the repository variable `SCARLET_WINGET` to `true`. The daily check submits the newest stable version only if the catalog has an older release and there is no outstanding submission. Review failed or rejected updates in the community repository. Disable the variable to pause submissions. The desktop release and in-app updater run independently.

Once the package is listed, close Scarlet and run `winget install --id ForwardFuture.Scarlet --exact --source winget`. For an existing GitHub installation, check `winget list --id ForwardFuture.Scarlet --exact` before using `winget upgrade --all`. If the installed copy is missing from the list, check the installed version and scope before installing another copy.

### Follow `main` on macOS

Most Macs should use the signed stable app, which updates itself. To switch from a local build without interrupting an edit, download a current signed Mac release for your chip. Run `/usr/bin/python3 apps/desktop/scripts/update-macos.py use-release /path/to/Scarlet.app` with the app from the mounted disk image. The helper checks the signing team, notarization, chip, release stamp and version, then offers the switch on restart or quit. It removes its login item when the signed release takes over. macOS may ask once when moving from an ad hoc signature. The stable app uses separately installed FFmpeg and FFprobe.

Local builds of `/Applications/Scarlet.app` require Scarlet’s Developer ID Application certificate and private key in the login keychain. The helper refuses to enroll without that identity and verifies it again before every installation. To follow `main` on a signing Mac, run `/usr/bin/python3 apps/desktop/scripts/update-macos.py enable` from a checkout with Git access and the build tools on `PATH`. While you’re logged in, the helper checks GitHub every five minutes, builds in its own checkout, verifies the signature and runs the engine smoke test.

The window shows **Updating** during a build and **Update Scarlet** when it’s verified. Restarting installs the update and reopens your current project. If a newer commit arrives while an update is ready, Scarlet shows progress on the newer build. If that build fails, Scarlet offers the previous verified update again. Quitting normally lets the helper install a verified update, including while a newer one builds, and leaves Scarlet closed.

Rerun the enable command after changing the helper script so the installed copy picks up the changes. The updater logs are in `~/Library/Logs/com.forwardfuture.scarlet.main-updater/`. To stop following `main`, run `/usr/bin/python3 apps/desktop/scripts/update-macos.py disable`. Windows has its own [launcher and setup instructions](../apps/desktop/scripts/windows-main-launcher/README.md).

## Diagnose a problem

**Settings → Advanced → Share logs → Export logs…** saves a ZIP with operational events and `system.json` for the app version, OS, engine, assistant status and desktop settings. The ZIP retains timings, status and error codes, generated IDs and route names. Free-form error text stays in the local log. The ZIP excludes media files, projects, transcript files, the database and sign-in tokens. For a bug report, note the time of the problem and review the bundle before sharing it. Open **Settings → About → Report a problem…** or press **⌘⇧B** on Mac or **Ctrl+Shift+B** on Windows and Linux. Clear **Include diagnostic logs** to leave out the cleaned log and system report. [What a problem report sends](telemetry.md#problem-reports)

| Platform | Desktop log |
| --- | --- |
| Ubuntu | `${XDG_DATA_HOME:-~/.local/share}/com.forwardfuture.scarlet/logs/scarlet-desktop.log` |
| macOS | `~/Library/Logs/com.forwardfuture.scarlet/scarlet-desktop.log` |
| Windows | `%LOCALAPPDATA%\com.forwardfuture.scarlet\logs\scarlet-desktop.log` |

Each copy of Scarlet (the regular app, a review or test build, the demo, a development build) writes its own log under its own identifier, and its first line names the copy, its build, data and log folders. Every copy also writes to `scarlet-copies.log` beside the regular app's log: when it started and stopped, and each `[request]` line from its window. When a message seems to have gone nowhere, look there first to see which copy it was typed in.

The exported ZIP and a problem report carry each line's fields (`key=value`) from an allowlist, and a sentence only where the export knows its shape (`known_sentence` in `apps/desktop/src-tauri/src/logs/sanitize.rs`): a new engine line written as a sentence reaches a report as its tag alone. Write new lines as `event key=value …`, add their keys to `support_field`, and check what a real log keeps with `SCARLET_AUDIT_LOG=<log file> cargo test logs::sanitize -- --ignored --nocapture`, which lists the lines the export empties.

Times are in UTC. Scarlet rotates the log at 5 MB and keeps the five previous files. Search for a `tsk_…` task ID to follow an edit or for `request=` and its ID to follow an API request through the renderer, engine and file transfer. The `task_events` table in `scarlet.db` records the edit's tool calls, progress and errors in order.

| Log tag | Where to look |
| --- | --- |
| `[engine] [task]`, `[host]` | Queue blockers, claim, completion, cancellation, recovery and retry. Host completion records the requested state and the state acknowledged by the engine. |
| `[scarlet-agent]`, `[host] quota-refresh` | Each assistant CLI run: how it was started (flag names only, never the prompt), its exit code or signal, elapsed time and stderr tail on failure, stalls, time limits, retries and unreadable output lines. Assistant detection, model catalog refreshes and subscription quota checks when their result changes. |
| `[engine] [mcp]` | Tool names, elapsed time, outcomes and counts of missing measurements for the attempt. |
| `[engine] [transcribe]`, `[engine] [audio]` | Transcript progress, audio work and queue delays, helper processes starting and exiting, and GPU to CPU fallbacks. **Finish when ready** resumes a paused edit once its transcripts are saved. |
| `[engine] [ingest]`, `[engine] [web-video]` | Footage added from a file or a link: bytes downloaded or copied, fingerprinting, preview copies and where an import stopped. Web video pages, captions and parts saved for B-roll (never the address). |
| `[engine] [db]`, `[engine] [lifecycle]` | Library schema migrations with their times, lookup index rebuilds, engine startup time and what a quit waited for. `[lifecycle] machine` says what the engine runs on (system, processor, cores, memory, the library disk's free space) and `[lifecycle] graphics_chip` names each graphics chip. `[lifecycle] media_tools` gives the FFmpeg version and the hardware decoders and encoders its build has, and `[lifecycle] settings` (again as `settings_changed`) the decoding, preview and transcription settings. |
| `[engine] [transcribe] dictation`, `[engine] [media] background_yields` | Each dictation: how long was said, how long decoding, Whisper (and which build) and the silence check took, how busy the cores were meanwhile and how much background work ran beside it, never the words. `dictation_graphics` follows one that took over 10 s on a computer with an NVIDIA chip. `background_yields` and `background_resumes` say when background work stepped aside for the editor (`why=dictation` or `why=playback`) and for how long. |
| `[engine] [telemetry]` | Dropped usage reports. |
| `[engine] [edit]`, `[project]`, `[render]`, `[media]`, `[activity]` | Applied changes and versions, render warnings, footage and project history. `[media] format` gives each imported file's codec, profile, pixel format, size, rate and bitrate. `[media] gpu_decode_off` says once when a format goes to the CPU for the rest of the session because the NVIDIA GPU couldn't decode it (`why=failed`) or no NVIDIA decoder reads its codec (`why=codec`). `[media] picture_slow` splits a slow picture into its wait for a turn and its decode. A long FFmpeg run's line says what it made and where it decoded (`makes=image2 decode=cuda`). `[media] proxy_moved_up` says a video's preview copy was moved to the front of the line because Scarlet was reading its original (`kind=frame`, `contact-sheet`, `picture-cuts`…). |
| `[engine] [graphics]`, `[skills]`, `[review]`, `[inspection]`, `[align]`, `[whisper]` | Graphics and style guide renders, skill changes, review decisions, picture checks and their fallbacks, word alignment and the transcription runtime in use. |
| `[ui] [action]`, `[ui] [nav]` | The control or shortcut used and the page it opened. |
| `[ui] [request]` | What became of each message: the draft starting and emptying (its length, never its words), each press of send and what it did (`send`, `send-ignored reason=…`, `send-refused`, `send-failed`), and the request the engine made of it (`created task=…`, `answered`, `revision-created`, `note-created`). |
| `[ui] [voice]`, `[ui] [marks]`, `[ui] [timeline]`, `[ui] [export]` | Recordings started and stopped and why, marks on a frame, ranges set and cleared, and each export's outcome. |
| `[ui] [api]`, `[engine] [http]` | The window’s request, the engine’s response, failures and slow calls. A slow call says how busy the computer was as it ended (`cpu_busy`, `free_gb`, and how much background work ran and was yielding), and `slow_graphics` adds an NVIDIA chip's load. `[engine] [stall]` is the engine's own thread blocked. |
| `[engine] [transfer]`, `[export]` | File reads and native saves. The engine logs bytes read from disk and the desktop logs bytes received and where the save stopped. |
| `[ui] [realtime]`, `[engine] [ws]` | Events that changed the interface and connections that dropped or recovered. |
| `[ui] [playback]` | Player state, transport commands, streams, dropped frames and stalls, and each change in a cut's preview cache (`cache …`) with its time to ready. A new `el=` identifies a replacement video element. |
| `[desktop]` | Engine and agent host start, readiness time and stop, FFmpeg installs, update downloads, storage scans and events that failed to reach the window. |
| `[ui] [error]` | UI, microphone, asset and export errors. Search for `WARN` or `ERROR` across the log for failures from other components. |

By default, the desktop host stops an agent after ten minutes without CLI output. In `desktop.json`, `stallMinutes` controls that interval and `timeoutMinutes` sets an optional total run limit. Zero disables the corresponding limit. An agent that has given its answer and only waits for a command it left running may stay silent a fifth longer. A stopped run keeps its saved work, and **Resume** continues from there. `maxParallel` (default 4, up to 12) is how many requests each assistant runs at once; Settings → Advanced → Requests at once sets it and applies it to the running host without stopping any run.

**Settings → Usage** shows rebuildable render segments and projects in Trash. Scarlet checks for busy jobs before cleanup. The macOS estimate uses private allocation where available. Development builds also list registered compiler and QA folders under **Developer caches**. To include an existing test directory for inspection, run `node apps/desktop/scripts/register-storage.mjs scratch <directory>`.

### Recover a damaged library

If startup finds a damaged render index, Scarlet rebuilds the indexes in a transaction and checks them before retrying once. If the data itself is unreadable, the desktop stops restarting. Use **Report a problem** for help. The desktop log names the active library folder at startup.

At the first launch each UTC day with an existing library, Scarlet starts a private database snapshot before migrations and cleanup. It keeps the two newest verified days under `backups/scarlet-auto-YYYY-MM-DD.db` and skips the copy if it would leave under 4 GiB free. When most of the library file is space left by deleted work, the snapshot leaves that space and its old contents out. The library file itself keeps both. A snapshot contains private project history and settings. Keep it local. Back up the original media separately.

1. Quit every copy of Scarlet that uses the library. Copy the entire library folder to a safe location, including the database and any journal files. Keep this copy intact.
2. Check the date of the newest verified backup. Restoring it rolls back edits, settings and permissions to that date. Footage added since then stays in the library’s `projects` folder, but Scarlet no longer lists it. If newer work matters or no backup exists, stop here and request recovery help.
3. To restore, move `scarlet.db` and any `scarlet.db-wal`, `scarlet.db-shm` and `scarlet.db-journal` together into a separate empty folder outside the library. Copy the chosen backup into the library as `scarlet.db`. Never pair it with the damaged database’s journal files.
4. Reopen Scarlet and check the projects, media links and folder permissions. If footage added since the backup is missing from a project, add it again. Retain the original files until you have verified the recovery.

## Media resource limits

URL imports allow 64 GiB per file, keep 1 GiB free on the library volume and stop after six hours. The engine reads `SCARLET_URL_IMPORT_MAX_BYTES` and `SCARLET_URL_IMPORT_RESERVE_BYTES` as positive byte counts to override the size and disk limits. Larger local files can be added with the file picker.

Scarlet supports edited timelines up to 24 hours and 50,000 playback sections or source-clock anchors per plan. Whole-recording waveforms support up to 4,320,000 measured points, or 24 hours of decoded audio at the default 50 points per second.

### OpenCode

Install the [OpenCode CLI](https://opencode.ai/docs/cli/acp/) and connect your provider with `opencode auth login` or `pnpm agent auth opencode`. Refresh models in Scarlet. On a standalone host, run `pnpm agent status` to check discovery and use `pnpm agent run --project ID --agent opencode --model provider/model "Describe this edit"` to select a model explicitly.

Scarlet uses OpenCode’s ACP model list and saved provider credentials. Global OpenCode JSON and JSONC provider definitions and model choices are supported. The app keeps each editing session separate from personal OpenCode chats, disables built-in tools, and offers its own tools for the current task. Choose a tool-capable model. Use a separate Hearing or Vision model when the provider does not advertise those inputs.
