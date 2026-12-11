import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { clock } from "../../lib/format";
import { arrowSeekTime, isComposing, matchStepShortcut } from "../../lib/hotkeys";
import type { ScrubRelease } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { ScrubPreview, type HoverVideo } from "../player/ScrubPreview";
import type { ReviewBarMark } from "./reviewBarMarks";
import { timelinePosition } from "./useTimelineZoom";
import "./ReviewBar.css";

export interface ReviewBarProps {
  duration: number;
  marks: readonly ReviewBarMark[];
  /** While a cut is open the player may include removed footage. The overview always uses the working edit. */
  timeAt?(playerTime: number): number;
  onSeek(time: number): void;
  onSelectTime?(time: number): void;
  onScrubStart?(gesture: AbortSignal): ((release?: ScrubRelease) => void) | undefined;
  frameAt(time: number, exact?: boolean): string | undefined;
  hoverVideo?: HoverVideo;
  pictureAspect?: number;
  assetColor?: string;
  fps?: number;
}

function stamp(time: number) {
  const ticks = Math.round(time * 100);
  return `${clock(Math.floor(ticks / 100))}.${String(ticks % 100).padStart(2, "0")}`;
}

interface Point { time: number; radius: number; pixel: number }

// A join can sit inside a longer edit, and an asset can underlie either. Give a thin join a little
// room to aim at, favor the nearer one, and otherwise pick the most specific edit under the pointer.
// Even a subpixel edit paints one pixel, so let the editor press the whole mark they can see.
function hit(marks: readonly ReviewBarMark[], { time, radius, pixel }: Point) {
  let cut: ReviewBarMark | undefined, edit: ReviewBarMark | undefined, asset: ReviewBarMark | undefined;
  for (const mark of marks) {
    if (mark.kind === "cut") {
      const distance = Math.abs(mark.start - time);
      if (distance <= radius && (!cut || distance < Math.abs(cut.start - time))) cut = mark;
    } else if (time >= mark.start && time <= Math.max(mark.end ?? mark.start, mark.start + pixel)) {
      if (mark.kind === "asset") asset = mark;
      else if (!edit || (mark.end ?? mark.start) - mark.start < (edit.end ?? edit.start) - edit.start) edit = mark;
    }
  }
  return cut ?? edit ?? asset;
}

interface Gesture {
  id: number;
  x: number;
  y: number;
  target?: ReviewBarMark;
  lifetime: AbortController;
  finish?: () => void;
  paint?: number;
  next: number;
  sent?: number;
}

function release(gesture: Gesture) {
  if (gesture.paint !== undefined) cancelAnimationFrame(gesture.paint);
  gesture.lifetime.abort();
  gesture.finish?.();
}

