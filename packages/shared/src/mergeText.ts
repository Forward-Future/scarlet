/** What changed between two texts, and the edits two people made to one text put together. */

export type TextOp = { kind: "same" | "add" | "del"; a: string[]; b: string[] };

/** The longest common run of two lists, as ops in order: what stayed, what was taken out, what was added. */
export function textOps(a: string[], b: string[]): TextOp[] {
  // Trim what both share at either end, so a long text with one change costs little.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const n = midA.length, m = midB.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: TextOp[] = [];
  const push = (kind: TextOp["kind"], x?: string, y?: string) => {
    const last = out.at(-1);
    const op = last?.kind === kind ? last : (out.push({ kind, a: [], b: [] }), out.at(-1)!);
    if (x !== undefined) op.a.push(x);
    if (y !== undefined) op.b.push(y);
  };
  if (start) out.push({ kind: "same", a: a.slice(0, start), b: b.slice(0, start) });
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) push("same", midA[i++], midB[j++]);
    // What was taken out comes before what took its place.
    else if (i < n && (j >= m || table[i + 1]![j]! >= table[i]![j + 1]!)) push("del", midA[i++]);
    else push("add", undefined, midB[j++]);
  }
  for (let k = endA, l = endB; k < a.length; k++, l++) push("same", a[k], b[l]);
  return out;
}

/** Lines `from` up to `to` of the earlier text, and what one side wrote in their place. */
interface Hunk { from: number; to: number; lines: string[] }

function hunks(base: string[], side: string[]): Hunk[] {
  const out: Hunk[] = [];
  let at = 0, open: Hunk | undefined;
  for (const op of textOps(base, side)) {
    if (op.kind === "same") { at += op.a.length; open = undefined; continue; }
    if (!open) out.push(open = { from: at, to: at, lines: [] });
    open.lines.push(...op.b);
    open.to = at += op.a.length;
  }
  return out;
}

/** What `b` changed in `a`: each run of lines it changed, with nothing unchanged between them. */
export const textChanges = (a: string, b: string) => hunks(a.split("\n"), b.split("\n"));

/** `a` with the changes `b` makes to it that are taken, by their place in `textChanges`. */
export function takeChanges(a: string, b: string, take: (index: number) => boolean): string {
  const lines = a.split("\n"), out: string[] = [];
  let at = 0;
  textChanges(a, b).forEach((h, i) => {
    if (!take(i)) return;
    out.push(...lines.slice(at, h.from), ...h.lines);
    at = h.to;
  });
  return [...out, ...lines.slice(at)].join("\n");
}

// Lines one side rewrote right beside the other's are still each their own. Text added against either is not.
const touch = (a: Hunk, b: Hunk) => a.from === a.to || b.from === b.to ? a.from <= b.to && b.from <= a.to : a.from < b.to && b.from < a.to;

/**
 * Two edits of one text, put together line by line. Where both changed the same lines, `text` has `a`'s and `other`
 * has `b`'s: the two are the same text when the edits agree. `base` is the text both started from. Without one there
 * is nothing to tell an edit from what was there, so each is taken whole.
 */
export function mergeText(base: string | undefined, a: string, b: string): { text: string; other: string } {
  if (base === undefined) return { text: a, other: b };
  const lines = base.split("\n"), text: string[] = [], other: string[] = [];
  const left = hunks(lines, a.split("\n")), right = hunks(lines, b.split("\n"));
  let at = 0;
  const both = (kept: string[]) => { text.push(...kept); other.push(...kept); };
  while (left.length || right.length) {
    const first = !right.length || (left.length && left[0]!.from <= right[0]!.from) ? left : right;
    const group = { left: [] as Hunk[], right: [] as Hunk[] };
    (first === left ? group.left : group.right).push(first.shift()!);
    // Everything either side changed that runs into what is already in the group is one passage.
    for (let grew = true; grew;) {
      grew = false;
      for (const [from, into, against] of [[left, group.left, group.right], [right, group.right, group.left]] as const) {
        if (from[0] && against.some(h => touch(h, from[0]!))) { into.push(from.shift()!); grew = true; }
      }
    }
    const all = [...group.left, ...group.right];
    const start = Math.min(...all.map(h => h.from)), end = Math.max(...all.map(h => h.to));
    const said = (side: Hunk[]) => {
      const out: string[] = [];
      let from = start;
      for (const h of side) { out.push(...lines.slice(from, h.from), ...h.lines); from = h.to; }
      return [...out, ...lines.slice(from, end)];
    };
    both(lines.slice(at, start));
    at = end;
    const l = said(group.left), r = said(group.right);
    if (!group.right.length || l.join("\n") === r.join("\n")) both(l);
    else if (!group.left.length) both(r);
    // Both only added something here, so both additions stay.
    else if (start === end) both([...l, ...r]);
    else { text.push(...l); other.push(...r); }
  }
  both(lines.slice(at));
  return { text: text.join("\n"), other: other.join("\n") };
}
