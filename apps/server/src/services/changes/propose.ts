import { resolveLutFile } from "@scarlet/render";
import { addedTodoMarkers, adjustmentReview, afterRemoval, boundedRippleOps, changeEdits, classifyEdits, cutAnchorOn, cutScope, driftOp, editMarkerIds, isManualRevisionRequest, markedStretches, NAMED_SLACK, namesOnFrames, onLimits, reviewItemPath, rippleDrift, selectedRange, selectionPlacements, todoRowLabel, unlistedTodoMarkers, type ProposeChangeRequest, type User } from "@scarlet/shared";
import {
  applyOpInPlace,
  applyOps,
  assignSpots,
  bulkSweepOnly,
  commonEditKind,
  clipById,
  clipRange,
  cutSliverLimit,
  describeDiff,
  diffTimelines,
  frameAligned,
  frameAlignedRemoval,
  independentClipSpots,
  independentCutSpots,
  newId,
  onFrame,
  OpError,
  pictureSyncOnly,
  snapRangeToCutJoins,
  stopAtCutJoins,
  timelineCutJoins,
  timelineDuration,
  WritableTimeline,
  type Change,
  type Clip,
  type JoinFades,
  type Timeline,
  type TimeRange,
} from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { now } from "../../db.js";
import { badRequest, conflict, HttpError } from "../../errors.js";
import { errorMessage, round3 } from "../../util.js";
import { authorName, logActivity, quote } from "../activity.js";
import { notify } from "../notify.js";
import { refreshMediaProjection } from "../mediaProjection.js";
import { removalOutsideSelection, rippleOutsideSelection } from "../selectedRemoval.js";
import { guardMediaFollowUp } from "../importedFootage.js";
import { guardReviewRepair, library, requestedByEditor } from "../reviewRepair.js";
import { markedPictures } from "../repairReach.js";
import { lutName, nameLuts } from "../luts.js";
import { editsDialogue, FINISHED_TASK } from "../tasks.js";
import { branchHead, ensureBranchHead, resolveBranchHeader } from "../branches.js";
import { resolveTimeline, storeValidatedVersion } from "../timeline.js";
import { anchorOriginal, authorFor, editorAskedSince, putAway, saveChange, threadOf } from "./common.js";
import { framedVisualEdit, mergeSameMomentEdits } from "./sameMoment.js";
import { fadeJoins, proposalJoins } from "./joinCrossfades.js";
import { alternativeAlreadyChosen, approveChange, rejectChange } from "./lifecycle.js";
import { fillTodo } from "./todoFill.js";
import { scheduleSpotCheck, spotWindows } from "./spotChecks.js";
import { assertStagedCallsStand, requireUnscopedEdit } from "./stagedCutLineage.js";
import { checkFramingReads } from "./framingReads.js";

export interface ProposeResult {
  duration: number;
  diffDescription: string[];
  change: Change;
  timeline: Timeline;
  /** Removals inside a selected passage that the engine put on whole frames: what was asked and what was removed. */
  onWholeFrames?: Array<{ asked: [number, number]; removed: [number, number] }>;
  /**
   * A requested edit that could not go onto the video: it was written on `fromVersion`, and since then something else
   * changed the same footage. `reason` says what met and where, and `currentVersion` is the video as it is now.
   */
  notApplied?: { reason: string; currentVersion: string; editorAsked?: string[] };
}

const WITHDRAWN = "Replaced by a later option from the same request.";

const LUT_INTERPOLATIONS = new Set(["nearest", "trilinear", "tetrahedral", "pyramid", "prism", "0", "1", "2", "3", "4"]);

function enabledLutEffects(timeline: Timeline): Array<{ file?: string; interp?: unknown }> {
  const out: Array<{ file?: string; interp?: unknown }> = [];
  const collect = (effects?: Timeline["tracks"][number]["effects"]) => {
    for (const effect of effects ?? []) {
      if (effect.enabled === false || effect.type !== "lut") continue;
      const p = effect.params ?? {};
      const file = typeof p.file === "string" ? p.file : typeof p.path === "string" ? p.path : undefined;
      out.push({ file, interp: p.interp });
    }
  };
  for (const track of timeline.tracks) {
    collect(track.effects);
    for (const clip of track.clips) if ("effects" in clip) collect(clip.effects);
  }
  return out;
}

/**
 * Reject newly introduced `lut` effects whose `.cube`/`.3dl` file cannot be resolved in the project's media,
 * saved LUT library, or style guides. Keeps a single broken LUT proposal from poisoning every frame and render.
 * Pre-existing broken LUTs on `base` are tolerated so unrelated edits can still proceed or remove them.
 */
function assertLutsExist(ctx: Ctx, projectId: string, next: Timeline, base: Timeline) {
  const nextLuts = enabledLutEffects(next);
  if (!nextLuts.length) return;
  const mediaRoot = ctx.paths.media(projectId);
  const lutRoots = ctx.paths.lutRoots;
  const inheritedBroken = new Set<string>();
  for (const lut of enabledLutEffects(base)) {
    if (lut.file && !resolveLutFile(lut.file, mediaRoot, lutRoots)) inheritedBroken.add(lut.file).add(lutName(ctx, projectId, lut.file));
  }
  for (const lut of nextLuts) {
    if (lut.interp !== undefined) {
      const mode = typeof lut.interp === "number" ? String(lut.interp) : lut.interp;
      if (!(typeof mode === "string" && LUT_INTERPOLATIONS.has(mode))) {
        throw badRequest("invalid_lut", `Invalid LUT interpolation "${String(lut.interp)}".`, { interp: lut.interp });
      }
    }
    if (!lut.file) continue;
    if (!resolveLutFile(lut.file, mediaRoot, lutRoots) && !inheritedBroken.has(lut.file)) {
      throw badRequest(
        "invalid_lut",
        `LUT file "${lut.file}" was not found in the project's media, saved LUTs, or styles. Import the .cube/.3dl file first or use a saved LUT path.`,
        { file: lut.file },
      );
    }
  }
}

