import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { usePopupState } from "../../lib/pageVisibility";
import { createPortal } from "react-dom";
import type { TimeRange } from "@scarlet/timeline";
import { clock, lengthLabel, playbackClock } from "../../lib/format";
import { formatDisplayRange, formatDisplayTime, type TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { appLog } from "../../lib/appLog";
import { matchesClearRangeKey } from "../../lib/hotkeys";
import type { ScrubRelease } from "../../lib/player";
import { DimMs, Icon } from "../ui/primitives";
import { QueuedImg } from "./QueuedImg";
import { edgeNudgeFrames, modifierLabel, useShortcutsStore } from "../../stores/shortcuts";
import { useUiStore, type MarkedRange } from "../../stores/ui";
import { useRangePicker } from "../../stores/rangePicker";

/** How near, in pixels, a dragged end comes to the edge of a cut or an edit before it lands on it. */
const RANGE_SNAP_PX = 7;
/** A press on the ruler that moves less than this is a press, not a range: it moves the playhead as it always did. */
const PRESS_SLOP_PX = 3;
/** A handle held still this long opens the close-up. */
export const HOLD_MS = 350;
const HOLD_SLOP_PX = 4;
/** In the close-up the end moves one frame for this many pixels the pointer moves, whatever the timeline's zoom. */
export const LOUPE_PX_PER_FRAME = 10;
/** A drag that stops this still, for HOLD_MS, goes into the close-up where it is. */
const STILL_SLOP_PX = 2;
/** In the close-up, a hand that shifts less than this before letting go of a held press hasn't moved. */
const PRECISE_SLOP_PX = 2;
/** The close-up's strip: one picture a frame, about this many in view, the plainest this wide (workspace.css --loupe-picture). */
export const LOUPE_PICTURES = 7;
const LOUPE_PICTURE_PX = 88;
/** Cap the centre magnified picture's height so vertical/portrait videos don't swallow the player. */
const MAX_LOUPE_HEIGHT_PX = 160;
/** How much wider than the plainest picture each one is, by its distance from the held frame: the held one biggest, its neighbours stepping down. */
const LOUPE_SCALES = [2.4, 1.45, 1.15, 1];
/** Compact strip used for cut/edit edge dragging so the close-up stays small and unobstructive. */
const COMPACT_LOUPE_PICTURES = 5;
const COMPACT_LOUPE_PICTURE_PX = 54;
const MAX_COMPACT_LOUPE_HEIGHT_PX = 76;
const COMPACT_LOUPE_SCALES = [1.85, 1.28, 1];
const COMPACT_LOUPE_UNITS = 1 + 1.28 + 1.85 + 1.28 + 1;
const COMPACT_LOUPE_MIN_WIDTH = 260;

const loupePictureBase = (pictureAspect: number, containerWidth?: number, compact = false) => {
  if (compact) {
    const fitWidth = containerWidth && containerWidth > 0 ? Math.max(32, (containerWidth - 14) / COMPACT_LOUPE_UNITS) : COMPACT_LOUPE_PICTURE_PX;
    const fitAspect = MAX_COMPACT_LOUPE_HEIGHT_PX * pictureAspect / COMPACT_LOUPE_SCALES[0]!;
    return Math.min(COMPACT_LOUPE_PICTURE_PX, fitWidth, fitAspect);
  }
  const fitWidth = containerWidth && containerWidth > 0 ? Math.max(48, (containerWidth - 18) / 8) : LOUPE_PICTURE_PX;
  const fitAspect = MAX_LOUPE_HEIGHT_PX * pictureAspect / LOUPE_SCALES[0]!;
  return Math.min(LOUPE_PICTURE_PX, fitWidth, fitAspect);
};
const loupeWidth = (distance: number, base = LOUPE_PICTURE_PX, scales: readonly number[] = LOUPE_SCALES) =>
  base * (scales[Math.min(scales.length - 1, Math.abs(distance))] ?? 1);

/** Inner width of the compact close-up strip, used to size an embedded waveform cleanly to the frame strip. */
export function compactLoupeStripWidth(pictureAspect: number, containerWidth?: number) {
  const base = loupePictureBase(pictureAspect, containerWidth, true);
  const outer = Math.max(COMPACT_LOUPE_MIN_WIDTH, base * COMPACT_LOUPE_UNITS + 14);
  const clamped = containerWidth && containerWidth > 0 ? Math.min(containerWidth, outer) : outer;
  return Math.max(160, clamped - 14);
}
/** Pictures drawn past each side of the strip, so a step slides the next one in instead of popping it. */
const LOUPE_SPARE = 2;
/** The strip's pictures come in sheets of this many frames in a row, one request a sheet. */
const LOUPE_SHEET = 20;

const toFrame = (time: number, fps: number) => Math.round(time * fps) / fps;
const clampTime = (time: number, start: number, end: number) => Math.max(start, Math.min(end, time));

/** The number of the last frame that starts before `end`. */
export const lastFrameBefore = (end: number, fps: number) => Math.max(0, Math.ceil(end * fps - 1e-6) - 1);

/** The edge within `reach` seconds of `time` that is nearest to it, if there is one. */
export function snapTime(time: number, edges: readonly number[], reach: number) {
  let nearest: number | undefined, distance = reach;
  for (const edge of edges) {
    const delta = Math.abs(edge - time);
    if (delta <= distance) { nearest = edge; distance = delta; }
  }
  return nearest;
}

/** Where a range's end can land: both ends of the open edit's passage and of footage other cuts took out, and each marked edit. */
export function rangeEdges(band: TimeRange | undefined, gaps: readonly TimeRange[] | undefined, marks: readonly { time: number }[] | undefined) {
  const edges = new Set<number>();
  if (band) { edges.add(band.start); edges.add(band.end); }
  for (const gap of gaps ?? []) { edges.add(gap.start); edges.add(gap.end); }
  for (const mark of marks ?? []) edges.add(mark.time);
  return [...edges].sort((a, b) => a - b);
}

/** The two ends in order, at least one frame apart and inside the video. */
export function orderedRange(a: number, b: number, start: number, end: number, fps: number): TimeRange {
  const low = Math.max(start, Math.min(a, b)), high = Math.min(end, Math.max(a, b));
  if (high - low >= 1 / fps) return { start: low, end: high };
  const from = Math.max(start, Math.min(low, end - 1 / fps));
  return { start: from, end: Math.min(end, from + 1 / fps) };
}

interface Gesture {
  id: number;
  /** The end that stays where it is. */
  anchor: number;
  /** Which handle is held, or none for a range drawn on the ruler. */
  edge?: "start" | "end";
  from: number; span: number; left: number; width: number;
  x0: number; x: number;
  moved: boolean;
  /** Where the pointer last stood still, and the timer that opens the close-up once it has stood there long enough. */
  stillX: number;
  still?: number;
  /** Where the moving end is now. */
  at?: number;
  /** The range as last drawn. */
  last?: TimeRange;
  hold?: number;
  /** The close-up: the time and pointer position it opened at, where on the timeline it stands, and whether the end has moved in it since. */
  precise?: { time: number; x: number; at: number; moved?: boolean };
  paint?: number;
  /** It let go having marked a range, not pressed a point. */
  marked?: boolean;
  stop(): void;
}

interface RangeSelect {
  slider: RefObject<HTMLDivElement | null>;
  /** The scrubber's own drag, which the zoom and the markers read to know a pointer is held. */
  drag: RefObject<object | null>;
  from: number; span: number;
  start: number; end: number;
  fps: number;
  edges: readonly number[];
  /** A picture of the video at a time, for the close-up's strip of frames. */
  frameAt?(time: number, exact?: boolean): string | undefined;
  /** One picture of each of these frames in a row, at `fps`: the close-up loads its strip a sheet at a time with it. */
  sheet?: LoupeSheet;
  pictureAspect?: number;
  containerWidth?: number;
  range?: MarkedRange;
  /** `byKey` when a focused handle's ← or → moved it: the handle keeps the keys for the next step. */
  onRange(range: MarkedRange | undefined, byKey?: boolean): void;
  onSeek(time: number): void;
  onScrubStart?(gesture: AbortSignal): ((release?: ScrubRelease) => void) | undefined;
  /** A press on the ruler that never became a range. It moves the playhead and keeps the range there was. */
  onPress(time: number): void;
  /** A modified press adds the time to the message being written. */
  onAddTime?(time: number): void;
  beforeGesture(): void;
  displayClock?: TimelineDisplayClock;
}

/** A run of the video's frames in one picture, at `fps`: the close-up loads its strip a sheet at a time. */
export interface LoupeSheet { fps: number; url(frames: number[]): string }

/** A frame from the cached filmstrip, or its exact still if the sheet is unavailable. */
export function LoupePicture({ frame, last, fps, frameAt, sheet, foreground }: {
  frame: number; last: number; fps: number; frameAt?: RangeSelect["frameAt"]; sheet?: LoupeSheet; foreground?: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  if (sheet?.fps === fps) {
    const first = Math.floor(frame / LOUPE_SHEET) * LOUPE_SHEET;
    const count = Math.min(LOUPE_SHEET, last - first + 1);
    const src = sheet.url(Array.from({ length: count }, (_, i) => first + i));
    if (failed !== src) return <img src={src} alt="" draggable={false} decoding="async" onError={() => setFailed(src)}
      style={{ width: `${count * 100}%`, left: `${(first - frame) * 100}%` }} />;
  }
  const src = frameAt?.(frame / fps, true);
  if (!src) return null;
  if (foreground) return <img src={src} alt="" draggable={false} decoding="async" />;
  return <QueuedImg src={src} alt="" draggable={false} decoding="async" />;
}

/**
 * A stretch of the timeline the editor marks for the message they're writing. A drag along the ruler draws it and the
 * video follows the end that moves. Each end has a handle the height of the timeline: dragged, it lands on the edge of a
 * cut or an edit it comes near; held still, it opens a close-up where the end moves a frame at a time. A press held
 * still on the ruler opens the same close-up, to draw a range by frames from there, and so does a drag that stops and
 * holds still: the end it was moving carries on by frames. A click on the ruler moves the playhead and keeps the range.
 */
export function useRangeSelect({ slider, drag, from, span, start, end, fps, edges, frameAt, sheet, pictureAspect = 16 / 9, containerWidth, range, onRange, onSeek, onScrubStart, onPress, onAddTime, beforeGesture, displayClock }: RangeSelect) {
  const [live, setLive] = useState<{ range: TimeRange; moving: "start" | "end"; at: number; snapped: boolean; precise?: number }>();
  const [menu, setMenu] = usePopupState<{ x: number; y: number } | undefined>(undefined);
  const gesture = useRef<Gesture>(undefined);
  const now = useRef({ edges, fps, start, end, onRange, onSeek, onPress, onAddTime });
  useLayoutEffect(() => { now.current = { edges, fps, start, end, onRange, onSeek, onPress, onAddTime }; });
  useEffect(() => () => gesture.current?.stop(), []);
  useEffect(() => { if (!range || live) setMenu(undefined); }, [range, live]);

  const place = (g: Gesture) => {
    if (g.paint !== undefined) cancelAnimationFrame(g.paint);
    g.paint = undefined;
    // A frame asked for before the pointer let go draws nothing after it.
    if (gesture.current !== g) return;
    const { edges, fps, start, end, onSeek } = now.current;
    const perPixel = g.width > 0 ? g.span / g.width : 0;
    let time: number, snapped = false;
    if (g.precise) {
      time = toFrame(g.precise.time + (g.x - g.precise.x) / LOUPE_PX_PER_FRAME / fps, fps);
      // The close-up never pulls: a frame beside a cut has to be reachable. It only says when the end is on one.
      snapped = snapTime(time, edges, .5 / fps) !== undefined;
    } else {
      time = g.from + (g.x - g.left) * perPixel;
      const edge = snapTime(time, edges.filter(t => t !== g.anchor), RANGE_SNAP_PX * perPixel);
      snapped = edge !== undefined;
      time = edge ?? toFrame(time, fps);
    }
    time = clampTime(time, start, end);
    g.at = time;
    const next = g.last = orderedRange(g.anchor, time, start, end, fps);
    setLive({ range: next, moving: time >= g.anchor ? "end" : "start", at: time, snapped, precise: g.precise?.at });
    onSeek(time);
  };

  const begin = (e: PointerEvent<HTMLElement>, action: "start" | "end" | "addTime" | "seek" | "pick") => {
    const edge = action === "start" || action === "end" ? action : undefined;
    const el = slider.current;
    if (!el || drag.current || gesture.current || e.button !== 0 || !e.isPrimary || !(span > 0)) return false;
    const rect = el.getBoundingClientRect();
    beforeGesture();
    const lifetime = new AbortController();
    const finish = onScrubStart?.(lifetime.signal);
    const perPixel = rect.width > 0 ? span / rect.width : 0;
    const pressed = from + (e.clientX - rect.left) * perPixel;
    const anchor = edge && range ? (edge === "start" ? range.end : range.start)
      : snapTime(pressed, edges, RANGE_SNAP_PX * perPixel) ?? toFrame(clampTime(pressed, start, end), fps);
    const id = e.pointerId;
    const g: Gesture = { id, anchor, edge, from, span, left: rect.left, width: rect.width, x0: e.clientX, x: e.clientX, moved: false, stillX: e.clientX, stop: () => {} };
    // A drag that stops and holds still goes into the close-up at the end it was moving, without letting go.
    const holdStill = () => {
      clearTimeout(g.still);
      g.stillX = g.x;
      g.still = window.setTimeout(() => {
        if (gesture.current !== g || g.precise || g.at === undefined) return;
        g.precise = { time: g.at, x: g.x, at: (g.at - g.from) / g.span * 100 };
        place(g);
      }, HOLD_MS);
    };
    const move = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== id) return;
      g.x = event.clientX;
      if (!g.precise && Math.abs(g.x - g.x0) > (edge ? HOLD_SLOP_PX : PRESS_SLOP_PX)) {
        g.moved = true;
        clearTimeout(g.hold);
      }
      if (g.moved && !g.precise && Math.abs(g.x - g.stillX) > STILL_SLOP_PX) holdStill();
      if (g.precise && Math.abs(g.x - g.precise.x) > PRECISE_SLOP_PX) g.precise.moved = true;
      if (g.moved || g.precise) g.paint ??= requestAnimationFrame(() => place(g));
    };
    const up = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== id) return;
      const cancelled = event.type === "pointercancel";
      if (!cancelled) g.x = event.clientX;
      // A press held on the ruler and let go without moving draws nothing: the close-up opened, and nothing was chosen.
      const drawn = !cancelled && (g.moved || (!!g.precise && (!!edge || !!g.precise.moved)));
      if (drawn) place(g);
      g.marked = drawn;
      g.stop();
      setLive(undefined);
      if (drawn && g.last) {
        // Once, as it is let go: the moves on the way are the seeks the player logs.
        appLog("timeline", "range-set", { start: g.last.start, end: g.last.end, via: edge ? "handle" : "drag" });
        const fromComposer = action === "pick" || (edge && range?.fromComposer);
        now.current.onRange(fromComposer ? { ...g.last, fromComposer: true } : g.last);
        if (action === "pick") useRangePicker.getState().cancel();
      } else if (!cancelled && !edge && action !== "pick") {
        const at = clampTime(pressed, now.current.start, now.current.end);
        if (action === "addTime" && now.current.onAddTime) now.current.onAddTime(toFrame(at, now.current.fps)); else now.current.onPress(at);
      }
    };
    // The release can be lost with the window (⌘Tab, a system dialog in the middle of a drag). The drag ends there, as
    // a cancelled one does, so the next click anywhere doesn't land a stale stretch.
    const lost = () => {
      g.stop();
      setLive(undefined);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      g.marked = true;
      lost();
      if (action === "pick") useRangePicker.getState().cancel();
    };
    // If the box changes context during a drag, its release no longer belongs to the new message.
    const unsubscribe = action === "pick" ? useRangePicker.subscribe(s => { if (!s.active) lost(); }) : undefined;
    g.stop = () => {
      if (gesture.current !== g) return;
      gesture.current = undefined;
      unsubscribe?.();
      el.removeAttribute("data-escape-owner");
      clearTimeout(g.hold);
      clearTimeout(g.still);
      if (g.paint !== undefined) cancelAnimationFrame(g.paint);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", lost);
      if (drag.current === held) drag.current = null;
      lifetime.abort();
      finish?.({ marked: action === "pick" || !!g.marked });
    };
    // The scrubber's own drag slot says a pointer is held, so the zoom waits and the markers don't light.
    const held = { id: -1, start: from, span, x: e.clientX, lifetime, finish: undefined };
    drag.current = held;
    gesture.current = g;
    // Claim Esc for the whole gesture so earlier range/card capture listeners don't act before `key` runs.
    el.setAttribute("data-escape-owner", "");
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", lost);
    // Held still, the press opens the close-up: on a handle at that end, on the ruler at the frame pressed.
    g.hold = window.setTimeout(() => {
      if (gesture.current !== g || g.moved) return;
      const time = edge && range ? (edge === "start" ? range.start : range.end) : anchor;
      g.precise = { time, x: g.x, at: (time - g.from) / g.span * 100 };
      place(g);
    }, HOLD_MS);
    return true;
  };

  const shown = live?.range ?? range;
  const lit = useUiStore(s => s.aimLit);
  const nudgeEdge = useShortcutsStore(s => s.bindings.nudgeEdge);
  const nudge = (edge: "start" | "end", e: KeyboardEvent<HTMLButtonElement>) => {
    if (!range) return;
    const frames = edgeNudgeFrames(e, nudgeEdge);
    if (!frames && matchesClearRangeKey(e)) {
      e.preventDefault(); e.stopPropagation();
      appLog("timeline", "range-cleared", { via: "key", key: "alt+x" });
      onRange(undefined);
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey &&
        (e.key === "Escape" || (!e.shiftKey && (e.key === "Delete" || e.key === "Backspace")))) {
      e.preventDefault();
      e.stopPropagation();
      appLog("timeline", "range-cleared", { via: "key", key: e.key });
      onRange(undefined);
      return;
    }
    if (!frames) return;
    e.preventDefault();
    e.stopPropagation();
    const step = frames / fps;
    // Snapped to a frame first, then kept inside the video: the frame nearest a length between frames lies past its end.
    const moved = clampTime(toFrame((edge === "start" ? range.start : range.end) + step, fps), start, end);
    const next = edge === "start" ? { start: Math.min(moved, range.end - 1 / fps), end: range.end } : { start: range.start, end: Math.max(moved, range.start + 1 / fps) };
    onRange(range.fromComposer ? { ...next, fromComposer: true } : next, true);
    onSeek(edge === "start" ? next.start : next.end);
  };
  const onContextMenu = (e: MouseEvent<HTMLElement>) => {
    if (!range || live) return;
    const target = e.target instanceof Element ? e.target : null;
    let onTarget = !!target?.closest(".timeline-range-pill, .timeline-range-handle, .timeline-range-zone");
    if (!onTarget) {
      const rect = slider.current?.getBoundingClientRect();
      if (rect && rect.width > 0 && span > 0) {
        const perPixel = span / rect.width;
        const time = from + (e.clientX - rect.left) * perPixel;
        const slack = RANGE_SNAP_PX * perPixel;
        onTarget = time >= range.start - slack && time <= range.end + slack;
      }
    }
    if (!onTarget) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY });
  };

  const percent = (t: number) => span ? (t - from) / span * 100 : 0;
  let layer: ReactNode = null;
  if (shown && shown.end > from && shown.start < from + span) {
    const left = Math.max(0, percent(shown.start)), right = Math.min(100, percent(shown.end));
    const handle = (edge: "start" | "end") => {
      const time = edge === "start" ? shown.start : shown.end;
      if (time < from || time > from + span) return null;
      const held = live?.moving === edge;
      return <button key={edge} type="button" className={`timeline-range-handle is-${edge}${held ? " is-held" : ""}${held && live.snapped ? " is-snapped" : ""}`}
        style={{ left: `${percent(time)}%` }}
        aria-label={`${edge === "start" ? "Start" : "End"} of the marked range, ${formatDisplayTime(time, displayClock)}`}
        title={`Drag to adjust · hold for frame steps · ← → one frame · ${modifierLabel(nudgeEdge)} + ← → ten frames · Esc to clear`}
        onPointerDown={e => { if (begin(e, edge)) { e.stopPropagation(); e.currentTarget.focus({ preventScroll: true }); } }}
        data-range-handle="" onKeyDown={e => nudge(edge, e)} />;
    };
    // The close-up stays where it opened and its strip slides under its line, also the instant a held press opens it with nothing drawn yet.
    const edgeTime = live?.at;
    layer = <>
      <span aria-hidden="true" className={`timeline-range${live ? " is-live" : ""}${lit ? " is-lit" : ""}`} style={{ left: `${left}%`, width: `${Math.max(0, right - left)}%` }} />
      {live && live.precise === undefined && <span aria-hidden="true" className="timeline-range-time" style={{ left: `${(left + right) / 2}%` }}>
        <DimMs text={formatDisplayRange(live.range.start, live.range.end, displayClock)} /> · {lengthLabel(live.range.end - live.range.start)}</span>}
      {!live && <RangePill mid={(left + right) / 2} range={shown} lit={lit} displayClock={displayClock} onClear={() => onRange(undefined)} onContextMenu={onContextMenu} />}
      {handle("start")}{handle("end")}
      {live?.precise !== undefined && edgeTime !== undefined && <RangeLoupe time={edgeTime} at={live.precise} fps={fps}
        first={Math.min(lastFrameBefore(end, fps), Math.max(0, Math.ceil(start * fps - 1e-6)))} last={lastFrameBefore(end, fps)}
        inside={live.moving === "end" ? "before" : "after"} snapped={live.snapped} edges={edges} frameAt={frameAt} sheet={sheet}
        pictureAspect={pictureAspect} containerWidth={containerWidth} displayClock={displayClock} />}
    </>;
  }
  // The ruler opens the menu even while the range is out of view, so it shows at once.
  if (menu && !live && range) layer = <>{layer}<RangeMenu at={menu} onClear={() => { setMenu(undefined); onRange(undefined); }} onClose={() => setMenu(undefined)} /></>;
  const precise = live?.precise !== undefined && live.at !== undefined
    ? { time: live.at, at: Math.max(0, Math.min(100, percent(live.at))) }
    : undefined;
  return { begin, layer, marking: !!live, precise, onContextMenu };
}

