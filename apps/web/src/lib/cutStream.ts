import { firstIndex, type TimeRange } from "@scarlet/timeline";
import { api, loggedFetch, readLoggedBody } from "./client";
import { logId, mediaState, playbackLog, playbackLogging, timeRanges } from "./playbackLog";

type Priority = "standby" | "next" | "ahead" | "playback";
interface Pending { abort: AbortController; priority: Priority }
interface Load {
  (range: TimeRange, signal: AbortSignal, priority: Priority): Promise<ArrayBuffer>;
  setPriority?(signal: AbortSignal, priority: Priority): void;
}

interface ReviewPath {
  end(): number | undefined;
  resume?(from: number, boundary: number): number | undefined;
}

export interface CutStreamWaitState {
  ranges: readonly TimeRange[];
  first: number;
  last: number;
  isReady(index: number): boolean;
}

export interface CutStreamSession {
  seek(time: number): void;
  finishSeek(): void;
  stillReady?(time: number): void;
  sourceTime(): number;
  startBuffer?(): TimeRange | undefined;
  bufferThrough(start: number, end: number, signal: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<void>;
  dispose(): void;
  waitingState?(): CutStreamWaitState;
}

// Keep compressed fragments for return visits after they leave the decoder's sliding window.
const RECENT_BYTES = 32 * 1024 * 1024;
const RECENT_SECTIONS = 24;
// Native media timestamps may round to either side of a canonical section boundary.
const SECTION_EDGE = 0.001;
// A seek can finish a frame away, or a playing element can already have advanced when WebKit reports it.
const SEEK_LANDING_TOLERANCE = 0.05;
// Sections fetched at once.
const AT_ONCE = 2;
// Paused, a moment after the playhead settles, the sections after it are fetched so Play starts warm: one used to be,
// and Play somewhere new waited on the next. They're asked for as standby, which only fills a free render slot.
const PAUSED_AHEAD = 3;

export function playbackLoader(projectId: string, version: string): Load {
  // Keep the volume consistent across concurrent requests and seeks in this decoder.
  const stream = crypto.randomUUID();
  const tickets = new WeakMap<AbortSignal, { id: string; revision: number }>();
  const client = api;
  const path = `/projects/${encodeURIComponent(projectId)}/renders`;
  const load: Load = async (range, signal, priority) => {
    signal.throwIfAborted();
    const url = new URL(client.fileUrl(path));
    url.searchParams.set("wait", "1");
    url.searchParams.set("stream", stream);
    const ticket = { id: crypto.randomUUID(), revision: 0 };
    tickets.set(signal, ticket);
    url.searchParams.set("priority", priority);
    url.searchParams.set("ticket", ticket.id);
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
  // A parked decoder can become the visible one before its first bytes arrive.
  // Keep the original request (and its audio clock) even on older engines.
  load.setPriority = (signal, priority) => {
    const ticket = tickets.get(signal);
    if (!ticket || signal.aborted) return;
    void loggedFetch(client.fileUrl(path + "/priority"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ticket: ticket.id, priority, revision: ++ticket.revision }), signal,
    }).catch(() => undefined);
  };
  return load;
}

