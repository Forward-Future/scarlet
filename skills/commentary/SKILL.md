---
name: commentary
description: "End-to-end edit for reaction videos and clip commentary breakdowns: trims dead watching stretches while keeping genuine reactions, balances creator mic and source clip audio cleanly, choreographs picture-in-picture and full-screen switches, and adds punch-ins and supporting receipts."
category: Getting started
on-request: add-captions, hook
---

# Commentary and reaction video edit

A bare `/commentary` edits a reaction video, trailer breakdown, or clip commentary end to end in the active style, chaining each pass in this order:
1. Sync check and reaction-aware dialogue pass (/dialogue-pass — keep the creator’s camera, mic, and watched source clip locked together; trim dead watching stretches and creator retakes while preserving genuine reactions and essential clip context).
2. Two-source audio balance (/clean-up-audio, /even-levels, and /music-under-speech — keep the creator’s voice clean and primary, level the watched source clip cleanly, and dip or mute the source clip whenever the creator talks over it or pauses to comment).
3. Reaction camera and source clip choreography (/frame-screen for clean framing of the watched clip with a consistent creator camera inset or side-by-side split, switching to full-screen creator camera for longer commentary breaks).
4. Flow, reaction emphasis, and supporting proof (/split-edits for smooth bridges into and out of clips, /punch-in on big reactions and full-screen commentary beats, and /b-roll and /motion-graphics only for supporting receipts, references, or source labels).
5. Finish (/transitions keeping switches crisp and straight, plus /color-match on the creator’s camera when a saved style look is active).

Each section below builds on those guides and states what changes for reaction and commentary videos; where they differ, this skill wins. If the editor names a single pass, source, selection, or cut, work only on that. Keep an existing edit’s composition and sync.

## Sync and reaction pacing

In commentary, the magic lives in the interplay between what plays in the watched clip and how the creator responds to it. Adjust /dialogue-pass accordingly:

- **Lock creator and clip timing.** Check `lip_sync` on the creator’s camera and make sure cuts carry across the creator’s camera, mic, and synced screen/source clip so every laugh, gasp, pause, and facial reaction lands on the exact moment in the watched clip that triggered it.
- **Trim dead watching time, keep real reactions.** Cut long silent stretches where the watched clip drags and the creator neither speaks nor visibly reacts — unless that exact passage is essential setup for the next joke, reveal, or critique. Keep spontaneous laughs, shocked silence, double-takes, and visual facial reactions that pay off what just happened on screen.
- **Clean the commentary.** Remove creator false starts, repeated takes, stumbling restarts, and long pauses while hitting play/pause or scrubbing the player bar.
- **Protect clip comprehension.** Never chop mid-sentence inside the watched clip in a way that leaves the viewer confused about what the creator is reacting to.

## Two-source audio balance

Managing two competing audio tracks — the creator’s mic and the watched clip’s audio — is the most important sound job in commentary:

- Run /clean-up-audio on the creator’s dialogue mic only; leave the watched source clip’s audio unprocessed so it keeps its original clarity (unless it has obvious severe noise).
- Run /even-levels so the creator’s voice sits cleanly upfront and the watched source clip plays at a balanced, comfortable level whenever the creator is quietly watching (typically a touch underneath the creator’s speaking level, roughly 2–4 dB softer so the creator always commands the mix).
- **Never let two voices collide.** Whenever the creator speaks over a running clip, dip the watched clip’s audio cleanly underneath them (using /music-under-speech ducking logic on the watched clip’s audio track, or muting/ducking it sharply when the clip is paused and rewound). Restore the watched clip’s audio promptly once the creator finishes talking so viewers hear what happens next.

## Layout choreography: watched clip and reaction camera

Follow /frame-screen to keep both the watched clip and the creator’s reaction effortlessly readable:

- **Clean source clip framing.** Crop out browser tabs, player scrub bars, desktop margins, and paused play-button overlays wherever clean framing allows so the watched video reads crisply.
- **Consistent reaction camera placement.** Choose one clear default layout and stay consistent across the video:
  - **Picture-in-picture inset** (creator framed tightly from head and shoulders using `faces`, tucked neatly into an open corner — typically bottom-right or top-right — clear of the watched clip’s subtitles, faces, and focal action), OR
  - **Side-by-side split-screen** when the watched clip is vertical/square or when both faces belong on equal footing.
- **Full-screen commentary breaks.** When the creator pauses the watched clip to unpack a point for more than a few seconds (~4+ seconds), cut cleanly to the creator on full-screen camera (removing the frozen paused screen unless they are actively pointing at or dissecting a specific frame), then cut straight back to the clip layout the instant playback resumes.

## Punch-ins, flow, and supporting receipts

- **Reaction punch-ins.** Use /punch-in on full-screen commentary jump cuts and big emphasis lines, plus occasional tight punch-ins on genuine high-impact reactions (shock, disbelief, big laughs) when the creator is on camera — returning cleanly once the moment passes.
- **Bridging clips.** Use quick /split-edits where a short voice lead-in bridges smoothly from full-screen commentary back into the watched clip or vice versa, keeping straight cuts when a comedic hard cut hits harder.
- **Receipts and labels.** Keep /b-roll and /motion-graphics focused and sparing: a clean source title/credit label when introducing a new clip, or a high-resolution, easy-to-read actual screenshot of the receipt, tweet, article, or picture when the creator backs up a point. If you can’t verify the source, stay on the creator.

## Transitions and color

- Follow /transitions: keep commentary and clip switches as crisp straight cuts; use a clean divider only when moving between distinct videos or chapters in a multi-clip breakdown.
- Run /color-match on the creator’s camera when the active style includes a saved color look (or across multiple creator cameras); leave watched source clips untouched so they look authentic.

## When requested

- **Captions.** Run /add-captions in the active style, keeping the creator’s captions clear of any burned-in subtitles already inside the watched clip.
- **Cold-open hook.** Run /hook to suggest the funniest or most dramatic reaction moment as a 5–15 second cold open for approval.
- **Sponsor segue.** Run /sponsor-segue if a sponsor read was recorded out of order.

## Before you hand it back

Watch and listen across the finished edit end to end over the final composition:

- Every reaction lines up to the exact beat in the watched clip, with solid creator lip sync throughout.
- Creator speech and watched clip audio never clash unintelligibly — the source clip ducks cleanly under commentary and returns cleanly when the creator listens.
- The reaction camera inset never blocks faces, key action, or subtitles inside the watched clip, and paused full-screen commentary switches feel crisp with no stray player UI flashes.
- No tedious silent watching stretches, player-scrubbing fumbles, or repeated takes remain.
- Supporting receipts, clip labels, and any captions read cleanly and match the active style.
