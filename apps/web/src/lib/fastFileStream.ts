/**
 * Playback of completed previews and fast playback of other files on macOS WebKit.
 *
 * In WKWebView on macOS, `<video src="...mp4">` uses Apple's AVPlayer, which drops into
 * keyframe-only trick-play above 2× (~3–5 fps on 0.5 s preview GOPs). Routing playback
 * through MediaSource (MSE) uses WebKit's AVSampleBufferDisplayLayer + AVSampleBufferAudioRenderer
 * instead, preserving full frame rate and pitch-corrected audio up to 4× and beyond.
 *
 * A completed SDR preview can stay on one MediaSource at every speed, including
 * while paused. Its indexed fragments contain the same picture and sound as the file.
 * Other sources only switch above 2×. Windows and Linux keep direct file playback.
 */
import { fetchPreviewChunk, PreviewBuffer, type PreviewChunk } from "./previewBuffer";
import { loggedFetch } from "./client";
import { logId, playbackLog } from "./playbackLog";

/** Seconds of media to buffer ahead of the playhead while streaming MSE. */
const LOOKAHEAD_SECONDS = 12;
/** Seconds left ahead of the playhead at which a stream that was let go is read on. */
const REFILL_SECONDS = 6;
/** Seconds of media to retain behind the playhead for quick rewinds. */
const BEHIND_SECONDS = 6;
/** Extra margin before evicting behind the playhead so removals happen in chunks. */
const EVICT_HYSTERESIS_SECONDS = 3;
/** Skip opening a new MSE stream when already within this distance of the file end. */
const MIN_OPEN_REMAINING_SECONDS = 0.25;
/** Max remembered URLs that failed MSE setup in this session. */
const MAX_UNSUPPORTED_URLS = 64;

const swappingVideos = new WeakSet<HTMLVideoElement>();
const controllers = new WeakMap<HTMLVideoElement, FastFileStreamController>();
const unsupportedUrls = new Set<string>();

function rememberUnsupported(url: string) {
  unsupportedUrls.delete(url);
  unsupportedUrls.add(url);
  if (unsupportedUrls.size > MAX_UNSUPPORTED_URLS) {
    const oldest = unsupportedUrls.values().next().value;
    if (oldest !== undefined) unsupportedUrls.delete(oldest);
  }
}

/** Clear cached unsupported URLs (for tests). */
export function resetFastStreamCache() {
  unsupportedUrls.clear();
}

/** True only on macOS AppleWebKit (WKWebView/Safari) where MediaSource is available. */
export function needsFastPlaybackStream(): boolean {
  if (typeof navigator === "undefined" || typeof MediaSource === "undefined") return false;
  const ua = navigator.userAgent;
  return ua.includes("Macintosh") && ua.includes("AppleWebKit") && !/Chrome|Chromium|Firefox|Edg/.test(ua);
}

