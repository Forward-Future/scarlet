import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_HEADER } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { PEER_HEADER } from "../devices/origin.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { outputFolder } from "../services/headlessOutput.js";
import { storeVersion } from "../services/timeline.js";

let root: string, output: string, engine: ScarletApp, id: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-export-route-"));
  output = join(root, "exports");
  mkdirSync(output);
});
afterEach(async () => {
  await engine?.ctx.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function start(mode: "desktop" | "headless" | "export") {
  engine = createApp({
    dataDir: join(root, "library"), env: {}, log: () => {},
    headless: mode === "desktop" ? undefined : mode === "export" ? { exportDir: outputFolder(output) } : {},
    render: {
      ...scarletRenderAdapter,
      async renderFullCached(_project, _timeline, _cache, file) { writeFileSync(file, "finished video"); },
    },
  });
  id = engine.ctx.repos.projects.insert(createProject("Movie")).id;
  return engine.ctx;
}

function addTimeline() {
  const { ctx } = engine;
  ctx.repos.projects.putMedia(id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true }, "ready");
  const { version } = storeVersion(ctx, id, timelineFromKeepRanges(id, "camera", [{ start: 0, end: 30 }]), { parent: null });
  ctx.repos.projects.update(id, { head: version });
  return version;
}

function save(headers: Record<string, string> = {}, body: unknown = { out: "film.mp4" }, suffix = "", signal?: AbortSignal) {
  return engine.app.request(`/api/projects/${id}/headless-export${suffix}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(engine.ctx)}`, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body), signal,
  });
}

it("does not register unattended export in the desktop engine", async () => {
  start("desktop");
  expect((await save()).status).toBe(404);
});

it("requires a separate export folder even for a client with the library token", async () => {
  start("headless");
  expect((await save()).status).toBe(403);
});

describe.runIf(["linux", "darwin", "win32"].includes(process.platform))("with an approved output folder", () => {
  it("refuses peers, tasks, editor sessions and query tokens before starting a render", async () => {
    const ctx = start("export");
    addTimeline();
    const request = vi.spyOn(ctx.renders, "request");
    expect((await save({ [PEER_HEADER]: "1" })).status).toBe(403);
    expect((await save({ [TASK_HEADER]: "task" })).status).toBe(403);
    expect((await save({ Authorization: `Bearer ${editorToken(ctx)}` })).status).toBe(403);
    expect((await save({ Authorization: "" }, undefined, `?token=${accessToken(ctx)}`)).status).toBe(403);
    expect((await save({ Authorization: "" })).status).toBe(401);
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses an empty timeline, extra options, an invalid path or an unknown project", async () => {
    const ctx = start("export");
    const request = vi.spyOn(ctx.renders, "request");
    expect((await save()).status).toBe(400);
    addTimeline();
    expect((await save({}, { out: "film.mp4", overwrite: true })).status).toBe(400);
    expect((await save({}, { out: "../film.mp4" })).status).toBe(400);
    id = "prj_unknown";
    expect((await save()).status).toBe(404);
    expect(request).not.toHaveBeenCalled();
    expect(readdirSync(output)).toEqual([]);
  });

  it("exports the requested version even if a new timeline is approved during rendering", async () => {
    const ctx = start("export");
    const version = addTimeline();
    const release = vi.spyOn(ctx.renders, "release");
    vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_project, timeline, _cache, file) => {
      const next = storeVersion(ctx, id, timelineFromKeepRanges(id, "camera", [{ start: 5, end: 10 }]), { parent: version });
      ctx.repos.projects.update(id, { head: next.version });
      writeFileSync(file, timeline.version);
    });
    const result = await (await save()).json();
    expect(result).toMatchObject({ version, projectId: id, out: "film.mp4", renderId: expect.any(String) });
    expect(readFileSync(join(output, "film.mp4"), "utf8")).toBe(version);
    expect(ctx.repos.projects.header(id)?.head).not.toBe(version);
    expect(release).toHaveBeenCalledOnce();
    expect((await save()).status).toBe(409);
  });

  it("saves several mixes through the same folder checks", async () => {
    const ctx = start("export");
    const version = addTimeline();
    const outsideDir = join(root, "outside-dir");
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(output, "Movie - junction.mp4"), "junction");
    const outside = join(root, "outside.mp4");
    let hasFileSymlink = false;
    try {
      symlinkSync(outside, join(output, "Movie - link.mp4"));
      hasFileSymlink = true;
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException)?.code !== "EPERM" || process.env.CI) throw error;
    }
    ctx.db.prepare("INSERT INTO cut_branches (project_id, name, head) VALUES (?, 'Shorts', ?), (?, 'junction', ?)").run(id, version, id, version);
    if (hasFileSymlink) ctx.db.prepare("INSERT INTO cut_branches (project_id, name, head) VALUES (?, 'link', ?)").run(id, version);
    const { files } = await (await save({}, { mixes: "all", name: "{project} - {mix}" })).json();
    expect(files).toMatchObject([
      { mix: "Shorts", out: "Movie - Shorts.mp4", version, renderId: expect.any(String) },
      { mix: "junction", out: "Movie - junction.mp4", error: { message: expect.stringMatching(/already exists/i) } },
      ...(hasFileSymlink ? [{ mix: "link", out: "Movie - link.mp4", error: { message: expect.stringMatching(/already exists/i) } }] : []),
      { mix: "main", out: "Movie - main.mp4", version, renderId: expect.any(String) },
    ]);
    expect(existsSync(outside)).toBe(false);
    expect(readdirSync(outsideDir)).toEqual([]);
    expect(readdirSync(output).sort()).toEqual(["Movie - Shorts.mp4", "Movie - junction.mp4", ...(hasFileSymlink ? ["Movie - link.mp4"] : []), "Movie - main.mp4"]);
  });

  it("reports a late collision and preserves the file that won the race", async () => {
    const ctx = start("export");
    addTimeline();
    vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_project, _timeline, _cache, file) => {
      writeFileSync(join(output, "film.mp4"), "original");
      writeFileSync(file, "render");
    });
    expect(await (await save()).json()).toMatchObject({ error: { message: expect.stringMatching(/already exists/i) } });
    expect(readFileSync(join(output, "film.mp4"), "utf8")).toBe("original");
    expect(readdirSync(output)).toEqual(["film.mp4"]);
  });

  it("keeps a shared render alive when one client stops reading the response", async () => {
    const ctx = start("export");
    addTimeline();
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const encode = vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async (_project, _timeline, _cache, file) => {
      await gate;
      writeFileSync(file, "finished");
    });
    const release = vi.spyOn(ctx.renders, "release");
    try {
      const first = (await save()).body!.getReader();
      expect((await first.read()).done).toBe(false);
      const second = await save({}, { out: "second.mp4" });
      await first.cancel();
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      finish();
      expect(await second.json()).toMatchObject({ projectId: id, out: "second.mp4" });
      expect(encode).toHaveBeenCalledOnce();
      expect(readdirSync(output)).toEqual(["second.mp4"]);
    } finally { finish(); }
  });

  it("releases the render and writes nothing if the client disconnects", async () => {
    const ctx = start("export");
    addTimeline();
    const controller = new AbortController();
    const release = vi.spyOn(ctx.renders, "release");
    vi.spyOn(ctx.render, "renderFullCached").mockImplementation(async () => { controller.abort(); });
    const response = await save({}, undefined, "", controller.signal);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringMatching(/interrupted/i) } });
    expect(release).toHaveBeenCalledOnce();
    expect(readdirSync(output)).toEqual([]);
  });
});
