import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ScarletClient } from "@scarlet/shared";
import { createProject, Transcript } from "@scarlet/timeline";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import { Db, migrate, openDb } from "../db.js";
import { createRepos } from "../repo/index.js";
import { createTask, saveTask } from "./tasks.js";
import { fixTranscriptWords } from "./transcriptFix.js";
import { linkedTranscript, transcriptLanguage, transcriptReader } from "./transcriptReader.js";

it("installs read indexes on a populated library and keeps cached words current across rollback and id reuse", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-transcript-index-"));
  const db = new Db(join(dir, "scarlet.db"));
  migrate(db);
  const version = db.pragma("user_version", { simple: true });
  const repos = createRepos(db);
  // Populate this older library using the columns it had before the current engine opens it.
  const project = createProject("Legacy transcript");
  db.prepare("INSERT INTO projects (id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run("p", project.name, JSON.stringify(project.settings), project.createdAt, project.updatedAt);
  repos.tasks.put({ id: "task", projectId: "p", kind: "edit", agent: "codex", state: "done", context: {}, changeIds: [],
    instruction: "First cut", createdBy: { type: "human", name: "Editor" }, question: null, summary: null, hostId: null });
  const document = (text: string) => ({ id: "t", mediaId: "mic", projectId: "p", segments: [{ id: "s", start: 0, end: 1, text, words: [] }] });
  repos.transcripts.put(document("original"));
  const question = repos.taskEvents.append({ type: "question", id: "q", taskId: "task", at: "2026-01-01T00:00:00.000Z", text: "Keep it?" });
  db.close();

  const { ctx } = createApp({ dataDir: dir, env: {}, log() {} });
  try {
    expect(ctx.db.pragma("user_version", { simple: true })).toBe(version);
    expect(ctx.repos.taskEvents.list("task", "questionsAndAnswers")).toEqual([question]);
    const media = { id: "mic", name: "Mic", path: "mic.wav", kind: "audio" as const, status: "ready" as const, projectId: "p" };
    const reader = transcriptReader(ctx);
    const words = () => reader.read(media, null, null, false)?.segments[0]?.text;
    expect(words()).toBe("original");
    expect(() => ctx.db.transaction(() => {
      ctx.repos.transcripts.put(document("tentative"));
      expect(words()).toBe("tentative");
      throw new Error("roll back");
    })()).toThrow("roll back");
    expect(words()).toBe("original");
    ctx.repos.transcripts.remove("t");
    ctx.repos.transcripts.put(document("replacement"));
    expect(words()).toBe("replacement");
  } finally { await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("searches across segment boundaries with inherited speaker roles and refreshes same-id writes from another engine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-search-"));
  const { ctx, app } = createApp({ dataDir: dir, env: {}, log() {} });
  const peer = openDb(ctx.paths.db);
  try {
    const project = ctx.repos.projects.insert(createProject("Search"));
    const media = ctx.repos.projects.putMedia(project.id, { id: "mic", path: "mic.wav", kind: "audio", name: "Mic",
      transcriptId: "t", voiceRoles: { me: 2, other: 3 } }, "ready");
    const transcript = { id: "t", mediaId: media.id, projectId: project.id, segments: [
      // Keep storage order for the transcript, but match its words in time order.
      { id: "second", start: 2, end: 4, text: "next line", words: [] },
      { id: "first", start: 0, end: 2, text: "Here’s", words: [
        { text: "Here’s", start: 1, end: 2, voiceRoleInput: 2, detectedSpeaker: 1 },
      ] },
    ] };
    ctx.repos.transcripts.put(transcript);
    const client = new ScarletClient({ baseUrl: "https://search.local", token: accessToken(ctx), fetch: (url, init) => app.request(url, init) });
    const find = () => client.searchTranscript(media.id, "HERES, next", 1);
    const expected = { segmentCount: 2, wordCount: 3, matches: [{ start: 1, end: 3, speaker: "me", wordIndex: 0,
      text: "Here’s next", context: "[ Here’s next ] line" }] };
    expect(await find()).toEqual(expected);
    const search = (known: string) => client.searchTranscript(media.id, "HERES, next", 1, known);
    const cold = await search("");
    expect(cold).toEqual({ ...expected, wordSnapshot: { id: expect.any(String), texts: ["Here’s", "next", "line"] } });
    if (!("wordSnapshot" in cold) || !cold.wordSnapshot) throw new Error("missing word snapshot");
    const known = cold.wordSnapshot.id;
    expect(await search(known)).toEqual({ ...expected, wordSnapshot: { id: known } });
    expect((await client.transcript(media.id, { from: 2, to: 3 })).segments.map(s => s.id)).toEqual(["second"]);
    ctx.repos.projects.putMedia(project.id, { ...media, voiceRoles: { me: 3, other: 2 } }, "ready");
    expect(await find()).toMatchObject({ matches: [{ speaker: "other voices · Speaker 1" }] });
    peer.prepare("UPDATE transcripts SET json = json_set(json, '$.segments[1].words[0].text', 'There') WHERE id = ?").run("t");
    expect(await find()).toEqual({ segmentCount: 2, wordCount: 3, matches: [] });
    const refreshed = await search(known);
    expect(refreshed).toMatchObject({ matches: [], wordSnapshot: { texts: ["There", "next", "line"] } });
    expect(refreshed).not.toMatchObject({ wordSnapshot: { id: known } });
    expect((await client.transcript(media.id, { from: 0, to: 2 })).segments[0]!.words[0]!.text).toBe("There");
    // A completed rerun links a new transcript while the old document can still be stored.
    ctx.repos.transcripts.put({ ...transcript, id: "replacement" });
    ctx.repos.projects.putMedia(project.id, { ...media, transcriptId: "replacement" }, "ready");
    expect(await find()).toEqual(expected);
    expect((await client.transcript(media.id, { from: 0, to: 2 })).id).toBe("replacement");
    peer.prepare("DELETE FROM transcripts WHERE id = ?").run("replacement");
    await expect(find()).rejects.toMatchObject({ status: 404 });
  } finally { peer.close(); await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("releases an event-based status wait on cancellation and reads peer-owned work without waiting", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-transcribe-wait-"));
  const { ctx, app } = createApp({ dataDir: dir, env: {}, log() {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Wait"));
    const task = createTask(ctx, { projectId: project.id, kind: "transcribe", agent: "api", instruction: "Transcribe",
      state: "running", context: { mediaId: "mic" }, createdBy: { type: "scarlet", name: "Scarlet" } });
    const client = new ScarletClient({ baseUrl: "https://status.local", token: accessToken(ctx), fetch: (url, init) => app.request(url, init) });
    expect(await client.waitForTranscription(task.id)).toMatchObject({ task: { state: "running" } });
    ctx.transcriptions.set(task.id, { controller: new AbortController(), done: Promise.resolve(null) });
    const before = ctx.bus.listenerCount("ws");
    const waiting = client.waitForTranscription(task.id);
    await vi.waitFor(() => expect(ctx.bus.listenerCount("ws")).toBe(before + 1));
    saveTask(ctx, { ...task, state: "cancelled" });
    expect(await waiting).toMatchObject({ task: { state: "cancelled" }, waited: true });
    expect(ctx.bus.listenerCount("ws")).toBe(before);
  } finally { await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("keeps a long recording's transcript read, rather than reading it whole again for every page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-long-transcript-"));
  const { ctx } = createApp({ dataDir: dir, env: {}, log() {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Long"));
    const media = ctx.repos.projects.putMedia(project.id, { id: "mic", path: "mic.wav", kind: "audio", name: "Mic", transcriptId: "t" }, "ready");
    // About as long, saved, as the words of two and a half hours of talk.
    const segments = Array.from({ length: 2000 }, (_, i) => ({ id: `s${i}`, start: i, end: i + 1, text: "word ".repeat(800), words: [] }));
    ctx.repos.transcripts.put({ id: "t", mediaId: media.id, projectId: project.id, segments });
    const reader = transcriptReader(ctx);
    const read = () => reader.read({ ...media, projectId: project.id }, null, null, false);
    const first = read();
    expect(first?.segments).toHaveLength(2000);
    expect(read()).toBe(first);
  } finally { await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("reads the words as they are now for a check that holds its recording as it was before they were fixed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-transcript-fixed-"));
  const { ctx } = createApp({ dataDir: dir, env: {}, log() {} });
  try {
    const project = ctx.repos.projects.insert(createProject("Interview"));
    ctx.repos.transcripts.put({ id: "heard", mediaId: "mic", projectId: project.id, language: "de", segments: [
      { id: "s", start: 0, end: 1, text: "Scarlett", words: [{ text: "Scarlett", start: 0, end: 1 }] },
    ] });
    // A closing check runs for minutes with the project it read as it began.
    const began = { ...ctx.repos.projects.putMedia(project.id, { id: "mic", path: "mic.wav", kind: "audio", name: "Mic", transcriptId: "heard" }, "ready"), projectId: project.id };
    const reader = transcriptReader(ctx);
    expect(reader.read(began, null, null, false)?.segments[0]?.text).toBe("Scarlett");
    fixTranscriptWords(ctx, project.id, { find: "Scarlett", replace: "Scarlet" });
    expect(ctx.repos.transcripts.get("heard")).toBeNull();
    expect(reader.read(began, null, null, false)?.segments[0]?.text).toBe("Scarlet");
    expect(linkedTranscript(ctx, project.id, "mic", began.transcriptId)?.segments[0]?.text).toBe("Scarlet");
    expect(transcriptLanguage(ctx, project.id, began)).toBe("de");
  } finally { await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});

it("shares one cached reader per engine across linkedTranscript and read, without thrashing voice-role projections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-shared-transcript-reader-"));
  const { ctx } = createApp({ dataDir: dir, env: {}, log() {} });
  const peer = openDb(ctx.paths.db);
  try {
    const project = ctx.repos.projects.insert(createProject("Shared"));
    const media = ctx.repos.projects.putMedia(project.id, {
      id: "mic", path: "mic.wav", kind: "audio", name: "Mic", transcriptId: "t", voiceRoles: { me: 2, other: 3 },
    }, "ready");
    const mediaWithRoles = { ...media, projectId: project.id };

    // Missing or unlinked transcripts still return undefined.
    expect(linkedTranscript(ctx, project.id, media.id, media.transcriptId)).toBeUndefined();
    expect(linkedTranscript(ctx, project.id, media.id)).toBeUndefined();

    ctx.repos.transcripts.put({
      id: "t", mediaId: media.id, projectId: project.id, segments: [
        { id: "s", start: 0, end: 2, text: "hello world", words: [
          { text: "hello", start: 0, end: 1, voiceRoleInput: 2, detectedSpeaker: 1 },
          { text: "world", start: 1, end: 2, voiceRoleInput: 3, detectedSpeaker: 2 },
        ] },
      ],
    });

    const readerA = transcriptReader(ctx);
    const readerB = transcriptReader(ctx);
    expect(readerB).toBe(readerA);

    const repoGet = vi.spyOn(ctx.repos.transcripts, "get");
    const schemaParse = vi.spyOn(Transcript, "parse");
    const jsonParse = vi.spyOn(JSON, "parse");
    try {
      // (a) Repeated linkedTranscript calls reuse the cached Transcript with one parse.
      const first = linkedTranscript(ctx, project.id, media.id, media.transcriptId);
      const second = linkedTranscript(ctx, project.id, media.id, media.transcriptId);
      expect(first).toBeDefined();
      expect(second).toBe(first);
      expect(repoGet).not.toHaveBeenCalled();
      expect(jsonParse).toHaveBeenCalledTimes(1);
      expect(schemaParse).toHaveBeenCalledTimes(1);

      // (d) transcriptReader(ctx) shares the exact cached document loaded by linkedTranscript.
      const unlabelled = readerA.read({ id: media.id, projectId: project.id, transcriptId: media.transcriptId }, null, null, false);
      expect(unlabelled).toBe(first);
      expect(jsonParse).toHaveBeenCalledTimes(1);
      expect(schemaParse).toHaveBeenCalledTimes(1);

      // (c) Alternating read() with voiceRoles and linkedTranscript() does not overwrite the role-labelled full view or search snapshot.
      const labelled1 = readerB.read(mediaWithRoles, null, null, false)!;
      expect(labelled1).not.toBe(first);
      expect(labelled1.segments[0]!.words[0]!.speaker).toBe("me");
      expect(first!.segments[0]!.words[0]!.speaker).toBeUndefined();
      const snap1 = readerA.search(labelled1, "hello", 1, "").wordSnapshot!.id;

      expect(linkedTranscript(ctx, project.id, media.id, media.transcriptId)).toBe(first);
      const labelled2 = readerA.read(mediaWithRoles, null, null, false)!;
      expect(labelled2).toBe(labelled1);
      expect(readerB.search(labelled2, "hello", 1, snap1).wordSnapshot).toEqual({ id: snap1 });
      expect(jsonParse).toHaveBeenCalledTimes(1);
      expect(schemaParse).toHaveBeenCalledTimes(1);

      // (b) Updating the transcript in SQLite bumps transcript_revisions and immediately invalidates the cache.
      peer.prepare("UPDATE transcripts SET json = json_set(json, '$.segments[0].text', 'updated line', '$.segments[0].words[0].text', 'updated') WHERE id = ?").run("t");
      const refreshed = linkedTranscript(ctx, project.id, media.id, media.transcriptId)!;
      expect(refreshed).not.toBe(first);
      expect(refreshed.segments[0]!.text).toBe("updated line");
      expect(jsonParse).toHaveBeenCalledTimes(2);
      expect(schemaParse).toHaveBeenCalledTimes(2);
      expect(linkedTranscript(ctx, project.id, media.id, media.transcriptId)).toBe(refreshed);
      const refreshedLabelled = readerA.read(mediaWithRoles, null, null, false)!;
      expect(refreshedLabelled).not.toBe(labelled1);
      expect(readerA.search(refreshedLabelled, "updated", 1, snap1).wordSnapshot!.id).not.toBe(snap1);
      expect(jsonParse).toHaveBeenCalledTimes(2);
      expect(schemaParse).toHaveBeenCalledTimes(2);
    } finally {
      repoGet.mockRestore();
      schemaParse.mockRestore();
      jsonParse.mockRestore();
    }
  } finally { peer.close(); await ctx.close(); await rm(dir, { recursive: true, force: true }); }
});
