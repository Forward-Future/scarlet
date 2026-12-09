import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { firstIndex, planPlaybackSegments, timelineDuration, type Project, type Timeline } from "@scarlet/timeline";
import { errorMessage } from "../../lib/client";
import { openCutStream, playbackLoader } from "../../lib/cutStream";
import { aggregatePlaybackProgress, subscribePlaybackProgress } from "../../lib/playbackProgress";
import { fetchFrame } from "../review/previewFrame";
import { cutFrameUrl, interactiveFrameUrl } from "../review/thumbs";
import { player } from "../../lib/player";
import { playbackLog } from "../../lib/playbackLog";
import type { JoinClock } from "../../lib/joinClock";
import { failureReason } from "../../lib/threads";
import { useProjectStore } from "../../stores/project";
import { usePlayerStore } from "../../stores/player";
import { useCaughtUpStore } from "../../stores/shownCut";
import { Icon } from "../ui/primitives";
import { decoderLeadIn, parkVideo } from "./parkVideo";
import { FramedVideo } from "./FramedVideo";

/** What the picture says when the reason it couldn't play is a command, a path or a code. */
const COULDNT_PLAY = "Couldn’t play the video.";

export function CutStream({ project, timeline, version, onStart, draft = false, proposed = false, joins, parkedAt }: { project: Project; timeline: Timeline; version: string; onStart(): void; draft?: boolean; proposed?: boolean; joins?: JoinClock; parkedAt?: number }) {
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
  const poster = usePoster(video, project, parkedAt === undefined ? timeline : undefined, version, formatKey, joins);
  const [error, setError] = useState<string>();

  const session = useRef<ReturnType<typeof openCutStream>>(undefined);
  useLayoutEffect(() => {
    setStatus("idle");
    setPrerollProgress(undefined);
    setError(undefined);
    return () => {
      // The transport lets go of the video first. Closing the stream stops it, and the transport would take a video
      // stopped that way for one the editor paused, instead of playing on in the one put up in its place.
      const el = video.current;
      if (el && player.element() === el) player.detach();
      session.current?.dispose();
      session.current = undefined;
    };
  }, [project.id, ranges, version, formatKey]);

  useLayoutEffect(() => {
    const el = video.current!;
    const failed = (reason: unknown) => {
      session.current = undefined;
      setStatus("idle");
      setPrerollProgress(undefined);
      setError(errorMessage(reason));
    };
    const prepare = (start: number) => {
      if (plan.error || session.current) return;
      setError(undefined);
      setStatus("waiting");
      try {
        el.playbackRate = usePlayerStore.getState().rate;
        const load = playbackLoader(project.id, version, project.settings.fps);
        const current = useProjectStore.getState().current;
        if (current?.id === project.id && current.playbackWindows) load.windowFps = project.settings.fps;
        session.current = openCutStream(el, ranges, start, load, failed, undefined,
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
        playbackLog("stream open-failed", { version, sections: ranges.length, error: String(reason) });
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
      duration: ranges.at(-1)?.end,
      prepare() {
        if (plan.error || session.current) return;
        onStart();
        prepare(player.mediaTime(usePlayerStore.getState().time));
      },
      startBuffer: () => session.current?.startBuffer?.(),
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
    if (draft) { player.seek(0); player.play(); }
    // When catching up on pause ("New edits ready · pause to see them"), render the current moment immediately so the
    // new frame replaces the held picture with live progress instead of sitting frozen until the editor presses Play.
    else if (!proposed && useCaughtUpStore.getState().caughtUp?.frame) { player.prepare(); }
    return () => {
      if (player.element() === el) player.detach();
      if (!el.paused) el.pause();
    };
  }, [project.id, ranges, plan.error, version, formatKey, onStart, draft, proposed, parkedAt]);
  useLayoutEffect(() => player.setJoins(video.current, joins), [joins, project.id, ranges, version, formatKey, onStart, draft, parkedAt]);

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
    <FramedVideo ref={video} parked={parkedAt !== undefined} aria-label={draft || proposed ? "Suggested video" : "The video"}
      poster={poster} playsInline preload="auto" data-waiting={waiting || undefined}
      data-wait-stage={waiting ? "rendering" : undefined} data-wait-progress={waitProgress}
      data-wait-fraction={waitFraction}
      onClick={() => player.toggle()} onPlaying={() => setStatus("ready")}
      onWaiting={() => setStatus("waiting")} onCanPlay={() => setStatus("ready")} onSeeked={e => { if (e.currentTarget.readyState >= 2) setStatus("ready"); }} onLoadedData={() => setStatus("ready")} />
    {plan.error && <p role="alert" className="absolute inset-0 grid place-items-center bg-black/75 p-6 text-center">{failureReason(plan.error) ?? COULDNT_PLAY}</p>}
    {!plan.error && status !== "ready" && !waiting && (error || draft) && <div className="absolute inset-0 grid place-items-center bg-black/75 p-6 text-center">
      <div>{error && <p role="alert" className="mb-2 text-sm">{failureReason(error) ?? COULDNT_PLAY}</p>}
        <button className="btn-ghost" onClick={() => player.play()}><Icon name="play" /> {error ? "Retry" : "Play"}</button>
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
function usePoster(video: React.RefObject<HTMLVideoElement | null>, project: Project, timeline: Timeline | undefined, version: string, formatKey: string, joins?: JoinClock) {
  const branch = project.branch ?? "main";
  const wanted = useMemo(() => {
    const time = usePlayerStore.getState().time;
    // A hidden decoder warms its own lead-in. A poster of the visible player's time would never be seen.
    if (!timeline) return { time, url: undefined };
    const at = joins ? joins.toMedia(time) : time;
    const last = timelineDuration(timeline) - 1 / project.settings.fps;
    // The version the stream plays, which the engine has whatever copy of its timeline this is.
    const frame = last >= 0 ? cutFrameUrl(project, { ...timeline, version }, Math.max(0, Math.min(at, last)), true, true) : undefined;
    return { time, url: interactiveFrameUrl(frame) };
  }, [timeline, version, formatKey, branch]); // eslint-disable-line react-hooks/exhaustive-deps
  const [picture, setPicture] = useState(() => wanted.url && shownPoster?.project === project.id && shownPoster.branch === branch && Math.abs(shownPoster.time - wanted.time) < 1e-3
    ? shownPoster.picture : undefined);
  const { url, time } = wanted;
  useEffect(() => {
    if (!url) return setPicture(undefined);
    // A decoded video no longer shows its poster. Give the connection back to playback.
    const el = video.current;
    if (el && el.readyState >= 2) return;
    const request = new AbortController();
    const cancel = () => request.abort();
    el?.addEventListener("loadeddata", cancel, { once: true });
    void fetchFrame(url, request.signal).then(picture => {
      if (request.signal.aborted) return;
      shownPoster = { project: project.id, branch, time, picture };
      setPicture(picture);
    }).catch(() => { if (!request.signal.aborted) setPicture(undefined); });
    return () => {
      el?.removeEventListener("loadeddata", cancel);
      cancel();
    };
  }, [url, time, project.id, branch, video]);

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
