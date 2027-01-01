import { randomUUID } from "node:crypto";
import { flattenWords, indexTranscriptWords, type TranscriptSearchResult } from "@scarlet/shared";
import { Transcript, type DialogueVoiceRoles } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { savedVoiceLabels } from "./transcriptSources.js";

/** A single committed document. Its source can contain legacy fields and
 * omitted word arrays. Validate the requested segments before exposing them. */
class TranscriptDocument {
  private source: Transcript;
  private validated = false;
  private full?: { roles: DialogueVoiceRoles; transcript: Transcript };
  readonly bytes: number;

  constructor(json: string) {
    this.source = JSON.parse(json);
    // Allow room for parsed words, their optional role projections, and normalized search tokens.
    this.bytes = 128 + json.length * 5;
  }

  page(from: number | null, to: number | null, omitWords: boolean, roles?: DialogueVoiceRoles): Transcript {
    if (from === null && to === null && !omitWords) {
      if (!this.validated) {
        this.source = Transcript.parse(this.source);
        this.validated = true;
      }
      if (!roles) return this.source;
      if (!this.full || this.full.roles.me !== roles.me || this.full.roles.other !== roles.other) {
        this.full = { roles, transcript: savedVoiceLabels(this.source, roles) };
      }
      return this.full.transcript;
    }
    const selected = (this.source.segments ?? []).filter(s => (from === null || s.end > from) && (to === null || s.start < to));
    const page = { ...this.source, segments: omitWords ? selected.map(s => ({ ...s, words: [] })) : selected };
    return savedVoiceLabels(this.validated ? page : Transcript.parse(page), roles);
  }
}

/**
 * The transcript a recording's row names. A check that runs for minutes holds the row it began with, and correcting a
 * word replaces that transcript: it goes on with the one the recording names by then.
 */
function namedTranscriptId(ctx: Ctx, mediaId: string, transcriptId?: string): string | undefined {
  if (!transcriptId || ctx.db.prepare("SELECT 1 FROM transcripts WHERE id = ?").get(transcriptId)) return transcriptId;
  return ctx.repos.projects.getMedia(mediaId)?.transcriptId;
}

/** Read the language without loading every timed word for a cut. */
export function transcriptLanguage(ctx: Ctx, projectId: string, media: { id: string; transcriptId?: string }) {
  const id = namedTranscriptId(ctx, media.id, media.transcriptId);
  const select = "SELECT json_extract(json,'$.language') AS language FROM transcripts WHERE project_id = ? AND media_id = ?";
  const row = ctx.db.prepare(select + (id ? " AND id = ?" : " ORDER BY created_at DESC LIMIT 1"))
    .get(projectId, media.id, ...(id ? [id] : [])) as { language?: string } | undefined;
  return row?.language;
}

/** The id of the transcript a recording reads: the linked one, else its latest. */
export function linkedTranscriptId(ctx: Ctx, projectId: string, mediaId: string, transcriptId?: string): string | undefined {
  return namedTranscriptId(ctx, mediaId, transcriptId) ?? (ctx.db.prepare("SELECT id FROM transcripts WHERE media_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(mediaId, projectId) as { id: string } | undefined)?.id;
}

/**
 * The transcript a recording reads: the linked one, else its latest.
 * Shares the engine's cached, read-only document; callers must not mutate it.
 */
export function linkedTranscript(ctx: Ctx, projectId: string, mediaId: string, transcriptId?: string): Transcript | undefined {
  return transcriptReader(ctx).read({ id: mediaId, projectId, transcriptId }, null, null, false) ?? undefined;
}

const readers = new WeakMap<Ctx, ReturnType<typeof createTranscriptReader>>();

/** One revision-checked transcript cache per engine, shared across routes and services. */
export function transcriptReader(ctx: Ctx) {
  let reader = readers.get(ctx);
  if (!reader) readers.set(ctx, reader = createTranscriptReader(ctx));
  return reader;
}

function createTranscriptReader(ctx: Ctx) {
  const documents = new Map<string, { id: string; revision: string | null; doc: TranscriptDocument }>();
  let bytes = 0;
  // Room for two transcripts of a three-hour recording, as estimated below: each is read whole on every page of a pass.
  const budget = 96 * 1024 * 1024;
  const searches = new WeakMap<Transcript, { words: ReturnType<typeof flattenWords>; find: ReturnType<typeof indexTranscriptWords>; snapshotId?: string }>();
  return {
    read(media: Pick<MediaWithStatus, "id" | "transcriptId" | "voiceRoles"> & { projectId: string }, from: number | null, to: number | null, omitWords: boolean) {
      const cached = documents.get(media.id), named = namedTranscriptId(ctx, media.id, media.transcriptId);
      // Test the cache and fetch any replacement in the same SQLite snapshot. On a hit, even a
      // multi-megabyte transcript transfers only its id and revision. Peer writes and rollbacks
      // remain visible, including deletion followed by a new transcript with the original id.
      const select = `SELECT t.id, r.revision, CASE WHEN t.id IS ? AND r.revision IS ? THEN NULL ELSE t.json END AS json
        FROM transcripts t LEFT JOIN transcript_revisions r ON r.transcript_id = t.id WHERE t.media_id = ? AND t.project_id = ?`;
      const row = ctx.db.prepare(select + (named ? " AND t.id = ?" : " ORDER BY t.created_at DESC LIMIT 1"))
        .get(cached?.id, cached?.revision, media.id, media.projectId, ...(named ? [named] : [])) as
        { id: string; revision: string | null; json: string | null } | undefined;
      if (cached) {
        documents.delete(media.id);
        bytes -= cached.doc.bytes;
      }
      if (!row) return null;
      const entry = row.json === null ? cached! : { id: row.id, revision: row.revision, doc: new TranscriptDocument(row.json) };
      if (entry.doc.bytes <= budget) {
        documents.set(media.id, entry);
        bytes += entry.doc.bytes;
        for (const [id, old] of documents) {
          if (bytes <= budget) break;
          documents.delete(id);
          bytes -= old.doc.bytes;
        }
      }
      return entry.doc.page(from, to, omitWords, media.voiceRoles);
    },
    search(transcript: Transcript, query: string, contextWords: number, knownWordSnapshot?: string): TranscriptSearchResult {
      let index = searches.get(transcript);
      if (!index) {
        const words = flattenWords(transcript);
        index = { words, find: indexTranscriptWords(words) };
        searches.set(transcript, index);
      }
      const result: TranscriptSearchResult = { segmentCount: transcript.segments.length, wordCount: index.words.length, matches: index.find(query, contextWords) };
      if (knownWordSnapshot !== undefined) {
        const id = index.snapshotId ??= randomUUID();
        result.wordSnapshot = knownWordSnapshot === id ? { id } : { id, texts: index.words.map(w => w.text) };
      }
      return result;
    },
  };
}
