import { runAgent } from "@scarlet/agent";
import { deflateSync } from "node:zlib";
import fs, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, wellFormed, type AgentAvailability, type AgentHost, type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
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
    const id = "gemini";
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

  // The desktop app refuses a claimed task whose title holds half a character, and the picture was never made.
  it("names a task after a long prompt without cutting an emoji in two", async () => {
    const host = hostWith([{ id: "claude", installed: true, loggedIn: true }, { id: "gemini", installed: true, loggedIn: true }]);
    const claude = editTask("claude");
    claimTask(ctx, host, claude.id);
    await generateImageFor(ctx, claude.id, { prompt: `${"a".repeat(119)}🎬 on black` }, 0);
    const { instruction } = claimTask(ctx, host, undefined, [], undefined, ["gemini"])!;
    expect(instruction).toBe(wellFormed(instruction));
    expect(instruction).toBe(`Generate image: ${"a".repeat(119)}`);
  });

  it("keeps a picture though a scanner on Windows holds it, and then what is known of it, for a moment", async () => {
    const host = hostWith([{ id: "claude", installed: true, loggedIn: true }, { id: "gemini", installed: true, loggedIn: true }]);
    const claude = editTask("claude");
    claimTask(ctx, host, claude.id);
    const started = await generateImageFor(ctx, claude.id, { prompt: "Gold emblem" }, 0);
    if (started.state !== "generating") throw new Error("expected generating");
    const [jobTask] = ctx.repos.tasks.select("kind = 'image_generate'"), png = makeTestPng(16, 9, 255);
    const rename = fs.rename.bind(fs), held = new Set<unknown>();
    const publish = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (held.has(from)) return rename(from, to);
      held.add(from);
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    });
    syncBuiltinESMExports();
    try {
      await submitGeneratedImage(ctx, claude.projectId, started.jobId, jobTask!.id, png);
      expect(held.size).toBe(2);
      expect((await readFile((await readGeneratedImage(ctx, claude.projectId, started.jobId)).path)).equals(png)).toBe(true);
    } finally { publish.mockRestore(); syncBuiltinESMExports(); }
  });

  it("sends the Codex job only to a computer with the image tool", async () => {
    const parent = editTask();
    const codex = { id: "codex" as const, installed: true, models: ["sample-model"] };
    const old = hostWith([codex]);
    const host = hostWith([{ id: "claude", installed: true }, { ...codex,
      modelOptions: { "sample-model": { efforts: [], speeds: [], imageGeneration: true } },
    }]);
    ctx.repos.settings.update({ imageGeneration: "codex:default" });
    claimTask(ctx, host, parent.id);
    const started = await generateImageFor(ctx, parent.id, { prompt: "Blue star" }, 0);
    expect(started).toMatchObject({ state: "generating", by: { agent: "codex", label: "GPT Image" } });
    expect(claimTask(ctx, old, undefined, [], undefined, ["codex"])).toBeNull();
    const job = claimTask(ctx, host, undefined, [], undefined, ["codex"])!;
    expect(job.model).toBe("sample-model");
    const prompt = taskPrompt(ctx, job, { workDir: "/tmp/run" });
    expect(prompt.systemPrompt).toContain("image_submit");
    expect(prompt.systemPrompt).not.toContain("invoke_subagent");
    expect(prompt.workspace).toBeFalsy();
  });

  it.each(["custom", "openrouter"] as const)("runs a direct %s image model without a chat session", async agent => {
    const model = "sample/model:one";
    const host = hostWith([{ id: "claude", installed: true }, {
      id: agent, installed: true, loggedIn: true, models: [], modelLabels: { [model]: "Maker" },
      modelOptions: { [model]: { efforts: [], speeds: [], outputModalities: ["image"] } },
    }]);
    ctx.repos.settings.update({ imageGeneration: agent + ":" + model });
    const parent = editTask();
    claimTask(ctx, host, parent.id);
    const started = await generateImageFor(ctx, parent.id, { prompt: "Blue star" }, 0);
    if (started.state !== "generating") throw new Error("expected a job");
    expect(started.by.label).toBe("Maker");
    const job = claimTask(ctx, host, undefined, [], undefined, [agent])!;
    expect(job).toMatchObject({ model, outputModalities: ["image"] });
    const png = makeTestPng(10, 8, 255);
    const requests: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const provider = "https://sample.example";
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).startsWith("http://localhost/")) return workspace.app.request(String(url), init);
      requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      const data = png.toString("base64");
      return Response.json(agent === "custom" ? { data: [{ b64_json: data }] } :
        { choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64," + data } }] } }] });
    });
    try {
      const result = await runAgent({
        agent, model, cwd: dataDir, onEvent() {}, instruction: "", systemPrompt: "",
        env: { OPENROUTER_API_KEY: "sample", SCARLET_CUSTOM_URL: provider, SCARLET_CUSTOM_API_KEY: "sample" },
        mcp: { command: "", args: [], env: {
          SCARLET_IMAGE_GENERATION: "1", SCARLET_SERVER: "http://localhost", SCARLET_TOKEN: accessToken(ctx),
          SCARLET_TASK: job.id, SCARLET_TASK_STARTED_AT: job.startedAt!, SCARLET_PROJECT: job.projectId,
        } },
      });
      expect(result).toMatchObject({ ok: true });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe(agent === "custom" ? provider + "/v1/images/generations" : "https://openrouter.ai/api/v1/chat/completions");
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer sample");
      expect(requests[0]?.body).toMatchObject(agent === "custom" ? { model, prompt: "Blue star" } : { model, modalities: ["image"] });
      const saved = await readGeneratedImage(ctx, parent.projectId, started.jobId);
      expect(await readFile(saved.path)).toEqual(png);
    } finally {
      fetch.mockRestore();
    }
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

  it("tries a helper that failed once more when the editor has signed in, or minutes after a limit", async () => {
    const agents: AgentAvailability[] = [{ id: "claude", installed: true, loggedIn: true }, { id: "gemini", installed: true, loggedIn: true }];
    const jobs = () => ctx.repos.tasks.select("kind = 'image_generate'");
    const failNext = (error: string) => {
      const job = claimTask(ctx, hostWith(agents), undefined, [], undefined, ["gemini"])!;
      return completeTask(ctx, ctx.repos.tasks.get(job.id)!, { state: "failed", error });
    };
    const claude = editTask("claude");
    expect(claimTask(ctx, hostWith(agents), claude.id)?.state).toBe("claimed");
    const ask = { prompt: "Red star icon" };
    const minutesAgo = (failed: Task) => ctx.repos.tasks.put({ ...failed, finishedAt: new Date(Date.now() - 10 * 60_000).toISOString() });
    await generateImageFor(ctx, claude.id, ask, 0);
    failNext("Not signed in to Gemini. Sign in to Gemini in Settings, then try again.");
    expect(await generateImageFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "unavailable" });
    expect(jobs()).toHaveLength(1);

    // The editor signs in, and the host says so.
    hostWith(agents);
    expect(await generateImageFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "generating" });
    const limited = failNext("Rate limit exceeded (429)");
    expect(await generateImageFor(ctx, claude.id, ask, 0)).toEqual({ state: "unavailable", reason: "Rate limit exceeded (429)" });
    expect(jobs()).toHaveLength(2);
    minutesAgo(limited);
    expect(await generateImageFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "generating" });
    const again = failNext("Rate limit exceeded (429)");
    expect(await generateImageFor(ctx, claude.id, ask, 0)).toEqual({ state: "unavailable", reason: "Rate limit exceeded (429)" });
    expect(jobs()).toHaveLength(3);

    // Stopped by the editor while its next job waits, it isn't told of the old limit.
    minutesAgo(again);
    expect(await generateImageFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "generating" });
    const stopped = generateImageFor(ctx, claude.id, ask, 5_000);
    cancelTask(ctx, ctx.repos.tasks.get(claude.id)!);
    expect(await stopped).toMatchObject({ state: "failed", error: "Image generation was stopped." });
  });

  it("takes a clip's last frame for a reference time past its end", async () => {
    const host = hostWith([
      { id: "claude", installed: true, loggedIn: true },
      { id: "gemini", installed: true, loggedIn: true },
    ]);
    const claude = editTask("claude");
    const mediaDir = ctx.paths.media(claude.projectId);
    await mkdir(mediaDir, { recursive: true });
    await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2", "-pix_fmt", "yuv420p", join(mediaDir, "clip.mp4")]);
    ctx.repos.projects.putMedia(claude.projectId, {
      id: "clip", name: "clip.mp4", path: "clip.mp4", kind: "video", duration: 2, width: 320, height: 180, fps: 30, hasAudio: false,
    }, "ready");
    const claimed = claimTask(ctx, host, claude.id)!;
    const headers = { Authorization: `Bearer ${accessToken(ctx)}`, [TASK_HEADER]: claimed.id, [ATTEMPT_HEADER]: claimed.startedAt!, "content-type": "application/json" };

    const pictures: Buffer[] = [];
    for (const t of [2, 9]) {
      const res = await workspace.app.request(`/api/projects/${claude.projectId}/generate-image?wait=0`, {
        method: "POST", headers, body: JSON.stringify({ taskId: claude.id, prompt: `Paint the shot at ${t}`, references: [{ mediaId: "clip", t }] }),
      });
      const asked = await res.json() as { state: string; jobId: string };
      expect({ status: res.status, ...asked }).toMatchObject({ status: 200, state: "generating" });
      pictures.push(await readFile((await readGeneratedImageReference(ctx, claude.projectId, asked.jobId, "ref_1")).path));
    }
    expect(pictures[1]!.equals(pictures[0]!)).toBe(true);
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
