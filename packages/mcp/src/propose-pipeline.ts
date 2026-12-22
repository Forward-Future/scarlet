import {
  afterRemoval,
  driftOp,
  insideLimits,
  markedStretches,
  onLimits,
  rippleDrift,
  ScarletApiError,
  selectedRange,
  type AgentCapabilities,
  type ProposeChangeRequest,
  type ScarletClient,
  type Task,
  type TaskEvent,
} from "@scarlet/shared";
import {
  applyOps,
  bulkSweepOnly,
  clipById,
  cutSliverLimit,
  describeDiff,
  diffTimelines,
  expandCutEdits,
  frameAligned,
  gapsOnCuts,
  makeTimeMap,
  pictureSyncOnly,
  snapRangeToCutJoins,
  snapToFrame,
  stopAtCutJoins,
  timelineCutJoins,
  timelineDuration,
  unevenPictures,
  type Author,
  type MediaAsset,
  type Project,
  type ProposedOp,
  type Timeline,
  type TimelineOp,
  type TimeRange,
} from "@scarlet/timeline";
import { pct1, round3 } from "./analysis.js";
import {
  briefPicturesNext,
  edgesOntoRecordingCuts,
  flashesOntoCuts,
  GRAPHIC_ENDS_BEFORE_CUT_NEXT,
  GRAPHIC_HOLDS_DURING_RETURN_NEXT,
  MET_CUT_NEXT,
  MET_RECORDING_CUT_NEXT,
  MOVE_BEFORE_SWITCH_NEXT,
  newPictureWarnings,
  newGraphicEndsBeforeCut,
  newGraphicHoldsDuringReturn,
  type BriefPicturesChoice,
  type MetCut,
  type MetRecordingCut,
} from "./brief-pictures.js";
import {
  ADDED_SOUND_NEXT,
  BACKGROUND_NEXT,
  BENEATH_NEXT,
  EDGE_STRIPS_NEXT,
  INSET_LOOK_NEXT,
  INSET_LOOK_WIDTH,
  OUT_OF_STEP_NEXT,
  UNFRAMED_NEXT,
  addedSounds,
  backgroundShows,
  edgeMoments,
  edgeStripsShown,
  pictureBeneathShows,
  insetsToLook,
  outOfStep,
  unframedBeside,
  type InsetToLook,
} from "./clip-framing.js";
import { BESIDE_MAX, FRAMING_REPORT_NEXT, OFF_PICTURE_NEXT, besideReach as besideReachOf, framingReport, type FramedStretch } from "./framing-report.js";
import { LAID_NEXT, laidOffTheVoice } from "./highlight-timing.js";
import { changedInserts, insertCues, insertFrames } from "./visual-cues.js";
import type { MediaSession } from "./media-session.js";
import type { SessionErrorHelpers } from "./media-state.js";
import type { registerPerception } from "./perception-tools.js";
import { CAMERA_MOTION_NEXT, newCameraMotions } from "./camera-motion.js";
import { newReturnFramings, RETURN_FRAMING_NEXT } from "./return-framing.js";
import { lateAreaNote, NO_AREA_UNANSWERED_NEXT, NO_AREA_UNCHECKED_NEXT, showAreaFindings, showAreaRefusal, type NoAreaSet, type RecordingAreas, type ShownOutside } from "./show-area.js";
import { refuseStopped, sent } from "./stopped-calls.js";
import { insetStretches, presetInset, type FaceReading, type InsetPresenter, type PresetInset } from "./sync-layout.js";
import { describeError, json, noteUnmeasured, type ToolResult } from "./tool-result.js";
import type { Explained } from "./explained.js";

/** What to do about an edit another request's change kept off the video. Its own result says what met and where. */
const NOT_APPLIED_NEXT = "Nothing was applied. Another request changed this footage after fromVersion. Read that passage on currentVersion and make the edit again there.";
/** Said when the editor asked for what changed it: a request about one edit runs beside the request that made it. */
const EDITOR_ASKED_NEXT = "The editor asked for the changes in `editorAsked` meanwhile, and what they did stands: keep it, and make your edit around it only where it still fits.";

/** Said with `pictureFromSound`: what its figures are, and the tool that sets one distance through a recording. */
const PICTURE_FROM_SOUND_NEXT = "Each recording in pictureFromSound has pictures this save moved against their own sound, now at more than one distance from it: " +
  "`soundLeads` is the seconds a picture plays later in its recording than the sound beside it (0 is as recorded), on `clips` clips between `from` and `to` in seconds of the edit, " +
  "and `unmoved` is where most of the recording's other pictures play. Unless the recording drifts, a mouth keeps time at one distance all through it: " +
  "timeline_picture_sync sets that for every clip of the recording at once, replacing what each had.";

/**
 * Said when a save only put pictures in time with their own sound: the engine lists such a save as one edit, however
 * its timelineEdits named its places (`pictureSyncOnly` in `apps/server/src/services/changes/propose.ts`).
 */
const ONE_EDIT_NEXT = "This save only puts pictures in time with their own sound, so the editor's list has it as one edit, named by `description`, " +
  "over the stretch it moves, with the first reason, check and replaces you gave: timelineEdits above is that row, in place of the ones you listed.";

const SWEEP_ONE_EDIT_NEXT = "This save is a uniform whole-video sweep across multiple clips, so the editor's list has it as one edit, named by `description`, " +
  "spanning from the first affected clip to the last: timelineEdits above is that single row, in place of the ones you listed.";

/**
 * Told when the engine saved edits that change the same stretch as one row (`mergeSameMomentEdits` in
 * `apps/server/src/services/changes/sameMoment.ts`), so a later edit_flag or replaces names the rows as saved.
 */
const SAME_MOMENT_NEXT = "Edits you listed over the same stretch of the video are saved as one edit each, so the editor reviews that moment once: " +
  "each spans all its parts, titled for each of them, with their summaries and reasons. timelineEdits above are the rows as saved; name edits by those.";


/**
 * Seconds a save waits for the cuts of a recording it shows that aren't read yet. A recording is read once and kept:
 * 60 s of a 4K screen recording takes about 1.5 s, all 25 minutes of one about 40 s (M-series, 2026-11-18). Long ones
 * are read ahead when they are imported, and the first save after the reading ends reports what it found, so a save
 * waits only for a short clip's. It was 45 s, and with the machine busy a small tweak took 90 s to save (2026-12-20).
 */
const CUTS_WAIT_SECONDS = 8;
/** Seconds a save waits for the edges of a recording whose areas depend on them. */
const AREAS_WAIT_SECONDS = 5;
/** Seconds the looks a save started are followed for afterwards, the longest the engine holds one answer. */
const LOOK_SECONDS = 240;
/** Pictures of the speaker beside framed stretches a save shows at most, and how wide: a face to read the eyes of, about 100 tokens each. */
const EYE_LOOKS = 12, EYE_LOOK_WIDTH = 320;

