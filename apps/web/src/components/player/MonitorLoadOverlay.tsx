import { useCutFrame } from "../review/previewFrame";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { COMPARE_KEY } from "../../lib/hotkeys";

/** Matches `usePictureWait`'s blink threshold so instant cached switches show nothing extra. */
export const MONITOR_LOAD_GRACE_MS = 180;
/** Total wait before the optional Before shortcut hint fades in. */
export const MONITOR_LOAD_HINT_MS = 2500;
/** Duration of the smooth completion lift once playback is ready. */
export const MONITOR_LOAD_LEAVE_MS = 280;

type WaitStage = "preparing" | "applying" | "rendering" | "loading";

interface WaitProgress {
  done: number;
  total: number;
}

export interface LeadInFrames {
  fast?: string;
  sharp?: string;
}

interface VideoWaitInfo {
  marked: boolean;
  stage?: "rendering" | "loading";
  progress?: WaitProgress;
  fraction?: number;
}

interface DisplaySnapshot {
  stage: WaitStage;
  progress?: WaitProgress;
  fraction?: number;
  showHint: boolean;
}

function parseProgress(raw: string | undefined): WaitProgress | undefined {
  if (!raw) return undefined;
  const parts = raw.split("/");
  if (parts.length !== 2) return undefined;
  const done = Number(parts[0]);
  const total = Number(parts[1]);
  if (!Number.isInteger(done) || !Number.isInteger(total) || total <= 0 || done < 0) return undefined;
  return { done, total };
}

function parseFraction(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(1, value);
}

