import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findChrome, hasChrome, resolveFfmpeg, resolveMediaFileAsync } from "@scarlet/render";
import { createProject, emptyTimeline, type Project } from "@scarlet/timeline";
import type { GraphicRenderResponse, Task, TaskAttachment, TaskPrompt } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import * as machine from "../services/machine.js";
import { appendTaskEvent, createTask, saveTask } from "../services/tasks.js";
import { purgeTrash } from "../services/trash.js";
import { storeVersion } from "../services/timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  // Isolate check-picture rendering from the host's live memory pressure.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  directory = mkdtempSync(join(tmpdir(), "scarlet-graphics-routes-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: hasChrome() ? { SCARLET_CHROME: findChrome() } : {}, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("Graphics", { width: 320, height: 180, fps: 10, aspect: "custom" }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
function api(method: string, path: string, body?: unknown) {
  return workspace.app.request("/api" + path, { method, body: body instanceof FormData ? body : JSON.stringify(body),
    headers: { ...auth(), ...(body !== undefined && !(body instanceof FormData) && { "Content-Type": "application/json" }) } });
}
async function attach(name: string, content: string, type = "text/plain") {
  const form = new FormData();
  form.append("file", new Blob([content], { type }), name);
  const res = await api("POST", `/projects/${project.id}/attachments`, form);
  expect(res.status).toBe(201);
  return (await res.json() as { attachment: TaskAttachment }).attachment;
}
async function prompt(task: Task) {
  const p = await (await api("GET", `/tasks/${task.id}/prompt`)).json() as TaskPrompt;
  return [p.systemPrompt, p.instruction].filter(Boolean).join("\n\n");
}

const LOWER_THIRD = `<!doctype html><html><head><style>html,body{margin:0;width:100%;height:100%;background:transparent}
.lt{position:absolute;left:8%;bottom:12%;padding:2% 3%;background:#c81e3c;color:#fff;font:bold 14px sans-serif;animation:in .4s both}
@keyframes in{from{opacity:0;transform:translateY(40%)}}</style></head><body><div class="lt">{{Name}}<br><small>{{Title}}</small></div></body></html>`;

describe("pages from the web", () => {
  it("captures only public pages on the web, never a file or the machine's own network", async () => {
    for (const url of ["file:///etc/passwd", "http://localhost:4317/api/projects", "http://127.0.0.1:9", "http://10.0.0.8/", "http://[::1]/", "http://[::ffff:127.0.0.1]:4317/", "http://[::ffff:a00:8]/", "http://[fd00::1]/",
      "http://192.168.1.20/admin", "http://169.254.169.254/latest", "chrome://settings", "javascript:alert(1)", "not a url", "http://printer.local/"]) {
      const res = await api("POST", `/projects/${project.id}/web-captures`, { url });
      expect([res.status, (await res.json() as { error: { code: string } }).error.code], url).toEqual([400, "bad_url"]);
    }
  });

  it("checks window size, scale and phrases before opening Chrome", async () => {
    for (const [body, code] of [
      [{ url: "https://example.com", width: 3840, height: 4000, scale: 4 }, "capture_too_large"],
      [{ url: "https://example.com", width: 1920, height: 1080, scale: 5 }, "bad_request"],
      [{ url: "https://example.com", locate: ["  "] }, "bad_request"],
      [{ url: "https://example.com", locate: ["a".repeat(301)] }, "bad_request"],
    ] as const) {
      const res = await api("POST", `/projects/${project.id}/web-captures`, body);
      expect(res.status).toBe(400);
      if (code === "capture_too_large") expect((await res.json() as { error: { code: string } }).error.code).toBe(code);
    }
  });

  it.skipIf(!hasChrome() || !process.env.SCARLET_TEST_WEB)("draws a public page, with its title and words", async () => {
    const res = await api("POST", `/projects/${project.id}/web-captures`, { url: "https://example.com", width: 800, height: 600, scale: 1 });
    expect(res.status).toBe(200);
    const shot = await res.json() as { png: string; title: string; width: number; height: number };
    expect([shot.title, shot.width, shot.height, Buffer.from(shot.png, "base64").subarray(1, 4).toString()]).toEqual(["Example Domain", 800, 600, "PNG"]);
    // Left to choose, a page's picture is 8K.
    const sharp = await (await api("POST", `/projects/${project.id}/web-captures`, { url: "https://example.com" })).json() as { png: string; width: number; height: number; scale: number };
    expect([sharp.width, sharp.height, sharp.scale, Buffer.from(sharp.png, "base64").readUInt32BE(16)]).toEqual([7680, 4320, 4, 7680]);
  });
});

describe("attachments", () => {
  it("copies in a file the desktop app names by its path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "att-"));
    const source = join(dir, "Style Guide.txt");
    writeFileSync(source, "Teal is the one accent.");
    const res = await api("POST", `/projects/${project.id}/attachments`, { path: source });
    expect(res.status).toBe(201);
    const { attachment } = await res.json();
    expect(attachment).toMatchObject({ name: "Style Guide.txt", size: 23 });
    expect(readFileSync(join(workspace.ctx.paths.attachments(project.id), attachment.id, "Style Guide.txt"), "utf8")).toBe("Teal is the one accent.");
    expect((await api("POST", `/projects/${project.id}/attachments`, { path: "relative.txt" })).status).toBe(404);
    const folderRes = await api("POST", `/projects/${project.id}/attachments`, { path: dir });
    expect(folderRes.status).toBe(400);
    expect(await folderRes.text()).toContain("Drop individual files rather than a folder.");
  });

  // Windows ignores a file mode of 0, and root reads through it, so neither can keep a file from being opened this way.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses a file it can see but not open, and keeps the engine running", async () => {
    const source = join(directory, "brief.md");
    writeFileSync(source, "Teal is the one accent.");
    chmodSync(source, 0);
    // What would have stopped the engine: cli.ts exits on it.
    const crashes: unknown[] = [];
    const crashed = (error: unknown) => { crashes.push(error); };
    process.on("uncaughtException", crashed);
    try {
      const answers: unknown[] = [];
      for (const kind of ["attachments", "references"]) {
        const res = await workspace.app.request(`/api/projects/${project.id}/${kind}`, { method: "POST", body: JSON.stringify({ path: source }),
          headers: { Authorization: `Bearer ${editorToken(workspace.ctx)}`, "Content-Type": "application/json" } });
        answers.push([kind, res.status, (await res.json() as { error: { message: string } }).error.message]);
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(crashes).toEqual([]);
      expect(answers).toEqual(["attachments", "references"].map(kind => [kind, 400, "Scarlet can’t read this file. Check its permissions, and that it isn’t open in another app."]));
    } finally {
      process.off("uncaughtException", crashed);
      chmodSync(source, 0o600);
    }
    // No empty attachment is left behind, and the file goes in once it can be read.
    expect(readdirSync(workspace.ctx.paths.attachments(project.id))).toEqual([]);
    expect((await api("POST", `/projects/${project.id}/attachments`, { path: source })).status).toBe(201);
  });

  it("recognizes audio and video attachments, probes them on read, and imports an attachment into project media", async () => {
    const sfx = await attach("whoosh.mp3", "fake-mp3", "audio/mpeg");
    const clip = await attach("broll.mp4", "fake-mp4", "video/mp4");
    expect(sfx.mime).toBe("audio/mpeg");
    expect(clip.mime).toBe("video/mp4");

    vi.spyOn(workspace.ctx.render, "probeMedia").mockImplementation(async file => file.endsWith(".mp3")
      ? { kind: "audio", duration: 2.5, hasAudio: true }
      : { kind: "video", duration: 8, width: 1920, height: 1080, fps: 30, hasAudio: true });
    vi.spyOn(workspace.ctx.render, "extractFrame").mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const readAudio = await (await api("POST", `/projects/${project.id}/documents/read`, { attachmentId: sfx.id })).json();
    expect(readAudio).toMatchObject({ name: "whoosh.mp3", mime: "audio/mpeg", media: { kind: "audio", duration: 2.5, hasAudio: true } });
    expect(readAudio.image).toBeUndefined();

    const readVideo = await (await api("POST", `/projects/${project.id}/documents/read`, { attachmentId: clip.id })).json();
    expect(readVideo).toMatchObject({ name: "broll.mp4", mime: "video/mp4", media: { kind: "video", duration: 8, width: 1920, height: 1080, fps: 30, hasAudio: true }, image: { mime: "image/jpeg" } });

    const imported = await api("POST", `/projects/${project.id}/media/import`, { attachmentId: sfx.id });
    expect(imported.status).toBe(201);
    const { media } = await imported.json() as { media: { id: string; name: string; kind: string } };
    expect(media).toMatchObject({ name: "whoosh.mp3", kind: "audio" });
    expect((await api("POST", `/projects/${project.id}/media/import`, { attachmentId: "att_missing" })).status).toBe(404);
  });
  it("keeps a file in the project's folder, gives a request its path and refuses one from another project", async () => {
    const guide = await attach("Brand Guide.md", "# Our style\nUse red.", "text/markdown");
    expect(guide).toMatchObject({ name: "Brand Guide.md", size: 20, mime: "text/markdown" });
    const stored = join(workspace.ctx.paths.attachments(project.id), guide.id, "Brand Guide.md");
    expect(readFileSync(stored, "utf8")).toBe("# Our style\nUse red.");

    const created = await api("POST", `/projects/${project.id}/tasks`, { agent: "claude", instruction: "this is our style guide", context: { attachments: [{ ...guide, size: 1 }] } });
    expect(created.status).toBe(201);
    const { task } = await created.json() as { task: Task };
    expect(task.context.attachments).toEqual([guide]);
    expect(await prompt(task)).toContain(`- File the editor attached: "Brand Guide.md" (text, 1 KB), attachment ${guide.id}, at ${stored}`);

    const other = workspace.ctx.repos.projects.insert(createProject("Other"));
    const refused = await api("POST", `/projects/${other.id}/tasks`, { agent: "claude", instruction: "use it", context: { attachments: [guide] } });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("attached in this project");
  });

  it("keeps the marks drawn on a frame with the request, tells the model what and where they are, and wants their picture attached", async () => {
    const frame = await attach("Marked frame 0.07.png", "png", "image/png");
    const marks = [{ kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }];
    const created = await api("POST", `/projects/${project.id}/tasks`, { agent: "claude", instruction: "blur this",
      context: { attachments: [frame], pictureMarks: { attachmentId: frame.id, time: 7, marks } } });
    expect(created.status).toBe(201);
    const { task } = await created.json() as { task: Task };
    expect(task.context.pictureMarks).toEqual({ attachmentId: frame.id, time: 7, marks });
    expect(await prompt(task)).toContain(`- The editor drew a mark on the picture at timeline 7.00 s (0:07.00), in fractions of the frame from its top left: a box over 0.10–0.40 across and 0.20–0.60 down. The frame with the marks drawn on it is attachment ${frame.id} ("Marked frame 0.07.png").`);
    const unattached = await api("POST", `/projects/${project.id}/tasks`, { agent: "claude", instruction: "blur this",
      context: { pictureMarks: { attachmentId: frame.id, time: 7, marks } } });
    expect(unattached.status).toBe(400);
    expect(await unattached.text()).toContain("Mark the frame again");
  });

  it("keeps the files sent with an answer with the request, as its own files are, and tells the run of them the same way", async () => {
    const guide = await attach("Brand Guide.md", "# Our style\nUse red.", "text/markdown");
    const logo = await attach("logo-white.png", "png", "image/png");
    const frame = await attach("Marked frame 0.07.png", "png", "image/png");
    const created = await api("POST", `/projects/${project.id}/tasks`, { agent: "claude", instruction: "Make the logo smaller.", context: { attachments: [guide] } });
    const { task } = await created.json() as { task: Task };
    const answer = (body: object) => api("POST", `/tasks/${task.id}/answer`, { text: "By a third, and use this logo instead.", ...body });
    // Nothing is asked yet: the answer is refused, and its file isn't kept.
    expect((await answer({ attachments: [logo] })).status).toBe(409);
    expect(workspace.ctx.repos.tasks.get(task.id)!.context.attachments).toEqual([guide]);
    const ask = () => appendTaskEvent(workspace.ctx, { ...workspace.ctx.repos.tasks.get(task.id)!, state: "running" }, { type: "question", text: "Smaller by how much?" });
    ask();
    // A file from another project, or a marked frame whose picture isn't attached, is refused as on a request.
    const other = workspace.ctx.repos.projects.insert(createProject("Other"));
    const elsewhere = await (await api("POST", `/projects/${other.id}/attachments`, (() => { const form = new FormData(); form.append("file", new Blob(["x"]), "other.txt"); return form; })())).json() as { attachment: TaskAttachment };
    const refused = await answer({ attachments: [elsewhere.attachment] });
    expect([refused.status, (await refused.text()).includes("attached in this project")]).toEqual([400, true]);
    const marks = [{ kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }];
    const unattached = await answer({ pictureMarks: { attachmentId: frame.id, time: 7, marks } });
    expect([unattached.status, (await unattached.text()).includes("Mark the frame again")]).toEqual([400, true]);
    expect(workspace.ctx.repos.tasks.get(task.id)!.state).toBe("waiting_for_user");
    // The answer's file and marked frame join the request's own, stored as they are, and the request runs again.
    const answered = await answer({ attachments: [{ ...logo, size: 1 }, frame], pictureMarks: { attachmentId: frame.id, time: 7, marks } });
    expect(answered.status).toBe(200);
    const kept = (await answered.json() as { task: Task }).task;
    expect([kept.state, kept.context.attachments, kept.context.pictureMarks]).toEqual(["queued", [guide, logo, frame], { attachmentId: frame.id, time: 7, marks }]);
    const told = await prompt(kept);
    const stored = (file: TaskAttachment) => join(workspace.ctx.paths.attachments(project.id), file.id, file.name);
    expect(told).toContain(`- File the editor attached: "Brand Guide.md" (text, 1 KB), attachment ${guide.id}, at ${stored(guide)}`);
    expect(told).toContain(`- File the editor attached: "logo-white.png" (image, 1 KB), attachment ${logo.id}, at ${stored(logo)}`);
    expect(told).toContain(`The frame with the marks drawn on it is attachment ${frame.id} ("Marked frame 0.07.png").`);
    // A second answer adds its file once, and a frame marked for it is one more file: the first marks stay described.
    ask();
    const again = await attach("Marked frame 0.09.png", "png", "image/png");
    const second = await (await answer({ attachments: [logo, again], pictureMarks: { attachmentId: again.id, time: 9, marks } })).json() as { task: Task };
    expect([second.task.context.attachments, second.task.context.pictureMarks?.attachmentId]).toEqual([[guide, logo, frame, again], frame.id]);
  });

  it("reads a text attachment back, and goes when its project is removed for good", async () => {
    const note = await attach("notes.txt", "Accent #E11D48");
    const read = await api("POST", `/projects/${project.id}/documents/read`, { attachmentId: note.id });
    expect(await read.json()).toMatchObject({ name: "notes.txt", text: "Accent #E11D48", mime: "text/plain" });
    expect((await api("DELETE", `/projects/${project.id}`)).status).toBe(200);
    purgeTrash(workspace.ctx, Date.now() + 31 * 24 * 60 * 60 * 1000);
    while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]);
    expect(existsSync(workspace.ctx.paths.attachments(project.id))).toBe(false);
  });

  it("sandboxes attachment downloads and forces active types like HTML and SVG to download", async () => {
    const html = await attach("poc.html", "<script>alert(1)</script>", "text/html");
    const svg = await attach("icon.svg", "<svg xmlns='http://www.w3.org/2000/svg'/>", "image/svg+xml");
    const png = await attach("frame.png", "png", "image/png");
    for (const active of [html, svg]) {
      const res = await api("GET", `/projects/${project.id}/attachments/${active.id}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
      expect(res.headers.get("Content-Disposition")).toBe("attachment");
      expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    const img = await api("GET", `/projects/${project.id}/attachments/${png.id}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("Content-Type")).toBe("image/png");
    expect(img.headers.get("Content-Disposition")).toBeNull();
    expect(img.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(img.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("the style guide", () => {
  it("is one per project, comes back with the project and goes in every request's prompt there", async () => {
    const pasted = await api("PUT", `/projects/${project.id}/style-guide`, { name: "House style", text: "Titles in Inter Bold, white on #111." });
    expect(pasted.status).toBe(200);
    let detail = await (await api("GET", `/projects/${project.id}`)).json() as { project: Project };
    expect(detail.project.styleGuide).toMatchObject({ name: "House style", text: "Titles in Inter Bold, white on #111." });
    const task = createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "add a title", createdBy: { type: "human", name: "Ed" } });
    expect(await prompt(task)).toContain("# Style guide\n\nThe editor gave this project a style guide, \"House style\".\n\nTitles in Inter Bold, white on #111.");

    // A file replaces the pasted guide: it is copied out of its attachment and the agent is told where it is.
    const pdf = await attach("Brand.pdf", "%PDF-1.4 fixture", "application/pdf");
    expect((await api("PUT", `/projects/${project.id}/style-guide`, { name: "Brand.pdf", attachmentId: pdf.id })).status).toBe(200);
    detail = await (await api("GET", `/projects/${project.id}`)).json() as { project: Project };
    expect(detail.project.styleGuide).toMatchObject({ name: "Brand.pdf", file: "style-guide/Brand.pdf" });
    expect(detail.project.styleGuide?.text).toBeUndefined();
    const file = join(workspace.ctx.paths.project(project.id), "style-guide", "Brand.pdf");
    expect(readFileSync(file, "utf8")).toBe("%PDF-1.4 fixture");
    expect(await prompt(task)).toContain(`"Brand.pdf".\n\nIt is in the PDF at ${file}.`);

    // The list of projects stays light.
    const list = await (await api("GET", "/projects")).json() as { projects: Array<Record<string, unknown>> };
    expect(list.projects[0]!.styleGuide).toBeUndefined();

    expect((await api("DELETE", `/projects/${project.id}/style-guide`)).status).toBe(200);
    detail = await (await api("GET", `/projects/${project.id}`)).json() as { project: Project };
    expect(detail.project.styleGuide).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(await prompt(task)).not.toContain("# Style guide");
  });
});

it("says what is wrong with a graphic's files or options after all of them have arrived, over a real connection", async () => {
  // Answered while its pictures were still on their way, two of six refused pages heard only that the connection closed.
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: workspace.app.fetch }) as Server;
  if (!server.listening) await once(server, "listening");
  const send = async (options: object, name: string) => {
    const form = new FormData();
    form.append("options", JSON.stringify(options));
    form.append("html", new Blob(["<p>Post</p>"], { type: "text/html" }), "index.html");
    for (const file of [name, "large.png"]) form.append("asset", new Blob([Buffer.alloc(24 * 1024 * 1024, 7)]), file);
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${project.id}/graphics`, { method: "POST", headers: auth(), body: form });
    return [res.status, (await res.json() as { error: { code: string } }).error.code];
  };
  try {
    expect(await send({ duration: 2 }, "../post.png")).toEqual([400, "bad_asset"]);
    expect(await send({ duration: "long" }, "post.png")).toEqual([400, "bad_options"]);
  } finally { server.close(); }
});

describe.skipIf(!hasChrome())("graphics", () => {
  async function render(options: Record<string, unknown>, html?: string) {
    const form = new FormData();
    form.append("options", JSON.stringify(options));
    if (html) form.append("html", new Blob([html], { type: "text/html" }), "index.html");
    const res = await api("POST", `/projects/${project.id}/graphics`, form);
    return { status: res.status, body: await res.json() as GraphicRenderResponse & { media?: { id: string; kind: string; hasAlpha: boolean; graphic?: { source: string } } } };
  }

  it("stretches the original clock and reports text evidence without changing the source", async () => {
    const html = `<body style="background:white"><div id="footer" dir="rtl" style="width:55px;height:20px;overflow:hidden;color:#aaa;font:16px sans-serif">متن فارسی طولانی</div>
      <div id="dot" style="position:absolute;width:40px;height:40px;background:red"></div>
      <script>window.scarletSeek = t => document.getElementById("dot").style.left = (t*200)+"px"</script>`;
    const first = await render({ duration: 0.5 }, html);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const revised = await render({ basedOn: first.body.media!.id, retime: "stretch", duration: 1, checkTimes: [0.6] });
    expect(revised.status, JSON.stringify(revised.body)).toBe(201);
    expect(revised.body.media!.graphic).toMatchObject({ animationSeconds: 0.5 });
    expect(revised.body.problems.join(" ")).toMatch(/0.60 s · #footer: text extends/);
    expect(revised.body.problems.join(" ")).toContain("contrast 2.32:1");
  }, 30000);

  it("keeps a stretched graphic's pace when its words or its length change", async () => {
    // The dot crosses the page in half a second, as written.
    const html = `<body style="margin:0;background:white"><p>Old words</p><div id="dot" style="position:absolute;top:100px;width:20px;height:20px;background:red"></div>
      <script>window.scarletSeek = t => document.getElementById("dot").style.left = Math.min(300, t * 600) + "px"</script>`;
    const first = await render({ duration: 0.5 }, html);
    const stretched = await render({ basedOn: first.body.media!.id, retime: "stretch", duration: 2 });
    expect(stretched.status, JSON.stringify(stretched.body)).toBe(201);
    // Where the dot is a second in: halfway across once it is stretched to two seconds.
    const dotAt = async ({ body }: Awaited<ReturnType<typeof render>>) => {
      const file = await resolveMediaFileAsync(workspace.ctx.paths.media(project.id), workspace.ctx.repos.projects.getMedia(body.media!.id)!);
      const row = execFileSync(resolveFfmpeg(), ["-v", "error", "-ss", "1", "-i", file!, "-frames:v", "1", "-vf", "crop=320:1:0:110,format=rgb24", "-f", "rawvideo", "-"]);
      return Array.from({ length: 320 }, (_, x) => x).find(x => row[x * 3]! > 150 && row[x * 3 + 1]! < 100);
    };
    expect(await dotAt(stretched)).toBe(150);
    const reworded = await render({ basedOn: stretched.body.media!.id, replacements: [{ find: "Old", replace: "New" }] });
    expect(reworded.status, JSON.stringify(reworded.body)).toBe(201);
    expect(await dotAt(reworded)).toBe(150);
    expect(reworded.body.media!.graphic).toMatchObject({ animationSeconds: 0.5 });
    // A second longer, it still takes two seconds to cross.
    const longer = await render({ basedOn: reworded.body.media!.id, duration: 3, replacements: [{ find: "New", replace: "Newer" }] });
    expect(longer.status, JSON.stringify(longer.body)).toBe(201);
    expect(await dotAt(longer)).toBe(150);
    // A page of its own has a clock of its own.
    const rewritten = await render({ basedOn: longer.body.media!.id, duration: 2 }, html);
    expect(rewritten.status, JSON.stringify(rewritten.body)).toBe(201);
    expect(await dotAt(rewritten)).toBe(300);
  }, 60000);

  it("reports separated punctuation in a mixed-direction line and collisions in a row", async () => {
    const result = await render({ duration: 1 }, `<body style="background:white">
      <div dir="rtl" id="line" style="white-space:pre">فارسی (\nEnglish)</div>
      <div style="display:flex"><div id="left" style="min-width:0;width:10px">Overflow</div><div>Right</div></div>`);
    expect(result.body.problems.join(" ")).toContain("#line: punctuation separated");
    expect(result.body.problems.join(" ")).toContain("#left: text overlaps");
  }, 15000);

  it("samples a layout without leaving a source, media or timeline edit, then renders the real motion", async () => {
    const page = LOWER_THIRD.replace("{{Name}}", "Daniel").replace("{{Title}}", "Host");
    const options = { duration: 1.01, pictures: true, checkTimes: [0.8, 0, 0.8, 1.01], keepClear: [[0, 0, 100, 100]] };
    const form = new FormData();
    form.append("options", JSON.stringify(options));
    form.append("html", new Blob([page], { type: "text/html" }), "index.html");
    const { ctx } = workspace;
    const before = ctx.repos.projects.get(project.id);
    const job = await api("POST", `/projects/${project.id}/graphics/preview?wait=0`, form);
    expect(job.status).toBe(202);
    const { jobId } = await job.json() as { jobId: string };
    const res = await api("GET", `/projects/${project.id}/graphics/jobs/${jobId}?wait=20`);
    expect(res.status).toBe(200);
    const preview = await res.json() as GraphicRenderResponse;
    expect(preview).toMatchObject({ previewOnly: true, missingFonts: [], keepClear: options.keepClear });
    expect(preview.media).toBeUndefined();
    expect(preview.source).toBeUndefined();
    // 1.01 seconds at 10 fps ends on frame 9, even for a check requested at the very end.
    expect(preview.checks.map(c => c.time)).toEqual([0.8, 0, 0.8, 0.9]);
    expect(preview.checks[0]!.jpeg).toBeTruthy();
    expect(preview.checks[0]!.box).toMatchObject({ left: expect.closeTo(0.08, 1) });
    expect(preview.checks[0]!.coveredPercent![0]).toBeGreaterThan(0);
    expect(preview.checks[1]!.box).toBeNull();
    expect(preview.checks[2]).toEqual(preview.checks[0]);
    expect(ctx.repos.projects.get(project.id)).toEqual(before);
    expect(existsSync(ctx.paths.graphics(project.id))).toBe(false);
    expect(readdirSync(ctx.paths.tmp).filter(file => file.startsWith("graphic-"))).toEqual([]);
    const final = await render(options, page);
    expect(final.status).toBe(201);
    expect(final.body.previewOnly).toBeUndefined();
    expect(final.body.checks.map(c => c.time)).toEqual(preview.checks.map(c => c.time));
    expect(final.body.checks.at(-1)?.box).toMatchObject({ left: expect.closeTo(0.08, 1) });
    expect(final.body.media).toMatchObject({ kind: "graphic", hasAlpha: true });
    expect(final.body.source && readFileSync(final.body.source, "utf8")).toBe(page);
    expect(ctx.repos.projects.listMedia(project.id)).toHaveLength(1);
  });

  it("samples a template without importing the preview or walking through the whole animation", async () => {
    const form = new FormData();
    form.append("options", JSON.stringify({ duration: 120, checkTimes: [80, 10, 80], pictures: true }));
    form.append("html", new Blob(['<!doctype html><html style="width:160px;height:90px"><body><script>window.scarletSeek=t=>{document.body.style.background=t>60?"red":"transparent"}</script>']), "index.html");
    const res = await api("POST", `/projects/${project.id}/graphics/preview`, form);
    const body = await res.json() as GraphicRenderResponse;
    expect(res.status).toBe(200);
    expect(body.previewOnly).toBe(true);
    expect(body.media).toBeUndefined();
    expect(body.layout).toMatchObject({ pixelWidth: project.settings.width, rootWidth: 160, rootHeight: 90 });
    expect(body.problems.join(" ")).toContain("160×90 CSS pixels in a 320×180 viewport");
    expect(body.checks.map(c => c.time)).toEqual([80, 10, 80]);
    expect(body.checks.map(c => !!c.box)).toEqual([true, false, true]);
    expect(workspace.ctx.repos.projects.listMedia(project.id)).toHaveLength(0);
  });

  it("says of a layout check only what its few moments show, and nothing of a size the page doesn't set", async () => {
    const form = new FormData();
    form.append("options", JSON.stringify({ duration: 5, checkTimes: [2] }));
    // Every part is placed, and its line types on from 1 to 2.5 s.
    form.append("html", new Blob([`<!doctype html><body style="margin:0"><div id="line" style="position:absolute;left:10px;top:20px;width:0;white-space:nowrap;overflow:hidden;background:#123;color:#fff;font:16px Helvetica,Arial">The bill fell by half</div>
      <script>window.scarletSeek=t=>{line.style.width=170*Math.max(0,Math.min(1,(t-1)/1.5))+"px"}</script>`]), "index.html");
    const { problems, textUnread } = await (await api("POST", `/projects/${project.id}/graphics/preview`, form)).json() as GraphicRenderResponse;
    expect(problems.join(" ")).toContain("“The bill fell by half” doesn't show whole at the moments checked: its box has room for");
    expect(problems.join(" ")).not.toMatch(/never shows whole|template root/);
    // No reader in a test: its words weren't measured, and the answer doesn't pass for "they are fine".
    expect(textUnread).toEqual(["height"]);
  });

  it("draws a page into a graphic with alpha, keeps its page beside it and reads it back", async () => {
    const page = LOWER_THIRD.replace("{{Name}}", "Daniel").replace("{{Title}}", "Host");
    const { status, body } = await render({ duration: 1, name: "Lower third", pictures: true }, page);
    expect(status).toBe(201);
    expect(body.media).toMatchObject({ kind: "graphic", hasAlpha: true, name: "Lower third.mov", graphic: { source: expect.stringMatching(/^graphics\/gfx_\w+\/index\.html$/) } });
    expect(body.missingFonts).toEqual([]);
    expect(body.checks).toHaveLength(3);
    expect(body.checks[1]!.box).toMatchObject({ left: expect.closeTo(0.08, 1) });
    expect(body.checks[1]!.jpeg).toBeTruthy();
    expect(readFileSync(body.source!, "utf8")).toBe(page);
    const source = await (await api("GET", `/projects/${project.id}/graphics/${body.media!.id}`)).json() as { html: string; duration: number };
    expect(source).toMatchObject({ html: page, duration: expect.closeTo(1, 1) });
  });

  it("keeps a linked attachment with the graphic, and a revision carries it over", async () => {
    const svg = await attach("logo.svg", `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#0f0"/></svg>`, "image/svg+xml");
    const linked = join(workspace.ctx.paths.attachments(project.id), svg.id, "logo.svg");
    const first = await render({ duration: 0.5 }, `<img src="${pathToFileURL(linked).href}" style="position:absolute;left:0;top:0">`);
    expect(first.status).toBe(201);
    const html = readFileSync(first.body.source!, "utf8");
    const copy = /src="(linked\/[^"]+)"/.exec(html)![1]!;
    expect(readFileSync(join(first.body.source!, "..", copy), "utf8")).toContain("#0f0");
    expect(first.body.checks[0]!.box).toMatchObject({ left: 0, top: 0, right: expect.closeTo(0.125, 2) });

    const revised = await render({ basedOn: first.body.media!.id, duration: 0.5 }, `<img src="${copy}" style="position:absolute;right:0;bottom:0">`);
    expect(revised.status).toBe(201);
    expect(revised.body.problems).toEqual([]);
    expect(revised.body.checks[0]!.box).toMatchObject({ right: 1, bottom: 1 });
    expect(revised.body.media!.id).not.toBe(first.body.media!.id);
  });

  // A model gave a card it had drawn from a saved design a new crop, twice, and was told the card had no fields (2026-12-15).
  it("draws a card from a saved design again with new words in one of its blanks, the others as they were", async () => {
    const { styleGuide } = await (await api("POST", "/style-guides", { name: "blanks" })).json() as { styleGuide: { id: string } };
    expect((await api("PUT", `/style-guides/${styleGuide.id}`, { graphics: [{ id: "gfx_l", name: "Lower third", kind: "graphic", html: LOWER_THIRD, usageRule: "", duration: 0.5 }] })).status).toBe(200);
    const first = await render({ styleGuideId: styleGuide.id, graphicId: "gfx_l", duration: 0.5, fields: { Name: "Daniel & co", Title: "Host" } });
    expect(first.status).toBe(201);
    // The same drawing at the same size is used again. At another its words are another size, and so is what is said of them.
    const drawnAgain = async (shownAt: number) => (await render({ styleGuideId: styleGuide.id, graphicId: "gfx_l", duration: 0.5, fields: { Name: "Daniel & co", Title: "Host" }, shownAt })).body.media!.id;
    const small = await drawnAgain(0.35);
    expect(small).not.toBe(first.body.media!.id);
    expect(await drawnAgain(0.35)).toBe(small);
    const again = await render({ basedOn: first.body.media!.id, fields: { Title: "Editor" } });
    expect(again.status).toBe(201);
    expect(readFileSync(again.body.source!, "utf8")).toContain("Daniel &amp; co<br><small>Editor</small>");
    // Asked for again with only a new length, it is the same page.
    const longer = await render({ basedOn: first.body.media!.id, duration: 1 });
    expect(longer.status).toBe(201);
    expect(longer.body.media!.duration).toBeCloseTo(1, 1);
    expect(readFileSync(longer.body.source!, "utf8")).toContain("Daniel &amp; co<br><small>Host</small>");
    expect(longer.body.problems.join(" ")).not.toContain("Drew the same page again");
    expect((await render({ basedOn: first.body.media!.id, name: "Copy" })).body.problems.join(" ")).toContain("Drew the same page again");
    const wrong = await render({ basedOn: first.body.media!.id, fields: { Side: "left" } });
    expect(wrong.status).toBe(400);
    expect(JSON.stringify(wrong.body)).toContain("Available slots: Name, Title.");
  });

  it("shows missing-font checks over the saved edit at the requested moments without adding media", async () => {
    const { ctx } = workspace;
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [{ kind: "color", id: "background", timelineIn: 0, timelineOut: 6, enabled: true, color: "blue", opacity: 1 }];
    const { version } = storeVersion(ctx, project.id, timeline, { parent: null });
    ctx.repos.projects.update(project.id, { head: version });
    const page = `<!doctype html><style>
      div{position:absolute;left:0;top:0;width:25%;height:100%;background:red;font:16px "Missing Graphic Font",sans-serif}
      </style><div>Hi</div><script>window.scarletSeek = t => document.querySelector("div").style.left = t >= 1 ? "75%" : "0"</script>`;
    const { status, body } = await render({ duration: 2, checkAt: 2, checkTimes: [5, 0, 1], pictures: true, keepClear: [[0, 0, 25, 100]] }, page);
    expect(status).toBe(200);
    expect(body).toMatchObject({ checkVersion: version, checkAt: 2, missingFonts: [{ family: "Missing Graphic Font", sample: "Hi" }] });
    expect(body.checks.map(check => check.time)).toEqual([1.9, 0, 1]);
    expect(body.checks.map(check => check.coveredPercent)).toEqual([[0], [100], [0]]);
    expect(body.checks.every(check => check.backgroundJpeg && check.jpeg && check.backgroundJpeg !== check.jpeg)).toBe(true);
    expect(body.checks[0]!.jpeg).not.toBe(body.checks[1]!.jpeg);
    expect(body.media).toBeUndefined();
    expect(body.source).toBeUndefined();
    expect(ctx.repos.projects.get(project.id)!.head).toBe(version);
    expect(ctx.repos.projects.listMedia(project.id)).toEqual([]);
  });

  it("doesn't add a graphic whose font is missing", async () => {
    const { status, body } = await render({ duration: 0.5 }, `<div style="font-family:'Nope Sans Pro';color:#fff">Hi</div>`);
    expect(status).toBe(200);
    expect(body.media).toBeUndefined();
    expect(body.missingFonts).toEqual([{ family: "Nope Sans Pro", sample: "Hi" }]);
    expect(workspace.ctx.repos.projects.listMedia(project.id)).toEqual([]);
    expect(existsSync(workspace.ctx.paths.graphics(project.id)) ? (await import("node:fs")).readdirSync(workspace.ctx.paths.graphics(project.id)) : []).toEqual([]);
  });
});

