---
name: highlight-reel
description: "End-to-end edit for music-driven highlight reels, event recaps, sizzle reels, and montages: maps the music’s beats and energy curve, selects peak visual shots and optional soundbites, cuts on the beat, balances audio, matches color, and adds clean titles."
category: Getting started
on-request: add-captions, fit-length
---

# Highlight reel and event recap edit

A bare `/highlight-reel` turns raw footage and a music track into a polished, music-driven recap, sizzle reel, or montage end to end in the active style, chaining each pass in this order:
1. Music structure and shot selection (map the music track’s tempo, beats, downbeats, builds, and drops with `music_beats`; inspect the footage with `frame_contact_sheet` and `media_frame` to pick the strongest visual moments and any optional 3–10 second soundbites; follow /fit-length if a target runtime is requested).
2. Beat-synced assembly and soundbite weaving (cut visual shots on musical beats to build a clear energy arc, weaving any spoken soundbites over footage with /split-edits so momentum never stalls).
3. Sound and music polish (/clean-up-audio and /even-levels on any spoken soundbites, and /music-under-speech so the music drives full-level across visuals and dips cleanly only under speech).
4. Color, titles, and transitions (/color-match across all cameras and lighting conditions, /motion-graphics for a crisp opening title and closing end card, and /transitions mostly straight beat cuts with subtle dissolves or dips reserved for act shifts and the closing fade).

This workflow is **music- and picture-led** — do not force a full spoken dialogue edit across B-roll footage. Each section below builds on those guides and states what changes for highlight reels; where they differ, this skill wins. If the editor names a single pass, source, selection, or cut, work only on that. Keep an existing edit’s composition and sync.

## Mapping the music and picking shots

- **Read the music first.** Run `music_beats` on the chosen music track (with `levels: true` when helpful) to find its tempo, beats, downbeats, builds, drops, and breakdowns. If the project has no music track yet, ask the editor once whether to cut a silent visual assembly or wait for a music file — never invent fake audio.
- **Select only peak visual frames.** Scan the project’s Media (`frame_contact_sheet`, `media_frame`) and choose the strongest moments: crisp focus, real energy, genuine emotion, clear action, and strong composition. Leave out shaky camera raises, blurry focus hunts, dead waiting frames, and duplicate angles of the exact same moment.
- **Vary shot scale and subjects.** Mix wide establishing shots, medium human energy/action, and tight detail shots so consecutive cuts always feel fresh and never jump-cut between nearly identical framings.
- **Optional soundbites.** If the footage includes interviews, speeches, or candid reactions (`timeline_transcript`, `transcript_search`), pull only 1 to 4 short, high-impact standalone lines (roughly 3–10 seconds each) that anchor what the event or story is about — never long uninterrupted talking stretches unless the editor asks for them.

## Cutting to the beat and shaping the arc

Build a clear emotional and rhythmic curve synced to the music’s sections:

- **Establish (intro / calm opening):** Slightly longer shot holds (roughly 2–4 seconds, cutting on downbeats or half-bars) that set the place, mood, and people as the music builds.
- **Build and peak (drop / chorus / high energy):** Quicker, dynamic beat cuts (roughly 0.7–2 seconds, aligned to beats and strong accents), cutting on physical movement and peak gestures so visual energy climbs with the track.
- **Resolve (breakdown / outro):** Ease shot lengths back out as the music winds down, landing on a memorable hero image or emotional closing moment before the final end card and audio tail resolve cleanly.
- **Weave soundbites smoothly.** Use /split-edits (J and L cuts) so a speaker’s line begins over the tail of a visual shot, optionally cuts to them mid-thought, and finishes over B-roll of what they’re describing — keeping the reel moving continuously.

## Sound, natural ambiance, and mix

- Run /clean-up-audio and /even-levels on any included spoken soundbites so voices sound clear and consistent over the track.
- Run /music-under-speech so the music carries the reel at full level across visual montages and ducks smoothly under spoken lines, returning cleanly once speech finishes.
- **Keep subtle natural sound where it adds life.** Selective, tucked-under ambient accents (applause, laughter, engines, waves, clinking glasses, stage energy) make a recap feel real; mute wind noise, camera handling rumble, or messy crowd mud that clashes with the music.

## Color, titles, and transitions

- Run /color-match thoroughly across every selected clip: event and travel reels mix cameras, daylight, stage lights, and dim interiors, so matching exposure, white balance, and contrast (and applying the active style’s saved look when present) turns separate clips into one cohesive film.
- Use /motion-graphics in the active style (or clean, bold minimal typography if none is set) for a brief **opening title** (event/trip name, held cleanly over the opening footage or dark card) and a crisp **closing end card** (name, date, logo, or CTA). Keep the middle of the montage uncluttered by decorative graphics.
- Follow /transitions: crisp straight cuts right on the beat carry almost the entire reel; reserve clean dissolves, quick dips, or active-style transitions for major section turns, the opening reveal, and the final fade out.

## When requested

- **Captions.** Run /add-captions on spoken soundbites in the active style.

## Before you hand it back

Watch and listen to the entire highlight reel end to end over the final composition:

- Every cut lands purposefully on the music’s rhythm and energy curve with zero off-beat stumbles, flash frames, or shaky camera tails.
- Shot variety stays engaging from start to finish — no repetitive consecutive angles or blurry/out-of-focus frames.
- Music drives the energy cleanly, dips smoothly under any soundbites without drowning words out, and ends on a clean musical resolution rather than an abrupt chop.
- Color and exposure feel unified across every location and camera.
- Opening and closing titles are spelled accurately, legible on both desktop and phone, and aligned with the active style.
