<p align="center">
  <img src="apps/desktop/src-tauri/icons/128x128.png" width="72" height="72" alt="Scarlet icon">
</p>

<h1 align="center">Scarlet</h1>

<p align="center">
  <strong>The open-source AI video editor that does the tedious part.</strong><br>
  Native desktop app for macOS, Windows, and Linux. Scarlet handles the ums, dead air, retakes, framing, and captions in seconds—so you can focus on the creative calls. Your original footage stays untouched.
</p>

<p align="center">
  <a href="https://github.com/Forward-Future/scarlet/releases/latest"><strong>Download for macOS, Windows &amp; Ubuntu</strong></a>
  &nbsp;·&nbsp;
  <a href="#editing-skills--learnings">Editing Skills</a>
</p>

<p align="center">
  <img src="assets/scarlet-workspace.png" width="100%" alt="Scarlet's three-column workspace: the chat with Scarlet on the left, the Needs review and Safe edits column in the middle, and the video player with an open cut review card and timeline on the right.">
</p>

---

Most of video editing isn't creative. It's scrubbing for false starts, nudging pauses, cutting the same "um" for the fortieth time, syncing cameras, and timing captions.

Scarlet is built around a simple split: **AI agents edit the cut list, Scarlet renders only the seconds that changed, and you make the creative calls.**

> “Tighten the pause before ‘three things.’ Let me hear it both ways.”

---

## How it works

1. **Sign in—or try a sample first.** Connect your existing **Claude Code**, **Codex**, or **Gemini** plan right from the welcome screen (or use local/hosted models via **Ollama**, **LM Studio**, **OpenRouter**, or your own Anthropic-compatible endpoint). Not ready to import footage? Click **Try a sample project** on the sign-in screen to explore a real transcribed and edited clip right away.
2. **Import your footage.** Create a project and drop in video, separate audio, still images, entire folders, or a media URL. Start asking for edits while transcripts and previews prepare in the background.
3. **Ask for edits naturally.** Type a request, talk to Scarlet by voice, run a built-in `/` skill (such as `/dialogue-pass`), or point at a specific moment by pausing, dragging a range on the ruler, highlighting words in the transcript, or drawing directly on a frame.
4. **Review and export.** Keep routine edits in one click, inspect judgment calls with instant Before/After playback, fine-tune edges on the timeline, then export MP4, captions, a handoff folder for your NLE, or publish straight to YouTube.

---

## What Scarlet can do

### Fast, conversational editing

- **Instant partial rendering:** Scarlet only re-renders the few seconds around a change and stitches the rest from cache, so playback stays responsive even on hour-long recordings.
- **Voice or text, whole video or exact moment:** Dictate requests with no time limit—your spoken words land in the message box so you can review them before sending. Target the whole video, a paused frame, a timeline range, or highlighted words in the transcript.
- **Draw on frames & attach files:** Sketch, box, or point on any paused video frame so Scarlet sees exactly which part of the picture you mean. You can also drag or paste images (with inline previews), audio, video, LUTs (`.cube`/`.3dl`), or brand-guide PDFs onto the message box, or paste timed `.srt` text directly into chat to import an editable caption track.
- **Notes mode on raw footage:** Open any raw file in **Notes mode** to watch footage and type or dictate timestamped notes as you go without editing anything—Scarlet reads your notes automatically whenever you ask for an edit.
- **Work on several edits at once—or steer mid-edit:** Send multiple cuts or edits back for revision in parallel while whole-video requests queue cleanly behind them, or press **Steer** on a queued message to send your latest direction into the active edit right away.

### Review with confidence

<p align="center">
  <img src="assets/scarlet-cut-review.png" width="100%" alt="Scarlet cut review showing the Needs review edits list on the left, an open filler-word cut card with Before and After controls above the timeline in the center, and the searchable Transcript panel on the right.">
</p>

