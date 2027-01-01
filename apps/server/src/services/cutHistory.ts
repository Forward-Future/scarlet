import { adjustmentReview, changeEdits, cutTook, collapsedSweep, editPlacedClips, playsSame, unlistedTodoMarkers, unlistedTodos, type EditRef, type User } from "@scarlet/shared";
import { adjustCut, adjustEdit, applyOps, clipEnd, cutAdjustBounds, diffTimelines, editAdjustmentOptions, followLooks, frameAligned, HistoryConflict, historyLineage, laidByUndone, mainFootage, makeTimeMap, mergeSave, newId, OpError, planRevert, playedAtJoin, playsAsBefore, putBackCut, putBackLooks, putBackMarkers, putBackSplit, removedJoins, sameClock, sameContent, sameLook, sourceAt, subtractRanges, timelineDuration, undoneSince, unplayedRanges, withoutUndone, type Change, type Clip, type CutNeighbours, type Project, type TimeRange, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { conflict, notFound } from "../errors.js";
import { sharedVersions } from "../repo/versions.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { ensureBranchHead, publishBranches, updateBranchHead } from "./branches.js";
import { expandDecisions, putBackBundle, rejectionPeers, replacedTodo } from "./rejection.js";
import { ensureProjectHead, resolveTimeline, storeVersion } from "./timeline.js";

export function checkoutVersion(ctx: Ctx, user: User, projectId: string, target: string) {
  return ctx.db.transaction(() => {
    const project = ensureProjectHead(ctx, projectId);
    const { head } = project;
    if (!ctx.repos.versions.exists(project.id, target)) throw notFound(`version ${target}`);
    if (target === head) throw conflict("already_head", "that version is already the head");
    const change: Change = {
      id: newId("chg"),
      projectId: project.id,
      branch: project.branch,
      branchId: project.branchId,
      fromVersion: head,
      toVersion: target,
      description: `Checked out version ${target}`,
      author: actorFor(user),
      noteIds: [],
      ranges: [],
      state: "approved",
      renders: [],
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.repos.changes.put(change);
    const updated = ctx.repos.projects.update(project.id, { head: target });
    ctx.bus.publish({ type: "change.updated", projectId: project.id, change });
    ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
    const previous = ctx.repos.versions.get(project.id, head);
    const restored = ctx.repos.versions.get(project.id, target);
    logActivity(ctx, {
      projectId: project.id,
      actor: actorFor(user),
      type: "version.restored",
      summary: `${user.name} restored an earlier version of the edit${restored?.description ? `: ${quote(restored.description)}` : ""}`,
      data: {
        changeId: change.id,
        branch: project.branch,
        version: target,
        from: head,
        ...(previous && { durationBefore: timelineDuration(previous.timeline) }),
        ...(restored && { durationAfter: timelineDuration(restored.timeline) }),
      },
    });
    return { project: updated };
  }, "immediate")();
}

/** Shared timeline reader and call-scoped change memo for a single read-only `planRevert`. */
function historyReaders(ctx: Ctx, project: Pick<Project, "id" | "head">) {
  const saved = sharedVersions(ctx.repos.versions, project.id);
  const changes = new Map<string, ReturnType<typeof ctx.repos.changes.get>>();
  return {
    read: (id: string) => saved(id) ?? resolveTimeline(ctx, project, id),
    changeOf: (id: string) => {
      if (!changes.has(id)) changes.set(id, ctx.repos.changes.get(id));
      return changes.get(id)!;
    },
  };
}

export function recordHistoryEdit(ctx: Ctx, user: User, projectId: string, target: string,
  action: "revert" | "restore", expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.transaction(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const selected = ctx.repos.versions.get(projectId, target);
    if (!selected) throw notFound("version");
    let result = selected.timeline;
    if (action === "revert") {
      const { read, changeOf } = historyReaders(ctx, project);
      try {
        result = planRevert(ctx.repos.versions.links(projectId), head, target, project.settings.fps, read, changeOf);
      } catch (e) {
        if (e instanceof HistoryConflict) throw conflict("revert_conflict", e.message);
        throw e;
      }
    } else if (head === target) throw conflict("already_head", "The video is already on this version.");
    const description = `${action === "revert" ? "Undo" : "Restore"} · ${selected.description ?? target}`;
    const author = actorFor(user);
    const id = newId("chg");
    const saved = storeVersion(ctx, projectId, result, { parent: head, author, description, changeId: id });
    const change: Change = { id, projectId, branch: project.branch, branchId: project.branchId, description, author, decidedBy: author, state: "approved",
      fromVersion: head, toVersion: saved.version, appliedOnto: head, appliedVersion: saved.version,
      revertsVersion: action === "revert" ? target : undefined, noteIds: [], renders: [],
      ranges: diffTimelines(timeline, saved, project.settings.fps).ranges, createdAt: now(), updatedAt: now() };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, { projectId, actor: author, type: action === "revert" ? "change.undone" : "version.restored",
      summary: description, data: {
        changeId: id, target, from: head, version: saved.version, branch: project.branch,
        durationBefore: timelineDuration(timeline), durationAfter: timelineDuration(saved), rangesCount: change.ranges.length,
      } });
    // The new timeline comes back with the answer, so the window shows it without reading it again.
    return { project: updated, change, timeline: saved };
  }, "immediate")();
}

/**
 * An edit the editor rejected, as their list has it on the video now. A cut says where its join is and the footage it
 * took out; any other edit says the stretch it plays in. `revised` is an edit that has had a revision: only what its
 * latest version changed is known here.
 */
export interface RejectedEdit {
  changeId: string; spot: number; label: string; range: TimeRange; revised?: boolean;
  /** All the edit did was leave a marker for the editor, such as a to-do: rejecting it takes that marker off. */
  marker?: boolean;
  at?: number; before?: { version: string; removed: TimeRange };
}

/** The version a cut was made on, where the footage it took out starts there, the video it first left, and the changes that have made it what it is, latest first. */
interface CutMadeOn { timeline: Timeline; start: number; made?: Timeline; changes: Change[] }

/**
 * The version a cut was made on, and where the footage it took out starts there. Only that version has what else went with
 * the footage and how each shot of it looked: the one the cut's row names can be a copy put together for its Before
 * (`reviewOnLatest`). A cut whose edges were dragged since goes back to the change that first made it, and one of a video
 * built from the pieces to keep to the version with what it left out. Nothing where none of them plays the footage whole.
 */
function cutMadeOn(ctx: Ctx, projectId: string, cut: EditRef & { before: { version: string; removed: TimeRange } }, fps: number): CutMadeOn | undefined {
  const read = sharedVersions(ctx.repos.versions, projectId);
  const named = read(cut.before.version), { start, end } = cut.before.removed;
  if (!named) return;
  /** Each version the cut can have been made on, with the one it became then. */
  const madeOn = new Map<string, string>(), seen = new Set<string>(), changes: Change[] = [];
  for (let ref: EditRef | undefined = cut; ref && !seen.has(ref.changeId);) {
    seen.add(ref.changeId);
    const change = ctx.repos.changes.get(ref.changeId);
    if (change?.projectId !== projectId) break;
    changes.push(change);
    const on = (version: string) => { if (!madeOn.has(version)) madeOn.set(version, change.appliedVersion ?? change.toVersion); };
    on(change.appliedOnto ?? change.fromVersion);
    if (change.appliedReview) on(change.appliedReview.originalVersion);
    const { replaces }: { replaces?: EditRef } = change.timelineEdits?.[ref.spot] ?? {};
    if (!replaces && change.leftOut?.version) on(change.leftOut.version);
    ref = replaces;
  }
  // With no record of the change, the version named is all there is to go by.
  if (!madeOn.size) return { timeline: named, start, changes };
  for (const [version, made] of madeOn) {
    if (version === cut.before.version) return { timeline: named, start, made: read(made), changes };
    const timeline = read(version);
    if (!timeline) continue;
    const map = makeTimeMap(named, timeline, fps), from = map(start, "right"), to = map(end, "left");
    if (from === null || to === null || Math.abs(to - from - (end - start)) > 1 / fps) continue;
    // The same footage can play somewhere else too, as a hook does: the cut's is between what still plays either side of it.
    if ((map(start, "left") ?? from) <= from + 1 / fps && (map(end, "right") ?? to) >= to - 1 / fps) return { timeline, start: from, made: read(made), changes };
  }
}

/**
 * Whether `result` has back all that the versions of a revised cut took out, as far as its latest one had it out. A version
 * can have cut another passage and left the first one out. The list has a row for the one it cut: with only that back, the
 * rest of the edit stayed out, and nothing in the list was left to say so (2026-12-16).
 */
function hasVersionsBack(ctx: Ctx, projectId: string, { changeId, spot }: EditRef, result: Timeline, fps: number): boolean {
  const read = sharedVersions(ctx.repos.versions, projectId), changeOf = (id: string) => ctx.repos.changes.get(id);
  const latest = changeOf(changeId), video = latest && read(latest.appliedVersion ?? latest.toVersion);
  if (!video || !latest.timelineEdits?.[spot]?.replaces) return true;
  return cutTook(spot, latest, read, fps, changeOf).every(({ version, removed }) => {
    const on = read(version);
    if (!on) return true;
    // B-roll that lay over it can have been taken off since: it plays again where it runs on whole.
    const map = makeTimeMap(on, result, fps), start = map(removed.start, "right"), end = map(removed.end, "left");
    if (start !== null && end !== null && Math.abs(end - start - (removed.end - removed.start)) <= 1 / fps) return true;
    const [left, now] = [video, result].map(tl => subtractRanges([removed], unplayedRanges(on, tl, fps)));
    return subtractRanges([removed], [...left!, ...now!]).every(({ start, end }) => end - start <= 1 / fps);
  });
}

