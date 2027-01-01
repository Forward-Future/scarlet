# Editor performance

The [native 4K playback measurements](native-playback-benchmarks.md) cover scrub-to-picture latency, stalls across edit boundaries, and dropped frames during caching.

## December 12, 2026

### Native navigation and playback

Both final runs passed all 47 actions in the [native interface test](../apps/desktop/scripts/native-playback/SURFACES.md). The slowest 95th percentile was Usage at 31 and 34 ms. Two of the 1,880 individual samples reached 50 ms or more, opening Media at 73 ms and entering Notes at 51 ms. We used production assets in a muted macOS window and the same disposable 32-project library throughout. The test measures visible controls and content in a running editor. It excludes launch, full media decoding, remote services and model calls.

The two baseline runs passed 43 and 45 actions. Intermediate builds had sporadic multi-second delays while other builds and test suites ran. The final runs had less competition for the Mac, so elapsed times alone cannot separate the fixes from the change in load. The [record of every run](benchmarks/editor-2026-12-12-macos-arm64.json) includes the misses and slowest samples.

Opening a panel repeatedly discarded the seek indexes for the two timeline previews. Scarlet now keeps the same file open for up to five seconds behind a panel and releases it if the window hides or the file changes. Across 40 rounds including startup, the native log recorded 82 preview loads compared with 402 immediately before that change.

On the sample interview, all 20 seeks reached the requested picture in each run. The 95th percentile was 65 ms on the warm baseline and 23 and 26 ms in the final runs. Both cuts played across consecutive frames in every run. A short hitch remained when starting from the beginning. The player counted three dropped frames in each four-second run, down from five, with a longest gap of 125–127 ms. The six-second run through both cuts reported no drops. These are presentation counters. The source-frame check found no missing frames.

### Individual operations

We compared the changes with `7ab7752d2` on an Apple M3 Ultra. The table gives the 95th percentile in milliseconds for each operation. The two builds alternated on the same inputs. The review rows measure data preparation before drawing the list. The library, history and Usage rows measure local requests through JSON decoding. The export row includes the full software render with an empty cache each time.

| Operation | Pairs | Before | After |
| --- | ---: | ---: | ---: |
| Prepare the edits column for 1,500 captions across 30 requests in an hour of footage | 30 | 196.89 | 2.82 |
| Group 1,500 cuts by moment | 30 | 22.56 | 0.62 |
| Group 1,500 captions in one request | 30 | 24.76 | 0.32 |
| Refresh the library after one of 1,150 requests changes | 40 | 62.64 | 36.34 |
| Read edits, requests and notes from that project | 40 | 82.86 | 47.38 |
| Read Usage totals, breakdowns and project names for 1,984 runs in 128 projects | 40 | 8.74 | 4.48 |
| Inventory 32 projects with 6,400 render records and four folders still holding outputs | 40 | 10.38 | 7.50 |
| Look up cached audio for four seconds in a 900-clip edit with 4,000 source files | 400 | 0.84 | 0.47 |
| Look up the same audio with temporary levels | 400 | 1.47 | 0.85 |
| Export a four-second 640 × 360 interview with a rotated, masked color layer | 20 | 1,425 | 750 |

The edits column now looks for related edits by identity and time before applying the existing grouping rules. Results matched on 650 generated projects. The engine reuses validation only for unchanged records that round-trip exactly. History and library responses matched in every pair. Usage can read all six parts of its report in one request. The comparison used both request patterns on the same engine and checked every group and project label. Storage skipped render history for folders without matching files and returned the same inventory.

The color layer's transform and mask run once when the picture is stationary. Transition motion still runs on each frame. The median export fell from 1,229 to 621 ms. Decoded frames, audio and timestamps matched for every pair. A separate comparison matched 1,400 frames across five frame rates in SDR and HLG. This example measures the benefit for that effect. It does not estimate the gain for other exports.

To repeat the component checks, build the baseline separately and set `BASE` to its root. Copy the new review benchmark into the baseline's bench directory and run it in both checkouts. The original timing isolated the grouping and sorting step. The current benchmark changes one request in a populated edits column and includes the work to publish that update, since the grouping step is now private. The fixed-effects benchmark includes the color layer as well as two other examples.

```sh
pnpm --filter @scarlet/web exec vitest bench --run bench/review.bench.ts
node apps/server/scripts/bench-review-history.mjs "$BASE/apps/server/dist" 40 1150
node apps/server/scripts/bench-usage.mjs
node packages/render/bench/section-audio.mjs "$BASE/packages/render/dist" 400
node packages/render/bench/fixed-effects.mjs "$BASE/packages/render/dist" 20
```

## December 6, 2026 combined changes

Two independent passes started from the same editor. The measurements in the two December 6 sections below describe those original builds. The combined editor keeps the transcript selection and export improvements from the first pass, the media loading and history improvements from the second, and shares work across both.

