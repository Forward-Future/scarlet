# Scarlet

Keep replies to the maintainer concise, simple, and in plain language: explain what changed or what happened without referencing code, file paths, function names, or technical internals unless asked.

Scarlet is a desktop-only video editor for macOS, Windows and Linux. Open projects, demonstrate features, take screenshots, and verify interface changes in the native Scarlet application window. Do not open or publish a browser version, including a localhost demo or an in-app browser preview.

Public model names and details are allowed. Keep names, identifiers, codenames, versions, capabilities and other private details of early-access program models out of code, tests, docs, changelogs, branch names, commits, pull requests and comments. Before opening or landing a PR, check the full diff, branch, commits and PR text for these disclosures. Run `node .github/scripts/pr-rules.mjs` before pushing. Where local Git settings list private codename fingerprints (`scarlet.earlyAccessFingerprint`), it checks added lines, file names, the branch and commit messages. Keep those fingerprints private. GitHub checks tool credits and the changelog. Always review the full change and PR text by hand for private details. Keep generated-by and tool co-author credits out of PRs and commits.

## Scarlet releases

For Forward-Future/scarlet on either Mac, use the shared release queue whenever Matthew explicitly asks to ship, merge, land or deploy his own PR. This supersedes the earlier direct-merge procedure for these PRs. Each thread may submit only its own approved change after local verification, review and required GitHub checks. Never submit a review-only request, a contributor PR, a draft or other open PRs. Do not merge independently, acquire a deployment lock, bypass checks or start another publisher. Already merged releases finish verification under their existing lock.

Use `python3 scripts/release_queue.py enqueue PR FULL_SHA` and then `python3 scripts/release_queue.py wait PR FULL_SHA` from the latest main. On a Mac with an older checkout, set `pr` and `sha` to the PR number and exact verified 40-character head. Check that it is still your open, non-draft PR against main and that GitHub is signed in as mberman84. Submit once with `gh api repos/Forward-Future/scarlet/statuses/$sha -X POST -f state=pending -f context="scarlet/ship/$pr" -f description="Ship #$pr at $sha" -f target_url="https://github.com/Forward-Future/scarlet/pull/$pr"`. Read the newest matching context from `gh api "repos/Forward-Future/scarlet/commits/$sha/statuses?per_page=100"`. A pending request is queued. Only a verified success with the release version means shipped. Report a conflict or failure and check the corrected head before submitting again. Withdraw a pending request if approval is revoked. A changed revision needs its own verification and authorization. The Mac Studio coordinator alone combines approved requests, checks the integrated change, serializes release and verifies the public update. If offline, keep the queue intact.

Run `python3 scripts/release_conflicts.py` as soon as your edits take shape and again before queuing. It compares committed, staged and tracked changes with main and other open maintainer PRs. Stage new files first. Coordinate on reported collisions early. A warning never authorizes a merge or a change to another thread's work.

## Development

Always work from the latest `main` (the maintainer asked for this on 2026-11-28). Before reading the code to answer a question or plan a change, run `git fetch --prune origin` and check how far the checkout is behind `origin/main` (`git rev-list --count HEAD..origin/main`); if it is behind, read from `origin/main` (`git show origin/main:<path>`, or a fresh worktree) and say so, since a feature asked about may already be there (on 2026-11-29 a stale shared checkout hid a shipped Report a Problem). Before any code change, run `git fetch --prune origin` and make a fresh worktree on a new branch from `origin/main`; never edit in the shared checkout at the repository root, and never build on a stale local `main` or an old branch. Rebase onto `origin/main` before pushing, and check against the latest `main`, not the shared checkout. The shared checkout stays on `main`, with no uncommitted work, fast-forwarded to `origin/main` (`git pull --ff-only`) whenever no chat has work in it. If it is dirty or off `main`, don't build on it and don't discard it: tell the maintainer, and only with their go-ahead, once no running chat is using it, save its changes to a `wip/<checkout>-<date>` branch (untracked files too), reset it to `origin/main` (`git reset --hard origin/main && git clean -fd`) and run the package install; a dirty checkout blocks T3's auto-pull (on 2026-12-03 it had sat 1,924 commits behind since Nov 21). Once a PR merges, remove its worktree and delete its branch. `scripts/tidy-local-copies.sh` (try `--dry-run` first) removes worktrees and branches that are already in `origin/main`, have no unsaved changes, aren't in use and haven't moved in 3 hours; it never removes unsaved or unmerged work.

