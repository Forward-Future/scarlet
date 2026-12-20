import { editFlagGroup, matchesEdit, namedTimelineEdits, reviewGroupKey, settledUntil, threadTimeline, unlistedTodoMarkers, type FlagEditRequest, type KeepEditsRequest, type KeptEdit, type RepeatAuditResult, type Task, type ThreadEdit, type UnkeepEditsRequest } from "@scarlet/shared";
import { timelineDuration, type Change, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { now } from "../../db.js";
import { badRequest, conflict, notFound } from "../../errors.js";
import { logActivity, quote } from "../activity.js";
import { resolveBranchHeader } from "../branches.js";
import { runRoot } from "../runAttempts.js";
import { projectedRows, type ReviewProjection } from "../reviewProjection.js";
import { reviewTimelines } from "../timeline.js";
import { saveChange, threadOf } from "./common.js";

function groupEditsByChange<T extends { changeId: string }>(ctx: Ctx, projectId: string, edits: readonly T[]): Array<{ change: Change; edits: T[] }> {
  const byChange = new Map<string, T[]>();
  for (const edit of edits) byChange.set(edit.changeId, [...byChange.get(edit.changeId) ?? [], edit]);
  const out: Array<{ change: Change; edits: T[] }> = [];
  for (const [changeId, group] of byChange) {
    const change = ctx.repos.changes.get(changeId);
    if (!change || change.projectId !== projectId) throw notFound(`change ${changeId}`);
    out.push({ change, edits: group });
  }
  return out;
}

/**
 * What Scarlet asked the editor to check on this spot, if anything. An unflagged safe edit has none, so keeping it
 * only clears the review list rather than settling a doubt Scarlet raised.
 */
export function flaggedCheckOf(change: Change, spot: number, keptCheck?: string): string | undefined {
  if (keptCheck) return keptCheck;
  const named = namedTimelineEdits(change)?.[spot] ?? change.timelineEdits?.[spot];
  if (named?.check) return named.check;
  const flag = change.flags?.findLast(f => f.spot === spot);
  if (flag?.check) return flag.check;
  const join = change.appliedReview?.joins[spot];
  if (join) return change.cutReasons?.find(r => r.check && r.start < join.removed.end && r.end > join.removed.start)?.check;
  const unlisted = unlistedTodoMarkers(change).find(t => t.spot === spot);
  if (unlisted) return unlisted.text;
  return undefined;
}

/**
 * Each Keep is recorded on the change it names, so a run of the request hears that the doubt is settled
 * (`keptEdits`). A direct Keep can confirm a tool's decision. A tool can never replace a human decision.
 * Caller holds the write lock.
 */
export function keepEdits(ctx: Ctx, projectId: string, body: KeepEditsRequest, source: "human" | "automatic" = "human") {
  let added = 0;
  let flagged = 0;
  for (const { change, edits } of groupEditsByChange(ctx, projectId, body.edits)) {
    const kept = [...change.kept ?? []];
    let changed = false;
    for (const edit of edits) {
      const index = kept.findIndex(k => k.spot === edit.spot && k.threadId === body.threadId && k.recheck === edit.recheck);
      const prior = kept[index];
      if (prior && (!prior.automatic || source === "automatic")) continue;
      const named = change.timelineEdits?.[edit.spot];
      const label = edit.label ?? prior?.label ?? named?.label, check = edit.check ?? prior?.check ?? named?.check;
      const place = edit.range && body.version ? { version: body.version, range: edit.range } : prior?.place;
      const settledFlag = Boolean(edit.recheck || flaggedCheckOf(change, edit.spot, check));
      kept[prior ? index : kept.length] = { spot: edit.spot, threadId: body.threadId, at: now(), ...(edit.recheck && { recheck: edit.recheck }),
        ...(source === "automatic" && { automatic: true }),
        ...(label && { label: label.slice(0, 180) }), ...(check && { check: check.slice(0, 120) }), ...(place && { place }) };
      changed = true;
      if (!prior) added++;
      if (settledFlag) flagged++;
    }
    if (changed) saveChange(ctx, { ...change, kept });
  }
  return { added, flagged };
}

/** The editor took these Keeps back (⌘Z). Taking back one that isn't recorded changes nothing. Caller holds the write lock. */
export function unkeepEdits(ctx: Ctx, projectId: string, body: UnkeepEditsRequest) {
  let removed = 0;
  for (const { change, edits } of groupEditsByChange(ctx, projectId, body.edits)) {
    const kept = (change.kept ?? []).filter(k => k.threadId !== body.threadId || !edits.some(e => e.spot === k.spot && e.recheck === k.recheck));
    if (kept.length === (change.kept?.length ?? 0)) continue;
    removed += (change.kept?.length ?? 0) - kept.length;
    saveChange(ctx, { ...change, kept: kept.length ? kept : undefined });
  }
  return { removed };
}

/** What the editor kept in a request, oldest first, as its runs hear of it. */
export function keptEdits(ctx: Ctx, projectId: string, threadId: string): KeptEdit[] {
  const changes = ctx.repos.changes.select("project_id = ? AND json_extract(json, '$.kept') IS NOT NULL", [projectId]);
  return changes.flatMap(change => (change.kept ?? []).filter(k => k.threadId === threadId).map(k => ({
    changeId: change.id, spot: k.spot, label: k.label ?? change.description, at: k.at,
    ...(k.check && { check: k.check }), ...(k.place && { place: k.place }) })))
    .sort((a, b) => a.at.localeCompare(b.at));
}

/** A flagged edit as the run that flagged it hears of it: what the editor reads and which request made it. */
interface FlaggedEdit { changeId: string; spot: number; label: string; request: string; range: { start: number; end: number }; at?: number }

/**
 * A run found a doubt about an edit already in the video, its own or another request's: a black gap a cut left, a line
 * played twice. The doubt goes on that edit, and the request that raised it lists the edit as one that needs the
 * editor until they keep it there, as an edit the run flagged as it made it does. Nothing about the edit changes.
 * The edit is named by its change and place, or found on the working cut where `range` falls. The range also
 * records what the editor should inspect. Caller holds the write lock.
 */
export function flagEdit(ctx: Ctx, projectId: string, task: Task, body: FlagEditRequest): { flagged: FlaggedEdit; version: string; alsoThere?: FlaggedEdit[]; playsElsewhere?: string } | { withdrawn: number; changeId: string; spot: number } {
  if (body.withdraw) return withdrawFlags(ctx, projectId, task, body.changeId!, body.spot!);
  return flagsForReview(ctx, projectId, task)(body);
}

/**
 * Resolve a single review against the cut it inspected. A flag can change how review rows are grouped,
 * so the next finding must still address the original spots. Keep this lookup inside the caller's
 * write transaction and reread each change when appending a flag.
 */
export function flagsForReview(ctx: Ctx, projectId: string, task: Task, excludeFromRange?: ReadonlySet<string>, prepared?: ReviewProjection) {
  const project = ctx.repos.projects.withMedia(resolveBranchHeader(ctx, projectId, task.context.branch, task.context.branchId));
  if (!project.head) throw conflict("no_timeline", "There is no video to flag an edit in yet.");
  const read = reviewTimelines(ctx, projectId);
  const head = read(project.head);
  if (!head) throw conflict("no_timeline", "There is no video to flag an edit in yet.");
  const branch = project.branch ?? "main";
  const threads = ctx.repos.projects.threads(projectId, branch);
  const projectChanges = threads.flatMap(t => t.changes);
  // Every applied edit on the working cut of this version, as its own request lists it, so a revision is flagged and
  // not what it replaced, and a short version never accidentally flags an ancestor edit from main.
  // When the call names changeId, only that change's own thread can contain it, so skip projecting every other request.
  const approved = threads.filter(t => t.changes.some(c => c.state === "approved"));
  const links = approved.length ? ctx.repos.versions.links(projectId) : [];
  const projected = projectedRows(prepared, project, project.head) ?? new Map<string, ThreadEdit[]>();
  const version = project.head;
  return (body: FlagEditRequest) => {
    const edits = approved.flatMap(thread => {
      if (body.changeId !== undefined && !thread.changes.some(c => c.id === body.changeId && c.state === "approved")) return [];
      let rows = projected.get(thread.id);
      if (!rows) {
        rows = threadTimeline({ ...thread, flagged: undefined }, head, links, read, project.settings.fps, project.media, projectChanges)
          .filter(e => !e.elsewhere);
        projected.set(thread.id, rows);
      }
      // What the editor rejected isn't in the video any more, and its row shows no note.
      return rows.filter(e => !e.rejected).map(edit => ({ edit, thread }));
    });
    return applyFlag(ctx, projectId, task, body, { version, head, read, edits }, excludeFromRange);
  };
}

function applyFlag(ctx: Ctx, projectId: string, task: Task, body: FlagEditRequest,
  { version: currentVersion, head, read, edits }: {
    version: string;
    head: Timeline;
    read: (version: string) => Timeline | undefined;
    edits: { edit: ThreadEdit; thread: { title: string } }[];
  }, excludeFromRange?: ReadonlySet<string>) {
  const check = body.check!;
  let location: NonNullable<Change["flags"]>[number]["location"];
  if (body.range) {
    const version = body.version && body.version !== "head" ? body.version : head.version;
    if (body.changeId === undefined && version !== head.version) {
      throw conflict("stale_flag_range", `The working cut is now ${head.version}. Read it with timeline_get or timeline_at and give the range there, or identify the edit by changeId and spot.`,
        { currentVersion: head.version });
    }
    const timeline = version === head.version ? head : read(version);
    if (!timeline) throw notFound(`version ${version}`);
    const duration = timelineDuration(timeline);
    if (body.range.end > duration + 1e-6) {
      throw badRequest("invalid_flag_range", `The range must lie on version ${version}, which is ${duration.toFixed(3)} s long. Read that version with timeline_get or timeline_at.`);
    }
    location = { version, range: { start: Math.min(body.range.start, duration), end: Math.min(body.range.end, duration) } };
  }
  const named = (e: { edit: ThreadEdit; thread: { title: string } }): FlaggedEdit => ({ changeId: e.edit.changeId, spot: e.edit.spot,
    label: e.edit.label, request: e.thread.title, range: e.edit.range, ...(e.edit.at !== undefined && { at: e.edit.at }) });
  let found: (typeof edits)[number] | undefined;
  let alsoThere: (typeof edits) = [], playsElsewhere: string | undefined;
  // A cut is a point, where it joins; any other edit is the footage it changed.
  const near = 0.25;
  const overlaps = (e: ThreadEdit, { start, end }: { start: number; end: number }) => e.at !== undefined
    ? e.at >= start - near && e.at <= end + near
    : end - start < 1e-6
      ? start >= e.range.start - near && start <= e.range.end + near
      : Math.min(end, e.range.end) - Math.max(start, e.range.start) > 0;
  if (body.changeId !== undefined) {
    const ref = { changeId: body.changeId, spot: body.spot! }, is = (r: { changeId: string; spot: number }) => r.changeId === ref.changeId && r.spot === ref.spot;
    found = edits.find(e => is(e.edit));
    // Saves of one review group are one edit to the editor, listed by its first. A part of it carries its own doubt, and
    // the whole shows it. Told only that the part wasn't found, one run listed all 112 edits five times to place a doubt (2026-12-16).
    const holder = found ?? edits.find(e => matchesEdit(e.edit, ref));
    if (!found && holder?.edit.decision?.members.some(is)) found = { ...holder, edit: { ...holder.edit, ...ref } };
    // Cuts that meet at one join are one cut now, listed by one of them: a doubt about any of them is about that cut.
    if (!found && holder?.edit.joined?.some(is)) found = holder;
    if (!found) {
      // A cold-open request flagged each of its three options here, which still waited for the editor, and was told
      // only that nothing was found (2026-11-15). An option carries its doubt from when it is saved.
      const staged = ctx.repos.changes.get(body.changeId);
      if (staged?.projectId === projectId && staged.state === "ready") {
        // A dialogue pass's staged cut is a call: the editor decides it whatever is flagged, and reads its reason as the note.
        // A revision told to save a check with timeline_propose tried a review save next, refused too (2026-11-18).
        throw badRequest("not_applied", `${body.changeId} waits for the editor and isn't in the video, so edit_flag can't mark it. ` + (staged.cutReasons?.length
          ? "Its staged cuts are the editor's calls: a doubt about one goes in the reason you save it with (dialogue_revise_cut or dialogue_review_save), which the editor reads on its card."
          : "Give the doubt as the edit's check when you save it with timeline_propose, and withdraw this one there."));
      }
      throw notFound(`edit ${body.spot} of change ${body.changeId} on the working cut`,
        holder && `It is now edit ${holder.edit.spot} of ${holder.edit.changeId}, ${quote(holder.edit.label)}: flag that one if the doubt still holds.`);
    }
    // A doubt about a line at 5:41 was put on edit 0 of a rough cut, the join at the start, and stood on that card for
    // 22 minutes (2026-12-20). An effect can show away from its edit, so it is said and not refused.
    if (location?.version === head.version && !overlaps(found.edit, location.range)) {
      const there = edits.filter(e => e.edit.changeId === found!.edit.changeId && e.edit.spot !== found!.edit.spot && overlaps(e.edit, location!.range));
      const place = (e: ThreadEdit) => e.at !== undefined ? `at ${e.at.toFixed(2)} s` : `${e.range.start.toFixed(2)}\u2013${e.range.end.toFixed(2)} s`;
      playsElsewhere = `This edit plays ${place(found.edit)}, outside the range given. ` + (there.length
        ? `In that range the same change has ${there.slice(0, 4).map(({ edit }) => `edit ${edit.spot} ${quote(edit.label)} (${place(edit)})`).join("; ")}. If the doubt is about one of those, withdraw this one and flag that.`
        : "If the doubt isn't about this edit, withdraw it and flag the one it is about.");
    }
  } else {
    const { start, end } = body.range!;
    // A range-only flag must match an edit's time range (never latching onto a giant unrelated spanning edit like a
    // music bed or bundled pass): at least 20% IoU for span-vs-span, and a local stretch (<= 30 s) for a point flag. To
    // flag a short passage inside a much longer edit, the caller identifies that edit explicitly with changeId and spot.
    const minSpanIou = 0.2;
    const maxPointSpan = 30;
    const isPointFlag = end - start < 1e-6;
    const weigh = (e: ThreadEdit) => {
      // A parallel check can add a To do the reviewer never saw. It cannot be the edit at fault.
      if (excludeFromRange?.has(e.changeId)) return 0;
      if (e.at !== undefined) return e.at >= start - near && e.at <= end + near ? 1 : 0;
      if (isPointFlag) {
        if (start < e.range.start - near || start > e.range.end + near) return 0;
        const span = e.range.end - e.range.start;
        return span <= maxPointSpan ? 1 / (1 + span) : 0;
      }
      const shared = Math.min(end, e.range.end) - Math.max(start, e.range.start);
      if (shared <= 0) return 0;
      const iou = shared / (Math.max(end, e.range.end) - Math.min(start, e.range.start));
      if (iou >= minSpanIou) return iou;
      // A short flagged passage mostly inside a local edit (<= 30 s) matches that edit too, as a point flag does,
      // while still refusing to latch onto giant spanning edits like a full-length music bed unless changeId + spot are given.
      const span = e.range.end - e.range.start;
      return span <= maxPointSpan && shared / (end - start) >= 0.5 ? 0.1 / (1 + span) : 0;
    };
    const there = edits.map(e => ({ ...e, weight: weigh(e.edit) })).filter(e => e.weight > 0).sort((a, b) => b.weight - a.weight);
    if (!there.length) {
      const broader = edits.filter(e => overlaps(e.edit, { start, end }));
      const detail = broader.length
        ? ` Broader edit(s) overlap that spot: ${broader.slice(0, 4).map(({ edit }) =>
          `${edit.changeId}[${edit.spot}] "${edit.label}" (${edit.range.start.toFixed(2)}\u2013${edit.range.end.toFixed(2)} s)`).join("; ")}. ` +
          "Pass changeId and spot explicitly if your doubt is about one of those."
        : " Read the current version's times with timeline_get or timeline_at.";
      throw badRequest("no_edit_there", `No applied edit matches ${start.toFixed(2)}\u2013${end.toFixed(2)} s on the working cut (${currentVersion}).${detail}`);
    }
    [found, ...alsoThere] = there;
  }
  const change = ctx.repos.changes.get(found!.edit.changeId)!;
  const flags = change.flags ?? [];
  // A resumed run is a new task of the same run: the doubt it flags again is the one its earlier attempt flagged.
  const sameRun = ofRun(ctx, task);
  const existing = flags.find(f => f.spot === found!.edit.spot && f.check === check && sameRun(f.taskId) &&
    (!location || !f.location || (location.version === f.location.version && location.range.start === f.location.range.start && location.range.end === f.location.range.end)));
  if (!existing) {
    saveChange(ctx, { ...change, flags: [...flags, { spot: found!.edit.spot, check: check, taskId: task.id, at: now(), location }] });
    logActivity(ctx, { projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "change.flagged",
      summary: `Scarlet flagged ${quote(found!.edit.label)}: ${quote(check, 120)}`,
      data: { changeId: change.id, threadId: change.threadId, taskId: task.id } });
  } else if (location && !existing.location) {
    saveChange(ctx, { ...change, flags: flags.map(f => f === existing ? { ...f, location } : f) });
  }
  return { flagged: named(found!), version: currentVersion, ...(alsoThere.length && { alsoThere: alsoThere.slice(0, 6).map(named) }), ...(playsElsewhere && { playsElsewhere }) };
}

/** The run's attempts: a resumed run is a new task of the same run, and the doubts its earlier attempt raised are its own. */
function ofRun(ctx: Ctx, task: Task) {
  const root = runRoot(task);
  return (taskId: string) => taskId === task.id || (ctx.repos.tasks.get(taskId)?.resumeRootId ?? taskId) === root;
}

/**
 * The run takes back the doubts it raised about one edit with edit_flag, once a later save of its own settled them.
 * Only its own: a doubt another request raised, or one the editor has kept, is not the run's to take back. The edit
 * then needs the editor only if something else holds it in Needs review. Caller holds the write lock.
 */
function withdrawFlags(ctx: Ctx, projectId: string, task: Task, changeId: string, spot: number) {
  const change = ctx.repos.changes.get(changeId);
  if (!change || change.projectId !== projectId) throw notFound(`change ${changeId}`);
  const sameRun = ofRun(ctx, task);
  const mine = (change.flags ?? []).filter(f => f.spot === spot && sameRun(f.taskId));
  if (!mine.length) {
    throw badRequest("no_flag", `This run raised no doubt about edit ${spot} of ${changeId} with edit_flag, so there is nothing to withdraw. ` +
      "A check saved with the edit itself stays until the editor keeps it.");
  }
  saveChange(ctx, { ...change, flags: (change.flags ?? []).filter(f => !mine.includes(f)) });
  logActivity(ctx, { projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "change.unflagged",
    summary: `Scarlet withdrew its doubt: ${quote(mine.at(-1)!.check, 120)}`,
    data: { changeId, threadId: change.threadId, taskId: task.id } });
  return { withdrawn: mine.length, changeId, spot };
}

/** A doubt the run raised with edit_flag that still holds the edit in Needs review. */
export type OpenFlag = NonNullable<RepeatAuditResult["openFlags"]>[number];

/**
 * The doubts this run raised with edit_flag that still hold: each cue raised since the editor last kept its edit.
 * The closing check reports them so a run that went on to fix a flagged spot can take its doubt back.
 */
export function openFlagsOf(ctx: Ctx, projectId: string, task: Task, changes: readonly Change[] = ctx.repos.changes.select("project_id = ?", [projectId])): OpenFlag[] {
  const sameRun = ofRun(ctx, task);
  const open: OpenFlag[] = [];
  const settled = new Map<string, string>();
  for (const change of changes) {
    const key = change.kept && change.threadId === threadOf(task) ? reviewGroupKey(change) : undefined;
    if (key) settled.set(key, settledUntil([{ change }], settled.get(key)));
  }
  for (const change of changes) {
    if (change.state !== "approved" || !change.flags?.length) continue;
    const until = settled.get(reviewGroupKey(change) ?? "") ?? "";
    for (const spot of new Set(change.flags.map(f => f.spot))) {
      const group = editFlagGroup(change, spot, sameRun);
      if (group.kept) continue;
      const label = change.timelineEdits?.[spot]?.label ?? change.cutReasons?.[spot]?.summary;
      for (const flag of group.flags) {
        if (flag.at <= until) continue;
        open.push({ changeId: change.id, spot, check: flag.check, ...(label && { label }), ...(flag.location && { location: flag.location }) });
      }
    }
  }
  return open;
}