/** Floating range readout and clear button anchored directly above the marked stretch on the timeline. */
function RangePill({ mid, range, lit, displayClock, onClear, onContextMenu }: {
  mid: number; range: TimeRange; lit: boolean; displayClock?: TimelineDisplayClock; onClear(): void; onContextMenu(e: MouseEvent<HTMLElement>): void;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const label = formatDisplayRange(range.start, range.end, displayClock);
  const [half, setHalf] = useState(52);
  useLayoutEffect(() => {
    const width = ref.current?.offsetWidth;
    if (width) setHalf(Math.ceil(width / 2));
  }, [label]);
  return <span
    ref={ref}
    className={`timeline-range-pill${lit ? " is-lit" : ""}`}
    data-no-scrub-preview=""
    style={{ left: `clamp(${half}px, ${mid}%, calc(100% - ${half}px))` }}
    onPointerDown={e => e.stopPropagation()}
    onContextMenu={onContextMenu}
  >
    <span className="timeline-range-pill-time"><DimMs text={label} /></span>
    <button
      type="button"
      className="timeline-range-clear"
      aria-label="Clear marked range"
      title="Clear range (Esc)"
      onPointerDown={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); onClear(); }}
    >
      <Icon name="x" size={10} />
    </button>
  </span>;
}

/** Right-click menu for the marked timeline range, portaled so nothing clips it and Esc closes it first. */
function RangeMenu({ at, onClear, onClose }: { at: { x: number; y: number }; onClear(): void; onClose(): void }) {
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRef = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const inset = 8;
    const w = el.offsetWidth || 148, h = el.offsetHeight || 36;
    const x = Math.max(inset, Math.min(at.x, window.innerWidth - w - inset));
    const y = Math.max(inset, Math.min(at.y, window.innerHeight - h - inset));
    setPos({ x, y });
    itemRef.current?.focus({ preventScroll: true });
  }, [at.x, at.y]);
  useEffect(() => {
    const down = (e: globalThis.PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const dismiss = () => onClose();
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    document.addEventListener("scroll", dismiss, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("scroll", dismiss, true);
    };
  }, [onClose]);
  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="Marked range"
      data-escape-owner=""
      data-no-scrub-preview=""
      className="timeline-range-menu card shadow-2xl p-1"
      style={{ left: pos.x, top: pos.y }}
      onPointerDown={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}
    >
      <button ref={itemRef} type="button" role="menuitem" className="timeline-range-menu-item" onClick={onClear}>
        <span>Clear range</span>
        <kbd className="timeline-range-menu-key">Esc</kbd>
      </button>
    </div>,
    document.body,
  );
}

