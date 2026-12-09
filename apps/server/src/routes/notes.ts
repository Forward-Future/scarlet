import { rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { isMultipartRequest, parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { Hono } from "hono";
import { z } from "zod/v3";
import { CreateNoteRequest, UpdateNoteRequest } from "@scarlet/shared";
import { Author, newId, Note } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, HttpError } from "../errors.js";
import { actorFor } from "../services/activity.js";
import { createNote } from "../services/notes.js";
import { requestAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { notify } from "../services/notify.js";
import { readDictation } from "../transcribe/dictation.js";
import { getDictationProvider } from "../transcribe/index.js";
import { formFile, jsonBody, multipartError, requireProjectHeader, requireScoped } from "./util.js";

const NO_SPEECH = "Didn’t catch any words. Try again, or type it.";
const NOT_CONFIGURED = "To use voice, select and configure OpenAI or local whisper.cpp transcription in Settings.";

/** Count the incoming bytes before buffering a voice command or parsing its embedded metadata. */
export async function voiceForm(request: Request, maxBytes = 64 * 1024 * 1024) {
  const fields: Record<string, string | File> = Object.create(null);
  if (!isMultipartRequest(request)) return fields;
  const tooLarge = () => new HttpError(413, "voice_too_large", "The voice recording is too large. Send a shorter recording.");
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge();
  try {
    for await (const part of parseMultipartRequest(request, { maxTotalSize: maxBytes, maxFileSize: maxBytes, maxParts: 32 })) {
      if (part.isFile) {
        if (part.name === "audio") fields.audio = new File([await part.bytes()], part.filename || "voice.webm", { type: part.mediaType });
      } else if (part.name) {
        let size = 0;
        const chunks: Uint8Array[] = [];
        for await (const chunk of part) {
          size += chunk.byteLength;
          if (size > 65536) throw new HttpError(413, "voice_metadata_too_large", "Voice note metadata exceeds 64 KiB.");
          chunks.push(chunk);
        }
        fields[part.name] = Buffer.concat(chunks).toString("utf8");
      }
    }
  } catch (error) {
    multipartError(error, { tooLarge, tooManyParts: tooLarge, invalid: () => badRequest("bad_voice_form", "Invalid voice recording form.") });
  }
  return fields;
}

/** The recording a voice form carries, and the extension to keep it under. */
function voiceAudio(form: Record<string, string | File>) {
  const audio = formFile(form.audio);
  if (!audio) throw badRequest("missing_audio", "multipart field `audio` is required");
  return { audio, ext: extname(audio.name || "").toLowerCase() || ".webm" };
}

export function noteRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireNote = (noteId: string, projectId?: string) => requireScoped(ctx.repos.notes, "note", noteId, projectId);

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
  r.post("/speech", async (c) => {
    const form = await voiceForm(c.req.raw);
    const { audio, ext } = voiceAudio(form);
    const provider = getDictationProvider(ctx);
    if (!provider) throw badRequest("transcription_not_configured", NOT_CONFIGURED);
    const abs = join(ctx.paths.tmp, `${newId("speech")}${ext}`);
    const wav = join(ctx.paths.tmp, `${newId("speech")}.wav`);
    await writeFile(abs, Buffer.from(await audio.arrayBuffer()));
    try {
      const text = await readDictation(ctx, provider, { audioPath: abs, wavPath: wav, signal: c.req.raw.signal });
      if (!text) throw badRequest("no_speech", NO_SPEECH);
      return c.json({ text });
    } finally {
      await rm(abs, { force: true });
      await rm(wav, { force: true });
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
