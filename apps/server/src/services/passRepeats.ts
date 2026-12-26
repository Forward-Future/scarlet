import { CLOSING_LEFTOVERS_MOST, REPEAT_AUDIT_LISTS, isHandOff, taskDialogueOperation, RepeatAuditRequest, type ClosingLeftover, type JoinFragment, type JoinHearing, type PictureCheckFinding,
  type HeardSlip, type QuietDialogue, type ReadBackJoin, type RepeatAuditList, type RepeatEvidence, type ShortPiece, type SilenceLeft, type Task, type WsEvent } from "@scarlet/shared";
import { makeTimeMap, mergeRanges, timelineDuration, TimeRange, type Change, type Timeline, type TimeMap } from "@scarlet/timeline";
import type { z } from "zod/v3";
import { now } from "../db.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict } from "../errors.js";
import { sharedVersions } from "../repo/versions.js";
import { unreadPlaybackReason } from "./editReadBack.js";
import { auditDialogueAudio } from "./dialogueRepeatAudit.js";
import { heardSlips, slipHeard } from "./heardSlips.js";
import { openFlagsOf, prepareCutReview } from "./changes.js";
import { appendTaskEvent, editsDialogue, saveTask } from "./tasks.js";
import { resolveBranchHeader, resolveBranchProject } from "./branches.js";
import { resolveTimeline } from "./timeline.js";
import { runAttempts, runRoot } from "./runAttempts.js";
import { runTaskIds } from "./watchReviewCheck.js";
import { heardJoins, listenWindows, type HeardStretch } from "./joinsHeard.js";

/**
 * The staged cuts of a pass that leave their footage in as things stand, on its proposal's timeline: the editor's call
 * where they made one, else the pass's own verdict. A cut asked about or not yet checked still waits on a decision.
 */
function staysIn(change: Change): TimeRange[] {
  const chosen = new Map(change.cutChoices?.map(c => [c.index, c]));
  const verdicts = (change.cutAssessments ?? []).filter(a => !a.provisional && a.verdict === "keep" && !chosen.has(a.index));
  return [...[...chosen.values()].filter(c => c.choice === "keep"), ...verdicts].map(({ start, end }) => ({ start, end }));
}

/** A picture finding in the editor's words. */
const PICTURE_SAID: Record<PictureCheckFinding["kind"], string> = {
  brief: "A picture shows for only a moment",
  returnFraming: "The framing changes right as the video opens or after an overlay ends",
  cameraMotion: "The camera snaps or reverses a zoom right away",
  graphicEndBeforeCut: "A graphic goes just before a cut instead of at it",
  graphicHoldsDuringReturn: "An overlay stays up while the camera returns to full screen",
  offPicture: "A recording leaves the picture while it still shows what it showed",
  moveAcrossCut: "A zoom glides across a change of screen",
  clippedText: "Text is cut off by the edge of the frame",
  underCover: "Text is hidden under an inset",
  smallText: "Text is too small to read",
  blankScreen: "A blank or loading screen shows",
  playerControls: "A video player's controls show",
  graphicProblems: "A graphic may be hard to read",
};

/**
 * What an inset hides, as a finding says it: words read aloud, then lines of text, then anything else in the picture.
 * “Text is hidden” was said of a bookshelf, and a review moved a page's layout around to clear it (2026-12-15).
 */
function hiddenSaid(finding: PictureCheckFinding): string {
  const reads = (finding.reads as Array<{ said?: string }> | undefined)?.map(r => r.said).find(Boolean);
  if (reads) return `Words read aloud are hidden under an inset: ${quoted(reads)}`;
  const line = (finding.lines as string[] | undefined)?.[0];
  return line ? `${PICTURE_SAID.underCover}: ${quoted(line)}` : "Part of the picture is hidden under an inset";
}

/** The longest quote of what plays that a leftover's note carries. */
const QUOTE = 90;
const quoted = (text: string) => `“${text.length > QUOTE ? `${text.slice(0, QUOTE - 1).trimEnd()}…` : text}”`;
const at3 = (n: number) => +Math.max(0, n).toFixed(3);

