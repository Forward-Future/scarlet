import { interactiveFrameUrl } from "../review/thumbs";
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { formatDisplayTime, type TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { errorName, logPath } from "../../lib/appLog";
import { player } from "../../lib/player";
import { logId, playbackLog } from "../../lib/playbackLog";
import { activeVideos, decoded } from "./useMonitorPicture";

const WIDTH = 320;
// Give a nearby seek a chance to finish while the pointer is moving. Once it
// settles elsewhere, a slow decode for the old position shouldn't hold it up.
const RETARGET_MS = 64;
// How long a hover waits for a seek once the file's index is read, and for the index itself.
const SEEK_MS = 500;
const METADATA_MS = 3_000;
// After a decoder error the file is opened again, a little later each time.
const REOPEN_MS = 2_000;
const MAX_REOPEN_MS = 60_000;
// How long a timeline nobody hovers waits for the player's picture before it opens the file anyway.
const MONITOR_MS = 2_500;

/** A playable file on the displayed timeline's clock, including its edits. */
export interface HoverVideo { url: string; lastFrame: number }

/** Calls `then` once the page's player shows a picture, or at once if it does or there is none. Returns how to stop. */
function afterMonitorPicture(then: () => void) {
  const monitor = document.querySelector<HTMLElement>(".watch-monitor");
  if (!monitor || activeVideos(monitor).some(decoded)) { then(); return () => {}; }
  const events = ["loadeddata", "canplay", "seeked"];
  const look = () => { if (activeVideos(monitor).some(decoded)) finish(); };
  const timer = window.setTimeout(finish, MONITOR_MS);
  for (const event of events) monitor.addEventListener(event, look, true);
  function stop() {
    window.clearTimeout(timer);
    for (const event of events) monitor!.removeEventListener(event, look, true);
  }
  function finish() { stop(); then(); }
  return stop;
}

function unload(video: HTMLVideoElement) {
  if (!video.hasAttribute("src")) return;
  video.removeAttribute("src");
  video.load();
}

/**
 * Seek a paused copy of the playable file. Keep the decoder open between hovers. A hover it is too slow for shows the
 * engine's stills until the pointer leaves, and the next hover tries it again. A file it can't read is opened again later.
 */
function hoverMovie(video: HTMLVideoElement, file: string, lastFrame: number, paint: (frame: HTMLVideoElement) => void, useStill: () => void) {
  let time: number | undefined;
  let requested: number | undefined;
  let drawn: number | undefined;
  let timeout: number | undefined;
  let stills = false;
  let errors = 0;
  let reopen: number | undefined;

  function clearWait() {
    window.clearTimeout(timeout);
    timeout = undefined;
  }
  function fail(reason: "timeout" | "no-metadata" | "out-of-range" | "no-picture" | "media-error") {
    if (!video.hasAttribute("src") || (stills && reason !== "media-error")) return;
    playbackLog("scrub-video-fallback", { reason, el: logId(video), t: time, ready: video.readyState });
    clearWait();
    if (reason === "no-picture") unload(video);
    else if (reason === "media-error") {
      unload(video);
      window.clearTimeout(reopen);
      reopen = window.setTimeout(() => {
        reopen = undefined;
        if (!video.hasAttribute("src")) video.src = file;
      }, Math.min(MAX_REOPEN_MS, REOPEN_MS * 2 ** errors++));
    } else stills = true;
    if (time !== undefined) useStill();
  }
  function seek() {
    if (time === undefined || !video.hasAttribute("src") || stills) return;
    let ready = false;
    if (video.readyState >= 1 && Number.isFinite(video.duration) && video.duration > 0) {
      // The MP4's audio can extend past the final picture.
      const at = Math.floor(Math.min(time, lastFrame) * 4) / 4;
      const reason = at >= video.duration ? "out-of-range" : video.readyState >= 2 && !video.videoWidth ? "no-picture" : undefined;
      if (reason) { fail(reason); return; }
      const matches = Math.abs(video.currentTime - at) < 0.001;
      const decoded = !video.seeking && video.readyState >= 2;
      ready = decoded && matches;
      // A completed seek is useful even if the pointer has moved again. Never draw the
      // decoder's empty surface, or a frame left over from a previous hover session.
      if (decoded && (matches || requested === video.currentTime) && drawn !== video.currentTime) {
        paint(video);
        drawn = video.currentTime;
      }
      if (!video.seeking && !ready && requested !== at) {
        requested = at;
        video.currentTime = at;
      }
    }
    // The wait for a seek starts once the file's index is read. Until then it waits for the index, and longer.
    if (!ready) timeout ??= video.readyState >= 1 ? window.setTimeout(() => fail("timeout"), SEEK_MS)
      : window.setTimeout(() => fail("no-metadata"), METADATA_MS);
    else clearWait();
  }
  function progress() {
    if (video.readyState >= 1) errors = 0;
    clearWait();
    seek();
  }
  video.addEventListener("loadedmetadata", progress);
  video.addEventListener("loadeddata", progress);
  video.addEventListener("seeked", progress);
  const mediaError = () => fail("media-error");
  video.addEventListener("error", mediaError);
  return {
    show(at: number) { time = at; seek(); return video.hasAttribute("src") && !stills; },
    hide() { time = requested = drawn = undefined; stills = false; clearWait(); },
    dispose() {
      window.clearTimeout(reopen);
      video.removeEventListener("loadedmetadata", progress);
      video.removeEventListener("loadeddata", progress);
      video.removeEventListener("seeked", progress);
      video.removeEventListener("error", mediaError);
      clearWait();
    },
  };
}

export function ScrubPreview({ start = 0, duration, frameVersion, pictureAspect = 16 / 9, frameAt, hoverVideo, suspended, hoverOnMoveOnly, note, pin, dragHint, displayClock, children }: {
  start?: number;
  duration: number;
  frameVersion?: string;
  pictureAspect?: number;
  frameAt(time: number, exact?: boolean): string | undefined;
  hoverVideo?: HoverVideo;
  suspended?: boolean;
  /** Opening an edit card can reposition the timeline under a stationary pointer. Wait for real movement. */
  hoverOnMoveOnly?: boolean;
  /** What the pointer is over, shown under the frame in the same card. */
  note?: ReactNode;
  /** A time to show instead of the one under the pointer, as a marker's own while the pointer is on it. */
  pin?: number;
  /** A quiet line under the time, shown only while a drag is held (not on hover). */
  dragHint?: ReactNode;
  displayClock?: TimelineDisplayClock;
  children: ReactNode;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const hint = useRef<HTMLSpanElement>(null);
  const file = hoverVideo?.url, lastFrame = hoverVideo?.lastFrame;

  // Match the picture's long side to the usual preview width. Leave room above the timeline in short windows.
  const pictureWidth = `min(${Math.min(WIDTH, WIDTH * pictureAspect)}px, ${40 * pictureAspect}dvh)`;

  // Read the file's seek index before the first hover. Pointer movement, playhead updates and zoom all share that one
  // decoder. Opened beside the player, as it was until 2026-12-16, this copy and the review bar's read the same file at
  // the same moment and held up the player's first picture. A hover doesn't wait.
  const openFile = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const el = video.current;
    if (!el || !file) return;
    let stop = () => {};
    const open = () => {
      openFile.current = undefined;
      stop();
      el.src = file;
    };
    openFile.current = open;
    stop = afterMonitorPicture(open);
    return () => {
      openFile.current = undefined;
      stop();
      unload(el);
    };
  }, [file]);

  // The page builds `frameAt` again whenever the project or its media change, which they do while videos cache or
  // Scarlet works. The bubble reads the latest one without being set up again: that would drop a drag in progress.
  const frameSource = useRef(frameAt);
  useLayoutEffect(() => { frameSource.current = frameAt; }, [frameAt]);
  // The bubble shows a pinned time or display clock from the next paint, without being set up again.
  const pinned = useRef(pin);
  const clockRef = useRef(displayClock);
  const repaint = useRef<() => void>(undefined);
  useLayoutEffect(() => { pinned.current = pin; clockRef.current = displayClock; repaint.current?.(); }, [pin, displayClock]);
  // The pointer a drag is held with. It outlives the bubble being set up again mid-drag, as it is when the view pages
  // or the frame-by-frame close-up opens and closes: the drag is still on, and its bubble goes on following it.
  const dragging = useRef<number>(undefined);
  // While the close-up has the drag, nothing here hears it end: let go then, and the drag is over.
  useEffect(() => {
    if (!suspended) return;
    const finish = (event: PointerEvent) => { if (event.pointerId === dragging.current) dragging.current = undefined; };
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [suspended]);
  useLayoutEffect(() => {
    if (suspended || !(duration > 0 && Number.isFinite(duration))) return;
    const track = bar.current!, tip = bubble.current!, canvas = picture.current!, stamp = label.current!;
    let x = 0;
    let time: number | undefined;
    let wanted: string | undefined;
    let pending: { url: string; controller: AbortController } | undefined;
    let retarget: number | undefined;
    let displayed: string | undefined;
    const context = canvas.getContext("2d");
    // Keep the last decoded pixels on screen while either source seeks the next frame.
    function draw(frame: HTMLVideoElement | HTMLImageElement) {
      const width = frame instanceof HTMLVideoElement ? frame.videoWidth : frame.naturalWidth;
      const height = frame instanceof HTMLVideoElement ? frame.videoHeight : frame.naturalHeight;
      if (!context || !width || !height) return;
      const scale = Math.min(1, WIDTH * 2 / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      context.drawImage(frame, 0, 0, w, h);
      canvas.hidden = false;
    }
    let paint = 0;

    // A cache miss decodes a frame on the engine. Keep one request in flight
    // and sample the latest pointer position instead of queuing old positions.
    async function fetchStill(url: string) {
      window.clearTimeout(retarget);
      const request = new AbortController();
      pending = { url, controller: request };
      let objectUrl: string | undefined;
      const started = performance.now(), target = time;
      let phase = "fetch", status: number | undefined;
      try {
        const response = await fetch(url, { signal: request.signal });
        status = response.status;
        phase = "http";
        if (!response.ok) throw Error("Unavailable preview frame");
        phase = "body";
        const bytes = await response.blob();
        if (request.signal.aborted) return;
        objectUrl = URL.createObjectURL(bytes);
        const image = new Image();
        image.src = objectUrl;
        phase = "decode";
        await image.decode();
        if (request.signal.aborted || (dragging.current !== undefined && wanted !== url)) return;
        draw(image);
        displayed = url;
      } catch (error) {
        if (!request.signal.aborted) {
          const path = logPath(url);
          playbackLog("scrub-frame-failed", { phase, status, t: target, ms: performance.now() - started,
            path: path.startsWith("/api/") ? path : undefined, name: errorName(error) });
        }
        if (!request.signal.aborted && wanted === url) {
          canvas.hidden = true;
          displayed = undefined;
        }
      } finally {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        if (pending?.controller === request) {
          window.clearTimeout(retarget);
          pending = undefined;
          if (wanted && wanted !== url && wanted !== displayed) void fetchStill(wanted);
        }
      }
    }
    function sample() {
      if (time === undefined) return;
      const url = interactiveFrameUrl(frameSource.current(time, dragging.current !== undefined), WIDTH * 2);
      if (!url) {
        canvas.hidden = true;
        displayed = undefined;
      }
      if (wanted === url) return;
      wanted = url;
      window.clearTimeout(retarget);
      if (!url || displayed === url) {
        pending?.controller.abort();
        pending = undefined;
      } else if (!pending) void fetchStill(url);
      else if (pending.url !== url) {
        retarget = window.setTimeout(() => {
          pending?.controller.abort();
          void fetchStill(url);
        }, RETARGET_MS);
      }
    }
    const movie = video.current && file && lastFrame !== undefined ? hoverMovie(video.current, file, lastFrame, draw, sample) : undefined;
    // While dragging a file, the monitor is already decoding the exact frame. Share it instead of launching
    // a second decode. A different clock, a slow seek or a lost decoder uses the ordinary still for this drag.
    let monitor: HTMLVideoElement | undefined;
    let presented: number | undefined;
    let monitorWait: number | undefined;
    let useStills = false;
    function stopFollowing() {
      if (presented !== undefined) monitor?.cancelVideoFrameCallback(presented);
      monitor = presented = undefined;
      window.clearTimeout(monitorWait);
      monitorWait = undefined;
    }
    function watchFrame(el: HTMLVideoElement) {
      presented = el.requestVideoFrameCallback((_, { mediaTime }) => {
        if (monitor !== el || time === undefined || !file) return;
        presented = undefined;
        // A seek can report its new time before the picture changes. Match the compositor's timestamp
        // to the exact frame the engine would return, including rounding at fractional frame rates.
        if (el !== player.scrubVideo(file)) return;
        const requested = frameSource.current(time, true);
        if (el.seeking || el.readyState < 2 || !el.videoWidth || !el.videoHeight ||
            !requested || requested !== frameSource.current(mediaTime, true)) {
          watchFrame(el);
          return;
        }
        draw(el);
        window.clearTimeout(monitorWait);
        monitorWait = undefined;
      });
    }
    function followMonitor() {
      const active = file && !useStills && player.scrubVideo(file);
      if (!active || !active.requestVideoFrameCallback) {
        stopFollowing();
        useStills = true;
        return false;
      }
      if (active !== monitor) {
        stopFollowing();
        monitor = active;
      }
      if (presented === undefined) watchFrame(active);
      monitorWait ??= window.setTimeout(() => {
        stopFollowing();
        useStills = true;
        sample();
      }, RETARGET_MS);
      return true;
    }
    function update() {
      paint = 0;
      const rect = track.getBoundingClientRect();
      if (!rect.width) return;
      const offset = Math.max(0, Math.min(rect.width, x - rect.left));
      time = dragging.current === undefined && pinned.current !== undefined ? pinned.current : start + duration * (offset / rect.width);
      const text = formatDisplayTime(time, clockRef.current);
      if (stamp.textContent !== text) stamp.textContent = text;
      if (hint.current) hint.current.hidden = dragging.current === undefined;
      tip.hidden = false;
      const width = tip.offsetWidth;
      const left = Math.max(0, Math.min(rect.width - width, offset - width / 2));
      tip.style.transform = `translateX(${left}px)`;
      if (dragging.current === undefined) openFile.current?.();
      if (dragging.current === undefined ? movie?.show(time) : followMonitor()) return;
      sample();
    }
    function move(event: PointerEvent) {
      if (dragging.current === undefined && event.target instanceof Element && event.target.closest("[data-no-scrub-preview]")) {
        hide();
        return;
      }
      if (dragging.current !== undefined ? event.pointerId !== dragging.current : event.pointerType === "touch" || event.buttons) return;
      x = event.clientX;
      if (!paint) paint = requestAnimationFrame(update);
    }
    function hide() {
      cancelAnimationFrame(paint);
      paint = 0;
      // A released drag no longer needs its bubble. Free the engine decoder
      // immediately for the exact, full-size monitor frame at the release point.
      window.clearTimeout(retarget);
      pending?.controller.abort();
      pending = undefined;
      time = wanted = undefined;
      movie?.hide();
      stopFollowing();
      useStills = false;
      displayed = undefined;
      tip.hidden = canvas.hidden = true;
    }
    function down(event: PointerEvent) {
      if (!event.isPrimary || event.button !== 0) return;
      if (event.target instanceof Element && event.target.closest("[data-no-scrub-preview]")) return;
      hide();
      dragging.current = event.pointerId;
      move(event);
    }
    function leave() { if (dragging.current === undefined) hide(); }
    // Only while the bubble is up: a pin that comes or goes then shows at once.
    repaint.current = () => { if (!tip.hidden && !paint) paint = requestAnimationFrame(update); };
    function finish(event: PointerEvent) {
      if (event.pointerId !== dragging.current) return;
      dragging.current = undefined;
      hide();
    }
    track.addEventListener("pointermove", move);
    if (!hoverOnMoveOnly) track.addEventListener("pointerenter", move);
    if (!hoverOnMoveOnly) track.addEventListener("pointerdown", down);
    track.addEventListener("pointerleave", leave);
    track.addEventListener("pointercancel", finish);
    track.addEventListener("pointerup", finish);
    track.addEventListener("lostpointercapture", finish);
    // A press that plays a cut's passage, in the red band or a grey gap, never captures the pointer. Let go off the
    // timeline, it would leave the drag on: the bubble would stay up and ask for an exact frame on every move.
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    return () => {
      repaint.current = undefined;
      hide();
      movie?.dispose();
      track.removeEventListener("pointermove", move);
      track.removeEventListener("pointerenter", move);
      track.removeEventListener("pointerdown", down);
      track.removeEventListener("pointerleave", leave);
      track.removeEventListener("pointercancel", finish);
      track.removeEventListener("pointerup", finish);
      track.removeEventListener("lostpointercapture", finish);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
    };
  }, [start, duration, frameVersion, file, lastFrame, suspended, hoverOnMoveOnly]);

  return <div ref={bar} className="relative">
    {children}
    <div ref={bubble} hidden aria-hidden="true" style={{ "--scrub-picture-width": pictureWidth, width: note ? WIDTH : undefined } as CSSProperties}
      className="scrub-preview pointer-events-none absolute bottom-full left-0 z-10 max-w-full overflow-hidden rounded-md border border-line bg-panel text-center shadow-lg">
      {file && <video ref={video} hidden muted playsInline preload="metadata" />}
      <canvas ref={picture} hidden style={{ aspectRatio: pictureAspect }} className="mx-auto max-w-full bg-black object-contain" />
      {/* A time, so it is set in the interface's face with even-width digits, as the ruler and clocks are. */}
      <span ref={label} className="scrub-preview-time block px-1.5 py-0.5 font-[family-name:var(--font-time)] text-xs whitespace-nowrap tnum" />
      {dragHint && <span ref={hint} hidden className="scrub-preview-hint">{dragHint}</span>}
      {note}
    </div>
  </div>;
}
