/**
 * The review player's imperative surface. The <video> element registers
 * itself here; hotkeys, the transcript and the timeline strip call these
 * functions. Rendered state (time, playing, rate) lives in stores/player.
 */
import { intervalCandidates, type TimeRange } from "@scarlet/timeline";
import { usePlayerStore } from "../stores/player";
import { awaitingPreviewSeek, isPreparedPreview, isFastStreamSwapping, notifyFastStreamPause, notifyFastStreamPlay, notifyFastStreamScrubResume, notifyFastStreamScrubStart, notifyFastStreamSeek, seekFile } from "./fastFileStream";
import type { JoinClock } from "./joinClock";
import { calledBy, logId, logPlayRefusal, playbackLog } from "./playbackLog";

let video: HTMLVideoElement | null = null;
interface StreamControls {
  /** False when it can't open. Then it says why over the picture. */
  prepare(): boolean | void;
  startBuffer?(): TimeRange | undefined;
  bufferThrough?(start: number, end: number, signal: AbortSignal): Promise<void> | undefined;
  seek(time: number, previewFrame?: boolean): boolean | void;
  finishSeek?(): void;
  stillReady?(time: number): void;
  pause?(): void;
  sourceTime?(): number;
  duration?: number;
  /** A bounded rendered file starts at zero on the element and at this offset on its version. */
  offset?: number;
  /** The element ended, but the stream plays on from its next section: playback hasn't stopped. */
  continues?(): boolean;
}
let stream: StreamControls | undefined;
/** First seek after attaching a parked decoder can use its already decoded starting frame. */
let parkedFrame: number | undefined;
// A file can finish seeking before it presents the picture. Sending another seek in
// that gap can leave WebKit showing the earlier frame indefinitely, even after seeked.
// Keep just the latest drag position until the previous picture lands. Never wait on
// a missing callback for more than a couple of frames, or hold up Play.
let queuedScrub: number | undefined;
let scrubFps = 30;
let fileFrame: { el: HTMLVideoElement; presented: number | null; cancel?: () => void } | undefined;
function forgetFileFrame() {
  fileFrame?.cancel?.();
  fileFrame = undefined;
}
function seekFileFrame(el: HTMLVideoElement, time: number) {
  forgetFileFrame();
  const frame: NonNullable<typeof fileFrame> = { el, presented: null };
  fileFrame = frame;
  const done = () => {
    if (fileFrame !== frame) return;
    frame.cancel?.();
    frame.cancel = undefined;
    flushScrub();
  };
  const fps = scrubFps;
  const wanted = Math.floor(time * fps + 1e-7);
  const presented: VideoFrameRequestCallback = (_, info) => {
    if (fileFrame !== frame || !frame.cancel) return;
    frame.presented = info.mediaTime;
    // A callback already on its way when we sought can still describe the old picture.
    if (Math.round(info.mediaTime * fps) === wanted) done();
    else id = el.requestVideoFrameCallback(presented);
  };
  let id = el.requestVideoFrameCallback(presented);
  const timer = setTimeout(done, 80);
  frame.cancel = () => { clearTimeout(timer); el.cancelVideoFrameCallback(id); };
  seekFile(el, time);
}
function flushScrub(force = false) {
  if (fileFrame?.cancel && !force) return;
  const at = queuedScrub;
  queuedScrub = undefined;
  if (at === undefined || !video || video.readyState < 1 || video.currentTime === at || isFastStreamSwapping(video)) return;
  if (fileFrame && !force) seekFileFrame(video, at);
  else seekFile(video, at);
}
/** The attached media plays a version with footage removed while the transport shows the version before it. */
let clock: JoinClock | undefined;
/**
 * Live clock adjustment for seamless edits applied while playing without restarting the decoder:
 * `timelineTime = mediaTime + liveShift` (for file-backed elements whose clock isn't shifted inside `stream.sourceTime()`).
 * Cleared automatically on `attach` / `detach`.
 */
let liveShift = 0;
let liveDuration: number | undefined;
let liveSeekResync: ((time: number, commitTime: () => void) => boolean) | undefined;
let raf: number | null = null;
/** Takes the attached element's listeners off again. */
let detachFn: (() => void) | null = null;
/** Where a bounded rendered file starts on its version: zero for anything else. */
const streamOffset = () => stream?.offset ?? 0;
/** The attached media's length on the transport's clock. */
const mediaDuration = (el: HTMLVideoElement) => clock?.duration ?? liveDuration ?? stream?.duration ?? (Number.isFinite(el.duration) ? el.duration : 0);

/**
 * An edit that isn't a cut, with a little of the video either side. It plays as a cut's listen does: it stops once
 * at its end, and from then on, or once the editor picks a point on the timeline, the video plays until they pause it.
 * Seeks go anywhere.
 */
let passage: (TimeRange & { fps: number; skipsAt?: RangeIndex }) | undefined;
/** Playback ran to the passage's end and stopped there. The editor didn't pause it. */
let ranOut = false;

/**
 * A short listen to one spot: play from `start`, step over each skip when playback reaches it,
 * and stop at `end`. Seeks go anywhere, so the timeline can scrub while it plays.
 */
export interface Audition extends TimeRange {
  /** Removed footage is never shown, even after a seek into it. Other skips only shorten the listen. */
  skips: (TimeRange & { removed?: boolean })[];
  /** After can also play on the current timeline directly, with no join clock to signal the need to buffer. */
  bufferBeforePlay?: boolean;
  /** Where this listen starts, when it isn't `start`. */
  from?: number;
  /** Removed footage outside the listen, stepped over once the editor plays on beyond it. */
  beyond?: TimeRange[];
  /** The editor picked this listen's starting point on the timeline, so it plays on past `end`. */
  through?: boolean;
}
function indexRanges<T extends TimeRange>(ranges: T[]) {
  return intervalCandidates(ranges, r => r.start, r => r.end);
}
type RangeIndex = ReturnType<typeof indexRanges<TimeRange>>;