describe("what a run may change", () => {
  it("keeps a skill's run, and a run that has ended, from adding attachments", async () => {
    const editor = { type: "human", name: "Ed" } as const;
    const skill = createTask(workspace.ctx, { projectId: project.id, kind: "skill_edit", agent: "claude", instruction: "Shorter pauses", state: "running", createdBy: editor });
    const edit = createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten it", state: "running", createdBy: editor });
    const startedAt = new Date().toISOString();
    for (const task of [skill, edit]) saveTask(workspace.ctx, { ...task, startedAt });
    const as = (taskId: string, started: string) => ({ "X-Scarlet-Task": taskId, "X-Scarlet-Task-Started-At": started });
    const send = (method: string, path: string, headers: Record<string, string>, body?: FormData) =>
      workspace.app.request("/api" + path, { method, body, headers: { ...auth(), ...headers } });
    const form = () => { const f = new FormData(); f.append("file", new Blob(["notes"], { type: "text/plain" }), "notes.txt"); return f; };

    expect((await send("POST", `/projects/${project.id}/attachments`, as(skill.id, startedAt), form())).status).toBe(403);
    expect((await send("POST", `/projects/${project.id}/attachments`, as(edit.id, "2020-01-01T00:00:00.000Z"), form())).status).toBe(409);
    // The edit's own live run, and the editor, may.
    expect((await send("POST", `/projects/${project.id}/attachments`, as(edit.id, startedAt), form())).status).toBe(201);
    expect((await send("POST", `/projects/${project.id}/attachments`, {}, form())).status).toBe(201);
  });
});