/**
 * The versions either side of a save. Its edits are named at their times on `toVersion`. Where it went onto a video another
 * save had made shorter or longer, those times are other footage's there, so it is read as it was made: its clips and
 * markers keep their ids.
 */
function sidesOf(ctx: Ctx, projectId: string, change: Change, fps: number) {
  const read = sharedVersions(ctx.repos.versions, projectId), madeOn = read(change.fromVersion), landedOn = read(change.appliedOnto ?? change.fromVersion);
  const moved = madeOn && landedOn && !sameClock(madeOn, landedOn, fps);
  return { before: moved ? madeOn : landedOn, after: read(moved ? change.toVersion : change.appliedVersion ?? change.toVersion) };
}

/**
 * `video` without what one edit of a save did: how it set clips to look and sound, and the clips it laid. Either can be
 * gone already. Nothing where that can't be told from the rest of the save, or has changed since.
 */
function withoutEdit(video: Timeline, change: Change, spot: number, before: Timeline, after: Timeline, fps: number): Timeline | undefined {
  const named = change.timelineEdits?.map(edit => edit.range) ?? change.ranges, range = named[spot], ops = change.ops ?? [];
  if (!range) return;
  const alone = named.length === 1 && !unlistedTodoMarkers(change, { before, after, fps }).length && !change.leftOut?.joins.length;
  const all = () => alone && mergeSave(after, before, video, fps, false) || undefined;
  if (!ops.length) return all();
  const off = putBackLooks(video, before, after, ops, range, named, fps, true) ?? putBackSplit(video, before, after, ops, range) ?? putBackBundle(video, before, after, change, spot, fps);
  if (off) return off;
  // The clips it laid, such as B-roll, and the pieces a cut since has split off them, which lie where they did.
  const clipsOf = (tl: Timeline) => tl.tracks.flatMap(({ id, clips }) => clips.map(clip => ({ clip, track: id }))), had = new Set(clipsOf(before).map(({ clip }) => clip.id));
  const split = new Set(ops.map(op => op.newClipId)), saved = clipsOf(after), then = makeTimeMap(video, after, fps);
  const added = new Set((alone ? saved.map(({ clip }) => clip).filter(clip => !split.has(clip.id)) : editPlacedClips(change, named, { before, after, fps })[spot]!).map(({ id }) => id).filter(id => !had.has(id)));
  type On = (typeof saved)[number];
  const laid = saved.filter(({ clip }) => added.has(clip.id)), lies = ({ clip, track }: On, { clip: was, track: on }: On) => {
    const middle = (clip.timelineIn + clipEnd(clip)) / 2, at = then(middle);
    if (at === null || on !== track || at <= was.timelineIn || at >= clipEnd(was)) return false;
    if (clip.kind === "media") return was.kind === "media" && was.mediaId === clip.mediaId && Math.abs(sourceAt(was, at) - sourceAt(clip, middle)) <= was.speed / fps;
    return clip.kind === was.kind && (clip.kind !== "caption" || (was as typeof clip).text.includes(clip.text));
  };
  const laidAs = (is: On) => laid.find(was => was.clip.id === is.clip.id || lies(is, was));
  if (!laid.length || clipsOf(video).some(is => { const was = laidAs(is); return was && !(lies(is, was) && sameLook(is.clip, was.clip, fps)); })) return all();
  const tracks = video.tracks.map(track => ({ ...track, clips: track.clips.filter(clip => !laidAs({ clip, track: track.id })) }));
  // A track it added for them goes too.
  const rest = { ...video, tracks: tracks.filter(({ id, clips }) => clips.length || before.tracks.some(t => t.id === id) || !after.tracks.some(t => t.id === id)) };
  const others = alone ? ops.filter(op => op.op !== "addClip" && op.op !== "addTrack" && !added.has(op.clipId as string)) : [];
  return others.length ? putBackLooks(rest, before, after, others, range, named, fps, true) ?? all() : rest;
}

/** A version of an edit, with the change that made it. */
type EditVersion = EditRef & { change: Change };

/** The versions of an edit, the latest first. A to-do that it took the place of is none of them. */
function versionsOf(ctx: Ctx, project: Pick<Project, "id" | "settings">, edit: EditRef, changeOf = (id: string) => ctx.repos.changes.get(id)): EditVersion[] {
  const versions: EditVersion[] = [];
  for (let ref: EditRef | undefined = edit; ref && !versions.some(({ changeId }) => changeId === ref!.changeId);) {
    const { changeId, spot }: EditRef = ref, change = changeOf(changeId);
    if (!change || (versions.length && replacedTodo(ctx, project, ref))) break;
    versions.push({ changeId, spot, change });
    ref = change.timelineEdits?.[spot]?.replaces;
  }
  return versions;
}

/** `tl` without some stretches of it. */
const withoutStretches = (tl: Timeline, gone: TimeRange[], fps: number) =>
  applyOps(tl, gone.filter(r => r.end - r.start > 0.5 / fps).sort((a, b) => b.start - a.start).map(({ start, end }) => ({ op: "rippleDelete", start, end })));

/** Where a stretch of `on` plays on another version, whole and in one piece. */
function playedOn(on: Timeline, { start, end }: TimeRange, other: Timeline, fps: number): TimeRange | undefined {
  const map = makeTimeMap(on, other, fps), from = map(start, "right"), to = map(end, "left");
  if (from !== null && to !== null && Math.abs(to - from - (end - start)) <= 1 / fps) return { start: from, end: to };
}

/** Where a stretch of `on` last played before `version`, going by the saves since that left the video shorter. */
function lastPlayed(ctx: Ctx, projectId: string, on: Timeline, range: TimeRange, version: string, fps: number): { timeline: Timeline; start: number } | undefined {
  const { versions } = ctx.repos, read = sharedVersions(versions, projectId), parents = new Map(versions.links(projectId).map(v => [v.version, v.parent]));
  for (let made = version, onto = parents.get(made); onto; made = onto, onto = parents.get(made)) {
    if (versions.duration(projectId, onto)! - versions.duration(projectId, made)! <= 0.5 / fps) continue;
    const timeline = read(onto), there = timeline && playedOn(on, range, timeline, fps);
    if (there) return { timeline, start: there.start };
  }
}

/**
 * Whether an edit of a save did nothing but take footage out or put some in. What plays before and after it is the same
 * then, in the same order and at the same pace, and footage it put back plays as it last did. Another take in place of one
 * is more than that. Where the save has `others`, only what it changed over `range`, and over none of those, counts.
 */
function onlyFootage(ctx: Ctx, projectId: string, before: Timeline, after: Timeline, range: TimeRange, others: TimeRange[], fps: number): boolean {
  const near = 1 / fps, took = unplayedRanges(before, after, fps), gave = unplayedRanges(after, before, fps);
  try {
    const left = withoutStretches(before, took, fps), kept = withoutStretches(after, gave, fps);
    /** Where a stretch of `after` is with the footage it put in gone again. */
    const place = ({ start, end }: TimeRange): TimeRange => {
      const [from, to] = [start, end].map(t => gave.reduce((at, r) => at - Math.max(0, Math.min(t, r.end) - r.start), t)) as [number, number];
      return { start: from, end: to };
    };
    const own = others.length ? subtractRanges([place(range)], others.map(place)).filter(r => r.end - r.start > near) : [{ start: 0, end: timelineDuration(kept) }];
    return own.every(r => playsSame(left, kept, r, fps)) && gave.filter(r => !others.length || (r.start <= range.end + near && r.end >= range.start - near)).every(r => {
      const last = lastPlayed(ctx, projectId, after, r, before.version, fps), length = r.end - r.start;
      const alone = (tl: Timeline, start: number) => withoutStretches(tl, [{ start: 0, end: start }, { start: start + length, end: timelineDuration(tl) }], fps);
      return last ? playsSame(alone(last.timeline, last.start), alone(after, r.start), { start: 0, end: length }, fps) : !took.length;
    });
  } catch (e) {
    if (e instanceof OpError) return false;
    throw e;
  }
}

/** Whether an edit did something to most of the video, as a voice cleaned all along, that is still on `head`. That stays. */
function staysOn(head: Timeline, change: Change, { spot, range }: { spot: number; range: TimeRange }, before: Timeline, after: Timeline, fps: number): boolean {
  if (2 * (range.end - range.start) <= timelineDuration(after) || !sameClock(before, after, fps) || !sameClock(after, before, fps)) return false;
  const without = withoutEdit(head, change, spot, before, after, fps);
  return !without || !sameContent(without, head);
}

/** What an earlier version of a cut's edit did: how it comes `off` a video, where it does without its whole save going. */
interface EarlierLook extends EditRef { off?: (tl: Timeline) => Timeline | undefined }

/**
 * What an edit did before it was a cut, as a zoom that was sent back to be cut instead: that goes with it. Each such
 * version of it, latest first, with how it comes `off` a video. One that changed the pace or the order of the footage, or
 * cut and zoomed in one save, comes off with that save alone (`withoutVersions`). A to-do is no version of it, and footage it
 * put in itself comes back, and what it did to most of the video stays (`staysOn`).
 */
