/**
 * When a recording shows each of its pictures. Phones and screen recorders write one when they have it, not on an even clock, and FFmpeg
 * decides by those times which picture is on a frame of the video. The plan has to decide the same before anything is decoded (`followSteps`).
 */
import { open, stat } from "node:fs/promises";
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