/** True for HTTP(S) or root-relative URLs that can be requested with `?fmp4=1`. */
export function canStreamFmp4Url(url: string | undefined): url is string {
  if (!url) return false;
  if (url.startsWith("blob:") || url.startsWith("data:") || url.startsWith("mock:")) return false;
  try {
    const base = typeof location !== "undefined" ? location.href : "http://127.0.0.1/";
    const parsed = new URL(url, base);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Append `?fmp4=1&start=...` while preserving existing auth tokens and query parameters. */
export function fmp4StreamUrl(baseUrl: string, start: number): string {
  const base = typeof location !== "undefined" ? location.href : "http://127.0.0.1/";
  const url = new URL(baseUrl, base);
  url.searchParams.set("fmp4", "1");
  url.searchParams.set("start", Math.max(0, Number.isFinite(start) ? start : 0).toFixed(4));
  return url.toString();
}

/** True while the fast playback controller is swapping `video.src` between direct and MSE playback. */
export function isFastStreamSwapping(video: HTMLVideoElement | null | undefined): boolean {
  return !!video && swappingVideos.has(video);
}

/** A prepared file still owns its original timeline even though its element now has a blob URL. */
export function isPreparedPreview(video: HTMLVideoElement, file?: string) {
  return controllers.get(video)?.isPreview(file) ?? false;
}

/** Record the position actually sent to the decoder, after any drag coalescing. */
export function seekFile(video: HTMLVideoElement, time: number) {
  const preview = controllers.get(video)?.prepared;
  if (preview) preview.seek(time);
  else video.currentTime = time;
}

export function awaitingPreviewSeek(video: HTMLVideoElement) {
  return controllers.get(video)?.prepared?.requestedTime !== undefined;
}

/** Inform the controller that the player's underlying direct URL changed (e.g. `SourcePlayer.switchTo`). */
export function notifyFastStreamSourceChange(video: HTMLVideoElement | null | undefined, url: string | undefined) {
  if (!video) return;
  controllers.get(video)?.setDirectUrl(url);
}

/** Inform the controller that the editor or transport explicitly paused `video`. */
export function notifyFastStreamPause(video: HTMLVideoElement | null | undefined) {
  if (!video) return;
  controllers.get(video)?.noteExternalPause();
}

/** Inform the controller that playback was requested while `src` is mid-swap. */
export function notifyFastStreamPlay(video: HTMLVideoElement | null | undefined, refused?: (error: unknown) => void) {
  if (!video) return;
  controllers.get(video)?.noteExternalPlay(refused);
}

/** Inform the controller whether this `<video>` is parked in a hidden standby layer. */
export function notifyFastStreamParked(video: HTMLVideoElement | null | undefined, parked: boolean) {
  if (!video) return;
  controllers.get(video)?.setParked(parked);
}

/** Inform the controller that a timeline scrub gesture began while paused. */
export function notifyFastStreamScrubStart(video: HTMLVideoElement | null | undefined) {
  if (!video) return;
  controllers.get(video)?.noteScrubStart();
}

/** The final drag position is known. Do not switch sources while the pointer is moving. */
export function notifyFastStreamScrubResume(video: HTMLVideoElement, time: number) {
  controllers.get(video)?.noteScrubResume(time);
}

/** Inform the controller that an explicit seek happened, even while `src` is mid-swap. */
export function notifyFastStreamSeek(video: HTMLVideoElement | null | undefined, time: number) {
  if (!video || !Number.isFinite(time)) return;
  controllers.get(video)?.noteExternalSeek(time);
}

function readU16(b: Uint8Array, o: number): number {
  return ((b[o]! << 8) | b[o + 1]!) >>> 0;
}

function readU32(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}

function readType(b: Uint8Array, o: number): string {
  return String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

interface Mp4BoxSlice {
  type: string;
  start: number;
  dataStart: number;
  end: number;
}

function iterBoxes(b: Uint8Array, start: number, end: number): Mp4BoxSlice[] {
  const out: Mp4BoxSlice[] = [];
  let p = start;
  while (p + 8 <= end) {
    let size = readU32(b, p);
    const type = readType(b, p + 4);
    let hdr = 8;
    if (size === 1 && p + 16 <= end) {
      size = readU32(b, p + 8) * 4294967296 + readU32(b, p + 12);
      hdr = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < hdr || p + size > end) break;
    out.push({ type, start: p, dataStart: p + hdr, end: p + size });
    p += size;
  }
  return out;
}

function parseHvcC(b: Uint8Array, s: number, e: number): string {
  if (e - s < 13) return "1.6.L93.B0";
  const byte1 = b[s + 1]!;
  const space = ["", "A", "B", "C"][(byte1 >> 6) & 3]!;
  const tier = (byte1 & 0x20) ? "H" : "L";
  const profile = byte1 & 0x1f;
  const compat = readU32(b, s + 2);
  let reversed = 0;
  for (let i = 0; i < 32; i++) {
    if ((compat >>> i) & 1) reversed |= (1 << (31 - i));
  }
  const level = b[s + 12]!;
  const constraint: number[] = [];
  for (let i = 6; i < 12; i++) constraint.push(b[s + i]!);
  while (constraint.length > 1 && constraint[constraint.length - 1] === 0) constraint.pop();
  return `${space}${profile}.${(reversed >>> 0).toString(16).toUpperCase()}.${tier}${level}.${constraint.map(c => c.toString(16).toUpperCase()).join(".")}`;
}

function parseEsdsCodec(b: Uint8Array, s: number, e: number): string {
  // FullBox header: 1 byte version + 3 bytes flags.
  let p = s + 4;
  while (p + 2 < e) {
    const tag = b[p++]!;
    let len = 0;
    for (let i = 0; i < 4 && p < e; i++) {
      const byte = b[p++]!;
      len = (len << 7) | (byte & 0x7f);
      if (!(byte & 0x80)) break;
    }
    if (tag === 0x03) {
      if (p + 3 > e) break;
      const flags = b[p + 2]!;
      p += 3;
      if (flags & 0x80) p += 2;
      if (flags & 0x40 && p < e) p += 1 + b[p]!;
      if (flags & 0x20) p += 2;
      continue;
    }
    if (tag === 0x04 && p + 13 <= e) {
      const oti = b[p]!;
      let audioOti = 2;
      let q = p + 13;
      const descEnd = Math.min(e, p + len);
      if (q + 2 < descEnd && b[q] === 0x05) {
        q++;
        for (let i = 0; i < 4 && q < descEnd; i++) {
          const byte = b[q++]!;
          if (!(byte & 0x80)) break;
        }
        if (q < descEnd) {
          const first = (b[q]! >> 3) & 0x1f;
          audioOti = first === 31 && q + 1 < descEnd ? 32 + (((b[q]! & 0x07) << 3) | ((b[q + 1]! >> 5) & 0x07)) : first;
        }
      }
      return `mp4a.${hex2(oti)}.${audioOti}`;
    }
    p += len;
  }
  return "mp4a.40.2";
}

/** Extract RFC 6381 codec strings and whether a video track is present from an fMP4 `ftyp+moov` init segment. */
export function extractCodecsFromInit(initBytes: Uint8Array): { codecs: string[]; hasVideo: boolean } {
  const codecs: string[] = [];
  let hasVideo = false;
  for (const top of iterBoxes(initBytes, 0, initBytes.length)) {
    if (top.type !== "moov") continue;
    for (const child of iterBoxes(initBytes, top.dataStart, top.end)) {
      if (child.type !== "trak") continue;
      const mdia = iterBoxes(initBytes, child.dataStart, child.end).find(x => x.type === "mdia");
      const minf = mdia && iterBoxes(initBytes, mdia.dataStart, mdia.end).find(x => x.type === "minf");
      const stbl = minf && iterBoxes(initBytes, minf.dataStart, minf.end).find(x => x.type === "stbl");
      const stsd = stbl && iterBoxes(initBytes, stbl.dataStart, stbl.end).find(x => x.type === "stsd");
      if (!stsd || stsd.dataStart + 8 > stsd.end) continue;
      for (const entry of iterBoxes(initBytes, stsd.dataStart + 8, stsd.end)) {
        if (entry.type === "avc1" || entry.type === "avc3") {
          hasVideo = true;
          const avcC = entry.dataStart + 78 <= entry.end
            ? iterBoxes(initBytes, entry.dataStart + 78, entry.end).find(x => x.type === "avcC") : undefined;
          codecs.push(avcC && avcC.dataStart + 4 <= avcC.end
            ? `${entry.type}.${hex2(initBytes[avcC.dataStart + 1]!)}${hex2(initBytes[avcC.dataStart + 2]!)}${hex2(initBytes[avcC.dataStart + 3]!)}`
            : "avc1.640028");
        } else if (entry.type === "hvc1" || entry.type === "hev1") {
          hasVideo = true;
          const hvcC = entry.dataStart + 78 <= entry.end
            ? iterBoxes(initBytes, entry.dataStart + 78, entry.end).find(x => x.type === "hvcC") : undefined;
          codecs.push(hvcC ? `${entry.type}.${parseHvcC(initBytes, hvcC.dataStart, hvcC.end)}` : "hvc1.1.6.L93.B0");
        } else if (entry.type === "mp4a") {
          const version = entry.dataStart + 10 <= entry.end ? readU16(initBytes, entry.dataStart + 8) : 0;
          const headerLen = version === 2 ? 64 : version === 1 ? 44 : 28;
          const esds = entry.dataStart + headerLen <= entry.end
            ? iterBoxes(initBytes, entry.dataStart + headerLen, entry.end).find(x => x.type === "esds") : undefined;
          codecs.push(esds ? parseEsdsCodec(initBytes, esds.dataStart, esds.end) : "mp4a.40.2");
        } else if (entry.type === "fLaC") {
          codecs.push("fLaC");
        }
      }
    }
  }
  return { codecs, hasVideo };
}

/** Resolve a MediaSource-supported MIME string for extracted codecs, or undefined if unsupported. */
export function resolveSupportedMime(codecs: string[]): string | undefined {
  if (!codecs.length || typeof MediaSource === "undefined") return undefined;
  const primary = `video/mp4; codecs="${codecs.join(",")}"`;
  if (MediaSource.isTypeSupported(primary)) return primary;
  if (codecs.includes("fLaC")) {
    const alt = `video/mp4; codecs="${codecs.map(c => c === "fLaC" ? "flac" : c).join(",")}"`;
    if (MediaSource.isTypeSupported(alt)) return alt;
  }
  return undefined;
}

/** Splits an arbitrary chunked byte stream into complete top-level ISO-BMFF boxes. */
export class BoxFramer {
  private buf = new Uint8Array(16);
  private used = 0;
  private size = 0;

  push(chunk: Uint8Array): Array<{ type: string; bytes: Uint8Array }> {
    const boxes: Array<{ type: string; bytes: Uint8Array }> = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.size) {
        // A split header needs either 8 bytes or, for an extended box, 16.
        const header = this.used < 8 ? 8 : 16;
        const take = Math.min(header - this.used, chunk.length - offset);
        this.buf.set(chunk.subarray(offset, offset + take), this.used);
        this.used += take;
        offset += take;
        if (this.used < header) break;
        let size = readU32(this.buf, 0);
        if (size === 1) {
          if (header === 8) continue;
          size = readU32(this.buf, 8) * 4294967296 + readU32(this.buf, 12);
        }
        if (size < header || !Number.isSafeInteger(size)) {
          this.used = 0;
          break;
        }
        this.size = size;
      }
      // Fill ordinary fragments directly in their final array. A huge declared size
      // must not reserve gigabytes on a short read. Grow those boxes as data arrives.
      const take = Math.min(this.size - this.used, chunk.length - offset);
      if (this.used + take > this.buf.length) {
        const capacity = this.size <= 16 * 1024 * 1024 ? this.size
          : Math.min(this.size, Math.max(this.used + take, this.buf.length * 2));
        const grown = new Uint8Array(capacity);
        grown.set(this.buf.subarray(0, this.used));
        this.buf = grown;
      }
      this.buf.set(chunk.subarray(offset, offset + take), this.used);
      this.used += take;
      offset += take;
      if (this.used === this.size) {
        boxes.push({ type: readType(this.buf, 4), bytes: this.buf.subarray(0, this.used) });
        this.buf = new Uint8Array(16);
        this.used = this.size = 0;
      }
    }
    return boxes;
  }
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Goes into the first box of each kind in turn. */
function innerBox(bytes: Uint8Array, ...path: string[]) {
  let box: { dataStart: number; end: number } | undefined = { dataStart: 0, end: bytes.length };
  for (const type of path) box = box && iterBoxes(bytes, box.dataStart, box.end).find(x => x.type === type);
  return box;
}

/** Units a second in the times of a stream's first track, its video. */
function videoTimescale(init: Uint8Array): number {
  const mdhd = innerBox(init, "moov", "trak", "mdia", "mdhd");
  return mdhd ? readU32(init, mdhd.dataStart + (init[mdhd.dataStart] ? 20 : 12)) : NaN;
}

/** What a fragment says of its pictures: when the first one is decoded and when it shows, how long they all last, in those
 * units, and the bytes the first one takes. */
function fragmentPictures(fragment: Uint8Array) {
  const [shared, decoded, run] = ["tfhd", "tfdt", "trun"].map(type => innerBox(fragment, "moof", "traf", type)?.dataStart);
  if (shared === undefined || decoded === undefined || run === undefined) return { decodes: NaN, shows: NaN, lasts: NaN, size: NaN };
  const number = (box: number, i: number) => readU32(fragment, box + i * 4);
  // Flags say which numbers a box has. What the pictures don't each say for themselves is the same for all.
  const has = (box: number, ...flags: number[]) => flags.filter(flag => number(box, 0) & flag).length;
  const forAll = 2 + has(shared, 1, 1, 2), first = 2 + has(run, 1, 4), each = has(run, 0x100, 0x200, 0x400, 0x800);
  let lasts = 0;
  for (let i = 0; i < number(run, 1); i++) lasts += has(run, 0x100) ? number(run, first + i * each) : number(shared, forAll);
  const decodes = fragment[decoded] ? number(decoded, 1) * 4294967296 + number(decoded, 2) : number(decoded, 1);
  return {
    decodes,
    shows: decodes + (has(run, 0x800) ? number(run, first + each - 1) | 0 : 0),
    lasts,
    size: has(run, 0x200) ? number(run, first + has(run, 0x100)) : number(shared, forAll + has(shared, 8)),
  };
}

/** The pictures from one keyframe to the next, which a fragment brings. */
interface Group {
  /** When its first picture shows, and when its last one is over. */
  start: number;
  end: number;
  /** The bytes its first picture takes. They tell it from the others when another read brings it. */
  size: number;
  /** The moment in the file from which a read brings it, or one before it. */
  ask: number;
}

type AppendItem = { kind: "append"; bytes: Uint8Array; group: Group; retried?: boolean };
type QueueItem = AppendItem | { kind: "remove"; start: number; end: number };

interface FetchedStreamStart {
  initBytes: Uint8Array;
  fragments: Uint8Array[];
  reader: ReadableStreamDefaultReader<Uint8Array>;
  framer: BoxFramer;
  pendingMoof: Uint8Array | null;
  eof: boolean;
}

// A failed or replaced source need not fire sourceopen or updateend. Release
// its listeners and the transport guard even when no further media event arrives.
function mediaStep(target: EventTarget, event: string, signal: AbortSignal, start: () => void) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      target.removeEventListener(event, done);
      target.removeEventListener("error", fail);
      signal.removeEventListener("abort", fail);
    };
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error(`Playback stopped before ${event}`)); };
    if (signal.aborted) return fail();
    target.addEventListener(event, done);
    target.addEventListener("error", fail);
    signal.addEventListener("abort", fail);
    try { start(); } catch (error) { cleanup(); reject(error); }
  });
}

