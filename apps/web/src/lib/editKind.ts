import { REVISED_CHECK, type EditKind, type ThreadEdit } from "@scarlet/shared";
import type { TimeRange } from "@scarlet/timeline";
import { focusAround, type ProgressFocus } from "../components/player/SimpleProgress";
import { stripStandaloneUrls } from "../components/ui/Linked";
import { lengthLabel } from "./format";

const WORDS: Partial<Record<EditKind, string>> = {
  cut: "Cut", restore: "Put back", insert: "Insert", move: "Move", audio: "Audio", dip: "Music dip", voice: "Voice cleanup", zoom: "Zoom", reframe: "Reframe", text: "Text", broll: "B-roll", overlay: "Overlay", graphic: "Graphic", speed: "Speed", transition: "Transition", split: "Split edit",
};

/** One word for what an edit did, the same in the list, on the timeline and on the card. None for an assembly or a mix. */
export function editKindWord(edit: Pick<ThreadEdit, "kind">): string | undefined {
  return edit.kind && WORDS[edit.kind];
}

/**
 * The word at the end of an edit's row in a list, so every row has one: what it did ("Cut", "Audio", "B-roll"…),
 * "To do" for a marker left for the editor, "Check" for a spot Scarlet changed nothing at and asks the editor to
 * check, or "Edit" for an assembly or a mix of several things.
 */
export function editRowWord(edit: Pick<ThreadEdit, "kind" | "marker" | "onlyCheck" | "beforeCut">): string {
  if (edit.beforeCut) return "Cut";
  return editKindWord(edit) ?? (edit.marker ? "To do" : edit.onlyCheck ? "Check" : "Edit");
}

/**
 * Short title for an edit in the edits column, tooltips, timeline markers, and revision headers: prefers the edit's
 * concise label so rows match their card instead of truncating a longer summary sentence.
 */
export function editRowTitle(edit: Pick<ThreadEdit, "label" | "summary">): string {
  return edit.label.trim() || edit.summary?.trim() || edit.label;
}

/** The card shows why Scarlet made the edit and what to check. */
export function editNote(edit: Pick<ThreadEdit, "label" | "check" | "summary" | "reason" | "recheck" | "marker" | "todo" | "reviewSays">, reviewFirst = false): string {
  // A marker changed nothing the editor sees or hears: what it asks of them is the point, so it comes first. A revision
  // only says it was revised, so what the marker asks is kept apart from it.
  const todo = edit.marker ? edit.todo ?? (edit.check !== REVISED_CHECK ? edit.check : undefined) : undefined;
  if (todo) {
    const why = edit.reason || edit.summary;
    const asks = !why || said(todo, why) ? todo : said(why, todo) ? why : `${endSentence(todo)} ${endSentence(why)}`;
    // What Scarlet raised about the marker since, such as the clip it found for the spot, is the latest word on it and
    // reads first: the marker's own words would otherwise be all its card says.
    const raised = edit.recheck && edit.check && edit.check !== REVISED_CHECK && !said(asks, edit.check) ? edit.check : undefined;
    return raised ? `${endSentence(raised)} ${endSentence(asks)}` : asks;
  }
  // A located review starts with what the editor should look for in the passage. The card says where that passage is
  // now, so times the words gave in an older clock are left out.
  if (reviewFirst && edit.check) {
    const why = edit.reason || edit.summary || edit.label;
    const look = edit.reviewSays || edit.check;
    return said(why, look) ? why : `${endSentence(look)} ${endSentence(why)}`;
  }
  if (edit.reason) {
    if (!edit.check || edit.reason.includes(edit.check)) return edit.reason;
    return `${/[.!?]$/.test(edit.reason) ? edit.reason : `${edit.reason}.`} ${edit.check}`;
  }
  // Older summaries may already include the original review cue. A later doubt still needs to be shown.
  if (edit.summary && edit.recheck && edit.check) return `${edit.summary.replace(/[.!?]*$/, ".")} ${edit.check.replace(/[.!?]*$/, ".")}`;
  if (edit.summary) return edit.summary;
  return edit.check ? `${edit.label.replace(/[.!?]+$/, "")}. ${edit.check}` : edit.label;
}

const endSentence = (text: string) => /[.!?]$/.test(text) ? text : `${text}.`;

/** Whether a sentence already says a few words, whatever their case, spacing and closing stop. */
function said(sentence: string | undefined, words: string) {
  const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "").trim();
  const needle = plain(words);
  return !!sentence && !!needle && plain(sentence).includes(needle);
}

