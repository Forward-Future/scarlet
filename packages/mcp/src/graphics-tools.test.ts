import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ScarletClient, StyleGuideRecord, type AgentCapabilities, type Task } from "@scarlet/shared";
import { applyOps, emptyTimeline, makeMediaClip, makeTrack, TimelineOp, Transform } from "@scarlet/timeline";
import { namedFiles, relativeLinks } from "./page-files.js";
import { clearanceOption, type CameraCheck } from "./graphic-clearance.js";
import { DRAWN_NEXT } from "./highlight-timing.js";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";

type Handler = (init: RequestInit | undefined, url: URL) => unknown;
interface Sent { key: string; url: URL; init?: RequestInit }

let workDir: string;
let sent: Sent[];
let routes: Record<string, Handler>;
const open: Array<{ close(): Promise<void> }> = [];

beforeEach(() => {
  // The tools write under the folder's real path: /private/var on macOS, the long name of an 8.3 TEMP on Windows.
  workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-graphics-tools-")));
  sent = [];
  routes = {};
});

afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
  rmSync(workDir, { recursive: true, force: true });
});

const fetcher: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
  const key = `${init?.method ?? "GET"} ${url.pathname.replace(/^\/api/, "")}`;
  sent.push({ key, url, init });
  const handler = routes[key];
  if (!handler) return new Response(JSON.stringify({ error: { code: "not_found", message: key } }), { status: 404, headers: { "Content-Type": "application/json" } });
  const data = handler(init, url);
  if (data instanceof Response) return data;
  return new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
};

const full: AgentCapabilities = { images: true, audio: false, files: true, shell: true, plan: false };
const bare: AgentCapabilities = { images: false, audio: false, files: false, shell: false, plan: false };