class FastFileStreamController {
  private video: HTMLVideoElement;
  private directUrl: string | undefined;
  private state: "direct" | "opening" | "mse" = "direct";
  private disposed = false;
  private parked = false;
  private pausedExternally = false;
  private resumeAfterSwap = false;
  private resumeRefused?: (error: unknown) => void;
  private generation = 0;

  private ms: MediaSource | null = null;
  private sb: SourceBuffer | null = null;
  private objectUrl: string | null = null;
  private duration = 0;

  private fetchAbort: AbortController | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private framer: BoxFramer | null = null;
  private pendingMoof: Uint8Array | null = null;
  private reading = false;
  private eof = false;
  private queue: QueueItem[] = [];
  /** Half of what fits ahead, once the buffer has refused more. */
  private refillAtMost = Infinity;
  private timescale = NaN;
  /** What went in and hasn't been replaced since, in order of time. */
  private groups: Group[] = [];
  /** When the latest of them that this read brought starts. */
  private lastIn = NaN;
  /** What this read brings from before here is held, and stays out. */
  private heldUntil = NaN;
  /** How much later than in the file this read may show its pictures, once its first ones are in. */
  private lateBy: number | undefined;
  /** Where what is held ended when its last group was put in again, until that has brought more. */
  private mendedAt = NaN;
  private lastKnownTime = 0;
  private pendingSeek: number | undefined;
  private openingSeek: number | undefined;
  private pendingRate: number | undefined;
  private cancelRestoreWait: (() => void) | null = null;
  private preview?: PreviewBuffer;
  private preparing?: AbortController;
  private previewUnavailable = false;

  isPreview(file?: string) {
    return !!this.preview && (!file || file === this.directUrl);
  }

  get prepared() { return this.preview; }

  // Leave the file usable while the index is built. Never interrupt playback to
  // change sources. The next pause gives us another chance to prepare the decoder.
  private preparePreview = async () => {
    const v = this.video, url = this.directUrl;
    if (!this.allowPreview || !url || this.previewUnavailable || this.preparing || this.disposed ||
        this.parked || this.state !== "direct" || isFastStreamSwapping(v) || !v.paused || v.seeking ||
        v.readyState < 2 || !Number.isFinite(v.duration) || !needsFastPlaybackStream()) return;
    const at = v.currentTime;
    const request = new AbortController();
    this.preparing = request;
    try {
      const chunk = await fetchPreviewChunk(url, at, request.signal);
      if (request.signal.aborted || this.state !== "direct" || !v.paused || v.seeking || v.readyState < 2) return;
      if (v.currentTime !== at) {
        this.preparing = undefined;
        void this.preparePreview();
        return;
      }
      await this.openMse(url, chunk);
    } catch {
      if (!request.signal.aborted) this.previewUnavailable = true;
    } finally {
      if (this.preparing === request) this.preparing = undefined;
    }
  };

