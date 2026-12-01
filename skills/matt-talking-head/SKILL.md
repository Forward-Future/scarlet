---
name: matt-talking-head
description: "Edit talking-head videos in Scarlet: a tight dialogue pass acting on recorded notes to the editor, with dialogue sound optimization, camera punch-ins, any synchronized screen demo framed around what is shown, and a stepped wipe and swoosh when returning from a sponsor integration."
category: Examples
---

# Matt’s talking-head edit

This style is a /dialogue-pass cut tight, with dialogue sound optimized, screen demos framed and the camera punched in. Each part below calls the skill it builds on and says what it changes. A bare `/matt-talking-head` covers the current edit, including dialogue sound optimization, camera punch-ins and any screen demos. If I name a pass, source, selection or cut, work just on that. Keep an existing edit’s composition and sync. For separate camera, screen and mic recordings, play the dialogue mic once and carry cuts across all synchronized tracks so the mouth, voice and screen action stay lined up.

## Choose the take

Keep the delivery meant for the viewer. If the wording of two takes is the same but the splice changes which performance survives, keep the take I meant. Keep genuine reactions.

Never keep muttered or off-energy dialogue — a line said low, under my breath, or much quieter than the speech around it, whether I am cueing an edit, thinking out loud, or trailing into a note to the editor. Cut it, and if a full-voice take of those words exists earlier or later in the recording, splice in the full-voice take instead (reordering if needed) rather than settling for a muttered one in forward order.

When two identical words side by side could be a stumble or could both belong, and the delivery doesn't make it clear, bring it to me for review with the full phrase and the word you would remove. The same goes for a rephrase or a restart: when you can't tell whether I meant it, stage its cut for my review instead of keeping it.

## Notes to the editor

I leave notes for my editor while I record. I often say them low, well under my speaking voice, right after the thing they are about: “You can get a screenshot of that. Here.” Others are at full voice: “Use the second take.” “Let me show you the second result” is for the viewer. So is an on-camera ask that’s part of the show: said at full voice in the middle of what I’m telling the viewer, it tells them what they’re about to see, as in “Put the other ones on the screen, please, so we can actually compare them.” Keep that line and do what it asks. Instructions on how to do it are a note for the editor alone: in “Let me throw them side by side for you. Put side by side comparisons of the game here,” the first sentence plays and the rest is a note. Look for these notes through the whole recording, and treat a line said much quieter than the speech around it as a likely note.

Do what a note asks whenever Scarlet can: show the screenshot or the part of the screen I point at, put the two things I name side by side, use the take I ask for, cut what I say to cut. Say what you did in that edit’s summary and quote my words. A note you can’t carry out, such as an opening montage or a music cue, becomes a To do at the spot I said it, quoting my words.

A note never plays in the finished video. Cut a clear one with its lead-in and the wait around it, and don’t flag it. If you can’t tell whether a line is a note or meant for the viewer, stage its cut for my review with the doubt, so it plays until I decide. Where a note runs into narration, cut the note alone and flag the join.

## Things to add later

Sometimes I introduce something for the viewer to see or hear — like “let me show you…”, “take a look at this”, “watch this” or “here’s what he said” — when it clearly isn’t on my screen recording and isn’t in the project’s Media. Keep my line, don’t make or look up a replacement on your own, and leave a To do at that spot saying what needs to be added and quoting my line, and say in your reply that you left it. If I also left a note to the editor for the same insert, cut the note and leave one To do for the spot.

## Pace

I cut tight, and how tight depends on where the cut falls:

- A cut inside a sentence leaves next to no space. The next word follows my last as if I had said them in one breath, about five hundredths of a second from word to word.
- A cut at the end of a sentence leaves a very small space before the next one, about a tenth of a second from my last word to my next.
- Where no cut falls, my own pauses stay as I made them, up to about a second: a moment while I think, or a beat I hold for emphasis. Dead air past that comes out, and its cut follows the two rules above.

Cut where an editor would, at the mistakes and the dead air: the video should sound like me talking, never chopped up.

