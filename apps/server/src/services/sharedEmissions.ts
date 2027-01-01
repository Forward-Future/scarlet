/**
 * The aligner emissions (transcribe/emissions.ts) another project has of the same recording. They depend on the sound
 * alone and sit on one grid, so a window this project needs is copied from there in place of being inferred again. Only
 * the windows asked for are copied: one missing from a store says that nobody spoke there (transcriptHoles.ts).
 */
import { stat } from "node:fs/promises";
import { mediaFilePath, type HeardAudio } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { EMISSION_STORE_SUFFIXES, type EmissionSource } from "../transcribe/wordAlign.js";
import { emissionStore } from "./recordingAudio.js";
import { fromSameRecording } from "./sameRecording.js";

async function holdsAny(store: string) {
  for (const suffix of EMISSION_STORE_SUFFIXES) {
    if (!suffix) {
      const file = await EmissionFile.open(store);
      const held = file?.holdsAny;
      await file?.close();
      if (held) return true;
    // Another language's store is read by the aligner, which knows its row width.
    } else if (await stat(store + suffix).then(info => info.isFile(), () => false)) return true;
  }
  return false;
}

/** Finds that store once, the first time it is asked for. `file` and `audio` are what this project's store is named by. */
export function sharedEmissions(ctx: Ctx, projectId: string, mediaId: string, file: string, audio?: HeardAudio): NonNullable<EmissionSource["shared"]> {
  let found: Promise<string | undefined> | undefined;
  const find = async () => {
    // Read now: the fingerprint can land while the recording is transcribed.
    const media = ctx.repos.projects.getMedia(mediaId);
    if (!media || media.projectId !== projectId) return;
    const own = await emissionStore(ctx, projectId, file, audio);
    if (own !== await emissionStore(ctx, projectId, mediaFilePath(ctx.paths.media(projectId), media), audio)) return;
    return fromSameRecording(ctx, media, "emissions", async other => {
      const store = await emissionStore(ctx, other.projectId, mediaFilePath(ctx.paths.media(other.projectId), other), audio);
      return await holdsAny(store) ? store : undefined;
    });
  };
  return () => found ??= find().catch(() => undefined);
}