  private cancelPreparation() {
    this.preparing?.abort();
    this.preparing = undefined;
  }

  private onUpdateEnd = () => this.drain();
  private onSbError = () => this.handleMseFailure("sourcebuffer-error");
  private onVideoError = (event: Event) => {
    if (this.disposed) return;
    if (this.cancelRestoreWait) {
      // This is the original file failing too. Release the guard in capture,
      // before the player's normal reload and Retry handlers see this event.
      swappingVideos.delete(this.video);
      this.cancelRestoreWait();
      return;
    }
    if (this.state === "opening" && this.ms) {
      event.stopImmediatePropagation();
      this.fetchAbort?.abort();
      return;
    }
    if (this.state !== "mse") return;
    event.stopImmediatePropagation();
    this.handleMseFailure("video-error");
  };

  private onPlay = () => {
    if (this.disposed || this.parked || isFastStreamSwapping(this.video) || this.video.paused) return;
    this.noteExternalPlay();
    if (this.preview) return this.preview.update();
    if (this.state === "mse") {
      if (this.video.playbackRate <= 2) {
        void this.restoreDirect(this.video.currentTime, true);
      } else {
        this.maybePull();
      }
      return;
    }
    this.maybeEngage();
  };

  private onPlaying = () => {
    if (this.disposed || this.parked || isFastStreamSwapping(this.video) || this.video.paused) return;
    this.noteExternalPlay();
    if (this.preview) return this.preview.update();
    if (this.state === "direct") this.maybeEngage();
    else if (this.state === "mse") this.maybePull();
  };

  private onRateChange = () => {
    if (this.disposed) return;
    if (isFastStreamSwapping(this.video)) {
      this.pendingRate = this.video.playbackRate;
      return;
    }
    if (this.parked) return;
    if (this.state === "direct") {
      this.maybeEngage();
    } else if (this.state === "opening" && this.video.playbackRate <= 2) {
      this.abortOpening();
    }
  };

  private onPause = () => {
    if (this.disposed || isFastStreamSwapping(this.video) || !this.video.paused) return;
    // A decoder failure can pause the element before reporting its error.
    // An explicit Pause always clears the intent, even on a failed element.
    if (!this.video.error) this.resumeAfterSwap = false;
    if (this.preview) return;
    if (this.state === "direct") void this.preparePreview();
    if (this.state === "opening") {
      this.abortOpening();
    } else if (this.state === "mse") {
      // Release the live server remux stream immediately while paused; keep buffered frames visible.
      this.abortFetch();
    }
  };

  private onTimeUpdate = () => {
    if (this.disposed || this.video.error || isFastStreamSwapping(this.video)) return;
    if (this.video.readyState >= 1) this.lastKnownTime = this.video.currentTime;
    if (this.preview) return this.preview.update();
    if (this.state === "mse") this.maybePull();
  };

  private onSeeking = () => {
    if (this.disposed || this.parked || this.video.error || isFastStreamSwapping(this.video)) return;
    const t = this.video.currentTime;
    this.lastKnownTime = t;
    if (this.preview) return this.preview.update(true);
    if (this.state === "opening") {
      this.abortOpening();
      this.maybeEngage();
      return;
    }
    if (this.state !== "mse") return;
    this.mendedAt = NaN;
    // The swap already started reading here. Its queued seeking event can arrive
    // after controls are live, with only a fraction of a second buffered.
    const openingSeek = this.openingSeek;
    this.openingSeek = undefined;
    if (!this.video.paused && t === openingSeek) return;
    if (this.video.paused && this.video.playbackRate <= 2) {
      void this.restoreDirect(t, false);
      return;
    }
    const rng = this.bufferedRangeAt(t);
    const coveredToEnd = !!rng && this.eof && this.duration > 0 && rng[1] >= this.duration - 0.5;
    if (rng && (rng[1] - t > 0.35 || coveredToEnd)) {
      // Returning to buffered footage supersedes what was being read at the old position. Read on there, and the
      // playhead stops where this footage ends.
      this.abortFetch();
      this.maybePull();
      return;
    }
    // Avoid spawning a live server remux stream for paused scrubbing or reverse shuttle; restore the direct file.
    if (this.video.paused) {
      void this.restoreDirect(t, false);
      return;
    }
    void this.restartAt(t);
  };

  constructor(video: HTMLVideoElement, initialUrl?: string, parked = false, private readonly allowPreview = false) {
    this.video = video;
    this.parked = parked;
    this.directUrl = canStreamFmp4Url(initialUrl) ? initialUrl : undefined;
    if (allowPreview) {
      video.addEventListener("loadeddata", this.preparePreview);
      video.addEventListener("seeked", this.preparePreview);
      void this.preparePreview();
    }
    video.addEventListener("error", this.onVideoError, true);
    video.addEventListener("play", this.onPlay);
    video.addEventListener("playing", this.onPlaying);
    video.addEventListener("ratechange", this.onRateChange);
    video.addEventListener("pause", this.onPause);
    video.addEventListener("timeupdate", this.onTimeUpdate);
    video.addEventListener("seeking", this.onSeeking);
  }

  setDirectUrl(url: string | undefined) {
    if (this.disposed) return;
    const next = canStreamFmp4Url(url) ? url : undefined;
    if (next === this.directUrl) return;
    this.cancelPreparation();
    this.previewUnavailable = false;
    this.directUrl = next;
    this.resumeRefused = undefined;
    // The caller is changing the underlying media URL; tear down any active fast stream without touching `video.src`.
    this.generation++;
    this.cancelRestoreWait?.();
    swappingVideos.delete(this.video);
    this.teardownMse();
  }

  setParked(parked: boolean) {
    if (this.disposed || this.parked === parked) return;
    this.parked = parked;
    this.resumeRefused = undefined;
    if (!parked) { void this.preparePreview(); return; }
    this.cancelPreparation();
    // Standby layers decode out of sight with `parkVideo` on the direct file. If this element was using MSE,
    // restore the direct URL synchronously so `parkVideo` never seeks a revoked MediaSource URL.
    this.generation++;
    this.cancelRestoreWait?.();
    swappingVideos.delete(this.video);
    const restore = this.objectUrl && this.directUrl;
    this.teardownMse();
    if (restore) {
      swappingVideos.add(this.video);
      try { this.video.src = restore; } finally { swappingVideos.delete(this.video); }
    }
  }

  noteExternalPause() {
    this.resumeRefused = undefined;
    this.pausedExternally = true;
    this.resumeAfterSwap = false;
    // Once the URL has changed, the opening swap still needs its reader. It
    // applies the latest Pause or Play when the first fragment is attached.
    if (this.preview || isFastStreamSwapping(this.video)) return;
    if (this.state === "opening") this.abortOpening();
    else if (this.state === "mse") this.abortFetch();
  }

  noteExternalPlay(refused?: (error: unknown) => void) {
    this.pausedExternally = false;
    this.resumeAfterSwap = true;
    this.resumeRefused = refused;
  }

  // A deferred Play still belongs to the transport that requested it. The
  // decoder may reject it without a pause event after the source opens.
  private playAfterSwap() {
    const refused = this.resumeRefused, gen = this.generation;
    this.resumeRefused = undefined;
    return this.video.play().catch(error => {
      if (this.generation === gen && !this.pausedExternally) refused?.(error);
    });
  }

