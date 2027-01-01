/**
 * Tagging a recording, opening it in another app, or copying it back from a backup gives its file new times and leaves
 * its bytes alone. What Scarlet made from it is named by its fingerprint, which counts only while the file's times are
 * the ones recorded with it. Here the file is read once more, and only when every byte is the same are the new times
 * recorded: until then nothing made earlier is used, and a file that turns out different is new, as it always was.
 */
import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { mediaFilePath } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { isValidSha256, quickFingerprint, readCachedFingerprint, writeCachedFingerprint } from "../devices/fileFingerprints.js";
import { clip, humanDuration, logId } from "../logText.js";
import { errorMessage, sameStamp, type FileStamp } from "../util.js";
import { computerCrowded } from "./computerLoad.js";
import { editorFirst } from "./editorFirst.js";

type ProjectMedia = MediaAsset & { projectId: string };

/** The coarsest clock a drive keeps its files' times by (FAT). Within it, a second save can leave the times as they were. */
const CLOCK_MS = 2000;
/** While the editor waits for something, or the computer has no room, one of this many moments goes to reading. */
const TICK_MS = 100, SHARE = 4;

type Check = { done: Promise<boolean>; left: number };
/** One recording is read at a time, however many were tagged together. `rate` is what this one comes in at, bytes a millisecond. */
type Lane = { checks: Map<string, Check>; last: Promise<unknown>; rate?: number };
const lanes = new WeakMap<Ctx, Lane>();

const stampOf = ({ size, mtimeMs, ctimeMs }: FileStamp): FileStamp => ({ size, mtimeMs, ctimeMs });

/**
 * The file's times as just looked up, where they aren't the ones its fingerprint was recorded with and its size is.
 * Undefined for a file that isn't there, one of another size, and one whose fingerprint was never recorded with its times.
 */
export function otherTimes(media: MediaAsset, info: Stats | undefined): FileStamp | undefined {
  const recorded = media.fingerprintStamp;
  if ((media.kind !== "video" && media.kind !== "audio") || !recorded || !isValidSha256(media.hash)) return;
  return info?.isFile() && info.size === recorded.size && !sameStamp(info, recorded) ? stampOf(info) : undefined;
}

export async function changedTimes(ctx: Ctx, media: ProjectMedia): Promise<FileStamp | undefined> {
  return otherTimes(media, await stat(mediaFilePath(ctx.paths.media(media.projectId), media)).catch(() => undefined));
}

/**
 * Whether the recording's file still holds the bytes it was fingerprinted from, read again if its times changed. When it
 * does, its new times are recorded. False when it doesn't, and when that couldn't be told: it went away, was still
 * being written, or its project's media work was paused.
 */
export function sameBytes(ctx: Ctx, media: ProjectMedia, signal?: AbortSignal): Promise<boolean> {
  let lane = lanes.get(ctx);
  if (!lane) lanes.set(ctx, lane = { checks: new Map(), last: Promise.resolve() });
  const { checks } = lane, key = JSON.stringify([media.id, media.path, media.hash]);
  let check = checks.get(key);
  if (!check) {
    const stop = ctx.mediaSignal(media.projectId), own: Check = { left: media.fingerprintStamp?.size ?? 0, done: Promise.resolve(false) };
    const turn = lane.last.then(() => stop.aborted ? false : prove(ctx, lane, own, media, stop)).catch((error: unknown) => {
      if (!stop.aborted) ctx.log(`[media] ${logId(media.id)}: couldn’t check whether its file is the same: ${clip(errorMessage(error))}`);
      return false;
    }).finally(() => { checks.delete(key); lane.rate = undefined; });
    lane.last = turn;
    own.done = ctx.track(turn, media.projectId);
    checks.set(key, check = own);
  }
  return until(check.done, signal);
}

/** `promise`, or the signal's reason as soon as it aborts: the read goes on for whoever else it is for. */
function until<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/**
 * Give the recordings whose times changed up to `ms` to be proven the same, for work that would otherwise be done over.
 * It returns as soon as the reading is seen to need longer. The reading goes on, and the next work has its answer.
 */
export async function sameBytesWithin(ctx: Ctx, media: readonly ProjectMedia[], ms: number, signal: AbortSignal): Promise<void> {
  if (!media.length) return;
  const started = performance.now();
  let settled = false;
  const all = Promise.all(media.map(asset => sameBytes(ctx, asset))).then(() => { settled = true; });
  const lane = lanes.get(ctx)!;
  while (!settled && !signal.aborted) {
    const spent = performance.now() - started;
    const left = [...lane.checks.values()].reduce((sum, check) => sum + check.left, 0);
    if (spent >= ms || (lane.rate && spent + left / lane.rate > ms)) return;
    await Promise.race([all, delay(Math.min(TICK_MS, ms - spent), undefined, { signal }).catch(() => {})]);
  }
}

