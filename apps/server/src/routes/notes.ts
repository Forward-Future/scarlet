import { writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { isMultipartRequest, parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { Hono } from "hono";
import { z } from "zod/v3";
import { removeTemporary } from "@scarlet/render";
import { CreateNoteRequest, ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING, ELEVENLABS_SIGN_IN_REQUIRED,
  LIVE_DICTATION_RECORD_AGAIN, LIVE_DICTATION_SETTINGS_CHANGED, UpdateNoteRequest } from "@scarlet/shared";
import { Author, newId, Note } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { actorFor } from "../services/activity.js";
import { createNote } from "../services/notes.js";
import { requestAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { notify } from "../services/notify.js";
import { readDictation } from "../transcribe/dictation.js";
import { ElevenLabsAuthorizationError } from "../transcribe/elevenlabs.js";
import { elevenLabsWorkspaceRevision, liveDictationRevision } from "../transcribe/elevenlabsSetup.js";
import { getDictationProvider } from "../transcribe/index.js";
import { jsonBody, multipartError, requireProjectHeader, requireScoped } from "./util.js";

const NO_SPEECH = "Didn’t catch any words. Try again, or type it.";
const NOT_CONFIGURED = "To use voice, set up speech transcription in Settings.";

function liveDictationPolicy(ctx: Ctx, expected: string) {
  const policy = ctx.repos.settings.liveDictationPolicy();
  if (policy.settings.provider !== "elevenlabs" || !policy.settings.elevenLabs?.liveDictation ||
    expected.split("/", 1)[0] !== String(policy.revision)) {
    throw conflict(LIVE_DICTATION_SETTINGS_CHANGED, LIVE_DICTATION_RECORD_AGAIN);
  }
  if (expected !== liveDictationRevision(policy.revision, elevenLabsWorkspaceRevision(ctx))) {
    throw conflict(ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
  }
  return policy;
}

/** Keep only the dictation audio, enforcing the upload limits even on fields we discard. */
export async function readVoiceRecording(request: Request, maxBytes = 64 * 1024 * 1024) {
  const missing = () => badRequest("missing_audio", "multipart field `audio` is required");
  if (!isMultipartRequest(request)) throw missing();
  let recording: { audio: Uint8Array; ext: string } | undefined;
  const tooLarge = () => new HttpError(413, "voice_too_large", "The voice recording is too large. Send a shorter recording.");
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge();
  try {
    for await (const part of parseMultipartRequest(request, { maxTotalSize: maxBytes, maxFileSize: maxBytes, maxParts: 32 })) {
      if (part.isFile) {
        if (part.name === "audio") recording = { audio: await part.bytes(), ext: extname(part.filename ?? "").toLowerCase() || ".webm" };
      } else if (part.name) {
        if (part.name === "audio") recording = undefined;
        let size = 0;
        for await (const chunk of part) {
          size += chunk.byteLength;
          if (size > 65536) throw new HttpError(413, "voice_metadata_too_large", "Voice note metadata exceeds 64 KiB.");
        }
      }
    }
  } catch (error) {
    multipartError(error, { tooLarge, tooManyParts: tooLarge, invalid: () => badRequest("bad_voice_form", "Invalid voice recording form.") });
  }
  if (!recording) throw missing();
  return recording;
}

export function noteRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireNote = (noteId: string, projectId?: string) => {
    const note = requireScoped(ctx.repos.notes, "note", noteId, projectId);
    // Not one in the copy a project leaves in Trash when it moves to another computer, as for an edit (changes.ts).
    requireProjectHeader(ctx, note.projectId);
    return note;
  };

  r.post("/projects/:id/notes", async (c) => {
    const body = await jsonBody(c, CreateNoteRequest);
    const result = await createNote(ctx, c.var.user, c.req.param("id"), body, requestAttempt(c.req.raw));
    return c.json(result, 201);
  });

  /**
   * Pre-warm the local dictation runtime while the editor is speaking so the model
   * is already loaded when the recording finishes. Returns immediately.
   */
  r.post("/speech/warm", (c) => {
    const provider = getDictationProvider(ctx);
    if (provider?.warm) {
      void provider.warm(ctx.shutdown).catch(() => {});
    }
    return c.body(null, 204);
  });

  /**
   * Speech to text for voice-driven actions (revise a change, answer an agent,
   * give an instruction). The audio is transcribed and discarded.
   */
  // Separate paths fail closed against an older engine. No live sample, final recording or
  // retry from a local session can be forwarded to a provider selected mid-recording.
  r.on("POST", ["/speech", "/speech/local/preview", "/speech/local/final"], async (c) => {
    const local = c.req.path.includes("/speech/local/");
    const preview = local && c.req.path.endsWith("/preview");
    const expectedConnection = c.req.query("elevenLabsConnection");
    if (expectedConnection !== undefined) liveDictationPolicy(ctx, expectedConnection);
    const { audio, ext } = await readVoiceRecording(c.req.raw, preview ? 512_000 : undefined);
    const policy = expectedConnection === undefined ? ctx.repos.settings.transcriptionPolicy() : liveDictationPolicy(ctx, expectedConnection);
    if (local && (!c.var.editor || policy.settings.provider !== "whispercpp")) {
      throw conflict("local_dictation_changed", "Local dictation is unavailable. Check transcription settings and try again.");
    }
    const provider = getDictationProvider(ctx, policy);
    // Compare the exact credential the provider captured, including a switch during request setup.
    if (expectedConnection !== undefined && expectedConnection !== liveDictationRevision(policy.revision, provider?.workspaceRevision)) {
      throw conflict(ELEVENLABS_CONNECTION_CHANGED, ELEVENLABS_RETRY_RECORDING);
    }
    if (!provider) throw badRequest("transcription_not_configured", NOT_CONFIGURED);
    if (local && (provider.localModel === "custom" || (preview && (provider.localModel !== "whispercpp" || !ctx.whisperCliBundled)))) {
      throw conflict("local_dictation_changed", "The built-in dictation model is unavailable.");
    }
    const abs = join(ctx.paths.tmp, `${newId("speech")}${ext}`);
    const wav = join(ctx.paths.tmp, `${newId("speech")}.wav`);
    await writeFile(abs, audio);
    try {
      const text = await readDictation(ctx, provider, { audioPath: abs, wavPath: wav, signal: c.req.raw.signal,
        ...(local && { preview, localPolicy: policy.signal }) });
      if (preview) return c.json({ text });
      if (!text) throw badRequest("no_speech", NO_SPEECH);
      return c.json({ text });
    } catch (error) {
      if (expectedConnection !== undefined && policy.signal.aborted) throw conflict(LIVE_DICTATION_SETTINGS_CHANGED, LIVE_DICTATION_RECORD_AGAIN);
      if (!(error instanceof ElevenLabsAuthorizationError)) throw error;
      if (!error.browserSignIn) throw badRequest("elevenlabs_authorization_failed", error.message);
      if (!c.var.editor) throw badRequest("elevenlabs_authorization_failed", "Sign in to ElevenLabs again on the computer that holds this project.");
      throw badRequest(ELEVENLABS_SIGN_IN_REQUIRED, error.message);
    } finally {
      await Promise.all([removeTemporary(abs), removeTemporary(wav)]);
    }
  });

  r.get("/projects/:id/notes", (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const state = c.req.query("state");
    const notes = ctx.repos.notes.select("project_id = ?" + (state ? " AND state = ?" : ""),
      state ? [project.id, Note.shape.state.parse(state)] : [project.id], "created_at DESC");
    return c.json({ notes });
  });

  r.on("PATCH", ["/notes/:noteId", "/projects/:projectId/notes/:noteId"], async (c) => {
    const body = await jsonBody(c, UpdateNoteRequest);
    const saved = ctx.db.transaction(() => {
      const note = requireNote(c.req.param("noteId"), c.req.param("projectId"));
      requireProjectLocalPauseTarget(ctx, requestAttempt(c.req.raw), note.projectId, note.id);
      // Requests are given the open notes only, and one on a raw file holds for each of them until the editor takes it off.
      if (note.mediaId && (body.state === "resolved" || body.state === "in_progress"))
        throw badRequest("note_on_file_resolved", "A note on a raw file stays open, because it holds for every later request too. Set it to dismissed only if the editor asked to take it off.");
      return ctx.repos.notes.put({ ...note, ...body, updatedAt: now() });
    }, "immediate")();
    ctx.bus.publish({ type: "note.updated", projectId: saved.projectId, note: saved });
    return c.json({ note: saved });
  });

  // Agent → human reply. It is kept beside the note, under the name of whoever gave it: an agent works through the
  // editor's own sign-in, so the reply says which agent it is. The note's text stays the editor's words, which is
  // what the request it was sent as is matched by.
  r.on("POST", ["/notes/:noteId/reply", "/projects/:projectId/notes/:noteId/reply"], async (c) => {
    const body = await jsonBody(c, z.object({ text: z.string().min(1), author: Author.optional() }));
    const author = body.author ?? actorFor(c.var.user);
    const who = author.name;
    const saved = ctx.db.transaction(() => {
      const note = requireNote(c.req.param("noteId"), c.req.param("projectId"));
      requireProjectLocalPauseTarget(ctx, requestAttempt(c.req.raw), note.projectId, note.id);
      return ctx.repos.notes.put({ ...note, replies: [...(note.replies ?? []), { text: body.text, author, createdAt: now() }], updatedAt: now() });
    }, "immediate")();
    ctx.bus.publish({ type: "note.updated", projectId: saved.projectId, note: saved });
    notify(ctx, `${who} replied to your note`, { body: body.text, projectId: saved.projectId, link: `/p/${encodeURIComponent(saved.projectId)}?note=${encodeURIComponent(saved.id)}` });
    return c.json({ note: saved });
  });

  return r;
}
