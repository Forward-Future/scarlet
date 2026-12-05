import { firstIndex, type TimeRange } from "@scarlet/timeline";
import { api, loggedFetch, readLoggedBody } from "./client";
import { logId, mediaState, playbackLog, playbackLogging, timeRanges } from "./playbackLog";

type Load = (range: TimeRange, signal: AbortSignal) => Promise<ArrayBuffer>;

// Keep compressed fragments for return visits after they leave the decoder's sliding window.
const RECENT_BYTES = 32 * 1024 * 1024;
const RECENT_SECTIONS = 24;
// Native media timestamps may round to either side of a canonical section boundary.
const SECTION_EDGE = 0.001;
// A seek can finish a frame away, or a playing element can already have advanced when WebKit reports it.
const SEEK_LANDING_TOLERANCE = 0.05;

export function playbackLoader(projectId: string, version: string): Load {
  // Keep the volume consistent across concurrent requests and seeks in this decoder.
  const stream = crypto.randomUUID();
  return async (range, signal) => {
    signal.throwIfAborted();
    const url = new URL(api.fileUrl(`/projects/${encodeURIComponent(projectId)}/renders`));
    url.searchParams.set("wait", "1");
    url.searchParams.set("stream", stream);
    const response = await loggedFetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "playback", quality: "preview", version, range }), signal });
    if (!response.ok) {
      const body = await readLoggedBody(response, () => response.json()).catch(() => undefined);
      throw new Error(body?.error?.message || "Couldn’t load the preview file.");
    }
    const bytes = await readLoggedBody(response, () => response.arrayBuffer());
    signal.throwIfAborted();
    return bytes;
  };
}

