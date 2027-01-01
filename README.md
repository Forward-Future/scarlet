<p align="center">
  <img src="apps/desktop/src-tauri/icons/128x128.png" width="72" height="72" alt="Scarlet icon">
</p>

<h1 align="center">Scarlet</h1>

<p align="center">
  <strong>An open-source AI video editor for macOS, Windows, and Linux.</strong><br>
  Describe the edit, compare each change with the original, and revise one moment at a time.
</p>

<p align="center">
  <a href="https://forwardfuture.com/scarlet">Website</a>
  &nbsp;·&nbsp;
  <a href="https://github.com/Forward-Future/scarlet/releases/latest"><strong>Download for macOS, Windows &amp; Ubuntu</strong></a>
  &nbsp;·&nbsp;
  <a href="#what-scarlet-can-do">Feature tour</a>
  &nbsp;·&nbsp;
  <a href="#editing-skills--learnings">Editing skills</a>
  &nbsp;·&nbsp;
  <a href="#export-nle-handoff--youtube">Export</a>
</p>

<p align="center">
  <img src="assets/scarlet-workspace.png" width="100%" alt="Two false starts appear in red above the finished sentence. The timeline marks the 8.1 seconds Scarlet cut.">
</p>

Matthew Berman started with just over **52 minutes** of camera and screen recordings for a video about AI prompts. He ran [`/matt-talking-head`](skills/matt-talking-head/SKILL.md) to sync the recordings, cut retakes, and bring the screen into view. The cut shown here runs **23 minutes and 43 seconds**.

At **1:30**, Matt starts with “and all of this makes” twice. Scarlet cuts both false starts and keeps the take that begins “and all of this lets the model understand…” The timeline shows exactly which **8.1 seconds** came out.

## How it works

