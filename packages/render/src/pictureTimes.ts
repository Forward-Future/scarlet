/**
 * When a recording shows each of its pictures. Phones and screen recorders write one when they have it, not on an even clock, and FFmpeg
 * decides by those times which picture is on a frame of the video. The plan has to decide the same before anything is decoded.
 */
import { open, stat } from "node:fs/promises";
import { mediaSourceWindow, type MediaAsset, type MediaClip } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import { FRAME_SLACK, needsTrimTail, wholeFrameShift, type Placement } from "./graphTransform.js";
import type { ProbeResult } from "./probe.js";

/** An index of several hours. */
const MAX_INDEX = 64 * 1024 * 1024;

export interface PictureTimes {
  /** Ticks a second. */
  scale: number;
  /** When each picture is shown, in ticks from the start of the file. After the last one comes its end. */
  ticks: Float64Array;
}

/** The boxes of one kind, without their headers. */
function boxes(data: Buffer, type: string) {
  const found: Buffer[] = [];
  for (let at = 0; at + 8 <= data.length;) {
    const size = data.readUInt32BE(at);
    if (size < 8 || at + size > data.length) throw new RangeError("A box ends outside its own box.");
    if (data.toString("latin1", at + 4, at + 8) === type) found.push(data.subarray(at + 8, at + size));
    at += size;
  }
  return found;
}

/** The movie's index, which FFmpeg writes last and a camera may write first. */
async function readIndex(path: string) {
  const file = await open(path);
  try {
    const { size } = await file.stat(), head = Buffer.alloc(16);
    for (let at = 0; at + 8 <= size;) {
      await file.read(head, 0, 16, at);
      const first = head.readUInt32BE(0), length = first === 1 ? Number(head.readBigUInt64BE(8)) : first || size - at;
      if (length < 8 || at + length > size) return;
      if (head.toString("latin1", 4, 8) === "moov") {
        if (first === 1 || length > MAX_INDEX) return;
        const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(length), 0, length, at);
        return bytesRead === length ? buffer.subarray(8) : undefined;
      }
      at += length;
    }
  } finally { await file.close(); }
}

/** Read the way FFmpeg does (`mov_fix_index`). Nothing for an index that leaves room for another reading. */
function parse(moov: Buffer, source: ProbeResult): PictureTimes | undefined {
  const videos = boxes(moov, "trak").filter(trak => boxes(boxes(trak, "mdia")[0]!, "hdlr")[0]!.toString("latin1", 8, 12) === "vide");
  if (videos.length !== 1 || boxes(moov, "mvex").length) return;
  const [trak] = videos, [mdia] = boxes(trak!, "mdia"), [stbl] = boxes(boxes(mdia!, "minf")[0]!, "stbl");
  const clock = (header: Buffer) => header.readUInt32BE(header[0] ? 20 : 12);
  const scale = clock(boxes(mdia!, "mdhd")[0]!), movieScale = clock(boxes(moov, "mvhd")[0]!);
  const count = boxes(stbl!, "stsz")[0]!.readUInt32BE(8);
  if (source.videoTimeBase !== `1/${scale}` || count !== source.videoFrameCount) return;
  /** One value for each stored picture. */
  const each = (table: Buffer | undefined) => {
    const values = new Float64Array(count);
    let at = 0;
    for (let i = 0; table && i < table.readUInt32BE(4); i++) values.fill(table.readInt32BE(12 + i * 8), at, at += table.readUInt32BE(8 + i * 8));
    return !table || at === count ? values : undefined;
  };
  const lengths = each(boxes(stbl!, "stts")[0]), shifts = each(boxes(stbl!, "ctts")[0]);
  if (!lengths || !shifts) return;

  // A track can wait, and then plays one stretch of what is stored.
  let wait = 0, from = -Infinity, to = Infinity;
  const [list] = boxes(boxes(trak!, "edts")[0] ?? Buffer.alloc(0), "elst");
  if (list) {
    const wide = list[0] === 1, edits = Array.from({ length: list.readUInt32BE(4) }, (_, i) => {
      const at = 8 + i * (wide ? 20 : 12);
      return wide ? { length: Number(list.readBigUInt64BE(at)), start: Number(list.readBigInt64BE(at + 8)), rate: list.readUInt32BE(at + 16) }
        : { length: list.readUInt32BE(at), start: list.readInt32BE(at + 4), rate: list.readUInt32BE(at + 8) };
    });
    const ticks = (length: number) => Math.round(length * scale / movieScale);
    if (edits[0]?.start === -1) wait = ticks(edits.shift()!.length);
    const [edit] = edits;
    if (edits.length !== 1 || edit!.start < 0 || !edit!.length || edit!.rate !== 0x10000) return;
    from = edit!.start;
    to = from + ticks(edit!.length);
  }

  const shown: { at: number; end: number }[] = [];
  let decoded = 0;
  for (let i = 0; i < count; i++) {
    const at = decoded + shifts[i]!;
    if (at >= from && at < to) shown.push({ at, end: at + lengths[i]! });
    decoded += lengths[i]!;
  }
  shown.sort((a, b) => a.at - b.at);
  // Where a stretch starts between two pictures, Apple's reader shows the one before for the rest of its time and FFmpeg starts with the next.
  if (!shown.length || (list && shown[0]!.at !== from) || shown.some(({ at }, i) => at === shown[i + 1]?.at)) return;
  const ticks = Float64Array.from([...shown.map(({ at }) => at), shown.at(-1)!.end], at => at + (list ? wait - from : 0));
  return ticks[0] === source.videoStartPts ? { scale, ticks } : undefined;
}