async function connect(ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: "http://127.0.0.1:4199", token: "tok", fetch: fetcher }), {
    projectId: "prj_1",
    agent: "claude",
    author: { type: "agent", id: "claude", name: "Claude", model: "opus" },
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

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => await c.callTool({ name, arguments: args }) as CallToolResult;
const texts = (r: CallToolResult) => r.content.filter(c => c.type === "text").map(c => (c as { text: string }).text);
const firstJson = (r: CallToolResult) => JSON.parse(texts(r)[0]!);
const images = (r: CallToolResult) => r.content.filter(c => c.type === "image").map(c => (c as { data: string }).data);
const body = (s: Sent) => JSON.parse(String(s.init?.body ?? "{}"));
const sentTo = (key: string) => sent.filter(s => s.key === key);
const tools = async (c: Client) => (await c.listTools()).tools.map(t => t.name);

const renderResult = (over: Record<string, unknown> = {}) => ({
  media: { id: "med_gfx", name: "Lower third", kind: "video" },
  source: "graphics/med_gfx/index.html",
  missingFonts: [],
  problems: [],
  checks: [{ time: 0.5, box: { left: 0.1, top: 0.7, right: 0.6, bottom: 0.9 }, jpeg: "SlBFR0E=" }, { time: 2, box: null }],
  width: 1920, height: 1080, fps: 30, duration: 4,
  renderMs: 1234.5678,
  ...over,
});

const editTask = (over: Partial<Task> = {}) => ({
  id: "tsk_sg",
  projectId: "prj_1",
  kind: "style_guide_edit",
  state: "running",
  agent: "claude",
  hostId: "host_1",
  startedAt: "2026-11-26T10:00:00.000Z",
  instruction: "Refresh the look",
  context: { styleGuideId: "sg_studio" },
  createdBy: { type: "user", id: "u1", name: "Editor" },
  ...over,
}) as unknown as Task;

describe("relativeLinks", () => {
  it("lists each page-relative file once, decoded, without queries, schemes or absolute paths", () => {
    const html = `<img src="logo.png?v=2"><img src='./img/hero%20shot.jpg#top'><link href=fonts/Brand.woff2>
      <div style="background: url( bg.png )"></div><img src="logo.png"><img src="https://cdn.example.com/x.png">
      <img src="data:image/png;base64,AAA"><img src="/abs/path.png"><img src="\\\\share\\x.png"><img src="100%.png"><img src="">`;
    expect(relativeLinks(html)).toEqual(["logo.png", "./img/hero shot.jpg", "fonts/Brand.woff2", "bg.png", "100%.png"]);
    expect(relativeLinks("<p>No links</p>")).toEqual([]);
  });

  it("reads a name written with HTML escapes as the file it names", () => {
    const html = `<img src="Q&amp;A card.png?v=2"><img src='Matt&#39;s headshot.png'><img src="R&D.png">`;
    expect(relativeLinks(html)).toEqual(expect.arrayContaining(["Q&A card.png", "Matt's headshot.png", "R&D.png"]));
  });
});

describe("namedFiles", () => {
  it("reads a page with a picture written into it without going over the picture letter by letter", () => {
    writeFileSync(join(workDir, "shot.png"), "shot");
    const inlined = "iVBORw0KGgo/AAAA+x9".repeat(25_000), started = performance.now();
    expect(namedFiles(`<img src="data:image/png;base64,${inlined}"><script>const FOLDER = "./"; a.src = FOLDER + "shot.png"; b.src = 'data:image/png;base64,${inlined}';</script>`, workDir))
      .toEqual([{ name: "shot.png", path: "shot.png" }]);
    // It took minutes for one a fifth of this long.
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("graphic_render", () => {
  // The tool says to link pictures by absolute path or file address. Seven of the seven pages that did so with a picture
  // from the task's own folder were drawn without it, and six of them never finished (2026-12-15).
  it("sends the task's own pictures with a page that names them by their whole address, however its script puts it together", async () => {
    mkdirSync(join(workDir, "readings"));
    for (const name of ["banner.png", "body two.png", "readings/post.png", "readings/reply.png", "later.png"]) writeFileSync(join(workDir, name), name);
    const rendered = () => renderResult({ media: { id: "med_gfx", name: "Reading", kind: "video" } });
    routes["POST /projects/prj_1/graphics"] = rendered;
    const c = await connect();
    const sentPage = async (args: Record<string, unknown>) => {
      const before = sentTo("POST /projects/prj_1/graphics").length;
      const r = await call(c, "graphic_render", { duration: 3, ...args });
      expect(r.isError, texts(r).join(" ")).toBeFalsy();
      const fd = sentTo("POST /projects/prj_1/graphics")[before]!.init!.body as FormData;
      const files = Object.fromEntries(await Promise.all((fd.getAll("asset") as File[]).map(async f => [f.name, await f.text()] as const)));
      const page = fd.get("html") as File | null;
      return { html: page ? await page.text() : undefined, files, options: JSON.parse(String(fd.get("options"))) as Record<string, unknown> };
    };
    const address = pathToFileURL(workDir).href;
    // Whole addresses, one with a space, as a link and as a plain path.
    const linked = await sentPage({ html: `<img src="${address}/banner.png"><img src='${workDir}/body%20two.png'><p>${workDir}-old/banner.png</p>` });
    expect(linked.html).toBe(`<img src="task-files/banner.png"><img src='task-files/body%20two.png'><p>${workDir}-old/banner.png</p>`);
    expect(linked.files).toEqual({ "task-files/banner.png": "banner.png", "task-files/body two.png": "body two.png" });
    // The folder in one string and the name in another, joined or in a template.
    const joined = await sentPage({ html: `<script>const BASE = '${address}/readings/', ROOT = "${workDir}";
      a.src = BASE + 'post.png'; b.src = \`\${BASE}reply.png\`; c.src = ROOT + '/banner.png'; d.src = BASE + 'gone.png';</script>` });
    expect(joined.html).toContain(`BASE = 'task-files/readings/', ROOT = "task-files"`);
    expect(joined.files).toEqual({ "task-files/readings/post.png": "readings/post.png", "task-files/readings/reply.png": "readings/reply.png", "task-files/banner.png": "banner.png" });
    // A page sent as text is read as if it sat in the task's folder.
    expect((await sentPage({ html: `<img src="readings/post.png"><img src="gone.png">` })).files).toEqual({ "readings/post.png": "readings/post.png" });
    // In a revision's changes and in a design's slot. A slot's words that happen to be a file's name bring nothing in.
    const revised = await sentPage({ basedOn: "med_old", replacements: [{ find: "old.png", replace: `${address}/later.png` }] });
    expect(revised.options.replacements).toEqual([{ find: "old.png", replace: "task-files/later.png" }]);
    expect(revised.files).toEqual({ "task-files/later.png": "later.png" });
    // The page it revises was saved with its addresses rewritten, so an address it names to be replaced is too.
    expect((await sentPage({ basedOn: "med_old", replacements: [{ find: `${address}/banner.png`, replace: `${workDir}/later.png` }] })).options.replacements)
      .toEqual([{ find: "task-files/banner.png", replace: "task-files/later.png" }]);
    // A page sent as a file finds the pictures beside it, whether its path is relative or whole. Those in the folder above
    // are written from the task's folder, since the page is drawn with nothing above it: six pages were refused for them.
    writeFileSync(join(workDir, "readings", "card.html"), `<img src="post.png"><img src="../banner.png"><p style="background:url(../later.png)">../gone.png</p><img src="../../banner.png">
      <script>const UP = '../'; a.src = UP + "body two.png"; b.src = \`../readings/\${name}.png\`; c.src = "../gone.png";</script>`);
    for (const path of ["readings/card.html", join(workDir, "readings", "card.html"), join(realpathSync(workDir), "readings", "card.html")]) {
      const card = await sentPage({ path });
      expect(card.html, path).toBe(`<img src="post.png"><img src="task-files/banner.png"><p style="background:url(task-files/later.png)">../gone.png</p><img src="../../banner.png">
      <script>const UP = 'task-files/'; a.src = UP + "body two.png"; b.src = \`task-files/readings/\${name}.png\`; c.src = "../gone.png";</script>`);
      expect(card.files, path).toEqual({ "post.png": "readings/post.png", "task-files/banner.png": "banner.png", "task-files/later.png": "later.png", "task-files/body two.png": "body two.png", "task-files/readings/post.png": "readings/post.png" });
    }
    expect((await sentPage({ basedOn: "med_old", replacements: [{ find: "../banner.png", replace: "'../later.png'" }] })).options.replacements)
      .toEqual([{ find: "task-files/banner.png", replace: "'task-files/later.png'" }]);
    const filled = await sentPage({ styleGuideId: "sg_1", graphicId: "gfx_1", fields: { image: `${workDir}/banner.png`, caption: "later.png" } });
    expect(filled.options.fields).toEqual({ image: "task-files/banner.png", caption: "later.png" });
    expect(filled.files).toEqual({ "task-files/banner.png": "banner.png" });
  });

  it("says how tall a page's words are when it was read, and what that means on a phone", async () => {
    routes["POST /projects/prj_1/graphics"] = () => renderResult({ checks: [{ time: 1, box: null, textTall: 2.1 }, { time: 2, box: null }] });
    const c = await connect();
    const page = firstJson(await call(c, "graphic_render", { html: "<p>Post</p>", duration: 3 }));
    expect(page.checks).toEqual([{ time: 1, box: null, textTall: 2.1 }, { time: 2, box: null }]);
    expect(page.textTallNext).toContain("lines of 2.7 or more could be read and lines of 2.1 or less could not");
    // The same words on a vertical video are three times as tall on the phone that shows it.
    routes["GET /projects/prj_1"] = () => ({ project: { id: "prj_1", settings: { width: 1080, height: 1920, fps: 30 }, media: [] } });
    expect(firstJson(await call(await connect(), "graphic_render", { html: "<p>Post</p>", duration: 3 })).textTallNext).toContain("lines of 0.9 or more could be read and lines of 0.7 or less could not");
    routes["POST /projects/prj_1/graphics"] = () => renderResult();
    expect(firstJson(await call(c, "graphic_render", { html: "<p>Mark</p>", duration: 3 }))).not.toHaveProperty("textTallNext");
  });

  const normalEdit = editTask({ kind: "edit", context: { dialogueOperation: "none" } });
  const graphicHelp = async (task?: Task) => {
    const c = await connect({ task, capabilities: { ...full, briefTools: true } });
    const index = (await c.listTools()).tools.find(t => t.name === "tool_call")!.description!;
    const help = texts(await call(c, "tool_help", { name: "graphic_render" })).join("");
    return { index, help, client: c };
  };

  it("keeps the ordinary listing stable and offers layout checks in the graphic parameters", async () => {
    const whole = await graphicHelp(editTask({ kind: "edit", context: { dialogueOperation: "first-cut" } }));
    expect(whole.help).toContain("previewOnly");
    expect(whole.help).toContain("background");
    const edit = await graphicHelp(normalEdit);
    expect(edit.index).toContain("graphic_render: Draw a motion graphic");
    expect(edit.index).not.toContain("previewOnly");
    expect(edit.help).toContain("previewOnly");
    const titles = editTask({ kind: "edit", context: { dialogueOperation: "none", layers: ["graphics"] } });
    expect((await graphicHelp(titles)).help).toContain("previewOnly");
    const graphics = editTask({ kind: "hand_off", context: { dialogueOperation: "none", handOff: { typeId: "motion-graphics", name: "Titles", brief: "Draw the title" } } });
    expect((await graphicHelp(graphics)).help).toContain("previewOnly");
    // The model a full edit hands its visuals to draws the most of all.
    const visuals = await graphicHelp(editTask({ kind: "hand_off", context: { dialogueOperation: "first-cut", handOff: { typeId: "motion-graphics", name: "Visual pass", brief: "Draw" } } }));
    expect(visuals.help).toContain("previewOnly");
    expect(visuals.help).toContain("background");
  });

  it.each([
    ["local first cut", editTask({ kind: "edit", context: { dialogueOperation: "first-cut", dialogueRange: { version: "ver_1", start: 1, end: 3 } } })],
    ["pauses", editTask({ kind: "note", context: { dialogueOperation: "local-pauses" } })],
    ["follow-up repair", editTask({ kind: "edit", context: {
      dialogueOperation: "none", reviewRepair: {
        reviewId: "tsk_review", version: "ver_1", asked: "Edit the interview", answers: [],
        findings: [{ start: 1, check: "Check the cut" }],
      },
    } })],
    ["local dialogue range", editTask({ kind: "edit", context: {
      dialogueOperation: "none", dialogueRange: { version: "ver_1", start: 1, end: 3 },
    } })],
    ["footage edit", editTask({ kind: "edit", context: { dialogueOperation: "none", layers: ["footage"] } })],
    ["mixed footage edit", editTask({ kind: "edit", context: { dialogueOperation: "none", layers: ["footage", "graphics"] } })],
    ["cut revision", editTask({ kind: "revise", context: { dialogueOperation: "none", cutIndex: 0 } })],
    ["staged cut", editTask({ kind: "revise", context: { dialogueOperation: "none" }, stagedCutRevision: true })],
    ["review of all cuts", editTask({ kind: "edit", context: { dialogueOperation: "none", reviewAllCuts: true } })],
    ["conflicting cut", editTask({ kind: "revise", context: { dialogueOperation: "none" }, cutConflict: { version: "ver_1" } })],
    ["graphics handed off by a local first cut", editTask({ kind: "hand_off", context: {
      dialogueOperation: "first-cut", dialogueRange: { version: "ver_1", start: 1, end: 3 }, handOff: { typeId: "motion-graphics", name: "Titles", brief: "Draw" },
    } })],
    ["dialogue handed off by a full edit", editTask({ kind: "hand_off", context: {
      dialogueOperation: "first-cut", handOff: { typeId: "dialogue", name: "Talk", brief: "Trim" },
    } })],
    ["older edit", editTask({ kind: "edit", context: {} })],
    ["other hand-off", editTask({ kind: "hand_off", context: { dialogueOperation: "none", handOff: { typeId: "dialogue", name: "Talk", brief: "Trim" } } })],
    ["standalone", undefined],
  ] as const)("keeps previews out of %s and never turns a draft into a full save", async (_, task) => {
    const { index, help, client } = await graphicHelp(task);
    expect(index).not.toContain("previewOnly");
    expect(help).toContain("Draw a motion graphic");
    expect(help).not.toContain("previewOnly");
    const c = await connect({ task });
    const graphic = (await c.listTools()).tools.find(t => t.name === "graphic_render")!;
    expect(graphic.inputSchema.properties).not.toHaveProperty("previewOnly");
    const draft = { html: "<p>Draft</p>", duration: 1, previewOnly: true };
    expect((await call(c, "graphic_render", draft)).isError).toBe(true);
    expect((await call(client, "tool_call", { name: "graphic_render", arguments: draft })).isError).toBe(true);
    expect(sentTo("POST /projects/prj_1/graphics")).toHaveLength(0);
    expect(sentTo("POST /projects/prj_1/graphics/preview")).toHaveLength(0);
  });

  it("tries a layout without importing it, then renders the chosen version through the ordinary path", async () => {
    const page = { html: "<p>Demo</p>", duration: 4, checkTimes: [0.5, 2], checkAt: 7 };
    routes["POST /projects/prj_1/graphics/preview"] = () => renderResult({ previewOnly: true, media: undefined, source: undefined });
    routes["POST /projects/prj_1/graphics"] = () => renderResult();
    const c = await connect({ task: normalEdit });
    const draft = await call(c, "graphic_render", { ...page, previewOnly: true });
    expect(firstJson(draft)).toMatchObject({ added: false, previewOnly: true, preview: expect.stringContaining("Motion") });
    expect(firstJson(draft)).not.toHaveProperty("mediaId");
    expect(images(draft)).toEqual(["SlBFR0E="]);
    expect(sentTo("POST /projects/prj_1/graphics")).toHaveLength(0);
    const final = await call(c, "graphic_render", page);
    expect(firstJson(final)).toMatchObject({ mediaId: "med_gfx" });
    expect(firstJson(final)).not.toHaveProperty("previewOnly");
    const forms = sent.flatMap(s => s.init?.body instanceof FormData ? [s.init.body] : []);
    expect(forms).toHaveLength(2);
    expect(forms[0]!.get("options")).toEqual(forms[1]!.get("options"));
    expect(await (forms[0]!.get("html") as Blob).text()).toEqual(page.html);
  });

  it("keeps a queued layout check unsaved and preserves the missing-font decision when collected", async () => {
    routes["POST /projects/prj_1/graphics/preview"] = () => ({ status: "queued", jobId: "grj_layout", queuePosition: 1, elapsedSeconds: 0 });
    routes["GET /projects/prj_1/graphics/jobs/grj_layout"] = () => renderResult({
      previewOnly: true, media: undefined, source: undefined, missingFonts: [{ family: "Brand", sample: "Hi" }], installedFonts: ["Arial"],
    });
    const c = await connect({ task: normalEdit });
    const pending = firstJson(await call(c, "graphic_render", { html: "<p>Hi</p>", duration: 1, previewOnly: true }));
    expect(pending.jobId).toBe("grj_layout");
    expect((await call(c, "graphic_render", { jobId: pending.jobId, previewOnly: true })).isError).toBe(true);
    const result = firstJson(await call(c, "graphic_render", { jobId: pending.jobId }));
    expect(result).toMatchObject({ added: false, previewOnly: true, installedFonts: ["Arial"], next: expect.stringContaining("ask them") });
    expect(sentTo("POST /projects/prj_1/graphics")).toHaveLength(0);
  });

  it("previews a template without importing, then starts and collects a background movie", async () => {
    const c = await connect({ task: normalEdit });
    const input = { html: "<h1>Sample</h1>", duration: 4 };
    routes["POST /projects/prj_1/graphics/preview"] = () => renderResult({
      media: undefined, previewOnly: true, layout: { pixelWidth: 3840, pixelHeight: 2160 },
    });
    const preview = await call(c, "graphic_render", { ...input, previewOnly: true });
    expect(firstJson(preview)).toMatchObject({ added: false, previewOnly: true, layout: { pixelWidth: 3840 } });
    expect(images(preview)).toHaveLength(1);
    expect(sentTo("POST /projects/prj_1/graphics")).toHaveLength(0);
    routes["POST /projects/prj_1/graphics"] = () => ({ status: "rendering", jobId: "job_1", queuePosition: 0, elapsedSeconds: 0 });
    routes["GET /projects/prj_1/graphics/jobs/job_1"] = () => renderResult();
    const job = firstJson(await call(c, "graphic_render", { ...input, background: true }));
    expect(sentTo("POST /projects/prj_1/graphics")[0]?.url.searchParams.get("wait")).toBe("0");
    expect(firstJson(await call(c, "graphic_render", { jobId: job.jobId })).mediaId).toBe("med_gfx");
  });

  it("compares the planned shot with the card and measures the areas that must stay visible", async () => {
    const keepClear = [[23, 14, 48, 85], [48, 50, 64, 67]];
    const opaqueBox = { left: 0.58, top: 0.08, right: 0.98, bottom: 0.92 };
    routes["POST /projects/prj_1/graphics"] = () => renderResult({ checkAt: 0, keepClear, checks: [
      { time: 1, box: { left: 0, top: 0, right: 1, bottom: 1 }, opaqueBox, coveredPercent: [0, 37.5], backgroundJpeg: "YmFzZQ==", jpeg: "Y2FyZA==" },
    ] });
    const c = await connect();
    const result = await call(c, "graphic_render", { html: "<p>Post</p>", duration: 3, checkAt: 0, keepClear });
    const options = JSON.parse(String((sentTo("POST /projects/prj_1/graphics")[0]!.init!.body as FormData).get("options")));
    expect(options.keepClear).toEqual(keepClear);
    expect(firstJson(result)).toMatchObject({ keepClear, checks: [{ time: 1, opaqueBox, coveredPercent: [0, 37.5] }] });
    expect(firstJson(result).clearanceNext).toContain("shoulders");
    expect(firstJson(result).problems).toEqual(["At +1 s, solid graphic pixels cover 37.5% of keepClear area 2."]);
    expect(texts(result).join(" ")).not.toMatch(/YmFzZQ==|Y2FyZA==/);
    expect(images(result)).toEqual(["YmFzZQ==", "Y2FyZA=="]);
    expect((await call(c, "graphic_render", { html: "<p>Post</p>", keepClear: [[50, 0, 20, 80]] })).isError).toBe(true);
    expect(sentTo("POST /projects/prj_1/graphics")).toHaveLength(1);
  });

  it.each([["left", "incoming"], ["right", "incoming"], ["left", "mirrored incoming"], ["right", "mirrored incoming"]])("previews a full-height slide %s on the %s shot without saving it", async (direction, shot) => {
    const left = direction === "left", flipX = shot !== "incoming";
    const tl = emptyTimeline("prj_1");
    tl.version = "original";
    const look = flipX ? { transform: Transform.parse({ flipX }) } : {};
    tl.tracks[0]!.clips.push(makeMediaClip("camera", 0, 5, 0, look), makeMediaClip("camera", 8, 14, 5, look));
    routes["GET /projects/prj_1"] = () => ({ project: {
      id: "prj_1", head: tl.version, settings: { width: 1920, height: 1080, fps: 30 },
      media: [{ id: "camera", kind: "video", width: 1920, height: 1080, duration: 14 }],
    } });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    const keepClear = left ? [[20, 0, 60, 100], [55, 25, 75, 65]] : [[25, 0, 80, 100]];
    const box = { left: left ? 0.575 : 0, right: left ? 1 : 0.425, top: 0, bottom: 1 };
    const done = renderResult({ checkVersion: tl.version, checkAt: 5, duration: 6, keepClear,
      checks: [{ time: 1, box, opaqueBox: box, coveredPercent: left ? [3, 75] : [25] }] });
    routes["POST /projects/prj_1/graphics"] = () => left ? done : { status: "queued", jobId: "grj_card", queuePosition: 1, elapsedSeconds: 0 };
    routes["GET /projects/prj_1/graphics/jobs/grj_card"] = () => done;
    routes["POST /projects/prj_1/timeline-pictures"] = () => ({ pictures: [{ time: 6, jpeg: "c2xpZGU=" }] });
    const c = await connect();
    const show = left !== flipX ? [16.67, 0, 100, 83.33] : [0, 0, 83.33, 83.33];
    const started = await call(c, "graphic_render", { html: "<p>Source</p>", duration: 6, checkAt: 5, keepClear,
      framing: { mediaId: "camera", to: 11, framings: [{ at: 5, show, over: 0 }] } });
    const reply = left ? started : await call(c, "graphic_render", { jobId: firstJson(started).jobId });
    const option = firstJson(reply).clearanceOption;
    expect(option).toMatchObject({ direction, estimatedGapPercent: expect.closeTo(5.83, 2),
      framing: { mediaId: "camera", to: 11, framings: [{ at: 5, over: 0.75, ease: "cubicOut" }] } });
    expect(images(reply)).toEqual(["c2xpZGU="]);
    const preview = body(sentTo("POST /projects/prj_1/timeline-pictures")[0]!);
    expect(preview).toMatchObject({ version: tl.version, times: [6] });
    const trial = applyOps(tl, TimelineOp.array().parse(preview.ops));
    expect(trial.tracks.at(-1)!.clips[0]).toMatchObject({ mediaId: "med_gfx", timelineIn: 5 });
    expect(trial.tracks[0]!.clips[0]).toEqual(tl.tracks[0]!.clips[0]);
    const moved = trial.tracks[0]!.clips[1]!;
    expect(moved).toMatchObject({ ...(flipX && { transform: { flipX } }), keyframes: [
      { time: 0, transform: { x: 0 } },
      { time: 0.75, transform: { x: expect.closeTo(left ? -0.275 : 0.275, 2), scale: expect.closeTo(1, 2) } },
    ] });
    expect(sentTo("POST /projects/prj_1/changes")).toEqual([]);
  });

  it("skips a slide when the measured shot is clear, moving, stale or too wide for the open side", () => {
    const camera: CameraCheck = {
      version: "v1", spec: { mediaId: "camera", framings: [{ at: 0, show: [0, 0, 100, 100] }] },
      shot: { at: 0, settles: 0, holds: 5, frame: [0, 0, 1, 1], covers: [], hidden: 0, arrives: "cut",
        zoom: 1, sourcePixels: 1, sourceTime: 0, clipId: "clip" },
    };
    const box = { left: 0.6, right: 1, top: 0, bottom: 1 };
    const sample = { time: 2, box, opaqueBox: box, coveredPercent: [20] };
    const result = { ...renderResult(), checkVersion: "v1", checkAt: 0, keepClear: [[30, 0, 70, 100]], checks: [sample] };
    expect(clearanceOption(camera, result)?.direction).toBe("left");
    expect(clearanceOption(camera, { ...result, checks: [{ ...sample, coveredPercent: [0] }] })).toBeUndefined();
    expect(clearanceOption(camera, { ...result, checkVersion: "v2" })).toBeUndefined();
    expect(clearanceOption(camera, { ...result, keepClear: [[10, 0, 90, 100]] })).toBeUndefined();
    expect(clearanceOption(camera, { ...result, checks: [{ ...sample, opaqueBox: { ...box, left: 0.4 } }] })).toBeUndefined();
    expect(clearanceOption({ ...camera, shot: { ...camera.shot, settles: 1 } }, result)).toBeUndefined();
  });

  it("leaves an intentional full-screen graphic out of speaker framing advice", async () => {
    const box = { left: 0, top: 0, right: 1, bottom: 1 };
    routes["POST /projects/prj_1/graphics"] = () => renderResult({
      media: { id: "med_gfx", name: "Cutaway", kind: "graphic", graphic: { fullFrame: true } },
      checks: [{ time: 1, box, opaqueBox: box, jpeg: "Y2FyZA==" }],
    });
    const c = await connect();
    const result = await call(c, "graphic_render", { html: "<p>Cutaway</p>", duration: 3 });
    expect(result.isError).toBeFalsy();
    expect(firstJson(result).clearanceNext).toBeUndefined();
  });

  it("reads the same cut the preview was drawn over and includes words after the card leaves", async () => {
    const tl = emptyTimeline("prj_1");
    tl.version = "preview";
    tl.tracks[0]!.clips.push(makeMediaClip("speaker", 10, 18, 0));
    routes["POST /projects/prj_1/graphics"] = () => renderResult({ checkAt: 1, checkVersion: "preview" });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    routes["GET /projects/prj_1/media/speaker/transcript"] = () => ({ id: "words", mediaId: "speaker", segments: [
      { id: "line", start: 11, end: 16, text: "Costs less", words: [
        { text: "Costs", start: 11.3, end: 11.7 }, { text: "less", start: 15.1, end: 15.5 }] },
    ] });
    const out = firstJson(await call(await connect(), "graphic_render", { html: "<p>Costs</p>", duration: 4, checkAt: 1 }));
    expect(sentTo("GET /projects/prj_1/timeline")[0]!.url.searchParams.get("version")).toBe("preview");
    expect(out.narration).toMatchObject({ version: "preview", during: "Costs", after: "less",
      samples: [{ at: 1.5, words: "Costs" }, { at: 3, words: "" }] });
    // Image-blind models still receive the paired narration when checkVersion and checkAt come back.
    const blind = firstJson(await call(await connect({ capabilities: { images: false, files: true, shell: false, briefTools: false } }),
      "graphic_render", { html: "<p>Costs</p>", duration: 4, checkAt: 1 }));
    expect(blind.narration).toMatchObject({ version: "preview", during: "Costs", after: "less" });
  });

  it("says a highlight runs ahead of the voice, or its picture leaves before it, by the words as they are really said on that cut", async () => {
    const tl = emptyTimeline("prj_1");
    tl.version = "preview";
    tl.tracks[0]!.clips.push(makeMediaClip("speaker", 100, 130, 40));
    const spoken = (from: number) => "I think that evidence is very thin".split(" ").map((text, i) => ({ text, start: from + i * 0.3, end: from + (i + 1) * 0.3 }));
    routes["POST /projects/prj_1/graphics"] = () => renderResult({ checkAt: 42, checkVersion: "preview", duration: 10, highlights: [{ picture: "post.png", text: "I think that evidence is very thin.", from: 3, to: 5 }] });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    // The transcript has the line where it was first begun, at 105.2: 3.2 s into the graphic. The take that plays is read word for word at 108.
    routes["GET /projects/prj_1/media/speaker/transcript"] = () => ({ id: "words", mediaId: "speaker", segments: [{ id: "line", start: 105.2, end: 107.3, text: "…", words: spoken(105.2) }] });
    const card = async (at: Record<string, unknown> = { checkAt: 42 }) => firstJson(await call(await connect(), "graphic_render", { html: "<p>Post</p>", duration: 10, ...at })).problems;
    routes["POST /projects/prj_1/dialogue-verbatim"] = () => ({ words: [], covered: [] });
    expect(await card()).toBeUndefined();
    routes["POST /projects/prj_1/dialogue-verbatim"] = () => ({ words: spoken(108), covered: [{ start: 100, end: 130 }] });
    expect(await card()).toEqual(["The highlight in post.png reaches “I think that evidence is very thin.” at 3.0 s, 3.0 s before those words are said (6.0 to 8.1 s)."
      + ` ${DRAWN_NEXT}`]);
    // Timed by the voice, on a card that fades as it leaves.
    routes["POST /projects/prj_1/graphics"] = () => renderResult({ checkAt: 42, checkVersion: "preview", duration: 8, highlights: [{ picture: "post.png", text: "I think that evidence is very thin.", from: 6, to: 8, until: 7.7 }] });
    expect(await card()).toEqual([`post.png is gone or half faded by 7.7 s, before the voice is done with “I think that evidence is very thin.” (6.0 to 8.1 s). ${DRAWN_NEXT}`]);
    // Drawn with no place given, it is shown over the playhead, whose words aren't its own.
    expect(await card({})).toBeUndefined();
  });

  it("knows the place a queued drawing was given when it is collected", async () => {
    const tl = emptyTimeline("prj_1");
    tl.version = "preview";
    tl.tracks[0]!.clips.push(makeMediaClip("speaker", 100, 130, 40));
    const spoken = "I think that evidence is very thin".split(" ").map((text, i) => ({ text, start: 108 + i * 0.3, end: 108.3 + i * 0.3 }));
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    routes["GET /projects/prj_1/media/speaker/transcript"] = () => ({ id: "words", mediaId: "speaker", segments: [{ id: "line", start: 108, end: 110.1, text: "…", words: spoken }] });
    routes["POST /projects/prj_1/dialogue-verbatim"] = () => ({ words: [], covered: [] });
    const c = await connect(), collected = async (jobId: string, at: Record<string, unknown>) => {
      routes["POST /projects/prj_1/graphics"] = () => ({ jobId, status: "rendering", elapsedSeconds: 1 });
      routes[`GET /projects/prj_1/graphics/jobs/${jobId}`] = () => renderResult({ checkAt: 42, checkVersion: "preview", duration: 10, highlights: [{ picture: "post.png", text: "I think that evidence is very thin.", from: 3, to: 5 }] });
      expect(firstJson(await call(c, "graphic_render", { html: "<p>Post</p>", duration: 10, ...at })).jobId).toBe(jobId);
      return firstJson(await call(c, "graphic_render", { jobId })).problems;
    };
    expect(await collected("job_a", { checkAt: 42 })).toEqual([expect.stringContaining("3.0 s before those words are said")]);
    expect(await collected("job_b", {})).toBeUndefined();
  });

  it("draws a page sent as html, aims checks at the editor's playhead, and reports what was added with its check pictures", async () => {
    let form: FormData | undefined;
    routes["POST /projects/prj_1/graphics"] = init => { form = init?.body as FormData; return renderResult({ problems: ["Image failed: a.png"], checkAt: 12 }); };
    const c = await connect({ task: { ...editTask(), kind: "edit", id: "tsk_e", context: { time: 12 } } as unknown as Task, taskId: "tsk_e" });
    const r = await call(c, "graphic_render", { html: "<html>\n<body>Hi</body></html>", name: "Lower third", duration: 4 });
    expect(r.isError).toBeFalsy();
    expect(firstJson(r)).toEqual({
      mediaId: "med_gfx", name: "Lower third", source: "graphics/med_gfx/index.html",
      duration: 4, width: 1920, height: 1080, fps: 30,
      problems: ["Image failed: a.png"],
      checks: [{ time: 0.5, box: { left: 0.1, top: 0.7, right: 0.6, bottom: 0.9 } }, { time: 2, box: null }],
      checkAt: 12, renderSeconds: 1.235,
    });
    expect(images(r)).toEqual(["SlBFR0E="]);
    const options = JSON.parse(String(form!.get("options")));
    expect(options).toMatchObject({ name: "Lower third", duration: 4, checkAt: 12, pictures: true, provenance: { name: "Claude", model: "opus" } });
    expect(await (form!.get("html") as Blob).text()).toBe("<html>\n<body>Hi</body></html>");
    expect(form!.getAll("asset")).toEqual([]);
  });

  it("checks at the start when a request is about a media file rather than the playhead, and says when a missing font kept it out", async () => {
    let form: FormData | undefined;
    routes["POST /projects/prj_1/graphics"] = init => {
      form = init?.body as FormData;
      return renderResult({ media: undefined, source: undefined, checks: [], missingFonts: [{ family: "Brand Sans", sample: "Hello" }], installedFonts: ["Inter", "Helvetica"] });
    };
    const c = await connect({ task: { ...editTask(), kind: "edit", id: "tsk_e", context: { time: 9, mediaId: "med_x" } } as unknown as Task, taskId: "tsk_e" });
    const r = await call(c, "graphic_render", { html: "<p>x</p>" });
    const out = firstJson(r);
    expect(out).toMatchObject({ added: false, missingFonts: [{ family: "Brand Sans", sample: "Hello" }], installedFonts: ["Inter", "Helvetica"] });
    expect(out.next).toContain("Not added.");
    expect(out.mediaId).toBeUndefined();
    expect(JSON.parse(String(form!.get("options"))).checkAt).toBe(0);
    expect(images(r)).toEqual([]);
  });

  it("reports a missing font without installed fonts when the engine lists none", async () => {
    routes["POST /projects/prj_1/graphics"] = () => renderResult({ media: undefined, checks: [], missingFonts: [{ family: "Brand", sample: "A" }] });
    const c = await connect();
    const out = firstJson(await call(c, "graphic_render", { html: "<p>x</p>", checkAt: 3 }));
    expect(out.installedFonts).toBeUndefined();
    expect(out.missingFonts).toHaveLength(1);
  });

  it("passes planned camera framing privately as checkOps + checkVersion without saving to the timeline", async () => {
    const tl = emptyTimeline("prj_1");
    tl.version = "v_head";
    tl.tracks[0]!.clips.push(makeMediaClip("speaker", 0, 30, 0));
    let form: FormData | undefined;
    routes["GET /projects/prj_1"] = () => ({
      project: {
        id: "prj_1", name: "Demo", head: "v_head",
        settings: { width: 1920, height: 1080, fps: 30, sampleRate: 48000 },
        media: [{ id: "speaker", name: "speaker.mov", path: "speaker.mov", kind: "video", duration: 30, width: 1920, height: 1080 }],
      },
    });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    routes["POST /projects/prj_1/graphics"] = init => { form = init?.body as FormData; return renderResult({ checkAt: 10, checkVersion: "v_head" }); };
    const c = await connect();
    const r = await call(c, "graphic_render", {
      html: "<p>Card</p>",
      duration: 5,
      checkAt: 10,
      framing: {
        mediaId: "speaker",
        framings: [
          { at: 9.25, show: [35, 5, 65, 85], align: "left", over: 0.75, ease: [0.3, 0, 0.2, 1] },
          { at: 15, show: [0, 0, 100, 100], over: 0.75, ease: [0.3, 0, 0.2, 1] },
        ],
        to: 15.75,
      },
    });
    expect(r.isError).toBeFalsy();
    const options = JSON.parse(String(form!.get("options")));
    expect(options.checkVersion).toBe("v_head");
    expect(Array.isArray(options.checkOps)).toBe(true);
    expect(options.checkOps.length).toBeGreaterThan(0);
    // Must never save a change to the live timeline during graphic_render.
    expect(sentTo("POST /projects/prj_1/changes")).toEqual([]);
    // Passing framing with jobId is refused cleanly.
    const withJob = await call(c, "graphic_render", {
      jobId: "grj_1",
      framing: { mediaId: "speaker", framings: [{ at: 0, show: [35, 5, 65, 85], align: "left", over: 0 }] },
    });
    expect(withJob.isError).toBe(true);
  });

  it.each(["at once", "after a wait in line"])("reports a camera that turns straight back in the planned framing of a graphic drawn %s", async drawn => {
    const tl = emptyTimeline("prj_1");
    tl.version = "v_head";
    tl.tracks[0]!.clips.push(makeMediaClip("speaker", 0, 30, 0));
    routes["GET /projects/prj_1"] = () => ({ project: {
      id: "prj_1", head: "v_head", settings: { width: 1920, height: 1080, fps: 30 },
      media: [{ id: "speaker", kind: "video", duration: 30, width: 1920, height: 1080 }],
    } });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    const done = renderResult({ checkAt: 6, checkVersion: "v_head" });
    routes["POST /projects/prj_1/graphics"] = () => drawn === "at once" ? done : { status: "queued", jobId: "grj_card", queuePosition: 1, elapsedSeconds: 0 };
    routes["GET /projects/prj_1/graphics/jobs/grj_card"] = () => done;
    const c = await connect();
    const zoomed = [35, 5, 65, 85];
    let reply = await call(c, "graphic_render", { html: "<p>Card</p>", duration: 4, checkAt: 6, framing: { mediaId: "speaker", to: 20,
      framings: [{ at: 0, show: zoomed, over: 0 }, { at: 7, show: [0, 0, 100, 100], over: 0.75 }, { at: 8.2, show: zoomed, over: 0.75 }] } });
    if (drawn !== "at once") reply = await call(c, "graphic_render", { jobId: firstJson(reply).jobId });
    expect(firstJson(reply)).toMatchObject({ mediaId: "med_gfx", cameraMotion: [{ issue: "quickReversal" }], cameraMotionNext: expect.stringContaining("quickReversal") });
  });

  it("says which graphics drawn earlier in the task the editor still can't see, until each is on the saved timeline or drawn again", async () => {
    const tl = emptyTimeline("prj_1");
    tl.version = "v_head";
    let n = 0;
    routes["GET /projects/prj_1"] = () => ({ project: { id: "prj_1", head: tl.version, settings: { width: 1920, height: 1080, fps: 30 }, media: [] } });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    routes["POST /projects/prj_1/graphics"] = () => { const r = renderResult(); return { ...r, media: { ...r.media, id: `med_${++n}` } }; };
    const c = await connect();
    const draw = async (more: Record<string, unknown> = {}) => firstJson(await call(c, "graphic_render", { html: "<p>Card</p>", duration: 4, ...more })).notOnTimeline;
    expect(await draw()).toBeUndefined();
    expect(await draw()).toMatchObject({ mediaIds: ["med_1"], longestWaitMinutes: 0 });
    tl.tracks[0]!.clips.push(makeMediaClip("med_1", 0, 4, 0));
    tl.version = "v_next";
    expect(await draw()).toMatchObject({ mediaIds: ["med_2"] });
    expect(await draw({ basedOn: "med_2" })).toMatchObject({ mediaIds: ["med_3"] });
  });

  it("draws for a saved shot: its own design with the style named or not, another one in its place, and a page in the shape of the screen recording's", async () => {
    const tl = emptyTimeline("prj_1"), move = { scale: 1.003, rotation: 0, x: 0, y: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    tl.version = "v_head";
    tl.tracks[0]!.clips.push(makeMediaClip("cam", 0, 30, 0));
    const media = [{ id: "cam", name: "cam.mov", kind: "video", duration: 30, width: 1920, height: 1080 }, { id: "med_gfx", name: "Drawn", kind: "graphic", file: "drawn.mov", duration: 6, width: 1920, height: 1080 }];
    const camera = { plays: "camera", name: "Camera", source: { width: 1920, height: 1080 }, transform: { ...move, x: 0.3335, cropLeft: 0.3635, cropRight: 0.3035 } }, canvas = { width: 1920, height: 1080 };
    const forms: Array<Record<string, unknown>> = [];
    routes["GET /projects/prj_1"] = () => ({ project: { id: "prj_1", name: "Demo", head: "v_head", settings: { ...canvas, fps: 30, sampleRate: 48000 }, media } });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    routes["GET /style-guides/active"] = () => ({ styleGuides: [{ id: "sg_ff", name: "FF", graphics: [{ id: "gfx_card", name: "Float card", html: "<p>{{headline}}</p>" }, { id: "gfx_rail", name: "Rail", html: "<p></p>" }], shots: [
      { id: "shot_card", name: "Me beside a card", when: "", duration: 6, canvas, layers: [camera, { plays: "picture", name: "Float card", graphicId: "gfx_card", fields: { cardWidth: "850" }, landed: [0.5, 0.1, 0.9, 0.5], transform: { ...move, scale: 1 } }] },
      { id: "shot_page", name: "Page beside me", when: "", duration: 6, canvas, layers: [camera, { plays: "screen", name: "Screen", fills: true, landed: [0, 0, 0.6669, 1], transform: { ...move, x: -0.1665 } }] },
    ] }] });
    routes["POST /projects/prj_1/graphics"] = init => {
      const { checkOps, ...options } = JSON.parse(String((init?.body as FormData).get("options")));
      expect(checkOps.length).toBeGreaterThan(0);
      forms.push(options);
      return renderResult();
    };
    routes["POST /projects/prj_1/timeline-pictures"] = () => ({ pictures: [{ time: 10.5, jpeg: "UEFHRQ==" }] });
    const c = await connect({ capabilities: { ...full } });
    const draw = async (args: Record<string, unknown>) => { const r = await call(c, "graphic_render", args); expect(r.isError, texts(r)[0]).toBeFalsy(); return { asked: forms.at(-1)!, said: firstJson(r), pictures: images(r) }; };
    const card = { shot: "Me beside a card", from: 10, to: 16 }, page = { ...card, shot: "Page beside me" };

    const plain = await draw({ shot: card, fields: { headline: "Hi" } }), named = await draw({ shot: card, styleGuideId: "sg_ff", fields: { headline: "Hi" } });
    expect(plain.asked).toMatchObject({ styleGuideId: "sg_ff", graphicId: "gfx_card", fields: { cardWidth: "850", headline: "Hi" }, duration: 6, checkAt: 10 });
    // A run named the style a shot is saved in beside it, and was turned away twice (2026-12-15).
    expect(named.asked).toEqual(plain.asked);
    expect((await draw({ shot: card, styleGuideId: "sg_ff", graphicId: "Float card", fields: { headline: "Hi" } })).asked).toEqual(plain.asked);
    // The pictures are the whole shot's.
    expect([plain.asked.pictures, plain.pictures.at(-1)]).toEqual([false, "UEFHRQ=="]);
    const other = (await draw({ shot: card, styleGuideId: "sg_ff", graphicId: "gfx_rail" })).asked;
    expect(other).toMatchObject({ styleGuideId: "sg_ff", graphicId: "gfx_rail", duration: 6 });
    expect(other).not.toHaveProperty("fields");
    // Its place is two thirds of the video wide. One drawn in the video's shape is said to lose its sides.
    const drawn = await draw({ shot: page, html: "<p>The page</p>" });
    expect(drawn.asked).toMatchObject({ place: { width: 1280, height: 1080 }, duration: 6, checkAt: 10 });
    expect(drawn.said.problems).toEqual(["In the shot 33% of it doesn't show: its place there is 1280×1080, another shape."]);
    // The shot plays its card at a size of its own, which is the size its words are judged at.
    expect([plain.asked.shownAt, drawn.asked.shownAt]).toEqual([1, 1.003]);
    expect(texts(await call(c, "graphic_render", { shot: page }))[0]).toContain("draw a page for it here with html");
    expect(texts(await call(c, "graphic_render", { shot: card, keepClear: [[0, 0, 10, 10]] }))[0]).toContain("has its own framing");
    // The screen recording that shows once a short page ends loses its own sides to the place, which isn't said of the page.
    media.push({ id: "scr", name: "scr.mov", kind: "video", duration: 30, width: 1920, height: 1080 });
    Object.assign(media[1]!, { width: 1280, duration: 4 });
    tl.tracks.push({ ...makeTrack("video", "Screen", "v_scr"), clips: [makeMediaClip("scr", 0, 30, 0)] });
    const short = firstJson(await call(await connect({ capabilities: { ...full } }), "graphic_render", { shot: { ...page, camera: "cam", screen: "scr" }, html: "<p>The page</p>" }));
    expect(short).toMatchObject({ mediaId: "med_gfx", shot: { name: "Page beside me" } });
    expect(short).not.toHaveProperty("problems");
  });

  it("shows a saved shot's card alone in a layout check, which draws nothing for the shot to put in place", async () => {
    const tl = emptyTimeline("prj_1"), canvas = { width: 1920, height: 1080 }, move = { scale: 1.003, rotation: 0, x: 0, y: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    tl.version = "v_head";
    tl.tracks[0]!.clips.push(makeMediaClip("cam", 0, 30, 0));
    let asked: Record<string, unknown> = {};
    routes["GET /projects/prj_1"] = () => ({ project: { id: "prj_1", name: "Demo", head: "v_head", settings: { ...canvas, fps: 30, sampleRate: 48000 }, media: [{ id: "cam", name: "cam.mov", kind: "video", duration: 30, ...canvas }] } });
    routes["GET /projects/prj_1/timeline"] = () => ({ timeline: tl });
    routes["GET /style-guides/active"] = () => ({ styleGuides: [{ id: "sg_ff", name: "FF", graphics: [{ id: "gfx_card", name: "Float card", html: "<p>{{headline}}</p>" }], shots: [
      { id: "shot_card", name: "Me beside a card", when: "", duration: 6, canvas, layers: [{ plays: "camera", name: "Camera", source: canvas, transform: { ...move, x: 0.3335 } },
        { plays: "picture", name: "Float card", graphicId: "gfx_card", landed: [0.5, 0.1, 0.9, 0.5], transform: { ...move, scale: 0.5 } }] }] }] });
    routes["POST /projects/prj_1/graphics/preview"] = init => {
      asked = JSON.parse(String((init?.body as FormData).get("options")));
      return renderResult({ media: undefined, source: undefined, previewOnly: true, textUnread: ["pictures"], layout: { rootWidth: 1920, pixelWidth: 1920, pixelHeight: 1080 }, checks: [{ time: 0.5, box: null, textTall: 4, jpeg: "SlBFR0E=" }] });
    };
    const c = await connect({ capabilities: { ...full }, task: editTask({ kind: "edit", context: { dialogueOperation: "none" } } as Partial<Task>) });
    const r = await call(c, "graphic_render", { shot: { shot: "Me beside a card", from: 10, to: 16 }, fields: { headline: "Hi" }, previewOnly: true });
    expect(r.isError, texts(r)[0]).toBeFalsy();
    // Over the edit's own framing it showed centered, where the shot never puts it.
    expect(asked).toMatchObject({ pictures: true, shownAt: 0.5, duration: 6 });
    for (const key of ["checkAt", "checkVersion", "checkOps"]) expect(asked).not.toHaveProperty(key);
    expect(firstJson(r)).toMatchObject({ added: false, shot: { name: "Me beside a card", note: expect.stringContaining("its card alone") }, checks: [{ time: 0.5, textTall: 2 }],
      textTallNext: expect.stringContaining("at the size the shot plays it"), textUnread: "The text of its pictures couldn't all be read this time, so a crop that slices a line or a highlight off its words may go unsaid here." });
    expect(texts(r)[1]).toBe("“Float card” alone at +0.500 s:");
    expect(images(r)).toEqual(["SlBFR0E="]);
  });

  it("reads a page from the task folder with the linked files that exist beside it", async () => {
    writeFileSync(join(workDir, "page.html"), `<img src="logo.svg"><img src="missing.png"><img src="https://x.test/a.png">`);
    writeFileSync(join(workDir, "logo.svg"), "<svg/>");
    let form: FormData | undefined;
    routes["POST /projects/prj_1/graphics"] = init => { form = init?.body as FormData; return renderResult(); };
    const c = await connect();
    const r = await call(c, "graphic_render", { path: "page.html" });
    expect(r.isError).toBeFalsy();
    expect(await (form!.get("html") as Blob).text()).toContain(`src="logo.svg"`);
    const assets = form!.getAll("asset") as File[];
    expect(assets.map(a => a.name)).toEqual(["logo.svg"]);
    expect(await assets[0]!.text()).toBe("<svg/>");
  });

  it("refuses a page given both as html and as a path", async () => {
    const c = await connect();
    const r = await call(c, "graphic_render", { html: "<p>x</p>", path: "page.html" });
    expect(r.isError).toBe(true);
    expect(texts(r)).toEqual(["Send html or path, not both."]);
    expect(sentTo("POST /projects/prj_1/graphics")).toEqual([]);
  });

  it("instantiates a saved style graphic by styleGuideId, graphicId, and fields without sending html and reports reuse", async () => {
    let form: FormData | undefined;
    routes["POST /projects/prj_1/graphics"] = init => {
      form = init?.body as FormData;
      return renderResult({ reused: true, renderMs: 0 });
    };
    const c = await connect();
    const r = await call(c, "graphic_render", {
      styleGuideId: "sg_ff",
      graphicId: "gfx_ff_full_article",
      name: "CIRG statement",
      duration: 7,
      fields: { headline: "Cryptography Incident Review Group", highlight: ["Line 1", "Line 2"], byline: "" },
    });
    expect(r.isError).toBeFalsy();
    expect(firstJson(r)).toMatchObject({ mediaId: "med_gfx", reused: true, renderSeconds: 0 });
    expect(form!.get("html")).toBeNull();
    expect(JSON.parse(String(form!.get("options")))).toMatchObject({
      styleGuideId: "sg_ff",
      graphicId: "gfx_ff_full_article",
      name: "CIRG statement",
      duration: 7,
      fields: { headline: "Cryptography Incident Review Group", highlight: ["Line 1", "Line 2"], byline: "" },
    });

    const partial = await call(c, "graphic_render", { styleGuideId: "sg_ff" });
    expect(partial.isError).toBe(true);
    const conflict = await call(c, "graphic_render", { styleGuideId: "sg_ff", graphicId: "gfx_ff_full_article", html: "<p>x</p>" });
    expect(conflict.isError).toBe(true);
  });

  it("surfaces fadesOut and fadesOutNext when a rendered graphic fades out before its final frame", async () => {
    routes["POST /projects/prj_1/graphics"] = () => renderResult({
      media: { id: "med_gfx", name: "Lower third", kind: "graphic", graphic: { source: "graphics/med_gfx/index.html", fadesOut: true } },
    });
    const c = await connect();
    const out = firstJson(await call(c, "graphic_render", { html: "<p>fade</p>", name: "Lower third", duration: 4 }));
    expect(out.fadesOut).toBe(true);
    expect(out.fadesOutNext).toContain("smooth camera transition back to full screen");
    expect(out.fadesOutNext).toContain("replace a built-in fade with a slide");
    expect(out.fadesOutNext).toContain("survives at full presence until the cut");
  });
});

describe("a saved card with a slot for a picture", () => {
  it("sends the screenshot along from the task's folder, and leaves words that look like a file name alone", async () => {
    let form: FormData | undefined;
    routes["POST /projects/prj_1/graphics"] = init => {
      form = init?.body as FormData;
      return renderResult();
    };
    writeFileSync(join(workDir, "source (1).png"), "PNG");
    writeFileSync(join(workDir, "logo.png"), "LOGO");
    const c = await connect();
    const r = await call(c, "graphic_render", {
      styleGuideId: "sg_ff", graphicId: "gfx_ff_rail_tweet",
      fields: { screenshot: { path: join(workDir, "source (1).png") }, second: { path: join(workDir, "source (1).png") }, headline: "logo.png", highlight: ["0 0.1 1 0.2"] },
    });
    expect(r.isError).toBeFalsy();
    const files = form!.getAll("asset") as File[];
    expect(files.map(f => f.name)).toEqual([expect.stringMatching(/^picture-[0-9a-f]{8}\/source-1-\.png$/)]);
    expect(await files[0]!.text()).toBe("PNG");
    expect(JSON.parse(String(form!.get("options"))).fields).toEqual({ screenshot: files[0]!.name, second: files[0]!.name, headline: "logo.png", highlight: ["0 0.1 1 0.2"] });
    form = undefined;
    const missing = await call(c, "graphic_render", {
      styleGuideId: "sg_ff", graphicId: "gfx_ff_rail_tweet", fields: { screenshot: { path: "absent.png" } },
    });
    expect(missing.isError).toBe(true);
    expect(form).toBeUndefined();
  });

  it("pulls a full-native-resolution PNG directly from project media when a field gives {mediaId, t, area}", async () => {
    let form: FormData | undefined;
    let frameQuery: URLSearchParams | undefined;
    routes["GET /projects/prj_1/media/med_scr/frame"] = (_init, url) => {
      frameQuery = url.searchParams;
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), { status: 200, headers: { "Content-Type": "image/png" } });
    };
    routes["POST /projects/prj_1/graphics"] = init => {
      form = init?.body as FormData;
      return renderResult();
    };
    const c = await connect({ fetch: fetcher });
    const r = await call(c, "graphic_render", {
      styleGuideId: "sg_mb", graphicId: "gfx_mb_rail",
      fields: { image: { mediaId: "med_scr", t: 12.5, area: [10, 20, 80, 90] } },
    });
    expect(r.isError).toBeFalsy();
    expect(Object.fromEntries(frameQuery!)).toEqual({ t: "12.5", w: "source", format: "png", area: "10,20,80,90" });
    const files = form!.getAll("asset") as File[];
    expect(files.map(f => f.name)).toEqual([expect.stringMatching(/^picture-[0-9a-f]{8}\/med_scr\.png$/)]);
    expect(JSON.parse(String(form!.get("options"))).fields).toEqual({ image: files[0]!.name });
  });

  it("names a picture by what it shows, so one sent with a revision never takes the name of one the graphic has", async () => {
    routes["GET /projects/prj_1/media/med_scr/frame"] = (_init, url) =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, Number(url.searchParams.get("t"))]), { status: 200, headers: { "Content-Type": "image/png" } });
    const sentNames: string[][] = [];
    routes["POST /projects/prj_1/graphics"] = init => {
      sentNames.push(((init?.body as FormData).getAll("asset") as File[]).map(f => f.name));
      return renderResult();
    };
    const c = await connect({ fetch: fetcher });
    const design = { styleGuideId: "sg_mb", graphicId: "gfx_mb_pair", fields: { before: { mediaId: "med_scr", t: 1 }, after: { mediaId: "med_scr", t: 2 } } };
    await call(c, "graphic_render", design);
    await call(c, "graphic_render", { basedOn: "med_gfx", fields: { after: { mediaId: "med_scr", t: 3 } } });
    await call(c, "graphic_render", design);
    const [first, revision, again] = sentNames;
    expect(first).toHaveLength(2);
    expect(revision).toHaveLength(1);
    expect(first).not.toContain(revision![0]);
    // The engine reuses an identical graphic by its files, names too.
    expect(again).toEqual(first);
  });

  it("bundles local images referenced inside inline script strings for path-based HTML graphics", async () => {
    let form: FormData | undefined;
    routes["POST /projects/prj_1/graphics"] = init => {
      form = init?.body as FormData;
      return renderResult();
    };
    writeFileSync(join(workDir, "shot.png"), "SHOT_PNG");
    writeFileSync(join(workDir, "card.html"), `<!doctype html><script>const slides = [{ img: "shot.png" }, { img: "not-on-disk.png" }];</script>`);
    const c = await connect();
    const r = await call(c, "graphic_render", { path: "card.html", duration: 5 });
    expect(r.isError).toBeFalsy();
    const files = form!.getAll("asset") as File[];
    expect(files.map(f => f.name)).toEqual(["shot.png"]);
    expect(await files[0]!.text()).toBe("SHOT_PNG");
  });

  it("returns a collectible jobId when a graphic render is queued or still drawing and collects it cleanly", async () => {
    routes["POST /projects/prj_1/graphics"] = (_init, url) => {
      expect(Number(url.searchParams.get("wait"))).toBeGreaterThan(0);
      expect(Number(url.searchParams.get("wait"))).toBeLessThanOrEqual(200);
      return new Response(JSON.stringify({ status: "queued", jobId: "grj_slow", queuePosition: 2, elapsedSeconds: 100 }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      });
    };
    routes["GET /projects/prj_1/graphics/jobs/grj_slow"] = (_init, url) => {
      expect(Number(url.searchParams.get("wait"))).toBeGreaterThan(0);
      return renderResult({ name: "Queued card" });
    };

    const c = await connect();
    const pending = await call(c, "graphic_render", { html: "<p>Slow</p>", duration: 25 });
    expect(pending.isError).toBeFalsy();
    expect(firstJson(pending)).toMatchObject({
      status: "queued",
      jobId: "grj_slow",
      queuePosition: 2,
      next: expect.stringContaining("grj_slow"),
    });

    // It would be collected as it was asked for, without the change.
    for (const change of [{ html: "<p>Nope</p>" }, { duration: 4 }, { fields: { headline: "Nope" } }, { name: "Nope" }, { checkTimes: [1] }]) {
      expect(await call(c, "graphic_render", { jobId: "grj_slow", ...change }), JSON.stringify(change)).toMatchObject({ isError: true });
    }
    expect(sentTo("GET /projects/prj_1/graphics/jobs/grj_slow")).toEqual([]);

    const collected = await call(c, "graphic_render", { jobId: "grj_slow" });
    expect(collected.isError).toBeFalsy();
    expect(firstJson(collected)).toMatchObject({ mediaId: "med_gfx", name: "Lower third" });
    expect(images(collected)).toEqual(["SlBFR0E="]);
  });
});

describe("graphic_get", () => {
  const html = '<h1 data-slot="headline">Café</h1>\r\n<style>@font-face{src:url(data:font/woff2;base64,' + "YWFh".repeat(30000) + ")}</style>";

  it("leaves large pages in the engine with exact source available even without file access", async () => {
    const data = { html, files: ["logo.svg"], width: 1920, source: "graphics/med_gfx/index.html" };
    routes["GET /projects/prj_1/graphics/med_gfx"] = () => data;
    const c = await connect({ capabilities: bare });
    const args = { mediaId: "med_gfx" };
    const result = await call(c, "graphic_get", args);
    expect(texts(result)[0]!.length).toBeLessThan(1000);
    expect(firstJson(result)).toMatchObject({ files: data.files, source: data.source, width: 1920, htmlChars: html.length, slots: [{ name: "headline", sample: "Café" }] });
    expect(firstJson(await call(c, "graphic_get", { ...args, includeHtml: true }))).toEqual(data);
  });

  it("copies a single source on demand without sending the embedded font or overwriting a prior copy", async () => {
    routes["GET /projects/prj_1/graphics/med_gfx"] = () => ({ html });
    routes["GET /style-guides/sg_ff"] = () => ({ styleGuide: StyleGuideRecord.parse({
      id: "sg_ff", name: "house", description: "House", instructions: "House.",
      graphics: [{ id: "gfx_title", name: "Title", kind: "graphic", html, editableText: true, duration: 8, width: 1920, height: 1080, hasAlpha: false }],
    }), edits: [] });
    const c = await connect();
    const saved = firstJson(await call(c, "graphic_get", { mediaId: "med_gfx", saveHtml: true }));
    const style = firstJson(await call(c, "style_guide_get", { styleGuideId: "sg_ff", graphicId: "gfx_title", saveHtml: true }));
    for (const item of [saved, style.graphic]) {
      expect(item.html).toBeUndefined();
      expect(readFileSync(item.htmlPath, "utf8")).toBe(html);
    }
    expect(saved.htmlPath).not.toBe(style.graphic.htmlPath);
    expect((await call(c, "style_guide_get", { styleGuideId: "sg_ff", saveHtml: true })).isError).toBe(true);
  });

  it("explains when a graphic has no page to copy", async () => {
    routes["GET /projects/prj_1/graphics/med_gfx"] = () => ({ files: [] });
    routes["GET /style-guides/sg_ff"] = () => ({ styleGuide: StyleGuideRecord.parse({
      id: "sg_ff", name: "house", description: "House", instructions: "House.",
      assets: [{ id: "sga_intro", name: "intro.mov", size: 20000, mime: "video/quicktime" }],
      graphics: [{ id: "gfx_video", name: "Intro", kind: "graphic", assetId: "sga_intro", duration: 8, width: 1920, height: 1080, hasAlpha: false }],
    }), edits: [] });
    const c = await connect();
    for (const result of [
      await call(c, "graphic_get", { mediaId: "med_gfx", saveHtml: true }),
      await call(c, "style_guide_get", { styleGuideId: "sg_ff", graphicId: "gfx_video", saveHtml: true }),
    ]) {
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toContain("no HTML source");
    }
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("returns the graphic as the engine describes it", async () => {
    routes["GET /projects/prj_1/graphics/med_gfx"] = () => ({ html: "<p>x</p>", source: "graphics/med_gfx/index.html", files: ["logo.svg"] });
    const c = await connect();
    expect(firstJson(await call(c, "graphic_get", { mediaId: "med_gfx" }))).toEqual({ html: "<p>x</p>", source: "graphics/med_gfx/index.html", files: ["logo.svg"] });
  });
});

describe("web_search", () => {
  it("returns source links without opening them or writing an artifact", async () => {
    const query = 'site:x.com "first flight"';
    const results = [{ title: "First flight", url: "https://x.com/pilot/status/1234", snippet: "Over the valley" }];
    const route = "POST /projects/prj_1/web-search";
    routes[route] = () => ({ query, results, provider: "DuckDuckGo" });
    const c = await connect();
    expect(firstJson(await call(c, "web_search", { query, limit: 20 }))).toEqual({ query, results, provider: "DuckDuckGo" });
    expect(body(sentTo(route)[0]!)).toEqual({ query, limit: 8 });
    expect((await call(c, "web_search", { query: "  " })).isError).toBe(true);
    expect(sent.filter(request => request.key.includes("/web-"))).toHaveLength(1);
    expect(readdirSync(workDir)).toEqual([]);
  });
});

describe("web_capture", () => {
  const shot = (url: string) => ({
    png: Buffer.from("PNGDATA").toString("base64"), title: "Article", url, text: "Words", width: 1280, height: 2400,
    headings: [{ text: "Title", box: { left: 0.12345, top: 0.0004, right: 0.98765, bottom: 0.11111 } }],
  });

  it("tries the official X embed for just the requested post when its page refuses capture", async () => {
    const c = await connect(), url = "https://x.com/pilot/status/1234567890123456789?s=10";
    const embed = "https://platform.twitter.com/embed/Tweet.html?id=1234567890123456789&theme=dark";
    const route = "POST /projects/prj_1/web-captures";
    routes[route] = init => JSON.parse(String(init?.body)).url === embed ? shot(embed) : new Response(JSON.stringify({
      error: { code: "capture_failed", message: "HTTP 403" },
    }), { status: 502, headers: { "Content-Type": "application/json" } });
    expect(firstJson(await call(c, "web_capture", { url, colorScheme: "dark", width: 480 }))).toMatchObject({ postUrl: url, url: embed });
    expect(body(sentTo(route)[1]!)).toMatchObject({ url: embed, colorScheme: "dark", width: 480 });
    expect((await call(c, "web_capture", { url: url.replace("x.com", "notx.com") })).isError).toBe(true);
    expect(sentTo(route)).toHaveLength(3);
  });

  it("offers linked posts in edits and evidence requests without fetching them", async () => {
    const url = "https://example.com/review";
    const postLinks = ["https://x.com/example/status/1234567890123456789"];
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), postLinks });
    const c = await connect({ task: { ...editTask(), kind: "edit", context: { evidenceOnly: true } } as Task });
    const description = async (client: Client) => (await client.listTools()).tools.find(t => t.name === "web_capture")?.description;
    expect(await description(c)).toContain("postLinks");
    expect(firstJson(await call(c, "web_capture", { url })).postLinks).toEqual(postLinks);
    expect(sentTo("POST /projects/prj_1/web-captures")).toHaveLength(1);
    const editing = await connect();
    expect(await description(editing)).toContain("postLinks");
    expect(firstJson(await call(editing, "web_capture", { url })).postLinks).toEqual(postLinks);
    expect(sent.filter(request => request.key.includes("/web-"))).toHaveLength(2);
  });

  it("says when the picture was taken while something was still loading, and nothing otherwise", async () => {
    const url = "https://example.com/slow";
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), stillLoading: true });
    const c = await connect();
    expect(firstJson(await call(c, "web_capture", { url })).stillLoading).toContain("was still loading");
    routes["POST /projects/prj_1/web-captures"] = () => shot(url);
    expect(firstJson(await call(c, "web_capture", { url }))).not.toHaveProperty("stillLoading");
  });

  it("says when the picture was taken while something was still moving, and nothing otherwise", async () => {
    const url = "https://example.com/chart";
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), stillMoving: true });
    const c = await connect();
    expect(firstJson(await call(c, "web_capture", { url })).stillMoving).toContain("still moving");
    routes["POST /projects/prj_1/web-captures"] = () => shot(url);
    expect(firstJson(await call(c, "web_capture", { url }))).not.toHaveProperty("stillMoving");
  });

  it("says first that a picture is empty, and where pictures on the page never came", async () => {
    const url = "https://example.com/post", box = { left: 0.03, top: 0.02, right: 0.12, bottom: 0.05 };
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), blank: true });
    const c = await connect();
    const empty = firstJson(await call(c, "web_capture", { url }));
    expect(Object.keys(empty)[0]).toBe("blank");
    expect(empty).not.toHaveProperty("missingPictures");
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), missingPictures: [box] });
    const faceless = firstJson(await call(c, "web_capture", { url }));
    expect(faceless).not.toHaveProperty("blank");
    expect(faceless.missingPictures.boxes).toEqual([box]);
  });

  it("puts flat colour and unfinished image warnings before the path and never writes a failed capture", async () => {
    const c = await connect();
    const url = "https://example.com/sparse";
    const box = { left: 0.25, top: 0.1, right: 0.375, bottom: 0.3 };
    const path = "current.png";
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), uniform: true, missingPictures: [box] });
    const plain = await call(c, "web_capture", { url, path });
    expect(plain.isError).toBeFalsy();
    const out = firstJson(plain);
    expect(Object.keys(out).slice(0, 3)).toEqual(["warning", "missingPictures", "path"]);
    expect(out.warning).toContain("same colour");
    expect(out.missingPictures.boxes).toEqual([box]);
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), png: "" });
    expect((await call(c, "web_capture", { url, path })).isError).toBe(true);
    routes["POST /projects/prj_1/web-captures"] = () => new Response(JSON.stringify({
      error: { code: "capture_failed", message: "The page stayed blank after waiting and opening it twice." },
    }), { status: 502, headers: { "Content-Type": "application/json" } });
    const empty = await call(c, "web_capture", { url, path });
    expect(empty.isError).toBe(true);
    expect(texts(empty)[0]).toContain("stayed blank");
    expect(readFileSync(out.path, "utf8")).toBe("PNGDATA");
  });

  it("keeps a small search result and reports a missing provider", async () => {
    const c = await connect();
    routes["POST /projects/prj_1/web-images/search"] = () => ({
      query: "mark", unavailable: ["wikipedia"], results: [{ index: 1, sizeWarning: "48×48", title: "Mark" }],
    });
    expect(firstJson(await call(c, "web_image", { query: "mark" }))).toMatchObject({
      unavailable: ["wikipedia"], results: [{ sizeWarning: "48×48" }],
    });
  });

  it("does not write partial image, sound or video downloads or claim metadata is a clip", async () => {
    const c = await connect();
    const url = "https://example.com/asset";
    const incomplete = () => ({ url, size: 12, data: Buffer.from("part").toString("base64") });
    routes["POST /projects/prj_1/web-images/download"] = incomplete;
    routes["POST /projects/prj_1/web-sounds"] = incomplete;
    for (const tool of ["web_image", "web_sound"]) expect((await call(c, tool, { url })).isError).toBe(true);
    const clip = () => call(c, "web_video", { url, from: 1, to: 2 });
    routes["POST /projects/prj_1/web-videos"] = () => ({ video: { url } });
    expect((await clip()).isError).toBe(true);
    routes["POST /projects/prj_1/web-videos"] = () => ({ video: { url }, part: { id: "clip", size: 12 } });
    routes["GET /projects/prj_1/web-videos/clip"] = () => new Response("part");
    expect((await clip()).isError).toBe(true);
    expect(readdirSync(workDir)).toEqual([]);
  });

  it("saves the picture under a name from the page's host and rounds heading boxes", async () => {
    routes["POST /projects/prj_1/web-captures"] = () => shot("https://www.example.com/post");
    const c = await connect();
    const r = await call(c, "web_capture", { url: "https://example.com/post", fullPage: true });
    const out = firstJson(r);
    expect(out.path).toMatch(/capture-example\.com-\d+\.png$/);
    expect(readFileSync(out.path, "utf8")).toBe("PNGDATA");
    expect(out.postLinks).toBeUndefined();
    expect(out.headings).toEqual([{ text: "Title", box: { left: 0.123, top: 0, right: 0.988, bottom: 0.111 } }]);
    expect(out).toMatchObject({ width: 1280, height: 2400, title: "Article", text: "Words" });
    expect(body(sentTo("POST /projects/prj_1/web-captures")[0]!)).toEqual({ url: "https://example.com/post", fullPage: true });
  });

  it("asks for an 8K picture with scale and says how sharp it was drawn", async () => {
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot("https://example.com/"), width: 7680, height: 4320, scale: 4 });
    const c = await connect();
    const out = firstJson(await call(c, "web_capture", { url: "https://example.com/", width: 1920, height: 1080, scale: 4 }));
    expect(out).toMatchObject({ width: 7680, height: 4320, scale: 4 });
    expect(body(sentTo("POST /projects/prj_1/web-captures")[0]!)).toEqual({ url: "https://example.com/", width: 1920, height: 1080, scale: 4 });
    expect((await call(c, "web_capture", { url: "https://example.com/", scale: 8 })).isError).toBe(true);
  });

  it("passes the chosen phrases and gives back precise line boxes without selecting a quote or a crop", async () => {
    const locate = ["the original wording", "not here"];
    const quotes = [{ text: locate[0], matches: [[{ left: 0.1, top: 0.12345, right: 0.6, bottom: 0.12555 }]], edges: [0.1227, 0.1263] }, { text: locate[1], matches: [] }];
    const url = "https://example.com/post";
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot(url), quotes });
    const c = await connect();
    const out = firstJson(await call(c, "web_capture", { url, locate }));
    expect(body(sentTo("POST /projects/prj_1/web-captures")[0]!)).toEqual({ url, locate });
    expect(out.quotes).toEqual(quotes);
    expect((await call(c, "web_capture", { url, locate: ["  "] })).isError).toBe(true);
    expect((await call(c, "web_capture", { url, locate: Array(9).fill("word") })).isError).toBe(true);
  });

  it("uses the path asked for, and a plain name when the address can't be read", async () => {
    routes["POST /projects/prj_1/web-captures"] = () => shot("not a url");
    const c = await connect();
    expect(firstJson(await call(c, "web_capture", { url: "x", path: "shots/mine.png" })).path).toBe(join(workDir, "shots", "mine.png"));
    expect(firstJson(await call(c, "web_capture", { url: "x" })).path).toMatch(/capture-page-\d+\.png$/);
  });

  it("warns when a wide desktop article capture would shrink text too small beside the speaker, and stays quiet at narrow article width", async () => {
    const url = "https://example.com/article";
    routes["POST /projects/prj_1/web-captures"] = (init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { width?: number };
      const w = parsed.width ?? 1920;
      const col = Math.min(w - 40, 960);
      return { ...shot(url), cssWidth: w, scale: 4, typography: { headingFontPx: 36, bodyFontPx: 16, contentWidth: col } };
    };
    const c = await connect();
    const wide = firstJson(await call(c, "web_capture", { url }));
    expect(wide.cssWidth).toBe(1920);
    expect(wide.typography).toEqual({ headingFontPx: 36, bodyFontPx: 16, contentWidth: 960 });
    // What it measured, and no advice on how to capture or show it: that is a skill's to say.
    expect(wide.readabilityNote).toMatch(/^Captured at 1920px CSS width \(headline 36px, body 16px .* in a card about 780px wide\.$/);
    const narrow = firstJson(await call(c, "web_capture", { url, width: 520 }));
    expect(narrow.cssWidth).toBe(520);
    expect(narrow.readabilityNote).toBeUndefined();

    // Even at narrow width, warn if the site has tiny body type or refused to reflow (scrollWidth > cssWidth).
    routes["POST /projects/prj_1/web-captures"] = () => ({
      ...shot(url), cssWidth: 520, scale: 4, typography: { headingFontPx: 20, bodyFontPx: 12, contentWidth: 960, scrollWidth: 1024 },
    });
    const fixedDesktop = firstJson(await call(c, "web_capture", { url, width: 520 }));
    expect(fixedDesktop.readabilityNote).toMatch(/in a card about 780px wide\.$/);
  });

  it("passes colorScheme through to web-captures and rejects unknown schemes", async () => {
    routes["POST /projects/prj_1/web-captures"] = () => shot("https://example.com/post");
    const c = await connect();
    await call(c, "web_capture", { url: "https://example.com/post", colorScheme: "light" });
    expect(body(sentTo("POST /projects/prj_1/web-captures")[0]!)).toEqual({ url: "https://example.com/post", colorScheme: "light" });
    await call(c, "web_capture", { url: "https://example.com/post", colorScheme: "dark" });
    expect(body(sentTo("POST /projects/prj_1/web-captures")[1]!)).toEqual({ url: "https://example.com/post", colorScheme: "dark" });
    expect((await call(c, "web_capture", { url: "https://example.com/post", colorScheme: "sepia" })).isError).toBe(true);
    // A site with one look draws it whatever was asked for, and the picture isn't in the answer to see that.
    routes["POST /projects/prj_1/web-captures"] = () => ({ ...shot("https://example.com/post"), background: "dark" });
    const ignored = firstJson(await call(c, "web_capture", { url: "https://example.com/post", colorScheme: "light" }));
    expect(ignored).toMatchObject({ background: "dark", backgroundNote: expect.stringContaining("drew itself dark though light was asked for") });
    expect(firstJson(await call(c, "web_capture", { url: "https://example.com/post", colorScheme: "dark" }))).not.toHaveProperty("backgroundNote");
  });

  it("is not offered to a harness without a shell", async () => {
    const c = await connect({ capabilities: bare });
    const names = await tools(c);
    expect(names).not.toContain("web_capture");
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("web_video");
  });
});

