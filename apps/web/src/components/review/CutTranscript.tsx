import { Fragment, useMemo, useState, type ReactNode } from "react";
import { timelineDuration, withHandles, type MediaAsset, type TimeRange, type Timeline } from "@scarlet/timeline";
import { cutWords, type MappedWord } from "../../lib/transcriptMap";
import { useTranscriptWindow } from "../transcript/useTranscriptWindow";
import { Icon } from "../ui/primitives";
import { EditCardRow } from "./EditCardRow";

function Words({ items }: { items: MappedWord[] }) {
  return <>{items.map(({ word, index }, i) => <Fragment key={index}>{i > 0 && " "}{word.text}</Fragment>)}</>;
}

/** The words before, inside and after `range` on `timeline`, from the transcript pages the review already reads. */
function useCutPassage(timeline: Timeline, media: MediaAsset[], range: TimeRange) {
  const window = useMemo(() => withHandles(range, PASSAGE_HANDLES, timelineDuration(timeline)), [range.start, range.end, timeline]);
  const { transcripts, loading, error, retry } = useTranscriptWindow(undefined, timeline, media, window, true);
  const parts = useMemo(() => {
    const before: MappedWord[] = [], removed: MappedWord[] = [], after: MappedWord[] = [];
    for (const word of cutWords(timeline, transcripts)) {
      const p = word.placements[0]!;
      const mid = (p.start + p.end) / 2;
      if (mid < window.start || mid >= window.end) continue;
      if (mid < range.start) before.push(word);
      else if (mid < range.end) removed.push(word);
      else after.push(word);
    }
    return { before, removed, after };
  }, [timeline, transcripts, range.start, range.end, window]);
  return { ...parts, loading, pending: loading && !transcripts.length, error, retry };
}

/** Keep both edges of a long removal visible between the words that meet at the join. */
const LINE_WORDS = 10;
const read = (words: MappedWord[]) => words.map(w => w.word.text).join(" ");
const leadIn = (words: MappedWord[]) => words.length ? `…${read(words.slice(-3))}` : "";
function tail(words: MappedWord[]) {
  if (!words.length) return "";
  const shown = words.slice(0, 6);
  const stop = shown.findIndex(endsSentence);
  return stop < 0 ? read(shown) + "…" : read(shown.slice(0, stop + 1));
}

function cutElsewhere(word: MappedWord, others: TimeRange[]) {
  const mid = midOf(word);
  return others.some(r => mid >= r.start && mid < r.end);
}

/**
 * Before plays the original passage. After also skips neighboring removals, so take its context
 * from the nearest surviving words, by occurrence rather than by matching repeated text.
 */
export function CutWordsLine({ timeline, media, range, length, others = [], showAfter = true, fallbackNote }: {
  timeline: Timeline; media: MediaAsset[]; range: TimeRange; length: string; others?: TimeRange[]; showAfter?: boolean; fallbackNote?: ReactNode;
}) {
  const { before, removed, after, loading, error } = useCutPassage(timeline, media, range);
  const kept = (word: MappedWord) => !cutElsewhere(word, others);
  const left = leadIn(before.filter(kept)), right = tail(after.filter(kept));
  const full = loading || error ? "" : read(removed);
  const shown = full && removed.length > LINE_WORDS
    ? `${read(removed.slice(0, LINE_WORDS / 2))} … ${read(removed.slice(-LINE_WORDS / 2))}` : full;
  // A wordless gap needs speech on both sides to show a join. At either end of a clip
  // a spoken cut can still show the remaining side. Never guess at missing transcript pages.
  if (!showAfter || loading || error || !(left || right) || (!full && !(left && right))) {
    return <><EditCardRow label="Cut"><p className="edit-card-what" title={full || length}>
      {shown ? <del className="review-removed">“{shown}”</del> : length}
    </p></EditCardRow>{fallbackNote}</>;
  }
  const lead = leadIn(before), end = tail(after);
  const result = [left, right].filter(Boolean).join(" ");
  return <>
    <EditCardRow label="Before"><p className="edit-card-what" title={[lead, full || length, end].filter(Boolean).join(" ")}>
      {lead && lead + " "}<del className="review-removed"><Icon name="scissors" size={13} />{shown || length}</del>{end && " " + end}
    </p></EditCardRow>
    <EditCardRow label="After"><p className="edit-card-what" title={result}>{result}</p></EditCardRow>
  </>;
}

/** An edit card reads at least this many words either side of its cut, a whole sentence or more, and at most CONTEXT_MOST. */
const CONTEXT_LEAST = 12;
const CONTEXT_MOST = 32;
/** Up to this many removed words show inline in the cut's mark. More fold into it, and the mark gives their length instead. */
const SHOW_REMOVED = 8;
/** Seconds of transcript read either side of the cut, enough for a sentence or two. */
const PASSAGE_HANDLES = 20;

