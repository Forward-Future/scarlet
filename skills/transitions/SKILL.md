---
name: transitions
description: Choose where a transition earns its place instead of a straight cut, such as a dissolve for time passing or a dip to black between chapters, and keep the style consistent across the video.
category: Picture and graphics
---

# Transitions

A straight cut is the default, and most joins stay that way. A transition tells the viewer something changed: time passed, the place or the subject moved on, a chapter ended. Used where nothing changed, it only slows the video down and looks dated.

## Where one earns its place

- **Dissolve:** time passing, a soft move between related pictures, a run of B-roll that should flow. About half a second as a guide.
- **Dip to black:** a real break, such as the end of a chapter, the start of a new section, or the very end of the video. About 0.6 to 1 second as a guide; longer feels heavier.
- **Dip to white:** a flash for a reveal or a jump in time. Rarely.
- **Push, slide or whip:** energy between sections in a fast, playful video, such as a tech demo or a social clip. Keep them short, about a third to under half a second, and use one kind for the whole video.
- **Zoom, blur, wipe, spin, light leak or film burn:** a flourish for a stylised video, and rarely. About half a second or less.

## Where to leave the cut straight

- A jump cut inside one person's talking head: a dissolve between two pieces of the same shot looks like a morph. A punch-in hides that cut better (`/punch-in`).
- Inside a sentence, or anywhere the speaker's thought carries on across the cut.
- Between a speaker and the screen they're talking about: that switch already reads clearly.

## Keep it consistent

The same kind of moment gets the same transition, at the same length, all through the video. When the project's style guide has saved transitions, use those. A transition doesn't change the sound; where the sound jumps at that join too, smooth it with an audio crossfade or let it lead in as a split edit (`/split-edits`).

## Check it

A transition shows a little footage from either side of the join that the straight cut left out. Look at the frames in the middle of each one, so it doesn't bring back a blink, a false start, a look off camera or a word that was cut. When a join comes back shorter than asked, or as a straight cut, choose a nearby join or leave it.

All the transitions of one request go in one save, under one `batchTitle`, with an edit for each stretch where one plays: an edit names one stretch of the video. Then look at each mid-transition in the edit (`timeline_frame`, or `watch_video`/`watch` slowed down) for picture the handles bring back, such as a mouth moving or footage that was cut out.

`timeline_transition` places them and says what each join got. `style_guide_get`, `frame_contact_sheet`, `media_frame`, `timeline_transcript` and `timeline_crossfade_audio` cover the rest.
