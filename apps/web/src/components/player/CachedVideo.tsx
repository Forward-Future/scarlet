import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { player } from "../../lib/player";
import { logId, playbackLog } from "../../lib/playbackLog";
import { usePlayerStore } from "../../stores/player";
import type { JoinClock } from "../../lib/joinClock";
import { parkVideo } from "./parkVideo";
import { FramedVideo } from "./FramedVideo";
import type { CutPlaybackWindow } from "../review/usePrepareNextCut";

/** How many times a file that failed is loaded again by itself, within `RELOAD_WINDOW_MS`, before Retry is offered. */
const RELOADS = 2;
const RELOAD_WINDOW_MS = 30_000;

/** Require two consecutive poor intervals at normal speed. Seeking and background throttling don't count. */
export function watchHdrPlayback(video: HTMLVideoElement, fallback: () => void) {
  if (!video.getVideoPlaybackQuality) return;
  let last: VideoPlaybackQuality | undefined;
  let poor = 0;
  const reset = () => { last = undefined; poor = 0; };
  const timer = setInterval(() => {
    if (document.hidden || video.paused || video.seeking || video.playbackRate !== 1) { reset(); return; }
    const current = video.getVideoPlaybackQuality();
    if (last) {
      const frames = current.totalVideoFrames - last.totalVideoFrames;
      const drops = current.droppedVideoFrames - last.droppedVideoFrames;
      poor = frames >= 12 && drops / frames >= 0.15 ? poor + 1 : 0;
      if (poor >= 2) { clearInterval(timer); fallback(); }
    }
    last = current;
  }, 2000);
  const events = ["pause", "seeking", "ratechange"];
  for (const event of events) video.addEventListener(event, reset);
  document.addEventListener("visibilitychange", reset);
  return () => {
    clearInterval(timer);
    for (const event of events) video.removeEventListener(event, reset);
    document.removeEventListener("visibilitychange", reset);
  };
}

