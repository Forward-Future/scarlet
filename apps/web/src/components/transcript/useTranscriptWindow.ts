import { useEffect, useMemo, useReducer, useRef } from "react";
import { carriesAudio, clipEnd, mediaSourceWindow, timelineDuration, type MediaAsset, type Timeline, type Transcript } from "@scarlet/timeline";
import { api, errorMessage } from "../../lib/client";
import { mediaClipsFor, speechAssets } from "../../lib/transcriptMap";
import { usePlayerStore } from "../../stores/player";

const SECONDS = 60;
type Chunk = { key: string; mediaId: string; from: number; to: number };
type Page = { data?: Transcript; error?: string; done: Promise<void> };

/**
 * Pages of finished transcripts already read. A chunk's key names its transcript, and a transcript that has been
 * aligned never changes under its ID, so neither do its pages. The Transcript column is mounted again each time it is
 * opened and for each version of the video, and without these it read the whole transcript again every time: 60
 * requests for an hour of footage.
 */
const readPages = new Map<string, Transcript>();
/** About four hours of footage. */
const READ_PAGES = 240;
const pageKey = (chunk: Chunk, audioSources: boolean) => JSON.stringify([chunk.key, audioSources]);
function keepPage(key: string, data: Transcript) {
  readPages.delete(key);
  readPages.set(key, data);
  while (readPages.size > READ_PAGES) readPages.delete(readPages.keys().next().value!);
}
/** For tests: forget every page read. */
export function forgetTranscriptPages() { readPages.clear(); }

// Requests use fixed source-time chunks so linked tracks, repeated footage and adjacent cut pages share reads.
export function transcriptChunks(source: MediaAsset | undefined, assets: MediaAsset[], clips: ReturnType<typeof mediaClipsFor>, from: number, to: number) {
  const chunks = new Map<string, Chunk>();
  const add = (asset: MediaAsset | undefined, start: number, stop: number) => {
    if (!asset?.transcriptId || stop <= start) return;
    for (let i = Math.floor(start / SECONDS); i < Math.ceil(stop / SECONDS); i++) {
      // The first transcript is readable before its word alignment finishes under the same ID.
      const key = JSON.stringify([asset.id, asset.transcriptId, asset.lastTranscription?.completedAt, i]);
      chunks.set(key, { key, mediaId: asset.id, from: i * SECONDS, to: (i + 1) * SECONDS });
    }
  };
  if (source) add(source, from, to);
  else {
    const byId = new Map(assets.map(asset => [asset.id, asset]));
    for (const { clip } of clips) {
      const start = Math.max(from, clip.timelineIn);
      const end = Math.min(to, clipEnd(clip));
      if (end <= start) continue;
      const window = mediaSourceWindow(clip, start - clip.timelineIn, end - start);
      add(byId.get(clip.mediaId), Math.max(clip.sourceIn, window.start), Math.min(clip.sourceOut, window.end));
    }
  }
  return [...chunks.values()];
}

// Open long transcripts in ten-minute stretches, but keep the same minute pages for later cut reviews.
// Per-input audio analysis decodes the requested time range, so its reads stay small.
const PAGES_PER_READ = 10;
function loadPages(chunks: Chunk[], cache: Map<string, Page>, audioSources: boolean) {
  const reads: Promise<void>[] = [];
  const read = (first: Chunk, last = first) => api.transcript(first.mediaId, {
    from: first.from, to: last.to, granularity: "word", ...(audioSources ? { audioSources } : {}),
  });
  for (let i = 0; i < chunks.length; i++) {
    const first = chunks[i]!;
    const stored = cache.get(first.key);
    if (stored) { reads.push(stored.done); continue; }
    const kept = readPages.get(pageKey(first, audioSources));
    if (kept) {
      cache.set(first.key, { data: kept, done: Promise.resolve() });
      continue;
    }
    const batch = [first];
    while (!audioSources && batch.length < PAGES_PER_READ) {
      const next = chunks[i + 1];
      if (!next || next.mediaId !== first.mediaId || next.from !== chunks[i]!.to
          || cache.has(next.key) || readPages.has(pageKey(next, audioSources))) break;
      batch.push(next);
      i++;
    }
    const request = read(first, batch.at(-1)!);
    for (const chunk of batch) {
      // Match the engine's overlap rule. A segment crossing a minute belongs to both pages, whole.
      // If a larger request fails, recover the readable pages and leave just the missing ones for Retry.
      const data = batch.length === 1 ? request : request.then(t => ({
        ...t, segments: t.segments.filter(s => s.end > chunk.from && s.start < chunk.to),
      }), () => read(chunk));
      const page: Page = { done: data.then(transcript => {
        page.data = transcript;
        // Words still being aligned move under the same ID until they are final.
        if (!transcript.aligning) keepPage(pageKey(chunk, audioSources), transcript);
      }, err => { page.error = errorMessage(err); }) };
      cache.set(chunk.key, page);
      reads.push(page.done);
    }
  }
  return reads;
}

