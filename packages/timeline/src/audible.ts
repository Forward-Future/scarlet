/** Sound a clip plays, shared by the edits that move sound between tracks: crossfades, split edits and picture sync. */
import type { MediaClip, Track } from "./timelineSchema.js";

/** Effects that change only sound. Any other effect changes the picture. */
export const SOUND_EFFECTS: ReadonlySet<string> = new Set(["denoise", "deesser", "declick", "pan", "reverb", "expander", "eq", "highpass", "lowpass", "compressor", "limiter", "loudnorm", "voiceCleanup"]);

/** A media clip and the track it sits on. */
export type Placed = { clip: MediaClip; track: Track };

/** Whether a clip is heard: it is on, its volume is up, and its track plays sound and isn't muted. */
export const plays = (track: Track, clip: MediaClip) => !track.muted && track.kind !== "caption" && clip.enabled && !clip.freezeFrame && clip.volume > 0;