class MissingSphericalProjection extends HttpError {
  constructor(readonly clips: { clipId: string; mediaId: string }[]) {
    const first = clips[0]!;
    super(400, "unsupported_projection", `Clip ${first.clipId} needs a tagged equirectangular 360° video to use a spherical camera.`, first);
  }
}

function assertMediaExists(ctx: Ctx, timeline: Timeline, base: Timeline) {
  const clips = new Map<string, string>();
  const sphericalClips = new Map<string, string>();
  for (const track of timeline.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media") continue;
    if (!clips.has(clip.mediaId)) clips.set(clip.mediaId, clip.id);
    if (clip.sphericalCamera) sphericalClips.set(clip.mediaId, clip.id);
  }
  if (!clips.size) return;
  const gone = ctx.db.prepare(`SELECT src.value AS id, m.removed_at AS removed FROM json_each(?) src
    LEFT JOIN media m ON m.id = src.value AND m.project_id = ? WHERE m.id IS NULL OR m.removed_at IS NOT NULL ORDER BY src.key`)
    .all(JSON.stringify([...clips.keys()]), timeline.projectId) as { id: string; removed: string | null }[];
  // A video that already plays a removed file can still be edited.
  const missing = gone.find(m => !m.removed || !base.tracks.some(t => t.clips.some(c => c.kind === "media" && c.mediaId === m.id)));
  if (missing) {
    const clipId = clips.get(missing.id)!;
    if (missing.removed) throw badRequest("media_removed", "This file was removed. Restore it in Media to use it again.", { clipId, mediaId: missing.id });
    throw badRequest("unknown_media", `clip ${clipId} references unknown media ${missing.id}`, { clipId, mediaId: missing.id });
  }
  const unverified = [...sphericalClips].flatMap(([mediaId, clipId]) =>
    ctx.repos.projects.getMedia(mediaId)?.projection === "equirectangular" ? [] : [{ clipId, mediaId }]);
  if (unverified.length) throw new MissingSphericalProjection(unverified);
}

/** Probe outside the transaction, then recheck the proposal and its permissions in a fresh save. */
export async function proposeChangeWithProjectionRefresh(ctx: Ctx, user: User, projectId: string, body: ProposeChangeRequest,
  signal: AbortSignal, checkAttempt: () => void): Promise<ProposeResult> {
  try {
    return proposeChange(ctx, user, projectId, body, checkAttempt);
  } catch (error) {
    if (!(error instanceof MissingSphericalProjection)) throw error;
    for (const clip of error.clips) {
      if (await refreshMediaProjection(ctx, projectId, clip.mediaId, signal) !== "equirectangular")
        throw new MissingSphericalProjection([clip]);
    }
    signal.throwIfAborted();
    return proposeChange(ctx, user, projectId, body, checkAttempt);
  }
}

export function proposeChange(ctx: Ctx, user: User, projectId: string, body: ProposeChangeRequest, checkAttempt?: () => void): ProposeResult {
  // Recovery, review and subscribers must see the proposal and its task link together.
  return ctx.db.transaction(() => {
    checkAttempt?.();
    requireUnscopedEdit(ctx, body.taskId ? ctx.repos.tasks.get(body.taskId) : undefined);
    const withdrawn = withdrawable(ctx, projectId, body);
    const placed = opsOnWholeFrames(ctx, projectId, body);
    const aligned = placed !== body && placed.ops && body.ops && body.timelineEdits
      ? { ...placed, timelineEdits: namesOnFrames(body.timelineEdits, body.ops, placed.ops) } : placed;
    const result = persistProposal(ctx, user, projectId, aligned);
    for (const earlier of withdrawn) putAway(ctx, earlier, WITHDRAWN, result.change.id);
    // Inside a selected passage the engine places each removal itself, so the agent is told each one it moved.
    if (!aligned.range || !body.ops || aligned.ops?.length !== body.ops.length) return result;
    const onWholeFrames = body.ops.flatMap((op, i) => {
      const saved = aligned.ops![i]!;
      if (op.op !== "rippleDelete" || saved.op !== "rippleDelete") return [];
      return Math.abs(op.start - saved.start) > 1e-6 || Math.abs(op.end - saved.end) > 1e-6
        ? [{ asked: [op.start, op.end] as [number, number], removed: [round3(saved.start), round3(saved.end)] as [number, number] }] : [];
    });
    return onWholeFrames.length ? { ...result, onWholeFrames } : result;
  }, "immediate")();
}

/**
 * The earlier options a proposal withdraws. An agent sees how a suggestion or an alternative looks only once it is
 * saved, so it saves drafts; with no way to take one back, a cold-open request left the editor six options to play,
 * three of them drafts, where it meant to offer three (2026-11-15). Only the request's own options that still wait for
 * the editor can go: anything they have decided, and anything another request made, stays as it is.
 */
function withdrawable(ctx: Ctx, projectId: string, body: ProposeChangeRequest): Change[] {
  return [...new Set(body.withdraws ?? [])].map(id => {
    const earlier = ctx.repos.changes.get(id);
    if (!body.taskId || !earlier || earlier.projectId !== projectId || earlier.taskId !== body.taskId || earlier.state !== "ready" ||
        !["suggestion", "alternative"].includes(earlier.intent ?? "")) {
      throw badRequest("invalid_withdrawal", `${id} isn't a suggestion or alternative of this request that is waiting for the editor, so it can't be withdrawn.`);
    }
    // Only an unanswered draft can be withdrawn. A dialogue save carries the editor’s choices forward.
    if (earlier.cutChoices?.length || earlier.adjustedCut || earlier.applyWhenDone)
      throw badRequest("invalid_withdrawal", `${id} holds a dialogue review. Revise the dialogue cuts so the editor's decisions carry forward.`);
    return earlier;
  });
}

/**
 * An agent's ripple removals land on whole frames, as its dialogue cuts do. A removal that ends between two frames
 * leaves the tracks after it a fraction of a frame apart, which shows as one black frame at the join: twice an agent
 * found that by inspecting frames, and redoing its cuts by hand took one pass seven minutes (2026-11-07). A removal
 * that runs to the end of the edit keeps its end, which need not be on a frame.
 *
 * Every other time an agent gives within a millisecond of a frame is that frame. Tools print times to four decimals,
 * so a gap opened at 1248.7667 s for frame 37,463 put every later clip 33 microseconds off the frames, and each
 * removal after it left a clip that long behind (2026-11-08).
 */
