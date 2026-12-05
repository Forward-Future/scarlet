import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { clock } from "../../lib/format";
import { player } from "../../lib/player";
import { Icon } from "../ui/primitives";
import { usePlayerStore } from "../../stores/player";
import { clearCaughtUpNotice, dropCaughtUpFrame, useCaughtUpStore, type CaughtUp } from "../../stores/shownCut";

/** The longest the held picture waits for the new player's own once the video plays. */
const FRAME_WAIT_MS = 4000;
/** How long a quiet status note (timeline updated, Before ↔ After switch) stays over the picture. */
export const MONITOR_NOTICE_MS = 2600;

interface MonitorNotice { id: number; title: string; detail?: string }
let nextNoticeId = 0;
export const useMonitorNoticeStore = create<{ notice?: MonitorNotice }>(() => ({}));

/** Show a brief, quiet explanation pill over the monitor when the view switches (e.g. Before ↔ After). */
export function notifyMonitor(title: string, detail?: string) {
  useMonitorNoticeStore.setState({ notice: { id: ++nextNoticeId, title, detail } });
}

/** Clear any active transient monitor notice (e.g. when switching views or unmounting). */
export function clearMonitorNotice() {
  if (useMonitorNoticeStore.getState().notice) useMonitorNoticeStore.setState({ notice: undefined });
}

/**
 * Edits saved while the video plays wait until it stops, so it plays on without a break. Meanwhile a note on the
 * picture says they're ready. When it stops they come in: the picture it stopped on stays until the new player's own
 * is in, and then fades into it, with a brief note explaining the timeline update.
 */
export function CaughtUpOnMonitor() {
  const caughtUp = useCaughtUpStore(s => s.caughtUp);
  const waiting = useCaughtUpStore(s => s.waiting);
  const monitorNotice = useMonitorNoticeStore(s => s.notice);
  useEffect(() => () => clearMonitorNotice(), []);
  // Wait to announce "Timeline updated" until the held frame has given way to the new player's own picture.
  const caughtUpNotice = !waiting && !caughtUp?.frame && caughtUp?.noticeAt !== undefined ? caughtUp : undefined;
  return <>
    {caughtUp?.frame && <HeldFrame key={`frame ${caughtUp.id}`} caughtUp={caughtUp} />}
    {waiting && <button type="button" className="caught-up-notice" role="status" onClick={() => player.pause()}>
      <Icon name="pause" size={12} /><span className="monitor-pill-text">New edits ready<span> · pause to see them</span></span>
    </button>}
    {!waiting && monitorNotice && <FadingMonitorPill key={`notice-${monitorNotice.id}`} title={monitorNotice.title} detail={monitorNotice.detail}
      onDone={() => {
        if (useMonitorNoticeStore.getState().notice?.id === monitorNotice.id) useMonitorNoticeStore.setState({ notice: undefined });
      }} />}
    {!waiting && !monitorNotice && caughtUpNotice && <FadingMonitorPill key={`caught-${caughtUpNotice.id}`}
      title="Timeline updated"
      detail={caughtUpNotice.fromTime !== undefined && Math.abs(caughtUpNotice.time - caughtUpNotice.fromTime) >= 0.5
        ? `now at ${clock(caughtUpNotice.time)}`
        : "new edits applied"}
      onDone={() => clearCaughtUpNotice(caughtUpNotice.id)} />}
  </>;
}

function FadingMonitorPill({ title, detail, onDone }: { title: string; detail?: string; onDone(): void }) {
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    setLeaving(false);
    const fade = setTimeout(() => setLeaving(true), MONITOR_NOTICE_MS - 200);
    const done = setTimeout(onDone, MONITOR_NOTICE_MS);
    return () => { clearTimeout(fade); clearTimeout(done); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="monitor-status-notice" role="status" data-leaving={leaving || undefined}>
    <Icon name="check" size={12} /><span className="monitor-pill-text">{title}{detail && <span> · {detail}</span>}</span>
  </div>;
}

function HeldFrame({ caughtUp }: { caughtUp: CaughtUp }) {
  const host = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState(false);
  const { id, frame } = caughtUp;
  useEffect(() => {
    const canvas = frame!.canvas;
    host.current?.append(canvas);
    const opened = performance.now();
    let playedAt: number | undefined;
    // The held picture is the footage at the playhead, so it stays until the new player has its own picture there: a
    // video attached with a frame decoded where it stands. The one that played can stay attached when nothing about what
    // it plays changed, and then its own picture is right as it is. A player that loads nothing until Play keeps the held
    // picture until then. A scrub or a skip moves away from it.
    const check = setInterval(() => {
      const el = player.element();
      const { time, playing } = usePlayerStore.getState();
      if (playing) playedAt ??= performance.now();
      const ready = !!el && el.readyState >= 2 && !el.seeking && (el !== frame!.video || performance.now() - opened > 150);
      const moved = Math.abs(time - caughtUp.time) > 1e-3 && !playing;
      const stuck = playedAt !== undefined && performance.now() - playedAt > FRAME_WAIT_MS;
      if (ready || moved || stuck) { clearInterval(check); setLeaving(true); }
    }, 50);
    return () => { clearInterval(check); canvas.remove(); };
  }, [frame]); // eslint-disable-line react-hooks/exhaustive-deps
  // Once faded, it goes; also where no transition runs, as with motion reduced.
  useEffect(() => {
    if (!leaving) return;
    const gone = setTimeout(() => dropCaughtUpFrame(id), 250);
    return () => clearTimeout(gone);
  }, [leaving, id]);
  return <div ref={host} className="caught-up-frame" data-leaving={leaving || undefined} aria-hidden />;
}
