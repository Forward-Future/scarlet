import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { TranscriptionStatus } from "../media/TranscriptionAction";
import { formatDisplayRange, formatDisplayTime, type TimelineDisplayClock } from "../../lib/timelineDisplayClock";
import { clock, clockRange } from "../../lib/format";
import { isComposing, mediaPlaying, releaseTextField } from "../../lib/hotkeys";
import { player } from "../../lib/player";
import { cutText } from "@scarlet/shared";
import { firstIndexBy, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { cutWords, followWords, mapWords, sourceWords, selectionRange, indexWordTimes, type MappedWord } from "../../lib/transcriptMap";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { useShownCutStore } from "../../stores/shownCut";
import { useUiStore, type AgentContext } from "../../stores/ui";
import { EmptyState, Icon, Spinner } from "../ui/primitives";

import { indexSearchWords, searchTerms } from "./transcriptSearch";
import { SECTION_GAP_SECONDS, transcriptTurns } from "./transcriptTurns";
import { useTranscriptWindow } from "./useTranscriptWindow";

const emptyMedia: MediaAsset[] = [];
const WHOLE = { start: 0, end: Infinity };
const INLINE_PAUSE_SECONDS = 3;
/** Compact pause label for inline gap pills and silence section dividers. */
function formatPause(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 10 || rem < 5) return `${m}m`;
  return `${m}m ${rem}s`;
}

// With its clip, since the video can play a word twice.
const wordKey = (w: MappedWord) => JSON.stringify([w.mediaId, w.placements[0]?.clipId, w.segmentId, w.indexInSegment]);

/** Whether the list is scrolled to where this word isn't in view. */
const outOfView = (list: Element, node: Element) => {
  const box = list.getBoundingClientRect(), word = node.getBoundingClientRect();
  return word.top < box.top || word.bottom > box.bottom;
};

/** How far down the list this word is. */
const depthOf = (list: Element, node: Element) => node.getBoundingClientRect().top - list.getBoundingClientRect().top;

/** Moves the player itself, for a transcript on a page that doesn't take its seeks. */
const seekPlayer = (time: number, play?: boolean) => {
  player.seek(time);
  if (play) player.play();
};

// Keep the seek in the version supplying the words. Only its printed time follows the monitor's clock.
function transcriptTime(time: number, displayClock?: TimelineDisplayClock) {
  if (!displayClock) return clock(time);
  const sample = displayClock.sample(time);
  return sample.cutOffset === undefined ? clock(sample.time) : formatDisplayTime(time, displayClock);
}

// The selection and the current sentence move independently over the same words. Touch only
// the ends that changed, even when the editor extends a selection through several paragraphs.
function highlightRange(nodes: NodeListOf<HTMLElement>, mark: (node: HTMLElement, on: boolean) => void) {
  let first = 0, last = -1;
  const paint = (a: number, b: number, on: boolean) => {
    for (let i = a; i <= b; i++) if (nodes[i]) mark(nodes[i]!, on);
  };
  return (start: number, end: number) => {
    paint(first, Math.min(last, start - 1), false);
    paint(Math.max(first, end + 1), last, false);
    paint(start, Math.min(end, first - 1), true);
    paint(Math.max(start, last + 1), end, true);
    first = start;
    last = end;
  };
}

// Word text and timing stay fixed across playback, searches and selection changes.
const WordParagraph = memo(function WordParagraph({ words, displayClock }: {
  words: MappedWord[]; displayClock?: TimelineDisplayClock;
}) {
  return <p className="reading-passage">{words.map((w, i) => {
    const key = wordKey(w);
    const prev = words[i - 1];
    const gap = prev && prev.mediaId === w.mediaId && prev.placements[0] && w.placements[0]
      ? w.placements[0].start - prev.placements[0].end
      : 0;
    const pause = gap >= INLINE_PAUSE_SECONDS ? formatPause(gap) : undefined;
    return <Fragment key={key}>{i > 0 && " "}{pause && <><span className="reading-pause" data-pause={pause} aria-hidden="true" title={`${pause} pause`} />{" "}</>}<span data-w={w.index} data-word-key={key} data-cut={w.cut ? "" : undefined} role="button" tabIndex={-1}
      data-log-label="Transcript word" data-log-control="transcript-word" aria-label={w.cut ? `${w.word.text} (unused in edit)` : w.word.text}
      className={`rounded px-px py-0.5 -mx-px cursor-pointer hover:bg-raised data-[current]:bg-hi data-[current]:text-bg data-[current]:hover:bg-hi ${w.cut ? "line-through text-dim decoration-dim/70" : "text-fg"}`}
      title={w.cut ? `Unused in edit · source ${clock(w.word.start)}` : `${transcriptTime(w.placements[0]!.start, displayClock)}${w.word.speaker ? ` · ${w.word.speaker}` : ""}`}>
      {w.word.text}
    </span></Fragment>;
  })}</p>;
});

