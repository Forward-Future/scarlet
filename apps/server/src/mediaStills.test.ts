import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { COLOR_READ, MissingFilterError } from "@scarlet/render";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { scarletRenderAdapter } from "./render/scarletRender.js";
import { readMissingStills } from "./services/mediaStills.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;
const probed: string[] = [];
/** What happens once, while a picture is read. */
let duringRead: (() => void) | undefined;
const files: Record<string, Pick<MediaAsset, "width" | "height" | "still">> = {
  "phone.heic": { width: 4032, height: 3024, still: { tiled: true, turnRead: true } },
  "sideways.heic": { width: 3024, height: 4032, still: { tiled: true, turnRead: true } },
  "portrait.jpg": { width: 1080, height: 1920, still: { turned: true } },
  "chart.png": { width: 800, height: 600, still: {} },
  "earlier.png": { width: 640, height: 480, still: {} },
};

const start = () => {
  workspace = createApp({
    dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {},
    render: {
      ...scarletRenderAdapter,
      async probeMedia(path) {
        const name = basename(path);
        probed.push(name);
        duringRead?.();
        duringRead = undefined;
        if (!files[name]) throw new MissingFilterError("tile grid", "Update FFmpeg.");
        return { duration: 0, hasAudio: false, kind: "image", ...files[name] };
      },
    },
  });
};
const settle = async () => { while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]); };

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-media-stills-"));
  probed.length = 0;
  duringRead = undefined;
  delete files["waiting.heic"];
  start();
  project = workspace.ctx.repos.projects.insert(createProject("Pictures"));
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("reads once more the pictures saved at one tile's size or with their sides swapped, and tells the open project", async () => {
  const { ctx } = workspace;
  const add = (id: string, path: string, rest: Partial<MediaAsset> = {}, to = project.id) =>
    ctx.repos.projects.putMedia(to, { id, kind: "image", name: id, path, duration: 0, width: 512, height: 512, ...rest }, "ready");
  // A project nobody has worked on lately waits for the others.
  const earlier = ctx.repos.projects.insert(createProject("Earlier"));
  add("earlier", "earlier.png", {}, earlier.id);
  ctx.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run("2026-01-01T00:00:00.000Z", earlier.id);
  add("phone", "phone.heic");
  add("portrait", "portrait.jpg", { width: 1920, height: 1080 });
  // One in tiles that was read before Scarlet knew where FFmpeg 9.1 says how it is turned, and one read since.
  add("sideways", "sideways.heic", { width: 4032, height: 3024, still: { tiled: true } });
  add("read", "read.heic", { width: 3024, height: 4032, still: { tiled: true, turnRead: true } });
  add("chart", "chart.png", { kind: "graphic", width: 800, height: 600, hasAlpha: true });
  // This FFmpeg reads one tile of it: as it was, until one that reads the whole photo is installed.
  add("waiting", "waiting.heic");
  add("known", "known.jpg", { still: {} });
  add("title", "title.png", { kind: "graphic", graphic: { source: "graphics/gfx_1/index.html" } });
  add("logo", "logo.mov", { kind: "graphic", duration: 2, fps: 30 });
  add("camera", "camera.mp4", { kind: "video", duration: 2, fps: 30, color: { read: COLOR_READ } });
  const updated: string[] = [];
  const listen = (event: Parameters<typeof ctx.bus.publish>[0]) => { if (event.type === "media.updated") updated.push(event.media.id); };
  ctx.bus.on("ws", listen);

  await readMissingStills(ctx);
  ctx.bus.off("ws", listen);
  expect(probed).toEqual(["phone.heic", "portrait.jpg", "sideways.heic", "chart.png", "waiting.heic", "earlier.png"]);
  const saved = (id: string) => { const { width, height, still } = workspace.ctx.repos.projects.getMedia(id)!; return { width, height, still }; };
  expect(saved("phone")).toEqual(files["phone.heic"]);
  expect(saved("portrait")).toEqual(files["portrait.jpg"]);
  expect(saved("sideways")).toEqual(files["sideways.heic"]);
  expect(saved("chart")).toEqual(files["chart.png"]);
  expect(saved("waiting")).toEqual({ width: 512, height: 512 });
  expect(updated).toEqual(["phone", "portrait", "sideways", "chart", "earlier"]);

  // It is tried once by each engine, which reads what is left as it starts.
  await readMissingStills(ctx);
  expect(probed.slice(6)).toEqual([]);
  await ctx.close();
  files["waiting.heic"] = { width: 2048, height: 1536, still: { tiled: true, turnRead: true } };
  start();
  await settle();
  expect(probed.slice(6)).toEqual(["waiting.heic"]);
  expect(saved("waiting")).toEqual(files["waiting.heic"]);
});

it.each([["opened", "?view=workspace"], ["asked for its files", "/media"]])("reads a photo whose drive was away as Scarlet started when its project is %s with the drive back", async (_when, path) => {
  const { ctx } = workspace;
  const drive = join(directory, "drive");
  for (const name of ["phone.heic", "waiting.heic"]) {
    ctx.repos.projects.putMedia(project.id, { id: name, kind: "image", name, path: join(drive, name), storage: "linked", duration: 0, width: 512, height: 512 }, "ready");
  }
  const look = async () => {
    const read = await workspace.app.request(`/api/projects/${project.id}${path}`, { headers: { Authorization: `Bearer ${accessToken(ctx)}` } });
    expect(read.status).toBe(200);
    await settle();
  };
  await readMissingStills(ctx);
  await look();
  expect(probed).toEqual([]);

  mkdirSync(drive);
  for (const name of ["phone.heic", "waiting.heic"]) writeFileSync(join(drive, name), "photo");
  await look();
  expect(ctx.repos.projects.getMedia("phone.heic")).toMatchObject(files["phone.heic"]!);
  // Once each, though the project is looked at again after every edit.
  await look();
  expect(probed).toEqual(["phone.heic", "waiting.heic"]);
});

it.each(["queued", "running"] as const)("lets a %s export finish with the photos as it was asked, and reads them after it", async state => {
  const { ctx } = workspace;
  mkdirSync(ctx.paths.media(project.id), { recursive: true });
  for (const name of ["phone.heic", "portrait.jpg"]) {
    writeFileSync(join(ctx.paths.media(project.id), name), "photo");
    ctx.repos.projects.putMedia(project.id, { id: name, kind: "image", name, path: name, duration: 0, width: 512, height: 512 }, "ready");
  }
  const sizes = () => ctx.repos.projects.listMedia(project.id).map(({ width, height }) => [width, height]);
  const look = async () => {
    const read = await workspace.app.request(`/api/projects/${project.id}/media`, { headers: { Authorization: `Bearer ${accessToken(ctx)}` } });
    expect(read.status).toBe(200);
    await settle();
  };
  const begin = () => ctx.repos.renders.put({ id: "exporting", projectId: project.id, version: "v1", key: "key", kind: "export", quality: "delivery", state, range: null, path: null, progress: 0 });
  const render = begin();
  await readMissingStills(ctx);
  await look();
  expect(sizes()).toEqual([[512, 512], [512, 512]]);
  ctx.repos.renders.put({ ...render, state: "done" });

  // The next one begins while the first photo is being read.
  duringRead = begin;
  await look();
  expect(sizes()).toEqual([[512, 512], [512, 512]]);
  ctx.repos.renders.put({ ...render, state: "done" });
  await look();
  expect(sizes()).toEqual([[4032, 3024], [1080, 1920]]);
});
