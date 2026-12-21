---
name: even-levels
description: Even out the sound so every voice sits at one steady level, nothing jumps out or drops away, and the finished video hits the loudness the platform expects.
category: Sound
read-before: compressor, loudnorm
---

# Even out the levels

A viewer should never reach for the volume. Every speaker and every recording sits at the same level, a laugh or a raised voice doesn't jump out, a quiet line doesn't get lost, and the whole video plays as loud as the other videos around it on the platform.

## Voices first

- **Recordings against each other.** Match each recording's speech level to the others, so a cut from one microphone or one day to another doesn't change how loud the speaker is. Set a recording's level once for all of its clips.
- **Within a recording.** A gentle compressor on the voice evens out the rise and fall without flattening it: about 2 to 3 to 1, taking a few dB off only the loudest words, as a guide, not a rule. Set `thresholdDb` above the normal speaking level (catching peaks rather than compressing average speech): setting the threshold below normal speech pushes the voice down without lowering the noise floor, shrinking SNR and forcing `loudnorm` to boost background hiss even further. A shout should still feel louder than a whisper, just not painfully so.
- Level a recording as a whole rather than clip by clip, so the speaker's own rise and fall survives the cuts.
- Where one line is plainly too quiet or too loud after that, lift or lower just that line and ease in and out of it.

## Then the whole mix

- Music and sound effects sit under the voice. Music under speech dips while someone talks and comes back up where nobody does.
- The finished video's loudness is what the platform hears, so measure the mix, not the sources. Unless the editor or the brief names another, aim for:
  - online video, such as YouTube, Instagram or TikTok: about -14 LUFS integrated;
  - podcasts: about -16 LUFS;
  - broadcast: -23 or -24 LUFS, as the broadcaster asks.
- Keep the loudest peaks at -1 dBTP or lower. Catch the few moments that go over with a master limiter (`setTimeline` `audioEffects`) across the final combined mix rather than turning the whole video down.

## Check it

Hear the loudest and quietest moments, and check each cut between recordings. Use `mix_loudness` to check the finished mix against the intended loudness and peak. On a quiet mic, a boost of 10 dB or more can bring room hiss back. Check the leveled voice in a passage with pauses and no music. If the noise distracts, revisit the mic cleanup.