const endsSentence = ({ word }: MappedWord) => /[.?!…]["”’)\]]*$/.test(word.text.trim());

/** The kept words before a cut, back to a sentence start at least CONTEXT_LEAST words away. */
export function sentencesBefore(words: MappedWord[]) {
  let start = Math.max(0, words.length - CONTEXT_MOST);
  for (let i = words.length - 2; i >= start; i--) {
    if (endsSentence(words[i]!) && words.length - (i + 1) >= CONTEXT_LEAST) { start = i + 1; break; }
  }
  const items = words.slice(start);
  // Unless it starts right after a sentence ends, the excerpt starts partway through one.
  return { items, clipped: items.length > 0 && !(start > 0 && endsSentence(words[start - 1]!)) };
}

/** The kept words after a cut, through a sentence end at least CONTEXT_LEAST words in. */
export function sentencesAfter(words: MappedWord[]) {
  let end = Math.min(words.length, CONTEXT_MOST);
  for (let i = 0; i < end; i++) {
    if (endsSentence(words[i]!) && i + 1 >= CONTEXT_LEAST) { end = i + 1; break; }
  }
  const items = words.slice(0, end);
  return { items, clipped: items.length > 0 && !endsSentence(items.at(-1)!) };
}

const midOf = ({ placements: [p] }: MappedWord) => (p!.start + p!.end) / 2;

/** Kept words, with any that another edit removed shown in quieter red. */
function KeptRun({ items, others }: { items: MappedWord[]; others: TimeRange[] }) {
  const runs: { other: boolean; items: MappedWord[] }[] = [];
  for (const word of items) {
    const other = cutElsewhere(word, others);
    const last = runs.at(-1);
    if (last && last.other === other) last.items.push(word);
    else runs.push({ other, items: [word] });
  }
  return <>{runs.map((run, i) => {
    const words = <Words items={run.items} />;
    return <Fragment key={run.items[0]!.index}>{i > 0 && " "}{run.other
      ? <del className="review-removed is-other" title="Cut by another edit">{words}</del>
      : <span className="review-kept">{words}</span>}</Fragment>;
  })}</>;
}

/** Where a cut joins, and how long it ran: "✂ 3:41". Shown on its own while the words around it load. */
export function CutMark({ length }: { length: string }) {
  return <span className="edit-passage-cut"><Icon name="scissors" size={12} />{length}</span>;
}

/**
 * What a cut takes out, read in full sentences: the sentence before it, a mark where it joins, and the sentence after, so
 * the join reads as it will sound. A few removed words show in the mark. More fold into it, and it opens them.
 */
export function EditPassage({ timeline, media, range, length, others = [], current = false }: {
  timeline: Timeline; media: MediaAsset[]; range: TimeRange; length: string; others?: TimeRange[]; current?: boolean;
}) {
  const { before, removed, after, pending, error, retry } = useCutPassage(timeline, media, range);
  const [open, setOpen] = useState(false);
  const lead = sentencesBefore(pending ? [] : before), tail = sentencesAfter(pending ? [] : after);
  const folds = !current && removed.length > SHOW_REMOVED;
  const removedWords = <del className="review-removed"><Words items={removed} /></del>;
  const mark = current ? <Words items={removed} /> : folds
    ? <button type="button" className="edit-passage-cut" aria-expanded={open} onClick={() => setOpen(o => !o)}
      title={open ? "Hide the cut words" : `Show the ${removed.length} cut words`}><Icon name="scissors" size={12} />{length}</button>
    : removed.length ? <span className="edit-passage-cut is-words" title={length}><Icon name="scissors" size={12} />{removedWords}</span>
    : <CutMark length={length} />;
  return <div className="edit-passage" role="group" aria-label={current ? "Words in the current passage" : "Words cut here"}>
    <p className="review-spoken">
      {lead.items.length > 0 && <>{lead.clipped && "… "}<KeptRun others={others} items={lead.items} />{" "}</>}
      {mark}
      {folds && open && <>{" "}{removedWords}</>}
      {tail.items.length > 0 && <>{" "}<KeptRun others={others} items={tail.items} />{tail.clipped && " …"}</>}
      {/* Until the words arrive the passage says so: a lone mark reads as a cut with nothing said around it. */}
      {pending && <>{" "}<span className="edit-passage-wait working-text" role="status">Loading the words…</span></>}
      {error && <>{" "}<button type="button" className="btn-quiet" onClick={retry}>Retry transcript</button></>}
    </p>
  </div>;
}
