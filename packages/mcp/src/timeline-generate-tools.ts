/**
 * The timeline tools whose ops Scarlet works out itself from what it measured: timeline_framing (a zoom or move on an
 * area of a recording), timeline_first_cut (an assembly from the transcript) and captions_generate (captions from the
 * words heard).
 */
import { z } from "zod/v3";
import {
  ScarletApiError,
  selectedRange,
  type AgentCapabilities,
  type ProposeChangeRequest,
  type ScarletClient,
  type Task,
  type ActiveStyleGuide,
} from "@scarlet/shared";
import {
  applyOps,
  CaptionStyle,
  captionsFromWords,
  carriesAudio,
  clipEnd,
  newId,
  timelineDuration,
  timelineFromKeepRanges,
  trackDuration,
  Transform,
  type CaptionClip,
  type MediaClip,
  type Timeline,
  type TimelineOp,
  type Track,
  type TranscriptWord,
} from "@scarlet/timeline";
import {
  audibleMediaClips,
  captionSourceClips,
  captionWordMapper,
  dedupeWords,
  pct1,
  round2,
  round3,
} from "./analysis.js";
import { BriefPicturesInput, type RecordingCut } from "./brief-pictures.js";
import { CAMERA_MOTION_NEXT, newCameraMotions } from "./camera-motion.js";
import { framingWords } from "./visual-cues.js";
import { parseSubRip } from "./subrip.js";
import { firstCutRanges, KeepsNeedRevision, type FirstCutKeep } from "./first-cut-ranges.js";
import { cornerOf, CORNERS, coverOnText, frameShown, boxInCorner, type Box } from "./framing.js";
import { computeFramingPlan, emptySideShiftNote, findEmptySideShifts, FramingSpecSchema, framingsThatHold } from "./framing-plan.js";
import { ShowAreaError } from "./show-area.js";
import { moveCrossesScreenChange } from "./framing-report.js";
import {
  editReasonInput,
  includeEvidenceInput,
  makeIntentInput,
  paceInput,
  reviewGroupInput,
  skipManualReviewInput,
  timelineEditsInput,
} from "./mcp-schema.js";
import type { MediaSession, SoundingEdge } from "./media-session.js";
import { requireMediaAsset, type SessionErrorHelpers } from "./media-state.js";
import type { ProposePipeline } from "./propose-pipeline.js";
import { InsetFraming, InsetPresenter } from "./sync-layout.js";
import { json, noteUnmeasured, type ToolRegistrar, type ToolResult } from "./tool-result.js";

/** Pictures of framings one call returns. */
const FRAMING_PICTURES = 12;

export interface TimelineGenerateToolsDeps {
  tool: ToolRegistrar;
  client: ScarletClient;
  projectId: string;
  taskId?: string;
  task?: Task;
  caps: AgentCapabilities;
  session: MediaSession;
  errors: SessionErrorHelpers;
  proposePipeline: ProposePipeline;
  useStagedCut(): Promise<Error | undefined>;
}

/** What a refused first cut is answered with: 121 keeps were sent again whole for nine of them, three times (2026-12-19). */
const FIX_NEXT = "Send the corrected ones alone in `fix`, by number: every other keep stands as sent.";

