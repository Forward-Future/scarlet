import { audibleMediaClips, motionAt, timelineWords, wordsByMidpoint } from "@scarlet/mcp";
import { SCENE_SHEET_SECONDS, type PictureReview, type ReviewMove, cutAnchorOn, cutText, selectedRange, selectionPlacements, taskDialogueOperation, wellFormed, type Task } from "@scarlet/shared";
import { clipEnd, clipRange, intervalCandidates, mergeRanges, sameJson, Transform, type Change, type MediaClip, type Project, type Timeline, TimelineOp, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import type { WatchReviewCheckContext } from "@scarlet/mcp/prompt";
import { recordingSplices } from "./recordingSplices.js";
import { linkedTranscriptId } from "./transcriptReader.js";

// Bound prompt size independently of recording length. Keep both ends of a long passage.
const MAX_PASSAGES = 16, TEXT_BUDGET = 8000;
const seconds = (n: number) => +n.toFixed(3);

function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const edge = Math.floor((limit - 3) / 2);
  const first = cutText(text, edge).replace(/\s+\S*$/, "");
  const last = wellFormed(text.slice(-edge)).replace(/^\S*\s+/, "");
  return first + " … " + last;
}

function requested(head: Timeline, task: Task, read: (version: string) => Timeline | undefined, reviewed: TimeRange[]) {
  const c = task.context, m = c.markedRange;
  const range = m ?? selectedRange(c);
  if (!range) return reviewed;
  // Match locatedSpot for reversed marks and inherited versions. Source selections keep their own clock.
  const anchor = { time: Math.min(range.start, range.end), end: Math.max(range.start, range.end),
    version: m?.version ?? c.version, mediaId: m ? m.mediaId : c.mediaId };
  const from = !anchor.mediaId && anchor.version !== "head" && anchor.version !== head.version ? anchor.version : undefined;
  const original = from ? read(from) : undefined;
  if (from && !original) return [];
  try {
    // Source time runs backwards on reversed clips. Order each placement before merging copies.
    const placements = mergeRanges(selectionPlacements(head, cutAnchorOn(anchor, head, original))
      .map(({ start, end }) => start <= end ? { start, end } : { start: end, end: start }));
    return reviewed.flatMap(r => placements.map(p => ({ start: Math.max(r.start, p.start), end: Math.min(r.end, p.end) })))
      .filter(r => r.start < r.end);
  } catch { return []; } // Don't quote from a selection that no longer maps to this version.
}

function pose(clip: MediaClip, at: number) {
  const { x, y, scale, rotation } = motionAt(clip, at - clip.timelineIn);
  return { at: seconds(at), x: seconds(x), y: seconds(y), scale: seconds(scale), rotation: seconds(rotation) };
}

// A held pose or a hard cut isn't an animated move. Clip to the visible part of the reviewed interval.
function* cameraMoves(clips: MediaClip[], start: number, until: number, fps: number): Generator<ReviewMove> {
  for (const clip of clips) {
    if (!clip.keyframes?.length) continue;
    const keys = clip.keyframes.filter(k => !k.mask || Object.keys(k.transform ?? {}).length).sort((a, b) => a.time - b.time);
    const limit = (Math.ceil(Math.min(until, clipEnd(clip)) * fps - 1e-7) - 1) / fps;
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1]!, b = keys[i]!;
      const first = Math.max(start, clip.timelineIn, clip.timelineIn + a.time);
      const final = Math.min(limit, clip.timelineIn + b.time);
      if (a.ease === "hold" || first >= final) continue;
      // Evaluate only this segment, including any easing retained across a trim.
      const segment = { ...clip, keyframes: [a, b] };
      const from = pose(segment, first), to = pose(segment, final);
      if (from.x !== to.x || from.y !== to.y || from.scale !== to.scale || from.rotation !== to.rotation) yield { from, to };
    }
  }
}

// Sample the last pan or zoom that starts by the next visual's first frame. It may finish under that visual.
function lastBaseMove(clips: MediaClip[], start: number, end: number, until: number, fps: number) {
  const returning = clips.findLast(c => c.timelineIn <= start && start < clipEnd(c));
  const same = returning ? clips.filter(c => c.mediaId === returning.mediaId) : clips;
  let last: ReviewMove | undefined;
  for (const move of cameraMoves(same, start, until, fps)) {
    if (Math.round(move.from.at * fps) <= Math.round(end * fps) && (!last || last.from.at <= move.from.at)) last = move;
  }
  return last && { ...(returning && { atReturn: pose(returning, start) }), ...last };
}

