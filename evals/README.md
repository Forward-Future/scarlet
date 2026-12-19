# Scarlet evals

Measure whether a prompt, skill, tool, or model change makes Scarlet's AI first cut better. The suite grades
outcomes with code: what was removed, whether each join lands in silence, how the cut compares with the
editor's own, and what the agent did to get there.

**Never commit project data.** Cases, evidence, and results contain the user's transcripts and timings. They
live outside the repository in `$SCARLET_EVAL_DATA`, which defaults to `<Scarlet application support>/evals`
(`~/Library/Application Support/com.forwardfuture.scarlet/evals` on macOS). The writers refuse any path
inside the checkout. Fixtures under `evals/test` are synthetic.

## Setup

Nothing to install. Run the scripts with the repository's `tsx`, against a running Scarlet engine. The
desktop engine publishes its loopback port and a per-launch token together in a private session file.
For another engine, set its own `SCARLET_ACCESS_TOKEN` and supply its URL with `--engine` or
`SCARLET_ENGINE_URL`. Remote URLs require HTTPS. A loopback tunnel can use HTTP.

On macOS, reuse prepared transcripts across trials when transcription is held constant. Use the guarded
CrisperWhisper adapter in every local engine, including copies of an older benchmark library. If a
standalone transcription script loads its own model, call `wait_for_local_asr_slot()` from the guarded
adapter before importing the model runtime. Keep the model in a worker process that exits when its
transcription work finishes so the operating system can reclaim its memory.

```sh
TSX=node_modules/.bin/tsx                       # from the repository root
$TSX evals/src/dataset.ts --help
node_modules/.bin/vitest run --config evals/vitest.config.ts
node_modules/.bin/tsc -p evals/tsconfig.json
```

## The eval videos

Evals start from the raw recordings and the video the editor published, never from the editor's own Scarlet: not their
projects, their edits or their installed skills. The videos live in `$SCARLET_EVAL_VIDEOS` (default
`~/Movies/Scarlet eval videos`), one folder per recording named `<date> <title>`, with `raw camera.*`, `raw screen.*`
(a second file of a kind gets a number: `raw camera 2.mp4`) and, when there is one, `published.*`.

`store.ts library` builds a new library for one recording with this checkout's engine: a project of the raw files, on
the raw assembly the scorecard's cases start from (`--start empty` leaves the timeline empty, as a project the editor
makes starts), a project of the published video, and their transcripts. It starts with the skills this checkout ships.
Build the case from it with `dataset.ts` and run passes against its engine; `run.ts` refuses to run passes in the
editor's own Scarlet.

```sh
$TSX evals/src/store.ts list
$TSX evals/src/store.ts library "Neon review" --out ~/Library/Caches/scarlet-evals/lib-neon --keep   # prints the case command
```

## The dialogue ledger

Every mistake the editor reports in a dialogue cut is an entry with a check, and every change to dialogue cutting is
run against all of them: [DIALOGUE.md](DIALOGUE.md) says how. `ledger.ts check` runs the free checks (unit tests, and
replays of the model's real requests through today's code) and compares with the last recorded run. A replay checks
Scarlet's code, not the model: a mistake the model made is checked by model passes (`trials`), and `ledger.ts` refuses
a replay or command check for one. An entry whose check no longer means anything, such as one for a rule taken out
because current models pass without it, is retired with the reason and kept as history (`docs/AI-AGENTS.md` rules 5
and 18).

## The picture ledger

The same, for mistakes in what the video shows: which recording is on screen, the screen's framing and what of it may
be shown, the camera inset, punch-ins, flashes at cuts and sync. Run it with `--ledger picture`; it lives in
`$SCARLET_EVAL_DATA/picture/` and follows the steps in [DIALOGUE.md](DIALOGUE.md). Its causes add `perception`: a
reading of the picture (screen text, motion, cuts, faces, show areas) missing or wrong.

When a model decision depends on supporting code or skill instructions, keep the entry's check as
`trials` and put the command under `check.diagnostic` with `kind: "command"` and `run`. The ledger
reports these checks separately. A failed diagnostic on a fixed entry fails the run. A passing
diagnostic leaves the model outcome ungraded until a trial measures it.

A command check that runs vitest with `-t` fails when no test matched the filter, so a renamed or removed test can't
pass unseen.

## The dialogue scorecard

`scorecard.ts` turns manifest-eligible `dialogue-playable-v6` passes into **Watchability** (the craft mistakes an editor's ears confirmed, scored by
rate per 10 finished minutes: missed retakes and stutter cuts), **Editorial
match** (cut decisions, take choice, lines kept, words the editor kept, same cuts, pauses, dead air, cut count, space at a cut, restarts left
in, known mistakes), a combined **Overall** (geometric mean of Watchability and Editorial match, withheld when required
evidence is missing), and counts of automated flags, content left in and short tightenings left in, read against the
published video decision by decision (`cutDetail.ts`). Every figure carries a **±**: how far luck alone moves it, from
how much passes of the same recording disagree. A comparison says which changes are more than their ± and on how many
recordings each went that way. Use `--point recommended` (default) or `--point automatic` to grade each playable cut
separately. Join several runs into one side with commas (one run per recording). `regrade.ts` brings saved runs up to
the current rules offline, and `rescore.ts` rescores them from their original library; neither spends model tokens. See
[DIALOGUE.md](DIALOGUE.md).

## What it measures

Times are seconds on the dialogue recording's source clock, so runs from different versions can be compared.

**Removals** (`metrics.ts`, `score.ts`). Seconds and cuts for each category: retake, filler, pause,
coaching, and automatic removals in historical runs. Results are split by tier:

- **Applied:** confident cuts.
- **Review:** staged cuts. This tier also records the AI's second-pass verdict (cut, keep, or ask) and the
  editor's decision (approved, skipped, or pending).

**Edge quality.** These metrics cover each join a tier introduces.

- **Level class.** Each edge is classed as silence, low, or speech. The level is the loudest frame within
  ±20 ms of the edge. Silence is below the recording's room floor plus 8 dB. Speech is at or above the
  typical speech level minus 18 dB. The floor and speech level are the 15th and 85th percentiles of the
  recording's own levels.
- **Level source.** Levels are decoded at full band (16 kHz, 10 ms frames) from the original file with ffmpeg.
  The same joins are also measured on the engine's cached waveform. That view shows what `dialogue_check_join`
  and the scan can actually see.
- **Coarse grid.** Counts edges on whole seconds, half seconds, or the 0.48 s phase.
- **Clipped words.** A word is clipped when its transcript timing crosses the edge by more than 20 ms.
  Transcript timings drift, so the stricter "clipped and not silent" count is the one to trust.
- **Hand-analysis method.** `--kept-side` reads the loudest 50 ms on the kept side. "Per-cut edges" counts both
  edges of every listed cut, the way the original hand analysis did.

**Showable area** (`showable.ts`, `showableMeasure.ts`). Whether a cut keeps a screen recording inside what the
editor means viewers to see: the window being presented, without the desktop, other apps or a call beside it.

- **Labels.** The editor confirms a box on a frame of the recording, once for each window layout. The file is
  `{"schema":1,"recording":"<media id>","labels":[{"at":<second>,"area":{"left":0.08,"top":0.1,"right":0.84,"bottom":0.89}}]}`,
  edges as fractions of the picture. List an edge under `soft` when the picture has no line there. Keep the
  file with the case, never in the repository.
