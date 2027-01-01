/**
 * A recording's aligner emissions (transcribe/emissions.ts), read while CrisperWhisper still reads its words.
 *
 * Placing words on the audio is mostly this one reading of the recording, which needs no words, yet it began only once
 * the last word was in: 17.4 s for 16 minutes of speech, and 0.4 s with the emissions there (M3 Ultra, 2026-12-16). It
 * shares the GPU with CrisperWhisper and slows it meanwhile, so it is done only on a computer with room for a second
 * worker (crisperWorker.ts), and nothing new is begun while the editor is active. The aligner took 3 to 6 GB, so it
 * begins once CrisperWhisper's workers have the memory they need, and isn't kept while one waits for more.
 *
 * Nobody knows yet which windows the words will need, and a window missing from the recording's store means that nobody
 * spoke there (transcriptHoles.ts). So these go in a file of their own. Alignment takes the ones it needs from it and
 * infers what it lacks, and the store ends up as if they had never been read ahead.
 */
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { HeardAudio } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { crisperWorker } from "../transcribe/crisperWorker.js";
import { FRAME_SECONDS, planChunks } from "../transcribe/ctcAlign.js";
import { EmissionFile } from "../transcribe/emissions.js";
import { measureInTurn, openWav } from "../transcribe/wordAlign.js";
import { errorMessage } from "../util.js";
import { audioLane } from "./audioWork.js";
import { editorFirst } from "./editorFirst.js";
import { emissionStore } from "./recordingAudio.js";
import { sharedEmissions } from "./sharedEmissions.js";

/** Windows of at most 30 s read in one turn of the audio lane, so other work waits no longer than for a short turn of alignment. */
const WINDOWS_A_TURN = 4;
/** How often it looks again for an editor who has stopped, or for memory. */
const LOOK_AGAIN_MS = 2_000;

export interface EmissionsAhead {
  file: string;
  /** Begin no more. Resolves once what is being read is read, or its transcription was stopped. */
  stop(): Promise<void>;
  /** Stop, delete the file and let the helper go. */
  remove(): Promise<void>;
}

/** Begin reading `wav`, the whole decode of the track of `source` that is heard, which must stay until `stop` resolves. */
export function readEmissionsAhead(ctx: Ctx, projectId: string, mediaId: string,
  { source, audio, wav, signal }: { source: string; audio?: HeardAudio; wav: string; signal: AbortSignal }): EmissionsAhead {
  // Beside the store, and named like its other working files, which the leftover sweep clears.
  const file = join(ctx.paths.waveforms(projectId), `emissions-${randomUUID()}.part`);
  const release = audioWorker.keep(() => crisperWorker.memory() !== "wanted");
  const enough = new AbortController(), until = AbortSignal.any([signal, enough.signal]);
  async function readAll() {
    const decoded = await openWav(wav);
    const { samples } = decoded;
    await decoded.close();
    const windows = planChunks(samples);
    // A recording transcribed before has the windows its words needed.
    const saved = await EmissionFile.open(await emissionStore(ctx, projectId, source, audio));
    let missing = saved?.samples === samples ? saved.missing(0, saved.frames) : [...windows.keys()];
    await saved?.close();
    // Alignment takes what another project has of the same recording.
    const elsewhere = missing.length ? await sharedEmissions(ctx, projectId, mediaId, source, audio)() : undefined;
    const shared = elsewhere && await EmissionFile.open(elsewhere).catch(() => null);
    if (shared) {
      if (shared.samples === samples) {
        const lacking = new Set(shared.missing(0, shared.frames));
        missing = missing.filter(index => lacking.has(index));
      }
      await shared.close();
    }
    while (missing.length) {
      await ctx.renders.waitForMediaRoom(projectId, until);
      const began = await audioLane(ctx).run({ mediaId, kind: "alignment" }, until, async () => {
        if (editorFirst.editorActive() || crisperWorker.memory() !== "held") return false;
        const ranges = missing.splice(0, WINDOWS_A_TURN).map(index => {
          const [from, to] = windows[index]!.keep;
          return { start: from * FRAME_SECONDS, end: to * FRAME_SECONDS };
        });
        await measureInTurn(ctx, { file, wav: async () => wav }, ranges, signal);
        return true;
      });
      if (!began) await sleep(LOOK_AGAIN_MS, undefined, { signal: until });
    }
  }
  const reading = readAll().catch(error => {
    if (!until.aborted) ctx.log(`[transcribe] ${mediaId}: couldn’t read its letters ahead of its words, so alignment reads them: ${errorMessage(error)}`);
  });
  const stop = () => { enough.abort(); return reading; };
  return { file, stop, async remove() {
    await stop();
    release();
    await rm(file, { force: true });
  } };
}