/** Measurements left on the request as evidence for the editing model and any reviewer it asks. */
export function leftovers(found: {
  repeats: Array<Pick<RepeatEvidence, "id" | "phrase" | "first" | "second">>;
  silences: Array<Pick<SilenceLeft, "id" | "start" | "end" | "seconds">>;
  shortPieces: Array<Pick<ShortPiece, "id" | "from" | "to" | "seconds" | "plays">>;
  quietPhrases: Array<Pick<QuietDialogue, "id" | "start" | "end" | "text">>;
  fragments: Array<Pick<JoinFragment, "id" | "at" | "before" | "after">>;
  readBack: Array<Pick<ReadBackJoin, "id" | "at" | "heard" | "expected">>;
  slips: Array<Pick<HeardSlip, "id" | "at" | "heard" | "source"> & { kept?: true }>;
  pictures: PictureCheckFinding[];
  joins: Array<Pick<JoinHearing, "at" | "side" | "issue" | "heard" | "expected" | "keptWord">>;
}): ClosingLeftover[] {
  const out: ClosingLeftover[] = [
    ...found.repeats.map(r => ({ id: r.id, kind: "repeat" as const, start: at3(r.first.start), end: at3(r.second.end), what: `Plays twice: ${quoted(r.phrase)}` })),
    ...found.joins.map(j => ({ id: `join-${at3(j.at)}-${j.side}`, kind: "join" as const, start: at3(j.at - 0.5), end: at3(j.at + 0.5),
      what: j.issue === "clipped" ? `A word sounds cut off at the cut: ${quoted(j.heard)}${j.expected ? ` where ${quoted(j.expected)} is said` : ""}`
        : `A leftover sound plays at the cut: ${quoted(j.heard)}${j.keptWord ? ` beside ${quoted(j.keptWord)}` : ""}` })),
    ...found.readBack.map(r => ({ id: r.id, kind: "readBack" as const, start: at3(r.at - 1), end: at3(r.at + 1), what: `Heard ${quoted(r.heard)} at the cut, where ${quoted(r.expected)} was meant to play` })),
    ...found.slips.map(s => ({ id: s.id, kind: "slip" as const, start: at3(s.at), end: at3(s.at + Math.max(0.3, s.source.end - s.source.start)), what: `A word breaks off${s.kept ? ", kept without hearing it" : ""}: ${quoted(s.heard)}`, ...(s.kept && { kept: true as const }) })),
    ...found.fragments.map(f => ({ id: f.id, kind: "fragment" as const, start: at3(f.at - 1), end: at3(f.at + 1), what: `A sentence is divided at the cut: ${quoted(`${f.before} ‖ ${f.after}`)}` })),
    ...found.shortPieces.map(p => ({ id: p.id, kind: "shortPiece" as const, start: at3(p.from), end: at3(p.to), what: `A ${p.seconds.toFixed(1)} s piece between two cuts: ${quoted(p.plays)}` })),
    ...found.quietPhrases.map(q => ({ id: q.id, kind: "quietPhrase" as const, start: at3(q.start), end: at3(q.end), what: `Said much quieter than the rest: ${quoted(q.text)}` })),
    ...found.silences.map(s => ({ id: s.id, kind: "silence" as const, start: at3(s.start), end: at3(s.end), what: `${s.seconds.toFixed(1)} s with no words` })),
    ...found.pictures.map(p => ({ id: p.id, kind: "picture" as const, start: at3(p.from), end: at3(p.to), what: p.kind === "underCover" ? hiddenSaid(p) : p.issue === "shortHold" ? "The camera moves again after holding only a moment" : PICTURE_SAID[p.kind] })),
  ];
  return out.sort((a, b) => a.start - b.start).slice(0, CLOSING_LEFTOVERS_MOST);
}

