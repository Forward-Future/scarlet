import { randomUUID } from "node:crypto";
import { z } from "zod/v3";
import {
  boundedRippleOps,
  cutScope,
  DEFAULT_RESULT_CHARS,
  namesOnFrames,
  rippleDrift,
  selectedRange,
  type AgentCapabilities,
  type ProposeChangeRequest,
  type ScarletClient,
  type Task,
} from "@scarlet/shared";
import {
  applyOps,
  audioCrossfadeOps,
  carriesAudio,
  clipsShownAt,
  clock,
  defaultTransitionDuration,
  emptyTimeline,
  expandCutEdits,
  introducedDoubledSound,
  LIMIT_SLACK,
  onFrame,
  pictureSyncOps,
  expandSplitJoins,
  type CutEditPlaced,
  type SplitJoinPlaced,
  type ProposedOp,
  stepPieces,
  timelineDuration,
  timelineToSource,
  Transition,
  TransitionDirection,
  TransitionPackMode,
  TransitionType,
  WritableTimeline,
  type Change,
  type Timeline,
  type TimelineOp,
  type TranscriptWord,
} from "@scarlet/timeline";
import { FULL_TIMELINE_DEFAULTS, fullTimelinePage, round3, summarizeTimelinePage } from "./analysis.js";
import { BriefPicturesInput } from "./brief-pictures.js";
import { joinAudio } from "./dialogue-join.js";
import { clipEditsInput, editReasonInput, includeEvidenceInput, makeIntentInput, reviewGroupInput, skipManualReviewInput, unreadFields } from "./mcp-schema.js";
import { EDGES_IN_SOUND, type MediaSession, type SoundingEdge } from "./media-session.js";
import type { SessionErrorHelpers } from "./media-state.js";
import type { FrameAdjustment, ProposePipeline } from "./propose-pipeline.js";
import { InsetFraming, InsetPresenter, syncPictureOps } from "./sync-layout.js";
import { sourceRangeToTimeline, sourceToTimeline, timelineWords } from "./timeline-perception.js";
import { framingChanges } from "./camera-motion.js";
import { framingWords } from "./visual-cues.js";
import { expandDips, type DipReport } from "./music-dips.js";
import { proposalGrades, videoSources } from "./grade-patch.js";
import { DOUBLED_SOUND, doubledSoundText, FAST_RELEASE, fastReleases, IGNORED_VALUES, ignoredValues, introducedStretchedGraphics, layeredSoundFound, OPS_DOC, STRETCHED_GRAPHIC, stretchedGraphicText, timelineEffectDefaults, unreadOpFields, validateOps } from "./timeline-validation.js";
import { atWordsReport, clipRanges, placeOnWords, type PlacedOnWord } from "./word-placement.js";
import { errorText, formatZodError, json, text, type ToolRegistrar } from "./tool-result.js";
import type { SnappedEdge } from "./framing.js";
import { computeFramingPlan, coversFirst, emptySideShiftNote, findEmptySideShifts, FramingSpecSchema, framingsThatHold } from "./framing-plan.js";
import { saveAskedShot, SaveShotInput, shotReport, ShotUseInput, type LaidShot, type Shots } from "./shots.js";
import { splitJoinEvidence, splitJoinLabel } from "./split-join.js";
import { transitionOps } from "./transition.js";
import { registerMulticamTools } from "./multicam-tools.js";
import { registerTimelineGenerateTools } from "./timeline-generate-tools.js";

/** Times one timeline_at call maps; the rest of a longer list come back to ask for. */
const TIMES_AT_ONCE = 50;

export interface TimelineToolsDeps {
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  task?: Task;
  authoring: Task["context"] | undefined;
  caps: AgentCapabilities;
  session: MediaSession;
  errors: SessionErrorHelpers;
  proposePipeline: ProposePipeline;
  shots: Shots;
  useStagedCut(): Promise<Error | undefined>;
  readApprovedExample(changeId: string): Promise<Change>;
  /** Seconds left for this call, less a margin. */
  waitLeft?(margin: number, most?: number): number;
  writeArtifact?(path: string, data: Uint8Array): Promise<string>;
}

