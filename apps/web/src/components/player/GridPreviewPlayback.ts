import { clipEnd, planPlaybackSegments, sourceToTimeline, timelineToSource, type Timeline } from "@scarlet/timeline";
import type { ScarletApi } from "../../lib/api";
import { IS_MOCK } from "../../lib/client";
import { openCutStream, playbackLoader, type CutStreamSession } from "../../lib/cutStream";
import { originalClipAt } from "../review/thumbs";

export type Workspace = Awaited<ReturnType<ScarletApi["workspace"]>>;
export type Cut = Workspace & { timeline: Timeline; duration: number; client: ScarletApi };
export type GridPlayback = Pick<CutStreamSession, "seek" | "finishSeek" | "sourceTime" | "dispose">;

/** An existing preview is already on the cut clock. Only the native demo's sample file needs source-time mapping. */
function openFile(video: HTMLVideoElement, cut: Cut, file: string, start: number, fail: () => void): GridPlayback {
  let wanted = start;
  let clip: ReturnType<typeof originalClipAt>;
  function seek(time: number) {
    wanted = time;
    if (IS_MOCK) clip = originalClipAt(cut.timeline, Math.min(time, cut.duration - 1 / cut.project.settings.fps), cut.project.media);
    if (video.readyState >= 1) video.currentTime = clip?.kind === "media" ? timelineToSource(clip, time) : time;
  }
  const onMetadata = () => seek(wanted);
  video.addEventListener("loadedmetadata", onMetadata);
  video.addEventListener("error", fail);
  video.src = file;
  return {
    seek,
    finishSeek() {},
    sourceTime() {
      if (video.readyState < 1) return wanted;
      if (clip?.kind !== "media") return video.currentTime;
      const time = sourceToTimeline(clip, video.currentTime);
      if (time >= clipEnd(clip) && time < cut.duration && !video.seeking) seek(time);
      return time;
    },
    dispose() {
      video.removeEventListener("loadedmetadata", onMetadata);
      video.removeEventListener("error", fail);
      video.pause();
      video.removeAttribute("src");
      video.load();
    },
  };
}

export function openGridPlayback(video: HTMLVideoElement, cut: Cut, start: number, file: string | undefined, fail: () => void): GridPlayback {
  const { project, timeline, client } = cut;
  if (IS_MOCK) return openFile(video, cut, client.renderFileUrl(timeline.version), start, fail);
  if (file) return openFile(video, cut, file, start, fail);
  const load = playbackLoader(project.id, timeline.version, project.settings.fps, client);
  if (cut.playbackWindows) load.windowFps = project.settings.fps;
  const stream = openCutStream(video, planPlaybackSegments(project, timeline), start, load, fail);
  return {
    ...stream,
    seek(time) {
      stream.seek(time);
      video.currentTime = time;
    },
  };
}
