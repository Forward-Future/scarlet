import { useCutFrame } from "../review/previewFrame";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { usePictureWait } from "./usePictureWait";
import { activeVideos, useMonitorPicture, useOpeningStill, type OpeningStill } from "./useMonitorPicture";
import { shortKeyLabel, useShortcutsStore } from "../../stores/shortcuts";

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
  openingJoin: boolean;
  /** True while pausing to add new edits to the timeline is rendering the updated frame. */
  applyingEdits?: boolean;
  disabled?: boolean;
  transitionKey?: string;
  initialPicture?: HTMLCanvasElement | string;
  openingDraft?: boolean;
  audioOnly?: boolean;
  resolveLeadIn: () => LeadInFrames;
  canWatchBefore?: boolean;
}

/**
 * Unified monitor loading presentation for slow cut switches, cold playback renders, and pause-to-apply catch-ups:
 * - 0–180ms: keeps the last picture in view without flashing the loading card.
 * - > 180ms: shows a dimmed lead-in still and one centered frosted progress card (`Rendering`, `Adding new edits`, `Preparing this edit`)
 *   driven by real render progress (smoothly indeterminate until encoder progress ticks arrive).
 * - > 2.5s on After of a review cut: adds a quiet hint that `\` switches to Before while After renders.
 * - On ready: glides the bar to 100% and lifts cleanly over 280ms directly into playback (instant with reduced motion).
 */
export function MonitorLoadOverlay(props: MonitorLoadOverlayProps) {
  const { monitor, openingJoin, openingDraft, disabled, audioOnly, initialPicture, resolveLeadIn } = props;
  // Keep the last good picture across selections, but let each edit own its
  // wait timer, progress and fade. A slow edit mustn't cover a ready one.
  const picture = useMonitorPicture(monitor, !!(openingJoin || openingDraft), !!(disabled || audioOnly), initialPicture);
  const opening = useOpeningStill(monitor, !!(disabled || audioOnly), initialPicture, () => resolveLeadIn().sharp);
  return <MonitorWait key={props.transitionKey} {...props} picture={picture ?? opening?.image} opening={opening} />;
}

function MonitorWait({
  monitor,
  openingJoin,
  applyingEdits = false,
  disabled = false,
  picture,
  opening,
  resolveLeadIn,
  canWatchBefore = false,
}: MonitorLoadOverlayProps & { picture: ReturnType<typeof useMonitorPicture>; opening?: OpeningStill }) {
  const pictureWaiting = usePictureWait(monitor);
  const [openingReady, setOpeningReady] = useState(false);
  const [videoWait, setVideoWait] = useState<VideoWaitInfo>({ marked: false });
  const [hintReady, setHintReady] = useState(false);
  // The key the editor chose for Before/After. With none, there is no key to suggest.
  const compareKey = shortKeyLabel(useShortcutsStore(s => s.bindings.compare));
  const [leaving, setLeaving] = useState(false);
  const [leadIn, setLeadIn] = useState<LeadInFrames>();
  const [loaded, setLoaded] = useState<string>();
  const [decodedSharp, setDecodedSharp] = useState<string>();

  const wasActive = useRef(false);
  const waitStartedAt = useRef<number | undefined>(undefined);
  const peakFraction = useRef<number | undefined>(undefined);
  const heldHost = useRef<HTMLDivElement>(null);
  const openingLeadIn = useRef<OpeningStill>(undefined);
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

  // Observe wait attributes on active monitor videos.
  useEffect(() => {
    const root = monitor.current;
    if (!root) return;
    const syncWait = () => {
      const next = readVideoWait(root);
      setVideoWait(prev => sameWait(prev, next) ? prev : next);
    };
    syncWait();
    const observer = new MutationObserver(syncWait);
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["hidden", "data-parked", "data-waiting", "data-wait-stage", "data-wait-progress", "data-wait-fraction"],
    });
    return () => observer.disconnect();
  }, [monitor]);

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
      openingLeadIn.current = undefined;
      setLeadIn(undefined);
      setLoaded(undefined);
    }
  }, [needsLeadIn, leaving]);

  // The opening still is already this wait's sharp one. Use it through the lift instead of stepping down to the fast
  // still and asking for the same frame again.
  if (opening && opening.src === leadIn?.sharp) openingLeadIn.current = opening;
  const held = openingLeadIn.current?.src === leadIn?.sharp ? openingLeadIn.current?.url : undefined;
  const fetched = useCutFrame(held ? undefined : leadIn?.sharp);
  const sharp = held ?? fetched;
  useEffect(() => {
    if (!sharp) return;
    const img = new Image();
    img.onload = () => setDecodedSharp(sharp);
    img.src = sharp;
    return () => { img.onload = null; };
  }, [sharp]);
  const stillUrl = sharp && (sharp === held || sharp === decodedSharp) ? sharp : leadIn?.fast;
  const stillLoaded = !!stillUrl && (stillUrl === loaded || stillUrl === decodedSharp || stillUrl === held);

  const chromeVisible = active || leaving;
  // The outgoing frame holds until the lead-in still is on screen. A still that loads within the first 180ms isn't
  // shown yet, so letting go of the frame then would leave the monitor black until it is.
  const showHeld = !!picture && !(chromeVisible && stillLoaded);
  useLayoutEffect(() => {
    const host = heldHost.current;
    if (!host || !picture || !showHeld) return;
    if (typeof picture === "string") {
      // On the first paint WebKit can show the column one frame before its scrolling layer.
      // Put the same library picture directly behind it, in the monitor's exact position.
      const column = host.closest<HTMLElement>(".simple-stage");
      const image = host.querySelector("img");
      if (!column || !image) return;
      const box = host.getBoundingClientRect();
      const parent = column.getBoundingClientRect();
      const scale = image.naturalWidth && image.naturalHeight ? Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight) : 0;
      const width = image.naturalWidth * scale || box.width;
      const height = image.naturalHeight * scale || box.height;
      const x = box.left - parent.left + (box.width - width) / 2;
      const y = box.top - parent.top + (box.height - height) / 2;
      column.style.setProperty("--opening-poster", `url(${JSON.stringify(picture)}) ${x}px ${y}px / ${width}px ${height}px no-repeat`);
      return () => { column.style.removeProperty("--opening-poster"); };
    }
    host.replaceChildren(picture);
    return () => { picture.remove(); };
  }, [showHeld, picture]);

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

  // A held picture can be visible before there is anything to announce.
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
      {showHeld && <div ref={heldHost} className="monitor-load-held" data-dimmed={chromeVisible || undefined} aria-hidden="true">
        {typeof picture === "string" && <img src={picture} alt="" draggable={false} />}
      </div>}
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
          hint={display.showHint && compareKey ? <><span className="whitespace-nowrap">Press <kbd>{compareKey}</kbd></span> to watch Before while After renders</> : undefined}
        />
      )}
    </div>
  );
}
