import { useCutFrame } from "../../components/review/previewFrame";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { timelineDuration, type Project, type Timeline } from "@scarlet/timeline";
import type { JoinClock } from "../../lib/joinClock";
import { player } from "../../lib/player";
import { isPreparedPreview } from "../../lib/fastFileStream";
import { CachedVideo } from "../../components/player/CachedVideo";
import { CutStream } from "../../components/player/CutStream";
import type { CutPlaybackWindow } from "../../components/review/usePrepareNextCut";

const noop = () => {};

export function SelectedCutFrame({ url, time, fps }: { url: string; time: number; fps: number }) {
  const [needed, setNeeded] = useState(false);
  useLayoutEffect(() => {
    const video = player.element();
    const target = player.elementTime(time);
    // A fast file scrub can finish seeking while WebKit still shows an earlier frame.
    // Keep checking the displayed picture after the transport stops following the drag.
    let presented = video ? player.scrubPresentation(video) : undefined;
    const wanted = Math.floor(target * fps + 1e-7);
    const decoded = () => {
      if (!video || video.seeking || video.readyState < 2) return false;
      if (presented === undefined) return Math.abs(video.currentTime - target) < 0.5 / fps;
      if (presented === null) return false;
      const frame = Math.round(presented * fps);
      return (frame === wanted && Math.abs(video.currentTime - target) < 0.5 / fps) ||
        (!video.paused && frame > wanted && video.currentTime * fps >= wanted + 1);
    };
    if (decoded()) { setNeeded(false); return; }
    // A local file or buffered fragment often wins the race against a JPEG.
    // An unbuffered edit fragment must first render; request its exact still now.
    const buffered = video?.buffered;
    const missingFragment = video?.currentSrc.startsWith("blob:") && !isPreparedPreview(video) && buffered &&
      !Array.from({ length: buffered.length }, (_, i) => i).some(i => buffered.start(i) <= target && target < buffered.end(i));
    const timer = video?.readyState && !missingFragment ? setTimeout(() => setNeeded(!decoded()), 120) : undefined;
    if (timer === undefined) setNeeded(true);
    let callback: number | undefined;
    const stop = () => {
      clearTimeout(timer);
      if (callback !== undefined) video?.cancelVideoFrameCallback(callback);
      callback = undefined;
    };
    const ready = () => {
      if (decoded()) { stop(); setNeeded(false); }
    };
    if (video && presented !== undefined) {
      const observe: VideoFrameRequestCallback = (_, frame) => {
        if (callback === undefined || player.element() !== video) return;
        presented = frame.mediaTime;
        ready();
        if (callback !== undefined) callback = video.requestVideoFrameCallback(observe);
      };
      callback = video.requestVideoFrameCallback(observe);
    }
    video?.addEventListener("seeked", ready);
    video?.addEventListener("loadeddata", ready);
    video?.addEventListener("canplay", ready);
    return () => {
      stop();
      video?.removeEventListener("seeked", ready);
      video?.removeEventListener("loadeddata", ready);
      video?.removeEventListener("canplay", ready);
    };
  }, [url, time, fps]);
  const frame = useCutFrame(needed ? url : undefined);
  return needed && <img src={frame} alt="Selected edit frame" draggable={false}
    className="pointer-events-none absolute inset-0 h-full w-full rounded-[inherit] object-contain opacity-0"
    onLoad={e => { e.currentTarget.style.opacity = "1"; player.stillReady(time); }} />;
}

/** Mount the bounded file only before an audition starts or while its side is parked. Seeking
 * outside it hands the same version clock back to the full segmented player at the editor's point.
 * So does a file cleared from the disk since it was linked to: the version's sections can still be made. */
export function CutSide({ project, timeline, url, window, parkedAt, active, fps, label, joins }: {
  project: Project; timeline: Timeline; url?: string; window?: CutPlaybackWindow; parkedAt?: number;
  active: boolean; fps: number; label: string; joins?: JoinClock;
}) {
  const [outside, setOutside] = useState(false);
  const [gone, setGone] = useState<string>();
  const handoff = useRef<{ time: number; resume: boolean }>(undefined);
  const displayed = useRef<{ active: boolean; url?: string; file?: CutPlaybackWindow }>(undefined);
  const isActive = parkedAt === undefined;
  const current = isActive && displayed.current?.active ? displayed.current : { url, file: url ? undefined : window };
  const { file } = current;
  const path = current.url ?? (outside ? undefined : file?.url);
  const streaming = !path || path === gone;
  const fileDuration = useMemo(() => file ? timelineDuration(timeline) : 0, [file, timeline]);
  useLayoutEffect(() => {
    displayed.current = { active: isActive, url: current.url, file };
    if (!isActive) setOutside(false);
  }, [isActive, current.url, file]);
  useLayoutEffect(() => {
    if (!streaming || !isActive || !handoff.current) return;
    const { time, resume } = handoff.current;
    handoff.current = undefined;
    player.prepare();
    player.seek(time, true);
    if (resume) player.play();
  }, [streaming, isActive, joins]);
  if (!streaming) {
    return <CachedVideo key={path} url={path} label={label} fps={fps} active={active} hidden={false} autoPlay={false} joins={joins} parkedAt={parkedAt}
      windowed={file ? { file, duration: fileDuration, outOfRange(time, resume) {
        handoff.current = { time: joins ? joins.toView(time) : time, resume };
        setOutside(true);
      } } : undefined}
      onGone={(time, resume) => {
        if (isActive) handoff.current = { time, resume };
        setGone(path);
      }} />;
  }
  return <CutStream project={project} timeline={timeline} version={timeline.version} joins={joins}
    proposed={label === "Suggested video"} onStart={noop} parkedAt={parkedAt} />;
}