export async function readPassRepeats(ctx: Ctx, task: Task, request: z.output<typeof RepeatAuditRequest>, signal: AbortSignal) {
  if (taskDialogueOperation(task) === "local-pauses") throw badRequest("local_pauses", "This request only tightens local pauses.");
  const { projectId } = task;
  // A check that keeps nothing reads the edit as it is now. A pass named a version a save or a review had moved on from
  // 27 times in eight runs, and each refusal cost a round trip to learn the version (2026-11-15). Kept repeats are
  // decisions about what the pass heard on the version it names, so they still need that version.
  const head = resolveBranchHeader(ctx, projectId, task.context.branch).head;
  const named = request.version;
  if (!request.keep.length && head && head !== named) request = { ...request, version: head };
  function current() {
    const owner = ctx.repos.tasks.get(task.id);
    if (!owner || owner.startedAt !== task.startedAt || (request.startedAt && owner.startedAt !== request.startedAt) ||
        !(editsDialogue(owner.kind) || isHandOff(owner)) || !["claimed", "running"].includes(owner.state))
      throw conflict("edit_inactive", "This edit is no longer running.");
    // The mix the request edits, whichever one the editor has open.
    if (resolveBranchHeader(ctx, projectId, owner.context.branch).head !== request.version)
      throw conflict("cut_changed", "Read the current edit and check its audio again.");
    return owner;
  }
  current();
  const project = resolveBranchProject(ctx, projectId, task.context.branch);
  const tl = resolveTimeline(ctx, project, request.version);
  // What the picture does is read by Scarlet's MCP server on the version it names. Read on another, it would count
  // findings this playback doesn't have.
  if (request.pictures && request.pictures.version !== tl.version) throw conflict("cut_changed", "Read the current edit and check its audio again.");
  const pictureFindings = request.pictures?.findings ?? [];
  const moved = new AbortController();
  const branch = task.context.branch;
  const changed = (event: WsEvent) => {
    if (event.type !== "project.updated" && event.type !== "branches.updated") return;
    if (event.projectId !== projectId) return;
    try {
      if (resolveBranchHeader(ctx, projectId, branch).head !== request.version) moved.abort();
    } catch {
      moved.abort();
    }
  };
  ctx.bus.on("ws", changed);
  let check: Awaited<ReturnType<typeof auditDialogueAudio>>;
  let written: Awaited<ReturnType<typeof heardSlips>>;
  try {
    current();
    const stopped = AbortSignal.any([signal, ctx.projectSignal(projectId), moved.signal]);
    // The listening goes on beside the check's own readings: together they take as long as the slower.
    [check, written] = await ctx.track(Promise.all([
      auditDialogueAudio(ctx, project, tl, task, stopped, request.silencesFrom, request.piecesUnder),
      heardSlips(ctx, task, project, tl, request.includeListening && !request.offset ? request.hearSeconds ?? 0 : undefined, stopped),
    ]), projectId);
  } catch (err) {
    if (moved.signal.aborted) current();
    throw err;
  } finally {
    ctx.bus.off("ws", changed);
  }
  return ctx.db.transaction(() => {
    const owner = current();
    const root = runRoot(owner);
    const run = runAttempts(projectId, root);
    const attempts = ctx.repos.tasks.select(run.where, run.params);
    const ids = JSON.stringify(attempts.map(t => t.id));
    // What one run of the request decided to keep, a hand-off or the pass it works for, the next isn't asked again.
    const own = new Set(attempts.map(t => t.id));
    const together = JSON.stringify([...new Set([...own, ...runTaskIds(ctx, isHandOff(owner) ? ctx.repos.tasks.get(owner.context.checksTaskId ?? "") ?? owner : owner)])]);
    const rows = ctx.db.prepare(`SELECT task_id, json_extract(json,'$.data') AS data FROM task_events
      WHERE task_id IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.data.kind') IN ('dialogue_preserved','repeat_kept','edit_heard')`).all(together) as { task_id: string; data: string }[];
    const kept = new Set<string>();
    const keptSlips: Array<Pick<HeardSlip, "id" | "mediaId" | "source"> & { token: string }> = [];
    /** What this run heard the edit play, and what any run of the request did. */
    const heardStretches: HeardStretch[] = [], heardByAny: HeardStretch[] = [];
    const protectedRanges: TimeRange[] = [];
    const stagedRanges: TimeRange[] = [];
    /**
     * Staged cuts the pass hasn't saved a recommendation for. Once the run ends each is the editor's call: a pass sent
     * three retakes as cuts, Scarlet held their joins for a closer look, and the pass finished without saying cut, keep
     * or ask for any of them, so all three went to the editor, though each played clean by ear (2026-11-28).
     */
    const unrecommended: { changeId: string; index: number; summary?: string; held?: true; start?: number; end?: number }[] = [];
    const readShared = sharedVersions(ctx.repos.versions, projectId);
    const versions = new Map<string, Timeline>([[tl.version, tl]]);
    let sharedHead: Timeline | undefined;
    const versionOf = (version: string): Timeline | undefined => {
      const cached = versions.get(version);
      if (cached) return cached;
      const found = readShared(version);
      // Skip caching misses so a first-cut original stored by prepareCutReview mid-call stays visible.
      if (found) versions.set(version, found);
      return found;
    };
    const timeMaps = new Map<string, TimeMap>();
    const timeMapOf = (version: string): TimeMap | undefined => {
      const cached = timeMaps.get(version);
      if (cached) return cached;
      const earlier = versionOf(version);
      if (!earlier) return undefined;
      // Share the head timeline once so sourceTimeMap reuses its cached footage index across earlier versions.
      sharedHead ??= readShared(tl.version) ?? tl;
      const map = makeTimeMap(earlier, sharedHead, project.settings.fps);
      timeMaps.set(version, map);
      return map;
    };
    const mapRanges = (version: string, ranges: TimeRange[], into: TimeRange[]) => {
      if (version === tl.version) { into.push(...ranges); return; }
      if (!ranges.length) return;
      const map = timeMapOf(version);
      if (!map) return;
      for (const r of ranges) {
        const start = map(r.start, "right"), end = map(r.end, "left");
        if (start !== null && end !== null && end > start) into.push({ start, end });
      }
    };
    for (const row of rows) {
      const data = JSON.parse(row.data);
      if (data.kind === "repeat_kept" && Array.isArray(data.ids)) {
        for (const id of data.ids) kept.add(id);
        if (Array.isArray(data.slips)) keptSlips.push(...data.slips);
      }
      if (data.kind === "edit_heard" && data.confirmed === true && typeof data.version === "string" && Number.isFinite(data.from) && Number.isFinite(data.to)) {
        const stretch = { version: data.version, from: data.from, to: data.to };
        heardByAny.push(stretch);
        if (own.has(row.task_id)) heardStretches.push(stretch);
      }
      if (data.kind === "dialogue_preserved" && typeof data.version === "string") {
        const ranges = TimeRange.array().safeParse(data.ranges);
        if (ranges.success) mapRanges(data.version, ranges.data, protectedRanges);
      }
    }
    // The proposal lives on the picture frame grid. Its first or last speech frame can straddle that grid.
    const frame = 1 / project.settings.fps;
    // A pending ripple already covers this hearing. It belongs to the pass's review.
    const changes = ctx.repos.changes.shared(`project_id = ? AND (json_extract(json,'$.taskId') IN (SELECT value FROM json_each(?)) OR json_extract(json,'$.threadId') = ?)
      AND (state = 'ready' OR json_array_length(json_extract(json,'$.restoredCuts')) > 0)`, [projectId, ids, owner.context.threadId ?? root]);
    for (const change of changes) {
      if (change.state === "ready") {
        // Only while it would still take its footage out. A staged cut the editor or the pass has decided to keep plays
        // on, and so does what it holds: a pass kept its held cut of a retake "to remove it in the repeat check", this
        // check counted the retake as staged, and it played on in the finished edit (2026-12-01).
        const keeps = staysIn(change);
        const ranges = (change.ops ?? []).flatMap(op => {
          const parsed = op.op === "rippleDelete" && TimeRange.safeParse(op);
          return parsed && parsed.success && !keeps.some(k => k.start <= parsed.data.start + frame && k.end >= parsed.data.end - frame) ? [parsed.data] : [];
        });
        mapRanges(change.fromVersion, ranges, stagedRanges);
        if (change.cutReasons?.length) {
          const checked = new Set(change.cutAssessments?.filter(a => !a.provisional).map(a => a.index));
          const decided = new Set(change.cutChoices?.map(c => c.index));
          mergeRanges(change.cutReasons.map(({ start, end }) => ({ start, end }))).forEach((range, index) => {
            if (checked.has(index) || decided.has(index)) return;
            const reason = change.cutReasons!.find(r => r.start < range.end && r.end > range.start);
            const at: TimeRange[] = [];
            mapRanges(change.fromVersion, [range], at);
            unrecommended.push({ changeId: change.id, index, ...(reason?.summary && { summary: reason.summary }),
              ...(reason?.held && { held: true as const }), ...(at[0] && { start: at[0].start, end: at[0].end }) });
          });
        }
      } else if (change.restoredCuts?.length) {
        const { review } = prepareCutReview(ctx, change);
        if (review) {
          // A first-cut original stored inside this transaction (or any version outside the validated cache) isn't in sharedVersions yet.
          if (!versions.has(review.original.version) && !ctx.repos.versions.cachedSize(projectId, review.original.version)) {
            versions.set(review.original.version, review.original);
          }
          mapRanges(review.original.version, change.restoredCuts.flatMap(i => review.cuts[i]?.removed ?? []), protectedRanges);
        }
      }
    }
    // A slip goes by where its word is. Written into the transcript since, the word is a little off where it was heard to
    // break, and the slip the pass had kept with its reason was asked about again.
    for (const was of keptSlips) {
      if (written.slips.some(s => s.id === was.id)) continue;
      const now = written.slips.find(s => !kept.has(s.id) && s.mediaId === was.mediaId && s.token === was.token &&
        s.source.start < was.source.end + 0.05 && s.source.end > was.source.start - 0.05);
      if (now) kept.add(now.id);
    }
    // A check that didn't ask for the pictures says nothing of the ones an earlier check left open on this version: they
    // stay on the receipt, the one a final review reads, and can still be kept (2026-12-25).
    const last = owner.repeatAudit;
    const picturesOpen = !request.pictures && last?.version === tl.version ? (last.left ?? []).filter(l => l.kind === "picture") : [];
    // One kept on an earlier version of this pass stays kept. A run that sent all its reasons again after a save was
    // refused over one the save had settled, and not told which (2026-12-16).
    const found = new Set([check.repeats, check.silences, check.fragments, check.shortPieces, check.quietPhrases, check.readBack, written.slips, pictureFindings, picturesOpen].flatMap(list => list.map(f => f.id)));
    const unknown = request.keep.filter(k => !found.has(k.id) && !kept.has(k.id));
    if (unknown.length)
      throw badRequest("unknown_repeat", `A kept id must match a repeat, a silence, a short piece, a quiet phrase, a divided sentence, a join read back, a slip or a picture found on this version. Leave out ${unknown.map(k => k.id).join(", ")}.`);
    if (request.keep.length) {
      const fresh = request.keep.filter(k => !kept.has(k.id));
      const slips = written.slips.filter(s => fresh.some(k => k.id === s.id)).map(({ id, mediaId, source, token }) => ({ id, mediaId, source, token }));
      if (fresh.length) appendTaskEvent(ctx, owner, { type: "log", text: "", data: { kind: "repeat_kept", version: tl.version,
        ids: fresh.map(k => k.id), decisions: fresh, ...(slips.length && { slips }) } });
      for (const k of fresh) kept.add(k.id);
    }
    const overlaps = (word: TimeRange, ranges: TimeRange[]) => ranges.some(p => p.start < word.end && p.end > word.start);
    const staged = check.repeats.filter(r => [r.first, r.second].some(w => stagedRanges.some(p =>
      p.start < w.end && p.end > w.start && p.start <= w.start + frame && p.end >= w.end - frame)));
    const pending = new Set(staged.map(r => r.id));
    const repeats = check.repeats.flatMap(r => {
      if (kept.has(r.id) || pending.has(r.id)) return [];
      const first = overlaps(r.first, protectedRanges), second = overlaps(r.second, protectedRanges);
      if (first && second) return [];
      return [{ ...r, occurrences: { first: first ? undefined : r.occurrences.first, second: second ? undefined : r.occurrences.second },
        ...(first || second ? { protected: first ? "first" : "second" } : {}) }];
    });
    // A wordless stretch the pass kept on purpose, or one a cut staged for review takes out, is settled.
    const within = (s: TimeRange, ranges: TimeRange[]) => ranges.some(p => p.start <= s.start + frame && p.end >= s.end - frame);
    const silences = check.silences.filter(s => !kept.has(s.id) && !within(s, protectedRanges) &&
      !stagedRanges.some(p => p.start < s.end - frame && p.end > s.start + frame));
    // A piece between two cuts the pass kept on purpose, or one a cut staged for review takes out, is settled.
    const shortPieces = check.shortPieces.filter(p => !kept.has(p.id) && !within({ start: p.from, end: p.to }, protectedRanges) &&
      !stagedRanges.some(r => r.start < p.to - frame && r.end > p.from + frame));
    // A quiet phrase the pass kept on purpose, or one a cut staged for review takes out, is settled.
    const quietPhrases = check.quietPhrases.filter(q => !kept.has(q.id) && !within(q, protectedRanges) &&
      !stagedRanges.some(r => r.start < q.end - frame && r.end > q.start + frame));
    // A count and a range per recording, however long the pass: timeline_join_audit reads the range a page at a time.
    // One inside a range staged for review isn't played yet, as below.
    const unheardJoins = check.unheardJoins.flatMap(({ at, ...u }) => {
      const times = [...at].filter(t => !stagedRanges.some(r => r.start - frame <= t && t <= r.end + frame));
      return times.length ? [{ ...u, joins: times.length, from: Math.min(...times), to: Math.max(...times) }] : [];
    });
    // A join that divides a sentence is settled once the pass has read it and kept it with its reason. One a cut
    // staged for review makes isn't played yet.
    const fragments = check.fragments.filter(f => !kept.has(f.id) && !stagedRanges.some(r => r.start - frame <= f.at && f.at <= r.end + frame));
    // A join read back from the finished edit is settled the same way: kept with its reason, or changed.
    const plays = (at: number) => !stagedRanges.some(s => s.start - frame <= at && at <= s.end + frame);
    const readBack = check.readBack.filter(r => !kept.has(r.id) && plays(r.at));
    // A word heard breaking off is settled once the pass cuts it, keeps it with its reason, or stages a cut that takes
    // most of it: one that stops beside it leaves it playing.
    const slips = written.slips.filter(s => !kept.has(s.id) && !within({ start: s.at, end: s.end }, protectedRanges) &&
      !stagedRanges.some(r => Math.min(r.end, s.end) - Math.max(r.start, s.at) >= (s.end - s.at) / 2));
    // One the pass kept by reading: the transcript joins a false start to the line said after it, so its words can't
    // show the break. “All— the major AI labs” was kept as “natural delivery of ‘All the major AI labs’” that way, the
    // one of six slips nobody had listened to (2026-12-15). It stays kept. The pass is told, and the final review is shown it.
    const keptUnheard = request.listenSeconds ? written.slips.filter(s => kept.has(s.id) && !slipHeard(project, s, heardByAny, versionOf)) : [];
    const keptUnheardNow = keptUnheard.filter(s => request.keep.some(k => k.id === s.id));
    const readBackUnread = unreadPlaybackReason(check.unreadPlayback.filter(join => plays(join.at)));
    const unavailable = check.unavailable.map(u => `Couldn’t check ${u.mediaId}: ${u.reason}`);
    if (readBackUnread) unavailable.push(`Scarlet couldn’t check playback at every join. ${readBackUnread}`);
    const openFlags = openFlagsOf(ctx, projectId, owner);
    // A picture finding is settled once the pass keeps it with its reason, or changes the picture there.
    const pictures = pictureFindings.filter(p => !kept.has(p.id));
    const remaining = repeats.length + silences.length + shortPieces.length + quietPhrases.length + fragments.length + readBack.length + slips.length + pictures.length;
    // A join inside a range staged for review isn't played yet; the review reads it.
    const joins = check.joins.filter(j => !stagedRanges.some(r => r.start - frame <= j.at && j.at <= r.end + frame));
    // Every join this pass plays that the run hasn't heard the edit play: a transcript misses what an ear hears at a
    // join (a word cut off, a restart's first try left in), and a pass that never listened left 17 of them in a
    // 12-minute edit (2026-12-05). Only for a run that can hear, itself or through a model that listens for it.
    const wasHeard = request.listenSeconds ? heardJoins(heardStretches, versionOf) : undefined;
    const notHeardAt = wasHeard ? check.played.filter(j => plays(j.at) && !wasHeard(j.join)).map(j => j.at) : [];
    const notHeard = wasHeard && notHeardAt.length
      ? { joins: notHeardAt.length, heard: check.played.length - notHeardAt.length, listen: listenWindows(notHeardAt, request.listenSeconds!, timelineDuration(tl)).slice(0, 12) }
      : undefined;
    const stillOpen = picturesOpen.filter(p => !kept.has(p.id));
    const read = leftovers({ repeats, silences, shortPieces, quietPhrases, fragments, readBack, slips: [...slips, ...keptUnheard.map(s => ({ ...s, kept: true as const }))], pictures, joins });
    const left = stillOpen.length ? [...read, ...stillOpen].sort((a, b) => a.start - b.start).slice(0, CLOSING_LEFTOVERS_MOST) : read;
    const noFindings = !check.repeats.length && !check.silences.length && !check.shortPieces.length && !check.quietPhrases.length && !check.fragments.length && !check.readBack.length && !written.slips.length && !joins.length && !unheardJoins.length && !unavailable.length &&
      !pictureFindings.length && !picturesOpen.length;
    // The receipt: what this reading left on the version it read, recorded with the request for the editor's window and
    // the evals. It holds nothing open: a pass that says it is done is done (2026-11-21). What an earlier engine noted of
    // sending the pass back for a closing check goes on as it was; the window names such a check while it runs.
    saveTask(ctx, { ...owner, state: "running", repeatAudit: { version: tl.version, checkedAt: now(), remaining: remaining + stillOpen.length, unavailable, noFindings, returns: last?.returns ?? 0,
      ...(left.length && { left }), ...(wasHeard && { notHeard: notHeardAt.length }),
      ...(last?.totalReturns !== undefined && { totalReturns: last.totalReturns }), ...(last?.queuedAt && { queuedAt: last.queuedAt }) } });
    const lengths: Record<RepeatAuditList, number> = {
      shortPieces: shortPieces.length, repeats: repeats.length, silences: silences.length, quietPhrases: quietPhrases.length,
      fragments: fragments.length, readBack: readBack.length, slips: slips.length, pictures: pictures.length,
      joins: joins.length, unrecommended: unrecommended.length, openFlags: openFlags.length,
    };
    const nonEmpty = REPEAT_AUDIT_LISTS.flatMap(name => lengths[name] ? [[name, lengths[name]] as const] : []);
    const counts = nonEmpty.length ? Object.fromEntries(nonEmpty) as Partial<Record<RepeatAuditList, number>> : undefined;
    const only = request.only;
    const start = request.offset, end = start + 25;
    const page = <T>(name: RepeatAuditList, list: T[]) => (!only || only === name) && start < list.length ? list.slice(start, end) : undefined;
    const more = (only ? [only] : REPEAT_AUDIT_LISTS).some(name => lengths[name] > end);
    const overview = !start && !only;
    return { version: tl.version, ...(named !== tl.version && { readInsteadOf: named }), heard: check.repeats.length, staged: staged.length, remaining,
      ...(counts && { counts }), ...(more && { nextOffset: end }), shortPieces: page("shortPieces", shortPieces), repeats: page("repeats", repeats) ?? [], silences: page("silences", silences),
      quietPhrases: page("quietPhrases", quietPhrases), fragments: page("fragments", fragments), readBack: page("readBack", readBack), pictures: page("pictures", pictures),
      slips: page("slips", slips)?.map(({ end: _, token: _token, ...slip }) => slip), ...(written.unheard && { slipsUnheard: written.unheard }),
      ...(keptUnheardNow.length && { keptUnheard: keptUnheardNow.map(({ id, at, heard }) => ({ id, at, heard })) }),
      joins: page("joins", joins), unrecommended: page("unrecommended", unrecommended), openFlags: page("openFlags", openFlags),
      ...(readBackUnread && { readBackUnread }), ...(check.unavailable.length && { unavailable: check.unavailable }),
      ...(overview && unheardJoins.length && { unheardJoins }), ...(overview && notHeard && { notHeard }) };
  }, "immediate")();
}
