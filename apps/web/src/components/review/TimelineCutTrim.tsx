import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import type { TimeRange } from "@scarlet/timeline";
import { formatDisplayTime, type TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { appLog } from "../../lib/appLog";
import type { ScrubRelease } from "../../lib/player";
import { edgeNudgeFrames, holdsModifier, modifierLabel, useShortcutsStore } from "../../stores/shortcuts";
import { DimMs } from "../ui/primitives";
import { LOUPE_PX_PER_FRAME, RangeLoupe, compactLoupeStripWidth, lastFrameBefore, type LoupeSheet } from "./TimelineRange";
import type { WaveformMedia } from "./TimelineWaveform";
import { EmbeddedWaveformZoom } from "./WaveformZoomLens";

/** How far the pointer must move off an edge handle before a press becomes a drag (matches TimelineRange). */
const HOLD_SLOP_PX = 4;
/** Dragging upward this far enters frame-by-frame precision (matches TimelineScrubber drag-up scrubbing). */
export const CUT_PRECISE_UP_PX = 24;
/** Dragging back down within this distance of the start exits frame-by-frame precision with hysteresis. */
export const CUT_PRECISE_DOWN_PX = 12;
/** How near a dragged edge comes to the cut beside it before it meets it. */
const MEET_PX = 8;

export interface CutEdgeReadout {
  /** Plain-language summary of what this move changes (e.g. “Put back “really””, “Cut “felt””, “Put back whole cut”). */
  text: string;
  /** Semantic tone for the readout text. */
  tone: "put-back" | "take-out" | "neutral";
  /** Signed length change label, e.g. "+0.43 s" or "−0.20 s". */
  delta?: string;
}

export interface CutAdjustOptions {
  /** Legal bounds for the open edit's start and end edges, in the timeline's displayed clock. */
  bounds: { minStart: number; maxStart: number; minEnd: number; maxEnd: number };
  /**
   * The cut beside this one, where an edge can meet it (`at`, the bound on that side). `short` is the last place that
   * still leaves footage between the two; past it there is none to leave, so the edge meets the cut. An edge dragged
   * near the cut, or past `sliver`, which would leave less than is worth keeping, lands on it too, unless the free trim modifier is held:
   * then it goes where it's dragged, and stops at `short` instead of meeting the cut.
   */
  meets?: { start?: CutMeet; end?: CutMeet };
  /**
   * What each edge can't pass (`at`, its bound) and what is there, said as the readout says it ("Up to the cut before").
   * While an edge is dragged its stop is marked on the timeline, so the editor sees where it ends before it gets there.
   */
  stops?: { start?: CutStop; end?: CutStop };
  /** Visual tone matching the open band: coral for an applied cut, amber for a waiting call, light for a timed edit. */
  tone?: "cut" | "call" | "edit";
  /** Prefix for the live band duration pill while dragging ("Cut", or the edit kind like "Text" / "Zoom"). */
  bandPrefix?: string;
  /** Live band label when both edges are pulled together to zero (default "Put back"). */
  removeLabel?: string;
  /** Describe the frame/words affected between the original edge and the live edge. */
  describeEdge?(edge: "start" | "end", oldTime: number, newTime: number, nextRange: TimeRange): CutEdgeReadout | undefined;
  /** A move is being saved, or is saved and the band doesn't show it yet. Neither edge starts another until it does. */
  busy?(): boolean;
  /**
   * The edges can't move on the spot, and this says why and what to do instead. They still show dimmed, with
   * it as their note; a press on one scrubs the timeline as anywhere else does.
   */
  locked?: string;
  /** Commit the adjusted range (in the timeline's displayed clock) on drag release or keyboard nudge. */
  onCommit(next: TimeRange): void;
}

export interface CutMeet { at: number; short: number; sliver: number }

export interface CutStop { at: number; why: string }

interface CutTrimInputs {
  slider: RefObject<HTMLDivElement | null>;
  drag: RefObject<object | null>;
  from: number;
  span: number;
  start: number;
  end: number;
  fps: number;
  band?: TimeRange;
  leaving?: boolean;
  cutAdjust?: CutAdjustOptions;
  /** The edge ← → last moved, kept by what outlives this timeline, and the edit it is an edge of (`nudgedOf`). */
  nudged: RefObject<NudgedEdge | undefined>;
  nudgedOf: string;
  edges: readonly number[];
  waveform?: WaveformMedia;
  frameAt?(time: number, exact?: boolean): string | undefined;
  sheet?: LoupeSheet;
  pictureAspect?: number;
  containerWidth?: number;
  onSeek(time: number): void;
  onScrubStart?(gesture: AbortSignal): ((release?: ScrubRelease) => void) | undefined;
  beforeGesture(): void;
  displayClock?: TimelineDisplayClock;
}

/** An open edit's edge that ← → moved, named by the edit's highlight, and the handle that had the keys for it. */
export interface NudgedEdge { of: string; edge: "start" | "end"; el: Element }

interface Gesture {
  id: number;
  /** The open edit this edge belongs to (`nudgedOf` at the press). */
  of: string;
  edge: "start" | "end";
  orig: TimeRange;
  from: number;
  span: number;
  left: number;
  width: number;
  x0: number;
  y0: number;
  x: number;
  y: number;
  moved: boolean;
  /** Time offset preserved when exiting frame mode back to coarse drag so the edge never jumps. */
  coarseOffset: number;
  at: number;
  last: TimeRange;
  precise?: { time: number; x: number; at: number };
  /** The free trim modifier is held: the edge doesn't snap onto the cut beside it. */
  free: boolean;
  paint?: number;
  stop(): void;
}

const toFrame = (time: number, fps: number) => Math.round(time * fps) / fps;
const clampTime = (time: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, time));

