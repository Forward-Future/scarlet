import type { ProposeChangeRequest } from "@scarlet/shared";
import { commonEditKind, SUMMARY_MAX, type TimeRange } from "@scarlet/timeline";

type Named = NonNullable<ProposeChangeRequest["timelineEdits"]>[number];

/** Two edits sharing less than this only meet at an edge, and play as two moments. */
const SAME_MOMENT_OVERLAP = 0.05;
const LABEL_MAX = 180;
const REASON_MAX = 600;

/**
 * One moment, one edit: a save's edits that change the same stretch of the video (a punch-in, a caption and a level
 * change on one sentence, all playing over a stretch they share) are one edit over all of them, so the editor hears that moment once instead of once per
 * change (the editor asked on 2026-12-03). It plays from the first one's start to the last one's end, its title names
 * each part ("Punch-in + Caption"), and its card reads every part's summary and reason.
 *
 * An edit flagged for the editor (`check`), a revision of an earlier edit (`replaces`), a cut's join (a point) and any
 * edit `keepApart` names (a to-do, the editor's to add, park or reject) stays a row of its own, so nothing risky hides in
 * a safe edit. Edits that only touch at an edge stay apart. The rest keep their order, each merged edit in its first part's place.
 */
export function mergeSameMomentEdits(edits: readonly Named[], keepApart: (edit: Named) => boolean = () => false): Named[] {
  if (edits.length < 2) return [...edits];
  const candidates = edits
    .map((edit, i) => ({ edit, i }))
    .filter(({ edit }) => edit.range.end - edit.range.start > SAME_MOMENT_OVERLAP && !edit.check && !edit.replaces && !keepApart(edit))
    .sort((a, b) => a.edit.range.start - b.edit.range.start || a.edit.range.end - b.edit.range.end || a.i - b.i);
  // A moment is the stretch every part of it plays over. Joining an edit that only meets one part (a music bed under
  // the whole video) would chain edits minutes apart into one row that plays all of it.
  const clusters: { members: typeof candidates; start: number; end: number }[] = [];
  for (const candidate of candidates) {
    const last = clusters.at(-1);
    const { start, end } = candidate.edit.range;
    if (last && Math.min(last.end, end) - Math.max(last.start, start) > SAME_MOMENT_OVERLAP) {
      last.members.push(candidate);
      last.start = Math.max(last.start, start);
      last.end = Math.min(last.end, end);
    } else {
      clusters.push({ members: [candidate], start, end });
    }
  }
  if (clusters.every(cluster => cluster.members.length < 2)) return [...edits];
  const mergedAt = new Map<number, Named>();
  const dropped = new Set<number>();
  for (const { members } of clusters) {
    if (members.length < 2) continue;
    const inOrder = [...members].sort((a, b) => a.i - b.i);
    mergedAt.set(inOrder[0]!.i, combine(inOrder.map(m => m.edit)));
    for (const member of inOrder.slice(1)) dropped.add(member.i);
  }
  return edits.flatMap((edit, i) => dropped.has(i) ? [] : [mergedAt.get(i) ?? edit]);
}

/**
 * The placement tool explicitly paired one visual with its framing. Keep that decision
 * together even when the author listed the move separately and flagged the visual.
 * Multiple independent revision targets or checks that cannot fit must stay addressable.
 */
export function framedVisualEdit(body: ProposeChangeRequest, ranges: readonly TimeRange[]): Named | undefined {
  const id = body.framedVisualId;
  if (!id || !body.ops || ranges.length !== 1) return;
  const placements = body.ops.filter(op => op.op === "addClip");
  if (placements.length !== 1 || placements[0]!.clip.id !== id || placements[0]!.clip.kind !== "media") return;
  if (!body.ops.some(op => op.op === "updateClip" && op.clipId !== id)) return;
  if (!body.ops.every(op => op.op === "addClip" || (op.op === "addTrack" && !op.track.clips.length) ||
      op.op === "splitClip" || (op.op === "updateClip" && (op.clipId === id ||
        Object.keys(op.patch).every(key => key === "transform" || key === "keyframes" || key === "mask"))))) return;
  const parts = body.timelineEdits ?? [];
  if (parts.some(e => e.range.start >= ranges[0]!.end || e.range.end <= ranges[0]!.start)) return;
  const checks = distinct(parts.map(e => e.check)).join(" ");
  const revisions = parts.flatMap(e => e.replaces ? [e.replaces] : []);
  if (checks.length > 120 || revisions.length > 1) return;
  const range = ranges[0]!;
  const row = parts.length ? combine(parts) : { label: body.description.slice(0, LABEL_MAX), reason: body.reason, range };
  return {
    ...row,
    range: { start: Math.min(range.start, row.range.start), end: Math.max(range.end, row.range.end) },
    ...(checks && { check: checks }),
    ...(revisions.length && { replaces: revisions[0] }),
  };
}

function combine(parts: readonly Named[]): Named {
  const range: TimeRange = {
    start: Math.min(...parts.map(p => p.range.start)),
    end: Math.max(...parts.map(p => p.range.end)),
  };
  const summary = joinSentences(distinct(parts.map(p => p.summary)), SUMMARY_MAX);
  const reason = joinSentences(distinct(parts.map(p => p.reason)), REASON_MAX);
  return {
    ...commonEditKind(parts),
    label: joinLabels(distinct(parts.map(p => p.label))),
    range,
    ...(summary && { summary }),
    ...(reason && { reason }),
  };
}

/** Each text once, trimmed, in the order given, whatever its case. */
function distinct(texts: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    const text = raw?.trim().replace(/\s+/g, " ");
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** "Punch-in + Caption", "A + B + C", or "A + B + 2 more" past three parts; never past the title's limit. */
function joinLabels(labels: readonly string[]): string {
  if (!labels.length) return "Edit";
  const tail = (shown: number) => labels.length > shown ? ` + ${labels.length - shown} more` : "";
  // Each title keeps its own case: a part may start with a name.
  const parts = labels;
  const tries = [
    labels.length <= 3 ? parts.join(" + ") : undefined,
    `${parts.slice(0, 2).join(" + ")}${tail(2)}`,
    `${parts[0]}${tail(1)}`,
  ];
  const fits = tries.find((t): t is string => !!t && t.length <= LABEL_MAX);
  return fits ?? `${parts[0]!.slice(0, LABEL_MAX - tail(1).length - 1).trimEnd()}\u2026${tail(1)}`;
}

/** Sentences one after another, as many whole ones as fit, ending each with its stop. */
function joinSentences(texts: readonly string[], max: number): string | undefined {
  if (!texts.length) return undefined;
  const sentences = texts.map(t => /[.!?…]["'”’)]?$/.test(t) ? t : `${t}.`);
  let out = "";
  for (const sentence of sentences) {
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > max) break;
    out = next;
  }
  return out || sentences[0]!.slice(0, max);
}
