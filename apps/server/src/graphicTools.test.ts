import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { agentCapabilities, ScarletClient, type AgentCapabilities, type Task } from "@scarlet/shared";
import { createScarletMcpServer } from "@scarlet/mcp";
import { embedCaptureMeta, embedMediaMeta, findChrome, hasChrome, renderGraphicStill, resolveFfmpeg, runCapture } from "@scarlet/render";
import * as machine from "./services/machine.js";
import * as screenText from "./services/screenText.js";
import * as stillText from "./services/stillText.js";
import { accessToken } from "./auth.js";
import { createApp, type ScarletApp } from "./app.js";

let dir: string, workspace: ScarletApp, api: ScarletClient, projectId: string;
const sessions: Client[] = [];

async function session(capabilities: AgentCapabilities, task?: Task, workDir?: string) {
  const server = createScarletMcpServer(api, { projectId, workDir, author: { type: "agent", name: "Fixture", model: "opus" }, capabilities, task, taskId: task?.id });
  const client = new Client({ name: "graphic-tools-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  sessions.push(client);
  return async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as CallToolResult;
}
const textOf = (r: CallToolResult) => (r.content[0] as { text: string }).text;
const images = (r: CallToolResult) => r.content.filter(c => c.type === "image");

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-graphic-tools-"));
  workspace = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: hasChrome() ? { SCARLET_CHROME: findChrome() } : {}, log: () => {} });
  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(workspace.app.request(input, init));
  api = new ScarletClient({ baseUrl: "https://fixture.test", token: accessToken(workspace.ctx), fetch });
  projectId = (await api.createProject({ name: "Graphics", settings: { width: 320, height: 180, fps: 10, aspect: "custom" } })).project.id;
});

afterAll(async () => {
  vi.restoreAllMocks();
  for (const s of sessions) await s.close();
  await workspace?.ctx.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  // Isolate check-picture rendering from the host's live memory pressure (and restore after tests calling restoreAllMocks).
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
});

describe("the style guide and attachments", () => {
  it("saves pasted text as the project's guide and reads an attached file back", async () => {
    const call = await session(agentCapabilities("claude"));
    const saved = await call("style_guide_save", { name: "House style", text: "Lower thirds bottom left, Helvetica, white on red." });
    expect(saved.isError).toBeFalsy();
    expect((await api.project(projectId)).project.styleGuide).toMatchObject({ name: "House style" });
    expect(textOf(await call("attachment_read", { styleGuide: true }))).toContain("\"name\":\"House style\"");

    const form = new FormData();
    form.append("file", new Blob(["Accent: #E11D48"]), "colors.txt");
    const { attachment } = await api.post<{ attachment: { id: string } }>(`/projects/${projectId}/attachments`, form);
    const read = await call("attachment_read", { attachmentId: attachment.id });
    expect((read.content[1] as { text: string }).text).toBe("Accent: #E11D48");
    expect((await call("attachment_read", {})).isError).toBe(true);
  });

  it("keeps what several requests add to one library style at the same moment", async () => {
    const { styleGuide } = await api.createStyleGuide({ name: "house-look", instructions: "Keep titles small." });
    const add = async (request: number) => {
      const call = await session(agentCapabilities("claude"));
      return () => call("style_guide_manage", { action: "update", styleGuideId: "@house-look", addInstructions: `Rule from request ${request}.`,
        transitions: [{ id: `tr_${request}`, name: "Swipe", type: "wipe", duration: 0.35, direction: "right", usageRule: "", isDefault: false }] });
    };
    const requests = await Promise.all([1, 2, 3].map(add));
    for (const saved of await Promise.all(requests.map(send => send()))) expect(saved.isError, textOf(saved)).toBeFalsy();
    const kept = (await api.styleGuide(styleGuide.id)).styleGuide;
    expect(kept.transitions.map(t => t.id).sort()).toEqual(["tr_1", "tr_2", "tr_3"]);
    expect(kept.instructions.split("\n\n").sort()).toEqual(["Keep titles small.", "Rule from request 1.", "Rule from request 2.", "Rule from request 3."]);
  });

  it("imports a chat-attached image into project media via asset_add(attachmentId)", async () => {
    const call = await session({ ...agentCapabilities("claude"), files: true });
    // Minimal 1x1 PNG so ffprobe/ingest treats it as a real image.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
      "base64",
    );
    const form = new FormData();
    form.append("file", new Blob([png], { type: "image/png" }), "logo.png");
    const { attachment } = await api.post<{ attachment: { id: string } }>(`/projects/${projectId}/attachments`, form);

    const added = await call("asset_add", { attachmentId: attachment.id, kind: "image" });
    expect(added.isError, textOf(added)).toBeFalsy();
    const media = JSON.parse(textOf(added));
    expect(media).toMatchObject({ id: expect.stringMatching(/^med_/), name: "logo.png", kind: "image" });

    const both = await call("asset_add", { path: "a.png", attachmentId: attachment.id });
    expect(both.isError).toBe(true);
  });

  it("says how to add a LUT attached to an earlier request, which can't be read as footage", async () => {
    // This request came without the file, so the tool has no name to go by.
    const call = await session({ ...agentCapabilities("claude"), files: true });
    const form = new FormData();
    form.append("file", new Blob([`LUT_3D_SIZE 2\n${"0.5 0.4 0.3\n".repeat(8)}`]), "Warm.cube");
    const { attachment } = await api.post<{ attachment: { id: string } }>(`/projects/${projectId}/attachments`, form);

    const refused = await call("asset_add", { attachmentId: attachment.id });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("“Warm.cube” is a LUT, not footage. Add it with kind lut.");
    const added = await call("asset_add", { attachmentId: attachment.id, kind: "lut" });
    expect(added.isError, textOf(added)).toBeFalsy();
    expect(JSON.parse(textOf(added)).effect).toMatchObject({ type: "lut", params: { file: expect.stringMatching(/^looks\/Warm-\w+\.cube$/) } });
  });
});