  noteScrubStart() {
    if (this.disposed || this.parked || this.preview || this.state !== "mse") return;
    if (this.video.paused) {
      void this.restoreDirect(this.video.currentTime, false);
    }
  }

  noteScrubResume(time: number) {
    // A buffered WebKit seek to zero can report ready and still lose the
    // opening sound on a quick restart. At the file boundary let the native
    // file decoder read the AAC lead-in afresh. Above 2× it drops frames.
    if (time === 0 && this.preview && this.video.paused && this.video.playbackRate <= 2) {
      void this.restoreDirect(0, false);
    }
  }

  noteExternalSeek(time: number) {
    if (this.disposed) return;
    this.openingSeek = undefined;
    this.lastKnownTime = time;
    if (isFastStreamSwapping(this.video) || this.state === "opening") {
      this.pendingSeek = Math.max(0, time);
    }
  }

  private maybeEngage() {
    if (this.disposed || this.parked || this.state !== "direct" || !needsFastPlaybackStream()) return;
    const url = this.directUrl;
    if (!url || unsupportedUrls.has(url)) return;
    const v = this.video;
    if (v.paused || v.ended || v.playbackRate <= 2) return;
    if (v.readyState < 1 || v.videoWidth === 0) return;
    if (Number.isFinite(v.duration) && v.duration > 0 && v.duration - v.currentTime <= MIN_OPEN_REMAINING_SECONDS) return;
    this.cancelPreparation();
    void this.openMse(url);
  }

  private abortOpening() {
    this.abortFetch();
    if (this.state === "opening") this.state = "direct";
  }

  private abortFetch() {
    this.fetchAbort?.abort();
    this.fetchAbort = null;
    try { void this.reader?.cancel().catch(() => {}); } catch { /* ignore */ }
    this.reader = null;
    this.framer = null;
    this.pendingMoof = null;
    this.reading = false;
  }

  private teardownMse() {
    this.preview?.dispose();
    this.preview = undefined;
    this.abortFetch();
    this.openingSeek = undefined;
    this.queue = [];
    this.refillAtMost = Infinity;
    this.groups = [];
    this.lastIn = this.heldUntil = this.mendedAt = NaN;
    this.lateBy = undefined;
    this.eof = false;
    if (this.sb) {
      this.sb.removeEventListener("updateend", this.onUpdateEnd);
      this.sb.removeEventListener("error", this.onSbError);
      this.sb = null;
    }
    this.ms = null;
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.state = "direct";
  }

  private beginFetch(): AbortSignal {
    // Drop the old reader before marking a new seek or continuation as busy.
    this.abortFetch();
    this.fetchAbort = new AbortController();
    return this.fetchAbort.signal;
  }

  private async fetchStart(baseUrl: string, from: number, signal: AbortSignal): Promise<FetchedStreamStart | null> {
    const resp = await loggedFetch(fmp4StreamUrl(baseUrl, from), { signal });
    if (!resp.ok || !resp.body) {
      if (resp.status === 415) rememberUnsupported(baseUrl);
      return null;
    }
    const reader = resp.body.getReader();
    const framer = new BoxFramer();
    const initParts: Uint8Array[] = [];
    const fragments: Uint8Array[] = [];
    let initDone = false;
    let pendingMoof: Uint8Array | null = null;
    let eof = false;

    while (!fragments.length) {
      const { value, done } = await reader.read();
      if (signal.aborted) {
        try { void reader.cancel().catch(() => {}); } catch { /* ignore */ }
        return null;
      }
      if (done) { eof = true; break; }
      for (const box of framer.push(value)) {
        if (!initDone) {
          initParts.push(box.bytes);
          if (box.type === "moov") initDone = true;
        } else if (box.type === "moof") {
          pendingMoof = box.bytes;
        } else if (box.type === "mdat" && pendingMoof) {
          fragments.push(concatBytes([pendingMoof, box.bytes]));
          pendingMoof = null;
        }
      }
    }
    return {
      initBytes: concatBytes(initParts),
      fragments,
      reader,
      framer,
      pendingMoof,
      eof,
    };
  }

  private async readNextFragments(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    framer: BoxFramer,
    initialMoof: Uint8Array | null,
  ): Promise<{ fragments: Uint8Array[]; pendingMoof: Uint8Array | null; eof: boolean }> {
    let pendingMoof = initialMoof;
    const fragments: Uint8Array[] = [];
    while (!fragments.length) {
      const { value, done } = await reader.read();
      if (done) return { fragments, pendingMoof, eof: true };
      for (const box of framer.push(value)) {
        if (box.type === "moof") pendingMoof = box.bytes;
        else if (box.type === "mdat" && pendingMoof) {
          fragments.push(concatBytes([pendingMoof, box.bytes]));
          pendingMoof = null;
        }
      }
    }
    return { fragments, pendingMoof, eof: false };
  }

  private bufferedRangeAt(t: number): [number, number] | null {
    if (!this.sb) return null;
    try {
      const b = this.sb.buffered;
      for (let i = 0; i < b.length; i++) {
        if (b.start(i) <= t + 0.05 && t <= b.end(i) + 0.05) return [b.start(i), b.end(i)];
      }
    } catch { /* SourceBuffer detached */ }
    return null;
  }