/** One native media clock for the entire cut, including seeks into unrendered sections. */
export function openCutStream(video: HTMLVideoElement, segments: TimeRange[], start: number, load: Load, fail: (error: unknown) => void, loop?: TimeRange,
  parkedAt?: () => number | undefined, reviewBufferEnd?: () => number | undefined) {
  // Keep the engine's canonical segment boundaries so review and full playback share the cache.
  const ranges = loop ? segments.filter(range => range.end > loop.start && range.start < loop.end) : segments;
  const duration = Math.min(ranges.at(-1)?.end ?? 0, loop?.end ?? Infinity);
  if (!duration) throw new Error("This video is empty.");
  const type = typeof MediaSource === "undefined" ? undefined : ["fLaC", "flac"]
    .map(codec => `video/mp4; codecs="avc1.640028,${codec}"`)
    .find(mime => MediaSource.isTypeSupported(mime));
  if (!type) throw new Error("This device cannot play segmented previews.");
  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  let buffer: SourceBuffer | undefined;
  let wanted = start >= duration ? loop?.start ?? 0 : start;
  let seekState: "pending" | "restoring" | "landed" = "pending";
  let disposed = false;
  const loading = new Map<number, AbortController>();
  const staged = new Map<number, ArrayBuffer>();
  let appended = -1;
  let preroll: { first: number; last: number; lastDone: number; onProgress?: (done: number, total: number) => void; finish(error?: Error): void } | undefined;
  let seekTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let settledAt = -1;
  const failedSections = new Set<number>();
  const ready = new Set<number>();
  const recent = new Map<number, ArrayBuffer>();
  let recentBytes = 0;
  const ahead = loop ? 2 : 4;
  const ends = ranges.map(range => range.end);
  const indexAt = (time: number) => Math.min(ends.length - 1, firstIndex(ends, end => time < end));
  const position = () => seekState === "landed" && video.readyState >= 1 ? video.currentTime : wanted;
  // Save the workers for the next edit instead of fetching past the review's stop.
  // Only limit lookahead. A manual seek beyond it still plays on normally.
  const limitAhead = (time: number, last: number) => {
    const end = reviewBufferEnd?.();
    return end !== undefined && time <= end ? Math.min(last, indexAt(end)) : last;
  };
  /** How many of the sections from `first` to `last` the buffer holds. */
  const readyIn = (first: number, last: number) => {
    let done = 0;
    for (let i = first; i <= last; i++) if (ready.has(i)) done++;
    return done;
  };
  const id = logId(source, "s");
  playbackLog("stream open", { id, el: logId(video), sections: ranges.length, duration, start: wanted, loop: loop && [loop.start, loop.end], type });
  /** Which sections the stream holds and waits for, by number. */
  const held = () => ({ at: indexAt(position()), ready: [...ready].sort((a, b) => a - b), appending: appended < 0 ? undefined : appended,
    staged: [...staged.keys()], loading: [...loading.keys()] });
  /**
   * Sections that sit side by side must play as one. A hole between two of them is a break in the sound and a held
   * frame every time playback crosses it, so say where it is and how wide.
   */
  function reportHoles() {
    const buffered = timeRanges(buffer?.buffered);
    for (let i = 1; i < buffered.length; i++) {
      const from = buffered[i - 1]![1], to = buffered[i]![0];
      const before = indexAt(from - 1e-3), after = indexAt(to + 1e-3);
      if (ready.has(before) && ready.has(after) && after - before <= 1) playbackLog("stream hole", { id, from, to, ms: (to - from) * 1000, between: [before, after] });
    }
  }

  function stop(error: unknown) {
    if (disposed) return;
    playbackLog("stream failed", { id, error: String(error), ...held(), ...mediaState(video) });
    dispose();
    fail(error);
  }

  function remember(index: number, bytes: ArrayBuffer) {
    if (bytes.byteLength > RECENT_BYTES) return;
    recentBytes -= recent.get(index)?.byteLength ?? 0;
    recent.delete(index);
    recent.set(index, bytes);
    recentBytes += bytes.byteLength;
    while (recent.size > RECENT_SECTIONS || recentBytes > RECENT_BYTES) {
      const oldest = recent.keys().next().value!;
      recentBytes -= recent.get(oldest)!.byteLength;
      recent.delete(oldest);
    }
  }

  const haveOrLoading = (index: number) => ready.has(index) || index === appended || staged.has(index) || recent.has(index) || loading.has(index);

  function request(index: number, current: number, neededThrough: number) {
    if (haveOrLoading(index) || (failedSections.has(index) && (index < current || index > neededThrough))) return;
    const abort = new AbortController();
    loading.set(index, abort);
    const asked = performance.now();
    playbackLog("stream load", { id, section: index, range: [ranges[index]!.start, ranges[index]!.end], at: current });
    void load(ranges[index]!, abort.signal).then(bytes => {
      if (abort.signal.aborted) return;
      playbackLog("stream loaded", { id, section: index, ms: performance.now() - asked, bytes: bytes.byteLength, t: position() });
      loading.delete(index);
      failedSections.delete(index);
      staged.set(index, bytes);
      pump();
    }, error => {
      if (abort.signal.aborted) return;
      playbackLog("stream load-failed", { id, section: index, ms: performance.now() - asked, error: String(error) });
      loading.delete(index);
      const time = position();
      const required = index >= indexAt(time) && index <= indexAt(time + SECTION_EDGE)
        || preroll && index >= preroll.first && index <= preroll.last;
      if (failedSections.has(index) && required) stop(error);
      else { failedSections.add(index); pump(); }
    }).catch(stop);
  }

  function pump() {
    if (!buffer || disposed || seekTimer !== undefined) return;
    try {
      const time = position();
      const current = indexAt(time);
      // A seek just before a seam can wait for the first frame on its far side.
      const landingSection = indexAt(time + SECTION_EDGE);
      // WebKit can finish the previous seek while the next cut is loading. Keep feeding the requested
      // destination until it can play, then correct a stale landing with a seek into buffered media.
      if (seekState !== "landed" && video.readyState >= 1 && ready.has(current) && ready.has(landingSection)) {
        if (Math.abs(video.currentTime - time) <= SEEK_LANDING_TOLERANCE) {
          if (!video.seeking) seekState = "landed";
        } else if (seekState === "pending" || !video.seeking) {
          seekState = "restoring";
          playbackLog("stream restore-seek", { id, from: video.currentTime, to: time });
          video.currentTime = time;
        }
      }
      // A short After audition buffers its lead-in and tail before the media clock starts. Rendering
      // the section after the join can take longer than the entire lead-in on a cold project.
      if (preroll) {
        const done = readyIn(preroll.first, preroll.last);
        const total = preroll.last - preroll.first + 1;
        if (done !== preroll.lastDone) {
          preroll.lastDone = done;
          preroll.onProgress?.(done, total);
        }
        if (done >= total) preroll.finish();
      }
      let last = current;
      const playing = !video.paused;
      // Standby decodes a short lead-in by playing it muted. Fetch through its target, including a seam
      // it crosses, without spending foreground requests on the following seconds or an idle neighbor.
      const parked = parkedAt?.();
      if (parked !== undefined) {
        if (playing) last = Math.min(current + ahead, indexAt(parked));
      } else if (playing) {
        // Keep both workers fed even when the second fragment arrives before the first.
        // Appends still wait for the playhead, and the usual lookahead bounds the work.
        last += ahead;
      } else if (ready.has(current) && current + 1 < ranges.length && !document.hidden && !video.closest("[hidden]")) {
        if (settledAt === current) last++;
        else idleTimer ??= setTimeout(() => { idleTimer = undefined; settledAt = current; pump(); }, 450);
      }
      const neededThrough = Math.max(landingSection, preroll?.last ?? current);
      last = Math.max(neededThrough, Math.min(limitAhead(time, last), ranges.length - 1));
      // Encoders may finish out of order. Keep native appends ordered and let fetching
      // overlap both the previous append and eviction after a long jump.
      for (let i = current; i <= last && loading.size < 2; i++) request(i, current, neededThrough);
      if (buffer.updating || appended >= 0) return;
      // Removing buffered media during a seek can strand WebKit at a cut even after the next section arrives.
      // Keep appending the destination and let seeked resume eviction in both directions.
      if (seekState === "landed" && !video.seeking) {
        const keep = (i: number) => (i >= current - 1 && i <= current + ahead) || (!!loop && i === 0);
        const evict = [...ready].filter(i => !keep(i)).sort((a, b) => a - b);
        if (evict.length) {
          const kept = [...ready].filter(keep).sort((a, b) => a - b);
          const first = evict[0]!;
          let prevKept: number | undefined;
          let nextKept: number | undefined;
          for (const i of kept) {
            if (i < first) prevKept = i;
            else if (nextKept === undefined) nextKept = i;
          }
          const group = nextKept === undefined ? evict : evict.filter(i => i < nextKept);
          for (const i of group) ready.delete(i);
          // Removing through a kept seam can erase the next keyframe or trim the preceding section's tail.
          // Sweep all the way from the prior kept seam (or 0) to the next kept seam (or end) so 1 ms
          // margins left behind on earlier evictions never accumulate into orphaned ranges during playback.
          const leftMargin = prevKept === undefined ? 0
            : Math.min(SECTION_EDGE, (ranges[prevKept + 1]!.end - ranges[prevKept + 1]!.start) / 3);
          const rightMargin = nextKept === undefined ? 0
            : Math.min(SECTION_EDGE, (ranges[nextKept - 1]!.end - ranges[nextKept - 1]!.start) / 3);
          const from = prevKept === undefined ? 0 : ranges[prevKept]!.end + leftMargin;
          const to = nextKept === undefined ? ranges.at(-1)!.end : ranges[nextKept]!.start - rightMargin;
          playbackLog("stream evict", { id, sections: group, from, to, at: current, t: position() });
          buffer.remove(from, to);
          return;
        }
      }
      let index = current;
      while (ready.has(index)) index++;
      if (index === ranges.length && loop && !ready.has(0) && playing) {
        index = 0;
        if (loading.size < 2) request(0, current, neededThrough);
      }
      if (index === ranges.length) {
        if (current === ranges.length - 1 && source.readyState === "open") { playbackLog("stream end", { id }); source.endOfStream(); }
        return;
      }
      if (index > last) return;
      const range = ranges[index]!;
      const bytes = staged.get(index) ?? recent.get(index);
      if (!bytes) return;
      staged.delete(index);
      remember(index, bytes);
      buffer.timestampOffset = range.start;
      appended = index;
      playbackLog("stream append", { id, section: index, offset: range.start, bytes: bytes.byteLength, t: position(), playing });
      buffer.appendBuffer(bytes);
    } catch (error) { stop(error); }
  }
  function updated() {
    if (appended >= 0) {
      ready.add(appended);
      if (playbackLogging()) {
        playbackLog("stream appended", { id, section: appended, buf: timeRanges(buffer?.buffered), t: position() });
        reportHoles();
      }
    }
    appended = -1;
    pump();
  }
  function open() {
    try {
      buffer = source.addSourceBuffer(type!);
      buffer.addEventListener("updateend", updated);
      buffer.addEventListener("error", decodeError);
      source.duration = duration;
      if (loop) buffer.appendWindowEnd = duration;
      video.currentTime = wanted;
      pump();
    } catch (error) { stop(error); }
  }
  function decodeError() { stop(new Error("Couldn’t decode this section of the video.")); }
  function seek(time: number) {
    const target = indexAt(time);
    playbackLog("stream seek", { id, to: time, section: target, have: ready.has(target) || recent.has(target), playing: !video.paused }, `${id}:seek`);
    wanted = time;
    seekState = "pending";
    clearTimeout(idleTimer);
    idleTimer = undefined;
    settledAt = -1;
    if (video.readyState < 1) video.currentTime = time;
    // A small jump through a cold cut often needs exactly the fragments already rendering.
    // Keep the contiguous run only. A missing destination or gap always gets a slot first.
    let keepThrough = target;
    if (parkedAt?.() === undefined) {
      const last = limitAhead(time, target + (video.paused ? 1 : ahead));
      while (keepThrough < last && haveOrLoading(keepThrough)) keepThrough++;
    }
    for (const [index, abort] of loading) {
      if (index >= target && index <= keepThrough) continue;
      abort.abort();
      loading.delete(index);
    }
    for (const [index, bytes] of staged) {
      if (index === target) continue;
      remember(index, bytes);
      staged.delete(index);
    }
    failedSections.clear();
    clearTimeout(seekTimer);
    seekTimer = setTimeout(finishSeek, ready.has(target) || recent.has(target) ? 0 : 70);
  }
  function finishSeek() {
    if (seekTimer === undefined) return;
    clearTimeout(seekTimer);
    seekTimer = undefined;
    pump();
  }
  /** Playback ran out of media: say what the stream had on hand and what it was still fetching. */
  function starved() { playbackLog("stream waiting", { id, ...held(), buf: timeRanges(buffer?.buffered), t: video.currentTime }); }
  function dispose() {
    if (disposed) return;
    disposed = true;
    preroll?.finish(new DOMException("The stream closed.", "AbortError"));
    playbackLog("stream close", { id, t: position(), playing: !video.paused });
    video.removeEventListener("waiting", starved);
    clearTimeout(seekTimer);
    clearTimeout(idleTimer);
    for (const abort of loading.values()) abort.abort();
    staged.clear();
    recent.clear();
    source.removeEventListener("sourceopen", open);
    buffer?.removeEventListener("updateend", updated);
    buffer?.removeEventListener("error", decodeError);
    video.removeEventListener("error", decodeError);
    for (const event of events) video.removeEventListener(event, pump);
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
  const events = ["timeupdate", "seeking", "seeked", "play", "waiting"];
  for (const event of events) video.addEventListener(event, pump);
  video.addEventListener("error", decodeError);
  video.addEventListener("waiting", starved);
  source.addEventListener("sourceopen", open, { once: true });
  video.src = url;
  function bufferThrough(start: number, end: number, signal: AbortSignal, onProgress?: (done: number, total: number) => void) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      if (disposed) throw new DOMException("The stream closed.", "AbortError");
      // One preroll at a time: the one before ends here, and its own late abort can't clear this one.
      preroll?.finish(new DOMException("Playback cancelled.", "AbortError"));
      const abort = () => finish(new DOMException("Playback cancelled.", "AbortError"));
      const finish = (error?: Error) => {
        signal.removeEventListener("abort", abort);
        if (preroll === entry) preroll = undefined;
        if (error) reject(error);
        else resolve();
      };
      const first = indexAt(start), last = indexAt(Math.max(start, end - SECTION_EDGE));
      const entry = { first, last, lastDone: -1, onProgress, finish };
      preroll = entry;
      if (onProgress && !buffer) {
        const done = readyIn(first, last);
        entry.lastDone = done;
        onProgress(done, last - first + 1);
      }
      signal.addEventListener("abort", abort, { once: true });
      pump();
    });
  }
  return { seek, finishSeek, sourceTime: position, bufferThrough, dispose };
}