function opsOnWholeFrames(ctx: Ctx, projectId: string, body: ProposeChangeRequest): ProposeChangeRequest {
  const task = body.taskId ? ctx.repos.tasks.get(body.taskId) : undefined;
  if (!task && !body.range) return body;
  const branch = task?.context.branch ?? body.branch;
  const project = branch ? resolveBranchHeader(ctx, projectId, branch, body.branchId) : ctx.repos.projects.header(projectId);
  const version = body.fromVersion ?? project?.head;
  if (!project || !version) return body;
  if (body.range || (selectedRange(task?.context) && body.ops?.every(op => op.op === "rippleDelete" && !op.trackIds))) {
    const base = resolveTimeline(ctx, project, version);
    const anchor = task?.context ?? {};
    const original = anchorOriginal(ctx, project, anchor, base);
    try {
      const range = cutScope(base, cutAnchorOn(anchor, base, original), body.range);
      if (!body.ops?.length || body.timeline) throw new Error("A bounded ripple edit takes synchronized ripple removals on an existing timeline.");
      return { ...body, range, ops: boundedRippleOps(body.ops, range, project.settings.fps, timelineDuration(base), base) };
    } catch (error) {
      throw badRequest("cut_scope", errorMessage(error));
    }
  }
  if (!body.ops?.length) return body;
  const row = ctx.db.indexed("SELECT duration FROM timeline_versions INDEXED BY timeline_versions_meta WHERE project_id = ? AND version = ?",
    s => s.get(projectId, version)) as { duration: number | null } | undefined;
  if (!row) return body;
  const fps = project.settings.fps;
  // Old versions may lack the duration saved with the timeline. Only a removal needs its end.
  let duration = row.duration;
  const near = <T extends object>(o: T, keys: string[], rate = fps): T => {
    const values = o as Record<string, unknown>;
    const moved = keys.filter(k => typeof values[k] === "number" && onFrame(values[k], rate) !== values[k]);
    return moved.length ? { ...o, ...Object.fromEntries(moved.map(k => [k, onFrame(values[k] as number, rate)])) } : o;
  };
  // Lazily read per-media frame rates so sourceIn/sourceOut snap to each clip's own frame clock rather than
  // shifting a 24fps/25fps B-roll trim onto a 29.97fps project frame (which can cross a scene cut by up to 1 ms).
  let mediaFps: Map<string, number> | undefined;
  const sourceFpsFor = (mediaId: unknown): number => {
    if (typeof mediaId !== "string" || !mediaId) return fps;
    if (!mediaFps) {
      mediaFps = new Map();
      const rows = ctx.db.prepare("SELECT id, json_extract(json, '$.fps') AS fps FROM media WHERE project_id = ?").all(projectId) as Array<{ id: string; fps: number | null }>;
      for (const r of rows) if (typeof r.fps === "number" && r.fps > 0) mediaFps.set(r.id, r.fps);
    }
    return mediaFps.get(mediaId) ?? fps;
  };
  const addedClipMedia = new Map<string, string>();
  let existingClipMedia: Map<string, string> | undefined;
  const clipMediaFor = (clipId: string): string | undefined => {
    const added = addedClipMedia.get(clipId);
    if (added) return added;
    if (!existingClipMedia) {
      existingClipMedia = new Map();
      const tl = cur ?? resolveTimeline(ctx, project, version);
      for (const t of tl.tracks) for (const c of t.clips) if (c.kind === "media") existingClipMedia.set(c.id, c.mediaId);
    }
    return existingClipMedia.get(clipId);
  };
  const snapClipTimes = <T extends object>(o: T, mediaId: unknown): T => {
    const withTimeline = near(o, ["timelineIn"], fps);
    return near(withTimeline, ["sourceIn", "sourceOut"], sourceFpsFor(mediaId));
  };
  const pureGlobalRipples = body.ops.every(op => op.op === "rippleDelete" && !op.trackIds);
  const sliver = cutSliverLimit(fps);
  // Only the next removal needs the updated joins. Own one scratch timeline
  // for placement and validate the actual proposal once in persistProposal.
  const base = pureGlobalRipples ? resolveTimeline(ctx, project, version) : undefined;
  const count = body.ops.length;
  let cur = base && count > 1 ? structuredClone(base) : base;
  // Each removal is written on the edit the earlier ones leave as asked. One that went onto frames took out a little
  // less, so a later one moves by that before it goes onto frames, or it lands early on the footage (rippleDrift).
  const drift = rippleDrift();
  // The marked stretch as the removals so far leave it. The request tells it to the hundredth, so a removal of it in a
  // save that does more than cut has edges a few milliseconds off it too. persistProposal refuses one it can't find.
  let marks: TimeRange[] = [];
  const removes = body.ops.some(op => op.op === "rippleDelete");
  if (task && selectedRange(task.context) && removes) {
    const from = resolveTimeline(ctx, project, version);
    try { marks = markedStretches(from, cutAnchorOn(task.context, from, anchorOriginal(ctx, project, task.context, from))); } catch { /* as above */ }
  }
  return { ...body, ops: body.ops.map((op, i) => {
    if (op.op === "rippleDelete" && typeof op.start === "number" && typeof op.end === "number") {
      duration ??= timelineDuration(cur ?? resolveTimeline(ctx, project, version));
      const placed = marks.reduce(onLimits, drift.place(op)), joins = cur ? timelineCutJoins(cur) : [];
      const met = cur && placed.end > placed.start
        ? snapRangeToCutJoins(placed, joins, sliver, { min: 0, max: Math.min(duration, timelineDuration(cur)) }).range : placed;
      const aligned = stopAtCutJoins(met, selectedRange(task?.context) ? frameAlignedRemoval(met, fps, met) : frameAligned(met, fps), joins, fps);
      const removed = { start: aligned.start, end: met.end >= duration - 1e-6 ? met.end : aligned.end };
      const nextOp = { ...op, ...removed };
      if (cur && i + 1 < count) {
        try { cur = applyOpInPlace(cur, nextOp); } catch { cur = undefined; }
      }
      if (!op.trackIds) {
        drift.removed(op, removed);
        marks = marks.map(m => afterRemoval(m, removed));
        const cut = Math.max(0, Math.min(duration, removed.end) - Math.min(duration, removed.start));
        duration = Math.max(0, duration - cut);
      }
      return nextOp;
    }
    // Everything else timed in the save was written on that same edit as asked, and moves with the removals before it.
    const asked = op;
    op = driftOp(op, drift);
    if (op.op === "rippleInsertGap") {
      if (!op.trackIds && asked.op === "rippleInsertGap") drift.inserted(asked.at, asked.duration);
      const snapped = near(op, ["at", "duration"]);
      if (!snapped.trackIds && duration != null && typeof snapped.duration === "number" && snapped.duration > 0) {
        duration += snapped.duration;
      }
      return snapped;
    }
    if (op.op === "moveClip") return near(op, ["timelineIn"]);
    if (op.op === "splitClip") return near(op, ["at"]);
    // Crossfaded audio clips carry sub-frame fade overhangs centered on a cut join; snapping timelineIn/sourceIn/sourceOut
    // independently shifts the overlap away from audioFadeIn/audioFadeOut and throws sound slightly out of sync.
    const hasAudioFade = (o: Record<string, unknown>) =>
      (typeof o.audioFadeIn === "number" && o.audioFadeIn > 0) || (typeof o.audioFadeOut === "number" && o.audioFadeOut > 0);
    const addedClip = <T extends object>(added: T): T => {
      const clip = added as Record<string, unknown>;
      if (typeof clip.id === "string" && typeof clip.mediaId === "string") addedClipMedia.set(clip.id, clip.mediaId);
      return hasAudioFade(clip) ? added : snapClipTimes(added, clip.mediaId);
    };
    if (op.op === "addClip" && op.clip && typeof op.clip === "object") return { ...op, clip: addedClip(op.clip) };
    // The clips a new track comes with go where the same clips added to it would. Without a removal in the save they
    // are Scarlet's own, such as captions on their words or a camera's angle, which are placed exactly.
    if (op.op === "addTrack" && removes) return { ...op, track: { ...op.track, clips: op.track.clips.map(addedClip) } };
    if (op.op === "updateClip" && op.patch && typeof op.patch === "object") {
      const patch = op.patch as Record<string, unknown>;
      if (hasAudioFade(patch)) return op;
      const needsSourceFps = typeof patch.sourceIn === "number" || typeof patch.sourceOut === "number";
      const mediaId = typeof patch.mediaId === "string" ? patch.mediaId : needsSourceFps ? clipMediaFor(op.clipId) : undefined;
      return { ...op, patch: snapClipTimes(op.patch, mediaId) };
    }
    return op;
  }) };
}