  private async openMse(url: string, prepared?: PreviewChunk) {
    const gen = ++this.generation;
    this.state = "opening";
    const startAt = Math.max(0, this.video.currentTime);
    const signal = this.beginFetch();
    let fetched: FetchedStreamStart | null = null;
    try {
      if (!prepared) fetched = await this.fetchStart(url, startAt, signal);
    } catch {
      if (this.generation === gen && this.state === "opening") this.state = "direct";
      return;
    }
    if (this.disposed || this.generation !== gen || this.state !== "opening" || this.directUrl !== url) {
      if (!signal.aborted) this.abortFetch();
      return;
    }
    if (!prepared && (!fetched || !fetched.initBytes.length || !fetched.fragments.length)) {
      this.abortFetch();
      this.state = "direct";
      return;
    }
    const { codecs, hasVideo } = extractCodecsFromInit(prepared?.bytes ?? fetched!.initBytes);
    const mime = hasVideo ? resolveSupportedMime(codecs) : undefined;
    if (!mime) {
      if (prepared) this.previewUnavailable = true;
      else rememberUnsupported(url);
      playbackLog("fast-stream unsupported", { el: logId(this.video), codecs: codecs.join(",") || "none" });
      this.abortFetch();
      this.state = "direct";
      return;
    }

    const v = this.video;
    if (!prepared && (v.paused || v.ended || v.playbackRate <= 2)) {
      this.abortFetch();
      this.state = "direct";
      return;
    }

    let resumeAt = v.currentTime;
    const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    const targetRate = v.playbackRate;
    this.duration = duration;
    this.lastKnownTime = resumeAt;
    this.pausedExternally = false;
    this.resumeAfterSwap = !v.paused;
    this.pendingSeek = undefined;
    this.pendingRate = undefined;

    let ms: MediaSource, objectUrl: string;
    try {
      ms = new MediaSource();
      objectUrl = URL.createObjectURL(ms);
    } catch {
      // No source change yet. Leave the direct decoder and its clock alone.
      if (prepared) this.previewUnavailable = true;
      else rememberUnsupported(url);
      this.abortOpening();
      return;
    }
    this.ms = ms;
    this.objectUrl = objectUrl;
    swappingVideos.add(v);

    let soughtDuringSwap: number | undefined;
    let fallback = false;
    const cancel = () => { if (this.ms === ms) this.fetchAbort?.abort(); };
    ms.addEventListener("sourceclose", cancel);
    const timeout = setTimeout(cancel, 5000);
    try {
      await mediaStep(ms, "sourceopen", signal, () => {
        v.src = objectUrl;
        // Ignore a synchronous rate reset from replacing the source.
        this.pendingRate = undefined;
      });
      if (this.ms !== ms) return;
      if (duration > 0) ms.duration = duration;
      const sb = ms.addSourceBuffer(mime);
      this.sb = sb;
      const append = (bytes: Uint8Array) => mediaStep(sb, "updateend", signal, () =>
        sb.appendBuffer(bytes as Uint8Array<ArrayBuffer>));
      if (prepared) {
        await append(prepared.bytes);
      } else if (fetched) {
        const fragments = fetched.fragments;
        const behind = () => this.pendingSeek === undefined && sb.buffered.length > 0 && resumeAt > sb.buffered.end(sb.buffered.length - 1);
        const appendNext = async () => {
          const bytes = fragments.shift()!;
          await append(bytes);
          if (this.ms === ms) this.wentIn(this.groupOf(bytes));
        };
        this.timescale = videoTimescale(fetched.initBytes);
        await append(fetched.initBytes);
        await appendNext();
        while (fragments.length && behind()) await appendNext();

        // If live playback moved slightly past the first fragment during fetch, pull one more chunk before starting.
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = fetched.reader;
        let pendingMoof = fetched.pendingMoof;
        let eof = fetched.eof;
        if (!eof && behind()) {
          const extra = await this.readNextFragments(reader, fetched.framer, pendingMoof);
          pendingMoof = extra.pendingMoof;
          eof = extra.eof;
          fragments.push(...extra.fragments);
          while (fragments.length && behind()) await appendNext();
        }

        if (this.ms !== ms) return;
        // One read can bring more than the buffer takes. The rest goes in through the queue, which can wait for room.
        this.enqueue(fragments);
        this.reader = eof ? null : reader;
        this.framer = eof ? null : fetched.framer;
        this.pendingMoof = pendingMoof;
        this.eof = eof;
        sb.addEventListener("updateend", this.onUpdateEnd);
        if (eof && !fragments.length && ms.readyState === "open") {
          try { ms.endOfStream(); } catch { /* ignore */ }
        }
      }
      if (this.ms !== ms) return;
      signal.throwIfAborted();

      soughtDuringSwap = this.pendingSeek;
      this.pendingSeek = undefined;
      if (soughtDuringSwap !== undefined) resumeAt = soughtDuringSwap;

      if (!prepared && sb.buffered.length && soughtDuringSwap === undefined) {
        const firstStart = sb.buffered.start(0);
        if (resumeAt < firstStart && firstStart - resumeAt < 0.25) resumeAt = firstStart;
      }

      if (prepared) {
        this.preview = new PreviewBuffer(v, ms, sb, url, duration, prepared, reason => this.handleMseFailure(reason));
      } else sb.addEventListener("error", this.onSbError);
      const finalRate = this.pendingRate ?? targetRate;
      this.pendingRate = undefined;
      const clampedTarget = duration > 0 ? Math.min(resumeAt, duration) : resumeAt;
      if (!prepared || soughtDuringSwap === undefined) v.currentTime = clampedTarget;
      this.openingSeek = v.currentTime;
      v.defaultPlaybackRate = finalRate;
      v.playbackRate = finalRate;
      this.state = "mse";
      playbackLog("fast-stream open", { el: logId(v), rate: finalRate, at: clampedTarget, mime });
    } catch (error) {
      if (!this.disposed && !this.parked && this.generation === gen && this.directUrl === url) {
        playbackLog("fast-stream failed", { el: logId(v), error: String(error) });
        if (prepared) this.previewUnavailable = true;
        else rememberUnsupported(url);
        fallback = true;
      }
    } finally {
      clearTimeout(timeout);
      ms.removeEventListener("sourceclose", cancel);
      if (this.ms === ms) swappingVideos.delete(v);
    }

    if (fallback) return this.restoreDirect(this.pendingSeek ?? resumeAt, this.resumeAfterSwap && !this.pausedExternally);
    if (this.disposed || this.parked || this.state !== "mse") return;
    if (this.preview) {
      if (soughtDuringSwap !== undefined) this.preview.seek(soughtDuringSwap);
      else this.preview.update(true);
      if (this.ms === ms && this.resumeAfterSwap && !this.pausedExternally) void this.playAfterSwap();
      return;
    }
    if (this.pausedExternally || !this.resumeAfterSwap) {
      v.pause();
      this.abortFetch();
      this.drain();
      return;
    }
    // The new source can seek now. Waiting for play() would trap subsequent seeks in
    // pendingSeek after its last read, and an unbuffered target can itself hold up play().
    void this.playAfterSwap();
    if (soughtDuringSwap !== undefined && !this.bufferedRangeAt(v.currentTime)) {
      void this.restartAt(v.currentTime);
    } else {
      this.drain();
    }
  }

  private drain() {
    if (this.disposed || this.state !== "mse" || !this.sb || this.sb.updating) return;
    const next = this.queue.shift();
    if (next) {
      try {
        if (next.kind === "remove") {
          this.sb.remove(next.start, next.end);
        } else {
          this.sb.appendBuffer(next.bytes as Uint8Array<ArrayBuffer>);
          this.wentIn(next.group);
        }
      } catch (error) {
        if (error instanceof DOMException && error.name === "QuotaExceededError" && next.kind === "append") {
          this.makeRoom(next);
          return;
        }
        this.handleMseFailure(String(error));
      }
      return;
    }
    if (this.eof && this.ms?.readyState === "open") {
      try { this.ms.endOfStream(); } catch { /* ignore */ }
    }
    // The playhead may stand at a hole by now. A clock that stands says nothing more.
    this.maybePull();
  }

  /** What to know later of a fragment that is about to go in. A read from the very start shows everything later than the
   * others do: by the pictures that wait for those they build on, or by all that stayed in the file from before the start
   * when a clip was cut without encoding it again. It doesn't say by how much, but by less than its second group starts at.
   * So that much earlier is where to read on from. */
  private groupOf(bytes: Uint8Array): Group {
    const { decodes, shows, lasts, size } = fragmentPictures(bytes);
    const at = shows / this.timescale, start = at + this.sb!.timestampOffset;
    if (this.lateBy === undefined) this.lateBy = decodes / this.timescale < 0.25 ? Infinity : 0;
    else if (this.lateBy === Infinity) this.lateBy = at;
    return { start, end: start + lasts / this.timescale, size, ask: Math.max(0, at - this.lateBy) };
  }

