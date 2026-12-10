---
name: talking-head
description: "End-to-end edit for talking-head videos: tight dialogue cuts, clean balanced voice audio, purposeful camera punch-ins, framed screen demos when present, supporting B-roll and motion graphics, and cohesive color."
category: Getting started
suggested: 1
---

# Talking-head video edit

A bare `/talking-head` edits a solo camera-to-viewer video, explainer, or commentary piece end to end in the active style, chaining each pass in this order:
1. Tight dialogue pass (/dialogue-pass — remove false starts, redundant takes, distracting filler, and dead air while preserving the speaker’s voice and cadence).
2. Sponsor segue placement (/sponsor-segue — only if a sponsor segue was recorded out of order, move it seamlessly into the first half leading into the sponsor read).
3. Crisp voice sound (/clean-up-audio, then /even-levels so speech sits clear and steady, plus /music-under-speech if background music is present).
4. Framed screen demos (/frame-screen — when a screen recording or B-roll demo is part of the project, zoom cleanly onto what the speaker is showing).
5. Camera punch-ins (/punch-in — cut between wide and tighter framings across jump cuts and on key lines so the frame stays dynamic and well composed).
6. Visual support (/b-roll and /motion-graphics — weave supplied footage, clean split-screens, overlays, or animated explainers where visuals clarify what is being said).
7. Visual finish (/transitions kept straight except at genuine chapter or sponsor breaks, and /color-match for multi-camera shoots or the active style’s saved camera look).

Each section below builds on those guides and states what changes for talking-head videos; where they differ, this skill wins. If the editor names a single pass, source, selection, or cut, work only on that. Keep an existing edit’s composition and sync.

## Pace and dialogue

Keep the delivery energetic, clear, and easy to follow without sounding mechanically clipped. Adjust /dialogue-pass accordingly:

- **Start strong.** Cut pre-roll silence, throat-clearing, and false starts so the opening line lands right away.
- **Tighten dead air, protect meaning.** Trim long pauses and repeated tries cleanly while leaving brief natural breaths between distinct thoughts and before punchlines or transitions.
- **Honor spoken notes to the editor.** When the speaker says things like “cut that”, “let me say that again”, or gives a quick on-camera instruction, remove the mistake and the production remark cleanly.
- **Keep sync locked.** Check mouth movement against speech (`lip_sync`) so voice stays tightly aligned with the speaker’s face throughout.

## Voice and music

- Run /clean-up-audio lightly so room echo, fan hum, hiss, and low rumble stop distracting without making the voice sound processed.
- Run /even-levels so every sentence sits at one steady, confident loudness matching the platform target.
- If the project includes a music bed, run /music-under-speech so speech stays effortlessly intelligible while music breathes naturally across intros, transitions, and pauses.

## Camera punch-ins and framing

Follow /punch-in to turn a single-camera shoot into a lively, intentional edit:

- Use punch-ins across jump cuts where a pause or retake came out, and on lines that deserve extra emphasis.
- Keep the speaker’s eyes well placed in the upper third of the frame in both wide and tight shots; never slice off the top of the head or leave awkward headroom.
- Hold each framing long enough to feel deliberate rather than restless, and settle back to wide before cutting away to a graphic or screen share.

## Screen demos, B-roll, and graphics

Keep the speaker on camera as the anchor of the video, bringing visuals in whenever they make a point clearer or keep long stretches engaging:

- When a screen recording is present, follow /frame-screen to zoom smoothly onto the active window, passage, or interaction while keeping small text readable.
- Follow /b-roll and /motion-graphics in the active style (or crisp, high-contrast minimal cards if no style is set): follow /b-roll's visual selection order — real video clips (`web_video` search + clip or project footage), real photos, portraits, and logos (`web_image`), and high-resolution screenshots of articles, headlines, or tweets (`web_capture`) first, then evolving diagrams where a visual mechanism clarifies the point, then clean camera — reserving single-stat or text-only callout cards as a brief (~2.5–4.5 s) last resort timed to the exact spoken phrase, skipping filler summary or icon-and-label cards on conversational transitions, roadmaps, rhetorical questions, and passing examples (and never pulling in unmentioned later facts just to fill a template). Keep source and license details and follow the editor’s preference for web source review.
- Keep visuals readable at phone size on clear backgrounds, synchronized to the exact words that introduce them.

## Transitions and color

- Follow /transitions: keep normal dialogue cuts and punch-ins as straight cuts; save transitions for genuine chapter breaks or sponsor handoffs.
- Follow /color-match to match multiple camera angles or apply the active style’s saved camera look; leave well-exposed single-camera footage natural when no look is set.

## When requested

- **Captions.** Run /add-captions in the active style.
- **Cold-open hook.** When asked for a hook, run /hook to propose the strongest later moment for the editor’s approval before placing anything at the start.
- **Social clips.** Once the video is locked and the editor asks for clips, run /clips to spin off standalone vertical mixes without touching the main edit.

## Before you hand it back

Watch and listen across the finished composition from start to end:

- Voice matches mouth movement, with no doubled words, clipped syllables, or leftover retakes at joins.
- Audio stays clean, steady, and intelligible over any music bed.
- Punch-ins frame the speaker cleanly with smooth rhythm and no abrupt single-frame flashes before or after cutaways.
- Every graphic, overlay, or screen zoom reads clearly and enters and exits in time with speech.
- Any judgment calls or missing assets are surfaced clearly for the editor to decide.
