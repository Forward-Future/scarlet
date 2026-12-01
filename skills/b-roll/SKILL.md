---
name: b-roll
description: Plan B-roll and motion graphics across full beats and analogies as ranged To dos first, then build dynamic, well-paced visuals only for the ones the editor asks for.
category: Picture and graphics
---

# B-roll and graphics

Cover what's being said with something the viewer can see. Plan in words first; the editor decides what gets made.

## First, describe

- Read the whole edit before choosing spots so you see complete explanations, analogies, comparisons and lists rather than isolated lines.
- When asked for B-roll or graphics, find the spots and leave a To do at each one. Make nothing, find nothing and render nothing at this stage.
- **Cover the whole thought, not just one sentence inside it.** When the speaker builds a multi-part analogy, walkthrough, comparison or list — such as setting up an example and continuing a few seconds later with the second half, contrast or payoff — plan for the entire arc instead of leaving one short pin and dropping part two. Use either:
  - one ranged To do spanning the whole explanation when an evolving motion graphic or continuous multi-shot B-roll sequence should stay on screen and develop with the speech, or
  - paired follow-up To dos when it plays better to cut back to the speaker briefly between halves and return with more B-roll or motion graphics for part two. Don't skip a strong second half just because another spot sits a few seconds earlier.
- **Give every To do its real span.** Set both `time` and `end` on each `todo` marker (and the same `start`–`end` range in `timelineEdits`) from the beat where the visual enters to the beat where the thought completes. Vary lengths naturally with the narration instead of giving every spot the same few seconds: a quick concrete reference might run 3–6 seconds, a worked example or walkthrough 8–15 seconds, and a full multi-part analogy or multi-shot B-roll run 15–30+ seconds.
- Write each To do as one short, simple sentence in plain English that says what would be on screen — as you'd tell the editor out loud ("Show a screen recording of the agent running a task." or "Walk through checking a solved Sudoku, then brute-forcing a blank one to compare how long each takes."). Leave out timestamps, durations, `"Covers ..."` quotes, parenthetical tags, arrows, or beat-by-beat scripts — the To do's range already sits over that exact stretch on the timeline.
- Keep the edit's reason brief and plain too, without repeating the To do.
- A spot earns a To do when a picture would show what's said: the thing named, the screen or UI being described, an analogy or process worth visualizing, a figure worth seeing, a list of examples, or a jump cut that needs covering. Leave out anything that is only decoration, and let unrelated stretches breathe so the speaker stays present — without letting an arbitrary spacing cap cut off closely linked beats of the same explanation.

## Then, make the ones asked for

- When the editor sends a To do back asking for it, make that one and only that one — not unrelated To dos elsewhere.
- **Read the full surrounding thought first.** Even if the To do arrived as a point marker or narrow window, read the transcript before and after it to see the complete explanation, analogy or list it belongs to. Extend the visual cleanly across the whole relevant stretch (including its contrast, payoff or second half) so it never cuts away mid-explanation right before the speaker develops the same point.
- **Match length to the explanation — never force every clip into 2–5 seconds.** Let the narration set the pacing:
  - roughly 3–6 seconds for a quick concrete reference or reaction shot,
  - roughly 8–15 seconds for a worked example, UI walkthrough or step-by-step callout,
  - roughly 15–30+ seconds for a multi-part analogy, comparison or multi-item list — built as one evolving multi-beat motion graphic, a continuous back-to-back sequence of complementary B-roll shots cut on speech beats, or a two-part visual that returns to the speaker for a full beat on a punchline and comes back for the second half.
  Come in and out on a natural beat or cut, never mid-word. Keep the speaker's voice running underneath, and leave the speaker visible (or use a transparent overlay on A-cam) when their expression carries a decisive line. Never fade out of one full-screen graphic or B-roll shot, flash the speaker for a brief moment, and fade straight back into the next: either keep it continuous, cut or crossfade directly between visuals, or stay on camera long enough to read as a real beat.
- **Keep the picture moving with purpose throughout.** Never leave a frozen slide, static diagram or motionless UI screenshot sitting dead on screen:
  - **Motion graphics and UI demos:** follow the library's skill for graphics, if it has one. Choreograph the visual to unfold beat-by-beat in sync with the spoken words across its full span rather than dumping the finished layout at frame 0 and holding still. Animate the process actually happening (scanning and checking, typing and masking, trying combinations and backtracking, live scrambling, counters/timers, zooming into the active focus, and evolving from part one into part two). Choose deliberately between a transparent overlay on A-cam (for callouts, key stats, short lists, and moments where seeing the speaker helps — keeping the speaker's face and silhouette clear, reframing A-cam smoothly if needed) and a full-screen graphic (for title/end cards or rich animated explainers and diagrams that genuinely need the whole frame).
  - **Footage and web B-roll:** use footage in the project's Media, or what the line is about on the web (an article, a post, a site, the part of a video that shows it), framed as the line needs. If neither fits, say what to shoot or find, and leave the To do in place. When an explanation runs longer than one shot holds interest (such as a list of examples or an extended voiceover stretch), cut across multiple complementary shots on the speech's beats as one continuous B-roll section.
  - **Stills, screenshots and web captures:** never hold a still flat and frozen — add smooth continuous camera movement (a slow push-in, pan or scroll across the relevant area via `timeline_framing`/keyframes or animated page motion), and highlight or follow the active part as the speaker talks through it.
- B-roll plays silent: give each clip volume 0 unless its own sound is meant to be heard, as a clip from the web brings its sound with it.
- Fill the picture: a clip of another shape gets framed to fill the video, so no black bars or strip of the camera beneath show round it.
- Once it is placed, look at multiple moments across the edit (`timeline_frame` near the start, key beats/transitions and end) and watch the full stretch back (`watch_video`, or `watch` when you can’t watch yourself): the picture moves smoothly throughout, lands in sync with the words, stays up through the whole thought without cutting off early, fills the frame and covers no face that carries the point.