// The clock can change while a listen stays open. Index its joins separately from the skips, which can also
// include pending cuts still present in the media. Both lookups preserve the original order of overlapping cuts.
const joinIndexes = new WeakMap<JoinClock, RangeIndex>();
function joinsAt(clock: JoinClock, start: number, end = start) {
  let find = joinIndexes.get(clock);
  if (!find) {
    find = indexRanges(clock.removed);
    joinIndexes.set(clock, find);
  }
  return find(start, end);
}

function indexAudition(a: Audition, fps: number) {
  const local = indexRanges(a.skips);
  const all = a.beyond?.length ? indexRanges([...a.skips, ...a.beyond.map(r => ({ ...r, removed: true }))]) : local;
  return { ...a, fps, local, all };
}
let audition: ReturnType<typeof indexAudition> | undefined;
/** Playback stopped at the audition's end. Play carries on from there. */
let finished = false;
/**
 * The listen or passage has made its one stop, or the editor picked a point on the timeline. From then on the video
 * plays until they pause it: it stops at its end once, and never again while it is open.
 */
let through = false;
/** The frame rate of the listen or passage that's open, or 30 with neither. */
const frameRate = () => audition?.fps ?? passage?.fps ?? 30;
/** The clock at the previous reading while playing, to see playback cross a boundary. */
let lastClock: number | undefined;
/**
 * Playback was running when the last passage or listen was let go. The same one taken up again carries on
 * as it was: it plays only if this is set or the video is playing, so a paused video stays paused.
 */
let carry = false;
// A passage set up again after its cleanup keeps whether it stopped upon reaching its end.
let endedPassage = false;
/**
 * A clip that plays over the monitor has the playhead and says where it is: Before on an edit that isn't a cut.
 * The attached media waits under it, and its clock isn't read: a pause or a seek of its own that lands late would
 * put the playhead back where the media stopped.
 */
let borrower: { pause(): void; playing?(): boolean } | undefined;
let pendingPlay: AbortController | undefined;
/** Outgoing video paused by a version switch: its queued native `pause` event must not overwrite the new version's playhead. */
let suppressPauseClock: HTMLVideoElement | null = null;
/** Who hears the editor pause the video. */
const editorPauses = new Set<() => void>();
/**
 * The element that was playing came down without a pause: the video changed under it (an edit landed, its preview
 * finished, its timeline was read again). The editor didn't stop it, so the element put up in its place, in the same
 * moment and at the same playhead (`at`), plays on. `el` is that element once it is up. Nothing up in its place by
 * then means the video closed, and a playhead moved meanwhile means another project or a clip from Media opened.
 * A pause or a play ends the handover: the editor's own, or one from a passage or listen set up again, which carries
 * on as it was by itself.
 */
let handover: { at: number; el?: HTMLVideoElement } | undefined;
/** Active muted reverse-shuttle timer (J key), used across macOS, Windows and Linux where negative playbackRate isn't supported. */
let reverseTimer: ReturnType<typeof setInterval> | null = null;
let reverseLastTick = 0;
let reverseSeekInFlight = false;
/** Normal playback speed saved before forward shuttle temporarily accelerates `video.playbackRate`. */
let savedPreShuttleRate: number | undefined;
const REVERSE_TICK_MS = 60;
const isPlaying = () => reverseTimer !== null || !!pendingPlay || !!handover
  || (!!video && (isFastStreamSwapping(video) ? usePlayerStore.getState().playing : !video.paused && !video.ended));

function stopReverseTimer() {
  if (reverseTimer === null) return false;
  clearInterval(reverseTimer);
  reverseTimer = null;
  return true;
}

function clearShuttle(restoreRate = true) {
  const wasReversing = stopReverseTimer();
  if (restoreRate && savedPreShuttleRate !== undefined) {
    const rate = savedPreShuttleRate;
    savedPreShuttleRate = undefined;
    if (video) {
      video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    }
  } else if (!restoreRate) {
    savedPreShuttleRate = undefined;
  }
  const st = usePlayerStore.getState();
  if (st.shuttleRate !== 0) st.setShuttleRate(0);
  return wasReversing;
}
function cancelPendingPlay() {
  if (!pendingPlay) return;
  pendingPlay.abort();
  pendingPlay = undefined;
  usePlayerStore.getState().setPlaying(false);
}
/**
 * Take up the handover on `el`, once the component that put it up has finished setting it up: a stream has its
 * joins, and a file has its metadata and the playhead's place on it.
 */
function carryOn(el: HTMLVideoElement) {
  const resume = () => {
    if (handover?.el !== el || video !== el) return;
    handover = undefined;
    if (!el.paused && !el.ended) return;
    playbackLog("transport carry-on", { el: logId(el), at: usePlayerStore.getState().time });
    player.play();
  };
  // A stream has nothing to load until it's played. A file is played once it knows its length, as its component
  // puts it at the playhead then: played before, it would start from its top.
  if (el.readyState >= 1 || !el.getAttribute("src")) queueMicrotask(resume);
  else el.addEventListener("loadedmetadata", resume, { once: true });
}
function letGo() {
  const was = isPlaying();
  player.pause();
  carry = was;
}

/** The passage or listen stops at `end`, its one stop: from then on it plays until the editor pauses it. */
function stopAtEnd(end: number) {
  player.pause();
  player.seek(end, true);
  through = true;
}

