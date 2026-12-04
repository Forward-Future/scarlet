import { textOps as ops } from "@scarlet/shared";

/** A run of text that stayed, was added or was taken out. */
export interface DiffPiece { kind: "same" | "add" | "del"; text: string }
/** One line of the later text, with what changed in it. A line the later text dropped is all `del`. */
export interface DiffLine {
  changed: boolean; pieces: DiffPiece[];
  /** Which change the line is part of, counted as `textChanges` does. */
  change?: number;
}

const words = (s: string) => s.match(/\s+|[^\s]+/g) ?? [];
const sentences = (s: string) => s.match(/[^.!?]+[.!?]*\s*|[.!?]+\s*/g) ?? [];

/** How alike two runs of words are, from 0 to 1. */
function likeness(a: string, b: string) {
  const x = a.split(/\s+/).filter(Boolean), y = b.split(/\s+/).filter(Boolean);
  if (!x.length || !y.length) return 0;
  const same = ops(x, y).filter(op => op.kind === "same").reduce((n, op) => n + op.a.length, 0);
  return (2 * same) / (x.length + y.length);
}

/**
 * A changed paragraph, read as a reader would: a sentence barely touched shows the words that changed, and one
 * rewritten shows whole, taken out and then as it reads now.
 */
function paragraphPieces(a: string, b: string): DiffPiece[] {
  const pieces: DiffPiece[] = [];
  const put = (kind: DiffPiece["kind"], text: string) => {
    if (!text) return;
    const last = pieces.at(-1);
    if (last?.kind === kind) last.text += text;
    else pieces.push({ kind, text });
  };
  for (const op of ops(sentences(a), sentences(b))) {
    const was = op.a.join(""), now = op.b.join("");
    if (op.kind === "same") put("same", now);
    else if (op.kind === "del" || op.kind === "add") put(op.kind, op.kind === "del" ? was : now);
  }
  // Pair a sentence taken out with the one added in its place, when they are near enough to show by word.
  const merged: DiffPiece[] = [];
  for (let k = 0; k < pieces.length; k++) {
    const piece = pieces[k]!, next = pieces[k + 1];
    if (piece.kind === "del" && next?.kind === "add" && likeness(piece.text, next.text) > 0.75) {
      for (const op of ops(words(piece.text), words(next.text))) {
        if (op.kind === "same") merged.push({ kind: "same", text: op.b.join("") });
        else merged.push({ kind: op.kind, text: (op.kind === "del" ? op.a : op.b).join("") });
      }
      k++;
    } else merged.push(piece);
  }
  return merged;
}

/** The later text line by line, with what changed since the earlier one marked in it. */
export function diffLines(before: string, after: string): DiffLine[] {
  const lines: DiffLine[] = [];
  const all = ops(before.split("\n"), after.split("\n"));
  let change = -1;
  for (let k = 0; k < all.length; k++) {
    const op = all[k]!;
    if (op.kind !== "same" && all[k - 1]?.kind !== "add" && all[k - 1]?.kind !== "del") change++;
    if (op.kind === "same") {
      for (const line of op.b) lines.push({ changed: false, pieces: [{ kind: "same", text: line }] });
      continue;
    }
    // Paragraphs taken out right before others were added are read, in order, as those paragraphs changed.
    const gone = op.kind === "del" ? op.a : [];
    const next = all[k + 1];
    const added = op.kind === "add" ? op.b : next?.kind === "add" ? (k++, next.b) : [];
    for (let i = 0; i < Math.max(gone.length, added.length); i++) {
      const was = gone[i], now = added[i];
      if (was !== undefined && now !== undefined && likeness(was, now) > 0.3) {
        lines.push({ changed: true, change, pieces: paragraphPieces(was, now) });
        continue;
      }
      if (was?.trim()) lines.push({ changed: true, change, pieces: [{ kind: "del", text: was }] });
      if (now !== undefined) lines.push({ changed: true, change, pieces: [{ kind: "add", text: now }] });
    }
  }
  return lines;
}