/** Apply a proposed change: store the new version, diff, record the review windows without encoding footage. */
export function persistProposal(ctx: Ctx, user: User, projectId: string, body: ProposeChangeRequest, changeId = newId("chg"), cutReasons?: Change["cutReasons"],
  { fold = false }: { fold?: boolean } = {}): ProposeResult {
  const sourceTask = body.taskId ? ctx.repos.tasks.get(body.taskId) : null;
  if (body.taskId && sourceTask?.projectId !== projectId) throw badRequest("invalid_task", "task must belong to this project");
  if (sourceTask && !fold && FINISHED_TASK.has(sourceTask.state)) throw conflict("task_finished", "this task has already finished");
  for (const id of body.noteIds ?? []) {
    if (ctx.repos.notes.get(id)?.projectId !== projectId) throw badRequest("invalid_note", "notes must belong to this project");
  }
  const activeBranch = ctx.repos.projects.header(projectId)?.branch;
  if (sourceTask && (body.branch || body.branchId)) throw badRequest("task_mix", "A task edits only its assigned mix.");
  const project = ensureBranchHead(ctx, projectId, sourceTask?.context.branch ?? body.branch,
    sourceTask?.context.reviewRepair ? sourceTask.context.branchId : body.branchId);
  if (body.branch && body.fromVersion && body.fromVersion !== project.head)
    throw conflict("mix_changed", "This mix changed. Read its current version and try again.");
  const fromVersion = body.fromVersion ?? project.head;
  const base = resolveTimeline(ctx, project, fromVersion);
  if (body.framingReads?.length) checkFramingReads(ctx, project, base, body.framingReads);
  // The model is given a style's files by their full path, which nothing but this library can follow.
  body = { ...body, ops: nameLuts(ctx, projectId, body.ops), timeline: nameLuts(ctx, projectId, body.timeline) };
  if (!fold && !cutReasons) body = fillTodo(ctx, sourceTask, body, base);
  let next: Timeline;

  if (body.ops && body.ops.length) {
    try {
      next = applyOps({ ...base, projectId }, body.ops);
    } catch (e) {
      if (e instanceof OpError) throw badRequest("invalid_ops", e.message, { op: e.op });
      throw badRequest("invalid_ops", errorMessage(e));
    }
  } else if (body.timeline) {
    next = WritableTimeline.parse({ ...body.timeline, projectId: project.id });
  } else {
    throw badRequest("missing_change", "provide `ops` or `timeline`");
  }
  // The guard is for what the repairing model changes. A To do Scarlet leaves the editor (`fold`) changes nothing that plays.
  if (sourceTask?.context.reviewRepair && !(fold && body.ops?.every(op => op.op === "addMarker"))) guardReviewRepair(ctx, sourceTask, base, next, body.ops);
  if (sourceTask?.context.mediaFollowUp) guardMediaFollowUp(ctx, sourceTask, base, next, body.timelineEdits);
  assertMediaExists(ctx, next, base);
  assertLutsExist(ctx, project.id, next, base);
  if (!cutReasons && !fold && !body.range && sourceTask && selectedRange(sourceTask.context) && base.tracks.some(t => t.clips.length)) {
    const anchor = sourceTask.context;
    const original = anchorOriginal(ctx, project, anchor, base);
    try {
      const allowed = selectionPlacements(base, cutAnchorOn(anchor, base, original));
      // Marking part of a graphic asks about the graphic: half of it left beside its replacement shows two (2026-12-14).
      const outside = (body.ops && rippleOutsideSelection(base, body.ops, allowed))
        ?? removalOutsideSelection(base, next, allowed, markedPictures(base, allowed, library(ctx, project.id), project.settings.fps));
      if (outside) throw new Error(`The proposal removes footage at ${outside.start.toFixed(3)}–${outside.end.toFixed(3)} s outside the selected passage.`);
    } catch (error) {
      throw badRequest("cut_scope", errorMessage(error));
    }
  }
  // A pass's own later save can't take a staged cut away from the editor. Only its dialogue cuts, which carry their
  // reasons and decide a staged range again in the open, replace one.
  if (sourceTask && !cutReasons && !fold && body.intent === "requested" && !sourceTask.context.reviewAllCuts) assertStagedCallsStand(ctx, project, sourceTask, base, next);
  // Dialogue cuts get their requested crossfade on each join they make, staged ones too, so review plays what approving
  // keeps. The ops stay the removals the plan asked for; `joinFades` records the fades on top of them.
  let joinFades: JoinFades | undefined;
  // Keep explicit straight joins in a review that also carries fades. Older changes stored one duration
  // for the whole proposal and have no crossfade on any of their reasons.
  if (cutReasons?.some(c => c.crossfade)) cutReasons = cutReasons.map(c => ({ ...c, crossfade: c.crossfade ?? 0 }));
  if (cutReasons?.length && body.ops?.length && body.ops.every(op => op.op === "rippleDelete" && op.trackIds === undefined)) {
    ({ timeline: next, joinFades } = fadeJoins(ctx, project.id, next, proposalJoins(cutReasons)));
  }

  const author = authorFor(user, body.author);
  const savedVersion = storeValidatedVersion(ctx, next, { parent: fromVersion, author, changeId, description: body.description }, base);
  const stored = savedVersion.timeline;
  const diff = diffTimelines(base, stored, project.settings.fps);
  // A range says where to look. One that starts on the timeline and runs past its end means "to the end"; refusing it
  // cost a pass a turn spent guessing the timeline's length.
  const ends = diff.durationAfter;
  // A save that only leaves to-dos for the editor is one edit a to-do, however the model named them: each is the
  // editor's to add, park or reject. Named none, the save changed no stretch of the video, so the request listed nothing and its
  // 27 B-roll ideas could be reached from nowhere in the chat; named once for all 33, they were one row (2026-11-23).
  // A name the model gave one to-do alone stays; any other row is the start of its to-do, and its card says it in full.
  const todos = body.ops?.length ? body.ops.flatMap(op =>
    op.op === "addMarker" && op.marker.kind === "todo" && !op.marker.resolved && op.marker.text.trim() ? [op.marker] : []) : [];
  const openTodos = body.ops?.length ? addedTodoMarkers(body.ops as Array<Record<string, unknown>>) : [];
  if (todos.length && todos.length === body.ops?.length) {
    const named = body.timelineEdits ?? [];
    const spanOf = (marker: (typeof todos)[number]) => {
      const end = marker.end !== undefined && marker.end > marker.time ? Math.min(marker.end, ends) : marker.time;
      return { start: marker.time, end };
    };
    const matches = (edit: (typeof named)[number], marker: (typeof todos)[number]) => {
      const m = spanOf(marker);
      // Two ranged to-dos sitting back to back meet at a single edge; match ranged spans by interior overlap so they stay distinct.
      if (m.end > m.start && edit.range.end > edit.range.start) {
        return Math.min(edit.range.end, m.end) - Math.max(edit.range.start, m.start) > 1e-6;
      }
      return edit.range.start - 1e-6 <= m.start && m.start <= edit.range.end + 1e-6;
    };
    const own = todos.map(marker => {
      const on = named.filter(edit => matches(edit, marker));
      return on.length === 1 && todos.filter(other => matches(on[0]!, other)).length === 1 ? on[0] : undefined;
    });
    const normalized = todos.map((marker, i) => {
      const m = spanOf(marker);
      const edit = own[i];
      if (!edit) return { label: todoRowLabel(marker.text), range: m };
      // Preserve a marker's explicit range when the named edit only pinned its start point.
      if (m.end > m.start && edit.range.end <= edit.range.start + 1e-6) return { ...edit, range: m };
      return edit;
    });
    if (named.length !== todos.length || own.some(edit => !edit) || normalized.some((edit, i) => edit !== own[i])) {
      body = { ...body, timelineEdits: normalized };
    }
  }
  // A save that only put pictures in time with their own sound is one edit, however the model named its places: every
  // clip of the recording moves, and a lip-sync fix listed clip by clip was 117 rows for the editor to keep (2026-11-28).
  // The model's save result says its rows were replaced by this one (`oneEdit` in packages/mcp/src/propose-pipeline.ts).
  const inTime = pictureSyncOnly(base, stored, 0.5 / project.settings.fps);
  if (inTime) {
    const named = body.timelineEdits ?? [];
    const reason = body.reason ?? named.find(edit => edit.reason)?.reason;
    const check = named.find(edit => edit.check)?.check;
    const replaces = named.find(edit => edit.replaces)?.replaces;
    body = { ...body, timelineEdits: [{ ...commonEditKind(named), label: todoRowLabel(body.description), range: { start: inTime.start, end: Math.min(inTime.end, ends) },
      ...(reason && { reason }), ...(check && { check }), ...(replaces && { replaces }) }] };
  }
  // A uniform whole-video sweep (such as removing 30 sound effects or adjusting levels/effects/styles across 3+ clips)
  // is one edit rather than dozens of repetitive rows, unless the model explicitly flagged or replaced individual spots.
  const sweep = !inTime ? bulkSweepOnly(base, stored) : undefined;
  const namedForSweep = body.timelineEdits ?? [];
  const hasPerSpotWork = namedForSweep.length > 1 && namedForSweep.some(edit => !!edit.check || !!edit.replaces);
  const collapseSweep = !!sweep && !hasPerSpotWork;
  if (collapseSweep) {
    const singleNamed = namedForSweep.length === 1 ? namedForSweep[0] : undefined;
    const label = singleNamed?.label?.trim() || sweepTitle(body.description) || namedForSweep[0]?.label || "Bulk edit";
    const reason = singleNamed?.reason ?? body.reason ?? namedForSweep.find(edit => edit.reason)?.reason;
    const summary = singleNamed?.summary;
    const check = singleNamed?.check;
    const replaces = singleNamed?.replaces;
    body = {
      ...body,
      timelineEdits: [{
        label,
        ...commonEditKind(namedForSweep),
        range: { start: sweep.start, end: Math.min(sweep.end, ends) },
        ...(summary && { summary }),
        ...(reason && { reason }),
        ...(check && { check }),
        ...(replaces && { replaces }),
      }],
    };
  }
  // Times are named to the hundredth or the millisecond, so a cut at the very end of the video is named a hair past it.
  const atEnd = ({ range }: { range: TimeRange }) => range.start === range.end && range.end > ends && range.end <= ends + NAMED_SLACK;
  if (body.timelineEdits?.some(atEnd)) {
    body = { ...body, timelineEdits: body.timelineEdits.map(e => atEnd(e) ? { ...e, range: { start: ends, end: ends } } : e) };
  }
  if (body.timelineEdits?.some(({ range }) => range.end > ends + 1e-6 && range.start < ends)) {
    body = { ...body, timelineEdits: body.timelineEdits.map(e => e.range.end > ends && e.range.start < ends ? { ...e, range: { ...e.range, end: ends } } : e) };
  }
  const off = body.timelineEdits?.find(({ range }) => range.end < range.start || range.end > ends + 1e-6);
  if (off) {
    throw badRequest("invalid_edit_range", `Edit ranges must lie on the resulting timeline, which is ${ends.toFixed(3)} s long. ` +
      `"${off.label}" is ${off.range.start}-${off.range.end} s.`);
  }
  const composition = !inTime && !collapseSweep && framedVisualEdit(body, diff.ranges);
  if (composition) body = { ...body, timelineEdits: [composition] };
  // A supporting save may have no separate title. Keep it addressable even if it only
  // changes the last frames of an earlier clip, or contains several disjoint ranges.
  if (body.reviewGroup && !body.timelineEdits?.length && diff.ranges.length) {
    body = { ...body, timelineEdits: [{
      label: todoRowLabel(body.description), reason: body.reason,
      range: { start: diff.ranges[0]!.start, end: Math.min(ends, diff.ranges.at(-1)!.end) },
    }] };
  }
  if (body.timelineEdits?.length && !inTime && !collapseSweep && !body.reviewGroup) {
    const spanning = spanningTimelineEdits(body.timelineEdits, touchedRanges(base, stored, body.ops, diff.ranges), !!body.ops?.length);
    if (spanning.length) {
      throw badRequest("spanning_edit_range", `${spanning.slice(0, 4).join("; ")}${spanning.length > 4 ? `; and ${spanning.length - 4} more` : ""}. ` +
        "List each edit at a separate time range as its own entry in timelineEdits with its exact playback range; only edits that act on the same time range share one.");
    }
    // One moment, one edit: edits this save makes over the same stretch are one row, so the editor hears it once
    // (`mergeSameMomentEdits`). A to-do stays the editor's own row. The model's save result says so (`sameMoment` in
    // packages/mcp/src/propose-pipeline.ts).
    const todoSpans = openTodos.map(t => ({ start: Math.min(t.range.start, ends), end: Math.min(t.range.end, ends) }));
    const merged = mergeSameMomentEdits(body.timelineEdits, edit => todoSpans.some(span =>
      Math.abs(span.start - edit.range.start) < 1e-3 && Math.abs(span.end - edit.range.end) < 1e-3));
    if (merged.length < body.timelineEdits.length) body = { ...body, timelineEdits: merged };
  }
  // A mixed save (e.g. placing a sponsor segue clip AND adding an unresolved todo marker for the sponsor integration)
  // must still give every unresolved to-do marker its own dedicated row in timelineEdits so it surfaces in Needs review
  // instead of being swallowed by the clip edit.
  if (openTodos.length && body.ops?.length && todos.length < body.ops.length && body.timelineEdits?.length) {
    const probe = {
      id: changeId, projectId: project.id, fromVersion, toVersion: stored.version, description: body.description,
      author, noteIds: [], ranges: diff.ranges, timelineEdits: body.timelineEdits, state: "approved" as const,
      renders: [], ops: body.ops as Array<Record<string, unknown>>, createdAt: "", updatedAt: "",
    };
    const ranges = body.timelineEdits.map(e => e.range);
    const clocks = { before: base, after: stored, fps: project.settings.fps };
    const classified = classifyEdits(probe, ranges, clocks);
    const covered = new Set<string>();
    if (classified.markers.some(Boolean)) {
      const idsBySpot = editMarkerIds(probe, ranges, clocks);
      for (let i = 0; i < ranges.length; i++) {
        if (classified.markers[i] && classified.kinds[i] === "other") {
          for (const id of idsBySpot[i] ?? []) covered.add(id);
        }
      }
    }
    const extra = openTodos
      .filter(todo => !covered.has(todo.id))
      .map(todo => ({
        label: todo.label,
        range: { start: Math.min(todo.range.start, ends), end: Math.min(todo.range.end, ends) },
      }));
    if (extra.length) body = { ...body, timelineEdits: [...body.timelineEdits, ...extra] };
  }
  const threadId = sourceTask ? threadOf(sourceTask) : changeId;
  const replacements = new Set<string>();
  for (const { replaces } of body.timelineEdits ?? []) {
    if (!replaces) continue;
    const previous = ctx.repos.changes.get(replaces.changeId);
    // An empty list names no edit. The editor's list then shows the change by its cuts or ranges, as with no list at all.
    const baseCount = previous ? (previous.appliedReview?.joins.length ?? previous.approvedSpots?.length ??
      (previous.timelineEdits?.length ? previous.timelineEdits.length + (previous.leftOut?.joins.length ?? 0) : undefined) ??
      previous.cutReasons?.length ?? previous.ranges.length) : undefined;
    const count = previous && baseCount !== undefined ? baseCount + unlistedTodoMarkers(previous).length : baseCount;
    const key = JSON.stringify([replaces.changeId, replaces.spot]);
    // The list goes on numbering past those: the footage a first cut left out, and the cuts a save of the whole video
    // named nothing for.
    const listed = (change: Change) => replaces.spot < (count ?? 0) || changeEdits(change, version => ctx.repos.versions.get(projectId, version)?.timeline,
      project.settings.fps, id => ctx.repos.changes.get(id)).some(edit => edit.spot === replaces.spot);
    // Any approved edit in the same project can be revised by a later request (for example a follow-up in the chat
    // updating earlier B-roll To-dos or graphics); the replaced edit leaves its earlier request's list once applied.
    if (!previous || previous.projectId !== projectId || previous.state !== "approved" ||
        !listed(previous) || replacements.has(key)) {
      throw badRequest("invalid_replacement", "Choose an individual approved edit in this project to revise.");
    }
    replacements.add(key);
  }
  const branchMatches = sourceTask?.context.branch === activeBranch || Boolean(sourceTask?.context.spawnedFromTaskId);
  const requested = body.intent === "requested" && !!sourceTask && (sourceTask.context.mediaFollowUp || requestedByEditor(ctx, sourceTask))
    && editsDialogue(sourceTask.kind) && branchMatches;
  const autoApply = (requested && !sourceTask.context.reviewAllCuts && body.autoApprove !== false) || (!sourceTask && body.autoApprove === true
    && author.type === "human" && !["suggestion", "alternative"].includes(body.intent ?? ""));

  const handle = ctx.settings().render.handleSeconds;
  const multiple = !!body.ops?.length && diff.ranges.length > 1;
  // Ordinary small edits finish inline; expensive checks run outside this transaction.
  const cost = (body.ops?.length ?? 0) * diff.ranges.length * base.tracks.reduce((n, track) => n + track.clips.length, 0);
  const owners = multiple ? independentCutSpots(base, body.ops!, diff.spots, project.settings.fps)
    ?? independentClipSpots(base, body.ops!, diff.ranges, 0.3, project.settings.fps, diff.spots) : undefined;
  const spotAssignment = owners ? { fps: project.settings.fps, owners } : multiple && cost <= 300 ? {
    fps: project.settings.fps, owners: assignSpots(base, body.ops!, diff.ranges, project.settings.fps),
  } : undefined;
  let change: Change = {
    id: changeId,
    ...(!sourceTask && { branch: project.branch ?? "main", branchId: project.branchId }),
    projectId: project.id,
    fromVersion,
    toVersion: stored.version,
    intent: sourceTask?.context.reviewAllCuts && body.intent === "requested" ? "suggestion" : body.intent,
    firstCut: body.firstCut,
    cutReasons,
    joinFades,
    description: body.description,
    ...(body.batchTitle && { batchTitle: body.batchTitle }),
    reason: body.reason,
    author,
    noteIds: body.noteIds ?? [],
    ranges: diff.ranges,
    timelineEdits: body.timelineEdits,
    ...(composition && { framedVisualId: body.framedVisualId }),
    ...(sourceTask && body.pendingAreaMedia?.length && { pendingAreaMedia: [...new Set(body.pendingAreaMedia)] }),
    // Only a manual revision can waive its own review. Other saves can set the rule for later drags.
    ...(body.skipManualReview && sourceTask && isManualRevisionRequest(sourceTask)
      ? { skipManualReview: body.skipManualReview } : adjustmentReview(body)),
    ...(body.reviewGroup && { reviewGroup: body.reviewGroup }),
    state: "ready",
    renders: body.skipRender ? [] : diff.spots.map((spot) => ({ ...spotWindows(diff, spot, handle), before: null, after: null })),
    taskId: body.taskId,
    threadId,
    ops: body.ops && body.ops.length ? (body.ops as Array<Record<string, unknown>>) : undefined,
    spotAssignment,
    canApproveSpots: multiple && !spotAssignment ? undefined : !!spotAssignment?.owners,
    createdAt: now(),
  };

  change = saveChange(ctx, change);
  logActivity(ctx, {
    projectId: project.id,
    actor: author,
    type: "change.proposed",
    summary: `${authorName(author)} proposed ${quote(change.description)}${change.ranges.length > 1 ? ` (${change.ranges.length} spots)` : ""}`,
    data: { changeId: change.id, threadId: change.threadId, version: change.toVersion },
  });

  // Nothing above writes the task, so the row read at the top is still current.
  if (sourceTask && !sourceTask.changeIds.includes(change.id)) {
    const saved = ctx.repos.tasks.put({ ...sourceTask, changeIds: [...sourceTask.changeIds, change.id] });
    ctx.bus.publish({ type: "task.updated", projectId: saved.projectId, task: saved });
  }

  if (alternativeAlreadyChosen(ctx, change, project.head)) change = rejectChange(ctx, user, change, "Another alternative was chosen");
  // Another request may have changed the video since this one read it. An edit that meets none of those changes goes
  // onto the video as it is now. One that does isn't applied, and its agent is told what met and where.
  let notApplied: ProposeResult["notApplied"];
  if (autoApply) {
    const applied = approveChange(ctx, user, change, { automatic: requested, branch: project.branch }, { base, savedVersion });
    change = applied.change;
    const current = branchHead(ctx, projectId, project.branch);
    if (applied.outcome === "conflict" && applied.reason && current) {
      const editorAsked = editorAskedSince(ctx, projectId, fromVersion, current);
      notApplied = { reason: applied.reason, currentVersion: current, ...(editorAsked.length && { editorAsked }) };
      ctx.log(`[edit] ${change.id} not applied: the video moved from ${fromVersion} to ${current} under it (${applied.reason})`);
    }
  }
  if (change.state === "ready") {
    scheduleSpotCheck(ctx, change, project.settings.fps);
    // Announce dialogue review when the first assessed question has playable footage.
    if (!cutReasons?.length || !sourceTask) notifyReady(ctx, change);
  }
  if (change.state === "approved" && change.appliedVersion && change.appliedVersion !== stored.version) {
    const timeline = resolveTimeline(ctx, project, change.appliedVersion);
    const applied = diffTimelines(resolveTimeline(ctx, project, change.appliedOnto), timeline, project.settings.fps);
    return { change, timeline, duration: applied.durationAfter, diffDescription: describeDiff(applied, undefined, clipById) };
  }
  return { change, timeline: stored, duration: diff.durationAfter, diffDescription: describeDiff(diff, undefined, clipById), ...(notApplied && { notApplied }) };
}

