# Run Scarlet from the command line

Run the engine and its client under the same account on a Linux computer. The engine listens on loopback. A script can discover tools, choose one project, import footage and make edits without opening the desktop app.

## Start the engine

From a checkout, use Node 22 or 24, the repository’s pinned pnpm, and FFmpeg and FFprobe on PATH. Run these commands from the repository root. If you already have a packaged engine, use `scarlet-engine` in place of `node apps/server/dist/cli.js` and skip the build.

```sh
pnpm install --frozen-lockfile
pnpm --filter '@scarlet/server...' build
mkdir -p "$HOME/scarlet/inbox" "$HOME/scarlet/library"
chmod 700 "$HOME/scarlet/library"
node apps/server/dist/cli.js serve --headless \
  --data "$HOME/scarlet/library" --import-dir "$HOME/scarlet/inbox"
```

The engine prints the port and the location of the private token file. Leave the engine running. Its default port is 4000. Keep the library private, separate from the inbox, and use a dedicated library for unattended jobs. Use `--port` or `SCARLET_PORT` to change the port. Omitting the import directory disables imports by local path. Linked computers and desktop folder watches stay inactive. Packaged headless runs leave anonymous reporting off by default. The operator can opt in with `SCARLET_TELEMETRY_ENABLED=1`, subject to the library’s reporting preference.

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

Place a recording named `take.mp4` in the inbox, then import it. The engine copies originals from the approved directory and its subdirectories. Give the full path to the file, without parent references or links. A public HTTP or HTTPS media URL can also be passed to `import`.

```sh
take=$(scarlet_cli import "$HOME/scarlet/inbox/take.mp4" --project "$project" | jq -er '.media[0].mediaId')
scarlet_cli tool media_wait --project "$project" \
  --json "$(jq -nc --arg id "$take" '{mediaIds:[$id],until:"ready"}')"
scarlet_cli tool project_get --project "$project"
scarlet_cli tool timeline_get --project "$project" --json '{}'
```

Changes to an existing project require an explicit ID. Reads can default to the most recently updated project, which may change between calls. Pass `--project` on every project command in a script. Use `tool NAME --help` to inspect the input schema for a single operation. A result containing text and pictures retains the original MCP content blocks.

Use the same editing sequence as a standalone MCP client. Submit the desired timeline with `timeline_propose`, inspect the proposal, and approve the intended change with `edit_manage`. Importing a file alone does not create a finished edit. A tool request for a full-video render still requires editor approval.

## Media dependencies

Use `FFMPEG_PATH` and `FFPROBE_PATH` to select specific binaries. For an NVIDIA host, check that its FFmpeg build and driver support the desired NVENC encoder. The CLI uses the engine’s existing acceleration preferences. For transcription, provision the local runtime and model before automating the job, then request `until: "transcribed"` with `media_wait` and read the returned status. For motion graphics, set `SCARLET_CHROME` to the headless shell. The [development guide](development.md) covers the pinned runtime, model and graphics dependencies.
