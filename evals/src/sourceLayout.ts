/** A preview plan on the spoken source clock. Only explicit links create threads or groups. */
import assert from "node:assert/strict";
import { merge, subtract, type Range } from "./intervals.ts";

interface Size { width: number; height: number }
interface Source { file: string; parentFile?: string }
interface Cue extends Range { fullFrame?: boolean; group?: boolean; mediaId: string; sources: readonly Source[] }
export interface SourcePanel extends Size { x: number; y: number; gap: number }
type Box = [left: number, top: number, right: number, bottom: number];

export interface SourcePlacement extends Range, Source {
  fullFrame?: boolean;
  mediaId: string;
  /** For independent posts, file goes above companionFile. A reply goes below parentFile. */
  companionFile?: string;
  top: Box;
  bottom?: Box;
}

interface Thread {
  original: Range[];
  replies: Map<string, Range[]>;
}

/** Group before dividing a cue: a parent and reply share a slot, independent posts get their own. */
function threadsFor(cues: readonly Cue[]) {
  const threads = new Map<string, Thread>();
  const parents = new Map<string, string>();
  for (const cue of [...cues].sort((a, b) => a.start - b.start)) {
    const { start, end, sources } = cue;
    assert(Number.isFinite(start) && start >= 0 && Number.isFinite(end) && start < end, "Invalid cue interval");
    const included = new Set(sources.map(s => s.parentFile));
    const slots = new Map<string, Range[]>();
    for (const { file, parentFile } of sources) {
      if (parentFile === undefined) {
        assert(!parents.has(file), "Reply reused as an original");
        if (!threads.has(file)) threads.set(file, { original: [], replies: new Map() });
        if (!cue.group && !included.has(file)) slots.set(file, threads.get(file)!.original);
      } else {
        const thread = threads.get(parentFile);
        assert(thread && !threads.has(file), "Expected an earlier parent on this recording");
        assert(!parents.has(file) || parents.get(file) === parentFile, "Conflicting parents");
        parents.set(file, parentFile);
        if (!thread.replies.has(file)) thread.replies.set(file, []);
        slots.set(file, thread.replies.get(file)!);
      }
    }
    const edge = (i: number) => i === slots.size ? end : start + (end - start) * i / slots.size;
    let i = 0;
    for (const ranges of slots.values()) {
      ranges.push({ start: edge(i), end: edge(i + 1) });
      i++;
    }
  }
  return threads;
}

/**
 * Fit each thread at one width within the caller's panel, reserving room for the tallest
 * reply so the parent stays still. Different recordings never share a clock or a parent.
 */
export function planSourceLayout(
  cues: readonly Cue[], sizes: ReadonlyMap<string, Size>, panel: SourcePanel, canvas?: Size,
): SourcePlacement[] {
  const { x, y, width, height, gap } = panel;
  assert([x, y, width, height, gap].every(Number.isFinite) && width > 0 && height > gap && gap >= 0, "Invalid panel");
  const aspect = (file: string) => {
    const size = sizes.get(file);
    assert(size && Number.isFinite(size.width) && Number.isFinite(size.height) &&
      size.width > 0 && size.height > 0, "Invalid capture size for " + file);
    return size.height / size.width;
  };
  const recordings = new Map<string, Cue[]>();
  for (const cue of cues) {
    if (!recordings.has(cue.mediaId)) recordings.set(cue.mediaId, []);
    recordings.get(cue.mediaId)!.push(cue);
  }
  const plan: SourcePlacement[] = [];
  for (const [mediaId, recording] of recordings) {
    const rows: SourcePlacement[] = [];
    for (const [root, { original, replies }] of threadsFor(recording.filter(c => !c.fullFrame))) {
      const ratio = aspect(root);
      let tallest = 0;
      for (const file of replies.keys()) tallest = Math.max(tallest, aspect(file));
      const space = replies.size ? gap : 0;
      const w = Math.min(width, (height - space) / (ratio + tallest));
      const left = x + (width - w) / 2;
      const upper = y + (height - space - w * (ratio + tallest)) / 2;
      const top: Box = [left, upper, left + w, upper + w * ratio];
      const lower = top[3] + space;
      // A reply already shows its parent. Keep any standalone time on either side.
      for (const range of subtract(original, [...replies.values()].flat())) {
        rows.push({ mediaId, file: root, ...range, top });
      }
      for (const [file, ranges] of replies) {
        const bottom: Box = [left, lower, left + w, lower + w * aspect(file)];
        for (const range of merge(ranges, 0)) rows.push({ mediaId, file, parentFile: root, ...range, top, bottom });
      }
    }
    for (const cue of recording) {
      if (cue.fullFrame) {
        const [source] = cue.sources;
        assert(canvas && Number.isFinite(canvas.width) && Number.isFinite(canvas.height) &&
          canvas.width > 0 && canvas.height > 0 && !cue.group && source && cue.sources.length === 1 &&
          source.parentFile === undefined && Number.isFinite(cue.start) && Number.isFinite(cue.end) &&
          cue.start >= 0 && cue.start < cue.end, "Expected one reading and a valid canvas");
        const ratio = aspect(source.file);
        const w = Math.min(canvas.width, canvas.height / ratio) * 0.92;
        const left = (canvas.width - w) / 2, upper = (canvas.height - w * ratio) / 2;
        rows.push({ mediaId, file: source.file, start: cue.start, end: cue.end, fullFrame: true,
          top: [left, upper, canvas.width - left, canvas.height - upper] });
        continue;
      }
      if (!cue.group) continue;
      const [first, second] = cue.sources;
      assert(cue.sources.length === 2 && first && second && first.file !== second.file &&
        first.parentFile === undefined && second.parentFile === undefined, "Expected two independent posts");
      const a = aspect(first.file), b = aspect(second.file);
      const w = Math.min(width, (height - gap) / (a + b));
      const left = x + (width - w) / 2, upper = y + (height - gap - w * (a + b)) / 2;
      const lower = upper + w * a + gap;
      rows.push({ mediaId, start: cue.start, end: cue.end, file: first.file, companionFile: second.file,
        top: [left, upper, left + w, upper + w * a], bottom: [left, lower, left + w, lower + w * b] });
    }
    rows.sort((a, b) => a.start - b.start);
    for (let i = 1; i < rows.length; i++) {
      assert(rows[i - 1]!.end <= rows[i]!.start, "Unrelated source slots overlap");
    }
    plan.push(...rows);
  }
  return plan;
}