function earlierLooks(ctx: Ctx, project: Pick<Project, "id" | "settings">, head: Timeline, cut: EditRef, changeOf = (id: string) => ctx.repos.changes.get(id)): EarlierLook[] {
  const { fps } = project.settings, read = sharedVersions(ctx.repos.versions, project.id);
  return versionsOf(ctx, project, cut, changeOf).slice(1).flatMap(({ changeId, spot, change }): EarlierLook[] => {
    const edits = changeEdits(change, read, fps, changeOf), edit = edits.find(edit => edit.spot === spot), { before, after } = sidesOf(ctx, project.id, change, fps);
    if (!edit || !before || !after) return [{ changeId, spot }];
    const others = edits.filter(other => other !== edit).map(({ range }) => range);
    if (edit.kind === "cut" || edit.kind === "restore" || edit.kind === "insert" || (!others.length && Math.abs(timelineDuration(after) - timelineDuration(before)) > 1 / fps))
      return onlyFootage(ctx, project.id, before, after, edit.range, others, fps) ? [] : [{ changeId, spot }];
    return staysOn(head, change, edit, before, after, fps) ? [] : [{ changeId, spot, off: tl => withoutEdit(tl, change, spot, before, after, fps) }];
  });
}

/** `video`, where a cut's footage is back, without what its edit had set or laid there before it was a cut. */
const withoutEarlierLooks = (video: Timeline, looks: EarlierLook[]) => looks.reduce<Timeline | undefined>((tl, { off }) => tl && off?.(tl), video);

/** The video on `head` with the saves that made `versions` taken out, as undoing each in History takes it out: what was made on them is kept. */
function withoutSaves(ctx: Ctx, project: Pick<Project, "id" | "head" | "settings">, head: string, versions: string[]): Timeline {
  const links: Parameters<typeof planRevert>[0] = [...ctx.repos.versions.links(project.id)];
  let from = head;
  // History is read with all but the last of them already out, so none is replayed onto another that is going.
  versions.slice(0, -1).forEach((version, i) => {
    const pending = `pending-reject-${i}`;
    links.push({ version: pending, parent: from, revertsVersion: version, changeId: null, pending: true });
    from = pending;
  });
  const { read, changeOf } = historyReaders(ctx, project);
  return planRevert(links, from, versions.at(-1)!, project.settings.fps, read, changeOf);
}

/**
 * The video as if some cuts' edits had never been made, with nothing taken off by itself: each save of their `versions` comes
 * out whole, but one that `staysOn`. What another edit had cut and they had put back stays back, as it was before that cut.
 * Nothing where one of those made another edit too or put one back, where something since can't be kept without them, or
 * where some of the footage of `cuts` isn't back then that hadn't come with them.
 */
function withoutVersions(ctx: Ctx, project: Pick<Project, "id" | "head" | "settings">, head: string, versions: EditVersion[], undone: UndoneEdits, cuts: Array<{ length: number; madeOn: CutMadeOn }>): Timeline | undefined {
  const { id, settings: { fps } } = project, read = sharedVersions(ctx.repos.versions, id), video = read(head)!;
  const saves = new Set<string>(), sides: Array<ReturnType<typeof sidesOf>> = [];
  for (const { change, spot } of versions) {
    const edits = changeEdits(change, read, fps, id => ctx.repos.changes.get(id)), edit = edits.find(edit => edit.spot === spot), side = sidesOf(ctx, id, change, fps);
    if (edit && side.before && side.after && staysOn(video, change, edit, side.before, side.after, fps)) continue;
    if (change.rejects || change.reviewGroup || edits.some(edit => edit.spot !== spot)) return;
    const version = change.appliedVersion ?? change.toVersion;
    if (!undone.history.undone.has(version)) saves.add(version);
    sides.push(side);
  }
  /** Whether footage came into the video with one of them, and hadn't been in it before. */
  const came = (on: Timeline, range: TimeRange) => sides.some(({ before, after }) => before && after
    && playedOn(on, range, after, fps) && !playedOn(on, range, before, fps) && !lastPlayed(ctx, id, on, range, before.version, fps));
  try {
    const without = sides.reduce<Timeline | undefined>((tl, { before, after }) => before && after ? unplayedRanges(after, before, fps).reduce((tl, r) => {
      const last = tl && lastPlayed(ctx, id, after, r, before.version, fps), length = r.end - r.start;
      if (!last || playedOn(last.timeline, { start: last.start, end: last.start + length }, tl, fps)) return tl;
      const cut = removedJoins(last.timeline, tl, fps).find(({ removed }) => Math.max(Math.abs(removed.start - last.start), Math.abs(removed.end - last.start - length)) <= 1 / fps);
      return cut && putBackCut(tl, cut.at, length, fps, last);
    }, tl) : tl, withoutSaves(ctx, project, head, [...saves]));
    return without && cuts.every(({ length, madeOn: { timeline, start } }) => timeline.tracks.every(track => track.clips.every(clip => {
      const alone = { ...timeline, tracks: [{ ...track, clips: [clip] }] };
      return clip.kind !== "media" || clip.timelineIn >= start + length || clipEnd(clip) <= start || unplayedRanges(alone, without, fps).every(r => {
        const from = Math.max(r.start, start, clip.timelineIn), to = Math.min(r.end, start + length, clipEnd(clip));
        return to - from <= 1 / fps || came(alone, { start: from, end: to });
      });
    }))) ? without : undefined;
  } catch (e) {
    if (!(e instanceof HistoryConflict)) throw e;
  }
}

/** Where an edit laid a marker on the video it made, took one off it or moved one, from there too. */
function markersMoved(from: Timeline, to: Timeline, fps: number): TimeRange[] {
  const map = makeTimeMap(from, to, fps), old = new Map(from.markers.map(m => [m.id, m])), now = new Map(to.markers.map(m => [m.id, m]));
  return [...new Set([...old.keys(), ...now.keys()])].flatMap(id => (["time", "end"] as const).flatMap(edge => {
    const before = old.get(id)?.[edge], was = before === undefined ? undefined : map(before) ?? undefined, is = now.get(id)?.[edge];
    return was !== undefined && is !== undefined && Math.abs(was - is) <= 1 / fps ? [] : [was, is].flatMap(t => t === undefined ? [] : [{ start: t, end: t }]);
  }));
}

/**
 * The clips that rejected cuts have put back since `version`, on the way to `head`, each with the last version it was on
 * before its cut. One that was on `version` is left out: what that changed on it, it changed by name.
 */
function putBackSince(ctx: Ctx, projectId: string, head: string, version: string): Map<string, Timeline | undefined> {
  const links = ctx.repos.versions.links(projectId), entries = new Map(links.map(v => [v.version, v]));
  const read = sharedVersions(ctx.repos.versions, projectId), clips = (tl?: Timeline) => new Set(tl?.tracks.flatMap(t => t.clips.map(c => c.id)));
  const back = new Map<string, Timeline | undefined>(), gone = new Set<string>();
  let since = true;
  for (const id of historyLineage(links, head).lineage) {
    if (id === version) since = false;
    if (gone.size || !since) {
      const tl = read(id), has = clips(tl);
      for (const clip of gone) if (has.has(clip)) back.set(clip, tl), gone.delete(clip);
      if (id === version) for (const clip of has) back.delete(clip);
    }
    if (!since && !gone.size) break;
    const { parent, changeId } = entries.get(id)!, change = since && changeId ? ctx.repos.changes.get(changeId) : null;
    if (!parent || !change?.rejects || change.ops?.length) continue;
    const had = clips(read(parent));
    for (const clip of clips(read(id))) if (!had.has(clip) && !back.has(clip)) back.set(clip, undefined), gone.add(clip);
  }
  return back;
}

/**
 * The saves on the way to `head` that rejections since have taken off the video whole, as undoing them in History does,
 * other than cuts: those have their footage back, and what their edits had been before goes with them.
 */
function turnedDown(ctx: Ctx, project: Pick<Project, "id" | "settings">, { lineage, undone }: ReturnType<typeof historyLineage>, entries: Map<string, { parent: string | null }>, fps: number): string[] {
  const { changes, versions } = ctx.repos, on = (version?: string) => version !== undefined && lineage.has(version) && !undone.has(version);
  const read = sharedVersions(versions, project.id), near = 1 / fps;
  /** The spots of each change that were rejected, and whether one of them wasn't a cut. */
  const off = new Map<string, { spots: Set<number>; laid: boolean }>();
  const took = ({ changeId, spot }: EditRef, laid: boolean) => {
    const { spots, laid: more } = off.get(changeId) ?? { spots: new Set(), laid: false };
    off.set(changeId, { spots: spots.add(spot), laid: laid || more });
  };
  // Many of them can be cuts of one pass, whose change is long.
  const known = new Map<string, Change | null>();
  const changeOf = (id: string) => {
    if (!known.has(id)) known.set(id, changes.get(id));
    return known.get(id)!;
  };
  for (const change of changes.select("project_id = ? AND json_extract(json, '$.rejects') = 1", [project.id])) {
    const version = change.appliedVersion ?? change.toVersion, parent = entries.get(version)?.parent;
    if (change.ops?.length || !parent || !on(version)) continue;
    const longer = versions.duration(project.id, version)! - versions.duration(project.id, parent)! > near;
    const footage = longer ? removedJoins(read(version)!, read(parent)!, fps).map(join => join.removed) : [];
    for (const { range, replaces } of change.timelineEdits ?? []) {
      if (!replaces) continue;
      took(replaces, !footage.some(r => Math.abs(r.start - range.start) <= near && Math.abs(r.end - range.end) <= near));
      for (const look of earlierLooks(ctx, project, read(parent)!, replaces, changeOf)) took(look, true);
    }
  }
  return [...off].flatMap(([id, { spots, laid }]) => {
    const change = laid ? changeOf(id) : null, version = change?.appliedVersion ?? change?.toVersion, named = change?.timelineEdits;
    if (!change || change.rejects || !named?.length || !on(version)) return [];
    // A look on the whole video saved with an edit for each clip is one row, at the first spot.
    const before = read(change.appliedOnto ?? change.fromVersion), after = read(version!);
    return named.every((_, spot) => spots.has(spot)) || (spots.has(0) && before && after && collapsedSweep(change, named, { before, after }, [])) ? [version!] : [];
  });
}

