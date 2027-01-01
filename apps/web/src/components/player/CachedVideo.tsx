import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useUiStore } from "../../stores/ui";
import { activeDevice, loggedFetch } from "../../lib/client";
import { player } from "../../lib/player";
import { isFastStreamSwapping, isPreparedPreview } from "../../lib/fastFileStream";
import { logId, logPlayRefusal, playbackLog } from "../../lib/playbackLog";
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

// WebKit can report playing after a quick pause and resume, then freeze with the entire
// file buffered. A seek to the same time doesn't release it. Restart the decoder in place,
// without seeking, changing the review range, or polling through the rest of the video.
function watchFileStart(el: HTMLVideoElement) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retriedSeek: number | undefined;
  const cancel = () => clearTimeout(timer);
  const ready = () => player.ownsPlayhead(el) && !isFastStreamSwapping(el) &&
    (!el.currentSrc.startsWith("blob:") || isPreparedPreview(el)) &&
    !document.hidden && !el.paused && !el.ended &&
    !el.seeking && !el.error && el.readyState >= 3 && el.playbackRate > 0 && el.currentTime < el.duration;
  const check = () => {
    cancel();
    const { seeks } = usePlayerStore.getState();
    if (!ready() || retriedSeek === seeks) return;
    // A stuck clock can advance briefly before freezing. Sample after it settles, and
    // give healthy starts (sometimes most of a second) time to show the next frame.
    timer = setTimeout(() => {
      const start = el.currentTime;
      timer = setTimeout(() => {
        if (!ready() || usePlayerStore.getState().seeks !== seeks || Math.abs(el.currentTime - start) >= 0.001) return;
        retriedSeek = seeks;
        playbackLog("file restart", { el: logId(el), at: el.currentTime });
        el.pause();
        void el.play().catch(error => logPlayRefusal(el, "monitor-resume", error));
      }, 750);
    }, 250);
  };
  const reset = () => { cancel(); retriedSeek = undefined; };
  // Our own queued pause arrives after play. Only a real stop should allow another retry.
  const pause = () => { if (el.paused) reset(); };
  const events: [keyof HTMLMediaElementEventMap, () => void][] = [
    ["playing", check], ["seeked", check], ["seeking", cancel], ["pause", pause],
    ["waiting", cancel], ["emptied", reset], ["ended", reset],
  ];
  for (const [name, fn] of events) el.addEventListener(name, fn);
  document.addEventListener("visibilitychange", check);
  check(); // An already playing file can become visible without another media event.
  return () => {
    cancel();
    document.removeEventListener("visibilitychange", check);
    for (const [name, fn] of events) el.removeEventListener(name, fn);
  };
}

