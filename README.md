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
  <img src="assets/scarlet-workspace.png" width="100%" alt="Scarlet's workspace showing the unified Edits and conversations panel on the left with footage thumbnails under Needs review, Working, and Done, and the video player with an open edit review card and docked timeline on the right.">
</p>

---

Most of video editing isn't creative. It's scrubbing for false starts, nudging pauses, cutting the same "um" for the fortieth time, syncing cameras, and timing captions.

Scarlet is built around a simple split: **AI agents edit the cut list, Scarlet renders only the seconds that changed, and you make the creative calls.**

> “Tighten the pause before ‘three things.’ Let me hear it both ways.”

---

## How it works

1. **Sign in—or try a sample first.** Connect your existing **Claude Code**, **Codex**, or **Gemini** plan right from the welcome screen (or use local/hosted models via **Ollama**, **LM Studio**, **OpenRouter**, or your own Anthropic-compatible endpoint). Not ready to import footage? Click **Try a sample project** on the sign-in screen to explore a real transcribed and edited clip right away.
2. **Import your footage.** Create a project and drop in video, separate audio, still images, entire folders, or a media URL—or pick videos already stored on another of your linked computers. Start asking for edits while transcripts and previews prepare in the background.
3. **Ask for edits naturally.** Type a request, talk to Scarlet by voice, run a built-in `/` skill (such as `/dialogue-pass`), or point at a specific moment by pausing, dragging a range on the ruler, highlighting words in the transcript, or drawing directly on a frame.
4. **Review and export.** Check judgment calls and questions in **Needs review** with instant Before/After playback, fine-tune edges on the timeline, then export MP4, captions, a handoff folder for your NLE, or publish straight to YouTube.

---

## What Scarlet can do

### Fast, conversational editing

- **Instant partial rendering:** Scarlet only re-renders the few seconds around a change and stitches the rest from cache, prioritizing the spot you're watching so playback stays responsive even on hour-long recordings.
- **Voice or text, whole video or exact moment:** Dictate requests with no time limit—local transcription warms up while you speak and drops your words into the message box to review before sending. Target the whole video, a paused frame, a timeline range, or highlighted words in the transcript.
- **Draw on frames & attach files:** Sketch, box, or point on any paused video frame so Scarlet sees exactly which part of the picture you mean. Drag or paste images (with inline previews), audio, video, LUTs (`.cube`/`.3dl`), or brand-guide PDFs onto the message box, or paste timed `.srt` text directly into chat to import an editable caption track.
- **Notes mode on raw footage:** Open **Media** to browse your raw files in a thumbnail grid and click any clip to open **Notes mode**—watch footage and type or dictate timestamped notes as you go without editing anything. Scarlet reads your notes automatically whenever you ask for an edit.
- **Work on several edits at once:** Send multiple cuts or edits back for revision in parallel. Whole-video requests that change different things, such as captions and music, run together too; overlapping edits take turns automatically.

### Review with confidence

<p align="center">
  <img src="assets/scarlet-cut-review.png" width="100%" alt="Scarlet cut review showing Needs review on the left, the video player with an open cut card, Before and After toggle, and docked timeline in the center, and the searchable Transcript panel on the right.">
</p>

- **Unified Edits and conversations workspace:** Keeps **Needs review**, **Working**, and **Done** in one column beside the floating player and docked timeline. Every edit row wears a full-frame footage thumbnail and opens its own conversation when hovered or clicked; opening a working edit shows live named stages as Scarlet works.
- **Judgment calls, questions, and to-dos up front:** Uncertain cuts, questions Scarlet pauses to ask, and planned B-roll to-dos wait in **Needs review**, while routine applied edits and kept edits sit together in timeline order under **Done**. Scarlet streams a pass's cuts as it goes, and you can choose which kinds of cut it asks you about in **Settings → General → Checking with you** (`Less`, `Balanced`, or `More`).
- **Instant Before / After & cut transcripts:** Flip between the original footage and the new join on any open edit card, read struck-through removed words in context, and click timestamps or ranges inside Scarlet's questions to jump straight to that moment.
- **Searchable Transcript panel:** Open **Transcript** alongside the player to read along (following speed changes and reverse playback), search spoken phrases, click any word to jump the playhead, or highlight words to ask Scarlet to change that exact passage.
- **Direct timeline fine-tuning:** Drag up while scrubbing the timeline for frame-by-frame precision with a magnified thumbnail strip and zoomed waveform lens, or drag the left or right edge of any open cut or timed edit (captions, B-roll, graphics, zooms, reframes, music dips, or J/L splits) with a live frame and word readout.
- **Non-destructive history, fast playback & custom shortcuts:** Every edit saves a new timeline version, so undo works across keeps, rejections, and revisions. Toggle **1× / 2×** playback speed in one click (or pick other speeds from its menu), mute the player without touching your mix, watch in full screen, and save custom shortcut presets—including classic J/K/L shuttle playback—in **Settings → Shortcuts**.