describe("web_video", () => {
  it("distinguishes an empty YouTube search from an outage and points to web search in both cases", async () => {
    const c = await connect();
    const route = "POST /projects/prj_1/web-videos/search";
    const query = "first flight";
    routes[route] = () => ({ query, results: [] });
    expect(firstJson(await call(c, "web_video", { query }))).toMatchObject({ results: [], note: expect.stringMatching(/YouTube.*web_search/) });
    routes[route] = () => new Response(JSON.stringify({ error: { code: "video_failed", message: "Site refused" } }),
      { status: 502, headers: { "Content-Type": "application/json" } });
    const failed = await call(c, "web_video", { query });
    expect(failed.isError).toBe(true);
    expect(texts(failed).join(" ")).toMatch(/Site refused[\s\S]*web_search/);
  });

  const video = { url: "https://www.youtube.com/watch?v=abc", title: "Talk", channel: "Chan", duration: 600, license: "cc-by" };

  it("describes a video and its captions when no part is asked for", async () => {
    routes["POST /projects/prj_1/web-videos"] = () => ({ video, captions: { language: "en", automatic: true, text: "0 hello\n2 world", next: 120 } });
    const c = await connect();
    const r = await call(c, "web_video", { url: video.url, captionsFrom: 0 });
    expect(texts(r)).toEqual([
      JSON.stringify({ ...video, captions: { language: "en", automatic: true, captionsNext: 120 } }),
      "0 hello\n2 world",
    ]);
  });

  it("says so when the video has no captions", async () => {
    routes["POST /projects/prj_1/web-videos"] = () => ({ video });
    const c = await connect();
    const r = await call(c, "web_video", { url: video.url });
    expect(texts(r)).toEqual([JSON.stringify({ ...video, captions: "This video has no captions." })]);
  });

  it("distinguishes an unavailable caption file from a video with no captions", async () => {
    const warning = "The site listed captions but returned no readable lines.";
    routes["POST /projects/prj_1/web-videos"] = () => ({ video, captions: { language: "en", automatic: true, text: "", warning } });
    const c = await connect();
    expect(firstJson(await call(c, "web_video", { url: video.url })).captions).toMatchObject({ warning });
  });

  it("keeps captions' last page without a next marker and without an empty text block", async () => {
    routes["POST /projects/prj_1/web-videos"] = () => ({ video, captions: { language: "de", automatic: false, text: "" } });
    const c = await connect();
    const r = await call(c, "web_video", { url: video.url });
    expect(texts(r)).toEqual([JSON.stringify({ ...video, captions: { language: "de", automatic: false } })]);
  });

  it("downloads the part asked for with its poster and says where it came from", async () => {
    routes["POST /projects/prj_1/web-videos"] = () => ({
      video, part: { id: "part 1", from: 10, to: 20, duration: 10, width: 1920, height: 1080, size: 8, poster: Buffer.from("JPG").toString("base64") },
    });
    routes["GET /projects/prj_1/web-videos/part%201"] = () => new Response(Buffer.from("MP4BYTES"), { status: 200, headers: { "Content-Type": "application/octet-stream" } });
    const c = await connect();
    const out = firstJson(await call(c, "web_video", { url: video.url, from: 10, to: 20 }));
    expect(out.path).toMatch(/video-youtube\.com-\d+\.mp4$/);
    expect(readFileSync(out.path, "utf8")).toBe("MP4BYTES");
    expect(out.picture).toBe(out.path.replace(/\.mp4$/, ".jpg"));
    expect(readFileSync(out.picture, "utf8")).toBe("JPG");
    expect(out).toMatchObject({
      from: 10, to: 20, duration: 10, width: 1920, height: 1080, title: "Talk", channel: "Chan", license: "cc-by",
      source: { url: video.url, capture: out.picture, clip: { start: 10, end: 20 } },
    });
  });

  it("saves a part without a poster at the path asked for, named plainly when the address can't be read", async () => {
    routes["POST /projects/prj_1/web-videos"] = () => ({ video: { ...video, url: "::" }, part: { id: "p2", from: 0, to: 5, duration: 5, size: 3 } });
    routes["GET /projects/prj_1/web-videos/p2"] = () => new Response(Buffer.from("MP4"), { status: 200, headers: { "Content-Type": "application/octet-stream" } });
    const c = await connect();
    const out = firstJson(await call(c, "web_video", { url: "x", from: 0, to: 5 }));
    expect(out.path).toMatch(/video-web-\d+\.mp4$/);
    expect(out.picture).toBeUndefined();
    expect(out.warning).toContain("preview picture");
    expect(out.source).toEqual({ url: "::", clip: { start: 0, end: 5 } });
    expect(readdirSync(workDir).filter(n => n.endsWith(".jpg"))).toEqual([]);
  });
});