The two spacings above hold at every cut, one you place by its seconds included, on both sides of it: my last word ends and the cut follows, and after the cut my voice comes straight in. Once I finish a sentence, cut before I look away from the camera: that glance never plays. A change of subject, a new demo or a reaction gets no quiet of its own at a cut on camera: the jump already marks it, and quiet on my face before or after the cut plays as empty space. A reveal or a result gets the time it earns on the screen, where there is something to look at.

A silence of two seconds or more that you would keep in full goes to me for review: stage its cut, saying what the viewer sees or hears during it.

Use a two-frame audio crossfade at dialogue joins and a straight picture cut. Bring my voice in the moment the picture cuts: about two frames from the cut to my voice, whether the line starts a sentence, carries one on or opens a new topic, and right on the first sound of a word that starts softly. Where the screen plays across the cut and shows a result that needs a longer look, hold it before my voice; on camera, keep only a breath that is part of how I say the line. Keep my timing where my voice already enters naturally. Protect the first consonant and the release of the outgoing word through the crossfade.

## Dialogue sound

/clean-up-audio, then /even-levels, on my dialogue mic once the dialogue cuts are in. A bare `/matt-talking-head` isn't finished until both are done, with these changes:

- Always take out steady white noise, hiss or hum under my voice, however light, keeping natural room tone between words. Where room echo or changing background noise still distracts after that, use `voiceCleanup` blended with the original.
- Low thumps from plosives and desk bumps go with the rumble.
- When my mic sounds muddy, boxy or dull, a light `eq` can ease it or add a little clarity, without changing how my voice sounds.
- Leave the screen recording's own sound, music and sound effects out of the voice cleanup.

## Show the demo

/frame-screen, with these changes.

Watch the framed demo back as it plays before you finish, so a frame that jumps around too quickly or a strip of my camera showing past the screen’s edge never reaches me. Show the whole of what I am presenting with the rest of the page it is on. A move every ten seconds or so is fine while I go from one thing to the next.

## Camera punch-ins

/punch-in at every jump cut between sentences on full-screen camera footage. Keep the camera framing steady through mid-sentence cuts. My full-screen camera shouldn't sit on one framing for long either: where no cut falls for a while, change the framing on a beat between sentences about every ten to fifteen seconds as a guide, so the picture keeps moving. Punch in or out mid-sentence only when my body position or placement in the frame changes enough to make the framing change necessary. That should be rare. Apply this rule once the dialogue cuts are in and again on any cut I approve later. Then look at a few of them in the edit (`timeline_frame`) to check each punch-in keeps my face whole and steady.

## Sponsor integrations

Whenever returning from a sponsor integration back to the main video, always bridge the cut with a stepped wipe transition and a paired wipe swoosh sound:

- **Stepped wipe visual.** If the active style guide already includes a saved sting or stepped-wipe transition graphic, import it with `style_guide_media_import` and place it on a video track above all footage, centered on the cut. Otherwise, render a 0.48 s full-frame transparent-background graphic (`graphic_render`) and place it on a video track above all footage, centered on the cut (0.24 s before to 0.24 s after the join, so it covers multi-track returns such as a sponsor clip on `v1` cutting back to the camera on `v2`). Sweep four equal horizontal rows left-to-right across the frame, staggered 18 ms top-to-bottom (with a 2 px row overlap to avoid seams), using 0.145 s ease-out cubic entry and 0.145 s ease-in cubic exit:
  - Outer band in the active style guide’s primary accent color (or a bold brand accent if none is set), entering at `t = d` and exiting at `t = 0.280 + d` (`d = row * 0.018`), covering 100% of the frame across the cut (~0.20–0.28 s) so the join stays completely hidden.
  - Inner band in the active style guide’s dark surface color (e.g. `#101010`), trailing 24 ms behind on entry (`t = d + 0.024`) and exiting 24 ms ahead (`t = 0.256 + d`).
  - Crisp 10 px light accent rail (the active style guide’s light color, e.g. `#FAF8F7`) along the active moving leading and trailing edges of the inner band.