/** A ripple removal that went onto whole frames: asked as given, removed where it went, and how much later it moved first. */
export type FrameAdjustment = { asked: [number, number]; removed: [number, number]; movedBy?: number } |
  /** A gap asked for a few frames or less from a cut, opened on it with what the save laid in it. */
  { gapAskedAt: number; openedOnCut: number };

/** Footage framed with no area on record, in the saved video. It has no second when the one it was placed at was cut meanwhile. */
type PlacedNoArea = Omit<NoAreaSet, "at"> & Partial<Pick<NoAreaSet, "at">>;

export type PerceptionApi = ReturnType<typeof registerPerception>;

export interface ProposePipelineDeps {
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  task?: Task;
  author: Author;
  caps: AgentCapabilities;
  session: MediaSession;
  errors: SessionErrorHelpers;
  waitLeft(margin: number, most?: number): number;
  postEvent(ev: Omit<TaskEvent, "taskId">): Promise<{ posted: boolean; error?: string }>;
  sourceFrame(mediaId: string, t: number, width: number, area?: readonly number[], grid?: boolean): Promise<{ data: string; mimeType: string }>;
  getPerception(): PerceptionApi;
  explained: Explained;
}

/**
 * Cuts as the engine is sent them. It puts each in place again, and one of an earlier version, as a linked computer can
 * run, turns away an edge even a little outside `range`, as the frame of a mark kept to the millisecond can be. It also
 * rounds an edge given on a join between two frames off that join, which leaves a flash of the piece taken out. Given
 * just inside the join, by more than the microsecond snapRangeToCutJoins lets pass, either puts it on the join.
 */
function cutsToSend(ops: TimelineOp[], range: TimeRange | undefined, fps: number, duration: number): TimelineOp[] {
  const inside = (t: number) => Math.abs(snapToFrame(t, fps) - t) > 1e-6 ? 2e-6 : 0;
  // Each is written on the edit the ones before it leave as they are sent.
  const drift = rippleDrift();
  let video = { start: 0, end: duration }, left = range ?? video;
  return ops.map(op => {
    if (op.op !== "rippleDelete") return op;
    const held = insideLimits(drift.place(op), left);
    // The end of the edit need not be on a frame, and stays where it is.
    const sent = { ...op, start: held.start + inside(op.start), end: held.end >= video.end - 1e-6 ? held.end : held.end - inside(op.end) };
    drift.removed(op, sent);
    left = afterRemoval(left, sent);
    video = afterRemoval(video, sent);
    return sent;
  });
}