describe("style_guide_save", () => {
  it("needs the guide's text or an attachment", async () => {
    const c = await connect();
    const r = await call(c, "style_guide_save", { name: "Brand", text: "   " });
    expect(r.isError).toBe(true);
    expect(texts(r)).toEqual(["Give the guide's text or the attachment it is in."]);
    expect(sentTo("PUT /projects/prj_1/style-guide")).toEqual([]);
  });

  it("saves pasted text as the project's guide", async () => {
    routes["PUT /projects/prj_1/style-guide"] = init => ({ styleGuide: { name: "Brand", ...JSON.parse(String(init?.body)) } });
    const c = await connect();
    const r = await call(c, "style_guide_save", { name: "Brand", text: "Use cream." });
    expect(firstJson(r)).toEqual({ name: "Brand", text: "Use cream." });
  });

  it("uploads a file from the task folder as an attachment and saves the guide from it", async () => {
    writeFileSync(join(workDir, "guide.md"), "# Guide");
    let uploaded: File | undefined;
    routes["POST /projects/prj_1/attachments"] = init => { uploaded = (init?.body as FormData).get("file") as File; return { attachment: { id: "att_9", name: "guide.md", size: 7 } }; };
    routes["PUT /projects/prj_1/style-guide"] = () => ({ styleGuide: { name: "Guide" } });
    const c = await connect();
    const r = await call(c, "style_guide_save", { name: "Guide", path: "guide.md" });
    expect(r.isError).toBeFalsy();
    expect(uploaded!.name).toBe("guide.md");
    expect(await uploaded!.text()).toBe("# Guide");
    expect(body(sentTo("PUT /projects/prj_1/style-guide")[0]!)).toEqual({ name: "Guide", attachmentId: "att_9" });
  });
});

