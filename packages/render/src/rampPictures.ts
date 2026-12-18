/**
 * Which pictures of a recording are on the frames of a section while its clip's speed changes. The plan asks for them by their own
 * times, so it has to put them where the FFmpeg graph does (`videoForMedia` in graph.ts).
 */
import { mediaSourceWindow, speedRampSlices, type MediaClip } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import type { Placement } from "./graphTransform.js";
import { clipFade, micros, moved, pictureAfter, type PictureTimes, type Shown } from "./pictureTimes.js";

/** Whether a clip's speed changes while it plays. A frozen one shows one picture, whatever its speed. */
export const ramps = (clip: Pick<MediaClip, "freezeFrame" | "speedKeyframes">) => !clip.freezeFrame && !!clip.speedKeyframes?.length;

/** When the clip shows a time of its recording, counted from the section's start (`speedRampPtsExpr`), with the numbers as FFmpeg reads them. */
function rampTime(clip: MediaClip, p: Placement) {
  const slices = speedRampSlices(clip, p.local0, p.vis), read = (value: number) => Number(fnum(value));
  if (slices.length === 1) {
    const speed = read(slices[0]!.speed);
    return (time: number) => time / speed;
  }
  const parts = slices.map(({ srcStart, srcEnd, outStart, outEnd }) =>
    ({ from: read(srcStart), to: read(srcEnd), start: read(outStart), slope: read((outEnd - outStart) / Math.max(1e-9, srcEnd - srcStart)) }));
  return (time: number) => {
    const { from, start, slope } = parts.find(({ to }) => time < to) ?? parts.at(-1)!;
    return start + (time - from) * slope;
  };
}

/** The pictures on a section's frames. The clip goes onto the canvas's frames before anything else is done to it. FFmpeg works in whole
 * ticks and rounds at every step, and so does this. */
export function rampedPictures(times: PictureTimes, clip: MediaClip, p: Placement, opts: {
  fps: number;
  /** Where the section's last frame of the clip ends. */
  last: number;
  /** Where reading starts in the file. */
  from: number;
  /** The clip time in which its effects run (`videoClockStart`). */
  localStart: number;
  /** The clip moves as well (`usesCanvasStage`). */
  moves: boolean;
}): Shown | undefined {
  const { scale, ticks } = times, { fps, last } = opts, tick = 1 / scale, perSecond = micros(fps);
  const start = pictureAfter(times, opts.from), fade = clipFade(clip, p, perSecond, 1_000_000n);
  if (!start || !fade) return;
  const first = start.picture, origin = ticks[first]!, read = moved(micros(mediaSourceWindow(clip, p.local0, p.vis).duration), BigInt(scale), 1_000_000n);
  let end = first;
  while (end < ticks.length - 1 && ticks[end]! - origin < read) end++;
  if (end === first) return;
  // A clip starts with its first picture. The pictures of one that moves keep their own times, and the first is there until the second.
  const zero = opts.moves ? start.seek : origin, at = rampTime(clip, p), whole = Math.floor(p.pos * fps + .001);
  const frame = (picture: number, up = false) =>
    whole + moved(Math.trunc(at((ticks[picture]! - zero) * tick) / tick), perSecond, BigInt(scale) * 1_000_000n, up);
  // The last one ends with the clip, unless that is over within half a frame.
  const length = moved(micros(p.vis), perSecond, 1_000_000_000_000n), drawn = Math.min(frame(end, true), length ? whole + length : Infinity);
  const shown: Shown = { pictures: new Int32Array(last).fill(-1), faded: new Float64Array(last), end: drawn };
  const before = Math.floor(Number(fnum(opts.localStart)) * Number(perSecond) / 1e6 + .001) - whole;
  for (let i = Math.max(0, whole), picture = first; i < Math.min(last, drawn); i++) {
    while (picture + 1 < end && frame(picture + 1) <= i) picture++;
    shown.pictures[i] = picture;
    shown.faded[i] = fade(i + before);
  }
  return shown;
}