type UndoneEdits = ReturnType<typeof undoneEdits>;
/**
 * The edits undone since on the way to `head`, or taken off by rejecting them. A cut's footage goes back without what one
 * of them had laid over it, or set on it, so where one touched that footage the versions with it on are read as they are
 * without it. Every save after it is made again for that, so an edit that was nowhere near is left on them.
 */
function undoneEdits(ctx: Ctx, project: Pick<Project, "id" | "head" | "settings">, head: string, fps: number) {
  const links = [...ctx.repos.versions.links(project.id)], entries = new Map(links.map(v => [v.version, v]));
  let tip = head;
  for (const revertsVersion of turnedDown(ctx, project, historyLineage(links, head), entries, fps)) {
    const version = `turned-down-${revertsVersion}`;
    links.push({ version, parent: tip, revertsVersion, changeId: null, createdAt: now() });
    tip = version;
  }
  const history = historyLineage(links, tip);
  const saved = sharedVersions(ctx.repos.versions, project.id), read = (id: string) => saved(id) ?? resolveTimeline(ctx, project, id);
  const change = (id: string) => ctx.repos.changes.get(id), frame = 1 / fps;
  const clipsOf = (tl?: Timeline) => new Map(tl?.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const looksAs = (c: Clip, clips: Map<string, Clip>) => { const is = clips.get(c.id); return !!is && sameLook(c, is, fps); };
  /** The video each made, where it changed it, and the clips it laid or gave their look. */
  const made = new Map<string, { video: Timeline; changed: TimeRange[]; gave: () => Set<string> }>();
  let standing: Map<string, Clip> | undefined;
  /**
   * Whether one of the edits `ids` changed something where the footage from `start` to `end` of `on` was then, or what was
   * left of it, or where a clip was that goes back with it. One that was all there goes back where another of its track looks
   * as it did, so an edit counts too that laid the others or gave them their look, where none of them has it now.
   */
  const touched = (ids: Iterable<string>, on: Timeline, { start, end }: TimeRange) => [...ids].some(id => {
    let edit = made.get(id);
    if (!edit) {
      const { parent, changeId } = entries.get(id)!, video = read(id), from = parent ? read(parent) : undefined, save = changeId ? change(changeId) : null;
      // A save knows where it changed the video it was made on. Comparing the two again took longer with each edit turned down.
      const known = save?.toVersion === id && save.ranges.length ? save.ranges : undefined;
      let given: Set<string> | undefined;
      const laid = (before = clipsOf(from)) => new Set([...clipsOf(video).values()].flatMap(c => looksAs(c, before) ? [] : [c.id]));
      made.set(id, edit = { video, gave: () => given ??= laid(), changed: from ? [...known ?? diffTimelines(from, video, fps).ranges, ...markersMoved(from, video, fps)] : [{ start: 0, end: timelineDuration(video) }] });
    }
    const { video, changed, gave } = edit, map = makeTimeMap(on, video, fps), length = end - start;
    const did = (from: number, to: number) => changed.some(r => r.start <= to + frame && r.end >= from - frame);
    let from = map(start, "right"), to = map(end, "left");
    if (from === null || to === null || Math.abs(to - from - length) > frame) [from, to] = [map(start, "left"), map(end, "right")];
    if (from === null || to === null || to < from - frame || to > from + length + frame || did(from, to)) return true;
    // A later edit can have moved a clip there since.
    const back = new Set(on.tracks.flatMap(t => t.clips.filter(c => c.timelineIn < end - frame && clipEnd(c) > start + frame && (c.timelineIn > start - frame || clipEnd(c) < end + frame)).map(c => c.id)));
    return video.tracks.some(t => t.clips.some(c => back.has(c.id) && did(c.timelineIn, clipEnd(c)))) || on.tracks.some(({ clips }) => {
      const others = clips.filter(c => c.timelineIn < start - frame || clipEnd(c) > end + frame);
      return others.length < clips.length && others.some(c => gave().has(c.id)) && !others.some(c => looksAs(c, standing ??= clipsOf(read(head))));
    });
  });
  let found: Map<string, Timeline> | undefined;
  /** The versions of the branch as they are without them. One is left out where what they had laid on it is on the video again, as an earlier version brought it back. */
  const without = () => {
    if (found) return found;
    found = withoutUndone(links, tip, history.lineage, fps, read, change);
    if (!found.size) return found;
    const { tracks, markers } = read(head), on = new Set([...tracks.flatMap(t => t.clips), ...markers].map(({ id }) => id));
    for (const version of [...found.keys()]) if ([...laidByUndone(links, history, version, change)].some(id => on.has(id))) found.delete(version);
    return found;
  };
  return { head, links, history, touched, without };
}

/** Where the footage of a cut plays on `video`, which has it back: at another pace than when it was cut, it can take longer or shorter. */
function playsNow(video: Timeline, { at, length, madeOn }: { at: number; length: number; madeOn: CutMadeOn }, fps: number): TimeRange {
  const map = makeTimeMap(madeOn.timeline, video, fps), start = map(madeOn.start, "right") ?? at, end = map(madeOn.start + length, "left") ?? start;
  return end > start ? { start, end } : { start: at, end: at + length };
}

/** `cuts`, each with what it was made on, without the edits undone since. */
function cutsMadeOn<C extends EditRef & { before: { version: string; removed: TimeRange } }>(ctx: Ctx, project: Pick<Project, "id" | "head">, undone: UndoneEdits, cuts: C[], fps: number): Array<C & { madeOn?: CutMadeOn }> {
  const placed = cuts.map(cut => ({ ...cut, madeOn: cutMadeOn(ctx, project.id, cut, fps) }));
  return placed.map(cut => {
    const { madeOn, before: { removed } } = cut, version = madeOn?.timeline.version, length = removed.end - removed.start;
    const timeline = version && undone.touched(undoneSince(undone.links, undone.history, version), madeOn.timeline, { start: madeOn.start, end: madeOn.start + length }) ? undone.without().get(version) : undefined;
    if (!madeOn || !timeline) return cut;
    const map = makeTimeMap(madeOn.timeline, timeline, fps);
    const start = map(madeOn.start, "right"), end = map(madeOn.start + length, "left");
    if (start === null || end === null || Math.abs(end - start - length) > 1 / fps) return cut;
    return { ...cut, madeOn: { ...madeOn, timeline: { ...timeline, version: madeOn.timeline.version }, start } };
  });
}

/** A cut whose footage is back: where its join was on the video without it, and where the footage starts on the result. */
interface PutBack { join: number; at: number; length: number; madeOn: CutMadeOn }
/** Footage a cut took out, a passage of `original`, and where the two shots either side of it meet on `video`. */
interface OutAt { video: Timeline; join: number; original: Timeline; footage: TimeRange }
/** Some of that footage that a later save took: the version it was made on, `was`, with where it still played there, and the one it made. */
interface TakenLater { gone: TimeRange[]; onto: string; was: Timeline; stretches: ReturnType<typeof playedAtJoin>["stretches"]; other: boolean; made: string }

/**
 * How cuts grew since they were made: by an edge dragged out, or by a second cut their conversation made at the same join,
 * which the list shows as one with the first. What was laid over the video in between, or set on it, and went with that isn't
 * on the version `cutMadeOn` finds.
 */
function cutGrowth(ctx: Ctx, projectId: string, threadId: string, undone: UndoneEdits, cuts: Array<{ length: number; madeOn: CutMadeOn }>, fps: number) {
  const near = 0.5 / fps, { versions, projects } = ctx.repos, { links, history } = undone, saved = sharedVersions(versions, projectId);
  const less = (ranges: TimeRange[], minus: TimeRange[]) => subtractRanges(ranges, minus).filter(r => r.end - r.start > near);
  const both = (ranges: TimeRange[], others: TimeRange[]) => less(ranges, less(ranges, others));
  const startOf = (range: TimeRange, stretches: TakenLater["stretches"]) => {
    const on = stretches.find(s => range.start >= s.start - near && range.end <= s.end + near);
    return on && on.from + range.start - on.start;
  };
  const known = new Map<string, Timeline | undefined>();
  /** The versions an edit undone since is on, where it touched what one of the cuts took out, as they are without it. */
  let standing: Map<string, Timeline> | undefined, touched = false;
  const read = (version: string) => {
    if (!known.has(version)) {
      touched ||= !standing && cuts.some(({ length, madeOn: { timeline, start } }) => undone.touched(history.undone, timeline, { start, end: start + length }));
      standing ??= touched ? undone.without() : new Map();
      known.set(version, standing.get(version) ?? saved(version));
    }
    return known.get(version);
  };
  let saves: Map<string, (typeof links)[number]> | undefined, madeIn: Map<string | null, string> | undefined;
  /** What a version still played of the footage where the cut is. */
  const played = (version: string, { video, join, original, footage }: OutAt) => {
    const was = read(version);
    return { was, ...(was ? playedAtJoin(video, join, was, original, footage, fps) : { stretches: [], other: false }) };
  };
  // The versions the cut's own changes made and were made on, latest first, down to the one the first made. Most play
  // none of it.
  const ownOf = ({ changes, timeline: { version } }: CutMadeOn) => {
    const own = changes.flatMap(c => [c.appliedVersion ?? c.toVersion, c.appliedOnto ?? c.fromVersion]).slice(0, -1);
    return own.includes(version!) ? own.slice(0, own.indexOf(version!)) : own;
  };

  const idsOf = (tl?: Timeline) => new Set(tl?.tracks.flatMap(t => t.clips.map(c => c.id)));
  /**
   * `was`, which the save `made` took some of a cut's footage from, without what has been taken off the video since, such as
   * B-roll that was rejected or that Scarlet took away: that save left some of it, and the video has none. `wanted` names
   * what the video has, and what a later save of the cut took the rest of. What is left of it can have another name, and is
   * at the join: a piece another cut split off it since, or the clip a cut that is back since had split it off.
   */
  const withoutTakenOff = (was: Timeline, made: string, { video, join }: OutAt, wanted: Set<string>): Timeline => {
    const main = mainFootage(was)?.id, left = idsOf(read(made)), meets = (c: Clip) => c.timelineIn <= join + near && clipEnd(c) >= join - near;
    return { ...was, tracks: was.tracks.map(track => {
      if (track.id === main) return track;
      const then = new Map(track.clips.map(c => [c.id, c])), there = video.tracks.find(t => t.id === track.id)?.clips.filter(meets) ?? [];
      const same = (a: Clip, b: Clip) => a.kind === b.kind && (a.kind !== "media" || b.kind !== "media" || (a.mediaId === b.mediaId && a.sourceIn < b.sourceOut && a.sourceOut > b.sourceIn));
      /** Whether a clip that is there now plays some of `c`, and didn't then. */
      const stands = (c: Clip) => there.some(is => { const old = then.get(is.id); return same(c, is) && !(old && same(c, old)); });
      return { ...track, clips: track.clips.filter(c => wanted.has(c.id) || !left.has(c.id) || stands(c)) };
    }) };
  };

  /** What later saves, up to the version `later`, took of the footage, latest first. It answers whether that is all of it. */
  function* takenLater(out: OutAt, later: string, own: string[]): Generator<TakenLater, boolean> {
    const wanted = idsOf(out.video);
    let unknown: TimeRange[] = [out.footage];
    for (const version of own) {
      const still = played(version, out);
      if (still.other) return false;
      let took = both(unknown, still.stretches);
      if (took.length) {
        saves ??= new Map(links.map(link => [link.version, link]));
        madeIn ??= new Map(projects.threads(projectId).flatMap(t => t.changes.map(c => [c.id, t.id] as const)));
      }
      // Back through the saves since, to the last that took it.
      for (let made = later, onto = version; took.length && made !== version; made = onto) {
        const save = saves!.get(made);
        if (!save?.parent) return false;
        onto = save.parent;
        // Another conversation's cut is a row of its own. One of this conversation's can give back as much as it takes, as a
        // cut moved whole does. Of a save nobody's name is on, only one that changed how long the video is took footage out.
        const by = madeIn!.get(save.changeId);
        if (by ? by !== threadId : Math.abs(versions.duration(projectId, onto)! - versions.duration(projectId, made)!) <= near) continue;
        const { was, stretches, other } = played(onto, out), had = both(took, stretches), gone = had.length ? less(had, played(made, out).stretches) : had;
        if (!gone.length) continue;
        const kept = withoutTakenOff(was!, made, out, wanted);
        for (const id of idsOf(kept)) wanted.add(id);
        yield { gone, onto, was: kept, stretches, other, made };
        took = less(took, gone);
        unknown = less(unknown, gone);
      }
      if (took.length) return false;
      later = version;
    }
    return true;
  }

  /**
   * Whether `result` has all that went with the footage of `cuts`: each stretch taken later has to play as it did just
   * before it was. `video` is the one on `head`, without the footage.
   */
  function hasAllTaken(video: Timeline, result: Timeline, back: PutBack[]): boolean {
    return back.every(({ join, at, length, madeOn }) => {
      const { timeline: original, start } = madeOn, own = ownOf(madeOn), out: OutAt = { video, join, original, footage: { start, end: start + length } };
      const later = takenLater(out, undone.head, own);
      let next = later.next();
      for (; !next.done; next = later.next()) {
        const { gone, was, stretches, other } = next.value;
        // An edge dragged in since can have given some of it back, without what had been laid over it.
        const first = played(own.at(-1)!, out);
        if (other || ![...both(gone, first.stretches), ...less(gone, first.stretches)].every(r => {
          const then = startOf(r, stretches), cut = { timeline: first.was ?? original, start: startOf(r, first.stretches) };
          return then !== undefined && playsAsBefore(result, video, { timeline: was, start: then }, cut, at + r.start - start, r.end - r.start, fps, join);
        })) return false;
      }
      return next.value;
    });
  }

  /**
   * What a cut that grew was made on, had it been made in one go: the video just before it last grew, with what was out by
   * then back as it was. The clips either side of that become one again, or stay as they were (`apart`): each of them can
   * have been given a look of its own since. Nothing where it never grew, or where that can't be told.
   */
  function madeInOne(video: Timeline, join: number, length: number, madeOn: CutMadeOn, apart: boolean): Pick<CutMadeOn, "timeline" | "start" | "made"> | undefined {
    type On = Pick<CutMadeOn, "timeline" | "start" | "made">;
    const { timeline: original, start } = madeOn;
    const before = (out: OutAt, later: string, own: string[]): On | undefined => {
      const { value, done } = takenLater(out, later, own).next();
      if (done) return value ? { timeline: original, start: out.footage.start, made: madeOn.made } : undefined;
      const { gone, onto, was, stretches, other, made } = value, from = startOf(gone.reduce((a, b) => b.start < a.start ? b : a), stretches);
      if (other || from === undefined) return;
      // What was out by then, before, after and between what it took, goes back at joins of its own, the last of them first.
      let whole: Timeline | undefined = was;
      for (const footage of less([out.footage], gone).reverse()) {
        const at = gone.reduce((t, r) => r.end <= footage.start + near ? t + r.end - r.start : t, from);
        const on = before({ video: was, join: at, original, footage }, onto, own.slice(own.indexOf(onto) + 1));
        whole = on && whole && putBackCut(whole, at, footage.end - footage.start, fps, on, () => apart);
      }
      return whole && { timeline: whole, start: from, made: read(made) };
    };
    const on = before({ video, join, original, footage: { start, end: start + length } }, undone.head, ownOf(madeOn));
    return on?.timeline === original ? undefined : on;
  }
  /** The other edits of the conversation that took some of a cut's footage since: its row in the list stands for them too. */
  function joinedBy(video: Timeline, { at: join, length, madeOn: { timeline: original, start, changes }, madeOn }: { at: number; length: number; madeOn: CutMadeOn }): EditRef[] {
    const refs: EditRef[] = [], changeOf = (id: string) => ctx.repos.changes.get(id);
    for (const { gone: [first], onto, stretches, made } of takenLater({ video, join, original, footage: { start, end: start + length } }, undone.head, ownOf(madeOn))) {
      const change = changeOf(saves!.get(made)!.changeId ?? ""), from = startOf(first!, stretches);
      if (!change || from === undefined || changes.some(({ id }) => id === change.id)) continue;
      const cut = changeEdits(change, saved, fps, changeOf).find(({ beforeCut }) => {
        const on = beforeCut && saved(beforeCut.version), t = on ? makeTimeMap(read(onto)!, on, fps)(from + (first!.end - first!.start) / 2) : null;
        return t !== null && t > beforeCut!.removed.start && t < beforeCut!.removed.end;
      });
      if (cut) refs.push({ changeId: cut.changeId, spot: cut.spot });
    }
    return refs;
  }
  return { hasAllTaken, madeInOne, joinedBy };
}

/**
 * What the rows of some cuts stand for besides their footage: `joined`, the other edits that took some of it since, and
 * what they had all been before, latest first, each by its cut. `all` is every version of them.
 */
function behindCuts(ctx: Ctx, project: Pick<Project, "id" | "settings">, video: Timeline, undone: UndoneEdits, growth: ReturnType<typeof cutGrowth>, cuts: Array<EditRef & { at: number; length: number; madeOn: CutMadeOn }>) {
  const depth = new Map([...undone.history.lineage].map((version, i) => [version, i])), all: EditVersion[] = [];
  const each = cuts.map(cut => {
    const edits = [cut, ...growth.joinedBy(video, cut)], versions = edits.flatMap(edit => versionsOf(ctx, project, edit));
    all.push(...versions);
    const made = new Map(versions.map(({ changeId, change }) => [changeId, depth.get(change.appliedVersion ?? change.toVersion) ?? 0]));
    return { edits, looks: edits.flatMap(edit => earlierLooks(ctx, project, video, edit)).sort((a, b) => made.get(a.changeId)! - made.get(b.changeId)!) };
  });
  return { each, all };
}

/**
 * Reject applied edits with no model, wherever the engine knows exactly what they changed. A cut's footage goes back at
 * its join, with what else the cut took out there. An edit of a change that only set how clips look or sound goes back to
 * how those clips were. A split edit's sound cuts with its picture again. A to-do's marker comes off. A change whose
 * every edit is rejected comes out whole, as History's Undo takes it out. Every other edit stays as it is.
 *
 * It is refused (`needs_scarlet`) where the engine can't tell what an edit changed, where a later edit changed it
 * since, or where the result doesn't play a cut's footage whole, with all that went with it: the editor's × asks Scarlet
 * then.
 */
export function rejectEdits(ctx: Ctx, user: User, projectId: string, threadId: string, rejected: RejectedEdit[], expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  // An edit two requests list can be named twice. Put back once, there is nothing of it left to put back again.
  rejected = rejected.filter((edit, i) => rejected.findIndex(e => e.changeId === edit.changeId && e.spot === edit.spot) === i);
  return ctx.db.savepoint(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const fps = project.settings.fps, read = sharedVersions(ctx.repos.versions, projectId);
    const unclear = () => conflict("needs_scarlet", "This edit can’t be put back as it was.");
    const expanded = expandDecisions(ctx, project, timeline, rejected);
    const cuts = expanded.filter((e): e is RejectedEdit & { at: number; before: NonNullable<RejectedEdit["before"]> } => e.at !== undefined && !!e.before);
    const others = expanded.filter(e => e.at === undefined || !e.before);
    let result = timeline;
    const byChange = new Map<string, RejectedEdit[]>();
    for (const edit of others) byChange.set(edit.changeId, [...byChange.get(edit.changeId) ?? [], edit]);
    let peers: ReturnType<typeof rejectionPeers> | undefined;
    const found = [...byChange].map(([changeId, edits]) => {
      const change = ctx.repos.changes.get(changeId);
      const version = change?.appliedVersion ?? change?.toVersion;
      if (!change || change.projectId !== projectId || change.state !== "approved" || !version || edits.some(e => e.revised)) throw unclear();
      const named = change.timelineEdits;
      const todos = unlistedTodos(change, read, fps);
      const activeUnlisted = todos.filter(t => timeline.markers.some(m => m.id === t.id && !m.resolved));
      const spots = new Set(edits.map(e => e.spot));
      // The footage a built video left out is the change's too, a cut of its own on each row after the named edits:
      // while those stand, the named edits aren't every edit, and taking the change out would put their footage back.
      // Same for any still-open unlisted to-do markers left by a mixed save: rejecting only the clip edit must not drop them.
      const totalNamed = (named?.length ?? 0) + activeUnlisted.length;
      let everyEdit = !!named?.length && totalNamed === spots.size
        && [...spots].every(spot => spot < named.length || activeUnlisted.some(t => t.spot === spot))
        && !change.leftOut?.joins.length;
      let asOne = false;
      // A whole-video sweep saved before sweeps were saved as one edit stored an edit for each clip, and the list shows
      // it as one row at spot 0 while none of its spots stands apart (`collapsedSweep`): rejecting that row takes the
      // whole sweep out. Once the list shows its spots as rows of their own, spot 0 is only its own clip.
      if (!everyEdit && !activeUnlisted.length && named && named.length >= 3 && spots.size === 1 && spots.has(0)) {
        const before = read(change.appliedOnto ?? change.fromVersion);
        const after = read(version);
        // The edits that replace one of its spots since. `json_each` has a `json` column of its own, so the table's is named.
        const replacing = ctx.repos.changes.select(`project_id = ? AND EXISTS (SELECT 1 FROM json_each(changes.json, '$.timelineEdits') AS e
          WHERE json_extract(e.value, '$.replaces.changeId') = ?)`, [projectId, change.id]);
        if (before && after && collapsedSweep(change, named, { before, after }, replacing)) everyEdit = asOne = true;
      }
      // A placement saved alone can still have supporting edits on the underlying clips.
      // When the same run changed those separately, reversing just the placement is ambiguous.
      if (change.reviewGroup) everyEdit = true;
      if (everyEdit && !change.reviewGroup && !change.framedVisualId && change.taskId && change.ops?.some(op => op.op === "addClip")) {
        peers ??= rejectionPeers(ctx, ctx.repos.projects.withMedia(project), timeline);
        if (peers(change, spots).some(({ edit, saved, sameRun }) =>
          sameRun && !byChange.get(saved.id)?.some(e => e.spot === edit.spot) && saved.ops?.some(op => op.op === "updateClip"))) throw unclear();
      }
      return { change, version, edits, everyEdit, asOne, todos };
    });
    let reverted = false;
    if (!cuts.length && found.length && found.every(f => f.everyEdit)) {
      // Every edit each change made is rejected and nothing else is: the changes come out, with what was made on them
      // kept. A section two requests made comes out whole too.
      try {
        result = withoutSaves(ctx, project, head, [...new Set(found.map(f => f.version))]);
        reverted = true;
      } catch (e) {
        if (!(e instanceof HistoryConflict)) throw e;
        // Several changes that can't come out together still go back edit by edit where the engine can tell how.
        if (found.length === 1 || found.some(f => f.change.reviewGroup)) throw unclear();
      }
    }
    if (!reverted) {
      for (const { change, version, edits, asOne, todos } of found) {
        const { before, after } = sidesOf(ctx, projectId, change, fps);
        if (!before || !after || !change.ops?.length) throw unclear();
        const named = asOne ? [{ range: { start: 0, end: timelineDuration(after) } }] : change.timelineEdits, from = result;
        for (const edit of edits) {
          const range = named?.[edit.spot]?.range ?? (edit.marker ? todos.find(t => t.spot === edit.spot)?.range : undefined);
          const next = range && (edit.marker ? putBackMarkers(result, before, after, range, fps)
            : named ? putBackLooks(result, before, after, change.ops, range, named.map(item => item.range), fps)
              ?? putBackSplit(result, before, after, change.ops, range)
              ?? putBackBundle(result, before, after, change, edit.spot, fps) : undefined);
          if (!next) throw unclear();
          result = next;
        }
        const followed = followLooks(from, result, putBackSince(ctx, projectId, head, version), fps);
        if (!followed) throw unclear();
        result = followed;
      }
    }
    const video = result, undone = undoneEdits(ctx, project, head, fps);
    // Last first, so the joins before each one are still where the editor saw them.
    const placed = cutsMadeOn(ctx, project, undone, [...cuts].sort((a, b) => b.at - a.at), fps).map(({ madeOn, ...cut }) => {
      if (!madeOn) throw unclear();
      return { ...cut, length: cut.before.removed.end - cut.before.removed.start, madeOn };
    });
    const growth = cutGrowth(ctx, projectId, threadId, undone, placed, fps), behind = behindCuts(ctx, project, video, undone, growth, placed);
    const edits: NonNullable<Change["timelineEdits"]> = [];
    const put = ({ label, changeId, spot }: EditRef & { label: string }, range: TimeRange) => ({ label: label.slice(0, 180), range, replaces: { changeId, spot } });
    /** The video with the cuts' footage back, each as it was on what `on` says it was made on. */
    const putBack = (on: Array<Parameters<typeof putBackCut>[4]>) => {
      let next: Timeline | undefined = video;
      for (const [i, cut] of placed.entries()) next &&= putBackCut(next, cut.at, cut.length, fps, on[i]);
      if (!next) return;
      // Each stretch of footage must play again, whole and in one piece, where its cut was.
      const inPlace = (tl: Timeline): { back: PutBack[]; ranges: TimeRange[] } | undefined => {
        const back: PutBack[] = [], ranges: TimeRange[] = [];
        let moved = 0;
        for (const { at, length, madeOn } of [...placed].reverse()) {
          const map = makeTimeMap(madeOn.timeline, tl, fps);
          const start = map(madeOn.start, "right"), end = map(madeOn.start + length, "left");
          if (start === null || end === null || Math.abs(start - (at + moved)) > 1 / fps || Math.abs(end - start - length) > 1 / fps) return;
          ranges.push({ start, end });
          back.push({ join: at, at: start, length, madeOn });
          moved += length;
        }
        return Math.abs(timelineDuration(tl) - timelineDuration(timeline) - moved) <= 1 / fps
          && behind.each.every(({ edits }) => edits.every(edit => hasVersionsBack(ctx, projectId, edit, tl, fps))) ? { back, ranges } : undefined;
      };
      const there = inPlace(next);
      if (!there || !growth.hasAllTaken(video, next, there.back)) return;
      for (const { looks } of behind.each) if (looks.length) next &&= withoutEarlierLooks(next, looks);
      const { ranges } = (next && (behind.each.some(({ looks }) => looks.length) ? inPlace(next) : there)) ?? {};
      if (!next || !ranges) return;
      edits.splice(0, edits.length, ...[...placed].reverse().map((cut, i) => put(cut, ranges[i]!)));
      return next;
    };
    if (placed.length) {
      const looks = behind.each.map(({ looks }) => looks);
      let next = looks.flat().every(({ off }) => off) ? putBack(placed.map(cut => cut.madeOn)) : undefined;
      // What went as a cut grew isn't on the version it was first made on.
      for (const apart of [false, true]) {
        const grown = next ? [] : placed.map(cut => growth.madeInOne(video, cut.at, cut.length, cut.madeOn, apart));
        if (grown.some(Boolean)) next = putBack(placed.map((cut, i) => grown[i] ?? cut.madeOn));
      }
      // The save that cut it can have taken what its edit was before off the rest of it.
      const plain = next ? [] : placed.map(({ madeOn }, i) => withoutEarlierLooks(madeOn.timeline, looks[i]!));
      if (plain.some((tl, i) => tl && tl !== placed[i]!.madeOn.timeline)) next = putBack(placed.map(({ madeOn }, i) => ({ ...madeOn, timeline: plain[i] ?? madeOn.timeline })));
      // Nor does all that an edit had been before a cut come off by itself.
      if (!next && looks.flat().length && !others.length) {
        next = withoutVersions(ctx, project, head, behind.all, undone, placed);
        for (const cut of next ? [...placed].reverse() : []) edits.push(put(cut, playsNow(next!, cut, fps)));
      }
      if (!next) throw unclear();
      result = next;
    }
    // Any other edit is listed where it played, on the video as it runs with the cuts' footage back.
    const toResult = cuts.length ? makeTimeMap(timeline, result, fps) : undefined;
    const end = timelineDuration(result);
    for (const edit of others) {
      const start = toResult ? toResult(edit.range.start, "right") ?? toResult(edit.range.start, "left") : edit.range.start;
      const stop = toResult ? toResult(edit.range.end, "left") ?? toResult(edit.range.end, "right") : edit.range.end;
      const from = Math.min(end, Math.max(0, start ?? edit.range.start));
      edits.push({ label: edit.label.slice(0, 180), range: { start: from, end: Math.min(end, Math.max(from, stop ?? edit.range.end)) },
        replaces: { changeId: edit.changeId, spot: edit.spot } });
    }
    const description = rejected.length > 1 ? `Rejected ${rejected.length} edits` : `Rejected · ${rejected[0]!.label}`;
    const author = actorFor(user);
    const id = newId("chg");
    const saved = storeVersion(ctx, projectId, result, { parent: head, author, description, changeId: id });
    const change: Change = { id, projectId, branch: project.branch, branchId: project.branchId, description, author, decidedBy: author, state: "approved", threadId, rejects: true,
      fromVersion: head, toVersion: saved.version, appliedOnto: head, appliedVersion: saved.version, timelineEdits: edits,
      noteIds: [], renders: [], ranges: diffTimelines(timeline, saved, fps).ranges, createdAt: now(), updatedAt: now() };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, { projectId, actor: author, type: "change.undone",
      summary: description, data: {
        changeId: id, threadId,
        rejected: rejected.map(c => ({ changeId: c.changeId, spot: c.spot, label: c.label, range: c.range })),
        from: head, version: saved.version, branch: project.branch,
        durationBefore: timelineDuration(timeline), durationAfter: timelineDuration(saved),
      } });
    return { project: updated, change, timeline: saved };
  });
}