- **Three-column review workspace:** Chat on the left, **Needs review** in the middle, and the player and timeline on the right. Prefer the earlier two-column view? Turn on **Classic workspace layout** anytime in **Settings → General**.
- **Safe edits out of your way:** Routine cuts and edits are grouped by type with plain-English summaries under **Safe edits**. Keep a whole group in one click, or open it to step through and keep or reject edits one by one as the timeline glides to each spot.
- **Judgment calls pinned for you:** Anything Scarlet isn't sure about waits at the top of **Needs review**. Choose which kinds of cut Scarlet asks you about under **Settings → General → Checking with you** (`Less`, `Balanced`, or `More`).
- **Instant Before / After & cut transcripts:** Flip between the original footage and the new join on any open edit card, and view struck-through removed words in context.
- **Searchable Transcript panel:** Open **Transcript** alongside the player to read along, search spoken phrases, click any word to jump the playhead, or select words to ask Scarlet to change that exact passage.
- **Direct timeline fine-tuning:** Drag up while scrubbing the timeline for frame-by-frame precision with a magnified thumbnail strip and zoomed waveform lens, or drag the left or right edge of any open cut or timed edit (captions, B-roll, graphics, zooms, reframes, music dips, or J/L splits) with a live frame and word readout.
- **Non-destructive history & full-screen preview:** Every edit saves a new timeline version, so undo works across keeps, rejections, and revisions. Watch distraction-free in full screen, and customize keyboard controls—including classic J/K/L shuttle playback—in **Settings → Shortcuts**.

### Bring your own AI—and match models to tasks

- **Use the subscription you already pay for:** Sign in to **Claude Code**, **Codex**, or **Gemini** in **Settings → General**. Scarlet runs your agent locally over MCP with no separate AI billing or terminal setup.
- **Local & custom model providers:** Connect **Ollama**, **LM Studio**, or **OpenRouter** models in **Settings → Models** (run through Claude Code) once you have tool-capable models ready. A **Custom endpoint** takes any server or proxy that speaks Anthropic’s API (a company gateway, LiteLLM, a self-hosted router): give its address and, if it needs one, a key.
- **Task models (`Settings → Models`):** Assign a specific model to each kind of work—such as Cutting, Motion graphics, or your own custom tasks—and let your chat model hand that work off automatically.
- **Listening model (`Settings → Models`):** When editing with a model that can't hear audio, let a hearing model (such as Gemini) automatically listen to cuts to catch stumbles and clipped words that transcripts miss.

### Styles, captions, motion graphics & formats

- **Reusable Styles (`Settings → Styles`):** Define your visual and audio style once—covering **captions, lower thirds, callout boxes, motion graphics, transitions, sound effects** (with a built-in starter library), and **camera color looks** (including `.cube` and `.3dl` LUTs). Start from built-in presets, refine them in chat, import `.json`, `.md`, `.yaml`, `.pdf`, or `.cube` files, export `.style.json`, set a Default style, or type `@name` in chat or skills.
- **Automatic camera Log color & reusable LUTs:** Footage shot in camera Log profiles (Sony S-Log, Apple Log, Panasonic V-Log, Canon Log, Nikon N-Log, Fujifilm F-Log, ARRI LogC, and DJI D-Log) displays and exports in normal color automatically. Ask Scarlet in plain words for a color look (like *"warmer and softer"* or *"faded film"*) to generate and preview a `.cube` LUT on your footage, or drop any `.cube` or `.3dl` file into chat to save it across every project and apply it from `/`.
- **Keyframed motion & any aspect ratio:** Animate smooth zooms, pans, crops, rotation, and masks with custom easing. Switch between **16:9**, **9:16**, **1:1**, **4:5**, or custom dimensions at 720p, 1080p, 1440p, 4K, and up while keeping your resolution intact.
- **Mixes:** Spin off separate edits inside one project—such as a 9:16 Short or standalone social clips from a widescreen main video—each with its own shape, resolution, timeline, and chat, while footage, transcripts, and styles stay shared and Scarlet can check your other mixes on demand.
- **Transitions & custom packs:** Open **Transitions** from the `⋯` menu to preview built-in transitions live on your footage—including dissolve, dip, push, slide, whip pan, smooth zoom, blur dissolve, light leak, film burn, diagonal wipe, and whip spin—or import custom video transition packs (`.mov` alpha swipes, `.mp4` light leaks and film burns, or luma mattes) to use across projects and in AI prompts.