/**
 * The magnified frame-by-frame close-up shared by timeline drag-up scrubbing and range/edge adjustment: a strip of the
 * video's pictures, one a frame, slides under a line that stays still in its middle, so the magnified picture under the
 * line is the current frame and its neighbours step down on each side. A tick under each picture marks its frame, a
 * taller one each whole second with its time, and a red one the edge of a cut or an edit. When `inside` is set (for a
 * range or cut edge), that side of the tick band is shaded.
 */
export function RangeLoupe({
  time, at, fps, frame = Math.round(time * fps), first = 0, last, inside, snapped = false, edges = [],
  frameAt, sheet, pictureAspect, containerWidth, hint = "Drag to move a frame at a time · let go to set",
  className, role = "status", ariaHidden, compact = false, tone, headExtra, below, displayClock,
}: {
  time: number; frame?: number; at: number; fps: number; first?: number; last: number;
  inside?: "before" | "after"; snapped?: boolean; edges?: readonly number[];
  frameAt?(time: number, exact?: boolean): string | undefined;
  sheet?: LoupeSheet; pictureAspect: number; containerWidth?: number;
  hint?: string; className?: string; role?: string; ariaHidden?: boolean;
  compact?: boolean; tone?: "cut" | "call" | "edit"; headExtra?: ReactNode; below?: ReactNode;
  displayClock?: TimelineDisplayClock;
}) {
  const scales = compact ? COMPACT_LOUPE_SCALES : LOUPE_SCALES;
  const visible = compact ? COMPACT_LOUPE_PICTURES : LOUPE_PICTURES;
  const reach = (visible - 1) / 2 + LOUPE_SPARE;
  const picturePx = loupePictureBase(pictureAspect, containerWidth, compact);
  // Each picture's left edge from the middle line: the held one is centred on it and the rest step outwards. Pictures are
  // keyed by frame, so a step slides and resizes them into their new places and each picture loads once.
  const offset = (distance: number) => {
    let x = -loupeWidth(0, picturePx, scales) / 2;
    for (let d = 0; d < distance; d++) x += loupeWidth(d, picturePx, scales);
    for (let d = 0; d > distance; d--) x -= loupeWidth(d - 1, picturePx, scales);
    return x;
  };
  const heldWidth = loupeWidth(0, picturePx, scales);
  const heldHeight = heldWidth / pictureAspect;
  const secondLabel = (f: number): string | undefined => {
    if (!displayClock) {
      // At 29.97 fps a second isn't a whole number of frames, so counting them drifts off it as the video goes on.
      const second = (n: number) => playbackClock(n / fps).replace(/\.\d+$/, "");
      return f === 0 || second(f) !== second(f - 1) ? second(f) : undefined;
    }
    const s = displayClock.sample(f / fps);
    const prev = f > first ? displayClock.sample((f - 1) / fps) : undefined;
    if (s.cutOffset === undefined) {
      if (s.time <= 0.5 / fps && (!prev || prev.cutOffset !== undefined)) return clock(0);
      if (prev && prev.cutOffset === undefined && Math.floor(s.time + 1e-6) > Math.floor(prev.time + 1e-6)) {
        return clock(Math.floor(s.time + 1e-6));
      }
      return undefined;
    }
    const prevOff = prev?.cutOffset ?? 0;
    if (Math.floor(s.cutOffset + 1e-6) > Math.floor(prevOff + 1e-6)) {
      return `+${clock(Math.floor(s.cutOffset + 1e-6))}`;
    }
    return undefined;
  };
  const pictures = [];
  for (let f = Math.max(first, frame - reach); f <= Math.min(last, frame + reach); f++) {
    const edge = snapTime(f / fps, edges, .5 / fps) !== undefined;
    const sec = secondLabel(f);
    const width = loupeWidth(f - frame, picturePx, scales), height = width / pictureAspect;
    pictures.push(<span key={f} className={`timeline-range-loupe-picture${f === frame ? " is-now" : ""}`} data-frame={f}
      style={{ left: offset(f - frame), width, height, top: heldHeight - height }}>
      <span className="timeline-range-loupe-still"><LoupePicture foreground={f === frame} frame={f} last={last} fps={fps} frameAt={frameAt} sheet={sheet} /></span>
      <i className={`timeline-range-loupe-tick${sec ? " is-second" : ""}${edge ? " is-edge" : ""}`} />
      {sec && <small>{sec}</small>}
    </span>);
  }
  const classes = `timeline-range-loupe${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`;
  return <span className={classes} data-frame={frame}
    role={role} aria-hidden={ariaHidden || undefined} data-inside={inside} data-tone={tone}
    style={{ "--loupe-picture": `${picturePx}px`, left: `clamp(var(--loupe-half), ${at}%, calc(100% - var(--loupe-half)))` } as CSSProperties}>
    <span className="timeline-range-loupe-head"><b><DimMs text={formatDisplayTime(time, displayClock)} /></b>{headExtra}{snapped && <small>On an edit’s edge</small>}</span>
    <span className="timeline-range-loupe-row" style={{ "--picture-height": `${heldHeight}px`, "--held-picture": `${heldWidth}px` } as CSSProperties}>
      <span className="timeline-range-loupe-film">{pictures}</span>
      <i className="timeline-range-loupe-now" />
    </span>
    {below}
    {hint && (hint.includes(" · ") ? (
      <span className="timeline-range-loupe-hint dot-list">
        {hint.split(" · ").map((part, i) => (
          <span key={i} className="dot-item">
            {i > 0 && <span className="dot-sep" aria-hidden="true"> · </span>}
            {part}
          </span>
        ))}
      </span>
    ) : <span className="timeline-range-loupe-hint">{hint}</span>)}
  </span>;
}
