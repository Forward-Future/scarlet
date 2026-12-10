import { randomUUID } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { renderProgramAudio } from "@scarlet/render";
import type { HandoffResponse } from "@scarlet/shared";
import { handoffAudioTracks, handoffFileNames, snapToFrame, timelineDuration, type HandoffSource, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { handoffStagingFolder } from "../devices/handoff.js";
import { cacheInputs } from "../render/scarletRender.js";
import { assertDiskSpace } from "./diskSpace.js";
import { safeFileName } from "./fileName.js";

/** Use the delivery mixer so cleanup, cuts and fades match the video. Keeping every track in the
 * timeline, even while muted, gives every WAV the same leading silence and end sample as the mix. */
export async function handoffAudio(ctx: Ctx, project: Project, timeline: Timeline,
  sources: ReadonlyMap<string, HandoffSource>, signal?: AbortSignal): Promise<HandoffResponse> {
  signal?.throwIfAborted();
  const tracks = handoffAudioTracks(project, timeline, sources);
  const { sampleRate, audioChannels, fps } = project.settings;
  const duration = snapToFrame(timelineDuration(timeline), fps);
  const result: HandoffResponse = { files: [], mediaBytes: 0 };
  if (!tracks.length || duration <= 0) return result;

  const bytes = Math.round(duration * sampleRate) * audioChannels * 3 * (tracks.length + 1);
  await assertDiskSpace(ctx.paths.tmp, bytes + 32 * 1024 * 1024, "prepare processed audio", ctx.options.env);
  const mediaRoot = ctx.paths.media(project.id);
  const inputs = await cacheInputs(project, mediaRoot, new Set(sources.keys()));
  const cache = ctx.paths.segments(project.id);
  await mkdir(cache, { recursive: true });
  // Clean the stem first. A name made entirely of dots or separators must keep the WAV extension.
  const names = handoffFileNames(["Final mix.wav", ...tracks.map(track => {
    const stem = safeFileName(Array.from(track.name).slice(0, 50).join("")).replace(/^[.\s]+|[.\s]+$/g, "");
    return `${stem || "Track"}.wav`;
  })]);
  const staging = randomUUID();
  const wavDirectory = handoffStagingFolder(ctx, staging);
  await mkdir(wavDirectory, { recursive: true, mode: 0o700 });
  try {
    for (const [index, name] of names.entries()) {
      signal?.throwIfAborted();
      const only = tracks[index - 1];
      const edit = only ? {
        ...timeline, audioEffects: undefined,
        tracks: timeline.tracks.map(track => track === only ? track : { ...track, muted: true }),
      } : timeline;
      const source = await renderProgramAudio(inputs, edit, cache, { mediaRoot, signal, wavDirectory, quality: "delivery" });
      const { size } = await stat(source);
      result.files.push({ path: `Processed audio/${name}`, source, size });
      result.mediaBytes += size;
    }
    signal?.throwIfAborted();
    return { ...result, staging };
  } catch (error) {
    await rm(wavDirectory, { recursive: true, force: true });
    throw error;
  }
}
