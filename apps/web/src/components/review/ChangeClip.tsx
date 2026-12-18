import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { ScarletApiError, type Render } from "@scarlet/shared";
import { firstIndex, planPlaybackSegments, type Change, type TimeRange, type Timeline } from "@scarlet/timeline";
import { api, errorMessage, IS_MOCK } from "../../lib/client";
import { openCutStream, playbackLoader } from "../../lib/cutStream";
import { isFastStreamSwapping, notifyFastStreamPause, notifyFastStreamPlay, notifyFastStreamSeek } from "../../lib/fastFileStream";
import { aggregatePlaybackProgress, subscribePlaybackProgress } from "../../lib/playbackProgress";
import { player } from "../../lib/player";
import { logPlayRefusal, playbackLog } from "../../lib/playbackLog";
import { isComposing, useHotkeys } from "../../lib/hotkeys";
import { matchesShortcut } from "../../stores/shortcuts";
import { selectRender, useProjectStore } from "../../stores/project";
import { usePlayerStore } from "../../stores/player";
import { MonitorLoadCard } from "../player/MonitorLoadOverlay";
import { MonitorPlayback, PlaybackTime } from "../player/MonitorPlayback";
import { FramedVideo } from "../player/FramedVideo";
import { ReportLink } from "../shell/ReportLink";

const REVIEW_WINDOW_SECONDS = 10;

export function comparisonSides(pair: Change["renders"][number] | undefined, allowSource: boolean) {
  const hasBefore = pair?.beforeRange ? pair.beforeRange.end > pair.beforeRange.start : !!pair?.before;
  const hasAfter = !!pair?.after || !!(pair?.beforeRange && pair.range.end > pair.range.start);
  const sourceBefore = allowSource && !hasBefore && hasAfter;
  return { canShowBefore: hasBefore || sourceBefore, hasAfter, sourceBefore };
}

function Overlay({ render, label, loading, error, retry }: {
  render?: Render; label: string; loading: boolean; error?: string; retry?(): void;
}) {
  if (render?.state === "done") return null;
  if (!render && !loading && !error) {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 text-[12px] text-center p-4">
        <span className="text-muted">The {label.toLowerCase()} clip isn't rendered.</span>
      </div>
    );
  }
  if (error || render?.state === "failed" || render?.state === "cancelled") {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 text-[12px] text-center p-4">
        <span className="text-bad font-medium">The {label.toLowerCase()} clip failed to render</span>
        <span className="text-muted max-w-sm [overflow-wrap:anywhere]">{error ?? render?.error}</span>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {retry && <button className="btn-ghost" onClick={retry}>Retry</button>}
          <ReportLink about={`The ${label.toLowerCase()} clip failed to render${(error ?? render?.error) ? `: ${error ?? render?.error}` : ""}`} />
        </div>
      </div>
    );
  }
  return (
    <div className="monitor-load" data-active="true" data-stage="rendering">
      <div className="monitor-load-scrim" aria-hidden="true" />
      <MonitorLoadCard label="Rendering" fraction={render && render.progress > 0 ? render.progress : undefined} />
    </div>
  );
}

export interface ComparisonPanePlayback {
  position(): { elapsed: number; playing: boolean };
  /** Play from where the clip is, as soon as its section is in. */
  play(): void;
  pause(): void;
  /** Move to `offset` seconds from the clip's start, playing or paused as it was. */
  seek(offset: number): void;
  /**
   * Pause for a drag on a timeline. `carryOn` goes on as it was, once the drag ends. `playing` says whether that is
   * playing, for a drag that ends where this clip has nothing to show.
   */
  scrub(): { playing: boolean; carryOn(): void };
}

/**
 * The footage as it was before an edit: `audition` is the passage in the earlier version, played once in the
 * monitor. A long passage streams from `previewTimeline`; a short one plays as one rendered clip.
 */
