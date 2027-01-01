# Run Scarlet from the command line

Run the engine and its client under the same account on Linux, macOS or Windows. The engine listens on loopback. A script can discover tools, choose one project, import footage, make edits and export an MP4 without opening the desktop app.

## Start the engine

From a checkout, use Node 22 or 24, the repository’s pinned pnpm, and FFmpeg and FFprobe on PATH. Run these commands from the repository root. If you already have a packaged engine, use `scarlet-engine` (on Windows, `%LOCALAPPDATA%\Scarlet\scarlet-engine.exe`, keeping `scarlet-net.exe` beside it for folder safety checks) in place of `node apps/server/dist/cli.js` and skip the build.

### Linux and macOS

```sh
pnpm install --frozen-lockfile
pnpm --filter '@scarlet/server...' build
mkdir -p "$HOME/scarlet/inbox" "$HOME/scarlet/library" "$HOME/scarlet/exports"
chmod 700 "$HOME/scarlet/library" "$HOME/scarlet/exports"
node apps/server/dist/cli.js serve --headless \
  --data "$HOME/scarlet/library" --import-dir "$HOME/scarlet/inbox" \
  --export-dir "$HOME/scarlet/exports"
```

### Windows (PowerShell)

Use plain local folders outside cloud-synced locations (such as OneDrive), because Windows reparse points, junctions and symbolic links are refused.

```powershell
pnpm install --frozen-lockfile
pnpm --filter '@scarlet/server...' build
New-Item -ItemType Directory -Force "$HOME\scarlet\inbox", "$HOME\scarlet\library", "$HOME\scarlet\exports" | Out-Null
icacls "$HOME\scarlet\exports" /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" | Out-Null
node apps/server/dist/cli.js serve --headless `
  --data "$HOME\scarlet\library" --import-dir "$HOME\scarlet\inbox" `
  --export-dir "$HOME\scarlet\exports"
```

The engine automatically restricts the library folder to the current Windows account on startup.

The engine prints the port and the location of the private token file. Leave the engine running. Its default port is 4000. Keep the library private, separate from the inbox, and use a dedicated library for unattended jobs. Use `--port` or `SCARLET_PORT` to change the port. Add `--no-background-prep` (or set `SCARLET_BACKGROUND_PREP=0`) to skip speculative source proxies, read-ahead picture and dialogue scans, and startup backup checkpoints in batch runs or benchmarks; explicit requests still run on demand. Omitting the import directory disables imports by local path. Linked computers and desktop folder watches stay inactive. Packaged headless runs leave anonymous reporting off by default. The operator can opt in with `SCARLET_TELEMETRY_ENABLED=1`, subject to the library’s reporting preference.

## Drive a project

In a second shell at the same checkout, point the client at the library. Each command is independent. Normal results go to standard output as JSON. A failed command prints a diagnostic on standard error and exits with a nonzero status. The examples use `jq` to read IDs.

```sh
export SCARLET_DATA="$HOME/scarlet/library"
scarlet_cli() { node apps/server/dist/cli.js cli "$@"; }
scarlet_cli status
scarlet_cli projects
project=$(scarlet_cli create "Interview" | jq -er '.project.id')
scarlet_cli status --project "$project"
scarlet_cli tools
scarlet_cli tool timeline_propose --help
```

To select a different local engine, pass `--server http://127.0.0.1:PORT` and `--token-file FILE`, or set `SCARLET_SERVER` and `SCARLET_TOKEN_FILE`. The client reads the token from that owner-only file. Keep the token itself out of command lines. Tool discovery and individual schemas work offline.

Place a recording named `take.mp4` in the inbox, then import it. The engine copies originals from the approved directory and its subdirectories. Give the full canonical path to the file, without parent references, symbolic links, hard links, or Windows junctions and other reparse points. On Linux and Windows, the copy reads from the same open file handle that was checked; on macOS, keep the import folder and its parents unwritable by clients. A public HTTP or HTTPS media URL can also be passed to `import`.

```sh
take=$(scarlet_cli import "$HOME/scarlet/inbox/take.mp4" --project "$project" | jq -er '.media[0].mediaId')
scarlet_cli tool media_wait --project "$project" \
  --json "$(jq -nc --arg id "$take" '{mediaIds:[$id],until:"ready"}')"
scarlet_cli tool project_get --project "$project"
scarlet_cli tool timeline_get --project "$project" --json '{}'
```

Changes to an existing project require an explicit ID. Reads can default to the most recently updated project, which may change between calls. Pass `--project` on every project command in a script. Use `tool NAME --help` to inspect the input schema for a single operation. A result containing text and pictures retains the original MCP content blocks.

## Make an edit and export it

Importing footage alone leaves the timeline empty. In the **new project** above, use a recording with a quiet moment at two seconds. This example proposes replacing the timeline with the first two seconds of that recording. If the cut falls inside a spoken word, Scarlet may refuse the edit and suggest a clean time. Use that time for `sourceOut` and submit the proposal again. Inspect the proposal before approving it.