Starting a chat does not require opening Scarlet. Keep code work and automated tests headless until the task needs the native interface. For work on the installed release, reuse the regular Scarlet window.

Silence only the Scarlet instance under test. Leave system volume, output devices, and other apps’ audio unchanged. For screenshots, use a muted native background preview and capture only the requested window or panel. On Windows, use a separate, noninteractive desktop and a disposable WebView2 profile. Launch with `--mute-audio` and verify the flag on that instance’s running WebView2 process before testing or capturing. On Linux, run native UI tests on a private Xvfb display with isolated audio. Leave the user’s desktop, window focus, mouse, and keyboard untouched throughout.

To check how a clip sounds, run `pnpm hear <file>` (`tools/hear.mjs`: an audio or video file, `--from` and `--to` in seconds for a passage, `-q` for a question; the same on macOS, Windows and Linux). It plays the clip to a Gemini model through `agy`, behind a made-up spoken sentence the model has to repeat, and prints HEARD with what it heard, or DID NOT HEAR. Say a clip was listened to only when it printed HEARD, and quote what it heard, so the next chat can read it. Don't conclude that another chat did or didn't listen from what shows of its work: sound one model opened can read as unsupported to the next, which can't hear. Listen again instead. Ask open questions, since a listener told which flaw to expect tends to find it.

Share one native preview across chats. Before launching, check for a running dev or demo session in the checkout you need. Reuse it if it is idle and matches the requested mode. If another chat is using the preview, wait your turn. When a preview needs to be started, use `pnpm desktop:dev` for the real project library or `pnpm desktop:demo` for the isolated sample interview. Close a temporary preview you started and stop its dev command after verification, unless the user wants it left open for review.

The React code in `apps/web` is the embedded Tauri renderer. Vite is its development asset server, and `apps/server` is the headless engine. Neither is a user-facing way to launch Scarlet.

Use the shared native preview for uncommitted changes. Create a standalone review app when the task requires testing a packaged build or the editor asks for one. Give it a distinct name and bundle identifier.

Prefer hardware acceleration for local transcription and playback caching. Honor explicit hardware settings and keep a working CPU fallback. Verify device selection and word timings or playback correctness on a separate fixture when changing these paths.

Keep the interface mostly black, white, and gray. Use small color accents for branding, voice, and status. Use the project's own footage for thumbnails and avoid decorative background images.

Use the shared `PreferenceSelect` for dropdown fields throughout the renderer, including compact toolbar and review pickers.

## Interface design record

What the editor chose for each part of the interface is written in `docs/design/`, one file an area. They are part of these instructions and bind as this file does. Before changing, reviewing or answering a question about a part of the interface, read its file whole; when a change touches several areas, read each. Get the editor's approval before changing a layout, a label or a shortcut a file records. When a design changes, change its file, and add a new area as a new file listed here: this file holds only what every chat needs, and stays under 32 KB so every coding tool reads it whole (one of them stops reading at 32 KiB; `apps/server/src/codingInstructions.test.ts` checks the size and this list).

