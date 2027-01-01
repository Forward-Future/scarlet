import type { ReviewBarMark } from "./reviewBarMarks";

const BLOCK_GAP = 3;
const MIN_BLOCK_WIDTH = 2;
const SPAN_GAP = 2;
const CUT_GROUP_GAP = 7;
const CUT_GROUP_SPAN = 16;

export interface CompactReviewPaint {
  kind: "cut" | "edit";
  x: number;
  width: number;
  count: number;
  hideStart?: true;
  hideEnd?: true;
}

interface CompactReviewLayout {
  edits: { x: number; width: number; mark: ReviewBarMark }[];
  painted: CompactReviewPaint[];
  blocks: { x: number; width: number }[];
  assets: ReviewBarMark[];
  pixelsPerSecond: number;
}

export type CompactReviewRow = "edit" | "asset" | "scrub";
export interface CompactReviewHit {
  count: number;
  isCutsOnly: boolean;
  pin?: number;
  edit?: ReviewBarMark;
  asset?: ReviewBarMark;
  target?: ReviewBarMark;
}

/** Positions are in CSS pixels from the left edge of the picture. */
export function compactReviewLayout(marks: readonly ReviewBarMark[], width: number, duration: number): CompactReviewLayout {
  const scale = width > 0 && duration > 0 ? width / duration : 0;
  const layout: CompactReviewLayout = { edits: [], painted: [], blocks: [], assets: [], pixelsPerSecond: scale };
  if (!scale || !Number.isFinite(scale)) return layout;
  const { edits, painted, blocks, assets } = layout;
  const spans: CompactReviewPaint[] = [];
  const cuts: { first: number; last: number; count: number }[] = [];
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    if (mark.kind === "asset") {
      const x = Math.max(0, mark.start) * scale;
      const right = Math.min(duration, mark.end ?? mark.start) * scale;
      if (!(right > x)) continue;
      // Join only the paint. Keep the actual clips for the preview, including gaps and overlaps.
      assets.push(mark);
      const block = blocks.at(-1);
      if (block && x - (block.x + block.width) < BLOCK_GAP) block.width = Math.max(block.width, right - block.x);
      else blocks.push({ x, width: right - x });
      continue;
    }
    if (!(mark.start >= 0 && mark.start <= duration)) continue;
    const x = Math.min(width - 1, Math.max(1, mark.start * scale));
    const end = mark.end === undefined ? x : Math.min(width - 1, Math.max(x, mark.end * scale));
    edits.push({ x, width: end - x, mark });
    if (mark.kind === "cut") {
      const group = cuts.at(-1);
      // Capping the span keeps a dense stretch of cuts from collapsing into a single mark.
      if (group && x - group.last <= CUT_GROUP_GAP && x - group.first <= CUT_GROUP_SPAN) {
        group.last = x;
        group.count++;
      } else cuts.push({ first: x, last: x, count: 1 });
    } else {
      const span = spans.at(-1);
      if (span && x - (span.x + span.width) <= SPAN_GAP) {
        span.width = Math.max(span.width, end - span.x);
        span.count++;
      } else spans.push({ kind: "edit", x, width: end - x, count: 1 });
    }
  }
  const margin = Math.min(2.5, width / 2);
  const cutXs: number[] = [];
  for (const group of cuts) {
    const mid = (group.first + group.last) / 2;
    const x = group.count > 1 ? Math.min(width - margin, Math.max(margin, mid)) : mid;
    cutXs.push(x);
    painted.push({ kind: "cut", x, width: 0, count: group.count });
  }
  const nearCut = (edge: number) => cutXs.some(cx => Math.abs(cx - edge) <= 4);
  for (const span of spans) {
    if (nearCut(span.x)) span.hideStart = true;
    if (nearCut(span.x + span.width)) span.hideEnd = true;
    painted.push(span);
  }
  painted.sort((a, b) => a.x - b.x || (a.kind === "edit" ? -1 : 1));
  for (const block of blocks) {
    block.width = Math.max(MIN_BLOCK_WIDTH, block.width);
    block.x = Math.min(block.x, width - block.width);
  }
  return layout;
}

const span = (mark: ReviewBarMark) => (mark.end ?? mark.start) - mark.start;

/** A nearby cut wins over a span behind it. Within overlapping spans open the narrowest one. */
export function compactReviewHit(layout: CompactReviewLayout, time: number, row: CompactReviewRow = "edit", radius = 6): CompactReviewHit {
  const x = time * layout.pixelsPerSecond;
  let edit: ReviewBarMark | undefined, asset: ReviewBarMark | undefined;
  let nearest = Infinity, count = 0, cuts = 0;
  for (const { mark, x: start, width } of layout.edits) {
    if (start > x + radius) break;
    // At a shared boundary the new shot owns the frame, even when the previous one is shorter.
    const inside = mark.kind === "edit" && time >= mark.start && time < mark.end!;
    const distance = inside ? -1 : Math.max(0, start - x, x - start - width);
    if (distance > radius) continue;
    const cut = mark.kind === "cut";
    if (cut) cuts++;
    count++;
    if (!edit || (cut && edit.kind !== "cut") || (mark.kind === edit.kind &&
      (distance < nearest || (distance === nearest && span(mark) < span(edit))))) {
      edit = mark;
      nearest = distance;
    }
  }
  const target = row === "edit" ? edit : undefined;
  const pin = target?.open && (target.kind === "cut" || time < target.start || time >= (target.end ?? target.start))
    ? Math.min(target.end ?? target.start, Math.max(target.start, time)) : undefined;
  const previewTime = pin ?? time;
  for (const mark of layout.assets) {
    if (mark.start > previewTime) break;
    if (previewTime < mark.end! && (!asset || span(mark) <= span(asset))) asset = mark;
  }
  return {
    count, isCutsOnly: count > 0 && cuts === count,
    edit, asset, target, pin,
  };
}

/** Enter acts at the actual playhead, independent of pixel width. */
export function editAtTime(marks: readonly ReviewBarMark[], time: number, tolerance: number) {
  let cut: ReviewBarMark | undefined, edit: ReviewBarMark | undefined;
  for (const mark of marks) {
    if (mark.kind === "cut") {
      const distance = Math.abs(mark.start - time);
      if (distance <= tolerance && (!cut || distance < Math.abs(cut.start - time))) cut = mark;
    } else if (mark.kind === "edit" && time >= mark.start && time < (mark.end ?? mark.start)
      && (!edit || span(mark) < span(edit))) edit = mark;
  }
  return cut ?? edit;
}