/** Align only the edge(s) that actually moved so an unmoved non-frame-aligned boundary (e.g. a recording end) never drifts. */
function alignMovedEdges(oldRange: TimeRange, nextRange: TimeRange, fps: number): TimeRange {
  const half = 0.5 / fps;
  if (nextRange.end - nextRange.start <= half) return { start: nextRange.start, end: nextRange.start };
  const startMoved = Math.abs(nextRange.start - oldRange.start) >= half;
  const endMoved = Math.abs(nextRange.end - oldRange.end) >= half;
  const aligned = frameAligned(nextRange, fps);
  const start = startMoved ? aligned.start : oldRange.start;
  const end = endMoved ? aligned.end : oldRange.end;
  return end > start ? { start, end } : { start, end: start };
}

/**
 * Exact video-track join edges near `approx`. When adjacent clips have a sub-millisecond overlap or gap before
 * `adjustCut` snaps them together, probing `min(leftEnd, rightStart)` for `"left"` and `max(leftEnd, rightStart)` for
 * `"right"` guarantees each `makeTimeMap` probe lands on its own side of the join.
 */
function findVideoJoinEdges(tl: Timeline, approx: number, fps: number): { at: number; leftAt: number; rightAt: number } {
  const tol = 1.5 / fps;
  let leftEnd: number | undefined, leftDist = Infinity;
  let rightStart: number | undefined, rightDist = Infinity;
  for (const track of tl.tracks) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      const end = clipEnd(clip);
      const de = Math.abs(end - approx);
      if (de <= tol && de < leftDist) { leftEnd = end; leftDist = de; }
      const ds = Math.abs(clip.timelineIn - approx);
      if (ds <= tol && ds < rightDist) { rightStart = clip.timelineIn; rightDist = ds; }
    }
  }
  const L = leftEnd ?? rightStart ?? approx;
  const R = rightStart ?? leftEnd ?? approx;
  return { at: leftEnd ?? rightStart ?? approx, leftAt: Math.min(L, R), rightAt: Math.max(L, R) };
}