export function ChangeClip({ change, active = true, loading, clock: pageClock, previewTimeline, playbackRef, onElapsed, audition }: {
  change: Change;
  active?: boolean;
  /** The monitor's picture is still loading: this clip's play button shows it. */
  loading?: boolean;
  /** The page's clock, shown beside the play button in place of this clip's own when the page's playhead goes with the clip. */
  clock?: ReactNode;
  /** Where the clip is, in seconds from its start: whenever it moves, and on every frame while it plays. */
  onElapsed?(elapsed: number): void;
  previewTimeline: Timeline;
  playbackRef?: Ref<ComparisonPanePlayback>;
  audition: TimeRange & { beforeVersion: string };
}) {
  const current = useProjectStore((s) => s.current);
  const requestRender = useProjectStore((s) => s.requestRender);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; render?: Render; error?: string }>();
  const video = useRef<HTMLVideoElement | null>(null);
  const rate = usePlayerStore(s => s.rate);
  const wantPlay = useRef(true);
  const [elapsed, setElapsed] = useState(0);
  const cursor = useRef(elapsed);
  const [playing, setPlaying] = useState(false);
  const [hasVideo, setHasVideo] = useState(false);
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    if (!el) video.current?.pause();
    video.current = el;
    setHasVideo(!!el);
    setPlaying(!!el && !el.paused);
  }, []);
  useLayoutEffect(() => { if (video.current) video.current.playbackRate = rate; }, [rate, hasVideo]);
  const version = audition.beforeVersion;
  const rangeStart = audition.start;
  const length = Math.max(0, audition.end - rangeStart);
  const frame = 1 / (current?.project.settings.fps || 30);
  const lastFrame = Math.max(0, length - frame);
  const offset = Math.min(elapsed, lastFrame);
  const rangeEnd = rangeStart + length;
  const streamKey = JSON.stringify([change.projectId, version, rangeStart, rangeEnd, current?.renderSettingsRevision]);
  useLayoutEffect(() => {
    cursor.current = Math.min(cursor.current, lastFrame);
    setElapsed(cursor.current);
  }, [lastFrame]);
  const [failedStream, setFailedStream] = useState<string>();
  const streamTimeline = length > REVIEW_WINDOW_SECONDS && !IS_MOCK && streamKey !== failedStream ? previewTimeline : undefined;
  const settings = current?.project.settings;
  // From the frame rate alone, so a project update that leaves it as it was doesn't reopen the stream.
  const streamRanges = useMemo(() => {
    if (!streamTimeline || !settings) return;
    try { return planPlaybackSegments({ settings }, streamTimeline); }
    catch { return undefined; } // A legacy version outside the playback budget can still be reviewed in a short window.
  }, [streamTimeline, settings?.fps]); // eslint-disable-line react-hooks/exhaustive-deps
  const streaming = !!streamRanges?.length;
  const stream = useRef<ReturnType<typeof openCutStream> | null>(null);
  const [buffering, setBuffering] = useState(false);
  useLayoutEffect(() => {
    const el = video.current;
    if (!active || !el || !streamRanges?.length) return;
    setBuffering(true);
    try {
      stream.current = openCutStream(el, streamRanges, rangeStart + cursor.current, playbackLoader(change.projectId, version),
        () => setFailedStream(streamKey), { start: rangeStart, end: rangeEnd });
    } catch (reason) {
      // A stream logs its own failures. One that couldn't open has no stream to say so.
      playbackLog("stream open-failed", { version, sections: streamRanges.length, error: String(reason) });
      setFailedStream(streamKey);
    }
    return () => { stream.current?.dispose(); stream.current = null; };
  }, [active, streamRanges, rangeStart, rangeEnd, change.projectId, version, streamKey]);
  const key = JSON.stringify([streamKey, attempt]);
  const loaded = result?.key === key ? result : undefined;
  const render = selectRender(current, loaded?.render?.id) ?? loaded?.render;

  useEffect(() => {
    if (!active || streaming || rangeEnd <= rangeStart) return;
    const client = api;
    const owner = crypto.randomUUID();
    let selected = true, owned: string | undefined;
    const release = (id: string) => { void client.releaseRender(id, owner).catch(() => {}); };
    // Closing Before can beat the engine's response. Release only this reader in either order.
    setResult(previous => previous?.key === key && previous.render?.state === "done" ? previous : undefined);
    const body = { kind: "segment", quality: "preview", version, range: { start: rangeStart, end: rangeEnd } } as const;
    let supportsOwner = true;
    requestRender({ ...body, owner }).catch(error => {
      // An older linked computer only accepts owners on full previews and exports.
      if (!selected || client !== api || !(error instanceof ScarletApiError) || error.code !== "invalid_owner") throw error;
      supportsOwner = false;
      return requestRender(body);
    }).then(
      render => {
        if (supportsOwner && (render.state === "queued" || render.state === "running")) {
          if (!selected) { release(render.id); return; }
          owned = render.id;
        }
        if (selected) setResult({ key, render });
      },
      error => { if (selected) setResult({ key, error: errorMessage(error) }); },
    );
    return () => { selected = false; if (owned) release(owned); };
  }, [active, streaming, rangeStart, rangeEnd, version, key, requestRender]);
  const src = render?.state === "done" ? api.renderFileUrl(render.id) : undefined;

  function move(next: number) {
    cursor.current = Math.min(lastFrame, Math.max(0, next));
    setElapsed(cursor.current);
  }
  function seek(at: number) {
    move(at - rangeStart);
    if (streaming) {
      const target = rangeStart + cursor.current;
      stream.current?.seek(target);
      if (video.current && video.current.readyState >= 1) video.current.currentTime = target;
      return;
    }
    const local = cursor.current;
    if (video.current && local >= 0 && local < rangeEnd - rangeStart) {
      notifyFastStreamSeek(video.current, local);
      if (video.current.readyState >= 1 && !isFastStreamSwapping(video.current)) video.current.currentTime = local;
    }
  }
  function play(el: HTMLVideoElement) {
    if (isFastStreamSwapping(el)) {
      notifyFastStreamPlay(el);
      setPlaying(true);
      return;
    }
    void el.play().catch(error => {
      logPlayRefusal(el, "comparison", error);
      if (video.current !== el || !el.paused) return;
      wantPlay.current = false;
      setPlaying(false);
    });
  }
  function hold() {
    // A listen that played to its end and stopped there was still being played: the editor didn't pause it, so it
    // plays from the point they pick, as the player does.
    const el = video.current;
    const resume = el && !isFastStreamSwapping(el) && !el.paused ? true : wantPlay.current;
    wantPlay.current = false;
    if (el) {
      notifyFastStreamPause(el);
      el.pause();
    }
    return { playing: resume, carryOn() {
      stream.current?.finishSeek();
      if (resume) {
        wantPlay.current = true;
        if (video.current) play(video.current);
      }
    } };
  }
  function toggle() {
    const el = video.current;
    if (!el || !active) return;
    const pausedNow = isFastStreamSwapping(el) ? !wantPlay.current : el.paused;
    wantPlay.current = pausedNow;
    if (pausedNow) {
      if (cursor.current >= lastFrame) seek(rangeStart);
      play(el);
    } else {
      notifyFastStreamPause(el);
      el.pause();
      if (isFastStreamSwapping(el)) setPlaying(false);
      player.resetRateOnPause();
    }
  }
  function position() {
    const el = video.current;
    const ready = !!el && !isFastStreamSwapping(el) && el.readyState >= 1;
    const at = ready
      ? (stream.current?.sourceTime() ?? el.currentTime) + (streaming ? -rangeStart : 0)
      : cursor.current;
    const resume = ready ? !el.paused && !el.ended : wantPlay.current;
    return { elapsed: Math.min(at, lastFrame), playing: resume };
  }
  // A playhead that goes with this clip hears where it is whenever it moves. While it plays that is every frame: the
  // video reports its own time only a few times a second, and the playhead would move in steps.
  useLayoutEffect(() => { onElapsed?.(offset); }, [offset, onElapsed]);
  const where = useRef(position);
  where.current = position;
  useEffect(() => {
    if (!onElapsed || !playing) return;
    let frame = requestAnimationFrame(function tick() {
      onElapsed(where.current().elapsed);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [onElapsed, playing]);
  useImperativeHandle(playbackRef, () => ({
    position,
    play() {
      wantPlay.current = true;
      if (video.current) play(video.current);
    },
    pause() {
      wantPlay.current = false;
      if (video.current) {
        notifyFastStreamPause(video.current);
        video.current.pause();
      }
    },
    seek(offset) { seek(rangeStart + offset); },
    scrub: hold,
  }));

  useEffect(() => {
    if (active) return;
    if (video.current) {
      notifyFastStreamPause(video.current);
      video.current.pause();
    }
    wantPlay.current = false;
  }, [active]);

  // Playback keys act on the Before clip while it is on screen: a changed play key, and K and L from the J/K/L preset.
  useHotkeys(e => {
    if (!active || isComposing(e)) return;
    if (matchesShortcut(e, "playPause")) {
      e.preventDefault();
      if (!e.repeat) toggle();
    } else if (matchesShortcut(e, "shuttleStop")) {
      e.preventDefault();
      if (!e.repeat) {
        wantPlay.current = false;
        if (video.current) {
          notifyFastStreamPause(video.current);
          video.current.pause();
        }
        player.resetRateOnPause();
      }
    } else if (matchesShortcut(e, "shuttleForward")) {
      e.preventDefault();
      if (!e.repeat && video.current?.paused) toggle();
    }
  }, undefined, video);

  const streamWaiting = streaming && active && buffering;
  const [, setProgressTick] = useState(0);
  useEffect(() => {
    if (!streamWaiting) return;
    return subscribePlaybackProgress(change.projectId, version, () => setProgressTick(n => n + 1));
  }, [streamWaiting, change.projectId, version]);
  let streamFractionValue: number | undefined;
  if (streamWaiting) {
    const state = stream.current?.waitingState?.();
    if (state) {
      streamFractionValue = aggregatePlaybackProgress(change.projectId, version, state.ranges, state.first, state.last, state.isReady);
    } else if (streamRanges?.length) {
      const at = stream.current?.sourceTime() ?? rangeStart + cursor.current;
      const ends = streamRanges.map(r => r.end);
      const idx = Math.min(ends.length - 1, firstIndex(ends, end => at < end));
      streamFractionValue = aggregatePlaybackProgress(change.projectId, version, streamRanges, idx, idx, () => false);
    }
  }
  const streamFraction = streamFractionValue !== undefined ? streamFractionValue.toFixed(3) : undefined;

  // The edited video remains underneath. Reveal Before only when its own decoder can cover it.
  const pictureKey = streaming ? streamKey : key + src;
  const [decoded, setDecoded] = useState<string>();
  return (
    <div className="absolute inset-0 rounded-[inherit]">
      <div className="absolute inset-0 rounded-[inherit] overflow-hidden">
        {/* A stream short of its section is marked on the video for the unified monitor load overlay. */}
        {(streaming || src) && <FramedVideo key={pictureKey} ref={attachVideo} src={streaming ? undefined : src}
          playsInline preload="auto" style={{ visibility: decoded === pictureKey ? "visible" : "hidden" }}
          onLoadedData={() => setDecoded(pictureKey)}
          data-waiting={streamWaiting || undefined}
          data-wait-stage={streamWaiting ? "rendering" : undefined}
          data-wait-fraction={streamFraction}
          aria-label="Before" onClick={toggle}
          onLoadedMetadata={e => {
            const el = e.currentTarget;
            el.playbackRate = rate;
            if (!streaming) el.currentTime = Math.max(0, Math.min(el.duration, cursor.current));
            if (active && wantPlay.current) play(el);
          }}
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
          onWaiting={streaming ? () => setBuffering(true) : undefined}
          onCanPlay={() => { setDecoded(pictureKey); setBuffering(false); }}
          onPlaying={() => { setDecoded(pictureKey); setBuffering(false); }}
          onTimeUpdate={e => {
            const el = e.currentTarget;
            if (streaming) {
              if (el.readyState >= 1) move((stream.current?.sourceTime() ?? el.currentTime) - rangeStart);
              return;
            }
            // Encoded clips may include a fraction of a frame past their requested range.
            if (el.currentTime >= rangeEnd - rangeStart && wantPlay.current) { el.pause(); move(lastFrame); }
            else move(el.currentTime);
          }}
          onEnded={() => { move(lastFrame); setPlaying(false); }} />}
        {!streaming && <Overlay render={render} label="Before" loading={rangeEnd > rangeStart} retry={() => setAttempt(n => n + 1)}
          error={loaded?.error} />}

      </div>
      <MonitorPlayback playing={playing} playable={active && hasVideo} loading={loading} onToggle={toggle}>
        {pageClock ?? <PlaybackTime time={rangeStart + offset} end={rangeStart + length} />}</MonitorPlayback>
    </div>
  );
}
