import { firstIndex, playbackWindowCut, type TimeRange } from "@scarlet/timeline";
import { refreshVideoRequests, withVideoRequest } from "./videoRequests";
import { readFragments } from "./playbackFragments";
import { api, loggedFetch, readLoggedBody } from "./client";
import { logId, mediaState, playbackLog, playbackLogging, timeRanges } from "./playbackLog";

type Priority = "standby" | "next" | "ahead" | "playback";
type Prefix = (bytes: Uint8Array<ArrayBuffer>) => void;
interface Pending { index: number; load: Load; abort: AbortController; priority: Priority; prefix?: Uint8Array<ArrayBuffer> }
type PlaybackRange = TimeRange & { window?: true };
interface Load {
  /** Available after this engine confirms it supports frame-aligned playback windows. */
  windowFps?: number;
  (range: TimeRange, signal: AbortSignal, priority: Priority): Promise<ArrayBuffer>;
  progressive?(range: TimeRange, signal: AbortSignal, priority: Priority, emit: Prefix, interrupted: () => void): Promise<ArrayBuffer>;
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

export interface CutStreamUpdate {
  /** Shift from old timeline clock to new timeline clock: `t_new = t_old + delta`. */
  delta: number;
  /** Changed ranges on the new timeline (invalidates matching buffered/staged/recent sections). */
  changedAfter: readonly TimeRange[];
  /** Index of the section containing the current playhead in `nextRanges`. */
  currentNewIndex: number;
}

export interface CutStreamSession {
  seek(time: number): void;
  finishSeek(): void;
  stillReady?(time: number): void;
  sourceTime(): number;
  startBuffer?(prepared?: TimeRange): TimeRange | undefined;
  bufferThrough(start: number, end: number, signal: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<void>;
  dispose(): void;
  waitingState?(): CutStreamWaitState;
  /** Update segments, loader, and live clock shift in place without restarting playback. */
  update?(nextRanges: TimeRange[], nextLoad: Load, opts: CutStreamUpdate): void;
  /** Current live clock shift (`timelineTime = mediaTime + clockShift`). */
  clockShift?(): number;
  /** Whether the section covering the current playhead is already buffered in the decoder. */
  isCurrentReady?(): boolean;
  /** Whether the session is open and healthy enough to absorb an in-place live edit update. */
  canLiveUpdate?(): boolean;
  /** Active section ranges currently held by the stream (including any seek-split windows). */
  currentRanges?(): readonly TimeRange[];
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

export function playbackLoader(projectId: string, version: string, fps?: number, client = api): Load {
  // Keep the volume consistent across concurrent requests and seeks in this decoder.
  const stream = crypto.randomUUID();
  const demands = new WeakMap<AbortSignal, { priority: Priority; notify?: () => void }>();
  const path = `/projects/${encodeURIComponent(projectId)}/renders`;
  const read = async ({ window, ...range }: PlaybackRange, signal: AbortSignal, priority: Priority, emit?: Prefix, interrupted?: () => void) => {
    const demand: { priority: Priority; notify?: () => void } = { priority };
    demands.set(signal, demand);
    return withVideoRequest("stream", signal, () => demand.priority === "playback", async (attempt, restart) => {
      const url = new URL(client.fileUrl(path));
      url.searchParams.set("wait", "1");
      if (emit) url.searchParams.set("progressive", "1");
      if (window) url.searchParams.set("window", "1");
      url.searchParams.set("stream", stream);
      const ticket = crypto.randomUUID();
      // Older engines accept "next" only as an update to a standby ticket.
      url.searchParams.set("priority", demand.priority === "next" ? "standby" : demand.priority);
      url.searchParams.set("ticket", ticket);
      let revision = 0;
      let cancelUpdate: (() => void) | undefined;
      function notify(retry = false) {
        if (attempt.aborted) return;
        cancelUpdate?.();
        const control = new AbortController();
        const timer = setTimeout(() => control.abort(), 3000);
        const sent = ++revision;
        cancelUpdate = () => { clearTimeout(timer); control.abort(); };
        void loggedFetch(client.fileUrl(path + "/priority"), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ticket, priority: demand.priority, revision: sent }), signal: control.signal,
        }).then(response => response.ok, () => false).then(ok => {
          clearTimeout(timer);
          if (ok || attempt.aborted || demand.notify !== notify || revision !== sent || demand.priority !== "playback") return;
          // A paused standby can wait forever. If the control channel is
          // unavailable, replace it with a fresh foreground request.
          if (retry) restart();
          else notify(true);
        });
      }
      const detach = () => {
        if (demand.notify !== notify) return;
        demand.notify = undefined;
        cancelUpdate?.();
        // A budget demotion can park the HTTP read without ending the
        // logical request. Its next response starts at byte zero again.
        if (attempt.aborted && !signal.aborted) interrupted?.();
      };
      demand.notify = notify;
      attempt.addEventListener("abort", detach, { once: true });
      try {
        const responsePromise = loggedFetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "playback", quality: "preview", version, range }), signal: attempt });
        if (demand.priority === "next") notify();
        const response = await responsePromise;
        attempt.throwIfAborted();
        if (!response.ok) {
          const body = await readLoggedBody(response, () => response.json()).catch(() => undefined);
          throw new Error(body?.error?.message || "Couldn’t load the preview file.");
        }
        if (fps && !window) load.windowFps = response.headers.get("X-Scarlet-Playback-Windows") === "1" ? fps : undefined;
        const live = emit && response.headers.get("X-Scarlet-Progressive") === "1" && response.body;
        const bytes = await readLoggedBody(response, () => live && emit
          ? readFragments(live, prefix => { if (!attempt.aborted) emit(prefix); }) : response.arrayBuffer());
        attempt.throwIfAborted();
        return bytes;
      } finally {
        attempt.removeEventListener("abort", detach);
        detach();
      }
    });
  };
  const load: Load = Object.assign(read, { progressive: read });
  load.setPriority = (signal, priority) => {
    const demand = demands.get(signal);
    if (!demand || signal.aborted || demand.priority === priority) return;
    demand.priority = priority;
    demand.notify?.();
    refreshVideoRequests();
  };
  return load;
}

