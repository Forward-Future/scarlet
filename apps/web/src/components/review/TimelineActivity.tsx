import { useEffect, useState, type CSSProperties } from "react";
import type { TimeRange } from "@scarlet/timeline";
import "./TimelineActivity.css";

export type TimelineCue = TimeRange & {
  id: string;
  kind: "working" | "edit" | "cut";
  /** When the edit reached this timeline, in milliseconds. A cut's start is its new join. */
  landedAt?: number;
};

export const TIMELINE_LANDING_MS = 2700;
const MIN_BRACKET_PX = 10;

/** A shared stretch of work gets one bracket. A landing can light up part of it independently. */
function visibleCues(cues: readonly TimelineCue[], view: TimeRange) {
  const working: TimelineCue[] = [];
  const landed = new Map<string, TimelineCue>();
  for (const cue of cues) {
    const { start, end, kind } = cue;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const point = kind === "cut" || start === end;
    if (point ? start < view.start || start > view.end : end <= view.start || start >= view.end) continue;
    if (kind === "working") working.push(cue);
    else {
      const spot = kind === "cut" ? `cut-${start}` : `${start}-${end}`;
      const other = landed.get(spot);
      if (!other || (cue.landedAt ?? 0) > (other.landedAt ?? 0)) landed.set(spot, cue);
    }
  }
  const merged: TimelineCue[] = [];
  for (const cue of working.sort((a, b) => a.start - b.start)) {
    const prev = merged.at(-1);
    if (prev && cue.start <= prev.end) prev.end = Math.max(prev.end, cue.end);
    else merged.push({ ...cue });
  }
  return [...merged, ...landed.values()];
}

export function TimelineActivity({ cues, view, trackWidth, interacting }: {
  cues: readonly TimelineCue[];
  view: TimeRange;
  trackWidth: number;
  interacting?: boolean;
}) {
  if (interacting || !cues.length || !(trackWidth > 0) || !(view.end > view.start)) return null;
  const visible = visibleCues(cues, view);
  if (!visible.length) return null;
  return <div className="timeline-activity" aria-hidden="true">
    {visible.map(cue => <Cue key={`${cue.kind}/${cue.id}/${cue.landedAt ?? ""}`} cue={cue} view={view} trackWidth={trackWidth} />)}
  </div>;
}

function Cue({ cue, view, trackWidth }: { cue: TimelineCue; view: TimeRange; trackWidth: number }) {
  // Keep this offset fixed as the view moves. If a gesture hid the cue, pick up only the time remaining.
  const [age] = useState(() => cue.landedAt === undefined ? 0 : Math.max(0, Date.now() - cue.landedAt));
  const [expired, setExpired] = useState(age >= TIMELINE_LANDING_MS);
  const { kind, start, end } = cue;
  useEffect(() => {
    if (kind === "working" || expired) return;
    // Static cues have the same lifetime when motion is reduced.
    const timer = window.setTimeout(() => setExpired(true), TIMELINE_LANDING_MS - age);
    return () => window.clearTimeout(timer);
  }, [kind, age, expired]);
  if (expired) return null;

  // Enlarge only the painted bracket. The removed footage still closes at its original join.
  const scale = trackWidth / (view.end - view.start);
  const x = (Math.max(start, view.start) - view.start) * scale;
  const extent = (Math.min(end, view.end) - Math.max(start, view.start)) * scale;
  const unknownCut = kind === "cut" && start === end;
  const width = Math.min(trackWidth, unknownCut ? 24 : Math.max(MIN_BRACKET_PX, extent));
  const centered = unknownCut ? x : x - (width - extent) / 2;
  const left = Math.max(0, Math.min(trackWidth - width, centered));
  return <i data-cue={kind} data-open-start={start < view.start || undefined} data-open-end={end > view.end || undefined}
    style={{
      left, width,
      "--cue-join": `${x - left}px`,
      "--cue-delay": `${-age}ms`,
      "--cue-life": `${TIMELINE_LANDING_MS}ms`,
    } as CSSProperties} />;
}
