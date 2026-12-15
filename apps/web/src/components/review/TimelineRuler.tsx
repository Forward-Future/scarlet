import { memo } from "react";
import { firstIndexBy } from "@scarlet/timeline";
import { clock } from "../../lib/format";
import type { TimelineDisplayClock } from "../../lib/timelineDisplayClock";

const intervals = [.1, .25, .5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const MIN_MAPPED_TICK_PX = 56;
/** The room a time takes after its tick, so the last one is written whenever it fits. */
const labelRoom = (text: string) => 8 + text.length * 7;

export const TimelineRuler = memo(function TimelineRuler({ start, duration, width, endInset, displayClock }: {
  start: number; duration: number; width: number; endInset: number; displayClock?: TimelineDisplayClock;
}) {
  if (duration <= 0 || width <= 0) return null;
  // Leave about a thumb's width per label, regardless of the length of the edit.
  const spacing = duration / Math.max(1, Math.floor(width / 90));
  const step = intervals.find(value => value >= spacing) ?? Math.ceil(spacing / 3600) * 3600;
  // Each time label has its tick and nothing between them: the ruler only says where in the video the timeline is.
  const ticks = [];
  if (!displayClock) {
    for (let i = Math.ceil(start / step - 1e-7); i * step < start + duration; i++) {
      const time = i * step;
      const offset = (time - start) / duration;
      // As the player, the cards and the chat write a time: "0:02", not "00:02".
      const stamp = clock(time);
      const fraction = step < 1 ? (time % 1).toFixed(2).slice(1) : "";
      if ((1 - offset) * width < endInset) break;
      ticks.push(<span key={i} className="ruler-major" style={{ left: `${offset * 100}%` }}>
        {(1 - offset) * width >= labelRoom(stamp + fraction) + endInset && <span>{stamp}{fraction}</span>}
      </span>);
    }
  } else {
    // When an earlier version is drawn so cut footage stays visible as bands and gaps, ruler labels stay on the
    // working video's clock — matching the Edits list, gap badges, and transport clock — with no ticks advancing
    // inside removed stretches.
    const { segments } = displayClock;
    const end = start + duration;
    let lastTickPx = -Infinity;
    let lastStep: number | undefined;
    for (let idx = firstIndexBy(segments, s => s.viewEnd >= start - 1e-7); idx < segments.length; idx++) {
      const seg = segments[idx]!;
      if (seg.viewStart >= end - 1e-7) break;
      const viewSpan = seg.viewEnd - seg.viewStart;
      const workSpan = seg.workEnd - seg.workStart;
      if (!(viewSpan > 0) || workSpan === 0) continue;
      const rate = workSpan / viewSpan;
      const direction = Math.sign(workSpan);
      const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
      if (prevSeg && (Math.sign(prevSeg.workEnd - prevSeg.workStart) !== direction || Math.abs(seg.workStart - prevSeg.workEnd) > 1e-4)) lastStep = undefined;
      const next = segments[idx + 1];
      const endsAtNewShot = next && Math.abs(next.viewStart - seg.viewEnd) < 1e-6 && Math.abs(next.workStart - seg.workEnd) > 1e-4;
      const v0 = Math.max(seg.viewStart, start);
      const v1 = Math.min(seg.viewEnd, end);
      const w0 = seg.workStart + (v0 - seg.viewStart) * rate;
      const w1 = seg.workStart + (v1 - seg.viewStart) * rate;
      const first = direction > 0 ? Math.ceil(w0 / step - 1e-7) : Math.floor(w0 / step + 1e-7);
      for (let i = first; direction * (i * step - w1) <= 1e-7; i += direction) {
        const workTime = i * step;
        if (i === lastStep || (endsAtNewShot && Math.abs(workTime - seg.workEnd) <= 1e-6)) continue;
        const viewTime = seg.viewStart + (workTime - seg.workStart) / rate;
        if (viewTime < start - 1e-7 || viewTime >= end - 1e-7) continue;
        const offset = (viewTime - start) / duration;
        if ((1 - offset) * width < endInset) break;
        const px = offset * width;
        if (px - lastTickPx < MIN_MAPPED_TICK_PX) continue;
        lastTickPx = px;
        lastStep = i;
        const stamp = clock(workTime);
        const fraction = step < 1 ? (workTime % 1).toFixed(2).slice(1) : "";
        ticks.push(<span key={`${idx}-${i}`} className="ruler-major" style={{ left: `${offset * 100}%` }}>
          {(1 - offset) * width >= labelRoom(stamp + fraction) + endInset && <span>{stamp}{fraction}</span>}
        </span>);
      }
    }
  }
  return <div className="timeline-ruler" aria-hidden="true">{ticks}</div>;
});
