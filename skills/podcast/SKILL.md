---
name: podcast
description: "End-to-end edit for video podcasts and interviews: syncs cameras and mics, cuts with conversational pacing, balances every speaker, switches angles with J and L cuts, adds speaker lower thirds, and matches camera color."
category: Getting started
suggested: 4
on-request: add-captions, hook, clips
---

# Podcast and interview edit

A bare `/podcast` edits an entire podcast episode or interview end to end in the active style, chaining each pass in this order:
1. Multi-camera and mic sync (/multi-cam — line up every camera and separate microphone first, mute camera scratch audio, and identify who sits on each angle).
2. Conversational dialogue pass (/dialogue-pass — remove tech checks, false starts, dead air, and aborted restarts while preserving the natural rhythm of the conversation).
3. Sponsor segue placement (/sponsor-segue — only if a sponsor segue was recorded out of order, move it into a natural mid-episode break leading into the sponsor integration).
4. Multi-speaker sound (/clean-up-audio, then /even-levels so every host and guest sits at the same level, plus /music-under-speech if intro, outro, or bed music is present).
5. Camera switching and conversational flow (/multi-cam and /split-edits for natural J and L cuts across turns and reactions; fall back to light /punch-in only if the interview was shot on a single camera).
6. Speaker labels and selective proof (/motion-graphics for clean speaker lower thirds on first appearance, and /b-roll only when speakers refer to a specific clip, image, or page).
7. Visual consistency and finish (/color-match across mismatched cameras or to the active style look, and /transitions only at genuine act, chapter, or sponsor breaks).

Each section below builds on those guides and states what changes for podcasts and interviews; where they differ, this skill wins. If the editor names a single pass, source, selection, or cut (for example, “just sync and switch cameras” or “only clean the audio”), work only on that. Keep an existing edit’s composition and sync.

## Sync and camera setup

Run `/multi-cam` sync first before cutting dialogue so every camera angle and isolated microphone moves together as one locked group. Keep only the clean mics audible and mute camera scratch tracks. Check mouth movement against speech (`lip_sync`) near the start, middle, and end so no angle drifts out of time. If the episode was shot on a single camera or a single wide two-shot, skip angle switching and treat it as a single-camera interview.

## Conversational pace

A podcast should sound like real people talking, never a chopped-up monologue. Adjust /dialogue-pass for conversation:

- **Protect the rhythm.** Keep genuine laughs, brief thinking beats, natural backchannels (“yeah”, “right”, “totally”), and moments where one speaker reacts while another finishes a line.
- **Cut what breaks the flow.** Remove pre-roll chatter, mic checks, claps, long awkward stalls, false starts, repeated questions, and derailments the speakers explicitly restart or ask to cut.
- **Leave breathing room at turns.** Allow a natural beat (~0.2–0.5 s) between speakers and after punchlines or thoughtful statements instead of slamming every sentence edge to edge.
- **Check mic bleed across cuts.** When multiple open mics sit in the same room, make sure cutting one speaker doesn’t chop the tail of another speaker’s laugh or remark bleeding into the room. Use short audio crossfades so room tone stays seamless across joins.

## Multi-speaker sound

Apply /clean-up-audio per microphone before leveling: hosts and guests often use different mics or record in different rooms (especially remote interviews), so clean each track to its own noise floor and echo instead of copying one preset onto everyone.

Then run /even-levels across every speaker so nobody has to turn the volume up for a soft guest or down for a loud laugh. Keep intro/outro music full where nobody speaks and dip cleanly under hosts with /music-under-speech.

## Angle switching and split edits

Follow /multi-cam for shot selection and rhythm, paired with /split-edits so the edit feels like one conversation:

- Establish on the wide or two-shot at the open, after breaks, and during crosstalk, overlapping banter, or shared laughter.
- Hold the active speaker through their point instead of ping-ponging on one-word interjections.
- Use brief L-cuts to stay on the listener’s face as a punchline or surprising point lands, and brief J-cuts so a new speaker’s voice arrives a fraction of a second before their close-up cuts in.
- **Single-camera interviews:** skip multi-cam switching and use restrained /punch-in shifts at topic changes, strong statements, or jump cuts across long answers so the frame stays alive without feeling jumpy.

## Lower thirds and selective visuals

Conversation is the centerpiece — keep the screen uncluttered:

- **Speaker lower thirds.** Use /motion-graphics to place a clean, understated name (and role/title if known from the intro or project notes) lower third the first time each host and guest appears on camera, styled to match the active style (or clean neutral typography if none is set). Hold ~4–5 seconds and keep it well clear of faces.
- **Selective B-roll.** Do not bury an interview under nonstop slides or decorative graphics. Use /b-roll only when speakers specifically discuss a video clip, photo, chart, article, or product the viewer genuinely benefits from seeing — using supplied media in the project first, or real captures when appropriate, and flagging missing requested clips as ranged To dos.

## Color and transitions

- Run /color-match so every camera angle shares matched exposure, contrast, and skin tones — cutting between warm and cool angles pulls viewers straight out of the conversation. Apply the active style’s saved camera look if one is set.
- Follow /transitions: keep every camera switch and dialogue join inside the conversation as a straight cut. Reserve a clean transition (or the active style’s saved divider) for genuine chapter shifts, intro/outro handoffs, or sponsor returns.

## When requested

- **Cold-open hook.** When the editor asks for a hook or teaser, use /hook to suggest the single most compelling 10–30 second exchange from later in the episode for their approval before placing anything at the start.
- **Captions.** Run /add-captions in the active style.
- **Social clips.** Once the episode is locked and the editor asks for clips, run /clips to spin off standalone social mixes without touching the main episode.

## Before you hand it back

Watch and listen across the finished composition — especially the opening, several speaker handoffs, any sponsor/chapter breaks, and the closing:

- Every camera angle stays in lip sync with the clean mics, and no scratch audio leaks through.
- Every speaker sits at an even, natural loudness with clean room tone and no clipped syllables or abrupt silence across cuts.
- Camera switches follow the thought with natural hold lengths, no under-one-second flashes, and clean exposure/white-balance matching between angles.
- Speaker lower thirds are spelled accurately (verified against the transcript or project notes) and never sit over faces or jump off abruptly before a cut.
- Follow the editor’s check-in preference for decisions that remain open, and identify any missing assets the editor needs to supply.