```sh
edit=$(jq -nc --arg id "$take" '{
  description:"Keep the first two seconds.", reason:"Make a short sample.",
  timeline:{tracks:[{id:"v1",kind:"video",name:"Video",clips:[
    {id:"take",kind:"media",mediaId:$id,timelineIn:0,sourceIn:0,sourceOut:2}
  ]}]}
}')
proposal=$(scarlet_cli tool timeline_propose --project "$project" --json "$edit" | \
  jq -e 'if .content then .content[0].text | fromjson else . end')
printf '%s\n' "$proposal"
```

Approve the proposal and wait for the export to finish. For a project with an existing edit, the last command alone saves its current timeline.

```sh
change=$(printf '%s\n' "$proposal" | jq -er '.changeId')
scarlet_cli tool edit_manage --project "$project" \
  --json "$(jq -nc --arg id "$change" '{action:"approve_change",changeId:$id}')"
scarlet_cli export --project "$project" --out sample.mp4
```

The result names the project, the version selected when export began, the render and the file. Look for `$HOME/scarlet/exports/sample.mp4` on the engine computer. A later edit cannot change a running export. If the connection breaks, check the folder before retrying.

Unattended export is off unless the operator supplies `--export-dir DIR` or `SCARLET_EXPORT_DIR` at headless startup. Use a private, writable folder. On Linux and macOS, the folder must be on a filesystem that supports hard links, and Linux requires access to `/proc/self/fd`. On Windows, the engine pins the open export folder handle, refuses reparse points and junctions, and claims the finished filename with a no-replace rename relative to that handle, so hard links are not required (use a private local NTFS folder when you want per-user folder permissions). The command accepts a single MP4 filename. Paths, subfolders, Windows reserved device names (such as `CON.mp4` or `NUL.mp4`), and existing entries — including dangling symlinks, junctions and other reparse points — are refused. If another process claims the name during encoding, that file stays untouched and the command fails. Choose a fresh name for the next run. Desktop exports and MCP requests for a whole video still require editor approval.

To save several mixes in one go, name them with `--mix`, repeated, or take every mix with `--all-mixes`. `tool mix_list` lists their names. `--name` is a filename template that takes `{project}` and `{mix}`:

```sh
scarlet_cli export --project "$project" --mix main --mix Shorts --name "{project} - {mix}"
```

Each mix is exported with its own settings, as it was when the command started, one after another. Characters that Windows, macOS or Linux refuse in a filename become spaces, and two mixes that come out with the same name are told apart with `(2)`. The same folder rules apply to every file. A mix that is empty, unknown or whose file already exists reports its reason under `error`, and the rest still export. The command then exits with a nonzero status.

Each saved file comes with a `check`: the picture's duration and frame count, its black and frozen stretches, its integrated LUFS and true peak, beside what the mix's settings ask for. External MCP clients get the same figures for any finished export, including one made in the desktop app, from `export_report`. They are measurements. Nothing is held back because of them.

After building, run `node apps/server/scripts/smoke-headless.mjs` on Linux, macOS or Windows to exercise the complete workflow in a temporary library. The test uses a fixed local transcription response (compiled on Windows with the built-in .NET C# compiler), renders an actual edit, and checks the MP4’s duration and audio and video streams.

## Keep the engine running on Windows

A headless engine does not watch the desktop app and stays running if you close Scarlet. To start it automatically when you sign in to Windows without keeping a terminal open, register a per-user scheduled task:

```powershell
$engine = "$env:LOCALAPPDATA\Scarlet\scarlet-engine.exe"
$engineArgs = "serve --headless --data `"$HOME\scarlet\library`" --import-dir `"$HOME\scarlet\inbox`" --export-dir `"$HOME\scarlet\exports`""
$action = New-ScheduledTaskAction -Execute $engine -Argument $engineArgs
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName "Scarlet Headless Engine" -Action $action -Trigger $trigger -Settings $settings -Force
```

Start or remove it later with `Start-ScheduledTask -TaskName "Scarlet Headless Engine"` and `Unregister-ScheduledTask -TaskName "Scarlet Headless Engine" -Confirm:$false`. Point external MCP clients (such as Claude Code) at the same engine with `--server http://127.0.0.1:4000 --token-file "$HOME\scarlet\library\access-token"`.

## Media dependencies

Use `FFMPEG_PATH` and `FFPROBE_PATH` to select specific binaries. For an NVIDIA host, check that its FFmpeg build and driver support the desired NVENC encoder. The CLI uses the engine’s existing acceleration preferences. For transcription, provision the local runtime and model before automating the job, then request `until: "transcribed"` with `media_wait` and read the returned status. For motion graphics, set `SCARLET_CHROME` to the headless shell. The [development guide](development.md) covers the pinned runtime, model and graphics dependencies.
