<p align="center">
  <img src="apps/desktop/src-tauri/icons/128x128.png" width="72" height="72" alt="Scarlet icon">
</p>

<h1 align="center">Scarlet</h1>

<p align="center">
  <strong>The open-source AI video editor that does the tedious part.</strong><br>
  Native desktop app for macOS, Windows, and Linux. Ask Scarlet to cut retakes, sync cameras, balance voices, add graphics, or turn a long video into shorts. Your original footage stays untouched.
</p>

<p align="center">
  <a href="https://forwardfuture.com/scarlet">Scarlet website</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Forward-Future/scarlet/releases/latest"><strong>Download for macOS, Windows &amp; Ubuntu</strong></a>
  &nbsp;·&nbsp;
  <a href="#what-scarlet-can-do">Features</a>
  &nbsp;·&nbsp;
  <a href="#editing-skills--learnings">Editing skills</a>
  &nbsp;·&nbsp;
  <a href="#export-nle-handoff--youtube">Export</a>
</p>

<p align="center">
  <img src="assets/scarlet-workspace.png" width="100%" alt="Scarlet's workspace showing the unified Edits and conversations panel on the left with footage thumbnails under Needs review, Working, and Done, and the video player with an open edit review card and docked timeline on the right.">
</p>

---

> “Keep the laugh, cut the false start, and bring up the chart when I say ‘three things.’”

Scarlet edits a cut list and leaves the source files alone. Play each change against the original, move an edge by a frame, or reply to just one edit with “Leave the chart up until I finish the sentence.”

## How it works

