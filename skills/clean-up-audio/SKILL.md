---
name: clean-up-audio
description: Clean up the voice recordings, such as hiss, hum, fan noise, rumble and a roomy echo, so the speech sounds clear and natural and nobody hears the processing.
category: Sound
---

# Clean up audio

Make every voice clear and easy to listen to. A viewer forgives rough picture long before rough sound, but they also hear over-cleaned sound at once: watery, metallic, or as if the speaker is under water. Take out what distracts and stop there. The noise only needs to stop drawing attention; it doesn't have to be gone.

## Hear it first

Listen to each recording before touching it: a stretch of quiet speech, a few words with hard "s" sounds, and a pause between sentences. Work out what is actually wrong, and fix only that.

- **A low rumble or thump**, such as traffic, a desk being bumped or air handling: roll off the lows under the voice first with `highpass`, about 80 Hz for most voices as a guide, a little lower for a deep one. Putting the high-pass ahead of `denoise` keeps low rumble out of the denoiser's spectrum.
- **A steady hiss, hum or fan** under everything: noise reduction (`denoise`) set from the room's own noise between words. Set `noiseFloor` roughly 6–10 dB above the measured `roomToneDbfs` (still well below speech), because FFT noise peaks sit above average RMS. Scale `amount` to how much gain the recording will get when leveled: a mic recorded quiet (such as -28 to -35 LUFS) gets +14 to +20 dB of boost to reach -14 LUFS, which drags any leftover hiss straight up into audible range, so a tiny 6–8 dB reduction isn't enough — use enough reduction (often 12–18 dB on quiet recordings) to keep the post-leveling floor quiet while the voice still sounds like itself.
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

Listen again where it's easiest to over-clean: the quietest speech, the hard "s" sounds and the ends of words fading out. If they've gone thin, swirly or clipped, back off. Always check **after** leveling too, with objective measurements as well as by ear — steady -50 dBFS hiss is obvious on speakers and headphones even when it is easy to miss in a quick listen. Compare the post-leveling `soundLevels` (`roomToneDbfs`, `hissDbfs`, `speechDbfs`, `snrDb`) on a rendered preview (`render_status` with `inspectFile: true`): for a clean voice at -14 LUFS, aim for `roomToneDbfs` around -62 dBFS or lower, `hissDbfs` around -65 dBFS or lower, and `snrDb` of at least 50 dB whenever the recording allows it without making the voice thin or watery. If hiss is still higher than that, strengthen `denoise` or add a gentle `expander` and re-check.

`media_profile` measures the source's room floor, speech level, SNR and loudness; `render_status` with `inspectFile: true` measures the rendered edit's post-processing loudness and `soundLevels`. Hear the same stretch as recorded and in the edit, effects and all, to compare before and after; `sound_picture` shows it. `timeline_propose` (`updateClip` or `updateTrack` with `highpass`, `lowpass`, `denoise`, `deesser`, `declick`, `eq`, `expander` or `voiceCleanup` effects) applies it.