const cache = new Map<string, { stamp: string; times: Promise<PictureTimes | undefined> }>();

/** When a recording shows each of its pictures, from its index alone. Nothing when the index can't be read for certain. */
export async function pictureTimes(path: string, source: ProbeResult) {
  const { size, mtimeMs, ino } = await stat(path), stamp = `${size} ${mtimeMs} ${ino}`;
  let entry = cache.get(path);
  if (entry?.stamp !== stamp) {
    entry = { stamp, times: readIndex(path).then(moov => moov && parse(moov, source)).catch(() => undefined) };
    cache.delete(path);
    cache.set(path, entry);
    if (cache.size > 32) cache.delete(cache.keys().next().value!);
  }
  return entry.times;
}

/** What FFmpeg reads from a time in its arguments: whole microseconds. */
export const micros = (seconds: number) => BigInt(Math.round(Number(fnum(seconds)) * 1e6));

/** A time moved to another clock the way FFmpeg moves it (`av_rescale_q`): to the nearest tick, a half away from zero, or up. */
export function moved(ticks: number | bigint, by: bigint, per: bigint, up = false) {
  const value = BigInt(ticks) * by, spare = up ? (value > 0n ? per - 1n : 0n) : (value < 0n ? -per : per) / 2n;
  return Number((value + spare) / per);
}

/** The first picture that FFmpeg reads after seeking to a time in the file. */
export function pictureAfter({ scale, ticks }: PictureTimes, seconds: number) {
  const seek = moved(micros(seconds), BigInt(scale), 1_000_000n), pictures = ticks.length - 1;
  let low = 0, high = pictures;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ticks[middle]! < seek) low = middle + 1; else high = middle;
  }
  return low < pictures ? { seek, picture: low } : undefined;
}

/** How much of a layer its clip's fades let through, by the ticks of the clock they run on (`fade`). FFmpeg takes one of no ticks for 25 pictures. */
export function clipFade({ videoFadeIn, videoFadeOut }: MediaClip, p: Placement, by: bigint, per: bigint) {
  const ticks = (seconds: number) => moved(micros(seconds), by, per * 1_000_000n);
  const comes = ticks(videoFadeIn), goes = ticks(videoFadeOut), leaves = ticks(Math.max(0, p.clipDur - videoFadeOut));
  if ((videoFadeIn && !comes) || (videoFadeOut && !goes)) return;
  const part = (at: number, length: number) => length ? Math.max(0, Math.min(1, at / length)) : 1;
  return (at: number) => part(at, comes) * (goes ? 1 - part(at - leaves, goes) : 1);
}

export interface Shown {
  /** The picture on each frame of the section, or -1 where FFmpeg draws none. */
  pictures: Int32Array;
  /** How much of the layer the clip's fades let through there. */
  faded: Float64Array;
  /** From this frame on the layer is the finished one before it once more, in its pose and its fade. */
  end: number;
}

/**
 * Which pictures of a recording the FFmpeg graph puts on the frames of a section (`videoForMedia` in graph.ts, for a clip that fills its
 * frames and has no picture clock). It works in whole ticks and rounds at every step, and so does this.
 */