/** One native media clock for the entire cut, including seeks into unrendered sections. */
export function openCutStream(video: HTMLVideoElement, segments: TimeRange[], start: number, load: Load, fail: (error: unknown) => void, loop?: TimeRange,
  parkedAt?: () => number | undefined, review?: ReviewPath): CutStreamSession {
  // Keep the engine's canonical segment boundaries so review and full playback share the cache.
  let ranges: PlaybackRange[] = loop ? segments.filter(range => range.end > loop.start && range.start < loop.end) : [...segments];
  let duration = Math.min(ranges.at(-1)?.end ?? 0, loop?.end ?? Infinity);
  if (!duration) throw new Error("This video is empty.");
  const type = typeof MediaSource === "undefined" ? undefined : ["fLaC", "flac"]
    .map(codec => `video/mp4; codecs="avc1.640028,${codec}"`)
    .find(mime => MediaSource.isTypeSupported(mime));
  if (!type) throw new Error("This device cannot play segmented previews.");
  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  let buffer: SourceBuffer | undefined;
  let currentLoad = load;
  let clockShift = 0;
  let pendingMediaDuration: number | undefined;
  const pendingRemovals: Array<[number, number]> = [];
  let appendedStaleRange: [number, number] | undefined;
  let wanted = start >= duration ? loop?.start ?? 0 : start;
  let seekState: "pending" | "restoring" | "landed" = "pending";
  let disposed = false;
  const loading = new Map<number, Pending>();
  const staged = new Map<number, ArrayBuffer>();
  let appended = -1;
  let appendingPrefix = false;
  // Once the decoder reports a full buffer, keep lookahead compressed.
  let quotaLimited = false;
  // Bytes already appended for this particular read. A new read, including
  // a retry after an interrupted response, always starts from the init box.
  const sent = new Map<number, number>();
  const partial = new Set<number>();
  // An interrupted read can leave playable samples behind even though its
  // replacement starts at byte zero. Stop landing on them immediately.
  const discarded = new Set<number>();
  function discardPrefix(index: number) {
    sent.delete(index);
    if (partial.delete(index)) discarded.add(index);
  }
  function cancelRead(index: number, pending: Pending) {
    pending.abort.abort();
    loading.delete(index);
    discardPrefix(index);
  }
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
  let ends = ranges.map(range => range.end);
  const indexAt = (time: number) => Math.min(ends.length - 1, firstIndex(ends, end => time < end));
  const toMedia = (t: number) => t - clockShift;
  const toTimeline = (m: number) => m + clockShift;
  const position = () => seekState === "landed" && video.readyState >= 1 ? video.currentTime + clockShift : wanted;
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
  const rendered = (i: number) => ready.has(i) || staged.has(i) || recent.has(i);
  // Renders can finish out of order. Count the bytes we already have while
  // keeping Play gated on the decoder accepting every section in order.
  function checkPreroll() {
    const entry = preroll;
    if (!entry) return;
    let done = 0, buffered = true;
    for (let i = entry.first; i <= entry.last; i++) {
      if (rendered(i)) done++;
      if (!ready.has(i)) buffered = false;
    }
    if (done !== entry.lastDone) {
      entry.lastDone = done;
      entry.onProgress?.(done, entry.last - entry.first + 1);
    }
    if (buffered) entry.finish();
  }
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
      const before = indexAt(toTimeline(from) - 1e-3), after = indexAt(toTimeline(to) + 1e-3);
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
    pending.load.setPriority?.(pending.abort.signal, priority);
  }
  function request(index: number, current: number, neededThrough: number, priority: Priority) {
    if (loading.size >= AT_ONCE || haveOrLoading(index) ||
        toMedia(ranges[index]!.start) < -SECTION_EDGE ||
        (failedSections.has(index) && priority !== "playback" && (index < current || index > neededThrough))) return;
    const abort = new AbortController();
    const reqLoad = currentLoad;
    // Send "next" only as an update. Older engines can ignore it and keep
    // serving the original standby request, including its cancellation ticket.
    const pending: Pending = { index, load: reqLoad, abort, priority: priority === "next" ? "standby" : priority };
    loading.set(index, pending);
    const asked = performance.now();
    playbackLog("stream load", { id, section: index, range: [ranges[index]!.start, ranges[index]!.end], at: current, priority });
    discardPrefix(index);
    const live = index === current && priority === "playback" && !preroll && !loop &&
      seekState !== "landed" && !failedSections.has(index) && reqLoad.progressive;
    const range = ranges[index]!;
    const read = live ? live(range, abort.signal, pending.priority, bytes => {
      if (abort.signal.aborted || disposed) return;
      pending.prefix = bytes;
      pump();
    }, () => {
      pending.prefix = undefined;
      discardPrefix(pending.index);
    }) : reqLoad(range, abort.signal, pending.priority);
    reprioritize(pending, priority);
    void read.then(bytes => {
      if (abort.signal.aborted || disposed) return;
      index = pending.index;
      playbackLog("stream loaded", { id, section: index, ms: performance.now() - asked, bytes: bytes.byteLength, t: position() });
      loading.delete(index);
      failedSections.delete(index);
      // Store earlier footage as compressed bytes. Appending behind a moving
      // playhead can disturb its audio, and the decoder only needs it on a seek.
      if (index < indexAt(position()) && !loop) {
        sent.delete(index);
        remember(index, bytes);
      }
      else staged.set(index, bytes);
      pump();
    }, error => {
      if (abort.signal.aborted || disposed) return;
      index = pending.index;
      playbackLog("stream load-failed", { id, section: index, ms: performance.now() - asked, error: String(error) });
      discardPrefix(index);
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
      const mediaTime = Math.max(0, toMedia(time));
      const canLand = ready.has(current) && ready.has(landingSection) ||
        partial.has(current) && timeRanges(buffer.buffered).some(([a, b]) => mediaTime >= a && mediaTime + SECTION_EDGE < b);
      if (seekState !== "landed" && video.readyState >= 1 && canLand) {
        if (Math.abs((video.currentTime + clockShift) - time) <= SEEK_LANDING_TOLERANCE) {
          if (!video.seeking) seekState = "landed";
        } else if (seekState === "pending" || !video.seeking) {
          seekState = "restoring";
          const targetMedia = Math.max(0, toMedia(time));
          playbackLog("stream restore-seek", { id, from: video.currentTime, to: targetMedia });
          video.currentTime = targetMedia;
        }
      }
      // A short After audition buffers its lead-in and tail before the media clock starts. Rendering
      // the section after the join can take longer than the entire lead-in on a cold project.
      checkPreroll();
      let steps = 0;
      const playing = !video.paused;
      // Standby decodes a short lead-in by playing it muted. Fetch through its target, including a seam
      // it crosses, without spending foreground requests on the following seconds or an idle neighbor.
      const parked = parkedAt?.();
      const visible = parked === undefined && !document.hidden && !video.closest("[hidden]");
      const canLookBack = !quotaLimited && !loop && behind >= Math.max(0, earliest) && current <= anchor + 2;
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
      if (quotaLimited && parked === undefined) steps = playing ? 1 : 0;
      const neededThrough = Math.max(landingSection, preroll?.last ?? current);
      const path = pathFrom(time, current, steps, neededThrough);
      // Give the next section the last second of *watching* time at any speed.
      // WebKit can also stop just short of a seam without crossing it. A section that has only just gone in
      // isn't at its seam: Chrome says it can't play it yet for a moment, with seconds of it still to show.
      const imminent = playing && ready.has(current) && (nearEnd || video.readyState < 3 &&
        !timeRanges(buffer.buffered).some(([a, b]) => mediaTime >= a - 0.05 && b - mediaTime > 0.5));
      const wantedSections = new Set(path);
      const essential = (i: number) => (i >= current && i <= neededThrough)
        || (imminent && (i === path[1] || (!!loop && current === ranges.length - 1 && i === 0)))
        || (parked !== undefined && wantedSections.has(i));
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
      for (const i of path) {
        if (priorityOf(i) !== "playback" || haveOrLoading(i)) continue;
        if (loading.size >= AT_ONCE) {
          const spare = [...loading].find(([index]) => !wantedSections.has(index))
            ?? [...loading].reverse().find(([, pending]) => pending.priority !== "playback");
          if (!spare) break;
          cancelRead(...spare);
        }
        request(i, current, neededThrough, "playback");
      }
      // Let an interactive seek claim the warm decoder before speculative
      // work. At a close boundary both sides still need to start together.
      const landing = visible && playing && currentLoad.windowFps && currentLoad.progressive && !loop && !preroll &&
        review?.end() === undefined && !nearEnd && seekState !== "landed" && !canLand;
      for (const i of path) {
        if (landing && i > neededThrough) continue;
        request(i, current, neededThrough, priorityOf(i));
      }
      // Use only spare capacity, one earlier section at a time. Advance even
      // on failure or an oversized fragment so a small cache can't spin.
      if (visible && canLookBack && settledAt === current && !loading.size && !preroll) {
        while (behind >= Math.max(0, earliest) && !loading.size) {
          request(behind, current, neededThrough, priorityOf(behind));
          behind--;
        }
      }
      if (buffer.updating || appended >= 0) return;
      // Grow MediaSource duration before appending longer live-updated sections.
      if (pendingMediaDuration !== undefined && source.readyState === "open" && pendingMediaDuration > source.duration) {
        source.duration = pendingMediaDuration;
        pendingMediaDuration = undefined;
      }
      // Sweep stale buffered future sections from a live edit update before shrinking duration or appending replacements.
      while (pendingRemovals.length) {
        const [from, to] = pendingRemovals.shift()!;
        if (to > from) {
          playbackLog("stream live-evict", { id, from, to, at: current, t: position() });
          buffer.remove(from, to);
          return;
        }
      }
      // Shrink MediaSource duration only after stale trailing bytes have been evicted.
      if (pendingMediaDuration !== undefined && source.readyState === "open" && pendingMediaDuration <= source.duration) {
        source.duration = pendingMediaDuration;
        pendingMediaDuration = undefined;
      }
      // Removing buffered media during a seek can strand WebKit at a cut even after the next section arrives.
      // Keep appending the destination and let seeked resume eviction in both directions.
      const settled = seekState === "landed" && !video.seeking;
      if (settled || discarded.size || quotaLimited) {
        // While seeking, clear only an interrupted destination that must be
        // replaced. Use the same seam guards as normal eviction on both sides.
        const keep = (i: number) => discarded.has(i) ? !settled && i !== current && i !== landingSection
          : quotaLimited ? essential(i)
          : !settled || (i >= current - 1 && i <= current + ahead) || wantedSections.has(i) || (!!loop && i === 0);
        const buffered = new Set([...ready, ...partial, ...discarded]);
        const evict = [...buffered].filter(i => !keep(i)).sort((a, b) => a - b);
        if (evict.length) {
          const kept = [...buffered].filter(keep).sort((a, b) => a - b);
          const first = evict[0]!;
          let prevKept: number | undefined;
          let nextKept: number | undefined;
          for (const i of kept) {
            if (i < first) prevKept = i;
            else if (nextKept === undefined) nextKept = i;
          }
          const group = nextKept === undefined ? evict : evict.filter(i => i < nextKept);
          for (const i of group) { ready.delete(i); partial.delete(i); sent.delete(i); discarded.delete(i); }
          // Removing through a kept seam can erase the next keyframe or trim the preceding section's tail.
          // Sweep all the way from the prior kept seam (or 0) to the next kept seam (or end) so 1 ms
          // margins left behind on earlier evictions never accumulate into orphaned ranges during playback.
          const leftMargin = prevKept === undefined ? 0
            : Math.min(SECTION_EDGE, (ranges[prevKept + 1]!.end - ranges[prevKept + 1]!.start) / 3);
          const rightMargin = nextKept === undefined ? 0
            : Math.min(SECTION_EDGE, (ranges[nextKept - 1]!.end - ranges[nextKept - 1]!.start) / 3);
          const from = prevKept === undefined ? 0 : Math.max(0, toMedia(ranges[prevKept]!.end) + leftMargin);
          const to = nextKept === undefined ? Math.max(0, toMedia(ranges.at(-1)!.end)) : Math.max(0, toMedia(ranges[nextKept]!.start) - rightMargin);
          if (to > from) {
            playbackLog("stream evict", { id, sections: group, from, to, at: current, t: position() });
            buffer.remove(from, to);
            return;
          }
        }
      }
      let index = path.find(i => !ready.has(i)) ?? ranges.length;
      if (index === ranges.length && path.at(-1) === ranges.length - 1 && loop && !ready.has(0) && playing) {
        index = 0;
        request(0, current, neededThrough, "ahead");
      }
      if (index === ranges.length) {
        if (current === ranges.length - 1 && source.readyState === "open" && !pendingRemovals.length && pendingMediaDuration === undefined) {
          playbackLog("stream end", { id });
          source.endOfStream();
        }
        return;
      }
      if (discarded.has(index)) return; // Deferred until the current seek lands.
      if (quotaLimited && !essential(index)) return;
      const range = ranges[index]!;
      const mediaStart = toMedia(range.start);
      if (mediaStart < -SECTION_EDGE) return;
      const bytes = staged.get(index) ?? recent.get(index);
      const offset = sent.get(index) ?? 0;
      if (!bytes) {
        const prefix = loading.get(index)?.prefix;
        if (!prefix || prefix.length <= offset) return;
        buffer.timestampOffset = Math.max(0, mediaStart);
        appended = index;
        appendingPrefix = true;
        playbackLog("stream fragment", { id, section: index, from: offset, through: prefix.length });
        buffer.appendBuffer(prefix.subarray(offset));
        sent.set(index, prefix.length);
        partial.add(index);
        return;
      }
      if (offset < bytes.byteLength) {
        buffer.timestampOffset = Math.max(0, mediaStart);
        appended = index;
        playbackLog("stream append", { id, section: index, offset: buffer.timestampOffset, bytes: bytes.byteLength, t: position(), playing });
        buffer.appendBuffer(offset ? bytes.slice(offset) : bytes);
      }
      staged.delete(index);
      remember(index, bytes);
      sent.delete(index);
      if (offset === bytes.byteLength) {
        partial.delete(index);
        ready.add(index);
        pump();
        return;
      }
    } catch (error) {
      if (appended < 0 || quotaLimited || !(error instanceof DOMException) || error.name !== "QuotaExceededError") {
        stop(error);
        return;
      }
      // appendBuffer rejected synchronously, so neither the bytes nor the
      // progressive offset have moved. Evict optional sections, then retry
      // once if required, or wait until this section reaches the playhead.
      playbackLog("stream quota", { id, section: appended, t: position() });
      appended = -1;
      appendingPrefix = false;
      quotaLimited = true;
      pump();
    }
  }
  function updated() {
    if (appendedStaleRange) {
      const [sFrom, sTo] = appendedStaleRange;
      appendedStaleRange = undefined;
      if (sTo > sFrom) pendingRemovals.push([sFrom, sTo]);
    } else if (appended >= 0 && !appendingPrefix) {
      partial.delete(appended);
      ready.add(appended);
      if (playbackLogging()) {
        playbackLog("stream appended", { id, section: appended, buf: timeRanges(buffer?.buffered), t: position() });
        reportHoles();
      }
    }
    appended = -1;
    appendingPrefix = false;
    pump();
  }
  function open() {
    try {
      buffer = source.addSourceBuffer(type!);
      buffer.addEventListener("updateend", updated);
      buffer.addEventListener("error", decodeError);
      source.duration = Math.max(0, duration - clockShift);
      if (loop) buffer.appendWindowEnd = duration;
      video.currentTime = Math.max(0, wanted - clockShift);
      pump();
    } catch (error) { stop(error); }
  }
  function decodeError() { stop(new Error("Couldn’t decode this section of the video.")); }
  function seek(time: number) {
    clearStall();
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
    if (video.readyState < 1) video.currentTime = Math.max(0, time - clockShift);
    clearTimeout(seekTimer);
    seekTimer = setTimeout(commitSeek, ready.has(target) || recent.has(target) ? 0 : 70);
  }
  // Split only cold sections on a committed seek or first Play. Their other halves remain ordinary
  // members of the playback path, so playing through or seeking back fills them in.
  // Move the keys of already buffered media without disturbing its decoder or tickets.
  function splitCold(index: number, fps: number, remaining?: number) {
    const section = ranges[index];
    if (!section || section.window || haveOrLoading(index) || partial.has(index) || discarded.has(index)) return false;
    const cut = playbackWindowCut(section, fps, remaining);
    if (cut === undefined) return false;
    ranges.splice(index, 1, { start: section.start, end: cut, window: true }, { start: cut, end: section.end, window: true });
    ends.splice(index, 0, cut);
    const shift = (i: number) => i > index ? i + 1 : i;
    function move<T>(map: Map<number, T>) {
      const entries = [...map];
      map.clear();
      for (const [i, value] of entries) map.set(shift(i), value);
    }
    move(loading); move(staged); move(recent); move(sent);
    for (const [i, pending] of loading) pending.index = i;
    for (const set of [ready, partial, discarded, failedSections]) {
      const entries = [...set];
      set.clear();
      for (const i of entries) set.add(shift(i));
    }
    appended = shift(appended);
    lastSection = shift(lastSection);
    anchor = shift(anchor);
    behind = shift(behind);
    earliest = shift(earliest);
    return true;
  }
  function settleSeek(time: number) {
    let target = indexAt(time);
    const fps = currentLoad.windowFps;
    if (fps && Math.abs(clockShift) <= SECTION_EDGE && !loop && !preroll && parkedAt?.() === undefined && review?.end() === undefined &&
        video.playbackRate <= 1 && ranges.length <= 49_998 &&
        splitCold(target, fps, ranges[target]!.end - time)) {
      target++;
      splitCold(target + 1, fps);
      if (releasedAt >= 0) releasedAt = target;
      playbackLog("stream seek-window", { id, section: target, start: ranges[target]!.start, end: ranges[target]!.end });
    }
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
    for (const [index, pending] of loading) {
      if (keep.has(index)) continue;
      if (keep.size < 2 && index < target && index >= earliest) { keep.add(index); continue; }
      cancelRead(index, pending);
    }
    for (const [index, bytes] of staged) {
      if (index === target) continue;
      sent.delete(index);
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
  // Under memory pressure the native decoder can discard samples without
  // updateend. Reconcile the stalled frame and its neighbor after transient
  // waits have passed. Never re-append in a loop at a genuine timestamp gap.
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let repairedAt: number | undefined;
  function clearStall() {
    clearTimeout(stallTimer);
    stallTimer = undefined;
    repairedAt = undefined;
  }
  function checkStall() {
    stallTimer = undefined;
    if (disposed || video.paused || video.readyState >= 3 || source.readyState === "closed" || !buffer?.buffered) return;
    if (buffer.updating || appended >= 0) {
      stallTimer = setTimeout(checkStall, 350);
      return;
    }
    const time = position();
    if (repairedAt !== undefined && Math.abs(time - repairedAt) <= SECTION_EDGE) return;
    const native = timeRanges(buffer.buffered);
    for (const i of new Set([indexAt(time), indexAt(time + SEEK_LANDING_TOLERANCE)])) {
      if (!ready.has(i)) continue;
      const range = ranges[i]!;
      // Ignore timestamp rounding at either seam, especially a final
      // video frame ending slightly ahead of its audio.
      const margin = Math.min(SEEK_LANDING_TOLERANCE, (range.end - range.start) / 2);
      const probe = toMedia(Math.min(range.end - margin, Math.max(time, range.start) + margin));
      if (native.some(([a, b]) => a <= probe + SECTION_EDGE && b >= probe - SECTION_EDGE)) continue;
      ready.delete(i);
      repairedAt = time;
      playbackLog("stream decoder-evicted", { id, section: i, t: time, buf: native });
    }
    if (repairedAt === time) pump();
  }
  function starved() {
    playbackLog("stream waiting", { id, ...held(), buf: timeRanges(buffer?.buffered), t: video.currentTime });
    stallTimer ??= setTimeout(checkStall, 350);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    preroll?.finish(new DOMException("The stream closed.", "AbortError"));
    playbackLog("stream close", { id, t: position(), playing: !video.paused });
    clearStall();
    video.removeEventListener("playing", clearStall);
    video.removeEventListener("pause", clearStall);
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
  video.addEventListener("playing", clearStall);
  video.addEventListener("pause", clearStall);
  source.addEventListener("sourceopen", open, { once: true });
  video.src = url;
  // Starting a fraction of a second before unprepared footage can play a syllable,
  // freeze, then resume. Prepare that one boundary before starting the media clock.
  // A ready neighbor, a review stop or a jump over it needs no extra wait.
  function startBuffer(prepared?: TimeRange): TimeRange | undefined {
    const start = position(), current = indexAt(start), next = current + 1;
    if (next >= ranges.length || ranges[current]!.end - start > video.playbackRate || rendered(next)) return;
    if (pathFrom(start, current, 1, current)[1] !== next) return;
    // A new timeline can open a few frames before a boundary without a seek.
    // Use the same short windows, unless the engine is already preparing the
    // canonical pair. Splitting those would throw away the work it can share.
    if (!buffer && seekTimer === undefined && ranges[current] !== prepared) settleSeek(start);
    return { start, end: ranges[indexAt(start) + 1]!.end };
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
      signal.addEventListener("abort", abort, { once: true });
      if (!buffer) checkPreroll();
      pump();
    });
  }
  function waitingState(): CutStreamWaitState {
    if (preroll) {
      return { ranges, first: preroll.first, last: preroll.last, isReady: rendered };
    }
    const time = position();
    const current = indexAt(time);
    const landing = indexAt(time + SECTION_EDGE);
    return { ranges, first: current, last: landing, isReady: rendered };
  }
  function update(nextRanges: TimeRange[], nextLoad: Load, { delta, changedAfter, currentNewIndex }: CutStreamUpdate) {
    if (disposed || loop || !nextRanges.length) return;
    const oldRanges = ranges;
    const oldClockShift = clockShift;
    const oldDuration = duration;
    const oldMediaDuration = Math.max(0, oldDuration - oldClockShift);
    const oldTime = position();
    const oldCurIdx = indexAt(oldTime);
    const curMediaEnd = oldRanges[oldCurIdx]!.end - oldClockShift;

    const newClockShift = oldClockShift + delta;
    const newDuration = nextRanges.at(-1)!.end;
    const newMediaDuration = Math.max(0, newDuration - newClockShift);

    failedSections.clear();

    const sectionChanged = (r: TimeRange) =>
      changedAfter.some(c => c.end > c.start + SECTION_EDGE
        ? c.start < r.end - SECTION_EDGE && c.end > r.start + SECTION_EDGE
        : c.start >= r.start - SECTION_EDGE && c.start <= r.end + SECTION_EDGE);

    const oldToNew = new Map<number, number>();
    const newReady = new Set<number>();
    const newStaged = new Map<number, ArrayBuffer>();
    const newRecent = new Map<number, ArrayBuffer>();
    let newRecentBytes = 0;

    // Index old sections by media start for fast O(N) remapping.
    const oldByMediaStart = new Map<number, number[]>();
    const quantize = (t: number) => Math.round(t * 100);
    for (let i = 0; i < oldRanges.length; i++) {
      const bucket = quantize(oldRanges[i]!.start - oldClockShift);
      for (const b of [bucket - 1, bucket, bucket + 1]) {
        const list = oldByMediaStart.get(b);
        if (list) list.push(i);
        else oldByMediaStart.set(b, [i]);
      }
    }

    // Carry over the currently playing section even if an earlier cut merged its left seam behind the playhead.
    if (ready.has(oldCurIdx)) {
      newReady.add(currentNewIndex);
      oldToNew.set(oldCurIdx, currentNewIndex);
    }

    for (let j = 0; j < nextRanges.length; j++) {
      if (j === currentNewIndex && newReady.has(j)) continue;
      const nr = nextRanges[j]!;
      if (sectionChanged(nr)) continue;
      const mStart = nr.start - newClockShift;
      const mEnd = nr.end - newClockShift;
      const candidates = oldByMediaStart.get(quantize(mStart));
      if (!candidates) continue;
      const match = candidates.find(i =>
        Math.abs((oldRanges[i]!.start - oldClockShift) - mStart) <= SECTION_EDGE &&
        Math.abs((oldRanges[i]!.end - oldClockShift) - mEnd) <= SECTION_EDGE);
      if (match === undefined) continue;
      oldToNew.set(match, j);
      if (ready.has(match)) newReady.add(j);
      const sBytes = staged.get(match);
      if (sBytes) newStaged.set(j, sBytes);
      const rBytes = recent.get(match);
      if (rBytes) {
        newRecent.set(j, rBytes);
        newRecentBytes += rBytes.byteLength;
      }
    }

    // A save elsewhere in the cut can arrive faster than the playhead
    // renders. Keep exact, unchanged reads and their original priority
    // tickets on the same media clock, just as we keep their finished bytes.
    const pendingReads = [...loading];
    loading.clear();
    for (const [i, pending] of pendingReads) {
      const mapped = oldToNew.get(i);
      if (mapped === undefined) pending.abort.abort();
      else {
        pending.index = mapped;
        loading.set(mapped, pending);
      }
    }

    // Find the earliest stale buffered media point strictly ahead of the currently playing section.
    let firstStaleAheadStart = Infinity;
    for (const i of new Set([...ready, ...partial, ...discarded])) {
      if (oldToNew.has(i) && ready.has(i)) continue;
      const mStart = oldRanges[i]!.start - oldClockShift;
      if (mStart >= curMediaEnd - SECTION_EDGE) {
        firstStaleAheadStart = Math.min(firstStaleAheadStart, mStart);
      }
    }

    // Handle any in-flight appendBuffer cleanly.
    let inFlightAppended = appended;
    if (inFlightAppended >= 0) {
      const mappedAppended = oldToNew.get(inFlightAppended);
      if (mappedAppended !== undefined) {
        inFlightAppended = mappedAppended;
      } else {
        const aStart = oldRanges[inFlightAppended]!.start - oldClockShift;
        const aEnd = oldRanges[inFlightAppended]!.end - oldClockShift;
        inFlightAppended = -1;
        if (aStart >= curMediaEnd - SECTION_EDGE) {
          firstStaleAheadStart = Math.min(firstStaleAheadStart, aStart);
          const margin = Math.min(SECTION_EDGE, (nextRanges[currentNewIndex]!.end - nextRanges[currentNewIndex]!.start) / 3);
          appendedStaleRange = [Math.max(curMediaEnd, aStart) + margin, Math.max(aEnd, oldMediaDuration) + 1];
        }
      }
    }

    // If the timeline shortened past any buffered future section (or past oldMediaDuration), sweep the tail.
    if (newMediaDuration < oldMediaDuration - SECTION_EDGE) {
      for (const j of newReady) {
        if (j <= currentNewIndex) continue;
        const mEnd = nextRanges[j]!.end - newClockShift;
        if (mEnd > newMediaDuration + SECTION_EDGE) {
          firstStaleAheadStart = Math.min(firstStaleAheadStart, nextRanges[j]!.start - newClockShift);
        }
      }
      firstStaleAheadStart = Math.min(firstStaleAheadStart, Math.max(curMediaEnd, newMediaDuration));
    }

    // Sweep everything from firstStaleAheadStart onward in one removal so shifted replacements never collide.
    if (Number.isFinite(firstStaleAheadStart)) {
      for (const j of [...newReady]) {
        if (j <= currentNewIndex) continue;
        const mStart = nextRanges[j]!.start - newClockShift;
        if (mStart >= firstStaleAheadStart - SECTION_EDGE) newReady.delete(j);
      }
      const margin = Math.min(SECTION_EDGE, (nextRanges[currentNewIndex]!.end - nextRanges[currentNewIndex]!.start) / 3);
      const removeFrom = Math.max(curMediaEnd, firstStaleAheadStart) + margin;
      const removeTo = Math.max(oldMediaDuration, newMediaDuration) + 1;
      // If an in-flight append lies past the swept boundary, don't mark it ready either — sweep it on updateend.
      if (inFlightAppended > currentNewIndex && nextRanges[inFlightAppended]!.start - newClockShift >= firstStaleAheadStart - SECTION_EDGE) {
        inFlightAppended = -1;
        appendedStaleRange = [removeFrom, removeTo];
      }
      if (removeTo > removeFrom) {
        if (pendingRemovals.length) {
          const last = pendingRemovals[pendingRemovals.length - 1]!;
          last[0] = Math.min(last[0], removeFrom);
          last[1] = Math.max(last[1], removeTo);
        } else {
          pendingRemovals.push([removeFrom, removeTo]);
        }
      }
    }

    appended = inFlightAppended;
    ranges = [...nextRanges];
    ends = nextRanges.map(r => r.end);
    duration = newDuration;
    clockShift = newClockShift;
    currentLoad = nextLoad;
    wanted = Math.max(0, Math.min(newDuration, oldTime + delta));
    lastSection = currentNewIndex;
    anchor = currentNewIndex;
    earliest = anchor - 2;
    behind = anchor - 1;
    settledAt = -1;

    ready.clear();
    for (const j of newReady) ready.add(j);
    sent.clear();
    partial.clear();
    discarded.clear();
    staged.clear();
    for (const [j, bytes] of newStaged) staged.set(j, bytes);
    recent.clear();
    recentBytes = newRecentBytes;
    for (const [j, bytes] of newRecent) recent.set(j, bytes);

    if (Math.abs(newMediaDuration - oldMediaDuration) > SECTION_EDGE) {
      pendingMediaDuration = newMediaDuration;
    }
    playbackLog("stream live-update", {
      id,
      sections: nextRanges.length,
      delta,
      clockShift: newClockShift,
      kept: [...newReady].sort((a, b) => a - b),
      evictAhead: Number.isFinite(firstStaleAheadStart) ? firstStaleAheadStart : undefined,
    });
    pump();
  }

  return {
    seek,
    finishSeek,
    stillReady,
    sourceTime: position,
    startBuffer,
    bufferThrough,
    dispose,
    waitingState,
    update,
    clockShift: () => clockShift,
    isCurrentReady: () => ready.has(indexAt(position())),
    canLiveUpdate: () => !disposed && !loop && !preroll && source.readyState !== "ended" && !!buffer && seekTimer === undefined && !partial.size && !discarded.size && !appendingPrefix,
    currentRanges: () => ranges,
  };
}