describe("style_guide_get and style_guide_sound_import", () => {
  const guide = StyleGuideRecord.parse({
    id: "sg_plain", name: "plain-look", description: "No color look", instructions: "Plain.",
    sounds: [{ id: "sfx_1", name: "Pop", source: "builtin", builtInId: "subtle-pop", volumeDb: 0 }],
  });

  it("reads one guide by id with the starter sounds, without waveform data", async () => {
    routes["GET /style-guides/sg_plain"] = () => ({ styleGuide: guide, edits: [] });
    const c = await connect();
    const out = firstJson(await call(c, "style_guide_get", { styleGuideId: "sg_plain" }));
    expect(out.styleGuide).toMatchObject({ id: "sg_plain", name: "plain-look", sounds: [{ id: "sfx_1", volume: 1 }] });
    expect(out.styleGuide.colorLook).toBeUndefined();
    expect(out.builtInSounds.length).toBeGreaterThan(0);
    expect(out.builtInSounds.every((s: Record<string, unknown>) => !("waveform" in s))).toBe(true);
  });

  it("says when no guide has the name asked for", async () => {
    routes["GET /style-guides"] = () => ({ styleGuides: [guide] });
    const c = await connect();
    const r = await call(c, "style_guide_get", { name: "@@Missing-Look" });
    expect(r.isError).toBe(true);
    expect(texts(r)).toEqual([`No style guide named "@missing-look" was found.`]);
  });

  it("refuses a sound import that names neither a built-in nor a guide's sound or file", async () => {
    const c = await connect();
    const r = await call(c, "style_guide_sound_import", { styleGuideId: "sg_plain" });
    expect(r.isError).toBe(true);
    expect(texts(r)).toEqual(["Provide builtInId, or styleGuideId with soundId or assetId."]);
    expect(sentTo("POST /projects/prj_1/media/from-style-sound")).toEqual([]);
  });

  it("falls back to the media's duration when the engine doesn't give the sound's own", async () => {
    routes["POST /projects/prj_1/media/from-style-sound"] = () => ({
      media: { id: "med_a", duration: 1.5 }, name: "Custom", volumeDb: -10, volume: 0.316, usageRule: "",
    });
    const c = await connect();
    const out = firstJson(await call(c, "style_guide_sound_import", { styleGuideId: "sg_plain", assetId: "sga_a" }));
    expect(out).toEqual({ mediaId: "med_a", name: "Custom", duration: 1.5, volumeDb: -10, volume: 0.316, usageRule: "" });
  });
});