We compared the originals again on the same Mac, using the [46-action test](../apps/desktop/scripts/native-playback/SURFACES.md) in one 32-project library. Over 20 rounds, 40 actions in the first build and 46 in the second finished under 50 ms at p95. Opening Media took 56 and 13 ms respectively. Both played two three-second samples without dropping a frame. This test measures the first animation callback with the requested controls present. The Media settings check can finish while individual files are still loading. The [97-project test](../apps/desktop/scripts/native-playback/MACOS.md#timing-navigation-in-the-native-editor) waits for file information and checks a second frame. Compare results within each test.

In 30 alternating pairs with 480 requests and a hand-off, the combined engine refreshed the library in 7–8 ms at p95. The originals took 24 and 20 ms respectively. Reading the same history took about 19 ms in the combined build, versus 52 and 20 ms. Responses matched. The combined version keeps validated rows across small follow-up queries while limiting their total size.

## December 6, 2026 first pass on navigation, transcripts and export

We measured on one Apple Silicon Mac. The final navigation comparison starts from `d79a25f56` so both builds show project format and disk usage. The other comparisons use `1f460549b` as the baseline. Repeated runs varied, especially when opening the audio device. The 95th percentile (p95) is the time within which 95% of trials finished. The native tests, component tests, engine requests and exports below measure different parts of the wait.

### Native navigation

Reopening the sample fell from **520 to 75 ms** at the median. Closing Media fell from **466 to 34 ms**, entering Notes from **490 to 43 ms** and switching to the project grid from **104 to 66 ms**.

We opened the bundled interview in a muted native macOS window with production assets and 96 other projects in a disposable library. After one warm-up round, each build ran the same 37 actions 20 times. Timings start at the click and require the requested content on two successive animation frames. They exclude startup, physical input, thumbnails still loading and time to the first decoded frame. These tests cover common navigation and all eleven default Settings tabs. They omit signed-in services, linked computers and optional tools.

Opening the audio device again could block the interface for over 400 ms. Scarlet now keeps one silent audio clock available for up to 15 seconds when leaving a project or closing a panel. Hiding the app releases the spare clock. The first visit can still pay the full cost. The library also reuses unchanged cards, and Settings shares simultaneous reads and builds older release notes only when expanded.

In an earlier run before the Format and Size columns landed, the median time to reopen the sample fell from 536 to 80 ms. Closing Media fell from 467 to 34 ms. The slowest p95 after the changes was 137 ms for returning to Projects. Other work was running on the Mac, so small differences and isolated slow frames are hard to attribute.

In the final comparison, 21 of 37 actions finished under 50 ms at p95, up from 17. Returning to Projects was slowest at 110 ms, followed by reopening the sample at 109 ms. Some smaller waits rose. Clearing a project selection went from 53 to 66 ms at p95, and opening Usage went from 33 to 48 ms at the median. Neither slowdown repeated in the earlier comparison. Twenty samples per action give only a rough estimate of slower frames.

The sample showed the same format and size in both library views on both builds. After navigation, muted playback advanced 29 frames in about a second on the changed build. Selecting and clearing 24 words, refining and clearing a search, and expanding older release notes also worked.

<details>
<summary>All 37 actions in milliseconds</summary>

| Native action | Median before | Median after | p95 before | p95 after |
| --- | ---: | ---: | ---: | ---: |
| Projects | 104 | 91 | 130 | 110 |
| Open sample | 520 | 75 | 550 | 109 |
| Back from settings | 68 | 63 | 81 | 88 |
| Media drawer | 95 | 65 | 102 | 76 |
| Grid | 104 | 66 | 117 | 75 |
| Clear selection | 50 | 50 | 53 | 66 |
| List | 52 | 48 | 60 | 59 |
| Leave Notes | 44 | 49 | 48 | 56 |
| New project | 50 | 50 | 54 | 53 |
| Notes mode | 490 | 43 | 499 | 52 |
| Transitions | 40 | 37 | 51 | 52 |
| Settings / Usage | 33 | 48 | 51 | 52 |
| Done | 32 | 30 | 46 | 51 |
| Select first | 45 | 49 | 50 | 51 |
| Close New project | 48 | 50 | 51 | 51 |
| Settings / Media | 33 | 34 | 43 | 50 |
| Settings / General | 33 | 34 | 48 | 44 |
| Settings / Styles | 38 | 40 | 39 | 42 |
| Transcript | 33 | 34 | 37 | 37 |
| Close Media | 466 | 34 | 471 | 36 |
| Settings / Shortcuts | 33 | 33 | 35 | 36 |
| Project menu | 33 | 33 | 34 | 35 |
| Project settings | 44 | 33 | 51 | 35 |
| Close Project settings | 466 | 33 | 509 | 35 |
| Export dialog | 49 | 33 | 51 | 35 |
| Close Export dialog | 466 | 33 | 496 | 35 |
| Select another | 34 | 34 | 35 | 35 |
| Settings / Accounts | 34 | 33 | 34 | 35 |
| Settings / Models | 33 | 33 | 35 | 35 |
| Settings / Skills | 33 | 34 | 37 | 35 |
| Settings / Advanced | 33 | 33 | 49 | 35 |
| Close Transcript | 33 | 32 | 35 | 34 |
| Close Transitions | 462 | 32 | 471 | 34 |
| Settings / Connections | 33 | 33 | 35 | 34 |
| New skill | 33 | 33 | 34 | 34 |
| Settings / About | 36 | 33 | 51 | 34 |
| New style | 29 | 27 | 31 | 28 |

</details>

### Long edits and transcripts

These are p95 times for mounted React updates in a simulated document. They exclude native layout, painting and network requests. Two comparisons ran in opposite orders. The progress test used 300 conversations and 1,500 existing events. The active row now reads its own progress. Updates used to rebuild the whole list for unused hover text. The transcript keeps normalized words for subsequent searches and changes only the highlights that moved.

| Work | Before | After |
| --- | ---: | ---: |
| One progress update, 500 samples per build | 238 ms | 4.8 ms |
| Drag across 24 words in a 9,000-word transcript, 50 and 471 samples | 197 ms | 7.4 ms |
| Refine a search with 600 matches, 255 and 2,058 samples | 11.3 ms | 1.9 ms |

Opening a long transcript still builds all its words. Building and unmounting it took about 585 ms on average in the last component run. Restoring history and then showing ten updates together took 111 ms at p95.

### Library and playback preparation

Across 40 fresh packaged engine runs per build, the first library response fell from 86 to 42 ms at p95. Closed projects with ordinary markers no longer need their timelines read to count pending decisions. That shifts work to the project the editor opens. The first workspace response rose from 19 to 38 ms and history from 8 to 20 ms. Timing all three together on each run, p95 fell from 104 to 75 ms. The fixture had 32 projects, one with 1,200 clips. A second comparison with 256 completed edits across 16 projects matched every summary field in 40 pairs. Its library p95 fell from 30 to 23 ms.

Workers now skip server setup. Connecting the editing tools fell from 233 to 182 ms at p95. There was no reliable improvement in engine startup.

With automatic loudness on a 900-cut timeline, three checks of the same playback section now share the soundtrack digest. Across 40 sections, p95 per section fell from 15.8 to 6.9 ms for whole-video loudness and from 21.6 to 9.0 ms for track loudness. Source stamps are still checked each time. These timings exclude decoding and display.

### Export

Each case used 40 alternating pairs of cold software exports of four seconds of the bundled 360p interview. Decoded frames, audio samples and timestamps matched in every pair. Each case improved in 38 pairs. Tail times varied under load, including a slower p95 for rounded blur in the first batch of 20.

| Effect | Median before | Median after | Pooled p95 before | Pooled p95 after |
| --- | ---: | ---: | ---: | ---: |
| Blurred, desaturated 1080p photo overlay | 1.31 s | 0.49 s | 5.11 s | 0.82 s |
| Large rounded blur on moving footage | 1.93 s | 0.98 s | 3.04 s | 1.88 s |

Scarlet filters stationary photos once when their effects allow it. On opaque video it can reuse the rounded edge while the picture changes. These figures apply to the two tested effects and software encoding.

### Repeat the comparisons

Follow the [native navigation instructions](../apps/desktop/scripts/native-playback/MACOS.md#timing-navigation-in-the-native-editor). For the other comparisons, build both checkouts and point `baseline` at the unchanged checkout. Run the component benchmarks with the same benchmark files in both checkouts. For packaged engine measurements set `SCARLET_BENCH_ENGINE` to the corresponding executable and repeat the editor command, alternating builds. For the export numbers we ran the last command twice.

```sh
pnpm --filter @scarlet/web exec vitest bench --run bench/activity.bench.tsx bench/transcript-hour.bench.tsx --maxWorkers=1
node apps/server/scripts/bench-editor.mjs 2 600 48 --layered
node apps/server/scripts/bench-library.mjs "$baseline/apps/server/dist" 40
node apps/server/scripts/bench-normalized-playback.mjs "$baseline/apps/server/dist"
node packages/render/bench/fixed-effects.mjs "$baseline/packages/render/dist" 20
```

## Comparing edits, review and delivery

Build both checkouts before comparing them. Use the same machine, recording, encoder and quality. Alternate the order and keep other render jobs idle during timing. Run these from the candidate checkout, with the two shell variables pointing to your baseline checkout and a local camera recording.

```sh
node apps/server/scripts/bench-applied-edits.mjs "$baseline/apps/server/dist" 9 50
node apps/server/scripts/bench-applied-edits.mjs "$baseline/apps/server/dist" 9 600 --detached
node apps/server/scripts/bench-shifted-stills.mjs "$baseline/apps/server/dist" "$recording" 3
pnpm --filter @scarlet/web exec vitest bench --run bench/timeline.bench.tsx
node apps/server/scripts/bench-camera-export.mjs "$recording" "$baseline/packages/render/dist" 3
```

The save comparison fixes the editorial decisions and checks the resulting review data. The still comparison requests the same six source frames before and after an earlier trim. Each position gets a thumbnail and a monitor picture. It measures the engine. Use the native playback measurements above for jumps, visible pictures and stalls.

For delivery, use at least five minutes of constant-rate footage with sound. Each run starts with an empty cache, exports 25 shots, then repeats, zooms one shot, changes its volume and removes half a second near the beginning. The comparison checks picture times, sound continuity and matching encoded audio. If the baseline loses sound, apply the same sound repairs to both builds before comparing speed. Set `SCARLET_BENCH_OUT` to a new directory to keep the first ten movies. Allow space for those full-size exports. Compare shots and sound at the cuts against the original, since matching two builds alone can miss a shared defect. Keep recordings and results local.

## Reusing stills after caption edits

On the bundled sample, revisiting six positions outside a restyled caption took **563 ms before and 2.4 ms after**. A second run took **902 ms before and 6.6 ms after**. Each figure is the median of five alternating comparisons against `303fe9b84`. The engine returned the same bytes for all six thumbnails and six monitor pictures. These timings exclude display and continuous playback. Transitions still use the complete version.

After building both servers, run `node apps/server/scripts/bench-restyled-stills.mjs <baseline server dist directory> 5` from the repository root.

## Rechecking cached playback

The playback log now counts dropped and total frames over the same interval, including the last partial second on pause. Earlier `dropped` lines compared new drops with the video's lifetime total. For older logs, subtract both counters between matching media events on the same video. Skip intervals that cross a reload.

When drops occur, `ms` gives the interval length and `maxGapMs` the longest gap between window updates or the interval endpoints. `seek`, `waited` and `hidden` mark intervals with a seek, a waiting event or a hidden document. A short gap means the window kept updating. It cannot tell us which video frames reached the screen.

We also tried remembering the last playback section's render calculation. Checking one four-cut section repeatedly fell from 63 to 20 microseconds per check, but rotating through twelve sections rose from 76 to 86 microseconds. We left that change out.

## December 6, 2026 second pass on the workspace, history and audio

Compared with `1f460549b` on the same Mac. The timings below are p95 in milliseconds for individual operations. The first two rows measure synchronous React work before drawing. The engine rows include the database and response decoding. The audio rows start with saved loudness measurements and exclude encoding.

| Work measured | Before | After |
| --- | ---: | ---: |
| Ten background updates with 300 previous requests | 156 | 20 |
| Switch the editing model with the same history | 267 | 0.8 |
| Refresh the library after one of 480 requests changes | 48 | 13 |
| Read the edits, requests and notes for that project | 56 | 26 |
| Check saved audio levels for 300 cuts among 800 media files | 184 | 35 |
| Apply those levels before mixing | 199 | 32 |

The history comparison alternates builds for 30 pairs and checks matching responses. Keeping recently validated rows has a small first-read cost. In a separate 320-request trial the first library read rose from 25.7 to 27.1 ms at the median, while reading the library and history together fell from 59.7 to 41.1 ms. At 1,150 requests the repeated history read still took 55 ms at p95. The audio comparison ran 20 pairs with generated sound. A separate sample preview and export matched frame for frame and sample for sample, including timestamps.

Build both checkouts and run the following from the candidate, with `baseline` pointing to the other checkout. For the React comparison, run the same activity benchmark against both builds. Keep other CPU-intensive jobs idle during comparisons.

```sh
pnpm --filter @scarlet/web exec vitest bench --run bench/activity.bench.tsx
node apps/server/scripts/bench-review-history.mjs "$baseline/apps/server/dist" 30 480
node packages/render/bench/playback-levels.mjs "$baseline/packages/render/dist" 20
```

The storage scan behind Usage reads up to eight projects at a time. On a busy Mac, the median across 25 alternating pairs fell from 30 to 9 ms for 32 projects and from 297 to 91 ms for 128 projects. These timings cover the engine inventory, before the desktop measures file sizes. Both builds returned the same entries in the same order.

On 20 fresh native renderer loads with the engine already running, the sample interview controls appeared in 213 ms at p95, down from 629 ms. The first Media drawer with its poster took 16 ms instead of 335 ms and the first Transcript with its words took 30 ms instead of 330 ms. The first decoded picture visible to the renderer took 346 ms at p95 in the new build. This fixture used the bundled interview in a 32-project library with local production assets. Timing starts at navigation for the workspace and at the click for each panel. Machine load affects these results.

The [native interface benchmark](../apps/desktop/scripts/native-playback/SURFACES.md) measures 46 interactions in a running Scarlet window. Check initial video readiness and playback separately. Starting audio output while WebKit attached the first video could block the next picture for over 400 ms on this Mac. Check the frame intervals after the workspace appears as well as the time to reach its controls.

Across 60 consecutive rounds in one 1280 × 800 window (20 followed by 40), 44 of the 46 actions took less than 50 ms at p95. Opening the interview took 76 ms and Usage took 53 ms. In the original 20-round comparison those two actions took 484 and 38 ms. Usage varied with machine load and reached 495 ms once, so the faster inventory scan alone does not establish an improvement for that screen. The Media drawer fell from 239 to 27 ms, Notes mode from 472 to 40 ms and returning to Projects from 84 to 38 ms. These runs preceded the addition of format and size columns in the project library.

Closing a drawer restores preview players. Leaving their old files attached until garbage collection made later rounds progressively slower. Releasing detached players explicitly kept the selected video in place and brought the 40-round p95 for returning from Notes to the edit from 63 to 31 ms in paired development runs.

After integrating the project library update at `d79a25f56`, both 20-round runs passed on the same Mac. All 46 actions across the 12 routes had a p95 below 50 ms in each run. Across the 40 samples per action, the slowest p95 was 39 ms for Usage. Opening the interview took 33 ms, the Media drawer 37 ms, Notes mode 38 ms and Projects 38 ms. Five of 1,840 individual actions took at least 50 ms, including a 2,765 ms pause while opening Notes. Both three-second playback samples completed with zero dropped frames. These figures describe a running window on the sample library. They exclude launching the app and engine.

## December 5, 2026 cache and timeline measurements

On one busy Mac, compared with `1f7aad8c4`. These timings measure individual operations.

| Work measured | Before | After |
| --- | ---: | ---: |
| Export eight seconds after changing the color of a two-second caption | 6.38 s | 1.44 s |
| Find matching preview records among 900 sections, per seek | 1.59 ms | 0.054 ms |
| Calculate a moving waveform over 60 frames, 1,800 clips | 7.53 ms CPU | 2.05 ms CPU |

Restyling captions rebuilt one of four picture sections. Projects with a saved caption style may rebuild caption-free sections once. Five alternating comparisons on the bundled 360p sample matched decoded video, audio and timestamps. After building both versions, run `node packages/render/bench/edited-playback.mjs <baseline render dist directory> 5`. The masked inset cases also exercise the separate stationary mask work in #1222.

Run `node apps/server/scripts/bench-preview-lookup.mjs` after building the server. Five alternating batches of 32 database lookups returned the same ordered candidates. Building the index took about 4 ms and eight extra pages on this fixture. The lookup excludes file validation, decoding and display.

The waveform measurement includes building the lookup and sampling 500 bars while moving a 30-second window through an hour. With speed changes on every twelfth clip the same work fell from 14.57 to 2.65 ms of processor time. For elapsed times run `pnpm --filter @scarlet/web exec vitest bench --run bench/timeline.bench.tsx -t 'pan a 30' --maxWorkers=1`.

These changes showed no clear improvement in playing an already cached file. Both versions crossed the two cuts without stalling in paired native macOS trials, but the player reported similar numbers of dropped frames.

## December 4, 2026 speed review

The clearest gains were opening the project library, reading long transcripts, and exporting footage with a fixed mask. These measurements compare `a21ec9977` with the changes on the same Mac. Other jobs were running, so small timing differences are inconclusive. All projects were disposable.

| Work measured | Before | After |
| --- | ---: | ---: |
| JavaScript in the entry file before the native handshake | 626 KB | 68 KB |
| First library response, 32 projects | 92.1 ms | 46.4 ms |
| Saved versions read to count outstanding edits in that library | 65 | 34 |
| First workspace response, 1,200 clips | 7.0 ms | 4.6 ms |
| Repeat workspace response | 4.8 ms | 3.5 ms |
| Requests to open an uncached hour of continuous transcript | 60 | 6 |
| Find the remaining timeline gaps among 500 removals and 250 displayed cuts | 7.0 ms | 0.057 ms |
| File scans for four simultaneous first reads of one recording | 4 | 1 |
| Encode an hour of waveform data for storage | 2.2 ms | 0.07 ms |
| Decode the saved waveform | 0.85 ms | 0.10 ms |
| Six-second export with a fixed circular mask, Mac hardware encoder | 2.96 s | 1.06 s |
| Same export, software encoder | 2.73 s | 0.51 s |

**Opening and editing.** The entry sizes are uncompressed production builds. React loads separately in both builds. The editor still loads after the native handshake, and release notes load only when needed. Startup recovery and problem reporting remain available if the editor fails. Time to an interactive native window was not measured.

Library and workspace times are medians from nine alternating pairs of fresh engines using `node apps/server/scripts/bench-editor.mjs 1 600 48 --layered --media`. The library skips scanning joins when no cut needs them and shares recent versions while counting edits. The workspace sends already validated timeline data directly. The gap and waveform rows time individual calculations. The waveform format stayed byte-compatible. A ten-minute waveform took less processor time but about the same elapsed time to build.

**Playback and import.** Transcript reads combine up to ten consecutive minutes while keeping individual minutes reusable. Tests cover unfinished alignment, gaps, minute boundaries and failed reads. Playback changes only the words entering or leaving the sentence highlight. Simultaneous media reads share a scan until the file changes or the last reader cancels. No transcription model, playback buffer size or cache format changed.

**4K cache check.** In one run of `packages/render/bench/editor-media.mjs` on the updated build, the engine prepared the first playback section in 862 ms from the original, 619 ms from the smaller preview copy, and about 1 ms when already cached. Six source thumbnails took 1.41 s from the original and 0.22 s from the preview copy. A 12-second 1080p export from this generated 4K source took 3.08 s cold and 56 ms cached. These compare cache states within the same build.

**Export quality.** The export rows are medians of five alternating pairs using the bundled 360p sample at 30 fps, keeping seconds 1–4 and 8–11 as two sections. Both sections had the same fixed circular mask. A repeat export reused both sections and took about 39 ms with hardware encoding. Ordinary unmasked exports showed no reliable gain of that size. Fixed masks, eligible freeze frames and static caption blur masks avoid repeating work on every frame.

All 180 decoded frames matched with software encoding. Frame times and decoded audio matched the original for both encoders, including cached exports. Mac hardware encoding varied slightly even between runs of the original build. In four additional masked exports per build, each frame scored at least 0.998 against the first original export on the structural similarity scale, where 1 is identical. Transparent footage with rounded borders also varied in a separate test of the original renderer. The new mask shortcut excludes that case. Native presentation latency, Windows and Linux remain unmeasured in this pass.

### Risk in this patch

The two changes most worth testing on other machines are **medium risk**.

- **Reusing a fixed mask.** A mistake could freeze transparency that should change. Animated masks and footage with varying transparency keep their existing rendering path. Compare moving edges, frame timing and caption blur on Windows and Linux.
- **Sharing simultaneous file scans.** Cancelling one import must leave other readers running. Replacing a file must discard the earlier result. Automated tests cover both cases. A useful follow-up is to repeat them on a slow external drive.

The remaining changes are lower risk. The main things to watch are startup recovery when the engine fails, transcript selection during playback, and reading older projects. No cache validity checks were relaxed.

### Changes left for separate testing

| Risk | Possible next change | What to verify first |
| --- | --- | --- |
| Medium | Fingerprint while copying on drives that cannot clone files | Measure first playable frame and total import time. Reject files changed during the copy. Automatic import already links or clones when possible. |
| Medium | Draw only visible paragraphs of very long transcripts | Preserve selection across pages, search, keyboard navigation and following the playhead. |
| High | Run more cache, export or transcription jobs together, or fetch more playback sections ahead | Measure stalls, seek latency and memory while editing 4K footage. Background work has previously slowed both playback and transcription. |
| High | Reuse previews with fewer checks on the source file or selected audio track | Prove that replacing or relinking footage and switching tracks can never return stale pictures or sound. |
| High | Copy compressed video across cuts or combine more export sections | Compare every frame and audio timestamp across joins, variable frame rates, effects, cancellation and resumed exports. |

## Earlier measurements

Measured on an 18-core Apple M5 Max running macOS 26.6.2. Timings are wall time. Engine benchmarks use throwaway libraries. FFmpeg 9.0.2, Whisper, Uhm and speaker identification run locally. Renderer benchmarks use a headless DOM unless a measurement identifies the native window. Physical input-to-display latency and Windows GPU performance are unmeasured.

## November 16 follow-up on large edits and media review

These macOS measurements compare GitHub main at `870c0000` with the performance branch on the same fixtures.

| Operation | Main | Performance branch |
| --- | ---: | ---: |
| Return the first edited monitor JPEG for the bundled 360p sample | 226.16 ms | 64.74 ms |
| Reopen a preview with one of 48 proposed cuts restored | 8.68 ms | 4.34 ms |
| Read project metadata and the track summary through the agent tool | 11.63 ms | 5.72 ms |
| Find an exact phrase in an 18,000-word transcript, first search | 52.29 ms | 41.51 ms |
| Repeat the exact phrase search | 2.11 ms | 1.04 ms |
| Process 60 playback-clock updates with 360 cut gaps visible | 9.31 ms | 2.24 ms |

The first three rows are medians from five alternating pairs of fresh loopback engines. Each project had two 600-shot tracks. The monitor test then imported the sample, assembled two ranges, requested an edited frame and checked that a repeat returned identical JPEG bytes. The measurement ends at the engine response. Run `node apps/server/scripts/bench-editor.mjs 1 600 48 --layered --tools --media` in each built checkout.

The search medians cover five generated two-hour transcripts. The first response transferred 148,236 bytes, including the exact word order used to identify stale edit references. The previous tool read 1,721,482 bytes of timed transcript. Repeat searches reuse the word order until it changes. Run `node packages/mcp/bench/transcript.mjs 5 7200`. The playback measurement is mean elapsed time per batch in the mounted, headless renderer benchmark at `apps/web/bench/timeline.bench.tsx`.

## Large projects, long runs and warm caches

These comparisons use synthetic projects on macOS and the working checkout based on `4755d5e5` before and after the performance changes. Each row times the named operation. The conversation read includes request handling and JSON parsing inside the engine. React timings use a headless DOM. The playback-fragment timing ends when the engine locates an already-encoded fragment.

| Operation and fixture | Before | After |
| --- | ---: | ---: |
| Renderer entry bundle at the native startup handshake, uncompressed | 245,398 bytes | 32,895 bytes |
| Load conversations for 80 finished requests, 1,200 events | 81 requests, 3.14 ms | 1 request, 0.94 ms |
| Queue an edit in a project with 801 media assets | 2.89 ms | 0.34 ms |
| Prepare an agent prompt after 4,000 events | 11.69 ms | 2.13 ms |
| Read another page of a cached 1.94 MB transcript | 0.74 ms | 0.056 ms |
| Build the review list for 1,500 named cuts | 37–48 ms | 0.6–0.8 ms |
| Classify 1,500 mixed zoom and audio edits | 38–47 ms | 0.43–0.61 ms |
| Group 1,800 frame checks in the activity history | 159 ms | 1.41 ms |
| Group 1,800 colliding timeline markers | 54.4 ms | 0.91 ms |
| Process 60 playback-clock updates with 360 visible cut gaps | 123 ms | 38.3 ms |
| Poll playback-cache status for 300 recordings, 75 already published | 17.05 ms | 7.40 ms |
| Locate a cached playback fragment among 3,000 sources and 600 shots | 7.35 ms | 0.092 ms |

The numbers are warm medians. The ranges cover repeated runs on the same fixtures. Returned edit lists, classifications and review reasons matched across 500 randomized cases. The conversation comparison checked every returned task and event in order. Installing the sparse event index in a synthetic library with 40,000 events took 14 ms once. The next database open took 0.64 ms.

On the shipping branch, the renderer starts the native handshake while loading the startup screen. Compared with GitHub main at `a617a44e`, the uncompressed entry bundle fell from 247,100 to 34,681 bytes. The 1,500-cut list took 55.82 ms before and 0.81 ms after. All 600 additional comparisons of review lists, cut reasons and edit kinds matched, including skipped calls and mixed edits. In the matched headless renderer benchmark, grouping 1,800 markers fell from 57.9 to 0.27 ms. Sixty playback updates with 360 visible cut gaps took 143.1 ms before and 5.08 ms after, using the median of three trial means.

The media drawer and header share cache polling. A regression test with both mounted checks one initial request, one read per invalidation and zero extra renders for an unchanged result. Export tests remove the intermediate mixes after caching the program audio and verify that the next export reuses identical AAC packets.

A native macOS check uncovered a 21.35 ms video offset when joining cached preview sections with AAC audio. The remux now preserves the zero origin and reuses the encoded sections. Both output streams in the 14-second fixture start at zero and last 14 seconds. All 420 decoded picture hashes match the original sections in order.

The paused-seek check used an 18-second, 640×360, 30 fps source with its frame number encoded in a black-and-white pattern. The edit keeps source seconds 0–4, 6–10 and 12–18. After three trusted timeline scrubs in the muted, nonactivating macOS window, a 30 Hz window capture first showed the exact source frames 36, 381 and 189 at 31, 18 and 39 ms after release, respectively. Playback crossed both joins with consecutive frames 34 ms apart. These are three individual warm seeks on generated footage. Native 4K and Windows timings for this revision remain unmeasured.

## Opening a project and editing

The fixture contains 32 projects. Its active project has 32 previous edits with associated tasks and notes, one hour of source dialogue with 9,600 timed words, and a 50-minute timeline with 600 five-second clips. The two-camera variant adds 600 synchronized inset clips. The batch removes 48 separate pauses. Each trial starts a fresh engine process and a separate copy of the fixture.

Before is commit `897354c`. After is the optimized working tree. The following medians alternate independently packaged Node 24.22.2 engines with filesystem caches warm, seven pairs for one camera and five for two. The raw samples include system and concurrent workload variation. The small import fixture is a separate 20-second 640×360 H.264/AAC file.

| Operation in ms | One camera before | One camera after | Two cameras before | Two cameras after |
| --- | ---: | ---: | ---: | ---: |
| Process to engine ready | 47.94 | 47.58 | 47.91 | 50.66 |
| First authenticated request | 10.49 | 10.11 | 10.77 | 10.52 |
| 32-project library | 2.31 | 2.27 | 2.34 | 2.27 |
| First workspace snapshot | 5.5 | 5.3 | 9.54 | 10.12 |
| Repeated workspace snapshot | 3.67 | 1.62 | 7.18 | 3.42 |
| Edit, note and task history | 2.82 | 2.54 | 2.52 | 2.51 |
| 30-second transcript page | 4.94 | 4.54 | 4.46 | 4.71 |
| Next transcript page | 4.2 | 3.79 | 3.92 | 3.83 |
| Queue first-cut task | 1.61 | 1.5 | 1.86 | 1.78 |
| Claim first-cut task | 1.24 | 1.17 | 1.37 | 1.29 |
| Agent tool server startup and handshake | 60.35 | 58.14 | 63.12 | 61.69 |
| Submit 48 dialogue removals | 33.08 | 17.64 | 75.06 | 35.7 |
| Open their diff immediately | 1,636.32 | 12.8 | 4,985.96 | 18.04 |
| Read proposal for a dialogue assessment | 15.54 | 1.8 | 30.97 | 1.02 |
| Open individual cut review | 7.19 | 2.91 | 11.03 | 4.95 |
| Preview with one removal restored | 15.93 | 8.89 | 35.91 | 18.94 |
| Approve with one removal restored | 17.85 | 10.36 | 40.23 | 23.16 |
| Apply one ripple cut | 26.71 | 14.41 | 68.94 | 31.18 |
| Undo that cut | 26.38 | 9.17 | 52.59 | 18.68 |
| List versions | 1.03 | 0.9 | 1.22 | 1.48 |
| Agent reads the project | 5.29 | 5.62 | — | — |
| Agent reads the current cut summary | 8.03 | 4.64 | — | — |
| Search 9,600 words via the agent tool | 13.34 | 14.28 | — | — |
| Propose caption track from the transcript | 168.72 | 121.96 | — | — |
| First import JPEG, 360p sample | 22.91 | 23.54 | — | — |
| Import the sample into playable storage | 17.4 | 17.23 | — | — |
| First sample waveform request | 26.64 | 26.94 | — | — |
| Repeated sample waveform request | 1.3 | 1.43 | — | — |
| Assemble two source ranges | 10.45 | 4.03 | — | — |
| First edited monitor JPEG, sample | 44.24 | 43.04 | — | — |
| Repeat the same monitor JPEG | 0.73 | 0.76 | — | — |

[Per-run measurements](benchmarks/editor-macos-arm64.json)

A second experiment isolates React work on the same component tree. Three alternating runs used the production React environment. The median of the run medians for mounting and releasing the library moved from 10.62 to 10.10 ms, and the sample interview workspace from 2.50 to 2.09 ms. Applying an unchanged 32-project library refresh dropped from 1.23 to 0.03 ms. The isolated component comparison holds the rest of the UI constant. The editor reuses static icon shapes and skips publishing identical library snapshots.

## Timeline interaction and media

| Operation | Before | After |
| --- | ---: | ---: |
| Hover to first still request, simulated 16 ms display interval | 106 ms | 16 ms |
| Decoder seeks during a 240-move drag at 250 Hz, including release | 242 | 62 |
| 128 random original-footage lookups on 1,800 clips | 0.321 ms | 0.011 ms |
| Initial original-comparison waveform layout on those clips | 5.07 ms | 0.35 ms |
| Eight cached filmstrip frames spanning 6 seconds | 34.9 ms | 35.0 ms |
| Eight cached filmstrip frames spanning 55 seconds | 137.5 ms | 47.3 ms |
| Eight cached filmstrip frames spanning 120 seconds | 101.0 ms | 55.7 ms |
| Six authenticated source-thumbnail cache misses, prepared proxy available | 1,514 ms | 178 ms |
| Six edited thumbnails on the same cut, original versus prepared proxy | 2,491 ms | 228 ms |

Drag release commits the exact endpoint. Sixty playback-clock updates took 3–10 ms total across repeated headless runs, with no consistent difference. The hover and drag measurements end when the renderer dispatches the request. The JPEG measurements include FFmpeg decoding. A short filmstrip stays on a single sequential decode. Sparse strips seek in bounded groups. Frame tests covered fractional rates and the last frame. The UI rechecks completed source proxies and observes completed cut previews and exports immediately over the project socket. The HTTP fallback remains available across reconnects and when an export continues in another project.

Production media settings were tested on a 32.07-second, 3840×2160 H.264/AAC recording at 30000/1001 fps. Three passes used independent cache directories. The comparison is explicit VideoToolbox decoding versus the selected Automatic policy on this Mac. Both use hardware encoding. The edit contains three ranges totaling about 12 seconds.

| Media operation | VideoToolbox | Automatic |
| --- | ---: | ---: |
| Eight-second 480p source preview | 2.63 s | 1.01 s |
| Checkpointed 540p full source proxy | 6.53 s | 2.60 s |
| First four-second playback fragment from originals | 1.21 s | 0.75 s |
| First fragment with a prepared proxy | 338 ms | 363 ms |
| Cached fragment repack from the original-source run | 26 ms | 29 ms |
| Cold full-cut preview | 3.91 s | 1.57 s |
| Full-cut preview with every segment cached | 33 ms | 27 ms |

Repeated file probing dropped from 54 ms to under 0.2 ms in a separate baseline comparison. Source metadata is keyed by tool, file identity, size and timestamps. A full waveform on the 32-second source took 86 ms and 128 range reads took 0.67 ms. Delivery used its existing encoder settings. The 12-second 1080p export took about 1.4–1.8 s cold and 34–60 ms with all segments available across the trials.

## First-cut dialogue

The inference fixture used 120 seconds from a 58-minute, 8.82 GB 4K interview. All model files were already installed. A local import on APFS became playable in 160 ms. Finishing the background SHA-256 took another 3.44 s. The ordinary 223-word transcript was available in 0.91 s with speaker labels 2.42 s later, compared with 0.94 s and 4.08 s previously.

| Local first-cut operation | Before | After |
| --- | ---: | ---: |
| First fully labeled page, cold analysis, paired runs | 6.23–6.47 s | 2.92–3.87 s |
| All three overlapping pages, cold analysis, paired runs | 9.00–9.25 s | 3.50–4.09 s |
| Worst interval on a 10 ms engine timer during the cold scan | 715–811 ms | 13–20 ms |
| Scene and activity inspection of a four-second source window | 1.31 / 1.37 s | 0.73 / 0.74 s |

Three additional optimized runs measured 3.08 s to the first labeled page, 3.68 s for all cold pages, 3.30 s with warm models and cleared pages, and 0.41 ms to reopen all three saved pages. All-page evidence hashes matched in the paired trials. During a packaged inference run, pausing reaped the detector process in 8 ms, saved zero incomplete pages, and a retry returned the expected acoustic hits.

The complete first-cut test used a 15.908-second generated basil lesson, an existing ChatGPT sign-in, the ordinary Scarlet agent host, and the same default Codex CLI and prompt. Only generated speech and a solid-color picture were supplied. Each build got one live provider trial.

| Seconds after queuing the brief | Baseline | First iteration | Final |
| --- | ---: | ---: | ---: |
| Dialogue scan started | 24.6 | 11.9 | 8.0 |
| Dialogue scan finished | 27.8 | 12.8 | 8.7 |
| Full source assembled | 27.8 | 16.5 | 12.3 |
| First cut ready for human review | 58.5 | 34.0 | 30.0 |
| Recommendation save requested | 74.5 | 43.4 | 39.5 |
| Agent task finished | 82.3 | 48.5 | 44.7 |
| Tool calls / failed calls | 17 / 1 | 17 / 1 | 15 / 0 |

Each proposal removed the repeated take and adjoining silence and kept both intended phrases. The final proposal removed source seconds 5.416–11.891 and left the decision with the editor. Both earlier runs tried to open the workflow by its exact name and had to recover. The final tool accepts the exact name or ID within the enabled workflows. Reading a proposal for a dialogue assessment also skips the unused timeline diff. Provider variance, concurrent working-tree changes, and the packaged baseline versus development engine and MCP in the later runs limit attribution of the end-to-end difference.

## Experiments and stopping point

- Changed the order of dialogue analysis so one acoustic window can run while recording-wide speaker matching completes. On a five-minute, six-page test, pipelining reduced completion from 13.56–14.19 s to 8.55–8.94 s. The first fully labeled page took about one second longer in that workload. The engine bounds queued work and checkpoints only complete evidence.
- Moved native Uhm inference into a cancellable child process. The engine can answer playback and edit requests while inference runs. Compared two, four and eight speaker threads. Four improved identification throughput while eight gained about 0.14 s per minute of audio for twice the thread budget. The CoreML experiment ran slower and changed probabilities. A separate 30-second Uhm inference test measured 27–43 ms to open the model session and 342–387 ms for the first inference. Per-page process isolation kept cancellation straightforward.
- Reused a bounded set of validated timeline snapshots and verified descending ripple deletions from the original ranges and resulting joins. Other layouts retain the general verifier. Tests compared partial selections against exhaustive replay on more than 21,000 eligible generated cases, including multi-camera edits, fractional frame rates and half-frame boundaries.
- Compared hardware and threaded H.264 decoding, with and without a concurrent real dialogue scan. Under contention, first playback from originals fell from 1.90 s to 1.21 s at the median and from 2.45 s to 1.40 s at p90. Scan p90 rose from 772 to 842 ms. Automatic threaded decoding is limited to Apple Silicon Macs with at least 16 available logical cores.
- Tried software preview encoding. With concurrent scanning, proxy-fed playback p90 rose from 823 to 872 ms and median dialogue-page latency rose from 649 to 794 ms. Kept hardware encoding. The delivery control and sub-3 ms library query provided little leverage in these tests. In the final live run, the 14.7 seconds after the reviewable proposal included second-pass inspection, the recommendation and the agent’s summary.
- Compared preview and original source clocks before reusing cached pictures. Confirmed matching decoded frames, timestamps and audio on the decoder experiment. VFR, alpha, ambiguous video streams, stale media and inadequate resolution use the original when the proxy cannot establish the same picture. Frame-accurate source inspection tools continue to request originals. On upgrade, preview segments and render files that may have used an older picture origin are revalidated or rebuilt on demand.

## Verification

The workspace build, TypeScript checks, and all 554 Vitest tests passed. The final packaged engine also passed the desktop smoke test with bundled media tools. It imported footage, rendered a captioned change, approved it, listed the agent tools, and shut down on stdin close. A separate three-run check on that final executable measured 13.19 ms for the single-camera 48-cut diff and 122.14 ms for caption generation.

## Reproduce

Run from the checkout with dependencies installed. The engine and renderer suites do not launch a window. To use the media tools shipped on this Mac, set the bin directory before running the benchmarks.

```sh
pnpm build
export SCARLET_BIN_DIR="/Applications/Scarlet.app/Contents/MacOS"
node apps/server/scripts/bench-editor.mjs 7 600 48 --media --tools
node apps/server/scripts/bench-editor.mjs 5 600 48 --layered
pnpm --filter @scarlet/web exec vitest bench --run bench/timeline.bench.tsx
pnpm --filter @scarlet/web exec vitest bench --run bench/activity.bench.tsx
NODE_ENV=production pnpm --filter @scarlet/web exec vitest bench --run bench/open-workspace.bench.tsx
pnpm exec tsx packages/render/bench/filmstrip.ts
node packages/render/bench/editor-media.mjs
```

The live editorial trial is opt-in. This command uses the signed-in macOS Codex CLI, creates its own synthetic footage, and consumes one hosted editing run.

```sh
node apps/server/scripts/bench-first-cut.mjs --live-codex
```

The editor script prints p50 and p95 for each stage. Set `SCARLET_BENCH_ENGINE` to the absolute path of a current packaged engine to include its real process startup and agent tool server. Add `SCARLET_BENCH_IMPORT=1` to the dialogue run to measure the initial full-file import and background fingerprint. The media script generates a synthetic 4K source by default. It also accepts a local H.264 recording. For local inference and contention, point `MODELS` at an existing Scarlet model cache. The scripts use disposable copies and prohibit model downloads.

```sh
MODELS="/path/to/local/models" node apps/server/scripts/bench-dialogue.mjs "/path/to/interview.mp4" 122 120 3
MODELS="/path/to/local/models" node apps/server/scripts/bench-preview-contention.mjs "/path/to/30-to-60-second-4k-excerpt.mp4"
```

## Second performance pass

The second pass compares against the first optimization commit, `2786882`. The mounted UI comparison uses `4e7ebd4` to hold the review layout constant. Production media tests used the Mac and bundled FFmpeg described above. The engine comparison alternated five pairs of independent Node 24.22.2 development engines per workload, using throwaway libraries and the same requests. These timings include response transfer and client JSON parsing.

| Editing operation | Before | After |
| --- | ---: | ---: |
| Open 24 separate caption corrections on a 600-shot timeline | 512.8 ms | 10.8 ms |
| Open 24 separate audio level corrections on that timeline | 67.4 ms | 12.6 ms |
| Reopen a previously previewed selection, two-camera timeline | 54.6 ms | 17.6 ms |
| Approve that selection | 63.0 ms | 11.2 ms |
| Apply a ripple cut to the same edit | 106.5 ms | 61.7 ms |
| Generate captions for the same edit, via the agent | 420.8 ms | 200.6 ms |
| Import a 2,400-shot Resolve timeline with metadata | 172 ms | 15 ms |
| Import that timeline with clip names and linked camera audio | 660 ms | 50 ms |
| Save a finished 128 MiB file to local disk | 49.4 ms | 22.2 ms |

Scarlet uses the saved before/after diff to identify independent, nonoverlapping edits to clip gain, opacity, caption text or caption style. Batches with ambiguous ownership still use the replay verifier. A seeded comparison produced identical full diffs in 1,500 cases and the same assignments as exhaustive replay in 194 eligible fractional-time caption batches. Another 7,000 partial selections on 1,000 eligible timelines matched direct application of the chosen edits. [Engine and native transfer trials](benchmarks/editor-second-pass-macos-arm64.json)

The two-camera timeline has 1,500 shots on each camera and 120 proposed removals. Restoring a cut now returns the draft alone, reducing the response from 2.80 MB to 0.96 MB. Approve can reuse the exact immutable version the editor previewed. The engine keeps up to 32 selection keys and checks that the corresponding stored version still exists. Initial workspace reads and opening the library showed no consistent improvement in this comparison. Seven more alternating pairs of packaged engines measured 49.5 versus 49.0 ms to engine ready, 59.8 versus 59.5 ms to connect the editing tools, and 119.9 versus 70.7 ms to generate captions for the single-camera fixture.

The Resolve import fixture includes 600 source assets. Scarlet indexes paths, clip IDs and names once, preserving the previous source-overlap and unused-clip tie breaks. The export-save measurement used eleven alternating transfers per build through the engine and a headless Reqwest/Tokio client matching the native save path. The saved files had identical SHA-256 hashes. Whole-file saves use 1 MiB blocks. A paused playback reader consumed 192 KiB of the source on both builds.

### Live interaction

| Mounted renderer workload | Before | After |
| --- | ---: | ---: |
| Drag to select 24 words in a 900-word transcript | 99.8–101.3 ms | 7.6–9.4 ms |
| Select the same words with Shift+Right | 106.4–106.8 ms | 7.1–8.6 ms |
| Ten background updates with the transcript open | 41.7–41.9 ms | 0.044–0.045 ms |
| Ten live task events with 300 edits in the workspace | 10.6–12.2 ms | 0.80–0.86 ms |
| Transcript page requests during a one-second scrub over an hour | 59 | 2 |

Each UI timing is a range of medians from two alternating comparisons in a headless DOM. The transcript limits selection updates to the affected paragraphs. It coalesces transient positions during a drag and loads the release position immediately. An open conversation still renders events belonging to that conversation. Searching 1,500 edits took about 0.2 ms per keystroke with the existing implementation.

### Transcript, captions and audio sync

The transcript fixture contains two hours of dialogue, 18,000 words, overlapping speech and 3,600 source clips including a synchronized muted camera. Five independent runs used the real engine routes, SQLite repository and an in-memory agent tool connection.

| Operation | Before | After |
| --- | ---: | ---: |
| Read the first minute of transcript | 9.46 ms | 4.96 ms |
| Read another minute | 7.30 ms | 0.46 ms |
| Search a phrase for the first time | 20.0 ms | 13.4 ms |
| Repeat a phrase search | 20.5 ms | 0.46 ms |
| Propose 2,528 captions | 250.1 ms | 107.6 ms |
| Sync separate audio over one hour | 191.7 ms | 141.8 ms |
| Deliver newly committed words to a waiting tool | 1,400 ms | 0.62 ms |

Search now transfers 5,731 bytes of matches and context instead of 1,721,482 bytes of transcript. A bounded cache reuses the stored document across pages, checks for rewrites and projects current voice roles. Caption generation groups audible source clips and matches words through overlaps. The audio-sync result kept the same 2.5-second offset. The handoff experiment timed the interval after a controlled transcription completed. It excludes recognition time.

### Video decoding and cache preparation

| Real media operation | Before | After |
| --- | ---: | ---: |
| Six scrub stills from a 90-second 4K recording while its proxy was in progress | 1,493 ms | 145 ms |
| First four seconds of edited playback from the same published checkpoint | 665 ms | 258 ms |
| Plan the segment cache for 900 shots and 4,000 project assets | 95.9 ms | 17.5 ms |
| Cold original JPEG at the start of a 58-minute 4K AVC recording | 214 ms | 114 ms |
| Cold original JPEG at 6.3 seconds on that recording | 450 ms | 346 ms |
| Cold 1080p delivery of six nearby shots from that recording | 1,998 ms | 919 ms |

The first complete 30-second proxy checkpoint was available after 1.47 s. The checkpoint trial alternated four pairs and compared real authenticated requests. The original-seek and nearby-delivery trial alternated five pairs. Scarlet can use the MP4 sample index for eligible picture-only reads. Audio retains normal stream discovery. The unrestricted experiment produced inconsistent audio output on a rotated fixture with an early audio stream. Nearby-frame decoding shares an input only for eligible, aligned AVC shots with a bounded gap, frame count, time span and output size. Picture and PCM tests compare decoded output. The shared audio/video playback control measured 1,407 versus 1,404 ms. Projects saved before Scarlet recorded relative stream clocks verify eligible source files on disk before sharing a decoder. A 150-frame legacy-fixture render matched the decoded pictures, PCM audio and timestamps. Three additional pairs on the final nearby-shot path measured 1,937 versus 867 ms.

### Reproduce the follow-up workloads

Build first. All the commands below run without opening Scarlet.

```sh
pnpm build
node apps/server/scripts/bench-editor.mjs 5 600 24 --properties
node apps/server/scripts/bench-editor.mjs 5 1500 120 --layered --tools
node packages/timeline/bench/otio.mjs 2400 600
node packages/mcp/bench/transcript.mjs 5 7200
node packages/render/bench/cache-plan.mjs
node apps/server/scripts/bench-file-delivery.mjs
pnpm --filter @scarlet/web exec vitest bench --run bench/transcript.bench.tsx bench/activity.bench.tsx
```

The file-delivery script is a portable Node client control for the engine's stream. It verifies each saved file's checksum.

For the media trials, pass a local camera excerpt to `node apps/server/scripts/bench-preview-checkpoints.mjs <excerpt.mp4>` and a long H.264/AAC recording to `node packages/render/bench/indexed-inputs.mjs <recording.mp4> --nearby`. Set `SCARLET_BIN_DIR` as in the first-pass instructions.

The final build and TypeScript checks passed, along with 567 JavaScript tests, 41 Rust tests, and the packaged-engine import, render and approval smoke test. A subsequent pass measured native macOS input-to-window latency. The Dell runner is available for the corresponding Windows measurements.

## Third pass: where a week of real use waited

This pass started from the installed app's log instead of a fixture: a week of an editor's own sessions on a 58-minute 4K interview, to 2026-11-14. The log's request and playback lines say what was slow and how often. Each change below answers one of them.

| What waited, in the log | Cause | After |
| --- | --- | --- |
| An agent's source frames: 161 reads, 1–11 s each, in bursts of up to 26 | Two decodes at a time, each probing the whole file before seeking | Three at a time on 18 cores, reading the movie's index |
| The editor's own frame behind a pass: up to 2 min 7 s, with every other request of the window waiting behind it | Every decode slot held by the agent | One slot kept for the editor's frames |
| Opening or stepping to a cut: 247 ms at the median, 634 ms at p90, over 474 opens | The same whole-video file opened in a new player for each cut (350 of 492) | The player that has the file open seeks to the next cut |
| The video's clock holding 267 ms about 0.3 s after Play, on 61 of 142 plays with Space and 65 of 86 passages | The sound device opened only in cut review | Open while the editor is at the video, closed two minutes after they leave it paused |
| Filler reads at 1–3 s instead of 1–9 ms | The audio helper and its models unloaded after 30 s, between an agent's turns | Kept while an agent is at work |
| A pass's transcript reads waiting 3–13 s on which input carries the dialogue | Sixteen one-minute level reads, one after another | Read four at a time, counted in the same order |
| Screen text returning nothing after 20–30 s | A frame file closed twice, the second time closing another read's file | Closed once |
| Seven agent events lost after a quiet stretch | The engine dropped an idle connection after 5 s and the desktop reused it | The engine keeps connections for two minutes |

Measured on the same Mac, alternating builds:

| Operation | Before | After |
| --- | ---: | ---: |
| 24 source frames asked at once through the engine, 10-minute 4K excerpt | 8.8–9.4 s | 2.6–2.8 s |
| The editor's frame asked 150 ms into that burst | 1.19–1.37 s | 0.30–0.48 s |
| 24 frames spread over the 58-minute recording, FFmpeg alone | 4.2–4.4 s | 2.4–2.5 s |
| 16 one-minute level reads of three inputs, FFmpeg alone | 3.6 s | 1.6 s |

The frames read through the index are byte for byte the ones read without it, at five times on each of two recordings. The cut-step and Play changes are covered by tests of the mounted player and are not yet timed in the native window: file playback shows no frames in a covered window, so that measurement needs the preview in front.

Seen and left: each cut's Before still renders its own short file (0.4–1.2 s of FFmpeg per cut, and stepping away cancels it); a parked Before decoder plays muted while After starts; `POST /storage/cleanup` answers only after the files are gone.

```sh
SCARLET_BIN_DIR="/Applications/Scarlet.app/Contents/MacOS" node apps/server/scripts/bench-frame-burst.mjs <long recording.mp4>
```

## Fourth pass: the editor's pictures while Scarlet works

The editor's own frames kept their slot in the picture lane, but not the cores: while an agent's frames decoded a 4K recording on the CPU, the editor's frame decoded beside them at a share of the machine. Now a frame of the agent's that starts while the editor is looking at pictures (one of theirs decoding, or one in the last 5 s) decodes on VideoToolbox, which returns the same JPEG byte for byte and uses little of the CPU, and one more of them may run at a time then. Once the editor looks away the agent's frames use the CPU again, as before. The editor's source frames also have background work nobody waits on (an import's proxies, caches and analysis) yield, as a cut's frames already did.

Measured on the same Mac, alternating builds, on a 55-minute 4K camera recording with a keyframe every 8 s (main `84917c35` against this branch):

| Operation | Before p50 / p95 | After p50 / p95 |
| --- | ---: | ---: |
| The editor's frames, asked one after another all through a burst of 24 agent frames (114 and 212 frames, 4 pairs of runs) | 628 / 1,082 ms | 392 / 654 ms |
| That burst of 24 agent frames, the editor asking throughout (12 bursts each) | 6.5 / 8.1 s | 7.5 / 9.2 s |
| The editor's frames, 300 ms apart, while the recording's source proxy is prepared (82 and 101 frames, 3 pairs) | 414 / 824 ms | 291 / 450 ms |
| The editor's frame with nothing else running | 0.25–0.4 s | unchanged |

The agent's burst is slower only while the editor keeps asking: each VideoToolbox decode takes a little longer, and the editor got twice as many frames in the same time. Without the extra slot it was 15% slower again; with as many extra slots as the lane has, the burst was quicker than before but the editor's frames slowed by a quarter, and two extra slots gained the agent 10% for 8% at the editor's p95. A higher `nice` on the agent's decodes didn't help the editor; four decoder threads each, or Darwin's background policy while an editor frame decoded, helped it less than VideoToolbox and cost the agent a third to two thirds of its frames. Frames asked for by both builds matched by SHA-256 in every run (105 in the burst runs, 35 in the proxy runs), and a test checks VideoToolbox's JPEG against the CPU's.

```sh
SCARLET_BIN_DIR="/Applications/Scarlet.app/Contents/MacOS" node apps/server/scripts/bench-frame-burst.mjs <long recording.mp4> 3
SCARLET_BIN_DIR="/Applications/Scarlet.app/Contents/MacOS" node apps/server/scripts/bench-frame-background.mjs <long recording.mp4> 20
```

## Fifth pass: what Scarlet and its models wait for

The fourth pass was about the editor's own pictures. This one started from five days of the installed app's log, 2026-12-10 to 12-14, on a 21-minute 4K edit with 162 versions, and added up how long the model or the editor had waited on each kind of request. Each change below answers one of them.

| What waited, in the log | Cause | After |
| --- | --- | --- |
| 290 motion graphics: 3 h 23 min, 30 s at the median | Two browsers however free the computer was, one encoder process for each picture that was held, and a search through every quantiser that always ended at the finest | Up to twelve browsers, by the cores and memory that are free, with encoders shared between them and the finest quantiser from the start |
| The pictures a model checks its edit with | FFmpeg started on the whole composition for each | Drawn by the Mac's frame helper, in workers of their own |
| A finished preview or sound noticed up to half a second late, on about 1,000 sounds alone | The tool slept between looks | The engine answers when it is done |
| After a cut, the sound of up to 608 later sections mixed again | A section began on the program's sample grid, which a cut of whole frames moves by part of a sample, and a clip's fades counted where they can't be heard | A section begins where it falls in the recording: 5 to 19 for the same six cuts |
| 3,098 short windows whose sections were all ready: 11.6 of their 11.9 min went into joining them | An FFmpeg start for each | Joined in the engine |
| 61 whole decodes of ten recordings' sound: 11 min | Thrown away two minutes after its last reader, and by every restart | Kept beside the playback copies, 115 MB an hour, and cleared with them |
| 1,046 of 1,556 dialogue pages read again: about 82 min | Every app update gave a page a new name | The same name until the reader itself changes |
| 85 reads of a list of edits at 1 s or more: 91 s | Each version's timeline was parsed whole | Versions share the clips they have in common |
| Eight moments with 42–198 slow requests at once | Linked computers that woke sent some 230 notices, each answered with a read of every list. A saved edit asked for its request's list three times, and opening a project for 74 timelines | One read of a list at a time and one more for what came meanwhile, and one pair of timelines for edits made in a row |
| 8 of 88 page captures failed after 30–34 s | They waited for a file that never came | The page is captured once nothing more of it has come for 8 s, and the answer says that something was still loading |
| 264–602 KB/s written to the drive by two linked computers doing nothing | A sort through a temporary file every few seconds, and a "last online" note that waited for the drive | Sorted in memory, and the note saved without the wait |

Measured on the same Mac (M3 Ultra, 28 cores, 96 GB) at a load of 10–25, taking turns, main `690cd5e1` against this branch, on December 15, 2026:

| Operation | Before | After |
| --- | ---: | ---: |
| 15 of the edit's motion graphics at 4K, 150–792 frames, one after another | 356.3 s | 86.0 s |
| The one that gained least, and the one that gained most | 7.4 s; 37.4 s | 2.9 s; 4.8 s |
| Scarlet's own six Newsroom designs at 4K, two rounds | 97.6 s | 43.2 s |
| A check picture of the edit, 640 px wide (12 moments, median) | 242 ms | 88 ms |
| Six of them in one request (3) | 1,004 ms | 513 ms |
| The reading of a frame's edges (12) | 252 ms | 23 ms |
| A still of a saved version (12) | 240 ms | 10 ms |
| A model's `timeline_frame` calls from the log, up to six pictures each (14) | 1,950 ms | 1,041 ms |
| A model's `source_audio` calls from the log (14) | 577 ms | 410 ms |
| Every request's list of edits after a save, processor time: 165 versions | 320 ms | 37 ms |
| The same with 225 and 285 versions | 593 ms; 2,330 ms | 76 ms; 120 ms |
| A waveform with speech marks after a restart, two 48-minute recordings | 2.2–2.5 s | 7–51 ms |
| The file a cut opens with, when its sections are ready (36) | 625 ms | 578 ms |
| Two linked engines at rest for 72 s, written to the drive | 50.8 MB | 0.1 MB |

A crowded Mac gains more, because starting FFmpeg and processor time are what wait there: at a load of 100–300 a check picture took about 8 s before and 1 s after (six of each), and the file of a cut 4.3 s and 1.5.

A graphic drawn by nine browsers takes 3.3–4.4 GB while it is drawn, where it took 1.2–2.0, so their number follows the free memory and falls when the editor gets busy. With room for two it is drawn as fast as before. The browsers share a graphic by handing over at a frame both have drawn. In all 89 of the edit's graphics those frames were the same to the byte. Scarlet's own designs move layers of their own (`will-change`), and those keep how their pixels fell where Chrome first drew them. So each page is drawn once as it loaded, before its first jump: until that was done, 3 of 36 drawings of the six designs at 1080p had a frame two browsers drew too differently and were drawn again on one page, and since then none of 36, nor of 12 at 4K. A join allows a difference of up to 16 of 255 levels in one pixel of 1,000 and of 64 in one of 100,000, which nobody sees.

Of 54 more test designs, the seven that lean on earlier frames, on chance or on a clock of their own are drawn again on one page. Four of those took 13–16 s, where the earlier build took 6 s with two browsers and drew the second half of two of them wrong, because its second browser had never seen the first. Models are told not to make such pages, and none of the 89 graphics was one.

The check pictures scored at least 0.97 SSIM against FFmpeg's, 0.984 at the median, at 72 moments of six versions, and every edge reading was the same. Lists of edits matched for 1,536 edits over eight versions. Of 115 tool calls from the log, 113 got the same answer from both builds, apart from the pictures the helper draws. For the other two the earlier build was still measuring loudness after 20 s, and this one had finished. The scheduled cleanup removed the same 169 files from two copies of the library.

In the app's own window ([the private one](../apps/desktop/scripts/native-playback/MACOS.md), the same edit with nothing prepared, main `265d6b79` against this branch, three runs each in turn), all 24 cuts of every run were crossed without a dropped frame:

| In the window | Before | After |
| --- | ---: | ---: |
| Play to the first frame, median of 26 starts | 130–131 ms | 128–132 ms |
| Starts that took over 250 ms, of 78 | 7, up to 1,061 ms | 0, up to 209 ms |
| A scrub's still, median of 64 | 155–182 ms | 164–166 ms |
| A scrub's moving video, mean of 64 | 496–649 ms | 590–628 ms |

The scrubs are no faster and no slower: two runs of one build differ by more than the builds do. All 47 actions of the [interface test](../apps/desktop/scripts/native-playback/SURFACES.md) stayed under 50 ms at p95 on this branch, the slowest at 38 ms.

The first start after the update adds a table and two indexes to the library. Each playback section's sound, each page of dialogue CrisperWhisper read and each recording's decode are then made once more.

Tried and left out: reading on-screen text on the graphics chip took a quarter of the processor time but was no sooner on a screen with little text, held up to 2.7 GB, and macOS can drop part of its work without ONNX Runtime noticing. Several graphics at once gain little now that each is done sooner. A recording added to a second project could bring the words it was read with, but then the words of a removed recording have to be kept.

Seen and left: the sound of a cut's file is mixed again although its sections have theirs, which is most of what opening one takes now (0.3–0.6 s). At most two check pictures of a 4K edit are drawn at once, a limit made for FFmpeg's memory. The JPEGs FFmpeg made held BT.709 samples and were read as BT.601, so an orange of 255/107/26 was shown as 241/98/32, and the helper's check pictures matched them on purpose. Both show the footage's own colors since (`JPEG_COLOR` in `packages/render/src/frame.ts`).

```sh
node packages/render/bench/graphic-memory.mjs <the earlier build's packages/render/dist> 2
SCARLET_BIN_DIR="/Applications/Scarlet.app/Contents/MacOS" node packages/render/bench/native-frames.mjs
```

## Sixth pass: work done sooner, side by side, or once

The fifth pass made the work itself cheaper. This one looked at when work starts and what it waits behind, in the installed app's log of 2026-12-10 to 12-16. What a reading says doesn't change, nor any picture or sound, but for a thousandth of a second in the sync of ProRes footage, as listed below. Each change starts the same work earlier, gives it cores that were idle, or stops doing it twice.

One thing follows for the first request on new footage. A tool that uses a reading only once it is there, or waits seconds for it, now finds it: a first save can end an insert on the recording's own cut or set an inset round the presenter, and its reports and the final review can say more. The next request was always answered that way.

| What waited, in the log | Cause | After |
| --- | --- | --- |
| Four first cuts: 505 of the 1,030 s before their first version, on readings of the footage's pictures | Nothing read a recording's faces, sync, picture cuts or text until a model asked | Read once a recording has its transcript and preview copy and nothing else is going on. A request goes first and takes over what it needs, and a pause or a removal stops the rest |
| 27 of 119 `screen_text` calls ended at their 30 s limit: 816 of 853 s | One batch of lines at a time, in a model that gains little from more cores | Two or four batches at once on a computer with the cores and the free memory for it, one while the editor plays and on Windows |
| Freezes of 1–7 s while the drive was busy, also with nothing going on | A "still here" note from each assistant and linked computer every few seconds, each a save that waited for the drive on the engine's only thread | About a tenth of the saves, and none of them waits |
| The first closing check of a dialogue pass: 23.5 s at the median (8) | The joins read back one batch at a time | A second Whisper takes some while its lane is idle, nothing plays and 4 GB are free |
| Five briefs handed to other models in one message, the last started 15 minutes after the first | Claude Code runs the calls of a message side by side only when they say they are reads | `hand_off` says so |
| 777 slow requests to get the next cards ready: 1,650 s | FFmpeg kept to the efficiency cores for ten seconds after every picture the editor saw | Held back only while something the editor asked for is being made, and half a second after |
| A cut's file with its sections ready: 0.36–0.55 s, nearly all of it sound | Its pieces of sound mixed one after another, then ffprobe started to read a length | Mixed side by side, and the length read from the file |
| Two 23.5 GB recordings ready 15 and 31 s after they were added, or 31 and 57 | Fingerprinted one after another on the engine's only thread | On a thread of their own, two at once from a fast drive |
| 48 of 52 starts: 1.3 s at the median until the engine answered | macOS checks a program the first time it runs, and an update writes them all anew | The new engine and browser run once, unseen, while the app restarts |
| The first picture of a project: 153 ms at the median before the player knew which file to open, and three players then read that file's index at once | The finished preview was asked for once the player was on screen, and the two hover previews opened it with the player | Asked for together with the project, and the hover previews open after the first picture |
| The first list of a project's edits: 165 ms at the median, up to 684 ms | Every clip of every saved version checked, though nearly all are the ones of the version before | A clip written like one already checked is taken from there |
| Nine of twelve starts into a project on another computer: there 2.2–4.4 s after the engine was ready | The window looked again after fixed pauses while this computer's own link came up | One look is held until the link is up |
| Two 48-minute recordings: their transcripts 4 and 5 minutes after they were added, and the pages of their dialogue after 10 | CrisperWhisper read one window or page at a time, and nothing placed the words on the sound until the last of them was in | On a Mac with 48 GB, a second one reads while nothing plays, and the sound's letters are read beside the words |

Measured on the same Mac (M3 Ultra, 28 cores, 96 GB) on December 16, 2026, old and new in turn, main `03941f79` against this branch, at a load of 15–45 unless a row says otherwise:

| Operation | Before | After |
| --- | ---: | ---: |
| What a first request asks about the pictures of two new 6-minute recordings, one of a camera and one of a screen, both 4K | 303 s | 138 s |
| The same once they have been read ahead | 303 s | 0.1 s |
| The `screen_text` of that screen alone | 278 s | 114 s |
| The next three cards, got ready as one is opened (three runs of 8, medians, load 35–74) | 2.6–5.9 s | 1.7–2.8 s |
| A cut's file with its sections ready (three runs of 12, medians) | 382–451 ms | 250–264 ms |
| The closing check of 45 joins; of 90 (load 60–100) | 8.6–11.5 s; 18–27 s | 6.7–7.9 s; 18–20 s |
| Fingerprint of a 3.1 GB recording; of two at once (load 60) | 3.8 s; 4.5 s | 1.5 s; 1.6 s |
| The engine's thread meanwhile | 74% busy; 95% | 1% busy; 2% |
| A 2.2 GB recording added in the packaged engine, until it can be opened (two each, load 110) | 5.8 s; 8.0 s | 2.7 s; 3.9 s |
| First picture of a project with 110 edits of 450 clips (two runs of 11 openings, medians) | 331–349 ms | 242–251 ms |
| Its list of edits | 634–665 ms | 530–531 ms |
| First picture of one with 20 edits of 300 clips (three runs of 11) | 229 ms | 208 ms |
| A project on another computer, this computer's link up after 0.3 s, 1.1 s or 2.4 s | 1.7 s; 1.8 s; 3.3 s | 0.4 s; 1.2 s; 2.6 s |
| Saves a minute by two linked engines at rest | 9.3 | 1.0 |
| Restart after an update until the engine answers (two rounds) | 1.7 s; 2.1 s | 1.2 s; 1.2 s |
| Two recordings with 16 and 8 minutes of speech, from adding them until all 26 pages are read (three runs) | 306–336 s | 195–233 s |
| One with 33 minutes of speech | 378 s | 247 s |

What comes out is what came out before:

- Faces, picture cuts, on-screen text and window edges of the two recordings were kept as the same files, asked for or read ahead, also by the packaged engine, and lip sync as the same values in another order. One, two and four text readers gave one answer in all 16 runs.
- On a Mac, lip sync and mouth movement are now read on the CPU unless the Mac is busy, as the other readings were. Twelve kinds of H.264 and HEVC file gave the same numbers there. On ProRes the sound's lead moved by a thousandth of a second at most, and the mouth's movement by 0.01 of 255.
- 24 sections and the files of 10 cuts have the same sound packets, and the same samples once decoded. With a loudness target each has two forms, one from before the level is measured and one from after, and both builds made the same two.
- The closing check heard the same words, and one recording has one fingerprint in both builds.
- All 117 versions of a real history, read in five orders, came out equal to the ones checked clip by clip.
- Recordings read by two CrisperWhispers have the same words, times, speakers, pages and letters as read by one, with their language set or found. Stopped or killed in the middle and resumed, both builds end with the same words too. In either, those differ a little from an uninterrupted run's: at 10 places in 33 minutes.

One fault turned up on the way, from before this pass. A reading of pictures that was stopped just after FFmpeg had ended, with the last of its output still to be looked at, passed for complete without those pictures. Such a stop now counts like any other, and they are read again.

In [the private window](../apps/desktop/scripts/native-playback/MACOS.md), the 27 workspace and library actions of the [interface test](../apps/desktop/scripts/native-playback/SURFACES.md) stayed under 50 ms at p95 in both builds, the slowest at 37 ms before and 36 ms after. Its Settings part stops at Accounts in both, because that page now waits for an assistant and the private window starts none.

What it costs:

- Four text readers hold 2.8–3.1 GB, two 2.1–2.2 GB, where one held 1.7 GB. How many read is settled as each batch is sent, by the computer's cores, the memory free just then and whether the editor plays. Those already loaded stay until the helper goes, half a minute after its last request, or once no agent is at work.
- The closing check's second Whisper holds a model of its own, 1.1 GB, as long as an agent is at work.
- Footage that is never edited is read too. Only what was added in the last three days is, 2 h of it at most in a project, clips from the web besides. Picture cuts and window edges, of the whole recording, take seconds from the preview copy. The rest takes minutes, and waits until the computer is plugged in, the editor has stopped playing, and no request, transcript, preview copy or render is under way. A helper that reads faces ahead lets go of the speech models, 3 GB, once they have rested half a minute.
- On a new computer the models that read text, faces and mouths, 17 MB together, are fetched with its first new footage instead of with the first request that needs them.
- A drive is in use while footage on it is read ahead, as it is while a preview copy is made, and macOS can refuse to eject it until that minute of footage is read. The project itself doesn't count as busy: it can be moved, backed up and have its cache cleared meanwhile.
- The footage of a benchmark's library is read ahead too when it was added within three days, so compare times only between libraries that are equally warm.
- Frames go to the reader of faces in temporary files, 166 MB for a minute of footage and 20 GB for two hours, as they do when a request asks.
- The next cards take the performance cores while the editor waits for nothing. A section, a still, the section after it or the open card's video moves them back at once: a section played beside them took 525–615 ms at the median, and 549–627 before (two pairs of 12, load 60–90; in a third pair the load doubled half-way).
- Briefs handed off in one message all start from the version that message saw. A later one used to start after the earlier had finished, and could see their changes.
- Reading speech takes 16.7 GB at the peak instead of 10.3 on a Mac with 48 GB or more. The second CrisperWhisper stops ten seconds after its last reading. It gets no work while the editor plays, and hands what it has back to the first when other programs have the memory. An import is then done no sooner than before. A 6 s section of 4K footage made beside none, one or two of them took 0.80–1.40, 0.82–1.35 or 0.86–1.39 s at the median (four runs of 20). A 4K picture drawn 60 times a second was done within 0.9, 1.2 or 1.3 ms at p99 while they stepped back for the editor and within 1.3, 1.0 or 9.0 ms at full speed, and none of 21,600 took a frame's time (load 8–16).
- Two libraries open at once, as with a review build beside the installed app, share a Mac's two places for CrisperWhisper. While one reads ahead with both, a recording added to the other waits for a place: 31 s at the median and 90 s at most for an hour of speech, tried with stand-ins that took as long as the models do. Then each has one, as before.

Tried and left out:

- A full-screen graphic drawn by eight or twelve browsers with an encoder each: only 72 of 384 frames came out the same. With today's four encoders and up to four browsers that only draw, all 83 movies compared were the same files and 1.3 times as soon done, for 1.7 GB more at the peak. It helps only Macs with 18 cores or more, by 2–5 s a graphic, and it is a lot of delicate code, so it was left for a change of its own.
- A second thread for the model that finds lines of text gained nothing: the one that reads them is what takes the time.
- A second lane of the media engine for preview copies made one about 1.35 times as fast, for more memory, and what the chip encodes can't be shown to be the same.
- The closing check's joins read before it is asked for would be grouped otherwise, and Whisper can then hear other words.
- Shorter slices when a project's edits are first listed, with the files a window waits for ahead of them, gained nothing measurable once each clip is checked once.
- The last sound encode of a finished preview started early: 1.08 times. It is one stream whose every frame depends on the one before. Encoded in parts side by side since (`soundParts.ts`, below).

Seen and left:

- The program that fetches web video unpacks itself at every start, 8 s each time. Kept unpacked it starts in 0.3 s. Scarlet would have to fetch its other package.
- **Restart to update** unpacks 487 MB while the editor waits: 390 s over 47 presses, up to 102 s. It could be done in the background, with the files checked again before the swap.
- A finished preview's sound is encoded to AAC after its exact mix is ready, most of a 46 s median wait on long edits. Carrying the exact mix instead would change what the preview file holds. It is encoded in parts since.
- The first picture of a video on another computer: a prototype that read the file's index in fewer trips took 517 ms instead of 808 on a fast network, and was slower in one round on a slow one.
- Codex and the other harnesses with a single tool call run even reads one at a time, so briefs handed off in one message still start one after another there.

```sh
MODELS="/path/to/local/models" SCARLET_BIN_DIR="/Applications/Scarlet.app/Contents/MacOS" node apps/server/scripts/bench-pass-prep.mjs <recording>...
```

## The sound of a speed ramp

A ramp is stretched in steps of up to 0.08 s, about 13 for each second it lasts, and all of them play in one FFmpeg. They were joined one after another, so the first step went through every later join, and each was handed the whole recording to take its own part from. Twice as long a ramp took five or six times as long to play.

Neighbouring steps are now joined first, then those pairs, and so on. A long ramp's recording is first cut into stretches of 16 steps (`joinStretches` and `stretchSlices` in `packages/render/src/graph.ts`). Every sample is the same as before, so sound that is finished keeps its name. That was checked byte for byte on 600 random clips: ramps, steady speeds, backwards, with fades and effects, in mono and stereo, from WAV, FLAC, AAC and AC-3, whole and in the parts that playback joins. Cleaning up a voice can't be compared so, since its model gives slightly different sound each time it runs, before and after. It was checked with that model taken out.

What is left grows with the number of filters: FFmpeg looks through all of them for each step of its work. Mixing long ramps in the 10-second sections of a busy edit would avoid that too, but its joins are not the same samples.

## The sound of a long edit, encoded side by side

The app's log of 2026-12-17 to 12-25 held 39 finished previews of 238–561 sections. In 19 of them the last thing the preview waited for was one FFmpeg encoding the whole soundtrack to AAC on one core. Now a soundtrack of two minutes or more is encoded in parts of 30 s, on up to a quarter of the cores and at most eight (two on a computer with twice as much work as cores), and the parts are written as one file (`packages/render/src/soundParts.ts`).

Each part starts four to six seconds before the one ahead of it ends. It takes over right after a packet that both encoders made alike, byte for byte, so every packet is still decoded after the one its encoder made before it. Where two parts have no such packet they are encoded again as one. Where too many joins are like that, one encoder does the whole, as it does whenever anything fails (“When the parts have little in common”, below).

Measured on December 25, 2026 (M3 Ultra, 28 cores, shared with other work at a load of 19–49), main `597e88c9` and this branch in turn, with the sections already mixed:

| The finished soundtrack | Before | After |
| --- | ---: | ---: |
| 23 min, 250 clips, median of 5 | 41.7 s (39.3–48.9) | 10.3 s (7.4–13.0) |
| The same once at a load over 56, with two encoders | 62.6 s | 35.7 s |
| 23 min with loudness and a true-peak limiter on the whole mix, median of 3 | 44.9 s (43.3–49.2) | 27.3 s (23.3–27.3) |

With such a limiter, the limiter itself is what takes the time: it hears all that came before and runs on one core. The parts are encoded while it plays, from a temporary file of 1.4 GB an hour. An edit under two minutes is encoded as before.

At 252 joins, in speech, music, percussion, clipped and mastered sound, a sweep and speech with silences, the error at a join and in the two seconds after it was like that of another ordinary encode at the same moments. Against the single encode it was 2.2 dB larger at worst at a join and 4.0 dB in the two seconds after one, and the other ordinary encodes' 3.3 and 4.3 dB. Packet counts, times, priming and length were the same as the single encode's. These are measurements: nobody had listened to it when this was written.

A soundtrack keeps its name in the cache, so none that is finished is made again. The 128k sound of the smaller export and the 320k of the best one are still encoded in one go. An edit of 16 clips or fewer, whose sound one FFmpeg mixed and encoded, was at first left as it was; it follows below.

### With two encoders

With two encoders, on a computer with 8 to 11 cores or a busy one, trying parts of 30 s and giving up cost up to 1.9 times what one encoder takes, since two make up for little that is done twice. They now share an edit of more than 16 clips differently (`encodeInTwo`). One encodes from the start and the other from the middle. The first goes on past the middle until it makes a packet that the second made too, byte for byte, once the second has had 6 s to settle, the most a part has at any other join. The first then stops. If there is no such packet, it has encoded the whole by itself.

Measured on December 26, 2026 on the same Mac, encoding alone with two encoders. The shorter lengths were timed twice at a load of 11–13 (the slower is given; the two were within 0.1 s), 12 minutes once at a load of 26–29. Each cell has one encoder, parts of 30 s, and this:

| Sound, seconds | 2½ min | 5 min | 12 min |
| --- | ---: | ---: | ---: |
| Speech | 2.5 / 1.8 / 1.6 | 5.1 / 3.2 / 2.8 | 13.2 / 8.4 / 8.2 |
| Music | 2.1 / 2.5 / 1.3 | 4.1 / 3.6 / 2.4 | 10.1 / 8.0 / 5.2 |
| Speech over music | 2.2 / 2.5 / 1.3 | 4.2 / 3.7 / 2.4 | 11.8 / 10.1 / 7.3 |
| Speech over dense music | 2.2 / 1.5 / 1.4 | 4.1 / 3.5 / 2.3 | 11.2 / 16.9 / 9.3 |
| Noise like rain | 1.5 / 2.3 / 1.5 | 3.0 / 3.8 / 3.1 | 9.6 / 9.6 / 4.1 |
| A tone | 1.8 / 2.0 / 1.8 | 3.5 / 6.5 / 2.0 | 11.4 / 12.7 / 4.5 |

Where the two have nothing in common, it takes up to 4% longer than one encoder. At 12 of these joins the error against the source was at most 0.1 dB larger than the single encode's in the 0.1 s around the join, 1.9 dB in the two seconds after it, and 0.3 dB over the rest of the file. An edit of 16 clips or fewer, or with effects on the whole mix, keeps to parts of 30 s here: its mix is encoded while it plays, and the middle would come late. With two encoders the finished file is no longer the same to the byte as with more.

### Edits of a few clips

One FFmpeg still mixes such an edit from start to end. From two minutes on, it now writes the mix uncompressed to a temporary file, and the parts are encoded from that file while it grows. The file takes 1.4 GB for an hour of stereo at 48 kHz and is removed at the end. It isn't made when it would take more than a quarter of the free space, or when all such files together would pass 4 GB, about three hours. One FFmpeg then does it all, as before, and as it does when anything fails.

The mix is kept in floating point, the encoder's own format. A 24-bit file would cut off peaks over full scale. The graph also has to end in that format by name: a speed change otherwise works in other numbers for a file than for the encoder. Kept so, the mix encoded in one go is the earlier soundtrack to the byte.

Measured on December 25, 2026 on the same Mac at a load of 5–16 (25 in the hour made from nothing), old and new in turn:

| Export | Before | After |
| --- | ---: | ---: |
| 26 min, 10 clips, pictures already made, median of 5 | 30.0 s (29.7–30.1) | 6.2 s (6.2–6.3) |
| 60 min uncut, pictures already made, median of 3 | 91.6 s | 17.4 s |
| 60 min uncut, 640×360, nothing made yet, once | 98.3 s | 39.3 s |
| 3 min of 4K, nothing made yet, median of 3 | 25.3 s | 25.4 s |
| 1 min, sound alone, median of 5 | 1.06 s | 1.04 s |

In an hour of computer speech over a soft tone, the parts were as close to the mix as one encoder: 41.2 dB against 41.0, and 30.5 against 29.3 in the worst second. Three other ordinary encodes had 40.8–40.9 and 28.3–30.3. Any encode misses a moment now and then, for some 10 ms: four single encodes had 6–13 such spots in the hour and the parts 16, none of them within 0.1 s of a join and three in the two seconds after one, where chance would put one. Apple's decoder gave the same picture.

Measuring the loudness of an edit of a few clips still takes one FFmpeg, with no encoder in it.

### When the parts have little in common

At first one encoder did the whole as soon as more than one join in eight had no packet in common. Dense stereo sound misses more than that, so much music was encoded in parts for a while and then all over again, which took longer than before there were parts. Missing one is no reason to stop, since the two parts are encoded again as one. What counts is how much would be done twice.

It now goes by the share of joins missing so far, counted from the start of the sound: at one more than half, one encoder takes over. A long soundtrack is allowed one more for every 20 joins, to get past a hard stretch, unless there are only two encoders, which make up for little that is done twice (`tooFewJoins`). Two now do that only for a mix that is still played (“With two encoders”, above). A higher limit on the whole count was worse: with half of all joins allowed, sound that never matches was only given up near the end.

Measured on December 26, 2026 on the same Mac at a load of 4–19, medians of three, encoding alone:

| Sound, encoders | One encoder | One in eight | Now |
| --- | ---: | ---: | ---: |
| 46 min of music, three | 35.7 s | 48.1 s | 19.5 s |
| 12 min of music, three | 9.4 s | 11.2 s | 6.2 s |
| 12 min of music, eight | 9.7 s | 10.1 s | 3.9 s |
| 12 min of music, two (n=2) | 9.3 s | 11.4 s | 8.1 s |
| 5 min of music, two | 3.9 s | 6.0 s | 4.5 s |
| 12 min of speech, three | 8.4 s | 4.0 s | 4.1 s |
| 12 min of noise like rain, which never matches, three | 6.5 s | 7.2 s | 7.2 s |
| 2½ min of it, two | 1.4 s | 2.2 s | 2.2 s |
| 5 min of speech over dense music, two (n=2) | 5.0 s | 6.9 s | 8.4 s |

So sound that never matches still pays for the try, 0.4 to 0.8 s here at any length up to 12 minutes, and with two encoders sound that matches at about half of its joins can lose more than before.

### The parts of the last soundtrack

A change to one clip's volume still encoded the whole soundtrack again. Each part is now kept in the project's render cache, under a name made of everything that decides its bytes: the mixed sections it is cut from, with their sizes and times, where it starts and ends in them, the bit rate, sample rate and channels, and all that FFmpeg says of its build (`keptParts`, `keptMovie`). It ends with a hash of its name and contents. One that is missing, short or damaged is encoded again. The finished file is the same to the byte with and without kept parts.

Measured on December 26, 2026 (M3 Ultra, 28 cores, load 13–56), both builds in turn, medians of five, first encodes of 45 and 90 minutes of three. Computer speech, and Apple's ringtones as music, in clips of 14 s:

| The finished soundtrack, seconds | Speech, before | After | Music, before | After |
| --- | ---: | ---: | ---: | ---: |
| 10 min, one clip's volume | 7.7 | 1.4 | 3.1 | 0.7 |
| 45 min, one clip's volume | 12.1 | 1.1 | 12.1 | 1.7 |
| 90 min, one clip's volume | 23.0 | 1.3 | 20.7 | 2.0 |
| 10 min, a trim in the middle | 2.5 | 1.7 | 3.2 | 2.5 |
| 45 min, a trim in the middle | 12.7 | 6.5 | 11.8 | 7.4 |
| 90 min, a trim in the middle | 22.5 | 12.2 | 20.4 | 11.5 |
| 45 min, first encode | 12.2 | 12.2 | 11.6 | 11.5 |
| 90 min, first encode | 23.1 | 23.0 | 20.9 | 21.1 |

The runs of 10 minutes of speech were the noisiest (6.6–9.1 s before, 1.3–2.3 after). The whole finished preview of a 9.5-minute edit went from 2.2 to 0.9 s after a volume change (eight changes each), and FFmpeg's processor time from 15.1 s to 0.9–1.7. A change to captions alone encoded nothing before either.

The parts of a first encode add 27 MB for 10 minutes of speech or music, 110–150 MB for 45 and 216–307 MB for 90. A volume change adds 2–4 MB, and a trim in the middle about half as much as the first encode. Clear cache, the size limit and the clean-up count them like other sections.

What comes after a trim is encoded again, so one near the start gains nothing. A packet is 1,024 samples, and a trim seldom moves the later sound by a whole number of them: of trims by 1 to 3,000 frames at 48 kHz, 0.1% at 29.97 frames a second, 6% at 30 and 12.5% at 25. The packets after any other are different ones in a fresh encode too.

There is no gain with two encoders (8 to 11 cores, or a busy computer): their soundtrack is cut in two, not in parts of 30 s, and is another file. It took the same time before and after with 8 cores, which was set in the code on the same Mac; with 12 set so, a volume change went from 7.1 to 1.0 s for 10 minutes of speech. Nor is there any for 16 clips or fewer, for effects on the whole mix, or for sound with too little in common (8.1 and 7.7 s for 10 minutes that never matches at its start).

## Seventh pass: masks, stills, sync and work done side by side

This pass went through rendering, the engine, Scarlet's tools and the workspace for work that was done twice or waited for something it didn't need. Each change gives the same pictures, measurements and answers as before.

| What waited | Cause | After |
| --- | --- | --- |
| A split screen that glides in and out again, and any moving mask or crop | The edges' keyframes and easing were worked out for every pixel | Once a row. A rectangle's pixels clearly inside or outside it skip the distance to its edge |
| A still or freeze frame that moves in and then rests | It was placed anew on every frame of every later section | Once in a section where it doesn't move. Masks and moving crops keep the old way |
| A still with a drop shadow | The shadow was drawn on every frame | Once for an opaque, unturned picture in SDR. See-through pictures keep the old way, where FFmpeg can draw it differently |
| Syncing long recordings by their sound | Every offset was summed exactly | From about 80 s of offsets on, a Fourier transform finds those that could matter and only they are summed exactly |
| A recording that another project already has | The letters heard in its sound, which place the words, were read again | The windows needed are copied from that project, and not read ahead |
| A Learn reference video | Cuts, loudness, speech and key frames came one after another | Loudness and speech are read beside the pictures |
| A new graphic | Coverage, text, check pictures, its edges and compacting its file came one after another | They run side by side. Frames for reading text are decoded four at a time |
| A YouTube link with a start time, a tracking tag or a `youtu.be` address | Its page was read again under the plain address | The first reading serves both |
| The closing check of many joins | The language was looked up in the whole transcript for each join | Once a recording |
| Pictures of the silences on a page of dialogue | Two at a time, also where the computer decodes three or four | As many as it decodes (18 cores or more) |
| Getting the cuts of a long pass ready | The two versions were compared again for every cut | Once for the pair |
| The waveform with loudness leveling on a track and on the mix | The track's whole key was repeated for every clip | It is held once |
| The chat while a request works | Each report of its tokens redrew every request | Only that request |
| The workspace when a tab's status or the library changed | What the tabs offer the editor was new each time | It stays the same while what it offers does |

Measured on December 31, 2026 on a Linux computer with 4 cores, main `b26c3039` against this branch, with made-up footage, sound and projects. Renders are FFmpeg 9.1 drawing the picture without encoding it, medians of three taken in turn unless marked. The workspace ran in a simulated page with 600 clips, 40 requests and about 690 edits, without layout or paint. Other rows are single runs.

| Operation | Before | After |
| --- | ---: | ---: |
| Split screen held between two glides, 0.5 s at 1080p (once) | 6.2 s | 3.1 s |
| Split screen gliding, 0.5 s at 540p | 3.2 s | 1.1 s |
| One 1080p frame of that glide | 827 ms | 344 ms |
| Moving circle mask, 0.3 s at 540p | 1,458 ms | 412 ms |
| Moving crop, 0.3 s at 540p | 913 ms | 368 ms |
| Still resting after a glide, 2 s at 1080p | 2.9 s | 0.5 s |
| Still with a shadow, 4 s at 1080p | 1.5 s | 0.7 s |
| The same with a rounded border | 2.0 s | 0.9 s |
| Sync of two 1-hour recordings that match | 285 ms | 79 ms |
| Of two that don't | 655 ms | 158 ms |
| Passages found along two that mostly don't | 2.1 s | 0.6 s |
| The same three for 30 minutes | 119; 239; 518 ms | 55; 85; 157 ms |
| A 10-minute 720p Learn reference, without Whisper (two runs) | 26.0–26.9 s | 21.9–22.0 s |
| Eight frames decoded for reading text | 614 ms | 218 ms |
| Getting 300 cuts ready; 600 | 300 ms; 904 ms | 96 ms; 143 ms |
| A frame of the waveform, leveling on a track and the mix, 200 clips | 25 ms | 0.9 ms |
| A report of a working request's tokens | 26 ms | 6.5 ms |

Not measured here: placing words from another project's reading, which an earlier measurement on an M3 Ultra put at 17.4 s for 16 minutes of speech and 0.4 s with the letters at hand (the sound is still decoded first); the rest of a graphic's checks; the second reading of a YouTube page; and more than two silence pictures at a time. With Whisper, a Learn reference can save up to the shorter of its speech and picture work.

What comes out is what came out before. Every render above has the same hash in both builds, and so do 60 random stills with shadows and held poses on FFmpeg 6.1 and again on 9.1. That comparison used one filter thread, since with several two runs of one shadow can differ by a level in the old build too. Sixty made-up pairs of recordings, with noise, silence, skips or nothing in common, gave the same sync, and the Learn reference the same measurements and frames.

What it costs:

- Graphics and Learn references use more of the computer at once. A graphic's text still has 20 s to be read, now beside the other checks. Speech for a Learn reference starts with that video's turn at the pictures, so a study's videos aren't all heard at once.
- The sync search holds about 1.5 MB for each hour of sound it searches, while it runs.
- Only one other project is taken from for a recording's letters. What it lacks is read as before.

Seen and left:

- Reusing whole transcripts and dialogue pages from another project. Those saved so far don't record everything that made them, so it needs a record kept from now on.
- Reading a first cut's boundaries ahead. Later pages can change an earlier edge, and it would need the dialogue checks.
- Leaving out the rows of a folded Done list. Some of them are looked up while folded, and opening the list would pay later.
- Building Before copies only for the edits `edits_list` returns. It gains nothing when one request holds all the cuts.
- Letting the next Gemini run start before the quota is asked for. The wait couldn't be measured here and the desktop host would need the same change.