/**
 * `chunks`, or the list given last time while it names the same pages. A file being added gives the project a new list
 * of files about once a second. The words were worked out anew for each, which took the Transcript back to the playhead.
 */
function useSamePages(chunks: Chunk[]) {
  const held = useRef(chunks);
  if (held.current.length !== chunks.length || chunks.some((chunk, i) => chunk.key !== held.current[i]!.key)) held.current = chunks;
  return held.current;
}

/** The transcript of `range`, read in pages with the page either side of it read ahead. */
export function useTranscriptWindow(source: MediaAsset | undefined, timeline: Timeline | null, media: MediaAsset[], range: { start: number; end: number }, audioSources = false) {
  // A source with no sound has no transcript to show or to make, like a silent clip in the edit.
  const assets = useMemo(() => source ? [source].filter(carriesAudio) : speechAssets(timeline, media), [source, timeline, media]);
  const clips = useMemo(() => !source && timeline ? mediaClipsFor(timeline) : [], [source, timeline]);
  const duration = useMemo(() => source ? source.duration : timeline ? timelineDuration(timeline) : 0, [source, timeline]);
  const playerDuration = usePlayerStore(s => s.duration);
  const end = duration || playerDuration || SECONDS;
  const from = range.start;
  // The range is clamped to the footage, so the whole of it can be asked for with an open end.
  const to = Math.min(range.end, end);
  const visible = useSamePages(useMemo(() => transcriptChunks(source, assets, clips, from, to), [source, assets, clips, from, to]));
  const adjacent = useSamePages(useMemo(() => [
    ...transcriptChunks(source, assets, clips, Math.max(0, from - SECONDS), from),
    ...transcriptChunks(source, assets, clips, to, Math.min(end, to + SECONDS)),
  ], [source, assets, clips, from, to, end]));
  const cache = useRef(new Map<string, Page>());
  const [revision, redraw] = useReducer(n => n + 1, 0);
  const [attempt, retry] = useReducer(n => n + 1, 0);
  const result = useMemo(() => {
    const transcripts = new Map<string, Transcript>();
    const segments = new Map<string, Map<string, { chunk: Chunk; start: number; end: number }[]>>();
    let loading = false, error = "";
    for (const chunk of visible) {
      // A page read before this mount shows at once, with no "Loading transcript…" in between.
      const page = cache.current.get(chunk.key) ?? { data: readPages.get(pageKey(chunk, audioSources)), error: undefined };
      if (page?.error) { error = page.error; continue; }
      if (!page?.data) { loading = true; continue; }
      const t = page.data;
      if (!transcripts.has(t.mediaId)) {
        transcripts.set(t.mediaId, { ...t, segments: [] });
        segments.set(t.mediaId, new Map());
      }
      const seen = segments.get(t.mediaId)!;
      for (const segment of t.segments) {
        const { id, start, end } = segment, parts = seen.get(id) ?? [];
        // A line that crosses a minute is on both its pages. Words placed between the two reads only ever widen it.
        if (parts.some(p => p.chunk !== chunk && (p.start <= start && p.end >= end || p.start >= start && p.end <= end))) continue;
        // Transcripts saved up to December 2026 can hold a line in two parts under one ID. The later part gets its own here.
        seen.set(id, [...parts, { chunk, start, end }]);
        transcripts.get(t.mediaId)!.segments.push(parts.length ? { ...segment, id: `${id}+${parts.length}` } : segment);
      }
    }
    for (const t of transcripts.values()) t.segments.sort((a, b) => a.start - b.start);
    return { transcripts: [...transcripts.values()], loading, error };
  }, [visible, revision, attempt, audioSources]);
  useEffect(() => {
    let active = true;
    const retained = new Set([...visible, ...adjacent].map(chunk => chunk.key));
    for (const key of cache.current.keys()) if (!retained.has(key)) cache.current.delete(key);
    const reads = loadPages(visible, cache.current, audioSources);
    if (result.loading) {
      void Promise.all(reads).then(() => { if (active) redraw(); });
    } else {
      // All visible pages have already been drawn. Warm their neighbors without rebuilding the transcript.
      loadPages(adjacent, cache.current, audioSources);
    }
    return () => { active = false; };
  }, [visible, adjacent, attempt, audioSources, result.loading]);

  return { ...result, assets, from, to,
    retry() { for (const c of visible) if (cache.current.get(c.key)?.error) cache.current.delete(c.key); retry(); },
  };
}
