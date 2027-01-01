import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProject, type MediaAsset, type TranscriptSegment } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import type { Ctx } from "../context.js";
import type { MediaWithStatus } from "../repo/projects.js";
import type { TranscriptionProvider } from "../transcribe/index.js";

const mockState = vi.hoisted(() => ({
  provider: null as TranscriptionProvider | null,
  onAlign: null as ((segments: TranscriptSegment[]) => Promise<TranscriptSegment[]> | TranscriptSegment[]) | null,
}));

vi.mock("../transcribe/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcribe/index.js")>();
  return {
    ...actual,
    getTranscriptionProvider: () => mockState.provider,
    effectiveProviderName: (configured: string, override?: string) => override ?? mockState.provider?.name ?? configured,
  };
});

vi.mock("../transcribe/wordAlign.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcribe/wordAlign.js")>();
  return {
    ...actual,
    alignsLanguage: () => true,
    alignTranscript: async (_ctx: Ctx, input: { segments: TranscriptSegment[] }) =>
      mockState.onAlign ? await mockState.onAlign(input.segments) : input.segments,
  };
});

vi.mock("../transcribe/transcriptHoles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../transcribe/transcriptHoles.js")>();
  return {
    ...actual,
    fillTranscriptHoles: async (input: { segments: TranscriptSegment[] }) => input.segments,
  };
});

vi.mock("../render/ffmpeg.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../render/ffmpeg.js")>();
  return {
    ...actual,
    extractWav: async () => {},
  };
});

import { createTask, saveTask } from "./tasks.js";
import { latestTranscription, settleAlignment, startTranscription } from "./transcription.js";