export function registerTimelineGenerateTools(deps: TimelineGenerateToolsDeps) {
  const { tool, client, projectId, taskId, task, caps, session, errors, proposePipeline, useStagedCut } = deps;
  const { getProject, peekTimeline, baseTimeline, headTimelineOrNull, transcriptWords, edgesInSound, edgeInSoundText, planSources, edgeWaitMs } = session;
  const { withoutUnlessPreparing, withoutOnce, unavailableOnce } = errors;
  const { recordingAreas, propose, presetInsetOver, presetInsetText } = proposePipeline;
  const intentInput = makeIntentInput(Boolean(taskId));

  /** The framings this run has saved and that are in the video: a later one over the same stretch takes the earlier one's place in the editor's list. */
  let framed: Array<{ changeId: string; mediaId: string; trackId?: string; reviewGroup?: string; from: number; to: number }> = [];
  tool(
    "timeline_framing",
    "Frame part of a recording over a stretch of timeline. On a screen recording, call screen_area before saving to read its recorded viewable area and keep every show box inside it: a show box that reaches past the saved area is refused (passing within does not widen it), and never widen an existing area without confirming with the editor. Each show box is in source percentages. The frame fits it in the whole video or the chosen region, moves over the requested duration and holds through the next framing or to. Clips outside the stretch retain their framing. A later save covering the same stretch in this request and review group revises the earlier framing unless you supply timelineEdits. " +
      "Use preview to inspect without saving or includeEvidence for details with the save. Both report frame and region in percent, zoom, source pixels per output pixel, hold times, hidden areas, covers, screen changes, available text measurements and nearby transcript words with start and end in timeline seconds at each framing start" +
      (caps.images ? `, with up to ${FRAMING_PICTURES} pictures of settled frames per call.` : "."),
    {
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      reviewGroup: reviewGroupInput,
      ...FramingSpecSchema.shape,
      preview: z.boolean().optional().describe("Inspect the planned frames and measurements without saving"),
      includeEvidence: includeEvidenceInput,
      withoutVisual: z.boolean().optional().describe("Omit notices about stretches with no other visual beside an off-center subject"),
      ...(caps.images && { picturesFrom: z.number().int().nonnegative().optional().describe("First framing to picture, numbered from zero. Requests evidence.") }),
      description: z.string().min(1).default("Framed the picture on what is being shown").describe("One short sentence for the chat about what the editor will see"),
      reason: editReasonInput,
      timelineEdits: timelineEditsInput,
      noteIds: z.array(z.string()).optional(),
      fromVersion: z.string().optional().describe("Version the framing applies to. Defaults to the version you last read, or, after a save of yours, to the newest. Leave it out unless you mean another version."),
      briefPictures: BriefPicturesInput,
    },
    async ({ intent, skipManualReview, reviewGroup, mediaId, trackId, framings: asked, to, snapToCuts, preview, includeEvidence, withoutVisual, description, reason, timelineEdits, noteIds, fromVersion, briefPictures, ...rest }) => {
      const picturesFrom = (rest as { picturesFrom?: number }).picturesFrom ?? 0;
      const detailed = !!(preview || includeEvidence || "picturesFrom" in rest);
      const readProject = proposePipeline.projectForSave();
      const { project } = await readProject();
      const { spec: { framings }, leftOut } = framingsThatHold({ mediaId, trackId, framings: asked, to, snapToCuts }, project.settings.fps);
      const before = fromVersion ? await peekTimeline(fromVersion) : await baseTimeline();
      if (before.version === "draft") throw new Error("There is no saved timeline to frame yet.");
      const fraction = (box: readonly number[]) => box.map(n => n / 100) as Box;
      const percent = (box: readonly number[]) => box.map(pct1);
      const { plan, lines, noneClear } = await computeFramingPlan(
        { client, projectId, recordingAreas, withoutOnce, unavailableOnce },
        before,
        project,
        { mediaId, trackId, framings, to, snapToCuts },
        { readText: detailed, areaWaitSeconds: 5 },
      );
      const laid = applyOps(before, plan.ops);
      const stretch = plan.range, firstAt = stretch.start;
      // One edit for the stretch, in the model's own words, unless it listed its own. A run looks at a framing once it
      // is saved and frames the stretch again: 16 saves for 11 demos on one run (2026-11-16), each a row in the editor's
      // list. A save over a stretch an earlier one of this run framed revises that row.
      // Only revise a framing in this same decision. Two independent ones can cover the exact same stretch.
      const earlier = !taskId ? [] : framed.filter(f => f.reviewGroup === reviewGroup && f.mediaId === mediaId && f.trackId === trackId && stretch.start <= f.from + 0.05 && stretch.end >= f.to - 0.05)
        .sort((a, b) => (b.to - b.from) - (a.to - a.from));
      const edits = timelineEdits ?? (stretch.end > stretch.start
        ? [{ label: description.slice(0, 180), range: stretch, reason, ...(earlier.length && { replaces: { changeId: earlier[0]!.changeId, spot: 0 } }) }] : undefined);
      const save = (timelineEdits: ProposeChangeRequest["timelineEdits"]) => proposePipeline.proposeWithChange(
        { intent, skipManualReview, reviewGroup, ops: plan.ops, description, reason, noteIds, timelineEdits },
        before, [], { briefPictures, includeEvidence: detailed, laid, readProject }).catch(error => {
          if (!(error instanceof ShowAreaError)) throw error;
          // A tall window may not fit the requested region. Return the existing preview measurement
          // only where it also fits the bounds actually checked at save time.
          const options = plan.frames.flatMap(({ at, settles, insideWithin }) => {
            if (!insideWithin) return [];
            const frame = percent(insideWithin.frame) as Box;
            const fits = error.outside.some(o => o.mediaId === mediaId && o.from <= settles && settles < o.to &&
              frame[0] >= o.area[0]! && frame[1] >= o.area[1]! && frame[2] <= o.area[2]! && frame[3] <= o.area[3]!);
            return fits ? [{ at, frame, hidden: Math.round(insideWithin.hidden * 100) }] : [];
          });
          if (!options.length) throw error;
          throw new Error(error.message + "\nAlternative settled frames in source percent (hidden = % of requested subject cropped or covered, no change applied): " +
            JSON.stringify(options.slice(0, 12)), { cause: error });
        });
      // An earlier framing the editor has since undone, or another request changed, is no longer this run's to revise: the framing is saved as its own edit.
      const outcome = preview ? undefined : await save(edits).catch(error => {
        if (!(error instanceof ScarletApiError && error.code === "invalid_replacement") || timelineEdits) throw error;
        return save(edits?.map(({ replaces: _replaces, ...edit }) => edit));
      });
      if (outcome?.notApplied) return outcome.result;
      const saved = outcome?.result, change = outcome?.change;
      const savedVersion = change?.toVersion;
      const merged = !!change && change.fromVersion !== before.version;
      if (change?.state === "approved" && !timelineEdits) {
        const range = change.timelineEdits?.[0]?.range ?? (merged ? undefined : stretch);
        framed = framed.filter(f => f !== earlier[0]);
        if (range) framed.push({ changeId: change.id, mediaId, trackId, reviewGroup, from: range.start, to: range.end });
      }
      // A newer edit can change which pictures sit beside this one. Keep requested placement adjustments
      // on their original clock and use only the pipeline's saved-version measurements in that case.
      const empty = withoutVisual || merged ? [] : findEmptySideShifts(before, mediaId, trackId, framings, plan);
      const adjustments = {
        ...(leftOut && { leftOut }),
        ...(plan.snappedEdges.length && { snappedEdges: plan.snappedEdges }),
        ...(empty.length && { emptySideShift: emptySideShiftNote(mediaId, empty) }),
      };
      if (saved && (!detailed || merged)) {
        const insets = framings.flatMap((f, i) => {
          if (f.inset !== "clear") return [];
          const cover = plan.frames[i]?.covers[0];
          return [{ index: i, inset: cover && cornerOf(cover), ...(!lines[i] && { textUnread: true }), ...(noneClear.has(i) && { noCornerClearOfText: true }) }];
        });
        const obscured = merged ? [] : plan.frames.flatMap(f => f.hidden >= 0.005 && !f.notOnPicture
          ? [{ at: f.at, hiddenPercent: Math.round(f.hidden * 100) }] : []);
        if (!obscured.length && !insets.length && !Object.keys(adjustments).length && !detailed) return saved;
        return { ...saved, content: [...saved.content, ...json({ mediaId, ...(merged && { plannedOn: before.version }),
          ...(merged && detailed && { skipped: "The timeline changed during the save. The original plan's frame times may have moved." }),
          ...adjustments, ...(insets.length && { insets }),
          ...(obscured.length && { croppedOrCovered: obscured.slice(0, 12), more: Math.max(0, obscured.length - 12) }) }).content] };
      }
      // Only a preview or an explicit request for evidence needs the frame-by-frame report.
      const mediaRun = laid.tracks
        .filter(t => t.kind === "video" && !t.hidden && (!trackId || t.id === trackId))
        .flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId))
        .sort((a, b) => a.timelineIn - b.timelineIn);
      const previewCameraMotion = preview ? newCameraMotions(before, laid, project.media, project.settings) : [];
      const hasMoves = plan.frames.some(f => f.arrives === "move");
      const mediaAsset = project.media.find(m => m.id === mediaId);
      const mediaSize = { width: mediaAsset?.width || project.settings.width, height: mediaAsset?.height || project.settings.height };
      const cuts = hasMoves && mediaRun.length ? await (async () => {
        const srcMin = Math.max(0, Math.floor(Math.min(...mediaRun.map(c => c.sourceIn))) - 1);
        const srcMax = Math.ceil(Math.max(...mediaRun.map(c => c.sourceOut))) + 1;
        try {
          const read = await client.get<{ done: boolean; cuts: RecordingCut[] }>(
            `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/picture-cuts?from=${srcMin}&to=${srcMax}&wait=2`);
          return read.cuts;
        } catch (err) { unavailableOnce(`failed to read where ${mediaId} cuts for framing`, err); return undefined; }
      })() : undefined;
      const beforeClip = before.tracks
        .filter(t => t.kind === "video" && !t.hidden && (!trackId || t.id === trackId))
        .flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId))
        .find(c => c.timelineIn <= firstAt + 1e-6 && firstAt < clipEnd(c) - 1e-6);
      const initialFrame = beforeClip ? frameShown(beforeClip, Math.max(0, firstAt - beforeClip.timelineIn), mediaSize, project.settings) : null;
      const speech = await framingWords(laid, plan.frames.map(f => f.at), transcriptWords).catch(withoutOnce("the words at framing changes", undefined));
      const report = plan.frames.map((f, i) => {
        const show = fraction(framings[i]!.show);
        const region = f.region ?? [0, 0, 1, 1] as Box;
        const rw = region[2] - region[0], rh = region[3] - region[1];
        const coversInReg: Box[] = f.region
          ? f.covers.map(([l, t, r, b]): Box => [(l - region[0]) / rw, (t - region[1]) / rh, (r - region[0]) / rw, (b - region[1]) / rh])
          : f.covers;
        const [, ft, , fb] = f.frame, fh = fb - ft;
        const inside = (box: readonly number[], x: number, y: number) => x >= box[0]! && x <= box[2]! && y >= box[1]! && y <= box[3]!;
        const spans = lines[i]?.map(s => ({ ...s, x: (s.box[0] + s.box[2]) / 2, y: (s.box[1] + s.box[3]) / 2 }));
        const shown = spans?.filter(s => inside(show, s.x, s.y));
        const heights = shown?.map(s => Math.round((s.box[3] - s.box[1]) / fh * rh * project.settings.height)).sort((a, b) => a - b);
        const under = spans?.filter(s => coverOnText(f.frame, coversInReg, [s]));
        // The corners the covers could sit in with no line of the frame's text under them.
        const clear = !under?.length ? undefined : CORNERS.filter(corner => !coverOnText(f.frame, f.covers.map(c => boxInCorner(c, corner)), spans!));
        const prevFrame = i ? plan.frames[i - 1]!.frame : initialFrame;
        const screenHit = f.arrives === "move" && prevFrame && cuts
          ? moveCrossesScreenChange(mediaRun, f.at, f.settles, prevFrame, f.frame, { cuts }) : undefined;
        return {
          at: f.at, ...(speech?.[i]?.length && { words: speech[i] }), ...(f.region && { region: percent(f.region) }), arrives: f.arrives, settles: f.settles, holds: f.holds, frame: percent(f.frame), zoom: round2(f.zoom), sourcePixels: round2(f.sourcePixels),
          ...(screenHit && { screenChanged: true as const, screenChangeAt: screenHit.at }),
          ...(f.hidden >= 0.005 && { hidden: Math.round(f.hidden * 100) }),
          ...(f.wider && { wider: Math.round(f.wider * 100) }),
          ...(f.beyondWithin && { beyondWithin: Object.fromEntries(Object.entries(f.beyondWithin).map(([side, share]) => [side, Math.round(share * 100)])) }),
          ...(f.insideWithin && { insideWithin: { frame: percent(f.insideWithin.frame), hidden: Math.round(f.insideWithin.hidden * 100) } }),
          ...(f.covers.length && { covers: f.covers.map(percent) }),
          ...(framings[i]!.inset && f.covers.length && { inset: cornerOf(f.covers[0]!) }),
          ...(noneClear.has(i) && { noCornerClearOfText: true }),
          ...(f.notOnPicture && { notOnPicture: true }),
          ...(heights && { text: heights.length
            ? { lines: heights.length, smallest: heights[0], usual: heights[Math.floor(heights.length / 2)],
              ...(under?.length && { underCover: under.slice(0, 5).map(s => s.text.slice(0, 60)), ...(under.length > 5 && { underCoverMore: under.length - 5 }), cornersClearOfText: clear }) }
            : { lines: 0 } }),
        };
      });

      const unread = plan.frames.filter((f, i) => !f.notOnPicture && !lines[i]).length;
      const covered = report.flatMap((f, i) => typeof f.text === "object" && "underCover" in f.text && f.text.underCover ? [i] : []);
      const acrossChange = report.flatMap((f, i) => "screenChanged" in f && f.screenChanged ? [i] : []);
      const content: ToolResult["content"] = [...(saved?.content ?? []),
        { type: "text", text: JSON.stringify(proposePipeline.explained({ ...(preview && { preview: true, saved: false }), mediaId, clips: plan.clips, ...(plan.insetClips && { insetClips: plan.insetClips }),
          ...adjustments,
          // Named once ahead of the list: among a hundred framings, the few with text under a cover or a glide across a screen change were read past.
          ...(covered.length && { textUnderCover: covered }),
          ...(acrossChange.length && { movesAcrossScreenChange: acrossChange }),
          ...(previewCameraMotion.length && { cameraMotion: previewCameraMotion.slice(0, 20), cameraMotionNext: CAMERA_MOTION_NEXT }),
          video: `${project.settings.width}x${project.settings.height}`, framings: report,
          ...(unread && { textUnread: `The recording's text at ${unread} of these frames isn't read yet. It is being read now: a later call, or a preview, reports it${plan.frames.some((f, i) => !f.notOnPicture && !lines[i] && f.covers.length) ? ", and can place one that has a picture over it a little wider, clear of the lines it finds" : ""}.` }) })) }];
      if (caps.images && !saved?.isError) {
        const view = savedVersion ? { version: savedVersion, branch: session.targetMix()?.name }
          : { version: before.version, branch: session.targetMix()?.name, ops: plan.ops as Array<Record<string, unknown>> };
        const shown = plan.frames.map((f, index) => ({ f, index })).slice(picturesFrom, picturesFrom + FRAMING_PICTURES);
        // The picture a moment after the frame settles, and before it gives way to the next.
        const times = shown.map(({ f }) => f.settles + Math.min(0.1, f.holds / 2));
        const shownIndices = new Set(shown.map(s => s.index));
        const fps = project.settings.fps > 0 ? project.settings.fps : 30;
        const frameSec = 1 / fps;
        const totalDur = timelineDuration(before);
        const MAX_SNAP_LOOKS = 6;
        const candidateSnaps = picturesFrom === 0
          ? plan.snappedEdges
          : plan.snappedEdges.filter(s => s.what === "to" ? picturesFrom + shown.length >= plan.frames.length : shownIndices.has(s.what));
        const seenSnap = new Set<number>();
        const uniqueSnaps = candidateSnaps.filter(s => {
          const key = Math.round(s.snappedTo * 1000);
          if (seenSnap.has(key)) return false;
          seenSnap.add(key);
          return true;
        });
        const picturedSnaps = uniqueSnaps.slice(0, MAX_SNAP_LOOKS);
        // For each snapped boundary, also show the last frame before the cut and exact frame 0 at the cut
        // (offset +0.25 frame inside frame 0 so 4-decimal rounding never floors back to the previous frame even at 60–120 fps).
        const snapSlots: Array<{ time: number; label: string }> = [];
        for (const s of picturedSnaps) {
          const name = s.what === "to" ? "`to`" : `framings[${s.what}]`;
          if (s.snappedTo >= frameSec) {
            snapSlots.push({
              time: +Math.max(0, s.snappedTo - frameSec * 0.5).toFixed(4),
              label: `snapped ${name} (asked ${s.asked} s -> ${s.edge} cut ${s.snappedTo} s) — frame before cut:`,
            });
          }
          if (s.snappedTo < totalDur - 1e-3) {
            snapSlots.push({
              time: +Math.min(totalDur - 1e-4, s.snappedTo + frameSec * 0.25).toFixed(4),
              label: `snapped ${name} — first frame at ${s.edge} cut (${s.snappedTo} s):`,
            });
          }
        }
        try {
          const [{ pictures }, snapGot] = await Promise.all([
            shown.length ? client.timelinePictures(projectId, { ...view, times }) : Promise.resolve({ pictures: [] }),
            snapSlots.length ? client.timelinePictures(projectId, { ...view, times: snapSlots.map(b => b.time) }) : Promise.resolve({ pictures: [] }),
          ]);
          pictures.forEach((picture, n) => content.push(
            { type: "text", text: `framings[${shown[n]!.index}] at ${picture.time.toFixed(2)} s, as the video plays it:` },
            { type: "image", mimeType: "image/jpeg", data: picture.jpeg }));
          snapGot.pictures.forEach((picture, n) => content.push(
            { type: "text", text: snapSlots[n]!.label },
            { type: "image", mimeType: "image/jpeg", data: picture.jpeg }));
          if (uniqueSnaps.length > MAX_SNAP_LOOKS) {
            const rest = uniqueSnaps.slice(MAX_SNAP_LOOKS).map(s => `${s.snappedTo} s`).join(", ");
            content.push({ type: "text", text: `${uniqueSnaps.length - MAX_SNAP_LOOKS} more snapped cuts not pictured above (${rest}).` });
          }
          const next = picturesFrom + shown.length;
          if (next < plan.frames.length) content.push({ type: "text", text: `Pictures of framings ${picturesFrom}–${next - 1}. picturesFrom ${next} with preview shows the next ${Math.min(FRAMING_PICTURES, plan.frames.length - next)}.` });
        } catch (error) {
          noteUnmeasured("pictures of the framed video", error);
        }
      }
      return { content };
    },
  );

  // What the last refused first cut asked, so its correction sends only the keeps that change.
  let refusedCut: { keep: FirstCutKeep[]; rest: object; mediaId: string; version?: string; description?: string; reason?: string } | undefined;
  let cutAttempt = 0;
  /** What a keep still has to say, or nothing. */
  const keepNeeds = (r: FirstCutKeep) => (r.fromWord ?? r.start) === undefined ? "where it starts (fromWord or start)" : (r.toWord ?? r.end) === undefined ? "where it ends (toWord or end)" : undefined;
  const KeepInput = z.object({
    fromWord: z.number().int().nonnegative().optional(), toWord: z.number().int().nonnegative().optional(),
    start: z.number().finite().nonnegative().optional(), end: z.number().finite().nonnegative().optional(), label: z.string().optional(),
  });

  tool(
    "timeline_first_cut",
    "Replace the timeline with SOURCE keeps (for assembly, syncing, or reordering; on an assembled recording, cut dialogue with dialogue_apply_cuts instead). For dialogue, {fromWord,toWord} keeps those inclusive transcript_get word indices and places their edges in measured quiet. Split adjacent words into separate keeps to tighten their pause to `leave`. For picture, reordered or repeated jumps, edges bordering a seconds-only piece, or a boundary that needs review, supply exact source seconds as start/end on the affected keeps. {start,end} alone keeps an exact passage. The first and last source words keep the recording head and tail unless you give those handles. With synced A1 audio or audible layer sound, word indices belong to the recording that is heard. `layer` adds a second recording of the same event (a camera beside a screen capture) on a video track above V1, in sync at the offset audio_sync measured with mediaId as the reference: each keep range plays the same moment of both, wherever the layer has footage, as an inset placed on the presenter where `faces` finds one face: `presenter` sets its corner, how much of them it shows, its shape, size and rounded corners (bottom right, head and shoulders, a quarter of the video when omitted), or `framing` sets its transform outright. One recording is heard: mediaId's, or the layer's with `sound`. `audioMediaId` places a separate audio recording on A1 with the same ranges and mutes the video clips; use it only when it shares mediaId's timebase. `crossfade` adds that many seconds of audio fade in/out on each clip. For centered audio joins, leave crossfade unset. After the assembly is applied, timeline_get returns its clip IDs for timeline_crossfade_audio, which keeps this assembly separately reviewable. Each keep edge is measured on the recording that is heard: one that would leave a piece of a sound playing moves onto the quiet that ends it, 0.12 s away at most, and comes back in `movedEdges`; at the opening and end of the video a sounding edge moves to nearby quiet when possible. Other edges inside sounding words save nothing and are named with what was measured.",
    {
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      mediaId: z.string().describe("Video (or audio-only) media to cut from"),
      keep: z.array(KeepInput).min(1).optional()
        .describe("Ordered keeps from the same source, each with where it starts (fromWord, start) and where it ends (toWord, end). start/end on an indexed keep fix just those source handles. Whenever a word-indexed keep repeats, moves backward, or borders a seconds-only {start,end} piece, give exact source end/start on the bordering keeps' touching edges too."),
      fix: z.array(KeepInput.extend({ keep: z.number().int().nonnegative().describe("Which keep of the refused call, from 0") })).min(1).optional()
        .describe("After a refusal, in place of `keep`: only the keeps that change, each whole. Use the same recordings and version. Other keeps and omitted settings stand."),
      layer: z.object({
        mediaId: z.string().describe("The second video recording"),
        offset: z.number().finite().describe("Seconds it starts after mediaId (negative = earlier): audio_sync's offset with mediaId as referenceId"),
        sound: z.boolean().optional().describe("Hear this recording instead of mediaId's"),
        presenter: InsetPresenter.optional().describe("Where the inset sits and how it holds the presenter. Your skill says which"),
        framing: InsetFraming.optional().describe("Scale and center-relative x/y of its picture, with optional crop and cornerRadius, in place of the inset placed on the presenter"),
      }).optional().describe("A second simultaneous recording, inset above the first"),
      audioMediaId: z.string().optional().describe("Separate audio recording synced to the video (same source timebase)"),
      crossfade: z.number().min(0).max(2).optional().describe("Audio fade in/out per clip, seconds"),
      pace: paceInput,
      leave: z.number().finite().min(0.05).max(10).optional().describe("Seconds the pause between two adjacent keeps still plays, word to word, as the editor hears it. Omitted: pace's after and before together."),
      description: z.string().min(1).optional().describe("Short plain-English past-tense summary of what you placed on the timeline. Only `fix` can leave it out"),
      reason: editReasonInput,
      noteIds: z.array(z.string()).optional(),
    },
    async ({ intent, skipManualReview, mediaId, keep: given, fix, description: summary, reason: why, noteIds, ...set }) => {
      if (!given === !fix) throw new Error("Give the keeps in `keep`, or in `fix` the ones that change in a first cut that was refused.");
      const was = fix && refusedCut;
      if (fix && !was) throw new Error("No first cut was refused in this run, so there is nothing to fix. Give every keep in `keep`.");
      const beyond = was && fix.find(f => f.keep >= was.keep.length);
      if (beyond) throw new Error(`The refused first cut has keeps 0–${was.keep.length - 1}, not ${beyond.keep}. To add or take out a keep, give them all in \`keep\`.`);
      const changed = new Map(fix?.map(({ keep: at, ...r }) => [at, r]));
      if (fix && changed.size !== fix.length) throw new Error("Give each corrected keep just once.");
      const keep: FirstCutKeep[] = given ?? was!.keep.map((r, i) => changed.get(i) ?? r);
      const settings: typeof set = { ...was?.rest, ...Object.fromEntries(Object.entries(set).filter(([, v]) => v !== undefined)) };
      const { layer, audioMediaId, crossfade, pace, leave } = settings;
      if (was) {
        const prev = was.rest as typeof set;
        if (mediaId !== was.mediaId || audioMediaId !== prev.audioMediaId || layer?.mediaId !== prev.layer?.mediaId ||
            !!layer?.sound !== !!prev.layer?.sound || layer?.offset !== prev.layer?.offset)
          throw new Error("To change recordings or sync, send all keeps again.");
      }
      // A correction is only valid on the version whose edges the model submitted.
      const attempt = ++cutAttempt;
      const detail = !was && session.lastTimeline ? { ...await getProject(), timeline: session.lastTimeline } : await client.workspace(projectId);
      const before = detail.timeline ?? await headTimelineOrNull();
      if (attempt !== cutAttempt) throw new Error("A newer first cut replaced this attempt.");
      if (was && was.version !== before?.version) throw new Error("The edit changed. Read the current version and send all keeps again.");
      const description = summary ?? was?.description, reason = why ?? was?.reason;
      const asked = { keep, rest: settings, version: before?.version, mediaId, description, reason };
      // A fix can also fail for something other than its keeps, such as sound still being read. Its keeps stand for the
      // next one, so the rest isn't sent again.
      refusedCut = was ? asked : undefined;
      const refuse = (message: string): never => {
        if (attempt === cutAttempt) refusedCut = asked;
        throw new Error(message + " " + FIX_NEXT);
      };
      if (!description) return refuse("Give a description: one short sentence on what you placed on the timeline. Nothing was saved.");
      const unsaid = keep.flatMap((r, i) => { const needs = keepNeeds(r); return needs ? [`keep[${i}] doesn't say ${needs}.`] : []; });
      if (unsaid.length) refuse(`${unsaid.join("\n")}\nNothing was saved.`);
      const media = requireMediaAsset(detail.project, mediaId);
      const audio = audioMediaId ? requireMediaAsset(detail.project, audioMediaId, "Audio media") : media;
      const second = layer ? requireMediaAsset(detail.project, layer.mediaId, "Layer media") : undefined;
      if (layer && second) {
        if (second.kind !== "video" || second.id === mediaId) throw new Error("The layer is a second video recording, not mediaId itself or a sound recording. A separate sound recording goes in audioMediaId.");
        if (!second.duration) throw new Error(`The length of ${layer.mediaId} isn't known yet, so it can't be placed in sync. Try again once it has been read.`);
        if (layer.sound && audioMediaId) throw new Error("Choose one sound: the layer's (sound) or the separate recording (audioMediaId).");
        if (layer.presenter && layer.framing) throw new Error("Give the layer presenter or framing, not both.");
      }
      const anchor = task?.context;
      if (before?.tracks.some(t => t.clips.length) && selectedRange(anchor))
        throw new Error("A whole-timeline replacement exceeds the scoped selection. Submit the local removals on the existing timeline.");
      const indexed = keep.some(r => r.fromWord !== undefined || r.toWord !== undefined);
      const staged = indexed && await useStagedCut();
      if (staged) throw staged;
      const indexedLayer = layer?.sound && second && indexed;
      const offset = indexedLayer ? layer!.offset : 0;
      const handles = offset ? keep.map(r => ({
        ...r, start: r.start === undefined ? undefined : r.start - offset,
        end: r.end === undefined ? undefined : r.end - offset,
      })) : keep;
      // Keeps that don't play as asked are said together with the edges in sound below, in one refusal.
      let revise = undefined as KeepsNeedRevision | undefined;
      const placed = await firstCutRanges(handles, projectId, indexedLayer ? second! : audio, { ...planSources, pace }, leave).catch(err => {
        if (!(err instanceof KeepsNeedRevision)) throw err;
        if (!err.buildable) return refuse(err.message);
        revise = err;
        return { ranges: err.ranges, evidence: [] as string[] };
      });
      const ranges = offset ? placed.ranges.map(r => ({ ...r, start: r.start + offset, end: r.end + offset })) : placed.ranges;
      // The heard layer can run past mediaId at either end (a camera started before the screen recording), and its head
      // and tail handles go with it. V1 plays mediaId, so such a keep starts and ends where mediaId has footage.
      const trimmed: string[] = [];
      if (offset) ranges.forEach((r, i) => {
        const start = Math.max(0, r.start), end = media.duration === undefined ? r.end : Math.min(media.duration, r.end);
        if (start > r.start) trimmed.push(`keep[${i}] starts where ${mediaId} begins, leaving out ${round3(start - r.start)} s of ${layer!.mediaId} before it`);
        if (end < r.end) trimmed.push(`keep[${i}] ends where ${mediaId} ends, leaving out ${round3(r.end - end)} s of ${layer!.mediaId} after it`);
        r.start = start; r.end = end;
      });
      // A keep that runs on past the recording plays to its end: ten runs in ten were sent back for a rounded length (to 2026-12-14).
      if (media.duration !== undefined) ranges.forEach((r, i) => {
        if (r.end <= media.duration! + 0.01 || r.start >= media.duration!) return;
        trimmed.push(`keep[${i}] ends at ${round3(media.duration!)} s, where the recording does`);
        r.end = media.duration!;
      });
      const placement = placed.evidence;
      if (anchor?.mediaId && anchor.time !== undefined && anchor.end !== undefined &&
          (mediaId !== anchor.mediaId || ranges.some(r => r.start < anchor.time! || r.end > anchor.end!)))
        throw new Error("Keep ranges must be inside the selected source passage.");
      const problems: string[] = [];
      ranges.forEach((r, i) => {
        if (r.end <= r.start) problems.push(`keep[${i}]: end (${round3(r.end)}) must be greater than start (${round3(r.start)})`);
        if (media.duration !== undefined && r.end > media.duration + 0.01) {
          problems.push(`keep[${i}]: start ${round3(r.start)} is past the recording's end at ${round3(media.duration)} s`);
        }
      });
      if (revise && problems.length) refuse(`${revise.message}\nNothing was saved.`);
      if (problems.length) refuse(`Invalid keep ranges:\n${problems.map(p => `- ${p}`).join("\n")}`);
      // The layer plays the source seconds of the keeps, `offset` later in its own recording.
      const preset = layer && second && !layer.framing ? await presetInsetOver(detail.project, second,
        Math.max(0, Math.min(...ranges.map(r => r.start)) - layer.offset), Math.min(second.duration!, Math.max(...ranges.map(r => r.end)) - layer.offset), layer.presenter) : undefined;
      const build = () => timelineFromKeepRanges(projectId, mediaId, ranges, { audioMediaId, crossfade,
        layer: layer && second ? { mediaId: second.id, offset: layer.offset, duration: second.duration!, sound: layer.sound,
          transform: Transform.parse(layer.framing ?? preset!.framing) } : undefined });
      // Check the audible picture and audio edges of the assembled timeline, including the edges supplied in seconds. One that
      // leaves a piece of a sound playing goes onto the quiet that ends the piece, a fragment's length away at most,
      // and is reported. One inside a sounding word is the model's to move: which side of the word it meant is its call.
      const movedEdges: Array<{ keep: number; edge: "start" | "end"; from: number; to: number; evidence: string }> = [];
      const measure = (timeline: Timeline) => edgesInSound(null, timeline, detail.project.media).catch(withoutUnlessPreparing("failed to measure the first cut's edges", [] as SoundingEdge[]));
      /** Which keep range a clip of the built timeline plays: they lie end to end in the order given. */
      const rangeOf = (timeline: Timeline, clipId: string) => {
        const clip = timeline.tracks.flatMap(t => t.clips).find(c => c.id === clipId);
        let cursor = 0;
        for (const [i, r] of ranges.entries()) {
          if (clip && clip.timelineIn >= cursor - 1e-6 && clip.timelineIn < cursor + (r.end - r.start) - 1e-6) return i;
          cursor += r.end - r.start;
        }
        return -1;
      };
      let tl = build();
      let sounding = await measure(tl);
      if (sounding.some(e => e.fragment)) {
        // Each edge's keep is found before any range moves: the ranges place the clips of the timeline as built.
        const keeps = sounding.map(e => e.fragment ? rangeOf(tl, e.clipId) : -1);
        for (const [n, e] of sounding.entries()) {
          const i = keeps[n]!, r = ranges[i];
          if (!r || !e.fragment) continue;
          const edge = e.side === "in" ? "start" : "end", to = round3(r[edge] + e.fragment.quietAt - e.source);
          if (e.side === "in" ? to >= r.end - .05 : to <= r.start + .05) continue;
          movedEdges.push({ keep: i, edge, from: r[edge], to, evidence: `${Math.round(e.fragment.seconds * 1000)} ms of ${e.word ? `“${e.word}”` : "a sound the transcript has no word for"} played at ${e.fragment.db} dBFS; quiet there is ${e.fragment.quietDb} dBFS` });
          r[edge] = to;
        }
        tl = build();
        sounding = await measure(tl);
      }
      // Nothing plays before the video's first edge or after its last, so one inside a sound goes to the nearest quiet
      // the recording has, and is reported. A camera that ran before the screen recording put the start of nearly every
      // whole-recording first cut inside a mouse click: 25 of 28 refusals here were that one edge (to 2026-12-14).
      const outer = new Map<"start" | "end", { to: number; evidence: string }>();
      for (const e of sounding) {
        const i = rangeOf(tl, e.clipId), r = ranges[i], edge = e.side === "in" ? "start" as const : "end" as const;
        if (!r || outer.has(edge) || i !== (edge === "start" ? 0 : ranges.length - 1)) continue;
        const [quiet] = [e.wholeAt, e.withoutAt].flatMap(at => at === undefined ? [] : [round3(r[edge] + at - e.source)])
          .filter(at => at >= 0 && at <= (media.duration ?? Infinity) && (edge === "start" ? at < r.end - .05 : at > r.start + .05))
          .sort((a, b) => Math.abs(a - r[edge]) - Math.abs(b - r[edge]));
        if (quiet !== undefined) outer.set(edge, { to: quiet, evidence: `the video ${edge === "start" ? "began" : "ended"} inside ${e.word ? `“${e.word}”` : "a sound"}; the recording is quiet there` });
      }
      if (outer.size) {
        for (const [edge, { to, evidence }] of outer) {
          const i = edge === "start" ? 0 : ranges.length - 1;
          movedEdges.push({ keep: i, edge, from: ranges[i]![edge], to, evidence });
          ranges[i]![edge] = to;
        }
        tl = build();
        sounding = await measure(tl);
      }
      // An edge nothing placed is already named with why, and where it stands meanwhile isn't an edge to move.
      const misplaced = sounding.filter(e => !revise?.unplaced.has(`${rangeOf(tl, e.clipId)}.${e.side === "in" ? "start" : "end"}`));
      const inSound = misplaced.length ? misplaced.slice(0, 12).map(e => {
        const i = rangeOf(tl, e.clipId);
        return edgeInSoundText(e, i < 0 ? `clip ${e.clipId}` : `keep[${i}]`);
      }).join("; ") + `${misplaced.length > 12 ? `; and ${misplaced.length - 12} more` : ""}. Nothing was saved. Move each edge onto quiet: source seconds here are those of the recording that is heard.` : "";
      if (revise) refuse(`${revise.message}\n${inSound || "Nothing was saved."}`);
      if (inSound) refuse(inSound);
      if (attempt !== cutAttempt) throw new Error("A newer first cut replaced this attempt.");
      const result = await propose({ intent, skipManualReview, timeline: tl, firstCut: true, description, reason, noteIds }, before);
      if (refusedCut === asked) refusedCut = undefined;
      const total = ranges.reduce((acc, r) => acc + (r.end - r.start), 0);
      // What the layer covers is evidence: a wrong offset or a short recording shows here, before anything is cut.
      const inset = tl.tracks.find(t => t.id === "v2")?.clips ?? [];
      const covered = inset.reduce((acc, c) => acc + (c.kind === "media" ? c.sourceOut - c.sourceIn : 0), 0);
      return {
        ...result,
        content: [
          { type: "text", text: `First edit: ${ranges.length} clip(s), ${total.toFixed(2)} s total${media.duration ? ` from ${media.duration.toFixed(2)} s of source` : ""}.` +
            (layer ? ` Layer ${layer.mediaId}: ${covered.toFixed(2)} s of the ${total.toFixed(2)} s inset on V2 in ${inset.length} clip(s)${total - covered > 0.01 ? `; it has no footage for the other ${(total - covered).toFixed(2)} s, where ${mediaId} plays alone` : ""}.` : "") },
          ...(preset ? [{ type: "text" as const, text: presetInsetText(second!.id, preset, layer?.presenter) }] : []),
          ...(trimmed.length ? [{ type: "text" as const, text: `Kept to ${mediaId}'s footage: ${trimmed.join("; ")}.` }] : []),
          ...(movedEdges.length ? [{ type: "text" as const, text: JSON.stringify({ movedEdges }) }] : []),
          ...(placement.length ? [{ type: "text" as const, text: placement.join("\n") }] : []),
          ...result.content,
        ],
      };
    },
  );

  /** The style whose saved caption look goes on: the one asked for, or the first of the request's styles that has one. */
  const captionGuide = async (asked: string | undefined, style: object | undefined) => {
    const active = (await client.activeStyleGuides?.({ projectId, taskId }).catch(withoutOnce("failed to read the active style guides for captions", { styleGuides: [] })))?.styleGuides ?? [];
    const styled = active.filter(g => g.captionStyle && Object.keys(g.captionStyle).length > 0);
    let guide: Pick<ActiveStyleGuide, "id" | "name" | "captionStyle"> | undefined = styled[0];
    if (asked) {
      const slug = asked.replace(/^@+/, "").toLowerCase(), is = (g: { id: string; name: string }) => g.id === asked || g.name.toLowerCase() === slug;
      const library = active.some(is) ? active : (await client.styleGuides()).styleGuides;
      guide = library.find(is);
      if (!guide) throw new Error(`There is no style called ${asked}. The library has ${library.map(g => `@${g.name}`).join(", ") || "none"}.`);
    }
    const look = guide?.captionStyle && Object.keys(guide.captionStyle).length ? guide.captionStyle : undefined;
    const others = asked ? [] : styled.slice(1).map(g => `@${g.name}`);
    const bare = guide ?? active[0];
    return {
      look,
      /** Chosen for this work, so it takes the place of the look a track already has. */
      chosen: !!asked || styled[0]?.reason === "mentioned",
      note: look ? `Applied caption style from @${guide!.name}${style ? " (with explicit style overrides)" : ""}.${others.length ? ` ${others.join(", ")} ${others.length > 1 ? "have caption looks" : "has a caption look"} too: styleGuideId picks one.` : ""}`
        : !style && bare ? `Active style guide @${bare.name} has no structured captionStyle yet; pass explicit \`style\` fields if its instructions define a caption look.` : undefined,
    };
  };

  tool(
    "captions_import_srt",
    "Import plain SubRip text timed against the current edit into a new caption track. Paste the complete SRT contents. Existing tracks are preserved. When an active style guide (named with @style or the library Default) has a saved captionStyle, Scarlet applies it automatically and merges any explicit `style` fields on top.",
    {
      srt: z.string().min(1).max(2_000_000),
      trackName: z.string().trim().min(1).default("Imported captions"),
      style: CaptionStyle.partial().optional(),
      styleGuideId: z.string().optional().describe("Take the saved caption look from this style, by id or name, instead of the request's first one"),
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      reviewGroup: reviewGroupInput,
      reason: editReasonInput,
    },
    async ({ srt, trackName, style, styleGuideId, intent, skipManualReview, reviewGroup, reason }) => {
      const cues = parseSubRip(srt);
      const head = (await client.workspace(projectId)).timeline;
      if (!head) throw new Error("Assemble an edit before importing timed captions.");
      const { look: guideStyle, note: guideNote } = await captionGuide(styleGuideId, style);
      const captionStyle = guideStyle || style ? { ...guideStyle, ...style } : undefined;
      const visibleCaptions = head.tracks.filter(t => t.kind === "caption" && !t.hidden);
      const editDuration = timelineDuration(head);
      const pastEnd = editDuration > 0 ? cues.filter(c => c.timelineOut > editDuration + 0.5) : [];
      const track: Track = {
        id: newId("cap"), kind: "caption", name: trackName, hidden: false, muted: false,
        ...(captionStyle && { captionStyle }),
        clips: cues.map(cue => ({ ...cue, id: newId("cap"), kind: "caption", enabled: true })),
      };
      const result = await propose({ intent, skipManualReview, reviewGroup, reason, description: `Import ${cues.length} timed captions`, ops: [{ op: "addTrack", track }] }, head);
      const notes: string[] = [];
      if (guideStyle) notes.push(guideNote!);
      if (visibleCaptions.length) {
        notes.push(`Existing visible caption track(s): ${visibleCaptions.map(t => `"${t.name}" (${t.id})`).join(", ")}. Hide one or adjust vertical position (y) if they shouldn't overlap on screen.`);
      }
      if (pastEnd.length) {
        const lastEnd = Math.max(...pastEnd.map(c => c.timelineOut));
        notes.push(`Note: ${pastEnd.length} imported cue(s) extend past the current edit's ${editDuration.toFixed(2)} s end (last cue ends at ${lastEnd.toFixed(2)} s); check whether the SRT was timed to this cut.`);
      }
      return notes.length ? { ...result, content: [...result.content, { type: "text", text: notes.join("\n") }] } : result;
    },
  );

  tool(
    "captions_generate",
    "Generate a caption track from the transcript, mapped through the CURRENT edit: for audible clips by default (or every enabled placement of a named mediaId, muted ones too where its own sound isn't heard) the words inside its kept source range are placed at the matching timeline time; words that were cut out are dropped. Groups words into caption clips of at most `maxWords` words / `maxChars` characters with per-word timings (karaoke highlighting supported). The result gives each caption's reading rate: the median and the five fastest, in characters a second, with their timeline times. Choose a destination when caption tracks already exist. Replacing one track preserves the others. When an active style guide (named with @style or the library Default) has a saved captionStyle, Scarlet applies it automatically and merges any explicit `style` fields on top. `style` is a partial CaptionStyle: fontFamily (system font or a .woff2/.ttf/.otf font attached to an active style guide), fontWeight (normal, medium, semibold, bold, black), fontSize (fraction of canvas height, e.g. 0.05), color, backgroundColor, borderRadius (pill corner rounding in ems, 0 for square), backdropBlur (frosted-glass blur behind the pill, 0..40), outlineColor, outlineWidth, shadow, y (0..1 from top, 0.85 = lower third), align, maxWidth, uppercase, highlightColor, highlightStyle (color, pill, pop), animation (none, fade, pop).",
    {
      mediaId: z.string().optional(),
      intent: intentInput,
      skipManualReview: skipManualReviewInput,
      reviewGroup: reviewGroupInput,
      maxWords: z.number().int().positive().default(14).describe("Most words in one caption (14 when omitted). Your skill says which."),
      maxChars: z.number().int().positive().default(80).describe("Most characters in one caption, all its lines together (80 when omitted, about two lines); the style's maxWidth wraps it into lines. Your skill says which."),
      readingRate: z.number().finite().min(5).max(40).default(16).describe("Characters a second a viewer reads: each caption stays up until it can be read at this rate, past its last word if need be, and never into the next caption (16 when omitted). Your skill says which."),
      sentences: z.boolean().default(true).describe("End each caption with its sentence, so none carries the end of one into the start of the next (on when omitted). Your skill says which."),
      style: CaptionStyle.partial().optional(),
      styleGuideId: z.string().optional().describe("Take the saved caption look from this style, by id or name, instead of the request's first one"),
      maxGap: z.number().finite().nonnegative().optional().describe("Longest inter-word gap within a cue, in seconds (default 0.8)."),
      destination: z.union([z.literal("new"), z.object({ replaceTrackId: z.string().min(1) })]).optional().describe("Create a new caption track or replace the cues of one named caption track."),
      trackName: z.string().optional(),
      description: z.string().min(1).default("Generate captions from the transcript"),
      reason: editReasonInput,
    },
    async ({ intent, skipManualReview, reviewGroup, mediaId, maxWords, maxChars, maxGap, readingRate, sentences, style, styleGuideId, destination, trackName, description, reason }) => {
      const detail = await client.workspace(projectId);
      const head = detail.timeline;
      if (!head) throw new Error("The project has no timeline yet; assemble an edit before generating captions.");
      const tracks = head.tracks.filter(t => t.kind === "caption");
      if (!destination && tracks.length) return json({ version: head.version, needsDestination: true,
        captionTracks: tracks.map(t => ({ id: t.id, name: t.name, cues: t.clips.length })),
        next: "Choose destination new or supply replaceTrackId. No tracks were changed." });
      const target = typeof destination === "object" ? tracks.find(t => t.id === destination.replaceTrackId) : undefined;
      if (typeof destination === "object" && !target) throw new Error("Choose a caption track on the current version.");
      const { look: guideStyle, chosen, note: guideNote } = await captionGuide(styleGuideId, style);
      const sources = new Set(detail.project.media.filter(carriesAudio).map(m => m.id));
      const clips = captionSourceClips(head, id => sources.has(id), mediaId);
      const mediaIds = new Set(clips.map(c => c.mediaId));
      const mappers = new Map<string, ReturnType<typeof captionWordMapper>>();
      // A cue keeps the word times it is saved with, and nothing places them again. So the words must be where the
      // recording has them through the last second captioned: a transcript still being aligned says how far it has
      // come, and the captions are made on a later call. One wait covers every recording.
      const waitUntil = Date.now() + edgeWaitMs;
      for (const id of mediaIds) {
        const last = Math.max(...clips.filter(c => c.mediaId === id).map(c => c.sourceOut));
        const words = await transcriptWords(id, true, last + 1, Math.max(0, waitUntil - Date.now()));
        if (words) mappers.set(id, captionWordMapper(words, mediaId ? audibleMediaClips(head).filter(c => c.mediaId === id) : []));
      }
      if (!clips.length) {
        throw new Error(
          mediaId
            ? `no clips of media ${mediaId} with a transcript on the timeline`
            : `no clips of transcribed media on the timeline (name a mediaId from project_get to include its muted placements)`,
        );
      }
      const mapped: TranscriptWord[] = [];
      const skipped: string[] = [];
      for (const clip of clips) {
        const map = mappers.get(clip.mediaId);
        if (map) for (const word of map(clip)) mapped.push(word);
      }
      for (const id of mediaIds) if (!mappers.has(id)) skipped.push(id);
      // Reading time may extend a cue past the last spoken word, never past the program.
      // Ignore an old caption overhang when regenerating a track.
      const programEnd = head.tracks.reduce((end, t) => t.kind === "caption" ? end : Math.max(end, trackDuration(t)), 0);
      const words = dedupeWords(mapped).filter(w => w.start < programEnd);
      if (!words.length) throw new Error(`No transcript words land on the current edit${skipped.length ? ` (no transcript for: ${skipped.join(", ")})` : ""}.`);
      const groups = captionsFromWords(words, { maxWords, maxChars, maxGap, minDuration: 0.1, readingRate, sentences });
      const captionClips: CaptionClip[] = groups.map((g) => ({
        id: newId("cap"),
        kind: "caption",
        timelineIn: g.start,
        timelineOut: Math.min(g.end, programEnd),
        text: g.text,
        words: g.words.map((w) => ({ text: w.text, start: w.start, end: Math.min(w.end, g.end, programEnd) })),
        enabled: true,
      }));
      const mergedCaptionStyle = (() => {
        if (!guideStyle && !target?.captionStyle && !style) return undefined;
        // Replacing an existing track keeps its prior look unless the request explicitly named a @style or passed `style`.
        const base = target && !chosen
          ? { ...guideStyle, ...target.captionStyle }
          : { ...target?.captionStyle, ...guideStyle };
        return { ...base, ...style };
      })();
      const ops: TimelineOp[] = [];
      if (target) ops.push({ op: "removeTrack", trackId: target.id });
      const track: Track = {
        id: target?.id ?? newId("cap"), kind: "caption", name: trackName ?? target?.name ?? "Captions",
        muted: target?.muted ?? false, hidden: target?.hidden ?? false,
        captionStyle: mergedCaptionStyle,
        clips: captionClips,
      };
      ops.push({ op: "addTrack", track, ...(target && { index: head.tracks.indexOf(target) }) });
      // The engine validates and applies these generated ops transactionally
      // against this base. Replaying the whole caption track here duplicates it.
      const result = await propose({ intent, skipManualReview, reviewGroup, ops, description, reason }, head);
      // How fast each caption asks to be read, in characters a second: a measurement for the model to judge, not a limit.
      const rates = captionClips.map(c => ({ at: c.timelineIn, cps: c.text.replace(/\s+/g, " ").trim().length / Math.max(c.timelineOut - c.timelineIn, 1e-3), text: c.text }));
      const sortedRates = rates.map(r => r.cps).sort((a, b) => a - b);
      const median = sortedRates.length ? sortedRates[Math.floor(sortedRates.length / 2)]! : 0;
      const fastest = [...rates].sort((a, b) => b.cps - a.cps).slice(0, 5)
        .map(r => `${r.at.toFixed(2)} s ${r.cps.toFixed(1)}/s "${r.text.replace(/\s+/g, " ").trim()}"`);
      const styleNote = guideNote ? `\n${guideNote}` : "";
      return {
        ...result,
        content: [
          {
            type: "text",
            text: `${captionClips.length} caption clip(s) from ${words.length} words across ${clips.length} media clip(s)${skipped.length ? `; skipped media without transcript: ${skipped.join(", ")}` : ""}.` +
              (rates.length ? `\nReading rate in characters a second (timeline seconds): median ${median.toFixed(1)}; fastest ${fastest.join("; ")}.` : "") +
              styleNote,
          },
          ...result.content,
        ],
      };
    },
  );
}
