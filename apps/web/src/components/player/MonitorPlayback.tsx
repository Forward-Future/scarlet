import type { ReactNode } from "react";
import { clock, playbackClock } from "../../lib/format";
import { blurOnPointerClick } from "../../lib/hotkeys";
import { displayClockParts, formatDisplayTime, type TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { usePlayerStore } from "../../stores/player";
import { PlayPauseIcon } from "../ui/MovingIcon";
import { DimMs, Spinner } from "../ui/primitives";

export function PlaybackTime({ time, end }: { time: number; end: number }) {
  return <><strong><DimMs text={playbackClock(time)} /></strong> / <DimMs text={playbackClock(end)} /></>;
}

/** `coarse` shows whole seconds (1:05 / 3:20); the timeline still gives the exact time where the pointer is. */
export function PlayerTime({ end, coarse = false, displayClock }: { end: number; coarse?: boolean; displayClock?: TimelineDisplayClock }) {
  const shown = usePlayerStore(s => {
    const at = end > 0 ? Math.min(s.time, end) : s.time;
    if (displayClock) {
      if (coarse) {
        const parts = displayClockParts(at, end, 0, displayClock);
        return `${parts.main}\n${parts.cutOffset ?? ""}\n${parts.total}`;
      }
      return `${formatDisplayTime(at, displayClock)}\n\n${playbackClock(displayClock.duration)}`;
    }
    return coarse ? `${clock(Math.floor(at + 1e-6))}\n\n${clock(end)}` : `${playbackClock(at)}\n\n${playbackClock(end)}`;
  });
  const [main, cutOffset, total] = shown.split("\n");
  if (coarse) return <><strong>{main}</strong>{cutOffset && <span> {cutOffset}</span>} / {total}</>;
  return <><strong><DimMs text={main!} /></strong> / <DimMs text={total!} /></>;
}

/**
 * `loading`: the picture isn't in yet. The button turns in place of its icon, and still plays and pauses. It is the one
 * sign that the picture loads, so the controls are marked to stay on screen meanwhile, wherever the pointer is.
 */
export function MonitorPlayback({ playing, playable, loading = false, playLabel = "Play", sourceLabel, onToggle, children }: {
  playing: boolean; playable: boolean; loading?: boolean; playLabel?: string; sourceLabel?: ReactNode; onToggle(): void; children?: ReactNode;
}) {
  return <div className="monitor-playback" data-loading={loading || undefined}>
    <button type="button" className="btn-icon" aria-label={playing ? "Pause" : playLabel} title={playing ? "Pause" : playLabel} disabled={!playable} onClick={e => { blurOnPointerClick(e); onToggle(); }}>
      {loading ? <Spinner /> : <PlayPauseIcon playing={playing} />}
    </button>
    {loading && <span role="status" className="sr-only">Loading this moment…</span>}
    {sourceLabel}
    <span className="monitor-clock">{children}</span>
  </div>;
}