  /** Keeps what went in, to know later what is held and where it can be cut. What it took the place of is gone: the groups of
   * a read follow on from each other, so also any other between the one before and this one. A fragment that doesn't say when
   * it starts does so where what is held ends. */
  private wentIn(group: Group) {
    if (!(group.start >= 0)) group.start = group.ask = this.bufferedRangeAt(this.video.currentTime)?.[1] ?? NaN;
    const before = this.lastIn < group.start ? this.lastIn : group.start - 0.001;
    this.lastIn = group.start;
    const at = this.groups.findLastIndex(g => g.start <= before) + 1;
    let after = at;
    while (this.groups[after] && this.groups[after]!.start < group.end - 0.001) after++;
    this.groups.splice(at, after - at, group);
  }

  /** How far footage can be removed so that all from `t` on stays. WebKit goes on from there to the next keyframe, as
   * pictures build on the ones before. So this is a moment before the last keyframe up to `t`: WebKit rounds, and pictures
   * stored behind a keyframe can show before it. */
  private removableTo(t: number) {
    return (this.groups.findLast(g => g.start <= t)?.start ?? 0) - 0.25;
  }

  /** The buffer refused a fragment. Drop what has been watched and what lies elsewhere, never footage about to play:
   * the playhead would stop at the hole. */
  private makeRoom(refused: AppendItem) {
    if (!this.sb || this.sb.updating) return;
    const cur = this.video.currentTime;
    const held = this.bufferedRangeAt(cur);
    const removals: QueueItem[] = [];
    try {
      const b = this.sb.buffered;
      for (let i = 0; i < b.length; i++) {
        const start = b.start(i);
        const end = start === held?.[0] ? this.removableTo(cur - 1) : b.end(i);
        if (start < end) removals.push({ kind: "remove", start, end });
      }
    } catch { /* ignore */ }
    if (removals.length && !refused.retried) {
      this.queue.unshift(...removals, { ...refused, retried: true });
      this.drain();
      return;
    }
    // Only playing makes room now. Let go of the download, and read on from here once half of what is held has played.
    const ahead = held ? held[1] - cur : 0;
    if (ahead < 1) {
      this.handleMseFailure("quota-exceeded");
      return;
    }
    this.refillAtMost = ahead / 2;
    this.abortFetch();
    this.eof = false;
    this.queue = [];
  }

  /** A read starts at the keyframe before the moment asked for. What is held from there stays out: put in again just
   * before it plays, it stops WebKit for a sixth of a second. */
  private enqueue(fragments: Uint8Array[]) {
    for (const bytes of fragments) {
      const group = this.groupOf(bytes);
      if (!(group.start < this.heldUntil)) this.queue.push({ kind: "append", bytes, group });
    }
  }

  /** Lines a read that begins with this fragment up with what is held, as the engine may have timed that one later. Footage
   * that goes in over the end of what is held takes the pictures before it along, and WebKit can stop at that hole for good. */
  private lineUp(fragment: Uint8Array) {
    const { shows, size } = fragmentPictures(fragment), at = shows / this.timescale;
    const held = this.groups.find(g => g.size === size && g.start > at - 0.001);
    this.sb!.timestampOffset = held ? held.start - at : 0;
  }

  private maybePull() {
    if (this.disposed || this.state !== "mse" || !this.sb || this.reading) return;
    // What was read has to go in first. Only then does the buffer say where the next has to come from.
    if (this.video.paused || this.video.ended || this.queue.length || this.sb.updating) return;
    const t = this.video.currentTime;
    const rng = this.bufferedRangeAt(t);
    const end = rng ? rng[1] : t, ahead = end - t;
    if (end > this.mendedAt + 0.01) this.mendedAt = NaN;
    // What went in last lies beyond a hole, or the playhead was put back to footage from before it. After a seek it may
    // still have to take a small step to the first picture.
    const latest = this.bufferedRangeAt(this.lastIn);
    const hole = !!latest && latest[0] > (rng ? end : t + 0.25);
    const toEnd = !hole && this.duration > 0 && end >= this.duration - 0.5;
    // Reading on brings the last group once more before the next one. When they are long, that takes a while.
    const last = rng && this.groups.findLast(g => g.start < end - 0.001);
    const refill = Math.min(this.refillAtMost, Math.max(REFILL_SECONDS, last && (last.end - last.start) * 2 || 0));
    if (ahead >= Math.max(LOOKAHEAD_SECONDS, refill + REFILL_SECONDS)) {
      // WebKit goes on loading a response nobody reads, gigabytes of it for a long clip, and hands it all to the next read.
      if (this.reader && !toEnd) this.abortFetch();
      return;
    }
    // More of the same read doesn't get to the playhead.
    if (hole) this.abortFetch();

    if (!this.reader) {
      if (ahead > refill) return;
      if (this.eof && !hole && (!rng || !this.duration || toEnd)) return;
      // Before a hole the last group may have lost pictures, and a read that came to its end may have stopped between two
      // keyframes. That group has to go in again. If that has brought nothing, only the file can play on.
      const again = hole || this.eof;
      if (again && this.mendedAt >= 0) {
        if (hole) this.handleMseFailure("hole");
        return;
      }
      void this.continueFrom(last ? last.ask + 0.001 : rng ? Math.max(0, end - 0.1) : t,
        last ? last.start + (again ? -0.001 : 0.001) : NaN, again ? end : NaN);
      return;
    }

    this.reading = true;
    const reader = this.reader;
    const framer = this.framer!;
    const gen = this.generation;
    void (async () => {
      try {
        const res = await this.readNextFragments(reader, framer, this.pendingMoof);
        if (this.disposed || this.generation !== gen || this.reader !== reader) return;
        this.pendingMoof = res.pendingMoof;
        if (res.eof) {
          this.eof = true;
          this.reader = null;
          this.framer = null;
        }
        if (res.fragments.length) {
          const watched = this.removableTo(this.video.currentTime - BEHIND_SECONDS);
          try {
            if (this.sb && this.sb.buffered.length && this.sb.buffered.start(0) < watched - EVICT_HYSTERESIS_SECONDS) {
              this.queue.push({ kind: "remove", start: 0, end: watched });
            }
          } catch { /* ignore */ }
          this.enqueue(res.fragments);
        }
      } catch {
        // A rejected reader stays rejected. Retire it before drain can read it again.
        // A pause or newer seek has already let go of its reader.
        if (this.generation === gen && this.reader === reader) this.handleMseFailure("stream-read");
      } finally {
        if (this.generation === gen) {
          this.reading = false;
          this.drain();
        }
      }
    })();
  }

  private async continueFrom(from: number, heldUntil: number, mendedAt: number) {
    if (!this.directUrl || this.reading || this.state !== "mse") return;
    const url = this.directUrl;
    const gen = ++this.generation;
    const signal = this.beginFetch();
    this.reading = true;
    this.eof = false;
    try {
      const fetched = await this.fetchStart(url, from, signal);
      if (signal.aborted || this.generation !== gen || this.state !== "mse" || !this.sb || !this.ms) return;
      if (!fetched?.fragments.length) return this.handleMseFailure("stream-continuation");
      if (this.sb.updating) {
        await new Promise<void>(resolve => this.sb!.addEventListener("updateend", () => resolve(), { once: true }));
      }
      if (signal.aborted || this.generation !== gen || this.state !== "mse" || !this.sb || !this.ms) return;
      if (this.ms.readyState === "open") this.sb.abort();
      this.lineUp(fetched.fragments[0]!);
      this.heldUntil = this.lastIn = heldUntil;
      this.mendedAt = mendedAt;
      this.lateBy = undefined;
      this.enqueue(fetched.fragments);
      this.reader = fetched.eof ? null : fetched.reader;
      this.framer = fetched.eof ? null : fetched.framer;
      this.pendingMoof = fetched.pendingMoof;
      this.eof = fetched.eof;
    } catch {
      if (!signal.aborted && this.generation === gen) this.handleMseFailure("stream-continuation");
    } finally {
      if (this.generation === gen) {
        this.reading = false;
        this.drain();
      }
    }
  }