### Bring your own AI—and match models to tasks

- **Use the subscription you already pay for:** Sign in to **Claude Code**, **Codex**, or **Gemini** in **Settings → Accounts**. Scarlet runs your agent locally over MCP with no separate AI billing or terminal setup.
- **Local & custom model providers:** Connect **Ollama**, **LM Studio**, or **OpenRouter** models in **Settings → Models** (run through Claude Code) once you have tool-capable models ready. A **Custom endpoint** takes any server or proxy that speaks Anthropic’s API (a company gateway, LiteLLM, a self-hosted router): give its address and, if it needs one, a key.
- **Per-project models** — Choose the default for new projects in **Settings → Models**. Each project remembers the model you pick in its chat header.
- **Task models (`Settings → Models`):** Assign a specific model to each kind of work—such as Cutting, Motion graphics, or your own custom tasks—and let your chat model hand that work off automatically.
- **Hearing & Vision helpers (`Settings → Models`):** When editing with a model that can't hear audio or watch video, let a multimodal model (such as Gemini) automatically listen to cuts for stumbles and clipped words and watch how cuts, graphics, and demos play with sound.

### Styles, captions, motion graphics & formats

- **Reusable Styles (`Settings → Styles`):** Define your visual and audio identity once—covering **captions, reusable HTML motion-graphic templates, overlays, stings, intros/outros, transitions, sound effects** (with built-in editorial SFX), and **camera color looks** (`.cube` and `.3dl` LUTs). Preview everything on the live full-height stage, ask Scarlet in chat to save anything it made directly into a style, import `.json`, `.md`, `.yaml`, `.pdf`, or `.cube` files, export `.style.json`, set a Default style, or type `@name` in chat or skills.
- **Sharp B-roll & multi-layout motion graphics:** Combine split-screens beside the speaker, camera side-shifts with floating cards and props, live blurred backdrops, 8K web captures, and full-resolution lossless stills from screen recordings—rendered cleanly at full project resolution (up to 4K+).
- **Automatic camera Log color, HDR & reusable LUTs:** Footage shot in camera Log profiles (Sony S-Log, Apple Log, Panasonic V-Log, Canon Log, Nikon N-Log, Fujifilm F-Log, ARRI LogC, and DJI D-Log) displays and exports in normal color automatically, and HDR footage keeps your approved looks in HDR preview and Original-quality export. Ask Scarlet in plain words for a color look (like *"warmer and softer"* or *"faded film"*) to generate and preview a `.cube` LUT, or drop any `.cube` or `.3dl` file into chat to save it across every project and apply it from `/`.
- **Keyframed motion & any aspect ratio:** Animate smooth zooms, pans, crops, rotation, and masks with custom easing. Switch between **16:9**, **9:16**, **1:1**, **4:5**, or custom dimensions at 720p, 1080p, 1440p, 4K, and up while keeping your resolution intact.
- **Mixes:** Spin off separate edits inside one project—such as a 9:16 Short or standalone social clips from a widescreen main video—each with its own shape, resolution, timeline, and chat, while footage, transcripts, and styles stay shared and Scarlet can check your other mixes on demand.
- **Transitions & custom packs:** Open **Transitions** from the `⋯` menu to preview built-in transitions live on your footage—including dissolve, dip, push, slide, whip pan, smooth zoom, blur dissolve, light leak, film burn, diagonal wipe, and whip spin—or import custom video transition packs (`.mov` alpha swipes, `.mp4` light leaks and film burns, or luma mattes) to use across projects and in AI prompts.