/** An applied cut whose edges the editor dragged directly on the timeline. */
export interface AdjustedCutTarget {
  changeId: string;
  spot: number;
  label: string;
  range: TimeRange;
  at: number;
  before: { version: string; removed: TimeRange };
}

/**
 * Adjust an applied cut's edges directly with no model, moving only the clips meeting at its join and shifting
 * everything after it. If both edges are pulled together to zero, delegates to `rejectEdits` to put the cut back whole.
 * Refuses (`needs_scarlet`) when another edit spans the join or the footage no longer matches cleanly.
 */
export function adjustAppliedCut(ctx: Ctx, user: User, projectId: string, threadId: string, cut: AdjustedCutTarget,
  nextRemoved: TimeRange, expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.savepoint(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const rate = project.settings.fps;
    const unclear = () => conflict("needs_scarlet", "This cut can’t be adjusted directly. Use Revise instead.");
    const before = ctx.repos.versions.get(projectId, cut.before.version)?.timeline;
    if (!before) throw unclear();
    const oldRemoved = cut.before.removed;
    const oldLength = oldRemoved.end - oldRemoved.start;
    if (oldLength <= 0.5 / rate) throw unclear();
    let target = alignMovedEdges(oldRemoved, nextRemoved, rate);
    const pullsToZero = target.end - target.start <= 0.5 / rate;
    let deltaStart = target.start - oldRemoved.start;
    let deltaEnd = target.end - oldRemoved.end;
    if (!pullsToZero && Math.abs(deltaStart) < 0.5 / rate && Math.abs(deltaEnd) < 0.5 / rate) throw conflict("unchanged", "Cut edges did not move.");
    const media = ctx.repos.projects.get(projectId)?.media;
    const dur = timelineDuration(timeline);
    const isOpening = cut.at <= 0.5 / rate;
    // A rearranged interior cut that mapped to 0:00 is not an opening cut: its `before` footage doesn't start at 0:00.
    if (isOpening && oldRemoved.start > 1 / rate) throw unclear();
    const isClosing = !isOpening && dur > 0.5 / rate && !timeline.tracks.some(t => t.clips.some(c => c.timelineIn >= cut.at - 0.5 / rate))
      && Math.abs(oldRemoved.end - timelineDuration(before)) <= 1.5 / rate;
    // Where the join's edges were on `before`'s clock. Footage missing there besides this cut's is another cut's that
    // meets it at this join, before it (`lead`) or after it (`trail`).
    const beforeDur = timelineDuration(before);
    const oldJoin = isOpening ? { at: 0, leftAt: 0, rightAt: 0 } : findVideoJoinEdges(timeline, cut.at, rate);
    const original = { timeline: before, start: oldRemoved.start };
    const plain = cutAdjustBounds(timeline, cut.at, oldLength, rate, media, { original });
    // A staggered screen recording plays straight through the dialogue join. Verify both edges on
    // the aligned recording that identified the cut, regardless of which layer is drawn first.
    const anchors = plain?.anchorTrackIds;
    const aligned = (tl: Timeline) => anchors ? { ...tl, tracks: tl.tracks.filter(t => anchors.includes(t.id)) } : tl;
    const backBefore = makeTimeMap(aligned(timeline), before, rate);
    const oldLeft = !isOpening && oldJoin.leftAt > 0.5 / rate ? backBefore(oldJoin.leftAt, "left") : 0;
    const oldRight = !isClosing && oldJoin.rightAt < dur - 0.5 / rate ? backBefore(oldJoin.rightAt, "right") : beforeDur;
    const beside = (gap: number) => gap > 1.5 / rate ? gap : 0;
    // Only a join that doesn't match this cut alone is taken to hold another's footage too.
    const neighbours: CutNeighbours = plain ? {} : { lead: oldLeft === null ? 0 : beside(oldRemoved.start - oldLeft), trail: oldRight === null ? 0 : beside(oldRight - oldRemoved.end) };
    // An edge dragged where it would leave a sliver of footage before the next cut along meets that cut instead.
    const reach = pullsToZero ? undefined : plain ?? cutAdjustBounds(timeline, cut.at, oldLength, rate, media, { original, ...neighbours });
    const connectsStart = !!reach?.connectStart && deltaStart < reach.connectStart.short - 1e-4 && deltaStart >= reach.connectStart.delta - 0.5 / rate;
    const connectsEnd = !!reach?.connectEnd && deltaEnd > reach.connectEnd.short + 1e-4 && deltaEnd <= reach.connectEnd.delta + 0.5 / rate;
    if (connectsStart) deltaStart = reach!.connectStart!.delta;
    if (connectsEnd) deltaEnd = reach!.connectEnd!.delta;
    if (connectsStart || connectsEnd) target = { start: oldRemoved.start + deltaStart, end: oldRemoved.end + deltaEnd };
    const fullDelta = isOpening
      ? { ds: 0, de: -oldLength }
      : isClosing
        ? { ds: oldLength, de: 0 }
        : { ds: deltaStart, de: deltaEnd };
    const besideNone = !neighbours.lead && !neighbours.trail;
    const undone = undoneEdits(ctx, project, head, rate);
    const madeOn = pullsToZero ? cutsMadeOn(ctx, project, undone, [cut], rate)[0]!.madeOn : undefined;
    if (pullsToZero && !madeOn) throw unclear();
    const pulled = madeOn ? [{ changeId: cut.changeId, spot: cut.spot, at: cut.at, length: oldLength, madeOn }] : [];
    const growth = cutGrowth(ctx, projectId, threadId, undone, pulled, rate), behind = behindCuts(ctx, project, timeline, undone, growth, pulled);
    const { edits: its, looks } = behind.each[0] ?? { edits: [], looks: [] };
    const hasAll = (tl: Timeline) => its.every(edit => hasVersionsBack(ctx, projectId, edit, tl, rate));
    const putBack = (on: Parameters<typeof putBackCut>[4]) => {
      const next = (besideNone ? putBackCut(timeline, cut.at, oldLength, rate, on) : undefined)
        ?? adjustCut(timeline, cut.at, oldLength, fullDelta.ds, fullDelta.de, rate, media, { original: on, ...neighbours });
      if (!next || !growth.hasAllTaken(timeline, next, [{ join: cut.at, at: isOpening ? 0 : cut.at, length: oldLength, madeOn: madeOn! }]) || !hasAll(next)) return;
      const plain = withoutEarlierLooks(next, looks);
      return plain && (!looks.length || (hasAll(plain) && Math.abs(timelineDuration(plain) - timelineDuration(next)) <= 1 / rate)) ? plain : undefined;
    };
    /** As if a cut that grew since had been made in one go. */
    const putBackGrown = (apart: boolean) => {
      const on = growth.madeInOne(timeline, cut.at, oldLength, madeOn!, apart);
      return on && putBack(on);
    };
    /** As if what its edit was before had never been there: the save that cut it can have taken that off the rest of it. */
    const putBackPlain = () => {
      const plain = withoutEarlierLooks(madeOn!.timeline, looks);
      return plain && plain !== madeOn!.timeline ? putBack({ ...madeOn!, timeline: plain }) : undefined;
    };
    /** Every version of its edit taken out, where something of what that was before doesn't come off by itself. */
    const never = () => looks.length ? withoutVersions(ctx, project, head, behind.all, undone, pulled) : undefined;
    let whole: Timeline | undefined;
    const result = madeOn ? (looks.every(({ off }) => off) ? putBack(madeOn) ?? putBackGrown(false) ?? putBackGrown(true) ?? putBackPlain() : undefined) ?? (whole = never())
      : adjustCut(timeline, cut.at, oldLength, deltaStart, deltaEnd, rate, media, { original, ...neighbours });
    if (!result) throw unclear();
    const approxJoin = Math.max(0, cut.at + deltaStart);
    const newJoin = pullsToZero || isOpening ? { at: isOpening ? 0 : approxJoin, leftAt: 0, rightAt: 0 } : findVideoJoinEdges(result, approxJoin, rate);
    const newJoinAt = newJoin.at;
    const newLength = pullsToZero ? 0 : target.end - target.start;
    const expectedDuration = timelineDuration(timeline) + (oldLength - newLength);
    if (!whole && Math.abs(timelineDuration(result) - expectedDuration) > 1 / rate) throw unclear();
    if (!pullsToZero) {
      // Verify the footage still plays cleanly right up to the adjusted join on `before`'s clock. Compare against the
      // pre-adjustment join map when available so a later whole-track picture-sync offset doesn't cause a false mismatch.
      // An edge that met the next cut along plays up to where that cut's join did.
      const back = makeTimeMap(aligned(result), before, rate);
      const leftEdge = !isOpening && newJoin.leftAt > 0.5 / rate ? back(newJoin.leftAt, "left") : 0;
      const rightEdge = !isClosing && newJoin.rightAt < timelineDuration(result) - 0.5 / rate ? back(newJoin.rightAt, "right") : beforeDur;
      const metLeft = connectsStart ? backBefore(findVideoJoinEdges(timeline, cut.at + deltaStart, rate).leftAt, "left") : undefined;
      const metRight = connectsEnd ? backBefore(findVideoJoinEdges(timeline, cut.at + deltaEnd, rate).rightAt, "right") : undefined;
      const expectedLeft = metLeft ?? (oldLeft !== null ? oldLeft + deltaStart : target.start);
      const expectedRight = metRight ?? (oldRight !== null ? oldRight + deltaEnd : target.end);
      if (leftEdge === null || rightEdge === null || Math.abs(leftEdge - expectedLeft) > 1.5 / rate || Math.abs(rightEdge - expectedRight) > 1.5 / rate) {
        throw unclear();
      }
    }
    const prior = ctx.repos.changes.get(cut.changeId);
    const priorNamed = prior?.timelineEdits?.[cut.spot];
    const author = actorFor(user);
    const id = newId("chg");
    const description = pullsToZero ? `Rejected · ${cut.label}` : `Adjusted · ${cut.label}`;
    const saved = storeVersion(ctx, projectId, result, { parent: head, author, description, changeId: id });
    const change: Change = {
      id,
      projectId,
      branch: project.branch,
      branchId: project.branchId,
      description,
      author,
      decidedBy: author,
      state: "approved",
      threadId,
      ...adjustmentReview(prior),
      ...(pullsToZero && { rejects: true as const }),
      fromVersion: head,
      toVersion: saved.version,
      appliedOnto: head,
      appliedVersion: saved.version,
      timelineEdits: [{
        label: cut.label.slice(0, 180),
        range: whole ? playsNow(whole, pulled[0]!, rate) : pullsToZero ? { start: cut.at, end: cut.at + oldLength } : { start: newJoinAt, end: newJoinAt },
        ...(priorNamed?.reason && { reason: priorNamed.reason }),
        ...(priorNamed?.summary && { summary: priorNamed.summary }),
        ...(priorNamed?.check && { check: priorNamed.check }),
        replaces: { changeId: cut.changeId, spot: cut.spot },
      }],
      ...(!pullsToZero && { leftOut: { version: cut.before.version, joins: [{ at: newJoinAt, removed: { start: target.start, end: target.end } }] } }),
      noteIds: [],
      renders: [],
      ranges: diffTimelines(timeline, saved, rate).ranges,
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, {
      projectId,
      actor: author,
      type: pullsToZero ? "change.undone" : "change.adjusted",
      summary: description,
      data: {
        changeId: id,
        threadId,
        replaces: { changeId: cut.changeId, spot: cut.spot },
        from: head,
        version: saved.version,
        branch: project.branch,
        removedBefore: oldRemoved,
        removedAfter: target,
        durationBefore: timelineDuration(timeline),
        durationAfter: timelineDuration(saved),
      },
    });
    return { project: updated, change };
  });
}

