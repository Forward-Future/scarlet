---
name: clean-up-audio
description: Clean up the voice recordings, such as hiss, hum, fan noise, rumble and a roomy echo, so the speech sounds clear and natural and nobody hears the processing.
category: Sound
read-before: denoise, voiceCleanup, expander, deesser, declick
---

# Clean up audio

Keep voices clear and familiar. Preserve quiet syllables, fading word endings and natural room tone. A little background sound is better than a watery, metallic or gated voice. Leave clean recordings, music and effects alone.

Aim for a consistent sound across cuts from the same microphone and room. Different rooms can need different treatment. Keep the editor’s manual choices and avoid stacked denoisers.

- Rumble, desk bumps and low thumps often respond to a high-pass around 80 Hz before noise reduction, a little lower for deep voices.
- For steady fan noise, white noise or hiss, allow for the final gain. Lifting a mic from -31 to -14 LUFS raises the noise by 17 dB too. About 8 dB of headroom over the room floor and at most 18 dB of reduction help protect quiet speech.
- A gentle expander can lower noisy pauses by 6–10 dB while leaving some room tone. A light de-esser or click removal can soften sharp consonants and mouth clicks without a lisp. A subtle presence lift around 2–5 kHz belongs after noise reduction.
- Echo, wind and changing background noise may benefit from voice cleanup blended with the original, often about two thirds cleaned. Very quiet recordings below about -24 LUFS may need a lift toward normal speech level for that treatment.

At -14 LUFS, good targets where the recording allows are a room floor around -62 dBFS or lower, hiss around -65 dBFS or lower and at least 50 dB between speech and noise. Natural speech matters more than the numbers.