/** The completed preview uses one seekable local file and the same timeline clock. */
export function CachedVideo({ url, label, hidden, active, autoPlay, joins, parkedAt, fps = 30, windowed, frameAspect, onHdrFallback }: { onHdrFallback?: (reason: "slow" | "error") => void; url: string; label: string; hidden: boolean; active: boolean; autoPlay: boolean; joins?: JoinClock; parkedAt?: number; fps?: number; frameAspect?: number;
  windowed?: { file: CutPlaybackWindow; duration: number; outOfRange(time: number, playing: boolean): void } }) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (onHdrFallback && active && !hidden) return watchHdrPlayback(video.current!, () => onHdrFallback("slow"));
  }, [onHdrFallback, active, hidden]);
  const outside = useRef(windowed?.outOfRange);
  outside.current = windowed?.outOfRange;
  const leavingAt = useRef<number>(undefined);
  const start = windowed?.file.start ?? 0;
  const end = windowed?.file.end;
  const duration = windowed?.duration;
  const parkedFrame = useRef<number>(undefined);
  const wasActive = useRef(false);
  // Playback carries over from the player this one replaces, unless the editor pauses before the file opens.
  // A pause shows on that player's video at once, but the store only hears of it from the video's own event, a
  // moment later. Paused just as this player takes over, the store alone still says playing, and the file would
  // play by itself.
  const resume = useRef<boolean>(undefined);
  const outgoing = player.element();
  resume.current ??= autoPlay || (outgoing ? !outgoing.paused && !outgoing.ended : usePlayerStore.getState().playing);
  const [failed, setFailed] = useState(false);
  // A read that fails during a seek leaves the element unable to seek or play again until its file is loaded anew.
  // WebView2 does that on a quick scrub ("demuxer seek failed"), and the editor then waited on a player that would
  // never answer (2026-11-29). The file is fine, so it is loaded again where the editor was; Retry is for one that
  // keeps failing.
  const reloaded = useRef<number[]>([]);
  const reloadAt = useRef<{ time: number; seeks: number }>(undefined);
  const [reparked, setReparked] = useState(0);
  const loadAgain = (el: HTMLVideoElement, by: "error" | "retry") => {
    playbackLog("file reload", { el: logId(el), by, code: el.error?.code, at: usePlayerStore.getState().time, parked: parkedAt !== undefined || undefined });
    if (parkedAt === undefined) {
      const { time, seeks } = usePlayerStore.getState();
      if (reloadAt.current?.seeks !== seeks) reloadAt.current = { time, seeks };
      resume.current = resume.current || (!el.paused && !el.ended);
    } else setReparked(n => n + 1);
    el.load();
  };
  const recover = (el: HTMLVideoElement) => {
    if (onHdrFallback && (el.error?.code === 3 || el.error?.code === 4 || reloaded.current.length >= RELOADS)) {
      onHdrFallback("error");
      return;
    }
    const now = performance.now();
    reloaded.current = reloaded.current.filter(time => now - time < RELOAD_WINDOW_MS);
    if (reloaded.current.length >= RELOADS) { setFailed(true); return; }
    reloaded.current.push(now);
    loadAgain(el, "error");
  };
  useLayoutEffect(() => {
    const el = video.current!;
    if (parkedAt !== undefined) {
      parkedFrame.current = parkedAt;
      resume.current = false;
      const outgoing = wasActive.current;
      wasActive.current = false;
      return parkVideo(el, Math.max(0, parkedAt - start), fps, time => { el.currentTime = Math.min(time, el.duration); }, outgoing ? player.element : undefined);
    }
    player.attach(el, end === undefined ? undefined : {
      offset: start, duration, prepare() {},
      seek(time) {
        if (time >= start - 1e-6 && time <= end + 1e-6) return;
        leavingAt.current = time;
        outside.current?.(time, !el.paused);
        return true;
      },
    }, parkedFrame.current);
    wasActive.current = true;
    parkedFrame.current = undefined;
    return () => {
      // A listen or a completed scrub can call play immediately after an out-of-window seek.
      if (leavingAt.current !== undefined) outside.current?.(leavingAt.current, !el.paused);
      leavingAt.current = undefined;
      if (player.element() === el) player.detach();
      if (!el.paused) el.pause();
    };
  }, [parkedAt, fps, start, end, duration, reparked]);
  useLayoutEffect(() => player.setJoins(video.current, joins), [joins, parkedAt]);
  return <div hidden={hidden} className="absolute inset-0">
    <FramedVideo ref={video} src={url} parked={parkedAt !== undefined} frameAspect={frameAspect} aria-label={label} preload={parkedAt === undefined ? "metadata" : "auto"} playsInline
      onClick={() => player.toggle()} onError={e => recover(e.currentTarget)} onPause={() => { resume.current = false; }}
      onEnded={e => {
        if (parkedAt === undefined && end !== undefined && duration !== undefined && player.endOfWindow(e.currentTarget, end) && end < duration - 0.5 / fps)
          outside.current?.(end, true);
      }}
      onLoadedMetadata={e => {
        if (parkedAt !== undefined) return;
        const saved = usePlayerStore.getState();
        // Ignore a failed decoder's jump to zero, but honor a newer seek while the file reopens.
        const time = reloadAt.current?.seeks === saved.seeks ? reloadAt.current.time : saved.time;
        reloadAt.current = undefined;
        e.currentTarget.currentTime = Math.max(0, Math.min(player.mediaTime(time) - start, e.currentTarget.duration));
        e.currentTarget.playbackRate = saved.rate;
        if (active && !hidden && resume.current) player.play();
        resume.current = false;
      }} />
    {failed && <button className="absolute inset-0 m-auto h-fit w-fit btn-ghost" onClick={() => { setFailed(false); reloaded.current = []; if (video.current) loadAgain(video.current, "retry"); }}>Retry</button>}
  </div>;
}