/** The completed preview uses one seekable local file and the same timeline clock. */
export function CachedVideo({ url, preview = false, label, hidden, active, autoPlay, joins, parkedAt, fps = 30, windowed, frameAspect, onHdrFallback, onGone }: { preview?: boolean; onHdrFallback?: (reason: "slow" | "error") => void; url: string; label: string; hidden: boolean; active: boolean; autoPlay: boolean; joins?: JoinClock; parkedAt?: number; fps?: number; frameAspect?: number;
  windowed?: { file: CutPlaybackWindow; duration: number; outOfRange(time: number, playing: boolean): void };
  /** The file was cleared from the disk, so no Retry can open it: play on from `time` some other way. */
  onGone?(time: number, playing: boolean): void }) {
  const video = useRef<HTMLVideoElement>(null);
  // Removing a video from the document can leave its file loading until garbage
  // collection. Release detached players after the transport and stream cleanup.
  useEffect(() => {
    const el = video.current;
    return () => {
      if (!el || el.isConnected || !el.hasAttribute("src")) return;
      el.removeAttribute("src");
      el.load();
    };
  }, []);
  useEffect(() => {
    if (onHdrFallback && active && !hidden) return watchHdrPlayback(video.current!, () => onHdrFallback("slow"));
  }, [onHdrFallback, active, hidden]);
  const outside = useRef(windowed?.outOfRange);
  outside.current = windowed?.outOfRange;
  const gone = useRef(onGone);
  gone.current = onGone;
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
  const [failed, setFailed] = useState<boolean | "offline">(false);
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
      if (active && !hidden) {
        const play = !!resume.current;
        resume.current = false;
        player.reloadFile(el, play);
        return;
      }
    } else setReparked(n => n + 1);
    el.load();
  };
  const recover = (el: HTMLVideoElement) => {
    // During an outage WebKit reports an unsupported file even for a healthy preview.
    // Keep the same file and playhead until the connection returns, without spending decoder retries.
    if (activeDevice && useUiStore.getState().wsStatus !== "open") {
      setFailed("offline");
      return;
    }
    if (onHdrFallback && (el.error?.code === 3 || el.error?.code === 4 || reloaded.current.length >= RELOADS)) {
      onHdrFallback("error");
      return;
    }
    const now = performance.now();
    reloaded.current = reloaded.current.filter(time => now - time < RELOAD_WINDOW_MS);
    if (reloaded.current.length >= RELOADS) { void giveUp(el); return; }
    reloaded.current.push(now);
    loadAgain(el, "error");
  };
  // A clean-up can clear a version's file after its address was handed out. The element says only that it failed, so the
  // engine is asked, by a player that has something to play instead.
  const giveUp = async (el: HTMLVideoElement) => {
    if (!gone.current) { setFailed(true); return; }
    const playing = () => player.ownsPlayhead(el) && player.isPlaying();
    const was = playing();
    const cleared = await loggedFetch(url, { method: "HEAD", cache: "no-store" }).then(r => r.status === 404, () => false);
    if (video.current !== el) return;
    if (!cleared || !gone.current) { setFailed(true); return; }
    const { time, seeks } = usePlayerStore.getState();
    gone.current(reloadAt.current?.seeks === seeks ? reloadAt.current.time : time, was || playing());
  };
  useEffect(() => {
    if (!failed) return;
    const onReconnected = () => {
      const el = video.current;
      if (!el) return;
      reloaded.current = [];
      setFailed(false);
      loadAgain(el, "retry");
    };
    if (failed === "offline") {
      // The socket can reopen between the video error and this effect.
      if (useUiStore.getState().wsStatus === "open") return onReconnected();
      return useUiStore.subscribe((now, before) => {
        if (now.wsStatus === "open" && before.wsStatus !== "open") onReconnected();
      });
    }
    window.addEventListener("scarlet:reconnected", onReconnected);
    return () => window.removeEventListener("scarlet:reconnected", onReconnected);
  }, [failed, active, hidden, parkedAt]);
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
  useLayoutEffect(() => {
    if (active && !hidden && parkedAt === undefined) return watchFileStart(video.current!);
  }, [active, hidden, parkedAt, url]);
  useLayoutEffect(() => player.setJoins(video.current, joins), [joins, parkedAt]);
  return <div hidden={hidden} className="absolute inset-0">
    <FramedVideo ref={video} src={url} data-picture-failed={!!failed || undefined} preview={preview} parked={parkedAt !== undefined} frameAspect={frameAspect} aria-label={label} preload={parkedAt === undefined ? "metadata" : "auto"} playsInline
      onClick={() => player.toggle()} onError={e => recover(e.currentTarget)} onPause={() => { resume.current = false; }}
      onEnded={e => {
        if (parkedAt === undefined && end !== undefined && duration !== undefined && player.endOfWindow(e.currentTarget, end) && end < duration - 0.5 / fps)
          outside.current?.(end, true);
      }}
      onLoadedMetadata={e => {
        if (parkedAt !== undefined) return;
        const ownsPlayhead = player.ownsPlayhead(e.currentTarget);
        if (reloadAt.current && (!active || hidden) && ownsPlayhead) player.pause();
        const saved = usePlayerStore.getState();
        // Ignore a failed decoder's jump to zero, but honor a newer seek while the file reopens.
        const time = reloadAt.current?.seeks === saved.seeks ? reloadAt.current.time : saved.time;
        reloadAt.current = undefined;
        // The transport's pending Play also reads this clock when metadata arrives.
        if (ownsPlayhead && time !== saved.time) saved.setTime(time);
        e.currentTarget.currentTime = Math.max(0, Math.min(player.elementTime(time), e.currentTarget.duration));
        e.currentTarget.playbackRate = saved.shuttleRate > 0 ? saved.shuttleRate : saved.rate;
        if (ownsPlayhead && active && !hidden && resume.current) player.play();
        resume.current = false;
      }} />
    {failed && <button className="absolute inset-0 m-auto h-fit w-fit btn-ghost" onClick={() => { setFailed(false); reloaded.current = []; if (video.current) loadAgain(video.current, "retry"); }}>Retry</button>}
  </div>;
}
