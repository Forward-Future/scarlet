/**
 * What follows when the editor picks another audio track for a recording in Media. Everything that listens to the
 * recording reads the chosen track (`heardAudio`) and names what it keeps by it, so its waveform, scan pages, loudness
 * and the rest are read again on their next use. What is made ahead of time is made again here: the previews it plays
 * from, and its transcript. Words from the previous track are cleared when the selection changes.
 */
import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { heardAudio, heardAudioKey, mediaFilePath } from "@scarlet/render";
import { previewPixelHeight, type MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { humanDuration, logId } from "../logText.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { getTranscriptionProvider } from "../transcribe/index.js";
import { errorMessage } from "../util.js";
import { prepareSourceProxies, sourcePreviews } from "./sourcePreviews.js";
import { cancelTask, hasTranscript } from "./tasks.js";
import { startTranscription } from "./transcription.js";

type Media = MediaWithStatus & { projectId: string };

const heardKey = (media: MediaAsset) => JSON.stringify(heardAudioKey(heardAudio(media)));

/** Whether the two hear the same audio of their recording. */
export function hearsSameTrack(a: MediaAsset, b: MediaAsset) {
  return heardKey(a) === heardKey(b);
}

/**
 * Make a video's preview (`proxies/<id>.mp4`) again from the track it hears now. Nothing is published if the track
 * changes again meanwhile: the next change makes its own.
 */
export async function remakeTrackPreview(ctx: Ctx, media: Media) {
  if (media.kind !== "video" || media.previewMode || media.status !== "ready") return;
  const proxy = join(ctx.paths.proxies(media.projectId), `${media.id}.mp4`);
  const temp = `${proxy}.${randomUUID()}.part.mp4`;
  const signal = ctx.mediaSignal(media.projectId);
  const height = previewPixelHeight(media, ctx.settings().render.previewHeight);
  const began = performance.now();
  try {
    await ctx.render.makeProxy(mediaFilePath(ctx.paths.media(media.projectId), media), temp, { height, audioTrack: media.audioTrack, signal,
      onFallback: stage => ctx.log(`[media] proxy_fallback media=${logId(media.id)} project=${logId(media.projectId)} height=${height} stage=${stage}`) });
    const current = ctx.repos.projects.getMedia(media.id);
    if (!current || current.path !== media.path || current.storage !== media.storage ||
        current.status !== "ready" || current.previewMode || !hearsSameTrack(current, media)) {
      ctx.log(`[media] ${media.id} preview of audio track ${heardKey(media)} set aside: the recording or track changed while it was made`);
      return;
    }
    await rename(temp, proxy);
    ctx.log(`[media] ${media.id} preview remade from audio track ${heardKey(media)} at ${height}p in ${humanDuration(performance.now() - began)}`);
    ctx.bus.publish({ type: "media.previewReady", projectId: media.projectId, mediaId: media.id });
  } catch (error) {
    // A pause or Trash stops it; the preview then plays from parts made on demand, which hear the chosen track too.
    if (!signal.aborted) ctx.log(`[media] ${media.id} couldn’t make its preview of the chosen audio track: ${errorMessage(error)}`);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

/** Make again, from the track `after` hears, what `before` made from the track it heard. */
export async function afterAudioTrackChange(ctx: Ctx, before: Media, after: Media) {
  if (hearsSameTrack(before, after)) return;
  const { projectId } = after;
  ctx.log(`[media] ${after.id} hears audio track ${heardKey(after)} instead of ${heardKey(before)}`);

  // The transcript. A run on the old track stops, and the old track's words are cleared so Scarlet never edits or
  // displays a different track's transcript. If a transcription service is set up, transcribe the new track now.
  const selected = () => {
    const current = ctx.repos.projects.getMedia(after.id);
    return current && current.path === after.path && hearsSameTrack(current, after) ? current : undefined;
  };
  const change = ctx.db.transaction(() => {
    const current = selected();
    if (!current) return;
    const running = ctx.repos.tasks.runningTranscriptions(projectId, after.id);
    if (!running.length && !hasTranscript(ctx, after.id) && !current.transcriptId) return { running };
    for (const task of running) cancelTask(ctx, task);
    ctx.db.prepare("DELETE FROM transcripts WHERE media_id = ?").run(after.id);
    ctx.db.prepare("DELETE FROM transcription_work WHERE media_id = ?").run(after.id);
    ctx.db.prepare("DELETE FROM transcription_chunks WHERE media_id = ?").run(after.id);
    const { status, error, projectId: _p, transcriptId: _t, lastTranscription: _l, ...rest } = current;
    const saved = ctx.repos.projects.putMedia(current.projectId, rest, status, error);
    ctx.bus.publish({ type: "media.updated", projectId: current.projectId, media: saved });
    return { running, saved };
  }, "immediate")();
  if (!change) return;
  // Register the replacement before yielding. A quick second switch must see the request to transcribe even
  // if the original had not saved its first words. Cancelled workers cannot publish under the new task's id.
  if (change.saved && change.saved.hasAudio !== false && getTranscriptionProvider(ctx)) {
    const { status: _s, error: _e, ...asset } = change.saved;
    // While the project's media work is paused this waits, as an interrupted transcript does, for Resume.
    const { done } = startTranscription(ctx, projectId, asset, undefined, "interrupt");
    ctx.track(done.catch(() => null), projectId);
  } else if (change.saved) {
    ctx.log(`[transcribe] ${after.id} cleared the transcript of its previous audio track: nothing is set up to transcribe the new track`);
  }
  for (const task of change.running) await ctx.transcriptions.get(task.id)?.done.catch(() => null);

  // The previews. Those made from the old track are this file's alone (a copy of the recording under its hash may hear
  // another track), so they go, and the new track's are made.
  const old = await sourcePreviews.filesOf(ctx, before).catch(error => {
    // Not finding them leaves the old track's previews on disk until a sweep, not wrong ones in use: names follow the track.
    ctx.log(`[media] ${after.id} couldn't list the previews of its previous audio track: ${errorMessage(error)}`);
    return [];
  });
  // Older recordings share one preview filename across tracks. A later selection may have already replaced it.
  if (!selected()) return;
  await Promise.all(old.map(path => rm(path, { recursive: true, force: true })
    .catch(error => ctx.log(`[media] ${after.id} left ${path} behind: ${errorMessage(error)}`))));
  if (after.kind === "video" && selected()) {
    ctx.track(remakeTrackPreview(ctx, after), projectId)
      .catch(error => ctx.log(`[media] track-preview-failed id=${logId(after.id)} project=${logId(projectId)} ${errorMessage(error)}`));
    prepareSourceProxies(ctx, [after.id]);
  }
}
