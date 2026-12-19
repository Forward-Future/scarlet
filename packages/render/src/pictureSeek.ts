/**
 * The picture on screen at a moment of a recording. A seek gives the pictures that start at or after the moment, and
 * this one started before it. A screen recorder writes no picture until the screen changes, so it can be minutes older,
 * and a file without an index is read from the next key picture on. So the key picture to read from is looked up, and
 * the graph drops or holds what comes before the moment.
 */
import { open, stat } from "node:fs/promises";
import type { MediaAsset, SourceWindow, TimeRange } from "@scarlet/timeline";
import { LOCAL_MEDIA_INPUT, ffSeconds, fnum, forgetsRate, logReason, logRender, resolveFfprobe, runCapture } from "./exec.js";
import { seekInput } from "./matroskaSeek.js";
import { rangeInput } from "./mediaInput.js";
import { isPictureRate, parseRate, probeMedia, type FfprobeOutput, type ProbeResult } from "./probe.js";
import { shareAudio, type SharedAudio } from "./sharedAudio.js";
import { NO_INDEX, countsFrom, type StreamStart } from "./streamStart.js";

export { NO_INDEX };

const MATROSKA = /\.(mkv|webm)$/i;

/** Files that state the rate their recorder promised, and take its pictures as they come. A movie counts them. FFmpeg
 * can't look up pictures in an .flv, which does the same. */
export const promisesRate = (file: string): boolean => MATROSKA.test(file) || /\.(wmv|asf|avi)$/i.test(file) || NO_INDEX.test(file);

/**
 * A camera's picture can start a moment after its sound, or end a moment before it: by a packet of sound, a picture, or
 * what was not written yet when it stopped. Up to this many seconds its first or its last picture is held over that
 * moment. Beyond it the file really has no picture there, and what is under the clip shows.
 */
export const PICTURE_EDGE = 0.25;

/** A file can round its pictures' times to a millisecond. */
export const ROUNDED = 0.001;

/** FFmpeg takes a stream that writes nothing for over ten seconds for one whose clock broke, and closes the gap. Every
 * read from a key picture asks for moments on the file's own clock, so there the gap stays. */
export const OWN_CLOCK = ["-dts_delta_threshold", "1000000"];

/** A picture that stays up for longer than this many seconds has to be held. */
const AT_ONCE = 0.05;

/** A picture that comes before this much of the time promised for one says that the rate isn't the recording's own. */
const SOON = 0.75;

const videoStream = (probe: ProbeResult | undefined) =>
  (probe?.raw as FfprobeOutput | undefined)?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);

/** The rate a file gives for its pictures, whatever they come to on average. */
export const declaredRate = (probe: ProbeResult): number => parseRate(videoStream(probe)?.r_frame_rate);

/** Whether a rate is one that a recorder is set to. Pictures that come unevenly average an odd number of them a second.
 * Files round it: 59.94 is 19001/317 in Matroska. */
export const isSetRate = (rate: number): boolean => isPictureRate(rate) && [rate, rate * 1.001].some(n => Math.abs(n / Math.round(n) - 1) <= 2e-6);

/** The rate that one stands for that a file or its average is a hair from: the project's, or the one that the recorder was
 * set to. At twice the project's, every other picture comes half way between two frames, and all of those would seem to
 * come before the middle. */
export function exactRate(rate: number, fps: number): number {
  return [fps, Math.round(rate), Math.round(rate * 1.001) / 1.001].find(exact => Math.abs(rate / exact - 1) <= 1e-6) ?? rate;
}

/** Whether the record of a recording says that its pictures come at a steady rate. An odd rate in Matroska is what they came
 * to on average in the movie that was copied into it. */
export const hasSteadyRate = (asset: Pick<MediaAsset, "path" | "previewClock">): boolean => {
  const rate = parseRate(asset.previewClock?.frameRate);
  return isPictureRate(rate) && (isSetRate(rate) || !MATROSKA.test(asset.path));
};

/** Whether a recording's pictures come when they come, as a screen recorder's and many a phone's do. The Mac's own
 * compositor leaves these files to FFmpeg. */
export function isUneven(probe: ProbeResult | undefined): boolean {
  const average = parseRate(videoStream(probe)?.avg_frame_rate);
  return !!probe?.hasVideo && (!isPictureRate(average) || Math.abs(declaredRate(probe) - average) >= .001);
}

