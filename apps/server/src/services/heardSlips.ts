/**
 * The finished edit written down by ear: every passage it plays, word for word, by a listener that hasn't read the
 * transcript, and each word that breaks off there.
 *
 * A false start can pass every other check. The transcript joins it to the line said after it ("All the major AI labs"
 * for “All— the major AI labs”), so nothing repeats and no words are missing; and a model that has read the transcript,
 * asked to watch or to hear a join, hears the line it read. That one word stayed in the editor's own first cut and in
 * three test edits of the same recording, past the editing model, the closing check and the final review. The same model
 * asked only to write down what it heard marked it every time, marked nothing in the editor's finished edit, and marked
 * one natural self-interruption every six minutes in a published video (2026-12-15).
 *
 * What comes back is evidence: the pass cuts a slip or keeps it with its reason.
 */
import { createHash } from "node:crypto";
import { flattenWords, isHandOff, normalizeTranscriptToken, SOURCE_AUDIO_MOST, taskDialogueOperation, type HeardSlip, type RepeatAuditResult, type Task } from "@scarlet/shared";
import { clipEnd, mergeRanges, sourceToTimeline, timelineDuration, timelineToSource, type Project, type Timeline, type TimeRange, type TranscriptWord } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { waitFor } from "../events.js";
import { round3 } from "../util.js";
import { placements } from "./dialogueRepeatAudit.js";
import { matchWords } from "./editReadBack.js";
import { mediaHelperFor } from "./helperModels.js";
import type { HeardStretch } from "./joinsHeard.js";
import { helperAnswer, listenFor, type ListenAsk } from "./listening.js";
import { runAttempts, runRoot } from "./runAttempts.js";
import { cancelTask, FINISHED_TASK } from "./tasks.js";
import { linkedTranscript } from "./transcriptReader.js";
import { repairsFindings, runTaskIds } from "./watchReviewCheck.js";

/** All a listener is asked. Naming the fault to listen for makes a listener find it, so this only asks for the words. */
const VERBATIM = "Write down word for word everything said, with hesitations, false starts, repeated and cut-off words as they sound.";
/** Seconds one listener writes down. It opens the passage as files of up to `SOURCE_AUDIO_MOST`, one after the other. */
const PASSAGE = 2 * SOURCE_AUDIO_MOST;
/** Seconds two passages next to each other share, so a word at the edge of one is well inside the other. */
const OVERLAP = 3;
/** Seconds either side of where one of a passage's files ends and the next begins: a word cut in two there breaks off in both. */
const FILE_EDGE = 0.4;
/** Words at an edge of a passage that speech runs across, where it cuts a word in two. */
const EDGE_WORDS = 3;
/** Seconds from a passage's edge a word can be and still count as reaching it: a transcript's times are that far off. */
const REACHES = 0.3;
/** Fewer unheard words than this aren't worth a listen: an edge moved out, not a line put back. */
const LEAST_WORDS = 3;
/** Times one passage is asked for again after its listener failed. */
const TRIES = 2;
/** Words shown either side of a slip. */
const AROUND = 6;
/** Seconds either side of a slip that have to play as they did when it was heard. */
const BESIDE = 0.5;
/** Seconds of the edit heard again either side of a place that changed, so a listener hears it in its line. */
const CONTEXT = 3;
/** Two stretches of footage this close at each end, in seconds, sound alike. */
const ALIKE = 0.03;

interface WrittenWord { text: string; token: string; cut: boolean }