1. **Try a sample.** Choose **Try a sample project** to compare four cuts in a 44-second NASA clip without signing in. Choose **Edit my own footage** to start a separate project.
2. **Add footage.** Drop in videos, audio, images, or folders, or import from Google Drive, Google Photos or a linked computer. Scarlet leaves your originals untouched.
3. **Describe what you want.** Connect a [model](#models--accounts). Write a request, hold **V** to dictate, or type `/` to pick a [skill](#editing-skills--learnings). Try `/dialogue-pass` to cut retakes. If files are still transferring, Scarlet queues your request until they arrive.
4. **Review and export.** Play a change against the original. Keep it, reject it, or ask for a revision. Then [export](#export-nle-handoff--youtube) a video, captions, or a timeline for another editor.

## What Scarlet can do

[Notes](#footage-and-notes) · [Cut review](#review-a-cut) · [Transcript search](#find-a-take-in-the-transcript) · [Picture-in-picture](#picture-in-picture-and-b-roll) · [Sound](#sound-sync-and-playback) · [Models](#models--accounts) · [Linked computers](#projects-and-linked-computers)

### Footage and notes

Open **Media** and select a raw clip to enter **Notes mode**. Type or dictate as you watch. Scarlet saves each note at the time you made it and reads it when you next ask for an edit. Choose **Edit now instead** to act on it right away.

The shot at **6:04** in the camera recording appears at **1:28** in the edit above, just before the retakes. The example note in the message box is still a draft.

<p align="center">
  <img src="assets/scarlet-notes.png" width="100%" alt="The original camera recording at 6:04 in Notes mode, with a draft note identifying the take to keep.">
</p>

<details>
<summary>Import from a watched folder, Google Drive, Google Photos or local files</summary>

- **Watch folder** · In a local project, choose a folder in Media. Scarlet adds new files once they finish copying and catches up when you reopen the app. It skips subfolders.
- **Google Drive** · Connect in **Settings → Connectors** and choose files in Google’s picker. Search the files you’ve shared or paste a link in **New project** or **Media**. Scarlet [reads and downloads the selected media](docs/privacy.md#google-drive) on the project computer. [Set up Google sign-in for source builds](docs/development.md#google-drive-connector).
- **Google Photos** · Connect in **Settings → Connectors**. Choose photos and videos in Google’s picker, then confirm what to add in Scarlet. Videos arrive as [Google Photos transcodes](docs/privacy.md#google-photos).
- **Preparation** · Pick an audio track or mix them all. Pause preparation or re-transcribe a clip. Media shows new-file caching and transfers. Background renders appear below the timeline.

</details>

<a id="review-with-confidence"></a>

### Review a cut

Between the introduction and the first explanation, Matt pauses for **5.9 seconds**. The red band shows the pause Scarlet cut. The words on either side stay the same.

Turn on **Settings → General → Review bar** and select a red dot under the picture. Press `\` to switch between **Before** and **After**, then choose **Keep**, **Revise**, or **Reject**.

<p align="center">
  <img src="assets/scarlet-cut-review.png" width="100%" alt="A 5.9-second pause highlighted between two lines of dialogue, with Before, After, Revise, Keep, and Reject controls.">
</p>

| In Edits and conversations | What you'll find |
| --- | --- |
| **Needs review** | Judgment calls, questions, and to-dos. Choose **Less**, **Balanced**, or **More** under **Settings → General → Checking with you**. |
| **Working** | Active and queued requests. Open one to see its stages, elapsed time, and what each model is doing. Completed stages stay under **Progress**. |
| **Done** | Edits Scarlet applied and decisions you made, in timeline order. Reopen an applied or kept edit to revise or reject it. |

<details>
<summary>Review controls, frame-by-frame trims, and shortcuts</summary>

- **Review bar** · The dots mark edits and cuts. The row below shows where B-roll and graphics appear. Drag anywhere on the bar to scrub through the full video while keeping the timeline zoomed in.
- **One conversation per edit** · Use the conversation button on an edit to see the original request and ask for a change. A timed review note jumps to the moment Scarlet wants you to check.
- **Linked changes** · Keep or reject a graphic and its camera move together, or a transition and its sound. You can also review and undo several camera moves as a group.
- **Final review** · Scarlet checks for clipped or repeated words, framing jumps, unreadable screenshots, and graphics that clash with your style. Concerns go to **Needs review**. Scarlet tells you when it couldn't verify playback.
- **Frame-by-frame adjustments** · Drag up while scrubbing for a magnified filmstrip and waveform. Drag an edge to adjust a cut, caption, B-roll clip, graphic, zoom, music dip, or J/L cut. If the edge is locked, hover to see why. Undo trims and review decisions with **⌘Z** or **Ctrl+Z**.
- **Playback and shortcuts** · Switch speeds, mute playback without changing the mix, or go full screen. **Settings → Shortcuts** saves presets for J/K/L playback, frame stepping, jump-back time, and sending messages. Choose which key to hold to move an edge ten frames, drag without snapping, or add a time or range to a message.

</details>

### Find a take in the transcript

At **5:10**, Matt starts reading a sentence from the article on screen, then starts over. Search for **harness engineering often involves** and both takes light up. The comparison under the picture shows which one Scarlet removed.

Open **⋯ → Transcript** and search for a phrase. Press **Enter** to step through matches, click a word to jump there, or select a passage and choose **Ask about this** to request a change to just those words.

<p align="center">
  <img src="assets/scarlet-transcript.png" width="100%" alt="Transcript search finds both readings of “harness engineering often involves.” The first is red in Before and only the second appears in After.">
</p>

<a id="conversational-editing"></a>

For a visual change, click **Whole video** in the message box and choose **Current frame** or **Select range…**. Drag across the timeline to set a range, then adjust either end. Press **M** to draw, box, or point at something in the picture. Your marks go with the next message.

<details>
<summary>Dictation, attachments, and requests that run together</summary>

- **Dictation** · Release **V** to review your words before sending. Press **Esc** to discard the recording. Press **Tab** to edit a suggested follow-up, or turn off **Prompt suggestions** in **Settings → General**.
- **Attachments** · Drop or paste images, audio, video, color LUTs, or a brand-guide PDF into chat. Paste timed SubRip (`.srt`) text to add an editable caption track.
- **Parallel work** · Revise different edits at once, or ask for captions and music together. Conflicting changes wait their turn. Edit or remove a queued message, stop a single request, or change **Settings → Advanced → Requests at once**.
- **Live playback** · Keep watching while Scarlet applies changes elsewhere in the video. Scarlet asks before pausing for a change to the moment you're watching or to settings for the whole video.

</details>

<a id="b-roll-graphics-and-color"></a>

<a id="add-graphics-and-b-roll"></a>

### Picture-in-picture and B-roll

When Matt plays a clip from Lauren Tan’s talk, his camera sits in the lower right. When the next diagram fills that corner, Scarlet moves his picture above Lauren so viewers can read the labels.

| 17:58 · Camera in the lower right | 18:23 · Camera above the speaker |
| --- | --- |
| ![Matt in the lower right beside the Organic Architecture slide.](assets/scarlet-inset-right.jpg) | ![Matt above Lauren Tan with the labels visible along the bottom of the garden diagram.](assets/scarlet-inset-left.jpg) |

The new placement covers the event logo, so Scarlet flags it for review. Switch between **Before** and **After** to check the framing, or choose **Revise** to ask for a different placement.

<p align="center">
  <img src="assets/scarlet-graphics.png" width="100%" alt="Scarlet explains why it moved the camera, identifies what the inset now covers, and offers Revise, Keep, or Reject.">
</p>

<details>
<summary>Visual sources, motion graphics, styles, color, transitions, and alternate mixes</summary>

- **Find real visuals** · Scarlet can pull full-resolution stills from recordings, capture web pages at 8K, search Wikipedia and Wikimedia Commons for images, and find clips in public videos. Check sources and license details in **Needs review**. With **Checking with you** set to **Less**, Scarlet skips routine checks for verified visuals and still flags unclear sources or rights. Use **Show source** on web B-roll to inspect the captured page or clip.
- **Generate artwork** · With Gemini signed in, use Nano Banana to create illustrations and transparent overlays or edit a reference frame. Choose a generator or turn it off under **Settings → Models → Image generation**.
- **Motion graphics** · Combine split screens, floating cards, captions, and animated overlays with camera moves. Scarlet reads on-screen text, tracks faces, and checks that graphics leave room for the speaker's hands and microphone. Animate zooms, pans, crops, rotation, and masks with keyframes and easing.
- **Reusable styles** · Preview captions, HTML motion graphics, intros, outros, stings, transitions, sound effects, and color looks in **Settings → Styles**. Customize a preset in chat, save a graphic from an edit, or import a `.json`, `.md`, `.yaml`, `.pdf`, or `.cube` file. Set a default, mention `@name` in chat or a skill, or export a `.style.json` file.
- **Color** · Scarlet converts footage tagged with Sony S-Log, Apple Log, Panasonic V-Log, Canon Log, Nikon N-Log, Fujifilm F-Log, ARRI LogC, or DJI D-Log. It maps HLG phone footage for standard displays. HDR previews and **Original quality** exports preserve HDR looks. Ask for a look like “warmer and softer” or import a `.cube` or `.3dl` LUT and reuse it from `/`.
- **Transitions** · Preview dissolves, dips, pushes, wipes, whip pans, zooms, light leaks, film burns, and more on your footage in **⋯ → Transitions**. Import custom packs with alpha video, overlays, or luma mattes.
- **Mixes** · Create a vertical Short or a square cut alongside a widescreen video. Each mix has its own timeline, chat, aspect ratio, and resolution, with shared footage, transcripts, and styles. Choose 16:9, 9:16, 1:1, 4:5, or custom dimensions. Open a new mix directly from the conversation that created it.

</details>

### Sound, sync, and playback

- **Local transcription** · Whisper large-v3-turbo downloads on first use. Scarlet refines word timing in English and Spanish, detects fillers, and can tell which pauses fall between sentences. [Other options](docs/transcription-models.md) include CrisperWhisper 2.0, custom local models, and cloud transcription through OpenAI or ElevenLabs. With ElevenLabs, you can also label speakers and turn on live dictation.
- **Sync and mix** · Sync cameras and microphones, check lip sync, clean up speech, smooth joins with crossfades, and duck music under dialogue. Scarlet can line up a silent screen recording from the keys and clicks your camera heard, or from its camera preview when that matches near both ends.
- **Narration** · Connect ElevenLabs in **Settings → Connectors**, choose a voice, and ask Scarlet to narrate a script. Each take stays separate in Media. Generating speech uses ElevenLabs credits.
- **Loudness** · Ask “How loud is the finished mix, and which moment is loudest?” to check levels before exporting.
- **Responsive previews** · Scarlet renders just the changed sections, reuses cached footage, and prepares the part you're watching first. Background previews pause when memory runs low. FFmpeg renders by default. On Apple silicon, or a Windows PC with an NVIDIA graphics card, you can switch to [Scarlet’s own rendering engine](docs/native-video-renderer.md) in Settings → Advanced to speed up previews and 4K exports. On Apple silicon it also copies eligible H.264 footage without re-encoding it.

### Models & accounts

Sign in to **Claude Code**, **Codex**, or **Gemini** with an existing plan. **Settings → Providers** also supports **Ollama**, **LM Studio**, **OpenRouter**, and custom Anthropic-compatible endpoints through Claude Code. Choose a model that supports tools.

<details>
<summary>Providers, task models, account recovery, and usage</summary>

- **OpenCode** · Install the [OpenCode CLI](https://opencode.ai/docs/), run `opencode auth login` in a terminal if your provider requires it, then turn on **OpenCode** under **Settings → Providers** and refresh the model list. Pick an OpenCode model that supports tools. It runs directly without Claude Code.
- **Project defaults** · Search and favorite models, check available plan limits, and set a default for new projects. Each project remembers its own model, thinking effort, and speed where supported.
- **Task models** · Assign a different model to **Motion graphics** or a task you define. Choose **Hearing**, **Vision**, and **Image generation** separately. If your main model can't hear or watch a cut, a helper can check it. Vision can also review time-stamped frames with matching sound.
- **Account recovery** · If you hit a limit or need to sign in again, retry or resume just that request with another available model. Under **Providers**, switch accounts or use **Update all** when multiple updates are available.
- **Usage** · Open the chart beside the model picker for per-request tokens, active editing time, and an estimate at standard API rates. **Settings → Usage** combines token counts from available linked computers. Filter by computer to see its daily totals and breakdowns by project, provider, and model.

In Settings, press **⌘F** on Mac or **Ctrl+F** on Windows and Linux to find a setting or shortcut and jump straight to it.

</details>

### Projects and linked computers

[Scarlet Server](docs/scarlet-server.md) runs on a Mac or Ubuntu computer without a display. Open **Settings → Linked computers → Set up Scarlet Server** to install it and manage it from Scarlet.

- **Project tabs and grid** · Projects open in tabs by default. Choose **Grid** to preview up to four at once, or turn tabs off in **Settings → General**. Click a picture to switch the conversation to that project. Scarlet remembers your tabs, drafts, and playback positions across restarts.
- **Library** · Browse active or archived projects in a grid or list, check format and disk use, and restore deleted projects from Trash for 30 days. Scarlet compresses older motion graphics without losing quality and clears old previews as the cache grows. In **Settings → Usage**, clear caches, move the library, or switch libraries.
- **Media storage** · In **Settings → Media**, choose automatic storage, leave originals in place, or copy them into the library. Add video folders and browse **All media** by computer and project. Scarlet rechecks missing recordings when a drive reconnects. Use **Locate file** if you moved one.
- **Work from another computer** · Sign in to the same Tailscale account on each computer under **Settings → Linked computers**. Choose **Work from** when creating a project, open or move existing projects across computers, and sync skills, styles, LUTs, and transitions. Keep a computer awake or reconnect when it goes offline. In **Settings → Updates**, see what changed and update one computer or all that are ready.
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

A skill is a set of reusable editing instructions written in Markdown. Type `/` in the message box to run one. Try `/podcast` to sync microphones and switch cameras, or `/clips` to turn a longer video into separate captioned clips.

Open **Settings → Skills** to star a favorite, edit its instructions, or restore an earlier version. A skill can call other skills. [Matt’s talking-head skill](skills/matt-talking-head/SKILL.md) combines dialogue cleanup, screen framing, and graphics for the project shown here. It’s off by default. Enable it to try the same workflow or adapt it to your own videos.

<p align="center">
  <img src="assets/scarlet-talking-head.png" width="100%" alt="The instructions for Matt’s talking-head skill call the dialogue, audio, framing, graphics, and transition skills in order.">
</p>

[Browse the skill files](skills/README.md)

<details>
<summary>Browse editing commands by task</summary>

<p align="center">
  <img src="assets/scarlet-skills.png" width="100%" alt="Scarlet’s editing skills, including workflows for interviews, tutorials, and talking-head videos.">
</p>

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

</details>

### Save and share your editing preferences

- **Learnings** · Scarlet can suggest rules from your feedback or patterns in the edits you keep and reject. Open **⋯ → Learnings** to see the examples, adjust the wording, and choose a skill. Only approved rules change a skill. In **Settings → General**, turn off automatic suggestions under **Learnings** or customize Scarlet's replies under **Talking to you**.
- **Learn from videos (alpha)** · Enable this in **Settings → Advanced → Alpha features**. From **Skills** or **Styles**, give Scarlet reference videos or links to draft a style and a matching skill. Review both before saving.
- **Shareable kits** · In **Settings → General → Import & Export**, save skills, styles, transitions, LUTs, and preferences in a `.scarlet-kit` file. Scarlet includes the skills your selections call. Preview differences before importing, choose what to keep or replace, and undo individual changes later. Projects, accounts, hardware settings, and shortcuts stay out of the kit.

---

## Export, NLE handoff & YouTube

Open **⋯ → Export**. Scarlet estimates **1.70 GB** for this 4K cut at **High** quality. Change the resolution or range to see how the size changes before you export. Choose **Continue editing** to leave the export running in the background.

<p align="center">
  <img src="assets/scarlet-export.png" width="600" alt="The export panel estimates 1.70 GB for the whole 23:43 video at 3840 × 2160 and High quality.">
</p>

- **Video** · Save the whole video or a range as an MP4. Choose **Compressed**, **High** (hardware-accelerated), or **Original quality**. Each file tab shows your last export and flags it if the video has changed since then.
- **Captions** · Choose a caption track and export SubRip (`.srt`) or WebVTT (`.vtt`) for the whole video or a range.
- **Timeline** · Save a handoff folder with FCPXML for DaVinci Resolve or Final Cut Pro, a Premiere XML file for linked picture and sound, OpenTimelineIO (`.otio`) as an alternative for Premiere Pro 26.5+, copies of the footage used, caption files, and notes on what carries over. Under **Audio options**, select **Include processed audio** for separate WAV files of the final mix and each audible track, all aligned to the start of the timeline. Only the final mix includes master effects.
- **YouTube** · Connect a channel in **Settings → Connectors**. On the project computer, upload with chapters generated from the finished video. Uploads default to **Private**. You can choose **Unlisted** or **Public**, follow progress, or cancel from Export.

**Exporting from a linked computer** · Video saves on the project computer by default. Choose **This device** before exporting or **Get file** afterward to copy the finished video without rendering again. If the connection drops, choose **Resume automatically** to keep the same settings and destination. Captions and timeline folders save on this device.

---

## Run from source

Scarlet is in active early development and builds on **macOS 13.3+** (Apple Silicon or Intel), **Windows x64**, and **Ubuntu 24.04 x86-64**. [Community source builds](docs/development.md#arch-linux-x86-64-and-aarch64) also support Arch Linux, Omarchy and ARM64 Linux, including Asahi.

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
- **Headless engine** · On Linux, macOS or Windows, [run Scarlet from the command line](docs/headless.md) to import footage, edit a project, and export an MP4 from a script.

See the [development guide](docs/development.md) for testing, packaging installers, diagnostics, and remote engine configuration.

---

## Privacy & telemetry

- **Local by default** · The project computer stores your media, transcripts, edits, previews, and renders. Local transcription runs there too. Switch transcription providers in **Settings → Media → Speech transcription**.
- **Model providers** · The services you choose for editing, transcription, narration, hearing, vision, and image generation receive the context they need. That can include prompts, scripts, transcript excerpts, audio, video, and reference images.
- **Google services** · Google grants [per-file access](docs/privacy.md#google-drive) to the files you choose. The permission allows changes, but Scarlet only reads and downloads your media. [Google Photos](docs/privacy.md#google-photos) gives read-only access to the photos and videos you pick. Scarlet encrypts newly saved Google sign-in keys on the computer you connected. You decide when to publish to YouTube. [Privacy policy →](docs/privacy.md)
- **Usage reports** · Packaged releases send anonymous usage, review decisions, and task and export outcomes to PostHog by default. Reports exclude media, transcripts, prompts, project names, file paths, and error text. Turn off **Send usage reports** in **Settings → About** to delete the anonymous ID, or set `SCARLET_TELEMETRY_ENABLED=false` before launching. Scarlet also disables the built-in telemetry of the agent tools, headless Chrome, and local speech model it starts. [Telemetry details →](docs/telemetry.md)

---

## Contributing & documentation

Choose **⋯ → Report a problem** or press **⌘⇧B** on Mac or **Ctrl+Shift+B** on Windows and Linux. If work stalls, you can open the same form without stopping it. Uncheck **Include diagnostic logs** to leave them out. **Report this problem** under an error sends immediately. The team summarizes new release reports in public GitHub issues. Your original text, logs, and follow-up notes stay private. [What a problem report includes →](docs/telemetry.md#problem-reports)

Bug reports and pull requests are welcome. For public bug reports, include your operating system, steps to reproduce, and what you expected to see or hear. Use generated media or a sample project to keep your footage private.

- [Open an issue](https://github.com/Forward-Future/scarlet/issues) · [Contributing guide](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Security](SECURITY.md)
- **Building & testing** · [Development guide](docs/development.md) · [Editor performance benchmarks](docs/editor-performance.md)
- **How agents edit** · [How Scarlet works with AI agents](docs/AI-AGENTS.md) · [Skill & tool ownership](docs/skills-and-tools.md) · [Editing evaluations](evals/README.md)
- **Models & privacy** · [Transcription models](docs/transcription-models.md) · [Privacy policy](docs/privacy.md) · [Telemetry](docs/telemetry.md)

## License

Scarlet is [MIT-licensed](LICENSE). It includes workflows adapted from Alex’s DaVinci editing skills, © 2026 Alex (@The_Alex) and Forward Future ([license](apps/desktop/src-tauri/licenses/alex-editing-skills.txt)). Acoustic filler detection uses [Uhm by Desert Ant Labs](https://desertant.com/).