/** The boxes of one type inside a movie's box, without their headers. */
function* boxes(data: Buffer, type: string): Generator<Buffer> {
  for (let at = 0; at + 8 <= data.length;) {
    const size = data.readUInt32BE(at);
    if (size < 8) return;
    if (data.toString("latin1", at + 4, at + 8) === type) yield data.subarray(at + 8, at + size);
    at += size;
  }
}
const box = (data: Buffer | undefined, ...types: string[]) => types.reduce((inside: Buffer | undefined, type) => inside && boxes(inside, type).next().value, data);

/** When a movie's pictures show, in seconds. */
interface PictureTimes {
  /** The longest that any of them stays up, and that the last one does. */
  longest: number;
  last: number;
  /** The farthest that any is from a beat of `rate`. */
  off: number;
  /** When the last one comes that is on the beat after another, from the first that is shown on, and the longest that
   * any up to there comes after another. */
  onTime: number;
  gap: number;
}

/** When a movie's pictures show, from its own index, or undefined where that doesn't say. */
async function pictureTimes(probe: ProbeResult, rate: number): Promise<PictureTimes | undefined> {
  const file = await open(probe.path, "r"), count = probe.videoFrameCount ?? 0;
  let movie: Buffer | undefined;
  try {
    const { size } = await file.stat(), head = Buffer.alloc(16);
    // The smallest picture takes a few bytes. A damaged index can count millions that aren't there.
    if (!count || count > size / 4) return;
    for (let at = 0; !movie && at + 16 <= size;) {
      await file.read(head, 0, 16, at);
      const short = head.readUInt32BE(0), length = short === 1 ? Number(head.readBigUInt64BE(8)) : short || size - at;
      if (length < 8 || length > size - at) return;
      if (head.toString("latin1", 4, 8) === "moov") movie = (await file.read(Buffer.alloc(length - 8), 0, length - 8, at + 8)).buffer;
      at += length;
    }
  } finally { await file.close(); }
  const track = movie && [...boxes(movie, "trak")].find(trak => box(trak, "mdia", "hdlr")?.toString("latin1", 8, 12) === "vide");
  const clock = box(track, "mdia", "mdhd"), table = box(track, "mdia", "minf", "stbl"), lengths = box(table, "stts"), delays = box(table, "ctts");
  // One edit places the whole take, after an empty one when it starts late. It can begin after the first pictures.
  const edits = box(track, "edts", "elst"), [row, start] = edits?.[0] ? [20, 20] : [12, 12];
  const late = edits?.readInt32BE(edits[0] ? 16 : 12) === -1 ? 1 : 0, from = edits?.readInt32BE(start + late * row) ?? 0;
  if (!clock || !lengths || probe.videoStreamCount !== 1 || (edits?.readUInt32BE(4) ?? 0) > 1 + late) return;
  const times = new Float64Array(count);
  let i = 0, stored = 0;
  for (let at = 8; at + 8 <= lengths.length; at += 8) {
    const length = lengths.readUInt32BE(at + 4);
    let n = lengths.readUInt32BE(at);
    if (n > count - i) return;
    for (; n > 0; n--, stored += length) times[i++] = stored;
  }
  if (i !== count) return;
  i = 0;
  for (let at = 8; delays && at + 8 <= delays.length; at += 8) {
    for (let n = Math.min(count - i, delays.readUInt32BE(at)); n > 0; n--) times[i++]! += delays.readInt32BE(at + 4);
  }
  times.sort();
  const scale = clock.readUInt32BE(clock[0] ? 20 : 12), first = times.find(time => time >= from)!;
  const last = probe.duration - (probe.videoStart ?? 0) - (times.at(-1)! - first) / scale, found = { longest: last, last, off: 0, onTime: 0, gap: 0 };
  let waited = 0;
  times.forEach((time, i) => {
    const wait = i ? (time - times[i - 1]!) / scale : 0, beat = (time - first) / scale * rate;
    found.longest = Math.max(found.longest, wait);
    if (time > first) waited = Math.max(waited, wait);
    if (time > first && wait * rate < 1.5) { found.onTime = (time - first) / scale; found.gap = waited; }
    if (time >= first) found.off = Math.max(found.off, Math.abs(beat - Math.round(beat)) / rate);
  });
  return found;
}