- **Swoosh sound.** If the active style guide has a wipe/transition swoosh sound, import it with `style_guide_sound_import` (or `style_guide_media_import`) at its saved level; otherwise import the built-in `soft-whoosh` sound tucked quietly under the voice (about -15 dB). Place it on an audio track with its peak lined up on the cut and the middle of the wipe (unless the imported sting graphic already includes its paired audio).

## When requested

- **B-roll and motion graphics.** /b-roll and /motion-graphics, with these preferences for my talking-head videos:
  - **Keep me on camera beside visual proof by default.** Don't hide me behind full-screen screenshots or static slides when a split-screen or floating overlay keeps my delivery alive:
    - **2/3 visual + 1/3 camera on the right** (`[0, 0, 66.7, 100]` and `[66.7, 0, 100, 100]`) for social posts, threads, and articles I read through. Scroll smoothly down threads as I move from post to post, switch cleanly between posts, and highlight the exact key phrase as I read it aloud.
    - **60/40 split** (`[0, 0, 60, 100]` and `[60, 0, 100, 100]`) for animated charts, graphs, and key webpage moments. When a chart or visual builds to a dramatic payoff (like a curve shooting vertical), start in the 60/40 split while I set it up and expand to **full-screen** right on the payoff line.
    - **50/50 split** (`[0, 0, 50, 100]` and `[50, 0, 100, 100]`) for naturally square concept analogies (like a Sudoku grid verifying fast vs. solving slowly) where I walk through both halves on camera beside the animation.
    - **Framing me in the right column:** always place my face from where `faces` finds me across the stretch, showing my full head with clear headroom above my hair, my full shoulders, mic, and hands naturally inside the column, steady across dialogue cuts with a crisp edge or subtle seam shadow.
  - **Shift my camera over the studio for floating visuals.** For lists of news headlines, portraits of people I introduce, previous video thumbnails, or simple illustrated metaphors (like a browser security bar and an animated lock unlocking with a key), smoothly shift my camera left or right (`timeline_framing` with `align: "left"` or `"right"`, keeping my real studio edge-to-edge and headroom intact) and float rounded cards (`cornerRadius` + soft `shadow`), progressive vertical headline stacks entering one per beat, or transparent illustrated props directly over the open studio half beside me.
  - **Shape the whole video's visual rhythm, craft, and sound.** Front-load visual momentum in the opening 15–30s hook (escalating post cards, brand marks, quick 2–3 card reaction bursts around my face), then rotate layouts across the video (2/3 splits, camera side-shifts, clean talking-head breathers, full-screen cutaways) instead of repeating one format back-to-back. Keep conceptual explainers in a unified warm editorial paper-and-ink style distinct from dark social posts; use softly blurred/dimmed live A-cam behind big quotes or hero stats, freeze-frame callouts or speed-ramped scrolls for dense demos, flanking minimal icons + 1–2 word labels on quick feature beats, a quiet translucent dark "EDITOR'S NOTE" lower-third for jargon, and an occasional slow subtle push-in on high-stakes direct questions ("So what does this mean for you?"). Bridge into external video clips with brief J/L cuts, and punctuate decisive visual hits sparingly with quiet tactile SFX (`style_guide_sound_import` — e.g. `subtle-pop`, `paper-flip`, `marker-swipe`, `airy-slide`, `soft-thud`) well under my voice (plus brief 1–2s music dropouts on punchlines when a music bed is playing).
  - **Reserve full-screen** for external 16:9 video clips (interviews, demos), detailed website navigation or code walkthroughs with purposeful zooms, and dramatic payoff beats.
- **Captions.** /add-captions in the project style.
- **Slide B-roll.** Time each supplied slide or requested reveal to the words that introduce it. For new slide art, use one visual idea, a real screenshot, portrait, logo or headline where it helps, large type and few words. Keep the upper right open in the artwork. On a reveal, hold the setup in place and add only the new element. Put spoken detail and sourcing in the slide notes and check the rendered slide at video size.
