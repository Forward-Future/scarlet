import { createHash } from "node:crypto";
import { taskDialogueOperation, type StagedCutRevision, type User } from "@scarlet/shared";
import { cutSliverLimit, frameAligned, isPublishedCall, ProjectSettings, snapRangeToCutJoins, timelineCutJoins, timelineDuration, type Change, type CutAssessment, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { now } from "../../db.js";
import { badRequest, conflict, HttpError, notFound } from "../../errors.js";
import { currentCutRanges, placeRevision } from "../stagedCutRecovery.js";
import { FINISHED_TASK, saveTask } from "../tasks.js";
import { resolveTimeline } from "../timeline.js";
import { CALL_WITH_EDITOR, capitalized, editorsCut, putAway, REVISED, saveChange } from "./common.js";
import { prepareCutReview } from "./cutReview.js";
import { cutCrossfade, storeRevisedCutPreview } from "./joinCrossfades.js";
import { changeBranch } from "./lifecycle.js";
import { persistProposal } from "./propose.js";
import { activeStagedCut, revisedPass, selectedStagedCut } from "./stagedCutLineage.js";

/**
 * The range asked for, on whole frames, except an edge nobody moved: one within half a frame of where the cut has it stays
 * there, as a join can sit between two frames, and an end at the end of the video takes all of it. Rounded inward, either
 * left a few milliseconds of the footage taken out playing beside the cut (2026-12-25).
 */
function movedEdges(asked: TimeRange, was: TimeRange | undefined, fps: number, duration: number): TimeRange {
  const aligned = frameAligned(asked, fps), half = 0.5 / fps;
  const start = was && Math.abs(asked.start - was.start) < half ? was.start : aligned.start;
  const end = Math.abs(duration - asked.end) <= 1e-3 ? duration : was && Math.abs(asked.end - was.end) < half ? was.end : aligned.end;
  return end > start ? { start, end } : aligned;
}

/**
 * Move one staged cut of a pending dialogue pass. Every other cut and its review note carries over into a
 * replacement pass from the same version, so the editor's other calls stay valid. The moved cut waits for
 * the editor again.
 */
export function reviseStagedCut(ctx: Ctx, user: User, named: Change, namedIndex: number, body: StagedCutRevision, checkAttempt?: () => void) {
  // The pass is saved bare, then with its notes and the editor's calls: a window is told of it once, complete.
  const result = ctx.db.transaction(() => ctx.bus.asSaved(() => {
    const { reason, summary, taskId, author, noteIds } = body;
    checkAttempt?.();
    let project = ctx.repos.projects.header(named.projectId);
    if (!project) throw notFound("project");
    const task = taskId ? ctx.repos.tasks.get(taskId) : null;
    if (taskId && task?.projectId !== named.projectId) throw badRequest("invalid_task", "Task must belong to this project.");
    if (task?.context.branch && task.context.branch !== project.branch) {
      const branch = ctx.db.prepare("SELECT head, settings FROM cut_branches WHERE project_id = ? AND name = ?")
        .get(project.id, task.context.branch) as { head: string | null; settings: string | null } | undefined;
      if (!branch?.head) throw conflict("cut_review_stale", "The branch containing this cut is no longer available.");
      const settings = branch.settings ? ProjectSettings.parse(JSON.parse(branch.settings)) : project.settings;
      project = { ...project, branch: task.context.branch, head: branch.head, settings };
    }
    const selected = selectedStagedCut(ctx, task);
    const local = task && taskDialogueOperation(task) === "local-pauses";
    if (local && !selected) throw badRequest("local_pauses", "Only the staged pause selected by the editor can be revised here.");
    if (selected && (selected.change.id !== named.id || selected.index !== namedIndex)) {
      // A queued request can name a predecessor. Only its original slot or the same slot in its live successor is writable.
      const current = activeStagedCut(ctx, project, selected.change, selected.index);
      const requested = activeStagedCut(ctx, project, named, namedIndex);
      if (current.change.id !== requested.change.id || current.index !== requested.index)
        throw badRequest("wrong_cut", "Choose the staged cut selected for this request.");
    }
    // Where the named cut has its edges, on the version these times are on. The named pass never changes, so the same
    // request sent again gets the same range, and with it the same receipt.
    const namedReview = prepareCutReview(ctx, named).review;
    const asked = resolveTimeline(ctx, project, body.version ?? named.fromVersion);
    const place = namedReview?.cuts[namedIndex] && !namedReview.firstCut ? currentCutRanges(ctx, project, named, namedReview, asked)(namedIndex) : undefined;
    const range = movedEdges(body, place?.kind === "gone" ? undefined : place?.range, project.settings.fps, timelineDuration(asked));
    const write = ["staged-cut", named.id, taskId, namedIndex, range.start, range.end,
      ...(body.version ? [body.version] : []), ...(body.keep ? ["keep"] : []), ...(body.crossfadeFrames !== undefined ? [{ crossfadeFrames: body.crossfadeFrames }] : [])];
    const idFor = (attempt: number) => `chg_${createHash("sha256").update(JSON.stringify(attempt ? [...write, attempt] : write)).digest("hex")}_review`;
    let attempt = 0, id = idFor(attempt);
    let saved: Change | null = null;
    for (let prior; (prior = ctx.repos.changes.get(id)); id = idFor(++attempt)) saved = prior;
    const receipt = (change: Change, slot: { index: number; carried: boolean; change: Change }) =>
      ({ change, index: slot.index, ...(slot.carried && { carried: true as const }),
        ...(slot.change.id !== named.id && slot.change.taskId !== taskId && { replaced: slot.change.id }) });
    if (saved) {
      const recorded = activeStagedCut(ctx, project, named, namedIndex, saved.id);
      const successor = saved.rejectReason === REVISED && task && !FINISHED_TASK.has(task.state) ? revisedPass(ctx, saved) : undefined;
      if (!successor || successor.state !== "ready" || successor.taskId !== taskId) return receipt(saved, recorded);
      // The same run can move one cut twice, then decide its first boundary played better.
      // A repeated batch needs its original receipt to identify the next move in the batch.
      const sameSlot = (c: Change) => {
        const span = prepareCutReview(ctx, c).review?.cuts[recorded.index]?.removed;
        return JSON.stringify([span, span && cutCrossfade(c, span), c.cutEdits?.find(e => e.index === recorded.index),
          c.cutChoices?.find(choice => choice.index === recorded.index)?.choice]);
      };
      if (sameSlot(saved) === sameSlot(successor)) return receipt(saved, recorded);
    }
    // Queued requests identify the pass as it was when they were sent. Use its latest waiting revision
    // so a second cut keeps the footage and the decisions already recovered for the first.
    const target = activeStagedCut(ctx, project, named, namedIndex);
    const { change, index } = target;
    if (body.requireCurrentCut && change.id !== named.id)
      throw conflict("cut_review_moved", "The staged cut changed while measuring its pause. Repeat the word-based trim on the current cut.",
        { changeId: change.id, index });
    if (change.intent !== "suggestion" || !change.ops?.length || (change.state !== "ready" && change.state !== "revising"))
      throw conflict("invalid_state", "Only a pending dialogue pass has staged cuts to revise.");
    if (task && FINISHED_TASK.has(task.state)) throw conflict("task_finished", "This task has already finished.");
    // The replacement belongs to the mix of whoever made it, so another mix's pass would move there with all its cuts.
    changeBranch(ctx, change, task ? task.context.branch ?? "main" : project.branch);
    const review = change === named ? namedReview : prepareCutReview(ctx, change).review;
    if (!review || review.firstCut) throw badRequest("cuts_unsupported", "This edit has no individual cuts.");
    if (change !== named && !target.carried && namedReview?.cuts.length !== review.cuts.length)
      throw conflict("cut_review_moved", `Change ${named.id} was replaced by ${change.id}, which lists its cuts differently. Find this cut there and revise it on that change.`);
    const cuts = review.cuts.map(c => c.removed);
    const old = cuts[index];
    if (!old) throw badRequest("wrong_cut", "Choose a staged cut in this pass.");
    if (selected && !body.keep) {
      const selectedReview = selected.change.id === change.id ? review : prepareCutReview(ctx, selected.change).review;
      if (!selectedReview?.cuts[selected.index]) throw badRequest("wrong_cut", "The selected cut is unavailable.");
      const version = body.version ?? named.fromVersion;
      const input = version === selectedReview.original.version ? selectedReview.original : resolveTimeline(ctx, project, version);
      const location = currentCutRanges(ctx, project, selected.change, selectedReview, input)(selected.index);
      const anchor = location.kind === "gone" ? undefined : location.range;
      if (local) {
        const prior = change.cutReasons?.filter(c => c.start < old.end && c.end > old.start);
        if (!prior?.length || prior.some(c => c.kind !== "pause") || !anchor || range.start < anchor.start || range.end > anchor.end)
          throw badRequest("local_pauses", "Stay inside the selected, classified pause when revising it.");
      }
      const frame = 1 / project.settings.fps;
      // Every move stays attached to the passage the editor chose, even after several overlapping moves or a rebase.
      // An unlocatable passage goes through the existing conflict and editor-answer flow in placeRevision.
      if (anchor && (range.start >= anchor.end + frame - 1e-6 || range.end <= anchor.start - frame + 1e-6))
        throw badRequest("wrong_cut", "The new range must touch the passage selected for revision.");
    }
    const namedByTask = task?.context.changeId && task.context.cutIndex !== undefined && task.context.changeId !== named.id
      ? ctx.repos.changes.get(task.context.changeId) : undefined;
    const currentTaskCut = namedByTask?.projectId === project.id && task?.context.cutIndex !== undefined
      ? activeStagedCut(ctx, project, namedByTask, task.context.cutIndex, change.id) : undefined;
    const scoped = !!selected || !!task && (currentTaskCut?.change.id === change.id && currentTaskCut.index === index ||
      task.context.changeId === named.id && task.context.cutIndex === namedIndex ||
      task.context.changeId === change.id && task.context.cutIndex === index ||
      task.cutConflict?.changeId === change.id && task.cutConflict.index === index);
    const was = change.cutAssessments?.find(a => a.index === index);
    const autonomous = !scoped && (!!task || body.author?.type === "agent");
    if (autonomous && (was && (isPublishedCall(was) || was.askOrder !== undefined) || change.cutChoices?.some(c => c.index === index)))
      throw conflict("cut_with_editor", `${capitalized(editorsCut(change, index))} at ${old.start}–${old.end} s is with the editor. Only a revision they request can change this cut. ${CALL_WITH_EDITOR}`);
    // A cut staged on a same-word join (`unheard`) couldn't be moved by the pass (`cut_unheard`, 2026-11-17). Since
    // 2026-11-21 the pass moves it as any staged cut: the model decides, and the default is in the skill. The mark
    // stays only on a cut left where Scarlet placed it, since a moved cut has another join.
    const unheard = !!change.cutReasons?.some(r => r.unheard && r.start < old.end - 1e-6 && r.end > old.start + 1e-6);
    const fps = project.settings.fps;
    const aFrame = 1 / fps;
    let effective = range;
    // An agent revision stopping a few frames short of an existing cut join meets that join so no 1–3 frame flash stays between them.
    if (!body.keep && !local && (!!task || body.author?.type === "agent")) {
      const namedVersion = body.version ?? named.fromVersion;
      const input = namedVersion === change.fromVersion ? review.original : resolveTimeline(ctx, project, namedVersion);
      const joins = timelineCutJoins(input);
      if (joins.length) {
        const tlDur = timelineDuration(input);
        let min = 0, max = tlDur;
        if (namedVersion === change.fromVersion) {
          const before = cuts[index - 1], after = cuts[index + 1];
          if (before) min = Math.max(min, before.end + aFrame);
          if (after) max = Math.min(max, after.start - aFrame);
        } else {
          const locate = currentCutRanges(ctx, project, change, review, input);
          for (let i = 0; i < review.cuts.length; i++) {
            if (i === index) continue;
            const other = locate(i);
            if (other.kind === "gone" || !other.range) continue;
            if (other.range.end <= range.start + 1e-6) min = Math.max(min, other.range.end + aFrame);
            if (other.range.start >= range.end - 1e-6) max = Math.min(max, other.range.start - aFrame);
          }
        }
        const met = snapRangeToCutJoins(range, joins, cutSliverLimit(fps), { min, max });
        // The join as it is: put back on a frame a millisecond away, the cut left that millisecond as a clip of its own.
        if (met.snapped.length) effective = met.range;
      }
    }
    let placement = placeRevision(ctx, project, change, review, index, body, effective, task, scoped, named.fromVersion);
    if ("conflict" in placement && effective !== range) {
      effective = range;
      placement = placeRevision(ctx, project, change, review, index, body, range, task, scoped, named.fromVersion);
    }
    const moves = Math.abs(effective.start - old.start) > aFrame + 1e-6 || Math.abs(effective.end - old.end) > aFrame + 1e-6;
    if ("conflict" in placement) {
      const { reason: conflictReason, range: conflictRange } = placement.conflict;
      const currentVersion = project.head!;
      if (task && scoped) {
        const last = task.cutConflict;
        const samePassage = last?.version === currentVersion && last.range?.start === conflictRange?.start && last.range?.end === conflictRange?.end;
        saveTask(ctx, { ...task, cutConflict: { version: currentVersion, range: conflictRange, ...((target.carried || currentTaskCut) && { changeId: change.id, index }),
          approved: last?.approved, unasked: last?.unasked, automatic: last?.automatic,
          ...(samePassage && { answered: last?.answered, retried: last?.retried }) } });
      }
      // Commit the location before returning the error. A restarted agent or an editor answering its question needs it.
      return conflict("cut_review_stale", conflictReason, { changeId: change.id, index, currentVersion, range: conflictRange });
    }
    const { start, end } = placement.slot;
    const ranges = cuts.map((c, i) => i === index ? { start, end } : c);
    const overlapsOld = (r: { start: number; end: number }) => r.start < old.end - 1e-6 && r.end > old.start + 1e-6;
    const kind = (change.cutReasons ?? []).find(r => overlapsOld(r) && r.kind)?.kind;
    const crossfade = body.crossfadeFrames !== undefined ? body.crossfadeFrames / project.settings.fps : cutCrossfade(change, old);
    const legacySuggest = change.cutReasons?.some(r => overlapsOld(r) && r.legacySuggest);
    const cutReasons = (change.cutReasons ?? []).filter(r => !overlapsOld(r)).map(r => {
      const duration = r.crossfade ?? change.joinFades?.duration;
      return duration ? { ...r, crossfade: duration } : r;
    });
    cutReasons.push({ start, end, reason, summary, ...(kind && { kind }), ...(crossfade && { crossfade }), ...(legacySuggest && { legacySuggest }), ...(unheard && !moves && { unheard: true as const }) });
    cutReasons.sort((a, b) => a.start - b.start);
    const { change: revised } = persistProposal(ctx, user, change.projectId, { fromVersion: change.fromVersion, intent: "suggestion", autoApprove: false,
      ops: [...ranges].reverse().map(r => ({ op: "rippleDelete" as const, start: r.start, end: r.end })),
      description: change.description, taskId, author, noteIds: [...new Set([...change.noteIds, ...(noteIds ?? [])])] }, id, cutReasons);
    // A later attempt from the same run replaces an earlier one, so only one pass waits for the editor.
    if (taskId) for (const earlier of ctx.repos.changes.select("project_id = ? AND state = 'ready' AND json_extract(json, '$.taskId') = ? AND id != ?",
      [change.projectId, taskId, id])) {
      if (earlier.fromVersion === change.fromVersion && earlier.intent === "suggestion")
        putAway(ctx, earlier, REVISED, revised.id);
    }
    // The editor's calls on the other cuts carry over, including ones made while this revision ran. The revised cut
    // needs a new call.
    const latest = ctx.repos.changes.get(change.id) ?? change;
    if (latest.state === "ready") {
      putAway(ctx, latest, REVISED, revised.id);
    } else if (latest.state === "revising" && (!selected || task?.kind !== "revise" || task.context.changeId !== latest.id)) {
      // A pass-wide revision can move several slots. Keep its review state and let the
      // next move find this successor with the preceding move and the editor’s calls.
      // An edge the editor drags, or another request's move, while this pass's revision runs is linked the same way:
      // unlinked, that revision built on the pass as it was and lost the move and the calls made after it. The pass
      // stays marked as revising, so the run can still inspect the cut it was given.
      saveChange(ctx, { ...latest, replacedBy: revised.id });
    }
    const cutChoices = (latest.cutChoices ?? []).filter(c => c.index !== index);
    const approved = task?.cutConflict?.approved && scoped;
    // A cut the editor sent back stays theirs to call once revised, even when the revision leaves its footage in: it
    // waits for them to approve the new version, and doesn't apply the pass by itself (2026-11-14).
    const keepsForEditor = !!placement.keep && scoped && !approved;
    // Only a call somebody made is saved as one. Footage a recheck leaves in by itself, or finds gone whatever the editor
    // answered, is Scarlet's verdict below: saved as a call, a cut they approved read as one they rejected.
    const { answered, unasked, automatic } = task?.cutConflict ?? {};
    const called = !approved ? placement.keep && !keepsForEditor && !autonomous
      : !placement.keep ? answered || !unasked
      : answered && body.keep && currentCutRanges(ctx, project, change, review, resolveTimeline(ctx, project))(index).kind !== "gone";
    if (called) cutChoices.push({ index, start, end, choice: placement.keep ? "keep" : "cut", ...(automatic && !answered && { automatic }) });
    const cutEdits = (latest.cutEdits ?? []).filter(e => e.index !== index);
    const edit = placement.edit;
    if (edit) {
      let previewVersion = edit.previewVersion;
      if (!placement.keep && edit.range.end > edit.range.start) {
        const source = resolveTimeline(ctx, project, edit.version);
        previewVersion = storeRevisedCutPreview(ctx, project.id, source, edit.range, { reviewId: revised.toVersion, crossfade, parent: source.version });
      }
      cutEdits.push({ ...edit, previewVersion });
    }
    // A drag has no task of its own. Keep it in the same request and explicitly ask for a decision even
    // when the original run ended without checking any cuts. Otherwise the replacement can auto-apply.
    const manual = !taskId && revised.author.type === "human" && !placement.keep;
    const carried = { ...(cutChoices.length && { cutChoices }), ...(cutEdits.length && { cutEdits }),
      ...(manual && { threadId: change.threadId ?? change.id, adjustedCut: { changeId: change.id, index } }) };
    const updatedTask = scoped && task?.cutConflict && ctx.repos.tasks.get(task.id);
    if (updatedTask) saveTask(ctx, { ...updatedTask, cutConflict: undefined });
    if (!manual && !change.cutAssessments?.length && !placement.keep) return receipt(Object.keys(carried).length ? saveChange(ctx, { ...revised, ...carried }) : revised, target);
    const verdict: CutAssessment["verdict"] = keepsForEditor ? "ask" : placement.keep ? "keep" : approved ? "cut" : "ask";
    const sentBack = scoped || was?.revised;
    // Moving an unchecked candidate invalidates its assessment. Only a recommendation on the new footage publishes it.
    const provisional = verdict === "ask" && autonomous;
    const updated: CutAssessment = { index, start, end, verdict, reason, summary, ...(provisional && { provisional: true }),
      ...(verdict === "ask" && sentBack && { revised: true }), ...(keepsForEditor && { proposes: "keep" as const }), ...(was?.askOrder && { askOrder: was.askOrder }) };
    // The cuts Scarlet never checked stay unassessed: they are the editor's calls ("Not checked yet."), and keeping one
    // of them doesn't settle the rest (2026-11-15).
    const cutAssessments = [...(change.cutAssessments ?? []).filter(a => a.index !== index), updated].sort((a, b) => a.index - b.index);
    const decided = new Set(cutChoices.map(c => c.index));
    const done = cuts.every((_, i) => decided.has(i) || cutAssessments.some(a => a.index === i && a.verdict !== "ask"));
    const applyWhenDone = (placement.keep || approved) && done && scoped ? { userId: user.id, at: now() } : undefined;
    return receipt(saveChange(ctx, { ...revised, cutAssessments, ...carried, applyWhenDone }), target);
  }), "immediate")();
  if (result instanceof HttpError) throw result;
  return result;
}