/** Tell the editor when an agent's change is ready for a decision. */
export function notifyReady(ctx: Ctx, change: Change) {
  if (change.author.type !== "agent") return;
  notify(ctx, `Change ready for review: ${change.description.slice(0, 80)}`, {
    body: `${change.author.name} proposed a change with ${change.ranges.length} affected range(s).`,
    projectId: change.projectId,
    link: reviewItemPath(change.projectId, change.id),
  });
}

/** Normalized full description for a collapsed whole-video sweep row (fits schema max, shown in full on hover). */
function sweepTitle(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 180);
}

/** Untouched gaps shorter than this merge into one changed stretch, matching `changedSpots`'s default gap. */
const TOUCHED_GAP = 0.5;
/** Two stretches sharing less than this only touch at an edit boundary. */
const EDIT_TOUCH = 0.05;

const formatRange = (r: TimeRange) => r.end - r.start < 1e-3 ? `${r.start.toFixed(2)} s` : `${r.start.toFixed(2)}\u2013${r.end.toFixed(2)} s`;

/**
 * Merged stretches on the resulting timeline that this proposal actually touched: the rendered diff ranges plus any
 * clip added, modified (beyond a pure timelineIn slide) or moved by its ops, and any added or updated markers.
 */
function touchedRanges(base: Timeline, stored: Timeline, ops: ProposeChangeRequest["ops"], diffRanges: TimeRange[]): TimeRange[] {
  const raw: TimeRange[] = [...diffRanges];
  if (ops?.length) {
    const storedClips = new Map<string, Clip>();
    for (const track of stored.tracks) for (const clip of track.clips) if (!storedClips.has(clip.id)) storedClips.set(clip.id, clip);
    const clipSpan = (id: unknown) => {
      const clip = typeof id === "string" ? storedClips.get(id) : undefined;
      if (!clip) return;
      try { return clipRange(clip); } catch { return; }
    };
    for (const op of ops) {
      if (op.op === "addClip" && op.clip && typeof op.clip === "object") {
        const span = clipSpan((op.clip as { id?: unknown }).id);
        if (span) raw.push(span);
      } else if (op.op === "updateClip" && op.patch && typeof op.patch === "object") {
        const keys = Object.keys(op.patch as Record<string, unknown>);
        if (keys.some(k => k !== "timelineIn" && k !== "label")) {
          const span = clipSpan(op.clipId);
          if (span) raw.push(span);
        }
      } else if (op.op === "moveClip") {
        const span = clipSpan(op.clipId);
        if (span) raw.push(span);
      } else if (op.op === "addMarker" && op.marker && typeof op.marker === "object") {
        const saved = stored.markers.find(m => m.id === (op.marker as { id?: unknown }).id);
        const time = saved?.time ?? (typeof (op.marker as { time?: unknown }).time === "number" ? (op.marker as { time: number }).time : undefined);
        const rawEnd = saved?.end ?? (typeof (op.marker as { end?: unknown }).end === "number" ? (op.marker as { end: number }).end : undefined);
        if (time !== undefined) raw.push({ start: time, end: rawEnd !== undefined && rawEnd > time ? rawEnd : time });
      } else if (op.op === "updateMarker") {
        const saved = stored.markers.find(m => m.id === op.markerId) ?? base.markers.find(m => m.id === op.markerId);
        if (saved) raw.push({ start: saved.time, end: saved.end !== undefined && saved.end > saved.time ? saved.end : saved.time });
      }
    }
  }
  const sorted = raw.filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TimeRange[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + TOUCHED_GAP) last.end = Math.max(last.end, r.end);
    else merged.push({ start: r.start, end: r.end });
  }
  return merged;
}

