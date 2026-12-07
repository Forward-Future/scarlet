---
name: sponsor-segue
description: Find a sponsor segue recorded out of order (often at the end of a recording after the outro) and automatically place it in the most topically relevant, seamless spot within the first ~50% of the video, as close to 50% as possible, leading into the sponsor integration.
category: Story and pacing
---

# Sponsor segue

Speakers often record the sponsor segue at the end of a shoot, after the outro, once they know which sponsor is running — or in a separate pick-up clip. Find that segue, clean it up, remove it from where it was recorded, and automatically place it in the most organic, seamless spot within the first half of the video leading straight into the sponsor integration.

If the project has no sponsor segue, or the segue is already placed organically in the first half leading into the sponsor integration, leave the edit untouched and move on.

## Finding and cleaning the segue

- Inspect both the current edit (especially after the outro at the tail, or at the very start) and the raw source transcripts, since an earlier pass may have left the segue at the end or trimmed it away with wrap-up chatter.
- Look for full-voice sponsor hand-offs — phrases like “the sponsor of today’s video”, “today’s sponsor”, “brought to you by”, “thanks to … for sponsoring”, or a spoken tie-in naming a sponsor product — often recorded right after off-camera or producer brainstorming about which sponsor to pick and how to transition into it.
- Cut any surrounding brainstorming, crew remarks, false starts, and stumbles. Keep the cleanest full-voice delivery, including any recorded hand-off sentence meant to bridge into a pre-recorded sponsor clip (for example, re-recording the sponsor clip’s opening line so the join feels natural). Tighten pauses inside the segue to match the pacing of the rest of the edit.
- Never leave a second copy at the end of the recording: remove the segue from its original position across all synchronized tracks (`rippleDelete`).

## Choosing where it lands

Measure the main video’s runtime **excluding** the segue (and any unplaced end-of-file sponsor clip) so the 50% mark is the true midpoint of the edited video.

- **Within the first ~50%, as close to 50% as possible.** Target the first half of the video, preferring a strong spot approaching the 50% mark over much earlier moments. Avoid dropping the sponsor into the opening hook or intro unless the video is very short or no later beat connects. Only edge a few seconds past 50% if a sentence or beat finishing right at the midpoint needs to wrap cleanly.
- **Organic topical fit.** Read what the segue itself talks about — its hook, problem, or theme — and scan the first half of the video for where the speaker is already discussing that same idea or a closely related topic. A clear organic tie-in earns moving moderately earlier rather than forcing an unrelated cut at 49%; between two equally organic spots, take the one closer to 50%.
- **Seamless boundaries on both sides.** Split only between completed sentences or section beats, never mid-sentence or mid-thought, and avoid cutting through the middle of an active B-roll clip, motion graphic, or screen demo. Check that the segue’s opening words flow naturally from the preceding line (pick a spot where any opening connective like “and” or “because” fits, or trim a stray connective cleanly if needed without clipping speech), and check that the first line returning after the sponsor break stands on its own without dangling pronouns or half-thoughts from before the break.

## Placing the segue and leading into the integration

Place the segue automatically without waiting for permission unless there is genuine ambiguity (such as competing takes for different sponsors or wording). State in the edit’s summary where it landed, roughly how far into the video it sits, and why it connects organically; if a runner-up spot came close, note it briefly so the editor can move it there if they prefer.

- Save the space, the segue and its insertion marker together under one `reviewGroup`. Give the return transition and its own sound a separate key.
- Open space across all synchronized tracks (`rippleInsertGap`) and place the segue’s synced camera and dialogue audio (`addClip`) so picture, voice, and later tracks stay aligned.
- **When the sponsor integration clip is in Media or elsewhere on the timeline:** place it immediately after the segue and remove it from any old spot so it plays once. If the segue re-recorded the integration’s opening line to bridge in, trim those duplicated opening words off the start of the integration clip so nothing repeats. Let the return cut from the sponsor integration back to the main video carry the active style’s sponsor-return transition when one applies.
- **When the sponsor integration clip is not in Media yet:** leave a `todo` marker (`addMarker` with `kind: "todo"`) right after the segue, immediately before the main video resumes, naming the sponsor or product and saying the sponsor integration goes there (and noting if the segue already covers the integration’s opening line so any duplicate start can be trimmed when dropped in).

## Check the joins

Audit the cut into the segue, any internal joins inside it, the hand-off into the sponsor integration when present, and the cut back to the main video with `timeline_join_audit` and `timeline_transcript` (plus `timeline_frame` if the shot or framing could jump awkwardly). Confirm the end of the video finishes cleanly on the real outro with no leftover segue behind it.

`timeline_get`, `timeline_transcript`, `transcript_get`, `transcript_search`, `dialogue_check_join`, `timeline_propose`, `timeline_join_audit` and `timeline_frame` cover what this needs.