function readClock(el: HTMLVideoElement) {
  if (el !== video || el.readyState < 1 || borrower || queuedScrub !== undefined || isFastStreamSwapping(el) || awaitingPreviewSeek(el)) return;
  const media = stream?.sourceTime?.() ?? el.currentTime + streamOffset() + liveShift;
  const t = clock ? clock.toView(media) : media;
  if (passage && (!el.paused || el.ended) && !el.seeking) {
    const prev = lastClock;
    lastClock = t;
    // Footage a waiting call takes out plays as Scarlet staged it: stepped over, as the video will run.
    const halfFrame = 0.5 / passage.fps;
    const skip = passage.skipsAt?.(t, t + halfFrame).find(s => t >= s.start - halfFrame && t < s.end - halfFrame);
    if (skip) {
      playbackLog("transport step-over", { t, from: skip.start, to: skip.end, staged: true });
      player.seek(skip.end, true);
      return;
    }
    // Playing across the end stops there. Played on from it, or from a point picked past it, nothing stops it.
    if (!through && prev !== undefined && prev < passage.end && t >= passage.end) {
      playbackLog("transport passage-end", { t, end: passage.end });
      stopAtEnd(passage.end);
      ranOut = true;
      return;
    }
  }
  if (audition && !el.seeking) {
    // The final reading can arrive already paused. An intermediate fallback chunk also emits ended.
    const frame = 1 / audition.fps;
    const atVideoEnd = el.ended && Math.abs(t - usePlayerStore.getState().duration) <= frame;
    if (atVideoEnd && Math.abs(t - audition.end) <= frame) finished = true;
    else if ((atVideoEnd || (!el.ended && !el.paused)) && auditionStep(t)) return;
  }
  usePlayerStore.getState().setTime(t);
}

/**
 * Act on the reading nearest each boundary, so a join lands within half a frame of the cut.
 * A join is a seek on the element that's playing: WebKit resumes a playing element sooner than
 * it starts a paused one or a second element.
 */
function auditionStep(t: number) {
  const a = audition!;
  const prev = lastClock;
  lastClock = t;
  const reach = prev !== undefined && t > prev && t - prev < 0.25 ? t + (t - prev) / 2 : t;
  const crossed = (at: number) => prev !== undefined && prev < at && reach >= at;
  // Playback just after a join can read a hair before the resume point. That is the join, not removed footage.
  // Under a join clock the removed footage isn't in the media at all, so playback runs through the join untouched.
  // The cut and the rendered join can be rounded to frames apart by a fraction of one: that is still the same cut.
  // Seeking the playing element there would flush its sound and say the start of the next word again.
  const sameCut = 0.5 / a.fps;
  // A long clock step can cross a shortened listen's entire skip between readings. Removed footage is never played,
  // wherever the listen started or was taken on to: what other cuts took out is stepped over beyond it too.
  const nearby = through ? a.all(t, reach) : a.all(Math.min(prev ?? t, t), reach);
  const skip = nearby.find(s => s.removed ? reach >= s.start && t < s.end - sameCut &&
    !(clock && joinsAt(clock, s.start - sameCut, s.start + sameCut).some(r => r.start <= s.start + sameCut && r.end >= s.end - sameCut))
    : !through && crossed(s.start));
  // Played on from past the listen's end (the editor paused before its stop and skipped on), there is no stop left.
  const free = through || (prev ?? t) >= a.end;
  const last = free ? usePlayerStore.getState().duration || Infinity : a.end;
  if (skip && skip.end < last) {
    // A join made by seeking the playing element: the sound and picture break here until the seek lands.
    playbackLog("transport step-over", { t, from: skip.start, to: skip.end, removed: skip.removed, joined: !!clock });
    player.seek(skip.end, true);
  } else if (free) {
    if (!skip) return false;
    // Removed footage runs to the end of the video: nothing is left to play.
    player.pause();
  } else if (skip || crossed(a.end)) {
    playbackLog("transport listen-end", { t, end: a.end });
    stopAtEnd(a.end);
    finished = true;
  } else return false;
  return true;
}

/** How a drag on the timeline ended. */
export interface ScrubRelease { marked?: boolean }

/**
 * A press on the timeline pauses while the pointer is down, then carries on as it was. A listen or passage that
 * played to its end and stopped there was still being played: the editor didn't pause it, so it plays from the
 * point they pick. A listen plays on from that point until the editor pauses it, past its own end.
 */
export function pauseForScrub(gesture: AbortSignal, fps = frameRate()) {
  scrubFps = fps;
  // Another click can arrive before the previous play or pause event reaches the store.
  // Read this transport directly. A Before clip handles its own pause and resume.
  const playing = isPlaying();
  const resume = playing || (!!audition && finished) || (!!passage && ranOut);
  const owner = audition ?? passage;
  usePlayerStore.setState({ scrubGesture: gesture });
  gesture.addEventListener("abort", () => {
    if (usePlayerStore.getState().scrubGesture === gesture) {
      flushScrub();
      usePlayerStore.setState({ scrubGesture: undefined });
    }
  }, { once: true });
  player.pause();
  if (video) notifyFastStreamScrubStart(video);
  // Marking a range picks a stretch to talk about, not a point to play from: it plays on only if the video was playing.
  // A point picked plays on from there past the listen's end; a marked range leaves the listen's one stop where it was.
  return (release?: ScrubRelease) => {
    stream?.finishSeek?.();
    if (!release?.marked && owner && (audition ?? passage) === owner) through = true;
    if (release?.marked ? playing : resume) {
      if (video && !borrower) notifyFastStreamScrubResume(video, player.elementTime(usePlayerStore.getState().time));
      player.play();
    }
  };
}