/** What a movie's index says is asked for once a file. */
async function indexOf(probe: ProbeResult, rate: number, signal?: AbortSignal): Promise<PictureTimes | undefined> {
  const bytes = await fileKey(probe.path), key = JSON.stringify([bytes, rate]), known = indexes.get(key);
  signal?.throwIfAborted();
  if (!bytes || known) return known?.times;
  const times = await pictureTimes(probe, rate).catch(() => undefined);
  remember(indexes, key, { times });
  return times;
}

/** These round every picture's time to a millisecond. */
const MILLISECONDS = /\.(mkv|webm|wmv|asf)$/i;

/** Whether the pictures of a recording all come on a beat of its rate, give or take a missing one, in the file that is
 * read for it: its own (`path`) or a preview copy, which keeps the times it had. The last one can come later still. If
 * so, whether they are `rounded`, so that a read from the moment of one can begin with the next, and until when there is
 * one for every beat at the end (`end`), as far as the file says. Whether a file that promises a steady rate keeps to it
 * is asked apart (`breaksRate`). */
export async function beatOf(path: string, read: ProbeResult | undefined, rate: number, opts: ReadOptions = {}): Promise<{ rounded: boolean; end?: number } | undefined> {
  if (MILLISECONDS.test(path)) return { rounded: true };
  if (!read?.hasVideo || !isPictureRate(rate) || !/\bmp4\b/.test(read.formatName ?? "")) return;
  const times = await indexOf(read, rate, opts.signal);
  return times && times.off <= ROUNDED && times.gap * rate <= 2.1 && times.last <= PICTURE_EDGE
    ? { rounded: times.off > 1e-6, end: (read.videoStart ?? 0) + times.onTime + 1 / rate } : undefined;
}

/**
 * Whether a project at `fps` shows a recording picture for picture. Each of a camera's recordings averages a hair more or
 * less than the rate that all their pictures come at, and a project made for one of them runs at that one's average. The
 * nearest two rates that a project can otherwise have are a thousandth apart.
 */
export const sameRate = (rate: number, fps: number): boolean => Math.abs(rate / fps - 1) < 5e-5;

/** How a recording's pictures are counted. */
export interface PictureCount {
  /** Its record, with the clock to count them by. */
  asset: MediaAsset;
  /** The rate they come at in a file that has no clock on record. */
  own?: number;
  /** From when on it has no picture for every beat, if it goes on after that. */
  end?: number;
}

/**
 * How a recording's pictures are counted in a project that runs at `fps`. A movie whose last picture came late, or
 * stays up for longer than the others, averages a hair under its own rate. So it has no clock on record, and the rate
 * there isn't the one that its pictures come at. That one counts, except in a project made for the recording or another
 * of its camera's, which runs at an average (`sameRate`): each of its frames has a picture of its own, and `pictureAt`
 * finds it.
 *
 * A movie's first picture can come up to a millisecond after its sound. It counts as on time: from there every other
 * would seem to come just after its frame, and a pause showed the one before it.
 */
export async function counted(asset: MediaAsset, probe: ProbeResult | undefined, fps: number, opts: ReadOptions = {}): Promise<PictureCount> {
  if (asset.kind !== "video" || !asset.fps || MILLISECONDS.test(asset.path)) return { asset };
  const clock = asset.previewClock, late = clock?.videoStart ?? 0;
  if (clock) return { asset: late > 0 && late <= ROUNDED && /\.(mp4|mov|m4v)$/i.test(asset.path) && hasSteadyRate(asset)
    ? { ...asset, previewClock: { ...clock, startPts: 0, videoStart: 0 } } : asset };
  if (!probe || probe.previewClock) return { asset };
  const own = declaredRate(probe), first = probe.videoStart ?? 0;
  const beat = Math.abs(own / asset.fps - 1) > 0.01 ? undefined : await beatOf(asset.path, probe, own, opts);
  if (!beat) return { asset };
  const rate = sameRate(asset.fps, fps) || sameRate(own, fps) ? fps : own;
  return { asset: { ...asset, fps: rate, previewClock: { frameRate: String(rate), startPts: 0, videoStart: Math.abs(first) <= ROUNDED ? 0 : first } },
    own, ...(beat.end! < probe.duration - ROUNDED && { end: beat.end }) };
}

