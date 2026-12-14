import { audibleMediaClips, timelineWords, wordsByMidpoint } from "@scarlet/mcp";
import { cutAnchorOn, cutText, selectedRange, selectionPlacements, taskDialogueOperation, wellFormed, type Task } from "@scarlet/shared";
import { clipEnd, clipRange, mergeRanges, sameJson, Transform, type Change, type MediaClip, type Project, type Timeline, TimelineOp, type TimeRange } from "@scarlet/timeline";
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
    const placements = mergeRanges(selectionPlacements(head, cutAnchorOn(anchor, head, original)));
    return reviewed.flatMap(r => placements.map(p => ({ start: Math.max(r.start, p.start), end: Math.min(r.end, p.end) })))
      .filter(r => r.start < r.end);
  } catch { return []; } // Don't quote from a selection that no longer maps to this version.
}

/** Placement evidence for the final reviewer. No assumption that an interval needs a graphic. */
export function visualReviewContext(ctx: Ctx, project: Project, head: Timeline, task: Task, changes: Change[],
  reviewed: TimeRange[], read: (version: string) => Timeline | undefined, baseIds: Set<string>):
  Pick<NonNullable<WatchReviewCheckContext["final"]>, "betweenVisuals" | "graphicEndings" | "recordingSplices"> | undefined {
  if (taskDialogueOperation(task) !== "none" || !reviewed.length) return;
  // Existing graphics in a dialogue or sound edit shouldn't change its review.
  const added = new Set<string>();
  for (const change of changes) {
    if (change.state !== "approved") continue;
    for (const raw of change.ops ?? []) {
      if (raw.op !== "addClip" && raw.op !== "addTrack") continue;
      const op = TimelineOp.safeParse(raw).data;
      if (op?.op === "addClip") added.add(op.clip.id);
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
  const scope = requested(head, task, read, reviewed);
  const placed = mergeRanges(pictures.map(clipRange));
  const frame = (n: number) => Math.round(n * project.settings.fps);
  const entries = new Set(placedByRequest.map(c => frame(c.timelineIn)));
  const exits = new Set(placedByRequest.map(c => frame(clipEnd(c))));
  const gaps = placed.slice(1).flatMap(({ start: end }, i) => {
    const start = placed[i]!.end;
    if (!exits.has(frame(start)) && !entries.has(frame(end))) return [];
    return frame(end) > frame(start) && scope.some(r => r.start <= start && end < r.end) ? [{ start, end }] : [];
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
  if (!gaps.length && !endings.length) return splices && spliceEvidence;

  // A short return may cut to a new static crop or mask with no animated zoom at all.
  const base = (tracks[0]?.clips ?? []).filter((c): c is MediaClip =>
    c.kind === "media" && c.enabled && c.opacity > 0 && baseIds.has(c.mediaId) && !c.keyframes?.length);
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
  const audible = new Set(audibleMediaClips(head).filter(c => c.timelineIn < range.end && clipEnd(c) > range.start).map(c => c.mediaId));
  const transcripts = new Map(project.media.flatMap(m => {
    if (!audible.has(m.id) || m.hasAudio === false) return [];
    const id = linkedTranscriptId(ctx, project.id, m.id, m.transcriptId);
    const t = id && ctx.repos.transcripts.get(id);
    return t && t.projectId === project.id && t.mediaId === m.id ? [[m.id, t.segments.flatMap(s => s.words)] as const] : [];
  }));
  const words = timelineWords(head, transcripts, range), within = wordsByMidpoint(words);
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
  // Sample the whole edit, including its first and last gaps.
  const sample = gaps.length <= MAX_PASSAGES ? gaps : Array.from({ length: MAX_PASSAGES },
    (_, i) => gaps[Math.round(i * (gaps.length - 1) / (MAX_PASSAGES - 1))]!);
  const texts = sample.map(({ start, end }) => within(start, end).map(i => words[i]!.text).join(" "));
  const fits = texts.reduce((sum, text) => sum + text.length, 0) <= TEXT_BUDGET;
  const betweenVisuals = { total: gaps.length, passages: sample.map(({ start, end }, i) => {
    const enter = cuts.get(frame(start)), exit = cuts.get(frame(end));
    const inside = scope.some(r => r.start < start && end < r.end);
    const text = fits ? texts[i]! : excerpt(texts[i]!, Math.floor(TEXT_BUDGET / sample.length));
    return { start: seconds(start), end: seconds(end), ...(text && { transcript: text }),
      ...(cuts.has(frame(start)) && { baseFramingCutAtStart: true as const }),
      ...(cuts.has(frame(end)) && { baseFramingCutAtEnd: true as const }),
      ...(inside && enter && exit && { baseFraming: {
        before: positions(enter.before), first: positions(enter.after), last: positions(exit.before), after: positions(exit.after),
      } }) };
  }) };
  return { ...evidence, betweenVisuals };
}
