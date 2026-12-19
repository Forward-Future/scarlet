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

/** A text's lines, whichever way they end: a Windows line ending is a character longer. */
const plainLines = (text: string) => text.replace(/\r\n/g, "\n").split("\n");

/**
 * A text revised with the line endings it had. An earlier Scarlet on a linked computer compares a skill's lines with
 * their endings, so it would set a revision that changed every one of them against whatever changed there.
 */
export function keepEndings(text: string, revised: string): string {
  if (!text.includes("\r\n")) return revised;
  // The last line has no ending yet, and needs one when something now follows it.
  const lines = `${text}\r`.split("\n");
  let at = 0;
  return textOps(plainLines(text), plainLines(revised)).flatMap(op => {
    const own = lines.slice(at, at += op.a.length);
    return op.kind === "same" ? own : op.b.map(line => `${line}\r`);
  }).join("\n").replace(/\r$/, "");
}

const adds = (h: Hunk) => h.from === h.to;
const written = (line: string) => line.trim() !== "";

/** A heading, or a line that leads into the ones after it: `## Titles`, `Titles:` or `**Titles**`. It says nothing by itself. */
const leads = (line: string) => /^#|[:：][^\p{L}\p{N}]*$|^\*\*[^*]*[^*.!?]\*\*$/u.test(line.trim());

/** A heading's marks, or the indent and mark of a rule in a list. */
const mark = (line: string) => /^(?:#+|\s*(?:[-*+•]|\d+[.)]))(?=\s)/.exec(line)?.[0] ?? "";

/** Whether `next` can't be about `line`, somewhere before it: it is another rule of one list, or a heading of its own. */
function apart(line: string, next: string): boolean {
  const its = mark(line), own = mark(next);
  if (own.startsWith("#")) return !its.startsWith("#") || its.length >= own.length;
  return own !== "" && its === own && !leads(line);
}

/** Whether two additions have a rule in common. An empty line, a divider or a heading in both is none. */
const share = (a: string[], b: string[]) => a.some(line => /[\p{L}\p{N}]/u.test(line) && !leads(line) && b.includes(line));

/**
 * The longer of two additions where it has all the other's lines, one after the other. Not where they follow a line they
 * can be about, such as a heading or "For shorts,": the same words can be another rule there.
 */
function saysBoth(a: string[], b: string[]): string[] | undefined {
  const [ours, theirs] = [a.filter(written), b.filter(written)];
  const [longer, all, run] = theirs.length > ours.length ? [b, theirs, ours] : [a, ours, theirs];
  const at = all.findIndex((_, i) => run.every((line, k) => line === all[i + k]));
  return at >= 0 && run[0] && all.slice(0, at).every(line => apart(line, run[0]!)) ? longer : undefined;
}

/**
 * Two edits of one text, put together line by line. Where both changed the same lines, `text` has `a`'s and `other`
 * has `b`'s: the two are the same text when the edits agree. Line endings are no edit: both have `a`'s. `base` is the
 * text both started from. Without one there is nothing to tell an edit from what was there, so each is taken whole.
 *
 * `asks` is false where the editor isn't asked about `other`, or already was. What either side added then stays in both,
 * right beside lines the other rewrote too.
 */
export function mergeText(base: string | undefined, a: string, b: string, asks = true): { text: string; other: string } {
  if (base === undefined) return { text: a, other: b };
  const lines = plainLines(base), text: string[] = [], other: string[] = [];
  const left = hunks(lines, plainLines(a)), right = hunks(lines, plainLines(b));
  const touch = (x: Hunk, y: Hunk) => {
    if (adds(x) && adds(y)) {
      // A rule both added is at one place, whichever side of an empty line it went.
      const between = lines.slice(Math.min(x.from, y.from), Math.max(x.from, y.from));
      return !between.length || (asks && !between.some(written) && share(x.lines, y.lines));
    }
    // Lines one side rewrote right beside the other's are still each their own. Text added against either is not.
    return asks && (adds(x) || adds(y)) ? x.from <= y.to && y.from <= x.to : x.from < y.to && y.from < x.to;
  };
  let at = 0;
  const both = (kept: string[]) => { text.push(...kept); other.push(...kept); };
  while (left.length || right.length) {
    // Of two at one place, what was added goes before the lines rewritten there.
    const first = !right.length || (left.length && (left[0]!.from - right[0]!.from || left[0]!.to - right[0]!.to) <= 0) ? left : right;
    const group = { left: [] as Hunk[], right: [] as Hunk[] };
    (first === left ? group.left : group.right).push(first.shift()!);
    // Everything either side changed that runs into what is already in the group, or comes before its end, is one passage.
    for (let grew = true; grew;) {
      grew = false;
      for (const [from, into, against] of [[left, group.left, group.right], [right, group.right, group.left]] as const) {
        if (from[0] && against.some(h => from[0]!.from < h.to || touch(h, from[0]!))) { into.push(from.shift()!); grew = true; }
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
    else {
      // Where both only added something, both additions stay, once if one says it all. Two that share a rule and differ
      // may be one addition worded two ways, which is the editor's to say.
      const added = all.every(adds) ? saysBoth(l, r) ?? (asks && share(l, r) ? undefined : [...l, ...r]) : undefined;
      text.push(...added ?? l);
      other.push(...added ?? r);
    }
  }
  both(lines.slice(at));
  return { text: keepEndings(a, text.join("\n")), other: keepEndings(a, other.join("\n")) };
}
