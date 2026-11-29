---
name: color-match
description: Match exposure, white balance and contrast across cameras, or apply the active style guide's saved color look consistently across the edit.
category: Picture and graphics
---

# Color matching and camera looks

Good grading disappears: cuts between cameras feel like one room and one lens, skin tones stay natural, and the look serves the footage instead of drawing attention to itself.

## Start from what is on screen

- Inspect clean, representative frames from each camera source before changing anything. Pick moments where the speaker's face and neutral surfaces (white paper, gray walls, desk) are well lit and not mid-motion.
- When an active style guide includes a saved color look or `.cube`/`.3dl` look file, start from that look and adjust per camera only as much as each angle needs to sit seamlessly inside it.
- When matching multiple cameras without a saved look, pick the best-exposed main camera (usually the primary talking-head angle) as the reference and bring the other angles to meet it rather than grading every camera independently.

## Log footage

- A file that names its camera Log curve (the media list says "camera Log (S-Log3, …), converted") is already converted to normal colour everywhere: grade it like any other footage, and don't add a LUT to convert it again.
- Footage that looks flat and grey, with no Log curve in the media list, was shot in Log by a camera that didn't say so. Ask the editor which camera and picture profile it was, unless the request or a skill already says, then put `fromLog` with that curve (and gamut, when it isn't the curve's usual one) first on each of its clips: for example `{ "type": "fromLog", "params": { "curve": "S-Log3", "gamut": "S-Gamut3.Cine" } }`.
- A LUT that converts Log itself goes on a clip on its own; the clip is then left to it. A look LUT from a file goes after `fromLog`. A LUT you write yourself goes into the project with `asset_add`.

## A look the editor describes

- When the editor asks for a look in their own words ("warmer and softer", "teal and orange", "faded film", "moody", "black and white"), make it with `lut_create`: turn their words into its settings, keep the moves small (0.1–0.3 is a gentle look), and leave out what they didn't ask for. Look at a representative frame with its `preview` and make it again until it reads as asked, then put its `effect` on every clip it is for in one `timeline_propose`.
- Its looks are made for normal colour, so Log footage Scarlet recognises is converted before them; for Log footage it doesn't, ask which camera, then give `fromLog` to `lut_create` (or put `fromLog` first on the clips).
- Matching cameras, fixing exposure or white balance on one shot stays with the `color` effects; a look is for the whole edit or a scene.

## Order of adjustments

- **Exposure and contrast first.** Match overall brightness and shadow/highlight rolloff before touching color, since luminance shifts change how saturation and warmth read.
- **White balance next.** Compare neutral surfaces and skin tones side by side across a cut. Use warmth for amber/blue bias and tint for green/magenta cast (common under mixed studio LEDs or daylight windows).
- **Shadows, highlights, and saturation last.** Recover hot windows or foreheads with highlights, open crushed darks gently with shadows, and nudge saturation only enough to match color richness across angles.
- Keep moves small and cumulative. If a camera needs a heavy push, check that skin tones never turn orange, magenta, or muddy green and that darks stay clean.

## Consistency and verification

- Apply the same grade to every clip from the same camera source across the edit so a shot never shifts color mid-scene, unless the lighting itself changed in that room.
- After proposing the grade, inspect frames on either side of a camera cut (or before and after the look) to confirm skin tones, contrast, and brightness match.

`media_frame`, `frame_contact_sheet`, and `timeline_propose` (`updateClip` with `color`, `whiteBalance`, `shadowsHighlights`, `exposure`, `colorBalance`, `fromLog`, or `lut` effects) and `lut_create` cover what this needs.
