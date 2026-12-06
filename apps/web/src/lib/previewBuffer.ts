import { loggedFetch } from "./client";

export interface PreviewChunk {
  bytes: Uint8Array<ArrayBuffer>;
  /** The server's exact next keyframe. Audio packet boundaries can differ from this clock. */
  next: string | null;
}

export async function fetchPreviewChunk(url: string, start: number | string, signal: AbortSignal, continuation = false): Promise<PreviewChunk> {
  const request = new URL(url, globalThis.location?.href ?? "http://127.0.0.1/");
  request.searchParams.set("fmp4", "preview");
  request.searchParams.set("start", String(start));
  request.searchParams.set("seconds", continuation ? "4" : "1");
  if (continuation) request.searchParams.set("continue", "1");
  else request.searchParams.delete("continue");
  const response = await loggedFetch(request.href, { signal });
  const next = response.headers.get("X-Scarlet-Next-Start");
  if (!response.ok || !next || (next !== "end" && !(Number.isFinite(+next) && +next > +start))) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Invalid preview response");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Empty preview response");
  return { bytes, next: next === "end" ? null : next };
}

interface Read {
  start: number | string;
  continuation: boolean;
  abort: AbortController;
  chunk?: PreviewChunk;
  trimmed?: boolean;
}

const GAP = 0.05;

/** One contiguous window owns one continuation cursor. A distant seek replaces both
 * together, keeping the old picture available until the new bytes have arrived. */
export class PreviewBuffer {
  private next: string | null;
  private read?: Read;
  private landing?: number;
  private disposed = false;
  private deadline?: ReturnType<typeof setTimeout>;
  private target?: { time: number; started: number; retried: boolean; deadline: ReturnType<typeof setTimeout> };

  constructor(
    private video: HTMLVideoElement,
    private ms: MediaSource,
    private sb: SourceBuffer,
    private url: string,
    private duration: number,
    first: PreviewChunk,
    private fail: (reason: string) => void,
  ) {
    this.next = first.next;
    video.addEventListener("seeked", this.confirm, true);
    video.addEventListener("timeupdate", this.confirm, true);
    video.addEventListener("canplay", this.confirm, true);
    sb.addEventListener("updateend", this.ready);
    sb.addEventListener("error", this.error);
    ms.addEventListener("sourceclose", this.error);
  }

  get requestedTime() { return this.target?.time; }

  seek(time: number) {
    const at = Math.min(this.duration, Math.max(0, time));
    clearTimeout(this.target?.deadline);
    // Even a buffered seek can stall without another media event.
    this.target = { time: at, started: performance.now(), retried: false,
      deadline: setTimeout(() => this.stop("preview-seek-timeout"), 2500) };
    this.video.currentTime = at;
    // Start the read now. WebKit can queue seeking behind the previous decode.
    this.update(true);
  }

  // WebKit can clear seeking and put the *previous* clock back when two
  // distant clicks overlap. Repair it before the transport reads that clock
  // or starts Play. Give the ordinary file the last click if this repeats.
  private confirm = (event: Event) => {
    const { video, target } = this;
    if (!target || video.seeking || video.error) return;
    const delta = video.currentTime - target.time;
    const elapsed = (performance.now() - target.started) / 1000;
    const advance = video.paused ? 0 : elapsed * video.playbackRate;
    if (delta >= -0.001 && delta <= advance + 0.001) {
      if (video.readyState < 2) return;
      clearTimeout(target.deadline);
      this.target = undefined;
      return;
    }
    event.stopImmediatePropagation();
    if (target.retried) return this.stop("preview-seek");
    target.retried = true;
    video.currentTime = target.time;
    this.update(true);
  };

  // A disconnected peer or a stalled decoder can leave a seek pending without
  // an error. Only real progress buys more time, never a playback clock tick.
  private expectProgress() {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.stop("preview-timeout"), 5000);
  }

  private ready = () => this.update();
  private error = () => this.stop("preview-buffer");

  private stop(reason: string) {
    if (this.disposed) return;
    this.dispose();
    this.fail(reason);
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.deadline);
    clearTimeout(this.target?.deadline);
    this.video.removeEventListener("seeked", this.confirm, true);
    this.video.removeEventListener("timeupdate", this.confirm, true);
    this.video.removeEventListener("canplay", this.confirm, true);
    this.read?.abort.abort();
    this.read = undefined;
    this.sb.removeEventListener("updateend", this.ready);
    this.sb.removeEventListener("error", this.error);
    this.ms.removeEventListener("sourceclose", this.error);
  }

  update(seek = false) {
    if (this.disposed) return;
    try {
      this.pump(seek);
    } catch (error) {
      this.stop(String(error));
    }
  }

  private pump(seek: boolean) {
    const { video, ms, sb } = this;
    let t = this.requestedTime ?? video.currentTime;
    if (seek && this.read && !this.read.continuation && this.read.start !== t) {
      this.read.abort.abort();
      this.read = undefined;
    }
    if (sb.updating) return;
    // EOF can shorten the clock. Never truncate an AAC packet extending past it.
    if (ms.readyState === "open" && !(ms.duration >= this.duration)) {
      ms.duration = this.duration;
      if (sb.updating) return;
    }

    const landing = this.landing;
    this.landing = undefined;
    const ranges = sb.buffered;
    const end = ranges.length ? ranges.end(ranges.length - 1) : 0;
    let covered = false;
    for (let i = 0; i < ranges.length; i++) {
      const start = ranges.start(i);
      // Only bridge floating-point rounding between packets. A real frame
      // immediately before the buffered range needs a new read, even at 60 fps.
      if (t < start && start - t < 1e-6) video.currentTime = t = start;
      if (start <= t && t < ranges.end(i)) { covered = true; break; }
    }
    // At EOF the shorter track can stop one packet before the original duration.
    if (this.next === null && ranges.length && t >= end && end >= this.duration - GAP) covered = true;
    const continuation = covered || (ranges.length > 0 && t >= end && t - end <= GAP && this.next !== null);
    if (covered && (this.next === null || video.paused || end - t >= 10)) {
      clearTimeout(this.deadline);
      this.read?.abort.abort();
      this.read = undefined;
      if (this.next === null && ms.readyState === "open") ms.endOfStream();
      return;
    }
    const start = continuation ? this.next! : t;
    if (!continuation && landing === t) return this.stop("preview-missing-frame");
    if (this.read?.start !== start || this.read.continuation !== continuation) {
      this.read?.abort.abort();
      const read: Read = { start, continuation, abort: new AbortController() };
      this.read = read;
      this.expectProgress();
      void fetchPreviewChunk(this.url, start, read.abort.signal, continuation).then(chunk => {
        if (this.read !== read) return;
        read.chunk = chunk;
        this.update();
      }, () => {
        if (this.read === read) this.stop("preview-read");
      });
      return;
    }

    const read = this.read;
    if (!read.chunk) return;
    this.expectProgress();
    if (!read.trimmed && ranges.length) {
      read.trimmed = true;
      if (!continuation) return sb.remove(0, Infinity);
      if (ranges.start(0) < t - 10) return sb.remove(0, t - 6);
    }
    this.read = undefined;
    this.landing = continuation ? undefined : t;
    this.next = read.chunk.next;
    sb.appendBuffer(read.chunk.bytes);
  }
}