### Edit across your computers & share kits

- **Your other computers (`Settings → Connections`):** Sign in with the same Tailscale account across your Mac, Windows, and Linux computers to see every project (and Trash) in one list, edit projects hosted on another machine as if they were local, add videos already stored on that computer or transfer new footage with live progress, move projects between machines, keep skills, styles, LUTs, and transitions in sync, and update all your computers together.
- **Tagged or differently owned tailnet peers (opt-in):** By default, Scarlet only links computers signed in to the same Tailscale user account. To allow tagged or differently owned Scarlet peers within the same tailnet (excluding externally shared nodes), set `SCARLET_NET_ALLOW_TAILNET_PEERS=1` on **each** participating Scarlet instance and restart Scarlet—only the exact value `1` enables it, and any instance still using the default will refuse differently owned callers. Quit Scarlet completely, then start it with the variable set in its environment (for example, `open --env SCARLET_NET_ALLOW_TAILNET_PEERS=1 -a Scarlet` on macOS, `SCARLET_NET_ALLOW_TAILNET_PEERS=1 scarlet` on Linux, or setting `SCARLET_NET_ALLOW_TAILNET_PEERS=1` before launching Scarlet on Windows). Your Tailscale tags and ACL grants (allowing TCP port `43872`) must apply to **Scarlet’s embedded `tsnet` node** (the `scarlet-*` node in your Tailscale admin console), which has its own Tailscale identity separate from the host computer's standalone Tailscale client. Limit those grants to computers you trust with all your projects. Any allowed device on the same tailnet can choose a `scarlet-*` hostname.
- **Media & Video folders (`Settings → Media`):** Manage how imported footage is stored, choose extra video folders on your computer to browse when starting projects, and view **All media** project-by-project across your connected computers.
- **Shareable Kits (`Settings → General → Import & Export`):** Pack your skills, styles, transitions, LUTs, and preferences into one file to back up or share with another editor, with a preview of what will change on import and per-change undo.

### Local media perception & cut safety

So your agent edits from real measurements instead of guesswork, Scarlet analyzes your footage locally:

- **Verbatim local transcription & word alignment:** Uses bundled **Whisper large-v3-turbo** out of the box (downloaded on first use), refined with local forced alignment (English and Spanish) and acoustic filler detection. Also supports optional **CrisperWhisper 2.0**, custom local models/adapters, or OpenAI Whisper (cloud).
- **Audio & join safety:** Room-tone and noise-floor awareness, multi-track voice selection, audio crossfades, and safety gates that prevent cuts inside spoken words.
- **Visual intelligence:** Local OCR reads on-screen text and matches it to spoken narration; local face tracking follows faces and gaze for punch-ins and multi-camera angle switching; screen-motion detection, edge-sliver checks, and sharpness checks keep screen recordings and graphics crisp.

---

## Editing skills & learnings

<p align="center">
  <img src="assets/scarlet-skills.png" width="100%" alt="Settings → Skills showing Scarlet's sidebar navigation and categorized editable Markdown editing workflows.">
</p>

Type `/` in the message box to run one of Scarlet's built-in skills—star favorites to pin them to the top, or pick saved LUTs from the same list. Every skill is an editable Markdown file shared across your projects in **Settings → Skills**—customize shipped guides, extend them in your own style without copying them, or turn any edit you liked into a reusable skill. [Browse all skills →](skills/README.md)

**Getting started (full video workflows)**