/** A non-cut applied edit whose start/end edges the editor dragged directly on the timeline. */
export interface AdjustedEditTarget {
  changeId: string;
  spot: number;
  label: string;
  range: TimeRange;
  kind?: string;
}

/**
 * Adjust any non-cut applied edit's start/end edges directly with no model: captions, B-roll, graphics, overlays,
 * added audio clips, split-clip zooms/reframes/voice edits, music dips, and J/L split edits.
 * Refuses (`needs_scarlet`) where the edit cannot be adjusted cleanly without Scarlet.
 */
export function adjustAppliedEdit(ctx: Ctx, user: User, projectId: string, threadId: string, edit: AdjustedEditTarget,
  nextRange: TimeRange, expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.savepoint(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const rate = project.settings.fps;
    const unclear = () => conflict("needs_scarlet", "This edit can’t be adjusted directly. Use Revise instead.");
    const target = alignMovedEdges(edit.range, nextRange, rate);
    const media = ctx.repos.projects.get(projectId)?.media;
    const prior = ctx.repos.changes.get(edit.changeId);
    const priorNamed = prior?.timelineEdits?.[edit.spot];
    const savedAs = (id: string) => {
      const change = id === edit.changeId ? prior : ctx.repos.changes.get(id);
      return change?.projectId === projectId ? change : undefined;
    };
    const result = adjustEdit(timeline, edit.range, target, rate, media, editAdjustmentOptions(edit, savedAs, sharedVersions(ctx.repos.versions, projectId)));
    if (!result) throw unclear();

    const author = actorFor(user);
    const id = newId("chg");
    const rejected = !!result.removed;
    const description = rejected ? `Rejected · ${edit.label}` : `Adjusted · ${edit.label}`;
    const saved = storeVersion(ctx, projectId, result.timeline, { parent: head, author, description, changeId: id });
    const change: Change = {
      id,
      projectId,
      branch: project.branch,
      branchId: project.branchId,
      description,
      author,
      decidedBy: author,
      state: "approved",
      threadId,
      ...adjustmentReview(prior),
      ...(rejected && { rejects: true as const }),
      fromVersion: head,
      toVersion: saved.version,
      appliedOnto: head,
      appliedVersion: saved.version,
      ops: result.ops as unknown as Array<Record<string, unknown>>,
      timelineEdits: [{
        label: edit.label.slice(0, 180),
        range: rejected ? edit.range : result.range,
        ...(priorNamed?.reason && { reason: priorNamed.reason }),
        ...(priorNamed?.summary && { summary: priorNamed.summary }),
        ...(priorNamed?.check && { check: priorNamed.check }),
        replaces: { changeId: edit.changeId, spot: edit.spot },
      }],
      noteIds: [],
      renders: [],
      ranges: diffTimelines(timeline, saved, rate).ranges,
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, {
      projectId,
      actor: author,
      type: rejected ? "change.undone" : "change.adjusted",
      summary: description,
      data: {
        changeId: id,
        threadId,
        replaces: { changeId: edit.changeId, spot: edit.spot },
        from: head,
        version: saved.version,
        branch: project.branch,
        rangeBefore: edit.range,
        rangeAfter: result.range,
        durationBefore: timelineDuration(timeline),
        durationAfter: timelineDuration(saved),
      },
    });
    return { project: updated, change };
  });
}