/** A video kept out of sight: hidden, or parked for a later switch. */
const isParked = (video: HTMLVideoElement) => !!video.closest("[hidden], [data-parked]");
/** A video with a decoded picture to show. */
const hasPicture = (video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0;

function activeVideos(root: HTMLElement | null): HTMLVideoElement[] {
  if (!root) return [];
  return [...root.querySelectorAll("video")].filter(v => !isParked(v));
}

function readVideoWait(root: HTMLElement | null): VideoWaitInfo {
  const waiting = activeVideos(root).find(v => v.hasAttribute("data-waiting"));
  if (!waiting) return { marked: false };
  const stage = waiting.dataset.waitStage === "rendering" ? "rendering" : "loading";
  return {
    marked: true,
    stage,
    progress: parseProgress(waiting.dataset.waitProgress),
    fraction: parseFraction(waiting.dataset.waitFraction),
  };
}

function sameWait(a: VideoWaitInfo, b: VideoWaitInfo): boolean {
  return a.marked === b.marked
    && a.stage === b.stage
    && a.progress?.done === b.progress?.done
    && a.progress?.total === b.progress?.total
    && a.fraction === b.fraction;
}

function hasDecodedVideo(root: HTMLElement | null): boolean {
  return activeVideos(root).some(hasPicture);
}

/** Captures a compact copy of the outgoing frame so cut switches don't snap to black. */
function captureFrame(video: HTMLVideoElement | undefined): HTMLCanvasElement | undefined {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return undefined;
  const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  try {
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
  } catch {
    return undefined;
  }
  return canvas;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function waitCopy(stage: WaitStage, progress?: WaitProgress): { label: string; meta?: string } {
  if (stage === "preparing") return { label: "Preparing this edit" };
  if (stage === "applying") return { label: "Adding new edits" };
  if (stage === "rendering") {
    if (progress && progress.total > 1) {
      const current = Math.min(progress.done + 1, progress.total);
      return { label: "Rendering", meta: `${current} of ${progress.total}` };
    }
    return { label: "Rendering" };
  }
  return { label: "Loading video" };
}

export interface MonitorLoadCardProps {
  label: string;
  meta?: string;
  /** Measured 0..1 render progress when available; omit for smooth indeterminate glide. */
  fraction?: number;
  /** True while lifting away on completion so the bar finishes cleanly to 100%. */
  complete?: boolean;
  /** Live-region announcement while active; omitted while fading out. */
  live?: boolean;
  /** Optional quiet hint beneath the card (e.g. Before comparison shortcut). */
  hint?: ReactNode;
}

/**
 * Single unified rendering/loading card shared across the monitor and Before clips:
 * one frosted surface, one label + live readout, and one smooth progress bar — no duplicate spinners.
 */
export function MonitorLoadCard({
  label,
  meta,
  fraction,
  complete = false,
  live = true,
  hint,
}: MonitorLoadCardProps) {
  const determinate = fraction !== undefined && fraction > 0;
  const percent = determinate
    ? (complete ? 100 : Math.min(100, Math.max(1, Math.round(fraction * 100))))
    : undefined;
  const readout = meta && percent !== undefined ? `${meta} · ${percent}%`
    : percent !== undefined ? `${percent}%`
    : meta;

  return (
    <div className="monitor-load-center">
      <div className="monitor-load-card" role={live ? "status" : undefined}>
        <div className="monitor-load-head">
          <span className="monitor-load-label">{label}</span>
          {readout && <span className="monitor-load-meta">{readout}</span>}
        </div>
        <div
          className="monitor-load-progress"
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span
            className={
              complete ? "monitor-load-fill is-complete"
              : determinate ? "monitor-load-fill"
              : "monitor-load-fill is-indeterminate"
            }
            style={complete ? { width: "100%" } : determinate ? { width: `${Math.max(4, percent!)}%` } : undefined}
          />
        </div>
      </div>
      {hint && <div className="monitor-load-hint">{hint}</div>}
    </div>
  );
}

interface MonitorLoadOverlayProps {
  monitor: RefObject<HTMLDivElement | null>;
  pictureWaiting: boolean;
  openingJoin: boolean;
  /** True while pausing to add new edits to the timeline is rendering the updated frame. */
  applyingEdits?: boolean;
  disabled?: boolean;
  transitionKey?: string;
  resolveLeadIn: () => LeadInFrames;
  canWatchBefore?: boolean;
}

/**
 * Unified monitor loading presentation for slow cut switches, cold playback renders, and pause-to-apply catch-ups:
 * - 0–180ms: stays invisible on instant switches; briefly holds the outgoing frame during `openingJoin` so cuts don't flash black.
 * - > 180ms: shows a dimmed lead-in still and one centered frosted progress card (`Rendering`, `Adding new edits`, `Preparing this edit`)
 *   driven by real render progress (smoothly indeterminate until encoder progress ticks arrive).
 * - > 2.5s on After of a review cut: adds a quiet hint that `\` switches to Before while After renders.
 * - On ready: glides the bar to 100% and lifts cleanly over 280ms directly into playback (instant with reduced motion).
 */
export function MonitorLoadOverlay({
  monitor,
  pictureWaiting,
  openingJoin,
  applyingEdits = false,
  disabled = false,
  transitionKey,
  resolveLeadIn,
  canWatchBefore = false,
}: MonitorLoadOverlayProps) {
  const [openingReady, setOpeningReady] = useState(false);
  const [videoWait, setVideoWait] = useState<VideoWaitInfo>({ marked: false });
  const [hintReady, setHintReady] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [leadIn, setLeadIn] = useState<LeadInFrames>();
  const [loaded, setLoaded] = useState<string>();
  const [decodedSharp, setDecodedSharp] = useState<string>();
  const [heldVersion, setHeldVersion] = useState(0);

  const wasActive = useRef(false);
  const waitStartedAt = useRef<number | undefined>(undefined);
  const peakFraction = useRef<number | undefined>(undefined);
  const peakKey = useRef<string | undefined>(transitionKey);
  const heldCanvas = useRef<HTMLCanvasElement | undefined>(undefined);
  const lastDecodedVideo = useRef<HTMLVideoElement | undefined>(undefined);
  const heldHost = useRef<HTMLDivElement>(null);
  const lastSnapshot = useRef<DisplaySnapshot>({ stage: "loading", showHint: false });
  const resolveLeadInRef = useRef(resolveLeadIn);
  resolveLeadInRef.current = resolveLeadIn;

  // Record when a wait episode begins so heavy CPU stalls still hit exact grace / hint thresholds.
  if (disabled) {
    waitStartedAt.current = undefined;
  } else if (openingJoin) {
    waitStartedAt.current ??= Date.now();
  } else if (pictureWaiting) {
    waitStartedAt.current ??= Date.now() - MONITOR_LOAD_GRACE_MS;
  }

  // Observe wait attributes on active monitor videos, and capture outgoing frames so switches don't snap to black.
  useEffect(() => {
    const root = monitor.current;
    if (!root) return;
    const syncWait = () => {
      const next = readVideoWait(root);
      setVideoWait(prev => sameWait(prev, next) ? prev : next);
    };
    const onDecoded = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLVideoElement) || isParked(target)) return;
      if (hasPicture(target)) lastDecodedVideo.current = target;
      if (event.type === "playing") heldCanvas.current = undefined;
    };
    const onCapture = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLVideoElement) || isParked(target)) return;
      const frame = captureFrame(target);
      if (frame) {
        lastDecodedVideo.current = target;
        heldCanvas.current = frame;
        setHeldVersion(n => n + 1);
      }
    };
    syncWait();
    const observer = new MutationObserver(syncWait);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["hidden", "data-parked", "data-waiting", "data-wait-stage", "data-wait-progress", "data-wait-fraction"],
    });
    const decodedEvents = ["loadeddata", "canplay", "playing", "seeked"];
    const captureEvents = ["pause", "seeking", "waiting"];
    for (const name of decodedEvents) root.addEventListener(name, onDecoded, true);
    for (const name of captureEvents) root.addEventListener(name, onCapture, true);
    return () => {
      observer.disconnect();
      for (const name of decodedEvents) root.removeEventListener(name, onDecoded, true);
      for (const name of captureEvents) root.removeEventListener(name, onCapture, true);
    };
  }, [monitor]);

  // Capture a visible (or recently active) decoded video when stepping to a new cut/selection while paused.
  useLayoutEffect(() => {
    const root = monitor.current;
    if (!root) return;
    const video = activeVideos(root).findLast(hasPicture) ?? lastDecodedVideo.current;
    const frame = captureFrame(video);
    if (frame) {
      heldCanvas.current = frame;
      setHeldVersion(n => n + 1);
    }
  }, [monitor, transitionKey]);

  // Apply the same 180ms grace period to `openingJoin` (`pictureWaiting` already waited 180ms).
  useEffect(() => {
    if (disabled || !openingJoin) {
      setOpeningReady(false);
      return;
    }
    const timer = window.setTimeout(() => setOpeningReady(true), MONITOR_LOAD_GRACE_MS);
    return () => clearTimeout(timer);
  }, [disabled, openingJoin]);

  // Read DOM wait attributes synchronously during handoff so `openingJoin -> CutStream[data-waiting]` never flickers.
  const domWait = !disabled && (wasActive.current || openingJoin || pictureWaiting) ? readVideoWait(monitor.current) : undefined;
  const effectiveVideoWait = domWait?.marked ? domWait : videoWait;

  // Keep an already-active wait episode bridged across the handoff from `openingJoin` to `CutStream[data-waiting]`.
  const active = !disabled && (pictureWaiting || (openingJoin && openingReady) || (wasActive.current && effectiveVideoWait.marked));

  // Manage completion lift (280ms) and reset monotonic progress between separate waits.
  useLayoutEffect(() => {
    const root = monitor.current;
    const latestDomWait = root ? readVideoWait(root) : { marked: false };
    setVideoWait(prev => sameWait(prev, latestDomWait) ? prev : latestDomWait);
    const prev = wasActive.current;
    const stillActive = !disabled && (pictureWaiting || (openingJoin && openingReady) || (prev && latestDomWait.marked));
    wasActive.current = stillActive;
    if (stillActive) {
      setLeaving(false);
      if (!prev) {
        setHintReady(false);
        peakFraction.current = undefined;
      }
      return;
    }
    if (!openingJoin) waitStartedAt.current = undefined;
    peakFraction.current = undefined;
    if (prev && !disabled && !prefersReducedMotion()) {
      setLeaving(true);
    } else if (disabled || prefersReducedMotion() || prev) {
      setLeaving(false);
      setHintReady(false);
    }
  }, [active, disabled, monitor, openingJoin, openingReady, pictureWaiting]);

  useEffect(() => {
    if (!active) return;
    const elapsed = Math.max(0, Date.now() - (waitStartedAt.current ?? Date.now() - MONITOR_LOAD_GRACE_MS));
    const toHint = Math.max(0, MONITOR_LOAD_HINT_MS - elapsed);
    if (toHint === 0) setHintReady(true);
    const hintTimer = toHint > 0 ? window.setTimeout(() => setHintReady(true), toHint) : undefined;
    return () => { clearTimeout(hintTimer); };
  }, [active]);

  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => {
      setLeaving(false);
      setHintReady(false);
    }, MONITOR_LOAD_LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  // Resolve and load the target moment's lead-in still (`scrubFrameUrl` fast, upgrading to `cutFrameUrl` sharp).
  const needsLeadIn = !disabled && (active || openingJoin);
  useEffect(() => {
    if (needsLeadIn) setLeadIn(resolveLeadInRef.current());
    else if (!leaving) {
      setLeadIn(undefined);
      setLoaded(undefined);
    }
  }, [needsLeadIn, leaving, transitionKey]);

  const sharp = useCutFrame(leadIn?.sharp);
  useEffect(() => {
    if (!sharp) return;
    const img = new Image();
    img.onload = () => setDecodedSharp(sharp);
    img.src = sharp;
    return () => { img.onload = null; };
  }, [sharp]);
  const stillUrl = sharp && sharp === decodedSharp ? sharp : leadIn?.fast;
  const stillLoaded = !!stillUrl && (stillUrl === loaded || stillUrl === decodedSharp);

  const chromeVisible = active || leaving;
  // The outgoing frame holds until the lead-in still is on screen. A still that loads within the first 180ms isn't
  // shown yet, so letting go of the frame then would leave the monitor black until it is.
  const showHeld = !disabled && (openingJoin || active || leaving) && !(chromeVisible && stillLoaded) && !!heldCanvas.current
    && !hasDecodedVideo(monitor.current);

  useLayoutEffect(() => {
    const host = heldHost.current;
    const canvas = heldCanvas.current;
    if (!host || !canvas || !showHeld) return;
    host.replaceChildren(canvas);
    return () => { canvas.remove(); };
  }, [showHeld, heldVersion]);

  if (peakKey.current !== transitionKey) {
    peakKey.current = transitionKey;
    peakFraction.current = undefined;
  }

  const liveStage: WaitStage = openingJoin ? "preparing" : applyingEdits ? "applying" : effectiveVideoWait.stage ?? "loading";
  const canHaveProgress = liveStage === "rendering" || liveStage === "applying";
  const liveProgress = canHaveProgress ? effectiveVideoWait.progress : undefined;
  const rawFraction = canHaveProgress
    ? (effectiveVideoWait.fraction
      ?? (liveProgress && liveProgress.total > 1 && liveProgress.done > 0 ? liveProgress.done / liveProgress.total : undefined))
    : undefined;
  if (active && rawFraction !== undefined) {
    peakFraction.current = Math.max(peakFraction.current ?? 0, rawFraction);
  }
  const liveFraction = active ? peakFraction.current : undefined;
  const liveShowHint = hintReady && canWatchBefore;

  if (active) {
    lastSnapshot.current = { stage: liveStage, progress: liveProgress, fraction: liveFraction, showHint: liveShowHint };
  }

  // Only show during active wait (>= 180ms), smooth 280ms completion lift, or brief outgoing-frame hold during `openingJoin` (< 180ms).
  if (!active && !leaving && !showHeld) return null;

  const display = active
    ? { stage: liveStage, progress: liveProgress, fraction: liveFraction, showHint: liveShowHint }
    : lastSnapshot.current;
  const { label, meta } = waitCopy(display.stage, display.progress);

  return (
    <div
      className="monitor-load"
      data-active={active || undefined}
      data-leaving={leaving || undefined}
      data-stage={chromeVisible ? display.stage : undefined}
      aria-hidden={!active || undefined}
    >
      {showHeld && <div ref={heldHost} className="monitor-load-held" data-dimmed={chromeVisible || undefined} aria-hidden="true" />}
      {chromeVisible && stillUrl && (
        <img
          src={stillUrl}
          alt=""
          draggable={false}
          className="monitor-load-still"
          data-loaded={stillLoaded || undefined}
          onLoad={() => setLoaded(stillUrl)}
          onError={() => setLoaded(undefined)}
          aria-hidden="true"
        />
      )}
      {chromeVisible && <div className="monitor-load-scrim" aria-hidden="true" />}
      {chromeVisible && (
        <MonitorLoadCard
          label={label}
          meta={meta}
          fraction={display.fraction}
          complete={leaving}
          live={active}
          hint={display.showHint ? <><span className="whitespace-nowrap">Press <kbd>{COMPARE_KEY}</kbd></span> to watch Before while After renders</> : undefined}
        />
      )}
    </div>
  );
}
