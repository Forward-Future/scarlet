import { useCallback, useLayoutEffect, useRef, type ComponentProps, type Ref, type RefObject } from "react";
import type { TimeRange } from "@scarlet/timeline";
import { arrowSeekTime, isComposing, matchStepShortcut, playbackArrowTime } from "../../lib/hotkeys";
import { displayClockParts, formatDisplayTime, type TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { usePlayerStore } from "../../stores/player";
import { timelinePosition, type Playhead } from "./useTimelineZoom";
import { GLIDE_FROM_SECONDS, GLIDE_FROM_SHARE, GLIDE_MS } from "./timelineMarkerLayout";

/** Where the playhead and its time sit. Each moves as a transform of a layer as wide as the timeline (workspace.css),
 *  so N% is N% of the timeline, as `left` was, and moving it takes no layout. The playhead is its own compositing
 *  layer (translate3d), so its move is the compositor's alone; the time, which changes every frame anyway, is drawn
 *  with the timeline as before (a 2D translate), so its text is rasterised exactly as it was. */
export function playheadTransforms(percent: number, width: number, zoomSpace: number) {
  const rulerWidth = width - zoomSpace;
  const anchor = rulerWidth > 0 ? Math.min(100, percent * width / rulerWidth) : percent;
  return {
    playhead: `translate3d(${percent}%, 0, 0)`,
    stamp: `translateX(min(${percent}%, calc(100% - ${zoomSpace}px)))`,
    label: `translateX(-${anchor}%)`,
  };
}

/** The cap and time are painted over the ruler with pointer events off. Check where they are on screen
 *  at the press, including during a glide. The cap sits at the right edge of the timeline-wide layer. */
export function grabsPlayhead(slider: HTMLElement, x: number, y: number) {
  const head = slider.querySelector(".timeline-playhead")?.getBoundingClientRect();
  if (!head?.width) return false;
  if (y >= head.top) return Math.abs(x - head.right) <= 6;
  const label = slider.querySelector(".timeline-playhead-label")?.getBoundingClientRect();
  return !!label && x >= label.left && x <= label.right && y >= label.top && y <= label.bottom;
}

/**
 * The slider's value, the playhead and its time follow the video straight from the player store: a playback tick
 * moves two layers and writes the time without drawing this component again. It is drawn again only when the playhead
 * enters or leaves the stretch in view or a range handle, or the timeline itself changes.
 */
export function TimelineSlider({ playhead, start, end, from, span, width, zoomSpace, selectPosition, drag, skippedRanges, selection, loupe, fps = 30, displayClock, children, ref, ...props }: ComponentProps<"div"> & {
  playhead?: Playhead; start: number; end: number; from: number; span: number; selectPosition(time: number): void;
  width: number; zoomSpace: number;
  drag: RefObject<unknown>; skippedRanges?: TimeRange[]; selection?: TimeRange; loupe: boolean; fps?: number; displayClock?: TimelineDisplayClock;
}) {
  const headState = usePlayerStore(s => {
    const at = timelinePosition(s.time, start, end, playhead);
    if (at < from || at > from + span) return "outside";
    // At either handle the range already gives the time. Keep the playhead but avoid drawing a second clock under the grip.
    if (selection && width > 0 && Math.min(Math.abs(at - selection.start), Math.abs(at - selection.end)) * width <= 7 * span) return "handle";
    return "visible";
  });
  const slider = useRef<HTMLDivElement | null>(null);
  const head = useRef<HTMLDivElement>(null);
  const stamp = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);
  const text = useRef<{ value: string; whole: Text; ms: Text }>(null);
  // Navigation can glide. At a cut, even a glide already in flight must land with the first frame after the join.
  const motion = useRef({ position: Number.NaN, glideUntil: 0, value: Number.NaN });
  const current = useRef({ playhead, start, end, from, span, width, zoomSpace, drag, skippedRanges, displayClock });
  current.current = { playhead, start, end, from, span, width, zoomSpace, drag, skippedRanges, displayClock };
  const position = () => {
    const { playhead, start, end } = current.current;
    return timelinePosition(usePlayerStore.getState().time, start, end, playhead);
  };

  /** Puts the playhead, its time and the slider's value at `at`. While the video plays on, the value read out to
   *  assistive tech changes once a second, as the clock under the timeline does; `exact` writes it at once. */
  const paint = (at: number, exact: boolean) => {
    const { from, span, width, zoomSpace, drag, skippedRanges, displayClock } = current.current;
    const m = motion.current;
    const previous = Number.isNaN(m.position) ? at : m.position;
    const now = Date.now();
    const jump = Math.abs(at - previous) > Math.max(GLIDE_FROM_SECONDS, span * GLIDE_FROM_SHARE);
    let glideUntil = jump ? now + GLIDE_MS : m.glideUntil;
    if (glideUntil > now && at !== previous) {
      const low = Math.min(previous, at), high = Math.max(previous, at);
      if (drag.current || skippedRanges?.some(range => low < range.end && range.start < high)) glideUntil = 0;
    }
    m.position = at;
    m.glideUntil = glideUntil;
    const gliding = glideUntil > now;
    const stampText = formatDisplayTime(at, displayClock, usePlayerStore.getState().playing ? "seconds" : "milliseconds");
    const place = playheadTransforms(span ? (at - from) / span * 100 : 0, width, zoomSpace);
    if (head.current) {
      head.current.style.transform = place.playhead;
      setClass(head.current, gliding ? "timeline-playhead is-gliding" : "timeline-playhead");
    }
    if (stamp.current && label.current) {
      stamp.current.style.transform = place.stamp;
      setClass(stamp.current, gliding ? "timeline-playhead-time is-gliding" : "timeline-playhead-time");
      label.current.style.transform = place.label;
      text.current ??= { value: "", whole: document.createTextNode(""), ms: document.createTextNode("") };
      const t = text.current;
      if (label.current.firstChild !== t.whole) {
        const dim = document.createElement("span");
        dim.className = "time-ms";
        dim.append(t.ms);
        label.current.replaceChildren(t.whole, dim);
      }
      if (t.value !== stampText) {
        // As DimMs draws it: the whole seconds, then a dimmed ".123". Only the part that changed is written.
        const dot = stampText.indexOf(".");
        const whole = dot < 0 ? stampText : stampText.slice(0, dot), ms = dot < 0 ? "" : stampText.slice(dot);
        if (t.whole.nodeValue !== whole) t.whole.nodeValue = whole;
        if (t.ms.nodeValue !== ms) t.ms.nodeValue = ms;
        t.value = stampText;
      }
    }
    const el = slider.current;
    if (el && (exact || jump || Number.isNaN(m.value) || Math.floor(at) !== Math.floor(m.value))) {
      el.setAttribute("aria-valuenow", String(at));
      el.setAttribute("aria-valuetext", stampText);
      m.value = at;
    }
  };

  // Drawn again (a new view, zoom, cut or playhead, or the playhead coming into view): everything, exactly.
  useLayoutEffect(() => paint(position(), true));
  useLayoutEffect(() => {
    return usePlayerStore.subscribe((state, before) => {
      // Play and pause change the label even when the position stays fixed.
      const toggled = state.playing !== before.playing;
      if (typeof playhead === "number" && !toggled) return;
      const at = position();
      const exact = toggled || !state.playing || state.seeks !== before.seeks;
      if (toggled || at !== motion.current.position || (exact && at !== motion.current.value)) paint(at, exact);
    });
  }, [playhead]); // eslint-disable-line react-hooks/exhaustive-deps

  const setRef = useCallback((node: HTMLDivElement | null) => {
    slider.current = node;
    return assignRef(ref, node);
  }, [ref]);

  return <div {...props} ref={setRef} role="slider" aria-valuemin={start} aria-valuemax={end}
    onKeyDown={e => {
      if (e.defaultPrevented || end <= start || isComposing(e)) return;
      const at = position();
      const step = matchStepShortcut(e);
      if (step) {
        e.preventDefault();
        e.stopPropagation();
        selectPosition(typeof playhead === "function" ? playhead(playbackArrowTime(usePlayerStore.getState().time, step.dir, step.frame, fps))
          : playhead === undefined ? playbackArrowTime(at, step.dir, step.frame, fps) : arrowSeekTime(at, step.dir, step.frame, fps));
        return;
      }
      // With ⌘, Ctrl or Alt held the key isn't the timeline's, as it isn't the page's.
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = { Home: start, End: end, PageDown: at + span, PageUp: at - span }[e.key];
      if (target === undefined) return;
      e.preventDefault();
      e.stopPropagation();
      selectPosition(target);
    }}>
    {children}
    {headState !== "outside" && <>
      {!loupe && headState === "visible" && <span ref={stamp} aria-hidden="true" className="timeline-playhead-time"><span ref={label} className="timeline-playhead-label" /></span>}
      <div ref={head} aria-hidden="true" className="timeline-playhead" />
    </>}
  </div>;
}