describe("attachment_read", () => {
  const doc = { name: "brand.pdf", path: "/x/brand.pdf", size: 10, mime: "application/pdf", text: "Brand words", pageCount: 3,
    pages: [{ page: 1, jpeg: "P1" }, { page: 2, jpeg: "P2" }], image: { mime: "image/png", data: "IMG" } };

  it("needs exactly one thing to read", async () => {
    const c = await connect();
    for (const args of [{}, { attachmentId: "att_1", styleGuide: true }, { assetId: "sga_1" }]) {
      const r = await call(c, "attachment_read", args);
      expect(r.isError).toBe(true);
      expect(texts(r)).toEqual(["Name an attachmentId, styleGuide, or styleGuideId + assetId."]);
    }
  });

  it("returns an attachment's text, picture and page pictures to a harness that sees images", async () => {
    routes["POST /projects/prj_1/documents/read"] = () => doc;
    const c = await connect();
    const r = await call(c, "attachment_read", { attachmentId: "att_1", pages: [1, 2] });
    expect(body(sentTo("POST /projects/prj_1/documents/read")[0]!)).toEqual({ attachmentId: "att_1", pages: [1, 2] });
    expect(texts(r)).toEqual([
      JSON.stringify({ name: "brand.pdf", path: "/x/brand.pdf", size: 10, mime: "application/pdf", pageCount: 3, pagesShown: [1, 2] }),
      "Brand words",
    ]);
    expect(r.content.filter(c => c.type === "image")).toEqual([
      { type: "image", mimeType: "image/png", data: "IMG" },
      { type: "image", mimeType: "image/jpeg", data: "P1" },
      { type: "image", mimeType: "image/jpeg", data: "P2" },
    ]);
  });

  it("asks for no pages and returns no pictures to a harness that can't see them", async () => {
    routes["POST /projects/prj_1/documents/read"] = () => doc;
    const c = await connect({ capabilities: bare });
    const r = await call(c, "attachment_read", { styleGuide: true, pages: [1] });
    expect(body(sentTo("POST /projects/prj_1/documents/read")[0]!)).toEqual({ styleGuide: true, pages: [] });
    expect(firstJson(r).pagesShown).toBeUndefined();
    expect(images(r)).toEqual([]);
  });

  it("reads a library style guide's file by id, or the editing guide's file by asset id alone", async () => {
    routes["POST /style-guides/sg_other/assets/sga_1/read"] = () => ({ name: "rules.md", path: "/x/rules.md", size: 5, text: "Rules" });
    routes["POST /style-guides/sg_studio/assets/sga_2/read"] = () => ({ name: "logo.png", path: "/x/logo.png", size: 5, image: { mime: "image/png", data: "LOGO" } });
    const c = await connect({ task: editTask(), taskId: "tsk_sg" });
    const one = await call(c, "attachment_read", { styleGuideId: "sg_other", assetId: "sga_1" });
    expect(texts(one)).toEqual([JSON.stringify({ name: "rules.md", path: "/x/rules.md", size: 5 }), "Rules"]);
    expect(body(sentTo("POST /style-guides/sg_other/assets/sga_1/read")[0]!)).toEqual({});
    const two = await call(c, "attachment_read", { assetId: "sga_2", pages: [2] });
    expect(images(two)).toEqual(["LOGO"]);
    expect(body(sentTo("POST /style-guides/sg_studio/assets/sga_2/read")[0]!)).toEqual({ pages: [2] });
  });

  it("asks a style guide's file for no pages when the harness can't see pictures", async () => {
    routes["POST /style-guides/sg_other/assets/sga_1/read"] = () => ({ name: "deck.pdf", path: "/x/deck.pdf", size: 5, pages: [{ page: 1, jpeg: "P" }] });
    const c = await connect({ capabilities: bare });
    const r = await call(c, "attachment_read", { styleGuideId: "sg_other", assetId: "sga_1", pages: [1] });
    expect(body(sentTo("POST /style-guides/sg_other/assets/sga_1/read")[0]!)).toEqual({ pages: [] });
    expect(texts(r)).toEqual([JSON.stringify({ name: "deck.pdf", path: "/x/deck.pdf", size: 5 })]);
  });
});