const placementFields = new Set(["mediaId", "timelineIn", "sourceIn", "sourceOut", "speed", "freezeFrame",
  "transform", "keyframes", "opacity", "mask", "enabled", "pictureLayer"]);

function supportingPictures(project: Project, head: Timeline, task: Task, changes: Change[], baseIds: Set<string>,
  read: (version: string) => Timeline | undefined) {
  const dialogue = taskDialogueOperation(task);
  if (dialogue === "local-pauses") return;
  // A first cut can add pictures, but syncing cameras or trimming dialogue can also
  // move every existing overlay. Only count new placements for that kind of request.
  const added = new Set<string>();
  for (const change of changes) {
    if (change.state !== "approved") continue;
    // A save of the whole video has no steps to read. It placed what its version has and the one before it didn't.
    // The first cut Scarlet assembles is saved whole too, but holds only the recordings.
    if (!change.ops?.length && !change.firstCut) {
      const clips = (version: string) => new Map(read(version)?.tracks.flatMap(t => t.clips.map(c => [c.id, c as Record<string, unknown>] as const)));
      const before = clips(change.fromVersion);
      for (const [id, clip] of clips(change.toVersion)) {
        const was = before.get(id);
        if (!was || (dialogue === "none" && [...placementFields].some(k => !sameJson(was[k], clip[k])))) added.add(id);
      }
    }
    for (const raw of change.ops ?? []) {
      const adding = raw.op === "addClip" || raw.op === "addTrack";
      const revising = dialogue === "none" && (raw.op === "updateClip" || raw.op === "moveClip");
      if (!adding && !revising) continue;
      const op = TimelineOp.safeParse(raw).data;
      if (op?.op === "addClip") added.add(op.clip.id);
      if (op?.op === "moveClip" || (op?.op === "updateClip" && Object.keys(op.patch).some(k => placementFields.has(k)))) added.add(op.clipId);
      if (op?.op === "addTrack") for (const clip of op.track.clips) added.add(clip.id);
    }
  }
  if (!added.size) return;
  const tracks = head.tracks.filter(t => t.kind === "video" && !t.hidden);
  const kinds = new Map(project.media.map(m => [m.id, m.kind]));
  const pictures = tracks.flatMap(track => track.clips.filter((c): c is MediaClip => {
    if (c.kind !== "media" || !c.enabled || !c.opacity) return false;
    const kind = kinds.get(c.mediaId);
    return kind === "graphic" || kind === "image" || (kind === "video" && !baseIds.has(c.mediaId));
  }));
  const placedByRequest = pictures.filter(c => added.has(c.id));
  if (!placedByRequest.length) return;
  return { tracks, kinds, pictures, placedByRequest };
}

export function baseCameraIds(project: Project, head: Timeline) {
  const base = head.tracks.find(t => t.kind === "video" && !t.hidden);
  const external = new Set(project.media.filter(m => m.source?.url).map(m => m.id));
  return new Set(base?.clips.flatMap(c => c.kind === "media" && c.enabled && !external.has(c.mediaId) ? [c.mediaId] : []));
}

export function hasPictureReview(project: Project, head: Timeline, task: Task, changes: Change[], read: (version: string) => Timeline | undefined) {
  return !!supportingPictures(project, head, task, changes, baseCameraIds(project, head), read);
}

/** A marked pass can leave a whole passage on camera. The three-second handles around
 * individual inserts miss this part of the request, both at review and when routing repairs. */
export function markedPictureScope(project: Project, head: Timeline, task: Task, changes: Change[],
  read: (version: string) => Timeline | undefined, duration: number) {
  if (!(task.context.markedRange ?? selectedRange(task.context))) return;
  const ids = baseCameraIds(project, head);
  const info = supportingPictures(project, head, task, changes, ids, read);
  if (!info && !task.context.reviewRepair) return;
  // Even a misplaced insert or a selection that no longer maps cannot grant a repair outside the mark.
  return requested(head, task, read, [{ start: 0, end: duration }]);
}

