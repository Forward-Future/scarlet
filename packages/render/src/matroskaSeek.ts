import { open, stat, type FileHandle } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { LOCAL_MEDIA_INPUT, SLICED_MATROSKA_INPUT, supportsFileSlices } from "./exec.js";
import { shareAudio, type SharedAudio } from "./sharedAudio.js";

/**
 * An interrupted screen recording can have complete clusters but no Cues. FFmpeg
 * then reads gigabytes from zero for every -ss, even for one still or sound alone.
 * Walk just the cluster headers once. Keep the opening packets for stream discovery
 * and the original time origin, then resume at an earlier video keyframe. FFmpeg
 * still performs the exact seek, on the original timestamps and compressed bytes.
 */
type Point = { ms: number; offset: number };
interface Index { prefix: number; points: Point[]; size: number }
const indexes = new Map<string, Index | undefined>();
const pending = new Map<string, SharedAudio<Index | undefined>>();
const CLUSTER = 0x1f43b675;

// EBML element IDs retain their width bit. Sizes drop it. Only the top-level
// Segment may have unknown size. Never allocate based on a file's size fields.
function element(b: Buffer, at: number) {
  const idBytes = Math.clz32(b[at]!) - 23;
  if (idBytes > 4) return;
  const pos = at + idBytes;
  const sizeBytes = Math.clz32(b[pos]!) - 23;
  const start = pos + sizeBytes;
  if (sizeBytes > 8 || start > b.length) return;
  const id = b.readUIntBE(at, idBytes);
  let size = b[pos]! & (0xff >> sizeBytes);
  for (let i = pos + 1; i < start; i++) size = size * 256 + b[i]!;
  if (!Number.isSafeInteger(start + size) || size === 2 ** (7 * sizeBytes) - 1) return;
  return { id, start, end: start + size };
}

function firstCluster(header: Buffer) {
  const ebml = element(header, 0);
  if (ebml?.id !== 0x1a45dfa3) return;
  // Restrict to the streaming Matroska layout written by FFmpeg. A finalized
  // file has its own index and must keep all of its absolute byte positions.
  if (!header.subarray(ebml.end, ebml.end + 12).equals(Buffer.from("1853806701ffffffffffffff", "hex"))) return;
  let clock = false, video = false;
  for (let at = ebml.end + 12; at < header.length;) {
    const e = element(header, at);
    if (!e) return;
    if (e.id === CLUSTER) return clock && video ? at : undefined;
    if (e.end > header.length) return;
    const body = header.subarray(e.start, e.end);
    if (e.id === 0x1549a966) {
      // TimestampScale = 1 ms. Reject a file with a declared duration.
      for (let p = 0; p < body.length;) {
        const child = element(body, p);
        if (!child || child.end > body.length || child.id === 0x4489) return;
        if (child.id === 0x2ad7b1) clock = body.subarray(child.start, child.end).equals(Buffer.from([15, 66, 64]));
        p = child.end;
      }
    } else if (e.id === 0x1654ae6b) {
      // Track 1 must be the picture. Limit to ordinary AVC/HEVC screen captures.
      let p = element(body, 0);
      while (p?.id === 0xbf || p?.id === 0xec) p = element(body, p.end);
      if (p?.id !== 0xae || p.end > body.length) return;
      let first = false, codec = false;
      for (let i = p.start; i < p.end;) {
        const field = element(body, i);
        if (!field || field.end > p.end) return;
        const value = body.subarray(field.start, field.end);
        if (field.id === 0xd7) first = value.length === 1 && value[0] === 1;
        if (field.id === 0x86) codec = ["V_MPEG4/ISO/AVC", "V_MPEGH/ISO/HEVC"].includes(value.toString());
        i = field.end;
      }
      video = first && codec;
    } else if (e.id === 0x114d9b74) {
      if (body.includes(Buffer.from("1c53bb6b", "hex"))) return; // SeekHead points at Cues.
    } else if (e.id !== 0xec && e.id !== 0x1254c367) return; // Void or Tags
    at = e.end;
  }
}