/** One native media clock for the entire cut, including seeks into unrendered sections. */
export function openCutStream(video: HTMLVideoElement, segments: TimeRange[], start: number, load: Load, fail: (error: unknown) => void, loop?: TimeRange,
  parkedAt?: () => number | undefined, review?: ReviewPath): CutStreamSession {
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
  const loading = new Map<number, Pending>();
  const staged = new Map<number, ArrayBuffer>();
  let appended = -1;
  let preroll: { first: number; last: number; lastDone: number; onProgress?: (done: number, total: number) => void; finish(error?: Error): void } | undefined;
  let seekTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let settledAt = -1;
  let releasedAt = -1;
  let shownAt: number | undefined;
  const failedSections = new Set<number>();
  const ready = new Set<number>();
  const recent = new Map<number, ArrayBuffer>();
  let recentBytes = 0;
  const ahead = loop ? 2 : 4;
  const ends = ranges.map(range => range.end);
  const indexAt = (time: number) => Math.min(ends.length - 1, firstIndex(ends, end => time < end));
  const position = () => seekState === "landed" && video.readyState >= 1 ? video.currentTime : wanted;
  // Editors often listen, then click progressively earlier to find the start
  // of a sentence. Keep a small cushion behind the place they picked. Anchor
  // it to the seek so playing forward doesn't continually order more work.
  let lastSection = indexAt(wanted);
  let anchor = lastSection;
  let behind = anchor - 1;
  let movingBack = false;
  let earliest = anchor - 2;
  // Spend the same small lookahead on the sections the transport will actually play.
  // A required landing or explicit preroll always gets its contiguous media first.
  function pathFrom(time: number, first: number, steps: number, required: number) {
    const end = review?.end();
    const limit = end !== undefined && time <= end ? indexAt(end) : ranges.length - 1;
    const path = [first];
    let i = first;
    while (i < required || (path.length <= steps && i < limit)) {
      const resume = i >= required ? review?.resume?.(time, ranges[i]!.end) : undefined;
      i = resume === undefined ? i + 1 : Math.max(i + 1, Math.min(limit, indexAt(resume)));
      path.push(i);
    }
    return path;
  }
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

  function reprioritize(pending: Pending, priority: Priority) {
    if (pending.priority === priority) return;
    pending.priority = priority;
    load.setPriority?.(pending.abort.signal, priority);
  }
  function request(index: number, current: number, neededThrough: number, priority: Priority) {
    if (loading.size >= AT_ONCE || haveOrLoading(index) ||
        (failedSections.has(index) && priority !== "playback" && (index < current || index > neededThrough))) return;
    const abort = new AbortController();
    // Send "next" only as an update. Older engines can ignore it and keep
    // serving the original standby request, including its cancellation ticket.
    const pending: Pending = { abort, priority: priority === "next" ? "standby" : priority };
    loading.set(index, pending);
    const asked = performance.now();
    playbackLog("stream load", { id, section: index, range: [ranges[index]!.start, ranges[index]!.end], at: current, priority });
    const read = load(ranges[index]!, abort.signal, pending.priority);
    reprioritize(pending, priority);
    void read.then(bytes => {
      if (abort.signal.aborted) return;
      playbackLog("stream loaded", { id, section: index, ms: performance.now() - asked, bytes: bytes.byteLength, t: position() });
      loading.delete(index);
      failedSections.delete(index);
      // Store earlier footage as compressed bytes. Appending behind a moving
      // playhead can disturb its audio, and the decoder only needs it on a seek.
      if (index < indexAt(position()) && !loop) remember(index, bytes);
      else staged.set(index, bytes);
      pump();
    }, error => {
      if (abort.signal.aborted) return;
      playbackLog("stream load-failed", { id, section: index, ms: performance.now() - asked, error: String(error) });
      const urgent = seekTimer === undefined && loading.get(index)?.priority === "playback";
      loading.delete(index);
      const time = position();
      const required = urgent || index >= indexAt(time) && index <= indexAt(time + SECTION_EDGE)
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
      lastSection = current;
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
      let steps = 0;
      const playing = !video.paused;
      // Standby decodes a short lead-in by playing it muted. Fetch through its target, including a seam
      // it crosses, without spending foreground requests on the following seconds or an idle neighbor.
      const parked = parkedAt?.();
      const visible = parked === undefined && !document.hidden && !video.closest("[hidden]");
      const canLookBack = !loop && behind >= Math.max(0, earliest) && current <= anchor + 2;
      if (visible && ready.has(current) && settledAt !== current && (canLookBack || !playing)) {
        idleTimer ??= setTimeout(() => { idleTimer = undefined; settledAt = current; pump(); }, 450);
      }
      const nearEnd = ranges[current]!.end - time <= video.playbackRate;
      // On Play the editor needs moving video. Let the current section take
      // precedence again until it is ready, then promote the imminent neighbor.
      if (playing) { releasedAt = -1; shownAt = undefined; }
      const nearRelease = visible && releasedAt === current && nearEnd;
      if (parked !== undefined) {
        if (playing) steps = Math.min(ahead, indexAt(parked) - current);
      } else if (playing) {
        // Keep both workers fed even when the second fragment arrives before the first.
        // Appends still wait for the playhead, and the usual lookahead bounds the work.
        steps = ahead;
      } else if (visible && settledAt === current) {
        steps = PAUSED_AHEAD;
      } else if (nearRelease) {
        // With less than a second to watch, waiting for Play to fetch the next
        // section can freeze the picture. Use a spare standby slot on release.
        steps = 1;
      }
      const neededThrough = Math.max(landingSection, preroll?.last ?? current);
      const path = pathFrom(time, current, steps, neededThrough);
      // Give the next section the last second of *watching* time at any speed.
      // WebKit can also stop just short of a seam without crossing it.
      const imminent = playing && ready.has(current) && (video.readyState < 3 || nearEnd);
      const wantedSections = new Set(path);
      const priorityOf = (i: number): Priority => {
        if (parked !== undefined) return "standby";
        // Once the editor starts stepping back, the preceding section is as
        // useful as normal lookahead. Never promote it over the playhead.
        if (movingBack && visible && current === anchor && ready.has(current) && i === anchor - 1) return "ahead";
        if (!wantedSections.has(i)) return "standby";
        if (i <= neededThrough || (imminent && i === path[1])) return "playback";
        // Keep the next section preemptible. Only lift process throttling
        // when the editor already has the requested picture.
        if (nearRelease && (shownAt !== undefined || ready.has(current)) && i === path[1]) return "next";
        return playing ? "ahead" : "standby";
      };
      // Even with both slots occupied, move pending reads up or down as the
      // editor listens, pauses or changes sides. Only send changes.
      for (const [i, pending] of loading) reprioritize(pending, priorityOf(i));
      // A changed audition can redirect the next jump without a seek event.
      // Don't leave a missing playhead or landing behind two obsolete reads.
      if (loading.size >= AT_ONCE && path.some(i => priorityOf(i) === "playback" && !haveOrLoading(i))) {
        for (const [i, pending] of loading) {
          if (wantedSections.has(i)) continue;
          pending.abort.abort();
          loading.delete(i);
          break;
        }
      }
      for (const i of path) request(i, current, neededThrough, priorityOf(i));
      // Use only spare capacity, one earlier section at a time. Advance even
      // on failure or an oversized fragment so a small cache can't spin.
      if (visible && canLookBack && settledAt === current && !loading.size && !preroll) {
        while (behind >= Math.max(0, earliest) && !loading.size) {
          request(behind, current, neededThrough, priorityOf(behind));
          behind--;
        }
      }
      if (buffer.updating || appended >= 0) return;
      // Removing buffered media during a seek can strand WebKit at a cut even after the next section arrives.
      // Keep appending the destination and let seeked resume eviction in both directions.
      if (seekState === "landed" && !video.seeking) {
        const keep = (i: number) => (i >= current - 1 && i <= current + ahead) || wantedSections.has(i) || (!!loop && i === 0);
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
      let index = path.find(i => !ready.has(i)) ?? ranges.length;
      if (index === ranges.length && path.at(-1) === ranges.length - 1 && loop && !ready.has(0) && playing) {
        index = 0;
        request(0, current, neededThrough, "ahead");
      }
      if (index === ranges.length) {
        if (current === ranges.length - 1 && source.readyState === "open") { playbackLog("stream end", { id }); source.endOfStream(); }
        return;
      }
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
    releasedAt = -1;
    // Pointerup may repeat the exact position whose still arrived during a drag.
    if (shownAt !== undefined && Math.abs(shownAt - time) > SECTION_EDGE) shownAt = undefined;
    for (const pending of loading.values()) if (pending.priority === "next") reprioritize(pending, "standby");
    if (video.readyState < 1) video.currentTime = time;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(commitSeek, ready.has(target) || recent.has(target) ? 0 : 70);
  }
  function settleSeek(time: number) {
    const target = indexAt(time);
    if (target !== lastSection) {
      movingBack = target < lastSection;
      // Don't spend the cushion inside a long passage the review just skipped.
      const jumped = review?.end() !== undefined && target > lastSection + 1;
      anchor = target;
      earliest = jumped ? anchor : anchor - (movingBack ? 3 : 2);
      behind = anchor - 1;
    }
    // Reserve a slot for each missing section in playback order. A one-section
    // rewind can keep the old playhead rendering in the other slot.
    const keep = new Set<number>();
    const steps = parkedAt?.() !== undefined ? 0 : video.paused ? 1 : ahead;
    for (const i of pathFrom(time, target, steps, indexAt(time + SECTION_EDGE))) {
      if (loading.has(i) || !haveOrLoading(i)) keep.add(i);
      if (keep.size === 2) break;
    }
    for (const [index, { abort }] of loading) {
      if (keep.has(index)) continue;
      if (keep.size < 2 && index < target && index >= earliest) { keep.add(index); continue; }
      abort.abort();
      loading.delete(index);
    }
    for (const [index, bytes] of staged) {
      if (index === target) continue;
      remember(index, bytes);
      staged.delete(index);
    }
    failedSections.clear();
  }
  function finishSeek() {
    // A pause during a drag also commits the target, but isn't a release.
    releasedAt = indexAt(wanted);
    commitSeek();
  }
  function stillReady(time: number) {
    if (Math.abs(time - wanted) > SECTION_EDGE) return;
    shownAt = time;
    if (releasedAt >= 0) pump();
  }
  function commitSeek() {
    // Crossing a section mid-drag shouldn't cancel it if the pointer comes
    // right back. Choose which reads to keep only when committing the seek.
    const commit = seekTimer !== undefined;
    clearTimeout(seekTimer);
    seekTimer = undefined;
    if (commit) settleSeek(wanted);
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
    for (const { abort } of loading.values()) abort.abort();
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
  const events = ["timeupdate", "seeking", "seeked", "play", "pause", "waiting", "playing", "ratechange"];
  for (const event of events) video.addEventListener(event, pump);
  video.addEventListener("error", decodeError);
  video.addEventListener("waiting", starved);
  source.addEventListener("sourceopen", open, { once: true });
  video.src = url;
  // Starting a fraction of a second before unprepared footage can play a syllable,
  // freeze, then resume. Prepare that one boundary before starting the media clock.
  // A ready neighbor, a review stop or a jump over it needs no extra wait.
  function startBuffer(): TimeRange | undefined {
    const start = position(), current = indexAt(start), next = current + 1;
    if (next >= ranges.length || ranges[current]!.end - start > video.playbackRate ||
        ready.has(next) || staged.has(next) || recent.has(next)) return;
    if (pathFrom(start, current, 1, current)[1] !== next) return;
    return { start, end: ranges[next]!.end };
  }
  function bufferThrough(start: number, end: number, signal: AbortSignal, onProgress?: (done: number, total: number) => void) {
    return new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      if (disposed) throw new DOMException("The stream closed.", "AbortError");
      // One preroll at a time: the one before ends here, and its own late abort can't clear this one.
      preroll?.finish(new DOMException("Playback cancelled.", "AbortError"));
      const abort = () => { finish(new DOMException("Playback cancelled.", "AbortError")); pump(); };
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
  function waitingState(): CutStreamWaitState {
    if (preroll) {
      return { ranges, first: preroll.first, last: preroll.last, isReady: i => ready.has(i) || staged.has(i) || recent.has(i) };
    }
    const time = position();
    const current = indexAt(time);
    const landing = indexAt(time + SECTION_EDGE);
    return { ranges, first: current, last: landing, isReady: i => ready.has(i) || staged.has(i) || recent.has(i) };
  }
  return { seek, finishSeek, stillReady, sourceTime: position, startBuffer, bufferThrough, dispose, waitingState };
}
