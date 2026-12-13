import type { ProposeChangeRequest } from "@scarlet/shared";
import { indexClipsAt, sameJson, sourceAt, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { conflict } from "../../errors.js";
import { round3 } from "../../util.js";
import { resolveTimeline } from "../timeline.js";

/** Compare the visible stack in drawing order. Splitting a shot, renaming it or mixing its audio
 * needn't change its framing. A new graphic or a move on the same graphic does. */
function layoutOf(timeline: Timeline) {
  const at = indexClipsAt(timeline);
  return (time: number) => {
    const layers = [];
    for (const { track, clip } of at(time)) {
      if (track.kind !== "video" || track.hidden || !clip.enabled || clip.kind === "caption" || !clip.opacity) continue;
      const { transform, mask, opacity, blendMode } = clip;
      const layer = { transform, mask, opacity, blendMode };
      layers.push(clip.kind === "color" ? { ...layer, color: clip.color } : {
        ...layer, mediaId: clip.mediaId, source: round3(sourceAt(clip, time)),
        keys: clip.keyframes?.map(k => ({ ...k, time: round3(clip.timelineIn + k.time) })) ?? [],
        sphericalCamera: clip.sphericalCamera && {
          ...clip.sphericalCamera,
          keyframes: clip.sphericalCamera.keyframes?.map(k => ({ ...k, time: round3(clip.timelineIn + k.time) })) ?? [],
        },
      });
    }
    return layers;
  };
}

/** Check inside the save transaction, including when the proposal was built on a newer base than the pictures. */
export function checkFramingReads(ctx: Ctx, project: { id: string; head: string }, base: Timeline,
  reads: NonNullable<ProposeChangeRequest["framingReads"]>) {
  if (reads.every(read => read.version === project.head) && base.version === project.head) return;
  const current = layoutOf(base.version === project.head ? base : resolveTimeline(ctx, project));
  const planned = base.version === project.head ? current : layoutOf(base);
  for (const { version, times } of reads) {
    const seen = version === project.head ? current : version === base.version ? planned : layoutOf(resolveTimeline(ctx, project, version));
    const changed = times.filter(time => {
      const now = current(time);
      return (seen !== current && !sameJson(seen(time), now)) ||
        (planned !== current && planned !== seen && !sameJson(planned(time), now));
    });
    if (changed.length) {
      throw conflict("stale_framing", `The framing no longer matches the layout at ${changed.slice(0, 12).map(round3).join(", ")} s (seen on ${version}, planned on ${base.version}). ` +
        `Nothing was saved. Look again at those times with timeline_frame on version ${project.head} and replan the framing for the current layout.`);
    }
  }
}
