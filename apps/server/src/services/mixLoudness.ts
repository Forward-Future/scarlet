import { mkdir } from "node:fs/promises";
import { isAudibleClip, renderProgramAudio } from "@scarlet/render";
import { contentHash, snapToFrame, timelineDuration, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { measuredSoundLevels, programLoudness, type SoundLevels } from "../render/loudness.js";
import { cacheInputs } from "../render/scarletRender.js";
import { AnalysisCache } from "./analysisCache.js";
import { assertDiskSpace } from "./diskSpace.js";

type Reading = Awaited<ReturnType<typeof programLoudness>> & { soundLevels: SoundLevels };

/** Use the final soundtrack the delivery renderer muxes. No video, export destination or
 * path leaves this check. A long reading keeps its place when the caller comes back. */
export function mixReader(ctx: Ctx) {
  const readings = new AnalysisCache<Reading>(() => 128, 128 * 1024, 1);
  return async (project: Project, timeline: Timeline, range: { from?: number; to?: number }, waitMs: number) => {
    const { fps, sampleRate, audioChannels } = project.settings;
    const duration = snapToFrame(timelineDuration(timeline), fps);
    const from = snapToFrame(range.from ?? 0, fps), to = snapToFrame(range.to ?? duration, fps);
    if (from < 0 || to <= from || from >= duration) throw badRequest("bad_range", `Choose at least one frame within the video (0–${duration.toFixed(3)} s).`);
    if (to > duration) throw badRequest("bad_range", `End time ${to.toFixed(3)} s is past the end of the video (${duration.toFixed(3)} s).`);
    const media = new Map(project.media.map(asset => [asset.id, asset]));
    const sources = new Set<string>();
    for (const track of timeline.tracks) if (!track.muted) {
      for (const clip of track.clips) if (isAudibleClip(clip, media)) sources.add(clip.mediaId);
    }
    const mediaRoot = ctx.paths.media(project.id);
    const inputs = await cacheInputs(project, mediaRoot, sources);
    const span = { version: timeline.version, from, to };
    // The same version can sound different after a relink, a track selection or a file change.
    const key = contentHash({ projectId: project.id, span, settings: project.settings, media: inputs.media.filter(asset => sources.has(asset.id)) });
    const signal = ctx.projectSignal(project.id);
    const result = readings.get(key, async work => {
      const cache = ctx.paths.segments(project.id);
      await mkdir(cache, { recursive: true });
      await assertDiskSpace(cache, (to - from) * sampleRate * audioChannels * 4 + 32 * 1024 * 1024,
        "measure the final mix", ctx.options.env);
      const file = await renderProgramAudio(inputs, timeline, cache, {
        quality: "delivery", mediaRoot, signal: work,
        exportRange: from === 0 && to === duration ? undefined : { start: from, end: to },
      });
      // The range, if any, is already baked into the delivery file. Read it from zero.
      const [loudness, soundLevels] = await Promise.all([
        programLoudness(file, from, to, work),
        measuredSoundLevels(ctx, file, [key], { projectId: project.id, signal: work }),
      ]);
      return { ...loudness, soundLevels };
    }, { signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), waitMs); });
    try {
      const ready = await Promise.race([ctx.track(result, project.id), timeout]);
      return ready ? { state: "ready", ...span, ...ready } : { state: "preparing", ...span };
    } finally { clearTimeout(timer); }
  };
}