/** How far a moment can be from picture `n` and count as on it, in pictures. Scarlet gives a picture's time in whole
 * milliseconds, so a cut on one can come up to half of one after it. A file rounds its rate. */
export const hair = (n: number, rate: number): number => Math.min(0.25, rate * ROUNDED / 2) + 1e-4 + n * 1e-7;

/** The number of the first picture at or after a moment of a recording that counts them at `rate` from the `first`. */
export function pictureFrom(seconds: number, first: number, rate: number): number {
  const n = (seconds - first) * rate;
  return Math.max(0, Math.ceil(n - hair(n, rate)));
}

/** The number of the one on screen at that moment, which a pause shows. */
export function pictureOn(seconds: number, first: number, rate: number): number {
  const n = (seconds - first) * rate;
  return Math.max(0, Math.floor(n + hair(n, rate)));
}

/** Where picture `n` is in the file of a recording that counts them at `rate` from the `first`: at the nearest one that
 * comes at the file's `own` rate. A read starts a quarter of a picture `early`, whichever way the file rounded its time. */
export const pictureAt = (n: number, rate: number, own: number, first: number, early = 0.25): number =>
  Math.max(0, first + (Math.round(n / rate * own) - early) / own);

/**
 * Whether a recording can leave one picture up for so long, in a stretch of it, that a shot can't open on the next.
 * An uneven one is taken to, unless it is a movie whose index says otherwise: a phone's pictures come soon enough for
 * the reads that steady footage gets. One that promises a steady rate (`promisesRate`) is asked for that stretch.
 */
export async function standsStill(probe: ProbeResult | undefined, win: Pick<SourceWindow, "start" | "end">, opts: ReadOptions = {}): Promise<boolean> {
  if (!isUneven(probe)) return !!probe?.hasVideo && promisesRate(probe.path) && breaksRate(probe, probe.fps, win, opts);
  if (!/\bmp4\b/.test(probe!.formatName ?? "")) return true;
  return !(((await indexOf(probe!, declaredRate(probe!), opts.signal))?.longest ?? Infinity) <= AT_ONCE);
}

/** Whether a recording's pictures come otherwise, in a stretch of a file, than the rate that the recording promises. Only
 * the packets tell. They are looked at a few seconds at a time, and what they said is remembered for the cuts and the
 * sections beside this one. A steady movie, such as a short copy of the recording, tells by its own rate. */
export async function breaksRate(probe: ProbeResult, rate: number, win: Pick<SourceWindow, "start" | "end">, opts: ReadOptions = {}): Promise<boolean> {
  if (!promisesRate(probe.path) && !isUneven(probe)) return probe.fps * SOON > rate;
  const bytes = await fileKey(probe.path), bin = resolveFfprobe(opts.ffprobePath);
  opts.signal?.throwIfAborted();
  // The stretch that a held frame comes from has no length.
  const { start } = win, end = Math.max(win.end, start + ROUNDED);
  const seconds = 4 * 2 ** Math.max(0, Math.ceil(Math.log2((end - start) / 8)));
  const parts = Array.from({ length: Math.ceil(end / seconds) - Math.floor(start / seconds) }, (_, i) => Math.floor(start / seconds) + i);
  if (!bytes) return false;
  try {
    const found = await Promise.all(parts.map(async part => {
      const key = JSON.stringify([bin, bytes, rate, seconds, part]);
      return pauses.get(key) ?? await shareAudio(looks, key, opts.signal, async stop => {
        const answer = await unpromised(probe, 1 / rate, part * seconds, seconds, bin, stop);
        remember(pauses, key, answer);
        return answer;
      });
    }));
    return found.flat().some(([from, next]) => Math.max(from, start) < Math.min(next, end));
  } catch (error) {
    opts.signal?.throwIfAborted();
    couldNotLook(error);
    return false;
  }
}

/** When a file breaks its promise in a stretch of it: from `picture` seconds after one until the next that is overdue, and
 * between two that come much sooner. The rate is an average then, which the file's still parts brought down. */