/**
 * Drag either edge of an open cut to put footage back or trim further. Dragging seeks the player to the exact edge frame and shows a compact
 * word/time readout. Dragging up opens a compact frame-step close-up above the timeline (never on pause) without
 * covering the timeline waveform or cut edge, and dragging back down exits back to normal dragging smoothly.
 */
export function useCutTrim({
  slider, drag, from, span, start, end, fps, band, leaving, cutAdjust, nudged, nudgedOf, edges, waveform, frameAt, sheet, pictureAspect = 16 / 9, containerWidth,
  onSeek, onScrubStart, beforeGesture, displayClock,
}: CutTrimInputs) {
  const [live, setLive] = useState<{
    edge: "start" | "end";
    orig: TimeRange;
    range: TimeRange;
    at: number;
    precise?: number;
    free?: boolean;
  }>();
  const freeTrim = useShortcutsStore(s => s.bindings.freeTrim);
  const nudgeEdge = useShortcutsStore(s => s.bindings.nudgeEdge);
  const gesture = useRef<Gesture>(undefined);
  const now = useRef({ band, cutAdjust, fps, start, end, onSeek, nudgedOf });
  useLayoutEffect(() => { now.current = { band, cutAdjust, fps, start, end, onSeek, nudgedOf }; });
  useEffect(() => () => gesture.current?.stop(), []);
  // Cancel an active drag if the cut closes or leaves under the pointer, or another edit opens while the edge is held
  // (↓, K or X): the dragged range is this edit's, and letting go mustn't save it onto the next one.
  useEffect(() => {
    if (!band || !cutAdjust || leaving || (gesture.current && gesture.current.of !== nudgedOf)) {
      gesture.current?.stop();
      setLive(undefined);
    }
  }, [!band, !cutAdjust, !!leaving, nudgedOf]); // eslint-disable-line react-hooks/exhaustive-deps
  // A nudge is saved as a new working cut, and the timeline is built again for it: the handle that had the keys goes
  // with the old one, and ← → would be the player's again. The new handle takes them back, also when it is drawn a
  // moment after its timeline. Another edit's edge doesn't, nor a handle that lost the keys where it stands, nor one
  // whose keys are somewhere else on the page by now: that is the editor's doing.
  useLayoutEffect(() => {
    const want = nudged.current;
    if (!want) return;
    const handle = slider.current?.querySelector<HTMLElement>(`[data-cut-handle="${want.edge}"]`);
    const active = document.activeElement;
    if (want.of !== nudgedOf || (active !== handle && (want.el.isConnected || (!!active && active !== document.body && active.isConnected)))) nudged.current = undefined;
    else if (handle) {
      if (active !== handle) handle.focus({ preventScroll: true });
      want.el = handle;
    }
  });

  /**
   * `from` is where the edge was: one leaving the cut it meets steps out to the first place worth keeping. `magnet` is in
   * seconds. `free` (modifier held) goes where it's dragged, short of meeting the cut.
   */
  const clampEdge = (edge: "start" | "end", raw: number, orig: TimeRange, adj: CutAdjustOptions, rate: number, lo: number, hi: number, from: number,
    magnet = 0, free = false) => {
    const { bounds } = adj;
    const snapped = toFrame(raw, rate);
    const clamped = edge === "start"
      ? clampTime(snapped, Math.max(lo, bounds.minStart), Math.max(Math.max(lo, bounds.minStart), Math.min(hi, bounds.maxStart, orig.end)))
      : clampTime(snapped, Math.min(Math.max(lo, bounds.minEnd, orig.start), Math.min(hi, bounds.maxEnd)), Math.min(hi, bounds.maxEnd));
    const meet = edge === "start" ? adj.meets?.start : adj.meets?.end;
    if (!meet) return clamped;
    const toward = edge === "start" ? -1 : 1;
    const past = (t: number, limit: number) => (t - limit) * toward > 0;
    if (free) return past(clamped, meet.short) ? meet.short : clamped;
    if (Math.abs(clamped - meet.at) <= Math.max(magnet, 1e-6)) return meet.at;
    if (!past(clamped, meet.sliver)) return clamped;
    return Math.abs(from - meet.at) <= 0.5 / rate ? meet.sliver : meet.at;
  };

  const resolveEdge = (g: Gesture) => {
    const { cutAdjust: adj, fps: rate, start: lo, end: hi } = now.current;
    if (!adj) return undefined;
    const perPixel = g.width > 0 ? g.span / g.width : 0;
    const raw = g.precise
      ? g.precise.time + (g.x - g.precise.x) / LOUPE_PX_PER_FRAME / rate
      : g.from + (g.x - g.left) * perPixel + g.coarseOffset;
    return clampEdge(g.edge, raw, g.orig, adj, rate, lo, hi, g.edge === "start" ? g.orig.start : g.orig.end, g.precise ? 0 : MEET_PX * perPixel, g.free);
  };

  const place = (g: Gesture) => {
    if (g.paint !== undefined) cancelAnimationFrame(g.paint);
    g.paint = undefined;
    if (gesture.current !== g) return;
    const at = resolveEdge(g);
    if (at === undefined) return;
    g.at = at;
    const next: TimeRange = g.edge === "start" ? { start: at, end: g.orig.end } : { start: g.orig.start, end: at };
    g.last = next;
    setLive({ edge: g.edge, orig: g.orig, range: next, at, precise: g.precise?.at, free: g.free });
    now.current.onSeek(at);
  };

  const begin = (e: PointerEvent<HTMLElement>, edge: "start" | "end") => {
    const el = slider.current;
    if (!el || !band || !cutAdjust || cutAdjust.locked !== undefined || leaving || drag.current || gesture.current || e.button !== 0 || !e.isPrimary || !(span > 0)) return false;
    // The last move isn't on the band yet, so a drag would start from where that move began and be worked out against
    // where it landed. The press is still the handle's: it moves nothing, and doesn't scrub the timeline under it.
    if (cutAdjust.busy?.()) return true;
    const rect = el.getBoundingClientRect();
    beforeGesture();
    const lifetime = new AbortController();
    const finish = onScrubStart?.(lifetime.signal);
    const id = e.pointerId;
    const orig = { start: band.start, end: band.end };
    const startAt = edge === "start" ? orig.start : orig.end;
    const g: Gesture = {
      id, of: nudgedOf, edge, orig, from, span, left: rect.left, width: rect.width, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY,
      // Keep the grabbed point under the pointer, including grips just outside a very short cut.
      coarseOffset: rect.width > 0 && cutAdjust.tone !== "edit" ? startAt - (from + (e.clientX - rect.left) * span / rect.width) : 0,
      moved: false, at: startAt, last: orig, free: holdsModifier(e, freeTrim), stop: () => {},
    };

    const move = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== id) return;
      g.x = event.clientX;
      g.y = event.clientY;
      g.free = holdsModifier(event, freeTrim);
      if (!g.precise && Math.abs(g.x - g.x0) > HOLD_SLOP_PX) {
        g.moved = true;
      }
      const lifted = g.y0 - g.y;
      const rate = now.current.fps;
      if (!g.precise && lifted >= CUT_PRECISE_UP_PX && rate > 0 && Number.isFinite(rate)) {
        // Carry the latest coarse position into frame mode so lifting the pointer never jumps backward.
        if (g.moved) {
          const current = resolveEdge(g);
          if (current !== undefined) g.at = current;
        }
        const anchorAt = Math.max(0, Math.min(100, (g.at - g.from) / g.span * 100));
        g.precise = { time: g.at, x: g.x, at: anchorAt };
        g.moved = true;
        g.paint ??= requestAnimationFrame(() => place(g));
        return;
      }
      if (g.precise && lifted <= CUT_PRECISE_DOWN_PX) {
        // Dragging back down leaves frame mode cleanly without jumping the edge.
        const current = resolveEdge(g);
        if (current !== undefined) g.at = current;
        const perPixel = g.width > 0 ? g.span / g.width : 0;
        g.coarseOffset = g.at - (g.from + (g.x - g.left) * perPixel);
        g.precise = undefined;
        g.paint ??= requestAnimationFrame(() => place(g));
        return;
      }
      if (g.moved || g.precise) g.paint ??= requestAnimationFrame(() => place(g));
    };

    const finishDrag = (cancelled: boolean, clientX?: number) => {
      if (!cancelled && clientX !== undefined) g.x = clientX;
      if (!cancelled && (g.moved || g.precise)) place(g);
      const next = g.last;
      const changed = !cancelled && now.current.nudgedOf === g.of && (
        Math.abs(next.start - g.orig.start) >= 0.5 / now.current.fps ||
        Math.abs(next.end - g.orig.end) >= 0.5 / now.current.fps
      );
      g.stop();
      setLive(undefined);
      if (changed) {
        appLog("timeline", "cut-edge-adjusted", { edge, from: edge === "start" ? g.orig.start : g.orig.end, to: edge === "start" ? next.start : next.end });
        now.current.cutAdjust?.onCommit(next);
      }
    };

    const up = (event: globalThis.PointerEvent) => {
      if (event.pointerId !== id) return;
      finishDrag(event.type === "pointercancel", event.clientX);
    };
    const key = (event: globalThis.KeyboardEvent) => {
      // Recompute the edge even if the modifier changes while the pointer stays still.
      if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
        g.free = holdsModifier(event, freeTrim);
        if (g.moved || g.precise) g.paint ??= requestAnimationFrame(() => place(g));
        return;
      }
      if (event.type !== "keydown" || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      finishDrag(true);
    };
    const lost = () => finishDrag(true);

    g.stop = () => {
      if (gesture.current !== g) return;
      gesture.current = undefined;
      el.removeAttribute("data-escape-owner");
      if (g.paint !== undefined) cancelAnimationFrame(g.paint);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      window.removeEventListener("blur", lost);
      if (drag.current === held) drag.current = null;
      lifetime.abort();
      // Adjusting an edge does not pick a point to play from: play on only if the video was playing.
      finish?.({ marked: true });
    };

    const held = { id: -2, start: from, span, x: e.clientX, lifetime, finish: undefined };
    drag.current = held;
    gesture.current = g;
    // Claim Esc for the whole gesture so earlier card/page capture listeners don't close the card before `key` runs.
    el.setAttribute("data-escape-owner", "");
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("blur", lost);
    return true;
  };

  const nudge = (edge: "start" | "end", e: KeyboardEvent<HTMLButtonElement>) => {
    if (!band || !cutAdjust || cutAdjust.locked !== undefined || leaving) return;
    const frames = edgeNudgeFrames(e, nudgeEdge);
    if (!frames) return;
    e.preventDefault();
    e.stopPropagation();
    nudged.current = { of: nudgedOf, edge, el: e.currentTarget };
    // The key stays the handle's while its last move is saved: on the page it would skip the video.
    if (cutAdjust.busy?.()) return;
    const step = frames / fps;
    const base = edge === "start" ? band.start : band.end;
    const at = clampEdge(edge, base + step, band, cutAdjust, fps, start, end, base);
    if (Math.abs(at - base) < 0.5 / fps) return;
    const next: TimeRange = edge === "start" ? { start: at, end: band.end } : { start: band.start, end: at };
    onSeek(at);
    cutAdjust.onCommit(next);
  };

  const shown = live?.range ?? band;
  const percent = (t: number) => span ? (t - from) / span * 100 : 0;
  let layer: ReactNode = null;
  if (shown && cutAdjust && !leaving && span > 0 && shown.end > from && shown.start < from + span) {
    const halfFrame = 0.5 / fps;
    const canMoveStart = cutAdjust.bounds.minStart < (live?.orig.start ?? shown.start) - halfFrame
      || cutAdjust.bounds.maxStart > (live?.orig.start ?? shown.start) + halfFrame;
    const canMoveEnd = cutAdjust.bounds.minEnd < (live?.orig.end ?? shown.end) - halfFrame
      || cutAdjust.bounds.maxEnd > (live?.orig.end ?? shown.end) + halfFrame;
    const tone = cutAdjust.tone ?? "cut";
    const toneClass = tone === "call" ? " is-call" : tone === "edit" ? " is-edit" : "";
    const tight = tone !== "edit" && containerWidth && (shown.end - shown.start) * containerWidth / span < 14 ? " is-tight" : "";
    const subject = tone === "edit" ? "edit" : "cut";
    const visEps = Math.max(1e-6, span * 1e-6);
    const handle = (edge: "start" | "end") => {
      const movable = edge === "start" ? canMoveStart : canMoveEnd;
      if (!movable && tone === "edit") return null;
      const locked = cutAdjust.locked ?? (movable ? undefined : "There’s no room to move this edge.");
      const time = edge === "start" ? shown.start : shown.end;
      if (time < from - visEps || time > from + span + visEps) return null;
      if (locked !== undefined) {
        // Shown so the editor finds the edge and learns why it stays: the press goes on to the timeline under it.
        return (
          <button
            key={edge}
            type="button"
            className={`timeline-cut-handle is-${edge}${tight} is-locked`}
            style={{ left: `${Math.max(0, Math.min(100, percent(time)))}%` }}
            aria-disabled="true"
            aria-label={`${edge === "start" ? "Start" : "End"} of cut, ${formatDisplayTime(time, displayClock)}. ${locked}`}
            title={locked}
            data-cut-handle={edge}
            data-cut-locked=""
            data-no-scrub-preview=""
          />
        );
      }
      const held = live?.edge === edge;
      const meet = edge === "start" ? cutAdjust.meets?.start : cutAdjust.meets?.end;
      // On the cut beside it, its grip says so with a ring, as a marked stretch's end does on an edit's edge.
      const meeting = held && !!meet && Math.abs(live.at - meet.at) <= 1e-6;
      return (
        <button
          key={edge}
          type="button"
          className={`timeline-cut-handle is-${edge}${tight}${toneClass}${held ? " is-held" : ""}${meeting ? " is-meeting" : ""}`}
          style={{ left: `${Math.max(0, Math.min(100, percent(time)))}%` }}
          aria-label={`Adjust ${edge === "start" ? "start" : "end"} of ${subject}, ${formatDisplayTime(time, displayClock)}`}
          title={`Drag edge to adjust ${subject}${meet ? ` · ${modifierLabel(freeTrim)}-drag to move it without snapping to the next cut` : ""} · drag up for frame steps · ← → one frame · ${modifierLabel(nudgeEdge)} + ← → ten frames`}
          data-cut-handle={edge}
          data-no-scrub-preview=""
          onPointerDown={e => {
            if (begin(e, edge)) {
              e.stopPropagation();
              e.currentTarget.focus({ preventScroll: true });
            }
          }}
          onKeyDown={e => nudge(edge, e)}
          onBlur={e => {
            // Blurred where it stands, the editor moved the keys off it, and no timeline built later gives them back.
            // One taken off with its timeline is gone by the time this runs, and keeps its claim to them.
            const el = e.currentTarget;
            queueMicrotask(() => { if (el.isConnected && nudged.current?.el === el) nudged.current = undefined; });
          }}
        />
      );
    };

    // Where the dragged edge stops, marked from the moment it moves: on the cut beside it, short of it when moving freely,
    // or at its bound. Got there, the readout says what is there, unless it says the edge joins the cut beside it.
    const liveMeet = live && (live.edge === "start" ? cutAdjust.meets?.start : cutAdjust.meets?.end);
    const liveStop = live && (live.edge === "start" ? cutAdjust.stops?.start : cutAdjust.stops?.end);
    const stopAt = live && (liveMeet ? (live.free ? liveMeet.short : liveMeet.at) : liveStop?.at);
    const joining = !!liveMeet && !live?.free && Math.abs(live.at - liveMeet.at) <= 1e-6;
    const stopped = !!live && stopAt !== undefined && Math.abs(live.at - stopAt) <= halfFrame;
    const described = live
      ? cutAdjust.describeEdge?.(live.edge, live.edge === "start" ? live.orig.start : live.orig.end, live.at, live.range)
      : undefined;
    const readout: CutEdgeReadout | undefined = live && stopped && !joining && liveStop
      ? { text: liveStop.why, tone: "neutral", ...described?.delta && { delta: described.delta } }
      : described;
    const origEdge = live ? (live.edge === "start" ? live.orig.start : live.orig.end) : undefined;
    const readoutAt = live ? Math.max(0, Math.min(100, percent(live.at))) : 50;
    const stripWidth = compactLoupeStripWidth(pictureAspect, containerWidth);

    layer = (
      <>
        {origEdge !== undefined && origEdge >= from && origEdge <= from + span && (
          <i aria-hidden="true" className="timeline-cut-origin" style={{ left: `${percent(origEdge)}%` }} />
        )}
        {stopAt !== undefined && stopAt >= from - visEps && stopAt <= from + span + visEps && (
          <i aria-hidden="true" className={`timeline-cut-stop${toneClass}${stopped ? " is-reached" : ""}`} style={{ left: `${percent(stopAt)}%` }} />
        )}
        {handle("start")}
        {handle("end")}
        {live && live.precise === undefined && (
          <span
            aria-live="polite"
            className={`timeline-cut-readout${toneClass}`}
            style={{ left: `${readoutAt}%`, transform: `translateX(${-readoutAt}%)` }}
          >
            <b className="timeline-cut-readout-time"><DimMs text={formatDisplayTime(live.at, displayClock)} /></b>
            {readout?.text && <span className={`timeline-cut-readout-text is-${readout.tone}`}>{readout.text}</span>}
            {readout?.delta && <span className="timeline-cut-readout-delta">{readout.delta}</span>}
          </span>
        )}
        {live?.precise !== undefined && (
          <RangeLoupe
            compact
            className={`is-cut-trim${toneClass}`}
            tone={tone}
            time={live.at}
            at={live.precise}
            fps={fps}
            first={Math.min(lastFrameBefore(end, fps), Math.max(0, Math.ceil(start * fps - 1e-6)))}
            last={lastFrameBefore(end, fps)}
            inside={live.edge === "end" ? "before" : "after"}
            snapped={false}
            edges={edges}
            frameAt={frameAt}
            sheet={sheet}
            pictureAspect={pictureAspect}
            containerWidth={containerWidth}
            displayClock={displayClock}
            headExtra={(readout?.text || readout?.delta) && <>
              {readout.text && <span className={`timeline-cut-readout-text is-${readout.tone}`}>{readout.text}</span>}
              {readout.delta && <span className="timeline-cut-readout-delta">{readout.delta}</span>}
            </>}
            below={waveform && (
              <EmbeddedWaveformZoom
                waveform={waveform}
                time={live.at}
                span={span}
                start={start}
                end={end}
                width={containerWidth ?? 0}
                stripWidth={stripWidth}
                fps={fps}
                band={live.range}
                tone={tone}
                origEdge={origEdge}
              />
            )}
            hint="Drag down to exit · let go to set"
          />
        )}
      </>
    );
  }

  return {
    layer,
    liveBand: live?.range,
    active: !!live,
  };
}