async function readIndex(file: FileHandle, size: number, signal: AbortSignal): Promise<Index | undefined> {
  // Random reads can be slow on external drives. Fall back once and remember
  // the miss for this file, rather than delaying every seek to build an index.
  const deadline = performance.now() + 1500;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const header = await file.read(buffer, 0, buffer.length, 0);
  let offset = firstCluster(buffer.subarray(0, header.bytesRead));
  if (offset === undefined) return;
  const points: Point[] = [];
  let prefix = 0, last = -1;
  for (let n = 0; offset < size; n++) {
    signal.throwIfAborted();
    if (n >= 32_768 || performance.now() >= deadline) return;
    const { bytesRead } = await file.read(buffer, 0, 4096, offset);
    const b = buffer.subarray(0, bytesRead);
    const cluster = element(b, 0);
    if (cluster?.id !== CLUSTER) return;
    // An interrupted recording often ends inside its last cluster. Keep that tail verbatim, never seek into it.
    if (offset + cluster.end > size) break;
    let pos = cluster.start;
    let time = element(b, pos);
    if (time?.id === 0xbf) time = element(b, time.end);
    if (time?.id !== 0xe7 || time.end > Math.min(cluster.end, b.length) || time.end - time.start > 6 || time.end === time.start) return;
    const ms = b.readUIntBE(time.start, time.end - time.start);
    if (ms <= last || (!n && ms !== 0)) return;
    last = ms;
    if (!prefix && ms >= 2000) prefix = offset;
    // Audio often comes first. Missing a cue here only means an earlier start.
    for (pos = time.end; pos < Math.min(b.length, cluster.end);) {
      const block = element(b, pos);
      if (block?.id !== 0xa3 || block.end > cluster.end || block.start + 4 > Math.min(block.end, b.length)) break;
      if (b[block.start] === 0x81) {
        const pts = ms + b.readInt16BE(block.start + 1);
        if (b[block.start + 3]! & 0x80 && Math.abs(pts - ms) < 1000 && pts > (points.at(-1)?.ms ?? -1)) points.push({ ms: pts, offset });
        break;
      }
      pos = block.end;
    }
    offset += cluster.end;
  }
  if (prefix && points.length) return { prefix, points, size };
}

async function indexOf(file: string, signal?: AbortSignal) {
  const info = await stat(file, { bigint: true });
  if (!info.isFile() || info.size > Number.MAX_SAFE_INTEGER) return;
  const stamp = (s: typeof info) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, file].join(":");
  const key = stamp(info);
  if (indexes.has(key)) return indexes.get(key);
  return shareAudio(pending, key, signal, async stop => {
    const handle = await open(file, "r");
    try {
      const index = await readIndex(handle, Number(info.size), stop);
      if (index && stamp(await stat(file, { bigint: true })) !== key) return;
      stop.throwIfAborted();
      indexes.set(key, index);
      if (indexes.size > 32) indexes.delete(indexes.keys().next().value!);
      return index;
    } finally { await handle.close(); }
  });
}

/** Only this generated pair of slices may use concat and subfile. Both refer
 * to the very same absolute local file. Never interpret a user-supplied URL,
 * a separator in a file name or a playlist as an input. */
export async function seekInput(file: string, start: number, opts: { signal?: AbortSignal; ffmpegPath?: string }) {
  const ordinary = [...LOCAL_MEDIA_INPUT, "-i", file];
  if (!(start >= 20) || !/\.mkv$/i.test(file) || !isAbsolute(file) || /[|\0\r\n]/.test(file)) return ordinary;
  opts.signal?.throwIfAborted();
  try {
    const index = await indexOf(file, opts.signal);
    if (!index) return ordinary;
    const at = start * 1000;
    const point = index.points.findLast(p => p.ms <= at - 2000);
    if (!point || point.offset <= index.prefix || point.ms < at - 15_000 || !await supportsFileSlices(opts.ffmpegPath)) return ordinary;
    const slice = (from: number, to: number) => `subfile,,start,${from},end,${to},,:file:${file}`;
    return [...SLICED_MATROSKA_INPUT, `concat:${slice(0, index.prefix)}|${slice(point.offset, index.size)}`];
  } catch {
    opts.signal?.throwIfAborted();
    return ordinary;
  }
}