  private async restartAt(target: number) {
    if (!this.directUrl || this.state !== "mse") return;
    const url = this.directUrl;
    const gen = ++this.generation;
    const signal = this.beginFetch();
    this.queue = [];
    this.eof = false;
    this.reading = true;
    try {
      const fetched = await this.fetchStart(url, target, signal);
      if (signal.aborted || this.generation !== gen || this.state !== "mse" || !this.sb || !this.ms) return;
      if (!fetched?.fragments.length) return this.handleMseFailure("stream-seek");
      if (this.sb.updating) {
        await new Promise<void>(resolve => this.sb!.addEventListener("updateend", () => resolve(), { once: true }));
      }
      if (signal.aborted || this.generation !== gen || this.state !== "mse" || !this.sb || !this.ms) return;
      if (this.ms.readyState === "open") this.sb.abort();
      // Keep distant disjoint ranges bounded across repeated seeks.
      try {
        const b = this.sb.buffered;
        if (b.length >= 3) {
          for (let i = 0; i < b.length; i++) {
            const s = b.start(i);
            const e = b.end(i);
            if (e < target - BEHIND_SECONDS || s > target + LOOKAHEAD_SECONDS) {
              this.queue.push({ kind: "remove", start: s, end: e });
            }
          }
        }
      } catch { /* ignore */ }
      this.sb.timestampOffset = 0;
      this.heldUntil = this.lastIn = NaN;
      this.lateBy = undefined;
      this.enqueue(fetched.fragments);
      this.reader = fetched.eof ? null : fetched.reader;
      this.framer = fetched.eof ? null : fetched.framer;
      this.pendingMoof = fetched.pendingMoof;
      this.eof = fetched.eof;
      this.reading = false;
      this.drain();
      // Nudge past tiny AAC priming lead once appended so WebKit never waits on a sub-frame leading gap.
      const onSeekLanded = () => {
        if (this.disposed || this.generation !== gen || !this.sb) return;
        try {
          const b = this.sb.buffered;
          const cur = this.video.currentTime;
          for (let i = 0; i < b.length; i++) {
            const start = b.start(i);
            if (cur < start && start - cur < 0.25) {
              this.video.currentTime = start;
              this.openingSeek = this.video.currentTime;
              return;
            }
          }
          // Room had to be made before it could go in.
          if (!this.bufferedRangeAt(cur)) onceUpdated();
        } catch { /* ignore */ }
      };
      const onceUpdated = () => this.sb?.addEventListener("updateend", () => onSeekLanded(), { once: true });
      if (this.sb.updating) onceUpdated();
      else onSeekLanded();
    } catch {
      if (!signal.aborted && this.generation === gen) this.handleMseFailure("stream-seek");
    }
  }

  private handleMseFailure(reason: string) {
    if (this.disposed || this.state !== "mse") return;
    const url = this.directUrl;
    const resumePlay = !this.pausedExternally && !this.video.ended && (this.resumeAfterSwap || !this.video.paused);
    const at = this.preview?.requestedTime ?? (this.video.readyState >= 1 && (!this.video.error || this.video.currentTime > 0)
      ? this.video.currentTime : this.lastKnownTime);
    if (this.preview) this.previewUnavailable = true;
    else if (url) rememberUnsupported(url);
    playbackLog("fast-stream fallback", { el: logId(this.video), reason, at });
    void this.restoreDirect(at, resumePlay);
  }

  private async restoreDirect(at: number, resumePlay: boolean) {
    const gen = ++this.generation;
    const url = this.directUrl;
    this.teardownMse();
    if (this.disposed || this.parked || !url) return;
    const v = this.video;
    const targetRate = v.playbackRate;
    this.pausedExternally = false;
    this.resumeAfterSwap = resumePlay;
    this.pendingSeek = undefined;
    this.pendingRate = undefined;
    swappingVideos.add(v);
    let shouldPlay = false;
    try {
      const loaded = new Promise<boolean>(resolve => {
        const ready = () => finish(true);
        const finish = (opened: boolean) => {
          this.cancelRestoreWait = null;
          v.removeEventListener("loadedmetadata", ready);
          resolve(opened);
        };
        this.cancelRestoreWait = () => finish(false);
        v.addEventListener("loadedmetadata", ready, { once: true });
      });
      v.src = url;
      this.pendingRate = undefined;
      if (!await loaded) return;
      if (this.disposed || this.parked || this.generation !== gen || this.directUrl !== url) return;
      const targetAt = this.pendingSeek ?? at;
      this.pendingSeek = undefined;
      if (v.readyState >= 1) {
        const clamped = Number.isFinite(v.duration) ? Math.min(Math.max(0, targetAt), v.duration) : Math.max(0, targetAt);
        v.currentTime = clamped;
      }
      const finalRate = this.pendingRate ?? targetRate;
      this.pendingRate = undefined;
      v.defaultPlaybackRate = finalRate;
      v.playbackRate = finalRate;
      shouldPlay = this.resumeAfterSwap && !this.pausedExternally;
    } finally {
      if (this.generation === gen) {
        this.cancelRestoreWait = null;
        swappingVideos.delete(v);
      }
    }
    if (this.disposed || this.parked || this.generation !== gen) return;
    if (shouldPlay) {
      await this.playAfterSwap();
      if (this.pausedExternally && !this.disposed && this.generation === gen) v.pause();
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPreparation();
    this.video.removeEventListener("loadeddata", this.preparePreview);
    this.video.removeEventListener("seeked", this.preparePreview);
    this.generation++;
    this.cancelRestoreWait?.();
    swappingVideos.delete(this.video);
    this.video.removeEventListener("error", this.onVideoError, true);
    this.video.removeEventListener("play", this.onPlay);
    this.video.removeEventListener("playing", this.onPlaying);
    this.video.removeEventListener("ratechange", this.onRateChange);
    this.video.removeEventListener("pause", this.onPause);
    this.video.removeEventListener("timeupdate", this.onTimeUpdate);
    this.video.removeEventListener("seeking", this.onSeeking);
    this.teardownMse();
  }
}

/**
 * Attach smooth >2× MSE playback management to a `<video>` element.
 * Returns a cleanup function that aborts any in-flight stream and releases MediaSource URLs.
 */
export function attachFastFileStream(video: HTMLVideoElement, initialUrl?: string, parked = false, preview = false): () => void {
  controllers.get(video)?.dispose();
  const controller = new FastFileStreamController(video, initialUrl, parked, preview);
  controllers.set(video, controller);
  return () => {
    if (controllers.get(video) === controller) controllers.delete(video);
    controller.dispose();
  };
}
