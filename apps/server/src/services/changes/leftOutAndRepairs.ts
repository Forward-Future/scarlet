import { namedTimelineEdits, type Task } from "@scarlet/shared";
import { appliedReviewChange, LEFT_OUT_READING, leftOutJoins, type Change, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { errorMessage } from "../../util.js";
import { runAttemptIds, runRoot } from "../runAttempts.js";
import { resolveBranchHeader } from "../branches.js";
import { LEFT_OUT_FOR_REVIEW } from "../reviewOnLatest.js";
import { resolveTimeline, storeVersion } from "../timeline.js";
import { putAway, SAVED_AGAIN, STALE_SAVE, threadOfChange } from "./common.js";
import { submitDialogueCuts } from "./dialoguePass.js";

/**
 * A dialogue pass is applied once. Another version of it that still waits is one a revision left behind: the edit has
 * moved past it, so its calls can't be made, and left open it asks the editor for them again and holds the next request
 * (2026-11-09). It is put away as replaced by the version that was applied.
 */
export function retireOtherVersions(ctx: Ctx, applied: Change): Change[] {
  if (applied.intent !== "suggestion" || !applied.cutReasons?.length) return [];
  const thread = threadOfChange(ctx, applied);
  // A version a finished revision replaced stays as it is: it holds nothing, and the applied pass's history reads through it.
  return ctx.repos.changes.select(`project_id = ? AND id != ? AND state IN ('ready','revising')
    AND json_extract(json, '$.intent') = 'suggestion'
    AND json_extract(json, '$.fromVersion') = ? AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) > 0
    AND (state = 'ready' OR (state = 'revising' AND NOT EXISTS (SELECT 1 FROM changes made JOIN tasks rv ON rv.id = json_extract(made.json, '$.taskId')
      WHERE made.project_id = changes.project_id AND rv.kind = 'revise' AND json_extract(rv.json, '$.context.changeId') = changes.id)))`,
    [applied.projectId, applied.id, applied.fromVersion])
    .filter(other => threadOfChange(ctx, other) === thread)
    .map(other => putAway(ctx, other, "Another version of this pass was applied.", applied.id));
}

/**
 * The footage an applied change left out as it built its version, with a version that plays it. A change that only
 * took footage out as cuts says so itself, and nothing is read for it. Never keeps a change from being applied.
 *
 * A first cut built on an empty timeline from the pieces to keep is read whole: the start of the recording, every
 * stretch between two pieces and the end it didn't use. It was once skipped as having nothing to read, and Matt's
 * 28-minute talking head, cut to 15 that way, listed none of its 104 cuts and said 20 s had come out (2026-11-23).
 */
export function leftOutOf(ctx: Ctx, project: Omit<Project, "media">, change: Change, head?: Timeline, applied?: Timeline): Change["leftOut"] {
  if (change.cutReasons?.length) return undefined;
  const whole = !!change.firstCut && !change.ops?.length;
  if (!whole && (!change.ops?.length || change.firstCut)) return undefined;
  if (change.ops?.length && change.ops.every(op => op.op === "rippleDelete")) return undefined;
  try {
    // A rebase or partial approval may have applied different versions. Always compare the original proposal.
    const before = head?.version === change.fromVersion ? head : resolveTimeline(ctx, project, change.fromVersion);
    const after = applied?.version === change.toVersion ? applied : resolveTimeline(ctx, project, change.toVersion);
    // A first cut that replaced a video already there is read from the versions either side, as any whole save is.
    if (whole && before.tracks.some(track => track.clips.length)) return { joins: [] };
    const sources = new Set(whole ? after.tracks.flatMap(track => track.clips.flatMap(clip => clip.kind === "media" ? [clip.mediaId] : [])) : []);
    const lengths = new Map(ctx.repos.projects.assets(project.id, sources).flatMap(asset => asset.duration ? [[asset.id, asset.duration] as const] : []));
    const found = leftOutJoins(before, after, project.settings.fps, whole ? lengths : undefined);
    if (!found) return { joins: [], reading: LEFT_OUT_READING };
    const original = storeVersion(ctx, project.id, found.original, { parent: change.fromVersion, description: LEFT_OUT_FOR_REVIEW });
    return { version: original.version, joins: found.joins, reading: LEFT_OUT_READING };
  } catch (err) {
    ctx.log(`[edit] couldn’t read the footage ${change.id} left out: ${errorMessage(err)}`);
    return undefined;
  }
}

const timingFields = new Set(["mediaId", "sourceIn", "sourceOut", "timelineIn", "timelineOut", "speed", "speedKeyframes", "freezeFrame", "reverse", "enabled", "audioFadeIn", "audioFadeOut"]);
const placementOps = new Set(["addClip", "removeClip", "moveClip", "splitClip", "rippleDelete", "rippleInsertGap", "addTrack", "removeTrack"]);
/** Remember unreadable legacy changes for this engine run so polling doesn't re-read and log them every time. */
const failedLeftOutReads = new WeakMap<Ctx, Set<string>>();

function changeProjectHeader(ctx: Ctx, fallback: Omit<Project, "media">, change: Change): Omit<Project, "media"> {
  const branch = change.branch ?? (change.taskId ? ctx.repos.tasks.get(change.taskId)?.context.branch : undefined);
  if (!branch || branch === fallback.branch) return fallback;
  try {
    return resolveBranchHeader(ctx, fallback.id, branch);
  } catch {
    return fallback;
  }
}

/**
 * Whether something is saved about a cut or a to-do the change gave no name: a Keep, a question, a request, or the edit in its
 * place. Each names it by its number in the list, and those come after the edits the change named, or the places it changed.
 */
function hasRefsByNumber(ctx: Ctx, change: Change): boolean {
  const first = namedTimelineEdits(change)?.length ?? (change.firstCut && !change.ops?.length ? 0 : appliedReviewChange(change).ranges.length);
  if ([...change.kept ?? [], ...change.flags ?? []].some(({ spot }) => spot >= first)) return true;
  const ref = [change.projectId, change.id, first];
  // `json_each` has a `json` column of its own, so each table's is named.
  return !!ctx.db.prepare(`SELECT 1 FROM changes, json_each(changes.json, '$.timelineEdits') AS e WHERE project_id = ?
      AND json_extract(e.value, '$.replaces.changeId') = ? AND json_extract(e.value, '$.replaces.spot') >= ?
    UNION ALL SELECT 1 FROM tasks WHERE project_id = ? AND json_extract(json, '$.context.changeId') = ? AND json_extract(json, '$.context.editIndex') >= ?
    UNION ALL SELECT 1 FROM tasks, json_each(tasks.json, '$.context.momentEdits') AS e WHERE project_id = ?
      AND json_extract(e.value, '$.changeId') = ? AND json_extract(e.value, '$.spot') >= ? LIMIT 1`).get(...ref, ...ref, ...ref);
}

/**
 * What a change left out, read again with this build's reading. A cut more or a cut less changes the number of every row after
 * it, and what was said about those rows is saved under their numbers: such a change keeps the cuts it is listed with.
 */
function leftOutAgain(ctx: Ctx, project: Omit<Project, "media">, change: Change): Change["leftOut"] {
  const found = leftOutOf(ctx, changeProjectHeader(ctx, project, change), change), was = change.leftOut;
  if (!found || !was) return found;
  const near = 0.5 / project.settings.fps;
  const same = found.joins.length === was.joins.length && found.joins.every(({ at }, i) => Math.abs(at - was.joins[i]!.at) <= near);
  return same || !hasRefsByNumber(ctx, change) ? found : { ...was, reading: LEFT_OUT_READING };
}

/** A previous reading could mark a real cut as empty. Revisit it when the editor opens this project or edit;
 * successful readings are stamped, so opening it again needs no timeline read. */
export function refreshEmptyLeftOut(ctx: Ctx, project: Omit<Project, "media">, change: Change): Change {
  if (change.state !== "approved" || !change.leftOut || change.leftOut.joins.length ||
      (change.leftOut.reading ?? 1) >= LEFT_OUT_READING || change.firstCut || change.cutReasons?.length || !change.ops?.length ||
      change.ops.every(op => op.op === "rippleDelete")) return change;
  if (failedLeftOutReads.get(ctx)?.has(change.id)) return change;
  // Levels, looks and markers cannot remove footage. Avoid loading both historical versions for these older edits.
  const couldCut = change.ops.some(op => op.op === "updateClip"
    ? op.patch && typeof op.patch === "object" && Object.keys(op.patch).some(k => timingFields.has(k))
    : placementOps.has(String(op.op)));
  if (!couldCut) return ctx.repos.changes.put({ ...change, leftOut: { ...change.leftOut, reading: LEFT_OUT_READING } });
  const leftOut = leftOutAgain(ctx, project, change);
  if (!leftOut) {
    let failed = failedLeftOutReads.get(ctx);
    if (!failed) failedLeftOutReads.set(ctx, failed = new Set());
    failed.add(change.id);
    return change;
  }
  return ctx.repos.changes.put({ ...change, leftOut });
}

/**
 * Read the footage left out by changes an earlier build applied without looking: a video built from the pieces to
 * keep showed none of what it left out as cuts (2026-11-12). Joins an earlier reading found are read again: reading 1
 * took a screen and a camera inset laid over a camera already cut for footage left out (2026-11-20), and reading 2
 * split crossfaded audio joins out of sync when opening them (2026-11-22), and reading 3 took a join whose sound was a
 * millisecond off its picture for a new one (2026-11-23). Runs once as Scarlet starts.
 */
export function recordLeftOutFootage(ctx: Ctx): void {
  const stale = (ctx.db.prepare(`SELECT json FROM changes INDEXED BY changes_left_out_reread_v${LEFT_OUT_READING} WHERE state = 'approved'
    AND json_array_length(json_extract(json, '$.leftOut.joins')) > 0 AND coalesce(json_extract(json, '$.leftOut.reading'), 1) < ${LEFT_OUT_READING}
    ORDER BY created_at`).all() as { json: string }[]).map(row => ctx.repos.changes.parse(row.json));
  for (const change of stale) {
    const project = ctx.repos.projects.header(change.projectId);
    const leftOut = project && leftOutAgain(ctx, project, change);
    if (!leftOut) continue;
    ctx.repos.changes.put({ ...change, leftOut });
    const was = change.leftOut!.joins.length;
    if (leftOut.joins.length !== was) ctx.log(`[edit] ${change.id} read again: ${was} stretches of footage were taken for left out, ${leftOut.joins.length} are`);
    else if (leftOut.version !== change.leftOut!.version) ctx.log(`[edit] ${change.id} read again: rebuilt the footage left out for review`);
  }
  // The index holds only the changes still to read. Left to choose, SQLite would read every applied change by its state.
  const built = (ctx.db.prepare(`SELECT json FROM changes INDEXED BY changes_left_out_unread WHERE state = 'approved'
    AND json_extract(json, '$.leftOut') IS NULL AND json_array_length(coalesce(json_extract(json, '$.ops'), '[]')) > 0
    AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) = 0 ORDER BY created_at`).all() as { json: string }[])
    .map(row => ctx.repos.changes.parse(row.json));
  // A first cut saved whole has no steps, and an earlier build read nothing for it (2026-11-23).
  const first = (ctx.db.prepare(`SELECT json FROM changes INDEXED BY changes_first_cut_unread WHERE state = 'approved'
    AND json_extract(json, '$.leftOut') IS NULL AND json_extract(json, '$.firstCut') = 1
    AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) = 0 ORDER BY created_at`).all() as { json: string }[])
    .map(row => ctx.repos.changes.parse(row.json)).filter(change => !change.ops?.length);
  for (const change of [...built, ...first]) {
    const project = ctx.repos.projects.header(change.projectId);
    // A first cut made of steps, or a change that only rippled footage out, has nothing to read. That is saved as
    // well, so the change isn't picked again at the next start.
    const nothing = !!change.ops?.length && (change.firstCut || change.ops.every(op => op.op === "rippleDelete"));
    const leftOut = nothing ? { joins: [] } : project && leftOutOf(ctx, changeProjectHeader(ctx, project, change), change);
    if (!leftOut) continue;
    ctx.repos.changes.put({ ...change, leftOut });
    if (leftOut.joins.length) ctx.log(`[edit] ${change.id} left out ${leftOut.joins.length} stretches of footage as it built the video: now shown as cuts`);
  }
}

/** Put away the versions of applied passes that an earlier build left waiting. Runs once as Scarlet starts. */
export function retireLeftoverPasses(ctx: Ctx): void {
  ctx.db.transaction(() => {
    // Only a project with a proposal still waiting can have one: its applied edits alone are read.
    const applied = ctx.repos.changes.select(`state = 'approved' AND project_id IN (SELECT project_id FROM changes WHERE state IN ('ready','revising'))
      AND json_extract(json, '$.intent') = 'suggestion' AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) > 0 AND EXISTS (SELECT 1 FROM changes o WHERE o.project_id = changes.project_id
        AND o.state IN ('ready','revising') AND json_extract(o.json, '$.intent') = 'suggestion' AND json_extract(o.json, '$.fromVersion') = json_extract(changes.json, '$.fromVersion'))`);
    for (const pass of applied) for (const left of retireOtherVersions(ctx, pass)) ctx.log(`[edit] ${left.id} put away: ${pass.id}, another version of the same pass, was applied`);
  }, "immediate")();
}

/**
 * Gather into one review the parts of a dialogue pass that an earlier build left waiting side by side, as the pass's
 * next part would have. Each part's staged cuts waited on its own, out of sight behind the latest, and held the next
 * request for calls nobody was shown (2026-11-10). The review goes on the current edit, under the run's latest part.
 * Runs once as Scarlet starts.
 */
export function foldStrandedPasses(ctx: Ctx): void {
  const runs = new Map<string, Change[]>();
  for (const change of ctx.repos.changes.select(`state = 'ready' AND json_extract(json, '$.intent') = 'suggestion'
      AND json_array_length(coalesce(json_extract(json, '$.cutReasons'), '[]')) > 0`)) {
    const task = change.id.endsWith("_review") && change.taskId ? ctx.repos.tasks.get(change.taskId) : undefined;
    if (!task) continue;
    const run = JSON.stringify([change.projectId, task.resumeRootId ?? task.id]);
    runs.set(run, [...runs.get(run) ?? [], change]);
  }
  const user = ctx.repos.users.primary();
  for (const parts of runs.values()) {
    if (parts.length < 2 || !user) continue;
    const latest = parts.reduce((a, b) => (b.createdAt ?? "") > (a.createdAt ?? "") ? b : a);
    const project = ctx.repos.projects.get(latest.projectId);
    // A pass made on another cut stays as it is until that cut is the one being edited.
    if (!project?.head || ctx.repos.tasks.get(latest.taskId!)?.context.branch !== project.branch) continue;
    try {
      const { changes } = submitDialogueCuts(ctx, user, project.id, { taskId: latest.taskId, fromVersion: project.head, cuts: [],
        description: latest.description, author: latest.author, noteIds: latest.noteIds }, { fold: true });
      ctx.log(`[edit] ${parts.length} parts of one dialogue pass waited side by side: folded into ${changes.map(c => c.id).join(", ")}`);
    } catch (error) {
      ctx.log(`[edit] Couldn't fold the ${parts.length} waiting parts of the dialogue pass ending in ${latest.id}: ${errorMessage(error)}`);
    }
  }
}

/**
 * Put away a save the video had moved on from, once the run that made it has saved its work again. Such a save is left
 * waiting for the editor in case nothing follows it. A pass whose first whole-video save was refused went on to save
 * the same work on the current video, and the refused one stayed behind as a proposal no one could see or use
 * (2026-11-11). One with nothing applied after it by its run still waits.
 */
export function retireStaleSaves(ctx: Ctx, task: Task): Change[] {
  const attempts = runAttemptIds(task.projectId, runRoot(task));
  const own = ctx.repos.changes.select(`project_id = ? AND json_extract(json, '$.taskId') IN (${attempts.sql})`, [task.projectId, ...attempts.params], "created_at ASC, rowid ASC");
  // In the order they were saved: two saves can share a millisecond, and only one made after the refused save replaces it.
  for (const [at, stale] of own.entries()) {
    if (stale.state !== "ready" || stale.intent !== "requested" || !stale.error?.startsWith(STALE_SAVE)) continue;
    const again = own.slice(at + 1).findLast(c => c.state === "approved" && c.intent === "requested");
    if (!again) continue;
    putAway(ctx, stale, SAVED_AGAIN, again.id);
    ctx.log(`[edit] ${stale.id} put away: its run saved the work again as ${again.id}`);
  }
  // A resumed run may have made all its dialogue cuts in earlier attempts. Reuse this read for the final review.
  return own.filter(change => change.state === "approved");
}