function reviewWords(ctx: Ctx, project: Project, head: Timeline, range: TimeRange) {
  const audible = new Set(audibleMediaClips(head).filter(c => c.timelineIn < range.end && clipEnd(c) > range.start).map(c => c.mediaId));
  const transcripts = new Map(project.media.flatMap(m => {
    if (!audible.has(m.id) || m.hasAudio === false) return [];
    const id = linkedTranscriptId(ctx, project.id, m.id, m.transcriptId);
    const t = id && ctx.repos.transcripts.get(id);
    return t && t.projectId === project.id && t.mediaId === m.id ? [[m.id, t.segments.flatMap(s => s.words)] as const] : [];
  }));
  const words = timelineWords(head, transcripts, range), within = wordsByMidpoint(words);
  return { words, within };
}

/** One row per composed placement. A graphic may be built on several pieces of a recording:
 * sample the composite once and leave the individual layer edges in the boundary check. */
export function pictureOverview(ctx: Ctx, project: Project, head: Timeline, task: Task, changes: Change[],
  reviewed: TimeRange[], read: (version: string) => Timeline | undefined): PictureReview {
  const result: PictureReview = { version: head.version, moves: [], rows: [] };
  const base = baseCameraIds(project, head);
  const support = supportingPictures(project, head, task, changes, base, read);
  if (!support) return result;
  const scope = requested(head, task, read, reviewed);
  if (!scope.length) return result;
  const { tracks, kinds, pictures } = support;
  const camera = (tracks[0]?.clips ?? []).filter((c): c is MediaClip =>
    c.kind === "media" && c.enabled && c.opacity > 0 && base.has(c.mediaId));
  const cameraIn = intervalCandidates(camera, c => c.timelineIn, clipEnd);
  const picturesIn = intervalCandidates(pictures, c => c.timelineIn, clipEnd);
  const { words, within } = reviewWords(ctx, project, head, { start: scope[0]!.start, end: scope.at(-1)!.end });
  const passage = (start: number, end: number) => {
    const transcript = excerpt(within(start, end).map(i => words[i]!.text).join(" "), 920);
    return { start, end, ...(transcript && { transcript }) };
  };
  const fps = project.settings.fps;
  const frame = (at: number) => Math.ceil(at * fps - 1e-7);
  // Leave room for the fractional first frame on a mark between frame boundaries.
  const maxFrames = Math.max(1, Math.floor(SCENE_SHEET_SECONDS * fps) - 1);
  const external = new Set(project.media.filter(m => m.source?.url).map(m => m.id));
  type Span = TimeRange & Pick<PictureReview["rows"][number], "kind"> & { recording?: boolean };
  for (const r of scope) {
    const clips = cameraIn(r.start, r.end);
    const spans: Span[] = [];
    for (const c of picturesIn(r.start, r.end)) {
      const kind = kinds.get(c.mediaId);
      if (kind !== "graphic" && kind !== "video" && kind !== "image") continue;
      const start = Math.max(r.start, c.timelineIn), end = Math.min(r.end, clipEnd(c));
      if (frame(start) < frame(end)) spans.push({ start, end, kind, recording: kind === "video" && !external.has(c.mediaId) });
    }
    // Keep the entire camera move list together across all pages, including moves under a picture.
    for (const c of clips) {
      if (!c.keyframes?.length) continue;
      const moves = [...cameraMoves([c], r.start, r.end, fps)];
      if (!moves.length) continue;
      for (const move of moves) {
        if (result.moves.length < 128) result.moves.push(move);
        else result.movesTruncated = true;
      }
      const start = Math.max(r.start, c.timelineIn), end = Math.min(r.end, clipEnd(c));
      if (!picturesIn(start, end).some(p => p.timelineIn < end && clipEnd(p) > start)) spans.push({ start, end, kind: "camera" });
    }
    spans.sort((a, b) => a.start - b.start || b.end - a.end || Number(b.kind === "graphic") - Number(a.kind === "graphic"));
    let cursor = r.start, graphicEnd = -1;
    const sampled = new Set<string>();
    for (const span of spans) {
      const first = frame(span.start), end = frame(span.end);
      const key = first + ":" + end;
      if (first >= end || sampled.has(key) || (span.recording && end <= graphicEnd)) continue;
      sampled.add(key);
      if (span.kind === "graphic") graphicEnd = Math.max(graphicEnd, end);
      for (let at = first; at < end; at += maxFrames) {
        const stop = Math.min(end, at + maxFrames);
        const poses = [at - 1, at, Math.floor((at + stop) / 2), stop];
        const framing = [...new Set(poses)].flatMap(f => {
          const t = f / fps;
          if (t < r.start || t >= r.end) return [];
          const clip = cameraIn(t).findLast(c => c.timelineIn <= t && t < clipEnd(c));
          return clip ? [pose(clip, t)] : [];
        });
        const startTime = at === first ? span.start : at / fps, endTime = stop === end ? span.end : stop / fps;
        const cues = within(startTime, endTime);
        // Long rows can be read in full with timeline_transcript. Preserve both boundaries.
        const wordTimes = (cues.length > 96 ? [...cues.slice(0, 48), ...cues.slice(-48)] : cues).map(i => {
          const w = words[i]!;
          return [seconds(w.start), seconds(w.end), cutText(w.text, 80)] as [number, number, string];
        });
        result.rows.push({ kind: span.kind, ...passage(startTime, endTime), framing,
          ...(wordTimes.length && { wordTimes }),
          ...(at === first && frame(cursor) < first && { before: passage(cursor, span.start) }) });
      }
      cursor = Math.max(cursor, span.end);
    }
    const last = result.rows.at(-1);
    if (last && last.start >= r.start && frame(cursor) < frame(r.end)) last.after = passage(cursor, r.end);
  }
  result.moves.sort((a, b) => a.from.at - b.from.at);
  result.rows.sort((a, b) => a.start - b.start);
  return result;
}

