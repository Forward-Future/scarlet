import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { firstIndex, firstIndexBy, planPlaybackSegments, timelineDuration, type Project, type TimeRange, type Timeline } from "@scarlet/timeline";
import { api, errorMessage } from "../../lib/client";
import { openCutStream, playbackLoader } from "../../lib/cutStream";
import { withVideoRequest } from "../../lib/videoRequests";
import { planLiveEditTransition, SECTION_ALIGN_EPS } from "../../lib/liveEditUpdate";
import { aggregatePlaybackProgress, subscribePlaybackProgress } from "../../lib/playbackProgress";
import { fetchFrame } from "../review/previewFrame";
import { cutFrameUrl, interactiveFrameUrl } from "../review/thumbs";
import { player } from "../../lib/player";
import { playbackLog } from "../../lib/playbackLog";
import type { JoinClock } from "../../lib/joinClock";
import { failureReason } from "../../lib/threads";
import { useProjectStore } from "../../stores/project";
import { usePlayerStore } from "../../stores/player";
import type { ProjectTabState } from "../../stores/projectTabCache";
import { hasHeldBackUpdate, holdFrameForResync, registerLivePlayer, useCaughtUpStore } from "../../stores/shownCut";
import { Icon } from "../ui/primitives";
import { timelineHdr } from "./hdrPreview";
import { decoderLeadIn, parkVideo } from "./parkVideo";
import { FramedVideo } from "./FramedVideo";
import { holdBeforeRelease } from "./useMonitorPicture";

/** What the picture says when the reason it couldn't play is a command, a path or a code. */
const COULDNT_PLAY = "Couldn’t play the video.";

