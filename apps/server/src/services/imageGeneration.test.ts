import { deflateSync } from "node:zlib";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { AgentId, ATTEMPT_HEADER, harnessGeneratesImages, TASK_HEADER, type AgentAvailability, type AgentHost, type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { Ctx } from "../context.js";
import {
  generateImageFor,
  imageGeneratorFor,
  readGeneratedImage,
  readGeneratedImageReference,
  submitGeneratedImage,
} from "./imageGeneration.js";
import { taskPrompt } from "./taskPrompts.js";
import { cancelTask, completeTask, createTask } from "./tasks.js";
import { claimTask } from "./taskQueue.js";

let dataDir: string;
let workspace: ScarletApp;
let ctx: Ctx;
const by = { type: "human", name: "Editor" } as const;

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, data, Buffer.alloc(4)]);
}

function makeTestPng(width: number, height: number, alpha: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      row[1 + x * 4] = 220;
      row[1 + x * 4 + 1] = 40;
      row[1 + x * 4 + 2] = 40;
      row[1 + x * 4 + 3] = alpha;
    }
    rows.push(row);
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows))),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-image-gen-"));
  workspace = createApp({ dataDir, env: {}, log: () => {} });
  ({ ctx } = workspace);
});

afterEach(async () => {
  await ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

function hostWith(agents: AgentAvailability[], seenAgo = 0): AgentHost {
  return ctx.repos.hosts.put({
    id: `host_${agents.map(a => a.id).join("_")}`,
    name: "Mac",
    userId: "user",
    platform: "darwin",
    online: true,
    agents,
    lastSeenAt: new Date(Date.now() - seenAgo).toISOString(),
  });
}

function editTask(agent: "claude" | "codex" | "gemini" = "claude"): Task {
  const project = ctx.repos.projects.insert(createProject("Editorial"));
  return createTask(ctx, {
    projectId: project.id,
    kind: "edit",
    agent,
    instruction: "Add a custom editorial illustration",
    createdBy: by,
  });
}

describe("imageGeneratorFor", () => {
  it("picks an online signed-in Gemini helper for editing and hand-off tasks, and respects auto/off/explicit", () => {
    const claude = editTask("claude");
    expect(imageGeneratorFor(ctx, claude)).toBeUndefined();

    hostWith([
      { id: "claude", installed: true, loggedIn: true },
      { id: "gemini", installed: true, loggedIn: true, model: "helper-a", models: ["helper-a", "helper-b"], modelLabels: { "helper-a": "Helper A", "helper-b": "Helper B" } },
    ]);
    expect(imageGeneratorFor(ctx, claude)).toEqual({ agent: "gemini", model: "helper-a", label: "Nano Banana" });

    // Works for Gemini main tasks and hand_off tasks too (always routed through the configured helper).
    expect(imageGeneratorFor(ctx, editTask("gemini"))).toEqual({ agent: "gemini", model: "helper-a", label: "Nano Banana" });
    const handOff = createTask(ctx, {
      projectId: claude.projectId,
      kind: "hand_off",
      agent: "claude",
      instruction: "Make a prop",
      context: { checksTaskId: claude.id, handOff: { typeId: "motion-graphics", name: "Motion graphics", brief: "Make a prop" } },
      createdBy: by,
    });
    expect(imageGeneratorFor(ctx, handOff)).toEqual({ agent: "gemini", model: "helper-a", label: "Nano Banana" });

    // Non-project tasks do not offer image generation.
    const check = createTask(ctx, {
      projectId: claude.projectId,
      kind: "learning_check",
      agent: "claude",
      instruction: "Check",
      context: { checksTaskId: claude.id },
      createdBy: by,
    });
    expect(imageGeneratorFor(ctx, check)).toBeUndefined();

    // Explicit selection attaches its display label; off disables it.
    ctx.repos.settings.update({ imageGeneration: "gemini:helper-b" });
    expect(imageGeneratorFor(ctx, claude)).toEqual({ agent: "gemini", model: "helper-b", label: "Nano Banana" });

    ctx.repos.settings.update({ imageGeneration: "off" });
    expect(imageGeneratorFor(ctx, claude)).toBeUndefined();
  });

  it("ignores signed-out Gemini or stale hosts", () => {
    const claude = editTask("claude");
    hostWith([{ id: "gemini", installed: true, loggedIn: false }]);
    expect(imageGeneratorFor(ctx, claude)).toBeUndefined();
    hostWith([{ id: "gemini", installed: true, loggedIn: true }], 10 * 60_000);
    expect(imageGeneratorFor(ctx, claude)).toBeUndefined();
  });
});

describe("generateImageFor end-to-end lifecycle", () => {
  it("returns unavailable when off or no helper is signed in and spawns no task", async () => {
    const claude = editTask("claude");
    expect(await generateImageFor(ctx, claude.id, { prompt: "Red star icon" }, 0)).toEqual({
      state: "unavailable",
      reason: "No image-generation helper is signed in on this computer.",
    });
    ctx.repos.settings.update({ imageGeneration: "off" });
    expect(await generateImageFor(ctx, claude.id, { prompt: "Red star icon" }, 0)).toEqual({
      state: "unavailable",
      reason: "The editor turned image generation off.",
    });
    expect(ctx.repos.tasks.select("kind = 'image_generate'")).toHaveLength(0);
  });

  it.each(["default", "first"])("runs with the chosen options for %s and keeps polling tied to the original job", async selection => {
    const parent = editTask();
    const id = AgentId.options.find(harnessGeneratesImages)!;
    const host = hostWith([{ id: parent.agent, installed: true }, { id, installed: true, model: "first",
      modelOptions: { first: { efforts: [{ id: "a" }], speeds: [{ id: "b" }] } } }]);
    const model = `${id}:${selection}`;
    const options = { effort: "a", serviceTier: "b" };
    ctx.repos.settings.update({ imageGeneration: { model, ...options } });
    claimTask(ctx, host, parent.id);
    const ask = { prompt: "Blue star" };
    const first = await generateImageFor(ctx, parent.id, ask, 0);
    if (first.state !== "generating") throw new Error("expected a job");
    expect(first.by).toMatchObject({ model: "first", label: "Nano Banana", ...options });
    expect(claimTask(ctx, host, undefined, [], undefined, [id])).toMatchObject({ kind: "image_generate", ...options });
    ctx.repos.settings.update({ imageGeneration: model });
    expect(await generateImageFor(ctx, parent.id, ask, 0)).toMatchObject({ state: "generating", jobId: expect.not.stringMatching(first.jobId) });
    expect(await generateImageFor(ctx, parent.id, { jobId: first.jobId }, 0)).toMatchObject({ jobId: first.jobId, by: first.by });
  });

  it("spawns an image_generate helper task with references, accepts verified submission, deduplicates, and supports again", async () => {
    const host = hostWith([
      { id: "claude", installed: true, loggedIn: true },
      { id: "gemini", installed: true, loggedIn: true, model: "helper-a", models: ["helper-a"] },
    ]);
    const claude = editTask("claude");
    expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");

    const refPng = makeTestPng(8, 8, 255);
    const outPng = makeTestPng(16, 9, 0);

    ctx.repos.settings.update({ imageGeneration: "gemini:default" });
    // First call with waitMs=0 returns generating immediately with a jobId.
    const started = await generateImageFor(ctx, claude.id, {
      prompt: "Gold geometric emblem on transparent background",
      aspectRatio: "16:9",
      transparent: true,
      references: [{ data: refPng.toString("base64"), filename: "ref.png", note: "Keep silhouette" }],
    }, 0);
    expect(started.state).toBe("generating");
    if (started.state !== "generating") throw new Error("expected generating");

    const [jobTask] = ctx.repos.tasks.select("kind = 'image_generate'");
    expect(jobTask).toMatchObject({
      agent: "gemini",
      model: "helper-a",
      context: {
        checksTaskId: claude.id,
        imageGenerate: {
          jobId: started.jobId,
          prompt: "Gold geometric emblem on transparent background",
          aspectRatio: "16:9",
          transparent: true,
        },
      },
    });
    expect(jobTask!.context.imageGenerate?.references).toEqual([
      { id: "ref_1", filename: "ref_1.png", note: "Keep silhouette" },
    ]);

    // Helper prompt uses workspace tools and includes references + transparent guidance.
    const prompt = taskPrompt(ctx, jobTask!, { workDir: "/tmp/run" });
    expect(prompt.workspace).toBe(true);
    expect(prompt.systemPrompt).toContain("image_submit");
    expect(prompt.instruction).toContain("image_prepare_references");
    expect(prompt.instruction).toContain("16:9");
    expect(prompt.instruction).toContain("transparent");

    // Claimed as a side check alongside the running main edit task.
    expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])?.id).toBe(jobTask!.id);

    // Helper reads the reference bytes back accurately.
    const fetchedRef = await readGeneratedImageReference(ctx, claude.projectId, started.jobId, "ref_1");
    expect(fetchedRef.mimeType).toBe("image/png");
    expect((await readFile(fetchedRef.path)).equals(refPng)).toBe(true);

    // Submitting non-image bytes or wrong taskId is rejected.
    await expect(
      submitGeneratedImage(ctx, claude.projectId, started.jobId, "wrong_task", Buffer.from("nope")),
    ).rejects.toThrow();
    await expect(
      submitGeneratedImage(ctx, claude.projectId, started.jobId, jobTask!.id, Buffer.from("nope")),
    ).rejects.toThrow(/PNG, JPEG, or WebP/);

    // Helper submits the valid transparent PNG and finishes.
    const meta = await submitGeneratedImage(ctx, claude.projectId, started.jobId, jobTask!.id, outPng, "Clean alpha cutout");
    expect(meta).toEqual({
      jobId: started.jobId,
      mimeType: "image/png",
      width: 16,
      height: 9,
      hasAlpha: true,
      bytes: outPng.byteLength,
      note: "Clean alpha cutout",
    });
    completeTask(ctx, ctx.repos.tasks.get(jobTask!.id)!, { state: "done", summary: "Submitted." });

    // Polling by jobId returns generated with verified metadata and readable bytes.
    const collected = await generateImageFor(ctx, claude.id, { jobId: started.jobId }, 0);
    expect(collected).toEqual({
      state: "generated",
      by: { agent: "gemini", model: "helper-a", label: "Nano Banana" },
      ...meta,
    });
    const delivered = await readGeneratedImage(ctx, claude.projectId, started.jobId);
    expect(delivered.mimeType).toBe("image/png");
    expect((await readFile(delivered.path)).equals(outPng)).toBe(true);

    // Identical prompt + reference reuses the completed generation without spawning a new task.
    const reused = await generateImageFor(ctx, claude.id, {
      prompt: "Gold geometric emblem on transparent background",
      aspectRatio: "16:9",
      transparent: true,
      references: [{ data: refPng.toString("base64"), filename: "ref.png", note: "Keep silhouette" }],
    }, 0);
    expect(reused).toEqual(collected);
    expect(ctx.repos.tasks.select("kind = 'image_generate'")).toHaveLength(1);

    // Setting again: true creates a brand-new job.
    const fresh = await generateImageFor(ctx, claude.id, {
      prompt: "Gold geometric emblem on transparent background",
      aspectRatio: "16:9",
      transparent: true,
      references: [{ data: refPng.toString("base64"), filename: "ref.png", note: "Keep silhouette" }],
    }, 0, true);
    expect(fresh.state).toBe("generating");
    if (fresh.state === "generating") expect(fresh.jobId).not.toBe(started.jobId);
    expect(ctx.repos.tasks.select("kind = 'image_generate'")).toHaveLength(2);
  });

  it("resolves project image media references directly and cancels helper tasks when the parent stops", async () => {
    const host = hostWith([
      { id: "claude", installed: true, loggedIn: true },
      { id: "gemini", installed: true, loggedIn: true },
    ]);
    const claude = editTask("claude");
    const mediaDir = ctx.paths.media(claude.projectId);
    await mkdir(mediaDir, { recursive: true });
    const mediaPath = join(mediaDir, "still.png");
    const stillPng = makeTestPng(12, 12, 255);
    await writeFile(mediaPath, stillPng);
    ctx.repos.projects.putMedia(claude.projectId, {
      id: "img_ref",
      name: "still.png",
      path: "still.png",
      kind: "image",
      width: 12,
      height: 12,
      hasAudio: false,
    }, "ready");
    expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");

    const started = await generateImageFor(ctx, claude.id, {
      prompt: "Turn into paper-cut style",
      references: [{ mediaId: "img_ref", note: "Base composition" }],
    }, 0);
    expect(started.state).toBe("generating");
    if (started.state !== "generating") throw new Error("expected generating");

    const refFile = await readGeneratedImageReference(ctx, claude.projectId, started.jobId, "ref_1");
    expect((await readFile(refFile.path)).equals(stillPng)).toBe(true);

    const [jobTask] = ctx.repos.tasks.select("kind = 'image_generate'");
    cancelTask(ctx, ctx.repos.tasks.get(claude.id)!);
    expect(ctx.repos.tasks.get(jobTask!.id)?.state).toBe("cancelled");
  });

  it("blocks direct POST /tasks creation with kind image_generate and serves HTTP routes", async () => {
    const host = hostWith([
      { id: "claude", installed: true, loggedIn: true },
      { id: "gemini", installed: true, loggedIn: true },
    ]);
    const claude = editTask("claude");
    const claimedParent = claimTask(ctx, host, claude.id)!;
    expect(claimedParent.state).toBe("claimed");

    const auth = { Authorization: `Bearer ${accessToken(ctx)}` };
    const parentAttempt = { ...auth, [TASK_HEADER]: claimedParent.id, [ATTEMPT_HEADER]: claimedParent.startedAt! };
    const directRes = await workspace.app.request(`/api/projects/${claude.projectId}/tasks`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ kind: "image_generate", agent: "gemini", instruction: "Nope" }),
    });
    expect(directRes.status).toBe(400);

    const genRes = await workspace.app.request(`/api/projects/${claude.projectId}/generate-image?wait=0`, {
      method: "POST",
      headers: { ...parentAttempt, "content-type": "application/json" },
      body: JSON.stringify({ taskId: claude.id, prompt: "Minimal icon", transparent: true }),
    });
    expect(genRes.status).toBe(200);
    const genBody = await genRes.json() as { state: string; jobId: string };
    expect(genBody.state).toBe("generating");

    const claimedJob = claimTask(ctx, host, undefined, [], undefined, ["gemini"])!;
    expect(claimedJob.kind).toBe("image_generate");
    const jobAttempt = { ...auth, [TASK_HEADER]: claimedJob.id, [ATTEMPT_HEADER]: claimedJob.startedAt! };

    const outPng = makeTestPng(10, 10, 0);
    const submitRes = await workspace.app.request(`/api/projects/${claude.projectId}/generated-images/${genBody.jobId}/result`, {
      method: "POST",
      headers: { ...jobAttempt, "content-type": "application/json" },
      body: JSON.stringify({ taskId: claimedJob.id, data: outPng.toString("base64") }),
    });
    expect(submitRes.status).toBe(201);
    expect(await submitRes.json()).toMatchObject({ width: 10, height: 10, hasAlpha: true, mimeType: "image/png" });

    const imgRes = await workspace.app.request(`/api/projects/${claude.projectId}/generated-images/${genBody.jobId}`, {
      headers: auth,
    });
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await imgRes.arrayBuffer()).equals(outPng)).toBe(true);
  });

  it("rejects generated-image metadata that escapes the job folder or is malformed", async () => {
    const project = ctx.repos.projects.insert(createProject("Traversal"));
    const outside = join(dataDir, "secret.txt");
    await writeFile(outside, "top-secret");

    const traversalDir = join(ctx.paths.generatedImages(project.id), "job_traverse");
    await mkdir(join(traversalDir, "refs"), { recursive: true });
    await writeFile(join(traversalDir, "result.json"), JSON.stringify({
      outputFile: "../../../../secret.txt",
      mimeType: "image/png",
      width: 1,
      height: 1,
    }));
    await writeFile(join(traversalDir, "refs.json"), JSON.stringify([
      { id: "ref_1", filename: "../../../../../secret.txt", mimeType: "image/png" },
    ]));
    await expect(readGeneratedImage(ctx, project.id, "job_traverse")).rejects.toMatchObject({ status: 404 });
    await expect(readGeneratedImageReference(ctx, project.id, "job_traverse", "ref_1")).rejects.toMatchObject({ status: 404 });

    const malformedDir = join(ctx.paths.generatedImages(project.id), "job_bad");
    await mkdir(malformedDir, { recursive: true });
    await writeFile(join(malformedDir, "out.png"), makeTestPng(1, 1, 255));
    await writeFile(join(malformedDir, "result.json"), JSON.stringify({ outputFile: "out.png", width: 1, height: 1 }));
    await writeFile(join(malformedDir, "refs.json"), JSON.stringify({ not: "an-array" }));
    await expect(readGeneratedImage(ctx, project.id, "job_bad")).rejects.toMatchObject({ status: 404 });
    await expect(readGeneratedImageReference(ctx, project.id, "job_bad", "ref_1")).rejects.toMatchObject({ status: 404 });

    if (process.platform !== "win32") {
      const symlinkDir = join(ctx.paths.generatedImages(project.id), "job_link");
      await mkdir(join(symlinkDir, "refs"), { recursive: true });
      await symlink(outside, join(symlinkDir, "out.png"));
      await symlink(outside, join(symlinkDir, "refs", "ref.png"));
      await writeFile(join(symlinkDir, "result.json"), JSON.stringify({
        outputFile: "out.png",
        mimeType: "image/png",
        width: 1,
        height: 1,
      }));
      await writeFile(join(symlinkDir, "refs.json"), JSON.stringify([
        { id: "ref_1", filename: "ref.png", mimeType: "image/png" },
      ]));
      await expect(readGeneratedImage(ctx, project.id, "job_link")).rejects.toMatchObject({ status: 404 });
      await expect(readGeneratedImageReference(ctx, project.id, "job_link", "ref_1")).rejects.toMatchObject({ status: 404 });
    }
  });
});