/** Remove a check sentence that is already repeated verbatim inside the card's note. */
function stripDuplicate(text: string, phrase: string): string {
  const clean = phrase.trim().replace(/[.!?]+$/, "").trim();
  if (!clean) return text;
  if (said(clean, text)) return "";
  const pattern = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  const re = new RegExp(`(?:^|\\s)${pattern}[.!?]?(?=$|\\s)`, "gi");
  return text.replace(re, " ").replace(/\s+([.,;:!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
}

/**
 * Keeps a review cue as a complete, properly capitalized sentence under the Review label,
 * stripping only a redundant label prefix such as "Check: " or "Review: ".
 */
export function checkBody(text: string): string {
  const cue = text.trim();
  const stripped = cue.replace(/^(?:check|review)\s*[:–—]\s*(?=\S)/i, "");
  if (!stripped) return text;
  if (stripped === cue) return cue;
  // Capitalize a lowercase sentence start after a stripped label prefix without altering URLs or camelCase names.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(stripped)) return stripped;
  return stripped.replace(/^\p{Ll}(?!\p{Lu})/u, ch => ch.toUpperCase());
}

export interface EditCardCheck {
  text: string;
  range?: TimeRange;
  index: number;
}

export interface EditCardContent {
  /** Flagged items the editor should look at or listen for, shown on distinct lines. */
  checks: EditCardCheck[];
  /** Concise plain-English note (why the edit was made, or what a to-do asks), cleaned of duplicate checks and bare URL lists. */
  note?: string;
}

/**
 * Structured text slots for an applied edit's card: separates what to check from the plain note and strips bare
 * source-URL sentences from ordinary edits (to-do markers keep links intact when Scarlet found a requested link).
 */
export function editCardContent(
  edit: Pick<ThreadEdit, "label" | "check" | "checks" | "summary" | "reason" | "recheck" | "marker" | "todo" | "reviewSays" | "reviewRange">,
  reviewFirst = false,
): EditCardContent {
  const cleanProse = (raw: string) => stripStandaloneUrls(raw);
  const checks: EditCardCheck[] = [];
  const multi = edit.checks && edit.checks.length > 1 ? edit.checks : undefined;

  if (multi) {
    multi.forEach((cue, i) => {
      const raw = cue.reviewSays ?? cue.check;
      const body = edit.marker ? raw.trim() : cleanProse(raw);
      checks.push({ text: body || raw.trim(), range: reviewFirst ? cue.reviewRange : undefined, index: i });
    });
    let noteText = edit.reason || edit.summary || "";
    for (const cue of multi) {
      noteText = stripDuplicate(noteText, cue.reviewSays ?? cue.check);
      if (cue.reviewSays) noteText = stripDuplicate(noteText, cue.check);
    }
    const note = noteText ? (edit.marker ? noteText.trim() : cleanProse(noteText)) || undefined : undefined;
    return { checks, ...(note && { note }) };
  }

  // A to-do marker's ask stays as the card's main note; any later update Scarlet raised about it sits on a check line
  // above and keeps inline links intact when Scarlet found a requested link.
  const todo = edit.marker ? edit.todo ?? (edit.check !== REVISED_CHECK ? edit.check : undefined) : undefined;
  if (todo) {
    const why = edit.reason || edit.summary;
    const asks = !why || said(todo, why) ? todo : said(why, todo) ? why : `${endSentence(todo)} ${endSentence(why)}`;
    if (edit.recheck && edit.check && edit.check !== REVISED_CHECK && !said(asks, edit.check)) {
      checks.push({ text: edit.check.trim(), index: 0 });
    }
    const note = asks.trim() || undefined;
    return { checks, ...(note && { note }) };
  }

  // A real review check (not the "Revised" sentinel) gets its own prominent check line.
  const hasRealCheck = !!edit.check && edit.check !== REVISED_CHECK;
  if (hasRealCheck) {
    const rawCheck = (reviewFirst && edit.reviewSays) || edit.check!;
    const cleaned = cleanProse(rawCheck);
    checks.push({ text: cleaned || rawCheck.trim(), range: reviewFirst ? edit.reviewRange : undefined, index: 0 });
    let noteText = edit.reason || edit.summary || "";
    noteText = stripDuplicate(noteText, rawCheck);
    if (edit.reviewSays && edit.check) noteText = stripDuplicate(noteText, edit.check);
    const note = noteText ? cleanProse(noteText) || undefined : undefined;
    return { checks, ...(note && { note }) };
  }

  const rawNote = edit.reason || edit.summary || edit.label;
  const note = rawNote ? cleanProse(rawNote) || undefined : undefined;
  return { checks, ...(note && { note }) };
}

/**
 * Where an edit sits on the timeline, drawn for what it did. A removal has no frames left, so a line marks its join.
 * Footage put back reads as added. Anything else keeps its footage, so After plays it: it's outlined and named, never
 * hatched like removed footage. `name` names a moment's band for all of its edits.
 */
export function editFocus(edit: ThreadEdit, duration: number, name?: string, key?: string): ProgressFocus | undefined {
  const word = editKindWord(edit);
  // A marker at a point took nothing out, so it isn't drawn or named as a cut.
  if (edit.at !== undefined) return focusAround({ start: edit.at, end: edit.at }, duration, name ?? word ?? (edit.marker ? undefined : "Cut"),
    edit.marker ? { tone: "kept", key } : { key });
  const restored = edit.kind === "restore";
  // A moment is named as its card is ("2 edits"), and an assembly or a mix as its row is ("Edit"): a band is never blank.
  return focusAround(edit.range, duration, restored ? `Put back · ${lengthLabel(edit.range.end - edit.range.start)}` : name ?? editRowWord(edit),
    { tone: restored ? "added" : "kept", key });
}