### Local media perception & cut safety

So your agent edits from real measurements instead of guesswork, Scarlet analyzes your footage locally:

- **Verbatim local transcription & word alignment:** Uses bundled **Whisper large-v3-turbo** out of the box (downloaded on first use), refined with local forced alignment (English and Spanish) and acoustic filler detection. Also supports optional **CrisperWhisper 2.0**, custom local models/adapters, or OpenAI Whisper (cloud).
- **Audio & join safety:** Room-tone awareness for noisy rooms, multi-track voice selection, audio crossfades, and safety gates that prevent cuts inside spoken words.
- **Visual intelligence:** Local OCR reads on-screen text and matches it to spoken narration; local face tracking follows faces and gaze for punch-ins and multi-camera angle switching; screen-motion detection keeps screen recordings crisp.

---

## Editing skills & learnings

<p align="center">
  <img src="assets/scarlet-skills.png" width="100%" alt="Settings → Skills listing Scarlet's editable Markdown editing workflows by category.">
</p>

Type `/` in the message box to run one of Scarlet's built-in skills—star favorites to pin them to the top, or pick saved LUTs from the same list. Every skill is an editable Markdown file shared across your projects in **Settings → Skills**—customize shipped guides, build your own editing style on top of them, or turn any edit you liked into a reusable skill. [Browse all skills →](skills/README.md)

**Story & pacing**

| Skill | What it does |
| --- | --- |
| `/dialogue-pass` | First cut: removes false starts, repeated takes, filler words, and dead air while preserving pacing and flagging judgment calls. |
| `/tighten-pauses-here` | Focuses pause tightening on a selected passage or around the playhead. |
| `/fit-length` | Trims the edit down to a target runtime, cutting the least essential passages first. |
| `/hook` | Suggests the strongest later moment as a cold open at the start for you to keep or swap. |
| `/short` | Turns a long video into one 60–120 second short with a hook up front, a payoff at the end, tight high-energy cuts, dynamic vertical layouts (split-screen, floating cards, full-screen), movement, B-roll and captions. |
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
| `/motion-graphics` | Generates lower thirds, titles, and callouts from HTML/CSS/JS rendered locally to transparent ProRes 4444. |
| `/b-roll` | Plans B-roll and graphic spots as to-dos first, then sources or creates only the ones you ask for. |
| `/color-match` | Evens out exposure, white balance, and contrast across cameras, or applies your style's color look. |
| `/transitions` | Adds dissolves, dips, and pushes only where time, place, or chapter changes, in one consistent style. |

**Learnings & communication style:** When you mention a recurring preference (*“Keep the laughs, only cut the dead air after them”*), Scarlet suggests saving it as a rule on your skill—edit the wording, approve it, or dismiss it. You can also tell Scarlet how to write chat notes and cards in your own words under **Settings → General → Talking to you**.

---

## Export, NLE handoff & YouTube

- **Direct MP4 export:** Export the full cut or a custom range at project size or standard smaller presets (including vertical, square, and 4:5 sizes) in **Compressed**, **High** (hardware-accelerated), or **Original quality**. Exports keep running in the background while you continue editing.
- **Caption files:** Export captions on their own as SubRip (`.srt`) or WebVTT (`.vtt`) for the whole video or a custom range.
- **Finish in DaVinci Resolve, Final Cut Pro, or Premiere Pro:** Open the **Timeline** tab in the Export window to save a folder with the timeline, copies of the used footage, captions, and a short Read me on opening it in each app.
- **Publish to YouTube:** Connect your channel in **Settings → General** (OAuth tokens stay encrypted locally on your machine), then open **Export → YouTube** to upload finished cuts as Private drafts (default), Unlisted, or Public—with auto-generated chapters from your final cut.

---

## Run from source

Scarlet is in active early development and builds on **macOS 13+** (Apple Silicon or Intel), **Windows x64**, and **Ubuntu 24.04 x86-64**.