export function shownPictures(times: PictureTimes, clip: MediaClip, asset: MediaAsset, p: Placement, opts: {
  fps: number;
  /** Where the section's last frame of the clip ends. */
  last: number;
  /** Where reading starts, in the recording and in the file that is read, whose clock can start a little apart. */
  from: number; fileFrom: number;
  /** When the recording shows its first picture. */
  opening: number;
  /** The clip time in which its effects run (`videoClockStart`). */
  localStart: number;
  /** Set when the clip is drawn on the canvas's frames (`usesCanvasStage`): the frame it starts on. */
  canvasStart?: number;
  /** Another filter puts the layer together, and lets go of its last picture at once. */
  merged: boolean;
  /** One frame is drawn on its own. */
  single: boolean;
  /** Set for a clip frozen on its first picture: the frame it starts on. */
  frozenAt?: number;
}): Shown | undefined {
  const { scale, ticks } = times, { fps, last, from, localStart, canvasStart, single, frozenAt } = opts, tick = 1 / scale;
  const start = pictureAfter(times, opts.fileFrom);
  if (!start) return;
  const first = start.picture, origin = ticks[first]!, speed = Number(fnum(clip.speed)), perSecond = micros(fps);
  // A still layer fades by the time of each picture, before it goes onto the canvas's frames. One on the canvas's frames fades by those,
  // and so does a frozen one, which is repeated on them, but for the only picture of a still layer.
  const fine = frozenAt === undefined ? single || canvasStart === undefined : single && canvasStart === undefined;
  const [by, per] = fine ? [BigInt(scale), 1n] : [perSecond, 1_000_000n];
  const fade = clipFade(clip, p, by, per);
  if (!fade) return;
  const shown: Shown = { pictures: new Int32Array(last).fill(-1), faded: new Float64Array(last), end: last };
  if (single || frozenAt !== undefined) {
    const into = Number(fnum(localStart)) * (fine ? scale : Number(perSecond) / 1e6), before = frozenAt === undefined ? Math.trunc(into) : Math.round(into);
    shown.pictures.fill(first);
    for (let i = 0; i < last; i++) shown.faded[i] = fade(before + (fine ? 0 : i - frozenAt!));
    return shown;
  }
  const span = (seconds: number) => moved(micros(seconds), BigInt(scale), 1_000_000n);
  const window = mediaSourceWindow(clip, p.local0, p.vis), read = span(window.duration), kept = span(p.vis * clip.speed);
  // Between two pictures the trim counts from the seek, or it would run on into the next shot.
  const rate = asset.fps ?? fps, bySeek = !opts.opening && from > 0 && window.duration > 1.5 / rate && Math.abs(from * rate - Math.round(from * rate)) > 1e-4;
  const base = bySeek ? start.seek : origin;
  let end = first;
  while (end < ticks.length - 1 && ticks[end]! - origin < read && ticks[end]! - base < kept) end++;
  if (end === first) return;

  const inClip = (at: number) => Math.trunc((at - origin) / speed + (canvasStart === undefined ? Number(fnum(localStart)) / tick : 0));
  const shift = canvasStart === undefined ? p.pos - localStart : 0;
  const whole = canvasStart ?? wholeFrameShift(clip, asset, p, fps);
  const second = BigInt(scale) * 1_000_000n;
  const frame = (at: number, up = false) => whole !== undefined ? moved(at, perSecond, second, up) + whole
    : moved(Math.trunc(at + Math.sign(shift) * (Number(fnum(Math.abs(shift))) / tick)), perSecond, second, up);
  // The first picture that was trimmed off, or the end of the file, ends the last one that wasn't.
  const spare = (canvasStart === undefined && whole !== undefined && whole < (p.pos - FRAME_SLACK) * fps ? 1 : 0) + (needsTrimTail(clip, asset, p, window, fps) ? 2 : 0);
  const drawn = frame(inClip(ticks[end]!), true), stop = Math.min(last, drawn + spare);
  if (opts.merged && Math.min(last, frame(inClip(ticks[end - 1]!) + 1, true) + spare) < stop) return;

  const before = canvasStart === undefined ? 0 : Math.floor(Number(fnum(localStart)) * Number(perSecond) / 1e6 + .001) - canvasStart;
  shown.end = drawn;
  for (let i = Math.max(0, frame(inClip(origin))), picture = first; i < stop; i++) {
    const own = Math.min(i, drawn - 1);
    while (picture + 1 < end && frame(inClip(ticks[picture + 1]!)) <= own) picture++;
    shown.pictures[i] = picture;
    shown.faded[i] = fade(canvasStart === undefined ? inClip(ticks[picture]!) : own + before);
  }
  return shown;
}