function tick() {
  const v = video;
  if (!v) return;
  if (isFastStreamSwapping(v)) {
    raf = requestAnimationFrame(tick);
    return;
  }
  readClock(v);
  if (!v.paused && !v.ended) raf = requestAnimationFrame(tick);
  else raf = null;
}

export const player = {
  attach(el: HTMLVideoElement | null, controls?: StreamControls, preparedAt?: number) {
    if (video && video !== el) this.detach();
    video = el;
    stream = controls;
    parkedFrame = preparedAt;
    clock = undefined;
    liveShift = 0;
    liveDuration = undefined;
    liveSeekResync = undefined;
    suppressPauseClock = null;
    if (!el) return;
    playbackLog("transport attach", { el: logId(el), name: el.getAttribute("aria-label"), streamed: !!controls, at: usePlayerStore.getState().time });
    const st = usePlayerStore.getState();
    // The speed the editor picked is this element's own from the start. A source set on it later puts its speed back
    // to the element's default, which on a new element is 1×: the video and the picker would both drop to it.
    if (st.rate > 0) {
      if (el.defaultPlaybackRate !== st.rate) el.defaultPlaybackRate = st.rate;
      if (el.playbackRate !== st.rate) el.playbackRate = st.rate;
    }
    const onPlay = () => {
      if (isFastStreamSwapping(el)) return;
      st.setPlaying(true);
      if (raf === null) raf = requestAnimationFrame(tick);
    };
    const onPause = () => {
      if (isFastStreamSwapping(el)) return;
      // Pausing the previous listen queues a native event. A newer, buffering listen or reverse shuttle owns Play now.
      if (pendingPlay || reverseTimer !== null) return;
      if (usePlayerStore.getState().shuttleRate > 0) clearShuttle(true);
      st.setPlaying(false);
      if (suppressPauseClock === el) {
        suppressPauseClock = null;
        return;
      }
      readClock(el);
    };
    // A raw file's prepared section ends and the next one plays on: the video didn't stop, and a shuttle keeps its speed.
    const onEnded = () => {
      if (isFastStreamSwapping(el)) return;
      if (el === video && stream?.continues?.()) return;
      onPause();
    };
    const onMeta = () => {
      if (isFastStreamSwapping(el)) return;
      st.setDuration(mediaDuration(el));
    };
    const onRate = () => {
      if (isFastStreamSwapping(el)) return;
      const current = usePlayerStore.getState();
      if (current.shuttleRate === 0 && el.playbackRate !== current.rate) current.setRate(el.playbackRate);
    };
    const onSeek = () => {
      if (isFastStreamSwapping(el)) return;
      if (queuedScrub !== undefined && !el.seeking) flushScrub();
      else readClock(el);
    };
    const refreshReadiness = () => {
      if (isFastStreamSwapping(el)) return;
      const playbackReady = !el.paused && !el.ended && !el.seeking && el.readyState >= 3;
      if (usePlayerStore.getState().playbackReady !== playbackReady) usePlayerStore.setState({ playbackReady });
    };
    const clearReadiness = () => {
      if (isFastStreamSwapping(el)) return;
      if (usePlayerStore.getState().playbackReady) usePlayerStore.setState({ playbackReady: false });
    };
    const listeners: [keyof HTMLMediaElementEventMap, () => void][] = [
      ["playing", refreshReadiness],
      ["seeked", refreshReadiness],
      ["seeking", clearReadiness],
      ["waiting", clearReadiness],
      ["emptied", () => { forgetFileFrame(); queuedScrub = undefined; clearReadiness(); }],
      ["play", onPlay],
      // A quick resume can overtake a queued pause. It must not cancel playback or the shuttle speed.
      // An element that plays out says `pause` before `ended`: a section with another after it hasn't stopped.
      ["pause", () => { if (el.paused && !(el.ended && el === video && stream?.continues?.())) onPause(); }],
      ["ended", onEnded],
      ["loadedmetadata", onMeta],
      ["durationchange", onMeta],
      ["ratechange", onRate],
      ["seeking", onSeek],
      ["seeked", onSeek],
      ["timeupdate", onSeek],
    ];
    for (const [name, listener] of listeners) el.addEventListener(name, listener);
    detachFn = () => {
      for (const [name, listener] of listeners) el.removeEventListener(name, listener);
    };
    if (stream?.duration || Number.isFinite(el.duration)) onMeta();
    if (handover && !handover.el && Math.abs(usePlayerStore.getState().time - handover.at) < 1e-6) {
      handover.el = el;
      carryOn(el);
    } else handover = undefined;
  },
  detach() {
    const was = isPlaying();
    if (video) playbackLog("transport detach", { el: logId(video), playing: was, at: usePlayerStore.getState().time });
    if (video) handover = was ? { at: usePlayerStore.getState().time } : undefined;
    const given = handover;
    // React puts the next element up in the same commit. Once that is over, nothing is coming.
    if (given) queueMicrotask(() => { if (handover === given && !given.el) handover = undefined; });
    clearShuttle(false);
    cancelPendingPlay();
    detachFn?.();
    detachFn = null;
    if (raf !== null) cancelAnimationFrame(raf);
    raf = null;
    queuedScrub = undefined;
    forgetFileFrame();
    video = null;
    stream = undefined;
    clock = undefined;
    liveShift = 0;
    liveDuration = undefined;
    liveSeekResync = undefined;
    suppressPauseClock = null;
    usePlayerStore.getState().setDuration(0);
    usePlayerStore.getState().setPlaying(false);
  },
  /**
   * A thread selection owns the bounded transport until its view releases it. `again` takes up the passage the
   * editor is already on, after something around it changed: it stays where it is, and plays only if it was playing.
   */
  previewRange(range: TimeRange, fps: number, stillAt?: number, again = false, picked = false, skips?: TimeRange[]) {
    const resume = again && (carry || isPlaying());
    const ended = again && (ranOut || endedPassage);
    endedPassage = false;
    playbackLog("transport passage", { start: range.start, end: range.end, stillAt, again, resume, picked: picked || undefined, at: usePlayerStore.getState().time, by: calledBy(2) });
    this.pause();
    audition = undefined;
    const owned = { start: range.start, end: range.end, fps, skipsAt: skips?.length ? indexRanges(skips) : undefined };
    passage = owned;
    ranOut = false;
    // The same passage set up again keeps what the editor did with it. A new one stops at its end, unless they
    // picked where it starts.
    through = again ? through : picked;
    const time = usePlayerStore.getState().time;
    this.seek(again ? time : stillAt ?? owned.start, true);
    if (again ? resume : stillAt === undefined) this.play();
    else if (ended && Math.abs(time - owned.end) < 0.5 / fps) ranOut = true;
    return () => {
      if (passage !== owned) return;
      endedPassage = ranOut;
      letGo();
      passage = undefined;
      ranOut = false;
      lastClock = undefined;
    };
  },
  /**
   * Play one spot with its skips. The returned callback ends the audition. `again` takes up the listen the editor
   * is already on, after something around it changed: it stays where it is, and plays only if it was playing.
   * `paused` seeks to the listen's start without starting playback (e.g. advancing after a revision while paused).
   */
  audition(next: Audition, fps: number, again = false, paused = false) {
    const resume = again && !paused && (carry || isPlaying());
    playbackLog("transport listen", { start: next.start, end: next.end, from: next.from, skips: next.skips.map(s => [s.start, s.end, s.removed ? "removed" : "skip"]),
      again, resume, paused: paused || undefined, joined: !!clock, at: usePlayerStore.getState().time, by: calledBy(2) });
    this.pause();
    passage = undefined;
    ranOut = false;
    endedPassage = false;
    const owned = indexAudition(next, fps);
    audition = owned;
    // The same listen set up again keeps what the editor did with it. A new one stops at its end, unless they
    // picked where it starts.
    through = again ? through : !!next.through;
    const time = usePlayerStore.getState().time;
    this.seek(again ? time : owned.from ?? owned.start, true);
    // A listen that had played to its end is still at its end: Play carries on from there.
    finished = again && Math.abs(time - owned.end) < 0.5 / fps;
    if (again ? resume : !paused) this.play();
    return () => {
      if (audition !== owned) return;
      letGo();
      audition = undefined;
      finished = false;
      lastClock = undefined;
    };
  },
  seek(t: number, previewFrame = false) {
    suppressPauseClock = null;
    if (!reverseSeekInFlight && reverseTimer !== null) {
      stopReverseTimer();
      usePlayerStore.setState({ shuttleRate: 0, playing: false });
    }
    const resume = !!pendingPlay;
    cancelPendingPlay();
    const st = usePlayerStore.getState();
    const max = st.duration > 0 ? st.duration : Infinity;
    let target = t;
    lastClock = undefined;
    if (audition) {
      // Removed footage closes up on After. A point inside it lands where the footage resumes,
      // or just before the cut when a key or reverse play steps back into it.
      const removed = audition.all(target).find(s => s.removed && target > s.start && target < s.end);
      if (removed) target = !st.scrubGesture && t < st.time ? removed.start : removed.end;
      finished = false;
    }
    // Media with its joins inside has no frame for footage that was cut, and reads a join as where the footage
    // resumes. A key that stepped back onto a cut would land there again, and never get past it. It lands a frame
    // before the cut, so the next step goes on back.
    if (clock && !st.scrubGesture && t < st.time) {
      const gone = joinsAt(clock, target).find(r => target >= r.start && target < r.end);
      if (gone) target = Math.max(passage?.start ?? 0, gone.start - 1 / frameRate());
    }
    ranOut = false;
    const clamped = Math.max(0, Math.min(max, target));
    if (liveSeekResync) {
      let committed = false;
      const commitTime = () => {
        if (!committed) {
          committed = true;
          st.setTime(clamped, true);
        }
      };
      if (liveSeekResync(clamped, commitTime)) {
        commitTime();
        playbackLog("transport seek", { to: clamped, resync: true, playing: isPlaying(), scrub: !!st.scrubGesture || undefined, ready: video?.readyState }, "transport seek");
        if (resume) this.play();
        return;
      }
    }
    const media = clock ? clock.toMedia(clamped) : clamped;
    const halfFrame = 0.5 / frameRate();
    const prepared = parkedFrame !== undefined && Math.abs(media - parkedFrame) < halfFrame && video && video.paused && !video.seeking
      && video.readyState >= 2 && Math.abs(video.currentTime + streamOffset() - media) < halfFrame;
    parkedFrame = undefined;
    queuedScrub = undefined;
    if (!st.scrubGesture) forgetFileFrame();
    if (!prepared) {
      const handled = stream?.seek(media, previewFrame);
      if (!handled && video) {
        const elementAt = media - streamOffset();
        notifyFastStreamSeek(video, elementAt);
        if (video.readyState >= 1 && !isFastStreamSwapping(video)) {
          // Only local file seeks share the decoder's presentation queue. Streams manage their own buffers.
          if (st.scrubGesture && !borrower && video.paused && (!stream || stream.offset !== undefined) &&
              video.getAttribute("src") && (!video.currentSrc.startsWith("blob:") || isPreparedPreview(video)) && typeof video.requestVideoFrameCallback === "function") {
            if (fileFrame?.cancel) queuedScrub = elementAt;
            else seekFileFrame(video, elementAt);
          } else if (previewFrame && st.scrubGesture && !stream && !clock && !borrower && video.paused && video.seeking) queuedScrub = media;
          else seekFile(video, elementAt);
        }
      }
    }
    playbackLog("transport seek", { to: clamped, media: clock ? media : undefined, asked: t === clamped ? undefined : t, playing: isPlaying(),
      scrub: !!st.scrubGesture || undefined, ready: video?.readyState }, "transport seek");
    st.setTime(clamped, true);
    // Transcript clicks, keyboard steps and edit links are committed positions.
    // Only a moving pointer needs the delay before preparing a missing frame.
    if (!st.scrubGesture) stream?.finishSeek?.();
    if (resume) this.play();
  },
  prepare() { return stream?.prepare(); },
  stillReady(time: number) { stream?.stillReady?.(this.mediaTime(time)); },
  play() {
    flushScrub(true);
    forgetFileFrame();
    suppressPauseClock = null;
    // A passage played to the end of the video plays again from its top. Anywhere else, Play carries on.
    if (passage) {
      const st = usePlayerStore.getState();
      if (st.duration > 0 && st.time >= st.duration - 1 / passage.fps) {
        this.seek(passage.start, true);
        through = false;
      }
    }
    if (audition && (finished || through)) {
      // The listen stopped at its end by itself. Play carries on from there, and nothing stops it again but the
      // editor or the end of the video, where Play listens from the top.
      const st = usePlayerStore.getState();
      if (st.duration > 0 && st.time >= st.duration - 1 / audition.fps) {
        this.seek(audition.start, true);
        through = !!audition.through;
      } else through = true;
      finished = false;
    }
    // Played on, the passage is no longer stopped at its end: a press after the editor pauses only moves.
    ranOut = false;
    // A play with nothing up yet is for the element on its way, which a handover still brings.
    if (video) handover = undefined;
    if (pendingPlay) return;
    const opened = this.prepare();
    playbackLog("transport play", { at: usePlayerStore.getState().time, el: video ? logId(video) : "none", ready: video?.readyState, by: calledBy() });
    // A video with nothing to play would say that it plays, and wait for good.
    if (opened === false) return this.pause();
    // A pause or a new source before playback began ends the attempt, which is ordinary. Anything else is a refusal.
    const el = video;
    if (!el) return;
    const refused = (error: unknown) => {
      // A pending start can fail without a pause event. A newer click may already be
      // buffering on this same paused video, in which case its Play still owns the button.
      if (el === video && !this.isPlaying()) usePlayerStore.getState().setPlaying(false);
      logPlayRefusal(el, "transport", error);
    };
    const at = usePlayerStore.getState().time;
    let buffer: TimeRange | undefined;
    if (el.paused && stream?.bufferThrough) {
      if (audition && (clock || audition.bufferBeforePlay) && at >= audition.start && at < audition.end) {
        const start = this.mediaTime(at);
        // A scrub may extend the audition far beyond its original cut. Keep preroll bounded on that timeline too.
        buffer = { start, end: Math.min(this.mediaTime(audition.end), start + 5) };
      } else buffer = stream.startBuffer?.();
    }
    if (buffer && stream?.bufferThrough) {
      const { start, end } = buffer;
      const controller = new AbortController();
      const ready = stream.bufferThrough(start, end, controller.signal);
      if (ready) {
        pendingPlay = controller;
        usePlayerStore.getState().setPlaying(true);
        void ready.then(() => {
          if (controller.signal.aborted) return;
          pendingPlay = undefined;
          return el.play();
        }).catch(error => {
          if (controller.signal.aborted) return;
          if (pendingPlay === controller) pendingPlay = undefined;
          refused(error);
        });
        return;
      }
    }
    if (isFastStreamSwapping(el)) {
      notifyFastStreamPlay(el, refused);
      usePlayerStore.getState().setPlaying(true);
      return;
    }
    // Starting the Mac decoder while it still has the old position buffered can
    // strand its clock on the new frame. Start as soon as that seek lands. Keep
    // Pause and newer clicks live, even if WebKit omits the event.
    if (el.paused && el.seeking && isPreparedPreview(el)) {
      const controller = new AbortController();
      pendingPlay = controller;
      usePlayerStore.getState().setPlaying(true);
      const start = () => {
        if (pendingPlay !== controller) return;
        pendingPlay = undefined;
        controller.abort();
        if (video !== el) return;
        if (isFastStreamSwapping(el)) notifyFastStreamPlay(el, refused);
        else void el.play().catch(refused);
      };
      // A queued event for the previous click can outlive its listener.
      const landed = () => { if (!el.seeking) start(); };
      const timer = setTimeout(start, 180);
      controller.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        el.removeEventListener("seeked", landed);
      }, { once: true });
      el.addEventListener("seeked", landed);
      return;
    }
    // A file that doesn't know its length yet can't be put at the playhead: played now, WebKit starts it from its
    // top, and a cut opened on a new element would play from 0:00. It plays once it knows, from the playhead.
    if (el.readyState < 1 && el.getAttribute("src") && (!stream || stream.offset !== undefined)) {
      const controller = new AbortController();
      pendingPlay = controller;
      usePlayerStore.getState().setPlaying(true);
      el.addEventListener("loadedmetadata", () => {
        if (controller.signal.aborted || pendingPlay !== controller) return;
        pendingPlay = undefined;
        if (el !== video) return usePlayerStore.getState().setPlaying(false);
        const want = this.elementTime(usePlayerStore.getState().time);
        if (Math.abs(el.currentTime - want) > 0.5 / frameRate())
          el.currentTime = Math.max(0, Number.isFinite(el.duration) ? Math.min(want, el.duration) : want);
        void el.play().catch(refused);
      }, { once: true, signal: controller.signal });
      // A file that failed to load never knows its length: the wait would hold the transport on Playing over a still
      // picture, Play would do nothing, and new working cuts would be held back as they are during playback.
      el.addEventListener("error", () => {
        if (controller.signal.aborted || pendingPlay !== controller) return;
        pendingPlay = undefined;
        usePlayerStore.getState().setPlaying(false);
      }, { once: true, signal: controller.signal });
      return;
    }
    void el.play().catch(refused);
  },
  /** A reload pauses the element without a user pause. Put its resume through the normal
   * cancelable metadata wait so Pause, a scrub, and a second read failure can supersede it. */
  reloadFile(el: HTMLVideoElement, resume: boolean) {
    if (!this.ownsPlayhead(el)) { el.load(); return; }
    const play = resume || !!pendingPlay || (!el.paused && !el.ended);
    cancelPendingPlay();
    el.load();
    if (play) this.play();
  },
  pause(resetRate = false) {
    const was = isPlaying();
    if (was) playbackLog("transport pause", { at: usePlayerStore.getState().time, by: calledBy() });
    const wasReversing = clearShuttle(true);
    carry = false;
    // A passage or listen let go between one element and the next pauses nothing that's up. It keeps the handover,
    // and takes it as its own `carry`.
    if (video) handover = undefined;
    cancelPendingPlay();
    stream?.pause?.();
    if (video) notifyFastStreamPause(video);
    video?.pause();
    if (wasReversing || (video && isFastStreamSwapping(video))) usePlayerStore.getState().setPlaying(false);
    // Whatever stops the video stops what is on screen: a clip playing over the monitor too.
    borrower?.pause();
    if (resetRate && was) this.resetRateOnPause();
  },
  /**
   * Pause the outgoing video and set the playhead for a version switch without seeking the outgoing element
   * (whose duration may belong to a different version). Suppresses any queued `pause` event from writing the
   * outgoing element's `currentTime` back over `time`.
   */
  pauseAndReset(time: number) {
    forgetFileFrame();
    queuedScrub = undefined;
    const outgoing = video;
    const wasMediaPlaying = !!outgoing && !outgoing.paused && !outgoing.ended;
    suppressPauseClock = wasMediaPlaying ? outgoing : null;
    this.pause();
    const st = usePlayerStore.getState();
    if (st.playing) st.setPlaying(false);
    st.setTime(Math.max(0, time), true);
  },
  /** Reset playback to 1× when the editor pauses, leaving the shortcut's chosen speed intact for the next speed-up. */
  resetRateOnPause() {
    if (!usePlayerStore.getState().resetRateForPause()) return;
    if (video) {
      video.defaultPlaybackRate = 1;
      video.playbackRate = 1;
    }
  },
  /**
   * Hand the playhead to a clip that plays over the monitor. The attached media pauses, and its clock isn't read
   * until the returned callback takes the playhead back, when the media goes to where the clip left it.
   */
  lendPlayhead(to: { pause(): void; playing?(): boolean }) {
    this.pause();
    forgetFileFrame();
    queuedScrub = undefined;
    borrower = to;
    return () => {
      if (borrower !== to) return;
      borrower = undefined;
      this.seek(usePlayerStore.getState().time, true);
    };
  },
  /** The editor's own play or pause: Space, the play button or a click on the picture. */
  toggle() {
    if (!video) return;
    const pausedNow = isFastStreamSwapping(video) ? !usePlayerStore.getState().playing : video.paused || video.ended;
    if (reverseTimer === null && !pendingPlay && pausedNow) this.play();
    else {
      this.pause(true);
      // The clock is published a few times a second while playing: read the frame it stopped on before telling
      // anyone, so a pause heard here has the time the picture shows.
      if (video) readClock(video);
      for (const heard of editorPauses) heard();
    }
  },
  /** Hear each pause the editor makes with `toggle`, not one the app makes on its own. */
  onEditorPause(heard: () => void) {
    editorPauses.add(heard);
    return () => { editorPauses.delete(heard); };
  },
  setRate(rate: number) {
    clearShuttle(false);
    if (video) {
      video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    }
    usePlayerStore.getState().setRate(rate);
  },
  /** J/K/L forward shuttle: plays at 1×, then steps to 2× and 4× on repeated presses. */
  shuttleForward() {
    if (!video) return;
    stopReverseTimer();
    const st = usePlayerStore.getState();
    const cur = st.shuttleRate;
    const next = cur <= 0 ? 1 : cur === 1 ? 2 : 4;
    if (savedPreShuttleRate === undefined) savedPreShuttleRate = st.rate || 1;
    st.setShuttleRate(next);
    // The default too: a source put in while the shuttle runs starts at the element's default speed.
    video.defaultPlaybackRate = next;
    video.playbackRate = next;
    if (video.paused || video.ended) this.play();
  },
  /** J/K/L reverse shuttle: muted backward visual stepping at −1×, −2× and −4× across macOS, Windows and Linux. */
  shuttleReverse() {
    if (!video) return;
    const st = usePlayerStore.getState();
    const cur = st.shuttleRate;
    const next = cur >= 0 ? -1 : cur === -1 ? -2 : -4;
    if (savedPreShuttleRate !== undefined) {
      const rate = savedPreShuttleRate;
      savedPreShuttleRate = undefined;
      video.defaultPlaybackRate = rate;
      video.playbackRate = rate;
    }
    carry = false;
    handover = undefined;
    cancelPendingPlay();
    stream?.pause?.();
    notifyFastStreamPause(video);
    video.pause();
    borrower?.pause();
    usePlayerStore.setState({ shuttleRate: next, playing: true });
    reverseLastTick = performance.now();
    if (reverseTimer === null) {
      reverseTimer = setInterval(() => {
        const now = performance.now();
        const dt = Math.min(0.25, Math.max(0.01, (now - reverseLastTick) / 1000));
        reverseLastTick = now;
        const speed = usePlayerStore.getState().shuttleRate;
        if (speed >= 0 || !video) {
          stopReverseTimer();
          return;
        }
        const curTime = usePlayerStore.getState().time;
        const target = Math.max(0, curTime + speed * dt);
        reverseSeekInFlight = true;
        try {
          this.seek(target, true);
        } finally {
          reverseSeekInFlight = false;
        }
        if (target <= 0) {
          clearShuttle(true);
          usePlayerStore.getState().setPlaying(false);
        }
      }, REVERSE_TICK_MS);
    }
  },
  /** J/K/L stop: halts playback or reverse shuttle, restores speed to normal, and notifies pause listeners. */
  shuttleStop() {
    const wasMoving = isPlaying() || usePlayerStore.getState().shuttleRate !== 0;
    this.pause();
    if (video) readClock(video);
    if (wasMoving) {
      for (const heard of editorPauses) heard();
    }
  },
  element() {
    return video;
  },
  /** Undefined for other playback paths. Null means the file has not shown a frame for this seek yet. */
  scrubPresentation(el: HTMLVideoElement) {
    return fileFrame?.el === el ? fileFrame.presented : undefined;
  },
  ownsPlayhead(el: HTMLVideoElement) { return el === video && !borrower; },
  /** Only the same paused file on the timeline's own clock can supply its exact drag picture. */
  scrubVideo(file: string) {
    if (!video?.paused || clock || stream || borrower || !usePlayerStore.getState().scrubGesture) return;
    if (isPreparedPreview(video, file)) return video;
    if (video.getAttribute("src") === file && video.currentSrc && video.currentSrc === video.src) return video;
  },
  /** Whether playback is running on the attached player or a clip borrowing the playhead (Before). */
  isPlaying() {
    return isPlaying() || !!borrower?.playing?.() || (!video && !borrower && usePlayerStore.getState().playing);
  },
  /**
   * Map element `el`'s media clock onto the transport's, when the media is a version with footage removed and the
   * transport shows the version before it. Undefined plays the media's own clock.
   */
  setJoins(el: HTMLVideoElement | null, joins: JoinClock | undefined) {
    if (!el || el !== video || clock === joins) return;
    clock = joins;
    playbackLog("transport joins", { el: logId(el), removed: joins?.removed.map(r => [r.start, r.end]), duration: joins?.duration });
    usePlayerStore.getState().setDuration(mediaDuration(el));
  },
  /**
   * Synchronize the transport's live clock shift, duration, and seek-resync hook after a seamless edit
   * applied while playing without pausing or seeking the decoder.
   */
  setLiveClock(el: HTMLVideoElement | null, opts: {
    shift?: number;
    duration?: number;
    time?: number;
    onSeekResync?: (time: number, commitTime: () => void) => boolean;
  }) {
    if (!el || el !== video) return;
    if (opts.shift !== undefined) liveShift = opts.shift;
    if (opts.duration !== undefined) liveDuration = opts.duration;
    liveSeekResync = opts.onSeekResync;
    const st = usePlayerStore.getState();
    st.setDuration(mediaDuration(el));
    if (opts.time !== undefined && Math.abs(opts.time - st.time) > 1e-6) {
      st.setTime(opts.time);
    }
  },
  /** Stop fetching at a review's last frame. Include the next frame so a stop on a
   * section boundary can land, and release the limit when playback continues. */
  reviewBufferEnd(el: HTMLVideoElement) {
    const review = audition ?? passage;
    if (!review || through || el !== video) return;
    return this.mediaTime(review.end) + 1 / review.fps;
  },
  /** If playback will jump across this media boundary, fetch where it lands.
   * Keep a frame past the departure so the native clock can cross it. A scrub
   * cancels a shortened listen's jump but still respects actual removals. */
  reviewResume(el: HTMLVideoElement, from: number, boundary: number) {
    if (el !== video || (!audition && !passage?.skipsAt)) return;
    const at = this.viewTime(boundary);
    const departure = at - 1 / frameRate();
    // The buffer can see a clock tick just across the jump before the transport
    // handles that same tick. An explicit seek clears lastClock.
    const before = Math.min(this.viewTime(from), lastClock ?? Infinity);
    const skip = audition
      ? (through ? audition.all : audition.local)(at).find(s =>
        s.start < departure && (s.removed || (!through && before < s.start)))
      : passage?.skipsAt?.(at).find(s => s.start < departure);
    if (skip) return this.mediaTime(skip.end);
  },
  /** Where the attached media should be for transport time `t`. */
  mediaTime(t: number) {
    return clock ? clock.toMedia(t) : t;
  },
  /** Where a frame of the attached media lies on the timeline currently drawn. */
  viewTime(media: number) { return clock ? clock.toView(media) : media; },
  /** The attached element's own clock at transport time `t`, as `readClock` reads it back. */
  elementTime(t: number) { return this.mediaTime(t) - streamOffset() - liveShift; },
  /** A bounded file can naturally end before another clock sample. Honor the listen's stop
   * before deciding whether a stretched passage needs the rest of the timeline. */
  endOfWindow(el: HTMLVideoElement, end: number) {
    if (!this.ownsPlayhead(el)) return false;
    const view = clock ? clock.toView(end) : end;
    if (passage && !through && view >= passage.end - 0.5 / passage.fps) {
      stopAtEnd(passage.end);
      ranOut = true;
      return false;
    }
    if (audition && !through && view >= audition.end - 0.5 / audition.fps) {
      stopAtEnd(audition.end);
      finished = true;
      return false;
    }
    return true;
  },
};