/** A full-length overview, independent of the zoom and expanded cut bands in the detailed timeline. */
export function ReviewBar({ duration, marks, timeAt, onSeek, onSelectTime, onScrubStart,
  frameAt, hoverVideo, pictureAspect, assetColor, fps = 30 }: ReviewBarProps) {
  const slider = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLSpanElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const current = useRef<Gesture | null>(null);
  const [pressed, setPressed] = useState(false);
  const [hover, setHover] = useState<ReviewBarMark>();
  const hoverPoint = useRef<Point | undefined>(undefined);
  const total = Number.isFinite(duration) && duration > 0 ? duration : 0;

  // Playback moves one composited layer. Don't reconcile all the project's edits on every frame.
  useLayoutEffect(() => {
    const rail = slider.current, needle = head.current;
    if (!rail || !needle || !total) return;
    let spoken = Number.NaN;
    const paint = (time: number, exact: boolean) => {
      const at = timelinePosition(time, 0, total, timeAt);
      needle.style.transform = `translate3d(${at / total * 100}%, 0, 0)`;
      if (exact || Math.floor(at) !== Math.floor(spoken)) {
        rail.setAttribute("aria-valuenow", String(at));
        rail.setAttribute("aria-valuetext", stamp(at));
        spoken = at;
      }
    };
    paint(usePlayerStore.getState().time, true);
    return usePlayerStore.subscribe((now, before) => {
      if (now.time !== before.time || now.playing !== before.playing) paint(now.time, !now.playing || now.seeks !== before.seeks);
    });
  }, [timeAt, total]);

  useLayoutEffect(() => () => {
    if (current.current) release(current.current);
    current.current = null;
  }, []);

  const bars = useMemo(() => !total ? null : marks.map(({ kind, start, end }, i) => {
    const from = Math.max(0, start), to = Math.min(total, end ?? from);
    if (from > total || to < from) return null;
    return <i key={i} className={`review-bar-${kind}`} style={{ left: `${100 * from / total}%`,
      width: kind === "cut" ? undefined : `${100 * (to - from) / total}%` }} />;
  }), [marks, total]);

  // The next save or approval can change what is under a stationary pointer.
  const showHover = useCallback((point: Point) => {
    const mark = hit(marks, point);
    setHover(mark);
    if (cursor.current) {
      cursor.current.hidden = mark?.kind === "cut";
      cursor.current.style.left = `${point.time / total * 100}%`;
    }
    if (readout.current) readout.current.textContent = stamp(mark?.kind === "cut" ? mark.start : point.time);
  }, [marks, total]);
  useLayoutEffect(() => {
    if (hoverPoint.current && total) showHover(hoverPoint.current);
  }, [showHover, total]);

  if (!total) return null;
  const atPointer = (e: PointerEvent<HTMLDivElement>) => {
    const { left, width } = e.currentTarget.getBoundingClientRect();
    const time = width ? total * Math.max(0, Math.min(1, (e.clientX - left) / width)) : 0;
    const pixel = width ? total / width : 0;
    return { time, pixel, radius: (e.pointerType === "touch" ? 9 : 4) * pixel };
  };
  const clearHover = () => {
    hoverPoint.current = undefined;
    setHover(undefined);
    if (cursor.current) cursor.current.hidden = true;
  };
  const preview = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" || e.buttons || current.current) return;
    hoverPoint.current = atPointer(e);
    showHover(hoverPoint.current);
  };
  const seek = (g: Gesture) => {
    g.paint = undefined;
    if (g.sent === g.next) return;
    g.sent = g.next;
    onSeek(g.next);
  };
  // A press on red is undecided until release. Crossing the threshold turns it into an ordinary
  // scrub for the rest of the gesture, even if the pointer comes back to exactly where it started.
  const move = (g: Gesture, e: PointerEvent<HTMLDivElement>) => {
    if (g.target) {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) <= (e.pointerType === "touch" ? 7 : 3)) return;
      g.target = undefined;
      g.finish = onScrubStart?.(g.lifetime.signal);
    }
    g.next = atPointer(e).time;
    if (e.type === "pointermove") g.paint ??= requestAnimationFrame(() => seek(g));
  };
  const finish = (e: PointerEvent<HTMLDivElement>) => {
    const g = current.current;
    if (!g || g.id !== e.pointerId) return;
    current.current = null;
    setPressed(false);
    if (e.type === "pointerup") {
      move(g, e);
      if (g.target) {
        const target = g.target;
        release(g);
        // Approval or a new save can arrive while a button is down. Never reopen a retired mark.
        marks.find(m => m.kind === target.kind && m.start === target.start && m.label === target.label
          && m.edit?.changeId === target.edit?.changeId && m.edit?.spot === target.edit?.spot)?.open?.();
        return;
      }
      if (g.paint !== undefined) cancelAnimationFrame(g.paint);
      seek(g);
      onSelectTime?.(g.next);
    }
    release(g);
  };

  return <div className="review-bar" style={{ "--review-asset": assetColor } as CSSProperties}>
    <ScrubPreview duration={total} frameAt={frameAt} pictureAspect={pictureAspect} hoverVideo={hoverVideo}
      suspended={pressed} pin={hover?.kind === "cut" ? hover.start : undefined}
      note={<span className="review-bar-caption">
        <span ref={readout} className="review-bar-time" />
        {hover && <span className="review-bar-note" data-kind={hover.kind}><span>{hover.label}</span></span>}
      </span>}>
      <div ref={slider} className="review-bar-slider" role="slider" aria-label="Review bar" tabIndex={0}
        aria-description="Use the arrow keys to seek and Enter to open an edit at the playhead."
        aria-valuemin={0} aria-valuemax={total} data-actionable={!!hover?.open && hover.kind !== "asset" || undefined}
        onPointerEnter={preview} onPointerLeave={clearHover}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0 || current.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const point = atPointer(e);
          const mark = hit(marks, point);
          clearHover();
          setPressed(true);
          const g: Gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, next: point.time, lifetime: new AbortController(),
            target: mark?.kind !== "asset" && mark?.open ? mark : undefined };
          current.current = g;
          if (!g.target) {
            g.finish = onScrubStart?.(g.lifetime.signal);
            seek(g);
          }
        }}
        onPointerMove={e => {
          const g = current.current;
          if (!g) preview(e);
          else if (g.id === e.pointerId) move(g, e);
        }}
        onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
        onKeyDown={e => {
          if (e.defaultPrevented || isComposing(e) || current.current) return;
          const at = timelinePosition(usePlayerStore.getState().time, 0, total, timeAt);
          const step = matchStepShortcut(e);
          if (!step && (e.metaKey || e.ctrlKey || e.altKey)) return;
          if (!step && e.key === "Enter") {
            const mark = hit(marks, { time: at, radius: 0.5 / fps, pixel: 0 });
            if (!mark?.open || mark.kind === "asset") return;
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) mark.open();
            return;
          }
          const destination = step ? arrowSeekTime(at, step.dir, step.frame, fps)
            : { Home: 0, End: total, PageUp: at - total / 10, PageDown: at + total / 10 }[e.key];
          if (destination === undefined) return;
          e.preventDefault();
          e.stopPropagation();
          const time = Math.max(0, Math.min(total, destination));
          onSeek(time);
          onSelectTime?.(time);
        }}>
        <div className="review-bar-track" aria-hidden="true">
          {bars}
          <span ref={head} className="review-bar-head" />
          <span ref={cursor} className="review-bar-cursor" hidden />
        </div>
      </div>
    </ScrubPreview>
  </div>;
}