/**
 * Named edits whose range bridges untouched gaps across multiple disjoint changed stretches. Bundling scattered edits
 * (e.g. punch-ins or quote crops across a whole video) into one spanning range causes them to collapse into one row,
 * hijack range-only flags, and mix unrelated ops in their card.
 */
function spanningTimelineEdits(edits: NonNullable<ProposeChangeRequest["timelineEdits"]>, touched: TimeRange[], hasOps: boolean): string[] {
  const hitsFor = (range: TimeRange) => touched.filter(t => t.end - t.start <= 1e-6
    ? t.start >= range.start - EDIT_TOUCH && t.start <= range.end + EDIT_TOUCH
    : Math.min(t.end, range.end) - Math.max(t.start, range.start) > EDIT_TOUCH);
  const problems: string[] = [];
  for (const edit of edits) {
    if (edit.replaces) continue;
    if (edit.range.end - edit.range.start <= TOUCHED_GAP) continue;
    const hits = hitsFor(edit.range);
    // For full-timeline replacements without ops, ignore splice-edge-only hits from a reordered segment.
    const counted = hasOps ? hits : hits.filter(h => h.end - h.start > TOUCHED_GAP);
    if (counted.length < 2) continue;
    const shown = counted.slice(0, 6).map(formatRange).join(", ") + (counted.length > 6 ? `, and ${counted.length - 6} more` : "");
    problems.push(`"${edit.label}" (${formatRange(edit.range)}) spans ${counted.length} separate changed stretches (${shown})`);
  }
  return problems;
}
