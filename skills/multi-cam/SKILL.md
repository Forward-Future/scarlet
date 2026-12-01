---
name: multi-cam
description: Sync multi-camera angles and separate audio tracks, identify each camera and speaker, and cut between angles with natural pacing for podcasts, interviews and conversations.
category: Story and pacing
---

# Multi-camera editing

Cut a multi-camera podcast, interview or conversation so the viewer stays inside the exchange rather than noticing the camera switches.

## Sync and sound

- Every angle and microphone plays in sync, so no switch shows lips off the voice (`timeline_sync_multicam` lines them up, `audio_sync` looks closer at one track). A silent camera with no shared sound to match needs a sync point from the editor.
- Keep the clean microphones audible and mute camera scratch tracks so room tone and voice quality stay steady across every picture cut.
- Dialogue cuts and angle switches keep every angle and microphone locked together, in either order.

## Know each angle and voice

- Know which speaker each camera and microphone belongs to (`multicam_analyze`), and confirm a close call with a look at frames (`media_frame` or `frame_contact_sheet`) when two single-person cameras look alike or a face sits in profile.
- Identify which camera is each speaker's close-up and which is the wide or two-shot showing everyone in the room.

## Switching rhythm and pacing

- **Open on the room.** Start on the wide or two-shot for a few seconds to establish who is talking and where they sit, then move into close-ups as the conversation settles in.
- **Follow the thought, not every syllable.** Stay on the active speaker through their point. Do not ping-pong back and forth for brief one-word backchannels ("yeah", "right", "mm-hmm") — hold the speaker or go to the wide shot instead.
- **Give each shot time to breathe.** Let most angles hold for several seconds (roughly 4 to 12 seconds as a guide: shorter during brisk banter, longer during a focused story). Never cut to an angle for under a second.
- **Motivate cuts with subtle L-cuts and J-cuts.** A switch doesn't have to land on the first syllable of a turn: staying on the listener's face as a question or punchline ends lets the viewer see the reaction land, and letting the next voice begin just before cutting to them makes the switch feel natural and unhurried.
- **Earn your reaction shots.** During a long answer, an occasional cut to the listener nodding, smiling or reacting keeps the conversation alive without stealing focus from the speaker.
- **Use the wide shot when the room shares the moment.** Cut back to the wide or two-shot for crosstalk, overlapping banter, shared laughter, topic resets, intros and outros, or whenever someone gestures toward another person.
- **Match the brief.** A high-energy debate or social clip cuts faster; a thoughtful long-form interview holds longer and leans more on reaction holds.

`timeline_sync_multicam`, `multicam_analyze`, `timeline_switch_cameras`, `audio_sync`, `faces`, `lip_sync`, `media_frame` and `frame_contact_sheet` cover what this needs.