/** A listener's words in order. `cut` is one written with a dash straight after it: the word, or the line, breaks off there. */
export function writtenWords(answer: string): WrittenWord[] {
  // What it puts in brackets is about the sound, not in it.
  const said = answer.replace(/\[[^\]]*\]|\([^)]*\)/g, " ").replace(/[“”"*_#>]/g, "").replace(/--+/g, "—");
  return said.split(/\s+/).flatMap(part => part.match(/[^—–]+[—–]*|[—–]+/g) ?? []).flatMap(text => {
    const token = normalizeTranscriptToken(text);
    return token ? [{ text, token, cut: /[—–-]$/.test(text) }] : [];
  });
}

/** A transcript word as a version of the edit plays it: `start` and `end` in timeline seconds, `source` in its recording. */
export interface PlayedWord { token: string; start: number; end: number; mediaId: string; source: TimeRange; index: number;
  track: string; clip: string; clipSource: TimeRange }

/** A word that broke off, by where it is in its recording, so it is the same slip on every version that still plays it. */
export interface FoundSlip { mediaId: string; source: TimeRange; token: string; heard: string; word?: number }

/** The words that break off in what a listener wrote of a passage, placed by the words of the transcript around them. */
export function slipsIn(answer: string, played: readonly PlayedWord[], passage: TimeRange, duration: number): FoundSlip[] {
  const written = writtenWords(answer);
  const near = played.filter(w => w.end > passage.start - REACHES && w.start < passage.end + REACHES);
  // Read from the end: where the transcript has one “the” for “the— the model”, it is the one the line goes on from.
  const back = <T,>(list: readonly T[]) => [...list].reverse();
  const { inA, inB } = matchWords(back(written).map(w => w.token), back(near).map(w => w.token));
  const placed = new Map<number, PlayedWord>();
  const others = [...inB];
  [...inA].forEach((i, k) => placed.set(written.length - 1 - i, near[near.length - 1 - others[k]!]!));
  const nearest = (from: number, step: 1 | -1) => {
    for (let i = from + step; i >= 0 && i < written.length; i += step) if (placed.has(i)) return placed.get(i);
    return undefined;
  };
  const files = Array.from({ length: Math.ceil((passage.end - passage.start) / SOURCE_AUDIO_MOST) - 1 }, (_, k) => passage.start + (k + 1) * SOURCE_AUDIO_MOST);
  // A passage that starts in the quiet before a line hears its first word whole: “All—” can be what a line opens on.
  const cutInto = (edge: number) => edge > 0.05 && edge < duration - 0.05 && near.some(w => w.start < edge + REACHES && w.end > edge - REACHES);
  // Where it stops, the transcript can lack what is being said: the last word it hears can always be half a word.
  const first = cutInto(passage.start) ? EDGE_WORDS : 0, end = written.length - (cutInto(passage.end) ? EDGE_WORDS : passage.end < duration - 0.05 ? 1 : 0);
  const rate = (w: PlayedWord) => w.end > w.start ? (w.source.end - w.source.start) / (w.end - w.start) : 1;
  return written.flatMap((w, i): FoundSlip[] => {
    if (!w.cut || i < first || i >= end) return [];
    const heard = written.slice(Math.max(0, i - AROUND), i + AROUND + 1).map(x => x.text).join(" ");
    const own = placed.get(i), before = own ?? nearest(i, -1), after = own ?? nearest(i, 1);
    const from = own?.start ?? before?.end ?? after?.start ?? 0, to = own?.end ?? after?.start ?? from;
    if (files.some(edge => edge > from - FILE_EDGE && edge < to + FILE_EDGE)) return [];
    if (own) return [{ mediaId: own.mediaId, source: own.source, token: w.token, heard, word: own.index }];
    // The transcript doesn't have it: it sits between the words either side of it, or at the join between them. One
    // microphone's clip can run on for minutes while the next word is said on another: no further than that word.
    const wait = Math.max(0, (after?.start ?? passage.end) - (before?.end ?? passage.start));
    const spaces = before && after && before.clip === after.clip
      ? [{ mediaId: before.mediaId, start: before.source.end, end: after.source.start }]
      : [...(before ? [{ mediaId: before.mediaId, start: before.source.end, end: Math.min(before.clipSource.end, before.source.end + wait * rate(before)) }] : []),
        ...(after ? [{ mediaId: after.mediaId, start: Math.max(after.clipSource.start, after.source.start - wait * rate(after)), end: after.source.start }] : [])];
    const space = spaces.sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
    return space ? [{ mediaId: space.mediaId, source: { start: space.start, end: Math.max(space.start, space.end) }, token: w.token, heard }] : [];
  });
}

/** Up to `most` seconds each, sharing `OVERLAP`, over the stretches these words play in. */
export function passagesOver(words: ReadonlyArray<Pick<PlayedWord, "start" | "end">>, duration: number, most = PASSAGE): TimeRange[] {
  const stretches: Array<TimeRange & { words: number }> = [];
  for (const w of words) {
    const last = stretches.at(-1);
    if (last && w.start - last.end <= OVERLAP) { last.end = Math.max(last.end, w.end); last.words++; }
    else stretches.push({ start: w.start, end: w.end, words: 1 });
  }
  const padded = mergeRanges(stretches.filter(s => s.words >= LEAST_WORDS)
    .map(s => ({ start: Math.max(0, s.start - OVERLAP / 2), end: Math.min(duration, s.end + OVERLAP / 2) })));
  return padded.flatMap(({ start, end }) => {
    const parts = Math.max(1, Math.ceil((end - start - OVERLAP) / (most - OVERLAP)));
    const step = (end - start - OVERLAP) / parts;
    return Array.from({ length: parts }, (_, k) => ({ start: Math.floor((start + k * step) * 100) / 100,
      end: k === parts - 1 ? round3(end) : Math.floor((start + k * step + step + OVERLAP) * 100) / 100 }));
  });
}

/** The transcript's words as `tl` plays them, in playing order; one word picked up by two microphones counts once. */
function playedWords(ctx: Ctx, project: Project, tl: Timeline): PlayedWord[] {
  const read = new Map<string, Array<TranscriptWord & { token: string }>>();
  const wordsOf = (mediaId: string) => {
    let words = read.get(mediaId);
    if (!words) {
      const transcript = linkedTranscript(ctx, project.id, mediaId, project.media.find(m => m.id === mediaId)?.transcriptId);
      read.set(mediaId, words = transcript ? flattenWords(transcript).map(w => ({ ...w, token: /^\s*[[(*♪]/u.test(w.text) ? "" : normalizeTranscriptToken(w.text) })) : []);
    }
    return words;
  };
  const all = placements(project, tl).flatMap(({ clip, track, source }) => wordsOf(clip.mediaId).flatMap((w, index): PlayedWord[] => {
    const middle = (w.start + w.end) / 2;
    if (!w.token || middle < source.start || middle >= source.end) return [];
    const at = { start: Math.max(w.start, source.start), end: Math.min(w.end, source.end) };
    return [{ token: w.token, start: sourceToTimeline(clip, at.start), end: sourceToTimeline(clip, at.end), mediaId: clip.mediaId, source: at, index,
      track, clip: clip.id, clipSource: source }];
  })).sort((a, b) => a.start - b.start);
  const words: PlayedWord[] = [];
  for (const w of all) if (!words.slice(-4).some(k => k.track !== w.track && k.token === w.token && w.start - k.start < 0.25)) words.push(w);
  return words;
}

/** The footage a passage of a version plays. */
function footageOf(project: Project, tl: Timeline, passage: TimeRange): Array<TimeRange & { mediaId: string }> {
  return placements(project, tl).flatMap(({ clip }) => {
    const start = Math.max(passage.start, clip.timelineIn), end = Math.min(passage.end, clipEnd(clip));
    return end > start ? [{ mediaId: clip.mediaId, start: timelineToSource(clip, start), end: timelineToSource(clip, end) }] : [];
  });
}

/** Where a version plays a stretch of a recording, at least half of it, in timeline seconds. */
function playsAt(project: Project, tl: Timeline, { mediaId, source: { start, end } }: Pick<FoundSlip, "mediaId" | "source">): TimeRange[] {
  const length = end - start;
  const at = placements(project, tl).flatMap(({ clip, source }) => {
    if (clip.mediaId !== mediaId) return [];
    const from = Math.max(start, source.start), to = Math.min(end, source.end);
    const plays = length > 0.02 ? to - from >= length / 2 : start >= source.start - 0.02 && start <= source.end + 0.02;
    return plays ? [{ start: round3(sourceToTimeline(clip, from)), end: round3(sourceToTimeline(clip, Math.max(from, to))) }] : [];
  }).sort((a, b) => a.start - b.start);
  return at.filter((t, i) => i === 0 || t.start - at[i - 1]!.start > 0.1);
}

/** The footage a version plays within `BESIDE` of a place, each recording's pieces that run on from each other as one. */
function beside(project: Project, tl: Timeline, place: TimeRange): Array<TimeRange & { mediaId: string }> {
  const out: Array<TimeRange & { mediaId: string }> = [];
  for (const piece of footageOf(project, tl, { start: place.start - BESIDE, end: place.end + BESIDE })
    .sort((a, b) => a.mediaId < b.mediaId ? -1 : a.mediaId > b.mediaId ? 1 : a.start - b.start)) {
    const last = out.at(-1);
    if (last?.mediaId === piece.mediaId && piece.start - last.end < ALIKE) last.end = Math.max(last.end, piece.end);
    else if (piece.end - piece.start > ALIKE) out.push({ ...piece });
  }
  return out;
}
const alike = (a: ReturnType<typeof beside>, b: ReturnType<typeof beside>) => a.length === b.length &&
  a.every((f, i) => f.mediaId === b[i]!.mediaId && Math.abs(f.start - b[i]!.start) <= ALIKE && Math.abs(f.end - b[i]!.end) <= ALIKE);

/** Whether a run heard the edit play a slip: the whole of it, in one of the stretches it heard, on the version that stretch played. */
export function slipHeard(project: Project, slip: Pick<HeardSlip, "mediaId" | "source">, stretches: readonly HeardStretch[], read: (version: string) => Timeline | undefined): boolean {
  return stretches.some(({ version, from, to }) => {
    const tl = read(version);
    return !!tl && playsAt(project, tl, slip).some(at => at.start >= from && at.end <= to);
  });
}

/** The ids of a task's own attempts. */
function attemptsOf(ctx: Ctx, task: Task): string[] {
  const { where, params } = runAttempts(task.projectId, runRoot(task));
  return ctx.repos.tasks.select(where, params).map(t => t.id);
}

/** Whether this request's dialogue is written down: one that cuts the dialogue of the whole video, before its final review. */
function hearsWhole(ctx: Ctx, task: Task, lead: Task, tl: Timeline, ids: readonly string[]): boolean {
  if (task.context.reviewRepair || lead.context.reviewRepair) return false;
  // What a hand-off saves is filed under the request it works for, with the hand-off named beside it.
  const cut = (by: readonly string[]) => !!ctx.db.prepare(`SELECT 1 FROM changes WHERE project_id = ?
    AND (json_extract(json, '$.taskId') IN (SELECT value FROM json_each(?)) OR json_extract(json, '$.handedOff.taskId') IN (SELECT value FROM json_each(?)))
    AND json_array_length(json_extract(json, '$.cutReasons')) > 0 LIMIT 1`).get(task.projectId, JSON.stringify(by), JSON.stringify(by));
  // A hand-off that made none of the cuts, such as one for the visuals, leaves the words to the request it works for.
  if (isHandOff(task) && !cut(attemptsOf(ctx, task))) return false;
  const root = ctx.repos.tasks.get(runRoot(lead)) ?? lead;
  return (taskDialogueOperation(root) === "first-cut" || cut(ids)) && repairsFindings(ctx, lead, tl.version, lead.context.branch);
}

/** A slip and where `tl` plays it, to its end, with the word it broke off as a transcript would read it. */
type PlayedSlip = HeardSlip & { end: number; token: string };

/**
 * The slips a listener wrote down in what `tl` plays. With `waitSeconds`, whatever of it no listener has heard yet in
 * this request is heard first, in passages side by side, for up to that long; what isn't back by then is there for the
 * next check. Footage heard on an earlier version isn't heard again: only a line put back is, and a place where a slip
 * was heard and the edit has changed since. A slip stands while what plays beside it is what played when it was heard.
 * “All right, so what have—” was listed again once it was cut, for the tenth of a second of quiet left where it had
 * been (2026-12-15), and a word cut short by an edge would be once the edge had moved to play it whole.
 */
export async function heardSlips(ctx: Ctx, task: Task, project: Project, tl: Timeline, waitSeconds: number | undefined, signal: AbortSignal):
  Promise<{ slips: PlayedSlip[]; unheard?: NonNullable<RepeatAuditResult["slipsUnheard"]> }> {
  const lead = isHandOff(task) ? ctx.repos.tasks.get(task.context.checksTaskId ?? "") ?? task : task;
  const ids = runTaskIds(ctx, lead);
  const listens = () => ctx.repos.tasks.select(`project_id = ? AND kind = 'listen_check' AND json_extract(json, '$.context.listenCheck.verbatim') = 1
    AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))`, [task.projectId, JSON.stringify([...ids, task.id])], "created_at, rowid");
  const timelines = new Map<string, Timeline | undefined>([[tl.version, tl]]);
  const timelineOf = (version: string) => {
    if (!timelines.has(version)) timelines.set(version, ctx.repos.versions.get(task.projectId, version)?.timeline);
    return timelines.get(version);
  };
  const words = new Map<Timeline, PlayedWord[]>();
  const wordsOn = (version: Timeline) => {
    let played = words.get(version);
    if (!played) words.set(version, played = playedWords(ctx, project, version));
    return played;
  };
  /** Each passage asked for: what it plays, and how its listening went. */
  const asked = () => listens().flatMap(run => {
    const ask = run.context.listenCheck!, version = ask.version && timelineOf(ask.version);
    if (!version || run.state === "cancelled") return [];
    const passage = { start: ask.from, end: ask.to };
    const answer = run.state === "done" ? helperAnswer(ctx, run) : undefined;
    return [{ run, passage, version, footage: footageOf(project, version, passage), open: !FINISHED_TASK.has(run.state),
      ...(answer && "answer" in answer && { answer: answer.answer }), error: answer && "error" in answer ? answer.error : run.error ?? undefined }];
  });
  type Asked = ReturnType<typeof asked>[number];
  const within = (w: PlayedWord, footage: ReadonlyArray<TimeRange & { mediaId: string }>) => {
    const middle = (w.source.start + w.source.end) / 2;
    return footage.some(f => f.mediaId === w.mediaId && f.start <= middle && middle <= f.end);
  };
  /** What the listeners wrote: the slips `tl` plays as they were heard, and the footage beside each it no longer does. */
  const read = (runs: readonly Asked[]) => {
    const found: Array<FoundSlip & { at: TimeRange }> = [], changed: Array<TimeRange & { mediaId: string }> = [];
    for (const { answer, version, passage } of runs) {
      if (answer === undefined) continue;
      for (const slip of slipsIn(answer, wordsOn(version), passage, timelineDuration(version))) {
        const heardAt = playsAt(project, version, slip).find(p => p.end >= passage.start && p.start <= passage.end);
        if (!heardAt) continue;
        const heard = beside(project, version, heardAt), places = playsAt(project, tl, slip);
        const same = places.filter(at => alike(beside(project, tl, at), heard));
        if (!places.length || same.length < places.length) changed.push(...heard);
        // The passages either side of an edge can both hold it, and a scrap of a word is spelled as each listener hears it.
        // The one that found the transcript's word places it best.
        for (const at of same) {
          const twice = found.findIndex(f => f.mediaId === slip.mediaId && Math.abs(f.at.start - at.start) < 0.5
            && (f.token === slip.token || (f.word === undefined && slip.word === undefined)));
          if (twice < 0) found.push({ ...slip, at });
          else if (found[twice]!.word === undefined && slip.word !== undefined) found[twice] = { ...slip, at };
        }
      }
    }
    return { found: found.sort((a, b) => a.at.start - b.at.start), changed };
  };
  const listener = () => mediaHelperFor(ctx, "listening");
  const duration = timelineDuration(tl);
  let unheard: NonNullable<RepeatAuditResult["slipsUnheard"]> | undefined;
  if (waitSeconds !== undefined && listener() && hearsWhole(ctx, task, lead, tl, ids)) {
    const live = (a: Asked) => a.open || a.answer !== undefined;
    /** Whether a passage played the word with what plays beside it now. */
    const asItPlays = (a: Asked, w: PlayedWord) => playsAt(project, a.version, w).some(at => at.end >= a.passage.start && at.start <= a.passage.end &&
      alike(beside(project, a.version, at), beside(project, tl, w)));
    const missing = (runs: Asked[]) => {
      const { changed } = read(runs);
      const again = wordsOn(tl).filter(w => within(w, changed) && !runs.some(a => live(a) && asItPlays(a, w)));
      return wordsOn(tl).filter(w => !runs.some(a => live(a) && within(w, a.footage)) || again.some(c => w.end > c.start - CONTEXT && w.start < c.end + CONTEXT));
    };
    const before = asked(), failed = before.filter(a => !a.open && a.answer === undefined);
    let blocked: string | undefined;
    for (const { start, end } of passagesOver(missing(before).filter(w => failed.filter(a => within(w, a.footage)).length < TRIES), duration)) {
      const ask: ListenAsk = { version: tl.version, from: start, to: end, question: VERBATIM, verbatim: true };
      const started = await listenFor(ctx, task.id, ask, 0, false, signal, listener);
      if (started.state === "unavailable") { blocked = started.reason; break; }
    }
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const open = listens().filter(t => !FINISHED_TASK.has(t.state));
      if (!open.length || signal.aborted || Date.now() >= deadline) break;
      if (!listener()) {
        // The listener signed out: a passage still waiting for it would wait for good.
        for (const t of open) if (t.state === "queued") cancelTask(ctx, t);
        break;
      }
      const waiting = new Set(open.map(t => t.id));
      await waitFor(ctx.bus, "ws", Math.min(1000, deadline - Date.now()), e => (e.type === "task.updated" && waiting.has(e.task.id) && FINISHED_TASK.has(e.task.state)) || e.type === "host.updated", signal);
    }
    const after = asked(), open = after.filter(a => a.open).length, left = passagesOver(missing(after), duration).length;
    if (open) unheard = { passages: open, reason: "A listener is still writing these down. Check again for what it hears." };
    else if (left) unheard = { passages: left, reason: blocked ?? after.findLast(a => a.answer === undefined)?.error ?? "The listener couldn’t finish." };
  }
  // One recording can play in two places.
  const times = new Map<string, number>();
  const slips = read(asked()).found.map((slip): PlayedSlip => {
    const key = JSON.stringify([slip.mediaId, slip.source.start.toFixed(1), slip.token]), n = times.get(key) ?? 0;
    times.set(key, n + 1);
    return { id: `slip-${createHash("sha256").update(JSON.stringify([slip.mediaId, slip.source.start.toFixed(1), slip.token, ...(n ? [n] : [])])).digest("hex").slice(0, 12)}`,
      at: slip.at.start, end: slip.at.end, heard: slip.heard, mediaId: slip.mediaId, source: { start: round3(slip.source.start), end: round3(slip.source.end) },
      ...(slip.word !== undefined && { word: slip.word }), token: slip.token };
  });
  return { slips, ...(unheard && { unheard }) };
}