- **Holds.** `--recording <file>` reads one frame every five seconds and records the stretches each box holds for:
  every edge it needs is still a line where it was. A window that moves or resizes ends the hold, and that
  time stays unlabelled until a box is confirmed for it.
- **Score.** `--timeline <json>` looks at a version every half second. Of the labelled screen time on picture,
  `outsideShare` shows anything more than 1% of the picture past its box and `farOutsideShare` more than 5%.
  `worst` lists the moments to look at. A box can hold by chance on a different window with edges in the same
  places, so check `worst` against frames before trusting a change in the score.

**Pacing** (`pacing` in `metrics.ts`). What each version still plays, read from the transcript's words on that
version's timeline: the source, the applied cut, the proposed cut and the reference.

- **Gaps.** A stretch of half a second or more without a word, counted apart inside kept footage (the pass never
  touched it) and across a join (a cut left it). Also the gaps of a second or more, the median gap at a join, and
  dead air: the time in gaps over a quarter-second beat.
- **Doubled words.** Counts consecutive deliveries of the same word or phrase, including repeats across a join.
  The second delivery must begin within three seconds of the first ending. For phrases over five words, the two
  starts must be within 25 seconds of each other. The reference count includes deliberate emphasis ("very, very").
- A typed or silent demonstration is a gap here. The reference's own count is the floor a cut can reach.
- **What the task left.** The headline gaps, dead air and doubled words are measured on the edit the task ended on:
  the applied cut plus the task's own later changes (closing-check repairs, staged picks it applied). With an engine,
  that is the head of the task's branch whenever one of the task's changes made it. `recommended…` and the
  `restartsLeft`/`silencesLeft` counts take out, too, every staged cut still waiting for the editor that the agent
  marked `cut`, including cuts staged on earlier versions: they go in with the editor's calls. `stagedWaiting` counts
  those earlier-version cuts. Scored on the applied version, a pass whose closing check cut a 73-second wait was
  charged for it (2026-11-17).

**Held by Scarlet.** Staged cuts the agent submitted as `cut`: the measured edit needs review.

**Against a reference** (the editor's final or approved cut). This section is scored at three operating points:

- `applied`: the confident cuts alone.
- `recommended`: what the task left, less every staged item the AI marked `cut`.
- `proposed`: what the task left, less every staged item.

The metrics are:

- Word keep/cut labels, giving precision, recall, and F1 of removed words.
- The same for removed time.
- Edge F1 at 20 and 100 ms, plus the median and p90 placement error of edges matched within 1 s.
- Required lines missing: sentences the reference keeps (≥80% of their words) that the candidate cuts
  (≥50% of their words).

Labels derived from the editor's approve and skip decisions give a separate agreement score.

**Trace.** This section covers the agent's process:

- Time to finish: from the request to the task's end on the wall clock, queue and the editor's answers included.
- Active time, which excludes time spent waiting for the editor's answer. A task claimed again after a restart keeps
  only its latest start, so active time and the times below count from its first event when that is earlier.
- Time to the first change.
- Time to the first call for the editor: when the first staged cut reached Needs your call. This is how soon
  the editor can start deciding. Also the time to the agent's first saved recommendation.
- Tool calls by tool, and errors by tool.
- Listening calls (`source_audio` or `listen`, or `includeAudio` on a check, inspect, or review), visual inspections,
  and level reads.
- `task.usage` token counts when the engine records them.
- Estimated cost: the engine's `estimatedApiCostUsd`, each run priced at its model's API list price and speed. Runs use
  the editor's subscription, so this compares configurations; it isn't a bill. A model the engine has no price for
  leaves the run without a cost and is named instead.
- The submitted plan by kind and decision.
- The share of edged cuts whose edges were checked with `dialogue_check_join`.

## Scarlet in use

`inUse.ts` reads how Scarlet's work fares with the editor from their own library, with no model and no engine. Run it
any time; it works everything out again from the whole history.

```sh
node_modules/.bin/tsx evals/src/inUse.ts                # your library; add --since 2026-11-18, --project <name>, --json
```

- **For you.** Of the calls and flagged edits Scarlet sent the editor, how many they revised or rejected (**worth your
  look**) and how many they kept as they were. Of every edit they changed, how many Scarlet had sent them first; the
  rest it missed. A call a pass applied is counted once, as the call. An edit flagged only because the editor had it
  revised isn't Scarlet's doubt and doesn't count as sent.
- **Revisions.** Of each revision the editor asked for, of a call or an edit, whether they kept what came back, sent it
  back again or rejected it. A request about a To do while it was one ("Add it" on a spot for B-roll) has Scarlet do
  the work the To do named: it is counted apart, as a To do done, and the edit it made is judged as Scarlet's own.
- **Speed and tokens.** Medians per request kind (first cut, revision, rejection, to do, edit) and per model for first
  cuts: time from the request to its first save with an edit in it, to done, the time Scarlet worked, and the tokens of
  the request's runs and the checks it started. A first cut's tokens are also given per minute of footage: the length
  of each recording its dialogue plays, which it reads whole, not the length of the cut.
- **By week**, once there is more than one, so a change shows as a trend.

Deleting a project deletes its history from the library, so each run of the editor's own library saves what it read to
`<eval data>/in-use/history.json` and keeps reporting a project that has gone. `--db <copy> --save` adds a copy of a
library taken before its projects were deleted, and keeps what was saved about a project later than the copy. `--db`
without `--save` reports that library on its own.

## The picture scorecard

`pictureScorecard.ts` scores facts about what a cut shows, not a match with one editor's taste, with a ± from how much
cuts of the same recording disagree. It reads no model.

- **Clear of what you talk about.** While you say a sentence you marked, how much of the main thing you marked is on
  screen: not under the camera, not cut off by a zoom or crop. It needn't be exact, so a cut scores by how close it
  gets (a zoom that trims a tenth of the box scores 90% on that sentence), averaged over the sentences. A zoom into it
  that keeps it all scores 100%. A crop may cut the wider view marked round it, and the camera over the wider view is
  reported, not counted.
- **Shown while you talk about it.** While you say a sentence you marked, the screen is on picture.
- **Kept off when it mustn't show.** While you say a sentence you marked "don't show the screen" (H: your notes, a
  script, a call), the screen isn't on picture.
- **No flash shots.** No layout (camera, camera over the screen, screen) on for under 1.5 s between two others. Without
  marks the camera is the recording on screen that is heard most, and a cut where nothing says which that is has no figure.