async function unpromised(probe: ProbeResult, picture: number, begin: number, seconds: number, bin: string, signal: AbortSignal): Promise<[number, number][]> {
  const from = Math.max(0, begin - 0.5), origin = originOf(probe);
  // Pictures are stored a little out of order, so read past the end. A seek to the start of a stream can miss its first one.
  // All but a stream say what is needed in their header.
  const { stdout } = await runCapture(bin, ["-v", "error", ...(NO_INDEX.test(probe.path) ? [] : ["-nofind_stream_info"]), "-select_streams", "v:0",
    "-read_intervals", `${from ? fnum(origin + from) : ""}%${fnum(origin + begin + seconds + 0.5)}`, "-show_entries", "packet=pts_time,dts_time", "-of", "csv=p=0",
    ...await seekInput(probe.path, from, { signal })], { signal });
  const packets = stdout.toString().split(/\s+/).filter(Boolean).map(line => line.split(",").map(time => parseFloat(time) - origin));
  // A disc's stream can give one time for several pictures, and an .avi none for those that are stored out of order. What
  // they are stored under tells of a pause as well, but can be a few pictures off.
  const told = packets.every(([shown]) => !Number.isNaN(shown));
  const times = packets.map(([shown, stored]) => told ? shown! : stored!).filter(time => !Number.isNaN(time)).sort((a, b) => a - b);
  const end = pictureEnd(probe), last = times.at(-1) ?? 0, stream = NO_INDEX.test(probe.path);
  const before = times.findLast(time => time <= begin + ROUNDED) ?? (times[0]! <= (probe.videoStart ?? 0) + ROUNDED ? times[0]! : -Infinity);
  // Nothing more can be due once a camera's stream has no picture left. A recorder only says when it wrote its last one,
  // and unless the file ends there too, that one is still on screen.
  const over = end !== undefined && end <= (stream ? Math.max(last, begin) : last) + 1.5 * picture && (stream || end >= probe.duration - PICTURE_EDGE);
  const shown = [before, ...times.filter(time => time > before), ...(over ? [] : [Infinity])];
  return shown.slice(1).flatMap((next, i): [number, number][] => {
    const held = shown[i]!, wait = next - held;
    return wait > (told ? 1.5 : 5) * picture ? [[Math.max(begin, held + picture), Math.min(begin + seconds, next)]] : told && wait > 0 && wait < SOON * picture ? [[held, next]] : [];
  });
}

/** Whether a stretch of a clip goes on to where its file's picture can have run out before its sound. */
export const nearsEnd = (asset: Pick<MediaAsset, "duration">, win: Pick<SourceWindow, "end">): boolean =>
  !!asset.duration && win.end > asset.duration - PICTURE_EDGE && win.end <= asset.duration + 1e-6;

/** When a file begins, on its own clock. One with sound can begin a moment before zero. */
const originOf = (probe: ProbeResult) => Number((probe.raw as FfprobeOutput).format?.start_time) || 0;

/** How long after a file begins it says that its picture ends. Matroska keeps the end of a track in a tag, on its own clock. */
export function pictureEnd(probe: ProbeResult | undefined): number | undefined {
  const [, h, m, s] = /^(\d+):(\d+):([\d.]+)$/.exec(videoStream(probe)?.tags?.DURATION ?? "") ?? [];
  return probe?.videoDuration ? (probe.videoStart ?? 0) + probe.videoDuration : s ? Number(h) * 3600 + Number(m) * 60 + Number(s) - originOf(probe!) : undefined;
}

/** Where a file's picture ends, when that is a moment before the file does (`PICTURE_EDGE`). */
export function earlyEnd(asset: Pick<MediaAsset, "duration">, probe: ProbeResult | undefined): number | undefined {
  const end = pictureEnd(probe);
  return end !== undefined && asset.duration && end < asset.duration - ROUNDED && end >= asset.duration - PICTURE_EDGE - ROUNDED ? end : undefined;
}

/** How long after a file begins its last picture is on screen: until the file ends, unless it is a stream that has none
 * left well before (`unpromised`). A disc's gives that end too early. */
export function showsUntil(asset: Pick<MediaAsset, "duration">, probe: ProbeResult | undefined): number {
  const { duration = Infinity } = asset, end = probe?.formatName === "mpegts" ? pictureEnd(probe) : undefined;
  return end !== undefined && end < duration - PICTURE_EDGE ? end : duration;
}

/**
 * Whether a stretch of a recording can show other pictures than it did before all this, as far as its record says. A
 * recording that leaves pictures out has no clock there and comes to an odd number of them a second. Whether the picture
 * of one with sound lasts to its end isn't on record. A `held` frame always showed the first picture.
 */
