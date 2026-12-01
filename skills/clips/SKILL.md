---
name: clips
description: Take a finished video, find its most clippable 15 to 90 second moments (entertaining, shocking, compelling, viral potential), and turn each one into its own mix with burned-in captions while leaving the finished video untouched.
category: Story and pacing
---

# Make viral clips

Turn a finished video into a set of standalone social clips — each one a separate mix in the project with captions burned into the picture, while the finished video stays untouched.

## Keep the finished video untouched

Never trim, reframe, or alter the open finished video. Read the finished edit first (`project_get`, `timeline_transcript`, and `timeline_get` as needed), inspect `otherVersions` from `project_get` (and check their timelines when in doubt) so no clip duplicates an existing mix's name or overlaps its source range, and spin off each clip into its own mix with `version_create`. If the editor asks for a moment that overlaps an existing clip mix, flag which mix it overlaps before proceeding.

## How many clips and what shape

- Create **3 to 5** clip mixes by default, or the exact number the editor asks for. Quality beats quota: if a video only has two genuinely strong moments, create two rather than padding with weak ones.
- Default to **16:9 horizontal** (`aspect: "16:9"`) unless the editor explicitly asks for another shape (such as `9:16` vertical, `1:1` square, or `4:5` portrait).
- Name each mix clearly and uniquely for the Mixes menu, such as `Clip 1 - Why agents loop` or `Clip 2 - The 10x benchmark`.

## Choosing the most clippable moments

Read the entire finished transcript from start to finish before choosing. Pick non-overlapping moments, each **15 to 90 seconds** long (often 25 to 60 seconds — never pad a punchy 20-second beat, and never let a clip run past 90 seconds). Rank moments by viral potential:

- **Entertaining.** High energy in the voice, genuine laughs, vivid stories, sharp analogies, playful banter, or animated reactions.
- **Shocking or contrarian.** Counterintuitive claims, surprising numbers or results, myths challenged, unexpected mistakes, or dramatic turns.
- **Compelling and quotable.** Clear insights, strong opinions, heated back-and-forth, or lines viewers want to replay, quote, or send to a friend.
- **Hooked cleanly on a substantive phrase.** Start straight on the boldest claim, question, reaction, or reveal — leave out greetings, interviewer lead-ins, stray reactions, mouth noises, opening fillers ("so", "anyway", "um"), and context-dependent "yeah", "yes", or "no", while keeping meaningful opening words that belong to a standalone thought (such as "No one really knows…"). If the strongest hook line arrives partway through the moment, note that it can open the clip before rolling into the brief setup without changing what the speaker meant.
- **Standalone with natural cadence and a clean payoff.** A stranger scrolling past follows it with zero prior context (no dangling "as I said earlier" or unnamed "this one") and it lands on the punchline, answer, or reveal — never trailing into the next topic. Prefer intact, contiguous excerpts that preserve the speaker's natural rhythm rather than chopping out every pause.

## Building each clip in its own mix

For every chosen moment, call `version_create` with `name`, `aspect`, `skills: ["add-captions"]` (never pass `clips`), a short plain-English `message` for that mix's chat heading, and a complete, self-contained `instruction` (the mix's run does not see this chat) covering all five steps:

1. **Exact moment bounds checked against audio.** Give the exact start and end timestamps on the finished timeline AND the exact opening and closing words. Transcript timestamps are approximate and automatic transcripts can normalize clipped syllables or miss mouth noises and interviewer bleed, so inspect the audio around both boundaries with `waveform_get` or `sound_picture` before trimming so cuts land cleanly in quiet air without clipping the first consonant or cutting off the final syllable's decay.
2. **Isolate while keeping finished polish.** Trim the finished timeline down to the moment with `timeline_propose` (`rippleDelete` across all tracks — remove everything after `end` first, then everything before `start` so timestamps stay exact). Keeping the finished timeline preserves its existing multi-cam cuts, B-roll, graphics, color looks, and audio mix. Preserve natural cadence: keep the excerpt contiguous unless slow dead weight genuinely drags momentum, and on multi-camera interviews cut across a physical camera switch rather than jump-cutting on the same shot (a crop or punch-in is not a camera switch). Keep every word whole and the final length strictly between **15 and 90 seconds**. Add tiny 3 to 5 ms (`0.003`–`0.005` s) `audioFadeIn` / `audioFadeOut` fades on the opening and closing audio edges via `updateClip` to prevent boundary clicks without masking missing audio. Only use `timeline_first_cut` if reordering a mid-moment hook line to the very front.
3. **Framing.** Keep the finished video's horizontal 16:9 framing clean and intact (preserving any screen recordings, multi-cam framing, B-roll, and motion graphics). Only reframe for another shape when the editor asks for one (for example `9:16` vertical, `1:1`, or `4:5`): in that case, locate speakers with `faces` and reframe with `timeline_framing` so faces fill the frame cleanly (eyes roughly a third down), or keep a clean centered letterbox for wide screen visuals that break if cropped tight.
4. **Burn in captions.** Visible native caption tracks render burned directly into playback and exported video. Remove any caption track carried over from the finished edit first so captions never double up, fix any misheard names or numbers with `transcript_fix`, and generate captions across the full clip with `captions_generate`. Follow the active style guide when one applies; otherwise use bold, high-contrast clip captions — short punchy lines (1 to 4 words at a time, or crisp 1-line phrases), per-word spoken highlighting (`highlightStyle: "pop"` or `"color"`), strong contrast (outline/shadow or dark pill backing), placed cleanly in the lower third and clear of faces, lower thirds, and on-screen visuals (or clear of bottom/right social UI overlays if the editor asked for vertical).
5. **Verify the finished clip by ear and eye.** Run `timeline_join_audit` on any internal cuts, then verify what `timeline_join_audit` and transcripts cannot catch:
   - **Hear the opening and ending of the edit itself** (`source_audio` or `listen` without a `mediaId`, or `watch_video` / `watch`) to confirm the first word starts cleanly with no clipped consonant, mouth noise, or interviewer bleed, and the last word finishes cleanly with natural decay. If either edge sounds clipped or noisy, nudge the boundary and listen again.
   - **Inspect sharp frames independently of audio** with `timeline_frame` on frame 0 (the opening frame), a caption cue, and the final frame — plus `frame_contact_sheet` across the clip — to confirm frame 0 opens cleanly on the speaker rather than an awkward reaction, interviewer cutaway, or dead transition (never clipping into the first word just to reach a later camera change), and that framing, caption spelling/wrapping, and contrast are clean with no black frames or overlapping graphics.
   - **Report only checks actually run** in the mix's closing summary.

Steps 1 through 5 are carried out by each new mix's own run via its `instruction`. Once you have called `version_create` for the chosen clip(s), stop and send your closing reply right away — do not poll `project_get`, wait for, or inspect the new mix(es) from this run.

## Closing reply

Write the reply as plain sentences. Confirm the finished video was left untouched, then give each clip mix created a sentence of its own: its mix name, where it runs in the finished video and about how long it is, the prompt or interviewer question that set it up (in chat only, never overlaid on the video), and why it's clippable. Say clearly that each mix is still being built in the background and can be opened from the Mixes menu (never say a newly created clip is "ready", "done", or "finished" — `version_create` runs asynchronously and the clip is still being edited when you reply).

If the editor also asks for social post copy, write clean, restrained copy rather than hype: one specific declarative hook line, a blank line, then 1 to 2 verbatim sentences from the speaker (`From [Speaker]: "..."`, using ellipses for non-contiguous quotes). Never attribute the interviewer's premise as the speaker's claim, and skip hashtags, emojis, and generic clickbait.

`project_get`, `timeline_transcript`, `timeline_get`, `transcript_search`, `version_create`, `timeline_propose`, `timeline_first_cut`, `waveform_get`, `sound_picture`, `faces`, `timeline_framing`, `transcript_fix`, `captions_generate`, `timeline_join_audit`, `frame_contact_sheet`, `timeline_frame`, `source_audio` (or `listen`) and `watch_video` (or `watch`) cover what this needs.
