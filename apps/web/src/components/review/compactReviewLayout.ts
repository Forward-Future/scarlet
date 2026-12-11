import type { ReviewBarMark } from "./reviewBarMarks";

const DOT_RADIUS = 3;
const DOT_GAP = 15;
const GROUP_SPAN = 27;
const BLOCK_GAP = 3;
const MIN_BLOCK_WIDTH = 2;

interface CompactReviewLayout {
  dots: { x: number; marks: ReviewBarMark[] }[];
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
  const layout: CompactReviewLayout = { dots: [], blocks: [], assets: [], pixelsPerSecond: scale };
  if (!scale || !Number.isFinite(scale)) return layout;
  const { dots, blocks, assets } = layout;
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
    const x = mark.start * scale;
    const dot = dots.at(-1);
    // Capping the span keeps a continuous run of cuts from collapsing into one dot.
    if (dot && x - dot.marks.at(-1)!.start * scale <= DOT_GAP && x - dot.marks[0]!.start * scale <= GROUP_SPAN) {
      dot.marks.push(mark);
      dot.x = (dot.marks[0]!.start * scale + x) / 2;
    } else dots.push({ x, marks: [mark] });
  }
  // Keep the whole dot and its click target together when an edit touches the picture edge.
  for (const dot of dots) dot.x = Math.max(DOT_RADIUS, Math.min(width - DOT_RADIUS, dot.x));
  for (const block of blocks) {
    block.width = Math.max(MIN_BLOCK_WIDTH, block.width);
    block.x = Math.min(block.x, width - block.width);
  }
  return layout;
}

const span = (mark: ReviewBarMark) => (mark.end ?? mark.start) - mark.start;

/** Hover describes both rows. Only a press on a visible review dot opens an edit. */
export function compactReviewHit(layout: CompactReviewLayout, time: number, row: CompactReviewRow = "edit", radius = 6): CompactReviewHit {
  const x = time * layout.pixelsPerSecond;
  let group: ReviewBarMark[] | undefined;
  let nearest = Infinity;
  for (const dot of layout.dots) {
    const distance = Math.abs(x - dot.x);
    if (distance <= radius && distance < nearest) {
      nearest = distance;
      group = dot.marks;
    }
  }
  let edit: ReviewBarMark | undefined, asset: ReviewBarMark | undefined;
  for (const mark of group ?? []) {
    const distance = Math.abs(mark.start - time);
    if (!edit || distance < Math.abs(edit.start - time)
      || (distance === Math.abs(edit.start - time) && span(mark) < span(edit))) edit = mark;
  }
  // A group can be centered in a gap. Show the actual edit a click would open there.
  const target = row === "edit" ? edit : undefined;
  const pin = target?.open && (target.kind === "cut" || time < target.start || time >= (target.end ?? target.start))
    ? target.start : undefined;
  const previewTime = pin ?? time;
  for (const mark of layout.assets) {
    if (mark.start > previewTime) break;
    if (previewTime < mark.end! && (!asset || span(mark) <= span(asset))) asset = mark;
  }
  return {
    count: group?.length ?? 0, isCutsOnly: group?.every(mark => mark.kind === "cut") ?? false,
    edit, asset, target, pin,
  };
}

/** Enter acts at the actual playhead, regardless of the grouping at this window size. */
export function editAtTime(marks: readonly ReviewBarMark[], time: number, tolerance: number) {
  let cut: ReviewBarMark | undefined, edit: ReviewBarMark | undefined;
  for (const mark of marks) {
    if (mark.kind === "cut") {
      const distance = Math.abs(mark.start - time);
      if (distance <= tolerance && (!cut || distance < Math.abs(cut.start - time))) cut = mark;
    } else if (mark.kind === "edit" && time >= mark.start && time <= (mark.end ?? mark.start)
      && (!edit || span(mark) < span(edit))) edit = mark;
  }
  return cut ?? edit;
}