describe.skipIf(!hasChrome())("graphics", () => {
  const PAGE = `<!doctype html><html><body style="margin:0;background:transparent">
    <div style="position:absolute;left:8%;bottom:10%;padding:6px 10px;background:#c81e3c;color:#fff;font:bold 16px Helvetica, Arial, sans-serif;animation:in .3s both">{{Name}}</div>
    <style>@keyframes in{from{opacity:0}}</style></body></html>`;

  it("checks the shared layout, then collects a finished background render after other work", async () => {
    const { task } = await api.createTask(projectId, { kind: "edit", agent: "claude", instruction: "Test this title" });
    const running = workspace.ctx.repos.tasks.put({ ...task, context: { ...task.context, dialogueOperation: "first-cut" }, state: "running", startedAt: new Date().toISOString() });
    const call = await session(agentCapabilities("claude"), running);
    const html = PAGE.replace("{{Name}}", "Sample").replace("<html>", '<html style="width:160px;height:90px">');
    const input = { html, duration: 1, checkTimes: [0.5] };
    const draft = await call("graphic_render", { ...input, previewOnly: true });
    expect(draft.isError, textOf(draft)).toBeFalsy();
    const sample = JSON.parse(textOf(draft));
    expect(sample).toMatchObject({ added: false, previewOnly: true, layout: { rootWidth: 160, rootHeight: 90, pixelWidth: 320 } });
    expect(images(draft)).toHaveLength(1);
    const started = await call("graphic_render", { ...input, width: sample.layout.rootWidth, height: sample.layout.rootHeight, background: true });
    const { jobId } = JSON.parse(textOf(started));
    expect(jobId).toBeTruthy();
    expect((await call("project_get", {})).isError).toBeFalsy();
    const result = await call("graphic_render", { jobId });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(JSON.parse(textOf(result))).toMatchObject({ mediaId: expect.stringMatching(/^med_/), width: 160, height: 90 });
    expect(images(result)).toHaveLength(1);
  });

  it("draws a page, shows it over the picture, reads it back and places it with timeline_propose", async () => {
    const call = await session(agentCapabilities("claude"));
    const drawn = await call("graphic_render", { html: PAGE.replace("{{Name}}", "Daniel"), duration: 1, name: "Daniel" });
    expect(drawn.isError).toBeFalsy();
    const result = JSON.parse(textOf(drawn));
    expect(result).toMatchObject({ mediaId: expect.stringMatching(/^med_/), name: "Daniel.mov", duration: expect.closeTo(1, 1), width: 320, height: 180, fps: 10 });
    expect(result.checks).toHaveLength(3);
    expect(result.checks[0]).not.toHaveProperty("jpeg");
    expect(images(drawn)).toHaveLength(3);
    expect(await readFile(result.source, "utf8")).toContain("Daniel");

    const source = JSON.parse(textOf(await call("graphic_get", { mediaId: result.mediaId })));
    expect(source.html).toContain("Daniel");
    // The project's listing counts what Scarlet drew and lists a drawing no clip plays only when asked.
    expect(JSON.parse(textOf(await call("project_get", {}))).media.some((m: { id: string }) => m.id === result.mediaId)).toBe(false);
    const listed = JSON.parse(textOf(await call("project_get", { drafts: true })));
    expect(JSON.stringify(listed)).toContain(result.mediaId);

    const placed = await call("timeline_propose", { intent: "requested", description: "Lower third for Daniel",
      reason: "Identify Daniel when he first appears on screen.", ops: [
      { op: "addTrack", track: { id: "v9", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v9", clip: { id: "lt1", kind: "media", mediaId: result.mediaId, sourceIn: 0, sourceOut: 1, timelineIn: 0 } },
    ] });
    expect(placed.isError, textOf(placed)).toBeFalsy();

    const stretched = await call("timeline_propose", { intent: "requested", description: "Stretch Daniel lower third",
      reason: "Keep the requested graphic speed and report its effect.", ops: [
      { op: "addTrack", track: { id: "v10", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v10", clip: { id: "lt_slow", kind: "media", mediaId: result.mediaId, sourceIn: 0, sourceOut: 1, timelineIn: 2, speed: 0.7 } },
    ] });
    expect(stretched.isError, textOf(stretched)).toBeFalsy();
    expect(stretched.content).toContainEqual({ type: "text", text: expect.stringContaining("speed 0.7× on a rendered graphic") });

    const lowFps = await call("graphic_render", { html: PAGE.replace("{{Name}}", "Smooth"), duration: 0.5, fps: 2, name: "Stepped" });
    expect(lowFps.isError, textOf(lowFps)).toBeFalsy();
    // Drawn as asked, and said: how smooth it moves is the model's call.
    expect(JSON.parse(textOf(lowFps))).toMatchObject({ fps: 2, problems: ["Drawn at 2 fps, as asked: its motion moves in 2 steps a second, in a video of 10 fps."] });
  });

  it("gives no pictures to a harness that can't see them, and doesn't add a graphic with a missing font", async () => {
    const call = await session({ ...agentCapabilities("claude"), images: false });
    const missing = await call("graphic_render", { html: `<p style="font-family:'Brand Nope';color:#fff">Hi</p>`, duration: 0.5 });
    const result = JSON.parse(textOf(missing));
    expect(result).toMatchObject({ added: false, missingFonts: [{ family: "Brand Nope", sample: "Hi" }], next: expect.stringContaining("A font the editor named: ask them"), installedFonts: expect.arrayContaining([expect.any(String)]) });
    expect(images(missing)).toEqual([]);
  });

  it("keeps a task picture with a saved design after the task folder goes away", async () => {
    const work = await mkdtemp(join(dir, "pictures-"));
    const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="red"/></svg>';
    const file = join(work, "first capture.svg");
    await writeFile(file, picture);
    const { styleGuide } = await api.createStyleGuide({ name: "source-cards", description: "Test cards", instructions: "Show the source." });
    await api.updateStyleGuide(styleGuide.id, { graphics: [{
      id: "gfx_capture", name: "Capture", kind: "graphic", editableText: true, duration: 1, width: 320, height: 180,
      html: '<!doctype html><body style="background:transparent"><img src="{{picture}}"></body>',
    }] });
    const call = await session(agentCapabilities("claude"), undefined, work);
    const result = await call("graphic_render", { styleGuideId: styleGuide.id, graphicId: "gfx_capture", fields: { picture: { path: file } } });
    expect(result.isError, textOf(result)).toBeFalsy();
    const { source, checks } = JSON.parse(textOf(result));
    await rm(work, { recursive: true });
    const src = /<img src="([^"]+)"/.exec(await readFile(source, "utf8"))![1]!;
    expect(await readFile(join(dirname(source), src), "utf8")).toBe(picture);
    expect(checks[0].box).toBeTruthy();
  });

  const RED = [1, 0, 0], GREEN = [0, 1, 0], BLUE = [0, 0, 1];
  /** Draw a plain picture of one colour. */
  const plain = (file: string, color: string) =>
    runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=c=${color}:s=320x360`, "-frames:v", "1", file]);
  /** The colour in the middle of a drawn still's left and right half, each channel rounded to off or on. */
  async function halves(mediaId: string) {
    const file = join(workspace.ctx.paths.media(projectId), workspace.ctx.repos.projects.getMedia(mediaId)!.path);
    return Promise.all([80, 240].map(async x => {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vf", `crop=8:8:${x}:90,scale=1:1:flags=area`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
      return [...stdout].map(channel => Math.round(channel / 255));
    }));
  }
  /** Save a design with a picture on each half, and say how to ask for it. */
  async function pairDesign(name: string) {
    const { styleGuide } = await api.createStyleGuide({ name, instructions: "Two pictures side by side." });
    const slot = (field: string, left: number) => `<img data-slot-src="${field}" src="data:image/svg+xml;utf8,%3Csvg/%3E" style="position:absolute;left:${left}px;top:0;width:160px;height:180px">`;
    await api.updateStyleGuide(styleGuide.id, { graphics: [{
      id: "gfx_pair", name: "Pair", kind: "graphic", editableText: true, usageRule: "", duration: 1, width: 320, height: 180,
      html: `<!doctype html><body style="margin:0;background:#101010">${slot("photo", 0)}${slot("photo2", 160)}</body>`,
    }] });
    return { styleGuideId: styleGuide.id, graphicId: "gfx_pair" };
  }
  /** Attach a file to a request, and say where it is kept. */
  async function attached(file: string, name: string) {
    const form = new FormData();
    form.append("file", new Blob([await readFile(file)]), name);
    const { attachment } = await api.post<{ attachment: { id: string; name: string } }>(`/projects/${projectId}/attachments`, form);
    return join(workspace.ctx.paths.attachments(projectId), attachment.id, attachment.name);
  }

  it("changes only the picture a revision sends, when the other has the same file name", async () => {
    const work = await mkdtemp(join(dir, "pair-"));
    for (const color of ["red", "lime", "blue"]) {
      await mkdir(join(work, color));
      await plain(join(work, color, "shot.png"), color);
    }
    const call = await session(agentCapabilities("claude"), undefined, work);
    const drawn = await call("graphic_render", { ...await pairDesign("before-after"), fields: { photo: { path: "red/shot.png" }, photo2: { path: "lime/shot.png" } } });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    const { mediaId } = JSON.parse(textOf(drawn));
    expect(await halves(mediaId)).toEqual([RED, GREEN]);
    const revised = await call("graphic_render", { basedOn: mediaId, duration: 1, fields: { photo2: { path: "blue/shot.png" } } });
    expect(revised.isError, textOf(revised)).toBeFalsy();
    expect(await halves(JSON.parse(textOf(revised)).mediaId)).toEqual([RED, BLUE]);
    await rm(work, { recursive: true });
  });

  it("shows an attached picture whose name has an apostrophe and an & in a design's slot", async () => {
    const work = await mkdtemp(join(dir, "slot-name-"));
    await plain(join(work, "shot.png"), "red");
    const photo = await attached(join(work, "shot.png"), "Matt's Q&A.png");
    const call = await session(agentCapabilities("claude"));
    const drawn = await call("graphic_render", { ...await pairDesign("names"), fields: { photo, photo2: photo } });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    const card = JSON.parse(textOf(drawn));
    expect(card.problems).toBeUndefined();
    expect(await halves(card.mediaId)).toEqual([RED, RED]);
    // It is held to its own pixels, as every picture in a slot is.
    expect(workspace.ctx.repos.projects.getMedia(card.mediaId)!.graphic!.sourcePictures).toEqual([expect.stringMatching(/^linked\/[0-9a-f]{8}-Matt%27s%20Q%26A\.png$/)]);
    await rm(work, { recursive: true });
  });

  it("shows such a picture on a page that writes its name as HTML, attached or beside the page", async () => {
    const work = await mkdtemp(join(dir, "page-name-"));
    await plain(join(work, "Matt's Q&A.png"), "red");
    await plain(join(work, "blue.png"), "blue");
    const escaped = (path: string) => path.replace("&", "&amp;").replace("'", "&#39;");
    const photo = await attached(join(work, "blue.png"), "Matt's Q&A.png");
    await writeFile(join(work, "card.html"), `<!doctype html><body style="margin:0;background:#101010">
      <a hidden id="f-image" href="Matt&#39;s Q&amp;A.png"></a>
      <img src="Matt&#39;s Q&amp;A.png" style="position:absolute;left:0;top:0;width:160px;height:180px">
      <img src='${escaped(photo)}' style="position:absolute;left:160px;top:0;width:160px;height:180px"></body>`);
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
    const drawn = await call("graphic_render", { path: "card.html", duration: 1 });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    const card = JSON.parse(textOf(drawn));
    expect(card.problems).toBeUndefined();
    expect(await halves(card.mediaId)).toEqual([RED, BLUE]);
    // The page's own capture slot names its picture the same way.
    expect(workspace.ctx.repos.projects.getMedia(card.mediaId)!.graphic!.sourcePictures).toEqual(["Matt's Q&A.png"]);
    await rm(work, { recursive: true });
  });

  it("shows an attached scan and a phone's photo, which Chrome can't read as they are", async () => {
    const work = await mkdtemp(join(dir, "scans-"));
    await plain(join(work, "scan.tif"), "red");
    // FFmpeg can't write HEIC, so the photo is a TIFF under a phone's name: Chrome reads neither.
    await plain(join(work, "blue.tif"), "blue");
    await copyFile(join(work, "blue.tif"), join(work, "IMG_0412.HEIC"));
    const photo = await attached(join(work, "scan.tif"), "scan.tif");
    // A file kept read-only is copied beside the page as one.
    await chmod(photo, 0o444);
    const call = await session(agentCapabilities("claude"), undefined, work);
    const drawn = await call("graphic_render", { ...await pairDesign("scans"), fields: { photo, photo2: { path: "IMG_0412.HEIC" } } });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    expect(await halves(JSON.parse(textOf(drawn)).mediaId)).toEqual([RED, BLUE]);
    expect(images(await call("attachment_read", { attachmentId: basename(dirname(photo)) }))).toHaveLength(1);
    await rm(work, { recursive: true });
  });

  it("names a scan it can't read, and doesn't show the model one flat colour for it", async () => {
    // Both are red on the left and blue on the right. One is kept as JPEG data and one in tiles: FFmpeg can read
    // neither, and draws each as one flat colour without an error.
    const scans = {
      "copier.tif": "SUkqAE4AAAD/2P/AABEIABAAIANSEQBHEQBCEQD/2gAMA1IARwBCAAA/APf6+f6+f6KKK+AKK+/6KKK+/wCivgCiiivgCivv+iiiv//ZDAAAAQMAAQAAACAAAAABAQMAAQAAABAAAAACAQMAAwAAAOQAAAADAQMAAQAAAAcAAAAGAQMAAQAAAAIAAAARAQQAAQAAAAgAAAASAQMAAQAAAAEAAAAVAQMAAQAAAAMAAAAWAQMAAQAAABAAAAAXAQQAAQAAAEYAAAAcAQMAAQAAAAEAAABbAQcAIQEAAOoAAAAAAAAACAAIAAgA/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/2Q==",
      "tiles.tif": "TU0AKgAAACp4nPvPwPB/FI2ikYoAGAD/AXicY2D4zzCKRtFIRQAZ4v8BAAwBAAADAAAAAQAgAAABAQADAAAAAQAQAAABAgADAAAAAwAAAMABAwADAAAAAQAIAAABBgADAAAAAQACAAABEgADAAAAAQABAAABFQADAAAAAQADAAABHAADAAAAAQABAAABQgADAAAAAQAQAAABQwADAAAAAQAQAAABRAAEAAAAAgAAAMYBRQADAAAAAgARABEAAAAAAAgACAAIAAAACAAAABk=",
    };
    const work = await mkdtemp(join(dir, "flat-"));
    const files = await Promise.all(Object.entries(scans).map(async ([name, data]) => {
      await writeFile(join(work, name), Buffer.from(data, "base64"));
      return attached(join(work, name), name);
    }));
    const call = await session(agentCapabilities("claude"));
    const drawn = await call("graphic_render", { duration: 0.4,
      html: `<!doctype html><body style="margin:0;background:#101010">${files.map(file => `<img src="${file}">`).join("")}</body>` });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    const problems = JSON.parse(textOf(drawn)).problems as string[] | undefined;
    expect(problems?.map(line => line.replace(/^[0-9a-f]{8}-/, "")).toSorted()).toEqual([
      "copier.tif couldn't be read as a picture, so its place is empty.", "tiles.tif couldn't be read as a picture, so its place is empty."]);
    for (const file of files) expect(images(await call("attachment_read", { attachmentId: basename(dirname(file)) }))).toHaveLength(0);
    await rm(work, { recursive: true });
  });

  it("names a picture Chrome couldn't read, once, and not a slot's placeholder", async () => {
    const work = await mkdtemp(join(dir, "unread-"));
    await writeFile(join(work, "Old scan.png"), "not a picture");
    await writeFile(join(work, "card.html"), `<!doctype html><body style="margin:0;background:#101010">
      <img src="Old scan.png"><img src="gone.png"><img src="data:image/svg+xml;utf8,%3Csvg/%3E"><img src=""></body>`);
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
    const drawn = await call("graphic_render", { path: "card.html", duration: 0.4 });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    const problems = JSON.parse(textOf(drawn)).problems as string[];
    // A file that isn't there is named by its failed download alone.
    expect(problems.toSorted()).toEqual([expect.stringMatching(/404.*gone\.png/), expect.stringMatching(/^Old scan\.png /)]);
    await rm(work, { recursive: true });
  });

  it("answers a page that fails with its error and the files it couldn't load, not as a fault of its own", async () => {
    const log = vi.spyOn(workspace.ctx, "log");
    const call = await session(agentCapabilities("claude"));
    const failed = await call("graphic_render", { duration: 0.4, html: `<!doctype html><body><img id="photo" src="missing-photo.png">
      <script>window.scarletSeek = async () => { await photo.decode(); };</script></body>` });
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("graphic_page_failed");
    expect(textOf(failed)).toContain("EncodingError");
    expect(textOf(failed)).toMatch(/404.*missing-photo\.png/);
    expect(log.mock.calls.filter(([line]) => line.startsWith("[error]"))).toEqual([]);
    log.mockRestore();
  });

  it("draws a page kept in a folder of the task's with a picture from the folder beside it", async () => {
    const work = await mkdtemp(join(dir, "beside-"));
    for (const folder of ["pages", "sources"]) await mkdir(join(work, folder));
    const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="red"/></svg>';
    await writeFile(join(work, "sources", "post.svg"), picture);
    await writeFile(join(work, "pages", "reading.html"), '<!doctype html><body style="background:transparent"><img src="../sources/post.svg"></body>');
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
    const drawn = await call("graphic_render", { path: "pages/reading.html", width: 320, height: 180, duration: 0.4, fps: 2 });
    expect(drawn.isError, textOf(drawn)).toBeFalsy();
    const { source, checks } = JSON.parse(textOf(drawn));
    expect(await readFile(join(dirname(source), "task-files", "sources", "post.svg"), "utf8")).toBe(picture);
    expect(checks[0].box).toBeTruthy();
  });

  it("protects motion and checks the visible screenshot crop before adding a saved design", async () => {
    const work = await mkdtemp(join(dir, "screen-"));
    const file = join(work, "page.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360", "-frames:v", "1", file]);
    const { styleGuide } = await api.createStyleGuide({ name: "page-capture", instructions: "Use the saved entrance." });
    const html = `<!doctype html><body style="margin:0">
      <div id="tile" data-source="{{source}}" data-highlight="{{highlight}}" style="width:240px;height:120px;overflow:hidden">
        <img src="{{image}}" style="width:{{size}}px;max-width:none">
      </div><script>window.scarletSeek = t => { tile.style.transform = "translateY(" + (10 * t) + "px)"; };</script>`;
    await api.updateStyleGuide(styleGuide.id, { graphics: [{
      id: "gfx_page", name: "Page", kind: "graphic", editableText: true, duration: 0.6, width: 320, height: 180, html,
    }] });
    const call = await session(agentCapabilities("claude"), undefined, work);
    const request = { styleGuideId: styleGuide.id, graphicId: "gfx_page", fps: 2 };
    const fields = { image: { path: file }, size: 2560, highlight: "", source: "" };
    const replacements = [{ find: "10 * t", replace: "0" }];
    const before = workspace.ctx.repos.projects.listMedia(projectId).length;
    const frozen = await call("graphic_render", { ...request, fields, replacements });
    expect(frozen.isError).toBe(true);
    expect(textOf(frozen)).toContain("motion");
    expect(workspace.ctx.repos.projects.listMedia(projectId)).toHaveLength(before);
    // Short of pixels is the model's to weigh: it is drawn, with the sizes.
    const soft = await call("graphic_render", { ...request, fields });
    expect(soft.isError, textOf(soft)).toBeFalsy();
    expect(JSON.parse(textOf(soft)).problems).toContainEqual(expect.stringMatching(/60×30 source pixels in view for 240×120 video pixels, so it looks blurred there\..*web_capture/));
    const original = JSON.parse(textOf(soft));
    expect(original.mediaId).toMatch(/^med_/);
    const reused = await call("graphic_render", { ...request, fields, checkTimes: [0] });
    expect(JSON.parse(textOf(reused))).toMatchObject({
      mediaId: original.mediaId, reused: true, problems: original.problems, checks: [{ time: 0 }],
    });

    const good = await call("graphic_render", { ...request, fields: { ...fields, size: 640 } });
    expect(good.isError, textOf(good)).toBeFalsy();
    const result = JSON.parse(textOf(good));
    expect(result).toMatchObject({ fps: 10, problems: [expect.stringContaining("10 fps"), expect.stringContaining("source label and highlights")] });
    expect(result.checks.at(-1).box.top).toBeGreaterThan(result.checks[0].box.top);
    const revision = await call("graphic_render", { basedOn: result.mediaId, replacements });
    expect(revision.isError).toBe(true);
    expect(textOf(revision)).toContain("motion");
    const rewrite = await call("graphic_render", { basedOn: result.mediaId, html: "<p>Still</p>" });
    expect(rewrite.isError).toBe(true);
    expect(textOf(rewrite)).toContain("saved design");
  });

  it("checks a linked picture after a swap at the final video size, ignoring a decorative image", async () => {
    const folder = await mkdtemp(join(workspace.ctx.paths.project(projectId), "source-"));
    const file = join(folder, "page capture.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=80x60", "-frames:v", "1", file]);
    const logo = join(folder, "logo.png");
    await copyFile(file, logo);
    const { styleGuide } = await api.createStyleGuide({ name: "swap-captures", instructions: "Swap images." });
    const html = `<!doctype html><body style="margin:0;background:black">
      <img style="position:absolute;width:140px" src="{{logo}}">
      <img id="second" src="{{image2}}" style="position:absolute;width:120px;height:80px;object-fit:cover">
      <script>window.scarletSeek = t => { second.style.visibility = t === .2 ? "visible" : "hidden" };</script>`;
    await api.updateStyleGuide(styleGuide.id, { graphics: [{
      id: "gfx_swap", name: "After a swap", kind: "graphic", duration: .6, width: 160, height: 90, html,
    }] });
    const call = await session(agentCapabilities("claude"));
    const result = await call("graphic_render", {
      styleGuideId: styleGuide.id, graphicId: "gfx_swap", fields: { image2: file, logo }, checkTimes: [0],
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const { problems } = JSON.parse(textOf(result));
    expect(problems.filter((p: string) => p.includes("source pixels in view"))).toEqual([expect.stringContaining("80×53 source pixels in view for 240×160 video pixels")]);
    expect(textOf(result)).not.toContain("logo.png has");
  });

  it("checks an uploaded picture whose name a web address spells another way", async () => {
    const work = await mkdtemp(join(dir, "names-"));
    const small = join(work, "small.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=60x30", "-frames:v", "1", small]);
    const { styleGuide } = await api.createStyleGuide({ name: "named-captures", instructions: "Show the page." });
    await api.updateStyleGuide(styleGuide.id, { graphics: [{
      id: "gfx_named", name: "Named", kind: "graphic", editableText: true, duration: 0.4, width: 320, height: 180,
      html: `<!doctype html><body style="margin:0"><img src="{{image}}" style="width:240px;height:120px"></body>`,
    }] });
    const data = await readFile(small);
    const names = [["Screenshot 1.png", "Screenshot 1.png"], ["Café capture.png", "Café capture.png"], ["shots/small.png", "./shots/small.png"]];
    const said = await Promise.all(names.map(async ([asset, field]) => {
      const form = new FormData();
      form.append("options", JSON.stringify({ styleGuideId: styleGuide.id, graphicId: "gfx_named", fields: { image: field }, fps: 2 }));
      form.append("asset", new Blob([data]), asset);
      const drawn = await api.renderGraphic(projectId, form);
      return JSON.stringify(drawn).match(/[^"]*? has \d+×\d+ source pixels in view for \d+×\d+ video pixels/)?.[0] ?? "drawn with no check";
    }));
    expect(said).toEqual(["Screenshot 1.png", "Café capture.png", "small.png"].map(name => `${name} has 60×30 source pixels in view for 240×120 video pixels`));
  });

  it("checks visible screenshots on custom HTML pages while ignoring small icons and faint overlays", async () => {
    const work = await mkdtemp(join(dir, "custom-check-"));
    const small = join(work, "866.png");
    const sharp = join(work, "sharp.png");
    const icon = join(work, "icon.png");
    await Promise.all([
      runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=60x30", "-frames:v", "1", small]),
      runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180", "-frames:v", "1", sharp]),
      runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=12x8", "-frames:v", "1", icon]),
    ]);
    await writeFile(join(work, "blurry.html"), `<!doctype html><body style="margin:0">
      <img src="866.png" style="width:240px;height:120px">
    </body>`);
    await writeFile(join(work, "good.html"), `<!doctype html><body style="margin:0">
      <img src="sharp.png" style="width:240px;height:120px">
      <img src="icon.png" style="position:absolute;left:4px;top:4px;width:24px;height:16px">
      <img src="866.png" style="position:absolute;inset:0;width:320px;height:180px;opacity:0.1">
    </body>`);
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
    const before = workspace.ctx.repos.projects.listMedia(projectId).length;
    const blurry = await call("graphic_render", { path: "blurry.html", width: 320, height: 180, duration: 0.4, fps: 2 });
    expect(blurry.isError, textOf(blurry)).toBeFalsy();
    expect(textOf(blurry)).toContain("866.png has 60×30 source pixels in view for 240×120 video pixels, so it looks blurred there.");
    expect(textOf(blurry)).toContain("media_frame");
    expect(workspace.ctx.repos.projects.listMedia(projectId)).toHaveLength(before + 1);

    const good = await call("graphic_render", { path: "good.html", width: 320, height: 180, duration: 0.4, fps: 2 });
    expect(good.isError, textOf(good)).toBeFalsy();
    expect(textOf(good)).not.toContain("source pixels in view");

    // A crop a pixel short is as sharp as any, one a quarter short is drawn and said to be soft: both were refused, and
    // the way out was smaller words (35 refusals to 2026-12-14, 14 of them under 7% short).
    const crop = async (name: string, width: number) => {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `testsrc2=s=${width}x${width / 2}`, "-frames:v", "1", join(work, `${name}.png`)]);
      await writeFile(join(work, `${name}.html`), `<!doctype html><body style="margin:0"><img src="${name}.png" style="width:240px;height:120px"></body>`);
      const drawn = await call("graphic_render", { path: `${name}.html`, width: 320, height: 180, duration: 0.4, fps: 2 });
      expect(drawn.isError, textOf(drawn)).toBeFalsy();
      return textOf(drawn);
    };
    expect(await crop("near", 236)).not.toContain("source pixels in view");
    expect(await crop("soft", 180)).toContain("soft.png has 180×90 source pixels in view for 240×120 video pixels, so it looks a little soft there.");
    await rm(work, { recursive: true });
  });

  it("says which line of text a card's crop goes through and where its edge would clear it, and draws the card all the same", async () => {
    const work = await mkdtemp(join(dir, "sliced-line-"));
    vi.spyOn(screenText, "screenTextReady").mockResolvedValue(true);
    vi.spyOn(stillText, "framesText").mockResolvedValue([]);
    // The page's lines are 40 px tall and 60 apart: 40–80, 100–140, and so on. It is read from 64 px above a crop to 64 below: 56–274, and 26–274.
    const read = vi.spyOn(stillText, "stillText").mockImplementation(async (_ctx, picture) => {
      const height = Buffer.from(picture).readUInt32BE(20), from = 274 - height;
      return { width: 800, height, lines: Array.from({ length: 6 }, (_, i) => ({ text: `Line ${i + 1} of the paragraph`, box: [0.1, (40 + i * 60 - from) / height, 0.9, (80 + i * 60 - from) / height], at: [] })) };
    });
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=800x400", "-frames:v", "1", join(work, "page.png")]);
      const card = (name: string, top: number, height: number) => writeFile(join(work, `${name}.html`), `<!doctype html><body style="margin:0;background:transparent">
        <div style="position:absolute;left:100px;top:20px;width:200px;height:${height}px;overflow:hidden"><img src="page.png" style="position:absolute;left:0;top:${-top}px;width:200px;height:100px"></div></body>`);
      // Drawn at a quarter: from 120 px (through line 2) to 210 px (between lines 3 and 4), then from 90 px.
      await Promise.all([card("sliced", 30, 22.5), card("clear", 22.5, 30)]);
      const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
      const sliced = await call("graphic_render", { path: "sliced.html", width: 320, height: 180, duration: 2, fps: 2 });
      expect(sliced.isError, textOf(sliced)).toBeFalsy();
      expect(textOf(sliced)).toContain("The crop of page.png slices text: its top edge goes through the line “Line 2 of the paragraph” (at 0.225 the line shows whole, at 0.375 it is left out).");
      expect(textOf(sliced)).not.toContain("bottom edge");
      const added = workspace.ctx.repos.projects.listMedia(projectId).find(m => m.graphic?.readabilityWarnings?.some(w => w.includes("Line 2 of the paragraph")));
      expect(added?.status).toBe("ready");
      const clear = await call("graphic_render", { path: "clear.html", width: 320, height: 180, duration: 2, fps: 2 });
      expect(textOf(clear)).not.toContain("slices text");
      expect(read).toHaveBeenCalledTimes(2);
    } finally { vi.restoreAllMocks(); await rm(work, { recursive: true }); }
  });

  // Placed by eye, highlights went out over “n 1024-B” and “for E” on four cards of one edit, with nothing to say so (2026-12-15).
  it("says which word a highlight cuts through and where the word is, and nothing of one on whole words", async () => {
    const work = await mkdtemp(join(dir, "off-words-"));
    vi.spyOn(screenText, "screenTextReady").mockResolvedValue(true);
    vi.spyOn(stillText, "framesText").mockResolvedValue([]);
    const text = "broken a 1024-Bit key";
    vi.spyOn(stillText, "stillText").mockImplementation(async (_ctx, picture) => {
      const height = Buffer.from(picture).readUInt32BE(20);
      // The page is read from 96 px down it, 64 above the highlight, to 264. Its one line is letters 32 px wide from 64 px, 40 px tall from 160.
      expect(height).toBe(168);
      return { width: 800, height, lines: [{ text, box: [0.08, (160 - 96) / height, 0.92, (200 - 96) / height], at: [...text].map((_, i) => (i + 0.5) / text.length) }] };
    });
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=800x400", "-frames:v", "1", join(work, "page.png")]);
      // Shown at a quarter, so a letter is 8 px: “a 1024-Bit” is from 72 px to 152.
      const card = (name: string, left: number, right: number) => writeFile(join(work, `${name}.html`), `<!doctype html><body style="margin:0;background:transparent">
        <img src="page.png" style="position:absolute;left:0;top:0;width:200px;height:100px">
        <div style="position:absolute;left:${left}px;top:40px;width:${right - left}px;height:10px;background:#dcc4ff;mix-blend-mode:multiply"></div></body>`);
      await Promise.all([card("off", 72, 138), card("on", 71, 153)]);
      const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
      const off = await call("graphic_render", { path: "off.html", width: 320, height: 180, duration: 2, fps: 2 });
      expect(off.isError, textOf(off)).toBeFalsy();
      expect(textOf(off)).toMatch(/The highlight over “a 1024-B” in page\.png is off its words: its right edge goes through “Bit” \(at 0\.7\d* the word is marked whole, at 0\.6\d* it is left out\)\./);
      expect(textOf(off)).not.toContain("left edge");
      expect(workspace.ctx.repos.projects.listMedia(projectId).some(m => m.graphic?.readabilityWarnings?.some(w => w.includes("“a 1024-B”")))).toBe(true);
      expect(textOf(await call("graphic_render", { path: "on.html", width: 320, height: 180, duration: 2, fps: 2 }))).not.toContain("off its words");
    } finally { vi.restoreAllMocks(); await rm(work, { recursive: true }); }
  });

  // Hand-timed highlights ran 1.3 to 4.8 s ahead of the voice on five cards of two edits, with nothing to say so (2026-12-16).
  it("keeps when each highlight of a drawn graphic comes on, and over which words", async () => {
    const work = await mkdtemp(join(dir, "timed-"));
    vi.spyOn(screenText, "screenTextReady").mockResolvedValue(true);
    vi.spyOn(stillText, "framesText").mockResolvedValue([]);
    const lines = ["the evidence is very thin", "and nobody has shown it"];
    // Two lines of letters 32 px wide from 64 px, 40 px tall, at 100 and 200 px down a page low enough to be read whole.
    vi.spyOn(stillText, "stillText").mockResolvedValue({ width: 1000, height: 300, lines: lines.map((text, i) => (
      { text, box: [0.064, (100 + i * 100) / 300, 0.064 + text.length * 0.032, (140 + i * 100) / 300], at: [...text].map((_, n) => (n + 0.5) / text.length) })) });
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=1000x300", "-frames:v", "1", join(work, "page.png")]);
      // Shown at a fifth. The first line's highlight is there with the picture. The second's sweeps over it from 1 s to 2 s.
      await writeFile(join(work, "card.html"), `<!doctype html><style>@keyframes sweep { from { width: 0 } to { width: ${23 * 6.4}px } } @keyframes come { from { visibility: hidden } to { visibility: visible } }</style>
        <body style="margin:0;background:transparent"><img src="page.png" style="position:absolute;left:0;top:0;width:200px;height:60px">
        <div style="position:absolute;left:12.8px;top:20px;width:${25 * 6.4}px;height:8px;background:#dcc4ff;mix-blend-mode:multiply"></div>
        <div style="position:absolute;left:12.8px;top:40px;width:${23 * 6.4}px;height:8px;background:#dcc4ff;mix-blend-mode:multiply;animation:sweep 1s linear 1s both"></div></body>`);
      const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
      const drawn = await call("graphic_render", { path: "card.html", width: 320, height: 180, duration: 3, fps: 10 });
      expect(drawn.isError, textOf(drawn)).toBeFalsy();
      const { mediaId } = JSON.parse(textOf(drawn).split("\n")[0]!) as { mediaId: string };
      expect(workspace.ctx.repos.projects.listMedia(projectId).find(m => m.id === mediaId)?.graphic?.highlights).toEqual([
        { picture: "page.png", text: lines[1], from: expect.closeTo(1.1, 1), to: expect.closeTo(2, 1) }]);
    } finally { vi.restoreAllMocks(); await rm(work, { recursive: true }); }
  });

  // Told only "textTall": 2.1 where 2.1 can't be read, a pass kept two explainers set in 15 to 19 px (2026-12-15).
  it("names the words of its own a graphic sets too small for a phone, and says when most of a page it shows is", async () => {
    const work = await mkdtemp(join(dir, "small-words-"));
    vi.spyOn(screenText, "screenTextReady").mockResolvedValue(true);
    const line = (text: string, tall: number) => ({ text, box: [0.1, 0.2, 0.4, 0.2 + tall] as [number, number, number, number] });
    const read = vi.spyOn(stillText, "framesText").mockImplementation(async (_ctx, frames) => frames.map(() => [line("What it means", 0.05), line("LAPTOPS AND PHONES", 0.016), line("a photo's caption", 0.012)]));
    try {
      await writeFile(join(work, "explainer.html"), `<!doctype html><body style="margin:0;background:#101010;color:#f4f4f4;font:9px Helvetica,Arial,sans-serif"><h1>What it means</h1><p style="text-transform:uppercase">Laptops and phones</p></body>`);
      const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
      const own = await call("graphic_render", { path: "explainer.html", width: 320, height: 180, duration: 2, fps: 2 });
      expect(own.isError, textOf(own)).toBeFalsy();
      expect(textOf(own)).toContain("Too small to read on a phone, each with its height in percent of the video's: “LAPTOPS AND PHONES” 1.6. On a phone, lines of 2.7 or more could be read and lines of 2.1 or less could not.");
      expect(textOf(own)).not.toContain("caption”");
      expect(workspace.ctx.repos.projects.listMedia(projectId).some(m => m.graphic?.readabilityWarnings?.some(w => w.includes("LAPTOPS AND PHONES")))).toBe(true);
      read.mockImplementation(async (_ctx, frames) => frames.map(() => [line("A page's words at the size of its small print", 0.018)]));
      await writeFile(join(work, "page.html"), `<!doctype html><body style="margin:0;background:#101010"><div style="width:200px;height:100px;background:#eee"></div></body>`);
      expect(textOf(await call("graphic_render", { path: "page.html", width: 320, height: 180, duration: 2, fps: 2 }))).toContain("Most of its text is 1.8 percent of the video's height.");
    } finally { vi.restoreAllMocks(); await rm(work, { recursive: true }); }
  });

  // A card's source line went out as "words.filippo.io · Dec 2, 20…" and nothing said so (2026-12-15).
  it("says which words a card cuts short with dots, and keeps quiet about words that fit or only open", async () => {
    const work = await mkdtemp(join(dir, "cut-short-"));
    try {
      const card = (name: string, width: number, css = "") => writeFile(join(work, `${name}.html`), `<!doctype html><style>${css}</style><body style="margin:0;background:#101010;color:#f4f4f4;font:16px Helvetica,Arial,sans-serif">
        <div class="source" style="position:absolute;left:20px;top:20px;width:${width}px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">words.example.com · Dec 2, 2026</div></body>`);
      await Promise.all([card("short", 160), card("whole", 280), card("opens", 280, "@keyframes open{from{max-width:0}to{max-width:280px}}.source{animation:open 1s linear both}")]);
      const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
      const draw = async (name: string) => {
        const drawn = await call("graphic_render", { path: `${name}.html`, width: 320, height: 180, duration: 2, fps: 4 });
        expect(drawn.isError, textOf(drawn)).toBeFalsy();
        return textOf(drawn);
      };
      expect(await draw("short")).toMatch(/“words\.example\.com · Dec 2, 2026” never shows whole: its box ends it at “words\.example[^”]*…”\. Fewer words or a wider box would show it all\./);
      expect(await draw("whole")).not.toContain("never shows whole");
      expect(await draw("opens")).not.toContain("never shows whole");
    } finally { await rm(work, { recursive: true }); }
  });

  it("instantiates a saved style-guide HTML graphic via fields without sending html, reuses identical renders, revises via basedOn + fields, and imports static HTML graphics directly", async () => {
    const STEPPED_CLIP = "clip-path: polygon(100% 0, 100% 100%, 0 100%, 0 84%, 17% 84%, 17% 68%, 34% 68%, 34% 52%, 51% 52%, 51% 36%, 68% 36%, 68% 20%, 84% 20%, 84% 0);";
    const ARTICLE_TEMPLATE = `<!doctype html><html><head><title>Article</title><style>
      html,body{margin:0;width:320px;height:180px;background:#101010;font:12px Helvetica,Arial,sans-serif;color:#101010}
      .ff-card{position:absolute;left:24px;top:18px;right:24px;bottom:18px;background:#FAF8F7;border-left:4px solid #FF5033;padding:10px}
      .ff-steps{position:absolute;right:0;bottom:0;width:48px;height:44px;background:#FF5033;${STEPPED_CLIP}}
      .ff-hl-line{background:#CCA5FF;padding:1px 3px;display:inline-block}
    </style></head><body>
      <div class="ff-steps"></div>
      <article class="ff-card">
        <div class="ff-pub-name">The Signal</div>
        <span class="ff-kind-tag"><span class="ff-kind-dot"></span>ARTICLE</span>
        <h1 class="ff-headline">Sample headline</h1>
        <div class="ff-byline">By Sample</div>
        <div class="ff-hl-wrap"><span class="ff-hl-line">Sample highlight</span></div>
      </article>
      <script>const DURATION = 8; window.scarletSeek = function(){};</script>
    </body></html>`;
    const STATIC_BADGE = `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;right:12px;top:12px;padding:4px 8px;background:#FF5033;color:#101010;font:bold 12px Helvetica,Arial,sans-serif">FF</div>
    </body></html>`;

    const createdGuide = await api.createStyleGuide({ name: "ff-test", description: "FF test", instructions: "Stepped corners." });
    await api.updateStyleGuide(createdGuide.styleGuide.id, {
      graphics: [
        { id: "gfx_ff_full_article", name: "Full-screen article", kind: "graphic", html: ARTICLE_TEMPLATE, editableText: true, duration: 1, width: 320, height: 180, hasAlpha: false, placement: "full screen", usageRule: "Articles" },
        { id: "gfx_ff_bug", name: "Corner bug", kind: "overlay", html: STATIC_BADGE, editableText: false, duration: 1, width: 320, height: 180, hasAlpha: true, placement: "top right", usageRule: "Bug" },
      ],
    });

    const call = await session(agentCapabilities("claude"));
    const fields = {
      publication: "CIRG.ORG",
      tag: "MISSION",
      headline: "Cryptography Incident Review Group",
      byline: "",
      highlight: ["We advise on disclosure", "and cryptographic resilience."],
    };

    const first = await call("graphic_render", {
      styleGuideId: createdGuide.styleGuide.id,
      graphicId: "gfx_ff_full_article",
      name: "CIRG statement",
      duration: 0.6,
      fields,
    });
    expect(first.isError, textOf(first)).toBeFalsy();
    const firstOut = JSON.parse(textOf(first));
    expect(firstOut).toMatchObject({ mediaId: expect.stringMatching(/^med_/), duration: expect.closeTo(0.6, 1) });
    expect(firstOut.reused).toBeUndefined();
    expect(firstOut.problems).toContainEqual(expect.stringContaining("Every rendered frame was identical"));
    const savedHtml = await readFile(firstOut.source, "utf8");
    expect(savedHtml).toContain(STEPPED_CLIP);
    expect(savedHtml).toContain("CIRG.ORG");
    expect(savedHtml).toContain("Cryptography Incident Review Group");
    expect(savedHtml).toContain("const DURATION = 0.6;");
    expect(savedHtml).toContain('<div class="ff-byline" style="display:none !important"></div>');

    // Even an exact cache hit must keep the layout preview separate from placeable media.
    const { task } = await api.createTask(projectId, { kind: "edit", agent: "claude", instruction: "Try this title" });
    const running = workspace.ctx.repos.tasks.put({ ...task, state: "running", startedAt: new Date().toISOString() });
    const tryLayout = await session(agentCapabilities("claude"), running);
    const preview = await tryLayout("graphic_render", {
      styleGuideId: createdGuide.styleGuide.id, graphicId: "gfx_ff_full_article",
      name: "CIRG statement", duration: 0.6, fields, previewOnly: true,
    });
    expect(preview.isError, textOf(preview)).toBeFalsy();
    const sampled = JSON.parse(textOf(preview));
    expect(sampled).toMatchObject({ previewOnly: true, added: false, reused: true });
    expect(sampled.mediaId).toBeUndefined();
    expect(sampled.source).toBeUndefined();

    // The next full call still reuses the rendered media without redrawing it, with when its highlights come on.
    const highlights = [{ picture: "statement.png", text: "a quantum computer", from: 0.1, to: 0.4 }], { projects } = workspace.ctx.repos;
    const kept = projects.listMedia(projectId).find(m => m.id === firstOut.mediaId)!;
    projects.putMedia(projectId, { ...kept, graphic: { ...kept.graphic!, highlights } }, "ready");
    const answers = vi.spyOn(ScarletClient.prototype, "startGraphicRender");
    const second = await call("graphic_render", {
      styleGuideId: "ff-test",
      graphicId: "Full-screen article",
      name: "CIRG statement",
      duration: 0.6,
      fields,
    });
    expect(second.isError, textOf(second)).toBeFalsy();
    const secondOut = JSON.parse(textOf(second));
    expect(secondOut.mediaId).toBe(firstOut.mediaId);
    expect(await answers.mock.results.at(-1)!.value).toMatchObject({ reused: true, highlights });
    answers.mockRestore();
    expect(secondOut.reused).toBe(true);
    expect(secondOut.problems).toEqual(firstOut.problems);
    expect(secondOut.renderSeconds).toBe(0);

    // Revising via basedOn + fields updates the page without resending html.
    const revised = await call("graphic_render", {
      basedOn: firstOut.mediaId,
      name: "CIRG statement v2",
      duration: 0.6,
      fields: { headline: "Updated CIRG Headline" },
    });
    expect(revised.isError, textOf(revised)).toBeFalsy();
    const revisedOut = JSON.parse(textOf(revised));
    expect(revisedOut.mediaId).not.toBe(firstOut.mediaId);
    const revisedHtml = await readFile(revisedOut.source, "utf8");
    expect(revisedHtml).toContain("Updated CIRG Headline");
    expect(revisedHtml).toContain(STEPPED_CLIP);

    // Unknown field names fail clearly with the template's valid slot list instead of silently dropping text.
    const badField = await call("graphic_render", {
      styleGuideId: createdGuide.styleGuide.id,
      graphicId: "gfx_ff_full_article",
      fields: { nonExistentSlot: "Oops" },
    });
    expect(badField.isError).toBe(true);
    expect(textOf(badField)).toContain("Available slots:");

    // Static (editableText: false) HTML graphics import directly via style_guide_media_import and deduplicate.
    const bug1 = JSON.parse(textOf(await call("style_guide_media_import", { styleGuideId: createdGuide.styleGuide.id, graphicId: "gfx_ff_bug" })));
    const bug2 = JSON.parse(textOf(await call("style_guide_media_import", { styleGuideId: createdGuide.styleGuide.id, graphicId: "gfx_ff_bug" })));
    expect(bug1.mediaId).toMatch(/^med_/);
    expect(bug2.mediaId).toBe(bug1.mediaId);
    // It is a still, which lasts no time itself. The design says for how long it is shown.
    expect(bug1.duration).toBe(1);

    // Editable HTML graphics tell the caller to instantiate via graphic_render with fields.
    const editableImport = await call("style_guide_media_import", { styleGuideId: createdGuide.styleGuide.id, graphicId: "gfx_ff_full_article" });
    expect(editableImport.isError).toBe(true);
    expect(textOf(editableImport)).toContain("graphic_render");
  });

  it("draws a saved style's graphic again when its stored copy can't be read, and reuses the new one from then on", async () => {
    const { styleGuide } = await api.createStyleGuide({ name: "on-air", description: "Live", instructions: "Show when live." });
    await api.updateStyleGuide(styleGuide.id, { graphics: [{ id: "gfx_on_air", name: "On air", kind: "overlay", html: PAGE.replace("{{Name}}", "On air"),
      editableText: true, duration: 0.5, width: 320, height: 180, hasAlpha: true, placement: "bottom left", usageRule: "Live" }] });
    const call = await session(agentCapabilities("claude"));
    const draw = async () => {
      const drawn = await call("graphic_render", { styleGuideId: styleGuide.id, graphicId: "gfx_on_air" });
      expect(drawn.isError, textOf(drawn)).toBeFalsy();
      const { mediaId, reused } = JSON.parse(textOf(drawn)) as { mediaId: string; reused?: boolean };
      return { mediaId, reused };
    };
    const first = await draw();
    expect(await draw()).toEqual({ ...first, reused: true });
    // A project left alone keeps its movies compressed. This one was damaged there.
    const movie = join(workspace.ctx.paths.media(projectId), `${first.mediaId}.mov`);
    await writeFile(`${movie}.zst`, "damaged");
    await rm(movie);
    const second = await draw();
    expect(second).toEqual({ mediaId: expect.not.stringMatching(first.mediaId), reused: undefined });
    expect(await draw()).toEqual({ ...second, reused: true });
  });

  it("reports layout, faint highlights and animation without visible motion, and saves the graphic", async () => {
    const work = await mkdtemp(join(dir, "legibility-"));
    const darkShot = join(work, "dark-article.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x181818:s=320x180:d=1", "-frames:v", "1", darkShot]);
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);

    const transparentText = await call("graphic_render", {
      html: `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
        <div style="position:absolute;left:20px;top:40px;color:#fff;font:700 18px Helvetica,Arial,sans-serif">Floating bare headline</div>
      </body></html>`,
      duration: 0.4,
      fps: 5,
    });
    // How a graphic sits on the footage is taste: it is saved, and what Scarlet noticed comes back in problems.
    expect(transparentText.isError, textOf(transparentText)).toBeFalsy();
    expect(JSON.parse(textOf(transparentText)).problems).toEqual(expect.arrayContaining([expect.stringContaining("with nothing behind it")]));

    await writeFile(join(work, "split-dark.html"), `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:110px;top:24px;width:180px;height:36px;overflow:hidden">
        <img src="dark-article.png" style="position:absolute;left:-20px;top:-10px;width:320px;height:180px">
      </div>
      <div style="position:absolute;left:110px;top:76px;width:180px;height:36px;overflow:hidden">
        <img src="dark-article.png" style="position:absolute;left:-20px;top:-60px;width:320px;height:180px">
      </div>
    </body></html>`);
    const splitUnbacked = await call("graphic_render", { path: "split-dark.html", width: 320, height: 180, duration: 0.4, fps: 5 });
    expect(splitUnbacked.isError, textOf(splitUnbacked)).toBeFalsy();
    expect(JSON.parse(textOf(splitUnbacked)).problems).toEqual(expect.arrayContaining([expect.stringContaining("cropped strips")]));

    await writeFile(join(work, "skinny-headline.html"), `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div style="position:absolute;left:160px;top:72px;width:140px;height:24px;overflow:hidden">
        <img src="dark-article.png" style="position:absolute;left:-60px;top:-40px;width:320px;height:180px">
      </div>
    </body></html>`);
    const skinnyStrip = await call("graphic_render", { path: "skinny-headline.html", width: 320, height: 180, duration: 0.4, fps: 5 });
    expect(skinnyStrip.isError, textOf(skinnyStrip)).toBeFalsy();
    expect(JSON.parse(textOf(skinnyStrip)).problems).toEqual(expect.arrayContaining([expect.stringContaining("thin strip")]));

    await writeFile(join(work, "multiply-dark.html"), `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:#101010">
      <div style="position:absolute;left:60px;top:30px;width:200px;height:120px;overflow:hidden">
        <img src="dark-article.png" style="position:absolute;left:0;top:0;width:320px;height:180px">
        <div style="position:absolute;left:16px;top:24px;width:140px;height:28px;background:#dcc4ff;mix-blend-mode:multiply"></div>
      </div>
    </body></html>`);
    const before = workspace.ctx.repos.projects.listMedia(projectId).length;
    const invisibleHl = await call("graphic_render", { path: "multiply-dark.html", width: 320, height: 180, duration: 0.4, fps: 5 });
    expect(invisibleHl.isError, textOf(invisibleHl)).toBeFalsy();
    expect(textOf(invisibleHl)).toMatch(/multiply blend, background brightness \d+\/255/);
    expect(workspace.ctx.repos.projects.listMedia(projectId)).toHaveLength(before + 1);
    const again = await call("graphic_render", { path: "multiply-dark.html", width: 320, height: 180, duration: 0.4, fps: 5 });
    expect(JSON.parse(textOf(again))).toMatchObject({ reused: true, problems: JSON.parse(textOf(invisibleHl)).problems });

    // Styled plain text-only floating cards are saved, with what Scarlet noticed in problems.
    const plainQuoteBox = await call("graphic_render", {
      html: `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
        <article style="position:absolute;right:5%;top:50%;transform:translateY(-50%);width:42%;background:#101010;color:#faf8f7;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,0.22);box-shadow:0 8px 20px rgba(0,0,0,0.6);font:600 11px Helvetica,Arial,sans-serif">
          Elon Musk
          <section style="font:400 8px Helvetica,Arial,sans-serif;margin-top:6px">“I’ve heard this from a few people.”</section>
        </article>
      </body></html>`,
      duration: 0.4,
      fps: 10,
    });
    expect(plainQuoteBox.isError, textOf(plainQuoteBox)).toBeFalsy();
    expect(JSON.parse(textOf(plainQuoteBox)).problems).toEqual([
      expect.stringContaining("typed-out quoted words in a box"),
    ]);

    const plainTextCard = await call("graphic_render", {
      html: `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
        <article style="position:absolute;right:5%;top:50%;transform:translateY(-50%);width:42%;background:#101010;color:#faf8f7;padding:10px;border-radius:8px;border:1px solid rgba(255,255,255,0.22);box-shadow:0 8px 20px rgba(0,0,0,0.6);font:600 11px Helvetica,Arial,sans-serif">
          RSA-2048
          <section style="font:400 8px Helvetica,Arial,sans-serif;margin-top:6px">Rumor of an Anthropic breakthrough</section>
        </article>
      </body></html>`,
      duration: 0.4,
      fps: 10,
    });
    expect(plainTextCard.isError, textOf(plainTextCard)).toBeFalsy();
    expect(JSON.parse(textOf(plainTextCard)).problems).toEqual([
      expect.stringContaining("a box of text with no picture"),
    ]);

    // An approved saved style template renders cleanly with no plain-text warning.
    const { styleGuide: approvedGuide } = await api.createStyleGuide({ name: "approved-text-card", instructions: "Approved text template." });
    await api.updateStyleGuide(approvedGuide.id, {
      graphics: [{
        id: "gfx_approved_card",
        name: "Approved callout",
        kind: "graphic",
        editableText: true,
        hasAlpha: true,
        duration: 0.4,
        width: 320,
        height: 180,
        html: `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
          <div style="position:absolute;right:12px;top:40px;width:130px;padding:10px;background:#101010;color:#faf8f7;border-radius:8px;font:600 10px Helvetica,Arial,sans-serif;animation:in .2s both">
            <div data-slot="title">Title</div>
            <div data-slot="body" style="font:400 8px Helvetica,Arial,sans-serif;margin-top:4px">Details</div>
          </div>
          <style>@keyframes in{from{opacity:0}to{opacity:1}}</style>
        </body></html>`,
      }],
    });
    const savedTemplateOk = await call("graphic_render", {
      styleGuideId: approvedGuide.id,
      graphicId: "gfx_approved_card",
      fields: { title: "Step 1", body: "Check the approved list" },
    });
    expect(savedTemplateOk.isError, textOf(savedTemplateOk)).toBeFalsy();
    expect(JSON.parse(textOf(savedTemplateOk)).problems).toBeUndefined();

    await writeFile(join(work, "fixed-dark.html"), `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:#101010">
      <div style="position:absolute;left:60px;top:30px;width:200px;height:120px;overflow:hidden">
        <img src="dark-article.png" style="position:absolute;left:0;top:0;width:320px;height:180px">
        <div style="position:absolute;left:16px;top:24px;width:140px;height:28px;background:#7c3aed;mix-blend-mode:screen"></div>
      </div>
    </body></html>`);
    const fixed = await call("graphic_render", { path: "fixed-dark.html", width: 320, height: 180, duration: 0.4, fps: 5 });
    expect(fixed.isError, textOf(fixed)).toBeFalsy();

    // A bare text-and-arrow box (e.g. "Bitcoin ↓ / Cloudflare ↑") is saved and reported.
    const bareArrows = await call("graphic_render", {
      html: `<!doctype html><html><head><style>
        body{margin:0;width:320px;height:180px;background:transparent}
        article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:36%;background:#101010;color:#faf8f7;padding:4%;border-radius:14px;font:600 12px Helvetica,Arial,sans-serif}
      </style></head><body><article>Bitcoin ↓<br>Cloudflare ↑</article></body></html>`,
      width: 320,
      height: 180,
      duration: 0.6,
      fps: 5,
    });
    expect(bareArrows.isError, textOf(bareArrows)).toBeFalsy();
    expect(JSON.parse(textOf(bareArrows)).problems).toEqual(expect.arrayContaining([expect.stringContaining("arrow characters")]));

    // A flat dark floating card (no rim, shadow, blur, gradient, scrim, or SVG) is saved and reported.
    const flatDark = await call("graphic_render", {
      html: `<!doctype html><html><head><style>
        body{margin:0;width:320px;height:180px;background:transparent}
        article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:36%;background:#101010;color:#faf8f7;padding:4%;border-radius:14px;font:600 12px Helvetica,Arial,sans-serif}
      </style></head><body><article>Bitcoin dropped<br>Cloudflare jumped</article></body></html>`,
      width: 320,
      height: 180,
      duration: 0.6,
      fps: 5,
    });
    expect(flatDark.isError, textOf(flatDark)).toBeFalsy();
    expect(JSON.parse(textOf(flatDark)).problems).toEqual(expect.arrayContaining([expect.stringContaining("no edge, shadow, blur or fade")]));

    // A hook that draws identical frames can be deliberate. A script exception still fails the draw.
    const deadAnim = await call("graphic_render", {
      html: `<!doctype html><html><head><style>
        body{margin:0;width:320px;height:180px;background:transparent}
        article{position:absolute;right:5%;top:50%;transform:translateY(-50%);width:36%;background:#101010;color:#faf8f7;padding:4%;border-radius:12px;border:1px solid rgba(255,255,255,0.16);box-shadow:0 8px 20px rgba(0,0,0,0.5);font:600 12px Helvetica,Arial,sans-serif}
      </style></head><body><article>Market reaction</article><script>
        window.scarletSeek = t => document.querySelectorAll('div').forEach(e => e.style.opacity = String(Math.min(1, Math.max(0, t - 13))));
      </script></body></html>`,
      width: 320,
      height: 180,
      duration: 0.6,
      fps: 5,
    });
    expect(deadAnim.isError, textOf(deadAnim)).toBeFalsy();
    expect(JSON.parse(textOf(deadAnim))).toMatchObject({
      mediaId: expect.stringMatching(/^med_/), problems: expect.arrayContaining([expect.stringContaining("Every rendered frame was identical over 0.6 s")]),
    });

    // Crafted custom graphic with inline SVG sparklines, 1px rim, soft shadow, edge scrim, and working animation passes!
    const crafted = await call("graphic_render", {
      html: `<!doctype html><html><head><style>
        body{margin:0;width:320px;height:180px;background:transparent;font-family:Helvetica,Arial,sans-serif}
        .scrim{position:absolute;inset:0;background:linear-gradient(90deg,rgba(8,8,10,0) 52%,rgba(8,8,10,0.82) 100%)}
        .card{position:absolute;right:14px;top:40px;width:132px;padding:10px 12px;border-radius:10px;background:rgba(16,16,18,0.92);border:1px solid rgba(255,255,255,0.14);box-shadow:0 10px 24px rgba(0,0,0,0.55);color:#faf8f7}
        .row{display:flex;align-items:center;justify-content:space-between;font-size:11px;font-weight:600;margin:4px 0}
      </style></head><body>
        <div class="scrim"></div>
        <div class="card">
          <div class="row" id="r1"><span>Bitcoin</span><svg width="28" height="16" viewBox="0 0 28 16"><polyline points="2,4 12,8 26,14" fill="none" stroke="#ff5033" stroke-width="2"/></svg></div>
          <div class="row" id="r2"><span>Cloudflare</span><svg width="28" height="16" viewBox="0 0 28 16"><polyline points="2,14 14,9 26,3" fill="none" stroke="#4ade80" stroke-width="2"/></svg></div>
        </div>
        <script>
          window.scarletSeek = t => {
            document.getElementById("r1").style.opacity = String(Math.min(1, t / 0.2));
            document.getElementById("r2").style.opacity = String(Math.min(1, Math.max(0, (t - 0.2) / 0.2)));
          };
        </script>
      </body></html>`,
      width: 320,
      height: 180,
      duration: 0.6,
      fps: 5,
    });
    expect(crafted.isError, textOf(crafted)).toBeFalsy();
    await rm(work, { recursive: true });
  });

  it("renders a floating photo card template with data-slot-src, soft edge scrim, and backed nameplate", async () => {
    const work = await mkdtemp(join(dir, "floating-photo-"));
    const photo = join(work, "portrait.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=240x300", "-frames:v", "1", photo]);
    const { styleGuide } = await api.createStyleGuide({ name: "photo-cards", instructions: "Float photos over a soft dark side fade." });
    const html = `<!doctype html><html><body style="margin:0;width:320px;height:180px;background:transparent">
      <div id="scrim" style="position:absolute;inset:0;background:linear-gradient(90deg,rgba(8,8,10,0) 54%,rgba(8,8,10,0.82) 100%)"></div>
      <figure id="card" style="position:absolute;right:12px;top:18px;width:82px;height:102px;margin:0;border-radius:6px;overflow:hidden;background:#101010;box-shadow:0 8px 20px rgba(0,0,0,.8),0 0 0 1px rgba(255,255,255,.24)">
        <img data-slot-src="photo" src="data:image/svg+xml;utf8,%3Csvg/%3E" style="width:100%;height:100%;object-fit:cover;display:block" />
        <figcaption style="position:absolute;left:0;right:0;bottom:0;padding:12px 8px 6px;background:linear-gradient(180deg,rgba(16,16,16,0),rgba(16,16,16,.96))">
          <div data-slot="name" style="color:#FAF8F7;font:700 12px Helvetica,Arial,sans-serif">Sample Name</div>
          <div data-slot="subtitle" data-slot-optional style="color:rgba(250,248,247,.74);font:500 9px Helvetica,Arial,sans-serif">Role</div>
        </figcaption>
      </figure>
      <script>
        const DURATION = 1;
        const EXIT_DUR = 0;
        window.scarletSeek = (t) => {
          const p = Math.min(1, Math.max(0, t / 0.3));
          document.getElementById("scrim").style.opacity = String(p);
          document.getElementById("card").style.transform = "translate3d(" + ((1 - p) * 16).toFixed(2) + "px,0,0)";
        };
      </script>
    </body></html>`;
    await api.updateStyleGuide(styleGuide.id, {
      graphics: [{ id: "gfx_photo", name: "Floating photo card", kind: "graphic", editableText: true, hasAlpha: true, duration: 1, width: 320, height: 180, html }],
    });
    const call = await session(agentCapabilities("claude"), undefined, work);
    const rendered = await call("graphic_render", {
      styleGuideId: styleGuide.id,
      graphicId: "gfx_photo",
      fields: { photo: { path: photo }, name: "Elon Musk", subtitle: "" },
    });
    expect(rendered.isError, textOf(rendered)).toBeFalsy();
    const out = JSON.parse(textOf(rendered));
    const savedHtml = await readFile(out.source, "utf8");
    expect(savedHtml).toMatch(/data-slot-src="photo" src="picture-[0-9a-f]{8}\/portrait\.png"/);
    expect(savedHtml).toContain("Elon Musk");
    expect(savedHtml).toMatch(/data-slot="subtitle"[^>]*display:none !important/);
    expect(out.fadesOut).toBeUndefined();
    await rm(work, { recursive: true });
  });

  it("warns about small screenshot text and suggests enlarging cramped paragraphs at playback size", async () => {
    const work = await mkdtemp(join(dir, "paper-card-"));
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);
    const draw = async (file: string, width: number) => {
      await writeFile(join(work, "card.html"), `<!doctype html><body style="margin:0">
        <img src="${file}" style="position:absolute;right:56px;top:300px;width:${width}px"></body>`);
      const result = await call("graphic_render", { path: "card.html", width: 1920, height: 1080, duration: 0.4 });
      expect(result.isError, textOf(result)).toBeFalsy();
      const out = JSON.parse(textOf(result));
      expect(out.mediaId).toMatch(/^med_/);
      return out.problems ?? [];
    };

    // Fixed letter shapes keep the blur independent of the host's fonts. At half size the
    // edges of adjacent strokes run together, but their darker cores still separate.
    const page = join(work, "paper.html");
    await writeFile(page, `<!doctype html><body style="margin:0;background:white">
      <svg width="780" height="214" style="filter:blur(1px)">
        <pattern id="letters" width="16" height="18" patternUnits="userSpaceOnUse">
          <path stroke="black" stroke-width="1.25" d="M1.5 0v10 M5.5 0v10 M1.5 5h4 M9.5 0v10"/>
        </pattern>
        <g transform="translate(70 146)" fill="url(#letters)">
          <rect width="640" height="36"/>
          <rect y="36" width="500" height="18"/>
        </g>
      </svg></body>`);
    const paper = await renderGraphicStill({ htmlFile: page, width: 780, height: 214, time: 0, outputWidth: 1560 });
    await writeFile(join(work, "paper.png"), paper.png);
    expect(await draw("paper.png", 780)).toEqual([expect.stringContaining("too small to read")]);
    expect(await draw("paper.png", 1560)).toEqual([]);

    // Repeat fixed 18px "HI" glyphs so the host's serif font cannot change the warning level.
    // Only the spacing between lines changes.
    const paragraph = async (spacing: number) => {
      await writeFile(page, `<!doctype html><body style="margin:32px;background:white">
        <svg width="700" height="${spacing * 8}">
          <pattern id="lines" width="28" height="${spacing}" patternUnits="userSpaceOnUse">
            <path stroke="black" stroke-width="2" d="M2 0v18 M12 0v18 M2 9h10 M20 0v18"/>
          </pattern>
          <rect width="100%" height="100%" fill="url(#lines)"/>
        </svg></body>`);
      const shot = await renderGraphicStill({ htmlFile: page, width: 780, height: 340, time: 0, outputWidth: 1560 });
      await writeFile(join(work, "passage.png"), shot.png);
      return draw("passage.png", 780);
    };
    expect(await paragraph(24)).toEqual([expect.stringMatching(/closely spaced text.* px box\.$/)]);
    expect(await paragraph(34)).toEqual([]);
  });

  it("warns without blocking when rendered screenshot text is small, and stays quiet for narrow captures, full-screen stages, and scale-in entrances", async () => {
    const work = await mkdtemp(join(dir, "readable-screenshots-"));
    const call = await session({ ...agentCapabilities("claude"), files: true }, undefined, work);

    // 1. Wide desktop screenshot (untagged, like a 4K screen recording still) squeezed into a floating side card -> succeeds with warning!
    const pressHtml = join(work, "press-wide.html");
    const pressPng = join(work, "press-wide.png");
    await writeFile(pressHtml, `<!doctype html><html><body style="margin:0;padding-top:240px;box-sizing:border-box;width:1920px;height:1080px;background:#141414;color:#d0d0d0;font-family:Helvetica,Arial,sans-serif">
      <div style="width:1180px;margin:0 auto">
        <div style="text-align:center;font-size:13px;color:#b8b8b8">PRESS RELEASE | Dec. 2, 2026</div>
        <h1 style="text-align:center;font-size:34px;line-height:1.2;margin:10px 0 18px;color:#eee">NSA Advises Immediate Transition to Post-Quantum Cryptography to Protect National Security Systems</h1>
        <p style="font-size:16px;line-height:1.5;margin:0 0 18px">FORT MEADE, Md. — NSA advises National Security Systems owners, operators, and vendors to immediately accelerate the transition to post-quantum cryptography. Delaying modernization exposes sensitive information, increases costs, and disrupts critical mission systems.</p>
        <p style="font-size:16px;line-height:1.5;margin:0">Frontier AI companies have engaged with the government to responsibly disclose recent discoveries that impact the security of some cryptographic systems currently in use. This threat alongside quantum computing presents a significant threat to sensitive systems.</p>
      </div>
    </body></html>`);
    const pressShot = await renderGraphicStill({ htmlFile: pressHtml, width: 1920, height: 1080, time: 0, outputWidth: 3840 });
    await writeFile(pressPng, pressShot.png);

    await writeFile(join(work, "wide-float.html"), `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1084px;top:350px;width:780px;height:290px;overflow:hidden;border-radius:12px">
        <img src="press-wide.png" style="position:absolute;left:-240px;top:-150px;width:1260px;height:709px">
      </div>
    </body></html>`);
    const smallFloat = await call("graphic_render", { path: "wide-float.html", width: 1920, height: 1080, duration: 0.4 });
    expect(smallFloat.isError, textOf(smallFloat)).toBeFalsy();
    const smallFloatOut = JSON.parse(textOf(smallFloat));
    expect(smallFloatOut.mediaId).toMatch(/^med_/);
    expect(smallFloatOut.problems?.join(" ")).toContain("renders with small text");

    // 2. Wide web_capture PNG (with embedded scarlet:capture metadata) squeezed into a floating card -> warns with exact DOM sizing!
    const wideCapPng = join(work, "wide-webcap.png");
    await writeFile(wideCapPng, embedCaptureMeta(pressShot.png, {
      cssWidth: 1920,
      scale: 2,
      headingFontPx: 34,
      bodyFontPx: 16,
      contentWidth: 1180,
      blocks: [
        { l: 0.19, t: 0.25, r: 0.81, b: 0.35, fs: 34, chars: 96, heading: true },
        { l: 0.19, t: 0.36, r: 0.81, b: 0.50, fs: 16, chars: 260 },
      ],
    }));
    await writeFile(join(work, "wide-webcap-float.html"), `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1084px;top:350px;width:780px;height:290px;overflow:hidden;border-radius:12px">
        <img src="wide-webcap.png" style="position:absolute;left:-240px;top:-150px;width:1260px;height:709px">
      </div>
    </body></html>`);
    const smallWebcap = await call("graphic_render", { path: "wide-webcap-float.html", width: 1920, height: 1080, duration: 0.4 });
    expect(smallWebcap.isError, textOf(smallWebcap)).toBeFalsy();
    const smallWebcapOut = JSON.parse(textOf(smallWebcap));
    expect(smallWebcapOut.mediaId).toMatch(/^med_/);
    expect(smallWebcapOut.problems?.join(" ")).toContain("captured at 1920px CSS width");
    // The measurement alone: how to capture or show a page is a skill's to say.
    expect(smallWebcapOut.problems?.join(" ")).not.toMatch(/480|consider|crop/i);

    // Reusing an identical cached saved-style render preserves its readability warnings without re-rendering.
    const { styleGuide: warnGuide } = await api.createStyleGuide({ name: "warn-cards", instructions: "Float cards." });
    await api.updateStyleGuide(warnGuide.id, {
      graphics: [{
        id: "gfx_wide_card",
        name: "Floating article card",
        kind: "graphic",
        editableText: false,
        hasAlpha: true,
        duration: 0.4,
        width: 1920,
        height: 1080,
        html: `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
          <div style="position:absolute;left:1084px;top:350px;width:780px;height:290px;overflow:hidden;border-radius:12px">
            <img data-slot-src="screenshot" src="data:image/svg+xml;utf8,%3Csvg/%3E" style="position:absolute;left:-240px;top:-150px;width:1260px;height:709px">
          </div>
        </body></html>`,
      }],
    });
    const styleFirst = await call("graphic_render", {
      styleGuideId: warnGuide.id,
      graphicId: "gfx_wide_card",
      fields: { screenshot: { path: wideCapPng } },
      duration: 0.4,
    });
    expect(styleFirst.isError, textOf(styleFirst)).toBeFalsy();
    const styleFirstOut = JSON.parse(textOf(styleFirst));
    expect(styleFirstOut.problems?.join(" ")).toContain("captured at 1920px CSS width");
    const styleReused = await call("graphic_render", {
      styleGuideId: warnGuide.id,
      graphicId: "gfx_wide_card",
      fields: { screenshot: { path: wideCapPng } },
      duration: 0.4,
    });
    expect(styleReused.isError, textOf(styleReused)).toBeFalsy();
    const styleReusedOut = JSON.parse(textOf(styleReused));
    expect(styleReusedOut.mediaId).toBe(styleFirstOut.mediaId);
    expect(styleReusedOut.reused).toBe(true);
    expect(styleReusedOut.problems?.join(" ")).toContain("captured at 1920px CSS width");

    // 2b. Screen-recording PNG (with scarlet:media + cached screen-text OCR, even on a flat image) shrunk into a floating card -> warns!
    workspace.ctx.paths.ensureProject(projectId);
    const recMedia = workspace.ctx.repos.projects.putMedia(projectId, {
      id: "med_rec_ocr", name: "Screen.mp4", path: "screen.mp4", kind: "video", duration: 100, fps: 30, width: 3840, height: 2160, hasAudio: false,
    }, "ready");
    await writeFile(join(workspace.ctx.paths.waveforms(projectId), `${recMedia.id}.screen-text.json`), JSON.stringify({
      identity: screenText.screenTextIdentity(recMedia),
      chunks: {
        "0": [
          { start: 10, end: 20, text: "NSA Advises Immediate Transition to Post-Quantum Cryptography", confidence: 0.99, box: [0.22, 0.30, 0.78, 0.33] },
          { start: 10, end: 20, text: "FORT MEADE, Md. — NSA advises National Security Systems owners and vendors.", confidence: 0.99, box: [0.20, 0.37, 0.80, 0.39] },
          { start: 10, end: 20, text: "Delaying modernization exposes sensitive information and disrupts critical systems.", confidence: 0.99, box: [0.20, 0.40, 0.80, 0.42] },
          { start: 10, end: 20, text: "Frontier AI companies engaged with the government to responsibly disclose discoveries.", confidence: 0.99, box: [0.20, 0.46, 0.80, 0.48] },
        ],
      },
    }));
    const blankRecPng = join(work, "rec-ocr-frame.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=0x141414:s=3840x2160:d=1", "-frames:v", "1", blankRecPng]);
    await writeFile(blankRecPng, embedMediaMeta(await readFile(blankRecPng), { mediaId: recMedia.id, t: 12 }));
    await writeFile(join(work, "rec-ocr-float.html"), `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1084px;top:350px;width:780px;height:283px;overflow:hidden;border-radius:12px">
        <img src="rec-ocr-frame.png" style="position:absolute;left:-239px;top:-191px;width:1258px;height:708px">
      </div>
    </body></html>`);
    const smallOcr = await call("graphic_render", { path: "rec-ocr-float.html", width: 1920, height: 1080, duration: 0.4 });
    expect(smallOcr.isError, textOf(smallOcr)).toBeFalsy();
    const smallOcrOut = JSON.parse(textOf(smallOcr));
    expect(smallOcrOut.mediaId).toMatch(/^med_/);
    expect(smallOcrOut.problems?.join(" ")).toContain("from the screen recording");
    expect(smallOcrOut.problems?.join(" ")).toContain("renders with small text");

    // 3. Narrow web_capture PNG (width: 520) in the same floating card -> passes with no readability warning!
    const narrowHtml = join(work, "press-narrow.html");
    const narrowPng = join(work, "press-narrow.png");
    await writeFile(narrowHtml, `<!doctype html><html><body style="margin:0;width:520px;height:640px;background:#141414;color:#d0d0d0;font-family:Helvetica,Arial,sans-serif;padding:24px;box-sizing:border-box">
      <div style="font-size:13px;color:#b8b8b8">PRESS RELEASE | Dec. 2, 2026</div>
      <h1 style="font-size:32px;line-height:1.18;margin:10px 0 16px;color:#eee">NSA Advises Immediate Transition to Post-Quantum Cryptography</h1>
      <p style="font-size:17px;line-height:1.48;margin:0 0 14px">FORT MEADE, Md. — NSA advises National Security Systems owners, operators, and vendors to accelerate post-quantum cryptography.</p>
      <p style="font-size:17px;line-height:1.48;margin:0">Frontier AI companies engaged with the government to responsibly disclose recent discoveries impacting cryptographic security.</p>
    </body></html>`);
    const narrowShot = await renderGraphicStill({ htmlFile: narrowHtml, width: 520, height: 640, time: 0, outputWidth: 1040 });
    await writeFile(narrowPng, embedCaptureMeta(narrowShot.png, {
      cssWidth: 520,
      scale: 2,
      headingFontPx: 32,
      bodyFontPx: 17,
      contentWidth: 472,
      blocks: [
        { l: 0.05, t: 0.08, r: 0.95, b: 0.30, fs: 32, chars: 62, heading: true },
        { l: 0.05, t: 0.34, r: 0.95, b: 0.72, fs: 17, chars: 240 },
      ],
    }));
    await writeFile(join(work, "narrow-float.html"), `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:transparent">
      <div style="position:absolute;left:1084px;top:90px;width:780px;height:900px;overflow:hidden;border-radius:12px">
        <img src="press-narrow.png" style="width:780px;height:960px">
      </div>
    </body></html>`);
    const okNarrow = await call("graphic_render", { path: "narrow-float.html", width: 1920, height: 1080, duration: 0.4 });
    expect(okNarrow.isError, textOf(okNarrow)).toBeFalsy();
    expect(JSON.parse(textOf(okNarrow)).problems).toBeUndefined();

    // 4. Same wide desktop recording shown full-screen (Read a page) with a scale-in entrance -> passes with no warning!
    await writeFile(join(work, "wide-fullscreen-scalein.html"), `<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:#101010">
      <div id="card" style="position:absolute;left:128px;top:210px;width:1664px;height:620px;overflow:hidden;border-radius:12px;transform-origin:center">
        <img src="press-wide.png" style="position:absolute;left:-512px;top:-320px;width:2688px;height:1512px">
      </div>
      <script>
        window.scarletSeek = (t) => {
          const p = Math.min(1, Math.max(0, t / 0.2));
          const s = 0.45 + 0.55 * p;
          document.getElementById("card").style.transform = "scale(" + s.toFixed(3) + ")";
        };
        window.scarletSeek(0);
      </script>
    </body></html>`);
    const okFull = await call("graphic_render", { path: "wide-fullscreen-scalein.html", width: 1920, height: 1080, duration: 0.4 });
    expect(okFull.isError, textOf(okFull)).toBeFalsy();
    expect(JSON.parse(textOf(okFull)).problems).toBeUndefined();

    await rm(work, { recursive: true });
  }, process.platform === "win32" ? 180_000 : 60_000);
});