- `docs/design/look-and-feel.md`: the shades, type, links and motion the editor chose: the polish pass, the quiet touches, the look of the timeline and the player
- `docs/design/workspace.md`: the workspace's columns, the Needs review, Working and Done lists, a working edit's stages
- `docs/design/chat.md`: the conversation, the message box and its tags, the transcript column, marked frames, a request's block, the queue
- `docs/design/edit-card.md`: the card over the timeline for an edit, a call, a to-do or a suggestion: its rows, Before/After, Keep, Revise, Reject, Add, Done and their keys
- `docs/design/edits-column.md`: the rows of Needs review, Working and Done: what each says, moments, versions, rechecks, where a decided edit goes
- `docs/design/timeline.md`: ticks and clusters, zoom, undo, an open edit's band and handles, marking a stretch on the ruler and its close-up
- `docs/design/header-and-export.md`: the header over the chat, the ⋯ menu, the model button and selector, Media's dot, the Export sheet, YouTube
- `docs/design/media-and-notes.md`: the Media drawer's cards and Notes mode
- `docs/design/settings.md`: Settings' heading row and tabs, Models & accounts, All media, Import & Export
- `docs/design/styles.md`: Settings → Styles: the gallery, the style editor, its picture and list
- `docs/design/learnings.md`: rules Scarlet offers for a skill: the line in the chat and the Learnings card
- `docs/design/linked-computers.md`: linking computers, staying awake, offline computers and Reconnect, sending files, one skill everywhere, updating together
- `docs/design/first-run.md`: the first sign-in screen and the sample project
- `docs/design/report-a-problem.md`: where Report sits and what one press sends

Where two files differ, the later decision wins: the polish pass of 2026-11-28 (`look-and-feel.md`) and the Edits and conversations choices of 2026-12-04 (`workspace.md`) overrule older passages in the other files.

There is no Make shorts menu item or form (the editor removed it on 2026-11-21): editing a short follows the normal video editing workflow with a short as the output.

Use “edit” in the interface for a requested change and its conversation. Use “cut” only for an edit that removes footage. Footage Scarlet left out as it built the video from the pieces to keep is a cut too, with the footage to show for it: the engine reads it when the change is applied (`leftOutJoins`), and one Scarlet named no edit for reads “Cut”. Use “Cut” everywhere in the interface for cuts and cut footage (on timeline bands like “Cut · 3.0 s”, card headers, chat summaries, and drag readouts — never “Took out”, “Takes out”, “Take out”, “Removed”, or “Trimmed”), and “Put back” for footage restored to the video (never “Added”). A cut's hover note in the edits column joins “Cut” to what it took out with no dot (“Cut 5:13 – 6:17 · 1:04”, “Rejected cut 0:40 – 0:41 · 1.2 s”); dots stay before the later parts (the editor's decision, 2026-11-28, `cutParts`). The whole video is “the video”, never the edit, the working edit or the cut. Keep follow-up revisions in the same edit.