**Prerequisites:** Git, Node.js 22 or 24, pnpm 12.16.1, Rust, and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). On Ubuntu, install the [desktop build and playback dependencies](docs/development.md#ubuntu-2404-x86-64) first.

```sh
git clone https://github.com/Forward-Future/scarlet.git
cd scarlet
pnpm install --frozen-lockfile
pnpm build
```

**Try the sample interview** (no extra setup, isolated project with a simulated agent):

```sh
pnpm desktop:demo
```

**Edit your own footage:** Install CMake, fetch the pinned media tools, build local Whisper support, and start the desktop app:

```sh
pnpm desktop:ffmpeg
pnpm desktop:chrome
node apps/desktop/scripts/build-whisper.mjs
pnpm desktop:dev
```

### Architecture, external MCP clients & Docker

Scarlet is a native Tauri 2 desktop app built on a Rust shell, a local Node + SQLite engine, FFmpeg, and bundled headless Chrome.

- **Connect external MCP clients** (such as Antigravity, Cursor, or Claude Desktop): configure `scarlet-engine mcp` or `pnpm mcp` as a stdio MCP server. With no flags, it connects to the running Scarlet desktop app and automatically follows the latest project.
- **Run the engine headless:** Start the containerized engine with `docker compose up -d`.

See the [Development guide](docs/development.md) for testing, packaging installers, diagnostics, and remote engine configuration.

---

## Privacy & telemetry

- **Local by default:** Projects, media, transcripts, waveforms, renders, and YouTube OAuth tokens stay on your computer. Imported footage uses instant zero-space clones or stays linked in place without duplicating files (**Settings → General → Imported footage**, with **Locate file** in Media if a file moves), and deleted projects rest in Trash for 30 days so you can restore them if needed. [Privacy policy →](docs/privacy.md)
- **Local transcription:** Bundled **Whisper large-v3-turbo** runs locally on your machine. Switch to **CrisperWhisper 2.0**, a custom local model, or OpenAI Whisper (cloud) in **Settings → General**. [Transcription model guide →](docs/transcription-models.md)
- **Your AI provider:** Only the AI provider you connect receives your editing requests and the project context the agent inspects (such as transcript excerpts and video frames).
- **Agent telemetry off:** Whenever Scarlet launches Claude Code, Codex, Gemini, headless Chrome, or Whisper, it disables their built-in telemetry automatically.
- **Optional anonymous usage reports:** Packaged releases send anonymous usage, review decisions, and task/export outcomes to PostHog—never media, audio, transcripts, prompts, project names, file paths, or error text. Turn off **Send usage reports** in **Settings → About** (which also deletes the installation's anonymous ID immediately), or set `SCARLET_TELEMETRY_ENABLED=false` before launching. [See everything Scarlet sends →](docs/telemetry.md)

---

## Contributing & documentation

Bug reports and pull requests are welcome! For bugs, include your operating system, steps to reproduce, and what you expected to see or hear—and use generated media or a sample project so your own footage stays private. (You can also export sanitized diagnostic logs from **Settings → Advanced** or click **Report a problem** in **Settings → About**.)

- [Open an issue](https://github.com/Forward-Future/scarlet/issues) · [Contributing guide](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Security](SECURITY.md)
- **Building & testing:** [Development guide](docs/development.md) · [Editor performance benchmarks](docs/editor-performance.md)
- **How agents edit:** [How Scarlet works with AI agents](docs/AI-AGENTS.md) · [Skill & tool ownership](docs/skills-and-tools.md) · [Editing evaluations](evals/README.md)
- **Models & privacy:** [Transcription models](docs/transcription-models.md) · [Privacy policy](docs/privacy.md) · [Telemetry](docs/telemetry.md)

## License

Scarlet is [MIT-licensed](LICENSE). It includes workflows adapted from Alex’s DaVinci editing skills, © 2026 Alex (@The_Alex) and Forward Future ([license](apps/desktop/src-tauri/licenses/alex-editing-skills.txt)). Acoustic filler detection uses [Uhm by Desert Ant Labs](https://desertant.com/).