export function createProposePipeline(deps: ProposePipelineDeps) {
  const { client, projectId, taskId, task, author, caps, session, errors, waitLeft, postEvent, sourceFrame, getPerception, explained } = deps;
  const { getProject, getHeader, moveBase } = session;
  const { without, withoutOnce, together } = errors;
  /** Reads the project. A save passes one read of it to every check it makes, as the save doesn't change the media or settings they look at. */
  type ProjectRead = () => ReturnType<typeof getProject>;

  /**
   * Ripple removals go on whole frames, as dialogue cuts do: one that ends between two frames leaves a black frame at
   * its join. Each one that moved is reported with the range that was removed. Ops run in order, each written on the
   * edit the earlier ones leave as asked, so a later one first moves by what the earlier rounding left in (rippleDrift),
   * which `movedBy` reports.
   */
  async function ripplesOnFrames(ops: ProposedOp[], before: Timeline | null, onWholeFrames: FrameAdjustment[]): Promise<ProposedOp[]> {
    const removes = ops.some(op => op.op === "rippleDelete");
    if (!removes && !ops.some(op => op.op === "rippleInsertGap")) return ops;
    const fps = (await getHeader()).project.settings.fps;
    const cutEdit = (op?: ProposedOp) => op?.op === "restoreCut" || op?.op === "adjustCut";
    // Beside a cut put back or moved, a gap opens where it was asked for: where the cuts are by then isn't known here.
    const onCuts = (placed: ProposedOp[]): ProposedOp[] => before && !placed.some(cutEdit)
      ? gapsOnCuts(placed as TimelineOp[], before, fps, (asked, at) => onWholeFrames.push({ gapAskedAt: round3(asked), openedOnCut: round3(at) })) : placed;
    if (!removes) return onCuts(ops);
    const base = before ? timelineDuration(before) : Infinity;
    // Each removal across every track brings the end of the edit earlier for the ones after it. Once any other op has
    // run, where the edit ends is not known here, and the base's end stands. It stands for a task's edit throughout:
    // the engine puts a task's removals on whole frames itself, by the base's end, and would make a move left out here
    // without reporting it.
    let ends = base, known = !taskId;
    const pureGlobalRipples = !!before && ops.every(op => op.op === "rippleDelete" && !op.trackIds);
    const sliver = cutSliverLimit(fps);
    let cur: Timeline | undefined = pureGlobalRipples ? before : undefined;
    const drift = rippleDrift();
    // The marked stretch as the removals so far leave it, for one the request told to the hundredth beside other ops.
    let marks = before && selectedRange(task?.context) ? markedStretches(before, await session.cutAnchor(before)) : [];
    const onFrames = (op: ProposedOp): ProposedOp => {
      if (op.op !== "rippleDelete" || typeof op.start !== "number" || typeof op.end !== "number") {
        known = false;
        ends = base;
        cur = undefined;
        // Written on the edit the removals before it leave as asked, it moves by what their rounding left in, as a
        // later removal does.
        if (op.op === "rippleInsertGap" && !op.trackIds) {
          const moved = driftOp(op, drift);
          drift.inserted(op.at, op.duration);
          return moved;
        }
        return driftOp(op, drift);
      }
      const placed = marks.reduce(onLimits, drift.place(op)), joins = cur ? timelineCutJoins(cur) : [];
      const met = cur && placed.end > placed.start
        ? snapRangeToCutJoins(placed, joins, sliver, { min: 0, max: Math.min(ends, timelineDuration(cur)) }).range : placed;
      // A removal that runs to the end of the edit keeps its end, which need not be on a frame.
      const runsToEnd = met.end >= ends - 1e-6;
      const raw = stopAtCutJoins(met, frameAligned(met, fps), joins, fps);
      const aligned = marks.reduce(insideLimits, { start: raw.start, end: runsToEnd ? (Math.abs(met.end - ends) < 1e-6 ? ends : met.end) : raw.end });
      if (Math.abs(aligned.start - op.start) > 1e-6 || Math.abs(aligned.end - op.end) > 1e-6) {
        const movedBy = round3(placed.start - op.start);
        onWholeFrames.push({ asked: [op.start, op.end], removed: [round3(aligned.start), round3(aligned.end)], ...(movedBy && { movedBy }) });
      }
      const nextOp = { ...op, ...aligned };
      if (cur) {
        try { cur = applyOps(cur, [nextOp]); } catch { cur = undefined; }
      }
      if (!op.trackIds) {
        drift.removed(op, aligned);
        marks = marks.map(m => afterRemoval(m, aligned));
      }
      if (known && !op.trackIds && aligned.start < ends) ends = Math.max(aligned.start, ends - (aligned.end - aligned.start));
      return nextOp;
    };
    const media = before && ops.some(cutEdit) ? (await getProject()).project.media : undefined;
    const made: ProposedOp[] = [];
    let followed = 0;
    for (const [i, op] of ops.entries()) {
      made.push(onFrames(op));
      // A cut put back or moved carries along what the rounding before it left in further on. How far is known once the steps so far are laid.
      if (!before || !cutEdit(op) || i + 1 === ops.length || cutEdit(ops[i + 1])) continue;
      const { edits } = expandCutEdits(before, media, fps, made);
      for (const edit of edits.slice(followed)) drift.moved(edit);
      followed = edits.length;
    }
    return onCuts(made);
  }

  /** A recording's areas viewers may see and where each holds. A first ask reads the recording's edges, within one tool call where it can. */
  const recordingAreas = (mediaId: string, waitSeconds = waitLeft(20)) =>
    client.get<RecordingAreas & { error?: string }>(`/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/show-area?wait=${waitSeconds}`);

  /**
   * What `laid` frames against the areas viewers may see, with a look asked for at each stretch of footage that has none:
   * a frame of each, by short runs beside this one. `areasWait` and `looksWait` say how many seconds a reading of a
   * recording's edges and a look may take. An area can end inside a stretch where the window moves, so what is still
   * unset is asked about again, up to `rounds` times.
   */
  async function lookAtAreas(before: Timeline | null, laid: Timeline, project: Project, ids: Iterable<string>,
    { rounds, areasWait, looksWait }: { rounds: number; areasWait: () => number; looksWait: () => number }) {
    const known = new Map<string, RecordingAreas>(), cannotLook = new Set<string>();
    const find = () => showAreaFindings(before, laid, project.media, project.settings, id => known.get(id));
    await Promise.all([...ids].map(async id => {
      const areas = await recordingAreas(id, areasWait()).catch(withoutOnce(`failed to read the areas viewers may see in ${id}`, undefined));
      if (areas) known.set(id, areas);
    }));
    let found = find();
    // A frame is asked about once: its answer doesn't change, and asking again cost a run each time (2026-11-18).
    const looked = new Set<string>();
    for (let round = 0; taskId && task?.kind !== "area_check" && found.noArea.length && round < rounds && (!round || looksWait() > 20); round++) {
      const bySource = new Map<string, number[]>();
      for (const n of found.noArea) {
        if (looked.has(`${n.mediaId}@${n.look}`)) continue;
        looked.add(`${n.mediaId}@${n.look}`);
        bySource.set(n.mediaId, [...(bySource.get(n.mediaId) ?? []), n.look]);
      }
      if (!bySource.size) break;
      const wait = Math.round(looksWait());
      const answers = await Promise.all([...bySource].map(async ([id, seconds]) => {
        const state = await client.post<RecordingAreas & { asked: number; answered: number; cannotLook?: true }>(
          `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(id)}/show-area/ask?wait=${wait}`, { seconds, taskId }).catch(withoutOnce(`failed to ask where the areas of ${id} hold`, undefined));
        if (state) known.set(id, state);
        if (state?.cannotLook) cannotLook.add(id);
        return state?.answered ?? 0;
      }));
      found = find();
      if (!answers.some(Boolean)) break;
    }
    return { found, known, cannotLook };
  }

  /**
   * Every save an agent makes goes through here: one that frames footage past the area viewers may see is refused with
   * each place named. Footage framed on part of a picture no area was given for has a look started at it and is saved as
   * asked: what is still unset is reported, apart for a request whose model doesn't see pictures (nobody could look),
   * and `followAreas` tells the run what the look found. A pass framed 399 screen clips in one save and showed another
   * app beside the demo for a third of their time (2026-11-16); asked for the window on a frame, the same model boxed it
   * to a fifth of a percent. Until 2026-12-21 a save waited for the look, which is another model's run: 54 to 140 s a
   * save, and nearly every answer was that all of the picture may show.
   */
  async function insideShowAreas(before: Timeline | null, laid: Timeline, readProject: ProjectRead = getProject): Promise<{ unchecked: NoAreaSet[]; unanswered: NoAreaSet[]; pendingAreaMedia?: string[] }> {
    const { project } = await readProject();
    const ids = new Set<string>();
    showAreaFindings(before, laid, project.media, project.settings, id => { ids.add(id); return undefined; });
    if (!ids.size) return { unchecked: [], unanswered: [] };
    const { found, known, cannotLook } = await lookAtAreas(before, laid, project, ids,
      { rounds: 1, areasWait: () => waitLeft(20, AREAS_WAIT_SECONDS), looksWait: () => 0 });
    const refusal = showAreaRefusal({ ...found, noArea: [] });
    if (refusal) throw new Error(refusal);
    // Keep the full set, including edges still being read. The tool reply groups and truncates stretches.
    const pending = new Set(found.noArea.map(n => n.mediaId));
    for (const id of ids) if (!known.get(id)?.done) pending.add(id);
    return { unchecked: found.noArea.filter(n => cannotLook.has(n.mediaId)), unanswered: found.noArea.filter(n => !cannotLook.has(n.mediaId)),
      ...(pending.size && { pendingAreaMedia: [...pending] }) };
  }

  /** Crops of saved edits that a look which ended since shows go past their area, not yet told to this run. */
  let lateAreas: ShownOutside[] = [];
  /**
   * Go on, once an edit is saved, with the looks at the footage it framed where no area was on record. What they show
   * goes past its area, in the crops that still play as this edit set them, is on the run's next tool result. A run that
   * ends sooner leaves it to the engine, which flags the edit for the editor (`screenAreaReview.ts`).
   */
  function followAreas(before: Timeline | null, saved: Timeline, mediaIds: string[], readProject: ProjectRead) {
    if (!taskId || task?.kind === "area_check") return;
    const deadline = Date.now() + LOOK_SECONDS * 1000, left = () => Math.max(0, Math.floor((deadline - Date.now()) / 1000));
    void (async () => {
      const { project } = await readProject();
      const { found, known } = await lookAtAreas(before, saved, project, mediaIds, { rounds: 4, areasWait: left, looksWait: left });
      if (!found.outside.length) return;
      const now = await session.peekTimeline("head");
      lateAreas.push(...[...new Set(found.outside.map(o => o.mediaId))].flatMap(mediaId =>
        showAreaFindings(before, now, project.media, project.settings, id => known.get(id), { mediaId, applied: saved }).outside));
    })().catch(error => console.error(`[scarlet-mcp] task ${taskId}: failed to recheck a saved crop: ${describeError(error)}`));
  }
  function lateAreaLine() {
    const outside = lateAreas;
    lateAreas = [];
    return lateAreaNote(outside);
  }

  /**
   * What an edit's framing shows, stretch by stretch, with the passages read aloud there that it leaves out or covers.
   * Text not read yet doesn't hold the save up: the report says how far it has got.
   */
  async function framedOn(before: Timeline | null, made: Timeline, smallTextUnder?: number, readProject: ProjectRead = getProject) {
    const { project } = await readProject();
    const framed = framingReport(before, made, project.media, project.settings, [], [], undefined, smallTextUnder);
    if (!framed.length) return { framed, covered: [], readOff: [] as Array<readonly [number, number]>, unread: [] as string[], words: [] };
    const range = { start: Math.min(...framed.map(f => f.from)), end: Math.max(...framed.map(f => f.to)) };
    const besideReach = besideReachOf(made, framed);
    const perception = getPerception();
    // Read side by side, and named in one order whichever fails first.
    const failed = new Map<string, unknown>();
    const without = (what: string) => (error: unknown) => { failed.set(what, error); return undefined; };
    const [found, moving, beside] = await Promise.all([
      perception.readingsOn(made, project, range, { wait: 0 }).catch(without("the passages read aloud from the screen")),
      perception.motionOn(made, project, range, { wait: 0 }).catch(without("where the picture changes")),
      besideReach.sources.length ? perception.besideOn(made, project, besideReach.sources, { start: range.start - BESIDE_MAX, end: range.end + BESIDE_MAX }, 0, besideReach.clocks)
        .catch(without("what the screen shows beside the framed stretches")) : undefined,
    ]);
    for (const what of ["what the screen shows beside the framed stretches", "the passages read aloud from the screen", "where the picture changes"]) {
      if (failed.has(what)) noteUnmeasured(what, failed.get(what));
    }
    const evidence = !!found?.readings.length || !!moving?.spans.length || !!beside;
    const report = evidence ? framingReport(before, made, project.media, project.settings, found?.readings, moving?.spans, beside?.evidence, smallTextUnder) : framed;
    // The holds where a picture over the recording, such as a camera inset, hides its text or anything else on it, in timeline seconds.
    const covered = report.flatMap(f => f.holds.filter(h => h.underCover || h.coverHides).map(h => [h.from, h.to]));
    // The passages read aloud off a recording beside a stretch while it is off picture, once each: the time between two
    // stretches is the one's after and the other's before.
    const readOff = [...new Map(report.flatMap(f => [...f.shownBefore?.reads ?? [], ...f.shownAfter?.reads ?? []])
      .map(r => [`${r.from}-${r.to}`, [r.from, r.to]] as const)).values()].sort((x, y) => x[0]! - y[0]!);
    return { framed: report, covered, readOff, words: beside?.evidence.words ?? [],
      unread: [...new Set([...found?.unread ?? [], ...moving?.unread ?? [], ...beside?.unread ?? []])] };
  }

  /** Recordings whose cuts weren't read through when this run last saved: brief pictures at their cuts weren't reported then. */
  const cutsUnread = new Set<string>();
  /**
   * The pictures an edit leaves on screen briefly, with those that a cut in the recording itself brings about. A
   * recording's cuts are read once and kept. A run waits for them once: over 40 minutes of 4K they took longer than one
   * wait, and each save in a new project then waited twice, 90 s in all (2026-12-15). Until they are read, the next save
   * says so, and the first one after that reports what they bring about.
   */
  async function cutsRead(made: Timeline, readProject: ProjectRead = getProject) {
    const { project } = await readProject();
    const read = await getPerception().cutsOn(made, project, { wait: cutsUnread.size ? 0 : waitLeft(10, CUTS_WAIT_SECONDS) })
      .catch(error => { noteUnmeasured("where the recordings cut", error); return undefined; });
    const fresh = new Set([...cutsUnread].filter(id => read?.cuts.has(id) && !read.unreadIds.includes(id)));
    for (const id of fresh) cutsUnread.delete(id);
    for (const id of read?.unreadIds ?? []) cutsUnread.add(id);
    return { read, fresh };
  }

  /** `early` is the read of the recordings' cuts taken before the save, when there was one. */
  async function briefOn(before: Timeline | null, made: Timeline, early?: Awaited<ReturnType<typeof cutsRead>>, readProject: ProjectRead = getProject) {
    const { project } = await readProject();
    const { read, fresh } = early?.read && !early.read.unreadIds.length ? early : await cutsRead(made, readProject);
    const freshToo = new Set([...fresh, ...early?.fresh ?? []]);
    return {
      ...newPictureWarnings(before, made, project.media, project.settings, read?.cuts, freshToo),
      graphicEnds: newGraphicEndsBeforeCut(before, made, project.media, project.settings),
      graphicReturnHolds: newGraphicHoldsDuringReturn(before, made, project.media, project.settings),
      unread: read?.unread ?? [],
    };
  }

  /**
   * The speaker's face midway through the video beside each framed stretch while its recording is off picture, labelled:
   * where they look says whether they are on the screen the video doesn't show (2026-11-21). Small, and EYE_LOOKS at most.
   */
  async function eyeLooks(framed: readonly FramedStretch[]): Promise<ToolResult["content"]> {
    const seen = new Set<string>();
    const wanted = framed.flatMap(f => (["shownBefore", "shownAfter"] as const).flatMap(side => {
      const beside = f[side];
      if (!beside?.look || seen.has(`${beside.from}-${beside.to}`)) return [];
      seen.add(`${beside.from}-${beside.to}`);
      return [{ beside, look: beside.look }];
    })).sort((a, b) => a.beside.from - b.beside.from).slice(0, EYE_LOOKS);
    const looks = await Promise.all(wanted.map(w => sourceFrame(w.look.mediaId, w.look.at, EYE_LOOK_WIDTH, w.look.area)
      .catch(error => { noteUnmeasured("pictures of the speaker beside the framed stretches", error); return undefined; })));
    return wanted.flatMap((w, i) => looks[i] ? [
      { type: "text" as const, text: `The speaker at ${w.beside.from.toFixed(2)}-${w.beside.to.toFixed(2)} s of the video, its screen off picture${w.beside.eyesDown !== undefined ? ` (eyesDown ${w.beside.eyesDown})` : ""}: ${w.look.mediaId} at ${w.look.at} s.` },
      { type: "image" as const, data: looks[i]!.data, mimeType: looks[i]!.mimeType }] : []);
  }
  /** Close pictures of what each inset an edit set shows of its recording, labelled. */
  async function insetLooks(before: Timeline | null, made: Timeline, readProject: ProjectRead = getProject): Promise<{ insets: InsetToLook[]; content: ToolResult["content"] }> {
    const { project } = await readProject();
    const insets = insetsToLook(before, made, project.media, project.settings);
    const content: ToolResult["content"] = [];
    const looks = await Promise.all(insets.flatMap((inset, i) => inset.at.map(t =>
      sourceFrame(inset.mediaId, t, INSET_LOOK_WIDTH, inset.crop.map(pct1)).then(frame => ({ i, t, frame }))
        .catch(error => { noteUnmeasured("pictures of the inset", error); return undefined; }))));
    for (const look of looks) {
      if (!look) continue;
      content.push({ type: "text", text: `insetLook[${look.i}] at ${look.t.toFixed(2)} s of ${insets[look.i]!.mediaId}, all the inset shows:` },
        { type: "image", data: look.frame.data, mimeType: look.frame.mimeType });
    }
    return { insets, content };
  }

  /**
   * `briefPictures` is the model's choice for the pictures the edit would show for a moment: moved onto the cut beside
   * them (the default) or kept where it placed them.
   */
  async function propose(body: ProposeChangeRequest, before: Timeline | null, onWholeFrames: FrameAdjustment[] = [],
    placing: { briefPictures?: BriefPicturesChoice } = {}): Promise<ToolResult> {
    // The project is read once for every check this save makes, before and after it: each used to read it again.
    let projectRead: ReturnType<typeof getProject> | undefined;
    const readProject: ProjectRead = () => projectRead ??= getProject();
    if (author.type === "agent") {
      const edits = body.timelineEdits ?? [];
      const missing = edits.flatMap((edit, i) => edit.reason ? [] : [`timelineEdits[${i}].reason`]);
      if (missing.length) throw new Error(`Give ${missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0]} so the editor can see why you made ${missing.length > 1 ? "each" : "that"} edit.`);
      const proposedTogether = body.intent !== "requested" || task?.context.reviewAllCuts;
      if (!body.reason && (!edits.length || (proposedTogether && edits.length > 1))) {
        throw new Error("Give reason for the change so the editor can see why you made it.");
      }
    }
    // A picture the edit leaves on screen for a flash between two others goes onto the cut beside it, reported as
    // metCut, unless the save keeps its edges as placed.
    let metCut: MetCut[] = [];
    let metRecordingCut: MetRecordingCut[] = [];
    let early: Awaited<ReturnType<typeof cutsRead>> | undefined;
    // The ops laid on the base for the checks below, and the request they were laid for: an edit that moved no edge
    // onto a cut is the same request after them, and laying its ops again cost as long as the checks on a long edit.
    let askedFor: typeof body | undefined, askedMade: Timeline | undefined;
    if (author.type === "agent" && before && (body.timeline || body.ops) && placing.briefPictures !== "keep") {
      const asked = body.timeline ?? (() => { try { return applyOps(before, body.ops!); } catch { return undefined; } })();
      if (asked) {
        askedFor = body;
        askedMade = asked;
        const had = new Set(before.tracks.flatMap(t => t.clips.map(c => c.id)));
        const named = new Set((body.ops ?? []).flatMap(op =>
          op.op === "addClip" && op.clip.id ? [op.clip.id]
            : op.op === "splitClip" && op.newClipId ? [op.newClipId]
            : op.op === "addTrack" ? op.track.clips.flatMap(c => c.id ? [c.id] : [])
            : []));
        const { project } = await readProject();
        const stable = (id: string) => !!body.timeline || had.has(id) || named.has(id);
        // Trim any insert edge that runs under a second past a cut in its own recording first, then close
        // remaining 1–3 frame flashes across tracks without ever extending a clip back across a recording cut.
        early = await cutsRead(asked, readProject).catch(withoutOnce("failed to read where the recordings cut before placing the edit", undefined));
        let laid = asked;
        if (early?.read?.cuts.size) {
          const onCuts = edgesOntoRecordingCuts(before, laid, project.media, project.settings, early.read.cuts, stable, early.fresh);
          if (onCuts.ops.length) {
            body = body.timeline ? { ...body, timeline: applyOps(body.timeline, onCuts.ops) } : { ...body, ops: [...body.ops!, ...onCuts.ops] };
            metRecordingCut = onCuts.met;
            laid = applyOps(laid, onCuts.ops);
          }
        }
        const closed = flashesOntoCuts(before, laid, project.media, project.settings, stable, early?.read?.cuts);
        if (closed.ops.length) {
          body = body.timeline ? { ...body, timeline: applyOps(body.timeline, closed.ops) } : { ...body, ops: [...body.ops!, ...closed.ops] };
          metCut = closed.met;
        }
      }
    }
    // The summary leaves the saved timeline out, so the edit is laid on its base here, once, for the checks before and after saving.
    let made = body.timeline ?? (body.ops && before ? body === askedFor && askedMade ? askedMade
      : (() => { try { return applyOps(before, body.ops!); } catch { return undefined; } })() : undefined);
    const areas: Awaited<ReturnType<typeof insideShowAreas>> = author.type === "agent" && made
      ? await insideShowAreas(before, made, readProject) : { unchecked: [], unanswered: [] };
    let noAreaUnchecked: PlacedNoArea[] = areas.unchecked, noAreaUnanswered: PlacedNoArea[] = areas.unanswered;
    // Outside a request, and without a range, the engine saves the times it is given.
    const placedAgain = (taskId || body.range) && body.ops?.every(op => op.op === "rippleDelete" && !op.trackIds);
    const mix = session.targetMix();
    const req: ProposeChangeRequest = {
      ...body,
      ...(mix && { branch: mix.name, branchId: mix.branchId }),
      ...(before && placedAgain && { ops: cutsToSend(body.ops!, body.range, (await readProject()).project.settings.fps, timelineDuration(before)) }),
      fromVersion: before && before.version !== "draft" ? before.version : undefined,
      framingReads: made && body.ops ? session.framingReads(made, body.ops) : undefined,
      pendingAreaMedia: areas.pendingAreaMedia,
      author,
      ...(taskId ? { taskId } : {}),
    };
    refuseStopped();
    const asked = session.nextBaseAsk(), movedOn = session.aboutToSave(before, asked);
    const { change, timeline, diffDescription, duration, onWholeFrames: placed, notApplied } = await sent(client.proposeChangeSummary(projectId, req)).catch(error => {
      if (error instanceof ScarletApiError && error.code === "stale_framing") moveBase(undefined, asked);
      throw error;
    });
    // A follow-up can refine our own move. Leave observations of other shots alone.
    if (change.state === "approved" && !notApplied) {
      for (const read of req.framingReads ?? []) session.sawPictures(change.toVersion, read.times, asked);
      if (made) {
        session.forgetMoved(before, made);
        session.savedOver(change.fromVersion, change.toVersion);
      }
    }
    // The engine says each one it moved. A cut it put where it was meant to go is no news.
    onWholeFrames.push(...(placed ?? []).filter(({ removed: [start, end] }) => !body.ops?.some(op =>
      op.op === "rippleDelete" && Math.abs(op.start - start) <= 0.001 && Math.abs(op.end - end) <= 0.001)));
    // The video moved on, with this edit or under it: the next read is of the video as it is now.
    if (change.state === "approved" || notApplied) movedOn();
    // The checks below are of the video as saved. The engine lays an edit on the video as it is by then, which can have
    // moved on since `before`, and the pieces of a clip it splits get ids of their own.
    const merged = !!req.fromVersion && change.fromVersion !== req.fromVersion;
    const splits = body.ops?.some(op => op.op === "rippleDelete" || op.op === "rippleInsertGap" || (op.op === "splitClip" && !op.newClipId));
    if (made && !notApplied && (merged || splits)) {
      const laid = made;
      [before, made] = await Promise.all([merged ? session.peekTimeline(change.fromVersion) : before, timeline ?? session.peekTimeline(change.toVersion)])
        .catch(without<[Timeline | null, Timeline | undefined]>("failed to read the saved video to check this edit on it", [before, undefined]));
      if (merged && made && [metCut, metRecordingCut, noAreaUnchecked, noAreaUnanswered].some(rows => rows.length)) {
        const map = makeTimeMap(laid, made);
        const asSaved = <T extends MetCut | MetRecordingCut>(met: T[]) => met.flatMap(row => {
          const to = map(row.to);
          return to === null ? [] : [{ ...row, from: round3(row.from + to - row.to), to: round3(to) }];
        });
        metCut = asSaved(metCut);
        metRecordingCut = asSaved(metRecordingCut);
        const placed = (rows: NoAreaSet[]) => rows.map(({ at, ...row }): PlacedNoArea => {
          const plays = map(at);
          return plays === null ? row : { ...row, at: round3(plays) };
        });
        noAreaUnchecked = placed(areas.unchecked);
        noAreaUnanswered = placed(areas.unanswered);
      }
    }
    const action = change.state === "approved" ? "Applied" : "Proposed";
    const lines = diffDescription ?? (before && timeline ? describeDiff(diffTimelines(before, timeline), undefined, clipById) : []);
    const unframed = made && !notApplied ? unframedBeside(before, made) : [];
    const loud = made && !notApplied ? await readProject().then(({ project }) => addedSounds(before, made, project.media)).catch(withoutOnce("failed to check the sound of the pictures this edit added", [])) : [];
    const uneven = before && made && !notApplied ? unevenPictures(before, made) : [];
    const stepped = before && made && !notApplied ? await readProject().then(({ project }) => outOfStep(before, made, project.media, 0.5 / project.settings.fps))
      .catch(withoutOnce("failed to check whether this edit keeps its recordings in step", [])) : [];
    // The engine saves a picture-sync-only edit or uniform whole-video sweep as one row, whatever rows the model listed: it is told so.
    const asSyncOneEdit = author.type === "agent" && before && made && body.timelineEdits?.length
      ? await readProject().then(({ project }) => !!pictureSyncOnly(before, made, 0.5 / project.settings.fps)).catch(() => false) : false;
    const asSweepOneEdit = !asSyncOneEdit && author.type === "agent" && before && made
      && (body.timelineEdits?.length ?? 0) > 1 && change.timelineEdits?.length === 1
      && !!bulkSweepOnly(before, made);
    // A save whose overlapping edits the engine joined, one moment one edit, is told so too (not one only of to-dos).
    const onlyTodos = !!body.ops?.length && body.ops.every(op => op.op === "addMarker" && op.marker.kind === "todo");
    const asSameMoment = !asSyncOneEdit && !asSweepOneEdit && author.type === "agent" && !onlyTodos
      && (change.timelineEdits?.length ?? 0) > 0 && (change.timelineEdits?.length ?? 0) < (body.timelineEdits?.length ?? 0);
    const oneEditNext = asSyncOneEdit ? ONE_EDIT_NEXT : asSweepOneEdit ? SWEEP_ONE_EDIT_NEXT : asSameMoment ? SAME_MOMENT_NEXT : undefined;
    // The checks after the save don't wait on each other, and the editor hears of the change meanwhile. Each keeps what
    // it went without apart, and `together` adds those to the result's line in this order, as when they ran in turn.
    const checked = made && !notApplied ? made : undefined;
    let framing: Promise<Awaited<ReturnType<typeof framedOn>> | undefined> = Promise.resolve(undefined);
    /** Exact frame before and first frame at each cut Scarlet snapped automatically (metCut / metRecordingCut), so the agent checks that the snap makes sense. */
    async function snapLooks(version: string, tl: Timeline): Promise<ToolResult["content"]> {
      const snaps = [
        ...metCut.map(m => ({ at: m.to, kind: "cut", from: m.from })),
        ...metRecordingCut.map(m => ({ at: m.to, kind: "recording cut", from: m.from })),
      ];
      if (!snaps.length) return [];
      const { project } = await readProject();
      const fps = project.settings.fps > 0 ? project.settings.fps : 30;
      const frameSec = 1 / fps;
      const totalDur = timelineDuration(tl);
      const seen = new Set<number>();
      const slots: Array<{ time: number; label: string }> = [];
      for (const s of snaps) {
        const key = Math.round(s.at * 1000);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > 6) break;
        if (s.at >= frameSec) slots.push({ time: +Math.max(0, s.at - frameSec * 0.5).toFixed(4), label: `snapped ${s.kind} (${s.from} s -> ${s.at} s) — frame before cut:` });
        if (s.at < totalDur - 1e-3) slots.push({ time: +Math.min(totalDur - 1e-4, s.at + frameSec * 0.25).toFixed(4), label: `snapped ${s.kind} — first frame at cut (${s.at} s):` });
      }
      if (!slots.length) return [];
      const got = await client.timelinePictures(projectId, { version, branch: mix?.name, times: slots.map(s => s.time) })
        .catch(withoutOnce("pictures at the snapped cut", undefined));
      if (!got) return [];
      return got.pictures.flatMap((picture, n) => [
        { type: "text" as const, text: slots[n]!.label },
        { type: "image" as const, mimeType: "image/jpeg", data: picture.jpeg },
      ]);
    }
    /** Strips along the edges of the frames this edit put a new look on screen in, read from those frames as drawn. */
    async function edgesOn(version: string, tl: Timeline) {
      const { project } = await readProject();
      const moments = edgeMoments(before, tl, project.media);
      if (!moments.length) return [];
      const { frames } = await client.timelineEdges(projectId, { version, branch: mix?.name, times: moments.map(m => m.at) }, AbortSignal.timeout(30_000));
      return edgeStripsShown(moments, frames.map(f => f.sides));
    }
    async function savedCues(laid: Timeline) {
      const { project } = await readProject();
      const fps = project.settings.fps;
      if (!changedInserts(before, laid, project.media, fps).length) return;
      const saved = timeline ?? await session.peekTimeline(change.toVersion);
      const cues = await insertCues(before, saved, project.media, session.transcriptWords, fps);
      if (!cues) return;
      const unread = withoutOnce("the words said under the graphics' highlights", undefined);
      const highlights = laidOffTheVoice({ client, projectId, read: session.transcriptWords, unread }, before, saved, project.media, fps).catch(err => { unread(err); return []; });
      const pictures: ToolResult["content"] = [];
      if (caps.images) {
        // One batched read, spread over the save. Use the actual composition (including its
        // crop and other layers), which can differ from the graphic's standalone preview.
        const sample = insertFrames(cues.inserts);
        if (sample.length) {
          // The saved crop may differ from the preview. Hide only the sampled overlays in
          // a private comparison on the same version, so a hidden arm or mic is visible.
          const compare = sample.filter(({ cue, at }) => cue.overlay && at >= cue.from && at < cue.to);
          const ops = [...new Set(compare.map(s => s.cue.clip))].map(clipId => ({
            op: "updateClip", clipId, patch: { enabled: false },
          }));
          const [under, got] = await Promise.all([
            ops.length ? client.timelinePictures(projectId, {
              version: saved.version, branch: mix?.name, times: compare.map(s => s.at), width: 640, ops,
            }, AbortSignal.timeout(30_000)).catch(withoutOnce("the picture behind the saved graphics", undefined)) : undefined,
            client.timelinePictures(projectId, {
              version: saved.version, branch: mix?.name, times: sample.map(s => s.at), width: 640,
            }, AbortSignal.timeout(30_000)).catch(withoutOnce("the saved insert pictures", undefined)),
          ]);
          const clean = new Map(under?.pictures.map(p => [p.time, p.jpeg]));
          for (const [i, p] of got?.pictures.entries() ?? []) {
            const { cue } = sample[i]!;
            const background = cue.overlay && clean.get(p.time);
            if (background) pictures.push(
              { type: "text", text: `At ${p.time.toFixed(3)} s without the sampled overlays. Compare with the saved frame next.` },
              { type: "image", mimeType: "image/jpeg", data: background });
            const spoken = cue.during || cue.after
              ? ` · During “${cue.during ?? "—"}” · After “${cue.after ?? "—"}”`
              : " · No transcript words nearby";
            pictures.push({ type: "text", text: `${cue.name} at ${p.time.toFixed(3)} s${spoken}` },
              { type: "image", mimeType: "image/jpeg", data: p.jpeg });
          }
        }
      }
      return { cues, pictures, checkSpeaker: cues.inserts.some(c => c.overlay), highlights: await highlights };
    }
    const [{ bare, beneath, returns, motion }, briefNow, framedNow, insetNow, eyesNow, snapNow, edgesNow, inserts] = await together(
      async () => checked ? await readProject().then(({ project }) => ({
        bare: backgroundShows(before, checked, project.media, project.settings),
        beneath: pictureBeneathShows(before, checked, project.media, project.settings),
        returns: newReturnFramings(before, checked, project.media, project.settings),
        motion: newCameraMotions(before, checked, project.media, project.settings),
      }))
        .catch(withoutOnce("failed to check what this edit shows with nothing behind it", { bare: [], beneath: [], returns: [], motion: [] })) : { bare: [], beneath: [], returns: [], motion: [] },
      async () => checked ? await briefOn(before, checked, early, readProject).catch(error => { noteUnmeasured("the pictures this edit shows briefly", error); return undefined; }) : undefined,
      () => framing = checked ? framedOn(before, checked, undefined, readProject).catch(error => { noteUnmeasured("the framing this edit made", error); return undefined; }) : framing,
      async () => caps.images && checked ? await insetLooks(before, checked, readProject).catch(error => { noteUnmeasured("pictures of the inset", error); return undefined; }) : undefined,
      // The speaker's pictures follow from the framing, as soon as it is known.
      async () => { const framed = await framing; return caps.images && framed ? await eyeLooks(framed.framed) : []; },
      async () => caps.images && checked && (metCut.length || metRecordingCut.length) ? await snapLooks(change.toVersion, checked) : [],
      async () => checked ? await edgesOn(change.toVersion, checked).catch(error => { noteUnmeasured("the edges of the pictures this edit put on screen", error); return []; }) : [],
      async () => checked && author.type === "agent"
        ? savedCues(checked).catch(withoutOnce("the words around the saved inserts", undefined)) : undefined,
      () => postEvent({
        type: "change",
        text: `${action} change ${change.id}: ${change.description}`,
        data: { changeId: change.id, toVersion: change.toVersion, ranges: change.ranges, state: change.state },
      }),
    );
    if (checked && change.state !== "ready" && areas.pendingAreaMedia) followAreas(before, checked, areas.pendingAreaMedia, readProject);
    const brief = briefNow?.brief ?? [];
    const moves = briefNow?.moves ?? [];
    // A strip the boxes already name, the frame confirms: it is said once.
    const named = new Set([...bare, ...beneath].filter(row => row.sides && Object.keys(row.sides).length).map(row => row.clipId));
    const edges = edgesNow.filter(row => !named.has(row.clipId));
    const graphicEnds = briefNow?.graphicEnds ?? [];
    const graphicReturnHolds = briefNow?.graphicReturnHolds ?? [];
    const result = {
      changeId: change.id,
      state: change.state,
      fromVersion: change.fromVersion,
      toVersion: change.toVersion,
      affectedRanges: change.ranges,
      timelineEdits: change.timelineEdits,
      reviewGroup: change.reviewGroup,
      reason: change.reason,
      duration: duration ?? (timeline ? timelineDuration(timeline) : undefined),
      diff: lines,
      ...(onWholeFrames.length && { onWholeFrames }),
      ...(noAreaUnchecked.length && { noAreaUnchecked: noAreaUnchecked.slice(0, 20), ...(noAreaUnchecked.length > 20 && { noAreaUncheckedMore: noAreaUnchecked.length - 20 }),
        noAreaUncheckedNext: NO_AREA_UNCHECKED_NEXT }),
      ...(noAreaUnanswered.length && { noAreaUnanswered: noAreaUnanswered.slice(0, 20), ...(noAreaUnanswered.length > 20 && { noAreaUnansweredMore: noAreaUnanswered.length - 20 }),
        noAreaUnansweredNext: NO_AREA_UNANSWERED_NEXT }),
      ...(notApplied && { notApplied: { ...notApplied, next: notApplied.editorAsked?.length ? `${NOT_APPLIED_NEXT} ${EDITOR_ASKED_NEXT}` : NOT_APPLIED_NEXT } }),
      ...(unframed.length && { unframedBeside: unframed, next: UNFRAMED_NEXT }),
      ...(loud.length && { soundOverSound: loud, soundOverSoundNext: ADDED_SOUND_NEXT }),
      ...(bare.length && { backgroundShows: bare, backgroundNext: BACKGROUND_NEXT }),
      ...(beneath.length && { pictureBeneath: beneath, pictureBeneathNext: BENEATH_NEXT }),
      ...(edges.length && { edgeStrips: edges.slice(0, 20), edgeStripsNext: EDGE_STRIPS_NEXT }),
      ...(brief.length && { briefPictures: brief.slice(0, 20), briefNext: briefPicturesNext(brief) }),
      ...(moves.length && { moveBeforeSwitch: moves.slice(0, 20), moveBeforeSwitchNext: MOVE_BEFORE_SWITCH_NEXT }),
      ...(returns.length && { returnFraming: returns.slice(0, 20), returnFramingNext: RETURN_FRAMING_NEXT }),
      ...(motion.length && { cameraMotion: motion.slice(0, 20), cameraMotionNext: CAMERA_MOTION_NEXT }),
      ...(graphicEnds.length && { graphicEndsBeforeCut: graphicEnds.slice(0, 20), graphicEndsBeforeCutNext: GRAPHIC_ENDS_BEFORE_CUT_NEXT }),
      ...(graphicReturnHolds.length && { graphicHoldsDuringReturn: graphicReturnHolds.slice(0, 20), graphicHoldsDuringReturnNext: GRAPHIC_HOLDS_DURING_RETURN_NEXT }),
      ...(briefNow?.unread.length && { recordingCutsUnread: briefNow.unread }),
      ...(inserts?.highlights.length && { offTheVoice: inserts.highlights, offTheVoiceNext: LAID_NEXT }),
      ...(inserts && { visualCues: inserts.cues, visualCuesNext: "Transcript around each insert on the saved cut. Compare the crop with the words during and just after it. A hiddenRecording gives the underlying source time for media_frame. A later cut can change these times." }),
      ...(inserts?.checkSpeaker && { clearanceNext: "For visuals meant to sit beside the speaker, compare the shot with and without the overlay during the entrance, hold and exit. If it hides shoulders, hands, mic or face, make room with a smooth camera move timed to the entrance, even at 0:00, or change the layout. Verify the revision. If you cannot see the pictures, say what remains unchecked." }),
      ...(uneven.length && { pictureFromSound: uneven, pictureFromSoundNext: PICTURE_FROM_SOUND_NEXT }),
      ...(stepped.length && { outOfStep: stepped, outOfStepNext: OUT_OF_STEP_NEXT }),
      ...(oneEditNext && { oneEdit: { listed: body.timelineEdits!.length }, oneEditNext }),
      ...(metCut.length && { metCut: metCut.slice(0, 20), ...(metCut.length > 20 && { metCutMore: metCut.length - 20 }), metCutNext: MET_CUT_NEXT }),
      ...(metRecordingCut.length && { metRecordingCut: metRecordingCut.slice(0, 20), ...(metRecordingCut.length > 20 && { metRecordingCutMore: metRecordingCut.length - 20 }),
        metRecordingCutNext: MET_RECORDING_CUT_NEXT }),
      // Named once ahead of the list, as timeline_framing does: among a hundred framings, the few with text under a cover were read past.
      ...(framedNow?.covered.length && { hiddenUnderCover: framedNow.covered.slice(0, 20) }),
      ...(framedNow?.framed.some(f => f.shownBefore?.following || f.shownAfter?.reads) && { offPictureNext: OFF_PICTURE_NEXT }),
      ...(framedNow?.readOff.length && { readOffPicture: framedNow.readOff.slice(0, 20) }),
      ...(framedNow?.framed.length && { framed: framedNow.framed.slice(0, 40), framedNext: FRAMING_REPORT_NEXT, ...(framedNow.unread.length && { framedTextUnread: framedNow.unread }) }),
      ...(insetNow?.content.length && { insetLook: insetNow.insets.map(i => ({ mediaId: i.mediaId, trackId: i.trackId, clips: i.clips,
        crop: i.crop.map(pct1), at: i.at })), insetLookNext: INSET_LOOK_NEXT }),
    };
    const saved = json(explained(result));
    const pictures = [...insetNow?.content ?? [], ...eyesNow, ...snapNow, ...inserts?.pictures ?? []];
    return pictures.length ? { ...saved, content: [...saved.content, ...pictures] } : saved;
  }

  /**
   * The preset inset over the source seconds a camera plays, from where `faces` finds the presenter in a few stretches
   * spread across them. Faces not read in time leave the whole picture, said so: the save doesn't wait on a reading.
   */
  const presetInsetOver = async (project: Project, camera: MediaAsset, from: number, to: number, want?: InsetPresenter): Promise<PresetInset> => {
    if (!(to > from)) return presetInset(project, camera, [], want);
    const wait = waitLeft(25, 20);
    const readings = await Promise.all(insetStretches(from, to).map(s => client.get<FaceReading>(
      `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(camera.id)}/faces?from=${s.from.toFixed(3)}&to=${s.to.toFixed(3)}&wait=${wait}`)
      .catch(withoutOnce(`failed to find the presenter's face in ${camera.id} for the inset`, null))));
    const read = readings.filter((r): r is FaceReading => r !== null);
    const preset = presetInset(project, camera, read, want);
    return read.length || !preset.whole ? preset : { ...preset, whole: "the faces in the camera's picture couldn't be read" };
  };

  /** What a preset inset shows, for the save's result. */
  const presetInsetText = (camera: string, preset: PresetInset, want?: InsetPresenter) => {
    const f = preset.framing;
    const area = `[${[f.cropLeft ?? 0, f.cropTop ?? 0, 1 - (f.cropRight ?? 0), 1 - (f.cropBottom ?? 0)].map(pct1).join(", ")}] percent of its picture`;
    const shown = `${area}, at scale ${f.scale}${f.cornerRadius ? ` with corners rounded ${f.cornerRadius}` : ""}`;
    return preset.whole
      ? `The inset isn't placed on the presenter: ${preset.whole}. It shows ${camera}'s ${shown}. Give framing to set it yourself.`
      : `The inset holds the presenter (${want?.show ?? "shoulders"}) in the ${want?.corner ?? "bottom-right"} corner: ${camera} shows ${shown}, around the face found in ${preset.presenter!.seconds} s of it. Change presenter, or give framing, to set it otherwise.`;
  };

  return {
    explained,
    ripplesOnFrames,
    recordingAreas,
    insideShowAreas,
    lateAreaLine,
    framedOn,
    cutsRead,
    briefOn,
    insetLooks,
    propose,
    presetInsetOver,
    presetInsetText,
  };
}

export type ProposePipeline = ReturnType<typeof createProposePipeline>;