| Skill | What it does |
| --- | --- |
| `/talking-head` | End-to-end talking-head video edit: tight dialogue cuts, clean balanced voice audio, purposeful camera punch-ins, framed screen demos when present, supporting B-roll and motion graphics, and cohesive color. |
| `/podcast` | End-to-end podcast or interview edit: syncs cameras and mics, keeps conversational pacing, balances every speaker, switches angles with J and L cuts, adds speaker lower thirds, and matches camera color. |
| `/tutorial` | End-to-end screen-recording tutorial or coding walkthrough: cleans narration while letting steps land, speeds through waits, frames active panes and code, and adds lightweight step callouts. |
| `/product-demo` | End-to-end product demo or launch video: sharp benefit-first pacing, hero UI framing, beat-aligned music and reveals, crisp feature callouts, and a clean closing end card. |
| `/vlog` | End-to-end vlog, travel, or lifestyle story: keeps personality intact, weaves A-roll with personal B-roll and natural sound via J and L cuts, balances changing audio with music, and matches color across locations. |
| `/video-essay` | End-to-end documentary or video essay: deliberate pacing, balanced narration and interviews over score, J and L cuts, archival B-roll and highlighted evidence, chapter cards, and cohesive color. |
| `/short` | End-to-end vertical edit for Reels, TikTok, and Shorts — from raw footage or pulled from a long video: immediate hook, tight high-energy cuts, dynamic vertical layouts, movement, B-roll, punchy sound, and safe-zone captions. |
| `/highlight-reel` | End-to-end music-driven event recap or montage: maps the track's beats and energy arc, selects peak visual shots and optional soundbites, cuts on the beat, matches color, and adds clean titles. |
| `/commentary` | End-to-end reaction or clip commentary edit: trims dead watching time while keeping real reactions, balances creator mic and watched clip audio, choreographs picture-in-picture and full-screen breaks, and adds punch-ins. |

**Story & pacing**

| Skill | What it does |
| --- | --- |
| `/dialogue-pass` | First cut: removes false starts, repeated takes, filler words, and dead air while preserving pacing and flagging judgment calls. |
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
| `/b-roll` | Plans B-roll and graphic beats as to-dos first, then builds visuals from real footage, pages, screenshots, and clean graphics for the ones you ask for. |
| `/find-sources` | Opt-in pass that captures supplied links directly without searching, looks up unlinked cited posts, tweets, articles, or papers on the live web, and flags web-found sources for your review. |
| `/color-match` | Evens out exposure, white balance, and contrast across cameras, or applies your style's color look. |
| `/transitions` | Adds dissolves, dips, and pushes only where time, place, or chapter changes, in one consistent style. |

Scarlet also ships with an example end-to-end talking-head workflow (`/matt-talking-head`, installed switched off) showing how to chain and customize built-in skills into a personal editing style.

**Learnings & communication style:** When you mention a recurring preference (*“Keep the laughs, only cut the dead air after them”*), Scarlet suggests saving it as a rule on your skill—edit the wording, approve it, dismiss it, or turn off automatic rule checks in **Settings → General → Learnings**. You can also tell Scarlet how to write chat notes and cards in your own words under **Settings → General → Talking to you**.

---

## Export, NLE handoff & YouTube

- **Direct MP4 export:** Export the full cut or a custom range at project size or standard smaller presets (including vertical, square, and 4:5 sizes) in **Compressed**, **High** (hardware-accelerated), or **Original quality** (preserving HDR looks). Exports keep running in the background while you continue editing.
- **Caption files:** Export captions on their own as SubRip (`.srt`) or WebVTT (`.vtt`) for the whole video or a custom range.
- **Finish in DaVinci Resolve, Final Cut Pro, or Premiere Pro:** Open the **Timeline** tab in the Export window to save a folder with the timeline, copies of the used footage, captions, and a short Read me on opening it in each app.
- **Publish to YouTube:** Connect your channel in **Settings → Accounts** (OAuth tokens stay encrypted locally on your machine), then open **Export → YouTube** to upload finished cuts as Private drafts (default), Unlisted, or Public—with auto-generated chapters from your final cut.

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

- **Local by default:** Projects, media, transcripts, waveforms, renders, and YouTube OAuth tokens stay on your computer. Imported footage uses instant zero-space clones or stays linked in place without duplicating files (**Settings → Media → Imported footage**, with **Locate file** in Media if a file moves), and deleted projects rest in Trash for 30 days so you can restore them if needed. [Privacy policy →](docs/privacy.md)
- **Local transcription:** Bundled **Whisper large-v3-turbo** runs locally on your machine. Switch to **CrisperWhisper 2.0**, a custom local model, or OpenAI Whisper (cloud) in **Settings → Media**. [Transcription model guide →](docs/transcription-models.md)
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