export function readsOnScreen(asset: MediaAsset, win: SourceWindow, held: boolean): boolean {
  const { previewClock: clock, fps = 0 } = asset, first = clock?.videoStart ?? 0;
  if (NO_INDEX.test(asset.path) || (clock ? !hasSteadyRate(asset) : fps > 0 && !isSetRate(fps))) return true;
  return (!held && win.start < first && first <= PICTURE_EDGE) || (asset.hasAudio !== false && nearsEnd(asset, win));
}

/** For a read that starts `lead` seconds before a moment, what a seek to the moment would have given, or the picture that
 * its file rounded to just before it. */
export const fromMoment = (lead: number, seconds: number): string[] =>
  [`trim=start=${fnum(lead - ROUNDED)}:end=${fnum(lead + seconds)}`, `setpts=PTS-round(${fnum(lead)}/TB)`];

/** Half a tick of `rate`, in seconds. A picture that comes so much later and is rounded down lands on the tick nearest to it.
 * Rounded up to that, the last one could be left out: the read can end before its tick, and then the one before it would
 * stay. Half way counts as nearer to the next tick, also where a file rounded the time. */
const halfTick = (rate: number) => fnum(0.5 / rate + Math.min(ROUNDED, 0.1 / rate));

/** How soon after a cut the next picture opens the shot, as it does on ordinary footage: about one picture of its rate. */
export const opensWithin = (rate: number): number => Math.min(AT_ONCE, Math.max(0.02, 1.2 / (isPictureRate(rate) ? rate : 30)));

/**
 * An uneven recording from a moment on, with a picture on every tick of `rate`: from a read that starts `lead` seconds
 * before it, the picture on screen then is held until the next, and the last one for all of `ticks`. A next picture
 * within `soon` seconds opens the shot, and so does one that came a small part of that before. Any other lands on a
 * whole tick, and the ones after it keep their distance to it. So a phone's early and late pictures don't skip and
 * repeat, and none is off by a frame.
 */
export function heldFrames(lead: number, seconds: number, rate: number, ticks: number, soon = 0): string[] {
  const r = fnum(rate);
  return [
    // An .avi's own clock has no half ticks.
    `trim=end=${fnum(lead + seconds)}`, "settb=AVTB",
    `setpts='st(0,T-(${fnum(lead)}));if(gte(ld(0),-${fnum(Math.max(ROUNDED, soon / 5))})*not(ld(1)),st(1,1);` +
      `st(2,if(N*lte(ld(0),${fnum(soon)}),ld(0),ld(0)-round(ld(0)*${r})/${r})));round((if(ld(1),ld(0)-ld(2),0)+${halfTick(rate)})/TB)'`,
    // One picture more says that time goes on after the last, even when that came before the moment.
    "tpad=stop_mode=clone:stop=1", `fps=${r}:start_time=0:round=down:eof_action=pass`,
    `tpad=stop_mode=clone:stop=${ticks}`, `trim=end_frame=${ticks}`, "settb=AVTB",
  ];
}

/**
 * The steps of a layer for an FFmpeg that forgets its rate at a `setpts` (`forgetsRate`). A picture held after one (`tpad`)
 * then takes no time at all: a clip ended on black, or began some pictures too far in. Each such picture gets its time
 * here, at the last rate the steps name, or at `rate`, the recording's. Before an `fps`, pictures can share a moment on
 * purpose (`heldFrames`), and it needs no more than one of them.
 */
export function timedHolds(steps: string[], rate: number): string[] {
  let known = true, each = fnum(rate);
  return steps.flatMap((step, i) => {
    if (step.startsWith("tpad=") && !known && !steps[i + 1]?.startsWith("fps=")) return [step, `setpts='if(N,PREV_OUTPTS+if(gt(PTS,PREV_INPTS),PTS-PREV_INPTS,max(1,round(1/(${each})/TB))),PTS)'`];
    for (const [, named] of step.matchAll(/\b(?:fps=(?:fps=)?([\d./]+)|setpts=)/g)) {
      known = named !== undefined;
      each = named ?? each;
    }
    return [step];
  });
}

/** A read that begins at a key picture: where `-ss` goes, and how long after the read's first moment the one asked for is. */
export interface PictureRead { from: number; lead: number }
/** What a file says of itself: when it begins, how long after that its picture does, and whether it keeps no index. */
interface FileStart extends StreamStart { stream: boolean }

