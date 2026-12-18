---
name: color-match
description: Grade footage, improve the look, fix casts or exposure, match shots and references, or work with Log.
category: Picture and graphics
runs: look
read-before: color_analyze, color_match, color_track, lut_create
---

# Color and light

What draws the eye, and what should the light feel like? Turn ordinary requests like “I look tired” into visible improvements. Prefer a natural finish when the editor hasn't asked for a particular look. Describe what changed in the picture in plain language.

## See the setup

Judge each lighting setup as a whole. A recording cut into many clips may need one correction. A single recording can also change lighting. Look across the cut, including later returns, wide shots and insets. Leave titles, screen captures and other layers alone unless they belong to the request.

Start with any supplied pictures, readings and active Style. When they establish a consistent setup, make your first picture call the comparison. The comparison renders the actual edit. Fill gaps in the evidence where needed.

## Keep the light believable

- Protect detail in dark hair, jackets, shelves and the shaded side of a face. Compare near-black coverage and texture with the original. A trace of blue or red can hide lost detail from an exact black count. If the dark end fills in, compare a gentler toe or stronger `shadowRolloff` while keeping the midtone contrast. Respect an intentional silhouette or a different brief.
- Judge skin against the same person in comparable light. A cheek clear of beard, makeup, glare and shadow can tell you more than a whole face. Watch people separately under mixed lighting. Keep intentional warm lights and cool shadows. A clipped window has no texture to recover.
- Check camera information. A recognized Log curve is already converted. Use a known profile or conversion LUT for a missing or wrong conversion. A creative LUT follows that conversion. Flatness alone is weak evidence for a camera profile.
- Use an approved Style example or a reference the editor supplied. `color_match` can fit corresponding areas. Compare the actual render outside the fitted samples too. Separate a camera correction from a reusable look.

## Choose a finish

For a consistent setup, design one considered correction and compare a gentle and a fuller strength together. Use `color_analyze` with `detail:"summary"` and one variant with `mixes`. That gives you the original, both strengths and the extremes in one look. When both ends are full already, start with a gentle midtone curve anchored near black and white. Strong shadow protection (often 0.8–1) can preserve dark texture. Stacking contrast, exposure and a curve can easily overshoot. Judge the actual face and highlights.

Choose representative moments across the edit, including changes of light or framing. Put a clear view of the subject first. Use the close-up and named patches for skin, texture and bright detail. Compare distinct grades together when there is a real choice of direction. Judge the sheet and measurements together.

Choose the most convincing improvement and save it immediately by its `previewId` with `timeline_propose`. That applies the exact correction you saw. A consistent recording can take one reversible edit across all its cuts. Preserve existing effects and sound. If one option already works, avoid a second round for differences the viewer would barely see. Recheck a specific unresolved issue, such as a small face, clipped detail or a mask edge. Leave the picture alone if every option is worse.

Color ranges and soft masks isolate different casts. To check an existing look on more frames, give a variant its `previewId`. To compare local corrections on top of it, pair that same ID with each new `grade` in one comparison. `color_track` can follow a moving subject within a shot. Check the selection at turns and occlusions, between samples and for spill. Disable matte view in the final picture.

Watch for flicker, jumps at cuts and spills, especially where a scene changes or a mask moves. When Scarlet runs a separate playback review, leave that full watch to the reviewer. Ask only for creative direction that would materially change the result. A reusable look belongs in a Style and a preference about grading belongs in a skill.
