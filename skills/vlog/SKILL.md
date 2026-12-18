---
name: vlog
description: "End-to-end edit for vlogs, travel, and lifestyle videos: keeps personality and story flow intact, weaves A-roll with personal B-roll and natural sound via J and L cuts, balances indoor/outdoor audio with music, and matches color across changing locations."
category: Getting started
suggested: 5
on-request: add-captions, hook
---

# Vlog and lifestyle story edit

A bare `/vlog` edits a day-in-the-life, travel, or behind-the-scenes video end to end in the active style, chaining each pass in this order:
1. Story-first dialogue pass (/dialogue-pass — trim camera fumbles, rambling, dead stretches, and redundant takes while keeping authentic personality, laughs, and real-life texture).
2. Natural sound, voice, and music mix (/clean-up-audio gently for wind and distractions without killing atmosphere, /even-levels across changing environments, and /music-under-speech so music breathes through visual sequences).
3. A-roll, B-roll, and scene flow (/split-edits for J and L cuts bridging locations and footage, and /b-roll prioritizing the editor’s own shot clips in Media, cut cleanly to action and musical beats).
4. Light framing and story labels (/punch-in sparingly on static sit-down stretches, and /motion-graphics restrained to location, time, or chapter labels when the setting shifts).
5. Color continuity and scene transitions (/color-match across changing daylight, cars, and indoor rooms, and /transitions straight inside scenes with subtle dissolves or dips only for real time or place jumps).

Each section below builds on those guides and states what changes for vlogs; where they differ, this skill wins. If the editor names a single pass, source, selection, or cut, work only on that. Keep an existing edit’s composition and sync.

## Story and natural pace

A great vlog feels alive, personal, and unforced — never robotic or over-scripted. Adjust /dialogue-pass with a story editor’s ear:

- **Keep the human moments.** Preserve genuine laughs, quick reactions, environmental moments, and spontaneous remarks that give the video warmth and personality.
- **Cut camera friction.** Remove lens-adjusting starts, walking-in-silence tails where nothing visual happens, rambling detours that go nowhere, false starts, and repeated descriptions of the same thing.
- **Respect the arc.** Maintain the chronological flow of the day or trip (setup → unfolding experience → payoff/reflection) unless the editor asks to reorder scenes.
- **Keep cadence lively without chopping breath.** Tighten dead pauses cleanly, especially on walk-and-talk stretches, without stripping away every natural beat or breath between thoughts.

## Audio, atmosphere, and music

Vlogs bounce between quiet rooms, cars, cafes, and windy streets:

- Run /clean-up-audio lightly and per clip/location: tame wind rumble (`highpass`), handling bumps, and harsh hiss while keeping authentic background texture (street hum, café murmur, footsteps, ocean/room sound) so the location still feels real rather than vacuum-sealed.
- Run /even-levels across every scene so quiet car monologues, loud street walk-and-talks, and indoor reflections sit at one comfortable listening level.
- Run /music-under-speech when music tracks are present: let music swell naturally during scenic B-roll montages, travel transitions, and wordless action, and dip smoothly under speech. When cutting a B-roll montage to music, read the track’s rhythm with `music_beats` so visual cuts and scene reveals land cleanly on beats or downbeats.

## Weaving B-roll and natural sound

Follow /split-edits and /b-roll with a documentary-personal sensibility:

- **Use the editor’s own footage first.** Inspect the project’s Media (`frame_contact_sheet` / `media_frame`) and weave the editor’s own scenic, action, detail, and establishing clips over narration directly — do not flood a personal vlog with artificial graphics or stock web cards.
- **Lead with sound (J and L cuts).** Let the next scene’s ambient sound (a door opening, street noise, coffee pouring, a voice greeting) arrive a beat before the picture cuts in, or let the creator’s narration carry smoothly over B-roll of the place they are talking about before cutting back to their face.
- **Mix shot scale and motion.** Alternate wide establishing shots, medium action, and tight tactile details during B-roll sequences, holding each shot long enough to read (~1.5–4 s depending on energy) and cutting on motion where possible.

## Framing and minimal labels

- Apply /punch-in **only** on static sit-down A-roll jump cuts or emphasis beats (such as a studio intro, desk recap, or parked-car reflection). Leave handheld, walking, and moving camera shots untouched so motion stays organic.
- Keep /motion-graphics light and tasteful: a clean location tag, timestamp, or chapter title in the active style (or simple understated type if none is set) when the scene jumps to a new place or day. Skip heavy explainer animations unless the editor asks for one.

## Color continuity and transitions

- Run /color-match thoroughly: vlogs shift constantly between bright outdoor sun, shaded streets, car interiors, and warm indoor bulbs. Balance exposure, contrast, and white balance clip by clip so the whole day reads as one cohesive visual world, applying the active style’s saved look when present.
- Follow /transitions: keep cuts within a scene crisp and straight; reserve an understated dissolve, dip, or active-style transition only for genuine time lapses, travel leaps, or new chapters of the day.

## When requested

- **Cold-open hook.** Run /hook to suggest the single most exciting, funny, or visually striking moment from later in the day as a teaser before the intro.
- **Captions.** Run /add-captions in the active style.
- **Sponsor segue.** Run /sponsor-segue if a sponsor read was recorded out of order.

## Before you hand it back

Watch and listen from start to finish across the final composition:

- The story flows naturally from scene to scene with zero awkward camera starts, dead walking stretches, or jarring jumps in volume between locations.
- Location sound and music blend smoothly — voices are always effortless to understand, and music swells cleanly during B-roll sequences without pumping in short pauses.
- B-roll cuts feel motivated, match what is being talked about, and never flash unreadable frames or shaky camera drops.
- Exposure and color temperature stay cohesive across indoor and outdoor cuts.
- Any titles or location tags are spelled right, uncluttered, and match the active style.