interface ReadOptions { ffmpegPath?: string; ffprobePath?: string; signal?: AbortSignal }

const indexes = new Map<string, { times?: PictureTimes }>();
const pauses = new Map<string, [number, number][]>();
const looks = new Map<string, SharedAudio<[number, number][]>>();
const files = new Map<string, FileStart>();
const reads = new Map<string, PictureRead>();
const pending = new Map<string, SharedAudio<PictureRead>>();

/** What is remembered about a file is about its bytes. */
async function fileKey(file: string): Promise<string | undefined> {
  const info = await stat(file, { bigint: true }).catch(() => undefined);
  return info?.isFile() ? JSON.stringify([file, [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")]) : undefined;
}

const couldNotLook = (error: unknown) =>
  logRender(() => `[render] couldn't look up the picture on screen in a recording, so it was read from the moment itself: ${logReason(error)}`, "picture-seek");

function remember<T>(answers: Map<string, T>, key: string, answer: T) {
  answers.set(key, answer);
  if (answers.size > 256) answers.delete(answers.keys().next().value!);
}

/**
 * How to read a file for the picture on screen at `at`, seconds after the file begins. For `-noaccurate_seek`, which
 * keeps the key picture that the read lands on. Without an answer the read starts at the moment itself.
 */
export async function onScreenSeek(file: string, at: number, opts: ReadOptions = {}): Promise<PictureRead> {
  const bytes = await fileKey(file);
  opts.signal?.throwIfAborted();
  const plain = { from: Math.max(0, at), lead: 0 };
  if (!bytes || at <= 0) return plain;
  const bin = resolveFfprobe(opts.ffprobePath), key = JSON.stringify([bin, opts.ffmpegPath, bytes, fnum(at)]);
  const known = reads.get(key);
  if (known) return known;
  try {
    return await shareAudio(pending, key, opts.signal, async stop => {
      const look = () => keyPicture(file, bytes, at, bin, { ...opts, signal: stop });
      const read = await look().catch(() => { stop.throwIfAborted(); return look(); });
      remember(reads, key, read);
      return read;
    });
  } catch (error) {
    opts.signal?.throwIfAborted();
    couldNotLook(error);
    return plain;
  }
}

/**
 * A stretch of a file, for a reader that takes each picture that starts in it. `opening` goes before the reader's own
 * filters. Only a file without an index needs one, and a recording that stands still there when the reader compares
 * pictures (`compared`): it then gets those from before the stretch too, up to the one on screen as it starts. `clock`
 * is the second it starts at on the clock of a command that keeps the file's own times.
 */
export async function pictureInput(file: string, range: TimeRange, opts: ReadOptions & { clock?: number; compared?: boolean } = {}): Promise<{ input: string[]; opening: string }> {
  const still = opts.compared && await standsStill(await probeMedia(file, opts).catch(() => undefined), range, opts);
  opts.signal?.throwIfAborted();
  if (!still && !NO_INDEX.test(file)) return { input: rangeInput(file, range), opening: "" };
  const { from, lead } = await onScreenSeek(file, range.start, opts), start = opts.clock ?? lead;
  return { input: fromKey(file, from), opening: `trim=${still ? "" : `start=${fnum(start - 0.00002)}:`}end=${fnum(start + range.end - range.start)},` +
    (opts.clock === undefined ? `setpts=PTS-round(${fnum(lead)}/TB),` : "") };
}

/**
 * A stretch of a file, for a reader that takes what is on screen `rate` times a second and tells the time by counting:
 * picture i is the one i / `rate` seconds into it. `sample` picks them. Where a recording stands still, a plain seek
 * gives it the next picture first, and can count every one after that too early.
 */
export async function sampledInput(file: string, range: TimeRange, rate: number, opts: ReadOptions & { round?: "down" } = {}): Promise<{ input: string[]; sample: string; early: boolean }> {
  const sample = `fps=${rate}${opts.round ? `:round=${opts.round}` : ""}`;
  const probe = await probeMedia(file, opts).catch(() => undefined), held = await standsStill(probe, range, opts);
  opts.signal?.throwIfAborted();
  // A video that a style is learned from can be a stream under another name.
  if (!held && !NO_INDEX.test(file) && !/^mpeg/.test(probe?.formatName ?? "")) return { input: rangeInput(file, range), sample, early: false };
  const { from, lead } = await onScreenSeek(file, range.start, opts), shift = `PTS-round(${fnum(lead)}/TB)`;
  // With no picture after it, `fps` would drop the one that is up as the stretch starts. That one stays for as long as
  // the file shows it.
  const seconds = Math.max(0, (held ? Math.min(range.end, showsUntil(probe!, probe)) : range.end) - range.start), ticks = Math.ceil(seconds * rate - 1e-6);
  const half = opts.round ? "" : `+round(${halfTick(rate)}/TB)`;
  // An FFmpeg that forgets the rate gives one picture more no time, so there the last goes on for the whole stretch before that.
  const early = held && await forgetsRate(opts.ffmpegPath);
  return { early: true, input: fromKey(file, from), sample: [...(early ? ["tpad=stop_mode=clone:stop=-1"] : []), `trim=end=${fnum(lead + seconds)}`, ...(held
    ? ["settb=AVTB", `setpts='max(0,${shift})${half}'`, ...(early ? [] : ["tpad=stop_mode=clone:stop=1"]), `fps=${rate}:round=down:start_time=0:eof_action=pass`, `tpad=stop_mode=clone:stop=${ticks}`]
    : [`setpts=${shift}`, `${sample}:start_time=0`]), `trim=end_frame=${ticks}`].join(",") };
}

/** A read from a key picture on. FFmpeg can't seek to the start of some files, such as an .avi with pictures out of order. */
const fromKey = (file: string, from: number) => [...OWN_CLOCK, ...(from > 0 ? ["-noaccurate_seek", "-ss", ffSeconds(from)] : []), ...LOCAL_MEDIA_INPUT, "-i", file];

async function keyPicture(file: string, bytes: string, at: number, bin: string, opts: ReadOptions): Promise<PictureRead> {
  const { signal } = opts;
  let start = files.get(bytes);
  const packets = async (from: number, until: string) => {
    const { stdout } = await runCapture(bin, ["-v", "error", "-select_streams", "v:0", "-read_intervals", `+${fnum(from)}%${until}`,
      "-show_entries", "packet=pts_time,dts_time,flags:stream=start_time:format=start_time,format_name", "-of", "json",
      ...await seekInput(file, from, { signal })], { signal });
    const read = JSON.parse(stdout.toString()) as { packets?: { pts_time?: string; dts_time?: string; flags?: string }[];
      streams?: { start_time?: string }[]; format?: { start_time?: string; format_name?: string } };
    if (!start) {
      const origin = Number(read.format?.start_time) || 0;
      start = { origin, first: Math.max(0, Number(read.streams?.[0]?.start_time) - origin) || 0, stream: /^(mpeg|ogg)/.test(read.format?.format_name ?? "") };
      remember(files, bytes, start);
    }
    const { origin } = start;
    return (read.packets ?? []).map(p => ({
      shown: Number(p.pts_time ?? p.dts_time) - origin, stored: Number(p.dts_time ?? p.pts_time) - origin, key: !!p.flags?.startsWith("K"),
    }));
  };
  // An index leads to the last key picture stored before the moment. The first one after a pause can be stored under a
  // time in the pause, or before it, for the pictures that follow it but are shown first. Then it is the one before.
  for (let from = at, tries = 0; !start?.stream && tries < 8; tries++) {
    const [first] = await packets(from, "+#1");
    if (!first?.key || start!.stream) break;
    const found = first.shown <= at + ROUNDED ? Math.max(0, Math.ceil(first.shown * 1000 - 1e-3) / 1000) : from > 0 ? undefined : 0;
    if (found !== undefined) return { from: found, lead: at - found };
    from = Math.max(0, first.stored - ROUNDED);
  }
  // Without one, look for it further and further back.
  let from = 0;
  for (const back of [2.5, 10, 40, 160, Infinity]) {
    const begin = Math.max(0, at - back);
    const last = (await packets(begin, fnum(start!.origin + at + ROUNDED))).findLast(p => p.key && p.shown <= at + ROUNDED);
    // A seek in a stream lands on any packet, and decoding begins at the first key picture after it.
    if (last) from = Math.max(0, Math.floor((Math.min(last.shown, last.stored) - 0.5) * 100) / 100);
    if (last || !begin) break;
  }
  return { from, lead: at - (start!.stream ? await countsFrom(file, from, start!, "v:0", opts) : from) };
}
