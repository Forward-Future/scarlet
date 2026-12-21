---
name: tutorial
description: "End-to-end edit for screen-recording tutorials, coding walkthroughs, and how-to lessons: cleans narration while keeping visual steps clear, speeds through waits, frames the active screen area, adds lightweight step callouts, and balances voice audio."
category: Getting started
on-request: add-captions, fit-length, hook
---

# Tutorial and software walkthrough edit

A bare `/tutorial` edits an entire screen-recording tutorial, coding walkthrough, or how-to lesson end to end in the active style, chaining each pass in this order:
1. Sync check and lesson-paced dialogue pass (/dialogue-pass — keep screen, mic, and optional camera locked together; trim mistakes and dead air while preserving the beats viewers need to follow each step).
2. Speed through waits (/speed-through-waits — play installs, builds, downloads, renders, and loading screens fast instead of cutting away from progress).
3. Clear narration sound (/clean-up-audio, then /even-levels, plus /music-under-speech if a quiet backing track is present).
4. Screen framing and camera layout (/frame-screen — zoom smoothly onto the active pane, code block, terminal, or menu being used, keeping any camera inset steady and clear of the action).
5. Lightweight teaching callouts (/motion-graphics for step titles, shortcut pills, and focused visual highlights; /b-roll only when an external doc, diagram, or example clarifies a step).
6. Standalone camera punch-ins (/punch-in only on full-screen camera stretches such as the intro, mid-lesson recaps, and wrap).
7. Clean section polish (/transitions keeping steps as straight cuts with optional understated chapter dividers between major sections, plus /color-match when a saved style look or multiple cameras are used).

Each section below builds on those guides and states what changes for tutorials; where they differ, this skill wins. If the editor names a single pass, source, selection, or cut (for example, “just speed up the waits” or “only frame the screen”), work only on that. Keep an existing edit’s composition and sync.

## Sync and lesson pacing

In a tutorial, the viewer is trying to follow along — clarity always beats raw speed.

- **Lock every track.** Keep separate screen recording, camera, and microphone tracks synchronized across every cut so narration, cursor clicks, typing, and on-camera speech stay lined up (`lip_sync` on camera stretches, `screen_motion` / `timeline_frame` on screen steps).
- **Cut mistakes, not comprehension.** Follow /dialogue-pass to remove false starts, repeated explanations, accidental misclicks/typos the speaker immediately fixes and re-records, and dead pauses where nothing changes on screen. Keep mistakes only when the speaker intentionally teaches how to debug or recover from them.
- **Let results land on screen.** Do not cut tightly right across a button click, terminal output, UI change, or code reveal. Hold a brief visual beat (~0.5–1.5 s) where the viewer needs to read what just happened before moving to the next step.

## Waits and progress

Run /speed-through-waits before framing the screen. Whenever the speaker stops talking while an install, build, compile, render, page load, or generation progresses visibly on screen, speed that stretch up so it resolves in ~2–5 seconds on screen while keeping speech before and after at 1× speed. Cut outright only when nothing visible happens during a wait.

## Narration sound

Tutorials are often recorded at a desk with fans, keyboard clatter, or quiet laptop/USB mics. Run /clean-up-audio then /even-levels so the voice is crisp, present, and comfortable at normal headphone volume without harsh sibilance or watery over-processing. If a background track is present, keep it subtle and unobtrusive with /music-under-speech so it never competes with technical speech.

## Screen framing and camera choreography

The screen is the hero while teaching; the speaker’s camera anchors the opening, transitions, and conclusion. Follow /frame-screen with these priorities:

- **Follow the work, not the cursor jitter.** Frame the whole active pane, terminal, code block, sidebar, or dialog the speaker is using (`screen_text`, `screen_reading`, `screen_motion`), keeping titles, labels, and relevant buttons visible. Pull back cleanly to full screen whenever showing overall workspace layout or switching between distant panels.
- **Keep code and UI legible.** Zoom close enough that code, menus, and text read comfortably at normal 1080p playback without cropping off the lines or buttons the speaker clicks next.
- **Consistent camera inset.** When a camera recording is present during screen walkthroughs, tuck it neatly in one consistent corner (typically bottom-right unless active UI sits there, in which case move cleanly to an open corner across that section) and keep its size steady so it never covers code, buttons, or terminal output.
- **Full-screen camera bookends.** Start on full-screen camera for the intro hook/overview, return to camera for brief conceptual recaps or section pivots when nothing needs to be shown on screen, and close on camera for the wrap.

## Step callouts and teaching graphics

Keep graphics purposeful and minimal so they guide the eye without cluttering the interface:

- Use /motion-graphics in the active style (or clean, high-contrast neutral styling if none is set) for brief **step titles** or **section cards** when moving to a major new step, compact **keyboard-shortcut pills** when the speaker calls out a hotkey, or a subtle highlight box/dimming spotlight when pointing at a small UI control.
- Never let a graphic cover the text, code, or menu the viewer needs to read.
- Use /b-roll sparingly — only when the speaker explains a conceptual architecture, before/after comparison, or external reference that isn’t already visible on screen.

## Camera punch-ins, transitions, and color

- Apply /punch-in **only** on standalone full-screen camera stretches (intro, conceptual breaks, outro) — never on camera insets over the screen.
- Follow /transitions: use crisp straight cuts inside every step; use a brief clean chapter card or understated transition only between distinct major sections if the tutorial has clear chapters.
- Run /color-match only when the active style defines a camera look or multiple camera angles are present; leave clean screen recordings completely ungraded so UI colors stay true.

## When requested

- **Captions.** Run /add-captions in the active style, keeping captions clear of bottom terminals, status bars, and active UI controls.
- **Target length.** Run /fit-length if the editor asks to hit a specific runtime.
- **Cold-open hook.** Run /hook only when asked to preview the finished result up front before teaching how to build it.

## Before you hand it back

Watch and listen through the finished composition end to end:

- Narration, cursor actions, UI updates, and any camera speech stay completely in sync.
- Every zoomed screen framing keeps the exact code, menu, or result readable and never cuts off the active control or covers it with a camera inset or callout.
- Sped-up waits resolve smoothly back to 1× speed before the payoff appears or speech resumes.
- Audio is crisp, steady, and free of distracting hiss or clipped technical terms.
- No off-track mistake, abandoned retry, or dead loading screen remains unless it serves the lesson.