const SAMPLE_SEGMENTS: TranscriptSegment[] = [
  { id: "seg_1", start: 0, end: 1, text: "hello", words: [{ text: "hello", start: 0.1, end: 0.6 }] },
];

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  mockState.provider = null;
  mockState.onAlign = null;
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-keep-times-"));
  const workspace: ScarletApp = createApp({ dataDir: join(dir, "library"), skillsSeedDir: join(dir, "empty"), env: {}, log: () => {} });
  cleanups.push(async () => {
    await workspace.ctx.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { ctx } = workspace;
  vi.spyOn(ctx.speakers, "begin").mockImplementation(() => {});
  const project = ctx.repos.projects.insert(createProject("Primary", { width: 160, height: 90, fps: 25 }));
  const other = ctx.repos.projects.insert(createProject("Other", { width: 160, height: 90, fps: 25 }));
  return { ctx, projectId: project.id, otherProjectId: other.id };
}

function addMedia(ctx: Ctx, projectId: string, id: string, transcriptId?: string): MediaAsset {
  const mediaDir = ctx.paths.media(projectId);
  mkdirSync(mediaDir, { recursive: true });
  writeFileSync(join(mediaDir, `${id}.wav`), "stub");
  return ctx.repos.projects.putMedia(projectId, {
    id,
    path: `${id}.wav`,
    kind: "audio",
    name: `${id}.wav`,
    ...(transcriptId && { transcriptId }),
  }, "ready");
}

function addAligningTranscript(
  ctx: Ctx,
  projectId: string,
  id: string,
  mediaId: string,
  extra?: { provider?: string; localModel?: string; createdAt?: string },
) {
  return ctx.repos.transcripts.put({
    id,
    projectId,
    mediaId,
    segments: SAMPLE_SEGMENTS,
    aligning: { through: 0.2 },
    ...extra,
  });
}

function stubProvider(name: TranscriptionProvider["name"] = "openai", localModel?: TranscriptionProvider["localModel"]): TranscriptionProvider {
  return {
    name,
    localModel,
    modelLabel: "sample-model",
    transcribe: async () => ({ language: "en", segments: SAMPLE_SEGMENTS }),
  };
}

function addTranscribeTask(ctx: Ctx, projectId: string, mediaId: string, state: "done" | "failed" | "cancelled" | "running", createdAt?: string, interrupted?: boolean) {
  const created = createTask(ctx, {
    projectId,
    kind: "transcribe",
    agent: "api",
    instruction: `Transcribe ${mediaId}`,
    context: { mediaId, transcribedWith: "openai" },
    createdBy: { type: "scarlet", name: "Scarlet" },
    state,
    ...(interrupted !== undefined && { interrupted }),
  });
  if (createdAt) {
    const updated = { ...created, createdAt };
    ctx.db.prepare("UPDATE tasks SET created_at = ?, json = ? WHERE id = ?").run(createdAt, JSON.stringify(updated), created.id);
    return ctx.repos.tasks.get(created.id)!;
  }
  return created;
}

function seedBackgroundProjects(ctx: Ctx) {
  const insTask = ctx.db.prepare(
    "INSERT INTO tasks (id, project_id, kind, agent, state, host_id, json, created_at) VALUES (?, ?, ?, 'api', ?, NULL, ?, ?)",
  );
  const insTr = ctx.db.prepare(
    "INSERT INTO transcripts (id, project_id, media_id, json, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const base = Date.UTC(2025, 0, 1);
  let seq = 0;
  ctx.db.transaction(() => {
    for (let p = 0; p < 12; p++) {
      const proj = ctx.repos.projects.insert(createProject(`Bg ${p}`, { width: 160, height: 90, fps: 25 }));
      for (let m = 0; m < 10; m++) {
        const createdAt = new Date(base + ++seq * 1000).toISOString();
        const mid = `med_bg_${p}_${m}`;
        insTr.run(`trs_bg_${p}_${m}`, proj.id, mid, JSON.stringify({ id: `trs_bg_${p}_${m}`, projectId: proj.id, mediaId: mid, segments: [] }), createdAt);
      }
      for (let t = 0; t < 50; t++) {
        const createdAt = new Date(base + ++seq * 1000).toISOString();
        const tid = `tsk_bg_${p}_${t}`;
        const kind = t < 5 ? "transcribe" : "edit";
        const state = t % 3 === 0 ? "failed" : "done";
        insTask.run(tid, proj.id, kind, state, JSON.stringify({
          id: tid, projectId: proj.id, kind, agent: "api", state, instruction: tid,
          context: { mediaId: `med_bg_${p}_${t % 10}` }, createdAt,
        }), createdAt);
      }
    }
  })();
}

describe("keepTimes project scoping", () => {
  it("uses project-scoped tasks_project_state and transcripts_media plans under NO_ANALYZE and WITH_ANALYZE", async () => {
    const { ctx, projectId } = await setup();
    seedBackgroundProjects(ctx);
    const media = addMedia(ctx, projectId, "med_eqp");
    mockState.provider = stubProvider("openai");

    let runTaskId = "";
    const prepare = vi.spyOn(ctx.db, "prepare");
    mockState.onAlign = (segments) => {
      const current = ctx.repos.tasks.get(runTaskId)!;
      saveTask(ctx, { ...current, state: "cancelled" });
      prepare.mockClear();
      return segments;
    };

    const run = startTranscription(ctx, projectId, media, "openai");
    runTaskId = run.task.id;
    expect(await run.done).toBeNull();

    const calls = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();

    const ownerSql = calls.find(sql => sql.includes("FROM tasks") && sql.includes("$.context.mediaId"));
    const transcriptSql = calls.find(sql => sql.includes("FROM transcripts") && sql.includes("$.aligning"));
    expect(ownerSql).toBeDefined();
    expect(transcriptSql).toBeDefined();
    expect(ownerSql).toContain("project_id = ?");
    expect(ownerSql).not.toContain("INDEXED BY");
    expect(transcriptSql).toContain("project_id = ?");
    expect(transcriptSql).not.toContain("INDEXED BY");

    const planOf = (sql: string, params: unknown[]) =>
      (ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(row => row.detail);

    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
    const ownerNoAnalyze = planOf(ownerSql!, [projectId, media.id]);
    const trNoAnalyze = planOf(transcriptSql!, [projectId, media.id]);
    expect(ownerNoAnalyze).toContain("SEARCH tasks USING INDEX tasks_project_state (project_id=?)");
    expect(ownerNoAnalyze.join("; ")).not.toContain("SCAN tasks");
    expect(trNoAnalyze).toContain("SEARCH transcripts USING INDEX transcripts_media (media_id=?)");
    expect(trNoAnalyze.join("; ")).not.toContain("SCAN transcripts");

    ctx.db.exec("ANALYZE");
    const ownerWithAnalyze = planOf(ownerSql!, [projectId, media.id]);
    const trWithAnalyze = planOf(transcriptSql!, [projectId, media.id]);
    expect(ownerWithAnalyze).toContain("SEARCH tasks USING INDEX tasks_project_state (project_id=?)");
    expect(ownerWithAnalyze.join("; ")).not.toContain("SCAN tasks");
    expect(trWithAnalyze).toContain("SEARCH transcripts USING INDEX transcripts_media (media_id=?)");
    expect(trWithAnalyze.join("; ")).not.toContain("SCAN transcripts");

    expect(latestTranscription(ctx, projectId, media.id)?.id).toBe(runTaskId);
    const saved = ctx.repos.transcripts.get(ctx.repos.projects.getMedia(media.id)!.transcriptId!)!;
    expect(saved.aligning).toBeUndefined();
  });

  it("clears aligning when owner is latest (even with a newer task in another project) and leaves other project transcripts alone", async () => {
    const { ctx, projectId, otherProjectId } = await setup();
    const media = addMedia(ctx, projectId, "med_scoped");
    const foreignTranscript = addAligningTranscript(ctx, otherProjectId, "trs_foreign", media.id);
    mockState.provider = stubProvider("openai");

    let runTaskId = "";
    mockState.onAlign = (segments) => {
      const current = ctx.repos.tasks.get(runTaskId)!;
      saveTask(ctx, { ...current, state: "cancelled" });
      // A newer transcription task with the same mediaId in another project must not suppress keepTimes.
      addTranscribeTask(ctx, otherProjectId, media.id, "done", "2099-01-01T00:00:00.000Z");
      return segments;
    };

    const run = startTranscription(ctx, projectId, media, "openai");
    runTaskId = run.task.id;
    expect(await run.done).toBeNull();

    const ownTranscript = ctx.repos.transcripts.get(ctx.repos.projects.getMedia(media.id)!.transcriptId!)!;
    expect(ownTranscript.aligning).toBeUndefined();
    expect(ctx.repos.transcripts.get(foreignTranscript.id)?.aligning).toEqual({ through: 0.2 });
  });

  it("skips clearing aligning when a newer transcription task exists for the same project and media (including same-timestamp rowid tie-break)", async () => {
    const { ctx, projectId } = await setup();
    const media = addMedia(ctx, projectId, "med_superseded");
    mockState.provider = stubProvider("openai");

    let runTaskId = "";
    mockState.onAlign = (segments) => {
      const current = ctx.repos.tasks.get(runTaskId)!;
      saveTask(ctx, { ...current, state: "cancelled" });
      // Same created_at as owner; later rowid makes it newer in latestTranscription.
      addTranscribeTask(ctx, projectId, media.id, "done", current.createdAt);
      return segments;
    };

    const run = startTranscription(ctx, projectId, media, "openai");
    runTaskId = run.task.id;
    expect(await run.done).toBeNull();

    const ownTranscript = ctx.repos.transcripts.get(ctx.repos.projects.getMedia(media.id)!.transcriptId!)!;
    expect(ownTranscript.aligning).toEqual({ through: 0 });
  });

  it("applies owner scoping on unrecoverable failure during alignment", async () => {
    const { ctx, projectId } = await setup();
    const mediaCleared = addMedia(ctx, projectId, "med_fail_latest");
    mockState.provider = stubProvider("openai");
    mockState.onAlign = () => {
      throw new Error("alignment aborted unexpectedly");
    };
    await expect(startTranscription(ctx, projectId, mediaCleared, "openai").done).rejects.toThrow("alignment aborted unexpectedly");
    const clearedTr = ctx.repos.transcripts.get(ctx.repos.projects.getMedia(mediaCleared.id)!.transcriptId!)!;
    expect(clearedTr.aligning).toBeUndefined();

    const mediaKept = addMedia(ctx, projectId, "med_fail_stale");
    mockState.onAlign = () => {
      addTranscribeTask(ctx, projectId, mediaKept.id, "done", "2099-01-01T00:00:00.000Z");
      throw new Error("alignment aborted unexpectedly");
    };
    await expect(startTranscription(ctx, projectId, mediaKept, "openai").done).rejects.toThrow("alignment aborted unexpectedly");
    const keptTr = ctx.repos.transcripts.get(ctx.repos.projects.getMedia(mediaKept.id)!.transcriptId!)!;
    expect(keptTr.aligning).toEqual({ through: 0 });
  });

  it("settles aligning via settleAlignment when provider is absent, cancelled, failed, or mismatched while respecting project scope", async () => {
    const { ctx, projectId, otherProjectId } = await setup();

    // No provider configured -> clears aligning only in the media's project.
    const trNoProvider = addAligningTranscript(ctx, projectId, "trs_no_prov", "med_s1");
    const trForeign = addAligningTranscript(ctx, otherProjectId, "trs_s1_foreign", "med_s1");
    addMedia(ctx, projectId, "med_s1", trNoProvider.id);
    const m1 = ctx.repos.projects.getMedia("med_s1")! as MediaWithStatus & { projectId: string };
    mockState.provider = null;
    settleAlignment(ctx, m1, trNoProvider.id);
    expect(ctx.repos.transcripts.get(trNoProvider.id)?.aligning).toBeUndefined();
    expect(ctx.repos.transcripts.get(trForeign.id)?.aligning).toEqual({ through: 0.2 });

    // Whisper provider configured, last task cancelled -> clears aligning.
    mockState.provider = stubProvider("whispercpp", "whispercpp");
    const trCancelled = addAligningTranscript(ctx, projectId, "trs_cancelled", "med_s2", { provider: "whispercpp", localModel: "whispercpp" });
    addMedia(ctx, projectId, "med_s2", trCancelled.id);
    addTranscribeTask(ctx, projectId, "med_s2", "cancelled");
    settleAlignment(ctx, ctx.repos.projects.getMedia("med_s2")! as MediaWithStatus & { projectId: string }, trCancelled.id);
    expect(ctx.repos.transcripts.get(trCancelled.id)?.aligning).toBeUndefined();

    // Whisper provider configured, last task failed (not interrupted) -> clears aligning.
    const trFailed = addAligningTranscript(ctx, projectId, "trs_failed", "med_s2b", { provider: "whispercpp", localModel: "whispercpp" });
    addMedia(ctx, projectId, "med_s2b", trFailed.id);
    addTranscribeTask(ctx, projectId, "med_s2b", "failed");
    settleAlignment(ctx, ctx.repos.projects.getMedia("med_s2b")! as MediaWithStatus & { projectId: string }, trFailed.id);
    expect(ctx.repos.transcripts.get(trFailed.id)?.aligning).toBeUndefined();

    // Whisper provider configured, partial localModel mismatch -> clears aligning via second keepTimes branch.
    const trMismatch = addAligningTranscript(ctx, projectId, "trs_mismatch", "med_s3", { provider: "whispercpp", localModel: "crisperwhisper" });
    addMedia(ctx, projectId, "med_s3", trMismatch.id);
    addTranscribeTask(ctx, projectId, "med_s3", "failed", undefined, true);
    settleAlignment(ctx, ctx.repos.projects.getMedia("med_s3")! as MediaWithStatus & { projectId: string }, trMismatch.id);
    expect(ctx.repos.transcripts.get(trMismatch.id)?.aligning).toBeUndefined();

    // Running transcription for (projectId, mediaId) -> settleAlignment leaves aligning untouched.
    const trRunning = addAligningTranscript(ctx, projectId, "trs_running", "med_s4", { provider: "whispercpp", localModel: "whispercpp" });
    addMedia(ctx, projectId, "med_s4", trRunning.id);
    addTranscribeTask(ctx, projectId, "med_s4", "running");
    settleAlignment(ctx, ctx.repos.projects.getMedia("med_s4")! as MediaWithStatus & { projectId: string }, trRunning.id);
    expect(ctx.repos.transcripts.get(trRunning.id)?.aligning).toEqual({ through: 0.2 });
  });
});
