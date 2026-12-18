/**
 * Correct a word or phrase across a project's transcripts, keeping word times.
 *
 * The editor says "it's Scarlet, not Scarlett": captions, search, screen matching and every later pass read the
 * stored transcript, so the fix goes there once. Each fix is kept on the transcript (`wordFixes`): placing the words
 * again keeps them, and a transcription made again applies them again as it saves (`transcription.ts`). Choosing
 * another audio track clears the transcript, so the recording keeps them until its next one (`audioTrackChange.ts`).
 *
 * Nothing primes the recogniser with the editor's spellings: a vocabulary prompt made Whisper loop and drop words
 * (2026-11-18), so a correction is made on the words Whisper gave.
 */
import { applyWordFix, applyWordFixes, wordsAddedAfter, type WordFixFound, type WordFixPlace } from "@scarlet/shared";
import { newId, TranscriptWordFix, type TranscriptWord } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, notFound } from "../errors.js";
import { linkedTranscript, linkedTranscriptId } from "./transcriptReader.js";

export type TranscriptFixReport =
  | { mediaId: string; name: string; count: number; wordsAdded: number; places: WordFixPlace[];
      /** Where a fix that changed nothing found its words: reading it already, or apart from `addedAt`. */
      already?: WordFixFound[]; apart?: WordFixFound[] }
  | { mediaId: string; name: string; skipped: string };

export function fixTranscriptWords(ctx: Ctx, projectId: string, fix: TranscriptWordFix & { mediaIds?: string[] }): { recordings: TranscriptFixReport[] } {
  const { mediaIds, ...rule } = fix;
  if ((rule.from !== undefined || rule.to !== undefined || rule.addedAt !== undefined) && mediaIds?.length !== 1) {
    throw badRequest("invalid_range", "from/to and addedAt are one recording's source seconds: give exactly one mediaId with them, or leave them out to fix every place.");
  }
  if (rule.from !== undefined && rule.to !== undefined && rule.to <= rule.from) throw badRequest("invalid_range", "`to` must be after `from`.");
  if (rule.addedAt !== undefined && !wordsAddedAfter(rule)) {
    throw badRequest("invalid_added_at", "addedAt is where the words that replace adds after find's own start: begin replace with find's words and add the missing ones after them, or leave addedAt out.");
  }
  return ctx.db.transaction(() => {
    const all = ctx.repos.projects.listMedia(projectId);
    const asked = mediaIds?.map(id => all.find(m => m.id === id) ?? (() => { throw notFound(`media ${id}`); })())
      ?? all.filter(m => m.hasAudio || m.kind === "audio");
    const recordings: TranscriptFixReport[] = [];
    for (const media of asked) {
      const original = linkedTranscript(ctx, projectId, media.id, media.transcriptId);
      if (!original?.segments.length) {
        if (mediaIds) recordings.push({ mediaId: media.id, name: media.name, skipped: "It has no transcript yet. Fix it once its transcript is saved." });
        continue;
      }
      const { transcript, places, already, apart, wordsAdded, again } = applyWordFix(original, rule);
      if (!places.length) {
        recordings.push({ mediaId: media.id, name: media.name, count: 0, wordsAdded: 0, places, ...(already.length && { already }), ...(apart.length && { apart }) });
        continue;
      }
      const wordFixes = [...(original.wordFixes ?? []), { ...rule, ...(again !== undefined && { again }) }];
      if (original.aligning) {
        // The transcription still placing these words rewrites this transcript each turn and applies its fixes as it does.
        ctx.repos.transcripts.put({ ...transcript, wordFixes, projectId });
      } else {
        // A new revision, as placing words again or labelling speakers makes: a realignment under way sees it changed.
        // It keeps the date these words were heard, or one saved while the recording is transcribed again would pass for
        // that run's result, should Scarlet stop before it.
        const id = newId("trs");
        ctx.repos.transcripts.put({ ...transcript, wordFixes, id, projectId });
        const current = ctx.repos.projects.getMedia(media.id)!;
        const saved = ctx.repos.projects.putMedia(projectId, { ...current, transcriptId: id }, current.status, current.error);
        // Nothing goes back to the words as they were. Kept, every fix added a whole transcript to the project, until its
        // backup was refused as too large.
        ctx.repos.transcripts.remove(original.id);
        ctx.bus.publish({ type: "media.updated", projectId, media: saved });
      }
      // The words themselves are the editor's and the transcript's, so only where and how often is logged.
      ctx.log(`[transcript] ${media.id}: a word fix changed ${places.length} place(s)${wordsAdded ? `, ${wordsAdded} word(s) added` : ""}`);
      recordings.push({ mediaId: media.id, name: media.name, count: places.length, wordsAdded, places });
    }
    return { recordings };
  }, "immediate")();
}

/**
 * Another reading of a recording's words (what its scan pages wrote down), with the words the editor corrected on its
 * transcript corrected the same way: a name fixed there was read as before by whatever went by the scan (2026-12-15).
 * Words written in where the transcript left them out (`addedAt`) stay out: this reading writes down every word it
 * hears, and where it stops before that second, they would follow its last word.
 */
export function asCorrected(ctx: Ctx, projectId: string, media: { id: string; transcriptId?: string }, words: TranscriptWord[]): TranscriptWord[] {
  const id = linkedTranscriptId(ctx, projectId, media.id, media.transcriptId);
  if (!id || !words.length) return words;
  const row = ctx.db.prepare("SELECT json_extract(json, '$.wordFixes') AS fixes FROM transcripts WHERE id = ? AND project_id = ?").get(id, projectId) as { fixes: string | null } | undefined;
  const fixes = TranscriptWordFix.array().safeParse(JSON.parse(row?.fixes ?? "[]"));
  const spelled = fixes.data?.filter(fix => fix.addedAt === undefined);
  if (!spelled?.length) return words;
  const text = words.map(w => w.text.trim()).join(" ");
  return applyWordFixes({ id, mediaId: media.id, segments: [{ id: "scan", start: words[0]!.start, end: words.at(-1)!.end, text, words }] }, spelled).segments[0]!.words;
}
