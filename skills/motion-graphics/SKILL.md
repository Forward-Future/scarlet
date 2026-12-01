---
name: motion-graphics
description: Make motion graphics — full-screen explainers and titles, or overlays on A-cam — that read well on this footage, cohesive with the project's style.
category: Picture and graphics
---

# Motion graphics

A graphic is there to clarify or illustrate what's being said, then get out of the way. Make each one simple, legible on the footage it sits on, cohesive with the project's look, and on screen only as long as it earns.

## The look

- When a style guide is provided (the editor's default style, an `@style` mentioned in chat or a skill, or the project's guide):
  - For **title cards, chapter titles, lower thirds, callout boxes, and end cards**, follow it closely: its fonts, colors, sizes, placement, motion, and attached brand assets. Where it is silent, keep to the spirit of what it says.
  - For **custom or illustrative motion graphics** (diagrams, visual explainers, animated concepts), treat it loosely as inspiration rather than a strict spec: echo its overall mood, typography feel, or accent touches so the graphic feels at home in the video, while letting the concept drive the composition, colors, illustration, and motion instead of forcing rigid templates, fixed margins, or color ratios.
- With no guide, take the look from what the editor has already approved in this project, so every graphic in a video reads as one family. A first graphic with nothing to go on stays plain: one clean sans-serif, white or near-black, one accent at most.

## Full-screen vs. overlay on A-cam

- Choose deliberately between a **transparent overlay on the A-camera** and a **full-screen graphic** — don't default to opaque full-screen slides for everything, and don't cram a complex visual into a tiny corner.
- **Use an overlay on A-cam (`background: transparent`)** when seeing the speaker carries the moment or the graphic is a focused companion to what they are saying: lower thirds, names and roles, a key stat or big number, short callouts, simple 2–3 point lists, compact comparisons, or quick visual accents. Place it in open space clear of the speaker's face, eyes, mouth, and silhouette; on a centered talking-head shot that needs room beside the speaker, smoothly slide/reframe the A-camera to make space rather than covering them or turning the graphic opaque.
- **Go full-screen (opaque canvas)** for chapter titles, full-frame title cards, end cards, and visual explainers, diagrams, or focused UI/code demos that genuinely need the full 16:9 frame to stay clean, large, and uncluttered. Avoid cutting away from the speaker on the line where their expression carries the point. If two full-screen graphics sit close together, never fade out of the first, flash A-roll for a brief moment, and fade straight into the second: either build them as one continuous evolving graphic, cut or crossfade directly from one to the next (with a direct transition and no fade-out/fade-in revealing A-roll), or stay on camera long enough to feel intentional.

## Legibility on the actual picture

- For overlays, check the graphic over the frames it will sit on, at the moment it is fully in. Text should hold its contrast against the brightest and busiest part of the picture behind it; add a backing panel or a soft shade when the footage won't give it that.
- Keep overlays clear of faces, eyes and mouths, of text already burned into the picture, and of anything the viewer is meant to be looking at. A lower third sits low and to one side, inside the frame's safe margins, never over the speaker's chin.
- **Keep it radically simple — minimal text, minimal elements.** Viewers are listening, not reading a slide or inspecting a dashboard. Put **one** clear focal visual on screen with generous empty space and as few words as possible — ideally **zero to ~6 words at a time** (a single short label, headline, or key number; skip text when the picture already speaks for itself). Never add explanatory sentences, subtitles, or captions repeating what the speaker is already saying out loud, and never wrap a visual in fake app or SaaS-dashboard chrome (no top header/eyebrow bars, step tabs like `01 / 02`, status pills or badges, stacked KPI/metric boxes, checklists, sidebars, legends, or decorative footer cards). For UI mockups, code, charts or diagrams, show an enlarged, simplified close-up of just the single piece being discussed, or transition cleanly one simple beat at a time instead of crowding multiple panels onto one frame.
- **Size for how video is actually watched (laptop windows and phones, never full-screen 4K stills).** Make titles, headlines and hero figures large and unmistakable (roughly 6–12% of the video's height, ~65–130 px at 1080p), primary labels and callouts comfortably readable (at least ~3.5–5% of frame height, ~38–54 px at 1080p), and never let any text the viewer is meant to read drop below ~2.5–3% of frame height (~27–32 px at 1080p). Keep icons, strokes and visual details bold and high-contrast so they hold up at smaller playback sizes.

## Timing and motion

- Bring a graphic in on a beat: as a person is introduced, as a point is made, on a cut. Not mid-word, and not in the same instant as another change on screen.
- **Size the hold to what the graphic is doing — never default every explainer to 3 seconds:**
  - For **lower thirds, names, titles and single-stat callouts**, hold long enough to read comfortably twice (roughly 3–5 seconds, longer for more words), then take it off cleanly before a cut unless it is meant to carry across.
  - For **explanatory motion graphics, diagrams, UI demos and multi-part analogies**, stay on screen across the **whole spoken explanation** (often 8–30+ seconds) so each step plays out alongside the words instead of flashing briefly and cutting away while the speaker is still explaining the same idea or moving into its second half.
- **Constant movement — never static screens:**
  - Every motion graphic must stay moving in some way from its first frame to its last — never animate in for half a second and freeze into a static screen.
  - For **titles, lower thirds, quote cards, and simple callouts**, keep entrances and exits quick and smooth without distracting bounce or spin, and keep subtle continuous motion alive throughout the hold (a slow smooth zoom/push-in, gentle camera drift, or subtle ongoing accent/focal motion) so the frame never sits dead still.
  - For **custom explanatory motion graphics, comparisons and UI demos**, choreograph the animation to the transcript's exact word timestamps so the visual builds progressively as each phrase is spoken: animate the focal subject itself (scanning and checking, typing and masking, trying combinations and backtracking, characters scrambling/unscrambling, feedback loops iterating, subtle camera zooms/pans into the active focus, and clean state transitions from part one to part two) without adding extra widgets, counters, or text cards. Keep continuous motion running even during holds so no stretch ever sits completely static.
- **Clean, non-overlapping beat transitions:** when a multi-beat graphic replaces text, labels, or states in the same slot, never crossfade two stacked text blocks directly on top of each other (where the outgoing headline or badge ghosts dimly behind the incoming one). Fade or slide the outgoing text completely out before bringing the incoming text in (or switch cleanly on a single cut beat), keep the main visual/diagram state transition synchronized with its copy transition so one side never snaps ahead of the other, and avoid fleeting ~1–2 second throwaway headlines between beats.

## Restraint

One graphic at a time, and only where it helps the viewer: who is speaking, where we are, a figure worth seeing, or an idea or analogy worth visualizing. When in doubt, leave it out and say so to the editor.

Once a graphic is in the edit, look at it across multiple beats (`timeline_frame` near the opening, right on beat transitions, and closing hold) and watch the full stretch play with the words: verify at normal viewing size (including a small player window or phone) that every frame reads in under a second with minimal text, minimal elements, and generous breathing room — if there are extra cards, badges, tabs, sentences, or competing details, strip them out and scale the main visual up before keeping it — that beat transitions switch cleanly with zero overlapping/ghosted text or sudden flashes, that something stays smoothly in motion throughout with zero static screens or frozen holds, progresses in sync with the speech without cutting off mid-explanation, and works cleanly with the cuts, captions and other pictures round it.

`graphic_render`, `graphic_get`, `timeline_propose` and `timeline_frame` cover what this needs.