const TranscriptTurns = memo(function TranscriptTurns({ groups, assets, hasVoices, severalRecordings, displayClock, onSeek }: {
  groups: ReturnType<typeof transcriptTurns>; assets: MediaAsset[]; hasVoices: boolean; severalRecordings: boolean;
  displayClock?: TimelineDisplayClock; onSeek(time: number): void;
}) {
  return groups.map((g, gi) => {
    const first = g.words[0];
    if (!first) return null;
    const prev = groups[gi - 1];
    const prevLast = prev?.words.at(-1);
    const recordingChanged = !!prev && first.mediaId !== prev.words[0]?.mediaId;
    const gapSeconds = prevLast && first.placements[0] && prevLast.placements[0] && !recordingChanged
      ? first.placements[0].start - prevLast.placements[0].end
      : 0;
    const longGap = gapSeconds >= SECTION_GAP_SECONDS;
    const speakerChanged = !prev || recordingChanged || g.voice !== prev.voice;
    const showSpeaker = hasVoices && (speakerChanged || (longGap && !!g.voice));
    const label = first.placements[0] && transcriptTime(first.placements[0].start, displayClock);
    return (
      <Fragment key={wordKey(first)}>
        {severalRecordings && (gi === 0 || recordingChanged) && (
          <p className="transcript-source-label">
            <span title={assets.find(asset => asset.id === first.mediaId)?.name}>{assets.find(asset => asset.id === first.mediaId)?.name}</span>
          </p>
        )}
        {longGap && (
          <div className="transcript-gap-break" data-gap-label={`${formatPause(gapSeconds)} silence`} aria-hidden="true" />
        )}
        <div className="reading-turn" data-speaker-change={showSpeaker && gi > 0 && !recordingChanged && !longGap ? "" : undefined} data-gap={longGap ? "long" : undefined}>
          <div className="reading-turn-head">
            {first.placements[0] && (
              <button tabIndex={-1} className="reading-time" onClick={() => onSeek(first.placements[0]!.start)} aria-label={`Seek to ${label}`}>
                {label}
              </button>
            )}
          </div>
          <div className="reading-turn-body">
            {showSpeaker && (
              <span className="reading-speaker" data-known={!!g.voice}>
                <i aria-hidden="true" data-tone={g.voice === "me" ? "host" : g.voice ? String((g.tone ?? 0) % 4) : "unknown"} />
                {g.voice || "Voice unclear"}
              </span>
            )}
            {g.paragraphs.map(paragraph => (
              <WordParagraph key={wordKey(paragraph[0]!)} words={paragraph} displayClock={displayClock} />
            ))}
          </div>
        </div>
      </Fragment>
    );
  });
});

/**
 * The simple view's Transcript column beside the player, which heads it: a search field, then the words alone, set as
 * the chat is, with no toolbar, figures, key box or notes (the chat already holds those).
 */
