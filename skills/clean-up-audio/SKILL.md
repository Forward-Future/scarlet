---
name: clean-up-audio
description: Clean up the voice recordings, such as hiss, hum, fan noise, rumble and a roomy echo, so the speech sounds clear and natural and nobody hears the processing.
category: Sound
read-before: denoise, voiceCleanup, expander, deesser, declick
---

# Clean up audio

Make every voice clear and easy to listen to. A viewer forgives rough picture long before rough sound, but they also hear over-cleaned sound at once: watery, metallic, or as if the speaker is under water. Take out what distracts and stop there. The noise only needs to stop drawing attention; it doesn't have to be gone.

## Hear it first

Listen to each recording before touching it: a stretch of quiet speech, a few words with hard "s" sounds, and a pause between sentences. Work out what is actually wrong, and fix only that.

- **A low rumble or thump**, such as traffic, a desk being bumped or air handling: roll off the lows under the voice first, about 80 Hz for most voices as a guide, a little lower for a deep one. Putting the high-pass ahead of `denoise` keeps low rumble out of the denoiser's spectrum.
- **Steady hiss, white noise or a fan** under the voice. Use the measured noise reduction in `media_profile` for each mic, with a stretch that includes speech and clear pauses. Allow for the gain the voice will get when leveled. Raising a quiet mic from -31 to -14 LUFS brings the noise up 17 dB too. Start with 8 dB of headroom above the room floor for noise peaks, and limit reduction to 18 dB to protect quiet speech. Keep any manual cleanup settings the editor wants. Avoid stacking a second denoiser on the first.
- **Tonal or clarity EQ**: if the voice needs a presence boost (especially 2–5 kHz), put it **after** `denoise`, never before, so you don't amplify hiss into the denoiser.
- **Noise that breathes up between words**, or pauses that still hiss after `denoise`: a gentle `expander` that lowers the pauses 6–10 dB, not into silence.
- **Harsh "s" sounds or mouth clicks**: a light `deesser` softens sibilance without making the voice lisp, and `declick` removes sharp mouth clicks and pops.
- **Echo, a loud room, or noise that changes**, such as a café, wind or a phone recording: what plain noise reduction can't fix. Here the speech-model cleanup (`voiceCleanup`) can help. Mixing some of the original back in, about two thirds cleaned as a guide, usually sounds more natural than all of it. On very quiet recordings (below about -24 LUFS), lift the voice toward normal level before `voiceCleanup` (or combine it with `denoise`), since the speech model barely suppresses noise sitting near -70 dBFS.

## Keep it natural

- Leave a little room between words. Total silence between words sounds cut and fake, and it makes every join stand out.
- Treat everything from one microphone in one room the same way, so the sound doesn't change halfway through the video. When one track holds a single voice, track-level `effects` (`updateTrack`) keeps every cut on it consistent in one step. Two recordings that sound different are each cleaned until they sit together, not to the same settings.
- Leave music and sound effects alone. This cleans the voice recordings only.
- When the recording is already clean (and stays clean once leveled), say so and change nothing.

## Check it

Hear the quietest speech, hard "s" sounds and fading word ends after leveling. If they sound thin, swirly or clipped, ease off. Compare the same passage before and after cleanup. Use `mix_loudness` on a passage with voice and pauses free of music or sound effects so the measurements reflect the mic. At -14 LUFS, aim for a room floor around -62 dBFS or lower, hiss around -65 dBFS or lower and a speech-to-noise gap of at least 50 dB where the recording allows. If hiss persists, adjust the reduction or try a gentle expander and check again. Natural speech matters more than a number.