The marks come from you: `talkedAbout.ts` opens a page on this computer that shows your screen recording with your
voice, a sentence at a time, and you drag a box round the main thing you're talking about (1) and, if you like, one
round the wider part of the screen that's also fine to show (2). N (nothing on this screen is what you mean) and H
(this screen mustn't be shown) answer every sentence until the screen changes. The marks are saved as you go to
`<eval data>/talked-about/<screen recording>.json`, and every cut of that recording is scored against them; a cut
that plays a sentence you didn't mark isn't scored on it. A sentence keeps its mark when a later cut takes off some of
its words or splits it, and one you marked in two halves shows the boxes of both when it plays whole again. Stepping
past a sentence leaves its marks as they are; changing what it shows puts one new mark in their place.

The page offers only what the project's video plays now, so retakes and other footage its cut took out are never
marked, and leaves out screens the video never puts on picture (`--all` offers everything). It asks about the most
different screens first, one sentence each, then comes back for another on each screen, so a few minutes of marking
covers every screen.

```sh
tsx evals/src/talkedAbout.ts --project <name>                 # mark sentences, at http://127.0.0.1:4719
tsx evals/src/pictureScorecard.ts --project <name>            # the project's video as it is now
tsx evals/src/pictureScorecard.ts <run dir> [<another run dir>] [--labels main,change]   # eval passes, compared
tsx evals/src/pictureScorecard.ts --timeline <file>[,<file>]
```

run.ts saves the cut each trial left as `applied-timeline.json`, so eval passes can be scored on the picture later. A
run recorded before 2026-12-17 saved it without the held cuts that went in as a pass finished, or anything changed after
them: run main again before comparing its picture with a newer run.

## Known moments, and how far trials agree

Two trials of one configuration never make the same cut, so one rerun can't show whether a change fixed anything.
`moments.ts` reads finished trials and answers the two questions a change has to pass.

**Known moments.** A place where a cut has gone wrong before: a restart left in, the wrong take kept, a line dropped.
The case folder's `moments.json` says what the finished edit should play there:

```json
{ "schema": 1, "moments": [
  { "id": "broken-first-take", "mediaId": "med_…", "start": 770.7, "end": 775.0,
    "plays": "I remember there was a time where you would occasionally see",
    "note": "Broken first take, then the whole one." } ] }
```

`start` and `end` are the recording's seconds, wide enough to hold every delivery of the line. `plays` is compared as
words (case and punctuation don't count), so either of two matching words can be the one cut; give a list when
several readings are right. Each trial comes out `right`, `asked` (a staged cut waits for the editor there, with what
approving it plays) or `wrong` (with what it played). A trial's `evaluation.json` carries them as `score.moments` and
counts them in the headline. Moments are the editor's words: keep the file with the case, never in the repository.

**Agreement.** For the trials of one arm: the F1 of each pair's removed words, the words every trial removed, the
words they split on and how many places those fall in. With a published reference it also says how often the editor
removed a word every trial removed, and one they split on. A difference between two arms smaller than the
disagreement inside one arm is not a result.

```sh
# Arms are labelled sets of runs: folder names under results/runs, or paths.
$TSX evals/src/moments.ts --case my-case --runs main=2026-…-aaaa,2026-…-bbbb --runs branch=2026-…-cccc
```

It prints each arm's headline numbers with their spread, a row per moment and the agreement table. Run at least four
trials an arm. Results saved before a trial stored what it left (`score.left`) are read from their applied cuts.

## Check the flags by ear

The flags are counted from transcripts and levels, never heard. `calibrate.ts sheet` takes one pass per recording,
picks a few spots of each kind of flag plus some joins nothing flagged (mixed in blind with the mid-word cuts), cuts a
clip of Scarlet's cut and of the published video at each, and writes one self-contained page, clips inside, that plays wherever it is opened. Answer each spot, press
Save answers, then `calibrate.ts score answers.json` says how many spots of each kind were real: the share of each count
worth believing. Clips are rebuilt from the cut's kept ranges with a 10 ms fade, not rendered by Scarlet.

```sh
$TSX evals/src/calibrate.ts sheet <scored run or config folder,...> --out "$SCARLET_EVAL_DATA/calibration/<date>" [--data <root>]
$TSX evals/src/calibrate.ts score "$SCARLET_EVAL_DATA/calibration/<date>/answers.json"
```

## Build a case

A case is a project, a source version to cut from, the request (instruction and skills, as the app sends
them), the words and levels for each dialogue recording, and an optional reference.

```sh
# From a finished run: source version, request and the run itself (for replay and offline re-scoring).
$TSX evals/src/dataset.ts build --project prj_… --from-task tsk_… --with-scan --id my-case

# Reference = the editor's finished cut.
$TSX evals/src/dataset.ts build --project prj_… --source <version> --reference-version <final version>

# Reference = the video that was published, cut from this raw footage by its editor.
$TSX evals/src/dataset.ts build --project prj_… --source <raw assembly version> --published-media med_…

# Reference = the editor's approve/skip decisions on that run's review (and its applied cuts).
$TSX evals/src/dataset.ts build --project prj_… --from-task tsk_… --reference-decisions

$TSX evals/src/dataset.ts list
```

**A published video as the reference** (`published.ts`). Import the finished video into any project of the library
and let it transcribe, then name it with `--published-media` (or pass its words as `--published-words file.json`).
Its words are matched to the raw recordings' words by text and time together (`packages/mcp/src/reference-match.ts`),
so of a line said twice only the take that plays counts as kept. The case stores what was kept of each recording
and the published video's own words, which give its pacing: the gaps and doubled words its editor left.

- The build prints how many of the published video's words were found in the recordings and warns under 80%.
  Speech no recording has (an intro recorded later, a sponsor read) is set apart and never scored.
- For each join whose two adjacent words can be identified in one recording, the score checks whether Scarlet
  joins those exact takes. It reports the median signed, median absolute, and p90 absolute difference in the
  time between words on the two playback clocks. The coverage count lists joins shared by both cuts and pairs
  Scarlet left unedited. Added narration, ambiguous repeated pairs, and unmatched boundary words cannot establish
  a comparison. The JSON includes the individual matched joins and their published times.
- Word timing estimates the material kept. Each kept piece extends half the published pause past its outer
  words, so removed-time scores inherit that approximation. Exact source-edge scores have no ground truth in a
  transcript-only case. The JSON records `edges: null` for all three operating points. In older saved results,
  any edge metrics accompanied by `reference.published` were computed against estimated padding and should
  be excluded from comparisons.
- Recovering a known 22-minute cut of 169 pieces from its words alone labelled 6275 of 6284 words correctly. Where
  the two transcripts hear a word differently at the edge of a piece, that word is lost from the piece.

**The published picture** (`picture.ts`, `pictureMeasure.ts`, `layout.ts`). With `--published-video <file>` the build
also measures where each recording sits in the published frame, every `--picture-every` seconds (default 2). The
word match says which recording second each published moment plays; the raw assembly says which second of the
other recordings goes with it. Each recording's frame is then found in the published frame by correlation at
every size and place, which gives its scale, its position and the part of it that shows.

- A moment is `camera` (the presenter fills the frame), `inset` (the presenter over another picture), `screen`
  (no presenter) or `other` (neither recording: a graphic, other footage, or a miss).
- A version's own layout is read from its clips' transforms at the same recording seconds, with no render.
- Scored: the share of moments with the same layout, how far apart and how large the two insets are, how much of
  the camera both insets show, and whether the screen is framed the same (the parts shown overlap by 70% or more).
- Frames are compared at 320 by 180 in blocks of 8 pixels, so a position is good to about 3% of the frame. A dark,
  nearly featureless screen can go unfound and count as `other`.

`--suite regression` marks a case that guards behavior that already works. Keep regression cases apart
from capability cases, which measure how good cuts are, and read their results separately. `--with-scan`
stores every saved set of dialogue-scan windows for replay. The engine only serves windows for its current
detector settings, so these are read from the library database, read-only.

Review decisions come from `GET /api/projects/:id/review-decisions[?taskId=]`
(`apps/server/src/routes/evalExport.ts`). Engines that predate the route are handled by computing the same
records locally from changes and timelines. Choices the editor has staged in the review UI but not yet
applied live in the app's local storage. They count as pending.

### Match a finished soundtrack to its source

Use `match_audio.py` to locate the original samples behind each passage in an export. It needs Python 3.9+ with NumPy 1.20+, `ffmpeg` and `ffprobe` on PATH. Both inputs stay local. The first audio stream is used by default. Select a microphone or mix with `--raw-track` and `--final-track` (zero-based).

```sh
python3 evals/tools/match_audio.py /path/to/raw.mp4 /path/to/final.mp4 \
  --output "$SCARLET_EVAL_DATA/reference.json"
```

The script retrieves candidate passages by their sound spectrum, checks the waveform at its native speed and refines each join in a second frequency band. The final may reorder and reuse passages, add music, change gain or replace the picture. Matching requires enough of the original audio to survive. The tool assumes a constant frame rate for locating edges and a single source recording. Speed changes, voiceovers, missing sources and indistinguishable duplicate takes can leave regions unmapped.

`segments` lists source and final start/end times in seconds, in final playback order. `joins` records the source edges and the range of plausible boundary times on the final clock. Quiet boundaries can be uncertain by several frames. `keptSource` merges repeated source time. When any final passage lacks a reliable source match, the tool records it in `unmappedFinal`, sets `removedSource` to `null` and exits with status 2. Use the map to inspect these passages before selecting the pair for full-video removal scoring.

Run `python3 -B -m unittest discover -s evals/test -p test_match_audio.py` for synthetic checks of reordered and reused material, gain, noise and unmatched audio.

### Score a waveform-matched final

For a cut of one audible source at its native speed, `score_audio_reference.py` reads an audio correlation map,
the raw source's word timings and an actual Scarlet timeline. It runs offline with Python 3's standard library.

```sh
python3 evals/score_audio_reference.py --reference "$SCARLET_EVAL_DATA/reference.json" \
  --case-dir "$SCARLET_EVAL_DATA/cases/my-case" --timeline "$SCARLET_EVAL_DATA/candidate.json" \
  > "$SCARLET_EVAL_DATA/candidate-score.json"
```

An evidence JSON with `mediaId` and a `words` array can be supplied with `--evidence` in place of the case.
With a stored case, `--evaluation evaluation.json --tier applied` (or `proposed`) resolves its saved timeline.
The reference must account for the full published soundtrack. The score brackets each reference edge using its
earliest and latest plausible time, any independent high-band bounds, and one frame of margin.

The JSON reports precision, recall and F1 for removed words and seconds within the confidently labeled source.
It includes the words cut or kept in error, the kept sentences lost, and how many pairs of shared source words
play in reverse order. Spacing is the end-to-start gap at actual joins with the same two identifiable source
words on both playback clocks. Its report includes coverage, pairs left unedited, signed and absolute gap errors
in milliseconds, and each matched instance. `python3 -m unittest discover -s evals/test -p 'test_audio_reference.py'`
checks these metrics against synthetic timelines with known answers.

In `spacing`, `longerByOver200Ms` and `shorterByOver200Ms` count matched joins where the candidate pause
exceeds or falls short of the human pause by more than 200 ms. The signed error is rounded to 0.01 ms before
thresholding. Exactly +200 and −200 ms count toward neither total. The corresponding `Pct` fields use
`sharedJoins` as their denominator and are `null` when there are no matches. Report `sharedJoins` alongside
`eligibleJoins` so a run that cut differently retains its coverage. To compare two runs on identical joins,
intersect their `matched` rows on `afterWord`, `beforeWord` and `finalAt` using the same source word list and reference.
The two flanks must lie in adjacent pieces in both edits. An intervening wordless piece spans two cuts and is
excluded. If a trim crosses a retained word, the scorer clamps its transcript boundary to the portion that plays.
The resulting gap measures time between retained word intervals and inherits the uncertainty of their alignment.
This scorer accepts a completely mapped single-source final. It rejects maps containing external passages,
uncertain retained-source regions or annotated reference-join exclusions that require a specialized scorer.

### Score both pictures at a cut

`score_frame_pairs.py` compares verified picture cuts with the candidate edit at tolerances of 0, 5 and 10
source frames. Supply one reference file and one candidate file for the same original recording and frame clock.
Each file identifies the source and lists zero-based presentation-order indices of the **last outgoing** and
**first incoming** source picture at each cut. For example, a cut from frame 100 to 200 is represented by
`{"sourceId":"camera-a","pairs":[[100,200]]}`.

```sh
python3 -B evals/score_frame_pairs.py --reference "$SCARLET_EVAL_DATA/verified-frame-pairs.json" \
  --candidate "$SCARLET_EVAL_DATA/candidate-frame-pairs.json"
```

Measure the displayed source pictures from the exports or an independently verified source-frame mapping.
The audio correlation map locates audio boundaries; it cannot supply these picture indices. Within each tolerance
the scorer finds the largest one-to-one set of matches where **both** source pictures of the same cut fall inside
the tolerance, inclusive. A continuous split such as `[100,101]` is ignored in the candidate. Report the
matched count and percentage of **verified reference cuts** with `candidateCuts` and the number of human cuts
for which pictures were verified. An empty reference yields a null percentage. This measures recall on the
verified subset. `python3 -B -m unittest discover -s evals/test -p test_frame_pairs.py` runs the synthetic controls.

## Replay published word choices at the join

A waveform map from `evals/tools/match_audio.py` can also supply the exact removed words for a conditional test of Scarlet's edge placement. Use a case built from one raw dialogue clip at normal speed. Each mapped forward join between two kept words is submitted separately as a word-index removal. A join is excluded when the measured uncertainty at its edges, plus one final-video frame on either side, changes any word's keep/cut label. Counts show pause-only, backward and other excluded joins, along with the applied, review and returned-for-revision totals.

```sh
node --import tsx evals/src/wordEdges.ts --case my-case --reference-map /private/path/audio-map.json --out /private/path/baseline.json
node --import tsx evals/src/wordEdges.ts --case my-case --reference-map /private/path/audio-map.json --baseline /private/path/baseline.json
```

The first run reads and caches the recording's waveform, peaks and voice activity from the engine. Subsequent runs replay offline on the same measurements. `--engine URL` selects the engine and `--waveforms PATH` selects a private cache. The output records how many joins removed a different set of word midpoints and the mean absolute error in the gap between the kept words, in milliseconds, before and after the timeline's frame rounding. A baseline comparison scores common joins on identical case inputs. Each result also includes every eligible join for that version. Use the full task benchmark to measure the agent's choice of words.

## Compare two revisions on a frozen episode

`compare.py` runs each checkout's real cut planner on the same source word occurrences and writes a Markdown scorecard and a content-addressed JSON report. Use it for cut placement and pacing. It works offline after setup. A prepared episode can be copied between machines. Install the locked dependencies in each checkout with `pnpm install --frozen-lockfile`.

```sh
python3 -B evals/compare.py "$EPISODE" --baseline "$BASE_CHECKOUT" --candidate "$CANDIDATE_CHECKOUT" \
  --baseline-leave 0.25 --candidate-leave 0.15
python3 -B evals/compare.py "$EPISODE" --check-baseline
```

The first command requests 250 ms and 150 ms between retained words. Both values go through the planner's `leave` argument and audio checks. For a code comparison at one pacing setting, pass the same value twice. Without either flag the runner measures the engine's default word-cut placement and counts pause-only joins separately. Both checkouts must implement the measured planner API. The runner builds their shared and timeline packages before scoring. Newer graders or engine changes get their own reports.

**Prepare once.** Keep one directory per episode version outside the checkout, with:

- `cases/<id>/` containing the saved case, raw timeline, timed words, plans and their source versions.
- `media/presenter.mp4`, `media/published.mp4` and any other original camera recordings; `reference-audio.json` from `match_audio.py` (above).
- `waveforms.json` containing the full cached 20 ms waveform pages and voice activity used by `wordEdges.ts`. Use the same raw recording, source clock and audio stream throughout.
- `pictures.json` containing verified outgoing and incoming source-picture indices and the raw presenter's SHA-256 as `sourceId`, plus `source-pts.json` containing its presentation times in seconds (source time zero at PTS zero). To prepare them, run `uv run --with opencv-python-headless python -B evals/tools/verify_pictures.py "$EPISODE"` with FFmpeg available. For a presenter inset, supply its normalized `--inset X Y W H`. The verifier fits the camera crop on a separate frame. The image and motion across three consecutive frames must then identify a unique cut on both sides. Check representative matches and record layouts outside its coverage.
- `provenance.json` can record the published source, episode split, capture methods and editorial settings.

Run `python3 -B evals/compare.py "$EPISODE" --freeze CASE_ID` to hash the private inputs. Run a comparison with `--accept-baseline` to pin the report, then use `--check-baseline` to reproduce it on the same revisions. The latter reads the pinned settings. Run it on the second machine after copying the episode and checking out the recorded revisions. If the grader or inputs change, keep the old episode and pin a new version. Private caches in `preparation/` and results in `results/` are outside the input lock.

**Read a comparison.** Pacing counts use only the same word occurrences placed in both variants. They include a pause left intact when the requested trim is unnecessary. Long and short errors are strictly beyond ±200 ms. Consult the per-side eligible counts, calls for review, word errors and omitted joins alongside the paired rate. Frame recall uses all independently verified picture cuts, including those without a corresponding placement. A zero denominator has no percentage. The input words came from the published choice; this measures placement conditional on those choices. Use a full model trial below to measure editorial selection. For partial soundtrack matches, `unmappedFinal` stays visible and whole-source cut/keep scores require separate evidence.

`extraKeptWordTrimMs` flags cuts overlapping a kept word by more than 20 ms beyond the overlap in the published edit. These are listening cues because timed word boundaries are approximate.

`python3 -B evals/listen.py "$EPISODE" /private/path/to/comparison.json` prepares blind A/B clips of the largest improvement, regression and a near-neutral change among comparable joins. Each pair has the same source context. Its randomized assignment remains stable on replay. Ask for a preference before opening `listening/answer-key.json`.

## Run

`--configs` defaults to `gemini:gemini-4-neon:medium` (Gemini 4 Neon, medium effort), the default model for evals and
benchmarks unless comparing models or asked otherwise.

```sh
# Show exactly what would be sent. Nothing is launched without --yes.
$TSX evals/src/run.ts --cases my-case --configs gemini:gemini-4-neon:medium --trials 3 --dry-run

# Launch (billed agent tasks).
$TSX evals/src/run.ts --cases my-case --trials 3 --yes
```

`--yes` refuses a case with no published video attached (`reference.published`): its scorecard would fill only 2 of 15
lines, as 24 passes on 2026-11-19 did. An audio map alone feeds the published-word figures, not the card. Attach the
published video (`dataset.ts build … --published-media`), or pass `--partial-score` when the other figures are what the
run is for. It refuses in the same way a case with a recording its published video plays nothing of, such as a sound
check: the card would leave the mistakes, cut decisions, take choice, pauses and Overall blank. Build that case from a
version that leaves the recording out or mutes it. A case frozen with its own grading transcript (`gradingEvidence`) is
scored on that transcript, whatever transcript the trial cut from, so a transcriber comparison keeps one measuring stick.

Each trial follows these steps:

1. Creates a branch from the case's source version. Its name includes the trial number and a unique run ID, even when long case or model names need shortening.
2. Sends the composer's first-cut request on that branch.
3. Waits for the task. A question, a timeout or an engine that misses six status checks in a row cancels it. So does a run cut short, by its model's connection or an engine that restarted: Scarlet would go on with it by itself as another task, which the trial doesn't score.
4. Switches the project back to the editor's branch.
5. Scores the run.

Trials run one at a time because a project has one head. The project shows the eval branch while a trial
runs. Results land in `results/runs/<time>/<case>/<config>/trial-<n>/` (`evaluation.json`, `summary.md`,
`task.json`). The mean ± spread for each case and config is in `results/runs/<time>/summary.md`. Rebuild the
summary with `--summarize <dir>`.

For audio-matched cases, read `recoveredWordRemovingCuts` against `editorWordRemovingCuts`, alongside `missingVerifiedWords`. A recovered cut joins the same two source-word occurrences across a splice. `matchedPauseErrorMs` averages absolute pause differences only on the `matchedAudioJoins` shared by both edits. Unmapped passages contribute no joins. A crossfade with quiet handles uses each word’s actual playback time. The scorer counts a crossfade touching speech as ambiguous and records unsupported mixes as unavailable.

**Edges against the editor's own cuts** (`editorEdges` in `published-words.json`, `editorEdge…` in the headline). The waveform map gives each editor cut an out edge and an in edge in the recording, each with the window over which the cut sounds the same: the plausible boundary shift plus one frame. A candidate edge of the same side within 0.6 s of that window counts as the same cut. Inside the window it matches (`editorEdgesInWindow`, a fraction of `editorEdgesShared`). Outside, the frames at speech level between the candidate edge and the window are sound the candidate plays that the editor removed (`editorEdgePlaysRemovedSpeech`) or sound the editor kept that it drops (`editorEdgeDropsKeptSpeech`). Their sum is `editorEdgeSpeechMisses`, and `editorEdgeSpeechMissesOver100Ms` counts the ones you'd hear. Speech uses the edge classes above (the recording's 85th percentile level minus 18 dB) on the grading evidence's levels. Both sides are where the sound switches. The editor's comes from the published audio, which on Muse switches a frame after the picture cut (41 of 46 clear cuts). The candidate's is where each clip is heard, the middle of its audio fade: Scarlet's dialogue audio runs a frame past each picture edge and crossfades over two frames, and that handle's own edges are silent. Read at the handles, every Muse in-edge looked a frame early and every out-edge a frame late. No word time enters this measure, so it is the one to read when comparing transcripts or aligners. The pause and join metrics above place their targets with the grading words. To use it on a case built with `--published-media`, map the published video with `tools/match_audio.py` and freeze the case with that map as its reference.

For a change to the prompt, model or transcription, run three fresh trials per configuration. Each
trial requests a digest of the ordered word occurrences and timings actually read by the editing tools.
`transcripts.json` compares those receipts with the frozen words and engine snapshots before and after
the task. A missing receipt, an older MCP without this feature, or a changing transcript excludes that
trial from the mean and leaves its evidence available. To test a new transcription, freeze a case for
each transcript on the same media and published reference.

With `SCARLET_EVAL_DATA` pointing to a frozen episode, each live trial saves its applied timeline and
`published-words.json`. The latter lists which definitely published source-word occurrences the trial
removed and the fraction it kept. The report needs positive evidence for each word. Unmapped footage
therefore contributes no labels. Score an archived run the same way with
`python3 -B evals/score_audio_reference.py --case-dir "$CASE_DIR" --reference "$EPISODE/reference-audio.json" --evaluation "$EVALUATION" --verified-keeps`.

The same report includes `cutWordDistance`. It adds editor-kept words the candidate removed and
editor-skipped words the candidate kept, then divides by the number of labeled source occurrences.
On a partly matched soundtrack, a skipped word needs a verified local forward splice. It could still
appear in an unmapped passage. The report records that scope and excludes unknown words from the
denominator. Compare the two error counts as well as their sum. A word counts as retained when at
least half of its source duration plays. First-consonant and fade checks are separate measurements.

Score an existing task (read-only) or a case's stored run (offline):

```sh
$TSX evals/src/run.ts --evaluate-task tsk_… [--reference-version <v>] [--kept-side]
$TSX evals/src/run.ts --evaluate-case my-case
```

## Replay

The replay runs a stored `dialogue_apply_cuts` plan offline through the planning step the tool itself calls,
`planDialogueCuts` in `packages/mcp/src/dialogue-plan.ts`. That step covers:

- Word-reference resolution.
- Quote checks.
- Edge checks, snapping and padding.
- Review staging and the gate report.

```sh
$TSX evals/src/replay.ts --case my-case                       # vs. what the run produced
$TSX evals/src/replay.ts --case my-case --baseline <earlier replay.json>   # vs. before your code edit
$TSX evals/src/replay.ts --case my-case --plan edited-plan.json           # a different plan
$TSX evals/src/replay.ts --case my-case --drop-quotes   # compare the same plan offline without its optional quotes
$TSX evals/src/replay.ts --case my-case --parts          # every part of a pass that saved as it went
$TSX evals/src/replay.ts --case my-case --parts --baseline <earlier …-parts.json>
```

A pass that saves as it goes submits a plan for each part, each on the version the part before it left. `--parts`
replays the last plan on each version and totals them, so the replay covers the pass and not its first few
removals. Edges are also measured as the engine saves them, each removal rounded inward to whole frames, and each
result lists the applied edges that land on speech (`appliedOnSpeech`), in source seconds. A case that stores only
some of the run's versions replays the parts it has and names the rest.

Scan windows become join evidence through the tool's `dialogueScanPage`. Offline there is no live
measurement, so an edge that no scan window covers stays unmeasured.

The output reports the following:

- The plan's outcome: ready, or needsRevision with the disputed quotes.
- The gate's changes.
- Tier transitions from the original to the replay.
- Edge quality of the replayed outcome.
- Per-range differences from a baseline.

The scan-window set that best reproduces the original run is chosen automatically.

## Principles

- Grade outcomes with code. LLM judges are for trend dashboards only, never for pass or fail.
- Run several trials per configuration. Agent runs vary, so compare means with their spread, not single runs.
- Keep a regression suite separate from capability cases.
- Measure with evidence independent of the system under test. Compare 10 ms levels decoded from the
  original recording with the waveform Scarlet used for its decisions.
- Never commit user data. Everything project-derived stays in `$SCARLET_EVAL_DATA`.

### Picture cut to first word

For frozen single-presenter episodes with verified picture observations, score a saved timeline locally:

```sh
SCARLET_EVAL_DATA="$EPISODE" node --import tsx evals/src/entrances.ts --case "$CASE" --version "$VERSION" > entrances.json
SCARLET_EVAL_DATA="$EPISODE" node --import tsx evals/src/entrances.ts --case "$CASE" --timeline candidate.json --baseline entrances.json
```

The baseline may also be an exported timeline. The paired report gives mean absolute timing error for each edit on the same matched entrances, the change in milliseconds, and the joins each edit alone matched. A negative change means a closer match to the editor. The report includes the first 40 seconds separately.

Use `--timeline candidate.json` for an exported timeline. New model trials, `--evaluate-case` and `--evaluate-task --case` also write `picture-entrances.json` when the episode contains picture evidence. The grader checks the frozen inputs. Older picture observations resolve the frame timestamp with FFprobe against the hash-checked finished movie. New observations store the presentation timestamp directly. Prepare a reference with the existing audio and picture tools. Candidate media and the editor reference stay outside Git.

Each row measures from the incoming presenter picture to the aligned start of the incoming take’s first spoken word. Positive values mean the picture leads the voice. Negative values mean the voice starts first. Both neighboring source-word occurrences must match uniquely. Scarlet uses the actual audio placement and first displayed project frame. The reference uses the verified published frame timestamp and its independently mapped soundtrack. Uncertain word boundaries, a partial word, an onset under an audio fade, or an unmatched picture have their own outcomes. A different camera or a picture cut under a covering layer may lack comparable evidence.

For repeated trials compare mean absolute error and signed bias **on the same matched joins**, alongside coverage and candidate-wide counts of trimmed words and onsets inside fades. Missing observations stay unscored. The JSON includes individual join IDs, candidate and editor times, the first 40 published seconds, and episode and candidate digests. The editor’s timings are evaluation labels. Keep the desired delivery and exceptions in a selectable custom skill.

To test one custom guide on the same frozen footage, pass `--skills skill-name` to replace the case’s selection for that run. To add a guide to the original selection, pass `--add-skills skill-name`. The source timeline and the editing request stay fixed across arms. Each trial records the selected IDs, current names and versions. Keep model, effort, source case and trial count fixed across arms.

### Choosing between two recorded takes

Use this experiment to measure whether a model picks the delivery an editor used. A passage has three choices. Keep the earlier rendition and join it to the later continuation, start on the later rendition, or keep the whole passage. Scarlet supplies repeated phrases and the original audio. The selected skill describes the desired edit. The model chooses. The editor’s export is used only for scoring.

Use a fresh private directory for each run. A source evidence JSON contains timed words and the duration of the recording. Repeat `--episode` for other recordings and `--guide` for other Markdown guides.

```sh
python3 evals/prepare_take_pairs.py \
  --episode example holdout "$SOURCE" "$EVIDENCE" --out "$STUDY/source"
python3 evals/take_listening.py prepare --manifest "$STUDY/source/cases.json" \
  --guide "$STUDY/current.md" --guide "$STUDY/candidate.md" --out "$STUDY/batch"
```

Give the runner only `batch/requests.jsonl` and the WAVs it names. Each passage appears with the same words with and without sound. A second presentation swaps the excerpts and rotates the answer letters. Lock the model, decoding settings and guides before opening the reference. Verify that the runner can identify two different spoken lines in their presented order. Each response must record the request ID, original prompt SHA-256, ordered WAV SHA-256 digests, attachment count, number of audio tokens, seed, temperature and answer text. An ambiguous answer counts as a miss on a labeled passage.

On Apple silicon, the optional MLX runner accepts a local Gemma 3n model directory and performs inference offline. In a separate Python 3.12 environment the measured setup used `mlx-vlm==0.7.12`, `mlx==0.32.4`, `transformers==5.23.0` and `soundfile==0.14.0`. The 4-bit checkpoint was `mlx-community/gemma-3n-E4B-it-4bit` revision `505468a22e5703ff090e222aae9beedec49b383f`. Save the exact model revision and runtime package versions with each study. For three-option passages, use the same one-letter decoder for every arm.

```sh
python3 -B evals/run_take_listening_mlx.py --model "$MODEL_DIR" \
  --input "$STUDY/batch/requests.jsonl" --output "$STUDY/responses.jsonl" --choice-letters ABC
```

The runner joins the two original waveforms with 750 ms of silence so the model can hear both within one audio input. Its receipts include both original hashes and the joined waveform hash. Calibrate with two spoken phrases whose words are absent from the prompt. Reverse their order and check both transcriptions. Also ask the model to identify the excerpts by letter in both orders using the experiment’s decoder. Record any failures alongside editorial accuracy. The runner writes `responses.jsonl.runtime.json` before inference and records its hash with every answer. Seal the completed batch before decoding. Keep the receipt and original batch for replay. New request IDs bind each response to its private answer mapping. When replaying an older batch with numeric IDs, pass `--legacy-key-sha256` to `decode` with the key digest from an independently archived choices file or inventory.

Supply a separate private JSON object mapping each recording ID to its source word evidence and independently prepared `reference-audio.json`. For example, `{"example":{"words":"/private/path/words.json","reference":"/private/path/reference-audio.json"}}`.

```sh
python3 evals/label_take_pairs.py --manifest "$STUDY/source/cases.json" \
  --sources "$STUDY/reference-index.json" --out "$STUDY/labels.json"
python3 evals/take_listening.py seal --requests "$STUDY/batch/requests.jsonl" \
  --responses "$STUDY/responses.jsonl" --runtime "$STUDY/responses.jsonl.runtime.json" \
  --runner evals/run_take_listening_mlx.py
python3 evals/take_listening.py decode --batch "$STUDY/batch" \
  --responses "$STUDY/responses.jsonl" --out "$STUDY/choices.json"
python3 evals/take_listening.py score --choices "$STUDY/choices.json" \
  --labels "$STUDY/labels.json" --tier strict --out "$STUDY/score.json"
```

`strict` needs evidence for every word in the repeated phrase, `majority` needs a majority on each occurrence, and `provenance` uses corresponding word positions with no contradictory evidence. On partially mapped soundtracks these tiers can establish a local choice at a verified splice. Append `Global` to any tier (for example, `provenanceGlobal`) to require evidence that also holds across any unexplained audio in the final. Current reference maps contain source and editor file hashes and stream indices. For legacy maps, regenerate with `evals/tools/match_audio.py` and supply the result as `replayedReference` with its archive source record or verified inventory. The report gives each order’s accuracy, the number right in both, and the denominator. Uncertain passages, mixed edits and passages the editor removed entirely stay visible in the label file. Inspect which takes the reference favored alongside a simple always-later baseline. Whole-edit cut recall, retained-word loss and picture-to-first-word timing use the timeline graders above.

### Freezing aligned word times for a dialogue case

To compare placement with the same model-selected word ranges, derive a separate case from the original English source evidence. The command runs Scarlet’s wav2vec2 alignment worker on the recording and audio stream specified in the case. Original Whisper or Crisper decoder JSON preserves its segment groups when available. Without it the frozen timed word sequence supplies the groups.

```sh
python3 evals/freeze_aligned_case.py --case-dir "$EPISODE/cases/$CASE" \
  --source "$RECORDING" --model "$ENGLISH_CTC_WEIGHTS" \
  --segments "$DECODER_JSON" --out "$STUDY/aligned/$CASE"
```

The derived case lives under `cases/$CASE` in the new private output root. `alignment.json` identifies each confidence-qualified word index, the number of remaining estimated words, the original stream and the input, weights and output hashes. Word indices and spellings remain stable. Supply the same inclusive removals to native and aligned cases, then score both timelines against the same independently frozen source occurrences and editor joins. A matched published word on either side alone can hide extra words left in between.

To score live model decisions, add `--reference "$EPISODE/reference-audio.json"` when freezing. Use a map from `tools/match_audio.py` with the source file hash and audio stream. The output root then contains the verified audio map, an episode lock, the candidate evidence for the model, and a byte-for-byte copy of the original source evidence in `cases/$CASE/grading-evidence.json`. Deriving another case from this one preserves that original grading transcript. A freeze without an audio map also preserves the original transcript for subsequent offline scoring.

Set `SCARLET_EVAL_DATA` to the derived root for `evals/src/run.ts` and point it at an engine holding the candidate transcript. The runner checks the case declaration, transcript files and map before starting a trial. Its published-word recall, skipped words retained, exact audio joins and matched pause error use the original transcript. Picture entrance scoring uses those same original words when verified picture observations are supplied. `published-words.json` records both the grading file and the ordered-word digests. Compare arms only when their grading word and reference digests agree. Older original cases use their own source evidence.

### Optional suggestions from an editor’s past cuts

`editor_history.py` trains an offline experimental model from one editor’s other frozen recordings. It
produces possible source-word removals and the words that would meet at each splice. The target input
is its raw case. Historical editing preferences come from the editor’s own training corpus. The editing
model can take, change or ignore any suggestion. The generator runs only when invoked for an experiment.

Create a private JSON array with one `{"caseDir": ".../cases/<id>", "reference": ".../reference-audio.json"}`
per training recording, in a fixed order. Paths are relative to the manifest or absolute. Each
correlation must carry the recording hashes and audio streams from `tools/match_audio.py`. Reserve whole
projects for evaluation and keep alternate exports of the same performance together. The runner
rejects duplicate project IDs and overlapping source or editor digests. Run in an environment with NumPy and scikit-learn (tested with
2.5.4 and 1.9.1). It fits the model in memory and records the library versions and input digests.

```sh
python -B evals/editor_history.py --history "$PRIVATE/history.json" \
  --case-dir "$EPISODE/cases/$CASE_ID" --out "$PRIVATE/suggestions.json"
```

Use `--include-markers` to reproduce the alternate arm that includes decoder annotations in training labels.
To try a suggestion file in Scarlet, attach the JSON to a request editing the matching recording and
ask the model to use the suggestions at its discretion.

Compare the identical editing request with and without the optional suggestions. Score the applied
timelines on exact word-removing joins, lost editor-kept words and `cutWordDistance` on the same frozen
reference. Retain the source-only baseline, model seed, prompt and footage digests with each run.

## Check source selection on short excerpts

Use a separate loopback evaluation engine and its local Node host. Give each case its own project with only the raw excerpts, a speaker transcript on the excerpt clock and, optionally, a pre-existing assembly. Pin the collection guide by ID. Keep reference edits, expected authors and grading windows outside the project. Build the host, server and MCP package first.

```sh
node_modules/.bin/tsx evals/src/sourcePass.ts --yes --project "$PROJECT" --skill "$GUIDE" \
  --agent "$AGENT" --model "$MODEL" --effort "$EFFORT" --work-root "$HOST_WORK_ROOT" --out "$NEW_OUTPUT_DIR"
```

Set `SCARLET_ENGINE_URL` and `SCARLET_ACCESS_TOKEN` for that engine. The work root contains the host's `tasks-v2` directory. Use a new output directory outside the checkout. The command checks read-only support before starting a separate task. It does not place anything. The trial asks for supplied media only and rejects recorded web lookups. This audit does not sandbox the model's network.

The evidence file records spoken intervals, captured frames with their independent source times, and unresolved cues. Check each image against the credited author or the meaning of the reaction. Count a search offer separately from a recovered source. Include passages that need no posts. Check the intended cue against the final spoken take and inspect readable framing in a separate preview. A file hash and a matching tool call establish provenance for review but cannot establish the meaning of a picture.

### Discover public originals separately

Keep public search outside the editing model. Use only authorized public search terms with the search provider. Never pass recordings, private links, transcript quotes or project metadata into the search. Supply two trusted JSON files outside the project and agent workspace.

- The grant is an array of `{ "key": "launch", "query": "Public product", "hosts": ["news.example.org"] }`.
- The provider export is an array of `{ "query": "Public product", "urls": ["https://news.example.org/story"] }` in result order.

The command matches the exact query and takes the first canonical result per approved publisher. It makes live page and embed requests, with no project access required. To repeat an explicit set of pages instead, replace `hosts` with `pages` containing the approved page URLs and omit `--results`. A result page may load other public resources. Run this in a clean environment with no project credentials. The separate provider step is responsible for search.

```sh
node_modules/.bin/tsx evals/src/discoverPosts.ts --yes --catalog "$GRANT" --results "$RESULTS" --keys "$KEYS" --out "$CAPTURES"
node_modules/.bin/tsx evals/src/publicPostReel.ts --discovery "$CAPTURES" --out "$REEL"
```

Add the unedited `public-posts.mp4` to the isolated project as source media. Pass `--reel-index "$REEL/index.json"` to the collection command above. Keep the original reel and `origins.json` next to the index. The reel includes every candidate in content-hash order. Only original links discovered on those pages lead to embeds. Missing or unavailable captures remain gaps. Check the selected images visually against the original pages and the spoken claims.

### Preview exchanges

A reply carries `parentFile` naming its separately captured original from the same cue or an earlier cue on that recording. Omit replies missing a verified parent. Pass the checked cues, capture sizes and available picture area to `planSourceLayout` in `sourceLayout.ts`. A parent and response occupy one shot. The parent stays fixed when the reply appears. Compare the rendered beginning, middle and end of each exchange and check unrelated frames. Score attribution, readability, timing and unnecessary inserts separately.

### Replay verified sources on a frozen edit

This offline evaluation command accepts one source pass or a merged evidence directory. It reads unwrapped Scarlet project and timeline snapshots from the same edit head. Use the original media directory, a new output directory outside the checkout, a built renderer and server, and FFmpeg on the system path. The output directory’s parent must already exist.

```sh
node_modules/.bin/tsx evals/src/placeSources.ts \
  --project "$BASE/project.json" --timeline "$BASE/timeline.json" --media-root "$MEDIA" \
  --evidence "$EVIDENCE" --out "$NEW_PREVIEW" --reading-matte match
```

For public captures, also pass `--reel-index "$REEL/index.json"` from the collection run. A capture must match its recorded crop and time, PNG digest and any public receipt. A matching image does not prove that the author or claim is correct. Review those separately.

- The adapter matches source recordings by hash and duration. Supply source exclusions with `--excluded RANGES.json` as an array of `{ "mediaId": "recording", "start": 1, "end": 2 }` on the evidence clock. Excluded pictures and speech cannot anchor a shot. Captures from excluded footage fail validation.
- Only retained speech with a corresponding picture can receive a placement. A detached picture must either agree with the speech clock or follow a consistent correction on its own linked dialogue track. Inferring a correction requires at least three distinct sound clips and agreement across at least 80 percent of the measurements within about one frame. A split picture cannot cast extra votes. Check the recorded offset and dropped slots in `placements.json`.
- The preview uses muted picture layers and leaves the original tracks and duration intact. The presenter follows the retained camera frames. If the installed offline detector is unavailable or finds no face, the preview centers the source and records that fallback. A reply always carries its parent. The matte defaults to dark. For reading crops only, `--reading-matte match` uses the median color of each crop’s perimeter. A quoted hex color such as `'#ffffff'` sets a fixed matte.
- Add `--join-reading-flashes` to hold adjacent reading captures through visible gaps shorter than 200 ms. Both must be on the same speaker’s verified picture and speech. At a normal cut each image stays on its own side. Exclusions, explicit gaps, intervening slots and breaks in picture or speech prevent a hold. The report lists each hold in `readingBridges`, including the exact range, split and paired clips. The default leaves all gaps in place.
- The new folder contains `project.json`, `timeline.json`, `placements.json`, input digests and the placed PNGs under `media/`. Originals remain linked by absolute path, so keep them in place. Keep the entire output private and outside the repo.

This measures placement independently of sourcing quality. It does not run a model, discover new sources, save a Scarlet project, alter a skill or enable this workflow in the production editor. A replay cannot establish what a fresh model pass would choose.

### Check prompts, replies and figures independently

Use the same read-only collection command with a dedicated screen-reading guide and `--readings "$SCOPE"`. Omit the public reel. The scope identifies a transcribed speaker, a separate screen recording and ordered, non-overlapping intervals on the speaker’s source clock. For example, a local file might contain

```json
{"speaker":"camera-id","screen":"screen-id","ranges":[{"start":15,"end":85},{"start":100,"end":130}]}
```

Only the proposed appearances are bounded by those intervals. A clear source image can precede or follow the narration. Each appearance needs an inspected crop from the paired screen or an explicit gap. Check an entire passage, including the setup, subsequent actions and commentary. Keep the editor’s answers out of the input. For complete recordings, choose scope boundaries from the raw speech before grading.

Merge the checked folders before replaying them. The order of folders does not break ties. A conflict fails by default. When attribution should stay visible, `--prefer-posts` trims only the overlapping portions of screen readings and records each trim. Two independent readings or unrelated posts still cannot occupy the same interval.

```sh
node_modules/.bin/tsx evals/src/mergeEvidence.ts \
  --pass "$POSTS" --pass "$READINGS" --pass "$MORE_READINGS" --out "$EVIDENCE"
```

Lock the underlying edit first. At each fixed spoken moment, compare the unmodified version and the rendered replay with the same reference. Report the subject choice and the appearance conditional on the choice separately. Count any missed question, wrong chart, extra interruption, or visible unrelated workspace. Check that frames outside the intervention remain unchanged. Record missing originals and rejected placements separately from model choices. These commands produce private evaluation snapshots. They do not change an open project.

### Check reading size and moving screen crops

Use `sourcePass.ts --readings "$SCOPE"` with the same collection arguments as above. The scope is a JSON object with `speaker` and `screen` media IDs and non-overlapping `ranges` of `start` and `end` in source seconds. For readings use the speaker clock. A single verified reading can request `fullFrame: true` to use the whole canvas. Keep posts and replies on their own pass. Assess the composed image at viewing size, including the first and last lines, column headings, nearby replies, and switches to the result.

For moving screen content, set `viewports: true` in the scope and use screen source seconds. Collect before looking at the reference. Replay those passes first, then place the stills over the returned snapshot.

```sh
node_modules/.bin/tsx evals/src/placeViewports.ts \
  --project "$PROJECT_JSON" --timeline "$TIMELINE_JSON" --media-root "$MEDIA_ROOT" \
  --pass "$MOTION_PASS" --out "$NEW_MOTION_PREVIEW"
```

Repeat `--pass` for distinct ranges. Each pass supplies a saved frame from inside each chosen interval, its rectangle and a layout. The replay fits the rectangle on the canvas or in the left panel, or places a portrait clip over its own blurred motion in the panel. Check `viewport-check.json` for skipped regions. Keep the original recordings immutable and verify their file hashes separately. One matching sample cannot establish privacy across a moving sequence. Check boundaries, camera overlaps and the exported frames before sharing. Keep recordings, results and credentials outside the checkout.
