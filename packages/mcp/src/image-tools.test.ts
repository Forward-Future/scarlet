import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, Task, type AgentCapabilities } from "@scarlet/shared";
import { buildPromptParts } from "./prompt.js";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";

type Handler = (init: RequestInit | undefined, url: URL) => unknown;
interface Sent { key: string; url: URL; init?: RequestInit }

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

let workDir: string;
let geminiDir: string;
let outsideDir: string;
let sent: Sent[];
let routes: Record<string, Handler>;
const open: Array<{ close(): Promise<void> }> = [];

beforeEach(() => {
  workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-img-tools-work-")));
  geminiDir = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-img-tools-gdir-")));
  outsideDir = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-img-tools-out-")));
  sent = [];
  routes = {};
});

afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
  rmSync(workDir, { recursive: true, force: true });
  rmSync(geminiDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

const fetcher: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  const key = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api/, "")}`;
  sent.push({ key, url, init });
  const handler = routes[key];
  if (!handler) {
    return new Response(JSON.stringify({ error: { code: "not_found", message: key } }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  const data = handler(init, url);
  if (data instanceof Response) return data;
  return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
};

const full: AgentCapabilities = { images: true, audio: false, files: true, shell: true, plan: false };
const noImages: AgentCapabilities = { images: false, audio: false, files: true, shell: true, plan: false };

async function connect(ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetcher }), {
    projectId: "prj_1",
    agent: "claude",
    author: { type: "agent", id: "claude", name: "Editor Agent" },
    capabilities: full,
    workDir,
    ...ctx,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  open.push(c, server);
  return c;
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
  (await c.callTool({ name, arguments: args })) as CallToolResult;
const texts = (r: CallToolResult) => r.content.filter(c => c.type === "text").map(c => (c as { text: string }).text);
const firstJson = (r: CallToolResult) => JSON.parse(texts(r)[0]!);
const images = (r: CallToolResult) => r.content.filter(c => c.type === "image").map(c => (c as { data: string; mimeType: string }));
const body = (s: Sent) => JSON.parse(String(s.init?.body ?? "{}"));
const listToolNames = async (c: Client) => (await c.listTools()).tools.map(t => t.name);

const makeEditTask = () => Task.parse({
  id: "tsk_edit_1",
  projectId: "prj_1",
  kind: "edit",
  state: "running",
  agent: "claude",
  instruction: "Add an editorial illustration",
  createdBy: { type: "human", name: "Editor" },
});

const makeImageGenTask = (withRefs = false) => Task.parse({
  id: "tsk_img_helper",
  projectId: "prj_1",
  kind: "image_generate",
  state: "running",
  agent: "gemini",
  instruction: "Generate a clean prop",
  context: {
    checksTaskId: "tsk_edit_1",
    imageGenerate: {
      jobId: "img_job_1",
      prompt: "Red geometric star",
      aspectRatio: "1:1",
      transparent: true,
      ...(withRefs && {
        references: [{ id: "ref_1", filename: "ref_1.png", mimeType: "image/png", note: "Keep shape" }],
      }),
    },
  },
  createdBy: { type: "scarlet", name: "Scarlet" },
});

describe("image_generate tool", () => {
  it("registers image_generate only when files, taskId, and an imageGenerator are present", async () => {
    const edit = makeEditTask();
    const withHelper = await connect({ taskId: edit.id, task: edit, imageGenerator: { agent: "gemini" } });
    expect(await listToolNames(withHelper)).toContain("image_generate");
    expect(await listToolNames(withHelper)).not.toContain("image_submit");

    const withoutHelper = await connect({ taskId: edit.id, task: edit });
    expect(await listToolNames(withoutHelper)).not.toContain("image_generate");

    const helperSession = await connect({
      agent: "gemini",
      taskId: "tsk_img_helper",
      task: makeImageGenTask(true),
      imageGenerator: { agent: "gemini" },
    });
    expect((await listToolNames(helperSession)).sort()).toEqual(["image_prepare_references", "image_submit"]);
  });

  it("saves the generated image to workDir, forwards references, returns inline preview, and warns when requested alpha is opaque", async () => {
    const edit = makeEditTask();
    writeFileSync(join(workDir, "base.png"), PNG_BYTES);
    routes["GET /projects/prj_1/tasks/tsk_edit_1"] = () => ({ task: edit, events: [] });
    routes["GET /projects/prj_1/kept-edits"] = () => ({ kept: [] });
    routes["POST /projects/prj_1/tasks/tsk_edit_1/events"] = () => ({ ok: true });
    routes["POST /projects/prj_1/generate-image"] = () => ({
      state: "generated",
      jobId: "img_42",
      mimeType: "image/png",
      width: 1024,
      height: 1024,
      hasAlpha: false,
      bytes: PNG_BYTES.byteLength,
      by: { agent: "gemini", label: "Helper A" },
      note: "Clean composition",
    });
    routes["GET /projects/prj_1/generated-images/img_42"] = () =>
      new Response(PNG_BYTES, { status: 200, headers: { "Content-Type": "image/png" } });

    const c = await connect({
      taskId: edit.id,
      task: edit,
      imageGenerator: { agent: "gemini", label: "Helper A" },
    });
    const res = await call(c, "image_generate", {
      prompt: "Red star icon",
      aspectRatio: "1:1",
      transparent: true,
      references: [
        { path: "base.png", note: "Keep shape" },
        { mediaId: "med_1", t: 4.5, area: [10, 10, 90, 90] },
        { attachmentId: "att_1" },
      ],
    });
    expect(res.isError).toBeFalsy();
    const out = firstJson(res);
    expect(out).toMatchObject({
      jobId: "img_42",
      mimeType: "image/png",
      width: 1024,
      height: 1024,
      hasAlpha: false,
      by: "Helper A",
      note: "Clean composition",
    });
    expect(out.alphaWarning).toContain("no transparent pixels");
    expect(readFileSync(out.path).equals(PNG_BYTES)).toBe(true);
    expect(images(res)).toEqual([{ type: "image", mimeType: "image/png", data: PNG_BYTES.toString("base64") }]);

    const reqBody = body(sent.find(s => s.key === "POST /projects/prj_1/generate-image")!);
    expect(reqBody.references).toEqual([
      { data: PNG_BYTES.toString("base64"), filename: "base.png", note: "Keep shape" },
      { mediaId: "med_1", t: 4.5, area: [10, 10, 90, 90] },
      { attachmentId: "att_1" },
    ]);

    // When caps.images is false, omits the inline image block but still writes the file.
    const textOnly = await connect({
      taskId: edit.id,
      task: edit,
      capabilities: noImages,
      imageGenerator: { agent: "gemini" },
    });
    const resText = await call(textOnly, "image_generate", { prompt: "Red star icon" });
    expect(resText.isError).toBeFalsy();
    expect(images(resText)).toEqual([]);
  });

  it("validates reference sources and handles generating, failed, and unavailable states", async () => {
    const edit = makeEditTask();
    routes["GET /projects/prj_1/tasks/tsk_edit_1"] = () => ({ task: edit, events: [] });
    routes["GET /projects/prj_1/kept-edits"] = () => ({ kept: [] });
    routes["POST /projects/prj_1/tasks/tsk_edit_1/events"] = () => ({ ok: true });
    const c = await connect({ taskId: edit.id, task: edit, imageGenerator: { agent: "gemini" } });

    const badRef = await call(c, "image_generate", {
      prompt: "Star",
      references: [{ path: "a.png", mediaId: "m1" }],
    });
    expect(badRef.isError).toBe(true);
    expect(texts(badRef)[0]).toContain("exactly one");

    routes["POST /projects/prj_1/generate-image"] = () => ({
      state: "generating",
      jobId: "img_pending",
      by: { agent: "gemini" },
    });
    const pending = await call(c, "image_generate", { prompt: "Star" });
    expect(pending.isError).toBeFalsy();
    expect(firstJson(pending)).toMatchObject({ state: "generating", jobId: "img_pending" });

    routes["POST /projects/prj_1/generate-image"] = () => ({
      state: "failed",
      jobId: "img_fail",
      error: "Timed out",
      by: { agent: "gemini" },
    });
    const failed = await call(c, "image_generate", { jobId: "img_fail" });
    expect(failed.isError).toBe(true);
    expect(texts(failed)[0]).toContain("Timed out");

    routes["POST /projects/prj_1/generate-image"] = () => ({
      state: "unavailable",
      reason: "The editor turned image generation off.",
    });
    const unavail = await call(c, "image_generate", { prompt: "Star" });
    expect(unavail.isError).toBe(true);
    expect(texts(unavail)[0]).toContain("turned image generation off");
  });
});

describe("image_prepare_references and image_submit helper tools", () => {
  it("downloads references into workDir/refs and submits from workDir or brain folder while blocking escapes", async () => {
    const helperTask = makeImageGenTask(true);
    routes["GET /projects/prj_1/tasks/tsk_img_helper"] = () => ({ task: helperTask, events: [] });
    routes["GET /projects/prj_1/generated-images/img_job_1/references/ref_1"] = () =>
      new Response(PNG_BYTES, { status: 200, headers: { "Content-Type": "image/png" } });
    routes["POST /projects/prj_1/generated-images/img_job_1/result"] = (init) => {
      const b = JSON.parse(String(init?.body ?? "{}")) as { taskId: string; data: string; note?: string };
      return {
        mimeType: "image/png",
        width: 1,
        height: 1,
        hasAlpha: true,
        bytes: Buffer.from(b.data, "base64").byteLength,
        ...(b.note && { note: b.note }),
      };
    };

    const c = await connect({
      agent: "gemini",
      taskId: helperTask.id,
      task: helperTask,
      geminiDir,
    });

    // 1. Download prepared references.
    const prep = await call(c, "image_prepare_references", {});
    expect(prep.isError).toBeFalsy();
    const prepOut = firstJson(prep) as { references: Array<{ id: string; path: string; note?: string }> };
    expect(prepOut.references).toHaveLength(1);
    expect(prepOut.references[0]!.note).toBe("Keep shape");
    expect(readFileSync(prepOut.references[0]!.path).equals(PNG_BYTES)).toBe(true);

    // 2. Submit from <geminiDir>/antigravity-cli/brain/<sessionId>/result.png (absolute AND bare filename).
    const sessionBrain = join(geminiDir, "antigravity-cli", "brain", "sess-123");
    mkdirSync(sessionBrain, { recursive: true });
    const brainFile = join(sessionBrain, "star_cutout.png");
    writeFileSync(brainFile, PNG_BYTES);

    const subAbs = await call(c, "image_submit", { path: brainFile, note: "RGBA cutout" });
    expect(subAbs.isError).toBeFalsy();
    expect(firstJson(subAbs)).toMatchObject({ ok: true, hasAlpha: true, note: "RGBA cutout" });

    const subBare = await call(c, "image_submit", { path: "star_cutout.png" });
    expect(subBare.isError).toBeFalsy();

    // 3. Submit from <geminiDir>/antigravity-acp/brain/<sessionId>/alt.png.
    const acpBrain = join(geminiDir, "antigravity-acp", "brain", "sess-456");
    mkdirSync(acpBrain, { recursive: true });
    const acpFile = join(acpBrain, "alt_cutout.png");
    writeFileSync(acpFile, PNG_BYTES);
    const subAcp = await call(c, "image_submit", { path: acpFile });
    expect(subAcp.isError).toBeFalsy();

    // 4. Rejects files outside brain, symlinks escaping brain, and hard links (nlink > 1).
    const secretFile = join(outsideDir, "secret.png");
    writeFileSync(secretFile, PNG_BYTES);
    const escapeDirect = await call(c, "image_submit", { path: secretFile });
    expect(escapeDirect.isError).toBe(true);

    const badSymlink = join(sessionBrain, "escape_link.png");
    symlinkSync(secretFile, badSymlink);
    const escapeSymlink = await call(c, "image_submit", { path: badSymlink });
    expect(escapeSymlink.isError).toBe(true);

    const hardLink = join(sessionBrain, "hard_link.png");
    linkSync(secretFile, hardLink);
    const escapeHardLink = await call(c, "image_submit", { path: hardLink });
    expect(escapeHardLink.isError).toBe(true);
  });
});

describe("image_submit from Codex's own home", () => {
  it("submits an image Codex saved in the run's home and nothing outside its generated_images folder", async () => {
    const helperTask = Task.parse({ ...makeImageGenTask(), agent: "codex" });
    routes["GET /projects/prj_1/tasks/tsk_img_helper"] = () => ({ task: helperTask, events: [] });
    routes["POST /projects/prj_1/generated-images/img_job_1/result"] = (init) => {
      const b = JSON.parse(String(init?.body ?? "{}")) as { data: string };
      return { mimeType: "image/png", width: 1, height: 1, hasAlpha: true, bytes: Buffer.from(b.data, "base64").byteLength };
    };
    const codexHome = join(outsideDir, "task.codex");
    const thread = join(codexHome, "generated_images", "thread-1");
    mkdirSync(thread, { recursive: true });
    const made = join(thread, "exec-1.png");
    writeFileSync(made, PNG_BYTES);
    const c = await connect({ agent: "codex", taskId: helperTask.id, task: helperTask, codexHome });

    expect((await call(c, "image_submit", { path: made })).isError).toBeFalsy();
    expect((await call(c, "image_submit", { path: "thread-1/exec-1.png" })).isError).toBeFalsy();
    const submitted = sent.filter(s => s.key === "POST /projects/prj_1/generated-images/img_job_1/result");
    expect(submitted.map(s => Buffer.from(body(s).data, "base64").equals(PNG_BYTES))).toEqual([true, true]);

    // The sign-in Codex keeps beside its images, anything else in the home, symlinks and hard links stay out.
    writeFileSync(join(codexHome, "auth.png"), PNG_BYTES);
    const secret = join(outsideDir, "secret.png");
    writeFileSync(secret, PNG_BYTES);
    symlinkSync(secret, join(thread, "link.png"));
    linkSync(secret, join(thread, "hard.png"));
    for (const path of [join(codexHome, "auth.png"), "../auth.png", secret, join(thread, "link.png"), join(thread, "hard.png"), join(thread, "missing.png")]) {
      const refused = await call(c, "image_submit", { path });
      expect(refused.isError, path).toBe(true);
    }
    expect(sent.filter(s => s.key === "POST /projects/prj_1/generated-images/img_job_1/result")).toHaveLength(2);
  });

  it("refuses a generated_images folder that links elsewhere", async () => {
    const helperTask = Task.parse({ ...makeImageGenTask(), agent: "codex" });
    routes["GET /projects/prj_1/tasks/tsk_img_helper"] = () => ({ task: helperTask, events: [] });
    const codexHome = join(outsideDir, "task.codex");
    mkdirSync(codexHome);
    const decoy = join(outsideDir, "decoy");
    mkdirSync(decoy);
    writeFileSync(join(decoy, "made.png"), PNG_BYTES);
    symlinkSync(decoy, join(codexHome, "generated_images"));
    const c = await connect({ agent: "codex", taskId: helperTask.id, task: helperTask, codexHome });
    expect((await call(c, "image_submit", { path: join(codexHome, "generated_images", "made.png") })).isError).toBe(true);
    expect((await call(c, "image_submit", { path: "made.png" })).isError).toBe(true);
  });
});

describe("image generation prompts", () => {
  it("tells Codex to use its own image_gen tool, pass references by path and submit the saved file", () => {
    const task = Task.parse({ ...makeImageGenTask(true), agent: "codex" });
    const parts = buildPromptParts({ project: "Demo", skills: [], task, imageGenerate: task.context.imageGenerate });
    expect(parts.systemPrompt).toContain("`image_gen`");
    expect(parts.systemPrompt).toContain("`referenced_image_paths`");
    expect(parts.systemPrompt).toContain("without running any shell commands");
    expect(parts.systemPrompt).toContain("image_submit");
    expect(parts.systemPrompt).not.toContain("image-generator");
    expect(parts.systemPrompt).toContain("1:1 aspect ratio");
    expect(parts.systemPrompt).toContain("transparent background");
    expect(parts.contextMessage).toContain("Red geometric star");
    expect(parts.contextMessage).toContain("image_prepare_references");

    const plain = Task.parse({ ...makeImageGenTask(), agent: "codex" });
    const noRefs = buildPromptParts({ project: "Demo", skills: [], task: plain, imageGenerate: plain.context.imageGenerate });
    expect(noRefs.systemPrompt).not.toContain("image_prepare_references");
    expect(noRefs.systemPrompt).toMatch(/\n1\. Call `image_gen`/);
  });

  it("renders a dedicated helper prompt for image_generate tasks without shell commands", () => {
    const task = makeImageGenTask(true);
    const parts = buildPromptParts({
      project: "Demo",
      skills: [],
      task,
      imageGenerate: task.context.imageGenerate,
    });
    expect(parts.systemPrompt).toContain("image-generator");
    expect(parts.systemPrompt).toContain("image_submit");
    expect(parts.systemPrompt).toContain("without running any shell commands");
    expect(parts.contextMessage).toContain("Red geometric star");
    expect(parts.contextMessage).toContain("image_prepare_references");
    expect(parts.contextMessage).toContain("transparent");
  });

  it("includes image_generate guidance and editorial guardrails in edit prompts only when enabled", () => {
    const withGen = buildPromptParts({
      project: "Demo",
      skills: [],
      task: makeEditTask(),
      workDir,
      capabilities: full,
      hasImageGenerator: true,
    });
    expect(withGen.systemPrompt).toContain("image_generate");
    expect(withGen.systemPrompt).toContain("never to fabricate tweets");

    const withoutGen = buildPromptParts({
      project: "Demo",
      skills: [],
      task: makeEditTask(),
      workDir,
      capabilities: full,
      hasImageGenerator: false,
    });
    expect(withoutGen.systemPrompt).not.toContain("image_generate");
  });
});