Use “model” in the interface for what the editor picks to run their requests, and “Scarlet” for who does the work: not “agent”, “assistant” or “AI”. The model picker in the chat header saves the model, effort and speed for this project across its versions. Settings → Models sets the default model for new projects. Each new project starts with that model and remembers its own selection. Changing the default leaves existing projects alone. In Project settings the one field in view is the name: the frame rate, aspect and resolution match the footage and are folded behind a More options line that says what they are ("16:9 · 1920×1080 · 30 fps"; the editor's decision, 2026-11-28). Claude Code and Codex go by those names wherever they are listed, and signing in to either is “Sign in with …”.

Apply requested edits to the working timeline. Keep review and follow-up replies in their edit thread. “File this thread” files the entire thread. Each timeline marker and inline chat link previews an individual edit on the full project timeline.

## Changelog

`CHANGELOG.md` plus the standalone files in `changelog/` are what the editor reads in Settings › Updates. When a change alters what the editor sees or can do, add one standalone file `changelog/YYYY-MM-DD-<short-slug>.md` (do not edit `CHANGELOG.md` directly in PRs, so concurrent PRs never conflict on the changelog). Put today's date heading (`## December 5, 2026`) and one plain sentence for the change in the editor's words, with no file names or internals. Leave out tests, builds and tooling. Keep a line's words once written: the updater finds what an update brings by the lines this build doesn't have.

## AI editing agents

When the maintainer points out a bad edit, treat the example as feedback for future videos by default. Check what the model saw, keep the maintainer’s personal preferences in their own skill, and give Scarlet general tools for any missing evidence. Change the example project itself only when asked.

Read `docs/AI-AGENTS.md` before changing the prompt, skills, MCP tools, perception, agent hosts or editor preferences. Use [the skill and tool ownership guide](docs/skills-and-tools.md) to decide where new behavior belongs and how to test it.

When the editor reports a mistake in a dialogue cut, or before any change to how Scarlet cuts dialogue, follow `evals/DIALOGUE.md`: read the history of every earlier report and fix first, add the mistake to the ledger with a check, and ship only when every free check passes. A change to what the model reads (a skill, the prompt, a tool's description or result) also ships with its dialogue scorecard beside main's, on the recordings that have a published video: the editor asked for every dialogue cut change to be measured against it (2026-11-18). That standard run is two passes a recording with Gemini 4 Neon at medium effort (`gemini:gemini-4-neon:medium`, the default for evals and benchmarks since 2026-11-22); say what it cost. Ask before starting any larger run of model passes.

- The model makes editorial decisions, the harness (Claude Code, Codex) runs the agent loop, and Scarlet measures the footage, applies edits safely and gives the editor control. Keep them separate so a better model or harness improves Scarlet without changes here.
- Speed is measured from the editor's request to a moment they can judge. Keep tools fast and cached, and render only what changed.
- Only creative decisions reach the editor. Anything they'd have to do by hand is a missing tool or measurement.
- Code may notice anything; it overrides the model only for safety. This holds for everything the model does in Scarlet, not only dialogue. Scarlet's code measures and reports whatever helps the model, and refuses, holds, moves or replaces what the model asked only to keep the edit intact, to keep the editor's own decisions, or to prevent damage nobody would choose (a word cut while it sounds). Taste goes in a skill, how Scarlet works with the editor goes in a setting, a tool's default is the stock skill's with an argument to do otherwise, and a rule written for one model's habit reports instead of blocking. A change that takes out such a rule ships when quality holds. The full rule, its three tests and its history: `docs/AI-AGENTS.md` rule 5 (the editor's decision, 2026-11-21).
- Leave decisions to the model and avoid hardcoded heuristics. The editor gets creative choices and the cuts or edits the model isn't confident about, where a mistake is likely; the model decides which, from Scarlet's measurements. Scarlet's code doesn't flag, stage or decide by a fixed threshold, except to keep an edit safe. A skill can state a specific rule ("a kept silence of 2 s or more goes to review"): skills are the editor's to customize, so a rule there is their decision, and the model follows it. So: the model decides, Scarlet's code measures and keeps edits safe, and a skill holds taste and rules. Scarlet may hand a cut back to the model with a measurement; it doesn't send one to the editor or write the editor's note.
- Give the model everything the task needs: the editor's words as said, where they were looking, notes, the thread and preferences. When it errs, look for missing context before adding an instruction.
- Write for the next model: no fixed pipelines, instructions only for observed failures, and prune rules after each model upgrade.
- The engine builds the one prompt every host uses (`GET /api/tasks/:id/prompt`). Don't build prompts in a host.
- Tools return evidence. When Scarlet overrides the model for safety or because of an editor setting, it reports each override with its evidence. No hidden modes.
- Shape tools to what the harness delivers (`packages/shared/src/capabilities.ts`); never ask the model to judge its own abilities.
- Put tool mechanics in tool descriptions, taste in skills and Scarlet's contract in `SCARLET_INTRO`, each stated once.
- Measure changes that could affect a cut with `evals/`, using Gemini 4 Neon at medium effort (`gemini:gemini-4-neon:medium`) for evals and benchmarks unless asked otherwise. Never commit user media, transcripts or results.