1. **Try a sample or sign in.** Select **Try a sample project** to review four cuts in a 44-second NASA clip without signing in. **Edit my own footage** starts a separate project. Connect a [model](#models--accounts) to request new edits.
2. **Add footage.** Drop in videos, audio, images, or folders, or choose files from Google Drive or a linked computer. Send your first request while files transfer. Scarlet queues it until they arrive.
3. **Describe the edit.** Type, dictate, or pick a [skill](#editing-skills--learnings) with `/`. Try `/dialogue-pass` to clean up speech or `/podcast` to edit a whole interview.
4. **Review and export.** Play the moments in **Needs review**, keep or revise the changes, then [export](#export-nle-handoff--youtube) a video, captions, or a timeline for another editor. You can also publish to YouTube.

---

## What Scarlet can do

### Footage and notes

- **Google Drive** · Give Scarlet [read-only access](docs/privacy.md#google-drive) in **Settings → Connectors**. In **New project** or **Media**, browse recent files, search by name, or paste a file link. The computer holding the project downloads the originals directly. [Google sign-in setup for source builds →](docs/development.md#google-drive-connector)
- **Media** · Choose one audio track or mix them all. Pause and resume preparation or re-transcribe individual clips. The Media button shows transfer and render progress while you edit.
- **Notes mode** · Open a raw clip in Media and type or dictate time-stamped notes as you watch. Scarlet saves them on the file and reads them on later requests. Choose **Edit now instead** to act on a note immediately.
- **Transcript** · Open **⋯ → Transcript** to follow playback, search for a phrase, or jump to a word. Select a passage and choose **Ask about this** to target just those words.

### Conversational editing

- **Voice and text** · Hold **V** to dictate for as long as you like. Release it to review before sending. Start with an empty message and no selection to include the current playback time, or say another time. Press **Tab** to edit a suggested follow-up, or turn off **Prompt suggestions** in **Settings → General**.
- **Frames and ranges** · Pause on a frame, drag across the timeline ruler, or press **M** to draw, box, or point at something in the picture. Your marks go with the next message.
- **Attachments** · Drop or paste images, audio, video, color LUTs, or a brand-guide PDF into chat. Paste timed SubRip (`.srt`) text to add an editable caption track.
- **Parallel work** · Revise different edits at once, or ask for captions and music together. Conflicting changes wait their turn. Edit or remove a queued message, stop a single request, or change **Settings → Advanced → Requests at once**.
- **Live playback** · Keep watching while Scarlet applies changes elsewhere in the video. Scarlet asks before pausing for a change to the moment you're watching or to settings for the whole video.

### Review with confidence

<p align="center">
  <img src="assets/scarlet-cut-review.png" width="100%" alt="Scarlet cut review showing Needs review on the left, the video player with an open cut card, Before and After toggle, and docked timeline in the center, and the searchable Transcript panel on the right.">
</p>

| In Edits and conversations | What you'll find |
| --- | --- |
| **Needs review** | Judgment calls, questions, and to-dos. Choose **Less**, **Balanced**, or **More** under **Settings → General → Checking with you**. |
| **Working** | Active and queued requests. Open one to see its stages, elapsed time, and what each model is doing. Completed stages stay under **Progress**. |
| **Done** | Edits Scarlet applied and decisions you made, in timeline order. Reopen an applied or kept edit to revise or reject it. |

- **Before and after** · Select an edit to play it. Press `\` to switch between versions. A cut shows the original phrase, the removed words, and what remains. **Review** says what to check. A **Move** highlights footage in its new spot.
- **One conversation per edit** · Use an edit's conversation button to reply about that change. Expand **Original request** for context.
- **Linked changes** · Keep or reject a graphic and its camera move together, or a transition and its sound. You can also review and undo several camera moves as a group.
- **Final review** · Scarlet checks for clipped or repeated words, framing jumps, unreadable screenshots, and graphics that clash with your style. Concerns go to **Needs review**. Scarlet tells you when it couldn't verify playback.
- **Frame-by-frame adjustments** · Drag up while scrubbing for a magnified filmstrip and waveform. Drag an edge to adjust a cut, caption, B-roll clip, graphic, zoom, music dip, or J/L cut. If the edge is locked, hover to see why. Undo trims and review decisions with **⌘Z** or **Ctrl+Z**.
- **Playback and shortcuts** · Switch speeds, mute playback without changing the mix, or go full screen. **Settings → Shortcuts** saves presets for J/K/L playback, frame stepping, jump-back time, and sending messages. Choose which key to hold to move an edge ten frames, drag without snapping, or add a time or range to a message.

### Sound, sync, and playback

- **Local transcription** · Whisper large-v3-turbo downloads on first use. Scarlet refines word timing in English and Spanish, detects fillers, and can tell which pauses fall between sentences. [Other options](docs/transcription-models.md) include CrisperWhisper 2.0, custom local models, and OpenAI Whisper in the cloud.
- **Sync and mix** · Sync cameras and microphones, check lip sync, clean up speech, smooth joins with crossfades, and duck music under dialogue. Scarlet can estimate sync for a silent screen recording when its camera preview matches near both ends.
- **Loudness** · Ask “How loud is the finished mix, and which moment is loudest?” to check levels before exporting.
- **Responsive previews** · Scarlet renders just the changed sections, reuses cached footage, and prepares the part you're watching first. Background previews pause when memory runs low. On Apple silicon, the [native renderer](docs/native-video-renderer.md) can accelerate previews and 4K exports and copy eligible H.264 footage without re-encoding it.

### B-roll, graphics, and color

- **Find real visuals** · Scarlet can pull full-resolution stills from recordings, capture web pages at 8K, search Wikipedia and Wikimedia Commons for images, and find clips in public videos. Review the sources and available license details for visuals Scarlet finds online in **Needs review**. Use **Show source** on web B-roll to inspect the captured page or clip.
- **Generate artwork** · With Gemini signed in, use Nano Banana to create illustrations and transparent overlays or edit a reference frame. Choose a generator or turn it off under **Settings → Models & accounts → Image generation**.
- **Motion graphics** · Combine split screens, floating cards, captions, and animated overlays with camera moves. Scarlet reads on-screen text, tracks faces, and checks that graphics leave room for the speaker's hands and microphone. Animate zooms, pans, crops, rotation, and masks with keyframes and easing.
- **Reusable styles** · Preview captions, HTML motion graphics, intros, outros, stings, transitions, sound effects, and color looks in **Settings → Styles**. Customize a preset in chat, save a graphic from an edit, or import a `.json`, `.md`, `.yaml`, `.pdf`, or `.cube` file. Set a default, mention `@name` in chat or a skill, or export a `.style.json` file.
- **Color** · Scarlet converts footage tagged with Sony S-Log, Apple Log, Panasonic V-Log, Canon Log, Nikon N-Log, Fujifilm F-Log, ARRI LogC, or DJI D-Log. It maps HLG phone footage for standard displays. HDR previews and **Original quality** exports preserve HDR looks. Ask for a look like “warmer and softer” or import a `.cube` or `.3dl` LUT and reuse it from `/`.
- **Transitions** · Preview dissolves, dips, pushes, wipes, whip pans, zooms, light leaks, film burns, and more on your footage in **⋯ → Transitions**. Import custom packs with alpha video, overlays, or luma mattes.
- **Mixes** · Create a vertical Short or a square cut alongside a widescreen video. Each mix has its own timeline, chat, aspect ratio, and resolution, with shared footage, transcripts, and styles. Choose 16:9, 9:16, 1:1, 4:5, or custom dimensions. Open a new mix directly from the conversation that created it.

### Models & accounts

Sign in to **Claude Code**, **Codex**, or **Gemini** with an existing plan. **Settings → Models & accounts** also supports **Ollama**, **LM Studio**, **OpenRouter**, and custom Anthropic-compatible endpoints through Claude Code. Choose a model that supports tools.

- **OpenCode** · Install the [OpenCode CLI](https://opencode.ai/docs/), run `opencode auth login` in a terminal if your provider requires it, then select **Refresh models** in Scarlet. Pick an OpenCode model that supports tools. It runs directly without Claude Code.
- **Project defaults** · Search and favorite models, check available plan limits, and set a default for new projects. Each project remembers its own model, thinking effort, and speed where supported.
- **Task models** · Assign a different model to **Motion graphics** or a task you define. Choose **Hearing**, **Vision**, and **Image generation** separately. If your main model can't hear or watch a cut, a helper can check it. Vision can also review time-stamped frames with matching sound.
- **Account recovery** · If you hit a limit or need to sign in again, retry or resume just that request with another available model. Under **Providers**, switch accounts or use **Update all** when multiple updates are available.
- **Usage** · **Settings → Usage** combines token counts from available linked computers. Filter by computer to see its daily totals and breakdowns by project, provider, and model.

In Settings, press **⌘F** on Mac or **Ctrl+F** on Windows and Linux to find a setting or shortcut and jump straight to it.

### Projects and linked computers

- **Library** · Browse active or archived projects in a grid or list, check format and disk use, and restore deleted projects from Trash for 30 days. Scarlet compresses older motion graphics without losing quality and clears old previews as the cache grows. In **Settings → Usage**, clear caches, move the library, or switch libraries.
- **Media storage** · In **Settings → Media**, choose automatic storage, leave originals in place, or copy them into the library. Add video folders and browse **All media** by computer and project. Scarlet rechecks missing recordings when a drive reconnects. Use **Locate file** if you moved one.
- **Work from another computer** · Sign in to the same Tailscale account on each computer under **Settings → Linked computers**. Choose **Work from** when creating a project, open or move existing projects across computers, and sync skills, styles, LUTs, and transitions. Keep a computer awake, reconnect when it goes offline, or update linked computers together.
- **Bring files here** · Choose **From another computer** in **New project** or **Media** to copy videos into a local project. Pause, resume, retry, or cancel transfers. Scarlet reuses matching files already at the destination. To import from Drive remotely, use the same Tailscale account and enable **Allow imports from linked computers** on the project computer.
- **Recovery** · Interrupted edits, transcriptions, downloads, file transfers, and YouTube uploads can resume after a restart. Scarlet also keeps [verified backups of the library database](docs/development.md#recover-a-damaged-library) when space permits. Back up your original footage separately.

<details>
<summary>Connect tagged computers or other accounts on the same Tailscale network</summary>

- **Tagged computers or other Tailscale accounts** can connect with your approval on the same Tailscale network. Quit Scarlet and restart it on both computers with `SCARLET_NET_ALLOW_TAILNET_PEERS=1` in the environment. Only the exact value `1` turns on discovery. In **Settings → Linked computers**, compare the other computer’s Tailscale ID with the ID shown on that computer, then approve it. Repeat on the other computer. Approving a computer lets it open and edit your projects. A computer name alone is not proof of identity. You can revoke access there at any time.
  - On macOS, run `open --env SCARLET_NET_ALLOW_TAILNET_PEERS=1 -a Scarlet` after quitting. On Linux, run `SCARLET_NET_ALLOW_TAILNET_PEERS=1 scarlet`. On Windows, set the variable before launching Scarlet.
  - Restrict Tailscale grants for TCP port `43872` to the participating Scarlet devices. Each app uses its own `scarlet-*` identity in Tailscale. Apply tags and grants to that identity. Computers shared from another network are excluded.

</details>

---

## Editing skills & learnings

<p align="center">
  <img src="assets/scarlet-skills.png" width="100%" alt="Settings → Skills showing Scarlet's sidebar navigation and categorized editable Markdown editing workflows.">
</p>

Type `/` in the message box to run a skill or select a saved LUT. New editors can start with **Try a skill** above the message box. In **Settings → Skills**, star favorites, edit the Markdown instructions, or write a skill that calls other skills and adds your own preferences. You can review earlier versions and restore one. [Browse all skills →](skills/README.md)

**Full video workflows**

| Skill | What it does |
| --- | --- |
| `/talking-head` | Cleans up dialogue, balances voice levels, frames screen demos, and adds punch-ins, B-roll, and graphics. |
| `/podcast` | Syncs cameras and microphones, balances speakers, switches angles with J and L cuts, and adds speaker names. |
| `/tutorial` | Keeps the steps easy to follow, speeds through waits, and zooms in on the relevant window or code. |
| `/product-demo` | Shows the main benefit early, frames the product in use, times reveals to music, and adds an end card. |
| `/vlog` | Weaves narration, location sound, music, and B-roll together and matches color across locations. |
| `/video-essay` | Builds a story from narration, interviews, archival footage, on-screen evidence, and chapter cards. |
| `/short` | Makes a vertical Short, Reel, or TikTok from raw footage or a longer video, with a hook and captions clear of platform controls. |
| `/highlight-reel` | Selects key shots and soundbites, cuts them to the beat, matches color, and adds titles. |
| `/commentary` | Cuts quiet stretches, keeps reactions, balances both audio sources, and switches between picture-in-picture and full screen. |

**Story & pacing**

| Skill | What it does |
| --- | --- |
| `/dialogue-pass` | Removes false starts, repeated takes, distracting fillers, and dead air while preserving the speaker's pace and flagging judgment calls. |
| `/tighten-pauses-here` | Focuses pause tightening on a selected passage or around the playhead. |
| `/fit-length` | Trims the edit down to a target runtime, cutting the least essential passages first. |
| `/hook` | Suggests the strongest later moment as a cold open at the start for you to keep or swap. |
| `/sponsor-segue` | Finds a sponsor segue recorded out of order (such as after the outro) and moves it into the most organic spot in the first half leading into the sponsor integration. |
| `/clips` | Finds the most clippable 15–90 second moments in a finished video and turns each one into its own mix with burned-in captions, leaving your main edit untouched. |
| `/multi-cam` | Syncs multiple cameras and mics, matches speakers to angles, and switches shots naturally. |
| `/split-edits` | Adds J and L cuts so the next voice leads into its shot or a line carries over the listener. |
| `/speed-through-waits` | Speeds through installs, builds, and loading screens while keeping tracks synced and speech at normal speed. |

**Sound**

| Skill | What it does |
| --- | --- |
| `/clean-up-audio` | Removes hiss, hum, fan noise, rumble, and room echo while keeping voices natural. |
| `/even-levels` | Keeps every voice at a steady level and hits the platform's loudness target. |
| `/music-under-speech` | Dips music under every word and swells it back up in pauses and gaps. |

**Picture, captions & graphics**

| Skill | What it does |
| --- | --- |
| `/frame-screen` | Zooms screen recordings onto the active window or text being read, keeping camera insets clear. |
| `/punch-in` | Cuts between wide and tight framing on jump cuts and key lines using local face tracking. |
| `/add-captions` | Builds clean, readable captions timed to retained speech using your active style. |
| `/motion-graphics` | Generates full-screen explainers, split-screen graphics, floating props, lower thirds, and callouts from HTML/CSS/JS rendered locally at full project resolution. |
| `/b-roll` | Plans visuals as to-dos. Choose **Add** to build one from footage, photos, web sources, or graphics. |
| `/find-sources` | Opt-in pass that captures supplied links directly without searching, looks up unlinked cited posts, tweets, articles, or papers on the live web, and flags web-found sources for your review. |
| `/color-match` | Evens out exposure, white balance, and contrast across cameras, or applies your style's color look. |
| `/transitions` | Adds dissolves, dips, and pushes only where time, place, or chapter changes, in one consistent style. |

Scarlet also ships with an example end-to-end talking-head workflow (`/matt-talking-head`, installed switched off) showing how to chain and customize built-in skills into a personal editing style.

### Save and share your editing preferences

- **Learnings** · Scarlet can suggest rules from your feedback or patterns in the edits you keep and reject. Open **⋯ → Learnings** to see the examples, adjust the wording, and choose a skill. Only approved rules change a skill. In **Settings → General**, turn off automatic suggestions under **Learnings** or customize Scarlet's replies under **Talking to you**.
- **Learn from videos (alpha)** · Enable this in **Settings → Advanced → Alpha features**. From **Skills** or **Styles**, give Scarlet reference videos or links to draft a style and a matching skill. Review both before saving.
- **Shareable kits** · In **Settings → General → Import & Export**, save skills, styles, transitions, LUTs, and preferences in a `.scarlet-kit` file. Scarlet includes the skills your selections call. Preview differences before importing, choose what to keep or replace, and undo individual changes later. Projects, accounts, hardware settings, and shortcuts stay out of the kit.

---

## Export, NLE handoff & YouTube

Open **⋯ → Export**. Choose **Continue editing** to leave a file export running in the background. Each file tab shows its last export and indicates when it came from an earlier version.

- **Video** · Export an MP4 of the whole video or a custom range at project size or a smaller resolution. Compare estimated file sizes for **Compressed**, **High** (hardware-accelerated), and **Original quality** as you change the range or resolution.
- **Captions** · Choose a caption track and export SubRip (`.srt`) or WebVTT (`.vtt`) for the whole video or a range.
- **Timeline** · Save a handoff folder with FCPXML for DaVinci Resolve or Final Cut Pro, OpenTimelineIO (`.otio`) for Premiere Pro 26.5+, copies of the footage used, caption files, and notes on what carries over. Under **Audio options**, select **Include processed audio** for separate WAV files of the final mix and each audible track, all aligned to the start of the timeline. Only the final mix includes master effects.
- **YouTube** · Connect a channel in **Settings → Models & accounts**. On the project computer, upload with chapters generated from the finished video. Uploads default to **Private**. You can choose **Unlisted** or **Public**, follow progress, or cancel from Export.

**Exporting from a linked computer** · Video saves on the project computer by default. Choose **This device** before exporting or **Get file** afterward to copy the finished video without rendering again. If the connection drops, choose **Resume automatically** to keep the same settings and destination. Captions and timeline folders save on this device.

---

## Run from source

Scarlet is in active early development and builds on **macOS 13+** (Apple Silicon or Intel), **Windows x64**, and **Ubuntu 24.04 x86-64**. [Community source builds](docs/development.md#arch-linux-x86-64-and-aarch64) also support Arch Linux, Omarchy and ARM64 Linux, including Asahi.

Install Git, Node.js 22 or 24, pnpm 12.16.1, Rust, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). On Ubuntu, install the [desktop build and playback dependencies](docs/development.md#ubuntu-2404-x86-64) first.

```sh
git clone https://github.com/Forward-Future/scarlet.git
cd scarlet
pnpm install --frozen-lockfile
pnpm build
```

**Try the sample interview** in an isolated project with a simulated agent.

```sh
pnpm desktop:demo
```

To **edit your own footage**, install CMake, then fetch the pinned media tools, build local Whisper support, and start the desktop app.

```sh
pnpm desktop:ffmpeg
pnpm desktop:chrome
node apps/desktop/scripts/build-whisper.mjs
pnpm desktop:dev
```

### Desktop engine and external MCP clients

Scarlet is a native Tauri 2 desktop app built on a Rust shell, a local Node + SQLite engine, FFmpeg, and bundled headless Chrome.

- **External clients** · Configure `scarlet-engine mcp` or `pnpm mcp` as a stdio MCP server in Antigravity, Cursor, Claude Desktop, or another MCP client. It connects to the running desktop app and follows the latest project by default.
- **Media imports** · External tools can request local files with `media_import` and wait for files or transcripts with `media_wait`. Approve one file or a specific folder for that project. Subfolders need separate approval. Revoke access in **Settings → Media**.
- **Headless engine** · After building, run `pnpm --filter @scarlet/server start` for the API and render workers.

See the [development guide](docs/development.md) for testing, packaging installers, diagnostics, and remote engine configuration.

---

## Privacy & telemetry

- **Local by default** · The project computer stores your media, transcripts, edits, previews, and renders. Local transcription runs there too. Switch transcription providers in **Settings → Media → Speech transcription**.
- **Model providers** · The models you use for editing, hearing, vision, and image generation receive the context they need, which can include your words, transcript excerpts, audio, video, and reference images.
- **Google services** · Drive imports are read-only. Your Google sign-in keys stay encrypted on the computer you connected. You decide when to publish to YouTube. [Privacy policy →](docs/privacy.md)
- **Usage reports** · Packaged releases send anonymous usage, review decisions, and task and export outcomes to PostHog by default. Reports exclude media, transcripts, prompts, project names, file paths, and error text. Turn off **Send usage reports** in **Settings → About** to delete the anonymous ID, or set `SCARLET_TELEMETRY_ENABLED=false` before launching. Scarlet also disables the built-in telemetry of the agent tools, headless Chrome, and local speech model it starts. [Telemetry details →](docs/telemetry.md)

---

## Contributing & documentation

Choose **⋯ → Report a problem** or press **⌘⇧B** on Mac or **Ctrl+Shift+B** on Windows and Linux. If work stalls, you can open the same form without stopping it. Uncheck **Include diagnostic logs** to leave them out. **Report this problem** under an error sends immediately. [What a problem report includes →](docs/telemetry.md#problem-reports)

Bug reports and pull requests are welcome. For public bug reports, include your operating system, steps to reproduce, and what you expected to see or hear. Use generated media or a sample project to keep your footage private.

- [Open an issue](https://github.com/Forward-Future/scarlet/issues) · [Contributing guide](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Security](SECURITY.md)
- **Building & testing** · [Development guide](docs/development.md) · [Editor performance benchmarks](docs/editor-performance.md)
- **How agents edit** · [How Scarlet works with AI agents](docs/AI-AGENTS.md) · [Skill & tool ownership](docs/skills-and-tools.md) · [Editing evaluations](evals/README.md)
- **Models & privacy** · [Transcription models](docs/transcription-models.md) · [Privacy policy](docs/privacy.md) · [Telemetry](docs/telemetry.md)

## License

Scarlet is [MIT-licensed](LICENSE). It includes workflows adapted from Alex’s DaVinci editing skills, © 2026 Alex (@The_Alex) and Forward Future ([license](apps/desktop/src-tauri/licenses/alex-editing-skills.txt)). Acoustic filler detection uses [Uhm by Desert Ant Labs](https://desertant.com/).