export function CutStream({ project, timeline, version, onStart, proposed = false, joins, parkedAt, tab, openingTime }: {
  project: Project; timeline: Timeline; version: string; onStart(): void; proposed?: boolean; joins?: JoinClock; parkedAt?: number;
  tab?: Pick<ProjectTabState, "poster">; openingTime?: number;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const parkedFrame = useRef<number>(undefined);
  const wasActive = useRef(false);
  const formatKey = `${project.settings.width}x${project.settings.height}@${project.settings.fps}`;
  // Planned from the frame rate alone. Any other update to the project, such as media processing pausing or a
  // reconnect, brings a new settings object, and reopening the stream for it would stop playback on a still.
  const plan = useMemo(() => {
    try { return { ranges: planPlaybackSegments({ settings: project.settings }, timeline) }; }
    catch (reason) { return { ranges: [], error: errorMessage(reason) }; }
  // Activating a prepared cut can deliver a separately loaded copy of the same immutable timeline.
  // Keep the native buffer and its prepared frame when its version and frame grid still match.
  }, [project.id, project.settings.fps, timeline.version, version]); // eslint-disable-line react-hooks/exhaustive-deps
  const { ranges } = plan;
  // A cut that can't be planned never opens a stream, so the stream's own lines say nothing about it.
  useEffect(() => {
    if (plan.error) playbackLog("stream plan-failed", { version, error: plan.error.slice(0, 200) });
  }, [plan, version]);
  const [status, setStatus] = useState<"idle" | "waiting" | "ready">("idle");
  const [preroll, setPreroll] = useState<AbortSignal>();
  const [prerollProgress, setPrerollProgress] = useState<{ done: number; total: number }>();
  const poster = usePoster(video, project, parkedAt === undefined ? timeline : undefined, version, formatKey, joins, tab, openingTime);
  const [error, setError] = useState<string>();

  const session = useRef<ReturnType<typeof openCutStream>>(undefined);
  const prepared = useRef<TimeRange>(undefined);
  const [resyncEpoch, setResyncEpoch] = useState(0);
  const liveRef = useRef<{
    version: string;
    timeline: Timeline;
    ranges: TimeRange[];
    dirtyBehind: boolean;
    safeFrom: number;
    formatKey: string;
    settingsRevision?: number;
  }>(undefined);
  const latestRef = useRef({ project, timeline, version, plan });
  latestRef.current = { project, timeline, version, plan };

  // Keep the open MediaSource alive across seamless live updates; bump `sessionEpoch` for every
  // non-seamless version change, format change, or explicit resync so the stream reopens cleanly.
  const streamKey = `${project.id}:${formatKey}:${resyncEpoch}`;
  const appliedRef = useRef({ streamKey, version, ranges, epoch: 0 });
  const liveMatched = !!liveRef.current
    && liveRef.current.version === version
    && liveRef.current.formatKey === formatKey
    && appliedRef.current.streamKey === streamKey;
  if (
    appliedRef.current.streamKey !== streamKey ||
    (!liveMatched && (appliedRef.current.version !== version || appliedRef.current.ranges !== ranges))
  ) {
    appliedRef.current = { streamKey, version, ranges, epoch: appliedRef.current.epoch + 1 };
    liveRef.current = undefined;
  } else if (liveMatched) {
    appliedRef.current.version = version;
    appliedRef.current.ranges = ranges;
  }
  const sessionEpoch = appliedRef.current.epoch;

  useLayoutEffect(() => {
    setStatus("idle");
    setPrerollProgress(undefined);
    setError(undefined);
    return () => {
      // The transport lets go of the video first. Closing the stream stops it, and the transport would take a video
      // stopped that way for one the editor paused, instead of playing on in the one put up in its place.
      const el = video.current;
      if (el && player.element() === el) { holdBeforeRelease(el); player.detach(); }
      session.current?.dispose();
      session.current = undefined;
      liveRef.current = undefined;
    };
  }, [sessionEpoch]);

  useLayoutEffect(() => {
    const el = video.current!;
    const failed = (reason: unknown) => {
      session.current = undefined;
      liveRef.current = undefined;
      setStatus("idle");
      setPrerollProgress(undefined);
      setError(errorMessage(reason));
      // The stream emptied its own video, which drops the `pause` the transport listens for. Left on playing, the
      // button would say Pause over the error, and new cuts would wait for a pause that can't come.
      if (player.ownsPlayhead(el)) {
        player.pause();
        usePlayerStore.getState().setPlaying(false);
      }
    };
    const prepare = (start: number) => {
      const { project: curProj, version: curVer, plan: curPlan } = latestRef.current;
      if (curPlan.error || session.current) return;
      setError(undefined);
      setStatus("waiting");
      try {
        const { rate, shuttleRate } = usePlayerStore.getState();
        el.playbackRate = shuttleRate > 0 ? shuttleRate : rate;
        const load = playbackLoader(curProj.id, curVer, curProj.settings.fps);
        const current = useProjectStore.getState().current;
        if (current?.id === curProj.id && current.playbackWindows) load.windowFps = curProj.settings.fps;
        session.current = openCutStream(el, curPlan.ranges, start, load, failed, undefined,
          () => parkedFrame.current, {
            end: () => player.reviewBufferEnd(el),
            resume: (from, boundary) => player.reviewResume(el, from, boundary),
          });
        // Opening a decoder under a moving pointer is itself a seek. Coalesce it
        // with the rest of the gesture before reserving a whole section.
        if (load.windowFps && parkedFrame.current === undefined && usePlayerStore.getState().scrubGesture) {
          session.current.seek(start);
        }
      } catch (reason) {
        playbackLog("stream open-failed", { version: curVer, sections: curPlan.ranges.length, error: String(reason) });
        failed(reason);
      }
    };
    if (parkedAt !== undefined) {
      parkedFrame.current = parkedAt;
      const outgoing = wasActive.current;
      wasActive.current = false;
      if (!session.current) prepare(decoderLeadIn(parkedAt));
      // Yield outstanding reads even if this decoder is still waiting for
      // metadata and cannot seek to its parked position yet.
      else if (outgoing) session.current.finishSeek();
      return parkVideo(el, parkedAt, project.settings.fps, time => {
        session.current?.seek(time);
        el.currentTime = time;
        session.current?.finishSeek();
      }, outgoing ? player.element : undefined);
    }
    player.attach(el, {
      duration: latestRef.current.plan.ranges.at(-1)?.end,
      prepare() {
        if (latestRef.current.plan.error) return false;
        if (session.current) return true;
        onStart();
        prepare(player.mediaTime(usePlayerStore.getState().time));
        return !!session.current;
      },
      startBuffer: () => session.current?.startBuffer?.(prepared.current),
      bufferThrough(start, end, signal) {
        if (!session.current) return;
        setPreroll(signal);
        setPrerollProgress(undefined);
        // The first fragment may already have fired canplay while the other side of the join is still rendering.
        return session.current.bufferThrough(start, end, signal, (done, total) => {
          setPrerollProgress(prev => prev && prev.done === done && prev.total === total ? prev : { done, total });
        }).finally(() => {
          setPreroll(current => {
            if (current !== signal) return current;
            setPrerollProgress(undefined);
            return undefined;
          });
        });
      },
      seek(time) { session.current?.seek(time); },
      finishSeek() { session.current?.finishSeek(); },
      stillReady(time) { session.current?.stillReady?.(time); },
      sourceTime() { return session.current?.sourceTime() ?? el.currentTime; },
    }, parkedFrame.current);
    wasActive.current = true;
    parkedFrame.current = undefined;
    // When catching up on pause ("New edits ready · pause to see them"), render the current moment immediately so the
    // new frame replaces the held picture with live progress instead of sitting frozen until the editor presses Play.
    if (!proposed && useCaughtUpStore.getState().caughtUp?.frame) { player.prepare(); }
    return () => {
      if (player.element() === el) player.detach();
      if (!el.paused) el.pause();
    };
  }, [sessionEpoch, plan.error, onStart, proposed, parkedAt]);
  useLayoutEffect(() => player.setJoins(video.current, joins), [joins, sessionEpoch, onStart, parkedAt]);

  // A save replaces the paused stream with a poster. If Play would need two
  // sections, give those a head start over unrelated review rows. Keep the
  // poster and let Play claim the same renders without opening a decoder here.
  useEffect(() => {
    if (proposed || parkedAt !== undefined || project.mediaPaused || !ranges.length || session.current) return;
    const controller = new AbortController();
    const cancel = () => {
      controller.abort();
      prepared.current = undefined;
    };
    const timer = setTimeout(() => {
      const el = video.current;
      const { time, rate, playing, scrubGesture } = usePlayerStore.getState();
      if (!el || player.element() !== el || session.current || playing || scrubGesture || document.hidden ||
          el.closest("[hidden]") || player.reviewBufferEnd(el) !== undefined) return;
      const index = firstIndexBy(ranges, range => time < range.end);
      const current = ranges[index], next = ranges[index + 1];
      if (!current || !next || current.end - time > rate) return;
      void withVideoRequest("warmup", controller.signal, () => true, signal => {
        prepared.current = current;
        return api.preparePlayback(project.id, version, [current.start, next.start], signal, true);
      }).catch(() => { if (!controller.signal.aborted) prepared.current = undefined; });
    }, 450);
    const unsubscribe = usePlayerStore.subscribe((now, was) => {
      if (now.seeks !== was.seeks || now.scrubGesture) cancel();
    });
    document.addEventListener("visibilitychange", cancel);
    return () => {
      clearTimeout(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", cancel);
      cancel();
    };
  }, [project.id, project.mediaPaused, version, ranges, proposed, parkedAt]);

  // Register this working-cut stream so non-interrupting edits update upcoming sections (and shift the clock for
  // earlier cuts) in place without pausing or restarting playback.
  useEffect(() => {
    if (proposed || parkedAt !== undefined) return;
    const triggerResync = (captureFrame: boolean) => {
      const live = liveRef.current;
      if (captureFrame && live) {
        holdFrameForResync(live.timeline, usePlayerStore.getState().time, false);
      }
      liveRef.current = undefined;
      setResyncEpoch(n => n + 1);
    };

    const unregister = registerLivePlayer({
      tryLiveUpdate(shown, next) {
        const el = video.current;
        const curSession = session.current;
        const { project: curProj, plan: curPlan } = latestRef.current;
        const curStore = useProjectStore.getState().current;
        if (!el || !curSession || !curSession.update || !curSession.canLiveUpdate?.()) return false;
        if (player.element() !== el || el.paused || el.ended) return false;
        const nextProject = curStore?.project;
        if (!nextProject || nextProject.id !== curProj.id) return false;
        const nextFmt = `${nextProject.settings.width}x${nextProject.settings.height}@${nextProject.settings.fps}`;
        if (nextFmt !== formatKey || nextProject.settings.sampleRate !== curProj.settings.sampleRate) return false;
        if (liveRef.current?.settingsRevision !== undefined && curStore?.renderSettingsRevision !== liveRef.current.settingsRevision) {
          return false;
        }

        const currentTimeline = liveRef.current?.timeline ?? shown;
        const oldRanges = curSession.currentRanges?.() ?? liveRef.current?.ranges ?? curPlan.ranges;
        const currentShift = curSession.clockShift?.() ?? 0;
        const st = usePlayerStore.getState();
        const playhead = curSession.sourceTime();
        const effectiveRate = st.shuttleRate > 0 ? st.shuttleRate : st.rate;
        const media = curStore?.media ?? [];
        const hdrChanged = timelineHdr(media, currentTimeline) !== timelineHdr(media, next);

        const livePlan = planLiveEditTransition({
          oldTimeline: currentTimeline,
          newTimeline: next,
          settings: nextProject.settings,
          playhead,
          playbackRate: effectiveRate,
          mode: "stream",
          oldRanges,
          currentBuffered: curSession.isCurrentReady?.() ?? (el.readyState >= 2),
          hdrChanged,
          currentClockShift: currentShift,
        });
        if (livePlan.kind !== "seamless") return false;

        const nextLoad = playbackLoader(curProj.id, next.version, nextProject.settings.fps);
        if (curStore?.id === curProj.id && curStore.playbackWindows) nextLoad.windowFps = nextProject.settings.fps;
        curSession.update(livePlan.newRanges, nextLoad, {
          delta: livePlan.delta,
          changedAfter: livePlan.changedAfter,
          currentNewIndex: livePlan.currentNewIndex,
        });

        const nextShift = curSession.clockShift?.() ?? 0;
        const dirtyBehind = (liveRef.current?.dirtyBehind ?? false) || livePlan.dirtyBehind;
        const curSegStart = livePlan.newRanges[livePlan.currentNewIndex]!.start;
        const prevSafeFrom = liveRef.current ? liveRef.current.safeFrom + livePlan.delta : 0;
        const safeFrom = livePlan.dirtyBehind ? Math.max(prevSafeFrom, curSegStart) : prevSafeFrom;

        liveRef.current = {
          version: next.version,
          timeline: next,
          ranges: livePlan.newRanges,
          dirtyBehind,
          safeFrom,
          formatKey,
          settingsRevision: curStore?.renderSettingsRevision,
        };

        const newDuration = livePlan.newRanges.at(-1)?.end ?? timelineDuration(next);
        const newTime = Math.max(0, Math.min(newDuration, curSession.sourceTime()));
        const needsResync = Math.abs(nextShift) > SECTION_ALIGN_EPS || dirtyBehind;

        player.setLiveClock(el, {
          duration: newDuration,
          time: newTime,
          onSeekResync: needsResync
            ? (target, commitTime) => {
              const activeLive = liveRef.current;
              if (!activeLive) return false;
              const activeShift = session.current?.clockShift?.() ?? 0;
              const mustResync = Math.abs(activeShift) > SECTION_ALIGN_EPS
                || (activeLive.dirtyBehind && target < activeLive.safeFrom - SECTION_ALIGN_EPS);
              if (!mustResync) return false;
              commitTime();
              triggerResync(false);
              return true;
            }
            : undefined,
        });
        return true;
      },
    });

    // When playback stops after a live-shifted or dirty-behind edit, reopen cleanly on a zero-shift stream.
    const unsubscribePause = usePlayerStore.subscribe((now, was) => {
      if (now.playing || (!was.playing && !was.scrubGesture) || now.scrubGesture) return;
      const live = liveRef.current;
      if (!live) return;
      const activeShift = session.current?.clockShift?.() ?? 0;
      if (Math.abs(activeShift) <= SECTION_ALIGN_EPS && !live.dirtyBehind) return;
      if (hasHeldBackUpdate()) return;
      queueMicrotask(() => {
        if (usePlayerStore.getState().playing || usePlayerStore.getState().scrubGesture || hasHeldBackUpdate()) return;
        const currentLive = liveRef.current;
        if (!currentLive) return;
        const shiftNow = session.current?.clockShift?.() ?? 0;
        if (Math.abs(shiftNow) <= SECTION_ALIGN_EPS && !currentLive.dirtyBehind) return;
        triggerResync(true);
      });
    });

    return () => {
      unregister();
      unsubscribePause();
    };
  }, [proposed, parkedAt, formatKey]);

  // Recover automatically once Scarlet reconnects if the stream failed during an outage.
  useEffect(() => {
    if (!error || plan.error || parkedAt !== undefined) return;
    const onReconnected = () => {
      const el = video.current;
      if (!el || player.element() !== el) return;
      setError(undefined);
      player.prepare();
    };
    window.addEventListener("scarlet:reconnected", onReconnected);
    return () => window.removeEventListener("scarlet:reconnected", onReconnected);
  }, [error, plan.error, parkedAt]);

  // A section on its way is marked on the video. The monitor's load overlay reads stage and live progress from here.
  const waiting = (status === "waiting" || !!preroll) && !error;
  const [, setProgressTick] = useState(0);
  useEffect(() => {
    if (!waiting || parkedAt !== undefined) return;
    return subscribePlaybackProgress(project.id, version, () => setProgressTick(n => n + 1));
  }, [waiting, parkedAt, project.id, version]);
  const waitProgress = waiting && preroll && prerollProgress && prerollProgress.total > 0
    ? `${prerollProgress.done}/${prerollProgress.total}` : undefined;
  let waitFractionValue: number | undefined;
  if (waiting && parkedAt === undefined) {
    const state = session.current?.waitingState?.();
    if (state) {
      waitFractionValue = aggregatePlaybackProgress(project.id, version, state.ranges, state.first, state.last, state.isReady);
    } else if (ranges.length) {
      const at = session.current?.sourceTime() ?? player.mediaTime(usePlayerStore.getState().time);
      const ends = ranges.map(r => r.end);
      const idx = Math.min(ends.length - 1, firstIndex(ends, end => at < end));
      waitFractionValue = aggregatePlaybackProgress(project.id, version, ranges, idx, idx, () => false);
    }
  }
  const waitFraction = waitFractionValue !== undefined ? waitFractionValue.toFixed(3) : undefined;
  return <>
    <FramedVideo ref={video} parked={parkedAt !== undefined} aria-label={proposed ? "Suggested video" : "The video"}
      poster={poster} data-picture-failed={!!plan.error || !!error || undefined} playsInline preload="auto" data-waiting={waiting || undefined}
      data-wait-stage={waiting ? "rendering" : undefined} data-wait-progress={waitProgress}
      data-wait-fraction={waitFraction}
      onClick={() => player.toggle()} onPlaying={() => setStatus("ready")}
      onWaiting={() => setStatus("waiting")} onCanPlay={() => setStatus("ready")} onSeeked={e => { if (e.currentTarget.readyState >= 2) setStatus("ready"); }} onLoadedData={() => setStatus("ready")} />
    {plan.error && <p role="alert" className="absolute inset-0 grid place-items-center bg-black/75 p-6 text-center">{failureReason(plan.error) ?? COULDNT_PLAY}</p>}
    {!plan.error && status !== "ready" && !waiting && error && <div className="absolute inset-0 grid place-items-center bg-black/75 p-6 text-center">
      <div>
        <p role="alert" className="mb-2 text-sm">{failureReason(error) ?? COULDNT_PLAY}</p>
        <button className="btn-ghost" onClick={() => player.play()}><Icon name="play" /> Retry</button>
      </div>
    </div>}
  </>;
}

/** The picture a paused stream showed last, so the one put up next at the same moment shows it until its own is in. */
let shownPoster: { project: string; branch: string; time: number; picture: Blob } | undefined;

/**
 * The picture a stream shows before it plays: the video at the playhead as it plays, with every layer, framing and
 * caption, not the footage of the top clip alone. A screen with the camera inset over it read as the camera full
 * frame, so the picture changed while the editor watched it paused, each time a pass saved (2026-11-20). A new
 * version shows the last picture until its own is in, so a save doesn't flash the monitor black.
 */
function usePoster(video: React.RefObject<HTMLVideoElement | null>, project: Project, timeline: Timeline | undefined, version: string,
  formatKey: string, joins?: JoinClock, tab?: Pick<ProjectTabState, "poster">, openingTime?: number) {
  const branch = project.branch ?? "main";
  const revision = useProjectStore(s => tab && s.current?.id === project.id ? s.current.renderSettingsRevision : undefined);
  // Opening a project restores the saved playhead just after this player first renders.
  const [restored, setRestored] = useState(false);
  const opening = useRef(true);
  const wanted = useMemo(() => {
    // The old tab still owns the shared clock until its layout cleanup runs.
    const time = openingTime ?? usePlayerStore.getState().time;
    // A hidden decoder warms its own lead-in. A poster of the visible player's time would never be seen.
    if (!timeline) return { time, url: undefined };
    const at = joins ? joins.toMedia(time) : time;
    const last = timelineDuration(timeline) - 1 / project.settings.fps;
    // The version the stream plays, which the engine has whatever copy of its timeline this is.
    const frame = last >= 0 ? cutFrameUrl(project, { ...timeline, version }, Math.max(0, Math.min(at, last)), true, true) : undefined;
    return { time, url: interactiveFrameUrl(frame) };
  }, [timeline, version, formatKey, branch, restored]); // eslint-disable-line react-hooks/exhaustive-deps
  const [picture, setPicture] = useState(() => {
    if (!wanted.url) return;
    if (tab) return tab.poster?.url === wanted.url && tab.poster.revision === revision ? tab.poster.picture : undefined;
    if (shownPoster?.project === project.id && shownPoster.branch === branch && Math.abs(shownPoster.time - wanted.time) < 1e-3) return shownPoster.picture;
  });
  const { url, time } = wanted;
  useEffect(() => {
    const first = opening.current;
    opening.current = false;
    // Ask for the restored moment alone, not the start of the video, which would show in its place.
    if (first && openingTime === undefined && usePlayerStore.getState().time !== time) return setRestored(true);
    if (!url) return setPicture(undefined);
    // A relink can replace the footage without changing the version or frame URL.
    if (tab?.poster?.url === url && tab.poster.revision === revision) return setPicture(tab.poster.picture);
    // A decoded video no longer shows its poster. Give the connection back to playback.
    const el = video.current;
    if (el && el.readyState >= 2) return;
    const request = new AbortController();
    const cancel = () => request.abort();
    el?.addEventListener("loadeddata", cancel, { once: true });
    void fetchFrame(url, request.signal).then(picture => {
      if (request.signal.aborted) return;
      if (tab) tab.poster = { url, revision, picture };
      else shownPoster = { project: project.id, branch, time, picture };
      setPicture(picture);
    }).catch(() => { if (!request.signal.aborted) setPicture(undefined); });
    return () => {
      el?.removeEventListener("loadeddata", cancel);
      cancel();
    };
  }, [url, time, project.id, branch, video, tab, revision]);

  // A remounted player can reuse the last picture. Only this video owns its temporary address.
  const [poster, setPoster] = useState<string>();
  useLayoutEffect(() => {
    if (!picture) return setPoster(undefined);
    const src = URL.createObjectURL(picture);
    setPoster(src);
    return () => URL.revokeObjectURL(src);
  }, [picture]);
  return poster;
}