async function prove(ctx: Ctx, lane: Lane, check: Check, asked: ProjectMedia, signal: AbortSignal): Promise<boolean> {
  const media = ctx.repos.projects.getMedia(asked.id);
  if (!media || media.path !== asked.path || media.storage !== asked.storage || media.hash !== asked.hash || !media.hash || !media.fingerprintStamp) return false;
  const file = mediaFilePath(ctx.paths.media(media.projectId), media), recorded = media.fingerprintStamp;
  // Another check, or another engine, may have recorded these times while this one waited its turn.
  let before = await stat(file);
  if (sameStamp(before, recorded)) return true;
  if (!await changedTimes(ctx, media)) return false;
  const real = await realpath(file), known = readCachedFingerprint(ctx, real, before)?.sha256;
  // Read before and found to be another recording. Never the other way round: only a read made now says it is the same.
  if (known && known !== media.hash) return false;

  for (let again = false; ; again = true) {
    // A save in the same tick of the drive's clock as this look would leave the times as they are.
    const age = Date.now() - Math.max(before.mtimeMs, before.ctimeMs);
    if (age < CLOCK_MS) {
      await delay(Math.min(CLOCK_MS, CLOCK_MS - age), undefined, { signal });
      before = await stat(file);
      if (before.size !== recorded.size) return false;
    }
    const started = performance.now();
    const digest = await hashQuietly(ctx, file, bytes => {
      check.left = Math.max(0, before.size - bytes);
      lane.rate = bytes / Math.max(1, performance.now() - started);
    }, signal);
    const after = await stat(file);
    if (after.ino !== before.ino || !sameStamp(after, before)) {
      // Tagged or opened while it was read: once more. Still changing after that, it isn't one to trust yet.
      if (again || after.size !== recorded.size) return false;
      check.left = after.size;
      before = after;
      continue;
    }
    const same = digest === media.hash;
    ctx.log(`[media] recording_checked media=${logId(media.id)} project=${logId(media.projectId)} bytes=${before.size} outcome=${same ? "same" : "different"} in ${humanDuration(performance.now() - started)}`);
    if (!same) {
      // So it isn't read whole again after every start of Scarlet.
      const quick = await quickFingerprint(real, signal).catch(() => undefined);
      if (quick && sameStamp(quick, before)) writeCachedFingerprint(ctx, { ...quick, sha256: digest });
      return false;
    }
    return record(ctx, media, stampOf(before));
  }
}

/** The new times alone, and only on the record they were checked for: a Locate or another engine can have saved one meanwhile. */
function record(ctx: Ctx, { id, projectId, path, hash, storage, fingerprintStamp }: ProjectMedia, stamp: FileStamp): boolean {
  const saved = ctx.db.transaction(() => {
    const current = ctx.repos.projects.getMedia(id);
    if (!current || current.path !== path || current.hash !== hash || current.storage !== storage || !current.fingerprintStamp) return;
    if (sameStamp(current.fingerprintStamp, stamp)) return true;
    if (!sameStamp(current.fingerprintStamp, fingerprintStamp!)) return;
    ctx.db.prepare("UPDATE media SET json = json_set(json, '$.fingerprintStamp', json(?)) WHERE id = ?").run(JSON.stringify(stamp), id);
    return true;
  }, "immediate")();
  if (!saved) return false;
  const media = ctx.repos.projects.getMedia(id);
  if (media) ctx.bus.publish({ type: "media.updated", projectId, media });
  return true;
}

/** Hash a file nobody asked to have read: a quarter of the pace while the editor waits for something or the computer is full. */
async function hashQuietly(ctx: Ctx, file: string, told: (bytes: number) => void, signal: AbortSignal): Promise<string> {
  const hold = new Int32Array(new SharedArrayBuffer(4));
  let tick = 0;
  const pace = () => {
    Atomics.store(hold, 0, (editorFirst.asking() || computerCrowded()) && ++tick % SHARE ? 1 : 0);
    Atomics.notify(hold, 0);
  };
  pace();
  const timer = setInterval(pace, TICK_MS);
  timer.unref?.();
  try { return await ctx.render.hashFile(file, told, signal, { hold }); }
  finally { clearInterval(timer); }
}
