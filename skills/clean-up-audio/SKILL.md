---
name: clean-up-audio
description: Clean up the voice recordings, such as hiss, hum, fan noise, rumble and a roomy echo, so the speech sounds clear and natural and nobody hears the processing.
category: Sound
---

# Clean up audio

Make every voice clear and easy to listen to. A viewer forgives rough picture long before rough sound, but they also hear over-cleaned sound at once: watery, metallic, or as if the speaker is under water. Take out what distracts and stop there. The noise only needs to stop drawing attention; it doesn't have to be gone.

## Hear it first

Listen to each recording before touching it: a stretch of quiet speech, a few words with hard "s" sounds, and a pause between sentences. Work out what is actually wrong, and fix only that.

- **A steady hiss, hum or fan** under everything: gentle noise reduction, set from the room's own noise between words. A guide, not a rule: start light, and add more only while the voice still sounds like itself.
- **A low rumble or thump**, such as traffic, a desk being bumped or air handling: roll off the lows under the voice, about 80 Hz for most voices as a guide, a little lower for a deep one.
- **Noise that breathes up between words**, where the room comes up in every pause: a gentle expander that lowers the pauses a few dB, not into silence.
- **Harsh "s" sounds or mouth clicks**: a light `deesser` softens sibilance without making the voice lisp, and `declick` removes sharp mouth clicks and pops.
- **Echo, a loud room, or noise that changes**, such as a café, wind or a phone recording: what plain noise reduction can't fix. Here the speech-model cleanup (`voiceCleanup`) can help. Mixing some of the original back in, about two thirds cleaned as a guide, usually sounds more natural than all of it.

## Keep it natural

- Leave a little room between words. Total silence between words sounds cut and fake, and it makes every join stand out.
- Treat everything from one microphone in one room the same way, so the sound doesn't change halfway through the video. When one track holds a single voice, track-level `effects` (`updateTrack`) keeps every cut on it consistent in one step. Two recordings that sound different are each cleaned until they sit together, not to the same settings.
- Leave music and sound effects alone. This cleans the voice recordings only.
- When the recording is already clean, say so and change nothing.

## Check it

Listen again where it's easiest to over-clean: the quietest speech, the hard "s" sounds and the ends of words fading out. If they've gone thin, swirly or clipped, back off. Compare the room's level between words and the speech level before and after, so the cleanup takes the room down without taking the voice with it.

Cleaning one recording goes in one save, under one `batchTitle`, with an edit for each stretch of the video its clips play: an edit names one stretch.

`media_profile` measures the room and the speech. `source_audio` and `listen` with a `mediaId`, and `sound_picture`, hear or show the recording as it was; without a `mediaId` they hear the edit itself, effects and all, so hear the same stretch both ways to compare before and after. `timeline_propose` (`updateClip` or `updateTrack` with `denoise`, `deesser`, `declick`, `eq`, `expander` or `voiceCleanup` effects) applies it.