/** Writes a class only when it changes: even an unchanged write is a DOM mutation the page has to look at. */
function setClass(el: HTMLElement, name: string) {
  if (el.className !== name) el.className = name;
}

function assignRef<T>(ref: Ref<T> | undefined, node: T | null): (() => void) | undefined {
  if (typeof ref === "function") {
    const cleanup = ref(node);
    return typeof cleanup === "function" ? cleanup : () => { ref(null); };
  }
  if (!ref) return undefined;
  ref.current = node;
  return () => { ref.current = null; };
}

/** Where the playhead is, out of the video's length, in whole seconds: it draws again only when that changes. */
export function TimelineClock({ playhead, start, end, total, displayClock }: {
  playhead?: Playhead; start: number; end: number; total: number; displayClock?: TimelineDisplayClock;
}) {
  const shown = usePlayerStore(s => {
    const raw = timelinePosition(s.time, start, end, playhead);
    const parts = displayClockParts(raw, total, start, displayClock);
    return `${parts.main}\n${parts.cutOffset ?? ""}\n${parts.total}`;
  });
  const [main, cutOffset, totalLabel] = shown.split("\n");
  return <span className="timeline-clock" aria-label="Playhead time">
    {main}{cutOffset && <span className="timeline-clock-cut"> {cutOffset}</span>} <span>/ {totalLabel}</span>
  </span>;
}
