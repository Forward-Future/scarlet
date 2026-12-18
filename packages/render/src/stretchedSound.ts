/**
 * Sound played at another speed, in the sections that playback and a long export are joined from.
 * The stretcher (`atempo`) lays its waves out from the first sample it is given, so two parts of a clip that each start
 * it at their own first sample play waves that don't meet, which clicks. A part is stretched in blocks instead, which
 * begin at the same places in the recording whichever part plays them. Each is read from the file by itself, since a
 * decoder can fill in noise of its own (AC-3, AAC at a low bitrate) that depends on where it started. A clip that is
 * whole in its section, and sound made in one piece, are stretched in one go.
 */
import { sourceOffsetAt, speedAt, speedRampSlices } from "@scarlet/timeline";
import type { MediaClip, SpeedRampSlice } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import type { Placement } from "./graphTransform.js";

/**
 * Blocks begin where the recording's clock crosses whole multiples of 4 s, as sections of playback do
 * (`planPlaybackSegments`), so a cut leaves the blocks after it as they were. The 4 s double or halve with the speed,
 * which makes a block 2 to 4 s long as played.
 */
const BLOCK = 4;
/** They begin this much sooner, so a section, which begins on the frame nearest to one, needs no other block before it. */
const EARLY = 0.05;
/** The shortest block left at either end of a clip. */
const SHORTEST = 0.25;
/** How far ahead of what it plays the stretcher looks for a wave that fits, in seconds of source at up to normal speed. */
export const STRETCH_LOOKAHEAD = 0.08;
/** How long two stretches overlap where they meet, in seconds. */
export const STRETCH_JOIN = 0.005;

/** One read of the source, in seconds of it, and what is stretched from it. */
export interface StretchedRead {
  start: number;
  duration: number;
  /** Their source times count from the start of the read, their output times from the start of the clip. */
  slices: SpeedRampSlice[];
  /** Samples stretched past the last slice, to overlap the next read or for an effect that plays the sound late. */
  tail: number;
}

/** Whether any of a ramp is played at another speed than the recording's. */
export function usesRampAudio(clip: Pick<MediaClip, "speedKeyframes">) {
  return !!clip.speedKeyframes?.some(k => k.speed !== 1);
}

/** Whether a clip's sound is played at another speed anywhere. */
export const isStretched = (clip: MediaClip) => clip.speedKeyframes?.length ? usesRampAudio(clip) : Number(fnum(clip.speed ?? 1)) !== 1;

/**
 * A slice's speed as the stretcher is given it. A ramp's is worked out from where the clip ends, so past its last
 * keyframe normal speed comes out at 1 for one clip and a hair off for another, which would be stretched.
 */
const givenSpeed = (speed: number) => Number(fnum(speed));

/** Where the second block of a stretch at one speed begins, and how far apart they are from there on, in seconds of the clip. */
function blockGrid(clip: MediaClip, slice: Pick<SpeedRampSlice, "speed" | "srcStart" | "outStart">) {
  const every = BLOCK * 2 ** Math.floor(Math.log2(givenSpeed(slice.speed))) / slice.speed;
  const clock = (clip.reverse ? slice.srcStart - clip.sourceOut : slice.srcStart + clip.sourceIn) / slice.speed;
  return { second: slice.outStart + Math.ceil((clock + EARLY + SHORTEST) / every) * every - clock - EARLY, every };
}

/** A clip's sound in the slices it is stretched in, the same for every part of it, and the read each belongs to. */
function clipSlices(clip: MediaClip, clipDur: number) {
  const slices = speedRampSlices(clip, 0, clipDur).flatMap(slice => {
    const { second, every } = blockGrid(clip, slice);
    const starts = [slice.outStart];
    for (let t = second; t <= slice.outEnd - SHORTEST; t = second + every * (starts.length - 1)) starts.push(t);
    const source = (t: number) => slice.srcStart + (t - slice.outStart) * slice.speed;
    return starts.map((outStart, i) => {
      const outEnd = starts[i + 1] ?? slice.outEnd;
      return { speed: givenSpeed(slice.speed), outStart, outEnd, srcStart: source(outStart), srcEnd: source(outEnd) };
    });
  });
  // A block has a read of its own. The steps of a ramp, a few hundredths of a second each, share one.
  const isBlock = (s: SpeedRampSlice) => s.outEnd - s.outStart >= SHORTEST;
  let read = 0, from = 0;
  return slices.map((slice, i) => {
    if (i && (isBlock(slice) || isBlock(slices[i - 1]!) || slice.outEnd - from > BLOCK)) { read++; from = slice.outStart; }
    return { ...slice, read };
  });
}