export function registerTimelineTools(deps: TimelineToolsDeps) {
  const { tool, client, projectId, taskId, task, authoring, caps, session, errors, proposePipeline, shots: saved, readApprovedExample, waitLeft } = deps;
  const {
    getProject, getHeader, getTimeline, peekTimeline, cutAnchor, baseTimeline,
    headTimelineOrNull, transcriptWords, measureTimelinesInOrder,
    edgesInSound, edgeInSoundText, planSources,
  } = session;
  const { without, withoutUnlessPreparing, withoutOnce, unavailableOnce } = errors;
  const { ripplesOnFrames, recordingAreas, propose, presetInsetOver, presetInsetText } = proposePipeline;
  const intentInput = makeIntentInput(Boolean(taskId));
  // Two passes over one recording wrote scripts of their own to work out exact times and ops, and could only fill them by
  // reading the whole timeline again after each save: 1.8 million characters in one, 59% of all it was given (2026-12-16).
  const saveTimeline = caps.files && !authoring ? deps.writeArtifact : undefined;

  tool(
    "timeline_get",
    (authoring ? "Read the timeline version approved for the requested skill." : "Read a timeline version (default head).") + ` summary: per track, each clip with id, label, timeline in–out (timecodes and seconds), source range, speed, volume, fades, framing (scale, x, y, rotation, crops), mask, effects and transition in, plus markers. Pass optional from/to (TIMELINE seconds) to read one stretch; long summaries page automatically with a from cursor. full: the Timeline JSON with every clip property (transforms, masks, keyframes, effects, caption styles), taking from/to and paging the same way; ${FULL_TIMELINE_DEFAULTS} Read one stretch in full rather than the whole timeline.${saveTimeline ? " To work out many exact times or ops in a script, give path: full is saved to that file and only its version and clip counts come back." : ""} Clip ids are what ops reference. A media clip lasts (sourceOut - sourceIn) / speed on the timeline.`,
    { version: z.string().optional().describe(authoring ? "Defaults to the approved version" : "Version id; default head"),
      format: z.enum(["summary", "full", "sources", "framing"]).default("summary").describe("sources counts visible cuts and grades by recording and track. framing lists main-picture changes within each recording, zoom ratios, duration (over, zero for a step), and nearby transcript words at each start in timeline seconds. At clip boundaries sourceJump is the signed change in source seconds. Limit start times with from/to and continue from nextFrom. Missing words do not establish silence."),
      from: z.number().finite().nonnegative().optional().describe("Optional start in TIMELINE seconds"),
      to: z.number().finite().positive().optional().describe("Optional exclusive end in TIMELINE seconds"),
      ...(saveTimeline && { path: z.string().trim().min(1).optional().describe("File in the task artifact directory to save full to instead, e.g. timeline.json") }) },
    async (args) => {
      const { version, format, from, to } = args, path = (args as { path?: string }).path;
      if (authoring) {
        if (!authoring.changeId || (version && version !== authoring.version)) throw new Error("This skill reads only the approved timeline version.");
        await readApprovedExample(authoring.changeId);
      }
      if (from !== undefined && to !== undefined && to <= from) throw new Error("to must be greater than from.");
      const tl = await getTimeline(authoring?.version ?? version);
      if (format === "framing") {
        if (path) throw new Error("path saves the full timeline. Omit path to read framing changes.");
        const { project } = await getProject();
        const changes = framingChanges(tl, project.media, project.settings)
          .filter(c => c.at >= (from ?? 0) && c.at < (to ?? Infinity));
        // Limit transcript reads to one page, keeping changes on the same frame together.
        let end = 50;
        while (end < changes.length && changes[end]!.at === changes[end - 1]!.at) end++;
        const page = changes.slice(0, end);
        const speech = await framingWords(tl, page.map(c => c.at), transcriptWords);
        const framings = [];
        let left = (caps.resultChars ?? DEFAULT_RESULT_CHARS) - 180;
        for (const [i, change] of page.entries()) {
          const row = { ...change, words: speech[i] };
          left -= JSON.stringify(row).length + 1;
          // Keep simultaneous changes together so the time cursor never skips a layer.
          if (left < 0 && i && change.at !== page[i - 1]!.at) break;
          framings.push(row);
        }
        return json({ version: tl.version, framings, nextFrom: changes[framings.length]?.at });
      }
      if (path && saveTimeline) {
        const full = fullTimelinePage(tl, { from, to }), saved = JSON.parse(full) as { page?: string; tracks: Array<{ id: string; name?: string; clips: unknown[] }>; markers: unknown[] };
        return json({ path: await saveTimeline(path, Buffer.from(full)), version: tl.version, duration: round3(timelineDuration(tl)), ...(saved.page && { page: saved.page }),
          tracks: saved.tracks.map(({ id, name, clips }) => ({ id, ...(name && { name }), clips: clips.length })), markers: saved.markers.length });
      }
      if (format === "sources") {
        if (from !== undefined || to !== undefined) throw new Error("sources covers the whole timeline. Omit from/to or use summary for a passage.");
        const sources = videoSources(tl);
        const budget = caps.resultChars ?? DEFAULT_RESULT_CHARS;
        const entries = [];
        let used = 240;
        for (const source of sources.sort((a, b) => b.clips - a.clips)) {
          used += JSON.stringify(source).length + 1;
          if (used > budget) break;
          entries.push(source);
        }
        return json({ version: tl.version, duration: timelineDuration(tl), sources: entries,
          ...(entries.length < sources.length && { omitted: sources.length - entries.length, more: "Use summary over a passage for the remaining sources." }) });
      }
      if (format === "full") return text(fullTimelinePage(tl, { from, to, maxChars: caps.resultChars ?? DEFAULT_RESULT_CHARS }));
      const project = await getHeader();
      return text(summarizeTimelinePage(tl, project.project.settings.fps, {
        from,
        to,
        maxChars: caps.resultChars ?? DEFAULT_RESULT_CHARS,
      }));
    },
  );

  tool(
    "timeline_at",
    "Map between timeline and source time so you never compute it by hand. With time (TIMELINE seconds): every clip under that instant with its track and, for media clips, the SOURCE second playing there. With mediaId and sourceTime: every timeline position where that source second plays (none if it was cut). With mediaId and sourceRange: the timeline ranges that play it, split by clip, and the source portions no longer in the edit. times or sourceTimes map a list in one call on one version, each answer in `at`.",
    { time: z.number().min(0).optional().describe("Timeline time, seconds"),
      times: z.array(z.number().min(0)).min(1).optional().describe(`Timeline times, seconds; up to ${TIMES_AT_ONCE} are answered, the rest listed for another call`), mediaId: z.string().optional(),
      sourceTime: z.number().min(0).optional().describe("Source seconds in mediaId"),
      sourceTimes: z.array(z.number().min(0)).min(1).optional().describe(`Source seconds in mediaId; up to ${TIMES_AT_ONCE} are answered, the rest listed for another call`),
      sourceRange: z.object({ start: z.number().min(0), end: z.number().min(0) }).optional().describe("Source seconds in mediaId"),
      version: z.string().optional() },
    async ({ time, times, mediaId, sourceTime, sourceTimes, sourceRange, version }) => {
      const modes = [time, times, sourceTime, sourceTimes, sourceRange].filter(mode => mode !== undefined).length;
      if (modes !== 1) throw new Error("Give exactly one of time, times, sourceTime, sourceTimes or sourceRange.");
      if ((sourceTime !== undefined || sourceTimes || sourceRange) && !mediaId) throw new Error("sourceTime, sourceTimes and sourceRange need the mediaId they belong to.");
      // One read answers a whole list, so every answer is on the same version.
      const tl = await getTimeline(version);
      if (sourceTime !== undefined) return json({ version: tl.version, mediaId, sourceTime, placements: sourceToTimeline(tl, mediaId!, sourceTime) });
      // A long list is answered in part, with the rest to ask for, rather than refused.
      const rest = (list: number[]) => list.length > TIMES_AT_ONCE ? { notAnswered: list.slice(TIMES_AT_ONCE), next: `Ask for notAnswered on version ${tl.version}.` } : {};
      if (sourceTimes) return json({ version: tl.version, mediaId,
        at: sourceTimes.slice(0, TIMES_AT_ONCE).map(s => ({ sourceTime: s, placements: sourceToTimeline(tl, mediaId!, s) })), ...rest(sourceTimes) });
      if (sourceRange) {
        if (sourceRange.end <= sourceRange.start) throw new Error("sourceRange.end must be greater than sourceRange.start.");
        return json({ version: tl.version, mediaId, sourceRange, ...sourceRangeToTimeline(tl, mediaId!, sourceRange.start, sourceRange.end) });
      }
      const under = (t: number) => {
        const clips = clipsShownAt(tl, t).map(({ track, clip }) => ({
          trackId: track.id, trackKind: track.kind, clipId: clip.id, kind: clip.kind, ...(clip.label && { label: clip.label }), timelineIn: clip.timelineIn,
          ...(clip.kind === "media" ? { mediaId: clip.mediaId, sourceIn: clip.sourceIn, sourceOut: clip.sourceOut, sourceTime: round3(timelineToSource(clip, t)) } : {}),
          ...(clip.kind === "caption" ? { text: clip.text } : {}),
        }));
        return { clips, ...(!clips.length && { note: "Nothing plays at that time (a gap)." }) };
      };
      if (times) return json({ version: tl.version, at: times.slice(0, TIMES_AT_ONCE).map(t => ({ time: t, ...under(t) })), ...rest(times) });
      return json({ time, version: tl.version, ...under(time!) });
    },
  );

  /** Where someone speaks on a timeline: the transcribed words of every recording but `except`, as the edit plays them. */
  const speechOn = async (on: Timeline, except: ReadonlySet<string>, readProject: typeof getProject) => {
    const { project } = await readProject();
    const transcripts = new Map<string, TranscriptWord[]>();
    for (const id of new Set(on.tracks.flatMap(t => t.clips.flatMap(c => c.kind === "media" && !except.has(c.mediaId) ? [c.mediaId] : [])))) {
      if (!project.media.some(m => m.id === id && carriesAudio(m))) continue;
      const words = await transcriptWords(id, false).catch(withoutOnce(`failed to read the words of ${id} on the timeline`, null));
      if (words?.length) transcripts.set(id, words);
    }
    return timelineWords(on, transcripts).filter(w => w.end > w.start).map(w => ({ start: w.start, end: w.end }));
  };

  tool(
    "timeline_propose",
    `Save operations on the base version, a replacement timeline, grades, framing or saved shots. Requested edits apply immediately when compatible with the current video. If another edit conflicts, \`notApplied\` gives its location and current version. Suggestions and alternatives wait for review. New audible edges inside sounding words or cutting off sound are refused with the nearby quiet time. Louder synchronized copies of the same audio are refused with both levels unless you set \`layeredSound\`. Returns the change id, state, versions, affected ranges, adjustments and up to 20 diff lines. \`includeEvidence\` adds detailed analysis without changing placement.

${OPS_DOC}`,
    {
      ops: z.array(z.record(z.unknown())).optional().describe("Operations to apply to the current head (see op types)"),
      grades: z.array(z.record(z.unknown())).min(1).max(32).optional().describe("Instead of ops or timeline, save color_analyze variants as [{previewId}] on the version previewed, or [{mediaId, trackId?, grade, replaceGradeIndex?}] for all enabled uses on visible video tracks. clipIds can replace mediaId and trackId. Each clip once. Preserves other effects."),
      timeline: z.record(z.unknown()).optional().describe("Full replacement Timeline JSON (use for initial assemblies); omit when using ops"),
      reviewMoments: z.array(z.object({
        label: z.string().trim().min(1).max(120),
        start: z.number().finite().nonnegative(),
        end: z.number().finite().nonnegative().optional(),
      })).min(1).optional().describe("With requested intent, give just the moments to play in Needs review. Use timeline seconds and a short title for each. Omit end for a point. Saves markers only, with no change to picture or sound."),
      description: z.string().min(1).describe("Short past-tense plain-English summary for the chat of what changed"),
      reason: editReasonInput,
      noteIds: z.array(z.string()).optional().describe("Review note ids this change responds to"),
      fromVersion: z.string().optional().describe("Version the ops apply to. Defaults to the version you last read with timeline_get or timeline_at, or, after a save of yours, to the newest: no read is needed just for its id. Leave it out unless you mean another version."),
      range: z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().positive() }).optional().describe("Only when every op is a rippleDelete across all tracks (no trackIds or pictureLayout): the base version's timeline range of these synchronized removals, local pauses included. Omit it for any other op; timelineEdits marks where those apply."),
      pictureLayout: z.union([z.object({ screenClipId: z.string(), cameraClipId: z.string(),
        presenter: InsetPresenter.optional(),
        framing: InsetFraming.optional(),
      }), z.literal("asPlaced")]).optional()
        .describe("A camera inset over the two clips' overlap, placed on the presenter where `faces` finds one face: `presenter` sets its corner, how much of them shows, its shape, size and rounded corners (bottom right, head and shoulders, a quarter of the video when omitted); `framing` sets the transform outright instead. Omit pictureLayout to use the submitted clip transforms."),
      framing: z.union([FramingSpecSchema, z.array(FramingSpecSchema).min(1).max(20)]).optional()
        .describe("One or more timeline_framing plans ({ mediaId, trackId?, framings, to?, snapToCuts? }) applied after any other changes. A single visual with its supporting camera move can be reviewed and undone together."),
      shots: z.array(ShotUseInput).min(1).max(30).optional()
        .describe("The editor's saved shots to lay, each over its stretch, after any `ops`: the camera and screen framed and moved as the shot has them, its copies and shades added, your pictures put in its place. Laying one where a shot was replaces it"),
      saveShot: SaveShotInput.optional().describe("Keep a finished look in the editor's style, so later videos can start from it exactly. Only when their own words ask to keep or reuse it. Give it with a save or on its own"),
      withoutVisual: z.boolean().optional().describe("Treat a side-shift as independent of a visual added in this save and omit empty-space notices. Allow a saved shot to leave a picture’s place empty."),
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      reviewGroup: reviewGroupInput,
      timelineEdits: clipEditsInput,
      ...(!taskId && { autoApprove: z.boolean().optional().describe("Apply a standalone edit authored directly by the editor") }),
      skipRender: z.boolean().optional().describe("Skip before/after renders (metadata-only changes like markers)"),
      withdraws: z.array(z.string()).max(20).optional().describe("Change ids of this request's own suggestions or alternatives, still waiting for the editor, that this one replaces, such as a draft; they leave the review when this one is saved."),
      layeredSound: z.boolean().optional().describe("The same moment of a recording is meant to play on two clips at once, louder together: the save keeps them and lists each such stretch in `layeredSound`. Leave it out otherwise"),
      briefPictures: BriefPicturesInput,
      includeEvidence: includeEvidenceInput,
    },
    async ({ ops, grades, timeline, reviewMoments, description, reason, noteIds, fromVersion, intent, skipManualReview, reviewGroup, autoApprove, timelineEdits, skipRender, range, pictureLayout, framing, shots, saveShot, withoutVisual, withdraws, layeredSound, briefPictures, includeEvidence }) => {
      const readProject = proposePipeline.projectForSave();
      // Every clip edge the edit makes is measured on its recording, however the edit makes it: a ripple, a clip added
      // or trimmed, a whole new timeline. One pass built its video from added clips, which nothing measured, and began
      // a clip inside the end of an “uh”; the revision the editor then asked for trimmed that join by one frame, into
      // the first sound of the next word, and said the word now played in full (2026-11-12).
      // A second audible copy of the same moment of a recording doubles that sound in the mix. One edit asked to keep the
      // original audio and played it twice as loud, on the video clip and again on A1 (#18). A directly requested edit
      // applies as it's saved, so the model hears of it first; a layering it means it says so with `layeredSound`, and
      // the save keeps it and lists what plays louder. It reads no audio, so it runs before any of the edit's edges are
      // measured and refuses sooner.
      let layered: ReturnType<typeof layeredSoundFound> = [];
      let stretched: ReturnType<typeof introducedStretchedGraphics> = [];
      const checkClips = async (next: Timeline) => {
        const media = await readProject()
          .then(({ project }) => project.media)
          .catch(without("failed to check the edit against project media", null));
        if (!media) return;
        try { stretched = introducedStretchedGraphics(before, next, media); }
        catch (err) { without("failed to check the edit for time-stretched graphics", [])(err); }
        let doubled: ReturnType<typeof introducedDoubledSound> = [];
        try { doubled = introducedDoubledSound(before, next, media); }
        catch (err) { without("failed to check the edit for sound it plays louder", [])(err); }
        if (layeredSound) { layered = layeredSoundFound(doubled); return; }
        if (doubled.length) throw new Error(doubled.slice(0, 6).map(d => doubledSoundText(d, next)).join("; ") +
          `${doubled.length > 6 ? `; and ${doubled.length - 6} more` : ""}. ${DOUBLED_SOUND}`);
      };
      const refuseEdgesInSound = async (base: Timeline | null, next: Timeline) => {
        const inside = await readProject().then(({ project }) => edgesInSound(base, next, project.media)).catch(withoutUnlessPreparing("failed to measure the edit's new clip edges", [] as SoundingEdge[]));
        if (inside.length) throw new Error(inside.slice(0, 12).map(e => edgeInSoundText(e)).join("; ") +
          `${inside.length > 12 ? `; and ${inside.length - 12} more` : ""}. ${EDGES_IN_SOUND}`);
      };
      if (reviewMoments) {
        if (intent !== "requested" || ops || grades || timeline || framing || shots || saveShot || pictureLayout || range || timelineEdits || reviewGroup || withdraws)
          throw new Error("Give reviewMoments with requested intent in a separate save, without edits, grouping or withdrawals.");
        const before = fromVersion ? await peekTimeline(fromVersion) : await baseTimeline();
        const duration = timelineDuration(before);
        if (reviewMoments.some(({ start, end = start }) => start >= duration || end < start || end > duration))
          throw new Error(`Give each moment a start inside the video and an optional end from there through ${duration} seconds.`);
        return propose({ description, reason, intent, noteIds, skipRender: true, autoApprove: !taskId && autoApprove ? true : undefined,
          ops: reviewMoments.map(({ label, start, end }) => ({ op: "addMarker", marker: {
            id: randomUUID(), kind: "agent", time: start, end, text: label, resolved: false,
          } })),
          timelineEdits: reviewMoments.map(({ label, start, end = start }) => ({ label, check: label, range: { start, end } })),
        }, before, [], { readProject, includeEvidence });
      }
      if (grades && (timeline || ops || pictureLayout || range || shots)) throw new Error("Use grades without ops, timeline, shots, pictureLayout or ripple range.");
      if (!ops?.length && !timeline && !framing && !grades && !shots) {
        if (saveShot) return json(await saveAskedShot({ client, projectId, waitLeft }, saveShot));
        throw new Error("Provide either nonempty `ops`, a replacement `timeline`, `grades`, `framing` or `shots`.");
      }
      if (ops && timeline) throw new Error("Provide only one of `ops` or `timeline`.");
      const batch = grades && proposalGrades(session, grades, fromVersion === "head" ? (await peekTimeline("head")).version : fromVersion);
      const version = batch?.version ?? fromVersion;
      const before = version ? await peekTimeline(version) : await headTimelineOrNull();
      if (batch) {
        if (!before) throw new Error("Place footage on the timeline before grading it.");
        ops = batch.expand(before);
      }
      if (range && (typeof pictureLayout === "object" || !before || !ops?.length || ops.some(o => o.op !== "rippleDelete" || o.trackIds)))
        throw new Error("A bounded ripple edit takes only rippleDelete ops across all tracks on the existing timeline.");
      const body: ProposeChangeRequest = { description, reason, noteIds, intent, skipManualReview, reviewGroup, autoApprove: !taskId && autoApprove === true ? true : undefined, skipRender,
        ...(withdraws?.length && { withdraws }) };
      const frameChanges: FrameAdjustment[] = [];
      let cutEdits: CutEditPlaced[] = [];
      let splitJoins: SplitJoinPlaced[] = [];
      const inset = typeof pictureLayout === "object" ? pictureLayout : undefined;
      let insetNote: string | undefined;
      let dips: DipReport[] = [];
      let unread: string[] = [];
      let onWords: PlacedOnWord[] = [];
      let edits = timelineEdits;
      let final: Timeline;
      const framingSnappedEdges: SnappedEdge[] = [];
      const framingNotes: string[] = [];
      const applyBundledFraming = async (cur: Timeline): Promise<{ timeline: Timeline; ops: TimelineOp[] }> => {
        if (!framing) return { timeline: cur, ops: [] };
        const { project } = await readProject();
        const specs = coversFirst(cur, (Array.isArray(framing) ? framing : [framing]).map(asked => {
          const { spec, leftOut } = framingsThatHold(asked, project.settings.fps);
          if (leftOut) framingNotes.push(leftOut);
          return spec;
        }));
        const generated: TimelineOp[] = [];
        let next = cur;
        for (const spec of specs) {
          const { plan } = await computeFramingPlan(
            { client, projectId, recordingAreas, withoutOnce, unavailableOnce },
            next,
            project,
            spec,
            { readText: false, areaWaitSeconds: 5 },
          );
          if (!withoutVisual) {
            const emptyShifts = findEmptySideShifts(next, spec.mediaId, spec.trackId, spec.framings, plan);
            if (emptyShifts.length) framingNotes.push(emptySideShiftNote(spec.mediaId, emptyShifts));
          }
          generated.push(...plan.ops);
          framingSnappedEdges.push(...plan.snappedEdges);
          next = applyOps(next, plan.ops);
        }
        return { timeline: next, ops: generated };
      };
      const laidShots: LaidShot[] = [];
      const layShots = async (cur: Timeline): Promise<{ timeline: Timeline; ops: TimelineOp[] }> => {
        const { project } = await readProject();
        const generated: TimelineOp[] = [], clipIds = (tl: Timeline | null) => tl?.tracks.flatMap(t => t.clips.map(c => c.id)) ?? [], had = new Set(clipIds(before));
        const added = new Set(clipIds(cur).filter(id => !had.has(id)));
        let next = cur;
        for (const use of [...shots ?? []].sort((a, b) => a.from - b.from)) {
          const laid = await saved.lay(next, project, use, { added, ...(withoutVisual && { emptyPlaces: true }) });
          laidShots.push(laid);
          generated.push(...laid.ops);
          next = laid.timeline;
        }
        return { timeline: next, ops: generated };
      };
      /** The inset as given, or the preset on the presenter where no framing was. Roles are checked before faces are read. */
      const insetLayout = async (placed: Timeline): Promise<NonNullable<typeof inset>> => {
        if (inset?.presenter && inset.framing) throw new Error("Give pictureLayout presenter or framing, not both.");
        if (!inset || inset.framing) return inset!;
        const { project } = await readProject();
        syncPictureOps(project, placed, inset);
        const clip = placed.tracks.flatMap(t => t.clips).find(c => c.id === inset.cameraClipId);
        const camera = clip?.kind === "media" ? project.media.find(m => m.id === clip.mediaId) : undefined;
        if (clip?.kind !== "media" || !camera) return inset;
        const preset = await presetInsetOver(project, camera, clip.sourceIn, clip.sourceOut, inset.presenter);
        insetNote = presetInsetText(camera.id, preset, inset.presenter);
        return { ...inset, framing: preset.framing };
      };
      if (!timeline) {
        // A framing-only proposal starts on the pinned version and adds its generated ops below.
        ops ??= [];
        // A grade expands from complete, existing effect lists. Legacy sound effects on the same clips
        // must stay byte-for-byte intact, including controls that were never set.
        const checked = validateOps(ops, { preserveEffects: !!batch });
        if (!checked.ok) return errorText(checked.error);
        unread = unreadOpFields(ops, checked.ops);
        if (checked.ops.some(op => "atWord" in op && op.atWord)) {
          const { project } = await readProject();
          ({ ops: checked.ops, placed: onWords } = await placeOnWords(checked.ops, before ?? emptyTimeline(projectId),
            { fps: project.settings.fps, media: project.media, sources: planSources }));
        }
        const expanded = await expandDips(checked.ops, before ?? emptyTimeline(projectId), (on, except) => speechOn(on, except, readProject), readProject);
        dips = expanded.dips;
        const v: { ops: ProposedOp[] } = { ops: expanded.ops };
        if (before && v.ops.length && (range || (selectedRange(task?.context) && v.ops.every(o => o.op === "rippleDelete" && !o.trackIds)))) {
          const { fps } = (await readProject()).project.settings;
          // The range goes on the frames it was read off, as its removals do. An older engine turns away one that starts even a little before it.
          body.range = cutScope(before, await cutAnchor(before), range && { start: onFrame(range.start, fps, LIMIT_SLACK), end: onFrame(range.end, fps, LIMIT_SLACK) });
          const aligned = boundedRippleOps(v.ops as TimelineOp[], body.range, fps, timelineDuration(before), before);
          const drift = rippleDrift();
          for (const [i, op] of aligned.entries()) {
            const asked = v.ops[i]!;
            if (asked.op !== "rippleDelete") continue;
            const movedBy = round3(drift.place(asked).start - asked.start);
            drift.removed(asked, op);
            if (Math.abs(op.start - asked.start) > 1e-6 || Math.abs(op.end - asked.end) > 1e-6)
              frameChanges.push({ asked: [asked.start, asked.end], removed: [op.start, op.end], ...(movedBy && { movedBy }) });
          }
          v.ops = aligned;
        } else v.ops = await ripplesOnFrames(v.ops, before, frameChanges, readProject);
        const onFrames = v.ops;
        // Expand restoreCut / adjustCut ops into synced multi-track TimelineOps before splitJoin expansion.
        if (v.ops.some(o => o.op === "restoreCut" || o.op === "adjustCut")) {
          if (!before) throw new Error("restoreCut and adjustCut need a timeline with the cut on it.");
          const { project } = await readProject();
          ({ ops: v.ops, edits: cutEdits } = expandCutEdits(before, project.media, project.settings.fps, v.ops));
          if (!timelineEdits?.length && cutEdits.length === ops.length) {
            body.timelineEdits = cutEdits.map(e => ({
              label: e.restored ? `Restored cut at ${clock(e.at)}` : `Adjusted cut at ${clock(e.at)}`,
              range: { start: round3(e.range.start), end: round3(e.range.end) },
              reason,
            }));
          }
        }
        // An edit that names its clips has its range once they are laid.
        const named = namesOnFrames(timelineEdits?.flatMap(edit => edit.range ? [{ ...edit, range: edit.range }] : []) ?? [], expanded.ops, onFrames, cutEdits);
        edits = timelineEdits?.map(edit => edit.range ? named.shift()! : edit);
        // A splitJoin step becomes the clip ops that move the sound, worked out where it falls among the others.
        if (v.ops.some(o => o.op === "splitJoin")) {
          if (!before) throw new Error("A splitJoin needs a timeline with the join on it.");
          const { project } = await readProject();
          ({ ops: v.ops, joins: splitJoins } = expandSplitJoins(before, project.media, project.settings.fps, v.ops, ops.flatMap((o, i) => o.op === "splitJoin" ? [i] : [])));
          if (!timelineEdits?.length && splitJoins.length === ops.length) body.timelineEdits = splitJoins.map(j => ({
            label: splitJoinLabel(j),
            range: { start: Math.min(j.at, j.at + j.shift), end: Math.max(j.at, j.at + j.shift) },
            reason,
          }));
        }
        body.ops = v.ops as TimelineOp[];
        // Dry-run against the pinned base before deriving the picture from the synchronized clips.
        const pieces = stepPieces(), placed = pieces.apply(before ?? emptyTimeline(projectId), body.ops);
        await checkClips(placed);
        // Dialogue removed here skips the edge placement and checks of dialogue_apply_cuts. Three removals on one pass
        // came this way, and an edge inside a sounding word is the clipped word the editor sends back. Each all-track
        // ripple is measured on the timeline it applies to, in order.
        if (before && body.ops.some(o => o.op === "rippleDelete" && !o.trackIds)) {
          const { project } = await readProject();
          // Each ripple's timeline is laid first, so every edge is read at once, and each check below still sees just the
          // pages it would have had measured in turn. An op that can't be laid fails where the loop would have reached it.
          const laid = new Map<number, Timeline>();
          let unlaid: { at: number; error: unknown } | undefined;
          let on = before;
          for (const [i, op] of body.ops.entries()) {
            if (op.op === "rippleDelete" && !op.trackIds && op.end > op.start) laid.set(i, on);
            try { on = applyOps(on, [op]); } catch (error) { unlaid = { at: i, error }; break; }
          }
          const measured = measureTimelinesInOrder([...laid].map(([i, tl]) => {
            const op = body.ops![i] as Extract<TimelineOp, { op: "rippleDelete" }>;
            return { tl, times: [op.start, op.end] };
          }), project.media);
          // Every refused edge is named at once: named one at a time, a pass made six calls to learn of six edges (2026-11-15).
          const split: string[] = [];
          // Each removal goes by its place among the steps given. Those written out for the others come between them here.
          const given = ops.flatMap((o, i) => o.op === "rippleDelete" ? [i] : []);
          for (const [i, op] of body.ops.entries()) {
            const laidOn = laid.get(i), step = op.op === "rippleDelete" ? given.shift() : undefined;
            if (laidOn && op.op === "rippleDelete") {
              // Only a measured word split refuses the edit. A recording with nothing to measure goes ahead as asked; one
              // still being prepared is measured when the model calls again.
              const inside = await measured.next()
                .then(pages => joinAudio(laidOn, project, op, pages, { onTimeline: true }).filter(e => e.sound === "sound" && e.transcriptSplitsWord))
                .catch(withoutUnlessPreparing(`failed to measure the edges of ripple ${step}`, []));
              // Where the recording is quiet either side, in the timeline seconds the op is given in, and the levels: named
              // only the word, a pass measured the edge again with its own scripts before each new try (2026-11-23).
              const quiet = (e: (typeof inside)[number]) => {
                const at = [e.quietBeforeOnTimeline, e.quietAfterOnTimeline].filter((q): q is number => q !== undefined).map(q => `${q.toFixed(2)} s`);
                return (at.length ? ` (the recording is quiet at ${at.join(" and at ")})` : "") + (e.levels ? ` [dBFS in 20 ms steps: ${e.levels}]` : "");
              };
              split.push(...inside.map(e => `ops[${step}] ${e.edge} at ${(e.edge === "start" ? op.start : op.end).toFixed(2)} s falls inside “${e.transcriptSplitsWord}”, which is sounding there${quiet(e)}`));
            }
            if (unlaid?.at === i) throw unlaid.error;
          }
          if (split.length) throw new Error(split.join("; ") +
            ". Nothing was saved. Remove dialogue with dialogue_apply_cuts, where a word reference puts each edge in the recording's silence, or move the edge onto quiet (dialogue_check_join measures it).");
        }
        await refuseEdgesInSound(before, placed);
        let cur = placed;
        if (inset) {
          const insetOps = syncPictureOps((await readProject()).project, cur, await insetLayout(cur));
          body.ops = [...body.ops, ...insetOps];
          cur = applyOps(cur, insetOps);
        }
        const steps = body.ops, written: TimelineOp[] = [];
        if (shots) {
          const laid = await layShots(cur);
          written.push(...laid.ops);
          body.ops = [...steps, ...written];
          cur = laid.timeline;
          // One shot with one picture is one decision: rejecting it takes the camera move and the shade with the card.
          const pictures = laidShots.length === 1 ? laidShots[0]!.layers.filter(l => l.plays === "picture").at(-1) : undefined;
          if (pictures?.clipIds.length === 1 && !framing) body.framedVisualId = pictures.clipIds[0];
          if (!timelineEdits?.length && !ops.length && !framing) body.timelineEdits = laidShots.map(l => ({ label: l.name, range: { start: round3(l.from), end: round3(l.to) }, reason }));
        }
        if (framing) {
          if (!before || before.version === "draft") throw new Error("There is no saved timeline to frame yet.");
          const framed = await applyBundledFraming(cur);
          // The caller supplied the move as part of the placement. Retain that relationship
          // before flattening the plan into ordinary timeline ops. An independent zoom, a
          // mixed save or several visuals sharing a move has no single owner.
          const placements = body.ops.filter(op => op.op === "addClip");
          const visual = placements.length === 1 ? placements[0] : undefined;
          if (!withoutVisual && visual?.clip.kind === "media" && framed.ops.length &&
              cur.tracks.some(t => t.id === visual.trackId && t.kind === "video") &&
              body.ops.every(op => op === visual || (op.op === "addTrack" && !op.track.clips.length) ||
                (op.op === "updateClip" && op.clipId === visual.clip.id))) {
            body.framedVisualId = visual.clip.id;
          }
          written.push(...framed.ops);
          cur = framed.timeline;
        }
        // A shot or a camera move can name a piece one of these steps made, which has that id only in the dry run: the step is given it.
        body.ops = [...(pieces.named(steps, written) ?? steps) as TimelineOp[], ...written];
        final = cur;
      } else {
        const parsed = WritableTimeline.safeParse({ ...timeline, projectId, version: (timeline as { version?: string })?.version ?? "draft" });
        if (!parsed.success) {
          return errorText(`Invalid timeline:\n${formatZodError(parsed.error)}`);
        }
        parsed.data = timelineEffectDefaults(parsed.data, before);
        body.timeline = parsed.data;
        unread = unreadFields(timeline, parsed.data, "timeline");
        await checkClips(parsed.data);
        await refuseEdgesInSound(before, parsed.data);
        if (inset) body.timeline = applyOps(parsed.data, syncPictureOps((await readProject()).project, parsed.data, await insetLayout(parsed.data)));
        if (shots) body.timeline = (await layShots(body.timeline)).timeline;
        if (framing) body.timeline = (await applyBundledFraming(body.timeline)).timeline;
        final = body.timeline;
      }
      if (edits && !body.timelineEdits) body.timelineEdits = clipRanges(edits, final);
      const { result, change, notApplied } = await proposePipeline.proposeWithChange(body, before, frameChanges, { briefPictures, includeEvidence, laid: final, readProject });
      if (notApplied) return result;
      const fast = fastReleases(ops ?? timeline);
      // A grade's ops are Scarlet's own, with the effects the clips had.
      const ignored = batch ? [] : [...new Set(ignoredValues(ops ?? timeline).map(row => JSON.stringify(row)))];
      // What an effect or a mask doesn't read is in `ignored`, with where it goes instead.
      const unknown = unread.filter(field => !/(?:^|[ .])(?:mask|(?:audioEffects|effects)\[\])\./.test(field));
      const notes = [insetNote, ...framingNotes,
        stretched.length ? stretched.slice(0, 6).map(stretchedGraphicText).join("; ") +
          `${stretched.length > 6 ? `; and ${stretched.length - 6} more` : ""}. ${STRETCHED_GRAPHIC}` : undefined,
        unknown.length ? `Not used, since Scarlet has no such field: ${unknown.join(", ")}.` : undefined, fast.length ? `${FAST_RELEASE}: ${JSON.stringify(fast)}` : undefined,
        ignored.length ? `${IGNORED_VALUES}: [${ignored.join(",")}]` : undefined,
        laidShots.length && !result.isError ? `shots: ${JSON.stringify(laidShots.map(shotReport))}` : undefined,
        onWords.length ? `atWords: ${JSON.stringify(atWordsReport(onWords, final))}` : undefined,
        dips.length ? `musicDips: ${JSON.stringify(dips)}` : undefined,
        framingSnappedEdges.length ? `framingSnappedEdges: ${JSON.stringify(framingSnappedEdges)}` : undefined,
        cutEdits.length ? `cutEdits: ${JSON.stringify(cutEdits.map(e => ({ op: e.op, at: round3(e.at), shift: round3(e.shift), ...(e.restored && { restored: true }), range: { start: round3(e.range.start), end: round3(e.range.end) } })))}` : undefined,
        layered.length ? `layeredSound (copies of one moment playing together, louder than the edit started): ${JSON.stringify(layered)}` : undefined].filter((n): n is string => !!n);
      // Each split join as it will play: when each voice comes in and goes out, and the words it brings in or drops.
      if (includeEvidence && splitJoins.length) {
        const said = new Map<string, TranscriptWord[] | null>();
        for (const mediaId of new Set(splitJoins.flatMap(j => [j.left.mediaId, j.right.mediaId])))
          said.set(mediaId, await transcriptWords(mediaId, false).catch(withoutOnce(`failed to read the words of ${mediaId} beside a split join`, null)));
        notes.push(`Split joins: ${JSON.stringify(splitJoinEvidence(final, splitJoins, id => said.get(id)))}`);
      }
      if (notes.length && before && before.version !== "draft" && change.fromVersion !== before.version)
        notes.unshift(`The following notes refer to the submitted edit on ${before.version}. The saved ranges above reflect the merged video.`);
      if (saveShot && !result.isError) {
        notes.push(JSON.stringify(change.state === "approved" ? await saveAskedShot({ client, projectId, waitLeft }, saveShot, change.toVersion)
          : { shotNotSaved: "This save isn't in the video yet. Save the shot once it is." }));
      }
      return notes.length ? { ...result, content: [...result.content, ...notes.map(text => ({ type: "text" as const, text }))] } : result;
    },
  );

  tool(
    "edit_flag",
    "Flag an edit already in the video, this request's or an earlier one's, for a doubt the editor must settle by looking or listening. The request lists that edit as needing them and shows check on its card until they keep, revise or undo it. Give range for the section they should inspect, even when you identify the edit explicitly with changeId and spot: for a normal clip or graphic where the doubt applies to the whole edit (such as text size, layout, or footage choice), give the entire edit's range; only narrow range to a few seconds when calling out a brief moment inside a much longer section (such as a minute-long clip or whole-video pass). The card shows that section's times on the video as it is then and plays it, so leave times out of check. With range alone on the current version, the applied edit matching that range is flagged and alsoThere names any others; to flag a short passage inside a much longer edit, pass changeId and spot explicitly. playsElsewhere says the edit you named isn't in the range you gave, and which edits of its change are. For an edit you are saving now, give check in timeline_propose's timelineEdits instead. For a decision about the footage itself, flag the edit that put it on screen. If no edit covers the spot, use a todo marker (addMarker in timeline_propose) only for a choice, file or permission you need from the editor. Fix problems you can resolve yourself. Set withdraw with changeId and spot, and no check, to take back the doubts this run raised about that edit once a later save of yours settled them.",
    {
      check: z.string().trim().min(1).max(120).optional().describe("A few words naming the doubt the editor must settle, as the edit's card shows it, without times. Required unless withdraw is set"),
      withdraw: z.literal(true).optional().describe("Take back this run's doubts about the edit named by changeId and spot"),
      range: z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().nonnegative() }).optional()
        .describe("The section to inspect in timeline seconds: the whole edit's range for a normal clip or graphic, or only the specific few seconds when calling out a brief moment inside a much longer section (such as a minute-long clip). Set start equal to end for one moment."),
      version: z.string().min(1).optional().describe("The timeline version range refers to. Defaults to the version last read, or the current version if none was read. A range without an edit ID must be on the current version."),
      changeId: z.string().min(1).optional().describe("The change that made the edit, as change_get lists it. Give spot with it."),
      spot: z.number().int().nonnegative().optional().describe("Zero-based index of the edit in that change"),
    },
    async ({ check, withdraw, range, version, changeId, spot }) => {
      if ((changeId === undefined) !== (spot === undefined)) throw new Error("Give changeId and spot together.");
      if (withdraw) {
        if (changeId === undefined) throw new Error("Give changeId and spot with withdraw.");
        return json(await client.flagEdit(projectId, { withdraw, changeId, spot, taskId }));
      }
      if (!check) throw new Error("Give check, or withdraw with changeId and spot.");
      if (!changeId && !range) throw new Error("Give range or changeId with spot.");
      if (version && !range) throw new Error("Give range with version.");
      return json(await client.flagEdit(projectId, { check, range, version: range ? version ?? session.lastTimeline?.version : undefined,
        changeId, spot, taskId }));
    },
  );

  tool(
    "timeline_crossfade_audio",
    "Propose centered audio-only crossfades between touching dialogue clips on the same audible track. Pass the clip ids on either side of each join. The total overlap is `duration`, two project frames when omitted; your skill says which. Uses real source handles and preserves picture timing and manual fades. All joins form one proposal.",
    {
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      reviewGroup: reviewGroupInput,
      joins: z.array(z.object({ leftClipId: z.string(), rightClipId: z.string() })).min(1),
      duration: z.number().finite().positive().optional().describe("Total overlap in seconds"),
      description: z.string().min(1).default("Smooth the selected dialogue joins"),
      reason: editReasonInput,
      includeEvidence: includeEvidenceInput,
      noteIds: z.array(z.string()).optional(),
    },
    async ({ intent, skipManualReview, reviewGroup, joins, duration, description, reason, noteIds, includeEvidence }) => {
      const readProject = proposePipeline.projectForSave();
      const { project } = await readProject();
      const before = await baseTimeline();
      const ops = audioCrossfadeOps(before, project.media, joins, duration ?? 2 / project.settings.fps);
      return propose({ intent, skipManualReview, reviewGroup, ops, description, reason, noteIds }, before, [], { includeEvidence, readProject });
    },
  );

  tool(
    "timeline_transition",
    "Put a transition on joins between clips on a video track, or take it off (none). A transition is how the picture moves from one clip to the next, centred on the join. Built-in types: dissolve (0.5 s), dip (through a colour, 0.6 s), push / swipe (0.4 s), slide (0.4 s), whip / whip pan (fast push with directional motion blur, 0.3 s), zoom / smooth zoom (optical zoom punch with radial blur and mirrored edges, direction in/out, 0.4 s), blur / blur dissolve (soft Gaussian defocus ramp, 0.4 s), light / light leak (warm organic exposure bloom, 0.5 s), burn / film burn (amber-red analog flash sweep, 0.5 s), wipe / diagonal wipe (angled feathered reveal, 0.4 s), spin / whip spin (rotational whip with motion blur, direction left/right, 0.35 s), or pack (an imported custom video transition pack, named by packId or packName). The sound at the join is not changed. Find a join by the clip it leads into (clipId) or by its time on the track (at, timeline seconds; the bottom video track unless trackId). Most transitions use footage either side of the join (dip, light, burn, and alpha/screen packs also work without spare handles); if handles are shorter than half its length on a side it runs shorter, and with none it stays a straight cut: the result says what each join got. All joins form one proposal.",
    {
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      reviewGroup: reviewGroupInput,
      joins: z.array(z.object({ clipId: z.string().optional(), at: z.number().finite().nonnegative().optional(), trackId: z.string().optional() })).min(1),
      type: TransitionType.optional(),
      duration: z.number().finite().positive().max(10).optional().describe("Seconds, centred on the join; each type's own length when omitted. Your skill says which."),
      direction: TransitionDirection.optional().describe("push, slide, whip, wipe: left/right/up/down; spin: left/right; zoom: in/out. Left, or in for zoom, when omitted; your skill says which"),
      color: z.string().optional().describe("dip: the colour it passes through, black when omitted; your skill says which"),
      packId: z.string().optional().describe("pack: id of an imported transition pack"),
      packName: z.string().optional().describe("pack: name of an imported transition pack (resolved automatically if packId is omitted)"),
      packMode: TransitionPackMode.optional().describe("pack: optional compositing override (alpha, luma, or screen)"),
      none: z.boolean().optional().describe("Take the transition off: the join is a straight cut again"),
      description: z.string().min(1).default("Transition between clips"),
      reason: editReasonInput,
      includeEvidence: includeEvidenceInput,
      noteIds: z.array(z.string()).optional(),
    },
    async ({ intent, skipManualReview, reviewGroup, joins, type, duration, direction, color, packId, packName, packMode, none, description, reason, noteIds, includeEvidence }) => {
      const readProject = proposePipeline.projectForSave();
      const { project } = await readProject();
      const before = await baseTimeline();
      let style: Transition | null = null;
      if (!none) {
        let resolvedType = type;
        let resolvedPackId = packId;
        let resolvedPackName = packName;
        let resolvedPackMode = packMode;
        let resolvedDuration = duration;
        if (resolvedType === "pack" || resolvedPackId || resolvedPackName) {
          resolvedType = "pack";
          const { packs } = await client.transitions();
          const needle = (resolvedPackId ?? resolvedPackName ?? "").trim().toLowerCase();
          const match = packs.find(p => p.id === resolvedPackId)
            ?? packs.find(p => p.name.trim().toLowerCase() === needle)
            ?? (needle ? packs.find(p => p.name.trim().toLowerCase().includes(needle)) : undefined);
          if (!match) {
            const avail = packs.length ? ` Available imported packs: ${packs.map(p => `${p.name} (${p.id})`).join(", ")}.` : " No transition packs have been imported yet.";
            throw new Error(`No imported transition pack matches “${resolvedPackName ?? resolvedPackId ?? ""}”.${avail}`);
          }
          resolvedPackId = match.id;
          resolvedPackName = match.name;
          resolvedPackMode = resolvedPackMode ?? match.mode;
          resolvedDuration = resolvedDuration ?? match.duration;
        }
        if (!resolvedType) throw new Error("Give the transition's type (or an imported pack name/id).");
        const defaultDir = resolvedType === "zoom" ? "in" : "left";
        style = Transition.parse({
          type: resolvedType,
          duration: resolvedDuration ?? defaultTransitionDuration(resolvedType),
          direction: direction ?? defaultDir,
          ...(color && { color }),
          ...(resolvedPackId && { packId: resolvedPackId }),
          ...(resolvedPackName && { packName: resolvedPackName }),
          ...(resolvedPackMode && { packMode: resolvedPackMode }),
        });
      }
      const { ops, report } = transitionOps(before, project.media, project.settings.fps, joins, style);
      const { result, notApplied } = await proposePipeline.proposeWithChange({ intent, skipManualReview, reviewGroup, ops, description, reason, noteIds }, before, [], { includeEvidence, readProject });
      if (notApplied) return result;
      return { ...result, content: [...result.content, { type: "text" as const, text: `Joins:\n${report.join("\n")}` }] };
    },
  );

  tool(
    "timeline_picture_sync",
    "Put a video's picture in time with its own sound, all through the edit: lip_sync measures how far off they are. Its sound stays where it is, so cuts placed by ear and recordings synced to it by sound stay as they are; its picture plays from `soundLeads` seconds later in the recording (earlier when negative), so a mouth moves with the words. `soundLeads` is set, not added: every clip of the video that plays beside its own sound is put that far from it whatever it was before, so a second call replaces the first and 0 puts the picture back as recorded. A clip that played its own sound hands it to the dialogue track below its own and goes silent, so its picture can move. A clip with none of its own sound beside it moves by the whole amount. Where the recording's picture runs out, a clip is shortened: the result lists each clip moved and any picture lost. One proposal.",
    {
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      mediaId: z.string().describe("The video whose picture to move"),
      soundLeads: z.number().finite().min(-5).max(5).describe("Seconds the recording's sound comes before its picture, as lip_sync gives it: positive moves the picture later in the recording"),
      description: z.string().min(1).default("Put the picture in time with its sound").describe("Short past-tense summary for the chat (no decimal seconds)"),
      reason: editReasonInput,
      includeEvidence: includeEvidenceInput,
      noteIds: z.array(z.string()).optional(),
    },
    async ({ intent, skipManualReview, mediaId, soundLeads, description, reason, noteIds, includeEvidence }) => {
      const readProject = proposePipeline.projectForSave();
      const { project } = await readProject();
      const before = await baseTimeline();
      const { ops, report } = pictureSyncOps(before, project.media, mediaId, soundLeads);
      if (!ops.length) return text(`Nothing to change: every clip of ${mediaId} already plays its picture ${soundLeads} s after its sound.`);
      const { result, notApplied } = await proposePipeline.proposeWithChange({ intent, skipManualReview, ops, description, reason, noteIds }, before, [], { includeEvidence, readProject });
      if (notApplied) return result;
      const lines = [
        `Moved the picture of ${report.moved.length} clip${report.moved.length === 1 ? "" : "s"}${report.unchanged ? ` (${report.unchanged} already there)` : ""}.`,
        ...(report.soundMoved.length ? [`${report.soundMoved.length} clip${report.soundMoved.length === 1 ? "" : "s"} handed their sound to a dialogue track: ${report.soundMoved.join(", ")}.`] : []),
        ...(report.pictureOnly.length ? [`No sound of the recording plays beside ${report.pictureOnly.join(", ")}: moved by the whole ${soundLeads} s.`] : []),
        ...report.shortened.map(s => `${s.clipId} lost ${s.seconds.toFixed(3)} s of picture at ${s.at.toFixed(3)} s: the recording's picture runs out there.`),
      ];
      return { ...result, content: [...result.content, { type: "text" as const, text: lines.join("\n") }] };
    },
  );

  tool(
    "version_create",
    "Create a new independent mix of the project (such as a clip, vertical short, or alternate cut) starting from the current timeline or a chosen timeline version, without switching the editor away from the mix they are viewing. Each mix gets its own timeline, aspect ratio, chat, and edits list while sharing all footage, transcripts, and style guides. Pass `instruction` to start an independent Scarlet edit run on the new mix asynchronously (runs in parallel with other mixes; the editor sees a live Editing badge in the Mixes menu). When `instruction` is passed, this tool returns immediately while the new mix is still being edited and NOT ready yet — even if its head changes mid-run, its run may still be checking audio/frames and polishing edits. Do not wait for, poll `project_get` for, or inspect the new mix from this run (its own run builds and verifies it), and never tell the editor it is ready or finished; say it is still being built in Mixes. Pass `skills` to load specific installed skills by name for that mix's run, and `message` for the short chat heading shown when the editor opens that mix.",
    {
      name: z.string().trim().min(1).max(80).describe("Unique plain-English mix name shown in the Mixes menu (e.g. 'Clip 1 - Hot take on agents')"),
      aspect: z.enum(["16:9", "9:16", "1:1", "4:5"]).optional().describe("Video shape for the new mix (e.g. '16:9' for horizontal or '9:16' for vertical). Defaults to the source mix's shape."),
      fromVersion: z.string().min(1).optional().describe("Timeline version id to branch from; defaults to the current mix's head."),
      instruction: z.string().trim().min(1).max(16000).optional().describe("Complete, self-contained edit brief to run automatically on the new mix. Include exact timestamps/words, framing guidance, and caption/style instructions; the new mix's run does not see this chat."),
      message: z.string().trim().min(1).max(400).optional().describe("Short plain-English request heading shown in the new mix's chat (defaults to instruction)."),
      skills: z.array(z.string().trim().min(1).max(80)).max(8).optional().describe("Optional skill names to activate on the new mix's run (from the available skills list)."),
    },
    async ({ name, aspect, fromVersion, instruction, message, skills }) => {
      const res = await client.createBranch(projectId, {
        name,
        ...(fromVersion && { from: fromVersion }),
        ...(aspect && { settings: { aspect } }),
        ...(instruction && { task: { instruction, ...(message && { message }), ...(skills?.length && { skills }) } }),
      });
      return json({
        version: res.branch.name,
        head: res.branch.head,
        settings: res.branch.settings,
        ...(res.task && {
          taskId: res.task.id,
          taskState: res.task.state,
          editing: true,
          note: "Edit run started asynchronously on this mix — it is still being edited in the background and is not ready yet. Do not poll or inspect it from this run; tell the editor it is building in Mixes.",
        }),
      });
    },
  );

  registerTimelineGenerateTools(deps);
  registerMulticamTools(deps);
}