describe("style guide authoring tools", () => {
  it("are offered only to the running style_guide_edit task the session was launched for", async () => {
    const authoring = ["style_guide_update", "style_guide_preview_render", "style_guide_preview_get", "style_guide_preview_backdrop"];
    const has = async (ctx: Partial<ScarletMcpContext>) => {
      const names = await tools(await connect(ctx));
      return authoring.filter(n => names.includes(n));
    };
    expect(await has({ task: editTask(), taskId: "tsk_sg" })).toEqual(authoring);
    expect(await has({ task: editTask({ agent: "codex" }), taskId: "tsk_sg" })).toEqual([]);
    expect(await has({ task: editTask({ state: "queued" }), taskId: "tsk_sg" })).toEqual([]);
    expect(await has({ task: editTask(), taskId: "tsk_other" })).toEqual([]);
    expect(await has({ task: editTask(), taskId: "tsk_sg", agent: undefined })).toEqual(authoring);
    expect(await has({})).toEqual([]);
  });

  it("refuses an update with nothing in it", async () => {
    const c = await connect({ task: editTask(), taskId: "tsk_sg" });
    const r = await call(c, "style_guide_update", {});
    expect(r.isError).toBe(true);
    expect(texts(r)[0]).toContain("Provide at least one field to update");
    expect(sentTo("POST /projects/prj_1/tasks/tsk_sg/style-guide-edit")).toEqual([]);
  });

  it("saves a description, caption style and cleared color look, and reports the guide's caption style back", async () => {
    routes["POST /projects/prj_1/tasks/tsk_sg/style-guide-edit"] = init => {
      const b = JSON.parse(String(init?.body));
      return { styleGuide: StyleGuideRecord.parse({ id: "sg_studio", name: "studio-look", description: b.description, captionStyle: b.captionStyle }) };
    };
    const c = await connect({ task: editTask(), taskId: "tsk_sg" });
    const r = await call(c, "style_guide_update", {
      description: "Warm cream",
      instructions: "Use cream.",
      captionStyle: { fontFamily: "Inter", uppercase: true },
      sounds: [],
      colorLook: null,
    });
    expect(body(sentTo("POST /projects/prj_1/tasks/tsk_sg/style-guide-edit")[0]!)).toEqual({
      styleGuideId: "sg_studio", hostId: "host_1", description: "Warm cream", instructions: "Use cream.",
      captionStyle: { fontFamily: "Inter", uppercase: true }, sounds: [], colorLook: null,
    });
    expect(firstJson(r)).toEqual({
      styleGuideId: "sg_studio", name: "studio-look", description: "Warm cream",
      captionStyle: { fontFamily: "Inter", uppercase: true }, transitionsCount: 0, graphicsCount: 0, soundsCount: 0, hasColorLook: false,
    });
  });

  it("renders a preview and shows its picture, or says a missing font left the old preview", async () => {
    let reply: Record<string, unknown> = {
      styleGuide: StyleGuideRecord.parse({ id: "sg_studio", name: "studio-look", preview: { updatedAt: "2026-11-26T10:00:00.000Z", width: 1920, height: 1080 } }),
      missingFonts: [], problems: ["Slow font"], width: 1920, height: 1080, jpeg: "PREVIEW",
    };
    routes["POST /style-guides/sg_studio/preview"] = () => reply;
    const c = await connect({ task: editTask(), taskId: "tsk_sg" });
    const ok = await call(c, "style_guide_preview_render", { html: "<p>x</p>", width: 1920, height: 1080, at: 1 });
    expect(firstJson(ok)).toEqual({ saved: true, width: 1920, height: 1080, updatedAt: "2026-11-26T10:00:00.000Z", problems: ["Slow font"] });
    expect(images(ok)).toEqual(["PREVIEW"]);
    expect(body(sentTo("POST /style-guides/sg_studio/preview")[0]!)).toEqual({ html: "<p>x</p>", width: 1920, height: 1080, at: 1 });

    reply = { missingFonts: [{ family: "Brand", sample: "Aa" }], installedFonts: ["Inter"], problems: [], width: 1920, height: 1080 };
    const missing = firstJson(await call(c, "style_guide_preview_render", { html: "<p>x</p>" }));
    expect(missing).toMatchObject({ saved: false, missingFonts: [{ family: "Brand", sample: "Aa" }], installedFonts: ["Inter"] });
    expect(missing.next).toContain("Preview not updated.");
    expect(missing.updatedAt).toBeUndefined();

    reply = { missingFonts: [{ family: "Brand", sample: "Aa" }], problems: [], width: 1920, height: 1080 };
    expect(firstJson(await call(c, "style_guide_preview_render", { html: "<p>x</p>" })).installedFonts).toBeUndefined();
  });

  it("keeps preview pictures from a harness that can't see them", async () => {
    routes["POST /style-guides/sg_studio/preview"] = () => ({ missingFonts: [], problems: [], width: 640, height: 360, jpeg: "PREVIEW" });
    routes["GET /style-guides/sg_studio/preview/source"] = () => ({ html: "<p>sheet</p>", width: 640, height: 360, updatedAt: "2026-11-26T10:00:00.000Z", jpeg: "SRC" });
    const c = await connect({ task: editTask(), taskId: "tsk_sg", capabilities: bare });
    expect(images(await call(c, "style_guide_preview_render", { html: "<p>x</p>" }))).toEqual([]);
    expect(images(await call(c, "style_guide_preview_get"))).toEqual([]);
  });

  it("reads the current preview's page with its picture", async () => {
    routes["GET /style-guides/sg_studio/preview/source"] = () => ({ html: "<p>sheet</p>", width: 640, height: 360, updatedAt: "2026-11-26T10:00:00.000Z", jpeg: "SRC" });
    const c = await connect({ task: editTask(), taskId: "tsk_sg" });
    const r = await call(c, "style_guide_preview_get");
    expect(texts(r)).toEqual([JSON.stringify({ width: 640, height: 360, updatedAt: "2026-11-26T10:00:00.000Z" }), "<p>sheet</p>"]);
    expect(images(r)).toEqual(["SRC"]);
  });

  it("lists existing project videos and sets or clears the design preview background", async () => {
    routes["GET /style-guides/preview-sources"] = () => ({
      projects: [{
        projectId: "prj_recent",
        projectName: "Recent Interview",
        clips: [{ mediaId: "med_cam", name: "A-cam.mp4", kind: "video", duration: 42, suggestedTime: 8 }],
      }],
    });
    routes["POST /projects/prj_1/tasks/tsk_sg/style-guide-preview-backdrop"] = init => {
      const b = JSON.parse(String(init?.body));
      return {
        styleGuide: StyleGuideRecord.parse({
          id: "sg_studio",
          name: "studio-look",
          ...(b.action === "set" && {
            previewBackdrop: {
              kind: b.mode === "image" ? "image" : "video",
              name: "A-cam.mp4",
              width: 1280,
              height: 720,
              ...(b.mode !== "image" && { duration: 10 }),
              sourceProjectId: b.projectId ?? "prj_recent",
              sourceMediaId: b.mediaId ?? "med_cam",
              sourceTime: b.time ?? 8,
              updatedAt: "2026-12-02T12:00:00.000Z",
            },
          }),
        }),
      };
    };

    const c = await connect({ task: editTask(), taskId: "tsk_sg" });
    const listed = firstJson(await call(c, "style_guide_preview_backdrop", { action: "list_videos" }));
    expect(listed.projects).toHaveLength(1);
    expect(listed.projects[0]).toMatchObject({ projectId: "prj_recent", projectName: "Recent Interview" });

    const setRes = firstJson(await call(c, "style_guide_preview_backdrop", {
      action: "set",
      projectId: "prj_recent",
      mediaId: "med_cam",
      time: 12,
      mode: "video",
    }));
    expect(body(sentTo("POST /projects/prj_1/tasks/tsk_sg/style-guide-preview-backdrop")[0]!)).toEqual({
      styleGuideId: "sg_studio",
      hostId: "host_1",
      action: "set",
      projectId: "prj_recent",
      mediaId: "med_cam",
      time: 12,
      mode: "video",
    });
    expect(setRes.previewBackdrop).toMatchObject({ kind: "video", name: "A-cam.mp4", sourceTime: 12 });

    const cleared = firstJson(await call(c, "style_guide_preview_backdrop", { action: "clear" }));
    expect(cleared.previewBackdrop).toBeNull();
  });
});