/**
 * What `p`, a part of a stretched clip, sounds like besides the source it plays: where in the clip it is, while that
 * places its first block, and how much of the clip is left after it.
 */
export function stretchedPart(clip: MediaClip, p: Placement, sampleRate: number): unknown[] {
  const at = (seconds: number) => Math.round(seconds * sampleRate);
  const end = p.local0 + p.vis, left = at(p.clipDur) - at(end);
  // An end further off than what the stretcher hears after the part changes nothing. Backwards, that is all of its block.
  const near = Math.min(left, at(clip.reverse ? 2 * BLOCK : 2));
  const ramp = clip.speedKeyframes;
  if (ramp?.length) {
    // The steps of a ramp are counted from one keyframe to the next, or to the end of a clip that ends inside it.
    const cut = ramp.some(k => k.time > p.clipDur) && !ramp.some(k => k.time > end && k.time <= p.clipDur);
    return [fnum(p.local0), cut ? fnum(p.clipDur) : near];
  }
  const { second } = blockGrid(clip, { speed: clip.speed, srcStart: 0, outStart: 0 });
  const later = second <= p.clipDur - SHORTEST && at(second) + at(STRETCH_JOIN) <= at(p.local0);
  return [later ? null : fnum(p.local0), near];
}

/**
 * The reads that `p`, a part of a stretched clip, is made from, and which of the samples they join up to are its own:
 * `samples` after `skip`. An effect that plays the sound `late` seconds late is given that much more.
 */
export function stretchedReads(clip: MediaClip, p: Placement, late: number, sampleRate: number): { reads: StretchedRead[]; skip: number; samples: number } {
  const at = (seconds: number) => Math.round(seconds * sampleRate);
  const length = (s: SpeedRampSlice) => at(s.outEnd) - at(s.outStart);
  const join = at(STRETCH_JOIN), delay = at(late);
  const start = at(p.local0), end = at(p.local0 + p.vis) + delay;
  const slices = clipSlices(clip, p.clipDur).filter(s => length(s) > 0);
  // A slice opens while the one before it still fades out, so a part that starts there needs both.
  const first = Math.max(0, slices.findLastIndex(s => at(s.outStart) + join <= start));
  const last = slices.findLastIndex(s => at(s.outStart) < end);
  const reads: StretchedRead[] = [];
  for (let i = first; i <= last;) {
    const from = i, { read } = slices[i]!;
    while (i <= last && slices[i]!.read === read) i++;
    const block = slices.filter(s => s.read === read), played = slices.slice(from, i), head = block[0]!.srcStart;
    if (i > last) {
      // Past the end of the part, only the overlap at the start of its last slice is still played.
      const s = played.pop()!;
      played.push({ ...s, outEnd: Math.min(at(s.outEnd), Math.max(end, at(s.outStart) + join)) / sampleRate });
    }
    // The source is read on past a slice, for the stretcher to find a wave that fits at its end, but not past the
    // clip's chosen edge, except by an effect that plays late.
    const needed = (s: SpeedRampSlice) => at(s.srcStart - head) + Math.ceil((length(s) + join + delay) * s.speed + sampleRate * STRETCH_LOOKAHEAD * Math.max(1, s.speed));
    const edge = at(sourceOffsetAt(clip, p.clipDur) + late * speedAt(clip, p.clipDur) - head);
    // Backwards, the file is read up to where the sound begins: all of the block, so its decoder always starts in one place.
    const begins = at(clip.reverse ? clip.sourceOut - head : clip.sourceIn + head);
    const count = Math.min(edge, clip.reverse ? begins : Infinity, Math.max(...(clip.reverse ? block : played).map(needed)));
    reads.push({
      start: (clip.reverse ? begins - count : begins) / sampleRate, duration: count / sampleRate,
      slices: played.map(s => ({ ...s, srcStart: s.srcStart - head, srcEnd: s.srcEnd - head })),
      tail: i <= last ? Math.min(join, length(slices[i - 1]!), length(slices[i]!)) : Math.max(0, end - at(p.clipDur)),
    });
  }
  return { reads, skip: start - at(slices[first]!.outStart), samples: end - start };
}