/** Placement evidence for the final reviewer. No assumption that an interval needs a graphic. */
export function visualReviewContext(ctx: Ctx, project: Project, head: Timeline, task: Task, changes: Change[],
  reviewed: TimeRange[], read: (version: string) => Timeline | undefined, baseIds: Set<string>):
  Pick<NonNullable<WatchReviewCheckContext["final"]>, "betweenVisuals" | "graphicEndings" | "recordingSplices"> | undefined {
  if (!reviewed.length) return;
  const support = supportingPictures(project, head, task, changes, baseIds, read);
  if (!support) return;
  const { tracks, kinds, pictures, placedByRequest } = support;
  const scope = requested(head, task, read, reviewed);
  const placed = mergeRanges(pictures.map(clipRange));
  const frame = (n: number) => Math.round(n * project.settings.fps);
  const entries = new Set(placedByRequest.map(c => frame(c.timelineIn)));
  const exits = new Set(placedByRequest.map(c => frame(clipEnd(c))));
  const gaps = placed.slice(1).flatMap(({ start: end, end: nextEnd }, i) => {
    const start = placed[i]!.end;
    if (!exits.has(frame(start)) && !entries.has(frame(end))) return [];
    const review = scope.find(r => r.start <= start && end < r.end);
    return frame(end) > frame(start) && review ? [{ start, end, until: Math.min(nextEnd, review.end) }] : [];
  });
  const splices = recordingSplices(head, project, scope, baseIds);
  // An explanation can continue after the speaker changes subject. Include the
  // final words under the graphic even when there is no gap before the next one.
  // Prefer longer graphics, keeping each excerpt inside one reviewed selection.
  const endings = placedByRequest.flatMap(c => {
    if (kinds.get(c.mediaId) !== "graphic") return [];
    const end = clipEnd(c);
    const r = scope.find(r => r.start < end && end <= r.end);
    if (!r) return [];
    return [{ start: Math.max(c.timelineIn, r.start), end }];
  }).sort((a, b) => (b.end - b.start) - (a.end - a.start)).slice(0, MAX_PASSAGES)
    .sort((a, b) => a.end - b.end);
  const spliceEvidence = splices ? { recordingSplices: splices } : {};
  // A single graphic can extend beyond the rounded playback range. Its saved text
  // warnings still apply even when there are no complete endings or gaps to quote.
  if (!gaps.length && !endings.length) {
    const overlaps = placedByRequest.some(c => scope.some(r => c.timelineIn < r.end && clipEnd(c) > r.start));
    return splices || overlaps ? spliceEvidence : undefined;
  }

  // A short return may cut to a new static crop or mask with no animated zoom at all.
  const camera = (tracks[0]?.clips ?? []).filter((c): c is MediaClip =>
    c.kind === "media" && c.enabled && c.opacity > 0 && baseIds.has(c.mediaId));
  const cameraIn = intervalCandidates(camera, c => c.timelineIn, clipEnd);
  const base = camera.filter(c => !c.keyframes?.length);
  const byEnd = new Map(base.map(c => [frame(clipEnd(c)), c]));
  const cuts = new Map<number, { before: MediaClip; after: MediaClip }>();
  const wide = Transform.parse({});
  const framing = (c: MediaClip) => {
    const t = c.transform ?? wide;
    return [t.x, t.y, t.scale, t.rotation, t.cropLeft, t.cropRight, t.cropTop, t.cropBottom, !!t.flipX, !!t.flipY, c.mask];
  };
  for (const c of base) {
    const at = frame(c.timelineIn), prev = byEnd.get(at);
    if (prev?.mediaId === c.mediaId && !sameJson(framing(prev), framing(c))) cuts.set(at, { before: prev, after: c });
  }

  const range = { start: Math.min(gaps[0]?.start ?? Infinity, ...endings.map(g => g.start)),
    end: Math.max(gaps.at(-1)?.end ?? 0, endings.at(-1)?.end ?? 0) };
  const { words, within } = reviewWords(ctx, project, head, range);
  const graphicEndings = endings.flatMap(({ start, end }) => {
    const ids = within(start, end).slice(-45);
    const lastWords = ids.map(i => words[i]!.text).join(" ");
    if (!lastWords) return [];
    const tail = lastWords.length <= 240 ? lastWords : "… " + wellFormed(lastWords.slice(-238)).replace(/^\S*\s+/, "");
    return [{ start: seconds(start), end: seconds(end), lastWords: tail }];
  });
  const evidence = { ...spliceEvidence, ...(graphicEndings.length && { graphicEndings }) };
  if (!gaps.length) return evidence;
  const positions = (c: MediaClip) => {
    const t = c.transform ?? wide;
    return { x: seconds(t.x), scale: seconds(t.scale), cropLeft: seconds(t.cropLeft), cropRight: seconds(t.cropRight) };
  };
  const wordsIn = ({ start, end }: TimeRange) => within(start, end).map(i => words[i]!.text).join(" ");
  const passage = ({ start, end, until }: typeof gaps[number], text: string) => {
    const move = lastBaseMove(cameraIn(start, end), start, end, until, project.settings.fps);
    const enter = cuts.get(frame(start)), exit = cuts.get(frame(end));
    const inside = scope.some(r => r.start < start && end < r.end);
    return { start: seconds(start), end: seconds(end), ...(text && { transcript: text }),
      ...(move && { lastBaseMove: move }),
      ...(cuts.has(frame(start)) && { baseFramingCutAtStart: true as const }),
      ...(cuts.has(frame(end)) && { baseFramingCutAtEnd: true as const }),
      ...(inside && enter && exit && { baseFraming: {
        before: positions(enter.before), first: positions(enter.after), last: positions(exit.before), after: positions(exit.after),
      } }) };
  };

  // Use spare room for short passages before dropping any. Bound the work on long
  // videos even when there is no transcript, and retain both ends when sampling.
  if (gaps.length > MAX_PASSAGES && gaps.length <= 4 * MAX_PASSAGES) {
    const texts = gaps.map(wordsIn);
    if (texts.reduce((sum, text) => sum + text.length, 0) <= TEXT_BUDGET) {
      const all = gaps.map((gap, i) => passage(gap, texts[i]!));
      if (JSON.stringify(all).length <= TEXT_BUDGET + 1000) {
        return { ...evidence, betweenVisuals: { total: gaps.length, passages: all } };
      }
    }
  }
  const sample = gaps.length <= MAX_PASSAGES ? gaps : Array.from({ length: MAX_PASSAGES },
    (_, i) => gaps[Math.round(i * (gaps.length - 1) / (MAX_PASSAGES - 1))]!);
  const texts = sample.map(wordsIn);
  const fits = texts.reduce((sum, text) => sum + text.length, 0) <= TEXT_BUDGET;
  const passages = sample.map((gap, i) => passage(gap, fits ? texts[i]! : excerpt(texts[i]!, Math.floor(TEXT_BUDGET / sample.length))));
  return { ...evidence, betweenVisuals: { total: gaps.length, passages } };
}
