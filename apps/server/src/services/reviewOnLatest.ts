import { reviewCopy, type Timeline } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";
import { storeVersion } from "./timeline.js";

/** Each earlier version as it reads on a latest one, by project, version and latest version: null where it can't. */
const copies = new Map<string, string | null>();
const COPIES_KEEP = 4_000;

/**
 * The version a cut's review plays and shows is the latest video with the cut's footage put back, not the video as it
 * was when the cut was made: a screen and camera inset, a punch-in or a caption laid in since shows around it too
 * (2026-11-30). Its clock is the earlier version's, so where the cut is on it doesn't change. A version that can't be
 * read that way (a passage retimed since) stays as it was.
 */
export function reviewOnLatest(ctx: Ctx, projectId: string, head: Timeline, fps: number, edits: ThreadEdit[],
  read: (version: string) => Timeline | undefined): ThreadEdit[] {
  if (!head.version || !edits.some(e => e.beforeCut)) return edits;
  return edits.map(edit => {
    if (!edit.beforeCut || edit.beforeCut.version === head.version) return edit;
    const version = latestCopy(ctx, projectId, head, fps, edit.beforeCut.version, read);
    return version && version !== edit.beforeCut.version ? { ...edit, beforeCut: { ...edit.beforeCut, version } } : edit;
  });
}

function latestCopy(ctx: Ctx, projectId: string, head: Timeline, fps: number, version: string, read: (version: string) => Timeline | undefined) {
  const key = JSON.stringify([projectId, version, head.version, fps]);
  if (copies.has(key)) return copies.get(key)!;
  let made: string | null = null;
  try {
    const base = read(version);
    const copy = base && reviewCopy(base, head, fps);
    if (copy) made = copy === head ? head.version! : storeVersion(ctx, projectId, copy,
      { parent: head.version!, description: "Footage left out, for review, on the latest version" }).version!;
  } catch (err) {
    ctx.log(`[edit] couldn’t lay ${version} on the latest version ${head.version}: ${errorMessage(err)}`);
  }
  if (copies.size >= COPIES_KEEP) copies.delete(copies.keys().next().value!);
  copies.set(key, made);
  return made;
}