describe("template field error messages", () => {
  it("names every unknown field and unmatched replacement instead of truncating with index", async () => {
    const sg = await api("POST", "/style-guides", { name: "quote-test" });
    expect(sg.status).toBe(201);
    const { styleGuide } = await sg.json() as { styleGuide: { id: string } };
    const upd = await api("PUT", `/style-guides/${styleGuide.id}`, {
      graphics: [{
        id: "gfx_q",
        name: "Read a page",
        kind: "graphic",
        editableText: true,
        html: "<div>{{headline}}</div>",
        usageRule: "",
      }],
    });
    expect(upd.status).toBe(200);

    const sendGraphic = async (options: Record<string, unknown>) => {
      const form = new FormData();
      form.append("options", JSON.stringify(options));
      const res = await api("POST", `/projects/${project.id}/graphics`, form);
      return { status: res.status, body: await res.json() as { error?: { code?: string; message?: string } } };
    };

    const badFields = await sendGraphic({
      styleGuideId: styleGuide.id,
      graphicId: "gfx_q",
      duration: 3,
      fields: { headline: "Hi", side: "right", ink: "dark" },
    });
    expect(badFields.status).toBe(400);
    expect(badFields.body.error?.code).toBe("unknown_graphic_fields");
    expect(badFields.body.error?.message).toContain("“side”, “ink”");
    expect(badFields.body.error?.message).not.toContain("“…”");

    const badReplace = await sendGraphic({
      styleGuideId: styleGuide.id,
      graphicId: "gfx_q",
      duration: 3,
      replacements: [{ find: "Not Present", replace: "X" }],
    });
    expect(badReplace.status).toBe(400);
    expect(badReplace.body.error?.code).toBe("unmatched_replacements");
    expect(badReplace.body.error?.message).toContain("“Not Present”");
    expect(badReplace.body.error?.message).not.toContain("“…”");
  });
});