export function TranscriptPane({ source, draft, displayClock, onSeek = seekPlayer, onAsk }: {
  draft?: Timeline; displayClock?: TimelineDisplayClock; source?: MediaAsset;
  /** Place the playhead at this time, and with `play` play the side on screen from there. */
  onSeek?(time: number, play?: boolean): void;
  onAsk(words: AgentContext): void;
}) {
  const project = useProjectStore(s => s.current?.project);
  const projectMedia = useProjectStore(s => s.current?.media ?? emptyMedia);
  // The working cut on screen, which holds while the video plays, so the words lit are the ones heard.
  const projectTimeline = useShownCutStore(s => s.timeline);
  const setAgentContext = useUiStore((s) => s.setAgentContext);
  const focusComposer = useUiStore((s) => s.focusComposer);
  /** The words chosen, by their place among the words they were chosen from. */
  const [selected, setSelected] = useState<{ words: MappedWord[]; from: number; to: number } | null>(null);
  const [showCut, setShowCut] = useState(false);
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const dragging = useRef(false);
  const anchor = useRef<{ words: MappedWord[]; index: number } | null>(null);
  const moved = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const wordNodes = useRef<NodeListOf<HTMLElement> | undefined>(undefined);
  /** The words those are. */
  const shownWords = useRef<MappedWord[]>([]);
  const keyboardStops = useRef<HTMLElement[] | undefined>(undefined);
  const userScrolledAt = useRef(0);
  /** The editor scrolled away from the playhead's word, to read somewhere else. */
  const away = useRef(false);
  /** The word being read when a save last gave the list new words: its place in the last list that had it, how far down it was, and what was put there. */
  const held = useRef<{ words: MappedWord[]; index: number; depth: number; node: HTMLElement }>(undefined);
  /** The search match last brought into view. */
  const broughtMatch = useRef<{ terms: string[]; hit: number }>(undefined);

  const timeline = draft ?? projectTimeline ?? null;
  // The whole transcript is read at once, so it can be searched and scrolled end to end.
  const page = useTranscriptWindow(source, timeline, projectMedia, WHOLE);
  const { assets, transcripts, from, to } = page;
  const words = useMemo(() => {
    let mapped: MappedWord[] = [];
    if (source && transcripts[0]) {
      mapped = sourceWords(transcripts[0]);
      if (showCut && timeline) {
        const cut = mapWords(transcripts[0], timeline, source.id);
        mapped = mapped.map((word, i) => ({ ...word, cut: cut[i]!.cut }));
      }
    } else if (timeline) mapped = cutWords(timeline, transcripts);
    return mapped.filter(w => {
      const p = w.placements[0]!;
      return p.start < to && (p.end > from || p.start >= from);
    }).map((w, index) => ({ ...w, index }));
  }, [transcripts, source?.id, showCut, timeline, from, to]);
  const groups = useMemo(() => transcriptTurns(words), [words]);
  // Voices are named only where there are at least two distinct identified voices to tell apart.
  const hasVoices = useMemo(() => new Set(groups.map(g => g.voice).filter(Boolean)).size > 1, [groups]);
  const hasHours = (displayClock?.duration ?? words.at(-1)?.placements[0]?.start ?? 0) >= 3600;
  // Recordings are named only where the words come from more than one.
  const severalRecordings = useMemo(() => !source && new Set(words.map(w => w.mediaId)).size > 1, [source, words]);
  // A save gives the list new words. What the editor chose, pressed or was reading in an earlier one is found in this one.
  const whereNow = useMemo(() => {
    const lists = new Map<MappedWord[], ReturnType<typeof followWords>>([[words, index => index]]);
    return (was: MappedWord[], index: number, inOrder?: boolean) => {
      let follow = lists.get(was);
      if (!follow) lists.set(was, follow = followWords(was, words));
      return follow(index, inOrder);
    };
  }, [words]);
  // Of the words chosen, those the video still plays stay chosen. When all were moved, those still together are chosen where they went.
  const sel = useMemo(() => {
    if (!selected) return null;
    const { words: was, from, to } = selected, chosen = was.slice(Math.min(from, to), Math.max(from, to) + 1);
    let left = chosen.flatMap(w => whereNow(was, w.index, true) ?? []);
    if (!left.length) left = chosen.flatMap(w => whereNow(was, w.index) ?? []).filter((at, i, all) => at === all[0]! + i);
    if (!left.length) return null;
    return from <= to ? { from: left[0]!, to: left.at(-1)! } : { from: left.at(-1)!, to: left[0]! };
  }, [selected, whereNow]);
  const setSel = (span: { from: number; to: number } | null) => setSelected(span && { words, ...span });
  /** This word in the list on screen, or in the last list that had it. */
  const latest = ({ words: was, index }: { words: MappedWord[]; index: number }) => {
    const at = whereNow(was, index);
    return at === undefined ? { words: was, index } : { words, index: at };
  };
  // Followed from an older list, a word that is cut would be found in a cold open made since, as if it had been moved there.
  useLayoutEffect(() => {
    if (anchor.current) anchor.current = latest(anchor.current);
    if (selected && sel && sel.to - sel.from === selected.to - selected.from) setSel(sel);
  }, [words]);
  /** Whether the list is still where a save left it. */
  const isHeld = () => !!held.current && Math.abs(depthOf(listRef.current!, held.current.node) - held.current.depth) < 1;
  // WebKit doesn't hold a list's place when the words above it change. The word at the top, and the one with the keys,
  // are read off the list while it still has the words before. Until the editor scrolls, the word stays the same one for
  // every save: each sets the lines anew, and the first word of the top line is a little earlier every time.
  const before = useMemo(() => {
    const list = listRef.current, nodes = wordNodes.current, was = shownWords.current;
    if (!list || !nodes?.length) return;
    const index = Math.min(firstIndexBy(was, w => depthOf(list, nodes[w.index]!) >= 0), was.length - 1);
    const keys = document.activeElement;
    return { words: was, place: isHeld() ? held.current! : { words: was, index, depth: depthOf(list, nodes[index]!) },
      keys: keys instanceof HTMLElement && list.contains(keys) ? keys.dataset.w : undefined };
  }, [words]);
  const selectedFrom = sel ? Math.min(sel.from, sel.to) : 0;
  const selectedTo = sel ? Math.max(sel.from, sel.to) : -1;
  const highlightSelection = useRef<ReturnType<typeof highlightRange> | undefined>(undefined);
  useLayoutEffect(() => {
    wordNodes.current = listRef.current?.querySelectorAll<HTMLElement>("[data-w]");
    shownWords.current = words;
    keyboardStops.current = undefined;
    highlightSelection.current = wordNodes.current && highlightRange(wordNodes.current,
      (node, on) => node.classList.toggle("bg-hi-dim", on));
    return () => highlightSelection.current?.(0, -1);
  }, [words, page.loading]);
  useLayoutEffect(() => {
    highlightSelection.current?.(selectedFrom, selectedTo);
  }, [words, page.loading, selectedFrom, selectedTo]);
  // A cut that opens or closes takes the playhead with it: its version's words are placed as a newly opened transcript's.
  useLayoutEffect(() => {
    away.current = false;
    userScrolledAt.current = 0;
  }, [draft?.version]);
  useLayoutEffect(() => {
    const nodes = wordNodes.current;
    held.current = undefined;
    if (!nodes?.length) return;
    const at = indexWordTimes(words);
    let previous: HTMLElement | undefined;
    const near = highlightRange(nodes, (node, on) => node.toggleAttribute("data-near", on));
    // Consecutive words usually share a sentence. Only touch words entering or leaving the highlight.
    const highlight = (i: number) => {
      const ends = (k: number) => /[.?!…]["”’)]*$/.test(words[k]?.word.text ?? "");
      let a = Math.max(0, i), b = i;
      while (a > 0 && i - a < 30 && !ends(a - 1)) a--;
      while (b >= 0 && b < words.length - 1 && b - i < 30 && !ends(b)) b++;
      near(a, b);
    };
    const update = ({ time, playing }: ReturnType<typeof usePlayerStore.getState>, opening = false) => {
      const index = at(time);
      const next = nodes[index];
      if (next === previous) return;
      previous?.removeAttribute("data-current");
      next?.setAttribute("data-current", "");
      previous = next;
      highlight(next ? index : -1);
      // New words, as when Scarlet saves an edit, leave the list where the editor is reading.
      if (!next || (opening ? away.current : Date.now() - userScrolledAt.current < 2500)) return;
      away.current = false;
      const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (playing) next.scrollIntoView({ block: "center", behavior: opening || still ? "auto" : "smooth" });
      // Moved by a pick on the timeline or a skip: brought into view if it went out of it.
      else if (listRef.current && outOfView(listRef.current, next)) next.scrollIntoView({ block: "center" });
    };
    const list = listRef.current;
    if (list && before) {
      /** This word of an earlier list, or else the nearest one after it, or before it, that the video still plays. */
      const nodeOf = (was: MappedWord[], index: number) => {
        const plays = (w: MappedWord) => whereNow(was, w.index) !== undefined;
        const word = was.slice(index).find(plays) ?? was.slice(0, index).findLast(plays);
        return word && nodes[whereNow(was, word.index)!];
      };
      const { place, keys } = before, node = nodeOf(place.words, place.index);
      // With none of the words before in it, this is a newly opened transcript.
      if (!node) away.current = false;
      // At its very top the list stays there, so footage put back at the start shows.
      else if (list.scrollTop > 0) {
        list.scrollTop += depthOf(list, node) - place.depth;
        held.current = { ...latest(place), depth: place.depth, node };
      }
      // The keys stay with their word. Never pull them back from another field.
      if (keys !== undefined && document.activeElement === document.body) nodeOf(before.words, Number(keys))?.focus({ preventScroll: true });
    }
    // Place a newly opened transcript directly at the playhead, even late in a long recording.
    update(usePlayerStore.getState(), true);
    const unsubscribe = usePlayerStore.subscribe(state => update(state));
    return () => { unsubscribe(); previous?.removeAttribute("data-current"); highlight(-1); };
  }, [words]);

  // One list of terms both finds the matches and says when the search is a new one.
  const terms = useMemo(() => searchTerms(query), [query]);
  const find = useMemo(() => indexSearchWords(words), [words]);
  const hits = useMemo(() => find(terms), [find, terms]);
  const shownHit = hits.length ? Math.min(hit, hits.length - 1) : -1;
  // Typing another letter often keeps most of the same matches. Leave those words alone.
  const marked = useRef(new Set<HTMLElement>());
  useLayoutEffect(() => {
    const nodes = wordNodes.current;
    const next = new Set<HTMLElement>();
    for (const { start, end } of hits) {
      for (let i = start; i < end; i++) {
        const node = nodes?.[i];
        if (node) next.add(node);
      }
    }
    for (const node of marked.current) if (!next.has(node)) node.removeAttribute("data-match");
    for (const node of next) if (!marked.current.has(node)) node.setAttribute("data-match", "");
    marked.current = next;
  }, [hits]);
  // Stepping between hits only repaints the old and new active words.
  useLayoutEffect(() => {
    const match = hits[shownHit], nodes = wordNodes.current;
    if (!match || !nodes) { broughtMatch.current = undefined; return; }
    const { start } = match;
    // A word in two overlapping phrases takes the later match's highlight, as when marking the hits in order.
    const end = Math.min(match.end, hits[shownHit + 1]?.start ?? nodes.length);
    for (let i = start; i < end; i++) nodes[i]?.setAttribute("data-match", "current");
    // The editor's search or step brings its match into view. New words don't, once they have all been read.
    if (broughtMatch.current?.terms !== terms || broughtMatch.current.hit !== hit) {
      userScrolledAt.current = Date.now();
      nodes[start]?.scrollIntoView({ block: "center" });
    }
    if (!page.loading) broughtMatch.current = { terms, hit };
    return () => {
      for (let i = start; i < end; i++) {
        const node = nodes[i];
        if (node?.getAttribute("data-match") === "current") node.setAttribute("data-match", "");
      }
    };
  }, [hits, shownHit, terms]);
  // Enter places the playhead on the match in view, then steps on to the next; Space plays from the words found.
  const placed = useRef(false);
  const goToHit = (step: 1 | -1, advance = false) => {
    if (!hits.length) return;
    const next = placed.current || advance ? (shownHit + step + hits.length) % hits.length : shownHit;
    placed.current = true;
    setHit(next);
    const word = words[hits[next]!.start];
    if (word?.placements[0]) onSeek(word.placements[0].start);
  };

  if (!project) return null;
  if (!assets.length) return <EmptyState icon="diff" title="No speech in the video yet" body="Add footage with sound and its words show here." />;
  // A file with no transcript yet is said after the words, plainly: Media is where a transcription is started.
  const status = assets.filter(asset => !asset.transcriptId).map(asset => (
    <p key={asset.id} className="transcript-missing">
      <span className="text-muted min-w-0 truncate" title={asset.name}>{asset.name}</span>
      <TranscriptionStatus asset={asset} />
    </p>
  ));

  const range = sel ? selectionRange(words, sel.from, sel.to) : null;
  const wordAt = (target: EventTarget) => {
    const index = target instanceof HTMLElement ? target.dataset.w : undefined;
    return index === undefined ? undefined : words[Number(index)];
  };

  const playWord = (word: MappedWord) => {
    const placement = word.placements[0];
    if (placement) onSeek(placement.start, true);
  };

  /** The word last pressed, which a drag and Shift + click choose from. */
  const pressed = () => anchor.current ? whereNow(anchor.current.words, anchor.current.index) : undefined;
  const onWordDown = (i: number, shift: boolean) => {
    dragging.current = true;
    const start = pressed();
    if (shift && start !== undefined) {
      setSel({ from: start, to: i });
    } else {
      anchor.current = { words, index: i };
      setSel(null);
    }
    moved.current = false;
  };
  const onWordEnter = (i: number) => {
    const start = pressed();
    // A press alone chooses nothing. Once words are chosen, coming back to the first one leaves just that.
    if (dragging.current && start !== undefined && (i !== start || moved.current || sel)) {
      moved.current = true;
      setSel({ from: start, to: i });
    }
  };

  const askAboutSelection = () => {
    if (!range) return;
    const selection = words.slice(selectedFrom, selectedTo + 1);
    const selText = selection.map(w => w.word.text).join(" ");
    const clipIds = [...new Set(selection.flatMap(w => w.placements.flatMap(p => p.clipId ? [p.clipId] : [])))];
    // The cut's times are labelled with the version they were read on, which can lag the head while the video plays.
    const version = draft?.version ?? (source ? project.head : timeline?.version ?? project.head) ?? undefined;
    const asked: AgentContext = { version, time: range.start, end: range.end, clipIds: source ? [] : clipIds, ...(source && { mediaId: source.id }), label: `“${selText.length > 40 ? `${cutText(selText, 37)}…` : selText}”` };
    setAgentContext(asked);
    // The page can aim the box further: words inside a call that's open are about that call.
    onAsk(asked);
    focusComposer();
    setSel(null);
  };
  const markUnused = source && timeline && <button type="button" className="btn-quiet" onClick={() => setShowCut(v => !v)} aria-pressed={showCut}>Mark unused words</button>;

  return (
    <div className="flex flex-col h-full min-h-0" onMouseUp={() => (dragging.current = false)} onMouseLeave={() => (dragging.current = false)}>
      <div className="transcript-search">
        <div className="transcript-search-field">
          <Icon name="search" size={13} />
          <input ref={searchInputRef} type="search" value={query} placeholder="Search the transcript" aria-label="Search the transcript"
            onChange={e => { setQuery(e.target.value); setHit(0); placed.current = false; }}
            onKeyDown={e => {
              // While an input method composes, Enter and Esc are its own.
              if (isComposing(e)) return;
              if (e.key === "Enter") { e.preventDefault(); goToHit(e.shiftKey ? -1 : 1, e.shiftKey); }
              else if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery(""); }
              // With nothing to clear, Esc isn't the field's to keep. The field lets go and hands the page an Esc as one
              // pressed outside it, so one Esc closes the Transcript, as its × says, after an edit's card that is open.
              else if (e.key === "Escape" && !isComposing(e) && !(e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)) {
                e.stopPropagation();
                e.currentTarget.blur();
                window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
              }
            }} />
          {query.trim() && (
            <span className="transcript-search-count" data-empty={hits.length ? undefined : ""} title="Enter for the next, Shift + Enter for the one before">
              {hits.length ? `${shownHit + 1} of ${hits.length}` : "No matches."}
            </span>
          )}
          {query.trim() && hits.length > 1 && (
            <span className="transcript-search-nav">
              <button type="button" className="transcript-search-btn" aria-label="Previous match" title="Previous match (Shift + Enter)" onClick={() => goToHit(-1, true)}>
                <Icon name="down" size={11} />
              </button>
              <button type="button" className="transcript-search-btn" aria-label="Next match" title="Next match (Enter)" onClick={() => goToHit(1, true)}>
                <Icon name="down" size={11} />
              </button>
            </span>
          )}
          {query && (
            <button type="button" className="transcript-search-btn" aria-label="Clear search" title="Clear search (Esc)"
              onClick={() => { setQuery(""); setHit(0); placed.current = false; searchInputRef.current?.focus(); }}>
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
        {markUnused && <div className="transcript-search-options">{markUnused}</div>}
      </div>
      {page.loading && <p role="status" className="transcript-state"><Spinner /> Loading transcript…</p>}
      {page.error && <p role="alert" className="transcript-state is-error">{page.error} <button className="btn-ghost" onClick={page.retry}>Retry transcript</button></p>}
      {!page.loading && !page.error && !words.length && !status.length && <p className="transcript-state">No spoken words here.</p>}
      {range && sel && <div className="transcript-chosen">
        <span>{displayClock ? formatDisplayRange(range.start, range.end, displayClock) : clockRange(range.start, range.end)}</span>
        <button type="button" className="transcript-ask-btn" onClick={() => askAboutSelection()}>Ask about this</button>
        <button type="button" className="transcript-clear-btn" onClick={() => setSel(null)}>Clear</button>
      </div>}
      <div ref={listRef} tabIndex={0} role="group" aria-label="Transcript words"
        onMouseDown={e => {
          if (e.button !== 0) return;
          const word = wordAt(e.target);
          if (!word) return;
          e.preventDefault();
          // Prevented so the press picks words instead of text, it still takes the caret out of a field: Space plays from here.
          releaseTextField(e.target);
          onWordDown(word.index, e.shiftKey);
        }}
        onMouseOver={e => { const w = wordAt(e.target); if (w && dragging.current) onWordEnter(w.index); }}
        onDoubleClick={e => { const w = wordAt(e.target); if (w) setSel({ from: w.index, to: w.index }); }}
        onClick={e => {
          const w = wordAt(e.target);
          // A click places the playhead on the word; it doesn't play. Space plays from there.
          if (w && !moved.current && !e.shiftKey) { setSel(null); if (w.placements[0]) onSeek(w.placements[0].start); }
        }}
        onFocus={(e) => {
          if (e.target === e.currentTarget) {
            // Shift+Tab out of the words stops on the list itself on its way out. Sent back to a word from here, as
            // a Tab in from outside is, the keyboard never got out of the transcript that way.
            if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget) && e.currentTarget.matches(":focus-visible")) return;
            const target = e.currentTarget.querySelector<HTMLElement>("[data-current]") ?? e.currentTarget.querySelector<HTMLElement>("[data-w]");
            target?.focus();
          }
        }}
        onKeyDown={(e) => {
          const w = wordAt(e.target);
          // Space on a word pauses while playing, like everywhere else.
          if (w && (e.key === "Enter" || (e.key === " " && !mediaPlaying()))) {
            e.preventDefault();
            e.stopPropagation();
            playWord(w);
            return;
          }
          // A key the page has already taken is the page's: ↑ and ↓ step edits while a card is open.
          if (e.defaultPrevented || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
          const target = e.target as HTMLElement;
          let stops: NodeListOf<HTMLElement> | HTMLElement[] | undefined;
          let i: number;
          if (e.shiftKey) {
            if (!w) return;
            stops = wordNodes.current;
            i = w.index;
          } else {
            stops = keyboardStops.current ??= Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button, [data-w]"));
            i = stops.indexOf(target);
          }
          if (!stops?.length || i < 0) return;
          e.preventDefault();
          e.stopPropagation();
          const direction = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1;
          const next = e.key === "Home" ? stops[0] : e.key === "End" ? stops[stops.length - 1] : stops[Math.max(0, Math.min(stops.length - 1, i + direction))];
          if (!next) return;
          const from = stops[i]?.dataset.w;
          const to = next.dataset.w;
          if (e.shiftKey && from !== undefined && to !== undefined) {
            setSel({ from: sel?.from ?? Number(from), to: Number(to) });
          } else if (!e.shiftKey) {
            setSel(null);
          }
          next.focus();
        }}
        className="reading-scroll transcript-words"
        data-hours={hasHours ? "" : undefined}
        title="Click a word to place the playhead there · Double-click or drag to choose words · Shift + ← → to select"
        onScroll={e => {
          // A save that keeps the words in place scrolls the list too. The editor didn't.
          if (isHeld()) return;
          userScrolledAt.current = Date.now();
          const word = e.currentTarget.querySelector("[data-current]");
          // In a silence the playhead is on no word, so wherever the editor scrolled to is away from it.
          away.current = word ? outOfView(e.currentTarget, word) : words.length > 0;
        }}>
        <TranscriptTurns groups={groups} assets={assets} hasVoices={hasVoices} severalRecordings={severalRecordings}
          displayClock={displayClock} onSeek={onSeek} />
        {status}
      </div>
    </div>
  );
}
